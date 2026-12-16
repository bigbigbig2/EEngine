import { OEGPACK_V4_GROUP_HEADER_BYTES } from "../../assets/GeometryAbiV4.js";
import { GEOMETRY_LAYOUT_V5 } from "../../assets/GeometryLayoutV5.generated.js";
import {
  GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES,
  GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES,
} from "../../gpu/GeometryQueryDirectory.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../geometry_source_decode_v5.js";
import { residentGeometryBanks } from "../resident_geometry.js";
import { GI_WATERTIGHT_WGSL } from "./gi_watertight.js";

export function giExactLeafWgsl(group: number, firstBinding: number, cachedTriangles = false, bankCount = 4): string {
  return /* wgsl */ `
${residentGeometryBanks(group, firstBinding, bankCount)}
@group(${group}) @binding(${firstBinding + 4}) var<storage, read> gi_leaf_directory: array<u32>;
${cachedTriangles ? `@group(${group}) @binding(17) var<storage, read> gi_triangle_cache: array<vec4f>;
var<private> gi_use_triangle_cache: bool;` : ""}
const GI_LEAF_FORMAT_ADDRESS: u32 = 0x80000000u;
var<private> gi_leaf_bank: u32;
var<private> gi_leaf_format_word: u32;
var<private> gi_leaf_directory_base: u32;
fn gi_leaf_word(word: u32) -> u32 {
  return gi_leaf_directory[gi_leaf_directory_base + word];
}
fn geometry_v5_word(word: u32) -> u32 {
  let formatBase = GI_LEAF_FORMAT_ADDRESS >> 2u;
  if word >= formatBase {
    return gi_leaf_word(gi_leaf_format_word + (word - formatBase));
  }
  return resident_bank_word(gi_leaf_bank, word);
}
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
${GI_WATERTIGHT_WGSL}

fn gi_leaf_bank_u16(bank: u32, byte: u32) -> u32 {
  let w = byte >> 2u;
  let rem = byte & 3u;
  let v0 = resident_bank_word(bank, w);
  if rem <= 2u {
    return (v0 >> (rem * 8u)) & 0xffffu;
  }
  let v1 = resident_bank_word(bank, w + 1u);
  return (v0 >> 24u) | ((v1 & 0xffu) << 8u);
}

fn gi_leaf_bank_u32(bank: u32, byte: u32) -> u32 {
  let w = byte >> 2u;
  let rem = byte & 3u;
  let v0 = resident_bank_word(bank, w);
  if rem == 0u {
    return v0;
  }
  let s = rem * 8u;
  let v1 = resident_bank_word(bank, w + 1u);
  return (v0 >> s) | (v1 << (32u - s));
}

fn gi_leaf_tri_indices(bank: u32, triBaseWord: u32, primitive: u32) -> vec3u {
  let w = resident_bank_word(bank, triBaseWord + primitive);
  let i0 = w & 0xffu;
  let i1 = (w >> 8u) & 0xffu;
  let i2 = (w >> 16u) & 0xffu;
  let rot = (w >> 24u) & 3u;
  if (rot == 1u) {
    return vec3u(i2, i0, i1);
  }
  if (rot == 2u) {
    return vec3u(i1, i2, i0);
  }
  return vec3u(i0, i1, i2);
}

fn gi_leaf_position_v5(
  bank: u32,
  posBaseWord: u32,
  isWide: bool,
  posOrigin: vec3i,
  posScale: f32,
  vertex: u32,
) -> vec3f {
  var offset: vec3u;
  if (!isWide) {
    let at = posBaseWord + vertex * 2u;
    let xy = resident_bank_word(bank, at);
    let z = resident_bank_word(bank, at + 1u);
    offset = vec3u(xy & 0xffffu, xy >> 16u, z & 0xffffu);
  } else {
    let at = posBaseWord + vertex * 3u;
    offset = vec3u(
      resident_bank_word(bank, at),
      resident_bank_word(bank, at + 1u),
      resident_bank_word(bank, at + 2u)
    );
  }
  return vec3f(posOrigin + bitcast<vec3i>(offset)) * posScale;
}

const GI_LEAF_CLEAR: u32 = 0u;
const GI_LEAF_HIT: u32 = 1u;
const GI_LEAF_UNKNOWN: u32 = 2u;

struct GiLeafHit {
  status: u32,
  cluster: u32,
  primitive: u32,
  sourcePrimitive: u32,
  material: u32,
  flags: u32,
  front: u32,
  tests: u32,
  t: f32,
  barycentrics: vec2f,
  uv0: vec2f,
}

struct GiLeafSelection {
  hit: GiLeafHit,
  firstUnknown: f32,
  hasUnknown: bool,
}

struct GiLeafRequest {
  origin: vec4f,
  direction: vec4f,
  worldToObject: array<f32, 12>,
  identity: vec4u,
}

fn gi_leaf_selection(tMax: f32) -> GiLeafSelection {
  var selection: GiLeafSelection;
  selection.hit.status = GI_LEAF_CLEAR;
  selection.hit.t = tMax;
  return selection;
}

fn gi_merge_leaf(selection: GiLeafSelection, candidate: GiLeafHit) -> GiLeafSelection {
  var next = selection;
  if candidate.status == GI_LEAF_UNKNOWN {
    next.firstUnknown = select(candidate.t, min(selection.firstUnknown, candidate.t), selection.hasUnknown);
    next.hasUnknown = true;
  } else if candidate.status == GI_LEAF_HIT && (selection.hit.status != GI_LEAF_HIT ||
    candidate.t < selection.hit.t || (candidate.t == selection.hit.t && candidate.sourcePrimitive < selection.hit.sourcePrimitive)) {
    next.hit = candidate;
  }
  return next;
}

fn gi_resolve_leaves(selection: GiLeafSelection) -> GiLeafHit {
  if selection.hasUnknown && (selection.hit.status != GI_LEAF_HIT || selection.firstUnknown <= selection.hit.t) {
    var unknown: GiLeafHit;
    unknown.status = GI_LEAF_UNKNOWN;
    unknown.t = selection.firstUnknown;
    return unknown;
  }
  return selection.hit;
}

fn gi_leaf_finite(value: f32) -> bool {
  return (bitcast<u32>(value) & 0x7f800000u) != 0x7f800000u;
}

fn gi_leaf_resume_after(distance: f32, limit: f32) -> vec2f {
  if !(distance >= 0.0 && distance < limit && gi_leaf_finite(limit)) {
    return vec2f(1.0, 0.0);
  }
  let next = bitcast<f32>(bitcast<u32>(abs(distance)) + 1u);
  return vec2f(next, limit);
}

fn gi_leaf_affine(matrix: array<f32, 12>, point: vec3f, weight: f32) -> vec3f {
  return vec3f(matrix[0], matrix[1], matrix[2]) * point.x +
    vec3f(matrix[4], matrix[5], matrix[6]) * point.y +
    vec3f(matrix[8], matrix[9], matrix[10]) * point.z +
    vec3f(matrix[3], matrix[7], matrix[11]) * weight;
}

fn gi_leaf_entry(origin: vec3f, direction: vec3f, low: vec3f, high: vec3f, interval: vec2f) -> vec2f {
  var entry = interval.x;
  var exit = interval.y;
  for (var axis = 0u; axis < 3u; axis++) {
    if direction[axis] == 0.0 {
      if origin[axis] < low[axis] || origin[axis] > high[axis] {
        return vec2f(1.0, 0.0);
      }
    } else {
      let first = (low[axis] - origin[axis]) / direction[axis];
      let second = (high[axis] - origin[axis]) / direction[axis];
      entry = max(entry, min(first, second));
      exit = min(exit, max(first, second));
    }
  }
  return vec2f(entry, exit);
}

fn gi_exact_leaf(row: u32, asset: u32, generation: u32, origin: vec3f, direction: vec3f,
  interval: vec2f, mirrored: bool, triangleBudget: u32) -> GiLeafHit {
  return gi_exact_leaf_continuation(row, asset, generation, origin, direction, interval, mirrored, triangleBudget, 0xffffffffu, false, 0.0, 0u);
}

fn gi_exact_leaf_excluding(row: u32, asset: u32, generation: u32, origin: vec3f, direction: vec3f,
  interval: vec2f, mirrored: bool, triangleBudget: u32, excluded: u32, anyHit: bool) -> GiLeafHit {
  return gi_exact_leaf_continuation(row, asset, generation, origin, direction, interval, mirrored, triangleBudget, excluded, anyHit, 0.0, 0u);
}

fn gi_exact_leaf_continuation(row: u32, asset: u32, generation: u32, origin: vec3f, direction: vec3f,
  interval: vec2f, mirrored: bool, triangleBudget: u32, excluded: u32, anyHit: bool,
  tFloor: f32, floorMode: u32) -> GiLeafHit {
  var result: GiLeafHit;
  result.status = GI_LEAF_UNKNOWN;
  result.t = interval.x;
  let at = ${GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES / 4}u + row * ${GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES / 4}u;
  if row >= gi_leaf_word(2u) || generation != gi_leaf_word(4u) ||
    generation != gi_leaf_word(at + 23u) || asset != gi_leaf_word(at + 7u) ||
    gi_leaf_word(at + 6u) != 5u || !gi_leaf_finite(interval.x) || !gi_leaf_finite(interval.y) ||
    interval.x > interval.y || all(direction == vec3f(0.0)) {
    return result;
  }
  if !gi_leaf_finite(origin.x) || !gi_leaf_finite(origin.y) || !gi_leaf_finite(origin.z) ||
    !gi_leaf_finite(direction.x) || !gi_leaf_finite(direction.y) || !gi_leaf_finite(direction.z) {
    return result;
  }
  let low = bitcast<vec3f>(vec3u(gi_leaf_word(at + 8u), gi_leaf_word(at + 9u), gi_leaf_word(at + 10u)));
  let high = bitcast<vec3f>(vec3u(gi_leaf_word(at + 11u), gi_leaf_word(at + 12u), gi_leaf_word(at + 13u)));
  let leafInterval = gi_leaf_entry(origin, direction, low, high, interval);
  if leafInterval.x > leafInterval.y {
    result.status = GI_LEAF_CLEAR;
    result.t = interval.y;
    return result;
  }
  result.t = leafInterval.x;
  let triangles = gi_leaf_word(at + 3u);
  if triangles == 0u || triangles > min(triangleBudget, 128u) {
    return result;
  }
  gi_leaf_bank = gi_leaf_word(at + 20u);
  if gi_leaf_bank >= 4u {
    return result;
  }
  let base = gi_leaf_word(at + 21u);
  let payload = gi_leaf_word(at + 22u);
  if payload < ${OEGPACK_V4_GROUP_HEADER_BYTES}u {
    return result;
  }
  let meshletOffset = ${OEGPACK_V4_GROUP_HEADER_BYTES}u + gi_leaf_word(at + 2u) * ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u;
  if meshletOffset + ${GEOMETRY_LAYOUT_V5.meshletHeaderBytes}u > payload {
    return result;
  }
  let meshlet = geometry_v5_meshlet_header(base + meshletOffset);
  gi_leaf_format_word = at + 24u;
  let format = geometry_v5_format(GI_LEAF_FORMAT_ADDRESS);
  if meshlet.triangle_count != triangles || meshlet.material_id != gi_leaf_word(at + 4u) {
    return result;
  }
  let setup = gi_watertight_setup(origin, direction);
  if !gi_leaf_finite(setup.shearZ.x) || !gi_leaf_finite(setup.shearZ.y) || !gi_leaf_finite(setup.shearZ.z) {
    return result;
  }
  let leafBank = gi_leaf_bank;
  let triBaseWord = (base + meshlet.triangle_byte_offset) >> 2u;
  let vertexByte = base + meshlet.vertex_byte_offset;
  let posBaseWord = vertexByte >> 2u;
  let isWide = (meshlet.flags & ${GEOMETRY_LAYOUT_V5.meshletFlags.widePosition}u) != 0u;
  let posScale = exp2(f32(format.position_step_log2));
  var closest = interval.y;
  var sourcePrimitive = 0xffffffffu;
  var barycentrics = vec2f(0.0);
  var primitive = 0xffffffffu;
  var corners = vec3u(0u);
  var front = false;
  for (var candidate = 0u; candidate < triangles; candidate++) {
    var first: vec3f;
    var second: vec3f;
    var third: vec3f;
    ${cachedTriangles ? /* wgsl */ `
    if gi_use_triangle_cache {
      let address = (gi_leaf_word(at + 19u) + candidate) * 3u;
      first = gi_triangle_cache[address].xyz;
      second = gi_triangle_cache[address + 1u].xyz;
      third = gi_triangle_cache[address + 2u].xyz;
    } else` : ""} {
      let indices = gi_leaf_tri_indices(leafBank, triBaseWord, candidate);
      first = gi_leaf_position_v5(leafBank, posBaseWord, isWide, meshlet.position_origin, posScale, indices.x);
      second = gi_leaf_position_v5(leafBank, posBaseWord, isWide, meshlet.position_origin, posScale, indices.y);
      third = gi_leaf_position_v5(leafBank, posBaseWord, isWide, meshlet.position_origin, posScale, indices.z);
    }
    let hit = gi_watertight_intersect(first, second, third, setup, interval.x, closest);
    result.tests++;
    if hit.unknown {
      return result;
    }
    if hit.accepted {
      let candidateSource = gi_leaf_word(gi_leaf_word(at + 18u) + candidate);
      let passesFloor =
        floorMode == 0u ||
        (floorMode == 1u && hit.t > tFloor) ||
        (floorMode == 2u && (hit.t > tFloor || (hit.t == tFloor && candidateSource > excluded)));
      if candidateSource != excluded && passesFloor &&
        (primitive == 0xffffffffu || hit.t < closest || (hit.t == closest && candidateSource < sourcePrimitive)) {
        closest = hit.t;
        sourcePrimitive = candidateSource;
        barycentrics = hit.barycentrics;
        front = hit.front != mirrored;
        primitive = candidate;
        if anyHit {
          break;
        }
      }
    }
  }
  result.t = closest;
  if primitive == 0xffffffffu {
    result.status = GI_LEAF_CLEAR;
    return result;
  }
  if anyHit {
    result.status = GI_LEAF_HIT;
    return result;
  }
  corners = gi_leaf_tri_indices(leafBank, triBaseWord, primitive);
  let uv0 = frame_vertex_uv_v5(vertexByte, meshlet, format, corners.x, 0u);
  let uv1 = frame_vertex_uv_v5(vertexByte, meshlet, format, corners.y, 0u);
  let uv2 = frame_vertex_uv_v5(vertexByte, meshlet, format, corners.z, 0u);
  result.status = GI_LEAF_HIT;
  result.cluster = gi_leaf_word(at + 15u);
  result.primitive = primitive;
  result.sourcePrimitive = sourcePrimitive;
  result.material = meshlet.material_id;
  result.flags = meshlet.flags;
  result.front = u32(front);
  result.barycentrics = barycentrics;
  result.uv0 = uv0 * (1.0 - barycentrics.x - barycentrics.y) + uv1 * barycentrics.x + uv2 * barycentrics.y;
  return result;
}
`;
}
