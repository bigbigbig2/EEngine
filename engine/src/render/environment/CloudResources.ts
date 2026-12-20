/**
 * World-scoped W3-R CloudResources owner:
 * - Lazy GPU Compute noise baking (WickedEngine + sebh/TileableVolumeNoise, 0 static binary fetches):
 *   128^3 RGBA8 BaseShape + 8 mips, 32^3 RGBA8 DetailErosion + 6 mips,
 *   128^2 RGBA8 3-channel Curl, 512^2 RGBA8 dual-layer WeatherMap
 * - 2-Cascade rgba16float 3-Channel Beer Shadow Map (2 x 256^2 = 1.00 MiB) ported from
 *   WickedEngine volumetricCloud_shadow_renderCS.hlsl (angle-adaptive 18-28 steps,
 *   frontDepthKm / meanExtinction / maxOpticalDepth, alternating cascade refresh on wind drift)
 * - Strictly 0 VRAM allocated when clouds are disabled (Anchor A5)
 */
import { captureAmortizationOff } from "../../devtools/CaptureOverrides.js";
import { beginNativeComputePass, recordNativeFact } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import {
  estimateTextureBytes,
  type ResourceAccounting,
  type ResourceHandle
} from "../../gpu/ResourceAccounting.js";
import {
  CLOUD_BAKE_BASE_SHAPE_WGSL,
  CLOUD_BAKE_CURL_WGSL,
  CLOUD_BAKE_DETAIL_EROSION_WGSL,
  CLOUD_BAKE_WEATHER_MAP_WGSL,
  CLOUD_MIP_3D_WGSL,
} from "../../shaders/atmosphere/cloud_noise.js";
import {
  CLOUD_DENSITY_WGSL,
  CLOUD_LIGHT_GRID_COMPUTE_WGSL,
  CLOUD_PARAMETERS_BYTES,
  CLOUD_TYPES_WGSL,
} from "../../shaders/clouds.js";
import type { GlobalWindField } from "./GlobalWindField.js";
import {
  resolveAtmosphereOpticalProfile,
  type PhysicalEnvironmentSnapshot,
} from "./PhysicalEnvironmentState.js";
import { packCloudParameters, resolveCloudGridSpec } from "./PhysicalWeather.js";

const STAGE_COMPUTE = 4;

export interface CloudSelection {
  readonly parameters: GPUBuffer;
  readonly sunlight: readonly number[];
  readonly bsm: GPUTextureView;
  readonly bsmTexture: GPUTexture;
  readonly lightGrid: GPUTextureView;
  readonly lightGridTexture: GPUTexture;
  /** Alias preserved for transitional callers inspecting shadow view. */
  readonly shadow: GPUTextureView;
  readonly weather: GPUTextureView;
  readonly shape: GPUTextureView;
  readonly detail: GPUTextureView;
  readonly curl: GPUTextureView;
  readonly sampler: GPUSampler;
  readonly key: string;
  readonly sampledTime: number;
  readonly historyKey: string;
  readonly revision: number;
  readonly viewDivisor: 2 | 4;
  readonly viewPhaseStride: 1 | 2 | 4;
  readonly irradiance: GPUTextureView;
  readonly windAdvectXZ: readonly [number, number];
}

export function cloudLayoutEntries(
  first: number,
  stage: GPUShaderStageFlags,
  solarOnly = false
): GPUBindGroupLayoutEntry[] {
  if (solarOnly) {
    return [
      { binding: first, visibility: stage, buffer: { type: "uniform" } },
      {
        binding: first + 1,
        visibility: stage,
        texture: { sampleType: "float", viewDimension: "2d-array" },
      },
    ];
  }
  return [
    { binding: first, visibility: stage, buffer: { type: "uniform" } },
    { binding: first + 1, visibility: stage, texture: { sampleType: "float", viewDimension: "2d" } },
    { binding: first + 2, visibility: stage, texture: { sampleType: "float", viewDimension: "3d" } },
    { binding: first + 3, visibility: stage, texture: { sampleType: "float", viewDimension: "3d" } },
    { binding: first + 4, visibility: stage, texture: { sampleType: "float", viewDimension: "2d" } },
    { binding: first + 5, visibility: stage, sampler: { type: "filtering" } },
    { binding: first + 6, visibility: stage, texture: { sampleType: "float", viewDimension: "2d" } },
    {
      binding: first + 7,
      visibility: stage,
      texture: { sampleType: "float", viewDimension: "2d-array" },
    },
    {
      binding: first + 8,
      visibility: stage,
      texture: { sampleType: "float", viewDimension: "3d" },
    },
  ];
}

export function cloudEntries(
  selection: CloudSelection,
  first: number,
  solarOnly = false
): GPUBindGroupEntry[] {
  if (solarOnly) {
    return [
      { binding: first, resource: { buffer: selection.parameters } },
      { binding: first + 1, resource: selection.bsm },
    ];
  }
  return [
    { binding: first, resource: { buffer: selection.parameters } },
    { binding: first + 1, resource: selection.weather },
    { binding: first + 2, resource: selection.shape },
    { binding: first + 3, resource: selection.detail },
    { binding: first + 4, resource: selection.curl },
    { binding: first + 5, resource: selection.sampler },
    { binding: first + 6, resource: selection.irradiance },
    { binding: first + 7, resource: selection.bsm },
    { binding: first + 8, resource: selection.lightGrid },
  ];
}

interface CloudNoiseSet {
  readonly baseShape: GPUTexture;
  readonly detailErosion: GPUTexture;
  readonly curlNoise: GPUTexture;
  readonly defaultWeatherMap: GPUTexture;
  readonly baseShapeView: GPUTextureView;
  readonly detailErosionView: GPUTextureView;
  readonly curlNoiseView: GPUTextureView;
  readonly defaultWeatherView: GPUTextureView;
  readonly bytes: number;
}

interface BsmSet {
  key: string;
  staticKey: string;
  selection: CloudSelection;
  parameters: GPUBuffer;
  bsmTexture: GPUTexture;
  lightGridTexture: GPUTexture;
  authoredWeatherTex: GPUTexture | null;
  holds: number;
  reusable: boolean;
}

const BSM_RES = 256;
const BSM_CASCADES = 3;
const BSM_EXTENTS: readonly [number, number, number] = [2048, 14000, 65000];
const LIGHT_GRID_W = 64;
const LIGHT_GRID_H = 64;
const LIGHT_GRID_D = 16;
const LIGHT_GRID_HALF_EXTENT_M = 16000;

// WickedEngine volumetricCloud_shadow_renderCS.hlsl port upgraded to USGRF Pillar 1 3-Cascade [2048, 14000, 65000] m:
// Angle-adaptive 18-28 step Beer Shadow Map outputting (frontDepthKm, meanExtinction, maxOpticalDepth, coverage).
const CLOUD_BSM_COMPUTE_WGSL = /* wgsl */ `
${CLOUD_TYPES_WGSL}
struct BsmDispatchInfo {
  // x: base_cascade (0..2), y: cascade_count (1..3), z..w: reserved
  info: vec4u,
};
@group(0) @binding(0) var<uniform> cloud_parameters: CloudParameters;
@group(0) @binding(1) var cloud_weather: texture_2d<f32>;
@group(0) @binding(2) var cloud_shape: texture_3d<f32>;
@group(0) @binding(3) var cloud_detail: texture_3d<f32>;
@group(0) @binding(4) var cloud_curl: texture_2d<f32>;
@group(0) @binding(5) var cloud_sampler: sampler;
@group(0) @binding(6) var output_bsm: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(7) var<uniform> bsm_dispatch: BsmDispatchInfo;
${CLOUD_DENSITY_WGSL}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(output_bsm);
  if (any(id.xy >= dims) || id.z >= bsm_dispatch.info.y) {
    return;
  }
  let cascade = bsm_dispatch.info.x + id.z;
  if (cascade >= 3u) {
    return;
  }

  let p = cloud_parameters;
  if (p.control.x <= 0.0 || p.control.y <= 1e-4) {
    textureStore(output_bsm, vec2i(id.xy), i32(cascade), vec4f(0.0));
    return;
  }

  let anchor = select(
    select(p.cascade0_anchor.xyz, p.cascade1_anchor.xyz, cascade == 1u),
    p.cascade2_anchor.xyz,
    cascade >= 2u
  );
  let extent = select(
    select(p.light_x.w, p.light_y.w, cascade == 1u),
    max(p.cascade2_anchor.w, 1.0),
    cascade >= 2u
  );
  let uv = (vec2f(id.xy) + 0.5) / vec2f(dims) * 2.0 - 1.0;
  let world_m = anchor + (p.light_x.xyz * uv.x + p.light_y.xyz * uv.y) * extent;
  let sun_dir = normalize(p.sun_scattering.xyz);

  // Project point along sun ray to cloud-top sphere and march downward along -sun_dir.
  let planet_pt = world_m + vec3f(0.0, CLOUD_PLANET_RADIUS_M, 0.0);
  let r_top = CLOUD_PLANET_RADIUS_M + p.shell_and_cirrus.y;
  let r_base = CLOUD_PLANET_RADIUS_M + p.shell_and_cirrus.x;
  let to_top = cloud_sphere(planet_pt, sun_dir, r_top).y;
  let origin = planet_pt + sun_dir * max(0.0, to_top);
  let march_dir = -sun_dir;
  let hit_base = cloud_sphere(origin, march_dir, r_base).x;
  let span = clamp(hit_base, 0.0, 26000.0);
  if (span <= 1.0) {
    textureStore(output_bsm, vec2i(id.xy), i32(cascade), vec4f(0.0));
    return;
  }

  // WickedEngine volumetricCloud_shadow_renderCS.hlsl: angle-adaptive sample count (28 grazing -> 18 zenith)
  let ndotl = clamp(sun_dir.y, 0.0, 1.0);
  let sample_count = u32(round(mix(28.0, 18.0, ndotl)));
  let ds = span / f32(sample_count);
  let shape_mip = select(select(0.0, 0.5, cascade == 1u), 1.5, cascade >= 2u);

  var front_depth_m = span;
  var hit = false;
  var ext_accum = 0.0;
  var ext_hit_count = 0.0;
  var max_optical_depth = 0.0;
  var cov_max = 0.0;

  for (var i = 0u; i < sample_count; i++) {
    let t = (f32(i) + 0.5) * ds;
    let s = cloud_sample_density(origin + march_dir * t, shape_mip, 4.0, false);
    if (s.density > 1e-5) {
      if (!hit) {
        front_depth_m = t;
        hit = true;
      }
      ext_accum += s.density;
      ext_hit_count += 1.0;
      max_optical_depth += s.density * ds;
      cov_max = max(cov_max, s.coverage);
    }
  }

  let front_depth_km = select(span * 0.001, front_depth_m * 0.001, hit);
  let mean_extinction = select(0.0, ext_accum / max(ext_hit_count, 1.0), hit);
  textureStore(
    output_bsm,
    vec2i(id.xy),
    i32(cascade),
    vec4f(front_depth_km, mean_extinction, min(max_optical_depth, 64.0), cov_max)
  );
}
`;

function mip3dBytes(w: number, h: number, d: number, bpp: number): number {
  let total = 0;
  let cw = w;
  let ch = h;
  let cd = d;
  while (true) {
    total += cw * ch * cd * bpp;
    if (cw === 1 && ch === 1 && cd === 1) {
      break;
    }
    cw = Math.max(1, cw >> 1);
    ch = Math.max(1, ch >> 1);
    cd = Math.max(1, cd >> 1);
  }
  return total;
}

export class CloudResources {
  readonly sampler: GPUSampler;
  private readonly dummyParametersBuffer: GPUBuffer;
  private readonly dummyBsmTexture: GPUTexture;
  private readonly dummyBsmView: GPUTextureView;

  private noiseSet: CloudNoiseSet | null = null;
  private noiseBaking: Promise<void> | null = null;
  private noiseBaked = false;
  private lastBakeMs = 0;

  private bakeBasePipe: PreparedComputePipeline | null = null;
  private bakeDetailPipe: PreparedComputePipeline | null = null;
  private bakeCurlPipe: PreparedComputePipeline | null = null;
  private bakeWeatherPipe: PreparedComputePipeline | null = null;
  private mip3dPipe: PreparedComputePipeline | null = null;
  private bsmPipe: PreparedComputePipeline | null = null;
  private bsmBindGroupLayout: GPUBindGroupLayout | null = null;
  private lightGridPipe: PreparedComputePipeline | null = null;
  private lightGridBindGroupLayout: GPUBindGroupLayout | null = null;
  private bsmAlternateParity = 0;

  private active: BsmSet[] = [];
  private pending: BsmSet[] = [];
  private readonly retired = new Set<BsmSet>();
  private readonly pool: BsmSet[] = [];
  private readonly bySelection = new WeakMap<CloudSelection, BsmSet>();
  private readonly lastUse = new WeakMap<BsmSet, Promise<unknown>>();
  private destroyed = false;
  private readonly handles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    if (
      device.limits.maxTextureDimension3D < 128 ||
      device.limits.maxTextureDimension2D < 512 ||
      device.limits.maxTextureArrayLayers < BSM_CASCADES
    ) {
      throw new RangeError("Cloud 3D noise and 2-cascade BSM exceed negotiated device limits");
    }
    this.sampler = device.createSampler({
      label: "Cloud/3D+2D linear repeat",
      minFilter: "linear",
      magFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "repeat",
      addressModeV: "repeat",
      addressModeW: "repeat",
    });
    // Tiny 0-cost placeholder bindings so FogView can bind clouds unconditionally without extra PSO permutations.
    this.dummyParametersBuffer = device.createBuffer({
      label: "Cloud/dummy parameters",
      size: CLOUD_PARAMETERS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.track(this.dummyParametersBuffer, "buffer", CLOUD_PARAMETERS_BYTES, "PhysicalEnvironment/cloud-dummy");
    this.dummyBsmTexture = device.createTexture({
      label: "Cloud/dummy BSM 1x1x3",
      size: [1, 1, BSM_CASCADES],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.track(
      this.dummyBsmTexture,
      "texture",
      estimateTextureBytes({ format: "rgba16float", width: 1, height: 1, depthOrArrayLayers: BSM_CASCADES }),
      "PhysicalEnvironment/cloud-dummy"
    );
    this.dummyBsmView = this.dummyBsmTexture.createView({ dimension: "2d-array" });
  }

  private track(
    resource: GPUBuffer | GPUTexture,
    kind: "buffer" | "texture",
    bytes: number,
    owner = "Cloud/Resources"
  ): void {
    if (this.accounting !== undefined) {
      this.handles.set(
        resource,
        this.accounting.created({ owner, category: "resident", kind, bytes, label: resource.label }, resource)
      );
    }
  }

  private markRetiring(resource: GPUBuffer | GPUTexture | null | undefined): void {
    if (!resource) return;
    const h = this.handles.get(resource);
    if (h !== undefined) {
      this.accounting?.setState(h, "retiring");
    }
  }

  private untrackAndDestroy(resource: GPUBuffer | GPUTexture | null | undefined): void {
    if (!resource) return;
    const h = this.handles.get(resource);
    if (h !== undefined) {
      this.handles.delete(resource);
      this.accounting?.destroyed(h);
    }
    resource.destroy();
  }

  get dummyParameters(): GPUBuffer {
    return this.dummyParametersBuffer;
  }

  get dummyBsm(): GPUTextureView {
    return this.dummyBsmView;
  }

  get bakeDurationMs(): number {
    return this.lastBakeMs;
  }

  get evidence() {
    const all = new Set([...this.active, ...this.pending, ...this.retired, ...this.pool]);
    let bsmBytes = 0;
    for (const s of all) {
      bsmBytes += s.bsmTexture.width * s.bsmTexture.height * s.bsmTexture.depthOrArrayLayers * 8;
      bsmBytes += s.lightGridTexture.width * s.lightGridTexture.height * s.lightGridTexture.depthOrArrayLayers * 8;
      bsmBytes += s.parameters.size;
      if (s.authoredWeatherTex) {
        bsmBytes += s.authoredWeatherTex.width * s.authoredWeatherTex.height * 4;
      }
    }
    const noiseBytes = this.noiseSet?.bytes ?? 0;
    return {
      active: this.active.length,
      pending: this.pending.length,
      retiring: this.retired.size,
      pooled: this.pool.length,
      held: [...all].filter((s) => s.holds > 0).length,
      noiseBaked: this.noiseBaked,
      bakeMs: this.lastBakeMs,
      noiseBytes,
      bsmBytes,
      bytes: noiseBytes + bsmBytes,
    };
  }

  private ensurePipelines(): void {
    if (this.bsmPipe !== null) {
      return;
    }
    this.bakeBasePipe = new PreparedComputePipeline(this.device, {
      label: "Cloud/BakeBaseShape128",
      layout: "auto",
      compute: {
        module: this.device.createShaderModule({ code: CLOUD_BAKE_BASE_SHAPE_WGSL }),
        entryPoint: "main",
      },
    });
    this.bakeDetailPipe = new PreparedComputePipeline(this.device, {
      label: "Cloud/BakeDetail32",
      layout: "auto",
      compute: {
        module: this.device.createShaderModule({ code: CLOUD_BAKE_DETAIL_EROSION_WGSL }),
        entryPoint: "main",
      },
    });
    this.bakeCurlPipe = new PreparedComputePipeline(this.device, {
      label: "Cloud/BakeCurl128",
      layout: "auto",
      compute: {
        module: this.device.createShaderModule({ code: CLOUD_BAKE_CURL_WGSL }),
        entryPoint: "main",
      },
    });
    this.bakeWeatherPipe = new PreparedComputePipeline(this.device, {
      label: "Cloud/BakeWeatherMap512",
      layout: "auto",
      compute: {
        module: this.device.createShaderModule({ code: CLOUD_BAKE_WEATHER_MAP_WGSL }),
        entryPoint: "main",
      },
    });
    this.mip3dPipe = new PreparedComputePipeline(this.device, {
      label: "Cloud/Mip3D",
      layout: "auto",
      compute: {
        module: this.device.createShaderModule({ code: CLOUD_MIP_3D_WGSL }),
        entryPoint: "main",
      },
    });
    this.bsmBindGroupLayout = this.device.createBindGroupLayout({
      label: "Cloud/BSM2Cascade Layout",
      entries: [
        { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 2, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 3, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 4, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 5, visibility: STAGE_COMPUTE, sampler: { type: "filtering" } },
        {
          binding: 6,
          visibility: STAGE_COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "2d-array" },
        },
        { binding: 7, visibility: STAGE_COMPUTE, buffer: { type: "uniform" } },
      ],
    });
    this.bsmPipe = new PreparedComputePipeline(this.device, {
      label: "Cloud/BSM3Cascade",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.bsmBindGroupLayout] }),
      compute: {
        module: this.device.createShaderModule({ code: CLOUD_BSM_COMPUTE_WGSL }),
        entryPoint: "main",
      },
    });
    this.lightGridBindGroupLayout = this.device.createBindGroupLayout({
      label: "Cloud/LightGrid64x64x16 Layout",
      entries: [
        { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 2, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 3, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "3d" } },
        { binding: 4, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 5, visibility: STAGE_COMPUTE, sampler: { type: "filtering" } },
        { binding: 6, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 7, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "2d-array" } },
        { binding: 8, visibility: STAGE_COMPUTE, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 9, visibility: STAGE_COMPUTE, sampler: { type: "filtering" } },
        {
          binding: 10,
          visibility: STAGE_COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float", viewDimension: "3d" },
        },
      ],
    });
    this.lightGridPipe = new PreparedComputePipeline(this.device, {
      label: "Cloud/LightGrid64x64x16",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.lightGridBindGroupLayout] }),
      compute: {
        module: this.device.createShaderModule({ code: CLOUD_LIGHT_GRID_COMPUTE_WGSL }),
        entryPoint: "main",
      },
    });
  }

  async prepare(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.ensurePipelines();
    await Promise.all([
      this.bakeBasePipe!.prepare(),
      this.bakeDetailPipe!.prepare(),
      this.bakeCurlPipe!.prepare(),
      this.bakeWeatherPipe!.prepare(),
      this.mip3dPipe!.prepare(),
      this.bsmPipe!.prepare(),
      this.lightGridPipe!.prepare(),
    ]);
    this.ensureNoiseTexturesAllocated();
  }

  private ensureNoiseTexturesAllocated(): void {
    if (this.destroyed || this.noiseSet !== null) {
      return;
    }
    const baseMips = 8; // 128 -> 1
    const detailMips = 7; // 64 -> 1
    const texUsage3d = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;
    const texUsage2d = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;

    const baseShape = this.device.createTexture({
      label: "Cloud/BaseShape 128^3 RGBA8",
      size: [128, 128, 128],
      mipLevelCount: baseMips,
      dimension: "3d",
      format: "rgba8unorm",
      usage: texUsage3d,
    });
    this.track(
      baseShape,
      "texture",
      estimateTextureBytes({ format: "rgba8unorm", width: 128, height: 128, depthOrArrayLayers: 128, mipLevelCount: baseMips, dimension: "3d" })
    );
    const detailErosion = this.device.createTexture({
      label: "Cloud/DetailErosion 64^3 RGBA8",
      size: [64, 64, 64],
      mipLevelCount: detailMips,
      dimension: "3d",
      format: "rgba8unorm",
      usage: texUsage3d,
    });
    this.track(
      detailErosion,
      "texture",
      estimateTextureBytes({ format: "rgba8unorm", width: 64, height: 64, depthOrArrayLayers: 64, mipLevelCount: detailMips, dimension: "3d" })
    );
    const curlNoise = this.device.createTexture({
      label: "Cloud/CurlNoise 128^2 RGBA8",
      size: [128, 128, 1],
      dimension: "2d",
      format: "rgba8unorm",
      usage: texUsage2d,
    });
    this.track(curlNoise, "texture", estimateTextureBytes({ format: "rgba8unorm", width: 128, height: 128 }));
    const defaultWeatherMap = this.device.createTexture({
      label: "Cloud/WeatherMap 512^2 RGBA8",
      size: [512, 512, 1],
      dimension: "2d",
      format: "rgba8unorm",
      usage: texUsage2d,
    });
    this.track(defaultWeatherMap, "texture", estimateTextureBytes({ format: "rgba8unorm", width: 512, height: 512 }));

    const bytes =
      mip3dBytes(128, 128, 128, 4) +
      mip3dBytes(64, 64, 64, 4) +
      128 * 128 * 4 +
      512 * 512 * 4;

    this.noiseSet = {
      baseShape,
      detailErosion,
      curlNoise,
      defaultWeatherMap,
      baseShapeView: baseShape.createView({ dimension: "3d" }),
      detailErosionView: detailErosion.createView({ dimension: "3d" }),
      curlNoiseView: curlNoise.createView({ dimension: "2d" }),
      defaultWeatherView: defaultWeatherMap.createView({ dimension: "2d" }),
      bytes,
    };
    this.noiseBaked = false;
  }

  /** Encodes the one-time 3D/2D cloud noise bake directly onto the FrameGraph single-submit command encoder. */
  private encodeNoiseBakeOnCommand(encoder: GPUCommandEncoder): void {
    if (this.destroyed || this.noiseBaked || this.noiseSet === null) {
      return;
    }
    const t0 = performance.now();
    const baseMips = 8;
    const detailMips = 7;
    const { baseShape, detailErosion, curlNoise, defaultWeatherMap } = this.noiseSet;

    const encode3dMipChain = (tex: GPUTexture, size: number, mips: number) => {
      const pipe = this.mip3dPipe!.requirePrepared();
      let dim = size;
      for (let mip = 1; mip < mips; mip++) {
        dim = Math.max(1, dim >> 1);
        const pass = encoder.beginComputePass({ label: `Cloud/Mip3D ${size} m${mip}` });
        pass.setPipeline(pipe);
        pass.setBindGroup(
          0,
          this.device.createBindGroup({
            layout: pipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: tex.createView({ dimension: "3d", baseMipLevel: mip - 1, mipLevelCount: 1 }) },
              { binding: 1, resource: tex.createView({ dimension: "3d", baseMipLevel: mip, mipLevelCount: 1 }) },
            ],
          })
        );
        pass.dispatchWorkgroups(Math.ceil(dim / 4), Math.ceil(dim / 4), Math.ceil(dim / 4));
        pass.end();
      }
    };

    {
      const pipe = this.bakeBasePipe!.requirePrepared();
      const pass = encoder.beginComputePass({ label: "Cloud/BakeBaseShape" });
      pass.setPipeline(pipe);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: baseShape.createView({ dimension: "3d", baseMipLevel: 0, mipLevelCount: 1 }) }],
        })
      );
      pass.dispatchWorkgroups(128 / 4, 128 / 4, 128 / 4);
      pass.end();
      encode3dMipChain(baseShape, 128, baseMips);
    }

    {
      const pipe = this.bakeDetailPipe!.requirePrepared();
      const pass = encoder.beginComputePass({ label: "Cloud/BakeDetailErosion" });
      pass.setPipeline(pipe);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: detailErosion.createView({ dimension: "3d", baseMipLevel: 0, mipLevelCount: 1 }) }],
        })
      );
      pass.dispatchWorkgroups(64 / 4, 64 / 4, 64 / 4);
      pass.end();
      encode3dMipChain(detailErosion, 64, detailMips);
    }

    {
      const pipe = this.bakeCurlPipe!.requirePrepared();
      const pass = encoder.beginComputePass({ label: "Cloud/BakeCurl" });
      pass.setPipeline(pipe);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: curlNoise.createView({ dimension: "2d" }) }],
        })
      );
      pass.dispatchWorkgroups(128 / 8, 128 / 8, 1);
      pass.end();
    }

    {
      const pipe = this.bakeWeatherPipe!.requirePrepared();
      const pass = encoder.beginComputePass({ label: "Cloud/BakeWeatherMap" });
      pass.setPipeline(pipe);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: defaultWeatherMap.createView({ dimension: "2d" }) }],
        })
      );
      pass.dispatchWorkgroups(512 / 8, 512 / 8, 1);
      pass.end();
    }

    this.lastBakeMs = Number((performance.now() - t0).toFixed(2));
    this.noiseBaked = true;
  }

  select(
    command: GPUCommandContext,
    snapshot: Omit<PhysicalEnvironmentSnapshot, "generation">,
    anchor: readonly [number, number, number],
    time = snapshot.timeSeconds,
    irradiance?: GPUTextureView,
    windField?: GlobalWindField,
    transmittance?: GPUTextureView,
    lutSampler?: GPUSampler
  ): CloudSelection | null {
    const weather = snapshot.weather;
    if (!weather || !weather.enabled) {
      return null;
    }
    if (this.destroyed || !this.noiseSet) {
      throw new Error("Cloud selection requires prepared live CloudResources");
    }
    if (!this.noiseBaked) {
      this.encodeNoiseBakeOnCommand(command.gpu_encoder);
    }
    if (!irradiance) {
      throw new Error("Cloud selection requires atmosphere SkyIrradiance LUT view");
    }

    const meters: [number, number, number] = [
      anchor[0] * snapshot.worldToUnit * 1000,
      anchor[1] * snapshot.worldToUnit * 1000,
      anchor[2] * snapshot.worldToUnit * 1000,
    ];
    const z = snapshot.sunDirectionWorld;
    const up = Math.abs(z[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0];
    const x = [
      up[1]! * z[2] - up[2]! * z[1],
      up[2]! * z[0] - up[0]! * z[2],
      up[0]! * z[1] - up[1]! * z[0],
    ];
    const xLen = Math.hypot(x[0]!, x[1]!, x[2]!) || 1;
    const lightX: [number, number, number] = [x[0]! / xLen, x[1]! / xLen, x[2]! / xLen];
    const lightY: [number, number, number] = [
      z[1] * lightX[2] - z[2] * lightX[1],
      z[2] * lightX[0] - z[0] * lightX[2],
      z[0] * lightX[1] - z[1] * lightX[0],
    ];

    const snapAnchor = (extent: number): [number, number, number] => {
      const texel = (extent * 2) / BSM_RES;
      const sx = Math.round((meters[0] * lightX[0] + meters[1] * lightX[1] + meters[2] * lightX[2]) / texel) * texel;
      const sy = Math.round((meters[0] * lightY[0] + meters[1] * lightY[1] + meters[2] * lightY[2]) / texel) * texel;
      return [
        lightX[0] * sx + lightY[0] * sy,
        lightX[1] * sx + lightY[1] * sy,
        lightX[2] * sx + lightY[2] * sy,
      ];
    };
    const c0Anchor = snapAnchor(BSM_EXTENTS[0]);
    const c1Anchor = snapAnchor(BSM_EXTENTS[1]);
    const c2Anchor = snapAnchor(BSM_EXTENTS[2]);
    const lgVoxel = (LIGHT_GRID_HALF_EXTENT_M * 2) / LIGHT_GRID_W;
    const lgOrigin: [number, number, number] = [
      Math.round(meters[0] / lgVoxel) * lgVoxel,
      0,
      Math.round(meters[2] / lgVoxel) * lgVoxel,
    ];

    // Consume W2 GlobalWindField integrated advection directly (smooth, zero teleporting on wind changes!).
    const windAdvectXZ: readonly [number, number] = windField
      ? windField.stagedAdvectOffsetMeters
      : [weather.wind[0] * time, weather.wind[1] * time];
    const windDir: readonly [number, number] = snapshot.wind
      ? snapshot.wind.direction
      : (() => {
          const l = Math.hypot(weather.wind[0], weather.wind[1]);
          return l > 1e-4 ? [weather.wind[0] / l, weather.wind[1] / l] : [1, 0];
        })();

    // Fine 4 m wind advection quantization prevents visible 20 m shadow step jumps while
    // keeping steady windless frames at zero redundant BSM dispatches.
    const qAdvX = Math.round(windAdvectXZ[0] / 4);
    const qAdvZ = Math.round(windAdvectXZ[1] / 4);
    const optical = resolveAtmosphereOpticalProfile(snapshot);
    const celestial = snapshot.celestial;
    const revertCloudsIbl = captureAmortizationOff("revert.m5-clouds-ibl");

    const staticKey = JSON.stringify([
      weather.revision,
      weather.coverage,
      weather.cloudType,
      weather.densityScale,
      weather.cloudBaseAltitude,
      weather.cloudThickness,
      c0Anchor,
      c1Anchor,
      c2Anchor,
      lgOrigin,
      snapshot.sunDirectionWorld,
      snapshot.sunIrradiance,
      snapshot.solarEnabled,
      celestial?.moonIntensity ?? 0,
      celestial?.moonDirectionWorld ?? [0, -1, 0],
      optical.groundAlbedo,
      snapshot.skyLuminanceScale,
      snapshot.worldToUnit,
      weather.lightningIntensity ?? 0,
      weather.lightningPosition ?? null,
      weather.lightningRadius ?? 0,
      weather.lightningBoltIntensity ?? 0,
      weather.lightningBoltTop ?? null,
      weather.lightningBoltGround ?? null,
      revertCloudsIbl,
    ]);
    const key = `${staticKey}|${qAdvX},${qAdvZ}`;

    const existing = [...this.pending, ...this.active].find((s) => s.key === key);
    if (existing) {
      recordNativeFact(command.gpu_encoder, "weather.solarUpdated", 0);
      if (!this.pending.includes(existing)) {
        this.pending.push(existing);
      }
      return existing.selection;
    }

    if (this.pending.length >= 8) {
      throw new RangeError("Cloud batch exceeds bounded active scopes");
    }

    // Check if an active set has identical static parameters (only wind drifted) -> alternate cascade update!
    const prevSameStatic = !weather.field
      ? this.active.find((s) => s.staticKey === staticKey && s.authoredWeatherTex === null)
      : undefined;

    const data = packCloudParameters(
      weather,
      time,
      snapshot.worldToUnit,
      snapshot.sunDirectionWorld,
      snapshot.solarEnabled ? snapshot.sunIrradiance : [0, 0, 0],
      meters,
      {
        windAdvectXZ,
        windDir,
        moonDirection: celestial?.moonDirectionWorld,
        moonIntensity: celestial?.moonIntensity ?? 0,
        groundAlbedo: optical.groundAlbedo,
        skyLuminanceScale: snapshot.skyLuminanceScale,
        lightX,
        lightY,
        lightZ: [z[0], z[1], z[2]],
        cascade0Anchor: c0Anchor,
        cascade1Anchor: c1Anchor,
        cascade2Anchor: c2Anchor,
        cascade0Extent: BSM_EXTENTS[0],
        cascade1Extent: BSM_EXTENTS[1],
        cascade2Extent: BSM_EXTENTS[2],
        lightGridOrigin: lgOrigin,
        lightGridHalfExtent: LIGHT_GRID_HALF_EXTENT_M,
      }
    );

    const pooledIdx = !weather.field ? this.pool.findIndex((s) => s.authoredWeatherTex === null) : -1;
    const reused = pooledIdx >= 0 ? this.pool.splice(pooledIdx, 1)[0]! : null;

    let parameters: GPUBuffer;
    let bsmTexture: GPUTexture;
    let lightGridTexture: GPUTexture;
    let authoredWeatherTex: GPUTexture | null = null;
    if (reused) {
      parameters = reused.parameters;
      bsmTexture = reused.bsmTexture;
      lightGridTexture = reused.lightGridTexture;
    } else {
      parameters = this.device.createBuffer({
        label: "Cloud/Parameters320B",
        size: CLOUD_PARAMETERS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      this.track(parameters, "buffer", CLOUD_PARAMETERS_BYTES);
      bsmTexture = this.device.createTexture({
        label: "Cloud/BSM 3x256^2 RGBA16F",
        size: [BSM_RES, BSM_RES, BSM_CASCADES],
        format: "rgba16float",
        usage:
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.COPY_DST,
      });
      this.track(
        bsmTexture,
        "texture",
        estimateTextureBytes({ format: "rgba16float", width: BSM_RES, height: BSM_RES, depthOrArrayLayers: BSM_CASCADES })
      );
      lightGridTexture = this.device.createTexture({
        label: "Cloud/LightGrid 64x64x16 RGBA16F",
        size: [LIGHT_GRID_W, LIGHT_GRID_H, LIGHT_GRID_D],
        dimension: "3d",
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      this.track(
        lightGridTexture,
        "texture",
        estimateTextureBytes({
          format: "rgba16float",
          width: LIGHT_GRID_W,
          height: LIGHT_GRID_H,
          depthOrArrayLayers: LIGHT_GRID_D,
          dimension: "3d",
        })
      );
    }
    if (revertCloudsIbl) {
      data[11] = Math.min(0.48, (data[11] ?? 0.02) * 2.2 + 0.08);
      data[47] = Math.min(1.0, Math.max(0.25, (data[47] ?? 0.35) * 1.25 + 0.08));
    }
    command.writeBuffer(parameters, 0, data.buffer, 0, data.byteLength);

    let weatherView = this.noiseSet.defaultWeatherView;
    if (weather.field) {
      authoredWeatherTex = this.device.createTexture({
        label: "Cloud/AuthoredWeatherMap",
        size: [weather.field.width, weather.field.height, 1],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.track(
        authoredWeatherTex,
        "texture",
        estimateTextureBytes({ format: "rgba8unorm", width: weather.field.width, height: weather.field.height })
      );
      this.device.queue.writeTexture(
        { texture: authoredWeatherTex },
        weather.field.rgba,
        { bytesPerRow: weather.field.width * 4, rowsPerImage: weather.field.height },
        [weather.field.width, weather.field.height, 1]
      );
      weatherView = authoredWeatherTex.createView({ dimension: "2d" });
    }

    const spec = resolveCloudGridSpec(weather);
    const bsmView = bsmTexture.createView({ dimension: "2d-array" });
    const lightGridView = lightGridTexture.createView({ dimension: "3d" });
    // Only invalidate temporal history on structural grid/projection switches (quality/divisor/stride/field),
    // NEVER on smooth sun motion, time-of-day cycling, or slider edits (eliminates strobe jitter!).
    const lightningHistoryBucket = Math.round(
      Math.max(weather.lightningIntensity ?? 0, weather.lightningBoltIntensity ?? 0) * 16
    );
    const historyKey = JSON.stringify([
      weather.quality,
      spec.viewDivisor,
      spec.viewPhaseStride,
      snapshot.worldToUnit,
      weather.field !== null,
      lightningHistoryBucket,
    ]);

    const selection: CloudSelection = {
      parameters,
      sunlight: snapshot.solarEnabled ? [...snapshot.sunIrradiance] : [0, 0, 0],
      bsm: bsmView,
      bsmTexture,
      lightGrid: lightGridView,
      lightGridTexture,
      shadow: bsmView,
      weather: weatherView,
      shape: this.noiseSet.baseShapeView,
      detail: this.noiseSet.detailErosionView,
      curl: this.noiseSet.curlNoiseView,
      sampler: this.sampler,
      key,
      sampledTime: time,
      historyKey,
      revision: weather.revision,
      viewDivisor: spec.viewDivisor,
      viewPhaseStride: spec.viewPhaseStride,
      irradiance,
      windAdvectXZ,
    };

    const set: BsmSet = {
      key,
      staticKey,
      selection,
      parameters,
      bsmTexture,
      lightGridTexture,
      authoredWeatherTex,
      holds: 0,
      reusable: authoredWeatherTex === null,
    };
    this.bySelection.set(selection, set);
    this.pending.push(set);

    // Round-robin single-cascade refresh on wind-only drift; full 3-cascade update on sun/weather/lightning/cut changes.
    let baseCascade = 0;
    let cascadeCount = BSM_CASCADES;
    if (prevSameStatic && prevSameStatic.bsmTexture !== bsmTexture) {
      baseCascade = this.bsmAlternateParity % BSM_CASCADES;
      this.bsmAlternateParity = (this.bsmAlternateParity + 1) % BSM_CASCADES;
      cascadeCount = 1;
      for (let layer = 0; layer < BSM_CASCADES; layer++) {
        if (layer !== baseCascade) {
          command.gpu_encoder.copyTextureToTexture(
            { texture: prevSameStatic.bsmTexture, origin: [0, 0, layer] },
            { texture: bsmTexture, origin: [0, 0, layer] },
            [BSM_RES, BSM_RES, 1]
          );
        }
      }
    }

    const dispatchInfo = command.allocateTransientBufferAndLoad(
      new Uint32Array([baseCascade, cascadeCount, 0, 0]).buffer,
      GPUBufferUsage.UNIFORM
    );

    const bsmPipe = this.bsmPipe!.requirePrepared();
    const pass = beginNativeComputePass(command, 288, { label: "Cloud/BSM 3-Cascade" });
    pass.setPipeline(bsmPipe);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: this.bsmBindGroupLayout!,
        entries: [
          { binding: 0, resource: { buffer: parameters } },
          { binding: 1, resource: weatherView },
          { binding: 2, resource: this.noiseSet.baseShapeView },
          { binding: 3, resource: this.noiseSet.detailErosionView },
          { binding: 4, resource: this.noiseSet.curlNoiseView },
          { binding: 5, resource: this.sampler },
          { binding: 6, resource: bsmView },
          { binding: 7, resource: { buffer: dispatchInfo } },
        ],
      })
    );
    pass.dispatchWorkgroups(BSM_RES / 8, BSM_RES / 8, cascadeCount);
    pass.end();

    // USGRF Pillar 1: 64x64x16 view-independent Cloud Light Grid (0.50 MiB, ambient + ground + W6 lightning + tau_sun).
    const lgPipe = this.lightGridPipe!.requirePrepared();
    const lgPass = beginNativeComputePass(command, 288, { label: "Cloud/LightGrid 64x64x16" });
    lgPass.setPipeline(lgPipe);
    lgPass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: this.lightGridBindGroupLayout!,
        entries: [
          { binding: 0, resource: { buffer: parameters } },
          { binding: 1, resource: weatherView },
          { binding: 2, resource: this.noiseSet.baseShapeView },
          { binding: 3, resource: this.noiseSet.detailErosionView },
          { binding: 4, resource: this.noiseSet.curlNoiseView },
          { binding: 5, resource: this.sampler },
          { binding: 6, resource: irradiance },
          { binding: 7, resource: bsmView },
          { binding: 8, resource: transmittance ?? irradiance },
          { binding: 9, resource: lutSampler ?? this.sampler },
          { binding: 10, resource: lightGridView },
        ],
      })
    );
    lgPass.dispatchWorkgroups(LIGHT_GRID_W / 8, LIGHT_GRID_H / 8, LIGHT_GRID_D / 2);
    lgPass.end();
    recordNativeFact(command.gpu_encoder, "weather.solarUpdated", 1);

    return selection;
  }

  retain(selection: CloudSelection): void {
    const set = this.bySelection.get(selection);
    if (!set || this.destroyed) {
      throw new Error("Cannot retain unknown cloud selection");
    }
    set.holds++;
  }

  releaseSelection(selection: CloudSelection, done: Promise<unknown> = Promise.resolve()): void {
    const set = this.bySelection.get(selection);
    if (!set || set.holds === 0) {
      return;
    }
    set.holds--;
    this.lastUse.set(set, done);
    if (!this.active.includes(set) && !this.pending.includes(set)) {
      this.retire(set, done);
    }
  }

  commit(done: Promise<unknown> = Promise.resolve()): void {
    const next = this.pending;
    this.pending = [];
    for (const set of next) {
      this.lastUse.set(set, done);
    }
    for (const set of this.active) {
      if (!next.includes(set)) {
        this.retire(set, done);
      }
    }
    this.active = next;
  }

  abort(): void {
    const stale = this.pending;
    this.pending = [];
    for (const set of stale) {
      if (!this.active.includes(set)) {
        this.retire(set, Promise.resolve());
      }
    }
  }

  private retire(set: BsmSet, done: Promise<unknown>): void {
    if (set.holds > 0 || this.retired.has(set)) {
      return;
    }
    this.retired.add(set);
    const finish = () => {
      this.retired.delete(set);
      if (set.holds > 0) {
        return;
      }
      if (!this.destroyed && set.reusable && this.pool.length < 4) {
        this.pool.push(set);
      } else {
        this.disposeSet(set);
      }
    };
    const ready = Promise.all([done, this.lastUse.get(set) ?? Promise.resolve()]);
    void ready.then(finish, finish);
  }

  private disposeSet(set: BsmSet): void {
    this.untrackAndDestroy(set.parameters);
    this.untrackAndDestroy(set.bsmTexture);
    this.untrackAndDestroy(set.lightGridTexture);
    this.untrackAndDestroy(set.authoredWeatherTex);
  }

  /** Releases active BSM + noise set when clouds are turned off (Anchor A5 0-VRAM idle). */
  releaseIdle(done: Promise<unknown> = Promise.resolve()): void {
    const candidates = new Set([...this.active, ...this.pending, ...this.pool]);
    const held: BsmSet[] = [];
    const toDispose: BsmSet[] = [];
    for (const set of candidates) {
      if (set.holds > 0) {
        held.push(set);
      } else {
        toDispose.push(set);
      }
    }
    this.active = held;
    this.pending = [];
    this.pool.length = 0;

    for (const set of toDispose) {
      this.retired.add(set);
      this.markRetiring(set.parameters);
      this.markRetiring(set.bsmTexture);
      this.markRetiring(set.lightGridTexture);
      this.markRetiring(set.authoredWeatherTex);
      const wait = Promise.all([done, this.lastUse.get(set) ?? Promise.resolve()]);
      const cleanup = () => {
        this.retired.delete(set);
        if (set.holds === 0) {
          this.disposeSet(set);
        }
      };
      void wait.then(cleanup, cleanup);
    }

    if (held.length === 0 && this.noiseSet !== null) {
      const staleNoise = this.noiseSet;
      this.noiseSet = null;
      this.noiseBaked = false;
      this.noiseBaking = null;
      this.markRetiring(staleNoise.baseShape);
      this.markRetiring(staleNoise.detailErosion);
      this.markRetiring(staleNoise.curlNoise);
      this.markRetiring(staleNoise.defaultWeatherMap);
      const cleanupNoise = () => {
        this.untrackAndDestroy(staleNoise.baseShape);
        this.untrackAndDestroy(staleNoise.detailErosion);
        this.untrackAndDestroy(staleNoise.curlNoise);
        this.untrackAndDestroy(staleNoise.defaultWeatherMap);
      };
      void done.then(cleanupNoise, cleanupNoise);
    }
  }

  destroy(): void {
    this.destroyed = true;
    const all = new Set([...this.active, ...this.pending, ...this.retired, ...this.pool]);
    this.active = [];
    this.pending = [];
    this.retired.clear();
    this.pool.length = 0;
    for (const set of all) {
      this.disposeSet(set);
    }
    if (this.noiseSet) {
      this.untrackAndDestroy(this.noiseSet.baseShape);
      this.untrackAndDestroy(this.noiseSet.detailErosion);
      this.untrackAndDestroy(this.noiseSet.curlNoise);
      this.untrackAndDestroy(this.noiseSet.defaultWeatherMap);
      this.noiseSet = null;
      this.noiseBaked = false;
    }
    this.untrackAndDestroy(this.dummyParametersBuffer);
    this.untrackAndDestroy(this.dummyBsmTexture);
  }
}
