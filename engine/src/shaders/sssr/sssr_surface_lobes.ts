import {
  CLOSURE_PIXEL_FLAG_COAT,
  CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL,
  CLOSURE_PIXEL_FLAG_SLAB2,
  CLOSURE_PIXEL_FLAG_INDEPENDENT
} from "../../gpu/SparseTileClosurePoolAbi.js";
import { OPAQUE_DEFERRED_FLAG_COAT } from "../deferred_surface_read.js";

export const SSSR_LOBE_FORMAT = "rg32uint";
export const SSSR_LOBE_F90_FORMAT="rgba32uint";
export function sssrLobeFormat(exactF90:boolean){return exactF90?SSSR_LOBE_F90_FORMAT:SSSR_LOBE_FORMAT;}
export const SSSR_LOBE_BYTES = 8;
export const SSSR_LOBE_COMPUTE_BINDING = 19;
export const SSSR_LOBE_FRAGMENT_BINDING = 28;

export const SSSR_PACK_LOBES_WGSL = /* wgsl */ `
// Reflection attributes retain the source quantization. Word 0 holds coat
// weight, roughness and oct8 normal. Word 1 holds oct8 tangent, strength
// and the source pixel flags.
fn sssr_pack_lobes(slab1: vec4u, slab2: vec4u) -> vec2u {
  // Independent source closure owns this union variant: full glossary-normal snorm16x2,
  // physical microfacet kind, and actual source flags. It is neither coat nor anisotropy.
  if ((slab1.z & (${CLOSURE_PIXEL_FLAG_INDEPENDENT}u << 24u)) != 0u) {
    return vec2u(slab1.w, (slab1.z & 0xff000000u) | ((slab1.z >> 16u) & 255u));
  }
  return vec2u(
    (slab1.y & 0xffffu) | ((slab1.z & 0xffffu) << 16u),
    (slab2.y & 0xffffu) | ((slab2.x >> 24u) << 16u) | (slab1.z & 0xff000000u)
  );
}

`;

export function sssrLobeStorageLayout(binding: number, visibility: GPUShaderStageFlags,exactF90=false): GPUBindGroupLayoutEntry {
  return { binding, visibility, storageTexture: { format: sssrLobeFormat(exactF90), access: "write-only" } };
}

export function sssrLobeWriterWgsl(group: number, binding: number,exactF90=false): string {
  return /* wgsl */ `
${SSSR_PACK_LOBES_WGSL}
@group(${group}) @binding(${binding}) var reflection_lobes_out: texture_storage_2d<${sssrLobeFormat(exactF90)}, write>;

fn publish_reflection_lobes(pixel: vec2u, slab1: vec4u, slab2: vec4u${exactF90?",source_f90:f32":""}) {
  // The disabled view is 1x1. Active views reserve at least two columns.
  let has_coat = (slab1.z & (${CLOSURE_PIXEL_FLAG_COAT}u << 24u)) != 0u;
  let has_anisotropy = (slab1.z & (${CLOSURE_PIXEL_FLAG_SLAB2}u << 24u)) != 0u && (slab2.x >> 24u) != 0u;
  let has_independent = (slab1.z & (${CLOSURE_PIXEL_FLAG_INDEPENDENT}u << 24u)) != 0u;
  if ((has_coat || has_anisotropy || has_independent${exactF90?" || (source_f90>0.0&&source_f90<1.0)":""}) && textureDimensions(reflection_lobes_out).x > 1u) {
    textureStore(reflection_lobes_out, vec2i(pixel), vec4u(sssr_pack_lobes(slab1, slab2), ${exactF90?"select(0u,bitcast<u32>(source_f90),source_f90>0.0&&source_f90<1.0&&!has_independent)":"0u"}, 0u));
  }
}
`;
}

/** Shared by candidate generation, Hi-Z hit shading, temporal resolve and spatial filtering. */
export const SSSR_SURFACE_LOBES_WGSL = /* wgsl */ `
struct SssrCoatLobe {
  normal: vec3f,
  roughness: f32,
  weight: f32,
  pending: bool,
}

struct SssrAnisotropy {
  tangent: vec3f,
  strength: f32,
}

fn sssr_unpack_coat(record: vec2u, base_normal: vec3f) -> SssrCoatLobe {
  let flags = record.y >> 24u;
  if ((flags & ${CLOSURE_PIXEL_FLAG_COAT}u) == 0u) {
    return SssrCoatLobe(base_normal, 1.0, 0.0, true);
  }
  var normal = base_normal;
  if ((flags & ${CLOSURE_PIXEL_FLAG_COAT_BASE_NORMAL}u) == 0u) {
    normal = deferred_unpack_oct8(record.x >> 16u);
  }
  let params = unpack4x8unorm(record.x);
  return SssrCoatLobe(normal, deferred_decode_roughness(params.y), params.x, false);
}


fn sssr_load_lobes_record(pixel:vec2u)->vec4u{
  // In the disabled 1x1 view the only texel is zero.
  return textureLoad(reflection_lobes, vec2i(min(pixel, textureDimensions(reflection_lobes) - vec2u(1u))), 0);
}
fn sssr_load_lobes(pixel:vec2u)->vec2u{return sssr_load_lobes_record(pixel).xy;
}

struct SssrIndependentLobe { normal:vec3f, kind:u32, }

// GBuffer's first winning material publishes this even if the full Slab1 later needs replay.
fn sssr_read_independent_lobe(pixel:vec2u,base_normal:vec3f)->SssrIndependentLobe {
  return sssr_decode_independent_lobe(sssr_load_lobes(pixel),base_normal);
}
fn sssr_decode_independent_lobe(record:vec2u,base_normal:vec3f)->SssrIndependentLobe {
  if (((record.y >> 24u) & ${CLOSURE_PIXEL_FLAG_INDEPENDENT}u)==0u) {
    return SssrIndependentLobe(base_normal,0u);
  }
  return SssrIndependentLobe(deferred_oct_decode(unpack2x16snorm(record.x)),record.y&255u);
}

fn sssr_read_anisotropy(pixel: vec2u) -> SssrAnisotropy {
  let word = sssr_load_lobes(pixel).y;
  let strength = unpack4x8unorm(word).z;
  if (strength == 0.0) {
    return SssrAnisotropy(vec3f(0.0), 0.0);
  }
  let tangent = deferred_unpack_oct8(word & 0xffffu);
  let len2 = dot(tangent, tangent);
  return SssrAnisotropy(
    select(vec3f(0.0), tangent * inverseSqrt(max(len2, 1.0e-12)), len2 > 1.0e-8),
    strength
  );
}

fn sssr_read_coat_lobe(pixel: vec2u, flags: u32, base_normal: vec3f) -> SssrCoatLobe {
  if ((flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) == 0u) {
    return SssrCoatLobe(base_normal, 1.0, 0.0, false);
  }
  if (deferred_is_water_coat(flags)) {
    let water = deferred_decode_water_coat(flags);
    return SssrCoatLobe(base_normal, water.y, water.x, false);
  }
  return sssr_unpack_coat(sssr_load_lobes(pixel), base_normal);
}
`;
