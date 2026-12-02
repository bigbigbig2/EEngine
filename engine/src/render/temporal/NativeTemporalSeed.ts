import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { resolveGpuEncoder } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import {
  packNativeTemporalSeedView,
  NATIVE_TEMPORAL_ALLOCATION_BYTES,
  NATIVE_TEMPORAL_SEED_BYTES,
  NATIVE_TEMPORAL_SEED_FORMAT,
  NATIVE_TEMPORAL_SEED_VIEW_BYTES
} from "../../gpu/FinalPixelAbi.js";
import {
  NATIVE_TEMPORAL_SEED_CLASSIFY_WGSL,
  nativeTemporalSeedWgsl
} from "../../shaders/native/native_temporal_seed.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";

export interface NativeTemporalSeedCamera {
  readonly view: ArrayLike<number>;
  readonly projection: ArrayLike<number>;
  readonly inverseView: ArrayLike<number>;
  readonly inverseProjection: ArrayLike<number>;
  readonly jitter: readonly [number, number];
  readonly preExposure: number;
}

interface SeedAllocation {
  readonly width: number;
  readonly height: number;
  readonly seed: GPUTexture;
  readonly response: GPUTexture;
  readonly identities: readonly [GPUTexture, GPUTexture];
  readonly handles: readonly ResourceHandle[];
}

export interface NativeTemporalSeedFrame {
  readonly seed: GPUTexture;
  readonly response: GPUTexture;
  readonly identity: GPUTexture;
  readonly previousIdentity: GPUTexture;
  readonly view: Uint8Array<ArrayBuffer>;
  readonly viewBuffer: GPUBuffer;
  readonly previousValid: boolean;
  readonly historyReadIndex: 0 | 1;
  readonly jitter: readonly [number, number];
}

export type NativeTemporalSeedGraphBinder = <T extends object>(
  name: string,
  resolve: (runtime: NativeTemporalSeed) => T
) => T;

export type NativeTemporalSeedConsumer = "classification" | "inline-taa" | "surface-writer";

/** V5 Temporal owner shared by production Native and its direct consumers.
 * Seed/response are reusable frame scratch; identity is the exact existing
 * four-lane history format. No Surface, Scene or material ownership here.
 * One command owns identity role/camera/jitter publication. Physical P remains
 * with GPU Radiometry and FSR; this owner's CPU multiplier is not GPU exposure.
 * Queue-ordered reuse is
 * legal with three submitted frames; resize/destroy retire at last-use fence.
 * FSR3 consumes classification in Native AA and upscale modes on that command. */
export class NativeTemporalSeed {
  async preparePipelines(): Promise<void> {
    await Promise.all([this.pipeline.prepare(), this.skyPipeline.prepare()]);
  }

  private readonly pipeline: PreparedComputePipeline;
  private readonly skyPipeline: PreparedComputePipeline;
  private readonly groups = new GpuBindGroupCache();
  private viewBuffer: GPUBuffer | null = null;
  private viewHandle?: ResourceHandle;
  private active: SeedAllocation | null = null;
  private pending: SeedAllocation | null = null;
  private prepared: NativeTemporalSeedFrame | null = null;
  private previous: NativeTemporalSeedCamera | null = null;
  private current: NativeTemporalSeedCamera | null = null;
  private policy: "native" | "upscale" | null = null;
  private pendingPolicy: "native" | "upscale" | null = null;
  private readIndex: 0 | 1 = 0;
  private writeIndex: 0 | 1 = 1;
  private lastFence: Promise<void> | null = null;
  private retiredBytes = 0;
  private invalid = true;
  private destroyed = false;
  private attached: GPUCommandContext | null = null;
  private classified = false;
  private consumer: NativeTemporalSeedConsumer = "classification";
  private submittedPreviousValid = false;

  /** Input validity of the prepared or most recently submitted frame. */
  get inputHistoryValid(): boolean {
    return this.prepared?.previousValid ?? this.submittedPreviousValid;
  }

  /** Read-only GPU texture handle for validation oracles (never allocates or submits). */
  oracleSeedTexture(): GPUTexture | null {
    return this.active?.seed ?? null;
  }

  /** Read-only GPU handle to the last committed identity texture for validation oracles. */
  oracleIdentityTexture(): GPUTexture | null {
    return this.active?.identities[this.readIndex] ?? null;
  }

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting,
    programs?: NativeTemporalSeed
  ) {
    if (
      device.limits.maxStorageTexturesPerShaderStage < 4 ||
      device.limits.maxSampledTexturesPerShaderStage < 4
    ) {
      throw new RangeError("Native Seed requires the complete producer/consumer texture profile");
    }
    const layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        {
          binding: 4,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format: "rgba8unorm", access: "write-only" }
        }
      ]
    });
    this.pipeline =
      programs?.pipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/Seed classification",
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        compute: {
          module: device.createShaderModule({ code: NATIVE_TEMPORAL_SEED_CLASSIFY_WGSL }),
          entryPoint: "main"
        }
      });
    this.skyPipeline =
      programs?.skyPipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/empty sky Seed",
        layout: "auto",
        compute: {
          module: device.createShaderModule({
            label: "Temporal/empty sky Seed",
            code: `
${nativeTemporalSeedWgsl(0, 1, 2, 3, false)}
@group(0) @binding(0) var<uniform> view: NativeTemporalSeedView;
fn seed_view() -> NativeTemporalSeedView { return view; }
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= view.control.xy)) { return; }
  seed_unassigned(id.xy, true);
}
`
          }),
          entryPoint: "main"
        }
      });
    void device.lost.then(() => this.destroy());
  }

  prepare(
    width: number,
    height: number,
    policy: "native" | "upscale",
    camera: NativeTemporalSeedCamera,
    cut = false
  ): NativeTemporalSeedFrame {
    if (this.destroyed || this.pending) {
      throw new Error("Seed owner is stopped or already prepared");
    }
    if (policy !== "native" && policy !== "upscale") {
      throw new RangeError("Unknown Seed domain");
    }
    if (
      width > this.device.limits.maxTextureDimension2D ||
      height > this.device.limits.maxTextureDimension2D ||
      Math.ceil(width / 8) > this.device.limits.maxComputeWorkgroupsPerDimension ||
      Math.ceil(height / 8) > this.device.limits.maxComputeWorkgroupsPerDimension
    ) {
      throw new RangeError("Seed extent exceeds negotiated texture/dispatch limits");
    }
    if (
      !Number.isFinite(camera.preExposure) ||
      camera.preExposure <= 0 ||
      camera.jitter.length !== 2 ||
      !camera.jitter.every(Number.isFinite)
    ) {
      throw new RangeError("Seed camera requires positive P and finite jitter");
    }
    const current: NativeTemporalSeedCamera = Object.freeze({
      view: Float32Array.from(camera.view),
      projection: Float32Array.from(camera.projection),
      inverseView: Float32Array.from(camera.inverseView),
      inverseProjection: Float32Array.from(camera.inverseProjection),
      jitter: Object.freeze([...camera.jitter]) as readonly [number, number],
      preExposure: camera.preExposure
    });
    // Validate every camera before resources; matrices are already jittered.
    packNativeTemporalSeedView(width, height, false, [
      current.inverseProjection,
      current.inverseView,
      current.view,
      current.projection
    ]);
    const reusable = this.active?.width === width && this.active.height === height && this.policy === policy;
    const previousValid = reusable && !this.invalid && !cut && this.previous !== null;
    const previous = previousValid ? this.previous! : current;
    const view = packNativeTemporalSeedView(width, height, previousValid, [
      current.inverseProjection, current.inverseView, previous.view, previous.projection
    ]);
    if (!this.viewBuffer) {
      this.viewBuffer = this.device.createBuffer({
        label: "Temporal Seed/shared view",
        size: NATIVE_TEMPORAL_SEED_VIEW_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.viewHandle = this.accounting?.created(
        { kind: "buffer", owner: "NativeTemporalSeed", category: "history", bytes: NATIVE_TEMPORAL_SEED_VIEW_BYTES },
        this.viewBuffer
      );
    }
    this.device.queue.writeBuffer(this.viewBuffer, 0, view);
    const allocation = reusable ? this.active! : this.allocate(width, height);
    this.pending = allocation;
    this.current = current;
    this.pendingPolicy = policy;
    this.classified = false;
    this.prepared = Object.freeze({
      seed: allocation.seed,
      response: allocation.response,
      identity: allocation.identities[this.writeIndex],
      previousIdentity: allocation.identities[this.readIndex],
      view,
      viewBuffer: this.viewBuffer,
      previousValid,
      historyReadIndex: this.readIndex,
      jitter: current.jitter
    });
    return this.prepared;
  }

  private allocate(width: number, height: number): SeedAllocation {
    const textures: GPUTexture[] = [];
    const handles: ResourceHandle[] = [];
    const create = (format: GPUTextureFormat, label: string): GPUTexture => {
      const texture = this.device.createTexture({
        label: `Temporal Seed/${label}`,
        size: [width, height],
        format,
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.COPY_DST
      });
      textures.push(texture);
      const handle = this.accounting?.created(
        {
          kind: "texture",
          category: "resident",
          owner: "NativeTemporalSeed",
          bytes:
            width *
            height *
            (format === "rgba8unorm" ? 4 : format === NATIVE_TEMPORAL_SEED_FORMAT ? NATIVE_TEMPORAL_SEED_BYTES : 16),
          label: texture.label
        },
        texture
      );
      if (handle !== undefined) {
        handles.push(handle);
      }
      return texture;
    };
    try {
      return {
        width,
        height,
        seed: create(NATIVE_TEMPORAL_SEED_FORMAT, "frame"),
        response: create("rgba8unorm", "response"),
        identities: [create("rgba32uint", "identity 0"), create("rgba32uint", "identity 1")],
        handles
      };
    } catch (error) {
      for (const texture of textures) {
        texture.destroy();
      }
      for (const handle of handles) {
        this.accounting?.destroyed(handle);
      }
      throw error;
    }
  }

  /** Binding this transaction to the actual shared command prevents callers
   * from advancing roles on encoding, abort or a deferred frame. */
  attach(command: GPUCommandContext, consumer: NativeTemporalSeedConsumer = "classification"): void {
    if (!this.prepared || this.attached || command.closed || command.device !== this.device) {
      throw new Error("Seed transaction requires one open command on its device");
    }
    this.attached = command;
    this.consumer = consumer;
    command.onBeforeFinish.addOne(() => this.assertCompleteFrame());
    command.onFinished.addOne(() => this.commit(command.gpuDone));
    command.onAborted.addOne(() => this.abort());
  }

  /** Renderer calls this directly before submit: signal observers alone do
   * not propagate validation errors through the command submission API. */
  assertCompleteFrame(): void {
    if (!this.prepared || !this.classified) {
      throw new Error("Seed producer/consumer transaction is incomplete");
    }
  }

  /** With AA disabled, the complete Surface writer proves identity publication.
   * No unused full-screen classification or color history is needed. */
  acceptSurfaceWrite(
    command: GPUCommandContext,
    products: Pick<NativeTemporalSeedFrame, "seed" | "response" | "identity">
  ): void {
    this.acceptProducts(command, products, "surface-writer");
  }

  /** With Native 1.0 inline TAA, the single reconstruction pass consumes
   * seed/response/identity/previousIdentity directly without an extra mask pass. */
  acceptInlineClassification(
    command: GPUCommandContext,
    products: Pick<NativeTemporalSeedFrame, "seed" | "response" | "identity" | "previousIdentity">
  ): void {
    this.acceptProducts(command, products, "inline-taa");
  }

  private acceptProducts(
    command: GPUCommandContext,
    products: Pick<NativeTemporalSeedFrame, "seed" | "response" | "identity"> &
      Partial<Pick<NativeTemporalSeedFrame, "previousIdentity">>,
    consumer: "surface-writer" | "inline-taa"
  ): void {
    if (
      !this.prepared ||
      this.attached !== command ||
      command.closed ||
      this.consumer !== consumer ||
      this.classified
    ) {
      throw new Error("Seed publication requires the current complete command");
    }
    for (const name of ["seed", "response", "identity"] as const) {
      if (products[name] !== this.prepared[name]) {
        throw new Error("Seed publication consumed a stale or mismatched role");
      }
    }
    if (consumer === "inline-taa" && products.previousIdentity !== this.prepared.previousIdentity) {
      throw new Error("Seed inline classification consumed a stale or mismatched previous identity");
    }
    this.classified = true;
  }

  /** Previous submitted camera, shared read-only with pre-Surface effects. */
  get previousCamera(): NativeTemporalSeedCamera {
    if (!this.current) {
      throw new Error("Seed camera requires a prepared frame");
    }
    return this.prepared?.previousValid && this.previous ? this.previous : this.current;
  }

  get frame(): NativeTemporalSeedFrame {
    if (!this.prepared) {
      throw new Error("Seed frame is not prepared");
    }
    return this.prepared;
  }

  assertPreparedFrame(width: number, height: number): void {
    if (this.pending?.width !== width || this.pending.height !== height) {
      throw new Error("Seed physical products do not match the frame");
    }
  }

  importProducts(
    graph: FrameGraph,
    bind: NativeTemporalSeedGraphBinder = (_name, resolve) => resolve(this)
  ): { seed: ResourceId; response: ResourceId; identity: ResourceId } {
    if (!this.prepared) {
      throw new Error("Seed products require preparation");
    }
    const importTexture = (name: string, texture: GPUTexture): ResourceId =>
      graph.import_resource(name, { kind: "imported", domain: "internal-full" }, texture);
    return {
      seed: importTexture(
        "Temporal/Seed",
        bind("seed", (runtime) => runtime.frame.seed)
      ),
      response: importTexture(
        "Temporal/Native response",
        bind("response", (runtime) => runtime.frame.response)
      ),
      identity: importTexture(
        "Temporal/current identity",
        bind("identity", (runtime) => runtime.frame.identity)
      )
    };
  }

  /** Zero-geometry specialization of the existing sky-motion producer. */
  addSkyToGraph(
    graph: FrameGraph,
    products: { seed: ResourceId; response: ResourceId; identity: ResourceId },
    bypass: boolean
  ): void {
    const pass = graph.add("Temporal/empty sky Seed", {}, (_data, resources, context) => {
      const command = context.encoder as GPUCommandContext;
      const pipeline = this.skyPipeline.requirePrepared();
      const group = this.groups.create(this.device, {
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.frame.viewBuffer } },
          { binding: 1, resource: resolveTextureView(resources.get(products.seed)) },
          { binding: 2, resource: resolveTextureView(resources.get(products.response)) },
          { binding: 3, resource: resolveTextureView(resources.get(products.identity)) }
        ]
      });
      const compute = beginNativeComputePass(command, 196, { label: "Temporal/empty sky Seed" });
      compute.setPipeline(pipeline);
      compute.setBindGroup(0, group);
      compute.dispatchWorkgroups(Math.ceil(this.pending!.width / 8), Math.ceil(this.pending!.height / 8));
      compute.end();
      if (bypass) {
        this.acceptSurfaceWrite(command, this.frame);
      }
    });
    pass.write(products.seed);
    pass.write(products.response);
    pass.write(products.identity);
    pass.make_side_effect();
  }

  addClassification(
    graph: FrameGraph,
    products: {
      seed: ResourceId;
      response: ResourceId;
      identity: ResourceId;
      previousIdentity?: ResourceId;
    },
    bind: NativeTemporalSeedGraphBinder = (_name, resolve) => resolve(this),
    debugOnly = false
  ): ResourceId {
    if (!this.prepared || !this.pending) {
      throw new Error("Seed classification requires a prepared transaction");
    }
    const previous =
      products.previousIdentity ??
      graph.import_resource(
        "Temporal/previous identity",
        { kind: "imported", domain: "internal-full" },
        bind("previous-identity", (runtime) => runtime.frame.previousIdentity)
      );
    let output = -1;
    const pass = graph.add("Temporal/Seed classification", {}, (_data, resources, context) => {
      const encoder = resolveGpuEncoder(context);
      if (
        !encoder ||
        !this.pending ||
        !this.attached ||
        (!debugOnly && (this.classified || this.consumer !== "classification"))
      ) {
        throw new Error("Seed classification requires the current producer/consumer command");
      }
      const group = this.groups.create(this.device, {
        layout: this.pipeline.requirePrepared().getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: resolveTextureView(resources.get(products.seed)) },
          { binding: 1, resource: resolveTextureView(resources.get(products.response)) },
          { binding: 2, resource: resolveTextureView(resources.get(products.identity)) },
          { binding: 3, resource: resolveTextureView(resources.get(previous)) },
          { binding: 4, resource: resolveTextureView(resources.get(output)) }
        ]
      });
      const compute = beginNativeComputePass(encoder, 196, { label: "Temporal/Seed classification" });
      compute.setPipeline(this.pipeline.requirePrepared());
      compute.setBindGroup(0, group);
      compute.dispatchWorkgroups(Math.ceil(this.pending!.width / 8), Math.ceil(this.pending!.height / 8));
      compute.end();
      if (!debugOnly) {
        this.classified = true;
      }
    });
    pass.read(products.seed);
    pass.read(products.response);
    pass.read(products.identity);
    pass.read(previous);
    // Identity publication remains a successful scene-frame fact even with AA off.
    if (!debugOnly) {
      pass.make_side_effect();
    }
    output = pass.create("Temporal/classified Seed mask", {
      kind: "transient_texture",
      domain: "internal-full",
      width: this.pending.width,
      height: this.pending.height,
      format: "rgba8unorm",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    return output;
  }

  private commit(fence: Promise<void>): void {
    if (!this.pending || !this.classified) {
      throw new Error("Seed commit lacks complete products");
    }
    if (this.pending !== this.active) {
      this.retire(this.active, this.lastFence);
    }
    this.active = this.pending;
    this.submittedPreviousValid = this.frame.previousValid;
    this.previous = this.current;
    this.policy = this.pendingPolicy;
    this.readIndex = this.writeIndex;
    this.writeIndex = this.readIndex === 0 ? 1 : 0;
    this.lastFence = fence;
    this.invalid = false;
    this.clearPending();
  }

  abort(): void {
    if (this.attached && !this.attached.closed) {
      this.attached.abort(new Error("Seed transaction aborted"));
      return;
    }
    if (this.pending !== this.active) {
      this.retire(this.pending, null);
    }
    this.clearPending();
  }

  private clearPending(): void {
    this.pending = null;
    this.prepared = null;
    this.current = null;
    this.pendingPolicy = null;
    this.attached = null;
    this.classified = false;
  }

  invalidate(): void {
    if (this.pending || this.destroyed) {
      throw new Error("Seed invalidation requires a live frame boundary");
    }
    this.invalid = true;
  }

  get allocatedBytes(): number {
    const bytes = (set: SeedAllocation | null): number =>
      set ? set.width * set.height * NATIVE_TEMPORAL_ALLOCATION_BYTES : 0;
    return this.retiredBytes + bytes(this.active) + (this.pending !== this.active ? bytes(this.pending) : 0) +
      (this.viewBuffer?.size ?? 0);
  }

  /** A successfully submitted empty frame has no Seed consumer. Keep the
   * owner reusable, but retire its last scene allocation at that scene's fence. */
  releaseHistory(): void {
    if (this.pending || this.destroyed) {
      throw new Error("Seed release requires a live frame boundary");
    }
    this.retire(this.active, this.lastFence);
    this.retireViewBuffer();
    this.active = null;
    this.previous = null;
    this.policy = null;
    this.invalid = true;
    this.submittedPreviousValid = false;
    this.groups.clear();
  }

  private retire(set: SeedAllocation | null, fence: Promise<void> | null): void {
    if (!set) {
      return;
    }
    const bytes = set.width * set.height * NATIVE_TEMPORAL_ALLOCATION_BYTES;
    for (const handle of set.handles) {
      this.accounting?.setRetired(handle, fence !== null);
    }
    const release = (): void => {
      set.seed.destroy();
      set.response.destroy();
      for (const texture of set.identities) {
        texture.destroy();
      }
      for (const handle of set.handles) {
        this.accounting?.destroyed(handle);
      }
      if (fence) {
        this.retiredBytes -= bytes;
      }
    };
    if (fence) {
      this.retiredBytes += bytes;
      void fence.then(release, release);
    } else {
      release();
    }
  }

  private retireViewBuffer(): void {
    const buffer = this.viewBuffer;
    const handle = this.viewHandle;
    if (!buffer) {
      return;
    }
    const fence = this.lastFence;
    this.viewBuffer = null;
    this.viewHandle = undefined;
    const release = (): void => {
      buffer.destroy();
      if (handle) {
        this.accounting?.destroyed(handle);
      }
      if (fence) {
        this.retiredBytes -= NATIVE_TEMPORAL_SEED_VIEW_BYTES;
      }
    };
    if (fence) {
      this.retiredBytes += NATIVE_TEMPORAL_SEED_VIEW_BYTES;
      if (handle) {
        this.accounting?.setRetired(handle, true);
      }
      void fence.then(release, release);
    } else {
      release();
    }
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.abort();
    this.retire(this.active, this.lastFence);
    this.retireViewBuffer();
    this.active = null;
    this.groups.clear();
    this.destroyed = true;
  }
}
