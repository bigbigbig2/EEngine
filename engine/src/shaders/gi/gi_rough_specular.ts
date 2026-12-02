import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "./gi_surface_cache.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import { GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WGSL } from "./gi_world_trace.js";
import { SSSR_WORK_SURFACE_WGSL } from "../../render/reflections/SssrAbi.js";
import { LINEAR_REC709_TO_REC2020_WGSL } from "../working_color.js";

/**
 * G4a: Rough Specular Fallback (design §6.5).
 *
 * Plugs cleanly between SSSR `intersect` and `temporal` without touching `sssr_intersect.ts`
 * or NativeSurface bindings 17/18/19 (anchor A6):
 *   - Tier 1 (`r < GI_ROUGH_SPEC_R_LO = 0.25`): glossy/mirror miss keeps Native baseline
 *     (environment * gi_sky); zero rays cast.
 *   - Tier 2 (`GI_ROUGH_SPEC_R_LO <= r < GI_ROUGH_SPEC_R_HI = 0.60`): mid-roughness miss
 *     enters a bounded Compact Indirect queue (`maxRays = 4096` perf / `8192` quality,
 *     anchor A7) and traces World SDF via anchor A2 (`gi_world_trace` + `gi_world_radiance`).
 *     Unknown / unready results leave `raw.a = 0` (anchor A3) so SSSR retains baseline.
 *   - Tier 3 (`r >= GI_ROUGH_SPEC_R_HI = 0.60`): rough miss skips World ray tracing and
 *     evaluates the Screen Probe SH-L1 along the reflection direction `R`.
 */

export const GI_ROUGH_SPEC_R_LO = 0.25;
export const GI_ROUGH_SPEC_R_HI = 0.60;
export const GI_ROUGH_SPEC_MAX_RAYS_PERF = 4096;
export const GI_ROUGH_SPEC_MAX_RAYS_QUALITY = 8192;
export const GI_ROUGH_SPEC_MAX_SH_ITEMS = 16384;
export const GI_ROUGH_SPEC_WORKGROUP = 64;
export const GI_ROUGH_SPEC_TRACE_T_MAX = 32.0;
/** Per-frame uniform ring slots so multi-View + dual-lobe dispatches in one command encoder never overwrite each other. */
export const GI_ROUGH_SPEC_UNIFORM_SLOTS = 16;
export const GI_ROUGH_SPEC_UNIFORM_STRIDE = 256;

/** 0 = keep Native baseline (r < r_lo), 1 = World SDF Compact Indirect, 2 = Screen Probe SH-L1. */
export const GI_ROUGH_SPEC_TIER_BASELINE = 0;
export const GI_ROUGH_SPEC_TIER_WORLD_TRACE = 1;
export const GI_ROUGH_SPEC_TIER_PROBE_SH = 2;

export type GiRoughSpecTier =
  | typeof GI_ROUGH_SPEC_TIER_BASELINE
  | typeof GI_ROUGH_SPEC_TIER_WORLD_TRACE
  | typeof GI_ROUGH_SPEC_TIER_PROBE_SH;

/** Pure CPU mirror of G4a 3-tier roughness classification (unit-testable). */
export function giRoughSpecularClassifyTier(
  roughness: number,
  rLo = GI_ROUGH_SPEC_R_LO,
  rHi = GI_ROUGH_SPEC_R_HI
): GiRoughSpecTier {
  if (!(roughness >= rLo)) return GI_ROUGH_SPEC_TIER_BASELINE;
  if (roughness < rHi) return GI_ROUGH_SPEC_TIER_WORLD_TRACE;
  return GI_ROUGH_SPEC_TIER_PROBE_SH;
}

/** Pure CPU mirror of smooth fallback confidence ramp across [rLo, rHi]. */
export function giRoughSpecularConfidence(
  roughness: number,
  isWorldTrace: boolean,
  rLo = GI_ROUGH_SPEC_R_LO,
  rHi = GI_ROUGH_SPEC_R_HI
): number {
  if (!(roughness >= rLo)) return 0;
  if (isWorldTrace) {
    const t = Math.max(0, Math.min(1, (roughness - rLo) / Math.max(rHi - rLo, 1e-4)));
    return 0.55 + 0.30 * t;
  }
  const t = Math.max(0, Math.min(1, (roughness - rHi) / Math.max(1 - rHi, 1e-4)));
  return 0.70 + 0.20 * t;
}

const SHARED_WGSL = /* wgsl */ `
struct GiRoughSpecParams {
  dims: vec4u,       // x=fullW, y=fullH, z=workW, w=workH
  budget: vec4u,     // x=maxTraceRays, y=maxShItems, z=lobe, w=frameIndex
  thresholds: vec4f, // x=rLo, y=rHi, z=tMax, w=rayBias
  invViewProjection: mat4x4f,
  invView: mat4x4f,
}

struct GiRoughSpecTraceItem {
  origin: vec3f,
  packedPixel: u32,  // (workY << 16) | workX
  direction: vec3f,
  confidence: f32,
}

struct GiRoughSpecShItem {
  radiance: vec3f,   // pre-exposed linear Rec2020 * confidence
  confidence: f32,
  packedPixel: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

fn gi_rough_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  return normalize(n);
}

fn gi_rough_eval_sh_channel(sh: vec4f, dir_n: vec3f) -> f32 {
  let l0 = sh.x;
  if l0 <= 1e-6 { return 0.0; }
  let l1 = sh.yzw;
  let len = length(l1);
  let r = min(len / l0, 1.0);
  if r <= 1e-5 { return l0; }
  let dir = l1 / len;
  let q = max(0.5 * (1.0 + dot(dir, dir_n)), 0.0);
  let p = 1.0 + 2.0 * r;
  let a = (1.0 - r) / (1.0 + r);
  let lobe = select(0.0, exp2(p * log2(q)), q > 1e-6);
  return l0 * (a + (1.0 - a) * (p + 1.0) * lobe);
}
`;

/** Pass 1: Classify SSSR misses into Tier 1 (skip), Tier 2 (World SDF queue), Tier 3 (Probe SH queue).
 * Zero SDF or Surface Cache bindings — keeps VGPR low. */
export function giRoughSpecularClassifyWgsl(): string {
  return /* wgsl */ `
${SSSR_WORK_SURFACE_WGSL}
${LINEAR_REC709_TO_REC2020_WGSL}
${SHARED_WGSL}

@group(0) @binding(0) var<uniform> gi_rs_params: GiRoughSpecParams;
@group(0) @binding(1) var gi_rs_raw_in: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> gi_rs_work_surface: array<SssrWorkSurface>;
@group(0) @binding(3) var<storage, read> gi_rs_exposure: array<f32>;
@group(0) @binding(4) var gi_rs_probe_sh0: texture_2d<u32>;
@group(0) @binding(5) var gi_rs_probe_sh1: texture_2d<u32>;
@group(0) @binding(6) var gi_rs_probe_meta: texture_2d<f32>;

@group(1) @binding(0) var<storage, read_write> gi_rs_trace_queue: array<GiRoughSpecTraceItem>;
@group(1) @binding(1) var<storage, read_write> gi_rs_sh_queue: array<GiRoughSpecShItem>;
@group(1) @binding(2) var<storage, read_write> gi_rs_counters: array<atomic<u32>>;

@compute @workgroup_size(8, 8)
fn gi_rough_spec_classify(@builtin(global_invocation_id) id: vec3u) {
  let workDims = gi_rs_params.dims.zw;
  if any(id.xy >= workDims) { return; }

  let raw = textureLoad(gi_rs_raw_in, vec2i(id.xy), 0);
  // Only handle SSSR misses (confidence <= 0); confident screen-space hits stay untouched.
  if raw.a > 1e-4 { return; }

  let surfIdx = id.y * workDims.x + id.x;
  let surf = gi_rs_work_surface[surfIdx];
  if surf.z <= 0.0 { return; }

  let packed = select(surf.base, surf.coat, gi_rs_params.budget.z == 1u);
  let guide = vec4f(unpack2x16float(packed.x), unpack2x16float(packed.y));
  if guide.w < 0.0 { return; }

  // guide.w is GGX alpha = roughness^2
  let roughness = sqrt(clamp(guide.w, 0.0, 1.0));
  let rLo = gi_rs_params.thresholds.x;
  let rHi = gi_rs_params.thresholds.y;
  // Tier 1 (glossy/mirror): keep Native baseline (environment * gi_sky).
  if roughness < rLo { return; }

  let fullDims = gi_rs_params.dims.xy;
  let fullPx = vec2u(surf.pixel % fullDims.x, surf.pixel / fullDims.x);
  let uv = (vec2f(fullPx) + vec2f(0.5)) / max(vec2f(fullDims), vec2f(1.0));
  let ndc = vec4f(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, surf.z, 1.0);
  let worldH = gi_rs_params.invViewProjection * ndc;
  if abs(worldH.w) <= 1e-6 { return; }
  let worldPos = worldH.xyz / worldH.w;
  let nLen2 = dot(guide.xyz, guide.xyz);
  if !(nLen2 > 1e-8) { return; }
  let normal = guide.xyz * inverseSqrt(nLen2);
  let camPos = gi_rs_params.invView[3].xyz;
  let viewVec = camPos - worldPos;
  let vLen2 = dot(viewVec, viewVec);
  if !(vLen2 > 1e-8) { return; }
  let toCam = viewVec * inverseSqrt(vLen2);
  let rawRefl = reflect(-toCam, normal);
  let rLen2 = dot(rawRefl, rawRefl);
  if !(rLen2 > 1e-8) { return; }
  let reflDir = rawRefl * inverseSqrt(rLen2);
  if !(dot(reflDir, normal) > 0.01) { return; }

  let packedPixel = (id.y << 16u) | id.x;

  // Bilateral 2x2 screen-probe gather (aligned to 16-px tile center anchor) so rough
  // reflections never bleed sunlit background probes onto foreground pillar/arch edges,
  // and Tier 2 knows whether the pixel sits in an occluded indoor corridor.
  let probeSize = vec2i(textureDimensions(gi_rs_probe_meta));
  let viewDepth = max(dot(worldPos - camPos, -gi_rs_params.invView[2].xyz), 1e-3);
  var probeValid = false;
  var bShR = vec4f(0.0);
  var bShG = vec4f(0.0);
  var bShB = vec4f(0.0);
  var bSkyVis = 1.0;
  var bConf = 0.0;
  if probeSize.x > 1 {
    let fDimsI = vec2i(fullDims);
    let isTile16 = (probeSize.x * 16 >= fDimsI.x) && ((probeSize.x - 1) * 16 < fDimsI.x) &&
                   (probeSize.y * 16 >= fDimsI.y) && ((probeSize.y - 1) * 16 < fDimsI.y);
    let pGrid = select(
      (vec2f(fullPx) + 0.5) * (vec2f(probeSize) / max(vec2f(fullDims), vec2f(1.0))) - 0.5,
      (vec2f(fullPx) - vec2f(8.0)) * (1.0 / 16.0),
      isTile16
    );
    let pBase = vec2i(floor(pGrid));
    let pFrac = pGrid - floor(pGrid);
    var accR = vec4f(0.0);
    var accG = vec4f(0.0);
    var accB = vec4f(0.0);
    var accSky = 0.0;
    var accConf = 0.0;
    var accW = 0.0;
    for (var py = 0; py <= 1; py++) {
      for (var px = 0; px <= 1; px++) {
        let at = clamp(pBase + vec2i(px, py), vec2i(0), probeSize - vec2i(1));
        let pm = textureLoad(gi_rs_probe_meta, at, 0);
        if pm.a <= 0.0 || pm.b <= 0.0 { continue; }
        let rel = abs(pm.b - viewDepth) / max(viewDepth, 1e-3);
        if rel >= 0.06 { continue; }
        let pN = gi_rough_oct_decode(pm.xy);
        let nDot = dot(pN, normal);
        if nDot < 0.65 { continue; }
        let bilin = select(1.0 - pFrac.x, pFrac.x, px == 1) * select(1.0 - pFrac.y, pFrac.y, py == 1);
        let w = max(bilin, 0.01) * smoothstep(0.06, 0.01, rel) * exp(-rel * 28.0) * pow(nDot, 4.0);
        if w < 1e-4 { continue; }
        let r0 = textureLoad(gi_rs_probe_sh0, at, 0);
        let r1 = textureLoad(gi_rs_probe_sh1, at, 0);
        let sc = unpack2x16float(r1.z);
        if sc.y <= 1e-3 { continue; }
        accR += vec4f(unpack2x16float(r0.x), unpack2x16float(r0.y)) * w;
        accG += vec4f(unpack2x16float(r0.z), unpack2x16float(r0.w)) * w;
        accB += vec4f(unpack2x16float(r1.x), unpack2x16float(r1.y)) * w;
        accSky += sc.x * w;
        accConf += sc.y * w;
        accW += w;
      }
    }
    if accW >= 1e-4 {
      let invW = 1.0 / accW;
      bShR = accR * invW;
      bShG = accG * invW;
      bShB = accB * invW;
      bSkyVis = accSky * invW;
      bConf = accConf * invW;
      probeValid = true;
    }
  }

  if roughness < rHi {
    // Tier 2: mid-roughness miss -> temporally-interleaved checkerboard World SDF trace
    // (avoids top-left atomic-race waves on 4096/8192 budgets). Unselected or over-budget
    // pixels fall through to bilateral SH-L1 so brick walls & floors never pop/sparkle.
    let checker = ((id.x + id.y + gi_rs_params.budget.w) & 1u) == 0u;
    if checker {
      let slot = atomicAdd(&gi_rs_counters[0], 1u);
      if slot < gi_rs_params.budget.x {
        let t = clamp((roughness - rLo) / max(rHi - rLo, 1e-4), 0.0, 1.0);
        let conf = 0.55 + 0.30 * t;
        // G7 Layer 3: default-occluded when bilateral probe gather misses (e.g. thin corbel/doorframe
        // seams) so Tier 2 coarse-SDF escapes only emit sky when probes prove open sky visibility.
        let indoorOccluded = !probeValid || bSkyVis < 0.08;
        let signedConf = select(conf, -conf, indoorOccluded);
        let origin = worldPos + normal * gi_rs_params.thresholds.w;
        gi_rs_trace_queue[slot] = GiRoughSpecTraceItem(origin, packedPixel, reflDir, signedConf);
        return;
      }
    }
  }

  // Tier 3 (and Tier 2 fallback): bilateral Screen Probe SH-L1 along reflection direction R.
  if !probeValid || bConf <= 1e-3 { return; }

  let rad709 = max(vec3f(
    gi_rough_eval_sh_channel(bShR, reflDir),
    gi_rough_eval_sh_channel(bShG, reflDir),
    gi_rough_eval_sh_channel(bShB, reflDir)
  ), vec3f(0.0));
  let exposure = max(gi_rs_exposure[0], 1e-6);
  let t = clamp((roughness - rHi) / max(1.0 - rHi, 1e-4), 0.0, 1.0);
  let baseConf = select(0.50, 0.70 + 0.20 * t, roughness >= rHi);
  let conf = baseConf * saturate(bConf);
  let rad2020 = clamp(eengine_linear_rec709_to_rec2020(rad709) * exposure * conf, vec3f(0.0), vec3f(65504.0));
  if !all(rad2020 == rad2020) || !(conf > 0.0) { return; }

  let slot = atomicAdd(&gi_rs_counters[1], 1u);
  if slot < gi_rs_params.budget.y {
    gi_rs_sh_queue[slot] = GiRoughSpecShItem(rad2020, conf, packedPixel, 0u, 0u, 0u);
  }
}
`;
}

/** Pass 2: 1-workgroup indirect dispatch argument builder for Tier 2 & Tier 3 queues. */
export function giRoughSpecularPrepareWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read> gi_rs_counters: array<u32>;
@group(0) @binding(1) var<storage, read_write> gi_rs_indirect: array<u32>;
@group(0) @binding(2) var<uniform> gi_rs_limits: vec4u; // x=maxTrace, y=maxSh

@compute @workgroup_size(1)
fn gi_rough_spec_prepare() {
  let traceCount = min(gi_rs_counters[0], gi_rs_limits.x);
  let shCount = min(gi_rs_counters[1], gi_rs_limits.y);
  gi_rs_indirect[0] = (traceCount + ${GI_ROUGH_SPEC_WORKGROUP - 1}u) / ${GI_ROUGH_SPEC_WORKGROUP}u;
  gi_rs_indirect[1] = 1u;
  gi_rs_indirect[2] = 1u;
  gi_rs_indirect[3] = traceCount;
  gi_rs_indirect[4] = (shCount + ${GI_ROUGH_SPEC_WORKGROUP - 1}u) / ${GI_ROUGH_SPEC_WORKGROUP}u;
  gi_rs_indirect[5] = 1u;
  gi_rs_indirect[6] = 1u;
  gi_rs_indirect[7] = shCount;
}
`;
}

/** Pass 3: Compact Indirect Tier 2 World SDF Trace + Surface Cache Lookup (anchor A2 & A3).
 * Total storage buffers: Group 0 (2) + Group 1 (7) + Group 3 (3) = 12 <= 16. */
export function giRoughSpecularTraceWgsl(physical: boolean): string {
  return /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${giWorldEnvironmentWgsl(physical)}
${LINEAR_REC709_TO_REC2020_WGSL}
${SHARED_WGSL}

@group(3) @binding(0) var<uniform> gi_rs_params: GiRoughSpecParams;
@group(3) @binding(1) var<storage, read> gi_rs_trace_queue: array<GiRoughSpecTraceItem>;
@group(3) @binding(2) var<storage, read> gi_rs_indirect: array<u32>;
@group(3) @binding(3) var<storage, read> gi_rs_exposure: array<f32>;
@group(3) @binding(4) var gi_rs_raw_out: texture_storage_2d<rgba16float, write>;
@group(3) @binding(5) var gi_rs_ray_length_out: texture_storage_2d<r32float, write>;

@compute @workgroup_size(${GI_ROUGH_SPEC_WORKGROUP})
fn gi_rough_spec_trace(@builtin(global_invocation_id) id: vec3u) {
  let count = gi_rs_indirect[3];
  if id.x >= count || id.x >= arrayLength(&gi_rs_trace_queue) { return; }

  let item = gi_rs_trace_queue[id.x];
  let indoorOccluded = item.confidence < 0.0;
  let itemConf = abs(item.confidence);
  let hit = gi_world_trace(item.origin, item.direction, gi_rs_params.thresholds.z);
  var rad709 = vec3f(0.0);
  var hitDist = gi_rs_params.thresholds.z;
  var ok = false;

  if hit.kind == ${GI_WORLD_TRACE_KIND.hit}u {
    let sample = gi_world_radiance(hit.position, hit.normal);
    if sample.ready {
      rad709 = max(sample.Lo, vec3f(0.0));
      hitDist = hit.t;
      ok = true;
    }
  } else if hit.kind == ${GI_WORLD_TRACE_KIND.escape}u && !indoorOccluded {
    rad709 = max(gi_environment(item.origin, item.direction), vec3f(0.0));
    ok = true;
  }
  // Anchor A3: UNKNOWN, unready surface, or indoor-occluded coarse sky escape leaves raw untouched (a=0).
  if !ok { return; }

  let px = vec2i(i32(item.packedPixel & 0xffffu), i32(item.packedPixel >> 16u));
  let rayLum = dot(rad709, vec3f(0.2126, 0.7152, 0.0722));
  if rayLum > 24.0 {
    rad709 *= 24.0 / rayLum;
  }
  let exposure = max(gi_rs_exposure[0], 1e-6);
  let rad2020 = clamp(eengine_linear_rec709_to_rec2020(rad709) * exposure * itemConf, vec3f(0.0), vec3f(65504.0));
  if !all(rad2020 == rad2020) || !(itemConf > 0.0) { return; }
  textureStore(gi_rs_raw_out, px, vec4f(rad2020, itemConf));
  textureStore(gi_rs_ray_length_out, px, vec4f(clamp(hitDist, 0.0, 65504.0), 0.0, 0.0, 0.0));
}
`;
}

/** Pass 4: Compact Indirect Tier 3 Probe-SH writeback into SSSR raw texture. */
export function giRoughSpecularApplyShWgsl(): string {
  return /* wgsl */ `
${SHARED_WGSL}

@group(0) @binding(0) var<storage, read> gi_rs_sh_queue: array<GiRoughSpecShItem>;
@group(0) @binding(1) var<storage, read> gi_rs_indirect: array<u32>;
@group(0) @binding(2) var gi_rs_raw_out: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(${GI_ROUGH_SPEC_WORKGROUP})
fn gi_rough_spec_apply_sh(@builtin(global_invocation_id) id: vec3u) {
  let count = gi_rs_indirect[7];
  if id.x >= count || id.x >= arrayLength(&gi_rs_sh_queue) { return; }
  let item = gi_rs_sh_queue[id.x];
  let px = vec2i(i32(item.packedPixel & 0xffffu), i32(item.packedPixel >> 16u));
  let safeRad = clamp(item.radiance, vec3f(0.0), vec3f(65504.0));
  if !all(safeRad == safeRad) || !(item.confidence > 0.0) { return; }
  textureStore(gi_rs_raw_out, px, vec4f(safeRad, item.confidence));
}
`;
}
