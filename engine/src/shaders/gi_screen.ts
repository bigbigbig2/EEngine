import { GI_WORLD_MARK_VISIBLE_WGSL, GI_WORLD_TRACE_WGSL, giWorldBindingsWgsl } from "./gi_trace.js";
import { giWorldEnvironmentWgsl, GI_WORLD_LIGHTING_BINDINGS } from "./gi_world_lighting.js";

/**
 * Screen probes of scheme S (docs/workstreams/gi-w6.md), eleven fixed passes per frame.
 * The probe trace is split in four passes (W6 S3) so the screen march, the long world
 * continuation and the short screen-hit lighting each run in their own small kernel:
 *   probe_setup  one lane per traced probe: 1/4 of the 16 px probes (2x2 interleave);
 *                probe surface (position, depth, normal) into the probe setup region
 *   screen_march one lane per ray, 6x6 hemisphere rays (stratified, R2-rotated per
 *                trace): short hierarchical trace on the nearest depth pyramid only;
 *                rays[] keeps the pending hit/free distance, screen hits are appended
 *                to the compact hit queue (screen_work)
 *   world_resolve one lane per ray: rays that left the screen continue with
 *                gi_world_trace from the screen end point
 *   hit_resolve  one lane per queued screen hit: lighting of the hit surface
 *   project      one lane per traced probe: SH9 of the 36 rays (lower hemisphere
 *                mirrored with the ray mean) and the cosine-weighted sky
 *                visibility, accumulated with the compatible previous probe of
 *                the 3x3 neighbourhood (world-space reprojection, history <= 8
 *                traces) and written into the persistent grid
 *   filter_near  3x3 normal/plane filter, step 1 (all probes)
 *   filter_far   3x3 normal/plane filter, step 2 (all probes)
 *   reconstruct  D pixel: interpolate probes with surface weights; weight < 0.05
 *                falls back to gi_world_sample_irradiance in the same frame
 *   denoise_near 3x3 plane-aware filter of the reconstruction, step 1 (W6 R3)
 *   denoise_far  the same at step 2 (5x5 footprint in two passes)
 *   temporal     camera reprojection, depth-validated bilinear history and a
 *                3x3 neighbourhood clamp; writes the sky visibility (r) and the
 *                GI reactivity (g, 1 where the D history was rejected)
 * D (rgba16float) is linear Rec709 diffuse irradiance / pi in rgb and the linear
 * view depth of its source pixel in a; a = 0 marks an unsupported texel.
 * Geometry comes from depth only (reconstructed geometric normals, no normal map).
 *
 * Solstice 7f12a9e7 MIT probe_common/project/integrate and screen_trace math,
 * retained from the M5 port (copyright in gi_voxel-LICENSE.txt).
 */
/** Source of a traced screen-probe ray, stored in rays[].w (0 = no ray). */
export const GI_SCREEN_RAY_CLASS = Object.freeze({
  screenVoxel: 1,
  screenSampled: 2,
  screenBlack: 3,
  worldVoxel: 4,
  environmentMiss: 5,
  environmentUnknown: 6
});

export const GI_SCREEN_STAGES = Object.freeze([
  "probe_setup",
  "screen_march",
  "world_resolve",
  "hit_resolve",
  "project",
  "filter_near",
  "filter_far",
  "reconstruct",
  "denoise_near",
  "denoise_far",
  "temporal"
] as const);
export type GiScreenStage = (typeof GI_SCREEN_STAGES)[number];

/** Probe history length cap (traces); the blend weight never drops below 1/8. */
export const GI_SCREEN_PROBE_HISTORY = 8;

/** Byte sizes shared with GiScreen. */
export const GI_SCREEN_ABI = Object.freeze({
  // 320 B of frame state + the view-projection each interleave phase was last traced with.
  frameBytes: 576,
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
  output: 7,
  visibility: 8,
  work: 9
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
  reserved: vec4f,         // probe history cap (traces), reserved, reserved, reserved
  phase_vp: array<mat4x4f, 4>, // view-projection of the last trace of each 2x2 interleave phase
}

// sh[i].xyz SH9 radiance; sh[0].w accumulated traces (raw grid only), sh[1].w
// cosine-weighted sky visibility of the probe hemisphere.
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

// Sky visibility for specular occlusion (r), written by the temporal pass.
@group(0) @binding(${S.visibility})
var visibility_texture: texture_storage_2d<rgba8unorm, write>;

const GI_PROBES_RAW: u32 = 0u;
const GI_PROBES_NEAR: u32 = 1u;
const GI_PROBES_FAR: u32 = 2u;
// Probe setup region (W6 S3): one entry per traced slot after the three grids;
// position = (world position, linear depth), normal = (world normal, 1 if valid),
// sh = the 6x6 strata pdf of this trace (sum 1, sh[k / 4][k % 4], W6 S4b).
const GI_PROBES_SETUP: u32 = 3u;

// Screen work (W6 S3): [0] queued screen hits, [1 + i] ray index of hit i.
@group(0) @binding(${S.work})
var<storage, read_write> screen_work: array<atomic<u32>>;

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

// Attempt 0 is a fixed interior pixel of the tile, so a static camera keeps
// tracing the same surface point and the probe history converges; later attempts
// (sky or invalid depth at that pixel) search the tile per trace.
fn gi_probe_pixel(tile: vec2u, attempt: u32) -> vec2i {
  let seed = tile.x * 7919u + tile.y * 104729u;
  var local = vec2u(4u + pcg(seed) % 8u, 4u + pcg(seed + 1u) % 8u);
  if (attempt > 0u) {
    let moving = seed + (frame.work.z >> 2u) * 31337u + attempt * 977u;
    local = vec2u(pcg(moving) % GI_PROBE_SPACING, pcg(moving + 1u) % GI_PROBE_SPACING);
  }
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

// Probe rays: stratified 6x6 uniform hemisphere (z = cos theta uniform), one
// Cranley-Patterson offset per probe trace along the R2 sequence, warped by the strata
// pdf of the trace (gi_probe_sample).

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
// w is the GI_SCREEN_RAY_CLASS of the returned radiance.
fn gi_screen_hit_radiance(position: vec3f, direction: vec3f, normal: vec3f, seed: u32) -> vec4f {
  let h = frame.previous_forward.w;
  let start = position - direction * (1.5 * h);
  // W6 R1: the short trace starts 1.5 voxels before the hit, which near contacts
  // lies in another surface's conservative shell (the floor next to a wall).
  // A voxel facing away from the screen hit is that other surface: step past it
  // once and keep the first voxel that faces like the hit (its own albedo).
  var hit = gi_world_trace(start, direction, 3.0 * h, seed);
  for (var attempt = 0u; attempt < 2u && hit.status == GI_TRACE_HIT; attempt++) {
    let voxel_word = gi_world_voxel_word(hit.voxel, GI_VOXEL_NORMAL);
    let facing = dot(gi_normal_unpack(voxel_word), normal);
    // A two-sided voxel seen from its other side is the same surface (W6 S5b).
    if (facing > 0.3 || (gi_normal_two_sided(voxel_word) && facing < -0.3)) {
      return vec4f(gi_world_voxel_outgoing(hit.voxel, direction), ${GI_SCREEN_RAY_CLASS.screenVoxel}.0);
    }
    let skip = hit.t + h;
    hit = gi_world_trace(start + direction * skip, direction, max(3.0 * h - skip, 0.0), seed);
  }
  // Fallback: exitance of the voxels around the hit that face like it (their own
  // albedo; the previous grey 0.5 turned a red wall's bounce white). Sampled at the
  // surface itself: surface voxels lie behind the surface (W6 S5).
  let sampled = gi_world_sample_outgoing(position, normal);
  if (sampled.a > 0.0) {
    return vec4f(sampled.rgb, ${GI_SCREEN_RAY_CLASS.screenSampled}.0);
  }
  return vec4f(0.0, 0.0, 0.0, ${GI_SCREEN_RAY_CLASS.screenBlack}.0);
}

// World trace that ignores the receiver's own voxel: the first hit within two
// voxels of the same surface (facing like the receiver, or a two-sided voxel; its
// cell can reach up to one voxel in front of it) restarts one voxel past it.
fn gi_world_trace_from_surface(start: vec3f, direction: vec3f, normal: vec3f, t_max: f32, seed: u32) -> GiTraceResult {
  let h = frame.previous_forward.w;
  var hit = gi_world_trace_continued(start, direction, t_max, seed);
  if (hit.status == GI_TRACE_HIT && hit.t < 2.0 * h && gi_world_same_surface(hit.voxel, normal)) {
    let skip = hit.t + h;
    hit = gi_world_trace_continued(start + direction * skip, direction, max(t_max - skip, 0.0), seed);
    hit.t += skip;
  }
  return hit;
}

// rays[]: [0, count) per-ray result (radiance, GI_SCREEN_RAY_CLASS), [count, 2 count)
// the drawn direction and importance weight of the same ray (gi_drawn_ray).
// Pending ray state between screen_march and the resolve passes (rays[].w < 0);
// every pending ray is resolved in the same frame, so readers only see classes > 0.
const GI_RAY_PENDING_MISS: f32 = -1.0;
const GI_RAY_PENDING_HIT: f32 = -2.0;

fn gi_ray_count() -> u32 {
  return frame.work.x * frame.work.y * GI_RAYS;
}

fn gi_setup_index(slot: u32) -> u32 {
  return GI_PROBES_SETUP * frame.size.z * frame.size.w + slot;
}

struct GiProbeRay {
  valid: bool,
  ray: u32,
  normal: vec3f,
  origin: vec3f,
  direction: vec3f,
}

// Origin and direction of a traced ray from its probe's setup entry.
fn gi_strata_pdf(setup: u32, k: u32) -> f32 {
  return probes[setup].sh[k / 4u][k % 4u];
}

// Importance-sampled probe ray (W6 S4b). The stratified sample (6x6 cell + one R2
// offset per trace) is warped through the setup entry's piecewise-constant strata
// pdf: marginal over the polar rows, then conditional over the azimuth columns. A
// uniform pdf reproduces the plain stratified pattern. w = 1 / (36 pdf of the cell).
fn gi_probe_sample(slot: u32, tile: vec2u, ray: u32, normal: vec3f) -> vec4f {
  let setup = gi_setup_index(slot);
  let cell = vec2u(ray % 6u, ray / 6u);
  let seed = tile.x * 2957u + tile.y * 6113u;
  let trace_index = f32((frame.work.z >> 2u) & 0xffffu);
  let offset = fract(vec2f(hash_to_unit(seed), hash_to_unit(seed + 1u)) +
    trace_index * vec2f(0.7548776662466927, 0.5698402909980532));
  let u = (vec2f(cell) + offset) / 6.0;
  var row = 0u;
  var below = 0.0;
  var row_p = 0.0;
  for (var a = 0u; a < 6u; a++) {
    var p = 0.0;
    for (var b = 0u; b < 6u; b++) {
      p += gi_strata_pdf(setup, a * 6u + b);
    }
    row = a;
    row_p = p;
    if (u.x < below + p || a == 5u) {
      break;
    }
    below += p;
  }
  let tx = saturate((u.x - below) / max(row_p, 1e-12));
  var column = 0u;
  var left = 0.0;
  var cell_p = 0.0;
  for (var b = 0u; b < 6u; b++) {
    let p = gi_strata_pdf(setup, row * 6u + b) / max(row_p, 1e-12);
    column = b;
    cell_p = p;
    if (u.y < left + p || b == 5u) {
      break;
    }
    left += p;
  }
  let ty = saturate((u.y - left) / max(cell_p, 1e-12));
  let uv = (vec2f(f32(row), f32(column)) + vec2f(tx, ty)) / 6.0;
  let z = 1.0 - uv.x;
  let r = sqrt(max(0.0, 1.0 - z * z));
  let direction = gi_basis(normal) * vec3f(r * cos(TAU * uv.y), r * sin(TAU * uv.y), z);
  return vec4f(direction, 1.0 / max(36.0 * gi_strata_pdf(setup, row * 6u + column), 1e-6));
}

// Drawn ray of this trace (rays[gi_ray_count() + index] = (direction, -weight), written
// by screen_march). The weight is stored negative so ray-class readers of rays[]
// (w > 0) ignore this region.
fn gi_drawn_ray(index: u32) -> vec4f {
  let drawn = rays[gi_ray_count() + index];
  return vec4f(drawn.xyz, -drawn.w);
}

fn gi_probe_ray(index: u32) -> GiProbeRay {
  var result: GiProbeRay;
  let slot = index / GI_RAYS;
  let setup = probes[gi_setup_index(slot)];
  result.valid = setup.normal.w > 0.5;
  result.ray = index % GI_RAYS;
  result.normal = setup.normal.xyz;
  result.direction = gi_drawn_ray(index).xyz;
  result.origin = setup.position.xyz + result.normal * (0.01 + setup.position.w * 0.002);
  return result;
}

fn gi_ray_seed(index: u32) -> u32 {
  return pcg(index * 9781u + frame.work.z * 6271u);
}

fn gi_store_ray(index: u32, radiance: vec3f, ray_class: f32) {
  // w > 0 marks a traced ray; its value is the GI_SCREEN_RAY_CLASS (diagnostics).
  rays[index] = select(vec4f(0.0, 0.0, 0.0, ray_class), vec4f(radiance, ray_class), gi_finite(radiance));
}

@compute @workgroup_size(64)
fn probe_setup(@builtin(global_invocation_id) id: vec3u) {
  if (id.x == 0u) {
    atomicStore(&screen_work[0], 0u);
  }
  if (id.x >= frame.work.x * frame.work.y) {
    return;
  }
  let tile = gi_active_tile(id.x);
  var surface: GiSurface;
  if (all(tile < frame.size.zw)) {
    surface = gi_probe_surface(tile);
  }
  let setup = gi_setup_index(id.x);
  probes[setup].position = vec4f(surface.position, surface.depth);
  probes[setup].normal = vec4f(surface.normal, select(0.0, 1.0, surface.valid));
  // Strata pdf (W6 S4b): half uniform, half "radiance x cos" of the previous probe of
  // this tile (same compatibility test as the history), evaluated at each cell centre.
  var guide: array<f32, 36>;
  var total = 0.0;
  if (surface.valid && frame.work.w != 0u) {
    let previous = probes[gi_probe_index(GI_PROBES_RAW, tile.y * frame.size.z + tile.x)];
    let n = surface.normal;
    let delta = previous.position.xyz - surface.position;
    if (previous.position.w > 0.0 && previous.sh[0].w >= 1.0 && dot(previous.normal.xyz, n) >= 0.9 &&
        abs(dot(delta, n)) <= surface.depth * 0.01 + 0.02 &&
        length(delta - n * dot(delta, n)) <= surface.depth * 0.03 + 0.03) {
      let basis = gi_basis(n);
      for (var k = 0u; k < 36u; k++) {
        let uv = (vec2f(f32(k / 6u), f32(k % 6u)) + 0.5) / 6.0;
        let z = 1.0 - uv.x;
        let r = sqrt(max(0.0, 1.0 - z * z));
        let d = basis * vec3f(r * cos(TAU * uv.y), r * sin(TAU * uv.y), z);
        let y = sh_basis(d);
        var radiance = vec3f(0.0);
        for (var i = 0u; i < 9u; i++) {
          radiance += previous.sh[i].xyz * y[i];
        }
        guide[k] = max(dot(radiance, vec3f(0.2126, 0.7152, 0.0722)), 0.0) * z;
        total += guide[k];
      }
    }
  }
  for (var k = 0u; k < 36u; k++) {
    let p = select(1.0 / 36.0, 0.5 / 36.0 + 0.5 * guide[k] / total, total > 1e-8);
    probes[setup].sh[k / 4u][k % 4u] = p;
  }
}

var<workgroup> gi_wg_hits: atomic<u32>;
var<workgroup> gi_wg_hit_base: u32;

@compute @workgroup_size(64)
fn screen_march(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  var hit = false;
  var local_hit = 0u;
  if (id.x < gi_ray_count()) {
    let slot = id.x / GI_RAYS;
    let setup = probes[gi_setup_index(slot)];
    let drawn = gi_probe_sample(slot, gi_active_tile(slot), id.x % GI_RAYS, setup.normal.xyz);
    rays[gi_ray_count() + id.x] = vec4f(drawn.xyz, -drawn.w);
    let probe = gi_probe_ray(id.x);
    if (probe.valid) {
      let screen = gi_screen_trace(probe.origin, probe.direction);
      hit = screen.hit;
      rays[id.x] = vec4f(screen.t, f32(screen.pixel.x), f32(screen.pixel.y),
        select(GI_RAY_PENDING_MISS, GI_RAY_PENDING_HIT, hit));
      if (hit) {
        local_hit = atomicAdd(&gi_wg_hits, 1u);
      }
    } else {
      rays[id.x] = vec4f(0.0);
    }
  }
  // One global reservation per workgroup keeps the queue in dispatch order.
  workgroupBarrier();
  if (lane == 0u) {
    gi_wg_hit_base = atomicAdd(&screen_work[0], atomicLoad(&gi_wg_hits));
  }
  workgroupBarrier();
  if (hit) {
    atomicStore(&screen_work[1u + gi_wg_hit_base + local_hit], id.x);
  }
}

@compute @workgroup_size(64)
fn world_resolve(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= gi_ray_count()) {
    return;
  }
  let pending = rays[id.x];
  if (pending.w != GI_RAY_PENDING_MISS) {
    return;
  }
  let probe = gi_probe_ray(id.x);
  let seed = gi_ray_seed(id.x);
  // Continue in the world from the screen end point; near the receiver the
  // origin keeps the 1.5 voxel normal offset of the conservative store.
  let h = frame.previous_forward.w;
  let lift = 1.5 * h * (1.0 - saturate(pending.x / (3.0 * h)));
  let start = probe.origin + probe.direction * pending.x + probe.normal * lift;
  let world = gi_world_trace_from_surface(start, probe.direction, probe.normal, frame.forward.w, seed);
  if (world.status == GI_TRACE_HIT) {
    // W6 R3: a third of the probe rays publish their hit voxel, so screen-read
    // voxels refresh ahead of the age sweep.
    if (probe.ray % 3u == 0u) {
      gi_world_mark_visible(world.voxel);
    }
    gi_store_ray(id.x, gi_world_voxel_outgoing(world.voxel, probe.direction), ${GI_SCREEN_RAY_CLASS.worldVoxel}.0);
    return;
  }
  let end = start + probe.direction * world.t;
  if (world.status == GI_TRACE_UNKNOWN && world.steps >= gi_world.grid.z) {
    // Step budget exhausted among surfaces: nearest surfaces, not the sky (W6);
    // with no surface around the end point the ray still reads the sky below.
    let nearest = gi_world_sample_outgoing(end, -probe.direction);
    if (nearest.a > 0.0) {
      gi_store_ray(id.x, nearest.rgb, ${GI_SCREEN_RAY_CLASS.screenSampled}.0);
      return;
    }
  }
  // Miss leaves the captured world; unbuilt bricks fall back to the same environment.
  gi_store_ray(id.x, gi_environment(end, probe.direction), select(${GI_SCREEN_RAY_CLASS.environmentMiss}.0,
    ${GI_SCREEN_RAY_CLASS.environmentUnknown}.0, world.status == GI_TRACE_UNKNOWN));
}

@compute @workgroup_size(64)
fn hit_resolve(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= atomicLoad(&screen_work[0])) {
    return;
  }
  let index = atomicLoad(&screen_work[1u + id.x]);
  let pending = rays[index];
  let probe = gi_probe_ray(index);
  let pixel = vec2i(i32(pending.y), i32(pending.z));
  let hit_surface = gi_surface(pixel);
  let radiance = gi_screen_hit_radiance(probe.origin + probe.direction * pending.x, probe.direction,
    hit_surface.normal, gi_ray_seed(index));
  gi_store_ray(index, radiance.rgb, radiance.w);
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
  // Importance weights 1 / (36 pdf) (W6 S4b): the ray mean and every sum below are
  // estimators of hemisphere integrals with the trace's strata pdf.
  var mean = vec3f(0.0);
  for (var ray = 0u; ray < GI_RAYS; ray++) {
    let sample = rays[id.x * GI_RAYS + ray];
    valid = valid && sample.w > 0.0;
    mean += sample.xyz * gi_drawn_ray(id.x * GI_RAYS + ray).w / f32(GI_RAYS);
  }
  let slot = tile.y * frame.size.z + tile.x;
  if (valid) {
    let n = surface.normal;
    probe.position = vec4f(surface.position, surface.depth);
    probe.normal = vec4f(n, f32(frame.work.z & 0xffffffu));
    var sky = 0.0;
    var cosine = 0.0;
    for (var ray = 0u; ray < GI_RAYS; ray++) {
      let sample = rays[id.x * GI_RAYS + ray];
      let value = sample.xyz;
      let drawn = gi_drawn_ray(id.x * GI_RAYS + ray);
      let d = drawn.xyz;
      let up = sh_basis(d);
      let down = sh_basis(d - 2.0 * dot(d, n) * n);
      for (var i = 0u; i < 9u; i++) {
        probe.sh[i] += vec4f((value * up[i] + mean * down[i]) * (TAU / f32(GI_RAYS) * drawn.w), 0.0);
      }
      // Cosine-weighted visibility = sum(w cos v) / sum(w cos).
      let c = max(dot(d, n), 0.0) * drawn.w;
      cosine += c;
      sky += c * select(0.0, 1.0, sample.w >= ${GI_SCREEN_RAY_CLASS.environmentMiss}.0);
    }
    var visibility = sky / max(cosine, 1e-6);
    // History: the compatible previous probe (world-space match). Each interleave
    // phase was last traced with its own view-projection (phase_vp, 1-4 frames ago);
    // the surface point projected with it lands near that phase's probe, so the
    // search follows camera motion instead of the current tile (W6 S4a). The own
    // phase contributes only this lane's slot: other lanes write its other slots.
    var best = -1;
    var best_distance = 3.0e38;
    let own = vec2u(frame.output.w & 1u, frame.output.w >> 1u);
    for (var p = 0u; p < 4u; p++) {
      let phase = vec2u(p & 1u, p >> 1u);
      var first = vec2i(tile);
      var extent = 1;
      if (any(phase != own)) {
        let clip = frame.phase_vp[p] * vec4f(surface.position, 1.0);
        if (clip.w <= 0.0) {
          continue;
        }
        let uv = clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5;
        let at = uv * vec2f(frame.size.xy) / f32(GI_PROBE_SPACING) - 0.5 - vec2f(phase);
        first = vec2i(floor(at * 0.5)) * 2 + vec2i(phase);
        extent = 2;
      }
      for (var dy = 0; dy < extent; dy++) {
        for (var dx = 0; dx < extent; dx++) {
          let c = first + vec2i(dx, dy) * 2;
          if (any(c < vec2i(0)) || any(c >= vec2i(frame.size.zw))) {
            continue;
          }
          let other = probes[gi_probe_index(GI_PROBES_RAW, u32(c.y) * frame.size.z + u32(c.x))];
          if (other.position.w <= 0.0 || other.sh[0].w < 1.0 || frame.work.w == 0u) {
            continue;
          }
          let delta = other.position.xyz - surface.position;
          let plane = abs(dot(delta, n));
          let lateral = length(delta - n * dot(delta, n));
          if (dot(other.normal.xyz, n) < 0.9 || plane > surface.depth * 0.01 + 0.02 ||
              lateral > surface.depth * 0.03 + 0.03) {
            continue;
          }
          let distance = lateral + select(0.001, 0.0, all(c == vec2i(tile)));
          if (distance < best_distance) {
            best_distance = distance;
            best = i32(u32(c.y) * frame.size.z + u32(c.x));
          }
        }
      }
    }
    var count = 1.0;
    if (best >= 0) {
      let previous = probes[gi_probe_index(GI_PROBES_RAW, u32(best))];
      // History cap in traces: GI_SCREEN_PROBE_HISTORY, shorter after a lighting event (W6 S6).
      count = min(previous.sh[0].w + 1.0, max(frame.reserved.x, 1.0));
      let alpha = 1.0 / count;
      for (var i = 0u; i < 9u; i++) {
        probe.sh[i] = vec4f(mix(previous.sh[i].xyz, probe.sh[i].xyz, alpha), 0.0);
      }
      visibility = mix(previous.sh[1].w, visibility, alpha);
    }
    probe.sh[0].w = count;
    probe.sh[1].w = visibility;
  }
  probes[gi_probe_index(GI_PROBES_RAW, slot)] = probe;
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
  var sky = 0.0;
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
        sky += probe.sh[1].w * weight;
        total += weight;
      }
    }
  }
  // a: 1 + sky visibility for probe support, 0.5 for the world fallback (no
  // visibility estimate), 0 unsupported.
  var value = vec4f(0.0);
  if (total >= 0.05) {
    value = vec4f(light / total, 1.0 + saturate(sky / total));
  } else {
    // Unsupported pixel: world clipmap sample this frame, never queued.
    // At the surface itself: surface voxels lie behind the surface (W6 S5).
    let sampled = gi_world_sample_irradiance(surface.position, surface.normal);
    if (sampled.a > 0.01) {
      value = vec4f(sampled.rgb, 0.5);
    }
  }
  if (!gi_finite(value.xyz)) {
    value = vec4f(0.0);
  }
  textureStore(output_texture, vec2i(id.xy), value);
}

// Plane-aware a-trous step over the reconstruction (W6 R3). Taps whose surface
// leaves the centre plane are rejected, so edges and contacts keep their D.
// a keeps the support class: >= 1 probe support (1 + sky visibility), 0.5 world
// fallback, 0 unsupported.
fn gi_denoise(id: vec2u, step: i32) {
  if (any(id >= frame.output.xy)) {
    return;
  }
  let texel = vec2i(id);
  let center = textureLoad(reconstructed, texel, 0);
  if (center.w <= 0.0) {
    textureStore(output_texture, texel, center);
    return;
  }
  let surface = gi_surface(gi_output_pixel(id));
  if (!surface.valid) {
    textureStore(output_texture, texel, center);
    return;
  }
  let probed = center.w >= 1.0;
  var light = center.rgb * 4.0;
  var total = 4.0;
  var sky = select(0.0, (center.w - 1.0) * 4.0, probed);
  var sky_total = select(0.0, 4.0, probed);
  let tolerance = 0.02 + surface.depth * 0.01;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      if (dx == 0 && dy == 0) {
        continue;
      }
      let t = texel + vec2i(dx, dy) * step;
      if (any(t < vec2i(0)) || any(t >= vec2i(frame.output.xy))) {
        continue;
      }
      let sample = textureLoad(reconstructed, t, 0);
      if (sample.w <= 0.0) {
        continue;
      }
      // Tap geometry: a tap on another plane through the same corner (the wall
      // beside a floor) lies close to the centre plane but faces elsewhere, so
      // the normal term is required as well as the plane distance.
      let tap = gi_surface(gi_output_pixel(vec2u(t)));
      if (!tap.valid) {
        continue;
      }
      let facing = max(dot(tap.normal, surface.normal), 0.0);
      let plane = abs(dot(tap.position - surface.position, surface.normal));
      let kernel = select(1.0, 2.0, dx == 0 || dy == 0);
      let w = kernel * exp(-plane / tolerance) * pow(facing, 16.0);
      if (w < 1e-3) {
        continue;
      }
      light += sample.rgb * w;
      total += w;
      if (sample.w >= 1.0) {
        sky += (sample.w - 1.0) * w;
        sky_total += w;
      }
    }
  }
  let a = select(center.w, 1.0 + sky / max(sky_total, 1e-6), probed);
  textureStore(output_texture, texel, vec4f(light / total, a));
}

@compute @workgroup_size(8, 8)
fn denoise_near(@builtin(global_invocation_id) id: vec3u) {
  gi_denoise(id.xy, 1);
}

@compute @workgroup_size(8, 8)
fn denoise_far(@builtin(global_invocation_id) id: vec3u) {
  gi_denoise(id.xy, 2);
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
    textureStore(visibility_texture, texel, vec4f(1.0));
    return;
  }
  let position = gi_pixel_position(pixel, z);
  let depth = gi_linear_depth(position);
  let current = textureLoad(reconstructed, texel, 0);
  // Probe visibility is already accumulated per probe; no pixel history.
  let visibility = select(1.0, saturate(current.w - 1.0), current.w >= 1.0);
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
  // GI reactivity for TAA: 1 where this texel's D history was rejected
  // (disocclusion / cut) while D is supported, so TAA does not keep stale GI.
  let reactive = select(0.0, 1.0, supported && history_weight <= 0.0 && frame.work.w != 0u);
  textureStore(visibility_texture, texel, vec4f(visibility, reactive, 0.0, 1.0));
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
