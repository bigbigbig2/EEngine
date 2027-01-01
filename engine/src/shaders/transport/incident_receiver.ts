import { DEFERRED_OCT_CODEC_WGSL, DEFERRED_RECONSTRUCT_POSITION_WGSL } from "../deferred_surface_read.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { CLOSURE_PIXEL_FLAG_INDEPENDENT } from "../../gpu/SparseTileClosurePoolAbi.js";
import { LIGHTING_GGX_WGSL } from "../lighting_brdf.js";

export const INCIDENT_RECEIVER_TILE_SIZE = 16;
export const INCIDENT_RECEIVER_DIRECTIONS = 4;
export const INCIDENT_RECEIVER_SETTINGS_BYTES = 96;
export const INCIDENT_RECEIVER_TILE_BYTES = 64;
export const INCIDENT_RECEIVER_LANE_BYTES = INCIDENT_RECEIVER_TILE_BYTES; // actual receiver metadata is per tile
export const INCIDENT_RECEIVER_RESULT_BYTES = 16;
export const INCIDENT_RECEIVER_PDF_BYTES = 4;
export const INCIDENT_RECEIVER_HEADER_BYTES = 32;

/** One fixed base receiver per 16x16 tile plus real uncovered geometric domains,
 * each with four current-frame
 * stratified directions. No previous HDR, no field, no recursive source birth.
 *
 * Each representative receiver is 64 bytes: point/pdf normalization, geometric normal/projected support radius,
 * shading normal/valid, raw current visibility key/receiver pixel.
 * Received radiance is vec4f: RGB incident radiance, a=1 resolved; anything
 * else is unresolved for an active lane. A known black sample has a=1.
 * Actual proposal density is one separate f32 per direction; negative means
 * geometric rejection (direction retained, no trace), zero inactive/unknown.
 */
function incidentReceiverCommonWgsl(exact=false):string {return /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${GI_SCENE_RAY_WGSL}

const IR_TILE: u32 = ${INCIDENT_RECEIVER_TILE_SIZE}u;
const IR_DIRECTIONS: u32 = ${INCIDENT_RECEIVER_DIRECTIONS}u;
const IR_PI: f32 = 3.141592653589793;
const IR_PDF_NORMALIZATION: f32 = 0.31830988618379067; // cosine proposal p(w)=max(Ng.w,0)/pi

struct IncidentReceiverSettings {
  inverseViewProjection: mat4x4f,
  dimensions: vec4u, // width, height, actual Native frame index, tile width
  rayMax: f32, // conservative world trace maximum; never an arbitrary GI distance clip
  repBase: u32, // first global representative in this storage-aligned generation batch
  repCount: u32, // batch representative capacity; zero means all bound rays
  padding: u32,
}

struct IncidentReceiverLane {
  pointPdf: vec4f,
  geometricSupport: vec4f,
  shadingValid: vec4f,
  identityPixel: vec4u,
}

@group(0) @binding(0) var<uniform> settings: IncidentReceiverSettings;
@group(0) @binding(1) var receiverRT2: texture_2d<u32>;
@group(0) @binding(2) var receiverDepth: texture_depth_2d;
@group(0) @binding(3) var receiverVisibility: texture_2d<u32>;
${exact?`@group(0) @binding(10) var receiverDiffuse:texture_2d<f32>;
@group(0) @binding(11) var receiverExactLobes:texture_2d<u32>;`:""}
fn ir_pure_delta(pixel:vec2u)->bool{
 ${exact?`if all(pixel<textureDimensions(receiverExactLobes)){
  let r=textureLoad(receiverExactLobes,vec2i(pixel),0).y;
  return ((r>>24u)&${CLOSURE_PIXEL_FLAG_INDEPENDENT}u)!=0u&&(r&128u)!=0u&&all(textureLoad(receiverDiffuse,vec2i(pixel),0).rgb==vec3f(0.0));
 }`:""}
 return false;
}

fn ir_finite3(v: vec3f) -> bool {
  return all(abs(v) <= vec3f(3.402823466e38));
}

fn ir_valid_key(k: vec2u) -> bool {
  let descriptor = k.y & 0x00ffffffu;
  return k.x != 0xffffffffu && !all(k == vec2u(0xfffffffeu)) &&
    descriptor != 0u && descriptor != 0x00ffffffu;
}

fn ir_unproject(pixel: vec2u, z: f32) -> vec3f {
  return deferred_reconstruct_position(pixel, settings.dimensions.xy, z, settings.inverseViewProjection);
}

fn ir_receiver(pixel: vec2u) -> IncidentReceiverLane {
  var out: IncidentReceiverLane;
  if any(pixel >= settings.dimensions.xy) { return out; }
  let depth = textureLoad(receiverDepth, vec2i(pixel), 0);
  if !(depth > 0.0 && depth <= 1.0) { return out; }
  let key = textureLoad(receiverVisibility, vec2i(pixel), 0).xy;
  if !ir_valid_key(key) { return out; }
  let rt2 = textureLoad(receiverRT2, vec2i(pixel), 0).xy;
  if !deferred_is_valid_pixel(rt2.y, settings.dimensions.z) || ir_pure_delta(pixel) { return out; }
  let position = ir_unproject(pixel, depth);
  let farther = ir_unproject(pixel, depth * 0.5);
  if !ir_finite3(position) || !ir_finite3(farther) { return out; }
  let shading = deferred_oct_decode(unpack2x16snorm(rt2.x));
  var geometric = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  // Orient to the actual visible side (also works with orthographic cameras).
  let outgoing = position - farther;
  if dot(geometric, outgoing) < 0.0 { geometric = -geometric; }
  if dot(outgoing, outgoing) <= 1.0e-20 || !ir_finite3(geometric) || !ir_finite3(shading) { return out; }
  // Measure projection differential at this actual depth. This is a spatial
  // interpolation support size, not a visibility/lighting certificate.
  let px = select(pixel.x + 1u, pixel.x - 1u, pixel.x + 1u >= settings.dimensions.x && pixel.x > 0u);
  let py = select(pixel.y + 1u, pixel.y - 1u, pixel.y + 1u >= settings.dimensions.y && pixel.y > 0u);
  let dx = distance(position, ir_unproject(vec2u(min(px, settings.dimensions.x - 1u), pixel.y), depth));
  let dy = distance(position, ir_unproject(vec2u(pixel.x, min(py, settings.dimensions.y - 1u)), depth));
  let footprint = max(dx, dy);
  if !(footprint > 0.0 && footprint < 3.402823466e38) { return out; }
  out.pointPdf = vec4f(position, IR_PDF_NORMALIZATION);
  out.geometricSupport = vec4f(geometric, footprint * f32(IR_TILE));
  out.shadingValid = vec4f(shading, 1.0);
  out.identityPixel = vec4u(key, pixel);
  return out;
}

fn ir_hash(x: u32) -> u32 {
  var h = x;
  h ^= h >> 16u; h *= 0x7feb352du;
  h ^= h >> 15u; h *= 0x846ca68bu;
  h ^= h >> 16u;
  return h;
}
fn ir_random(seed: u32) -> f32 {
  return (f32(ir_hash(seed) >> 9u) + 0.5) * (1.0 / 8388608.0);
}

fn ir_direction(n: vec3f, seed: u32, stratum: u32, strata: u32) -> vec3f {
  // Importance sample the actual diffuse integration measure while keeping
  // every open direction of the geometric outward hemisphere in support.
  // The per-direction density is reconstructed from Ng and wi, not guessed
  // from the nominal number of rays. Constant Lambert illumination is exact
  // even with one direction; additional directions estimate variation in Li.
  let z = sqrt(ir_random(seed ^ (0x9e3779b9u * (stratum * 2u + 1u))));
  let u = ir_random(seed ^ (0x85ebca6bu * (stratum * 2u + 2u)));
  let phi = 2.0 * IR_PI * ((f32(stratum) + u) / f32(strata) + ir_random(seed ^ 0xa341316cu));
  let tangent = normalize(cross(select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(n.z) > 0.9), n));
  let bitangent = cross(n, tangent);
  let xy = sqrt(max(0.0, 1.0 - z * z));
  return normalize(tangent * (xy * cos(phi)) + bitangent * (xy * sin(phi)) + n * z);
}
`;}

/** Header words, reset once before base/assign:
 * extraDemand, validBase, overflowRepCount, overflowPixels,
 * invalidCurrentNativeContext, maxExtrasPerTile, initiallyUnsupported, reserved.
 * The base namespace always reserves exactly ceil(width/16)*ceil(height/16)
 * slots even when the actual Native receiver is absent. */
export function incidentReceiverBaseWgsl(exact=false): string {
  return /* wgsl */ `
${incidentReceiverCommonWgsl(exact)}
@group(0) @binding(5) var<storage, read_write> receiverLanes: array<IncidentReceiverLane>;
@group(0) @binding(8) var<storage, read_write> header: array<atomic<u32>, 8>;

@compute @workgroup_size(64)
fn base(@builtin(global_invocation_id) id: vec3u) {
  let tileWidth = settings.dimensions.w;
  let tileHeight = (settings.dimensions.y + IR_TILE - 1u) / IR_TILE;
  let globalTile = id.x;
  if tileWidth == 0u || globalTile >= tileWidth * tileHeight || globalTile >= arrayLength(&receiverLanes) { return; }
  let tile = vec2u(globalTile % tileWidth, globalTile / tileWidth);
  let origin = tile * IR_TILE;
  let end = min(origin + vec2u(IR_TILE), settings.dimensions.xy);
  let center = (origin + end) / 2u;
  var rep = ir_receiver(center);
  if rep.shadingValid.w == 0.0 {
    // Fixed finite coverage search at actual visible pixels, not an averaged
    // point or normal that may be on the wrong side of the scene geometry.
    var bestDist = 3.402823466e38;
    for (var y = 0u; y < 4u; y++) {
      for (var x = 0u; x < 4u; x++) {
        let p = min(origin + vec2u(x * 4u + 2u, y * 4u + 2u), end - vec2u(1u));
        let candidate = ir_receiver(p);
        let d = vec2f(p) - vec2f(center);
        let d2 = dot(d, d);
        if candidate.shadingValid.w > 0.0 && d2 < bestDist {
          rep = candidate;
          bestDist = d2;
        }
      }
    }
  }
  receiverLanes[globalTile] = rep;
  if rep.shadingValid.w == 1.0 { atomicAdd(&header[1], 1u); }
}
`;
}

/** Dispatch ceil(batchRepCapacity/64),1,1. b5 contains the full representative
 * domain and b4/b7 contain the batch's aligned ray/PDF slices. The true
 * stored range is baseSlots + extraDemand, bounded only by actual allocation.
 * Dispatch across capacity always zeros inactive tail rays and PDFs. */
export function incidentReceiverGenerateWgsl(): string {
  return /* wgsl */ `
${incidentReceiverCommonWgsl()}
@group(0) @binding(4) var<storage, read_write> receiverRays: array<GiSceneRay>;
@group(0) @binding(5) var<storage, read> receiverLanes: array<IncidentReceiverLane>;

@group(0) @binding(6) var receiverRT1: texture_2d<f32>;
@group(0) @binding(7) var<storage, read_write> proposalPdf: array<f32>;
@group(0) @binding(8) var<storage, read> header: array<u32, 8>;
@group(0) @binding(9) var receiverLobes: texture_2d<u32>;

const PI: f32 = IR_PI;
const EPSILON: f32 = 1.0e-20;
${LIGHTING_GGX_WGSL}

// Heitz, "Sampling the GGX Distribution of Visible Normals", JCGT 7(4),
// 2018, sections 3-4. Implemented from the ellipsoid/hemisphere map and
// projected-area disk parameterization. https://jcgt.org/published/0007/04/01/
fn ir_vndf_direction(n: vec3f, v: vec3f, alpha: f32, seed: u32, stratum: u32) -> vec3f {
  let tangent = normalize(cross(select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(n.z) > 0.9), n));
  let bitangent = cross(n, tangent);
  let viewLocal = vec3f(dot(v, tangent), dot(v, bitangent), dot(v, n));
  let vh = normalize(vec3f(alpha * viewLocal.xy, viewLocal.z));
  let horizontal2 = dot(vh.xy, vh.xy);
  var basis1 = vec3f(1.0, 0.0, 0.0);
  if horizontal2 > 0.0 {
    basis1 = vec3f(-vh.y, vh.x, 0.0) * inverseSqrt(horizontal2);
  }
  let basis2 = cross(vh, basis1);
  let r = sqrt(ir_random(seed ^ (0x9e3779b9u * (stratum * 2u + 1u))));
  let u = ir_random(seed ^ (0x85ebca6bu * (stratum * 2u + 2u)));
  let phi = 2.0 * IR_PI * ((f32(stratum) + u) * 0.5 + ir_random(seed ^ 0xc2b2ae35u));
  let dx = r * cos(phi);
  let dy = r * sin(phi);
  let chord = sqrt(max(0.0, 1.0 - dx * dx));
  let projectedY = mix(chord, dy, 0.5 * (1.0 + vh.z));
  let nh = basis1 * dx + basis2 * projectedY + vh * sqrt(max(0.0, 1.0 - dx * dx - projectedY * projectedY));
  let localH = normalize(vec3f(alpha * nh.xy, max(0.0, nh.z)));
  let h = normalize(tangent * localH.x + bitangent * localH.y + n * localH.z);
  return normalize(reflect(-v, h));
}

// VNDF half-vector density D(h) G1(v) (v.h)/NoV divided by the
// reflection Jacobian 4*v.h. Algebraic G1/NoV avoids grazing division.
fn ir_vndf_pdf(n: vec3f, v: vec3f, wi: vec3f, alpha: f32) -> f32 {
  let noV = dot(n, v);
  let hv = v + wi;
  let h2 = dot(hv, hv);
  if !(noV > 0.0 && h2 > 0.0) { return 0.0; }
  let h = hv * inverseSqrt(h2);
  let noH = dot(n, h);
  let voH = dot(v, h);
  if !(noH > 0.0 && voH > 0.0) { return 0.0; }
  let alpha2 = alpha * alpha;
  let root = sqrt(fma(noV * noV, 1.0 - alpha2, alpha2));
  return D_GGX_Projected(alpha2, n, h, noH) / (2.0 * (noV + root));
}
@compute @workgroup_size(64)
fn generate(@builtin(global_invocation_id) id: vec3u) {
  let baseSlots = settings.dimensions.w * ((settings.dimensions.y + IR_TILE - 1u) / IR_TILE);
  if settings.repCount != 0u && id.x >= settings.repCount { return; }
  let globalRep = settings.repBase + id.x;
  let baseLane = id.x * IR_DIRECTIONS;
  if baseLane + IR_DIRECTIONS > arrayLength(&receiverRays) || baseLane + IR_DIRECTIONS > arrayLength(&proposalPdf) { return; }
  let stored = min(arrayLength(&receiverLanes), baseSlots + header[0]);
  var rep: IncidentReceiverLane;
  if globalRep < stored { rep = receiverLanes[globalRep]; }
  let valid = rep.shadingValid.w == 1.0 && settings.rayMax > 0.0 && settings.rayMax <= 3.402823466e38;
  // Keep the proven base seed unchanged. Appended representatives use their
  // actual pixel address rather than nondeterministic cross-workgroup append
  // order, so a different allocator order cannot select different samples.
  let seedIdentity = select((rep.identityPixel.w * settings.dimensions.x + rep.identityPixel.z) ^ 0xb5297a4du,
    globalRep, globalRep < baseSlots);
  let seed = ir_hash(seedIdentity ^ ir_hash(settings.dimensions.z));
  var mixed = false;
  var alpha = 1.0;
  var specNormal = rep.shadingValid.xyz;
  var wo = vec3f(0.0);
  if valid {
    let pixel = rep.identityPixel.zw;
    let rt1 = textureLoad(receiverRT1, vec2i(pixel), 0);
    let depth = textureLoad(receiverDepth, vec2i(pixel), 0);
    let viewDelta = rep.pointPdf.xyz - ir_unproject(pixel, depth * 0.5);
    let v2 = dot(viewDelta, viewDelta);
    if ir_finite3(viewDelta) && v2 > 0.0 {
      wo = viewDelta * inverseSqrt(v2);
      // RT1 alpha zero is the actual authored zero base-specular code.
      // F0 may be zero while F90 remains positive: never gate on RGB F0.
      mixed = deferred_base_f90(rt1.a) > 0.0 && dot(specNormal, wo) > 0.0;
      let roughness = deferred_decode_base_roughness(rt1.a);
      alpha = roughness * roughness;
      if all(pixel<textureDimensions(receiverLobes)) {
        let rec=textureLoad(receiverLobes,vec2i(pixel),0).xy;
        if ((rec.y>>24u)&${CLOSURE_PIXEL_FLAG_INDEPENDENT}u)!=0u {
          let kind=rec.y&127u;
          let delta=(rec.y&128u)!=0u;
          specNormal=deferred_oct_decode(unpack2x16snorm(rec.x));
          // For an independent Beckmann surface the GGX proposal still has
          // full support. Its actual GGX density is used by every consumer.
          mixed=(kind==1u||kind==2u)&&!delta&&any(rt1.rgb>vec3f(0.0))&&dot(specNormal,wo)>0.0;
          let sourceRough=rt1.a*rt1.a;
          alpha=sourceRough*sourceRough;
        }
      }
    }
  }
  for (var d = 0u; d < IR_DIRECTIONS; d++) {
    let lane = baseLane + d;
    var ray: GiSceneRay;
    var pdf = 0.0;
    if valid {
      let p = rep.pointPdf.xyz;
      let n = rep.geometricSupport.xyz;
      let ns = specNormal;
      var wi: vec3f;
      if mixed {
        if d < 2u { wi = ir_direction(n, seed, d, 2u); }
        else { wi = ir_vndf_direction(ns, wo, alpha, seed ^ 0x68bc21ebu, d - 2u); }
      } else {
        wi = ir_direction(n, seed, d, IR_DIRECTIONS);
      }
      let geomCos = dot(n, wi);
      let cosinePdf = max(geomCos, 0.0) * IR_PDF_NORMALIZATION;
      var density = cosinePdf;
      if mixed { density = 0.5 * (cosinePdf + ir_vndf_pdf(ns, wo, wi, alpha)); }
      // Offset only the ray origin, never the stored actual receiver point.
      let magnitude = max(max(abs(p.x), abs(p.y)), abs(p.z));
      let epsilon = max(1.0e-5, magnitude * 4.76837158203125e-7);
      if ir_finite3(wi) && dot(wi, wi) >= 0.99 && density > 0.0 && density <= 3.402823466e38 {
        if geomCos > 0.0 {
          pdf = density;
          ray = GiSceneRay(vec4f(p + epsilon * n, 0.0), vec4f(wi, settings.rayMax),
            // Full attributes, distant, optical closest, actual point.
            vec4u(0u, 11u, bitcast<u32>(-1.0), 0u));
        } else {
          // True zero for the representative's outward geometric hemisphere.
          // Keep direction for the receiving geometry's support check; invalid
          // interval and no escape flags ensure no geometry traversal.
          pdf = -density;
          ray = GiSceneRay(vec4f(p, 0.0), vec4f(wi, -1.0), vec4u(0u));
        }
      }
    }
    receiverRays[lane] = ray;
    proposalPdf[lane] = pdf;
  }
}
`;
}

/** One actual incident integral per representative. Directional samples and
 * radiance remain available independently for later actual BRDF consumers.
 * Dispatch ceil(repCapacity/64), over full frame ray, receiver and result buffers;
 * only the true stored representatives are reduced.
 */
export function incidentReceiverReduceWgsl(): string {
  return /* wgsl */ `
${incidentReceiverCommonWgsl()}
@group(0) @binding(4) var<storage, read> receiverRays: array<GiSceneRay>;
@group(0) @binding(5) var<storage, read> receiverLanes: array<IncidentReceiverLane>;
@group(0) @binding(6) var<storage, read> received: array<vec4f>;
@group(0) @binding(7) var<storage, read_write> summaries: array<vec4f>;
@group(0) @binding(8) var<storage, read> proposalPdf: array<f32>;
@group(0) @binding(9) var<storage, read_write> header: array<atomic<u32>, 8>;

fn reduce_incident_receiver(id:vec3u)->bool {
  let baseSlots = settings.dimensions.w * ((settings.dimensions.y + IR_TILE - 1u) / IR_TILE);
  let stored = min(arrayLength(&receiverLanes), baseSlots + atomicLoad(&header[0]));
  if id.x >= stored || id.x >= arrayLength(&summaries) { return false; }
  let laneBase = id.x * IR_DIRECTIONS;
  if id.x >= arrayLength(&receiverLanes) || laneBase + IR_DIRECTIONS > arrayLength(&receiverRays) || laneBase + IR_DIRECTIONS > arrayLength(&received) || laneBase + IR_DIRECTIONS > arrayLength(&proposalPdf) {
    summaries[id.x] = vec4f(0.0, 0.0, 0.0, -1.0);
    return false;
  }
  let rep = receiverLanes[id.x];
  if rep.shadingValid.w != 1.0 {
    summaries[id.x] = vec4f(0.0, 0.0, 0.0, -1.0);
    return false;
  }
  var integral = vec3f(0.0);
  var known = 0u;
  for (var d = 0u; d < IR_DIRECTIONS; d++) {
    let li = received[laneBase + d];
    let wi = receiverRays[laneBase + d].directionFar.xyz;
    let geomCos = dot(rep.geometricSupport.xyz, wi);
    let pdf = proposalPdf[laneBase + d];
    if !ir_finite3(wi) || dot(wi, wi) < 0.99 || !(abs(pdf) > 0.0 && abs(pdf) <= 3.402823466e38) { continue; }
    if pdf < 0.0 {
      if geomCos <= 0.0 { known++; }
      continue;
    }
    if !(geomCos > 0.0) || li.w != 1.0 || !ir_finite3(li.xyz) || any(li.xyz < vec3f(0.0)) { continue; }
    known++;
    let cosine = max(dot(rep.shadingValid.xyz, wi), 0.0);
    let projected = select(0.0, cosine, geomCos > 0.0);
    // Balance MIS includes the two proposal fractions; each positive sample
    // uses the same 1/(4*p_mix), with no renormalization after rejection.
    integral += li.xyz * (projected / (f32(IR_DIRECTIONS) * pdf));
  }
  if known != IR_DIRECTIONS || !ir_finite3(integral) {
    summaries[id.x] = vec4f(0.0, 0.0, 0.0, -f32(32u * IR_DIRECTIONS + known + 1u));
    return false;
  }
  summaries[id.x] = vec4f(integral, f32(known));
  return true;
}
var<workgroup> completedReceivers:atomic<u32>;
@compute @workgroup_size(64)
fn reduce(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
  if lid==0u {atomicStore(&completedReceivers,0u);}
  workgroupBarrier();
  if reduce_incident_receiver(id){atomicAdd(&completedReceivers,1u);}
  workgroupBarrier();
  if lid==0u {let n=atomicLoad(&completedReceivers);if n>0u {atomicAdd(&header[7],n);}}
}
`;
}

/** Assign real current geometric support. Every pixel first picks the
 * unchanged four-neighbor base representative by the actual support weight.
 * Only pixels with NO base support enter a finite, workgroup-local greedy
 * partition. Their true seed is appended once and covers only pixels that
 * satisfy the same geometric support function. No fixed per-tile cap.
 *
 * R32UINT map: 0 non-Native, 0xffffffff true context failure or overflow,
 * otherwise actual representative index+1 (geometry assignment ONLY).
 * Native consumers validate actual summary/PDF/Li before using this mapping.
 *
 * LDS: 256*32 B packed actual geometry + 64*4 B pending masks +
 * two atomic u32 live-lane words + seed/slot/status + 64 B true seed <8.6 KiB.
 * Dispatch ceil(width/16),ceil(height/16),1; 64 threads each own four pixels.
 */
export function incidentReceiverAssignWgsl(exact=false): string {
  return /* wgsl */ `
${incidentReceiverCommonWgsl(exact)}
@group(0) @binding(5) var<storage, read_write> receiverLanes: array<IncidentReceiverLane>;
@group(0) @binding(7) var receiverMap: texture_storage_2d<r32uint, write>;
@group(0) @binding(8) var<storage, read_write> header: array<atomic<u32>, 8>;

const IR_UNKNOWN: u32 = 0xffffffffu;
struct PendingGeometry {
  pointSupport: vec4f,
  normalInstance: vec4u, // exact original f32 geometric normal bits + current instance
}
var<workgroup> pendingGeometry: array<PendingGeometry, 256>;
var<workgroup> pendingMask: array<u32, 64>;
var<workgroup> activeLanes: array<atomic<u32>, 2>;
var<workgroup> seedIndex: u32;
var<workgroup> seedMap: u32;
var<workgroup> seedValid: u32;
var<workgroup> seedReceiver: IncidentReceiverLane;

fn ir_support(a: IncidentReceiverLane, b: IncidentReceiverLane) -> f32 {
  if b.shadingValid.w != 1.0 || a.identityPixel.x != b.identityPixel.x { return 0.0; }
  // An actual sampled pixel is supported by its own geometric hemisphere,
  // independently of mapped normal or projected spatial extent.
  if all(a.identityPixel.zw == b.identityPixel.zw) { return 1.0; }
  let normalA = a.geometricSupport.xyz;
  let normalB = b.geometricSupport.xyz;
  // Share incident directions only between nearby compatible geometric
  // surfaces. The downstream BRDF evaluates its own actual mapped normal.
  if dot(normalA, normalB) < 0.995 { return 0.0; }
  let delta = a.pointPdf.xyz - b.pointPdf.xyz;
  let radius = max(a.geometricSupport.w, b.geometricSupport.w);
  let planeDistance = max(abs(dot(delta, normalA)), abs(dot(delta, normalB)));
  let planeTolerance = min(a.geometricSupport.w, b.geometricSupport.w) / 8.0;
  if !(radius > 0.0 && planeTolerance > 0.0) || planeDistance > planeTolerance { return 0.0; }
  let screenDelta = abs(vec2f(a.identityPixel.zw) - vec2f(b.identityPixel.zw));
  let pixelWeight = max(0.0, 1.0 - screenDelta.x / (f32(IR_TILE) * 1.5)) *
    max(0.0, 1.0 - screenDelta.y / (f32(IR_TILE) * 1.5));
  return pixelWeight * max(0.0, 1.0 - length(delta) / (radius * 1.5)) *
    max(0.0, 1.0 - planeDistance / planeTolerance);
}


fn ir_local_pixel(index: u32) -> vec2u {
  return vec2u(index % IR_TILE, index / IR_TILE);
}

fn ir_base_support(current: IncidentReceiverLane, pixel: vec2u, tileWidth: u32, tileHeight: u32) -> u32 {
  let tileCoord = (vec2f(pixel) + vec2f(0.5)) / f32(IR_TILE) - vec2f(0.5);
  let tileBase = vec2i(floor(tileCoord));
  var representative = IR_UNKNOWN;
  var bestWeight = 0.0;
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let t = tileBase + vec2i(x, y);
      if any(t < vec2i(0)) || t.x >= i32(tileWidth) || t.y >= i32(tileHeight) { continue; }
      let tileIndex = u32(t.y) * tileWidth + u32(t.x);
      if tileIndex >= arrayLength(&receiverLanes) { continue; }
      let weight = ir_support(current, receiverLanes[tileIndex]);
      // The previously proven fixed base selection and tie order, unchanged.
      if weight > bestWeight { bestWeight = weight; representative = tileIndex; }
    }
  }
  return representative;
}

fn ir_pack_pending(current: IncidentReceiverLane) -> PendingGeometry {
  return PendingGeometry(vec4f(current.pointPdf.xyz, current.geometricSupport.w),
    vec4u(bitcast<vec3u>(current.geometricSupport.xyz), current.identityPixel.x));
}
fn ir_unpack_pending(p: PendingGeometry, pixel: vec2u) -> IncidentReceiverLane {
  var current: IncidentReceiverLane;
  current.pointPdf = vec4f(p.pointSupport.xyz, IR_PDF_NORMALIZATION);
  current.geometricSupport = vec4f(bitcast<vec3f>(p.normalInstance.xyz), p.pointSupport.w);
  current.shadingValid.w = 1.0;
  current.identityPixel = vec4u(p.normalInstance.w, 0u, pixel);
  return current;
}

@compute @workgroup_size(64)
fn assign(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) tid: u32) {
  let tileWidth = settings.dimensions.w;
  let tileHeight = (settings.dimensions.y + IR_TILE - 1u) / IR_TILE;
  let baseSlots = tileWidth * tileHeight;
  let tileOrigin = group.xy * IR_TILE;
  if tid < 2u { atomicStore(&activeLanes[tid], 0u); }
  workgroupBarrier();
  var remaining = 0u;
  // Each invocation owns four consecutive pixels. A mapped normal never
  // expands this geometric work domain: shared L(w) is independent of Ns.
  for (var bit = 0u; bit < 4u; bit++) {
    let localIndex = tid * 4u + bit;
    let pixel = tileOrigin + ir_local_pixel(localIndex);
    if any(pixel >= settings.dimensions.xy) { continue; }
    let current = ir_receiver(pixel);
    if current.shadingValid.w != 1.0 {
      let depth = textureLoad(receiverDepth, vec2i(pixel), 0);
      let flags = textureLoad(receiverRT2, vec2i(pixel), 0).y;
      let actualNative = depth > 0.0 && depth <= 1.0 && deferred_is_valid_pixel(flags, settings.dimensions.z) && !ir_pure_delta(pixel);
      if actualNative { atomicAdd(&header[4], 1u); }
      textureStore(receiverMap, vec2i(pixel), vec4u(select(0u, IR_UNKNOWN, actualNative), 0u, 0u, 0u));
      continue;
    }
    let base = ir_base_support(current, pixel, tileWidth, tileHeight);
    if base != IR_UNKNOWN {
      textureStore(receiverMap, vec2i(pixel), vec4u(base + 1u, 0u, 0u, 0u));
    } else {
      pendingGeometry[localIndex] = ir_pack_pending(current);
      remaining |= 1u << bit;
    }
  }
  pendingMask[tid] = remaining;
  let laneWord = tid / 32u;
  let laneBit = 1u << (tid % 32u);
  if remaining != 0u {
    atomicOr(&activeLanes[laneWord], laneBit);
    atomicAdd(&header[6], countOneBits(remaining));
  }
  workgroupBarrier();
  var tileExtra = 0u;

  loop {
    if tid == 0u {
      seedIndex = IR_UNKNOWN;
      let low = atomicLoad(&activeLanes[0]);
      let high = atomicLoad(&activeLanes[1]);
      if low != 0u || high != 0u {
        // Greedy deterministic first actual uncovered pixel in this workgroup.
        // Every iteration must remove at least this one seed; no fixed cap.
        var owner: u32;
        if low != 0u { owner = firstTrailingBit(low); }
        else { owner = 32u + firstTrailingBit(high); }
        let first = firstTrailingBit(pendingMask[owner]);
        seedIndex = owner * 4u + first;
        let pixel = tileOrigin + ir_local_pixel(seedIndex);
        seedReceiver = ir_receiver(pixel);
        seedMap = IR_UNKNOWN;
        seedValid = 0u;
        if seedReceiver.shadingValid.w == 1.0 {
          seedValid = 1u;
          tileExtra++;
          // Count the exact domain even when storage is exhausted. The
          // geometric grouping and pixel membership must not change on OOM.
          let index = baseSlots + atomicAdd(&header[0], 1u);
          if index < arrayLength(&receiverLanes) {
            receiverLanes[index] = seedReceiver;
            seedMap = index + 1u;
          } else {
            atomicAdd(&header[2], 1u);
          }
        } else {
          atomicAdd(&header[4], 1u);
        }
      }
    }
    // Uniform seed state and barrier: all threads exit together and can
    // safely read the same complete actual source snapshot.
    let seed = workgroupUniformLoad(&seedIndex);
    if seed == IR_UNKNOWN { break; }
    if remaining != 0u {
      var overflowed = 0u;
      for (var bit = 0u; bit < 4u; bit++) {
        let bitMask = 1u << bit;
        if (remaining & bitMask) == 0u { continue; }
        let localIndex = tid * 4u + bit;
        let pixel = tileOrigin + ir_local_pixel(localIndex);
        let current = ir_unpack_pending(pendingGeometry[localIndex], pixel);
        let accepts = localIndex == seed || (seedValid == 1u && ir_support(current, seedReceiver) > 0.0);
        if accepts {
          textureStore(receiverMap, vec2i(pixel), vec4u(seedMap, 0u, 0u, 0u));
          remaining &= ~bitMask;
          if seedValid == 1u && seedMap == IR_UNKNOWN { overflowed++; }
        }
      }
      if overflowed > 0u { atomicAdd(&header[3], overflowed); }
      pendingMask[tid] = remaining;
      if remaining == 0u { atomicAnd(&activeLanes[laneWord], ~laneBit); }
    }
    workgroupBarrier();
  }
  if tid == 0u { atomicMax(&header[5], tileExtra); }
}
`;
}
