import { HDDA_SPARSE_GEOMETRY_WGSL, hddaSparseGeometryBindingsWgsl } from "./hdda_sparse_geometry.js";

/**
 * Sparse geometry-driven world probe lattice.
 * Only corners of actually occupied 8^3 coarse-cell regions become active.
 * Probe directional visibility is owned by the 6x6 octahedral Chebyshev depth
 * moments in `world_probe_field.ts`, so this spatial table stores only keys,
 * active epochs, and placed world-space anchor positions (~640 KB total).
 */
export const WORLD_PROBE_LIMIT = 16384;
export const WORLD_PROBE_GRID_HEADER = 32;
export const WORLD_PROBE_STATE_BYTES = 32;
export const WORLD_PROBE_SPATIAL_WORDS = WORLD_PROBE_GRID_HEADER + WORLD_PROBE_LIMIT * 2;

export const WORLD_PROBE_SPATIAL_WGSL = /* wgsl */ `
struct WorldProbeState {
  position: vec4f, // xyz placed world position, w region spacing (> 0 means placed)
  status: vec4u,   // x updateEpoch, y layoutEpoch, z gridKey, w flags (bit0=placed, bit1=dirty)
}

const WP_CAP: u32 = ${WORLD_PROBE_LIMIT}u;
const WP_KEYS: u32 = ${WORLD_PROBE_GRID_HEADER}u;
const WP_ACTIVE: u32 = WP_KEYS + WP_CAP;
const WP_NONE: u32 = 0xffffffffu;

fn wp_index(c: vec3u, d: vec3u) -> u32 {
  return c.x + d.x * (c.y + d.y * c.z);
}

fn wp_coord(i: u32, d: vec3u) -> vec3u {
  return vec3u(i % d.x, (i / d.x) % d.y, i / (d.x * d.y));
}

fn wp_hash(value: u32) -> u32 {
  var v = value;
  v = (v ^ (v >> 16u)) * 0x7feb352du;
  v = (v ^ (v >> 15u)) * 0x846ca68bu;
  return v ^ (v >> 16u);
}
`;

export function worldProbeSpatialBindingsWgsl(group: number, firstBinding: number): string {
  return /* wgsl */ `
@group(${group}) @binding(${firstBinding}) var<storage, read> spatial: array<u32>;
@group(${group}) @binding(${firstBinding + 1}) var<storage, read> probeStates: array<WorldProbeState>;

fn wp_probe_count() -> u32 {
  return select(0u, min(WP_CAP, arrayLength(&probeStates)), spatial[8] == 1u);
}

fn wp_grid_coord(i: u32) -> vec3u {
  let key = spatial[WP_KEYS + i];
  if (key == 0u || key == WP_NONE) {
    return vec3u(0u);
  }
  return wp_coord(key - 1u, vec3u(spatial[0], spatial[1], spatial[2]));
}

fn wp_find_probe(key: u32) -> u32 {
  var slot = wp_hash(key) & (WP_CAP - 1u);
  for (var attempt = 0u; attempt < 256u; attempt++) {
    let k = spatial[WP_KEYS + slot];
    if (k == key) {
      return slot;
    }
    if (k == 0u) {
      return WP_NONE;
    }
    slot = (slot + 1u) & (WP_CAP - 1u);
  }
  return WP_NONE;
}
`;
}

export const WORLD_PROBE_BUILD_WGSL = /* wgsl */ `
${WORLD_PROBE_SPATIAL_WGSL}
${HDDA_SPARSE_GEOMETRY_WGSL}
${hddaSparseGeometryBindingsWgsl(0, 3, 7)}

struct ProbeUpdate {
  control: vec4u,      // x updateEpoch, y layoutEpoch, z fullFlag, w reserved
  dirtyMinimum: vec4i,
  dirtyMaximum: vec4i,
}

@group(0) @binding(0) var<uniform> domain: HddaDomain;
@group(0) @binding(1) var<storage, read_write> probeSpatial: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> states: array<WorldProbeState>;
@group(0) @binding(6) var<uniform> update: ProbeUpdate;

@compute @workgroup_size(1)
fn initialize() {
  let d = domain.regionDimensions.xyz + vec3u(1u);
  let shape = all(domain.regionDimensions.xyz > vec3u(0u)) && all(d > domain.regionDimensions.xyz);
  var valid = false;
  if (shape) {
    valid = d.x <= 0xfffffffeu / d.y &&
      d.x * d.y <= 0xfffffffeu / d.z &&
      domain.originCell.w > 0.0 &&
      (domain.control.x & 9u) == 0u;
  }
  atomicStore(&probeSpatial[0], d.x);
  atomicStore(&probeSpatial[1], d.y);
  atomicStore(&probeSpatial[2], d.z);
  atomicStore(&probeSpatial[3], WP_CAP);
  for (var i = 0u; i < 3u; i++) {
    atomicStore(&probeSpatial[4u + i], bitcast<u32>(domain.originCell[i]));
  }
  atomicStore(&probeSpatial[7], bitcast<u32>(domain.originCell.w * 8.0));
  atomicStore(&probeSpatial[8], select(0u, 1u, valid));
  atomicStore(&probeSpatial[9], 0u);  // active unique corners
  atomicStore(&probeSpatial[10], 0u); // failed insertions
  atomicStore(&probeSpatial[11], 0u); // free placed probes
  atomicStore(&probeSpatial[12], update.control.x);
  atomicStore(&probeSpatial[13], update.control.y);
  atomicStore(&probeSpatial[14], domain.control.x);
}

@compute @workgroup_size(64)
fn prune_corners(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= WP_CAP || slot >= arrayLength(&states) || atomicLoad(&probeSpatial[8]) != 1u) {
    return;
  }
  let key = atomicLoad(&probeSpatial[WP_KEYS + slot]);
  if (key == 0u || key == WP_NONE) {
    return;
  }
  let dims = domain.regionDimensions.xyz;
  let corner = vec3i(wp_coord(key - 1u, dims + vec3u(1u)));
  for (var k = 0u; k < 8u; k++) {
    let off = vec3i(i32(k & 1u), i32((k >> 1u) & 1u), i32((k >> 2u) & 1u));
    let r = corner - off;
    if (any(r < vec3i(0)) || any(r >= vec3i(dims))) {
      continue;
    }
    let found = hdda_find_region(domain, hdda_region_key(vec3u(r), dims));
    if (found.y != 0u) {
      return;
    }
    if (found.x == HDDA_NONE) {
      continue;
    }
    let at = found.x * HDDA_REGION_WORDS;
    if ((hdda_regions[at + 17u] & 3u) != 1u) {
      return;
    }
    var anyOccupied = 0u;
    for (var q = 0u; q < 16u; q++) {
      anyOccupied |= hdda_regions[at + q];
    }
    if (anyOccupied != 0u) {
      return;
    }
  }
  atomicStore(&probeSpatial[WP_KEYS + slot], WP_NONE);
  atomicStore(&probeSpatial[WP_ACTIVE + slot], 0u);
  states[slot] = WorldProbeState(vec4f(0.0), vec4u(0u));
}

fn activate_corner(slot: u32) {
  let prior = atomicExchange(&probeSpatial[WP_ACTIVE + slot], update.control.x);
  if (prior != update.control.x) {
    atomicAdd(&probeSpatial[9], 1u);
  }
}

fn add_corner(key: u32) {
  for (var retry = 0u; retry < 32u; retry++) {
    var slot = wp_hash(key) & (WP_CAP - 1u);
    var candidate = WP_NONE;
    var expectedValue = WP_NONE;
    for (var attempt = 0u; attempt < 256u; attempt++) {
      let old = atomicLoad(&probeSpatial[WP_KEYS + slot]);
      if (old == key) {
        activate_corner(slot);
        return;
      }
      if (old == WP_NONE && candidate == WP_NONE) {
        candidate = slot;
        expectedValue = WP_NONE;
      }
      if (old == 0u) {
        if (candidate == WP_NONE) {
          candidate = slot;
          expectedValue = 0u;
        }
        break;
      }
      slot = (slot + 1u) & (WP_CAP - 1u);
    }
    if (candidate == WP_NONE) {
      break;
    }
    let insertion = atomicCompareExchangeWeak(&probeSpatial[WP_KEYS + candidate], expectedValue, key);
    if (insertion.exchanged || insertion.old_value == key) {
      activate_corner(candidate);
      return;
    }
  }
  atomicAdd(&probeSpatial[10], 1u);
}

@compute @workgroup_size(64)
fn emit_corners(@builtin(global_invocation_id) id: vec3u) {
  let r = id.x;
  if (atomicLoad(&probeSpatial[8]) != 1u || r >= arrayLength(&hdda_keys) || r >= arrayLength(&hdda_regions) / HDDA_REGION_WORDS) {
    return;
  }
  let key = hdda_keys[r];
  if (key == 0u || key == HDDA_NONE) {
    return;
  }
  let at = r * HDDA_REGION_WORDS;
  let flags = hdda_regions[at + 17u];
  if ((flags & 3u) != 1u) {
    return;
  }
  var anyOccupied = 0u;
  for (var i = 0u; i < 16u; i++) {
    anyOccupied |= hdda_regions[at + i];
  }
  if (anyOccupied == 0u) {
    return;
  }
  let region = wp_coord(key - 1u, domain.regionDimensions.xyz);
  if (any(region >= domain.regionDimensions.xyz)) {
    return;
  }
  let dims = domain.regionDimensions.xyz + vec3u(1u);
  for (var k = 0u; k < 8u; k++) {
    let corner = vec3u(k & 1u, (k >> 1u) & 1u, (k >> 2u) & 1u);
    add_corner(1u + wp_index(region + corner, dims));
  }
}

fn actual_free(p: vec3f, micro: f32) -> bool {
  let h = hdda_trace(domain, p, vec3f(1.0, 0.0, 0.0), 0.0, micro * 0.125);
  return h.cell.x == HDDA_CLEAR;
}

fn dirty_neighbour(c: vec3u) -> bool {
  if (update.control.z != 0u || update.dirtyMinimum.w == 0) {
    return true;
  }
  let p = vec3i(c);
  return all(p + vec3i(2) >= update.dirtyMinimum.xyz) && all(p - vec3i(2) <= update.dirtyMaximum.xyz);
}

@compute @workgroup_size(64)
fn place(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= WP_CAP || i >= arrayLength(&states)) {
    return;
  }
  let occupiedSlot = atomicLoad(&probeSpatial[8]) == 1u && atomicLoad(&probeSpatial[WP_ACTIVE + i]) == update.control.x;
  if (!occupiedSlot) {
    if (states[i].position.w != 0.0) {
      states[i] = WorldProbeState(vec4f(0.0), vec4u(0u));
    }
    return;
  }
  let key = atomicLoad(&probeSpatial[WP_KEYS + i]);
  let corner = wp_coord(key - 1u, domain.regionDimensions.xyz + vec3u(1u));
  let old = states[i];
  let dirty = dirty_neighbour(corner);
  if (old.position.w > 0.0 && old.status.y == update.control.y && old.status.z == key && !dirty) {
    // Clear dirty bit from prior geometry edit while preserving stable anchor.
    if ((old.status.w & 2u) != 0u) {
      states[i].status.w = 1u;
    }
    atomicAdd(&probeSpatial[11], 1u);
    return;
  }
  let spacing = domain.originCell.w * 8.0;
  let micro = domain.originCell.w * 0.25;
  let ideal = domain.originCell.xyz + vec3f(corner) * spacing;
  var found = false;
  var position = ideal;

  // Ring 0: eight touching micro-voxel centers (+/- 2.5 cm).
  for (var k = 0u; k < 8u; k++) {
    let side = vec3f(
      select(-1.0, 1.0, (k & 1u) != 0u),
      select(-1.0, 1.0, (k & 2u) != 0u),
      select(-1.0, 1.0, (k & 4u) != 0u)
    );
    let candidate = ideal + side * (micro * 0.5);
    if (actual_free(candidate, micro)) {
      position = candidate;
      found = true;
      break;
    }
  }
  // Ring 1: small local push-out (+/- 7.5 cm) to rescue corners grazing a wall
  // without pushing probes through thin 15-20 cm ceilings into the open sky.
  if (!found) {
    let axes = array<vec3f, 6>(
      vec3f(1.0, 0.0, 0.0), vec3f(-1.0, 0.0, 0.0),
      vec3f(0.0, 1.0, 0.0), vec3f(0.0, -1.0, 0.0),
      vec3f(0.0, 0.0, 1.0), vec3f(0.0, 0.0, -1.0)
    );
    let radius = 1.5 * micro;
    for (var a = 0u; a < 6u; a++) {
      let candidate = ideal + axes[a] * radius;
      if (actual_free(candidate, micro)) {
        position = candidate;
        found = true;
        break;
      }
    }
    if (!found) {
      for (var k = 0u; k < 8u; k++) {
        let side = vec3f(
          select(-1.0, 1.0, (k & 1u) != 0u),
          select(-1.0, 1.0, (k & 2u) != 0u),
          select(-1.0, 1.0, (k & 4u) != 0u)
        );
        let candidate = ideal + side * radius;
        if (actual_free(candidate, micro)) {
          position = candidate;
          found = true;
          break;
        }
      }
    }
  }

  if (!found) {
    states[i] = WorldProbeState(vec4f(0.0), vec4u(0u));
    return;
  }
  atomicAdd(&probeSpatial[11], 1u);
  states[i] = WorldProbeState(
    vec4f(position, spacing),
    vec4u(update.control.x, update.control.y, key, 1u | select(0u, 2u, dirty))
  );
}
`;
