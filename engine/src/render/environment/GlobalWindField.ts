import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import {
  GLOBAL_WIND_GUST_BAKE_WGSL,
  GLOBAL_WIND_GUST_SIZE,
  GLOBAL_WIND_UNIFORM_BYTES,
} from "../../shaders/atmosphere/wind.js";
import {
  DEFAULT_GLOBAL_WIND,
  type GlobalWindSnapshot,
} from "./PhysicalEnvironmentState.js";

/** Byte size of the World-owned 256x256 rgba16float gust turbulence texture (512 KiB). */
export const GLOBAL_WIND_GUST_BYTES = GLOBAL_WIND_GUST_SIZE * GLOBAL_WIND_GUST_SIZE * 8;

/**
 * World-owned global wind field GPU resource.
 * Publishes a 64 B uniform buffer with monotonically integrated advection offset
 * (preventing wind-speed changes from teleporting clouds/fog) plus a one-time baked
 * 256x256 tileable gust/curl texture shared across W2 fog, W3 clouds, W5 precipitation,
 * and W7 surface rain ripples.
 */
export class GlobalWindField {
  readonly sampler: GPUSampler;

  private uniformBuffer: GPUBuffer | null = null;
  private gustTexture: GPUTexture | null = null;
  private gustTextureView: GPUTextureView | null = null;
  private uniformHandle: ResourceHandle | null = null;
  private gustHandle: ResourceHandle | null = null;
  private readonly bakePipeline: PreparedComputePipeline;
  private bakeGroup: GPUBindGroup | null = null;
  private baked = false;
  private bakePending = false;
  private destroyed = false;

  private committedTime: number | null = null;
  private committedOffsetX = 0;
  private committedOffsetZ = 0;
  private stagedTime: number | null = null;
  private stagedOffsetX = 0;
  private stagedOffsetZ = 0;
  private lastUploadedKey = "";

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.bakePipeline = new PreparedComputePipeline(device, {
      label: "GlobalWind/GustBake",
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: GLOBAL_WIND_GUST_BAKE_WGSL }),
        entryPoint: "main",
      },
    });
    this.sampler = device.createSampler({
      label: "GlobalWind/repeat linear",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "repeat",
      addressModeV: "repeat",
    });
  }

  private ensureGpuResources(): void {
    if (this.gustTexture === null) {
      this.gustTexture = this.device.createTexture({
        label: "GlobalWind/gustField",
        size: [GLOBAL_WIND_GUST_SIZE, GLOBAL_WIND_GUST_SIZE, 1],
        dimension: "2d",
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      this.gustTextureView = this.gustTexture.createView({ dimension: "2d" });
      this.gustHandle =
        this.accounting?.created(
          {
            owner: "GlobalWind",
            category: "resident",
            kind: "texture",
            bytes: GLOBAL_WIND_GUST_BYTES,
            label: this.gustTexture.label,
          },
          this.gustTexture
        ) ?? null;
    }
    if (this.uniformBuffer === null) {
      this.uniformBuffer = this.device.createBuffer({
        label: "GlobalWind/parameters",
        size: GLOBAL_WIND_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      this.uniformHandle =
        this.accounting?.created(
          {
            owner: "GlobalWind",
            category: "resident",
            kind: "buffer",
            bytes: GLOBAL_WIND_UNIFORM_BYTES,
            label: this.uniformBuffer.label,
          },
          this.uniformBuffer
        ) ?? null;
    }
  }

  get uniform(): GPUBuffer {
    this.ensureGpuResources();
    return this.uniformBuffer!;
  }

  get gustView(): GPUTextureView {
    this.ensureGpuResources();
    return this.gustTextureView!;
  }

  async preparePipelines(): Promise<void> {
    await this.bakePipeline.prepare();
  }

  get ready(): boolean {
    return this.baked && !this.destroyed;
  }

  /** Monotonically integrated horizontal advection offset in meters (committed state). */
  get advectOffsetMeters(): readonly [number, number] {
    return [this.committedOffsetX, this.committedOffsetZ];
  }

  /** Current frame's integrated horizontal advection offset in meters (staged if recording, else committed). */
  get stagedAdvectOffsetMeters(): readonly [number, number] {
    return this.stagedTime !== null
      ? [this.stagedOffsetX, this.stagedOffsetZ]
      : [this.committedOffsetX, this.committedOffsetZ];
  }

  /**
   * Encodes the one-time gust texture bake (if not yet baked) and uploads the
   * 64 B wind uniform in encoder order.
   */
  record(
    encoder: GPUCommandEncoder,
    wind: GlobalWindSnapshot = DEFAULT_GLOBAL_WIND,
    timeSeconds = 0,
    writeBuffer?: (buffer: GPUBuffer, data: ArrayBuffer) => void,
    gpuConsumersActive = true
  ): void {
    if (this.destroyed) {
      throw new Error("GlobalWindField is destroyed");
    }

    const dt =
      this.committedTime !== null && Number.isFinite(timeSeconds)
        ? Math.max(-60, Math.min(60, timeSeconds - this.committedTime))
        : 0;
    const nextOffsetX = this.committedOffsetX + wind.direction[0] * wind.speedMetersPerSecond * dt;
    const nextOffsetZ = this.committedOffsetZ + wind.direction[1] * wind.speedMetersPerSecond * dt;
    this.stagedTime = timeSeconds;
    this.stagedOffsetX = nextOffsetX;
    this.stagedOffsetZ = nextOffsetZ;

    if (!gpuConsumersActive) {
      return;
    }

    this.ensureGpuResources();
    const key = `${wind.revision}/${wind.direction[0]}/${wind.direction[1]}/${wind.speedMetersPerSecond}/${wind.gustStrength}/${wind.gustFrequencyHz}/${timeSeconds}/${nextOffsetX.toFixed(4)}/${nextOffsetZ.toFixed(4)}`;
    if (key !== this.lastUploadedKey) {
      const data = packGlobalWindUniform(wind, timeSeconds, nextOffsetX, nextOffsetZ);
      if (writeBuffer !== undefined) {
        writeBuffer(this.uniformBuffer!, data);
      } else if (typeof this.device.queue?.writeBuffer === "function") {
        this.device.queue.writeBuffer(this.uniformBuffer!, 0, data);
      }
      this.lastUploadedKey = key;
    }

    if (!this.baked && !this.bakePending) {
      const pipeline = this.bakePipeline.requirePrepared();
      this.bakeGroup ??= this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: this.gustTextureView! }],
      });
      const pass = beginNativeComputePass(encoder, 328, { label: "GlobalWind/GustBake" });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, this.bakeGroup);
      pass.dispatchWorkgroups(GLOBAL_WIND_GUST_SIZE / 8, GLOBAL_WIND_GUST_SIZE / 8, 1);
      pass.end();
      this.bakePending = true;
    }
  }

  commit(): void {
    if (this.bakePending) {
      this.baked = true;
      this.bakePending = false;
    }
    if (this.stagedTime !== null) {
      this.committedTime = this.stagedTime;
      this.committedOffsetX = this.stagedOffsetX;
      this.committedOffsetZ = this.stagedOffsetZ;
      this.stagedTime = null;
    }
  }

  abort(): void {
    this.bakePending = false;
    this.stagedTime = null;
    this.lastUploadedKey = "";
  }

  /** Releases GPU gust texture and uniform after fence so inactive weather holds 0 B. */
  release(fence: Promise<unknown> = Promise.resolve()): void {
    const gust = this.gustTexture;
    const uniform = this.uniformBuffer;
    const gustH = this.gustHandle;
    const uniformH = this.uniformHandle;
    this.gustTexture = null;
    this.gustTextureView = null;
    this.uniformBuffer = null;
    this.gustHandle = null;
    this.uniformHandle = null;
    this.bakeGroup = null;
    this.baked = false;
    this.bakePending = false;
    this.lastUploadedKey = "";
    if (gust === null && uniform === null) {
      return;
    }
    if (gustH !== null) this.accounting?.setState(gustH, "retiring");
    if (uniformH !== null) this.accounting?.setState(uniformH, "retiring");
    const dispose = () => {
      gust?.destroy();
      uniform?.destroy();
      if (gustH !== null) this.accounting?.destroyed(gustH);
      if (uniformH !== null) this.accounting?.destroyed(uniformH);
    };
    void fence.then(dispose, dispose);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.release(Promise.resolve());
  }
}

export function packGlobalWindUniform(
  wind: GlobalWindSnapshot,
  timeSeconds: number,
  advectOffsetX: number,
  advectOffsetZ: number
): ArrayBuffer {
  const buffer = new ArrayBuffer(GLOBAL_WIND_UNIFORM_BYTES);
  const f32 = new Float32Array(buffer);
  f32[0] = wind.direction[0];
  f32[1] = wind.direction[1];
  f32[2] = wind.speedMetersPerSecond;
  f32[3] = wind.gustStrength;

  f32[4] = advectOffsetX;
  f32[5] = advectOffsetZ;
  f32[6] = timeSeconds;
  f32[7] = wind.gustFrequencyHz;

  f32[8] = 1.0 / 256.0; // 256 m world tile period for gust eddies
  f32[9] = 0.25; // mild boundary-layer altitude shear
  f32[10] = wind.revision;
  f32[11] = 0.0;

  f32[12] = 0.0;
  f32[13] = 0.0;
  f32[14] = 0.0;
  f32[15] = 0.0;
  return buffer;
}
