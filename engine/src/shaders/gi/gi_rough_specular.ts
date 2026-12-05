import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "./gi_surface_cache.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import { giWorldRadianceCacheSampleWgsl } from "./gi_world_radiance_cache.js";
import { GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WGSL } from "./gi_world_trace.js";
import { SSSR_VNDF_WGSL } from "../sssr/sssr_common.js";
import { SSSR_WORK_SURFACE_WGSL } from "../../render/reflections/SssrAbi.js";
import { LINEAR_REC709_TO_REC2020_WGSL } from "../working_color.js";

/**
 * Modular Lumen G4a-v2: Full-Roughness Off-Screen Specular Fallback.
 *
 * Plugs cleanly between SSSR `intersect` and `temporal` without touching `sssr_intersect.ts`
 * or NativeSurface bindings 17/18/19 (anchor A6):
 *   - Glossy & mid-roughness misses (`0 <= r < GI_ROUGH_SPEC_R_HI = 0.60`): enter a bounded
 *     Compact Indirect queue (`maxRays = 6144` perf / `12288` quality, anchor A7) with trimmed
 *     MIT Heitz 2018 GGX VNDF perturbation (`SSSR_VNDF_WGSL`), trace near-field World SDF
 *     (`<= R_near = 8.5 m`) via anchor A2 (`gi_world_trace` + `gi_world_radiance`), and hand off
 *     far misses cleanly to `GiWorldRadianceCache` (`gi_wrc_sample`). Real `hitDist` is written
 *     to `rayLength` so `sssr_temporal` parallax-reprojects glossy off-screen reflections smoothly.
 *   - Rough misses (`r >= GI_ROUGH_SPEC_R_HI`, plus mid-roughness `r >= 0.20` checkerboard/overflow
 *     pixels): evaluate bilateral Screen Probe SH-L1 along the reflection direction `R` (glossy
 *     `r < 0.20` unselected checkerboard pixels leave `raw.a = 0` so `sssr_temporal` retains the
 *     previous frame's parallax-reprojected World SDF reflection without alternating blurry SH).
 *   - Anchor A3: Unknown / unready / indoor-occluded sky results leave `raw.a = 0`.
 */

export const GI_ROUGH_SPEC_R_LO = 0.0;
export const GI_ROUGH_SPEC_R_HI = 0.60;
export const GI_ROUGH_SPEC_GLOSSY_NO_SH_THRESHOLD = 0.20;
export const GI_ROUGH_SPEC_MAX_RAYS_PERF = 16384;
export const GI_ROUGH_SPEC_MAX_RAYS_QUALITY = 24576;
export const GI_ROUGH_SPEC_MAX_SH_ITEMS = 16384;
export const GI_ROUGH_SPEC_WORKGROUP = 64;
export const GI_ROUGH_SPEC_TRACE_T_MAX = 32.0;
/** Per-frame uniform ring slots so multi-View + dual-lobe dispatches in one command encoder never overwrite each other. */
export const GI_ROUGH_SPEC_UNIFORM_SLOTS = 16;
export const GI_ROUGH_SPEC_UNIFORM_STRIDE = 256;

/** 0 = invalid/below-rLo baseline, 1 = World SDF + WRC Compact Indirect, 2 = Screen Probe SH-L1. */
export const GI_ROUGH_SPEC_TIER_BASELINE = 0;
export const GI_ROUGH_SPEC_TIER_WORLD_TRACE = 1;
export const GI_ROUGH_SPEC_TIER_PROBE_SH = 2;

export type GiRoughSpecTier =
  | typeof GI_ROUGH_SPEC_TIER_BASELINE
  | typeof GI_ROUGH_SPEC_TIER_WORLD_TRACE
  | typeof GI_ROUGH_SPEC_TIER_PROBE_SH;

/** Pure CPU mirror of G4a-v2 roughness classification (unit-testable). */
export function giRoughSpecularClassifyTier(
  roughness: number,
  rLo = GI_ROUGH_SPEC_R_LO,
  rHi = GI_ROUGH_SPEC_R_HI
): GiRoughSpecTier {
  if (!(roughness >= rLo)) return GI_ROUGH_SPEC_TIER_BASELINE;
  if (roughness < rHi) return GI_ROUGH_SPEC_TIER_WORLD_TRACE;
  return GI_ROUGH_SPEC_TIER_PROBE_SH;
}

/** Pure CPU mirror of smooth fallback confidence ramp across [rLo, 1]. */
export function giRoughSpecularConfidence(
  roughness: number,
  isWorldTrace: boolean,
  rLo = GI_ROUGH_SPEC_R_LO,
  rHi = GI_ROUGH_SPEC_R_HI
): number {
  if (!(roughness >= rLo)) return 0;
  if (isWorldTrace) {
    const t = Math.max(0, Math.min(1, (roughness - rLo) / Math.max(rHi - rLo, 1e-4)));
    return 0.50 + 0.35 * t;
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
  packedPixel: u32,  // bits 0..11: tileX (4-aligned), 12..23: tileY (2-aligned), 24..31: 4x2 bilateral splat mask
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
${SSSR_VNDF_WGSL}
${LINEAR_REC709_TO_REC2020_WGSL}
${SHARED_WGSL}

fn gi_rough_spec_hash2(pixel: vec2u, frame: u32) -> vec2f {
  var s0 = (pixel.x * 1664525u + pixel.y * 1013904223u) ^ (frame * 374761393u + 0x9e3779b9u);
  s0 = (s0 ^ (s0 >> 16u)) * 0x7feb352du;
  s0 = (s0 ^ (s0 >> 15u)) * 0x846ca68bu;
  let u0 = f32((s0 ^ (s0 >> 16u)) & 0xffffffu) * (1.0 / 16777216.0);
  var s1 = (pixel.y * 1664525u + pixel.x * 1013904223u) ^ ((frame + 17u) * 668265263u + 0x7f4a7c15u);
  s1 = (s1 ^ (s1 >> 16u)) * 0x7feb352du;
  s1 = (s1 ^ (s1 >> 15u)) * 0x846ca68bu;
  let u1 = f32((s1 ^ (s1 >> 16u)) & 0xffffffu) * (1.0 / 16777216.0);
  return fract(vec2f(u0, u1) + vec2f(0.754877666, 0.569840291) * f32(frame & 255u));
}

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

var<workgroup> gi_rs_wg_nz: array<vec4f, 64>;
var<workgroup> gi_rs_wg_rough: array<f32, 64>;

@compute @workgroup_size(8, 8)
fn gi_rough_spec_classify(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let workDims = gi_rs_params.dims.zw;
  let fullDims = gi_rs_params.dims.xy;
  let rLo = gi_rs_params.thresholds.x;
  let rHi = gi_rs_params.thresholds.y;
  let flatLid = lid.y * 8u + lid.x;

  // Stage 0 (uniform control flow): classify miss pixels and populate 4x2 bilateral subtile cache
  // so high-roughness/wet 1080p scenes never starve the bottom half of the screen.
  gi_rs_wg_nz[flatLid] = vec4f(0.0);
  gi_rs_wg_rough[flatLid] = -1.0;

  var validMiss = false;
  var roughness = -1.0;
  var worldPos = vec3f(0.0);
  var normal = vec3f(0.0, 1.0, 0.0);
  var viewDepth = 0.0;
  var fullPx = vec2u(0u);
  var nLen2 = 0.0;
  var rawAlpha = 1.0;

  if all(id.xy < workDims) {
    let raw = textureLoad(gi_rs_raw_in, vec2i(id.xy), 0);
    rawAlpha = raw.a;
    if rawAlpha <= 1e-4 {
      let surfIdx = id.y * workDims.x + id.x;
      let surf = gi_rs_work_surface[surfIdx];
      if surf.z > 0.0 {
        let packed = select(surf.base, surf.coat, gi_rs_params.budget.z == 1u);
        let guide = vec4f(unpack2x16float(packed.x), unpack2x16float(packed.y));
        if guide.w >= 0.0 {
          roughness = sqrt(clamp(guide.w, 0.0, 1.0));
          if roughness >= rLo {
            fullPx = vec2u(surf.pixel % fullDims.x, surf.pixel / fullDims.x);
            let uv = (vec2f(fullPx) + vec2f(0.5)) / max(vec2f(fullDims), vec2f(1.0));
            let ndc = vec4f(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, surf.z, 1.0);
            let worldH = gi_rs_params.invViewProjection * ndc;
            nLen2 = dot(guide.xyz, guide.xyz);
            if abs(worldH.w) > 1e-6 && nLen2 > 1e-8 {
              worldPos = worldH.xyz / worldH.w;
              normal = guide.xyz * inverseSqrt(nLen2);
              let camPos0 = gi_rs_params.invView[3].xyz;
              viewDepth = max(dot(worldPos - camPos0, -gi_rs_params.invView[2].xyz), 1e-3);
              validMiss = true;
              if roughness < rHi {
                gi_rs_wg_nz[flatLid] = vec4f(normal, viewDepth);
                gi_rs_wg_rough[flatLid] = roughness;
              }
            }
          }
        }
      }
    }
  }
  workgroupBarrier();

  // Preserve SSSR screen hits & invalid / below-rLo pixels cleanly after uniform barrier.
  if rawAlpha > 1e-4 { return; }
  if !validMiss { return; }
  if roughness < rLo { return; }
  if !(nLen2 > 1e-8) { return; }

  let camPos = gi_rs_params.invView[3].xyz;
  let viewVec = camPos - worldPos;
  let vLen2 = dot(viewVec, viewVec);
  if !(vLen2 > 1e-8) { return; }
  let toCam = viewVec * inverseSqrt(vLen2);
  let mirrorRefl = reflect(-toCam, normal);
  let rLen2 = dot(mirrorRefl, mirrorRefl);
  if !(rLen2 > 1e-8) { return; }
  let mirrorDir = mirrorRefl * inverseSqrt(rLen2);
  if !(dot(mirrorDir, normal) > 0.01) { return; }

  let packedPixel = (id.y << 16u) | id.x;

  // 4x2 bilateral subtile election for Tier 2 (0 <= r < rHi):
  // One temporally-rotating representative ray covers up to 8 depth/normal-compatible miss pixels
  // per frame (eliminating 1080p wet-scene budget starvation and checker temporal dilution).
  var emitTrace = false;
  var splatMask = 0u;
  if roughness < rHi {
    let subBaseX = lid.x & ~3u;
    let subBaseY = lid.y & ~1u;
    let lane = ((lid.y & 1u) << 2u) | (lid.x & 3u);
    let tileCoord = vec2u(id.x >> 2u, id.y >> 1u);
    let rot = (gi_rs_params.budget.w + tileCoord.x * 3u + tileCoord.y * 5u) & 7u;

    // Prefer glossy pixels (r < 0.25) when electing the rotating representative so puddles
    // and mirrors never lose their trace slot to a neighboring rough pixel in the same 4x2 block.
    var repLane = 8u;
    for (var k = 0u; k < 8u; k++) {
      let cand = (rot + k) & 7u;
      let cFlat = (subBaseY + (cand >> 2u)) * 8u + (subBaseX + (cand & 3u));
      let cRough = gi_rs_wg_rough[cFlat];
      if cRough >= 0.0 && cRough < 0.25 {
        repLane = cand;
        break;
      }
    }
    if repLane == 8u {
      for (var k = 0u; k < 8u; k++) {
        let cand = (rot + k) & 7u;
        let cFlat = (subBaseY + (cand >> 2u)) * 8u + (subBaseX + (cand & 3u));
        if gi_rs_wg_rough[cFlat] >= 0.0 {
          repLane = cand;
          break;
        }
      }
    }

    if lane == repLane {
      // Build bilateral splat mask across all 8 lanes in this 4x2 subtile (0.72 normal dot
      // accommodates wet cobblestone/brick normal maps while still rejecting 90-deg corners).
      for (var k = 0u; k < 8u; k++) {
        let kFlat = (subBaseY + (k >> 2u)) * 8u + (subBaseX + (k & 3u));
        if k == repLane {
          splatMask |= (1u << k);
        } else if gi_rs_wg_rough[kFlat] >= 0.0 {
          let kNZ = gi_rs_wg_nz[kFlat];
          let relD = abs(kNZ.w - viewDepth) / max(kNZ.w, 1e-3);
          if dot(kNZ.xyz, normal) > 0.72 && relD < 0.04 {
            splatMask |= (1u << k);
          }
        }
      }
      // Glossy subtiles (r < 0.25) trace every frame (full confidence, zero checker dilution);
      // mid-roughness subtiles (0.25 <= r < rHi) alternate 2-phase to keep budgets lean.
      let tileGate = (roughness < 0.25) || (((tileCoord.x + tileCoord.y + gi_rs_params.budget.w) & 1u) == 0u);
      emitTrace = tileGate;
    } else if repLane < 8u {
      // Covered by repLane's bilateral splat on smooth/bumped surfaces, or rotated into repLane
      // across the 8-frame subtile cycle at silhouette discontinuities — prevents normal-map
      // edge spam from exhausting the trace budget in the upper half of wet 1080p scenes.
      return;
    }
    // Unselected glossy pixels (r < 0.20) stay raw.a = 0 so sssr_temporal holds parallax history.
    if !emitTrace && roughness < ${GI_ROUGH_SPEC_GLOSSY_NO_SH_THRESHOLD} {
      return;
    }
  }

  var reflDir = mirrorDir;
  if emitTrace && roughness > 0.04 {
    // Trimmed GGX VNDF lobe (UE5 Lumen Reflections style): keeps off-screen rays inside
    // the upper specular core for low-variance temporal accumulation without grazing leaks.
    let xi = gi_rough_spec_hash2(id.xy, gi_rs_params.budget.w);
    let alphaVndf = clamp(roughness * roughness * 0.70, 0.001, 0.70);
    let vndfDir = sssr_reflection(-toCam, normal, alphaVndf, vec2f(xi.x * 0.70, xi.y));
    let vndfLen2 = dot(vndfDir, vndfDir);
    if vndfLen2 > 1e-8 {
      let cand = vndfDir * inverseSqrt(vndfLen2);
      if dot(cand, normal) > 0.02 {
        reflDir = cand;
      }
    }
  }
  if !(dot(reflDir, normal) > 0.01) { return; }

  // Bilateral 2x2 screen-probe gather (aligned to 16-px tile center anchor) — now executed only
  // for elected subtile rays and Tier 3 SH pixels (~6-8x fewer probe texture loads in Pass 1).
  let probeSize = vec2i(textureDimensions(gi_rs_probe_meta));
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

  if emitTrace {
    let slot = atomicAdd(&gi_rs_counters[0], 1u);
    if slot < gi_rs_params.budget.x {
      let t = clamp((roughness - rLo) / max(rHi - rLo, 1e-4), 0.0, 1.0);
      let conf = 0.50 + 0.35 * t;
      // G7 Layer 3: default-occluded when bilateral probe gather misses (e.g. thin corbel/doorframe
      // seams) so coarse-SDF / WRC escapes only emit sky when probes prove open sky visibility.
      let indoorOccluded = !probeValid || bSkyVis < 0.08;
      let signedConf = select(conf, -conf, indoorOccluded);
      let origin = worldPos + normal * gi_rs_params.thresholds.w;
      let packedTile = ((id.x & ~3u) & 0xfffu) | (((id.y & ~1u) & 0xfffu) << 12u) | ((splatMask & 0xffu) << 24u);
      gi_rs_trace_queue[slot] = GiRoughSpecTraceItem(origin, packedTile, reflDir, signedConf);
      return;
    }
    if roughness < ${GI_ROUGH_SPEC_GLOSSY_NO_SH_THRESHOLD} {
      return;
    }
  }

  // Rough misses (r >= rHi) and mid-roughness overflow fallback: bilateral Screen Probe SH-L1
  // along reflection direction R.
  if !probeValid || bConf <= 1e-3 { return; }

  let rad709 = max(vec3f(
    gi_rough_eval_sh_channel(bShR, mirrorDir),
    gi_rough_eval_sh_channel(bShG, mirrorDir),
    gi_rough_eval_sh_channel(bShB, mirrorDir)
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

/** Pass 3: Compact Indirect World SDF Trace (<= R_near) + Surface Cache + WRC Far-Field Handoff (anchor A2 & A3).
 * Total storage buffers: Group 0 (2) + Group 1 (7) + Group 3 (3 + 1 WRC meta) = 13 <= 16. */
export function giRoughSpecularTraceWgsl(physical: boolean): string {
  return /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${giWorldEnvironmentWgsl(physical)}
${giWorldRadianceCacheSampleWgsl(3, 6)}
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
  let tMax = gi_rs_params.thresholds.z;
  let wrcActive = gi_wrc_params.origin0.w != 0;
  let wrcNear = min(max(gi_wrc_params.cfg.z, 1.0), tMax);
  let wrcPos = item.origin + item.direction * wrcNear;
  let useWrc = wrcActive && gi_wrc_has_ready(wrcPos);
  let traceMax = select(tMax, wrcNear, useWrc);

  var hit = gi_world_trace(item.origin, item.direction, traceMax);
  var distOffset = 0.0;
  var rad709 = vec3f(0.0);
  var hitDist = tMax;
  var ok = false;

  if useWrc && hit.kind == ${GI_WORLD_TRACE_KIND.unknown}u && hit.t >= wrcNear - 0.01 {
    let wrc = gi_wrc_sample(wrcPos, item.direction);
    if wrc.ready {
      // Preserve G7 indoor sky-leak seal: reject sky-dominated WRC samples inside occluded rooms.
      if !(indoorOccluded && wrc.skyFrac >= 0.35) {
        rad709 = max(wrc.radiance, vec3f(0.0));
        hitDist = min(hit.t + max(wrc.hitDist, 0.5), tMax);
        ok = true;
      }
    } else {
      distOffset = hit.t;
      hit = gi_world_trace(wrcPos, item.direction, max(tMax - distOffset, 0.1));
    }
  }

  if !ok {
    if hit.kind == ${GI_WORLD_TRACE_KIND.hit}u {
      let sample = gi_world_radiance(hit.position, hit.normal);
      if sample.ready {
        rad709 = max(sample.Lo, vec3f(0.0));
        hitDist = distOffset + hit.t;
        ok = true;
      }
    } else if hit.kind == ${GI_WORLD_TRACE_KIND.escape}u && !indoorOccluded {
      rad709 = max(gi_environment(item.origin, item.direction), vec3f(0.0));
      ok = true;
    }
  }
  // Anchor A3: UNKNOWN, unready surface, or indoor-occluded coarse sky escape leaves raw untouched (a=0).
  if !ok { return; }

  let rayLum = dot(rad709, vec3f(0.2126, 0.7152, 0.0722));
  if rayLum > 24.0 {
    rad709 *= 24.0 / rayLum;
  }
  let exposure = max(gi_rs_exposure[0], 1e-6);
  let rad2020 = clamp(eengine_linear_rec709_to_rec2020(rad709) * exposure * itemConf, vec3f(0.0), vec3f(65504.0));
  if !all(rad2020 == rad2020) || !(itemConf > 0.0) { return; }
  let baseX = i32(item.packedPixel & 0xfffu);
  let baseY = i32((item.packedPixel >> 12u) & 0xfffu);
  let splatMask = (item.packedPixel >> 24u) & 0xffu;
  let outDims = vec2i(textureDimensions(gi_rs_raw_out));
  let clampedDist = vec4f(clamp(hitDist, 0.0, 65504.0), 0.0, 0.0, 0.0);
  let outVal = vec4f(rad2020, itemConf);
  for (var bit = 0u; bit < 8u; bit++) {
    if (splatMask & (1u << bit)) != 0u {
      let px = vec2i(baseX + i32(bit & 3u), baseY + i32(bit >> 2u));
      if px.x < outDims.x && px.y < outDims.y {
        textureStore(gi_rs_raw_out, px, outVal);
        textureStore(gi_rs_ray_length_out, px, clampedDist);
      }
    }
  }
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
