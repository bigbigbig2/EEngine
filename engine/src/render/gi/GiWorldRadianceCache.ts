import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import {
  GI_WRC_ATLAS_HEIGHT,
  GI_WRC_ATLAS_WIDTH,
  GI_WRC_MAX_UPDATES,
  GI_WRC_META_BYTES,
  GI_WRC_NEAR_RADIUS,
  GI_WRC_OCT_CELLS,
  GI_WRC_PARAMS_BYTES,
  GI_WRC_QUEUE_ITEM_BYTES,
  GI_WRC_SPACING_L0,
  GI_WRC_SPACING_L1,
  GI_WRC_STAGING_CELL_BYTES,
  GI_WRC_STEADY_UPDATES,
  GI_WRC_TOTAL_SLOTS,
  giWrcCommitWgsl,
  giWrcOrigin,
  giWrcSelectWgsl,
  giWrcUpdateWgsl,
} from "../../shaders/gi/gi_world_radiance_cache.js";
import type { GiSurfaceCache } from "./GiSurfaceCache.js";
import type { GiWorldSdf } from "./GiWorldSdf.js";
import { GI_DIRTY_BOX_LIMIT, giPackDirtyBoxes, type GiDirtyBox } from "./GiDynamicClassifier.js";

export interface GiWrcLookupResources {
  readonly params: GPUBuffer;
  readonly meta: GPUBuffer;
  readonly atlas: GPUTexture;
  readonly atlasView: GPUTextureView;
}

export interface GiWrcMarkResources {
  readonly params: GPUBuffer;
  readonly marks: GPUBuffer;
}

export interface GiWrcStepInput {
  readonly worldSdf: GiWorldSdf;
  readonly surfaceCache: GiSurfaceCache;
  readonly referenceCamera: readonly [number, number, number];
  readonly physical: PhysicalEnvironmentView | null;
  readonly authoredEnvironment: GPUTextureView | null;
  readonly frameIndex: number;
  readonly lightingResponse: 0 | 1 | 2;
  readonly nearRadius?: number;
}

interface WrcCorePipelines {
  readonly select: GPUComputePipeline;
  readonly commit: GPUComputePipeline;
}

const corePipelineCache = new WeakMap<GPUDevice, Promise<WrcCorePipelines>>();
const updatePipelineCache = new WeakMap<GPUDevice, Map<boolean, Promise<GPUComputePipeline>>>();

function compileCompute(
  device: GPUDevice,
  label: string,
  code: string,
  entryPoint: string,
  priority: PipelineCompilationPriority
): Promise<GPUComputePipeline> {
  const queue = PipelineCompilationQueue.forDevice(device);
  const module = device.createShaderModule({ label, code });
  return queue.run(
    () =>
      device.createComputePipelineAsync({
        label,
        layout: "auto",
        compute: { module, entryPoint },
      }),
    label,
    priority
  );
}

function compileCorePipelines(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<WrcCorePipelines> {
  let pending = corePipelineCache.get(device);
  if (pending === undefined) {
    pending = Promise.all([
      compileCompute(device, "GI/WRC select", giWrcSelectWgsl(), "gi_wrc_select", priority),
      compileCompute(device, "GI/WRC commit", giWrcCommitWgsl(), "gi_wrc_commit", priority),
    ]).then(([select, commit]) => ({ select, commit }));
    corePipelineCache.set(device, pending);
    void pending.catch(() => {
      corePipelineCache.delete(device);
    });
  }
  return pending;
}

function compileUpdatePipeline(
  device: GPUDevice,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal
): Promise<GPUComputePipeline> {
  let byPhysical = updatePipelineCache.get(device);
  if (byPhysical === undefined) {
    byPhysical = new Map();
    updatePipelineCache.set(device, byPhysical);
  }
  let pending = byPhysical.get(physical);
  if (pending === undefined) {
    const label = physical ? "GI/WRC update (physical)" : "GI/WRC update (authored)";
    pending = compileCompute(device, label, giWrcUpdateWgsl(physical), "gi_wrc_update", priority);
    byPhysical.set(physical, pending);
    void pending.catch(() => {
      byPhysical!.delete(physical);
    });
  }
  return pending;
}

/**
 * G6-W World-layer owner for the 2-level sparse World Radiance Cache (WRC).
 * Maintains a 12x6x12 x 2 toroidal clipmap of full-sphere 8x8 octahedral far-field
 * radiance probes (~0.97 MiB total), updated once per primary-View serial after
 * `GiSurfaceCache.step()` and read O(1) by screen probes past `R_near = 8.5 m`.
 */
export class GiWorldRadianceCache {
  private readonly device: GPUDevice;
  private readonly accounting: ResourceAccounting | undefined;
  private readonly handles: ResourceHandle[] = [];
  private readonly paramsUniform: GPUBuffer;
  private readonly meta: GPUBuffer;
  private readonly marks: GPUBuffer;
  private readonly queue: GPUBuffer;
  private readonly staging: GPUBuffer;
  private readonly stagingMeta: GPUBuffer;
  private readonly indirectArgs: GPUBuffer;
  private readonly dirtyBoxesBuffer: GPUBuffer;
  private readonly atlas: GPUTexture;
  private readonly atlasView: GPUTextureView;
  private readonly paramsBuf = new ArrayBuffer(GI_WRC_PARAMS_BYTES);
  private readonly paramsI32 = new Int32Array(this.paramsBuf);
  private readonly paramsU32 = new Uint32Array(this.paramsBuf);
  private readonly paramsF32 = new Float32Array(this.paramsBuf);
  private readonly totalBytes: number;
  private pipelines: WrcCorePipelines | null = null;
  private readonly updatePipelines = new Map<boolean, GPUComputePipeline>();
  private readonly pendingVariants = new Set<boolean>();
  private readonly pendingJobs = new Set<Promise<void>>();
  private selectBindGroup: GPUBindGroup | null = null;
  private commitBindGroup: GPUBindGroup | null = null;
  private updateG3NonPhysical: GPUBindGroup | null = null;
  private updateG3Physical: GPUBindGroup | null = null;
  private dummyEnvTex: GPUTexture | null = null;
  private dummyEnvView: GPUTextureView | null = null;
  private stopped = false;
  private resetPending = true;
  private steps = 0;
  private invalidations = 0;
  private rrCursor = 0;
  private pendingDirtyBoxCount = 0;
  private dirtyBoxesZeroed = true;

  private constructor(device: GPUDevice, accounting: ResourceAccounting | undefined) {
    this.device = device;
    this.accounting = accounting;
    let bytes = 0;
    const rw = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;

    const makeBuf = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const aligned = Math.max(16, Math.ceil(size / 16) * 16);
      const buf = device.createBuffer({ label, size: aligned, usage });
      bytes += aligned;
      if (accounting !== undefined) {
        this.handles.push(
          accounting.created(
            { kind: "buffer", category: "resident", owner: "GI/world radiance cache", label, bytes: aligned },
            buf
          )
        );
      }
      return buf;
    };

    this.paramsUniform = makeBuf(
      "GI/WRC params",
      GI_WRC_PARAMS_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    this.meta = makeBuf("GI/WRC meta", GI_WRC_TOTAL_SLOTS * GI_WRC_META_BYTES, rw);
    this.marks = makeBuf("GI/WRC marks", GI_WRC_TOTAL_SLOTS * 4, rw);
    this.queue = makeBuf("GI/WRC queue", GI_WRC_MAX_UPDATES * GI_WRC_QUEUE_ITEM_BYTES, rw);
    this.staging = makeBuf(
      "GI/WRC staging",
      GI_WRC_MAX_UPDATES * GI_WRC_OCT_CELLS * GI_WRC_STAGING_CELL_BYTES,
      rw
    );
    this.stagingMeta = makeBuf("GI/WRC staging meta", GI_WRC_MAX_UPDATES * GI_WRC_META_BYTES, rw);
    this.indirectArgs = makeBuf(
      "GI/WRC indirect args",
      16,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    );
    this.dirtyBoxesBuffer = makeBuf(
      "GI/WRC dirty boxes",
      (1 + GI_DIRTY_BOX_LIMIT * 2) * 16,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );

    const atlasBytes = GI_WRC_ATLAS_WIDTH * GI_WRC_ATLAS_HEIGHT * 8;
    this.atlas = device.createTexture({
      label: "GI/WRC octahedral atlas",
      size: [GI_WRC_ATLAS_WIDTH, GI_WRC_ATLAS_HEIGHT],
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this.atlasView = this.atlas.createView();
    bytes += atlasBytes;
    if (accounting !== undefined) {
      this.handles.push(
        accounting.created(
          {
            kind: "texture",
            category: "resident",
            owner: "GI/world radiance cache",
            label: this.atlas.label,
            bytes: atlasBytes,
          },
          this.atlas
        )
      );
    }

    // Zero-initialize params (origin0.w = 0 => disabled until first step), meta (valid=0), marks.
    device.queue.writeBuffer(this.paramsUniform, 0, new Uint32Array(GI_WRC_PARAMS_BYTES / 4));
    device.queue.writeBuffer(this.meta, 0, new Uint32Array((GI_WRC_TOTAL_SLOTS * GI_WRC_META_BYTES) / 4));
    device.queue.writeBuffer(this.marks, 0, new Uint32Array(GI_WRC_TOTAL_SLOTS));
    device.queue.writeBuffer(this.dirtyBoxesBuffer, 0, new Uint32Array(4));
    this.totalBytes = bytes;
  }

  static prewarm(
    device: GPUDevice,
    physical: boolean,
    priority = PipelineCompilationPriority.Background
  ): Promise<void> {
    return Promise.all([
      compileCorePipelines(device, priority),
      compileUpdatePipeline(device, physical, priority),
    ]).then(() => undefined);
  }

  static async create(
    device: GPUDevice,
    accounting?: ResourceAccounting,
    initialPhysical?: boolean
  ): Promise<GiWorldRadianceCache> {
    const owner = new GiWorldRadianceCache(device, accounting);
    owner.trackJob(
      compileCorePipelines(device).then((compiled) => {
        if (owner.stopped) return;
        owner.pipelines = compiled;
      })
    );
    if (initialPhysical !== undefined) {
      owner.ensureUpdateVariant(initialPhysical);
    } else {
      owner.ensureUpdateVariant(false);
      owner.ensureUpdateVariant(true);
    }
    return owner;
  }

  private trackJob(job: Promise<void>): void {
    const tracked = job.catch(() => undefined).finally(() => {
      this.pendingJobs.delete(tracked);
    });
    this.pendingJobs.add(tracked);
  }

  private ensureUpdateVariant(physical: boolean): void {
    if (this.stopped || this.updatePipelines.has(physical) || this.pendingVariants.has(physical)) {
      return;
    }
    this.pendingVariants.add(physical);
    this.trackJob(
      compileUpdatePipeline(this.device, physical)
        .then((compiled) => {
          if (this.stopped) return;
          this.updatePipelines.set(physical, compiled);
        })
        .finally(() => {
          this.pendingVariants.delete(physical);
        })
    );
  }

  get ready(): boolean {
    return !this.stopped && this.pipelines !== null && this.updatePipelines.size > 0;
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get lookupResources(): GiWrcLookupResources {
    return {
      params: this.paramsUniform,
      meta: this.meta,
      atlas: this.atlas,
      atlasView: this.atlasView,
    };
  }

  private getDummyEnvironment(): GPUTextureView {
    if (this.dummyEnvView === null) {
      const tex = this.device.createTexture({
        label: "GI/WRC dummy environment",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING,
      });
      this.dummyEnvTex = tex;
      this.dummyEnvView = tex.createView();
    }
    return this.dummyEnvView;
  }

  private ensureStaticBindGroups(pipes: WrcCorePipelines): void {
    if (this.selectBindGroup === null) {
      this.selectBindGroup = this.device.createBindGroup({
        label: "GI/WRC select g0",
        layout: pipes.select.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.paramsUniform } },
          { binding: 1, resource: { buffer: this.meta } },
          { binding: 2, resource: { buffer: this.marks } },
          { binding: 3, resource: { buffer: this.queue } },
          { binding: 4, resource: { buffer: this.indirectArgs } },
          { binding: 5, resource: { buffer: this.dirtyBoxesBuffer } },
        ],
      });
    }
    if (this.commitBindGroup === null) {
      this.commitBindGroup = this.device.createBindGroup({
        label: "GI/WRC commit g0",
        layout: pipes.commit.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.queue } },
          { binding: 1, resource: { buffer: this.staging } },
          { binding: 2, resource: { buffer: this.stagingMeta } },
          { binding: 3, resource: { buffer: this.meta } },
          { binding: 4, resource: this.atlasView },
        ],
      });
    }
  }

  get markResources(): GiWrcMarkResources {
    return {
      params: this.paramsUniform,
      marks: this.marks,
    };
  }

  get diagnostics() {
    return Object.freeze({
      ready: this.ready,
      steps: this.steps,
      invalidations: this.invalidations,
      bytes: this.totalBytes,
      slots: GI_WRC_TOTAL_SLOTS,
    });
  }

  /** Uploads G3a/G3b local dirty boxes so overlapping WRC probes refresh immediately in Tier 0. */
  setDirtyBoxes(boxes: readonly GiDirtyBox[]): void {
    if (this.stopped) return;
    if (boxes.length === 0) {
      if (!this.dirtyBoxesZeroed) {
        this.device.queue.writeBuffer(this.dirtyBoxesBuffer, 0, new Uint32Array(4));
        this.dirtyBoxesZeroed = true;
      }
      this.pendingDirtyBoxCount = 0;
      return;
    }
    const packed = giPackDirtyBoxes(boxes);
    this.device.queue.writeBuffer(this.dirtyBoxesBuffer, 0, packed.data.buffer, packed.data.byteOffset, packed.data.byteLength);
    this.pendingDirtyBoxCount = packed.count;
    this.dirtyBoxesZeroed = false;
  }

  /** Invalidates every WRC probe slot (scene clear / structural lease change, Anchor A3). */
  invalidateFull(command: GPUCommandContext): void {
    if (this.stopped) return;
    command.clearBuffer(this.meta, 0, this.meta.size);
    this.resetPending = true;
    this.invalidations++;
  }

  /** Encodes the 3-pass WRC update (select -> update -> commit) once per primary-View serial. */
  step(command: GPUCommandContext, input: GiWrcStepInput): void {
    const pipes = this.pipelines;
    const physical = input.physical !== null;
    const updatePipe = this.updatePipelines.get(physical);
    if (updatePipe === undefined) this.ensureUpdateVariant(physical);
    if (this.stopped || pipes === null || updatePipe === undefined) return;

    const rollbackReset = this.resetPending;
    const rollbackSteps = this.steps;
    const rollbackRr = this.rrCursor;

    const origin0 = giWrcOrigin(input.referenceCamera, 0);
    const origin1 = giWrcOrigin(input.referenceCamera, 1);
    const hasDirtyBoxes = this.pendingDirtyBoxCount > 0;
    const fastBudget = this.resetPending || this.steps < 8 || input.lightingResponse !== 0 || hasDirtyBoxes;
    const maxFreshUpdates = fastBudget ? GI_WRC_MAX_UPDATES : 24;
    const maxSteadyUpdates = fastBudget ? GI_WRC_MAX_UPDATES : GI_WRC_STEADY_UPDATES;
    const nearRadius = input.nearRadius ?? GI_WRC_NEAR_RADIUS;

    this.ensureStaticBindGroups(pipes);

    const i32 = this.paramsI32;
    const u32 = this.paramsU32;
    const f32 = this.paramsF32;
    i32[0] = origin0[0];
    i32[1] = origin0[1];
    i32[2] = origin0[2];
    i32[3] = 1; // enabled
    i32[4] = origin1[0];
    i32[5] = origin1[1];
    i32[6] = origin1[2];
    u32[7] = input.frameIndex >>> 0;
    f32[8] = GI_WRC_SPACING_L0;
    f32[9] = GI_WRC_SPACING_L1;
    f32[10] = nearRadius;
    f32[11] = input.lightingResponse;
    u32[12] = maxFreshUpdates;
    u32[13] = this.rrCursor >>> 0;
    u32[14] = this.resetPending ? 1 : 0;
    u32[15] = maxSteadyUpdates;
    this.device.queue.writeBuffer(this.paramsUniform, 0, this.paramsBuf);

    // Pass 1: Strict priority selection + indirect dispatch args (scope 228)
    {
      const pass = command.beginComputePass({ label: "GI/WRC select" }, 228);
      pass.setPipeline(pipes.select);
      pass.setBindGroup(0, this.selectBindGroup!);
      pass.dispatchWorkgroups(1);
      pass.end();
    }

    // Pass 2: 64-direction full-sphere SDF + SurfaceCache trace per selected probe (scope 228)
    {
      const pipe = updatePipe;
      const traceRes = input.worldSdf.tracingResources;
      const cacheRes = input.surfaceCache.lookupResources;
      const g0 = this.device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: traceRes.fineTable } },
          { binding: 1, resource: { buffer: traceRes.coarseTable } },
          { binding: 2, resource: traceRes.fineAtlas.createView() },
          { binding: 3, resource: traceRes.coarseAtlas.createView() },
          { binding: 4, resource: { buffer: traceRes.window } },
        ],
      });
      const g1 = this.device.createBindGroup({
        layout: pipe.getBindGroupLayout(1),
        entries: [
          cacheRes.keys,
          cacheRes.life,
          cacheRes.geometry,
          cacheRes.material,
          cacheRes.indirect,
          cacheRes.sun,
          cacheRes.worldUniform,
          cacheRes.local,
        ].map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      const g2 = physical
        ? this.device.createBindGroup({
            layout: pipe.getBindGroupLayout(2),
            entries: [
              { binding: 3, resource: { buffer: input.physical!.parameters } },
              { binding: 4, resource: input.physical!.luts.views.transmittance },
              { binding: 5, resource: input.physical!.luts.views.worldSkyView },
              { binding: 7, resource: input.physical!.luts.sampler },
            ],
          })
        : this.device.createBindGroup({
            layout: pipe.getBindGroupLayout(2),
            entries: [{ binding: 2, resource: input.authoredEnvironment ?? this.getDummyEnvironment() }],
          });
      let g3 = physical ? this.updateG3Physical : this.updateG3NonPhysical;
      if (g3 === null) {
        g3 = this.device.createBindGroup({
          label: physical ? "GI/WRC update g3 (physical)" : "GI/WRC update g3 (authored)",
          layout: pipe.getBindGroupLayout(3),
          entries: [
            { binding: 0, resource: { buffer: this.paramsUniform } },
            { binding: 1, resource: { buffer: this.queue } },
            { binding: 2, resource: { buffer: this.meta } },
            { binding: 3, resource: this.atlasView },
            { binding: 4, resource: { buffer: this.staging } },
            { binding: 5, resource: { buffer: this.stagingMeta } },
          ],
        });
        if (physical) {
          this.updateG3Physical = g3;
        } else {
          this.updateG3NonPhysical = g3;
        }
      }
      const pass = command.beginComputePass({ label: "GI/WRC update" }, 228);
      pass.setPipeline(pipe);
      pass.setBindGroup(0, g0);
      pass.setBindGroup(1, g1);
      pass.setBindGroup(2, g2);
      pass.setBindGroup(3, g3);
      pass.dispatchWorkgroupsIndirect(this.indirectArgs, 0);
      pass.end();
    }

    // Pass 3: Commit staged probes into atlas + meta (scope 228)
    {
      const pass = command.beginComputePass({ label: "GI/WRC commit" }, 228);
      pass.setPipeline(pipes.commit);
      pass.setBindGroup(0, this.commitBindGroup!);
      pass.dispatchWorkgroupsIndirect(this.indirectArgs, 0);
      pass.end();
    }

    const rollbackDirty = this.pendingDirtyBoxCount;
    this.resetPending = false;
    this.pendingDirtyBoxCount = 0;
    this.steps++;
    const rrStride = maxSteadyUpdates >= GI_WRC_MAX_UPDATES ? 127 : 17;
    this.rrCursor = (this.rrCursor + rrStride) % GI_WRC_TOTAL_SLOTS;

    command.observeSubmission({
      submitted: () => {},
      aborted: () => {
        if (this.stopped) return;
        this.resetPending = rollbackReset;
        this.pendingDirtyBoxCount = rollbackDirty;
        this.steps = rollbackSteps;
        this.rrCursor = rollbackRr;
      },
      failed: () => {},
    });
  }

  async retire(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pendingJobs.size > 0) {
      await Promise.all([...this.pendingJobs]).catch(() => undefined);
    }
    this.paramsUniform.destroy();
    this.meta.destroy();
    this.marks.destroy();
    this.queue.destroy();
    this.staging.destroy();
    this.stagingMeta.destroy();
    this.indirectArgs.destroy();
    this.dirtyBoxesBuffer.destroy();
    this.atlas.destroy();
    if (this.dummyEnvTex !== null) {
      this.dummyEnvTex.destroy();
      this.dummyEnvTex = null;
      this.dummyEnvView = null;
    }
    this.selectBindGroup = null;
    this.commitBindGroup = null;
    this.updateG3NonPhysical = null;
    this.updateG3Physical = null;
    for (const handle of this.handles) {
      this.accounting?.destroyed(handle);
    }
    this.handles.length = 0;
  }
}
