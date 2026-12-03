import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { FrameGraph, type PassBuilder } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { resolveTextureView } from "../RenderTargetViews.js";

const UNIFORM_STRIDE = 256;
const BLOOM_PASS_SLOTS = 9;
const MAX_CACHED_EXTENTS = 8;
const LENS_FLARE_UNIFORM_BYTES = 48;

/**
 * Optical lens flare controls modeled after Takram three-geospatial LensFlareNode (UE4 / Lena Piquet):
 * - Halo: chromatic aberration diffraction ring opposite bright unoccluded sources
 * - Glare: 6-ray directional iris diffraction starburst spikes
 * - Ghosts: subtle symmetric optical lens reflections along the screen center axis
 * Consumes Bloom's already depth/cloud/fog-occluded HDR bright-pass mips; 0 pass / 0 VRAM when disabled.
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
  haloIntensity: 0.36,
  glareIntensity: 0.48,
  ghostIntensity: 0.14,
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
struct Size {
  width: u32,
  height: u32,
};

@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var output: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<uniform> size: Size;
@group(0) @binding(3) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(4) var bloom_sampler: sampler;

fn load_clamped(tex: texture_2d<f32>, p: vec2i) -> vec3f {
  let d = vec2i(textureDimensions(tex));
  return textureLoad(tex, clamp(p, vec2i(0), d - vec2i(1)), 0).rgb;
}

fn bright_sample(c: vec3f, p: f32) -> vec3f {
  // Smooth luma-preserving firefly compression in scene units before downsampling:
  // preserves exact linear threshold for normal emissives (<= 3x white) while preventing
  // 50,000-radiance physical solar disk pixels from exploding across all 9 bloom mips.
  let s = max(c / p, vec3f(0.0));
  let l = dot(s, vec3f(0.2126, 0.7152, 0.0722));
  if (l <= 1.0) {
    return vec3f(0.0);
  }
  const KNEE: f32 = 2.5;
  const CAP: f32 = 5.2;
  var mapped = s;
  if (l > KNEE) {
    let over = l - KNEE;
    let span = CAP - KNEE;
    let soft_l = KNEE + (over * span) / (over + span);
    mapped = s * (soft_l / max(l, 1e-6));
  }
  return max(mapped - vec3f(1.0), vec3f(0.0)) * p;
}

@compute @workgroup_size(8, 8)
fn extract(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= size.width || id.y >= size.height) {
    return;
  }
  let p = vec2i(id.xy) * 2;
  let pre = max(pre_exposure[0], 1e-6);
  var c = vec3f(0.0);
  // Four bilinear Gaussian samples expand to this separable 4x4 kernel;
  // per-tap firefly compression prevents single sun pixels from flooding the 4x4 footprint.
  let weights = array<f32, 4>(1.0, 3.0, 3.0, 1.0);
  for (var y = 0; y < 4; y++) {
    for (var x = 0; x < 4; x++) {
      c += weights[x] * weights[y] * bright_sample(load_clamped(source, p + vec2i(x - 1, y - 1)), pre);
    }
  }
  textureStore(output, vec2i(id.xy), vec4f(c / 64.0, 1.0));
}

fn lens_feature_sample(c: vec3f, p: f32) -> vec3f {
  // Dedicated high-HDR lens flare extraction (decoupled from Bloom's CAP=5.2 firefly clamp):
  // strictly ignores bright sunlit clouds, snow, and walls (l/p <= 2.5) while preserving
  // high dynamic headroom (up to 32x white) for unoccluded sun disks & blazing speculars.
  let s = max(c / p, vec3f(0.0));
  let l = dot(s, vec3f(0.2126, 0.7152, 0.0722));
  const THRESHOLD: f32 = 3.2;
  if (l <= THRESHOLD) {
    return vec3f(0.0);
  }
  const KNEE: f32 = 8.0;
  const CAP: f32 = 32.0;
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
  if (id.x >= size.width || id.y >= size.height) {
    return;
  }
  let pre = max(pre_exposure[0], 1e-6);
  let out_size = vec2f(f32(size.width), f32(size.height));
  let src_texel = 1.0 / max(vec2f(textureDimensions(source)), vec2f(1.0));
  let uv = (vec2f(id.xy) + vec2f(0.5)) / out_size;
  // 4 bilinear taps cover the full 4x4 full-res footprint (1/4-res feature extraction, 0 subpixel shimmer).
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

@compute @workgroup_size(8, 8)
fn downsample(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= size.width || id.y >= size.height) {
    return;
  }
  let source_size = vec2f(textureDimensions(source));
  let uv = (vec2f(id.xy) + vec2f(0.5)) / vec2f(f32(size.width), f32(size.height));
  let texel = 1.0 / source_size;
  var c = vec3f(0.0);
  if (u32(source_size.x) % 2u == 0u && u32(source_size.y) % 2u == 0u) {
    // Filament bloomDownsample9: 6x6 support, nine bilinear taps.
    let shift = texel * (1.5 + 0.261629);
    let wa = 7.46602 / 32.0;
    let wb = 1.0 - 2.0 * wa;
    c = textureSampleLevel(source, bloom_sampler, uv, 0.0).rgb * (wb * wb);
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        if (x == 0 && y == 0) {
          continue;
        }
        let weight = select(wa, wb, x == 0) * select(wa, wb, y == 0);
        c += textureSampleLevel(source, bloom_sampler, uv + vec2f(f32(x), f32(y)) * shift, 0.0).rgb * weight;
      }
    }
  } else {
    // Filament bloomDownsample: five weighted 4x4 boxes, 13 taps.
    let d = texel;
    let center = textureSampleLevel(source, bloom_sampler, uv, 0.0).rgb;
    let lt = textureSampleLevel(source, bloom_sampler, uv + vec2f(-d.x, -d.y), 0.0).rgb;
    let rt = textureSampleLevel(source, bloom_sampler, uv + vec2f(d.x, -d.y), 0.0).rgb;
    let rb = textureSampleLevel(source, bloom_sampler, uv + vec2f(d.x, d.y), 0.0).rgb;
    let lb = textureSampleLevel(source, bloom_sampler, uv + vec2f(-d.x, d.y), 0.0).rgb;
    let lt2 = textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x, -2.0 * d.y), 0.0).rgb;
    let rt2 = textureSampleLevel(source, bloom_sampler, uv + vec2f(2.0 * d.x, -2.0 * d.y), 0.0).rgb;
    let rb2 = textureSampleLevel(source, bloom_sampler, uv + vec2f(2.0 * d.x, 2.0 * d.y), 0.0).rgb;
    let lb2 = textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x, 2.0 * d.y), 0.0).rgb;
    let left = textureSampleLevel(source, bloom_sampler, uv + vec2f(-2.0 * d.x, 0.0), 0.0).rgb;
    let top = textureSampleLevel(source, bloom_sampler, uv + vec2f(0.0, -2.0 * d.y), 0.0).rgb;
    let right = textureSampleLevel(source, bloom_sampler, uv + vec2f(2.0 * d.x, 0.0), 0.0).rgb;
    let bottom = textureSampleLevel(source, bloom_sampler, uv + vec2f(0.0, 2.0 * d.y), 0.0).rgb;
    c = (lt + rt + rb + lb) * 0.125 +
      (4.0 * center + 2.0 * (left + top + right + bottom) + lt2 + rt2 + rb2 + lb2) * 0.03125;
  }
  textureStore(output, vec2i(id.xy), vec4f(c, 1.0));
}

@group(1) @binding(0) var low: texture_2d<f32>;
@group(1) @binding(1) var high: texture_2d<f32>;
@group(1) @binding(2) var up_output: texture_storage_2d<rgba16float, write>;
@group(1) @binding(3) var<uniform> up_size: Size;
@group(1) @binding(4) var up_sampler: sampler;

@compute @workgroup_size(8, 8)
fn upsample(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= up_size.width || id.y >= up_size.height) {
    return;
  }
  let p = vec2i(id.xy);
  let h = load_clamped(high, p);
  let uv = (vec2f(p) + vec2f(0.5)) / vec2f(f32(up_size.width), f32(up_size.height));
  let d = 1.0 / vec2f(textureDimensions(high));
  // Filament High bloomUpsample: center 4, edges 2, corners 1.
  var b = 4.0 * textureSampleLevel(low, up_sampler, uv, 0.0).rgb;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) {
        continue;
      }
      let weight = select(1.0, 2.0, x == 0 || y == 0);
      b += weight * textureSampleLevel(low, up_sampler, uv + vec2f(f32(x), f32(y)) * d, 0.0).rgb;
    }
  }
  textureStore(up_output, p, vec4f(h + b / 16.0, 1.0));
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
  return smoothstep(1.42, 0.28, d);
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

  // 1. Chromatic Aberration Diffraction Halo Arc (Takram LensFlareNode / UE5).
  // Samples soft 1/8-res bokeh feature buffer with tangential arc smoothing & spectral dispersion.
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
    flare += halo_col * (edge_w * lf_params.halo_intensity * 1.35);
  }

  // 2. Multi-Coated Optical Lens Ghosts (5 well-spaced bokeh reflections along screen-center axis).
  if (lf_params.ghost_intensity > 1e-4) {
    let disp_len = length(ghost_vec);
    let disp_dir = select(vec2f(1.0, 0.0), ghost_vec / max(disp_len, 1e-5), disp_len > 1e-5);
    // Position multiplier k = 1 / inv_scale places reflections at k = {-1.32, -0.70, -0.32, +0.48, +1.48} * S.
    let inv_scales = array<f32, 5>(-0.76, -1.42, -3.10, 2.08, 0.68);
    let tints = array<vec3f, 5>(
      vec3f(0.84, 1.06, 1.18),
      vec3f(0.76, 1.12, 0.94),
      vec3f(1.08, 0.86, 1.16),
      vec3f(1.16, 0.96, 0.74),
      vec3f(0.92, 0.88, 1.18)
    );
    let weights = array<f32, 5>(0.68, 1.08, 0.88, 0.60, 0.64);
    var ghosts = vec3f(0.0);
    for (var i = 0; i < 5; i++) {
      let g_uv = vec2f(0.5) + ghost_vec * inv_scales[i];
      if (all(g_uv >= vec2f(0.0)) && all(g_uv <= vec2f(1.0))) {
        let g_dist = length((g_uv - vec2f(0.5)) * 1.35);
        let w = pow(clamp(1.0 - g_dist, 0.0, 1.0), 1.65) * weights[i];
        ghosts +=
          lf_sample_chromatic(lf_mip2, g_uv, disp_dir, aberr * 1.45) *
          tints[i] *
          w;
      }
    }
    flare += ghosts * (lf_params.ghost_intensity * 1.05);
  }

  // 3. Silky Bead-Free 6-Ray Iris Diffraction Glare Starburst (UE5 / Takram 6-blade aperture).
  // Tight 1/4-res inner core (0.5 texel steps) + Nyquist-oversampled 1/8-res outer rays (0.62 texel steps)
  // completely eliminate dotted/beaded ray stepping while preserving crisp optical prism sheen.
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
      // Inner sharp core bridge on 1/4-res feature buffer
      var core_decay = 0.85;
      for (var c = 1; c <= 4; c++) {
        let off = dir * (f32(c) * 0.0020);
        let tap_pos = lf_sample_chromatic(lf_mip1, uv + off, disp_spec, 1.0);
        let tap_neg = lf_sample_chromatic(lf_mip1, uv - off, -disp_spec, 1.0);
        glare += (tap_pos + tap_neg) * (vec3f(1.08, 1.00, 0.90) * core_decay * 0.22);
        core_decay *= 0.76;
      }
      // Silky Nyquist-oversampled outer diffraction spikes on 1/8-res soft bokeh buffer
      var decay = 0.94;
      for (var s = 1; s <= 30; s++) {
        let sf = f32(s);
        let off = dir * (sf * 0.0046);
        let tip = sf / 30.0;
        let spectral = mix(vec3f(1.08, 0.99, 0.88), vec3f(0.78, 0.94, 1.16), tip);
        let tap_pos = lf_sample_chromatic(lf_mip2, uv + off, disp_spec, 1.0);
        let tap_neg = lf_sample_chromatic(lf_mip2, uv - off, -disp_spec, 1.0);
        glare += (tap_pos + tap_neg) * (spectral * decay);
        decay *= 0.905;
      }
    }
    flare += glare * (lf_params.glare_intensity * 0.23);
  }

  // Soft cinematic headroom limiter so max-intensity sliders never blow out or overflow f16.
  let flare_luma = dot(flare, vec3f(0.2126, 0.7152, 0.0722));
  let flare_cap = pre * 28.0;
  if (flare_luma > flare_cap * 0.5) {
    let over = flare_luma - flare_cap * 0.5;
    let soft_l = flare_cap * 0.5 + (over * flare_cap * 0.5) / (over + flare_cap * 0.5);
    flare *= soft_l / max(flare_luma, 1e-6);
  }

  textureStore(lf_output, p, vec4f(max(base_bloom + flare, vec3f(0.0)), 1.0));
}
`;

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
  private lensFlareUniform: GPUBuffer | null = null;
  private readonly lensFlareScratch = new ArrayBuffer(LENS_FLARE_UNIFORM_BYTES);
  private readonly lensFlareU32 = new Uint32Array(this.lensFlareScratch);
  private readonly lensFlareF32 = new Float32Array(this.lensFlareScratch);
  private lensFlareSettings: Readonly<LensFlareSettings> = DEFAULT_LENS_FLARE_SETTINGS;
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly sizeBuffers = new Map<string, GPUBuffer>();
  private readonly retiredSizeBuffers: GPUBuffer[] = [];

  constructor(private readonly device: GPUDevice) {
    this.sampler = device.createSampler({
      label: "Bloom/linear clamp",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    const module = device.createShaderModule({ label: "Bloom High core", code: WGSL });
    this.extractLayout = device.createBindGroupLayout({
      label: "Bloom/extract layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 8 } },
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
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 8 } },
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
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 8 } },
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
      label: "Bloom/extract",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.extractLayout] }),
      compute: { module, entryPoint: "extract" }
    });
    this.downPipeline = new PreparedComputePipeline(device, {
      label: "Bloom/downsample",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.downLayout] }),
      compute: { module, entryPoint: "downsample" }
    });
    this.upPipeline = new PreparedComputePipeline(device, {
      label: "Bloom/upsample",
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

  private obtainSizeBuffer(width: number, height: number): GPUBuffer {
    const key = `${width}x${height}`;
    const cached = this.sizeBuffers.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const extent = (level: number): readonly [number, number] => [
      Math.max(1, width >> level),
      Math.max(1, height >> level)
    ];
    const data = new Uint32Array((BLOOM_PASS_SLOTS * UNIFORM_STRIDE) / 4);
    const writeSlot = (slot: number, slotWidth: number, slotHeight: number): void => {
      const base = (slot * UNIFORM_STRIDE) / 4;
      data[base] = slotWidth >>> 0;
      data[base + 1] = slotHeight >>> 0;
    };
    writeSlot(0, extent(1)[0], extent(1)[1]);
    for (let level = 2; level <= 5; level++) {
      writeSlot(level - 1, extent(level)[0], extent(level)[1]);
    }
    for (let level = 3; level >= 0; level--) {
      const slot = 5 + (3 - level);
      const targetLevel = level + 1;
      writeSlot(slot, extent(targetLevel)[0], extent(targetLevel)[1]);
    }
    const buffer = this.device.createBuffer({
      label: `Bloom/mip sizes ${key}`,
      size: BLOOM_PASS_SLOTS * UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.device.queue.writeBuffer(buffer, 0, data);
    if (this.sizeBuffers.size >= MAX_CACHED_EXTENTS) {
      const oldestKey = this.sizeBuffers.keys().next().value!;
      const evicted = this.sizeBuffers.get(oldestKey)!;
      this.sizeBuffers.delete(oldestKey);
      this.retiredSizeBuffers.push(evicted);
    }
    this.sizeBuffers.set(key, buffer);
    return buffer;
  }

  /** Produces half-resolution pre-exposed glow (`Bloom/up0`), or `null` when disabled.
   * Final upsample/composite is fused directly into SurfacePresentPass. */
  addToGraph(
    graph: FrameGraph,
    input: {
      scene: ResourceId;
      preExposure: ResourceId;
      width: number;
      height: number;
      enabled?: boolean;
      lensFlareEnabled?: boolean;
    }
  ): ResourceId | null {
    if (input.enabled === false) {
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

    let extract = -1;
    const first = graph.add(
      "Bloom/extract threshold",
      { width: extent(1)[0], height: extent(1)[1] },
      (data, res, ctx) => {
        const command = ctx.encoder as GPUCommandContext;
        const sizeBuffer = this.obtainSizeBuffer(baseWidth, baseHeight);
        const group = this.bindGroups.create(this.device, {
          layout: this.extractLayout,
          entries: [
            { binding: 0, resource: resolveTextureView(res.get(input.scene)) },
            { binding: 1, resource: resolveTextureView(res.get(extract)) },
            { binding: 2, resource: { buffer: sizeBuffer, offset: 0, size: 16 } },
            { binding: 3, resource: { buffer: res.get(input.preExposure) as GPUBuffer } },
            { binding: 4, resource: this.sampler }
          ]
        });
        const pass = beginNativeComputePass(command, 167, { label: "Bloom/extract threshold" });
        pass.setPipeline(this.extractPipeline.requirePrepared());
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(Math.ceil(data.width / 8), Math.ceil(data.height / 8));
        pass.end();
      }
    );
    extract = make(first, "Bloom/mip0", 1);
    first.read(input.scene);
    first.read(input.preExposure);
    levels.push(extract);

    for (let level = 2; level <= 5; level++) {
      const source = levels[level - 2]!;
      const slotOffset = (level - 1) * UNIFORM_STRIDE;
      let output = -1;
      const node = graph.add(
        `Bloom/downsample ${level - 1}`,
        { width: extent(level)[0], height: extent(level)[1] },
        (data, res, ctx) => {
          const command = ctx.encoder as GPUCommandContext;
          const sizeBuffer = this.obtainSizeBuffer(baseWidth, baseHeight);
          const group = this.bindGroups.create(this.device, {
            layout: this.downLayout,
            entries: [
              { binding: 0, resource: resolveTextureView(res.get(source)) },
              { binding: 1, resource: resolveTextureView(res.get(output)) },
              { binding: 2, resource: { buffer: sizeBuffer, offset: slotOffset, size: 16 } },
              { binding: 4, resource: this.sampler }
            ]
          });
          const pass = beginNativeComputePass(command, 168, {
            label: `Bloom/downsample ${level - 1}`
          });
          pass.setPipeline(this.downPipeline.requirePrepared());
          pass.setBindGroup(0, group);
          pass.dispatchWorkgroups(Math.ceil(data.width / 8), Math.ceil(data.height / 8));
          pass.end();
        }
      );
      output = make(node, `Bloom/mip${level - 1}`, level);
      node.read(source);
      levels.push(output);
    }

    for (let level = 3; level >= 0; level--) {
      const low = levels[level + 1]!;
      const high = levels[level]!;
      const targetLevel = level + 1;
      const slotOffset = (5 + (3 - level)) * UNIFORM_STRIDE;
      let output = -1;
      const node = graph.add(
        `Bloom/upsample ${level}`,
        { width: extent(targetLevel)[0], height: extent(targetLevel)[1] },
        (data, res, ctx) => {
          const command = ctx.encoder as GPUCommandContext;
          const sizeBuffer = this.obtainSizeBuffer(baseWidth, baseHeight);
          const group = this.bindGroups.create(this.device, {
            layout: this.upLayout,
            entries: [
              { binding: 0, resource: resolveTextureView(res.get(low)) },
              { binding: 1, resource: resolveTextureView(res.get(high)) },
              { binding: 2, resource: resolveTextureView(res.get(output)) },
              { binding: 3, resource: { buffer: sizeBuffer, offset: slotOffset, size: 16 } },
              { binding: 4, resource: this.sampler }
            ]
          });
          const pass = beginNativeComputePass(command, 169, {
            label: `Bloom/upsample ${level}`
          });
          pass.setPipeline(this.upPipeline.requirePrepared());
          pass.setBindGroup(1, group);
          pass.dispatchWorkgroups(Math.ceil(data.width / 8), Math.ceil(data.height / 8));
          pass.end();
        }
      );
      output = make(node, `Bloom/up${level}`, targetLevel);
      node.read(low);
      node.read(high);
      levels[level] = output;
    }

    if (input.lensFlareEnabled) {
      const bloomOut = levels[0]!;
      const [feat1W, feat1H] = extent(2);
      const [feat2W, feat2H] = extent(3);
      const [lfW, lfH] = extent(1);

      // 1/4-res dedicated high-HDR solar/specular feature extraction (decoupled from Bloom CAP=5.2)
      let lfFeat1 = -1;
      const featNode = graph.add(
        "Bloom/lens feature",
        { width: feat1W, height: feat1H },
        (data, res, ctx) => {
          const command = ctx.encoder as GPUCommandContext;
          const sizeBuffer = this.obtainSizeBuffer(baseWidth, baseHeight);
          const group = this.bindGroups.create(this.device, {
            layout: this.extractLayout,
            entries: [
              { binding: 0, resource: resolveTextureView(res.get(input.scene)) },
              { binding: 1, resource: resolveTextureView(res.get(lfFeat1)) },
              { binding: 2, resource: { buffer: sizeBuffer, offset: UNIFORM_STRIDE, size: 16 } },
              { binding: 3, resource: { buffer: res.get(input.preExposure) as GPUBuffer } },
              { binding: 4, resource: this.sampler }
            ]
          });
          const pass = beginNativeComputePass(command, 169, { label: "Bloom/lens feature" });
          pass.setPipeline(this.lensFeaturePipeline.requirePrepared());
          pass.setBindGroup(0, group);
          pass.dispatchWorkgroups(Math.ceil(data.width / 8), Math.ceil(data.height / 8));
          pass.end();
        }
      );
      lfFeat1 = make(featNode, "Bloom/lens_feat1", 2);
      featNode.read(input.scene);
      featNode.read(input.preExposure);

      // 1/8-res soft-bokeh feature downsample for coated optical lens ghosts
      let lfFeat2 = -1;
      const feat2Node = graph.add(
        "Bloom/lens feature blur",
        { width: feat2W, height: feat2H },
        (data, res, ctx) => {
          const command = ctx.encoder as GPUCommandContext;
          const sizeBuffer = this.obtainSizeBuffer(baseWidth, baseHeight);
          const group = this.bindGroups.create(this.device, {
            layout: this.downLayout,
            entries: [
              { binding: 0, resource: resolveTextureView(res.get(lfFeat1)) },
              { binding: 1, resource: resolveTextureView(res.get(lfFeat2)) },
              { binding: 2, resource: { buffer: sizeBuffer, offset: UNIFORM_STRIDE * 2, size: 16 } },
              { binding: 4, resource: this.sampler }
            ]
          });
          const pass = beginNativeComputePass(command, 169, { label: "Bloom/lens feature blur" });
          pass.setPipeline(this.downPipeline.requirePrepared());
          pass.setBindGroup(0, group);
          pass.dispatchWorkgroups(Math.ceil(data.width / 8), Math.ceil(data.height / 8));
          pass.end();
        }
      );
      lfFeat2 = make(feat2Node, "Bloom/lens_feat2", 3);
      feat2Node.read(lfFeat1);

      let flareOutput = -1;
      const flareNode = graph.add(
        "Bloom/lens flare",
        { width: lfW, height: lfH },
        (data, res, ctx) => {
          const command = ctx.encoder as GPUCommandContext;
          const lf = this.lensFlareSettings;
          this.lensFlareU32[0] = data.width >>> 0;
          this.lensFlareU32[1] = data.height >>> 0;
          this.lensFlareF32[2] = lf.haloIntensity;
          this.lensFlareF32[3] = lf.glareIntensity;
          this.lensFlareF32[4] = lf.ghostIntensity;
          this.lensFlareF32[5] = lf.haloRadius;
          this.lensFlareF32[6] = lf.haloThickness;
          this.lensFlareF32[7] = lf.chromaticAberration;
          this.lensFlareF32[8] = data.width / Math.max(data.height, 1);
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
          pass.dispatchWorkgroups(Math.ceil(data.width / 8), Math.ceil(data.height / 8));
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
    this.lensFlareUniform?.destroy();
    this.lensFlareUniform = null;
    for (const buffer of this.sizeBuffers.values()) {
      buffer.destroy();
    }
    this.sizeBuffers.clear();
    for (const buffer of this.retiredSizeBuffers) {
      buffer.destroy();
    }
    this.retiredSizeBuffers.length = 0;
    this.bindGroups.clear();
  }
}

export const BLOOM_WGSL = WGSL;
