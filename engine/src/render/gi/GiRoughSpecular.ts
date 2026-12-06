import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { GlobalIlluminationProfile } from "./GlobalIlluminationSettings.js";
import type { GiSurfaceCache } from "./GiSurfaceCache.js";
import type { GiWorldRadianceCache } from "./GiWorldRadianceCache.js";
import type { GiWorldSdf } from "./GiWorldSdf.js";
import { GI_WRC_META_BYTES, GI_WRC_PARAMS_BYTES } from "../../shaders/gi/gi_world_radiance_cache.js";
import {
  GI_ROUGH_SPEC_MAX_RAYS_PERF,
  GI_ROUGH_SPEC_MAX_RAYS_QUALITY,
  GI_ROUGH_SPEC_MAX_SH_ITEMS,
  GI_ROUGH_SPEC_R_HI,
  GI_ROUGH_SPEC_R_LO,
  GI_ROUGH_SPEC_TRACE_T_MAX,
  GI_ROUGH_SPEC_UNIFORM_SLOTS,
  GI_ROUGH_SPEC_UNIFORM_STRIDE,
  giRoughSpecularApplyShWgsl,
  giRoughSpecularClassifyWgsl,
  giRoughSpecularPrepareWgsl,
  giRoughSpecularTraceWgsl,
} from "../../shaders/gi/gi_rough_specular.js";

interface RoughSpecCorePipelines {
  readonly classify: GPUComputePipeline;
  readonly prepare: GPUComputePipeline;
  readonly applySh: GPUComputePipeline;
}

const corePipelineCache = new WeakMap<GPUDevice, Promise<RoughSpecCorePipelines>>();
const tracePipelineCache = new WeakMap<GPUDevice, Map<boolean, Promise<GPUComputePipeline>>>();
const dummyEnvCache = new WeakMap<GPUDevice, GPUTextureView>();

function dummyEnv(device: GPUDevice): GPUTextureView {
  let view = dummyEnvCache.get(device);
  if (view === undefined) {
    const tex = device.createTexture({
      label: "GI/rough specular dummy env",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    view = tex.createView();
    dummyEnvCache.set(device, view);
  }
  return view;
}

function compileCompute(
  device: GPUDevice,
  label: string,
  code: string,
  entryPoint: string,
  priority: PipelineCompilationPriority
): Promise<GPUComputePipeline> {
  const queue = PipelineCompilationQueue.forDevice(device);
  return queue.run(
    () =>
      device.createComputePipelineAsync({
        label,
        layout: "auto",
        compute: { module: device.createShaderModule({ label, code }), entryPoint },
      }),
    label,
    priority
  );
}

function compileCorePipelines(
  device: GPUDevice,
  priority = PipelineCompilationPriority.Normal
): Promise<RoughSpecCorePipelines> {
  let pending = corePipelineCache.get(device);
  if (pending === undefined) {
    pending = Promise.all([
      compileCompute(device, "GI/rough specular classify", giRoughSpecularClassifyWgsl(), "gi_rough_spec_classify", priority),
      compileCompute(device, "GI/rough specular prepare", giRoughSpecularPrepareWgsl(), "gi_rough_spec_prepare", priority),
      compileCompute(device, "GI/rough specular apply SH", giRoughSpecularApplyShWgsl(), "gi_rough_spec_apply_sh", priority),
    ]).then(([classify, prepare, applySh]) => ({
      classify,
      prepare,
      applySh,
    }));
    corePipelineCache.set(device, pending);
    void pending.catch(() => {
      corePipelineCache.delete(device);
    });
  }
  return pending;
}

function compileTracePipeline(
  device: GPUDevice,
  physical: boolean,
  priority = PipelineCompilationPriority.Normal
): Promise<GPUComputePipeline> {
  let byPhysical = tracePipelineCache.get(device);
  if (byPhysical === undefined) {
    byPhysical = new Map();
    tracePipelineCache.set(device, byPhysical);
  }
  let pending = byPhysical.get(physical);
  if (pending === undefined) {
    const label = physical ? "GI/rough specular trace (physical)" : "GI/rough specular trace (authored)";
    pending = compileCompute(device, label, giRoughSpecularTraceWgsl(physical), "gi_rough_spec_trace", priority);
    byPhysical.set(physical, pending);
    void pending.catch(() => {
      byPhysical!.delete(physical);
    });
  }
  return pending;
}

export interface GiRoughSpecularEncodeInput {
  readonly fullWidth: number;
  readonly fullHeight: number;
  readonly workWidth: number;
  readonly workHeight: number;
  readonly lobe: number;
  readonly frameIndex: number;
  readonly profile: GlobalIlluminationProfile;
  readonly invViewProjection: ArrayLike<number>;
  readonly invView: ArrayLike<number>;
  readonly rawTexture: GPUTexture;
  readonly rayLengthTexture: GPUTexture;
  readonly workSurface: GPUBuffer;
  readonly currentExposure: GPUBuffer;
  readonly probeSh0: GPUTexture;
  readonly probeSh1: GPUTexture;
  readonly probeMeta: GPUTexture;
  readonly worldSdf: GiWorldSdf;
  readonly surfaceCache: GiSurfaceCache;
  readonly worldRadianceCache?: GiWorldRadianceCache | null;
  readonly physical: PhysicalEnvironmentView | null;
  readonly authoredEnvironment: GPUTextureView | null;
  readonly classifyIndirect?: { readonly buffer: GPUBuffer; readonly offset: number };
}

/**
 * Modular Lumen G4a-v2 GPU owner: SSSR miss full-roughness off-screen specular fallback.
 * Bounded scratch (~0.95 MiB), zero per-frame allocations, zero changes to `sssr_intersect.ts`.
 */
export class GiRoughSpecular {
  private readonly handles: ResourceHandle[] = [];
  private readonly paramsUniform: GPUBuffer;
  private readonly limitsUniform: GPUBuffer;
  private readonly traceQueue: GPUBuffer;
  private readonly shQueue: GPUBuffer;
  private readonly counters: GPUBuffer;
  private readonly indirectArgs: GPUBuffer;
  private dummyWrc: {
    readonly params: GPUBuffer;
    readonly meta: GPUBuffer;
    readonly atlas: GPUTexture;
    readonly atlasView: GPUTextureView;
  } | null = null;
  private pipelines: RoughSpecCorePipelines | null = null;
  private readonly tracePipelines = new Map<boolean, GPUComputePipeline>();
  private readonly pendingVariants = new Set<boolean>();
  private readonly pendingJobs = new Set<Promise<void>>();
  private readonly views = new WeakMap<GPUTexture, GPUTextureView>();
  private readonly bindGroups = new GpuBindGroupCache(32);
  private stopped = false;
  private uniformSlot = 0;
  dispatches = 0;

  private constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    const makeBuf = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const b = device.createBuffer({ label, size, usage });
      if (accounting !== undefined) {
        this.handles.push(
          accounting.created({ kind: "buffer", category: "resident", owner: "GI/rough specular", label, bytes: size }, b)
        );
      }
      return b;
    };
    const st = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    // GiRoughSpecParams: 176 B -> 256 B aligned per slot x 16 slots so multi-View / dual-lobe
    // dispatches in the same GPUCommandEncoder never overwrite each other's uniform bindings.
    const ringBytes = GI_ROUGH_SPEC_UNIFORM_SLOTS * GI_ROUGH_SPEC_UNIFORM_STRIDE;
    this.paramsUniform = makeBuf("GI rough spec params", ringBytes, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.limitsUniform = makeBuf("GI rough spec limits", ringBytes, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    // Trace item = 32 B * 8192 = 256 KiB; SH item = 32 B * 16384 = 512 KiB
    this.traceQueue = makeBuf("GI rough spec trace queue", GI_ROUGH_SPEC_MAX_RAYS_QUALITY * 32, st);
    this.shQueue = makeBuf("GI rough spec SH queue", GI_ROUGH_SPEC_MAX_SH_ITEMS * 32, st);
    this.counters = makeBuf("GI rough spec counters", 16, st | GPUBufferUsage.COPY_SRC);
    this.indirectArgs = makeBuf(
      "GI rough spec indirect args",
      32,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    );
  }

  static prewarm(
    device: GPUDevice,
    physical: boolean,
    priority = PipelineCompilationPriority.Background
  ): Promise<void> {
    return Promise.all([
      compileCorePipelines(device, priority),
      compileTracePipeline(device, physical, priority),
    ]).then(() => undefined);
  }

  static async create(
    device: GPUDevice,
    accounting?: ResourceAccounting,
    initialPhysical?: boolean
  ): Promise<GiRoughSpecular> {
    const owner = new GiRoughSpecular(device, accounting);
    owner.trackJob(
      compileCorePipelines(device).then((compiled) => {
        if (owner.stopped) return;
        owner.pipelines = compiled;
      })
    );
    if (initialPhysical !== undefined) {
      owner.ensureTraceVariant(initialPhysical);
    } else {
      owner.ensureTraceVariant(false);
      owner.ensureTraceVariant(true);
    }
    return owner;
  }

  private trackJob(job: Promise<void>): void {
    const tracked = job.catch(() => undefined).finally(() => {
      this.pendingJobs.delete(tracked);
    });
    this.pendingJobs.add(tracked);
  }

  private ensureTraceVariant(physical: boolean): void {
    if (this.stopped || this.tracePipelines.has(physical) || this.pendingVariants.has(physical)) {
      return;
    }
    this.pendingVariants.add(physical);
    this.trackJob(
      compileTracePipeline(this.device, physical)
        .then((compiled) => {
          if (this.stopped) return;
          this.tracePipelines.set(physical, compiled);
        })
        .finally(() => {
          this.pendingVariants.delete(physical);
        })
    );
  }

  private getDummyWrc(): {
    readonly params: GPUBuffer;
    readonly meta: GPUBuffer;
    readonly atlasView: GPUTextureView;
  } {
    if (this.dummyWrc === null) {
      const params = this.device.createBuffer({
        label: "GI rough spec dummy WRC params",
        size: GI_WRC_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const meta = this.device.createBuffer({
        label: "GI rough spec dummy WRC meta",
        size: GI_WRC_META_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      const atlas = this.device.createTexture({
        label: "GI rough spec dummy WRC atlas",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING,
      });
      this.dummyWrc = {
        params,
        meta,
        atlas,
        atlasView: atlas.createView(),
      };
    }
    return this.dummyWrc;
  }

  get ready(): boolean {
    return !this.stopped && this.pipelines !== null && this.tracePipelines.size > 0;
  }

  get byteLength(): number {
    return (
      this.paramsUniform.size +
      this.limitsUniform.size +
      this.traceQueue.size +
      this.shQueue.size +
      this.counters.size +
      this.indirectArgs.size
    );
  }

  encode(encoder: GPUCommandEncoder, input: GiRoughSpecularEncodeInput): void {
    const pipes = this.pipelines;
    const physical = input.physical !== null;
    const tracePipe = this.tracePipelines.get(physical);
    if (tracePipe === undefined) this.ensureTraceVariant(physical);
    if (this.stopped || pipes === null || tracePipe === undefined) return;
    if (!input.worldSdf.ready || !input.surfaceCache.ready) return;

    const maxRays =
      input.profile === "quality" ? GI_ROUGH_SPEC_MAX_RAYS_QUALITY : GI_ROUGH_SPEC_MAX_RAYS_PERF;
    const maxSh = GI_ROUGH_SPEC_MAX_SH_ITEMS;

    const pBuf = new ArrayBuffer(192);
    const u32 = new Uint32Array(pBuf);
    const f32 = new Float32Array(pBuf);
    u32[0] = input.fullWidth;
    u32[1] = input.fullHeight;
    u32[2] = input.workWidth;
    u32[3] = input.workHeight;
    u32[4] = maxRays;
    u32[5] = maxSh;
    u32[6] = input.lobe;
    u32[7] = input.frameIndex >>> 0;
    f32[8] = GI_ROUGH_SPEC_R_LO;
    f32[9] = GI_ROUGH_SPEC_R_HI;
    f32[10] = GI_ROUGH_SPEC_TRACE_T_MAX;
    f32[11] = 0.12;
    for (let i = 0; i < 16; i++) f32[12 + i] = Number(input.invViewProjection[i] ?? 0);
    for (let i = 0; i < 16; i++) f32[28 + i] = Number(input.invView[i] ?? 0);

    const slot = this.uniformSlot;
    this.uniformSlot = (this.uniformSlot + 1) % GI_ROUGH_SPEC_UNIFORM_SLOTS;
    const uniformOffset = slot * GI_ROUGH_SPEC_UNIFORM_STRIDE;
    this.device.queue.writeBuffer(this.paramsUniform, uniformOffset, pBuf);
    this.device.queue.writeBuffer(this.limitsUniform, uniformOffset, new Uint32Array([maxRays, maxSh, 0, 0]));
    encoder.clearBuffer(this.counters, 0, 16);

    const viewOf = (texture: GPUTexture): GPUTextureView => {
      let cached = this.views.get(texture);
      if (cached === undefined) {
        cached = texture.createView();
        this.views.set(texture, cached);
      }
      return cached;
    };

    const rawView = viewOf(input.rawTexture);
    const rayLengthView = viewOf(input.rayLengthTexture);
    const sdfRes = input.worldSdf.tracingResources;
    const cacheRes = input.surfaceCache.lookupResources;
    const wrcRes =
      input.worldRadianceCache !== undefined &&
      input.worldRadianceCache !== null &&
      input.worldRadianceCache.ready
        ? input.worldRadianceCache.lookupResources
        : this.getDummyWrc();

    const classifyG0 = this.bindGroups.create(this.device, {
      layout: pipes.classify.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.paramsUniform, offset: uniformOffset, size: 192 } },
        { binding: 1, resource: rawView },
        { binding: 2, resource: { buffer: input.workSurface } },
        { binding: 3, resource: { buffer: input.currentExposure } },
        { binding: 4, resource: viewOf(input.probeSh0) },
        { binding: 5, resource: viewOf(input.probeSh1) },
        { binding: 6, resource: viewOf(input.probeMeta) },
      ],
    });
    const classifyG1 = this.bindGroups.create(this.device, {
      layout: pipes.classify.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: this.traceQueue } },
        { binding: 1, resource: { buffer: this.shQueue } },
        { binding: 2, resource: { buffer: this.counters } },
      ],
    });
    const prepareG0 = this.bindGroups.create(this.device, {
      layout: pipes.prepare.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.counters } },
        { binding: 1, resource: { buffer: this.indirectArgs } },
        { binding: 2, resource: { buffer: this.limitsUniform, offset: uniformOffset, size: 16 } },
      ],
    });
    const traceG0 = this.bindGroups.create(this.device, {
      layout: tracePipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: sdfRes.fineTable } },
        { binding: 1, resource: { buffer: sdfRes.coarseTable } },
        { binding: 2, resource: viewOf(sdfRes.fineAtlas) },
        { binding: 3, resource: viewOf(sdfRes.coarseAtlas) },
        { binding: 4, resource: { buffer: sdfRes.window } },
      ],
    });
    const traceG1 = this.bindGroups.create(this.device, {
      layout: tracePipe.getBindGroupLayout(1),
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
    const traceG2 = physical
      ? this.bindGroups.create(this.device, {
          layout: tracePipe.getBindGroupLayout(2),
          entries: [
            { binding: 3, resource: { buffer: input.physical!.parameters } },
            { binding: 4, resource: input.physical!.luts.views.transmittance },
            {
              binding: 5,
              resource:
                input.physical!.atmosphereView?.skyView ?? input.physical!.luts.views.worldSkyView,
            },
            { binding: 7, resource: input.physical!.luts.sampler },
          ],
        })
      : this.bindGroups.create(this.device, {
          layout: tracePipe.getBindGroupLayout(2),
          entries: [{ binding: 2, resource: input.authoredEnvironment ?? dummyEnv(this.device) }],
        });
    const traceG3 = this.bindGroups.create(this.device, {
      layout: tracePipe.getBindGroupLayout(3),
      entries: [
        { binding: 0, resource: { buffer: this.paramsUniform, offset: uniformOffset, size: 192 } },
        { binding: 1, resource: { buffer: this.traceQueue } },
        { binding: 2, resource: { buffer: this.indirectArgs } },
        { binding: 3, resource: { buffer: input.currentExposure } },
        { binding: 4, resource: rawView },
        { binding: 5, resource: rayLengthView },
        { binding: 6, resource: { buffer: wrcRes.params } },
        { binding: 7, resource: { buffer: wrcRes.meta } },
        { binding: 8, resource: wrcRes.atlasView },
      ],
    });
    const shG0 = this.bindGroups.create(this.device, {
      layout: pipes.applySh.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.shQueue } },
        { binding: 1, resource: { buffer: this.indirectArgs } },
        { binding: 2, resource: rawView },
      ],
    });

    // Coalesce classify -> prepare -> trace -> applySh into one compute pass (eliminates 3 pass
    // transitions/barriers per lobe; GPU-driven classifyIndirect skips zero-ray lobes at 0.00 ms).
    const pass = beginNativeComputePass(encoder, 348, { label: "GI/rough specular" });
    pass.setPipeline(pipes.classify);
    pass.setBindGroup(0, classifyG0);
    pass.setBindGroup(1, classifyG1);
    if (input.classifyIndirect !== undefined) {
      pass.dispatchWorkgroupsIndirect(input.classifyIndirect.buffer, input.classifyIndirect.offset);
    } else {
      pass.dispatchWorkgroups(Math.ceil(input.workWidth / 8), Math.ceil(input.workHeight / 8));
    }
    pass.setPipeline(pipes.prepare);
    pass.setBindGroup(0, prepareG0);
    pass.dispatchWorkgroups(1);
    pass.setPipeline(tracePipe);
    pass.setBindGroup(0, traceG0);
    pass.setBindGroup(1, traceG1);
    pass.setBindGroup(2, traceG2);
    pass.setBindGroup(3, traceG3);
    pass.dispatchWorkgroupsIndirect(this.indirectArgs, 0);
    pass.setPipeline(pipes.applySh);
    pass.setBindGroup(0, shG0);
    pass.dispatchWorkgroupsIndirect(this.indirectArgs, 16);
    pass.end();

    this.dispatches++;
  }

  async retire(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pendingJobs.size > 0) await Promise.all([...this.pendingJobs]).catch(() => undefined);
    this.paramsUniform.destroy();
    this.limitsUniform.destroy();
    this.traceQueue.destroy();
    this.shQueue.destroy();
    this.counters.destroy();
    this.indirectArgs.destroy();
    if (this.dummyWrc !== null) {
      this.dummyWrc.params.destroy();
      this.dummyWrc.meta.destroy();
      this.dummyWrc.atlas.destroy();
      this.dummyWrc = null;
    }
    if (this.accounting !== undefined) {
      for (const h of this.handles) this.accounting.destroyed(h);
    }
    this.handles.length = 0;
  }
}
