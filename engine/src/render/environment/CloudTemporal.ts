/**
 * View-local W3-R temporal cloud history owner (ping-pong radiance+T and depth metadata).
 * Supports full-rate (stride=1 for quality) and 2x2 / 4x4 Bayer interleaving (balanced / performance).
 * Strictly advances roles only on submitted command buffers; releases to 0 B when disabled.
 */
import { recordNativeFact } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import {
  estimateTextureBytes,
  type ResourceAccounting,
  type ResourceHandle
} from "../../gpu/ResourceAccounting.js";

/** 2x2 Bayer sub-pixel order: (0,0), (1,1), (1,0), (0,1) -> 4-frame full convergence (~66 ms @ 60 FPS). */
const BAYER_2X2_ORDER = [0, 3, 1, 2] as const;
/** 4x4 Bayer sub-pixel order for optional 4x4 interleave. */
const BAYER_4X4_ORDER = [0, 10, 2, 8, 5, 15, 7, 13, 1, 11, 3, 9, 4, 14, 6, 12] as const;

export interface CloudTemporalFrame {
  readonly previousRadiance: GPUTexture;
  readonly previousDepth: GPUTexture;
  readonly outputRadiance: GPUTexture;
  readonly outputDepth: GPUTexture;
  readonly previousCamera: GPUBuffer;
  readonly settings: GPUBuffer;
  readonly phase: number;
  readonly stride: 1 | 2 | 4;
  readonly valid: boolean;
}

export class CloudTemporal {
  private radianceRoles: GPUTexture[] = [];
  private depthRoles: GPUTexture[] = [];
  private camera: GPUBuffer | null = null;
  private width = 0;
  private height = 0;
  private read = 0;
  private valid = false;
  private key = "";
  private time = 0;
  private prevWindAdvect: [number, number] = [0, 0];
  private step = 0;
  private pending = false;
  private readonly handles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  private track(resource: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number): void {
    if (this.accounting !== undefined) {
      this.handles.set(
        resource,
        this.accounting.created({ owner: "Cloud/Temporal", category: "history", kind, bytes, label: resource.label }, resource)
      );
    }
  }

  get allocatedBytes(): number {
    if (this.radianceRoles.length === 0) {
      return 0;
    }
    // 2x radiance rgba16float + 2x depth rgba16float + camera uniform
    return this.width * this.height * 8 * 4 + (this.camera?.size ?? 0);
  }

  allocate(width: number, height: number, cameraBytes: number): void {
    if (this.radianceRoles.length > 0 && this.width === width && this.height === height) {
      return;
    }
    if (this.radianceRoles.length > 0) {
      this.release(Promise.resolve());
    }
    const usage =
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.COPY_SRC;
    for (let i = 0; i < 2; i++) {
      const radTex = this.device.createTexture({
        label: `Cloud/TemporalRadiance ${i}`,
        size: [width, height],
        format: "rgba16float",
        usage,
      });
      this.track(radTex, "texture", estimateTextureBytes({ format: "rgba16float", width, height }));
      this.radianceRoles.push(radTex);
      const depTex = this.device.createTexture({
        label: `Cloud/TemporalDepth ${i}`,
        size: [width, height],
        format: "rgba16float",
        usage,
      });
      this.track(depTex, "texture", estimateTextureBytes({ format: "rgba16float", width, height }));
      this.depthRoles.push(depTex);
    }
    this.camera = this.device.createBuffer({
      label: "Cloud/PrevCamera",
      size: cameraBytes,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.track(this.camera, "buffer", cameraBytes);
    this.width = width;
    this.height = height;
    this.valid = false;
    this.step = 0;
  }

  get output(): readonly [GPUTexture, GPUTexture] {
    const write = 1 - this.read;
    return [this.radianceRoles[write]!, this.depthRoles[write]!];
  }

  begin(
    command: GPUCommandContext,
    camera: GPUBuffer,
    time: number,
    key: string,
    reset: boolean,
    stride: 1 | 2 | 4 = 2,
    windAdvectXZ: readonly [number, number] = [0, 0],
    hzbMip = -1
  ): CloudTemporalFrame {
    if (this.pending) {
      throw new Error("CloudTemporal already staged");
    }
    const valid =
      this.valid && !reset && key === this.key && time >= this.time && time - this.time <= 1.0;
    // Full-rate (stride = 1) raymarch on cold start / explicit reset (camera cut, post-lightning frame)
    // eliminates 2x2 Bayer quarter-res subsampling phase drift with 0 B extra VRAM and 0.00 ms steady-state cost.
    const activeStride: 1 | 2 | 4 = valid ? stride : 1;
    const phase =
      activeStride === 1
        ? 0
        : activeStride === 4
          ? BAYER_4X4_ORDER[this.step % 16]!
          : BAYER_2X2_ORDER[this.step % 4]!;
    const deltaWindX = valid ? windAdvectXZ[0] - this.prevWindAdvect[0] : 0;
    const deltaWindZ = valid ? windAdvectXZ[1] - this.prevWindAdvect[1] : 0;

    recordNativeFact(command.gpu_encoder, "weather.historyValid", Number(valid));
    recordNativeFact(command.gpu_encoder, "weather.time", time);

    // 32-byte uniform (2 vec4f):
    // [0]: x = valid ? (1 + cycle) : 0, y = phase, z = activeStride, w = step % 64
    // [1]: x = deltaWindX, y = deltaWindZ, z = dt, w = hzbMip (< 0 disables HZB path)
    const cycle = valid ? 1 + (Math.floor(this.step / (stride * stride)) % 4096) : 0;
    const settingsData = new Float32Array([
      cycle,
      phase,
      activeStride,
      this.step & 63,
      deltaWindX,
      deltaWindZ,
      valid ? time - this.time : 0,
      hzbMip,
    ]);
    const settings = command.allocateTransientBufferAndLoad(
      settingsData.buffer,
      GPUBufferUsage.UNIFORM
    );

    const write = 1 - this.read;
    const frame: CloudTemporalFrame = {
      previousRadiance: this.radianceRoles[this.read]!,
      previousDepth: this.depthRoles[this.read]!,
      outputRadiance: this.radianceRoles[write]!,
      outputDepth: this.depthRoles[write]!,
      previousCamera: this.camera!,
      settings,
      phase,
      stride: activeStride,
      valid,
    };

    this.pending = true;
    command.observeSubmission({
      submitted: () => {
        this.read = 1 - this.read;
        this.valid = true;
        this.key = key;
        this.time = time;
        this.prevWindAdvect = [windAdvectXZ[0], windAdvectXZ[1]];
        this.step = (this.step + 1) & 0xffff;
        this.pending = false;
      },
      aborted: () => {
        this.pending = false;
      },
      failed: () => {
        this.valid = false;
        this.pending = false;
      },
    });

    return frame;
  }

  finish(command: GPUCommandContext, camera: GPUBuffer): void {
    if (this.camera) {
      command.gpu_encoder.copyBufferToBuffer(camera, 0, this.camera, 0, camera.size);
    }
  }

  release(done: Promise<unknown>): void {
    const rad = this.radianceRoles.splice(0);
    const dep = this.depthRoles.splice(0);
    const cam = this.camera;
    this.camera = null;
    this.width = 0;
    this.height = 0;
    this.valid = false;
    this.step = 0;
    const resources: (GPUBuffer | GPUTexture)[] = [...rad, ...dep, ...(cam ? [cam] : [])];
    const retiredHandles: ResourceHandle[] = [];
    for (const res of resources) {
      const h = this.handles.get(res);
      if (h !== undefined) {
        this.handles.delete(res);
        this.accounting?.setState(h, "retiring");
        retiredHandles.push(h);
      }
    }
    const dispose = () => {
      rad.forEach((t) => t.destroy());
      dep.forEach((t) => t.destroy());
      cam?.destroy();
      for (const h of retiredHandles) {
        this.accounting?.destroyed(h);
      }
    };
    void done.then(dispose, dispose);
  }

  destroy(): void {
    this.release(Promise.resolve());
  }
}
