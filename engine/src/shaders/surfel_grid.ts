import type { SurfelGiPoolLayout } from "../render/gi/surfel/SurfelGiPool.js";
import { surfelGiPoolWgsl } from "../render/gi/surfel/SurfelGiPool.js";

/** PORT: WebGIYA 0cd7f968 MIT, surfelHashGrid.ts. Dense cascaded indices,
 * continuous radius, snapping, hysteresis and squished support are retained. */
export const SURFEL_GRID_MATH_WGSL = /* wgsl */ `
fn surfel_radius(position: vec3f, camera: vec3f) -> f32 {
  return 0.24 * max(1.0, length(position - camera) / 3.2);
}
fn surfel_grid_origin(camera: vec3f) -> vec3f {
  return floor(camera / 0.2) * 0.2 + 0.001;
}
fn surfel_grid_coord(position: vec3f) -> vec3i {
  return vec3i(floor(position / 0.2));
}
fn surfel_cascade_float(coord: vec3i) -> f32 {
  let p = abs(vec3f(coord) + 0.5);
  return log2(max(p.x, max(p.y, p.z)) / 16.0);
}
fn surfel_cascade(value: f32, cascades: u32) -> u32 {
  return u32(clamp(ceil(max(0.0, value)), 0.0, f32(cascades - 1u)));
}
fn surfel_coord_in_cascade(coord: vec3i, cascade: u32) -> vec3i {
  return clamp((coord >> vec3u(cascade)) + 16, vec3i(0), vec3i(31));
}
fn surfel_cell(coord: vec3i, cascade: u32) -> u32 {
  let c = vec3u(coord);
  return c.x + c.y * 32u + c.z * 1024u + cascade * 32768u;
}
fn surfel_cell_at(position: vec3f, origin: vec3f, cascades: u32) -> u32 {
  let coord = surfel_grid_coord(position - origin);
  let cascade = surfel_cascade(surfel_cascade_float(coord), cascades);
  return surfel_cell(surfel_coord_in_cascade(coord, cascade), cascade);
}
fn surfel_cell_intersects(position: vec3f, normal: vec3f, radius: f32, coord: vec3i, cascade: u32,
                          origin: vec3f) -> bool {
  let scale = f32(1u << cascade);
  let center = origin + (vec3f(coord) + 0.5 - 16.0) * (0.2 * scale);
  let local = position - center;
  let half_cell = vec3f(0.1 * scale);
  let offset = local - clamp(local, -half_cell, half_cell);
  return length(offset) * (1.0 + abs(dot(offset, normal)) * 2.0) < radius;
}
`;

export function surfelGridWgsl(layout: SurfelGiPoolLayout, cascades: number): string {
  const cells = 32768 * cascades;
  const segments = Math.ceil((cells + 1) / 512);
  const list = cells + 1;
  const listCapacity = list * 64;
  const sums = list + listCapacity;
  return /* wgsl */ `
${surfelGiPoolWgsl(layout)}
${SURFEL_GRID_MATH_WGSL}
struct SurfelGridFrame {
  camera: vec4f,
  origin: vec4f,
  parity: u32,
  reserved: vec3u,
}
@group(1) @binding(1) var<storage, read_write> surfel_grid: array<atomic<u32>>;
@group(1) @binding(3) var<uniform> grid_frame: SurfelGridFrame;
const GRID_CELLS: u32 = ${cells}u;
const GRID_LIST: u32 = ${list}u;
const GRID_CAPACITY: u32 = ${listCapacity}u;
const GRID_SUMS: u32 = ${sums}u;
const GRID_SEGMENTS: u32 = ${segments}u;
fn grid_add(a: u32, b: u32) -> u32 {
  return min(GRID_CAPACITY + 1u, min(a, GRID_CAPACITY + 1u) + min(b, GRID_CAPACITY + 1u));
}
fn grid_membership(slot: u32, scatter: bool) {
  let position = surfel_position(slot);
  let normal = surfel_normal(slot);
  let relative = position - grid_frame.origin.xyz;
  let box_radius = surfel_radius(relative, vec3f(0.0));
  let radius = surfel_radius(position, grid_frame.camera.xyz);
  let lo = surfel_grid_coord(relative - box_radius);
  let hi = surfel_grid_coord(relative + box_radius);
  let cf = surfel_cascade_float(surfel_grid_coord(relative));
  let c0 = surfel_cascade(cf - 0.2, ${cascades}u);
  let c1 = surfel_cascade(cf + 0.2, ${cascades}u);
  for (var iteration = 0u; iteration < select(1u, 2u, c0 != c1); iteration++) {
    let cascade = select(c0, c1, iteration == 1u);
    let first = surfel_coord_in_cascade(lo, cascade);
    let last = surfel_coord_in_cascade(hi, cascade);
    for (var z = first.z; z <= last.z; z++) {
      for (var y = first.y; y <= last.y; y++) {
        for (var x = first.x; x <= last.x; x++) {
          let coord = vec3i(x, y, z);
          if (!surfel_cell_intersects(position, normal, radius, coord, cascade, grid_frame.origin.xyz)) {
            continue;
          }
          let cell = surfel_cell(coord, cascade);
          if (scatter) {
            let end = atomicSub(&surfel_grid[cell], 1u);
            if (end == 0u || end > GRID_CAPACITY) {
              atomicOr(&surfel_control[8], 1u);
            } else {
              atomicStore(&surfel_grid[GRID_LIST + end - 1u], slot);
            }
          } else {
            atomicAdd(&surfel_grid[cell], 1u);
          }
        }
      }
    }
  }
}
@compute @workgroup_size(256)
fn grid_clear(@builtin(global_invocation_id) id: vec3u) {
  if (id.x <= GRID_CELLS) {
    atomicStore(&surfel_grid[id.x], 0u);
  }
  if (id.x == 0u) {
    atomicAnd(&surfel_control[8], 0xfffffffeu);
    atomicStore(&surfel_control[9], 0u);
  }
}
@compute @workgroup_size(64)
fn grid_count(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < atomicLoad(&surfel_control[1])) {
    grid_membership(surfel_word(SURFEL_ACTIVE[grid_frame.parity] + id.x), false);
  }
}
var<workgroup> grid_prefix: array<u32, 512>;
@compute @workgroup_size(256)
fn grid_scan(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  let base = group.x * 512u;
  let first = base + lane * 2u;
  grid_prefix[lane * 2u] = 0u;
  grid_prefix[lane * 2u + 1u] = 0u;
  if (first <= GRID_CELLS) {
    grid_prefix[lane * 2u] = atomicLoad(&surfel_grid[first]);
  }
  if (first + 1u <= GRID_CELLS) {
    grid_prefix[lane * 2u + 1u] = atomicLoad(&surfel_grid[first + 1u]);
  }
  workgroupBarrier();
  for (var step = 0u; step < 9u; step++) {
    let mask = (1u << step) - 1u;
    let read = ((lane >> step) << (step + 1u)) + mask;
    let write = read + 1u + (lane & mask);
    var neighbor = 0u;
    if (read < 512u && write < 512u) {
      neighbor = grid_prefix[read];
    }
    workgroupBarrier();
    if (read < 512u && write < 512u) {
      grid_prefix[write] = grid_add(grid_prefix[write], neighbor);
    }
    workgroupBarrier();
  }
  if (first <= GRID_CELLS) {
    atomicStore(&surfel_grid[first], grid_prefix[lane * 2u]);
  }
  if (first + 1u <= GRID_CELLS) {
    atomicStore(&surfel_grid[first + 1u], grid_prefix[lane * 2u + 1u]);
  }
}
@compute @workgroup_size(64)
fn grid_collect(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < GRID_SEGMENTS) {
    atomicStore(&surfel_grid[GRID_SUMS + id.x],
                atomicLoad(&surfel_grid[min((id.x + 1u) * 512u - 1u, GRID_CELLS)]));
  }
}
@compute @workgroup_size(1)
fn grid_prefix_sums() {
  var sum = 0u;
  for (var i = 0u; i < GRID_SEGMENTS; i++) {
    sum = grid_add(sum, atomicLoad(&surfel_grid[GRID_SUMS + i]));
    atomicStore(&surfel_grid[GRID_SUMS + i], sum);
  }
  atomicStore(&surfel_control[9], sum);
  if (sum > GRID_CAPACITY) {
    atomicOr(&surfel_control[8], 1u);
  }
}
@compute @workgroup_size(256)
fn grid_merge(@builtin(global_invocation_id) id: vec3u) {
  if (id.x <= GRID_CELLS && id.x >= 512u) {
    let previous = atomicLoad(&surfel_grid[GRID_SUMS + id.x / 512u - 1u]);
    atomicStore(&surfel_grid[id.x], grid_add(atomicLoad(&surfel_grid[id.x]), previous));
  }
}
@compute @workgroup_size(64)
fn grid_slot(@builtin(global_invocation_id) id: vec3u) {
  if (atomicLoad(&surfel_control[8]) == 0u && id.x < atomicLoad(&surfel_control[1])) {
    grid_membership(surfel_word(SURFEL_ACTIVE[grid_frame.parity] + id.x), true);
  }
}
`;
}
