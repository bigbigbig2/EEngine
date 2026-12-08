/**
 * Shared Split Unified MRT G-Buffer codec and reader for EEngine's G-Buffer-First deferred pipeline.
 *
 * Wave 2 Split Unified MRT layout (`16 B/px` Fast Path, `+16 B/px` lazy Extended Path):
 *   - `RT0` (`rgba8unorm`, 4 B/px): `vec4f(sqrt(diffuse.rgb), occlusion)` (hardware UNORM8)
 *   - `RT1` (`rgba8unorm`, 4 B/px): `vec4f(sqrt(F0.rgb), roughness)` (hardware UNORM8)
 *   - `RT2` (`rg32uint`,   8 B/px): `vec2u(pack2x16snorm(oct16(mapped_normal)), flags)`
 *   - `RT3` (`rgba32uint`, 16 B/px, LAZY): `vec4u(emissive_rgb9e5, coatN_or_sss, trans_rgba8, ext_w)`
 *     allocated ONLY when a scene has extended materials (emissive / coat / translucency / canopy)
 *     and written/read ONLY on the ~5-15% of pixels where `(flags & OPAQUE_DEFERRED_EXT_MASK) != 0u`.
 *
 * Both Compute Pass 1 (micro-tri VisBuffer) and Hardware Raster MRT Pass 1 (Scheme 2B large-tri)
 * share `deferred_pack_mrt(...)` and target the exact same `RT0/RT1/RT2[/RT3]` attachments.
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

/** Fast-path Split Unified MRT footprint: RT0 (4 B) + RT1 (4 B) + RT2 (8 B) = 16 B/px. */
export const OPAQUE_DEFERRED_FAST_STRIDE_BYTES = 16;
/** Lazy extended attachment footprint: RT3 (rgba32uint) = 16 B/px. */
export const OPAQUE_DEFERRED_EXT_STRIDE_BYTES = 16;
/** Maximum Split Unified MRT footprint (Fast + Extended): 32 B/px. */
export const OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES = 32;

export const OPAQUE_DEFERRED_RT0_FORMAT = "rgba8unorm" as const;
export const OPAQUE_DEFERRED_RT1_FORMAT = "rgba8unorm" as const;
export const OPAQUE_DEFERRED_RT2_FORMAT = "rg32uint" as const;
export const OPAQUE_DEFERRED_RT3_FORMAT = "rgba32uint" as const;

/** Group 0 non-colliding storage texture bindings in Compute Pass 1 `native_surface.ts`. */
export const OPAQUE_DEFERRED_RT0_BINDING = 3;
export const OPAQUE_DEFERRED_RT1_BINDING = 6;
export const OPAQUE_DEFERRED_RT2_BINDING = 9;
export const OPAQUE_DEFERRED_RT3_BINDING = 10;

export const OPAQUE_DEFERRED_FLAG_VALID = 1;
export const OPAQUE_DEFERRED_FLAG_TRANSLUCENT = 2;
export const OPAQUE_DEFERRED_FLAG_COAT = 4;
export const OPAQUE_DEFERRED_FLAG_EMISSIVE = 64;
export const OPAQUE_DEFERRED_FLAG_CANOPY = 128;
export const OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW = 0x01000000;
export const OPAQUE_DEFERRED_FRAME_TAG_SHIFT = 25;
export const OPAQUE_DEFERRED_FRAME_TAG_MASK = 0x7f;
export const OPAQUE_DEFERRED_VALID_TAG_MASK = 0xfe000001;

/** RT3 extended payload presence bitmask (only ~5-15% of pixels touch RT3). */
export const OPAQUE_DEFERRED_EXT_MASK =
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT |
  OPAQUE_DEFERRED_FLAG_COAT |
  OPAQUE_DEFERRED_FLAG_EMISSIVE |
  OPAQUE_DEFERRED_FLAG_CANOPY;

/** RT3 mask required by Pass 2A (omits EMISSIVE which is only consumed by Pass 2B). */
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

// 24-bit signed oct12 (0.02 deg step) + 8-bit subsurfacePower for dual coat+translucent pixels (e.g. rain-wet foliage).
fn deferred_pack_oct12_subpower(n: vec3f, sub_power_norm: f32) -> u32 {
  let e = clamp(deferred_oct_encode(n), vec2f(-1.0), vec2f(1.0));
  let q = vec2u(vec2i(round(e * 2047.0)) + vec2i(2047));
  let sp = u32(round(clamp(sub_power_norm, 0.0, 1.0) * 255.0));
  return (q.x & 4095u) | ((q.y & 4095u) << 12u) | ((sp & 255u) << 24u);
}

fn deferred_unpack_oct12_normal(packed: u32) -> vec3f {
  let e = (vec2f(f32(packed & 4095u), f32((packed >> 12u) & 4095u)) - vec2f(2047.0)) * (1.0 / 2047.0);
  return deferred_oct_decode(e);
}

fn deferred_unpack_oct12_subpower(packed: u32) -> f32 {
  return 0.5 + f32((packed >> 24u) & 255u) * (63.5 / 255.0);
}

fn deferred_unpack_coat_normal(rt3_y: u32, has_translucent: bool) -> vec3f {
  if (has_translucent) {
    return deferred_unpack_oct12_normal(rt3_y);
  }
  return deferred_oct_decode(unpack2x16snorm(rt3_y));
}

fn deferred_expected_valid_flags(frame_index: u32) -> u32 {
  return ${OPAQUE_DEFERRED_FLAG_VALID}u | ((frame_index & ${OPAQUE_DEFERRED_FRAME_TAG_MASK}u) << ${OPAQUE_DEFERRED_FRAME_TAG_SHIFT}u);
}

fn deferred_is_valid_pixel(flags: u32, frame_index: u32) -> bool {
  return (flags & ${OPAQUE_DEFERRED_VALID_TAG_MASK}u) == deferred_expected_valid_flags(frame_index);
}

// Non-linear UNORM8 roughness codec: remaps [0.04, 1.0] -> [0, 1] with sqrt curve so
// low-roughness glossy steps (r = 0.04..0.15) eliminate dead codes 0..9 and cut 1-LSB GGX peak jump from -26% to <0.2%.
fn deferred_encode_roughness(r: f32) -> f32 {
  return sqrt(clamp((r - 0.04) * (1.0 / 0.96), 0.0, 1.0));
}

fn deferred_decode_roughness(enc: f32) -> f32 {
  let t = clamp(enc, 0.0, 1.0);
  return 0.04 + 0.96 * t * t;
}
`;

export const DEFERRED_RGB9E5_CODEC_WGSL = /* wgsl */ `
// IEEE / DXGI shared-exponent RGB9E5 HDR codec ([0, 65408] in 1 u32 = 4 B/px) for sparse RT3 emissive.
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
 * Shared pure packer returning Split Unified MRT payloads (`RT0/RT1/RT2/RT3`) for BOTH
 * Compute Pass 1 (micro-tri VisBuffer) and HW Raster MRT Pass 1 (Scheme 2B large-tri).
 */
export const DEFERRED_PACK_MRT_WGSL = /* wgsl */ `
${DEFERRED_CODEC_WGSL}

struct DeferredPackedMrt {
  rt0: vec4f,
  rt1: vec4f,
  rt2: vec2u,
  rt3: vec4u,
  has_ext: bool,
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
  let has_ext = (flags & ${OPAQUE_DEFERRED_EXT_MASK}u) != 0u;
  var rt3 = vec4u(0u);
  if (has_ext) {
    let packed_emissive = select(0u, deferred_pack_rgb9e5(base_radiance), has_emissive);
    let sub_thick = clamp(material.subsurfaceThickness, 0.0, 1.0);
    let sub_power_norm = clamp((material.subsurfacePower - 0.5) * (1.0 / 63.5), 0.0, 1.0);
    let ext_y = select(
      pack4x8unorm(vec4f(sub_thick, sub_power_norm, clamp(canopy_atten, 0.0, 1.0), 0.0)),
      select(
        pack2x16snorm(deferred_oct_encode(material.coatNormal)),
        deferred_pack_oct12_subpower(material.coatNormal, sub_power_norm),
        has_translucency
      ),
      has_coat
    );
    let ext_z = pack4x8unorm(vec4f(
      clamp(material.translucency, vec3f(0.0), vec3f(1.0)),
      clamp(material.translucencyWeight, 0.0, 1.0)
    ));
    let ext_w = pack4x8unorm(vec4f(
      clamp(material.coatFactor, 0.0, 1.0),
      deferred_encode_roughness(material.coatRoughness),
      clamp(canopy_atten, 0.0, 1.0),
      sub_thick
    ));
    rt3 = vec4u(packed_emissive, ext_y, ext_z, ext_w);
  }
  return DeferredPackedMrt(rt0, rt1, rt2, rt3, has_ext);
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

/** Lightweight Split MRT RT2 normal reader for ContactAO / GI (reads ONLY 8 B/px `RT2`, never RT0/RT1/RT3). */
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
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}

struct DeferredLocalSurfaceUnpacked {
  material: StandardMaterial,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  canopy_atten: f32,
}

fn deferred_surface_unpack_local(pixel: vec2u, rt2: vec2u) -> DeferredLocalSurfaceUnpacked {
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
  if ((flags & ${OPAQUE_DEFERRED_LOCAL_EXT_MASK}u) != 0u && all(pixel < textureDimensions(deferred_rt3))) {
    let g1 = textureLoad(deferred_rt3, vec2i(pixel), 0);
    let ext_w = unpack4x8unorm(g1.w);
    if ((flags & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
      canopy_atten = ext_w.z;
    }
    let has_coat = (flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
    let has_translucent = (flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u;
    if (has_coat) {
      mat.coatFactor = ext_w.x;
      mat.coatRoughness = deferred_decode_roughness(ext_w.y);
      mat.coatNormal = deferred_unpack_coat_normal(g1.y, has_translucent);
    }
    if (has_translucent) {
      let trans = unpack4x8unorm(g1.z);
      mat.translucency = trans.rgb;
      mat.translucencyWeight = trans.a;
      if (!has_coat) {
        let sub_p = unpack4x8unorm(g1.y);
        mat.subsurfaceThickness = sub_p.x;
        mat.subsurfacePower = 0.5 + sub_p.y * 63.5;
      } else {
        mat.subsurfaceThickness = ext_w.w;
        mat.subsurfacePower = deferred_unpack_oct12_subpower(g1.y);
      }
    }
  }

  out.material = mat;
  out.mapped_normal = mapped;
  out.geometry_normal = geom;
  out.canopy_atten = canopy_atten;
  return out;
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

fn deferred_read_coat_normal(pixel: vec2u, flags: u32, fallback: vec3f) -> vec3f {
  if ((flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u && all(pixel < textureDimensions(deferred_rt3))) {
    let g1 = textureLoad(deferred_rt3, vec2i(pixel), 0);
    if (unpack4x8unorm(g1.w).x > 0.0) {
      return deferred_unpack_coat_normal(g1.y, (flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u);
    }
  }
  return fallback;
}

fn deferred_read_canopy_atten(pixel: vec2u, flags: u32) -> f32 {
  if ((flags & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u && all(pixel < textureDimensions(deferred_rt3))) {
    return unpack4x8unorm(textureLoad(deferred_rt3, vec2i(pixel), 0).w).z;
  }
  return 1.0;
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

  if ((flags & ${OPAQUE_DEFERRED_EXT_MASK}u) != 0u && all(pixel < textureDimensions(deferred_rt3))) {
    let g1 = textureLoad(deferred_rt3, vec2i(pixel), 0);
    let ext_w = unpack4x8unorm(g1.w);
    if ((flags & ${OPAQUE_DEFERRED_FLAG_EMISSIVE}u) != 0u) {
      base_radiance = deferred_unpack_rgb9e5(g1.x);
    }
    if ((flags & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
      canopy_atten = ext_w.z;
    }
    let has_coat = (flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
    let has_translucent = (flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u;
    if (has_coat) {
      mat.coatFactor = ext_w.x;
      mat.coatRoughness = deferred_decode_roughness(ext_w.y);
      mat.coatNormal = deferred_unpack_coat_normal(g1.y, has_translucent);
    }
    if (has_translucent) {
      let trans = unpack4x8unorm(g1.z);
      mat.translucency = trans.rgb;
      mat.translucencyWeight = trans.a;
      if (!has_coat) {
        let sub_p = unpack4x8unorm(g1.y);
        mat.subsurfaceThickness = sub_p.x;
        mat.subsurfacePower = 0.5 + sub_p.y * 63.5;
      } else {
        mat.subsurfaceThickness = ext_w.w;
        mat.subsurfacePower = deferred_unpack_oct12_subpower(g1.y);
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
