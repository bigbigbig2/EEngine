import {
  CLOSURE_PIXEL_FLAG_CANOPY,
  CLOSURE_PIXEL_FLAG_COAT,
  CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL,
  CLOSURE_PIXEL_FLAG_EMISSIVE,
  CLOSURE_PIXEL_FLAG_SLAB2,
  CLOSURE_PIXEL_FLAG_TRANSLUCENCY,
  CLOSURE_TILE_FLAG_CANOPY,
  CLOSURE_TILE_FLAG_COAT,
  CLOSURE_TILE_FLAG_EMISSIVE,
  CLOSURE_TILE_FLAG_SLAB2,
  CLOSURE_TILE_FLAG_TRANSLUCENCY,
  SPARSE_CLOSURE_POOL_CODEC_WGSL,
  SPARSE_CLOSURE_POOL_READ_WGSL
} from "../gpu/SparseTileClosurePoolAbi.js";

/**
 * Shared Split Unified MRT G-Buffer (`16 B/px` core `RT0..RT2`) + Card G.3 `8x8` Dual-Bitmap `POPC`
 * Variable-Slab (`0 / 16 / 32 B/px`) OpenPBR 1.1 Sparse Closure Pool codec and reader.
 *
 * Full-screen `RT3` (`31.64 MiB` @ 1080p) and `Scope 365 Extended HW MRT` (`40 B > 32 B` WebGPU Core)
 * are RETIRED. Main HW MRT is strictly `RT0 (4 B) + RT1 (4 B) + RT2 (8 B) = 16 B/px`
 * (`renderTargetPixelByteCost = 24 B <= 32 B` Core WebGPU spec):
 *   - `RT0` (`rgba8unorm`, 4 B/px): `vec4f(sqrt(diffuse.rgb), occlusion)` (hardware UNORM8)
 *   - `RT1` (`rgba8unorm`, 4 B/px): `vec4f(sqrt(F0.rgb), sqrt(roughness))` (floorless quadratic UNORM8)
 *   - `RT2` (`rg32uint`,   8 B/px): `vec2u(pack2x16snorm(oct16(mapped_normal)), flags)`
 *   - `closure_pool` (`storage array<u32>`, 0 B when zero extended materials):
 *       `32 B/tile` dual-bitmap POPC headers + variable `16 B Slab 1` + on-demand `16 B Slab 2`.
 *
 * `RT2.y` (`flags`) bit allocation (32 bits, zero overlap):
 *   - bit  0      : OPAQUE_DEFERRED_FLAG_VALID (`0x00000001`)
 *   - bit  1      : OPAQUE_DEFERRED_FLAG_TRANSLUCENT (`0x00000002`)
 *   - bit  2      : OPAQUE_DEFERRED_FLAG_COAT (`0x00000004`)
 *   - bits 3..5   : `seed_meta` (3 bits: motion_valid + 2-bit coverage code)
 *   - bit  6      : OPAQUE_DEFERRED_FLAG_EMISSIVE (`0x00000040`)
 *   - bit  7      : OPAQUE_DEFERRED_FLAG_CANOPY (`0x00000080`)
 *   - bits 8..23  : `geom_oct8` (16-bit signed octahedral geometry normal, ~0.4 deg step)
 *   - bit  24     : OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW (`0x01000000`)
 *   - bits 25..31 : 7-bit `frame_tag` (`(frame_index & 0x7fu) << 25u`, epoch clear every 128 frames on 8 B/px RT2 only)
 */

/** Fast-path Split Unified MRT footprint: RT0 (4 B) + RT1 (4 B) + RT2 (8 B) = 16 B/px (`renderTargetPixelByteCost = 24 B <= 32 B`). */
export const OPAQUE_DEFERRED_FAST_STRIDE_BYTES = 16;
export const OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES = 16;

export const OPAQUE_DEFERRED_RT0_FORMAT = "rgba8unorm" as const;
export const OPAQUE_DEFERRED_RT1_FORMAT = "rgba8unorm" as const;
export const OPAQUE_DEFERRED_RT2_FORMAT = "rg32uint" as const;

/** Group 0 non-colliding bindings in Compute Pass 1 `native_surface.ts`. */
export const OPAQUE_DEFERRED_RT0_BINDING = 3;
export const OPAQUE_DEFERRED_RT1_BINDING = 6;
export const OPAQUE_DEFERRED_RT2_BINDING = 9;
/** Single-buffer Sparse Tile Closure Pool storage binding (replaces retired full-screen RT3 1:1). */
export const OPAQUE_DEFERRED_CLOSURE_POOL_BINDING = 10;

export const OPAQUE_DEFERRED_FLAG_VALID = 1;
export const OPAQUE_DEFERRED_FLAG_TRANSLUCENT = 2;
export const OPAQUE_DEFERRED_FLAG_COAT = 4;
export const OPAQUE_DEFERRED_FLAG_EMISSIVE = 64;
export const OPAQUE_DEFERRED_FLAG_CANOPY = 128;
export const OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW = 0x01000000;
export const OPAQUE_DEFERRED_FRAME_TAG_SHIFT = 25;
export const OPAQUE_DEFERRED_FRAME_TAG_MASK = 0x7f;
export const OPAQUE_DEFERRED_VALID_TAG_MASK = 0xfe000001;

/** Sparse closure presence bitmask (only ~5-15% of pixels touch closure_pool). */
export const OPAQUE_DEFERRED_EXT_MASK =
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT |
  OPAQUE_DEFERRED_FLAG_COAT |
  OPAQUE_DEFERRED_FLAG_EMISSIVE |
  OPAQUE_DEFERRED_FLAG_CANOPY;

/** Sparse closure mask required by Pass 2A (omits EMISSIVE which is only consumed by Pass 2B). */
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

// Signed 8-bit x 2 octahedral packing for geometry_normal & distinct coat normals (exact 0 on axis-aligned faces, ~0.4 deg step).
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

// Floorless quadratic UNORM8 roughness codec: u = round(sqrt(r) * 255), r = max(0.002, (u/255)^2).
// Unlocks true mirror peaks (r = 0.002..0.04) and 0.024 rain puddles with 0 B extra G-Buffer cost.
fn deferred_encode_roughness(r: f32) -> f32 {
  return sqrt(clamp(r, 0.0, 1.0));
}

fn deferred_decode_roughness(enc: f32) -> f32 {
  let t = clamp(enc, 0.0, 1.0);
  return max(0.002, t * t);
}
`;

export const DEFERRED_RGB9E5_CODEC_WGSL = /* wgsl */ `
// IEEE / DXGI shared-exponent RGB9E5 HDR codec ([0, 65408] in 1 u32 = 4 B/px) for sparse Slab 1 emissive.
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

/**
 * Shared pure packer returning Split Unified MRT (`RT0..RT2`) + optional variable-slab OpenPBR 1.1
 * closure records (`Slab 1` + on-demand `Slab 2`) for Pass 1 (`NativeSurface`) and `Fast HW MRT`.
 */
export const DEFERRED_PACK_MRT_WGSL = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_CODEC_WGSL}

struct DeferredPackedMrt {
  rt0: vec4f,
  rt1: vec4f,
  rt2: vec2u,
  has_slab1: bool,
  has_slab2: bool,
  tile_flags: u32,
  slab1: vec4u,
  slab2: vec4u,
}

fn deferred_pack_mrt(
  material: StandardMaterial,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  base_radiance: vec3f,
  canopy_atten: f32,
  seed_meta: u32,
  receives_shadow: bool,
  frame_index: u32
) -> DeferredPackedMrt {
  let diff_enc = sqrt(clamp(material.diffuse, vec3f(0.0), vec3f(1.0)));
  let f0_enc = sqrt(clamp(material.specularF0, vec3f(0.0), vec3f(1.0)));
  let has_translucency = material.translucencyWeight > 0.0;
  let has_coat = material.coatFactor > 0.0;
  let has_emissive = any(base_radiance > vec3f(1.0e-6));
  let has_canopy = canopy_atten < 0.999;
  let frame_tag = (frame_index & ${OPAQUE_DEFERRED_FRAME_TAG_MASK}u) << ${OPAQUE_DEFERRED_FRAME_TAG_SHIFT}u;
  let geom_oct8 = deferred_pack_oct8(geometry_normal);
  let flags = ${OPAQUE_DEFERRED_FLAG_VALID}u |
    frame_tag |
    select(0u, ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u, receives_shadow) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u, has_translucency) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_COAT}u, has_coat) |
    ((seed_meta & 7u) << 3u) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_EMISSIVE}u, has_emissive) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_CANOPY}u, has_canopy) |
    (geom_oct8 << 8u);

  let rt0 = vec4f(diff_enc, clamp(material.occlusion, 0.0, 1.0));
  let rt1 = vec4f(f0_enc, deferred_encode_roughness(material.roughness));
  let rt2 = vec2u(pack2x16snorm(deferred_oct_encode(mapped_normal)), flags);

  let has_slab2 = has_translucency;
  let has_slab1 = has_emissive || has_coat || has_canopy || has_slab2;
  var tile_flags = 0u;
  var slab1 = vec4u(0u);
  var slab2 = vec4u(0u);

  if (has_slab1) {
    if (has_emissive) { tile_flags |= ${CLOSURE_TILE_FLAG_EMISSIVE}u; }
    if (has_coat) { tile_flags |= ${CLOSURE_TILE_FLAG_COAT}u; }
    if (has_translucency) { tile_flags |= ${CLOSURE_TILE_FLAG_TRANSLUCENCY}u; }
    if (has_canopy) { tile_flags |= ${CLOSURE_TILE_FLAG_CANOPY}u; }
    if (has_slab2) { tile_flags |= ${CLOSURE_TILE_FLAG_SLAB2}u; }

    var pflags = 0u;
    if (has_emissive) { pflags |= ${CLOSURE_PIXEL_FLAG_EMISSIVE}u; }
    if (has_coat) { pflags |= ${CLOSURE_PIXEL_FLAG_COAT}u; }
    if (has_translucency) { pflags |= ${CLOSURE_PIXEL_FLAG_TRANSLUCENCY}u; }
    if (has_canopy) { pflags |= ${CLOSURE_PIXEL_FLAG_CANOPY}u; }
    if (has_slab2) { pflags |= ${CLOSURE_PIXEL_FLAG_SLAB2}u; }
    let coat_same_n = !has_coat || dot(material.coatNormal, mapped_normal) > 0.9999;
    if (coat_same_n) { pflags |= ${CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL}u; }

    let w0 = select(0u, deferred_pack_rgb9e5(base_radiance), has_emissive);
    // OpenPBR 1.1 Slab 1: w1 = (coat_weight, coat_rough_enc, coat_darkening=1.0, coat_eta_norm=1.5->0.333)
    let w1 = pack4x8unorm(vec4f(
      clamp(material.coatFactor, 0.0, 1.0),
      deferred_encode_roughness(material.coatRoughness),
      1.0,
      (1.5 - 1.0) / 1.5
    ));
    let coat_oct = select(deferred_pack_oct8(material.coatNormal), 0u, coat_same_n);
    let w2 = (coat_oct & 0xffffu) | ((pflags & 255u) << 24u);
    let canopy_u8 = u32(round(clamp(canopy_atten, 0.0, 1.0) * 255.0)) & 255u;
    let w3 = closure_pack_rgb565(vec3f(1.0)) | (canopy_u8 << 16u);
    slab1 = vec4u(w0, w1, w2, w3);

    if (has_slab2) {
      let sub_thick_u8 = u32(round(clamp(material.subsurfaceThickness, 0.0, 1.0) * 255.0)) & 255u;
      let sub_pow_u8 = u32(round(clamp((material.subsurfacePower - 0.5) * (1.0 / 63.5), 0.0, 1.0) * 255.0)) & 255u;
      slab2 = vec4u(
        pack4x8unorm(vec4f(1.0, 1.0, 1.0, 0.0)),
        0u,
        closure_pack_rgb565(vec3f(1.0)) | (sub_thick_u8 << 16u) | (sub_pow_u8 << 24u),
        pack4x8unorm(vec4f(clamp(material.translucency, vec3f(0.0), vec3f(1.0)), clamp(material.translucencyWeight, 0.0, 1.0)))
      );
    }
  }
  return DeferredPackedMrt(rt0, rt1, rt2, has_slab1, has_slab2, tile_flags, slab1, slab2);
}

struct DeferredPackedFastMrt {
  rt0: vec4f,
  rt1: vec4f,
  rt2: vec2u,
}

fn deferred_pack_mrt_fast(
  diffuse: vec3f,
  specular_f0: vec3f,
  roughness: f32,
  occlusion: f32,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  seed_meta: u32,
  receives_shadow: bool,
  frame_index: u32
) -> DeferredPackedFastMrt {
  let diff_enc = sqrt(clamp(diffuse, vec3f(0.0), vec3f(1.0)));
  let f0_enc = sqrt(clamp(specular_f0, vec3f(0.0), vec3f(1.0)));
  let frame_tag = (frame_index & ${OPAQUE_DEFERRED_FRAME_TAG_MASK}u) << ${OPAQUE_DEFERRED_FRAME_TAG_SHIFT}u;
  let geom_oct8 = deferred_pack_oct8(geometry_normal);
  let flags = ${OPAQUE_DEFERRED_FLAG_VALID}u |
    frame_tag |
    select(0u, ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u, receives_shadow) |
    ((seed_meta & 7u) << 3u) |
    (geom_oct8 << 8u);
  return DeferredPackedFastMrt(
    vec4f(diff_enc, clamp(occlusion, 0.0, 1.0)),
    vec4f(f0_enc, deferred_encode_roughness(roughness)),
    vec2u(pack2x16snorm(deferred_oct_encode(mapped_normal)), flags)
  );
}
`;

/** Lightweight Split MRT RT2 normal reader for ContactAO / GI (reads ONLY 8 B/px `RT2`). */
export const DEFERRED_SURFACE_READ_NORMAL_WGSL = /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}

struct DeferredNormalSample {
  mapped_normal: vec3f,
  valid: bool,
}

fn deferred_read_mapped_normal(rt2_tex: texture_2d<u32>, pixel: vec2i, frame_index: u32) -> DeferredNormalSample {
  let rt2 = textureLoad(rt2_tex, pixel, 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, frame_index)) {
    return DeferredNormalSample(vec3f(0.0, 0.0, 1.0), false);
  }
  return DeferredNormalSample(deferred_oct_decode(unpack2x16snorm(rt2.x)), true);
}

fn deferred_read_geom_normal(rt2_tex: texture_2d<u32>, pixel: vec2i, frame_index: u32) -> DeferredNormalSample {
  let rt2 = textureLoad(rt2_tex, pixel, 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, frame_index)) {
    return DeferredNormalSample(vec3f(0.0, 0.0, 1.0), false);
  }
  return DeferredNormalSample(deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu), true);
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
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}

struct DeferredLocalSurfaceUnpacked {
  material: StandardMaterial,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  canopy_atten: f32,
}

fn deferred_surface_unpack_local_with_s1(pixel: vec2u, rt2: vec2u, s1: ClosureSlab1Load) -> DeferredLocalSurfaceUnpacked {
  var out: DeferredLocalSurfaceUnpacked;
  let diff_occ = textureLoad(deferred_rt0, vec2i(pixel), 0);
  let f0_r = textureLoad(deferred_rt1, vec2i(pixel), 0);
  let mapped = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let flags = rt2.y;
  let geom = deferred_unpack_oct8((flags >> 8u) & 0xffffu);

  var mat: StandardMaterial;
  mat.diffuse = diff_occ.rgb * diff_occ.rgb;
  mat.roughness = deferred_decode_roughness(f0_r.a);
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
  if (s1.valid) {
    if ((flags & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
      canopy_atten = closure_slab1_canopy_atten(s1);
    }
    if ((flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u) {
      mat.coatFactor = closure_slab1_coat_weight(s1);
      mat.coatRoughness = closure_slab1_coat_roughness(s1);
      mat.coatNormal = closure_slab1_coat_normal(s1, mapped);
    }
    if ((flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u) {
      let s2 = closure_pool_load_slab2(s1);
      if (s2.valid) {
        mat.translucency = closure_slab2_translucency_color(s2);
        mat.translucencyWeight = closure_slab2_translucency_weight(s2);
        mat.subsurfaceThickness = closure_slab2_subsurface_thickness(s2);
        mat.subsurfacePower = closure_slab2_subsurface_power(s2);
      }
    }
  }

  out.material = mat;
  out.mapped_normal = mapped;
  out.geometry_normal = geom;
  out.canopy_atten = canopy_atten;
  return out;
}

fn deferred_surface_unpack_local(pixel: vec2u, rt2: vec2u) -> DeferredLocalSurfaceUnpacked {
  var s1 = ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  if ((rt2.y & ${OPAQUE_DEFERRED_LOCAL_EXT_MASK}u) != 0u && closure_pool_active()) {
    s1 = closure_pool_load_slab1(pixel);
  }
  return deferred_surface_unpack_local_with_s1(pixel, rt2, s1);
}

fn deferred_unpack_local_fast(pixel: vec2u, mapped_normal: vec3f) -> StandardMaterial {
  let occ = textureLoad(deferred_rt0, vec2i(pixel), 0).a;
  let f0_r = textureLoad(deferred_rt1, vec2i(pixel), 0);
  return StandardMaterial(
    vec3f(1.0),
    deferred_decode_roughness(f0_r.a),
    occ,
    f0_r.rgb * f0_r.rgb,
    1.0,
    vec3f(1.0),
    vec3f(0.0),
    vec3f(0.0),
    0.0,
    12.0,
    0.35,
    1.0,
    0.0,
    1.0,
    mapped_normal
  );
}

fn deferred_read_coat_normal_from_s1(s1: ClosureSlab1Load, flags: u32, fallback: vec3f) -> vec3f {
  if ((flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u && s1.valid && closure_slab1_coat_weight(s1) > 0.0) {
    return closure_slab1_coat_normal(s1, fallback);
  }
  return fallback;
}

fn deferred_read_coat_normal(pixel: vec2u, flags: u32, fallback: vec3f) -> vec3f {
  if ((flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u && closure_pool_active()) {
    let s1 = closure_pool_load_slab1(pixel);
    if (s1.valid && closure_slab1_coat_weight(s1) > 0.0) {
      return closure_slab1_coat_normal(s1, fallback);
    }
  }
  return fallback;
}

fn deferred_read_canopy_atten(pixel: vec2u, flags: u32) -> f32 {
  if ((flags & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u && closure_pool_active()) {
    let s1 = closure_pool_load_slab1(pixel);
    if (s1.valid) {
      return closure_slab1_canopy_atten(s1);
    }
  }
  return 1.0;
}
`;

export const DEFERRED_UNPACK_WGSL = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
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

fn deferred_surface_unpack_at(pixel: vec2u, rt2: vec2u) -> DeferredSurfaceUnpacked {
  var out: DeferredSurfaceUnpacked;
  let diff_occ = textureLoad(deferred_rt0, vec2i(pixel), 0);
  let f0_r = textureLoad(deferred_rt1, vec2i(pixel), 0);
  let mapped = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let flags = rt2.y;
  let geom = deferred_unpack_oct8((flags >> 8u) & 0xffffu);

  var mat: StandardMaterial;
  mat.diffuse = diff_occ.rgb * diff_occ.rgb;
  mat.roughness = deferred_decode_roughness(f0_r.a);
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

  if ((flags & ${OPAQUE_DEFERRED_EXT_MASK}u) != 0u && closure_pool_active()) {
    let s1 = closure_pool_load_slab1(pixel);
    if (s1.valid) {
      if ((flags & ${OPAQUE_DEFERRED_FLAG_EMISSIVE}u) != 0u) {
        base_radiance = closure_slab1_emissive(s1);
      }
      if ((flags & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
        canopy_atten = closure_slab1_canopy_atten(s1);
      }
      if ((flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u) {
        mat.coatFactor = closure_slab1_coat_weight(s1);
        mat.coatRoughness = closure_slab1_coat_roughness(s1);
        mat.coatNormal = closure_slab1_coat_normal(s1, mapped);
      }
      if ((flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u) {
        let s2 = closure_pool_load_slab2(s1);
        if (s2.valid) {
          mat.translucency = closure_slab2_translucency_color(s2);
          mat.translucencyWeight = closure_slab2_translucency_weight(s2);
          mat.subsurfaceThickness = closure_slab2_subsurface_thickness(s2);
          mat.subsurfacePower = closure_slab2_subsurface_power(s2);
        }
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
