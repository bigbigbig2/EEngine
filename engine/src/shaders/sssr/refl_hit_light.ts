import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import {
  GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES,
  GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES
} from "../../gpu/GeometryQueryDirectory.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { SSSR_INDIRECT_LAYOUT_WGSL } from "../../render/reflections/SssrAbi.js";
import { DEFERRED_RGB9E5_CODEC_WGSL } from "../deferred_surface_read.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../geometry_source_decode_v5.js";
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,
  GI_CWBVH8_MASK_TRANSPARENT_TINT,
  giCwbvh8ShadowInlineWgsl
} from "../gi/gi_cwbvh8.js";
import { GI_HIT_FOOTPRINT_WGSL } from "../gi/gi_hit_material.js";
import { GI_SCENE_MATERIAL_WGSL, GI_SCENE_MATERIAL_WORKGROUP } from "../gi/gi_scene_material.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { residentGeometryBanks } from "../resident_geometry.js";
import { REFL_OCT8_CODEC_WGSL, SSSR_FRAME_WGSL, SSSR_MATH_WGSL } from "./sssr_common.js";

/**
 * Final compact 32 B (`2 x vec4u`) per-hit exact CWBVH-8 Hit Lighting record consumed by `Refl/ShadeWorld`:
 *   - `mat0`: `pack4x8unorm(sqrt(albedo.rgb), 1.0)` (`0u` = invalid/fallback)
 *   - `mat1`: `deferred_pack_rgb9e5(emission.rgb)` (unclamped linear HDR `[0, 65408]`)
 *   - `mat2`: `pack2x16snorm(deferred_oct_encode(mapped_normal))` (16-bit x 2 exact normal)
 *   - `mat3`: `pack4x8unorm(sqrt(f0Base.rgb), sqrt(rBaseBroadened))` (pure OpenPBR base lobe, matches deferred RT1)
 *   - `direct9e5`: `deferred_pack_rgb9e5(sunShadowed + localShadowed)` (pixel-exact CWBVH-8 shadowed direct light)
 *   - `coat`: `pack4x8unorm(coatFactor, sqrt(coatRoughness), 0.0, 0.0)` (independent OpenPBR clearcoat lobe, 0 B extra VRAM)
 */
export const REFL_CWBVH_SHADED_WGSL = /* wgsl */ `
struct ReflCwbvhShaded {
  mat0: u32,
  mat1: u32,
  mat2: u32,
  mat3: u32,
  direct9e5: u32,
  coat: u32,
  pad1: u32,
  pad2: u32,
}
`;

const REFL_HIT_QUEUE_HELPERS_WGSL = /* wgsl */ `
const REFL_SECONDARY_BIT: u32 = 0x80000000u;

fn refl_hit_word_offset(ray_idx: u32) -> u32 {
  return frame.capacity.w + ray_idx * 2u;
}

fn refl_world_miss_offset(slot: u32) -> u32 {
  return frame.capacity.w * 3u + slot;
}

fn refl_secondary_pool_word(
  work_xy: vec2u,
  tiles_x: u32,
  work_h: u32,
  max_sec: u32,
  slot: u32
) -> u32 {
  if (work_h == 0u || max_sec == 0u || slot >= max_sec) {
    return 0u;
  }
  let tiles_y = (work_h + 7u) >> 3u;
  let tiles_total = tiles_x * tiles_y;
  let local_idx = (work_xy.y & 7u) * 8u + (work_xy.x & 7u);
  return 4u + tiles_total + slot * 128u + local_idx * 2u;
}
`;

/**
 * Scope 393 Dispatch 1 (`Refl/HitLight ResolveAttrs`):
 * Single-chunk exact V5 triangle attribute decoder (positions, smooth world normal, authored/implicit tangent,
 * vertex color, cone-scaled UV0/UV1 footprints) writing directly into `GiSceneHit[hitCap]` so existing
 * `GiSceneMaterials` routes evaluate full Native Materials once with 0 new material PSOs and 0 empty chunks.
 */
export function reflCwbvhResolveAttrsWgsl(bankCount = 4): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_HIT_QUEUE_HELPERS_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GI_SCENE_RAY_WGSL}
${GI_HIT_FOOTPRINT_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<storage, read> work_surface_in: array<SssrWorkSurface>;
@group(0) @binding(3) var<storage, read> refl_denoise_aux: array<vec2u>;
@group(0) @binding(4) var<storage, read> ray_queue_buf: array<u32>;
@group(0) @binding(5) var<storage, read> secondary_base: array<u32>;
@group(0) @binding(6) var<storage, read> refl_cwbvh_geo: array<vec4u>;
@group(0) @binding(7) var<storage, read_write> gi_hits: array<GiSceneHit>;
@group(0) @binding(8) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(9) var gbuf_rt2: texture_2d<u32>;

${residentGeometryBanks(1, 0, bankCount)}
@group(1) @binding(4) var<storage, read> gi_leaf_directory: array<u32>;
@group(1) @binding(5) var<storage, read> gi_transforms: array<GeometryQueryInstance>;
@group(1) @binding(6) var<storage, read> gi_source_instances: array<EEngineInstanceRecord>;

const GI_LEAF_FORMAT_ADDRESS: u32 = 0x80000000u;
var<private> gi_leaf_bank: u32;
var<private> gi_leaf_format_word: u32;
var<private> gi_leaf_directory_base: u32;

fn gi_leaf_word(word: u32) -> u32 {
  return gi_leaf_directory[gi_leaf_directory_base + word];
}

fn geometry_v5_word(word: u32) -> u32 {
  let formatBase = GI_LEAF_FORMAT_ADDRESS >> 2u;
  if (word >= formatBase) {
    return gi_leaf_word(gi_leaf_format_word + (word - formatBase));
  }
  return resident_bank_word(gi_leaf_bank, word);
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}

fn refl_attr_tri_indices(bank: u32, triBaseWord: u32, primitive: u32) -> vec3u {
  let w = resident_bank_word(bank, triBaseWord + primitive);
  return vec3u(w & 0xffu, (w >> 8u) & 0xffu, (w >> 16u) & 0xffu);
}

fn refl_attr_affine(matrix: array<f32, 12>, point: vec3f, weight: f32) -> vec3f {
  return vec3f(matrix[0], matrix[1], matrix[2]) * point.x +
    vec3f(matrix[4], matrix[5], matrix[6]) * point.y +
    vec3f(matrix[8], matrix[9], matrix[10]) * point.z +
    vec3f(matrix[3], matrix[7], matrix[11]) * weight;
}

@compute @workgroup_size(${GI_SCENE_MATERIAL_WORKGROUP})
fn main(@builtin(global_invocation_id) id: vec3u) {
  let miss_idx = id.x;
  if (miss_idx >= arrayLength(&gi_hits)) {
    return;
  }
  let total_hits = min(work_args.hitlight_args.w, min(frame.capacity.w, arrayLength(&refl_cwbvh_geo)));
  if (miss_idx >= total_hits) {
    gi_hits[miss_idx].identity.x = 0u;
    return;
  }
  let geo = refl_cwbvh_geo[miss_idx];
  if ((geo.w & 0x01000000u) == 0u) {
    gi_hits[miss_idx].identity.x = 0u;
    return;
  }
  let ordinal = geo.w & 0x00ffffffu;
  if (ordinal >= arrayLength(&gi_source_instances) || ordinal >= arrayLength(&gi_transforms)) {
    gi_hits[miss_idx].identity.x = 0u;
    return;
  }
  let ray_idx = ray_queue_buf[refl_world_miss_offset(miss_idx)];
  if (ray_idx >= frame.capacity.w) {
    gi_hits[miss_idx].identity.x = 0u;
    return;
  }
  let entry = ray_queue_buf[ray_idx];
  let is_secondary = (entry & REFL_SECONDARY_BIT) != 0u;
  let work_idx = entry & ~REFL_SECONDARY_BIT;
  let surf = work_surface_in[work_idx];
  let chosen_pixel = sssr_work_pixel(surf);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, surf.z), frame.inv_projection);

  var chosen_r = sqrt(max(sssr_work_alpha(surf), 0.0));
  var world_dir: vec3f;
  if (!is_secondary) {
    world_dir = deferred_oct_decode(unpack2x16snorm(refl_denoise_aux[work_idx].y));
  } else {
    let base_r = deferred_decode_roughness(textureLoad(gbuf_rt1, vec2i(chosen_pixel), 0).a);
    chosen_r = base_r;
    let work_xy = vec2u(work_idx % frame.work.x, work_idx / frame.work.x);
    let tiles_x = secondary_base[2];
    let tile_idx = (work_xy.y >> 3u) * tiles_x + (work_xy.x >> 3u);
    let sec_word = refl_secondary_pool_word(work_xy, tiles_x, secondary_base[1], secondary_base[3], secondary_base[4u + tile_idx]);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
      let base_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
      let base_vn = sssr_normalize((frame.view * vec4f(base_n, 0.0)).xyz);
      let rv = reflect(sssr_normalize(view_origin), base_vn);
      world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
    }
  }

  let hit_off = refl_hit_word_offset(ray_idx);
  let hit_t = unpack2x16float(ray_queue_buf[hit_off] & 0xffffu).x;
  let dirBase = geo.x;
  let row = geo.y >> 7u;
  let primitive = geo.y & 127u;
  let bary = unpack2x16unorm(geo.z);
  let weights = vec3f(max(1.0 - bary.x - bary.y, 0.0), bary.x, bary.y);

  gi_leaf_directory_base = dirBase;
  let at = ${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4}u + row * ${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4}u;
  gi_leaf_bank = gi_leaf_word(at + 20u);
  gi_leaf_format_word = at + 24u;
  let base = gi_leaf_word(at + 21u);
  let meshlet = geometry_v5_meshlet_header(
    base + ${OEGPACK_V4_GROUP_HEADER_BYTES}u + gi_leaf_word(at + 2u) * ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u
  );
  let format = geometry_v5_format(GI_LEAF_FORMAT_ADDRESS);
  let corners = refl_attr_tri_indices(gi_leaf_bank, (base + meshlet.triangle_byte_offset) >> 2u, primitive);
  let vertex = base + meshlet.vertex_byte_offset;

  let uv0_0 = frame_vertex_uv_v5(vertex, meshlet, format, corners.x, 0u);
  let uv0_1 = frame_vertex_uv_v5(vertex, meshlet, format, corners.y, 0u);
  let uv0_2 = frame_vertex_uv_v5(vertex, meshlet, format, corners.z, 0u);
  let interpUv0 = uv0_0 * weights.x + uv0_1 * weights.y + uv0_2 * weights.z;

  let inst = gi_source_instances[ordinal];
  let transform = gi_transforms[ordinal];
  let p0 = frame_vertex_position_v5(vertex, meshlet, format, corners.x);
  let first = refl_attr_affine(transform.objectToWorld, frame_vertex_position_v5(vertex, meshlet, format, corners.y) - p0, 0.0);
  let second = refl_attr_affine(transform.objectToWorld, frame_vertex_position_v5(vertex, meshlet, format, corners.z) - p0, 0.0);
  // Physical cone radius at hit_t from camera pixel angle combined in quadrature with GGX lobe half-angle
  // (alpha = r^2, NOT linear r: for r = 0.04 chrome, alpha = 0.0016 vs r = 0.04 was a 25x / +4.6 mip over-blur).
  let pixel_angle = abs(frame.inv_projection[1][1]) * (2.0 / max(f32(frame.dimensions.y), 1.0));
  let ggx_half_angle = 0.5 * chosen_r * chosen_r;
  let cone_angle = sqrt(pixel_angle * pixel_angle + ggx_half_angle * ggx_half_angle);
  let radius = clamp(hit_t * cone_angle, 0.0001, 0.25);
  let footprint = gi_hit_footprint(first, second, world_dir, radius);

  let rawCross = cross(first, second);
  let crossLen2 = dot(rawCross, rawCross);
  let rawGeo = select(vec3f(0.0, 1.0, 0.0), rawCross * inverseSqrt(crossLen2), crossLen2 > 1.0e-20);
  let geometric = select(rawGeo, -rawGeo, dot(rawGeo, world_dir) > 0.0);

  let objectNormal = frame_vertex_normal_v5(vertex, meshlet, format, corners.x) * weights.x +
    frame_vertex_normal_v5(vertex, meshlet, format, corners.y) * weights.y +
    frame_vertex_normal_v5(vertex, meshlet, format, corners.z) * weights.z;
  let inverse = transform.worldToObject;
  let rawNormal = vec3f(
    dot(vec3f(inverse[0], inverse[1], inverse[2]), objectNormal),
    dot(vec3f(inverse[4], inverse[5], inverse[6]), objectNormal),
    dot(vec3f(inverse[8], inverse[9], inverse[10]), objectNormal)
  );
  var normal = geometric;
  if (dot(rawNormal, rawNormal) > 1.0e-20) {
    normal = normalize(select(rawNormal, -rawNormal, dot(rawNormal, geometric) < 0.0));
  }

  var finalTangent: vec4f;
  if ((format.mask & 4u) != 0u) {
    let authored = frame_vertex_tangent_v5(vertex, meshlet, format, corners.x) * weights.x +
      frame_vertex_tangent_v5(vertex, meshlet, format, corners.y) * weights.y +
      frame_vertex_tangent_v5(vertex, meshlet, format, corners.z) * weights.z;
    let worldTangent = refl_attr_affine(transform.objectToWorld, authored.xyz, 0.0);
    let orthogonal = worldTangent - normal * dot(normal, worldTangent);
    var tangent = normalize(cross(select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(normal.z) > 0.9), normal));
    if (dot(orthogonal, orthogonal) > 1.0e-20) {
      tangent = normalize(orthogonal);
    }
    let determinant = dot(
      vec3f(inverse[0], inverse[1], inverse[2]),
      cross(vec3f(inverse[4], inverse[5], inverse[6]), vec3f(inverse[8], inverse[9], inverse[10]))
    );
    finalTangent = vec4f(tangent, select(-1.0, 1.0, authored.w * determinant >= 0.0));
  } else {
    let impUvSet = select(1u, 0u, (format.mask & 8u) != 0u);
    let tUv0 = frame_vertex_uv_v5(vertex, meshlet, format, corners.x, impUvSet);
    let tUv1 = frame_vertex_uv_v5(vertex, meshlet, format, corners.y, impUvSet);
    let tUv2 = frame_vertex_uv_v5(vertex, meshlet, format, corners.z, impUvSet);
    finalTangent = frame_implicit_tangent_from_edges_v5(first, second, tUv1 - tUv0, tUv2 - tUv0, normal);
  }

  let neighbors = select(vec4f(0.0), footprint.barycentricNeighbors, footprint.valid);
  let d0_0 = uv0_1 - uv0_0;
  let d1_0 = uv0_2 - uv0_0;
  let uv0Footprint = vec4f(d0_0 * neighbors.x + d1_0 * neighbors.y, d0_0 * neighbors.z + d1_0 * neighbors.w);
  let uv1_0 = frame_vertex_uv_v5(vertex, meshlet, format, corners.x, 1u);
  let uv1_1 = frame_vertex_uv_v5(vertex, meshlet, format, corners.y, 1u);
  let uv1_2 = frame_vertex_uv_v5(vertex, meshlet, format, corners.z, 1u);
  let d0_1 = uv1_1 - uv1_0;
  let d1_1 = uv1_2 - uv1_0;
  let uv1Center = vec4f(uv1_0 + d0_1 * bary.x + d1_1 * bary.y, 0.0, 0.0);
  let uv1Footprint = vec4f(d0_1 * neighbors.x + d1_1 * neighbors.y, d0_1 * neighbors.z + d1_1 * neighbors.w);
  let color = frame_vertex_color_v5(vertex, meshlet, format, corners.x) * weights.x +
    frame_vertex_color_v5(vertex, meshlet, format, corners.y) * weights.y +
    frame_vertex_color_v5(vertex, meshlet, format, corners.z) * weights.z;

  var outHit: GiSceneHit;
  outHit.identity = vec4u(1u, ordinal, inst.material_handle, inst.flags);
  outHit.geometry = vec4u(0u);
  outHit.surface = vec4f(hit_t, bary.x, bary.y, 0.0);
  outHit.uvUnknown = vec4f(interpUv0.x, interpUv0.y, 0.0, 0.0);
  outHit.work = vec4u(0u, 0u, dirBase, 0u);
  outHit.attributes = GiSceneAttributes(
    color,
    vec4f(geometric, 1.0),
    vec4f(normal, 0.0),
    finalTangent,
    uv0Footprint,
    uv1Center,
    uv1Footprint
  );
  gi_hits[miss_idx] = outHit;
}
`;
}

/**
 * Scope 393 Dispatch 2 (`Refl/HitLight DirectEval` — Fused PackMat + Direct Sun/Local RIS):
 * Reads evaluated `GiSceneMaterial` once, compacts 16 B `(albedo_valid, emission_rgb9e5, oct16_normal, spec_f0_r)`
 * in-place into `refl_cwbvh_geo_mat[miss_idx]`, and evaluates unshadowed pixel-exact Direct Sun + 4-draw unbiased
 * RIS Direct Local Lights (OpenPBR diffuse + multi-scattering GGX specular) into reused `reflHitScratch`.
 * Eliminates the separate `PackMat` dispatch & 64 B/hit memory round-trip (`9` storage buffers total).
 */
export function reflCwbvhDirectEvalWgsl(): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${REFL_HIT_QUEUE_HELPERS_WGSL}
${LIGHT_ATTENUATION_WGSL}

struct ReflGiWorldUniform {
  sunDirection: vec4f,
  sunIrradiance: vec4f,
  referenceCamera: vec4f,
}

struct ReflLightGridUniform {
  origin: vec4i,
  counts: vec4u,
}

struct ReflLightRecord {
  posOrDirType: vec4f,
  colorRange: vec4f,
  spotDirCone: vec4f,
  penumbraRadius: vec4f,
}

struct ReflCwbvhDirectReq {
  origin_tMax: vec4f,
  dir_meta: vec4u,
}

struct ReflLocalEval {
  irradiance: vec3f,
  direction: vec3f,
  distance: f32,
  endBias: f32,
  angularRadius: f32,
}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<storage, read> work_surface_in: array<SssrWorkSurface>;
@group(0) @binding(3) var<storage, read> refl_denoise_aux: array<vec2u>;
@group(0) @binding(4) var<storage, read> ray_queue_buf: array<u32>;
@group(0) @binding(5) var<storage, read> secondary_base: array<u32>;
@group(0) @binding(6) var<storage, read> gi_materials: array<GiSceneMaterial>;
@group(0) @binding(7) var<storage, read_write> refl_cwbvh_geo_mat: array<vec4u>;
@group(0) @binding(8) var<storage, read_write> refl_direct_req: array<ReflCwbvhDirectReq>;
@group(0) @binding(9) var gbuf_rt2: texture_2d<u32>;

@group(1) @binding(0) var<uniform> gi_world: ReflGiWorldUniform;
@group(1) @binding(1) var<uniform> gi_light_grid_uniform: ReflLightGridUniform;
@group(1) @binding(2) var<storage, read> gi_light_records: array<ReflLightRecord>;
@group(1) @binding(3) var<storage, read> gi_light_grid_data: array<u32>;

const REFL_HL_PI: f32 = 3.14159265359;

fn refl_hl_mix32(input: u32) -> u32 {
  var x = input;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}

/**
 * OpenPBR 1.1 dual-lobe direct BRDF matching primary prepare_direct_physical_sphere + apply_direct_physical
 * in lighting_brdf.ts (diffuse (1 - F(V.H)) + Karis spherical-light GGX + Fdez-Agüera multi-scatter +
 * independent clearcoat GGX/Kelemen lobe + (1 - F_coat) base attenuation).
 * albedo from gi_hit_material already incorporates openpbr_coat_tir_ratio(baseDiff, coatFactor).
 */
fn refl_hl_eval_brdf_radiance(
  irradiance: vec3f,
  normal: vec3f,
  viewDir: vec3f,
  lightDir: vec3f,
  angularRadius: f32,
  albedo: vec3f,
  f0: vec3f,
  roughness: f32,
  coatFactor: f32,
  coatRoughness: f32
) -> vec3f {
  let ndotl = max(dot(normal, lightDir), 0.0);
  if (!(ndotl > 1.0e-5)) {
    return vec3f(0.0);
  }
  let ndotv = clamp(dot(normal, viewDir), 0.001, 1.0);
  let hRaw = lightDir + viewDir;
  let hLen2 = dot(hRaw, hRaw);
  if (!(hLen2 > 1.0e-8)) {
    return vec3f(0.0);
  }
  let h = hRaw * inverseSqrt(hLen2);
  let noH = clamp(dot(normal, h), 0.0, 1.0);
  let voH = clamp(dot(viewDir, h), 0.0, 1.0);
  let vhOm = 1.0 - voH;
  let vhOm2 = vhOm * vhOm;
  let vhPow5 = vhOm2 * vhOm2 * vhOm;

  let baseAlpha = max(roughness * roughness, 1.0e-4);
  let radClamped = clamp(angularRadius, 0.0, 0.95);
  let specAlpha = select(baseAlpha, clamp(baseAlpha + 0.5 * radClamped, 1.0e-4, 1.0), radClamped > 0.0);
  let alphaRatio = select(1.0, baseAlpha / specAlpha, radClamped > 0.0);
  let specNorm = alphaRatio * alphaRatio;
  let a2 = specAlpha * specAlpha;
  let denom = noH * noH * (a2 - 1.0) + 1.0;
  let dTerm = a2 / max(REFL_HL_PI * denom * denom, 1.0e-10);
  let lv = ndotl * sqrt(ndotv * ndotv * (1.0 - a2) + a2);
  let ll = ndotv * sqrt(ndotl * ndotl * (1.0 - a2) + a2);
  let vTerm = 0.5 / max(lv + ll, 1.0e-5);
  let directFresnel = f0 + (vec3f(1.0) - f0) * vhPow5;
  let msP = clamp(roughness, 0.002, 1.0);
  let msP2 = msP * msP;
  let msE = clamp(
    1.0 - msP2 * (0.39976 + 0.24150 * ndotv + 0.09411 * msP + 1.26988 * ndotv * msP - 0.82848 * ndotv * ndotv - 0.46991 * msP2),
    0.28,
    1.0
  );
  let msComp = vec3f(1.0) + f0 * (1.0 / msE - 1.0);
  let specBrdf = directFresnel * (dTerm * vTerm) * msComp * specNorm;
  let diffBrdf = albedo * clamp(vec3f(1.0) - directFresnel, vec3f(0.0), vec3f(1.0)) * (1.0 / REFL_HL_PI);

  var baseAtten = 1.0;
  var coatBrdf = 0.0;
  if (coatFactor > 0.0) {
    let baseCoatAlpha = max(coatRoughness * coatRoughness, 1.0e-4);
    let coatAlpha = select(baseCoatAlpha, clamp(baseCoatAlpha + 0.5 * radClamped, 1.0e-4, 1.0), radClamped > 0.0);
    let coatRatio = select(1.0, baseCoatAlpha / coatAlpha, radClamped > 0.0);
    let coatFresnel = (0.04 + 0.96 * vhPow5) * coatFactor;
    let ca2 = coatAlpha * coatAlpha;
    let cDenom = noH * noH * (ca2 - 1.0) + 1.0;
    let coatD = ca2 / max(REFL_HL_PI * cDenom * cDenom, 1.0e-10);
    coatBrdf = coatD * (0.25 / max(voH * voH, 0.0000039)) * coatFresnel * (coatRatio * coatRatio);
    baseAtten = 1.0 - coatFresnel;
  }
  let outRad = irradiance * ((diffBrdf + specBrdf) * baseAtten + vec3f(coatBrdf));
  return select(vec3f(0.0), clamp(outRad, vec3f(0.0), vec3f(65000.0)), all(abs(outRad) <= vec3f(3.4e38)));
}

fn refl_hl_eval_local_light(
  rec: ReflLightRecord,
  pos: vec3f,
  normal: vec3f,
  xi: vec2f
) -> ReflLocalEval {
  var result: ReflLocalEval;
  result.irradiance = vec3f(0.0);
  result.direction = vec3f(0.0, 1.0, 0.0);
  result.distance = 0.0;
  result.endBias = 0.0;
  result.angularRadius = 0.0;
  let ltype = u32(rec.posOrDirType.w + 0.5);
  if (ltype == 2u) {
    let toLight = normalize(rec.posOrDirType.xyz);
    let ndl = max(dot(normal, toLight), 0.0);
    if (ndl <= 0.0) {
      return result;
    }
    result.irradiance = rec.colorRange.xyz * ndl;
    result.direction = toLight;
    result.distance = 256.0;
    return result;
  }
  if (ltype == 3u) {
    let dir = rec.spotDirCone.xyz;
    let twoSided = rec.spotDirCone.w < 0.0;
    let halfW = abs(rec.spotDirCone.w);
    let halfH = rec.penumbraRadius.w;
    let right = rec.penumbraRadius.xyz;
    let up = cross(dir, right);
    let toPoint = pos - rec.posOrDirType.xyz;
    if (!twoSided && dot(toPoint, dir) <= 0.0) {
      return result;
    }
    let range = rec.colorRange.w;
    var rangeWin = 1.0;
    if (range > 0.0 && range < 1.0e18) {
      let cu = clamp(dot(toPoint, right), -halfW, halfW);
      let cv = clamp(dot(toPoint, up), -halfH, halfH);
      let closest = rec.posOrDirType.xyz + right * cu + up * cv;
      let distToRect = length(closest - pos);
      if (distToRect >= range) {
        return result;
      }
      let ratio = distToRect / range;
      let r2 = ratio * ratio;
      let win = max(1.0 - r2 * r2, 0.0);
      rangeWin = win * win;
    }
    let samplePos = rec.posOrDirType.xyz +
      right * ((xi.x * 2.0 - 1.0) * halfW) +
      up * ((xi.y * 2.0 - 1.0) * halfH);
    let delta = samplePos - pos;
    let dist2 = dot(delta, delta);
    if (dist2 <= 1.0e-6) {
      return result;
    }
    let dist = sqrt(dist2);
    let toLight = delta / dist;
    let ndl = max(dot(normal, toLight), 0.0);
    if (ndl <= 0.0) {
      return result;
    }
    let rawCosL = dot(-toLight, dir);
    let cosL = select(max(rawCosL, 0.0), abs(rawCosL), twoSided);
    if (cosL <= 0.0) {
      return result;
    }
    let sides = select(1.0, 2.0, twoSided);
    let atten = (cosL * ndl * rangeWin) / (REFL_HL_PI * sides * max(dist2, 0.04));
    result.irradiance = rec.colorRange.xyz * atten;
    result.direction = toLight;
    result.distance = dist;
    result.endBias = 0.06;
    return result;
  }
  let delta = rec.posOrDirType.xyz - pos;
  let dist2 = dot(delta, delta);
  if (dist2 <= 1.0e-6) {
    return result;
  }
  let dist = sqrt(dist2);
  let range = rec.colorRange.w;
  let radius = max(rec.penumbraRadius.y, 0.0);
  let cutoff = select(0.0, range, range > 0.0 && range < 1.0e18);
  if (cutoff > 0.0 && dist >= radius + cutoff) {
    return result;
  }
  let toLight = delta / dist;
  let ndl = max(dot(normal, toLight), 0.0);
  if (ndl <= 0.0) {
    return result;
  }
  var atten = light_sphere_distance_attenuation(dist, radius, cutoff);
  if (ltype == 1u) {
    atten *= light_get_spot_attenuation(rec.spotDirCone.w, rec.penumbraRadius.x, dot(-toLight, rec.spotDirCone.xyz));
  }
  if (atten <= 0.0) {
    return result;
  }
  result.irradiance = rec.colorRange.xyz * (atten * ndl);
  result.direction = toLight;
  result.distance = dist;
  result.endBias = max(radius, 0.04);
  result.angularRadius = clamp(radius / max(dist, 1.0e-4), 0.0, 0.95);
  return result;
}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let miss_idx = (group.y * groups.x + group.x) * 64u + lane;
  if (
    miss_idx >= work_args.hitlight_args.w ||
    miss_idx >= arrayLength(&gi_materials) ||
    miss_idx >= arrayLength(&refl_cwbvh_geo_mat) ||
    miss_idx >= arrayLength(&refl_direct_req)
  ) {
    return;
  }
  let geo = refl_cwbvh_geo_mat[miss_idx];
  if ((geo.w & 0x01000000u) == 0u) {
    refl_cwbvh_geo_mat[miss_idx] = vec4u(0u);
    refl_direct_req[miss_idx] = ReflCwbvhDirectReq(vec4f(0.0), vec4u(0u));
    return;
  }
  let mat_in = gi_materials[miss_idx];
  if (!(mat_in.diffuse.w > 0.5)) {
    refl_cwbvh_geo_mat[miss_idx] = vec4u(0u);
    refl_direct_req[miss_idx] = ReflCwbvhDirectReq(vec4f(0.0), vec4u(0u));
    return;
  }
  let albedo = clamp(mat_in.diffuse.rgb, vec3f(0.0), vec3f(1.0));
  let mat0 = pack4x8unorm(vec4f(sqrt(albedo), 1.0));
  let mat1 = deferred_pack_rgb9e5(max(mat_in.emission.rgb, vec3f(0.0)));
  let n_len2 = dot(mat_in.normal.xyz, mat_in.normal.xyz);
  let mn = select(vec3f(0.0, 1.0, 0.0), mat_in.normal.xyz * inverseSqrt(n_len2), n_len2 > 1.0e-18);
  let mat2 = pack2x16snorm(clamp(deferred_oct_encode(mn), vec2f(-1.0), vec2f(1.0)));
  let mat3 = bitcast<u32>(mat_in.normal.w);
  let coatWord = bitcast<u32>(mat_in.emission.w);
  refl_cwbvh_geo_mat[miss_idx] = vec4u(mat0, mat1, mat2, mat3);

  let ray_idx = ray_queue_buf[refl_world_miss_offset(miss_idx)];
  if (ray_idx >= frame.capacity.w) {
    refl_direct_req[miss_idx] = ReflCwbvhDirectReq(vec4f(0.0), vec4u(0u));
    return;
  }
  let entry = ray_queue_buf[ray_idx];
  let is_secondary = (entry & REFL_SECONDARY_BIT) != 0u;
  let work_idx = entry & ~REFL_SECONDARY_BIT;
  let surf = work_surface_in[work_idx];
  let chosen_pixel = sssr_work_pixel(surf);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, surf.z), frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;

  var surf_n = sssr_work_normal(surf);
  var world_dir: vec3f;
  if (!is_secondary) {
    world_dir = deferred_oct_decode(unpack2x16snorm(refl_denoise_aux[work_idx].y));
  } else {
    let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
    surf_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
    let work_xy = vec2u(work_idx % frame.work.x, work_idx / frame.work.x);
    let tiles_x = secondary_base[2];
    let tile_idx = (work_xy.y >> 3u) * tiles_x + (work_xy.x >> 3u);
    let sec_word = refl_secondary_pool_word(work_xy, tiles_x, secondary_base[1], secondary_base[3], secondary_base[4u + tile_idx]);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      let view_dir_p = sssr_normalize(-view_origin);
      let view_n = sssr_normalize((frame.view * vec4f(surf_n, 0.0)).xyz);
      let rv = reflect(-view_dir_p, view_n);
      world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
    }
  }

  let hit_off = refl_hit_word_offset(ray_idx);
  let hit_w0 = ray_queue_buf[hit_off];
  let hit_dist = unpack2x16float(hit_w0 & 0xffffu).x;
  let geom_n = refl_unpack_oct8(hit_w0 >> 16u);
  let bias = clamp(0.002 + abs(view_origin.z) * 0.0004, 0.002, 0.025);
  let hit_world = world_origin + surf_n * bias + world_dir * hit_dist;
  let viewDir = -world_dir;

  var hit_n = mn;
  if (dot(hit_n, viewDir) < 0.0) {
    hit_n = -hit_n;
  }
  let spec4 = select(vec4f(0.2, 0.2, 0.2, 0.93808315), unpack4x8unorm(mat3), mat3 != 0u);
  let f0 = spec4.rgb * spec4.rgb;
  let r_hit = max(0.002, spec4.a * spec4.a);
  let coat4 = select(vec4f(0.0), unpack4x8unorm(coatWord), coatWord != 0u);
  let coatFactor = coat4.x;
  let coatR = max(0.002, coat4.y * coat4.y);
  // Kaplanyan & Dachsbacher (SIGGRAPH 2013) path-space roughness regularization:
  // convolves secondary direct specular roughness in quadrature with primary GGX ray cone (0.15 * r_prim^2),
  // preserving compact glossy highlights (Copper r=0.22 -> Gold r=0.14 => 0.164) while taming grazing singularities.
  let primary_r = select(min(sqrt(max(sssr_work_alpha(surf), 0.0)), 0.16), sqrt(max(sssr_work_alpha(surf), 0.0)), !is_secondary);
  let r_hit_reg = clamp(sqrt(r_hit * r_hit + 0.15 * primary_r * primary_r), 0.002, 1.0);
  let coat_r_reg = clamp(sqrt(coatR * coatR + 0.15 * primary_r * primary_r), 0.002, 1.0);

  // 1) Pixel-exact unshadowed Direct Sun BRDF (matching primary OpenPBR dual-lobe + physical 0.533 deg sun disk).
  let disableSun = (frame.work.w & 32u) != 0u;
  let disableLocal = (frame.work.w & 64u) != 0u;
  var sunLo = vec3f(0.0);
  let sunIrr = gi_world.sunIrradiance.xyz;
  let sunDir = gi_world.sunDirection.xyz;
  let sunNdotl = max(dot(hit_n, sunDir), 0.0);
  if (!disableSun && sunNdotl > 1.0e-4 && dot(geom_n, sunDir) > -0.05 && max(sunIrr.x, max(sunIrr.y, sunIrr.z)) > 1.0e-4) {
    sunLo = refl_hl_eval_brdf_radiance(
      sunIrr * sunNdotl,
      hit_n,
      viewDir,
      sunDir,
      0.00465,
      albedo,
      f0,
      r_hit_reg,
      coatFactor,
      coat_r_reg
    );
  }

  // 2) Pixel-exact 4-draw unbiased RIS Direct Local Light BRDF over GiLightGrid.
  var localLo = vec3f(0.0);
  var localDir = vec3f(0.0, 1.0, 0.0);
  var localTMax = 0.0;
  let shadowBias = clamp(0.015 + hit_dist * 0.0015, 0.015, 0.08);
  let totalLights = gi_light_grid_uniform.counts.x;
  let surfaceActive =
    dot(albedo, vec3f(0.2126, 0.7152, 0.0722)) > 1.0e-5 ||
    max(f0.r, max(f0.g, f0.b)) > 0.005 ||
    coatFactor > 0.005;
  var baseRng = refl_hl_mix32(
    (chosen_pixel.x * 1664525u) ^ (chosen_pixel.y * 1013904223u) ^ (frame.state.x * 2654435761u) ^ select(0u, 0x9e3779b9u, is_secondary)
  );
  if (!disableLocal && totalLights > 0u && surfaceActive && arrayLength(&gi_light_records) > 0u && arrayLength(&gi_light_grid_data) >= 64u) {
    let dim = gi_light_grid_uniform.counts.w;
    let slots = dim * dim * dim;
    let kLight = gi_light_grid_uniform.counts.z;
    let globalCount = gi_light_grid_uniform.counts.y;
    let globalTailCount = u32(max(gi_light_grid_uniform.origin.w, 0));
    let tailMetaBase = 64u + slots * (1u + kLight);
    let tailPoolBase = tailMetaBase + slots * 2u;
    let halfDim = i32(dim / 2u);
    let cCoord = vec3i(floor(hit_world / 3.5));
    let deltaC = cCoord - gi_light_grid_uniform.origin.xyz;
    var pageCount = 0u;
    var pageSlot = 0u;
    var pageTailOffset = 0u;
    var pageTailCount = 0u;
    if (all(deltaC >= vec3i(-halfDim)) && all(deltaC <= vec3i(i32(dim) - 1 - halfDim))) {
      let wx = u32(((cCoord.x % i32(dim)) + i32(dim)) % i32(dim));
      let wy = u32(((cCoord.y % i32(dim)) + i32(dim)) % i32(dim));
      let wz = u32(((cCoord.z % i32(dim)) + i32(dim)) % i32(dim));
      pageSlot = (wz * dim + wy) * dim + wx;
      pageCount = gi_light_grid_data[64u + pageSlot];
      pageTailOffset = gi_light_grid_data[tailMetaBase + pageSlot * 2u];
      pageTailCount = gi_light_grid_data[tailMetaBase + pageSlot * 2u + 1u];
    }
    let topTotal = pageCount + globalCount;
    let tailTotal = pageTailCount + globalTailCount;
    if ((topTotal + tailTotal) > 0u) {
      let tailDraws = select(0u, select(4u, 1u, topTotal > 0u), tailTotal > 0u);
      let topDraws = select(0u, min(topTotal, 4u - tailDraws), topTotal > 0u);
      let draws = topDraws + tailDraws;
      var wSum = 0.0;
      var chosenLo = vec3f(0.0);
      var chosenDir = vec3f(0.0, 1.0, 0.0);
      var chosenDist = 0.0;
      var chosenW = 0.0;
      var chosenEnd = 0.0;
      var rng = baseRng;
      for (var m = 0u; m < draws; m++) {
        rng = refl_hl_mix32(rng + m * 1013u);
        var lightIdx = 0u;
        var tierScale = 0.0;
        if (m < topDraws) {
          let pick = select(rng % topTotal, m, topTotal <= topDraws);
          if (pick < pageCount) {
            lightIdx = gi_light_grid_data[64u + slots + pageSlot * kLight + pick];
          } else {
            lightIdx = gi_light_grid_data[pick - pageCount];
          }
          tierScale = f32(topTotal) / f32(topDraws);
        } else {
          let tIdx = m - topDraws;
          let pick = select(rng % tailTotal, tIdx, tailTotal <= tailDraws);
          if (pick < pageTailCount) {
            lightIdx = gi_light_grid_data[tailPoolBase + pageTailOffset + pick];
          } else {
            lightIdx = gi_light_grid_data[tailPoolBase + (pick - pageTailCount)];
          }
          tierScale = f32(tailTotal) / f32(tailDraws);
        }
        if (lightIdx >= arrayLength(&gi_light_records)) {
          continue;
        }
        let rec = gi_light_records[lightIdx];
        let lightXi = vec2f(
          f32(refl_hl_mix32(rng ^ 0x68bc21ebu)) * (1.0 / 4294967295.0),
          f32(refl_hl_mix32(rng ^ 0x02e5be93u)) * (1.0 / 4294967295.0)
        );
        let evalRes = refl_hl_eval_local_light(rec, hit_world, hit_n, lightXi);
        if (evalRes.distance <= 0.0 || dot(geom_n, evalRes.direction) <= -0.05) {
          continue;
        }
        let loCand = refl_hl_eval_brdf_radiance(
          evalRes.irradiance,
          hit_n,
          viewDir,
          evalRes.direction,
          evalRes.angularRadius,
          albedo,
          f0,
          r_hit_reg,
          coatFactor,
          coat_r_reg
        );
        let targetPdf = dot(loCand, vec3f(0.2126, 0.7152, 0.0722));
        let weight = targetPdf * tierScale;
        wSum += weight;
        let u = f32(refl_hl_mix32(rng ^ 0x2c1b3c6du)) * (1.0 / 4294967295.0);
        if (weight > 0.0 && u * wSum < weight) {
          chosenLo = loCand;
          chosenDir = evalRes.direction;
          chosenDist = evalRes.distance;
          chosenW = targetPdf;
          chosenEnd = evalRes.endBias;
        }
      }
      if (wSum > 0.0 && chosenW > 0.0) {
        localLo = chosenLo * (wSum / max(chosenW, 1.0e-7));
        localDir = chosenDir;
        localTMax = max(chosenDist - shadowBias - chosenEnd, 0.02);
      }
    }
  }

  // 3) Pack BOTH deterministic Direct Sun and unbiased 4-draw RIS Local Light separately (zero Sun-vs-Local
  //    importance-sampling fireflies when an occluded Sun vastly outweighs a visible doorway local light).
  let sunRad9e5 = select(0u, deferred_pack_rgb9e5(sunLo), max(sunLo.x, max(sunLo.y, sunLo.z)) > 1.0e-5);
  let localRad9e5 = select(
    0u,
    deferred_pack_rgb9e5(localLo),
    localTMax > 0.0 && max(localLo.x, max(localLo.y, localLo.z)) > 1.0e-5
  );

  // Offset shadow origin along the triangle's true geometric normal (never normal-mapped mn) to prevent
  // self-shadowing acne on steep relief normal maps (e.g. beveled brick mortar).
  let shadowOrigin = hit_world + geom_n * shadowBias;
  refl_direct_req[miss_idx] = ReflCwbvhDirectReq(
    vec4f(shadowOrigin, localTMax),
    vec4u(pack2x16snorm(deferred_oct_encode(localDir)), localRad9e5, sunRad9e5, coatWord)
  );
}
`;
}

/**
 * Scope 393 Dispatch 4 (`Refl/HitLight DirectShadow`):
 * Ultra-lean CWBVH-8 shadow visibility pass (`2.0 KiB` LDS, `12` storage buffers) tracing exact sun and
 * RIS local-light shadow rays (including off-screen walls 180 deg behind camera, dynamic objects, OMM foliage,
 * and optional colored glass transmittance), then packing final 32 B `ReflCwbvhShaded` records in-place.
 */
export function reflCwbvhDirectShadowWgsl(transmissive = false): string {
  const rayMask = transmissive
    ? `${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u | ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u`
    : `${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u`;
  return /* wgsl */ `
${SSSR_INDIRECT_LAYOUT_WGSL}
${DEFERRED_RGB9E5_CODEC_WGSL}
${giCwbvh8ShadowInlineWgsl(transmissive, 64, 1, true, false, false)}

struct ReflGiWorldUniform {
  sunDirection: vec4f,
  sunIrradiance: vec4f,
  referenceCamera: vec4f,
}

fn refl_shadow_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) {
    let signs = select(vec2f(-1.0), vec2f(1.0), n.xy >= vec2f(0.0));
    n = vec3f((vec2f(1.0) - abs(n.yx)) * signs, n.z);
  }
  let len2 = dot(n, n);
  return select(vec3f(0.0, 1.0, 0.0), n * inverseSqrt(max(len2, 1.0e-20)), len2 > 1.0e-20);
}

@group(0) @binding(0) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(1) var<uniform> gi_world: ReflGiWorldUniform;
@group(0) @binding(2) var<storage, read> refl_cwbvh_mat: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> refl_direct_buf: array<vec4u>;

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let miss_idx = (group.y * groups.x + group.x) * 64u + lane;
  if (
    miss_idx >= work_args.hitlight_args.w ||
    miss_idx >= arrayLength(&refl_cwbvh_mat) ||
    (miss_idx * 2u + 1u) >= arrayLength(&refl_direct_buf)
  ) {
    return;
  }
  let mat = refl_cwbvh_mat[miss_idx];
  let out_base = miss_idx * 2u;
  if (mat.x == 0u) {
    refl_direct_buf[out_base] = vec4u(0u);
    refl_direct_buf[out_base + 1u] = vec4u(0u);
    return;
  }
  let w0 = refl_direct_buf[out_base];
  let w1 = refl_direct_buf[out_base + 1u];
  let origin = bitcast<vec3f>(w0.xyz);
  let localTMax = bitcast<f32>(w0.w);
  let localRad9e5 = w1.y;
  let sunRad9e5 = w1.z;
  let mask = ${rayMask};

  var totalDirect = vec3f(0.0);
  // Single textual sh_trace_shadow_ray call site inside a 2-step loop (Sun then RIS Local):
  // keeps ISA compact (~50% smaller, fits L1 I-Cache) with zero Sun-vs-Local importance fireflies.
  for (var passIdx = 0u; passIdx < 2u; passIdx++) {
    let rad9e5 = select(localRad9e5, sunRad9e5, passIdx == 0u);
    let tMax = select(localTMax, 256.0, passIdx == 0u);
    if (rad9e5 == 0u || !(tMax > 0.0)) {
      continue;
    }
    let rayDir = select(refl_shadow_oct_decode(unpack2x16snorm(w1.x)), gi_world.sunDirection.xyz, passIdx == 0u);
    let vis = sh_trace_shadow_ray(origin, rayDir, 0.015, tMax, mask, lane).rgb;
    totalDirect += deferred_unpack_rgb9e5(rad9e5) * vis;
  }

  refl_direct_buf[out_base] = mat;
  refl_direct_buf[out_base + 1u] = vec4u(deferred_pack_rgb9e5(totalDirect), w1.w, 0u, 0u);
}
`;
}
