import { DEFERRED_OCT_CODEC_WGSL, DEFERRED_RECONSTRUCT_POSITION_WGSL } from "../deferred_surface_read.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { LIGHTING_GGX_WGSL } from "../lighting_brdf.js";

export const INCIDENT_RECEIVER_TILE_SIZE = 16;
export const INCIDENT_RECEIVER_DIRECTIONS = 4;
export const INCIDENT_RECEIVER_SETTINGS_BYTES = 96;
export const INCIDENT_RECEIVER_TILE_BYTES = 64;
export const INCIDENT_RECEIVER_LANE_BYTES = INCIDENT_RECEIVER_TILE_BYTES; // actual receiver metadata is per tile
export const INCIDENT_RECEIVER_RESULT_BYTES = 16;
export const INCIDENT_RECEIVER_PDF_BYTES = 4;

/** A single actual visible receiver per 16x16 tile and four current-frame
 * stratified directions. No previous HDR, no field, no recursive source birth.
 *
 * Each tile receiver is 64 bytes: point/pdf normalization, geometric normal/projected support radius,
 * shading normal/valid, raw current visibility key/receiver pixel.
 * Received radiance is vec4f: RGB incident radiance, a=1 resolved; anything
 * else is unresolved for an active lane. A known black sample has a=1.
 * Actual proposal density is one separate f32 per direction; negative means
 * geometric rejection (direction retained, no trace), zero inactive/unknown.
 */
const INCIDENT_RECEIVER_COMMON_WGSL = /* wgsl */ `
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
  tileBase: u32, // first global tile in this storage-aligned generation batch
  tileCount: u32, // local batch tile count; zero means all remaining tiles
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
  if !deferred_is_valid_pixel(rt2.y, settings.dimensions.z) { return out; }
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
`;

/** Dispatch ceil(batchTileCount/64),1,1. Bind the local batch slices of the
 * global ray/lane buffers. Each invocation selects one receiver,
 * writes exactly four rays, and writes inactive records if no valid Native
 * receiver is found. */
export function incidentReceiverGenerateWgsl(): string {
  return /* wgsl */ `
${INCIDENT_RECEIVER_COMMON_WGSL}
@group(0) @binding(4) var<storage, read_write> receiverRays: array<GiSceneRay>;
@group(0) @binding(5) var<storage, read_write> receiverLanes: array<IncidentReceiverLane>;


@group(0) @binding(6) var receiverRT1: texture_2d<f32>;
@group(0) @binding(7) var<storage, read_write> proposalPdf: array<f32>;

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
  let tileWidth = settings.dimensions.w;
  let tileHeight = (settings.dimensions.y + IR_TILE - 1u) / IR_TILE;
  let globalTile = settings.tileBase + id.x;
  if tileWidth == 0u || globalTile >= tileWidth * tileHeight || (settings.tileCount != 0u && id.x >= settings.tileCount) { return; }
  let baseLane = id.x * IR_DIRECTIONS;
  if baseLane + IR_DIRECTIONS > arrayLength(&receiverRays) || baseLane + IR_DIRECTIONS > arrayLength(&proposalPdf) || id.x >= arrayLength(&receiverLanes) { return; }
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
  let seed = ir_hash(globalTile ^ ir_hash(settings.dimensions.z));
  let valid = rep.shadingValid.w == 1.0 && settings.rayMax > 0.0 && settings.rayMax <= 3.402823466e38;
  var source: IncidentReceiverLane;
  if valid { source = rep; }
  receiverLanes[id.x] = source;
  var mixed = false;
  var alpha = 1.0;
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
      mixed = deferred_base_f90(rt1.a) > 0.0 && dot(rep.shadingValid.xyz, wo) > 0.0;
      let roughness = deferred_decode_base_roughness(rt1.a);
      alpha = roughness * roughness;
    }
  }
  for (var d = 0u; d < IR_DIRECTIONS; d++) {
    let lane = baseLane + d;
    var ray: GiSceneRay;
    var pdf = 0.0;
    if valid {
      let p = rep.pointPdf.xyz;
      let n = rep.geometricSupport.xyz;
      let ns = rep.shadingValid.xyz;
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
 * Dispatch ceil(tileCount/64), over full frame ray, receiver and result buffers.
 */
export function incidentReceiverReduceWgsl(): string {
  return /* wgsl */ `
${INCIDENT_RECEIVER_COMMON_WGSL}
@group(0) @binding(4) var<storage, read> receiverRays: array<GiSceneRay>;
@group(0) @binding(5) var<storage, read> receiverLanes: array<IncidentReceiverLane>;
@group(0) @binding(6) var<storage, read> received: array<vec4f>;
@group(0) @binding(7) var<storage, read_write> summaries: array<vec4f>;
@group(0) @binding(8) var<storage, read> proposalPdf: array<f32>;

@compute @workgroup_size(64)
fn reduce(@builtin(global_invocation_id) id: vec3u) {
  let tileCount = settings.dimensions.w * ((settings.dimensions.y + IR_TILE - 1u) / IR_TILE);
  if id.x >= tileCount || id.x >= arrayLength(&summaries) { return; }
  let laneBase = id.x * IR_DIRECTIONS;
  if id.x >= arrayLength(&receiverLanes) || laneBase + IR_DIRECTIONS > arrayLength(&receiverRays) || laneBase + IR_DIRECTIONS > arrayLength(&received) || laneBase + IR_DIRECTIONS > arrayLength(&proposalPdf) {
    summaries[id.x] = vec4f(0.0, 0.0, 0.0, -1.0);
    return;
  }
  let rep = receiverLanes[id.x];
  if rep.shadingValid.w != 1.0 {
    summaries[id.x] = vec4f(0.0, 0.0, 0.0, -1.0);
    return;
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
    return;
  }
  summaries[id.x] = vec4f(integral, f32(known));
}
`;
}

/** Full-resolution geometric representative mapping, NOT outgoing or
 * irradiance interpolation. Select one actual same-surface representative
 * solely by geometry support; its four physical incident samples are shared
 * by downstream material consumers at the actual receiving normal/BRDF.
 *
 * R32UINT: 0 = non-Native primary; 0xffffffff = current Native receiver has
 * no supported fully resolved representative; other value = tile index + 1.
 * The representative is selected without looking at radiance or sample
 * completion. A selected unresolved representative remains unresolved.
 */
export function incidentReceiverReconstructWgsl(): string {
  return /* wgsl */ `
${INCIDENT_RECEIVER_COMMON_WGSL}
@group(0) @binding(5) var<storage, read> receiverLanes: array<IncidentReceiverLane>;
@group(0) @binding(6) var<storage, read> summaries: array<vec4f>;
@group(0) @binding(7) var receiverMap: texture_storage_2d<r32uint, write>;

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

@compute @workgroup_size(8, 8)
fn reconstruct(@builtin(global_invocation_id) id: vec3u) {
  if any(id.xy >= settings.dimensions.xy) { return; }
  let current = ir_receiver(id.xy);
  if current.shadingValid.w != 1.0 {
    let depth = textureLoad(receiverDepth, vec2i(id.xy), 0);
    let flags = textureLoad(receiverRT2, vec2i(id.xy), 0).y;
    let actualNative = depth > 0.0 && depth <= 1.0 && deferred_is_valid_pixel(flags, settings.dimensions.z);
    textureStore(receiverMap, vec2i(id.xy), vec4u(select(0u, 0xffffffffu, actualNative), 0u, 0u, 0u));
    return;
  }
  let tileWidth = settings.dimensions.w;
  let tileHeight = (settings.dimensions.y + IR_TILE - 1u) / IR_TILE;
  let tileCoord = (vec2f(id.xy) + vec2f(0.5)) / f32(IR_TILE) - vec2f(0.5);
  let tileBase = vec2i(floor(tileCoord));
  var representative = 0xffffffffu;
  var bestWeight = 0.0;
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let t = tileBase + vec2i(x, y);
      if any(t < vec2i(0)) || t.x >= i32(tileWidth) || t.y >= i32(tileHeight) { continue; }
      let tileIndex = u32(t.y) * tileWidth + u32(t.x);
      if tileIndex >= arrayLength(&receiverLanes) { continue; }
      let weight = ir_support(current, receiverLanes[tileIndex]);
      // Stable traversal/tie order. No energy, visibility or sample completion
      // may influence choice of representative (even if another is resolved).
      if weight > bestWeight {
        bestWeight = weight;
        representative = tileIndex;
      }
    }
  }
  var mapped = 0xffffffffu;
  if representative != 0xffffffffu && representative < arrayLength(&summaries) {
    let summary = summaries[representative];
    if summary.w == f32(IR_DIRECTIONS) && ir_finite3(summary.xyz) && all(summary.xyz >= vec3f(0.0)) {
      mapped = representative + 1u;
    }
  }
  textureStore(receiverMap, vec2i(id.xy), vec4u(mapped, 0u, 0u, 0u));
}
`;
}
