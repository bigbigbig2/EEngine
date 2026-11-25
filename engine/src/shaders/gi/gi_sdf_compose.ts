import { GI_WORLD_STORE_WGSL } from "../../render/gi/GiWorldAbi.js";
import { GI_SDF_LOOKUP_EMPTY } from "../../render/gi/GiSdfLayout.js";

/** Bindings of the composition pass (group 0). Eight storage buffers: the WebGPU default limit. */
export const GI_SDF_COMPOSE_BINDINGS = Object.freeze({
  params: 0,
  field: 1,
  rows: 2,
  list: 3,
  assets: 4,
  lookup: 5,
  instances: 6,
  gridOffsets: 7,
  gridInstances: 8,
  atlas: 9,
  sampler: 10
});

const B = GI_SDF_COMPOSE_BINDINGS;

/**
 * GI P2-3 composition (docs/design/eengine-gi-2026-11.md). One workgroup
 * per listed clipmap brick (ring row), one lane per 8 voxels: every voxel is written
 * by exactly one lane, so no atomics. A voxel's value is a lower bound of the world
 * distance to the nearest surface:
 *   min( min over the brick's instances (GiSdfLayout instance grid: every instance
 *          whose SDF box comes within one brick of this brick) of
 *          max( sqrt(out^2 + (near x smallest singular value)^2), bounds distance ),
 *          where near is the mesh SDF at the nearest point q of the mip grid box (atlas
 *          trilinear, or 3 brixels in an empty cell), out the world distance from the
 *          voxel to q, and the bounds distance the world distance to the instance's
 *          object-space geometry box. World distances to a box are exact per axis when
 *          the instance has orthogonal columns, else the asset-unit distance x the
 *          smallest singular value. Both terms are lower bounds; the bounds term keeps a
 *          non-uniformly scaled box (a floor, a wall) tight along its long axes, where the
 *          band margin scaled by the smallest singular value would read as near a surface.
 *        one brick edge + the distance to the brick's faces )
 * since every surface not listed lies outside the brick grown by one edge. The level
 * samples mip min(level, 2), else the nearest resident mip
 * (coarser first). Trilinear interpolation of an unsigned field overshoots by at most
 * half a brixel at a surface; that much is subtracted. The brick's row key is written
 * last, so traces see the brick only with all of its voxels.
 */
export function giSdfComposeWgsl(): string {
  return /* wgsl */ `
${GI_WORLD_STORE_WGSL}

const GI_SDF_EMPTY: u32 = ${GI_SDF_LOOKUP_EMPTY}u;
const GI_SDF_NO_LOOKUP: u32 = 0xffffffffu;
const GI_FIELD_FAR: f32 = 65504.0;

@group(0) @binding(${B.params}) var<uniform> gi_world: GiWorldParams;
@group(0) @binding(${B.field}) var<storage, read_write> gi_field: array<f32>;
@group(0) @binding(${B.rows}) var<storage, read_write> gi_rows: array<vec4u>;
@group(0) @binding(${B.list}) var<storage, read> gi_compose_list: array<vec4u>;
@group(0) @binding(${B.assets}) var<storage, read> gi_sdf_assets: array<u32>;
@group(0) @binding(${B.lookup}) var<storage, read> gi_sdf_lookup: array<u32>;
@group(0) @binding(${B.instances}) var<storage, read> gi_sdf_instances: array<vec4f>;
@group(0) @binding(${B.gridOffsets}) var<storage, read> gi_grid_offsets: array<u32>;
@group(0) @binding(${B.gridInstances}) var<storage, read> gi_grid_instances: array<u32>;
@group(0) @binding(${B.atlas}) var gi_sdf_atlas: texture_3d<f32>;
@group(0) @binding(${B.sampler}) var gi_sdf_sampler: sampler;

fn gi_wrap(coord: vec3i, dimension: i32) -> vec3i {
  return ((coord % vec3i(dimension)) + vec3i(dimension)) % vec3i(dimension);
}

fn gi_field_index(level: u32, voxel: vec3i) -> u32 {
  let dimension = gi_world.grid.y * 8u;
  let w = vec3u(gi_wrap(voxel, i32(dimension)));
  return level * gi_world.counts.y + w.x + dimension * (w.y + dimension * w.z);
}

// Mesh SDF of one asset at a local point: xyz = p - q (asset units, q the nearest point of
// the mip grid box), w = d(q) in asset units; w < 0 when the asset has no surface, or no
// mip of it is resident and the point is inside its grid box. Every surface s lies in the
// (convex) box, so |p - s|^2 >= |p - q|^2 + |q - s|^2 >= |p - q|^2 + d(q)^2, in world units
// as well when the box maps to a world oriented box (orthogonal columns).
fn gi_sdf_asset_distance(asset: u32, local: vec3f, level: u32) -> vec4f {
  let base = asset * 16u;
  let flags = gi_sdf_assets[base + 13u];
  let want = min(level, 2u);
  var mip = GI_INVALID;
  for (var m = want; m < 3u; m++) {
    if ((flags & (1u << m)) != 0u) {
      mip = m;
      break;
    }
  }
  if (mip == GI_INVALID) {
    for (var m = i32(want) - 1; m >= 0; m--) {
      if ((flags & (1u << u32(m))) != 0u) {
        mip = u32(m);
        break;
      }
    }
  }
  let origin = bitcast<vec3f>(vec3u(gi_sdf_assets[base], gi_sdf_assets[base + 1u], gi_sdf_assets[base + 2u]));
  let box_mip = select(mip, 2u, mip == GI_INVALID);
  let h = bitcast<f32>(gi_sdf_assets[base + 3u]) * exp2(f32(box_mip));
  let packed = gi_sdf_assets[base + 4u + 3u * box_mip];
  let dims = vec3u(packed & 0xffffu, packed >> 16u, gi_sdf_assets[base + 5u + 3u * box_mip]);
  let rel = local - origin;
  let span = vec3f(dims) * 7.0 * h;
  if (any(dims == vec3u(0u))) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  let inside = clamp(rel, vec3f(0.0), span);
  let outside = rel - inside;
  let box_squared = dot(outside, outside);
  if (mip == GI_INVALID) {
    return vec4f(outside, select(-1.0, 0.0, box_squared > 0.0));
  }
  return vec4f(outside, gi_sdf_box_distance(base, mip, inside, h, dims));
}

// Distance (asset units) at a point of the mip's grid box (rel to the grid origin).
fn gi_sdf_box_distance(base: u32, mip: u32, rel: vec3f, h: f32, dims: vec3u) -> f32 {
  let offset = gi_sdf_assets[base + 6u + 3u * mip];
  if (offset == GI_SDF_NO_LOOKUP) {
    // A resident mip without bricks: nothing within its band.
    return 3.0 * h;
  }
  let u = rel / h;
  let brick = min(vec3u(floor(u / 7.0)), dims - vec3u(1u));
  let within = clamp(u - vec3f(brick) * 7.0, vec3f(0.0), vec3f(7.0));
  let slot = gi_sdf_lookup[offset + (brick.z * dims.y + brick.y) * dims.x + brick.x];
  if (slot == GI_SDF_EMPTY) {
    return 3.0 * h;
  }
  let atlas = gi_world.reserved.xyz;
  let texel = vec3f(vec3u(slot % atlas.x, (slot / atlas.x) % atlas.y, slot / (atlas.x * atlas.y)) * 8u) +
    within + vec3f(0.5);
  let q = textureSampleLevel(gi_sdf_atlas, gi_sdf_sampler, texel / vec3f(atlas * 8u), 0.0).r;
  return max(q * 4.0 * h - 0.5 * h, 0.0);
}

fn gi_sdf_instance_distance(index: u32, p: vec3f, level: u32) -> f32 {
  let r0 = gi_sdf_instances[index * 6u];
  let r1 = gi_sdf_instances[index * 6u + 1u];
  let r2 = gi_sdf_instances[index * 6u + 2u];
  let info = gi_sdf_instances[index * 6u + 3u];
  let bounds_low = gi_sdf_instances[index * 6u + 4u];
  let bounds_high = gi_sdf_instances[index * 6u + 5u];
  let ph = vec4f(p, 1.0);
  let local = vec3f(dot(r0, ph), dot(r1, ph), dot(r2, ph));
  let a = gi_sdf_asset_distance(bitcast<u32>(info.x), local, level);
  if (a.w < 0.0) {
    return GI_FIELD_FAR;
  }
  // Orthogonal columns: world axis scale r = 1 / |row r| (shrunk 1e-6 against rounding).
  let axis = vec3f(1.0 / length(r0.xyz), 1.0 / length(r1.xyz), 1.0 / length(r2.xyz)) * (1.0 - 1e-6);
  let orthogonal = bitcast<u32>(info.w) == 1u;
  let out = select(length(a.xyz) * info.y, length(a.xyz * axis), orthogonal);
  let near = a.w * info.y;
  var bounds = 0.0;
  if (bounds_low.w != 0.0) {
    let beyond = local - clamp(local, bounds_low.xyz, bounds_high.xyz);
    bounds = select(length(beyond) * info.y, length(beyond * axis), orthogonal);
  }
  // W3 (proved, kept): q is the projection of p on the convex box and every surface s is in it,
  // so the angle at q is obtuse: |p-s|^2 >= |p-q|^2 + |q-s|^2 >= out^2 + near^2 (d(q) <= |q-s|).
  // Orthogonal columns keep the box a world oriented box (q its world projection); otherwise
  // |A x| >= smallest singular value x |x| scales both terms. A surface on the box face has
  // d(q) <= |q-s|, so it does not overshoot either.
  return max(sqrt(out * out + near * near), bounds);
}

@compute @workgroup_size(64)
fn compose(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  if (group.x >= gi_world.reserved.w) {
    return;
  }
  let row = gi_compose_list[group.x].x;
  let dimension = gi_world.grid.y;
  let cube = dimension * dimension * dimension;
  let level = row / cube;
  let local = row % cube;
  let wrapped = vec3i(i32(local % dimension), i32((local / dimension) % dimension), i32(local / (dimension * dimension)));
  let origin = gi_world.origins[level].xyz;
  let coord = origin + gi_wrap(wrapped - gi_wrap(origin, i32(dimension)), i32(dimension));
  let v = gi_world.scale.x * exp2(f32(level));
  let low = vec3f(coord) * (8.0 * v);
  let high = low + vec3f(8.0 * v);
  let first = gi_grid_offsets[row];
  let last = gi_grid_offsets[row + 1u];
  for (var k = 0u; k < 8u; k++) {
    let i = lane + 64u * k;
    let cell = vec3i(i32(i % 8u), i32((i / 8u) % 8u), i32(i / 64u));
    let p = low + (vec3f(cell) + vec3f(0.5)) * v;
    let faces = min(p - low, high - p);
    var d = 8.0 * v + min(min(faces.x, faces.y), faces.z);
    for (var j = first; j < last; j++) {
      d = min(d, gi_sdf_instance_distance(gi_grid_instances[j], p, level));
    }
    gi_field[gi_field_index(level, coord * 8 + cell)] = min(d, GI_FIELD_FAR);
  }
  workgroupBarrier();
  if (lane == 0u) {
    gi_rows[row] = vec4u(bitcast<vec3u>(coord), GI_ROW_COMPOSED);
  }
}
`;
}
