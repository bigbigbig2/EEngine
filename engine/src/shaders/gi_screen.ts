import { GI_WORLD_MARK_VISIBLE_WGSL, GI_WORLD_TRACE_WGSL, giWorldBindingsWgsl } from "./gi_trace.js";
import { giWorldEnvironmentWgsl, GI_WORLD_LIGHTING_BINDINGS } from "./gi_world_lighting.js";

/**
 * Screen probes of scheme S (design §7.5), six fixed passes per frame:
 *   trace        one lane per ray: 1/4 of the 16 px probes (2x2 interleave),
 *                6x6 hemisphere rays; short hierarchical trace on the nearest
 *                depth pyramid, then gi_world_trace from the screen end point
 *   project      one lane per traced probe: SH9 of the 36 rays (lower hemisphere
 *                mirrored with the ray mean), written into the persistent grid
 *   filter_near  3x3 normal/plane filter, step 1 (all probes)
 *   filter_far   3x3 normal/plane filter, step 2 (all probes)
 *   reconstruct  D pixel: interpolate probes with surface weights; weight < 0.05
 *                falls back to gi_world_sample_irradiance in the same frame
 *   temporal     camera reprojection, depth-validated bilinear history and a
 *                3x3 neighbourhood clamp
 * D (rgba16float) is linear Rec709 diffuse irradiance / pi in rgb and the linear
 * view depth of its source pixel in a; a = 0 marks an unsupported texel.
 * Geometry comes from depth only (reconstructed geometric normals, no normal map).
 *
 * Solstice 7f12a9e7 MIT probe_common/project/integrate and screen_trace math,
 * retained from the M5 port (copyright in gi_voxel-LICENSE.txt).
 */
export const GI_SCREEN_STAGES = Object.freeze([
  "trace",
  "project",
  "filter_near",
  "filter_far",
  "reconstruct",
  "temporal"
] as const);
export type GiScreenStage = (typeof GI_SCREEN_STAGES)[number];

/** Byte sizes shared with GiScreen. */
export const GI_SCREEN_ABI = Object.freeze({
  frameBytes: 320,
  probeBytes: 176,
  rayBytes: 16,
  probeSpacing: 16,
  raysPerProbe: 36
});

/** Binding numbers of the screen group (group 0). World store is group 1 and the
 * captured lighting (environment) is group 2, both from GiWorldLighting layouts. */
export const GI_SCREEN_BINDINGS = Object.freeze({
  frame: 0,
  depth: 1,
  nearest: 2,
  rays: 3,
  probes: 4,
  reconstructed: 5,
  history: 6,
  output: 7
});

const S = GI_SCREEN_BINDINGS;
const W = GI_WORLD_LIGHTING_BINDINGS;

export function giScreenWgsl(physical: boolean, clouds: boolean): string {
  const environment = giWorldEnvironmentWgsl(physical, clouds);
  return /* wgsl */ `
const PI: f32 = 3.141592653589793;
const TAU: f32 = 6.283185307179586;
const GI_PROBE_SPACING: u32 = ${GI_SCREEN_ABI.probeSpacing}u;
const GI_RAYS: u32 = ${GI_SCREEN_ABI.raysPerProbe}u;

fn saturate(v: f32) -> f32 {
  return clamp(v, 0.0, 1.0);
}

${GI_WORLD_TRACE_WGSL}
${giWorldBindingsWgsl({ ...W.world, group: 1, writableVoxels: true })}
${GI_WORLD_MARK_VISIBLE_WGSL}
${environment}

struct GiScreenFrame {
  size: vec4u,             // internal width, height, probe columns, probe rows
  output: vec4u,           // D width, D height, D shift (0 full, 1 half), interleave phase
  work: vec4u,             // active columns, active rows, frame serial, history valid
  camera: vec4f,           // world position, screen trace distance (m)
  forward: vec4f,          // world forward (unit), world trace distance (m)
  previous_camera: vec4f,  // world position, temporal alpha
  previous_forward: vec4f, // world forward, base voxel size (m)
  current_vp: mat4x4f,
  inverse_vp: mat4x4f,
  previous_vp: mat4x4f,
  reserved: vec4f,
}

struct GiProbe {
  sh: array<vec4f, 9>,
  position: vec4f,  // world position, linear depth (0 = no probe)
  normal: vec4f,    // world normal, frame serial of the trace
}

// Frame state
@group(0) @binding(${S.frame})
var<uniform> frame: GiScreenFrame;

// Surface input (final opaque reverse-Z depth and its owned nearest mips 1..6)
@group(0) @binding(${S.depth})
var depth_texture: texture_depth_2d;

@group(0) @binding(${S.nearest})
var nearest_depth: texture_2d<f32>;

// Probe work
@group(0) @binding(${S.rays})
var<storage, read_write> rays: array<vec4f>;

// Raw grid (region 0), near-filtered (1) and far-filtered (2) copies.
@group(0) @binding(${S.probes})
var<storage, read_write> probes: array<GiProbe>;

// Output
@group(0) @binding(${S.reconstructed})
var reconstructed: texture_2d<f32>;

@group(0) @binding(${S.history})
var history: texture_2d<f32>;

@group(0) @binding(${S.output})
var output_texture: texture_storage_2d<rgba16float, write>;

const GI_PROBES_RAW: u32 = 0u;
const GI_PROBES_NEAR: u32 = 1u;
const GI_PROBES_FAR: u32 = 2u;

fn gi_probe_index(region: u32, slot: u32) -> u32 {
  return region * frame.size.z * frame.size.w + slot;
}

fn gi_finite(value: vec3f) -> bool {
  return all(value == value) && all(abs(value) <= vec3f(65504.0));
}

fn pcg(v: u32) -> u32 {
  let state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn hash_to_unit(v: u32) -> f32 {
  return f32(pcg(v) >> 8u) / 16777216.0;
}

fn gi_depth(pixel: vec2i) -> f32 {
  let clamped = clamp(pixel, vec2i(0), vec2i(frame.size.xy) - vec2i(1));
  return textureLoad(depth_texture, clamped, 0);
}

// Logical mip 0 is the final depth; mips 1..6 are the shared nearest pyramid.
fn gi_nearest(coord: vec2i, mip: i32) -> f32 {
  if (mip == 0) {
    return gi_depth(coord);
  }
  let size = vec2i(textureDimensions(nearest_depth, mip - 1));
  return textureLoad(nearest_depth, clamp(coord, vec2i(0), size - vec2i(1)), mip - 1).r;
}

fn gi_unproject(uv: vec2f, z: f32) -> vec3f {
  let clip = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, z, 1.0);
  let world = frame.inverse_vp * clip;
  return world.xyz / world.w;
}

fn gi_pixel_position(pixel: vec2i, z: f32) -> vec3f {
  return gi_unproject((vec2f(pixel) + 0.5) / vec2f(frame.size.xy), z);
}

fn gi_linear_depth(position: vec3f) -> f32 {
  return dot(position - frame.camera.xyz, frame.forward.xyz);
}

struct GiSurface {
  valid: bool,
  position: vec3f,
  normal: vec3f,
  depth: f32,
}

// Geometric normal from depth: per axis the neighbour with the smaller linear
// depth step (no normal-map detail; performance profile, design §7.5).
fn gi_surface(pixel: vec2i) -> GiSurface {
  var surface: GiSurface;
  let z = gi_depth(pixel);
  if (z <= 0.0) {
    return surface;
  }
  let center = gi_pixel_position(pixel, z);
  let depth = gi_linear_depth(center);
  var axes: array<vec3f, 2>;
  for (var axis = 0u; axis < 2u; axis++) {
    var along = vec2i(0);
    along[axis] = 1;
    let za = gi_depth(pixel + along);
    let zb = gi_depth(pixel - along);
    let a = gi_pixel_position(pixel + along, za);
    let b = gi_pixel_position(pixel - along, zb);
    let step_a = select(3.0e38, abs(gi_linear_depth(a) - depth), za > 0.0);
    let step_b = select(3.0e38, abs(gi_linear_depth(b) - depth), zb > 0.0);
    axes[axis] = select(center - b, a - center, step_a <= step_b);
    if (min(step_a, step_b) >= 3.0e38) {
      axes[axis] = vec3f(0.0);
    }
  }
  var normal = cross(axes[1], axes[0]);
  let toward = frame.camera.xyz - center;
  if (dot(normal, normal) < 1e-20) {
    normal = toward;
  }
  normal = normalize(normal);
  if (dot(normal, toward) < 0.0) {
    normal = -normal;
  }
  surface.valid = depth > 0.0;
  surface.position = center;
  surface.normal = normal;
  surface.depth = depth;
  return surface;
}

// Interleaved quarter: probe (2i + px, 2j + py) for phase (px, py).
fn gi_active_tile(slot: u32) -> vec2u {
  let phase = vec2u(frame.output.w & 1u, frame.output.w >> 1u);
  return vec2u(slot % frame.work.x, slot / frame.work.x) * 2u + phase;
}

fn gi_probe_pixel(tile: vec2u, attempt: u32) -> vec2i {
  let seed = tile.x * 7919u + tile.y * 104729u + (frame.work.z % 16u) * 31337u + attempt * 977u;
  let local = vec2u(pcg(seed) % GI_PROBE_SPACING, pcg(seed + 1u) % GI_PROBE_SPACING);
  return vec2i(min(tile * GI_PROBE_SPACING + local, frame.size.xy - vec2u(1u)));
}

fn gi_probe_surface(tile: vec2u) -> GiSurface {
  var surface: GiSurface;
  for (var attempt = 0u; attempt < 4u; attempt++) {
    surface = gi_surface(gi_probe_pixel(tile, attempt));
    if (surface.valid) {
      break;
    }
  }
  return surface;
}

fn gi_basis(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  return mat3x3f(vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x), vec3f(b, s + n.y * n.y * a, -n.y), n);
}

// Stratified 6x6 uniform hemisphere (z = cos theta uniform), rotated per frame.
fn gi_probe_direction(tile: vec2u, ray: u32, normal: vec3f) -> vec3f {
  let cell = vec2u(ray % 6u, ray / 6u);
  let seed = tile.x * 2957u + tile.y * 6113u + frame.work.z * 409u;
  let jitter = vec2f(
    hash_to_unit(seed + cell.x * 17u + cell.y * 257u),
    hash_to_unit(seed + cell.x * 131u + cell.y * 7u + 1u)
  );
  var uv = (vec2f(cell) + jitter) / 6.0;
  uv.y = fract(uv.y + hash_to_unit(seed + 3u));
  let z = 1.0 - uv.x;
  let r = sqrt(max(0.0, 1.0 - z * z));
  return gi_basis(normal) * vec3f(r * cos(TAU * uv.y), r * sin(TAU * uv.y), z);
}

fn gi_project_screen(p: vec3f) -> vec3f {
  let clip = frame.current_vp * vec4f(p, 1.0);
  return vec3f(clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5, clip.z / clip.w);
}

struct GiScreenHit {
  hit: bool,
  // Hit distance, or the free distance a world continuation may skip.
  t: f32,
  pixel: vec2i,
}

// Hierarchical reverse-Z trace on the nearest pyramid (Solstice screen_trace).
fn gi_screen_trace(origin: vec3f, direction: vec3f) -> GiScreenHit {
  var result = GiScreenHit(false, 0.0, vec2i(0));
  let clip = frame.current_vp * vec4f(origin, 1.0);
  let dw = (frame.current_vp * vec4f(direction, 0.0)).w;
  var distance = frame.camera.w;
  if (dw < 0.0) {
    distance = min(distance, (clip.w - 0.02) / -dw);
  }
  if (distance <= 0.0 || clip.w <= 0.0) {
    return result;
  }
  let size = vec2f(frame.size.xy);
  let start = gi_project_screen(origin);
  let ray = gi_project_screen(origin + direction * distance) - start;
  if (dot(ray.xy, ray.xy) < 1e-12) {
    return result;
  }
  let inverse = select(vec3f(3e38), 1.0 / ray, abs(ray) > vec3f(1e-12));
  let offset = select(vec2f(0.005), vec2f(-0.005), ray.xy < vec2f(0.0)) / size;
  let floor_offset = select(vec2f(1.0), vec2f(0.0), ray.xy < vec2f(0.0));
  let edge = (floor(start.xy * size) + floor_offset) / size + offset;
  let first = (edge - start.xy) * inverse.xy;
  var t = min(first.x, first.y);
  var position = start + ray * t;
  var mip = 0;
  var steps = 0u;
  let top = i32(textureNumLevels(nearest_depth));
  var left = false;
  while (mip >= 0 && steps < 32u) {
    if (t > 1.0 || any(position.xy < vec2f(0.0)) || any(position.xy >= vec2f(1.0))) {
      left = true;
      break;
    }
    let resolution = size / exp2(f32(mip));
    let coord = position.xy * resolution;
    let surface = gi_nearest(vec2i(coord), mip);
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
  if (left || mip >= 0) {
    // Free in screen space up to here: the world trace continues from this point.
    let clamped = clamp(min(t, 1.0), 0.0, 1.0);
    let free = start + ray * clamped;
    if (free.z > 0.0) {
      let world = gi_unproject(clamp(free.xy, vec2f(0.0), vec2f(1.0)), free.z);
      result.t = clamp(dot(world - origin, direction), 0.0, distance);
    }
    return result;
  }
  let pixel = vec2i(position.xy * size);
  let depth = gi_depth(pixel);
  if (depth <= 0.0 || position.z <= 0.0) {
    return result;
  }
  let surface_world = gi_pixel_position(pixel, depth);
  let surface_depth = gi_linear_depth(surface_world);
  let ray_depth = gi_linear_depth(gi_unproject(position.xy, position.z));
  // Thickness: a ray more than 15 cm (+2%) behind the front surface passed behind it.
  if (ray_depth - surface_depth > 0.15 + surface_depth * 0.02) {
    return result;
  }
  let surface = gi_surface(pixel);
  if (!surface.valid || dot(surface.normal, direction) >= 0.0) {
    return result;
  }
  result.hit = true;
  result.t = max(dot(surface_world - origin, direction), 0.0);
  result.pixel = pixel;
  return result;
}

// Radiance leaving a screen-hit surface toward the probe: the voxel exitance near
// the hit (short world trace that starts just before it), else albedo 0.5 x D.
fn gi_screen_hit_radiance(position: vec3f, direction: vec3f, normal: vec3f, seed: u32) -> vec3f {
  let h = frame.previous_forward.w;
  let start = position - direction * (1.5 * h);
  let hit = gi_world_trace(start, direction, 3.0 * h, seed);
  if (hit.status == GI_TRACE_HIT) {
    return gi_world_voxel_outgoing(hit.voxel, direction);
  }
  let sampled = gi_world_sample_irradiance(position + normal * (0.5 * h), normal);
  if (sampled.a > 0.0) {
    return sampled.rgb * 0.5;
  }
  return vec3f(0.0);
}

@compute @workgroup_size(64)
fn trace(@builtin(global_invocation_id) id: vec3u) {
  let active_probes = frame.work.x * frame.work.y;
  if (id.x >= active_probes * GI_RAYS) {
    return;
  }
  let slot = id.x / GI_RAYS;
  let ray = id.x % GI_RAYS;
  let tile = gi_active_tile(slot);
  if (any(tile >= frame.size.zw)) {
    rays[id.x] = vec4f(0.0);
    return;
  }
  let surface = gi_probe_surface(tile);
  if (!surface.valid) {
    rays[id.x] = vec4f(0.0);
    return;
  }
  let direction = gi_probe_direction(tile, ray, surface.normal);
  let seed = pcg(id.x * 9781u + frame.work.z * 6271u);
  let origin = surface.position + surface.normal * (0.01 + surface.depth * 0.002);
  let screen = gi_screen_trace(origin, direction);
  var radiance = vec3f(0.0);
  if (screen.hit) {
    let hit = origin + direction * screen.t;
    let hit_surface = gi_surface(screen.pixel);
    radiance = gi_screen_hit_radiance(hit, direction, hit_surface.normal, seed);
  } else {
    // Continue in the world from the screen end point; near the receiver the
    // origin keeps the 1.5 voxel normal offset of the conservative store.
    let h = frame.previous_forward.w;
    let lift = 1.5 * h * (1.0 - saturate(screen.t / (3.0 * h)));
    let start = origin + direction * screen.t + surface.normal * lift;
    let world = gi_world_trace(start, direction, frame.forward.w, seed);
    if (world.status == GI_TRACE_HIT) {
      radiance = gi_world_voxel_outgoing(world.voxel, direction);
      if (ray < 4u) {
        gi_world_mark_visible(world.voxel);
      }
    } else {
      // Miss leaves the captured world; Unknown falls back to the same environment.
      radiance = gi_environment(start + direction * world.t, direction);
    }
  }
  rays[id.x] = select(vec4f(0.0, 0.0, 0.0, 1.0), vec4f(radiance, 1.0), gi_finite(radiance));
}

fn sh_basis(d: vec3f) -> array<f32, 9> {
  return array<f32, 9>(
    0.282095,
    0.488603 * d.y,
    0.488603 * d.z,
    0.488603 * d.x,
    1.092548 * d.x * d.y,
    1.092548 * d.y * d.z,
    0.315392 * (3.0 * d.z * d.z - 1.0),
    1.092548 * d.x * d.z,
    0.546274 * (d.x * d.x - d.y * d.y)
  );
}

// E/pi: the cosine convolution constants already include 1/pi.
fn sh_irradiance(probe: GiProbe, n: vec3f) -> vec3f {
  let basis = sh_basis(n);
  var value = probe.sh[0].xyz * basis[0];
  for (var i = 1u; i < 9u; i++) {
    value += probe.sh[i].xyz * basis[i] * select(0.25, 2.0 / 3.0, i < 4u);
  }
  return max(value, vec3f(0.0));
}

@compute @workgroup_size(64)
fn project(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= frame.work.x * frame.work.y) {
    return;
  }
  let tile = gi_active_tile(id.x);
  if (any(tile >= frame.size.zw)) {
    return;
  }
  var probe: GiProbe;
  let surface = gi_probe_surface(tile);
  var valid = surface.valid;
  var mean = vec3f(0.0);
  for (var ray = 0u; ray < GI_RAYS; ray++) {
    let sample = rays[id.x * GI_RAYS + ray];
    valid = valid && sample.w > 0.0;
    mean += sample.xyz / f32(GI_RAYS);
  }
  if (valid) {
    let n = surface.normal;
    probe.position = vec4f(surface.position, surface.depth);
    probe.normal = vec4f(n, f32(frame.work.z & 0xffffffu));
    for (var ray = 0u; ray < GI_RAYS; ray++) {
      let value = rays[id.x * GI_RAYS + ray].xyz;
      let d = gi_probe_direction(tile, ray, n);
      let up = sh_basis(d);
      let down = sh_basis(d - 2.0 * dot(d, n) * n);
      for (var i = 0u; i < 9u; i++) {
        probe.sh[i] += vec4f((value * up[i] + mean * down[i]) * (TAU / f32(GI_RAYS)), 0.0);
      }
    }
  }
  probes[gi_probe_index(GI_PROBES_RAW, tile.y * frame.size.z + tile.x)] = probe;
}

fn gi_probes_compatible(a: GiProbe, b: GiProbe) -> f32 {
  if (b.position.w <= 0.0) {
    return 0.0;
  }
  let facing = dot(a.normal.xyz, b.normal.xyz);
  if (facing < 0.8) {
    return 0.0;
  }
  let delta = b.position.xyz - a.position.xyz;
  let plane = max(abs(dot(delta, a.normal.xyz)), abs(dot(delta, b.normal.xyz)));
  let normal_weight = pow(max(facing, 0.0), 8.0);
  return normal_weight * exp(-plane * (4.0 / max(a.position.w, 1.0)) * 8.0);
}

fn gi_spatial_filter(id: vec2u, stride: i32, from_region: u32, to_region: u32) {
  if (any(id >= frame.size.zw)) {
    return;
  }
  let slot = id.y * frame.size.z + id.x;
  var probe = probes[gi_probe_index(from_region, slot)];
  let origin = probe;
  if (probe.position.w > 0.0) {
    var total = 1.0;
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        if (dx == 0 && dy == 0) {
          continue;
        }
        let c = vec2i(id) + vec2i(dx, dy) * stride;
        if (any(c < vec2i(0)) || any(c >= vec2i(frame.size.zw))) {
          continue;
        }
        let other = probes[gi_probe_index(from_region, u32(c.y) * frame.size.z + u32(c.x))];
        let weight = gi_probes_compatible(origin, other);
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
  probes[gi_probe_index(to_region, slot)] = probe;
}

@compute @workgroup_size(64)
fn filter_near(@builtin(global_invocation_id) id: vec3u) {
  gi_spatial_filter(vec2u(id.x % frame.size.z, id.x / frame.size.z), 1, GI_PROBES_RAW, GI_PROBES_NEAR);
}

@compute @workgroup_size(64)
fn filter_far(@builtin(global_invocation_id) id: vec3u) {
  gi_spatial_filter(vec2u(id.x % frame.size.z, id.x / frame.size.z), 2, GI_PROBES_NEAR, GI_PROBES_FAR);
}

fn gi_surface_weight(probe: GiProbe, surface: GiSurface) -> f32 {
  let delta = probe.position.xyz - surface.position;
  let a = dot(delta, surface.normal);
  let b = dot(delta, probe.normal.xyz);
  let inv = 1.0 / max(surface.depth, 0.1);
  let facing = max(dot(probe.normal.xyz, surface.normal) * 0.5 + 0.5, 0.0);
  return exp(-(a * a + b * b) * inv * inv * 7000.0) * facing * facing;
}

fn gi_output_pixel(texel: vec2u) -> vec2i {
  return vec2i(texel << vec2u(frame.output.z));
}

@compute @workgroup_size(8, 8)
fn reconstruct(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= frame.output.xy)) {
    return;
  }
  let pixel = gi_output_pixel(id.xy);
  let surface = gi_surface(pixel);
  if (!surface.valid) {
    textureStore(output_texture, vec2i(id.xy), vec4f(0.0));
    return;
  }
  let position = (vec2f(pixel) + 0.5) / f32(GI_PROBE_SPACING) - 0.5;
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
        let probe = probes[gi_probe_index(GI_PROBES_FAR, u32(c.y) * frame.size.z + u32(c.x))];
        if (probe.position.w <= 0.0) {
          continue;
        }
        var spatial = select(1.0 - fraction.x, fraction.x, dx == 1) * select(1.0 - fraction.y, fraction.y, dy == 1);
        if (ring == 1u) {
          spatial = wanted * max(1.0 - length(vec2f(f32(dx), f32(dy)) - fraction) / 2.9, 0.02) * 0.5;
        }
        let weight = max(spatial, 0.001) * gi_surface_weight(probe, surface);
        light += sh_irradiance(probe, surface.normal) * weight;
        total += weight;
      }
    }
  }
  var value = vec4f(0.0);
  if (total >= 0.05) {
    value = vec4f(light / total, 1.0);
  } else {
    // Unsupported pixel: world clipmap sample this frame, never queued.
    let h = frame.previous_forward.w;
    let sampled = gi_world_sample_irradiance(surface.position + surface.normal * (0.5 * h), surface.normal);
    if (sampled.a > 0.01) {
      value = vec4f(sampled.rgb, 0.5);
    }
  }
  if (!gi_finite(value.xyz)) {
    value = vec4f(0.0);
  }
  textureStore(output_texture, vec2i(id.xy), value);
}

@compute @workgroup_size(8, 8)
fn temporal(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= frame.output.xy)) {
    return;
  }
  let texel = vec2i(id.xy);
  let pixel = gi_output_pixel(id.xy);
  let z = gi_depth(pixel);
  if (z <= 0.0) {
    textureStore(output_texture, texel, vec4f(0.0));
    return;
  }
  let position = gi_pixel_position(pixel, z);
  let depth = gi_linear_depth(position);
  let current = textureLoad(reconstructed, texel, 0);
  var history_value = vec3f(0.0);
  var history_weight = 0.0;
  if (frame.work.w != 0u) {
    let clip = frame.previous_vp * vec4f(position, 1.0);
    let expected = dot(position - frame.previous_camera.xyz, frame.previous_forward.xyz);
    if (clip.w > 0.0 && expected > 0.0) {
      let uv = clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5;
      let grid = uv * vec2f(frame.output.xy) - 0.5;
      let base = vec2i(floor(grid));
      let fraction = grid - floor(grid);
      for (var y = 0; y <= 1; y++) {
        for (var x = 0; x <= 1; x++) {
          let p = base + vec2i(x, y);
          if (any(p < vec2i(0)) || any(p >= vec2i(frame.output.xy))) {
            continue;
          }
          let sample = textureLoad(history, p, 0);
          if (sample.w <= 0.0 || abs(sample.w - expected) > expected * 0.02 + 0.02) {
            continue;
          }
          let w = max(select(1.0 - fraction.x, fraction.x, x == 1) * select(1.0 - fraction.y, fraction.y, y == 1), 0.001);
          history_value += sample.xyz * w;
          history_weight += w;
        }
      }
    }
  }
  var result = current.xyz;
  var supported = current.w > 0.0;
  if (history_weight > 0.0) {
    let previous = history_value / history_weight;
    if (supported) {
      var low = current.xyz;
      var high = current.xyz;
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let p = clamp(texel + vec2i(x, y), vec2i(0), vec2i(frame.output.xy) - vec2i(1));
          let sample = textureLoad(reconstructed, p, 0);
          if (sample.w > 0.0) {
            low = min(low, sample.xyz);
            high = max(high, sample.xyz);
          }
        }
      }
      result = mix(clamp(previous, low, high), current.xyz, frame.previous_camera.w);
    } else {
      result = previous;
      supported = true;
    }
  }
  if (!supported || !gi_finite(result)) {
    textureStore(output_texture, texel, vec4f(0.0));
    return;
  }
  textureStore(output_texture, texel, vec4f(result, depth));
}
`;
}
