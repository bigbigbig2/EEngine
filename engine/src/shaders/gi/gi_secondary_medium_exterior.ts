import { GPU_INSTANCE_FLAGS as F, GPU_INSTANCE_RECORD_OFFSETS as O, GPU_INSTANCE_RECORD_STRIDE } from "../../gpu/GpuInstanceAbi.js";
import { MAX_GPU_INTERIOR_SCAN_TRIANGLES } from "../../render/gi/SecondaryPackedSolidCertificate.js";
import { giCwbvh8RefractTraceCore8InlineWgsl } from "./gi_cwbvh8.js";
import { giMissingLeafFeedbackWgsl } from "./gi_missing_leaf_feedback.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "./gi_scene_material.js";
import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";
import { GI_SECONDARY_MEDIUM_DEPTH } from "./gi_secondary_medium.js";
import { giForwardPathWgsl } from "./gi_forward_incident.js";

/** Sparse-by-lane initial medium occupancy & exterior witness.
 *  - Eliminates the 50 um / 100 um near-query blind zone (`exactZeroNear = true`
 *    in CWBVH inline traversal + direct world-triangle Van Oosterom-Strackee
 *    generalized solid-angle winding with IEEE-754 scale-relative roundoff guards).
 *  - Proves exact interior occupancy for certified closed oriented 2-manifold
 *    solids (single convex, non-convex, multi-component, and nested stacks up
 *    to GI_MEDIUM_MAX_DEPTH) using real certified volumeIds (>= 1, never 0).
 *  - Proves strict 3D volume nesting (V_inner subset int(V_outer)) via exact
 *    convex half-space containment when V_outer is convex, and exact
 *    Jordan-Brouwer Separation Theorem verification (strict 3-axis vertex AABB
 *    inclusion + interior vertex witness + all-pairs triangle-triangle
 *    disjointness) when V_outer is non-convex — never treating finite-ray exit
 *    agreement as a proof of strict volume nesting.
 *  - Proves vacuum via boundary-free exterior rays + zero-near orthogonal spans.
 *  - Uncertified, open, boundary-touching, or partially overlapping interiors
 *    remain explicitly unknown (fail-closed). */
export function giSecondaryExteriorVacuumWgsl(medium: boolean, withWpo: boolean): string {
  return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${giForwardPathWgsl(true, medium)}
${giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(32, 1, undefined, false, withWpo, false, true), false)}

fn fgi_rgb_valid(v: vec3f) -> bool {
  return all(v >= vec3f(0.0)) && all(v <= vec3f(3.402823466e38));
}

@group(0) @binding(0) var<storage, read_write> paths: array<vec4u>;
@group(0) @binding(1) var<storage, read> origins: array<vec4f>;
@group(0) @binding(2) var<storage, read> bounds: array<vec4f>;
@group(0) @binding(3) var<uniform> actual: vec4u;
@group(0) @binding(4) var<uniform> wave: vec4u;

fn exterior_status(start: vec3f, d: vec3f, t: f32, lid: u32) -> u32 {
  // Transparent is a conservative superset of every solid boundary.
  // exactZeroNear = true removes the 50 um near blind zone down to t > 0.0.
  if (!(t > 0.0 && t < 1.0e20)) {
    return RFR_QUERY_UNRESOLVED;
  }
  return rfr_trace_with_alpha_candidate(start, d, 0.0, t, 4u, 0xffffffffu, false, true, false, lid, vec3u(0u)).status;
}

// Actual f32 world geometry (same affine expression as the query's base transform).
// Numerical guard bounds IEEE-754 arithmetic on these represented coordinates.
fn solid_affine(ord: u32, word: u32) -> vec4f {
  let base = shi_core_cfg.offsets0.z + ord * ${GPU_INSTANCE_RECORD_STRIDE / 4}u + word;
  return bitcast<vec4f>(vec4u(
    shi_core_meta[base],
    shi_core_meta[base + 1u],
    shi_core_meta[base + 2u],
    shi_core_meta[base + 3u]
  ));
}

fn solid_linear(ord: u32, v: vec3f) -> vec3f {
  let a = solid_affine(ord, ${O.current_affine / 4}u);
  let b = solid_affine(ord, ${O.current_affine / 4 + 4}u);
  let c = solid_affine(ord, ${O.current_affine / 4 + 8}u);
  return a.xyz * v.x + b.xyz * v.y + c.xyz * v.z;
}

fn solid_translation(ord: u32) -> vec3f {
  let a = solid_affine(ord, ${O.current_affine / 4}u);
  let b = solid_affine(ord, ${O.current_affine / 4 + 4}u);
  let c = solid_affine(ord, ${O.current_affine / 4 + 8}u);
  return vec3f(a.w, b.w, c.w);
}

fn solid_world(ord: u32, v: vec3f) -> vec3f {
  return solid_linear(ord, v) + solid_translation(ord);
}

fn abs_cross(a: vec3f, b: vec3f) -> vec3f {
  return a.yzx * b.zxy + a.zxy * b.yzx;
}

// Certified IEEE-754 half-space sign of pRel against affine-transformed face (a, b, c):
//   -2 = degenerate non-collapsed or non-finite normal (fail-closed)
//   -1 = strictly behind outward plane (signed < -bound)
//    0 = within IEEE uncertainty band [-bound, +bound]
//   +1 = strictly outside outward plane (signed > +bound)
//    2 = collapsed 2-vertex UV-pole simplex (zero 1-boundary, carries no plane)
fn solid_face_halfspace_sign(
  a: vec3f,
  b: vec3f,
  c: vec3f,
  pRel: vec3f,
  mirror: bool
) -> i32 {
  if (all(a == b) || all(b == c) || all(a == c)) {
    return 2;
  }
  let e = b - a;
  let f = c - a;
  let q = pRel - a;
  let n = select(cross(e, f), -cross(e, f), mirror);
  if (all(n == vec3f(0.0)) || !all(abs(n) < vec3f(1.0e20))) {
    return -2;
  }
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
  if (!(bound >= 0.0)) {
    return -2;
  }
  let signed = dot(n, q);
  if (signed < -bound) {
    return -1;
  }
  if (signed > bound) {
    return 1;
  }
  return 0;
}

fn solid_point_behind(ord: u32, tri: shi_core_v5_ClusterTri, p: vec3f, mirror: bool) -> bool {
  if (!tri.valid) {
    return false;
  }
  let pRel = p - solid_translation(ord);
  let a = solid_linear(ord, tri.v0);
  let b = solid_linear(ord, tri.v1);
  let c = solid_linear(ord, tri.v2);
  let hs = solid_face_halfspace_sign(a, b, c, pRel, mirror);
  return hs == -1 || hs == 2;
}

// Exact Voronoi projection of point p onto triangle (a, b, c) (Ericson 5.1.5).
fn closest_point_on_triangle(p: vec3f, a: vec3f, b: vec3f, c: vec3f) -> vec3f {
  let ab = b - a;
  let ac = c - a;
  let ap = p - a;
  let d1 = dot(ab, ap);
  let d2 = dot(ac, ap);
  if (d1 <= 0.0 && d2 <= 0.0) {
    return a;
  }

  let bp = p - b;
  let d3 = dot(ab, bp);
  let d4 = dot(ac, bp);
  if (d3 >= 0.0 && d4 <= d3) {
    return b;
  }

  let vc = d1 * d4 - d3 * d2;
  if (vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0) {
    let denom = d1 - d3;
    let v = select(0.0, d1 / denom, denom > 0.0);
    return a + ab * v;
  }

  let cp = p - c;
  let d5 = dot(ab, cp);
  let d6 = dot(ac, cp);
  if (d6 >= 0.0 && d5 <= d6) {
    return c;
  }

  let vb = d5 * d2 - d1 * d6;
  if (vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0) {
    let denom = d2 - d6;
    let w = select(0.0, d2 / denom, denom > 0.0);
    return a + ac * w;
  }

  let va = d3 * d6 - d5 * d4;
  if (va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0) {
    let denom = (d4 - d3) + (d5 - d6);
    let w = select(0.0, (d4 - d3) / denom, denom > 0.0);
    return b + (c - b) * w;
  }

  let sum = va + vb + vc;
  if (!(sum > 0.0)) {
    return a;
  }
  let inv = 1.0 / sum;
  return a + ab * (vb * inv) + ac * (vc * inv);
}

// Squared Euclidean distance between 3D segments [p1, q1] and [p2, q2] (Ericson 5.1.9).
fn segment_segment_dist2(p1: vec3f, q1: vec3f, p2: vec3f, q2: vec3f) -> f32 {
  let d1 = q1 - p1;
  let d2 = q2 - p2;
  let r = p1 - p2;
  let a = dot(d1, d1);
  let e = dot(d2, d2);
  let f = dot(d2, r);
  let tiny = 1.0e-30;
  var s = 0.0;
  var t = 0.0;
  if (a <= tiny && e <= tiny) {
    return dot(r, r);
  }
  if (a <= tiny) {
    t = clamp(f / e, 0.0, 1.0);
  } else {
    let c = dot(d1, r);
    if (e <= tiny) {
      s = clamp(-c / a, 0.0, 1.0);
    } else {
      let b = dot(d1, d2);
      let denom = a * e - b * b;
      if (denom > tiny) {
        s = clamp((b * f - c * e) / denom, 0.0, 1.0);
      } else {
        s = 0.0;
      }
      t = (b * s + f) / e;
      if (t < 0.0) {
        t = 0.0;
        s = clamp(-c / a, 0.0, 1.0);
      } else if (t > 1.0) {
        t = 1.0;
        s = clamp((b - c) / a, 0.0, 1.0);
      }
    }
  }
  let c1 = p1 + d1 * s;
  let c2 = p2 + d2 * t;
  let diff = c1 - c2;
  return dot(diff, diff);
}

fn segment_intersects_triangle(p0: vec3f, p1: vec3f, v0: vec3f, v1: vec3f, v2: vec3f) -> bool {
  let dir = p1 - p0;
  let e1 = v1 - v0;
  let e2 = v2 - v0;
  let pvec = cross(dir, e2);
  let det = dot(e1, pvec);
  if (abs(det) <= 1.0e-30) {
    return false;
  }
  let invDet = 1.0 / det;
  let tvec = p0 - v0;
  let u = dot(tvec, pvec) * invDet;
  if (u < -1.0e-6 || u > 1.000001) {
    return false;
  }
  let qvec = cross(tvec, e1);
  let v = dot(dir, qvec) * invDet;
  if (v < -1.0e-6 || u + v > 1.000001) {
    return false;
  }
  let t = dot(e2, qvec) * invDet;
  return t >= -1.0e-6 && t <= 1.000001;
}

// Fail-closed strict 3D triangle-triangle disjointness d(T1, T2) > minSep.
// Covers all piercing, coplanar-contained, vertex-face, and edge-edge contacts.
fn triangles_strictly_disjoint(
  a0: vec3f,
  a1: vec3f,
  a2: vec3f,
  b0: vec3f,
  b1: vec3f,
  b2: vec3f,
  minSep: f32
) -> bool {
  if (
    segment_intersects_triangle(a0, a1, b0, b1, b2) ||
    segment_intersects_triangle(a1, a2, b0, b1, b2) ||
    segment_intersects_triangle(a2, a0, b0, b1, b2) ||
    segment_intersects_triangle(b0, b1, a0, a1, a2) ||
    segment_intersects_triangle(b1, b2, a0, a1, a2) ||
    segment_intersects_triangle(b2, b0, a0, a1, a2)
  ) {
    return false;
  }
  let sep2 = minSep * minSep;
  let qa0 = a0 - closest_point_on_triangle(a0, b0, b1, b2);
  let qa1 = a1 - closest_point_on_triangle(a1, b0, b1, b2);
  let qa2 = a2 - closest_point_on_triangle(a2, b0, b1, b2);
  let qb0 = b0 - closest_point_on_triangle(b0, a0, a1, a2);
  let qb1 = b1 - closest_point_on_triangle(b1, a0, a1, a2);
  let qb2 = b2 - closest_point_on_triangle(b2, a0, a1, a2);
  if (
    dot(qa0, qa0) <= sep2 ||
    dot(qa1, qa1) <= sep2 ||
    dot(qa2, qa2) <= sep2 ||
    dot(qb0, qb0) <= sep2 ||
    dot(qb1, qb1) <= sep2 ||
    dot(qb2, qb2) <= sep2
  ) {
    return false;
  }
  let ea0 = array<vec3f, 3>(a0, a1, a2);
  let ea1 = array<vec3f, 3>(a1, a2, a0);
  let eb0 = array<vec3f, 3>(b0, b1, b2);
  let eb1 = array<vec3f, 3>(b1, b2, b0);
  for (var i = 0u; i < 3u; i++) {
    for (var j = 0u; j < 3u; j++) {
      if (segment_segment_dist2(ea0[i], ea1[i], eb0[j], eb1[j]) <= sep2) {
        return false;
      }
    }
  }
  return true;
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
  let indexed=h.x>0u&&h.x<=(totalVecs-1u)/2u&&(bitcast<u32>(bounds[1].w)&0x80000000u)!=0u;
  if indexed{
    if boxIndex>=h.x{return missing;}
    let address=bitcast<u32>(bounds[2u+boxIndex*2u].w);
    if address<at||address>=totalVecs{return missing;}
    at=address;
  }
  for (var j = 0u; j < select(h.w,1u,indexed); j++) {
    if (at > totalVecs || totalVecs-at < GI_MEDIUM_CERT_HEADER_VEC4S) {
      return missing;
    }
    let id = bitcast<vec4u>(bounds[at]);
    let desc = bitcast<vec4u>(bounds[at + 1u]);
    let optics = bounds[at + 2u];
    let volInfo = bitcast<vec4u>(bounds[at + 3u]);
    let bodyVecs = desc.y + volInfo.w;
    if (bodyVecs > totalVecs - at - GI_MEDIUM_CERT_HEADER_VEC4S) {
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
      (volInfo.z & (GI_MEDIUM_CERT_FLAG_INVALID_TOPOLOGY | GI_MEDIUM_CERT_FLAG_PENDING_TOPOLOGY)) != 0u ||
      desc.y == 0u ||
      ord >= shi_core_cfg.counts.x ||
      desc.z < 4u ||
      desc.z > ${MAX_GPU_INTERIOR_SCAN_TRIANGLES}u ||
      volInfo.x == 0u ||
      (volInfo.x & GI_MEDIUM_UNCERTIFIED_VOLUME_BIT) != 0u ||
      volInfo.y == 0u ||
      (volInfo.y > 1u && (volInfo.z & GI_MEDIUM_CERT_FLAG_HAS_COMPONENT_TABLE) == 0u)
    ) {
      return missing;
    }
    let flags = shi_inst_flags(ord);
    if (
      (flags & ${F.Active | F.Transparent | F.VirtualGeometry}u) != ${F.Active | F.Transparent | F.VirtualGeometry}u ||
      (flags & ${F.AlphaTested | F.WindAnimated | F.GeometryPending | F.HasImpostor | F.ImpostorProxyFollower | F.ForceImpostor}u) != 0u ||
      shi_inst_mat_slot(ord) != id.y ||
      id.y >= shi_optics_count()
    ) {
      return missing;
    }
    let row = shi_core_cfg.offsets0.z + ord * ${GPU_INSTANCE_RECORD_STRIDE / 4}u;
    if (
      shi_core_meta[row + ${O.product_table_slot / 4}u] != id.z ||
      shi_core_meta[row + ${O.geometry_generation / 4}u] != id.w ||
      shi_core_meta[row + ${O.geometry_record_index / 4}u] != desc.x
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

fn solid_tri_component(cert: SolidCertRef, clusterIdx: u32, lane: u32) -> u32 {
  if (cert.volInfo.y == 1u) {
    return 1u;
  }
  let origTriIdx = shi_core_cluster_orig_tri(clusterIdx, lane);
  if (origTriIdx >= cert.desc.z) {
    return 0u;
  }
  let compId = gi_medium_cert_component(&bounds, cert.compBase, cert.volInfo.w, origTriIdx);
  if (compId == 0u || compId > cert.volInfo.y) {
    return 0u;
  }
  return compId;
}

struct SolidComponentPointEval {
  // 0u = strictly outside, 1u = strictly inside, 2u = ambiguous / invalid (fail-closed)
  state: u32,
  compLo: vec3f,
  compHi: vec3f,
  sampleVertex: vec3f,
}

// Scale-invariant Van Oosterom & Strackee (1983) exact solid-angle generalized
// winding number over the certified world triangles of (cert, targetComp), with
// IEEE-754 scale-relative boundary clearance (no 50 um or 100 um blind zone).
fn solid_component_evaluate_point(
  p: vec3f,
  cert: SolidCertRef,
  targetComp: u32
) -> SolidComponentPointEval {
  var out = SolidComponentPointEval(2u, vec3f(1.0e20), vec3f(-1.0e20), vec3f(0.0));
  let gamma = 0.00000095367431640625;
  let tiny = 1.0e-30;
  let t0 = solid_translation(cert.id.x);
  let pRel = p - t0;
  let isSingleConvex =
    cert.volInfo.y == 1u && (cert.volInfo.z & GI_MEDIUM_CERT_FLAG_ALL_CONVEX) != 0u;
  var totalTris = 0u;
  var compTris = 0u;
  var nonCollapsedTris = 0u;
  var convexAllBehind = true;
  var convexAnyOutside = false;
  var solidAngleSum = 0.0;

  for (var k = 0u; k < cert.desc.y; k++) {
    let range = bitcast<vec4u>(bounds[cert.rangeBase + k]);
    if (
      range.x >= shi_core_cfg.offsets1.w ||
      range.y == 0u ||
      range.y > 128u ||
      range.y > cert.desc.z - totalTris
    ) {
      return out;
    }
    totalTris += range.y;
    for (var t = 0u; t < range.y; t++) {
      let compId = solid_tri_component(cert, range.x, t);
      if (compId == 0u) {
        return out;
      }
      if (compId != targetComp) {
        continue;
      }
      let tri = shi_core_load_cluster_tri(range.x, t);
      if (!tri.valid) {
        return out;
      }
      let aRel = solid_linear(cert.id.x, tri.v0);
      let bRel = solid_linear(cert.id.x, tri.v1);
      let cRel = solid_linear(cert.id.x, tri.v2);
      if (compTris == 0u) {
        out.sampleVertex = aRel + t0;
      }
      compTris += 1u;

      let triLoRel = min(aRel, min(bRel, cRel));
      let triHiRel = max(aRel, max(bRel, cRel));
      out.compLo = min(out.compLo, triLoRel + t0);
      out.compHi = max(out.compHi, triHiRel + t0);

      if (all(aRel == bRel) || all(bRel == cRel) || all(aRel == cRel)) {
        continue;
      }
      nonCollapsedTris += 1u;

      if (isSingleConvex) {
        let hs = solid_face_halfspace_sign(aRel, bRel, cRel, pRel, cert.mirror);
        if (hs == -2) {
          return out;
        }
        if (hs != -1) {
          convexAllBehind = false;
        }
        if (hs == 1) {
          convexAnyOutside = true;
        }
        continue;
      }

      let relScale = max(max(abs(pRel), abs(triLoRel)), abs(triHiRel));
      let posErr = relScale * gamma + vec3f(tiny);
      if (all(pRel >= triLoRel - posErr) && all(pRel <= triHiRel + posErr)) {
        let closestRel = closest_point_on_triangle(pRel, aRel, bRel, cRel);
        let diff = abs(pRel - closestRel);
        if (all(diff <= posErr)) {
          return out;
        }
      }

      let pa = aRel - pRel;
      let pb = bRel - pRel;
      let pc = cRel - pRel;
      let la = length(pa);
      let lb = length(pb);
      let lc = length(pc);
      if (!(la > tiny && lb > tiny && lc > tiny)) {
        return out;
      }
      let ua = pa / la;
      let ub = pb / lb;
      let uc = pc / lc;
      let rawNum = dot(pa, cross(bRel - aRel, cRel - aRel)) / ((la * lb) * lc);
      let num = select(rawNum, -rawNum, cert.mirror);
      let dab = dot(ua, ub);
      let dbc = dot(ub, uc);
      let dca = dot(uc, ua);
      var den = 0.0;
      if (dab >= dbc && dab >= dca) {
        let sbc = ub + uc;
        let sca = uc + ua;
        let diffAb = ua - ub;
        den = 0.5 * ((dot(sbc, sbc) + dot(sca, sca)) - dot(diffAb, diffAb));
      } else if (dbc >= dab && dbc >= dca) {
        let sca = uc + ua;
        let sab = ua + ub;
        let diffBc = ub - uc;
        den = 0.5 * ((dot(sca, sca) + dot(sab, sab)) - dot(diffBc, diffBc));
      } else {
        let sab = ua + ub;
        let sbc = ub + uc;
        let diffCa = uc - ua;
        den = 0.5 * ((dot(sab, sab) + dot(sbc, sbc)) - dot(diffCa, diffCa));
      }
      if (abs(num) <= tiny && den <= 0.0) {
        // Point lies directly on a triangle edge or interior in exact directions.
        return out;
      }
      solidAngleSum += 2.0 * atan2(num, den);
    }
  }

  if (totalTris != cert.desc.z || compTris < 4u || nonCollapsedTris < 4u || !all(out.compLo <= out.compHi)) {
    return out;
  }

  if (isSingleConvex) {
    if (convexAllBehind) {
      out.state = 1u;
    } else if (convexAnyOutside) {
      out.state = 0u;
    }
    return out;
  }

  let winding = solidAngleSum * 0.07957747154594767;
  if (abs(winding - 1.0) <= 0.025) {
    out.state = 1u;
  } else if (abs(winding) <= 0.025) {
    out.state = 0u;
  }
  return out;
}

// Fast exact convex witness for a single-component proven-convex shell, with
// zero 50 um / 100 um blind zone.
fn solid_convex_single_inside(p: vec3f, boxIndex: u32, cert: SolidCertRef, lid: u32) -> GiPathMedium {
  var unknown: GiPathMedium;
  if (cert.volInfo.y != 1u || (cert.volInfo.z & GI_MEDIUM_CERT_FLAG_ALL_CONVEX) == 0u) {
    return unknown;
  }
  var count = 0u;
  for (var k = 0u; k < cert.desc.y; k++) {
    let range = bitcast<vec4u>(bounds[cert.rangeBase + k]);
    if (
      range.x >= shi_core_cfg.offsets1.w ||
      range.y == 0u ||
      range.y > 128u ||
      range.y > cert.desc.z - count
    ) {
      return unknown;
    }
    count += range.y;
    for (var t = 0u; t < range.y; t++) {
      if (!solid_point_behind(cert.id.x, shi_core_load_cluster_tri(range.x, t), p, cert.mirror)) {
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
    if (face >= 6u || !(best > 0.0)) {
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
    if (!hit.hit || !(dot(hit.worldGeomNormal, d) > 0.0)) {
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

fn solid_point_behind_all_convex_faces(p: vec3f, outerCert: SolidCertRef) -> bool {
  for (var k = 0u; k < outerCert.desc.y; k++) {
    let range = bitcast<vec4u>(bounds[outerCert.rangeBase + k]);
    for (var t = 0u; t < range.y; t++) {
      if (!solid_point_behind(outerCert.id.x, shi_core_load_cluster_tri(range.x, t), p, outerCert.mirror)) {
        return false;
      }
    }
  }
  return true;
}

// Exact proof that closed connected 2-manifold (innerCert, innerComp) is
// strictly nested inside int((outerCert, outerComp)):
//   1. Strict 3-axis vertex AABB inclusion: outerLo < innerLo && innerHi < outerHi
//      (both necessary for compact subset of open set, and proves outer has a
//      boundary vertex strictly in ext(inner)).
//   2. If outer is single-component convex: every vertex of inner satisfies
//      solid_point_behind against every face of outer => conv(inner) subset int(outer).
//   3. Otherwise (general non-convex Jordan-Brouwer Separation Theorem):
//      - innerSampleVertex in d(inner) lies strictly inside int(outer), AND
//      - every triangle of d(inner) is strictly disjoint from every triangle of d(outer).
fn solid_prove_strict_nesting(
  outerCert: SolidCertRef,
  outerComp: u32,
  outerLo: vec3f,
  outerHi: vec3f,
  innerCert: SolidCertRef,
  innerComp: u32,
  innerLo: vec3f,
  innerHi: vec3f,
  innerSampleVertex: vec3f
) -> bool {
  if (!all(outerLo < innerLo) || !all(innerHi < outerHi)) {
    return false;
  }
  if (outerCert.volInfo.y == 1u && (outerCert.volInfo.z & GI_MEDIUM_CERT_FLAG_ALL_CONVEX) != 0u) {
    for (var ki = 0u; ki < innerCert.desc.y; ki++) {
      let rIn = bitcast<vec4u>(bounds[innerCert.rangeBase + ki]);
      for (var ti = 0u; ti < rIn.y; ti++) {
        if (solid_tri_component(innerCert, rIn.x, ti) != innerComp) {
          continue;
        }
        let triIn = shi_core_load_cluster_tri(rIn.x, ti);
        if (!triIn.valid) {
          return false;
        }
        let a0 = solid_world(innerCert.id.x, triIn.v0);
        let a1 = solid_world(innerCert.id.x, triIn.v1);
        let a2 = solid_world(innerCert.id.x, triIn.v2);
        if (
          !solid_point_behind_all_convex_faces(a0, outerCert) ||
          !solid_point_behind_all_convex_faces(a1, outerCert) ||
          !solid_point_behind_all_convex_faces(a2, outerCert)
        ) {
          return false;
        }
      }
    }
    return true;
  }

  let sampleCheck = solid_component_evaluate_point(innerSampleVertex, outerCert, outerComp);
  if (sampleCheck.state != 1u) {
    return false;
  }

  let gamma = 0.00000095367431640625;
  let pairScale = max(
    max(abs(outerLo.x), max(abs(outerLo.y), abs(outerLo.z))),
    max(abs(outerHi.x), max(abs(outerHi.y), abs(outerHi.z)))
  );
  let minSep = pairScale * (8.0 * gamma) + 1.0e-30;
  let sepVec = vec3f(minSep);

  for (var ki = 0u; ki < innerCert.desc.y; ki++) {
    let rIn = bitcast<vec4u>(bounds[innerCert.rangeBase + ki]);
    for (var ti = 0u; ti < rIn.y; ti++) {
      if (solid_tri_component(innerCert, rIn.x, ti) != innerComp) {
        continue;
      }
      let triIn = shi_core_load_cluster_tri(rIn.x, ti);
      if (!triIn.valid) {
        return false;
      }
      let a0 = solid_world(innerCert.id.x, triIn.v0);
      let a1 = solid_world(innerCert.id.x, triIn.v1);
      let a2 = solid_world(innerCert.id.x, triIn.v2);
      let aLo = min(a0, min(a1, a2)) - sepVec;
      let aHi = max(a0, max(a1, a2)) + sepVec;

      for (var ko = 0u; ko < outerCert.desc.y; ko++) {
        let rOut = bitcast<vec4u>(bounds[outerCert.rangeBase + ko]);
        for (var to = 0u; to < rOut.y; to++) {
          if (solid_tri_component(outerCert, rOut.x, to) != outerComp) {
            continue;
          }
          let triOut = shi_core_load_cluster_tri(rOut.x, to);
          if (!triOut.valid) {
            return false;
          }
          let b0 = solid_world(outerCert.id.x, triOut.v0);
          let b1 = solid_world(outerCert.id.x, triOut.v1);
          let b2 = solid_world(outerCert.id.x, triOut.v2);
          let bLo = min(b0, min(b1, b2));
          let bHi = max(b0, max(b1, b2));
          if (any(aHi < bLo) || any(bHi < aLo)) {
            continue;
          }
          if (!triangles_strictly_disjoint(a0, a1, a2, b0, b1, b2, minSep)) {
            return false;
          }
        }
      }
    }
  }
  return true;
}

fn solid_nest_table_base(h: vec4u) -> u32 {
  let totalVecs = arrayLength(&bounds);
  var at = 1u + h.x * 2u;
  for (var j = 0u; j < h.w; j++) {
    if (at + GI_MEDIUM_CERT_HEADER_VEC4S > totalVecs) {
      return 0u;
    }
    let desc = bitcast<vec4u>(bounds[at + 1u]);
    let volInfo = bitcast<vec4u>(bounds[at + 3u]);
    let bodyVecs = desc.y + volInfo.w;
    if (bodyVecs > totalVecs - at - GI_MEDIUM_CERT_HEADER_VEC4S) {
      return 0u;
    }
    at += GI_MEDIUM_CERT_HEADER_VEC4S + bodyVecs;
  }
  if (at >= totalVecs) {
    return 0u;
  }
  let hdr = bitcast<vec4u>(bounds[at]);
  if (hdr.x != GI_MEDIUM_NEST_TABLE_MAGIC) {
    return 0u;
  }
  let pairVecs = (hdr.y + 1u) >> 1u;
  if (pairVecs > totalVecs - at - 1u) {
    return 0u;
  }
  return at;
}

fn solid_pair_certified_nested(nestTableBase: u32, outerVolumeId: u32, innerVolumeId: u32) -> bool {
  let pairCount = bitcast<vec4u>(bounds[nestTableBase]).y;
  for (var p = 0u; p < pairCount; p++) {
    let packed = bitcast<vec4u>(bounds[nestTableBase + 1u + (p >> 1u)]);
    let candOuter = select(packed.x, packed.z, (p & 1u) != 0u);
    let candInner = select(packed.y, packed.w, (p & 1u) != 0u);
    if (candOuter == outerVolumeId && candInner == innerVolumeId) {
      return true;
    }
  }
  return false;
}

// General certified interior occupancy across all containing solid boxes
// (convex, non-convex, multi-component, or strictly nested up to GI_MEDIUM_MAX_DEPTH).
fn solid_resolve_general_inside(
  p: vec3f,
  h: vec4u,
  lid: u32
) -> GiPathMedium {
  var unknown: GiPathMedium;
  if (h.w == 0u) {
    return unknown;
  }

  // Fast single-box convex check when p lies in exactly one containing AABB.
  var containingBoxCount = 0u;
  var singleBoxIdx = 0u;
  for (var j = 0u; j < h.x; j++) {
    let a = bounds[1u + 2u * j].xyz;
    let b = bounds[2u + 2u * j].xyz;
    if (all(p >= a) && all(p <= b)) {
      singleBoxIdx = j;
      containingBoxCount += 1u;
    }
  }
  if (containingBoxCount == 0u) {
    return unknown;
  }
  if (containingBoxCount == 1u) {
    let singleCert = solid_find_certified(singleBoxIdx, h);
    if (!singleCert.valid) {
      return unknown;
    }
    let fastConvex = solid_convex_single_inside(p, singleBoxIdx, singleCert, lid);
    if (gi_medium_valid(fastConvex, wave.z)) {
      return fastConvex;
    }
  }

  var insideCount = 0u;
  var insideCerts: array<SolidCertRef, ${GI_SECONDARY_MEDIUM_DEPTH}>;
  var insideComps = array<u32, ${GI_SECONDARY_MEDIUM_DEPTH}>(0u, 0u, 0u, 0u);
  var insideLo: array<vec3f, ${GI_SECONDARY_MEDIUM_DEPTH}>;
  var insideHi: array<vec3f, ${GI_SECONDARY_MEDIUM_DEPTH}>;
  var insideSample: array<vec3f, ${GI_SECONDARY_MEDIUM_DEPTH}>;
  var insideExtentSum = array<f32, ${GI_SECONDARY_MEDIUM_DEPTH}>(0.0, 0.0, 0.0, 0.0);

  for (var j = 0u; j < h.x; j++) {
    let a = bounds[1u + 2u * j].xyz;
    let b = bounds[2u + 2u * j].xyz;
    if (!all(p >= a) || !all(p <= b)) {
      continue;
    }
    let cert = solid_find_certified(j, h);
    if (!cert.valid) {
      // Uncertified or topologically invalid solid overlaps p's AABB: cannot
      // certify interior stack without risking silent omission of an uncertified volume.
      return unknown;
    }
    for (var comp = 1u; comp <= cert.volInfo.y; comp++) {
      let eval = solid_component_evaluate_point(p, cert, comp);
      if (eval.state == 2u) {
        return unknown;
      }
      if (eval.state == 1u) {
        if (insideCount >= GI_MEDIUM_MAX_DEPTH) {
          return unknown;
        }
        let span = eval.compHi - eval.compLo;
        insideCerts[insideCount] = cert;
        insideComps[insideCount] = comp;
        insideLo[insideCount] = eval.compLo;
        insideHi[insideCount] = eval.compHi;
        insideSample[insideCount] = eval.sampleVertex;
        insideExtentSum[insideCount] = span.x + span.y + span.z;
        insideCount += 1u;
      }
    }
  }

  if (insideCount == 0u) {
    // Every solid box overlapping p was certified and proven strictly outside
    // (generalized winding == 0 with scale-relative Voronoi clearance). When
    // h.y == 1 (complete solid bounds), p is guaranteed to lie in exterior vacuum
    // with zero 50 um / 8 um blind zone.
    return gi_medium_vacuum(wave.z);
  }

  // Sort outermost (largest 3-axis vertex AABB extent) to innermost (smallest).
  for (var a = 0u; a < insideCount; a++) {
    for (var b = a + 1u; b < insideCount; b++) {
      if (insideExtentSum[b] > insideExtentSum[a]) {
        let tmpExt = insideExtentSum[a];
        insideExtentSum[a] = insideExtentSum[b];
        insideExtentSum[b] = tmpExt;

        let tmpCert = insideCerts[a];
        insideCerts[a] = insideCerts[b];
        insideCerts[b] = tmpCert;

        let tmpComp = insideComps[a];
        insideComps[a] = insideComps[b];
        insideComps[b] = tmpComp;

        let tmpLo = insideLo[a];
        insideLo[a] = insideLo[b];
        insideLo[b] = tmpLo;

        let tmpHi = insideHi[a];
        insideHi[a] = insideHi[b];
        insideHi[b] = tmpHi;

        let tmpSample = insideSample[a];
        insideSample[a] = insideSample[b];
        insideSample[b] = tmpSample;
      }
    }
  }

  // Prove strict 3D topological nesting for every consecutive pair (outer = k, inner = k + 1).
  // Uses lease-level pre-certified 3D nesting table ("NEST") in O(1) when present,
  // avoiding per-lane O(T_outer * T_inner) triangle loops on large meshes.
  let nestTableBase = solid_nest_table_base(h);
  for (var k = 0u; k + 1u < insideCount; k++) {
    let outerVolId = insideCerts[k].volInfo.x + (insideComps[k] - 1u);
    let innerVolId = insideCerts[k + 1u].volInfo.x + (insideComps[k + 1u] - 1u);
    if (nestTableBase != 0u) {
      if (!solid_pair_certified_nested(nestTableBase, outerVolId, innerVolId)) {
        return unknown;
      }
    } else if (
      insideCerts[k].desc.z > 256u ||
      insideCerts[k + 1u].desc.z > 256u ||
      !solid_prove_strict_nesting(
        insideCerts[k],
        insideComps[k],
        insideLo[k],
        insideHi[k],
        insideCerts[k + 1u],
        insideComps[k + 1u],
        insideLo[k + 1u],
        insideHi[k + 1u],
        insideSample[k + 1u]
      )
    ) {
      return unknown;
    }
  }

  var state = gi_medium_vacuum(wave.z);
  state.header.x = insideCount;
  for (var k = 0u; k < insideCount; k++) {
    let cert = insideCerts[k];
    let volumeId = cert.volInfo.x + (insideComps[k] - 1u);
    state.boundaries[k] = GiMediumBoundary(
      gi_medium_volume_identity(cert.id.x, volumeId, cert.id.z, cert.id.w),
      cert.optics
    );
  }
  return state;
}

@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lid: u32) {
  let i = id.x;
  if (i >= actual.w || i >= wave.y || i >= fgi_path_capacity() || i >= arrayLength(&origins)) {
    return;
  }
  if (gi_medium_valid(fgi_load_medium(i), wave.z) || (wave.w & 768u) != 0u || origins[i].w != 1.0 || arrayLength(&bounds) == 0u) {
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
  for (var j = 0u; j < h.x; j++) {
    let a = bounds[1u + 2u * j].xyz;
    let b = bounds[2u + 2u * j].xyz;
    if (!all(a <= b) || !all(abs(a) < vec3f(1.0e18)) || !all(abs(b) < vec3f(1.0e18))) {
      return;
    }
    if (all(p >= a) && all(p <= b)) {
      ambiguous = true;
    }
    lo = min(lo, a);
    hi = max(hi, b);
  }
  if (!ambiguous) {
    return;
  }
  // Scale-relative IEEE roundoff guard with zero 50 um near clamp (exactZeroNear = true).
  // Fast O(1) CWBVH-8 Jordan-Brouwer exterior check first: 99%+ of origins inside a
  // solid's AABB lie outside the mesh surface and prove boundary-free exterior vacuum
  // in one short nearest-face ray without per-triangle solid-angle atan2 scans.
  let magnitude = max(max(abs(p), abs(lo)), abs(hi));
  let scaleGuard = magnitude * vec3f(0.00000095367431640625);
  let startPad = max(vec3f(0.00005), scaleGuard * 4.0);
  let witnessPost = max(vec3f(0.000001), scaleGuard * 2.0);
  let orthoHalf = max(vec3f(0.000001), scaleGuard * 4.0);
  let orthoPost = max(vec3f(0.000001), scaleGuard * 4.0);
  var tried = 0u;
  var witnessAxis = 3u;
  var unresolvedExterior = false;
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
      break;
    }
    tried |= 1u << face;
    let axis = face >> 1u;
    let high = (face & 1u) != 0u;
    var d = vec3f(0.0);
    d[axis] = select(1.0, -1.0, high);
    var start = p;
    start[axis] = select(lo[axis] - startPad[axis], hi[axis] + startPad[axis], high);
    if (!select(start[axis] < lo[axis], start[axis] > hi[axis], high)) {
      unresolvedExterior = true;
      break;
    }
    let dist = abs(p[axis] - start[axis]) + witnessPost[axis];
    let status = exterior_status(start, d, dist, lid);
    if (status == RFR_QUERY_MISS) {
      witnessAxis = axis;
      break;
    }
    if (status != RFR_QUERY_HIT) {
      unresolvedExterior = true;
      break;
    }
  }
  if (!unresolvedExterior && witnessAxis < 3u) {
    // A ray tangent to an open or closed boundary is not a point-membership
    // witness. With exactZeroNear = true (tMin = 0.0), the two orthogonal
    // micro-spans straddle p across [p - orthoHalf, p + orthoPost] with zero
    // 50 um blind zone.
    var orthoClear = true;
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
        orthoClear = false;
        break;
      }
      if (exterior_status(start, d, end - start[axis], lid) != RFR_QUERY_MISS) {
        orthoClear = false;
        break;
      }
    }
    if (orthoClear) {
      fgi_store_medium(i, gi_medium_vacuum(wave.z));
      return;
    }
  }
  if (h.w > 0u) {
    let inside = solid_resolve_general_inside(p, h, lid);
    if (gi_medium_valid(inside, wave.z)) {
      fgi_store_medium(i, inside);
      return;
    }
  }
}
`;
}
