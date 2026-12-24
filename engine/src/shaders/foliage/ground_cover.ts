/**
 * Channel B Procedural GPU Ground-Cover Shaders & Single-Source CPU/WGSL ABI.
 *
 * Faithful synthesis of audited permissive open-source kernels:
 * - WickedEngine (`0c97cfcd`, MIT): `hairparticle_simulateCS.hlsl` workgroup atomic
 *   compaction into `drawIndexedIndirect` + dual-frame `GlobalWindField` (`foliage_wind.ts`).
 * - Quick_Grass (`6b561642`, MIT): deterministic world-grid hash, tapered curved blade
 *   geometry, grazing view-space thickening, central rib & root AO.
 * - bevy_feronia (`f3ab133f`, MIT/Apache-2.0): cross-blade `CURVE_NORMALS`, vertical
 *   albedo gradient & normalized heightfield sampling.
 * - Google Filament (`41f996de8f`, Apache-2.0): physical direct + IBL subsurface BRDF.
 *
 * Architecture:
 * - Scope 332 (`cs_ground_cover_scatter`): Camera-centered world-grid snapped sliding
 *   window scatter with Voronoi clumping, heightmap/normal/density/slope/frustum culling,
 *   distance thinning & blade widening -> bounded 24 B/instance GPU buffer + dual-LOD
 *   `drawIndexedIndirect` args. NEVER enters `GpuScene` (V1).
 * - Scope 333 (`vs_ground_cover_vis` / `fs_ground_cover_vis`): Hardware Early-Z opaque
 *   curved Bezier blades (zero `discard`, zero `frag_depth`), writing 4 B/px `r32uint`
 *   visibility (`instanceIdx:19 | t7:7 | u5:5 | front:1`, empty `0xffffffffu`) + depth.
 * - Scope 335 (`cs_ground_cover_shade`): 1x zero-overdraw full-screen Deferred Compute
 *   Shade writing HDR + dual-frame wind `TemporalSeed` motion + `identity = 0xfffffffdu`.
 */

import {
  FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL,
  TEMPORAL_SEED_CODEC_WGSL
} from "../../gpu/FinalPixelAbi.js";
import { LOCAL_LIGHT_TYPES_WGSL } from "../../gpu/GpuLocalLightWorkAbi.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import { DIRECTIONAL_LIGHT_DESCRIPTOR, LIGHT_DATABASE_READ_CHUNK } from "../../gpu/LightDatabase.js";
import { atmosphereRuntimeWgsl } from "../atmosphere/runtime.js";
import { LIGHTING_BRDF_MATH_WGSL, LIGHTING_BRDF_TYPES_WGSL } from "../lighting_brdf.js";
import { ENVIRONMENT_BRDF_WGSL } from "../native/native_environment_brdf.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../native/native_environment_sample.js";
import { nativeLightingCoreWgsl } from "../native/native_local_lighting.js";
import { PRIMARY_SURFACE_MOTION_WGSL } from "../primary_surface_motion.js";
import { vsmSamplingWgsl } from "../vsm/vsm_sampling.js";
import { LINEAR_REC709_TO_REC2020_WGSL } from "../working_color.js";
import { foliageWeatherWgsl } from "./foliage_weather.js";
import { foliageWindConsumerWgsl } from "./foliage_wind.js";

export const GROUND_COVER_INSTANCE_BYTES = 24;
export const GROUND_COVER_LAYER_STRIDE_BYTES = 160;
export const GROUND_COVER_INDIRECT_BYTES = 40;
export const GROUND_COVER_VIEW_UNIFORM_BYTES = 448;
export const GROUND_COVER_VIEW_EXPOSURE_OFFSET = 396;
export const GROUND_COVER_SCATTER_UNIFORM_STRIDE = 256;

export const GROUND_COVER_IDENTITY_SENTINEL = 0xfffffffd;
export const GROUND_COVER_VIS_EMPTY = 0xffffffff;
/** Disjoint visibility sentinel marking authored 3D mesh ground-cover pixels (instanceIdx=0x7ffff never collides with valid blades <= 0x7fffe or empty 0xffffffff). */
export const GROUND_COVER_VIS_MESH_PIXEL = 0x0007ffff;
export const GROUND_COVER_MESH_INDIRECT_BYTES = 8 * 20; // 160 B for MAX_MESH_GROUND_COVER_LAYERS=8
export const GROUND_COVER_MESH_SLOT_CAPACITY = 16_384;
export const GROUND_COVER_MESH_VERTEX_STRIDE = 32; // pos3 + norm3 + uv2
export const GROUND_COVER_HIGH_SEGMENTS = 5;
export const GROUND_COVER_LOW_SEGMENTS = 2;
export const GROUND_COVER_HIGH_INDEX_COUNT = (2 * GROUND_COVER_HIGH_SEGMENTS - 1) * 3; // 27
export const GROUND_COVER_LOW_INDEX_COUNT = (2 * GROUND_COVER_LOW_SEGMENTS - 1) * 3; // 9

/** Computes deterministic high-LOD and low-LOD capacities inside one bounded buffer. */
export function computeGroundCoverLodBucketsCpu(maxInstances: number): {
  readonly highCapacity: number;
  readonly lowStart: number;
  readonly lowCapacity: number;
} {
  const clamped = Math.min(524_286, Math.max(1024, Math.floor(maxInstances)));
  const highCapacity = Math.max(256, Math.floor(clamped * 0.38));
  return {
    highCapacity,
    lowStart: highCapacity,
    lowCapacity: clamped - highCapacity
  };
}

/** Builds procedural tapered blade index list (2*S - 1 triangles converging to pointed tip). */
export function buildBladeIndicesCpu(segments: number): Uint16Array {
  const s = Math.max(1, Math.floor(segments));
  const out = new Uint16Array((2 * s - 1) * 3);
  let k = 0;
  for (let row = 0; row < s - 1; row++) {
    const b = row * 2;
    out[k++] = b;
    out[k++] = b + 1;
    out[k++] = b + 2;
    out[k++] = b + 2;
    out[k++] = b + 1;
    out[k++] = b + 3;
  }
  const topBase = (s - 1) * 2;
  const tip = s * 2;
  out[k++] = topBase;
  out[k++] = topBase + 1;
  out[k++] = tip;
  return out;
}

/** Packs Visibility-Buffer `r32uint` payload: `instanceIdx:19 | t7:7 | u5:5 | front:1`. */
export function packGroundCoverVisCpu(
  instanceIdx: number,
  t: number,
  u: number,
  frontFacing: boolean
): number {
  const idx = (instanceIdx & 0x7ffff) >>> 0;
  const t7 = (Math.round(Math.min(1, Math.max(0, t)) * 127) & 0x7f) >>> 0;
  const u5 = (Math.round(Math.min(1, Math.max(0, u)) * 31) & 0x1f) >>> 0;
  const f = frontFacing ? 1 : 0;
  return ((idx | (t7 << 19) | (u5 << 26) | (f << 31)) >>> 0);
}

/** Unpacks Visibility-Buffer `r32uint` payload identically to WGSL. */
export function unpackGroundCoverVisCpu(packed: number): {
  readonly instanceIdx: number;
  readonly t: number;
  readonly u: number;
  readonly frontFacing: boolean;
} {
  const p = packed >>> 0;
  return {
    instanceIdx: p & 0x7ffff,
    t: ((p >>> 19) & 0x7f) / 127,
    u: ((p >>> 26) & 0x1f) / 31,
    frontFacing: ((p >>> 31) & 1) !== 0
  };
}

/** Octahedral normal encode to 2×8-bit signed normalized packed in low 16 bits. */
export function octEncodeNormal16Cpu(nx: number, ny: number, nz: number): number {
  const invL1 = 1 / Math.max(Math.abs(nx) + Math.abs(ny) + Math.abs(nz), 1e-6);
  let ox = nx * invL1;
  let oz = nz * invL1;
  if (ny < 0) {
    const sx = ox >= 0 ? 1 : -1;
    const sz = oz >= 0 ? 1 : -1;
    const nx2 = (1 - Math.abs(oz)) * sx;
    const nz2 = (1 - Math.abs(ox)) * sz;
    ox = nx2;
    oz = nz2;
  }
  const ux = Math.round((Math.min(1, Math.max(-1, ox)) * 0.5 + 0.5) * 255) & 0xff;
  const uz = Math.round((Math.min(1, Math.max(-1, oz)) * 0.5 + 0.5) * 255) & 0xff;
  return (ux | (uz << 8)) >>> 0;
}

/** Inverse of `octEncodeNormal16Cpu`, bit-exact mirror of WGSL `gc_decode_oct_normal16`. */
export function octDecodeNormal16Cpu(packed16: number): [number, number, number] {
  const ox = ((packed16 & 0xff) / 255) * 2 - 1;
  const oz = (((packed16 >>> 8) & 0xff) / 255) * 2 - 1;
  let ny = 1 - Math.abs(ox) - Math.abs(oz);
  let nx = ox;
  let nz = oz;
  if (ny < 0) {
    const sx = nx >= 0 ? 1 : -1;
    const sz = nz >= 0 ? 1 : -1;
    const tmpX = (1 - Math.abs(nz)) * sx;
    const tmpZ = (1 - Math.abs(nx)) * sz;
    nx = tmpX;
    nz = tmpZ;
  }
  const invLen = 1 / Math.max(Math.hypot(nx, ny, nz), 1e-6);
  return [nx * invLen, ny * invLen, nz * invLen];
}

/** Pure CPU mirror of deterministic world integer cell hash used in Scope 332. */
export function groundCoverCellHashCpu(cx: number, cz: number, salt: number): number {
  let h = (Math.imul(cx | 0, 374761393) + Math.imul(cz | 0, 668265263) + Math.imul(salt | 0, 1442695041)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}

const GROUND_COVER_COMMON_WGSL = /* wgsl */ `
const GC_TWO_PI: f32 = 6.28318530717958647692;
const GC_VIS_EMPTY: u32 = ${GROUND_COVER_VIS_EMPTY}u;
const GC_VIS_MESH_PIXEL: u32 = ${GROUND_COVER_VIS_MESH_PIXEL}u;
const GC_IDENTITY_SENTINEL: u32 = ${GROUND_COVER_IDENTITY_SENTINEL}u;

// Compact 24-byte procedural ground-cover instance (strictly isolated from GpuScene, V1)
struct GroundCoverInstance {
  pos_x: f32,
  pos_y: f32,
  pos_z: f32,
  size_packed: u32,      // pack2x16float(vec2f(height, width))
  shape_packed: u32,     // pack4x8unorm(vec4f(yaw01, lean01, clumpTint, seed))
  ground_and_meta: u32,  // octGroundNormal16 | (fade8 << 16) | (layer4 << 24) | (flags4 << 28)
}

// 160-byte per-layer material & procedural shape parameters
struct GroundCoverLayerUniform {
  // 0..15: baseColor.rgb, roughness
  base_color_roughness: vec4f,
  // 16..31: tipColor.rgb, rootAo
  tip_color_root_ao: vec4f,
  // 32..47: clumpColor.rgb, curveFactor
  clump_color_curve: vec4f,
  // 48..63: subsurfaceColor.rgb, subsurfaceWeight
  subsurface_color_weight: vec4f,
  // 64..79: subsurfacePower, subsurfaceThickness, rootNormalBlend, rootColorBlend
  sss_and_root: vec4f,
  // 80..95: windStrength, windFlutter, bladeWidth, bladeHeight
  wind_and_size: vec4f,
  // 96..111: cellSize, maxDistance, fadeStartDistance, lodDistance
  scatter_dist: vec4f,
  // 112..127: heightRandomness, leanMin, leanMax, distanceWidening
  shape_params: vec4f,
  // 128..143: clumpScale, clumpStrength, minSlopeCos, minDensity
  clump_and_cull: vec4f,
  // 144..159: bladesPerCell, densityChannel, seed, layerIndex
  meta_u: vec4u,
}

// 448-byte view uniform shared by Scope 333 (Visibility) and Scope 335 (Deferred Shade)
struct GroundCoverViewUniform {
  view_matrix: mat4x4f,               // 0..63
  projection_matrix: mat4x4f,         // 64..127
  view_projection: mat4x4f,           // 128..191
  inverse_view_projection: mat4x4f,   // 192..255
  previous_view: mat4x4f,             // 256..319
  previous_projection: mat4x4f,       // 320..383
  camera_pos_exposure: vec4f,         // 384..399 (.w overwritten on GPU from preExposure)
  viewport_and_times: vec4f,          // 400..415 (width, height, windTime, prevWindTime)
  surface_bounds: vec4f,              // 416..431 (originX, originZ, invSizeX, invSizeZ)
  options_and_ground: vec4f,          // 432..447 (hasPrevCam, hasAlbedoMap, flatGroundR, flatGroundG)
}

fn gc_encode_oct_normal16(n_in: vec3f) -> u32 {
  let inv_l1 = 1.0 / max(abs(n_in.x) + abs(n_in.y) + abs(n_in.z), 1e-6);
  var o = vec2f(n_in.x * inv_l1, n_in.z * inv_l1);
  if (n_in.y < 0.0) {
    let sx = select(-1.0, 1.0, o.x >= 0.0);
    let sz = select(-1.0, 1.0, o.y >= 0.0);
    o = vec2f((1.0 - abs(o.y)) * sx, (1.0 - abs(o.x)) * sz);
  }
  let ux = u32(round(saturate(o.x * 0.5 + 0.5) * 255.0)) & 0xffu;
  let uz = u32(round(saturate(o.y * 0.5 + 0.5) * 255.0)) & 0xffu;
  return ux | (uz << 8u);
}

fn gc_decode_oct_normal16(packed: u32) -> vec3f {
  let ox = f32(packed & 0xffu) / 255.0 * 2.0 - 1.0;
  let oz = f32((packed >> 8u) & 0xffu) / 255.0 * 2.0 - 1.0;
  var ny = 1.0 - abs(ox) - abs(oz);
  var nx = ox;
  var nz = oz;
  if (ny < 0.0) {
    let sx = select(-1.0, 1.0, nx >= 0.0);
    let sz = select(-1.0, 1.0, nz >= 0.0);
    let tx = (1.0 - abs(nz)) * sx;
    let tz = (1.0 - abs(nx)) * sz;
    nx = tx;
    nz = tz;
  }
  return normalize(vec3f(nx, ny, nz));
}

fn gc_hash_u32(x: i32, z: i32, salt: u32) -> u32 {
  var h = bitcast<u32>(x) * 374761393u + bitcast<u32>(z) * 668265263u + salt * 1442695041u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  return h ^ (h >> 16u);
}

fn gc_hash_f32(x: i32, z: i32, salt: u32) -> f32 {
  return f32(gc_hash_u32(x, z, salt)) * (1.0 / 4294967296.0);
}

struct BladeEvalResult {
  world_pos: vec3f,
  world_normal: vec3f,
  side_dir: vec3f,
  ground_normal: vec3f,
  clump_tint: f32,
  seed: f32,
  fade: f32,
  layer_idx: u32,
  half_width: f32,
}

fn gc_eval_blade(
  inst: GroundCoverInstance,
  layer: GroundCoverLayerUniform,
  t: f32,
  u: f32,
  front_facing: bool,
  wind_vec: vec2f,
  wind_time: f32
) -> BladeEvalResult {
  let root = vec3f(inst.pos_x, inst.pos_y, inst.pos_z);
  let size = unpack2x16float(inst.size_packed);
  let height = size.x;
  let width = size.y;
  let shape = unpack4x8unorm(inst.shape_packed);
  let yaw = shape.x * GC_TWO_PI;
  let base_lean = shape.y * 1.25;
  let clump_tint = shape.z;
  let seed = shape.w;
  let ground_n = gc_decode_oct_normal16(inst.ground_and_meta);
  let fade = f32((inst.ground_and_meta >> 16u) & 0xffu) / 255.0;
  let layer_idx = (inst.ground_and_meta >> 24u) & 0xfu;

  // Grass grows mostly upright toward sky, softly tilted by local terrain slope
  let up = normalize(mix(vec3f(0.0, 1.0, 0.0), ground_n, 0.30));
  let raw_fwd = vec3f(cos(yaw), 0.0, sin(yaw));
  let fwd_dir = normalize(raw_fwd - up * dot(raw_fwd, up));
  let side_dir = normalize(cross(up, fwd_dir));

  let wind_str = layer.wind_and_size.x;
  let flutter_str = layer.wind_and_size.y;
  // Spatially coherent wind waves eliminate per-blade sub-pixel high-frequency buzzing under FSR3/TAA
  let flutter = sin(wind_time * 2.3 + root.x * 0.85 + root.z * 0.72 + seed * 1.25) * (0.075 * flutter_str);
  let wind_bend = vec3f(wind_vec.x, 0.0, wind_vec.y) * (0.55 * wind_str);
  let lean_vec = fwd_dir * (base_lean + flutter) + wind_bend;
  let lean_len = length(lean_vec);
  let bend_angle = min(lean_len, 1.32);
  let bend_dir = select(fwd_dir, lean_vec / max(lean_len, 1e-5), lean_len > 1e-5);

  // Arc-length-preserving quadratic Bezier spine (P0 = 0)
  let sin_b = sin(bend_angle);
  let cos_b = cos(bend_angle);
  let p1 = up * (0.52 * height) + bend_dir * (0.16 * height * sin_b);
  let p2 = up * (height * cos_b) + bend_dir * (height * sin_b);

  let omt = 1.0 - t;
  let spine = p1 * (2.0 * omt * t) + p2 * (t * t);
  let tangent_raw = p1 * (2.0 * omt) + (p2 - p1) * (2.0 * t);
  let spine_t = normalize(select(up, tangent_raw, dot(tangent_raw, tangent_raw) > 1e-8));

  // Tapered width profile (Quick_Grass ease-out taper to pointed tip)
  let half_w = 0.5 * width * (1.0 - t * t);
  let signed_x = u * 2.0 - 1.0;
  let world_pos = root + spine + side_dir * (signed_x * half_w);

  // Face normal + bevy_feronia CURVE_NORMALS cross-blade rounding
  var n_face = normalize(cross(spine_t, side_dir));
  if (!front_facing) {
    n_face = -n_face;
  }
  let curve_angle = clamp(layer.clump_color_curve.w * abs(signed_x), 0.0, 1.35);
  let n_curved = normalize(n_face + side_dir * (sin(curve_angle) * select(-1.0, 1.0, signed_x >= 0.0)));
  // Tsushima root terrain-normal blend grounds base into terrain smoothly
  let root_blend = layer.sss_and_root.z;
  let normal_t = mix(1.0 - root_blend, 1.0, smoothstep(0.0, 0.65, t));
  let world_normal = normalize(mix(ground_n, n_curved, normal_t));

  return BladeEvalResult(
    world_pos,
    world_normal,
    side_dir,
    ground_n,
    clump_tint,
    seed,
    fade,
    layer_idx,
    half_w
  );
}
`;

/**
 * Scope 332: Camera-centered sliding-window world-grid GPU scatter compute shader.
 * Populates bounded 24 B/instance buffer with High-LOD [0..highCap) and Low-LOD [lowStart..lowStart+lowCap).
 */
export const GROUND_COVER_SCATTER_WGSL = /* wgsl */ `
${GROUND_COVER_COMMON_WGSL}

struct GroundCoverScatterUniform {
  // 0..63: viewProjection for 6-plane frustum culling
  view_projection: mat4x4f,
  // 64..79: cameraPos.xyz, pad
  camera_pos: vec4f,
  // 80..95: originX, originZ, sizeX, sizeZ
  surface_bounds: vec4f,
  // 96..111: minHeight, maxHeight, baseHeight, hasHeightMap (>0.5)
  height_params: vec4f,
  // 112..127: snapX (i32), snapZ (i32), gridHalf (i32), gridDim (i32)
  grid_i: vec4i,
  // 128..143: layerIndex, highCapacity, lowStart, lowCapacity
  budget_u: vec4u,
  // 144..159: heightTexW, heightTexH, hasDensityMap, windPadMeters (f32 bitcast)
  tex_u: vec4u,
}

struct DrawIndexedIndirectArgs {
  index_count: u32,
  instance_count: atomic<u32>,
  first_index: u32,
  base_vertex: i32,
  first_instance: u32,
}

@group(0) @binding(0) var<uniform> scatter: GroundCoverScatterUniform;
@group(0) @binding(1) var<storage, read> layers: array<GroundCoverLayerUniform>;
@group(0) @binding(2) var<storage, read_write> instances: array<GroundCoverInstance>;
@group(0) @binding(3) var<storage, read_write> indirect_args: array<DrawIndexedIndirectArgs, 2>;

@group(1) @binding(0) var height_tex: texture_2d<f32>;
@group(1) @binding(1) var density_tex: texture_2d<f32>;
@group(1) @binding(2) var linear_sampler: sampler;

var<workgroup> wg_high_count: atomic<u32>;
var<workgroup> wg_low_count: atomic<u32>;
var<workgroup> wg_high_base: u32;
var<workgroup> wg_low_base: u32;

fn sample_height_bilinear(uv: vec2f) -> f32 {
  if (scatter.height_params.w < 0.5) {
    return scatter.height_params.z;
  }
  let dims = vec2i(i32(scatter.tex_u.x), i32(scatter.tex_u.y));
  let max_c = dims - vec2i(1, 1);
  let fcoord = clamp(uv, vec2f(0.0), vec2f(1.0)) * vec2f(max_c);
  let p0 = vec2i(floor(fcoord));
  let p1 = min(p0 + vec2i(1, 1), max_c);
  let fr = fcoord - vec2f(p0);

  let h00 = textureLoad(height_tex, p0, 0).r;
  let h10 = textureLoad(height_tex, vec2i(p1.x, p0.y), 0).r;
  let h01 = textureLoad(height_tex, vec2i(p0.x, p1.y), 0).r;
  let h11 = textureLoad(height_tex, p1, 0).r;
  let h_norm = mix(mix(h00, h10, fr.x), mix(h01, h11, fr.x), fr.y);
  return mix(scatter.height_params.x, scatter.height_params.y, h_norm);
}

fn sample_ground_normal(uv: vec2f) -> vec3f {
  if (scatter.height_params.w < 0.5) {
    return vec3f(0.0, 1.0, 0.0);
  }
  let du = 1.0 / max(f32(scatter.tex_u.x - 1u), 1.0);
  let dv = 1.0 / max(f32(scatter.tex_u.y - 1u), 1.0);
  let hL = sample_height_bilinear(uv - vec2f(du, 0.0));
  let hR = sample_height_bilinear(uv + vec2f(du, 0.0));
  let hD = sample_height_bilinear(uv - vec2f(0.0, dv));
  let hU = sample_height_bilinear(uv + vec2f(0.0, dv));
  let dx = max(2.0 * du * scatter.surface_bounds.z, 1e-3);
  let dz = max(2.0 * dv * scatter.surface_bounds.w, 1e-3);
  return normalize(vec3f(-(hR - hL) / dx, 1.0, -(hU - hD) / dz));
}

fn frustum_sphere_visible(center: vec3f, radius: f32) -> bool {
  let m = scatter.view_projection;
  // Column-major matrix rows
  let r0 = vec4f(m[0][0], m[1][0], m[2][0], m[3][0]);
  let r1 = vec4f(m[0][1], m[1][1], m[2][1], m[3][1]);
  let r2 = vec4f(m[0][2], m[1][2], m[2][2], m[3][2]);
  let r3 = vec4f(m[0][3], m[1][3], m[2][3], m[3][3]);
  let p = vec4f(center, 1.0);
  // Left, Right, Bottom, Top, Far (z >= 0), Near (z <= w)
  let p0 = r3 + r0;
  let p1 = r3 - r0;
  let p2 = r3 + r1;
  let p3 = r3 - r1;
  let p4 = r2;
  let p5 = r3 - r2;
  if (dot(p0, p) < -radius * length(p0.xyz)) { return false; }
  if (dot(p1, p) < -radius * length(p1.xyz)) { return false; }
  if (dot(p2, p) < -radius * length(p2.xyz)) { return false; }
  if (dot(p3, p) < -radius * length(p3.xyz)) { return false; }
  if (dot(p4, p) < -radius * length(p4.xyz)) { return false; }
  if (dot(p5, p) < -radius * length(p5.xyz)) { return false; }
  return true;
}

struct VoronoiClump {
  height_mul: f32,
  lean_bias: f32,
  yaw_bias: f32,
  tint: f32,
  outward_yaw: f32,
}

fn eval_voronoi_clump(world_xz: vec2f, clump_scale: f32, seed_base: u32) -> VoronoiClump {
  let p = world_xz / max(clump_scale, 0.25);
  let base_i = vec2i(floor(p));
  var best_d2 = 1e9;
  var best_cell = base_i;
  var best_center = p;
  for (var dz = -1; dz <= 1; dz = dz + 1) {
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      let c = base_i + vec2i(dx, dz);
      let jx = gc_hash_f32(c.x, c.y, seed_base + 101u);
      let jz = gc_hash_f32(c.x, c.y, seed_base + 211u);
      let center = vec2f(c) + vec2f(jx, jz);
      let diff = p - center;
      let d2 = dot(diff, diff);
      if (d2 < best_d2) {
        best_d2 = d2;
        best_cell = c;
        best_center = center;
      }
    }
  }
  let dist_norm = saturate(sqrt(best_d2) * 1.25);
  let h_clump = mix(1.22, 0.78, dist_norm) * mix(0.82, 1.18, gc_hash_f32(best_cell.x, best_cell.y, seed_base + 307u));
  let tint = gc_hash_f32(best_cell.x, best_cell.y, seed_base + 409u);
  let yaw_b = gc_hash_f32(best_cell.x, best_cell.y, seed_base + 503u);
  let lean_b = mix(0.75, 1.28, dist_norm);
  let out_dir = p - best_center;
  let outward_yaw = fract(atan2(out_dir.y, out_dir.x) / GC_TWO_PI + 1.0);
  return VoronoiClump(h_clump, lean_b, yaw_b, tint, outward_yaw);
}

@compute @workgroup_size(8, 8, 1)
fn cs_ground_cover_scatter(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let layer_idx = scatter.budget_u.x;
  let layer = layers[layer_idx];
  let grid_dim = scatter.grid_i.w;
  let in_grid = i32(gid.x) < grid_dim && i32(gid.y) < grid_dim;

  let blades_per_cell = min(layer.meta_u.x, 4u);
  var local_insts: array<GroundCoverInstance, 4>;
  var local_lod: array<u32, 4>; // 0=none, 1=high, 2=low
  var local_high_n = 0u;
  var local_low_n = 0u;
  local_lod[0] = 0u;
  local_lod[1] = 0u;
  local_lod[2] = 0u;
  local_lod[3] = 0u;

  if (in_grid) {
    let cell_x = scatter.grid_i.x + i32(gid.x) - scatter.grid_i.z;
    let cell_z = scatter.grid_i.y + i32(gid.y) - scatter.grid_i.z;
    let cell_size = layer.scatter_dist.x;
    let max_dist = layer.scatter_dist.y;
    let fade_start = layer.scatter_dist.z;
    let lod_dist = layer.scatter_dist.w;
    let seed_base = layer.meta_u.z + layer_idx * 977u;

    for (var sub = 0u; sub < blades_per_cell; sub = sub + 1u) {
      let salt = seed_base + sub * 131u;
      let jx = gc_hash_f32(cell_x, cell_z, salt + 1u);
      let jz = gc_hash_f32(cell_x, cell_z, salt + 2u);
      let wx = (f32(cell_x) + jx) * cell_size;
      let wz = (f32(cell_z) + jz) * cell_size;

      // Surface domain bounds check
      let uv = (vec2f(wx, wz) - scatter.surface_bounds.xy) / scatter.surface_bounds.zw;
      if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
        continue;
      }

      // Density mask check
      var density = 1.0;
      if (scatter.tex_u.z != 0u) {
        let d4 = textureSampleLevel(density_tex, linear_sampler, uv, 0.0);
        let ch = layer.meta_u.y;
        density = select(select(d4.z, d4.w, ch == 3u), select(d4.x, d4.y, ch == 1u), ch < 2u);
      }
      if (density < layer.clump_and_cull.w) {
        continue;
      }

      let wy = sample_height_bilinear(uv);
      let ground_n = sample_ground_normal(uv);
      if (ground_n.y < layer.clump_and_cull.z) {
        continue;
      }

      let root = vec3f(wx, wy, wz);
      let to_cam = root - scatter.camera_pos.xyz;
      let dist = length(to_cam);
      if (dist > max_dist) {
        continue;
      }

      // Deterministic distance thinning + outer fade (zero swimming: hash depends ONLY on world cell!)
      let dist_t = saturate((dist - lod_dist * 0.5) / max(max_dist - lod_dist * 0.5, 1.0));
      let fade_out = smoothstep(max_dist, fade_start, dist);
      let keep_prob = mix(1.0, 0.28, dist_t * dist_t) * density;
      let thin_r = gc_hash_f32(cell_x, cell_z, salt + 3u);
      if (thin_r > keep_prob) {
        continue;
      }

      // Voronoi clumping (Ghost of Tsushima GDC 2021)
      let clump_str = layer.clump_and_cull.y;
      let clump = eval_voronoi_clump(vec2f(wx, wz), layer.clump_and_cull.x, seed_base + 701u);

      let h_rand = gc_hash_f32(cell_x, cell_z, salt + 4u);
      let h_var = mix(1.0 - layer.shape_params.x, 1.0 + layer.shape_params.x, h_rand);
      let h_clump = mix(1.0, clump.height_mul, clump_str);
      // Smoothly sink blade height in the outer 15% of fade band to avoid hard popping
      let outer_sink = smoothstep(max_dist, mix(fade_start, max_dist, 0.5), dist);
      let final_h = layer.wind_and_size.w * h_var * h_clump * mix(0.25, 1.0, outer_sink) * mix(0.65, 1.0, density);

      let wind_pad = bitcast<f32>(scatter.tex_u.w);
      let bound_r = final_h * 0.65 + wind_pad + layer.wind_and_size.z;
      if (!frustum_sphere_visible(root + vec3f(0.0, final_h * 0.5, 0.0), bound_r)) {
        continue;
      }

      // Distance widening compensates thinned density to preserve horizon richness without aliasing
      let final_w = layer.wind_and_size.z * mix(1.0, layer.shape_params.w, dist_t) * mix(0.85, 1.15, h_rand);

      let rand_yaw = gc_hash_f32(cell_x, cell_z, salt + 5u);
      let yaw01 = fract(mix(rand_yaw, mix(clump.yaw_bias, clump.outward_yaw, 0.5), clump_str * 0.45));
      let rand_lean = gc_hash_f32(cell_x, cell_z, salt + 6u);
      let lean_rad = mix(layer.shape_params.y, layer.shape_params.z, rand_lean) * mix(1.0, clump.lean_bias, clump_str * 0.5);
      let lean01 = saturate(lean_rad / 1.25);
      let seed_h = gc_hash_f32(cell_x, cell_z, salt + 7u);
      let clump_tint = mix(seed_h, clump.tint, clump_str);

      let is_low = dist >= lod_dist;
      let fade8 = u32(round(saturate(fade_out) * 255.0)) & 0xffu;
      let oct16 = gc_encode_oct_normal16(ground_n);
      let gc_meta = oct16 | (fade8 << 16u) | ((layer_idx & 0xfu) << 24u) | (select(0u, 1u, is_low) << 28u);

      local_insts[sub] = GroundCoverInstance(
        wx,
        wy,
        wz,
        pack2x16float(vec2f(final_h, final_w)),
        pack4x8unorm(vec4f(yaw01, lean01, clump_tint, seed_h)),
        gc_meta
      );
      if (is_low) {
        local_lod[sub] = 2u;
        local_low_n += 1u;
      } else {
        local_lod[sub] = 1u;
        local_high_n += 1u;
      }
    }
  }

  // Workgroup-level atomic compaction (WickedEngine hairparticle_simulateCS.hlsl pattern)
  if (lid == 0u) {
    atomicStore(&wg_high_count, 0u);
    atomicStore(&wg_low_count, 0u);
  }
  workgroupBarrier();

  var my_high_off = 0u;
  if (local_high_n > 0u) {
    my_high_off = atomicAdd(&wg_high_count, local_high_n);
  }
  var my_low_off = 0u;
  if (local_low_n > 0u) {
    my_low_off = atomicAdd(&wg_low_count, local_low_n);
  }
  workgroupBarrier();

  if (lid == 0u) {
    let total_h = atomicLoad(&wg_high_count);
    let total_l = atomicLoad(&wg_low_count);
    wg_high_base = 0u;
    if (total_h > 0u) {
      wg_high_base = atomicAdd(&indirect_args[0].instance_count, total_h);
    }
    wg_low_base = 0u;
    if (total_l > 0u) {
      wg_low_base = atomicAdd(&indirect_args[1].instance_count, total_l);
    }
  }
  workgroupBarrier();

  let high_cap = scatter.budget_u.y;
  let low_start = scatter.budget_u.z;
  let low_cap = scatter.budget_u.w;

  var hi_cursor = wg_high_base + my_high_off;
  var lo_cursor = wg_low_base + my_low_off;
  for (var sub = 0u; sub < 4u; sub = sub + 1u) {
    if (local_lod[sub] == 1u) {
      if (hi_cursor < high_cap) {
        instances[hi_cursor] = local_insts[sub];
      }
      hi_cursor += 1u;
    } else if (local_lod[sub] == 2u) {
      if (lo_cursor < low_cap) {
        instances[low_start + lo_cursor] = local_insts[sub];
      }
      lo_cursor += 1u;
    }
  }
}

// Clamp indirect instance counts strictly within bounded capacities after all scatter dispatches
@compute @workgroup_size(1, 1, 1)
fn cs_ground_cover_clamp_indirect() {
  let hc = atomicLoad(&indirect_args[0].instance_count);
  if (hc > scatter.budget_u.y) {
    atomicStore(&indirect_args[0].instance_count, scatter.budget_u.y);
  }
  let lc = atomicLoad(&indirect_args[1].instance_count);
  if (lc > scatter.budget_u.w) {
    atomicStore(&indirect_args[1].instance_count, scatter.budget_u.w);
  }
}

// Channel B Authored 3D Mesh-Prototype Scatter (UE LandscapeGrass / WickedEngine mesh mode).
// Uses identical world-grid snapped sliding window + Voronoi clumping + 4-channel density mask +
// frustum/slope culling -> writes 24B GroundCoverInstance into per-species bounded slice (V1).
@compute @workgroup_size(8, 8, 1)
fn cs_ground_cover_mesh_scatter(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let layer_idx = scatter.budget_u.x;
  let mesh_slot = scatter.budget_u.y;
  let slot_base = scatter.budget_u.z;
  let slot_cap = scatter.budget_u.w;
  let layer = layers[layer_idx];
  let grid_dim = scatter.grid_i.w;
  let in_grid = i32(gid.x) < grid_dim && i32(gid.y) < grid_dim;

  let per_cell = min(layer.meta_u.x, 4u);
  var local_insts: array<GroundCoverInstance, 4>;
  var local_n = 0u;

  if (in_grid) {
    let cell_x = scatter.grid_i.x + i32(gid.x) - scatter.grid_i.z;
    let cell_z = scatter.grid_i.y + i32(gid.y) - scatter.grid_i.z;
    let cell_size = layer.scatter_dist.x;
    let max_dist = layer.scatter_dist.y;
    let fade_start = layer.scatter_dist.z;
    let seed_base = layer.meta_u.z + layer_idx * 1361u;

    for (var sub = 0u; sub < per_cell; sub = sub + 1u) {
      let salt = seed_base + sub * 173u;
      let jx = gc_hash_f32(cell_x, cell_z, salt + 1u);
      let jz = gc_hash_f32(cell_x, cell_z, salt + 2u);
      let wx = (f32(cell_x) + jx) * cell_size;
      let wz = (f32(cell_z) + jz) * cell_size;

      let uv = (vec2f(wx, wz) - scatter.surface_bounds.xy) / scatter.surface_bounds.zw;
      if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
        continue;
      }

      var density = 1.0;
      if (scatter.tex_u.z != 0u) {
        let d4 = textureSampleLevel(density_tex, linear_sampler, uv, 0.0);
        let ch = layer.meta_u.y;
        density = select(select(d4.z, d4.w, ch == 3u), select(d4.x, d4.y, ch == 1u), ch < 2u);
      }
      if (density < layer.clump_and_cull.w) {
        continue;
      }

      let wy = sample_height_bilinear(uv);
      let ground_n = sample_ground_normal(uv);
      if (ground_n.y < layer.clump_and_cull.z) {
        continue;
      }

      let root = vec3f(wx, wy, wz);
      let dist = length(root - scatter.camera_pos.xyz);
      if (dist > max_dist) {
        continue;
      }

      // Deterministic distance thinning + smooth outer scale shrink (zero swimming)
      let dist_t = saturate(dist / max(max_dist, 1.0));
      let fade_out = smoothstep(max_dist, fade_start, dist);
      let keep_prob = mix(1.0, 0.35, dist_t * dist_t) * density;
      if (gc_hash_f32(cell_x, cell_z, salt + 3u) > keep_prob) {
        continue;
      }

      let clump_str = layer.clump_and_cull.y;
      let clump = eval_voronoi_clump(vec2f(wx, wz), layer.clump_and_cull.x, seed_base + 701u);

      let s_rand = gc_hash_f32(cell_x, cell_z, salt + 4u);
      let s_var = mix(1.0 - layer.shape_params.x, 1.0 + layer.shape_params.x, s_rand);
      let s_clump = mix(1.0, clump.height_mul, clump_str * 0.75);
      let outer_scale = smoothstep(max_dist, mix(fade_start, max_dist, 0.35), dist);
      let final_scale = layer.wind_and_size.w * s_var * s_clump * mix(0.22, 1.0, outer_scale) * mix(0.72, 1.0, density);
      if (final_scale <= 0.02) {
        continue;
      }

      let height_m = layer.shape_params.z;
      let local_r = layer.wind_and_size.z;
      let wind_pad = bitcast<f32>(scatter.tex_u.w);
      let bound_r = local_r * final_scale + wind_pad;
      if (!frustum_sphere_visible(root + vec3f(0.0, height_m * final_scale * 0.45, 0.0), bound_r)) {
        continue;
      }

      let yaw01 = gc_hash_f32(cell_x, cell_z, salt + 5u);
      let slope_align01 = saturate(layer.shape_params.y);
      let seed_h = gc_hash_f32(cell_x, cell_z, salt + 7u);
      let clump_tint = mix(seed_h, clump.tint, clump_str);

      let fade8 = u32(round(saturate(fade_out) * 255.0)) & 0xffu;
      let oct16 = gc_encode_oct_normal16(ground_n);
      let gc_meta = oct16 | (fade8 << 16u) | ((layer_idx & 0xfu) << 24u);

      local_insts[local_n] = GroundCoverInstance(
        wx,
        wy,
        wz,
        pack2x16float(vec2f(final_scale, height_m)),
        pack4x8unorm(vec4f(yaw01, slope_align01, clump_tint, seed_h)),
        gc_meta
      );
      local_n += 1u;
    }
  }

  if (lid == 0u) {
    atomicStore(&wg_high_count, 0u);
  }
  workgroupBarrier();

  var my_off = 0u;
  if (local_n > 0u) {
    my_off = atomicAdd(&wg_high_count, local_n);
  }
  workgroupBarrier();

  if (lid == 0u) {
    let total = atomicLoad(&wg_high_count);
    wg_high_base = 0u;
    if (total > 0u) {
      wg_high_base = atomicAdd(&indirect_args[mesh_slot].instance_count, total);
    }
  }
  workgroupBarrier();

  var cursor = wg_high_base + my_off;
  for (var k = 0u; k < local_n; k = k + 1u) {
    if (cursor < slot_cap) {
      instances[slot_base + cursor] = local_insts[k];
    }
    cursor += 1u;
  }
}

@compute @workgroup_size(1, 1, 1)
fn cs_ground_cover_mesh_clamp() {
  let slot_cap = scatter.budget_u.w;
  for (var s = 0u; s < 8u; s = s + 1u) {
    let c = atomicLoad(&indirect_args[s].instance_count);
    if (c > slot_cap) {
      atomicStore(&indirect_args[s].instance_count, slot_cap);
    }
  }
}
`;

/**
 * Scope 333: Hardware Early-Z Visibility Raster for procedural curved Bezier blades.
 * NO `discard`, NO `frag_depth` -> full hardware Early-Z rejection against VG depth and closer blades!
 * Writes 4 B/px `r32uint` visibility (`instanceIdx:19 | t7:7 | u5:5 | front:1`).
 */
export function groundCoverVisibilityWgsl(segments: number, windEnabled: boolean): string {
  return /* wgsl */ `
${GROUND_COVER_COMMON_WGSL}
${windEnabled ? foliageWindConsumerWgsl(1, 0, 1, 2) : ""}

@group(0) @binding(0) var<uniform> gc_view: GroundCoverViewUniform;
@group(0) @binding(1) var<storage, read> instances: array<GroundCoverInstance>;
@group(0) @binding(2) var<storage, read> layers: array<GroundCoverLayerUniform>;

struct VisVsOut {
  @builtin(position) clip_pos: vec4f,
  @location(0) @interpolate(flat) instance_idx: u32,
  @location(1) blade_uv: vec2f,
}

@vertex
fn vs_ground_cover_vis(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32
) -> VisVsOut {
  var out: VisVsOut;
  let segs = ${segments}u;
  let tip_vid = segs * 2u;
  var t = 1.0;
  var u = 0.5;
  if (vid < tip_vid) {
    t = f32(vid >> 1u) / f32(segs);
    u = f32(vid & 1u);
  }

  let inst = instances[iid];
  let layer_idx = (inst.ground_and_meta >> 24u) & 0xfu;
  let layer = layers[layer_idx];

  var wind_vec = vec2f(0.0);
  var wind_t = gc_view.viewport_and_times.z;
  ${
    windEnabled
      ? `if (foliage_wind_is_active()) {
    wind_vec = foliage_wind_sample_2d(vec2f(inst.pos_x, inst.pos_z), false);
    wind_t = foliage_wind_phase_time(false);
  }`
      : ""
  }

  let ev = gc_eval_blade(inst, layer, t, u, true, wind_vec, wind_t);

  // Quick_Grass grazing view-space thickening prevents edge-on blades from vanishing
  var wp = ev.world_pos;
  let to_cam = gc_view.camera_pos_exposure.xyz - wp;
  let view_dir_xz = normalize(vec3f(to_cam.x, 0.0, to_cam.z) + vec3f(1e-5, 0.0, 0.0));
  let face_n_xz = normalize(vec3f(ev.world_normal.x, 0.0, ev.world_normal.z) + vec3f(1e-5, 0.0, 0.0));
  let v_dot_n = abs(dot(face_n_xz, view_dir_xz));
  let thicken = pow(1.0 - v_dot_n, 3.0) * smoothstep(0.0, 0.25, 1.0 - v_dot_n);
  let cam_right = vec3f(gc_view.view_matrix[0][0], gc_view.view_matrix[1][0], gc_view.view_matrix[2][0]);
  wp += cam_right * ((u - 0.5) * 2.0 * ev.half_width * 0.42 * thicken);

  out.clip_pos = gc_view.view_projection * vec4f(wp, 1.0);
  out.instance_idx = iid;
  out.blade_uv = vec2f(t, u);
  return out;
}

@fragment
fn fs_ground_cover_vis(
  in: VisVsOut,
  @builtin(front_facing) is_front: bool
) -> @location(0) u32 {
  let t7 = u32(round(saturate(in.blade_uv.x) * 127.0)) & 0x7fu;
  let u5 = u32(round(saturate(in.blade_uv.y) * 31.0)) & 0x1fu;
  let front_bit = select(0u, 1u, is_front);
  return (in.instance_idx & 0x7ffffu) | (t7 << 19u) | (u5 << 26u) | (front_bit << 31u);
}
`;
}

/**
 * Scope 335: 1x full-rate Deferred Compute Shade pass for surviving Channel B ground-cover pixels.
 * Zero overdraw on VSM 13-tap, Bend SSS, Takram Sun, 4-tap IBL, Filament Direct+IBL SSS,
 * exact dual-frame wind TemporalSeed motion vectors, and direct identity write (0xfffffffdu).
 */
export function groundCoverShadeWgsl(options: {
  readonly vsmFilter: VsmFilterMode | null;
  readonly temporal: boolean;
  readonly physicalSun: boolean;
  readonly hasLights: boolean;
  readonly windEnabled: boolean;
  readonly sunShadowMask: boolean;
  readonly surfaceWeather?: boolean;
}): string {
  const useVsm = options.vsmFilter !== null;
  const useTemporal = options.temporal;
  const useSun = options.physicalSun;
  const useLights = options.hasLights;
  const useWind = options.windEnabled;
  const useSunMask = options.sunShadowMask;
  const useWeather = options.surfaceWeather === true;

  const lightingCore = useLights
    ? `const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}`
    : nativeLightingCoreWgsl();

  return /* wgsl */ `
${GROUND_COVER_COMMON_WGSL}
${lightingCore}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${ENVIRONMENT_BRDF_WGSL}
${LINEAR_REC709_TO_REC2020_WGSL}
${useTemporal ? `${PRIMARY_SURFACE_MOTION_WGSL}\n${TEMPORAL_SEED_CODEC_WGSL}` : ""}
${useVsm ? `${FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL}\n${vsmSamplingWgsl(true, options.vsmFilter!)}` : ""}
${useSun ? atmosphereRuntimeWgsl() : ""}
${useWeather ? foliageWeatherWgsl() : ""}
${useWind ? foliageWindConsumerWgsl(3, 0, 1, 2) : ""}

// Group 0: View + Compact 24B Instances + Layer Table + Visibility + Surface Albedo (2 storage buffers)
@group(0) @binding(0) var<uniform> gc_view: GroundCoverViewUniform;
@group(0) @binding(1) var<storage, read> instances: array<GroundCoverInstance>;
@group(0) @binding(2) var<storage, read> layers: array<GroundCoverLayerUniform>;
@group(0) @binding(3) var gc_vis: texture_2d<u32>;
@group(0) @binding(4) var surface_albedo_tex: texture_2d<f32>;
@group(0) @binding(5) var surface_albedo_sampler: sampler;
@group(0) @binding(6) var<uniform> flat_ground_b: vec4f;
@group(0) @binding(7) var gc_depth: texture_depth_2d;
${useSunMask ? `@group(0) @binding(8) var sun_shadow_mask: texture_2d<f32>;` : ""}

// Group 1: Shared Physical Lighting / VSM / IBL (<= 2 storage buffers -> total <= 4 <= 8)
${useLights ? `@group(1) @binding(0) var<storage, read> node: array<u32>;` : ""}
@group(1) @binding(5) var environment_diffuse: texture_2d<f32>;
@group(1) @binding(6) var environment_specular: texture_2d<f32>;
@group(1) @binding(7) var environment_dfg: texture_2d<f32>;
@group(1) @binding(15) var environment_sampler: sampler;
${
  useVsm
    ? `@group(1) @binding(8) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(16) var vsm_atlas_sampler: sampler;`
    : ""
}
${
  useSun
    ? `@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
@group(1) @binding(14) var solar_transmittance: texture_2d<f32>;
@group(1) @binding(20) var solar_sampler: sampler;`
    : ""
}

// Group 2: Output Storage Targets (4/4 storage textures <= 4)
@group(2) @binding(0) var out_hdr: texture_storage_2d<rgba16float, write>;
${
  useTemporal
    ? `@group(2) @binding(1) var out_seed: texture_storage_2d<rg32uint, write>;
@group(2) @binding(2) var out_response: texture_storage_2d<rgba8unorm, write>;
@group(2) @binding(3) var out_identity: texture_storage_2d<r32uint, write>;`
    : ""
}

@compute @workgroup_size(8, 8)
fn cs_ground_cover_shade(@builtin(global_invocation_id) id: vec3u) {
  let extent = vec2u(gc_view.viewport_and_times.xy);
  if (id.x >= extent.x || id.y >= extent.y) {
    return;
  }
  let pixel_i = vec2i(id.xy);
  let packed = textureLoad(gc_vis, pixel_i, 0).x;
  if (packed == GC_VIS_EMPTY) {
    return;
  }
  // Authored 3D mesh ground-cover pixels are shaded with 1x zero-overdraw in the
  // equal-depth PBR render pass; here we emit exact dual-frame wind TemporalSeed and stable identity.
  if ((packed & 0x7ffffu) == GC_VIS_MESH_PIXEL) {
    ${
      useTemporal
        ? `{
      let depth_z = textureLoad(gc_depth, pixel_i, 0);
      let uv_screen = (vec2f(id.xy) + vec2f(0.5)) / gc_view.viewport_and_times.xy;
      let ndc = vec2f(uv_screen.x * 2.0 - 1.0, 1.0 - uv_screen.y * 2.0);
      let clip_w = gc_view.inverse_view_projection * vec4f(ndc, depth_z, 1.0);
      if (abs(clip_w.w) > 1e-6 && depth_z > 0.0) {
        let p_world = clip_w.xyz / clip_w.w;
        var prev_world = p_world;
        let mesh_layer_idx = (packed >> 19u) & 0xfu;
        let mesh_y_norm = f32((packed >> 23u) & 0xffu) * (1.0 / 255.0);
        let mesh_bend_w = pow(mesh_y_norm, 1.55);
        if (mesh_layer_idx < arrayLength(&layers) && mesh_bend_w > 1e-4) {
          let mesh_layer = layers[mesh_layer_idx];
          let mesh_wind_str = mesh_layer.wind_and_size.x;
          let mesh_scale = mesh_layer.wind_and_size.w;
          let mesh_height = max(mesh_layer.shape_params.z, 0.05);
          if (mesh_wind_str > 0.0) {
            var mw_curr = vec2f(0.0);
            var mw_prev = vec2f(0.0);
            ${
              useWind
                ? `if (foliage_wind_is_active()) {
              mw_curr = foliage_wind_sample_2d(p_world.xz, false);
              mw_prev = foliage_wind_sample_2d(p_world.xz, true);
            }`
                : ""
            }
            let delta_wind = (mw_prev - mw_curr) * (0.28 * mesh_wind_str * mesh_height * mesh_scale * mesh_bend_w);
            prev_world += vec3f(delta_wind.x, 0.0, delta_wind.y);
          }
        }
        let pm = primary_surface_motion(
          p_world,
          prev_world,
          id.xy,
          extent,
          gc_view.view_matrix,
          gc_view.previous_view,
          gc_view.previous_projection,
          gc_view.options_and_ground.x > 0.5
        );
        let packed_seed = pack_temporal_seed(select(vec2f(0.0), pm.motion, pm.valid), pm.expected_depth);
        textureStore(out_seed, pixel_i, vec4u(packed_seed, 0u, 0u));
        textureStore(out_response, pixel_i, vec4f(0.0, select(0.0, 1.0, pm.valid), 1.0, select(16.0 / 255.0, 0.0, pm.valid)));
        textureStore(out_identity, pixel_i, vec4u(GC_IDENTITY_SENTINEL, 0u, 0u, 0u));
      }
    }`
        : ""
    }
    return;
  }

  let inst_idx = packed & 0x7ffffu;
  if (inst_idx >= arrayLength(&instances)) {
    return;
  }
  let t = f32((packed >> 19u) & 0x7fu) * (1.0 / 127.0);
  let u = f32((packed >> 26u) & 0x1fu) * (1.0 / 31.0);
  let is_front = ((packed >> 31u) & 1u) != 0u;

  let inst = instances[inst_idx];
  let layer_idx = (inst.ground_and_meta >> 24u) & 0xfu;
  if (layer_idx >= arrayLength(&layers)) {
    return;
  }
  let layer = layers[layer_idx];

  var wind_curr = vec2f(0.0);
  var wind_prev = vec2f(0.0);
  var wind_t_curr = gc_view.viewport_and_times.z;
  var wind_t_prev = gc_view.viewport_and_times.w;
  ${
    useWind
      ? `if (foliage_wind_is_active()) {
    let root_xz = vec2f(inst.pos_x, inst.pos_z);
    wind_curr = foliage_wind_sample_2d(root_xz, false);
    wind_prev = foliage_wind_sample_2d(root_xz, true);
    wind_t_curr = foliage_wind_phase_time(false);
    wind_t_prev = foliage_wind_phase_time(true);
  }`
      : ""
  }

  let ev_curr = gc_eval_blade(inst, layer, t, u, is_front, wind_curr, wind_t_curr);
  let depth_z = textureLoad(gc_depth, pixel_i, 0);
  let uv_screen = (vec2f(id.xy) + vec2f(0.5)) / gc_view.viewport_and_times.xy;
  let ndc = vec2f(uv_screen.x * 2.0 - 1.0, 1.0 - uv_screen.y * 2.0);
  let clip_w = gc_view.inverse_view_projection * vec4f(ndc, depth_z, 1.0);
  let p_world = select(ev_curr.world_pos, clip_w.xyz / clip_w.w, abs(clip_w.w) > 1e-6 && depth_z > 0.0);
  let world_normal = ev_curr.world_normal;
  let cam_pos = gc_view.camera_pos_exposure.xyz;
  let view_dir = normalize(cam_pos - p_world);

  // Blade albedo: base->tip gradient + Voronoi clump tint + central rib crease + Tsushima root ground blend
  let grad_t = pow(t, 1.85);
  var albedo = mix(layer.base_color_roughness.rgb, layer.tip_color_root_ao.rgb, grad_t);
  albedo = mix(albedo, layer.clump_color_curve.rgb * mix(0.55, 1.25, grad_t), ev_curr.clump_tint * 0.35);
  // Subtle per-blade brightness variation + central rib shading (Quick_Grass L87-102)
  let rib = mix(0.86, 1.0, smoothstep(0.0, 0.18, abs(u - 0.5)));
  albedo *= mix(0.82, 1.15, ev_curr.seed) * rib;

  // Root color fusion with underlying terrain (Ghost of Tsushima GDC 2021)
  var ground_col = vec3f(gc_view.options_and_ground.z, gc_view.options_and_ground.w, flat_ground_b.x);
  if (gc_view.options_and_ground.y > 0.5) {
    let surf_uv = saturate((vec2f(inst.pos_x, inst.pos_z) - gc_view.surface_bounds.xy) * gc_view.surface_bounds.zw);
    let srgb_g = textureSampleLevel(surface_albedo_tex, surface_albedo_sampler, surf_uv, 0.0).rgb;
    ground_col = pow(max(srgb_g, vec3f(0.0)), vec3f(2.2));
  }
  let root_col_blend = layer.sss_and_root.w;
  let root_mix = smoothstep(0.0, 0.38, t);
  albedo = mix(mix(albedo, ground_col, root_col_blend), albedo, root_mix);

  var ao = mix(layer.tip_color_root_ao.w, 1.0, pow(t, 1.35));
  // Botanical leaf cuticle optics: waxy glossy upper face vs paler matte underside
  let gc_hue = mix(vec3f(0.84, 1.00, 0.80), vec3f(1.16, 1.03, 0.72), fract(ev_curr.seed * 7.13));
  albedo *= gc_hue;
  if (!is_front) {
    albedo *= vec3f(1.14, 1.12, 1.20);
  }
  let dist_cam = length(cam_pos - p_world);
  let base_r_gc = clamp(layer.base_color_roughness.w, 0.14, 1.0);
  // Distance-aware Specular AA prevents sub-pixel mid/far meadow blades from firing single-pixel specular fireflies
  let spec_aa_r = mix(base_r_gc, max(base_r_gc, 0.78), smoothstep(3.0, 18.0, dist_cam));
  var roughness = select(mix(spec_aa_r, 0.88, 0.55), spec_aa_r, is_front);
  var spec_f0 = select(vec3f(0.012), vec3f(0.036), is_front);

  ${
    useSunMask
      ? `let gc_shadow_sample = textureLoad(sun_shadow_mask, pixel_i, 0);
  let pending_sun = gc_shadow_sample.a > 0.0 && gc_shadow_sample.a <= 0.5;
  let sun_shadow_rgb = select(select(gc_shadow_sample.rgb, vec3f(1.0), gc_shadow_sample.a > 0.5), vec3f(0.0), pending_sun);
  let sun_shadow_vis = select(max(sun_shadow_rgb.r, max(sun_shadow_rgb.g, sun_shadow_rgb.b)),-1.0,pending_sun);`
      : `let sun_shadow_rgb = vec3f(1.0);
  let sun_shadow_vis = 1.0;`
  }

  // Blades thin naturally toward tips -> stronger backlit Filament SSS glow near upper blade
  let tip_thin = mix(0.35, 1.0, t);
  var trans_weight = saturate(layer.subsurface_color_weight.w * tip_thin);
  ${
    useWeather
      ? `{
    let weather_m = ${useSun ? "max(native_physical_sun.world_to_unit * 1000.0, 1.0e-4)" : "1.0"};
    let fw = foliage_apply_ground_cover_weather(
      albedo,
      roughness,
      spec_f0,
      ao,
      trans_weight,
      p_world * weather_m,
      world_normal,
      t
    );
    albedo = fw.albedo;
    roughness = fw.roughness;
    spec_f0 = fw.spec_f0;
    ao = fw.ao;
    trans_weight = fw.trans_weight;
  }`
      : ""
  }

  let no_v = saturate(dot(world_normal, view_dir));
  let dfg = sample_environment_dfg(environment_dfg, environment_sampler, no_v, roughness);

  var mat: StandardMaterial;
  mat.diffuse = albedo;
  mat.roughness = roughness;
  mat.occlusion = ao;
  mat.specularF0 = spec_f0;
  mat.specularF90 = select(0.50, 0.90, is_front);
  mat.energyCompensation = vec3f(1.0);
  mat.emissive = vec3f(0.0);
  mat.translucency = layer.subsurface_color_weight.rgb * gc_hue;
  mat.translucencyWeight = trans_weight;
  mat.subsurfacePower = max(layer.sss_and_root.x, 0.5);
  mat.subsurfaceThickness = saturate(layer.sss_and_root.y * (1.0 - 0.5 * t));
  mat.opacity = 1.0;
  mat.coatNormal = world_normal;
  mat.coatRoughness = 0.04;
  mat.coatFactor = 0.0;
  mat.diffuseRoughness = 0.0;
  mat.f82Tint = vec3f(1.0);
  mat.coatTint = vec3f(1.0);
  mat.coatIor = 1.5;
  mat.coatDarkening = 1.0;
  mat.thinFilmWeight = 0.0;
  mat.thinFilmThicknessNm = 0.0;
  mat.thinFilmIor = 1.3;
  mat.fuzzWeight = 0.0;
  mat.fuzzRoughness = 0.5;
  mat.fuzzColor = vec3f(1.0);
  mat.anisotropyStrength = 0.0;
  mat.anisoTangent = vec3f(0.0);

  var geom: SurfaceGeometry;
  geom.position = p_world;
  geom.shading_normal = world_normal;
  geom.geometric_normal = world_normal;
  geom.view_direction = view_dir;

  var reflected = ReflectedLight(vec3f(0.0), vec3f(0.0));
  ${
    useLights
      ? `{
    var directional_mask = directional_lights_iteration_mask(&node);
    var first_dir = true;
    while (directional_mask != 0u) {
      let dslot = countTrailingZeros(directional_mask);
      directional_mask &= ~(1u << dslot);
      let dsource = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, dslot);
      let dinc = get_directional_light_info(dsource);
      let response = prepare_direct_physical(dinc.direction, geom, mat);
      if (direct_physical_can_contribute(response)) {
        let vis = select(1.0, sun_shadow_vis, first_dir);
        let dir_col = select(dinc.color, dinc.color * select(vec3f(1.0), sun_shadow_rgb / max(sun_shadow_vis, 1.0e-4), sun_shadow_vis > 1.0e-4), first_dir);
        apply_direct_physical_visible(dir_col, vis, response, &reflected);
      }
      first_dir = false;
    }
  }`
      : ""
  }
  ${
    useSun
      ? `{
    let sun_dir = normalize(native_physical_sun.sun_direction_world);
    let response = prepare_direct_physical(sun_dir, geom, mat);
    if (direct_physical_can_contribute(response)) {
      var sun_irr = atmosphere_sun_irradiance(p_world, native_physical_sun, solar_transmittance, solar_sampler);
      var sun_vis = sun_shadow_vis;
      ${
        useSunMask
          ? `sun_irr *= select(vec3f(1.0), sun_shadow_rgb / max(sun_shadow_vis, 1.0e-4), sun_shadow_vis > 1.0e-4);`
          : useVsm
            ? `{
        var inc: GpuPrimitiveTypeTable;
        inc.direction = sun_dir;
        inc.color = vec3f(1.0);
        inc.radius = 0.0;
        inc.distance = 0.0;
        let shadow_pos = p_world + ev_curr.ground_normal * 0.04;
        sun_vis = vsm_sample_qualified_directional(shadow_pos, ev_curr.ground_normal, inc, id.xy).visibility;
      }`
            : ""
      }
      apply_direct_physical_visible(sun_irr, sun_vis, response, &reflected);
    }
  }`
      : ""
  }

  // Indirect IBL + Filament back-scatter IBL SSS modulated by root AO
  let irr_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, world_normal, 0u);
  let refl_dir = reflect(-view_dir, world_normal);
  let rad_env = sample_native_environment_atlas(environment_specular, environment_sampler, refl_dir, roughness);
  let spec_dir_albedo = environment_dfg_multi_scatter(dfg, spec_f0);
  let diff_energy = environment_ibl_diffuse_energy(spec_dir_albedo);
  var indirect_diffuse = irr_env * albedo * diff_energy * RECIPROCAL_PI * ao;
  if (trans_weight > 0.0) {
    let back_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, -world_normal, 0u);
    let back_rough = saturate(roughness + mat.subsurfaceThickness * 0.5);
    let view_dep = sample_native_environment_atlas(environment_specular, environment_sampler, -view_dir, back_rough);
    let sss_att = (1.0 - mat.subsurfaceThickness) * (0.5 * RECIPROCAL_PI);
    indirect_diffuse += mat.translucency * trans_weight * (back_env + view_dep) * sss_att * ao;
  }
  let indirect_specular = rad_env * spec_dir_albedo * ao;
  let linear_rgb = reflected.diffuse + reflected.specular + indirect_diffuse + indirect_specular;
  let rec2020 = clamp(
    eengine_linear_rec709_to_rec2020_fp16_safe(linear_rgb) * gc_view.camera_pos_exposure.w,
    vec3f(0.0),
    vec3f(65504.0)
  );

  textureStore(out_hdr, pixel_i, vec4f(rec2020, 1.0));
  ${
    useTemporal
      ? `{
    let ev_prev = gc_eval_blade(inst, layer, t, u, is_front, wind_prev, wind_t_prev);
    let prev_world = p_world + (ev_prev.world_pos - ev_curr.world_pos);
    let pm = primary_surface_motion(
      p_world,
      prev_world,
      id.xy,
      extent,
      gc_view.view_matrix,
      gc_view.previous_view,
      gc_view.previous_projection,
      gc_view.options_and_ground.x > 0.5
    );
    let packed_seed = pack_temporal_seed(select(vec2f(0.0), pm.motion, pm.valid), pm.expected_depth);
    textureStore(out_seed, pixel_i, vec4u(packed_seed, 0u, 0u));
    textureStore(out_response, pixel_i, vec4f(0.0, select(0.0, 1.0, pm.valid), 1.0, select(16.0 / 255.0, 0.0, pm.valid)));
    // Write deterministic cross-frame stable identity: non-deterministic atomicAdd inst_idx and
    // jitter-varying packed t/u previously forced NativeTemporalSeed hard-reset every frame!
    textureStore(out_identity, pixel_i, vec4u(GC_IDENTITY_SENTINEL, 0u, 0u, 0u));
  }`
      : ""
  }
}
`;
}

const GROUND_COVER_MESH_VERTEX_HELPER_WGSL = /* wgsl */ `
struct GcMeshVertexOut {
  world_pos: vec3f,
  world_normal: vec3f,
  ground_normal: vec3f,
  root_xz: vec2f,
  y_norm: f32,
  clump_tint: f32,
  seed: f32,
  layer_idx: u32,
}

fn gc_eval_mesh_vertex(
  local_pos: vec3f,
  local_norm: vec3f,
  inst: GroundCoverInstance,
  layer: GroundCoverLayerUniform,
  wind_vec: vec2f,
  wind_t: f32
) -> GcMeshVertexOut {
  let root = vec3f(inst.pos_x, inst.pos_y, inst.pos_z);
  let size = unpack2x16float(inst.size_packed);
  let scale = size.x;
  let height_m = max(size.y, 0.05);
  let shape = unpack4x8unorm(inst.shape_packed);
  let yaw = shape.x * GC_TWO_PI;
  let slope_align = shape.y;
  let clump_tint = shape.z;
  let seed = shape.w;
  let ground_n = gc_decode_oct_normal16(inst.ground_and_meta);
  let layer_idx = (inst.ground_and_meta >> 24u) & 0xfu;

  // Smoothly tilt plant basis toward local terrain normal (moss hugs slopes; ferns stay mostly upright)
  let up = normalize(mix(vec3f(0.0, 1.0, 0.0), ground_n, slope_align));
  let raw_fwd = vec3f(cos(yaw), 0.0, sin(yaw));
  let fwd = normalize(raw_fwd - up * dot(raw_fwd, up));
  let right = normalize(cross(up, fwd));

  let sp = local_pos * scale;
  var offset = right * sp.x + up * sp.y + fwd * sp.z;
  let wn = normalize(right * local_norm.x + up * local_norm.y + fwd * local_norm.z);

  // Height-weighted M1 wind sway + subtle leaf flutter: root at y=0 stays strictly pinned
  let y_norm = saturate(local_pos.y / height_m);
  let bend_w = pow(y_norm, 1.55);
  let wind_str = layer.wind_and_size.x;
  let flutter_str = layer.wind_and_size.y;
  if (bend_w > 1e-4 && (wind_str > 0.0 || flutter_str > 0.0)) {
    let bend = vec3f(wind_vec.x, 0.0, wind_vec.y) * (0.28 * wind_str * height_m * scale * bend_w);
    let phase = wind_t * 2.2 + (root.x + offset.x) * 1.1 + (root.z + offset.z) * 0.95 + seed * 1.2;
    let flut = (right * sin(phase) + up * (cos(phase * 1.37) * 0.45)) * (0.012 * flutter_str * scale * bend_w);
    offset += bend + flut;
  }

  return GcMeshVertexOut(root + offset, wn, ground_n, vec2f(inst.pos_x, inst.pos_z), y_norm, clump_tint, seed, layer_idx);
}
`;

/**
 * Scope 333 (Mesh Mode): Hardware-anisotropic coverage-preserving alpha-cutout Depth + Visibility
 * prepass for GPU-scattered authored 3D ground-cover meshes (ferns, grass clumps, moss, branches).
 * Writes exact cutout depth into `groundCoverDepth` (feeding Bend SSS contact shadows!) and
 * marks surviving pixels with `GC_VIS_MESH_PIXEL` in `visibilityTarget`.
 */
export function groundCoverMeshPrepassWgsl(windEnabled: boolean): string {
  return /* wgsl */ `
${GROUND_COVER_COMMON_WGSL}
${GROUND_COVER_MESH_VERTEX_HELPER_WGSL}
${windEnabled ? foliageWindConsumerWgsl(2, 0, 1, 2) : ""}

@group(0) @binding(0) var<uniform> gc_view: GroundCoverViewUniform;
@group(0) @binding(1) var<storage, read> instances: array<GroundCoverInstance>;
@group(0) @binding(2) var<storage, read> layers: array<GroundCoverLayerUniform>;

@group(1) @binding(0) var mesh_albedo_tex: texture_2d<f32>;
@group(1) @binding(1) var mesh_sampler: sampler;
@group(1) @binding(2) var<uniform> mesh_mat: vec4f; // x=alphaCutoff, y=hasNormal, z=heightM, w=slopeAlign

struct MeshPrepassOut {
  @invariant @builtin(position) clip_pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) layer_idx: u32,
  @location(2) y_norm: f32,
}

@vertex
fn vs_ground_cover_mesh_prepass(
  @location(0) local_pos: vec3f,
  @location(1) local_norm: vec3f,
  @location(2) uv: vec2f,
  @builtin(instance_index) iid: u32
) -> MeshPrepassOut {
  let inst = instances[iid];
  let layer_idx = (inst.ground_and_meta >> 24u) & 0xfu;
  let layer = layers[layer_idx];

  var wind_vec = vec2f(0.0);
  var wind_t = gc_view.viewport_and_times.z;
  ${
    windEnabled
      ? `if (foliage_wind_is_active()) {
    wind_vec = foliage_wind_sample_2d(vec2f(inst.pos_x, inst.pos_z), false);
    wind_t = foliage_wind_phase_time(false);
  }`
      : ""
  }

  let ev = gc_eval_mesh_vertex(local_pos, local_norm, inst, layer, wind_vec, wind_t);
  var out: MeshPrepassOut;
  out.clip_pos = gc_view.view_projection * vec4f(ev.world_pos, 1.0);
  out.uv = uv;
  out.layer_idx = ev.layer_idx;
  out.y_norm = ev.y_norm;
  return out;
}

@fragment
fn fs_ground_cover_mesh_prepass(in: MeshPrepassOut) -> @location(0) u32 {
  let alpha_cutoff = mesh_mat.x;
  if (alpha_cutoff > 0.0) {
    let a = textureSample(mesh_albedo_tex, mesh_sampler, in.uv).a;
    if (a < alpha_cutoff) {
      discard;
    }
  }
  let y8 = u32(round(saturate(in.y_norm) * 255.0)) & 0xffu;
  return GC_VIS_MESH_PIXEL | ((in.layer_idx & 0xfu) << 19u) | (y8 << 23u);
}
`;
}

/**
 * Scope 335 (Mesh Mode): 1x zero-overdraw Equal-Depth Physical PBR + Filament Direct/IBL SSS
 * forward shade pass for surviving authored 3D ground-cover mesh pixels.
 * Runs with `depthCompare: "equal", depthWriteEnabled: false` against `groundCoverDepth` populated
 * in Scope 333, with full hardware anisotropic mipmaps, normal maps, VSM x Bend SSS, and Takram sun.
 */
export function groundCoverMeshShadeWgsl(options: {
  readonly vsmFilter: VsmFilterMode | null;
  readonly physicalSun: boolean;
  readonly hasLights: boolean;
  readonly windEnabled: boolean;
  readonly sunShadowMask: boolean;
  readonly surfaceWeather?: boolean;
}): string {
  const useVsm = options.vsmFilter !== null;
  const useSun = options.physicalSun;
  const useLights = options.hasLights;
  const useWind = options.windEnabled;
  const useSunMask = options.sunShadowMask;
  const useWeather = options.surfaceWeather === true;

  const lightingCore = useLights
    ? `const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}`
    : nativeLightingCoreWgsl();

  return /* wgsl */ `
${GROUND_COVER_COMMON_WGSL}
${GROUND_COVER_MESH_VERTEX_HELPER_WGSL}
${lightingCore}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${ENVIRONMENT_BRDF_WGSL}
${LINEAR_REC709_TO_REC2020_WGSL}
${useVsm ? `${FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL}\n${vsmSamplingWgsl(true, options.vsmFilter!)}` : ""}
${useSun ? atmosphereRuntimeWgsl() : ""}
${useWeather ? foliageWeatherWgsl() : ""}
${useWind ? foliageWindConsumerWgsl(3, 0, 1, 2) : ""}

// Group 0: View + Mesh Instances + Layer Table + Surface Albedo + Bend SSS
@group(0) @binding(0) var<uniform> gc_view: GroundCoverViewUniform;
@group(0) @binding(1) var<storage, read> instances: array<GroundCoverInstance>;
@group(0) @binding(2) var<storage, read> layers: array<GroundCoverLayerUniform>;
@group(0) @binding(3) var surface_albedo_tex: texture_2d<f32>;
@group(0) @binding(4) var surface_albedo_sampler: sampler;
@group(0) @binding(5) var<uniform> flat_ground_b: vec4f;
${useSunMask ? `@group(0) @binding(6) var sun_shadow_mask: texture_2d<f32>;` : ""}

// Group 1: Shared Physical Lighting / VSM / IBL (identical binding slots to blade shade)
${useLights ? `@group(1) @binding(0) var<storage, read> node: array<u32>;` : ""}
@group(1) @binding(5) var environment_diffuse: texture_2d<f32>;
@group(1) @binding(6) var environment_specular: texture_2d<f32>;
@group(1) @binding(7) var environment_dfg: texture_2d<f32>;
@group(1) @binding(15) var environment_sampler: sampler;
${
  useVsm
    ? `@group(1) @binding(8) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(16) var vsm_atlas_sampler: sampler;`
    : ""
}
${
  useSun
    ? `@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
@group(1) @binding(14) var solar_transmittance: texture_2d<f32>;
@group(1) @binding(20) var solar_sampler: sampler;`
    : ""
}

// Group 2: Per-species Authored PBR Material Textures
@group(2) @binding(0) var mesh_albedo_tex: texture_2d<f32>;
@group(2) @binding(1) var mesh_normal_tex: texture_2d<f32>;
@group(2) @binding(2) var mesh_sampler: sampler;
@group(2) @binding(3) var<uniform> mesh_mat: vec4f; // x=alphaCutoff, y=hasNormal, z=heightM, w=slopeAlign

struct MeshShadeOut {
  @invariant @builtin(position) clip_pos: vec4f,
  @location(0) world_pos: vec3f,
  @location(1) world_normal: vec3f,
  @location(2) uv: vec2f,
  @location(3) ground_normal: vec3f,
  @location(4) root_xz_y_seed: vec4f,
  @location(5) @interpolate(flat) layer_idx: u32,
  @location(6) clump_tint: f32,
}

@vertex
fn vs_ground_cover_mesh_shade(
  @location(0) local_pos: vec3f,
  @location(1) local_norm: vec3f,
  @location(2) uv: vec2f,
  @builtin(instance_index) iid: u32
) -> MeshShadeOut {
  let inst = instances[iid];
  let layer_idx = (inst.ground_and_meta >> 24u) & 0xfu;
  let layer = layers[layer_idx];

  var wind_vec = vec2f(0.0);
  var wind_t = gc_view.viewport_and_times.z;
  ${
    useWind
      ? `if (foliage_wind_is_active()) {
    wind_vec = foliage_wind_sample_2d(vec2f(inst.pos_x, inst.pos_z), false);
    wind_t = foliage_wind_phase_time(false);
  }`
      : ""
  }

  let ev = gc_eval_mesh_vertex(local_pos, local_norm, inst, layer, wind_vec, wind_t);
  var out: MeshShadeOut;
  out.clip_pos = gc_view.view_projection * vec4f(ev.world_pos, 1.0);
  out.world_pos = ev.world_pos;
  out.world_normal = ev.world_normal;
  out.uv = uv;
  out.ground_normal = ev.ground_normal;
  out.root_xz_y_seed = vec4f(ev.root_xz, ev.y_norm, ev.seed);
  out.layer_idx = ev.layer_idx;
  out.clump_tint = ev.clump_tint;
  return out;
}

fn gc_perturb_normal(n_world: vec3f, pos: vec3f, uv: vec2f, map_n: vec3f) -> vec3f {
  let dp1 = dpdx(pos);
  let dp2 = dpdy(pos);
  let duv1 = dpdx(uv);
  let duv2 = dpdy(uv);
  let dp2perp = cross(dp2, n_world);
  let dp1perp = cross(n_world, dp1);
  let t = dp2perp * duv1.x + dp1perp * duv2.x;
  let b = dp2perp * duv1.y + dp1perp * duv2.y;
  let max_l2 = max(dot(t, t), dot(b, b));
  if (max_l2 < 1e-10) {
    return n_world;
  }
  let invmax = inverseSqrt(max_l2);
  let tn = t * invmax;
  let bn = b * invmax;
  let raw = tn * map_n.x + bn * map_n.y + n_world * max(map_n.z, 0.05);
  let raw_l2 = dot(raw, raw);
  return select(n_world, raw * inverseSqrt(raw_l2), raw_l2 > 1e-8);
}

@fragment
fn fs_ground_cover_mesh_shade(
  in: MeshShadeOut,
  @builtin(front_facing) is_front: bool
) -> @location(0) vec4f {
  let sampled = textureSample(mesh_albedo_tex, mesh_sampler, in.uv);
  let map_n_raw = textureSample(mesh_normal_tex, mesh_sampler, in.uv).xyz * 2.0 - vec3f(1.0);

  let layer = layers[in.layer_idx];
  let p_world = in.world_pos;
  let cam_pos = gc_view.camera_pos_exposure.xyz;
  let v_raw = cam_pos - p_world;
  let v_l2 = dot(v_raw, v_raw);
  let view_dir = select(vec3f(0.0, 0.0, 1.0), v_raw * inverseSqrt(v_l2), v_l2 > 1e-10);
  let gn_l2 = dot(in.ground_normal, in.ground_normal);
  let ground_n = select(vec3f(0.0, 1.0, 0.0), in.ground_normal * inverseSqrt(gn_l2), gn_l2 > 1e-10);
  let y_norm = in.root_xz_y_seed.z;
  let seed = in.root_xz_y_seed.w;

  let bn_l2 = dot(in.world_normal, in.world_normal);
  var base_n = select(ground_n, in.world_normal * inverseSqrt(bn_l2), bn_l2 > 1e-10);
  if (!is_front) {
    base_n = -base_n;
  }
  // Perturb before alpha discard so quad derivatives remain in uniform control flow.
  var world_normal = base_n;
  if (mesh_mat.y > 0.5) {
    world_normal = gc_perturb_normal(base_n, p_world, in.uv, map_n_raw);
  }
  // Geometric + normal-map Specular AA (Kaplanyan & Hill 2016 / Filament) before discard
  // so sub-pixel fronds do not shimmer into white specular salt-and-pepper noise.
  let dn_dx = dpdx(world_normal);
  let dn_dy = dpdy(world_normal);
  let spec_aa_var = dot(dn_dx, dn_dx) + dot(dn_dy, dn_dy);
  if (mesh_mat.x > 0.0 && sampled.a < mesh_mat.x) {
    discard;
  }
  // Gently harmonize normal with terrain slope near root for seamless forest-floor contact
  let root_n_blend = layer.sss_and_root.z * (1.0 - smoothstep(0.0, 0.45, y_norm));
  let blended_n = mix(world_normal, ground_n, root_n_blend);
  let blended_l2 = dot(blended_n, blended_n);
  world_normal = select(ground_n, blended_n * inverseSqrt(blended_l2), blended_l2 > 1e-8);

  // Authentic PBR texture albedo with botanical per-clump hue/luma variation, underside lift & root blend
  let clump_hue = mix(vec3f(0.84, 1.00, 0.80), vec3f(1.16, 1.03, 0.72), fract(seed * 7.13 + in.clump_tint * 0.37));
  var albedo = sampled.rgb * layer.base_color_roughness.rgb * clump_hue;
  albedo *= mix(0.82, 1.16, seed);
  albedo = mix(albedo, albedo * mix(vec3f(0.86, 0.90, 0.80), layer.clump_color_curve.rgb * 2.4, 0.45), in.clump_tint * 0.25);
  if (!is_front) {
    albedo *= vec3f(1.14, 1.12, 1.20);
  }

  var ground_col = vec3f(gc_view.options_and_ground.z, gc_view.options_and_ground.w, flat_ground_b.x);
  if (gc_view.options_and_ground.y > 0.5) {
    let surf_uv = saturate((in.root_xz_y_seed.xy - gc_view.surface_bounds.xy) * gc_view.surface_bounds.zw);
    let srgb_g = textureSampleLevel(surface_albedo_tex, surface_albedo_sampler, surf_uv, 0.0).rgb;
    ground_col = pow(max(srgb_g, vec3f(0.0)), vec3f(2.2));
  }
  let root_col_blend = layer.sss_and_root.w * (1.0 - smoothstep(0.0, 0.30, y_norm));
  albedo = mix(albedo, ground_col, root_col_blend);

  var ao = mix(layer.tip_color_root_ao.w, 1.0, smoothstep(0.0, 0.50, y_norm));
  let base_r = clamp(layer.base_color_roughness.w, 0.14, 1.0);
  let eff_base_r = select(mix(base_r, 0.84, 0.55), base_r, is_front);
  // M1 Kaplanyan/Toksvig Specular AA: add slope variance in alpha^2 = r^4 space (not linear alpha).
  let eff_base_a = eff_base_r * eff_base_r;
  var roughness = sqrt(sqrt(clamp(eff_base_a * eff_base_a + min(spec_aa_var * 0.25, 0.18), 0.00038416, 1.0)));
  var spec_f0 = select(vec3f(0.012), vec3f(0.036), is_front);

  let pixel_i = vec2i(in.clip_pos.xy);
  let pixel_u = vec2u(in.clip_pos.xy);
  ${
    useSunMask
      ? `let gc_shadow_sample = textureLoad(sun_shadow_mask, pixel_i, 0);
  let pending_sun = gc_shadow_sample.a > 0.0 && gc_shadow_sample.a <= 0.5;
  let sun_shadow_rgb = select(select(gc_shadow_sample.rgb, vec3f(1.0), gc_shadow_sample.a > 0.5), vec3f(0.0), pending_sun);
  let sun_shadow_vis = select(max(sun_shadow_rgb.r, max(sun_shadow_rgb.g, sun_shadow_rgb.b)),-1.0,pending_sun);`
      : `let sun_shadow_rgb = vec3f(1.0);
  let sun_shadow_vis = 1.0;`
  }

  var trans_weight = saturate(layer.subsurface_color_weight.w * mix(0.45, 1.0, y_norm));
  ${
    useWeather
      ? `{
    let weather_m = ${useSun ? "max(native_physical_sun.world_to_unit * 1000.0, 1.0e-4)" : "1.0"};
    let fw = foliage_apply_ground_cover_weather(
      albedo,
      roughness,
      spec_f0,
      ao,
      trans_weight,
      p_world * weather_m,
      world_normal,
      y_norm
    );
    albedo = fw.albedo;
    roughness = fw.roughness;
    spec_f0 = fw.spec_f0;
    ao = fw.ao;
    trans_weight = fw.trans_weight;
  }`
      : ""
  }

  let no_v = saturate(dot(world_normal, view_dir));
  let dfg = sample_environment_dfg(environment_dfg, environment_sampler, no_v, roughness);

  var mat: StandardMaterial;
  mat.diffuse = albedo;
  mat.roughness = roughness;
  mat.occlusion = ao;
  mat.specularF0 = spec_f0;
  mat.specularF90 = select(0.50, 0.90, is_front);
  mat.energyCompensation = vec3f(1.0);
  mat.emissive = vec3f(0.0);
  mat.translucency = albedo * layer.subsurface_color_weight.rgb * 2.0;
  mat.translucencyWeight = trans_weight;
  mat.subsurfacePower = max(layer.sss_and_root.x, 0.5);
  mat.subsurfaceThickness = saturate(layer.sss_and_root.y);
  mat.opacity = 1.0;
  mat.coatNormal = world_normal;
  mat.coatRoughness = 0.04;
  mat.coatFactor = 0.0;
  mat.diffuseRoughness = 0.0;
  mat.f82Tint = vec3f(1.0);
  mat.coatTint = vec3f(1.0);
  mat.coatIor = 1.5;
  mat.coatDarkening = 1.0;
  mat.thinFilmWeight = 0.0;
  mat.thinFilmThicknessNm = 0.0;
  mat.thinFilmIor = 1.3;
  mat.fuzzWeight = 0.0;
  mat.fuzzRoughness = 0.5;
  mat.fuzzColor = vec3f(1.0);
  mat.anisotropyStrength = 0.0;
  mat.anisoTangent = vec3f(0.0);

  var geom: SurfaceGeometry;
  geom.position = p_world;
  geom.shading_normal = world_normal;
  geom.geometric_normal = base_n;
  geom.view_direction = view_dir;

  var reflected = ReflectedLight(vec3f(0.0), vec3f(0.0));
  ${
    useLights
      ? `{
    var directional_mask = directional_lights_iteration_mask(&node);
    var first_dir = true;
    while (directional_mask != 0u) {
      let dslot = countTrailingZeros(directional_mask);
      directional_mask &= ~(1u << dslot);
      let dsource = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, dslot);
      let dinc = get_directional_light_info(dsource);
      let response = prepare_direct_physical(dinc.direction, geom, mat);
      if (direct_physical_can_contribute(response)) {
        let vis = select(1.0, sun_shadow_vis, first_dir);
        let dir_col = select(dinc.color, dinc.color * select(vec3f(1.0), sun_shadow_rgb / max(sun_shadow_vis, 1.0e-4), sun_shadow_vis > 1.0e-4), first_dir);
        apply_direct_physical_visible(dir_col, vis, response, &reflected);
      }
      first_dir = false;
    }
  }`
      : ""
  }
  ${
    useSun
      ? `{
    let sun_dir = normalize(native_physical_sun.sun_direction_world);
    let response = prepare_direct_physical(sun_dir, geom, mat);
    if (direct_physical_can_contribute(response)) {
      var sun_irr = atmosphere_sun_irradiance(p_world, native_physical_sun, solar_transmittance, solar_sampler);
      var sun_vis = sun_shadow_vis;
      ${
        useSunMask
          ? `sun_irr *= select(vec3f(1.0), sun_shadow_rgb / max(sun_shadow_vis, 1.0e-4), sun_shadow_vis > 1.0e-4);`
          : useVsm
            ? `{
        var inc: GpuPrimitiveTypeTable;
        inc.direction = sun_dir;
        inc.color = vec3f(1.0);
        inc.radius = 0.0;
        inc.distance = 0.0;
        let shadow_pos = p_world + ground_n * 0.04;
        sun_vis = vsm_sample_qualified_directional(shadow_pos, ground_n, inc, pixel_u).visibility;
      }`
            : ""
      }
      apply_direct_physical_visible(sun_irr, sun_vis, response, &reflected);
    }
  }`
      : ""
  }

  let irr_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, world_normal, 0u);
  let refl_dir = reflect(-view_dir, world_normal);
  let rad_env = sample_native_environment_atlas(environment_specular, environment_sampler, refl_dir, roughness);
  let spec_dir_albedo = environment_dfg_multi_scatter(dfg, spec_f0);
  let diff_energy = environment_ibl_diffuse_energy(spec_dir_albedo);
  var indirect_diffuse = irr_env * albedo * diff_energy * RECIPROCAL_PI * ao;
  if (trans_weight > 0.0) {
    let back_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, -world_normal, 0u);
    let back_rough = saturate(roughness + mat.subsurfaceThickness * 0.5);
    let view_dep = sample_native_environment_atlas(environment_specular, environment_sampler, -view_dir, back_rough);
    let sss_att = (1.0 - mat.subsurfaceThickness) * (0.5 * RECIPROCAL_PI);
    indirect_diffuse += mat.translucency * trans_weight * (back_env + view_dep) * sss_att * ao;
  }
  let indirect_specular = rad_env * spec_dir_albedo * ao;
  let linear_rgb = reflected.diffuse + reflected.specular + indirect_diffuse + indirect_specular;
  let rec2020 = clamp(
    eengine_linear_rec709_to_rec2020_fp16_safe(linear_rgb) * gc_view.camera_pos_exposure.w,
    vec3f(0.0),
    vec3f(65504.0)
  );
  return vec4f(rec2020, 1.0);
}
`;
}
