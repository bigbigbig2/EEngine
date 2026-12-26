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

/** Command-local publication is an identity contract, not a wind revision
 * shortcut (separate scenes can have identical revision numbers). */
export class GlobalWindPublicationPendingError extends Error {
  constructor(readonly reason:"pipeline"|"conflicting-scene"|"conflicting-snapshot"|"unsubmitted-command") {
    super(`Global wind publication pending: ${reason}`);
    this.name="GlobalWindPublicationPendingError";
  }
}

export function sameGlobalWindSnapshot(a:FoliageWindSnapshot,b:FoliageWindSnapshot):boolean {
  return a===b || (
    a.revision===b.revision && a.direction[0]===b.direction[0] && a.direction[1]===b.direction[1] &&
    a.speed===b.speed && a.gust===b.gust && a.timeSeconds===b.timeSeconds &&
    a.gustFrequency===b.gustFrequency && a.flutterFrequency===b.flutterFrequency &&
    a.worldExtent===b.worldExtent && a.maxDisplacement===b.maxDisplacement &&
    a.gustSpeed===b.gustSpeed && a.trunkStiffness===b.trunkStiffness && a.flutterAmplitude===b.flutterAmplitude
  );
}

export interface GlobalWindFramePublication {
  readonly owner:object;
  readonly snapshot:FoliageWindSnapshot;
  readonly plan:GlobalWindStepPlan;
  /** A graphics-context scene switch has no valid predecessor in this owner.
   * A scene-local owner avoids this discontinuity entirely. */
  readonly historyReset:boolean;
  readonly bindings:GlobalWindBindings;
}

interface SharedWindUpdate {
  readonly layout:GPUBindGroupLayout;
  pipeline?:GPUComputePipeline;
  pending?:Promise<GPUComputePipeline>;
}
const sharedWindUpdates=new WeakMap<GPUDevice,SharedWindUpdate>();
function obtainSharedWindUpdate(device:GPUDevice):SharedWindUpdate{
  let shared=sharedWindUpdates.get(device);
  if(shared===undefined){
    shared={layout:device.createBindGroupLayout({
      label:"Foliage/global wind update layout",
      entries:[
        {binding:0,visibility:GPUShaderStage.COMPUTE,buffer:{type:"uniform",minBindingSize:WIND_FIELD_UNIFORM_BYTES}},
        {binding:1,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:"float",viewDimension:"2d"}},
        {binding:2,visibility:GPUShaderStage.COMPUTE,storageTexture:{access:"write-only",format:WIND_FIELD_FORMAT,viewDimension:"2d"}}
      ]
    })};
    sharedWindUpdates.set(device,shared);
  }
  return shared;
}

/**
 * Stable scene owner of the dual-frame 256x256 rgba16float wind field.
 * The immutable update pipeline/layout is shared per device.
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
  private readonly defaultOwner = {};
  private committedOwner:object|undefined;
  private pending:Readonly<{command:GPUCommandContext,publication:GlobalWindFramePublication}>|null = null;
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
    if (this.destroyed || this.pipeline !== undefined) return Promise.resolve();
    const shared=obtainSharedWindUpdate(this.device);
    if(shared.pipeline!==undefined){
      this.pipeline=shared.pipeline;
      return Promise.resolve();
    }
    if(this.preparePending!==null)return this.preparePending;
    if(shared.pending===undefined){
      const module=this.device.createShaderModule({
        label:"Foliage/global wind update shader",code:WIND_FIELD_UPDATE_WGSL
      });
      const job=PipelineCompilationQueue.forDevice(this.device).run(
        ()=>this.device.createComputePipelineAsync({
          label:"Foliage/global wind update pipeline",
          layout:this.device.createPipelineLayout({
            label:"Foliage/global wind update pipeline layout",bindGroupLayouts:[shared.layout]
          }),
          compute:{module,entryPoint:"wind_field_update"}
        }),"Foliage/global wind update pipeline",priority
      );
      shared.pending=job;
      void job.then(pipeline=>{shared.pipeline=pipeline;},()=>{
        if(shared.pending===job)shared.pending=undefined;
      });
    }
    const job=shared.pending.then(pipeline=>{
      if(!this.destroyed)this.pipeline=pipeline;
    });
    this.preparePending=job;
    void job.catch(()=>{if(this.preparePending===job)this.preparePending=null;});
    return job;
  }

  /** Read-only preview; a different scene is not the preceding wind state. */
  peekPlan(snapshot: FoliageWindSnapshot, owner:object=this.defaultOwner): GlobalWindStepPlan {
    return planGlobalWindStep(this.committedFor(owner), snapshot);
  }

  private committedFor(owner:object):Readonly<GlobalWindCommittedState> {
    if (this.committedOwner===undefined || this.committedOwner===owner) return this.committed;
    return {active:false,returnToRestPending:false,timeSeconds:0,generation:this.committed.generation};
  }

  /** Actual qualification, only after this command encoded the update (or
   * established the stationary zero-work publication). A pending producer
   * must not be treated as a current wind generation by geometry consumers. */
  publicationFor(command:GPUCommandContext):GlobalWindFramePublication|null {
    return this.pending?.command===command ? this.pending.publication : null;
  }

  /**
   * Encodes exactly one immutable dual-frame wind update for the actual owner
   * and snapshot in this command. Duplicate views reuse the same current and
   * previous publication; different scene/snapshot cannot overwrite it.
   */
  encode(command: GPUCommandContext, snapshot: FoliageWindSnapshot, owner:object=this.defaultOwner): number {
    if (this.destroyed) throw new Error("GlobalWindField is destroyed");
    if (this.pending!==null) {
      if (this.pending.command!==command) throw new GlobalWindPublicationPendingError("unsubmitted-command");
      const existing=this.pending.publication;
      if (existing.owner!==owner) throw new GlobalWindPublicationPendingError("conflicting-scene");
      if (!sameGlobalWindSnapshot(existing.snapshot,snapshot)) throw new GlobalWindPublicationPendingError("conflicting-snapshot");
      return existing.plan.activeMaxDisplacement;
    }

    this.ensureStaticResources();
    const historyReset=this.committedOwner!==undefined && this.committedOwner!==owner;
    const plan=planGlobalWindStep(this.committedFor(owner),snapshot);
    this.pipeline ??= sharedWindUpdates.get(this.device)?.pipeline;
    if (plan.needsDispatch && this.pipeline===undefined) {
      // Do not upload an active flag/mismatched generation or let an old
      // texture establish eligibility. Caller must defer/abort this optical
      // frame until its real producer is prepared.
      void this.preparePipelines().catch(()=>undefined);
      throw new GlobalWindPublicationPendingError("pipeline");
    }
    const upload=plan.needsDispatch || this.lastUploadedFlags!==plan.flags;
    if (upload) {
      writeWindUniformBuffer(this.uniformData,snapshot,plan);
      // Ordered encoder copy, not global queue.writeBuffer on the shared
      // consumer uniform. Abort discards it together with the update.
      command.writeBuffer(this.uniformBuffer!,0,this.uniformData,0,WIND_FIELD_UNIFORM_BYTES);
    }
    if (plan.needsDispatch) {
      const encoder=command.gpu_encoder;
      if (plan.needsCopyPrev) {
        encoder.copyTextureToTexture(
          {texture:this.windTexture!},{texture:this.prevTexture!},[WIND_FIELD_SIZE,WIND_FIELD_SIZE,1]
        );
      }
      const pass=beginNativeComputePass(encoder,328,{label:"Foliage/global wind field update"});
      pass.setPipeline(this.pipeline!);
      pass.setBindGroup(0,this.updateBindGroup!);
      const groups=Math.ceil(WIND_FIELD_SIZE/WIND_FIELD_WORKGROUP_SIZE);
      pass.dispatchWorkgroups(groups,groups,1);
      pass.end();
    }

    const frozenSnapshot:FoliageWindSnapshot=Object.freeze({
      ...snapshot,direction:Object.freeze([snapshot.direction[0],snapshot.direction[1]] as const)
    });
    const publication:GlobalWindFramePublication=Object.freeze({
      owner,snapshot:frozenSnapshot,plan,historyReset,bindings:this.bindingsValue!
    });
    const pending=Object.freeze({command,publication});
    this.pending=pending;
    command.observeSubmission({
      submitted:()=>{
        if (this.pending!==pending) return;
        this.pending=null;
        if (!this.destroyed) {
          this.committed={...plan.nextState};
          this.committedOwner=owner;
          if(upload)this.lastUploadedFlags=plan.flags;
        }
      },
      aborted:()=>{if(this.pending===pending)this.pending=null;},
      failed:()=>{
        if(this.pending===pending)this.pending=null;
        this.lastUploadedFlags=-1;
      }
    });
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
    this.committedOwner=undefined;
    this.pending=null;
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

    const bindGroupLayout = obtainSharedWindUpdate(this.device).layout;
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
    this.updateBindGroup = updateBindGroup;
    this.bindingsValue = Object.freeze({
      uniformBuffer,
      texture: windTexture,
      textureView: windView,
      sampler
    });
  }
}
