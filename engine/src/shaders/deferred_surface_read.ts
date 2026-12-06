/**
 * Shared G-Buffer codec and reader for EEngine's G-Buffer-First deferred pipeline.
 *
 * Wave 1 uses the 2-layer `rgba32uint` `2d-array` layout (Layer 0 = 16 B/px fast path,
 * Layer 1 = 16 B/px sparse extended payload). Wave 2 atomically swaps this single module
 * to Split Unified MRT (`RT0/RT1/RT2[/RT3]`) so ContactAO, DeferredResolve, GI, and
 * Reflections share one layout contract without downstream churn.
 *
 * Layer 0 `g0.w` bit allocation (32 bits, zero overlap):
 *   - bit  0      : OPAQUE_DEFERRED_FLAG_VALID (`0x00000001`)
 *   - bit  1      : OPAQUE_DEFERRED_FLAG_TRANSLUCENT (`0x00000002`)
 *   - bit  2      : OPAQUE_DEFERRED_FLAG_COAT (`0x00000004`)
 *   - bits 3..5   : `seed_meta` (3 bits: motion_valid + 2-bit coverage code)
 *   - bit  6      : OPAQUE_DEFERRED_FLAG_EMISSIVE (`0x00000040`)
 *   - bit  7      : OPAQUE_DEFERRED_FLAG_CANOPY (`0x00000080`)
 *   - bits 8..23  : `geom_oct8` (16-bit signed octahedral geometry normal, ~0.4 deg step)
 *   - bit  24     : OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW (`0x01000000`)
 *   - bits 25..31 : 7-bit `frame_tag` (`(frame_index & 0x7fu) << 25u`, epoch clear every 128 frames)
 */

/** Compact 2D-array G-Buffer total footprint: 2 x rgba32uint = 32 B/px (16 B/px active fast path). */
export const OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES = 32;
export const OPAQUE_DEFERRED_GBUF_LAYERS = 2;

export const OPAQUE_DEFERRED_FLAG_VALID = 1;
export const OPAQUE_DEFERRED_FLAG_TRANSLUCENT = 2;
export const OPAQUE_DEFERRED_FLAG_COAT = 4;
export const OPAQUE_DEFERRED_FLAG_EMISSIVE = 64;
export const OPAQUE_DEFERRED_FLAG_CANOPY = 128;
export const OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW = 0x01000000;
export const OPAQUE_DEFERRED_FRAME_TAG_SHIFT = 25;
export const OPAQUE_DEFERRED_FRAME_TAG_MASK = 0x7f;
export const OPAQUE_DEFERRED_VALID_TAG_MASK = 0xfe000001;

/** Layer 1 extended payload presence bitmask (only ~5-15% of pixels touch Layer 1). */
export const OPAQUE_DEFERRED_EXT_MASK =
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT |
  OPAQUE_DEFERRED_FLAG_COAT |
  OPAQUE_DEFERRED_FLAG_EMISSIVE |
  OPAQUE_DEFERRED_FLAG_CANOPY;

/** Layer 1 mask required by Pass 2A (omits EMISSIVE which is only consumed by Pass 2B). */
export const OPAQUE_DEFERRED_LOCAL_EXT_MASK =
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT |
  OPAQUE_DEFERRED_FLAG_COAT |
  OPAQUE_DEFERRED_FLAG_CANOPY;

export const DEFERRED_OCT_CODEC_WGSL = /* wgsl */ `
fn deferred_oct_encode(n: vec3f) -> vec2f {
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy / max(l1, 1.0e-20);
  if (n.z < 0.0) {
    let signs = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    p = (vec2f(1.0) - abs(p.yx)) * signs;
  }
  return clamp(p, vec2f(-1.0), vec2f(1.0));
}

fn deferred_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) {
    let signs = select(vec2f(-1.0), vec2f(1.0), n.xy >= vec2f(0.0));
    n = vec3f((vec2f(1.0) - abs(n.yx)) * signs, n.z);
  }
  let len2 = dot(n, n);
  return select(vec3f(0.0, 0.0, 1.0), n * inverseSqrt(max(len2, 1.0e-20)), len2 > 1.0e-20);
}

// Signed 8-bit x 2 octahedral packing for geometry_normal (exact 0 on axis-aligned faces, ~0.4 deg step).
fn deferred_pack_oct8(n: vec3f) -> u32 {
  let e = clamp(deferred_oct_encode(n), vec2f(-1.0), vec2f(1.0));
  let q = vec2u(vec2i(round(e * 127.0)) + vec2i(127));
  return (q.x & 255u) | ((q.y & 255u) << 8u);
}

fn deferred_unpack_oct8(packed16: u32) -> vec3f {
  let e = (vec2f(f32(packed16 & 255u), f32((packed16 >> 8u) & 255u)) - vec2f(127.0)) * (1.0 / 127.0);
  return deferred_oct_decode(e);
}

fn deferred_expected_valid_flags(frame_index: u32) -> u32 {
  return ${OPAQUE_DEFERRED_FLAG_VALID}u | ((frame_index & ${OPAQUE_DEFERRED_FRAME_TAG_MASK}u) << ${OPAQUE_DEFERRED_FRAME_TAG_SHIFT}u);
}

fn deferred_is_valid_pixel(flags: u32, frame_index: u32) -> bool {
  return (flags & ${OPAQUE_DEFERRED_VALID_TAG_MASK}u) == deferred_expected_valid_flags(frame_index);
}
`;

export const DEFERRED_RGB9E5_CODEC_WGSL = /* wgsl */ `
// IEEE / DXGI shared-exponent RGB9E5 HDR codec ([0, 65408] in 1 u32 = 4 B/px) for sparse Layer 1 emissive.
fn deferred_pack_rgb9e5(rgb_in: vec3f) -> u32 {
  let rgb = clamp(rgb_in, vec3f(0.0), vec3f(65408.0));
  let max_c = max(rgb.x, max(rgb.y, rgb.z));
  if (!(max_c > 1.0e-7)) {
    return 0u;
  }
  let exp_shared = clamp(i32(floor(log2(max_c))) + 16, 0, 31);
  let denom = exp2(f32(exp_shared - 24));
  let max_m = i32(floor(max_c / denom + 0.5));
  let exp_final = select(exp_shared, min(exp_shared + 1, 31), max_m == 512);
  let inv_scale = exp2(f32(24 - exp_final));
  let r = min(u32(floor(rgb.x * inv_scale + 0.5)), 511u);
  let g = min(u32(floor(rgb.y * inv_scale + 0.5)), 511u);
  let b = min(u32(floor(rgb.z * inv_scale + 0.5)), 511u);
  return r | (g << 9u) | (b << 18u) | (u32(exp_final) << 27u);
}

fn deferred_unpack_rgb9e5(packed: u32) -> vec3f {
  if (packed == 0u) {
    return vec3f(0.0);
  }
  let scale = exp2(f32(i32(packed >> 27u) - 24));
  let r = f32(packed & 511u);
  let g = f32((packed >> 9u) & 511u);
  let b = f32((packed >> 18u) & 511u);
  return vec3f(r, g, b) * scale;
}
`;

export const DEFERRED_CODEC_WGSL = `${DEFERRED_OCT_CODEC_WGSL}\n${DEFERRED_RGB9E5_CODEC_WGSL}`;

/** Lightweight G-Buffer normal reader for ContactAO / GI (reads ONLY Layer 0 `g0.zw`, never Layer 1). */
export const DEFERRED_SURFACE_READ_NORMAL_WGSL = /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}

struct DeferredNormalSample {
  mapped_normal: vec3f,
  valid: bool,
}

fn deferred_read_mapped_normal(gbuf: texture_2d_array<u32>, pixel: vec2i, frame_index: u32) -> DeferredNormalSample {
  let g0 = textureLoad(gbuf, pixel, 0, 0);
  if (!deferred_is_valid_pixel(g0.w, frame_index)) {
    return DeferredNormalSample(vec3f(0.0, 0.0, 1.0), false);
  }
  return DeferredNormalSample(deferred_oct_decode(unpack2x16snorm(g0.z)), true);
}
`;

export const DEFERRED_RECONSTRUCT_POSITION_WGSL = /* wgsl */ `
fn deferred_reconstruct_position(pixel: vec2u, dims: vec2u, reverse_z: f32, inv_vp: mat4x4f) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / max(vec2f(dims), vec2f(1.0));
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let h = inv_vp * vec4f(ndc, reverse_z, 1.0);
  return h.xyz / max(abs(h.w), 1.0e-6) * select(1.0, -1.0, h.w < 0.0);
}
`;

export const DEFERRED_LOCAL_UNPACK_WGSL = /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}

struct DeferredLocalSurfaceUnpacked {
  material: StandardMaterial,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  canopy_atten: f32,
}

fn deferred_surface_unpack_local(pixel: vec2u, g0: vec4u) -> DeferredLocalSurfaceUnpacked {
  var out: DeferredLocalSurfaceUnpacked;
  let diff_occ = unpack4x8unorm(g0.x);
  let f0_r = unpack4x8unorm(g0.y);
  let mapped = deferred_oct_decode(unpack2x16snorm(g0.z));
  let flags = g0.w;
  let geom = deferred_unpack_oct8((flags >> 8u) & 0xffffu);

  var mat: StandardMaterial;
  mat.diffuse = diff_occ.rgb * diff_occ.rgb;
  mat.roughness = max(f0_r.a, 0.04);
  mat.occlusion = diff_occ.a;
  mat.specularF0 = f0_r.rgb * f0_r.rgb;
  mat.specularF90 = 1.0;
  mat.energyCompensation = vec3f(1.0);
  mat.emissive = vec3f(0.0);
  mat.translucency = vec3f(0.0);
  mat.translucencyWeight = 0.0;
  mat.subsurfaceThickness = 0.35;
  mat.subsurfacePower = 12.0;
  mat.coatFactor = 0.0;
  mat.coatRoughness = 1.0;
  mat.coatNormal = mapped;

  var canopy_atten = 1.0;
  if ((flags & ${OPAQUE_DEFERRED_LOCAL_EXT_MASK}u) != 0u) {
    let g1 = textureLoad(deferred_gbuf, vec2i(pixel), 1, 0);
    let ext_w = unpack4x8unorm(g1.w);
    if ((flags & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
      canopy_atten = ext_w.z;
    }
    let has_coat = (flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
    if (has_coat) {
      mat.coatFactor = ext_w.x;
      mat.coatRoughness = max(ext_w.y, 0.04);
      mat.coatNormal = deferred_oct_decode(unpack2x16snorm(g1.y));
    }
    if ((flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u) {
      let trans = unpack4x8unorm(g1.z);
      mat.translucency = trans.rgb;
      mat.translucencyWeight = trans.a;
      if (!has_coat) {
        let sub_p = unpack4x8unorm(g1.y);
        mat.subsurfaceThickness = sub_p.x;
        mat.subsurfacePower = 0.5 + sub_p.y * 63.5;
      } else {
        mat.subsurfaceThickness = ext_w.w;
      }
    }
  }

  out.material = mat;
  out.mapped_normal = mapped;
  out.geometry_normal = geom;
  out.canopy_atten = canopy_atten;
  return out;
}
`;

export const DEFERRED_UNPACK_WGSL = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}

struct DeferredSurfaceUnpacked {
  material: StandardMaterial,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  base_radiance: vec3f,
  canopy_atten: f32,
  seed_meta: u32,
  flags: u32,
  receives_shadow: bool,
}

fn deferred_surface_unpack_at(pixel: vec2u, g0: vec4u) -> DeferredSurfaceUnpacked {
  var out: DeferredSurfaceUnpacked;
  let diff_occ = unpack4x8unorm(g0.x);
  let f0_r = unpack4x8unorm(g0.y);
  let mapped = deferred_oct_decode(unpack2x16snorm(g0.z));
  let flags = g0.w;
  let geom = deferred_unpack_oct8((flags >> 8u) & 0xffffu);

  var mat: StandardMaterial;
  mat.diffuse = diff_occ.rgb * diff_occ.rgb;
  mat.roughness = max(f0_r.a, 0.04);
  mat.occlusion = diff_occ.a;
  mat.specularF0 = f0_r.rgb * f0_r.rgb;
  mat.specularF90 = 1.0;
  mat.energyCompensation = vec3f(1.0);
  mat.emissive = vec3f(0.0);
  mat.translucency = vec3f(0.0);
  mat.translucencyWeight = 0.0;
  mat.subsurfaceThickness = 0.35;
  mat.subsurfacePower = 12.0;
  mat.coatFactor = 0.0;
  mat.coatRoughness = 1.0;
  mat.coatNormal = mapped;

  var base_radiance = vec3f(0.0);
  var canopy_atten = 1.0;

  if ((flags & ${OPAQUE_DEFERRED_EXT_MASK}u) != 0u) {
    let g1 = textureLoad(deferred_gbuf, vec2i(pixel), 1, 0);
    let ext_w = unpack4x8unorm(g1.w);
    if ((flags & ${OPAQUE_DEFERRED_FLAG_EMISSIVE}u) != 0u) {
      base_radiance = deferred_unpack_rgb9e5(g1.x);
    }
    if ((flags & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
      canopy_atten = ext_w.z;
    }
    let has_coat = (flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
    if (has_coat) {
      mat.coatFactor = ext_w.x;
      mat.coatRoughness = max(ext_w.y, 0.04);
      mat.coatNormal = deferred_oct_decode(unpack2x16snorm(g1.y));
    }
    if ((flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u) {
      let trans = unpack4x8unorm(g1.z);
      mat.translucency = trans.rgb;
      mat.translucencyWeight = trans.a;
      if (!has_coat) {
        let sub_p = unpack4x8unorm(g1.y);
        mat.subsurfaceThickness = sub_p.x;
        mat.subsurfacePower = 0.5 + sub_p.y * 63.5;
      } else {
        mat.subsurfaceThickness = ext_w.w;
      }
    }
  }

  out.material = mat;
  out.mapped_normal = mapped;
  out.geometry_normal = geom;
  out.base_radiance = base_radiance;
  out.canopy_atten = canopy_atten;
  out.seed_meta = (flags >> 3u) & 7u;
  out.flags = flags;
  out.receives_shadow = (flags & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
  return out;
}
`;
