import { beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GpuBindGroupResourceCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedRenderPipeline } from "../../gpu/PreparedPipeline.js";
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
  type EffectiveLensWeather,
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

const PRESENT_UNIFORM_BYTES = 160;
const PRESENT_UNIFORM_STRIDE = 256;
const PRESENT_UNIFORM_SLOTS = 16;
const FLAG_BLOOM_SCATTER = 1 << 0;
const FLAG_LOCAL_EXPOSURE = 1 << 1;
const FLAG_HDR_OUTPUT = 1 << 2;
const FLAG_LENS_DIRT = 1 << 3;
const FLAG_BLOOM_THRESHOLDED = 1 << 4;
const FLAG_LENS_WEATHER = 1 << 5;

/** Maps user sharpness in [0, 1] to FsrRcasCon attenuation strength. */
export function packPresentRcasStrength(sharpness: number): number {
  if (!Number.isFinite(sharpness) || sharpness < 0 || sharpness > 1) {
    throw new RangeError("Presentation RCAS sharpness must be within [0, 1]");
  }
  return Math.pow(2, -(2 - 2 * sharpness));
}

const PRESENT_COMMON_WGSL = /* wgsl */ `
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
  lens_rain: f32,
  lens_fog: f32,
  lens_frost: f32,
  lens_time: f32,
  lens_droplet_scale: f32,
  lens_refraction: f32,
  lens_slide_speed: f32,
  lens_wind_tilt: f32,
  lens_pitch_slide: f32,
  pad0: f32,
  pad1: f32,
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

override ENABLE_LENS_WEATHER: bool = false;
const REC2020_LUMA: vec3f = vec3f(0.2627002, 0.6779981, 0.0593017);

fn linear_to_logc(x: f32) -> f32 {
  return 0.244161 * log2(5.555556 * max(0.0, x) + 0.047996) / log2(10.0) + 0.386036;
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

// --- Screen-Space Camera-Lens Rain Drops, Condensation Fog & Crystalline Frost ---
fn lw_hash11(p_in: f32) -> f32 {
  let p = fract(p_in * 0.1031);
  let q = p * (p + 33.33);
  return fract(q * (q + q));
}

fn lw_hash21(p_in: vec2f) -> f32 {
  var p3 = fract(vec3f(p_in.x, p_in.y, p_in.x) * 0.1031);
  p3 += dot(p3, p3.yzx + vec3f(33.33));
  return fract((p3.x + p3.y) * p3.z);
}

fn lw_hash22(p_in: vec2f) -> vec2f {
  var p3 = fract(vec3f(p_in.x, p_in.y, p_in.x) * vec3f(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + vec3f(33.33));
  return fract((p3.xx + p3.yz) * p3.zy);
}

fn lw_value_noise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (vec2f(3.0) - 2.0 * f);
  let a = lw_hash21(i);
  let b = lw_hash21(i + vec2f(1.0, 0.0));
  let c = lw_hash21(i + vec2f(0.0, 1.0));
  let d = lw_hash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn lw_fbm(p_in: vec2f) -> f32 {
  var p = p_in;
  var acc = 0.0;
  var amp = 0.5;
  for (var i = 0; i < 4; i = i + 1) {
    acc += amp * lw_value_noise(p);
    p = mat2x2f(1.62, 1.18, -1.18, 1.62) * p;
    amp *= 0.5;
  }
  return acc;
}

// Multi-scale microscopic frost rime & crystalline glint returning (micro_glint, refract_nx, refract_ny).
fn lw_frost_micro(p: vec2f) -> vec3f {
  // Domain-warped anisotropic ice needles + fine granular rime (no coarse Voronoi tiles)
  let warp = vec2f(
    lw_fbm(p * 0.35 + vec2f(3.1, 7.4)),
    lw_fbm(p * 0.35 + vec2f(11.7, 2.3))
  );
  let q = p + (warp - vec2f(0.5)) * 2.4;
  let fine1 = lw_value_noise(q * 2.8);
  let fine2 = lw_value_noise(mat2x2f(0.82, -0.57, 0.57, 0.82) * q * 6.4 + vec2f(5.2, 1.9));
  let fine3 = lw_value_noise(q * 13.5 + vec2f(1.7, 9.3));

  // Analytical finite-difference micro-facet normal for frosted-glass scatter
  let eps = 0.08;
  let h0 = fine1 * 0.55 + fine2 * 0.32 + fine3 * 0.13;
  let hx = lw_value_noise((q + vec2f(eps, 0.0)) * 2.8) * 0.55 + lw_value_noise((q + vec2f(eps, 0.0)) * 6.4) * 0.45;
  let hy = lw_value_noise((q + vec2f(0.0, eps)) * 2.8) * 0.55 + lw_value_noise((q + vec2f(0.0, eps)) * 6.4) * 0.45;
  let normal = clamp(vec2f(h0 - hx, h0 - hy) * 4.5, vec2f(-1.0), vec2f(1.0));

  // Delicate pinpoint ice-crystal glints (high-threshold micro-facets)
  let ridge = 1.0 - abs(fine2 * 2.0 - 1.0);
  let glint = pow(clamp(ridge * fine3 * 1.35, 0.0, 1.0), 4.5);
  return vec3f(glint, normal.x, normal.y);
}

// Gravity-driven sliding raindrop layer returning (normal.x, normal.y, drop_mask, trail_wipe).
fn lw_rain_layer(
  lens_uv: vec2f,
  time_s: f32,
  grid_scale: f32,
  density: f32,
  pitch_slide: f32,
  wind_tilt: f32
) -> vec4f {
  let tilted = vec2f(lens_uv.x + lens_uv.y * wind_tilt, lens_uv.y) * grid_scale;
  let cell_aspect = vec2f(2.0, 1.0);
  var st = tilted * cell_aspect;
  let col_seed = lw_hash11(floor(st.x) * 19.37 + grid_scale * 7.1);
  // Downward gravity scroll (+Y is down in WebGPU UV -> subtract from st.y)
  let slide_t = time_s * pitch_slide;
  st.y -= slide_t * 0.24;
  st.y += col_seed * 6.2831853;

  let cell_id = floor(st);
  let gv = fract(st) - vec2f(0.5);
  let cell_rand = lw_hash21(cell_id + vec2f(grid_scale * 3.7, 1.9));
  if (cell_rand > density) {
    return vec4f(0.0);
  }

  // Stick-slip gravity motion: gathers weight then slips rapidly downward (+Y)
  let cycle = slide_t * 1.15 + cell_rand * 6.2831853;
  let drop_y = sin(cycle - sin(cycle - 0.5 * sin(cycle))) * 0.40;
  let base_x = (fract(cell_rand * 13.73) - 0.5) * 0.52;
  let wiggle_amp = (0.45 - abs(base_x)) * 0.52;
  // Evaluate lateral wiggle at droplet center Y so the droplet stays round (no diagonal shear),
  // while the wiped trail above follows the exact sinuous path the droplet slid through.
  let drop_world_y = (cell_id.y + 0.5 + drop_y) / cell_aspect.y;
  let drop_x = base_x + sin(drop_world_y * 5.8 + col_seed * 17.0) * wiggle_amp;
  let drop_pos = vec2f(drop_x, drop_y);

  // Main tear-shaped convex water droplet (plumb-vertical under gravity, wider bottom bulge at +Y)
  let d = (gv - drop_pos) / cell_aspect;
  let tear_width = 1.0 + clamp(d.y * 2.2, -0.32, 0.24);
  let d_tear = vec2f(d.x / max(tear_width, 0.58), d.y * 0.86);
  let r_main = 0.084 * mix(0.74, 1.24, fract(cell_rand * 41.3));
  let dist_main = length(d_tear);
  let m_main = smoothstep(r_main, r_main * 0.50, dist_main);
  let n_main = (d_tear / max(r_main, 1e-4)) * m_main;

  // Wake above the falling drop (gv.y < drop_pos.y): trailing micro-beads + wiped fog track
  let above_drop = smoothstep(drop_pos.y + 0.02, drop_pos.y - 0.05, gv.y);
  let trail_fade = smoothstep(-0.5, drop_pos.y, gv.y);
  let wake_world_y = (cell_id.y + 0.5 + gv.y) / cell_aspect.y;
  let wake_center_x = base_x + sin(wake_world_y * 5.8 + col_seed * 17.0) * wiggle_amp;
  let wake_x = abs(gv.x - wake_center_x) / cell_aspect.x;
  let wipe = smoothstep(r_main * 1.15, r_main * 0.28, wake_x) * above_drop * trail_fade;

  let trail_cell_y = (fract(gv.y * 7.5 + col_seed) - 0.5) / 7.5;
  let d_trail = vec2f((gv.x - wake_center_x) / cell_aspect.x, trail_cell_y);
  let r_trail = 0.036 * trail_fade;
  let m_trail = smoothstep(r_trail, r_trail * 0.42, length(d_trail)) * above_drop * trail_fade * 0.85;
  let n_trail = (d_trail / max(r_trail, 1e-4)) * m_trail * 0.72;

  let drop_mask = clamp(max(m_main, m_trail), 0.0, 1.0);
  let drop_normal = n_main + n_trail * (1.0 - m_main);
  return vec4f(drop_normal, drop_mask, wipe);
}

// Fine static mist micro-beads returning (normal.x, normal.y, bead_mask).
fn lw_static_beads(lens_uv: vec2f, grid_scale: f32, density: f32, time_s: f32) -> vec3f {
  let st = lens_uv * grid_scale;
  let cell_id = floor(st);
  let gv = fract(st) - vec2f(0.5);
  let rnd = lw_hash22(cell_id + vec2f(17.3, 41.7));
  if (rnd.x > density) {
    return vec3f(0.0);
  }
  let life = 0.58 + 0.42 * sin(time_s * 0.35 + rnd.y * 6.2831853);
  let center = (rnd - vec2f(0.5)) * 0.56;
  let d = gv - center;
  let r = 0.145 * mix(0.55, 1.18, rnd.y) * life;
  let m = smoothstep(r, r * 0.45, length(d));
  return vec3f((d / max(r, 1e-4)) * m, m);
}

fn apply_lens_weather(
  base_hdr: vec3f,
  uv: vec2f,
  aspect: f32,
  exposure_scale: f32
) -> vec3f {
  let lens_uv = vec2f(uv.x * aspect, uv.y);
  let scale = max(params.lens_droplet_scale, 0.4);
  let rain = clamp(params.lens_rain, 0.0, 1.0);
  let fog = clamp(params.lens_fog, 0.0, 1.0);
  let frost = clamp(params.lens_frost, 0.0, 1.0);
  let t = params.lens_time * params.lens_slide_speed;

  var drop_normal = vec2f(0.0);
  var drop_mask = 0.0;
  var trail_wipe = 0.0;

  if (rain > 1e-4) {
    let density_main = clamp(0.22 + rain * 0.74, 0.0, 0.96);
    let density_sub = clamp(rain * 0.85, 0.0, 0.92);
    let layer1 = lw_rain_layer(lens_uv, t, 3.6 * scale, density_main, params.lens_pitch_slide, params.lens_wind_tilt);
    let layer2 = lw_rain_layer(
      lens_uv + vec2f(1.37, 0.63),
      t * 0.82 + 4.1,
      6.2 * scale,
      density_sub,
      params.lens_pitch_slide,
      params.lens_wind_tilt
    );
    let beads = lw_static_beads(lens_uv + vec2f(2.1, 0.4), 15.0 * scale, clamp(rain * 0.72, 0.0, 0.78), t);

    drop_mask = clamp(max(max(layer1.z, layer2.z * 0.9), beads.z * 0.72), 0.0, 1.0);
    drop_normal = layer1.xy + layer2.xy * (1.0 - layer1.z) * 0.82 + beads.xy * (1.0 - max(layer1.z, layer2.z)) * 0.55;
    trail_wipe = clamp(max(layer1.w, layer2.w * 0.85), 0.0, 1.0);
  }

  // Edge-weighted feathery crystalline frost & wiped humid condensation fog
  var frost_mask = 0.0;
  var frost_glint = 0.0;
  var frost_normal = vec2f(0.0);
  if (frost > 1e-4) {
    let centered = (uv - vec2f(0.5)) * vec2f(mix(1.0, aspect, 0.25), 1.0) * 2.0;
    let edge_r = length(centered);
    let warp_n = lw_fbm(lens_uv * (2.6 * scale));
    let feather_n = lw_fbm(lens_uv * (8.5 * scale) + vec2f(warp_n * 1.8, -warp_n * 1.4));
    let growth = edge_r + (warp_n - 0.38) * 0.65 + (feather_n - 0.45) * 0.38;
    let threshold = mix(1.42, 0.52, frost);
    frost_mask = smoothstep(threshold, threshold + 0.42, growth) * frost;
    if (frost_mask > 1e-4) {
      let micro = lw_frost_micro(lens_uv * (14.0 * scale));
      frost_glint = micro.x;
      frost_normal = micro.yz;
    }
  }

  let fog_mask = fog * (1.0 - clamp(trail_wipe * 1.2 + drop_mask, 0.0, 1.0));
  let blur_mask = clamp(max(fog_mask * 0.88, frost_mask), 0.0, 1.0);

  var out_hdr = base_hdr;

  // Optical defocus blur through humid mist / frosted glass (12-tap rotated Vogel disk)
  if (blur_mask > 0.005) {
    let blur_uv = uv + frost_normal * (0.0085 * frost_mask * params.lens_refraction);
    let blur_r = (0.003 + 0.015 * blur_mask) * vec2f(1.0 / aspect, 1.0);
    let rot = lw_hash21(uv * vec2f(params.output_size)) * 6.2831853;
    var acc = sample_exposed_radiance(blur_uv, exposure_scale);
    for (var i = 0; i < 12; i = i + 1) {
      let fi = f32(i) + 0.5;
      let r = sqrt(fi / 12.0);
      let a = fi * 2.3999632 + rot;
      let off = vec2f(cos(a), sin(a)) * (r * blur_r);
      acc += sample_exposed_radiance(blur_uv + off, exposure_scale);
    }
    let blurred_hdr = acc * (1.0 / 13.0);
    out_hdr = mix(out_hdr, blurred_hdr, clamp(blur_mask * 0.92, 0.0, 1.0));

    // Physical milky humid haze + cool-white crystalline frost scatter & pinpoint glints
    let local_luma = max(dot(blurred_hdr, REC2020_LUMA), 0.015);
    let humid_veil = vec3f(0.90, 0.93, 0.96) * (fog_mask * (0.008 + 0.035 * min(local_luma, 1.2)));
    let frost_rime = frost_mask * (0.032 + 0.085 * frost_mask) * (0.28 + 0.72 * min(local_luma, 1.8));
    let frost_spark = frost_mask * frost_glint * (0.14 + 0.55 * min(local_luma, 2.5));
    let frost_veil = vec3f(0.84, 0.91, 1.0) * frost_rime + vec3f(0.95, 0.98, 1.0) * frost_spark;
    out_hdr += humid_veil + frost_veil;
  }

  // Convex water-droplet Snell micro-lens refraction + subtle dispersion + meniscus shading
  if (drop_mask > 0.005) {
    let refr_scale = 0.052 * params.lens_refraction;
    let refr_off = -drop_normal * vec2f(refr_scale / aspect, refr_scale);
    let disp = refr_off * 0.035;
    let r_c = sample_exposed_radiance(uv + refr_off + disp, exposure_scale).r;
    let g_c = sample_exposed_radiance(uv + refr_off, exposure_scale).g;
    let b_c = sample_exposed_radiance(uv + refr_off - disp, exposure_scale).b;
    var refracted = vec3f(r_c, g_c, b_c);

    // Physical meniscus shading: subtle dark total-internal-reflection rim + bright Fresnel & upper glint
    let n_len2 = clamp(dot(drop_normal, drop_normal), 0.0, 1.0);
    let n_z = sqrt(max(1.0 - n_len2, 0.01));
    let fresnel = pow(1.0 - n_z, 3.2);
    let edge_contact = smoothstep(0.55, 0.95, sqrt(n_len2)) * (1.0 - smoothstep(0.95, 1.0, sqrt(n_len2)));
    let top_glint = pow(max(dot(normalize(vec3f(drop_normal, n_z)), normalize(vec3f(-0.20, -0.58, 0.79))), 0.0), 24.0);
    let env_luma = max(dot(refracted, REC2020_LUMA), 0.03);
    refracted *= (1.0 - 0.16 * edge_contact);
    let rim_boost = refracted * (0.06 + 0.24 * fresnel) + vec3f(0.96, 0.98, 1.0) * (top_glint * (0.05 + 0.32 * min(env_luma, 3.0)));
    refracted += rim_boost;

    out_hdr = mix(out_hdr, refracted, drop_mask);
  }

  return out_hdr;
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

fn resolve_terminal_scene(position_xy: vec2f) -> vec3f {
  let extent = textureDimensions(surface_radiance);
  let safe_out = max(params.output_size, vec2u(1u));
  let uv = position_xy / vec2f(safe_out);
  let pixel = vec2i(min(vec2u(position_xy) * extent / safe_out, extent - vec2u(1u)));
  let max_coord = vec2i(extent) - vec2i(1);
  let exposure_scale = (adapted_exposure[0] / max(pre_exposure[0], 1e-6)) * display_exposure;
  var hdr = load_exposed_radiance(pixel, max_coord, exposure_scale);

  // Step 1: Radial optical chromatic aberration (3-tap spectral fringe, strict 1-tap early out when 0).
  if (params.ca_intensity > 1e-4) {
    let centered = uv - vec2f(0.5);
    let r2 = dot(centered, centered);
    let shift = centered * (r2 * params.ca_intensity * 0.032);
    let r_chan = sample_exposed_radiance(uv + shift, exposure_scale).r;
    let g_chan = hdr.g;
    let b_chan = sample_exposed_radiance(uv - shift, exposure_scale).b;
    hdr = vec3f(r_chan, g_chan, b_chan);
  }

  // Step 2: Anti-double-sharpening RCAS (suppressed automatically when FSR3 internal RCAS is active).
  if (params.rcas_strength > 0.0) {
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
    let fn_val = f / (vec3f(1.0) + f);
    let hn = h / (vec3f(1.0) + h);
    let ring_min = min(min(bn, dn), min(fn_val, hn));
    let ring_max = max(max(bn, dn), max(fn_val, hn));
    let hit_min = ring_min / max(4.0 * ring_max, vec3f(1e-6));
    let hit_max = (vec3f(1.0) - ring_max) / min(4.0 * ring_min - vec3f(4.0), vec3f(-1e-6));
    let ring_lobe = max(-hit_min, hit_max);
    var lobe = max(-0.1875, min(max(ring_lobe.r, max(ring_lobe.g, ring_lobe.b)), 0.0)) * params.rcas_strength;
    lobe *= noise;
    hdr = max(vec3f(0.0), (lobe * (b + d + f + h) + e) / max(4.0 * lobe + 1.0, 0.25));
  }

  // Step 2.5: Screen-Space Camera-Lens Rain Drops, Condensation Fog & Crystalline Frost.
  // Runs AFTER CA & RCAS so RGB channels stay strictly coherent and droplets never ring under RCAS,
  // and BEFORE Local Exposure, Bloom, Vignette & Tone Mapping (0 VGPR / 0 cost when off).
  if (ENABLE_LENS_WEATHER && (params.flags & 32u) != 0u) {
    let aspect = f32(safe_out.x) / f32(safe_out.y);
    hdr = apply_lens_weather(hdr, uv, aspect, exposure_scale);
  }

  // Step 3: UE5 3D Bilateral Grid Local Exposure & Clarity (bound in PP2; bypassed when flag clear).
  if ((params.flags & 2u) != 0u) {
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
    if ((params.flags & 8u) != 0u && params.lens_dirt_intensity > 1e-4) {
      let dirt = textureSampleLevel(lens_dirt, linear_sampler, uv, 0.0).rgb;
      hdr += safe_glow * dirt * params.lens_dirt_intensity;
    }
  }

  // Step 5: Physical linear-space cos^4 Vignette (before tone mapping so dark edges keep natural chroma).
  if (params.vignette_intensity > 1e-4) {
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

fn apply_display_finish(display_rgb: vec3f, position_xy: vec2f, clamp_sdr: bool) -> vec3f {
  var out = display_rgb;
  let bn_dim = textureDimensions(blue_noise);
  let bn_mask = bn_dim - vec2u(1u);

  // Step 7: Photographic Silver-Halide Film Grain (animated temporally only when grain_intensity > 0).
  if (params.grain_intensity > 1e-4) {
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

  // Step 8: Spatially-anchored Blue-Noise Triangular-PDF Dithering (0 static buzz, 0 DC bias, deterministic).
  if (params.dither_scale > 0.0) {
    let dither_coord = vec2u(position_xy) & bn_mask;
    let dither_bn = textureLoad(blue_noise, vec2i(dither_coord), 0);
    let tpdf = dither_bn.r - dither_bn.g;
    out += vec3f(tpdf * params.dither_scale);
  }

  if (clamp_sdr) {
    return clamp(out, vec3f(0.0), vec3f(1.0));
  }
  return max(out, vec3f(0.0));
}

@vertex
fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  return vec4f(
    f32((index << 1u) & 2u) * 2.0 - 1.0,
    f32(index & 2u) * 2.0 - 1.0,
    0.0,
    1.0
  );
}
`;

export const SURFACE_PRESENT_WGSL = /* wgsl */ `
${PRESENT_COMMON_WGSL}

@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let hdr = resolve_terminal_scene(position.xy);
  let encoded = clamp(
    vec3f(linear_to_logc(hdr.r), linear_to_logc(hdr.g), linear_to_logc(hdr.b)),
    vec3f(0.0),
    vec3f(1.0)
  );
  let lut_size = f32(textureDimensions(display_lut).x);
  let uvw = (encoded * (lut_size - 1.0) + vec3f(0.5)) / lut_size;
  let graded = textureSampleLevel(display_lut, linear_sampler, uvw, 0.0).rgb;
  return vec4f(apply_display_finish(graded, position.xy, true), 1.0);
}
`;

/** EEngine HDR specialization: static Filament grade and GT7 live in an extended
 * rgba16float LUT. The canvas receives linear Display-P3 with 250-nit units. */
export const SURFACE_PRESENT_HDR_WGSL = /* wgsl */ `
${PRESENT_COMMON_WGSL}

@fragment
fn fs_hdr(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let scene = resolve_terminal_scene(position.xy);
  let encoded = clamp(
    vec3f(linear_to_logc(scene.r), linear_to_logc(scene.g), linear_to_logc(scene.b)),
    vec3f(0.0),
    vec3f(1.0)
  );
  let lut_size = f32(textureDimensions(display_lut).x);
  let uvw = (encoded * (lut_size - 1.0) + vec3f(0.5)) / lut_size;
  let graded = textureSampleLevel(display_lut, linear_sampler, uvw, 0.0).rgb;
  return vec4f(apply_display_finish(graded, position.xy, false), 1.0);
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
  readonly localExposure?: Readonly<LocalExposureSettings>;
  readonly localExposureLogMin?: number;
  readonly localExposureLogSpan?: number;
  readonly lensWeather?: Readonly<EffectiveLensWeather>;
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
  private readonly lensWeatherPipeline: PreparedRenderPipeline;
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
    profile: "sdr" | "hdr" = "sdr"
  ) {
    this.profile = profile;
    this.exposure = device.createBuffer({
      label: "Surface/present exposure",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(this.exposure, 0, new Float32Array([1, 0, 0, 0]));

    this.uniformBuffer = device.createBuffer({
      label: "Surface/present uber uniforms",
      size: PRESENT_UNIFORM_STRIDE * PRESENT_UNIFORM_SLOTS,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });

    this.zeroGlowTexture = device.createTexture({
      label: "Surface/present zero bloom",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.zeroGlowView = this.zeroGlowTexture.createView();

    const dirtSize = 256;
    this.defaultDirtTexture = device.createTexture({
      label: "Surface/present procedural lens dirt",
      size: [dirtSize, dirtSize],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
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
    this.dummyLocalExposureView = this.dummyLocalExposureTexture.createView({ dimension: "3d" });

    const lutSize = 32;
    this.lutTexture = device.createTexture({
      label: `Presentation/${profile} static display LUT`,
      size: [lutSize, lutSize, lutSize],
      dimension: "3d",
      format: profile === "hdr" ? "rgba16float" : "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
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
    this.layout = device.createBindGroupLayout({
      label: "Surface/present uber layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: PRESENT_UNIFORM_BYTES }
        },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
        {
          binding: 3,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: "float", viewDimension: "3d" }
        },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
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
      fragment: {
        module,
        entryPoint: fragEntry,
        constants: { ENABLE_LENS_WEATHER: 0 },
        targets: [{ format }]
      },
      primitive: { topology: "triangle-list" }
    });
    this.lensWeatherPipeline = new PreparedRenderPipeline(device, {
      label: `Surface/present ${profile} lens-weather`,
      layout: pipelineLayout,
      vertex: { module, entryPoint: "vs" },
      fragment: {
        module,
        entryPoint: fragEntry,
        constants: { ENABLE_LENS_WEATHER: 1 },
        targets: [{ format }]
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
      ...(debug ? [this.debugPipeline.prepare()] : [this.pipeline.prepare(), this.lensWeatherPipeline.prepare()]),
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
    leLogSpan: number,
    lensWeather?: Readonly<EffectiveLensWeather>
  ): number {
    const useScatter = hasGlow && bloomSettings.mode === "scatter";
    const bloomWeight = !hasGlow ? 0 : (bloomWeightOverride ?? bloomSettings.intensity);
    const bloomScatter = useScatter ? Math.min(1, Math.max(0, bloomWeight)) : 0;
    const dirtActive = hasGlow && bloomSettings.lensDirtIntensity > 1e-4;
    const lensWeatherActive = Boolean(lensWeather?.active);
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
    if (lensWeatherActive) {
      flags |= FLAG_LENS_WEATHER;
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
    f32[29] = lensWeatherActive ? lensWeather!.rainIntensity : 0;
    f32[30] = lensWeatherActive ? lensWeather!.fogIntensity : 0;
    f32[31] = lensWeatherActive ? lensWeather!.frostIntensity : 0;
    f32[32] = lensWeatherActive ? lensWeather!.timeSeconds : 0;
    f32[33] = lensWeatherActive ? lensWeather!.dropletScale : 1;
    f32[34] = lensWeatherActive ? lensWeather!.refractionStrength : 1;
    f32[35] = lensWeatherActive ? lensWeather!.slideSpeed : 1;
    f32[36] = lensWeatherActive ? lensWeather!.windTiltX : 0;
    f32[37] = lensWeatherActive ? lensWeather!.pitchSlide : 1;
    f32[38] = 0;
    f32[39] = 0;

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
        const lensWeather = !debug ? (dynamic?.lensWeather ?? postOptions?.lensWeather) : undefined;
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
          leLogSpan,
          lensWeather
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
        const activePipeline = debug
          ? this.debugPipeline
          : lensWeather?.active
            ? this.lensWeatherPipeline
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
    this.lutTexture.destroy();
    this.zeroGlowTexture.destroy();
    this.defaultDirtTexture.destroy();
    this.blueNoiseTexture.destroy();
    this.dummyLocalExposureTexture.destroy();
    this.exposure.destroy();
    this.uniformBuffer.destroy();
    this.bindings.clear();
    this.debugBindings.clear();
  }
}
