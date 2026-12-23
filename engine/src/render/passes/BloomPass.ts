import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { FrameGraph, type PassBuilder } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import {
  estimateTextureBytes,
  type ResourceAccounting,
  type ResourceHandle
} from "../../gpu/ResourceAccounting.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import type { BloomSettings } from "../post/PostProcessSettings.js";

const UNIFORM_STRIDE = 256;
const BLOOM_UNIFORM_BYTES = 32;
const MAX_BLOOM_LEVELS = 6; // Mip 0 (1/2) .. Mip 5 (1/64) -> 2 compute passes (SPD downsample + 4-tap tent upsample)
const SLOTS_PER_FRAME = 16;
const UNIFORM_RING_SLOTS = 256;
const LENS_FLARE_UNIFORM_BYTES = 48;

const BLOOM_MIP_VIEW_DESCS: readonly GPUTextureViewDescriptor[] = Array.from(
  { length: MAX_BLOOM_LEVELS },
  (_, mip) =>
    Object.freeze({
      dimension: "2d" as const,
      baseMipLevel: mip,
      mipLevelCount: 1,
      baseArrayLayer: 0,
      arrayLayerCount: 1
    })
);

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
  mip_count: u32,
};

@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var output: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<uniform> params: BloomParams;
@group(0) @binding(3) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(4) var bloom_sampler: sampler;
@group(0) @binding(5) var output_mip1: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var output_mip2: texture_storage_2d<rgba16float, write>;

const REC2020_LUMA: vec3f = vec3f(0.2627002, 0.6779981, 0.0593017);

fn sanitize_rgb(c: vec3f) -> vec3f {
  return select(vec3f(0.0), max(c, vec3f(0.0)), all(abs(c) <= vec3f(3.402823e38)));
}

fn load_clamped(tex: texture_2d<f32>, p: vec2i) -> vec3f {
  let d = vec2i(textureDimensions(tex));
  return sanitize_rgb(textureLoad(tex, clamp(p, vec2i(0), d - vec2i(1)), 0).rgb);
}

fn pack_rgb16(c: vec3f) -> vec2u {
  let clamped = clamp(c, vec3f(0.0), vec3f(65000.0));
  return vec2u(pack2x16float(clamped.xy), pack2x16float(vec2f(clamped.z, 0.0)));
}

fn unpack_rgb16(p: vec2u) -> vec3f {
  let xy = unpack2x16float(p.x);
  let zw = unpack2x16float(p.y);
  return vec3f(xy.x, xy.y, zw.x);
}

// Source HDR is already stored in pre-exposed photographic units (L * pre_exposure ≈ L * adapted_exposure,
// where 0.18 = middle gray and 1.0 = reference white). Thresholding directly in exposed space makes Bloom
// exposure-invariant across physical daylight and dark interiors with zero shadow black-level lift.
fn bloom_prefilter_exposed(c: vec3f) -> vec3f {
  let s = sanitize_rgb(c);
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
  return max(mapped, vec3f(0.0));
}

fn karis_weight(rgb: vec3f, pre: f32) -> f32 {
  // Karis (2013) / Jimenez (2014) inverse-luminance weight in exposed units prevents sub-pixel firefly flicker.
  let luma = dot(max(rgb, vec3f(0.0)) / pre, REC2020_LUMA);
  return 1.0 / (1.0 + luma);
}

// V2-W2 (W2-F): Lean @workgroup_size(8, 8) SPD Jimenez 13-tap Karis extract + mip 0..2 fused LDS reduction.
// Relies on hardware L1 texture cache for the 13 overlapping taps (zero pack/unpack ALU, 1 KiB LDS)
// and emits mip 0 (8x8), mip 1 (4x4), mip 2 (2x2) in a single dispatch (<= 3 storage textures, WebGPU Core).
var<workgroup> wg_extract: array<vec3f, 64>;

@compute @workgroup_size(8, 8)
fn spd_extract_3(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(global_invocation_id) id: vec3u
) {
  let _pre_keep = pre_exposure[0];
  let out_size = max(vec2f(f32(params.width), f32(params.height)), vec2f(1.0));
  let uv = (vec2f(id.xy) + vec2f(0.5)) / out_size;
  let d = 1.0 / max(vec2f(textureDimensions(source)), vec2f(1.0));

  let a = bloom_prefilter_exposed(textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x, -2.0 * d.y), 0.0).rgb);
  let b = bloom_prefilter_exposed(textureSampleLevel(source, bloom_sampler, uv + vec2f( 0.0,       -2.0 * d.y), 0.0).rgb);
  let c = bloom_prefilter_exposed(textureSampleLevel(source, bloom_sampler, uv + vec2f( 2.0 * d.x, -2.0 * d.y), 0.0).rgb);

  let d0 = bloom_prefilter_exposed(textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x,  0.0), 0.0).rgb);
  let e = bloom_prefilter_exposed(textureSampleLevel(source, bloom_sampler, uv, 0.0).rgb);
  let f = bloom_prefilter_exposed(textureSampleLevel(source, bloom_sampler, uv + vec2f( 2.0 * d.x,  0.0), 0.0).rgb);

  let g = bloom_prefilter_exposed(textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x,  2.0 * d.y), 0.0).rgb);
  let h = bloom_prefilter_exposed(textureSampleLevel(source, bloom_sampler, uv + vec2f( 0.0,        2.0 * d.y), 0.0).rgb);
  let i = bloom_prefilter_exposed(textureSampleLevel(source, bloom_sampler, uv + vec2f( 2.0 * d.x,  2.0 * d.y), 0.0).rgb);

  let j = bloom_prefilter_exposed(textureSampleLevel(source, bloom_sampler, uv + vec2f(-d.x, -d.y), 0.0).rgb);
  let k = bloom_prefilter_exposed(textureSampleLevel(source, bloom_sampler, uv + vec2f( d.x, -d.y), 0.0).rgb);
  let l = bloom_prefilter_exposed(textureSampleLevel(source, bloom_sampler, uv + vec2f(-d.x,  d.y), 0.0).rgb);
  let m = bloom_prefilter_exposed(textureSampleLevel(source, bloom_sampler, uv + vec2f( d.x,  d.y), 0.0).rgb);

  let g0 = (j + k + l + m) * 0.25;
  let g1 = (a + b + d0 + e) * 0.25;
  let g2 = (b + c + e + f) * 0.25;
  let g3 = (d0 + e + g + h) * 0.25;
  let g4 = (e + f + h + i) * 0.25;

  let kw0 = 0.5 * karis_weight(g0, 1.0);
  let kw1 = 0.125 * karis_weight(g1, 1.0);
  let kw2 = 0.125 * karis_weight(g2, 1.0);
  let kw3 = 0.125 * karis_weight(g3, 1.0);
  let kw4 = 0.125 * karis_weight(g4, 1.0);
  let w_sum = max(kw0 + kw1 + kw2 + kw3 + kw4, 1e-6);
  let m0_val = clamp((g0 * kw0 + g1 * kw1 + g2 * kw2 + g3 * kw3 + g4 * kw4) / w_sum, vec3f(0.0), vec3f(65504.0)) + vec3f(_pre_keep * 0.0);

  if (id.x < params.width && id.y < params.height) {
    textureStore(output, vec2i(id.xy), vec4f(m0_val, 1.0));
  }

  let lidx = local_id.y * 8u + local_id.x;
  wg_extract[lidx] = m0_val;
  workgroupBarrier();

  if (params.mip_count > 1u) {
    var m1 = vec3f(0.0);
    if (lidx < 16u) {
      let x1 = lidx & 3u;
      let y1 = lidx >> 2u;
      let base = (y1 * 2u) * 8u + (x1 * 2u);
      m1 = (wg_extract[base] + wg_extract[base + 1u] + wg_extract[base + 8u] + wg_extract[base + 9u]) * 0.25;
      let p1 = group_id.xy * 4u + vec2u(x1, y1);
      let m1_dims = max(vec2u(1u), vec2u(params.width, params.height) >> vec2u(1u));
      if (p1.x < m1_dims.x && p1.y < m1_dims.y) {
        textureStore(output_mip1, vec2i(p1), vec4f(m1, 1.0));
      }
    }
    workgroupBarrier();
    if (lidx < 16u) {
      wg_extract[lidx] = m1;
    }
    workgroupBarrier();

    if (params.mip_count > 2u && lidx < 4u) {
      let x2 = lidx & 1u;
      let y2 = lidx >> 1u;
      let base = (y2 * 2u) * 4u + (x2 * 2u);
      let m2 = (wg_extract[base] + wg_extract[base + 1u] + wg_extract[base + 4u] + wg_extract[base + 5u]) * 0.25;
      let p2 = group_id.xy * 2u + vec2u(x2, y2);
      let m2_dims = max(vec2u(1u), vec2u(params.width, params.height) >> vec2u(2u));
      if (p2.x < m2_dims.x && p2.y < m2_dims.y) {
        textureStore(output_mip2, vec2i(p2), vec4f(m2, 1.0));
      }
    }
  }
}

var<workgroup> wg_down: array<vec3f, 64>;

// SPD stage 2: Jimenez 13-tap downsample from mip 2 into mip 3 + LDS fused reduction to mip 4 & mip 5.
@compute @workgroup_size(8, 8)
fn spd_down_3(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(global_invocation_id) id: vec3u
) {
  let source_size = max(vec2f(textureDimensions(source)), vec2f(1.0));
  let uv = (vec2f(id.xy) + vec2f(0.5)) / max(vec2f(f32(params.width), f32(params.height)), vec2f(1.0));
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

  let m3 = sanitize_rgb(
    e * 0.125 +
    (a + c + g + i) * 0.03125 +
    (b + d0 + f + h) * 0.0625 +
    (j + k + l + m) * 0.125
  );

  if (id.x < params.width && id.y < params.height) {
    textureStore(output, vec2i(id.xy), vec4f(m3, 1.0));
  }

  let lidx = local_id.y * 8u + local_id.x;
  wg_down[lidx] = m3;
  workgroupBarrier();

  if (params.mip_count > 1u) {
    var m4 = vec3f(0.0);
    if (lidx < 16u) {
      let x1 = lidx & 3u;
      let y1 = lidx >> 2u;
      let base = (y1 * 2u) * 8u + (x1 * 2u);
      m4 = (wg_down[base] + wg_down[base + 1u] + wg_down[base + 8u] + wg_down[base + 9u]) * 0.25;
      let p1 = group_id.xy * 4u + vec2u(x1, y1);
      let m1_dims = max(vec2u(1u), vec2u(params.width, params.height) >> vec2u(1u));
      if (p1.x < m1_dims.x && p1.y < m1_dims.y) {
        textureStore(output_mip1, vec2i(p1), vec4f(m4, 1.0));
      }
    }
    workgroupBarrier();
    if (lidx < 16u) {
      wg_down[lidx] = m4;
    }
    workgroupBarrier();

    if (params.mip_count > 2u && lidx < 4u) {
      let x2 = lidx & 1u;
      let y2 = lidx >> 1u;
      let base = (y2 * 2u) * 4u + (x2 * 2u);
      let m5 = (wg_down[base] + wg_down[base + 1u] + wg_down[base + 4u] + wg_down[base + 5u]) * 0.25;
      let p2 = group_id.xy * 2u + vec2u(x2, y2);
      let m2_dims = max(vec2u(1u), vec2u(params.width, params.height) >> vec2u(2u));
      if (p2.x < m2_dims.x && p2.y < m2_dims.y) {
        textureStore(output_mip2, vec2i(p2), vec4f(m5, 1.0));
      }
    }
  }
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

// V2-W2 (W2-F): 4-tap hardware-bilinear 3x3 tent filter upsample (mathematically exact [1 2 1; 2 4 2; 1 2 1]/16
// at radius = 1.0 with 2.25x fewer texture fetches than 9-tap naive tent).
@compute @workgroup_size(8, 8)
fn upsample(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= up_params.width || id.y >= up_params.height) {
    return;
  }
  let p = vec2i(id.xy);
  let h = load_clamped(high, p);
  let uv = (vec2f(p) + vec2f(0.5)) / vec2f(f32(up_params.width), f32(up_params.height));
  let d = (0.5 / max(vec2f(textureDimensions(low)), vec2f(1.0))) * up_params.radius;

  let t0 = textureSampleLevel(low, up_sampler, uv + vec2f(-d.x, -d.y), 0.0).rgb;
  let t1 = textureSampleLevel(low, up_sampler, uv + vec2f( d.x, -d.y), 0.0).rgb;
  let t2 = textureSampleLevel(low, up_sampler, uv + vec2f(-d.x,  d.y), 0.0).rgb;
  let t3 = textureSampleLevel(low, up_sampler, uv + vec2f( d.x,  d.y), 0.0).rgb;

  let safe_tent = sanitize_rgb((t0 + t1 + t2 + t3) * 0.25);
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
  private readonly spdExtractLayout: GPUBindGroupLayout;
  private readonly spdDownLayout: GPUBindGroupLayout;
  private readonly extractLayout: GPUBindGroupLayout;
  private readonly downLayout: GPUBindGroupLayout;
  private readonly upLayout: GPUBindGroupLayout;
  private readonly lensFlareLayout: GPUBindGroupLayout;
  private readonly spdExtractPipeline: PreparedComputePipeline;
  private readonly spdDownPipeline: PreparedComputePipeline;
  private readonly downPipeline: PreparedComputePipeline;
  private readonly upPipeline: PreparedComputePipeline;
  private readonly lensFeaturePipeline: PreparedComputePipeline;
  private readonly lensFlarePipeline: PreparedComputePipeline;
  private dummyStorageTex: GPUTexture | null = null;
  private dummyStorageView: GPUTextureView | null = null;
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
  private readonly handles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {
    this.sampler = device.createSampler({
      label: "Bloom/linear clamp",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    const module = device.createShaderModule({ label: "Bloom SPD Jimenez core", code: WGSL });
    this.spdExtractLayout = device.createBindGroupLayout({
      label: "Bloom/SPD extract layout",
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
        { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        },
        {
          binding: 6,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        }
      ]
    });
    this.spdDownLayout = device.createBindGroupLayout({
      label: "Bloom/SPD down layout",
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
        { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        },
        {
          binding: 6,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        }
      ]
    });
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
    this.spdExtractPipeline = new PreparedComputePipeline(device, {
      label: "Bloom/SPD extract 3-mip Karis",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.spdExtractLayout] }),
      compute: { module, entryPoint: "spd_extract_3" }
    });
    this.spdDownPipeline = new PreparedComputePipeline(device, {
      label: "Bloom/SPD downsample 3-mip",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.spdDownLayout] }),
      compute: { module, entryPoint: "spd_down_3" }
    });
    this.downPipeline = new PreparedComputePipeline(device, {
      label: "Bloom/downsample 13-tap",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.downLayout] }),
      compute: { module, entryPoint: "downsample" }
    });
    this.upPipeline = new PreparedComputePipeline(device, {
      label: "Bloom/upsample 4-tap tent",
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
    const wasEnabled = this.lensFlareSettings.enabled;
    this.lensFlareSettings = normalizeLensFlareSettings(this.lensFlareSettings, update);
    if (!wasEnabled && this.lensFlareSettings.enabled) {
      void this.preparePipelines(true).catch(() => undefined);
    }
    return this.lensFlareSettings;
  }

  async preparePipelines(includeLensFlare = this.lensFlareSettings.enabled): Promise<void> {
    await Promise.all([
      this.spdExtractPipeline.prepare(),
      this.spdDownPipeline.prepare(),
      this.downPipeline.prepare(),
      this.upPipeline.prepare(),
      ...(includeLensFlare
        ? [this.lensFeaturePipeline.prepare(), this.lensFlarePipeline.prepare()]
        : [])
    ]);
  }

  private track(resource: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number): void {
    if (this.accounting !== undefined) {
      this.handles.set(
        resource,
        this.accounting.created({ owner: "Bloom", category: "resident", kind, bytes, label: resource.label }, resource)
      );
    }
  }

  private retireResource(resource: GPUBuffer | GPUTexture | null, fence?: Promise<unknown>): void {
    if (resource === null) {
      return;
    }
    const handle = this.handles.get(resource);
    this.handles.delete(resource);
    if (fence === undefined) {
      resource.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
      return;
    }
    if (handle !== undefined) {
      this.accounting?.setState(handle, "retiring");
    }
    const finalize = () => {
      resource.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
    };
    void fence.then(finalize, finalize);
  }

  private obtainDummyStorageView(): GPUTextureView {
    if (!this.dummyStorageView) {
      this.dummyStorageTex = this.device.createTexture({
        label: "Bloom/dummy 1x1 storage",
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING
      });
      this.track(this.dummyStorageTex, "texture", estimateTextureBytes({ format: "rgba16float", width: 1, height: 1 }));
      this.dummyStorageView = this.dummyStorageTex.createView();
    }
    return this.dummyStorageView;
  }

  private obtainLensFlareUniform(): GPUBuffer {
    if (!this.lensFlareUniform) {
      this.lensFlareUniform = this.device.createBuffer({
        label: "Bloom/lens flare params",
        size: LENS_FLARE_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.track(this.lensFlareUniform, "buffer", LENS_FLARE_UNIFORM_BYTES);
    }
    return this.lensFlareUniform;
  }

  private obtainUniformBuffer(): GPUBuffer {
    if (!this.uniformBuffer) {
      const size = UNIFORM_RING_SLOTS * UNIFORM_STRIDE;
      this.uniformBuffer = this.device.createBuffer({
        label: "Bloom/params ring",
        size,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.track(this.uniformBuffer, "buffer", size);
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
    scatterMode: boolean,
    mipCount = 1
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
    this.uniformU32[7] = mipCount >>> 0;
    this.device.queue.writeBuffer(buffer, offset, this.uniformScratch);
    return { buffer, offset };
  }

  /** Produces half-resolution pre-exposed glow (`Bloom/up`), or `null` when disabled (A5: 0 Pass / 0 B). */
  addToGraph(graph: FrameGraph, input: BloomGraphInput): ResourceId | null {
    if (input.enabled === false || (input.settings !== undefined && !input.settings.enabled)) {
      return null;
    }
    const baseWidth = input.width;
    const baseHeight = input.height;
    const extent = (level: number): readonly [number, number] => [
      Math.max(1, baseWidth >> level),
      Math.max(1, baseHeight >> level)
    ];
    const make = (node: PassBuilder, label: string, level: number, mipLevelCount = 1): ResourceId =>
      node.create(label, {
        kind: "transient_texture",
        width: extent(level)[0],
        height: extent(level)[1],
        mipLevelCount,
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

    const [mip0W, mip0H] = extent(1);
    const [mip3W, mip3H] = extent(4);

    // Pass 1 (W2-F): SPD 2-dispatch downsample pyramid (mip 0..2 + mip 3..5 in 1 compute pass, <= 3 storage textures/dispatch).
    let pyramidId = -1;
    const downNode = graph.add(
      "Bloom/SPD downsample",
      input.bindDynamic ?? {},
      (data, res, ctx) => {
        const command = ctx.encoder as GPUCommandContext;
        const p = resolveParams(data);
        const pyrRes = res.get(pyramidId);
        const stage0Mips = Math.min(3, mipCount);
        const { buffer: buf0, offset: off0 } = this.writeBloomUniformSlot(
          mip0W,
          mip0H,
          p.threshold,
          p.knee,
          p.maxCap,
          p.radius,
          p.scatterMode,
          stage0Mips
        );
        const mip0View = resolveTextureView(pyrRes, BLOOM_MIP_VIEW_DESCS[0]);
        const mip1View =
          mipCount > 1
            ? resolveTextureView(pyrRes, BLOOM_MIP_VIEW_DESCS[1])
            : this.obtainDummyStorageView();
        const mip2View =
          mipCount > 2
            ? resolveTextureView(pyrRes, BLOOM_MIP_VIEW_DESCS[2])
            : this.obtainDummyStorageView();
        const group0 = this.bindGroups.create(this.device, {
          layout: this.spdExtractLayout,
          entries: [
            { binding: 0, resource: resolveTextureView(res.get(input.scene)) },
            { binding: 1, resource: mip0View },
            { binding: 2, resource: makeUniformEntry(buf0) },
            { binding: 3, resource: { buffer: res.get(input.preExposure) as GPUBuffer } },
            { binding: 4, resource: this.sampler },
            { binding: 5, resource: mip1View },
            { binding: 6, resource: mip2View }
          ]
        });

        let group1: GPUBindGroup | null = null;
        let off1 = 0;
        if (mipCount > 3) {
          const stage1Mips = Math.min(3, mipCount - 3);
          const { buffer: buf1, offset } = this.writeBloomUniformSlot(
            mip3W,
            mip3H,
            p.threshold,
            p.knee,
            p.maxCap,
            p.radius,
            p.scatterMode,
            stage1Mips
          );
          off1 = offset;
          const mip3View = resolveTextureView(pyrRes, BLOOM_MIP_VIEW_DESCS[3]);
          const mip4View =
            mipCount > 4
              ? resolveTextureView(pyrRes, BLOOM_MIP_VIEW_DESCS[4])
              : this.obtainDummyStorageView();
          const mip5View =
            mipCount > 5
              ? resolveTextureView(pyrRes, BLOOM_MIP_VIEW_DESCS[5])
              : this.obtainDummyStorageView();
          group1 = this.bindGroups.create(this.device, {
            layout: this.spdDownLayout,
            entries: [
              { binding: 0, resource: mip2View },
              { binding: 1, resource: mip3View },
              { binding: 2, resource: makeUniformEntry(buf1) },
              { binding: 4, resource: this.sampler },
              { binding: 5, resource: mip4View },
              { binding: 6, resource: mip5View }
            ]
          });
        }

        const pass = beginNativeComputePass(command, 167, { label: "Bloom/SPD downsample" });
        pass.setPipeline(this.spdExtractPipeline.requirePrepared());
        pass.setBindGroup(0, group0, [off0]);
        pass.dispatchWorkgroups(Math.ceil(mip0W / 8), Math.ceil(mip0H / 8));
        if (group1 !== null) {
          pass.setPipeline(this.spdDownPipeline.requirePrepared());
          pass.setBindGroup(0, group1, [off1]);
          pass.dispatchWorkgroups(Math.ceil(mip3W / 8), Math.ceil(mip3H / 8));
        }
        pass.end();
      }
    );
    pyramidId = make(downNode, "Bloom/pyramid", 1, mipCount);
    downNode.read(input.scene);
    downNode.read(input.preExposure);

    // Pass 2 (W2-F): Single compute pass progressive 4-tap bilinear tent upsample (mipCount-2 .. 0).
    let upTexId = -1;
    const upNode = graph.add(
      "Bloom/SPD upsample",
      input.bindDynamic ?? {},
      (data, res, ctx) => {
        const command = ctx.encoder as GPUCommandContext;
        const p = resolveParams(data);
        const pyrRes = res.get(pyramidId);
        const upRes = res.get(upTexId);
        const dispatches: Array<{
          group: GPUBindGroup;
          dynOff: number;
          gx: number;
          gy: number;
        }> = [];
        for (let level = mipCount - 2; level >= 0; level--) {
          const [upW, upH] = extent(level + 1);
          const { buffer, offset: dynOff } = this.writeBloomUniformSlot(
            upW,
            upH,
            p.threshold,
            p.knee,
            p.maxCap,
            p.radius,
            p.scatterMode,
            1
          );
          const lowView =
            level === mipCount - 2
              ? resolveTextureView(pyrRes, BLOOM_MIP_VIEW_DESCS[level + 1])
              : resolveTextureView(upRes, BLOOM_MIP_VIEW_DESCS[level + 1]);
          const highView = resolveTextureView(pyrRes, BLOOM_MIP_VIEW_DESCS[level]);
          const outView = resolveTextureView(upRes, BLOOM_MIP_VIEW_DESCS[level]);
          const group = this.bindGroups.create(this.device, {
            layout: this.upLayout,
            entries: [
              { binding: 0, resource: lowView },
              { binding: 1, resource: highView },
              { binding: 2, resource: outView },
              { binding: 3, resource: makeUniformEntry(buffer) },
              { binding: 4, resource: this.sampler }
            ]
          });
          dispatches.push({
            group,
            dynOff,
            gx: Math.ceil(upW / 8),
            gy: Math.ceil(upH / 8)
          });
        }
        const pass = beginNativeComputePass(command, 169, { label: "Bloom/SPD upsample" });
        pass.setPipeline(this.upPipeline.requirePrepared());
        for (let i = 0; i < dispatches.length; i++) {
          const d = dispatches[i]!;
          pass.setBindGroup(1, d.group, [d.dynOff]);
          pass.dispatchWorkgroups(d.gx, d.gy);
        }
        pass.end();
      }
    );
    upTexId = make(upNode, "Bloom/up0", 1, Math.max(1, mipCount - 1));
    upNode.read(pyramidId);

    const initialLf = input.lensFlareSettings ?? this.lensFlareSettings;
    const flareRequested = input.lensFlareEnabled === true || initialLf.enabled;
    if (flareRequested && (!this.lensFeaturePipeline.isPrepared || !this.lensFlarePipeline.isPrepared)) {
      void this.preparePipelines(true).catch(() => undefined);
    }
    const flareActive =
      flareRequested && this.lensFeaturePipeline.isPrepared && this.lensFlarePipeline.isPrepared;
    if (flareActive) {
      const bloomOut = upTexId;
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
              { binding: 0, resource: resolveTextureView(res.get(bloomOut), BLOOM_MIP_VIEW_DESCS[0]) },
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

    return upTexId;
  }

  /** Releases persistent Bloom buffers/dummies after last reader fence so disabled Bloom holds 0 B. */
  release(fence: Promise<unknown> = Promise.resolve()): void {
    if (this.uniformBuffer === null && this.lensFlareUniform === null && this.dummyStorageTex === null) {
      return;
    }
    this.retireResource(this.uniformBuffer, fence);
    this.uniformBuffer = null;
    this.retireResource(this.lensFlareUniform, fence);
    this.lensFlareUniform = null;
    this.retireResource(this.dummyStorageTex, fence);
    this.dummyStorageTex = null;
    this.dummyStorageView = null;
    this.bindGroups.clear();
  }

  destroy(): void {
    this.retireResource(this.uniformBuffer);
    this.uniformBuffer = null;
    this.retireResource(this.lensFlareUniform);
    this.lensFlareUniform = null;
    this.retireResource(this.dummyStorageTex);
    this.dummyStorageTex = null;
    this.dummyStorageView = null;
    this.bindGroups.clear();
  }
}

export const BLOOM_WGSL = WGSL;
export const BLOOM_MAX_PASS_SLOTS = SLOTS_PER_FRAME;
