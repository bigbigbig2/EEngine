import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { geometryQueryPipelines } from "../../gpu/GeometryQueryPipelines.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import {
  GI_RADIANCE_CAPTURE_BINDINGS as C,
  GI_RADIANCE_CAPTURE_WORKGROUP,
  GI_SCREEN_ABI,
  GI_SCREEN_BINDINGS as B,
  GI_SCREEN_PROBE_HISTORY,
  GI_SCREEN_PROBE_REGIONS,
  GI_SCREEN_STAGES,
  GI_TRACE_STATS_WORDS,
  giRadianceCaptureWgsl,
  giRadianceClampLuminance,
  giScreenWgsl,
  type GiScreenStage
} from "../../shaders/gi/gi_screen.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiWorldLighting } from "./GiWorldLighting.js";

/** Devtools scope ids of the screen passes (NativeScopeCatalog). */
export const GI_SCREEN_SCOPES: Readonly<Record<GiScreenStage, number>> = Object.freeze({
  probe_reproject: 305,
  probe_setup: 241,
  screen_march: 232,
  world_resolve: 242,
  hit_resolve: 243,
  project: 233,
  cache_store: 306,
  filter_near: 234,
  filter_far: 235,
  reconstruct: 236,
  denoise_near: 239,
  denoise_far: 240,
  temporal: 237
});

/** Devtools scope id of the GI U1 radiance capture (NativeScopeCatalog). */
export const GI_RADIANCE_CAPTURE_SCOPE = 315;

export type GiScreenResolution = "half" | "full";

/** Screen probe tuning. Fixed by the profile; not a public quality surface. */
export interface GiScreenPolicy {
  readonly resolution: GiScreenResolution;
  /** Screen trace length before the world continuation (P1: the full world distance,
   * so the hierarchical trace runs until it leaves the screen or runs out of steps). */
  readonly screenDistance: number;
  /** World continuation distance. */
  readonly worldDistance: number;
  /** Temporal blend weight of the current reconstruction. */
  readonly temporalAlpha: number;
}

export const GI_SCREEN_POLICIES: Readonly<Record<"performance" | "quality", GiScreenPolicy>> = Object.freeze({
  performance: Object.freeze({ resolution: "half", screenDistance: 200, worldDistance: 200, temporalAlpha: 0.15 }),
  quality: Object.freeze({ resolution: "full", screenDistance: 200, worldDistance: 200, temporalAlpha: 0.1 })
});

export interface GiScreenCapacity {
  readonly width: number;
  readonly height: number;
  readonly probeColumns: number;
  readonly probeRows: number;
  readonly activeColumns: number;
  readonly activeRows: number;
  /** Trace batches admitted (W7 B4): each batch traces one interleave phase. */
  readonly traceBatches: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly outputShift: 0 | 1;
  /** Radiance history extent (GI U1): half the internal extent in both profiles. */
  readonly radianceWidth: number;
  readonly radianceHeight: number;
  readonly raysPerFrame: number;
  readonly rayBytes: number;
  readonly probeBytes: number;
  readonly workBytes: number;
  readonly bufferBytes: number;
  readonly textureBytes: number;
}

/** Complete per-View admission; no capacity is clamped. */
export function planGiScreenCapacity(width: number, height: number, policy: GiScreenPolicy): GiScreenCapacity {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new RangeError("GI screen extent must be positive integers");
  }
  const spacing = GI_SCREEN_ABI.probeSpacing;
  const probeColumns = Math.ceil(width / spacing);
  const probeRows = Math.ceil(height / spacing);
  const activeColumns = Math.ceil(probeColumns / 2);
  const activeRows = Math.ceil(probeRows / 2);
  // Two trace batches per frame (W7 B4).
  const traceBatches = 2;
  const outputShift = policy.resolution === "half" ? 1 : 0;
  const outputWidth = Math.max(1, Math.ceil(width / (1 << outputShift)));
  const outputHeight = Math.max(1, Math.ceil(height / (1 << outputShift)));
  const radianceWidth = Math.ceil(width / 2);
  const radianceHeight = Math.ceil(height / 2);
  const raysPerFrame = traceBatches * activeColumns * activeRows * GI_SCREEN_ABI.raysPerProbe;
  const probeCount = probeColumns * probeRows;
  // Probe grid (W8): two raw grids written in turn, near- and far-filtered copies and
  // the thin-geometry side cache, plus the per-slot setup region; screen work: hit
  // counter, one ray index per possible hit and one side cache claim per slot.
  const probeBytes =
    (GI_SCREEN_PROBE_REGIONS.setup * probeCount + traceBatches * activeColumns * activeRows) * GI_SCREEN_ABI.probeBytes;
  // Tail: GI trace stats words (diagnostics; written only by trace-stats pipelines),
  // then the c5f world-trace miss queue (indirect args 3, length 1, one index per ray).
  const workBytes = 4 * (1 + raysPerFrame + probeCount + GI_TRACE_STATS_WORDS + 4 + raysPerFrame);
  // Rays: per-ray result plus the drawn direction / importance weight (W6 S4b).
  const rayBytes = 2 * raysPerFrame * GI_SCREEN_ABI.rayBytes;
  const bufferBytes = GI_SCREEN_ABI.frameBytes + rayBytes + probeBytes + workBytes;
  // Reconstruction, denoise scratch and two temporal histories (rgba16float), the
  // sky visibility / reactivity pair of Native Surface (rgba8unorm, W7 P0-2), the
  // D texel surface cache (rgba32float, W7 A1) and the radiance history (rgba16float,
  // half internal extent, GI U1).
  const textureBytes =
    4 * outputWidth * outputHeight * 8 +
    2 * outputWidth * outputHeight * 4 +
    outputWidth * outputHeight * 16 +
    radianceWidth * radianceHeight * 8;
  return Object.freeze({
    width,
    height,
    probeColumns,
    probeRows,
    activeColumns,
    activeRows,
    traceBatches,
    outputWidth,
    outputHeight,
    outputShift,
    radianceWidth,
    radianceHeight,
    raysPerFrame,
    rayBytes,
    probeBytes,
    workBytes,
    bufferBytes,
    textureBytes
  });
}

function pcg(v: number): number {
  const state = (Math.imul(v >>> 0, 747796405) + 2891336453) >>> 0;
  const word = Math.imul(((state >>> ((state >>> 28) + 4)) ^ state) >>> 0, 277803737) >>> 0;
  return ((word >>> 22) ^ word) >>> 0;
}

/** CPU mirror of gi_active_tile (W7 P1-2, B4) for diagnostics: the rays[] slot that
 * traced probe tile (tx, ty) in the frame with this serial, or -1 if it was not
 * traced then. */
export function giScreenTracedSlot(capacity: GiScreenCapacity, serial: number, tx: number, ty: number): number {
  const bx = tx >> 1, by = ty >> 1;
  if (bx >= capacity.activeColumns || by >= capacity.activeRows) return -1;
  for (let batch = 0; batch < capacity.traceBatches; batch++) {
    const q = ((serial & 3) + 2 * batch) & 3;
    const k = (q + pcg((Math.imul(bx, 73856093) ^ Math.imul(by, 19349663)) >>> 0)) & 3;
    const sub = (0x2130 >> (k * 4)) & 3;
    if (bx * 2 + (sub & 1) === tx && by * 2 + (sub >> 1) === ty) {
      return batch * capacity.activeColumns * capacity.activeRows + by * capacity.activeColumns + bx;
    }
  }
  return -1;
}

interface ScreenPipelines {
  readonly stages: ReadonlyMap<GiScreenStage, GPUComputePipeline>;
  /** GI U1 radiance capture (its own layout, CAPTURE_LAYOUT). */
  readonly capture: GPUComputePipeline;
}

const SCREEN_LAYOUT: readonly GPUBindGroupLayoutEntry[] = [
  { binding: B.frame, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
  { binding: B.depth, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
  { binding: B.nearest, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
  { binding: B.rays, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
  { binding: B.probes, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
  { binding: B.reconstructed, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
  { binding: B.history, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
  {
    binding: B.output,
    visibility: GPUShaderStage.COMPUTE,
    storageTexture: { format: "rgba16float", access: "write-only" }
  },
  {
    binding: B.visibility,
    visibility: GPUShaderStage.COMPUTE,
    storageTexture: { format: "rgba8unorm", access: "write-only" }
  },
  { binding: B.work, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
  { binding: B.geometry, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
  {
    binding: B.geometryOutput,
    visibility: GPUShaderStage.COMPUTE,
    storageTexture: { format: "rgba32float", access: "write-only" }
  },
  { binding: B.visibilityHistory, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
  { binding: B.radianceHistory, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } }
];

/** GI U1 radiance capture group (giRadianceCaptureWgsl). */
const CAPTURE_LAYOUT: readonly GPUBindGroupLayoutEntry[] = [
  { binding: C.frame, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
  { binding: C.depth, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
  { binding: C.radiance, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
  { binding: C.exposure, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
  {
    binding: C.output,
    visibility: GPUShaderStage.COMPUTE,
    storageTexture: { format: "rgba16float", access: "write-only" }
  }
];

const pipelineCache = new WeakMap<GPUDevice, Map<string, Promise<ScreenPipelines>>>();

/** GI trace stats (diagnostics, default off): pipelines built after this is set count
 * world trace steps/samples/restarts into the screen work tail. Never on in production. */
let giTraceStatsEnabled = false;

export function setGiTraceStats(enabled: boolean): void {
  giTraceStatsEnabled = enabled;
}

function screenPipelines(lighting: GiWorldLighting): Promise<ScreenPipelines> {
  const device = lighting.device;
  const variant = lighting.environmentVariant;
  const layouts = lighting.screenLayouts;
  // Labs enable it before the page builds its pipelines (an init script sets the global).
  const traceStats =
    giTraceStatsEnabled || (globalThis as { __EENGINE_GI_TRACE_STATS__?: unknown }).__EENGINE_GI_TRACE_STATS__ === true;
  const key = `${variant.physical}/${variant.clouds}/${traceStats}`;
  let perDevice = pipelineCache.get(device);
  if (perDevice === undefined) {
    perDevice = new Map();
    pipelineCache.set(device, perDevice);
  }
  let pending = perDevice.get(key);
  if (pending === undefined) {
    const cache = geometryQueryPipelines(device);
    const screenLayout = cache.layouts.obtainBindGroupLayout({ entries: [...SCREEN_LAYOUT] });
    const layout = device.createPipelineLayout({
      label: "GI/screen probes",
      bindGroupLayouts: [screenLayout, layouts.world, layouts.capture]
    });
    const module = device.createShaderModule({
      label: "GI/screen probes",
      code: giScreenWgsl(variant.physical, variant.clouds, traceStats)
    });
    const captureLayout = device.createPipelineLayout({
      label: "GI/radiance capture",
      bindGroupLayouts: [cache.layouts.obtainBindGroupLayout({ entries: [...CAPTURE_LAYOUT] })]
    });
    const captureModule = device.createShaderModule({
      label: "GI/radiance capture",
      code: giRadianceCaptureWgsl()
    });
    pending = (async () => {
      const stages = new Map<GiScreenStage, GPUComputePipeline>();
      for (const stage of GI_SCREEN_STAGES) {
        stages.set(
          stage,
          await device.createComputePipelineAsync({
            label: `GI/screen ${stage}`,
            layout,
            compute: { module, entryPoint: stage }
          })
        );
      }
      const capture = await device.createComputePipelineAsync({
        label: "GI/radiance capture",
        layout: captureLayout,
        compute: { module: captureModule, entryPoint: "radiance_capture" }
      });
      return { stages, capture };
    })();
    perDevice.set(key, pending);
    const failed = pending;
    void failed.catch(() => {
      if (perDevice!.get(key) === failed) {
        perDevice!.delete(key);
      }
    });
  }
  return pending;
}

/** Warm the screen pipelines of a lighting owner's environment variant. */
export function prepareGiScreenPipelines(lighting: GiWorldLighting): Promise<void> {
  return screenPipelines(lighting).then(() => undefined);
}

export interface GiScreenCamera {
  readonly position: readonly [number, number, number];
  readonly forward: readonly [number, number, number];
  readonly viewProjection: ArrayLike<number>;
  readonly inverseViewProjection: ArrayLike<number>;
}

export interface GiScreenFrame {
  readonly serial: number;
  readonly camera: GiScreenCamera;
  /** Final opaque reverse-Z depth (depth32float, internal extent). */
  readonly depth: GPUTexture;
  /** Shared nearest pyramid, logical mips 1..6 (r32float, half extent). */
  readonly nearest: GPUTexture;
  readonly lighting: GiWorldLighting;
  /** History must be dropped on camera cuts and View resets. */
  readonly resetHistory: boolean;
  /** Lighting event response (W6 S6): probe history capped at RESPONSE_PROBE_HISTORY
   * traces and the D temporal blend raised to RESPONSE_TEMPORAL_ALPHA. */
  readonly lightingResponse?: boolean;
  /** Sun irradiance of this frame's lighting capture (linear Rec709, scene-referred;
   * zero when the sun is off). Sets the radiance capture's luminance ceiling (GI U1). */
  readonly sunIrradiance: readonly [number, number, number];
}

/** GI U1 radiance capture input, encoded after Native Surface in the same command. */
export interface GiScreenCaptureInput {
  /** Native Surface/HDR: pre-SSR opaque radiance, linear Rec2020 x P (rgba16float, internal extent). */
  readonly radiance: GPUTexture;
  /** Final opaque reverse-Z depth (depth32float, internal extent). */
  readonly depth: GPUTexture;
  /** GPU pre-exposure P Native Surface multiplied by this frame (f32 at offset 0). */
  readonly exposure: GPUBuffer;
}

const RESPONSE_PROBE_HISTORY = 2;
const RESPONSE_TEMPORAL_ALPHA = 0.5;

/**
 * Per-View screen probe owner. Persistent: the probe grid (two raw
 * grids written in turn, two filtered copies and the thin-geometry side cache), the traced-ray scratch, the reconstruction and two
 * temporal D histories, and the radiance history (GI U1). Thirteen fixed compute passes per frame, independent of
 * material and light counts, plus the radiance capture after Native Surface. D is the history written this frame.
 */
export class GiScreen extends GiGpuOwner {
  readonly capacity: GiScreenCapacity;
  readonly policy: GiScreenPolicy;
  private readonly frameBuffer: GPUBuffer;
  private readonly rays: GPUBuffer;
  private readonly probes: GPUBuffer;
  private readonly work: GPUBuffer;
  /** c5f: world_resolve indirect arguments, copied from the miss queue header each frame. */
  private readonly missIndirect: GPUBuffer;
  private readonly reconstructed: GPUTexture;
  private readonly histories: readonly [GPUTexture, GPUTexture];
  /** Sky visibility / reactivity pair (W7 P0-2): [parity] is written, the other read. */
  private readonly skyVisibilities: readonly [GPUTexture, GPUTexture];
  private readonly denoised: GPUTexture;
  /** D texel surface cache (W7 A1) and the 1x1 stand-in bound on its unused side. */
  private readonly geometry: GPUTexture;
  private readonly geometryDummy: GPUTexture;
  /** GI U1: last captured opaque radiance (half internal extent). hit_resolve reads
   * it in the frame after its capture; one texture suffices because the capture of a
   * frame runs after that frame's screen passes. */
  private readonly radianceHistory: GPUTexture;
  private readonly textureHandles: ResourceHandle[] = [];
  private readonly frameWords = new Uint32Array(GI_SCREEN_ABI.frameBytes / 4);
  /** f32 view of frameWords, built once (no per-frame view allocation). */
  private readonly frameFloats = new Float32Array(this.frameWords.buffer);
  private readonly views = new Map<GPUTexture, GPUTextureView>();
  private groups: {
    readonly key: readonly unknown[];
    readonly screen: readonly GPUBindGroup[];
  } | null = null;
  private parity = 0;
  private historyValid = false;
  /** GI U1: the most recently submitted frame captured its radiance. */
  private radianceValid = false;
  /** GI U1: capture state of the frame being encoded (set by encode, marked by encodeCapture). */
  private encoding: { readonly command: GPUCommandContext; captured: boolean } | null = null;
  private captureGroup: {
    readonly radiance: GPUTexture;
    readonly depth: GPUTexture;
    readonly exposure: GPUBuffer;
    readonly layout: GPUBindGroupLayout;
    readonly group: GPUBindGroup;
  } | null = null;
  private previous: { readonly position: number[]; readonly forward: number[]; readonly viewProjection: Float32Array } | null =
    null;
  private submittedFrames = 0;

  constructor(
    device: GPUDevice,
    width: number,
    height: number,
    policy: GiScreenPolicy,
    accounting?: ResourceAccounting
  ) {
    const capacity = planGiScreenCapacity(width, height, policy);
    super(device, "GI/screen probes", capacity.bufferBytes + 4096, accounting);
    this.capacity = capacity;
    this.policy = policy;
    const textures: GPUTexture[] = [];
    try {
      this.frameBuffer = this.allocate("frame", GI_SCREEN_ABI.frameBytes, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.rays = this.allocate(
        "traced rays",
        capacity.rayBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      // Raw grid, near-filtered and far-filtered copies and the probe setup region in one binding.
      this.probes = this.allocate(
        "probe grid",
        capacity.probeBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      );
      // COPY_SRC: trace stats tail readback (diagnostics only); frames never read it back.
      // The c5f miss queue header is copied out to `missIndirect` before world_resolve:
      // a buffer bound read-write cannot also be the indirect source of the same pass.
      this.work = this.allocate("screen hit queue", capacity.workBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      this.missIndirect = this.allocate("world miss indirect", 16, GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST);
      const texture = (
        label: string,
        format: GPUTextureFormat = "rgba16float",
        width = capacity.outputWidth,
        height = capacity.outputHeight
      ): GPUTexture => {
        const resource = device.createTexture({
          label: `GI/screen ${label}`,
          size: [width, height],
          format,
          // COPY_SRC: diagnostic/oracle readback only; never read back by frames.
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
        });
        textures.push(resource);
        const handle = accounting?.created(
          {
            kind: "texture",
            owner: "GI/screen probes",
            category: "resident",
            label: resource.label,
            bytes: width * height * (format === "rgba8unorm" ? 4 : format === "rgba32float" ? 16 : 8)
          },
          resource
        );
        if (handle !== undefined) {
          this.textureHandles.push(handle);
        }
        return resource;
      };
      this.reconstructed = texture("reconstruction");
      this.histories = [texture("D history 0"), texture("D history 1")];
      this.skyVisibilities = [texture("sky visibility 0", "rgba8unorm"), texture("sky visibility 1", "rgba8unorm")];
      this.denoised = texture("denoise scratch");
      this.geometry = texture("surface cache", "rgba32float");
      this.radianceHistory = texture("radiance history", "rgba16float", capacity.radianceWidth, capacity.radianceHeight);
      this.geometryDummy = device.createTexture({
        label: "GI/screen surface cache stand-in",
        size: [1, 1],
        format: "rgba32float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });
      textures.push(this.geometryDummy);
      this.releases.push(() => {
        for (const resource of textures) {
          resource.destroy();
        }
        for (const handle of this.textureHandles) {
          accounting!.destroyed(handle);
        }
      });
    } catch (error) {
      for (const resource of textures) {
        resource.destroy();
      }
      this.destroy();
      throw error;
    }
  }

  get width(): number {
    return this.capacity.width;
  }

  get height(): number {
    return this.capacity.height;
  }

  /** Total persistent bytes (buffers + textures) of this View's screen owner. */
  get residentBytes(): number {
    return this.byteLength + this.capacity.textureBytes;
  }

  /** D written by the most recently encoded frame (rgba16float). */
  get diffuse(): GPUTexture {
    return this.histories[this.parity]!;
  }

  /** D the next encoded frame writes and Native Surface reads in that frame. */
  get nextDiffuse(): GPUTexture {
    return this.histories[(this.parity + 1) & 1]!;
  }

  /** Sky visibility (r) for specular occlusion, written by the next encoded frame
   * (g GI reactivity, b unknown-brick ray share, a probe confidence). */
  get visibility(): GPUTexture {
    return this.skyVisibilities[(this.parity + 1) & 1]!;
  }

  /** c5f: byte offset of the world-trace miss queue header (indirect args) in `work`. */
  private get missQueueOffset(): number {
    const probeCount = this.capacity.probeColumns * this.capacity.probeRows;
    return 4 * (1 + this.capacity.raysPerFrame + probeCount + GI_TRACE_STATS_WORDS);
  }

  /** Oracle/diagnostic access (COPY_SRC); frames never read these back. */
  get diagnosticResources(): {
    readonly probes: GPUBuffer;
    readonly rays: GPUBuffer;
    readonly reconstructed: GPUTexture;
    readonly radianceHistory: GPUTexture;
    readonly work: GPUBuffer;
    /** Byte offset of the GI trace stats tail in `work` (GI_TRACE_STATS_WORDS u32). */
    readonly traceStatsOffset: number;
  } {
    const probeCount = this.capacity.probeColumns * this.capacity.probeRows;
    return {
      probes: this.probes,
      rays: this.rays,
      reconstructed: this.reconstructed,
      radianceHistory: this.radianceHistory,
      work: this.work,
      traceStatsOffset: 4 * (1 + this.capacity.raysPerFrame + probeCount)
    };
  }

  /** GI U1 diagnostics: whether the next encoded frame reads a captured radiance history. */
  get radianceHistoryValid(): boolean {
    return this.radianceValid;
  }

  /** GI U1 radiance history: read by this frame's screen passes, then written by its capture. */
  get radiance(): GPUTexture {
    return this.radianceHistory;
  }

  get frames(): number {
    return this.submittedFrames;
  }

  /** Diagnostics (W8): probe region (GI_SCREEN_PROBE_REGIONS) of the raw grid written
   * by the most recently submitted frame; the other raw region holds the frame before. */
  get rawGridRegion(): number {
    return this.parity === 0 ? GI_SCREEN_PROBE_REGIONS.rawA : GI_SCREEN_PROBE_REGIONS.rawB;
  }

  /** Diagnostics: rays[] slot of tile (tx, ty) traced in the frame with this serial, or -1. */
  tracedSlot(tx: number, ty: number, serial: number): number {
    return giScreenTracedSlot(this.capacity, serial, tx, ty);
  }

  /** Diagnostics: per-ray results in rays[]; the drawn directions follow at this offset. */
  get tracedRays(): number {
    return this.capacity.raysPerFrame;
  }

  private view(texture: GPUTexture): GPUTextureView {
    let view = this.views.get(texture);
    if (view === undefined) {
      view = texture.createView();
      this.views.set(texture, view);
    }
    return view;
  }

  /** Screen groups per parity: [frame, reconstruct, denoise near, denoise far].
   * reconstruct writes A (the reconstruction), denoise near A -> B, denoise far
   * B -> A, every other stage reads A and writes the current history. */
  private screenGroups(input: GiScreenFrame, layout: GPUBindGroupLayout): readonly GPUBindGroup[] {
    const key = [input.depth, input.nearest, layout];
    if (this.groups !== null && key.every((value, index) => value === this.groups!.key[index])) {
      return this.groups.screen;
    }
    const groups: GPUBindGroup[] = [];
    for (let parity = 0; parity < 2; parity++) {
      const current = this.histories[parity]!;
      const previous = this.histories[1 - parity]!;
      // Only reconstruct writes the surface cache; every other stage reads it.
      const variants: readonly (readonly [string, GPUTexture, GPUTexture, boolean])[] = [
        ["frame", this.reconstructed, current, false],
        ["reconstruct", previous, this.reconstructed, true],
        ["denoise near", this.reconstructed, this.denoised, false],
        ["denoise far", this.denoised, this.reconstructed, false]
      ];
      for (const [label, read, write, writesGeometry] of variants) {
        groups.push(
          this.device.createBindGroup({
            label: `GI/screen probes ${label} ${parity}`,
            layout,
            entries: [
              { binding: B.frame, resource: { buffer: this.frameBuffer } },
              { binding: B.depth, resource: this.view(input.depth) },
              { binding: B.nearest, resource: this.view(input.nearest) },
              { binding: B.rays, resource: { buffer: this.rays } },
              { binding: B.probes, resource: { buffer: this.probes } },
              { binding: B.reconstructed, resource: this.view(read) },
              { binding: B.history, resource: this.view(previous) },
              { binding: B.output, resource: this.view(write) },
              { binding: B.visibility, resource: this.view(this.skyVisibilities[parity]!) },
              { binding: B.work, resource: { buffer: this.work } },
              { binding: B.geometry, resource: this.view(writesGeometry ? this.geometryDummy : this.geometry) },
              { binding: B.geometryOutput, resource: this.view(writesGeometry ? this.geometry : this.geometryDummy) },
              { binding: B.visibilityHistory, resource: this.view(this.skyVisibilities[1 - parity]!) },
              { binding: B.radianceHistory, resource: this.view(this.radianceHistory) }
            ]
          })
        );
      }
    }
    this.groups = { key, screen: groups };
    return groups;
  }

  private writeFrame(
    input: GiScreenFrame,
    phase: number,
    parity: number,
    historyValid: boolean,
    radianceValid: boolean
  ): void {
    const capacity = this.capacity;
    const words = this.frameWords;
    const floats = this.frameFloats;
    const camera = input.camera;
    const previous = this.previous ?? {
      position: [...camera.position],
      forward: [...camera.forward],
      viewProjection: Float32Array.from(camera.viewProjection)
    };
    words.set([capacity.width, capacity.height, capacity.probeColumns, capacity.probeRows], 0);
    words.set([capacity.outputWidth, capacity.outputHeight, capacity.outputShift, phase], 4);
    words.set([capacity.activeColumns, capacity.activeRows, input.serial >>> 0, historyValid ? 1 : 0], 8);
    floats.set([...camera.position, this.policy.screenDistance], 12);
    floats.set([...camera.forward, this.policy.worldDistance], 16);
    const response = input.lightingResponse === true;
    floats.set([...previous.position, response ? Math.max(this.policy.temporalAlpha, RESPONSE_TEMPORAL_ALPHA) : this.policy.temporalAlpha], 20);
    floats.set([...previous.forward, input.lighting.world.settings.baseVoxelSize], 24);
    floats.set(camera.viewProjection, 28);
    floats.set(camera.inverseViewProjection, 44);
    floats.set(previous.viewProjection, 60);
    // reserved.x: probe history cap in traces (W6 S6); y: last frame's radiance was
    // captured (GI U1, hit_resolve reads radiance_history); zw unused.
    floats.set([response ? RESPONSE_PROBE_HISTORY : GI_SCREEN_PROBE_HISTORY, radianceValid ? 1 : 0,
      giRadianceClampLuminance(input.sunIrradiance), 0], 76);
    // grid (W8): the raw probe grid follows the D history parity; this frame writes
    // one and reprojects the previous frame's from the other.
    const written = parity === 0 ? GI_SCREEN_PROBE_REGIONS.rawA : GI_SCREEN_PROBE_REGIONS.rawB;
    const previousGrid = parity === 0 ? GI_SCREEN_PROBE_REGIONS.rawB : GI_SCREEN_PROBE_REGIONS.rawA;
    words.set([written, previousGrid, 0, 0], 80);
    this.device.queue.writeBuffer(this.frameBuffer, 0, words);
  }

  /** Thirteen fixed passes. Encode after the world lighting update of the same frame. */
  async prepare(lighting: GiWorldLighting): Promise<void> {
    await screenPipelines(lighting);
  }

  encode(command: GPUCommandContext, input: GiScreenFrame, pipelines: ScreenPipelinesHandle): void {
    if (!this.valid || command.closed || !input.lighting.valid) {
      throw new Error("GI screen probes are unavailable for this command");
    }
    if (input.depth.width !== this.capacity.width || input.depth.height !== this.capacity.height) {
      throw new Error("GI screen probes require the admitted internal extent");
    }
    this.observe(command);
    input.lighting.world.observe(command);
    input.lighting.observe(command);
    const parity = (this.parity + 1) & 1;
    const historyValid = this.historyValid && !input.resetHistory;
    // GI U1: the radiance history belongs to the previous submitted frame of this
    // View only if that frame captured it; a reset drops it with the D history.
    const radianceValid = this.radianceValid && !input.resetHistory;
    const phase = input.serial & 3;
    this.writeFrame(input, phase, parity, historyValid, radianceValid);
    const capacity = this.capacity;
    const groups = this.screenGroups(input, pipelines.screenLayout);
    const frameGroup = groups[parity * 4]!;
    const stageGroups: Partial<Record<GiScreenStage, GPUBindGroup>> = {
      reconstruct: groups[parity * 4 + 1]!,
      denoise_near: groups[parity * 4 + 2]!,
      denoise_far: groups[parity * 4 + 3]!
    };
    const worldGroup = input.lighting.worldBindGroup;
    const captureGroup = input.lighting.captureBindGroup;
    const probes = capacity.probeColumns * capacity.probeRows;
    const traced = capacity.traceBatches * capacity.activeColumns * capacity.activeRows;
    const rays = capacity.raysPerFrame;
    const counts: Record<GiScreenStage, readonly [number, number]> = {
      probe_reproject: [Math.ceil(probes / 64), 1],
      probe_setup: [Math.ceil(traced / 64), 1],
      screen_march: [Math.ceil(rays / 64), 1],
      world_resolve: [Math.ceil(rays / 64), 1],
      hit_resolve: [Math.ceil(rays / 64), 1],
      project: [Math.ceil(traced / 64), 1],
      cache_store: [Math.ceil(traced / 64), 1],
      filter_near: [Math.ceil(probes / 64), 1],
      filter_far: [Math.ceil(probes / 64), 1],
      reconstruct: [Math.ceil(capacity.outputWidth / 8), Math.ceil(capacity.outputHeight / 8)],
      denoise_near: [Math.ceil(capacity.outputWidth / 8), Math.ceil(capacity.outputHeight / 8)],
      denoise_far: [Math.ceil(capacity.outputWidth / 8), Math.ceil(capacity.outputHeight / 8)],
      temporal: [Math.ceil(capacity.outputWidth / 8), Math.ceil(capacity.outputHeight / 8)]
    };
    for (const stage of GI_SCREEN_STAGES) {
      if (stage === "world_resolve") {
        command.copyBufferToBuffer(this.work, this.missQueueOffset, this.missIndirect, 0, 12);
      }
      const pass = beginNativeComputePass(command, GI_SCREEN_SCOPES[stage], { label: `GI/screen ${stage}` });
      pass.setPipeline(pipelines.stages.get(stage)!);
      pass.setBindGroup(0, stageGroups[stage] ?? frameGroup);
      pass.setBindGroup(1, worldGroup);
      pass.setBindGroup(2, captureGroup);
      const [x, y] = counts[stage];
      if (stage === "world_resolve") {
        // c5f: only the compacted pending misses (header written on the GPU this frame).
        pass.dispatchWorkgroupsIndirect(this.missIndirect, 0);
      } else {
        pass.dispatchWorkgroups(x, y);
      }
      pass.end();
    }
    const camera = input.camera;
    const committed = {
      position: [...camera.position],
      forward: [...camera.forward],
      viewProjection: Float32Array.from(camera.viewProjection)
    };
    const encoding = { command, captured: false };
    this.encoding = encoding;
    command.observeSubmission({
      submitted: () => {
        this.parity = parity;
        this.historyValid = true;
        this.radianceValid = encoding.captured;
        this.previous = committed;
        this.submittedFrames++;
      },
      aborted: () => {},
      failed: () => {
        this.historyValid = false;
        this.radianceValid = false;
      }
    });
  }

  /**
   * GI U1: captures this frame's opaque radiance for the next frame's screen hits.
   * Encode after Native Surface wrote `radiance` and after this frame's screen passes
   * (they read the previous capture from the same texture); the FrameGraph orders both.
   * A frame that skips it (debug views that rewrite Native Surface/HDR) leaves the
   * next frame without a radiance history: its world hits stay dark (worldUnlit).
   */
  encodeCapture(command: GPUCommandContext, input: GiScreenCaptureInput, pipelines: ScreenPipelinesHandle): void {
    const encoding = this.encoding;
    if (!this.valid || command.closed || encoding === null || encoding.command !== command) {
      throw new Error("GI radiance capture requires this frame's screen passes in the same command");
    }
    if (input.radiance.width !== this.capacity.width || input.radiance.height !== this.capacity.height) {
      throw new Error("GI radiance capture requires the admitted internal extent");
    }
    if (input.depth.width !== this.capacity.width || input.depth.height !== this.capacity.height) {
      throw new Error("GI radiance capture requires the admitted internal extent");
    }
    let cached = this.captureGroup;
    if (
      cached === null ||
      cached.radiance !== input.radiance ||
      cached.depth !== input.depth ||
      cached.exposure !== input.exposure ||
      cached.layout !== pipelines.captureLayout
    ) {
      const group = this.device.createBindGroup({
        label: "GI/radiance capture",
        layout: pipelines.captureLayout,
        entries: [
          { binding: C.frame, resource: { buffer: this.frameBuffer } },
          { binding: C.depth, resource: this.view(input.depth) },
          { binding: C.radiance, resource: input.radiance.createView() },
          { binding: C.exposure, resource: { buffer: input.exposure, offset: 0, size: 4 } },
          { binding: C.output, resource: this.view(this.radianceHistory) }
        ]
      });
      cached = {
        radiance: input.radiance,
        depth: input.depth,
        exposure: input.exposure,
        layout: pipelines.captureLayout,
        group
      };
      this.captureGroup = cached;
    }
    const pass = beginNativeComputePass(command, GI_RADIANCE_CAPTURE_SCOPE, { label: "GI/radiance capture" });
    pass.setPipeline(pipelines.capture);
    pass.setBindGroup(0, cached.group);
    pass.dispatchWorkgroups(
      Math.ceil(this.capacity.radianceWidth / GI_RADIANCE_CAPTURE_WORKGROUP),
      Math.ceil(this.capacity.radianceHeight / GI_RADIANCE_CAPTURE_WORKGROUP)
    );
    pass.end();
    encoding.captured = true;
  }

  /** Resolve the pipelines of the lighting owner's variant if already compiled. */
  static async pipelines(lighting: GiWorldLighting): Promise<ScreenPipelinesHandle> {
    const resolved = await screenPipelines(lighting);
    const layouts = geometryQueryPipelines(lighting.device).layouts;
    const screenLayout = layouts.obtainBindGroupLayout({ entries: [...SCREEN_LAYOUT] });
    const captureLayout = layouts.obtainBindGroupLayout({ entries: [...CAPTURE_LAYOUT] });
    return Object.freeze({ stages: resolved.stages, screenLayout, capture: resolved.capture, captureLayout, lighting });
  }
}

export interface ScreenPipelinesHandle {
  readonly stages: ReadonlyMap<GiScreenStage, GPUComputePipeline>;
  readonly screenLayout: GPUBindGroupLayout;
  /** GI U1 radiance capture pipeline and its group layout. */
  readonly capture: GPUComputePipeline;
  readonly captureLayout: GPUBindGroupLayout;
  readonly lighting: GiWorldLighting;
}
