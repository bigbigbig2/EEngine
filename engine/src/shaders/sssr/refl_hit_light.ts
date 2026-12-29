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

const REFL_GBUF_READ_SURFACE_WGSL = /* wgsl */ `
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
struct ReflGbufRaySurface {
  normal: vec3f,
  geometric:vec3f,
  alpha: f32,
  z: f32,
  flags:u32,
}

fn refl_read_gbuf_ray_surface(pixel: vec2u, is_secondary: bool) -> ReflGbufRaySurface {
  var out: ReflGbufRaySurface;
  let px = vec2i(min(pixel, frame.dimensions.xy - vec2u(1u)));
  out.z = textureLoad(final_depth, px, 0);
  let rt2 = textureLoad(gbuf_rt2, px, 0).xy;
  out.flags=rt2.y;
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
${compactMaterials?"@group(0) @binding(12) var<storage,read_write> primary_lobe_receipt:array<vec4u>;":"@group(0) @binding(12) var<storage,read_write> primary_legacy:array<GiSceneMaterial>;"}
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
  var invalid:GiSceneRay;secondary_rays[local_i]=invalid;${compactMaterials?"if 2u*local_i+1u<arrayLength(&primary_lobe_receipt){primary_lobe_receipt[2u*local_i]=vec4u(0);primary_lobe_receipt[2u*local_i+1u]=vec4u(0);}":"var emptyMaterial:GiSceneMaterial;primary_legacy[local_i]=emptyMaterial;"}primary_origins[local_i]=vec4f(0);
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
  ${compactMaterials?`if !secondary&&(surf.flags&2u)==0u&&surf.alpha>=.25&&sssr_read_independent_lobe(chosen_pixel,surf.normal).kind==0u&&sssr_read_anisotropy(chosen_pixel).strength==0.0&&sssr_load_lobes_record(chosen_pixel).z==0u&&2u*local_i+1u<arrayLength(&primary_lobe_receipt){
    primary_lobe_receipt[2u*local_i]=vec4u(0u,0u,bitcast<u32>(ggx),0xfc000001u);
  }`:""}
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
