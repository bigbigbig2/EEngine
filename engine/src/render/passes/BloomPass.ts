import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { FrameGraph, type PassBuilder } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import type { BloomSettings } from "../post/PostProcessSettings.js";

const UNIFORM_STRIDE = 256;
const BLOOM_UNIFORM_BYTES = 32;
const MAX_BLOOM_LEVELS = 6; // Mip 0 (1/2) .. Mip 5 (1/64) -> 12 passes max per view
const SLOTS_PER_FRAME = 16;
const UNIFORM_RING_SLOTS = 64;
const LENS_FLARE_UNIFORM_BYTES = 48;

/**
 * Optical lens flare controls (UE5 / Jimenez / Takram-inspired camera-tracking optical ghosts & halo):
 * - Halo: chromatic aberration diffraction ring opposite bright unoccluded sources
 * - Ghosts: 6-element multi-coated symmetric optical bokeh reflections along the optical axis
 * - Glare: optional directional iris diffraction spikes (default 0.0 = zero artificial starbursts)
 * Consumes depth/cloud/fog-occluded HDR feature mips; strictly 0 pass / 0 VRAM when disabled.
 */
export interface LensFlareSettings {
  readonly enabled: boolean;
  readonly haloIntensity: number;
  readonly glareIntensity: number;
  readonly ghostIntensity: number;
  readonly haloRadius: number;
  readonly haloThickness: number;
  readonly chromaticAberration: number;
}

export const DEFAULT_LENS_FLARE_SETTINGS: Readonly<LensFlareSettings> = Object.freeze({
  enabled: false,
  haloIntensity: 0.32,
  glareIntensity: 0.0,
  ghostIntensity: 0.24,
  haloRadius: 0.38,
  haloThickness: 0.08,
  chromaticAberration: 0.0045
});

export function normalizeLensFlareSettings(
  current: Readonly<LensFlareSettings>,
  update: Partial<LensFlareSettings>
): Readonly<LensFlareSettings> {
  const clampVal = (v: number | undefined, fallback: number, lo: number, hi: number): number => {
    if (v === undefined || !Number.isFinite(v)) {
      return fallback;
    }
    return Math.max(lo, Math.min(hi, v));
  };
  return Object.freeze({
    enabled: update.enabled ?? current.enabled,
    haloIntensity: clampVal(update.haloIntensity, current.haloIntensity, 0, 3),
    glareIntensity: clampVal(update.glareIntensity, current.glareIntensity, 0, 3),
    ghostIntensity: clampVal(update.ghostIntensity, current.ghostIntensity, 0, 3),
    haloRadius: clampVal(update.haloRadius, current.haloRadius, 0.15, 0.75),
    haloThickness: clampVal(update.haloThickness, current.haloThickness, 0.04, 0.4),
    chromaticAberration: clampVal(update.chromaticAberration, current.chromaticAberration, 0, 0.06)
  });
}

const WGSL = /* wgsl */ `
struct BloomParams {
  width: u32,
  height: u32,
  threshold: f32,
  knee: f32,
  max_cap: f32,
  radius: f32,
  scatter_mode: u32,
  pad0: u32,
};

@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var output: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<uniform> params: BloomParams;
@group(0) @binding(3) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(4) var bloom_sampler: sampler;

const REC2020_LUMA: vec3f = vec3f(0.2627002, 0.6779981, 0.0593017);

fn sanitize_rgb(c: vec3f) -> vec3f {
  return select(vec3f(0.0), max(c, vec3f(0.0)), all(abs(c) <= vec3f(3.402823e38)));
}

fn load_clamped(tex: texture_2d<f32>, p: vec2i) -> vec3f {
  let d = vec2i(textureDimensions(tex));
  return sanitize_rgb(textureLoad(tex, clamp(p, vec2i(0), d - vec2i(1)), 0).rgb);
}

fn bloom_prefilter(c: vec3f, pre: f32) -> vec3f {
  let safe = sanitize_rgb(c);
  let s = safe / pre;
  let l = dot(s, REC2020_LUMA);
  if (l <= 1e-6) {
    return vec3f(0.0);
  }
  let threshold = params.threshold;
  let knee = max(params.knee, 1e-4);
  var contribution = 1.0;
  if (threshold > 1e-5) {
    let soft = clamp(l - threshold + knee, 0.0, 2.0 * knee);
    let curve = (soft * soft) / (4.0 * knee + 1e-5);
    let excess = max(curve, l - threshold);
    contribution = excess / max(l, 1e-5);
  }
  var mapped = s * contribution;
  // Smooth hue-preserving shoulder cap for extreme solar/firefly pixels.
  let mapped_l = dot(mapped, REC2020_LUMA);
  let cap = max(params.max_cap, 1.0);
  let shoulder = cap * 0.5;
  if (mapped_l > shoulder) {
    let over = mapped_l - shoulder;
    let soft_l = shoulder + (over * shoulder) / (over + shoulder);
    mapped *= soft_l / max(mapped_l, 1e-6);
  }
  return max(mapped, vec3f(0.0)) * pre;
}

fn karis_weight(rgb: vec3f, pre: f32) -> f32 {
  // Karis (2013) / Jimenez (2014) inverse-luminance weight in exposed units prevents sub-pixel firefly flicker.
  let luma = dot(max(rgb, vec3f(0.0)) / pre, REC2020_LUMA);
  return 1.0 / (1.0 + luma);
}

// Jimenez SIGGRAPH 2014 (Call of Duty: Advanced Warfare) 13-tap overlapping 5-box downsample + Karis Average.
@compute @workgroup_size(8, 8)
fn extract(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.width || id.y >= params.height) {
    return;
  }
  let pre = max(pre_exposure[0], 1e-6);
  let out_size = vec2f(f32(params.width), f32(params.height));
  let uv = (vec2f(id.xy) + vec2f(0.5)) / out_size;
  let d = 1.0 / max(vec2f(textureDimensions(source)), vec2f(1.0));

  // 13 bilinear taps forming 5 overlapping 2x2 sub-blocks (a..m)
  let a = bloom_prefilter(textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x, -2.0 * d.y), 0.0).rgb, pre);
  let b = bloom_prefilter(textureSampleLevel(source, bloom_sampler, uv + vec2f( 0.0,       -2.0 * d.y), 0.0).rgb, pre);
  let c = bloom_prefilter(textureSampleLevel(source, bloom_sampler, uv + vec2f( 2.0 * d.x, -2.0 * d.y), 0.0).rgb, pre);

  let d0 = bloom_prefilter(textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x,  0.0), 0.0).rgb, pre);
  let e = bloom_prefilter(textureSampleLevel(source, bloom_sampler, uv, 0.0).rgb, pre);
  let f = bloom_prefilter(textureSampleLevel(source, bloom_sampler, uv + vec2f( 2.0 * d.x,  0.0), 0.0).rgb, pre);

  let g = bloom_prefilter(textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x,  2.0 * d.y), 0.0).rgb, pre);
  let h = bloom_prefilter(textureSampleLevel(source, bloom_sampler, uv + vec2f( 0.0,        2.0 * d.y), 0.0).rgb, pre);
  let i = bloom_prefilter(textureSampleLevel(source, bloom_sampler, uv + vec2f( 2.0 * d.x,  2.0 * d.y), 0.0).rgb, pre);

  let j = bloom_prefilter(textureSampleLevel(source, bloom_sampler, uv + vec2f(-d.x, -d.y), 0.0).rgb, pre);
  let k = bloom_prefilter(textureSampleLevel(source, bloom_sampler, uv + vec2f( d.x, -d.y), 0.0).rgb, pre);
  let l = bloom_prefilter(textureSampleLevel(source, bloom_sampler, uv + vec2f(-d.x,  d.y), 0.0).rgb, pre);
  let m = bloom_prefilter(textureSampleLevel(source, bloom_sampler, uv + vec2f( d.x,  d.y), 0.0).rgb, pre);

  let g0 = (j + k + l + m) * 0.25;
  let g1 = (a + b + d0 + e) * 0.25;
  let g2 = (b + c + e + f) * 0.25;
  let g3 = (d0 + e + g + h) * 0.25;
  let g4 = (e + f + h + i) * 0.25;

  let kw0 = 0.5 * karis_weight(g0, pre);
  let kw1 = 0.125 * karis_weight(g1, pre);
  let kw2 = 0.125 * karis_weight(g2, pre);
  let kw3 = 0.125 * karis_weight(g3, pre);
  let kw4 = 0.125 * karis_weight(g4, pre);
  let w_sum = max(kw0 + kw1 + kw2 + kw3 + kw4, 1e-6);
  let result = (g0 * kw0 + g1 * kw1 + g2 * kw2 + g3 * kw3 + g4 * kw4) / w_sum;

  textureStore(output, vec2i(id.xy), vec4f(max(result, vec3f(0.0)), 1.0));
}

fn lens_feature_sample(c: vec3f, p: f32) -> vec3f {
  // Dedicated high-HDR lens flare extraction (ignores normal walls/clouds, preserves sun & bright lamps).
  let s = sanitize_rgb(c) / p;
  let l = dot(s, REC2020_LUMA);
  const THRESHOLD: f32 = 2.6;
  if (l <= THRESHOLD) {
    return vec3f(0.0);
  }
  const KNEE: f32 = 7.5;
  const CAP: f32 = 30.0;
  var mapped = s;
  if (l > KNEE) {
    let over = l - KNEE;
    let span = CAP - KNEE;
    let soft_l = KNEE + (over * span) / (over + span);
    mapped = s * (soft_l / max(l, 1e-6));
  }
  let excess = max(mapped - vec3f(THRESHOLD), vec3f(0.0));
  return excess * p;
}

@compute @workgroup_size(8, 8)
fn lens_feature(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.width || id.y >= params.height) {
    return;
  }
  let pre = max(pre_exposure[0], 1e-6);
  let out_size = vec2f(f32(params.width), f32(params.height));
  let src_texel = 1.0 / max(vec2f(textureDimensions(source)), vec2f(1.0));
  let uv = (vec2f(id.xy) + vec2f(0.5)) / out_size;
  let s0 = textureSampleLevel(source, bloom_sampler, uv + vec2f(-src_texel.x, -src_texel.y), 0.0).rgb;
  let s1 = textureSampleLevel(source, bloom_sampler, uv + vec2f(src_texel.x, -src_texel.y), 0.0).rgb;
  let s2 = textureSampleLevel(source, bloom_sampler, uv + vec2f(-src_texel.x, src_texel.y), 0.0).rgb;
  let s3 = textureSampleLevel(source, bloom_sampler, uv + vec2f(src_texel.x, src_texel.y), 0.0).rgb;
  let c =
    (lens_feature_sample(s0, pre) +
      lens_feature_sample(s1, pre) +
      lens_feature_sample(s2, pre) +
      lens_feature_sample(s3, pre)) *
    0.25;
  textureStore(output, vec2i(id.xy), vec4f(c, 1.0));
}

// Jimenez 2014 13-tap overlapping 5-box downsample across all pyramid levels (energy-preserving).
@compute @workgroup_size(8, 8)
fn downsample(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= params.width || id.y >= params.height) {
    return;
  }
  let source_size = max(vec2f(textureDimensions(source)), vec2f(1.0));
  let uv = (vec2f(id.xy) + vec2f(0.5)) / vec2f(f32(params.width), f32(params.height));
  let d = 1.0 / source_size;

  let a = textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x, -2.0 * d.y), 0.0).rgb;
  let b = textureSampleLevel(source, bloom_sampler, uv + vec2f( 0.0,       -2.0 * d.y), 0.0).rgb;
  let c = textureSampleLevel(source, bloom_sampler, uv + vec2f( 2.0 * d.x, -2.0 * d.y), 0.0).rgb;

  let d0 = textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x,  0.0), 0.0).rgb;
  let e = textureSampleLevel(source, bloom_sampler, uv, 0.0).rgb;
  let f = textureSampleLevel(source, bloom_sampler, uv + vec2f( 2.0 * d.x,  0.0), 0.0).rgb;

  let g = textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x,  2.0 * d.y), 0.0).rgb;
  let h = textureSampleLevel(source, bloom_sampler, uv + vec2f( 0.0,        2.0 * d.y), 0.0).rgb;
  let i = textureSampleLevel(source, bloom_sampler, uv + vec2f( 2.0 * d.x,  2.0 * d.y), 0.0).rgb;

  let j = textureSampleLevel(source, bloom_sampler, uv + vec2f(-d.x, -d.y), 0.0).rgb;
  let k = textureSampleLevel(source, bloom_sampler, uv + vec2f( d.x, -d.y), 0.0).rgb;
  let l = textureSampleLevel(source, bloom_sampler, uv + vec2f(-d.x,  d.y), 0.0).rgb;
  let m = textureSampleLevel(source, bloom_sampler, uv + vec2f( d.x,  d.y), 0.0).rgb;

  let result =
    e * 0.125 +
    (a + c + g + i) * 0.03125 +
    (b + d0 + f + h) * 0.0625 +
    (j + k + l + m) * 0.125;

  textureStore(output, vec2i(id.xy), vec4f(sanitize_rgb(result), 1.0));
}

@group(1) @binding(0) var low: texture_2d<f32>;
@group(1) @binding(1) var high: texture_2d<f32>;
@group(1) @binding(2) var up_output: texture_storage_2d<rgba16float, write>;
@group(1) @binding(3) var<uniform> up_params: BloomParams;
@group(1) @binding(4) var up_sampler: sampler;

// Jimenez 2014 progressive 3x3 Tent filter upsample with configurable radius & scatter energy conservation.
@compute @workgroup_size(8, 8)
fn upsample(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= up_params.width || id.y >= up_params.height) {
    return;
  }
  let p = vec2i(id.xy);
  let h = load_clamped(high, p);
  let uv = (vec2f(p) + vec2f(0.5)) / vec2f(f32(up_params.width), f32(up_params.height));
  let d = (1.0 / max(vec2f(textureDimensions(low)), vec2f(1.0))) * up_params.radius;

  let a = textureSampleLevel(low, up_sampler, uv + vec2f(-d.x, -d.y), 0.0).rgb;
  let b = textureSampleLevel(low, up_sampler, uv + vec2f( 0.0, -d.y), 0.0).rgb;
  let c = textureSampleLevel(low, up_sampler, uv + vec2f( d.x, -d.y), 0.0).rgb;

  let d0 = textureSampleLevel(low, up_sampler, uv + vec2f(-d.x,  0.0), 0.0).rgb;
  let e = textureSampleLevel(low, up_sampler, uv, 0.0).rgb;
  let f = textureSampleLevel(low, up_sampler, uv + vec2f( d.x,  0.0), 0.0).rgb;

  let g = textureSampleLevel(low, up_sampler, uv + vec2f(-d.x,  d.y), 0.0).rgb;
  let h0 = textureSampleLevel(low, up_sampler, uv + vec2f( 0.0,  d.y), 0.0).rgb;
  let i = textureSampleLevel(low, up_sampler, uv + vec2f( d.x,  d.y), 0.0).rgb;

  let tent = (e * 4.0 + (b + d0 + f + h0) * 2.0 + (a + c + g + i)) * (1.0 / 16.0);
  let safe_tent = sanitize_rgb(tent);
  let combined = select(h + safe_tent * 0.65, mix(h, safe_tent, 0.55), up_params.scatter_mode != 0u);
  textureStore(up_output, p, vec4f(max(combined, vec3f(0.0)), 1.0));
}

struct LensFlareParams {
  width: u32,
  height: u32,
  halo_intensity: f32,
  glare_intensity: f32,
  ghost_intensity: f32,
  halo_radius: f32,
  halo_thickness: f32,
  chromatic_aberration: f32,
  aspect: f32,
  pad0: f32,
  pad1: f32,
  pad2: f32,
};

@group(2) @binding(0) var lf_bloom: texture_2d<f32>;
@group(2) @binding(1) var lf_mip1: texture_2d<f32>;
@group(2) @binding(2) var lf_mip2: texture_2d<f32>;
@group(2) @binding(3) var lf_output: texture_storage_2d<rgba16float, write>;
@group(2) @binding(4) var<uniform> lf_params: LensFlareParams;
@group(2) @binding(5) var lf_sampler: sampler;
@group(2) @binding(6) var<storage, read> lf_pre_exposure: array<f32>;

fn lf_sample_chromatic(
  tex: texture_2d<f32>,
  uv: vec2f,
  dir: vec2f,
  aberr: f32
) -> vec3f {
  let uv_r = uv + dir * aberr;
  let uv_g = uv;
  let uv_b = uv - dir * aberr;
  let in_r = all(uv_r >= vec2f(0.0)) && all(uv_r <= vec2f(1.0));
  let in_g = all(uv_g >= vec2f(0.0)) && all(uv_g <= vec2f(1.0));
  let in_b = all(uv_b >= vec2f(0.0)) && all(uv_b <= vec2f(1.0));
  let r = select(0.0, textureSampleLevel(tex, lf_sampler, uv_r, 0.0).r, in_r);
  let g = select(0.0, textureSampleLevel(tex, lf_sampler, uv_g, 0.0).g, in_g);
  let b = select(0.0, textureSampleLevel(tex, lf_sampler, uv_b, 0.0).b, in_b);
  return max(vec3f(r, g, b), vec3f(0.0));
}

fn lf_screen_vignette(uv: vec2f) -> f32 {
  let d = length((uv - vec2f(0.5)) * 2.0);
  return smoothstep(1.38, 0.22, d);
}

@compute @workgroup_size(8, 8)
fn lens_flare(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= lf_params.width || id.y >= lf_params.height) {
    return;
  }
  let p = vec2i(id.xy);
  let base_bloom = textureLoad(lf_bloom, p, 0).rgb;
  let pre = max(lf_pre_exposure[0], 1e-6);
  let uv = (vec2f(p) + vec2f(0.5)) / vec2f(f32(lf_params.width), f32(lf_params.height));
  let aspect_v = vec2f(lf_params.aspect, 1.0);
  let inv_aspect = vec2f(1.0 / max(lf_params.aspect, 0.25), 1.0);
  let flip_uv = vec2f(1.0) - uv;
  let ghost_vec = vec2f(0.5) - flip_uv;
  let aberr = lf_params.chromatic_aberration;
  let diag_half = length(vec2f(0.5 * lf_params.aspect, 0.5));

  var flare = vec3f(0.0);

  // 1. Chromatic Aberration Diffraction Halo Ring (camera-tracking optical arc, smooth edge fade).
  if (lf_params.halo_intensity > 1e-4) {
    let radial_vec = ghost_vec * aspect_v;
    let radial_len = length(radial_vec);
    let halo_dir = select(vec2f(1.0, 0.0), radial_vec / max(radial_len, 1e-5), radial_len > 1e-5);
    let halo_tan = vec2f(-halo_dir.y, halo_dir.x);
    let band_half = lf_params.halo_thickness * 0.45;
    let r_offs = array<f32, 3>(-0.75, 0.0, 0.75);
    let r_w = array<f32, 3>(0.24, 0.52, 0.24);
    let t_offs = array<f32, 3>(-0.022, 0.0, 0.022);
    let t_w = array<f32, 3>(0.26, 0.48, 0.26);
    var halo_col = vec3f(0.0);
    for (var b = 0; b < 3; b++) {
      let r_cur = max(lf_params.halo_radius + r_offs[b] * band_half, 0.05);
      let s_base = flip_uv + halo_dir * r_cur * inv_aspect;
      let center_dist = length((vec2f(0.5) - s_base) * aspect_v) / max(diag_half, 0.5);
      let ring_w = pow(clamp(1.0 - center_dist * 0.88, 0.0, 1.0), 1.35) * r_w[b];
      for (var t = 0; t < 3; t++) {
        let s_uv = s_base + halo_tan * t_offs[t] * inv_aspect;
        halo_col +=
          lf_sample_chromatic(lf_mip2, s_uv, halo_dir * inv_aspect, aberr * 2.8) *
          (ring_w * t_w[t]);
      }
    }
    let edge_w = smoothstep(0.04, 0.18, radial_len) * lf_screen_vignette(uv);
    flare += halo_col * (edge_w * lf_params.halo_intensity * 1.25);
  }

  // 2. Multi-Coated Optical Lens Ghosts (6 soft bokeh elements along the optical axis).
  if (lf_params.ghost_intensity > 1e-4) {
    let disp_len = length(ghost_vec);
    let disp_dir = select(vec2f(1.0, 0.0), ghost_vec / max(disp_len, 1e-5), disp_len > 1e-5);
    let inv_scales = array<f32, 6>(-0.62, -1.18, -2.05, -3.45, 1.85, 0.72);
    let tints = array<vec3f, 6>(
      vec3f(0.84, 1.06, 1.20),
      vec3f(0.76, 1.12, 0.96),
      vec3f(1.08, 0.88, 1.16),
      vec3f(0.92, 1.10, 0.84),
      vec3f(1.16, 0.96, 0.76),
      vec3f(0.90, 0.88, 1.18)
    );
    let weights = array<f32, 6>(0.58, 0.96, 1.05, 0.76, 0.62, 0.56);
    var ghosts = vec3f(0.0);
    for (var i = 0; i < 6; i++) {
      let g_uv = vec2f(0.5) + ghost_vec * inv_scales[i];
      if (all(g_uv >= vec2f(0.0)) && all(g_uv <= vec2f(1.0))) {
        let g_dist = length((g_uv - vec2f(0.5)) * 1.38);
        let edge_fade = smoothstep(1.0, 0.15, g_dist);
        let w = pow(clamp(1.0 - g_dist, 0.0, 1.0), 1.55) * edge_fade * weights[i];
        ghosts += lf_sample_chromatic(lf_mip2, g_uv, disp_dir, aberr * 1.65) * tints[i] * w;
      }
    }
    flare += ghosts * (lf_params.ghost_intensity * 1.05 * lf_screen_vignette(uv));
  }

  // 3. Optional Iris Diffraction Glare (default glare_intensity == 0.0 -> zero artificial starburst spikes).
  if (lf_params.glare_intensity > 1e-4) {
    let axes = array<vec2f, 3>(
      vec2f(0.9659258, 0.2588190),
      vec2f(0.2588190, 0.9659258),
      vec2f(-0.7071068, 0.7071068)
    );
    var glare = vec3f(0.0);
    for (var a = 0; a < 3; a++) {
      let dir = axes[a] * inv_aspect;
      let disp_spec = dir * (aberr * 0.24);
      var core_decay = 0.85;
      for (var c = 1; c <= 4; c++) {
        let off = dir * (f32(c) * 0.0020);
        let tap_pos = lf_sample_chromatic(lf_mip1, uv + off, disp_spec, 1.0);
        let tap_neg = lf_sample_chromatic(lf_mip1, uv - off, -disp_spec, 1.0);
        glare += (tap_pos + tap_neg) * (vec3f(1.08, 1.00, 0.90) * core_decay * 0.22);
        core_decay *= 0.76;
      }
      var decay = 0.94;
      for (var s = 1; s <= 24; s++) {
        let sf = f32(s);
        let off = dir * (sf * 0.0048);
        let tip = sf / 24.0;
        let spectral = mix(vec3f(1.08, 0.99, 0.88), vec3f(0.78, 0.94, 1.16), tip);
        let tap_pos = lf_sample_chromatic(lf_mip2, uv + off, disp_spec, 1.0);
        let tap_neg = lf_sample_chromatic(lf_mip2, uv - off, -disp_spec, 1.0);
        glare += (tap_pos + tap_neg) * (spectral * decay);
        decay *= 0.905;
      }
    }
    flare += glare * (lf_params.glare_intensity * 0.23);
  }

  let flare_luma = dot(flare, REC2020_LUMA);
  let flare_cap = pre * 28.0;
  if (flare_luma > flare_cap * 0.5) {
    let over = flare_luma - flare_cap * 0.5;
    let soft_l = flare_cap * 0.5 + (over * flare_cap * 0.5) / (over + flare_cap * 0.5);
    flare *= soft_l / max(flare_luma, 1e-6);
  }

  textureStore(lf_output, p, vec4f(max(base_bloom + flare, vec3f(0.0)), 1.0));
}
`;

export interface BloomDynamicParams {
  readonly settings?: Readonly<BloomSettings>;
  readonly lensFlareSettings?: Readonly<LensFlareSettings>;
}

export interface BloomGraphInput {
  readonly scene: ResourceId;
  readonly preExposure: ResourceId;
  readonly width: number;
  readonly height: number;
  readonly enabled?: boolean;
  readonly lensFlareEnabled?: boolean;
  readonly settings?: Readonly<BloomSettings>;
  readonly lensFlareSettings?: Readonly<LensFlareSettings>;
  readonly bindDynamic?: BloomDynamicParams;
}

const FALLBACK_BLOOM_PARAMS = {
  threshold: 1.0,
  knee: 0.5,
  maxLuminanceCap: 6.0,
  radius: 1.0,
  mode: "scatter" as const
};

export class BloomPass {
  private readonly sampler: GPUSampler;
  private readonly extractLayout: GPUBindGroupLayout;
  private readonly downLayout: GPUBindGroupLayout;
  private readonly upLayout: GPUBindGroupLayout;
  private readonly lensFlareLayout: GPUBindGroupLayout;
  private readonly extractPipeline: PreparedComputePipeline;
  private readonly downPipeline: PreparedComputePipeline;
  private readonly upPipeline: PreparedComputePipeline;
  private readonly lensFeaturePipeline: PreparedComputePipeline;
  private readonly lensFlarePipeline: PreparedComputePipeline;
  private uniformBuffer: GPUBuffer | null = null;
  private uniformSlotCursor = 0;
  private readonly uniformScratch = new ArrayBuffer(BLOOM_UNIFORM_BYTES);
  private readonly uniformU32 = new Uint32Array(this.uniformScratch);
  private readonly uniformF32 = new Float32Array(this.uniformScratch);
  private lensFlareUniform: GPUBuffer | null = null;
  private readonly lensFlareScratch = new ArrayBuffer(LENS_FLARE_UNIFORM_BYTES);
  private readonly lensFlareU32 = new Uint32Array(this.lensFlareScratch);
  private readonly lensFlareF32 = new Float32Array(this.lensFlareScratch);
  private lensFlareSettings: Readonly<LensFlareSettings> = DEFAULT_LENS_FLARE_SETTINGS;
  private readonly bindGroups = new GpuBindGroupCache();

  constructor(private readonly device: GPUDevice) {
    this.sampler = device.createSampler({
      label: "Bloom/linear clamp",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    const module = device.createShaderModule({ label: "Bloom Jimenez 13-tap core", code: WGSL });
    this.extractLayout = device.createBindGroupLayout({
      label: "Bloom/extract layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: BLOOM_UNIFORM_BYTES }
        },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
      ]
    });
    this.downLayout = device.createBindGroupLayout({
      label: "Bloom/downsample layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: BLOOM_UNIFORM_BYTES }
        },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
      ]
    });
    this.upLayout = device.createBindGroupLayout({
      label: "Bloom/upsample layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        },
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: BLOOM_UNIFORM_BYTES }
        },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } }
      ]
    });
    const emptyLayout = device.createBindGroupLayout({ label: "Bloom/empty layout", entries: [] });
    this.lensFlareLayout = device.createBindGroupLayout({
      label: "Bloom/lens flare layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        },
        {
          binding: 4,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", minBindingSize: LENS_FLARE_UNIFORM_BYTES }
        },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
      ]
    });
    this.extractPipeline = new PreparedComputePipeline(device, {
      label: "Bloom/extract 13-tap Karis",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.extractLayout] }),
      compute: { module, entryPoint: "extract" }
    });
    this.downPipeline = new PreparedComputePipeline(device, {
      label: "Bloom/downsample 13-tap",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.downLayout] }),
      compute: { module, entryPoint: "downsample" }
    });
    this.upPipeline = new PreparedComputePipeline(device, {
      label: "Bloom/upsample tent",
      layout: device.createPipelineLayout({ bindGroupLayouts: [emptyLayout, this.upLayout] }),
      compute: { module, entryPoint: "upsample" }
    });
    this.lensFeaturePipeline = new PreparedComputePipeline(device, {
      label: "Bloom/lens feature",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.extractLayout] }),
      compute: { module, entryPoint: "lens_feature" }
    });
    this.lensFlarePipeline = new PreparedComputePipeline(device, {
      label: "Bloom/lens flare",
      layout: device.createPipelineLayout({
        bindGroupLayouts: [emptyLayout, emptyLayout, this.lensFlareLayout]
      }),
      compute: { module, entryPoint: "lens_flare" }
    });
  }

  get lensFlare(): Readonly<LensFlareSettings> {
    return this.lensFlareSettings;
  }

  setLensFlare(update: Partial<LensFlareSettings>): Readonly<LensFlareSettings> {
    this.lensFlareSettings = normalizeLensFlareSettings(this.lensFlareSettings, update);
    return this.lensFlareSettings;
  }

  async preparePipelines(): Promise<void> {
    await Promise.all([
      this.extractPipeline.prepare(),
      this.downPipeline.prepare(),
      this.upPipeline.prepare(),
      this.lensFeaturePipeline.prepare(),
      this.lensFlarePipeline.prepare()
    ]);
  }

  private obtainLensFlareUniform(): GPUBuffer {
    if (!this.lensFlareUniform) {
      this.lensFlareUniform = this.device.createBuffer({
        label: "Bloom/lens flare params",
        size: LENS_FLARE_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
    }
    return this.lensFlareUniform;
  }

  private obtainUniformBuffer(): GPUBuffer {
    if (!this.uniformBuffer) {
      this.uniformBuffer = this.device.createBuffer({
        label: "Bloom/params ring",
        size: UNIFORM_RING_SLOTS * UNIFORM_STRIDE,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
    }
    return this.uniformBuffer;
  }

  private writeBloomUniformSlot(
    width: number,
    height: number,
    threshold: number,
    knee: number,
    maxCap: number,
    radius: number,
    scatterMode: boolean
  ): { buffer: GPUBuffer; offset: number } {
    const buffer = this.obtainUniformBuffer();
    const slot = this.uniformSlotCursor;
    this.uniformSlotCursor = (this.uniformSlotCursor + 1) % UNIFORM_RING_SLOTS;
    const offset = slot * UNIFORM_STRIDE;
    this.uniformU32[0] = width >>> 0;
    this.uniformU32[1] = height >>> 0;
    this.uniformF32[2] = threshold;
    this.uniformF32[3] = knee;
    this.uniformF32[4] = maxCap;
    this.uniformF32[5] = radius;
    this.uniformU32[6] = scatterMode ? 1 : 0;
    this.uniformU32[7] = 0;
    this.device.queue.writeBuffer(buffer, offset, this.uniformScratch);
    return { buffer, offset };
  }

  /** Produces half-resolution pre-exposed glow (`Bloom/up0`), or `null` when disabled (A5: 0 Pass / 0 B). */
  addToGraph(graph: FrameGraph, input: BloomGraphInput): ResourceId | null {
    const settings = input.settings ?? FALLBACK_BLOOM_PARAMS;
    if (input.enabled === false || (input.settings !== undefined && !input.settings.enabled)) {
      return null;
    }
    const baseWidth = input.width;
    const baseHeight = input.height;
    const levels: ResourceId[] = [];
    const extent = (level: number): readonly [number, number] => [
      Math.max(1, baseWidth >> level),
      Math.max(1, baseHeight >> level)
    ];
    const make = (node: PassBuilder, label: string, level: number): ResourceId =>
      node.create(label, {
        kind: "transient_texture",
        width: extent(level)[0],
        height: extent(level)[1],
        format: "rgba16float",
        domain: "output-full",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      });

    // Determine pyramid depth dynamically up to 6 levels (1/2 .. 1/64) while keeping >= 2x2 smallest mip
    let mipCount = 2;
    for (let l = 2; l <= MAX_BLOOM_LEVELS; l++) {
      const [w, h] = extent(l);
      if (w < 2 && h < 2) {
        break;
      }
      mipCount = l;
    }
    const resolveParams = (bound: unknown) => {
      const dyn = input.bindDynamic ? (bound as BloomDynamicParams | undefined) : undefined;
      const active = dyn?.settings ?? input.settings ?? FALLBACK_BLOOM_PARAMS;
      return {
        scatterMode: active.mode === "scatter",
        threshold: active.threshold,
        knee: active.knee,
        maxCap: active.maxLuminanceCap,
        radius: active.radius,
        lensFlare: dyn?.lensFlareSettings ?? input.lensFlareSettings ?? this.lensFlareSettings
      };
    };
    const makeUniformEntry = (buffer: GPUBuffer) => ({
      buffer,
      offset: 0,
      size: BLOOM_UNIFORM_BYTES
    });

    let extract = -1;
    const extractW = extent(1)[0];
    const extractH = extent(1)[1];
    const first = graph.add(
      "Bloom/extract threshold",
      input.bindDynamic ?? {},
      (data, res, ctx) => {
        const command = ctx.encoder as GPUCommandContext;
        const p = resolveParams(data);
        const { buffer, offset: dynOff } = this.writeBloomUniformSlot(
          extractW,
          extractH,
          p.threshold,
          p.knee,
          p.maxCap,
          p.radius,
          p.scatterMode
        );
        const group = this.bindGroups.create(this.device, {
          layout: this.extractLayout,
          entries: [
            { binding: 0, resource: resolveTextureView(res.get(input.scene)) },
            { binding: 1, resource: resolveTextureView(res.get(extract)) },
            { binding: 2, resource: makeUniformEntry(buffer) },
            { binding: 3, resource: { buffer: res.get(input.preExposure) as GPUBuffer } },
            { binding: 4, resource: this.sampler }
          ]
        });
        const pass = beginNativeComputePass(command, 167, { label: "Bloom/extract threshold" });
        pass.setPipeline(this.extractPipeline.requirePrepared());
        pass.setBindGroup(0, group, [dynOff]);
        pass.dispatchWorkgroups(Math.ceil(extractW / 8), Math.ceil(extractH / 8));
        pass.end();
      }
    );
    extract = make(first, "Bloom/mip0", 1);
    first.read(input.scene);
    first.read(input.preExposure);
    levels.push(extract);

    for (let level = 2; level <= mipCount; level++) {
      const source = levels[level - 2]!;
      const [downW, downH] = extent(level);
      let output = -1;
      const node = graph.add(
        `Bloom/downsample ${level - 1}`,
        input.bindDynamic ?? {},
        (data, res, ctx) => {
          const command = ctx.encoder as GPUCommandContext;
          const p = resolveParams(data);
          const { buffer, offset: dynOff } = this.writeBloomUniformSlot(
            downW,
            downH,
            p.threshold,
            p.knee,
            p.maxCap,
            p.radius,
            p.scatterMode
          );
          const group = this.bindGroups.create(this.device, {
            layout: this.downLayout,
            entries: [
              { binding: 0, resource: resolveTextureView(res.get(source)) },
              { binding: 1, resource: resolveTextureView(res.get(output)) },
              { binding: 2, resource: makeUniformEntry(buffer) },
              { binding: 4, resource: this.sampler }
            ]
          });
          const pass = beginNativeComputePass(command, 168, {
            label: `Bloom/downsample ${level - 1}`
          });
          pass.setPipeline(this.downPipeline.requirePrepared());
          pass.setBindGroup(0, group, [dynOff]);
          pass.dispatchWorkgroups(Math.ceil(downW / 8), Math.ceil(downH / 8));
          pass.end();
        }
      );
      output = make(node, `Bloom/mip${level - 1}`, level);
      node.read(source);
      levels.push(output);
    }

    for (let level = mipCount - 2; level >= 0; level--) {
      const low = levels[level + 1]!;
      const high = levels[level]!;
      const targetLevel = level + 1;
      const [upW, upH] = extent(targetLevel);
      let output = -1;
      const node = graph.add(
        `Bloom/upsample ${level}`,
        input.bindDynamic ?? {},
        (data, res, ctx) => {
          const command = ctx.encoder as GPUCommandContext;
          const p = resolveParams(data);
          const { buffer, offset: dynOff } = this.writeBloomUniformSlot(
            upW,
            upH,
            p.threshold,
            p.knee,
            p.maxCap,
            p.radius,
            p.scatterMode
          );
          const group = this.bindGroups.create(this.device, {
            layout: this.upLayout,
            entries: [
              { binding: 0, resource: resolveTextureView(res.get(low)) },
              { binding: 1, resource: resolveTextureView(res.get(high)) },
              { binding: 2, resource: resolveTextureView(res.get(output)) },
              { binding: 3, resource: makeUniformEntry(buffer) },
              { binding: 4, resource: this.sampler }
            ]
          });
          const pass = beginNativeComputePass(command, 169, {
            label: `Bloom/upsample ${level}`
          });
          pass.setPipeline(this.upPipeline.requirePrepared());
          pass.setBindGroup(1, group, [dynOff]);
          pass.dispatchWorkgroups(Math.ceil(upW / 8), Math.ceil(upH / 8));
          pass.end();
        }
      );
      output = make(node, `Bloom/up${level}`, targetLevel);
      node.read(low);
      node.read(high);
      levels[level] = output;
    }

    const initialLf = input.lensFlareSettings ?? this.lensFlareSettings;
    const flareActive = input.lensFlareEnabled === true || initialLf.enabled;
    if (flareActive) {
      const bloomOut = levels[0]!;
      const [feat1W, feat1H] = extent(2);
      const [feat2W, feat2H] = extent(3);
      const [lfW, lfH] = extent(1);

      let lfFeat1 = -1;
      const featNode = graph.add(
        "Bloom/lens feature",
        input.bindDynamic ?? {},
        (data, res, ctx) => {
          const command = ctx.encoder as GPUCommandContext;
          const p = resolveParams(data);
          const { buffer, offset: dynOff } = this.writeBloomUniformSlot(
            feat1W,
            feat1H,
            p.threshold,
            p.knee,
            p.maxCap,
            p.radius,
            p.scatterMode
          );
          const group = this.bindGroups.create(this.device, {
            layout: this.extractLayout,
            entries: [
              { binding: 0, resource: resolveTextureView(res.get(input.scene)) },
              { binding: 1, resource: resolveTextureView(res.get(lfFeat1)) },
              { binding: 2, resource: makeUniformEntry(buffer) },
              { binding: 3, resource: { buffer: res.get(input.preExposure) as GPUBuffer } },
              { binding: 4, resource: this.sampler }
            ]
          });
          const pass = beginNativeComputePass(command, 169, { label: "Bloom/lens feature" });
          pass.setPipeline(this.lensFeaturePipeline.requirePrepared());
          pass.setBindGroup(0, group, [dynOff]);
          pass.dispatchWorkgroups(Math.ceil(feat1W / 8), Math.ceil(feat1H / 8));
          pass.end();
        }
      );
      lfFeat1 = make(featNode, "Bloom/lens_feat1", 2);
      featNode.read(input.scene);
      featNode.read(input.preExposure);

      let lfFeat2 = -1;
      const feat2Node = graph.add(
        "Bloom/lens feature blur",
        input.bindDynamic ?? {},
        (data, res, ctx) => {
          const command = ctx.encoder as GPUCommandContext;
          const p = resolveParams(data);
          const { buffer, offset: dynOff } = this.writeBloomUniformSlot(
            feat2W,
            feat2H,
            p.threshold,
            p.knee,
            p.maxCap,
            p.radius,
            p.scatterMode
          );
          const group = this.bindGroups.create(this.device, {
            layout: this.downLayout,
            entries: [
              { binding: 0, resource: resolveTextureView(res.get(lfFeat1)) },
              { binding: 1, resource: resolveTextureView(res.get(lfFeat2)) },
              { binding: 2, resource: makeUniformEntry(buffer) },
              { binding: 4, resource: this.sampler }
            ]
          });
          const pass = beginNativeComputePass(command, 169, { label: "Bloom/lens feature blur" });
          pass.setPipeline(this.downPipeline.requirePrepared());
          pass.setBindGroup(0, group, [dynOff]);
          pass.dispatchWorkgroups(Math.ceil(feat2W / 8), Math.ceil(feat2H / 8));
          pass.end();
        }
      );
      lfFeat2 = make(feat2Node, "Bloom/lens_feat2", 3);
      feat2Node.read(lfFeat1);

      let flareOutput = -1;
      const flareNode = graph.add(
        "Bloom/lens flare",
        input.bindDynamic ?? {},
        (data, res, ctx) => {
          const command = ctx.encoder as GPUCommandContext;
          const lfSettings = resolveParams(data).lensFlare;
          this.lensFlareU32[0] = lfW >>> 0;
          this.lensFlareU32[1] = lfH >>> 0;
          this.lensFlareF32[2] = lfSettings.haloIntensity;
          this.lensFlareF32[3] = lfSettings.glareIntensity;
          this.lensFlareF32[4] = lfSettings.ghostIntensity;
          this.lensFlareF32[5] = lfSettings.haloRadius;
          this.lensFlareF32[6] = lfSettings.haloThickness;
          this.lensFlareF32[7] = lfSettings.chromaticAberration;
          this.lensFlareF32[8] = lfW / Math.max(lfH, 1);
          this.lensFlareF32[9] = 0;
          this.lensFlareF32[10] = 0;
          this.lensFlareF32[11] = 0;
          const lensFlareUniform = this.obtainLensFlareUniform();
          command.writeBuffer(
            lensFlareUniform,
            0,
            this.lensFlareScratch,
            0,
            LENS_FLARE_UNIFORM_BYTES
          );
          const group = this.bindGroups.create(this.device, {
            layout: this.lensFlareLayout,
            entries: [
              { binding: 0, resource: resolveTextureView(res.get(bloomOut)) },
              { binding: 1, resource: resolveTextureView(res.get(lfFeat1)) },
              { binding: 2, resource: resolveTextureView(res.get(lfFeat2)) },
              { binding: 3, resource: resolveTextureView(res.get(flareOutput)) },
              { binding: 4, resource: { buffer: lensFlareUniform } },
              { binding: 5, resource: this.sampler },
              { binding: 6, resource: { buffer: res.get(input.preExposure) as GPUBuffer } }
            ]
          });
          const pass = beginNativeComputePass(command, 169, { label: "Bloom/lens flare" });
          pass.setPipeline(this.lensFlarePipeline.requirePrepared());
          pass.setBindGroup(2, group);
          pass.dispatchWorkgroups(Math.ceil(lfW / 8), Math.ceil(lfH / 8));
          pass.end();
        }
      );
      flareOutput = make(flareNode, "Bloom/up0_lens", 1);
      flareNode.read(bloomOut);
      flareNode.read(lfFeat1);
      flareNode.read(lfFeat2);
      flareNode.read(input.preExposure);
      return flareOutput;
    }

    return levels[0]!;
  }

  destroy(): void {
    this.uniformBuffer?.destroy();
    this.uniformBuffer = null;
    this.lensFlareUniform?.destroy();
    this.lensFlareUniform = null;
    this.bindGroups.clear();
  }
}

export const BLOOM_WGSL = WGSL;
export const BLOOM_MAX_PASS_SLOTS = SLOTS_PER_FRAME;
