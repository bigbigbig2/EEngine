import {GI_WORLD_CARD_RESIDUAL_WORDS} from "./gi_world_card_radiance.js";
import { GI_SC_SPLIT_CELL_DIRECT_BYTES, giSurfaceDirectRecordWgsl } from "./gi_surface_direct_abi.js";
export { GI_SC_SPLIT_CELL_DIRECT_BYTES };
import {GI_SCENE_RAY_WGSL,giCompactFactArenaWgsl} from "./gi_scene_query.js";
import {giInlineShadowAlphaReplayWgsl} from "./gi_inline_shadow_alpha.js";
/**
 * M3 3-Stage Cascaded Merged-CWBVH-8 Surface Cache Update Shaders (`GI/world cache update`).
 *
 * Splits the legacy 129-VGPR monolithic `gi_surface_cache_update_trace` kernel (SDF raymarching +
 * VSM + RIS local lights + bounce lookup + env sampling) into three low-VGPR (`<= 48 VGPR`) stages
 * that formally wire `Merged-CWBVH-8` (`rfr_trace_closest_hit` + `rfr_trace_any_hit`) into SHaRC 2.0:
 *   - Stage 1 (`gi_sc_split_reset`, `gi_sc_split_raygen`, `gi_sc_split_sort_prep`): ~36 VGPR.
 *     Evaluates fine sun VSM + clouds + two-tier RIS local light selection and emits cm-scale (`0.01 m`)
 *     bounce, sun-shadow, and local-shadow rays with a 64-bin direction histogram.
 *   - Stage 2 (`gi_sc_split_sort_scatter`, `gi_sc_split_cwbvh8_trace`): ~44 VGPR, 3.5 KiB LDS.
 *     Coherent 64-bin direction-sorted `Merged-CWBVH-8` closest-hit (bounce) & early-exit any-hit (sun/local
 *     shadows) with exact `shi_optics[matSlot].surfaceMeta` + sun visibility for dynamic hits (0 fake fill).
 *   - Stage 3 (`gi_sc_split_shade`): ~40 VGPR.
 *     Resolves static SHaRC bounce lookups, real dynamic surface shading, and escaped sky environment into
 *     the standard `gi_surface_cache_staging` payload consumed by `gi_surface_cache_apply`.
 *
 * Resource & Hardware Guarantees (RTX 2060 SUPER 8 GB + GTX 1650 Ti 4 GB):
 *   - Max storage buffers per stage: 15 (<= 16 WebGPU limit)
 *   - Max bind groups per stage: 4 (<= 4 WebGPU limit)
 *   - Max LDS per workgroup: 3.5 KiB (<= 16 KiB limit)
 *   - Extra VRAM: 3.56 MiB (`0 B` when GI is off)
 */
import { cloudBindingsWgsl } from "../clouds.js";
import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { authoredDirectionalSkyWgsl } from "../../material/InternalAuthoredDirectionalSky.js";
import { AUTHORED_MATERIAL_PROFILE_WORDS } from "../../gpu/GpuAuthoredMaterialProfile.js";
import {GI_CURRENT_FIELD_ENDPOINT_TAG,GI_CURRENT_FIELD_OUTGOING_TAG,GI_CURRENT_SOURCE_DEMAND_TAG,GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG,GI_F90_DEFERRED_TAG,GI_SOURCE_EXACT_TAG_WGSL} from "./gi_source_exact_tags.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,GI_CWBVH8_MASK_TRANSPARENT_TINT,
  giCwbvh8RefractTraceInlineWgsl,
  giCwbvh8RefractTraceCore8InlineWgsl,
} from "./gi_cwbvh8.js";
import {
  GI_SURFACE_CACHE_D0,
  GI_SURFACE_CACHE_DIAG,
  GI_SURFACE_CACHE_EXACT_BIT,
  GI_SURFACE_CACHE_FINE_ZONE_M,
  GI_SURFACE_CACHE_LOCAL_LIGHT_BIT,
  GI_SURFACE_CACHE_LOOKUP_WGSL,
  GI_SURFACE_CACHE_QUEUE_FIX_BIT,
  GI_SURFACE_CACHE_S0,
  GI_SURFACE_CACHE_U_CELLS,
  GI_SURFACE_CACHE_U_CELLS_RESPONSE,
  GI_SURFACE_CACHE_U_CELLS_STEADY,
  GI_SURFACE_CACHE_VSM_EXACT_BIT,
  GI_SURFACE_CACHE_WORKGROUP,
  giSurfaceCacheSunVsmWgsl,
} from "./gi_surface_cache.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";

export const GI_SC_SPLIT_MAX_CELLS = GI_SURFACE_CACHE_U_CELLS_RESPONSE; // 8,192
export const GI_SC_SPLIT_MAX_RAYS = GI_SC_SPLIT_MAX_CELLS * 6; // 49,152 (up to 4 bounce + 1 sun + 1 local)
/** Same existing sorted-index owner; private stable selected-source + actual
 * visibility interval tail is strictly outside any real sorted ray prefix. */
export const GI_SC_SPLIT_DIRECT_ROUTE_TAIL_WORDS=GI_SC_SPLIT_MAX_CELLS*8;
export const GI_SC_SPLIT_RAY_BYTES = 32; // origin vec3f + meta u32, dir vec3f + tMax f32
export const GI_SC_SPLIT_HIT_BYTES = 32; // meta vec4u + surf vec4u
export const GI_SC_SPLIT_COUNTER_WORDS = 132; // [0]=rayCount, [4..67]=binCounts, [68..131]=binCursors
export const GI_SC_SPLIT_INDIRECT_BYTES = 16; // [0]=wgX, [1]=1, [2]=1, [3]=rayCount

const SPLIT_COMMON_STRUCTS_WGSL = /* wgsl */ `
struct GiScSplitRay {
  origin: vec3f,
  info: u32, // low 2b kind (0=bounce, 1=sun_shadow, 2=local_shadow), bits[2:8) bin64, bits[8:21) cellLane; bit31 exact same-edge source if unresolved
  dir: vec3f,
  tMax: f32,
}

struct GiScSplitHit {
  info: vec4u, // x = kind (0=unknown, 1=hit_static/occluded, 2=hit_dynamic, 3=sky/clear) | (matSlot << 2u), y = oct16(hitN), z = bitcast(hitT), w = bitcast(dynSunVis)
  surf: vec4u, // surfaceMeta from shi_optics[matSlot] on dynamic bounce hits
}

${giSurfaceDirectRecordWgsl('GiScSplitCellDirect','localIrrSunFrac','rayRanges','flagsDiag')}

struct GiScSplitControl {
  frameIndex: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

fn gi_sc_oct_encode(n: vec3f) -> vec2f {
  let denom = abs(n.x) + abs(n.y) + abs(n.z);
  if denom <= 1e-7 { return vec2f(0.0); }
  var e = n.xy / denom;
  if n.z < 0.0 {
    let s = select(vec2f(-1.0), vec2f(1.0), e >= vec2f(0.0));
    e = (1.0 - abs(e.yx)) * s;
  }
  return e;
}

fn gi_sc_oct_decode(e: vec2f) -> vec3f {
  var v = vec3f(e.xy, 1.0 - abs(e.x) - abs(e.y));
  if v.z < 0.0 {
    let s = select(vec2f(-1.0), vec2f(1.0), v.xy >= vec2f(0.0));
    v = vec3f((1.0 - abs(v.yx)) * s, v.z);
  }
  return normalize(v);
}

fn gi_sc_dir_bin64(dir: vec3f) -> u32 {
  let oct = gi_sc_oct_encode(dir) * 0.5 + vec2f(0.5);
  let bx = min(u32(clamp(oct.x, 0.0, 0.9999) * 8.0), 7u);
  let by = min(u32(clamp(oct.y, 0.0, 0.9999) * 8.0), 7u);
  return by * 8u + bx;
}

fn gi_sc_unpack_rgb9e5(packed: u32) -> vec3f {
  if packed == 0u {
    return vec3f(0.0);
  }
  let scale = exp2(f32(i32((packed >> 27u) & 31u) - 24));
  return vec3f(f32(packed & 511u), f32((packed >> 9u) & 511u), f32((packed >> 18u) & 511u)) * scale;
}
`;

/**
 * Stage 1A module (2 SBs, 1 bind group): `gi_sc_split_reset` + `gi_sc_split_sort_prep`.
 * Writes indirect dispatch args into a dedicated 16 B `gi_sc_indirect` buffer so Pass B can
 * read-write `gi_sc_counters` in `sort_scatter` without conflicting with indirect dispatch usage.
 */
export function giSurfaceCacheSplitPrepWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> gi_sc_counters: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read_write> gi_sc_indirect: array<u32>;

const GI_SC_MAX_RAYS: u32 = ${GI_SC_SPLIT_MAX_RAYS}u;

@compute @workgroup_size(64)
fn gi_sc_split_reset(@builtin(local_invocation_index) lid: u32) {
  for (var idx = lid; idx < ${GI_SC_SPLIT_COUNTER_WORDS}u; idx += 64u) {
    atomicStore(&gi_sc_counters[idx], 0u);
  }
  if lid < 4u {
    gi_sc_indirect[lid] = select(0u, 1u, lid == 1u || lid == 2u);
  }
}

var<workgroup> wg_sc_scan: array<u32, 64>;

@compute @workgroup_size(64)
fn gi_sc_split_sort_prep(@builtin(local_invocation_index) lid: u32) {
  let count = atomicLoad(&gi_sc_counters[4u + lid]);
  wg_sc_scan[lid] = count;
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride <<= 1u) {
    let add = select(0u, wg_sc_scan[lid - stride], lid >= stride);
    workgroupBarrier();
    wg_sc_scan[lid] += add;
    workgroupBarrier();
  }
  atomicStore(&gi_sc_counters[68u + lid], wg_sc_scan[lid] - count);
  if lid == 0u {
    let rayCount = min(atomicLoad(&gi_sc_counters[0]), GI_SC_MAX_RAYS);
    atomicStore(&gi_sc_counters[0], rayCount);
    gi_sc_indirect[0] = (rayCount + 63u) >> 6u;
    gi_sc_indirect[1] = 1u;
    gi_sc_indirect[2] = 1u;
    gi_sc_indirect[3] = rayCount;
  }
}
`;
}

/**
 * Stage 1B module: `gi_sc_split_raygen` + `gi_sc_split_sort_scatter`.
 * Zero SDF bindings, zero CWBVH-8 bindings (~36 VGPRs).
 */
export function giSurfaceCacheSplitRaygenWgsl(physical: boolean, sunVsm: boolean): string {
  return /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${SPLIT_COMMON_STRUCTS_WGSL}
${giWorldEnvironmentWgsl(physical)}
${physical ? cloudBindingsWgsl(2, 8, true) : ""}
${LIGHT_ATTENUATION_WGSL}
${sunVsm ? giSurfaceCacheSunVsmWgsl() : ""}

struct GiLightGridUniform {
  origin: vec4i,
  counts: vec4u,
}
struct GiLightRecord {
  posOrDirType: vec4f,
  colorRange: vec4f,
  spotDirCone: vec4f,
  penumbraRadius: vec4f,
}

@group(0) @binding(0) var<storage, read_write> gi_sc_rays: array<GiScSplitRay>;
@group(0) @binding(1) var<storage, read_write> gi_sc_counters: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> gi_sc_cell_direct: array<GiScSplitCellDirect>;
@group(0) @binding(3) var<storage, read_write> gi_sc_sorted_indices: array<u32>;
@group(0) @binding(4) var<uniform> gi_sc_frame_control: GiScSplitControl;

@group(3) @binding(1) var<storage, read> gi_sc_update_queue: array<u32>;
@group(3) @binding(12) var<uniform> gi_light_grid_uniform: GiLightGridUniform;
@group(3) @binding(13) var<storage, read> gi_light_records: array<GiLightRecord>;
@group(3) @binding(14) var<storage, read> gi_light_grid_data: array<u32>;

const GI_SC_FINE_ZONE: f32 = ${GI_SURFACE_CACHE_FINE_ZONE_M};
const GI_SURFACE_CACHE_EXACT_BIT: u32 = ${GI_SURFACE_CACHE_EXACT_BIT}u;
const GI_SC_LOCAL_LIGHT: u32 = ${GI_SURFACE_CACHE_LOCAL_LIGHT_BIT}u;
const GI_SC_VSM_EXACT_ON: u32 = ${GI_SURFACE_CACHE_VSM_EXACT_BIT}u;
const GI_SC_SUN_VALID: u32 = 1u;
const GI_SC_SUN_VISIBLE: u32 = 2u;
const GI_SC_LOCAL_VALID: u32 = 8u;
const GI_SC_SUN_VSM: u32 = 16u;
const GI_SC_SENTINEL: u32 = 0xffffffffu;
const GI_SC_MAX_RAYS: u32 = ${GI_SC_SPLIT_MAX_RAYS}u;

fn gi_sc_budget_cap(raw: u32) -> u32 {
  let capRaw = raw & 0xffffu;
  return select(clamp(capRaw, ${GI_SURFACE_CACHE_U_CELLS_STEADY}u, ${GI_SURFACE_CACHE_U_CELLS_RESPONSE}u),
    ${GI_SURFACE_CACHE_U_CELLS}u, capRaw == 0u);
}


fn gi_sc_cosine_sample(normal: vec3f, xi: vec2f) -> vec3f {
  let r = sqrt(xi.x);
  let phi = 2.0 * GI_SURFACE_CACHE_PI * xi.y;
  let localZ = sqrt(max(0.0, 1.0 - xi.x));
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(normal.z) < 0.999);
  let tangent = normalize(cross(up, normal));
  let bitangent = cross(normal, tangent);
  return normalize(r * cos(phi) * tangent + r * sin(phi) * bitangent + localZ * normal);
}

struct GiScLocalEval {
  irradiance: vec3f,
  direction: vec3f,
  distance: f32,
  endBias: f32,
}

fn gi_sc_eval_local_light(rec: GiLightRecord, pos: vec3f, normal: vec3f, xi: vec2f, screenMatched: bool) -> GiScLocalEval {
  var result: GiScLocalEval;
  result.irradiance = vec3f(0.0);
  result.direction = vec3f(0.0, 1.0, 0.0);
  result.distance = 0.0;
  result.endBias = 0.0;
  let ltype = (light_grid_decode_tag(rec.posOrDirType.w) & 3u);

  let authoredSmooth=light_grid_quadratic_smooth(&gi_light_grid_data,rec.posOrDirType.w);
  if(ltype<2u && authoredSmooth>0.0){
    let radius = max(rec.penumbraRadius.y, 0.0);
    let centerDistance = length(rec.posOrDirType.xyz - pos);
    let q = ee_sample_authored_sphere(pos, rec.posOrDirType.xyz, radius, xi);
    if (!q.valid) { return result; }
    var value = light_finite_sphere_sample_incident(q, centerDistance, rec.colorRange.xyz, radius, rec.colorRange.w, authoredSmooth) * max(dot(normal, q.direction), 0.0);
    if (ltype == 1u) { value *= light_get_spot_attenuation(rec.spotDirCone.w, rec.penumbraRadius.x, dot(-q.direction, rec.spotDirCone.xyz)); }
    result.irradiance=value;result.direction=q.direction;result.distance=sqrt(q.distance_sq);result.endBias=0.0;return result;
  }
  if (ltype == 2u) {
    let toLight = normalize(rec.posOrDirType.xyz);
    let ndl = max(dot(normal, toLight), 0.0);
    if (ndl <= 0.0) { return result; }
    result.irradiance = rec.colorRange.xyz * ndl;
    result.direction = toLight;
    result.distance = 512.0;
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
    if (!twoSided && dot(toPoint, dir) <= 0.0) { return result; }
    let range = rec.colorRange.w;
    var rangeWin = 1.0;
    if (range > 0.0 && range < 1.0e18) {
      let cu = clamp(dot(toPoint, right), -halfW, halfW);
      let cv = clamp(dot(toPoint, up), -halfH, halfH);
      let closest = rec.posOrDirType.xyz + right * cu + up * cv;
      let distToRect = length(closest - pos);
      if (distToRect >= range) { return result; }
      let ratio = distToRect / range;
      let r2 = ratio * ratio;
      let win = max(1.0 - r2 * r2, 0.0);
      rangeWin = win * win;
    }
    let samplePos = rec.posOrDirType.xyz + right * ((xi.x * 2.0 - 1.0) * halfW) + up * ((xi.y * 2.0 - 1.0) * halfH);
    let delta = samplePos - pos;
    let dist2 = dot(delta, delta);
    if (dist2 <= 1e-6) { return result; }
    let dist = sqrt(dist2);
    let toLight = delta / dist;
    let ndl = max(dot(normal, toLight), 0.0);
    if (ndl <= 0.0) { return result; }
    let rawCosL = dot(-toLight, dir);
    let cosL = select(max(rawCosL, 0.0), abs(rawCosL), twoSided);
    if (cosL <= 0.0) { return result; }
    let sides = select(1.0, 2.0, twoSided);
    let atten = (cosL * ndl * rangeWin * light_quadratic_smooth_factor(dist2, light_grid_quadratic_smooth(&gi_light_grid_data, rec.posOrDirType.w))) / (GI_SURFACE_CACHE_PI * sides * max(dist2, 0.04));
    result.irradiance = rec.colorRange.xyz * atten;
    if (light_grid_has_authored_sky(rec.posOrDirType.w)) {
      let le=light_grid_authored_sky_le(&gi_light_grid_data,rec.posOrDirType.w,-toLight,dir);
      result.irradiance=le*(4.0*halfW*halfH*cosL*ndl*rangeWin*light_quadratic_smooth_factor(dist2,light_grid_quadratic_smooth(&gi_light_grid_data,rec.posOrDirType.w))/dist2);
    }
    result.direction = toLight;
    result.distance = dist;
    return result;
  }
  let delta = rec.posOrDirType.xyz - pos;
  let dist2 = dot(delta, delta);
  if (dist2 <= 1e-6) { return result; }
  let dist = sqrt(dist2);
  let range = rec.colorRange.w;
  if (screenMatched) {
    let radius = max(rec.penumbraRadius.y, 0.0);
    let cutoff = select(0.0, range, range > 0.0 && range < 1.0e18);
    if (cutoff > 0.0 && dist >= radius + cutoff) { return result; }
    let toLightS = delta / dist;
    let ndlS = max(dot(normal, toLightS), 0.0);
    if (ndlS <= 0.0) { return result; }
    var attenS = light_sphere_distance_attenuation(dist, radius, cutoff);
    if (ltype == 1u) {
      attenS *= light_get_sphere_spot_attenuation(rec.spotDirCone.w, rec.penumbraRadius.x, dot(-toLightS, rec.spotDirCone.xyz), radius / max(dist, max(radius, 1e-2)));
    }
    if (attenS <= 0.0) { return result; }
    result.irradiance = rec.colorRange.xyz * (attenS * ndlS);
    result.direction = toLightS;
    result.distance = dist;
    result.endBias = radius;
    return result;
  }
  if (range > 0.0 && range < 1.0e18 && dist >= range) { return result; }
  let toLight = delta / dist;
  let ndl = max(dot(normal, toLight), 0.0);
  if (ndl <= 0.0) { return result; }
  var atten = 1.0 / max(dist2, 0.01);
  if (range > 0.0 && range < 1.0e18) {
    let ratio = dist / range;
    let r2 = ratio * ratio;
    let win = max(1.0 - r2 * r2, 0.0);
    atten *= win * win;
  }
  if (ltype == 1u) {
    let spotCos = dot(-toLight, rec.spotDirCone.xyz);
    let coneCos = rec.spotDirCone.w;
    let penCos = rec.penumbraRadius.x;
    if (spotCos <= coneCos) { return result; }
    let t = clamp((spotCos - coneCos) / max(penCos - coneCos, 1e-4), 0.0, 1.0);
    atten *= t * t * (3.0 - 2.0 * t);
  }
  result.irradiance = rec.colorRange.xyz * (atten * ndl);
  result.direction = toLight;
  result.distance = dist;
  return result;
}

@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_sc_split_raygen(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= gi_sc_budget_cap(gi_sc_frame_control.pad1) { return; }
  let cellIndex = gi_sc_update_queue[i];
  if cellIndex == GI_SC_SENTINEL {
    gi_sc_cell_direct[i] = GiScSplitCellDirect(vec4f(0.0), vec4u(0u, 0u, GI_SC_SENTINEL, GI_SC_SENTINEL), vec4u(0u, 0u, 0u, GI_SC_SENTINEL));
    return;
  }
  let fBase=gi_clf_base(cellIndex);
  if (bitcast<u32>(gi_surface_cache_world.sunDirection.w)&64u)!=0u&&fBase!=0u&&(gi_surface_cache_geometry[fBase+27u]&2u)!=0u&&gi_surface_cache_geometry[fBase+26u]==gi_sc_frame_control.frameIndex{
    gi_sc_cell_direct[i]=GiScSplitCellDirect(vec4f(0.0),vec4u(0u,0u,GI_SC_SENTINEL,GI_SC_SENTINEL),vec4u(0u,0u,0u,GI_SC_SENTINEL));return;
  }
  let geometry = gi_surface_cache_read_geometry(cellIndex);
  let material = gi_surface_cache_read_material(cellIndex);
  let cellKey = atomicLoad(&gi_surface_cache_keys[cellIndex]);
  let cellDist = length(geometry.position - gi_surface_cache_world.referenceCamera.xyz);
  // M3 cm-scale CWBVH-8 ray origin (1.0..2.0 cm off exact triangle surface): eliminates 5 cm thin-wall/louver punch.
  let rayBias = clamp(0.010 + 0.0005 * cellDist, 0.010, 0.025);
  let origin = geometry.position + geometry.normal * rayBias;

  let rayControl = gi_sc_frame_control.pad2;
  let kRays=clamp(rayControl&255u,1u,4u);
  let routeAt=i*6u;let directAt=GI_SC_MAX_RAYS+i*8u;
  let broadMode=(bitcast<u32>(gi_surface_cache_world.sunDirection.w)&64u)!=0u&&routeAt+5u<arrayLength(&gi_sc_sorted_indices)&&directAt+7u<arrayLength(&gi_sc_sorted_indices);
  var paidDirect=false;var partialDirect=false;
  if broadMode{
    let directRoute=gi_sc_sorted_indices[routeAt+1u];paidDirect=(directRoute&0x80000000u)!=0u;partialDirect=(directRoute&0x40000000u)!=0u;
  }
  var flags = 0u;
  var diag = 0u;
  var sunFraction = 0.0;
  var sunFromVsm = false;
  var sunRayIdx = GI_SC_SENTINEL;
  var localRayIdx = GI_SC_SENTINEL;
  var localIrradiance = vec3f(0.0);
  var needSunRay=false;var needLocalRay=false;var chosenDir=vec3f(0.0,1.0,0.0);var chosenMaxT=0.0;var chosenQueryDir=vec3f(0,1,0);

  let finiteDisk=broadMode&&gi_clf_finite_disk_active();
  let solarProposal=gi_clf_solar_proposal(cellKey,gi_sc_frame_control.frameIndex);
  let sampledSolar=select(gi_surface_cache_world.sunDirection.xyz,solarProposal.xyz,finiteDisk);
  let ndotl = dot(geometry.normal, sampledSolar);
  let albedoLum = dot(material.albedo, vec3f(0.2126, 0.7152, 0.0722));
  // Incident D belongs to the physical atlas plane, including a black
  // representative material. Native response is paid at the actual consumer.
  let surfaceActive = gi_clf_incident_receiver_active(cellIndex,albedoLum > 0.0 || max(material.f0.r, max(material.f0.g, material.f0.b)) > 0.01);
  var cloudSunVis=1.0;

  let worldFlagsGen = bitcast<u32>(gi_surface_cache_world.sunDirection.w);
  let useExactCwbvhSun = (worldFlagsGen & 3u) == 0u; // !revertEnergy && !revertCwbvh8
  if paidDirect||partialDirect{
    let f=gi_sc_sorted_indices[routeAt+1u];flags=f&255u;diag=f&0x003ff000u;
    localIrradiance=bitcast<vec3f>(vec3u(gi_sc_sorted_indices[routeAt+2u],gi_sc_sorted_indices[routeAt+3u],gi_sc_sorted_indices[routeAt+4u]));
    sunFraction=bitcast<f32>(gi_sc_sorted_indices[routeAt+5u]);
    if partialDirect{
      needSunRay=(flags&GI_SC_SUN_VALID)==0u&&ndotl>0.0&&surfaceActive&&any(gi_surface_cache_world.sunIrradiance.xyz>vec3f(0));
      ${physical?"if needSunRay{cloudSunVis=cloud_solar_world(geometry.position);}":""}
      let source=bitcast<vec4f>(vec4u(gi_sc_sorted_indices[directAt],gi_sc_sorted_indices[directAt+1u],gi_sc_sorted_indices[directAt+2u],gi_sc_sorted_indices[directAt+3u]));
      let query=bitcast<vec4f>(vec4u(gi_sc_sorted_indices[directAt+4u],gi_sc_sorted_indices[directAt+5u],gi_sc_sorted_indices[directAt+6u],gi_sc_sorted_indices[directAt+7u]));
      chosenDir=source.xyz;chosenQueryDir=query.xyz;chosenMaxT=query.w;
      needLocalRay=(flags&GI_SC_LOCAL_VALID)==0u&&source.w>0.0&&query.w>.004;
    }
  }else{
  ${physical?"cloudSunVis=select(1.0,cloud_solar_world(geometry.position),ndotl>0.0&&surfaceActive);":""}
  ${sunVsm ? `if !finiteDisk&&!useExactCwbvhSun && ndotl > 0.0 && surfaceActive {
    var incident: GpuPrimitiveTypeTable;
    incident.direction = gi_surface_cache_world.sunDirection.xyz;
    incident.color = vec3f(1.0);
    let vsmP = geometry.position + geometry.normal * 0.02;
    let vsmLight = (vsm_constants.light_view * vec4f(vsmP, 1.0)).xyz;
    let vsmDist = length(vsmP - vsm_constants.selector.xyz);
    let vsmQuery = vsm_query_directional(vsmLight.xy, vsmDist);
    let exactCell = (rayControl & GI_SC_VSM_EXACT_ON) != 0u &&
      (atomicLoad(&gi_surface_cache_life[cellIndex]) & GI_SURFACE_CACHE_EXACT_BIT) != 0u;
    let vsmFine = (cellDist <= GI_SC_FINE_ZONE || exactCell) && vsm_constants.depth_range.w != 0.0 &&
      ((vsmQuery.status == VSM_QUERY_FINE && vsmQuery.level == vsm_clip_level(vsmDist)) || vsmQuery.status == VSM_QUERY_EMPTY);
    var vsmVis = 1.0;
    if vsmFine {
      vsmVis = vsm_sample_qualified_directional(vsmP, geometry.normal, incident, vec2f(f32(cellKey & 1023u), f32((cellKey >> 10u) & 1023u))).visibility;
    }
    if cellDist <= GI_SC_FINE_ZONE {
      if !vsmFine { diag |= ${GI_SURFACE_CACHE_DIAG.vsmPage}u; } else if !vsm_visibility_qualified { diag |= ${GI_SURFACE_CACHE_DIAG.vsmUnqualified}u; }
    }
    if vsmFine && vsm_visibility_qualified {
      sunFromVsm = true;
      sunFraction = clamp(vsmVis * cloudSunVis, 0.0, 1.0);
      flags |= GI_SC_SUN_VALID | GI_SC_SUN_VSM;
    }
  }` : ""}
  if ndotl > 0.0 && surfaceActive && cellDist <= GI_SC_FINE_ZONE {
    diag |= ${GI_SURFACE_CACHE_DIAG.sunNear}u;
    if sunFromVsm { diag |= ${GI_SURFACE_CACHE_DIAG.sunVsm}u; }
  }
  let hasSun = any(gi_surface_cache_world.sunIrradiance.xyz > vec3f(0.0));

  if !sunFromVsm {
    if ndotl > 0.0 && surfaceActive && hasSun {
      needSunRay = true;
    } else {
      flags |= GI_SC_SUN_VALID;
    }
  }

  // Two-tier RIS local light selection (deferred shadow ray emitted into CWBVH-8 queue).
  let seed = cellKey * 9781u + gi_sc_frame_control.frameIndex * 6271u;
  let screenMatchedLocal = (rayControl & GI_SC_LOCAL_LIGHT) != 0u;
  let totalLights = gi_light_grid_uniform.counts.x;



  if totalLights > 0u && surfaceActive {
    let dim = gi_light_grid_uniform.counts.w;
    let slots = dim * dim * dim;
    let kLight = gi_light_grid_uniform.counts.z;
    let globalCount = gi_light_grid_uniform.counts.y;
    let globalTailCount = light_grid_global_tail_count(gi_light_grid_uniform.origin.w);
    let tailMetaBase = 64u + slots * (1u + kLight);
    let tailPoolBase = tailMetaBase + slots * 2u;
    let halfDim = i32(dim / 2u);
    let cCoord = vec3i(floor(geometry.position / 3.5));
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
    if (topTotal + tailTotal) > 0u {
      let tailDraws = select(0u, select(4u, 1u, topTotal > 0u), tailTotal > 0u);
      let topDraws = select(0u, min(topTotal, 4u - tailDraws), topTotal > 0u);
      let draws = topDraws + tailDraws;
      var wSum = 0.0;
      var chosenIrr = vec3f(0.0);
      var chosenDist = 0.0;
      var chosenW = 0.0;
      var chosenCastsShadow = true;
      var chosenEnd = 0.0;
      var rng = seed ^ 0x517cc1b7u;
      for (var m = 0u; m < draws; m++) {
        rng = gi_surface_cache_mix32(rng + m * 1013u);
        var lightIdx = 0u;
        var tierScale = 0.0;
        if !indexed {
          lightIdx = light_grid_full_pick(m, topTotal, topDraws, rng);
          if lightIdx >= totalLights { continue; }
          tierScale = f32(topTotal / topDraws);
        } else if m < topDraws {
          let pick = select(rng % topTotal, m, topTotal <= topDraws);
          if pick < pageCount {
            lightIdx = gi_light_grid_data[64u + slots + pageSlot * kLight + pick];
          } else {
            lightIdx = gi_light_grid_data[pick - pageCount];
          }
          tierScale = f32(topTotal) / f32(topDraws);
        } else {
          let tIdx = m - topDraws;
          let pick = select(rng % tailTotal, tIdx, tailTotal <= tailDraws);
          if pick < pageTailCount {
            lightIdx = gi_light_grid_data[tailPoolBase + pageTailOffset + pick];
          } else {
            lightIdx = gi_light_grid_data[tailPoolBase + (pick - pageTailCount)];
          }
          tierScale = f32(tailTotal) / f32(tailDraws);
        }
        let rec = gi_light_records[lightIdx];
        let lightXi = vec2f(
          f32(gi_surface_cache_mix32(rng ^ 0x68bc21ebu)) * (1.0 / 4294967295.0),
          f32(gi_surface_cache_mix32(rng ^ 0x02e5be93u)) * (1.0 / 4294967295.0)
        );
        // Authored source NEE and cosine bounce partition share the actual
        // biased visibility origin. Ordinary lights keep their original path;
        // grid candidate membership remains the true unshifted cell domain.
        let sampleReceiver=select(geometry.position,origin,light_grid_has_authored_sky(rec.posOrDirType.w));
        let evalRes = gi_sc_eval_local_light(rec, sampleReceiver, geometry.normal, lightXi, screenMatchedLocal);
        let targetPdf = dot(evalRes.irradiance, vec3f(0.2126, 0.7152, 0.0722));
        let weight = targetPdf * tierScale;
        wSum += weight;
        let u = f32(gi_surface_cache_mix32(rng ^ 0x2c1b3c6du)) * (1.0 / 4294967295.0);
        if weight > 0.0 && u * wSum < weight {
          chosenIrr = evalRes.irradiance;
          chosenDir = evalRes.direction;
          chosenDist = evalRes.distance;
          chosenW = targetPdf;
          chosenCastsShadow = light_grid_casts_shadow(rec.posOrDirType.w);
          chosenEnd = evalRes.endBias;
        }
      }
      if wSum > 0.0 && chosenW > 0.0 {
        chosenQueryDir=chosenDir;
        let stopMargin = max(rayBias, chosenEnd);
        let maxT = chosenDist - stopMargin;
        let estIrr = chosenIrr * (wSum / chosenW);
        if !chosenCastsShadow || maxT <= 0.02 {
          flags |= GI_SC_LOCAL_VALID;
          localIrradiance = estIrr;
        } else {
          needLocalRay = true;
          chosenMaxT = min(maxT, 512.0);
          localIrradiance = estIrr;
          diag |= ${GI_SURFACE_CACHE_DIAG.localTraced}u;
        }
      } else {
        flags |= GI_SC_LOCAL_VALID;
      }
    } else {
      flags |= GI_SC_LOCAL_VALID;
    }
  } else {
    flags |= GI_SC_LOCAL_VALID;
  }

  } // only missing direct visibility/source work
  // Allocate contiguous block of rays for this cell (kRays bounce + optional sun + optional local).

  let totalNeed = kRays + select(0u, 1u, needSunRay) + select(0u, 1u, needLocalRay);
  let baseRay = atomicAdd(&gi_sc_counters[0], totalNeed);
  var firstBounceRay = GI_SC_SENTINEL;
  var bounceCount = 0u;
  if baseRay < GI_SC_MAX_RAYS {
    let avail = min(totalNeed, GI_SC_MAX_RAYS - baseRay);
    bounceCount = min(kRays, avail);
    firstBounceRay = baseRay;
    let cellBase = gi_clf_edge_seed(cellKey);
    var written=0u;
    for (var k = 0u; k < kRays&&written<bounceCount; k++) {
      let rawSeq = gi_clf_edge_seq(cellIndex,gi_sc_frame_control.frameIndex,kRays,k);
      let xi0 = fract(cellBase + f32(rawSeq) * vec2f(0.7548776662, 0.5698402910));
      var bDir:vec3f;var exactOnMiss=true;
      if broadMode&&(paidDirect||partialDirect){
        let edge=gi_clf_edge_proposal(cellIndex,geometry.normal,xi0);
        bDir=edge.direction;
        // One true unguided source-publication opportunity, then exact same
        // ray on the retained sequence. Multi-ray and changing guided proposals
        // never replace an unknown direction with an easier random sample.
        exactOnMiss=kRays!=1u||edge.guided||gi_clf_edge_requires_precise(cellIndex);
      }else{bDir=gi_sc_cosine_sample(geometry.normal,xi0);}
      let bin = gi_sc_dir_bin64(bDir);
      atomicAdd(&gi_sc_counters[4u + bin], 1u);
      gi_sc_rays[baseRay + written] = GiScSplitRay(origin, (bin<<2u)|(i<<8u)|select(0u,0x80000000u,exactOnMiss), bDir, 512.0);written++;
    }
    var curRay = baseRay + bounceCount;
    if needSunRay && curRay < GI_SC_MAX_RAYS {
      let sDir = normalize(sampledSolar);
      let bin = gi_sc_dir_bin64(sDir);
      atomicAdd(&gi_sc_counters[4u + bin], 1u);
      // M3 exact CWBVH-8 sun shadow origin: 3-8 mm normal bias (eliminates 1.3-2.0 cm VSM/rayBias shadow creep)
      // + R2 tangential cell-footprint jitter clamped to <= 4.2 cm (< 5 cm thin wall) inside the cell's own voxel
      // so roof/overhang shadow edges converge to exact geometric lit fraction with zero frozen-birth-point bias.
      var sunOrigin = origin;
      if useExactCwbvhSun&&!finiteDisk&&!partialDirect {
        let sCell = gi_surface_cache_cell_size(cellDist);
        let sunBias = clamp(0.003 + 0.0002 * cellDist, 0.003, 0.008);
        let sUp = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(geometry.normal.z) > 0.99);
        let sT = normalize(cross(sUp, geometry.normal));
        let sB = cross(geometry.normal, sT);
        let sSeq = (gi_sc_frame_control.frameIndex + 17u) & 0x3fffffu;
        let sXi = fract(cellBase + f32(sSeq) * vec2f(0.7548776662, 0.5698402910)) - vec2f(0.5);
        // M3 exact CWBVH-8 sun shadow origin: 3-8 mm normal bias + R2 tangential cell-footprint jitter clamped to
        // <= 1.4 cm half-span (<= 2.8 cm full span < 4 cm stairs / 5 cm louvers / 8 cm ribs) so roof-overhang shadow
        // edges anti-alias cleanly without jittering sunlit wall corners or thin ribs into perpendicular walls.
        let jSpan = min(sCell * 0.45, 0.028);
        let cBase = floor(geometry.position / sCell) * sCell;
        let cMin = cBase + vec3f(0.002);
        let cMax = cBase + vec3f(sCell - 0.002);
        let candP = clamp(geometry.position + sT * (sXi.x * jSpan) + sB * (sXi.y * jSpan), cMin, cMax);
        let onPlane = candP - dot(candP - geometry.position, geometry.normal) * geometry.normal;
        sunOrigin = onPlane + geometry.normal * sunBias;
      }
      gi_sc_rays[curRay] = GiScSplitRay(sunOrigin, 1u | (bin << 2u) | (i << 8u), sDir, select(512.0,3.402823466e38,finiteDisk||partialDirect));
      sunRayIdx = curRay;
      curRay++;
    }
    if needLocalRay && curRay < GI_SC_MAX_RAYS {
      let bin = gi_sc_dir_bin64(chosenQueryDir);
      atomicAdd(&gi_sc_counters[4u + bin], 1u);
      gi_sc_rays[curRay] = GiScSplitRay(origin, 2u | (bin << 2u) | (i << 8u), chosenQueryDir, chosenMaxT);
      localRayIdx = curRay;
    }
  }

  if !broadMode&&!paidDirect{gi_clf_local_direction(cellIndex,chosenDir);}
  gi_sc_cell_direct[i] = GiScSplitCellDirect(
    vec4f(localIrradiance, sunFraction),
    vec4u(firstBounceRay, bounceCount, sunRayIdx, localRayIdx),
    vec4u(flags, diag, bitcast<u32>(cloudSunVis), cellIndex|select(0u,0x80000000u,surfaceActive)|select(0u,0x40000000u,partialDirect))
  );
}

@compute @workgroup_size(64)
fn gi_sc_split_sort_scatter(@builtin(global_invocation_id) id: vec3u) {
  let rayCount = atomicLoad(&gi_sc_counters[0]);
  if id.x >= rayCount { return; }
  let revertSplit = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 8u) != 0u;
  if revertSplit {
    gi_sc_sorted_indices[id.x] = id.x;
    return;
  }
  let bin = (gi_sc_rays[id.x].info >> 2u) & 63u;
  let dst = atomicAdd(&gi_sc_counters[68u + bin], 1u);
  if dst < rayCount {
    gi_sc_sorted_indices[dst] = id.x;
  }
}
`;
}

/** Shared deterministic hash + unbiased cosine-weighted hemisphere direction for M3 dynamic 1-bounce continuation. */
export function giDynamicBounceMathWgsl(): string {
  return /* wgsl */ `
fn gi_dyn_mix32(vIn: u32) -> u32 {
  var v = vIn;
  v ^= v >> 16u;
  v *= 0x7feb352du;
  v ^= v >> 15u;
  v *= 0x846ca68bu;
  v ^= v >> 16u;
  return v;
}

fn gi_dyn_cosine_sample(normal: vec3f, seed: u32) -> vec3f {
  let xi = vec2f(
    f32(gi_dyn_mix32(seed)) * (1.0 / 4294967295.0),
    f32(gi_dyn_mix32(seed ^ 0x9e3779b9u)) * (1.0 / 4294967295.0)
  );
  let r = sqrt(xi.x);
  let phi = 6.28318530718 * xi.y;
  let localZ = sqrt(max(0.0, 1.0 - xi.x));
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(normal.z) < 0.999);
  let tangent = normalize(cross(up, normal));
  let bitangent = cross(normal, tangent);
  return normalize(r * cos(phi) * tangent + r * sin(phi) * bitangent + localZ * normal);
}
`;
}

/** Shared unbiased local-light direct irradiance evaluator for M3 dynamic triangle hits (point/spot/rect/directional). */
export function giDynamicLocalLightEvalWgsl(
  groupIdx: number,
  uniformBinding: number,
  recordsBinding: number,
  dataBinding: number
): string {
  return /* wgsl */ `
${LIGHT_ATTENUATION_WGSL}

struct GiDynLightGridUniform {
  origin: vec4i,
  counts: vec4u,
}
struct GiDynLightRecord {
  posOrDirType: vec4f,
  colorRange: vec4f,
  spotDirCone: vec4f,
  penumbraRadius: vec4f,
}

@group(${groupIdx}) @binding(${uniformBinding}) var<uniform> gi_dyn_light_uniform: GiDynLightGridUniform;
@group(${groupIdx}) @binding(${recordsBinding}) var<storage, read> gi_dyn_light_records: array<GiDynLightRecord>;
@group(${groupIdx}) @binding(${dataBinding}) var<storage, read> gi_dyn_light_grid_data: array<u32>;

fn gi_dyn_eval_single_light(rec: GiDynLightRecord, pos: vec3f, normal: vec3f, xi: vec2f) -> vec3f {
  let ltype = (light_grid_decode_tag(rec.posOrDirType.w) & 3u);

  let authoredSmooth=light_grid_quadratic_smooth(&gi_dyn_light_grid_data,rec.posOrDirType.w);
  if(ltype<2u && authoredSmooth>0.0){
    let radius = max(rec.penumbraRadius.y, 0.0);
    let centerDistance = length(rec.posOrDirType.xyz - pos);
    let q = ee_sample_authored_sphere(pos, rec.posOrDirType.xyz, radius, xi);
    if (!q.valid) { return vec3f(0.0); }
    var value = light_finite_sphere_sample_incident(q, centerDistance, rec.colorRange.xyz, radius, rec.colorRange.w, authoredSmooth) * max(dot(normal, q.direction), 0.0);
    if (ltype == 1u) { value *= light_get_spot_attenuation(rec.spotDirCone.w, rec.penumbraRadius.x, dot(-q.direction, rec.spotDirCone.xyz)); }
    return value;
  }
  if (ltype == 2u) {
    let toLight = normalize(rec.posOrDirType.xyz);
    return rec.colorRange.xyz * max(dot(normal, toLight), 0.0);
  }
  if (ltype == 3u) {
    let dir = rec.spotDirCone.xyz;
    let twoSided = rec.spotDirCone.w < 0.0;
    let halfW = abs(rec.spotDirCone.w);
    let halfH = rec.penumbraRadius.w;
    let right = rec.penumbraRadius.xyz;
    let up = cross(dir, right);
    let toPoint = pos - rec.posOrDirType.xyz;
    if (!twoSided && dot(toPoint, dir) <= 0.0) { return vec3f(0.0); }
    let range = rec.colorRange.w;
    var rangeWin = 1.0;
    if (range > 0.0 && range < 1.0e18) {
      let cu = clamp(dot(toPoint, right), -halfW, halfW);
      let cv = clamp(dot(toPoint, up), -halfH, halfH);
      let closest = rec.posOrDirType.xyz + right * cu + up * cv;
      let distToRect = length(closest - pos);
      if (distToRect >= range) { return vec3f(0.0); }
      let ratio = distToRect / range;
      let r2 = ratio * ratio;
      let win = max(1.0 - r2 * r2, 0.0);
      rangeWin = win * win;
    }
    let samplePos = rec.posOrDirType.xyz + right * ((xi.x * 2.0 - 1.0) * halfW) + up * ((xi.y * 2.0 - 1.0) * halfH);
    let delta = samplePos - pos;
    let dist2 = dot(delta, delta);
    if (dist2 <= 1e-6) { return vec3f(0.0); }
    let toLight = delta * inverseSqrt(dist2);
    let ndl = max(dot(normal, toLight), 0.0);
    if (ndl <= 0.0) { return vec3f(0.0); }
    let rawCosL = dot(-toLight, dir);
    let cosL = select(max(rawCosL, 0.0), abs(rawCosL), twoSided);
    if (cosL <= 0.0) { return vec3f(0.0); }
    let sides = select(1.0, 2.0, twoSided);
    if(light_grid_has_authored_sky(rec.posOrDirType.w)){
      let le=light_grid_authored_sky_le(&gi_dyn_light_grid_data,rec.posOrDirType.w,-toLight,dir);
      return le*(4.0*halfW*halfH*cosL*ndl*rangeWin*light_quadratic_smooth_factor(dist2,light_grid_quadratic_smooth(&gi_dyn_light_grid_data,rec.posOrDirType.w))/dist2);
    }
    return rec.colorRange.xyz * ((cosL * ndl * rangeWin * light_quadratic_smooth_factor(dist2, light_grid_quadratic_smooth(&gi_dyn_light_grid_data, rec.posOrDirType.w))) / (3.14159265359 * sides * max(dist2, 0.04)));
  }
  let delta = rec.posOrDirType.xyz - pos;
  let dist2 = dot(delta, delta);
  if (dist2 <= 1e-6) { return vec3f(0.0); }
  let dist = sqrt(dist2);
  let range = rec.colorRange.w;
  let radius = max(rec.penumbraRadius.y, 0.0);
  let cutoff = select(0.0, range, range > 0.0 && range < 1.0e18);
  if (cutoff > 0.0 && dist >= radius + cutoff) { return vec3f(0.0); }
  let toLight = delta / dist;
  let ndl = max(dot(normal, toLight), 0.0);
  if (ndl <= 0.0) { return vec3f(0.0); }
  var atten = light_sphere_distance_attenuation(dist, radius, cutoff);
  if (ltype == 1u) {
    atten *= light_get_sphere_spot_attenuation(rec.spotDirCone.w, rec.penumbraRadius.x, dot(-toLight, rec.spotDirCone.xyz), radius / max(dist, max(radius, 1e-2)));
  }
  return rec.colorRange.xyz * (atten * ndl);
}

struct GiDynLocalIncident { irradiance:vec3f, qualified:bool }
fn gi_dyn_eval_local_irradiance(pos: vec3f, normal: vec3f, seed: u32) -> GiDynLocalIncident {
  let totalLights = gi_dyn_light_uniform.counts.x;
  if (totalLights == 0u || arrayLength(&gi_dyn_light_records) == 0u) {
    return GiDynLocalIncident(vec3f(0.0),totalLights==0u);
  }
  let dim = max(gi_dyn_light_uniform.counts.w, 1u);
  let slots = dim * dim * dim;
  let kLight = gi_dyn_light_uniform.counts.z;
  let globalCount = gi_dyn_light_uniform.counts.y;
  let globalTailCount = light_grid_global_tail_count(gi_dyn_light_uniform.origin.w);
  let tailMetaBase = 64u + slots * (1u + kLight);
  let tailPoolBase = tailMetaBase + slots * 2u;
  let halfDim = i32(dim / 2u);
  let cCoord = vec3i(floor(pos / 3.5));
  let deltaC = cCoord - gi_dyn_light_uniform.origin.xyz;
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
    if (64u + pageSlot < arrayLength(&gi_dyn_light_grid_data)) {
      pageCount = gi_dyn_light_grid_data[64u + pageSlot];
      if (tailMetaBase + pageSlot * 2u + 1u < arrayLength(&gi_dyn_light_grid_data)) {
        pageTailOffset = gi_dyn_light_grid_data[tailMetaBase + pageSlot * 2u];
        pageTailCount = gi_dyn_light_grid_data[tailMetaBase + pageSlot * 2u + 1u];
      }
    }
  }
  let topTotal = select(light_grid_full_slots(totalLights), pageCount + globalCount, indexed);
  let tailTotal = select(0u, pageTailCount + globalTailCount, indexed);
  var irr = vec3f(0.0);
  var qualified = true;
  var rng = seed ^ 0x517cc1b7u;
  if (topTotal > 0u) {
    let draws = min(topTotal, 8u);
    let scale = f32(topTotal) / f32(draws);
    for (var m = 0u; m < draws; m++) {
      rng = gi_dyn_mix32(rng + m * 1013u);
      var lightIdx = light_grid_full_pick(m, topTotal, draws, rng);
      if indexed {
        let pick = select(rng % topTotal, m, topTotal <= draws);
        let dataIdx = select(pick - pageCount, 64u + slots + pageSlot * kLight + pick, pick < pageCount);
        if dataIdx >= arrayLength(&gi_dyn_light_grid_data) { qualified = false; continue; }
        lightIdx = gi_dyn_light_grid_data[dataIdx];
      }
      if lightIdx < totalLights {
        if (lightIdx < arrayLength(&gi_dyn_light_records)) {
          let xi = vec2f(
            f32(gi_dyn_mix32(rng ^ 0x68bc21ebu)) * (1.0 / 4294967295.0),
            f32(gi_dyn_mix32(rng ^ 0x02e5be93u)) * (1.0 / 4294967295.0)
          );
          let source=gi_dyn_light_records[lightIdx];
          let rgb=gi_dyn_eval_single_light(source,pos,normal,xi)*scale;
          // No current exact visibility payload is available in this shade-only route.
          // A positive shadow-casting source cannot be authorized unshadowed.
          if any(rgb>vec3f(0.0)) && light_grid_casts_shadow(source.posOrDirType.w){qualified=false;}
          irr+=rgb;
        }
      }
    }
  }
  if (tailTotal > 0u) {
    rng = gi_dyn_mix32(rng + 4099u);
    let pick = rng % tailTotal;
    let dataIdx = select(tailPoolBase + (pick - pageTailCount), tailPoolBase + pageTailOffset + pick, pick < pageTailCount);
    if (dataIdx < arrayLength(&gi_dyn_light_grid_data)) {
      let lightIdx = gi_dyn_light_grid_data[dataIdx];
      if (lightIdx < arrayLength(&gi_dyn_light_records)) {
        let xi = vec2f(
          f32(gi_dyn_mix32(rng ^ 0x2c1b3c6du)) * (1.0 / 4294967295.0),
          f32(gi_dyn_mix32(rng ^ 0x9e3779b9u)) * (1.0 / 4294967295.0)
        );
        let source=gi_dyn_light_records[lightIdx];
        let rgb=gi_dyn_eval_single_light(source,pos,normal,xi)*f32(tailTotal);
        if any(rgb>vec3f(0.0)) && light_grid_casts_shadow(source.posOrDirType.w){qualified=false;}
        irr+=rgb;
      }
    }
  }
  return GiDynLocalIncident(max(irr,vec3f(0.0)),qualified);
}
`;
}

/**
 * Stage 2 module: `gi_sc_split_cwbvh8_trace`.
 * Pure Merged-CWBVH-8 traversal over 64-bin sorted cache rays (2 bind groups, 15 SBs <= 16, 3.5 KiB LDS, ~44 VGPRs).
 */
export function giSurfaceCacheSplitCwbvh8TraceWgsl(replay:boolean|null=null,withWpo=false,canonicalFirst=false,currentFieldWgsl="",atlasRaw=false,cardRoute=false): string {
  if(atlasRaw){if(!canonicalFirst||replay!==null)throw Error("atlas raw requires canonical source");return /* wgsl */`
${SPLIT_COMMON_STRUCTS_WGSL}
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<storage,read> rays:array<GiScSplitRay>;
@group(0) @binding(1) var<storage,read> sorted:array<u32>;
@group(0) @binding(2) var<storage,read> counts:array<u32>;
@group(0) @binding(3) var<storage,read_write> hits:array<GiScSplitHit>;
@group(0) @binding(6) var<storage,read_write> gi_primary_facts:array<u32>;
@group(0) @binding(8) var<storage,read_write> gi_primary_rays:array<GiSceneRay>;
@group(0) @binding(9) var<storage,read> gi_primary_residual:array<u32>;
${giCompactFactArenaWgsl("gi_primary_facts",true)}
${giCwbvh8RefractTraceCore8InlineWgsl(64,1,undefined,true,withWpo,false,false,1,true)}
${GI_SOURCE_EXACT_TAG_WGSL}
@compute @workgroup_size(64) fn gi_sc_split_cwbvh8_trace(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 let compact=arrayLength(&gi_primary_residual)>4u;
 let routeAt=4u+${GI_WORLD_CARD_RESIDUAL_WORDS}u*id.x;
 if compact&&(id.x>=gi_primary_residual[3]||routeAt+4u>=arrayLength(&gi_primary_residual)){return;}
 if !compact&&(id.x>=counts[0]||id.x>=arrayLength(&sorted)){return;}
 let lane=select(sorted[min(id.x,arrayLength(&sorted)-1u)],gi_primary_residual[min(routeAt,arrayLength(&gi_primary_residual)-1u)],compact);
 if lane>=counts[0]||lane>=arrayLength(&rays)||lane>=arrayLength(&hits){return;}
 let ray=rays[lane];let opaque= ${GI_CWBVH8_MASK_OPAQUE}u|${GI_CWBVH8_MASK_ALPHA_OMM}u;
 let shadow=(ray.info&3u)!=0u;let mask=opaque|select(${GI_CWBVH8_MASK_TRANSPARENT_TINT}u,0u,shadow);
 var sourceFilter=select(0xffffffffu,gi_primary_residual[min(routeAt+1u,arrayLength(&gi_primary_residual)-1u)],compact&&!shadow);
 var low=select(select(0.0,.004,shadow),bitcast<f32>(gi_primary_residual[min(routeAt+2u,arrayLength(&gi_primary_residual)-1u)]),sourceFilter!=0xffffffffu);
 var high=select(ray.tMax,bitcast<f32>(gi_primary_residual[min(routeAt+3u,arrayLength(&gi_primary_residual)-1u)]),sourceFilter!=0xffffffffu);
 let actualTriangle=select(0xffffffffu,gi_primary_residual[min(routeAt+4u,arrayLength(&gi_primary_residual)-1u)],compact&&!shadow);
 var q:RfrQueryResult;
 if sourceFilter!=0xffffffffu&&actualTriangle!=0xffffffffu{
   q=gi_rfr_addressed_triangle(ray.origin,ray.dir,low,high,sourceFilter,actualTriangle);
 }
 var direct=sourceFilter!=0xffffffffu&&actualTriangle!=0xffffffffu&&q.status==RFR_QUERY_HIT;
 loop{
   if direct{
     direct=false;let f=gi_rfr_canonical_fact(q);
     if f.identity.x==1u&&f.identity.y==sourceFilter{break;}
   }
   q=rfr_trace_with_alpha_candidate(ray.origin,ray.dir,low,high,mask,sourceFilter,false,shadow,shadow,lid,vec3u(0));
   if sourceFilter==0xffffffffu{break;}
   let localFact=gi_rfr_canonical_fact(q);
   if q.status==RFR_QUERY_HIT&&localFact.identity.x==1u&&localFact.identity.y==sourceFilter{break;}
   sourceFilter=0xffffffffu;low=select(0.0,.004,shadow);high=ray.tMax;
 }
 var hit=gi_rfr_canonical_hit(q,ray.dir,shadow);var out:GiScSplitHit;
 if shadow{out.info.x=select(select(0u,3u,hit.escaped),1u,hit.hit);hits[lane]=out;return;}
 let cap=gi_compact_hit_capacity();if lane>=cap||lane>=arrayLength(&gi_primary_rays){hits[lane]=out;return;}
 let fact=gi_rfr_canonical_fact(q);
 gi_primary_rays[lane]=GiSceneRay(vec4f(ray.origin,0.0),vec4f(ray.dir,ray.tMax),vec4u(4u,11u,bitcast<u32>(-1.0),0u));
 gi_compact_fact_store_raw(lane,cap,fact);
 let ng=select(-hit.worldGeomNormal,hit.worldGeomNormal,dot(hit.worldGeomNormal,-ray.dir)>0.0);
 let ns=select(-hit.worldNormal,hit.worldNormal,dot(hit.worldNormal,ng)>0.0);
 gi_compact_fact_store_raw_normals(lane,cap,select(vec3f(0),ng,hit.hit&&fact.identity.x==1u),pack2x16snorm(gi_sc_oct_encode(ns)));

 if q.status==RFR_QUERY_HIT&&fact.identity.x!=1u{hit.hit=false;hit.escaped=false;}
 if hit.hit{
   let flags=shi_inst_flags(hit.ordinal);let transparent=(flags&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u;
   if transparent{
     out.info=vec4u(0u,hit.matSlot,bitcast<u32>(hit.hitT),hit.origTriIdx);
     out.surf=vec4u(hit.ordinal,u32((flags&${GPU_INSTANCE_FLAGS.AuthoredEmitterPlacement}u)!=0u),0u,0x474c4153u);
   }else if hit.frontFacing&&hit.matSlot<shi_optics_count(){
     let tag=shi_load_optics(hit.matSlot).optMeta.y;
     out.info=vec4u(0u,hit.matSlot,bitcast<u32>(hit.hitT),hit.origTriIdx);
     out.surf=vec4u(hit.ordinal,select(0u,tag,gi_source_requires_exact_tag(tag)),0u,select(${GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG}u,${GI_F90_DEFERRED_TAG}u,gi_source_requires_exact_tag(tag)));
   }
 }else if hit.escaped{out.info.x=3u;}
 hits[lane]=out;
}
`;}
  return /* wgsl */ `
${SPLIT_COMMON_STRUCTS_WGSL}
${giDynamicBounceMathWgsl()}

struct GiScWorldSun {
  sunDirection: vec4f,
  sunIrradiance: vec4f,
  referenceCamera: vec4f,
}

@group(0) @binding(0) var<storage, read> gi_sc_rays: array<GiScSplitRay>;
@group(0) @binding(1) var<storage, read> gi_sc_sorted_indices: array<u32>;
@group(0) @binding(2) var<storage, read> gi_sc_counters: array<u32>;
@group(0) @binding(3) var<storage, read_write> gi_sc_hits: array<GiScSplitHit>;
@group(0) @binding(4) var<storage, read> gi_dynamic_mask: array<u32>;
@group(0) @binding(5) var<uniform> gi_sc_world_sun: GiScWorldSun;
${cardRoute?"@group(0) @binding(9) var<storage,read> gi_primary_residual:array<u32>;":""}


${canonicalFirst?`${GI_SCENE_RAY_WGSL}
@group(0) @binding(6) var<storage,read_write> gi_primary_facts:array<u32>;
@group(0) @binding(8) var<storage,read_write> gi_primary_rays:array<GiSceneRay>;
${giCompactFactArenaWgsl("gi_primary_facts",true)}`:""}
${replay===null&&!canonicalFirst?giCwbvh8RefractTraceInlineWgsl(64, 1, true, 10, { leanOpaque: true, needGeoAttrs: false, allowAnyHit: true, withWpo }):giCwbvh8RefractTraceCore8InlineWgsl(64,1,undefined,canonicalFirst,withWpo,false,false,1,canonicalFirst)}
${replay===null?"":giInlineShadowAlphaReplayWgsl(replay,3)+authoredDirectionalSkyWgsl("unused",true)+/* wgsl */`
fn gi_sc_authored_base(slot:u32)->u32{
 for(var i=0u;i<shi_core_cfg.offsets2.w;i++){
  let at=shi_core_cfg.offsets2.z+i*${AUTHORED_MATERIAL_PROFILE_WORDS}u;
  if(shi_core_meta[at]==slot){return at+1u;}
 }
 return 0xffffffffu;
}
`}

${GI_SOURCE_EXACT_TAG_WGSL}
${currentFieldWgsl}
@compute @workgroup_size(64)
fn gi_sc_split_cwbvh8_trace(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let workIndex=${replay===null?"id.x":"replay_begin(id.x)"};
  let rayCount = gi_sc_counters[0];
  ${cardRoute?`let compact=arrayLength(&gi_primary_residual)>4u;
  if compact&&(workIndex>=gi_primary_residual[3]||4u+${GI_WORLD_CARD_RESIDUAL_WORDS}u*workIndex+4u>=arrayLength(&gi_primary_residual)){return;}`:'let compact=false;'}
  if !compact&&(workIndex >= rayCount || workIndex >= arrayLength(&gi_sc_sorted_indices)) {
    return;
  }
  let origIdx = ${cardRoute?`select(gi_sc_sorted_indices[min(workIndex,arrayLength(&gi_sc_sorted_indices)-1u)],gi_primary_residual[min(4u+${GI_WORLD_CARD_RESIDUAL_WORDS}u*workIndex,arrayLength(&gi_primary_residual)-1u)],compact)`:"gi_sc_sorted_indices[workIndex]"};
  if origIdx >= arrayLength(&gi_sc_rays) || origIdx >= arrayLength(&gi_sc_hits) {
    return;
  }
  let ray = gi_sc_rays[origIdx];
  let rayKind = ray.info & 3u;
  let rayMask = ${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u;
  var out: GiScSplitHit;
  out.info = vec4u(0u);
  out.surf = vec4u(0u);
  var waiting=false;

  // Single rfr_trace_ray call site (zero DXC multi-inlining compile stall / VGPR bloat):
  // step 0 = bounce closest-hit (rayKind == 0) OR shadow early-exit any-hit (rayKind != 0);
  // static hits: optional step 1 thin-wall T-junction guard, then break (0 extra cost on static scenes);
  // dynamic hits: optional step 1 sun shadow ray + 1-bounce cosine-weighted indirect continuation ray
  //               (packs dSunVis bit 0 + indKind bits 1..2 + f16(indT) bits 16..31 in out.surf.w, oct16(indN) in out.info.w).
  let revertEnergyTrace = (bitcast<u32>(gi_sc_world_sun.sunDirection.w) & 1u) != 0u;
  var curRo = ray.origin;
  var curRd = ray.dir;
  var curTMax = ray.tMax;
  var isAnyHit = rayKind != 0u;
  var stepIsWallCheck = false;
  var dynPhase = 0u; // 1u = sun shadow ray, 2u = 1-bounce indirect continuation ray
  var savedHitP = vec3f(0.0);
  var savedHitN = vec3f(0.0, 1.0, 0.0);
  var dynBounceDir = vec3f(0.0, 1.0, 0.0);
  var savedS = ${GI_SURFACE_CACHE_S0};
  for (var step = 0u; step < 3u; step++) {
    let curTMin = select(0.004, 0.0005, stepIsWallCheck);
    // The tangent guard is geometric visibility, even for non-shadow-casting surfaces.
    // Only the direct sun shadow query restricts the scene to authored shadow casters.
    let requireShadowCaster = isAnyHit && !stepIsWallCheck;
    let curMask=rayMask|select(0u,${GI_CWBVH8_MASK_TRANSPARENT_TINT}u,!isAnyHit);
    ${replay===null?(canonicalFirst?`let q=rfr_trace_with_alpha_candidate(curRo,curRd,curTMin,curTMax,curMask,0xffffffffu,false,isAnyHit,requireShadowCaster,lid,vec3u(0));
      var hit=gi_rfr_canonical_hit(q,curRd,isAnyHit);
      var fact:GiSceneHitFact;
      if step==0u&&rayKind==0u{
        let cap=gi_compact_hit_capacity();
        if origIdx<arrayLength(&gi_primary_rays)&&origIdx<cap{
          fact=gi_rfr_canonical_fact(q);
          gi_primary_rays[origIdx]=GiSceneRay(vec4f(curRo,curTMin),vec4f(curRd,curTMax),vec4u(4u,11u,bitcast<u32>(-1.0),0u));
          gi_compact_fact_store_raw(origIdx,cap,fact);
          if q.status==RFR_QUERY_HIT&&fact.identity.x!=1u{hit.hit=false;hit.escaped=false;}
        }else{hit.hit=false;hit.escaped=false;}
      }`:`let hit = rfr_trace_ray(curRo, curRd, curTMin, curTMax, curMask, 0xffffffffu, false, isAnyHit, requireShadowCaster, lid);`):`let exact=replay_query(id.x,workIndex,step,curRo,curRd,curTMin,curTMax,curMask,isAnyHit,requireShadowCaster,0.0,lid);let hit=exact.hit;waiting=exact.waiting;`}
    // An unresolved follow-up cannot qualify the original bounce, wall guard, or direct visibility.
    if !hit.hit && !hit.escaped { out.info=vec4u(0u); out.surf=vec4u(0u); break; }
    if step!=0u&&!isAnyHit&&hit.hit&&(${replay===null&&!canonicalFirst?"shi_instances[hit.ordinal].flags":"shi_inst_flags(hit.ordinal)"}&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u{out.info=vec4u(0u);out.surf=vec4u(0u);break;}
    if step == 0u {
      if rayKind == 0u {
        if hit.hit {
          // Reject single-sided backface hits (!hit.frontFacing): prevents inside-out SurfaceCache cells
          // inside closed walls/spheres while preserving double-sided foliage/cloth via hit.frontFacing.
          let sourceFlags=${replay===null&&!canonicalFirst?"shi_instances[hit.ordinal].flags":"shi_inst_flags(hit.ordinal)"};
          let isTransparent=(sourceFlags&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u;
          if !hit.frontFacing&&!isTransparent {break;}
          ${replay===null?"":/* wgsl */`
          let profileBase=gi_sc_authored_base(hit.matSlot);
          if(profileBase!=0xffffffffu){
            // A pure authored transparent-front / emissive-back closure. Its
            // actual ray direction and oriented geometry are known here, not
            // reconstructed from a camera or cached birth sample.
            let n=hit.worldGeomNormal;
            let front=select(0.0,1.0,dot(n,ray.dir)<0.0);
            let le=ee_authored_sky_le(&shi_core_meta,profileBase,-ray.dir,n,front);
            let bound=(shi_inst_flags(hit.ordinal)&${GPU_INSTANCE_FLAGS.AuthoredEmitterPlacement}u)!=0u;
            out.info=vec4u(1u|(hit.matSlot<<2u),0u,bitcast<u32>(hit.hitT),hit.origTriIdx);
            out.surf=vec4u(bitcast<vec3u>(le),2u|select(0u,4u,bound));
            break;
          }
          `}
          if isTransparent{
            out.info=vec4u(0u,hit.matSlot,bitcast<u32>(hit.hitT),hit.origTriIdx);
            out.surf=vec4u(hit.ordinal,u32((sourceFlags&${GPU_INSTANCE_FLAGS.AuthoredEmitterPlacement}u)!=0u),0u,0x474c4153u);
            break;
          }
          if ((bitcast<u32>(gi_sc_world_sun.sunDirection.w)&608u)!=0u${atlasRaw?"||true":""})&&hit.matSlot<${replay===null&&!canonicalFirst?"arrayLength(&shi_optics)":"shi_optics_count()"}{
            let sourceTag=${replay===null&&!canonicalFirst?"shi_optics[hit.matSlot]":"shi_load_optics(hit.matSlot)"}.optMeta.y;
            ${currentFieldWgsl?`if gi_source_eon_field_tag(sourceTag){
            // EON's actual Native closure consumes the same incident field;
            // no sampled donor material or second full-source dispatch.
            out.info=vec4u(0u,hit.matSlot,bitcast<u32>(hit.hitT),hit.origTriIdx);
            out.surf=vec4u(hit.ordinal,0u,0u,${GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG}u);break;
          }`:""}
            if gi_source_requires_exact_tag(sourceTag){
              out.info=vec4u(0u,hit.matSlot,bitcast<u32>(hit.hitT),hit.origTriIdx);
              out.surf=vec4u(hit.ordinal,sourceTag,0u,${GI_F90_DEFERRED_TAG}u);break;
            }
            if (bitcast<u32>(gi_sc_world_sun.sunDirection.w)&576u)!=0u${atlasRaw?"||true":""}{
              out.info=vec4u(0u,hit.matSlot,bitcast<u32>(hit.hitT),hit.origTriIdx);
              out.surf=vec4u(hit.ordinal,0u,0u,${GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG}u);break;
            }
          }
          if (bitcast<u32>(gi_sc_world_sun.sunDirection.w)&512u)!=0u{break;}
          let hitN = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, ray.dir) > 0.0);
          ${currentFieldWgsl?`// Current canonical hit is the actual ordinary source. Its
          // outgoing field owns local Lo; the original ray segment still
          // integrates its one real medium interval in the producer.
          let identityFact=fact;
          let point=ray.origin+ray.dir*hit.hitT;
          if gi_clf_coarse_atlas_enabled()&&gi_clf_coarse_surface_eligible(identityFact.identity){
            out.info=vec4u(0u,hit.matSlot,bitcast<u32>(hit.hitT),hit.origTriIdx);out.surf=vec4u(hit.ordinal,0u,0u,${GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG}u);break;
          }
          let seed=gi_current_source_solver_seed(point,hitN,-ray.dir,identityFact.identity,identityFact.geometry,gi_current_lighting_field_lease(),clamp(.12+.02*hit.hitT,.12,.45));
          if seed.w>0.0&&all(seed.xyz>=vec3f(0.0))&&all(seed.xyz<=vec3f(3.402823466e38)){
            out.info=vec4u(1u|(hit.matSlot<<2u),pack2x16snorm(gi_sc_oct_encode(hitN)),bitcast<u32>(hit.hitT),u32(seed.w));
            out.surf=vec4u(bitcast<vec3u>(seed.xyz),${GI_CURRENT_FIELD_ENDPOINT_TAG}u);break;
          }
          // A real static source miss belongs to this exact source, not the
          // old anonymous cell-center/wall-check owner. Retain the original
          // compact fact; the sole world shade nominates it for actual birth.
          if seed.w==0.0&&dot(hitN,-ray.dir)>.15&&(identityFact.work.y&0x80000000u)!=0u&&identityFact.identity.x==1u&&
             identityFact.geometry.x!=0u&&identityFact.geometry.y!=0u&&
             (identityFact.identity.w&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster|GPU_INSTANCE_FLAGS.AuthoredSourceHeight}u)==0u{
             if (ray.info&0x80000000u)!=0u{
               out.info=vec4u(0u,hit.matSlot,bitcast<u32>(hit.hitT),hit.origTriIdx);
               out.surf=vec4u(hit.ordinal,0u,0u,${GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG}u);break;
             }
             out.info=vec4u(1u|(hit.matSlot<<2u),pack2x16snorm(gi_sc_oct_encode(hitN)),bitcast<u32>(hit.hitT),hit.origTriIdx);
             out.surf=vec4u(0u,0u,0u,${GI_CURRENT_SOURCE_DEMAND_TAG}u);break;
          }
           // Actual directional/complex/nonstationary/cold source that cannot
           // support the shared low-frequency field belongs to the single
           // physical residual. Do not invent a same-material anonymous donor,
           // perform a second dynamic-light/bounce owner, or trace geometry again.
           out.info=vec4u(0u,hit.matSlot,bitcast<u32>(hit.hitT),hit.origTriIdx);
           out.surf=vec4u(hit.ordinal,0u,0u,${GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG}u);break;`:""}
          let dynWord = hit.ordinal >> 5u;
          let isDynamic = dynWord < arrayLength(&gi_dynamic_mask) &&
            (gi_dynamic_mask[dynWord] & (1u << (hit.ordinal & 31u))) != 0u;
          let kind = select(1u, 2u, isDynamic);
          out.info = vec4u(
            kind | (hit.matSlot << 2u),
            pack2x16snorm(gi_sc_oct_encode(hitN)),
            bitcast<u32>(hit.hitT),
            0u
          );
          if isDynamic {
            if hit.matSlot < ${replay===null&&!canonicalFirst?"arrayLength(&shi_optics)":"shi_optics_count()"} {
              out.surf = ${replay===null&&!canonicalFirst?"shi_optics[hit.matSlot]":"shi_load_optics(hit.matSlot)"}.surfaceMeta;
            }
            let sourceIndependent=out.surf.w>>24u;
            out.surf.w=select(0u,sourceIndependent<<3u,sourceIndependent>=1u&&sourceIndependent<=3u)|select(0u,32u,sourceIndependent==255u&&out.surf.z==0u);
            if(sourceIndependent==3u){break;}
            savedHitP = ray.origin + ray.dir * hit.hitT;
            savedHitN = hitN;
            let dynSeed = (origIdx * 747796405u) ^
              bitcast<u32>(ray.dir.x) ^
              (bitcast<u32>(ray.dir.y) * 2654435761u) ^
              (bitcast<u32>(ray.dir.z) * 2246822519u);
            dynBounceDir = gi_dyn_cosine_sample(hitN, dynSeed);
            let sunDir = gi_sc_world_sun.sunDirection.xyz;
            let hasSun = any(gi_sc_world_sun.sunIrradiance.xyz > vec3f(0.0));
            if hasSun && dot(hitN, sunDir) > 0.0 {
              dynPhase = 1u;
              curRo = savedHitP + savedHitN * 0.015;
              curRd = sunDir;
              curTMax = 512.0;
              isAnyHit = true;
              continue;
            }
            dynPhase = 2u;
            curRo = savedHitP + savedHitN * 0.015;
            curRd = dynBounceDir;
            curTMax = 256.0;
            isAnyHit = false;
            continue;
          } else if !revertEnergyTrace {
            let hitP = ray.origin + ray.dir * hit.hitT + hitN * 0.001;
            let distCam = length(hitP - gi_sc_world_sun.referenceCamera.xyz);
            let lod = u32(clamp(floor(log2(max(distCam, ${GI_SURFACE_CACHE_D0}) / ${GI_SURFACE_CACHE_D0})), 0.0, 4.0));
            let s = ${GI_SURFACE_CACHE_S0} * exp2(f32(lod));
            let cellCenter = (floor(hitP / s) + vec3f(0.5)) * s;
            let toCenter = cellCenter - hitP;
            let tanToCenter = toCenter - dot(toCenter, hitN) * hitN;
            let tanLen = length(tanToCenter);
            if lod < 2u && tanLen > max(0.015, s * 0.04) {
              stepIsWallCheck = true;
              savedHitP = hitP;
              savedHitN = hitN;
              savedS = s;
              curRo = hitP + hitN * 0.012;
              curRd = tanToCenter / tanLen;
              curTMax = tanLen;
              // Any-hit short-circuits on the first thin-wall triangle inside tanLen (~2x faster than closest-hit);
              // escapeDir = -curRd points strictly away from the wall toward the open half of the surface.
              isAnyHit = true;
              continue;
            }
          }
        } else if hit.escaped {
          out.info = vec4u(3u, 0u, 0u, 0u);
        }
      } else {
        // R2.02: Never treat unresolved (!hit && !escaped) shadow rays as clear/lit (3u).
        out.info = vec4u(select(select(0u, 3u, hit.escaped), 1u, hit.hit), 0u, 0u, 0u);
      }
      break;
    } else if stepIsWallCheck {
      if hit.hit {
        let escapeDir = -curRd;
        let absE = abs(escapeDir);
        let pDivS = savedHitP / savedS;
        let fracP = pDivS - floor(pDivS);
        var eComp = escapeDir.z;
        var fAxis = fracP.z;
        if absE.x >= absE.y && absE.x >= absE.z {
          eComp = escapeDir.x;
          fAxis = fracP.x;
        } else if absE.y >= absE.z {
          eComp = escapeDir.y;
          fAxis = fracP.y;
        }
        let distToFace = select(fAxis, 1.0 - fAxis, eComp >= 0.0) * savedS / max(abs(eComp), 0.35);
        let shift = min(distToFace + 0.015, savedS * 0.95);
        let safeP = savedHitP + escapeDir * shift;
        out.surf = vec4u(bitcast<u32>(safeP.x), bitcast<u32>(safeP.y), bitcast<u32>(safeP.z), 1u);
      }
      break;
    } else if dynPhase == 1u {
      // R2.02: Only proven-escaped shadow rays grant sun visibility; unresolved stays unlit.
      if hit.escaped {
        out.surf.w |= 1u;
      }
      dynPhase = 2u;
      curRo = savedHitP + savedHitN * 0.015;
      curRd = dynBounceDir;
      curTMax = 256.0;
      isAnyHit = false;
      continue;
    } else {
      if hit.hit && hit.frontFacing {
        ${replay===null?"":/* wgsl */`if(gi_sc_authored_base(hit.matSlot)!=0xffffffffu){out.surf.w|=2u<<1u;break;}`}
        let indDynW = hit.ordinal >> 5u;
        let indIsDyn = indDynW < arrayLength(&gi_dynamic_mask) &&
          (gi_dynamic_mask[indDynW] & (1u << (hit.ordinal & 31u))) != 0u;
        if !indIsDyn {
          let indN = select(hit.worldNormal, -hit.worldNormal, dot(hit.worldNormal, dynBounceDir) > 0.0);
          out.info.w = pack2x16snorm(gi_sc_oct_encode(indN));
          let indTHalf = pack2x16float(vec2f(min(hit.hitT, 65000.0), 0.0)) & 0xffffu;
          out.surf.w |= (1u << 1u) | (indTHalf << 16u);
        }
      } else if hit.escaped {
        out.surf.w |= (3u << 1u);
      }
      break;
    }
  }
  gi_sc_hits[origIdx] = out;
  ${replay===null?"":"if !waiting { replay_end(id.x); }"}
}
`;
}

/**
 * Stage 3 module: `gi_sc_split_shade`.
 * Resolves exact CWBVH-8 hits against SHaRC 2.0, real dynamic surface materials (sun + local + 1-bounce indirect),
 * and sky environment, writing `gi_surface_cache_staging` for single-source-of-truth commit in `gi_surface_cache_apply`.
 */
export function giSurfaceCacheSplitShadeWgsl(physical: boolean,resolvedDynamicLocal=false,canonicalSources=false): string {
  return /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${SPLIT_COMMON_STRUCTS_WGSL}
${giDynamicBounceMathWgsl()}
${giDynamicLocalLightEvalWgsl(3, 12, 13, 14)}
${giWorldEnvironmentWgsl(physical)}

@group(0) @binding(0) var<storage, read> gi_sc_rays: array<GiScSplitRay>;
@group(0) @binding(1) var<storage, read> gi_sc_hits: array<GiScSplitHit>;
${resolvedDynamicLocal?"@group(0) @binding(4) var<storage,read> gi_sc_dynamic_local:array<vec4f>;":""}
${canonicalSources?`${GI_SCENE_RAY_WGSL}
@group(0) @binding(5) var<storage,read> gi_sc_source_facts:array<u32>;${giCompactFactArenaWgsl("gi_sc_source_facts")}`:""}
@group(0) @binding(2) var<storage, read> gi_sc_cell_direct: array<GiScSplitCellDirect>;
@group(0) @binding(3) var<uniform> gi_sc_frame_control: GiScSplitControl;

@group(3) @binding(1) var<storage, read> gi_sc_update_queue: array<u32>;
@group(3) @binding(8) var<storage, read_write> gi_sc_staging: array<vec4f>;

const GI_SC_QUEUE_FIX: u32 = ${GI_SURFACE_CACHE_QUEUE_FIX_BIT}u;
const GI_SC_SUN_VALID: u32 = 1u;
const GI_SC_SUN_VISIBLE: u32 = 2u;
const GI_SC_BOUNCE_VALID: u32 = 4u;
const GI_SC_SOURCE_INCIDENT_VALID:u32=32u;
const GI_SC_LOCAL_VALID: u32 = 8u;
const GI_SC_SUN_VSM: u32 = 16u;
const GI_SC_SENTINEL: u32 = 0xffffffffu;

fn gi_sc_budget_cap(raw: u32) -> u32 {
  let capRaw = raw & 0xffffu;
  return select(clamp(capRaw, ${GI_SURFACE_CACHE_U_CELLS_STEADY}u, ${GI_SURFACE_CACHE_U_CELLS_RESPONSE}u),
    ${GI_SURFACE_CACHE_U_CELLS}u, capRaw == 0u);
}

// Actual finite source proposal must occur in the current receiver page/tail
// or global list. A global unbounded record is guaranteed in one of its tiers.
fn gi_sc_partition_candidate_supported(ordinal:u32,pos:vec3f)->bool{
 let dim=gi_dyn_light_uniform.counts.w;let slots=dim*dim*dim;
 let k=gi_dyn_light_uniform.counts.z;let globalCount=gi_dyn_light_uniform.counts.y;
 let globalTail=light_grid_global_tail_count(gi_dyn_light_uniform.origin.w);
 let tailMeta=64u+slots*(1u+k);let tailBase=tailMeta+slots*2u;
 for(var i=0u;i<globalCount;i++){if(gi_dyn_light_grid_data[i]==ordinal){return true;}}
 for(var i=0u;i<globalTail;i++){if(gi_dyn_light_grid_data[tailBase+i]==ordinal){return true;}}
 let coord=vec3i(floor(pos/3.5));let h=i32(dim/2u);let d=coord-gi_dyn_light_uniform.origin.xyz;
 // The same full-record proposal owns direct samples outside the window.
 if(!all(d>=vec3i(-h))||!all(d<=vec3i(i32(dim)-1-h))){return ordinal<gi_dyn_light_uniform.counts.x;}
 let w=vec3u(((coord%vec3i(i32(dim)))+vec3i(i32(dim)))%vec3i(i32(dim)));
 let page=(w.z*dim+w.y)*dim+w.x;let count=gi_dyn_light_grid_data[64u+page];
 for(var i=0u;i<count;i++){if(gi_dyn_light_grid_data[64u+slots+page*k+i]==ordinal){return true;}}
 let off=gi_dyn_light_grid_data[tailMeta+page*2u];let n=gi_dyn_light_grid_data[tailMeta+page*2u+1u];
 for(var i=0u;i<n;i++){if(gi_dyn_light_grid_data[tailBase+off+i]==ordinal){return true;}}
 return false;
}
fn gi_sc_authored_partition_fraction(slot:u32,tri:u32,selectionPosition:vec3f,receiver:vec3f,normal:vec3f,hitP:vec3f)->f32{
 let ordinal=light_grid_authored_coverage_record(&gi_dyn_light_grid_data,gi_dyn_light_uniform.origin.w,slot,tri);
 if(ordinal>=gi_dyn_light_uniform.counts.x||!gi_sc_partition_candidate_supported(ordinal,selectionPosition)){return 0.0;}
 let rec=gi_dyn_light_records[ordinal];let delta=hitP-receiver;let dist2=dot(delta,delta);
 if(dist2<=1e-6||dot(normal,delta)<=0.0||dot(-delta,rec.spotDirCone.xyz)<=0.0){return 0.0;}
 let range=rec.colorRange.w;var window=1.0;
 if(range>0.0&&range<1e18){
  let dir=rec.spotDirCone.xyz;let right=rec.penumbraRadius.xyz;let up=cross(dir,right);
  let v=receiver-rec.posOrDirType.xyz;
  let closest=rec.posOrDirType.xyz+right*clamp(dot(v,right),-abs(rec.spotDirCone.w),abs(rec.spotDirCone.w))+up*clamp(dot(v,up),-rec.penumbraRadius.w,rec.penumbraRadius.w);
  let dist=length(closest-receiver);if(dist>=range){return 0.0;}let r=dist/range;let win=max(0.0,1.0-r*r*r*r);window=win*win;
 }
 return window*light_quadratic_smooth_factor(dist2,light_grid_quadratic_smooth(&gi_dyn_light_grid_data,rec.posOrDirType.w));
}

@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_sc_split_shade(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= gi_sc_budget_cap(gi_sc_frame_control.pad1) { return; }
  let cellIndex = gi_sc_update_queue[i];
  if cellIndex == GI_SC_SENTINEL {
    let dirTailIdx = ${GI_SURFACE_CACHE_U_CELLS_RESPONSE * 2}u + i;
    if dirTailIdx < arrayLength(&gi_sc_staging) {
      gi_sc_staging[dirTailIdx] = vec4f(0.0);
    }
    return;
  }

  let fBase=gi_clf_base(cellIndex);
  if (bitcast<u32>(gi_surface_cache_world.sunDirection.w)&64u)!=0u&&fBase!=0u&&(gi_surface_cache_geometry[fBase+27u]&2u)!=0u&&gi_surface_cache_geometry[fBase+26u]==gi_sc_frame_control.frameIndex{return;}
  let direct = gi_sc_cell_direct[i];
  var flags = direct.flagsDiag.x;
  var diag = direct.flagsDiag.y;
  let cloudSunVis = bitcast<f32>(direct.flagsDiag.z);
  var sunFraction = direct.localIrrSunFrac.w;
  var localIrradiance = direct.localIrrSunFrac.xyz;

  // 1. Resolve CWBVH-8 sun shadow ray (if VSM did not serve this cell).
  let sunRayIdx = direct.rayRanges.z;
  if sunRayIdx != GI_SC_SENTINEL && sunRayIdx < arrayLength(&gi_sc_hits) {
    let sunKind = gi_sc_hits[sunRayIdx].info.x & 3u;
    if sunKind == 1u {
      flags |= GI_SC_SUN_VALID;
    } else if sunKind == 3u {
      if cloudSunVis < 0.9999 {
        sunFraction = clamp(cloudSunVis, 0.0, 1.0);
        flags |= GI_SC_SUN_VALID | GI_SC_SUN_VSM;
      } else {
        flags |= GI_SC_SUN_VALID | GI_SC_SUN_VISIBLE;
      }
    }
  }

  // 2. Resolve CWBVH-8 local-light shadow ray.
  let localRayIdx = direct.rayRanges.w;
  if localRayIdx != GI_SC_SENTINEL && localRayIdx < arrayLength(&gi_sc_hits) {
    let locKind = gi_sc_hits[localRayIdx].info.x & 3u;
    if locKind == 3u {
      flags |= GI_SC_LOCAL_VALID;
    } else if locKind == 1u {
      flags |= GI_SC_LOCAL_VALID;
      localIrradiance = vec3f(0.0);
      diag |= ${GI_SURFACE_CACHE_DIAG.localBlocked}u;
    } else {
      flags &= ~GI_SC_LOCAL_VALID;
    }
  }

  // 3. Resolve CWBVH-8 cosine-hemisphere bounce rays.
  let firstBounce = direct.rayRanges.x;
  let bounceCount = direct.rayRanges.y;
  let rayControl = gi_sc_frame_control.pad2;
  let kRays = clamp(rayControl & 0xffu, 1u, 4u);
  let queueFixBounce = (gi_sc_frame_control.pad1 & GI_SC_QUEUE_FIX) != 0u;
  let worldFlags = bitcast<u32>(gi_surface_cache_world.sunDirection.w);
  let revertEnergy = (worldFlags & 1u) != 0u;
  let revertDynShading = (worldFlags & 4u) != 0u;
  let wasDirect = (atomicLoad(&gi_surface_cache_life[cellIndex]) & GI_SURFACE_CACHE_WAS_DIRECT_BIT) != 0u;
  let earlyConverge = ((rayControl >> 16u) & 0xffu) > 0u;

  var bounceSum = vec3f(0.0);
  var clfMomentX=vec3f(0);var clfMomentY=vec3f(0);var clfMomentZ=vec3f(0);
  var validRays = 0u;
  let paidDirect=(worldFlags&64u)!=0u&&(u32(gi_sc_staging[i*2u].x)&0x00400000u)!=0u;
  var mixed=paidDirect||(direct.flagsDiag.w&0x40000000u)!=0u||(worldFlags&64u)!=0u;
  var sourceIncomplete = false;
  var skyHotMask = 0u;
  var brightHotMask = 0u;
  let cellGeom = gi_surface_cache_read_geometry(cellIndex);
  let cellAxis = gi_surface_cache_axis(cellGeom.normal);
  let cellIndPrev = gi_surface_cache_read_indirect(cellIndex);
  let avgRayLum = dot(max(cellIndPrev.xyz, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) * (1.0 / GI_SURFACE_CACHE_PI);
  let brightThresh = max(avgRayLum * 2.5, 0.04);
  if firstBounce != GI_SC_SENTINEL {
    for (var k = 0u; k < bounceCount; k++) {
      let actualK=k;
      let rIdx = firstBounce + k;
      if rIdx >= arrayLength(&gi_sc_rays) || rIdx >= arrayLength(&gi_sc_hits) {
        continue;
      }
      let ray = gi_sc_rays[rIdx];
      let ch = gi_sc_hits[rIdx];
      let hKind = ch.info.x & 3u;
      // Single shared SHaRC + sky dispatch per ray (1x core, 1x bilinear_only, 1x irradiance, 1x gi_environment).
      var wantCore = false;
      var wantBil = false;
      var preferBil = false;
      var wantEnv = false;
      var clampRad = false;
      var qP = vec3f(0.0);
      var qN = vec3f(0.0, 1.0, 0.0);
      var qCreate = 0u;
      var qMask = GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT;
      var bilP = vec3f(0.0);
      var bilN = vec3f(0.0, 1.0, 0.0);
      var envO = ray.origin;
      var envD = ray.dir;
      var baseLo = vec3f(0.0);
      var bounceScale = vec3f(1.0);
      var requireReady = false;

      ${canonicalSources?`if hKind==1u&&ch.surf.w==${GI_CURRENT_SOURCE_DEMAND_TAG}u{
        let fact=gi_compact_fact_load(rIdx,gi_compact_hit_capacity());
        let p=ray.origin+ray.dir*fact.surface.x;
        let bary=vec4f(1.0-fact.surface.y-fact.surface.z,fact.surface.yz,fact.surface.w);
        let address=vec4u(fact.work.z,bitcast<u32>(fact.uvUnknown.w),fact.geometry.z,fact.work.x);
        if (fact.work.y&0x80000000u)!=0u&&fact.identity.z==(ch.info.x>>2u)&&fact.geometry.z==ch.info.w&&bitcast<u32>(fact.surface.x)==ch.info.z{
          _=gi_surface_cache_request_current_source(p,gi_sc_oct_decode(unpack2x16snorm(ch.info.y)),fact.identity,fact.geometry,bary,address);
        }
        // Retained-source birth/lighting is real dependency. The parent
        // cosine tuple stays incomplete, never normalized over survivors.
        if kRays==1u{_=gi_clf_edge_defer(cellIndex,gi_clf_edge_seq(cellIndex,gi_sc_frame_control.frameIndex,kRays,actualK));}
        sourceIncomplete=true;continue;
      }else`:""} if hKind==1u&&ch.surf.w==${GI_CURRENT_FIELD_ENDPOINT_TAG}u{
        // Actual canonical first-hit field Lo; medium prefix is still owed
        // and is integrated once at repair using the exact original hit t.
        baseLo=bitcast<vec3f>(ch.surf.xyz);mixed=true;
      }else if hKind==1u&&ch.surf.w==${GI_CURRENT_FIELD_OUTGOING_TAG}u{
        // Shared field terminal already contains the actual finite medium
        // prefix. Candidate provenance is never exact F90 or chart mass.
        baseLo=bitcast<vec3f>(ch.surf.xyz);mixed=true;
      }else if hKind==1u&&ch.surf.w==0x46533930u {
        // Actual shared source outgoing from this original physical ray.
        baseLo=bitcast<vec3f>(ch.surf.xyz);
      } else if hKind == 1u && (ch.surf.w&2u)!=0u {
        // A source hit is a terminal radiance sample, not a direction-independent
        // cache lookup. For a certified actual NEE proposal, retain only its
        // exact physical complement. Zero still counts in the original sample tuple.
        baseLo=bitcast<vec3f>(ch.surf.xyz);
        if((ch.surf.w&4u)!=0u&&(direct.flagsDiag.w&0x80000000u)!=0u){
          let hitP=ray.origin+ray.dir*bitcast<f32>(ch.info.z);
          let fraction=gi_sc_authored_partition_fraction(ch.info.x>>2u,ch.info.w,cellGeom.position,ray.origin,cellGeom.normal,hitP);
          baseLo*=1.0-fraction;
        }
      } else if hKind == 1u || hKind==2u {
        ${canonicalSources?`// Only actual typed source facts can complete a canonical
        // ordinary world edge. No donor material or anonymous cell owner.
        sourceIncomplete=true;continue;`:`if (worldFlags&576u)!=0u{sourceIncomplete=true;continue;}
        if hKind==1u{
        // Static triangle hit: exact surface point nudged 1 mm to the air side so faces on exact cell planes
        // (e.g. x = +-5.0 = +-40 * 0.125) never split 50/50 across two adjacent cell layers.
        // When step 1 detected a perpendicular thin wall between hitP and cellCenter, query the shifted
        // same-side point (ch.surf.xyz) with noCoarseFallback (bit 2) and skip cross-wall bilinear lookup.
        let hitT = bitcast<f32>(ch.info.z);
        let hitN = gi_sc_oct_decode(unpack2x16snorm(ch.info.y));
        let hitP = ray.origin + ray.dir * hitT + hitN * 0.001;
        let wallShifted = !revertEnergy && ch.surf.w != 0u;
        qP = select(hitP, bitcast<vec3f>(ch.surf.xyz), wallShifted);
        qN = hitN;
        qCreate = select(1u, select(0u, 1u, wasDirect || earlyConverge), queueFixBounce) | select(0u, 4u, wallShifted);
        qMask = select(GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT, GI_SURFACE_CACHE_QUERIED_BIT, queueFixBounce);
        wantCore = true;
        wantBil = revertEnergy;
        bilP = hitP;
        bilN = hitN;
        requireReady = true;
      } else if hKind == 2u {
        // Dynamic triangle hit: exact OpenPBR surfaceMeta + CWBVH-8 sun shadow + local lights + 1-bounce indirect.
        let hitT = bitcast<f32>(ch.info.z);
        let hitP = ray.origin + ray.dir * hitT;
        let hitN = gi_sc_oct_decode(unpack2x16snorm(ch.info.y));
        let sourceIndependent=(ch.surf.w>>3u)&3u;
        if(sourceIndependent==3u){sourceIncomplete=true;continue;}
        if !revertDynShading {
          let dAlb = unpack4x8unorm(ch.surf.x).rgb;
          let dEmissive = gi_sc_unpack_rgb9e5(ch.surf.y);
          let dSpec4 = unpack4x8unorm(ch.surf.z);
          let dF0 = dSpec4.rgb * dSpec4.rgb;
          let dRough = max(0.02, dSpec4.a * dSpec4.a);
          var sourceEnergy=0.0;
          if(sourceIndependent!=0u){sourceEnergy=ee_cache_independent_energy(sourceIndependent,dRough);}
          let dynMat = GiSurfaceCacheMaterialValue(dAlb,dEmissive,dF0,dRough,sourceIndependent,sourceEnergy,(ch.surf.w&32u)!=0u&&sourceIndependent==0u&&dSpec4.a==0.0&&all(dF0==vec3f(0.0)));
          let dynAlbedos = gi_surface_cache_eval_albedos(dynMat);
          let dNdotL = max(dot(hitN, gi_surface_cache_world.sunDirection.xyz), 0.0);
          let dSunVis = select(0.0, 1.0, (ch.surf.w & 1u) != 0u);
          var dSunLo = (dynAlbedos.directBounce / GI_SURFACE_CACHE_PI) * (gi_surface_cache_world.sunIrradiance.xyz * dSunVis * dNdotL);
          if(sourceIndependent!=0u){
            let q=cache_authored_independent_directional(sourceIndependent,dAlb,dF0,dRough,hitN,hitN,-ray.dir,gi_surface_cache_world.sunDirection.xyz);
            dSunLo=gi_surface_cache_world.sunIrradiance.xyz*dSunVis*(q.diffuse+q.specular);
          }
          let dynSeed = (rIdx * 747796405u) ^
            bitcast<u32>(ray.dir.x) ^
            (bitcast<u32>(ray.dir.y) * 2654435761u) ^
            (bitcast<u32>(ray.dir.z) * 2246822519u);
          ${resolvedDynamicLocal?"var localIncident=GiDynLocalIncident(vec3f(0.0),false);if rIdx<arrayLength(&gi_sc_dynamic_local){let q=gi_sc_dynamic_local[rIdx];localIncident=GiDynLocalIncident(q.rgb,q.w>=0.0);}":"let localIncident=gi_dyn_eval_local_irradiance(hitP,hitN,dynSeed);"}
          if any(dynAlbedos.directBounce>vec3f(0.0))&&!localIncident.qualified{sourceIncomplete=true;continue;}
          let dLocalLo=(dynAlbedos.directBounce/GI_SURFACE_CACHE_PI)*localIncident.irradiance;
          baseLo = dEmissive + dSunLo + dLocalLo;
          bounceScale = dynAlbedos.bounce;
          let indKind = (ch.surf.w >> 1u) & 3u;
          // A directional continuation is actual support, not a scalar
          // ambient substitute. Known zero bounce is exactly zero; positive
          // bounce with unresolved geometry/cache remains Unknown.
          if !any(bounceScale > vec3f(0.0)) {
            // No indirect contribution from this closure.
          } else if indKind == 1u {
            let indT = unpack2x16float(ch.surf.w >> 16u).x;
            let indN = gi_sc_oct_decode(unpack2x16snorm(ch.info.w));
            let wInd = gi_dyn_cosine_sample(hitN, dynSeed);
            let indP = hitP + hitN * 0.015 + wInd * indT + indN * 0.001;
            wantCore = true;
            qP = indP;
            qN = indN;
            wantBil = true;
            preferBil = true;
            bilP = indP;
            bilN = indN;
            clampRad = true;
            requireReady = true;
          } else if indKind == 3u {
            envO = hitP;
            envD = gi_dyn_cosine_sample(hitN, dynSeed);
            wantEnv = true;
          } else {
            // Missing, dynamic or authored-source continuation without its
            // actual full transport payload must not authorize a partial tuple.
            sourceIncomplete=true;continue;
          }
        } else {
          wantCore = true;
          qP = hitP;
          qN = hitN;
          wantBil = true;
          preferBil = true;
          requireReady = true;
          bilP = hitP;
          bilN = hitN;
        }
        }`}

      } else if hKind == 3u {
        wantEnv = true;
      }

      if hKind == 1u || hKind == 2u || hKind == 3u {
        var sampleLo = baseLo;
        var sampleValid = !requireReady;
        if wantEnv {
          let envL = gi_environment(envO, envD);
          sampleLo = select(baseLo + bounceScale * max(envL, vec3f(0.0)), envL, hKind == 3u);
        } ${canonicalSources?"":`else {
          var rad = GiWorldRadianceResult(vec3f(0.0), false);
          if wantCore {
            rad = gi_world_radiance_core(qP, qN, qCreate, qMask);
          }
          if wantBil && (preferBil || !rad.ready) {
            let bil = gi_world_radiance_bilinear_only(bilP,bilN);
            if bil.ready {
              rad = bil;
            }
          }
          if rad.ready {
            sampleLo = baseLo + bounceScale * select(rad.Lo, max(rad.Lo, vec3f(0.0)), clampRad);
            sampleValid = true;
          }
        }`}
        if sampleValid {
          if mixed&&actualK<kRays{
            let at=arrayLength(&gi_sc_staging)-11u*${GI_SURFACE_CACHE_U_CELLS_RESPONSE}u+i*11u+3u+actualK*2u;
            let approximateSource=hKind==1u&&ch.surf.w==${GI_CURRENT_FIELD_OUTGOING_TAG}u;
            let fieldEndpoint=hKind==1u&&ch.surf.w==${GI_CURRENT_FIELD_ENDPOINT_TAG}u;
            let fullSource=hKind==1u&&(ch.surf.w==0x46533930u||approximateSource);
            let marker=select(select(bitcast<f32>(ch.info.z),-1.0,hKind==3u),0.0,fullSource);
            gi_sc_staging[at]=vec4f(sampleLo,marker);
            gi_sc_staging[at+1u]=bitcast<vec4f>(vec4u(ch.info.y,select(ch.info.x>>2u,ch.info.w,fieldEndpoint||approximateSource),hKind,select(select(u32(fullSource),2u,approximateSource),3u,fieldEndpoint)));
          }
          validRays++;
          var sampleWeight=1.0;
          if (worldFlags&64u)!=0u&&(paidDirect||(direct.flagsDiag.w&0x40000000u)!=0u)&&actualK<kRays{
            let key=atomicLoad(&gi_surface_cache_keys[cellIndex]);
            let cellBase=gi_clf_edge_seed(key);
            let rawSeq=gi_clf_edge_seq(cellIndex,gi_sc_frame_control.frameIndex,kRays,actualK);
            let edge=gi_clf_edge_proposal(cellIndex,cellGeom.normal,fract(cellBase+f32(rawSeq)*vec2f(.7548776662,.5698402910)));
            sampleWeight=edge.weight;
          }
          let weightedLo=sampleLo*sampleWeight;
          bounceSum += weightedLo;
          clfMomentX+=weightedLo*ray.dir.x;clfMomentY+=weightedLo*ray.dir.y;clfMomentZ+=weightedLo*ray.dir.z;
          let rayLum = dot(max(weightedLo, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
          if hKind == 3u {
            if rayLum > 0.01 {
              let b16 = gi_surface_cache_dir_block16(cellAxis, ray.dir);
              if b16 >= 0 { skyHotMask |= 1u << u32(b16); }
            }
          } else if rayLum > brightThresh {
            let b16 = gi_surface_cache_dir_block16(cellAxis, ray.dir);
            if b16 >= 0 { brightHotMask |= 1u << u32(b16); }
          }
        }
      }
    }
  }

  var bounceRadiance = vec3f(0.0);
  if !sourceIncomplete && validRays == kRays {
    flags |= GI_SC_BOUNCE_VALID|select(GI_SC_SOURCE_INCIDENT_VALID,GI_SC_FIELD_VALID,mixed);
    bounceRadiance = bounceSum * (1.0 / f32(validRays));
    if mixed{diag|=0x00800000u;}
    if (flags&GI_SC_LOCAL_VALID)!=0u&&!mixed{
      let weight=GI_SURFACE_CACHE_PI/f32(validRays);
      gi_clf_observe(cellIndex,bounceRadiance*GI_SURFACE_CACHE_PI,localIrradiance,clfMomentX*weight,clfMomentY*weight,clfMomentZ*weight,false,8u);
    }
  }
  if validRays < kRays {
    atomicOr(&gi_surface_cache_life[cellIndex], GI_SURFACE_CACHE_QUERIED_BIT);
  }

  if (worldFlags&64u)!=0u&&arrayLength(&gi_sc_staging)>=14u*${GI_SURFACE_CACHE_U_CELLS_RESPONSE}u{
    let at=arrayLength(&gi_sc_staging)-11u*${GI_SURFACE_CACHE_U_CELLS_RESPONSE}u+i*11u;
    gi_sc_staging[at+2u].w=f32(bounceCount|select(0u,256u,paidDirect)|select(0u,512u,(direct.flagsDiag.w&0x40000000u)!=0u)|(validRays<<16u));
  }
  gi_sc_staging[i * 2u] = vec4f(f32(flags | (min(validRays, 15u) << 8u) | diag), bounceRadiance);
  gi_sc_staging[i * 2u + 1u] = vec4f(localIrradiance, sunFraction);
  let dirTailIdx = ${GI_SURFACE_CACHE_U_CELLS_RESPONSE * 2}u + i;
  if dirTailIdx < arrayLength(&gi_sc_staging) {
    gi_sc_staging[dirTailIdx] = vec4f(f32(skyHotMask),f32(brightHotMask),bitcast<f32>(gi_sc_service_read(cellIndex)),0.0);
  }
}
`;
}
