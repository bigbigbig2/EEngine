import { SCGI_RECEIVER_SNAPSHOT_WGSL } from "../render/gi/ScgiReceiverSnapshot.js";
import { SCGI_SAMPLING_WGSL } from "../render/gi/ScgiSampling.js";
import { SCGI_FILTERING_WGSL } from "../render/gi/ScgiFiltering.js";
import { SCGI_SPATIAL_WGSL } from "../render/gi/ScgiSpatial.js";
import { SCGI_ABI_WGSL, SCGI_IRRADIANCE_WGSL } from "../render/gi/ScgiAbi.js";
import type { ScgiAllocationPlan } from "../render/gi/ScgiCapacity.js";

/** Independent local filtering implementation. Unity UCL sources are behavioral
 * references only. Pass boundaries make A0 and A1 immutable to their consumers.
 * 64 threads, scalar packed f32; only scale/error reduction uses u32 atomics. */
export function scgiFilterWgsl(plan: ScgiAllocationPlan): string {
  const w = (name: string) => plan.world.ranges[name]!.offset / 4;
  const s = (name: string) => plan.scratch.ranges[name]!.offset / 4;
  return /* wgsl */ `
${SCGI_SPATIAL_WGSL}
${SCGI_SAMPLING_WGSL}
${SCGI_FILTERING_WGSL}
${SCGI_ABI_WGSL}
${SCGI_RECEIVER_SNAPSHOT_WGSL}
${SCGI_IRRADIANCE_WGSL}
struct Settings {
  frame: u32,
  spatial: u32,
  post: u32,
  filter_epoch: u32,
  taps: u32,
  reserved_lookup: u32,
  reserved_count: u32,
  maximum_age: u32,
  short_hysteresis: f32,
  long_hysteresis: f32,
  reserved_hysteresis: f32,
  drift_scale: f32,
  radius: f32,
  reserved_radius: f32,
  normal_cosine: f32,
  plane_scale: f32,
  invalid_decay: f32,
  revision_decay: f32,
  guard: f32,
  previous_valid: u32,
  geometry_epoch: u32,
  reset_post: u32,
  segment_first: u32,
  segment_count: u32,
}
@group(0) @binding(0) var<storage, read_write> world: array<u32>;
@group(0) @binding(1) var<storage, read_write> scratch: array<u32>;
@group(0) @binding(2) var<uniform> settings: Settings;
@group(0) @binding(3) var<storage, read_write> control: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read> anchors: array<ScgiAnchor>;
@group(0) @binding(5) var<storage, read_write> field: array<ScgiHalfField>;
@group(0) @binding(6) var<storage, read_write> numeric: array<u32>;
@group(0) @binding(7) var<storage, read> receivers: array<ScgiReceiverSnapshotRecord>;
struct SupportIdentity {
  lineage: vec4u,
  geometry: vec4u,
  material: vec3u,
}
fn receiver_support(reference: array<u32, 4>) -> SupportIdentity {
  let identity = receivers[reference[0]].identity;
  return SupportIdentity(vec4u(identity[0], identity[1], identity[2], identity[3]),
    vec4u(identity[4], identity[5], reference[1], identity[7]),
    vec3u(identity[9], identity[10], identity[11]));
}
const K: u32 = ${plan.profile.patches}u;
const PATCH: u32 = ${w("patches")}u;
const CACHE: u32 = ${w("cacheState")}u;
const MAP: u32 = ${w("map")}u;
const A1: u32 = ${s("a1")}u;
const VALID: u32 = ${s("filterValidity")}u;
const RAW: u32 = ${s("raw")}u;
const UPDATE: u32 = ${s("updateList")}u;
const COUNT: u32 = ${s("cacheControl") + 28}u;
fn wf(at: u32) -> f32 {
  return bitcast<f32>(world[at]);
}
fn vec(at: u32) -> vec3f {
  return vec3f(wf(at), wf(at + 1u), wf(at + 2u));
}
fn put(at: u32, value: f32) {
  world[at] = bitcast<u32>(value);
}
fn finite(value: f32) -> bool {
  return (bitcast<u32>(value) & 0x7f800000u) != 0x7f800000u;
}
fn live(slot: u32) -> bool {
  return slot < K && world[CACHE + slot * 4u + 3u] != 0u;
}
fn current(at: u32) -> bool {
  return world[at + 64u] == world[4u] && world[at + 65u] == world[5u] && world[at + 66u] == world[6u] && world[at + 67u] == world[7u];
}
fn valid(at: u32) -> bool {
  return world[at + 39u] > 0u && current(at) && world[CACHE + ((at - PATCH) / 76u) * 4u + 1u] == 0u;
}
fn coefficients(at: u32, offset: u32) -> array<f32, 12> {
  var value: array<f32, 12>;
  for (var i = 0u; i<12u; i++) {
    value[i] = wf(at+offset+i);
  }
  return value;
}
fn legal(value: array<f32, 12>) -> bool {
  for (var c = 0u; c<3u; c++) {
    if (!finite(value[c]) || value[c]<0.0) {
      return false;
    }
    for (var term = 1u; term<4u; term++) {
      let v = value[term*3u+c];
      // Division avoids overflow at HDR; a nonzero directional term with zero
      // L0 cannot be produced by a nonnegative radiance measure.
      if (!finite(v) || (value[c] == 0.0 && v != 0.0)) {
        return false;
      }
      if (value[c]>0.0 && abs(v/value[c])>1.1547015) {
        return false;
      }
    }
  }
  return true;
}
fn interpolate(a: f32, b: f32, weight: f32) -> f32 {
  // Weighted terms avoid the b-a overflow of mix near the f32 limit.
  return a*(1.0-weight)+b*weight;
}
fn tangent(n: vec3f) -> mat2x3f {
  let a = select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(n.z)>0.9);
  let t = normalize(cross(a, n));
  return mat2x3f(t, cross(n, t));
}
fn patch_support(at: u32) -> SupportIdentity {
  return SupportIdentity(vec4u(world[at+8u], world[at+9u], world[at+10u], world[at+11u]),
    vec4u(world[at+12u], world[at+13u], world[at+14u], world[at+15u]),
    vec3u(world[at+17u], world[at+18u], world[at+19u]));
}
fn supports(at: u32, identity: SupportIdentity) -> bool {
  // All eleven dependency lanes remain exact; only meshlet/primitive may vary.
  return all(vec4u(world[at+8u], world[at+9u], world[at+10u], world[at+11u]) == identity.lineage) &&
    all(vec4u(world[at+12u], world[at+13u], world[at+14u], world[at+15u]) == identity.geometry) &&
    all(vec3u(world[at+17u], world[at+18u], world[at+19u]) == identity.material);
}
fn compatible(at: u32, p: vec3f, n: vec3f, distance: f32) -> bool {
  let delta = vec(at)-p;
  let normal = vec(at+4u);
  let plane = max(wf(at+7u), distance*settings.plane_scale);
  // Both endpoint planes must support this chord; a mean plane alone can
  // cancel the error and incorrectly join distinct thin surfaces.
  return dot(n, normal) >= settings.normal_cosine && abs(dot(delta, n)) <= plane && abs(dot(delta, normal)) <= plane && length(delta) <= distance;
}
fn find_from(position: vec3f, guide: vec3f, normal: vec3f, guide_normal: vec3f, identity: SupportIdentity, rank0: bool) -> u32 {
  // Cone direction selects the orientation address; it is not a replacement
  // geometric surface plane. Reject chords against the actual receiver normal.
  let primary_bin = vec2i(scgi_bin_coordinate(normal));
  for (var c = 0u; c<${plan.profile.cascades}u; c++) {
    let scale = wf(27u+c*4u);
    if (!(scale>0.0) || !scgi_inside_cascade(position, vec(8u), scale, ${plan.profile.resolution}u)) {
      continue;
    }
    let origin = bitcast<vec3i>(vec3u(world[40u+c*4u], world[41u+c*4u], world[42u+c*4u]));
    let center_coord = floor(position/scale);
    // Reconstructed points on a grid plane can round into either cell. Probe
    // both sides only at that boundary; keep the original plane/identity tests.
    // This is addressing tolerance, not a wider surface acceptance threshold.
    for (var side = 0u; side < 3u; side++) {
      var coord = center_coord;
      if (side != 0u) {
        let sign = select(-1.0, 1.0, side == 1u);
        coord = floor(position/scale + guide_normal * (sign * 0.0001));
        if (all(coord == center_coord)) {
          continue;
        }
      }
      let rel = coord-vec3f(origin);
      if (any(rel<vec3f(0.0)) || any(rel >= vec3f(${plan.profile.resolution}.0))) {
        continue;
      }
      let r = ${plan.profile.resolution};
      let xyz = ((vec3i(coord)%vec3i(r))+vec3i(r))%vec3i(r);
      // A curved receiver may have no patch in its exact orientation bin.
      // Search adjacent bins, accepting only the actual normal/plane tests.
      for (var orientation_tap = 0u; orientation_tap < 9u; orientation_tap++) {
        let step = (orientation_tap+4u)%9u;
        var selected_bin = primary_bin+vec2i(i32(step%3u)-1, i32(step/3u)-1);
        // The octahedral square folds at its edges. Adjacent south-facing
        // normals can occupy opposite corners; clamping loses that support.
        if (selected_bin.x < 0 || selected_bin.x > 3) {
          selected_bin.x = select(-1-selected_bin.x, 7-selected_bin.x, selected_bin.x > 3);
          selected_bin.y = 3-selected_bin.y;
        }
        if (selected_bin.y < 0 || selected_bin.y > 3) {
          selected_bin.y = select(-1-selected_bin.y, 7-selected_bin.y, selected_bin.y > 3);
          selected_bin.x = 3-selected_bin.x;
        }
        let cell = (c*${plan.profile.resolution ** 3}u+u32((xyz.x*r+xyz.y)*r+xyz.z))*16u+u32(selected_bin.y*4+selected_bin.x);
        let slot = world[MAP+cell*2u];
        if (!live(slot)) {
          continue;
        }
        let at = PATCH+slot*76u;
        if (world[at+23u] != world[MAP+cell*2u+1u] || !valid(at) || (rank0 && world[at+68u] != 0u) || !compatible(at, guide, guide_normal, scale*max(1.0, settings.radius))) {
          continue;
        }
        if (!supports(at, identity)) {
          continue;
        }
        return slot;
      }
    }
  }
  return 0xffffffffu;
}
struct Reconstruction {
  coefficients: array<f32, 12>,
  confidence: f32,
  weight: f32,
  maturity: f32,
}
fn reconstruct_cascade(position: vec3f, normal: vec3f, identity: SupportIdentity, c: u32) -> Reconstruction {
  var result: Reconstruction;
  let scale = wf(27u + c * 4u);
  // The receiver can lie just beyond the allocation sphere while a stored
  // representative lies inside it. Qualification is about the stored support,
  // as in jittered source lookup, not a second receiver allocation gate.
  if (!(scale > 0.0)) {
    return result;
  }
  let origin = bitcast<vec3i>(vec3u(world[40u + c * 4u], world[41u + c * 4u], world[42u + c * 4u]));
  let center = vec3i(floor(position / scale));
  let primary_bin = vec2i(scgi_bin_coordinate(normal));
  let radius = scale;
  var nearest = 0xffffffffu;
  var nearest_distance = 3.402823466e38;
  for (var neighbor = 0u; neighbor < 27u; neighbor++) {
    let coord = center + vec3i(i32(neighbor % 3u) - 1, i32((neighbor / 3u) % 3u) - 1, i32(neighbor / 9u) - 1);
    let rel = coord - origin;
    if (any(rel < vec3i(0)) || any(rel >= vec3i(${plan.profile.resolution}))) {
      continue;
    }
    let r = ${plan.profile.resolution};
    let xyz = ((coord % vec3i(r)) + vec3i(r)) % vec3i(r);
    let cell = (c * ${plan.profile.resolution ** 3}u + u32((xyz.x * r + xyz.y) * r + xyz.z)) * 16u;
    // One representative per spatial cell, not one vote per occupied oct bin.
    // Fold exactly as find_from; all candidate identities remain lossless.
    for (var direction = 0u; direction < 9u; direction++) {
      let step = (direction + 4u) % 9u;
      var bin = primary_bin + vec2i(i32(step % 3u) - 1, i32(step / 3u) - 1);
      if (bin.x < 0 || bin.x > 3) {
        bin.x = select(-1 - bin.x, 7 - bin.x, bin.x > 3);
        bin.y = 3 - bin.y;
      }
      if (bin.y < 0 || bin.y > 3) {
        bin.y = select(-1 - bin.y, 7 - bin.y, bin.y > 3);
        bin.x = 3 - bin.x;
      }
      let entry = MAP + (cell + u32(bin.y * 4 + bin.x)) * 2u;
      let slot = world[entry];
      if (!live(slot) || (scratch[VALID + slot] & 1u) == 0u) {
        continue;
      }
      let at = PATCH + slot * 76u;
      if (world[at + 23u] != world[entry + 1u] || !valid(at) || world[at + 68u] != 0u ||
          !supports(at, identity) || !compatible(at, position, normal, radius)) {
        continue;
      }
      let delta = vec(at) - position;
      let distance = dot(delta, delta);
      if (distance < nearest_distance) {
        nearest = slot;
        nearest_distance = distance;
      }
      let radial = max(0.0, 1.0 - distance / (radius * radius));
      let weight = radial * radial;
      if (weight > 0.0) {
        let fraction = weight / (result.weight + weight);
        for (var i = 0u; i < 12u; i++) {
          let value = select(bitcast<f32>(scratch[A1 + slot * 12u + i]), wf(at + 52u + i), settings.post != 0u);
          result.coefficients[i] = interpolate(result.coefficients[i], value, fraction);
        }
        result.confidence = interpolate(result.confidence, wf(at + 35u), fraction);
        // Maturity affects only the normalized fine/coarse support mixture,
        // never multiplies irradiance or turns a valid black sample invalid.
        result.maturity = interpolate(result.maturity, clamp(f32(world[at + 24u]) / 8.0, 0.125, 1.0), fraction);
        result.weight += weight;
        atomicMax(&control[16u + slot], settings.frame);
      }
      break;
    }
  }
  if (result.weight == 0.0 && nearest != 0xffffffffu) {
    let at = PATCH + nearest * 76u;
    for (var i = 0u; i < 12u; i++) {
      result.coefficients[i] = select(bitcast<f32>(scratch[A1 + nearest * 12u + i]), wf(at + 52u + i), settings.post != 0u);
    }
    result.confidence = wf(at + 35u);
    result.maturity = clamp(f32(world[at + 24u]) / 8.0, 0.125, 1.0);
    result.weight = 1.0;
    atomicMax(&control[16u + nearest], settings.frame);
  }
  return result;
}
@compute @workgroup_size(64) fn qualify(@builtin(global_invocation_id) id: vec3u) {
  if (!live(id.x)) {
    return;
  }
  let at = PATCH+id.x*76u;
  scratch[VALID+id.x] = 0u;
  if (world[at+39u] == 0u) {
    return;
  }
  if (!legal(coefficients(at, 40u))) {
    atomicOr(&control[1u], 1u);
    put(at+35u, 0.0);
    return;
  }
  if (!current(at)) {
    put(at+35u, wf(at+35u)*settings.revision_decay);
    world[CACHE+id.x*4u+1u] = 1u;
  }
  if (world[CACHE+id.x*4u+1u] != 0u) {
    put(at+35u, wf(at+35u)*settings.invalid_decay);
  }
  let age = settings.frame-min(settings.frame, world[at+29u]);
  if (age>settings.maximum_age) {
    put(at+35u, wf(at+35u)*settings.invalid_decay);
  }
  // A query topology revision lowers all confidence, including receivers
  // outside local old/new bounds, without clearing accumulated radiance.
  if (world[22u] != settings.geometry_epoch || scratch[${s("cacheSettings") + 14}u] != 0u) {
    put(at+35u, wf(at+35u)*settings.revision_decay);
    world[CACHE+id.x*4u+1u] = 1u;
  }
}
@compute @workgroup_size(64) fn integrate(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= min(scratch[COUNT], ${plan.profile.updates}u)) {
    return;
  }
  let slot = scratch[UPDATE + id.x];
  if (!live(slot)) {
    atomicOr(&control[1u], 2u);
    return;
  }
  let at = PATCH + slot * 76u;
  let raw = RAW + id.x * 16u;
  if (scratch[raw + 14u] != 1u || scratch[raw + 15u] != 0u || world[15u] != 0u) {
    put(at + 35u, wf(at + 35u) * settings.invalid_decay);
    scratch[VALID + slot] = scratch[VALID + slot] | 4u;
    return;
  }
  var sample: array<f32, 12>;
  for (var i = 0u; i < 12u; i++) {
    sample[i] = bitcast<f32>(scratch[raw + i]);
  }
  if (!legal(sample)) {
    atomicOr(&control[1u], 4u);
    put(at + 35u, 0.0);
    return;
  }
  let stale = !current(at) || world[CACHE + slot * 4u + 1u] != 0u;
  var previous_count = world[at + 39u];
  if (stale) {
    previous_count = 0u;
    scratch[VALID + slot] = 2u;
  }
  let count = min(previous_count + 1u, SCGI_FILTER_COUNT);
  for (var c = 0u; c < 3u; c++) {
    let old_mean = select(wf(at + 32u + c), 0.0, stale);
    let old_var = select(wf(at + 36u + c), 0.0, stale);
    let moments = scgi_short_moments(sample[c], old_mean, old_var, previous_count, settings.short_hysteresis);
    let weight = scgi_temporal_weight(count, moments.x, moments.y, wf(at + 40u + c),
      settings.short_hysteresis, settings.long_hysteresis, settings.drift_scale);
    for (var term = 0u; term < 4u; term++) {
      let i = term * 3u + c;
      put(at + 40u + i, interpolate(sample[i], wf(at + 40u + i), weight));
    }
    put(at + 32u + c, moments.x);
    put(at + 36u + c, moments.y);
  }
  // Statistical quality is observable, never a multiplier on known transport.
  put(at + 35u, 1.0 - 1.0 / f32(count + 1u));
  world[at + 39u] = count;
  world[at + 24u] = min(world[at + 24u], 0xfffffffeu) + 1u;
  world[at + 29u] = settings.frame;
  world[CACHE + slot * 4u + 1u] = 0u;
  for (var i = 0u; i < 4u; i++) {
    world[at + 64u + i] = world[4u + i];
  }
}
@compute @workgroup_size(64) fn spatial(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= K) {
    return;
  }
  for (var i = 0u; i < 12u; i++) {
    scratch[A1 + slot * 12u + i] = 0u;
  }
  if (!live(slot)) {
    return;
  }
  let at = PATCH + slot * 76u;
  if (!valid(at)) {
    return;
  }
  var result = coefficients(at, 40u);
  var weight = 1.0;
  let normal = vec(at + 4u);
  let basis = tangent(normal);
  let cascade = min(world[at + 21u], ${plan.profile.cascades - 1}u);
  let scale = wf(27u + cascade * 4u);
  if (settings.spatial != 0u) {
    let seed = scgi_patch_seed(slot, world[at + 23u]);
    let identity = patch_support(at);
    for (var tap = 0u; tap < settings.taps; tap++) {
      let jitter = scgi_kronecker2(seed, settings.frame * settings.taps + tap, 0u, 4u) * 2.0 - 1.0;
      let position = vec(at) + (basis[0] * jitter.x + basis[1] * jitter.y) * scale * settings.radius;
      let other = find_from(position, vec(at), normal, normal, identity, false);
      if (other == 0xffffffffu) {
        continue;
      }
      let b = PATCH + other * 76u;
      let tap_weight = max(0.0, 1.0 - length(jitter) * 0.70710678);
      let total = weight + tap_weight;
      for (var i = 0u; i < 12u; i++) {
        result[i] = interpolate(result[i], wf(b + 40u + i), tap_weight / total);
      }
      weight = total;
    }
  }
  if (!legal(result)) {
    atomicOr(&control[1u], 8u);
    return;
  }
  for (var i = 0u; i < 12u; i++) {
    scratch[A1 + slot * 12u + i] = bitcast < u32>(result[i]);
  }
  scratch[VALID + slot] = scratch[VALID + slot] | 1u;
}
@compute @workgroup_size(64) fn post(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (!live(slot)) {
    return;
  }
  let at = PATCH + slot * 76u;
  if ((scratch[VALID + slot] & 1u) == 0u) {
    world[at + 69u] = 0u;
    return;
  }
  if (valid(at) && world[at + 68u] == 0u) {
    atomicAdd(&control[4u], 1u);
  }
  var result: array<f32, 12>;
  for (var i = 0u; i < 12u; i++) {
    result[i] = bitcast<f32>(scratch[A1 + slot * 12u + i]);
  }
  if (settings.reset_post == 0u && (scratch[VALID + slot] & 4u) != 0u && valid(at)) {
    for (var c = 0u; c < 3u; c++) {
      atomicMax(&control[0u], world[at + 52u + c]);
    }
    return;
  }
  let reset = settings.reset_post != 0u || world[59u] != settings.filter_epoch || world[at + 69u] == 0u || !current(at) || world[CACHE + slot * 4u + 1u] != 0u || world[at + 39u] <= 1u || (scratch[VALID + slot] & 2u) != 0u;
  if (settings.post != 0u && !reset) {
    for (var c = 0u; c < 3u; c++) {
      let weight = scgi_temporal_weight(world[at + 39u], wf(at + 32u + c), wf(at + 36u + c), wf(at + 52u + c),
      settings.short_hysteresis, settings.long_hysteresis, settings.drift_scale);
      for (var term = 0u; term < 4u; term++) {
        let i = term * 3u + c;
        result[i] = interpolate(result[i], wf(at + 52u + i), weight);
      }
    }
  }
  if (!legal(result)) {
    atomicOr(&control[1u], 16u);
    world[at + 69u] = 0u;
    return;
  }
  for (var i = 0u; i < 12u; i++) {
    put(at + 52u + i, result[i]);
  }
  world[at + 69u] = select(0u, 2u, settings.post != 0u);
  if (valid(at)) {
    for (var c = 0u; c < 3u; c++) {
      atomicMax(&control[0u], bitcast < u32>(result[c]));
    }
  }
}
@compute @workgroup_size(1) fn publish() {
  let maximum = bitcast<f32>(atomicLoad(&control[0u]));
  var exponent = 0;
  if (maximum>0.0) {
    exponent = i32(clamp(ceil(log2(maximum)-14.0), -126.0, 113.0));
  }
  let scale = exp2(f32(exponent));
  world[58u] = bitcast<u32>(scale);
  world[59u] = settings.filter_epoch;
  world[22u] = settings.geometry_epoch;
  if (atomicLoad(&control[1u]) != 0u) {
    world[15u] = world[15u]|0x100u;
  }
}
@compute @workgroup_size(64) fn lookup(@builtin(global_invocation_id) id: vec3u) {
  let index = id.x;
  if (index >= settings.segment_count) {
    return;
  }
  var output: ScgiHalfField;
  // Struct zero initialization defines every background/odd/invalid lane.
  field[index] = output;
  if (world[15u] != 0u || atomicLoad(&control[4u]) == 0u) {
    return;
  }
  let anchor = anchors[index];
  if (anchor.positionValid[3] != 1.0 || !(anchor.depth>0.0)) {
    return;
  }
  let position = vec3f(anchor.positionValid[0], anchor.positionValid[1], anchor.positionValid[2]);
  let normal = vec3f(anchor.normal[0], anchor.normal[1], anchor.normal[2]);
  let identity = receiver_support(anchor.receiverReference);
  var result: array<f32, 12>;
  var total = 0.0;
  var confidence = 0.0;
  var remaining = 1.0;
  for (var c = 0u; c < ${plan.profile.cascades}u; c++) {
    let support = reconstruct_cascade(position, normal, identity, c);
    if (support.weight == 0.0) {
      continue;
    }
    let scale = wf(27u + c * 4u);
    let radius = scale * (${plan.profile.resolution}.0 * 0.5 - 0.5);
    // Retain a qualified outer-edge sample when no coarser support exists;
    // normalization preserves its energy. Never manufacture support outside
    // the candidate's exact identity/plane/radius acceptance.
    let edge = max(0.001, clamp((radius - length(position - vec(8u))) / scale, 0.0, 1.0));
    let blend = support.maturity * edge;
    let weight = remaining * blend;
    if (weight > 0.0) {
      let fraction = weight / (total + weight);
      for (var i = 0u; i < 12u; i++) {
        result[i] = interpolate(result[i], support.coefficients[i], fraction);
      }
      confidence = interpolate(confidence, support.confidence, fraction);
      total += weight;
    }
    remaining *= 1.0 - blend;
    if (remaining <= 0.000001) {
      break;
    }
  }
  if (total == 0.0) {
    atomicAdd(&control[2u], 1u);
  }
  if (total == 0.0 || !legal(result)) {
    return;
  }
  output.packedCoefficients = scgi_pack_irradiance(result, wf(58u));
  output.depth = anchor.depth;
  let n = normal/(abs(normal.x)+abs(normal.y)+abs(normal.z));
  var uv = n.xy;
  if (n.z<0.0) {
    uv = (vec2f(1.0)-abs(uv.yx))*select(vec2f(-1.0), vec2f(1.0), uv >= vec2f(0.0));
  }
  output.octNormal = pack2x16snorm(uv);
  output.sourcePixel = anchor.sourcePixel;
  // A valid field derives only from complete transport cohorts / compatible
  // cache seeds. Rays include first hits from the numerical origin offset;
  // no near-distance hole or screen-AO-conditioned source enters this field.
  output.confidenceFlags = scgi_irradiance_flags(wf(58u), confidence);
  output.receiverReference = anchor.receiverReference;
  field[index] = output;
}
@compute @workgroup_size(64)
fn touch(@builtin(global_invocation_id) id: vec3u) {
  if (!live(id.x)) {
    return;
  }
  let frame = atomicLoad(&control[16u+id.x]);
  if (frame != 0u) {
    world[PATCH+id.x*76u+28u] = frame;
  }
}
@compute @workgroup_size(64)
fn export_numeric(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < 64u) {
    numeric[id.x] = world[id.x];
  }
  if (id.x >= K) {
    return;
  }
  let source = PATCH + id.x * 76u;
  let destination = ${plan.numeric.ranges.irradiance!.offset / 4}u + id.x * 16u;
  // Full slot domain is written, including invalid/recycled slots. Only A0 has
  // a previous-frame consumer; A2/statistics remain ordered in-place state.
  for (var lane = 0u; lane < 16u; lane++) {
    numeric[destination + lane] = 0u;
  }
  if (!live(id.x)) {
    return;
  }
  numeric[destination] = world[source + 23u];
  numeric[destination + 1u] = world[source + 31u];
  numeric[destination + 2u] = world[source + 24u];
  numeric[destination + 3u] = u32(valid(source) && current(source) && world[15u] == 0u);
  for (var lane = 0u; lane < 12u; lane++) {
    numeric[destination + 4u + lane] = world[source + 40u + lane];
  }
}
`;
}
