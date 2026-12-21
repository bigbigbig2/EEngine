import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { resolveGpuEncoder } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { GPU_INSTANCE_RECORD_STRIDE } from "../../gpu/GpuInstanceAbi.js";
import {
  packNativeTemporalSeedView,
  NATIVE_TEMPORAL_ALLOCATION_BYTES,
  NATIVE_TEMPORAL_IDENTITY_BYTES,
  NATIVE_TEMPORAL_IDENTITY_FORMAT,
  NATIVE_TEMPORAL_INSTANCE_REV_STRIDE,
  NATIVE_TEMPORAL_SEED_BYTES,
  NATIVE_TEMPORAL_SEED_FORMAT,
  NATIVE_TEMPORAL_SEED_VIEW_BYTES
} from "../../gpu/FinalPixelAbi.js";
import {
  NATIVE_TEMPORAL_MIP_DISOCCLUSION_WGSL,
  NATIVE_TEMPORAL_SEED_CLASSIFY_WGSL,
  NATIVE_TEMPORAL_SKY_CLEAR_WGSL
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

export interface NativeTemporalSeedPrepareOptions {
  /** High-water physical instance slot capacity for ping-pong revision table sizing. */
  readonly instanceCapacity?: number;
  /** True only when wind-animated geometry, ground cover, or impostors need dynamic_velocity. */
  readonly hasDynamicVelocity?: boolean;
}

interface SeedAllocation {
  readonly width: number;
  readonly height: number;
  readonly response: GPUTexture;
  readonly identities: readonly [GPUTexture, GPUTexture];
  dynamicVelocity: GPUTexture | null;
  readonly handles: ResourceHandle[];
}

export interface NativeTemporalSeedFrame {
  /** Lazy dynamic_velocity (rg32uint, full-res when hasDynamicVelocity else 1x1 dummy). */
  readonly seed: GPUTexture;
  readonly hasDynamicVelocity: boolean;
  readonly response: GPUTexture;
  /** Current-frame r32uint instance_id_tex (4 B/px, written directly by Visibility Raster). */
  readonly identity: GPUTexture;
  /** Previous-frame r32uint instance_id_tex (4 B/px). */
  readonly previousIdentity: GPUTexture;
  /** Single ping-pong buffer holding [curr | prev] per-instance vec4u revision metadata (16 B/inst). */
  readonly instanceRevs: GPUBuffer;
  readonly currRevBase: number;
  readonly prevRevBase: number;
  readonly revCapacity: number;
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

const MIN_INSTANCE_REV_CAPACITY = 1024;

function nextPow2Capacity(needed: number): number {
  let cap = MIN_INSTANCE_REV_CAPACITY;
  while (cap < needed) {
    cap *= 2;
  }
  return cap;
}

/**
 * Lossless factorized Temporal owner shared by production Native and its direct consumers.
 *
 * Wave 2 (W2.3) Architecture:
 * - Per-pixel identity factorized from 128-bit `rgba32uint` (32 B/px ping-pong) to 32-bit
 *   `r32uint` `instance_id_tex` (8 B/px ping-pong, written directly by Visibility Raster) +
 *   single ping-pong `instanceRevs` buffer (`2 * capacity * 16 B`, L2-resident) written in
 *   `view_geometry_instances`. 100% bit-exact lossless 128-bit revision parity.
 * - Analytic 4-FMA static reprojection (`prev_clip_from_curr_ndc` computed in Float64) +
 *   on-the-fly rigid `source_instances` reprojection + lazy `dynamicVelocity` (`rg32uint`,
 *   allocated ONLY when wind/groundCover/impostors are active; 0 B on static/rigid scenes).
 */
export class NativeTemporalSeed {
  async preparePipelines(): Promise<void> {
    await Promise.all([
      this.pipeline.prepare(),
      this.skyPipeline.prepare(),
      this.mipDisoccPipeline.prepare()
    ]);
  }

  private readonly pipeline: PreparedComputePipeline;
  private readonly skyPipeline: PreparedComputePipeline;
  private readonly mipDisoccPipeline: PreparedComputePipeline;
  private readonly groups = new GpuBindGroupCache();
  private readonly dummyDynamicVelocity: GPUTexture;
  private readonly dummyDynamicHandle?: ResourceHandle;
  readonly dummySourceInstances: GPUBuffer;
  private readonly dummySourceHandle?: ResourceHandle;
  private viewBuffer: GPUBuffer | null = null;
  private viewHandle?: ResourceHandle;
  private instanceRevsBuffer: GPUBuffer | null = null;
  private instanceRevsHandle?: ResourceHandle;
  private revCapacity = 0;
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
    return this.active?.dynamicVelocity ?? this.dummyDynamicVelocity;
  }

  /** Read-only GPU handle to the last committed r32uint identity texture for validation oracles. */
  oracleIdentityTexture(): GPUTexture | null {
    return this.active?.identities[this.readIndex] ?? null;
  }

  /** Read-only GPU handle to the current TemporalSeed view uniform buffer for cold diagnostics. */
  oracleViewBuffer(): GPUBuffer | null {
    return this.viewBuffer;
  }

  /** Read-only GPU handle to the [curr | prev] instance revision buffer; after commit the view buffer's
   * rev_control.x addresses the committed frame's half (cold diagnostics, never allocates or submits). */
  oracleInstanceRevsBuffer(): GPUBuffer | null {
    return this.instanceRevsBuffer;
  }

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting,
    programs?: NativeTemporalSeed
  ) {
    if (
      device.limits.maxStorageTexturesPerShaderStage < 4 ||
      device.limits.maxSampledTexturesPerShaderStage < 5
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
        },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        {
          binding: 6,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", minBindingSize: NATIVE_TEMPORAL_SEED_VIEW_BYTES }
        },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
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
            code: NATIVE_TEMPORAL_SKY_CLEAR_WGSL
          }),
          entryPoint: "main"
        }
      });
    const mipDisoccLayout = device.createBindGroupLayout({
      label: "Temporal/mip disocclusion layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", minBindingSize: NATIVE_TEMPORAL_SEED_VIEW_BYTES }
        },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        {
          binding: 8,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format: "r8unorm", access: "write-only" }
        }
      ]
    });
    this.mipDisoccPipeline =
      programs?.mipDisoccPipeline ??
      new PreparedComputePipeline(device, {
        label: "Temporal/mip disocclusion",
        layout: device.createPipelineLayout({ bindGroupLayouts: [mipDisoccLayout] }),
        compute: {
          module: device.createShaderModule({
            label: "Temporal/mip disocclusion",
            code: NATIVE_TEMPORAL_MIP_DISOCCLUSION_WGSL
          }),
          entryPoint: "main"
        }
      });
    this.dummyDynamicVelocity = device.createTexture({
      label: "Temporal Seed/dummy dynamic velocity",
      size: [1, 1],
      format: NATIVE_TEMPORAL_SEED_FORMAT,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST
    });
    this.dummyDynamicHandle = accounting?.created(
      {
        kind: "texture",
        owner: "NativeTemporalSeed",
        category: "history",
        bytes: NATIVE_TEMPORAL_SEED_BYTES,
        label: this.dummyDynamicVelocity.label
      },
      this.dummyDynamicVelocity
    );
    this.dummySourceInstances = device.createBuffer({
      label: "Temporal Seed/dummy source instances",
      size: GPU_INSTANCE_RECORD_STRIDE,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    this.dummySourceHandle = accounting?.created(
      {
        kind: "buffer",
        owner: "NativeTemporalSeed",
        category: "history",
        bytes: GPU_INSTANCE_RECORD_STRIDE,
        label: this.dummySourceInstances.label
      },
      this.dummySourceInstances
    );
    void device.lost.then(() => this.destroy());
  }

  prepare(
    width: number,
    height: number,
    policy: "native" | "upscale",
    camera: NativeTemporalSeedCamera,
    cut = false,
    options?: NativeTemporalSeedPrepareOptions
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

    const neededInstances = Math.max(1, options?.instanceCapacity ?? MIN_INSTANCE_REV_CAPACITY);
    const revsGrew = this.ensureInstanceRevs(neededInstances);
    const hasDynamicVelocity = options?.hasDynamicVelocity === true;

    const reusable =
      !revsGrew && this.active?.width === width && this.active.height === height && this.policy === policy;
    const previousValid = reusable && !this.invalid && !cut && this.previous !== null;
    const previous = previousValid ? this.previous! : current;
    const currRevBase = this.writeIndex * this.revCapacity;
    const prevRevBase = this.readIndex * this.revCapacity;
    const view = packNativeTemporalSeedView(
      width,
      height,
      previousValid,
      [current.inverseProjection, current.inverseView, previous.view, previous.projection],
      {
        hasDynamicVelocity,
        currRevBase,
        prevRevBase,
        revCapacity: this.revCapacity
      }
    );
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
    const allocation =
      this.active?.width === width && this.active.height === height && this.policy === policy
        ? this.active
        : this.allocate(width, height, hasDynamicVelocity);
    if (hasDynamicVelocity && allocation.dynamicVelocity === null) {
      this.allocateDynamicVelocity(allocation);
    }
    this.pending = allocation;
    this.current = current;
    this.pendingPolicy = policy;
    this.classified = false;
    this.prepared = Object.freeze({
      seed: hasDynamicVelocity ? allocation.dynamicVelocity! : this.dummyDynamicVelocity,
      hasDynamicVelocity,
      response: allocation.response,
      identity: allocation.identities[this.writeIndex],
      previousIdentity: allocation.identities[this.readIndex],
      instanceRevs: this.instanceRevsBuffer!,
      currRevBase,
      prevRevBase,
      revCapacity: this.revCapacity,
      view,
      viewBuffer: this.viewBuffer,
      previousValid,
      historyReadIndex: this.readIndex,
      jitter: current.jitter
    });
    return this.prepared;
  }

  private ensureInstanceRevs(neededInstances: number): boolean {
    if (this.instanceRevsBuffer !== null && neededInstances <= this.revCapacity) {
      return false;
    }
    const nextCap = nextPow2Capacity(neededInstances);
    const nextBytes = nextCap * 2 * NATIVE_TEMPORAL_INSTANCE_REV_STRIDE;
    const nextBuffer = this.device.createBuffer({
      label: "Temporal Seed/ping-pong instance revisions",
      size: nextBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    });
    const nextHandle = this.accounting?.created(
      {
        kind: "buffer",
        owner: "NativeTemporalSeed",
        category: "history",
        bytes: nextBytes,
        label: nextBuffer.label
      },
      nextBuffer
    );
    const prevBuffer = this.instanceRevsBuffer;
    const prevHandle = this.instanceRevsHandle;
    this.instanceRevsBuffer = nextBuffer;
    this.instanceRevsHandle = nextHandle;
    this.revCapacity = nextCap;
    if (prevBuffer !== null) {
      const fence = this.lastFence;
      const prevBytes = prevBuffer.size;
      const release = (): void => {
        prevBuffer.destroy();
        if (prevHandle !== undefined) {
          this.accounting?.destroyed(prevHandle);
        }
        if (fence) {
          this.retiredBytes -= prevBytes;
        }
      };
      if (fence) {
        this.retiredBytes += prevBytes;
        if (prevHandle !== undefined) {
          this.accounting?.setRetired(prevHandle, true);
        }
        void fence.then(release, release);
      } else {
        release();
      }
    }
    return true;
  }

  private allocateDynamicVelocity(allocation: SeedAllocation): void {
    const texture = this.device.createTexture({
      label: "Temporal Seed/dynamic velocity",
      size: [allocation.width, allocation.height],
      format: NATIVE_TEMPORAL_SEED_FORMAT,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST
    });
    const handle = this.accounting?.created(
      {
        kind: "texture",
        category: "resident",
        owner: "NativeTemporalSeed",
        bytes: allocation.width * allocation.height * NATIVE_TEMPORAL_SEED_BYTES,
        label: texture.label
      },
      texture
    );
    if (handle !== undefined) {
      allocation.handles.push(handle);
    }
    allocation.dynamicVelocity = texture;
  }

  private allocate(width: number, height: number, hasDynamicVelocity: boolean): SeedAllocation {
    const textures: GPUTexture[] = [];
    const handles: ResourceHandle[] = [];
    const create = (format: GPUTextureFormat, label: string, bpp: number): GPUTexture => {
      const texture = this.device.createTexture({
        label: `Temporal Seed/${label}`,
        size: [width, height],
        format,
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.COPY_DST
      });
      textures.push(texture);
      const handle = this.accounting?.created(
        {
          kind: "texture",
          category: "resident",
          owner: "NativeTemporalSeed",
          bytes: width * height * bpp,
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
      const allocation: SeedAllocation = {
        width,
        height,
        response: create("rgba8unorm", "response", 4),
        identities: [
          create(NATIVE_TEMPORAL_IDENTITY_FORMAT, "identity 0", NATIVE_TEMPORAL_IDENTITY_BYTES),
          create(NATIVE_TEMPORAL_IDENTITY_FORMAT, "identity 1", NATIVE_TEMPORAL_IDENTITY_BYTES)
        ],
        dynamicVelocity: null,
        handles
      };
      if (hasDynamicVelocity) {
        this.allocateDynamicVelocity(allocation);
      }
      return allocation;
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
    products: Pick<NativeTemporalSeedFrame, "response" | "identity"> &
      Partial<Pick<NativeTemporalSeedFrame, "seed">>
  ): void {
    this.acceptProducts(command, products, "surface-writer");
  }

  /** With Native 1.0 inline TAA, the single reconstruction pass consumes
   * response/identity/previousIdentity directly without an extra mask pass. */
  acceptInlineClassification(
    command: GPUCommandContext,
    products: Pick<NativeTemporalSeedFrame, "response" | "identity" | "previousIdentity"> &
      Partial<Pick<NativeTemporalSeedFrame, "seed">>
  ): void {
    this.acceptProducts(command, products, "inline-taa");
  }

  private acceptProducts(
    command: GPUCommandContext,
    products: Pick<NativeTemporalSeedFrame, "response" | "identity"> &
      Partial<Pick<NativeTemporalSeedFrame, "seed" | "previousIdentity">>,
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
    for (const name of ["response", "identity"] as const) {
      if (products[name] !== this.prepared[name]) {
        throw new Error("Seed publication consumed a stale or mismatched role");
      }
    }
    if (products.seed !== undefined && products.seed !== this.prepared.seed) {
      throw new Error("Seed publication consumed a stale or mismatched dynamic velocity role");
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
  ): { seed: ResourceId; response: ResourceId; identity: ResourceId; instanceRevs: ResourceId } {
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
      ),
      instanceRevs: graph.import_resource(
        "Temporal/instance revisions",
        { kind: "imported" },
        bind("instance-revs", (runtime) => runtime.frame.instanceRevs)
      )
    };
  }

  /** Zero-geometry specialization: stamps sky identity (r32uint) & response. */
  addSkyToGraph(
    graph: FrameGraph,
    products: { seed?: ResourceId; response: ResourceId; identity: ResourceId },
    bypass: boolean
  ): void {
    const pass = graph.add("Temporal/empty sky Seed", {}, (_data, resources, context) => {
      const command = context.encoder as GPUCommandContext;
      const pipeline = this.skyPipeline.requirePrepared();
      const group = this.groups.create(this.device, {
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.frame.viewBuffer } },
          { binding: 1, resource: resolveTextureView(resources.get(products.response)) },
          { binding: 2, resource: resolveTextureView(resources.get(products.identity)) }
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
      depth: ResourceId;
      viewBuffer?: ResourceId;
      instanceRevs?: ResourceId;
      sourceInstances?: ResourceId;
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
    const viewBufferId =
      products.viewBuffer ??
      graph.import_resource(
        "Temporal/classify Seed view",
        { kind: "imported" },
        bind("classify-view-buffer", (runtime) => runtime.frame.viewBuffer)
      );
    const instanceRevsId =
      products.instanceRevs ??
      graph.import_resource(
        "Temporal/classify instance revisions",
        { kind: "imported" },
        bind("classify-instance-revs", (runtime) => runtime.frame.instanceRevs)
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
          { binding: 4, resource: resolveTextureView(resources.get(output)) },
          { binding: 5, resource: resolveTextureView(resources.get(products.depth)) },
          { binding: 6, resource: { buffer: resources.get(viewBufferId) as GPUBuffer } },
          { binding: 7, resource: { buffer: resources.get(instanceRevsId) as GPUBuffer } },
          {
            binding: 8,
            resource: {
              buffer:
                products.sourceInstances !== undefined
                  ? (resources.get(products.sourceInstances) as GPUBuffer)
                  : this.dummySourceInstances
            }
          }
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
    pass.read(products.depth);
    pass.read(viewBufferId);
    pass.read(instanceRevsId);
    if (products.sourceInstances !== undefined) {
      pass.read(products.sourceInstances);
    }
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

  /**
   * M6 §2.3 lightweight (< 0.08 ms) pre-GBuffer de-occlusion MIP safety factor (`r8unorm`, transient).
   * Compares current depth + r32uint identity against previous_depth + previous_identity so deferred/VisBuffer
   * shading only applies negative TSR MIP bias (`log2(s) - 0.25`) on temporally matched pixels (`d_safe = 1`),
   * holding newly disoccluded pixels at `gradScale = 1.0` (`d_safe = 0`).
   */
  addMipDisocclusionToGraph(
    graph: FrameGraph,
    products: {
      readonly depth: ResourceId;
      readonly previousDepth: ResourceId;
      readonly identity: ResourceId;
      readonly previousIdentity?: ResourceId;
      readonly seed: ResourceId;
      readonly viewBuffer?: ResourceId;
      readonly instanceRevs?: ResourceId;
      readonly sourceInstances?: ResourceId;
    },
    bind: NativeTemporalSeedGraphBinder = (_name, resolve) => resolve(this)
  ): ResourceId {
    if (!this.pending || !this.attached || this.destroyed) {
      throw new Error("Mip disocclusion requires an attached NativeTemporalSeed frame");
    }
    const prevId =
      products.previousIdentity ??
      graph.import_resource(
        "Temporal/mip previous identity",
        { kind: "imported", domain: "internal-full" },
        bind("mip-previous-identity", (runtime) => runtime.frame.previousIdentity)
      );
    const viewBufferId =
      products.viewBuffer ??
      graph.import_resource(
        "Temporal/mip seed view",
        { kind: "imported" },
        bind("mip-seed-view", (runtime) => runtime.frame.viewBuffer)
      );
    const instanceRevsId =
      products.instanceRevs ??
      graph.import_resource(
        "Temporal/mip instance revs",
        { kind: "imported" },
        bind("mip-instance-revs", (runtime) => runtime.frame.instanceRevs)
      );
    const ownerRef = bind("mip-disocc-owner", (runtime) => ({ runtime }));
    let output = -1;
    const pass = graph.add("Temporal/mip disocclusion", { ownerRef }, (data, resources, context) => {
      const encoder = resolveGpuEncoder(context);
      const runtime = data.ownerRef.runtime;
      if (!encoder || !runtime.pending) {
        return;
      }
      const pipe = runtime.mipDisoccPipeline.requirePrepared();
      const group = runtime.groups.create(runtime.device, {
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: resolveTextureView(resources.get(products.depth)) },
          { binding: 1, resource: resolveTextureView(resources.get(products.previousDepth)) },
          { binding: 2, resource: resolveTextureView(resources.get(products.identity)) },
          { binding: 3, resource: resolveTextureView(resources.get(prevId)) },
          { binding: 4, resource: resolveTextureView(resources.get(products.seed)) },
          { binding: 5, resource: { buffer: resources.get(viewBufferId) as GPUBuffer } },
          { binding: 6, resource: { buffer: resources.get(instanceRevsId) as GPUBuffer } },
          {
            binding: 7,
            resource: {
              buffer:
                products.sourceInstances !== undefined
                  ? (resources.get(products.sourceInstances) as GPUBuffer)
                  : runtime.dummySourceInstances
            }
          },
          { binding: 8, resource: resolveTextureView(resources.get(output)) }
        ]
      });
      const compute = beginNativeComputePass(encoder, 397, { label: "Temporal/mip disocclusion" });
      compute.setPipeline(pipe);
      compute.setBindGroup(0, group);
      compute.dispatchWorkgroups(Math.ceil(runtime.pending.width / 8), Math.ceil(runtime.pending.height / 8));
      compute.end();
    });
    pass.read(products.depth);
    pass.read(products.previousDepth);
    pass.read(products.identity);
    pass.read(prevId);
    pass.read(products.seed);
    pass.read(viewBufferId);
    pass.read(instanceRevsId);
    if (products.sourceInstances !== undefined) {
      pass.read(products.sourceInstances);
    }
    output = pass.create("Temporal/mip disocclusion safety", {
      kind: "transient_texture",
      domain: "internal-full",
      width: this.pending.width,
      height: this.pending.height,
      format: "r8unorm",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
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

  private allocationBytes(set: SeedAllocation | null): number {
    if (!set) {
      return 0;
    }
    const base = set.width * set.height * NATIVE_TEMPORAL_ALLOCATION_BYTES;
    const dyn = set.dynamicVelocity ? set.width * set.height * NATIVE_TEMPORAL_SEED_BYTES : 0;
    return base + dyn;
  }

  get allocatedBytes(): number {
    return (
      this.retiredBytes +
      this.allocationBytes(this.active) +
      (this.pending !== this.active ? this.allocationBytes(this.pending) : 0) +
      (this.viewBuffer?.size ?? 0) +
      (this.instanceRevsBuffer?.size ?? 0)
    );
  }

  /** A successfully submitted empty frame has no Seed consumer. Keep the
   * owner reusable, but retire its last scene allocation at that scene's fence. */
  releaseHistory(): void {
    if (this.pending || this.destroyed) {
      throw new Error("Seed release requires a live frame boundary");
    }
    this.retire(this.active, this.lastFence);
    this.retireViewBuffer();
    this.retireInstanceRevsBuffer();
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
    const bytes = this.allocationBytes(set);
    for (const handle of set.handles) {
      this.accounting?.setRetired(handle, fence !== null);
    }
    const release = (): void => {
      set.dynamicVelocity?.destroy();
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

  private retireInstanceRevsBuffer(): void {
    const buffer = this.instanceRevsBuffer;
    const handle = this.instanceRevsHandle;
    if (!buffer) {
      return;
    }
    const fence = this.lastFence;
    const bytes = buffer.size;
    this.instanceRevsBuffer = null;
    this.instanceRevsHandle = undefined;
    this.revCapacity = 0;
    const release = (): void => {
      buffer.destroy();
      if (handle) {
        this.accounting?.destroyed(handle);
      }
      if (fence) {
        this.retiredBytes -= bytes;
      }
    };
    if (fence) {
      this.retiredBytes += bytes;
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
    this.retireInstanceRevsBuffer();
    const fence = this.lastFence;
    const dummyVel = this.dummyDynamicVelocity;
    const dummyVelHandle = this.dummyDynamicHandle;
    const dummySrc = this.dummySourceInstances;
    const dummySrcHandle = this.dummySourceHandle;
    const releaseDummies = (): void => {
      dummyVel.destroy();
      dummySrc.destroy();
      if (dummyVelHandle) {
        this.accounting?.destroyed(dummyVelHandle);
      }
      if (dummySrcHandle) {
        this.accounting?.destroyed(dummySrcHandle);
      }
    };
    if (fence) {
      void fence.then(releaseDummies, releaseDummies);
    } else {
      releaseDummies();
    }
    this.active = null;
    this.groups.clear();
    this.destroyed = true;
  }
}
