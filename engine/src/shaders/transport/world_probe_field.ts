/**
 * Non-Negative Octahedral World Radiance Cache (Wicked Engine / RTXGI DDGI MIT
 * + Godot HDDAGI MIT hit-cache).
 *
 * Each active sparse region-corner probe owns:
 *   - 6x6 octahedral incoming radiance (`rgb9e5`, strictly non-negative)
 *   - 6x6 octahedral Chebyshev depth moments (`pack2x16float(meanDist, meanDistSq)`)
 *   - 6x6 persistent Godot-style hit-cache (sky or `HddaSurfaceCache` face address)
 *   - Pre-convolved strictly non-negative L1 irradiance moments (`c0`, `c1r`, `c1g`, `c1b`)
 *
 * Attribution:
 *   - Wicked Engine DDGI (MIT): https://github.com/turanszkij/WickedEngine
 *   - NVIDIA RTXGI DDGI (MIT): https://github.com/NVIDIAGameWorks/RTXGI-DDGI
 *   - Godot HDDAGI hit-cache (MIT, commit 404787a6a)
 */
import {
  WORLD_PROBE_LIMIT,
  WORLD_PROBE_SPATIAL_WGSL,
  worldProbeSpatialBindingsWgsl
} from "./world_probe_spatial.js";
import { HDDA_SPARSE_GEOMETRY_WGSL, hddaSparseGeometryBindingsWgsl } from "./hdda_sparse_geometry.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../native/native_environment_sample.js";

export const WORLD_PROBE_OCT_DIM = 6;
export const WORLD_PROBE_OCT_TEXELS = WORLD_PROBE_OCT_DIM * WORLD_PROBE_OCT_DIM; // 36
// 36*4 (radiance) + 36*4 (depthMoments) + 36*4 (hitCache) + 4*16 (L1 SH) = 496 bytes
export const WORLD_PROBE_RECORD_BYTES = WORLD_PROBE_OCT_TEXELS * 12 + 64;
export const WORLD_PROBE_UPDATE_PARAMS_BYTES = 32;

export const TRANSPORT_PACKING_WGSL = /* wgsl */ `
const TRANSPORT_PI: f32 = 3.14159265358979323846;
const TRANSPORT_INV_PI: f32 = 0.31830988618379067154;

fn transport_finite_vec3(v: vec3f) -> bool {
  return all(v >= vec3f(0.0)) && all(v < vec3f(1.0e30));
}

fn transport_pack_rgb9e5(rgb_in: vec3f) -> u32 {
  let rgb = clamp(select(vec3f(0.0), rgb_in, transport_finite_vec3(rgb_in)), vec3f(0.0), vec3f(65408.0));
  let max_c = max(rgb.r, max(rgb.g, rgb.b));
  if (max_c < 1.0e-7) {
    return 0u;
  }
  let exp_raw = max(-15.0, floor(log2(max_c))) + 1.0;
  var exp_biased = i32(exp_raw) + 15;
  var scale = exp2(f32(exp_biased - 15 - 9));
  var r = u32(floor(rgb.r / scale + 0.5));
  var g = u32(floor(rgb.g / scale + 0.5));
  var b = u32(floor(rgb.b / scale + 0.5));
  if (max(r, max(g, b)) >= 512u) {
    exp_biased += 1;
    scale *= 2.0;
    r = u32(floor(rgb.r / scale + 0.5));
    g = u32(floor(rgb.g / scale + 0.5));
    b = u32(floor(rgb.b / scale + 0.5));
  }
  let e = u32(clamp(exp_biased, 0, 31));
  return (min(r, 511u)) | (min(g, 511u) << 9u) | (min(b, 511u) << 18u) | (e << 27u);
}

// Reserves 0u for uncaptured/invalid; valid black encodes as exponent=1, mantissa=0
// which unpacks identically to vec3f(0.0) without branching.
fn transport_pack_valid_rgb9e5(rgb_in: vec3f) -> u32 {
  let p = transport_pack_rgb9e5(rgb_in);
  return select(p, 1u << 27u, p == 0u);
}

fn transport_unpack_rgb9e5(w: u32) -> vec3f {
  let e = i32((w >> 27u) & 31u);
  let scale = exp2(f32(e - 24));
  let r = f32(w & 511u);
  let g = f32((w >> 9u) & 511u);
  let b = f32((w >> 18u) & 511u);
  return vec3f(r, g, b) * scale;
}

fn transport_oct_encode_snorm(n: vec3f) -> vec2f {
  let inv_l1 = 1.0 / max(abs(n.x) + abs(n.y) + abs(n.z), 1e-6);
  var p = n.xy * inv_l1;
  if (n.z < 0.0) {
    let sx = select(-1.0, 1.0, p.x >= 0.0);
    let sy = select(-1.0, 1.0, p.y >= 0.0);
    p = (vec2f(1.0) - abs(p.yx)) * vec2f(sx, sy);
  }
  return p;
}

fn transport_oct_decode_snorm(p: vec2f) -> vec3f {
  var n = vec3f(p.x, p.y, 1.0 - abs(p.x) - abs(p.y));
  if (n.z < 0.0) {
    let sx = select(-1.0, 1.0, n.x >= 0.0);
    let sy = select(-1.0, 1.0, n.y >= 0.0);
    let ox = (1.0 - abs(n.y)) * sx;
    let oy = (1.0 - abs(n.x)) * sy;
    n.x = ox;
    n.y = oy;
  }
  return normalize(n);
}

fn transport_oct_encode_uv(n: vec3f) -> vec2f {
  return transport_oct_encode_snorm(n) * 0.5 + vec2f(0.5);
}

fn transport_oct_decode_uv(uv: vec2f) -> vec3f {
  return transport_oct_decode_snorm(uv * 2.0 - vec2f(1.0));
}

fn transport_pack_oct8(n: vec3f) -> u32 {
  let e = clamp(transport_oct_encode_snorm(n), vec2f(-1.0), vec2f(1.0));
  let q = vec2u(round((e * 0.5 + vec2f(0.5)) * 255.0));
  return (q.x & 255u) | ((q.y & 255u) << 8u);
}

fn transport_unpack_oct8(packed: u32) -> vec3f {
  let q = vec2f(f32(packed & 255u), f32((packed >> 8u) & 255u)) * (2.0 / 255.0) - vec2f(1.0);
  return transport_oct_decode_snorm(q);
}

// Strictly non-negative, energy-conserving L1 irradiance reconstruction
// (Geomerics / Sloan nonlinear L1 normalized to match constant, hemisphere,
// and Dirac limits with zero ringing).
fn transport_l1_channel_irradiance(c0: f32, c1: vec3f, n: vec3f) -> f32 {
  if (!(c0 > 0.0)) {
    return 0.0;
  }
  let len1 = length(c1);
  let q = clamp(len1 / max(c0, 1.0e-7), 0.0, 1.0);
  let cos_a = select(0.0, dot(c1, n) / max(len1, 1.0e-7), len1 > 1.0e-7);
  let a = clamp(0.5 * (1.0 + cos_a), 0.0, 1.0);
  let p = 1.0 + 2.0 * q;
  return TRANSPORT_PI * c0 * ((1.0 - q) + q * (p + 1.0) * pow(a, p));
}

fn transport_l1_irradiance(c0: vec3f, c1r: vec3f, c1g: vec3f, c1b: vec3f, n: vec3f) -> vec3f {
  return vec3f(
    transport_l1_channel_irradiance(c0.r, c1r, n),
    transport_l1_channel_irradiance(c0.g, c1g, n),
    transport_l1_channel_irradiance(c0.b, c1b, n)
  );
}
`;

export const WORLD_PROBE_FIELD_TYPES_WGSL = /* wgsl */ `
${TRANSPORT_PACKING_WGSL}

const WP_OCT_DIM: u32 = ${WORLD_PROBE_OCT_DIM}u;
const WP_OCT_TEXELS: u32 = ${WORLD_PROBE_OCT_TEXELS}u;

struct WorldProbeRecord {
  radiance: array<u32, ${WORLD_PROBE_OCT_TEXELS}>,
  depthMoments: array<u32, ${WORLD_PROBE_OCT_TEXELS}>,
  hitCache: array<u32, ${WORLD_PROBE_OCT_TEXELS}>,
  l1C0: vec4f,  // rgb = c0, w = validWeight (0..1)
  l1C1R: vec4f, // xyz = c1 red, w = epoch
  l1C1G: vec4f, // xyz = c1 green, w = reserved
  l1C1B: vec4f, // xyz = c1 blue, w = reserved
}
`;

/**
 * Read-only world probe bindings and RTXGI/Wicked MIT Chebyshev trilinear
 * sampling helpers (`worldProbeSampleIrradiance` & `worldProbeSampleRadiance`).
 */
export function worldProbeFieldBindingsWgsl(group: number, firstBinding: number): string {
  return /* wgsl */ `
${WORLD_PROBE_SPATIAL_WGSL}
${WORLD_PROBE_FIELD_TYPES_WGSL}
${worldProbeSpatialBindingsWgsl(group, firstBinding)}
@group(${group}) @binding(${firstBinding + 2}) var<storage, read> worldProbes: array<WorldProbeRecord>;

fn wp_oct_sample_depth(probeIndex: u32, dir: vec3f) -> vec2f {
  let uv = transport_oct_encode_uv(dir) * f32(WP_OCT_DIM);
  let coord = clamp(vec2i(floor(uv)), vec2i(0), vec2i(i32(WP_OCT_DIM) - 1));
  return unpack2x16float(worldProbes[probeIndex].depthMoments[u32(coord.y) * WP_OCT_DIM + u32(coord.x)]);
}

fn wp_oct_sample_radiance(probeIndex: u32, dir: vec3f) -> vec3f {
  let uv = transport_oct_encode_uv(dir) * f32(WP_OCT_DIM) - vec2f(0.5);
  let lo = clamp(vec2i(floor(uv)), vec2i(0), vec2i(i32(WP_OCT_DIM) - 1));
  let hi = min(lo + vec2i(1), vec2i(i32(WP_OCT_DIM) - 1));
  let f = clamp(uv - vec2f(lo), vec2f(0.0), vec2f(1.0));
  let idx = array<u32, 4>(
    u32(lo.y) * WP_OCT_DIM + u32(lo.x),
    u32(lo.y) * WP_OCT_DIM + u32(hi.x),
    u32(hi.y) * WP_OCT_DIM + u32(lo.x),
    u32(hi.y) * WP_OCT_DIM + u32(hi.x)
  );
  let w = array<f32, 4>(
    (1.0 - f.x) * (1.0 - f.y),
    f.x * (1.0 - f.y),
    (1.0 - f.x) * f.y,
    f.x * f.y
  );
  var sum = vec3f(0.0);
  var sumW = 0.0;
  for (var k = 0u; k < 4u; k++) {
    let raw = worldProbes[probeIndex].radiance[idx[k]];
    if (raw != 0u) {
      sum += transport_unpack_rgb9e5(raw) * w[k];
      sumW += w[k];
    }
  }
  if (sumW > 1.0e-5) {
    return sum / sumW;
  }
  return worldProbes[probeIndex].l1C0.rgb;
}

fn wp_chebyshev_weight(probeIndex: u32, biasedPos: vec3f, normal: vec3f, probePos: vec3f, trilinear: f32) -> f32 {
  let toProbe = probePos - biasedPos;
  let dist = length(toProbe);
  if (!(dist > 1.0e-5)) {
    return trilinear;
  }
  let dirToProbe = toProbe / dist;
  // Tight backface rejection prevents sky-exposed roof/exterior probes from
  // leaking through thin ceilings or walls into dark interiors.
  let ndp = dot(normal, dirToProbe);
  if (ndp < -0.05) {
    return 0.0;
  }
  let wrap = max(0.0, ndp);
  var w = trilinear * (wrap * wrap + 0.002);
  let moments = wp_oct_sample_depth(probeIndex, -dirToProbe);
  let mean = moments.x;
  if (mean > 0.0 && dist > mean) {
    let variance = max(abs(moments.y - mean * mean), 0.008);
    let diff = dist - mean;
    var cheb = variance / (variance + diff * diff);
    cheb = max(cheb * cheb * cheb, 0.0);
    w *= cheb;
  }
  if (w < 0.02) {
    w *= w * 50.0;
  }
  return max(w, 0.0);
}

fn worldProbeSampleIrradiance(worldPos: vec3f, normal: vec3f) -> vec4f {
  if (wp_probe_count() == 0u) {
    return vec4f(0.0);
  }
  let origin = bitcast<vec3f>(vec3u(spatial[4], spatial[5], spatial[6]));
  let spacing = bitcast<f32>(spatial[7]);
  let dims = vec3u(spatial[0], spatial[1], spatial[2]);
  if (!(spacing > 0.0) || any(dims < vec3u(2u))) {
    return vec4f(0.0);
  }
  let biasedPos = worldPos + normal * (spacing * 0.06);
  let q = (biasedPos - origin) / spacing;
  if (!all(abs(q) < vec3f(1.0e20)) || any(q < vec3f(0.0)) || any(q >= vec3f(dims - vec3u(1u)))) {
    return vec4f(0.0);
  }
  let base = vec3u(floor(q));
  let frac = fract(q);
  let activeEpoch = spatial[12];
  let layoutEpoch = spatial[13];
  var sumC0 = vec3f(0.0);
  var sumC1R = vec3f(0.0);
  var sumC1G = vec3f(0.0);
  var sumC1B = vec3f(0.0);
  var sumW = 0.0;
  var fbC0 = vec3f(0.0);
  var fbC1R = vec3f(0.0);
  var fbC1G = vec3f(0.0);
  var fbC1B = vec3f(0.0);
  var fbW = 0.0;

  for (var k = 0u; k < 8u; k++) {
    let corner = vec3u(k & 1u, (k >> 1u) & 1u, (k >> 2u) & 1u);
    let c = base + corner;
    let triV = select(vec3f(1.0) - frac, frac, corner != vec3u(0u));
    let tri = triV.x * triV.y * triV.z;
    if (!(tri > 0.0)) {
      continue;
    }
    let idx = wp_find_probe(1u + wp_index(c, dims));
    if (idx >= wp_probe_count() || spatial[WP_ACTIVE + idx] != activeEpoch) {
      continue;
    }
    let st = probeStates[idx];
    if (!(st.position.w > 0.0) || st.status.y != layoutEpoch) {
      continue;
    }
    let c0 = worldProbes[idx].l1C0;
    if (!(c0.w > 0.0)) {
      continue;
    }
    let c1r = worldProbes[idx].l1C1R.xyz;
    let c1g = worldProbes[idx].l1C1G.xyz;
    let c1b = worldProbes[idx].l1C1B.xyz;
    let w = wp_chebyshev_weight(idx, biasedPos, normal, st.position.xyz, tri);
    sumC0 += c0.rgb * w;
    sumC1R += c1r * w;
    sumC1G += c1g * w;
    sumC1B += c1b * w;
    sumW += w;
    let toProbe = st.position.xyz - biasedPos;
    let frontSide = dot(normal, toProbe) >= -0.05 * length(toProbe);
    if (frontSide) {
      fbC0 += c0.rgb * tri;
      fbC1R += c1r * tri;
      fbC1G += c1g * tri;
      fbC1B += c1b * tri;
      fbW += tri;
    }
  }
  if (sumW > 1.0e-5) {
    let invW = 1.0 / sumW;
    let irr = transport_l1_irradiance(sumC0 * invW, sumC1R * invW, sumC1G * invW, sumC1B * invW, normal);
    return vec4f(max(irr, vec3f(0.0)), 1.0);
  }
  if (fbW > 1.0e-5) {
    let invW = 1.0 / fbW;
    let irr = transport_l1_irradiance(fbC0 * invW, fbC1R * invW, fbC1G * invW, fbC1B * invW, normal);
    return vec4f(max(irr, vec3f(0.0)), 0.5);
  }
  return vec4f(0.0);
}

fn worldProbeSampleRadiance(worldPos: vec3f, normal: vec3f, rayDir: vec3f) -> vec4f {
  if (wp_probe_count() == 0u) {
    return vec4f(0.0);
  }
  let origin = bitcast<vec3f>(vec3u(spatial[4], spatial[5], spatial[6]));
  let spacing = bitcast<f32>(spatial[7]);
  let dims = vec3u(spatial[0], spatial[1], spatial[2]);
  if (!(spacing > 0.0) || any(dims < vec3u(2u))) {
    return vec4f(0.0);
  }
  let biasedPos = worldPos + normal * (spacing * 0.06);
  let q = (biasedPos - origin) / spacing;
  if (!all(abs(q) < vec3f(1.0e20)) || any(q < vec3f(0.0)) || any(q >= vec3f(dims - vec3u(1u)))) {
    return vec4f(0.0);
  }
  let base = vec3u(floor(q));
  let frac = fract(q);
  let activeEpoch = spatial[12];
  let layoutEpoch = spatial[13];
  var sumRad = vec3f(0.0);
  var sumW = 0.0;
  var fallbackRad = vec3f(0.0);
  var fallbackW = 0.0;

  for (var k = 0u; k < 8u; k++) {
    let corner = vec3u(k & 1u, (k >> 1u) & 1u, (k >> 2u) & 1u);
    let c = base + corner;
    let triV = select(vec3f(1.0) - frac, frac, corner != vec3u(0u));
    let tri = triV.x * triV.y * triV.z;
    if (!(tri > 0.0)) {
      continue;
    }
    let idx = wp_find_probe(1u + wp_index(c, dims));
    if (idx >= wp_probe_count() || spatial[WP_ACTIVE + idx] != activeEpoch) {
      continue;
    }
    let st = probeStates[idx];
    if (!(st.position.w > 0.0) || st.status.y != layoutEpoch) {
      continue;
    }
    if (!(worldProbes[idx].l1C0.w > 0.0)) {
      continue;
    }
    let rad = wp_oct_sample_radiance(idx, rayDir);
    let w = wp_chebyshev_weight(idx, biasedPos, normal, st.position.xyz, tri);
    sumRad += rad * w;
    sumW += w;
    let toProbe = st.position.xyz - biasedPos;
    if (dot(normal, toProbe) >= -0.05 * length(toProbe)) {
      fallbackRad += rad * tri;
      fallbackW += tri;
    }
  }
  if (sumW > 1.0e-5) {
    return vec4f(max(sumRad / sumW, vec3f(0.0)), 1.0);
  }
  if (fallbackW > 1.0e-5) {
    return vec4f(max(fallbackRad / fallbackW, vec3f(0.0)), 0.5);
  }
  return vec4f(0.0);
}
`;
}

export const WORLD_PROBE_COMPACT_WGSL = /* wgsl */ `
${WORLD_PROBE_SPATIAL_WGSL}

struct CompactParams {
  frame: u32,
  flags: u32,
  demandCap: u32,
  reserved: u32,
  maxTraceDist: f32,
  pad0: f32,
  pad1: f32,
  pad2: f32,
}

@group(0) @binding(0) var<storage, read> spatial: array<u32>;
@group(0) @binding(1) var<storage, read> probeStates: array<WorldProbeState>;
@group(0) @binding(2) var<storage, read_write> activeProbes: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> activeArgs: array<u32, 4>;
@group(0) @binding(4) var<uniform> params: CompactParams;

@compute @workgroup_size(64)
fn compact(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  if (slot >= WP_CAP || slot >= arrayLength(&probeStates) || spatial[8] != 1u) {
    return;
  }
  if (spatial[WP_ACTIVE + slot] != spatial[12]) {
    return;
  }
  let st = probeStates[slot];
  if (!(st.position.w > 0.0) || st.status.y != spatial[13]) {
    return;
  }
  // Stagger steady-state probe updates in compact itself so update_octahedral_and_l1
  // launches zero idle workgroups (100% active on frames 0..1, dirty probes, or edits).
  let urgent = params.frame < 2u || (params.flags & 7u) != 0u || (st.status.w & 2u) != 0u;
  if (!urgent && ((slot & 3u) != (params.frame & 3u))) {
    return;
  }
  let outIdx = atomicAdd(&activeProbes[0], 1u);
  if (4u + outIdx < arrayLength(&activeProbes)) {
    atomicStore(&activeProbes[4u + outIdx], slot);
  }
}

@compute @workgroup_size(1)
fn finalize_args() {
  let cap = select(0u, arrayLength(&activeProbes) - 4u, arrayLength(&activeProbes) > 4u);
  let count = min(atomicLoad(&activeProbes[0]), cap);
  activeArgs[0] = count;
  activeArgs[1] = 1u;
  activeArgs[2] = 1u;
  activeArgs[3] = count;
}
`;

export const WORLD_PROBE_UPDATE_WGSL = /* wgsl */ `
${WORLD_PROBE_SPATIAL_WGSL}
${WORLD_PROBE_FIELD_TYPES_WGSL}
${HDDA_SPARSE_GEOMETRY_WGSL}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${hddaSparseGeometryBindingsWgsl(0, 5, 8)}

struct WorldProbeUpdateParams {
  frame: u32,
  flags: u32,        // bit0=reset, bit1=lightingChanged, bit2=geometryChanged
  demandCap: u32,
  reserved: u32,
  maxTraceDist: f32,
  reservedF0: f32,
  reservedF1: f32,
  reservedF2: f32,
}

@group(0) @binding(0) var<uniform> params: WorldProbeUpdateParams;
@group(0) @binding(1) var<uniform> domain: HddaDomain;
@group(0) @binding(2) var<storage, read> activeProbes: array<u32>;
@group(0) @binding(3) var<storage, read> probeStates: array<WorldProbeState>;
@group(0) @binding(4) var<storage, read_write> worldProbes: array<WorldProbeRecord>;
@group(0) @binding(9) var<storage, read> coarseFaces: array<u32>;
@group(0) @binding(10) var<storage, read> surfaceRadiance: array<u32>;
@group(0) @binding(11) var<storage, read_write> demandMarks: array<atomic<u32>>;
@group(0) @binding(12) var<storage, read_write> demandQueue: array<atomic<u32>>;
@group(0) @binding(13) var skyAtlas: texture_2d<f32>;
@group(0) @binding(14) var skySampler: sampler;

var<workgroup> wg_c0: array<vec3f, ${WORLD_PROBE_OCT_TEXELS}>;
var<workgroup> wg_c1r: array<vec3f, ${WORLD_PROBE_OCT_TEXELS}>;
var<workgroup> wg_c1g: array<vec3f, ${WORLD_PROBE_OCT_TEXELS}>;
var<workgroup> wg_c1b: array<vec3f, ${WORLD_PROBE_OCT_TEXELS}>;
var<workgroup> wg_weight: array<f32, ${WORLD_PROBE_OCT_TEXELS}>;

fn wp_rng_hash(v: u32) -> u32 {
  var x = v;
  x ^= x >> 16u;
  x *= 0x7feb352du;
  x ^= x >> 15u;
  x *= 0x846ca68bu;
  x ^= x >> 16u;
  return x;
}

fn wp_r2_jitter(seed: u32) -> vec2f {
  let h0 = wp_rng_hash(seed);
  let h1 = wp_rng_hash(h0 ^ 0x9e3779b9u);
  return vec2f(f32(h0 & 0xffffu), f32(h1 & 0xffffu)) * (1.0 / 65536.0) - vec2f(0.5);
}

fn wp_enqueue_face_demand(addr: u32) {
  let wordIdx = addr >> 5u;
  if (wordIdx >= arrayLength(&demandMarks)) {
    return;
  }
  let bit = 1u << (addr & 31u);
  let prev = atomicOr(&demandMarks[wordIdx], bit);
  if ((prev & bit) == 0u) {
    let dst = atomicAdd(&demandQueue[0], 1u);
    if (dst < params.demandCap && 8u + dst < arrayLength(&demandQueue)) {
      atomicStore(&demandQueue[8u + dst], addr);
    }
  }
}

fn wp_pick_surface_face(slot: u32, entryFace: u32, rayDir: vec3f) -> u32 {
  let mask = coarseFaces[slot];
  if (mask == 0u) {
    return 6u;
  }
  if (entryFace < 6u && (mask & (1u << entryFace)) != 0u) {
    return entryFace;
  }
  let back = -rayDir;
  var bestFace = 6u;
  var bestScore = -2.0;
  for (var f = 0u; f < 6u; f++) {
    if ((mask & (1u << f)) == 0u) {
      continue;
    }
    let score = dot(hdda_face_normal(f), back);
    if (score > bestScore) {
      bestScore = score;
      bestFace = f;
    }
  }
  return bestFace;
}

// Equal-area spherical solid-angle Jacobian for uniform octahedral grid texel.
fn wp_oct_texel_weight(uv: vec2f) -> f32 {
  let p = uv * 2.0 - vec2f(1.0);
  var n = vec3f(p.x, p.y, 1.0 - abs(p.x) - abs(p.y));
  if (n.z < 0.0) {
    let sx = select(-1.0, 1.0, n.x >= 0.0);
    let sy = select(-1.0, 1.0, n.y >= 0.0);
    n = vec3f((1.0 - abs(n.y)) * sx, (1.0 - abs(n.x)) * sy, n.z);
  }
  let d2 = dot(n, n);
  return inverseSqrt(d2) / max(d2, 1.0e-6);
}

@compute @workgroup_size(${WORLD_PROBE_OCT_TEXELS})
fn main(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let activeCount = activeProbes[0];
  if (wg.x >= activeCount || 4u + wg.x >= arrayLength(&activeProbes)) {
    return;
  }
  let probeIdx = activeProbes[4u + wg.x];
  if (probeIdx >= WP_CAP || probeIdx >= arrayLength(&worldProbes)) {
    return;
  }
  let st = probeStates[probeIdx];
  let probePos = st.position.xyz;
  let micro = domain.originCell.w * 0.25;
  let reset = (params.flags & 1u) != 0u;
  let lightingChanged = (params.flags & 2u) != 0u;
  let geometryChanged = (params.flags & 4u) != 0u;
  let probeDirty = (st.status.w & 2u) != 0u;
  // Stagger steady-state multi-bounce probe updates across 4 frames using
  // workgroup-uniform inputs only (100% active on frames 0..1 and on edits).
  if (params.frame >= 2u && !reset && !probeDirty && !lightingChanged && !geometryChanged && ((probeIdx & 3u) != (params.frame & 3u))) {
    return;
  }
  let prevEpoch = bitcast<u32>(worldProbes[probeIdx].l1C1R.w);
  let fresh = reset || prevEpoch == 0u;

  let tx = lane % WP_OCT_DIM;
  let ty = lane / WP_OCT_DIM;
  let centerUv = (vec2f(f32(tx), f32(ty)) + vec2f(0.5)) / f32(WP_OCT_DIM);
  let centerDir = transport_oct_decode_uv(centerUv);

  var prevRadPacked = select(worldProbes[probeIdx].radiance[lane], 0u, fresh);
  var prevDepth = select(unpack2x16float(worldProbes[probeIdx].depthMoments[lane]), vec2f(0.0), fresh);
  var cached = select(worldProbes[probeIdx].hitCache[lane], 0u, fresh || probeDirty || geometryChanged);

  // Godot MIT hit-cache: reuse cached face/sky for 7/8 texels per frame,
  // refreshing 1/8 with a jittered HDDA trace (or 100% when fresh/dirty).
  let staggeredRefresh = ((probeIdx + lane + params.frame) & 7u) == 0u;
  var needTrace = fresh || probeDirty || cached == 0u || staggeredRefresh;

  var sampleValid = false;
  var sampleRad = vec3f(0.0);
  var tracedDepthValid = false;
  var tracedDist = 32.0;

  if (!needTrace) {
    if (cached == 1u) {
      sampleRad = sample_native_environment_atlas_mip(skyAtlas, skySampler, centerDir, 2u);
      sampleValid = transport_finite_vec3(sampleRad);
    } else {
      let faceAddr = cached - 2u;
      if (faceAddr < arrayLength(&surfaceRadiance)) {
        let raw = surfaceRadiance[faceAddr];
        if (raw != 0u) {
          sampleRad = transport_unpack_rgb9e5(raw);
          sampleValid = true;
        } else {
          needTrace = true;
        }
      } else {
        needTrace = true;
      }
    }
  }

  if (needTrace) {
    let jitter = wp_r2_jitter(probeIdx * 1013u + lane * 37u + params.frame * 7919u) * (0.85 / f32(WP_OCT_DIM));
    let rayDir = transport_oct_decode_uv(clamp(centerUv + jitter, vec2f(0.001), vec2f(0.999)));
    var tStart = micro * 0.5;
    let maxDist = params.maxTraceDist;
    var resolved = false;

    // Pass through up to 2 thin unknown/transparent voxels (glass windows, alpha ivy)
    // so indoor rooms behind architectural windows receive true outdoor sky & bounce.
    for (var stepIdx = 0u; stepIdx < 2u; stepIdx++) {
      let hit = hdda_trace(domain, probePos, rayDir, tStart, maxDist);
      if (hit.cell.x == HDDA_OCCUPIED) {
        let slot = hit.cell.y;
        tracedDist = clamp(hit.positionT.w, 0.0, 32.0);
        tracedDepthValid = true;
        let face = wp_pick_surface_face(slot, hit.cell.w, rayDir);
        var foundFaceRad = false;
        if (face < 6u) {
          let addr = slot * 6u + face;
          if (addr < arrayLength(&surfaceRadiance)) {
            let raw = surfaceRadiance[addr];
            if (raw != 0u) {
              sampleRad = transport_unpack_rgb9e5(raw);
              sampleValid = true;
              cached = addr + 2u;
              foundFaceRad = true;
            } else {
              wp_enqueue_face_demand(addr);
              // Try any already-captured neighbor face on this same voxel before falling back.
              let mask = coarseFaces[slot];
              for (var nf = 0u; nf < 6u; nf++) {
                if ((mask & (1u << nf)) == 0u || nf == face) {
                  continue;
                }
                if (dot(hdda_face_normal(nf), -rayDir) < -0.25) {
                  continue;
                }
                let nRaw = surfaceRadiance[slot * 6u + nf];
                if (nRaw != 0u) {
                  sampleRad = transport_unpack_rgb9e5(nRaw);
                  sampleValid = true;
                  foundFaceRad = true;
                  break;
                }
              }
              cached = 0u;
            }
          }
        }
        // A solid occupied voxel ALWAYS occludes the sky even before its surface
        // face is captured; never omit solid hits from L1 normalization.
        if (!foundFaceRad && prevRadPacked == 0u) {
          sampleRad = vec3f(0.0);
          sampleValid = true;
        }
        resolved = true;
        break;
      }
      if (hit.cell.x == HDDA_OUTSIDE) {
        tracedDist = 32.0;
        tracedDepthValid = true;
        sampleRad = sample_native_environment_atlas_mip(skyAtlas, skySampler, rayDir, 2u);
        sampleValid = transport_finite_vec3(sampleRad);
        cached = 1u;
        resolved = true;
        break;
      }
      if (hit.cell.x == HDDA_CLEAR) {
        // Truncated inside scene bounds: never substitute raw sky for distant interior walls.
        tracedDist = 32.0;
        tracedDepthValid = true;
        resolved = true;
        break;
      }
      // HDDA_UNKNOWN: step cleanly past thin transparent/alpha micro-voxel.
      tStart = hit.positionT.w + micro * 1.5;
      if (tStart >= maxDist) {
        break;
      }
    }
    if (!resolved) {
      cached = 0u;
    }
  }

  var finalRadPacked = prevRadPacked;
  if (sampleValid) {
    var outRad = sampleRad;
    if (prevRadPacked != 0u && !fresh) {
      let prevRad = transport_unpack_rgb9e5(prevRadPacked);
      let alpha = select(0.18, 0.55, lightingChanged || probeDirty);
      outRad = mix(prevRad, sampleRad, alpha);
    }
    finalRadPacked = transport_pack_valid_rgb9e5(outRad);
  }

  var finalDepth = prevDepth;
  if (tracedDepthValid) {
    let curMoments = vec2f(tracedDist, tracedDist * tracedDist);
    if (fresh || prevDepth.x <= 0.0) {
      finalDepth = curMoments;
    } else {
      let alphaD = select(0.15, 0.65, probeDirty || geometryChanged);
      finalDepth = mix(prevDepth, curMoments, alphaD);
    }
  }

  worldProbes[probeIdx].radiance[lane] = finalRadPacked;
  worldProbes[probeIdx].depthMoments[lane] = pack2x16float(clamp(finalDepth, vec2f(0.0), vec2f(65000.0)));
  worldProbes[probeIdx].hitCache[lane] = cached;

  let wSolid = wp_oct_texel_weight(centerUv);
  if (finalRadPacked != 0u) {
    let rad = transport_unpack_rgb9e5(finalRadPacked);
    wg_c0[lane] = rad * wSolid;
    wg_c1r[lane] = centerDir * (rad.r * wSolid);
    wg_c1g[lane] = centerDir * (rad.g * wSolid);
    wg_c1b[lane] = centerDir * (rad.b * wSolid);
    wg_weight[lane] = wSolid;
  } else {
    wg_c0[lane] = vec3f(0.0);
    wg_c1r[lane] = vec3f(0.0);
    wg_c1g[lane] = vec3f(0.0);
    wg_c1b[lane] = vec3f(0.0);
    wg_weight[lane] = 0.0;
  }

  workgroupBarrier();

  if (lane == 0u) {
    var sumC0 = vec3f(0.0);
    var sumC1R = vec3f(0.0);
    var sumC1G = vec3f(0.0);
    var sumC1B = vec3f(0.0);
    var sumW = 0.0;
    for (var k = 0u; k < WP_OCT_TEXELS; k++) {
      sumC0 += wg_c0[k];
      sumC1R += wg_c1r[k];
      sumC1G += wg_c1g[k];
      sumC1B += wg_c1b[k];
      sumW += wg_weight[k];
    }
    if (sumW > 1.0e-5) {
      let invW = 1.0 / sumW;
      let c0 = sumC0 * invW;
      worldProbes[probeIdx].l1C0 = vec4f(c0, 1.0);
      worldProbes[probeIdx].l1C1R = vec4f(sumC1R * invW, bitcast<f32>(params.frame + 1u));
      worldProbes[probeIdx].l1C1G = vec4f(sumC1G * invW, 0.0);
      worldProbes[probeIdx].l1C1B = vec4f(sumC1B * invW, 0.0);
    } else {
      worldProbes[probeIdx].l1C0 = vec4f(0.0);
      worldProbes[probeIdx].l1C1R = vec4f(0.0, 0.0, 0.0, bitcast<f32>(params.frame + 1u));
      worldProbes[probeIdx].l1C1G = vec4f(0.0);
      worldProbes[probeIdx].l1C1B = vec4f(0.0);
    }
  }
}
`;
