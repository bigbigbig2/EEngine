import {
  CLOSURE_PIXEL_FLAG_CANOPY,
  CLOSURE_PIXEL_FLAG_INDEPENDENT,
  CLOSURE_PIXEL_FLAG_COAT,
  CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL,
  CLOSURE_PIXEL_FLAG_EMISSIVE,
  CLOSURE_PIXEL_FLAG_SLAB2,
  CLOSURE_PIXEL_FLAG_THIN_FILM,
  CLOSURE_PIXEL_FLAG_TRANSLUCENCY,
  CLOSURE_TILE_FLAG_CANOPY,
  CLOSURE_TILE_FLAG_F90,
  CLOSURE_TILE_FLAG_INDEPENDENT,
  CLOSURE_TILE_FLAG_COAT,
  CLOSURE_TILE_FLAG_EMISSIVE,
  CLOSURE_TILE_FLAG_THIN_FILM,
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
 *   - bit  0      : ordinary valid pixel. COAT without bit 0 denotes valid, zero-slab water film.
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
export const OPAQUE_DEFERRED_RT3_AUX_FORMAT = "r32uint" as const;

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

fn deferred_is_water_coat(flags: u32) -> bool {
  return (flags & ${OPAQUE_DEFERRED_FLAG_VALID | OPAQUE_DEFERRED_FLAG_COAT}u) == ${OPAQUE_DEFERRED_FLAG_COAT}u;
}

fn deferred_has_pixel(flags: u32) -> bool {
  return (flags & ${OPAQUE_DEFERRED_FLAG_VALID}u) != 0u || deferred_is_water_coat(flags);
}

fn deferred_is_valid_pixel(flags: u32, frame_index: u32) -> bool {
  return deferred_has_pixel(flags) &&
    (flags >> ${OPAQUE_DEFERRED_FRAME_TAG_SHIFT}u) == (frame_index & ${OPAQUE_DEFERRED_FRAME_TAG_MASK}u);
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

// Private base RT1 code 0 means an authored zero base-specular lobe. Positive
// lobes reserve code >=1; codes 0/1 previously both decoded to floor .002.
// Do not use the base codec for independent coat roughness.
fn deferred_encode_base_roughness(r:f32,f90:f32)->f32 {
  return select(max(1.0/255.0,deferred_encode_roughness(r)),0.0,f90==0.0);
}
fn deferred_base_f90(enc:f32)->f32 {return select(1.0,0.0,enc==0.0);}
fn deferred_decode_base_roughness(enc:f32)->f32 {
  return select(deferred_decode_roughness(enc),1.0,enc==0.0);
}

// M5 Zero-Slab Physical Water-Film Clearcoat Codec (IOR = 1.333 -> F0 = 0.02037, 0 B SparseTileClosurePool):
// Only the producer can declare a zero-slab water film: COAT=1 and VALID=0.
// In that encoding, bits 6 and 7 are the water level, including q=0.
fn deferred_encode_water_coat_bits(water_coat: f32) -> u32 {
  if (!(water_coat > 0.02)) {
    return 0u;
  }
  let q = clamp(u32(floor(clamp(water_coat, 0.0, 1.0) * 3.999)), 0u, 3u);
  return ${OPAQUE_DEFERRED_FLAG_COAT}u | ((q & 1u) << 6u) | (((q >> 1u) & 1u) << 7u);
}

fn deferred_decode_water_coat(flags: u32) -> vec2f {
  if (!deferred_is_water_coat(flags)) {
    return vec2f(0.0, 1.0);
  }
  let q = ((flags >> 6u) & 1u) | (((flags >> 7u) & 1u) << 1u);
  let w = select(select(0.28, 0.56, q == 1u), select(0.82, 1.00, q == 3u), q >= 2u);
  let r = select(select(0.140, 0.085, q == 1u), select(0.045, 0.020, q == 3u), q >= 2u);
  return vec2f(w, r);
}
`;

export const DEFERRED_RGB9E5_CODEC_WGSL = /* wgsl */ `
// Zero-SFU IEEE / DXGI shared-exponent RGB9E5 HDR codec ([0, 65408] in 1 u32 = 4 B/px).
// Extracts exponent via float32 bitcast (0 log2, 0 exp2, 0 divisions).
fn deferred_pack_rgb9e5(rgb_in: vec3f) -> u32 {
  let rgb = clamp(rgb_in, vec3f(0.0), vec3f(65408.0));
  let max_c = max(rgb.x, max(rgb.y, rgb.z));
  if (!(max_c > 1.0e-7)) {
    return 0u;
  }
  let exp_raw = i32((bitcast<u32>(max_c) >> 23u) & 0xffu) - 127;
  var exp_final = u32(clamp(exp_raw + 16, 0, 31));
  var inv_scale = bitcast<f32>((151u - exp_final) << 23u);
  if (max_c * inv_scale >= 511.5 && exp_final < 31u) {
    exp_final += 1u;
    inv_scale *= 0.5;
  }
  let r = min(u32(rgb.x * inv_scale + 0.5), 511u);
  let g = min(u32(rgb.y * inv_scale + 0.5), 511u);
  let b = min(u32(rgb.z * inv_scale + 0.5), 511u);
  return r | (g << 9u) | (b << 18u) | (exp_final << 27u);
}

fn deferred_unpack_rgb9e5(packed: u32) -> vec3f {
  if (packed == 0u) {
    return vec3f(0.0);
  }
  let scale = bitcast<f32>(((packed >> 27u) + 103u) << 23u);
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
  eon_u8: u32,
  tile_flags: u32,
  slab1: vec4u,
  slab2: vec4u,
  f90_tail:u32,
}

// Spatiotemporal IGN dither (+/- 0.5 LSB of UNORM8) eliminates systematic 8-bit chromaticity drift and
// concentric floor banding on mid/dark surfaces (0 B/px extra bandwidth, unbiased across TAA) while
// preserving exact 0.0 (pure metals keep 0 diffuse) and exact 1.0 (White Furnace stays bit-exact 1.0000).
fn deferred_unorm8_dither_vec3(v: vec3f, pixel: vec2u, frame_index: u32) -> vec3f {
  let p = vec2f(pixel) + vec2f(f32(frame_index & 63u) * 5.588238, f32(frame_index & 63u) * 3.178392);
  let d = (fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715)))) - 0.5) * (1.0 / 255.0);
  let interior = (v > vec3f(1.0e-5)) & (v < vec3f(0.9999));
  return clamp(v + select(vec3f(0.0), vec3f(d), interior), vec3f(0.0), vec3f(1.0));
}

fn deferred_pack_mrt(
  pixel: vec2u,
  material: StandardMaterial,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  base_radiance: vec3f,
  canopy_atten: f32,
  seed_meta: u32,
  receives_shadow: bool,
  frame_index: u32,
  dither_frame: u32
) -> DeferredPackedMrt {
  let diff_enc = deferred_unorm8_dither_vec3(sqrt(clamp(material.diffuse, vec3f(0.0), vec3f(1.0))), pixel, dither_frame);
  let f0_enc = deferred_unorm8_dither_vec3(sqrt(clamp(material.specularF0, vec3f(0.0), vec3f(1.0))), pixel, dither_frame + 17u);
  let raw_coat_factor = material.coatFactor;
  let zero_slab_water_coat = max(-raw_coat_factor, 0.0);
  let authored_coat_factor = max(raw_coat_factor, 0.0);
  let has_translucency = material.translucencyWeight > 0.0;
  let has_authored_coat = authored_coat_factor > 0.0;
  let has_emissive = any(base_radiance > vec3f(1.0e-6));
  let has_canopy = canopy_atten < 0.999;
  let has_eon = material.diffuseRoughness > 0.002;
  let has_thin_film = material.thinFilmWeight > 0.002 && material.thinFilmThicknessNm > 0.5;
  let has_f82 = any(material.f82Tint < vec3f(0.995));
  let has_aniso = material.anisotropyStrength > 0.002;
  let has_fuzz = material.fuzzWeight > 0.002;
  let has_thin_film_slab2 =
    has_thin_film &&
    !has_translucency &&
    (material.thinFilmWeight < 0.995 || abs(material.thinFilmIor - 1.3) > 0.01);
  let has_slab2 = has_translucency || has_f82 || has_aniso || has_fuzz || has_thin_film_slab2;
  // Zero-slab water coat NEVER allocates SparseTileClosurePool Slab 1 on fast materials!
  // EON's original threshold and quantization are independent of actual Slab1.
  let eon_u8 = select(0u, u32(round(clamp(material.diffuseRoughness, 0.0, 1.0) * 255.0)) & 255u, has_eon);
  let has_independent = material.independentKind != 0u;
  let has_f90=!has_independent&&material.specularF90>0.0&&material.specularF90<1.0;
  let has_slab1 = has_emissive || has_authored_coat || has_canopy || has_thin_film || has_slab2 || has_independent||has_f90;
  let has_coat = has_authored_coat || (has_slab1 && zero_slab_water_coat > 0.02);
  let zero_slab_coat_bits = select(deferred_encode_water_coat_bits(zero_slab_water_coat), 0u, has_slab1);
  let frame_tag = (frame_index & ${OPAQUE_DEFERRED_FRAME_TAG_MASK}u) << ${OPAQUE_DEFERRED_FRAME_TAG_SHIFT}u;
  let geom_oct8 = deferred_pack_oct8(geometry_normal);
  let flags = select(${OPAQUE_DEFERRED_FLAG_VALID}u, 0u, zero_slab_coat_bits != 0u) |
    frame_tag |
    select(0u, ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u, receives_shadow) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u, has_translucency) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_COAT}u, has_coat) |
    ((seed_meta & 7u) << 3u) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_EMISSIVE}u, has_emissive) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_CANOPY}u, has_canopy) |
    zero_slab_coat_bits |
    (geom_oct8 << 8u);

  let rt0 = vec4f(diff_enc, clamp(material.occlusion, 0.0, 1.0));
  let rt1 = vec4f(f0_enc, deferred_encode_base_roughness(material.roughness,select(material.specularF90,1.0,has_independent&&any(material.specularF0>vec3f(0.0)))));
  let rt2 = vec2u(pack2x16snorm(deferred_oct_encode(mapped_normal)), flags);
  var tile_flags = 0u;
  var slab1 = vec4u(0u);
  var slab2 = vec4u(0u);
  var f90_tail=0u;

  if (has_slab1) {
    if (has_emissive) { tile_flags |= ${CLOSURE_TILE_FLAG_EMISSIVE}u; }
    if (has_coat) { tile_flags |= ${CLOSURE_TILE_FLAG_COAT}u; }
    if (has_translucency) { tile_flags |= ${CLOSURE_TILE_FLAG_TRANSLUCENCY}u; }
    if (has_canopy) { tile_flags |= ${CLOSURE_TILE_FLAG_CANOPY}u; }
    if (has_thin_film) { tile_flags |= ${CLOSURE_TILE_FLAG_THIN_FILM}u; }
    if (has_slab2) { tile_flags |= ${CLOSURE_TILE_FLAG_SLAB2}u; }
    if (has_independent || has_f90) { tile_flags |= ${CLOSURE_TILE_FLAG_INDEPENDENT}u; }
    if (has_f90) { tile_flags |= ${CLOSURE_TILE_FLAG_F90}u; }

    var pflags = 0u;
    if (has_emissive) { pflags |= ${CLOSURE_PIXEL_FLAG_EMISSIVE}u; }
    if (has_coat) { pflags |= ${CLOSURE_PIXEL_FLAG_COAT}u; }
    if (has_translucency) { pflags |= ${CLOSURE_PIXEL_FLAG_TRANSLUCENCY}u; }
    if (has_canopy) { pflags |= ${CLOSURE_PIXEL_FLAG_CANOPY}u; }
    if (has_thin_film) { pflags |= ${CLOSURE_PIXEL_FLAG_THIN_FILM}u; }
    if (has_slab2) { pflags |= ${CLOSURE_PIXEL_FLAG_SLAB2}u; }
    if (has_independent) { pflags |= ${CLOSURE_PIXEL_FLAG_INDEPENDENT}u; }
    let coat_same_n = !has_coat || dot(material.coatNormal, mapped_normal) > 0.9999;
    if (coat_same_n) { pflags |= ${CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL}u; }

    var w0 = select(0u, deferred_pack_rgb9e5(base_radiance), has_emissive);
    // OpenPBR 1.1 Slab 1: w1 = (coat_weight, coat_rough_enc, coat_darkening, coat_eta_norm=(ior-1)/1.5)
    let use_merged_water = !has_authored_coat && zero_slab_water_coat > 0.02;
    let merged_wc = deferred_decode_water_coat(deferred_encode_water_coat_bits(zero_slab_water_coat));
    let eff_slab_coat_w = select(authored_coat_factor, merged_wc.x, use_merged_water);
    let eff_slab_coat_r = select(material.coatRoughness, merged_wc.y, use_merged_water);
    let eff_slab_coat_dark = select(material.coatDarkening, 0.0, use_merged_water);
    let eff_slab_coat_ior = select(select(1.5, material.coatIor, material.coatIor >= 1.0), 1.333, use_merged_water);
    let coat_ior_clamped = clamp(eff_slab_coat_ior, 1.0, 2.5);
    var w1 = pack4x8unorm(vec4f(
      clamp(eff_slab_coat_w, 0.0, 1.0),
      deferred_encode_roughness(eff_slab_coat_r),
      clamp(eff_slab_coat_dark, 0.0, 1.0),
      (coat_ior_clamped - 1.0) * (1.0 / 1.5)
    ));
    let coat_oct = select(deferred_pack_oct8(material.coatNormal), 0u, coat_same_n);
    var source_selector=material.independentKind | select(0u,128u,has_independent&&material.roughness==0.0);
    if has_f90{
      if !has_emissive{source_selector=1u;w0=bitcast<u32>(material.specularF90);}
      else if !has_coat{source_selector=2u;w1=bitcast<u32>(material.specularF90);}
      else{source_selector=3u;f90_tail=bitcast<u32>(material.specularF90);}
    }
    let w2 = (coat_oct & 0xffffu) | ((source_selector & 255u) << 16u) | ((pflags & 255u) << 24u);
    let canopy_u8 = u32(round(clamp(canopy_atten, 0.0, 1.0) * 255.0)) & 255u;
    let thin_film_nm_u8 = select(
      0u,
      max(1u, u32(round(clamp(material.thinFilmThicknessNm * (1.0 / 1200.0), 0.0, 1.0) * 255.0)) & 255u),
      has_thin_film
    );
    let w3 = closure_pack_rgb565(clamp(material.coatTint, vec3f(0.0), vec3f(1.0))) |
      (canopy_u8 << 16u) |
      (thin_film_nm_u8 << 24u);
    // Independent source closures have no film/canopy/authored coat tint.
    // Reuse the otherwise neutral w3 as their actual 32-bit glossy normal.
    slab1 = vec4u(w0, w1, w2, select(w3, pack2x16snorm(deferred_oct_encode(material.independentGlossyNormal)), has_independent));

    if (has_slab2) {
      let aniso_oct = select(0u, deferred_pack_oct8(material.anisoTangent), has_aniso);
      let fuzz_w_u8 = u32(round(clamp(material.fuzzWeight, 0.0, 1.0) * 255.0)) & 255u;
      let fuzz_r_u8 = u32(round(clamp(material.fuzzRoughness, 0.0, 1.0) * 255.0)) & 255u;
      var s2_hi16 = 0u;
      if (has_translucency) {
        let sub_thick_u8 = u32(round(clamp(material.subsurfaceThickness, 0.0, 1.0) * 255.0)) & 255u;
        let sub_pow_u8 = u32(round(clamp((material.subsurfacePower - 0.5) * (1.0 / 63.5), 0.0, 1.0) * 255.0)) & 255u;
        s2_hi16 = sub_thick_u8 | (sub_pow_u8 << 8u);
      } else if (has_thin_film) {
        let tf_w_u8 = u32(round(clamp(material.thinFilmWeight, 0.0, 1.0) * 255.0)) & 255u;
        let tf_ior = clamp(select(1.3, material.thinFilmIor, material.thinFilmIor >= 1.0), 1.0, 2.5);
        let tf_ior_u8 = u32(round(((tf_ior - 1.0) * (1.0 / 1.5)) * 255.0)) & 255u;
        s2_hi16 = tf_w_u8 | (tf_ior_u8 << 8u);
      }
      slab2 = vec4u(
        pack4x8unorm(vec4f(clamp(material.f82Tint, vec3f(0.0), vec3f(1.0)), clamp(material.anisotropyStrength, 0.0, 1.0))),
        (aniso_oct & 0xffffu) | (fuzz_w_u8 << 16u) | (fuzz_r_u8 << 24u),
        closure_pack_rgb565(clamp(material.fuzzColor, vec3f(0.0), vec3f(1.0))) | (s2_hi16 << 16u),
        pack4x8unorm(vec4f(clamp(material.translucency, vec3f(0.0), vec3f(1.0)), clamp(material.translucencyWeight, 0.0, 1.0)))
      );
    }
  }
  return DeferredPackedMrt(rt0, rt1, rt2, has_slab1, has_slab2, eon_u8, tile_flags, slab1, slab2,f90_tail);
}

struct DeferredPackedFastMrt {
  rt0: vec4f,
  rt1: vec4f,
  rt2: vec2u,
}

struct DeferredPackedConstExtMrt {
  rt0: vec4f,
  rt1: vec4f,
  rt2: vec2u,
  rt3_aux: u32,
}

fn deferred_pack_mrt_const_ext(
  pixel: vec2u,
  diffuse: vec3f,
  specular_f0: vec3f,
  base_f90: f32,
  roughness: f32,
  occlusion: f32,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  seed_meta: u32,
  receives_shadow: bool,
  has_translucency: bool,
  has_coat: bool,
  has_emissive: bool,
  coat_roughness_aa: f32,
  coat_normal: vec3f,
  has_aniso: bool,
  aniso_tangent: vec3f,
  frame_index: u32,
  dither_frame: u32
) -> DeferredPackedConstExtMrt {
  let diff_enc = deferred_unorm8_dither_vec3(sqrt(clamp(diffuse, vec3f(0.0), vec3f(1.0))), pixel, dither_frame);
  let f0_enc = deferred_unorm8_dither_vec3(sqrt(clamp(specular_f0, vec3f(0.0), vec3f(1.0))), pixel, dither_frame + 17u);
  let frame_tag = (frame_index & ${OPAQUE_DEFERRED_FRAME_TAG_MASK}u) << ${OPAQUE_DEFERRED_FRAME_TAG_SHIFT}u;
  let geom_oct8 = deferred_pack_oct8(geometry_normal);
  let flags = ${OPAQUE_DEFERRED_FLAG_VALID}u |
    frame_tag |
    select(0u, ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u, receives_shadow) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u, has_translucency) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_COAT}u, has_coat) |
    ((seed_meta & 7u) << 3u) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_EMISSIVE}u, has_emissive) |
    (geom_oct8 << 8u);
  let coat_same_n = !has_coat || dot(coat_normal, mapped_normal) > 0.9999;
  let coat_rough_u8 = select(
    0u,
    u32(round(deferred_encode_roughness(coat_roughness_aa) * 255.0)) & 255u,
    has_coat
  );
  let aux_oct = select(
    select(0u, deferred_pack_oct8(coat_normal), has_coat && !coat_same_n),
    deferred_pack_oct8(aniso_tangent),
    has_aniso
  );
  let rt3_aux = (aux_oct & 0xffffu) | (coat_rough_u8 << 16u) | (select(0u, 1u, coat_same_n) << 24u);
  return DeferredPackedConstExtMrt(
    vec4f(diff_enc, clamp(occlusion, 0.0, 1.0)),
    vec4f(f0_enc, deferred_encode_base_roughness(roughness, base_f90)),
    vec2u(pack2x16snorm(deferred_oct_encode(mapped_normal)), flags),
    rt3_aux
  );
}

fn deferred_pack_mrt_fast(
  pixel: vec2u,
  diffuse: vec3f,
  specular_f0: vec3f,
  base_f90:f32,
  roughness: f32,
  occlusion: f32,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  seed_meta: u32,
  receives_shadow: bool,
  frame_index: u32,
  dither_frame: u32
) -> DeferredPackedFastMrt {
  let diff_enc = deferred_unorm8_dither_vec3(sqrt(clamp(diffuse, vec3f(0.0), vec3f(1.0))), pixel, dither_frame);
  let f0_enc = deferred_unorm8_dither_vec3(sqrt(clamp(specular_f0, vec3f(0.0), vec3f(1.0))), pixel, dither_frame + 17u);
  let frame_tag = (frame_index & ${OPAQUE_DEFERRED_FRAME_TAG_MASK}u) << ${OPAQUE_DEFERRED_FRAME_TAG_SHIFT}u;
  let geom_oct8 = deferred_pack_oct8(geometry_normal);
  let flags = ${OPAQUE_DEFERRED_FLAG_VALID}u |
    frame_tag |
    select(0u, ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u, receives_shadow) |
    ((seed_meta & 7u) << 3u) |
    (geom_oct8 << 8u);
  return DeferredPackedFastMrt(
    vec4f(diff_enc, clamp(occlusion, 0.0, 1.0)),
    vec4f(f0_enc, deferred_encode_base_roughness(roughness,base_f90)),
    vec2u(pack2x16snorm(deferred_oct_encode(mapped_normal)), flags)
  );
}

fn deferred_pack_mrt_fast_coat(
  pixel: vec2u,
  diffuse: vec3f,
  specular_f0: vec3f,
  base_f90:f32,
  roughness: f32,
  occlusion: f32,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  seed_meta: u32,
  receives_shadow: bool,
  frame_index: u32,
  dither_frame: u32,
  water_coat: f32
) -> DeferredPackedFastMrt {
  var p = deferred_pack_mrt_fast(
    pixel,
    diffuse,
    specular_f0,
    base_f90,
    roughness,
    occlusion,
    mapped_normal,
    geometry_normal,
    seed_meta,
    receives_shadow,
    frame_index,
    dither_frame
  );
  let water_bits = deferred_encode_water_coat_bits(water_coat);
  if (water_bits != 0u) {
    p.rt2.y = (p.rt2.y & ~${OPAQUE_DEFERRED_FLAG_VALID}u) | water_bits;
  }
  return p;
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
  mat.roughness = deferred_decode_base_roughness(f0_r.a);
  mat.occlusion = diff_occ.a;
  mat.specularF0 = f0_r.rgb * f0_r.rgb;
  mat.specularF90 = deferred_base_f90(f0_r.a);
  mat.energyCompensation = vec3f(1.0);
  mat.emissive = vec3f(0.0);
  mat.translucency = vec3f(0.0);
  mat.translucencyWeight = 0.0;
  mat.subsurfaceThickness = 0.35;
  mat.subsurfacePower = 12.0;
  mat.coatFactor = 0.0;
  mat.coatRoughness = 1.0;
  mat.coatNormal = mapped;
  mat.diffuseRoughness = closure_pool_eon_roughness(pixel);
  mat.f82Tint = vec3f(1.0);
  mat.coatTint = vec3f(1.0);
  mat.coatIor = 1.5;
  mat.coatDarkening = 1.0;
  mat.thinFilmWeight = 0.0;
  mat.thinFilmThicknessNm = 0.0;
  mat.thinFilmIor = 1.3;
  mat.fuzzWeight = 0.0;
  mat.fuzzRoughness = 0.5;
  mat.fuzzColor = vec3f(1.0);
  mat.anisotropyStrength = 0.0;
  mat.anisoTangent = vec3f(0.0);
  mat.independentKind = 0u;
  mat.independentGlossyNormal = mapped;

  var canopy_atten = 1.0;
  if (s1.valid && s1.pixel_flags != 0u) {
    mat.specularF90=closure_slab1_f90(s1,mat.specularF90);
    mat.independentKind = closure_slab1_independent_kind(s1);
    mat.independentGlossyNormal = closure_slab1_independent_normal(s1, mapped);
    if ((flags & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
      canopy_atten = closure_slab1_canopy_atten(s1);
    }
    if ((flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u) {
      mat.coatFactor = closure_slab1_coat_weight(s1);
      mat.coatRoughness = closure_slab1_coat_roughness(s1);
      mat.coatNormal = closure_slab1_coat_normal(s1, mapped);
      mat.coatTint = closure_slab1_coat_tint(s1);
      mat.coatIor = closure_slab1_coat_ior(s1);
      mat.coatDarkening = closure_slab1_coat_darkening(s1);
    }
    mat.thinFilmThicknessNm = closure_slab1_thin_film_nm(s1);
    let s2 = closure_pool_load_slab2(s1);
    mat.thinFilmWeight = closure_slab2_thin_film_weight(s1, s2);
    mat.thinFilmIor = closure_slab2_thin_film_ior(s1, s2);
    if (s2.valid) {
      mat.f82Tint = closure_slab2_f82_tint(s2);
      mat.anisotropyStrength = closure_slab2_anisotropy_strength(s2);
      mat.anisoTangent = closure_slab2_aniso_tangent(s2, vec3f(0.0));
      mat.fuzzWeight = closure_slab2_fuzz_weight(s2);
      mat.fuzzRoughness = closure_slab2_fuzz_roughness(s2);
      mat.fuzzColor = closure_slab2_fuzz_color(s2);
      if ((flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u) {
        mat.translucency = closure_slab2_translucency_color(s2);
        mat.translucencyWeight = closure_slab2_translucency_weight(s2);
        mat.subsurfaceThickness = closure_slab2_subsurface_thickness(s2);
        mat.subsurfacePower = closure_slab2_subsurface_power(s2);
      }
    }
  } else if (deferred_is_water_coat(flags)) {
    let wc = deferred_decode_water_coat(flags);
    mat.coatFactor = wc.x;
    mat.coatRoughness = wc.y;
    mat.coatNormal = mapped;
    mat.coatTint = vec3f(1.0);
    mat.coatIor = 1.333;
    mat.coatDarkening = 0.0;
  }

  out.material = mat;
  out.mapped_normal = mapped;
  out.geometry_normal = geom;
  out.canopy_atten = canopy_atten;
  return out;
}

fn deferred_surface_unpack_local(pixel: vec2u, rt2: vec2u) -> DeferredLocalSurfaceUnpacked {
  var s1 = ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  if (closure_pool_active()) {
    s1 = closure_pool_load_slab1(pixel);
  }
  return deferred_surface_unpack_local_with_s1(pixel, rt2, s1);
}

fn deferred_unpack_local_fast(pixel: vec2u, mapped_normal: vec3f) -> StandardMaterial {
  let occ = textureLoad(deferred_rt0, vec2i(pixel), 0).a;
  let f0_r = textureLoad(deferred_rt1, vec2i(pixel), 0);
  return StandardMaterial(
    vec3f(1.0),
    deferred_decode_base_roughness(f0_r.a),
    occ,
    f0_r.rgb * f0_r.rgb,
    deferred_base_f90(f0_r.a),
    vec3f(1.0),
    vec3f(0.0),
    vec3f(0.0),
    0.0,
    12.0,
    0.35,
    1.0,
    0.0,
    1.0,
    mapped_normal,
    closure_pool_eon_roughness(pixel),
    vec3f(1.0),
    vec3f(1.0),
    1.5,
    1.0,
    0.0,
    0.0,
    1.3,
    0.0,
    0.5,
    vec3f(1.0),
    0.0,
    vec3f(0.0),
    0u,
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
    if (s1.valid && s1.pixel_flags != 0u) {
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
  mat.roughness = deferred_decode_base_roughness(f0_r.a);
  mat.occlusion = diff_occ.a;
  mat.specularF0 = f0_r.rgb * f0_r.rgb;
  mat.specularF90 = deferred_base_f90(f0_r.a);
  mat.energyCompensation = vec3f(1.0);
  mat.emissive = vec3f(0.0);
  mat.translucency = vec3f(0.0);
  mat.translucencyWeight = 0.0;
  mat.subsurfaceThickness = 0.35;
  mat.subsurfacePower = 12.0;
  mat.coatFactor = 0.0;
  mat.coatRoughness = 1.0;
  mat.coatNormal = mapped;
  mat.diffuseRoughness = closure_pool_eon_roughness(pixel);
  mat.f82Tint = vec3f(1.0);
  mat.coatTint = vec3f(1.0);
  mat.coatIor = 1.5;
  mat.coatDarkening = 1.0;
  mat.thinFilmWeight = 0.0;
  mat.thinFilmThicknessNm = 0.0;
  mat.thinFilmIor = 1.3;
  mat.fuzzWeight = 0.0;
  mat.fuzzRoughness = 0.5;
  mat.fuzzColor = vec3f(1.0);
  mat.anisotropyStrength = 0.0;
  mat.anisoTangent = vec3f(0.0);
  mat.independentKind = 0u;
  mat.independentGlossyNormal = mapped;

  var base_radiance = vec3f(0.0);
  var canopy_atten = 1.0;

  var has_s1_valid = false;
  if (closure_pool_active()) {
    let s1 = closure_pool_load_slab1(pixel);
    if (s1.valid && s1.pixel_flags != 0u) {
      mat.specularF90=closure_slab1_f90(s1,mat.specularF90);
    mat.independentKind = closure_slab1_independent_kind(s1);
      mat.independentGlossyNormal = closure_slab1_independent_normal(s1, mapped);
      has_s1_valid = true;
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
        mat.coatTint = closure_slab1_coat_tint(s1);
        mat.coatIor = closure_slab1_coat_ior(s1);
        mat.coatDarkening = closure_slab1_coat_darkening(s1);
      }
      mat.thinFilmThicknessNm = closure_slab1_thin_film_nm(s1);
      let s2 = closure_pool_load_slab2(s1);
      mat.thinFilmWeight = closure_slab2_thin_film_weight(s1, s2);
      mat.thinFilmIor = closure_slab2_thin_film_ior(s1, s2);
      if (s2.valid) {
        mat.f82Tint = closure_slab2_f82_tint(s2);
        mat.anisotropyStrength = closure_slab2_anisotropy_strength(s2);
        mat.anisoTangent = closure_slab2_aniso_tangent(s2, vec3f(0.0));
        mat.fuzzWeight = closure_slab2_fuzz_weight(s2);
        mat.fuzzRoughness = closure_slab2_fuzz_roughness(s2);
        mat.fuzzColor = closure_slab2_fuzz_color(s2);
        if ((flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u) {
          mat.translucency = closure_slab2_translucency_color(s2);
          mat.translucencyWeight = closure_slab2_translucency_weight(s2);
          mat.subsurfaceThickness = closure_slab2_subsurface_thickness(s2);
          mat.subsurfacePower = closure_slab2_subsurface_power(s2);
        }
      }
    }
  }
  if (!has_s1_valid && deferred_is_water_coat(flags)) {
    let wc = deferred_decode_water_coat(flags);
    mat.coatFactor = wc.x;
    mat.coatRoughness = wc.y;
    mat.coatNormal = mapped;
    mat.coatTint = vec3f(1.0);
    mat.coatIor = 1.333;
    mat.coatDarkening = 0.0;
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
