import {GPU_INSTANCE_FLAGS as F,GPU_INSTANCE_RECORD_OFFSETS as O,GPU_INSTANCE_RECORD_STRIDE} from "../../gpu/GpuInstanceAbi.js";
import {giCwbvh8RefractTraceCore8InlineWgsl} from "./gi_cwbvh8.js";
import {giMissingLeafFeedbackWgsl} from "./gi_missing_leaf_feedback.js";
import {GI_SECONDARY_MATERIAL_WGSL} from "./gi_scene_material.js";
import {GI_SCENE_RAY_WGSL} from "./gi_scene_query.js";
import {GI_SECONDARY_MEDIUM_DEPTH} from "./gi_secondary_medium.js";
import {giForwardPathWgsl} from "./gi_forward_incident.js";

/** Sparse-by-lane initial medium occupancy & exterior witness.
 *  - Proves exact interior occupancy for certified closed oriented 2-manifold
 *    solids (single convex, non-convex, multi-component, and nested stacks up
 *    to GI_MEDIUM_MAX_DEPTH) using real certified volumeIds (>= 1, never 0)
 *    and multi-ray Jordan-Brouwer ordered crossing consistency.
 *  - Proves vacuum via boundary-free exterior rays + orthogonal micro-spans.
 *  - Uncertified, open, grazing, boundary-touching, or inconsistently
 *    overlapping interiors remain explicitly unknown (fail-closed). */
export function giSecondaryExteriorVacuumWgsl(medium:boolean,withWpo:boolean):string{return /* wgsl */`
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${giForwardPathWgsl(true,medium)}
${giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(32,1,undefined,false,withWpo),false)}
fn fgi_rgb_valid(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
@group(0) @binding(0) var<storage,read_write> paths:array<FgiPath>;
@group(0) @binding(1) var<storage,read> origins:array<vec4f>;
@group(0) @binding(2) var<storage,read> bounds:array<vec4f>;
@group(0) @binding(3) var<uniform> actual:vec4u;
@group(0) @binding(4) var<uniform> wave:vec4u;

fn exterior_status(start:vec3f,d:vec3f,t:f32,lid:u32)->u32{
  // Transparent is a conservative superset of every solid boundary. No
  // requireRefractive (>0.01 filter), castsShadow or camera-ray substitution.
  if (!(t > 0.0001 && t < 1.0e20)) {
    return RFR_QUERY_UNRESOLVED;
  }
  return rfr_trace_with_alpha_candidate(start, d, 0.0, t, 4u, 0xffffffffu, false, true, false, lid, vec3u(0u)).status;
}

// Actual f32 world geometry (same affine expression as the query's
// WPO base transform). Numerical guard bounds arithmetic on these represented
// points, not a fitted geometric tolerance.
fn solid_affine(ord:u32,word:u32)->vec4f{
  let base = shi_core_cfg.offsets0.z + ord * ${GPU_INSTANCE_RECORD_STRIDE/4}u + word;
  return bitcast<vec4f>(vec4u(
    shi_core_meta[base],
    shi_core_meta[base + 1u],
    shi_core_meta[base + 2u],
    shi_core_meta[base + 3u]
  ));
}

fn solid_world(ord:u32,v:vec3f)->vec3f{
  let a = solid_affine(ord, ${O.current_affine/4}u);
  let b = solid_affine(ord, ${O.current_affine/4+4}u);
  let c = solid_affine(ord, ${O.current_affine/4+8}u);
  return a.xyz * v.x + b.xyz * v.y + c.xyz * v.z + vec3f(a.w, b.w, c.w);
}

fn abs_cross(a:vec3f,b:vec3f)->vec3f{
  return a.yzx * b.zxy + a.zxy * b.yzx;
}

fn solid_point_behind(ord:u32,tri:GiCwbvh8Tri,p:vec3f,mirror:bool)->bool{
  let a = solid_world(ord, vec3f(tri.v0x, tri.v0y, tri.v0z));
  let b = solid_world(ord, vec3f(tri.v1x, tri.v1y, tri.v1z));
  let c = solid_world(ord, vec3f(tri.v2x, tri.v2y, tri.v2z));
  let e = b - a;
  let f = c - a;
  let q = p - a;
  let n = select(cross(e, f), -cross(e, f), mirror);
  // Conservative gamma bound for one subtract, cross and dot on represented
  // coordinates; tiny covers subnormal underflow. Do not classify on a plane.
  let gamma = 0.00000095367431640625;
  let tiny = 1.0e-36;
  let ae = abs(e);
  let af = abs(f);
  let aq = abs(q);
  let de = ae * gamma + vec3f(tiny);
  let df = af * gamma + vec3f(tiny);
  let dq = aq * gamma + vec3f(tiny);
  let dn = abs_cross(ae, df) + abs_cross(de, af) + abs_cross(de, df) + gamma * abs_cross(ae, af) + vec3f(tiny);
  let bound = dot(abs(n), dq) + dot(dn, aq + dq) + gamma * dot(abs(n), aq) + tiny;
  let signed = dot(n, q);
  return all(abs(n) < vec3f(1.0e20)) && bound >= 0.0 && signed < -bound;
}

fn solid_witness_dir(idx: u32) -> vec3f {
  // Three exact unit irrational-slope skewed directions avoid axis-aligned
  // box/prism edge alignment on the first attempts; three cardinal axes act
  // as independent fallbacks.
  switch (idx) {
    case 0u: { return vec3f(0.57735027, 0.70710678, 0.40824829); }
    case 1u: { return vec3f(-0.40824829, 0.57735027, -0.70710678); }
    case 2u: { return vec3f(0.70710678, -0.40824829, -0.57735027); }
    case 3u: { return vec3f(1.0, 0.0, 0.0); }
    case 4u: { return vec3f(0.0, 1.0, 0.0); }
    default: { return vec3f(0.0, 0.0, 1.0); }
  }
}

struct SolidCertRef {
  valid: bool,
  id: vec4u,
  desc: vec4u,
  optics: vec4f,
  volInfo: vec4u,
  rangeBase: u32,
  compBase: u32,
  mirror: bool,
}

fn solid_find_certified(boxIndex: u32, h: vec4u) -> SolidCertRef {
  var missing: SolidCertRef;
  let totalVecs = arrayLength(&bounds);
  var at = 1u + h.x * 2u;
  for (var j = 0u; j < h.w; j++) {
    if (at + GI_MEDIUM_CERT_HEADER_VEC4S > totalVecs) {
      return missing;
    }
    let id = bitcast<vec4u>(bounds[at]);
    let desc = bitcast<vec4u>(bounds[at + 1u]);
    let optics = bounds[at + 2u];
    let volInfo = bitcast<vec4u>(bounds[at + 3u]);
    let bodyVecs = desc.y + volInfo.w;
    if (desc.y == 0u || bodyVecs > totalVecs - at - GI_MEDIUM_CERT_HEADER_VEC4S) {
      return missing;
    }
    let rangeBase = at + GI_MEDIUM_CERT_HEADER_VEC4S;
    let compBase = rangeBase + desc.y;
    at = compBase + volInfo.w;
    if (desc.w != boxIndex) {
      continue;
    }
    let ord = id.x;
    if (
      ord >= shi_core_cfg.counts.x ||
      desc.z < 4u ||
      desc.z > 256u ||
      volInfo.x == 0u ||
      (volInfo.x & GI_MEDIUM_UNCERTIFIED_VOLUME_BIT) != 0u ||
      volInfo.y == 0u ||
      (volInfo.y > 1u && (volInfo.z & GI_MEDIUM_CERT_FLAG_HAS_COMPONENT_TABLE) == 0u)
    ) {
      return missing;
    }
    let flags = shi_inst_flags(ord);
    if (
      (flags & ${F.Active|F.Transparent|F.VirtualGeometry}u) != ${F.Active|F.Transparent|F.VirtualGeometry}u ||
      (flags & ${F.AlphaTested|F.WindAnimated|F.GeometryPending|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor}u) != 0u ||
      shi_inst_mat_slot(ord) != id.y ||
      id.y >= shi_optics_count()
    ) {
      return missing;
    }
    let row = shi_core_cfg.offsets0.z + ord * ${GPU_INSTANCE_RECORD_STRIDE/4}u;
    if (
      shi_core_meta[row + ${O.product_table_slot/4}u] != id.z ||
      shi_core_meta[row + ${O.geometry_generation/4}u] != id.w ||
      shi_core_meta[row + ${O.geometry_record_index/4}u] != desc.x
    ) {
      return missing;
    }
    let source = shi_load_optics(id.y);
    if (
      any(bitcast<vec4u>(source.sigmaAIor) != bitcast<vec4u>(optics)) ||
      !fgi_rgb_valid(optics.rgb) ||
      !(optics.w >= 1.0 && optics.w < 100.0)
    ) {
      return missing;
    }
    return SolidCertRef(
      true,
      id,
      desc,
      optics,
      volInfo,
      rangeBase,
      compBase,
      (flags & ${F.MirrorHandedness}u) != 0u
    );
  }
  return missing;
}

struct SolidRayCrossings {
  valid: bool,
  insideCount: u32,
  boundaries: array<GiMediumBoundary, ${GI_SECONDARY_MEDIUM_DEPTH}>,
  exitT: array<f32, ${GI_SECONDARY_MEDIUM_DEPTH}>,
}

// Ordered Jordan-Brouwer alternating crossing test along a single non-grazing,
// non-edge witness ray for a certified closed oriented 2-manifold (convex or
// non-convex, single or multi-component).
fn solid_trace_jordan_ray(
  p: vec3f,
  d: vec3f,
  cert: SolidCertRef,
  tmax: f32,
  lid: u32
) -> SolidRayCrossings {
  var out: SolidRayCrossings;
  var seenCount = 0u;
  var seenComp = array<u32, ${GI_SECONDARY_MEDIUM_DEPTH}>(0u, 0u, 0u, 0u);
  var seenWinding = array<i32, ${GI_SECONDARY_MEDIUM_DEPTH}>(0, 0, 0, 0);
  var seenLastSign = array<i32, ${GI_SECONDARY_MEDIUM_DEPTH}>(0, 0, 0, 0);
  var seenFirstExitT = array<f32, ${GI_SECONDARY_MEDIUM_DEPTH}>(0.0, 0.0, 0.0, 0.0);

  var cursor = vec3u(0u);
  var escaped = false;
  for (var stepIdx = 0u; stepIdx < 16u; stepIdx++) {
    let step = rfr_trace_with_alpha_candidate(p, d, 0.0, tmax, 4u, cert.id.x, false, false, false, lid, cursor);
    if (step.status == RFR_QUERY_UNRESOLVED || step.status == RFR_QUERY_ALPHA) {
      return out;
    }
    if (step.status == RFR_QUERY_MISS) {
      escaped = true;
      break;
    }
    if (step.status != RFR_QUERY_HIT) {
      return out;
    }
    let hitDist = bitcast<f32>(step.key.x);
    let baryW = 1.0 - step.barycentric.x - step.barycentric.y;
    if (
      !(hitDist > 0.0001) ||
      step.barycentric.x <= 0.0001 ||
      step.barycentric.y <= 0.0001 ||
      baryW <= 0.0001
    ) {
      return out;
    }
    let hit = rfr_decode_compact_hit(rfr_pack_compact(step, tmax), d);
    if (!hit.hit) {
      return out;
    }
    let nd = dot(hit.worldGeomNormal, d);
    if (abs(nd) <= 0.001) {
      return out;
    }
    var compId = 1u;
    if (cert.volInfo.y > 1u) {
      compId = gi_medium_cert_component(&bounds, cert.compBase, cert.volInfo.w, hit.origTriIdx);
      if (compId == 0u || compId > cert.volInfo.y) {
        return out;
      }
    }
    let sign = select(-1, 1, nd > 0.0);
    var slot = seenCount;
    for (var s = 0u; s < seenCount; s++) {
      if (seenComp[s] == compId) {
        slot = s;
        break;
      }
    }
    if (slot == seenCount) {
      if (seenCount >= GI_MEDIUM_MAX_DEPTH) {
        return out;
      }
      seenComp[slot] = compId;
      seenCount++;
    } else if (seenLastSign[slot] == sign) {
      // Non-alternating crossing on a closed oriented 2-manifold -> reject ray.
      return out;
    }
    seenLastSign[slot] = sign;
    seenWinding[slot] += sign;
    if (sign == 1 && seenFirstExitT[slot] == 0.0) {
      seenFirstExitT[slot] = hit.hitT;
    }
    cursor = step.key;
  }
  if (!escaped) {
    return out;
  }

  for (var s = 0u; s < seenCount; s++) {
    let w = seenWinding[s];
    if (w != 0 && w != 1) {
      return out;
    }
    if (w == 1) {
      if (!(seenFirstExitT[s] > 0.0001) || out.insideCount >= GI_MEDIUM_MAX_DEPTH) {
        return out;
      }
      let volumeId = cert.volInfo.x + (seenComp[s] - 1u);
      out.boundaries[out.insideCount] = GiMediumBoundary(
        gi_medium_volume_identity(cert.id.x, volumeId, cert.id.z, cert.id.w),
        cert.optics
      );
      out.exitT[out.insideCount] = seenFirstExitT[s];
      out.insideCount++;
    }
  }
  out.valid = true;
  return out;
}

// Fast exact convex witness for a single-component proven-convex shell.
fn solid_convex_single_inside(p: vec3f, boxIndex: u32, cert: SolidCertRef, lid: u32) -> GiPathMedium {
  var unknown: GiPathMedium;
  if (cert.volInfo.y != 1u || (cert.volInfo.z & GI_MEDIUM_CERT_FLAG_ALL_CONVEX) == 0u) {
    return unknown;
  }
  var count = 0u;
  for (var k = 0u; k < cert.desc.y; k++) {
    let range = bitcast<vec4u>(bounds[cert.rangeBase + k]);
    if (
      range.x >= arrayLength(&shi_cwbvh8_tris) ||
      range.y == 0u ||
      range.y > arrayLength(&shi_cwbvh8_tris) - range.x ||
      range.y > cert.desc.z - count
    ) {
      return unknown;
    }
    count += range.y;
    for (var t = 0u; t < range.y; t++) {
      if (!solid_point_behind(cert.id.x, shi_cwbvh8_tris[range.x + t], p, cert.mirror)) {
        return unknown;
      }
    }
  }
  if (count != cert.desc.z) {
    return unknown;
  }
  let lo = bounds[1u + 2u * boxIndex].xyz;
  let hi = bounds[2u + 2u * boxIndex].xyz;
  var tried = 0u;
  for (var attempt = 0u; attempt < 6u; attempt++) {
    var face = 6u;
    var best = -1.0;
    for (var f = 0u; f < 6u; f++) {
      if ((tried & (1u << f)) == 0u) {
        let axis = f >> 1u;
        let span = select(p[axis] - lo[axis], hi[axis] - p[axis], (f & 1u) != 0u);
        if (span > best) {
          best = span;
          face = f;
        }
      }
    }
    if (face >= 6u || best <= 0.0001) {
      return unknown;
    }
    tried |= 1u << face;
    var d = vec3f(0.0);
    d[face >> 1u] = select(-1.0, 1.0, (face & 1u) != 0u);
    let tmax = best + max(0.001, abs(best) * 0.000001);
    let exitHit = rfr_trace_with_alpha_candidate(p, d, 0.0, tmax, 4u, cert.id.x, false, false, false, lid, vec3u(0u));
    if (exitHit.status == RFR_QUERY_UNRESOLVED || exitHit.status == RFR_QUERY_ALPHA) {
      return unknown;
    }
    if (exitHit.status != RFR_QUERY_HIT) {
      continue;
    }
    let hit = rfr_decode_compact_hit(rfr_pack_compact(exitHit, tmax), d);
    if (!hit.hit || !(dot(hit.worldGeomNormal, d) > 0.000001)) {
      continue;
    }
    let after = rfr_trace_with_alpha_candidate(p, d, 0.0, tmax, 4u, cert.id.x, false, false, false, lid, exitHit.key);
    if (after.status == RFR_QUERY_UNRESOLVED || after.status == RFR_QUERY_ALPHA) {
      return unknown;
    }
    if (after.status != RFR_QUERY_MISS) {
      continue;
    }
    var state = gi_medium_vacuum(wave.z);
    state.header.x = 1u;
    state.boundaries[0] = GiMediumBoundary(
      gi_medium_volume_identity(cert.id.x, cert.volInfo.x, cert.id.z, cert.id.w),
      cert.optics
    );
    return state;
  }
  return unknown;
}

// General certified interior occupancy across 1..GI_MEDIUM_MAX_DEPTH containing
// solid boxes (convex, non-convex, multi-component, or strictly nested).
// Returns a valid GiPathMedium with depth >= 1 when proven inside; otherwise
// returns invalid (caller then runs exterior vacuum proof if depth == 0).
fn solid_resolve_general_inside(
  p: vec3f,
  boxIds: array<u32, ${GI_SECONDARY_MEDIUM_DEPTH}>,
  boxCount: u32,
  h: vec4u,
  lid: u32
) -> GiPathMedium {
  var unknown: GiPathMedium;
  if (boxCount == 0u || boxCount > GI_MEDIUM_MAX_DEPTH || h.w == 0u) {
    return unknown;
  }
  var certs: array<SolidCertRef, ${GI_SECONDARY_MEDIUM_DEPTH}>;
  var boxTmax = array<f32, ${GI_SECONDARY_MEDIUM_DEPTH}>(0.0, 0.0, 0.0, 0.0);
  for (var b = 0u; b < boxCount; b++) {
    let cert = solid_find_certified(boxIds[b], h);
    if (!cert.valid) {
      return unknown;
    }
    certs[b] = cert;
    let lo = bounds[1u + 2u * boxIds[b]].xyz;
    let hi = bounds[2u + 2u * boxIds[b]].xyz;
    let diag = length(hi - lo);
    boxTmax[b] = diag + max(0.01, diag * 0.001);
  }

  // Fast single-box convex exact proof (zero regression on convex glass).
  if (boxCount == 1u) {
    let fastConvex = solid_convex_single_inside(p, boxIds[0], certs[0], lid);
    if (gi_medium_valid(fastConvex, wave.z)) {
      return fastConvex;
    }
  }

  // General multi-ray Jordan-Brouwer ordered crossing proof:
  // require 2 independent rays to agree for depth <= 1, and 3 independent rays
  // to agree on identical outer-to-inner exit order for nested depth > 1.
  var agreedRays = 0u;
  var refCount = 0u;
  var refBoundaries: array<GiMediumBoundary, ${GI_SECONDARY_MEDIUM_DEPTH}>;

  for (var dirIdx = 0u; dirIdx < 6u; dirIdx++) {
    let d = solid_witness_dir(dirIdx);
    var curCount = 0u;
    var curBoundaries: array<GiMediumBoundary, ${GI_SECONDARY_MEDIUM_DEPTH}>;
    var curExitT = array<f32, ${GI_SECONDARY_MEDIUM_DEPTH}>(0.0, 0.0, 0.0, 0.0);
    var rayValid = true;

    for (var b = 0u; b < boxCount; b++) {
      let res = solid_trace_jordan_ray(p, d, certs[b], boxTmax[b], lid);
      if (!res.valid) {
        rayValid = false;
        break;
      }
      for (var k = 0u; k < res.insideCount; k++) {
        if (curCount >= GI_MEDIUM_MAX_DEPTH) {
          return unknown;
        }
        curBoundaries[curCount] = res.boundaries[k];
        curExitT[curCount] = res.exitT[k];
        curCount++;
      }
    }
    if (!rayValid) {
      continue;
    }

    // Sort by descending exitT: outermost shell (largest exitT) at index 0,
    // innermost shell (smallest exitT) at index curCount - 1.
    for (var a = 0u; a < curCount; a++) {
      for (var b = a + 1u; b < curCount; b++) {
        if (curExitT[b] > curExitT[a]) {
          let tmpT = curExitT[a];
          curExitT[a] = curExitT[b];
          curExitT[b] = tmpT;
          let tmpB = curBoundaries[a];
          curBoundaries[a] = curBoundaries[b];
          curBoundaries[b] = tmpB;
        }
      }
    }

    // Strictly nested shells must have well-separated exit distances along d.
    var orderSeparated = true;
    for (var k = 0u; k + 1u < curCount; k++) {
      if (!(curExitT[k] > curExitT[k + 1u] + 0.0001)) {
        orderSeparated = false;
        break;
      }
    }
    if (!orderSeparated) {
      continue;
    }

    if (agreedRays == 0u) {
      refCount = curCount;
      refBoundaries = curBoundaries;
      agreedRays = 1u;
    } else {
      if (curCount != refCount) {
        return unknown;
      }
      for (var k = 0u; k < refCount; k++) {
        if (!all(curBoundaries[k].identity == refBoundaries[k].identity)) {
          // Disagreement in membership or nesting order (e.g. overlapping
          // non-nested solids) -> fail-closed unknown.
          return unknown;
        }
      }
      agreedRays++;
    }

    let neededRays = select(2u, 3u, refCount > 1u);
    if (agreedRays >= neededRays) {
      if (refCount == 0u) {
        // Proven outside all certified containing boxes; fall through to
        // exterior vacuum check to double-certify against any other boundaries.
        return unknown;
      }
      var state = gi_medium_vacuum(wave.z);
      state.header.x = refCount;
      for (var k = 0u; k < refCount; k++) {
        state.boundaries[k] = refBoundaries[k];
      }
      return state;
    }
  }
  return unknown;
}

@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
  let i = id.x;
  if (i >= actual.w || i >= wave.y || i >= arrayLength(&paths) || i >= arrayLength(&origins)) {
    return;
  }
  if (gi_medium_valid(paths[i].medium, wave.z) || (wave.w & 768u) != 0u || origins[i].w != 1.0 || arrayLength(&bounds) == 0u) {
    return;
  }
  let p = origins[i].xyz;
  let h = bitcast<vec4u>(bounds[0]);
  if (h.y != 1u || h.z != wave.z || h.x == 0u || h.x > (arrayLength(&bounds) - 1u) / 2u || !all(abs(p) < vec3f(1.0e18))) {
    return;
  }
  var lo = vec3f(1.0e20);
  var hi = vec3f(-1.0e20);
  var ambiguous = false;
  var ambiguousCount = 0u;
  var boxIds = array<u32, ${GI_SECONDARY_MEDIUM_DEPTH}>(0u, 0u, 0u, 0u);
  for (var j = 0u; j < h.x; j++) {
    let a = bounds[1u + 2u * j].xyz;
    let b = bounds[2u + 2u * j].xyz;
    if (!all(a <= b) || !all(abs(a) < vec3f(1.0e18)) || !all(abs(b) < vec3f(1.0e18))) {
      return;
    }
    if (all(p >= a) && all(p <= b)) {
      ambiguous = true;
      if (ambiguousCount < GI_MEDIUM_MAX_DEPTH) {
        boxIds[ambiguousCount] = j;
      }
      ambiguousCount += 1u;
    }
    lo = min(lo, a);
    hi = max(hi, b);
  }
  if (!ambiguous) {
    return;
  }
  if (ambiguousCount <= GI_MEDIUM_MAX_DEPTH && h.w > 0u) {
    let inside = solid_resolve_general_inside(p, boxIds, ambiguousCount, h, lid);
    if (gi_medium_valid(inside, wave.z)) {
      paths[i].medium = inside;
      return;
    }
  }
  // Scale-relative roundoff guard plus minimal clearance over rfr_trace's 5e-5
  // near clamp so near-glass opaque points (> 30 um clear) are not falsely cut.
  let magnitude = max(max(abs(p), abs(lo)), abs(hi));
  let scaleGuard = magnitude * vec3f(0.00000095367431640625);
  let startPad = max(vec3f(0.0001), scaleGuard * 2.0);
  let witnessPost = max(vec3f(0.00002), scaleGuard);
  let orthoHalf = max(vec3f(0.00008), scaleGuard * 2.0 + vec3f(0.00005));
  let orthoPost = max(vec3f(0.00003), scaleGuard);
  var tried = 0u;
  var witnessAxis = 3u;
  for (var k = 0u; k < 6u; k++) {
    var face = 6u;
    var best = 1.0e20;
    for (var j = 0u; j < 6u; j++) {
      if ((tried & (1u << j)) != 0u) {
        continue;
      }
      let axis = j >> 1u;
      let cost = select(p[axis] - lo[axis], hi[axis] - p[axis], (j & 1u) != 0u);
      if (cost < best) {
        best = cost;
        face = j;
      }
    }
    if (face >= 6u) {
      return;
    }
    tried |= 1u << face;
    let axis = face >> 1u;
    let high = (face & 1u) != 0u;
    var d = vec3f(0.0);
    d[axis] = select(1.0, -1.0, high);
    var start = p;
    start[axis] = select(lo[axis] - startPad[axis], hi[axis] + startPad[axis], high);
    if (!select(start[axis] < lo[axis], start[axis] > hi[axis], high)) {
      return;
    }
    let dist = abs(p[axis] - start[axis]) + witnessPost[axis];
    let status = exterior_status(start, d, dist, lid);
    if (status == RFR_QUERY_MISS) {
      witnessAxis = axis;
      break;
    }
    if (status != RFR_QUERY_HIT) {
      return;
    }
  }
  if (witnessAxis >= 3u) {
    return;
  }
  // A ray tangent to an open or closed boundary is not a point-membership
  // witness. The exterior ray certifies its axis; the two orthogonal micro-spans
  // straddle p across [p - (orthoHalf - 5e-5), p + orthoPost] to guard any
  // nondegenerate triangle containing p without probing into adjacent panels.
  for (var axis = 0u; axis < 3u; axis++) {
    if (axis == witnessAxis) {
      continue;
    }
    var d = vec3f(0.0);
    d[axis] = 1.0;
    var start = p;
    start[axis] -= orthoHalf[axis];
    let end = p[axis] + orthoPost[axis];
    if (!(start[axis] < p[axis] && end > p[axis])) {
      return;
    }
    if (exterior_status(start, d, end - start[axis], lid) != RFR_QUERY_MISS) {
      return;
    }
  }
  paths[i].medium = gi_medium_vacuum(wave.z);
}
`;}
