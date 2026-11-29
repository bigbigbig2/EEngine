import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import { loadSssrNoiseTables } from "../reflections/SssrNoiseData.js";
import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import type { GPUViewContext } from "../ViewContext.js";
import {
  GI_SCREEN_PROBE_GEOMETRY_BYTES,
  GI_SCREEN_PROBE_PARAMS_BYTES,
  GI_SCREEN_PROBE_QUEUE_ITEM_BYTES,
  GI_SCREEN_PROBE_RAY_DIR_BYTES,
  GI_SCREEN_PROBE_RAY_SAMPLE_BYTES,
  GI_SCREEN_PROBE_TILE,
  giScreenProbeGrid,
  giScreenProbeRaysPerProbe,
  giScreenProbePlaceWgsl,
  giScreenProbePrefilterWgsl,
  giScreenProbePrepareWgsl,
  giScreenProbeProjectTemporalWgsl,
  giScreenProbeProjectWgsl,
  giScreenProbeScreenResolveWgsl,
  giScreenProbeScreenTraceWgsl,
  giScreenProbeSpatialFilterWgsl,
  giScreenProbeWorldTraceWgsl,
} from "../../shaders/gi/gi_screen_probe.js";
import type { GiSurfaceCache } from "./GiSurfaceCache.js";
import type { GiWorldSdf } from "./GiWorldSdf.js";
import type { GlobalIlluminationProfile } from "./GlobalIlluminationSettings.js";

export interface GiScreenProbeOutput {
  readonly diffuse: GPUTexture;
  readonly visibility: GPUTexture;
  readonly identity: GPUTexture;
}

export interface GiScreenProbeEncodeInput {
  readonly view: GPUViewContext;
  readonly width: number;
  readonly height: number;
  readonly profile: GlobalIlluminationProfile;
  readonly frameIndex: number;
  readonly resetHistory: boolean;
  readonly lightingResponse: 0 | 1 | 2 | boolean;
  readonly viewProjectionMatrix: ArrayLike<number>;
  readonly depth: GPUTexture;
  readonly nearest: GPUTexture;
  readonly camera: GPUBuffer;
  readonly geometry: NativeSurfaceGeometry;
  readonly visibility: GPUTexture;
  readonly worldSdf: GiWorldSdf;
  readonly surfaceCache: GiSurfaceCache;
  readonly physical: PhysicalEnvironmentView | null;
  readonly authoredEnvironment: GPUTextureView | null;
}

interface ScreenProbePipelines {
  readonly place: GPUComputePipeline;
  readonly screenTrace: GPUComputePipeline;
  readonly prepare: GPUComputePipeline;
  readonly worldTraceNonPhysical: GPUComputePipeline;
  readonly worldTracePhysical: GPUComputePipeline;
  readonly screenResolve: GPUComputePipeline;
  readonly project: GPUComputePipeline;
  readonly prefilter: GPUComputePipeline;
  readonly projectTemporal: GPUComputePipeline;
  readonly spatialFilter1: GPUComputePipeline;
  readonly spatialFilter2: GPUComputePipeline;
  readonly spatialFilter4: GPUComputePipeline;
}

const pipelineCache = new WeakMap<GPUDevice, Promise<ScreenProbePipelines>>();
const dummyEnvCache = new WeakMap<GPUDevice, GPUTextureView>();

function dummyEnvironment(device: GPUDevice): GPUTextureView {
  let view = dummyEnvCache.get(device);
  if (view === undefined) {
    const tex = device.createTexture({
      label: "GI screen probes dummy environment",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    view = tex.createView();
    dummyEnvCache.set(device, view);
  }
  return view;
}

async function compilePipelines(device: GPUDevice): Promise<ScreenProbePipelines> {
  let pending = pipelineCache.get(device);
  if (pending === undefined) {
    const subgroups = device.features.has("subgroups");
    const queue = PipelineCompilationQueue.forDevice(device);
    const make = (label: string, code: string, entryPoint: string) => {
      const module = device.createShaderModule({ label, code });
      return queue.run(
        () =>
          device.createComputePipelineAsync({
            label,
            layout: "auto",
            compute: { module, entryPoint },
          }),
        label
      );
    };
    pending = Promise.all([
      make("GI/screen probe place", giScreenProbePlaceWgsl(), "gi_screen_probe_place"),
      make("GI/screen probe march", giScreenProbeScreenTraceWgsl(subgroups), "gi_screen_probe_screen_trace"),
      make("GI/screen probe prepare", giScreenProbePrepareWgsl(), "gi_screen_probe_prepare"),
      make("GI/screen probe world trace (authored)", giScreenProbeWorldTraceWgsl(false), "gi_screen_probe_world_trace"),
      make("GI/screen probe world trace (physical)", giScreenProbeWorldTraceWgsl(true), "gi_screen_probe_world_trace"),
      make("GI/screen probe hit resolve", giScreenProbeScreenResolveWgsl(), "gi_screen_probe_screen_resolve"),
      make("GI/screen probe project", giScreenProbeProjectWgsl(), "gi_screen_probe_project"),
      make("GI/screen probe prefilter", giScreenProbePrefilterWgsl(), "gi_screen_probe_prefilter"),
      make("GI/screen probe project temporal", giScreenProbeProjectTemporalWgsl(), "gi_screen_probe_project_temporal"),
      make("GI/screen probe spatial filter (step 1)", giScreenProbeSpatialFilterWgsl(1, false), "gi_screen_probe_spatial_filter"),
      make("GI/screen probe spatial filter (step 2)", giScreenProbeSpatialFilterWgsl(2, false), "gi_screen_probe_spatial_filter"),
      make("GI/screen probe spatial filter (step 4)", giScreenProbeSpatialFilterWgsl(4, true), "gi_screen_probe_spatial_filter"),
    ]).then(
      ([
        place,
        screenTrace,
        prepare,
        worldTraceNonPhysical,
        worldTracePhysical,
        screenResolve,
        project,
        prefilter,
        projectTemporal,
        spatialFilter1,
        spatialFilter2,
        spatialFilter4,
      ]) => ({
        place,
        screenTrace,
        prepare,
        worldTraceNonPhysical,
        worldTracePhysical,
        screenResolve,
        project,
        prefilter,
        projectTemporal,
        spatialFilter1,
        spatialFilter2,
        spatialFilter4,
      })
    );
    pipelineCache.set(device, pending);
    void pending.catch(() => {
      pipelineCache.delete(device);
    });
  }
  return pending;
}

interface ScreenProbeViewResources {
  readonly width: number;
  readonly height: number;
  readonly profile: GlobalIlluminationProfile;
  readonly gridW: number;
  readonly gridH: number;
  readonly spp: number;
  readonly maxRays: number;
  readonly bytes: number;
  readonly handles: ResourceHandle[];
  readonly tempSh0: readonly [GPUTexture, GPUTexture];
  readonly tempSh1: readonly [GPUTexture, GPUTexture];
  readonly tempMeta: readonly [GPUTexture, GPUTexture];
  readonly rawSh0: GPUTexture;
  readonly rawSh1: GPUTexture;
  readonly outSh0: GPUTexture;
  readonly outSh1: GPUTexture;
  readonly outMeta: GPUTexture;
  readonly probeGeometry: GPUBuffer;
  readonly raySamples: GPUBuffer;
  readonly rayDirs: GPUBuffer;
  readonly missQueue: GPUBuffer;
  readonly hitQueue: GPUBuffer;
  readonly counters: GPUBuffer;
  readonly indirectArgs: GPUBuffer;
  readonly paramsUniform: GPUBuffer;
  ping: 0 | 1;
  hasHistory: boolean;
  prevViewProjection: Float32Array;
}

/**
 * G2 per-View screen probe owner (design §3.3 / §3.4).
 * Owns per-View probe grids (16 px tiles, 120x68 at 1080p), three-stage Compact Indirect
 * screen->SDF tracing, SH-L1 temporal reprojection, and 3x3 bilateral spatial filtering.
 * Multiple Views share the World SDF & Surface Cache while keeping independent probe state.
 */
export class GiScreenProbes {
  private readonly device: GPUDevice;
  private readonly accounting: ResourceAccounting | undefined;
  private readonly views = new Map<GPUViewContext, ScreenProbeViewResources>();
  private readonly sharedHandles: ResourceHandle[] = [];
  private readonly dummyNoise: GPUBuffer;
  private noiseBuffer: GPUBuffer | null = null;
  private noiseHandle: ResourceHandle | null = null;
  private pipelines: ScreenProbePipelines | null = null;
  private pipelinesPending: Promise<void> | null = null;
  private stopped = false;

  private constructor(device: GPUDevice, accounting: ResourceAccounting | undefined) {
    this.device = device;
    this.accounting = accounting;
    this.dummyNoise = device.createBuffer({
      label: "GI screen probes dummy noise",
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    if (accounting !== undefined) {
      this.sharedHandles.push(
        accounting.created(
          { kind: "buffer", category: "resident", owner: "GI/screen probes", label: this.dummyNoise.label, bytes: 16 },
          this.dummyNoise
        )
      );
    }
    void loadSssrNoiseTables()
      .then((data) => {
        if (this.stopped) return;
        const buf = device.createBuffer({
          label: "GI screen probes blue noise",
          size: data.byteLength,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        device.queue.writeBuffer(buf, 0, data);
        this.noiseBuffer = buf;
        if (this.accounting !== undefined) {
          this.noiseHandle = this.accounting.created(
            { kind: "buffer", category: "resident", owner: "GI/screen probes", label: buf.label, bytes: buf.size },
            buf
          );
        }
      })
      .catch(() => {
        // Fallback PCG hash remains active when blue-noise.bin cannot be fetched (e.g. isolated unit tests).
      });
  }

  static async create(device: GPUDevice, accounting?: ResourceAccounting): Promise<GiScreenProbes> {
    const owner = new GiScreenProbes(device, accounting);
    owner.pipelinesPending = compilePipelines(device)
      .then((compiled) => {
        if (owner.stopped) return;
        owner.pipelines = compiled;
      })
      .finally(() => {
        owner.pipelinesPending = null;
      });
    return owner;
  }

  get ready(): boolean {
    return !this.stopped && this.pipelines !== null;
  }

  get viewCount(): number {
    return this.views.size;
  }

  get byteLength(): number {
    let total = this.dummyNoise.size + (this.noiseBuffer?.size ?? 0);
    for (const view of this.views.values()) {
      total += view.bytes;
    }
    return total;
  }

  /** Read-only GPU resource handles for validation oracles (never allocates or submits). */
  oracleViewResources(view?: GPUViewContext): {
    readonly width: number;
    readonly height: number;
    readonly gridW: number;
    readonly gridH: number;
    readonly spp: number;
    readonly maxRays: number;
    readonly probeGeometry: GPUBuffer;
    readonly raySamples: GPUBuffer;
    readonly rayDirs: GPUBuffer;
    readonly missQueue: GPUBuffer;
    readonly hitQueue: GPUBuffer;
    readonly counters: GPUBuffer;
    readonly outSh0: GPUTexture;
    readonly outSh1: GPUTexture;
    readonly outMeta: GPUTexture;
  } | null {
    const state = view !== undefined ? this.views.get(view) : this.views.values().next().value;
    if (state === undefined) {
      return null;
    }
    return {
      width: state.width,
      height: state.height,
      gridW: state.gridW,
      gridH: state.gridH,
      spp: state.spp,
      maxRays: state.maxRays,
      probeGeometry: state.probeGeometry,
      raySamples: state.raySamples,
      rayDirs: state.rayDirs,
      missQueue: state.missQueue,
      hitQueue: state.hitQueue,
      counters: state.counters,
      outSh0: state.outSh0,
      outSh1: state.outSh1,
      outMeta: state.outMeta,
    };
  }

  /** Ensures per-View probe textures match `(width, height, profile)` and returns the
   * output bindings (17/18/19) for `GiRendererFrame`. Retires replaced View resources
   * after `retireFence` when resizing or changing profile. */
  prepareView(
    view: GPUViewContext,
    width: number,
    height: number,
    profile: GlobalIlluminationProfile,
    retireFence: Promise<void>
  ): GiScreenProbeOutput {
    let state = this.views.get(view);
    if (
      state === undefined ||
      state.width !== width ||
      state.height !== height ||
      state.profile !== profile
    ) {
      if (state !== undefined) {
        const obsolete = state;
        void retireFence.catch(() => undefined).then(() => this.destroyViewResources(obsolete));
      }
      state = this.allocateViewResources(width, height, profile);
      this.views.set(view, state);
    }
    return {
      diffuse: state.outSh0,
      visibility: state.outSh1,
      identity: state.outMeta,
    };
  }

  private allocateViewResources(
    width: number,
    height: number,
    profile: GlobalIlluminationProfile
  ): ScreenProbeViewResources {
    const device = this.device;
    const accounting = this.accounting;
    const grid = giScreenProbeGrid(width, height);
    const spp = giScreenProbeRaysPerProbe(profile);
    const maxRays = grid.count * spp;
    const handles: ResourceHandle[] = [];
    let bytes = 0;

    const makeTex = (label: string, format: GPUTextureFormat, bpp: number): GPUTexture => {
      const tex = device.createTexture({
        label,
        size: [grid.width, grid.height],
        format,
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      });
      const size = grid.width * grid.height * bpp;
      bytes += size;
      if (accounting !== undefined) {
        handles.push(
          accounting.created({ kind: "texture", category: "resident", owner: "GI/screen probes", label, bytes: size }, tex)
        );
      }
      return tex;
    };

    const makeBuf = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
      const aligned = Math.max(16, Math.ceil(size / 16) * 16);
      const buf = device.createBuffer({ label, size: aligned, usage });
      bytes += aligned;
      if (accounting !== undefined) {
        handles.push(
          accounting.created({ kind: "buffer", category: "resident", owner: "GI/screen probes", label, bytes: aligned }, buf)
        );
      }
      return buf;
    };

    const tempSh0: readonly [GPUTexture, GPUTexture] = [
      makeTex("GI/screen probe temp SH0 A", "rgba32uint", 16),
      makeTex("GI/screen probe temp SH0 B", "rgba32uint", 16),
    ];
    const tempSh1: readonly [GPUTexture, GPUTexture] = [
      makeTex("GI/screen probe temp SH1 A", "rgba32uint", 16),
      makeTex("GI/screen probe temp SH1 B", "rgba32uint", 16),
    ];
    const tempMeta: readonly [GPUTexture, GPUTexture] = [
      makeTex("GI/screen probe temp meta A", "rgba16float", 8),
      makeTex("GI/screen probe temp meta B", "rgba16float", 8),
    ];
    const rawSh0 = makeTex("GI/screen probe raw SH0", "rgba32uint", 16);
    const rawSh1 = makeTex("GI/screen probe raw SH1", "rgba32uint", 16);
    const outSh0 = makeTex("GI/screen probe out SH0", "rgba32uint", 16);
    const outSh1 = makeTex("GI/screen probe out SH1", "rgba32uint", 16);
    const outMeta = makeTex("GI/screen probe out meta", "rgba16float", 8);

    const rw = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const probeGeometry = makeBuf("GI/screen probe geometry", grid.count * GI_SCREEN_PROBE_GEOMETRY_BYTES, rw);
    const raySamples = makeBuf("GI/screen probe ray samples", maxRays * GI_SCREEN_PROBE_RAY_SAMPLE_BYTES, rw);
    const rayDirs = makeBuf("GI/screen probe ray dirs", maxRays * GI_SCREEN_PROBE_RAY_DIR_BYTES, rw);
    const missQueue = makeBuf("GI/screen probe miss queue", maxRays * GI_SCREEN_PROBE_QUEUE_ITEM_BYTES, rw);
    const hitQueue = makeBuf("GI/screen probe hit queue", maxRays * GI_SCREEN_PROBE_QUEUE_ITEM_BYTES, rw);
    const counters = makeBuf("GI/screen probe counters", 16, rw);
    const indirectArgs = makeBuf(
      "GI/screen probe indirect args",
      32,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    );
    const paramsUniform = makeBuf(
      "GI/screen probe params",
      GI_SCREEN_PROBE_PARAMS_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );

    return {
      width,
      height,
      profile,
      gridW: grid.width,
      gridH: grid.height,
      spp,
      maxRays,
      bytes,
      handles,
      tempSh0,
      tempSh1,
      tempMeta,
      rawSh0,
      rawSh1,
      outSh0,
      outSh1,
      outMeta,
      probeGeometry,
      raySamples,
      rayDirs,
      missQueue,
      hitQueue,
      counters,
      indirectArgs,
      paramsUniform,
      ping: 0,
      hasHistory: false,
      prevViewProjection: new Float32Array(16),
    };
  }

  private destroyViewResources(state: ScreenProbeViewResources): void {
    state.tempSh0[0].destroy();
    state.tempSh0[1].destroy();
    state.tempSh1[0].destroy();
    state.tempSh1[1].destroy();
    state.tempMeta[0].destroy();
    state.tempMeta[1].destroy();
    state.rawSh0.destroy();
    state.rawSh1.destroy();
    state.outSh0.destroy();
    state.outSh1.destroy();
    state.outMeta.destroy();
    state.probeGeometry.destroy();
    state.raySamples.destroy();
    state.rayDirs.destroy();
    state.missQueue.destroy();
    state.hitQueue.destroy();
    state.counters.destroy();
    state.indirectArgs.destroy();
    state.paramsUniform.destroy();
    for (const handle of state.handles) {
      this.accounting?.destroyed(handle);
    }
    state.handles.length = 0;
  }

  /** Encodes the full G2 screen-probe pipeline for one View into `command`. */
  encode(command: GPUCommandContext, input: GiScreenProbeEncodeInput): void {
    const pipes = this.pipelines;
    const state = this.views.get(input.view);
    if (this.stopped || pipes === null || state === undefined) {
      return;
    }

    const rollbackPing = state.ping;
    const rollbackHasHistory = state.hasHistory;
    const rollbackPrevVp = new Float32Array(state.prevViewProjection);

    const cur = state.ping;
    const prev: 0 | 1 = cur === 0 ? 1 : 0;
    const resetHistory = input.resetHistory || !state.hasHistory;
    const maxMip = Math.max(0, input.nearest.mipLevelCount);
    const maxHistory = 64;

    const paramsData = new ArrayBuffer(GI_SCREEN_PROBE_PARAMS_BYTES);
    const u32 = new Uint32Array(paramsData);
    const f32 = new Float32Array(paramsData);
    u32[0] = input.width;
    u32[1] = input.height;
    u32[2] = state.gridW;
    u32[3] = state.gridH;
    u32[4] = GI_SCREEN_PROBE_TILE;
    u32[5] = state.spp;
    u32[6] = input.frameIndex >>> 0;
    u32[7] = maxMip;
    u32[8] = resetHistory ? 1 : 0;
    u32[9] = typeof input.lightingResponse === "number" ? input.lightingResponse : (input.lightingResponse ? 1 : 0);
    u32[10] = this.noiseBuffer !== null ? 1 : 0;
    u32[11] = maxHistory;
    u32[12] = state.gridW;
    u32[13] = state.gridH;
    u32[14] = 0;
    u32[15] = 0;
    for (let i = 0; i < 16; i++) {
      f32[16 + i] = state.prevViewProjection[i]!;
    }
    this.device.queue.writeBuffer(state.paramsUniform, 0, paramsData);
    command.clearBuffer(state.counters, 0, 16);

    const gx = Math.ceil(state.gridW / 8);
    const gy = Math.ceil(state.gridH / 8);

    // Pass 1: Probe Placement (scope 241)
    {
      const g0 = this.device.createBindGroup({
        layout: pipes.place.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: input.camera } },
          { binding: 1, resource: { buffer: input.geometry.instances } },
          { binding: 2, resource: { buffer: input.geometry.residentClusters } },
          { binding: 3, resource: { buffer: input.geometry.banks[0] } },
          { binding: 4, resource: { buffer: input.geometry.banks[1] } },
          { binding: 5, resource: { buffer: input.geometry.banks[2] } },
          { binding: 6, resource: { buffer: input.geometry.banks[3] } },
          { binding: 7, resource: input.visibility.createView() },
          { binding: 8, resource: input.depth.createView() },
        ],
      });
      const g1 = this.device.createBindGroup({
        layout: pipes.place.getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: { buffer: state.probeGeometry } },
          { binding: 2, resource: state.tempMeta[cur].createView() },
        ],
      });
      const pass = command.beginComputePass({ label: "GI/screen probe setup" }, 241);
      pass.setPipeline(pipes.place);
      pass.setBindGroup(0, g0);
      pass.setBindGroup(1, g1);
      pass.dispatchWorkgroups(gx, gy);
      pass.end();
    }

    // Pass 2A: Screen HiZ Trace + Subgroup Compact (scope 232)
    {
      const g0 = this.device.createBindGroup({
        layout: pipes.screenTrace.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: input.camera } },
          { binding: 1, resource: { buffer: state.paramsUniform } },
          { binding: 2, resource: input.depth.createView() },
          { binding: 3, resource: input.nearest.createView() },
          { binding: 4, resource: { buffer: state.probeGeometry } },
          { binding: 5, resource: { buffer: this.noiseBuffer ?? this.dummyNoise } },
        ],
      });
      const g1 = this.device.createBindGroup({
        layout: pipes.screenTrace.getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: { buffer: state.raySamples } },
          { binding: 1, resource: { buffer: state.rayDirs } },
          { binding: 2, resource: { buffer: state.missQueue } },
          { binding: 3, resource: { buffer: state.hitQueue } },
          { binding: 4, resource: { buffer: state.counters } },
        ],
      });
      const pass = command.beginComputePass({ label: "GI/screen march" }, 232);
      pass.setPipeline(pipes.screenTrace);
      pass.setBindGroup(0, g0);
      pass.setBindGroup(1, g1);
      pass.dispatchWorkgroups(Math.ceil(state.maxRays / 64));
      pass.end();
    }

    // Pass 2-Prep: Indirect Dispatch Args (1 workgroup)
    {
      const g0 = this.device.createBindGroup({
        layout: pipes.prepare.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.counters } },
          { binding: 1, resource: { buffer: state.indirectArgs } },
        ],
      });
      const pass = command.beginComputePass({ label: "GI/screen march prepare" }, 232);
      pass.setPipeline(pipes.prepare);
      pass.setBindGroup(0, g0);
      pass.dispatchWorkgroups(1);
      pass.end();
    }

    const traceRes = input.worldSdf.tracingResources;
    const cacheRes = input.surfaceCache.lookupResources;

    // Pass 2B1: Indirect World SDF Trace + Surface Cache (scope 242)
    {
      const physical = input.physical !== null;
      const pipe = physical ? pipes.worldTracePhysical : pipes.worldTraceNonPhysical;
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
              { binding: 5, resource: input.physical!.luts.views.scattering },
              { binding: 6, resource: input.physical!.luts.views.higherOrderScattering },
              { binding: 7, resource: input.physical!.luts.sampler },
            ],
          })
        : this.device.createBindGroup({
            layout: pipe.getBindGroupLayout(2),
            entries: [{ binding: 2, resource: input.authoredEnvironment ?? dummyEnvironment(this.device) }],
          });
      const g3 = this.device.createBindGroup({
        layout: pipe.getBindGroupLayout(3),
        entries: [
          { binding: 0, resource: { buffer: state.missQueue } },
          { binding: 1, resource: { buffer: state.counters } },
          { binding: 2, resource: { buffer: state.raySamples } },
        ],
      });
      const pass = command.beginComputePass({ label: "GI/screen world resolve" }, 242);
      pass.setPipeline(pipe);
      pass.setBindGroup(0, g0);
      pass.setBindGroup(1, g1);
      pass.setBindGroup(2, g2);
      pass.setBindGroup(3, g3);
      pass.dispatchWorkgroupsIndirect(state.indirectArgs, 0);
      pass.end();
    }

    // Pass 2B2: Indirect Screen-Hit Surface Cache Lookup (scope 243)
    {
      const g0 = this.device.createBindGroup({
        layout: pipes.screenResolve.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.hitQueue } },
          { binding: 1, resource: { buffer: state.counters } },
          { binding: 2, resource: { buffer: state.raySamples } },
        ],
      });
      const g1 = this.device.createBindGroup({
        layout: pipes.screenResolve.getBindGroupLayout(1),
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
      const pass = command.beginComputePass({ label: "GI/screen hit resolve" }, 243);
      pass.setPipeline(pipes.screenResolve);
      pass.setBindGroup(0, g0);
      pass.setBindGroup(1, g1);
      pass.dispatchWorkgroupsIndirect(state.indirectArgs, 16);
      pass.end();
    }

    // Pass 3A: Raw SH-L1 Projection (scope 237)
    {
      const g0 = this.device.createBindGroup({
        layout: pipes.project.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: { buffer: state.probeGeometry } },
          { binding: 2, resource: { buffer: state.raySamples } },
          { binding: 3, resource: { buffer: state.rayDirs } },
          { binding: 4, resource: state.rawSh0.createView() },
          { binding: 5, resource: state.rawSh1.createView() },
        ],
      });
      const pass = command.beginComputePass({ label: "GI/screen project" }, 237);
      pass.setPipeline(pipes.project);
      pass.setBindGroup(0, g0);
      pass.dispatchWorkgroups(gx, gy);
      pass.end();
    }

    // Pass 3B: Pre-Temporal 3x3 Bilateral Spatial Reuse (reuses outSh0/outSh1 as scratch before Pass 4)
    {
      const g0 = this.device.createBindGroup({
        layout: pipes.prefilter.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: state.rawSh0.createView() },
          { binding: 2, resource: state.rawSh1.createView() },
          { binding: 3, resource: state.tempMeta[cur].createView() },
          { binding: 4, resource: state.outSh0.createView() },
          { binding: 5, resource: state.outSh1.createView() },
        ],
      });
      const pass = command.beginComputePass({ label: "GI/screen prefilter" }, 234);
      pass.setPipeline(pipes.prefilter);
      pass.setBindGroup(0, g0);
      pass.dispatchWorkgroups(gx, gy);
      pass.end();
    }

    // Pass 3C: Temporal Reprojection & Accumulation (scope 237)
    {
      const g0 = this.device.createBindGroup({
        layout: pipes.projectTemporal.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: { buffer: state.probeGeometry } },
          { binding: 2, resource: state.outSh0.createView() },
          { binding: 3, resource: state.outSh1.createView() },
          { binding: 4, resource: state.tempSh0[prev].createView() },
          { binding: 5, resource: state.tempSh1[prev].createView() },
          { binding: 6, resource: state.tempMeta[prev].createView() },
          { binding: 7, resource: state.tempSh0[cur].createView() },
          { binding: 8, resource: state.tempSh1[cur].createView() },
        ],
      });
      const pass = command.beginComputePass({ label: "GI/screen temporal" }, 237);
      pass.setPipeline(pipes.projectTemporal);
      pass.setBindGroup(0, g0);
      pass.dispatchWorkgroups(gx, gy);
      pass.end();
    }

    // Pass 4A/4B/4C: 3-Pass À-Trous Bilateral Spatial Filter (steps 1, 2, 4; zero extra VRAM
    // by ping-ponging through outSh/rawSh at 1024x internal f16 scale, unscaling on Pass 4C).
    {
      const g0a = this.device.createBindGroup({
        layout: pipes.spatialFilter1.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: state.tempSh0[cur].createView() },
          { binding: 2, resource: state.tempSh1[cur].createView() },
          { binding: 3, resource: state.tempMeta[cur].createView() },
          { binding: 4, resource: state.outSh0.createView() },
          { binding: 5, resource: state.outSh1.createView() },
          { binding: 6, resource: state.outMeta.createView() },
        ],
      });
      const passA = command.beginComputePass({ label: "GI/screen filter step1" }, 234);
      passA.setPipeline(pipes.spatialFilter1);
      passA.setBindGroup(0, g0a);
      passA.dispatchWorkgroups(gx, gy);
      passA.end();

      const g0b = this.device.createBindGroup({
        layout: pipes.spatialFilter2.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: state.outSh0.createView() },
          { binding: 2, resource: state.outSh1.createView() },
          { binding: 3, resource: state.tempMeta[cur].createView() },
          { binding: 4, resource: state.rawSh0.createView() },
          { binding: 5, resource: state.rawSh1.createView() },
          { binding: 6, resource: state.outMeta.createView() },
        ],
      });
      const passB = command.beginComputePass({ label: "GI/screen filter step2" }, 234);
      passB.setPipeline(pipes.spatialFilter2);
      passB.setBindGroup(0, g0b);
      passB.dispatchWorkgroups(gx, gy);
      passB.end();

      const g0c = this.device.createBindGroup({
        layout: pipes.spatialFilter4.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: state.paramsUniform } },
          { binding: 1, resource: state.rawSh0.createView() },
          { binding: 2, resource: state.rawSh1.createView() },
          { binding: 3, resource: state.tempMeta[cur].createView() },
          { binding: 4, resource: state.outSh0.createView() },
          { binding: 5, resource: state.outSh1.createView() },
          { binding: 6, resource: state.outMeta.createView() },
        ],
      });
      const passC = command.beginComputePass({ label: "GI/screen filter near" }, 234);
      passC.setPipeline(pipes.spatialFilter4);
      passC.setBindGroup(0, g0c);
      passC.dispatchWorkgroups(gx, gy);
      passC.end();
    }

    // Advance temporal history state, with exact rollback if this command aborts.
    state.ping = prev;
    state.hasHistory = true;
    for (let i = 0; i < 16; i++) {
      state.prevViewProjection[i] = input.viewProjectionMatrix[i]!;
    }
    command.observeSubmission({
      submitted: () => {},
      aborted: () => {
        if (this.stopped || this.views.get(input.view) !== state) return;
        state.ping = rollbackPing;
        state.hasHistory = rollbackHasHistory;
        state.prevViewProjection.set(rollbackPrevVp);
      },
      failed: () => {},
    });
  }

  releaseView(view: GPUViewContext, fence: Promise<void>): void {
    const state = this.views.get(view);
    if (state === undefined) return;
    this.views.delete(view);
    void fence.catch(() => undefined).then(() => this.destroyViewResources(state));
  }

  async retire(fence: Promise<void> = Promise.resolve()): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pipelinesPending !== null) {
      await this.pipelinesPending.catch(() => undefined);
    }
    await fence.catch(() => undefined);
    for (const state of this.views.values()) {
      this.destroyViewResources(state);
    }
    this.views.clear();
    this.dummyNoise.destroy();
    for (const handle of this.sharedHandles) {
      this.accounting?.destroyed(handle);
    }
    this.sharedHandles.length = 0;
    if (this.noiseBuffer !== null) {
      this.noiseBuffer.destroy();
      this.noiseBuffer = null;
    }
    if (this.noiseHandle !== null) {
      this.accounting?.destroyed(this.noiseHandle);
      this.noiseHandle = null;
    }
  }
}
