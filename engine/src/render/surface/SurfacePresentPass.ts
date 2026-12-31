import { captureTapArmed, recordCaptureTap } from "../../devtools/CaptureTaps.js";
import { beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GpuBindGroupResourceCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedRenderPipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import {
  BLUE_NOISE_TILE_SIZE,
  buildProceduralLensDirtRgba8,
  getBlueNoiseTileRgba8
} from "../post/BlueNoiseDither.js";
import {
  DEFAULT_BLOOM_SETTINGS,
  DEFAULT_FILM_FINISH_SETTINGS,
  DEFAULT_LOCAL_EXPOSURE_SETTINGS,
  type BloomSettings,
  type ColorGradingSettings,
  type FilmFinishSettings,
  type LocalExposureSettings,
  type ToneMappingMode
} from "../post/PostProcessSettings.js";
import {
  buildHdrDisplayLut,
  buildSdrDisplayLut,
  colorGradingFingerprint,
  colorGradingOptionsFromSettings,
  type SdrGradeOptions
} from "./DisplayColorGrading.js";

const PRESENT_UNIFORM_BYTES = 128;
const PRESENT_UNIFORM_STRIDE = 256;
const PRESENT_UNIFORM_SLOTS = 16;
const FLAG_BLOOM_SCATTER = 1 << 0;
const FLAG_LOCAL_EXPOSURE = 1 << 1;
const FLAG_HDR_OUTPUT = 1 << 2;
const FLAG_LENS_DIRT = 1 << 3;
const FLAG_BLOOM_THRESHOLDED = 1 << 4;

/** Maps user sharpness in [0, 1] continuously to RCAS strength in [0, 1] (zero at 0, 1 at 1). */
export function packPresentRcasStrength(sharpness: number): number {
  if (!Number.isFinite(sharpness) || sharpness < 0 || sharpness > 1) {
    throw new RangeError("Presentation RCAS sharpness must be within [0, 1]");
  }
  if (sharpness === 0) {
    return 0;
  }
  return (Math.pow(2, 2 * sharpness) - 1) / 3;
}

const PRESENT_COMMON_WGSL = /* wgsl */ `
override ENABLE_CA: bool = true;
override ENABLE_RCAS: bool = true;
override ENABLE_LOCAL_EXPOSURE: bool = true;
override ENABLE_VIGNETTE: bool = true;
override ENABLE_GRAIN: bool = true;
override ENABLE_LENS_DIRT: bool = true;

struct PresentUniforms {
  output_size: vec2u,
  frame_index: u32,
  flags: u32,
  rcas_strength: f32,
  bloom_weight: f32,
  bloom_scatter: f32,
  lens_dirt_intensity: f32,
  vignette_intensity: f32,
  vignette_smoothness: f32,
  vignette_roundness: f32,
  ca_intensity: f32,
  vignette_tint: vec3f,
  grain_intensity: f32,
  grain_response: f32,
  dither_scale: f32,
  le_highlight_contrast: f32,
  le_shadow_contrast: f32,
  le_detail_strength: f32,
  le_min_gain_ev: f32,
  le_max_gain_ev: f32,
  le_middle_grey_log2: f32,
  bloom_tint: vec3f,
  le_log_min: f32,
  le_log_inv_span: f32,
  pad0: f32,
  pad1: f32,
  pad2: f32,
}

@group(0) @binding(0) var surface_radiance: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: PresentUniforms;
@group(0) @binding(2) var<storage, read> adapted_exposure: array<f32>;
@group(0) @binding(3) var display_lut: texture_3d<f32>;
@group(0) @binding(4) var linear_sampler: sampler;
@group(0) @binding(5) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(6) var<uniform> display_exposure: f32;
@group(0) @binding(7) var bloom_glow: texture_2d<f32>;
@group(0) @binding(8) var lens_dirt: texture_2d<f32>;
@group(0) @binding(9) var blue_noise: texture_2d<f32>;
@group(0) @binding(10) var local_exposure_grid: texture_3d<f32>;

const REC2020_LUMA: vec3f = vec3f(0.2627002, 0.6779981, 0.0593017);

const DISPLAY_LUT_LOGC_BLACK: f32 = 0.064037658;
const DISPLAY_LUT_LOGC_INV_SPAN: f32 = 1.0 / (1.0 - DISPLAY_LUT_LOGC_BLACK);
const DISPLAY_LUT_LOG2_SCALE: f32 = (0.244161 / 3.321928094887362) * DISPLAY_LUT_LOGC_INV_SPAN;
const DISPLAY_LUT_LOG2_BIAS: f32 = (0.386036 - DISPLAY_LUT_LOGC_BLACK) * DISPLAY_LUT_LOGC_INV_SPAN;

fn linear_to_lut_coord3(rgb: vec3f) -> vec3f {
  return clamp(
    log2(max(rgb, vec3f(0.0)) * 5.555556 + vec3f(0.047996)) * DISPLAY_LUT_LOG2_SCALE + vec3f(DISPLAY_LUT_LOG2_BIAS),
    vec3f(0.0),
    vec3f(1.0)
  );
}

fn rcas_luma2(rgb: vec3f) -> f32 {
  return rgb.b * 0.5 + (rgb.r * 0.5 + rgb.g);
}

fn sanitize_hdr(raw: vec3f) -> vec3f {
  return select(vec3f(0.0), max(raw, vec3f(0.0)), all(abs(raw) <= vec3f(3.402823e38)));
}

fn load_exposed_radiance(pixel: vec2i, max_coord: vec2i, scale: f32) -> vec3f {
  let clamped = clamp(pixel, vec2i(0), max_coord);
  return sanitize_hdr(textureLoad(surface_radiance, clamped, 0).rgb * scale);
}

fn sample_exposed_radiance(uv: vec2f, scale: f32) -> vec3f {
  let clamped_uv = clamp(uv, vec2f(0.0), vec2f(1.0));
  return sanitize_hdr(textureSampleLevel(surface_radiance, linear_sampler, clamped_uv, 0.0).rgb * scale);
}

fn apply_local_exposure(hdr: vec3f, uv: vec2f) -> vec3f {
  let luma = max(dot(hdr, REC2020_LUMA), 1e-5);
  let log_lum = log2(luma);
  let z_norm = clamp((log_lum - params.le_log_min) * params.le_log_inv_span, 0.0, 1.0);
  let grid_dim = vec3f(textureDimensions(local_exposure_grid));
  let uvw = (vec3f(uv, z_norm) * (grid_dim - vec3f(1.0)) + vec3f(0.5)) / max(grid_dim, vec3f(1.0));
  let bilateral = textureSampleLevel(local_exposure_grid, linear_sampler, uvw, 0.0).rg;
  if (bilateral.g <= 1e-4) {
    return hdr;
  }
  let base_log = bilateral.r / bilateral.g;
  let rel_base = base_log - params.le_middle_grey_log2;
  let detail = log_lum - base_log;
  let compressed_base = select(
    rel_base * params.le_shadow_contrast,
    rel_base * params.le_highlight_contrast,
    rel_base > 0.0
  );
  let target_log = params.le_middle_grey_log2 + compressed_base + detail * params.le_detail_strength;
  let gain_ev = clamp(target_log - log_lum, params.le_min_gain_ev, params.le_max_gain_ev);
  return hdr * exp2(gain_ev);
}

fn resolve_terminal_scene(position_xy: vec2f, uv: vec2f, exposure_scale: f32) -> vec3f {
  let extent = textureDimensions(surface_radiance);
  let safe_out = max(params.output_size, vec2u(1u));
  let max_coord = vec2i(extent) - vec2i(1);
  let pixel = select(
    vec2i(min(vec2u(position_xy) * extent / safe_out, extent - vec2u(1u))),
    min(vec2i(position_xy), max_coord),
    all(extent == safe_out)
  );
  var hdr = load_exposed_radiance(pixel, max_coord, exposure_scale);

  // Step 1: Radial optical chromatic aberration (3-tap spectral fringe, strict 1-tap early out when 0).
  if (ENABLE_CA && params.ca_intensity > 1e-4) {
    let centered = uv - vec2f(0.5);
    let r2 = dot(centered, centered);
    let shift = centered * (r2 * params.ca_intensity * 0.032);
    let r_chan = sample_exposed_radiance(uv + shift, exposure_scale).r;
    let g_chan = hdr.g;
    let b_chan = sample_exposed_radiance(uv - shift, exposure_scale).b;
    hdr = vec3f(r_chan, g_chan, b_chan);
  }

  // Step 2: Anti-double-sharpening RCAS (suppressed automatically when FSR3 internal RCAS is active).
  if (ENABLE_RCAS && params.rcas_strength > 0.0) {
    let b = load_exposed_radiance(pixel + vec2i(0, -1), max_coord, exposure_scale);
    let d = load_exposed_radiance(pixel + vec2i(-1, 0), max_coord, exposure_scale);
    let e = hdr;
    let f = load_exposed_radiance(pixel + vec2i(1, 0), max_coord, exposure_scale);
    let h = load_exposed_radiance(pixel + vec2i(0, 1), max_coord, exposure_scale);

    let bl = rcas_luma2(b);
    let dl = rcas_luma2(d);
    let el = rcas_luma2(e);
    let fl = rcas_luma2(f);
    let hl = rcas_luma2(h);
    let luma_range = max(max(max(bl, dl), max(el, fl)), hl) - min(min(min(bl, dl), min(el, fl)), hl);
    let raw_noise = 0.25 * (bl + dl + fl + hl) - el;
    let noise_norm = select(0.0, clamp(abs(raw_noise) / luma_range, 0.0, 1.0), luma_range > 1e-6);
    let noise = -0.5 * noise_norm + 1.0;

    let bn = b / (vec3f(1.0) + b);
    let dn = d / (vec3f(1.0) + d);
    let en = e / (vec3f(1.0) + e);
    let fn_val = f / (vec3f(1.0) + f);
    let hn = h / (vec3f(1.0) + h);
    let ring_min = min(min(min(bn, dn), min(fn_val, hn)), en);
    let ring_max = max(max(max(bn, dn), max(fn_val, hn)), en);
    let hit_min = ring_min / max(4.0 * ring_max, vec3f(1e-6));
    let hit_max = (vec3f(1.0) - ring_max) / min(4.0 * ring_min - vec3f(4.0), vec3f(-1e-6));
    let ring_lobe = max(-hit_min, hit_max);
    var lobe = max(-0.1875, min(max(ring_lobe.r, max(ring_lobe.g, ring_lobe.b)), 0.0)) * params.rcas_strength;
    lobe *= noise;
    // Apply RCAS strictly in tone-mapped [0, 1) domain, then inverse tone-map to eliminate HDR black halos.
    let sharpened_tm = clamp(
      (lobe * (bn + dn + fn_val + hn) + en) / max(4.0 * lobe + 1.0, 0.25),
      vec3f(0.0),
      vec3f(0.999985)
    );
    hdr = sharpened_tm / max(vec3f(1.0) - sharpened_tm, vec3f(1.5e-5));
  }

  // Step 3: UE5 3D Bilateral Grid Local Exposure & Clarity (bound in PP2; bypassed when flag clear).
  if (ENABLE_LOCAL_EXPOSURE && (params.flags & 2u) != 0u) {
    hdr = apply_local_exposure(hdr, uv);
  }

  // Step 4: Physical Bloom (Energy-Conserving Scatter or Additive) + Optical Lens Dirt.
  if (params.bloom_weight > 0.0 || params.bloom_scatter > 0.0) {
    let glow_raw = textureSampleLevel(bloom_glow, linear_sampler, uv, 0.0).rgb;
    let safe_glow = sanitize_hdr(glow_raw * exposure_scale) * params.bloom_tint;
    if ((params.flags & 1u) != 0u) {
      let scatter_target = select(safe_glow, max(hdr, safe_glow), (params.flags & 16u) != 0u);
      hdr = mix(hdr, scatter_target, clamp(params.bloom_scatter, 0.0, 1.0));
    } else {
      hdr += safe_glow * params.bloom_weight;
    }
    if (ENABLE_LENS_DIRT && (params.flags & 8u) != 0u && params.lens_dirt_intensity > 1e-4) {
      let dirt = textureSampleLevel(lens_dirt, linear_sampler, uv, 0.0).rgb;
      hdr += safe_glow * dirt * params.lens_dirt_intensity;
    }
  }

  // Step 5: Physical linear-space cos^4 Vignette (before tone mapping so dark edges keep natural chroma).
  if (ENABLE_VIGNETTE && params.vignette_intensity > 1e-4) {
    let aspect = f32(safe_out.x) / f32(safe_out.y);
    let centered = (uv - vec2f(0.5)) * 2.0;
    let scaled = vec2f(centered.x * mix(1.0, aspect, params.vignette_roundness * 0.5), centered.y);
    let dist = length(scaled) * (0.55 + params.vignette_intensity * 0.55);
    let cos_angle = 1.0 / sqrt(1.0 + dist * dist);
    let cos4 = cos_angle * cos_angle * cos_angle * cos_angle;
    let falloff = pow(clamp(cos4, 0.0, 1.0), 1.0 / max(params.vignette_smoothness, 0.08));
    let mask = mix(1.0, falloff, params.vignette_intensity);
    hdr = mix(params.vignette_tint * dot(hdr, REC2020_LUMA), hdr, mask);
  }

  return max(hdr, vec3f(0.0));
}

fn present_ign(p: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
}

fn apply_display_finish(display_rgb: vec3f, position_xy: vec2f, clamp_sdr: bool) -> vec3f {
  var out = display_rgb;
  // Step 7: Photographic Silver-Halide Film Grain (animated temporally only when ENABLE_GRAIN && grain_intensity > 0).
  if (ENABLE_GRAIN && params.grain_intensity > 1e-4) {
    let bn_mask = textureDimensions(blue_noise) - vec2u(1u);
    let frame_shift = vec2u(
      (params.frame_index * 17u) & bn_mask.x,
      (params.frame_index * 31u) & bn_mask.y
    );
    let grain_coord = (vec2u(position_xy) + frame_shift) & bn_mask;
    let grain_bn = textureLoad(blue_noise, vec2i(grain_coord), 0);
    let luma = clamp(dot(out, vec3f(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
    let midtone_bell = 1.0 - pow(luma, mix(3.5, 1.25, params.grain_response));
    let grain_noise = grain_bn.b - grain_bn.a;
    out += vec3f(grain_noise * params.grain_intensity * 0.16 * midtone_bell);
  }

  // Step 8: Spatially-anchored analytic Triangular-PDF IGN Dithering (0 TMU loads, 0 static buzz, 0 DC bias).
  // Preserve exact zero black channels so deep shadows/unlit regions never receive +1/255 salt noise.
  if (params.dither_scale > 0.0) {
    let tpdf = present_ign(position_xy) - present_ign(position_xy + vec2f(47.0, 17.0));
    out = select(vec3f(0.0), out + vec3f(tpdf * params.dither_scale), out > vec3f(0.0));
  }

  if (clamp_sdr) {
    return clamp(out, vec3f(0.0), vec3f(1.0));
  }
  return max(out, vec3f(0.0));
}

struct PresentVertexOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) exposure_scale: f32,
}

@vertex
fn vs(@builtin(vertex_index) index: u32) -> PresentVertexOut {
  let ndc = vec2f(
    f32((index << 1u) & 2u) * 2.0 - 1.0,
    f32(index & 2u) * 2.0 - 1.0
  );
  let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  let exposure_scale = (adapted_exposure[0] / max(pre_exposure[0], 1e-6)) * display_exposure;
  return PresentVertexOut(vec4f(ndc, 0.0, 1.0), uv, exposure_scale);
}
`;

export const SURFACE_PRESENT_WGSL = /* wgsl */ `
${PRESENT_COMMON_WGSL}

@fragment
fn fs(in: PresentVertexOut) -> @location(0) vec4f {
  let hdr = resolve_terminal_scene(in.position.xy, in.uv, in.exposure_scale);
  let encoded = linear_to_lut_coord3(hdr);
  let lut_size = f32(textureDimensions(display_lut).x);
  let uvw = (encoded * (lut_size - 1.0) + vec3f(0.5)) / lut_size;
  let graded = textureSampleLevel(display_lut, linear_sampler, uvw, 0.0).rgb;
  return vec4f(apply_display_finish(graded, in.position.xy, true), 1.0);
}
`;

/** EEngine HDR specialization: static Filament grade and GT7 live in an extended
 * rgba16float LUT. The canvas receives linear Display-P3 with 250-nit units. */
export const SURFACE_PRESENT_HDR_WGSL = /* wgsl */ `
${PRESENT_COMMON_WGSL}

@fragment
fn fs_hdr(in: PresentVertexOut) -> @location(0) vec4f {
  let scene = resolve_terminal_scene(in.position.xy, in.uv, in.exposure_scale);
  let encoded = linear_to_lut_coord3(scene);
  let lut_size = f32(textureDimensions(display_lut).x);
  let uvw = (encoded * (lut_size - 1.0) + vec3f(0.5)) / lut_size;
  let graded = textureSampleLevel(display_lut, linear_sampler, uvw, 0.0).rgb;
  return vec4f(apply_display_finish(graded, in.position.xy, false), 1.0);
}
`;

/** Debug views are authored in display-linear colors, so they must bypass the
 * scene exposure and display LUT used by the production radiance path. */
export const SURFACE_PRESENT_DEBUG_WGSL = /* wgsl */ `
@group(0) @binding(0) var debug_color: texture_2d<f32>;
@group(0) @binding(1) var<uniform> output_size: vec2u;

@vertex
fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  return vec4f(
    f32((index << 1u) & 2u) * 2.0 - 1.0,
    f32(index & 2u) * 2.0 - 1.0,
    0.0,
    1.0
  );
}

@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let extent = textureDimensions(debug_color);
  let pixel = min(vec2u(position.xy) * extent / max(output_size, vec2u(1u)), extent - vec2u(1u));
  return vec4f(clamp(textureLoad(debug_color, vec2i(pixel), 0).rgb, vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

export interface SurfacePresentDynamicState {
  readonly bloomSettings?: Readonly<BloomSettings>;
  readonly bloomWeight?: number;
  readonly filmFinish?: Readonly<FilmFinishSettings>;
  readonly colorGrading?: Readonly<ColorGradingSettings>;
  readonly toneMapping?: ToneMappingMode;
  readonly rcasSharpness?: number | null;
  readonly frameIndex?: number;
  /** Committed view sample index for G-6 `present.input` capture tap validation. */
  readonly captureFrameIndex?: number;
  readonly localExposure?: Readonly<LocalExposureSettings>;
  readonly localExposureLogMin?: number;
  readonly localExposureLogSpan?: number;
}

export interface SurfacePresentPostOptions extends SurfacePresentDynamicState {
  readonly bloomGlow?: ResourceId | null;
  readonly localExposureGrid?: ResourceId | null;
  readonly bindDynamic?: SurfacePresentDynamicState;
}

/** Single-pass Uber Present: CA -> RCAS -> LocalExposure -> Bloom+Dirt -> Vignette -> 32^3 LUT -> Grain -> BlueNoise Dither. */
export class SurfacePresentPass {
  private readonly layout: GPUBindGroupLayout;
  private readonly pipeline: PreparedRenderPipeline;
  private readonly fastPipeline: PreparedRenderPipeline;
  private readonly debugLayout: GPUBindGroupLayout;
  private readonly debugPipeline: PreparedRenderPipeline;
  private overlayPipeline: PreparedRenderPipeline | null = null;
  private readonly lutTexture: GPUTexture;
  private readonly lutView: GPUTextureView;
  private readonly lutSampler: GPUSampler;
  private readonly zeroGlowTexture: GPUTexture;
  private readonly zeroGlowView: GPUTextureView;
  private readonly defaultDirtTexture: GPUTexture;
  private readonly defaultDirtView: GPUTextureView;
  private customDirtView: GPUTextureView | null = null;
  private readonly blueNoiseTexture: GPUTexture;
  private readonly blueNoiseView: GPUTextureView;
  private readonly dummyLocalExposureTexture: GPUTexture;
  private readonly dummyLocalExposureView: GPUTextureView;
  private readonly profile: "sdr" | "hdr";
  private toneMapping: ToneMappingMode = "engine";
  private gradeFingerprint = "";
  private readonly exposure: GPUBuffer;
  private exposureValue = 1;
  private readonly uniformBuffer: GPUBuffer;
  private uniformSlot = 0;
  private readonly uniformRaw = new ArrayBuffer(PRESENT_UNIFORM_BYTES);
  private readonly uniformU32 = new Uint32Array(this.uniformRaw);
  private readonly uniformF32 = new Float32Array(this.uniformRaw);
  private readonly bindings = new GpuBindGroupResourceCache();
  private readonly debugBindings = new GpuBindGroupResourceCache();

  constructor(
    private readonly device: GPUDevice,
    private readonly format: GPUTextureFormat,
    profile: "sdr" | "hdr" = "sdr",
    private readonly accounting?: ResourceAccounting
  ) {
    this.profile = profile;
    this.exposure = device.createBuffer({
      label: "Surface/present exposure",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.exposure, "SurfacePresentPass", "resident");
    device.queue.writeBuffer(this.exposure, 0, new Float32Array([1, 0, 0, 0]));

    this.uniformBuffer = device.createBuffer({
      label: "Surface/present uber uniforms",
      size: PRESENT_UNIFORM_STRIDE * PRESENT_UNIFORM_SLOTS,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.accounting?.trackBuffer(this.uniformBuffer, "SurfacePresentPass", "resident");

    this.zeroGlowTexture = device.createTexture({
      label: "Surface/present zero bloom",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.accounting?.trackTexture(this.zeroGlowTexture, 8, "SurfacePresentPass", "resident");
    this.zeroGlowView = this.zeroGlowTexture.createView();

    const dirtSize = 256;
    this.defaultDirtTexture = device.createTexture({
      label: "Surface/present procedural lens dirt",
      size: [dirtSize, dirtSize],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    this.accounting?.trackTexture(
      this.defaultDirtTexture,
      dirtSize * dirtSize * 4,
      "SurfacePresentPass",
      "resident"
    );
    device.queue.writeTexture(
      { texture: this.defaultDirtTexture },
      buildProceduralLensDirtRgba8(dirtSize),
      { bytesPerRow: dirtSize * 4, rowsPerImage: dirtSize },
      { width: dirtSize, height: dirtSize }
    );
    this.defaultDirtView = this.defaultDirtTexture.createView();

    this.blueNoiseTexture = device.createTexture({
      label: "Surface/present blue noise 64x64",
      size: [BLUE_NOISE_TILE_SIZE, BLUE_NOISE_TILE_SIZE],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    this.accounting?.trackTexture(
      this.blueNoiseTexture,
      BLUE_NOISE_TILE_SIZE * BLUE_NOISE_TILE_SIZE * 4,
      "SurfacePresentPass",
      "resident"
    );
    device.queue.writeTexture(
      { texture: this.blueNoiseTexture },
      getBlueNoiseTileRgba8(),
      { bytesPerRow: BLUE_NOISE_TILE_SIZE * 4, rowsPerImage: BLUE_NOISE_TILE_SIZE },
      { width: BLUE_NOISE_TILE_SIZE, height: BLUE_NOISE_TILE_SIZE }
    );
    this.blueNoiseView = this.blueNoiseTexture.createView();

    this.dummyLocalExposureTexture = device.createTexture({
      label: "Surface/present dummy local exposure grid",
      size: [1, 1, 1],
      dimension: "3d",
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.accounting?.trackTexture(this.dummyLocalExposureTexture, 8, "SurfacePresentPass", "resident");
    this.dummyLocalExposureView = this.dummyLocalExposureTexture.createView({ dimension: "3d" });

    const lutSize = 32;
    this.lutTexture = device.createTexture({
      label: `Presentation/${profile} static display LUT`,
      size: [lutSize, lutSize, lutSize],
      dimension: "3d",
      format: profile === "hdr" ? "rgba16float" : "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    this.accounting?.trackTexture(
      this.lutTexture,
      lutSize * lutSize * lutSize * (profile === "hdr" ? 8 : 4),
      "SurfacePresentPass",
      "resident"
    );
    this.uploadDisplayLut({ toneMapping: "engine" });
    this.lutView = this.lutTexture.createView({ dimension: "3d" });
    this.lutSampler = device.createSampler({
      label: "Presentation/linear clamp",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      addressModeW: "clamp-to-edge"
    });
    const vf = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    this.layout = device.createBindGroupLayout({
      label: "Surface/present uber layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        {
          binding: 1,
          visibility: vf,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: PRESENT_UNIFORM_BYTES }
        },
        { binding: 2, visibility: vf, buffer: { type: "read-only-storage" } },
        {
          binding: 3,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: "float", viewDimension: "3d" }
        },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 5, visibility: vf, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: vf, buffer: { type: "uniform" } },
        { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 9, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
        {
          binding: 10,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: "float", viewDimension: "3d" }
        }
      ]
    });
    const module = device.createShaderModule({
      label: `Surface/present ${profile}`,
      code: profile === "hdr" ? SURFACE_PRESENT_HDR_WGSL : SURFACE_PRESENT_WGSL
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    const fragEntry = profile === "hdr" ? "fs_hdr" : "fs";
    this.pipeline = new PreparedRenderPipeline(device, {
      label: `Surface/present ${profile}`,
      layout: pipelineLayout,
      vertex: { module, entryPoint: "vs" },
      fragment: { module, entryPoint: fragEntry, targets: [{ format }] },
      primitive: { topology: "triangle-list" }
    });
    this.fastPipeline = new PreparedRenderPipeline(device, {
      label: `Surface/present ${profile} fast`,
      layout: pipelineLayout,
      vertex: { module, entryPoint: "vs" },
      fragment: {
        module,
        entryPoint: fragEntry,
        targets: [{ format }],
        constants: {
          ENABLE_CA: 0,
          ENABLE_RCAS: 0,
          ENABLE_LOCAL_EXPOSURE: 0,
          ENABLE_VIGNETTE: 0,
          ENABLE_GRAIN: 0,
          ENABLE_LENS_DIRT: 0
        }
      },
      primitive: { topology: "triangle-list" }
    });
    this.debugLayout = device.createBindGroupLayout({
      label: "Surface/present debug layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 8 }
        }
      ]
    });
    const debugModule = device.createShaderModule({
      label: "Surface/present debug",
      code: SURFACE_PRESENT_DEBUG_WGSL
    });
    this.debugPipeline = new PreparedRenderPipeline(device, {
      label: "Surface/present debug",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.debugLayout] }),
      vertex: { module: debugModule, entryPoint: "vs" },
      fragment: { module: debugModule, entryPoint: "fs", targets: [{ format }] },
      primitive: { topology: "triangle-list" }
    });
  }

  async preparePipelines(debug = false, overlay = false): Promise<void> {
    await Promise.all([
      ...(debug ? [this.debugPipeline.prepare()] : [this.pipeline.prepare(), this.fastPipeline.prepare()]),
      ...(overlay ? [this.prepareOverlay().prepare()] : [])
    ]);
  }

  private prepareOverlay(): PreparedRenderPipeline {
    if (this.overlayPipeline !== null) {
      return this.overlayPipeline;
    }
    const overlayModule = this.device.createShaderModule({
      label: "Surface/diagnostic overlay",
      code: SURFACE_PRESENT_DEBUG_WGSL.replace(
        "vec3f(0.0), vec3f(1.0)), 1.0);",
        "vec3f(0.0), vec3f(1.0)), clamp(textureLoad(debug_color, vec2i(pixel), 0).a, 0.0, 1.0));"
      )
    });
    this.overlayPipeline = new PreparedRenderPipeline(this.device, {
      label: "Surface/diagnostic overlay",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.debugLayout] }),
      vertex: { module: overlayModule, entryPoint: "vs" },
      fragment: {
        module: overlayModule,
        entryPoint: "fs",
        targets: [
          {
            format: this.format,
            blend: {
              color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
              alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" }
            }
          }
        ]
      },
      primitive: { topology: "triangle-list" }
    });
    return this.overlayPipeline;
  }

  setToneMapping(mode: ToneMappingMode): void {
    this.toneMapping = mode;
    this.uploadDisplayLut({ toneMapping: mode });
  }

  setExposure(value: number): void {
    if (!Number.isFinite(value) || value < 0 || value > 16) {
      throw new RangeError("Presentation exposure must be in [0, 16]");
    }
    if (value === this.exposureValue) {
      return;
    }
    this.exposureValue = value;
    this.device.queue.writeBuffer(this.exposure, 0, new Float32Array([value, 0, 0, 0]));
  }

  setLensDirtTexture(view: GPUTextureView | null): void {
    this.customDirtView = view;
  }

  private uploadDisplayLut(options: SdrGradeOptions = {}): void {
    const fingerprint = colorGradingFingerprint(options);
    if (fingerprint === this.gradeFingerprint) {
      return;
    }
    this.gradeFingerprint = fingerprint;
    const size = 32;
    this.device.queue.writeTexture(
      { texture: this.lutTexture },
      this.profile === "hdr" ? buildHdrDisplayLut(size, options) : buildSdrDisplayLut(size, options),
      { bytesPerRow: size * (this.profile === "hdr" ? 8 : 4), rowsPerImage: size },
      { width: size, height: size, depthOrArrayLayers: size }
    );
  }

  /** Rebuild only when static color-grade parameters change (fingerprint-cached). */
  setGrade(options: SdrGradeOptions): void {
    this.uploadDisplayLut({ ...options, toneMapping: options.toneMapping ?? this.toneMapping });
  }

  setColorGrading(settings: Readonly<ColorGradingSettings>): void {
    this.toneMapping = settings.toneMapping;
    this.uploadDisplayLut(colorGradingOptionsFromSettings(settings));
  }

  private writeUniforms(
    width: number,
    height: number,
    frameIndex: number,
    rcasStrength: number,
    hasGlow: boolean,
    bloomSettings: Readonly<BloomSettings>,
    bloomWeightOverride: number | undefined,
    film: Readonly<FilmFinishSettings>,
    hasLocalExposure: boolean,
    localExposure: Readonly<LocalExposureSettings>,
    leLogMin: number,
    leLogSpan: number
  ): number {
    const useScatter = hasGlow && bloomSettings.mode === "scatter";
    const bloomWeight = !hasGlow ? 0 : (bloomWeightOverride ?? bloomSettings.intensity);
    const bloomScatter = useScatter ? Math.min(1, Math.max(0, bloomWeight)) : 0;
    const dirtActive = hasGlow && bloomSettings.lensDirtIntensity > 1e-4;
    let flags = 0;
    if (useScatter) {
      flags |= FLAG_BLOOM_SCATTER;
    }
    if (hasLocalExposure) {
      flags |= FLAG_LOCAL_EXPOSURE;
    }
    if (this.profile === "hdr") {
      flags |= FLAG_HDR_OUTPUT;
    }
    if (dirtActive) {
      flags |= FLAG_LENS_DIRT;
    }
    if (useScatter && bloomSettings.threshold > 1e-4) {
      flags |= FLAG_BLOOM_THRESHOLDED;
    }
    const ditherScale = !film.dithering
      ? 0
      : this.profile === "hdr"
        ? 1 / 2048
        : this.format === "rgb10a2unorm"
          ? 1 / 1023
          : 1 / 255;

    const u32 = this.uniformU32;
    const f32 = this.uniformF32;
    u32[0] = width >>> 0;
    u32[1] = height >>> 0;
    u32[2] = frameIndex >>> 0;
    u32[3] = flags >>> 0;
    f32[4] = rcasStrength;
    f32[5] = bloomWeight;
    f32[6] = bloomScatter;
    f32[7] = dirtActive ? bloomSettings.lensDirtIntensity : 0;
    f32[8] = film.vignetteIntensity;
    f32[9] = film.vignetteSmoothness;
    f32[10] = film.vignetteRoundness;
    f32[11] = film.chromaticAberration;
    f32[12] = film.vignetteTint[0];
    f32[13] = film.vignetteTint[1];
    f32[14] = film.vignetteTint[2];
    f32[15] = film.filmGrainIntensity;
    f32[16] = film.filmGrainResponse;
    f32[17] = ditherScale;
    f32[18] = localExposure.highlightContrast;
    f32[19] = localExposure.shadowContrast;
    f32[20] = localExposure.detailStrength;
    f32[21] = localExposure.minGainEv;
    f32[22] = localExposure.maxGainEv;
    f32[23] = Math.log2(0.18);
    f32[24] = bloomSettings.tint[0];
    f32[25] = bloomSettings.tint[1];
    f32[26] = bloomSettings.tint[2];
    f32[27] = leLogMin;
    f32[28] = 1 / Math.max(leLogSpan, 1e-4);
    f32[29] = 0;
    f32[30] = 0;
    f32[31] = 0;

    const slot = this.uniformSlot;
    this.uniformSlot = (this.uniformSlot + 1) % PRESENT_UNIFORM_SLOTS;
    const dynamicOffset = slot * PRESENT_UNIFORM_STRIDE;
    this.device.queue.writeBuffer(this.uniformBuffer, dynamicOffset, this.uniformRaw);
    return dynamicOffset;
  }

  addToGraph(
    graph: FrameGraph,
    input: ResourceId,
    swapchain: ResourceId,
    exposure: ResourceId,
    preExposure: ResourceId,
    width: number,
    height: number,
    debug = false,
    toneMapping: ToneMappingMode = this.toneMapping,
    overlay?: ResourceId,
    postOptions?: SurfacePresentPostOptions
  ): ResourceId {
    if (postOptions?.colorGrading) {
      this.setColorGrading(postOptions.colorGrading);
    } else if (toneMapping !== this.toneMapping) {
      this.setToneMapping(toneMapping);
    }
    const hasGlow = !debug && postOptions?.bloomGlow !== undefined && postOptions.bloomGlow !== null;
    const bloomGlowId = hasGlow ? postOptions!.bloomGlow! : null;
    const localExposureGridId =
      !debug && postOptions?.localExposureGrid !== undefined && postOptions.localExposureGrid !== null
        ? postOptions!.localExposureGrid!
        : null;

    const present = graph.add(
      debug ? "Surface/present debug color" : "Surface/present radiance",
      postOptions?.bindDynamic ?? {},
      (data, resources, context) => {
        const command = context.encoder as GPUCommandContext;
        const dynamic = (postOptions?.bindDynamic ? data : postOptions) as SurfacePresentDynamicState | undefined;
        if (!debug) {
          if (dynamic?.colorGrading) {
            this.setColorGrading(dynamic.colorGrading);
          } else if (dynamic?.toneMapping && dynamic.toneMapping !== this.toneMapping) {
            this.setToneMapping(dynamic.toneMapping);
          }
        }
        const bloomSettings = dynamic?.bloomSettings ?? postOptions?.bloomSettings ?? DEFAULT_BLOOM_SETTINGS;
        const filmFinish = dynamic?.filmFinish ?? postOptions?.filmFinish ?? DEFAULT_FILM_FINISH_SETTINGS;
        const localExposure =
          dynamic?.localExposure ?? postOptions?.localExposure ?? DEFAULT_LOCAL_EXPOSURE_SETTINGS;
        const hasLocalExposure = localExposureGridId !== null && localExposure.enabled;
        const rawRcas =
          dynamic?.rcasSharpness !== undefined ? dynamic.rcasSharpness : postOptions?.rcasSharpness;
        const rcasStrength =
          !debug && rawRcas !== undefined && rawRcas !== null && rawRcas > 0
            ? packPresentRcasStrength(rawRcas)
            : 0.0;
        const frameIndex = dynamic?.frameIndex ?? postOptions?.frameIndex ?? 0;
        const leLogMin = dynamic?.localExposureLogMin ?? postOptions?.localExposureLogMin ?? -10;
        const leLogSpan = dynamic?.localExposureLogSpan ?? postOptions?.localExposureLogSpan ?? 16;
        const dynamicOffset = this.writeUniforms(
          width,
          height,
          frameIndex,
          rcasStrength,
          hasGlow,
          bloomSettings,
          dynamic?.bloomWeight ?? postOptions?.bloomWeight,
          filmFinish,
          hasLocalExposure,
          localExposure,
          leLogMin,
          leLogSpan
        );
        const uniformEntry = {
          buffer: this.uniformBuffer,
          offset: 0,
          size: PRESENT_UNIFORM_BYTES
        };
        const entries: GPUBindGroupEntry[] = debug
          ? [
              { binding: 0, resource: resolveTextureView(resources.get(input)) },
              { binding: 1, resource: uniformEntry }
            ]
          : [
              { binding: 0, resource: resolveTextureView(resources.get(input)) },
              { binding: 1, resource: uniformEntry },
              { binding: 2, resource: { buffer: resources.get(exposure) as GPUBuffer } },
              { binding: 3, resource: this.lutView },
              { binding: 4, resource: this.lutSampler },
              { binding: 5, resource: { buffer: resources.get(preExposure) as GPUBuffer } },
              { binding: 6, resource: { buffer: this.exposure } },
              {
                binding: 7,
                resource:
                  bloomGlowId !== null ? resolveTextureView(resources.get(bloomGlowId)) : this.zeroGlowView
              },
              {
                binding: 8,
                resource: this.customDirtView ?? this.defaultDirtView
              },
              { binding: 9, resource: this.blueNoiseView },
              {
                binding: 10,
                resource:
                  localExposureGridId !== null
                    ? resolveTextureView(resources.get(localExposureGridId))
                    : this.dummyLocalExposureView
              }
            ];
        const layout = debug ? this.debugLayout : this.layout;
        const bind = (debug ? this.debugBindings : this.bindings).obtain(
          entries.map((entry) => entry.resource),
          () => this.device.createBindGroup({ layout, entries })
        );
        if (!debug && captureTapArmed("present.input")) {
          const presentInputRes = resources.get(input) as (GPUTexture & { gpu_texture?: GPUTexture }) | undefined;
          const presentInputTex = presentInputRes?.gpu_texture ?? presentInputRes ?? null;
          const tapFrame = dynamic?.captureFrameIndex ?? postOptions?.captureFrameIndex ?? frameIndex;
          recordCaptureTap(command, "present.input", presentInputTex, tapFrame);
        }
        const pass = beginNativeRenderPass(command, 190, {
          label: debug ? "Surface/present debug color" : "Surface/present radiance",
          colorAttachments: [
            {
              view: resolveTextureView(resources.get(swapchain)),
              loadOp: "clear",
              storeOp: "store",
              clearValue: { r: 0, g: 0, b: 0, a: 1 }
            }
          ]
        });
        const useFastPresent =
          !debug &&
          rcasStrength === 0 &&
          !hasLocalExposure &&
          filmFinish.chromaticAberration <= 1e-4 &&
          filmFinish.vignetteIntensity <= 1e-4 &&
          filmFinish.filmGrainIntensity <= 1e-4 &&
          !(hasGlow && bloomSettings.lensDirtIntensity > 1e-4);
        const activePipeline = debug
          ? this.debugPipeline
          : useFastPresent
            ? this.fastPipeline
            : this.pipeline;
        pass.setPipeline(activePipeline.requirePrepared());
        pass.setBindGroup(0, bind, [dynamicOffset]);
        pass.draw(3);
        if (overlay !== undefined) {
          const overlayEntries: GPUBindGroupEntry[] = [
            { binding: 0, resource: resolveTextureView(resources.get(overlay)) },
            { binding: 1, resource: uniformEntry }
          ];
          const overlayBind = this.debugBindings.obtain(
            overlayEntries.map((entry) => entry.resource),
            () => this.device.createBindGroup({ layout: this.debugLayout, entries: overlayEntries })
          );
          pass.setPipeline(this.overlayPipeline!.requirePrepared());
          pass.setBindGroup(0, overlayBind, [dynamicOffset]);
          pass.draw(3);
        }
        pass.end();
      }
    );
    present.read(input);
    if (bloomGlowId !== null) {
      present.read(bloomGlowId);
    }
    if (localExposureGridId !== null) {
      present.read(localExposureGridId);
    }
    if (overlay !== undefined) {
      present.read(overlay);
    }
    if (!debug) {
      present.read(exposure);
      present.read(preExposure);
    }
    present.write(swapchain);
    return swapchain;
  }

  destroy(): void {
    for (const res of [
      this.lutTexture,
      this.zeroGlowTexture,
      this.defaultDirtTexture,
      this.blueNoiseTexture,
      this.dummyLocalExposureTexture,
      this.exposure,
      this.uniformBuffer
    ]) {
      this.accounting?.destroyedPhysical(res);
      res.destroy();
    }
    this.bindings.clear();
    this.debugBindings.clear();
  }
}
