import { GI_QUERY_ABI_WGSL } from "../render/gi/v3/GiQueryAbi.js";
import { GI_SCREEN_ABI, GI_SCREEN_GUIDE_WGSL } from "../render/gi/v3/GiScreenAbi.js";
import { GI_RADIANCE_TYPES_WGSL } from "../render/gi/v3/GiRadianceAbi.js";
import { atmosphereRuntimeWgsl } from "./atmosphere/runtime.js";
import { cloudBindingsWgsl, CLOUD_TRANSPORT_WGSL } from "./clouds.js";
import { giRadianceWgsl } from "./gi_radiance.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "./native_environment_sample.js";

/** Solstice 7f12a9e7 MIT probe_common/project/integrate and screen_trace.
 * Fixed 6x6 profile; strict identity/Unknown and supplement queues are local.
 * Copyright and permission in gi_voxel-LICENSE.txt. */
export function giScreenWgsl(physical = false, clouds = false): string {
  const radiance = giRadianceWgsl(physical, clouds);
  const environmentFunction = radiance.slice(
    radiance.indexOf("fn gi_environment("),
    radiance.indexOf("fn gi_ray("),
  );
  const physicalCode =
    (physical ? atmosphereRuntimeWgsl() : "") +
    (clouds ? cloudBindingsWgsl(2, 8) + CLOUD_TRANSPORT_WGSL : "");
  const bindings = physical
    ? radiance.slice(
        radiance.indexOf("@group(2) @binding(3) var<uniform> atmosphere"),
        radiance.indexOf("@group(3) @binding(0)"),
      )
    : "";
  return /* wgsl */ `
${GI_QUERY_ABI_WGSL}
${physicalCode}
${GI_SCREEN_GUIDE_WGSL}
${GI_RADIANCE_TYPES_WGSL}
const PI: f32 = 3.141592653589793;
const TAU: f32 = 6.283185307179586;

struct GiProbe {
  sh: array<vec4f, 9>,
  position: vec4f,
  normal: vec4f,
}

struct GiScreenFrame {
  size: vec4u, // width, height, tiles x/y
  work: vec4u, // batch begin, count, receiver mode, frame serial
  epochs: vec4u, // geometry, material, light, environment
  policy: vec4f, // near, radiance scale, history valid, seconds
  camera: vec4f,
  current_vp: mat4x4f,
  previous_vp: mat4x4f,
  inverse_vp: mat4x4f,
  previous_view: mat4x4f,
  flags: vec4u, // filter step, camera epoch, reserved
}

struct GiScreenRay {
  value: vec4f,
  direction: vec4f,
}

@group(0) @binding(0) var<uniform> frame: GiScreenFrame;
@group(0) @binding(1) var<storage, read> guides: array<GiScreenGuide>;
@group(0) @binding(2) var<storage, read> identities: array<GiScreenIdentity>;
@group(0) @binding(3) var<storage, read> previous_guides: array<GiScreenGuide>;
@group(0) @binding(4) var<storage, read> previous_identity: array<GiScreenIdentity>;
@group(0) @binding(5) var<storage, read_write> rays: array<GiQueryInput>;
@group(0) @binding(6) var<storage, read> hits: array<GiQueryState>;
@group(0) @binding(7) var<storage, read_write> traced: array<GiScreenRay>;
@group(0) @binding(8) var<storage, read> probes_in: array<GiProbe>;
@group(0) @binding(9) var<storage, read_write> probes_out: array<GiProbe>;
@group(0) @binding(10) var<storage, read> probe_ids: array<GiScreenIdentity>;
@group(0) @binding(11) var<storage, read_write> probe_ids_out: array<GiScreenIdentity>;
@group(0) @binding(12) var<storage, read_write> queue: array<atomic<u32>>;
@group(0) @binding(13) var previous_diffuse: texture_2d<f32>;
@group(0) @binding(14) var output_diffuse: texture_storage_2d<rgba16float, write>;
@group(0) @binding(15) var<storage, read> previous_outgoing: array<vec4f>;
@group(0) @binding(16) var depth_pyramid: texture_2d<f32>;
@group(0) @binding(17) var<storage, read> publication: array<u32>;
@group(0) @binding(18) var<storage, read> world_bounds: array<vec4f>;
@group(0) @binding(19) var<storage, read_write> screen_samples: array<vec4f>;
@group(0) @binding(20) var current_diffuse: texture_2d<f32>;
@group(0) @binding(21) var<storage, read_write> arguments: array<u32>;
@group(0) @binding(22) var<storage, read_write> receiver_tiles: array<vec4u>;
@group(0) @binding(23) var<storage, read_write> receiver_cursor: array<u32>;

const RECEIVER_HEADER = ${GI_SCREEN_ABI.receiverHeaderBytes / 4}u;

fn write_arguments(count: u32) {
  arguments[0] = count * 36u;
  arguments[1] = (count * 36u + 63u) / 64u;
  arguments[2] = 1u;
  arguments[3] = 1u;
  arguments[4] = (count + 63u) / 64u;
  arguments[5] = 1u;
  arguments[6] = 1u;
}

@compute @workgroup_size(1)
fn work_arguments() {
  let count = min(frame.work.y, gi_count() - min(gi_count(), frame.work.x));
  write_arguments(count);
}

var<workgroup> receiver_prefix: array<u32, 128>;

// One workgroup owns the scan. Ranks count bits in tile/lane order, starting
// at the pixel after the last submitted selection even when membership changes.
@compute @workgroup_size(128)
fn receiver_arguments(@builtin(local_invocation_index) lane: u32) {
  let tile_count = arrayLength(&receiver_tiles);
  let span = (tile_count + 127u) / 128u;
  let first = lane * span;
  let end = min(first + span, tile_count);
  var count = 0u;
  for (var i = first; i < end; i++) {
    let tile = receiver_tiles[i];
    receiver_tiles[i].z = count;
    count += countOneBits(tile.x) + countOneBits(tile.y);
  }
  receiver_prefix[lane] = count;
  workgroupBarrier();
  for (var offset = 1u; offset < 128u; offset *= 2u) {
    var add = 0u;
    if (lane >= offset) { add = receiver_prefix[lane - offset]; }
    workgroupBarrier();
    receiver_prefix[lane] += add;
    workgroupBarrier();
  }
  let base = receiver_prefix[lane] - count;
  for (var i = first; i < end; i++) {
    receiver_tiles[i].z += base;
  }
  let total = receiver_prefix[127];
  let cursor = receiver_cursor[0];
  let start_tile = cursor / 64u;
  if (start_tile >= first && start_tile < end) {
    let tile = receiver_tiles[start_tile];
    let bit = cursor % 64u;
    let mask = (1u << (bit % 32u)) - 1u;
    let before = select(countOneBits(tile.x & mask),
      countOneBits(tile.x) + countOneBits(tile.y & mask), bit >= 32u);
    atomicStore(&queue[6], tile.z + before);
  }
  if (lane == 0u) {
    let scheduled = min(total, frame.work.y);
    atomicStore(&queue[0], total);
    atomicStore(&queue[4], scheduled);
    atomicStore(&queue[5], total - scheduled);
    write_arguments(scheduled);
  }
}

@compute @workgroup_size(64)
fn select_receivers(@builtin(global_invocation_id) id: vec3u) {
  let scheduled = atomicLoad(&queue[4]);
  if (id.x >= scheduled) { return; }
  let rank = (atomicLoad(&queue[6]) + id.x) % atomicLoad(&queue[0]);
  var low = 0u;
  var high = arrayLength(&receiver_tiles);
  while (low + 1u < high) {
    let mid = (low + high) / 2u;
    if (receiver_tiles[mid].z <= rank) { low = mid; }
    else { high = mid; }
  }
  let tile = receiver_tiles[low];
  var local = rank - tile.z;
  let split = countOneBits(tile.x);
  let upper = local >= split;
  if (upper) { local -= split; }
  var bits = select(tile.x, tile.y, upper);
  for (var i = 0u; i < local; i++) { bits &= bits - 1u; }
  let bit = firstTrailingBit(bits) + select(0u, 32u, upper);
  let tiles_x = (frame.size.x + 7u) / 8u;
  let p = vec2u(low % tiles_x, low / tiles_x) * 8u + vec2u(bit % 8u, bit / 8u);
  atomicStore(&queue[RECEIVER_HEADER + id.x], p.y * frame.size.x + p.x);
  if (id.x + 1u == scheduled) {
    receiver_cursor[0] = (low * 64u + bit + 1u) % (arrayLength(&receiver_tiles) * 64u);
  }
}

@group(1) @binding(0) var<uniform> domain: vec4u;
@group(1) @binding(1) var<storage, read> world_b: array<GiRadianceRecord>;
@group(1) @binding(2) var<storage, read> world_geometry: array<u32>;
@group(1) @binding(3) var<storage, read> world_attributes: array<vec4u>;
@group(1) @binding(4) var<storage, read> world_fragments: array<vec4u>;
@group(1) @binding(5) var<storage, read> world_attachments: array<vec4u>;
@group(2) @binding(2) var environment_map: texture_2d<f32>;

${bindings}
${environmentFunction}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
fn pcg(v: u32) -> u32 {
  let state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn hash_to_unit(v: u32) -> f32 {
  return f32(pcg(v) >> 8u) / 16777216.0;
}

fn probe_pixel(tile: vec2u) -> vec2u {
  let seed = tile.x * 7919u + tile.y * 104729u + (frame.work.w % 16u) * 31337u;
  return min(tile * 16u + vec2u(pcg(seed) % 16u, pcg(seed + 1u) % 16u), frame.size.xy - vec2u(1u));
}

fn gi_basis(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  return mat3x3f(vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x), vec3f(b, s + n.y * n.y * a, -n.y), n);
}

fn probe_direction(tile: vec2u, ray: vec2u, normal: vec3f) -> vec3f {
  let seed = tile.x * 2957u + tile.y * 6113u + frame.work.w * 409u;
  let jitter =
    vec2f(
      hash_to_unit(seed + ray.x * 17u + ray.y * 257u),
      hash_to_unit(seed + ray.x * 131u + ray.y * 7u + 1u),
    );
  var uv = (vec2f(ray) + jitter) / 6.0;
  uv.y = fract(uv.y + hash_to_unit(seed + 3u));
  let z = 1.0 - uv.x;
  let r = sqrt(max(0.0, 1.0 - z * z));
  return gi_basis(normal) * vec3f(r * cos(TAU * uv.y), r * sin(TAU * uv.y), z);
}

fn sh_basis(d: vec3f) -> array<f32, 9> {
  return
    array<f32, 9>(
      0.282095,
      0.488603 * d.y,
      0.488603 * d.z,
      0.488603 * d.x,
      1.092548 * d.x * d.y,
      1.092548 * d.y * d.z,
      0.315392 * (3.0 * d.z * d.z - 1.0),
      1.092548 * d.x * d.z,
      0.546274 * (d.x * d.x - d.y * d.y),
    );
}

fn irradiance_with_basis(probe: GiProbe, basis: array<f32, 9>) -> vec3f {
  var value = probe.sh[0].xyz * basis[0];
  for (var i = 1u; i < 9u; i++) {
    value += probe.sh[i].xyz * basis[i] * select(0.25, 2.0 / 3.0, i < 4u);
  }
  return max(value, vec3f(0.0)); // E/pi: convolution constants already divided by pi.
}

fn irradiance(probe: GiProbe, n: vec3f) -> vec3f {
  return irradiance_with_basis(probe, sh_basis(n));
}

fn same_surface(a: GiScreenIdentity, b: GiScreenIdentity, exact: bool) -> bool {
  return
    all(a.instance == b.instance)
      && all(a.material == b.material)
      && all(a.product == b.product)
      && a.geometry.w == b.geometry.w
      && (!exact || all(a.geometry == b.geometry));
}

fn compatible(a: GiScreenGuide, b: GiScreenGuide, ai: GiScreenIdentity, bi: GiScreenIdentity) -> bool {
  if (a.position.w <= 0.0 || b.position.w <= 0.0 || !same_surface(ai, bi, false)) {
    return false;
  }
  let na = gi_screen_normal(a.normals.x);
  let nb = gi_screen_normal(b.normals.x);
  let delta = b.position.xyz - a.position.xyz;
  let threshold = max(max(a.motion.w, b.motion.w) * 0.01, 0.0001);
  return dot(na, nb) > 0.9 && max(abs(dot(delta, na)), abs(dot(delta, nb))) <= threshold;
}

fn gi_ray_pixel(work: u32) -> u32 {
  if (frame.work.z != 0u) {
    return atomicLoad(&queue[RECEIVER_HEADER + work]);
  }
  let tile = vec2u(work % frame.size.z, work / frame.size.z);
  let p = probe_pixel(tile);
  return p.y * frame.size.x + p.x;
}

fn gi_count() -> u32 {
  return select(frame.size.z * frame.size.w, atomicLoad(&queue[4]), frame.work.z != 0u);
}

struct GiScreenHit {
  valid: bool,
  distance: f32,
  uv: vec2f,
  weight: f32,
}

fn project_screen(p: vec3f) -> vec3f {
  let clip = frame.current_vp * vec4f(p, 1.0);
  return vec3f(clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5, clip.z / clip.w);
}

fn screen_trace(origin: vec3f, direction: vec3f) -> GiScreenHit {
  var result: GiScreenHit;
  let clip = frame.current_vp * vec4f(origin, 1.0);
  let dw = (frame.current_vp * vec4f(direction, 0.0)).w;
  var distance = 8.0;
  if (dw < 0.0) {
    distance = min(distance, (clip.w - frame.policy.x * 2.0) / -dw);
  }
  if (distance <= 0.0 || clip.w <= 0.0) {
    return result;
  }
  let start = project_screen(origin);
  let ray = project_screen(origin + direction * distance) - start;
  if (dot(ray.xy, ray.xy) < 1e-12) {
    return result;
  }
  let inverse = select(vec3f(3e38), 1.0 / ray, abs(ray) > vec3f(1e-12));
  let offset = select(vec2f(0.005), vec2f(-0.005), ray.xy < vec2f(0.0)) / vec2f(frame.size.xy);
  let floor_offset = select(vec2f(1.0), vec2f(0.0), ray.xy < vec2f(0.0));
  let edge = (floor(start.xy * vec2f(frame.size.xy)) + floor_offset) / vec2f(frame.size.xy) + offset;
  let first = (edge - start.xy) * inverse.xy;
  var t = min(first.x, first.y);
  var position = start + ray * t;
  var mip = 0;
  var steps = 0u;
  let top = i32(textureNumLevels(depth_pyramid)) - 1;
  while (mip >= 0 && steps < 32u) {
    if (t > 1.0 || any(position.xy < vec2f(0.0)) || any(position.xy >= vec2f(1.0))) {
      return result;
    }
    let resolution = vec2f(frame.size.xy) / exp2(f32(mip));
    let coord = position.xy * resolution;
    let surface = textureLoad(depth_pyramid, vec2i(coord), mip).r;
    let planes = vec3f((floor(coord) + floor_offset) / resolution + offset, surface);
    var crossing = (planes - start) * inverse;
    crossing.z = select(3e38, crossing.z, ray.z < 0.0);
    let minimum = min(crossing.x, min(crossing.y, crossing.z));
    let front = surface < position.z;
    if (front) {
      t = minimum;
      position = start + ray * t;
    }
    let skipped = front && minimum != crossing.z;
    mip = select(mip - 1, min(mip + 1, top), skipped);
    steps++;
  }
  if (mip >= 0 || t > 1.0 || any(position.xy < vec2f(0.0)) || any(position.xy >= vec2f(1.0))) {
    return result;
  }
  let pixel = vec2u(position.xy * vec2f(frame.size.xy));
  let guide = guides[pixel.y * frame.size.x + pixel.x];
  let depth = textureLoad(depth_pyramid, vec2i(pixel), 0).r;
  if (depth <= 0.0 || position.z <= 0.0 || guide.position.w <= 0.0) {
    return result;
  }
  if
    (frame.policy.x / position.z - frame.policy.x / depth > 0.15 + frame.policy.x / depth * 0.02 || dot(
      gi_screen_normal(guide.normals.x),
      direction,
    ) >= 0.0)
  {
    return result;
  }
  let border = min(min(position.x, 1.0 - position.x), min(position.y, 1.0 - position.y));
  let hit_clip = vec4f(position.xy * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), position.z, 1.0);
  let hit_world = frame.inverse_vp * hit_clip;
  let world_t = dot(hit_world.xyz / hit_world.w - origin, direction);
  return GiScreenHit(true, world_t, position.xy, smoothstep(0.0, 0.08, border));
}

// Same bilinear radiance sampling as donor, with each footprint tap qualified
// against its own depth, normals and complete identity before interpolation.
fn previous_sample_at(pixel: u32, hit_uv: vec2f) -> vec4f {
  let guide = guides[pixel];
  if (frame.policy.z == 0.0 || guide.normals.w == 0u) {
    return vec4f(0.0);
  }
  let uv = hit_uv - guide.motion.xy;
  if (any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0))) {
    return vec4f(0.0);
  }
  let position = uv * vec2f(frame.size.xy) - 0.5;
  let base = vec2i(floor(position));
  let fraction = fract(position);
  var sum = vec3f(0.0);
  var support = 0.0;
  for (var y = 0; y <= 1; y++) {
    for (var x = 0; x <= 1; x++) {
      let p = base + vec2i(x, y);
      if (any(p < vec2i(0)) || any(p >= vec2i(frame.size.xy))) {
        continue;
      }
      let at = u32(p.y) * frame.size.x + u32(p.x);
      let old = previous_guides[at];
      if
        (!same_surface(identities[pixel], previous_identity[at], true)
          || abs(old.position.w - guide.motion.z) > max(0.0001, guide.motion.z * 0.01)
          || dot(gi_screen_normal(old.normals.y), gi_screen_normal(guide.normals.y)) < 0.95
          || dot(gi_screen_normal(old.normals.x), gi_screen_normal(guide.normals.x)) < 0.95)
      {
        continue;
      }
      let sample = previous_outgoing[at];
      if (!gi_query_finite(sample.xyz) || sample.w <= 0.0) {
        continue;
      }
      let weight =
        select(1.0 - fraction.x, fraction.x, x == 1) * select(1.0 - fraction.y, fraction.y, y == 1);
      sum += sample.xyz * weight;
      support += weight;
    }
  }
  if (support <= 0.0) {
    return vec4f(0.0);
  }
  return vec4f(sum / support, min(support, 1.0));
}

fn previous_sample(pixel: u32) -> vec4f {
  return
    previous_sample_at(
      pixel,
      (vec2f(f32(pixel % frame.size.x), f32(pixel / frame.size.x)) + 0.5) / vec2f(frame.size.xy),
    );
}

@compute @workgroup_size(64)
fn generate(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.work.y * 36u) {
    return;
  }
  let work = frame.work.x + id.x / 36u;
  var ray = GiQueryInput(vec4f(0.0), vec4f(0.0, 0.0, 1.0, 0.0), vec4u(0u), vec4u(0u), vec4u(0u, 0u, 0u, 1u));
  var direction = vec3f(0.0, 0.0, 1.0);
  if (work < gi_count()) {
    let pixel = gi_ray_pixel(work);
    let guide = guides[pixel];
    let tile = vec2u(pixel % frame.size.x, pixel / frame.size.x) / 16u;
    let local = id.x % 36u;
    let n = gi_screen_normal(guide.normals.x);
    direction = probe_direction(tile, vec2u(local % 6u, local / 6u), n);
    if (guide.position.w > 0.0) {
      let p = gi_query_offset(guide.position.xyz, n, direction, vec3f(max(guide.motion.w * 0.00001, 1e-7)));
      let bounds_low = world_bounds[0];
      let bounds_high = world_bounds[1];
      var maximum = 1e15;
      if (bounds_low.w != 0.0) {
        maximum = length(bounds_high.xyz - bounds_low.xyz) + length(p - bounds_low.xyz) + 1.0;
      }
      ray = GiQueryInput(vec4f(p, 0.0), vec4f(direction, maximum), vec4u(0u), vec4u(0u), vec4u(0u));
    }
  }
  traced[id.x] = GiScreenRay(vec4f(0.0), vec4f(direction, 0.0));
  var sample = vec4f(0.0);
  if (ray.direction.w > 0.0) {
    let screen = screen_trace(ray.origin.xyz, direction);
    if (screen.valid) {
      let p = vec2u(screen.uv * vec2f(frame.size.xy));
      let history = previous_sample_at(p.y * frame.size.x + p.x, screen.uv);
      if (history.w > 0.0 && publication[0] == 0u) {
        sample = vec4f(history.xyz, screen.weight * history.w);
      }
      if (sample.w >= 1.0) {
        ray.direction.w = 0.0;
        ray.self_hit.w = 1u;
      }
    }
  }
  rays[id.x] = ray;
  screen_samples[id.x] = sample;
}

@compute @workgroup_size(64)
fn misses(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.work.y * 36u) {
    return;
  }
  let hit = hits[id.x];
  var value = vec4f(0.0);
  if (hit.ray.direction.w > 0.0 && hit.result.x == GI_MISS && publication[0] == 0u) {
    let light = gi_environment(hit.ray.origin.xyz, hit.ray.direction.xyz);
    if (gi_query_finite(light)) {
      value = vec4f(light, 1.0);
    }
  }
  if (screen_samples[id.x].w >= 1.0) {
    value = vec4f(screen_samples[id.x].xyz, 1.0);
  }
  traced[id.x].value = value;
}

@compute @workgroup_size(64)
fn world_hits(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.work.y * 36u || publication[0] != 0u) {
    return;
  }
  let hit = hits[id.x];
  if (hit.cursor.y != domain.x) {
    return;
  }
  var slot = GI_INVALID;
  if (domain.y == 0u && hit.result.x == GI_VOXEL_HIT) {
    slot = hit.cursor.z;
  }
  if
    (domain.y == 1u
      && hit.result.x == GI_EXACT_HIT
      && hit.result.z >= domain.z
      && hit.result.z - domain.z < domain.w)
  {
    slot = hit.result.z - domain.z;
  }
  if (slot == GI_INVALID || slot >= arrayLength(&world_b) || world_geometry[4] != frame.epochs.x) {
    return;
  }
  let record = world_b[slot];
  if (record.initialized == 0u || record.epoch != frame.epochs.z) {
    return;
  }
  let value = gi_radiance_unpack(record, frame.policy.y);
  if (gi_query_finite(value)) {
    traced[id.x].value = vec4f(value, 1.0);
  }
}

@compute @workgroup_size(64)
fn screen_history(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.work.y * 36u) {
    return;
  }
  let previous = screen_samples[id.x];
  let world = traced[id.x].value;
  // A fully qualified screen hit terminates its ray. Partial edge support requires
  // a complete world direction; a failed previous image never supplies black.
  if (previous.w > 0.0 && world.w > 0.0) {
    traced[id.x].value = vec4f(mix(world.xyz, previous.xyz, previous.w), 1.0);
  }
}

@compute @workgroup_size(64)
fn project(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.work.y) {
    return;
  }
  let work = frame.work.x + id.x;
  if (work >= gi_count()) {
    return;
  }
  let pixel = gi_ray_pixel(work);
  let guide = guides[pixel];
  var probe: GiProbe;
  var mean = vec3f(0.0);
  var valid = guide.position.w > 0.0;
  for (var ray = 0u; ray < 36u; ray++) {
    let sample = traced[id.x * 36u + ray].value;
    valid = valid && sample.w > 0.0 && gi_query_finite(sample.xyz);
    mean += sample.xyz / 36.0;
  }
  if (!valid && guide.position.w > 0.0) {
    atomicAdd(&queue[3], 1u);
  }
  if (valid) {
    let n = gi_screen_normal(guide.normals.x);
    probe.position = vec4f(guide.position.xyz, 1.0);
    probe.normal = vec4f(n, guide.position.w);
    for (var ray = 0u; ray < 36u; ray++) {
      let sample = traced[id.x * 36u + ray];
      let d = sample.direction.xyz;
      let up = sh_basis(d);
      let down = sh_basis(d - 2.0 * dot(d, n) * n);
      for (var i = 0u; i < 9u; i++) {
        probe.sh[i] += vec4f((sample.value.xyz * up[i] + mean * down[i]) * (TAU / 36.0), 0.0);
      }
    }
  }
  if (frame.work.z == 0u) {
    probes_out[work] = probe;
    probe_ids_out[work] = identities[pixel];
  } else {
    let value = irradiance(probe, gi_screen_normal(guide.normals.y));
    if (!gi_query_finite(value) || any(value > vec3f(65504.0))) {
      atomicOr(&queue[2], 1u);
      valid = false;
    }
    textureStore(
      output_diffuse,
      vec2i(i32(pixel % frame.size.x), i32(pixel / frame.size.x)),
      select(vec4f(0.0), vec4f(value, 1.0), valid),
    );
  }
}

fn probe_guide(p: GiProbe, pixel: GiScreenGuide) -> GiScreenGuide {
  return
    GiScreenGuide(
      vec4f(p.position.xyz, p.normal.w),
      vec4u(gi_screen_pack_normal(p.normal.xyz), 0u, 0u, 0u),
      vec4f(0.0, 0.0, 0.0, pixel.motion.w),
    );
}

@compute @workgroup_size(8, 8)
fn spatial_filter(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= frame.size.zw)) {
    return;
  }
  let slot = id.y * frame.size.z + id.x;
  var probe = probes_in[slot];
  let origin = probe;
  let pixel = probe_pixel(id.xy);
  let receiver = guides[pixel.y * frame.size.x + pixel.x];
  var total = 1.0;
  if (probe.position.w > 0.0) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        if (dx == 0 && dy == 0) {
          continue;
        }
        let c = vec2i(id.xy) + vec2i(dx, dy) * i32(frame.flags.x);
        if (any(c < vec2i(0)) || any(c >= vec2i(frame.size.zw))) {
          continue;
        }
        let other_slot = u32(c.y) * frame.size.z + u32(c.x);
        let other = probes_in[other_slot];
        if
          (other.position.w <= 0.0 || !compatible(
            probe_guide(origin, receiver),
            probe_guide(other, receiver),
            probe_ids[slot],
            probe_ids[other_slot],
          ))
        {
          continue;
        }
        let normal_weight = pow(max(dot(other.normal.xyz, origin.normal.xyz), 0.0), 8.0);
        let delta = other.position.xyz - origin.position.xyz;
        let plane = max(abs(dot(delta, origin.normal.xyz)), abs(dot(delta, other.normal.xyz)));
        let weight =
          normal_weight * exp(
            -plane * (4.0 / max(length(origin.position.xyz - frame.camera.xyz), 1.0)) * 8.0,
          );
        if (weight > 1e-3) {
          for (var i = 0u; i < 9u; i++) {
            probe.sh[i] += other.sh[i] * weight;
          }
          total += weight;
        }
      }
    }
    for (var i = 0u; i < 9u; i++) {
      probe.sh[i] /= total;
    }
  }
  probes_out[slot] = probe;
}

fn surface_weight(probe: GiProbe, guide: GiScreenGuide) -> f32 {
  let delta = probe.position.xyz - guide.position.xyz;
  let normal = gi_screen_normal(guide.normals.x);
  let a = dot(delta, normal);
  let b = dot(delta, probe.normal.xyz);
  let inv = 1.0 / max(guide.position.w, 0.1);
  let facing = max(dot(probe.normal.xyz, normal) * 0.5 + 0.5, 0.0);
  return exp(-(a * a + b * b) * inv * inv * 7000.0) * facing * facing;
}

fn reconstruct_pixel(id: vec2u) -> bool {
  let pixel = id.y * frame.size.x + id.x;
  let guide = guides[pixel];
  var value = vec4f(0.0);
  if (guide.position.w > 0.0) {
    let basis = sh_basis(gi_screen_normal(guide.normals.y));
    let position = (vec2f(id.xy) + 0.5) / 16.0 - 0.5;
    let base = vec2i(floor(position));
    let fraction = fract(position);
    var total = 0.0;
    var light = vec3f(0.0);
    for (var ring = 0u; ring < 2u; ring++) {
      if (ring == 1u && total >= 0.05) {
        break;
      }
      let low = select(0, -1, ring == 1u);
      let high = select(1, 2, ring == 1u);
      let wanted = 1.0 - min(total / 0.05, 1.0);
      for (var dy = low; dy <= high; dy++) {
        for (var dx = low; dx <= high; dx++) {
          if (ring == 1u && dx >= 0 && dx <= 1 && dy >= 0 && dy <= 1) {
            continue;
          }
          let c = base + vec2i(dx, dy);
          if (any(c < vec2i(0)) || any(c >= vec2i(frame.size.zw))) {
            continue;
          }
          let slot = u32(c.y) * frame.size.z + u32(c.x);
          let probe = probes_in[slot];
          if
            (probe.position.w <= 0.0 || !compatible(
              guide,
              probe_guide(probe, guide),
              identities[pixel],
              probe_ids[slot],
            ))
          {
            continue;
          }
          var spatial =
            select(1.0 - fraction.x, fraction.x, dx == 1) * select(1.0 - fraction.y, fraction.y, dy == 1);
          if (ring == 1u) {
            spatial = wanted * max(1.0 - length(vec2f(f32(dx), f32(dy)) - fraction) / 2.9, 0.02) * 0.5;
          }
          let weight = max(spatial, 0.001) * surface_weight(probe, guide);
          light += irradiance_with_basis(probe, basis) * weight;
          total += weight;
        }
      }
    }
    if (total >= 0.05) {
      let resolved = light / total;
      if (gi_query_finite(resolved) && all(resolved <= vec3f(65504.0))) {
        value = vec4f(resolved, 1.0);
      } else {
        atomicOr(&queue[2], 1u);
      }
    } else {
      value.w = -1.0; // Deferred unless the scheduled receiver overwrites it.
    }
  }
  textureStore(output_diffuse, vec2i(id.xy), value);
  return value.w < 0.0;
}

var<workgroup> receiver_mask: array<atomic<u32>, 2>;

@compute @workgroup_size(8, 8)
fn reconstruct(@builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  if (lane < 2u) { atomicStore(&receiver_mask[lane], 0u); }
  workgroupBarrier();
  if (all(id.xy < frame.size.xy)) {
    if (reconstruct_pixel(id.xy)) {
      atomicOr(&receiver_mask[lane / 32u], 1u << (lane % 32u));
    }
  }
  workgroupBarrier();
  if (lane == 0u) {
    let tile = group.y * ((frame.size.x + 7u) / 8u) + group.x;
    receiver_tiles[tile] = vec4u(atomicLoad(&receiver_mask[0]), atomicLoad(&receiver_mask[1]), 0u, 0u);
  }
}

fn depth_gradient(p: vec2i, distance: f32) -> vec2f {
  var gradient = vec2f(0.0);
  let last = vec2i(frame.size.xy) - vec2i(1);
  for (var axis = 0u; axis < 2u; axis++) {
    var along = vec2i(0);
    along[axis] = 1;
    let before = p - along;
    let after = p + along;
    var back = 1e9;
    var ahead = 1e9;
    if (before[axis] >= 0) {
      let g = guides[u32(before.y) * frame.size.x + u32(before.x)];
      if (g.position.w > 0.0) {
        back = distance - g.position.w;
      }
    }
    if (after[axis] <= last[axis]) {
      let g = guides[u32(after.y) * frame.size.x + u32(after.x)];
      if (g.position.w > 0.0) {
        ahead = g.position.w - distance;
      }
    }
    let change = select(ahead, back, abs(back) < abs(ahead));
    gradient[axis] = select(0.0, change, abs(change) < distance * 0.1);
  }
  return gradient;
}

@compute @workgroup_size(8, 8)
fn temporal(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= frame.size.xy)) {
    return;
  }
  let index = id.y * frame.size.x + id.x;
  let guide = guides[index];
  let center = vec2f(id.xy) + 0.5;
  var value = textureLoad(current_diffuse, vec2i(id.xy), 0);
  let deferred = value.w < 0.0;
  if (guide.position.w <= 0.0 || !gi_query_finite(value.xyz)) {
    value = vec4f(0.0);
  }
  let uv = center / vec2f(frame.size.xy) - guide.motion.xy;
  if
    ((value.w > 0.0 || (deferred && publication[0] == 0u))
      && guide.normals.w != 0u
      && frame.policy.z != 0.0
      && all(uv > vec2f(0.0))
      && all(uv < vec2f(1.0)))
  {
    let position = uv * vec2f(frame.size.xy) - 0.5;
    let base = vec2i(floor(position));
    let fraction = fract(position);
    let gradient = depth_gradient(vec2i(id.xy), guide.position.w);
    var history = vec4f(0.0);
    var total = 0.0;
    for (var y = 0; y <= 1; y++) {
      for (var x = 0; x <= 1; x++) {
        let p = base + vec2i(x, y);
        if (any(p < vec2i(0)) || any(p >= vec2i(frame.size.xy))) {
          continue;
        }
        let at = u32(p.y) * frame.size.x + u32(p.x);
        let old = previous_guides[at];
        let expected = guide.motion.z + dot(gradient, vec2f(p) + 0.5 - uv * vec2f(frame.size.xy));
        if
          (!same_surface(identities[index], previous_identity[at], true)
            || abs(old.position.w - expected) > guide.motion.z * 0.01
            || dot(gi_screen_normal(old.normals.y), gi_screen_normal(guide.normals.y)) < 0.95
            || dot(gi_screen_normal(old.normals.x), gi_screen_normal(guide.normals.x)) < 0.95)
        {
          continue;
        }
        let sample = textureLoad(previous_diffuse, p, 0);
        if (sample.w <= 0.0 || !gi_query_finite(sample.xyz)) {
          continue;
        }
        let w =
          max(
            select(1.0 - fraction.x, fraction.x, x == 1) * select(1.0 - fraction.y, fraction.y, y == 1),
            0.001,
          );
        history += sample * w;
        total += w;
      }
    }
    if (total > 0.0) {
      history /= total;
      if (deferred) {
        textureStore(output_diffuse, vec2i(id.xy), vec4f(history.xyz, 1.0));
        return;
      }
      let moved = length(guide.motion.xy * vec2f(frame.size.xy));
      let settled = min(1.0 - pow(1.0 - 0.08, frame.policy.w * 60.0), 0.08);
      let alpha = max(settled, min(settled + moved * 0.03, 0.5));
      var low = value.xyz;
      var high = value.xyz;
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let p = clamp(vec2i(id.xy) + vec2i(x, y), vec2i(0), vec2i(frame.size.xy) - vec2i(1));
          let at = u32(p.y) * frame.size.x + u32(p.x);
          let sample = textureLoad(current_diffuse, p, 0);
          if (sample.w > 0.0 && compatible(guide, guides[at], identities[index], identities[at])) {
            low = min(low, sample.xyz);
            high = max(high, sample.xyz);
          }
        }
      }
      value = vec4f(mix(clamp(history.xyz, low, high), value.xyz, alpha), value.w);
    }
  }
  textureStore(output_diffuse, vec2i(id.xy), select(value, vec4f(0.0), deferred));
}
`;
}

export const GI_SCREEN_DEPTH_WGSL = /* wgsl */ `
@group(0) @binding(0) var source: texture_depth_2d;
@group(0) @binding(1) var output_depth: texture_storage_2d<r32float, write>;
@group(0) @binding(2) var input_depth: texture_2d<f32>;

@compute @workgroup_size(8, 8)
fn initial(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(output_depth))) {
    return;
  }
  var value = 0.0;
  if (all(id.xy < textureDimensions(source))) {
    value = textureLoad(source, vec2i(id.xy), 0);
  }
  textureStore(output_depth, vec2i(id.xy), vec4f(value));
}

@compute @workgroup_size(8, 8)
fn reduce(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(output_depth))) {
    return;
  }
  let dimensions = vec2i(textureDimensions(input_depth));
  var value = 0.0;
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      value =
        max(value, textureLoad(input_depth, min(vec2i(id.xy) * 2 + vec2i(x, y), dimensions - vec2i(1)), 0).r);
    }
  }
  textureStore(output_depth, vec2i(id.xy), vec4f(value));
}
`;
