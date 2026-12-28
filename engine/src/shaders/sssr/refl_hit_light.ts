import {RESIDENT_CLUSTER_WGSL} from "../../gpu/ResidentClusterAbi.js";
import {VIEW_GEOMETRY_WGSL} from "../../gpu/ViewGeometryAbi.js";
import {GI_SECONDARY_MATERIAL_WGSL} from "../gi/gi_secondary_material.js";
import { GI_SOURCE_HEIGHT_CONTEXT_WGSL, GI_SOURCE_HEIGHT_PACKED_WRITE_WGSL } from "../gi/gi_source_height_context.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import {giInlineShadowAlphaAppendWgsl,giInlineShadowAlphaReadWgsl,giInlineShadowAlphaReplayWgsl} from "../gi/gi_inline_shadow_alpha.js";
import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import {
  GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES,
  GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES
} from "../../gpu/GeometryQueryDirectory.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../../gpu/GeometryQueryInstanceAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import {
  REFL_MIRROR_ARGS_SLOT,
  REFL_SECONDARY_POOL_WGSL,
  SSSR_INDIRECT_LAYOUT_WGSL,
  SSSR_RECEIVER_LOBES_WGSL
} from "../../render/reflections/SssrAbi.js";
import { SSSR_SURFACE_LOBES_WGSL } from "./sssr_surface_lobes.js";
import { cloudBindingsWgsl } from "../clouds.js";
import { DEFERRED_OCT_CODEC_WGSL, DEFERRED_RGB9E5_CODEC_WGSL } from "../deferred_surface_read.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../geometry_source_decode_v5.js";
import { WORLD_WPO_V5_ATTR_WGSL, worldWpoVertexWgsl } from "../gi/gi_world_wpo.js";
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,
  GI_CWBVH8_MASK_TRANSPARENT_TINT,
  giCwbvh8RefractTraceInlineWgsl,
  giCwbvh8RefractTraceCore8InlineWgsl,
  giCwbvh8ShadowInlineWgsl
} from "../gi/gi_cwbvh8.js";
import { GI_HIT_FOOTPRINT_WGSL } from "../gi/gi_hit_material.js";
import { GI_SCENE_MATERIAL_WGSL, GI_SCENE_MATERIAL_WORKGROUP } from "../gi/gi_scene_material.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { AUTHORED_INDEPENDENT_CLOSURE_WGSL,LIGHTING_BRDF_TYPES_WGSL,LIGHTING_BRDF_MATH_WGSL } from "../lighting_brdf.js";
import { AUTHORED_SPECULAR_NORMAL_WGSL } from "../authored_height_bump.js";
import { AUTHORED_INDEPENDENT_DIRECTIONAL_ENERGY_WGSL } from "../authored_independent_directional_energy.js";
import { residentGeometryBanks } from "../resident_geometry.js";
import { REFL_OCT8_CODEC_WGSL, SSSR_FRAME_WGSL, SSSR_MATH_WGSL, SSSR_VNDF_WGSL, REFL_INDEPENDENT_SAMPLE_WGSL } from "./sssr_common.js";

/**
 * Shared chunk uniform & ray-entry decoding helpers for M4 zero-overflow multi-chunk HitLight:
 *   - `ray_entry`: full trace index in x; sub, bin64 and secondary flag in y.
 *   - `hit_work_u32`: aliases `GiSceneHit` (192 B = 12 x vec4u per hit inside active 12,288-hit chunk, 2.25 MiB L2-resident).
 */
export const REFL_CHUNK_AND_QUEUE_WGSL = /* wgsl */ `
struct ReflChunkUniform {
  info: vec4u, // x = chunk_idx, y = chunk_base, z = chunk_size, w = flags
}

const REFL_ENTRY_SECONDARY_BIT: u32 = 0x100u;

fn refl_entry_trace_idx(entry: vec2u) -> u32 { return entry.x; }
fn refl_entry_sub(entry: vec2u) -> u32 { return entry.y & 3u; }
fn refl_entry_bin64(entry: vec2u) -> u32 { return (entry.y >> 2u) & 0x3fu; }
fn refl_entry_is_secondary(entry: vec2u) -> bool { return (entry.y & REFL_ENTRY_SECONDARY_BIT) != 0u; }
// High 23 bits are an optional current raster endpoint candidate pixel. The
// low nine bits remain the original queue ABI. No candidate can certify a hit.
fn refl_entry_screen_hint(entry:vec2u)->u32{let h=entry.y>>9u;return select(0xffffffffu,h-1u,h!=0u);}
fn refl_entry_with_screen_hint(entry:vec2u,pixel:u32)->vec2u{
 if pixel>=0x7fffffu{return entry;}
 return vec2u(entry.x,(entry.y&0x1ffu)|((pixel+1u)<<9u));
}
fn refl_pack_ray_entry(trace_idx: u32, sub: u32, bin64: u32, is_secondary: bool) -> vec2u {
  return vec2u(trace_idx, (sub & 3u) | ((bin64 & 63u) << 2u) | select(0u, REFL_ENTRY_SECONDARY_BIT, is_secondary));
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
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
struct ReflGbufRaySurface {
  normal: vec3f,
  geometric:vec3f,
  alpha: f32,
  z: f32,
}

fn refl_read_gbuf_ray_surface(pixel: vec2u, is_secondary: bool) -> ReflGbufRaySurface {
  var out: ReflGbufRaySurface;
  let px = vec2i(min(pixel, frame.dimensions.xy - vec2u(1u)));
  out.z = textureLoad(final_depth, px, 0);
  let rt2 = textureLoad(gbuf_rt2, px, 0).xy;
  let base_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let base_r = deferred_decode_base_roughness(textureLoad(gbuf_rt1, px, 0).a);
  let lobes=refl_receiver_lobes(pixel,rt2.y,base_n,base_r*base_r,frame.physical.y>0.5,frame.settings.x);
  out.normal=refl_receiver_normal(lobes,is_secondary);
  out.alpha=refl_receiver_alpha(lobes,is_secondary);
  out.geometric=deferred_unpack_oct8((rt2.y>>8u)&0xffffu);
  return out;
}
`;

/** Adapter for shared compact secondary transport. Reconstruct the exact
 * current CWBVH request, not a new camera/center direction. Actual logical
 * ray lane and padded invalid lane semantics match the native material hit. */
export const REFL_SCREEN_CANDIDATE_BYTES=16;
export function reflExactTransportSeedWgsl(certifiedSpawn=false,screenCandidate=false,compactMaterials=false):string{
 if(screenCandidate&&!certifiedSpawn)throw new Error("Screen candidate requires certified current source winner");
 return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
@group(0) @binding(0) var<uniform> frame:SssrFrame;
@group(0) @binding(1) var<uniform> work_args:SssrIndirectWork;
@group(0) @binding(2) var<uniform> chunk:ReflChunkUniform;
@group(0) @binding(3) var<storage,read> raw_and_aux:array<vec2u>;
@group(0) @binding(4) var<storage,read> ray_miss_buf:array<vec2u>;
@group(0) @binding(5) var<storage,read> secondary_base:array<u32>;
@group(0) @binding(6) var gbuf_rt1:texture_2d<f32>;
@group(0) @binding(7) var gbuf_rt2:texture_2d<u32>;
@group(0) @binding(8) var final_depth:texture_depth_2d;
@group(0) @binding(9) var reflection_lobes:texture_2d<u32>;
@group(0) @binding(10) var<storage,read_write> secondary_rays:array<GiSceneRay>;
@group(0) @binding(11) var<storage,read_write> primary_origins:array<vec4f>;
@group(0) @binding(12) var<storage,read_write> primary_legacy:array<GiSceneMaterial>;
${REFL_GBUF_READ_SURFACE_WGSL}
${certifiedSpawn?`
${RESIDENT_CLUSTER_WGSL}
${VIEW_GEOMETRY_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
@group(0) @binding(13) var winner_key:texture_2d<u32>;
@group(0) @binding(14) var<storage,read> descriptors:array<u32>;
@group(0) @binding(15) var<storage,read> ordinals:array<u32>;
@group(0) @binding(16) var<storage,read> source_instances:array<EEngineInstanceRecord>;
@group(0) @binding(17) var<storage,read> spawn_rows:array<vec4u>;
@group(0) @binding(18) var<storage,read> medium_bounds:array<vec4f>;
${screenCandidate?"@group(0) @binding(19) var<storage,read_write> screen_candidates:array<vec4u>;":""}
fn spawn_key_less(a:vec3u,b:vec3u)->bool{return a.x<b.x||(a.x==b.x&&(a.y<b.y||(a.y==b.y&&a.z<b.z)));}
fn opaque_spawn_outside_solid_bounds(
  world_origin: vec3f,
  offset_origin: vec3f,
  direction: vec3f,
  t_near: f32,
  lease: u32
) -> bool {
  if (arrayLength(&medium_bounds) < 1u) {
    return false;
  }
  if (!all(abs(world_origin) <= vec3f(1.0e18)) || !all(abs(offset_origin) <= vec3f(1.0e18))) {
    return false;
  }
  let header = bitcast<vec4u>(medium_bounds[0]);
  if (header.y != 1u || header.z != lease || header.x > (arrayLength(&medium_bounds) - 1u) / 2u) {
    return false;
  }
  let near_end = offset_origin + direction * t_near;
  let raw_min = min(world_origin, min(offset_origin, near_end));
  let raw_max = max(world_origin, max(offset_origin, near_end));
  let scale = max(abs(raw_min), abs(raw_max));
  let pad = max(vec3f(0.0001), scale * vec3f(0.00000095367431640625));
  let seg_min = raw_min - pad;
  let seg_max = raw_max + pad;
  for (var j = 0u; j < header.x; j++) {
    let box_min = medium_bounds[1u + 2u * j].xyz;
    let box_max = medium_bounds[2u + 2u * j].xyz;
    if (
      !all(box_min <= box_max) ||
      !all(abs(box_min) < vec3f(1.0e18)) ||
      !all(abs(box_max) < vec3f(1.0e18))
    ) {
      return false;
    }
    if (all(seg_max >= box_min) && all(seg_min <= box_max)) {
      return false;
    }
  }
  return true;
}
const REFL_SPAWN_UNQUALIFIED: u32 = 0u;
const REFL_SPAWN_EXACT_LEAF: u32 = 1u;
const REFL_SPAWN_COARSE_OPAQUE: u32 = 2u;
const GI_RAY_SPAWN_SELF_FLOOR_SENTINEL: u32 = 0x07ffffffu;

struct ReflSpawnClassification {
  kind: u32,
  ordinal: u32,
  alphaTested: bool,
  rules: vec4u,
}

fn classify_reflection_spawn(pixel: vec2u) -> ReflSpawnClassification {
  let key = view_geometry_key_decode(textureLoad(winner_key, vec2i(pixel), 0).xy);
  if (
    !key.valid ||
    key.instance_slot >= arrayLength(&source_instances) ||
    key.instance_slot >= arrayLength(&ordinals)
  ) {
    return ReflSpawnClassification(REFL_SPAWN_UNQUALIFIED, 0u, false, vec4u(0u));
  }
  let ordinal = ordinals[key.instance_slot];
  if (ordinal >= 0x0fffffffu) {
    return ReflSpawnClassification(REFL_SPAWN_UNQUALIFIED, 0u, false, vec4u(0u));
  }
  let instance = source_instances[key.instance_slot];
  let disqualifiedFlags = ${
    GPU_INSTANCE_FLAGS.Transparent |
    GPU_INSTANCE_FLAGS.GeometryPending |
    GPU_INSTANCE_FLAGS.WindAnimated |
    GPU_INSTANCE_FLAGS.ImpostorProxyFollower |
    GPU_INSTANCE_FLAGS.ForceImpostor
  }u;
  if (!eengine_instance_active(instance) || (instance.flags & disqualifiedFlags) != 0u) {
    return ReflSpawnClassification(REFL_SPAWN_UNQUALIFIED, 0u, false, vec4u(0u));
  }
  let alphaTested = (instance.flags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u;
  if (!eengine_instance_virtual_geometry(instance)) {
    return ReflSpawnClassification(REFL_SPAWN_COARSE_OPAQUE, ordinal, alphaTested, vec4u(0u));
  }
  if (arrayLength(&descriptors) < 4u || key.descriptor_slot >= descriptors[0]) {
    return ReflSpawnClassification(REFL_SPAWN_UNQUALIFIED, 0u, false, vec4u(0u));
  }
  let cullAt = descriptors[1] + key.descriptor_slot * HOT_CULL_CLUSTER_WORDS;
  let metaAt = descriptors[2] + key.descriptor_slot * COLD_CLUSTER_META_WORDS;
  if (
    cullAt + 7u >= arrayLength(&descriptors) ||
    metaAt + 3u >= arrayLength(&descriptors) ||
    key.descriptor_slot * HOT_RASTER_CLUSTER_WORDS + 7u >= arrayLength(&descriptors)
  ) {
    return ReflSpawnClassification(REFL_SPAWN_UNQUALIFIED, 0u, false, vec4u(0u));
  }
  let cluster = cold_cluster_meta_read(&descriptors, key.descriptor_slot);
  let product = eengine_instance_product_table_slot(instance);
  if (
    cluster.generation == 0u ||
    cold_cluster_product(cluster) != product ||
    key.primitive >= hot_raster_triangle_count(hot_raster_cluster_read(&descriptors, key.descriptor_slot))
  ) {
    return ReflSpawnClassification(REFL_SPAWN_UNQUALIFIED, 0u, false, vec4u(0u));
  }
  let wanted = vec3u(product, eengine_instance_geometry_generation(instance), cluster.cluster_id);
  var lo = 0u;
  var hi = arrayLength(&spawn_rows) / 2u;
  while (lo < hi) {
    let mid = lo + (hi - lo) / 2u;
    if (spawn_key_less(spawn_rows[mid * 2u].xyz, wanted)) {
      lo = mid + 1u;
    } else {
      hi = mid;
    }
  }
  if (lo < arrayLength(&spawn_rows) / 2u) {
    let rowKey = spawn_rows[lo * 2u];
    let row = spawn_rows[lo * 2u + 1u];
    if (all(rowKey.xyz == wanted) && rowKey.w == instance.geometry_record_index) {
      if (key.primitive >= row.z || row.x >= GI_RAY_SPAWN_SELF_FLOOR_SENTINEL || row.y >= 0x02000000u) {
        return ReflSpawnClassification(REFL_SPAWN_UNQUALIFIED, 0u, false, vec4u(0u));
      }
      return ReflSpawnClassification(
        REFL_SPAWN_EXACT_LEAF,
        ordinal,
        alphaTested,
        vec4u(
          4u | ((ordinal + 1u) << 4u),
          11u | GI_RAY_SURFACE_SPAWN_BIT | (row.x << 5u),
          0u,
          (row.y << 7u) | key.primitive
        )
      );
    }
  }
  // A rasterized LOD-0 leaf (refine_group_id == 0xffffffffu) absent from
  // spawn_rows indicates an unrepresented or mismatched query cut and MUST stay
  // unqualified (fail-closed pending). Only a verified coarser VG LOD cluster
  // (refine_group_id != 0xffffffffu) is eligible for coarse-opaque spawn.
  let cull = hot_cull_cluster_read(&descriptors, key.descriptor_slot);
  if (cull.refine_group_id == 0xffffffffu) {
    return ReflSpawnClassification(REFL_SPAWN_UNQUALIFIED, 0u, false, vec4u(0u));
  }
  return ReflSpawnClassification(REFL_SPAWN_COARSE_OPAQUE, ordinal, alphaTested, vec4u(0u));
}
${screenCandidate?`
// Candidate is a real source-resident triangle key only. The actual world
// query must perform its own watertight ray/triangle intersection, respect
// self-floor/coverage, then traverse all potentially closer/equal sources.
fn refl_publish_screen_candidate(entry:vec2u,lane:u32){
 if (frame.work.z&131072u)==0u||lane>=arrayLength(&screen_candidates){return;}
 let h=refl_entry_screen_hint(entry);if h==0xffffffffu||h>=frame.dimensions.x*frame.dimensions.y{return;}
 let pixel=vec2u(h%frame.dimensions.x,h/frame.dimensions.x);
 let z=textureLoad(final_depth,vec2i(pixel),0);if !(z>0.0&&z<=1.0){return;}
 let c=classify_reflection_spawn(pixel);
 if c.kind!=REFL_SPAWN_EXACT_LEAF||c.alphaTested{return;}
 screen_candidates[lane]=vec4u(c.ordinal,c.rules.y>>5u,c.rules.w>>7u,(c.rules.w&127u)+1u);
}
`:""}
`:""}
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) group:vec3u,@builtin(num_workgroups) groups:vec3u,@builtin(local_invocation_index) lane:u32){
  let local_i=(group.y*groups.x+group.x)*64u+lane;
  if local_i>=arrayLength(&secondary_rays){return;}
  var invalid:GiSceneRay;secondary_rays[local_i]=invalid;${compactMaterials?"":"var emptyMaterial:GiSceneMaterial;primary_legacy[local_i]=emptyMaterial;"}primary_origins[local_i]=vec4f(0);
  ${screenCandidate?"if local_i<arrayLength(&screen_candidates){screen_candidates[local_i]=vec4u(0u);}":""}
  let count=work_args.chunk64[chunk.info.x].w;
  let miss_idx=chunk.info.y+local_i;
  if local_i>=count||miss_idx>=arrayLength(&ray_miss_buf){return;}
  let entry=ray_miss_buf[miss_idx];let trace_idx=refl_entry_trace_idx(entry);let sub=refl_entry_sub(entry);let secondary=refl_entry_is_secondary(entry);
  let tdims=refl_trace_dims();let trace_xy=vec2u(trace_idx%tdims.x,trace_idx/tdims.x);let chosen_pixel=refl_trace_to_full_pixel(trace_xy,sub);
  let surf=refl_read_gbuf_ray_surface(chosen_pixel,secondary);
  if !(surf.z>0.0&&surf.z<=1.0){return;}
  let view_origin=sssr_unproject(vec3f(sssr_uv(vec2i(chosen_pixel)),surf.z),frame.inv_projection);
  let world_origin=(frame.inv_view*vec4f(view_origin,1.0)).xyz;
  let bias=clamp(0.002+abs(view_origin.z)*0.0004,0.002,0.025);
  var direction:vec3f;
  if !secondary{direction=deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));}
  else{
    let tx=secondary_base[2];let ty=(secondary_base[1]+7u)>>3u;let tiles=max(tx*ty,1u);let bank=refl_sec_write_bank();
    let tile=(trace_xy.y>>3u)*tx+(trace_xy.x>>3u);
    let slot=refl_secondary_read_slot(tile,tiles,bank);
    let word=refl_secondary_pool_word_bank(trace_xy,tx,secondary_base[1],secondary_base[3],slot,bank);
    if word==0u{return;}direction=deferred_oct_decode(unpack2x16snorm(secondary_base[word]));
  }
  let pixelAngle=abs(frame.inv_projection[1][1])*(2.0/max(f32(frame.dimensions.y),1.0));
  let ggx=0.5*surf.alpha;let cone=sqrt(pixelAngle*pixelAngle+ggx*ggx);
  ${certifiedSpawn?`let classified = classify_reflection_spawn(chosen_pixel);
  if (classified.kind == REFL_SPAWN_UNQUALIFIED) {
    return;
  }
  if (classified.kind == REFL_SPAWN_COARSE_OPAQUE) {
    // Verified coarser VG LOD or non-VG resident opaque receiver: when outside
    // all solid AABBs use fast geometric offset; when overlapping a solid AABB
    // (e.g. window mullion or staircase inside an inclined glass rail's AABB),
    // spawn at exact world_origin (tNear = 0) with self-only floor so nearby
    // dielectric interfaces are tested from t >= 0 with zero blind zone.
    if (!(dot(surf.geometric, surf.geometric) > 0.5)) {
      return;
    }
    let offset_origin = world_origin + surf.geometric * bias;
    ${screenCandidate?"refl_publish_screen_candidate(entry,local_i);":""}
    if (opaque_spawn_outside_solid_bounds(world_origin, offset_origin, direction, 0.005, chunk.info.w)) {
      primary_origins[local_i] = vec4f(world_origin, 1.0);
      secondary_rays[local_i] = GiSceneRay(
        vec4f(offset_origin, 0.005),
        vec4f(direction, 512.0),
        vec4u(4u, 11u, bitcast<u32>(cone), 0u)
      );
      return;
    }
    primary_origins[local_i] = vec4f(world_origin, 1.0);
    secondary_rays[local_i] = GiSceneRay(
      vec4f(world_origin, 0.0),
      vec4f(direction, 512.0),
      vec4u(
        4u | ((classified.ordinal + 1u) << 4u),
        11u | GI_RAY_SURFACE_SPAWN_BIT | (GI_RAY_SPAWN_SELF_FLOOR_SENTINEL << 5u),
        bitcast<u32>(cone),
        bitcast<u32>(bias + 0.005)
      )
    );
    return;
  }
  var rules = classified.rules;
  rules.z = bitcast<u32>(cone);
  ${screenCandidate?"refl_publish_screen_candidate(entry,local_i);":""}
  primary_origins[local_i] = vec4f(world_origin, 1.0);
  secondary_rays[local_i] = GiSceneRay(vec4f(world_origin, 0.0), vec4f(direction, 512.0), rules);`:`
  primary_origins[local_i]=vec4f(world_origin,1.0);
  secondary_rays[local_i]=GiSceneRay(vec4f(world_origin+surf.geometric*bias,0.005),vec4f(direction,512.0),vec4u(4u,11u,bitcast<u32>(cone),0u));`}
}
`;}

/**
 * Scope 393 Dispatch 1 (`Refl/HitLight ResolveAttrs` — M4 Multi-Chunk, Zero Overflow):
 * Decodes exact V5 triangle attributes for chunk `[chunk_base .. chunk_base + chunk_cnt - 1]` into `GiSceneHit[0..12287]`.
 * Zero `work_surface` buffer: reconstructs exact ray pixel/surface from `ray_entry` + L2-cached G-Buffer.
 */
export function reflCwbvhResolveAttrsWgsl(bankCount = 4, withWpo=false,sourceHeight=false): string {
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
${sourceHeight?GI_SOURCE_HEIGHT_CONTEXT_WGSL+GI_SOURCE_HEIGHT_PACKED_WRITE_WGSL:""}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<uniform> chunk: ReflChunkUniform;
@group(0) @binding(3) var<storage, read> raw_and_aux: array<vec2u>;
@group(0) @binding(4) var<storage, read> ray_miss_buf: array<vec2u>;
@group(0) @binding(5) var<storage, read> secondary_base: array<u32>;
@group(0) @binding(6) var<storage, read> refl_cwbvh_geo: array<vec4u>;
@group(0) @binding(7) var<storage, read_write> gi_hits: array<GiSceneHit>;
@group(0) @binding(8) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(9) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(10) var final_depth: texture_depth_2d;
@group(0) @binding(11) var reflection_lobes:texture_2d<u32>;
${residentGeometryBanks(1, 0, bankCount)}
@group(1) @binding(4) var<storage, read> gi_leaf_directory: array<u32>;
@group(1) @binding(5) var<storage, read> gi_transforms: array<GeometryQueryInstance>;
@group(1) @binding(6) var<storage, read> gi_source_instances: array<EEngineInstanceRecord>;
${withWpo ? worldWpoVertexWgsl(1,7,8,9) : ""}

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
${withWpo ? WORLD_WPO_V5_ATTR_WGSL : ""}

fn refl_attr_tri_indices(bank: u32, triBaseWord: u32, primitive: u32) -> vec3u {
  let w = resident_bank_word(bank, triBaseWord + primitive);
  let tri = vec3u(w & 0xffu, (w >> 8u) & 0xffu, (w >> 16u) & 0xffu);
  // World CWBVH cache / exact leaf intersections use original pre-provoking
  // order. Restore that order before consuming their barycentrics.
  let rotation=(w>>24u)&3u;
  if rotation==1u{return tri.zxy;}
  if rotation==2u{return tri.yzx;}
  return tri;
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
  if (out_i >= chunk.info.z || out_i >= arrayLength(&gi_hits)) {
    return;
  }
  ${sourceHeight?`if chunk.info.z+(chunk.info.z+1u)/2u>arrayLength(&gi_hits){gi_hits[out_i].identity.x=0u;return;}
  gi_clear_source_height(chunk.info.z,out_i);`:""}
  let local_i = out_i;
  let c_idx = chunk.info.x;
  let chunk_cnt = work_args.chunk32[c_idx].w;
  if (local_i >= chunk_cnt || local_i >= arrayLength(&refl_cwbvh_geo)) {
    gi_hits[out_i].identity.x = 0u;
    return;
  }
  let miss_idx = chunk.info.y + local_i;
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
      gi_hits[out_i].identity.x=0u;return; // request has no current secondary direction; never invent one
    }
  }

  let hit_t = gi_hits[out_i].surface.x;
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
  let p1=frame_vertex_position_v5(vertex,meshlet,format,corners.y);
  let p2=frame_vertex_position_v5(vertex,meshlet,format,corners.z);
  var first = refl_attr_affine(transform.objectToWorld, p1 - p0, 0.0);
  var second = refl_attr_affine(transform.objectToWorld, p2 - p0, 0.0);
  ${withWpo ? /* wgsl */ `
  if (inst.flags&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u&&foliage_wind_is_active(){
    let instance=WorldWpoInstance(inst.current_affine_0,inst.current_affine_1,inst.current_affine_2,
      inst.bounds_min.xyz,inst.bounds_max.xyz,eengine_instance_wind_params_bits(inst));
    let hasColor=(format.mask&32u)!=0u;
    let w0=world_wpo_vertex(p0,world_wpo_raw_normal(vertex,meshlet,format,corners.x),
      world_wpo_raw_color(vertex,meshlet,format,corners.x),hasColor,instance);
    let w1=world_wpo_vertex(p1,world_wpo_raw_normal(vertex,meshlet,format,corners.y),
      world_wpo_raw_color(vertex,meshlet,format,corners.y),hasColor,instance);
    let w2=world_wpo_vertex(p2,world_wpo_raw_normal(vertex,meshlet,format,corners.z),
      world_wpo_raw_color(vertex,meshlet,format,corners.z),hasColor,instance);
    first=w1-w0;second=w2-w0;
  }` : ""}
  let pixel_angle = abs(frame.inv_projection[1][1]) * (2.0 / max(f32(frame.dimensions.y), 1.0));
  let ggx_half_angle = 0.5 * chosen_r * chosen_r;
  let cone_angle = sqrt(pixel_angle * pixel_angle + ggx_half_angle * ggx_half_angle);
  let radius = clamp(hit_t * cone_angle, 0.0001, 0.25);
  let footprint = gi_hit_footprint(first, second, world_dir, radius);

  let rawCross = cross(first, second);
  let crossLen2 = dot(rawCross, rawCross);
  let rawGeo = select(vec3f(0.0, 1.0, 0.0), rawCross * inverseSqrt(crossLen2), crossLen2 > 1.0e-20);
  let backFacing = dot(rawGeo, world_dir) > 0.0;
  let geometric = select(rawGeo, -rawGeo, backFacing);
  // The same reconstructed compact reflection direction used by the actual
  // trace, including secondary lobes, not the application camera. Invalid
  // geometry cannot produce a qualifying directional context.
  let materialOutgoing = select(vec3f(0.0), -world_dir, crossLen2 > 1.0e-20 && crossLen2 < 1.0e20);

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
  var uv1Center = vec4f(uv1_0 + d0_1 * bary.x + d1_1 * bary.y, materialOutgoing.yz);
  var uv1Footprint = vec4f(d0_1 * neighbors.x + d1_1 * neighbors.y, d0_1 * neighbors.z + d1_1 * neighbors.w);
  if((inst.flags & ${GPU_INSTANCE_FLAGS.AuthoredSourceObjectPosition}u)!=0u){
    let local=p0*weights.x+p1*weights.y+p2*weights.z;
    uv1Center=vec4f(local.xy,materialOutgoing.yz);
    uv1Footprint=vec4f(local.z,0.0,0.0,1.0);
  }
  let color = frame_vertex_color_v5(vertex, meshlet, format, corners.x) * weights.x +
    frame_vertex_color_v5(vertex, meshlet, format, corners.y) * weights.y +
    frame_vertex_color_v5(vertex, meshlet, format, corners.z) * weights.z;

  var outHit: GiSceneHit;
  outHit.identity = vec4u(1u, ordinal, inst.material_handle, inst.flags);
  outHit.geometry = vec4u(0u);
  outHit.surface = vec4f(hit_t, bary.x, bary.y, f32(!backFacing));
  outHit.uvUnknown = vec4f(interpUv0.x, interpUv0.y, 0.0, 0.0);
  outHit.work = vec4u(0u, 0u, dirBase, 0u);
  outHit.attributes = GiSceneAttributes(
    color,
    vec4f(geometric, 1.0),
    vec4f(normal, materialOutgoing.x),
    finalTangent,
    uv0Footprint,
    uv1Center,
    uv1Footprint
  );
  gi_hits[out_i] = outHit;
  ${sourceHeight?/* wgsl */`
  if (inst.flags&GI_SOURCE_HEIGHT_FLAG)!=0u {
    let tail_i=chunk.info.z+out_i/2u;
    if tail_i>=arrayLength(&gi_hits) {gi_hits[out_i].identity.x=0u;return;}
    gi_write_source_height(chunk.info.z,out_i,gi_source_height_context(first,second,p0,p1,p2,
      frame_vertex_color_v5(vertex,meshlet,format,corners.x),frame_vertex_color_v5(vertex,meshlet,format,corners.y),frame_vertex_color_v5(vertex,meshlet,format,corners.z),
      bary,neighbors,normal,transform.objectToWorld,footprint.valid));
  }`:""}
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
export function reflCwbvhDirectEvalWgsl(secondaryExact=false): string {
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${SSSR_VNDF_WGSL}
${REFL_INDEPENDENT_SAMPLE_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${LIGHT_ATTENUATION_WGSL}
${secondaryExact?`
const PI:f32=3.141592653589793;const RECIPROCAL_PI:f32=1.0/PI;const EPSILON:f32=1e-6;
fn saturate(v:f32)->f32{return clamp(v,0.0,1.0);}
struct GpuPrimitiveTypeTable {direction:vec3f,color:vec3f,radius:f32,distance:f32}
${GI_SECONDARY_MATERIAL_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
`:AUTHORED_INDEPENDENT_CLOSURE_WGSL}
${AUTHORED_SPECULAR_NORMAL_WGSL}
${cloudBindingsWgsl(1, 4, true)}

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
@group(0) @binding(4) var<storage, read> ray_miss_buf: array<vec2u>;
@group(0) @binding(5) var<storage, read> secondary_base: array<u32>;
@group(0) @binding(6) var<storage, read_write> gi_materials: array<GiSceneMaterial>;
@group(0) @binding(7) var<storage, read_write> refl_cwbvh_geo_mat: array<vec4u>;
@group(0) @binding(8) var<storage, read_write> hit_work_u32: array<vec4u>;
@group(0) @binding(9) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(10) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(11) var final_depth: texture_depth_2d;
@group(0) @binding(12) var reflection_lobes:texture_2d<u32>;
${secondaryExact?"@group(0) @binding(13) var<storage,read> exact_materials:array<GiSecondaryMaterial>;":""}

@group(1) @binding(0) var<uniform> gi_world: ReflGiWorldUniform;
@group(1) @binding(1) var<uniform> gi_light_grid_uniform: ReflLightGridUniform;
@group(1) @binding(2) var<storage, read> gi_light_records: array<ReflLightRecord>;
@group(1) @binding(3) var<storage, read> gi_light_grid_data: array<u32>;

${REFL_GBUF_READ_SURFACE_WGSL}

const REFL_HL_PI: f32 = 3.14159265359;
${secondaryExact?`
// A single full-support NDF draw. f*cos/pdf = G2*VoH/(NoV*NoH)
// after exact D and reflection-Jacobian cancellation. A rejected below-
// hemisphere draw is measured zero, not a missing/renormalized sample.
fn refl_exact_glossy_sample(kind:u32,view:vec3f,n:vec3f,a:f32,pixel:vec2u,seed:u32)->vec4f{
  let v=-view;let nv=dot(n,v);
  if !(nv>0.0){return vec4f(0.0);}
  if a==0.0{return vec4f(reflect(view,n),1.0);}
  let u=clamp(refl_hash_u01(pixel,seed),0.0,0.99999994);
  let phi=6.28318530718*refl_hash_u01(pixel,seed+1u);
  let a2=a*a;let tan2=select(a2*u/(1.0-u),-a2*log(max(1.0-u,1e-8)),kind==2u);
  let nh=inverseSqrt(1.0+tan2);let r=sqrt(max(0.0,1.0-nh*nh));
  let sign_n=select(-1.0,1.0,n.z>=0.0);let q=-1.0/(sign_n+n.z);let p=n.x*n.y*q;
  let t=vec3f(1.0+sign_n*n.x*n.x*q,sign_n*p,-sign_n*n.x);let b=vec3f(p,sign_n+n.y*n.y*q,-n.y);
  let h=normalize(t*(r*cos(phi))+b*(r*sin(phi))+n*nh);let vh=dot(v,h);
  if !(vh>0.0){return vec4f(0.0);}
  let l=reflect(view,h);let nl=dot(n,l);
  if !(nl>0.0){return vec4f(0.0);}
  let g2=1.0/(1.0+refl_independent_lambda(kind,a2,nv)+refl_independent_lambda(kind,a2,nl));
  let weight=g2*vh/(nv*nh);
  if !(weight>=0.0&&weight<=3.402823466e38){return vec4f(0.0,0.0,0.0,-1.0);}
  return vec4f(l,weight);
}
fn refl_exact_direct(sm:GiSecondaryMaterial,hit_n:vec3f,geom_n:vec3f,position:vec3f,view:vec3f,dir:vec3f,irr:vec3f,angular:f32)->vec3f{
  var m:StandardMaterial;m.diffuse=sm.diffuse.rgb;m.diffuseRoughness=sm.diffuse.w;m.specularF0=sm.specular.rgb;m.specularF90=sm.specular.w;
  m.roughness=sm.normal.w;m.occlusion=sm.emission.w;m.energyCompensation=sm.energy.rgb;m.f82Tint=vec3f(1.0);m.coatTint=vec3f(1.0);
  m.independentKind=bitcast<u32>(sm.glossy.w);m.independentGlossyNormal=sm.glossy.xyz;
  let response=prepare_direct_physical_sphere(dir,angular,SurfaceGeometry(hit_n,geom_n,position,view),m);
  var reflected:ReflectedLight;apply_direct_physical(irr,response,&reflected);return reflected.diffuse+reflected.specular;
}
`:""}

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
  res.endBias = 0.0;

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
  // The proposal uses the existing bounded VNDF numerical alpha floor; the
  // physical BRDF below retains its own actual alpha and must not cancel D
  // against a *different* proposal D.
  let aS = clamp(effRough * effRough,4.0e-4,1.0);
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
    let signN=select(-1.0,1.0,normal.z>=0.0);let aBasis=-1.0/(signN+normal.z);let bBasis=normal.x*normal.y*aBasis;
    let tangent=vec3f(1.0+signN*normal.x*normal.x*aBasis,signN*bBasis,-signN*normal.x);
    let bitangent=vec3f(bBasis,signN+normal.y*normal.y*aBasis,-normal.y);
    let vLocal=vec3f(dot(tangent,viewDir),dot(bitangent,viewDir),max(dot(normal,viewDir),1.0e-4));
    let micro=sssr_sample_ggx_vndf(vLocal,aS,xi);
    let reflected=reflect(-vLocal,micro);
    // A rejected proposal is a zero sample. Folding it above the horizon
    // would no longer have the stated bounded-VNDF PDF.
    if reflected.z<=0.0{return res;}
    let rayDir=normalize(tangent*reflected.x+bitangent*reflected.y+normal*reflected.z);
    let denom = dot(rayDir, dir);
    if ((!twoSided && denom >= 0.0) || denom==0.0) {
      return res;
    }
    let tHit = dot(rec.posOrDirType.xyz - pos, dir) / denom;
    if (!(tHit > 0.0 && tHit <= 3.402823466e38)) {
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
    if (!(dist2 > 0.0 && dist2 <= 3.402823466e38)) {
      return res;
    }
    dist = sqrt(dist2);
    toLight = delta / dist;
  }

  let ndotl = dot(normal, toLight);
  if (!(ndotl > 0.0) || dot(geomNormal, toLight) <= -0.05) {
    return res;
  }
  let rawCosL = dot(-toLight, dir);
  let cosL = select(max(rawCosL, 0.0), abs(rawCosL), twoSided);
  if (!(cosL > 0.0)) {
    return res;
  }
  let ndotv = clamp(dot(normal, viewDir),0.0,1.0);
  if ndotv<=0.0{return res;}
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

  let area = 4.0 * halfW * halfH;
  if !(area>0.0){return res;}
  let sides = select(1.0, 2.0, twoSided);
  var lRect = rec.colorRange.xyz * (rangeWin * light_quadratic_smooth_factor(dist2, light_grid_quadratic_smooth(&gi_light_grid_data, rec.posOrDirType.w)) / (REFL_HL_PI * sides * area));
  if(light_grid_has_authored_sky(rec.posOrDirType.w)){lRect=light_grid_authored_sky_le(&gi_light_grid_data,rec.posOrDirType.w,-toLight,dir)*rangeWin*light_quadratic_smooth_factor(dist2,light_grid_quadratic_smooth(&gi_light_grid_data,rec.posOrDirType.w));}
  let pdfArea = dist2 / (area * cosL);

  // Exact Dupuy & Benyoub (2023) Eq. 14 Bounded Spherical-Cap VNDF PDF / D(h):
  // pdf_bounded(w_i) = D(h) / (2 * (k * n_v + sqrt(n_v^2 * (1 - a^2) + a^2))).
  let aS2 = aS * aS;
  let nvp=max(ndotv,1.0e-4);
  let sCap = 1.0 + sqrt(max(1.0 - ndotv * ndotv, 0.0));
  let sCap2 = sCap * sCap;
  let kCap = (1.0 - aS2) * sCap2 / max(sCap2 + aS2 * nvp * nvp, 1.0e-6);
  let lenV = sqrt(nvp*nvp + aS2*max(1.0-ndotv*ndotv,0.0));
  let pdfVndfOverD = 0.5 / max(kCap * nvp + lenV, 1.0e-6);

  let baseAlpha = max(roughness * roughness, 4.0e-6);
  let a2 = baseAlpha * baseAlpha;
  let tangentH=h-normal*noH;let tangent2=dot(tangentH,tangentH);
  let dDen = tangent2+a2*noH*noH;
  let dBase = a2 / (REFL_HL_PI * dDen * dDen);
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
    let baseCoatAlpha = max(coatRoughness * coatRoughness, 4.0e-6);
    let ca2 = baseCoatAlpha * baseCoatAlpha;
    let cDen = tangent2+ca2*noH*noH;
    coatD = ca2 / (REFL_HL_PI * cDen * cDen);
    coatFresnel = (0.04 + 0.96 * vhPow5) * coatFactor;
    baseAtten = 1.0 - coatFresnel;
  }

  // Actual proposal D is evaluated with exactly the sampling alpha, while
  // the physical lobe distributions retain their own authored roughness.
  let sampleDen=tangent2+aS2*noH*noH;
  let dProposal=aS2/(REFL_HL_PI*sampleDen*sampleDen);
  let pdfMis=pSpec*dProposal*pdfVndfOverD+(1.0-pSpec)*pdfArea;
  if !(pdfMis>0.0&&pdfMis<=3.402823466e38){return res;}
  let diffuseOverPdf=diffBrdf*baseAtten*(ndotl/pdfMis);
  let specOverPdf=directFresnel*(vTerm*ndotl)*(dBase/pdfMis)*msComp*baseAtten;
  let coatOverPdf=coatFresnel*(0.25/max(voH*voH,0.0000039))*ndotl*(coatD/pdfMis);
  let outRad=lRect*(diffuseOverPdf+specOverPdf+vec3f(coatOverPdf));

  res.radiance = select(vec3f(0.0), clamp(outRad, vec3f(0.0), vec3f(65000.0)), all(abs(outRad) <= vec3f(3.4e38)));
  res.direction = toLight;
  res.distance = dist;
  return res;
}

fn refl_hl_eval_local_light(
  rec: ReflLightRecord,
  pos: vec3f,
  normal: vec3f,
  xi: vec2f,
  independent:bool
) -> ReflLocalEval {
  var result: ReflLocalEval;
  result.irradiance = vec3f(0.0);
  result.direction = vec3f(0.0, 1.0, 0.0);
  result.distance = 0.0;
  result.endBias = 0.0;
  result.angularRadius = 0.0;
  let ltype = (light_grid_decode_tag(rec.posOrDirType.w) & 3u);

  let authoredSmooth=light_grid_quadratic_smooth(&gi_light_grid_data,rec.posOrDirType.w);
  if(ltype<2u && (authoredSmooth>0.0||independent)){
    let radius=max(rec.penumbraRadius.y,0.0);
    let centerDistance=length(rec.posOrDirType.xyz-pos);
    if(authoredSmooth<=0.0 && radius>0.0 && centerDistance<=radius){return result;}
    let q=ee_sample_authored_sphere(pos,rec.posOrDirType.xyz,radius,xi);
    if(!q.valid){return result;}
    var value=light_finite_sphere_sample_incident(q,centerDistance,rec.colorRange.xyz,radius,rec.colorRange.w,authoredSmooth)*select(max(dot(normal,q.direction),0.0),1.0,independent);
    if(ltype==1u){value*=light_get_spot_attenuation(rec.spotDirCone.w,rec.penumbraRadius.x,dot(-q.direction,rec.spotDirCone.xyz));}
    result.irradiance=value;result.direction=q.direction;result.distance=sqrt(q.distance_sq);result.endBias=0.0;return result;
  }
  if (ltype == 2u) {
    let toLight = normalize(rec.posOrDirType.xyz);
    let ndl = max(dot(normal, toLight), 0.0);
    if (!independent && ndl <= 0.0) {
      return result;
    }
    result.irradiance = rec.colorRange.xyz * select(ndl,1.0,independent);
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
    if (!(dist2>0.0&&dist2<=3.402823466e38)) {
      return result;
    }
    let dist = sqrt(dist2);
    let toLight = delta / dist;
    let ndl = max(dot(normal, toLight), 0.0);
    if (!independent && ndl <= 0.0) {
      return result;
    }
    let rawCosL = dot(-toLight, dir);
    let cosL = select(max(rawCosL, 0.0), abs(rawCosL), twoSided);
    if (cosL <= 0.0) {
      return result;
    }
    let sides = select(1.0, 2.0, twoSided);
    let recvCos=select(ndl,1.0,independent);
    let atten = (cosL * recvCos * rangeWin * light_quadratic_smooth_factor(dist2, light_grid_quadratic_smooth(&gi_light_grid_data, rec.posOrDirType.w))) / (REFL_HL_PI * sides * dist2);
    result.irradiance = rec.colorRange.xyz * atten;
    if (light_grid_has_authored_sky(rec.posOrDirType.w)) {
      let le=light_grid_authored_sky_le(&gi_light_grid_data,rec.posOrDirType.w,-toLight,dir);
      result.irradiance=le*(4.0*halfW*halfH*cosL*recvCos*rangeWin*light_quadratic_smooth_factor(dist2,light_grid_quadratic_smooth(&gi_light_grid_data,rec.posOrDirType.w))/dist2);
    }
    result.direction = toLight;
    result.distance = dist;
    result.endBias = 0.0;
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
  if (!independent && ndl <= 0.0) {
    return result;
  }
  var atten = light_sphere_distance_attenuation(dist, radius, cutoff);
  if (ltype == 1u) {
    atten *= light_get_sphere_spot_attenuation(rec.spotDirCone.w, rec.penumbraRadius.x, dot(-toLight, rec.spotDirCone.xyz), radius / max(dist, max(radius, 1e-2)));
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
  let slot_stride = 12u;
  let slot_base = local_i * slot_stride;
  if (
    local_i >= chunk_cnt ||
    local_i >= arrayLength(&gi_materials) ||
    local_i >= arrayLength(&refl_cwbvh_geo_mat) ||
    (slot_base + 6u) >= arrayLength(&hit_work_u32)
  ) {
    return;
  }
  let miss_idx = chunk.info.y + local_i;
  let geo = refl_cwbvh_geo_mat[local_i];
  // Preserve sky-escape flag (bit 26 = 0x04000000u) intact for ShadeWorldCwbvh.
  if ((geo.w & 0x01000000u) == 0u) {
    if ((geo.w & 0x0c000000u) == 0u) {
      refl_cwbvh_geo_mat[local_i] = vec4u(0u);
    }
    hit_work_u32[slot_base] = vec4u(0u);
    hit_work_u32[slot_base + 1u] = vec4u(0u);
    hit_work_u32[slot_base + 2u] = vec4u(0u);
    return;
  }
  let mat_in = gi_materials[local_i];
  ${secondaryExact?`
  let sm=exact_materials[local_i];
  if !(sm.energy.w==1.0||sm.energy.w==2.0) {
    refl_cwbvh_geo_mat[local_i]=vec4u(0u,0u,0u,0x08000000u|(geo.w&0x00ffffffu));
    hit_work_u32[slot_base]=vec4u(0u);hit_work_u32[slot_base+1u]=vec4u(0u);hit_work_u32[slot_base+2u]=vec4u(0u);return;
  }
  `:""}
  if (!(mat_in.diffuse.w > 0.5) || miss_idx >= arrayLength(&ray_miss_buf)) {
    refl_cwbvh_geo_mat[local_i] = vec4u(0u);
    hit_work_u32[slot_base] = vec4u(0u);
    hit_work_u32[slot_base + 1u] = vec4u(0u);
    hit_work_u32[slot_base + 2u] = vec4u(0u);
    return;
  }

  let hitIdentity=vec4u(geo.w&0x00ffffffu,geo.x,geo.y,hit_work_u32[slot_base].z);
  ${secondaryExact?"let exactIdentity=hit_work_u32[slot_base];let exactGeometry=hit_work_u32[slot_base+1u];":""}
  let hit_dist = bitcast<f32>(hit_work_u32[slot_base + 2u].x);
  let geom_n = bitcast<vec3f>(hit_work_u32[slot_base + 6u].xyz);
  let ordinal = geo.w & 0x00ffffffu;
  let is_dyn = (geo.w >> 25u) & 1u;

  let albedo = ${secondaryExact?"sm.diffuse.rgb":"clamp(mat_in.diffuse.rgb, vec3f(0.0), vec3f(1.0))"};
  let mat0 = pack4x8unorm(vec4f(sqrt(albedo), 1.0));
  let coatWord = ${secondaryExact?"select(select(3u,bitcast<u32>(sm.glossy.w),bitcast<u32>(sm.glossy.w)!=0u)<<24u,0x80000000u,sm.energy.w==2.0)":"bitcast<u32>(mat_in.emission.w)"};
  let sourceHeight=(coatWord&0x08000000u)!=0u;
  // The independent source profile stores the 2nd normal in emission.rgb.
  // It is a material direction, never radiance.
  let mat1 = ${secondaryExact?"deferred_pack_rgb9e5(sm.emission.rgb)":"select(deferred_pack_rgb9e5(max(mat_in.emission.rgb, vec3f(0.0))),0u,sourceHeight)"};
  let n_len2 = dot(mat_in.normal.xyz, mat_in.normal.xyz);
  let mn = ${secondaryExact?"sm.normal.xyz":"select(vec3f(0.0, 1.0, 0.0), mat_in.normal.xyz * inverseSqrt(n_len2), n_len2 > 1.0e-18)"};
  let mat2 = pack2x16snorm(clamp(deferred_oct_encode(mn), vec2f(-1.0), vec2f(1.0)));
  let mat3 = bitcast<u32>(mat_in.normal.w);
  refl_cwbvh_geo_mat[local_i] = vec4u(mat0, mat1, mat2, mat3);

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
      refl_cwbvh_geo_mat[local_i]=vec4u(0u);
      hit_work_u32[slot_base]=vec4u(0u);hit_work_u32[slot_base+1u]=vec4u(0u);hit_work_u32[slot_base+2u]=vec4u(0u);return;
    }
  }

  let bias = clamp(0.002 + abs(view_origin.z) * 0.0004, 0.002, 0.025);
  let hit_world = world_origin + surf.geometric * bias + world_dir * hit_dist;
  let viewDir = -world_dir;

  let terminalSky=(coatWord&0x80000000u)!=0u;
  let independentKind=${secondaryExact?"bitcast<u32>(sm.glossy.w)":"(coatWord>>24u)&3u"};let independent=independentKind!=0u;
  var hit_n = mn;
  if (!independent && dot(hit_n, viewDir) < 0.0) {
    hit_n = -hit_n;
  }
  let rawGlossyNormal=select(hit_n,normalize(mat_in.emission.rgb),sourceHeight);
  let glossy_n=${secondaryExact?"select(hit_n,sm.glossy.xyz,independent)":"select(hit_n,ee_authored_valid_specular_normal(geom_n,viewDir,rawGlossyNormal),independent)"};
  let spec4 = select(vec4f(0.2, 0.2, 0.2, 0.93808315), unpack4x8unorm(mat3), mat3 != 0u||independent||terminalSky);
  let f0 = ${secondaryExact?"sm.specular.rgb":"spec4.rgb * spec4.rgb"};
  let r_hit = ${secondaryExact?"sm.normal.w":"max(0.002, spec4.a * spec4.a)"};
  let coat4 = select(vec4f(0.0), unpack4x8unorm(coatWord), coatWord != 0u);
  let coatFactor = ${secondaryExact?"0.0":"select(coat4.x,0.0,independent)"};
  let coatR = max(0.002, coat4.y * coat4.y);
  let primary_r = sqrt(max(surf.alpha, 0.0));
  let r_hit_reg = ${secondaryExact?"r_hit":"select(clamp(sqrt(r_hit * r_hit + 0.15 * primary_r * primary_r), 0.002, 1.0),spec4.a*spec4.a,independent)"};
  let coat_r_reg = clamp(sqrt(coatR * coatR + 0.15 * primary_r * primary_r), 0.002, 1.0);

  // 1) Pixel-exact Direct Sun BRDF with cloud_solar_world transmittance (M4 Task 3).
  // M5 extension hook: WorldWeatherClipmap wet/puddle modulation plugs cleanly above before BRDF eval.
  let disableSun = (frame.work.w & 32u) != 0u;
  let disableLocal = (frame.work.w & 64u) != 0u;
  let revert_hl = (frame.work.w & 8u) != 0u;
  var sunLo = vec3f(0.0);
  let cloud_t = select(cloud_solar_world(hit_world), 1.0, revert_hl);
  let sunIrr = gi_world.sunIrradiance.xyz * cloud_t;
  let sunDir = gi_world.sunDirection.xyz;
  let sunNdotl = max(dot(hit_n, sunDir), 0.0);
  if (!terminalSky && !disableSun && (sunNdotl > 1.0e-4||(independent&&(dot(hit_n,sunDir)>-sin(0.00465)||dot(glossy_n,sunDir)>-sin(0.00465)))) && dot(geom_n, sunDir) > -0.05 && max(sunIrr.x, max(sunIrr.y, sunIrr.z)) > 1.0e-4) {
    ${secondaryExact?`sunLo=refl_exact_direct(sm,hit_n,geom_n,hit_world,viewDir,sunDir,sunIrr,0.00465);`:`if independent {
      let q=authored_independent_directional_disk(independentKind,albedo,f0,r_hit_reg,hit_n,glossy_n,viewDir,sunDir,0.00465);
      sunLo=sunIrr*(q.diffuse+q.specular);
    } else {sunLo = refl_hl_eval_brdf_radiance(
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
    );}`}
  }

  // 2) Pixel-exact 4-draw unbiased RIS Direct Local Light BRDF over GiLightGrid.
  var localLo = vec3f(0.0);
  var localDir = vec3f(0.0, 1.0, 0.0);
  var localTMax = 0.0;
  var localSourceOrdinal=0xffffffffu;
  let shadowBias = clamp(0.004 + hit_dist * 0.0004, 0.004, 0.03);
  let shadowOrigin = hit_world + geom_n * shadowBias;
  let totalLights = gi_light_grid_uniform.counts.x;
  let surfaceActive =
    dot(albedo, vec3f(0.2126, 0.7152, 0.0722)) > 1.0e-5 ||
    max(f0.r, max(f0.g, f0.b)) > 0.005 ||
    coatFactor > 0.005 ||
    (independent && (any(albedo>vec3f(0.0))||any(f0>vec3f(0.0))));
  var baseRng = refl_hl_mix32(
    (chosen_pixel.x * 1664525u) ^ (chosen_pixel.y * 1013904223u) ^ (frame.state.x * 2654435761u) ^ select(0u, 0x9e3779b9u, is_secondary)
  );
  if (!terminalSky && !disableLocal && totalLights > 0u && surfaceActive && arrayLength(&gi_light_records) > 0u && arrayLength(&gi_light_grid_data) >= 64u) {
    let dim = gi_light_grid_uniform.counts.w;
    let slots = dim * dim * dim;
    let kLight = gi_light_grid_uniform.counts.z;
    let globalCount = gi_light_grid_uniform.counts.y;
    let globalTailCount = light_grid_global_tail_count(gi_light_grid_uniform.origin.w);
    let tailMetaBase = 64u + slots * (1u + kLight);
    let tailPoolBase = tailMetaBase + slots * 2u;
    let halfDim = i32(dim / 2u);
    let cCoord = vec3i(floor(hit_world / 3.5));
    let deltaC = cCoord - gi_light_grid_uniform.origin.xyz;
    var pageCount = 0u;
    var pageSlot = 0u;
    var pageTailOffset = 0u;
    var pageTailCount = 0u;
    let indexed = all(deltaC >= vec3i(-halfDim)) && all(deltaC <= vec3i(i32(dim) - 1 - halfDim));
    if indexed {
      let wx = u32(((cCoord.x % i32(dim)) + i32(dim)) % i32(dim));
      let wy = u32(((cCoord.y % i32(dim)) + i32(dim)) % i32(dim));
      let wz = u32(((cCoord.z % i32(dim)) + i32(dim)) % i32(dim));
      pageSlot = (wz * dim + wy) * dim + wx;
      pageCount = gi_light_grid_data[64u + pageSlot];
      pageTailOffset = gi_light_grid_data[tailMetaBase + pageSlot * 2u];
      pageTailCount = gi_light_grid_data[tailMetaBase + pageSlot * 2u + 1u];
    }
    let topTotal = select(light_grid_full_slots(totalLights), pageCount + globalCount, indexed);
    let tailTotal = select(0u, pageTailCount + globalTailCount, indexed);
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
      let useRectMis = !${secondaryExact} && !independent && effSpecRough < 0.45 && (specLuma > 0.005 || coatFactor > 0.01);
      var wSum = 0.0;
      var chosenIrr = vec3f(0.0);
      var chosenPreLo = vec3f(0.0);
      var chosenIsPre = false;
      var chosenDir = vec3f(0.0, 1.0, 0.0);
      var chosenDist = 0.0;
      var chosenW = 0.0;
      var chosenOrdinal=0xffffffffu;
      var chosenCastsShadow = true;
      var chosenEnd = 0.0;
      var chosenAng = 0.0;
      var rng = baseRng;
      for (var m = 0u; m < draws; m++) {
        rng = refl_hl_mix32(rng + m * 1013u);
        var lightIdx = 0u;
        var tierScale = 0.0;
        if !indexed {
          lightIdx = light_grid_full_pick(m, topTotal, topDraws, rng);
          if lightIdx >= totalLights { continue; }
          tierScale = f32(topTotal / topDraws);
        } else if m < topDraws {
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
        let recType = (light_grid_decode_tag(rec.posOrDirType.w) & 3u);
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
            chosenOrdinal=lightIdx;
            chosenCastsShadow = light_grid_casts_shadow(rec.posOrDirType.w);
            chosenEnd = rm.endBias;
            chosenAng = 0.0;
          }
          continue;
        }
        let evalRes = refl_hl_eval_local_light(rec, hit_world, hit_n, lightXi,independent||${secondaryExact});
        if (evalRes.distance <= 0.0 || dot(geom_n, evalRes.direction) <= -0.05) {
          continue;
        }
        let ndlC = max(dot(hit_n, evalRes.direction), 0.0);
        if (!independent && ndlC <= 1.0e-5) {
          continue;
        }
        let irrLuma = dot(evalRes.irradiance, vec3f(0.2126, 0.7152, 0.0722));
        let ra = max(dot(reflViewN, evalRes.direction), 0.0);
        let ra2 = ra * ra;
        var targetPdf = irrLuma * ndlC * (diffLuma + specLuma * (0.25 + specFocus * ra2 * ra2));
        var independentLo=vec3f(0.0);
        ${secondaryExact?`independentLo=refl_exact_direct(sm,hit_n,geom_n,hit_world,viewDir,evalRes.direction,evalRes.irradiance,evalRes.angularRadius);targetPdf=dot(independentLo,vec3f(0.2126,0.7152,0.0722));`:`if independent {
          let q=authored_independent_directional(independentKind,albedo,f0,r_hit_reg,hit_n,glossy_n,viewDir,evalRes.direction);
          independentLo=evalRes.irradiance*(q.diffuse+q.specular);
          targetPdf=dot(independentLo,vec3f(0.2126,0.7152,0.0722));
        }`}
        let weight = targetPdf * tierScale;
        wSum += weight;
        let u = f32(refl_hl_mix32(rng ^ 0x2c1b3c6du)) * (1.0 / 4294967295.0);
        if (weight > 0.0 && u * wSum < weight) {
          chosenIrr = evalRes.irradiance;
          chosenIsPre = independent||${secondaryExact};
          chosenPreLo = independentLo;
          chosenDir = evalRes.direction;
          chosenDist = evalRes.distance;
          chosenW = targetPdf;
          chosenOrdinal=lightIdx;
          chosenCastsShadow = light_grid_casts_shadow(rec.posOrDirType.w);
          chosenEnd = evalRes.endBias;
          chosenAng = evalRes.angularRadius;
        }
      }
      if (wSum > 0.0 && chosenW > 0.0) {
        var chosenLo=chosenPreLo;
        if !chosenIsPre {chosenLo = refl_hl_eval_brdf_radiance(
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
          );}
        localLo = chosenLo * (wSum / chosenW);
        localSourceOrdinal=chosenOrdinal;
        // Evaluate the BRDF at the real surface/sample direction; trace its
        // physical endpoint from the existing R2 biased visibility origin.
        let endpoint = hit_world + chosenDir * chosenDist;
        let toEndpoint = endpoint - shadowOrigin;
        let visibilityDist = length(toEndpoint);
        localDir = select(chosenDir,toEndpoint / max(visibilityDist,1.0e-20),visibilityDist>1.0e-10);
        let sourceFront=max(0.0,visibilityDist-chosenEnd);
        // Exclude the analytic endpoint by one representable f32 step, not
        // an arbitrary physical blind distance near a finite emitter.
        let farT=bitcast<f32>(max(bitcast<u32>(sourceFront),1u)-1u);
        // The declared R2 interval is empty if far <= near; it cannot contain a blocker.
        localTMax = select(-1.0,farT,chosenCastsShadow && farT>0.015);
      }
    }
  }

  // Visibility is evaluated after selection. A bright unoccluded proposal is
  // no upper bound on another light's visible contribution. Retain every
  // representable positive proposal, including a weak light behind a blocked sun.
  let sunRad9e5 = deferred_pack_rgb9e5(sunLo);
  let localRad9e5 = select(0u, deferred_pack_rgb9e5(localLo), localTMax != 0.0);

  // Same exact normalized single-scatter proposal as the primary authored
  // lobe, at the actual world hit/view. Ordinary mirror policy is unchanged.
${secondaryExact?`  var want_bounce2=false;var independentBounceStatus=2u;var independentBounceDir=vec3f(0.0);var refl2_oct=0u;var exactBounceWeight=vec3f(0.0);
  let nv=dot(glossy_n,viewDir);let sourceGloss=any(f0>vec3f(0.0))||(!independent&&sm.specular.w>0.0);
  if !terminalSky&&!revert_hl&&(frame.work.w&128u)==0u&&sourceGloss&&nv>0.0 {
    let sampleKind=select(1u,independentKind,independent);
    let alpha=select(max(r_hit*r_hit,1e-4),r_hit*r_hit,independent);
    let q=refl_exact_glossy_sample(sampleKind,world_dir,glossy_n,alpha,chosen_pixel,baseRng^0x6e624eb7u);
    if q.w<0.0 {independentBounceStatus=3u;}
    else if q.w>0.0&&dot(q.xyz,geom_n)>0.0 {
      let norm=q.w;
      if independent{exactBounceWeight=f0*norm;}
      else {
        let h=normalize(q.xyz+viewDir);let fresnel=F_OpenPBR_Direct(f0,vec3f(1.0),sm.specular.w,dot(viewDir,h),false);
        let p=clamp(r_hit,.002,1.0);let p2=p*p;
        let e=clamp(1.0-p2*(.39976+.24150*nv+.09411*p+1.26988*nv*p-.82848*nv*nv-.46991*p2),.28,1.0);
        exactBounceWeight=fresnel*sm.energy.rgb*(vec3f(1.0)+f0*(1.0/e-1.0))*norm;
      }
      independentBounceStatus=1u;want_bounce2=true;independentBounceDir=q.xyz;
      refl2_oct=pack2x16snorm(clamp(deferred_oct_encode(q.xyz),vec2f(-1.0),vec2f(1.0)));
    }
  }
`:`  var want_bounce2 = !independent && !terminalSky && !revert_hl &&
    max(f0.r, max(f0.g, f0.b)) > 0.35 &&
    (r_hit < 0.22 || (primary_r < 0.08 && r_hit <= 0.45));
  // 0 = ordinary; 1 = true directional request; 2 = known zero support;
  // 3 = exhausted sample/unsupported. No mean diffuse radiance substitution.
  var independentBounceStatus=0u;
  var independentBounceDir=vec3f(0.0);
  var refl2_oct = 0u;
  if independent {
    independentBounceStatus=2u;
    if !terminalSky && (frame.work.w&128u)==0u && any(f0>vec3f(0.0)) && dot(glossy_n,viewDir)>0.0 {
      let q=refl_independent_sample(independentKind,world_dir,glossy_n,r_hit_reg*r_hit_reg,chosen_pixel,baseRng^0x6e624eb7u);
      if q.w==0.0 {independentBounceStatus=3u;}
      else if dot(q.xyz,geom_n)>0.0 {
        independentBounceStatus=1u;want_bounce2=true;independentBounceDir=q.xyz;
        refl2_oct=pack2x16snorm(clamp(deferred_oct_encode(q.xyz),vec2f(-1.0),vec2f(1.0)));
      }
    }
  } else if want_bounce2 {
    var refl2_dir:vec3f;
    if(r_hit<0.08){refl2_dir=sssr_normalize(reflect(world_dir,glossy_n));}
    else {
      let b2Xi=vec2f(f32(refl_hl_mix32(baseRng^0x517cc1b7u))*(1.0/4294967295.0),f32(refl_hl_mix32(baseRng^0x9e3779b9u))*(1.0/4294967295.0));
      refl2_dir=sssr_reflection(world_dir,glossy_n,r_hit*r_hit,b2Xi);
    }
    refl2_oct=pack2x16snorm(clamp(deferred_oct_encode(refl2_dir),vec2f(-1.0),vec2f(1.0)));
  }

`}
  let deep_bounce=want_bounce2&&!${secondaryExact}&&select(primary_r<0.12&&r_hit<0.12,r_hit_reg==0.0,independent);
  let mid_bounce=want_bounce2&&!${secondaryExact}&&!deep_bounce&&select(r_hit<0.22,r_hit_reg==0.0,independent);
  let metaFlags =
    (ordinal & 0x00ffffffu) |
    (is_dyn << 24u) |
    select(0u, 1u << 25u, want_bounce2) |
    select(0u, 1u << 26u, deep_bounce) |
    select(0u, 1u << 27u, mid_bounce);
  hit_work_u32[slot_base] = vec4u(bitcast<u32>(shadowOrigin.x), bitcast<u32>(shadowOrigin.y), bitcast<u32>(shadowOrigin.z), bitcast<u32>(localTMax));
  hit_work_u32[slot_base + 1u] = vec4u(pack2x16snorm(deferred_oct_encode(localDir)), localRad9e5, sunRad9e5, coatWord);
  hit_work_u32[slot_base + 2u] = vec4u(bitcast<u32>(hit_dist), metaFlags, refl2_oct, u32((geo.w&0x10000000u)!=0u));
  // Preserve the ray footprint in an unused word of the existing HitLight chunk,
  // including spread from both sampled glossy lobes. No extra hit buffer.
  let mirrorPixel=abs(frame.inv_projection[1][1])*(2.0/max(f32(frame.dimensions.y),1.0));
  let mirrorFirst=0.5*primary_r*primary_r;let mirrorSecond=0.5*r_hit*r_hit;
  hit_work_u32[slot_base+3u].w=bitcast<u32>(sqrt(mirrorPixel*mirrorPixel+mirrorFirst*mirrorFirst+mirrorSecond*mirrorSecond));
  // Exact f32 visibility direction, not the compact octahedral presentation word.
  hit_work_u32[slot_base+4u]=vec4u(bitcast<vec3u>(localDir),localSourceOrdinal);
  hit_work_u32[slot_base+5u]=hitIdentity;
  // Actual glossy lobe normal survives material -> direct shadow -> final
  // hit shading. Vec4 slot7 is dead GiSceneHit attribute storage by now.
${secondaryExact?`
  hit_work_u32[slot_base+7u]=vec4u(bitcast<vec3u>(exactBounceWeight),independentBounceStatus);
  hit_work_u32[slot_base+8u]=vec4u(bitcast<vec3u>(independentBounceDir),0u);
  // Dead post-Native attributes, distinct from scalar mirror result [0..11].
  hit_work_u32[slot_base+9u]=exactIdentity;
  hit_work_u32[slot_base+10u]=exactGeometry;
  `:`  if independent {
    hit_work_u32[slot_base+7u]=vec4u(pack2x16snorm(deferred_oct_encode(glossy_n)),independentBounceStatus,0u,0u);
    hit_work_u32[slot_base+8u]=vec4u(bitcast<vec3u>(independentBounceDir),0u);
  }`}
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
export function reflCwbvhDirectShadowWgsl(transmissive = false, hasAlphaOmm = true, alphaBatch=false,withWpo=false): string {
  const rayMask = transmissive
    ? `${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u | ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u`
    : `${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u`;
  const inlineCwbvh = giCwbvh8ShadowInlineWgsl(transmissive, 64, 1, true, false, false, hasAlphaOmm, false, undefined, false,false,withWpo);
  return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${DEFERRED_RGB9E5_CODEC_WGSL}
${inlineCwbvh}
${alphaBatch ? giInlineShadowAlphaAppendWgsl(0,7,8) : ""}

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
  let c_idx = chunk.info.x;
  let chunk_cnt = work_args.chunk64[c_idx].w;
  let slot_stride_u32 = 48u;
  let slot_base = local_i * slot_stride_u32;
  let chunk_cap = chunk.info.z;
  let mirror_list_base = chunk_cap * slot_stride_u32;

  var active_mb = false;
  var local_mb_off = 0u;
  var reqHit=vec4u(0u);var reqOrigin=vec3f(0.0);var reqDir=vec3f(0.0,1.0,0.0);
  var reqT=0.0;var reqSource=0xffffffffu;var reqSun=false;var reqLocal=false;
  if local_i<chunk_cnt&&local_i<arrayLength(&refl_cwbvh_mat)&&slot_base+23u<arrayLength(&hit_work_u32) {
    if refl_cwbvh_mat[local_i].x!=0u {
      reqHit=vec4u(hit_work_u32[slot_base+20u],hit_work_u32[slot_base+21u],hit_work_u32[slot_base+22u],hit_work_u32[slot_base+23u]);
      reqOrigin=bitcast<vec3f>(vec3u(hit_work_u32[slot_base],hit_work_u32[slot_base+1u],hit_work_u32[slot_base+2u]));
      reqT=bitcast<f32>(hit_work_u32[slot_base+3u]);
      reqDir=bitcast<vec3f>(vec3u(hit_work_u32[slot_base+16u],hit_work_u32[slot_base+17u],hit_work_u32[slot_base+18u]));
      reqSource=hit_work_u32[slot_base+19u];reqSun=hit_work_u32[slot_base+6u]!=0u;
      reqLocal=hit_work_u32[slot_base+5u]!=0u&&reqT>0.0;
    }
  }
  var sharedSun=vec4f(1.0,1.0,1.0,65000.0);
  var sharedLocal=vec4f(1.0,1.0,1.0,65000.0);
  if reqSun {sharedSun=sh_trace_shadow_ray(reqOrigin,gi_world.sunDirection.xyz,0.015,256.0,${rayMask},lane);}
  if reqLocal {sharedLocal=sh_trace_shadow_ray(reqOrigin,reqDir,0.015,reqT,${rayMask},lane);}
  if (frame.work.w&4u)!=0u&&local_i<chunk_cnt&&slot_base+24u<arrayLength(&hit_work_u32){
    hit_work_u32[slot_base+24u]=select(0u,1u,reqSun)|select(0u,2u,reqLocal);
  }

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
      ${alphaBatch ? "hit_work_u32[slot_base + 14u] = 0u;" : ""}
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
      let localRayDir = bitcast<vec3f>(vec3u(hit_work_u32[slot_base+16u],hit_work_u32[slot_base+17u],hit_work_u32[slot_base+18u]));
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
      var pendingDirect=false;
      ${alphaBatch ? `var sunResult=vec4f(1.0,1.0,1.0,65000.0);
      var localResult=vec4f(1.0,1.0,1.0,65000.0);
      var usedSunRad=0u; var usedLocalRad=0u;` : ""}
      // Single textual sh_trace_shadow_ray call site inside a 2-step loop (Sun then RIS Local -> ~36 VGPRs!).
      for (var passIdx = 0u; passIdx < 2u; passIdx++) {
        let rad9e5 = select(localRad9e5, sunRad9e5, passIdx == 0u);
        let tMax = select(localTMax, 256.0, passIdx == 0u);
        if (rad9e5 == 0u) {
          continue;
        }
        // Explicit unshadowed source is already visible by contract.
        if (passIdx == 1u && tMax < 0.0) {
          totalDirect += deferred_unpack_rgb9e5(rad9e5);
          ${alphaBatch ? "usedLocalRad=rad9e5;" : ""}
          continue;
        }
        if (!(tMax > 0.0)) {
          continue;
        }
        let rayDir = select(localRayDir, gi_world.sunDirection.xyz, passIdx == 0u);
        // Sun and actual sampled local source use the same qualified optical
        // caster set; a transparent/solid interface is not silently removed.
        let vis = select(sharedLocal,sharedSun,passIdx==0u);
        ${alphaBatch ? `if passIdx==0u {sunResult=vis;usedSunRad=rad9e5;} else {localResult=vis;usedLocalRad=rad9e5;}` : ""}
        if vis.w<0.0 {pendingDirect=true;} else {totalDirect+=deferred_unpack_rgb9e5(rad9e5)*vis.rgb;}
      }

      ${alphaBatch ? `if pendingDirect && sunResult.w!=-1.0 && localResult.w!=-1.0 {
        _=shi_append_alpha_pair_intervals(sunResult,localResult,origin,gi_world.sunDirection.xyz,localRayDir,mask,mask,vec2f(0.015,256.0),vec2f(0.015,localTMax),local_i);
        hit_work_u32[slot_base+12u]=usedSunRad;hit_work_u32[slot_base+13u]=usedLocalRad;
      }` : ""}
      // Bit 3 (8u) = MirrorBounce, bit 4 (16u) = 4-hop sharp mirror chain, bit 5 (32u) = 2-hop glossy->mirror chain.
      let b2Meta =
        (is_dyn << 2u) |
        select(0u, 8u, want_bounce2) |
        select(0u, 16u, deep_bounce) |
        select(0u, 32u, mid_bounce) |
        select(0u,64u,pendingDirect) |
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
      ${alphaBatch ? "hit_work_u32[slot_base + 14u] = w2.w;" : ""}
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
      let c_off = (${REFL_MIRROR_ARGS_SLOT}u + c_idx) * 4u;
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
/** Pending direct-light pair qualifies both light components before mirror/shade.
 * Existing per-hit work slots 12/13 retain the original two radiance factors;
 * no extra per-hit storage or concurrent packed-word accumulation. */
export function reflCwbvhDirectAlphaResolveWgsl():string {
  return /* wgsl */`
${DEFERRED_RGB9E5_CODEC_WGSL}
${giInlineShadowAlphaReadWgsl(1,0,1,2)}
@group(0) @binding(0) var<storage,read_write> hit_work_u32:array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid:vec3u) {
  if gid.x>=shi_alpha_count.w || (gid.x&1u)!=0u {return;}
  let slot=shi_alpha_resolve_id(gid.x)*48u;
  if slot+13u>=arrayLength(&hit_work_u32){return;}
  let sun=shi_alpha_resolve_value(gid.x);let local=shi_alpha_resolve_value(gid.x+1u);
  if sun.w<0.0||local.w<0.0{return;}
  let total=deferred_unpack_rgb9e5(hit_work_u32[slot+12u])*sun.rgb+
    deferred_unpack_rgb9e5(hit_work_u32[slot+13u])*local.rgb;
  hit_work_u32[slot]=deferred_pack_rgb9e5(total);
  hit_work_u32[slot+3u]=(hit_work_u32[slot+3u]&~64u)|128u;
}
`;
}
export function reflCwbvhMirrorBounceWgsl(replay:boolean|null=null,phase:"legacy"|"local"="legacy",withWpo=false): string {
  const local=phase==="local";
  if(local&&replay!==null)throw new Error("Local terminal compaction cannot admit exact alpha replay");
  const phases=local?4:6;
  const rayMask = `${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u | ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u`;
  const inlineCwbvh = replay!==null?giCwbvh8RefractTraceCore8InlineWgsl(64,1,undefined,false,withWpo):giCwbvh8RefractTraceInlineWgsl(64, 1, true, 8, {
    leanOpaque: true,
    needGeoAttrs: false,
    allowAnyHit: true,withWpo
  });
  const noTail=local?"return ReflTerminal(0xffffffffu,vec3f(0.0),vec3f(0.0),vec3f(0.0),vec3f(0.0));":"return;";
  return /* wgsl */ `
${local?"enable subgroups;\nrequires subgroup_id;":""}
${SSSR_FRAME_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${DEFERRED_RGB9E5_CODEC_WGSL}
${inlineCwbvh}
${replay===null?"":giInlineShadowAlphaReplayWgsl(replay,phases,false)}
${AUTHORED_INDEPENDENT_CLOSURE_WGSL}
${AUTHORED_INDEPENDENT_DIRECTIONAL_ENERGY_WGSL}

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
${local?`struct ReflTerminal {slot:u32,origin:vec3f,diffSun:vec3f,rad:vec3f,tp:vec3f,}`:""}

${local?`fn refl_mirror_geometry_lane(group:vec3u,groups:vec3u,lane:u32)->ReflTerminal {`:`@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) group:vec3u,@builtin(num_workgroups) groups:vec3u,@builtin(local_invocation_index) lane:u32) {`}
  let replayLane=(group.x+groups.x*(group.y+groups.y*group.z))*64u+lane;
  let idx=${replay===null?"replayLane":"replay_begin(replayLane)"};
  let c_idx = chunk.info.x;
  let c_off = (${REFL_MIRROR_ARGS_SLOT}u + c_idx) * 4u;
  if ((c_off + 3u) >= arrayLength(&mirror_args)) {
    ${noTail}
  }
  let mirror_cnt = mirror_args[c_off + 3u];
  if (idx >= mirror_cnt) {
    ${noTail}
  }
  let slot_stride_u32 = 48u;
  let mirror_list_base = chunk.info.z * slot_stride_u32;
  if ((mirror_list_base + idx) >= arrayLength(&hit_work_u32)) {
    ${noTail}
  }
  let local_i = hit_work_u32[mirror_list_base + idx];
  let chunk_cnt = work_args.chunk64[c_idx].w;
  let slot_base = local_i * slot_stride_u32;
  if (local_i >= chunk_cnt || (slot_base + 11u) >= arrayLength(&hit_work_u32)) {
    ${noTail}
  }
  let s0 = vec4u(
    hit_work_u32[slot_base],
    hit_work_u32[slot_base + 1u],
    hit_work_u32[slot_base + 2u],
    hit_work_u32[slot_base + 3u]
  );
  if ((s0.w & 8u) == 0u || (s0.w & 64u)!=0u) {
    ${noTail}
  }
  let s1 = vec4u(
    hit_work_u32[slot_base + 4u],
    hit_work_u32[slot_base + 5u],
    hit_work_u32[slot_base + 6u],
    hit_work_u32[slot_base + 7u]
  );
  let refl2_oct = hit_work_u32[slot_base + 11u];
  let independentPrimary=((s0.y>>24u)&3u)!=0u;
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
  if independentPrimary {curDir=bitcast<vec3f>(vec3u(hit_work_u32[slot_base+32u],hit_work_u32[slot_base+33u],hit_work_u32[slot_base+34u]));}
  var b2Kind = 0u;
  var b2Rad = vec3f(0.0);
  var b2PosOrDir = vec3f(0.0);
  var b2AlbPack = 0u;
  var b2NormOct = 0u;
  var b2Tp = vec3f(1.0);
  var diffSun2 = vec3f(0.0);
  var hop = 0u;
  var state = 0u;
  var bouncePending=false;
  var coneSlope=bitcast<f32>(hit_work_u32[slot_base+15u]);
  for (var iter = 0u; iter < ${phases}u; iter++) {
    if (state >= ${local?"1u":"2u"}) {
      break;
    }
    let qDir = select(sunDir, curDir, state == 0u);
    let qAnyHit = state == 1u;
    ${replay===null?`let tr = rfr_trace_ray(curOrg, qDir, 0.004, 256.0, mask, 0xffffffffu, false, qAnyHit, qAnyHit, lane);`:`let exact=replay_query(replayLane,idx,iter,curOrg,qDir,0.004,256.0,mask,qAnyHit,qAnyHit,select(coneSlope,0.0,qAnyHit),lane);if exact.waiting {${noTail}} let tr=exact.hit;`}
    if (state == 0u) {
      if (tr.escaped) {
        b2Kind = 2u;
        b2PosOrDir = curDir;
        state = 2u;
      } else if (!tr.hit) {
        bouncePending=true;state = 2u;
      } else {
        let eventFlags=${replay===null?"shi_instances[tr.ordinal].flags":"shi_inst_flags(tr.ordinal)"};
        if (eventFlags&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u ||
          (independentPrimary&&(eventFlags&${GPU_INSTANCE_FLAGS.AuthoredEmitterPlacement}u)!=0u) {
          // A nearer actual optical interface or a source-bound Le hit needs
          // qualified continuation / NEE partition, never an opaque/sky hit.
          bouncePending=true;state=2u;continue;
        }
        let p2 = curOrg + curDir * tr.hitT;
        var n2 = tr.worldNormal;
        if (dot(n2, curDir) > 0.0) {
          n2 = -n2;
        }
        var dAlb = vec3f(0.5);
        var dEm = vec3f(0.0);
        var dF0 = vec3f(0.04);
        var dRough = 0.85;
        var sourceIndependent=0u;
        var sourceBaseDisabled=false;
        if (tr.matSlot < ${replay===null?"arrayLength(&shi_optics)":"shi_optics_count()"}) {
          let surfMeta = ${replay===null?"shi_optics[tr.matSlot]":"shi_load_optics(tr.matSlot)"}.surfaceMeta;
          dAlb = unpack4x8unorm(surfMeta.x).rgb;
          dEm = select(deferred_unpack_rgb9e5(surfMeta.y), vec3f(0.0), disableEmit);
          let sp = unpack4x8unorm(surfMeta.z);
          dF0 = sp.rgb * sp.rgb;
          sourceIndependent=surfMeta.w>>24u;
          sourceBaseDisabled=sourceIndependent==255u&&sp.a==0.0&&all(dF0==vec3f(0.0));
          dRough = select(max(0.002,sp.a*sp.a),sp.a*sp.a,sourceIndependent>=1u&&sourceIndependent<=3u);
        }
        // The published constant source is weighted Lambert + independent
        // glossy, NOT albedo under dielectric F0. Linked/height summaries
        // cannot authorize a physical evaluation (actual R6 input dependency).
        if sourceIndependent==3u {bouncePending=true;state=2u;continue;}
        if sourceIndependent==1u||sourceIndependent==2u {
          let nv=dot(n2,-curDir);
          let delta=dRough*dRough*dRough*dRough<=2e-10;
          let hasGloss=any(dF0>vec3f(0.0));
          if delta&&hasGloss {
            // Exact pure glossy delta may continue; mixed delta+Lambert
            // would need two distinct products, not the old Schlick fallback.
            if any(dAlb>vec3f(0.0)) || hop>=max_hops {bouncePending=true;state=2u;continue;}
            b2Tp*=dF0;curOrg=p2+n2*0.003;curDir=normalize(reflect(curDir,n2));hop+=1u;
            continue;
          }
          if hasGloss&&(dRough<0.1||independentPrimary) {bouncePending=true;state=2u;continue;}
          let energy=select(0.0,authored_independent_directional_energy(sourceIndependent,dRough,nv),hasGloss);
          // Same certified R3 directional-hemispherical coefficient used by
          // the terminal low-frequency radiance product, not fake Fresnel.
          b2Rad+=b2Tp*dEm;b2Kind=1u;b2PosOrDir=p2;
          b2AlbPack=pack4x8unorm(vec4f(clamp(dAlb+dF0*energy,vec3f(0.0),vec3f(1.0)),1.0));
          b2NormOct=pack2x16snorm(clamp(refl_shadow_oct_encode(n2),vec2f(-1.0),vec2f(1.0)));
          let q=authored_independent_directional_disk(sourceIndependent,dAlb,dF0,dRough,n2,n2,-curDir,sunDir,0.00465);
          let requested=sunIrr*(q.diffuse+q.specular);
          if !disableSun&&any(requested>vec3f(0.0)) {diffSun2=requested;curOrg=p2+n2*0.004;state=1u;}
          else {state=2u;}
          continue;
        }
        if independentPrimary&&any(dF0>vec3f(0.0)) {
          // Existing compact terminal carries only a low-frequency diffuse
          // incident product; it cannot evaluate a second non-delta glossy
          // lobe in the sampled direction. Keep explicit pending.
          bouncePending=true;state=2u;continue;
        }
        let ndv2 = clamp(dot(n2, -curDir), 0.001, 1.0);
        let om2 = 1.0 - ndv2;
        let om2_2 = om2 * om2;
        let om2_5 = om2_2 * om2_2 * om2;
        let fEnv2 = select(dF0 + (vec3f(1.0) - dF0) * ((1.0 - dRough) * (1.0 - dRough) * om2_5),vec3f(0.0),sourceBaseDisabled);
        let fdEnv2 = select(min(dF0, vec3f(0.04)) + (vec3f(1.0) - min(dF0, vec3f(0.04))) * ((1.0 - dRough) * (1.0 - dRough) * om2_5),vec3f(0.0),sourceBaseDisabled);
        b2Rad += b2Tp * dEm;
        let isMirror2 = dRough < 0.22 && max(dF0.r, max(dF0.g, dF0.b)) > 0.35;
        let nextTp = b2Tp * fEnv2;
        if (isMirror2 && hop < max_hops && max(nextTp.r, max(nextTp.g, nextTp.b)) > 0.06) {
          b2Tp = nextTp;
          curOrg = p2 + n2 * 0.003;
          curDir = normalize(reflect(curDir, n2));
          let spread=0.5*dRough*dRough;coneSlope=sqrt(coneSlope*coneSlope+spread*spread);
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
      // R2.02: Only proven-escaped sun shadow rays contribute; unresolved stays occluded.
      if (tr.escaped) {
        b2Rad += b2Tp * diffSun2;
      } else if !tr.hit {bouncePending=true;}
      else if (${replay===null?"shi_instances[tr.ordinal].flags":"shi_inst_flags(tr.ordinal)"}&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u {bouncePending=true;}
      state = 2u;
    }
  }

  ${local?`if state==1u {
    // Final geometry metadata belongs to the original hit. Exact terminal
    // transport remains in registers until subgroup qualification.
    hit_work_u32[slot_base+3u]=(s0.w&0xffffffc4u)|1u;
    hit_work_u32[slot_base+4u]=bitcast<u32>(b2PosOrDir.x);hit_work_u32[slot_base+5u]=bitcast<u32>(b2PosOrDir.y);hit_work_u32[slot_base+6u]=bitcast<u32>(b2PosOrDir.z);
    hit_work_u32[slot_base+8u]=b2AlbPack;hit_work_u32[slot_base+9u]=b2NormOct;
    hit_work_u32[slot_base+10u]=deferred_pack_rgb9e5(clamp(b2Tp,vec3f(0.0),vec3f(1.0)));hit_work_u32[slot_base+11u]=0u;
    return ReflTerminal(slot_base,curOrg,diffSun2,b2Rad,b2Tp);
  }
  if state==0u {bouncePending=true;}`:""}
  hit_work_u32[slot_base] = s0.x;
  hit_work_u32[slot_base + 1u] = s0.y;
  hit_work_u32[slot_base + 2u] = deferred_pack_rgb9e5(clamp(b2Rad, vec3f(0.0), vec3f(65000.0)));
  hit_work_u32[slot_base + 3u] = (s0.w & 0xffffffc4u) | (b2Kind & 3u) | select(0u,64u,bouncePending);
  hit_work_u32[slot_base + 4u] = bitcast<u32>(b2PosOrDir.x);
  hit_work_u32[slot_base + 5u] = bitcast<u32>(b2PosOrDir.y);
  hit_work_u32[slot_base + 6u] = bitcast<u32>(b2PosOrDir.z);
  hit_work_u32[slot_base + 7u] = s1.w;
  hit_work_u32[slot_base + 8u] = b2AlbPack;
  hit_work_u32[slot_base + 9u] = b2NormOct;
  hit_work_u32[slot_base + 10u] = deferred_pack_rgb9e5(clamp(b2Tp, vec3f(0.0), vec3f(1.0)));
  hit_work_u32[slot_base + 11u] = 0u;
  ${replay===null?"":"replay_end(replayLane);"}
  ${local?noTail:""}
}
${local?`
// 32 compact debt records, each exactly 13 u32 words. No G-buffer/whole-frame
// allocation or second command. Only qualify when a complete hardware subgroup
// is removed; other groups retain the original register-valued terminal query.
var<workgroup> refl_terminal_counts:array<u32,2>;
var<workgroup> refl_terminal_records:array<u32,416>;
fn terminal_store(index:u32,r:ReflTerminal){
 let at=index*13u;let o=bitcast<vec3u>(r.origin);let d=bitcast<vec3u>(r.diffSun);let v=bitcast<vec3u>(r.rad);let tp=bitcast<vec3u>(r.tp);
 refl_terminal_records[at]=r.slot;
 refl_terminal_records[at+1u]=o.x;refl_terminal_records[at+2u]=o.y;refl_terminal_records[at+3u]=o.z;
 refl_terminal_records[at+4u]=d.x;refl_terminal_records[at+5u]=d.y;refl_terminal_records[at+6u]=d.z;
 refl_terminal_records[at+7u]=v.x;refl_terminal_records[at+8u]=v.y;refl_terminal_records[at+9u]=v.z;
 refl_terminal_records[at+10u]=tp.x;refl_terminal_records[at+11u]=tp.y;refl_terminal_records[at+12u]=tp.z;
}
fn terminal_load(index:u32)->ReflTerminal{
 let at=index*13u;
 return ReflTerminal(refl_terminal_records[at],bitcast<vec3f>(vec3u(refl_terminal_records[at+1u],refl_terminal_records[at+2u],refl_terminal_records[at+3u])),bitcast<vec3f>(vec3u(refl_terminal_records[at+4u],refl_terminal_records[at+5u],refl_terminal_records[at+6u])),bitcast<vec3f>(vec3u(refl_terminal_records[at+7u],refl_terminal_records[at+8u],refl_terminal_records[at+9u])),bitcast<vec3f>(vec3u(refl_terminal_records[at+10u],refl_terminal_records[at+11u],refl_terminal_records[at+12u])));
}
fn terminal_trace(r:ReflTerminal,lane:u32){
 let tr=rfr_trace_ray(r.origin,gi_world.sunDirection.xyz,0.004,256.0,${rayMask},0xffffffffu,false,true,true,lane);
 var rad=r.rad;if tr.escaped {rad+=r.tp*r.diffSun;}else if !tr.hit {hit_work_u32[r.slot+3u]|=64u;}
 hit_work_u32[r.slot+2u]=deferred_pack_rgb9e5(clamp(rad,vec3f(0.0),vec3f(65000.0)));
}
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) group:vec3u,@builtin(num_workgroups) groups:vec3u,@builtin(local_invocation_index) lane:u32,@builtin(subgroup_id) sg:u32,@builtin(subgroup_invocation_id) sl:u32){
 let r=refl_mirror_geometry_lane(group,groups,lane);
 let terminalActive=r.slot!=0xffffffffu;
 let count=subgroupAdd(select(0u,1u,terminalActive));
 let rank=subgroupExclusiveAdd(select(0u,1u,terminalActive));
 if subgroupElect(){refl_terminal_counts[sg]=count;}
 // Uniform whole-group decision, including inactive and partial final lanes.
 let counts=workgroupUniformLoad(&refl_terminal_counts);
 let total=counts[0]+counts[1];let compact=counts[0]>0u&&counts[1]>0u&&total<=32u;
 if compact {
   if terminalActive {
     let packed=rank+select(0u,counts[0],sg==1u);terminal_store(packed,r);
     if (frame.work.w&4u)!=0u {hit_work_u32[r.slot+24u]|=16u|32u|select(0u,64u,packed==0u);}
   }
   workgroupBarrier();
   if sg==0u&&sl<total {terminal_trace(terminal_load(sl),lane);}
 } else if terminalActive {
   if (frame.work.w&4u)!=0u {hit_work_u32[r.slot+24u]|=16u;}
   terminal_trace(r,lane);
 }
}`:""}
`;
}
