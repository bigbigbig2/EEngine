import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import {
  WIND_FIELD_FLAG_ACTIVE,
  WIND_FIELD_FLAG_CLEAR_TO_REST,
  WIND_FIELD_FLAG_FIRST_ACTIVE,
  WIND_FIELD_FORMAT,
  WIND_FIELD_SIZE,
  WIND_FIELD_TEXTURE_BYTES,
  WIND_FIELD_UNIFORM_BYTES,
  WIND_FIELD_UPDATE_WGSL,
  WIND_FIELD_WORKGROUP_SIZE
} from "../../shaders/foliage/foliage_wind.js";
import { isWindSnapshotActive, type FoliageWindSnapshot } from "./WindState.js";

export interface GlobalWindBindings {
  readonly uniformBuffer: GPUBuffer;
  readonly texture: GPUTexture;
  readonly textureView: GPUTextureView;
  readonly sampler: GPUSampler;
}

export interface GlobalWindCommittedState {
  active: boolean;
  returnToRestPending: boolean;
  timeSeconds: number;
  generation: number;
}

export interface GlobalWindStepPlan {
  readonly flags: number;
  readonly needsCopyPrev: boolean;
  readonly needsDispatch: boolean;
  readonly activeMaxDisplacement: number;
  readonly nextState: Readonly<GlobalWindCommittedState>;
  readonly prevTimeSeconds: number;
  readonly currTimeSeconds: number;
}

/**
 * Pure deterministic wind frame transition planner.
 * Guarantees:
 * - Idle rest state -> 0 copy, 0 compute dispatch, flags = 0.
 * - First active frame -> prev == curr (zero velocity spike).
 * - Steady / dynamic wind change -> copies committed curr.rg to prev before update.
 * - Active -> rest transition -> 1 return-to-rest frame (.rg = 0, .ba = prev) for clean TAA motion vectors, then 0 dispatch.
 */
export function planGlobalWindStep(
  committed: Readonly<GlobalWindCommittedState>,
  snapshot: FoliageWindSnapshot
): GlobalWindStepPlan {
  const active = isWindSnapshotActive(snapshot);
  if (active) {
    const firstActive = !committed.active;
    const prevTime = firstActive ? snapshot.timeSeconds : committed.timeSeconds;
    const flags = firstActive
      ? WIND_FIELD_FLAG_ACTIVE | WIND_FIELD_FLAG_FIRST_ACTIVE
      : WIND_FIELD_FLAG_ACTIVE;
    return {
      flags,
      needsCopyPrev: !firstActive,
      needsDispatch: true,
      activeMaxDisplacement: snapshot.maxDisplacement,
      prevTimeSeconds: prevTime,
      currTimeSeconds: snapshot.timeSeconds,
      nextState: Object.freeze({
        active: true,
        returnToRestPending: false,
        timeSeconds: snapshot.timeSeconds,
        generation: (committed.generation + 1) >>> 0
      })
    };
  }

  if (committed.active) {
    // Transition from active wind back to rest: keep previous wind in .ba while
    // setting .rg = 0 so TAA receives exact return-to-rest motion vectors.
    return {
      flags: WIND_FIELD_FLAG_CLEAR_TO_REST,
      needsCopyPrev: true,
      needsDispatch: true,
      activeMaxDisplacement: 0,
      prevTimeSeconds: committed.timeSeconds,
      currTimeSeconds: snapshot.timeSeconds,
      nextState: Object.freeze({
        active: false,
        returnToRestPending: true,
        timeSeconds: snapshot.timeSeconds,
        generation: (committed.generation + 1) >>> 0
      })
    };
  }

  if (committed.returnToRestPending) {
    // One final zero write clears .ba to 0 so subsequent idle frames skip all GPU work.
    return {
      flags: 0,
      needsCopyPrev: false,
      needsDispatch: true,
      activeMaxDisplacement: 0,
      prevTimeSeconds: snapshot.timeSeconds,
      currTimeSeconds: snapshot.timeSeconds,
      nextState: Object.freeze({
        active: false,
        returnToRestPending: false,
        timeSeconds: snapshot.timeSeconds,
        generation: (committed.generation + 1) >>> 0
      })
    };
  }

  return {
    flags: 0,
    needsCopyPrev: false,
    needsDispatch: false,
    activeMaxDisplacement: 0,
    prevTimeSeconds: snapshot.timeSeconds,
    currTimeSeconds: snapshot.timeSeconds,
    nextState: committed
  };
}

export function writeWindUniformBuffer(
  target: ArrayBuffer,
  snapshot: FoliageWindSnapshot,
  plan: GlobalWindStepPlan
): void {
  const f32 = new Float32Array(target);
  const u32 = new Uint32Array(target);
  f32[0] = snapshot.direction[0];
  f32[1] = snapshot.direction[1];
  f32[2] = snapshot.speed;
  f32[3] = snapshot.gust;

  f32[4] = plan.currTimeSeconds;
  f32[5] = plan.prevTimeSeconds;
  f32[6] = snapshot.gustFrequency;
  f32[7] = snapshot.flutterFrequency;

  f32[8] = 1 / snapshot.worldExtent;
  f32[9] = snapshot.maxDisplacement;
  u32[10] = plan.flags >>> 0;
  u32[11] = plan.nextState.generation >>> 0;

  f32[12] = snapshot.gustSpeed;
  f32[13] = snapshot.trunkStiffness;
  f32[14] = snapshot.flutterAmplitude;
  f32[15] = 0;
}

/**
 * Per-GraphicsContext owner of the dual-frame 256x256 rgba16float wind field.
 *
 * Consumer bindings (`uniformBuffer`, `textureView`, `sampler`) are immutable
 * for the lifetime of the device so render bundles and cached bind groups stay
 * completely stable across frames and dynamic wind toggles.
 * Committed state advances only on `command.observeSubmission.submitted`,
 * making frame aborts and device resets fully rollback-safe.
 */
export class GlobalWindField {
  private readonly uniformData = new ArrayBuffer(WIND_FIELD_UNIFORM_BYTES);
  private readonly handles: ResourceHandle[] = [];
  private windTexture: GPUTexture | undefined;
  private prevTexture: GPUTexture | undefined;
  private windView: GPUTextureView | undefined;
  private prevView: GPUTextureView | undefined;
  private uniformBuffer: GPUBuffer | undefined;
  private sampler: GPUSampler | undefined;
  private bindGroupLayout: GPUBindGroupLayout | undefined;
  private pipeline: GPUComputePipeline | undefined;
  private preparePending: Promise<void> | null = null;
  private updateBindGroup: GPUBindGroup | undefined;
  private bindingsValue: GlobalWindBindings | undefined;
  private committed: GlobalWindCommittedState = {
    active: false,
    returnToRestPending: false,
    timeSeconds: 0,
    generation: 0
  };
  private lastUploadedFlags = -1;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting: ResourceAccounting
  ) {}

  get allocatedBytes(): number {
    return this.windTexture !== undefined ? WIND_FIELD_TEXTURE_BYTES * 2 + WIND_FIELD_UNIFORM_BYTES : 0;
  }

  get bindings(): GlobalWindBindings {
    this.ensureStaticResources();
    return this.bindingsValue!;
  }

  preparePipelines(priority = PipelineCompilationPriority.Normal): Promise<void> {
    if (this.destroyed || this.pipeline !== undefined) {
      return Promise.resolve();
    }
    if (this.preparePending !== null) {
      return this.preparePending;
    }
    this.ensureStaticResources();
    const compileQueue = PipelineCompilationQueue.forDevice(this.device);
    const module = this.device.createShaderModule({
      label: "Foliage/global wind update shader",
      code: WIND_FIELD_UPDATE_WGSL
    });
    const job = compileQueue
      .run(
        () =>
          this.device.createComputePipelineAsync({
            label: "Foliage/global wind update pipeline",
            layout: this.device.createPipelineLayout({
              label: "Foliage/global wind update pipeline layout",
              bindGroupLayouts: [this.bindGroupLayout!]
            }),
            compute: {
              module,
              entryPoint: "wind_field_update"
            }
          }),
        "Foliage/global wind update pipeline",
        priority
      )
      .then((pipeline) => {
        if (this.destroyed) return;
        this.pipeline ??= pipeline;
      });
    this.preparePending = job;
    void job.catch(() => {
      if (this.preparePending === job) {
        this.preparePending = null;
      }
    });
    return job;
  }

  /** Read-only preview of the next wind transition plan without mutating GPU state. */
  peekPlan(snapshot: FoliageWindSnapshot): GlobalWindStepPlan {
    return planGlobalWindStep(this.committed, snapshot);
  }

  /**
   * Encodes the per-frame dual-frame wind update into the active FrameGraph command.
   * Returns the conservative world-space max displacement (in meters) for culling.
   */
  encode(command: GPUCommandContext, snapshot: FoliageWindSnapshot): number {
    if (this.destroyed) {
      throw new Error("GlobalWindField is destroyed");
    }
    this.ensureStaticResources();
    const plan = planGlobalWindStep(this.committed, snapshot);
    if (plan.needsDispatch || this.lastUploadedFlags !== plan.flags) {
      writeWindUniformBuffer(this.uniformData, snapshot, plan);
      this.device.queue.writeBuffer(this.uniformBuffer!, 0, this.uniformData);
      this.lastUploadedFlags = plan.flags;
    }

    if (plan.needsDispatch) {
      this.ensurePipelineSync();
      const encoder = command.gpu_encoder;
      if (plan.needsCopyPrev) {
        encoder.copyTextureToTexture(
          { texture: this.windTexture! },
          { texture: this.prevTexture! },
          [WIND_FIELD_SIZE, WIND_FIELD_SIZE, 1]
        );
      }
      const pass = beginNativeComputePass(encoder, 328, {
        label: "Foliage/global wind field update"
      });
      pass.setPipeline(this.pipeline!);
      pass.setBindGroup(0, this.updateBindGroup!);
      const groups = Math.ceil(WIND_FIELD_SIZE / WIND_FIELD_WORKGROUP_SIZE);
      pass.dispatchWorkgroups(groups, groups, 1);
      pass.end();
    }

    if (plan.nextState !== this.committed) {
      const next = plan.nextState;
      command.observeSubmission({
        submitted: () => {
          if (!this.destroyed) {
            this.committed = { ...next };
          }
        },
        aborted: () => {
          this.lastUploadedFlags = -1;
        },
        failed: () => {
          this.lastUploadedFlags = -1;
        }
      });
    }

    return plan.activeMaxDisplacement;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.windTexture?.destroy();
    this.prevTexture?.destroy();
    this.uniformBuffer?.destroy();
    for (const handle of this.handles) {
      this.accounting.destroyed(handle);
    }
    this.handles.length = 0;
    this.windTexture = undefined;
    this.prevTexture = undefined;
    this.windView = undefined;
    this.prevView = undefined;
    this.uniformBuffer = undefined;
    this.sampler = undefined;
    this.bindGroupLayout = undefined;
    this.pipeline = undefined;
    this.preparePending = null;
    this.updateBindGroup = undefined;
    this.bindingsValue = undefined;
    this.committed = {
      active: false,
      returnToRestPending: false,
      timeSeconds: 0,
      generation: 0
    };
    this.lastUploadedFlags = -1;
  }

  private ensurePipelineSync(): void {
    if (this.pipeline !== undefined) {
      return;
    }
    this.ensureStaticResources();
    const module = this.device.createShaderModule({
      label: "Foliage/global wind update shader",
      code: WIND_FIELD_UPDATE_WGSL
    });
    this.pipeline = this.device.createComputePipeline({
      label: "Foliage/global wind update pipeline",
      layout: this.device.createPipelineLayout({
        label: "Foliage/global wind update pipeline layout",
        bindGroupLayouts: [this.bindGroupLayout!]
      }),
      compute: {
        module,
        entryPoint: "wind_field_update"
      }
    });
  }

  private ensureStaticResources(): void {
    if (this.destroyed) {
      throw new Error("GlobalWindField is destroyed");
    }
    if (this.bindingsValue !== undefined) {
      return;
    }
    if (
      this.device.limits.maxTextureDimension2D < WIND_FIELD_SIZE ||
      this.device.limits.maxStorageTexturesPerShaderStage < 1
    ) {
      throw new RangeError("GlobalWindField exceeds negotiated WebGPU texture limits");
    }

    const windTexture = this.device.createTexture({
      label: "Foliage/global wind field (curr+prev)",
      size: [WIND_FIELD_SIZE, WIND_FIELD_SIZE, 1],
      format: WIND_FIELD_FORMAT,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_SRC
    });
    const prevTexture = this.device.createTexture({
      label: "Foliage/global wind field history copy",
      size: [WIND_FIELD_SIZE, WIND_FIELD_SIZE, 1],
      format: WIND_FIELD_FORMAT,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const uniformBuffer = this.device.createBuffer({
      label: "Foliage/global wind uniform",
      size: WIND_FIELD_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const sampler = this.device.createSampler({
      label: "Foliage/global wind linear repeat sampler",
      addressModeU: "repeat",
      addressModeV: "repeat",
      magFilter: "linear",
      minFilter: "linear"
    });
    const windView = windTexture.createView({ dimension: "2d" });
    const prevView = prevTexture.createView({ dimension: "2d" });

    const bindGroupLayout = this.device.createBindGroupLayout({
      label: "Foliage/global wind update layout",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: {
            type: "uniform",
            minBindingSize: WIND_FIELD_UNIFORM_BYTES
          }
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          texture: {
            sampleType: "float",
            viewDimension: "2d"
          }
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: {
            access: "write-only",
            format: WIND_FIELD_FORMAT,
            viewDimension: "2d"
          }
        }
      ]
    });
    const updateBindGroup = this.device.createBindGroup({
      label: "Foliage/global wind update bind group",
      layout: bindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: prevView },
        { binding: 2, resource: windView }
      ]
    });

    this.handles.push(
      this.accounting.created(
        {
          kind: "texture",
          owner: "GlobalWindField",
          category: "resident",
          bytes: WIND_FIELD_TEXTURE_BYTES,
          label: windTexture.label
        },
        windTexture
      ),
      this.accounting.created(
        {
          kind: "texture",
          owner: "GlobalWindField",
          category: "resident",
          bytes: WIND_FIELD_TEXTURE_BYTES,
          label: prevTexture.label
        },
        prevTexture
      ),
      this.accounting.created(
        {
          kind: "buffer",
          owner: "GlobalWindField",
          category: "resident",
          bytes: WIND_FIELD_UNIFORM_BYTES,
          label: uniformBuffer.label
        },
        uniformBuffer
      )
    );

    this.windTexture = windTexture;
    this.prevTexture = prevTexture;
    this.windView = windView;
    this.prevView = prevView;
    this.uniformBuffer = uniformBuffer;
    this.sampler = sampler;
    this.bindGroupLayout = bindGroupLayout;
    this.updateBindGroup = updateBindGroup;
    this.bindingsValue = Object.freeze({
      uniformBuffer,
      texture: windTexture,
      textureView: windView,
      sampler
    });
  }
}
