/**
 * W6 Per-View Post-FSR3 / Post-TAA 1.0x Full-Resolution Forked Lightning Bolt Pass.
 *
 * - Runs immediately after `PrecipitationPass` and before `GpuRadiometryPass` & `BloomPass`,
 *   drawing additively onto `reconstructedRadiance` (`loadOp: "load", storeOp: "store"`).
 * - Strict Anchor A5: 0 GPU passes and strictly 0 B VRAM allocated during silent periods or when
 *   only intra-cloud `sheet` lightning is active. During an active `cloud-to-ground` pulse
 *   (150-400 ms), allocates <= 16.5 KiB total (128 B uniform + 16 KiB segment storage buffer) and
 *   destroys it immediately via `release(fence)` once the pulse ends.
 */
import type { PerspectiveCamera } from "../../camera/PerspectiveCamera.js";
import { beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PreparedRenderPipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import {
  LIGHTNING_BOLT_UNIFORM_BYTES,
  LIGHTNING_BOLT_WGSL,
} from "../../shaders/atmosphere/lightning_bolt.js";
import {
  LIGHTNING_BOLT_MAX_BUFFER_BYTES,
  LIGHTNING_BOLT_SEGMENT_BYTES,
  type LightningBoltGeometry,
} from "./LightningDirector.js";

export interface LightningBoltStageInput {
  readonly bolt: LightningBoltGeometry | null;
  readonly flashIntensity: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly worldToUnit: number;
  readonly camera: PerspectiveCamera;
}

export interface LightningBoltFrame {
  readonly active: boolean;
  readonly strikeId: number;
  readonly segmentCount: number;
  readonly flashIntensity: number;
  readonly bytes: number;
}

interface LightningBoltGpuPool {
  readonly uniformBuffer: GPUBuffer;
  readonly segmentsBuffer: GPUBuffer;
  readonly handles: ResourceHandle[];
  readonly bytes: number;
}

interface SharedLightningBoltPipelines {
  readonly layout: GPUBindGroupLayout;
  readonly pipeline: PreparedRenderPipeline;
}

const pipelineCache = new WeakMap<GPUDevice, SharedLightningBoltPipelines>();

function obtainPipelines(device: GPUDevice): SharedLightningBoltPipelines {
  const cached = pipelineCache.get(device);
  if (cached) {
    return cached;
  }

  const layout = device.createBindGroupLayout({
    label: "LightningBolt/Render layout",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "uniform", minBindingSize: LIGHTNING_BOLT_UNIFORM_BYTES },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "read-only-storage" },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: "depth", viewDimension: "2d" },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: "read-only-storage" },
      },
    ],
  });

  const module = device.createShaderModule({
    label: "LightningBolt/Render",
    code: LIGHTNING_BOLT_WGSL,
  });

  const additiveBlend: GPUBlendState = {
    color: { srcFactor: "one", dstFactor: "one", operation: "add" },
    alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" },
  };

  const pipeline = new PreparedRenderPipeline(device, {
    label: "LightningBolt/Render",
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex: { module, entryPoint: "vs_bolt" },
    fragment: {
      module,
      entryPoint: "fs_bolt",
      targets: [{ format: "rgba16float", blend: additiveBlend }],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
  });

  const created: SharedLightningBoltPipelines = { layout, pipeline };
  pipelineCache.set(device, created);
  return created;
}

function multiplyMat4(a: ArrayLike<number>, b: ArrayLike<number>, out: Float32Array): void {
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4]!;
    const b1 = b[col * 4 + 1]!;
    const b2 = b[col * 4 + 2]!;
    const b3 = b[col * 4 + 3]!;
    out[col * 4] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
}

export class LightningBoltPass {
  private pipelines: SharedLightningBoltPipelines | null = null;
  private pipelineReady = false;
  private pool: LightningBoltGpuPool | null = null;
  private uploadedStrikeId = -1;
  private stagedBolt: LightningBoltGeometry | null = null;
  private stagedNeedsUpload = false;
  private destroyed = false;

  private readonly uniformScratch = new ArrayBuffer(LIGHTNING_BOLT_UNIFORM_BYTES);
  private readonly uniformF32 = new Float32Array(this.uniformScratch);
  private readonly unjitteredViewProj = new Float32Array(16);

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get allocatedBytes(): number {
    return this.pool?.bytes ?? 0;
  }

  get isPipelinePrepared(): boolean {
    return this.pipelineReady;
  }

  async preparePipelines(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.pipelines = obtainPipelines(this.device);
    await this.pipelines.pipeline.prepare();
    if (!this.destroyed) {
      this.pipelineReady = true;
    }
  }

  private ensurePool(): LightningBoltGpuPool {
    if (this.pool !== null) {
      return this.pool;
    }
    const uniformBuffer = this.device.createBuffer({
      label: "LightningBolt/Uniform",
      size: LIGHTNING_BOLT_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const segmentsBuffer = this.device.createBuffer({
      label: "LightningBolt/Segments",
      size: LIGHTNING_BOLT_MAX_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const handles: ResourceHandle[] = [];
    if (this.accounting) {
      handles.push(
        this.accounting.created(
          {
            owner: "LightningBolt/Uniform",
            kind: "buffer",
            category: "work-cache",
            bytes: LIGHTNING_BOLT_UNIFORM_BYTES,
          },
          uniformBuffer
        ),
        this.accounting.created(
          {
            owner: "LightningBolt/Segments",
            kind: "buffer",
            category: "work-cache",
            bytes: LIGHTNING_BOLT_MAX_BUFFER_BYTES,
          },
          segmentsBuffer
        )
      );
    }
    const bytes = LIGHTNING_BOLT_UNIFORM_BYTES + LIGHTNING_BOLT_MAX_BUFFER_BYTES;
    this.pool = { uniformBuffer, segmentsBuffer, handles, bytes };
    this.uploadedStrikeId = -1;
    return this.pool;
  }

  stage(input: LightningBoltStageInput): LightningBoltFrame {
    if (
      this.destroyed ||
      input.bolt === null ||
      input.bolt.segmentCount <= 0 ||
      !Number.isFinite(input.flashIntensity) ||
      input.flashIntensity <= 1e-4
    ) {
      this.stagedBolt = null;
      this.stagedNeedsUpload = false;
      return {
        active: false,
        strikeId: 0,
        segmentCount: 0,
        flashIntensity: 0,
        bytes: this.allocatedBytes,
      };
    }

    const pool = this.ensurePool();
    const worldToUnit =
      Number.isFinite(input.worldToUnit) && input.worldToUnit > 0 ? input.worldToUnit : 0.001;
    const metersPerWorld = Math.max(1e-4, worldToUnit * 1000.0);
    const worldPerMeter = 1.0 / metersPerWorld;

    multiplyMat4(input.camera.projectionMatrix, input.camera.viewMatrix, this.unjitteredViewProj);
    for (let col = 0; col < 3; col++) {
      const base = col * 4;
      this.unjitteredViewProj[base] = this.unjitteredViewProj[base]! * worldPerMeter;
      this.unjitteredViewProj[base + 1] = this.unjitteredViewProj[base + 1]! * worldPerMeter;
      this.unjitteredViewProj[base + 2] = this.unjitteredViewProj[base + 2]! * worldPerMeter;
      this.unjitteredViewProj[base + 3] = this.unjitteredViewProj[base + 3]! * worldPerMeter;
    }

    const near = Math.min(input.camera.near, input.camera.far);
    const far = Math.max(input.camera.near, input.camera.far);
    const d2v0 = input.camera.isInfiniteFar ? 0 : near / Math.max(far - near, 1e-6);
    const d2v1 = input.camera.isInfiniteFar ? near : (far * near) / Math.max(far - near, 1e-6);

    const camX = input.camera.worldMatrix[12]! * metersPerWorld;
    const camY = input.camera.worldMatrix[13]! * metersPerWorld;
    const camZ = input.camera.worldMatrix[14]! * metersPerWorld;

    const uf = this.uniformF32;
    uf.set(this.unjitteredViewProj, 0);

    uf[16] = camX;
    uf[17] = camY;
    uf[18] = camZ;
    uf[19] = input.flashIntensity;

    uf[20] = Math.max(1, input.outputWidth);
    uf[21] = Math.max(1, input.outputHeight);
    uf[22] = d2v0;
    uf[23] = d2v1;

    uf[24] = input.bolt.coreColor[0];
    uf[25] = input.bolt.coreColor[1];
    uf[26] = input.bolt.coreColor[2];
    uf[27] = metersPerWorld;

    uf[28] = input.bolt.coronaColor[0];
    uf[29] = input.bolt.coronaColor[1];
    uf[30] = input.bolt.coronaColor[2];
    uf[31] = Math.max(near, 0.05);

    this.stagedBolt = input.bolt;
    this.stagedNeedsUpload = this.uploadedStrikeId !== input.bolt.id;

    return {
      active: true,
      strikeId: input.bolt.id,
      segmentCount: input.bolt.segmentCount,
      flashIntensity: input.flashIntensity,
      bytes: pool.bytes,
    };
  }

  encode(
    command: GPUCommandContext,
    frame: LightningBoltFrame,
    targets: Readonly<{
      colorTargetView: GPUTextureView;
      sceneDepthView: GPUTextureView;
      preExposureBuffer: GPUBuffer;
    }>
  ): void {
    const pool = this.pool;
    if (this.destroyed || pool === null || !frame.active || frame.segmentCount <= 0) {
      return;
    }

    const pipelines = this.pipelines ?? obtainPipelines(this.device);
    const pipe = pipelines.pipeline.requirePrepared();

    command.writeBuffer(pool.uniformBuffer, 0, this.uniformScratch, 0, LIGHTNING_BOLT_UNIFORM_BYTES);
    if (this.stagedNeedsUpload && this.stagedBolt !== null) {
      const byteLength = this.stagedBolt.segmentCount * LIGHTNING_BOLT_SEGMENT_BYTES;
      command.writeBuffer(
        pool.segmentsBuffer,
        0,
        this.stagedBolt.segmentData.buffer,
        this.stagedBolt.segmentData.byteOffset,
        byteLength
      );
      this.uploadedStrikeId = this.stagedBolt.id;
      this.stagedNeedsUpload = false;
    }

    const group = this.device.createBindGroup({
      label: "LightningBolt/Render group",
      layout: pipelines.layout,
      entries: [
        { binding: 0, resource: { buffer: pool.uniformBuffer } },
        { binding: 1, resource: { buffer: pool.segmentsBuffer } },
        { binding: 2, resource: targets.sceneDepthView },
        { binding: 3, resource: { buffer: targets.preExposureBuffer } },
      ],
    });

    const pass = beginNativeRenderPass(command, 340, {
      label: "Lightning/BoltRender",
      colorAttachments: [
        {
          view: targets.colorTargetView,
          loadOp: "load",
          storeOp: "store",
        },
      ],
    });
    pass.setPipeline(pipe);
    pass.setBindGroup(0, group);
    pass.draw(6, frame.segmentCount, 0, 0);
    pass.end();
  }

  commit(): void {
    this.stagedNeedsUpload = false;
  }

  abort(): void {
    this.stagedBolt = null;
    this.stagedNeedsUpload = false;
  }

  invalidate(): void {
    this.uploadedStrikeId = -1;
    this.stagedNeedsUpload = true;
  }

  /** Strict Anchor A5 silent-period release: destroys all GPU buffers -> strictly 0 B. */
  release(fence: Promise<void>): void {
    const pool = this.pool;
    if (pool === null) {
      return;
    }
    this.pool = null;
    this.uploadedStrikeId = -1;
    this.stagedBolt = null;
    this.stagedNeedsUpload = false;
    const destroyResources = () => {
      pool.uniformBuffer.destroy();
      pool.segmentsBuffer.destroy();
      if (this.accounting) {
        for (const handle of pool.handles) {
          this.accounting.destroyed(handle);
        }
      }
    };
    void fence.then(destroyResources, destroyResources);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    const pool = this.pool;
    this.pool = null;
    this.stagedBolt = null;
    this.uploadedStrikeId = -1;
    if (pool !== null) {
      pool.uniformBuffer.destroy();
      pool.segmentsBuffer.destroy();
      if (this.accounting) {
        for (const handle of pool.handles) {
          this.accounting.destroyed(handle);
        }
      }
    }
  }
}
