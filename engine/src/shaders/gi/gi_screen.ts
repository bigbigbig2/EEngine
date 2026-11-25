import {
  GI_WORLD_CACHE_ACCUMULATE_WGSL,
  GI_WORLD_CACHE_WGSL,
  GI_WORLD_TRACE_WGSL,
  giWorldBindingsWgsl
} from "./gi_trace.js";
import { giWorldEnvironmentWgsl, GI_WORLD_LIGHTING_BINDINGS } from "./gi_world_lighting.js";
import { LINEAR_REC2020_TO_REC709_WGSL } from "../working_color.js";

/**
 * Screen probes of scheme S (docs/history/workstreams/gi-w6.md; current plan:
 * docs/design/eengine-gi-2026-11.md), thirteen fixed passes per frame.
 *   probe_reproject one lane per probe tile (W8): the probe grid of the previous frame
 *                is gathered into this frame's grid by world position. A tile keeps
 *                the previous probe whose surface point now projects into it and is
 *                still visible there (nearest the tile centre); a tile without one
 *                takes a thin-geometry probe of the side cache that does. Probes stay
 *                on their surface point, so their history is that point's own.
 *   probe_setup  one lane per traced probe: 1/2 of the 16 px tiles (two trace batches,
 *                W7 B4). A tile with a kept probe traces it again at the same point;
 *                otherwise a new probe is placed on a fixed tile pixel away from
 *                depth edges (W7 F6); probe surface into the probe setup region
 *   screen_march one lane per ray, 6x6 hemisphere rays (stratified, R2-rotated per
 *                trace): hierarchical trace on the nearest depth pyramid across the
 *                full screen (P1; GI_SCREEN_MARCH_STEPS steps); rays[] keeps the
 *                pending hit/free distance, screen hits are appended to the compact
 *                hit queue (screen_work)
 *   hit_resolve  one lane per queued screen hit: last frame's radiance of the hit
 *                surface at its reprojected position (GI U1, gi_radiance_capture); a
 *                rejected reprojection becomes a world ray from the probe origin (P1)
 *   world_resolve one lane per ray: rays that left the screen (or were rejected by
 *                hit_resolve) continue with the SDF sphere trace (gi_world_trace)
 *                from the screen end point; a world hit reads last frame's radiance
 *                at its reprojected position (P2-3), like a screen hit
 *   project      one lane per traced probe: SH9 of the 36 rays (lower hemisphere
 *                mirrored with the ray mean) and the cosine-weighted sky
 *                visibility, accumulated with the kept probe's history (the same
 *                surface point, history <= 8 traces) or, for a new probe, a prior
 *                from last frame's filtered neighbours; also the first two moments
 *                of the trace luminance (W8); written into this frame's raw grid
 *   cache_store  one lane per traced probe: thin-geometry probes go to the side
 *                cache (W8: world-hashed slots, the most traced probe of the frame
 *                wins a slot)
 *   filter_near  3x3 normal/plane/lateral filter, step 1 (all probes)
 *   filter_far   the same at step 3 (crosses interleave phases, W7 P1-1); keeps
 *                each probe's current screen position for reconstruct (W8)
 *   reconstruct  D pixel: probes weighted by the screen distance of their current
 *                projection and surface terms (W8); weight < 0.05 falls back to
 *                gi_world_cache_irradiance in the same frame; writes the D texel
 *                surface cache (depth, normal, probe confidence, foliage, expected
 *                D noise; W7 A1/A2, W8)
 *   denoise_near 3x3 plane-aware filter of the reconstruction, step 1 (W6 R3)
 *   denoise_far  the same at step 2 (5x5 footprint in two passes)
 *   temporal     camera reprojection, depth-validated bilinear history and a
 *                variance clip from the probes' expected noise (W8); writes the sky
 *                visibility (r) and the GI reactivity (g, 1 where the D history was
 *                rejected)
 * The raw probe grid is double-buffered (frame.grid: written / previous frame's).
 * Probe stabilisation: new probes are placed on fixed tile pixels away from depth
 * edges (W7 F6), distant probes keep a longer history (F7), probes without history
 * take a prior from the filtered grid (B2), the probe filters weight probes by
 * accumulated traces and luminance (Karis, B1/F1), and reconstruct damps the
 * quadratic SH band of fresh probes (B3). Pixel stabilisation (W7 C1, P0-2, F3, F4,
 * W8): variance-clipped temporal blend bounded below by 1 / pixel history length,
 * sky visibility history, thin-geometry visibility fallback.
 * D (rgba16float) is linear Rec709 diffuse irradiance / pi in rgb and the linear
 * view depth of its source pixel in a; a = 0 marks an unsupported texel.
 * Geometry comes from depth only (reconstructed geometric normals, no normal map).
 * Reprojected probe grid and probe side cache follow AMD GI-1.0 (Boisse et al.,
 * "A Fast Scalable Two-Level Radiance Caching Scheme", 2022, screen cache); no code
 * is ported.
 *
 * Solstice 7f12a9e7 MIT probe_common/project/integrate and screen_trace math,
 * retained from the M5 port (copyright in gi_voxel-LICENSE.txt).
 */
/** Source of a traced screen-probe ray, stored in rays[].w (0 = no ray). */
export const GI_SCREEN_RAY_CLASS = Object.freeze({
  // GI U1: a screen hit lit by last frame's surface radiance at its reprojected position.
  // (2 and 3, the voxel fallback of a rejected screen hit, were retired in P1: a
  // rejected hit is now a world ray and takes one of the world classes.)
  screenRadiance: 1,
  // P2-3: a world (SDF) hit lit by last frame's radiance at its reprojected position.
  worldHit: 4,
  // Left the captured world (the sky); also a step-exhausted ray with neither a
  // resolved cache entry nor a surface around its end point.
  environmentMiss: 5,
  // GI world V4: step budget exhausted; the brick radiance cache at the end point.
  // rays[].w = 6 + 0.25 x the cache's sky visibility, which counts towards the
  // probe's sky visibility. round(rays[].w) is the class of every ray.
  worldCached: 6,
  // Step budget exhausted without a resolved cache entry: last frame's radiance at the
  // end point (it lies near a surface), 0 when that is rejected.
  worldNearest: 7,
  // P2-3: a world hit whose reprojection was rejected (off last frame's screen,
  // occluded there, or no capture): no radiance until the P3 radiance cache.
  worldUnlit: 8,
  // P3-S1 (reserved, not produced until S2): a world hit shaded from the surface cache
  // cards, and one with no card coverage that falls back to the world radiance cache.
  worldCard: 9,
  worldCacheFallback: 10
});

/** Class of a rays[].w value (worldCached carries a sky fraction). */
export function giScreenRayClass(w: number): number {
  return Math.round(w);
}

/** P1: step budget of the full-screen hierarchical screen trace. */
export const GI_SCREEN_MARCH_STEPS = 64;

// P1: hit_resolve runs before world_resolve, which also traces the hits it rejects.
export const GI_SCREEN_STAGES = Object.freeze([
  "probe_reproject",
  "probe_setup",
  "screen_march",
  "hit_resolve",
  "world_resolve",
  "project",
  "cache_store",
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
  // 320 B of frame state + the probe grid regions of this frame (W8).
  frameBytes: 336,
  probeBytes: 176,
  rayBytes: 16,
  probeSpacing: 16,
  raysPerProbe: 36
});

/** Probe regions of the probe buffer (W8), in units of probeColumns x probeRows
 * entries: two raw grids written in turn, the near- and far-filtered copies, the
 * thin-geometry side cache, and the setup region (last; one entry per traced slot). */
export const GI_SCREEN_PROBE_REGIONS = Object.freeze({
  rawA: 0,
  rawB: 1,
  near: 2,
  far: 3,
  cache: 4,
  setup: 5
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
  work: 9,
  // Half-/full-resolution surface cache of D texels (W7 A1): written by reconstruct,
  // read by denoise and temporal instead of rebuilding the surface from depth.
  geometry: 10,
  geometryOutput: 11,
  // Last frame's sky visibility (W7 P0-2): the visibility texture is a pair, the
  // temporal pass reads one and writes the other.
  visibilityHistory: 12,
  // GI U1: last frame's opaque surface radiance (gi_radiance_capture), read by hit_resolve.
  radianceHistory: 13
});

const S = GI_SCREEN_BINDINGS;
const W = GI_WORLD_LIGHTING_BINDINGS;
const R = GI_SCREEN_PROBE_REGIONS;

/** Frame state of the screen passes and of the radiance capture (GI_SCREEN_ABI.frameBytes). */
const GI_SCREEN_FRAME_WGSL = /* wgsl */ `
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
  reserved: vec4f,         // x probe history cap (traces); y 1 when last frame's radiance was captured (GI U1); z capture luminance ceiling (scene-referred, 0 = none, GI U1); w unused
  grid: vec4u,             // raw grid region written this frame, raw region of the previous frame (W8); zw unused
}
`;

/** GI U1: scene-referred luminance ceiling of captured radiance, in units of the
 * luminance a white Lambertian surface reaches in full sun (E_sun / pi). Diffuse
 * surfaces lit by the sun and sky stay below it; view-dependent highlights (and
 * emissive or local-light hot spots) above it are scaled down before they become
 * indirect light. Independent of the camera exposure; no clamp when there is no sun
 * (giRadianceClampLuminance). Calibrated in the Sponza closure. */
export const GI_RADIANCE_SUN_CLAMP = 2;

/** GI U1: the capture's luminance ceiling for a sun irradiance (linear Rec709,
 * scene-referred), written to frame.reserved.z; 0 = no clamp. */
export function giRadianceClampLuminance(sunIrradiance: readonly [number, number, number]): number {
  const [r, g, b] = sunIrradiance;
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  if (!(luminance > 0) || !Number.isFinite(luminance)) {
    return 0;
  }
  return (GI_RADIANCE_SUN_CLAMP * luminance) / Math.PI;
}

/** GI U1: linear depth slack (m) and slope of the reprojection test of a screen hit
 * against its captured texel (half extent; one point load of the texel, no normal test). */
const GI_RADIANCE_DEPTH_SLACK = 0.1;
const GI_RADIANCE_DEPTH_SLOPE = 0.03;

/** R3 S4: screen-hit thickness of the screen trace (single source for CPU and WGSL):
 * a ray more than `base` m + `slope` x surface linear depth behind the front surface
 * passed behind it. Fixed algorithm constant, not a quality setting. */
export const GI_SCREEN_HIT_THICKNESS = Object.freeze({ base: 0.15, slope: 0.02 });

/** Words of the GI trace stats tail of the screen work buffer (gi_trace_stats_record):
 * four totals plus a 64-bin step and a 64-bin sample histogram. */
export const GI_TRACE_STATS_WORDS = 4 + 2 * 64;

/** traceStats: diagnostics only (world_resolve counts steps/samples/restarts per
 * world-traced ray); production pipelines are built with false. */
export function giScreenWgsl(physical: boolean, clouds: boolean, traceStats = false): string {
  const environment = giWorldEnvironmentWgsl(physical, clouds);
  return /* wgsl */ `
const PI: f32 = 3.141592653589793;
const TAU: f32 = 6.283185307179586;
const GI_PROBE_SPACING: u32 = ${GI_SCREEN_ABI.probeSpacing}u;
const GI_RAYS: u32 = ${GI_SCREEN_ABI.raysPerProbe}u;
const GI_RADIANCE_DEPTH_SLACK: f32 = ${GI_RADIANCE_DEPTH_SLACK.toFixed(3)};
const GI_RADIANCE_DEPTH_SLOPE: f32 = ${GI_RADIANCE_DEPTH_SLOPE.toFixed(3)};
const GI_SCREEN_HIT_THICKNESS_BASE: f32 = ${GI_SCREEN_HIT_THICKNESS.base.toFixed(3)};
const GI_SCREEN_HIT_THICKNESS_SLOPE: f32 = ${GI_SCREEN_HIT_THICKNESS.slope.toFixed(3)};

fn saturate(v: f32) -> f32 {
  return clamp(v, 0.0, 1.0);
}

${GI_WORLD_TRACE_WGSL}
${giWorldBindingsWgsl({ ...W.world, group: 1 })}
${GI_WORLD_CACHE_WGSL}
${GI_WORLD_CACHE_ACCUMULATE_WGSL}
${environment}

fn gi_ray_class(w: f32) -> f32 {
  return round(w);
}

// Sky share of a resolved ray for the probe's sky visibility.
fn gi_ray_sky(w: f32) -> f32 {
  let kind = gi_ray_class(w);
  if (kind == ${GI_SCREEN_RAY_CLASS.environmentMiss}.0) {
    return 1.0;
  }
  if (kind == ${GI_SCREEN_RAY_CLASS.worldCached}.0) {
    return saturate((w - kind) * 4.0);
  }
  return 0.0;
}

${GI_SCREEN_FRAME_WGSL}
// sh[i].xyz SH9 radiance. w lanes: sh[0] accumulated traces (averaged in the
// filtered copies), sh[1] cosine-weighted sky visibility of the probe hemisphere,
// sh[2] share of rays read from the brick radiance cache (diagnostics), sh[3] 1 for a thin-geometry probe
// (W8), sh[4] / sh[5] first and second moment of the trace luminance over the
// history (W8). Far-filtered copy only: sh[6] / sh[7] the probe's current screen
// position (internal pixels), sh[8] its own accumulated traces (W8).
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

// Written by the temporal pass: r sky visibility for specular occlusion, g GI
// reactivity for TAA, b packed brick-cache ray share (3 bits, diagnostics) and
// pixel history length (5 bits, W7 F3), a probe confidence (diagnostics).
@group(0) @binding(${S.visibility})
var visibility_texture: texture_storage_2d<rgba8unorm, write>;

// D texel surface cache (W7 A1): (reverse-Z depth, octahedral normal, packed
// probe confidence and foliage level, gi_pack_geometry); 0 depth = no surface. Written by reconstruct (geometry_output),
// read by denoise / temporal (geometry_texture); the unused side is a dummy.
@group(0) @binding(${S.geometry})
var geometry_texture: texture_2d<f32>;

@group(0) @binding(${S.geometryOutput})
var geometry_output: texture_storage_2d<rgba32float, write>;

// Previous frame's visibility output (r = sky visibility), W7 P0-2.
@group(0) @binding(${S.visibilityHistory})
var visibility_history: texture_2d<f32>;

// Last frame's opaque surface radiance (GI U1, gi_radiance_capture), half the
// internal extent: rgb linear Rec709 scene radiance (exposure removed, luminance
// clamped at frame.reserved.z, giRadianceClampLuminance), a its linear view depth (0 = no surface).
// Valid only when frame.reserved.y is 1.
@group(0) @binding(${S.radianceHistory})
var radiance_history: texture_2d<f32>;

// Probe regions (GI_SCREEN_PROBE_REGIONS): two raw grids written in turn (W8;
// frame.grid.x this frame, frame.grid.y the previous frame), the near- and
// far-filtered copies, the thin-geometry side cache (W8) and the probe setup region.
const GI_PROBES_NEAR: u32 = ${R.near}u;
const GI_PROBES_FAR: u32 = ${R.far}u;
const GI_PROBES_CACHE: u32 = ${R.cache}u;
// Probe setup region (W6 S3): one entry per traced slot after the grids;
// position = (world position, linear depth), normal = (world normal, GI_SETUP_*),
// sh = the 6x6 strata pdf of this trace (sum 1, sh[k / 4][k % 4], W6 S4b).
const GI_PROBES_SETUP: u32 = ${R.setup}u;
// Setup kinds (normal.w; 0 = no probe): a new probe on an interior pixel or on thin
// geometry, or the tile's kept probe traced again at its own surface point (W8).
const GI_SETUP_NEW: f32 = 1.0;
const GI_SETUP_NEW_THIN: f32 = 2.0;
const GI_SETUP_KEPT: f32 = 3.0;

fn gi_raw() -> u32 {
  return frame.grid.x;
}

fn gi_raw_previous() -> u32 {
  return frame.grid.y;
}

// Screen work (W6 S3): [0] queued screen hits, [1 + i] ray index of hit i;
// [1 + ray count + s] side cache claim of slot s in this frame (W8).
@group(0) @binding(${S.work})
var<storage, read_write> screen_work: array<atomic<u32>>;

fn gi_probe_index(region: u32, slot: u32) -> u32 {
  return region * frame.size.z * frame.size.w + slot;
}

// W7 B4: two trace batches per frame. Batch b traces interleave phase (frame phase
// + 2 b) & 3, so every tile is traced every second frame.
const GI_TRACE_BATCHES: u32 = 2u;

fn gi_batch_slots() -> u32 {
  return frame.work.x * frame.work.y;
}

fn gi_trace_slots() -> u32 {
  return gi_batch_slots() * GI_TRACE_BATCHES;
}

fn gi_slot_phase(slot: u32) -> u32 {
  return (frame.output.w + 2u * (slot / gi_batch_slots())) & 3u;
}

fn gi_screen_luminance(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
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
  z: f32,  // reverse-Z depth of the source pixel
  pixel: vec2i,  // source pixel (internal extent)
}

// Geometric normal from depth: per axis the neighbour with the smaller linear
// depth step (no normal-map detail; performance profile).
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
  surface.z = z;
  surface.pixel = pixel;
  return surface;
}

fn gi_oct_encode(n: vec3f) -> vec2f {
  let p = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
  let folded = (1.0 - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  return select(p, folded, n.z < 0.0);
}

fn gi_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  return normalize(n);
}

// Surface of a D texel from the reconstruct cache (W7 A1): one load and one
// unprojection instead of gi_surface's five depth loads and unprojections.
// Position and depth are computed exactly as gi_surface does; the normal goes
// through an f32 octahedral encoding.
fn gi_surface_cached(texel: vec2i) -> GiSurface {
  var surface: GiSurface;
  let g = textureLoad(geometry_texture, texel, 0);
  if (g.x <= 0.0) {
    return surface;
  }
  let center = gi_pixel_position(gi_output_pixel(vec2u(texel)), g.x);
  let depth = gi_linear_depth(center);
  surface.valid = depth > 0.0;
  surface.position = center;
  surface.normal = gi_oct_decode(g.yz);
  surface.depth = depth;
  surface.z = g.x;
  surface.pixel = gi_output_pixel(vec2u(texel));
  return surface;
}

// World size of one internal pixel per metre of linear depth (W7 F2).
fn gi_pixel_angle() -> f32 {
  let a = gi_unproject(vec2f(0.5), 0.5);
  let b = gi_unproject(vec2f(0.5, 0.5 + 1.0 / f32(frame.size.y)), 0.5);
  return length(b - a) / max(gi_linear_depth(a), 1e-6);
}

// Spacing of neighbouring probes on this surface (W7 F2): 16 px at its depth,
// stretched by grazing view (capped at 4x). Camera motion shifts a tile's probe by
// up to this much, so history and prior matching tolerances scale with it.
fn gi_probe_footprint(surface: GiSurface) -> f32 {
  return gi_spacing_at(surface.position, surface.normal, surface.depth);
}

fn gi_spacing_at(position: vec3f, normal: vec3f, depth: f32) -> f32 {
  let v = normalize(frame.camera.xyz - position);
  let facing = max(abs(dot(normal, v)), 0.25);
  return f32(GI_PROBE_SPACING) * gi_pixel_angle() * depth / facing;
}

// Interleaved quarter (W6): every 2x2 block of tiles traces one of its tiles per
// frame and all four within four frames. W7 P1-2: the order inside a block
// is a diagonal-first permutation offset by a per-block hash, so the tiles traced in
// one frame no longer form a regular lattice and the error of fresh probes reads as
// noise instead of a 16 px checkerboard.
fn gi_block_subtile(block: vec2u, frame_phase: u32) -> vec2u {
  let k = (frame_phase + pcg((block.x * 73856093u) ^ (block.y * 19349663u))) & 3u;
  let sub = (0x2130u >> (k * 4u)) & 3u;
  return vec2u(sub & 1u, sub >> 1u);
}

fn gi_active_tile(slot: u32) -> vec2u {
  let local = slot % gi_batch_slots();
  let block = vec2u(local % frame.work.x, local / frame.work.x);
  return block * 2u + gi_block_subtile(block, gi_slot_phase(slot));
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

// W7 F6: fixed candidate pixel k of a tile (k = 0 is gi_probe_pixel's attempt 0).
const GI_PROBE_CANDIDATES: u32 = 4u;

fn gi_probe_candidate(tile: vec2u, k: u32) -> vec2i {
  let seed = tile.x * 7919u + tile.y * 104729u + k * 6311u;
  let local = select(vec2u(4u + pcg(seed) % 8u, 4u + pcg(seed + 1u) % 8u),
    vec2u(4u + pcg(seed + 2u) % 8u, 4u + pcg(seed + 3u) % 8u), k > 0u);
  return vec2i(min(tile * GI_PROBE_SPACING + local, frame.size.xy - vec2u(1u)));
}

// W7 F6: true when the 3x3 cross around pixel lies on one plane of the depth
// buffer. The depth buffer is rasterised with the TAA jitter (< 1 px), so a probe
// pixel within a pixel of a depth edge (a distant column 2-5 px wide, a rail)
// lands on the front surface on some frames and on the background on others: the
// probe alternates between two surfaces, loses its history every time and stays a
// noisy one-trace probe. Reverse-Z depth is affine in screen space on a plane, so
// its second difference is ~0 there and large across an edge.
fn gi_probe_interior(pixel: vec2i) -> bool {
  let z = gi_depth(pixel);
  if (z <= 0.0) {
    return false;
  }
  let tolerance = 0.02 * z + 1e-7;
  for (var axis = 0u; axis < 2u; axis++) {
    var along = vec2i(0);
    along[axis] = 1;
    let a = gi_depth(pixel + along);
    let b = gi_depth(pixel - along);
    if (a <= 0.0 || b <= 0.0 || abs(a + b - 2.0 * z) > tolerance) {
      return false;
    }
  }
  return true;
}

fn gi_probe_surface(tile: vec2u) -> GiSurface {
  // W7 F6: the first fixed candidate that is not within a pixel of a depth edge;
  // else the first candidate with depth. All candidates are fixed per tile, so a
  // static camera keeps tracing the same point and its history converges.
  var fallback = vec2i(-1);
  for (var k = 0u; k < GI_PROBE_CANDIDATES; k++) {
    let pixel = gi_probe_candidate(tile, k);
    if (gi_probe_interior(pixel)) {
      return gi_surface(pixel);
    }
    if (fallback.x < 0 && gi_depth(pixel) > 0.0) {
      fallback = pixel;
    }
  }
  var surface: GiSurface;
  if (fallback.x >= 0) {
    surface = gi_surface(fallback);
    if (surface.valid) {
      return surface;
    }
  }
  // Sky or invalid depth at every candidate: search the tile per trace.
  for (var attempt = 0u; attempt < 4u; attempt++) {
    surface = gi_surface(gi_probe_pixel(tile, attempt));
    if (surface.valid) {
      break;
    }
  }
  return surface;
}

// Current-view position of a world point in internal pixels (continuous); z = 0
// behind the camera.
fn gi_screen_pixel(p: vec3f) -> vec3f {
  let clip = frame.current_vp * vec4f(p, 1.0);
  if (clip.w <= 0.0) {
    return vec3f(0.0);
  }
  let uv = clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5;
  return vec3f(uv * vec2f(frame.size.xy), 1.0);
}

// W8: a probe of an earlier frame still lies on the visible surface at pixel: the
// depth-buffer surface there, or at one of its four neighbours (TAA jitter moves an
// edge by up to a pixel), is on the probe's plane. An occluder in front of the
// probe, or a disocclusion behind it, leaves the plane.
fn gi_probe_visible_at(position: vec3f, normal: vec3f, depth: f32, pixel: vec2i) -> bool {
  let limit = max(depth * 0.01 + 0.02, 0.1 * gi_spacing_at(position, normal, depth));
  for (var k = 0u; k < 5u; k++) {
    var p = pixel;
    if (k > 0u) {
      p[(k - 1u) >> 1u] += select(-1, 1, (k & 1u) == 1u);
    }
    if (any(p < vec2i(0)) || any(p >= vec2i(frame.size.xy))) {
      continue;
    }
    let z = gi_depth(p);
    if (z > 0.0 && abs(dot(gi_pixel_position(p, z) - position, normal)) <= limit) {
      return true;
    }
  }
  return false;
}

// W8: screen distance (internal pixels) from the centre of tile to where a probe of
// an earlier frame projects now, or -1 when the probe does not belong to tile: it
// projects into another tile, faces away, or its surface point is not visible.
fn gi_probe_claim(position: vec3f, normal: vec3f, tile: vec2u) -> f32 {
  let screen = gi_screen_pixel(position);
  if (screen.z <= 0.0 || any(screen.xy < vec2f(0.0)) || any(screen.xy >= vec2f(frame.size.xy))) {
    return -1.0;
  }
  let pixel = vec2i(floor(screen.xy));
  if (any(vec2u(pixel) / GI_PROBE_SPACING != tile)) {
    return -1.0;
  }
  let depth = gi_linear_depth(position);
  if (depth <= 0.0 || dot(normal, normalize(frame.camera.xyz - position)) <= 0.05) {
    return -1.0;
  }
  if (!gi_probe_visible_at(position, normal, depth, pixel)) {
    return -1.0;
  }
  return length(screen.xy - (vec2f(tile) + 0.5) * f32(GI_PROBE_SPACING));
}

// W8 side cache (after AMD GI-1.0's probe cache): a world-hashed table of thin-geometry
// probes (rails, rods, foliage, probes on depth edges), whose reprojection fails
// often. cache_store writes the latest trace of each thin probe into the slot of its
// cell (the most traced probe of the frame wins the slot); a tile without a kept
// probe takes a cached probe that projects into it and is visible there, so that
// probe resumes its own history at its own surface point. Entries expire after
// GI_CACHE_MAX_AGE frames without a trace.
const GI_CACHE_MAX_AGE: u32 = 240u;

fn gi_cache_slots() -> u32 {
  return frame.size.z * frame.size.w;
}

// Power-of-two world cell close to one probe spacing at this depth.
fn gi_cache_cell(depth: f32) -> f32 {
  let spacing = f32(GI_PROBE_SPACING) * gi_pixel_angle() * max(depth, 0.05);
  return exp2(ceil(log2(spacing)));
}

fn gi_cache_slot(cell: vec3i, size: f32, normal: vec3f) -> u32 {
  let a = abs(normal);
  var axis = 0u;
  if (a.y > a[axis]) {
    axis = 1u;
  }
  if (a.z > a[axis]) {
    axis = 2u;
  }
  let face = axis * 2u + select(0u, 1u, normal[axis] < 0.0);
  let level = u32(i32(round(log2(size))) + 64);
  let c = bitcast<vec3u>(cell);
  let h = pcg((c.x * 73856093u) ^ pcg((c.y * 19349663u) ^ pcg((c.z * 83492791u) ^ (level * 8u + face))));
  return h % gi_cache_slots();
}

fn gi_probe_cache_slot(probe: GiProbe) -> u32 {
  let size = gi_cache_cell(probe.position.w);
  return gi_cache_slot(vec3i(floor(probe.position.xyz / size)), size, probe.normal.xyz);
}

// Side cache claim ticket: more accumulated traces win, then the lane (never 0).
fn gi_cache_ticket(traces: f32, lane: u32) -> u32 {
  return (u32(clamp(traces, 0.0, 255.0)) << 16u) | (lane + 1u);
}

// W8: the probe tile keeps (probe_reproject). Probes of the previous grid lie in the
// tile they projected into then, so the candidates are the 3x3 tiles around where
// this tile's surface was in the previous frame.
fn gi_reprojected_probe(tile: vec2u) -> GiProbe {
  var anchor = vec2i(tile);
  var pixel = vec2i(min(tile * GI_PROBE_SPACING + vec2u(GI_PROBE_SPACING / 2u), frame.size.xy - vec2u(1u)));
  if (gi_depth(pixel) <= 0.0) {
    pixel = gi_probe_candidate(tile, 0u);
  }
  let z = gi_depth(pixel);
  if (z > 0.0) {
    let clip = frame.previous_vp * vec4f(gi_pixel_position(pixel, z), 1.0);
    if (clip.w > 0.0) {
      let uv = clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5;
      anchor = vec2i(floor(uv * vec2f(frame.size.xy) / f32(GI_PROBE_SPACING)));
    }
  }
  var best = -1;
  var best_distance = 3.0e38;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let c = anchor + vec2i(dx, dy);
      if (any(c < vec2i(0)) || any(c >= vec2i(frame.size.zw))) {
        continue;
      }
      let index = gi_probe_index(gi_raw_previous(), u32(c.y) * frame.size.z + u32(c.x));
      let position = probes[index].position;
      if (position.w <= 0.0) {
        continue;
      }
      let distance = gi_probe_claim(position.xyz, probes[index].normal.xyz, tile);
      if (distance >= 0.0 && distance < best_distance) {
        best_distance = distance;
        best = i32(index);
      }
    }
  }
  var probe: GiProbe;
  if (best >= 0) {
    probe = probes[u32(best)];
  } else {
    probe = gi_cached_probe(tile);
  }
  if (probe.position.w > 0.0) {
    // Linear depth in this view: tolerances and filters scale with it.
    probe.position.w = gi_linear_depth(probe.position.xyz);
  }
  return probe;
}

// W8: a side cache probe for a tile without a kept probe, looked up in the eight
// cells around the tile's new probe surface.
fn gi_cached_probe(tile: vec2u) -> GiProbe {
  var result: GiProbe;
  let surface = gi_probe_surface(tile);
  if (!surface.valid) {
    return result;
  }
  let size = gi_cache_cell(surface.depth);
  let base = vec3i(floor(surface.position / size - 0.5));
  var best = -1;
  var best_distance = 3.0e38;
  for (var corner = 0u; corner < 8u; corner++) {
    let cell = base + vec3i(i32(corner & 1u), i32((corner >> 1u) & 1u), i32(corner >> 2u));
    let index = gi_probe_index(GI_PROBES_CACHE, gi_cache_slot(cell, size, surface.normal));
    let position = probes[index].position;
    let normal = probes[index].normal;
    if (position.w <= 0.0 || ((frame.work.z - u32(normal.w)) & 0xffffffu) > GI_CACHE_MAX_AGE ||
        dot(normal.xyz, surface.normal) < 0.7) {
      continue;
    }
    let distance = gi_probe_claim(position.xyz, normal.xyz, tile);
    if (distance >= 0.0 && distance < best_distance) {
      best_distance = distance;
      best = i32(index);
    }
  }
  if (best >= 0) {
    result = probes[u32(best)];
  }
  return result;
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
  // P1: the screen trace runs the full screen (limited only by the world trace
  // distance); it hands over to the world only when it leaves the screen, runs out of
  // steps, or passes behind a surface.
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
  while (mip >= 0 && steps < GI_SCREEN_MARCH_STEPS) {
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
  // Thickness (GI_SCREEN_HIT_THICKNESS): a ray further behind the front surface passed behind it.
  if (ray_depth - surface_depth > GI_SCREEN_HIT_THICKNESS_BASE + surface_depth * GI_SCREEN_HIT_THICKNESS_SLOPE) {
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

// GI U1: radiance leaving a screen hit, read from last frame's opaque surface
// radiance (gi_radiance_capture) at the hit's reprojected position. The world is
// assumed static (last frame's camera, no object motion): a moved or newly visible
// surface fails the linear depth test against the captured texel and is rejected,
// as is a hit outside last frame's screen or a frame without a capture. w = 1 when
// the read is accepted. The radiance is the shaded surface toward last frame's
// camera; highlights were clamped at capture (giRadianceClampLuminance). A rejected hit is
// traced in the world like a ray that left the screen (hit_resolve, P1).
fn gi_screen_previous_radiance(position: vec3f) -> vec4f {
  if (frame.reserved.y < 0.5) {
    return vec4f(0.0);
  }
  let clip = frame.previous_vp * vec4f(position, 1.0);
  if (clip.w <= 0.0) {
    return vec4f(0.0);
  }
  let uv = clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5;
  if (any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0))) {
    return vec4f(0.0);
  }
  let size = vec2i(textureDimensions(radiance_history));
  let texel = textureLoad(radiance_history, min(vec2i(uv * vec2f(size)), size - vec2i(1)), 0);
  let expected = dot(position - frame.previous_camera.xyz, frame.previous_forward.xyz);
  let slack = GI_RADIANCE_DEPTH_SLACK + GI_RADIANCE_DEPTH_SLOPE * max(expected, 0.0);
  if (texel.a <= 0.0 || abs(texel.a - expected) > slack) {
    return vec4f(0.0);
  }
  return vec4f(texel.rgb, 1.0);
}

// World trace that ignores the receiver's own surface: a hit within two base voxels
// whose field gradient faces like the receiver (the unsigned field reaches up to half
// a voxel in front of it) restarts one voxel past it.
fn gi_world_trace_from_surface(start: vec3f, direction: vec3f, normal: vec3f, t_max: f32, seed: u32) -> GiTraceResult {
  let h = frame.previous_forward.w;
  var hit = gi_world_trace_continued(start, direction, t_max, seed);
  if (hit.status == GI_TRACE_HIT && hit.t < 2.0 * h &&
      dot(gi_world_normal(hit.level, start + direction * hit.t), normal) > 0.5) {
    let skip = hit.t + h;
    let first = hit;
    hit = gi_world_trace_continued(start + direction * skip, direction, max(t_max - skip, 0.0), seed);
    hit.t += skip;
    hit.steps += first.steps;
    hit.samples += first.samples;
    hit.restarts += first.restarts + 1u;
  }
  return hit;
}

// GI trace stats (diagnostics, off in production: GI_TRACE_STATS is a compile-time
// constant and the pipelines are only built with it on by giScreenTraceStats(true)).
// Tail of screen_work after the side cache claims: [0] traced rays, [1] steps,
// [2] samples, [3] restarts, [4..4+64) step histogram, [68..68+64) sample histogram.
const GI_TRACE_STATS: bool = ${traceStats ? "true" : "false"};
const GI_TRACE_STATS_BINS: u32 = 64u;

fn gi_trace_stats_base() -> u32 {
  return 1u + gi_ray_count() + frame.size.z * frame.size.w;
}

// c5f: compacted world-trace queue after the stats tail: [0..3) world_resolve
// dispatchWorkgroupsIndirect arguments (x grows with the queue, y = z = 1), [3] queue
// length, [4..4+count) ray indices of pending misses. screen_march (per workgroup) and
// hit_resolve (rejected hits) append; probe_setup clears it.
fn gi_miss_base() -> u32 {
  return gi_trace_stats_base() + 4u + 2u * GI_TRACE_STATS_BINS;
}

fn gi_miss_publish(first: u32, count: u32) {
  // Raise the indirect x to cover [0, first + count); only the reservation that
  // opens a new 64 lane group needs to.
  if (count > 0u && (first + count - 1u) / 64u != select(0xffffffffu, (first - 1u) / 64u, first > 0u)) {
    atomicMax(&screen_work[gi_miss_base()], (first + count + 63u) / 64u);
  }
}

fn gi_miss_push(index: u32) {
  let base = gi_miss_base();
  let k = atomicAdd(&screen_work[base + 3u], 1u);
  atomicStore(&screen_work[base + 4u + k], index);
  gi_miss_publish(k, 1u);
}

fn gi_trace_stats_record(hit: GiTraceResult) {
  if (!GI_TRACE_STATS) {
    return;
  }
  let base = gi_trace_stats_base();
  atomicAdd(&screen_work[base], 1u);
  atomicAdd(&screen_work[base + 1u], hit.steps);
  atomicAdd(&screen_work[base + 2u], hit.samples);
  atomicAdd(&screen_work[base + 3u], hit.restarts);
  atomicAdd(&screen_work[base + 4u + min(hit.steps, GI_TRACE_STATS_BINS - 1u)], 1u);
  atomicAdd(&screen_work[base + 4u + GI_TRACE_STATS_BINS + min(hit.samples, GI_TRACE_STATS_BINS - 1u)], 1u);
}

// rays[]: [0, count) per-ray result (radiance, GI_SCREEN_RAY_CLASS), [count, 2 count)
// the drawn direction and importance weight of the same ray (gi_drawn_ray).
// Pending ray state between screen_march and the resolve passes (rays[].w < 0):
// hit_resolve turns every pending hit into a result or, rejected, into a pending miss
// from the probe origin; world_resolve then resolves every pending miss. Readers after
// the resolve passes only see classes > 0.
const GI_RAY_PENDING_MISS: f32 = -1.0;
const GI_RAY_PENDING_HIT: f32 = -2.0;
// P1: step budget of the full-screen hierarchical trace (gi_screen_trace).
const GI_SCREEN_MARCH_STEPS: u32 = ${GI_SCREEN_MARCH_STEPS}u;

fn gi_ray_count() -> u32 {
  return gi_trace_slots() * GI_RAYS;
}

// screen_work word of side cache slot s (W8).
fn gi_cache_claim(slot: u32) -> u32 {
  return 1u + gi_ray_count() + slot;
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
  // Index of this tile's trace: it advances once per trace of the tile (W7 B4).
  let trace_index = f32((frame.work.z >> 1u) & 0xffffu);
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
  // R3 S5: the strata pdf mixes in half uniform (probe_setup), so a cell's pdf is at
  // least 0.5 / 36 and the weight at most 2; the floor states that bound instead of
  // 1e-6 (weight up to 2.8e4), so a degenerate pdf cannot become a firefly.
  return vec4f(direction, 1.0 / max(36.0 * gi_strata_pdf(setup, row * 6u + column), 0.5));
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
  if (gi_finite(radiance)) {
    rays[index] = vec4f(radiance, ray_class);
    return;
  }
  // R3 S5: a non-finite radiance is culled, not counted black: the ray keeps its class
  // but its drawn weight becomes 0, so project leaves it out of every estimator.
  rays[index] = vec4f(0.0, 0.0, 0.0, ray_class);
  rays[gi_ray_count() + index].w = 0.0;
}

// W8: this frame's raw grid from the previous one (gi_reprojected_probe); one lane
// per tile. A tile without a kept or cached probe is empty until it is traced.
@compute @workgroup_size(64)
fn probe_reproject(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= gi_cache_slots()) {
    return;
  }
  // Side cache claims of this frame start empty (project, cache_store).
  atomicStore(&screen_work[gi_cache_claim(id.x)], 0u);
  var probe: GiProbe;
  if (frame.work.w != 0u) {
    probe = gi_reprojected_probe(vec2u(id.x % frame.size.z, id.x / frame.size.z));
  }
  probes[gi_probe_index(gi_raw(), id.x)] = probe;
}

@compute @workgroup_size(64)
fn probe_setup(@builtin(global_invocation_id) id: vec3u) {
  if (id.x == 0u) {
    atomicStore(&screen_work[0], 0u);
  }
  // GI trace stats: per-frame counters (diagnostics only), cleared before world_resolve.
  if (GI_TRACE_STATS && id.x < 4u + 2u * GI_TRACE_STATS_BINS) {
    atomicStore(&screen_work[gi_trace_stats_base() + id.x], 0u);
  }
  // c5f miss queue header: indirect (0, 1, 1) and length 0.
  if (id.x < 4u) {
    atomicStore(&screen_work[gi_miss_base() + id.x], select(0u, 1u, id.x == 1u || id.x == 2u));
  }
  if (id.x >= gi_trace_slots()) {
    return;
  }
  let tile = gi_active_tile(id.x);
  var surface: GiSurface;
  var kind = 0.0;
  var kept: GiProbe;
  if (all(tile < frame.size.zw)) {
    kept = probes[gi_probe_index(gi_raw(), tile.y * frame.size.z + tile.x)];
    if (kept.position.w > 0.0) {
      // W8: the tile's kept probe is traced again at its own surface point.
      surface.valid = true;
      surface.position = kept.position.xyz;
      surface.normal = kept.normal.xyz;
      surface.depth = kept.position.w;
      kind = GI_SETUP_KEPT;
    } else {
      surface = gi_probe_surface(tile);
      if (surface.valid) {
        // Thin geometry (W8 side cache): the probe pixel is on a depth edge or
        // among unstable foliage depth.
        let thin = !gi_probe_interior(surface.pixel) || gi_foliage(surface.pixel) > 0.0;
        kind = select(GI_SETUP_NEW, GI_SETUP_NEW_THIN, thin);
      }
    }
  }
  let setup = gi_setup_index(id.x);
  probes[setup].position = vec4f(surface.position, surface.depth);
  probes[setup].normal = vec4f(surface.normal, kind);
  // Strata pdf (W6 S4b): half uniform, half "radiance x cos" of the kept probe (the
  // same surface point), evaluated at each cell centre; uniform for a new probe.
  var guide: array<f32, 36>;
  var total = 0.0;
  if (kind == GI_SETUP_KEPT && kept.sh[0].w >= 1.0) {
    let basis = gi_basis(surface.normal);
    for (var k = 0u; k < 36u; k++) {
      let uv = (vec2f(f32(k / 6u), f32(k % 6u)) + 0.5) / 6.0;
      let z = 1.0 - uv.x;
      let r = sqrt(max(0.0, 1.0 - z * z));
      let d = basis * vec3f(r * cos(TAU * uv.y), r * sin(TAU * uv.y), z);
      let y = sh_basis(d);
      var radiance = vec3f(0.0);
      for (var i = 0u; i < 9u; i++) {
        radiance += kept.sh[i].xyz * y[i];
      }
      guide[k] = max(dot(radiance, vec3f(0.2126, 0.7152, 0.0722)), 0.0) * z;
      total += guide[k];
    }
  }
  for (var k = 0u; k < 36u; k++) {
    let p = select(1.0 / 36.0, 0.5 / 36.0 + 0.5 * guide[k] / total, total > 1e-8);
    probes[setup].sh[k / 4u][k % 4u] = p;
  }
}

var<workgroup> gi_wg_hits: atomic<u32>;
var<workgroup> gi_wg_hit_base: u32;
var<workgroup> gi_wg_misses: atomic<u32>;
var<workgroup> gi_wg_miss_base: u32;

@compute @workgroup_size(64)
fn screen_march(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  var hit = false;
  var local_hit = 0u;
  var miss = false;
  var local_miss = 0u;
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
      } else {
        miss = true;
        local_miss = atomicAdd(&gi_wg_misses, 1u);
      }
    } else {
      rays[id.x] = vec4f(0.0);
    }
  }
  // One global reservation per workgroup keeps both queues in dispatch order.
  workgroupBarrier();
  if (lane == 0u) {
    gi_wg_hit_base = atomicAdd(&screen_work[0], atomicLoad(&gi_wg_hits));
    let misses = atomicLoad(&gi_wg_misses);
    let first = atomicAdd(&screen_work[gi_miss_base() + 3u], misses);
    gi_wg_miss_base = first;
    gi_miss_publish(first, misses);
  }
  workgroupBarrier();
  if (hit) {
    atomicStore(&screen_work[1u + gi_wg_hit_base + local_hit], id.x);
  }
  if (miss) {
    atomicStore(&screen_work[gi_miss_base() + 4u + gi_wg_miss_base + local_miss], id.x);
  }
}

@compute @workgroup_size(64)
fn world_resolve(@builtin(global_invocation_id) gid: vec3u) {
  // c5f: one lane per queued pending miss (indirect dispatch over the compacted queue).
  let base = gi_miss_base();
  if (gid.x >= atomicLoad(&screen_work[base + 3u])) {
    return;
  }
  let ray = atomicLoad(&screen_work[base + 4u + gid.x]);
  let pending = rays[ray];
  if (pending.w != GI_RAY_PENDING_MISS) {
    return;
  }
  let id = vec3u(ray, 0u, 0u);
  let probe = gi_probe_ray(id.x);
  let seed = gi_ray_seed(id.x);
  // Continue in the world from the screen end point; near the receiver the
  // origin keeps the 1.5 voxel normal offset of the conservative store.
  let h = frame.previous_forward.w;
  let lift = 1.5 * h * (1.0 - saturate(pending.x / (3.0 * h)));
  let start = probe.origin + probe.direction * pending.x + probe.normal * lift;
  let world = gi_world_trace_from_surface(start, probe.direction, probe.normal, frame.forward.w, seed);
  gi_trace_stats_record(world);
  let end = start + probe.direction * world.t;
  if (world.status == GI_TRACE_HIT) {
    // P2-3 (design 5.4): the hit point lit by last frame's radiance, depth-validated
    // against the captured texel; rejected hits stay dark until the P3 cache. The trace
    // stops up to ~1.5 voxels short of the surface, more than the depth slack, so the
    // point is first moved onto it along the field gradient (the field is a lower bound:
    // the moved point stays on the near side).
    var surface = end;
    let towards = gi_world_normal(world.level, end);
    let field = gi_world_sample(world.level, end);
    if (field.status == GI_SAMPLE_OK && dot(towards, towards) > 0.0) {
      surface = end - towards * field.d;
    }
    let previous = gi_screen_previous_radiance(surface);
    if (previous.w > 0.0) {
      gi_store_ray(id.x, previous.rgb, ${GI_SCREEN_RAY_CLASS.worldHit}.0);
      return;
    }
    // Off last frame's screen: dark until the P3 cache (design 5.4). No fallback to the
    // brick cache: the field carries no albedo, and the cache's irradiance as a white
    // surface's radiance over-lit dark occluders (an off-screen 0.3 albedo canopy let 0.67
    // of the sky through, reference 0.35); its incident radiance along the ray is what
    // arrives from behind the surface.
    gi_store_ray(id.x, vec3f(0.0), ${GI_SCREEN_RAY_CLASS.worldUnlit}.0);
    return;
  }
  if (world.status == GI_TRACE_EXHAUSTED) {
    // Step budget exhausted among surfaces (W6: not the sky). GI world V4: the brick
    // radiance cache at the end point, with its sky visibility; before any entry
    // there is resolved (cold start), last frame's radiance at the end point or 0.
    let cached = gi_world_cache_sample(end, probe.direction);
    if (cached.valid) {
      gi_store_ray(id.x, cached.radiance, ${GI_SCREEN_RAY_CLASS.worldCached}.0 + 0.25 * cached.sky);
      return;
    }
    let nearest = gi_screen_previous_radiance(end);
    gi_store_ray(id.x, select(vec3f(0.0), nearest.rgb, nearest.w > 0.0), ${GI_SCREEN_RAY_CLASS.worldNearest}.0);
    return;
  }
  // Miss: the ray left the captured world. A pending brick is no outcome (the trace
  // goes on one level coarser, and a pending coarsest brick ends it EXHAUSTED above),
  // so a brick not composed yet never reads the sky.
  gi_store_ray(id.x, gi_environment(end, probe.direction), ${GI_SCREEN_RAY_CLASS.environmentMiss}.0);
}

@compute @workgroup_size(64)
fn hit_resolve(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= atomicLoad(&screen_work[0])) {
    return;
  }
  let index = atomicLoad(&screen_work[1u + id.x]);
  let pending = rays[index];
  let pixel = vec2i(i32(pending.y), i32(pending.z));
  let hit_surface = gi_surface(pixel);
  // GI U1: last frame's shaded radiance of the hit surface.
  let previous = gi_screen_previous_radiance(hit_surface.position);
  if (previous.w > 0.0) {
    gi_store_ray(index, previous.rgb, ${GI_SCREEN_RAY_CLASS.screenRadiance}.0);
    return;
  }
  // P1: a rejected hit (no captured frame, off last frame's screen, another surface
  // there) is traced in the world from the probe origin, like a ray that left the
  // screen at once; world_resolve runs after this pass.
  rays[index] = vec4f(0.0, 0.0, 0.0, GI_RAY_PENDING_MISS);
  gi_miss_push(index);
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

// E/pi: the cosine convolution constants already include 1/pi. l2 scales the
// quadratic band (W7 B3: damped for probes with few accumulated traces).
fn sh_irradiance(probe: GiProbe, n: vec3f, l2: f32) -> vec3f {
  let basis = sh_basis(n);
  var value = probe.sh[0].xyz * basis[0];
  for (var i = 1u; i < 9u; i++) {
    value += probe.sh[i].xyz * basis[i] * select(0.25 * l2, 2.0 / 3.0, i < 4u);
  }
  return max(value, vec3f(0.0));
}

// W7 F7: probe history cap in traces at this linear depth. A distant probe covers
// a large wall area (0.35 m per 16 px at 20 m, more at grazing view) and moves
// little on screen, so a longer history costs little lag and averages the noise
// that the 8-trace cap left visible there: x1 up to 8 m, x3 from 24 m. Only the
// normal cap is extended; the shortened cap of a lighting event (W6 S6) is kept.
const GI_FAR_HISTORY_NEAR: f32 = 8.0;
const GI_FAR_HISTORY_FAR: f32 = 24.0;
const GI_FAR_HISTORY_SCALE: f32 = 3.0;

fn gi_history_cap(depth: f32) -> f32 {
  let cap = max(frame.reserved.x, 1.0);
  if (cap < f32(${GI_SCREEN_PROBE_HISTORY})) {
    return cap;
  }
  let far = saturate((depth - GI_FAR_HISTORY_NEAR) / (GI_FAR_HISTORY_FAR - GI_FAR_HISTORY_NEAR));
  return round(cap * mix(1.0, GI_FAR_HISTORY_SCALE, far));
}

// Probe stabilisation (W7 B1-B3): weight of a probe by its
// accumulated traces. Settled probes (and every probe of a static view) are 1.
fn gi_probe_reliability(probe: GiProbe) -> f32 {
  let cap = max(frame.reserved.x, 1.0);
  return clamp(probe.sh[0].w / cap, 1.0 / cap, 1.0);
}

// Prior of a new probe (W7 B2), from last frame's filtered grid around the surface
// point: the 3x3 tiles around where the point was in the previous view (W8: every
// probe of a grid lies in the tile it projected into in that frame).
// No prior when no probe matches (W7 P0-3: the world clipmap is not a prior; its
// bricks entering with camera motion are themselves unconverged or pending).
// sh[0].w of the result is the averaged trace count, sh[1].w its sky visibility,
// sh[4].w / sh[5].w its luminance moments.
const GI_PRIOR_TRACES: f32 = 2.0;

struct GiProbePrior {
  sh: array<vec4f, 9>,
  strength: f32,
}

fn gi_probe_prior(surface: GiSurface) -> GiProbePrior {
  var prior: GiProbePrior;
  let cap = max(frame.reserved.x, 1.0);
  let clip = frame.previous_vp * vec4f(surface.position, 1.0);
  if (clip.w <= 0.0) {
    return prior;
  }
  // W7 F2: tolerances follow the probe spacing on this surface.
  let footprint = gi_probe_footprint(surface);
  let scale = max(surface.depth * 0.02 + 0.02, 0.5 * footprint);
  let plane_limit = max(surface.depth * 0.02 + 0.02, 0.1 * footprint);
  let uv = clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5;
  let anchor = vec2i(floor(uv * vec2f(frame.size.xy) / f32(GI_PROBE_SPACING)));
  var total = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let c = anchor + vec2i(dx, dy);
      if (any(c < vec2i(0)) || any(c >= vec2i(frame.size.zw))) {
        continue;
      }
      let other = probes[gi_probe_index(GI_PROBES_FAR, u32(c.y) * frame.size.z + u32(c.x))];
      if (other.position.w <= 0.0) {
        continue;
      }
      let delta = other.position.xyz - surface.position;
      let plane = abs(dot(delta, surface.normal));
      let lateral = length(delta - surface.normal * dot(delta, surface.normal));
      if (dot(other.normal.xyz, surface.normal) < 0.8 || plane > plane_limit || lateral > 3.0 * scale) {
        continue;
      }
      let w = saturate(other.sh[0].w / cap) * exp(-lateral / scale);
      for (var i = 0u; i < 9u; i++) {
        prior.sh[i] += other.sh[i] * w;
      }
      total += w;
    }
  }
  if (total > 1e-3) {
    for (var i = 0u; i < 9u; i++) {
      prior.sh[i] /= total;
    }
    // At most cap - 1 traces: after a lighting event (cap 2) the prior must not
    // hold the old lighting longer than a probe history would (W6 S6).
    prior.strength = min(min(GI_PRIOR_TRACES, cap - 1.0), prior.sh[0].w) * saturate(total);
  }
  return prior;
}

@compute @workgroup_size(64)
fn project(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= gi_trace_slots()) {
    return;
  }
  let tile = gi_active_tile(id.x);
  if (any(tile >= frame.size.zw)) {
    return;
  }
  var probe: GiProbe;
  let setup = probes[gi_setup_index(id.x)];
  let kind = setup.normal.w;
  var surface: GiSurface;
  surface.valid = kind > 0.5;
  surface.position = setup.position.xyz;
  surface.normal = setup.normal.xyz;
  surface.depth = setup.position.w;
  var valid = surface.valid;
  var cached = 0u;
  for (var ray = 0u; ray < GI_RAYS; ray++) {
    let sample = rays[id.x * GI_RAYS + ray];
    valid = valid && sample.w > 0.0;
    cached += select(0u, 1u, gi_ray_class(sample.w) == ${GI_SCREEN_RAY_CLASS.worldCached}.0);
  }
  let slot = tile.y * frame.size.z + tile.x;
  // W8: history is the kept probe (probe_reproject): the same surface point, traced
  // again. A new probe has no history; it takes the neighbours' prior.
  let kept = kind == GI_SETUP_KEPT;
  var previous: GiProbe;
  if (kept) {
    previous = probes[gi_probe_index(gi_raw(), slot)];
  }
  if (valid) {
    let n = surface.normal;
    probe.position = vec4f(surface.position, surface.depth);
    probe.normal = vec4f(n, f32(frame.work.z & 0xffffffu));
    var prior: GiProbePrior;
    if (!kept && frame.work.w != 0u) {
      prior = gi_probe_prior(surface);
    }
    // Importance weights 1 / (36 pdf) (W6 S4b): the ray mean and every sum below are
    // estimators of hemisphere integrals with the trace's strata pdf.
    // R3 S5: culled rays (weight 0, gi_store_ray) leave the sample count.
    var samples = 0.0;
    for (var ray = 0u; ray < GI_RAYS; ray++) {
      samples += select(0.0, 1.0, gi_drawn_ray(id.x * GI_RAYS + ray).w > 0.0);
    }
    samples = max(samples, 1.0);
    var mean = vec3f(0.0);
    for (var ray = 0u; ray < GI_RAYS; ray++) {
      let sample = rays[id.x * GI_RAYS + ray];
      mean += sample.xyz * gi_drawn_ray(id.x * GI_RAYS + ray).w / samples;
    }
    // GI world V4: every ray has an outcome (a pending brick is traced one level
    // coarser), so no ray is replaced and every ray counts towards the visibility.
    var sky = 0.0;
    var cosine = 0.0;
    for (var ray = 0u; ray < GI_RAYS; ray++) {
      let sample = rays[id.x * GI_RAYS + ray];
      let drawn = gi_drawn_ray(id.x * GI_RAYS + ray);
      let d = drawn.xyz;
      let up = sh_basis(d);
      let down = sh_basis(d - 2.0 * dot(d, n) * n);
      for (var i = 0u; i < 9u; i++) {
        probe.sh[i] += vec4f((sample.xyz * up[i] + mean * down[i]) * (TAU / samples * drawn.w), 0.0);
      }
      // Cosine-weighted visibility = sum(w cos v) / sum(w cos); a cached ray brings
      // the sky visibility of its brick.
      let c = max(dot(d, n), 0.0) * drawn.w;
      cosine += c;
      sky += c * gi_ray_sky(sample.w);
    }
    var visibility = sky / max(cosine, 1e-6);
    // GI world V4: this trace (before any history) is a brick radiance cache sample
    // at the probe: L1 SH (c00, c1 along x, y, z = basis 3, 1, 2) and its visibility.
    gi_world_cache_add(surface.position,
      array<vec3f, 4>(probe.sh[0].xyz, probe.sh[3].xyz, probe.sh[1].xyz, probe.sh[2].xyz), visibility);
    // W8: luminance of this trace's irradiance along the normal; its first two
    // moments over the history give the probe's own noise (temporal variance clip).
    let luminance = gi_screen_luminance(sh_irradiance(probe, n, 1.0));
    var moment = vec2f(luminance, luminance * luminance);
    var count = 1.0;
    if (kept && previous.sh[0].w >= 1.0) {
      // History cap in traces: GI_SCREEN_PROBE_HISTORY, shorter after a lighting event
      // (W6 S6), longer for distant probes (W7 F7). Reliability, confidence and L2
      // damping keep the normal cap: a probe at 8 traces counts as settled.
      count = min(previous.sh[0].w + 1.0, gi_history_cap(surface.depth));
      let alpha = 1.0 / count;
      for (var i = 0u; i < 9u; i++) {
        probe.sh[i] = vec4f(mix(previous.sh[i].xyz, probe.sh[i].xyz, alpha), 0.0);
      }
      visibility = mix(previous.sh[1].w, visibility, alpha);
      moment = mix(vec2f(previous.sh[4].w, previous.sh[5].w), moment, alpha);
    } else if (prior.strength > 0.0) {
      // The prior fades out like any history (1 / count).
      count = prior.strength + 1.0;
      let alpha = 1.0 / count;
      for (var i = 0u; i < 9u; i++) {
        probe.sh[i] = vec4f(mix(prior.sh[i].xyz, probe.sh[i].xyz, alpha), 0.0);
      }
      visibility = mix(prior.sh[1].w, visibility, alpha);
      moment = mix(vec2f(prior.sh[4].w, prior.sh[5].w), moment, alpha);
    }
    probe.sh[0].w = count;
    probe.sh[1].w = visibility;
    // Diagnostics (gi-cached-rays): share of this trace's rays read from the brick cache.
    probe.sh[2].w = f32(cached) / f32(GI_RAYS);
    // W8: thin-geometry probes keep their class while they are kept.
    let thin = kind == GI_SETUP_NEW_THIN || (kept && previous.sh[3].w > 0.5);
    probe.sh[3].w = select(0.0, 1.0, thin);
    probe.sh[4].w = moment.x;
    probe.sh[5].w = max(moment.y, moment.x * moment.x);
    if (thin) {
      atomicMax(&screen_work[gi_cache_claim(gi_probe_cache_slot(probe))], gi_cache_ticket(count, id.x));
    }
  } else if (kept) {
    // W8: a kept probe whose trace failed this frame (no resolved ray) keeps its
    // history rather than leaving the tile empty.
    probe = previous;
  }
  probes[gi_probe_index(gi_raw(), slot)] = probe;
}

// W8: thin-geometry probes traced this frame enter the side cache; the most traced
// probe of each slot (project's claim) is written.
@compute @workgroup_size(64)
fn cache_store(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= gi_trace_slots()) {
    return;
  }
  let tile = gi_active_tile(id.x);
  if (any(tile >= frame.size.zw)) {
    return;
  }
  let probe = probes[gi_probe_index(gi_raw(), tile.y * frame.size.z + tile.x)];
  if (probe.position.w <= 0.0 || probe.sh[3].w <= 0.5 || u32(probe.normal.w) != (frame.work.z & 0xffffffu)) {
    return;
  }
  let slot = gi_probe_cache_slot(probe);
  if (atomicLoad(&screen_work[gi_cache_claim(slot)]) == gi_cache_ticket(probe.sh[0].w, id.x)) {
    probes[gi_probe_index(GI_PROBES_CACHE, slot)] = probe;
  }
}

// W8: probes lie at their own surface points (reprojected grid), so the filter also
// weights by the lateral distance to the neighbour against the tap step on this
// surface: a neighbour reprojected next to the centre probe weighs more than one
// pushed a step away.
fn gi_probes_compatible(a: GiProbe, b: GiProbe, stride: f32) -> f32 {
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
  let lateral = length(delta - a.normal.xyz * dot(delta, a.normal.xyz)) /
    max(1.5 * stride * gi_spacing_at(a.position.xyz, a.normal.xyz, a.position.w), 1e-4);
  return normal_weight * exp(-plane * (4.0 / max(a.position.w, 1.0)) * 8.0) * exp(-lateral * lateral);
}

fn gi_probe_luminance(probe: GiProbe) -> f32 {
  return max(gi_screen_luminance(probe.sh[0].xyz), 0.0);
}

fn gi_karis(luminance: f32, reference: f32) -> f32 {
  return 1.0 / (1.0 + luminance / max(reference, 1e-8));
}

fn gi_spatial_filter(id: vec2u, stride: i32, from_region: u32, to_region: u32) {
  if (any(id >= frame.size.zw)) {
    return;
  }
  let slot = id.y * frame.size.z + id.x;
  var probe = probes[gi_probe_index(from_region, slot)];
  let origin = probe;
  if (probe.position.w > 0.0) {
    // W7 B1: weights scaled by accumulated traces, so a fresh probe leans on its
    // settled neighbours and does not spread its own noise (1 when settled).
    let own = gi_probe_reliability(origin);
    // W7 F1: Karis-style weight 1 / (1 + L / mean) against the mean luminance of
    // the compatible neighbourhood, so a probe far brighter than its neighbours
    // (a ray into sunlight) is damped instead of spread.
    var luminance_sum = gi_probe_luminance(origin) * own;
    var luminance_weight = own;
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
        let weight = gi_probes_compatible(origin, other, f32(stride)) * gi_probe_reliability(other);
        if (weight > 1e-3) {
          luminance_sum += gi_probe_luminance(other) * weight;
          luminance_weight += weight;
        }
      }
    }
    let reference = luminance_sum / max(luminance_weight, 1e-6);
    let own_weight = own * gi_karis(gi_probe_luminance(origin), reference);
    for (var i = 0u; i < 9u; i++) {
      probe.sh[i] = origin.sh[i] * own_weight;
    }
    var total = own_weight;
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
        let geometric = gi_probes_compatible(origin, other, f32(stride)) * gi_probe_reliability(other);
        if (geometric > 1e-3) {
          let weight = geometric * gi_karis(gi_probe_luminance(other), reference);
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
    if (to_region == GI_PROBES_FAR) {
      // W8: reconstruct weights probes by where they project in this view, and by
      // their own accumulated traces.
      let screen = gi_screen_pixel(origin.position.xyz);
      probe.sh[6].w = screen.x;
      probe.sh[7].w = screen.y;
      probe.sh[8].w = origin.sh[0].w;
    }
  }
  probes[gi_probe_index(to_region, slot)] = probe;
}

@compute @workgroup_size(64)
fn filter_near(@builtin(global_invocation_id) id: vec3u) {
  gi_spatial_filter(vec2u(id.x % frame.size.z, id.x / frame.size.z), 1, gi_raw(), GI_PROBES_NEAR);
}

@compute @workgroup_size(64)
fn filter_far(@builtin(global_invocation_id) id: vec3u) {
  // Step 2 only reaches probes of the same interleave phase (W6); step 3 crosses
  // phases and, after the step-1 pass, still covers every offset up to 4 (W7 P1-1).
  gi_spatial_filter(vec2u(id.x % frame.size.z, id.x / frame.size.z), 3, GI_PROBES_NEAR, GI_PROBES_FAR);
}

fn gi_surface_weight(probe: GiProbe, surface: GiSurface, foliage: f32) -> f32 {
  let delta = probe.position.xyz - surface.position;
  let a = dot(delta, surface.normal);
  let b = dot(delta, probe.normal.xyz);
  let inv = 1.0 / max(surface.depth, 0.1);
  let facing = max(dot(probe.normal.xyz, surface.normal) * 0.5 + 0.5, 0.0);
  // W7 V1: on foliage the plane distances follow the noisy normals as well.
  let plane = (a * a + b * b) * mix(1.0, 0.25, foliage);
  return exp(-plane * inv * inv * 7000.0) * mix(facing * facing, 1.0, foliage);
}

// W7 V1: share of unstable geometry around an output texel, 0 (planes, single
// silhouettes) to 1 (alpha-tested foliage): the fraction of 3x3 samples at a
// 2 px stride whose depth cross is not on one plane, above a silhouette's share.
// Depth-reconstructed normals there change every frame with the TAA jitter.
fn gi_foliage(pixel: vec2i) -> f32 {
  var counted = 0.0;
  var unstable = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let p = pixel + vec2i(dx, dy) * 2;
      if (gi_depth(p) <= 0.0) {
        continue;
      }
      counted += 1.0;
      unstable += select(1.0, 0.0, gi_probe_interior(p));
    }
  }
  return saturate((unstable / max(counted, 1.0) - 0.4) / 0.4);
}

// Reconstruct geometry cache a (W7 A2, V1, W8): 16 x expected relative D noise
// (0..255, gi_noise_*) + 2 x foliage level (0..7) + probe confidence (0..1).
const GI_NOISE_RANGE: f32 = 4.0;

fn gi_pack_geometry(confidence: f32, foliage: f32, noise: f32) -> f32 {
  let quantized = round(saturate(noise / GI_NOISE_RANGE) * 255.0);
  return 16.0 * quantized + 2.0 * round(saturate(foliage) * 7.0) + saturate(confidence);
}

fn gi_geometry_low(a: f32) -> f32 {
  return a - 16.0 * floor(a / 16.0);
}

fn gi_geometry_noise(a: f32) -> f32 {
  return floor(a / 16.0) / 255.0 * GI_NOISE_RANGE;
}

fn gi_geometry_foliage(a: f32) -> f32 {
  return floor(gi_geometry_low(a) * 0.5) / 7.0;
}

fn gi_geometry_confidence(a: f32) -> f32 {
  let low = gi_geometry_low(a);
  return low - 2.0 * floor(low * 0.5);
}

// W8: relative noise (std / mean) of a probe's irradiance estimate: the spread of its
// trace luminance over the history, over the square root of the traces averaged.
fn gi_probe_noise(probe: GiProbe, traced: f32) -> f32 {
  let mean = max(probe.sh[4].w, 1e-6);
  let deviation = sqrt(max(probe.sh[5].w - mean * mean, 0.0));
  return deviation / mean / sqrt(max(traced, 1.0));
}

// W8: screen-distance weight of a probe for a pixel. sigma is in probe spacings;
// the probe position is the far-filtered copy's (sh[6].w, sh[7].w).
fn gi_screen_weight(probe: GiProbe, pixel: vec2i, sigma: f32) -> f32 {
  let offset = (vec2f(probe.sh[6].w, probe.sh[7].w) - (vec2f(pixel) + 0.5)) / (sigma * f32(GI_PROBE_SPACING));
  return exp(-0.5 * dot(offset, offset));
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
    textureStore(geometry_output, vec2i(id.xy), vec4f(0.0));
    return;
  }
  // W8: the 2x2 tiles nearest the pixel (inner ring), then the 4x4 around them.
  // Probes are weighted by where they project now (gi_screen_weight), not by
  // their tile: a reprojected probe lies anywhere in its tile.
  let position = (vec2f(pixel) + 0.5) / f32(GI_PROBE_SPACING) - 0.5;
  let base = vec2i(floor(position));
  let cap = max(frame.reserved.x, 1.0);
  let foliage = gi_foliage(pixel);
  var total = 0.0;
  var light = vec3f(0.0);
  var sky = 0.0;
  // Probe confidence of this texel (W7 A2): accumulated traces / cap of the
  // plane-compatible raw probes of the inner ring, bilinear weighted. Probes
  // placed this frame carry 1-3 traces; settled probes are at the cap.
  var traces = 0.0;
  var traces_total = 0.0;
  var normaliser = 0.0;
  // W8: expected relative noise of this texel's D (temporal variance clip).
  var noise = 0.0;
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
        let probe = probes[gi_probe_index(GI_PROBES_FAR, slot)];
        if (probe.position.w <= 0.0) {
          continue;
        }
        // Own accumulated traces of this probe (the filtered copy averages sh[0].w).
        let traced = min(probe.sh[8].w, cap);
        var spatial = gi_screen_weight(probe, pixel, 0.5);
        if (ring == 0u) {
          let delta = probe.position.xyz - surface.position;
          if (dot(probe.normal.xyz, surface.normal) > 0.8 && abs(dot(delta, surface.normal)) < surface.depth * 0.02 + 0.02) {
            let w = max(spatial, 0.001);
            traces += traced * w;
            traces_total += w;
          }
        }
        if (ring == 1u) {
          spatial = wanted * max(gi_screen_weight(probe, pixel, 1.0), 0.02) * 0.5;
        }
        let weight = max(spatial, 0.001) * gi_surface_weight(probe, surface, foliage);
        // W7 P1-1: among the probes that support this texel, settled ones outweigh
        // fresh ones (probes of the four interleave phases differ in age while the
        // camera moves). Support (total) keeps the unweighted sum.
        let reliability = max(traced / cap, 1.0 / cap);
        // W7 B3: the quadratic band of a probe with few traces is mostly noise.
        let l2 = saturate((traced / cap - 0.125) / 0.375);
        // W7 V1: foliage takes half of the opposite-side irradiance (thin
        // two-sided leaves, cf. Lumen's two-sided foliage), so the noisy normal
        // moves it less.
        var irradiance = sh_irradiance(probe, surface.normal, l2 * (1.0 - foliage));
        if (foliage > 0.0) {
          irradiance = mix(irradiance, sh_irradiance(probe, -surface.normal, 0.0), 0.5 * foliage);
        }
        light += irradiance * weight * reliability;
        sky += probe.sh[1].w * weight * reliability;
        noise += gi_probe_noise(probe, traced) * weight * reliability;
        normaliser += weight * reliability;
        total += weight;
      }
    }
  }
  // No plane-compatible probe (edges, contacts): confidence 1 keeps the
  // unstabilised temporal behaviour there.
  let confidence = select(1.0, saturate(traces / (traces_total * cap)), traces_total > 1e-4);
  // a: 1 + sky visibility for probe support, 0.5 for the world fallback (no
  // visibility estimate), 0 unsupported.
  // W7 V2: no plane-compatible probe (alpha-tested leaves a few cm in front of the
  // surface they cover, thin geometry): before the world fallback, the probes of
  // the 4x4 neighbourhood weighted by world distance only (Gaussian over three
  // probe spacings on this surface + 5 cm, cut at twice that). The world clipmap is coarse and nearly black at MASK
  // foliage (coverage from winner fragments), and a leaf pixel switching between
  // probe support and the fallback with the TAA jitter flickered every frame
  // (Sponza vines). Distance keeps it from borrowing across depth edges.
  if (total < 0.05) {
    let reach = 3.0 * f32(GI_PROBE_SPACING) * gi_pixel_angle() * surface.depth + 0.05;
    var near_light = vec3f(0.0);
    var near_sky = 0.0;
    var near_noise = 0.0;
    var near_weight = 0.0;
    for (var dy = -1; dy <= 2; dy++) {
      for (var dx = -1; dx <= 2; dx++) {
        let c = base + vec2i(dx, dy);
        if (any(c < vec2i(0)) || any(c >= vec2i(frame.size.zw))) {
          continue;
        }
        let slot = u32(c.y) * frame.size.z + u32(c.x);
        let probe = probes[gi_probe_index(GI_PROBES_FAR, slot)];
        if (probe.position.w <= 0.0) {
          continue;
        }
        let distance = length(probe.position.xyz - surface.position) / reach;
        if (distance >= 2.0) {
          continue;
        }
        let traced = min(probe.sh[8].w, cap);
        let w = exp(-distance * distance) * max(traced / cap, 1.0 / cap);
        let irradiance = mix(sh_irradiance(probe, surface.normal, 0.0), sh_irradiance(probe, -surface.normal, 0.0), 0.25);
        near_light += irradiance * w;
        near_sky += probe.sh[1].w * w;
        near_noise += gi_probe_noise(probe, traced) * w;
        near_weight += w;
      }
    }
    if (near_weight > 1e-4) {
      light = near_light;
      sky = near_sky;
      noise = near_noise;
      normaliser = near_weight;
      total = 0.05;
    }
  }
  // World fallback texels (and no support) report the widest expected noise.
  let relative_noise = select(GI_NOISE_RANGE, noise / max(normaliser, 1e-6), total >= 0.05);
  textureStore(geometry_output, vec2i(id.xy),
    vec4f(surface.z, gi_oct_encode(surface.normal), gi_pack_geometry(confidence, foliage, relative_noise)));
  var value = vec4f(0.0);
  if (total >= 0.05) {
    value = vec4f(light / normaliser, 1.0 + saturate(sky / normaliser));
  } else {
    // Unsupported pixel: the brick radiance cache at the surface (P2-3).
    let sampled = gi_world_cache_irradiance(surface.position, surface.normal);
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
  let surface = gi_surface_cached(texel);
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
      let tap = gi_surface_cached(t);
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

// Blend weight scale at confidence 0 (W7 C1): fresh probes enter the pixel history
// at a quarter of the base weight.
const GI_FRESH_ALPHA_SCALE: f32 = 0.25;
// Pixel history length (W7 F3) saturates here; 5 bits of the visibility b channel.
const GI_PIXEL_HISTORY_MAX: f32 = 31.0;
// W8 variance clip: the history is clipped to the 3x3 mean of this frame's D +-
// GI_CLIP_SIGMA standard deviations, the deviation combining the 3x3 spread with the
// expected probe noise of the texel (reconstruct). D is interpolated from 16 px
// probes, so its 3x3 half-resolution neighbourhood lies inside one probe footprint
// and its spread alone does not measure the probe noise (the W7 min/max box then
// replaced the history with the current noisy estimate while the camera moved).
const GI_CLIP_SIGMA: f32 = 1.5;

// Visibility b channel: 3 bits brick-cache ray share (x3, diagnostics) above 5
// bits of pixel history length in frames (W7 F3).
fn gi_pack_history(cached_share: f32, frames: f32) -> f32 {
  let cached = round(saturate(cached_share * 3.0) * 7.0);
  return (cached * 32.0 + min(frames, GI_PIXEL_HISTORY_MAX)) / 255.0;
}

fn gi_history_frames(packed: f32) -> f32 {
  return f32(u32(round(packed * 255.0)) & 31u);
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
    textureStore(visibility_texture, texel, vec4f(1.0, 0.0, 0.0, 1.0));
    return;
  }
  let position = gi_pixel_position(pixel, z);
  let depth = gi_linear_depth(position);
  let current = textureLoad(reconstructed, texel, 0);
  let geometry = textureLoad(geometry_texture, texel, 0).w;
  // W7 V1: on foliage the reprojected depth lands on a leaf or the surface behind
  // it from frame to frame; a 2% match rejected the history there every frame.
  let foliage = gi_geometry_foliage(geometry);
  let depth_tolerance = mix(0.02, 0.1, foliage);
  // Probe visibility is already accumulated per probe; no pixel history.
  // A texel without its own probe estimate (world fallback, a < 1) borrows the
  // plane-compatible probe visibility of its 5x5 neighbourhood instead of
  // reporting an unoccluded 1, so environment specular is not unshadowed there.
  var visibility = select(1.0, saturate(current.w - 1.0), current.w >= 1.0);
  if (current.w < 1.0) {
    let surface = gi_surface_cached(texel);
    var borrowed = 0.0;
    var borrowed_weight = 0.0;
    if (surface.valid) {
      let tolerance = 0.02 + surface.depth * 0.02;
      for (var dy = -2; dy <= 2; dy++) {
        for (var dx = -2; dx <= 2; dx++) {
          let t = texel + vec2i(dx, dy);
          if (any(t < vec2i(0)) || any(t >= vec2i(frame.output.xy))) {
            continue;
          }
          let sample = textureLoad(reconstructed, t, 0);
          if (sample.w < 1.0) {
            continue;
          }
          let tap = gi_surface_cached(t);
          if (!tap.valid) {
            continue;
          }
          let facing = max(dot(tap.normal, surface.normal), 0.0);
          let plane = abs(dot(tap.position - surface.position, surface.normal));
          let w = exp(-plane / tolerance) * facing * facing;
          borrowed += saturate(sample.w - 1.0) * w;
          borrowed_weight += w;
        }
      }
    }
    // W7 F4: thin geometry (posts, rails, rod ends) has no plane-compatible probe
    // texel nearby and reported an unoccluded 1 (bright specular sparks). Widen to a
    // facing-only ring (stride 3, 13x13), then take the nearest probe's visibility.
    if (borrowed_weight <= 1e-3 && surface.valid) {
      for (var dy = -2; dy <= 2; dy++) {
        for (var dx = -2; dx <= 2; dx++) {
          let t = texel + vec2i(dx, dy) * 3;
          if (any(t < vec2i(0)) || any(t >= vec2i(frame.output.xy))) {
            continue;
          }
          let sample = textureLoad(reconstructed, t, 0);
          if (sample.w < 1.0) {
            continue;
          }
          let tap = gi_surface_cached(t);
          if (!tap.valid) {
            continue;
          }
          let facing = max(dot(tap.normal, surface.normal), 0.0);
          let w = facing * facing;
          borrowed += saturate(sample.w - 1.0) * w;
          borrowed_weight += w;
        }
      }
    }
    if (borrowed_weight > 1e-3) {
      visibility = borrowed / borrowed_weight;
    } else {
      let tile = clamp(pixel / i32(GI_PROBE_SPACING), vec2i(0), vec2i(frame.size.zw) - vec2i(1));
      let nearest = probes[gi_probe_index(GI_PROBES_FAR, u32(tile.y) * frame.size.z + u32(tile.x))];
      if (nearest.position.w > 0.0) {
        visibility = saturate(nearest.sh[1].w);
      }
    }
  }
  var history_value = vec3f(0.0);
  var history_visibility = 0.0;
  var history_frames = 0.0;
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
          if (sample.w <= 0.0 || abs(sample.w - expected) > expected * depth_tolerance + 0.02) {
            continue;
          }
          let w = max(select(1.0 - fraction.x, fraction.x, x == 1) * select(1.0 - fraction.y, fraction.y, y == 1), 0.001);
          history_value += sample.xyz * w;
          let previous_visibility = textureLoad(visibility_history, p, 0);
          history_visibility += previous_visibility.r * w;
          history_frames += gi_history_frames(previous_visibility.b) * w;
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
  // Probe confidence of this texel (reconstruct, W7 A2): 1 = settled probes.
  let confidence = gi_geometry_confidence(geometry);
  let fresh = 1.0 - confidence;
  // W7 F3: frames accumulated in this texel's pixel history (1 = new this frame).
  // Lowering the blend weight for fresh probes assumes the history is better than
  // the current frame; for a texel that has only just appeared its history is the
  // worst estimate it has had, and the low weight held it (dark or bright) for
  // ~25 frames. The blend weight is never below 1 / frames, and the clamp box
  // widening only applies once the history has matured.
  let frames = select(1.0, min(floor(history_frames / max(history_weight, 1e-6) + 0.5) + 1.0, GI_PIXEL_HISTORY_MAX),
    history_weight > 0.0);
  // W7 P0-2: the sky visibility drives environment
  // specular occlusion (Lagarde), which amplifies it non-linearly; a probe moved by
  // the camera restarts it from one trace (+-0.1). It now has the same reprojected
  // pixel history as D, its blend weight lowered where the probes are fresh.
  if (history_weight > 0.0) {
    let alpha_visibility = max(frame.previous_camera.w * mix(GI_FRESH_ALPHA_SCALE, 1.0, confidence), 1.0 / frames);
    visibility = mix(history_visibility / history_weight, visibility, alpha_visibility);
  }
  // Diagnostics: brick-cache ray share of the nearest probe (gi-cached-rays).
  let probe_tile = clamp(pixel / i32(GI_PROBE_SPACING), vec2i(0), vec2i(frame.size.zw) - vec2i(1));
  let cached_share = probes[gi_probe_index(GI_PROBES_FAR, u32(probe_tile.y) * frame.size.z + u32(probe_tile.x))].sh[2].w;
  textureStore(visibility_texture, texel, vec4f(saturate(visibility), reactive, gi_pack_history(cached_share, frames), confidence));
  if (history_weight > 0.0) {
    let previous = history_value / history_weight;
    if (supported) {
      var mean = vec3f(0.0);
      var square = vec3f(0.0);
      var count = 0.0;
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let p = clamp(texel + vec2i(x, y), vec2i(0), vec2i(frame.output.xy) - vec2i(1));
          let sample = textureLoad(reconstructed, p, 0);
          if (sample.w > 0.0) {
            mean += sample.xyz;
            square += sample.xyz * sample.xyz;
            count += 1.0;
          }
        }
      }
      mean /= max(count, 1.0);
      let spread = max(square / max(count, 1.0) - mean * mean, vec3f(0.0));
      // W8: expected probe noise of this texel, relative to D (reconstruct).
      let probe_noise = gi_geometry_noise(geometry) * mean;
      let deviation = sqrt(spread + probe_noise * probe_noise);
      let low = max(mean - GI_CLIP_SIGMA * deviation, vec3f(0.0));
      let high = mean + GI_CLIP_SIGMA * deviation;
      let alpha = max(frame.previous_camera.w * mix(GI_FRESH_ALPHA_SCALE, 1.0, 1.0 - fresh), 1.0 / frames);
      result = mix(clamp(previous, low, high), current.xyz, alpha);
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

/** GI U1: bindings of the radiance capture pass (its own group 0). */
export const GI_RADIANCE_CAPTURE_BINDINGS = Object.freeze({
  frame: 0,
  depth: 1,
  radiance: 2,
  exposure: 3,
  output: 4
});

/** Workgroup edge of the radiance capture (8 x 8 history texels). */
export const GI_RADIANCE_CAPTURE_WORKGROUP = 8;

/**
 * GI U1 radiance capture, after Native Surface: this frame's opaque surface radiance
 * becomes next frame's screen-hit radiance (hit_resolve). One lane per history texel
 * (half the internal extent); each texel keeps the nearest of its 2x2 pixels, so it
 * holds one surface. Native Surface/HDR is pre-SSR opaque radiance in linear Rec2020
 * x GPU pre-exposure P (no reflections, no transparency, no fog); the capture stores
 * linear Rec709 radiance / P (scene-referred) with its luminance clamped at
 * frame.reserved.z (giRadianceClampLuminance: a multiple of the sun's white-diffuse
 * luminance, independent of P), and the pixel's linear view depth in a (0 = no
 * surface). P is the same GPU radiometry value Native Surface multiplied by this frame.
 */
export function giRadianceCaptureWgsl(): string {
  const C = GI_RADIANCE_CAPTURE_BINDINGS;
  return /* wgsl */ `
${LINEAR_REC2020_TO_REC709_WGSL}
${GI_SCREEN_FRAME_WGSL}

// Frame state (the GiScreen frame written this frame)
@group(0) @binding(${C.frame})
var<uniform> frame: GiScreenFrame;

// Surface input: final opaque reverse-Z depth and Native Surface/HDR (internal extent)
@group(0) @binding(${C.depth})
var depth_texture: texture_depth_2d;

@group(0) @binding(${C.radiance})
var surface_radiance: texture_2d<f32>;

// GPU pre-exposure P of this frame ([0])
@group(0) @binding(${C.exposure})
var<storage, read> pre_exposure: array<f32>;

// Output: radiance history (rgba16float, half extent)
@group(0) @binding(${C.output})
var output_texture: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(${GI_RADIANCE_CAPTURE_WORKGROUP}, ${GI_RADIANCE_CAPTURE_WORKGROUP})
fn radiance_capture(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(output_texture);
  if (any(id.xy >= size)) {
    return;
  }
  let texel = vec2i(id.xy);
  let extent = vec2i(frame.size.xy);
  // Nearest of the 2x2 internal pixels (largest reverse-Z).
  var pixel = vec2i(-1);
  var z = 0.0;
  for (var k = 0u; k < 4u; k++) {
    let candidate = texel * 2 + vec2i(i32(k & 1u), i32(k >> 1u));
    if (all(candidate < extent)) {
      let candidate_z = textureLoad(depth_texture, candidate, 0);
      if (candidate_z > z) {
        z = candidate_z;
        pixel = candidate;
      }
    }
  }
  if (z <= 0.0) {
    textureStore(output_texture, texel, vec4f(0.0));
    return;
  }
  let uv = (vec2f(pixel) + 0.5) / vec2f(extent);
  let clip = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, z, 1.0);
  let world = frame.inverse_vp * clip;
  let position = world.xyz / world.w;
  let depth = dot(position - frame.camera.xyz, frame.forward.xyz);
  let exposed = max(eengine_linear_rec2020_to_rec709(textureLoad(surface_radiance, pixel, 0).rgb), vec3f(0.0));
  let scene = exposed / max(pre_exposure[0], 1e-6);
  // Scene-referred luminance ceiling (giRadianceClampLuminance), independent of P;
  // 0 = no clamp.
  let ceiling = frame.reserved.z;
  let luminance = dot(scene, vec3f(0.2126, 0.7152, 0.0722));
  let radiance = select(scene, scene * min(1.0, ceiling / max(luminance, 1e-12)), ceiling > 0.0);
  let finite = all(radiance == radiance) && all(radiance <= vec3f(65504.0));
  if (!finite || depth <= 0.0) {
    textureStore(output_texture, texel, vec4f(0.0));
    return;
  }
  textureStore(output_texture, texel, vec4f(radiance, depth));
}
`;
}
