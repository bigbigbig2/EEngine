/**
 * Compact physical source cells for the scene SDFGI.
 * Six axis-facing outgoing radiance records are a coarse directional product,
 * not an exact original-surface hit or a camera-colour cache.
 * Conceptual basis: Godot SDFGI six-direction light storage (MIT).
 * https://github.com/godotengine/godot/blob/4.4-stable/servers/rendering/renderer_rd/shaders/environment/sdfgi_direct_light.glsl
 */
export const SDFGI_VOXEL_RESOLUTION = 128;
export const SDFGI_VOXEL_CASCADE_COUNT = 4;
export const SDFGI_VOXEL_CELLS_PER_CASCADE = 128 ** 3;
export const SDFGI_VOXEL_SOLID_RECORD_BYTES = 8;
export const SDFGI_VOXEL_SOURCE_BYTES = 96;

export const SDFGI_VOXEL_SOURCE_TYPES_WGSL = /* wgsl */`
const SDFGI_SOURCE_FACE_MASK: u32 = 63u;
const SDFGI_SOURCE_UNKNOWN: u32 = 64u;
const SDFGI_SOURCE_UNRESOLVED: u32 = 0xffffffffu;
const SDFGI_SOURCE_CELLS: u32 = 2097152u;
const SDFGI_SOURCE_LEVELS: u32 = 4u;

struct SdfgiVoxelSource {
    // +X,-X,+Y,-Y,+Z,-Z; w = 0 unknown, 1 known, 2 partial.
    faces: array<vec4f, 6>,
}

fn sdfgi_voxel_source_face_normal(face: u32) -> vec3f {
    let axis = face >> 1u;
    let sign_value = select(1.0, -1.0, (face & 1u) != 0u);
    return vec3f(
        select(0.0, sign_value, axis == 0u),
        select(0.0, sign_value, axis == 1u),
        select(0.0, sign_value, axis == 2u));
}

fn sdfgi_voxel_source_flat_index(level: u32, p: vec3u) -> u32 {
    return level * SDFGI_SOURCE_CELLS + p.x + (p.y << 7u) + (p.z << 14u);
}

// 2-D indirect dispatch uses a 32768-group row when it exceeds one row.
fn sdfgi_voxel_source_lane(id: vec3u) -> u32 {
    return id.x + id.y * 2097152u;
}
`;

export const SDFGI_VOXEL_SOURCE_COMPACT_WGSL = /* wgsl */`
${SDFGI_VOXEL_SOURCE_TYPES_WGSL}
@group(0) @binding(0) var<storage, read> occupancy: array<u32>;
@group(0) @binding(1) var<storage, read_write> cell_to_slot: array<u32>;
@group(0) @binding(2) var<storage, read_write> records: array<vec2u>;
@group(0) @binding(3) var<storage, read_write> counters: array<atomic<u32>, 8>;
@group(0) @binding(4) var<uniform> params: vec4u; // level, source capacity, reserved
@group(0) @binding(5) var<storage, read_write> dispatch_args: array<u32, 8>;
@group(0) @binding(6) var<storage, read_write> sources: array<SdfgiVoxelSource>;
@group(0) @binding(7) var<storage, read> dirty_slots: array<u32>; // count then unique compact slots

@compute @workgroup_size(256)
fn compact(@builtin(global_invocation_id) id: vec3u) {
    if params.x >= SDFGI_SOURCE_LEVELS || id.x >= SDFGI_SOURCE_CELLS {
        return;
    }
    let cell = params.x * SDFGI_SOURCE_CELLS + id.x;
    if cell >= arrayLength(&cell_to_slot) {
        return;
    }
    if cell >= arrayLength(&occupancy) {
        cell_to_slot[cell] = SDFGI_SOURCE_UNRESOLVED;
        return;
    }
    let flags = occupancy[cell] & (SDFGI_SOURCE_FACE_MASK | SDFGI_SOURCE_UNKNOWN);
    if (flags & SDFGI_SOURCE_UNKNOWN) != 0u {
        atomicAdd(&counters[2], 1u);
    }
    if (flags & SDFGI_SOURCE_FACE_MASK) == 0u || (flags & SDFGI_SOURCE_UNKNOWN) != 0u {
        cell_to_slot[cell] = select(0u, SDFGI_SOURCE_UNRESOLVED, flags != 0u);
        return;
    }
    let slot = atomicAdd(&counters[0], 1u);
    let capacity = min(params.y, arrayLength(&records));
    if slot >= capacity {
        atomicAdd(&counters[1], 1u);
        cell_to_slot[cell] = SDFGI_SOURCE_UNRESOLVED;
        return;
    }
    records[slot] = vec2u(cell, flags);
    cell_to_slot[cell] = slot + 1u;
}

fn store_dispatch(base: u32, lanes: u32) {
    let groups = (lanes + 63u) / 64u;
    dispatch_args[base] = min(groups, 32768u);
    dispatch_args[base + 1u] = max(1u, (groups + 32767u) / 32768u);
    dispatch_args[base + 2u] = 1u;
    dispatch_args[base + 3u] = lanes;
}

@compute @workgroup_size(1)
fn prepare_dispatch() {
    let count = min(atomicLoad(&counters[0]), min(params.y, arrayLength(&records)));
    atomicStore(&counters[3], count);
    store_dispatch(0u, count);
    store_dispatch(4u, count * 6u);
}

// Clear all six real slots. The separate indirect buffer above is not bound to
// this entry point, avoiding indirect-argument/storage usage aliasing.
@compute @workgroup_size(64)
fn clear_source(@builtin(global_invocation_id) id: vec3u) {
    let lane = sdfgi_voxel_source_lane(id);
    let count = min(atomicLoad(&counters[3]), arrayLength(&sources));
    if lane >= count { return; }
    for (var face = 0u; face < 6u; face++) {
        sources[lane].faces[face] = vec4f(0.0);
    }
}
// Stable slot updates: only invalidated physical records are cleared.
// The owner supplies each dirty slot once, preserving all other sources.
@compute @workgroup_size(64)
fn clear_dirty_source(@builtin(global_invocation_id) id: vec3u) {
    let lane = sdfgi_voxel_source_lane(id);
    if arrayLength(&dirty_slots) == 0u { return; }
    let count = min(dirty_slots[0], arrayLength(&dirty_slots) - 1u);
    if lane >= count { return; }
    let slot = dirty_slots[lane + 1u];
    if slot >= arrayLength(&sources) { return; }
    for (var face = 0u; face < 6u; face++) {
        sources[slot].faces[face] = vec4f(0.0);
    }
}
`;

/**
 * Read-only bindings, consecutive locations:
 * cell-to-source slot map, solid cell records, six-face radiance.
 * A hit with no qualified source returns unknown, never an escape.
 */
export function sdfgiVoxelSourceLookupWgsl(group: number, firstBinding: number): string {
    return /* wgsl */`
${SDFGI_VOXEL_SOURCE_TYPES_WGSL}
@group(${group}) @binding(${firstBinding}) var<storage, read> sdfgi_source_cell_to_slot: array<u32>;
@group(${group}) @binding(${firstBinding + 1}) var<storage, read> sdfgi_source_records: array<vec2u>;
@group(${group}) @binding(${firstBinding + 2}) var<storage, read> sdfgi_source_radiance: array<SdfgiVoxelSource>;

fn sdfgi_voxel_source_lookup(cell_global: u32, ray_direction: vec3f) -> vec4f {
    if cell_global >= arrayLength(&sdfgi_source_cell_to_slot) {
        return vec4f(0.0);
    }
    let encoded = sdfgi_source_cell_to_slot[cell_global];
    if encoded == 0u || encoded == SDFGI_SOURCE_UNRESOLVED {
        return vec4f(0.0);
    }
    let slot = encoded - 1u;
    if slot >= arrayLength(&sdfgi_source_records) || slot >= arrayLength(&sdfgi_source_radiance) {
        return vec4f(0.0);
    }
    let record = sdfgi_source_records[slot];
    if record.x != cell_global { return vec4f(0.0); }

    let outgoing = -ray_direction;
    var qualified_weight = 0.0;
    var represented_weight = 0.0;
    var radiance = vec3f(0.0);
    var partial = (record.y & SDFGI_SOURCE_UNKNOWN) != 0u;
    for (var face = 0u; face < 6u; face++) {
        if (record.y & (1u << face)) == 0u { continue; }
        let weight = max(dot(outgoing, sdfgi_voxel_source_face_normal(face)), 0.0);
        if weight <= 0.0 { continue; }
        represented_weight += weight;
        let value = sdfgi_source_radiance[slot].faces[face];
        if value.w != 1.0 && value.w != 2.0 {
            partial = true;
            continue;
        }
        if value.w == 2.0 { partial = true; }
        qualified_weight += weight;
        radiance += weight * value.rgb;
    }
    if qualified_weight <= 0.0 || represented_weight <= 0.0 {
        return vec4f(0.0);
    }

    // Don't brighten a partially represented direction by renormalizing only
    // the successful faces. Preserve its known fraction and partial status.
    return vec4f(radiance / represented_weight, select(1.0, 2.0, partial));
}
`;
}

/**
 * Rebuild remap: prior and current grids describe identical-size world cells.
 * shifts = current origin minus prior origin in integer cell units.
 * Dirty AABBs are actual swept world bounds (two vec4f per box).
 * Distinct source and Native-map entries keep the WebGPU baseline at <=8
 * storage bindings; both use precisely the same physical cell qualification.
 */
export const SDFGI_VOXEL_SOURCE_REMAP_PARAMS_BYTES = 144;
export const SDFGI_VOXEL_SOURCE_REMAP_WGSL = /* wgsl */`
${SDFGI_VOXEL_SOURCE_TYPES_WGSL}
struct SdfgiSourceRemapParams {
    control: vec4u, // global reset, dirty box count, Native capacity, reserved
    shifts: array<vec4i, 4>,
    grids: array<vec4f, 4>, // actual new lower corner xyz, cell size w
}
@group(0) @binding(0) var<uniform> p: SdfgiSourceRemapParams;
@group(0) @binding(1) var<storage, read> new_records: array<vec2u>;
@group(0) @binding(2) var<storage, read> new_counters: array<u32, 8>;
@group(0) @binding(3) var<storage, read> old_map: array<u32>;
@group(0) @binding(4) var<storage, read> old_records: array<vec2u>;
@group(0) @binding(5) var<storage, read> dirty_bounds: array<vec4f>;
@group(0) @binding(6) var<storage, read> old_sources: array<SdfgiVoxelSource>;
@group(0) @binding(7) var<storage, read_write> new_sources: array<SdfgiVoxelSource>;
@group(0) @binding(8) var<storage, read> old_face_map: array<u32>;
@group(0) @binding(9) var<storage, read_write> new_face_map: array<u32>;
@group(0) @binding(10) var<storage, read_write> used_native: array<atomic<u32>>;
@group(0) @binding(11) var<storage, read_write> free_list: array<atomic<u32>>;
@group(0) @binding(12) var<storage, read_write> allocation: array<atomic<u32>, 4>;

fn source_cell_xyz(cell: u32) -> vec3u {
    return vec3u(cell & 127u, (cell >> 7u) & 127u, (cell >> 14u) & 127u);
}

// 0xffffffff means no valid retained address, never "same cell by chance".
fn old_source_slot(record: vec2u) -> u32 {
    if p.control.x != 0u { return SDFGI_SOURCE_UNRESOLVED; }
    let level = record.x / SDFGI_SOURCE_CELLS;
    if level >= SDFGI_SOURCE_LEVELS || p.control.y > arrayLength(&dirty_bounds) / 2u {
        return SDFGI_SOURCE_UNRESOLVED;
    }
    let cell = source_cell_xyz(record.x % SDFGI_SOURCE_CELLS);
    let grid = p.grids[level];
    if !(grid.w > 0.0) { return SDFGI_SOURCE_UNRESOLVED; }
    let lo = grid.xyz + vec3f(cell) * grid.w;
    let hi = lo + vec3f(grid.w);
    // Any intersection (including contact) invalidates the shared cell.
    for (var i = 0u; i < p.control.y; i++) {
        let bmin = dirty_bounds[2u * i].xyz;
        let bmax = dirty_bounds[2u * i + 1u].xyz;
        if !all(bmin <= bmax) || (all(lo <= bmax) && all(hi >= bmin)) {
            return SDFGI_SOURCE_UNRESOLVED;
        }
    }
    let old_cell = vec3i(cell) + p.shifts[level].xyz;
    if any(old_cell < vec3i(0)) || any(old_cell >= vec3i(128)) {
        return SDFGI_SOURCE_UNRESOLVED;
    }
    let old_global = sdfgi_voxel_source_flat_index(level, vec3u(old_cell));
    if old_global >= arrayLength(&old_map) { return SDFGI_SOURCE_UNRESOLVED; }
    let encoded = old_map[old_global];
    if encoded == 0u || encoded == SDFGI_SOURCE_UNRESOLVED { return SDFGI_SOURCE_UNRESOLVED; }
    let slot = encoded - 1u;
    if slot >= arrayLength(&old_records) { return SDFGI_SOURCE_UNRESOLVED; }
    let old_record = old_records[slot];
    if old_record.x != old_global || old_record.y != record.y {
        return SDFGI_SOURCE_UNRESOLVED;
    }
    return slot;
}

@compute @workgroup_size(64)
fn remap_sources(@builtin(global_invocation_id) id: vec3u) {
    let slot = sdfgi_voxel_source_lane(id);
    if slot >= min(new_counters[3], min(arrayLength(&new_records), arrayLength(&new_sources))) {
        return;
    }
    let prior = old_source_slot(new_records[slot]);
    if prior < arrayLength(&old_sources) {
        new_sources[slot] = old_sources[prior];
    } else {
        for (var face = 0u; face < 6u; face++) {
            new_sources[slot].faces[face] = vec4f(0.0);
        }
    }
}

@compute @workgroup_size(64)
fn remap_native(@builtin(global_invocation_id) id: vec3u) {
    let slot = sdfgi_voxel_source_lane(id);
    if slot >= min(new_counters[3], min(arrayLength(&new_records), arrayLength(&new_face_map) / 6u)) {
        return;
    }
    let record = new_records[slot];
    let prior = old_source_slot(record);
    for (var face = 0u; face < 6u; face++) {
        let address = slot * 6u + face;
        var encoded = 0u;
        if prior < arrayLength(&old_face_map) / 6u && (record.y & (1u << face)) != 0u {
            let previous = old_face_map[prior * 6u + face];
            if previous > 0u && previous <= p.control.z {
                let index = previous - 1u;
                let word = index >> 5u;
                if word < arrayLength(&used_native) {
                    // A valid world-cell mapping is one-to-one. The bitmap is
                    // shared by disjoint cells that happen to occupy one word.
                    atomicOr(&used_native[word], 1u << (index & 31u));
                    encoded = previous;
                }
            }
        }
        new_face_map[address] = encoded;
    }
}

// The owner clears the bitmap and free_list[0] before rebuilding. All
// marking completes before this scan; all pushes complete before capture.
@compute @workgroup_size(64)
fn free_native(@builtin(global_invocation_id) id: vec3u) {
    let index = sdfgi_voxel_source_lane(id);
    let high_water = min(atomicLoad(&allocation[0]), p.control.z);
    if index >= high_water { return; }
    let word = index >> 5u;
    if word >= arrayLength(&used_native) || arrayLength(&free_list) == 0u {
        return;
    }
    let is_used = (atomicLoad(&used_native[word]) & (1u << (index & 31u))) != 0u;
    if is_used { return; }
    let capacity = arrayLength(&free_list) - 1u;
    loop {
        let count = atomicLoad(&free_list[0]);
        if count >= capacity {
            atomicAdd(&allocation[1], 1u);
            return;
        }
        if atomicCompareExchangeWeak(&free_list[0], count, count + 1u).exchanged {
            atomicStore(&free_list[count + 1u], index);
            return;
        }
    }
}
`;
