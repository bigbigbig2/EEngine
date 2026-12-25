import { FOG_MEDIA_OCCUPANCY_WGSL } from "./fog.js";
import { transparentReceiverBoundsWgsl } from "./transparent_receiver_bounds.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import { VIEW_GEOMETRY_WGSL } from "../gpu/ViewGeometryAbi.js";
import {
  LIGHT_DATABASE_READ_CHUNK,
  LIGHT_FLAG_TWO_SIDED,
  POINT_LIGHT_DESCRIPTOR,
  RECT_AREA_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR
} from "../gpu/LightDatabase.js";
import { LOCAL_LIGHT_TYPES_WGSL } from "../gpu/GpuLocalLightWorkAbi.js";

/** Portable count/scan/scatter. No subgroup, private light array or global reservation loop. */
export const LOCAL_LIGHT_TRANSPARENT_OCCUPANCY_WGSL = /* wgsl */ `
${LOCAL_LIGHT_TYPES_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${transparentReceiverBoundsWgsl(5)}
struct WorkSettings {
  bounds: u32, task_counts: u32, task_prefix: u32, counts: u32,
  cursors: u32, occupancy: u32, indirect_width: u32, instance_generation: u32,
}
@group(0) @binding(0) var<uniform> parameters: LocalLightParameters;
@group(0) @binding(1) var<uniform> settings: WorkSettings;
@group(0) @binding(2) var<storage, read> work: ViewClusterQueueRead;
@group(0) @binding(3) var<storage, read> instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(4) var<storage, read_write> scratch: array<atomic<u32>>;
@group(1) @binding(0) var<storage, read_write> receiver_dispatch: array<u32>;
@compute @workgroup_size(1)
fn transparent_prepare() {
  let count = min(work.control.count, arrayLength(&work.refs));
  let groups = (count + 63u) / 64u;
  receiver_dispatch[0] = min(groups, 65535u);
  receiver_dispatch[1] = (groups + 65534u) / 65535u;
  receiver_dispatch[2] = 1u;
}
@compute @workgroup_size(64)
fn transparent_occupancy(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x + id.y * 65535u * 64u;
  if slot >= min(work.control.count, arrayLength(&work.refs)) { return; }
  let record = work.refs[slot];
  if record.instance_slot >= arrayLength(&instances) { return; }
  let instance = instances[record.instance_slot];
  let expected_inst_gen = select(work.control.generation, settings.instance_generation, settings.instance_generation != 0u);
  if instance.generation != expected_inst_gen { return; }
  let transform = hot_instance_object_to_world(instance);
  let bound = transparent_receiver_bounds(record, vec3f(0.0), vec3f(0.0));
  let local_center = (bound.low + bound.high) * 0.5;
  let local_radius = length((bound.high - bound.low) * 0.5);
  let center = (parameters.view * transform * vec4f(local_center, 1.0)).xyz;
  // Frobenius bound remains conservative under shear/nonuniform scale.
  let transformed_radius = local_radius * sqrt(dot(transform[0].xyz, transform[0].xyz) +
    dot(transform[1].xyz, transform[1].xyz) + dot(transform[2].xyz, transform[2].xyz));
  let radius = transformed_radius + (length(center) + transformed_radius + 1.0) * 0.000004;
  let distance = -center.z;
  if distance + radius <= 0.0 { return; }
  var lo = vec2u(0u);
  var hi = parameters.grid.zw;
  if distance - radius > parameters.depth.x {
    var minimum = vec2f(1e30);
    var maximum = vec2f(-1e30);
    for (var corner = 0u; corner < 8u; corner++) {
      let signs = vec3f(select(-1.0, 1.0, (corner & 1u) != 0u),
        select(-1.0, 1.0, (corner & 2u) != 0u), select(-1.0, 1.0, (corner & 4u) != 0u));
      let point = center + signs * radius;
      let ndc = point.xy * parameters.projection.xy / -point.z + parameters.projection.zw;
      minimum = min(minimum, ndc); maximum = max(maximum, ndc);
    }
    let lower = (vec2f(minimum.x, -maximum.y) * 0.5 + 0.5) * vec2f(parameters.grid.xy) - 1.0;
    let upper = (vec2f(maximum.x, -minimum.y) * 0.5 + 0.5) * vec2f(parameters.grid.xy) + 1.0;
    lo = vec2u(clamp(floor(lower / 32.0), vec2f(0.0), vec2f(parameters.grid.zw)));
    hi = vec2u(clamp(floor(upper / 32.0) + 1.0, vec2f(0.0), vec2f(parameters.grid.zw)));
  }
  let first = local_light_slice(max(0.0, distance - radius), parameters);
  let last = local_light_slice(distance + radius, parameters);
  let mask = ((1u << (last - first + 1u)) - 1u) << first;
  for (var y = lo.y; y < hi.y; y++) {
    for (var x = lo.x; x < hi.x; x++) {
      atomicOr(&scratch[settings.occupancy + x + y * parameters.grid.z], mask);
    }
  }
}
`;

export const LOCAL_LIGHT_WORK_WGSL = /* wgsl */ `
${LOCAL_LIGHT_TYPES_WGSL}
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
struct WorkSettings {
  bounds: u32,
  task_counts: u32,
  task_prefix: u32,
  counts: u32,
  cursors: u32,
  occupancy: u32,
  indirect_width: u32,
  reserved: u32,
}
@group(0) @binding(0) var<uniform> parameters: LocalLightParameters;
@group(0) @binding(1) var<uniform> settings: WorkSettings;
@group(0) @binding(2) var<storage, read> database: array<u32>;
@group(0) @binding(3) var<storage, read_write> output: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> scratch: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> lookup: array<LocalLightLookup>;
@group(0) @binding(6) var<storage, read_write> indirect: array<u32>;
@group(0) @binding(8) var depth: texture_depth_2d;

fn fail(flag: u32) {
  atomicOr(&output[2], flag);
  atomicStore(&output[1], 1u);
  atomicStore(&output[13], 0u);
}
fn finite(value: f32) -> bool {
  return value == value && abs(value) <= 3.402823e38;
}
fn light_sphere(tuple: u32) -> vec4f {
  let slot = tuple & 0xffffffu;
  let kind = tuple >> 24u;
  var position: vec3f;
  var cutoff: f32;
  var radius: f32;
  if (kind == 0u) {
    let light = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&database, slot);
    position = light.position;
    cutoff = light.distance;
    radius = light.radius;
  } else if (kind == 1u) {
    let light = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&database, slot);
    position = light.position;
    cutoff = light.distance;
    radius = light.radius;
  } else {
    let light = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&database, slot);
    position = light.position;
    cutoff = light.distance;
    // Exact conservative half-diagonal bound for an arbitrary affine rectangle (tighter than |r|+|u|).
    radius = sqrt(
      dot(light.right_half, light.right_half) +
      dot(light.up_half, light.up_half) +
      2.0 * abs(dot(light.right_half, light.up_half))
    );
  }
  let center = (parameters.view * vec4f(position, 1.0)).xyz;
  // Non-positive or unbounded cutoff has infinite support; finite support includes emitter radius.
  let has_finite_cutoff = cutoff > 0.0 && cutoff < 1.0e18;
  let support = select(-1.0, (cutoff + max(radius, 0.0)) * 1.000002 + 1e-5, has_finite_cutoff);
  return vec4f(center, support);
}
// Optional view-space half-space emitting plane (xyz = unit view-space normal, w = dot(center, normal))
// for 1-sided RectAreaLights and narrow (<90 deg) SpotLights; xyz = 0 disables plane culling.
fn light_plane(tuple: u32, sphere: vec4f) -> vec4f {
  let slot = tuple & 0xffffffu;
  let kind = tuple >> 24u;
  if (kind == 2u) {
    let light = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&database, slot);
    if ((light.flags & ${LIGHT_FLAG_TWO_SIDED}u) == 0u) {
      let dir_v = (parameters.view * vec4f(light.direction, 0.0)).xyz;
      let len2 = dot(dir_v, dir_v);
      if (len2 > 1.0e-12) {
        let n = dir_v * inverseSqrt(len2);
        return vec4f(n, dot(sphere.xyz, n));
      }
    }
  } else if (kind == 1u) {
    let light = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&database, slot);
    if (light.coneCos >= 0.0) {
      let dir_v = (parameters.view * vec4f(light.direction, 0.0)).xyz;
      let len2 = dot(dir_v, dir_v);
      if (len2 > 1.0e-12) {
        let n = dir_v * inverseSqrt(len2);
        return vec4f(n, dot(sphere.xyz, n) - max(light.radius, 0.0));
      }
    }
  }
  return vec4f(0.0);
}

@compute @workgroup_size(64)
fn bounds(@builtin(global_invocation_id) id: vec3u) {
  let light = id.x;
  if light >= parameters.context.w {
    return;
  }
  let tuple = atomicLoad(&output[32u + light]);
  let slot = tuple & 0xffffffu;
  let kind = tuple >> 24u;
  var address = 0xffffffffu;
  var bitmap = 0u;
  var bit = 0u;
  if (kind == 0u) {
    bit = (slot % POINT_LIGHTS_ELEMENTS_PER_PAGE) % 32u;
    address = point_lights_page_address(&database, slot / POINT_LIGHTS_ELEMENTS_PER_PAGE);
    if (address != 0xffffffffu) {
      bitmap = point_lights_page_bitmap_word(&database, address, (slot % POINT_LIGHTS_ELEMENTS_PER_PAGE) / 32u);
    }
  } else if (kind == 1u) {
    bit = (slot % SPOT_LIGHTS_ELEMENTS_PER_PAGE) % 32u;
    address = spot_lights_page_address(&database, slot / SPOT_LIGHTS_ELEMENTS_PER_PAGE);
    if (address != 0xffffffffu) {
      bitmap = spot_lights_page_bitmap_word(&database, address, (slot % SPOT_LIGHTS_ELEMENTS_PER_PAGE) / 32u);
    }
  } else {
    bit = (slot % RECT_AREA_LIGHTS_ELEMENTS_PER_PAGE) % 32u;
    address = rect_area_lights_page_address(&database, slot / RECT_AREA_LIGHTS_ELEMENTS_PER_PAGE);
    if (address != 0xffffffffu) {
      bitmap = rect_area_lights_page_bitmap_word(&database, address, (slot % RECT_AREA_LIGHTS_ELEMENTS_PER_PAGE) / 32u);
    }
  }
  if address == 0xffffffffu || (bitmap & (1u << bit)) == 0u {
    fail(8u);
    return;
  }
  let sphere = light_sphere(tuple);
  let base = settings.bounds + light * 8u;
  var lower = vec3u(0u);
  var upper = vec3u(parameters.grid.zw, 24u);
  var global = sphere.w <= 0.0 || !finite(sphere.w) || !all(vec3<bool>(finite(sphere.x), finite(sphere.y), finite(sphere.z)));
  if !global {
    let z = -sphere.z;
    if z + sphere.w <= 0.0 {
      upper = vec3u(0u);
    } else {
      lower.z = local_light_slice(max(0.0, z - sphere.w), parameters);
      upper.z = local_light_slice(z + sphere.w, parameters) + 1u;
      if z - sphere.w > parameters.depth.x {
        var min_ndc = vec2f(1e30);
        var max_ndc = vec2f(-1e30);
        // Project the enclosing AABB: valid only with all corners in front of the near plane.
        for (var corner = 0u; corner < 8u; corner++) {
          let sign_value = vec3f(select(-1.0, 1.0, (corner & 1u) != 0u), select(-1.0, 1.0, (corner & 2u) != 0u), select(-1.0, 1.0, (corner & 4u) != 0u));
          let p = sphere.xyz + sign_value * sphere.w;
          let ndc = p.xy * parameters.projection.xy / -p.z + parameters.projection.zw;
          min_ndc = min(min_ndc, ndc);
          max_ndc = max(max_ndc, ndc);
        }
        if !all(vec4<bool>(finite(min_ndc.x), finite(min_ndc.y), finite(max_ndc.x), finite(max_ndc.y))) {
          global = true;
        } else {
          let screen = vec2f(parameters.grid.xy);
          let lo = (vec2f(min_ndc.x, -max_ndc.y) * 0.5 + 0.5) * screen - 1.0;
          let hi = (vec2f(max_ndc.x, -min_ndc.y) * 0.5 + 0.5) * screen + 1.0;
          lower = vec3u(vec2u(clamp(floor(lo / 32.0), vec2f(0.0), vec2f(parameters.grid.zw))), lower.z);
          upper = vec3u(vec2u(clamp(floor(hi / 32.0) + 1.0, vec2f(0.0), vec2f(parameters.grid.zw))), upper.z);
        }
      }
    }
  }
  if global {
    let slot = atomicAdd(&output[8], 1u);
    atomicStore(&output[32u + atomicLoad(&output[9]) + slot], light);
    upper = lower;
  }
  let extent = upper - lower;
  let regions = extent.x * extent.y * extent.z;
  for (var axis = 0u; axis < 3u; axis++) {
    atomicStore(&scratch[base + axis], lower[axis]);
    atomicStore(&scratch[base + 3u + axis], upper[axis]);
  }
  atomicStore(&scratch[base + 6u], tuple);
  atomicStore(&scratch[base + 7u], regions);
  atomicStore(&scratch[settings.task_counts + light], (regions + 63u) / 64u);
}

var<workgroup> masks: array<u32, 256>;
@compute @workgroup_size(256)
fn occupancy(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  var mask = 0u;
  let near_z = parameters.depth.x;
  let inv_log_ratio = 23.0 / log2(parameters.depth.y / near_z);
  let tile_origin = group.xy * 32u;
  for (var sample = lane; sample < 1024u; sample += 256u) {
    let pixel = tile_origin + vec2u(sample & 31u, sample >> 5u);
    if all(pixel < parameters.grid.xy) {
      let d = textureLoad(depth, vec2i(pixel), 0);
      if (d > 0.0) {
        let z = parameters.depth.w / (d + parameters.depth.z);
        let slice = u32(clamp(floor(log2(max(z, near_z) / near_z) * inv_log_ratio), 0.0, 23.0));
        mask |= 1u << slice;
      }
    }
  }
  mask |= ((mask << 1u) & 0x00ffffffu) | (mask >> 1u);
  masks[lane] = mask;
  workgroupBarrier();
  for (var step = 128u; step > 0u; step >>= 1u) {
    if lane < step {
      masks[lane] |= masks[lane + step];
    }
    workgroupBarrier();
  }
  if lane == 0u {
    atomicStore(&scratch[settings.occupancy + group.x + group.y * parameters.grid.z], masks[0]);
  }
}

@compute @workgroup_size(1)
fn schedule() {
  let n = parameters.context.w;
  var tasks = 0u;
  if n > 0u {
    tasks = atomicLoad(&scratch[settings.task_prefix + n - 1u]) + atomicLoad(&scratch[settings.task_counts + n - 1u]);
  }
  atomicStore(&output[14], tasks * 64u);
  if tasks == 0u && atomicLoad(&output[8]) == 0u && atomicLoad(&output[2]) == 0u {
    atomicStore(&output[1], 0u);
  }
  if tasks > atomicLoad(&output[15]) / 64u {
    fail(1u);
  }
  let enabled = atomicLoad(&output[1]) == 2u && tasks > 0u;
  let x = min(tasks, settings.indirect_width);
  indirect[0] = select(0u, x, enabled);
  indirect[1] = select(0u, (tasks + settings.indirect_width - 1u) / settings.indirect_width, enabled);
  indirect[2] = 1u;
}

fn sphere_intersects_cluster(sphere: vec4f, plane: vec4f, cell: vec3u, lo_z: f32, hi_z: f32) -> bool {
  let z = -sphere.z;
  if z + sphere.w < lo_z || z - sphere.w > hi_z {
    return false;
  }
  let lo_pixel = vec2f(cell.xy * 32u) - 1.0;
  let hi_pixel = vec2f(min((cell.xy + 1u) * 32u, parameters.grid.xy)) + 1.0;
  let lo = (lo_pixel / vec2f(parameters.grid.xy) * 2.0 - 1.0 - vec2f(parameters.projection.z, -parameters.projection.w)) / parameters.projection.xy;
  let hi = (hi_pixel / vec2f(parameters.grid.xy) * 2.0 - 1.0 - vec2f(parameters.projection.z, -parameters.projection.w)) / parameters.projection.xy;
  // Four side planes, expanded by the sphere radius (exact squared comparison: 0 sqrt() SFU ops!).
  let p = vec2f(sphere.x, -sphere.y);
  let r2 = sphere.w * sphere.w;
  let d_lx = p.x - lo.x * z;
  if d_lx < 0.0 && d_lx * d_lx > r2 * (1.0 + lo.x * lo.x) {
    return false;
  }
  let d_hx = hi.x * z - p.x;
  if d_hx < 0.0 && d_hx * d_hx > r2 * (1.0 + hi.x * hi.x) {
    return false;
  }
  let d_ly = p.y - lo.y * z;
  if d_ly < 0.0 && d_ly * d_ly > r2 * (1.0 + lo.y * lo.y) {
    return false;
  }
  let d_hy = hi.y * z - p.y;
  if d_hy < 0.0 && d_hy * d_hy > r2 * (1.0 + hi.y * hi.y) {
    return false;
  }
  // Exact conservative view-space AABB half-space cull for 1-sided RectAreaLights & <90 deg SpotLights.
  if cell.z < 23u && dot(plane.xyz, plane.xyz) > 0.5 {
    let x_min = min(lo.x * lo_z, lo.x * hi_z);
    let x_max = max(hi.x * lo_z, hi.x * hi_z);
    let y_min = min(-hi.y * lo_z, -hi.y * hi_z);
    let y_max = max(-lo.y * lo_z, -lo.y * hi_z);
    let p_max = vec3f(
      select(x_min, x_max, plane.x > 0.0),
      select(y_min, y_max, plane.y > 0.0),
      select(-hi_z, -lo_z, plane.z > 0.0)
    );
    if dot(p_max, plane.xyz) < plane.w - 1.0e-3 {
      return false;
    }
  }
  return true;
}
var<workgroup> task_valid: u32;
var<workgroup> task_sphere: vec4f;
var<workgroup> task_plane: vec4f;
var<workgroup> task_lower: vec3u;
var<workgroup> task_extent: vec3u;
var<workgroup> task_meta: vec4u; // region_base, regions, publication ordinal, indices_offset
var<workgroup> task_capacity: u32;
var<workgroup> wg_slice_z: array<f32, 25>;
fn pair_task(group: vec3u, lane: u32, scatter: bool) {
  let task = group.y * settings.indirect_width + group.x;
  // Parallel precomputation of all 25 cluster Z-slice boundaries (eliminates 2x exp2() per thread!).
  if lane < 25u {
    let log_scale = log2(parameters.depth.y / parameters.depth.x) / 23.0;
    wg_slice_z[lane] = select(
      select(parameters.depth.x * exp2(f32(lane) * log_scale), 3.402823e38, lane == 24u),
      0.0,
      lane == 0u
    );
  }
  if lane == 0u {
    let total_tasks = atomicLoad(&output[14]) / 64u;
    if task < total_tasks {
      // upper_bound selects the non-empty range even with repeated zero prefixes.
      var low = 0u;
      var high = parameters.context.w;
      while low < high {
        let mid = (low + high) / 2u;
        if atomicLoad(&scratch[settings.task_prefix + mid]) <= task {
          low = mid + 1u;
        } else {
          high = mid;
        }
      }
      let light = low - 1u;
      let base = settings.bounds + light * 8u;
      let lo = vec3u(atomicLoad(&scratch[base]), atomicLoad(&scratch[base + 1u]), atomicLoad(&scratch[base + 2u]));
      let hi = vec3u(atomicLoad(&scratch[base + 3u]), atomicLoad(&scratch[base + 4u]), atomicLoad(&scratch[base + 5u]));
      let task_tuple = atomicLoad(&scratch[base + 6u]);
      let s = light_sphere(task_tuple);
      task_sphere = s;
      task_plane = light_plane(task_tuple, s);
      task_lower = lo;
      task_extent = hi - lo;
      task_meta = vec4u(
        (task - atomicLoad(&scratch[settings.task_prefix + light])) * 64u,
        atomicLoad(&scratch[base + 7u]),
        light,
        atomicLoad(&output[12])
      );
      task_capacity = atomicLoad(&output[11]);
      task_valid = 1u;
    } else {
      task_valid = 0u;
    }
  }
  workgroupBarrier();
  if task_valid == 0u {
    return;
  }
  let region = task_meta.x + lane;
  if region >= task_meta.y {
    return;
  }
  let extent = task_extent;
  let cell = task_lower + vec3u(region % extent.x, (region / extent.x) % extent.y, region / (extent.x * extent.y));
  let tile = cell.x + cell.y * parameters.grid.z;
  if (atomicLoad(&scratch[settings.occupancy + tile]) & (1u << cell.z)) == 0u {
    return;
  }
  if !sphere_intersects_cluster(task_sphere, task_plane, cell, wg_slice_z[cell.z], wg_slice_z[cell.z + 1u]) {
    return;
  }
  let cluster = tile + cell.z * parameters.grid.z * parameters.grid.w;
  if scatter {
    let cursor = atomicAdd(&scratch[settings.cursors + cluster], 1u);
    let range = lookup[cluster];
    if cursor >= range.count || range.offset + cursor >= task_capacity {
      fail(4u);
      return;
    }
    atomicStore(&output[32u + task_meta.w + range.offset + cursor], task_meta.z);
  } else {
    atomicAdd(&scratch[settings.counts + cluster], 1u);
  }
}
@compute @workgroup_size(64)
fn count(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  pair_task(group, lane, false);
}
@compute @workgroup_size(64)
fn scatter(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  pair_task(group, lane, true);
}

@compute @workgroup_size(64)
fn allocate(@builtin(global_invocation_id) id: vec3u) {
  let cluster = id.x;
  let clusters = atomicLoad(&output[10]);
  if cluster >= clusters {
    return;
  }
  let offset = atomicLoad(&scratch[settings.cursors + cluster]);
  let count_value = atomicLoad(&scratch[settings.counts + cluster]);
  lookup[cluster] = LocalLightLookup(offset, count_value);
  atomicStore(&scratch[settings.cursors + cluster], 0u);
  if cluster + 1u == clusters {
    let total = offset + count_value;
    atomicStore(&output[13], total);
    if total > atomicLoad(&output[11]) {
      fail(2u);
    }
  }
}
@compute @workgroup_size(1)
fn scatter_schedule() {
  if atomicLoad(&output[1]) != 2u {
    indirect[0] = 0u;
    indirect[1] = 0u;
  }
}
@compute @workgroup_size(64)
fn finalize(@builtin(global_invocation_id) id: vec3u) {
  if id.x < atomicLoad(&output[10]) && atomicLoad(&output[1]) == 2u {
    if atomicLoad(&scratch[settings.cursors + id.x]) != lookup[id.x].count {
      fail(4u);
    }
  }
}
`;

/** Recursive block scan uses disjoint regions in one scratch allocation. Add dispatches run top-down. */
export const LOCAL_LIGHT_SCAN_WGSL = /* wgsl */ `
struct ScanParameters {
  source: u32,
  destination: u32,
  sums: u32,
  count: u32,
}
@group(0) @binding(0) var<uniform> parameters: ScanParameters;
@group(0) @binding(1) var<storage, read_write> words: array<u32>;
var<workgroup> values: array<u32, 256>;
@compute @workgroup_size(256)
fn scan(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  var value = 0u;
  if id.x < parameters.count {
    value = words[parameters.source + id.x];
  }
  values[lane] = value;
  workgroupBarrier();
  for (var step = 1u; step < 256u; step *= 2u) {
    var previous = 0u;
    if lane >= step {
      previous = values[lane - step];
    }
    workgroupBarrier();
    values[lane] += previous;
    workgroupBarrier();
  }
  if id.x < parameters.count {
    words[parameters.destination + id.x] = values[lane] - value;
  }
  if lane == 255u {
    words[parameters.sums + group.x] = values[255];
  }
}
@compute @workgroup_size(256)
fn add(@builtin(global_invocation_id) id: vec3u, @builtin(workgroup_id) group: vec3u) {
  if id.x < parameters.count {
    words[parameters.destination + id.x] += words[parameters.source + group.x];
  }
}
`;

/** Light-independent current fog cells extend the exact (tilesX x tilesY x 24) cluster occupancy bitfield. */
export const LOCAL_LIGHT_MEDIA_OCCUPANCY_WGSL = /* wgsl */ `
${LOCAL_LIGHT_TYPES_WGSL}
${FOG_MEDIA_OCCUPANCY_WGSL}
@group(0) @binding(0) var<uniform> parameters: LocalLightParameters;
@group(0) @binding(1) var<uniform> settings: array<vec4u, 2>;
@group(0) @binding(2) var<storage, read_write> scratch: array<atomic<u32>>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (
    !fog_is_froxel_enabled(fog_params) ||
    (fog_params.control_and_counts.x & FOG_FLAG_LOCAL_LIGHTS_BIT) == 0u ||
    id.x >= parameters.grid.z ||
    id.y >= parameters.grid.w ||
    id.z >= 24u
  ) {
    return;
  }
  let near_z = max(parameters.depth.x, 1e-4);
  let far_z = max(parameters.depth.y, near_z + 1e-3);
  let ratio = far_z / near_z;
  let slice_f = f32(id.z);
  let d0 = near_z * pow(ratio, slice_f / 23.0);
  let d1 = select(near_z * pow(ratio, (slice_f + 1.0) / 23.0), far_z, id.z == 23u);
  let froxel_near = fog_params.camera_world_and_near.w;
  let froxel_far = fog_params.grid_dims_and_far.w;
  if (d0 > froxel_far || (id.z > 0u && d1 < froxel_near)) {
    return;
  }
  let uv = clamp(
    (vec2f(id.xy) + 0.5) * 32.0 / max(vec2f(parameters.grid.xy), vec2f(1.0)),
    vec2f(0.0),
    vec2f(1.0)
  );
  let s0 = clamp(d0, froxel_near, froxel_far);
  let s1 = clamp(d1, froxel_near, froxel_far);
  let sm = 0.5 * (s0 + s1);
  let p0 = fog_world_pos_from_uv_depth(uv, s0, fog_params.inv_view_proj, fog_params.camera_world_and_near.xyz);
  let pm = fog_world_pos_from_uv_depth(uv, sm, fog_params.inv_view_proj, fog_params.camera_world_and_near.xyz);
  let p1 = fog_world_pos_from_uv_depth(uv, s1, fog_params.inv_view_proj, fog_params.camera_world_and_near.xyz);
  if (
    fog_point_has_media(p0, fog_params, &fog_volumes) ||
    fog_point_has_media(pm, fog_params, &fog_volumes) ||
    fog_point_has_media(p1, fog_params, &fog_volumes)
  ) {
    atomicOr(&scratch[settings[1].y + id.x + id.y * parameters.grid.z], 1u << id.z);
  }
}
`;
