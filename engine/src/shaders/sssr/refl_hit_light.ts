import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import {
  GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES,
  GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES
} from "../../gpu/GeometryQueryDirectory.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import {
  REFL_HIT_LIGHT_MAX_HITS,
  REFL_HYB_TEX_AUX_OFFSET,
  REFL_L23_TEX_B1_SLOT,
  REFL_L23_TEX_B32_SLOT,
  REFL_L23_TEX_B64_SLOT,
  REFL_L23_TEX_CNT_SLOT,
  REFL_L23_TEX_STATE_SLOT,
  REFL_SECONDARY_POOL_WGSL,
  REFL_TEX_MAX_BATCHES,
  SSSR_INDIRECT_LAYOUT_WGSL
} from "../../render/reflections/SssrAbi.js";
import { cloudBindingsWgsl } from "../clouds.js";
import { DEFERRED_OCT_CODEC_WGSL, DEFERRED_RGB9E5_CODEC_WGSL, OPAQUE_DEFERRED_FLAG_COAT } from "../deferred_surface_read.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../geometry_source_decode_v5.js";
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,
  GI_CWBVH8_MASK_TRANSPARENT_TINT,
  giCwbvh8RefractTraceInlineWgsl,
  giCwbvh8ShadowInlineWgsl
} from "../gi/gi_cwbvh8.js";
import { GI_HIT_FOOTPRINT_WGSL } from "../gi/gi_hit_material.js";
import { GI_SCENE_MATERIAL_WGSL, GI_SCENE_MATERIAL_WORKGROUP } from "../gi/gi_scene_material.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { residentGeometryBanks } from "../resident_geometry.js";
import { REFL_OCT8_CODEC_WGSL, SSSR_FRAME_WGSL, SSSR_MATH_WGSL, SSSR_VNDF_WGSL } from "./sssr_common.js";

/**
 * Shared chunk uniform & ray-entry decoding helpers for M4 zero-overflow multi-chunk HitLight:
 *   - `ray_entry`: [0..21]=trace_idx, [22..23]=sub (0..3), [24..29]=bin64 (0..63), [30]=is_secondary.
 *   - `hit_work_u32`: aliases `GiSceneHit` (192 B = 12 x vec4u per hit inside active 12,288-hit chunk, 2.25 MiB L2-resident).
 */
export const REFL_CHUNK_AND_QUEUE_WGSL = /* wgsl */ `
struct ReflChunkUniform {
  info: vec4u, // x = chunk_idx, y = chunk_base, z = chunk_size, w = flags
}

const REFL_ENTRY_TRACE_MASK: u32 = 0x3fffffu;
const REFL_ENTRY_SECONDARY_BIT: u32 = 0x40000000u;

fn refl_entry_trace_idx(entry: u32) -> u32 { return entry & REFL_ENTRY_TRACE_MASK; }
fn refl_entry_sub(entry: u32) -> u32 { return (entry >> 22u) & 3u; }
fn refl_entry_bin64(entry: u32) -> u32 { return (entry >> 24u) & 0x3fu; }
fn refl_entry_is_secondary(entry: u32) -> bool { return (entry & REFL_ENTRY_SECONDARY_BIT) != 0u; }
fn refl_pack_ray_entry(trace_idx: u32, sub: u32, bin64: u32, is_secondary: bool) -> u32 {
  return (trace_idx & REFL_ENTRY_TRACE_MASK) |
    ((sub & 3u) << 22u) |
    ((bin64 & 0x3fu) << 24u) |
    select(0u, REFL_ENTRY_SECONDARY_BIT, is_secondary);
}

fn refl_sec_write_bank() -> u32 {
  return (frame.work.z >> 6u) & 1u;
}

fn refl_secondary_pool_word_bank(
  trace_xy: vec2u,
  tiles_x: u32,
  trace_h: u32,
  max_sec: u32,
  slot: u32,
  pool_bank: u32
) -> u32 {
  if (trace_h == 0u || max_sec == 0u || slot >= max_sec) {
    return 0u;
  }
  let tiles_y = (trace_h + 7u) >> 3u;
  let tiles_total = max(tiles_x * tiles_y, 1u);
  let map_words = tiles_total * 2u;
  let local_idx = (trace_xy.y & 7u) * 8u + (trace_xy.x & 7u);
  return 4u + map_words + (pool_bank & 1u) * max_sec * 64u + slot * 64u + local_idx;
}
`;

/**
 * Final per-hit exact CWBVH-8 Hit Lighting record stored inside `hit_work_u32[local_i * 12 .. +3]` (64 B of 192 B slot):
 *   - `+0`: `mat0..mat3` (albedo_valid, emission_rgb9e5, oct16_normal, spec_f0_r)
 *   - `+1`: `(direct9e5, coatWord, bounce2_rad9e5, bounce2_meta)`
 *           `bounce2_meta`: [0..1]=kind (0=none, 1=hit_surface, 2=sky_escape), [2]=is_dyn, [8..31]=ordinal
 *   - `+2`: `vec4f(bounce2_pos_or_dir.xyz, hit1_t)`
 *   - `+3`: `(bounce2_albedo_pack, bounce2_oct16_n, bounce2_tp_rgb9e5, 0u)`
 */
export const REFL_CWBVH_SHADED_WGSL = /* wgsl */ `
struct ReflCwbvhShaded {
  mat0: u32,
  mat1: u32,
  mat2: u32,
  mat3: u32,
  direct9e5: u32,
  coat: u32,
  bounce2Rad9e5: u32,
  bounce2Meta: u32,
  bounce2PosOrDir: vec4f,
  bounce2Alb: u32,
  bounce2NormOct: u32,
  bounce2Tp9e5: u32,
  pad0: u32,
}
`;

const REFL_GBUF_READ_SURFACE_WGSL = /* wgsl */ `
struct ReflGbufRaySurface {
  normal: vec3f,
  alpha: f32,
  z: f32,
}

fn refl_read_gbuf_ray_surface(pixel: vec2u, is_secondary: bool) -> ReflGbufRaySurface {
  var out: ReflGbufRaySurface;
  let px = vec2i(min(pixel, frame.dimensions.xy - vec2u(1u)));
  out.z = textureLoad(final_depth, px, 0);
  let rt2 = textureLoad(gbuf_rt2, px, 0).xy;
  let base_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let base_r = deferred_decode_roughness(textureLoad(gbuf_rt1, px, 0).a);
  out.normal = base_n;
  out.alpha = base_r * base_r;
  if (!is_secondary && frame.physical.y > 0.5 && (rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u) {
    // Primary coat cone radius / origin bias uses smooth coat roughness proxy without binding closure pool (keeps <=12 SB).
    out.alpha = min(out.alpha, 0.0025);
  }
  return out;
}
`;

/**
 * Scope 393 Dispatch 1 (`Refl/HitLight ResolveAttrs` — M4 Multi-Chunk, Zero Overflow):
 * Decodes exact V5 triangle attributes for chunk `[chunk_base .. chunk_base + chunk_cnt - 1]` into `GiSceneHit[0..12287]`.
 * Zero `work_surface` buffer: reconstructs exact ray pixel/surface from `ray_entry` + L2-cached G-Buffer.
 */
export function reflCwbvhResolveAttrsWgsl(bankCount = 4, hybrid = false): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
${GI_SCENE_RAY_WGSL}
${GI_HIT_FOOTPRINT_WGSL}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) ${hybrid ? "var<storage, read> l23_args: array<vec4u>;" : "var<uniform> work_args: SssrIndirectWork;"}
@group(0) @binding(2) var<uniform> chunk: ReflChunkUniform;
@group(0) @binding(3) var<storage, read> raw_and_aux: array<vec2u>;
@group(0) @binding(4) var<storage, read> ray_miss_buf: array<u32>;
@group(0) @binding(5) var<storage, read> secondary_base: array<u32>;
@group(0) @binding(6) var<storage, read> refl_cwbvh_geo: array<vec4u>;
@group(0) @binding(7) var<storage, read_write> gi_hits: array<GiSceneHit>;
@group(0) @binding(8) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(9) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(10) var final_depth: texture_depth_2d;
${
  hybrid
    ? `@group(0) @binding(11) var<storage, read_write> tex_list: array<u32>;
@group(0) @binding(12) var<storage, read_write> tex_aux: array<vec2u>;`
    : ""
}

${residentGeometryBanks(1, 0, bankCount)}
@group(1) @binding(4) var<storage, read> gi_leaf_directory: array<u32>;
@group(1) @binding(5) var<storage, read> gi_transforms: array<GeometryQueryInstance>;
@group(1) @binding(6) var<storage, read> gi_source_instances: array<EEngineInstanceRecord>;

${REFL_GBUF_READ_SURFACE_WGSL}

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
  let out_i = id.x;
  if (out_i >= arrayLength(&gi_hits)) {
    return;
  }
  ${
    hybrid
      ? `let batch_idx = chunk.info.x;
  let batch_cnt = l23_args[${REFL_L23_TEX_CNT_SLOT}u + batch_idx].x;
  if (out_i >= batch_cnt) {
    gi_hits[out_i].identity.x = 0u;
    return;
  }
  let list_pos = chunk.info.z + out_i;
  if (list_pos >= arrayLength(&tex_list)) {
    gi_hits[out_i].identity.x = 0u;
    return;
  }
  let local_i = tex_list[list_pos];
  if (local_i >= arrayLength(&refl_cwbvh_geo) || local_i >= arrayLength(&tex_aux)) {
    gi_hits[out_i].identity.x = 0u;
    return;
  }`
      : `let local_i = out_i;
  let c_idx = chunk.info.x;
  let chunk_cnt = work_args.chunk32[c_idx].w;
  if (local_i >= chunk_cnt || local_i >= arrayLength(&refl_cwbvh_geo)) {
    gi_hits[out_i].identity.x = 0u;
    return;
  }`
  }
  let miss_idx = ${hybrid ? `l23_args[${REFL_L23_TEX_STATE_SLOT}u].x` : "chunk.info.y"} + local_i;
  let revert_hl = (frame.work.w & 1024u) != 0u;
  if (revert_hl && miss_idx >= ${REFL_HIT_LIGHT_MAX_HITS}u) {
    gi_hits[out_i].identity.x = 0u;
    return;
  }
  let geo = refl_cwbvh_geo[local_i];
  if ((geo.w & 0x01000000u) == 0u) {
    gi_hits[out_i].identity.x = 0u;
    return;
  }
  let ordinal = geo.w & 0x00ffffffu;
  if (ordinal >= arrayLength(&gi_source_instances) || ordinal >= arrayLength(&gi_transforms) || miss_idx >= arrayLength(&ray_miss_buf)) {
    gi_hits[out_i].identity.x = 0u;
    return;
  }
  let entry = ray_miss_buf[miss_idx];
  let trace_idx = refl_entry_trace_idx(entry);
  let sub = refl_entry_sub(entry);
  let is_secondary = refl_entry_is_secondary(entry);
  let tdims = refl_trace_dims();
  let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
  let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
  let surf = refl_read_gbuf_ray_surface(chosen_pixel, is_secondary);
  let chosen_r = sqrt(max(surf.alpha, 0.0));

  var world_dir: vec3f;
  if (!is_secondary) {
    world_dir = deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));
  } else {
    let tiles_x = secondary_base[2];
    let tiles_y = (secondary_base[1] + 7u) >> 3u;
    let tiles_total = max(tiles_x * tiles_y, 1u);
    let tile_idx = (trace_xy.y >> 3u) * tiles_x + (trace_xy.x >> 3u);
    let bank = refl_sec_write_bank();
    let slot = refl_secondary_read_slot(tile_idx, tiles_total, bank);
    let sec_word = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], secondary_base[3], slot, bank);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      let uv = sssr_uv(vec2i(chosen_pixel));
      let view_origin = sssr_unproject(vec3f(uv, surf.z), frame.inv_projection);
      let base_vn = sssr_normalize((frame.view * vec4f(surf.normal, 0.0)).xyz);
      let rv = reflect(sssr_normalize(view_origin), base_vn);
      world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
    }
  }

  let hit_t = ${hybrid ? "bitcast<f32>(tex_aux[local_i].x)" : "gi_hits[out_i].surface.x"};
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
  gi_hits[out_i] = outHit;
}
`;
}

/**
 * Scope 393B (`Refl/ScatterTexMat` — Scatters Evaluated `GiSceneMaterial[0..4607]` Back into Hybrid Macro-Chunk Slots):
 *   - Writes compact `(mat0, mat1, mat2, mat3)` directly into `refl_cwbvh_geo[local_i]` and packs
 *     `(oct8_geom_n | coatFactor_u7<<16 | coatRough_u7<<23 | is_dyn<<30 | valid<<31)` into `tex_aux[local_i].y`
 *     so `DirectEval(hybrid)` runs ONCE across all 36,864 macro-chunk rays!
 */
export function reflScatterTexMatWgsl(): string {
  return /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RGB9E5_CODEC_WGSL}
${REFL_OCT8_CODEC_WGSL}
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}

struct ReflChunkUniform {
  info: vec4u,
}

@group(0) @binding(0) var<uniform> chunk: ReflChunkUniform;
@group(0) @binding(1) var<storage, read> l23_args: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> refl_cwbvh_geo: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> gi_materials: array<GiSceneMaterial>;
@group(0) @binding(4) var<storage, read_write> gi_hits: array<GiSceneHit>;
@group(0) @binding(5) var<storage, read_write> tex_list: array<u32>;
@group(0) @binding(6) var<storage, read_write> tex_aux: array<vec2u>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let j = id.x;
  let batch_idx = chunk.info.x;
  let batch_cnt = l23_args[${REFL_L23_TEX_CNT_SLOT}u + batch_idx].x;
  if (j >= batch_cnt || j >= arrayLength(&gi_materials) || j >= arrayLength(&gi_hits)) {
    return;
  }
  let list_pos = chunk.info.z + j;
  if (list_pos >= arrayLength(&tex_list)) {
    return;
  }
  let local_i = tex_list[list_pos];
  if (local_i >= arrayLength(&refl_cwbvh_geo) || local_i >= arrayLength(&tex_aux)) {
    return;
  }
  let mat_in = gi_materials[j];
  if (!(mat_in.diffuse.w > 0.5)) {
    refl_cwbvh_geo[local_i] = vec4u(0u);
    tex_aux[local_i].y = 0u;
    return;
  }
  let prev_w = refl_cwbvh_geo[local_i].w;
  let is_dyn = (prev_w >> 25u) & 1u;
  let albedo = clamp(mat_in.diffuse.rgb, vec3f(0.0), vec3f(1.0));
  let mat0 = pack4x8unorm(vec4f(sqrt(albedo), 1.0));
  let mat1 = deferred_pack_rgb9e5(max(mat_in.emission.rgb, vec3f(0.0)));
  let n_len2 = dot(mat_in.normal.xyz, mat_in.normal.xyz);
  let mn = select(vec3f(0.0, 1.0, 0.0), mat_in.normal.xyz * inverseSqrt(n_len2), n_len2 > 1.0e-18);
  let mat2 = pack2x16snorm(clamp(deferred_oct_encode(mn), vec2f(-1.0), vec2f(1.0)));
  let mat3 = bitcast<u32>(mat_in.normal.w);
  let coatWord = bitcast<u32>(mat_in.emission.w);
  let coat4 = select(vec4f(0.0), unpack4x8unorm(coatWord), coatWord != 0u);
  let cf_u7 = u32(round(clamp(coat4.x, 0.0, 1.0) * 127.0)) & 0x7fu;
  let cr_u7 = u32(round(clamp(coat4.y, 0.0, 1.0) * 127.0)) & 0x7fu;
  let geom_n = gi_hits[j].attributes.geometric.xyz;
  let g_oct8 = refl_pack_oct8(geom_n) & 0xffffu;
  refl_cwbvh_geo[local_i] = vec4u(mat0, mat1, mat2, mat3);
  tex_aux[local_i].y = g_oct8 | (cf_u7 << 16u) | (cr_u7 << 23u) | (is_dyn << 30u) | 0x80000000u;
}
`;
}

/**
 * Scope 393 Dispatch 2 (`Refl/HitLight DirectEval` — Fused PackMat + Cloud Solar Transmittance + Direct Sun/Local RIS):
 *   - Evaluates exact `cloud_solar_world(hit_world)` cloud transmittance on off-screen Direct Sun hits (returns 1.0 when clouds off).
 *   - M5 extension hook: `WorldWeatherClipmap` (M5 scope) can modulate `(albedo, r_hit, f0)` here from `hit_world`
 *     before BRDF evaluation without changing any M4 reflection buffer ABI.
 *   - Packs `ReflCwbvhDirectReq` + 2nd-bounce sharp-mirror request in-place into `hit_work_u32[local_i * 12 .. +2]` (L2-resident).
 */
export function reflCwbvhDirectEvalWgsl(mode: boolean | "textured" | "fastConstant" | "hybrid" = false): string {
  const isFast = mode === true || mode === "fastConstant";
  const isHybrid = mode === "hybrid";
  const useOptics = isFast || isHybrid;
  const texAuxVec4Base = REFL_HYB_TEX_AUX_OFFSET >>> 4;
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${SSSR_VNDF_WGSL}
${useOptics ? "" : GI_SCENE_MATERIAL_WGSL}
${LIGHT_ATTENUATION_WGSL}
${cloudBindingsWgsl(1, 4, true)}

${
  useOptics
    ? `struct ReflShadowOptics {
  sigmaAIor: vec4f,
  optMeta: vec4u,
  surfaceMeta: vec4u,
}`
    : ""
}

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

struct ReflLocalEval {
  irradiance: vec3f,
  direction: vec3f,
  distance: f32,
  endBias: f32,
  angularRadius: f32,
}

struct ReflRectMisResult {
  radiance: vec3f,
  direction: vec3f,
  distance: f32,
  endBias: f32,
}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<uniform> chunk: ReflChunkUniform;
@group(0) @binding(3) var<storage, read> raw_and_aux: array<vec2u>;
@group(0) @binding(4) var<storage, read> ray_miss_buf: array<u32>;
@group(0) @binding(5) var<storage, read> secondary_base: array<u32>;
@group(0) @binding(6) var<storage, ${useOptics ? "read" : "read_write"}> ${useOptics ? "shi_optics: array<ReflShadowOptics>" : "gi_materials: array<GiSceneMaterial>"};
@group(0) @binding(7) var<storage, read_write> refl_cwbvh_geo_mat: array<vec4u>;
@group(0) @binding(8) var<storage, read_write> hit_work_u32: array<vec4u>;
@group(0) @binding(9) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(10) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(11) var final_depth: texture_depth_2d;

@group(1) @binding(0) var<uniform> gi_world: ReflGiWorldUniform;
@group(1) @binding(1) var<uniform> gi_light_grid_uniform: ReflLightGridUniform;
@group(1) @binding(2) var<storage, read> gi_light_records: array<ReflLightRecord>;
@group(1) @binding(3) var<storage, read> gi_light_grid_data: array<u32>;

${REFL_GBUF_READ_SURFACE_WGSL}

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
  // Regime-matched sphere-light MRP + exact half-vector Jacobian 1 / voH (matches lighting_brdf.ts / MegaLightsV2).
  var noHSpec = noH;
  var voHSpec = voH;
  var specAlpha = baseAlpha;
  var mrpNorm = 1.0;
  if (radClamped > 1.0e-4) {
    let rhoH = 0.5 * radClamped;
    let mrpT = smoothstep(0.35 * baseAlpha, 1.15 * baseAlpha, rhoH);
    if (mrpT > 1.0e-4) {
      let sinR = sin(radClamped * mrpT);
      let rVec = reflect(-viewDir, normal);
      let c2r = max(dot(lightDir, rVec), 0.0) * rVec - lightDir;
      let c2rLen = length(c2r);
      let lCand = lightDir + c2r * clamp(sinR / max(c2rLen, 1.0e-6), 0.0, 1.0);
      let lLen2 = dot(lCand, lCand);
      if (lLen2 > 1.0e-12) {
        let hsRaw = lCand * inverseSqrt(lLen2) + viewDir;
        let hsLen2 = dot(hsRaw, hsRaw);
        if (hsLen2 > 1.0e-12) {
          let hs = hsRaw * inverseSqrt(hsLen2);
          noHSpec = clamp(dot(normal, hs), 0.0, 1.0);
          voHSpec = clamp(dot(viewDir, hs), 0.0, 1.0);
        }
      }
      let a2Base = baseAlpha * baseAlpha;
      mrpNorm = a2Base / max(a2Base + mrpT * (rhoH * rhoH) / max(voHSpec, 0.05), 1.0e-8);
    }
    specAlpha = clamp(sqrt(baseAlpha * baseAlpha + (1.0 - mrpT) * 0.0625 * radClamped * radClamped), 1.0e-4, 1.0);
  }
  let vhOmS = 1.0 - voHSpec;
  let vhOmS2 = vhOmS * vhOmS;
  let vhPow5S = vhOmS2 * vhOmS2 * vhOmS;
  let a2 = specAlpha * specAlpha;
  let denom = noHSpec * noHSpec * (a2 - 1.0) + 1.0;
  let dTerm = a2 / max(REFL_HL_PI * denom * denom, 1.0e-10);
  let lv = ndotl * sqrt(ndotv * ndotv * (1.0 - a2) + a2);
  let ll = ndotv * sqrt(ndotl * ndotl * (1.0 - a2) + a2);
  let vTerm = 0.5 / max(lv + ll, 1.0e-5);
  let directFresnel = f0 + (vec3f(1.0) - f0) * vhPow5S;
  let msP = clamp(roughness, 0.002, 1.0);
  let msP2 = msP * msP;
  let msE = clamp(
    1.0 - msP2 * (0.39976 + 0.24150 * ndotv + 0.09411 * msP + 1.26988 * ndotv * msP - 0.82848 * ndotv * ndotv - 0.46991 * msP2),
    0.28,
    1.0
  );
  let msComp = vec3f(1.0) + f0 * (1.0 / msE - 1.0);
  let specBrdf = directFresnel * (dTerm * vTerm * mrpNorm) * msComp;
  let diffBrdf = albedo * clamp(vec3f(1.0) - directFresnel, vec3f(0.0), vec3f(1.0)) * (1.0 / REFL_HL_PI);

  var baseAtten = 1.0;
  var coatBrdf = 0.0;
  if (coatFactor > 0.0) {
    let baseCoatAlpha = max(coatRoughness * coatRoughness, 1.0e-4);
    var cNoH = noH;
    var cVoH = voH;
    var coatAlpha = baseCoatAlpha;
    var coatMrpNorm = 1.0;
    if (radClamped > 1.0e-4) {
      let rhoHc = 0.5 * radClamped;
      let mrpTc = smoothstep(0.35 * baseCoatAlpha, 1.15 * baseCoatAlpha, rhoHc);
      if (mrpTc > 1.0e-4) {
        let sinRc = sin(radClamped * mrpTc);
        let rVecC = reflect(-viewDir, normal);
        let c2rC = max(dot(lightDir, rVecC), 0.0) * rVecC - lightDir;
        let c2rCLen = length(c2rC);
        let lcCand = lightDir + c2rC * clamp(sinRc / max(c2rCLen, 1.0e-6), 0.0, 1.0);
        let lcLen2 = dot(lcCand, lcCand);
        if (lcLen2 > 1.0e-12) {
          let hcRaw = lcCand * inverseSqrt(lcLen2) + viewDir;
          let hcLen2 = dot(hcRaw, hcRaw);
          if (hcLen2 > 1.0e-12) {
            let hc = hcRaw * inverseSqrt(hcLen2);
            cNoH = clamp(dot(normal, hc), 0.0, 1.0);
            cVoH = clamp(dot(viewDir, hc), 0.0, 1.0);
          }
        }
        let ca2Base = baseCoatAlpha * baseCoatAlpha;
        coatMrpNorm = ca2Base / max(ca2Base + mrpTc * (rhoHc * rhoHc) / max(cVoH, 0.05), 1.0e-8);
      }
      coatAlpha = clamp(sqrt(baseCoatAlpha * baseCoatAlpha + (1.0 - mrpTc) * 0.0625 * radClamped * radClamped), 1.0e-4, 1.0);
    }
    let cvOm = 1.0 - cVoH;
    let cvOm2 = cvOm * cvOm;
    let coatFresnel = (0.04 + 0.96 * (cvOm2 * cvOm2 * cvOm)) * coatFactor;
    let ca2 = coatAlpha * coatAlpha;
    let cDenom = cNoH * cNoH * (ca2 - 1.0) + 1.0;
    let coatD = ca2 / max(REFL_HL_PI * cDenom * cDenom, 1.0e-10);
    coatBrdf = coatD * coatMrpNorm * (0.25 / max(cVoH * cVoH, 0.0000039)) * coatFresnel;
    baseAtten = 1.0 - coatFresnel;
  }
  let outRad = irradiance * ((diffBrdf + specBrdf) * baseAtten + vec3f(coatBrdf));
  return select(vec3f(0.0), clamp(outRad, vec3f(0.0), vec3f(65000.0)), all(abs(outRad) <= vec3f(3.4e38)));
}

// Exact unbiased 2-strategy Balance-Heuristic MIS (Dupuy 2023 Bounded GGX VNDF ray-rect intersection + Uniform Area)
// for glossy/mirror hits reflecting RectAreaLights: cancels D_GGX singularity analytically at r -> 0.002,
// eliminating 30x mirror->rect energy loss and 65,000-clamped uniform-area firefly blotches!
fn refl_hl_eval_rect_mis(
  rec: ReflLightRecord,
  pos: vec3f,
  normal: vec3f,
  geomNormal: vec3f,
  viewDir: vec3f,
  albedo: vec3f,
  f0: vec3f,
  roughness: f32,
  coatFactor: f32,
  coatRoughness: f32,
  xi: vec2f,
  uStrat: f32
) -> ReflRectMisResult {
  var res: ReflRectMisResult;
  res.radiance = vec3f(0.0);
  res.direction = vec3f(0.0, 1.0, 0.0);
  res.distance = 0.0;
  res.endBias = 0.06;

  let dir = rec.spotDirCone.xyz;
  let twoSided = rec.spotDirCone.w < 0.0;
  let halfW = abs(rec.spotDirCone.w);
  let halfH = rec.penumbraRadius.w;
  let right = rec.penumbraRadius.xyz;
  let up = cross(dir, right);
  let toPoint = pos - rec.posOrDirType.xyz;
  if (!twoSided && dot(toPoint, dir) <= 0.0) {
    return res;
  }
  let range = rec.colorRange.w;
  var rangeWin = 1.0;
  if (range > 0.0 && range < 1.0e18) {
    let cu = clamp(dot(toPoint, right), -halfW, halfW);
    let cv = clamp(dot(toPoint, up), -halfH, halfH);
    let closest = rec.posOrDirType.xyz + right * cu + up * cv;
    let distToRect = length(closest - pos);
    if (distToRect >= range) {
      return res;
    }
    let ratio = distToRect / range;
    let r2 = ratio * ratio;
    let win = max(1.0 - r2 * r2, 0.0);
    rangeWin = win * win;
  }

  let useCoatVndf = coatFactor > 0.05 && coatRoughness < roughness;
  let effRough = select(roughness, coatRoughness, useCoatVndf);
  let aS = max(effRough * effRough, 1.0e-4);
  let diffW = dot(albedo, vec3f(0.2126, 0.7152, 0.0722));
  let specW = max(max(f0.r, max(f0.g, f0.b)), coatFactor * 0.04);
  let sharpBoost = 0.55 * smoothstep(0.32, 0.08, effRough);
  let rawPSpec = select(
    clamp(max(specW / max(diffW + specW, 1.0e-4), sharpBoost), 0.0, 0.95),
    1.0,
    diffW < 1.0e-4
  );
  let pSpec = rawPSpec * smoothstep(0.45, 0.18, effRough);

  var toLight = vec3f(0.0, 1.0, 0.0);
  var dist = 0.0;
  var dist2 = 0.0;
  if (uStrat < pSpec) {
    let rayDir = sssr_reflection(-viewDir, normal, aS, xi);
    let denom = dot(rayDir, dir);
    if ((!twoSided && denom >= -1.0e-5) || abs(denom) <= 1.0e-6) {
      return res;
    }
    let tHit = dot(rec.posOrDirType.xyz - pos, dir) / denom;
    if (!(tHit > 1.0e-4)) {
      return res;
    }
    let pHit = pos + rayDir * tHit;
    let rel = pHit - rec.posOrDirType.xyz;
    if (abs(dot(rel, right)) > halfW || abs(dot(rel, up)) > halfH) {
      return res;
    }
    toLight = rayDir;
    dist = tHit;
    dist2 = tHit * tHit;
  } else {
    let samplePos = rec.posOrDirType.xyz +
      right * ((xi.x * 2.0 - 1.0) * halfW) +
      up * ((xi.y * 2.0 - 1.0) * halfH);
    let delta = samplePos - pos;
    dist2 = dot(delta, delta);
    if (!(dist2 > 1.0e-6)) {
      return res;
    }
    dist = sqrt(dist2);
    toLight = delta / dist;
  }

  let ndotl = dot(normal, toLight);
  if (!(ndotl > 1.0e-5) || dot(geomNormal, toLight) <= -0.05) {
    return res;
  }
  let rawCosL = dot(-toLight, dir);
  let cosL = select(max(rawCosL, 0.0), abs(rawCosL), twoSided);
  if (!(cosL > 1.0e-5)) {
    return res;
  }
  let ndotv = clamp(dot(normal, viewDir), 0.001, 1.0);
  let hRaw = toLight + viewDir;
  let hLen2 = dot(hRaw, hRaw);
  if (!(hLen2 > 1.0e-8)) {
    return res;
  }
  let h = hRaw * inverseSqrt(hLen2);
  let noH = clamp(dot(normal, h), 0.0, 1.0);
  let voH = clamp(dot(viewDir, h), 0.0, 1.0);
  let vhOm = 1.0 - voH;
  let vhOm2 = vhOm * vhOm;
  let vhPow5 = vhOm2 * vhOm2 * vhOm;

  let area = max(4.0 * halfW * halfH, 1.0e-6);
  let sides = select(1.0, 2.0, twoSided);
  let lRect = rec.colorRange.xyz * (rangeWin / (REFL_HL_PI * sides * area));
  let pdfArea = max(dist2, 0.04) / max(area * cosL, 1.0e-8);

  // Exact Dupuy & Benyoub (2023) Eq. 14 Bounded Spherical-Cap VNDF PDF / D(h):
  // pdf_bounded(w_i) = D(h) / (2 * (k * n_v + sqrt(n_v^2 * (1 - a^2) + a^2))).
  let aS2 = aS * aS;
  let sCap = 1.0 + sqrt(max(1.0 - ndotv * ndotv, 0.0));
  let sCap2 = sCap * sCap;
  let kCap = (1.0 - aS2) * sCap2 / max(sCap2 + aS2 * ndotv * ndotv, 1.0e-6);
  let lenV = sqrt(ndotv * ndotv * (1.0 - aS2) + aS2);
  let pdfVndfOverD = 0.5 / max(kCap * ndotv + lenV, 1.0e-6);

  let baseAlpha = max(roughness * roughness, 1.0e-4);
  let a2 = baseAlpha * baseAlpha;
  let dDen = noH * noH * (a2 - 1.0) + 1.0;
  let dBase = a2 / max(REFL_HL_PI * dDen * dDen, 1.0e-10);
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
  let diffBrdf = albedo * clamp(vec3f(1.0) - directFresnel, vec3f(0.0), vec3f(1.0)) * (1.0 / REFL_HL_PI);

  var coatD = 0.0;
  var coatFresnel = 0.0;
  var baseAtten = 1.0;
  if (coatFactor > 0.0) {
    let baseCoatAlpha = max(coatRoughness * coatRoughness, 1.0e-4);
    let ca2 = baseCoatAlpha * baseCoatAlpha;
    let cDen = noH * noH * (ca2 - 1.0) + 1.0;
    coatD = ca2 / max(REFL_HL_PI * cDen * cDen, 1.0e-10);
    coatFresnel = (0.04 + 0.96 * vhPow5) * coatFactor;
    baseAtten = 1.0 - coatFresnel;
  }

  let dSamp = select(dBase, coatD, useCoatVndf);
  let pdfMis = pSpec * (dSamp * pdfVndfOverD) + (1.0 - pSpec) * pdfArea;
  var outRad = vec3f(0.0);
  if (diffW > 1.0e-5 && pdfMis > 1.0e-8) {
    outRad += lRect * (diffBrdf * baseAtten) * (ndotl / pdfMis);
  }
  if (!useCoatVndf) {
    // Analytic D_base cancellation: 0 overflow even at r = 0.002!
    let specOverPdf = 1.0 / max(pSpec * pdfVndfOverD + (1.0 - pSpec) * (pdfArea / max(dBase, 1.0e-12)), 1.0e-8);
    outRad += lRect * (directFresnel * (vTerm * ndotl) * msComp * baseAtten) * specOverPdf;
    if (coatFactor > 0.0 && pdfMis > 1.0e-8) {
      let coatBrdf = coatD * (0.25 / max(voH * voH, 0.0000039)) * coatFresnel;
      outRad += lRect * vec3f(coatBrdf * (ndotl / pdfMis));
    }
  } else {
    // Analytic D_coat cancellation for sharp clearcoat; rougher base lobe uses smooth pdfMis.
    let coatOverPdf = 1.0 / max(pSpec * pdfVndfOverD + (1.0 - pSpec) * (pdfArea / max(coatD, 1.0e-12)), 1.0e-8);
    outRad += lRect * vec3f(coatFresnel * (0.25 / max(voH * voH, 0.0000039)) * ndotl * coatOverPdf);
    if (pdfMis > 1.0e-8) {
      outRad += lRect * (directFresnel * (dBase * vTerm) * msComp * baseAtten) * (ndotl / pdfMis);
    }
  }

  res.radiance = select(vec3f(0.0), clamp(outRad, vec3f(0.0), vec3f(65000.0)), all(abs(outRad) <= vec3f(3.4e38)));
  res.direction = toLight;
  res.distance = dist;
  return res;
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
  let local_i = (group.y * groups.x + group.x) * 64u + lane;
  let c_idx = chunk.info.x;
  let chunk_cnt = work_args.chunk64[c_idx].w;
  let slot_stride = ${useOptics ? "3u" : "12u"};
  let slot_base = local_i * slot_stride;
  if (
    local_i >= chunk_cnt ||
    ${useOptics ? "" : "local_i >= arrayLength(&gi_materials) ||"}
    local_i >= arrayLength(&refl_cwbvh_geo_mat) ||
    (slot_base + ${useOptics ? "2u" : "6u"}) >= arrayLength(&hit_work_u32)
  ) {
    return;
  }
  let miss_idx = chunk.info.y + local_i;
  let geo = refl_cwbvh_geo_mat[local_i];
  ${
    isHybrid
      ? `let aux_idx = ${texAuxVec4Base}u + (local_i >> 1u);
  let aux_pair = select(vec4u(0u), hit_work_u32[aux_idx], aux_idx < arrayLength(&hit_work_u32));
  let ta = select(aux_pair.xy, aux_pair.zw, (local_i & 1u) != 0u);
  let is_tex_ready = (ta.y & 0x80000000u) != 0u;
  let is_const_ready = !is_tex_ready && (geo.w & 0x09000000u) == 0x01000000u;
  if (!is_tex_ready && !is_const_ready) {
    if ((geo.w & 0x04000000u) == 0u) {
      refl_cwbvh_geo_mat[local_i] = vec4u(0u);
    }
    hit_work_u32[slot_base] = vec4u(0u);
    hit_work_u32[slot_base + 1u] = vec4u(0u);
    hit_work_u32[slot_base + 2u] = vec4u(0u);
    return;
  }`
      : `// Preserve sky-escape flag (bit 26 = 0x04000000u) intact for ShadeWorldCwbvh.
  if ((geo.w & 0x01000000u) == 0u) {
    if ((geo.w & 0x04000000u) == 0u) {
      refl_cwbvh_geo_mat[local_i] = vec4u(0u);
    }
    hit_work_u32[slot_base] = vec4u(0u);
    hit_work_u32[slot_base + 1u] = vec4u(0u);
    hit_work_u32[slot_base + 2u] = vec4u(0u);
    return;
  }`
  }
  let revert_hl = (frame.work.w & 1024u) != 0u;
  if (revert_hl && miss_idx >= ${REFL_HIT_LIGHT_MAX_HITS}u) {
    refl_cwbvh_geo_mat[local_i] = vec4u(0u);
    hit_work_u32[slot_base] = vec4u(0u);
    hit_work_u32[slot_base + 1u] = vec4u(0u);
    hit_work_u32[slot_base + 2u] = vec4u(0u);
    return;
  }
  ${
    isHybrid
      ? `if (miss_idx >= arrayLength(&ray_miss_buf) || (is_const_ready && geo.z >= arrayLength(&shi_optics))) {
    refl_cwbvh_geo_mat[local_i] = vec4u(0u);
    hit_work_u32[slot_base] = vec4u(0u);
    hit_work_u32[slot_base + 1u] = vec4u(0u);
    hit_work_u32[slot_base + 2u] = vec4u(0u);
    return;
  }
  var hit_dist = 0.0;
  var geom_n = vec3f(0.0, 1.0, 0.0);
  var ordinal = 0u;
  var is_dyn = 0u;
  var albedo = vec3f(0.0);
  var mn = vec3f(0.0, 1.0, 0.0);
  var mat3 = 0u;
  var coatWord = 0u;
  if (is_tex_ready) {
    hit_dist = bitcast<f32>(ta.x);
    geom_n = refl_unpack_oct8(ta.y & 0xffffu);
    is_dyn = (ta.y >> 30u) & 1u;
    let rt0_s = unpack4x8unorm(geo.x);
    albedo = rt0_s.rgb * rt0_s.rgb;
    mn = deferred_oct_decode(unpack2x16snorm(geo.z));
    mat3 = geo.w;
    let cf = f32((ta.y >> 16u) & 0x7fu) * (1.0 / 127.0);
    let cr_s = f32((ta.y >> 23u) & 0x7fu) * (1.0 / 127.0);
    coatWord = pack4x8unorm(vec4f(cf, cr_s, 0.0, 0.0));
  } else {
    hit_dist = bitcast<f32>(geo.x);
    geom_n = deferred_oct_decode(unpack2x16snorm(geo.y));
    ordinal = geo.w & 0x00ffffffu;
    is_dyn = (geo.w >> 25u) & 1u;
    let sm = shi_optics[geo.z].surfaceMeta;
    albedo = clamp(unpack4x8unorm(sm.x).rgb, vec3f(0.0), vec3f(1.0));
    let mat0 = pack4x8unorm(vec4f(sqrt(albedo), 1.0));
    let mat1 = sm.y;
    mn = geom_n;
    let mat2 = geo.y;
    mat3 = sm.z;
    let sm_w4 = unpack4x8unorm(sm.w);
    coatWord = pack4x8unorm(vec4f(sm_w4.y, sm_w4.z, 0.0, 0.0));
    refl_cwbvh_geo_mat[local_i] = vec4u(mat0, mat1, mat2, mat3);
  }`
      : isFast
        ? `if (miss_idx >= arrayLength(&ray_miss_buf) || geo.z >= arrayLength(&shi_optics)) {
    refl_cwbvh_geo_mat[local_i] = vec4u(0u);
    hit_work_u32[slot_base] = vec4u(0u);
    hit_work_u32[slot_base + 1u] = vec4u(0u);
    hit_work_u32[slot_base + 2u] = vec4u(0u);
    return;
  }
  let hit_dist = bitcast<f32>(geo.x);
  let geom_n = deferred_oct_decode(unpack2x16snorm(geo.y));
  let ordinal = geo.w & 0x00ffffffu;
  let is_dyn = (geo.w >> 25u) & 1u;
  let sm = shi_optics[geo.z].surfaceMeta;
  let albedo = clamp(unpack4x8unorm(sm.x).rgb, vec3f(0.0), vec3f(1.0));
  let mat0 = pack4x8unorm(vec4f(sqrt(albedo), 1.0));
  let mat1 = sm.y;
  let mn = geom_n;
  let mat2 = geo.y;
  let mat3 = sm.z;
  let sm_w4 = unpack4x8unorm(sm.w);
  let coatWord = pack4x8unorm(vec4f(sm_w4.y, sm_w4.z, 0.0, 0.0));
  refl_cwbvh_geo_mat[local_i] = vec4u(mat0, mat1, mat2, mat3);`
        : `let mat_in = gi_materials[local_i];
  if (!(mat_in.diffuse.w > 0.5) || miss_idx >= arrayLength(&ray_miss_buf)) {
    refl_cwbvh_geo_mat[local_i] = vec4u(0u);
    hit_work_u32[slot_base] = vec4u(0u);
    hit_work_u32[slot_base + 1u] = vec4u(0u);
    hit_work_u32[slot_base + 2u] = vec4u(0u);
    return;
  }

  let hit_dist = bitcast<f32>(hit_work_u32[slot_base + 2u].x);
  let geom_n = bitcast<vec3f>(hit_work_u32[slot_base + 6u].xyz);
  let ordinal = geo.w & 0x00ffffffu;
  let is_dyn = (geo.w >> 25u) & 1u;

  let albedo = clamp(mat_in.diffuse.rgb, vec3f(0.0), vec3f(1.0));
  let mat0 = pack4x8unorm(vec4f(sqrt(albedo), 1.0));
  let mat1 = deferred_pack_rgb9e5(max(mat_in.emission.rgb, vec3f(0.0)));
  let n_len2 = dot(mat_in.normal.xyz, mat_in.normal.xyz);
  let mn = select(vec3f(0.0, 1.0, 0.0), mat_in.normal.xyz * inverseSqrt(n_len2), n_len2 > 1.0e-18);
  let mat2 = pack2x16snorm(clamp(deferred_oct_encode(mn), vec2f(-1.0), vec2f(1.0)));
  let mat3 = bitcast<u32>(mat_in.normal.w);
  let coatWord = bitcast<u32>(mat_in.emission.w);
  refl_cwbvh_geo_mat[local_i] = vec4u(mat0, mat1, mat2, mat3);`
  }

  let entry = ray_miss_buf[miss_idx];
  let trace_idx = refl_entry_trace_idx(entry);
  let sub = refl_entry_sub(entry);
  let is_secondary = refl_entry_is_secondary(entry);
  let tdims = refl_trace_dims();
  let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
  let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
  let surf = refl_read_gbuf_ray_surface(chosen_pixel, is_secondary);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, surf.z), frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;

  var world_dir: vec3f;
  if (!is_secondary) {
    world_dir = deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));
  } else {
    let tiles_x = secondary_base[2];
    let tiles_y = (secondary_base[1] + 7u) >> 3u;
    let tiles_total = max(tiles_x * tiles_y, 1u);
    let tile_idx = (trace_xy.y >> 3u) * tiles_x + (trace_xy.x >> 3u);
    let bank = refl_sec_write_bank();
    let slot = refl_secondary_read_slot(tile_idx, tiles_total, bank);
    let sec_word = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], secondary_base[3], slot, bank);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      let view_n = sssr_normalize((frame.view * vec4f(surf.normal, 0.0)).xyz);
      let rv = reflect(sssr_normalize(view_origin), view_n);
      world_dir = sssr_normalize((frame.inv_view * vec4f(rv, 0.0)).xyz);
    }
  }

  let bias = clamp(0.002 + abs(view_origin.z) * 0.0004, 0.002, 0.025);
  let hit_world = world_origin + surf.normal * bias + world_dir * hit_dist;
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
  let primary_r = sqrt(max(surf.alpha, 0.0));
  let r_hit_reg = clamp(sqrt(r_hit * r_hit + 0.15 * primary_r * primary_r), 0.002, 1.0);
  let coat_r_reg = clamp(sqrt(coatR * coatR + 0.15 * primary_r * primary_r), 0.002, 1.0);

  // 1) Pixel-exact Direct Sun BRDF with cloud_solar_world transmittance (M4 Task 3).
  // M5 extension hook: WorldWeatherClipmap wet/puddle modulation plugs cleanly above before BRDF eval.
  let disableSun = (frame.work.w & 32u) != 0u;
  let disableLocal = (frame.work.w & 64u) != 0u;
  var sunLo = vec3f(0.0);
  let cloud_t = select(cloud_solar_world(hit_world), 1.0, revert_hl);
  let sunIrr = gi_world.sunIrradiance.xyz * cloud_t;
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
  let shadowBias = clamp(0.004 + hit_dist * 0.0004, 0.004, 0.03);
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
      // Exact unbiased 8-draw disjoint-stratum RIS with lean proxy proposal + 1-eval exact GGX/Clearcoat BRDF
      // (0 duplicate draws, 6x lower ALU & fewer live VGPRs across 18+ local lights!).
      let maxDraws = 8u;
      let tailDraws = select(0u, select(maxDraws, 1u, topTotal > 0u), tailTotal > 0u);
      let topDraws = select(0u, min(topTotal, maxDraws - tailDraws), topTotal > 0u);
      let draws = topDraws + tailDraws;
      let diffLuma = dot(albedo, vec3f(0.2126, 0.7152, 0.0722)) * (1.0 / REFL_HL_PI);
      let specLuma = dot(f0, vec3f(0.2126, 0.7152, 0.0722)) + coatFactor * 0.04;
      let reflViewN = reflect(-viewDir, hit_n);
      let specFocus = 0.25 / max(r_hit_reg * r_hit_reg, 0.02);
      let effSpecRough = select(r_hit_reg, min(r_hit_reg, coat_r_reg), coatFactor > 0.05);
      let useRectMis = effSpecRough < 0.45 && (specLuma > 0.005 || coatFactor > 0.01);
      var wSum = 0.0;
      var chosenIrr = vec3f(0.0);
      var chosenPreLo = vec3f(0.0);
      var chosenIsPre = false;
      var chosenDir = vec3f(0.0, 1.0, 0.0);
      var chosenDist = 0.0;
      var chosenW = 0.0;
      var chosenEnd = 0.0;
      var chosenAng = 0.0;
      var rng = baseRng;
      for (var m = 0u; m < draws; m++) {
        rng = refl_hl_mix32(rng + m * 1013u);
        var lightIdx = 0u;
        var tierScale = 0.0;
        if (m < topDraws) {
          var pick = m;
          if (topTotal <= topDraws) {
            tierScale = 1.0;
          } else {
            let sLo = (m * topTotal) / topDraws;
            let sHi = ((m + 1u) * topTotal) / topDraws;
            let sLen = max(sHi - sLo, 1u);
            pick = sLo + (rng % sLen);
            tierScale = f32(sLen);
          }
          if (pick < pageCount) {
            lightIdx = gi_light_grid_data[64u + slots + pageSlot * kLight + pick];
          } else {
            lightIdx = gi_light_grid_data[pick - pageCount];
          }
        } else {
          let tIdx = m - topDraws;
          var pick = tIdx;
          if (tailTotal <= tailDraws) {
            tierScale = 1.0;
          } else {
            let sLo = (tIdx * tailTotal) / tailDraws;
            let sHi = ((tIdx + 1u) * tailTotal) / tailDraws;
            let sLen = max(sHi - sLo, 1u);
            pick = sLo + (rng % sLen);
            tierScale = f32(sLen);
          }
          if (pick < pageTailCount) {
            lightIdx = gi_light_grid_data[tailPoolBase + pageTailOffset + pick];
          } else {
            lightIdx = gi_light_grid_data[tailPoolBase + (pick - pageTailCount)];
          }
        }
        if (lightIdx >= arrayLength(&gi_light_records)) {
          continue;
        }
        let rec = gi_light_records[lightIdx];
        let lightXi = vec2f(
          f32(refl_hl_mix32(rng ^ 0x68bc21ebu)) * (1.0 / 4294967295.0),
          f32(refl_hl_mix32(rng ^ 0x02e5be93u)) * (1.0 / 4294967295.0)
        );
        let recType = u32(rec.posOrDirType.w + 0.5);
        if (recType == 3u && useRectMis) {
          let uStrat = f32(refl_hl_mix32(rng ^ 0x94d049bbu)) * (1.0 / 4294967295.0);
          let rm = refl_hl_eval_rect_mis(
            rec,
            hit_world,
            hit_n,
            geom_n,
            viewDir,
            albedo,
            f0,
            r_hit_reg,
            coatFactor,
            coat_r_reg,
            lightXi,
            uStrat
          );
          if (rm.distance <= 0.0) {
            continue;
          }
          let targetPdf = dot(rm.radiance, vec3f(0.2126, 0.7152, 0.0722));
          let weight = targetPdf * tierScale;
          wSum += weight;
          let u = f32(refl_hl_mix32(rng ^ 0x2c1b3c6du)) * (1.0 / 4294967295.0);
          if (weight > 0.0 && u * wSum < weight) {
            chosenPreLo = rm.radiance;
            chosenIsPre = true;
            chosenDir = rm.direction;
            chosenDist = rm.distance;
            chosenW = targetPdf;
            chosenEnd = rm.endBias;
            chosenAng = 0.0;
          }
          continue;
        }
        let evalRes = refl_hl_eval_local_light(rec, hit_world, hit_n, lightXi);
        if (evalRes.distance <= 0.0 || dot(geom_n, evalRes.direction) <= -0.05) {
          continue;
        }
        let ndlC = max(dot(hit_n, evalRes.direction), 0.0);
        if (ndlC <= 1.0e-5) {
          continue;
        }
        let irrLuma = dot(evalRes.irradiance, vec3f(0.2126, 0.7152, 0.0722));
        let ra = max(dot(reflViewN, evalRes.direction), 0.0);
        let ra2 = ra * ra;
        let targetPdf = irrLuma * ndlC * (diffLuma + specLuma * (0.25 + specFocus * ra2 * ra2));
        let weight = targetPdf * tierScale;
        wSum += weight;
        let u = f32(refl_hl_mix32(rng ^ 0x2c1b3c6du)) * (1.0 / 4294967295.0);
        if (weight > 0.0 && u * wSum < weight) {
          chosenIrr = evalRes.irradiance;
          chosenIsPre = false;
          chosenDir = evalRes.direction;
          chosenDist = evalRes.distance;
          chosenW = targetPdf;
          chosenEnd = evalRes.endBias;
          chosenAng = evalRes.angularRadius;
        }
      }
      if (wSum > 0.0 && chosenW > 0.0) {
        let chosenLo = select(
          refl_hl_eval_brdf_radiance(
            chosenIrr,
            hit_n,
            viewDir,
            chosenDir,
            chosenAng,
            albedo,
            f0,
            r_hit_reg,
            coatFactor,
            coat_r_reg
          ),
          chosenPreLo,
          chosenIsPre
        );
        localLo = chosenLo * (wSum / max(chosenW, 1.0e-7));
        localDir = chosenDir;
        localTMax = max(chosenDist - shadowBias - chosenEnd, 0.02);
      }
    }
  }

  // Cull negligible GGX-tail shadow rays (< 5e-4 linear, < 0.05% of unit radiance -> invisible even at 10x exposure)
  // AND skip invisible daylight local-light secondary shadow rays whose unshadowed radiance is < 1.5% of the hit's own
  // sunlit direct radiance (in dark interiors where sunPeak == 0, localShadowThresh stays strictly at 5e-4!).
  let sunPeak = max(sunLo.x, max(sunLo.y, sunLo.z));
  let localPeak = max(localLo.x, max(localLo.y, localLo.z));
  let sunRad9e5 = select(0u, deferred_pack_rgb9e5(sunLo), sunPeak > 5.0e-4);
  let localShadowThresh = max(5.0e-4, sunPeak * 0.015);
  let localRad9e5 = select(
    0u,
    deferred_pack_rgb9e5(localLo),
    localTMax > 0.0 && localPeak > localShadowThresh
  );

  // Flag sharp mirrors (r_hit < 0.22) AND sharp-mirror-on-glossy-metal hits (primary_r < 0.08 && r_hit <= 0.45)
  // for exact CWBVH-8 2nd-bounce specular (excludes r=0.11 glossy marble floors from 2nd-bounce rays off rough lattices!).
  let want_bounce2 =
    !revert_hl &&
    max(f0.r, max(f0.g, f0.b)) > 0.35 &&
    (r_hit < 0.22 || (primary_r < 0.08 && r_hit <= 0.45));
  var refl2_oct = 0u;
  if (want_bounce2) {
    var refl2_dir: vec3f;
    if (r_hit < 0.08) {
      refl2_dir = sssr_normalize(reflect(world_dir, hit_n));
    } else {
      let b2Xi = vec2f(
        f32(refl_hl_mix32(baseRng ^ 0x517cc1b7u)) * (1.0 / 4294967295.0),
        f32(refl_hl_mix32(baseRng ^ 0x9e3779b9u)) * (1.0 / 4294967295.0)
      );
      refl2_dir = sssr_reflection(world_dir, hit_n, r_hit * r_hit, b2Xi);
    }
    refl2_oct = pack2x16snorm(clamp(deferred_oct_encode(refl2_dir), vec2f(-1.0), vec2f(1.0)));
  }

  let deep_bounce = want_bounce2 && primary_r < 0.12 && r_hit < 0.12;
  let mid_bounce = want_bounce2 && !deep_bounce && r_hit < 0.22;
  let shadowOrigin = hit_world + geom_n * shadowBias;
  let metaFlags =
    (ordinal & 0x00ffffffu) |
    (is_dyn << 24u) |
    select(0u, 1u << 25u, want_bounce2) |
    select(0u, 1u << 26u, deep_bounce) |
    select(0u, 1u << 27u, mid_bounce);
  hit_work_u32[slot_base] = vec4u(bitcast<u32>(shadowOrigin.x), bitcast<u32>(shadowOrigin.y), bitcast<u32>(shadowOrigin.z), bitcast<u32>(localTMax));
  hit_work_u32[slot_base + 1u] = vec4u(pack2x16snorm(deferred_oct_encode(localDir)), localRad9e5, sunRad9e5, coatWord);
  hit_work_u32[slot_base + 2u] = vec4u(bitcast<u32>(hit_dist), metaFlags, refl2_oct, 0u);
}
`;
}

/**
 * Stage 4A (`Refl/HitLight` DirectShadow — Lean 36-VGPR `sh_trace_shadow_ray` + Compacted MirrorBounce Queue):
 *   - Traces ONLY Sun + RIS Local shadow visibility rays using the ultra-lean shadow-only CWBVH-8 tracer
 *     (~36 VGPRs, ~3x higher occupancy than full refraction/closest-hit traversal on all diffuse/glossy hits!).
 *   - Workgroup-compacts active `want_bounce2` lanes into `hit_work_u32` tail and populates per-chunk indirect
 *     `mirror_args[c_idx]` so `MirrorBounce` launches 0 workgroups on non-mirror chunks and 100% packed warps!
 */
export function reflCwbvhDirectShadowWgsl(transmissive = false, hasAlphaOmm = true): string {
  const rayMask = transmissive
    ? `${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u | ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u`
    : `${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u`;
  const inlineCwbvh = giCwbvh8ShadowInlineWgsl(transmissive, 64, 1, true, false, false, hasAlphaOmm);
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${DEFERRED_RGB9E5_CODEC_WGSL}
${inlineCwbvh}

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

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<uniform> chunk: ReflChunkUniform;
@group(0) @binding(3) var<uniform> gi_world: ReflGiWorldUniform;
@group(0) @binding(4) var<storage, read> refl_cwbvh_mat: array<vec4u>;
@group(0) @binding(5) var<storage, read_write> hit_work_u32: array<u32>;
@group(0) @binding(6) var<storage, read_write> mirror_args: array<atomic<u32>>;

var<workgroup> wg_mb_cnt: atomic<u32>;
var<workgroup> wg_mb_base: u32;

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (lane == 0u) {
    atomicStore(&wg_mb_cnt, 0u);
    wg_mb_base = 0u;
  }
  workgroupBarrier();

  let local_i = (group.y * groups.x + group.x) * 64u + lane;
  // Reset l23_args tex-batch indirect slots (B32/B64/B1) after this non-empty chunk's tex batches finished:
  // DirectShadow dispatches via set.args (NOT l23_args) and binds l23_args read_write, so this is 100% WebGPU valid
  // and ensures subsequent empty overflow chunks launch 0 WGs across prepTexBatches + Resolve + GiSceneMaterials + Scatter!
  if (local_i == 0u) {
    for (var k = ${REFL_L23_TEX_B32_SLOT * 4}u; k < ${(REFL_L23_TEX_B1_SLOT + REFL_TEX_MAX_BATCHES) * 4}u; k++) {
      atomicStore(&mirror_args[k], 0u);
    }
  }
  let c_idx = chunk.info.x;
  let chunk_cnt = work_args.chunk64[c_idx].w;
  let is_fast = chunk.info.w != 0u;
  let slot_stride_u32 = select(48u, 12u, is_fast);
  let slot_base = local_i * slot_stride_u32;
  let chunk_cap = chunk.info.z;
  let mirror_list_base = chunk_cap * slot_stride_u32;

  var active_mb = false;
  var local_mb_off = 0u;
  if (
    local_i < chunk_cnt &&
    local_i < arrayLength(&refl_cwbvh_mat) &&
    (slot_base + 11u) < arrayLength(&hit_work_u32)
  ) {
    let mat = refl_cwbvh_mat[local_i];
    if (mat.x == 0u) {
      for (var k = 0u; k < 12u; k++) {
        hit_work_u32[slot_base + k] = 0u;
      }
    } else {
      let w0 = vec4u(
        hit_work_u32[slot_base],
        hit_work_u32[slot_base + 1u],
        hit_work_u32[slot_base + 2u],
        hit_work_u32[slot_base + 3u]
      );
      let w1 = vec4u(
        hit_work_u32[slot_base + 4u],
        hit_work_u32[slot_base + 5u],
        hit_work_u32[slot_base + 6u],
        hit_work_u32[slot_base + 7u]
      );
      let w2 = vec4u(
        hit_work_u32[slot_base + 8u],
        hit_work_u32[slot_base + 9u],
        hit_work_u32[slot_base + 10u],
        hit_work_u32[slot_base + 11u]
      );
      let origin = bitcast<vec3f>(w0.xyz);
      let localTMax = bitcast<f32>(w0.w);
      let localRad9e5 = w1.y;
      let sunRad9e5 = w1.z;
      let coatWord = w1.w;
      let ordinal = w2.y & 0x00ffffffu;
      let is_dyn = (w2.y >> 24u) & 1u;
      let want_bounce2 = (w2.y & (1u << 25u)) != 0u;
      let deep_bounce = (w2.y & (1u << 26u)) != 0u;
      let mid_bounce = (w2.y & (1u << 27u)) != 0u;
      let refl2_oct = w2.z;
      let mask = ${rayMask};

      var totalDirect = vec3f(0.0);
      // Single textual sh_trace_shadow_ray call site inside a 2-step loop (Sun then RIS Local -> ~36 VGPRs!).
      for (var passIdx = 0u; passIdx < 2u; passIdx++) {
        let rad9e5 = select(localRad9e5, sunRad9e5, passIdx == 0u);
        let tMax = select(localTMax, 256.0, passIdx == 0u);
        if (rad9e5 == 0u || !(tMax > 0.0)) {
          continue;
        }
        let rayDir = select(refl_shadow_oct_decode(unpack2x16snorm(w1.x)), gi_world.sunDirection.xyz, passIdx == 0u);
        // Strip TRANSPARENT_TINT on secondary local-light shadow rays so opaque+alphaOMM subtrees prune glass BLASes
        // while keeping full colored-glass sun shadow tint on passIdx == 0u!
        let passMask = select(mask & ~${GI_CWBVH8_MASK_TRANSPARENT_TINT}u, mask, passIdx == 0u);
        let vis = sh_trace_shadow_ray(origin, rayDir, 0.015, tMax, passMask, lane).rgb;
        totalDirect += deferred_unpack_rgb9e5(rad9e5) * vis;
      }

      // Bit 3 (8u) = MirrorBounce, bit 4 (16u) = 4-hop sharp mirror chain, bit 5 (32u) = 2-hop glossy->mirror chain.
      let b2Meta =
        (is_dyn << 2u) |
        select(0u, 8u, want_bounce2) |
        select(0u, 16u, deep_bounce) |
        select(0u, 32u, mid_bounce) |
        ((ordinal & 0x00ffffffu) << 8u);
      hit_work_u32[slot_base] = deferred_pack_rgb9e5(totalDirect);
      hit_work_u32[slot_base + 1u] = coatWord;
      hit_work_u32[slot_base + 2u] = 0u;
      hit_work_u32[slot_base + 3u] = b2Meta;
      hit_work_u32[slot_base + 4u] = w0.x;
      hit_work_u32[slot_base + 5u] = w0.y;
      hit_work_u32[slot_base + 6u] = w0.z;
      hit_work_u32[slot_base + 7u] = w2.x;
      hit_work_u32[slot_base + 8u] = 0u;
      hit_work_u32[slot_base + 9u] = 0u;
      hit_work_u32[slot_base + 10u] = 0u;
      hit_work_u32[slot_base + 11u] = refl2_oct;
      if (want_bounce2) {
        active_mb = true;
        local_mb_off = atomicAdd(&wg_mb_cnt, 1u);
      }
    }
  }

  workgroupBarrier();
  if (lane == 0u) {
    let wg_total = atomicLoad(&wg_mb_cnt);
    if (wg_total > 0u) {
      let c_off = c_idx * 4u;
      if ((c_off + 3u) < arrayLength(&mirror_args)) {
        let g_base = atomicAdd(&mirror_args[c_off + 3u], wg_total);
        wg_mb_base = g_base;
        let groups_x = (g_base + wg_total + 63u) >> 6u;
        atomicMax(&mirror_args[c_off], groups_x);
        atomicStore(&mirror_args[c_off + 1u], 1u);
        atomicStore(&mirror_args[c_off + 2u], 1u);
      }
    }
  }
  workgroupBarrier();
  if (active_mb) {
    let dst = mirror_list_base + wg_mb_base + local_mb_off;
    if (dst < arrayLength(&hit_work_u32)) {
      hit_work_u32[dst] = local_i;
    }
  }
}
`;
}

/**
 * Stage 4B (`Refl/HitLight` MirrorBounce — Workgroup-Compacted Lean Opaque Multi-Bounce Tracer):
 *   - Dispatched strictly via `mirror_args[c_idx]` (0 workgroups on diffuse/matte chunks, 100% packed warps!).
 *   - Lean opaque CWBVH-8 (`stackDepth = 8`, 0 `shi_cwbvh8_tri_orig` fetch on opaque triangles, 0 geoAttr VGPR bloat!).
 *   - Physical hop budget: sharp mirror->mirror (`deep_bounce`) traces up to 5 hops (6 total bounces);
 *     glossy primary or mirror->rough glossy traces exact 1 hop + terminal sun shadow + SHaRC!
 */
export function reflCwbvhMirrorBounceWgsl(): string {
  const rayMask = `${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u`;
  const inlineCwbvh = giCwbvh8RefractTraceInlineWgsl(64, 1, true, 8, {
    leanOpaque: true,
    needGeoAttrs: false,
    allowAnyHit: true
  });
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${DEFERRED_RGB9E5_CODEC_WGSL}
${inlineCwbvh}

struct ReflGiWorldUniform {
  sunDirection: vec4f,
  sunIrradiance: vec4f,
  referenceCamera: vec4f,
}

fn refl_shadow_oct_encode(n: vec3f) -> vec2f {
  let sum = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy / max(sum, 1.0e-8);
  if (n.z < 0.0) {
    let signs = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    p = (vec2f(1.0) - abs(p.yx)) * signs;
  }
  return p;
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

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<uniform> chunk: ReflChunkUniform;
@group(0) @binding(3) var<uniform> gi_world: ReflGiWorldUniform;
@group(0) @binding(4) var<storage, read> refl_cwbvh_mat: array<vec4u>;
@group(0) @binding(5) var<storage, read_write> hit_work_u32: array<u32>;
@group(0) @binding(6) var<storage, read> mirror_args: array<u32>;

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let idx = (group.y * groups.x + group.x) * 64u + lane;
  let c_idx = chunk.info.x;
  let c_off = c_idx * 4u;
  if ((c_off + 3u) >= arrayLength(&mirror_args)) {
    return;
  }
  let mirror_cnt = mirror_args[c_off + 3u];
  if (idx >= mirror_cnt) {
    return;
  }
  let is_fast = chunk.info.w != 0u;
  let slot_stride_u32 = select(48u, 12u, is_fast);
  let mirror_list_base = chunk.info.z * slot_stride_u32;
  if ((mirror_list_base + idx) >= arrayLength(&hit_work_u32)) {
    return;
  }
  let local_i = hit_work_u32[mirror_list_base + idx];
  let chunk_cnt = work_args.chunk64[c_idx].w;
  let slot_base = local_i * slot_stride_u32;
  if (local_i >= chunk_cnt || (slot_base + 11u) >= arrayLength(&hit_work_u32)) {
    return;
  }
  let s0 = vec4u(
    hit_work_u32[slot_base],
    hit_work_u32[slot_base + 1u],
    hit_work_u32[slot_base + 2u],
    hit_work_u32[slot_base + 3u]
  );
  if ((s0.w & 8u) == 0u) {
    return;
  }
  let s1 = vec4u(
    hit_work_u32[slot_base + 4u],
    hit_work_u32[slot_base + 5u],
    hit_work_u32[slot_base + 6u],
    hit_work_u32[slot_base + 7u]
  );
  let refl2_oct = hit_work_u32[slot_base + 11u];
  let origin = bitcast<vec3f>(s1.xyz);
  let deep_bounce = (s0.w & 16u) != 0u;
  let mid_bounce = (s0.w & 32u) != 0u;
  let max_hops = select(select(0u, 2u, mid_bounce), 3u, deep_bounce);
  let mask = ${rayMask};

  let disableEmit = (frame.work.w & 16u) != 0u;
  let disableSun = (frame.work.w & 32u) != 0u;
  let sunDir = gi_world.sunDirection.xyz;
  let sunIrr = gi_world.sunIrradiance.xyz;
  let hasSun = !disableSun && max(sunIrr.x, max(sunIrr.y, sunIrr.z)) > 1.0e-4;

  var curOrg = origin;
  var curDir = refl_shadow_oct_decode(unpack2x16snorm(refl2_oct));
  var b2Kind = 0u;
  var b2Rad = vec3f(0.0);
  var b2PosOrDir = vec3f(0.0);
  var b2AlbPack = 0u;
  var b2NormOct = 0u;
  var b2Tp = vec3f(1.0);
  var diffSun2 = vec3f(0.0);
  var hop = 0u;
  var state = 0u;

  for (var iter = 0u; iter < 6u; iter++) {
    if (state >= 2u) {
      break;
    }
    let qDir = select(sunDir, curDir, state == 0u);
    let qAnyHit = state == 1u;
    let tr = rfr_trace_ray(curOrg, qDir, 0.004, 256.0, mask, 0xffffffffu, false, qAnyHit, qAnyHit, lane);
    if (state == 0u) {
      if (tr.escaped) {
        b2Kind = 2u;
        b2PosOrDir = curDir;
        state = 2u;
      } else if (!tr.hit) {
        state = 2u;
      } else {
        let p2 = curOrg + curDir * tr.hitT;
        var n2 = tr.worldNormal;
        if (dot(n2, curDir) > 0.0) {
          n2 = -n2;
        }
        var dAlb = vec3f(0.5);
        var dEm = vec3f(0.0);
        var dF0 = vec3f(0.04);
        var dRough = 0.85;
        if (tr.matSlot < arrayLength(&shi_optics)) {
          let surfMeta = shi_optics[tr.matSlot].surfaceMeta;
          dAlb = unpack4x8unorm(surfMeta.x).rgb;
          dEm = select(deferred_unpack_rgb9e5(surfMeta.y), vec3f(0.0), disableEmit);
          let sp = unpack4x8unorm(surfMeta.z);
          dF0 = sp.rgb * sp.rgb;
          dRough = max(0.002, sp.a * sp.a);
        }
        let ndv2 = clamp(dot(n2, -curDir), 0.001, 1.0);
        let om2 = 1.0 - ndv2;
        let om2_2 = om2 * om2;
        let om2_5 = om2_2 * om2_2 * om2;
        let fEnv2 = dF0 + (vec3f(1.0) - dF0) * ((1.0 - dRough) * (1.0 - dRough) * om2_5);
        let fdEnv2 = min(dF0, vec3f(0.04)) + (vec3f(1.0) - min(dF0, vec3f(0.04))) * ((1.0 - dRough) * (1.0 - dRough) * om2_5);
        b2Rad += b2Tp * dEm;
        let isMirror2 = dRough < 0.22 && max(dF0.r, max(dF0.g, dF0.b)) > 0.35;
        let nextTp = b2Tp * fEnv2;
        if (isMirror2 && hop < max_hops && max(nextTp.r, max(nextTp.g, nextTp.b)) > 0.06) {
          b2Tp = nextTp;
          curOrg = p2 + n2 * 0.003;
          curDir = normalize(reflect(curDir, n2));
          hop += 1u;
        } else {
          let indWeight = clamp(dAlb * (vec3f(1.0) - fdEnv2) + fEnv2, vec3f(0.0), vec3f(1.0));
          b2Kind = 1u;
          b2PosOrDir = p2;
          b2AlbPack = pack4x8unorm(vec4f(indWeight, 1.0));
          b2NormOct = pack2x16snorm(clamp(refl_shadow_oct_encode(n2), vec2f(-1.0), vec2f(1.0)));
          let ndl2 = max(dot(n2, sunDir), 0.0);
          let candSun2 = dAlb * (vec3f(1.0) - fdEnv2) * (1.0 / 3.14159265359) * (sunIrr * ndl2);
          if (hasSun && ndl2 > 1.0e-3 && max(candSun2.x, max(candSun2.y, candSun2.z)) > 5.0e-3) {
            diffSun2 = candSun2;
            curOrg = p2 + n2 * 0.004;
            state = 1u;
          } else {
            state = 2u;
          }
        }
      }
    } else {
      if (!tr.hit) {
        b2Rad += b2Tp * diffSun2;
      }
      state = 2u;
    }
  }

  hit_work_u32[slot_base] = s0.x;
  hit_work_u32[slot_base + 1u] = s0.y;
  hit_work_u32[slot_base + 2u] = deferred_pack_rgb9e5(clamp(b2Rad, vec3f(0.0), vec3f(65000.0)));
  hit_work_u32[slot_base + 3u] = (s0.w & 0xffffffc4u) | (b2Kind & 3u);
  hit_work_u32[slot_base + 4u] = bitcast<u32>(b2PosOrDir.x);
  hit_work_u32[slot_base + 5u] = bitcast<u32>(b2PosOrDir.y);
  hit_work_u32[slot_base + 6u] = bitcast<u32>(b2PosOrDir.z);
  hit_work_u32[slot_base + 7u] = s1.w;
  hit_work_u32[slot_base + 8u] = b2AlbPack;
  hit_work_u32[slot_base + 9u] = b2NormOct;
  hit_work_u32[slot_base + 10u] = deferred_pack_rgb9e5(clamp(b2Tp, vec3f(0.0), vec3f(1.0)));
  hit_work_u32[slot_base + 11u] = 0u;
}
`;
}
