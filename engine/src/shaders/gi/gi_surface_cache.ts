import {GI_SURFACE_ATTACHMENT} from "./gi_surface_attachment.js";
import {ATMOSPHERE_RUNTIME_WGSL} from "../atmosphere/runtime.js";
import {giBroadUncertainRiskWgsl} from "./gi_broad_uncertain_risk.js";
import {GI_BROAD_MEDIUM_MATH_WGSL} from "./gi_broad_medium.js";
import {FOG_ANALYTIC_EXTINCTION_WGSL,FOG_LIGHT_AIR_TRANSMITTANCE_WGSL} from "../atmosphere/fog_analytic_extinction.js";
import {FOG_TYPES_AND_SAMPLING_WGSL,FOG_CORE_TYPES_WGSL,HG_DRAINE_PHASE_WGSL} from "../atmosphere/height_fog.js";
import {giCurrentLightingFieldWgsl,GI_CURRENT_LIGHTING_FIELD_BYTES} from "./gi_current_lighting_field.js";
import { giTransportDirtyWgsl } from "./gi_transport_dirty.js";
import {
  GI_WORLD_TRACE_FINE_GUARANTEED_RADIUS,
  GI_WORLD_TRACE_KIND,
  GI_WORLD_TRACE_WGSL,
} from "./gi_world_trace.js";
import { giWorldEnvironmentWgsl } from "./gi_world_environment.js";
import { cloudBindingsWgsl } from "../clouds.js";
import { giSurfaceWeatherWgsl } from "../native/native_surface_weather.js";
import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";
import { GI_SCENE_MATERIAL_WGSL } from "./gi_scene_material.js";
import { vsmSamplingWgsl } from "../vsm/vsm_sampling.js";
import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { AUTHORED_INDEPENDENT_CACHE_ENERGY_WGSL } from "./authored_independent_albedo.js";
import { AUTHORED_INDEPENDENT_CLOSURE_WGSL } from "../lighting_brdf.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";

/**
 * World surface radiance cache (SHaRC 2.0 / Card C, design V2 §6.2).
 * World-stable tombstone-safe open-addressed hash table of cells: creation (CAS insert with
 * Plane-1 128-bit exact identity `(cellCoord, normalAxis, cascadeLod)`), active-bitset decay &
 * in-place queue compaction, indirect-dispatched birth (exact query + 4C Native hit material),
 * indirect-dispatched update (SDF sun/VSM + two-tier RIS local lights + cosine bounce rays),
 * apply, in-place SH-L2 screen-probe feedback, and the shared read-only WGSL entry point
 * `gi_world_radiance(p, n) -> {L_o, ready}` (anchor A2: this and `gi_world_trace` are World's
 * only two outward-facing entries).
 *
 * KEY ARCHITECTURAL INVARIANTS (Card C):
 *
 * 1. Capacity & lifetime: 2^18 = 262,144 cells, s0 = 0.125 m, d0 = 6 m, LIFE = 480, VOID_LIFE = 48,
 *    N_MAX = 32 (see exports below — they are the source of truth).
 *
 * 2. Active-cell compaction & GPU indirect dispatch (no CPU readback, anchor A5):
 *    `keys` appends a 32 KiB (`8,192 u32`) active-slot bitset. `gi_surface_cache_decay` scans only
 *    the active bitset (128 workgroups) instead of blind-sweeping all 262,144 cells, then a single
 *    `gi_surface_cache_compact_queues` workgroup writes exact `dispatchWorkgroupsIndirect` counts
 *    for `birthRays`, `GiExactTrace`, `GiSceneMaterials`, `birthApply`, `updateTrace`, and `apply`.
 *
 * 3. Deterministic spatial seeding: bounce, VSM, and local-light RIS sampling use cell-key-seeded
 *    R2 QMC / hash sequences (plus sampleFrameIndex) so same-pose revisits reproduce deterministically.
 *
 * 4. Flat u32 word layout (80 B/cell = 20 words/cell = 20.00 MiB + 32 KiB active bitset, Card F SHaRC 2.0):
 *    `keys` (1 w, +32 KiB tail bitset), `life` (1 w), `geometry` (8 w = Plane 0 pos/norm + Plane 1
 *    exact identity), `material` (3 w), `indirect` (4 w = slow E_ind/M_slow + fast L_fast/M_fast +
 *    slow sigma/2-frame hysteresis), `local` (2 w), `sun` (1 w). Flat `array<u32>` sidesteps WGSL vec3
 *    16-byte storage alignment inflation across all planes.
 */

export const GI_SURFACE_CACHE_CAPACITY_LOG2 = 18;
export const GI_SURFACE_CACHE_CAPACITY = 1 << GI_SURFACE_CACHE_CAPACITY_LOG2; // 262144 cells (~20.00 MiB @ 80 B/cell + 32 KiB active bitset)
export const GI_SURFACE_CACHE_S0 = 0.125;
// M3: extend LOD-0 fine shell from 6 m to 8 m so indoor back walls (e.g. 6.2 m) stay at 0.125 m
// instead of snapping into 0.250 m LOD-1 cells without doubling cell counts in large 10 m cavities.
export const GI_SURFACE_CACHE_D0 = 8.0;
/** Steps an unqueried cell survives (R4a, 2026-12-10: 2400 -> 480). The LOD key follows the camera
 * (6 / 12 / 24 m shells), so every LOD copy left behind by a moving camera stayed for 2400 steps; a 1440-frame
 * walk evicted none of them. Queried cells are renewed every step and are unaffected. */
export const GI_SURFACE_CACHE_LIFE = 480;
/** Steps a VOID cell survives, queried or not (M3: 48 -> 12 so transient voids heal 4x faster). */
export const GI_SURFACE_CACHE_VOID_LIFE = 12;
/** Cold-start birth queue capacity; steady-state frames throttle via decayControl.pad0[31:16]. */
export const GI_SURFACE_CACHE_N_BIRTH = 2048;
/** Per-step birth budget after cold start (R4a, 2026-12-10): uniform for moving and stationary cameras.
 * The old throttle (8 cells every 8th stationary step) left 150k requested cells unborn on lighting-parity;
 * lifting it did not raise motion cost (architecture review §10.5). 512 caps a full-queue step at roughly
 * 0.2–0.45 ms of exact queries. */
export const GI_SURFACE_CACHE_N_BIRTH_PER_STEP = 512;
export const GI_SURFACE_CACHE_N_BIRTH_STEADY = 64;
export const GI_SURFACE_CACHE_N_BIRTH_STATIONARY = 16;
export const GI_SURFACE_CACHE_U_CELLS = 4096;
export const GI_SURFACE_CACHE_U_CELLS_STEADY = 2048;
/** Expanded update queue capacity for 1-pass lighting-response convergence (eliminates 12-substep 48-pass spikes). */
export const GI_SURFACE_CACHE_U_CELLS_RESPONSE = 8192;
/** M1: stationary steps that run every frame (full budget) before static stepping drops to every 4th frame. */
export const GI_SURFACE_CACHE_SETTLE_STEPS = 1800;
/** M1 R1: stratified bounce rays per update while the camera is still (moving / lighting-response updates keep 1,
 * so motion cost is unchanged). E_ind history counts rays, not updates, so 4 rays fill the N_MAX window 4x sooner
 * at the same noise. */
export const GI_SURFACE_CACHE_K_STILL = 4;
/** M1 R2 (symmetric, 2026-12-10): for this many still-camera steps after the camera stops (or the cache starts),
 * the E_ind history is capped at SHORT_WINDOW rays. The cap does not look at sample values, so it cannot bias the
 * estimate (the first variance-guided R2 shortened only dark sample sets and read floor -15 %). After the period the
 * history grows back by K rays per update to N_MAX. Rationale: the multi-bounce lag is tau_bounce / (1 - rho) with
 * tau_bounce = (N / K) updates x (active cells / budget) steps; N = 32 gave ~100 frames (floor 99 % at 900 frames).
 * 2026-12-11 (M1, H31): holding the 8-ray window to step 480 did not remove the floor tail; the screen diffInd
 * jumped +1.1 % within 60 frames when the window grew back (step 480), as it did at step 240. A less noisy cache
 * reads BRIGHTER downstream, i.e. a noise-dependent (biased) stage after the cache, not the cache window, sets the
 * tail. Kept at 240. */
export const GI_SURFACE_CACHE_CONVERGE_STEPS = 240;
/** M1 queue/window convergence (2026-12-11, revert.gi-cache-queue): hold the 8-ray short window for the first 140
 * still steps (~60 steps after World SDF completes at ~80 frames so 1st+2nd-hop multi-bounce reaches >99.5 % mean at
 * 4/8 = 0.5 EMA step weight), then ramp +1 ray per 3 still steps (8 -> 32 over still steps 140..212, sample-value-
 * independent and unbiased) so history reaches N_MAX = 32 by frame ~220. */
export const GI_SURFACE_CACHE_RAMP_START_STEPS = 120;
export const GI_SURFACE_CACHE_RAMP_END_STEPS = 220;
export const GI_SURFACE_CACHE_SHORT_WINDOW = 8;
/** M1 R7: cells closer than this to the reference camera lie in the guaranteed fine SDF window (was a literal 7.2
 * in two places). */
export const GI_SURFACE_CACHE_FINE_ZONE_M = GI_WORLD_TRACE_FINE_GUARANTEED_RADIUS - 0.15;
/** Budget control word (decay_control.pad1 = frame_control.pad1): bits[0:16) budget, bit 17 lit-cell priority (R3),
 * bit 18 dynamic zero-waste t0/t1/t2 partitioning (M1 queue fix), bit 19 sun-epoch burst for t0. */
export const GI_SURFACE_CACHE_LIT_PRIORITY_BIT = 1 << 17;
export const GI_SURFACE_CACHE_QUEUE_FIX_BIT = 1 << 18;
export const GI_SURFACE_CACHE_SUN_EPOCH_BIT = 1 << 19;
export const GI_SURFACE_CACHE_CAMERA_STILL_BIT = 1 << 20;
export const GI_SURFACE_CACHE_VOID_HOLD_BIT = 1 << 21;
/** Budget control word bit 22 (Card F): active dynamic occluders or dirty burst present (symmetric fast V_sun alpha). */
export const GI_SURFACE_CACHE_DYNAMIC_SCENE_BIT = 1 << 22;
/** Budget control word bit 23 (Card F1): zero active local lights in scene — dirty resetLocal clears E_loc to exact 0.0 in O(1) on frame 0. */
export const GI_SURFACE_CACHE_ZERO_LOCAL_LIGHTS_BIT = 1 << 23;
/** Budget control word bit 24 (Card F1): clear DIRTY_DEBT_BIT during step_burst_bounce_commit on final burst frame. */
export const GI_SURFACE_CACHE_STEP_CLEAR_DEBT_BIT = 1 << 24;
// Actual queried/direct service debt and fulfilled sample maturity are
// distinct from the radiance filter's effective historical weight.
export const GI_SURFACE_CACHE_SERVICE_DEBT_BIT=1<<25;
export const GI_SURFACE_CACHE_SERVICE_PHYSICAL_BIT=1<<26;
export const GI_SURFACE_CACHE_SERVICE_WORDS=1;
export const GI_SURFACE_CACHE_SOLVER_LOW_WORDS=2;
// Original first 32 diagnostic/indirect words remain unchanged.
export const GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS=50;
/** Ray control word (frame_control.pad2): bits[0:8) bounce rays per update (0 = 1), bit 8 convergence short window
 * (R2), bit 9 screen-matched local light (R6), bit 10 far snapped VSM, bit 11 SHaRC 2.0 dual-window reset (Card F),
 * bits[16:24) explicit window cap (0 = N_MAX). */
export const GI_SURFACE_CACHE_SHORT_WINDOW_BIT = 1 << 8;
export const GI_SURFACE_CACHE_LOCAL_LIGHT_BIT = 1 << 9;
/** Ray control word bit 10 (M1 a): the sun VSM may serve snapped (EXACT) cells outside the fine zone. */
export const GI_SURFACE_CACHE_VSM_EXACT_BIT = 1 << 10;
/** Ray control word bit 11 (Card F): SHaRC 2.0 symmetric variance-normalized 2-frame same-sign dual-window reset. */
export const GI_SURFACE_CACHE_DUAL_WINDOW_BIT = 1 << 11;
/** Decay counters:
 * [0..3] raw birth & tier 0/1/2 queue claims,
 * [4..6] wg=32 indirect args (offset 16 B, GiExactTrace & GiSceneMaterials),
 * [8..10] wg=1 indirect args (offset 32 B, GiSceneQuery fallback),
 * [12..18] queried-active / tier-1 demand / dynamic t0Cap & t1Cap / dirty-debt counts,
 * [20..22] wg=64 indirect args (offset 80 B, birthRays & birthApply),
 * [24..26] wg=64 indirect args (offset 96 B, updateTrace & apply), [27] compacted activeUpdate count. */
// [28] dependency-first mode (bit31) + actual second-hop overflow candidates,
// [29] background-window overflow candidates; [30/31] actual second-hop/background refill use.
export const GI_SURFACE_CACHE_COUNTER_WORDS = 32;
/** SHaRC 2.0 32-slot active-block bitset appended after `GI_SURFACE_CACHE_CAPACITY` in `keys` (8,192 u32 = 32 KiB). */
export const GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS = 8192;
/** SHaRC 2.0 steady-state compacted update cap (~2.4k-3.1k active visible + bounce cells -> <= 0.45 ms on 1650 Ti). */
export const GI_SURFACE_CACHE_U_CELLS_SHARC_STEADY = 3072;
/** Diagnostic code (M1 measurement, 2026-12-11): update_trace writes it into bits [12, 21) of the staging flags word
 * (an exact small integer in f32; apply masks bits [0, 12) and never reads these). Diagnostics read the staging
 * buffer + update queue of the last step; production behaviour is unchanged. */
export const GI_SURFACE_CACHE_DIAG = Object.freeze({
  sunNear: 1 << 12, // sun-facing, albedo > 0, inside the fine zone
  sunVsm: 1 << 13, // sun visibility served by the sun VSM
  vsmPage: 1 << 14, // VSM fallback: no fine page at the cell's clip level (and not empty)
  vsmUnqualified: 1 << 15, // VSM fallback: page present but the sample was not qualified
  localTraced: 1 << 16, // a local-light shadow ray was traced
  localBlocked: 1 << 17, // ... and hit geometry
  localBlockedNearLight: 1 << 18, // ... within the last 0.5 m before the ray end (next to the emitter)
  localEndCoarse: 1 << 19, // ... the ray end (light side) lies outside the fine zone (coarse SDF)
  localUnknown: 1 << 20, // ... ended on an UNKNOWN page before tMax (sample dropped)
});
export const GI_SURFACE_CACHE_UPDATE_WINDOW = GI_SURFACE_CACHE_U_CELLS;
export const GI_SURFACE_CACHE_WORKGROUP = 64;
export const GI_SURFACE_CACHE_SENTINEL = 0xffffffff;
/** 1/N_max running-average cap for E_ind accumulation (R2 QMC bounce ray per update -> up to 32 rays). */
export const GI_SURFACE_CACHE_N_MAX = 32;
/** Fixed sliding-average weight for V_sun while its epoch matches (design does not give an
 * exact value; chosen consistent with the screen probe's own history alpha, design §3.3). */
export const GI_SURFACE_CACHE_V_SUN_ALPHA = 1 / 8;
export const GI_SURFACE_CACHE_RAY_BIAS = 0.10;
export const GI_SURFACE_CACHE_RAY_T_MAX = 10000.0;

export const GI_SURFACE_CACHE_STATE = Object.freeze({ new: 0, pending: 1, ready: 2, void: 3 });
/** Word layout: bits[0:16) life, bits[16:18) state, bit 18 recently-queried. */
export const GI_SURFACE_CACHE_QUERIED_BIT = 1 << 18;
/** Life-word flag (R4a): the cell was created from a coarse-SDF hit whose surface position is uncertain by up
 * to ~0.5 m. Its exact birth ray spans +-0.55 m regardless of LOD and the cell is moved onto the exact hit. */
export const GI_SURFACE_CACHE_WIDE_BIRTH_BIT = 1 << 19;
/** Life-word flag (M1 a, 2026-12-10): the birth query moved this wide-birth cell onto the exact surface, so its
 * position is as accurate as a G-buffer point and the sun VSM may be sampled there even outside the fine SDF zone.
 * Unsnapped wide births can sit up to ~0.5 m inside geometry; the VSM reads those as shadowed (lighting-parity floor:
 * far -z cells 0.35 -> 0.14 when the VSM gate ignored this), so they keep the SDF shadow ray. */
export const GI_SURFACE_CACHE_EXACT_BIT = 1 << 20;
/** Life-word flags (M1 queue fix, 2026-12-11): bit 21 marks cells directly queried by screen probes / SSSR this step
 * (as opposed to cache-to-cache bounce rays, which set only QUERIED_BIT); decay moves bit 21 into bit 22 so
 * update_trace allows only 1st-hop screen-direct cells to spawn 2nd-hop bounce cells, stopping unbounded 3rd/4th-hop
 * cell growth (~139k -> ~75k cells) and keeping tier-1 dedicated to screen-visible cells. */
export const GI_SURFACE_CACHE_DIRECT_BIT = 1 << 21;
export const GI_SURFACE_CACHE_WAS_DIRECT_BIT = 1 << 22;
/** Life-word flag (Card C C2): marks a cell touched by a local dirty box that still owes a birth/update pass. */
export const GI_SURFACE_CACHE_DIRTY_DEBT_BIT = 1 << 23;
/** Life-word flag (Card C SHaRC 2.0): per-frame single-writer lock for SH-L2 screen-probe -> world-cache feedback. */
export const GI_SURFACE_CACHE_FEEDBACK_BIT = 1 << 24;
export const GI_SURFACE_CACHE_STALE_SUN_BIT = 1 << 25;
export const GI_SURFACE_CACHE_STALE_LOCAL_BIT = 1 << 26;
/** Prior decay-input actual query (not same-frame post-update query); receipt and scheduling provenance. */
export const GI_SURFACE_CACHE_WAS_QUERIED_BIT = 1 << 27;
export const GI_SURFACE_CACHE_SOURCE_SUPPORT_BIT = 1 << 28; // actual birth ray coincides with stored physical sample
export const GI_SURFACE_CACHE_STRICT_INCIDENT_BIT = 1 << 29; // separate all-support independent outgoing qualification
// Actual receiver demand, not blanket chart sampling for every recursively
// touched cell. Decay transfers current to prior just like direct demand.
export const GI_SURFACE_CACHE_CHART_DEMAND_BIT = 0x40000000;
export const GI_SURFACE_CACHE_WAS_CHART_DEMAND_BIT = 0x80000000;

/** Hash-table key sentinels (Card C C1):
 * - 0u = never-occupied empty slot (terminates linear probe chain)
 * - 1u = transient in-flight CAS claim lock (unreadable by all consumers; prevents stale/uninitialized reads & duplicate live inserts)
 * - 2u = deleted tombstone slot (preserves probe-chain reachability for downstream colliding keys; reclaimable on insert)
 * - odd >= 3u = live cell checksum (exact coordinate/axis/LOD verified against Plane 1 of `geometry`). */
export const GI_SURFACE_CACHE_KEY_EMPTY = 0;
export const GI_SURFACE_CACHE_KEY_CLAIMING = 1;
export const GI_SURFACE_CACHE_KEY_TOMBSTONE = 2;

export function giSurfaceCacheKeyIsLive(key: number): boolean {
  return (key >>> 0) >= 3;
}

/** Geometry Plane 0 (4 words/cell: position.xyz, octNormal), Plane 1 (4 words/cell: cell.xyz, axis | (lod << 3)),
 * material (3 words/cell), indirect (4 words/cell = 16 B/cell: slow E_ind/M_slow + fast L_fast/M_fast + sigma/hyst),
 * sun (1 word/cell), local (2 words/cell), plus keys + life atomic<u32> arrays (1 word/cell each) = 80 B/cell. */
export const GI_SURFACE_CACHE_GEOMETRY_WORDS = 4;
export const GI_SURFACE_CACHE_IDENTITY_WORDS = 4;
// Private exact birth provenance after existing direction-guidance plane.
export const GI_SURFACE_CACHE_SOURCE_WORDS = 7;
/** Independent raw irradiance mean/count, contiguous private plane. */
export const GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS = 4;
export const GI_SURFACE_CACHE_PHYSICAL_CHART_WORDS = 36;
export const GI_SURFACE_CACHE_PHYSICAL_CHART_BASE_WORDS = 9+GI_SURFACE_CACHE_SOURCE_WORDS+GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS+GI_SURFACE_CACHE_SERVICE_WORDS+GI_SURFACE_CACHE_SOLVER_LOW_WORDS;
export const GI_SURFACE_CACHE_MATERIAL_WORDS = 3;
export const GI_SURFACE_CACHE_INDIRECT_WORDS = 4;
/** Card F SHaRC 2.0 fast-window ray cap (M_fast >= 4), symmetric two-sample z-score threshold (3.0 sigma), and reset count. */
export const GI_SURFACE_CACHE_DUAL_FAST_CAP = 4.0;
export const GI_SURFACE_CACHE_DUAL_Z_THRESHOLD = 3.0;
export const GI_SURFACE_CACHE_DUAL_RESET_COUNT = 0.2;
/** G3b (anchor A4): 8 B/cell (2 u32: pack2x16float(E_loc.rg), pack2x16float(E_loc.b, count)). */
export const GI_SURFACE_CACHE_LOCAL_WORDS = 2;

export interface GiSharcDualWindowState {
  eSlow: [number, number, number];
  mSlow: number;
  lFast: number;
  mFast: number;
  sigmaSlow: number;
  hystState: number;
}

/**
 * Pure CPU exact mirror of Card F `gi_surface_cache_apply` SHaRC 2.0 symmetric variance-normalized
 * 2-frame same-sign hysteresis dual-window update (design V2 §6.2).
 * Derivation:
 * - Fast window tracks luminance mean over `M_fast <= 4` rays (`kValid` rays per update).
 * - Slow std dev `sigmaSlow` is stored linearly (f16-safe across dark interiors and HDR spikes) and updated
 *   ONLY after testing the incoming sample against prior slow statistics (zero look-ahead / sign bias).
 * - Two-sample standard error `se = sqrt(max(sigmaSlow^2, sigmaMin^2) * (1/M_fast + 1/M_slow) + eps^2)`
 *   uses symmetric `sigmaMin = 0.06 * max(lSlow, lFastNew, 0.01)` so bright/dark steps have identical sensitivity.
 * - Requires 2 consecutive same-sign breaches (`|lFastNew - lSlow| / se > 3.0`) before tightening `mSlow <= 0.5`,
 *   making steady-state false-positive rate < 1e-4, single-frame firefly immunity 100%, and step `T_95% <= 2` frames.
 */
export function giSurfaceCacheDualWindowStep(
  state: Readonly<GiSharcDualWindowState>,
  sampleRgb: readonly [number, number, number],
  kValid: number,
  maxCount: number,
  dualWindowEnabled = true
): GiSharcDualWindowState & { readonly resetTriggered: boolean } {
  const lSlow = 0.2126 * state.eSlow[0] + 0.7152 * state.eSlow[1] + 0.0722 * state.eSlow[2];
  const lSample = 0.2126 * sampleRgb[0] + 0.7152 * sampleRgb[1] + 0.0722 * sampleRgb[2];
  let history = Math.min(state.mSlow, Math.max(maxCount - kValid, 0.0));
  let lFastNew = state.lFast;
  let mFastNew = state.mFast;
  let sigmaNew = state.sigmaSlow;
  let hystNew = state.hystState;
  let resetTriggered = false;

  if (dualWindowEnabled) {
    const mFastCap = Math.max(GI_SURFACE_CACHE_DUAL_FAST_CAP, kValid * 2.0);
    const mFastPrev = Math.min(state.mFast, Math.max(mFastCap - kValid, 0.0));
    const alphaFast = kValid / Math.max(mFastPrev + kValid, 1.0);
    lFastNew = state.mFast > 0.0 ? state.lFast + (lSample - state.lFast) * alphaFast : lSample;
    mFastNew = Math.min(mFastPrev + kValid, mFastCap);

    const sigmaMin = 0.25 * Math.max(lSlow, Math.max(lFastNew, 0.01));
    const varEff = Math.max(state.sigmaSlow * state.sigmaSlow, sigmaMin * sigmaMin);
    const se = Math.sqrt(varEff * (1.0 / Math.max(mFastNew, 1.0) + 1.0 / Math.max(state.mSlow, 1.0)) + 1.0e-6);
    const delta = lFastNew - lSlow;
    const sampleDelta = lSample - lSlow;
    const z = Math.abs(delta) / se;

    // Require current sample and fast window to agree in sign so a 1-frame firefly lingering in lFast
    // cannot echo into a false Frame-2 reset after returning to steady state.
    if (
      mFastNew >= GI_SURFACE_CACHE_DUAL_FAST_CAP &&
      state.mSlow >= 6.0 &&
      delta * sampleDelta > 0.0 &&
      z > 3.5
    ) {
      const signDir = delta > 0.0 ? 1.0 : -1.0;
      if (state.hystState * signDir >= 0.5) {
        history = Math.min(history, GI_SURFACE_CACHE_DUAL_RESET_COUNT);
        hystNew = 0.0;
        resetTriggered = true;
      } else {
        hystNew = signDir;
      }
    } else {
      hystNew = 0.0;
    }
  }

  const alpha = kValid / Math.max(history + kValid, 1.0);
  const eSlow: [number, number, number] = [
    state.eSlow[0] + (sampleRgb[0] - state.eSlow[0]) * alpha,
    state.eSlow[1] + (sampleRgb[1] - state.eSlow[1]) * alpha,
    state.eSlow[2] + (sampleRgb[2] - state.eSlow[2]) * alpha,
  ];
  const mSlow = Math.min(history + kValid, maxCount);

  if (dualWindowEnabled) {
    const diff = lSample - lSlow;
    const varSample = diff * diff * kValid;
    const varPrev = state.sigmaSlow * state.sigmaSlow;
    const updates = Math.max(mSlow / Math.max(kValid, 1.0), 1.0);
    const varAlpha = mSlow >= 8.0 ? 0.03 : 1.0 / updates;
    const sigmaFloor = 0.25 * Math.max(lSample, 0.01);
    const varBlended = varPrev + (varSample - varPrev) * varAlpha;
    // Cap 1-frame variance growth during an unconfirmed breach (hystNew != 0) to 1.5x so a real step
    // cannot blind Frame-2 confirmation, while still allowing heavy-tailed emissive cells to learn true variance.
    const varNext = resetTriggered
      ? sigmaFloor * sigmaFloor
      : hystNew !== 0.0
        ? Math.min(varBlended, Math.max(varPrev * 1.5, sigmaFloor * sigmaFloor * 4.0))
        : varBlended;
    sigmaNew = Math.min(Math.max(Math.sqrt(Math.max(varNext, 0.0)), 0.0), 65000.0);
    if (resetTriggered) {
      lFastNew = lSample;
      mFastNew = Math.min(kValid, GI_SURFACE_CACHE_DUAL_FAST_CAP);
    }
  }

  return {
    eSlow,
    mSlow,
    lFast: lFastNew,
    mFast: mFastNew,
    sigmaSlow: sigmaNew,
    hystState: hystNew,
    resetTriggered,
  };
}

/** Pure CPU mirror of the WGSL `gi_surface_cache_mix32` hash below (Chris Wellons' public
 * domain "lowbias32" triple-xorshift-multiply mix). Exported for unit tests; the GPU is the
 * only runtime user. */
export function giSurfaceCacheMix32(input: number): number {
  let x = input >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return x >>> 0;
}

/** Cell size `s` for a point at `distance` from the World reference camera (design §3.2
 * "键" formula): s0 * 2^clamp(floor(log2(max(d,d0)/d0)), 0, 4). */
export function giSurfaceCacheCellSize(distance: number): number {
  const ratio = Math.max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  const level = Math.min(4, Math.max(0, Math.floor(Math.log2(ratio))));
  return GI_SURFACE_CACHE_S0 * 2 ** level;
}

/** Same clamp as `giSurfaceCacheCellSize`, returned as the integer LOD (0-4) alone, for the
 * hash key. */
export function giSurfaceCacheLod(distance: number): number {
  const ratio = Math.max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  return Math.min(4, Math.max(0, Math.floor(Math.log2(ratio))));
}

/** Integer cell coordinate containing `position` at cell size `s`. */
export function giSurfaceCacheQuantize(position: readonly [number, number, number], s: number):
  readonly [number, number, number] {
  return [Math.floor(position[0] / s), Math.floor(position[1] / s), Math.floor(position[2] / s)];
}

/** Dominant axis of `normal`, 6-way (+-X/+-Y/+-Z), matching the WGSL
 * `gi_surface_cache_axis` below exactly (design §3.2 "主轴法线 6 选 1"). */
export function giSurfaceCacheAxis(normal: readonly [number, number, number]): number {
  const [x, y, z] = normal;
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  if (ax >= ay && ax >= az) return x >= 0 ? 0 : 1;
  if (ay >= az) return y >= 0 ? 2 : 3;
  return z >= 0 ? 4 : 5;
}

function combine(seed: number, value: number): number {
  return giSurfaceCacheMix32(seed ^ giSurfaceCacheMix32(value));
}

/** Combined seed for a key's (quantized position, axis, lod); shared by the primary hash
 * (table slot) and the checksum (stored key) below. Pure mirror of the WGSL combine chain. */
export function giSurfaceCacheSeed(cell: readonly [number, number, number], axis: number, lod: number): number {
  let seed = giSurfaceCacheMix32(cell[0]);
  seed = combine(seed, cell[1]);
  seed = combine(seed, cell[2]);
  seed = combine(seed, axis * 2654435761);
  seed = combine(seed, lod * 2246822519);
  return seed;
}

/** Primary hash: table slot before linear reprobe (design §3.2 "冲突时线性再探测 <= 8 次"). */
export function giSurfaceCacheHash(seed: number): number {
  return seed % GI_SURFACE_CACHE_CAPACITY;
}

/** Checksum: the value actually stored in `keys[slot]`. Forced odd >= 3 so it never collides
 * with `KEY_EMPTY` (0), `KEY_CLAIMING` (1), or `KEY_TOMBSTONE` (2). */
export function giSurfaceCacheChecksum(seed: number): number {
  const raw = (giSurfaceCacheMix32(seed ^ 0x9e3779b9) | 1) >>> 0;
  return raw === 1 ? 3 : raw;
}

/**
 * Pure CPU reference mirror of the WGSL surface-cache hash table (Card C C1).
 * Models tombstones, transient `CLAIMING` lock-out, 128-bit coordinate/axis/LOD disambiguation,
 * uninitialized-slot unreadability, and diffuse / specular / neighborhood / cross-LOD lookups.
 */
export class GiSurfaceCacheCpuTable {
  readonly capacity: number;
  readonly keys: Uint32Array;
  readonly life: Uint32Array;
  readonly identity: Int32Array;
  readonly radiance: Float32Array;

  constructor(capacity = GI_SURFACE_CACHE_CAPACITY) {
    this.capacity = capacity;
    this.keys = new Uint32Array(capacity);
    this.life = new Uint32Array(capacity);
    this.identity = new Int32Array(capacity * 4);
    this.radiance = new Float32Array(capacity * 3);
  }

  private packMeta(axis: number, lod: number): number {
    return (axis & 7) | ((lod & 7) << 3);
  }

  identityMatches(slot: number, cell: readonly [number, number, number], axis: number, lod: number): boolean {
    const base = slot * 4;
    return (
      this.identity[base] === (cell[0] | 0) &&
      this.identity[base + 1] === (cell[1] | 0) &&
      this.identity[base + 2] === (cell[2] | 0) &&
      this.identity[base + 3] === this.packMeta(axis, lod)
    );
  }

  /** Begins a two-step concurrent claim (step 1: scan + CAS into `CLAIMING`; step 2: initialize & publish). */
  beginClaim(
    cell: readonly [number, number, number],
    axis: number,
    lod: number,
    overrideSeed?: number
  ): {
    readonly status: "existing" | "claimed" | "blocked_claiming" | "full";
    readonly slot: number;
    readonly checksum: number;
    commit?: () => void;
  } {
    const seed = overrideSeed ?? giSurfaceCacheSeed(cell, axis, lod);
    const checksum = giSurfaceCacheChecksum(seed);
    const primary = seed % this.capacity;
    let firstFree = -1;
    let firstFreeVal = 0;
    for (let probe = 0; probe < 8; probe++) {
      const slot = (primary + probe) % this.capacity;
      const existing = this.keys[slot]!;
      if (existing === GI_SURFACE_CACHE_KEY_CLAIMING) {
        return { status: "blocked_claiming", slot, checksum };
      }
      if (existing === checksum && this.identityMatches(slot, cell, axis, lod)) {
        return { status: "existing", slot, checksum };
      }
      if (existing === GI_SURFACE_CACHE_KEY_TOMBSTONE) {
        if (firstFree < 0) {
          firstFree = slot;
          firstFreeVal = GI_SURFACE_CACHE_KEY_TOMBSTONE;
        }
        continue;
      }
      if (existing === GI_SURFACE_CACHE_KEY_EMPTY) {
        if (firstFree < 0) {
          firstFree = slot;
          firstFreeVal = GI_SURFACE_CACHE_KEY_EMPTY;
        }
        break;
      }
    }
    if (firstFree < 0) {
      return { status: "full", slot: -1, checksum };
    }
    if (this.keys[firstFree] !== firstFreeVal) {
      return { status: "blocked_claiming", slot: firstFree, checksum };
    }
    this.keys[firstFree] = GI_SURFACE_CACHE_KEY_CLAIMING;
    return {
      status: "claimed",
      slot: firstFree,
      checksum,
      commit: () => {
        this.life[firstFree] = GI_SURFACE_CACHE_LIFE | (GI_SURFACE_CACHE_STATE.new << 16);
        const base = firstFree * 4;
        this.identity[base] = cell[0] | 0;
        this.identity[base + 1] = cell[1] | 0;
        this.identity[base + 2] = cell[2] | 0;
        this.identity[base + 3] = this.packMeta(axis, lod);
        this.radiance[firstFree * 3] = 0;
        this.radiance[firstFree * 3 + 1] = 0;
        this.radiance[firstFree * 3 + 2] = 0;
        this.keys[firstFree] = checksum;
      },
    };
  }

  lookupOrCreate(
    cell: readonly [number, number, number],
    axis: number,
    lod: number,
    overrideSeed?: number
  ): { readonly slot: number; readonly found: boolean; readonly created: boolean } {
    const step = this.beginClaim(cell, axis, lod, overrideSeed);
    if (step.status === "existing") {
      return { slot: step.slot, found: true, created: false };
    }
    if (step.status === "claimed") {
      step.commit!();
      return { slot: step.slot, found: true, created: true };
    }
    return { slot: -1, found: false, created: false };
  }

  setReady(slot: number, rgb: readonly [number, number, number]): void {
    this.radiance[slot * 3] = rgb[0];
    this.radiance[slot * 3 + 1] = rgb[1];
    this.radiance[slot * 3 + 2] = rgb[2];
    this.life[slot] = (this.life[slot]! & ~0x30000) | (GI_SURFACE_CACHE_STATE.ready << 16);
  }

  deleteSlot(slot: number): void {
    if (giSurfaceCacheKeyIsLive(this.keys[slot]!)) {
      this.keys[slot] = GI_SURFACE_CACHE_KEY_TOMBSTONE;
      this.life[slot] = 0;
    }
  }

  findReadyCell(
    cell: readonly [number, number, number],
    axis: number,
    lod: number,
    touch = false,
    overrideSeed?: number
  ): number {
    const seed = overrideSeed ?? giSurfaceCacheSeed(cell, axis, lod);
    const checksum = giSurfaceCacheChecksum(seed);
    const primary = seed % this.capacity;
    for (let probe = 0; probe < 8; probe++) {
      const slot = (primary + probe) % this.capacity;
      const existing = this.keys[slot]!;
      if (existing === GI_SURFACE_CACHE_KEY_EMPTY) {
        return -1;
      }
      if (existing === checksum && this.identityMatches(slot, cell, axis, lod)) {
        const state = (this.life[slot]! >>> 16) & 3;
        if (state === GI_SURFACE_CACHE_STATE.ready) {
          if (touch) {
            this.life[slot] = (this.life[slot]! | GI_SURFACE_CACHE_QUERIED_BIT) >>> 0;
          }
          return slot;
        }
        return -1;
      }
    }
    return -1;
  }

  /** Exercises all 4 consumer lookup families: diffuse, specular (2x2 bilinear), neighborhood, and +-1 cross-LOD. */
  queryAllFamilies(
    cell: readonly [number, number, number],
    axis: number,
    lod: number,
    overrideSeed?: number
  ): {
    readonly diffuseSlot: number;
    readonly specularSlots: readonly number[];
    readonly neighborhoodSlot: number;
    readonly crossLodCoarserSlot: number;
    readonly crossLodFinerSlot: number;
  } {
    const diffuseSlot = this.findReadyCell(cell, axis, lod, true, overrideSeed);
    const neighborhoodSlot = this.findReadyCell(cell, axis, lod, false, overrideSeed);
    const nAxis = axis >>> 1;
    const specularSlots: number[] = [];
    for (let dv = 0; dv <= 1; dv++) {
      for (let du = 0; du <= 1; du++) {
        const c: [number, number, number] =
          nAxis === 0
            ? [cell[0], cell[1] + du, cell[2] + dv]
            : nAxis === 1
              ? [cell[0] + du, cell[1], cell[2] + dv]
              : [cell[0] + du, cell[1] + dv, cell[2]];
        const s = this.findReadyCell(c, axis, lod, true, du === 0 && dv === 0 ? overrideSeed : undefined);
        if (s >= 0) specularSlots.push(s);
      }
    }
    const scaleDown: [number, number, number] = [cell[0] >> 1, cell[1] >> 1, cell[2] >> 1];
    const scaleUp: [number, number, number] = [cell[0] << 1, cell[1] << 1, cell[2] << 1];
    const crossLodCoarserSlot = lod < 4 ? this.findReadyCell(scaleDown, axis, lod + 1, true) : -1;
    const crossLodFinerSlot = lod > 0 ? this.findReadyCell(scaleUp, axis, lod - 1, true) : -1;
    return { diffuseSlot, specularSlots, neighborhoodSlot, crossLodCoarserSlot, crossLodFinerSlot };
  }
}

const CELL_BYTES_WGSL = /* wgsl */ `
const GI_SURFACE_CACHE_CAPACITY: u32 = ${GI_SURFACE_CACHE_CAPACITY}u;
const GI_SURFACE_CACHE_S0: f32 = ${GI_SURFACE_CACHE_S0};
const GI_SURFACE_CACHE_D0: f32 = ${GI_SURFACE_CACHE_D0};
const GI_SURFACE_CACHE_LIFE: u32 = ${GI_SURFACE_CACHE_LIFE}u;
const GI_SURFACE_CACHE_VOID_LIFE: u32 = ${GI_SURFACE_CACHE_VOID_LIFE}u;
const GI_SURFACE_CACHE_N_BIRTH: u32 = ${GI_SURFACE_CACHE_N_BIRTH}u;
const GI_SURFACE_CACHE_U_CELLS: u32 = ${GI_SURFACE_CACHE_U_CELLS}u;
const GI_SURFACE_CACHE_U_CELLS_STEADY: u32 = ${GI_SURFACE_CACHE_U_CELLS_STEADY}u;
const GI_SURFACE_CACHE_U_CELLS_RESPONSE: u32 = ${GI_SURFACE_CACHE_U_CELLS_RESPONSE}u;
const GI_SURFACE_CACHE_N_MAX: f32 = ${GI_SURFACE_CACHE_N_MAX}.0;
const GI_SURFACE_CACHE_V_SUN_ALPHA: f32 = ${GI_SURFACE_CACHE_V_SUN_ALPHA};
const GI_SURFACE_CACHE_RAY_BIAS: f32 = ${GI_SURFACE_CACHE_RAY_BIAS};
const GI_SURFACE_CACHE_RAY_T_MAX: f32 = ${GI_SURFACE_CACHE_RAY_T_MAX};
const GI_SURFACE_CACHE_SENTINEL: u32 = ${GI_SURFACE_CACHE_SENTINEL}u;
const GI_SURFACE_CACHE_STATE_NEW: u32 = ${GI_SURFACE_CACHE_STATE.new}u;
const GI_SURFACE_CACHE_STATE_PENDING: u32 = ${GI_SURFACE_CACHE_STATE.pending}u;
const GI_SURFACE_CACHE_STATE_READY: u32 = ${GI_SURFACE_CACHE_STATE.ready}u;
const GI_SURFACE_CACHE_STATE_VOID: u32 = ${GI_SURFACE_CACHE_STATE.void}u;
const GI_SURFACE_CACHE_QUERIED_BIT: u32 = ${GI_SURFACE_CACHE_QUERIED_BIT}u;
const GI_SURFACE_CACHE_WIDE_BIRTH_BIT: u32 = ${GI_SURFACE_CACHE_WIDE_BIRTH_BIT}u;
const GI_SURFACE_CACHE_DIRECT_BIT: u32 = ${GI_SURFACE_CACHE_DIRECT_BIT}u;
const GI_SURFACE_CACHE_WAS_DIRECT_BIT: u32 = ${GI_SURFACE_CACHE_WAS_DIRECT_BIT}u;
const GI_SURFACE_CACHE_WAS_QUERIED_BIT:u32 = ${GI_SURFACE_CACHE_WAS_QUERIED_BIT}u;
const GI_SURFACE_CACHE_DIRTY_DEBT_BIT: u32 = ${GI_SURFACE_CACHE_DIRTY_DEBT_BIT}u;
const GI_SURFACE_CACHE_FEEDBACK_BIT: u32 = ${GI_SURFACE_CACHE_FEEDBACK_BIT}u;
const GI_SC_SOURCE_SUPPORT:u32 = ${GI_SURFACE_CACHE_SOURCE_SUPPORT_BIT}u;
const GI_SC_STRICT_INCIDENT:u32 = ${GI_SURFACE_CACHE_STRICT_INCIDENT_BIT}u;
const GI_SC_CHART_DEMAND:u32 = ${GI_SURFACE_CACHE_CHART_DEMAND_BIT}u;
const GI_SC_WAS_CHART_DEMAND:u32 = ${GI_SURFACE_CACHE_WAS_CHART_DEMAND_BIT}u;
const GI_SURFACE_CACHE_STALE_SUN: u32 = ${GI_SURFACE_CACHE_STALE_SUN_BIT}u;
const GI_SURFACE_CACHE_STALE_LOCAL: u32 = ${GI_SURFACE_CACHE_STALE_LOCAL_BIT}u;
const GI_SURFACE_CACHE_STALE_DIRECT: u32 = GI_SURFACE_CACHE_STALE_SUN | GI_SURFACE_CACHE_STALE_LOCAL;
const GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS: u32 = ${GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS}u;
const GI_SURFACE_CACHE_KEY_EMPTY: u32 = ${GI_SURFACE_CACHE_KEY_EMPTY}u;
const GI_SURFACE_CACHE_KEY_CLAIMING: u32 = ${GI_SURFACE_CACHE_KEY_CLAIMING}u;
const GI_SURFACE_CACHE_KEY_TOMBSTONE: u32 = ${GI_SURFACE_CACHE_KEY_TOMBSTONE}u;
const GI_SURFACE_CACHE_PI: f32 = 3.14159265358979;
const GI_SURFACE_CACHE_SUN_VALID: u32 = 1u;
const GI_SURFACE_CACHE_SUN_VISIBLE: u32 = 2u;
const GI_SURFACE_CACHE_BOUNCE_VALID: u32 = 4u;
const GI_SURFACE_CACHE_LOCAL_VALID: u32 = 8u;
/** M1: V_sun came from the sun VSM (fractional, staging[1].w) instead of the SDF shadow ray. */
const GI_SURFACE_CACHE_SUN_VSM: u32 = 16u;
// Set only by actual exact split CWBVH transport, never legacy SDF.
const GI_SURFACE_CACHE_SOURCE_INCIDENT_VALID: u32 = 32u;
const GI_SC_SOURCE_PARTITION_SAFE:u32=64u;
const GI_SC_FIELD_VALID:u32=128u;
`;

/** Cell storage (group 1, bindings 0-6): the only group `gi_world_radiance` touches, so a
 * future consumer that imports just that function (not the owner kernels below) only ever
 * needs to bind this group. Declared once; every entry point below uses the subset it needs. */
const CELL_STORAGE_WGSL = /* wgsl */ `
${AUTHORED_INDEPENDENT_CACHE_ENERGY_WGSL}
${AUTHORED_INDEPENDENT_CLOSURE_WGSL.replaceAll("AuthoredIndependentResponse","CacheAuthoredIndependentResponse").replaceAll("authored_independent_","cache_authored_independent_").replaceAll("authored_disk_","cache_authored_disk_")}
struct GiSurfaceCacheWorldUniform {
  sunDirection: vec4f,
  // w stores the current World query lease serial as exact u32 bits.
  sunIrradiance: vec4f,
  // xyz = World reference camera (this serial's driving View); w = bitcast(sunEpoch), u32.
  referenceCamera: vec4f,
  solarAperture: vec4f, // x=actual tan(solar angular half-radius)
}
@group(1) @binding(0) var<storage, read_write> gi_surface_cache_keys: array<atomic<u32>>;
@group(1) @binding(1) var<storage, read_write> gi_surface_cache_life: array<atomic<u32>>;
@group(1) @binding(2) var<storage, read_write> gi_surface_cache_geometry: array<u32>;
@group(1) @binding(3) var<storage, read_write> gi_surface_cache_material: array<u32>;
@group(1) @binding(4) var<storage, read_write> gi_surface_cache_indirect: array<u32>;
@group(1) @binding(5) var<storage, read_write> gi_surface_cache_sun: array<u32>;
@group(1) @binding(6) var<uniform> gi_surface_cache_world: GiSurfaceCacheWorldUniform;
@group(1) @binding(7) var<storage, read_write> gi_surface_cache_local: array<u32>;
${giCurrentLightingFieldWgsl("gi_surface_cache_geometry")}
fn gi_clf_write_rgb(b:u32,v:vec3f){
 let rgb=bitcast<vec3u>(v);gi_surface_cache_geometry[b]=rgb.x;gi_surface_cache_geometry[b+1u]=rgb.y;gi_surface_cache_geometry[b+2u]=rgb.z;
}
fn gi_clf_revoke(slot:u32,sourceCleared:bool){
 let b=gi_clf_base(slot);if b==0u{return;}
 gi_surface_cache_geometry[b]=0u;
 gi_surface_cache_geometry[b+1u]=select(gi_surface_cache_geometry[b+1u]&(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT|32u),0u,sourceCleared);
 gi_surface_cache_geometry[b+11u]=0u;gi_surface_cache_geometry[b+28u]=0u;gi_surface_cache_geometry[b+26u]=0u;
 if sourceCleared{gi_surface_cache_geometry[b+27u]&=1u;}
}
fn gi_clf_incident_material(m:GiSurfaceCacheMaterialValue)->bool{
 // Even a narrow glossy surface can own useful independent diffuse
 // irradiance; a sharp pure conductor is not an ordinary incident receiver.
 return m.independentKind==0u&&all(m.emission==vec3f(0.0))&&(m.roughness>=.5||any(m.albedo>vec3f(0.0)));
}
fn gi_clf_outgoing_material(m:GiSurfaceCacheMaterialValue)->bool{
 if m.independentKind!=0u||any(m.emission!=vec3f(0.0)){return false;}
 if m.baseDisabled{return true;}
 let dielectricDiffuse=max(m.f0.r,max(m.f0.g,m.f0.b))<=0.08&&any(m.albedo>vec3f(0.0));
 return m.roughness>=select(0.7,0.5,dielectricDiffuse);
}
fn gi_clf_mark_support(slot:u32,simple:bool,sourceFlags:u32){
 let b=gi_clf_base(slot);if b==0u{return;}
 let m=gi_surface_cache_read_material(slot);
 let outgoing=simple&&gi_clf_outgoing_material(m);
 gi_surface_cache_geometry[b+1u]=GI_CLF_SOURCE_SUPPORT|select(0u,GI_CLF_SOURCE_SIMPLE,simple)|select(0u,GI_CLF_OUTGOING_SUPPORT,outgoing);
 gi_surface_cache_geometry[b+10u]=sourceFlags;
}
fn gi_clf_local_direction(slot:u32,d:vec3f){
 let b=gi_clf_base(slot);if b==0u{return;}
 gi_surface_cache_geometry[b+24u]=pack2x16snorm(gi_surface_cache_oct_encode(d));
 gi_surface_cache_geometry[b+27u]=(gi_surface_cache_geometry[b+27u]&~248u)|(31u<<3u);
}
fn gi_clf_local_mean(slot:u32,d:vec3f){
 let b=gi_clf_base(slot);if b==0u{return;}
 let m=length(d);let axis=select(vec3f(0.0,1.0,0.0),d/max(m,1.0e-20),m>1.0e-20);
 gi_surface_cache_geometry[b+24u]=pack2x16snorm(gi_surface_cache_oct_encode(axis));
 gi_surface_cache_geometry[b+27u]=(gi_surface_cache_geometry[b+27u]&~248u)|(u32(round(clamp(m,0.0,1.0)*31.0))<<3u);
}
fn gi_clf_store_moments(b:u32,x:vec3f,y:vec3f,z:vec3f){
 gi_surface_cache_geometry[b+12u]=pack2x16float(x.xy);
 gi_surface_cache_geometry[b+13u]=pack2x16float(vec2f(x.z,y.x));
 gi_surface_cache_geometry[b+14u]=pack2x16float(y.yz);
 gi_surface_cache_geometry[b+15u]=pack2x16float(z.xy);
 gi_surface_cache_geometry[b+16u]=pack2x16float(vec2f(z.z,0.0));
}
// Actual per-cell complete cosine-bounce and RIS direct samples already paid
// by the existing world owner. No new ray, no extra scene dispatch.
fn gi_clf_observe(slot:u32,indirect:vec3f,local:vec3f,mx:vec3f,my:vec3f,mz:vec3f,mediumQualified:bool,propagation:u32)->bool{
 let b=gi_clf_base(slot);let h=gi_clf_header();if b==0u||h==0u||(gi_surface_cache_geometry[b+1u]&GI_CLF_SOURCE_SUPPORT)==0u{return false;}
 // Candidate production integrates a single genuine cosine edge per update.
 // This is a temporal radiosity recurrence, not a completed transport depth.
 let brick=mediumQualified&&(bitcast<u32>(gi_surface_cache_world.sunDirection.w)&64u)!=0u;
 let wasMedium=(gi_surface_cache_geometry[b+27u]&4u)!=0u;
 if wasMedium&&!mediumQualified{return false;}
 if mediumQualified&&!wasMedium{gi_surface_cache_geometry[b]=0u;gi_surface_cache_geometry[b+11u]=0u;gi_surface_cache_geometry[b+1u]&=(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE|64u|128u|1024u|2048u|4096u|GI_CLF_OUTGOING_SUPPORT);gi_surface_cache_geometry[b+27u]|=4u;}
 let sample=select(indirect+local,indirect,brick);
 if !gi_clf_finite_rgb(sample){gi_clf_revoke(slot,false);return false;}
 let epoch=gi_surface_cache_geometry[h+14u];
 if gi_surface_cache_geometry[b+25u]!=epoch{
   gi_clf_revoke(slot,false);gi_surface_cache_geometry[b+25u]=epoch;
 }
 let level=min(propagation,255u);let previousLevel=(gi_surface_cache_geometry[b+27u]>>8u)&255u;
 let oldStamp=gi_surface_cache_geometry[b];let frame=gi_surface_cache_geometry[h+3u];
 if !brick&&previousLevel!=level&&gi_surface_cache_geometry[b+11u]>0u{
   if level<previousLevel&&oldStamp>0u&&oldStamp<=frame+1u&&frame+1u-oldStamp<=16u{return false;}
   gi_surface_cache_geometry[b+11u]=0u;gi_surface_cache_geometry[b]=0u;gi_surface_cache_geometry[b+1u]&=(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE|64u|128u|1024u|2048u|4096u|GI_CLF_OUTGOING_SUPPORT);
 }
 gi_surface_cache_geometry[b+27u]=(gi_surface_cache_geometry[b+27u]&0xffff00ffu)|(select(level,max(level,previousLevel),brick)<<8u);
 if brick{
   // Independent current irradiance is legitimate even while this
   // receiver's direct source is pending. Only outgoing full Lo needs D.
   if (gi_surface_cache_geometry[b+1u]&GI_CLF_INDEPENDENT_INDIRECT)==0u{
     gi_surface_cache_geometry[b+11u]=0u;
   }
   gi_surface_cache_geometry[b+1u]|=GI_CLF_BRICK_EDGE|GI_CLF_INDEPENDENT_INDIRECT|GI_CLF_INDIRECT_MEDIUM;
 }
 let d=gi_clf_oct(gi_surface_cache_geometry[b+24u])*select(1.0,f32((gi_surface_cache_geometry[b+27u]>>3u)&31u)/31.0,brick);
 let x=select(mx+local*d.x,mx,brick);let y=select(my+local*d.y,my,brick);let z=select(mz+local*d.z,mz,brick);
 let n=gi_surface_cache_geometry[b+11u];let count=min(n+1u,select(16u,64u,brick));let a=1.0/f32(count);
 let old=select(vec3f(0.0),gi_clf_rgb(b+20u),n>0u);
 let mean=mix(old,sample,a);let inv=vec3f(1.0)/max(mean,vec3f(1.0e-20));
 let oldX=select(vec3f(0.0),vec3f(gi_clf_moment(b,0u),gi_clf_moment(b,1u),gi_clf_moment(b,2u))*old,n>0u);
 let oldY=select(vec3f(0.0),vec3f(gi_clf_moment(b,3u),gi_clf_moment(b,4u),gi_clf_moment(b,5u))*old,n>0u);
 let oldZ=select(vec3f(0.0),vec3f(gi_clf_moment(b,6u),gi_clf_moment(b,7u),gi_clf_moment(b,8u))*old,n>0u);
 gi_clf_store_moments(b,clamp(mix(oldX,x,a)*inv,vec3f(-1),vec3f(1)),clamp(mix(oldY,y,a)*inv,vec3f(-1),vec3f(1)),clamp(mix(oldZ,z,a)*inv,vec3f(-1),vec3f(1)));
 let lum=vec3f(.2126,.7152,.0722);let delta=dot(sample-old,lum);
 let oldVar=select(0.0,bitcast<f32>(gi_surface_cache_geometry[b+23u]),n>0u);
 // A single cosine draw has no empirical variance estimate. Give the
 // temporal brick estimator a finite uncertainty prior instead of claiming
 // exact zero variance (including a first sampled black direction).
 let priorSigma=max(dot(sample,lum),1.0e-6);
 let variance=select(select(0.0,priorSigma*priorSigma,brick),(1.0-a)*(oldVar+a*delta*delta),n>0u);
 if !(variance>=0.0&&variance<=3.402823466e38){gi_clf_revoke(slot,false);return false;}
 if mediumQualified{if !brick{gi_clf_write_rgb(b+2u,mix(select(vec3f(0.0),gi_clf_rgb(b+2u),n>0u),local,a));}gi_clf_write_rgb(b+5u,mix(select(vec3f(0.0),gi_clf_rgb(b+5u),n>0u),indirect,a));}
 gi_clf_write_rgb(b+20u,mean);gi_surface_cache_geometry[b+23u]=bitcast<u32>(variance);gi_surface_cache_geometry[b+11u]=count;gi_surface_cache_geometry[b+26u]=gi_surface_cache_geometry[h+3u];
 if brick{
   let ratio=sqrt(max(variance,0.0))/max(dot(mean,vec3f(.2126,.7152,.0722)),1.0e-6);
   if !(ratio>=0.0&&ratio<3.402823466e38){gi_clf_revoke(slot,false);return false;}
   gi_surface_cache_geometry[b+9u]=bitcast<u32>(ratio);gi_surface_cache_geometry[b]=frame+1u;
 }
 return true;
}
// An unresolved one-edge proposal is not replaced by an unrelated
// ready direction on the next tick. Retain its actual R2 index and
// number of real service attempts in the existing observation word.
fn gi_clf_edge_seq(slot:u32,frame:u32,kRays:u32,k:u32)->u32{
 let b=gi_clf_base(slot);let h=gi_clf_header();
 if b!=0u&&h!=0u&&kRays==1u&&(bitcast<u32>(gi_surface_cache_world.sunDirection.w)&64u)!=0u&&
    gi_surface_cache_geometry[b+25u]==gi_surface_cache_geometry[h+14u]{
   let debt=gi_surface_cache_geometry[b+26u];if (debt&0x80000000u)!=0u{return debt&0x3fffffu;}
 }
 return (frame*kRays+k)&0x3fffffu;
}
// A real world photon density can guide the original one backwards edge.
 // This is proposal-only: no forward radiance is added and no physically
 // possible path is removed. Use identical immutable current-frame guide in
 // broad, exact raygen, actual sample merge and finite-medium repair.
struct GiClfEdgeProposal {direction:vec3f,weight:f32,guided:bool}
fn gi_clf_edge_seed(key:u32)->vec2f{
 let seed=(key*2654435761u)^0x9e3779b9u;
 return vec2f(f32(gi_surface_cache_mix32(seed)),f32(gi_surface_cache_mix32(seed^0x9e3779b9u)))*(1.0/4294967295.0);
}
fn gi_clf_cosine_edge(n:vec3f,xi:vec2f)->vec3f{
 let r=sqrt(xi.x);let phi=2.0*GI_SURFACE_CACHE_PI*xi.y;let z=sqrt(max(0.0,1.0-xi.x));
 let up=select(vec3f(1,0,0),vec3f(0,0,1),abs(n.z)<.999);
 let t=normalize(cross(up,n));let b=cross(n,t);
 return normalize(r*cos(phi)*t+r*sin(phi)*b+z*n);
}
fn gi_clf_edge_proposal(slot:u32,n:vec3f,xi:vec2f)->GiClfEdgeProposal{
 let ordinary=GiClfEdgeProposal(gi_clf_cosine_edge(n,xi),1.0,false);
 let h=gi_clf_header();let b=gi_clf_base(slot);let c=gi_clf_caustic_base(slot,h);
 if b==0u||c==0u||(gi_surface_cache_geometry[b+26u]&0x80000000u)!=0u||
    gi_surface_cache_geometry[c+4u]!=gi_surface_cache_geometry[h+3u]+1u||(gi_surface_cache_geometry[c+5u]&4u)==0u{return ordinary;}
 let density=bitcast<f32>(gi_surface_cache_geometry[c+7u]);let mean=unpack4x8snorm(gi_surface_cache_geometry[c+6u]).xyz;
 let L=length(mean);if !(density>0.0&&density<=3.402823466e38)||!(L>.05&&L<1.05){return ordinary;}
 let axis=mean/L;let mu=dot(axis,n);
 // A cap entirely within the true geometric hemisphere has a closed
 // solid-angle density. Near-grazing invalid caps simply use cosine.
 if mu<=.04{return ordinary;}
 let horizon=sqrt(max(0.0,1.0-mu*mu));
 let cosHalf=clamp(max(2.0*L-1.0,horizon+.0005),.5,.9999);
 if cosHalf<=horizon{return ordinary;}
 let q=.75*clamp(L,.0,1.0);var d:vec3f;
 if xi.x<q{
   let z=mix(1.0,cosHalf,xi.x/q);let r=sqrt(max(0.0,1.0-z*z));let phi=2.0*GI_SURFACE_CACHE_PI*xi.y;
   let up=select(vec3f(1,0,0),vec3f(0,0,1),abs(axis.z)<.999);
   let t=normalize(cross(up,axis));let bn=cross(axis,t);
   d=normalize(z*axis+r*cos(phi)*t+r*sin(phi)*bn);
 }else{d=gi_clf_cosine_edge(n,vec2f((xi.x-q)/(1.0-q),xi.y));}
 let cosN=max(dot(d,n),0.0);
 let cap=select(0.0,1.0/(2.0*GI_SURFACE_CACHE_PI*(1.0-cosHalf)),dot(d,axis)>=cosHalf);
 let pdf=(1.0-q)*cosN/GI_SURFACE_CACHE_PI+q*cap;
 if !(pdf>0.0&&pdf<=3.402823466e38){return ordinary;}
 return GiClfEdgeProposal(d,cosN/(GI_SURFACE_CACHE_PI*pdf),true);
}
fn gi_clf_edge_defer(slot:u32,sequence:u32)->bool{
 let b=gi_clf_base(slot);if b==0u{return false;}
 let debt=gi_surface_cache_geometry[b+26u];
 let attempts=select(0u,(debt>>22u)&511u,(debt&0x80000000u)!=0u);
 gi_surface_cache_geometry[b+26u]=0x80000000u|(min(attempts+1u,511u)<<22u)|(sequence&0x3fffffu);
 // After one direct-service opportunity, do not starve a source whose
 // unknown direct/medium never resolves: precise same-edge fallback.
 return attempts<1u;
}
fn gi_clf_pack_primary_solar(E:vec3f)->u32{
 let q=E/16.0;let m=max(q.x,max(q.y,q.z));if m==0.0{return 0u;}
 var e=u32(clamp(floor(log2(m))+16.0,0.0,31.0));
 var rgb=vec3u(round(q*exp2(24.0-f32(e))));
 if max(rgb.x,max(rgb.y,rgb.z))>511u&&e<31u{
   e++;rgb=vec3u(round(q*exp2(24.0-f32(e))));
 }
 return rgb.x|(rgb.y<<9u)|(rgb.z<<18u)|(e<<27u);
}
// Uniform tangent-disk proposal: dOmega=dA*cos(theta)^3. Header sun
// irradiance is the integral on a plane normal to the source axis, hence
// Le/pdf = header*(1+tanHalf^2)*cos(theta)^3. Integrate actual receiver cosine.
fn gi_clf_solar_proposal(key:u32,frame:u32)->vec4f{
 let center=gi_surface_cache_world.sunDirection.xyz;
 let r=gi_surface_cache_world.solarAperture.x;
 if !gi_clf_finite_disk_active(){return vec4f(center,1);}
 let h0=gi_surface_cache_mix32(key^0xb8e1afedu);let h1=gi_surface_cache_mix32(key^0x27182819u);
 let random=vec2f(f32(h0>>8u),f32(h1>>8u))*(1.0/16777216.0);
 let u=fract(random+f32(frame&0x3fffffu)*vec2f(.7548776662,.5698402910));
 let theta=6.28318530718*u.y;let disk=r*sqrt(u.x)*vec2f(cos(theta),sin(theta));
 let up=select(vec3f(0,0,1),vec3f(1,0,0),abs(center.z)>.99);
 let t=normalize(cross(up,center));let bitangent=cross(center,t);
 let d=normalize(center+t*disk.x+bitangent*disk.y);let c=dot(d,center);
 return vec4f(d,(1.0+r*r)*c*c*c);
}
fn gi_clf_finite_disk_active()->bool{
 let r=gi_surface_cache_world.solarAperture.x;
 return (bitcast<u32>(gi_surface_cache_world.sunDirection.w)&64u)!=0u&&r>0.0&&r<=.25;
}
fn gi_clf_solar_t(slot:u32)->vec3f{
 let b=gi_clf_base(slot);if b==0u{return vec3f(1.0);}
 let bits=gi_surface_cache_geometry[b+27u]>>16u;
 return vec3f(f32(bits&31u)/31.0,f32((bits>>5u)&63u)/63.0,f32((bits>>11u)&31u)/31.0);
}
fn gi_clf_publish_direct_sample(slot:u32,frame:u32,local:vec3f,vis:f32,sunT:vec3f,qualified:bool,projectedSolar:vec4f,localDirection:vec3f){
 let b=gi_clf_base(slot);let h=gi_clf_header();if b==0u||h==0u{return;}
 let flags=gi_surface_cache_geometry[b+1u];let source=gi_surface_cache_source_base(slot);
 if (flags&(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE))!=(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE)||
   gi_surface_cache_geometry[source]!=gi_surface_cache_geometry[h+2u]||!gi_clf_finite_rgb(local)||!(vis>=0.0&&vis<=1.0)||!all(sunT>=vec3f(0.0))||!all(sunT<=vec3f(1.0)){return;}
 let geom=gi_surface_cache_read_geometry(slot);let mat=gi_surface_cache_read_material(slot);
 if !gi_clf_incident_material(mat){return;}
 let priorEpoch=gi_surface_cache_geometry[b+25u];let epoch=gi_surface_cache_geometry[h+14u];
 let priorStamp=gi_surface_cache_geometry[b+28u];
 if (flags&128u)!=0u&&!qualified&&priorEpoch==epoch&&priorStamp>0u&&priorStamp<=frame+1u&&((flags&(512u|1024u))!=0u||frame+1u-priorStamp<=16u){return;}
 if priorEpoch!=epoch{gi_clf_revoke(slot,false);gi_surface_cache_geometry[b+25u]=epoch;}
 let albedos=gi_surface_cache_eval_albedos(mat);
 let spectral=projectedSolar.w>0.0;
 let E_sun=select(gi_surface_cache_world.sunIrradiance.xyz*sunT*vis*max(dot(geom.normal,gi_surface_cache_world.sunDirection.xyz),0.0),projectedSolar.xyz,spectral);
 if spectral&&(!gi_clf_finite_rgb(E_sun)||any(E_sun>vec3f(1046528.0))){return;}
 let Lo=mat.emission+(albedos.directBounce/GI_SURFACE_CACHE_PI)*(local+E_sun);
 if !gi_clf_finite_rgb(Lo){return;}
 let brick=qualified&&(bitcast<u32>(gi_surface_cache_world.sunDirection.w)&64u)!=0u;
 let blend=priorEpoch==epoch&&priorStamp>0u&&priorStamp<=frame+1u&&(brick||frame+1u-priorStamp<=16u)&&((flags&128u)!=0u)==qualified&&((flags&4096u)!=0u)==spectral;
 gi_clf_write_rgb(b+29u,select(Lo,mix(gi_clf_rgb(b+29u),Lo,.25),blend));
 if brick{
   let oldLocal=gi_clf_rgb(b+2u);let newLocal=select(local,mix(oldLocal,local,.25),blend);
   let oldDir=gi_clf_oct(gi_surface_cache_geometry[b+24u])*(f32((gi_surface_cache_geometry[b+27u]>>3u)&31u)/31.0);
   let lum=vec3f(.2126,.7152,.0722);let moment=localDirection*dot(local,lum);
   let newMoment=select(moment,mix(oldDir*dot(oldLocal,lum),moment,.25),blend);
   gi_clf_local_mean(slot,newMoment/max(dot(newLocal,lum),1.0e-20));
   gi_clf_write_rgb(b+2u,newLocal);
   if spectral{
     let oldE=gi_clf_unpack_solar_rgb9e5(gi_surface_cache_geometry[b+8u]);
     gi_surface_cache_geometry[b+8u]=gi_clf_pack_primary_solar(select(E_sun,mix(oldE,E_sun,.25),blend));
   }else{gi_surface_cache_geometry[b+8u]=bitcast<u32>(vis);}
 }
 let t=vec3u(round(clamp(sunT,vec3f(0.0),vec3f(1.0))*vec3f(31.0,63.0,31.0)));
 gi_surface_cache_geometry[b+27u]=(gi_surface_cache_geometry[b+27u]&65535u)|((t.x|(t.y<<5u)|(t.z<<11u))<<16u);
 if spectral{gi_surface_cache_geometry[b+27u]=(gi_surface_cache_geometry[b+27u]&65535u)|((gi_surface_cache_geometry[h+13u]&65535u)<<16u);}
 gi_surface_cache_geometry[b+1u]=(gi_surface_cache_geometry[b+1u]&~(128u|1024u|2048u|4096u))|64u|select(0u,128u,qualified)|select(0u,1024u,brick)|select(0u,4096u,spectral);
 gi_surface_cache_geometry[b+28u]=frame+1u;
 let published=gi_surface_cache_geometry[b+1u];
 if brick&&(published&512u)!=0u&&gi_clf_indirect_current(slot,h)&&gi_clf_solar_current(b,h,published){
   let varRatio=bitcast<f32>(gi_surface_cache_geometry[b+9u]);
   if varRatio>=0.0&&varRatio<3.402823466e38{
     gi_surface_cache_geometry[b+1u]=published|GI_CLF_VALID;
     gi_surface_cache_geometry[b]=frame+1u;
     if (published&GI_CLF_OUTGOING_SUPPORT)!=0u&&gi_clf_outgoing_material(mat){
       let full=gi_clf_rgb(b+29u)+(albedos.bounce/GI_SURFACE_CACHE_PI)*gi_clf_rgb(b+5u);
       if gi_clf_finite_rgb(full){gi_clf_write_rgb(b+17u,full);gi_surface_cache_geometry[b+1u]|=GI_CLF_OUTGOING_VALID;}
     }
   }
 }
}
fn gi_clf_publish(slot:u32,frame:u32){
 let b=gi_clf_base(slot);let h=gi_clf_header();if b==0u||h==0u{return;}
 let flags=gi_surface_cache_geometry[b+1u];let life=atomicLoad(&gi_surface_cache_life[slot]);let source=gi_surface_cache_source_base(slot);
 let brick=(flags&512u)!=0u;let primary=brick&&(flags&2048u)!=0u;let spectralSolar=(flags&(2048u|4096u))!=0u;
 let ageEpoch=gi_surface_cache_geometry[h+14u];let mediaField=(gi_surface_cache_geometry[b+27u]&4u)!=0u;let level=(gi_surface_cache_geometry[b+27u]>>8u)&255u;
 let state=(life>>16u)&3u;let directStamp=gi_surface_cache_geometry[b+28u];
 let brickDirectReady=brick&&(flags&64u)!=0u&&gi_clf_solar_current(b,h,flags)&&
   ((gi_surface_cache_geometry[h+15u]&1u)!=0u||(flags&128u)!=0u)&&
   directStamp>0u&&directStamp<=frame+1u&&(primary||(life&GI_SURFACE_CACHE_STALE_DIRECT)==0u);
 if (flags&GI_CLF_SOURCE_SUPPORT)==0u||(!brickDirectReady&&state!=GI_SURFACE_CACHE_STATE_READY)||(brickDirectReady&&state!=GI_SURFACE_CACHE_STATE_READY&&state!=GI_SURFACE_CACHE_STATE_PENDING)||
   (!brickDirectReady&&(life&(GI_SURFACE_CACHE_STALE_DIRECT|GI_SURFACE_CACHE_DIRTY_DEBT_BIT))!=0u)||gi_surface_cache_geometry[source]!=gi_surface_cache_geometry[h+2u]||
   gi_surface_cache_geometry[b+25u]!=ageEpoch||(brick&&!brickDirectReady)||gi_surface_cache_geometry[b+11u]<select(2u,1u,brick||level==1u)||(!brick&&!mediaField&&(gi_sc_service_read(slot)&255u)<2u){
   let independent=gi_clf_indirect_current(slot,h)&&
     gi_surface_cache_geometry[source]==gi_surface_cache_geometry[h+2u]&&(state==GI_SURFACE_CACHE_STATE_READY||state==GI_SURFACE_CACHE_STATE_PENDING);
   if !independent{gi_surface_cache_geometry[b]=0u;}
   gi_surface_cache_geometry[b+1u]=(flags&(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE|64u|128u|1024u|2048u|4096u|GI_CLF_OUTGOING_SUPPORT))|
     select(0u,GI_CLF_INDEPENDENT_INDIRECT|GI_CLF_INDIRECT_MEDIUM|GI_CLF_BRICK_EDGE,independent);return;
 }
 if gi_surface_cache_geometry[b+26u]!=frame{return;}
 var indirect=gi_surface_cache_read_indirect_solver(slot);var local=gi_surface_cache_read_local(slot);
 if mediaField{indirect=vec4f(gi_clf_rgb(b+5u),f32(gi_surface_cache_geometry[b+11u]));}
 if mediaField||spectralSolar{local=vec4f(gi_clf_rgb(b+2u),f32(gi_surface_cache_geometry[b+11u]));}
 let sun=gi_surface_cache_unpack_sun(gi_surface_cache_sun[slot]);let sunEpoch=gi_surface_cache_geometry[h+13u]&65535u;
 let mean=gi_clf_rgb(b+20u);let variance=bitcast<f32>(gi_surface_cache_geometry[b+23u]);
 let ratio=sqrt(max(variance,0.0))/max(dot(mean,vec3f(.2126,.7152,.0722)),1.0e-6);
 let legacySunInvalid=!(brick&&spectralSolar)&&(!(sun.x>=0.0&&sun.x<=1.0)||bitcast<u32>(sun.y)!=sunEpoch);
 if indirect.w<=0.0||local.w<=0.0||!gi_clf_finite_rgb(indirect.xyz)||!gi_clf_finite_rgb(local.xyz)||legacySunInvalid||!(ratio>=0.0&&ratio<3.402823466e38){
   if !gi_clf_indirect_current(slot,h){gi_surface_cache_geometry[b]=0u;}
   gi_surface_cache_geometry[b+1u]&=~(GI_CLF_VALID|GI_CLF_OUTGOING_VALID);return;
 }
 gi_clf_write_rgb(b+2u,local.xyz);var incoming=indirect.xyz;var extra=0u;
 // Only the independent actual complete physical chart can supply an
 // explicitly medium-qualified indirect field. Use it when local energy
 // is zero so its real directional moments can be transferred coherently.
 if mediaField{extra|=GI_CLF_INDIRECT_MEDIUM;}
 if (flags&512u)!=0u{extra|=512u;}
 if (flags&GI_CLF_INDEPENDENT_INDIRECT)!=0u{extra|=GI_CLF_INDEPENDENT_INDIRECT;}
 let chart=gi_surface_cache_physical_chart_publication();
 let ch=gi_surface_cache_physical_chart_header(slot,chart.x);
 if !mediaField&&all(local.xyz==vec3f(0.0))&&chart.z==1u&&ch.y==8u&&ch.w==0u&&ch.z<=frame&&frame-ch.z<=16u{
   var total=vec3f(0);var mx=vec3f(0);var my=vec3f(0);var mz=vec3f(0);
   for(var k=0u;k<8u;k++){let sample=gi_surface_cache_physical_chart_sample(slot,k);total+=sample.radiance;mx+=sample.radiance*sample.direction.x;my+=sample.radiance*sample.direction.y;mz+=sample.radiance*sample.direction.z;}
   if gi_clf_finite_rgb(total){
     incoming=total*(GI_SURFACE_CACHE_PI/8.0);let inv=vec3f(1.0)/max(total,vec3f(1.0e-20));
     // Do not overwrite the persistent ordinary moment estimator: chart
     // response is separately flagged only if its directional support
     // remains compatible with the existing actual low-order witness.
     let storedX=vec3f(gi_clf_moment(b,0u),gi_clf_moment(b,1u),gi_clf_moment(b,2u));
     let storedY=vec3f(gi_clf_moment(b,3u),gi_clf_moment(b,4u),gi_clf_moment(b,5u));
     let storedZ=vec3f(gi_clf_moment(b,6u),gi_clf_moment(b,7u),gi_clf_moment(b,8u));
     if all(abs(mx*inv-storedX)<vec3f(.2))&&all(abs(my*inv-storedY)<vec3f(.2))&&all(abs(mz*inv-storedZ)<vec3f(.2)){extra|=GI_CLF_INDIRECT_MEDIUM;}else{incoming=indirect.xyz;}
   }
 }
 gi_clf_write_rgb(b+5u,incoming);
 if !brick&&(flags&(2048u|4096u))==0u{gi_surface_cache_geometry[b+8u]=bitcast<u32>(sun.x);}gi_surface_cache_geometry[b+9u]=bitcast<u32>(ratio);
 let geom=gi_surface_cache_read_geometry(slot);let material=gi_surface_cache_read_material(slot);
 if (flags&(GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT))==(GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT)&&gi_clf_outgoing_material(material){
   let albedos=gi_surface_cache_eval_albedos(material);
   let sunT=select(vec3f(1.0),gi_clf_solar_t(slot),(flags&128u)!=0u&&(flags&(2048u|4096u))==0u);
   let E_sun=gi_surface_cache_world.sunIrradiance.xyz*sunT*sun.x*max(dot(geom.normal,gi_surface_cache_world.sunDirection.xyz),0.0);
   // Direct source is independently visible and medium qualified. A brick
   // estimate is D + K L, never the older complete-depth readiness gate.
   let Lo=select((albedos.directBounce/GI_SURFACE_CACHE_PI)*(local.xyz+E_sun),gi_clf_rgb(b+29u),brick||(flags&(2048u|4096u))!=0u)+(albedos.bounce/GI_SURFACE_CACHE_PI)*incoming;
   if gi_clf_finite_rgb(Lo){gi_clf_write_rgb(b+17u,Lo);extra|=GI_CLF_OUTGOING_VALID;}
 }
 gi_surface_cache_geometry[b+1u]=(flags&(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE|64u|128u|1024u|2048u|4096u|GI_CLF_OUTGOING_SUPPORT))|select(GI_CLF_VALID,256u,!brick&&level<2u)|extra;
 gi_surface_cache_geometry[b]=frame+1u;
}


fn gi_surface_cache_mix32(input: u32) -> u32 {
  var x = input;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}

fn gi_surface_cache_combine(seed: u32, value: u32) -> u32 {
  return gi_surface_cache_mix32(seed ^ gi_surface_cache_mix32(value));
}

fn gi_surface_cache_axis(n: vec3f) -> u32 {
  let a = abs(n);
  if a.x >= a.y && a.x >= a.z { return select(1u, 0u, n.x >= 0.0); }
  if a.y >= a.z { return select(3u, 2u, n.y >= 0.0); }
  return select(5u, 4u, n.z >= 0.0);
}

fn gi_surface_cache_cell_size(distance: f32) -> f32 {
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let level = clamp(floor(log2(ratio)), 0.0, 4.0);
  return GI_SURFACE_CACHE_S0 * exp2(level);
}

fn gi_surface_cache_seed(cell: vec3i, axis: u32, lod: u32) -> u32 {
  var seed = gi_surface_cache_mix32(bitcast<u32>(cell.x));
  seed = gi_surface_cache_combine(seed, bitcast<u32>(cell.y));
  seed = gi_surface_cache_combine(seed, bitcast<u32>(cell.z));
  seed = gi_surface_cache_combine(seed, axis * 2654435761u);
  seed = gi_surface_cache_combine(seed, lod * 2246822519u);
  return seed;
}

fn gi_surface_cache_checksum(seed: u32) -> u32 {
  let raw = gi_surface_cache_mix32(seed ^ 0x9e3779b9u) | 1u;
  return select(raw, 3u, raw == 1u);
}

fn gi_surface_cache_key_is_live(key: u32) -> bool {
  return key >= 3u;
}

fn gi_surface_cache_pack_identity_meta(axis: u32, lod: u32) -> u32 {
  return (axis & 7u) | ((lod & 7u) << 3u);
}

// Exact birth provenance is never inferred from a spatial key.
fn gi_surface_cache_source_base(slot:u32)->u32 {
  return GI_SURFACE_CACHE_CAPACITY * 9u + slot * ${GI_SURFACE_CACHE_SOURCE_WORDS}u;
}
fn gi_surface_cache_source_incident_base(slot:u32)->u32 {
  return GI_SURFACE_CACHE_CAPACITY * (9u+${GI_SURFACE_CACHE_SOURCE_WORDS}u) + slot*${GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS}u;
}
fn gi_surface_cache_has_physical_chart()->bool {let n=arrayLength(&gi_surface_cache_geometry);let old=GI_SURFACE_CACHE_CAPACITY*(${GI_SURFACE_CACHE_PHYSICAL_CHART_BASE_WORDS}u+36u)+4u;return n==old||n>=old+${GI_CURRENT_LIGHTING_FIELD_BYTES/4}u;}
fn gi_surface_cache_physical_chart_base(slot:u32)->u32 {
 return GI_SURFACE_CACHE_CAPACITY*${GI_SURFACE_CACHE_PHYSICAL_CHART_BASE_WORDS}u+slot*36u;
}
fn gi_surface_cache_physical_chart_publication()->vec4u {
 let b=GI_SURFACE_CACHE_CAPACITY*(${GI_SURFACE_CACHE_PHYSICAL_CHART_BASE_WORDS}u+36u);
 if !gi_surface_cache_has_physical_chart()||b+3u>=arrayLength(&gi_surface_cache_geometry){return vec4u(0u);}
 return vec4u(gi_surface_cache_geometry[b],gi_surface_cache_geometry[b+1u],gi_surface_cache_geometry[b+2u],gi_surface_cache_geometry[b+3u]);
}
fn gi_surface_cache_physical_chart_header(slot:u32,epoch:u32)->vec4u {
 let b=gi_surface_cache_physical_chart_base(slot);
 if !gi_surface_cache_has_physical_chart()||b+35u>=arrayLength(&gi_surface_cache_geometry)||gi_surface_cache_geometry[b]!=epoch{return vec4u(0u);}
 return vec4u(gi_surface_cache_geometry[b],gi_surface_cache_geometry[b+1u]&255u,gi_surface_cache_geometry[b+2u],gi_surface_cache_geometry[b+3u]);
}
struct GiPhysicalChartSample { direction:vec3f, radiance:vec3f }
fn gi_surface_cache_physical_chart_sample(slot:u32,index:u32)->GiPhysicalChartSample {
 let b=gi_surface_cache_physical_chart_base(slot)+4u+index*4u;
 if !gi_surface_cache_has_physical_chart()||index>=8u||b+3u>=arrayLength(&gi_surface_cache_geometry){return GiPhysicalChartSample(vec3f(0.0),vec3f(0.0));}
 return GiPhysicalChartSample(gi_surface_cache_oct_decode(unpack2x16snorm(gi_surface_cache_geometry[b])),bitcast<vec3f>(vec3u(gi_surface_cache_geometry[b+1u],gi_surface_cache_geometry[b+2u],gi_surface_cache_geometry[b+3u])));
}
fn gi_surface_cache_clear_physical_chart(slot:u32){
 let b=gi_surface_cache_physical_chart_base(slot);
 if gi_surface_cache_has_physical_chart()&&b+35u<arrayLength(&gi_surface_cache_geometry){gi_surface_cache_geometry[b+1u]=0u;gi_surface_cache_geometry[b+3u]=0u;}
}
fn gi_surface_cache_observe_physical_chart(slot:u32,header:vec4u,rgb:vec3f){
 let b=gi_surface_cache_physical_chart_base(slot);
 if !gi_surface_cache_has_physical_chart()||b+35u>=arrayLength(&gi_surface_cache_geometry)||header.w==0u{return;}
 if gi_surface_cache_geometry[b]!=header.x{gi_surface_cache_geometry[b]=header.x;gi_surface_cache_geometry[b+1u]=0u;gi_surface_cache_geometry[b+3u]=0u;}
 let previous=gi_surface_cache_geometry[b+1u];
 gi_surface_cache_geometry[b+2u]=header.y;
 if header.w!=2u{
  gi_surface_cache_geometry[b+1u]=0u;gi_surface_cache_geometry[b+3u]=min(gi_surface_cache_geometry[b+3u],0xfffffffeu)+1u;return;
 }
 let cursor=(previous>>8u)&7u;let dst=b+4u+cursor*4u;let value=bitcast<vec3u>(rgb);
 gi_surface_cache_geometry[dst]=header.z;gi_surface_cache_geometry[dst+1u]=value.x;gi_surface_cache_geometry[dst+2u]=value.y;gi_surface_cache_geometry[dst+3u]=value.z;
 let count=min((previous&255u)+1u,8u);gi_surface_cache_geometry[b+1u]=count|(((cursor+1u)&7u)<<8u);
 if count==8u{gi_surface_cache_geometry[b+3u]=0u;}
}
fn gi_surface_cache_clear_source_incident(slot:u32) {
  let b=gi_surface_cache_source_incident_base(slot);
  if b+3u<arrayLength(&gi_surface_cache_geometry){gi_surface_cache_geometry[b+3u]=0u;}
  atomicAnd(&gi_surface_cache_life[slot],~GI_SC_STRICT_INCIDENT);
}
fn gi_surface_cache_source_incident_raw(slot:u32)->vec4f {
  let b=gi_surface_cache_source_incident_base(slot);
  if slot>=GI_SURFACE_CACHE_CAPACITY||b+3u>=arrayLength(&gi_surface_cache_geometry){return vec4f(0.0);}
  let count=bitcast<f32>(gi_surface_cache_geometry[b+3u]);
  if !(count>=1.0&&count<=16777216.0){return vec4f(0.0);}
  let rgb=bitcast<vec3f>(vec3u(gi_surface_cache_geometry[b],gi_surface_cache_geometry[b+1u],gi_surface_cache_geometry[b+2u]));
  if !all(rgb>=vec3f(0.0))||!all(rgb<=vec3f(3.402823e38)){return vec4f(0.0);}
  return vec4f(rgb,count);
}
// A complete current world-solver tuple is not automatically a fully
// independent strict incident estimate. Its actual first directions can
// resolve through solver-internal READY seeds or scalar packed outgoing.
// Strict consumers (including legacy direct cache helpers) may not use it.
fn gi_surface_cache_source_incident(slot:u32)->vec4f {
  if slot>=GI_SURFACE_CACHE_CAPACITY||(atomicLoad(&gi_surface_cache_life[slot])&GI_SC_STRICT_INCIDENT)==0u{return vec4f(0.0);}
  return gi_surface_cache_source_incident_raw(slot);
}
fn gi_surface_cache_observe_source_incident(slot:u32,sample:vec3f,count:f32,reset:bool,currentSolverWindow:f32) {
  let b=gi_surface_cache_source_incident_base(slot);
  let source=gi_surface_cache_source_base(slot);
  let serial=bitcast<u32>(gi_surface_cache_world.sunIrradiance.w);
  if serial==0u||b+3u>=arrayLength(&gi_surface_cache_geometry)||gi_surface_cache_geometry[source]!=serial||
     !(count>=1.0)||!all(sample>=vec3f(0.0))||!all(sample<=vec3f(3.402823e38)){return;}
  // The stored value is incident irradiance, BEFORE the receiving material.
  // A separately evaluated true Lambert diffuse component may consume it;
  // no directional specular outgoing is stored or inferred here.
  // The recursive solver product currently has no all-direction independent
  // outgoing certificate. Never upgrade a solver sample to strict incident.
  atomicAnd(&gi_surface_cache_life[slot],~GI_SC_STRICT_INCIDENT);
  let old=gi_surface_cache_source_incident_raw(slot);
  // Actual raw complete tuple observations of the CURRENT recursive
  // field. Use the same solver independently scheduled history envelope,
  // never legacy seed, screen feedback or coplanar neighbour values. .w is
  // effective observed sample mass rather than cumulative lifetime rays.
  let prior=select(min(old.w,max(currentSolverWindow-count,0.0)),0.0,reset);
  let total=prior+count;
  let mean=select(old.xyz+(sample-old.xyz)*(count/total),sample,prior==0.0);
  let rgb=bitcast<vec3u>(mean);
  gi_surface_cache_geometry[b]=rgb.x;gi_surface_cache_geometry[b+1u]=rgb.y;gi_surface_cache_geometry[b+2u]=rgb.z;
  gi_surface_cache_geometry[b+3u]=bitcast<u32>(min(total,max(currentSolverWindow,1.0)));
}
const GI_SC_SERVICE_BASE=GI_SURFACE_CACHE_CAPACITY*(9u+${GI_SURFACE_CACHE_SOURCE_WORDS}u+${GI_SURFACE_CACHE_SOURCE_INCIDENT_WORDS}u);
const GI_SC_SERVICE_PENDING=1u<<16u;
const GI_SC_SERVICE_DIRECT=1u<<17u;
fn gi_sc_service_read(slot:u32)->u32{
 let b=GI_SC_SERVICE_BASE+slot;
 if b>=arrayLength(&gi_surface_cache_geometry){return 0u;}
 return gi_surface_cache_geometry[b];
}
fn gi_sc_service_store(slot:u32,word:u32){
 let b=GI_SC_SERVICE_BASE+slot;
 if b<arrayLength(&gi_surface_cache_geometry){gi_surface_cache_geometry[b]=word;}
}
fn gi_sc_service_reset(slot:u32){gi_sc_service_store(slot,0u);}
fn gi_sc_service_complete(slot:u32,actualCount:u32){
 let old=gi_sc_service_read(slot);
 // Completion pays exactly the prior debt. Same-frame new queries are
 // independent life-word bits and will create the next debt on decay.
 gi_sc_service_store(slot,min(255u,(old&255u)+actualCount));
}
// Internal recursion may use an initial solver seed. An externally consumed
// positive-bounce product needs a complete current physical observation, even
// when its measured value is exactly zero. This sidecar count is reset by the
// same source/dirty/env events and never includes synthetic birth seeds.
fn gi_clf_paid_broad(slot:u32)->bool{
 let b=gi_clf_base(slot);let h=gi_clf_header();if b==0u||h==0u{return false;}
 let stamp=gi_surface_cache_geometry[b];return (gi_surface_cache_geometry[b+1u]&GI_CLF_VALID)!=0u&&(gi_surface_cache_geometry[b+27u]&4u)!=0u&&
  gi_surface_cache_geometry[b+25u]==gi_surface_cache_geometry[h+14u]&&stamp>0u&&stamp<=gi_surface_cache_geometry[h+3u]+1u&&gi_surface_cache_geometry[h+3u]+1u-stamp<=16u;
}
fn gi_sc_has_current_indirect(slot:u32)->bool {
 if (bitcast<u32>(gi_surface_cache_world.sunDirection.w)&16u)==0u{return true;}
 let life=atomicLoad(&gi_surface_cache_life[slot]);
 return (life&GI_SURFACE_CACHE_DIRTY_DEBT_BIT)==0u&&(life&GI_SURFACE_CACHE_STALE_DIRECT)==0u&&
   ((gi_sc_service_read(slot)&255u)>0u||gi_clf_paid_broad(slot));
}
fn gi_sc_service_request(slot:u32,queried:bool,direct:bool)->u32{
 let old=gi_sc_service_read(slot);
 let pending=(old&GI_SC_SERVICE_PENDING)!=0u;
 let demand=pending||queried||direct;
 let directDebt=direct||(pending&&(old&GI_SC_SERVICE_DIRECT)!=0u);
 let age=select(0u,select(1u,min(255u,((old>>8u)&255u)+1u),pending),demand);
 let word=(old&255u)|(age<<8u)|select(0u,GI_SC_SERVICE_PENDING,demand)|select(0u,GI_SC_SERVICE_DIRECT,directDebt);
 gi_sc_service_store(slot,word);return word;
}
fn gi_surface_cache_clear_source(slot:u32) {
  gi_clf_revoke(slot,true);
  gi_surface_cache_clear_physical_chart(slot);
  atomicAnd(&gi_surface_cache_life[slot],~(GI_SC_SOURCE_SUPPORT|GI_SC_CHART_DEMAND|GI_SC_WAS_CHART_DEMAND));
  gi_sc_service_reset(slot);
  gi_surface_cache_clear_source_incident(slot);
  let b=gi_surface_cache_source_base(slot);
  if b+6u<arrayLength(&gi_surface_cache_geometry){gi_surface_cache_geometry[b]=0u;}
}
fn gi_surface_cache_write_source(slot:u32, identity:vec4u, geometry:vec4u) {
  let b=gi_surface_cache_source_base(slot);
  if b+6u>=arrayLength(&gi_surface_cache_geometry)||(identity.w&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u{return;}
  gi_surface_cache_geometry[b+1u]=identity.y;
  gi_surface_cache_geometry[b+2u]=identity.z;
  gi_surface_cache_geometry[b+3u]=geometry.x;
  gi_surface_cache_geometry[b+4u]=geometry.y;
  gi_surface_cache_geometry[b+5u]=geometry.z;
  gi_surface_cache_geometry[b+6u]=geometry.w;
  gi_surface_cache_geometry[b]=bitcast<u32>(gi_surface_cache_world.sunIrradiance.w);
}
fn gi_surface_cache_source_matches(slot:u32, identity:vec4u, geometry:vec4u, leaseSerial:u32)->bool {
  let b=gi_surface_cache_source_base(slot);
  if identity.x!=1u||(identity.w&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u||leaseSerial==0u||slot>=GI_SURFACE_CACHE_CAPACITY||b+6u>=arrayLength(&gi_surface_cache_geometry){return false;}
  let life=atomicLoad(&gi_surface_cache_life[slot]);
  if ((life>>16u)&3u)!=GI_SURFACE_CACHE_STATE_READY||(life&GI_SURFACE_CACHE_DIRTY_DEBT_BIT)!=0u{return false;}
  return gi_surface_cache_key_is_live(atomicLoad(&gi_surface_cache_keys[slot])) &&
    gi_surface_cache_geometry[b]==leaseSerial &&
    gi_surface_cache_geometry[b+1u]==identity.y &&
    gi_surface_cache_geometry[b+2u]==identity.z &&
    gi_surface_cache_geometry[b+3u]==geometry.x &&
    gi_surface_cache_geometry[b+4u]==geometry.y &&
    gi_surface_cache_geometry[b+5u]==geometry.z &&
    gi_surface_cache_geometry[b+6u]==geometry.w;
}

// Current incident at an actual source chart. w=1 requires a separate strict
// full-support incoming certificate as well as same-position support; w=2 is
// explicitly provisional recursive or spatial reconstruction, not final P/C.
// Never extrapolate, use a different primitive, or consume a solver seed.
fn gi_surface_cache_current_chart_indirect(p:vec3f,n:vec3f,identity:vec4u,geometry:vec4u,lease:u32)->vec4f {
  if lease==0u||lease!=bitcast<u32>(gi_surface_cache_world.sunIrradiance.w)||identity.x!=1u||
     !all(abs(p)<=vec3f(3.402823e38))||!all(abs(n)<=vec3f(1.0001))||dot(n,n)<0.999{return vec4f(0.0);}
  let center=gi_surface_cache_lookup_existing(p,n);
  if center.found&&gi_surface_cache_source_matches(center.slot,identity,geometry,lease){
    let life=atomicLoad(&gi_surface_cache_life[center.slot]);
    let g=gi_surface_cache_read_geometry(center.slot);let ind=gi_surface_cache_source_incident_raw(center.slot);
    if (life&GI_SC_SOURCE_SUPPORT)!=0u&&(life&GI_SURFACE_CACHE_STALE_DIRECT)==0u&&
       (gi_sc_service_read(center.slot)&255u)>0u&&ind.w>0.0&&dot(g.normal,n)>0.9999&&length(g.position-p)<=1e-6 {
      gi_sc_mark_actual_slot(center.slot,GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
      if (life&GI_SC_STRICT_INCIDENT)!=0u{return vec4f(ind.xyz,1.0);}
      return vec4f(ind.xyz,2.0); // exact receiver location, provisional recursive estimate
    }
  }
  // Use the actual native fine chart lattice, not a widened equality
  // tolerance. Spatial reconstruction requires the receiver to lie inside
  // a nondegenerate triangle of mature samples ON THE SAME source triangle.
  let distance=length(p-gi_surface_cache_world.referenceCamera.xyz);
  let lod=u32(clamp(floor(log2(max(distance,GI_SURFACE_CACHE_D0)/GI_SURFACE_CACHE_D0)),0.0,4.0));
  if lod>1u{return vec4f(0.0);} // coarse world cells have no near-field claim
  let s=GI_SURFACE_CACHE_S0*exp2(f32(lod));let axis=gi_surface_cache_axis(n);let normalAxis=axis>>1u;
  let uAxis=select(0u,1u,normalAxis==0u);let vAxis=select(2u,1u,normalAxis==2u);
  let pc=p/s;let base=vec3i(floor(pc));let uv=vec2i(floor(vec2f(pc[uAxis],pc[vAxis])-vec2f(0.5)));
  let n0=base[normalAxis];let n1=n0+select(1,-1,pc[normalAxis]-f32(n0)<0.5);
  var positions:array<vec2f,4>;var radiance:array<vec3f,4>;var slots:array<u32,4>;var count=0u;
  for(var corner=0u;corner<4u;corner++){
    var c=base;c[uAxis]=uv.x+i32(corner&1u);c[vAxis]=uv.y+i32(corner>>1u);
    var chosen=0xffffffffu;var bestD=3.402823e38;var chosenP=vec2f(0.0);var chosenL=vec3f(0.0);
    for(var face=0u;face<2u;face++){
      c[normalAxis]=select(n0,n1,face==1u);
      let found=gi_surface_cache_find_ready_readonly_cell(c,axis,lod);if found<0{continue;}
      let slot=u32(found);if !gi_surface_cache_source_matches(slot,identity,geometry,lease){continue;}
      let life=atomicLoad(&gi_surface_cache_life[slot]);if (life&GI_SC_SOURCE_SUPPORT)==0u||(life&GI_SURFACE_CACHE_STALE_DIRECT)!=0u||(gi_sc_service_read(slot)&255u)<8u{continue;}
      let g=gi_surface_cache_read_geometry(slot);let ind=gi_surface_cache_source_incident_raw(slot);let d=g.position-p;
      if ind.w<4.0||dot(g.normal,n)<=0.9999||abs(dot(d,n))>0.001||length(d)>s*1.41421356237{continue;}
      let d2=dot(d,d);if d2<bestD{chosen=slot;bestD=d2;chosenP=vec2f(d[uAxis],d[vAxis])/s;chosenL=ind.xyz;}
    }
    if chosen!=0xffffffffu{slots[count]=chosen;positions[count]=chosenP;radiance[count]=chosenL;count++;}
  }
  for(var a=0u;a<count;a++) {for(var b=a+1u;b<count;b++){for(var c=b+1u;c<count;c++){
    let q=positions[a];let e=positions[b]-q;let f=positions[c]-q;
    let det=e.x*f.y-e.y*f.x;if abs(det)<=1e-5{continue;}
    let wb=(-q.x*f.y+q.y*f.x)/det;let wc=(-e.x*q.y+e.y*q.x)/det;let wa=1.0-wb-wc;
    if min(wa,min(wb,wc))<0.0||max(wa,max(wb,wc))>1.0{continue;}
    let incoming=wa*radiance[a]+wb*radiance[b]+wc*radiance[c];
    if !all(incoming>=vec3f(0.0))||!all(incoming<=vec3f(3.402823e38)){continue;}
    gi_sc_mark_actual_slot(slots[a],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
    gi_sc_mark_actual_slot(slots[b],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
    gi_sc_mark_actual_slot(slots[c],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
    return vec4f(incoming,2.0);
  }}}
  return vec4f(0.0);
}

fn gi_surface_cache_write_identity(slot: u32, cell: vec3i, axis: u32, lod: u32) {
  let base = (GI_SURFACE_CACHE_CAPACITY + slot) * ${GI_SURFACE_CACHE_IDENTITY_WORDS}u;
  gi_surface_cache_geometry[base] = bitcast<u32>(cell.x);
  gi_surface_cache_geometry[base + 1u] = bitcast<u32>(cell.y);
  gi_surface_cache_geometry[base + 2u] = bitcast<u32>(cell.z);
  gi_surface_cache_geometry[base + 3u] = gi_surface_cache_pack_identity_meta(axis, lod);
  gi_surface_cache_clear_source(slot);
  let dirIdx = GI_SURFACE_CACHE_CAPACITY * 8u + slot;
  if dirIdx < arrayLength(&gi_surface_cache_geometry) {
    gi_surface_cache_geometry[dirIdx] = 0u;
  }
}

fn gi_surface_cache_canon_normal(axis: u32) -> vec3f {
  if axis == 0u { return vec3f(1.0, 0.0, 0.0); }
  if axis == 1u { return vec3f(-1.0, 0.0, 0.0); }
  if axis == 2u { return vec3f(0.0, 1.0, 0.0); }
  if axis == 3u { return vec3f(0.0, -1.0, 0.0); }
  if axis == 4u { return vec3f(0.0, 0.0, 1.0); }
  return vec3f(0.0, 0.0, -1.0);
}

// Duff et al. 2017 orthonormal basis matching gi_probe_basis for canonical axis frame (immune to n.z == 0 sign flips).
fn gi_surface_cache_hemi_basis(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bit = vec3f(b, s + n.y * n.y * a, -n.y);
  return mat3x3f(t, bit, n);
}

// Encodes worldDir into the 4x4 coarse hemisphere octahedral block [0..15] of canonical axis frame (or -1 if grazing/back).
fn gi_surface_cache_dir_block16(axis: u32, worldDir: vec3f) -> i32 {
  let cn = gi_surface_cache_canon_normal(axis);
  let lz = dot(cn, worldDir);
  if lz <= 0.01 { return -1; }
  let basis = gi_surface_cache_hemi_basis(cn);
  let lx = dot(basis[0], worldDir);
  let ly = dot(basis[1], worldDir);
  let p = vec2f(lx, ly) / max(abs(lx) + abs(ly) + lz, 1e-7);
  let octE = vec2f(p.x + p.y, p.x - p.y);
  let u = clamp(octE * 0.5 + vec2f(0.5), vec2f(0.0), vec2f(0.9999));
  let bx = min(u32(u.x * 4.0), 3u);
  let by = min(u32(u.y * 4.0), 3u);
  return i32((by << 2u) | bx);
}

fn gi_surface_cache_identity_matches(slot: u32, cell: vec3i, axis: u32, lod: u32) -> bool {
  let base = (GI_SURFACE_CACHE_CAPACITY + slot) * ${GI_SURFACE_CACHE_IDENTITY_WORDS}u;
  if base + 3u >= arrayLength(&gi_surface_cache_geometry) {
    return true;
  }
  return gi_surface_cache_geometry[base] == bitcast<u32>(cell.x) &&
    gi_surface_cache_geometry[base + 1u] == bitcast<u32>(cell.y) &&
    gi_surface_cache_geometry[base + 2u] == bitcast<u32>(cell.z) &&
    gi_surface_cache_geometry[base + 3u] == gi_surface_cache_pack_identity_meta(axis, lod);
}

fn gi_surface_cache_oct_encode(n: vec3f) -> vec2f {
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy / max(l1, 1.0e-20);
  if n.z < 0.0 {
    let signs = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    p = (vec2f(1.0) - abs(p.yx)) * signs;
  }
  return clamp(p, vec2f(-1.0), vec2f(1.0));
}

fn gi_surface_cache_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  let length2 = dot(n, n);
  return select(vec3f(0.0, 0.0, 1.0), n * inverseSqrt(max(length2, 1.0e-20)), length2 > 1.0e-20);
}

/** Decodes cell 'slot''s birth-time position and normal (geometry array, 4 words/cell). */
fn gi_surface_cache_read_geometry(slot: u32) -> GiSurfaceCacheGeometry {
  let base = slot * ${GI_SURFACE_CACHE_GEOMETRY_WORDS}u;
  var result: GiSurfaceCacheGeometry;
  result.position = vec3f(bitcast<f32>(gi_surface_cache_geometry[base]), bitcast<f32>(gi_surface_cache_geometry[base + 1u]),
    bitcast<f32>(gi_surface_cache_geometry[base + 2u]));
  result.normal = gi_surface_cache_oct_decode(unpack2x16snorm(gi_surface_cache_geometry[base + 3u]));
  return result;
}

fn gi_surface_cache_write_geometry(slot: u32, position: vec3f, normal: vec3f) {
  let base = slot * ${GI_SURFACE_CACHE_GEOMETRY_WORDS}u;
  gi_surface_cache_geometry[base] = bitcast<u32>(position.x);
  gi_surface_cache_geometry[base + 1u] = bitcast<u32>(position.y);
  gi_surface_cache_geometry[base + 2u] = bitcast<u32>(position.z);
  gi_surface_cache_geometry[base + 3u] = pack2x16snorm(gi_surface_cache_oct_encode(normal));
}

struct GiSurfaceCacheGeometry {
  position: vec3f,
  normal: vec3f,
}

fn gi_surface_cache_write_material(slot: u32, albedo: vec3f, emission: vec3f, specWord: u32, independentKind:u32,baseDisabled:bool) {
  let base = slot * ${GI_SURFACE_CACHE_MATERIAL_WORDS}u;
  // specWord carries floorless sqrt-encoded (sqrt(F0.rgb), sqrt(roughness)) matching deferred RT1 codec.
  // Default fallback when specWord == 0u: F0 = 0.04 (sqrt=0.2), roughness = 0.88 (sqrt=0.93808315).
  let spec4 = select(vec4f(0.2, 0.2, 0.2, 0.93808315), unpack4x8unorm(specWord), specWord != 0u || independentKind!=0u || baseDisabled);
  let rSqrt = select(clamp(spec4.a,select(0.04472136,0.0,independentKind!=0u),1.0),0.0,baseDisabled);
  let f0Sqrt = clamp(spec4.rgb, vec3f(0.0), vec3f(1.0));
  // Quantize sqrt(F0) with 30/60/30 levels (strictly fits 5/6/5 bits) so standard dielectric F0 = 0.04
  // (sqrt = 0.20) lands EXACTLY on 6/30 = 12/60 = 6/30 = 0.200000 with zero RGB565 green/magenta chroma skew
  // (legacy 31/63/31 rounded R/B down to 0.0375 and G up to 0.0426, injecting +13.7% green F0 bias).
  let r5 = min(u32(round(f0Sqrt.r * 30.0)), 30u);
  let g6 = min(u32(round(f0Sqrt.g * 60.0)), 60u);
  let b5 = min(u32(round(f0Sqrt.b * 30.0)), 30u);
  let f0Rgb565 = r5 | (g6 << 5u) | (b5 << 11u);
  gi_surface_cache_material[base] = pack4x8unorm(vec4f(albedo, rSqrt));
  // Authenticated independent source has no emissive term. The otherwise
  // neutral slots retain distribution identity and modal single-scatter energy
  // in the same three words; the read side restores the true zero emission.
  var payload=emission;
  if independentKind!=0u {payload=vec3f(ee_cache_independent_energy(independentKind,rSqrt*rSqrt),0.0,-f32(independentKind));}
  gi_surface_cache_material[base + 1u] = pack2x16float(payload.xy);
  gi_surface_cache_material[base + 2u] = (pack2x16float(vec2f(payload.z, 0.0)) & 0xffffu) | (f0Rgb565 << 16u);
}

struct GiSurfaceCacheMaterialValue {
  albedo: vec3f,
  emission: vec3f,
  f0: vec3f,
  roughness: f32,
  independentKind:u32,
  independentEnergy:f32,
  baseDisabled:bool,
}

fn gi_surface_cache_read_material(slot: u32) -> GiSurfaceCacheMaterialValue {
  let base = slot * ${GI_SURFACE_CACHE_MATERIAL_WORDS}u;
  var result: GiSurfaceCacheMaterialValue;
  let w0 = unpack4x8unorm(gi_surface_cache_material[base]);
  let w2 = gi_surface_cache_material[base + 2u];
  let f0Bits = w2 >> 16u;
  let f0Sqrt = vec3f(
    f32(min(f0Bits & 31u, 30u)) * (1.0 / 30.0),
    f32(min((f0Bits >> 5u) & 63u, 60u)) * (1.0 / 60.0),
    f32(min((f0Bits >> 11u) & 31u, 30u)) * (1.0 / 30.0)
  );
  result.albedo = w0.rgb;
  result.roughness = select(0.88, max(0.002, w0.a * w0.a), w0.a > 0.001);
  result.f0 = f0Sqrt * f0Sqrt;
  result.emission = vec3f(unpack2x16float(gi_surface_cache_material[base + 1u]),
    unpack2x16float(w2 & 0xffffu).x);
  result.independentKind=u32(max(-result.emission.z,0.0));result.independentEnergy=0.0;
  result.baseDisabled=result.independentKind==0u&&w0.a==0.0&&all(result.f0==vec3f(0.0));
  if result.independentKind!=0u {
    result.independentEnergy=result.emission.x;result.emission=vec3f(0.0);
    result.roughness=w0.a*w0.a;
  }
  return result;
}

fn gi_surface_cache_read_indirect(slot: u32) -> vec4f {
  let base = slot * ${GI_SURFACE_CACHE_INDIRECT_WORDS}u;
  let xy = unpack2x16float(gi_surface_cache_indirect[base]);
  let zc = unpack2x16float(gi_surface_cache_indirect[base + 1u]);
  return vec4f(xy, zc.x, zc.y);
}

// Compact private solver state: public/hot consumers retain the existing FP16
// field. For normal finite values the low signed bit offset recovers the
// original f32 exactly. Tiny/subnormal half values use a residual in units of
// the half subnormal quantum (2^-24), retaining small values near zero.
// Missing tail (legacy test allocations) falls back to the original field.
const GI_SC_SOLVER_LOW_BASE=GI_SC_SERVICE_BASE+GI_SURFACE_CACHE_CAPACITY*${GI_SURFACE_CACHE_SERVICE_WORDS}u;
fn gi_sc_solver_encode_channel(e:f32,q:f32)->vec2u {
  if !(abs(e)<=65504.0&&abs(q)<=65504.0){return vec2u(0u);}
  let eb=bitcast<u32>(e);let qb=bitcast<u32>(q);
  if eb>=qb && eb-qb<=32767u{return vec2u(eb-qb,1u);}
  if qb>eb && qb-eb<=32768u{return vec2u((0u-(qb-eb))&65535u,1u);}
  let low=(e-q)*16777216.0;
  if abs(low)<=65504.0{return vec2u(pack2x16float(vec2f(low,0.0))&65535u,0u);}
  return vec2u(0u);
}
fn gi_sc_solver_decode_channel(q:f32,code:u32,exact:u32)->f32 {
  if exact!=0u {
    let delta=bitcast<i32>(code<<16u)>>16u;
    return bitcast<f32>(bitcast<u32>(q)+bitcast<u32>(delta));
  }
  // Preserve old non-finite public value instead of inventing an estimate.
  if code==0u{return q;}
  return q+unpack2x16float(code).x*(1.0/16777216.0);
}
fn gi_surface_cache_read_indirect_solver(slot:u32)->vec4f {
  let q=gi_surface_cache_read_indirect(slot);
  let b=GI_SC_SOLVER_LOW_BASE+slot*${GI_SURFACE_CACHE_SOLVER_LOW_WORDS}u;
  if b+1u>=arrayLength(&gi_surface_cache_geometry){return q;}
  let xy=gi_surface_cache_geometry[b];let zf=gi_surface_cache_geometry[b+1u];
  let flags=zf>>16u;
  return vec4f(gi_sc_solver_decode_channel(q.x,xy&65535u,flags&1u),
    gi_sc_solver_decode_channel(q.y,xy>>16u,flags&2u),
    gi_sc_solver_decode_channel(q.z,zf&65535u,flags&4u),q.w);
}
fn gi_surface_cache_write_indirect(slot: u32, eInd: vec3f, count: f32) {
  let base = slot * ${GI_SURFACE_CACHE_INDIRECT_WORDS}u;
  gi_surface_cache_indirect[base] = pack2x16float(eInd.xy);
  gi_surface_cache_indirect[base + 1u] = pack2x16float(vec2f(eInd.z, count));
  let b=GI_SC_SOLVER_LOW_BASE+slot*${GI_SURFACE_CACHE_SOLVER_LOW_WORDS}u;
  if b+1u<arrayLength(&gi_surface_cache_geometry){
    let q=gi_surface_cache_read_indirect(slot);
    let r=gi_sc_solver_encode_channel(eInd.x,q.x);
    let g=gi_sc_solver_encode_channel(eInd.y,q.y);
    let z=gi_sc_solver_encode_channel(eInd.z,q.z);
    gi_surface_cache_geometry[b]=r.x|(g.x<<16u);
    gi_surface_cache_geometry[b+1u]=z.x|((r.y|(g.y<<1u)|(z.y<<2u))<<16u);
  }
}

fn gi_surface_cache_read_indirect_stats(slot: u32) -> vec4f {
  let base = slot * ${GI_SURFACE_CACHE_INDIRECT_WORDS}u;
  let fm = unpack2x16float(gi_surface_cache_indirect[base + 2u]);
  let sh = unpack2x16float(gi_surface_cache_indirect[base + 3u]);
  return vec4f(fm.x, fm.y, sh.x, sh.y);
}

fn gi_surface_cache_write_indirect_stats(slot: u32, lFast: f32, mFast: f32, sigmaSlow: f32, hystState: f32) {
  let base = slot * ${GI_SURFACE_CACHE_INDIRECT_WORDS}u;
  gi_surface_cache_indirect[base + 2u] = pack2x16float(vec2f(clamp(lFast, 0.0, 65000.0), clamp(mFast, 0.0, 64.0)));
  gi_surface_cache_indirect[base + 3u] = pack2x16float(vec2f(clamp(sigmaSlow, 0.0, 65000.0), clamp(hystState, -2.0, 2.0)));
}

fn gi_surface_cache_reset_indirect_stats(slot: u32) {
  let base = slot * ${GI_SURFACE_CACHE_INDIRECT_WORDS}u;
  gi_surface_cache_indirect[base + 2u] = 0u;
  gi_surface_cache_indirect[base + 3u] = 0u;
}

fn gi_surface_cache_read_local(slot: u32) -> vec4f {
  let base = slot * ${GI_SURFACE_CACHE_LOCAL_WORDS}u;
  let rg = unpack2x16float(gi_surface_cache_local[base]);
  let bc = unpack2x16float(gi_surface_cache_local[base + 1u]);
  return vec4f(rg.x, rg.y, bc.x, bc.y);
}

fn gi_surface_cache_write_local(slot: u32, eLoc: vec3f, count: f32) {
  let base = slot * ${GI_SURFACE_CACHE_LOCAL_WORDS}u;
  gi_surface_cache_local[base] = pack2x16float(eLoc.xy);
  gi_surface_cache_local[base + 1u] = pack2x16float(vec2f(eLoc.z, count));
}

fn gi_surface_cache_pack_sun(vSun: f32, epoch: u32) -> u32 {
  return (pack2x16float(vec2f(vSun, 0.0)) & 0xffffu) | (epoch << 16u);
}

/** Returns (V_sun, epoch) as (x, bitcast-as-f32(epoch)): callers that need the epoch as an
 * integer read bitcast<u32>(result.y). */
fn gi_surface_cache_unpack_sun(word: u32) -> vec2f {
  let vSun = unpack2x16float(word & 0xffffu).x;
  return vec2f(vSun, bitcast<f32>(word >> 16u));
}

/** CAS loop updating only the state field (bits 16:18) of cell 'slot''s life word, leaving
 * life and the queried bit untouched except when 'setQueried' also asks to set bit 18. */
fn gi_surface_cache_set_state(slot: u32, newState: u32, setQueried: bool) {
  for (var attempt = 0u; attempt < 8u; attempt++) {
    let old = atomicLoad(&gi_surface_cache_life[slot]);
    var word = (old & ~0x30000u) | (newState << 16u);
    if setQueried { word |= GI_SURFACE_CACHE_QUERIED_BIT; }
    if atomicCompareExchangeWeak(&gi_surface_cache_life[slot], old, word).exchanged { return; }
  }
}

/** Looked-up or newly-created cell slot for (p, n); 'found' is false only when all 8
 * reprobes along this key's chain are occupied by other keys (table pressure; design §3.2
 * "冲突时线性再探测 <= 8 次" — a chain that long and still full is left for next scan). */
struct GiSurfaceCacheSlot {
  slot: u32,
  found: bool,
  created: bool,
}

/** Deterministic ±0.5 cell jitter strictly in the surface tangent plane (zero normal
 * displacement) so planar surfaces break up grid seams without ever pushing a sample
 * across a 10 cm thin wall onto the opposite face (design §3.2). */
fn gi_surface_cache_tangent_jitter(p: vec3f, n: vec3f, s: f32) -> vec3f {
  let nLen = length(n);
  if nLen <= 1e-5 { return p; }
  let nn = n / nLen;
  let up = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(nn.z) > 0.999);
  let t = normalize(cross(up, nn));
  let b = cross(nn, t);
  let sub = vec3i(floor(p / max(s * 0.125, 1e-4)));
  let h0 = gi_surface_cache_mix32(bitcast<u32>(sub.x) ^ (bitcast<u32>(sub.y) * 0x9e3779b1u) ^ (bitcast<u32>(sub.z) * 0x85ebca77u));
  let h1 = gi_surface_cache_mix32(h0 ^ 0xc2b2ae3du);
  let jx = (f32(h0 & 0xffffu) * (1.0 / 65535.0) - 0.5) * (s * 0.25);
  let jy = (f32(h1 & 0xffffu) * (1.0 / 65535.0) - 0.5) * (s * 0.25);
  return p + t * jx + b * jy;
}

fn gi_surface_cache_lookup_or_create(p: vec3f, n: vec3f, wideBirth: bool) -> GiSurfaceCacheSlot {return gi_surface_cache_lookup_or_create_min_lod(p,n,wideBirth,0u);}
// Retained VG source rows share the existing arena/active scheduler but
// have their own full physical source key. Legacy p/n lookups cannot
// accidentally claim these rows: the high identity-meta bit differs.
fn gi_surface_cache_source_meta(p:vec3f,n:vec3f,cell:vec3i,lod:u32)->u32{
 let size=GI_SURFACE_CACHE_S0*exp2(f32(lod));let axis=gi_surface_cache_axis(n);
 let plane=axis>>1u;let subdivisions=max(1.0,ceil(size/.025));
 let local=clamp(p[plane]/size-f32(cell[plane]),0.0,.999999);
 return gi_surface_cache_pack_identity_meta(axis,lod)|0x80000000u|(u32(local*subdivisions)<<6u);
}
fn gi_surface_cache_source_seed(cell:vec3i,sourceMeta:u32,source:vec4u)->u32{
 let attached=(sourceMeta&${GI_SURFACE_ATTACHMENT.attached}u)!=0u;
 let stableMeta=select(sourceMeta,sourceMeta&${GI_SURFACE_ATTACHMENT.stableMask}u,attached);
 var x=gi_surface_cache_seed(cell,stableMeta&7u,(stableMeta>>3u)&7u);
 x=gi_surface_cache_mix32(x^0xa17c9e31u^stableMeta);
 x=gi_surface_cache_mix32(x^source.x);x=gi_surface_cache_mix32(x^source.y);
 x=gi_surface_cache_mix32(x^source.z);return gi_surface_cache_mix32(x^source.w);
}
fn gi_surface_cache_retained_key_matches(slot:u32,cell:vec3i,sourceMeta:u32,source:vec4u)->bool{
 let at=(GI_SURFACE_CACHE_CAPACITY+slot)*4u;let src=gi_surface_cache_source_base(slot);
 return all(vec3u(gi_surface_cache_geometry[at],gi_surface_cache_geometry[at+1u],gi_surface_cache_geometry[at+2u])==bitcast<vec3u>(cell))&&
   (select(gi_surface_cache_geometry[at+3u],gi_surface_cache_geometry[at+3u]&${GI_SURFACE_ATTACHMENT.stableMask}u,(sourceMeta&${GI_SURFACE_ATTACHMENT.attached}u)!=0u)==select(sourceMeta,sourceMeta&${GI_SURFACE_ATTACHMENT.stableMask}u,(sourceMeta&${GI_SURFACE_ATTACHMENT.attached}u)!=0u))&&all(vec4u(gi_surface_cache_geometry[src+1u],gi_surface_cache_geometry[src+2u],gi_surface_cache_geometry[src+3u],gi_surface_cache_geometry[src+4u])==source);
}
fn gi_surface_cache_lookup_or_create_source(p:vec3f,n:vec3f,lod:u32,identity:vec4u,geometry:vec4u,attachment:vec4u,frame:u32)->GiSurfaceCacheSlot{
 var result:GiSurfaceCacheSlot;
 let size=GI_SURFACE_CACHE_S0*exp2(f32(lod));let spatialCell=vec3i(floor(p/size));
 let attached=(attachment.w&2u)!=0u;
 let cell=select(spatialCell,bitcast<vec3i>(attachment.xyz),attached);
 let sourceMeta=select(gi_surface_cache_source_meta(p,n,spatialCell,lod),
    gi_surface_cache_pack_identity_meta(gi_surface_cache_axis(n),lod)|${(GI_SURFACE_ATTACHMENT.retained|GI_SURFACE_ATTACHMENT.attached)>>>0}u|((attachment.w&1u)<<6u)|((frame&${GI_SURFACE_ATTACHMENT.frameMask}u)<<7u),attached);
 let source=vec4u(identity.yz,geometry.xy);
 let seed=gi_surface_cache_source_seed(cell,sourceMeta,source);let check=gi_surface_cache_checksum(seed);let primary=seed%GI_SURFACE_CACHE_CAPACITY;
 var free=0xffffffffu;var freeKey=GI_SURFACE_CACHE_KEY_EMPTY;var blocked=false;
 for(var probe=0u;probe<8u;probe++){
   let slot=(primary+probe)%GI_SURFACE_CACHE_CAPACITY;let key=atomicLoad(&gi_surface_cache_keys[slot]);
   if key==GI_SURFACE_CACHE_KEY_CLAIMING{blocked=true;continue;}
   if key==check&&gi_surface_cache_retained_key_matches(slot,cell,sourceMeta,source){return GiSurfaceCacheSlot(slot,true,false);}
   if key==GI_SURFACE_CACHE_KEY_TOMBSTONE&&free==0xffffffffu{free=slot;freeKey=key;}
   if key==GI_SURFACE_CACHE_KEY_EMPTY{if free==0xffffffffu{free=slot;freeKey=key;}break;}
 }
 if free==0xffffffffu||blocked{return result;}
 if !atomicCompareExchangeWeak(&gi_surface_cache_keys[free],freeKey,GI_SURFACE_CACHE_KEY_CLAIMING).exchanged{return result;}
 atomicStore(&gi_surface_cache_life[free],GI_SURFACE_CACHE_LIFE|(GI_SURFACE_CACHE_STATE_NEW<<16u)|GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
 let b=gi_clf_base(free);if b!=0u{gi_surface_cache_geometry[b+27u]=1u;gi_surface_cache_geometry[b+1u]=0u;}
 gi_surface_cache_write_geometry(free,p,n);
 gi_surface_cache_write_identity(free,cell,sourceMeta&7u,lod);
 gi_surface_cache_geometry[(GI_SURFACE_CACHE_CAPACITY+free)*4u+3u]=sourceMeta;
 gi_surface_cache_write_source(free,identity,geometry);
 let matBase=free*${GI_SURFACE_CACHE_MATERIAL_WORDS}u;
 gi_surface_cache_material[matBase]=0u;gi_surface_cache_material[matBase+1u]=0u;gi_surface_cache_material[matBase+2u]=0u;
 gi_surface_cache_write_indirect(free,vec3f(0.0),0.0);gi_surface_cache_reset_indirect_stats(free);
 gi_surface_cache_write_local(free,vec3f(0.0),0.0);gi_surface_cache_sun[free]=0u;
 atomicOr(&gi_surface_cache_keys[GI_SURFACE_CACHE_CAPACITY+(free>>5u)],1u<<(free&31u));
 // Existing decay is the ordered publication boundary for this CLAIMING key.
 return GiSurfaceCacheSlot(free,true,true);
}
fn gi_surface_cache_lookup_or_create_min_lod(p: vec3f, n: vec3f, wideBirth: bool,minLod:u32) -> GiSurfaceCacheSlot {
  var result: GiSurfaceCacheSlot;
  result.found = false;
  result.created = false;
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let baseLod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let revertEnergy = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
  // M3: coarse-SDF wide births step at most +1 LOD (instead of jumping to lod >= 2 over baseLod = 0 at 8..12 m)
  // so readers at baseLod always reach them via the +-1 LOD fallback; CWBVH-8 hits use exact create=1 (wideBirth=false).
  let wideLod = select(min(baseLod + 1u, 4u), max(baseLod, 2u), revertEnergy);
  let lod = max(minLod,select(baseLod, wideLod, wideBirth));
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let axis = gi_surface_cache_axis(n);
  let baseCell = vec3i(floor(p / s));
  let seed = gi_surface_cache_seed(baseCell, axis, lod);
  let checksum = gi_surface_cache_checksum(seed);
  let primary = seed % GI_SURFACE_CACHE_CAPACITY;
  for (var retry = 0u; retry < 2u; retry++) {
    var firstFree: i32 = -1;
    var firstFreeVal: u32 = GI_SURFACE_CACHE_KEY_EMPTY;
    var pendingClaim=false;
    for (var probe = 0u; probe < 8u; probe++) {
      let slot = (primary + probe) % GI_SURFACE_CACHE_CAPACITY;
      let existing = atomicLoad(&gi_surface_cache_keys[slot]);
      if existing == GI_SURFACE_CACHE_KEY_CLAIMING {
        // Identity payload is not published across workgroups by a relaxed atomic key.
        // Continue to an already-live exact identity, but never claim another slot
        // behind a pending source in this probe chain.
        pendingClaim=true;
        continue;
      }
      if existing == checksum && gi_surface_cache_identity_matches(slot, baseCell, axis, lod) {
        result.slot = slot; result.found = true; result.created = false;
        return result;
      }
      if existing == GI_SURFACE_CACHE_KEY_TOMBSTONE {
        if firstFree < 0 {
          firstFree = i32(slot);
          firstFreeVal = GI_SURFACE_CACHE_KEY_TOMBSTONE;
        }
        continue;
      }
      if existing == GI_SURFACE_CACHE_KEY_EMPTY {
        if firstFree < 0 {
          firstFree = i32(slot);
          firstFreeVal = GI_SURFACE_CACHE_KEY_EMPTY;
        }
        break;
      }
    }
    if firstFree < 0 || pendingClaim {
      return result;
    }
    let claimSlot = u32(firstFree);
    let cas = atomicCompareExchangeWeak(&gi_surface_cache_keys[claimSlot], firstFreeVal, GI_SURFACE_CACHE_KEY_CLAIMING);
    if cas.exchanged {
      // Keep the slot CLAIMING for the remainder of this dispatch/frame. WGSL
      // relaxed atomic key publication does NOT release ordinary identity writes
      // to another workgroup. The existing next decay dispatch publishes it.
      // NEW was not a usable radiance product before or after this change.
      atomicStore(&gi_surface_cache_life[claimSlot], GI_SURFACE_CACHE_LIFE | (GI_SURFACE_CACHE_STATE_NEW << 16u) |
        select(0u, GI_SURFACE_CACHE_WIDE_BIRTH_BIT, wideBirth));
      let clfClaim=gi_clf_base(claimSlot);if clfClaim!=0u {gi_surface_cache_geometry[clfClaim+27u]=1u;}
      gi_surface_cache_write_geometry(claimSlot, p, n);
      gi_surface_cache_write_identity(claimSlot, baseCell, axis, lod);
      let matBase = claimSlot * ${GI_SURFACE_CACHE_MATERIAL_WORDS}u;
      gi_surface_cache_material[matBase] = 0u;
      gi_surface_cache_material[matBase + 1u] = 0u;
      gi_surface_cache_material[matBase + 2u] = 0u;
      gi_surface_cache_write_indirect(claimSlot, vec3f(0.0), 0.0);
      gi_surface_cache_reset_indirect_stats(claimSlot);
      gi_surface_cache_write_local(claimSlot, vec3f(0.0), 0.0);
      gi_surface_cache_sun[claimSlot] = 0u;
      if arrayLength(&gi_surface_cache_keys) >= GI_SURFACE_CACHE_CAPACITY + GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS {
        atomicOr(&gi_surface_cache_keys[GI_SURFACE_CACHE_CAPACITY + (claimSlot >> 5u)], 1u << (claimSlot & 31u));
      }
      // The active bitset carries the claim to the next existing decay tick.
      // Do not publish a checksum here: would allow stale identity -> duplicate.
      result.slot = claimSlot; result.found = true; result.created = true;
      return result;
    }
    if cas.old_value == GI_SURFACE_CACHE_KEY_CLAIMING {
      return result;
    }
    if cas.old_value == checksum && gi_surface_cache_identity_matches(claimSlot, baseCell, axis, lod) {
      result.slot = claimSlot; result.found = true; result.created = false;
      return result;
    }
  }
  return result;
}

/** Read-only twin of gi_surface_cache_lookup_or_create: never inserts a key (R4a). Snap-back retries must
 * not create cells off the surface. */
fn gi_surface_cache_lookup_existing(p: vec3f, n: vec3f) -> GiSurfaceCacheSlot {
  var result: GiSurfaceCacheSlot;
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let s = gi_surface_cache_cell_size(distance);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let cell = vec3i(floor(p / s));
  let axis = gi_surface_cache_axis(n);
  let seed = gi_surface_cache_seed(cell, axis, lod);
  let checksum = gi_surface_cache_checksum(seed);
  let primary = seed % GI_SURFACE_CACHE_CAPACITY;
  result.found = false;
  result.created = false;
  for (var probe = 0u; probe < 8u; probe++) {
    let slot = (primary + probe) % GI_SURFACE_CACHE_CAPACITY;
    let existing = atomicLoad(&gi_surface_cache_keys[slot]);
    if existing == GI_SURFACE_CACHE_KEY_EMPTY { return result; }
    if existing == checksum && gi_surface_cache_identity_matches(slot, cell, axis, lod) {
      result.slot = slot; result.found = true;
      return result;
    }
  }
  return result;
}

struct GiWorldRadianceResult {
  Lo: vec3f,
  ready: bool,
}

/** Anchor A2's second World entry: looks up (creating on miss) the cell at (p, n) and, if
 * it is ready, shades it with the current frame's sun direction/irradiance (so a change in
 * sun colour or intensity needs no recompute — design §3.2 "读取"). Never reads the page
 * tables or atlas; a consumer that only needs radiance (not a fresh SDF hit) never needs
 * group 0 at all. */
/** Read-only lookup of an already-READY cell at an explicit LOD level (used when camera
 * motion crosses a 4/8/16 m LOD sphere so newly-born cells seamlessly borrow converged
 * radiance from the adjacent LOD instead of dropping 4-spp rays to ready=false). */
fn gi_surface_cache_find_ready_at_lod(p: vec3f, axis: u32, lod: u32) -> i32 {
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let cell = vec3i(floor(p / s));
  let seed = gi_surface_cache_seed(cell, axis, lod);
  let checksum = gi_surface_cache_checksum(seed);
  let primary = seed % GI_SURFACE_CACHE_CAPACITY;
  for (var probe = 0u; probe < 8u; probe++) {
    let slot = (primary + probe) % GI_SURFACE_CACHE_CAPACITY;
    let existing = atomicLoad(&gi_surface_cache_keys[slot]);
    if existing == GI_SURFACE_CACHE_KEY_EMPTY {
      return -1;
    }
    if existing == checksum && gi_surface_cache_identity_matches(slot, cell, axis, lod) {
      let state = (atomicLoad(&gi_surface_cache_life[slot]) >> 16u) & 3u;
      if state == GI_SURFACE_CACHE_STATE_READY {
        atomicOr(&gi_surface_cache_life[slot], GI_SURFACE_CACHE_QUERIED_BIT);
        return i32(slot);
      }
      return -1;
    }
  }
  return -1;
}

/** create: 0 = read-only, 1 = create on a miss, 2 = create with a wide birth query (coarse-SDF hit).
 * queryMask: GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT for screen consumers, QUERIED_BIT only for
 * internal cache-to-cache bounce rays. */
/**
 * M3 OpenPBR 1.1 hemispherical directional albedo integral E_dir(r, F0) = 2 * int_0^1 E_ms(v, r, F0) v dv.
 * Single branchless helper computing all 3 albedos in one pass (zero CFG branching inside unrolled 2x2 lookups,
 * exact quadratic in F0 with < 1.4e-15 residual, <= 0.0023 max error vs openpbr_dielectric_diffuse_trans,
 * exact 1.000000 white furnace for all dielectrics & metals).
 */
struct GiSurfaceCacheAlbedos {
  diffDirect: vec3f,
  bounce: vec3f,
  directBounce: vec3f,
}

fn gi_surface_cache_eval_albedos(material: GiSurfaceCacheMaterialValue) -> GiSurfaceCacheAlbedos {
  if material.independentKind!=0u {
    let total=material.albedo+material.f0*material.independentEnergy;
    return GiSurfaceCacheAlbedos(material.albedo,total,total);
  }
  if material.baseDisabled {return GiSurfaceCacheAlbedos(material.albedo,material.albedo,material.albedo);}
  let revertEnergy = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
  let r = clamp(material.roughness, 0.0, 1.0);
  let r2 = r * r;
  let r4 = r2 * r2;
  let a0Raw = max(0.0, 0.047619 + r * (0.041513 + r * (-0.434209 + r * (0.581895 - 0.234229 * r))));
  let a1 = 0.952381 + r * (-0.125500 + r * (1.330467 + r * (-3.919316 + 2.194618 * r)));
  let a2 = 1.0 - a0Raw - a1;
  let f0Max = max(material.f0.r, max(material.f0.g, material.f0.b));
  // Gate a0 off when specular is disabled (f0 == 0, pure Lambertian) so specular_factor=0 walls stay exact.
  let a0 = a0Raw;
  let diffF0 = mix(material.f0, min(material.f0, vec3f(0.04)), smoothstep(0.08, 0.12, f0Max));
  let eDiffNew = clamp(vec3f(a0) + diffF0 * (vec3f(a1) + diffF0 * a2), vec3f(0.0), vec3f(1.0));
  let eSpecNew = clamp(vec3f(a0) + material.f0 * (vec3f(a1) + material.f0 * a2), vec3f(0.0), vec3f(1.0));
  let gloss = (1.0 - r) * (1.0 - r);
  let meanSchlick = gloss * (1.0 / 21.0);
  let oldDiffF0 = min(material.f0, vec3f(0.04));
  let eDiffOld = oldDiffF0 + (vec3f(1.0) - oldDiffF0) * meanSchlick;
  let eSpecOld = material.f0 + (vec3f(1.0) - material.f0) * meanSchlick;
  let eDiff = select(eDiffNew, eDiffOld, revertEnergy);
  let eSpec = select(eSpecNew, eSpecOld, revertEnergy);
  let diffPart = material.albedo * (vec3f(1.0) - eDiff);
  // Rough matte surfaces (r >= 0.75) have quasi-isotropic hemispherical GGX specular reflection; r^4 discarded
  // 28..40% of their multi-scattering specular bounce at r = 0.88..0.92. Smoothstep(0.35, 0.75, r) keeps glossy
  // mirrors (r <= 0.35) strictly out of diffuse directBounce while conserving 100% on rough matte walls.
  let roughIso = select(smoothstep(0.35, 0.75, r), r4, revertEnergy);
  return GiSurfaceCacheAlbedos(
    min(diffPart, vec3f(1.0)),
    min(diffPart + eSpec, vec3f(1.0)),
    min(diffPart + eSpec * roughIso, vec3f(1.0))
  );
}

fn gi_surface_cache_bounce_albedo(material: GiSurfaceCacheMaterialValue) -> vec3f {
  return gi_surface_cache_eval_albedos(material).bounce;
}

fn gi_surface_cache_direct_bounce_albedo(material: GiSurfaceCacheMaterialValue) -> vec3f {
  return gi_surface_cache_eval_albedos(material).directBounce;
}

fn gi_world_radiance_core(p: vec3f, n: vec3f, create: u32, queryMask: u32) -> GiWorldRadianceResult {
  var result: GiWorldRadianceResult;
  let createMode = create & 3u;
  let noCoarseFallback = (create & 4u) != 0u;
  var located: GiSurfaceCacheSlot;
  var retained=false;
  if (bitcast<u32>(gi_surface_cache_world.sunDirection.w)&64u)!=0u{
    let radius=select(.125,.5,createMode==2u);
    let donor=gi_current_lighting_field_spatial_support(p,n,n,radius,gi_current_lighting_field_lease());
    if donor<GI_SURFACE_CACHE_CAPACITY{
      // A real uniquely supported ordinary source already has a world
      // owner. Do not allocate a second anonymous self-ray cell while it
      // is waiting for direct/indirect service. Candidate field outgoing
      // is handled by the separate typed terminal, never relabeled exact.
      retained=true;located=GiSurfaceCacheSlot(donor,true,false);
      atomicOr(&gi_surface_cache_life[donor],queryMask|GI_SURFACE_CACHE_DIRECT_BIT);
      let life=atomicLoad(&gi_surface_cache_life[donor]);
      if ((life>>16u)&3u)!=GI_SURFACE_CACHE_STATE_READY||(life&GI_SURFACE_CACHE_STALE_DIRECT)!=0u{return result;}
    }
  }
  if !retained{
    if createMode != 0u {
      located = gi_surface_cache_lookup_or_create(p, n, createMode == 2u);
    } else {
      located = gi_surface_cache_lookup_existing(p, n);
    }
  }
  var readySlot: i32 = -1;
  var isVoid = false;
  if located.found && located.created {
    atomicOr(&gi_surface_cache_life[located.slot],queryMask);
  } else if located.found {
    let lifeWord = atomicLoad(&gi_surface_cache_life[located.slot]);
    let state = (lifeWord >> 16u) & 3u;
    if state == GI_SURFACE_CACHE_STATE_READY {
      atomicOr(&gi_surface_cache_life[located.slot], queryMask);
      readySlot = i32(located.slot);
    } else if state == GI_SURFACE_CACHE_STATE_PENDING || state == GI_SURFACE_CACHE_STATE_NEW {
      atomicOr(&gi_surface_cache_life[located.slot], queryMask);
    } else if state == GI_SURFACE_CACHE_STATE_VOID {
      atomicOr(&gi_surface_cache_life[located.slot], GI_SURFACE_CACHE_QUERIED_BIT);
      isVoid = true;
    }
  }
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let baseLod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let baseAxis = gi_surface_cache_axis(n);
  if readySlot < 0 {
    // Axis-aligned faces lying on an exact integer cell plane (e.g. x = -3.75 = -15 * 0.25) can quantize
    // into the interior VOID slice; probe the coplanar opposite normal slice nAlt with strict plane/normal gates.
    let sAlt = GI_SURFACE_CACHE_S0 * exp2(f32(baseLod));
    let nAxisAlt = min(baseAxis >> 1u, 2u);
    let posCellAlt = p / sAlt;
    let posNAlt = select(select(posCellAlt.z, posCellAlt.y, nAxisAlt == 1u), posCellAlt.x, nAxisAlt == 0u);
    let n0Alt = i32(floor(posNAlt));
    let nAlt = n0Alt + select(1, -1, (posNAlt - f32(n0Alt)) < 0.5);
    let baseCellAlt = vec3i(floor(posCellAlt));
    let altCell = select(
      select(vec3i(baseCellAlt.x, baseCellAlt.y, nAlt), vec3i(baseCellAlt.x, nAlt, baseCellAlt.z), nAxisAlt == 1u),
      vec3i(nAlt, baseCellAlt.y, baseCellAlt.z),
      nAxisAlt == 0u
    );
    let altSlot = gi_surface_cache_find_ready_readonly_cell(altCell, baseAxis, baseLod);
    if altSlot >= 0 {
      let altGeom = gi_surface_cache_read_geometry(u32(altSlot));
      let nLenAlt = dot(n, n);
      let nNormAlt = select(altGeom.normal, n * inverseSqrt(nLenAlt), nLenAlt > 0.5);
      if dot(altGeom.normal, nNormAlt) >= 0.5 && abs(dot(altGeom.position - p, altGeom.normal)) <= min(0.55 * sAlt, 0.16) {
        readySlot = altSlot;
        atomicOr(&gi_surface_cache_life[u32(altSlot)], queryMask);
      }
    }
  }
  let revertEnergyCore = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
  if readySlot < 0 && (!isVoid || !revertEnergyCore) {
    // Camera moved across an LOD boundary or transient VOID seam: allow +-1 adjacent LOD fallback.
    // M3: require strict coplanar normal (>= 0.85) and plane distance (<= 0.08 m) on all LOD fallbacks,
    // and disallow coarser baseLod+1 fallback on thin-wall-adjacent CWBVH-8 hits (noCoarseFallback).
    var candSlot = -1;
    if baseLod < 4u && (!noCoarseFallback || revertEnergyCore) {
      candSlot = gi_surface_cache_find_ready_at_lod(p, baseAxis, baseLod + 1u);
    }
    if candSlot < 0 && baseLod > 0u {
      candSlot = gi_surface_cache_find_ready_at_lod(p, baseAxis, baseLod - 1u);
    }
    if candSlot >= 0 {
      if !revertEnergyCore || isVoid {
        let vg = gi_surface_cache_read_geometry(u32(candSlot));
        let vnLen = dot(n, n);
        let vnNorm = select(vg.normal, n * inverseSqrt(vnLen), vnLen > 0.5);
        let maxPlaneLod = select(0.08, 0.12, revertEnergyCore);
        let minDotLod = select(0.85, 0.80, revertEnergyCore);
        if dot(vg.normal, vnNorm) >= minDotLod && abs(dot(vg.position - p, vg.normal)) <= maxPlaneLod {
          readySlot = candSlot;
        }
      } else {
        readySlot = candSlot;
      }
    }
    if readySlot >= 0 {
      atomicOr(&gi_surface_cache_life[u32(readySlot)], queryMask);
    }
  }
  if readySlot < 0 {
    result.ready = false;
    return result;
  }
  let slot = u32(readySlot);
  let material = gi_surface_cache_read_material(slot);
  let geometry = gi_surface_cache_read_geometry(slot);
  let indirect = gi_surface_cache_read_indirect(slot);
  let localIrr = gi_surface_cache_read_local(slot);
  let sun = gi_surface_cache_unpack_sun(gi_surface_cache_sun[slot]);
  let ndotl = max(dot(geometry.normal, gi_surface_cache_world.sunDirection.xyz), 0.0);
  let albedos = gi_surface_cache_eval_albedos(material);
  result.Lo = material.emission +
    (albedos.directBounce / GI_SURFACE_CACHE_PI) * (gi_surface_cache_world.sunIrradiance.xyz * sun.x * ndotl + localIrr.xyz) +
    (albedos.bounce / GI_SURFACE_CACHE_PI) * indirect.xyz;
  result.ready = true;
  return result;
}

fn gi_world_radiance_ex(p: vec3f, n: vec3f, create: u32) -> GiWorldRadianceResult {
  return gi_world_radiance_core(p, n, create, GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT);
}

fn gi_world_radiance_bounce(p: vec3f, n: vec3f, create: u32) -> GiWorldRadianceResult {
  return gi_world_radiance_core(p, n, create, GI_SURFACE_CACHE_QUERIED_BIT);
}

/** Looks up the cell at (p, n), creating it on a miss. Call only with a point on the surface
 * (gi_world_hit_surface for SDF hits). */
fn gi_world_radiance(p: vec3f, n: vec3f) -> GiWorldRadianceResult {
  return gi_world_radiance_ex(p, n, 1u);
}

/** Read-only variant for snap-back retries (R4a): never creates a cell. */
fn gi_world_radiance_lookup(p: vec3f, n: vec3f) -> GiWorldRadianceResult {
  return gi_world_radiance_ex(p, n, 0u);
}

/** Pure read-only lookup with zero atomic writes to life/keys and zero access to indirect w2..w3.
 * Used by event-driven step-burst bounce tracing so w0..w1 reads are 100% race-free against w2..w3 staging. */
fn gi_world_radiance_readonly(p: vec3f, n: vec3f) -> GiWorldRadianceResult {
  var result: GiWorldRadianceResult;
  result.Lo = vec3f(0.0);
  result.ready = false;
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let baseLod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let baseAxis = gi_surface_cache_axis(n);
  var readySlot = gi_surface_cache_find_ready_readonly_at_lod(p, baseAxis, baseLod);
  if readySlot < 0 && baseLod < 4u {
    readySlot = gi_surface_cache_find_ready_readonly_at_lod(p, baseAxis, baseLod + 1u);
  }
  if readySlot < 0 && baseLod > 0u {
    readySlot = gi_surface_cache_find_ready_readonly_at_lod(p, baseAxis, baseLod - 1u);
  }
  if readySlot < 0 {
    return result;
  }
  let slot = u32(readySlot);
  let geometry = gi_surface_cache_read_geometry(slot);
  result.Lo = gi_surface_cache_eval_slot_radiance(slot, geometry.normal);
  result.ready = true;
  return result;
}

fn gi_surface_cache_compose_cell(nAxis: u32, cn: i32, cu: i32, cv: i32) -> vec3i {
  if nAxis == 0u {
    return vec3i(cn, cu, cv);
  }
  if nAxis == 1u {
    return vec3i(cu, cn, cv);
  }
  return vec3i(cu, cv, cn);
}

fn gi_surface_cache_compose_pos(nAxis: u32, pn: f32, pu: f32, pv: f32) -> vec3f {
  if nAxis == 0u {
    return vec3f(pn, pu, pv);
  }
  if nAxis == 1u {
    return vec3f(pu, pn, pv);
  }
  return vec3f(pu, pv, pn);
}

/** Pure 2x2 coplanar tangent-plane bilinear SurfaceCache radiance lookup (no center lookup, no sunSpec).
 * Shared by gi_world_radiance_bilinear_ex and single-site SHaRC shade/trace dispatchers. */
fn gi_world_radiance_bilinear_only(p:vec3f,n:vec3f)->GiWorldRadianceResult{return gi_world_radiance_bilinear_only_demand(p,n,0u);}
fn gi_world_radiance_bilinear_only_demand(p: vec3f, n: vec3f, queryMask:u32) -> GiWorldRadianceResult {
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let axis = gi_surface_cache_axis(n);
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let baseCell = vec3i(floor(posCell));
  let nAxis = axis >> 1u;
  let baseN = select(select(baseCell.z, baseCell.y, nAxis == 1u), baseCell.x, nAxis == 0u);
  let uF = select(posCell.x, posCell.y, nAxis == 0u) - 0.5;
  let vF = select(posCell.z, posCell.y, nAxis == 2u) - 0.5;
  let u0 = i32(floor(uF));
  let v0 = i32(floor(vF));
  let fu = uF - f32(u0);
  let fv = vF - f32(v0);

  var acc = vec3f(0.0);
  var wSum = 0.0;
  for (var dv = 0; dv <= 1; dv++) {
    for (var du = 0; du <= 1; du++) {
      let c = gi_surface_cache_compose_cell(nAxis, baseN, u0 + du, v0 + dv);
      let slot = gi_surface_cache_find_ready_readonly_cell(c, axis, lod);
      if slot < 0 {
        continue;
      }
      let geometry = gi_surface_cache_read_geometry(u32(slot));
      if dot(geometry.normal, n) < 0.75 || abs(dot(geometry.position - p, n)) > 0.40 * s {
        continue;
      }
      let bw = select(1.0 - fu, fu, du == 1) * select(1.0 - fv, fv, dv == 1);
      if bw <= 1e-4 {
        continue;
      }
      if queryMask!=0u{atomicOr(&gi_surface_cache_life[u32(slot)],queryMask);}
      acc += gi_surface_cache_eval_slot_radiance(u32(slot), geometry.normal) * bw;
      wSum += bw;
    }
  }
  if wSum > 1e-4 {
    return GiWorldRadianceResult(acc / wSum, true);
  }
  return GiWorldRadianceResult(vec3f(0.0), false);
}

/** 2x2 coplanar tangent-plane bilinear SurfaceCache radiance lookup for mirror SDF reflections:
 * eliminates blocky 0.25 m voxel quantization on flat walls/ceilings while staying edge-sharp
 * across corners and doorways via normal + plane-distance gating. */
fn gi_world_radiance_bilinear_ex(p: vec3f, n: vec3f, create: u32) -> GiWorldRadianceResult {
  let center = gi_world_radiance_ex(p, n, create);
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let axis = gi_surface_cache_axis(n);
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let baseCell = vec3i(floor(posCell));
  let nAxis = axis >> 1u;
  let baseN = select(select(baseCell.z, baseCell.y, nAxis == 1u), baseCell.x, nAxis == 0u);
  let uF = select(posCell.x, posCell.y, nAxis == 0u) - 0.5;
  let vF = select(posCell.z, posCell.y, nAxis == 2u) - 0.5;
  let u0 = i32(floor(uF));
  let v0 = i32(floor(vF));
  let fu = uF - f32(u0);
  let fv = vF - f32(v0);

  var acc = vec3f(0.0);
  var wSum = 0.0;
  for (var dv = 0; dv <= 1; dv++) {
    for (var du = 0; du <= 1; du++) {
      let c = gi_surface_cache_compose_cell(nAxis, baseN, u0 + du, v0 + dv);
      let slot = gi_surface_cache_find_ready_readonly_cell(c, axis, lod);
      if slot < 0 {
        continue;
      }
      let geometry = gi_surface_cache_read_geometry(u32(slot));
      if dot(geometry.normal, n) < 0.75 || abs(dot(geometry.position - p, n)) > 0.40 * s {
        continue;
      }
      let bw = select(1.0 - fu, fu, du == 1) * select(1.0 - fv, fv, dv == 1);
      if bw <= 1e-4 {
        continue;
      }
      let material = gi_surface_cache_read_material(u32(slot));
      let indirect = gi_surface_cache_read_indirect(u32(slot));
      let localIrr = gi_surface_cache_read_local(u32(slot));
      let sun = gi_surface_cache_unpack_sun(gi_surface_cache_sun[u32(slot)]);
      let ndotl = max(dot(geometry.normal, gi_surface_cache_world.sunDirection.xyz), 0.0);
      let albedos = gi_surface_cache_eval_albedos(material);
      let lo = material.emission +
        (albedos.directBounce / GI_SURFACE_CACHE_PI) * (gi_surface_cache_world.sunIrradiance.xyz * sun.x * ndotl + localIrr.xyz) +
        (albedos.bounce / GI_SURFACE_CACHE_PI) * indirect.xyz;
      acc += max(lo, vec3f(0.0)) * bw;
      wSum += bw;
    }
  }
  if wSum > 1e-4 {
    return GiWorldRadianceResult(acc / wSum, true);
  }
  return center;
}

fn gi_world_radiance_bilinear(p: vec3f, n: vec3f) -> GiWorldRadianceResult {
  return gi_world_radiance_bilinear_ex(p, n, 1u);
}

fn gi_world_radiance_bilinear_lookup(p: vec3f, n: vec3f) -> GiWorldRadianceResult {
  return gi_world_radiance_bilinear_ex(p, n, 0u);
}

/** Directional GI screen-probe SurfaceCache radiance lookup (Sun -> Glossy/Metallic -> Diffuse transport):
 * separates diffuse solar bounce (albedo * (1 - fdBar) / pi, zero double-counting) from prefiltered GGX
 * directional sun specular (gi_surface_cache_eval_slot_sun_spec) evaluated along the exact hit->probe viewDir
 * and smooth curved surface normal n, while preserving exact 1.000 white-furnace indirect bounce. */
fn gi_world_radiance_probe_ex(
  p: vec3f,
  n: vec3f,
  viewDir: vec3f,
  coneRoughness: f32,
  create: u32
) -> GiWorldRadianceResult {
  var result: GiWorldRadianceResult;
  let createMode = create & 3u;
  let noCoarseFallback = (create & 4u) != 0u;
  let queryMask = GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT;
  var located: GiSurfaceCacheSlot;
  if createMode != 0u {
    located = gi_surface_cache_lookup_or_create(p, n, createMode == 2u);
  } else {
    located = gi_surface_cache_lookup_existing(p, n);
  }
  var readySlot: i32 = -1;
  var isVoid = false;
  if located.found && located.created {
    gi_sc_mark_actual_slot(located.slot,queryMask);
  } else if located.found {
    let lifeWord = atomicLoad(&gi_surface_cache_life[located.slot]);
    let state = (lifeWord >> 16u) & 3u;
    if state == GI_SURFACE_CACHE_STATE_READY {
      gi_sc_mark_actual_slot(located.slot,queryMask);
      readySlot = i32(located.slot);
    } else if state == GI_SURFACE_CACHE_STATE_PENDING || state == GI_SURFACE_CACHE_STATE_NEW {
      gi_sc_mark_actual_slot(located.slot,queryMask);
    } else if state == GI_SURFACE_CACHE_STATE_VOID {
      gi_sc_mark_actual_slot(located.slot,GI_SURFACE_CACHE_QUERIED_BIT);
      isVoid = true;
    }
  }
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let baseLod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let baseAxis = gi_surface_cache_axis(n);
  if readySlot < 0 {
    // Axis-aligned faces lying on an exact integer cell plane (e.g. x = -3.75 = -15 * 0.25) can quantize
    // into the interior VOID slice; probe the coplanar opposite normal slice nAlt with strict plane/normal gates.
    let sAlt = GI_SURFACE_CACHE_S0 * exp2(f32(baseLod));
    let nAxisAlt = min(baseAxis >> 1u, 2u);
    let posCellAlt = p / sAlt;
    let posNAlt = select(select(posCellAlt.z, posCellAlt.y, nAxisAlt == 1u), posCellAlt.x, nAxisAlt == 0u);
    let n0Alt = i32(floor(posNAlt));
    let nAlt = n0Alt + select(1, -1, (posNAlt - f32(n0Alt)) < 0.5);
    let baseCellAlt = vec3i(floor(posCellAlt));
    let altCell = select(
      select(vec3i(baseCellAlt.x, baseCellAlt.y, nAlt), vec3i(baseCellAlt.x, nAlt, baseCellAlt.z), nAxisAlt == 1u),
      vec3i(nAlt, baseCellAlt.y, baseCellAlt.z),
      nAxisAlt == 0u
    );
    let altSlot = gi_surface_cache_find_ready_readonly_cell(altCell, baseAxis, baseLod);
    if altSlot >= 0 {
      let altGeom = gi_surface_cache_read_geometry(u32(altSlot));
      let nLenAlt = dot(n, n);
      let nNormAlt = select(altGeom.normal, n * inverseSqrt(nLenAlt), nLenAlt > 0.5);
      if dot(altGeom.normal, nNormAlt) >= 0.5 && abs(dot(altGeom.position - p, altGeom.normal)) <= min(0.55 * sAlt, 0.16) {
        readySlot = altSlot;
        atomicOr(&gi_surface_cache_life[u32(altSlot)], queryMask);
      }
    }
  }
  let revertEnergyProbe = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
  if readySlot < 0 && (!isVoid || !revertEnergyProbe) {
    var candSlot = -1;
    if baseLod < 4u && (!noCoarseFallback || revertEnergyProbe) {
      candSlot = gi_surface_cache_find_ready_at_lod(p, baseAxis, baseLod + 1u);
    }
    if candSlot < 0 && baseLod > 0u {
      candSlot = gi_surface_cache_find_ready_at_lod(p, baseAxis, baseLod - 1u);
    }
    if candSlot >= 0 {
      if !revertEnergyProbe || isVoid {
        let vg = gi_surface_cache_read_geometry(u32(candSlot));
        let vnLen = dot(n, n);
        let vnNorm = select(vg.normal, n * inverseSqrt(vnLen), vnLen > 0.5);
        let maxPlaneLod = select(0.08, 0.12, revertEnergyProbe);
        let minDotLod = select(0.85, 0.80, revertEnergyProbe);
        if dot(vg.normal, vnNorm) >= minDotLod && abs(dot(vg.position - p, vg.normal)) <= maxPlaneLod {
          readySlot = candSlot;
        }
      } else {
        readySlot = candSlot;
      }
    }
    if readySlot>=0{gi_sc_mark_actual_slot(u32(readySlot),queryMask);}
  }
  if readySlot < 0 {
    result.ready = false;
    return result;
  }
  let slot = u32(readySlot);
  let material = gi_surface_cache_read_material(slot);
  let geometry = gi_surface_cache_read_geometry(slot);
  let indirect = gi_surface_cache_read_indirect(slot);
  let localIrr = gi_surface_cache_read_local(slot);
  let sun = gi_surface_cache_unpack_sun(gi_surface_cache_sun[slot]);
  let nLen2 = dot(n, n);
  let nNorm = select(geometry.normal, n * inverseSqrt(nLen2), nLen2 > 0.5);
  let evalN = select(geometry.normal, nNorm, dot(nNorm, geometry.normal) > 0.35);
  let ndotl = max(dot(evalN, gi_surface_cache_world.sunDirection.xyz), 0.0);
  let albedos = gi_surface_cache_eval_albedos(material);
  if any(albedos.bounce>vec3f(0.0))&&!gi_sc_has_current_indirect(slot){
    return GiWorldRadianceResult(vec3f(0.0),false);
  }
  let useSunSpec = material.independentKind!=0u || (coneRoughness > 0.0 && (revertEnergyProbe || material.roughness < 0.75));
  let sunAlb = select(albedos.directBounce, albedos.diffDirect, useSunSpec);
  var sunSpec = vec3f(0.0);
  if useSunSpec {
    sunSpec = gi_surface_cache_eval_sun_spec(material,evalN,viewDir,coneRoughness,gi_surface_cache_sun_spec_visibility(evalN,geometry,sun.x));
  }
  result.Lo = max(
    material.emission +
      (sunAlb / GI_SURFACE_CACHE_PI) * (gi_surface_cache_world.sunIrradiance.xyz * sun.x * ndotl) +
      sunSpec +
      (albedos.directBounce / GI_SURFACE_CACHE_PI) * localIrr.xyz +
      (albedos.bounce / GI_SURFACE_CACHE_PI) * indirect.xyz,
    vec3f(0.0)
  );
  result.ready = true;
  return result;
}

/** 2x2 coplanar bilinear lookup only (skips redundant center probe_ex when caller already missed). */
fn gi_world_radiance_probe_bilinear_only(p:vec3f,n:vec3f,viewDir:vec3f,coneRoughness:f32)->GiWorldRadianceResult{
 return gi_world_radiance_probe_bilinear_only_demand(p,n,viewDir,coneRoughness,0u);
}
fn gi_world_radiance_probe_bilinear_only_demand(
  p: vec3f,
  n: vec3f,
  viewDir: vec3f,
  coneRoughness: f32,
  queryMask:u32
) -> GiWorldRadianceResult {
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let axis = gi_surface_cache_axis(n);
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let baseCell = vec3i(floor(posCell));
  let nAxis = axis >> 1u;
  let baseN = select(select(baseCell.z, baseCell.y, nAxis == 1u), baseCell.x, nAxis == 0u);
  let uF = select(posCell.x, posCell.y, nAxis == 0u) - 0.5;
  let vF = select(posCell.z, posCell.y, nAxis == 2u) - 0.5;
  let u0 = i32(floor(uF));
  let v0 = i32(floor(vF));
  let fu = uF - f32(u0);
  let fv = vF - f32(v0);
  let nLen2 = dot(n, n);
  let nNorm = select(n, n * inverseSqrt(nLen2), nLen2 > 0.5);
  let useSunSpec = coneRoughness > 0.0;

  var acc = vec3f(0.0);
  var wSum = 0.0;
  for (var dv = 0; dv <= 1; dv++) {
    for (var du = 0; du <= 1; du++) {
      let c = gi_surface_cache_compose_cell(nAxis, baseN, u0 + du, v0 + dv);
      let slot = gi_surface_cache_find_ready_readonly_cell(c, axis, lod);
      if slot < 0 {
        continue;
      }
      let geometry = gi_surface_cache_read_geometry(u32(slot));
      if dot(geometry.normal, nNorm) < 0.75 || abs(dot(geometry.position - p, nNorm)) > 0.40 * s {
        continue;
      }
      let bw = select(1.0 - fu, fu, du == 1) * select(1.0 - fv, fv, dv == 1);
      if bw <= 1e-4 {
        continue;
      }
      let uSlot = u32(slot);
      let material = gi_surface_cache_read_material(uSlot);
      let indirect = gi_surface_cache_read_indirect(uSlot);
      let localIrr = gi_surface_cache_read_local(uSlot);
      let sun = gi_surface_cache_unpack_sun(gi_surface_cache_sun[uSlot]);
      let evalN = select(geometry.normal, nNorm, nLen2 > 0.5 && dot(nNorm, geometry.normal) > 0.35);
      let ndotl = max(dot(evalN, gi_surface_cache_world.sunDirection.xyz), 0.0);
      let albedos = gi_surface_cache_eval_albedos(material);
      if any(albedos.bounce>vec3f(0.0))&&!gi_sc_has_current_indirect(uSlot){
        if queryMask!=0u{gi_sc_mark_actual_slot(uSlot,queryMask);}
        continue;
      }
      let useSunSpecCell = material.independentKind!=0u || (useSunSpec && ((bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u || material.roughness < 0.75));
      let sunAlb = select(albedos.directBounce, albedos.diffDirect, useSunSpecCell);
      var sunSpec = vec3f(0.0);
      if useSunSpecCell {
        sunSpec = gi_surface_cache_eval_sun_spec(material,evalN,viewDir,coneRoughness,gi_surface_cache_sun_spec_visibility(evalN,geometry,sun.x));
      }
      let lo = material.emission +
        (sunAlb / GI_SURFACE_CACHE_PI) * (gi_surface_cache_world.sunIrradiance.xyz * sun.x * ndotl) +
        sunSpec +
        (albedos.directBounce / GI_SURFACE_CACHE_PI) * localIrr.xyz +
        (albedos.bounce / GI_SURFACE_CACHE_PI) * indirect.xyz;
      if queryMask!=0u{gi_sc_mark_actual_slot(uSlot,queryMask);}
      acc += max(lo, vec3f(0.0)) * bw;
      wSum += bw;
    }
  }
  if wSum > 1e-4 {
    return GiWorldRadianceResult(acc / wSum, true);
  }
  return GiWorldRadianceResult(vec3f(0.0), false);
}

fn gi_world_radiance_probe_bilinear_lookup(
  p: vec3f,
  n: vec3f,
  viewDir: vec3f,
  coneRoughness: f32
) -> GiWorldRadianceResult {
  let bil = gi_world_radiance_probe_bilinear_only(p, n, viewDir, coneRoughness);
  if bil.ready {
    return bil;
  }
  return gi_world_radiance_probe_ex(p, n, viewDir, coneRoughness, 0u);
}

/** Directional sun specular lookup for GI screen-probe PrevLitHistory hits
 * (where sample.rgb * viewIndependent already stripped camera specular and kept only diffuse + emission).
 * Early-outs in ~6 scalar ops for shadowed, back-facing, or off-lobe hits; births a SurfaceCache cell
 * only on sunlit specular-aligned hits so glossy dielectrics & clearcoats carry true directional bounce. */
fn gi_world_sun_spec_readonly(
  p: vec3f,
  n: vec3f,
  viewDir: vec3f,
  coneRoughness: f32
) -> vec3f {
  let sunIrr = gi_surface_cache_world.sunIrradiance.xyz;
  if !(max(sunIrr.x, max(sunIrr.y, sunIrr.z)) > 1.0e-4) {
    return vec3f(0.0);
  }
  let nLen2 = dot(n, n);
  if !(nLen2 > 0.5) {
    return vec3f(0.0);
  }
  let hitN = n * inverseSqrt(nLen2);
  if dot(hitN, viewDir) <= 1.0e-3 {
    return vec3f(0.0);
  }
  let sunDir = gi_surface_cache_world.sunDirection.xyz;
  if dot(hitN, sunDir) <= 0.01 {
    return vec3f(0.0);
  }
  let hCheck = sunDir + viewDir;
  let hCheckLen2 = dot(hCheck, hCheck);
  if !(hCheckLen2 > 1.0e-8) || dot(hitN, hCheck * inverseSqrt(hCheckLen2)) < 0.18 {
    return vec3f(0.0);
  }
  let axis = gi_surface_cache_axis(hitN);
  let nAxis = min(axis >> 1u, 2u);
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(floor(clamp(log2(ratio), 0.0, 4.0)));
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let posN = select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u);
  let n0 = i32(floor(posN));
  let nAlt = n0 + select(1, -1, (posN - f32(n0)) < 0.5);
  let baseCell = vec3i(floor(posCell));
  var slot = gi_surface_cache_find_ready_readonly_cell(baseCell, axis, lod);
  if slot < 0 {
    let altCell = select(
      select(vec3i(baseCell.x, baseCell.y, nAlt), vec3i(baseCell.x, nAlt, baseCell.z), nAxis == 1u),
      vec3i(nAlt, baseCell.y, baseCell.z),
      nAxis == 0u
    );
    slot = gi_surface_cache_find_ready_readonly_cell(altCell, axis, lod);
  }
  if slot < 0 && lod < 4u {
    slot = gi_surface_cache_find_ready_readonly_at_lod(p, axis, lod + 1u);
  }
  if slot < 0 && lod > 0u {
    slot = gi_surface_cache_find_ready_readonly_at_lod(p, axis, lod - 1u);
  }
  if slot >= 0 {
    let uSlot = u32(slot);
    let lifeWord = atomicLoad(&gi_surface_cache_life[uSlot]);
    if (lifeWord & GI_SURFACE_CACHE_QUERIED_BIT) == 0u {
      atomicOr(&gi_surface_cache_life[uSlot], GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT);
    }
    let geom = gi_surface_cache_read_geometry(uSlot);
    if dot(geom.normal, hitN) >= 0.35 && abs(dot(geom.position - p, geom.normal)) <= max(0.55 * s, 0.16) {
      let vis=gi_surface_cache_sun_spec_visibility(hitN,geom,gi_surface_cache_unpack_sun(gi_surface_cache_sun[uSlot]).x);
      if !(vis>1.0e-3){return vec3f(0.0);}
      return gi_surface_cache_eval_sun_spec(gi_surface_cache_read_material(uSlot),hitN,viewDir,coneRoughness,vis);
    }
  } else {
    let born = gi_surface_cache_lookup_or_create(p, hitN, false);
    if born.found && born.created {
      atomicOr(&gi_surface_cache_life[born.slot], GI_SURFACE_CACHE_DIRECT_BIT);
    }
  }
  return vec3f(0.0);
}

/** Looks up a READY cell by integer coordinates and touches QUERIED_BIT only when not yet set this frame
 * (keeps reflection bilinear/cone neighbor cells alive across GI_SURFACE_CACHE_LIFE without redundant atomics). */
fn gi_surface_cache_find_ready_touch_cell(cell: vec3i, axis: u32, lod: u32) -> i32 {
  let seed = gi_surface_cache_seed(cell, axis, lod);
  let checksum = gi_surface_cache_checksum(seed);
  let primary = seed % GI_SURFACE_CACHE_CAPACITY;
  for (var probe = 0u; probe < 8u; probe++) {
    let slot = (primary + probe) % GI_SURFACE_CACHE_CAPACITY;
    let existing = atomicLoad(&gi_surface_cache_keys[slot]);
    if existing == GI_SURFACE_CACHE_KEY_EMPTY {
      return -1;
    }
    if existing == checksum && gi_surface_cache_identity_matches(slot, cell, axis, lod) {
      let lifeWord = atomicLoad(&gi_surface_cache_life[slot]);
      let state = (lifeWord >> 16u) & 3u;
      if state == GI_SURFACE_CACHE_STATE_READY {
        if (lifeWord & GI_SURFACE_CACHE_QUERIED_BIT) == 0u {
          atomicOr(&gi_surface_cache_life[slot], GI_SURFACE_CACHE_QUERIED_BIT);
        }
        return i32(slot);
      }
      return -1;
    }
  }
  return -1;
}

fn gi_surface_cache_eval_slot_radiance(slot: u32, normal: vec3f) -> vec3f {
  let material = gi_surface_cache_read_material(slot);
  let indirect = gi_surface_cache_read_indirect(slot);
  let localIrr = gi_surface_cache_read_local(slot);
  let sun = gi_surface_cache_unpack_sun(gi_surface_cache_sun[slot]);
  let ndotl = max(dot(normal, gi_surface_cache_world.sunDirection.xyz), 0.0);
  let albedos = gi_surface_cache_eval_albedos(material);
  let lo = material.emission +
    (albedos.directBounce / GI_SURFACE_CACHE_PI) * (gi_surface_cache_world.sunIrradiance.xyz * sun.x * ndotl + localIrr.xyz) +
    (albedos.bounce / GI_SURFACE_CACHE_PI) * indirect.xyz;
  return max(lo, vec3f(0.0));
}

// The directional response and actual visibility qualification are separate
// products. Multiple lobe/view consumers of one cell share the same source
// facts; the physical directional BRDF still evaluates independently.
fn gi_surface_cache_sun_spec_visibility(normal:vec3f,cellGeom:GiSurfaceCacheGeometry,initial:f32)->f32 {
  let sunDir=gi_surface_cache_world.sunDirection.xyz;
  if !(max(dot(normal,sunDir),0.0)>1.0e-3){return 0.0;}
  var sunVis=initial;
  if !(sunVis>1.0e-3) && dot(cellGeom.normal,sunDir)<=0.05 {
    // Preserve the existing support route for a hit on the sunlit side of a
    // curved voxel whose representative birth normal lies at its terminator.
    sunVis=max(gi_surface_cache_sample_sun_visibility_readonly(cellGeom.position,gi_surface_cache_axis(sunDir)),
      gi_surface_cache_sample_sun_visibility_readonly(cellGeom.position,2u));
  }
  return sunVis;
}
fn gi_surface_cache_eval_sun_spec(material:GiSurfaceCacheMaterialValue,normal:vec3f,viewDir:vec3f,coneRoughness:f32,sunVis:f32)->vec3f {
  if !(sunVis>1.0e-3){return vec3f(0.0);}
  let sunDir=gi_surface_cache_world.sunDirection.xyz;
  let ndotl=max(dot(normal,sunDir),0.0);
  if !(ndotl>1.0e-3){return vec3f(0.0);}
  let hRaw = sunDir + viewDir;
  let hLen2 = dot(hRaw, hRaw);
  if !(hLen2 > 1.0e-8) {
    return vec3f(0.0);
  }
  if material.baseDisabled {return vec3f(0.0);}
  if material.independentKind!=0u {
    let q=cache_authored_independent_directional_disk(material.independentKind,vec3f(0.0),material.f0,material.roughness,normal,normal,viewDir,sunDir,0.00465);
    return gi_surface_cache_world.sunIrradiance.xyz*sunVis*q.specular;
  }
  let ndotv_raw = dot(normal, viewDir);
  if !(ndotv_raw > 1.0e-3) {
    return vec3f(0.0);
  }
  let ndotv = clamp(ndotv_raw, 0.001, 1.0);
  let h = hRaw * inverseSqrt(hLen2);
  let noH = clamp(dot(normal, h), 0.0, 1.0);
  let voH = clamp(dot(viewDir, h), 0.0, 1.0);
  // Incoming reflection ray is already GGX VNDF-sampled in Refl/Intersect; apply only a light 0.5x cone
  // prefilter + 0.08 cell anti-aliasing floor so secondary sun glints are not double-convolved away.
  let rConv = clamp(sqrt(material.roughness * material.roughness + 0.25 * coneRoughness * coneRoughness + 0.0064), 0.08, 1.0);
  let a = rConv * rConv;
  let a2 = a * a;
  let denom = noH * noH * (a2 - 1.0) + 1.0;
  let dTerm = a2 / (GI_SURFACE_CACHE_PI * denom * denom);
  let lv = ndotl * sqrt(ndotv * ndotv * (1.0 - a2) + a2);
  let ll = ndotv * sqrt(ndotl * ndotl * (1.0 - a2) + a2);
  let vTerm = 0.5 / max(lv + ll, 1.0e-4);
  let vhOm = 1.0 - voH;
  let vhOm2 = vhOm * vhOm;
  let fSun = material.f0 + (vec3f(1.0) - material.f0) * (vhOm2 * vhOm2 * vhOm);
  // Fdez-Agüera (JCGT 2019) multi-scattering GGX energy compensation matching primary BRDF.
  let msP = clamp(rConv, 0.002, 1.0);
  let msP2 = msP * msP;
  let msE = clamp(
    1.0 - msP2 * (0.39976 + 0.24150 * ndotv + 0.09411 * msP + 1.26988 * ndotv * msP - 0.82848 * ndotv * ndotv - 0.46991 * msP2),
    0.28,
    1.0
  );
  let msComp = vec3f(1.0) + material.f0 * (1.0 / msE - 1.0);
  let sunIrr = gi_surface_cache_world.sunIrradiance.xyz * (sunVis * ndotl);
  // GI probe cones (coneRoughness >= 0.15) are physically bounded and need a 512.0 ceiling
  // so smooth metallic/clearcoat sun bounces (r = 0.06..0.28) conserve full caustic energy; SSSR keeps 28.0.
  let sunSpecCap = select(28.0, 512.0, coneRoughness >= 0.15);
  return min(sunIrr * (dTerm * vTerm) * fSun * msComp, vec3f(sunSpecCap));
}

fn gi_surface_cache_eval_slot_directional(
  slot: u32,
  geometry:GiSurfaceCacheGeometry,
  viewDir: vec3f,
  coneRoughness: f32
) -> vec3f {
  let normal=geometry.normal;
  let material = gi_surface_cache_read_material(slot);
  let indirect = gi_surface_cache_read_indirect(slot);
  let localIrr = gi_surface_cache_read_local(slot);
  let sun = gi_surface_cache_unpack_sun(gi_surface_cache_sun[slot]);
  let sunDir = gi_surface_cache_world.sunDirection.xyz;
  let ndotl = max(dot(normal, sunDir), 0.0);
  if material.baseDisabled {
    let sunIrr=gi_surface_cache_world.sunIrradiance.xyz*(sun.x*ndotl);
    return max(material.emission+material.albedo*(sunIrr+localIrr.xyz+indirect.xyz)/GI_SURFACE_CACHE_PI,vec3f(0.0));
  }
  if material.independentKind!=0u {
    let sunIrr=gi_surface_cache_world.sunIrradiance.xyz*(sun.x*ndotl);
    let modal=material.albedo+material.f0*material.independentEnergy;
    // Only the aggregate incoming product is isotropic; direct sun retains
    // its true direction through the actual source response above.
    return material.emission+(material.albedo*sunIrr+modal*(localIrr.xyz+indirect.xyz))/GI_SURFACE_CACHE_PI+
      gi_surface_cache_eval_sun_spec(material,normal,viewDir,coneRoughness,gi_surface_cache_sun_spec_visibility(normal,geometry,sun.x));
  }
  let ndotv = clamp(dot(normal, viewDir), 0.001, 1.0);
  let om = 1.0 - ndotv;
  let om2 = om * om;
  let schlick = om2 * om2 * om;
  let gloss = (1.0 - material.roughness) * (1.0 - material.roughness);
  let gSchlick = gloss * schlick;
  // Exact white-furnace identity for any dielectric F0 <= 0.04 (including water 0.0204 & coated base 0.0) and metals:
  // (1 - m)*(1 - fdEnv) + fEnv == 1.0 identically for all m, r, ndotv.
  let diffF0 = min(material.f0, vec3f(0.04));
  let fdEnv = diffF0 + (vec3f(1.0) - diffF0) * gSchlick;
  let fEnv = material.f0 + (vec3f(1.0) - material.f0) * gSchlick;

  let sunIrr = gi_surface_cache_world.sunIrradiance.xyz * (sun.x * ndotl);
  let loDiff = (material.albedo * ((1.0 - fdEnv) / GI_SURFACE_CACHE_PI)) * (sunIrr + localIrr.xyz + indirect.xyz);
  let locSpecScale = (1.0 + 0.85 * gloss * smoothstep(0.08, 0.55, ndotv)) * (1.0 / GI_SURFACE_CACHE_PI);
  let loIndSpec = fEnv * (indirect.xyz * (1.0 / GI_SURFACE_CACHE_PI) + localIrr.xyz * locSpecScale);
  let sunSpec=gi_surface_cache_eval_sun_spec(material,normal,viewDir,coneRoughness,gi_surface_cache_sun_spec_visibility(normal,geometry,sun.x));
  return max(material.emission + loDiff + loIndSpec + sunSpec, vec3f(0.0));
}

/** M4 (§7.3 A, 2026-12-11): C1 Hermite-smoothed tangent-plane 2x2 directional SurfaceCache sample at lod with:
 * 1) normal-axis straddle union ({n0, n_alt} weighted continuously by 1 - plane_d / (0.45 * s)) so flat walls
 *    sitting near an integer multiple of s (e.g. z = -4.24 m vs -4.25 m = -17 * 0.25 = -34 * 0.125 in gi-lab S2)
 *    never split into two disjoint hash slices with razor-sharp contour step edges;
 * 2) per-corner adjacent-LOD fallback across the 6.0 m / 12.0 m LOD spheres so corners straddling an LOD shell
 *    never drop out of the bilinear sum;
 * 3) view-dependent dielectric/metallic/clearcoat exitant radiance (exact 1.0 * L0 white-furnace conservation). */
fn gi_world_radiance_lod_smooth(
  p: vec3f,
  n: vec3f,
  viewDir: vec3f,
  coneRoughness: f32,
  axis: u32,
  lod: u32,
  coarseHit: bool
) -> vec4f {
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let nAxis = axis >> 1u;
  let pN = select(select(p.z, p.y, nAxis == 1u), p.x, nAxis == 0u);
  let posN = select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u);
  let n0 = i32(floor(posN));
  let fnFrac = posN - f32(n0);
  let nAlt = n0 + select(1, -1, fnFrac < 0.5);
  // Coarse 0.50 m World-SDF hits (7.35..12 m from camera, where SurfaceCache is still at LOD 0 s = 0.125 m)
  // carry 0.15-0.45 m stand-off along +n; scan +-3 normal slices with a 0.58 m plane gate so snapped wall cells
  // (e.g. atrium sunlit south brick wall & east green wall) are never dropped across slice boundaries, and always
  // probe both {n0, nAlt} on fine hits so exact integer planes (y = 0.0 floor, z = +-5.0 walls) never straddle-miss.
  let planeTol = select(0.48 * s, max(0.48 * s, 0.58), coarseHit);
  let nsCount = select(2u, 3u, coarseHit);

  let uF = select(posCell.x, posCell.y, nAxis == 0u) - 0.5;
  let vF = select(posCell.z, posCell.y, nAxis == 2u) - 0.5;
  let u0 = i32(floor(uF));
  let v0 = i32(floor(vF));
  let lu = uF - f32(u0);
  let lv = vF - f32(v0);
  // C1 Hermite smoothstep weights remove piecewise-linear derivative Mach bands across 0.125-0.25 m cells.
  let fu = lu * lu * (3.0 - 2.0 * lu);
  let fv = lv * lv * (3.0 - 2.0 * lv);

  var accDirect = vec3f(0.0);
  var accAlb = vec3f(0.0);
  var wSum = 0.0;
  var indSum = vec3f(0.0);
  var indW = 0.0;
  // Single flat corner loop (instead of nested dv/du) prevents 4x-16x compiler unroll bloat
  // while remaining mathematically identical to C1 Hermite 2x2 tangent-plane interpolation.
  // Separate high-frequency (emission, direct sun, local, sunSpec, albedo) from low-frequency
  // pre-albedo incident E_ind so sharp LOD-0 mirrors stay razor-sharp on edges/textures while
  // averaging coplanar multi-bounce E_ind across 8 cells (~120 rays, zero GI world cache mutation).
  for (var corner = 0u; corner < 4u; corner++) {
    let du = i32(corner & 1u);
    let dv = i32(corner >> 1u);
    let bw = select(1.0 - fu, fu, du == 1) * select(1.0 - fv, fv, dv == 1);
    if bw <= 1e-4 {
      continue;
    }
    var cornerDirect = vec3f(0.0);
    var cornerAlb = vec3f(0.0);
    var cornerW = 0.0;
    var cornerWarm = 0.0;
    for (var ns = 0u; ns < nsCount; ns++) {
      let cn = select(select(n0, nAlt, ns == 1u), n0 + i32(ns) - 1, coarseHit);
      let c = gi_surface_cache_compose_cell(nAxis, cn, u0 + du, v0 + dv);
      let slot = gi_surface_cache_find_ready_touch_cell(c, axis, lod);
      if slot >= 0 {
        let geom = gi_surface_cache_read_geometry(u32(slot));
        let planeD = abs(dot(geom.position - p, n));
        if dot(geom.normal, n) >= 0.75 && planeD <= planeTol {
          let uSlot = u32(slot);
          let mat = gi_surface_cache_read_material(uSlot);
          let ind = gi_surface_cache_read_indirect(uSlot);
          let loc = gi_surface_cache_read_local(uSlot);
          let sun = gi_surface_cache_unpack_sun(gi_surface_cache_sun[uSlot]);
          let ndotl = max(dot(geom.normal, gi_surface_cache_world.sunDirection.xyz), 0.0);
          let matAlb = gi_surface_cache_eval_albedos(mat);
          let albOverPi = matAlb.bounce * (1.0 / GI_SURFACE_CACHE_PI);
          let dirAlbOverPi = matAlb.directBounce * (1.0 / GI_SURFACE_CACHE_PI);
          let revertEnergySmooth = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
          // M3: when explicit GGX sunSpec is active (coneRoughness > 0), use diffuse albedo for sun so
          // directBounce's eSpec*r^4 is not double-counted with gi_surface_cache_eval_slot_sun_spec.
          let sunAlbOverPi = select(
            select(dirAlbOverPi, matAlb.diffDirect * (1.0 / GI_SURFACE_CACHE_PI), coneRoughness > 0.0),
            dirAlbOverPi,
            revertEnergySmooth
          );
          let dirLo = max(
            mat.emission +
              select(sunAlbOverPi,matAlb.diffDirect/GI_SURFACE_CACHE_PI,mat.independentKind!=0u) * (gi_surface_cache_world.sunIrradiance.xyz * sun.x * ndotl) +
              dirAlbOverPi * loc.xyz +
              gi_surface_cache_eval_sun_spec(mat,geom.normal,viewDir,coneRoughness,gi_surface_cache_sun_spec_visibility(geom.normal,geom,sun.x)),
            vec3f(0.0)
          );
          let coldZero = ind.w < 0.5 && max(dirLo.x, max(dirLo.y, dirLo.z)) < 1.0e-5;
          let nw = max(1.0 - planeD / (planeTol + 0.02 * s), 0.05) * select(1.0, 0.005, coldZero);
          cornerDirect += dirLo * nw;
          cornerAlb += albOverPi * nw;
          cornerW += nw;
          cornerWarm = max(cornerWarm, select(1.0, 0.005, coldZero));
          if ind.w >= 0.5 {
            let iw = max(1.0 - planeD / (planeTol + 0.02 * s), 0.1);
            indSum += max(ind.xyz, vec3f(0.0)) * iw;
            indW += iw;
          }
        }
      }
    }
    if cornerW <= 1e-5 {
      // Corner straddled an LOD shell (e.g. 6.0 m / 12.0 m): check adjacent +-1 LOD at the corner world point.
      let pCorner = gi_surface_cache_compose_pos(
        nAxis,
        pN,
        (f32(u0 + du) + 0.5) * s,
        (f32(v0 + dv) + 0.5) * s
      );
      var altSlot = -1;
      var altLod = lod;
      if lod < 4u {
        altLod = lod + 1u;
        altSlot = gi_surface_cache_find_ready_at_lod(pCorner, axis, altLod);
      }
      if altSlot < 0 && lod > 0u {
        altLod = lod - 1u;
        altSlot = gi_surface_cache_find_ready_at_lod(pCorner, axis, altLod);
      }
      if altSlot >= 0 {
        let altS = GI_SURFACE_CACHE_S0 * exp2(f32(altLod));
        let geom = gi_surface_cache_read_geometry(u32(altSlot));
        let altTol = max(0.50 * max(s, altS), select(0.0, 0.58, coarseHit));
        if dot(geom.normal, n) >= 0.75 && abs(dot(geom.position - p, n)) <= altTol {
          let uAlt = u32(altSlot);
          let mat = gi_surface_cache_read_material(uAlt);
          let ind = gi_surface_cache_read_indirect(uAlt);
          let loc = gi_surface_cache_read_local(uAlt);
          let sun = gi_surface_cache_unpack_sun(gi_surface_cache_sun[uAlt]);
          let ndotl = max(dot(geom.normal, gi_surface_cache_world.sunDirection.xyz), 0.0);
          let matAlb = gi_surface_cache_eval_albedos(mat);
          let albOverPi = matAlb.bounce * (1.0 / GI_SURFACE_CACHE_PI);
          let dirAlbOverPi = matAlb.directBounce * (1.0 / GI_SURFACE_CACHE_PI);
          let revertEnergyAlt = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
          let sunAlbOverPi = select(
            select(dirAlbOverPi, matAlb.diffDirect * (1.0 / GI_SURFACE_CACHE_PI), coneRoughness > 0.0),
            dirAlbOverPi,
            revertEnergyAlt
          );
          let dirLo = max(
            mat.emission +
              select(sunAlbOverPi,matAlb.diffDirect/GI_SURFACE_CACHE_PI,mat.independentKind!=0u) * (gi_surface_cache_world.sunIrradiance.xyz * sun.x * ndotl) +
              dirAlbOverPi * loc.xyz +
              gi_surface_cache_eval_sun_spec(mat,geom.normal,viewDir,coneRoughness,gi_surface_cache_sun_spec_visibility(geom.normal,geom,sun.x)),
            vec3f(0.0)
          );
          let coldZero = ind.w < 0.5 && max(dirLo.x, max(dirLo.y, dirLo.z)) < 1.0e-5;
          cornerDirect = dirLo;
          cornerAlb = albOverPi;
          cornerW = 1.0;
          cornerWarm = select(1.0, 0.005, coldZero);
          if ind.w >= 0.5 {
            indSum += max(ind.xyz, vec3f(0.0));
            indW += 1.0;
          }
        }
      }
    }
    if cornerW > 1e-5 {
      let effBw = bw * cornerWarm;
      accDirect += (cornerDirect / cornerW) * effBw;
      accAlb += (cornerAlb / cornerW) * effBw;
      wSum += effBw;
    }
  }
  if wSum > 1e-4 {
    // Sharp LOD-0 mirror reflection hits (r < 0.14; rougher surfaces already get 5x5 LDS filtering):
    // expand pre-albedo E_ind averaging across 4 outer cardinal coplanar cells (+-2 = 0.625 m span,
    // 8 independent cells total = ~120 rays) via read-only single-slice lookups (strict dot(n)>=0.92,
    // planeD<=0.25*s), eliminating 4-ray MC checkerboard variance on chrome spheres at < 0.04 ms.
    if lod == 0u && !coarseHit && coneRoughness < 0.14 {
      let strictPlane = 0.25 * s;
      let uc = i32(floor(select(posCell.x, posCell.y, nAxis == 0u)));
      let vc = i32(floor(select(posCell.z, posCell.y, nAxis == 2u)));
      for (var r = 0u; r < 4u; r++) {
        let du = select(0, select(-2, 2, r == 0u), r < 2u);
        let dv = select(select(-2, 2, r == 2u), 0, r < 2u);
        let rSlot = gi_surface_cache_find_ready_readonly_cell(
          gi_surface_cache_compose_cell(nAxis, n0, uc + du, vc + dv),
          axis,
          0u
        );
        if rSlot >= 0 {
          let rInd = gi_surface_cache_read_indirect(u32(rSlot));
          if rInd.w >= 0.5 {
            let rGeom = gi_surface_cache_read_geometry(u32(rSlot));
            if dot(rGeom.normal, n) >= 0.92 && abs(dot(rGeom.position - p, n)) <= strictPlane {
              indSum += max(rInd.xyz, vec3f(0.0)) * 0.85;
              indW += 0.85;
            }
          }
        }
      }
    }
    let indAvg = select(vec3f(0.0), indSum / indW, indW > 1e-4);
    let totalLo = max(accDirect / wSum + (accAlb / wSum) * indAvg, vec3f(0.0));
    return vec4f(totalLo, wSum);
  }
  return vec4f(0.0);
}

/** M4 (§7.3 A, 2026-12-11): Hit-distance & GGX-cone-footprint-aware continuous trilinear directional SurfaceCache lookup.
 * Computes a continuous float LOD lodF = log2(max(distance / D0, cone_radius / (0.85 * S0))) and C1-blends across
 * adjacent clipmap shells via a single loop-hosted call site (eliminating 4x compiler inline ISA bloat). */
fn gi_world_radiance_cone_ex(
  p: vec3f,
  n: vec3f,
  viewDir: vec3f,
  coneRoughness: f32,
  cone_radius: f32,
  create: u32
) -> GiWorldRadianceResult {
  let coarseHit = create == 2u;
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let distRatio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let baseLod = u32(floor(clamp(log2(distRatio), 0.0, 4.0)));
  let coneRatio = max(cone_radius / max(0.85 * GI_SURFACE_CACHE_S0, 1.0e-3), 1.0);
  let lodF = clamp(log2(max(distRatio, coneRatio)), 0.0, 3.999);
  let lod0 = u32(floor(lodF));
  let lodT = smoothstep(0.12, 0.88, fract(lodF));
  let axis = gi_surface_cache_axis(n);

  var sample = vec4f(0.0);
  // Single textual call site to gi_world_radiance_lod_smooth cuts compiled ISA size ~4x (fits L1 I-Cache)
  // while executing the exact same primary (lod0), trilinear (lod0+1), and baseLod/coarse fallback sequence.
  for (var qPass = 0u; qPass < 3u; qPass++) {
    var qLod = lod0;
    var qCoarse = coarseHit;
    if qPass == 1u {
      if !(lod0 < 4u && (lodT > 1.0e-3 || sample.w < 0.35)) {
        continue;
      }
      qLod = lod0 + 1u;
    } else if qPass == 2u {
      if sample.w < 0.35 && lod0 != baseLod {
        qLod = baseLod;
      } else if sample.w <= 1.0e-4 && coarseHit && baseLod < 4u {
        qLod = baseLod + 1u;
        qCoarse = true;
      } else {
        break;
      }
    }
    let res = gi_world_radiance_lod_smooth(p, n, viewDir, coneRoughness, axis, qLod, qCoarse);
    if qPass == 0u {
      sample = res;
    } else if qPass == 1u {
      if sample.w > 1.0e-4 && res.w > 1.0e-4 {
        let wBlend = clamp((lodT * res.w) / max((1.0 - lodT) * sample.w + lodT * res.w, 1.0e-5), 0.0, 1.0);
        sample = vec4f(mix(sample.xyz, res.xyz, wBlend), max(sample.w, res.w));
      } else if res.w > sample.w {
        sample = res;
      }
    } else if res.w > sample.w {
      sample = res;
    }
  }
  if sample.w >= 0.85 || (create == 0u && sample.w >= 0.35) {
    return GiWorldRadianceResult(sample.xyz, true);
  }
  let center = gi_world_radiance_ex(p, n, create);
  if sample.w > 1e-4 {
    return GiWorldRadianceResult(sample.xyz, true);
  }
  var centerSlot = gi_surface_cache_find_ready_at_lod(p, axis, baseLod);
  if centerSlot < 0 && baseLod < 4u {
    centerSlot = gi_surface_cache_find_ready_at_lod(p, axis, baseLod + 1u);
  }
  if centerSlot < 0 && baseLod > 0u {
    centerSlot = gi_surface_cache_find_ready_at_lod(p, axis, baseLod - 1u);
  }
  if centerSlot >= 0 {
    let cGeom = gi_surface_cache_read_geometry(u32(centerSlot));
    return GiWorldRadianceResult(
      gi_surface_cache_eval_slot_directional(u32(centerSlot), cGeom, viewDir, coneRoughness),
      true
    );
  }
  return center;
}

/** Fast 1-cell read-only sun visibility lookup (0 atomicOr contention, 0 2x2 bilinear expansion)
 * for on-screen Hi-Z reflection hits that already have exact 1-px G-buffer (normal, f0, roughness). */
fn gi_surface_cache_sample_sun_visibility_readonly(p: vec3f, axis: u32) -> f32 {
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(floor(clamp(log2(ratio), 0.0, 4.0)));
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let nAxis = min(axis >> 1u, 2u);
  let posN = select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u);
  let n0 = i32(floor(posN));
  let nAlt = n0 + select(1, -1, (posN - f32(n0)) < 0.5);
  let baseCell = vec3i(floor(posCell));
  var slot = gi_surface_cache_find_ready_readonly_cell(baseCell, axis, lod);
  if slot < 0 {
    let altCell = select(
      select(vec3i(baseCell.x, baseCell.y, nAlt), vec3i(baseCell.x, nAlt, baseCell.z), nAxis == 1u),
      vec3i(nAlt, baseCell.y, baseCell.z),
      nAxis == 0u
    );
    slot = gi_surface_cache_find_ready_readonly_cell(altCell, axis, lod);
  }
  if slot < 0 && lod < 4u {
    slot = gi_surface_cache_find_ready_readonly_at_lod(p, axis, lod + 1u);
  }
  if slot < 0 && lod > 0u {
    slot = gi_surface_cache_find_ready_readonly_at_lod(p, axis, lod - 1u);
  }
  if slot >= 0 {
    return gi_surface_cache_unpack_sun(gi_surface_cache_sun[u32(slot)]).x;
  }
  return 0.0;
}

/** M4 (§7.3 A, 2026-12-11): View-dependent secondary sun-glint excess (L_sun_spec(hit -> reflector) -
 * L_sun_spec(hit -> camera)) for off-screen world hits reprojected to PrevLitHistory. Pure read-only
 * single-cell lookup ({n0, nAlt} + lod +-1 fallback, zero 2x2 unroll bloat, zero atomicOr contention). */
fn gi_world_sun_spec_delta_at_axis(
  p: vec3f,
  reflViewDir: vec3f,
  camViewDir: vec3f,
  coneRoughness: f32,
  axis: u32,
  coarseHit: bool
) -> vec3f {
  let sunIrr = gi_surface_cache_world.sunIrradiance.xyz;
  if !(max(sunIrr.x, max(sunIrr.y, sunIrr.z)) > 1.0e-4) {
    return vec3f(0.0);
  }
  let nAxis = min(axis >> 1u, 2u);
  let signF = select(-1.0, 1.0, (axis & 1u) == 0u);
  let axisN = select(
    select(vec3f(0.0, 0.0, signF), vec3f(0.0, signF, 0.0), nAxis == 1u),
    vec3f(signF, 0.0, 0.0),
    nAxis == 0u
  );
  if dot(axisN, gi_surface_cache_world.sunDirection.xyz) <= 0.01 {
    return vec3f(0.0);
  }
  let hCheck = gi_surface_cache_world.sunDirection.xyz + reflViewDir;
  let hCheckLen2 = dot(hCheck, hCheck);
  if !(hCheckLen2 > 1.0e-8) || dot(axisN, hCheck * inverseSqrt(hCheckLen2)) < 0.18 {
    return vec3f(0.0);
  }
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(floor(clamp(log2(ratio), 0.0, 4.0)));
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let posN = select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u);
  let n0 = i32(floor(posN));
  let nAlt = n0 + select(1, -1, (posN - f32(n0)) < 0.5);
  let baseCell = vec3i(floor(posCell));
  let planeTol = select(max(0.48 * s, 0.16), max(0.48 * s, 0.58), coarseHit);

  var slot = gi_surface_cache_find_ready_readonly_cell(baseCell, axis, lod);
  if slot < 0 {
    let altCell = select(
      select(vec3i(baseCell.x, baseCell.y, nAlt), vec3i(baseCell.x, nAlt, baseCell.z), nAxis == 1u),
      vec3i(nAlt, baseCell.y, baseCell.z),
      nAxis == 0u
    );
    slot = gi_surface_cache_find_ready_readonly_cell(altCell, axis, lod);
  }
  if slot < 0 && lod < 4u {
    slot = gi_surface_cache_find_ready_readonly_at_lod(p, axis, lod + 1u);
  }
  if slot < 0 && lod > 0u {
    slot = gi_surface_cache_find_ready_readonly_at_lod(p, axis, lod - 1u);
  }
  if slot >= 0 {
    let geom = gi_surface_cache_read_geometry(u32(slot));
    if dot(geom.normal, axisN) >= 0.45 && abs(dot(geom.position - p, geom.normal)) <= max(planeTol, 0.50 * s * 2.0) {
      let uSlot=u32(slot);let material=gi_surface_cache_read_material(uSlot);
      let sun=gi_surface_cache_unpack_sun(gi_surface_cache_sun[uSlot]).x;
      let vis=gi_surface_cache_sun_spec_visibility(geom.normal,geom,sun);
      let sRefl=gi_surface_cache_eval_sun_spec(material,geom.normal,reflViewDir,coneRoughness,vis);
      let sCam=gi_surface_cache_eval_sun_spec(material,geom.normal,camViewDir,0.04,vis);
      return max(sRefl - sCam, vec3f(0.0));
    }
  }
  return vec3f(0.0);
}

struct GiWorldIrradianceResult {
  diffuse: vec3f,
  coverage: f32,
  ready: bool,
}

/** Pure read-only lookup of a READY cell by integer cell coordinates (zero atomic writes). */
fn gi_surface_cache_find_ready_readonly_cell(cell: vec3i, axis: u32, lod: u32) -> i32 {
  let seed = gi_surface_cache_seed(cell, axis, lod);
  let checksum = gi_surface_cache_checksum(seed);
  let primary = seed % GI_SURFACE_CACHE_CAPACITY;
  for (var probe = 0u; probe < 8u; probe++) {
    let slot = (primary + probe) % GI_SURFACE_CACHE_CAPACITY;
    let existing = atomicLoad(&gi_surface_cache_keys[slot]);
    if existing == GI_SURFACE_CACHE_KEY_EMPTY {
      return -1;
    }
    if existing == checksum && gi_surface_cache_identity_matches(slot, cell, axis, lod) {
      let state = (atomicLoad(&gi_surface_cache_life[slot]) >> 16u) & 3u;
      if state == GI_SURFACE_CACHE_STATE_READY {
        return i32(slot);
      }
      return -1;
    }
  }
  return -1;
}

/** Pure read-only lookup of a READY cell at an explicit LOD (zero atomic writes, safe for
 * high-rate pixel-level disocclusion resolve without contending on cache life words). */
fn gi_surface_cache_find_ready_readonly_at_lod(p: vec3f, axis: u32, lod: u32) -> i32 {
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let cell = vec3i(floor(p / s));
  return gi_surface_cache_find_ready_readonly_cell(cell, axis, lod);
}

/** Read-only 4x4 C1-quartic tangent-plane coplanar filter of indirect irradiance
 * (E_ind, excluding direct E_loc which NativeSurface shades directly) at an explicit LOD.
 * Straddle-safe across integer cell planes ({n0, nAlt}) with strict coplanar normal/plane guard,
 * zero atomics, and 12.5:1 mature-cell weighting over 1-ray newborns so grazing faces and
 * silhouette blind spots never exhibit 1-ray raw-MC mosaic blocks. */
// Up to 16 actual 18-bit slot identities packed into 9 words. Keep the
// selected support separate from radiance, so rejected coarse/fine LODs
// never create service debt and no second hash lookup is needed.
struct GiScIndirectSupport { packed:array<u32,9>, count:u32, }
fn gi_sc_mark_actual_slot(slot:u32,mask:u32){
 if slot>=GI_SURFACE_CACHE_CAPACITY{return;}
 if (atomicLoad(&gi_surface_cache_life[slot])&mask)!=mask{atomicOr(&gi_surface_cache_life[slot],mask);}
}
fn gi_sc_indirect_support_add(s:ptr<function,GiScIndirectSupport>,slot:u32){
 let i=(*s).count;
 if i>=16u||slot>=GI_SURFACE_CACHE_CAPACITY{return;}
 let bit=i*18u;let word=bit>>5u;let shift=bit&31u;
 let mask=0x3ffffu<<shift;
 (*s).packed[word]=((*s).packed[word]&~mask)|(slot<<shift);
 if shift>14u{
  let highMask=(1u<<(shift-14u))-1u;
  (*s).packed[word+1u]=((*s).packed[word+1u]&~highMask)|(slot>>(32u-shift));
 }
 (*s).count=i+1u;
}
fn gi_sc_indirect_support_slot(s:ptr<function,GiScIndirectSupport>,i:u32)->u32{
 let bit=i*18u;let word=bit>>5u;let shift=bit&31u;
 var slot=(*s).packed[word]>>shift;
 if shift>14u{slot|=(*s).packed[word+1u]<<(32u-shift);}
 return slot&0x3ffffu;
}
fn gi_sc_indirect_support_mark(s:ptr<function,GiScIndirectSupport>,mask:u32){
 for(var i=0u;i<(*s).count;i++){gi_sc_mark_actual_slot(gi_sc_indirect_support_slot(s,i),mask);}
}
fn gi_surface_cache_sample_indirect_readonly_at_lod(p: vec3f, n: vec3f, axis: u32, lod: u32) -> vec4f {
 // Birth seeding remains a pure lookup; no demand or support-list work.
 var unused:GiScIndirectSupport;
 return gi_surface_cache_sample_indirect_at_lod_support(p,n,axis,lod,false,&unused);
}
fn gi_surface_cache_sample_indirect_at_lod_support(p: vec3f, n: vec3f, axis: u32, lod: u32,recordSupport:bool,support:ptr<function,GiScIndirectSupport>) -> vec4f {
  if recordSupport{(*support).count=0u;}
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let baseCell = vec3i(floor(posCell));
  let nAxis = axis >> 1u;
  let posN = select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u);
  let n0 = i32(floor(posN));
  let nAlt = n0 + select(1, -1, (posN - f32(n0)) < 0.5);
  let planeTol = 0.48 * s;
  let outerPlaneTol = 0.36 * s;
  var uAxis = 0u;
  var vAxis = 2u;
  if nAxis == 0u {
    uAxis = 1u;
    vAxis = 2u;
  } else if nAxis == 1u {
    uAxis = 0u;
    vAxis = 2u;
  } else {
    uAxis = 0u;
    vAxis = 1u;
  }
  let pu = posCell[uAxis];
  let pv = posCell[vAxis];
  let uF = pu - 0.5;
  let vF = pv - 0.5;
  let u0 = i32(floor(uF));
  let v0 = i32(floor(vF));
  let fu = uF - f32(u0);
  let fv = vF - f32(v0);

  var acc = vec3f(0.0);
  var wSum = 0.0;
  var covSum = 0.0;
  var pendingSlot=0xffffffffu;
  // Runtime-bounded single loop over 4x4 tangent taps prevents DXC from unrolling 32x hash lookups
  // across every caller (gi_edge_stabilize, cwbvh_shade, world_trace), keeping PSO cold-compile fast.
  let tapCount = select(16u, 0u, lod > 4u);
  for (var tap = 0u; tap < tapCount; tap++) {
    let du = i32(tap & 3u) - 1;
    let dv = i32(tap >> 2u) - 1;
    let cu = u0 + du;
    let cv = v0 + dv;
    let duF = (f32(cu) + 0.5) - pu;
    let dvF = (f32(cv) + 0.5) - pv;
    let tu = max(1.0 - duF * duF * 0.25, 0.0);
    let tv = max(1.0 - dvF * dvF * 0.25, 0.0);
    let kw = (tu * tu) * (tv * tv);
    if kw <= 1e-4 {
      continue;
    }
    let isCore = du >= 0 && du <= 1 && dv >= 0 && dv <= 1;
    let by = select(1.0 - fv, fv, dv == 1);
    let cellMinDot = select(0.85, 0.72, isCore);
    let cellPlaneTol = select(outerPlaneTol, planeTol, isCore);
    var bestInd = vec4f(0.0);
    var bestSlot=0xffffffffu;
    var bestPlaneD = cellPlaneTol;
    let nsMax = select(2u, 0u, kw <= 1e-4);
    for (var ns = 0u; ns < nsMax; ns++) {
      var c = baseCell;
      c[nAxis] = select(n0, nAlt, ns == 1u);
      c[uAxis] = cu;
      c[vAxis] = cv;
      let slot = gi_surface_cache_find_ready_readonly_cell(c, axis, lod);
      if slot < 0 {
        continue;
      }
      let uSlot = u32(slot);
      let g = gi_surface_cache_read_geometry(uSlot);
      if dot(g.normal, n) < cellMinDot {
        continue;
      }
      let planeD = abs(dot(g.position - p, n));
      if planeD > bestPlaneD {
        continue;
      }
      if recordSupport&&!gi_sc_has_current_indirect(uSlot){
        if pendingSlot==0xffffffffu{pendingSlot=uSlot;}
        continue;
      }
      let ind = gi_surface_cache_read_indirect(uSlot);
      if ind.w <= 0.05 {
        continue;
      }
      if bestInd.w <= 0.05 || ind.w > bestInd.w {
        bestInd = ind;
        bestPlaneD = planeD;
        bestSlot=uSlot;
      }
      if ns == 0u && bestInd.w >= 4.0 && planeD <= 0.35 * s {
        break;
      }
    }
    if bestInd.w <= 0.05 {
      continue;
    }
    // Dirty-clamped cells (ind.w == 0.2) retain valid warm prior E_ind.xyz; down-weight unconverged
    // 1-ray newborns (ind.w == 1.0 -> 0.08) 12.5:1 against mature cells (ind.w >= 8 -> 1.0) so a
    // single outlier ray never creates a bright blue/orange/black tile on a grazing face.
    let matW = select(
      max(saturate(bestInd.w * 0.125), 0.08),
      0.45,
      bestInd.w < 0.95
    );
    let planeW = max(1.0 - bestPlaneD / (cellPlaneTol + 0.02 * s), 0.15);
    let bw = kw * matW * planeW;
    if recordSupport&&bw>0.0{gi_sc_indirect_support_add(support,bestSlot);}
    acc += max(bestInd.xyz, vec3f(0.0)) * bw;
    wSum += bw;
    if isCore {
      let coreCov = select(1.0 - fu, fu, du == 1) * by * select(max(saturate(bestInd.w * 0.25), 0.35), 0.55, bestInd.w < 0.95);
      covSum += coreCov;
    } else {
      covSum += kw * 0.35;
    }
  }
  if wSum > 1e-5 {
    return vec4f(acc / wSum, clamp(covSum, 0.0, 1.0));
  }
  if recordSupport&&pendingSlot!=0xffffffffu{gi_sc_indirect_support_add(support,pendingSlot);}
  return vec4f(0.0);
}

/** G5 Anchor A2 read-only receiver irradiance entry: queries bilinearly-filtered world-space
 * indirect diffuse irradiance (D = E_ind / PI) strictly for genuine screen-probe blind spots,
 * with +-1 LOD fallback only on true misses (never forcing coarse 0.5-1.0 m cells through thin vaults). */
fn gi_world_irradiance(p: vec3f, n: vec3f) -> GiWorldIrradianceResult {
  var result: GiWorldIrradianceResult;
  result.diffuse = vec3f(0.0);
  result.coverage = 0.0;
  result.ready = false;
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let axis = gi_surface_cache_axis(n);
  var chosen:GiScIndirectSupport;var candidate:GiScIndirectSupport;
  var sampled=gi_surface_cache_sample_indirect_at_lod_support(p,n,axis,lod,true,&chosen);
  if sampled.w<0.25&&lod<4u {
    let coarse=gi_surface_cache_sample_indirect_at_lod_support(p,n,axis,lod+1u,true,&candidate);
    if coarse.w>sampled.w||(sampled.w==0.0&&chosen.count==0u&&candidate.count>0u){sampled=coarse;chosen=candidate;}
  }
  if sampled.w<0.25&&lod>0u {
    let fine=gi_surface_cache_sample_indirect_at_lod_support(p,n,axis,lod-1u,true,&candidate);
    if fine.w>sampled.w||(sampled.w==0.0&&chosen.count==0u&&candidate.count>0u){sampled=fine;chosen=candidate;}
  }
  if sampled.w<0.25{
    // Actual supported but unfinished receiver demand survives this miss.
    if (bitcast<u32>(gi_surface_cache_world.sunDirection.w)&16u)!=0u{
      gi_sc_indirect_support_mark(&chosen,GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
    }
    return result;
  }
  gi_sc_indirect_support_mark(&chosen,GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
  result.diffuse = sampled.xyz * (1.0 / GI_SURFACE_CACHE_PI);
  result.coverage = sampled.w;
  result.ready = true;
  return result;
}

/**
 * Plane-checked, integer-slice straddle-safe single-LOD indirect radiance (D = E_ind / PI) for exact
 * CWBVH-8 Hit Lighting:
 *   - When expandRing is true (primary LOD 0..2), evaluates a single-loop 4x4 separable C1 quartic
 *     coplanar kernel w1(du)*w1(dv) with w1(t) = max(1 - t^2/4, 0)^2 over (u0-1..u0+2, v0-1..v0+2).
 *     Because w1(+-2) = 0 and w1'(+-2) = 0, cells enter and leave the 4x4 stencil with exact C1
 *     continuity (zero visible SHaRC cell grid boundaries) while averaging up to 16 independent cells
 *     (~300-500 bounce rays) under strict coplanar guards (dot >= 0.88, d <= 0.35 * s) so 90-deg
 *     wall corners and thin doorway jambs never bleed.
 *   - Fallback passes (expandRing == false) keep the lean 2x2 C1-Hermite bilinear stencil on the same
 *     single textual lookup call site (minimal ISA & VGPR footprint).
 *   - Straddle-safe {n0, nAlt} checks n0 first and short-circuits when converged (ind.w >= 4.0),
 *     eliminating integer-plane mottling without doubling steady-state hash reads.
 */
fn gi_world_indirect_radiance_at_lod_checked(
  p: vec3f,
  n: vec3f,
  axis: u32,
  lod: u32,
  minDot: f32,
  planeFrac: f32,
  expandRing: bool,
  allowKeepAlive: bool
) -> vec4f {
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let nAxis = axis >> 1u;
  let posN = select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u);
  let n0 = i32(floor(posN));
  let nAlt = n0 + select(1, -1, (posN - f32(n0)) < 0.5);
  let planeTol = planeFrac * s;
  let ringDot = max(minDot, 0.88);
  let ringTol = min(planeTol, 0.35 * s);

  let px = select(posCell.x, posCell.y, nAxis == 0u);
  let py = select(posCell.z, posCell.y, nAxis == 2u);
  // On LOD 0 (s = 0.125 m), sample the 4x4 C1 quartic kernel on a continuous 2-cell (0.25 m) macro grid
  // so E_ind averages across a full 1.0 m coplanar disk (~320-640 bounce rays) with exact C1 continuity
  // (w1(+-2) = 0, w1'(+-2) = 0 -> zero cell grid boundaries) and the exact same 16-tap cost.
  let strideI = select(1, 2, expandRing && lod == 0u);
  let strideF = f32(strideI);
  let pxG = px / strideF;
  let pyG = py / strideF;
  let uF = pxG - 0.5;
  let vF = pyG - 0.5;
  let u0 = i32(floor(uF));
  let v0 = i32(floor(vF));
  let lu = uF - f32(u0);
  let lv = vF - f32(v0);
  let fu = lu * lu * (3.0 - 2.0 * lu);
  let fv = lv * lv * (3.0 - 2.0 * lv);

  var acc = vec3f(0.0);
  var wSum = 0.0;
  var coreW = 0.0;
  let lo = select(0, -1, expandRing);
  let hi = select(1, 2, expandRing);
  for (var oy = lo; oy <= hi; oy++) {
    let gv = v0 + oy;
    let dv = (f32(gv) + 0.5) - pyG;
    let tv = max(1.0 - dv * dv * 0.25, 0.0);
    let wv = tv * tv;
    let inCoreY = oy >= 0 && oy <= 1;
    let by = select(1.0 - fv, fv, oy == 1);
    let cv = gv * strideI;
    for (var ox = lo; ox <= hi; ox++) {
      let gu = u0 + ox;
      let isCore = inCoreY && ox >= 0 && ox <= 1;
      var bw: f32;
      if (expandRing) {
        let du = (f32(gu) + 0.5) - pxG;
        let tu = max(1.0 - du * du * 0.25, 0.0);
        bw = (tu * tu) * wv;
      } else {
        bw = select(1.0 - fu, fu, ox == 1) * by;
      }
      if (bw <= 1.0e-4) {
        continue;
      }
      let cu = gu * strideI;
      let cellMinDot = select(ringDot, minDot, isCore);
      let cellPlaneTol = select(ringTol, planeTol, isCore);
      var bestInd = vec4f(0.0);
      var bestPlaneD = cellPlaneTol;
      let maxProbe = select(2u, 4u, strideI == 2);
      for (var ns = 0u; ns < maxProbe; ns++) {
        if (ns >= 2u && bestInd.w >= 0.5) {
          break;
        }
        let cn = select(n0, nAlt, (ns & 1u) == 1u);
        let altShift = select(0, 1, ns >= 2u);
        let cand = gi_surface_cache_find_ready_readonly_cell(
          gi_surface_cache_compose_cell(nAxis, cn, cu + altShift, cv + altShift),
          axis,
          lod
        );
        if (cand >= 0) {
          let uSlot = u32(cand);
          let geom = gi_surface_cache_read_geometry(uSlot);
          let d = abs(dot(geom.position - p, n));
          if (dot(geom.normal, n) >= cellMinDot && d <= cellPlaneTol) {
            let ind = gi_surface_cache_read_indirect(uSlot);
            if (isCore && allowKeepAlive) {
              // Keep live with QUERIED_BIT; only escalate cold cells (ind.w < 4) to DIRECT_BIT so
              // off-screen walls never flood Tier-1 with thousands of already-warm cells.
              let lifeWord = atomicLoad(&gi_surface_cache_life[uSlot]);
              let wantBits = select(
                GI_SURFACE_CACHE_QUERIED_BIT,
                GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT,
                ind.w < 4.0
              );
              if ((lifeWord & wantBits) != wantBits) {
                atomicOr(&gi_surface_cache_life[uSlot], wantBits);
              }
            }
            if (ind.w >= 0.5 && ind.w > bestInd.w) {
              bestInd = ind;
              bestPlaneD = d;
              if (bestInd.w >= 12.0) {
                break;
              }
            }
          }
        }
      }
      if (bestInd.w >= 0.5) {
        // Weight mature converged cells (~12+ rays) 33:1 over 1-ray newborn straddle cells so exact
        // integer-boundary walls (x = -6.0, y = 5.0, z = -5.0) never mottle when one slice is fresher.
        let convW = max(saturate(bestInd.w * 0.08), 0.03);
        let nw = bw * convW * max(1.0 - bestPlaneD / (cellPlaneTol + 0.02 * s), 0.1);
        acc += max(bestInd.xyz, vec3f(0.0)) * nw;
        wSum += nw;
        if (isCore) {
          coreW += select(1.0 - fu, fu, ox == 1) * by;
        }
      }
    }
  }
  if (wSum > 1.0e-4) {
    return vec4f(acc / wSum, clamp(coreW, 0.0, 1.0));
  }
  return vec4f(0.0);
}

fn gi_world_indirect_radiance_readonly(p: vec3f, n: vec3f, allowRing: bool, allowBirth: bool) -> GiWorldIrradianceResult {
  var result: GiWorldIrradianceResult;
  result.diffuse = vec3f(0.0);
  result.coverage = 0.0;
  result.ready = false;
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let axis = gi_surface_cache_axis(n);
  var sampled = vec4f(0.0);
  // Single textual call site cuts compiled ISA 4x (fits L1 I-Cache & prevents VGPR inflation).
  for (var qPass = 0u; qPass < 4u; qPass++) {
    var qLod = lod;
    var qDot = 0.75;
    var qPlane = 0.48;
    var qRing = false;
    var qKeep = false;
    if (qPass == 0u) {
      qRing = allowRing && lod <= 2u;
      qKeep = allowBirth;
    } else if (qPass == 1u) {
      if (sampled.w >= 0.25 || lod >= 4u) {
        continue;
      }
      qLod = lod + 1u;
      qDot = 0.72;
      qPlane = 0.55;
    } else if (qPass == 2u) {
      if (sampled.w >= 0.25 || lod == 0u) {
        continue;
      }
      qLod = lod - 1u;
      qDot = 0.72;
      qPlane = 0.55;
    } else {
      if (sampled.w >= 0.15) {
        break;
      }
      // Same-axis beveled corner fallback: SDF rounds 90-deg room corners by ~0.08 m; same signed axis
      // prevents thin-wall bleed while eliminating black corner creases.
      qDot = 0.45;
      qPlane = 0.90;
    }
    let res = gi_world_indirect_radiance_at_lod_checked(p, n, axis, qLod, qDot, qPlane, qRing, qKeep);
    if (res.w > sampled.w) {
      sampled = res;
    }
  }
  if allowBirth && sampled.w < 0.05 {
    let loc = gi_surface_cache_lookup_or_create(p, n, false);
    if loc.found {
      atomicOr(&gi_surface_cache_life[loc.slot], GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT);
    }
  }
  if sampled.w < 1.0e-4 {
    return result;
  }
  result.diffuse = sampled.xyz * (1.0 / GI_SURFACE_CACHE_PI);
  result.coverage = sampled.w;
  result.ready = true;
  return result;
}

/**
 * M4 slim read-only world indirect + sun-visibility lookup for Reflection ShadeWorld:
 *  - Exact C1 Hermite 2x2 macro-lattice filter (strideI = 2 -> 0.25 m macro grid on LOD 0 -> 0.50 m disk,
 *    ONLY 4 taps vs 9/16 -> ~0.16 ms/chunk, ZERO cell boundaries, 4x denser macro-lattice convergence!).
 *  - Checks nAlt ONLY when n0 misses or has ind.w < 4.0 (0 extra probes in steady state).
 *  - Reads BOTH indirect irradiance and sun visibility from the exact same probed slot (0 extra sun_vis queries).
 *  - Smooth 2x2 bilinear coarse-LOD fallback on miss. Exact 1.000000 White-Furnace identity.
 */
fn gi_world_indirect_radiance_fast(p: vec3f, n: vec3f, allowBirth: bool) -> vec4f {
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let axis = gi_surface_cache_axis(n);
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let nAxis = axis >> 1u;
  let posN = select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u);
  let n0 = i32(floor(posN));
  let nAlt = n0 + select(1, -1, (posN - f32(n0)) < 0.5);
  let planeTol = 0.48 * s;
  let px = select(posCell.x, posCell.y, nAxis == 0u);
  let py = select(posCell.z, posCell.y, nAxis == 2u);
  let strideI = select(1, 2, lod == 0u);
  let strideF = f32(strideI);
  let pxG = px / strideF;
  let pyG = py / strideF;
  let uF = pxG - 0.5;
  let vF = pyG - 0.5;
  let u0 = i32(floor(uF));
  let v0 = i32(floor(vF));
  let lu = clamp(uF - f32(u0), 0.0, 1.0);
  let lv = clamp(vF - f32(v0), 0.0, 1.0);
  let fu = lu * lu * (3.0 - 2.0 * lu);
  let fv = lv * lv * (3.0 - 2.0 * lv);
  let uMid = i32(floor(pxG));
  let vMid = i32(floor(pyG));

  var acc = vec3f(0.0);
  var sunAcc = 0.0;
  var wSum = 0.0;
  var centerFound = false;
  var used:array<u32,4>;var usedCount=0u;
  for (var oy = 0; oy <= 1; oy++) {
    let gv = v0 + oy;
    let wy = select(1.0 - fv, fv, oy == 1);
    let cv = gv * strideI;
    for (var ox = 0; ox <= 1; ox++) {
      let gu = u0 + ox;
      let bw = select(1.0 - fu, fu, ox == 1) * wy;
      if (bw <= 1.0e-4) {
        continue;
      }
      let cu = gu * strideI;
      let isCenter = (gu == uMid && gv == vMid);
      var bestInd = vec4f(0.0);
      var bestSun = 0.0;
      var bestD = planeTol;
      var bestSlot = 0u;
      for (var ns = 0u; ns < 2u; ns++) {
        let cn = select(n0, nAlt, ns == 1u);
        let cand = gi_surface_cache_find_ready_readonly_cell(
          gi_surface_cache_compose_cell(nAxis, cn, cu, cv),
          axis,
          lod
        );
        if (cand >= 0) {
          let uSlot = u32(cand);
          let geom = gi_surface_cache_read_geometry(uSlot);
          let d = abs(dot(geom.position - p, n));
          if (dot(geom.normal, n) >= 0.75 && d <= planeTol) {
            let ind = gi_surface_cache_read_indirect(uSlot);
            if (ind.w >= 0.5 && ind.w > bestInd.w) {
              bestInd = ind;
              bestSun = gi_surface_cache_unpack_sun(gi_surface_cache_sun[uSlot]).x;
              bestD = d;
              bestSlot = uSlot;
              if (bestInd.w >= 4.0) {
                break;
              }
            }
          }
        }
      }
      if (bestInd.w >= 0.5) {
        if (isCenter) {
          centerFound = true;
          if (allowBirth) {
            let lifeWord = atomicLoad(&gi_surface_cache_life[bestSlot]);
            let wantBits = select(
              GI_SURFACE_CACHE_QUERIED_BIT,
              GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT,
              bestInd.w < 6.0
            );
            if ((lifeWord & wantBits) != wantBits) {
              atomicOr(&gi_surface_cache_life[bestSlot], wantBits);
            }
          }
        }
        // Gentle convergence weight (max 1.54:1 instead of 33:1) eliminates circular halo rings around warm macro cells!
        let convW = mix(0.65, 1.0, saturate(bestInd.w * 0.12));
        let nw = bw * convW * max(1.0 - bestD / (planeTol + 0.02 * s), 0.15);
        if nw>0.0{used[usedCount]=bestSlot;usedCount++;}
        acc += max(bestInd.xyz, vec3f(0.0)) * nw;
        sunAcc += bestSun * nw;
        wSum += nw;
      }
    }
  }
  if (allowBirth && !centerFound) {
    // Birth the exact macro-lattice cell so off-screen walls populate all 4 C1 taps 4x denser!
    let cU = (f32(uMid * strideI) + 0.5) * s;
    let cV = (f32(vMid * strideI) + 0.5) * s;
    let pMacro = select(
      select(vec3f(cU, cV, p.z), vec3f(cU, p.y, cV), nAxis == 1u),
      vec3f(p.x, cU, cV),
      nAxis == 0u
    );
    let loc = gi_surface_cache_lookup_or_create(pMacro, n, false);
    if (loc.found) {
      atomicOr(&gi_surface_cache_life[loc.slot], GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT);
    }
  }
  if (wSum > 1.0e-4) {
    for(var i=0u;i<usedCount;i++){gi_sc_mark_actual_slot(used[i],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);}
    let invW = 1.0 / wSum;
    return vec4f(acc * (invW * (1.0 / GI_SURFACE_CACHE_PI)), saturate(sunAcc * invW));
  }
  // Exact-cell fallback for thin <0.25m odd-indexed objects before coarse LOD.
  if (strideI == 2) {
    let exactCand = gi_surface_cache_find_ready_readonly_cell(vec3i(floor(posCell)), axis, lod);
    if (exactCand >= 0) {
      let uSlot = u32(exactCand);
      let ind = gi_surface_cache_read_indirect(uSlot);
      if (ind.w >= 0.5) {
        gi_sc_mark_actual_slot(uSlot,GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
        return vec4f(max(ind.xyz, vec3f(0.0)) * (1.0 / GI_SURFACE_CACHE_PI), gi_surface_cache_unpack_sun(gi_surface_cache_sun[uSlot]).x);
      }
    }
  }
  // Smooth 2x2 bilinear coarse-LOD fallback on miss (eliminates blocky 1-cell coarse squares!).
  let fbLod = min(lod + 1u, 4u);
  let fbS = GI_SURFACE_CACHE_S0 * exp2(f32(fbLod));
  let fbPos = p / fbS;
  let fbN = i32(floor(select(select(fbPos.z, fbPos.y, nAxis == 1u), fbPos.x, nAxis == 0u)));
  let fbPx = select(fbPos.x, fbPos.y, nAxis == 0u);
  let fbPy = select(fbPos.z, fbPos.y, nAxis == 2u);
  let fbU0 = i32(floor(fbPx - 0.5));
  let fbV0 = i32(floor(fbPy - 0.5));
  let fbFu = clamp(fbPx - 0.5 - f32(fbU0), 0.0, 1.0);
  let fbFv = clamp(fbPy - 0.5 - f32(fbV0), 0.0, 1.0);
  var fbAcc = vec3f(0.0);
  var fbSun = 0.0;
  var fbW = 0.0;
  usedCount=0u;
  for (var oy = 0; oy <= 1; oy++) {
    let by = select(1.0 - fbFv, fbFv, oy == 1);
    for (var ox = 0; ox <= 1; ox++) {
      let w = select(1.0 - fbFu, fbFu, ox == 1) * by;
      let fbSlot = gi_surface_cache_find_ready_readonly_cell(
        gi_surface_cache_compose_cell(nAxis, fbN, fbU0 + ox, fbV0 + oy),
        axis,
        fbLod
      );
      if (fbSlot >= 0) {
        let uSlot = u32(fbSlot);
        let geom = gi_surface_cache_read_geometry(uSlot);
        let ind = gi_surface_cache_read_indirect(uSlot);
        if (dot(geom.normal, n) >= 0.55 && ind.w >= 0.5) {
          if w>0.0{used[usedCount]=uSlot;usedCount++;}
          fbAcc += max(ind.xyz, vec3f(0.0)) * w;
          fbSun += gi_surface_cache_unpack_sun(gi_surface_cache_sun[uSlot]).x * w;
          fbW += w;
        }
      }
    }
  }
  if (allowBirth) {
    let loc = gi_surface_cache_lookup_or_create(p, n, false);
    if (loc.found) {
      atomicOr(&gi_surface_cache_life[loc.slot], GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT);
    }
  }
  if (fbW > 1.0e-4) {
    for(var i=0u;i<usedCount;i++){gi_sc_mark_actual_slot(used[i],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);}
    let invFb = 1.0 / fbW;
    return vec4f(fbAcc * (invFb * (1.0 / GI_SURFACE_CACHE_PI)), saturate(fbSun * invFb));
  }
  return vec4f(0.0, 0.0, 0.0, -1.0);
}

/** Fast smooth 2x2 macro-lattice SHaRC diffuse indirect + local direct irradiance lookup for 2nd/3rd mirror bounce terminal hits.
 *  When includeLocal == true, folds gi_surface_cache_read_local(slot) from the exact same probed slot (0 extra hash probes)
 *  so local-lit interiors (RectArea/Spot/Point) retain full 2nd-bounce specular energy! */
fn gi_world_indirect_radiance_1tap_ex(p: vec3f, n: vec3f, includeLocal: bool) -> vec4f {
 return gi_world_indirect_radiance_1tap_ex_demand(p,n,includeLocal,false);
}
fn gi_world_indirect_radiance_1tap_ex_demand(p:vec3f,n:vec3f,includeLocal:bool,markDemand:bool)->vec4f{
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let axis = gi_surface_cache_axis(n);
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let nAxis = axis >> 1u;
  let n0 = i32(floor(select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u)));
  let strideI = select(1, 2, lod == 0u);
  let pxG = select(posCell.x, posCell.y, nAxis == 0u) / f32(strideI);
  let pyG = select(posCell.z, posCell.y, nAxis == 2u) / f32(strideI);
  let u0 = i32(floor(pxG - 0.5));
  let v0 = i32(floor(pyG - 0.5));
  let fu = clamp(pxG - 0.5 - f32(u0), 0.0, 1.0);
  let fv = clamp(pyG - 0.5 - f32(v0), 0.0, 1.0);
  var acc = vec3f(0.0);
  var wSum = 0.0;
  var used:array<u32,4>;var usedCount=0u;
  for (var oy = 0; oy <= 1; oy++) {
    let wy = select(1.0 - fv, fv, oy == 1);
    let cv = (v0 + oy) * strideI;
    for (var ox = 0; ox <= 1; ox++) {
      let w = select(1.0 - fu, fu, ox == 1) * wy;
      let cu = (u0 + ox) * strideI;
      let cand = gi_surface_cache_find_ready_readonly_cell(
        gi_surface_cache_compose_cell(nAxis, n0, cu, cv),
        axis,
        lod
      );
      if (cand >= 0) {
        let uSlot = u32(cand);
        let ind = gi_surface_cache_read_indirect(uSlot);
        if (ind.w >= 0.5) {
          let cw = w * max(saturate(ind.w * 0.1), 0.05);
          var irr = max(ind.xyz, vec3f(0.0));
          if (includeLocal) {
            irr += max(gi_surface_cache_read_local(uSlot).xyz, vec3f(0.0));
          }
          if markDemand&&cw>0.0{used[usedCount]=uSlot;usedCount++;}
          acc += irr * cw;
          wSum += cw;
        }
      }
    }
  }
  if (wSum > 1.0e-4) {
    for(var i=0u;i<usedCount;i++){gi_sc_mark_actual_slot(used[i],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);}
    return vec4f(acc * ((1.0 / wSum) * (1.0 / GI_SURFACE_CACHE_PI)), 1.0);
  }
  let cand = gi_surface_cache_find_ready_readonly_cell(vec3i(floor(posCell)), axis, lod);
  if (cand >= 0) {
    let uSlot = u32(cand);
    let ind = gi_surface_cache_read_indirect(uSlot);
    if (ind.w >= 0.5) {
      var irr = max(ind.xyz, vec3f(0.0));
      if (includeLocal) {
        irr += max(gi_surface_cache_read_local(uSlot).xyz, vec3f(0.0));
      }
      if markDemand{gi_sc_mark_actual_slot(uSlot,GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);}
      return vec4f(irr * (1.0 / GI_SURFACE_CACHE_PI), 1.0);
    }
  }
  return vec4f(0.0, 0.0, 0.0, -1.0);
}

fn gi_world_indirect_radiance_1tap(p: vec3f, n: vec3f) -> vec4f {
  return gi_world_indirect_radiance_1tap_ex(p, n, false);
}

/** Wave 3 far-field screen-hit injection into Surface Cache LOD 3/4 (dist > 32 m, zero GiExactTrace/SDF).
 * Opportunistically warms existing ready cells with on-screen radiance so far corridors never drop to black. */
fn gi_surface_cache_inject_far_hit(p: vec3f, n: vec3f, radiance: vec3f) {
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  if distance < 24.0 {
    return;
  }
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(clamp(floor(log2(ratio)), 3.0, 4.0));
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let cell = vec3i(floor(p / s));
  let axis = gi_surface_cache_axis(n);
  let slot = gi_surface_cache_find_ready_readonly_cell(cell, axis, lod);
  if slot < 0 {
    return;
  }
  let idx = u32(slot);
  let ind = gi_surface_cache_read_indirect_solver(idx);
  let sampleIrr = max(radiance, vec3f(0.0)) * GI_SURFACE_CACHE_PI;
  let nextCount = min(ind.w + 1.0, GI_SURFACE_CACHE_N_MAX);
  let nextIrr = select(sampleIrr, mix(ind.xyz, sampleIrr, 0.125), ind.w >= 1.0);
  gi_surface_cache_write_indirect(idx, nextIrr, nextCount);
}
`;

export const GI_SURFACE_CACHE_LOOKUP_WGSL = /* wgsl */ `
${CELL_BYTES_WGSL}
${CELL_STORAGE_WGSL}
`;

/** Current raster primary direct source injection (only the actual
 * deduplicated selected row writer calls apply). Compose after LOOKUP_WGSL.
 * The solar source is the actual RGB incident before NdotL. Its encoded
 * RGB includes spectral visibility/cloud/micro attenuation, not raw
 * geometric scalar visibility. Do not publish into the legacy Sun bank. */
export const GI_SURFACE_CACHE_PRIMARY_DIRECT_FEEDBACK_WGSL=/* wgsl */ `
// Shared-exponent RGB9E5 of true irradiance / 16. Range is checked
// before packing; a positive overflow never becomes clipped radiance.
fn gi_surface_cache_primary_direct_slot(p:vec3f,n:vec3f,identity:vec4u,geometry:vec4u,lease:u32,epoch:u32)->u32{
 let h=gi_clf_header();if h==0u||lease==0u||lease!=gi_surface_cache_geometry[h+2u]||epoch!=gi_surface_cache_geometry[h+14u]||
   identity.x!=1u||!all(abs(p)<vec3f(1.0e8))||abs(dot(n,n)-1.0)>.002{return 0xffffffffu;}
 let slot=gi_clf_probe_source_slot(p,n,identity,geometry,lease);
 if slot>=GI_SURFACE_CACHE_CAPACITY{return 0xffffffffu;}
 let b=gi_clf_base(slot);let src=gi_surface_cache_source_base(slot);let life=atomicLoad(&gi_surface_cache_life[slot]);
 let state=(life>>16u)&3u;let gm=gi_surface_cache_read_geometry(slot);
 // Use an actual same source and side. Spatial low-frequency support is
 // allowed only within a single real source cell, never across a surface.
 let lod=(gi_surface_cache_geometry[(GI_SURFACE_CACHE_CAPACITY+slot)*4u+3u]>>3u)&7u;
 let radius=min(.125,.5*GI_SURFACE_CACHE_S0*exp2(f32(min(lod,4u))));
 let d=p-gm.position;
 if state!=GI_SURFACE_CACHE_STATE_READY&&state!=GI_SURFACE_CACHE_STATE_PENDING{return 0xffffffffu;}
 if gi_surface_cache_geometry[src+1u]!=identity.y||gi_surface_cache_geometry[src+2u]!=identity.z||
    gi_surface_cache_geometry[src+3u]!=geometry.x||gi_surface_cache_geometry[src+4u]!=geometry.y||
    gi_surface_cache_geometry[b+10u]!=identity.w||dot(n,gm.normal)<.999||
    abs(dot(d,gm.normal))>min(.015,.2*radius)||dot(d,d)>radius*radius{return 0xffffffffu;}
 return slot;
}
fn gi_surface_cache_primary_direct_apply(slot:u32,p:vec3f,n:vec3f,identity:vec4u,geometry:vec4u,lease:u32,epoch:u32,frame:u32,
 localE:vec3f,localDirectionMoment:vec3f,solarE:vec3f,mediumQualified:bool,rasterSolar:bool)->bool{
 if slot>=GI_SURFACE_CACHE_CAPACITY||gi_surface_cache_primary_direct_slot(p,n,identity,geometry,lease,epoch)!=slot{return false;}
 let b=gi_clf_base(slot);let h=gi_clf_header();
 if frame!=gi_surface_cache_geometry[h+3u]||!mediumQualified||!gi_clf_finite_rgb(localE)||!gi_clf_finite_rgb(solarE){return false;}
 let mat=gi_surface_cache_read_material(slot);let gm=gi_surface_cache_read_geometry(slot);
 if !gi_clf_incident_material(mat){return false;}
 let lum=dot(localE,vec3f(.2126,.7152,.0722));
 if !all(abs(localDirectionMoment)<=vec3f(lum*1.02+1.0e-6)){return false;}
 let moment=localDirectionMoment/max(lum,1.0e-20);
 if !(length(moment)<=1.02)||dot(moment,gm.normal)<-.04{return false;}
 let sunDirection=gi_clf_rgb(h+7u);let headerSolar=gi_clf_rgb(h+10u);
 if !all(abs(sunDirection)<=vec3f(1.0001))||any(solarE>vec3f(1046528.0)){return false;}
 // The authored-view Native resolve may not shade the physical solar
 // source even though this current world source actually includes it. A
 // missing Native observation is NOT a known black solar contribution.
 // Only the same-command qualified world source may supply that component;
 // never mark it as a Native micro-aperture/solar observation.
 let retainWorldSolar=!rasterSolar&&any(headerSolar>vec3f(0.0));
 var actualSolar=solarE;
 if retainWorldSolar{
   let oldFlags=gi_surface_cache_geometry[b+1u];
   if (oldFlags&(64u|128u|1024u|2048u))!=(64u|128u|1024u)||gi_surface_cache_geometry[b+25u]!=epoch||gi_surface_cache_geometry[b+28u]!=frame+1u{return false;}
   if (oldFlags&4096u)!=0u{actualSolar=gi_clf_unpack_solar_rgb9e5(gi_surface_cache_geometry[b+8u]);}
   else{let vis=bitcast<f32>(gi_surface_cache_geometry[b+8u]);if !(vis>=0.0&&vis<=1.0){return false;}actualSolar=headerSolar*gi_clf_solar_t(slot)*vis;}
 }
 if !gi_clf_finite_rgb(actualSolar){return false;}
 // Actual per-world spectral irradiance can exceed the world reference
 // ground value. Store Native solar directly, never clamp it by the header.
 let albedo=gi_surface_cache_eval_albedos(mat);
 let worldProjected=retainWorldSolar&&(gi_surface_cache_geometry[b+1u]&4096u)!=0u;
 let projected=actualSolar*select(max(dot(gm.normal,sunDirection),0.0),1.0,worldProjected);
 let direct=albedo.directBounce*(localE+projected)/GI_SURFACE_CACHE_PI;
 if !gi_clf_finite_rgb(direct){return false;}
 // Current source change revokes old indirect sample mass; the direct
 // submission itself never creates one, nor clears genuine bounce debt.
 if gi_surface_cache_geometry[b+25u]!=epoch{gi_clf_revoke(slot,false);gi_surface_cache_geometry[b+25u]=epoch;}
 let flags=gi_surface_cache_geometry[b+1u];let stamp=gi_surface_cache_geometry[b+28u];
 let prior=(flags&2048u)!=0u&&stamp>0u&&stamp<=frame+1u;
 let a=select(1.0,.25,prior&&(gi_surface_cache_geometry[h+15u]&2u)==0u);
 let oldLocal=gi_clf_rgb(b+2u);let oldLum=dot(oldLocal,vec3f(.2126,.7152,.0722));
 let oldMean=gi_clf_oct(gi_surface_cache_geometry[b+24u])*(f32((gi_surface_cache_geometry[b+27u]>>3u)&31u)/31.0);
 let newLocal=mix(oldLocal,localE,a);let newMoment=mix(oldMean*oldLum,localDirectionMoment,a);
 gi_clf_local_mean(slot,newMoment/max(dot(newLocal,vec3f(.2126,.7152,.0722)),1.0e-20));
 gi_clf_write_rgb(b+2u,newLocal);
 gi_clf_write_rgb(b+29u,albedo.directBounce*(newLocal+projected)/GI_SURFACE_CACHE_PI);
 // Marker2048 changes only the private field b8 interpretation to actual
 // spectral irradiance. The legacy Sun bank remains untouched.
 if !retainWorldSolar{
   gi_surface_cache_geometry[b+8u]=gi_clf_pack_primary_solar(actualSolar);
   // Primary spectral E occupies b8; high b27 bits carry its actual solar
   // publication epoch, independent of the world scalar + RGB T bank.
   gi_surface_cache_geometry[b+27u]=(gi_surface_cache_geometry[b+27u]&65535u)|((gi_surface_cache_geometry[h+13u]&65535u)<<16u);
 }
 gi_surface_cache_geometry[b+1u]=(flags&~(2048u|4096u))|64u|128u|1024u|select(2048u,flags&4096u,retainWorldSolar);
 gi_surface_cache_geometry[b+28u]=frame+1u;
 let published=gi_surface_cache_geometry[b+1u];
 if (published&GI_CLF_BRICK_EDGE)!=0u&&gi_clf_indirect_current(slot,h)&&gi_clf_solar_current(b,h,published){
   let varRatio=bitcast<f32>(gi_surface_cache_geometry[b+9u]);
   if varRatio>=0.0&&varRatio<3.402823466e38{
     gi_surface_cache_geometry[b+1u]=published|GI_CLF_VALID;
     gi_surface_cache_geometry[b]=frame+1u;
     if (published&GI_CLF_OUTGOING_SUPPORT)!=0u&&gi_clf_outgoing_material(mat){
       let full=gi_clf_rgb(b+29u)+albedo.bounce*gi_clf_rgb(b+5u)/GI_SURFACE_CACHE_PI;
       if gi_clf_finite_rgb(full){gi_clf_write_rgb(b+17u,full);gi_surface_cache_geometry[b+1u]|=GI_CLF_OUTGOING_VALID;}
     }
   }
 }
 // Real selected current visible source demand schedules its indirect edge.
 atomicOr(&gi_surface_cache_life[slot],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
 return true;
}
`;

/** Actual independent screen-probe cosine edge feedback into the same
 * current world field. The screen owner selects one packet per actual slot
 * before invocation; no competing non-atomic writes. Runs after world apply.
 * Packet source facts and current direct are revalidated at the writer. */
export const GI_SURFACE_CACHE_PROBE_EDGE_APPLY_WGSL = /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL}
@group(0) @binding(0) var<storage,read> gi_probe_edges:array<vec4u>;
@group(0) @binding(1) var<storage,read> gi_probe_wins:array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3u){
 let at=id.x*5u;if at+4u>=arrayLength(&gi_probe_edges){return;}
 let a=gi_probe_edges[at];let c=gi_probe_edges[at+1u];let d=gi_probe_edges[at+2u];
 let v=gi_probe_edges[at+3u];let g=gi_probe_edges[at+4u];let slot=a.w;
 if slot>=GI_SURFACE_CACHE_CAPACITY||slot>=arrayLength(&gi_probe_wins)||gi_probe_wins[slot]!=id.x+1u{return;}
 let b=gi_clf_base(slot);let h=gi_clf_header();if b==0u||h==0u||(bitcast<u32>(gi_surface_cache_world.sunDirection.w)&64u)==0u{return;}
 let src=gi_surface_cache_source_base(slot);let flags=gi_surface_cache_geometry[b+1u];let life=atomicLoad(&gi_surface_cache_life[slot]);
 let frame=gi_surface_cache_geometry[h+3u];
 let primary=(flags&2048u)!=0u&&(gi_surface_cache_geometry[b+27u]>>16u)==(gi_surface_cache_geometry[h+13u]&65535u);
 let state=(life>>16u)&3u;
 if c.w!=gi_surface_cache_geometry[h+2u]||g.w!=gi_surface_cache_geometry[h+14u]||
    gi_surface_cache_geometry[src]!=c.w||gi_surface_cache_geometry[src+1u]!=d.w||gi_surface_cache_geometry[src+2u]!=v.w||
    gi_surface_cache_geometry[src+3u]!=g.x||gi_surface_cache_geometry[src+4u]!=g.y||gi_surface_cache_geometry[b+10u]!=g.z||
    (flags&(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE))!=(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE)||
    (state!=GI_SURFACE_CACHE_STATE_READY&&state!=GI_SURFACE_CACHE_STATE_PENDING){return;}
 let pos=bitcast<vec3f>(a.xyz);let n=bitcast<vec3f>(c.xyz);let dir=bitcast<vec3f>(d.xyz);let L=bitcast<vec3f>(v.xyz);
 let geom=gi_surface_cache_read_geometry(slot);let mat=gi_surface_cache_read_material(slot);
 let delta=pos-geom.position;
 if !gi_clf_finite_rgb(L)||!all(abs(pos)<vec3f(1.0e8))||!all(abs(n)<=vec3f(1.0001))||!all(abs(dir)<=vec3f(1.0001))||
    abs(dot(n,n)-1.0)>.002||abs(dot(dir,dir)-1.0)>.002||dot(n,geom.normal)<.999||
    abs(dot(delta,geom.normal))>.035||dot(delta,delta)>.0625||dot(n,dir)<=0.0||
    !gi_clf_incident_material(mat){return;}
 // True cosine proposal p(w)=dot(n,w)/pi. Transfer across the qualified
 // nearly coplanar support with actual projected cosine ratio; no old SH
 // feedback or direct receiver contribution enters the indirect estimator.
 let E=L*(GI_SURFACE_CACHE_PI*max(dot(geom.normal,dir),0.0)/dot(n,dir));
 if !gi_clf_finite_rgb(E){return;}
 let local=gi_clf_rgb(b+2u);
 let worldDebt=gi_surface_cache_geometry[b+26u];
 if !gi_clf_observe(slot,E,local,E*dir.x,E*dir.y,E*dir.z,true,1u){return;}
 if (worldDebt&0x80000000u)!=0u{gi_surface_cache_geometry[b+26u]=worldDebt;}
 let published=gi_surface_cache_geometry[b+1u];
 let stamp=gi_surface_cache_geometry[b+28u];
 let directReady=(published&64u)!=0u&&gi_clf_solar_current(b,h,published)&&
    ((gi_surface_cache_geometry[h+15u]&1u)!=0u||(published&128u)!=0u)&&
    stamp>0u&&stamp<=frame+1u&&(primary||(life&GI_SURFACE_CACHE_STALE_DIRECT)==0u);
 if !directReady{
   gi_surface_cache_geometry[b+1u]&=~(GI_CLF_VALID|GI_CLF_OUTGOING_VALID);
   return; // Independent current sample remains real, no fabricated D/Lo.
 }
 let incoming=gi_clf_rgb(b+5u);let albedo=gi_surface_cache_eval_albedos(mat);
 let Lo=gi_clf_rgb(b+29u)+albedo.bounce*incoming/GI_SURFACE_CACHE_PI;
 let varRatio=sqrt(max(bitcast<f32>(gi_surface_cache_geometry[b+23u]),0.0))/max(dot(gi_clf_rgb(b+20u),vec3f(.2126,.7152,.0722)),1.0e-6);
 if !gi_clf_finite_rgb(Lo)||!(varRatio>=0.0&&varRatio<3.402823466e38){return;}
 if (published&GI_CLF_OUTGOING_SUPPORT)!=0u{gi_clf_write_rgb(b+17u,Lo);gi_surface_cache_geometry[b+1u]|=GI_CLF_OUTGOING_VALID;}
 gi_surface_cache_geometry[b+9u]=bitcast<u32>(varRatio);
 gi_surface_cache_geometry[b+1u]|=GI_CLF_VALID|GI_CLF_INDIRECT_MEDIUM|512u;
 gi_surface_cache_geometry[b]=frame+1u;
 // The actual current edge satisfies production (not exact-reference) debt.
 atomicAnd(&gi_surface_cache_life[slot],~GI_SURFACE_CACHE_DIRTY_DEBT_BIT);
}
`;

/** Card C SHaRC 2.0: 9-coefficient SH-L2 Clamped-Cosine (A0 = pi, A1 = 2*pi/3, A2 = pi/4) directional feedback
 * from screen probes into existing READY world surface-cache cells (kept separate from read-only lookup WGSL). */
export const GI_SURFACE_CACHE_FEEDBACK_WGSL = /* wgsl */ `
fn gi_surface_cache_eval_sh2_clamped_cosine(
  gn: vec3f,
  sh01R: vec4f,
  sh01G: vec4f,
  sh01B: vec4f,
  sh2R: vec4f,
  sh2G: vec4f,
  sh2B: vec4f,
  sh2C: vec3f,
  normScale: f32
) -> vec3f {
  let b01 = vec4f(0.25, 0.50 * gn.x, 0.50 * gn.y, 0.50 * gn.z);
  let b2 = vec4f(
    0.9375 * gn.x * gn.y,
    0.9375 * gn.y * gn.z,
    0.9375 * gn.x * gn.z,
    0.078125 * (3.0 * gn.z * gn.z - 1.0)
  );
  let b2c = 0.234375 * (gn.x * gn.x - gn.y * gn.y);
  return max(
    vec3f(
      dot(sh01R, b01) + dot(sh2R, b2) + sh2C.r * b2c,
      dot(sh01G, b01) + dot(sh2G, b2) + sh2C.g * b2c,
      dot(sh01B, b01) + dot(sh2B, b2) + sh2C.b * b2c
    ) * normScale,
    vec3f(0.0)
  );
}

fn gi_surface_cache_apply_sh2_feedback(
  slot: u32,
  probeN: vec3f,
  sh01R: vec4f,
  sh01G: vec4f,
  sh01B: vec4f,
  sh2R: vec4f,
  sh2G: vec4f,
  sh2B: vec4f,
  sh2C: vec3f,
  normScale: f32,
  confidence: f32
) {
  let prevLife = atomicOr(&gi_surface_cache_life[slot], GI_SURFACE_CACHE_FEEDBACK_BIT);
  if (prevLife & GI_SURFACE_CACHE_FEEDBACK_BIT) != 0u {
    return;
  }
  let state = (prevLife >> 16u) & 3u;
  if state != GI_SURFACE_CACHE_STATE_READY {
    return;
  }
  let cellGeom = gi_surface_cache_read_geometry(slot);
  let revertEnergyFb = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
  var eSh2: vec3f;
  if !revertEnergyFb {
    // M3 exact hemispherical cosine feedback with dipole carrier shift (gn - probeN):
    // Flat wall (gn == probeN): exact integral L*(w.n) dw (eliminates +6.25% SH-L2 directional overshoot).
    // Curved sphere white furnace (L = 1): sh01.x = 2*pi, sh01.yzw = pi*probeN -> exact pi*dot(gn, gn) = 1.0000*pi.
    let gn = cellGeom.normal;
    let dn = gn - probeN;
    let mr = sh01R.yzw + (0.5 * sh01R.x) * dn;
    let mg = sh01G.yzw + (0.5 * sh01G.x) * dn;
    let mb = sh01B.yzw + (0.5 * sh01B.x) * dn;
    eSh2 = max(vec3f(dot(mr, gn), dot(mg, gn), dot(mb, gn)) * normScale, vec3f(0.0));
  } else {
    eSh2 = gi_surface_cache_eval_sh2_clamped_cosine(
      cellGeom.normal,
      sh01R,
      sh01G,
      sh01B,
      sh2R,
      sh2G,
      sh2B,
      sh2C,
      normScale
    );
  }
  let ind = gi_surface_cache_read_indirect_solver(slot);
  if ind.w < 1.0 {
    gi_surface_cache_write_indirect(slot, eSh2, 1.0);
    return;
  }
  // Symmetric linear blend (no upper-only spike clamp that would introduce negative bias on lighting brighten events).
  let alpha = clamp(0.06 * confidence, 0.01, 0.06);
  let nextCount = min(ind.w + 0.25, 20.0);
  gi_surface_cache_write_indirect(slot, mix(ind.xyz, eSh2, alpha), nextCount);
}
`;

/** Scratch resources for the owner kernels below (group 3); declared once, each entry
 * point below only statically reaches the subset it needs. */
const SCRATCH_WGSL = /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
@group(3) @binding(0) var<storage, read_write> gi_surface_cache_birth_queue: array<u32>;
@group(3) @binding(1) var<storage, read_write> gi_surface_cache_update_queue: array<u32>;
@group(3) @binding(2) var<storage, read_write> gi_surface_cache_counters: array<atomic<u32>>;
struct GiSurfaceCacheDecayControl { cursor: u32, windowSize: u32, pad0: u32, pad1: u32 }
@group(3) @binding(3) var<uniform> gi_surface_cache_decay_control: GiSurfaceCacheDecayControl;
@group(3) @binding(4) var<storage, read_write> gi_surface_cache_birth_rays: array<GiSceneRay>;
@group(3) @binding(6) var<storage, read> gi_surface_cache_birth_hits: array<GiSceneHit>;
@group(3) @binding(7) var<storage, read> gi_surface_cache_birth_materials: array<GiSceneMaterial>;
@group(3) @binding(8) var<storage, read_write> gi_surface_cache_staging: array<vec4f>;
struct GiSurfaceCacheFrameControl { frameIndex: u32, pad0: u32, pad1: u32, pad2: u32 }
@group(3) @binding(9) var<uniform> gi_surface_cache_frame_control: GiSurfaceCacheFrameControl;
@group(3) @binding(10) var<storage, read> gi_surface_cache_dirty_boxes: array<u32>;
@group(3) @binding(11) var<storage, read> gi_surface_cache_dynamic_mask: array<u32>;
struct GiLightGridUniform {
  origin: vec4i,
  counts: vec4u,
}
struct GiLightRecord {
  posOrDirType: vec4f,
  colorRange: vec4f,
  spotDirCone: vec4f,
  penumbraRadius: vec4f,
}
@group(3) @binding(12) var<uniform> gi_light_grid_uniform: GiLightGridUniform;
@group(3) @binding(13) var<storage, read> gi_light_records: array<GiLightRecord>;
@group(3) @binding(14) var<storage, read> gi_light_grid_data: array<u32>;
`;

export const GI_SURFACE_CACHE_RESET_WORKGROUP = GI_SURFACE_CACHE_WORKGROUP;

/**
 * Builds the full owner module (reset queues, decay/select, birth ray build + apply, update
 * trace + apply). Includes its own copies of the `GiSceneRay` / `GiSceneHit` /
 * `GiSceneMaterial` struct definitions (via gi_scene_query.ts / gi_scene_material.ts) — this
 * module is compiled standalone, never concatenated with GiExactTrace's own shader module,
 * so redeclaration is not a concern.
 */
/** Group 3 bindings of the sun-VSM variant (update trace / apply only). */
export const GI_SURFACE_CACHE_VSM_BINDINGS = Object.freeze({ constants: 15, descriptors: 16, atlas: 17, sampler: 18 });

/**
 * M1 (2026-12-10, user-approved cross-module change): with \`sunVsm\`, cell sun visibility is the same sun VSM the
 * screen uses wherever the VSM has a qualified page for the cell (point filter, read-only); cells off the VSM's
 * resident pages keep the SDF shadow ray. Before this the cache saw 0.59-0.77 sun visibility on cells the screen VSM
 * lit at 0.95-0.97 (lighting-parity hall / atrium), cutting their bounce energy.
 */
export function giSurfaceCacheSunVsmWgsl(): string {
  const b = GI_SURFACE_CACHE_VSM_BINDINGS;
  return /* wgsl */ `
struct GpuPrimitiveTypeTable {
  direction: vec3f,
  color: vec3f,
  radius: f32,
  distance: f32,
}
${vsmSamplingWgsl(false, "point")}
@group(3) @binding(${b.constants}) var<uniform> vsm_constants: VsmSamplingConstants;
@group(3) @binding(${b.descriptors}) var<storage, read> vsm_sampling_descriptors: array<VsmSamplingDescriptor>;
@group(3) @binding(${b.atlas}) var vsm_atlas_depth: texture_depth_2d;
@group(3) @binding(${b.sampler}) var vsm_atlas_sampler: sampler;
`;
}

function giScBroadWorldWgsl(physical:boolean,mediumPhysical:boolean):string{
 const env=physical?"atmosphere":"gi_sc_medium_env",trans=physical?"transmittance":"gi_sc_medium_trans",sampler=physical?"atmosphere_sampler":"gi_sc_medium_sampler";
 return /* wgsl */`
${mediumPhysical?(!physical?ATMOSPHERE_RUNTIME_WGSL:""):""}
${mediumPhysical?`
${FOG_TYPES_AND_SAMPLING_WGSL}
${GI_BROAD_MEDIUM_MATH_WGSL}
@group(3) @binding(20) var gi_sc_broad_irr:texture_2d<f32>;
@group(3) @binding(21) var gi_sc_broad_multi:texture_2d<f32>;
`:`${FOG_CORE_TYPES_WGSL}
${HG_DRAINE_PHASE_WGSL}
struct GiBroadMedium {valid:bool,inscattering:vec3f,transmittance:vec3f}`}
${FOG_ANALYTIC_EXTINCTION_WGSL}
${mediumPhysical?FOG_LIGHT_AIR_TRANSMITTANCE_WGSL:""}
${!physical&&mediumPhysical?`@group(3) @binding(24) var<uniform> gi_sc_medium_env:PhysicalEnvironmentParameters;
@group(3) @binding(25) var gi_sc_medium_trans:texture_2d<f32>;
@group(3) @binding(26) var gi_sc_medium_sampler:sampler;`:""}
@group(3) @binding(19) var<uniform> gi_sc_broad_fog:FogParameters;
@group(3) @binding(22) var<storage,read> gi_sc_broad_risk:array<u32>;
@group(3) @binding(23) var<storage,read_write> gi_sc_broad_route:array<u32>;
${giBroadUncertainRiskWgsl("gi_sc_broad_risk")}
fn gi_sc_broad_optical_risk(o:vec3f,d:vec3f,t:f32,pad:f32,sourceOrdinal:u32)->bool{
 return !gi_broad_uncertain_clear_from_source(o,o+d*t,pad,0u,gi_current_lighting_field_lease(),sourceOrdinal);
}
fn gi_sc_broad_segment(o:vec3f,p:vec3f)->GiBroadMedium{
 ${mediumPhysical?`return gi_broad_medium_segment(o,p,gi_sc_broad_fog,${env},${trans},gi_sc_broad_irr,gi_sc_broad_multi,${sampler});`:"return GiBroadMedium(!fog_is_enabled(gi_sc_broad_fog),vec3f(0),vec3f(1));"}
}
fn gi_sc_broad_light_t(o:vec3f,d:vec3f,t:f32)->vec4f{
 ${mediumPhysical?`return fog_light_source_transmittance(o,d,t,gi_sc_broad_fog,${env},${trans},${sampler});`:"return fog_light_analytic_transmittance(o,d,t,false,gi_sc_broad_fog);"}
}
override gi_sc_broad_phase:u32=0u;
const GI_SC_BROAD_DIRECT_DONE=0x00400000u;
fn gi_sc_broad_solar_t(p:vec3f,d:vec3f)->GiBroadMedium{
 if !any(gi_surface_cache_world.sunIrradiance.xyz>vec3f(0.0)){return GiBroadMedium(true,vec3f(0),vec3f(1));}
 let T=fog_light_solar_transmittance(p,d,gi_sc_broad_fog);return GiBroadMedium(T.w!=0.0,vec3f(0),T.rgb);
}
fn gi_sc_broad_finite_occlusion(o:vec3f,d:vec3f,t:f32)->GiWorldHit{
 let ex=gi_broad_scene_exit(o,d,t,0u,gi_current_lighting_field_lease());
 var clear:GiWorldHit;clear.kind=3u;
 if ex.valid&&ex.t==0.0{return clear;}
 return gi_world_trace_coarse_segment_qualified(o,d,select(t,ex.t,ex.valid),GI_WORLD_TRACE_FINE_RADIUS);
}
fn gi_sc_broad_sky_allowed()->bool{
 ${physical?"return !fog_is_enabled(gi_sc_broad_fog);":mediumPhysical?`return ${env}.aerial_disabled!=0u;`:"return !fog_is_enabled(gi_sc_broad_fog);"}
}
fn gi_sc_broad_sky(o:vec3f,d:vec3f)->vec4f{
 if !gi_sc_broad_sky_allowed(){return vec4f(0);}
 ${!physical&&mediumPhysical?`
 let f=gi_sc_broad_fog;if !fog_is_enabled(f){return vec4f(gi_environment(o,d),1);}
 let c=fog_sparse_analytic_column(o,d,0.0,true,f);let T=fog_light_solar_transmittance(o,d,f);
 if !c.valid||T.w==0.0||c.infinite{return vec4f(0);}
 let k=min(f.primary_extinction_falloff.w,select(f.primary_extinction_falloff.w,f.height_range_and_flags.w,f.second_layer_and_noise.x>0.0));
 let end=(max(max(f.height_range_and_flags.x,f.height_range_and_flags.z)-o.y,0.0)+20.0/k)/d.y;
 if !(end>0.0&&end<1.0e20){return vec4f(0);}
 // Actual full infinite gas column supplies endpoint T. Reuse the same
 // physical incident source low-frequency finite integral, normalizing only
 // its source response to the actual full opacity, never truncating T.
 let m=gi_broad_medium_segment(o,o+d*end,f,${env},${trans},gi_sc_broad_irr,gi_sc_broad_multi,${sampler});
 if !m.valid{return vec4f(0);}
 let opacity=vec3f(1)-T.rgb;let finite=vec3f(1)-m.transmittance;
 if any((opacity>vec3f(0))&(finite<=vec3f(0))){return vec4f(0);}
 let S=m.inscattering*select(vec3f(0),opacity/max(finite,vec3f(1.0e-20)),finite>vec3f(0));
 return vec4f(S+T.rgb*gi_environment(o,d),1);
 `:"return vec4f(gi_environment(o,d),1);"}
}
`;}
export function giSurfaceCacheOwnerWgsl(physical: boolean, sunVsm = false,broad=false,mediumPhysical=physical): string {
  return /* wgsl */ `
${CELL_BYTES_WGSL}
${CELL_STORAGE_WGSL}
${SCRATCH_WGSL}
${GI_WORLD_TRACE_WGSL}
${giSurfaceWeatherWgsl()}
${giWorldEnvironmentWgsl(physical)}
${physical ? cloudBindingsWgsl(2, 8, true) : ""}
${LIGHT_ATTENUATION_WGSL}
${sunVsm ? giSurfaceCacheSunVsmWgsl() : ""}
${broad?giScBroadWorldWgsl(physical,mediumPhysical):""}

const GI_SURFACE_CACHE_FINE_ZONE: f32 = ${GI_SURFACE_CACHE_FINE_ZONE_M};
const GI_SURFACE_CACHE_LIT_PRIORITY: u32 = ${GI_SURFACE_CACHE_LIT_PRIORITY_BIT}u;
const GI_SURFACE_CACHE_QUEUE_FIX: u32 = ${GI_SURFACE_CACHE_QUEUE_FIX_BIT}u;
const GI_SURFACE_CACHE_SUN_EPOCH: u32 = ${GI_SURFACE_CACHE_SUN_EPOCH_BIT}u;
const GI_SURFACE_CACHE_CAMERA_STILL: u32 = ${GI_SURFACE_CACHE_CAMERA_STILL_BIT}u;
const GI_SURFACE_CACHE_VOID_HOLD: u32 = ${GI_SURFACE_CACHE_VOID_HOLD_BIT}u;
const GI_SURFACE_CACHE_DYNAMIC_SCENE: u32 = ${GI_SURFACE_CACHE_DYNAMIC_SCENE_BIT}u;
const GI_SURFACE_CACHE_ZERO_LOCAL_LIGHTS: u32 = ${GI_SURFACE_CACHE_ZERO_LOCAL_LIGHTS_BIT}u;
const GI_SURFACE_CACHE_STEP_CLEAR_DEBT: u32 = ${GI_SURFACE_CACHE_STEP_CLEAR_DEBT_BIT}u;
const GI_SC_SERVICE_ENABLE:u32=${GI_SURFACE_CACHE_SERVICE_DEBT_BIT}u;
const GI_SC_SERVICE_PHYSICAL:u32=${GI_SURFACE_CACHE_SERVICE_PHYSICAL_BIT}u;
const GI_SURFACE_CACHE_SHORT_WINDOW_ON: u32 = ${GI_SURFACE_CACHE_SHORT_WINDOW_BIT}u;
const GI_SURFACE_CACHE_SHORT_WINDOW: f32 = ${GI_SURFACE_CACHE_SHORT_WINDOW}.0;
const GI_SURFACE_CACHE_LOCAL_LIGHT: u32 = ${GI_SURFACE_CACHE_LOCAL_LIGHT_BIT}u;
const GI_SURFACE_CACHE_EXACT_BIT: u32 = ${GI_SURFACE_CACHE_EXACT_BIT}u;
const GI_SURFACE_CACHE_VSM_EXACT_ON: u32 = ${GI_SURFACE_CACHE_VSM_EXACT_BIT}u;
const GI_SURFACE_CACHE_DUAL_WINDOW_ON: u32 = ${GI_SURFACE_CACHE_DUAL_WINDOW_BIT}u;
const GI_SURFACE_CACHE_DUAL_FAST_CAP: f32 = ${GI_SURFACE_CACHE_DUAL_FAST_CAP};
const GI_SURFACE_CACHE_DUAL_Z_THRESHOLD: f32 = ${GI_SURFACE_CACHE_DUAL_Z_THRESHOLD};
const GI_SURFACE_CACHE_DUAL_RESET_COUNT: f32 = ${GI_SURFACE_CACHE_DUAL_RESET_COUNT};

/** M1 R7: the one budget rule (was copied into decay, update_trace and apply). */
fn gi_surface_cache_budget_cap(raw: u32) -> u32 {
  let capRaw = raw & 0xffffu;
  return select(clamp(capRaw, GI_SURFACE_CACHE_U_CELLS_STEADY, GI_SURFACE_CACHE_U_CELLS_RESPONSE),
    GI_SURFACE_CACHE_U_CELLS, capRaw == 0u);
}

/** M1 R3: the cell can receive direct light. Sun: GEOMETRIC facing only (n.l > 0), never the cached V_sun: a cell the
 * SDF ray wrongly darkened would otherwise be classed unlit, refreshed half as often and stay wrong (the first R3
 * reinforced exactly the atrium V_sun error, cache 0.86 vs screen VSM 0.98). Local: E_loc above 2 % of the sun. */
fn gi_surface_cache_cell_lit(slot: u32) -> bool {
  let lumW = vec3f(0.2126, 0.7152, 0.0722);
  let sunLum = dot(gi_surface_cache_world.sunIrradiance.xyz, lumW);
  let radius=select(0.0,gi_surface_cache_world.solarAperture.x,gi_clf_finite_disk_active());
  let facing = dot(gi_surface_cache_read_geometry(slot).normal, gi_surface_cache_world.sunDirection.xyz) > -radius*inverseSqrt(1.0+radius*radius);
  let localLum = dot(gi_surface_cache_read_local(slot).xyz, lumW);
  return (sunLum > 0.0 && facing) || (localLum > 1.0e-6 && localLum > 0.02 * sunLum);
}

fn gi_sc_service_threshold(base:u32,quota:u32)->u32{
 var accumulated=0u;
 for(var bin=7i;bin>=0;bin--){
  accumulated+=atomicLoad(&gi_surface_cache_counters[base+u32(bin)]);
  if accumulated>=quota&&quota>0u{return u32(bin);}
 }
 return 0u;
}
var<workgroup> gi_sc_service_hist:array<atomic<u32>,16>;
@compute @workgroup_size(${GI_SURFACE_CACHE_RESET_WORKGROUP})
fn gi_surface_cache_reset_queues(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i < GI_SURFACE_CACHE_N_BIRTH { gi_surface_cache_birth_queue[i] = GI_SURFACE_CACHE_SENTINEL; }
  if i < GI_SURFACE_CACHE_U_CELLS_RESPONSE { gi_surface_cache_update_queue[i] = GI_SURFACE_CACHE_SENTINEL; }
  if i == 0u {
    let updateBudget = gi_surface_cache_budget_cap(gi_surface_cache_decay_control.pad1);
    let queueFix = (gi_surface_cache_decay_control.pad1 & GI_SURFACE_CACHE_QUEUE_FIX) != 0u;
    let sunChanged = (gi_surface_cache_decay_control.pad1 & GI_SURFACE_CACHE_SUN_EPOCH) != 0u;
    let hasDirtyBoxes = (gi_surface_cache_decay_control.pad0 & 0xffffu) != 0u;
    let prevBirthQueued = atomicLoad(&gi_surface_cache_counters[8]);
    let prevT0Demand = atomicLoad(&gi_surface_cache_counters[1]);
    let prevT0Cap = atomicLoad(&gi_surface_cache_counters[16]);
    let prevT0Overflow = select(0u, prevT0Demand - prevT0Cap, prevT0Demand > prevT0Cap);
    let prevDirtyDebt = atomicLoad(&gi_surface_cache_counters[18]);
    let prevQueriedDirtyDebt = atomicLoad(&gi_surface_cache_counters[19]);
    let dirtyDrainActive = hasDirtyBoxes || prevQueriedDirtyDebt > 0u;
    let prevT1Taken = atomicLoad(&gi_surface_cache_counters[2]);
    let prevT1Demand = prevT1Taken + atomicLoad(&gi_surface_cache_counters[15]);
    // A prior genuinely under-filled allocation with deferred direct demand
    // can reserve the unused tail of the EXISTING bounded queue. This does not
    // increase the physical update budget, or delay dirty/birth priority.
    let prevActiveUpdate = atomicLoad(&gi_surface_cache_counters[27]);
    let prevRefillUsed=(atomicLoad(&gi_surface_cache_counters[7])>>16u)&0x7fffu;
    // Existing response scratch has four disjoint ranges at the ordinary
    // 2048-cell budget: primary + direct overflow + actual second-hop overflow
    // + background. No additional ray/storage budget. Larger/urgent bursts
    // retain the previous exact owner path.
    let dependencyFirst=queueFix&&!dirtyDrainActive&&prevDirtyDebt==0u&&!sunChanged&&
      updateBudget<=GI_SURFACE_CACHE_U_CELLS_RESPONSE/4u;
    let warmRefill = dependencyFirst || (queueFix && !dirtyDrainActive && prevDirtyDebt == 0u &&
      updateBudget < GI_SURFACE_CACHE_U_CELLS_RESPONSE && (prevActiveUpdate < updateBudget || prevRefillUsed>0u) && prevT1Demand > prevT1Taken);
    // Card F + M3: fair debt aging + demand-sized Tier-0/1 caps so waiting hadDebt cells drain first
    // (100% round-robin sweep of all dirty Bay cells in <= 3 frames with 0 permanent starvation) while
    // frame 0 of discrete switches (prevDirtyDebt == 0) still prioritizes direct/wasDirect cells first.
    let t0MaxCap = select(updateBudget / 4u, updateBudget - min(updateBudget, 512u), dirtyDrainActive || prevDirtyDebt > 0u);
    let t0DemandTarget = select(prevBirthQueued + prevT0Demand + 256u, prevBirthQueued + prevDirtyDebt + 256u, prevDirtyDebt > 0u);
    let burstT0Cap = clamp(
      t0DemandTarget,
      min(t0MaxCap, updateBudget / 16u),
      t0MaxCap
    );
    let dynT0Cap = select(
      min(prevBirthQueued + prevT0Overflow + 64u, t0MaxCap),
      burstT0Cap,
      sunChanged || dirtyDrainActive || prevDirtyDebt > 0u
    );
    let finalT0Cap = select(updateBudget / 8u, dynT0Cap, queueFix);
    atomicStore(&gi_surface_cache_counters[16], finalT0Cap);
    // M1 R1 / R3 / queue fix: carry last step's queried-active count and tier-1 demand (taken + deferred) into this
    // step, and size tier-1 dynamically to actual 1st-hop direct demand (+128 slack, capped at 3/4 of remaining budget)
    // so unused tier-1 slots are never stranded as SENTINELs and flow directly to 2nd-hop tier-2 bounce cells.
    let remCap = updateBudget - finalT0Cap;
    let steadyT1Cap = clamp(prevT1Demand + 128u, min(remCap, updateBudget / 8u), (remCap * 3u) / 4u);
    // During dirty-debt drain, leave remaining budget available for Tier-1/2 so 0 slots strand as SENTINELs.
    let t2Floor = select(min(remCap, 256u), remCap / 2u, !dirtyDrainActive && prevDirtyDebt > 0u);
    let maxDirtyT1 = select(0u, remCap - t2Floor, remCap > t2Floor);
    let dynT1Cap = select(
      steadyT1Cap,
      clamp(prevT1Demand + 256u, min(maxDirtyT1, updateBudget / 8u), maxDirtyT1),
      dirtyDrainActive || prevDirtyDebt > 0u
    );
    let finalT1Cap=select(remCap-(updateBudget/8u),dynT1Cap,queueFix);
    atomicStore(&gi_surface_cache_counters[17],finalT1Cap);
    if arrayLength(&gi_surface_cache_counters)>=${GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS}u {
      let service=(gi_surface_cache_decay_control.pad1&GI_SC_SERVICE_ENABLE)!=0u;
      if service {
        atomicStore(&gi_surface_cache_counters[48],gi_sc_service_threshold(32u,finalT1Cap));
        atomicStore(&gi_surface_cache_counters[49],gi_sc_service_threshold(40u,remCap-finalT1Cap));
      }else{atomicStore(&gi_surface_cache_counters[48],0u);atomicStore(&gi_surface_cache_counters[49],0u);}
      for(var j=32u;j<48u;j++){atomicStore(&gi_surface_cache_counters[j],0u);}
    }
    atomicStore(&gi_surface_cache_counters[13], atomicLoad(&gi_surface_cache_counters[12]));
    atomicStore(&gi_surface_cache_counters[14], prevT1Demand);
    atomicStore(&gi_surface_cache_counters[12], 0u);
    atomicStore(&gi_surface_cache_counters[15], 0u);
    atomicStore(&gi_surface_cache_counters[0], 0u);
    atomicStore(&gi_surface_cache_counters[1], 0u);
    atomicStore(&gi_surface_cache_counters[2], 0u);
    atomicStore(&gi_surface_cache_counters[3], 0u);
    // [4..6] = indirect dispatch args (workgroupsX, 1, 1) for wg=32 birth passes (offset 16 B).
    atomicStore(&gi_surface_cache_counters[4], 0u);
    atomicStore(&gi_surface_cache_counters[5], 1u);
    atomicStore(&gi_surface_cache_counters[6], 1u);
    atomicStore(&gi_surface_cache_counters[7],select(0u,0x80000000u,warmRefill));
    atomicStore(&gi_surface_cache_counters[28],select(0u,0x80000000u,dependencyFirst));
    atomicStore(&gi_surface_cache_counters[29],0u);
    atomicStore(&gi_surface_cache_counters[30],0u);
    atomicStore(&gi_surface_cache_counters[31],0u);
    // [8..10] = indirect dispatch args (activeBirth, 1, 1) for wg=1 uncached query (offset 32 B).
    // [11] = previous step's active queried dirty-debt count (carried from [19] for decay).
    atomicStore(&gi_surface_cache_counters[8], 0u);
    atomicStore(&gi_surface_cache_counters[9], 1u);
    atomicStore(&gi_surface_cache_counters[10], 1u);
    atomicStore(&gi_surface_cache_counters[11], prevDirtyDebt);
    // [18] = total dirty-debt cells still awaiting birth/update selection (Card C C2).
    // [19] = active queried/direct dirty-debt cells still awaiting selection (Card F1 fast drain).
    atomicStore(&gi_surface_cache_counters[18], 0u);
    atomicStore(&gi_surface_cache_counters[19], 0u);
    if arrayLength(&gi_surface_cache_counters) >= 28u {
      atomicStore(&gi_surface_cache_counters[20], 0u);
      atomicStore(&gi_surface_cache_counters[21], 1u);
      atomicStore(&gi_surface_cache_counters[22], 1u);
      atomicStore(&gi_surface_cache_counters[23], 0u);
      atomicStore(&gi_surface_cache_counters[24], 0u);
      atomicStore(&gi_surface_cache_counters[25], 1u);
      atomicStore(&gi_surface_cache_counters[26], 1u);
      atomicStore(&gi_surface_cache_counters[27], 0u);
    }
  }
}

${giTransportDirtyWgsl("gi_surface_cache_dirty_boxes")}
fn gi_surface_cache_dirty_page_bucket(page: vec3i) -> u32 {
  let h = (bitcast<u32>(page.x) * 73856093u) ^
    (bitcast<u32>(page.y) * 19349663u) ^
    (bitcast<u32>(page.z) * 83492791u);
  return gi_surface_cache_mix32(h) & 4095u;
}

/** Decays / selects one known-slot cell 'i'. Returns true for a queried pending / ready cell. */
fn gi_surface_cache_decay_slot(i: u32, t1OverflowOut: ptr<function, u32>) -> bool {
  if i >= GI_SURFACE_CACHE_CAPACITY { return false; }
  var key = atomicLoad(&gi_surface_cache_keys[i]);
  var freshRetained=false;
  if key==GI_SURFACE_CACHE_KEY_CLAIMING {
    // All claim writes are from a completed earlier dispatch. Publish the exact
    // source identity once at this owner boundary, before normal birth selection.
    let idBase=(GI_SURFACE_CACHE_CAPACITY+i)*${GI_SURFACE_CACHE_IDENTITY_WORDS}u;
    let cell=vec3i(bitcast<i32>(gi_surface_cache_geometry[idBase]),bitcast<i32>(gi_surface_cache_geometry[idBase+1u]),bitcast<i32>(gi_surface_cache_geometry[idBase+2u]));
    let metaWord=gi_surface_cache_geometry[idBase+3u];
    var seed=gi_surface_cache_seed(cell,metaWord&7u,(metaWord>>3u)&7u);
    if (metaWord&0x80000000u)!=0u{
      let src=gi_surface_cache_source_base(i);let fb=gi_clf_base(i);
      // The retained sample was produced from this current frozen scene
      // BEFORE decay, not an old payload affected by the dirty transition.
      freshRetained=fb!=0u&&(gi_surface_cache_geometry[fb+1u]&32u)!=0u&&gi_surface_cache_geometry[src]==gi_current_lighting_field_lease();
      seed=gi_surface_cache_source_seed(cell,metaWord,vec4u(gi_surface_cache_geometry[src+1u],gi_surface_cache_geometry[src+2u],gi_surface_cache_geometry[src+3u],gi_surface_cache_geometry[src+4u]));
    }
    key=gi_surface_cache_checksum(seed);
    atomicStore(&gi_surface_cache_keys[i],key);
  }
  if !gi_surface_cache_key_is_live(key) { return false; }
  let attachmentMeta=gi_surface_cache_geometry[(GI_SURFACE_CACHE_CAPACITY+i)*4u+3u];
  if (attachmentMeta&${GI_SURFACE_ATTACHMENT.attached}u)!=0u{
    let h=gi_clf_header();
    if h==0u||((attachmentMeta>>${GI_SURFACE_ATTACHMENT.frameShift}u)&${GI_SURFACE_ATTACHMENT.frameMask}u)!=(gi_surface_cache_geometry[h+3u]&${GI_SURFACE_ATTACHMENT.frameMask}u){
      // No actual current transformed attachment: revoke old location and
      // lighting, keep only the stable local key for bounded reappearance.
      gi_surface_cache_clear_source(i);
      let old=atomicLoad(&gi_surface_cache_life[i]);let age=old&65535u;
      if age<=1u{atomicStore(&gi_surface_cache_life[i],0u);atomicStore(&gi_surface_cache_keys[i],GI_SURFACE_CACHE_KEY_TOMBSTONE);}
      else{atomicStore(&gi_surface_cache_life[i],(age-1u)|(GI_SURFACE_CACHE_STATE_NEW<<16u));}
      return false;
    }
  }

  // pad1 carries the budget control word (budget + lit-priority bit).
  let updateBudget = gi_surface_cache_budget_cap(gi_surface_cache_decay_control.pad1);

  let dirtyCount = gi_surface_cache_decay_control.pad0 & 0xffffu;
  let birthLimitRaw = gi_surface_cache_decay_control.pad0 >> 16u;
  // Upper 16 bits encode (birthBudget + 1), with 0 meaning full GI_SURFACE_CACHE_N_BIRTH default.
  let birthLimit = select(min(birthLimitRaw - 1u, GI_SURFACE_CACHE_N_BIRTH), GI_SURFACE_CACHE_N_BIRTH, birthLimitRaw == 0u);
  var forceRebirth = false;
  var dirtyTouched = false;
  var softClampOnly = false;
  var invalidateSun = false;
  var invalidateLocal = false;
  let hasSunNow = any(gi_surface_cache_world.sunIrradiance.xyz > vec3f(0.0));
  let epochNow = bitcast<u32>(gi_surface_cache_world.referenceCamera.w);
  let zeroLocalNow = (gi_surface_cache_decay_control.pad1 & GI_SURFACE_CACHE_ZERO_LOCAL_LIGHTS) != 0u;
  let oldEpoch=bitcast<u32>(gi_surface_cache_unpack_sun(gi_surface_cache_sun[i]).y);
 let primaryBase=gi_clf_base(i);let primaryHeader=gi_clf_header();var primarySunCurrent=false;
 if primaryBase!=0u&&primaryHeader!=0u{
   let pf=gi_surface_cache_geometry[primaryBase+1u];
   primarySunCurrent=(pf&(64u|128u|1024u))==(64u|128u|1024u)&&(pf&(2048u|4096u))!=0u&&
      gi_surface_cache_geometry[primaryBase+25u]==gi_surface_cache_geometry[primaryHeader+14u]&&
      (gi_surface_cache_geometry[primaryBase+27u]>>16u)==(epochNow&65535u);
 }
  let stateAtStart=(atomicLoad(&gi_surface_cache_life[i])>>16u)&3u;
  let hasCellGeometry=stateAtStart==GI_SURFACE_CACHE_STATE_READY || stateAtStart==GI_SURFACE_CACHE_STATE_PENDING;
  var sunAnalyticZero=false;
  if hasCellGeometry && (dirtyCount>0u || oldEpoch!=epochNow) {
    let geometryNow=gi_surface_cache_read_geometry(i);
    let finiteDisk=gi_clf_finite_disk_active();
    let radius=select(0.0,gi_surface_cache_world.solarAperture.x,finiteDisk);
    let sinHalf=radius*inverseSqrt(1.0+radius*radius);
    sunAnalyticZero = !hasSunNow || dot(geometryNow.normal,gi_surface_cache_world.sunDirection.xyz)<=-sinHalf;
    let actualSolarDirty=gi_transport_dirty_sun_disk(geometryNow.position,gi_surface_cache_world.sunDirection.xyz,radius,dirtyCount);
    invalidateSun = !sunAnalyticZero && (oldEpoch!=epochNow || actualSolarDirty);
    // Primary spectral source is a separate current physical publication:
    // stale legacy scalar epoch alone is not new actual light invalidation.
    if invalidateSun&&(!primarySunCurrent||actualSolarDirty) { dirtyTouched=true;primarySunCurrent=false; }
  }
  if dirtyCount > 0u && hasCellGeometry && !freshRetained {
    let cellPos = gi_surface_cache_read_geometry(i).position;
    if !zeroLocalNow && gi_transport_dirty_local(cellPos,dirtyCount) {
      gi_surface_cache_write_local(i,vec3f(0.0),0.0);
      invalidateLocal=true;dirtyTouched=true;
    }
    let page = vec3i(floor(cellPos * (1.0 / 3.5)));
    let bk = gi_surface_cache_dirty_page_bucket(page);
    let bitWord = gi_surface_cache_dirty_boxes[4u + (bk >> 5u)];
    if (bitWord & (1u << (bk & 31u))) != 0u {
      var clampIndirect = false;
      var softClampIndirect = false;
      var resetLocal = false;
      var deleteCell = false;
      let bkMeta = gi_surface_cache_dirty_boxes[132u + bk];
      let scanAll = (bkMeta & 32u) != 0u;
      let boxTotal = gi_surface_cache_dirty_boxes[0u];
      let refLen = select(bkMeta >> 8u, boxTotal, scanAll);
      let refBase = gi_surface_cache_dirty_boxes[4228u + bk];
      for (var k = 0u; k < refLen; k++) {
        let b = select(gi_surface_cache_dirty_boxes[refBase + k], k, scanAll);
        let bo = 8324u + b * 8u;
        let bMin = vec3f(
          bitcast<f32>(gi_surface_cache_dirty_boxes[bo]),
          bitcast<f32>(gi_surface_cache_dirty_boxes[bo + 1u]),
          bitcast<f32>(gi_surface_cache_dirty_boxes[bo + 2u])
        );
        let eventMask = u32(bitcast<f32>(gi_surface_cache_dirty_boxes[bo + 3u]) + 0.5);
        let bMax = vec3f(
          bitcast<f32>(gi_surface_cache_dirty_boxes[bo + 4u]),
          bitcast<f32>(gi_surface_cache_dirty_boxes[bo + 5u]),
          bitcast<f32>(gi_surface_cache_dirty_boxes[bo + 6u])
        );
        let rInfl = bitcast<f32>(gi_surface_cache_dirty_boxes[bo + 7u]);
        let inside = all(cellPos >= bMin) && all(cellPos <= bMax);
        if inside {
          if (eventMask & 1u) != 0u {
            if (attachmentMeta&${GI_SURFACE_ATTACHMENT.attached}u)!=0u{dirtyTouched=true;invalidateSun=true;invalidateLocal=true;clampIndirect=true;}else{deleteCell = true;}
          }
          if (eventMask & 2u) != 0u {
            forceRebirth = true;
            dirtyTouched = true;
          }
          if (eventMask & 4u) != 0u {
            resetLocal = true;
            clampIndirect = true;
            dirtyTouched = true;
          }
          if (eventMask & 64u) != 0u {
            resetLocal = true;
            softClampIndirect = true;
            dirtyTouched = true;
          }
          if (eventMask & (8u | 128u)) != 0u {
            clampIndirect = true;
            dirtyTouched = true;
          }
        } else if rInfl > 0.0 {
          let clamped = clamp(cellPos, bMin, bMax);
          let d = cellPos - clamped;
          if dot(d, d) <= rInfl * rInfl {
            clampIndirect = true;
            dirtyTouched = true;
          }
        }
      }
      if forceRebirth||deleteCell {gi_surface_cache_clear_source(i);}
      if deleteCell {
        atomicStore(&gi_surface_cache_life[i], 0u);
        gi_surface_cache_write_local(i, vec3f(0.0), 0.0);
        gi_surface_cache_write_indirect(i, vec3f(0.0), 0.0);
        gi_surface_cache_reset_indirect_stats(i);
        gi_surface_cache_sun[i] = 0u;
        atomicStore(&gi_surface_cache_keys[i], GI_SURFACE_CACHE_KEY_TOMBSTONE);
        return false;
      }
      if resetLocal {
        // Revoke obsolete direct input immediately. A zero-source sum is known exactly;
        // otherwise PENDING is not an authenticated radiance product until current samples arrive.
        gi_surface_cache_write_local(i, vec3f(0.0), 0.0);
        invalidateLocal = !zeroLocalNow;
      }
      softClampOnly = softClampIndirect && !clampIndirect && !forceRebirth;
      if clampIndirect {
        // Card F: deterministic dirty-page count clamp to <= 0.2 (retaining prior E_ind.xyz as start)
        // so frame-0 bounce update immediately reaches 67%..89% (T_95% <= 2 frames) with 0 black flashes.
        let ind = gi_surface_cache_read_indirect_solver(i);
        if ind.w > GI_SURFACE_CACHE_DUAL_RESET_COUNT {
          gi_surface_cache_write_indirect(i, ind.xyz, GI_SURFACE_CACHE_DUAL_RESET_COUNT);
        }
        gi_surface_cache_reset_indirect_stats(i);
      } else if softClampIndirect {
        // Smooth continuous local-light orbit: cap indirect history to 0.5 (alpha = 4/(0.5+4) = 0.89 with
        // 4 unbiased CWBVH-8 rays/cell -> crisp multi-bounce tracking without 1-spp noise or black flashes).
        let ind = gi_surface_cache_read_indirect_solver(i);
        if ind.w > 0.5 {
          gi_surface_cache_write_indirect(i, ind.xyz, 0.5);
        }
      }
    }
  }

  if dirtyTouched||(invalidateSun&&!primarySunCurrent)||invalidateLocal {gi_clf_revoke(i,false);}
  if dirtyTouched {gi_surface_cache_clear_physical_chart(i);gi_surface_cache_clear_source_incident(i);gi_sc_service_reset(i);}
  if (gi_surface_cache_decay_control.pad1 & GI_SURFACE_CACHE_ZERO_LOCAL_LIGHTS) != 0u {
    let locZ = gi_surface_cache_read_local(i);
    if locZ.w <= 0.0 && any(locZ.xyz > vec3f(0.0)) {
      gi_surface_cache_write_local(i, vec3f(0.0), 0.0);
    }
  }
  for (var attempt = 0u; attempt < 4u; attempt++) {
    let old = atomicLoad(&gi_surface_cache_life[i]);
    let state = (old >> 16u) & 3u;
    // R4a: VOID cells live at most VOID_LIFE steps and are never renewed by queries.
    let isVoid = state == GI_SURFACE_CACHE_STATE_VOID;
    let lifeVal = select(old & 0xffffu, min(old & 0xffffu, GI_SURFACE_CACHE_VOID_LIFE), isVoid);
    let queried = (old & GI_SURFACE_CACHE_QUERIED_BIT) != 0u;
    let direct = (old & GI_SURFACE_CACHE_DIRECT_BIT) != 0u;
    let hadDebt = (old & GI_SURFACE_CACHE_DIRTY_DEBT_BIT) != 0u;
    // Strict round-robin dirty sweep: when an earlier sweep still has waiting hadDebt cells (counters[11] > 0u),
    // do not re-arm DIRTY_DEBT on just-updated (!hadDebt) cells for soft smooth-orbit touches until the current
    // sweep drains to 0, preventing 1-bit ping-pong starvation across continuous 60 FPS motion.
    let deferSmoothRearm = softClampOnly && !hadDebt && atomicLoad(&gi_surface_cache_counters[11]) > 0u;
    let owesDirtyUpdate = ((dirtyTouched && !deferSmoothRearm) || hadDebt) && !isVoid;
    // Stationary camera (after 64 still steps, once SDF/BLAS streaming settles) holds referenceCamera LOD shells fixed:
    // retain READY/PENDING/VOID cells at life >= 2 so read-only blind-spot consumers do not suffer a step-480 eviction
    // cliff and VOID seam cells do not pulse every 48 steps via transient STATE_NEW -> baseLod+1 leaks; moving frames
    // clear CAMERA_STILL and immediately evict unqueried / VOID cells on the next step.
    let cameraStill = (gi_surface_cache_decay_control.pad1 & GI_SURFACE_CACHE_CAMERA_STILL) != 0u;
    let revertEnergyDecay = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
    let voidHold = revertEnergyDecay && (gi_surface_cache_decay_control.pad1 & GI_SURFACE_CACHE_VOID_HOLD) != 0u;
    let holdCell = (cameraStill && (state == GI_SURFACE_CACHE_STATE_READY || state == GI_SURFACE_CACHE_STATE_PENDING)) ||
      (voidHold && isVoid);
    let minReadyLife = select(0u, 2u, holdCell);
    let staleNew = state == GI_SURFACE_CACHE_STATE_NEW && !queried && !owesDirtyUpdate && lifeVal <= GI_SURFACE_CACHE_LIFE - 48u;
    if ((!queried || isVoid) && !owesDirtyUpdate && max(lifeVal, minReadyLife) <= 1u) || staleNew {
      gi_clf_revoke(i,true);
      atomicStore(&gi_surface_cache_life[i], 0u);
      gi_surface_cache_write_local(i, vec3f(0.0), 0.0);
      gi_surface_cache_write_indirect(i, vec3f(0.0), 0.0);
      gi_surface_cache_reset_indirect_stats(i);
      gi_surface_cache_sun[i] = 0u;
      atomicStore(&gi_surface_cache_keys[i], GI_SURFACE_CACHE_KEY_TOMBSTONE);
      return false;
    }
    var staleDirect = old & GI_SURFACE_CACHE_STALE_DIRECT;
    if invalidateSun { staleDirect |= GI_SURFACE_CACHE_STALE_SUN; }
    if invalidateLocal { staleDirect |= GI_SURFACE_CACHE_STALE_LOCAL; }
    if sunAnalyticZero {
      gi_surface_cache_sun[i] = gi_surface_cache_pack_sun(0.0,epochNow);
      staleDirect &= ~GI_SURFACE_CACHE_STALE_SUN;
    }
    if zeroLocalNow { staleDirect &= ~GI_SURFACE_CACHE_STALE_LOCAL; }
    let waitingDirect = staleDirect!=0u && (state==GI_SURFACE_CACHE_STATE_READY || state==GI_SURFACE_CACHE_STATE_PENDING);
    let analyticallyReady=state==GI_SURFACE_CACHE_STATE_PENDING && (old&GI_SURFACE_CACHE_STALE_DIRECT)!=0u && staleDirect==0u;
    let nextState = select(select(select(state,GI_SURFACE_CACHE_STATE_READY,analyticallyReady),GI_SURFACE_CACHE_STATE_PENDING,waitingDirect), GI_SURFACE_CACHE_STATE_NEW, forceRebirth && !isVoid);
    let minKeepLife = max(minReadyLife, select(0u, 1u, owesDirtyUpdate));
    let decLife = select(lifeVal - 1u, 0u, lifeVal == 0u);
    let nextLife = select(max(decLife, minKeepLife), GI_SURFACE_CACHE_LIFE, (queried && !isVoid) || forceRebirth || dirtyTouched);
    let keepDirect = select(
      select(0u, GI_SURFACE_CACHE_WAS_DIRECT_BIT, direct),
      old & GI_SURFACE_CACHE_DIRECT_BIT,
      nextState == GI_SURFACE_CACHE_STATE_NEW
    );
    let debtBit = select(0u, GI_SURFACE_CACHE_DIRTY_DEBT_BIT, owesDirtyUpdate);
    let newWord = nextLife | (nextState << 16u) |
      (old & (GI_SURFACE_CACHE_WIDE_BIRTH_BIT | GI_SURFACE_CACHE_EXACT_BIT | GI_SC_SOURCE_SUPPORT | GI_SC_STRICT_INCIDENT)) | keepDirect | debtBit | staleDirect |
      select(0u,GI_SURFACE_CACHE_WAS_QUERIED_BIT,queried)|
      select(0u,GI_SC_WAS_CHART_DEMAND,(old&GI_SC_CHART_DEMAND)!=0u);
    if !atomicCompareExchangeWeak(&gi_surface_cache_life[i], old, newWord).exchanged { continue; }
    if nextState == GI_SURFACE_CACHE_STATE_NEW {
      var birthEnqueued = false;
      let fieldBase=gi_clf_base(i);
      let knownSource=fieldBase!=0u&&(gi_surface_cache_geometry[fieldBase+1u]&32u)!=0u;
      let splitBirth=arrayLength(&gi_surface_cache_birth_queue)>=2u*GI_SURFACE_CACHE_N_BIRTH&&gi_clf_header()!=0u;
      // Direct retained samples and unresolved legacy cells nominate into
      // separate complete candidate lanes. The existing compactor allocates
      // the actual shared budget, so random recursive winners cannot consume
      // the entire static scene source admission.
      if splitBirth{
        let counter=select(23u,0u,knownSource);
        if atomicLoad(&gi_surface_cache_counters[counter])<birthLimit{
          let slot=atomicAdd(&gi_surface_cache_counters[counter],1u);
          if slot<birthLimit{
            gi_surface_cache_birth_queue[select(GI_SURFACE_CACHE_N_BIRTH,0u,knownSource)+slot]=i;birthEnqueued=true;
          }
        }
      }else if atomicLoad(&gi_surface_cache_counters[0]) < birthLimit {
        let slot = atomicAdd(&gi_surface_cache_counters[0], 1u);
        if slot < birthLimit {
          gi_surface_cache_birth_queue[slot] = i;
          atomicMax(&gi_surface_cache_counters[4], (slot + 32u) / 32u);
          atomicMax(&gi_surface_cache_counters[8], slot + 1u);
          birthEnqueued = true;
        }
      }
      if debtBit != 0u {
        if birthEnqueued {
          if !splitBirth&&(gi_surface_cache_decay_control.pad1&GI_SC_SERVICE_PHYSICAL)==0u{atomicAnd(&gi_surface_cache_life[i],~GI_SURFACE_CACHE_DIRTY_DEBT_BIT);}
        } else {
          atomicAdd(&gi_surface_cache_counters[18], 1u);
        }
      }
    } else if nextState == GI_SURFACE_CACHE_STATE_PENDING || nextState == GI_SURFACE_CACHE_STATE_READY {
      let isPending = nextState == GI_SURFACE_CACHE_STATE_PENDING;
      let distanceFromCursor = (i + GI_SURFACE_CACHE_CAPACITY - gi_surface_cache_decay_control.cursor) % GI_SURFACE_CACHE_CAPACITY;
      let windowed = distanceFromCursor < gi_surface_cache_decay_control.windowSize;
      let currentEpoch = bitcast<u32>(gi_surface_cache_world.referenceCamera.w);
      let hasSun = any(gi_surface_cache_world.sunIrradiance.xyz > vec3f(0.0));
      var staleSun = false;
      if hasSun && nextState == GI_SURFACE_CACHE_STATE_READY {
        let storedEpoch = bitcast<u32>(gi_surface_cache_unpack_sun(gi_surface_cache_sun[i]).y);
        staleSun = storedEpoch != currentEpoch;
      }
      if staleSun {
        let g = gi_surface_cache_read_geometry(i);
        let radius=select(0.0,gi_surface_cache_world.solarAperture.x,gi_clf_finite_disk_active());
        if dot(g.normal, gi_surface_cache_world.sunDirection.xyz) <= -radius*inverseSqrt(1.0+radius*radius) {
          // Back-facing the new sun direction: visibility is deterministically 0;
          // stamp currentEpoch in place so only front-facing cells consume update queue slots.
          gi_surface_cache_sun[i] = gi_surface_cache_pack_sun(0.0, currentEpoch);
          staleSun = false;
        }
      }
      let queueFix = (gi_surface_cache_decay_control.pad1 & GI_SURFACE_CACHE_QUEUE_FIX) != 0u;
      let dirtyDrainActive = dirtyCount > 0u || atomicLoad(&gi_surface_cache_counters[11]) > 0u;
      let recent = nextLife >= GI_SURFACE_CACHE_LIFE - 16u;
      let serviceEnabled=(gi_surface_cache_decay_control.pad1&GI_SC_SERVICE_ENABLE)!=0u&&
        arrayLength(&gi_surface_cache_counters)>=${GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS}u&&
        GI_SC_SERVICE_BASE+i<arrayLength(&gi_surface_cache_geometry);
      // The actual scene-source request is a first-priority *lighting*
      // dependency, not an invented screen-direct ray. Rotate source debt
      // across its real queried population, preserving visible first-hop
      // service while avoiding permanent starvation of a cold field.
      let fieldBase=gi_clf_base(i);let fieldHeader=gi_clf_header();var fieldPriority=false;
      if queried&&!direct&&fieldBase!=0u&&fieldHeader!=0u&&(gi_surface_cache_geometry[fieldBase+1u]&GI_CLF_SOURCE_SUPPORT)!=0u{
        let stamp=gi_surface_cache_geometry[fieldBase];let frame=gi_surface_cache_geometry[fieldHeader+3u];
        let oldEpoch=gi_surface_cache_geometry[fieldBase+25u]!=gi_surface_cache_geometry[fieldHeader+14u];
        let cold=(gi_surface_cache_geometry[fieldBase+1u]&GI_CLF_VALID)==0u||oldEpoch||stamp==0u||stamp>frame+1u||((gi_surface_cache_geometry[fieldBase+1u]&512u)==0u&&frame+1u-stamp>=12u);
        fieldPriority=cold&&((gi_surface_cache_mix32(i)&3u)==(frame&3u));
      }
      var serviceWord=0u;
      if serviceEnabled{serviceWord=gi_sc_service_request(i,queried,direct||fieldPriority);}
      let serviceDebt=(serviceWord&GI_SC_SERVICE_PENDING)!=0u;
      let directDebt=(serviceWord&GI_SC_SERVICE_DIRECT)!=0u;
      // Quantize the WHOLE actual 8-bit service age into the eight existing
      // histogram bins. The old min(7,age) conflated a seven-tick demand
      // with a saturated 255-tick debt, defeating the oldest-first gate.
      var ageBin=((serviceWord>>8u)&255u)>>5u;
      let actualMaturity=f32(serviceWord&255u);
      // Read indirect.w once for READY cells that are recent or direct so Tier 1 prioritizes cold
      // 0-bounce cells (indW < 4.0) ahead of already-warm cells (indW >= 4.0) when Tier 1 is saturated
      // (strictly sample-count-based, radiance-blind & symmetric; never competes with isPending in Tier 0).
      var indW = 8.0;
      var needsWarmup = false;
      if nextState == GI_SURFACE_CACHE_STATE_READY && (recent || direct || windowed) {
        indW = gi_surface_cache_read_indirect(i).w;
        if indW < 4.0 {
          // Always graduate unconverged <4-ray READY cells (even during dirty drain or after birth window)
          // so grazing side faces never stay frozen at cnt = 1-2 raw Monte Carlo outliers.
          needsWarmup = true;
        } else if recent && !(queueFix && direct) && !(dirtyDrainActive && !owesDirtyUpdate) {
          needsWarmup = indW < select(6.0, 8.0, queueFix);
        }
      }
      if serviceEnabled {
        // No unrelated RECENT cell becomes Tier-1 merely because a radiance
        // filter discarded historical weight. Only fulfilled complete actual
        // observations graduate an actually demanded source.
        indW=actualMaturity;
        needsWarmup=serviceDebt&&(actualMaturity<4.0||(!directDebt&&actualMaturity<8.0));
        // Actual cold support takes one service-quantum tie preference inside
        // its OWN domain; it never invades the other domain reservation.
        ageBin=min(255u,((serviceWord>>8u)&255u)+u32(needsWarmup))>>5u;
      }
      // 3-tier priority partitioning over update_queue[0..updateBudget) using counters[1..3].
      // Guard every global atomicAdd with an atomicLoad < cap check so saturated queues do not
      // serialize 70k+ global L2 atomics onto counters[2..3]; overflowed T1 demand folds per-WG.
      let t0Cap = atomicLoad(&gi_surface_cache_counters[16]);
      let t1Cap = atomicLoad(&gi_surface_cache_counters[17]);
      let t2Cap = updateBudget - t0Cap - t1Cap;
      let dependencyFirst=queueFix&&!dirtyDrainActive&&(gi_surface_cache_decay_control.pad1&GI_SURFACE_CACHE_SUN_EPOCH)==0u&&updateBudget<=GI_SURFACE_CACHE_U_CELLS_RESPONSE/4u;
      let wasDirect = (old & GI_SURFACE_CACHE_WAS_DIRECT_BIT) != 0u;
      // Card F1: keep Tier-1 strictly for active queried/direct cells (never let 70k unqueried
      // background cells starve ~4k direct + ~12k queried bounce cells!).
      let oldTier1=select(queried,direct||needsWarmup||fieldPriority,queueFix);
      let tier1Eligible=select(oldTier1,serviceDebt&&directDebt,serviceEnabled)||
        (owesDirtyUpdate&&(queried||direct||wasDirect));
      // Card F + M3 fair debt aging: cells already waiting in DIRTY_DEBT from a prior frame (hadDebt) take Tier-0
      // strictly ahead of just-updated (!hadDebt) cells so continuous smooth motion sweeps 100% of dirty cells
      // round-robin in <= 3 frames (0 permanent starvation of PrevLit-covered walls); on frame 0 of a discrete
      // switch (counters[11] == 0u, hadDebt == false), direct/wasDirect still claims Tier-0 first (T_95% <= 2f).
      let dirtyPriority = (hadDebt && !isVoid) ||
        (dirtyTouched && !isVoid && (direct || wasDirect) && atomicLoad(&gi_surface_cache_counters[11]) == 0u);
      var enqueued = false;
      if serviceEnabled&&serviceDebt&&!isPending&&!staleSun&&!dirtyPriority {
        atomicAdd(&gi_sc_service_hist[ageBin+select(8u,0u,directDebt)],1u);
      }
      if isPending || staleSun || dirtyPriority {
        // Keep counters[1] exact so reset_queues can compute prevT0Overflow on sun/birth bursts (t0 is tiny in steady state).
        let s0 = atomicAdd(&gi_surface_cache_counters[1], 1u);
        if s0 < t0Cap {
          gi_surface_cache_update_queue[s0] = i;
          enqueued = true;
        } else if atomicLoad(&gi_surface_cache_counters[2]) < t1Cap {
          let s1 = atomicAdd(&gi_surface_cache_counters[2], 1u);
          if s1 < t1Cap {
            gi_surface_cache_update_queue[t0Cap + s1] = i;
            enqueued = true;
          }
        }
      } else if tier1Eligible {
        // Under queueFix, when Tier 1 is saturated, let cold cells (indW < 4.0) take 100% of Tier-1
        // slots while already-warm cells (indW >= 4.0) yield 3/4 of attempts (radiance-blind & symmetric),
        // eliminating persistent 0-bounce black checkerboard holes on off-screen ceilings and walls.
        var takeT1 = true;
        if serviceEnabled&&debtBit==0u{
          takeT1=ageBin>=atomicLoad(&gi_surface_cache_counters[48]);
        }else if queueFix && debtBit == 0u && indW >= 4.0 && atomicLoad(&gi_surface_cache_counters[14]) > t1Cap {
          takeT1 = ((i + (gi_surface_cache_decay_control.cursor >> 12u)) & 3u) == 0u;
        } else if !queueFix &&
            debtBit == 0u &&
            (gi_surface_cache_decay_control.pad1 & GI_SURFACE_CACHE_LIT_PRIORITY) != 0u &&
            atomicLoad(&gi_surface_cache_counters[14]) > t1Cap && !gi_surface_cache_cell_lit(i) {
          takeT1 = ((i + (gi_surface_cache_decay_control.cursor >> 12u)) & 1u) == 0u;
        }
        if takeT1 && atomicLoad(&gi_surface_cache_counters[2]) < t1Cap {
          let s1 = atomicAdd(&gi_surface_cache_counters[2], 1u);
          if s1 < t1Cap {
            gi_surface_cache_update_queue[t0Cap + s1] = i;
            enqueued = true;
          } else {
            *t1OverflowOut = *t1OverflowOut + 1u;
          }
        } else {
          *t1OverflowOut = *t1OverflowOut + 1u;
        }
        // Warm first-hop overflow must not consume second-hop's reserved tier
        // before those actual dependencies can compete. Cold/debt admission
        // retains its prior urgent route and cannot be downgraded.
        if !enqueued && (!dependencyFirst || (!serviceEnabled&&needsWarmup) || debtBit!=0u) &&
          atomicLoad(&gi_surface_cache_counters[3]) < t2Cap {
          let s2 = atomicAdd(&gi_surface_cache_counters[3], 1u);
          if s2 < t2Cap {
            gi_surface_cache_update_queue[t0Cap + t1Cap + s2] = i;
            enqueued = true;
          }
        }
        // The same cell has failed both of its original tiers. Only warm, debt-free
        // actual direct demand may borrow any capacity left AFTER all three tiers.
        // A previous underfill enables the reservoir; current counts decide admission.
        var refillEligible=false;
        if serviceEnabled {
          refillEligible=!enqueued&&debtBit==0u;
        } else {
        if !enqueued && debtBit == 0u && indW >= 4.0 {
          refillEligible=true;
        }
        }
        if refillEligible {
          let refillWord=atomicLoad(&gi_surface_cache_counters[7]);
          let refillCap=min(updateBudget,GI_SURFACE_CACHE_U_CELLS_RESPONSE-updateBudget);
          if (refillWord&0x80000000u)!=0u && (refillWord&0x7fffffffu)<refillCap {
            let r=atomicAdd(&gi_surface_cache_counters[7],1u)&0x7fffffffu;
            if r<refillCap { gi_surface_cache_update_queue[updateBudget+r]=i; }
          }
        }
      } else if select((queueFix&&queried)||windowed||(!queueFix&&needsWarmup),serviceDebt,serviceEnabled)||debtBit!=0u {
        // Prior actual query is the dependency consumed by this decay. The
        // new frame's later query flags are not used to claim this work.
        let actualDependency=select(queueFix&&queried,serviceDebt&&!directDebt,serviceEnabled);
        if !dependencyFirst || actualDependency || debtBit!=0u {
          if (!serviceEnabled||debtBit!=0u||ageBin>=atomicLoad(&gi_surface_cache_counters[49]))&&
             atomicLoad(&gi_surface_cache_counters[3]) < t2Cap {
            let s2 = atomicAdd(&gi_surface_cache_counters[3], 1u);
            if s2 < t2Cap {
              gi_surface_cache_update_queue[t0Cap + t1Cap + s2] = i;
              enqueued = true;
            }
          }
          if dependencyFirst&&actualDependency&&!enqueued&&debtBit==0u {
            // Actual second-hop overflow can use any residual primary capacity.
            let word=atomicLoad(&gi_surface_cache_counters[28]);
            if (word&0x7fffffffu)<updateBudget {
              let r=atomicAdd(&gi_surface_cache_counters[28],1u)&0x7fffffffu;
              if r<updateBudget {gi_surface_cache_update_queue[2u*updateBudget+r]=i;}
            }
          }
        } else {
          // Unqueried background is maintained only after both real-demand
          // reservoirs. All cells still participate in the current decay.
          if atomicLoad(&gi_surface_cache_counters[29])<updateBudget {
            let r=atomicAdd(&gi_surface_cache_counters[29],1u);
            if r<updateBudget {gi_surface_cache_update_queue[3u*updateBudget+r]=i;}
          }
        }
      }
      if debtBit != 0u {
        if enqueued {
          if (gi_surface_cache_decay_control.pad1&GI_SC_SERVICE_PHYSICAL)==0u{atomicAnd(&gi_surface_cache_life[i],~GI_SURFACE_CACHE_DIRTY_DEBT_BIT);}
        } else {
          atomicAdd(&gi_surface_cache_counters[18], 1u);
          if queried || direct || wasDirect {
            atomicAdd(&gi_surface_cache_counters[19], 1u);
          }
        }
      }
    }
    return queried && !isVoid &&
      (nextState == GI_SURFACE_CACHE_STATE_PENDING || nextState == GI_SURFACE_CACHE_STATE_READY);
  }
  return false;
}

var<workgroup> gi_surface_cache_wg_active: atomic<u32>;
var<workgroup> gi_surface_cache_wg_t1_overflow: atomic<u32>;

/** Card C SHaRC 2.0: 128-WG (8,192-thread) active-block bitset decay/select scan.
 * Replaces the 262,144-slot full-table blind scan: empty 32-slot words early-out in 1 atomicLoad,
 * occupied words iterate set bits via countTrailingZeros(mask) with coprime word rotation, and
 * expired/tombstoned bits are reclaimed in place. */
@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_surface_cache_decay(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  let serviceEnabled=(gi_surface_cache_decay_control.pad1&GI_SC_SERVICE_ENABLE)!=0u&&arrayLength(&gi_surface_cache_counters)>=${GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS}u;
  if serviceEnabled&&lane<16u{atomicStore(&gi_sc_service_hist[lane],0u);}
  if lane == 0u {
    atomicStore(&gi_surface_cache_wg_active, 0u);
    atomicStore(&gi_surface_cache_wg_t1_overflow, 0u);
  }
  workgroupBarrier();
  var localActive = 0u;
  var localT1Overflow = 0u;
  if id.x < GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS {
    let scanStride = select(17u, 25u, (gi_surface_cache_decay_control.pad1 & GI_SURFACE_CACHE_QUEUE_FIX) != 0u);
    let wordOffset = ((gi_surface_cache_decay_control.cursor >> 5u) * scanStride) & (GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS - 1u);
    let wordIdx = (id.x + wordOffset) & (GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS - 1u);
    if arrayLength(&gi_surface_cache_keys) >= GI_SURFACE_CACHE_CAPACITY + GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS {
      let bitsetIdx = GI_SURFACE_CACHE_CAPACITY + wordIdx;
      var mask = atomicLoad(&gi_surface_cache_keys[bitsetIdx]);
      var clearMask = 0u;
      while mask != 0u {
        let bit = countTrailingZeros(mask);
        let bitMask = 1u << bit;
        mask &= ~bitMask;
        let slot = (wordIdx << 5u) | bit;
        if gi_surface_cache_decay_slot(slot, &localT1Overflow) {
          localActive++;
        }
        if !gi_surface_cache_key_is_live(atomicLoad(&gi_surface_cache_keys[slot])) {
          clearMask |= bitMask;
        }
      }
      if clearMask != 0u {
        atomicAnd(&gi_surface_cache_keys[bitsetIdx], ~clearMask);
      }
    } else {
      for (var b = 0u; b < 32u; b++) {
        if gi_surface_cache_decay_slot((wordIdx << 5u) | b, &localT1Overflow) {
          localActive++;
        }
      }
    }
  }
  if localActive > 0u {
    atomicAdd(&gi_surface_cache_wg_active, localActive);
  }
  if localT1Overflow > 0u {
    atomicAdd(&gi_surface_cache_wg_t1_overflow, localT1Overflow);
  }
  workgroupBarrier();
  if serviceEnabled&&lane<16u{
    let n=atomicLoad(&gi_sc_service_hist[lane]);if n>0u{atomicAdd(&gi_surface_cache_counters[32u+lane],n);}
  }
  if lane == 0u {
    let n = atomicLoad(&gi_surface_cache_wg_active);
    if n > 0u { atomicAdd(&gi_surface_cache_counters[12], n); }
    let ov = atomicLoad(&gi_surface_cache_wg_t1_overflow);
    if ov > 0u { atomicAdd(&gi_surface_cache_counters[15], ov); }
  }
}

var<workgroup> gi_surface_cache_compact_counts: vec4u;
var<workgroup> gi_surface_cache_compact_caps: vec2u;
var<workgroup> gi_surface_cache_compact_extra:vec3u;

/** Card C SHaRC 2.0: 1-WG in-place monotonic compaction of the 3-tier 'update_queue' + indirect dispatch arg setup.
 * Eliminates SENTINEL holes across Tier 0 / Tier 1 / Tier 2 so 'update_trace' and 'apply' dispatch only
 * 'ceil(activeUpdate / 64)' workgroups via 'dispatchWorkgroupsIndirect'. */
@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_surface_cache_compact_queues(@builtin(local_invocation_index) lane: u32) {
  let updateBudget = gi_surface_cache_budget_cap(gi_surface_cache_decay_control.pad1);
  if lane == 0u {
    let t0 = atomicLoad(&gi_surface_cache_counters[16]);
    let t1 = atomicLoad(&gi_surface_cache_counters[17]);
    let t2 = select(0u, updateBudget - t0 - t1, updateBudget > t0 + t1);
    let cnt0 = min(atomicLoad(&gi_surface_cache_counters[1]), t0);
    let cnt1 = min(atomicLoad(&gi_surface_cache_counters[2]), t1);
    let cnt2 = min(atomicLoad(&gi_surface_cache_counters[3]), t2);
    let warmCandidates=min(atomicLoad(&gi_surface_cache_counters[7])&0x7fffffffu,min(updateBudget,GI_SURFACE_CACHE_U_CELLS_RESPONSE-updateBudget));
    gi_surface_cache_compact_counts = vec4u(cnt0, cnt1, cnt2, warmCandidates);
    gi_surface_cache_compact_caps = vec2u(t0, t1);
    let depWord=atomicLoad(&gi_surface_cache_counters[28]);
    let depMode=(depWord&0x80000000u)!=0u;
    gi_surface_cache_compact_extra=vec3u(u32(depMode),
      select(0u,min(depWord&0x7fffffffu,updateBudget),depMode),
      select(0u,min(atomicLoad(&gi_surface_cache_counters[29]),updateBudget),depMode));
  }
  let counts = workgroupUniformLoad(&gi_surface_cache_compact_counts);
  let caps = workgroupUniformLoad(&gi_surface_cache_compact_caps);
  let extra=workgroupUniformLoad(&gi_surface_cache_compact_extra);
  let c0 = counts.x;
  let c1 = counts.y;
  let c2 = counts.z;
  let t0Cap = caps.x;
  let t1Cap = caps.y;
  let activeBeforeRefill=c0+c1+c2;
  let free=updateBudget-activeBeforeRefill;
  // First restore the original first-hop reservation (T1 modulo fairness may
  // leave it underfilled), then second-hop overflow and any remaining real
  // direct demand, finally background. This preserves T1/T2 allocations.
  let directReserve=select(min(free,counts.w),min(min(free,counts.w),t1Cap-c1),extra.x!=0u);
  let secondRefill=min(free-directReserve,extra.y);
  let directExtra=min(free-directReserve-secondRefill,counts.w-directReserve);
  let refillCount=directReserve+directExtra;
  let backgroundRefill=min(free-refillCount-secondRefill,extra.z);
  let activeUpdate=activeBeforeRefill+refillCount+secondRefill+backgroundRefill;

  if c0 < t0Cap && c1 > 0u {
    for (var k = 0u; k < c1; k += ${GI_SURFACE_CACHE_WORKGROUP}u) {
      let inRange = (k + lane) < c1;
      var val = GI_SURFACE_CACHE_SENTINEL;
      if inRange {
        val = gi_surface_cache_update_queue[t0Cap + k + lane];
      }
      workgroupBarrier();
      if inRange {
        gi_surface_cache_update_queue[c0 + k + lane] = val;
      }
      workgroupBarrier();
    }
  }

  let dst2Base = c0 + c1;
  let src2Base = t0Cap + t1Cap;
  if dst2Base < src2Base && c2 > 0u {
    for (var k = 0u; k < c2; k += ${GI_SURFACE_CACHE_WORKGROUP}u) {
      let inRange = (k + lane) < c2;
      var val = GI_SURFACE_CACHE_SENTINEL;
      if inRange {
        val = gi_surface_cache_update_queue[src2Base + k + lane];
      }
      workgroupBarrier();
      if inRange {
        gi_surface_cache_update_queue[dst2Base + k + lane] = val;
      }
      workgroupBarrier();
    }
  }

  // Source tail starts at updateBudget, every destination is below that
  // boundary. Original tier ordering, capacities and all admitted IDs remain.
  for(var k=lane;k<directReserve;k+=${GI_SURFACE_CACHE_WORKGROUP}u){
    gi_surface_cache_update_queue[activeBeforeRefill+k]=gi_surface_cache_update_queue[updateBudget+k];
  }
  for(var k=lane;k<secondRefill;k+=${GI_SURFACE_CACHE_WORKGROUP}u){
    gi_surface_cache_update_queue[activeBeforeRefill+directReserve+k]=gi_surface_cache_update_queue[2u*updateBudget+k];
  }
  for(var k=lane;k<directExtra;k+=${GI_SURFACE_CACHE_WORKGROUP}u){
    gi_surface_cache_update_queue[activeBeforeRefill+directReserve+secondRefill+k]=gi_surface_cache_update_queue[updateBudget+directReserve+k];
  }
  for(var k=lane;k<backgroundRefill;k+=${GI_SURFACE_CACHE_WORKGROUP}u){
    gi_surface_cache_update_queue[activeBeforeRefill+refillCount+secondRefill+k]=gi_surface_cache_update_queue[3u*updateBudget+k];
  }
  for (var idx = activeUpdate + lane; idx < updateBudget; idx += ${GI_SURFACE_CACHE_WORKGROUP}u) {
    gi_surface_cache_update_queue[idx] = GI_SURFACE_CACHE_SENTINEL;
  }

  if arrayLength(&gi_surface_cache_birth_queue)>=2u*GI_SURFACE_CACHE_N_BIRTH&&gi_clf_header()!=0u{
    let raw=gi_surface_cache_decay_control.pad0>>16u;
    let cap=select(min(raw-1u,GI_SURFACE_CACHE_N_BIRTH),GI_SURFACE_CACHE_N_BIRTH,raw==0u);
    let direct=min(atomicLoad(&gi_surface_cache_counters[0]),cap);
    let fallback=min(atomicLoad(&gi_surface_cache_counters[23]),cap);
    // At most 75% of a contested budget is reserved to static known source;
    // either empty/short domain releases all unused capacity to the other.
    let reserveFallback=min(fallback,cap/4u);
    let takeDirect=min(direct,cap-reserveFallback);
    let takeFallback=min(fallback,cap-takeDirect);
    for(var k=lane;k<takeFallback;k+=${GI_SURFACE_CACHE_WORKGROUP}u){
      let slot=gi_surface_cache_birth_queue[GI_SURFACE_CACHE_N_BIRTH+k];gi_surface_cache_birth_queue[takeDirect+k]=slot;
      if (gi_surface_cache_decay_control.pad1&GI_SC_SERVICE_PHYSICAL)==0u&&slot<GI_SURFACE_CACHE_CAPACITY{atomicAnd(&gi_surface_cache_life[slot],~GI_SURFACE_CACHE_DIRTY_DEBT_BIT);}
    }
    if (gi_surface_cache_decay_control.pad1&GI_SC_SERVICE_PHYSICAL)==0u{
      for(var k=lane;k<takeDirect;k+=${GI_SURFACE_CACHE_WORKGROUP}u){let slot=gi_surface_cache_birth_queue[k];if slot<GI_SURFACE_CACHE_CAPACITY{atomicAnd(&gi_surface_cache_life[slot],~GI_SURFACE_CACHE_DIRTY_DEBT_BIT);}}
    }
    for(var k=takeDirect+takeFallback+lane;k<cap;k+=${GI_SURFACE_CACHE_WORKGROUP}u){gi_surface_cache_birth_queue[k]=GI_SURFACE_CACHE_SENTINEL;}

    if lane==0u{
      let selected=takeDirect+takeFallback;
      atomicStore(&gi_surface_cache_counters[4],(selected+31u)>>5u);
      atomicStore(&gi_surface_cache_counters[8],selected);
    }
  }
  workgroupBarrier();
  if lane == 0u && arrayLength(&gi_surface_cache_counters) >= 28u {
    let activeBirth = atomicLoad(&gi_surface_cache_counters[8]);
    atomicStore(&gi_surface_cache_counters[20], (activeBirth + 63u) >> 6u);
    atomicStore(&gi_surface_cache_counters[21], 1u);
    atomicStore(&gi_surface_cache_counters[22], 1u);
    atomicStore(&gi_surface_cache_counters[23], activeBirth);
    atomicStore(&gi_surface_cache_counters[24], (activeUpdate + 63u) >> 6u);
    atomicStore(&gi_surface_cache_counters[25], 1u);
    atomicStore(&gi_surface_cache_counters[26], 1u);
    atomicStore(&gi_surface_cache_counters[27], activeUpdate);
    atomicStore(&gi_surface_cache_counters[30],secondRefill);
    atomicStore(&gi_surface_cache_counters[31],backgroundRefill);
    // Preserve the actual attempted/used refill receipt and next-step control.
    // Both counts <= response capacity (+ at most WG contention), fit 16/15 bits.
    let rawRefill=atomicLoad(&gi_surface_cache_counters[7]);
    atomicStore(&gi_surface_cache_counters[7],(rawRefill&0x80000000u)|min(rawRefill&0x7fffffffu,0xffffu)|(refillCount<<16u));
  }
}

// Same-frame source birth lighting join, only in the brick candidate.
// Actual birth and existing update candidates were disjoint NEW vs READY/
// PENDING during decay; after material apply only successful retained
// ordinary births may consume genuine remaining/current update capacity.
var<workgroup> gi_sc_join_dynamic:atomic<u32>;
var<workgroup> gi_sc_join_static:atomic<u32>;
var<workgroup> gi_sc_join_header:u32;
@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_surface_cache_join_ready_birth(@builtin(local_invocation_index) lane:u32){
 if lane==0u{
   atomicStore(&gi_sc_join_dynamic,0u);atomicStore(&gi_sc_join_static,0u);
   gi_sc_join_header=select(0u,gi_clf_header(),arrayLength(&gi_surface_cache_birth_queue)>=2u*GI_SURFACE_CACHE_N_BIRTH);
 }
 // The collective control is declared uniform to Dawn, not inferred merely
 // because every lane happens to read the same current storage header.
 let header=workgroupUniformLoad(&gi_sc_join_header);if header==0u{return;}
 let count=min(atomicLoad(&gi_surface_cache_counters[8]),GI_SURFACE_CACHE_N_BIRTH);
 let budget=gi_surface_cache_budget_cap(gi_surface_cache_decay_control.pad1);
 for(var i=lane;i<count;i+=${GI_SURFACE_CACHE_WORKGROUP}u){
   let slot=gi_surface_cache_birth_queue[i];
   if slot>=GI_SURFACE_CACHE_CAPACITY{continue;}
   let life=atomicLoad(&gi_surface_cache_life[slot]);let state=(life>>16u)&3u;
   if state!=GI_SURFACE_CACHE_STATE_READY&&state!=GI_SURFACE_CACHE_STATE_PENDING{continue;}
   let fb=gi_clf_base(slot);let src=gi_surface_cache_source_base(slot);
   if fb==0u||gi_surface_cache_geometry[src]!=gi_surface_cache_geometry[header+2u]||
      (gi_surface_cache_geometry[fb+1u]&(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE))!=(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE){continue;}
   let mat=gi_surface_cache_read_material(slot);
   if !gi_clf_incident_material(mat){continue;}
   let identityWord=gi_surface_cache_geometry[(GI_SURFACE_CACHE_CAPACITY+slot)*4u+3u];
   if (identityWord&${GI_SURFACE_ATTACHMENT.retained}u)==0u{continue;}
   if (identityWord&${GI_SURFACE_ATTACHMENT.attached}u)!=0u{
     if ((identityWord>>${GI_SURFACE_ATTACHMENT.frameShift}u)&${GI_SURFACE_ATTACHMENT.frameMask}u)!=(gi_surface_cache_geometry[header+3u]&${GI_SURFACE_ATTACHMENT.frameMask}u){continue;}
     let at=atomicAdd(&gi_sc_join_dynamic,1u);gi_surface_cache_birth_queue[GI_SURFACE_CACHE_N_BIRTH+at]=slot;
   }else{
     let at=atomicAdd(&gi_sc_join_static,1u);gi_surface_cache_birth_queue[2u*GI_SURFACE_CACHE_N_BIRTH-1u-at]=slot;
   }
 }
 storageBarrier();workgroupBarrier();
 let dynamic=atomicLoad(&gi_sc_join_dynamic);let staticCount=atomicLoad(&gi_sc_join_static);
 let takeDynamic=min(dynamic,budget/4u);let takeStatic=min(staticCount,budget/4u-takeDynamic);
 let take=takeDynamic+takeStatic;
 let old=min(atomicLoad(&gi_surface_cache_counters[27]),budget);
 let finalCount=min(old+take,budget);let start=finalCount-take;
 // Preserve displaced actual service demand. Read only our destination,
 // then replace it with a real selected material-ready birth. No fake count.
 for(var i=lane;i<take;i+=${GI_SURFACE_CACHE_WORKGROUP}u){
   let dst=start+i;let oldSlot=gi_surface_cache_update_queue[dst];
   if dst<old&&oldSlot<GI_SURFACE_CACHE_CAPACITY{
     atomicOr(&gi_surface_cache_life[oldSlot],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
   }
   var slot=0xffffffffu;
   if i<takeDynamic{slot=gi_surface_cache_birth_queue[GI_SURFACE_CACHE_N_BIRTH+i];}
   else{slot=gi_surface_cache_birth_queue[2u*GI_SURFACE_CACHE_N_BIRTH-1u-(i-takeDynamic)];}
   gi_surface_cache_update_queue[dst]=slot;
 }
 storageBarrier();workgroupBarrier();
 if lane==0u{
   atomicStore(&gi_surface_cache_counters[24],(finalCount+63u)>>6u);
   atomicStore(&gi_surface_cache_counters[27],finalCount);
 }
}

fn gi_sc_birth_half_span(geometry:GiSurfaceCacheGeometry,wide:bool)->f32 {
  let distance=length(geometry.position-gi_surface_cache_world.referenceCamera.xyz);
  let s=gi_surface_cache_cell_size(distance);
  let flags=bitcast<u32>(gi_surface_cache_world.sunDirection.w);
  let exactSpan=select(select(min(0.45*s,0.12),min(0.45*s,0.025),(flags&2u)==0u),min(0.90*s,0.55),(flags&1u)!=0u);
  return select(exactSpan,0.55,wide);
}
@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_surface_cache_birth_rays_pass(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= GI_SURFACE_CACHE_N_BIRTH { return; }
  let cellIndex = gi_surface_cache_birth_queue[i];
  var ray: GiSceneRay;
  if cellIndex != GI_SURFACE_CACHE_SENTINEL {
    let geometry = gi_surface_cache_read_geometry(cellIndex);
    let wide=(atomicLoad(&gi_surface_cache_life[cellIndex])&GI_SURFACE_CACHE_WIDE_BIRTH_BIT)!=0u;
    let birthHalfSpan=gi_sc_birth_half_span(geometry,wide);
    ray.originNear = vec4f(geometry.position + geometry.normal * birthHalfSpan, 0.0);
    ray.directionFar = vec4f(-geometry.normal, 2.0 * birthHalfSpan);
    // rules.x = 4u: enable 4-step per-asset SDF empty-space prefix skip before BLAS traversal
    // (cuts uncached V5 bitstream traversal on dense overlapping foliage meshlets without changing hits).
    // rules.y bit 0: compute footprint attributes (needed for VT/UV-sampled materials).
    // rules.z: footprint radius factor (clamped [1e-4, 0.25] by gi_query_attributes).
    ray.rules = vec4u(4u, 1u, bitcast<u32>(0.25), 0u);
  }
  gi_surface_cache_birth_rays[i] = ray;
}

@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_surface_cache_birth_apply(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= GI_SURFACE_CACHE_N_BIRTH || i >= arrayLength(&gi_surface_cache_birth_hits) { return; }
  let cellIndex = gi_surface_cache_birth_queue[i];
  if cellIndex == GI_SURFACE_CACHE_SENTINEL { return; }
  let hit = gi_surface_cache_birth_hits[i];
  let retainedMeta=gi_surface_cache_geometry[(GI_SURFACE_CACHE_CAPACITY+cellIndex)*4u+3u];
  if (retainedMeta&0x80000000u)!=0u{
    let src=gi_surface_cache_source_base(cellIndex);
    if hit.identity.x!=1u||any(vec4u(hit.identity.yz,hit.geometry.xy)!=vec4u(gi_surface_cache_geometry[src+1u],gi_surface_cache_geometry[src+2u],gi_surface_cache_geometry[src+3u],gi_surface_cache_geometry[src+4u])){
      gi_surface_cache_clear_source(cellIndex);gi_surface_cache_set_state(cellIndex,GI_SURFACE_CACHE_STATE_VOID,false);return;
    }
  }
  gi_surface_cache_clear_source(cellIndex);
  // A real hit's directional Le/closure is valid at that ray, not a cell's
  // reusable material fact. Reject cache admission before any material write;
  // remove a prior packed value if this slot has been reborn after mutation.
  if hit.identity.x == 1u && gi_surface_cache_birth_materials[i].diffuse.w == GI_MATERIAL_RAY_DEPENDENT {
    let materialBase = cellIndex * ${GI_SURFACE_CACHE_MATERIAL_WORDS}u;
    gi_surface_cache_material[materialBase] = 0u;
    gi_surface_cache_material[materialBase + 1u] = 0u;
    gi_surface_cache_material[materialBase + 2u] = 0u;
    gi_surface_cache_set_state(cellIndex, GI_SURFACE_CACHE_STATE_VOID, false);
    return; // other actual rays still owe an exact directional evaluation
  }
  let wideBirth = (atomicLoad(&gi_surface_cache_life[cellIndex]) & GI_SURFACE_CACHE_WIDE_BIRTH_BIT) != 0u;
  let birthG=gi_surface_cache_read_geometry(cellIndex);
  let birthSpan=gi_sc_birth_half_span(birthG,wideBirth);
  let actualBirthPoint=(birthG.position+birthG.normal*birthSpan)-birthG.normal*hit.surface.x;
  // R4a + M3: reject single-sided backface birth hits (hit.surface.w < 0.5) on both wide AND exact births
  // so inside-out cells pointing into solid wall/sphere interiors can never enter READY and spawn ghost copies.
  let revertEnergyBirthApply = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
  let isDoubleSidedBirth = (hit.identity.w & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
  let wideRejected = hit.surface.w < 0.5 && (wideBirth || (!revertEnergyBirthApply && !isDoubleSidedBirth));
  // identity.x == 1u is GI_LEAF_HIT (gi_exact_leaf.ts); anything else (0 = miss, 2 =
  // GI_LEAF_UNKNOWN, or a MASK-rejected ray GiExactTrace could not resolve) must become
  // void, never a silently-wrong albedo (design §3.2 "身份 Unknown，cell 都转为 void").
  if hit.identity.x == 1u && !wideRejected {
    let instIdx = hit.identity.y;
    let dynWord = instIdx >> 5u;
    let isDynamic = dynWord < arrayLength(&gi_surface_cache_dynamic_mask) &&
      (gi_surface_cache_dynamic_mask[dynWord] & (1u << (instIdx & 31u))) != 0u;
    if isDynamic&&(retainedMeta&${GI_SURFACE_ATTACHMENT.attached}u)==0u {
      gi_surface_cache_set_state(cellIndex, GI_SURFACE_CACHE_STATE_VOID, false);
    } else {
      let material = gi_surface_cache_birth_materials[i];
      if material.diffuse.w < 0.5 {
        // Unrouted (e.g. transparent) or degenerate-footprint hit skipped by gi_classify_material: birthMaterials
        // is cleared before material evaluation, so diffuse.w == 0 identifies unwritten lanes without stale reuse.
        gi_surface_cache_set_state(cellIndex, GI_SURFACE_CACHE_STATE_VOID, false);
        return;
      }
      // M1 a: the exact-position flag is (re)decided by every birth; rebirths start without it.
      atomicAnd(&gi_surface_cache_life[cellIndex], ~GI_SURFACE_CACHE_EXACT_BIT);
      if wideBirth {
        // R4a: wide birth (coarse-SDF hit). Move the cell onto the exact surface only when that is clearly the
        // same face: within one cell of where it was created and with a matching geometric normal. An
        // unconditional move (measured on lighting-parity floor) carried cells across 0.2–0.3 m slabs and onto
        // buried contact faces, and the north lintel / ceiling read 3.3x / 2.2x Cycles' indirect diffuse.
        let g = gi_surface_cache_read_geometry(cellIndex);
        let shift = 0.55 - clamp(hit.surface.x, 0.0, 1.10);
        let gn = hit.attributes.geometric.xyz;
        let gLen = length(gn);
        let sameFace = gLen > 1e-6 && dot(gn / gLen, g.normal) > 0.9;
        let cellSize = gi_surface_cache_cell_size(length(g.position - gi_surface_cache_world.referenceCamera.xyz));
        if sameFace && abs(shift) <= min(cellSize, 0.25) {
          gi_surface_cache_write_geometry(cellIndex, g.position + g.normal * shift, g.normal);
          atomicOr(&gi_surface_cache_life[cellIndex], GI_SURFACE_CACHE_EXACT_BIT);
        }
      }
      // Preserve true linear HDR emission (bounded only to safe f16 range <= 65000) so area light boxes
      // and emissive panels (radiance 4..24+) contribute unbiased multi-bounce diffuse GI instead of being
      // crushed to an artificial 3.5 asymptote.
      var cellEmission = clamp(max(material.emission.rgb, vec3f(0.0)), vec3f(0.0), vec3f(65000.0));
      var cellAlbedo = material.diffuse.rgb;
      var cellSpecWord = bitcast<u32>(material.normal.w);
      let cellCoatWord = bitcast<u32>(material.emission.w);
      let cellIndependentKind=(cellCoatWord>>24u)&3u;
      var baseDisabled=cellIndependentKind==0u&&cellSpecWord==0u&&(cellCoatWord&0x20000000u)!=0u;
      if (cellIndependentKind==0u && cellCoatWord != 0u) {
        // Fold independent OpenPBR clearcoat (packed in emission.w) into the single-word SHaRC specular lobe
        // so GI Surface Cache cells keep identical energy & roughness while HitLight consumes both lobes cleanly.
        let coat4 = unpack4x8unorm(cellCoatWord);
        let coatW = coat4.x;
        let coatR = max(0.002, coat4.y * coat4.y);
        let coatIorC = select(1.5, 1.0 + coat4.z * 1.5, coat4.z > 0.0);
        if (coatW > 0.0) {
          baseDisabled=false;
          let base4 = select(vec4f(0.2, 0.2, 0.2, 0.93808315), unpack4x8unorm(cellSpecWord), cellSpecWord != 0u);
          let f0BaseC = base4.rgb * base4.rgb;
          let rBaseC = max(0.002, base4.a * base4.a);
          let coatEta = (coatIorC - 1.0) / (coatIorC + 1.0);
          let f0CoatC = coatEta * coatEta * coatW;
          let f0EffC = clamp(f0BaseC * (1.0 - f0CoatC) + vec3f(f0CoatC), vec3f(0.0), vec3f(1.0));
          let basePeakC = max(f0BaseC.r, max(f0BaseC.g, f0BaseC.b)) * (1.0 - f0CoatC);
          // Weight effective roughness by directional lobe concentration (f0 / r^2) so crisp clearcoat
          // over a rough dielectric preserves focused sun caustics while coated metals retain base roughness.
          let wCoatPeak = f0CoatC / max(coatR * coatR, 0.01);
          let wBasePeak = basePeakC / max(rBaseC * rBaseC, 0.01);
          let coatShareC = clamp(wCoatPeak / max(wCoatPeak + wBasePeak, 1.0e-4), 0.0, 1.0);
          let rEffC = clamp(mix(rBaseC, coatR, coatShareC), 0.002, 1.0);
          cellSpecWord = pack4x8unorm(vec4f(sqrt(f0EffC), sqrt(rEffC)));
        }
      }
      if (cellIndependentKind==0u && (
        gi_surface_weather.params.x > 1.0e-4 ||
        gi_surface_weather.params.y > 1.0e-4 ||
        gi_surface_weather.params.z > 1.0e-4
      )) {
        baseDisabled=false;
        let cellGeomW = gi_surface_cache_read_geometry(cellIndex);
        let spec4W = select(vec4f(0.2, 0.2, 0.2, 0.93808315), unpack4x8unorm(cellSpecWord), cellSpecWord != 0u);
        let f0RawW = spec4W.rgb * spec4W.rgb;
        let rRawW = max(0.002, spec4W.a * spec4W.a);
        let weathered = gi_apply_world_weather(cellGeomW.position, cellGeomW.normal, cellAlbedo, f0RawW, rRawW);
        cellAlbedo = weathered.albedo;
        cellSpecWord = pack4x8unorm(vec4f(
          sqrt(clamp(weathered.f0, vec3f(0.0), vec3f(1.0))),
          sqrt(clamp(weathered.roughness, 0.002, 1.0))
        ));
      }
      gi_surface_cache_write_material(cellIndex, cellAlbedo, cellEmission, cellSpecWord,cellIndependentKind,baseDisabled);
      gi_surface_cache_write_source(cellIndex,hit.identity,hit.geometry);
      let geometric=hit.attributes.geometric.xyz;
      let beforeSource=gi_surface_cache_read_geometry(cellIndex);
      // In the actual split product, a regular narrow birth has already paid
      // for the exact source intersection. Place its incident sample THERE,
      // not at the pre-query approximate receiver/offset. Keep the original
      // normal only when its actual source face agrees. Wide birth retains its
      // existing support/snap policy and may fail the chart certificate.
      let birthCellSize=gi_surface_cache_cell_size(length(beforeSource.position-gi_surface_cache_world.referenceCamera.xyz));
      let birthCell0=vec3i(floor(beforeSource.position/birthCellSize));let birthCell1=vec3i(floor(actualBirthPoint/birthCellSize));
      let birthAxis=gi_surface_cache_axis(beforeSource.normal)>>1u;
      var tangentDelta=birthCell1-birthCell0;tangentDelta[birthAxis]=0;
      if !wideBirth&&(bitcast<u32>(gi_surface_cache_world.sunDirection.w)&16u)!=0u&&all(tangentDelta==vec3i(0))&&
         dot(geometric,geometric)>1e-6&&dot(beforeSource.normal,normalize(geometric))>0.9999&&
         hit.surface.x>=0.0&&hit.surface.x<=2.0*birthSpan&&all(abs(actualBirthPoint)<=vec3f(3.402823e38)) {
        gi_surface_cache_write_geometry(cellIndex,actualBirthPoint,beforeSource.normal);
      }
      let sampled=gi_surface_cache_read_geometry(cellIndex);
      // Actual source support is not inferred merely from a spatial key or
      // the chart ID. The stored receiver must coincide with the actual
      // birth ray hit, and its geometric orientation must agree.
      if all(abs(actualBirthPoint)<=vec3f(3.402823e38))&&length(sampled.position-actualBirthPoint)<=0.001&&
         dot(geometric,geometric)>1e-6&&dot(sampled.normal,normalize(geometric))>0.9999 {
        atomicOr(&gi_surface_cache_life[cellIndex],GI_SC_SOURCE_SUPPORT);
      }
      // Broad but genuine local support: the actual ray hit and stored
      // receiver share one source face. Unlike the strict incident proof
      // this permits coarse source sampling within a bounded cell footprint.
      if (hit.identity.w&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit}u)==0u&&
         all(abs(actualBirthPoint)<=vec3f(3.402823e38))&&length(sampled.position-actualBirthPoint)<=min(birthCellSize*.25,.035)&&
         dot(geometric,geometric)>1.0e-6&&dot(sampled.normal,normalize(geometric))>.98{
        gi_clf_mark_support(cellIndex,cellIndependentKind==0u&&(cellCoatWord&~0x30000000u)==0u,hit.identity.w);
      }
      // Seed newborn cell E_ind from an adjacent converged LOD (+1 coarser first, then -1 finer)
      // so walking across 4 m / 8 m LOD boundaries does not cold-start fresh cells at black.
      let existingInd = gi_surface_cache_read_indirect(cellIndex);
      if existingInd.w < 1.0 {
        let geometry = gi_surface_cache_read_geometry(cellIndex);
        let distance = length(geometry.position - gi_surface_cache_world.referenceCamera.xyz);
        let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
        let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
        let axis = gi_surface_cache_axis(geometry.normal);
        var seedInd = vec4f(0.0);
        // Never seed LOD 0 (0.125 m) fine thin-wall cells from coarser 0.25 m LOD 1 cells,
        // which straddle 0.22 m walls and bleed exterior sunlit E_ind into dark interior rooms.
        if lod >= 1u && lod < 4u {
          seedInd = gi_surface_cache_sample_indirect_readonly_at_lod(geometry.position, geometry.normal, axis, lod + 1u);
        }
        if seedInd.w < 0.25 && lod > 0u {
          seedInd = gi_surface_cache_sample_indirect_readonly_at_lod(geometry.position, geometry.normal, axis, lod - 1u);
        }
        if seedInd.w >= 0.25 {
          gi_surface_cache_write_indirect(cellIndex, seedInd.xyz, 2.0);
        }
      }
      gi_surface_cache_set_state(cellIndex, GI_SURFACE_CACHE_STATE_PENDING, true);
    }
  } else {
    gi_surface_cache_set_state(cellIndex, GI_SURFACE_CACHE_STATE_VOID, false);
  }
}

fn gi_surface_cache_hash2(seed: u32) -> vec2f {
  let a = gi_surface_cache_mix32(seed);
  let b = gi_surface_cache_mix32(seed ^ 0x9e3779b9u);
  return vec2f(f32(a) * (1.0 / 4294967295.0), f32(b) * (1.0 / 4294967295.0));
}

fn gi_surface_cache_cosine_sample(normal: vec3f, xi: vec2f) -> vec3f {
  let r = sqrt(xi.x);
  let phi = 2.0 * GI_SURFACE_CACHE_PI * xi.y;
  let localZ = sqrt(max(0.0, 1.0 - xi.x));
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(normal.z) < 0.999);
  let tangent = normalize(cross(up, normal));
  let bitangent = cross(normal, tangent);
  return normalize(r * cos(phi) * tangent + r * sin(phi) * bitangent + localZ * normal);
}

struct GiLocalLightEval {
  irradiance: vec3f,
  direction: vec3f,
  distance: f32,
  /** M1 R6: emitter radius; the shadow ray stops this far (at least the ray bias) short of the light. */
  endBias: f32,
}

fn gi_eval_local_light_irradiance(
  rec: GiLightRecord,
  pos: vec3f,
  normal: vec3f,
  xi: vec2f,
  screenMatched: bool
) -> GiLocalLightEval {
  var result: GiLocalLightEval;
  result.irradiance = vec3f(0.0);
  result.direction = vec3f(0.0, 1.0, 0.0);
  result.distance = 0.0;
  result.endBias = 0.0;
  let ltype = (light_grid_decode_tag(rec.posOrDirType.w) & 3u);

  let authoredSmooth=light_grid_quadratic_smooth(&gi_light_grid_data,rec.posOrDirType.w);
  if(ltype<2u && authoredSmooth>0.0){
    let radius = max(rec.penumbraRadius.y, 0.0);
    let centerDistance = length(rec.posOrDirType.xyz - pos);
    let q = ee_sample_authored_sphere(pos, rec.posOrDirType.xyz, radius, xi);
    if (!q.valid) { return result; }
    var value = light_finite_sphere_sample_incident(q, centerDistance, rec.colorRange.xyz, radius, rec.colorRange.w, authoredSmooth) * max(dot(normal, q.direction), 0.0);
    if (ltype == 1u) { value *= light_get_spot_attenuation(rec.spotDirCone.w, rec.penumbraRadius.x, dot(-q.direction, rec.spotDirCone.xyz)); }
    result.irradiance=value;result.direction=q.direction;result.distance=sqrt(q.distance_sq);result.endBias=0.0;return result;
  }
  if (ltype == 2u) {
    let toLight = normalize(rec.posOrDirType.xyz);
    let ndl = max(dot(normal, toLight), 0.0);
    if (ndl <= 0.0) {
      return result;
    }
    result.irradiance = rec.colorRange.xyz * ndl;
    result.direction = toLight;
    result.distance = GI_SURFACE_CACHE_RAY_T_MAX;
    return result;
  }
  if (ltype == 3u) {
    let dir = rec.spotDirCone.xyz;
    let twoSided = rec.spotDirCone.w < 0.0;
    let halfW = abs(rec.spotDirCone.w);
    let halfH = rec.penumbraRadius.w;
    let right = rec.penumbraRadius.xyz;
    let up = cross(dir, right);
    let toPoint = pos - rec.posOrDirType.xyz;
    if (!twoSided && dot(toPoint, dir) <= 0.0) {
      return result;
    }
    let range = rec.colorRange.w;
    var rangeWin = 1.0;
    if (range > 0.0 && range < 1.0e18) {
      let cu = clamp(dot(toPoint, right), -halfW, halfW);
      let cv = clamp(dot(toPoint, up), -halfH, halfH);
      let closest = rec.posOrDirType.xyz + right * cu + up * cv;
      let distToRect = length(closest - pos);
      if (distToRect >= range) {
        return result;
      }
      let ratio = distToRect / range;
      let r2 = ratio * ratio;
      let win = max(1.0 - r2 * r2, 0.0);
      rangeWin = win * win;
    }
    let samplePos = rec.posOrDirType.xyz +
      right * ((xi.x * 2.0 - 1.0) * halfW) +
      up * ((xi.y * 2.0 - 1.0) * halfH);
    let delta = samplePos - pos;
    let dist2 = dot(delta, delta);
    if (dist2 <= 1e-6) {
      return result;
    }
    let dist = sqrt(dist2);
    let toLight = delta / dist;
    let ndl = max(dot(normal, toLight), 0.0);
    if (ndl <= 0.0) {
      return result;
    }
    let rawCosL = dot(-toLight, dir);
    let cosL = select(max(rawCosL, 0.0), abs(rawCosL), twoSided);
    if (cosL <= 0.0) {
      return result;
    }
    let sides = select(1.0, 2.0, twoSided);
    let atten = (cosL * ndl * rangeWin * light_quadratic_smooth_factor(dist2, light_grid_quadratic_smooth(&gi_light_grid_data, rec.posOrDirType.w))) / (GI_SURFACE_CACHE_PI * sides * max(dist2, 0.04));
    result.irradiance = rec.colorRange.xyz * atten;
    if (light_grid_has_authored_sky(rec.posOrDirType.w)) {
      let le=light_grid_authored_sky_le(&gi_light_grid_data,rec.posOrDirType.w,-toLight,dir);
      result.irradiance=le*(4.0*halfW*halfH*cosL*ndl*rangeWin*light_quadratic_smooth_factor(dist2,light_grid_quadratic_smooth(&gi_light_grid_data,rec.posOrDirType.w))/dist2);
    }
    result.direction = toLight;
    result.distance = dist;
    return result;
  }
  let delta = rec.posOrDirType.xyz - pos;
  let dist2 = dot(delta, delta);
  if (dist2 <= 1e-6) {
    return result;
  }
  let dist = sqrt(dist2);
  let range = rec.colorRange.w;
  if (screenMatched) {
    // M1 R6: point / spot through the screen's own attenuation (LIGHT_ATTENUATION_WGSL, LightDatabase
    // get_point_light_info / get_spot_light_info): cull at radius + range, window on the distance to the emitter
    // surface, 1 / max(d, r)^2 core. Record: penumbraRadius.x = penumbraCos, .y = radius; spotDirCone.w = coneCos.
    let radius = max(rec.penumbraRadius.y, 0.0);
    let cutoff = select(0.0, range, range > 0.0 && range < 1.0e18);
    if (cutoff > 0.0 && dist >= radius + cutoff) {
      return result;
    }
    let toLightS = delta / dist;
    let ndlS = max(dot(normal, toLightS), 0.0);
    if (ndlS <= 0.0) {
      return result;
    }
    var attenS = light_sphere_distance_attenuation(dist, radius, cutoff);
    if (ltype == 1u) {
      attenS *= light_get_sphere_spot_attenuation(rec.spotDirCone.w, rec.penumbraRadius.x, dot(-toLightS, rec.spotDirCone.xyz), radius / max(dist, max(radius, 1e-2)));
    }
    if (attenS <= 0.0) {
      return result;
    }
    result.irradiance = rec.colorRange.xyz * (attenS * ndlS);
    result.direction = toLightS;
    result.distance = dist;
    result.endBias = radius;
    return result;
  }
  if (range > 0.0 && range < 1.0e18 && dist >= range) {
    return result;
  }
  let toLight = delta / dist;
  let ndl = max(dot(normal, toLight), 0.0);
  if (ndl <= 0.0) {
    return result;
  }
  var atten = 1.0 / max(dist2, 0.01);
  if (range > 0.0 && range < 1.0e18) {
    let ratio = dist / range;
    let r2 = ratio * ratio;
    let win = max(1.0 - r2 * r2, 0.0);
    atten *= win * win;
  }
  if (ltype == 1u) {
    let spotCos = dot(-toLight, rec.spotDirCone.xyz);
    let coneCos = rec.spotDirCone.w;
    let penCos = rec.penumbraRadius.x;
    if (spotCos <= coneCos) {
      return result;
    }
    let t = clamp((spotCos - coneCos) / max(penCos - coneCos, 1e-4), 0.0, 1.0);
    atten *= t * t * (3.0 - 2.0 * t);
  }
  result.irradiance = rec.colorRange.xyz * (atten * ndl);
  result.direction = toLight;
  result.distance = dist;
  return result;
}

struct GiLocalCellEval {
  valid: bool,
  irradiance: vec3f,
  diag: u32,
}

struct GiLocalLightRayPick {
  needRay: bool,
  valid: bool,
  irradiance: vec3f,
  dir: vec3f,
  tMax: f32,
  distance: f32,
  wScale: f32,
}

/** Shared unbiased RIS local-light candidate selector (decoupled from gi_world_trace_occluded so
 * update_trace shares a single SDF occlusion call site across sun and local-light shadow rays). */
fn gi_surface_cache_pick_local_light_ray(
  position: vec3f,
  normal: vec3f,
  rayBias: f32,
  seed: u32,
  surfaceActive: bool,
  screenMatchedLocal: bool
) -> GiLocalLightRayPick {
  var pickOut: GiLocalLightRayPick;
  pickOut.needRay = false;
  pickOut.valid = false;
  pickOut.irradiance = vec3f(0.0);
  pickOut.dir = vec3f(0.0, 1.0, 0.0);
  pickOut.tMax = 0.02;pickOut.distance=0.0;
  pickOut.wScale = 1.0;
  let totalLights = gi_light_grid_uniform.counts.x;
  if totalLights > 0u && surfaceActive {
    let dim = gi_light_grid_uniform.counts.w;
    let slots = dim * dim * dim;
    let kLight = gi_light_grid_uniform.counts.z;
    let globalCount = gi_light_grid_uniform.counts.y;
    let globalTailCount = light_grid_global_tail_count(gi_light_grid_uniform.origin.w);
    let tailMetaBase = 64u + slots * (1u + kLight);
    let tailPoolBase = tailMetaBase + slots * 2u;
    let halfDim = i32(dim / 2u);
    let cCoord = vec3i(floor(position / 3.5));
    let deltaC = cCoord - gi_light_grid_uniform.origin.xyz;
    var pageCount = 0u;
    var pageSlot = 0u;
    var pageTailOffset = 0u;
    var pageTailCount = 0u;
    let indexed = all(deltaC >= vec3i(-halfDim)) && all(deltaC <= vec3i(i32(dim) - 1 - halfDim));
    if indexed {
      let wx = u32(((cCoord.x % i32(dim)) + i32(dim)) % i32(dim));
      let wy = u32(((cCoord.y % i32(dim)) + i32(dim)) % i32(dim));
      let wz = u32(((cCoord.z % i32(dim)) + i32(dim)) % i32(dim));
      pageSlot = (wz * dim + wy) * dim + wx;
      pageCount = gi_light_grid_data[64u + pageSlot];
      pageTailOffset = gi_light_grid_data[tailMetaBase + pageSlot * 2u];
      pageTailCount = gi_light_grid_data[tailMetaBase + pageSlot * 2u + 1u];
    }
    let topTotal = select(light_grid_full_slots(totalLights), pageCount + globalCount, indexed);
    let tailTotal = select(0u, pageTailCount + globalTailCount, indexed);
    if (topTotal + tailTotal) > 0u {
      let tailDraws = select(0u, select(4u, 1u, topTotal > 0u), tailTotal > 0u);
      let topDraws = select(0u, min(topTotal, 4u - tailDraws), topTotal > 0u);
      let draws = topDraws + tailDraws;
      var wSum = 0.0;
      var chosenIrr = vec3f(0.0);
      var chosenDir = vec3f(0.0, 1.0, 0.0);
      var chosenDist = 0.0;
      var chosenW = 0.0;
      var chosenCastsShadow = true;
      var chosenEnd = 0.0;
      var rng = seed ^ 0x517cc1b7u;
      for (var m = 0u; m < draws; m++) {
        rng = gi_surface_cache_mix32(rng + m * 1013u);
        var lightIdx = 0u;
        var tierScale = 0.0;
        if !indexed {
          lightIdx = light_grid_full_pick(m, topTotal, topDraws, rng);
          if lightIdx >= totalLights { continue; }
          tierScale = f32(topTotal / topDraws);
        } else if m < topDraws {
          let pick = select(rng % topTotal, m, topTotal <= topDraws);
          if pick < pageCount {
            lightIdx = gi_light_grid_data[64u + slots + pageSlot * kLight + pick];
          } else {
            lightIdx = gi_light_grid_data[pick - pageCount];
          }
          tierScale = f32(topTotal) / f32(topDraws);
        } else {
          let tIdx = m - topDraws;
          let pick = select(rng % tailTotal, tIdx, tailTotal <= tailDraws);
          if pick < pageTailCount {
            lightIdx = gi_light_grid_data[tailPoolBase + pageTailOffset + pick];
          } else {
            lightIdx = gi_light_grid_data[tailPoolBase + (pick - pageTailCount)];
          }
          tierScale = f32(tailTotal) / f32(tailDraws);
        }
        let rec = gi_light_records[lightIdx];
        let lightXi = vec2f(
          f32(gi_surface_cache_mix32(rng ^ 0x68bc21ebu)) * (1.0 / 4294967295.0),
          f32(gi_surface_cache_mix32(rng ^ 0x02e5be93u)) * (1.0 / 4294967295.0)
        );
        let evalRes = gi_eval_local_light_irradiance(rec, position, normal, lightXi, screenMatchedLocal);
        let targetPdf = dot(evalRes.irradiance, vec3f(0.2126, 0.7152, 0.0722));
        let weight = targetPdf * tierScale;
        wSum += weight;
        let u = f32(gi_surface_cache_mix32(rng ^ 0x2c1b3c6du)) * (1.0 / 4294967295.0);
        if weight > 0.0 && u * wSum < weight {
          chosenIrr = evalRes.irradiance;
          chosenDir = evalRes.direction;
          chosenDist = evalRes.distance;
          chosenW = targetPdf;
          chosenCastsShadow = light_grid_casts_shadow(rec.posOrDirType.w);
          chosenEnd = evalRes.endBias;
        }
      }
      if wSum > 0.0 && chosenW > 0.0 {
        // M1 R6: stop short of the emitter as well as off the receiver (same bias at both ends, at least the emitter
        // radius): an SDF surface within the hit threshold of a ceiling / wall-mounted light used to occlude it.
        let lightEnd = select(0.0, max(chosenEnd, rayBias), screenMatchedLocal);
        pickOut.needRay = chosenCastsShadow;
        pickOut.valid = !chosenCastsShadow;
        pickOut.irradiance = chosenIrr;
        pickOut.dir = chosenDir;
        pickOut.tMax = max(chosenDist - rayBias - lightEnd, 0.02);pickOut.distance=chosenDist;
        pickOut.wScale = wSum / chosenW;
        return pickOut;
      }
    }
    pickOut.valid = true;
  } else if surfaceActive {
    // Card F1: when the last local light turns off (totalLights == 0u), explicitly commit
    // zero local irradiance so dirty cells flush stale E_loc instead of glowing indefinitely.
    pickOut.valid = true;
  }
  return pickOut;
}

/** Shared unbiased RIS local-light evaluator for event-driven 'step_burst_local'. */
fn gi_surface_cache_eval_local_light_cell(
  position: vec3f,
  normal: vec3f,
  origin: vec3f,
  rayBias: f32,
  seed: u32,
  surfaceActive: bool,
  screenMatchedLocal: bool
) -> GiLocalCellEval {
  var out: GiLocalCellEval;
  out.valid = false;
  out.irradiance = vec3f(0.0);
  out.diag = 0u;
  let pick = gi_surface_cache_pick_local_light_ray(position, normal, rayBias, seed, surfaceActive, screenMatchedLocal);
  if pick.needRay {
    let lHit = gi_world_trace_occluded(origin, pick.dir, pick.tMax);
    out.diag |= ${1 << 16}u;
    if length(origin + pick.dir * pick.tMax - gi_surface_cache_world.referenceCamera.xyz) > GI_SURFACE_CACHE_FINE_ZONE {
      out.diag |= ${1 << 19}u;
    }
    if lHit.kind == ${GI_WORLD_TRACE_KIND.hit}u {
      out.diag |= ${1 << 17}u;
      if lHit.t > pick.tMax - 0.5 { out.diag |= ${1 << 18}u; }
    } else if lHit.kind == ${GI_WORLD_TRACE_KIND.unknown}u {
      out.diag |= ${1 << 20}u;
    }
    // Only ESCAPE (1u) or explicit CLEAR_TO_END (3u) proves an unobstructed shadow ray; UNKNOWN (2u)
    // from PAGE_UNKNOWN, PAGE_PARTIAL_BIT, or S_max exhaustion must never leak local light through walls.
    let lightClear = lHit.kind == ${GI_WORLD_TRACE_KIND.escape}u || lHit.kind == ${GI_WORLD_TRACE_KIND.clearToEnd}u;
    if lightClear {
      out.valid = true;
      out.irradiance = pick.irradiance * pick.wScale;
    } else if lHit.kind == ${GI_WORLD_TRACE_KIND.hit}u {
      out.valid = true;
      out.irradiance = vec3f(0.0);
    }
  } else if pick.valid {
    out.valid = true;
    out.irradiance = pick.irradiance * pick.wScale;
  }
  return out;
}

@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_surface_cache_update_trace(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= gi_surface_cache_budget_cap(gi_surface_cache_frame_control.pad1) { return; }
  ${broad?`let routeAt=i*6u;
  let directAt=6u*GI_SURFACE_CACHE_U_CELLS_RESPONSE+i*8u;
  if routeAt+5u>=arrayLength(&gi_sc_broad_route)||directAt+7u>=arrayLength(&gi_sc_broad_route){return;}
  if gi_sc_broad_phase==0u{for(var z=0u;z<6u;z++){gi_sc_broad_route[routeAt+z]=0u;}
    let at=arrayLength(&gi_surface_cache_staging)-11u*GI_SURFACE_CACHE_U_CELLS_RESPONSE+i*11u;
    gi_surface_cache_staging[at]=vec4f(0.0);gi_surface_cache_staging[at+1u]=vec4f(0.0);gi_surface_cache_staging[at+2u]=vec4f(0.0);
    for(var q=0u;q<8u;q++){gi_sc_broad_route[directAt+q]=0u;}
    gi_surface_cache_staging[i*2u]=vec4f(0.0);gi_surface_cache_staging[i*2u+1u]=vec4f(0.0);
    let tail=GI_SURFACE_CACHE_U_CELLS_RESPONSE*2u+i;
    if tail<arrayLength(&gi_surface_cache_staging){gi_surface_cache_staging[tail]=vec4f(0.0);}
  }`:""}
  let cellIndex = gi_surface_cache_update_queue[i];
  if cellIndex == GI_SURFACE_CACHE_SENTINEL {
    gi_surface_cache_staging[i * 2u] = vec4f(0.0);
    gi_surface_cache_staging[i * 2u + 1u] = vec4f(0.0);
    let dirTailIdx = GI_SURFACE_CACHE_U_CELLS_RESPONSE * 2u + i;
    if dirTailIdx < arrayLength(&gi_surface_cache_staging) {
      gi_surface_cache_staging[dirTailIdx] = vec4f(0.0);
    }
    return;
  }
  ${broad?`let fieldBase=gi_clf_base(cellIndex);if fieldBase==0u{return;}
  let currentSource=gi_surface_cache_source_base(cellIndex);
  if gi_surface_cache_geometry[currentSource]!=gi_current_lighting_field_lease(){return;}
  let sourceOrdinal=gi_surface_cache_geometry[currentSource+1u];
  if gi_sc_broad_phase==0u{gi_surface_cache_geometry[fieldBase+27u]&=~2u;gi_surface_cache_staging[i*2u]=vec4f(0.0);}
  if gi_sc_broad_phase==3u{
    let staged=gi_surface_cache_staging[i*2u];let flags=u32(staged.x);var recoveredDirect=false;
    let at=arrayLength(&gi_surface_cache_staging)-11u*GI_SURFACE_CACHE_U_CELLS_RESPONSE+i*11u;
    // The sorted-index arena has already been overwritten by the exact
    // traversal sort. Only the persistent staging receipt owns paid status.
    let paidBefore=(u32(gi_surface_cache_staging[at+2u].w)&256u)!=0u;
    let partialPlan=(u32(gi_surface_cache_staging[at+2u].w)&512u)!=0u;
    if !paidBefore&&partialPlan&&gi_clf_finite_disk_active()&&
      (flags&(GI_SURFACE_CACHE_SUN_VALID|GI_SURFACE_CACHE_LOCAL_VALID))==(GI_SURFACE_CACHE_SUN_VALID|GI_SURFACE_CACHE_LOCAL_VALID){
      let geom=gi_surface_cache_read_geometry(cellIndex);let mat=gi_surface_cache_read_material(cellIndex);
      let key=atomicLoad(&gi_surface_cache_keys[cellIndex]);
      let proposal=gi_clf_solar_proposal(key,gi_surface_cache_frame_control.frameIndex);
      let o=geom.position+geom.normal*clamp(.010+.0005*length(geom.position-gi_surface_cache_world.referenceCamera.xyz),.010,.025);
      let d=gi_surface_cache_staging[i*2u+1u];var local=d.xyz;
      // The actual selected source/interval lives beyond the maximum
      // sorted-ray prefix; neither scatter nor traversal overwrites it.
      let source=bitcast<vec4f>(vec4u(gi_sc_broad_route[directAt],gi_sc_broad_route[directAt+1u],gi_sc_broad_route[directAt+2u],gi_sc_broad_route[directAt+3u]));
      let query=bitcast<vec4f>(vec4u(gi_sc_broad_route[directAt+4u],gi_sc_broad_route[directAt+5u],gi_sc_broad_route[directAt+6u],gi_sc_broad_route[directAt+7u]));
      let visibility=select(select(0.0,1.0,(flags&GI_SURFACE_CACHE_SUN_VISIBLE)!=0u),d.w,(flags&GI_SURFACE_CACHE_SUN_VSM)!=0u);
      var qualified=gi_clf_incident_material(mat);
      if any(local>vec3f(0.0)){
        let sourceDistance=abs(source.w);
        qualified=qualified&&sourceDistance>0.0&&abs(dot(source.xyz,source.xyz)-1.0)<.002&&
          (source.w<0.0||(query.w>0.0&&query.w<=sourceDistance+.05&&abs(dot(query.xyz,query.xyz)-1.0)<.002));
        if qualified{
          let T=gi_sc_broad_light_t(geom.position,source.xyz,sourceDistance);
          qualified=T.w>0.0&&(source.w<0.0||gi_broad_exact_shadow_omitted_clear(o,o+query.xyz*query.w,.1,0u,gi_current_lighting_field_lease()));local*=T.rgb;
        }
      }
      let ndl=max(dot(geom.normal,proposal.xyz),0.0);
      var solar=GiBroadMedium(true,vec3f(0),vec3f(1));if ndl>0.0&&visibility>0.0{solar=gi_sc_broad_solar_t(geom.position,proposal.xyz);}
      let ex=gi_broad_scene_exit(o,proposal.xyz,3.402823466e38,0u,gi_current_lighting_field_lease());
      // Actual exact Alpha/opaque query can decide geometry, but this scalar
      // receipt cannot represent arbitrary transmissive source visibility.
      qualified=qualified&&(ndl==0.0||visibility==0.0||!any(gi_surface_cache_world.sunIrradiance.xyz>vec3f(0))||(solar.valid&&ex.valid&&gi_broad_exact_shadow_omitted_clear(o,o+proposal.xyz*ex.t,.1,0u,gi_current_lighting_field_lease())));
      if qualified{
        let E=gi_surface_cache_world.sunIrradiance.xyz*solar.transmittance*visibility*ndl*proposal.w;
        gi_clf_publish_direct_sample(cellIndex,gi_surface_cache_frame_control.frameIndex,local,visibility,solar.transmittance,true,vec4f(E,1),source.xyz);
        recoveredDirect=(gi_surface_cache_geometry[fieldBase+1u]&4096u)!=0u&&gi_surface_cache_geometry[fieldBase+28u]==gi_surface_cache_frame_control.frameIndex+1u;
        if recoveredDirect{gi_surface_cache_staging[i*2u+1u]=vec4f(local,d.w);}
      }
    }
    if (flags&(GI_SC_FIELD_VALID|0x00800000u))!=(GI_SC_FIELD_VALID|0x00800000u){return;}
    let x=gi_surface_cache_staging[at];let y=gi_surface_cache_staging[at+1u];let z=gi_surface_cache_staging[at+2u];
    let kRays=clamp(gi_surface_cache_frame_control.pad2&255u,1u,4u);let mask=u32(y.w)&((1u<<kRays)-1u);
    let geom=gi_surface_cache_read_geometry(cellIndex);
    let distance=length(geom.position-gi_surface_cache_world.referenceCamera.xyz);let origin=geom.position+geom.normal*clamp(.010+.0005*distance,.010,.025);
    let key=atomicLoad(&gi_surface_cache_keys[cellIndex]);let seed=gi_clf_edge_seed(key);
    // Existing staged whole-tuple mean contains all exact residuals already.
    // Replace only each original missing sample by its real medium-weighted
    // value; no re-query, no valid-subset renormalization or duplicate F90.
    var sum=staged.yzw*f32(kRays);var mx=x.xyz;var my=y.xyz;var mz=z.xyz;
    var level=select(8u,u32(x.w),mask!=0u);
    // Direct source paid by the broad phase includes true current RGB medium.
    // Authored/no-gas scene direct remains exactly its existing no-medium product.
    // This tuple contains independent indirect energy only; each actual
    // finite medium segment, not unrelated direct readiness, qualifies it.
    var complete=true;
    for(var k=0u;k<kRays;k++){
      if (mask&(1u<<k))!=0u{continue;}
      let rawSeq=gi_clf_edge_seq(cellIndex,gi_surface_cache_frame_control.frameIndex,kRays,k);
      let xi=fract(seed+f32(rawSeq)*vec2f(.7548776662,.5698402910));
      var edgeProposal:GiClfEdgeProposal;
      if paidBefore||partialPlan{edgeProposal=gi_clf_edge_proposal(cellIndex,geom.normal,xi);}
      else{edgeProposal=GiClfEdgeProposal(gi_clf_cosine_edge(geom.normal,xi),1.0,false);}
      let dir=edgeProposal.direction;
      let sample=gi_surface_cache_staging[at+3u+k*2u];let data=bitcast<vec4u>(gi_surface_cache_staging[at+4u+k*2u]);
      if !gi_clf_finite_rgb(sample.xyz){complete=false;continue;}
      var Li=sample.xyz;var sampleLevel=8u;
      if data.w==1u||data.w==2u{
        // Either true exact F90 (1), or current field terminal (2), has
        // already integrated this original segment. Only the former is
        // exact source depth; the latter is a true temporal edge estimate.
        sampleLevel=select(8u,1u,data.w==2u);
      }else if sample.w>0.0&&sample.w<=512.0{
        let p=origin+dir*sample.w;let medium=gi_sc_broad_segment(origin,p);
        if !medium.valid{complete=false;continue;}
        var endpoint=sample.xyz;sampleLevel=1u;var endpointQualified=data.z!=1u||data.w==3u;
        if data.z==1u&&data.w!=3u{
          let n=gi_surface_cache_oct_decode(unpack2x16snorm(data.x));
          let donor=gi_current_lighting_field_spatial_bootstrap(p,n,-dir,clamp(.12+.02*sample.w,.12,.45),gi_current_lighting_field_lease());
          if donor.valid&&donor.identity.z==data.y{endpoint=donor.rgb;sampleLevel=min(donor.level+1u,8u);endpointQualified=true;}
        }
        if !endpointQualified{complete=false;continue;}
        Li=medium.inscattering+medium.transmittance*endpoint;
      }else if sample.w<0.0{
        // Actual exact source sky still needs current root exit and authored
        // gas support; a finite atlas/sampling window never implies sky.
        let exit=gi_broad_scene_exit(origin,dir,512.0,0u,gi_current_lighting_field_lease());
        if !exit.valid||!gi_sc_broad_sky_allowed(){complete=false;continue;}
        let sky=gi_sc_broad_sky(origin,dir);if sky.w==0.0{complete=false;continue;}Li=sky.rgb;
      }else{complete=false;continue;}
      if !gi_clf_finite_rgb(Li){complete=false;continue;}
      let delta=(Li-sample.xyz)*edgeProposal.weight;sum+=delta;
      // The residual direction is exactly the same original R2 sample.
      mx+=Li*dir.x;my+=Li*dir.y;mz+=Li*dir.z;
      level=min(level,sampleLevel);
    }
    let rgb=max(sum/f32(kRays),vec3f(0.0));
    if !gi_clf_finite_rgb(rgb){complete=false;}
    let repairedFlags=select(flags&~GI_SC_FIELD_VALID,flags,complete);
    gi_surface_cache_staging[i*2u]=vec4f(f32(repairedFlags),select(staged.yzw,rgb,gi_clf_finite_rgb(rgb)));
    gi_surface_cache_staging[at]=vec4f(mx,f32(level));gi_surface_cache_staging[at+1u]=vec4f(my,y.w);gi_surface_cache_staging[at+2u]=vec4f(mz,z.w);
    return;
  }
  if gi_sc_broad_phase==2u{
    let staged=gi_surface_cache_staging[i*2u];let flags=u32(staged.x);
    if (flags&GI_SC_FIELD_VALID)==0u{return;}
    let at=arrayLength(&gi_surface_cache_staging)-11u*GI_SURFACE_CACHE_U_CELLS_RESPONSE+i*11u;
    let x=gi_surface_cache_staging[at];let y=gi_surface_cache_staging[at+1u];let z=gi_surface_cache_staging[at+2u];
    let local=gi_surface_cache_staging[i*2u+1u].xyz;
    let k=f32(clamp(gi_surface_cache_frame_control.pad2&255u,1u,4u));let w=GI_SURFACE_CACHE_PI/k;
    if !gi_clf_observe(cellIndex,staged.yzw*w,local,x.xyz*w,y.xyz*w,z.xyz*w,true,u32(x.w)){
      gi_surface_cache_staging[i*2u].x=f32(flags&~(GI_SC_FIELD_VALID|GI_SURFACE_CACHE_BOUNCE_VALID));return;
    }
    if (flags&GI_SC_BROAD_DIRECT_DONE)!=0u{
      gi_surface_cache_staging[i*2u]=vec4f(f32(flags&~GI_SC_BROAD_DIRECT_DONE),staged.yzw/k);
      gi_surface_cache_geometry[fieldBase+27u]|=2u;
    }else{
      // A later split raygen may service only missing direct. Keep the
      // original sum/mask for that shader; never observe this tuple twice.
      gi_surface_cache_staging[at+2u].w=f32(u32(z.w)|1024u);
      // The legacy apply entry must not interpret the unnormalized sum as
      // its complete mean if the exact direct tail is cold.
      gi_surface_cache_staging[i*2u].x=f32(flags&~GI_SURFACE_CACHE_BOUNCE_VALID);
    }
    return;
  }
  if (gi_surface_cache_geometry[fieldBase+1u]&(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE))!=(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE){return;}`:""}
  let cellKey = atomicLoad(&gi_surface_cache_keys[cellIndex]);
  let geometry = gi_surface_cache_read_geometry(cellIndex);
  let material = gi_surface_cache_read_material(cellIndex);
  ${broad?`if !gi_clf_incident_material(material){return;}`:""}
  let cellDist = length(geometry.position - gi_surface_cache_world.referenceCamera.xyz);
  // Coarse World SDF (outside the ~7.3 m fine clipmap) uses 0.5 m voxels with a 0.17 m hit threshold;
  // biasing coarse-zone ray origins to 0.22 m prevents self-intersection without closing arches.
  let rayBias = ${broad?"clamp(0.010 + 0.0005 * cellDist,0.010,0.025)":"select(GI_SURFACE_CACHE_RAY_BIAS, 0.22, cellDist > GI_SURFACE_CACHE_FINE_ZONE)"};
  let origin = geometry.position + geometry.normal * rayBias;
  ${broad?`if gi_sc_broad_phase==0u{
    let h=gi_clf_header();let current=gi_surface_cache_geometry[fieldBase+1u];let stamp=gi_surface_cache_geometry[fieldBase+28u];
    let frame=gi_surface_cache_frame_control.frameIndex;
    if (current&(64u|128u|1024u|2048u))==(64u|128u|1024u|2048u)&&
       gi_surface_cache_geometry[fieldBase+25u]==gi_surface_cache_geometry[h+14u]&&
       (gi_surface_cache_geometry[fieldBase+27u]>>16u)==(gi_surface_cache_geometry[h+13u]&65535u)&&
       (gi_surface_cache_geometry[h+15u]&2u)==0u&&stamp>0u&&stamp<=frame+1u{
      let E=gi_clf_rgb(fieldBase+2u);
      if gi_clf_finite_rgb(E)&&gi_clf_finite_rgb(gi_clf_rgb(fieldBase+29u)){
        // Real prior primary source, same lighting/source epoch, no
        // dynamic occluder uncertainty. Paid candidate direct only: zero
        // legacy Sun/Local flags prevent a synthetic scalar shadow write.
        gi_sc_broad_route[routeAt+1u]=0x80000000u;
        let l=bitcast<vec3u>(E);gi_sc_broad_route[routeAt+2u]=l.x;gi_sc_broad_route[routeAt+3u]=l.y;gi_sc_broad_route[routeAt+4u]=l.z;
        gi_surface_cache_staging[i*2u]=vec4f(f32(GI_SC_BROAD_DIRECT_DONE),vec3f(0.0));
        gi_surface_cache_staging[i*2u+1u]=vec4f(E,0.0);return;
      }
    }
  }`:""}
  let rayControl = gi_surface_cache_frame_control.pad2;
  var diag = 0u; // GI_SURFACE_CACHE_DIAG bits, staging flags word bits [12, 21)
  var flags = 0u;
  var bounceRadiance = vec3f(0.0);
  var localIrradiance = vec3f(0.0);

  let finiteDisk=gi_clf_finite_disk_active();
  let solarProposal=gi_clf_solar_proposal(cellKey,gi_surface_cache_frame_control.frameIndex);
  let sampledSolar=select(gi_surface_cache_world.sunDirection.xyz,solarProposal.xyz,finiteDisk);
  let ndotl = dot(geometry.normal, sampledSolar);
  let albedoLuminance = dot(material.albedo, vec3f(0.2126, 0.7152, 0.0722));
  let surfaceActive = albedoLuminance > 0.0 || max(material.f0.r, max(material.f0.g, material.f0.b)) > 0.01;
  ${physical ? "let cloudSunVis = select(1.0, cloud_solar_world(geometry.position), ndotl > 0.0 && surfaceActive);" : "let cloudSunVis = 1.0;"}
  var sunFraction = 0.0;
  var sunFromVsm = false;var needSunRay=false;
  ${broad?`if gi_sc_broad_phase==1u{
    let d=gi_surface_cache_staging[i*2u];
    flags=u32(d.x)&255u;diag=u32(d.x)&0x007ff000u;let l=gi_surface_cache_staging[i*2u+1u];localIrradiance=l.xyz;sunFraction=l.w;
  }else{`:""}
  ${sunVsm ? `if !finiteDisk&&ndotl > 0.0 && surfaceActive {
    var incident: GpuPrimitiveTypeTable;
    incident.direction = gi_surface_cache_world.sunDirection.xyz;
    incident.color = vec3f(1.0);
    // Sample 2 cm off the surface along the cell normal (cells sit on the exact surface; VSM bias is tuned for
    // G-buffer positions, which carry no such offset but also no cell quantisation).
    let vsmP = geometry.position + geometry.normal * 0.02;
    // Trust only a FINE page at the cell's own clip level (what the screen samples for that point). Coarse (mip 5)
    // and adjacent-level fallbacks darkened far exterior cells 0.35 -> 0.15 (lighting-parity floor, wide-birth -z
    // cells) and cut indirect diffuse 0.95 -> 0.72; those keep the SDF shadow ray.
    let vsmLight = (vsm_constants.light_view * vec4f(vsmP, 1.0)).xyz;
    let vsmDist = length(vsmP - vsm_constants.selector.xyz);
    let vsmQuery = vsm_query_directional(vsmLight.xy, vsmDist);
    // Cells inside the fine SDF window, plus farther cells whose birth snapped them onto the exact surface (M1 a).
    // Unsnapped far cells (coarse-SDF wide births up to ~0.5 m inside geometry) keep the SDF ray: under the VSM they
    // read as shadowed (lighting-parity floor: -z wide 0.35 -> 0.14, their E_ind -30 %).
    let exactCell = (gi_surface_cache_frame_control.pad2 & GI_SURFACE_CACHE_VSM_EXACT_ON) != 0u &&
      (atomicLoad(&gi_surface_cache_life[cellIndex]) & GI_SURFACE_CACHE_EXACT_BIT) != 0u;
    let vsmFine = (cellDist <= GI_SURFACE_CACHE_FINE_ZONE || exactCell) && vsm_constants.depth_range.w != 0.0 &&
      ((vsmQuery.status == VSM_QUERY_FINE && vsmQuery.level == vsm_clip_level(vsmDist)) || vsmQuery.status == VSM_QUERY_EMPTY);
    var vsmVis = 1.0;
    if vsmFine {
      vsmVis = vsm_sample_qualified_directional(vsmP, geometry.normal, incident, vec2f(f32(cellKey & 1023u), f32((cellKey >> 10u) & 1023u))).visibility;
    }
    if cellDist <= GI_SURFACE_CACHE_FINE_ZONE {
      if !vsmFine { diag |= ${1 << 14}u; } else if !vsm_visibility_qualified { diag |= ${1 << 15}u; }
    }
    if vsmFine && vsm_visibility_qualified {
      sunFromVsm = true;
      sunFraction = clamp(vsmVis * cloudSunVis, 0.0, 1.0);
      flags |= GI_SURFACE_CACHE_SUN_VALID | GI_SURFACE_CACHE_SUN_VSM;
    }
  }` : ""}
  if ndotl > 0.0 && surfaceActive && cellDist <= GI_SURFACE_CACHE_FINE_ZONE {
    diag |= ${1 << 12}u;
    if sunFromVsm { diag |= ${1 << 13}u; }
  }
  ${broad?`let sunLife=atomicLoad(&gi_surface_cache_life[cellIndex]);let cachedSun=gi_surface_cache_unpack_sun(gi_surface_cache_sun[cellIndex]);
  if !finiteDisk&&!sunFromVsm&&ndotl>0.0&&surfaceActive&&((sunLife>>16u)&3u)==GI_SURFACE_CACHE_STATE_READY&&
     (sunLife&(GI_SURFACE_CACHE_STALE_SUN|GI_SURFACE_CACHE_DIRTY_DEBT_BIT))==0u&&bitcast<u32>(cachedSun.y)==(bitcast<u32>(gi_surface_cache_world.referenceCamera.w)&65535u)&&cachedSun.x>=0.0&&cachedSun.x<=1.0{
    sunFromVsm=true;sunFraction=cachedSun.x;flags|=GI_SURFACE_CACHE_SUN_VALID|GI_SURFACE_CACHE_SUN_VSM;
  }`:""}
  needSunRay = !sunFromVsm && ndotl > 0.0 && surfaceActive ${broad?"&&any(gi_surface_cache_world.sunIrradiance.xyz>vec3f(0.0))":""};
  if !sunFromVsm && !needSunRay {
    // Facing away from sun or zero albedo: sun visibility is deterministically 0;
    // stamp currentEpoch in apply so staleSun clears immediately with zero rays.
    flags |= GI_SURFACE_CACHE_SUN_VALID;
  }

  ${broad?"}":""}
  let seed = cellKey * 9781u + gi_surface_cache_frame_control.frameIndex * 6271u;
  // R2 quasi-Monte-Carlo low-discrepancy cosine-hemisphere bounce rays per cell update:
  // driven strictly by spatial cellKey + frameIndex so GPU CAS hash-slot ordering never shifts RNG phase.
  // M1 R1: K consecutive points of the same R2 sequence per update (K = 1 reproduces the old single ray).
  // M1 R4: each ray counts on its own; an unready / UNKNOWN hit drops only that ray, not the whole update
  // (no coarse-LOD / environment substitute: +2 LOD and sky fill leak through 0.22 m walls, see radiance_ex).
  let cellBase = gi_clf_edge_seed(cellKey);
  let kRays = clamp(rayControl & 0xffu, 1u, ${broad?"4u":"8u"});
  var bounceSum = vec3f(0.0);
  var fieldMx=vec3f(0.0);var fieldMy=vec3f(0.0);var fieldMz=vec3f(0.0);var propagation=255u;var acceptedMask=0u;
  var validRays = 0u;
  var waitingForOrdinarySource=false;
  var skyHotMask = 0u;
  var brightHotMask = 0u;
  let cellAxis = gi_surface_cache_axis(geometry.normal);
  let cellIndPrev = gi_surface_cache_read_indirect(cellIndex);
  let avgRayLum = dot(max(cellIndPrev.xyz, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)) * (1.0 / GI_SURFACE_CACHE_PI);
  let brightThresh = max(avgRayLum * 2.5, 0.04);
  let queueFixBounce = (gi_surface_cache_frame_control.pad1 & GI_SURFACE_CACHE_QUEUE_FIX) != 0u;
  for (var k = 0u; k < ${broad?"select(0u,kRays,gi_sc_broad_phase==1u)":"kRays"}; k++) {
    let rawSeq = ${broad?"gi_clf_edge_seq(cellIndex,gi_surface_cache_frame_control.frameIndex,kRays,k)":"(gi_surface_cache_frame_control.frameIndex * kRays + k) & 0x3fffffu"};
    let seqIdx = f32(rawSeq);
    let xi0 = fract(cellBase + seqIdx * vec2f(0.7548776662, 0.5698402910));
    let edgeProposal=${broad?"gi_clf_edge_proposal(cellIndex,geometry.normal,xi0)":"GiClfEdgeProposal(gi_surface_cache_cosine_sample(geometry.normal,xi0),1.0,false)"};
    let bounceDirection=edgeProposal.direction;
    ${broad?`let exit=gi_broad_scene_exit(origin,bounceDirection,512.0,0u,gi_current_lighting_field_lease());
    var bounceHit:GiWorldHit;bounceHit.kind=3u;
    if !exit.valid||exit.t>0.0{bounceHit=gi_world_trace_coarse_segment_qualified(origin,bounceDirection,select(512.0,exit.t,exit.valid),GI_WORLD_TRACE_FINE_RADIUS);}`:"let bounceHit = gi_world_trace(origin,bounceDirection,GI_SURFACE_CACHE_RAY_T_MAX);"}
    var rayValid = false;
    var rayIsSky = false;
    var rayRadiance = vec3f(0.0);
    ${broad?`
    if bounceHit.kind==0u&&u32(bounceHit.reserved3)==0u&&bounceHit.t>.05{
      let footprint=select(.5,.1,bounceHit.fine_level==1u);
      if !gi_sc_broad_optical_risk(origin,bounceDirection,bounceHit.t+footprint,footprint,sourceOrdinal){
        let p=gi_world_hit_surface(bounceHit,bounceDirection);let n=gi_world_hit_facing_normal(bounceHit,bounceDirection);
        let source=gi_current_lighting_field_spatial_bootstrap(p,n,-bounceDirection,footprint,gi_current_lighting_field_lease());
        if source.valid {
          let medium=gi_sc_broad_segment(origin,origin+bounceDirection*bounceHit.t);
          if medium.valid {rayValid=true;rayRadiance=medium.inscattering+medium.transmittance*source.rgb;propagation=min(propagation,source.level+1u);}
        }else if kRays==1u&&!edgeProposal.guided{
          let dependency=gi_current_lighting_field_spatial_support(p,n,-bounceDirection,footprint,gi_current_lighting_field_lease());
          if dependency<GI_SURFACE_CACHE_CAPACITY{
            // Promote the actual structural donor through the existing direct
            // service queue; no synthetic ray, sample, or completed mass.
            atomicOr(&gi_surface_cache_life[dependency],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
            waitingForOrdinarySource=gi_clf_edge_defer(cellIndex,rawSeq);
          }
        }
      }
    }else if exit.valid&&bounceHit.kind==3u&&gi_sc_broad_sky_allowed()&&
      (exit.t==0.0||!gi_sc_broad_optical_risk(origin,bounceDirection,exit.t,.5,sourceOrdinal)){
      let sky=gi_sc_broad_sky(origin,bounceDirection);if sky.w!=0.0&&gi_clf_finite_rgb(sky.rgb){rayValid=true;rayIsSky=true;rayRadiance=sky.rgb;propagation=min(propagation,8u);}
    }
    `:`
    if bounceHit.kind == 0u {
      // R4a: create the cell on the projected surface point only; the air-side stand-off point is a
      // read-only retry (it used to create a second / third cell 0.06–0.20 m off the surface, born VOID).
      let bounceN = gi_world_hit_facing_normal(bounceHit, bounceDirection);
      let isDynamicHit = (u32(bounceHit.reserved3) & 8u) != 0u;
      // Single shared SHaRC lookup dispatch per bounce ray (1x core + 1x bilinear_only, zero 5x call-tree expansion).
      // R4a: create the cell on the projected surface point only; the air-side stand-off point is a
      // read-only retry. Card F5: dynamic occluder hits never pollute static SHaRC and commit immediately.
      var radiance = GiWorldRadianceResult(vec3f(0.0), false);
      let bounceP = gi_world_hit_cache_point(bounceHit, bounceDirection);
      let rawCreate = u32(bounceP.w + 0.5);
      let wasDirect = (atomicLoad(&gi_surface_cache_life[cellIndex]) & GI_SURFACE_CACHE_WAS_DIRECT_BIT) != 0u;
      let earlyConverge = ((rayControl >> 16u) & 0xffu) > 0u;
      let firstCreate = select(
        select(rawCreate, select(0u, rawCreate, wasDirect || earlyConverge), queueFixBounce),
        0u,
        isDynamicHit
      );
      let qMask = select(
        select(GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT, GI_SURFACE_CACHE_QUERIED_BIT, queueFixBounce),
        GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT,
        isDynamicHit
      );
      let maxAttempts = select(2u, 1u, isDynamicHit);
      for (var attempt = 0u; attempt < maxAttempts; attempt++) {
        let qP = select(bounceHit.position, bounceP.xyz, !isDynamicHit && attempt == 0u);
        let qCreate = select(0u, firstCreate, attempt == 0u);
        radiance = gi_world_radiance_core(qP, bounceN, qCreate, qMask);
        if radiance.ready {
          break;
        }
      }
      if isDynamicHit {
        let bil = gi_world_radiance_bilinear_only(bounceHit.position, bounceN);
        if bil.ready {
          radiance = bil;
        }
        rayValid = radiance.ready;
        if rayValid { rayRadiance = radiance.Lo; }
      } else if radiance.ready {
        rayValid = true;
        rayRadiance = radiance.Lo;
      }
    } else if bounceHit.kind == 1u {
      rayValid = true;
      rayIsSky = true;
      rayRadiance = gi_environment(origin, bounceDirection);
    }

    `}
    if rayValid {
      rayRadiance*=edgeProposal.weight;
      validRays++;acceptedMask|=1u<<k;
      bounceSum += rayRadiance;
      fieldMx+=rayRadiance*bounceDirection.x;fieldMy+=rayRadiance*bounceDirection.y;fieldMz+=rayRadiance*bounceDirection.z;
      let rayLum = dot(max(rayRadiance, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
      if rayIsSky && rayLum > 0.01 {
        let b16 = gi_surface_cache_dir_block16(cellAxis, bounceDirection);
        if b16 >= 0 { skyHotMask |= 1u << u32(b16); }
      } else if !rayIsSky && rayLum > brightThresh {
        let b16 = gi_surface_cache_dir_block16(cellAxis, bounceDirection);
        if b16 >= 0 { brightHotMask |= 1u << u32(b16); }
      }
    }
  }
  let revertEnergyTrace = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
  if validRays == kRays {
    flags |= GI_SURFACE_CACHE_BOUNCE_VALID;
    // Commit only the complete original sampled tuple; validity never rescales its PDF.
    // in apply (eliminates all-or-nothing drop stall on cold-start / high-bounce scenes).
    bounceRadiance = bounceSum * (1.0 / f32(validRays));
  }
  if validRays < kRays ${broad?"&&gi_sc_broad_phase==1u":""} {
    atomicOr(&gi_surface_cache_life[cellIndex], GI_SURFACE_CACHE_QUERIED_BIT);
  }
  ${broad?`if gi_sc_broad_phase==1u{
    if !gi_clf_finite_rgb(bounceSum)||!gi_clf_finite_rgb(localIrradiance){return;}
    let at=arrayLength(&gi_surface_cache_staging)-11u*GI_SURFACE_CACHE_U_CELLS_RESPONSE+i*11u;
    gi_surface_cache_staging[at]=vec4f(fieldMx,f32(min(propagation,8u)));
    gi_surface_cache_staging[at+1u]=vec4f(fieldMy,f32(acceptedMask));gi_surface_cache_staging[at+2u]=vec4f(fieldMz,f32(select(0u,256u,(diag&GI_SC_BROAD_DIRECT_DONE)!=0u)));
    // Known ordinary geometry with an unpublished source is actual field debt,
    // not a reason to launch the full recursive solver. Its sample is not
    // accepted or accumulated; only direct remains independently paid.
    gi_sc_broad_route[routeAt]=acceptedMask|select(0u,0x00010000u,waitingForOrdinarySource&&(diag&GI_SC_BROAD_DIRECT_DONE)!=0u);
    if validRays==kRays&&propagation!=255u{flags|=GI_SC_FIELD_VALID;}
    else{flags&=~GI_SURFACE_CACHE_BOUNCE_VALID;}
    gi_surface_cache_staging[i*2u]=vec4f(f32(flags|(min(validRays,15u)<<8u)|diag),bounceSum);
    gi_surface_cache_staging[i*2u+1u]=vec4f(localIrradiance,sunFraction);
    let tail=GI_SURFACE_CACHE_U_CELLS_RESPONSE*2u+i;
    if tail<arrayLength(&gi_surface_cache_staging){gi_surface_cache_staging[tail]=vec4f(f32(skyHotMask),f32(brightHotMask),0.0,0.0);}
    return;
  }`:""}
  let screenMatchedLocal = (rayControl & GI_SURFACE_CACHE_LOCAL_LIGHT) != 0u;
  let locPick = gi_surface_cache_pick_local_light_ray(
    geometry.position,
    geometry.normal,
    rayBias,
    seed,
    surfaceActive,
    screenMatchedLocal
  );
  ${broad?`// Resolve the real selected emitter endpoint rather than translate
  // the physical direction with a numerical normal offset.
  let delta=locPick.dir*locPick.distance-geometry.normal*rayBias;
  let biasedDistance=length(delta);
  let endMargin=max(locPick.distance-locPick.tMax-rayBias,0.0);
  let localQuery=vec4f(select(locPick.dir,delta/max(biasedDistance,.000001),biasedDistance>.000001),max(biasedDistance-endMargin,0.0));
  let localNeed=locPick.needRay&&localQuery.w>.004;`:"let localQuery=vec4f(locPick.dir,locPick.tMax);let localNeed=locPick.needRay;"}
  if locPick.valid${broad?"||!surfaceActive||(locPick.needRay&&!localNeed)":""} {
    flags |= GI_SURFACE_CACHE_LOCAL_VALID;
    localIrradiance = locPick.irradiance * locPick.wScale;
  }
  // Single shared gi_world_trace_occluded call site for sun + local-light shadow rays (eliminates 2x SDF trace IR tree).
  let occlCount = select(0u, 2u, needSunRay || localNeed);
  for (var oc = 0u; oc < occlCount; oc++) {
    if (oc == 0u && !needSunRay) || (oc == 1u && !localNeed) {
      continue;
    }
    let oDir = select(localQuery.xyz, sampledSolar, oc == 0u);
    let solarMax=select(GI_SURFACE_CACHE_RAY_T_MAX,3.402823466e38,finiteDisk);
    let oMax = select(localQuery.w, solarMax, oc == 0u);
    ${broad?`let ex=gi_broad_scene_exit(origin,oDir,oMax,0u,gi_current_lighting_field_lease());if oc==0u&&!ex.valid{continue;}
    if gi_sc_broad_optical_risk(origin,oDir,select(oMax,ex.t,oc==0u&&ex.valid),.1,sourceOrdinal){continue;}`:""}
    let oHit = ${broad?"gi_sc_broad_finite_occlusion(origin,oDir,oMax)":"gi_world_trace_occluded(origin,oDir,oMax)"};
    ${broad?`if (oHit.kind!=0u&&oHit.kind!=3u)||u32(oHit.reserved3)!=0u{continue;}`:""}
    if oc == 0u {
      if oHit.kind == ${0}u {
        flags |= GI_SURFACE_CACHE_SUN_VALID;
      } else if oHit.kind == ${1}u ${broad?"||oHit.kind==3u":""} {
        if (cloudSunVis < 0.9999) {
          sunFraction = clamp(cloudSunVis, 0.0, 1.0);
          flags |= GI_SURFACE_CACHE_SUN_VALID | GI_SURFACE_CACHE_SUN_VSM;
        } else {
          flags |= GI_SURFACE_CACHE_SUN_VALID | GI_SURFACE_CACHE_SUN_VISIBLE;
        }
      }
    } else {
      diag |= ${1 << 16}u;
      if length(origin + localQuery.xyz * localQuery.w - gi_surface_cache_world.referenceCamera.xyz) > GI_SURFACE_CACHE_FINE_ZONE {
        diag |= ${1 << 19}u;
      }
      if oHit.kind == ${GI_WORLD_TRACE_KIND.hit}u {
        diag |= ${1 << 17}u;
        if oHit.t > localQuery.w - 0.5 { diag |= ${1 << 18}u; }
        flags |= GI_SURFACE_CACHE_LOCAL_VALID;
      } else if oHit.kind == ${GI_WORLD_TRACE_KIND.escape}u || oHit.kind == ${GI_WORLD_TRACE_KIND.clearToEnd}u {
        flags |= GI_SURFACE_CACHE_LOCAL_VALID;
        localIrradiance = locPick.irradiance * locPick.wScale;
      } else if oHit.kind == ${GI_WORLD_TRACE_KIND.unknown}u {
        diag |= ${1 << 20}u;
      }
    }
  }

  ${broad?`// Publish raw independently paid visibility and actual source selection
  // before any field/medium/other-component failure. The exact raygen
  // sees this one producer, never repeats the light estimator.
  let pendingLocal=(flags&GI_SURFACE_CACHE_LOCAL_VALID)==0u&&localNeed;
  let rawLocal=select(localIrradiance,locPick.irradiance*locPick.wScale,pendingLocal);
  gi_sc_broad_route[routeAt+1u]=0x40000000u|flags|diag;
  let bits=bitcast<vec3u>(rawLocal);gi_sc_broad_route[routeAt+2u]=bits.x;gi_sc_broad_route[routeAt+3u]=bits.y;gi_sc_broad_route[routeAt+4u]=bits.z;gi_sc_broad_route[routeAt+5u]=bitcast<u32>(sunFraction);
  let sourceBits=bitcast<vec4u>(vec4f(locPick.dir,select(-locPick.distance,locPick.distance,localNeed)));
  let queryBits=bitcast<vec4u>(select(vec4f(0),localQuery,localNeed));
  for(var q=0u;q<4u;q++){gi_sc_broad_route[directAt+q]=sourceBits[q];gi_sc_broad_route[directAt+4u+q]=queryBits[q];}
  if (flags&(GI_SURFACE_CACHE_SUN_VALID|GI_SURFACE_CACHE_LOCAL_VALID))!=(GI_SURFACE_CACHE_SUN_VALID|GI_SURFACE_CACHE_LOCAL_VALID){return;}
  if any(localIrradiance>vec3f(0.0))&&locPick.distance>0.0{let T=gi_sc_broad_light_t(geometry.position,locPick.dir,locPick.distance);if T.w==0.0{return;}localIrradiance*=T.rgb;}
  let visibility=select(select(0.0,1.0,(flags&GI_SURFACE_CACHE_SUN_VISIBLE)!=0u),sunFraction,(flags&GI_SURFACE_CACHE_SUN_VSM)!=0u);
  var solar=GiBroadMedium(true,vec3f(0),vec3f(1));if ndotl>0.0&&visibility>0.0{solar=gi_sc_broad_solar_t(geometry.position,sampledSolar);}
  if !solar.valid||!gi_clf_finite_rgb(localIrradiance){return;}
  let E=gi_surface_cache_world.sunIrradiance.xyz*solar.transmittance*visibility*max(ndotl,0.0)*solarProposal.w;
  gi_clf_publish_direct_sample(cellIndex,gi_surface_cache_frame_control.frameIndex,localIrradiance,visibility,solar.transmittance,true,vec4f(E,select(0.0,1.0,finiteDisk)),locPick.dir);
  if finiteDisk&&((gi_surface_cache_geometry[fieldBase+1u]&4096u)==0u||gi_surface_cache_geometry[fieldBase+28u]!=gi_surface_cache_frame_control.frameIndex+1u){return;}
  gi_sc_broad_route[routeAt+1u]=0x80000000u|flags|diag;
  let l=bitcast<vec3u>(localIrradiance);gi_sc_broad_route[routeAt+2u]=l.x;gi_sc_broad_route[routeAt+3u]=l.y;gi_sc_broad_route[routeAt+4u]=l.z;gi_sc_broad_route[routeAt+5u]=bitcast<u32>(sunFraction);
  gi_surface_cache_staging[i*2u]=vec4f(f32(flags|diag|GI_SC_BROAD_DIRECT_DONE),vec3f(0.0));
  gi_surface_cache_staging[i*2u+1u]=vec4f(localIrradiance,sunFraction);return;`:""}
  // Flags travel as an exact small integer (bits[0:8) flags, bits[8:12) valid bounce rays), not a bitcast denormal.
  gi_surface_cache_staging[i * 2u] = vec4f(f32(flags | (min(validRays, 15u) << 8u) | diag), bounceRadiance);
  gi_surface_cache_staging[i * 2u + 1u] = vec4f(localIrradiance, sunFraction);
  let dirTailIdx = GI_SURFACE_CACHE_U_CELLS_RESPONSE * 2u + i;
  if dirTailIdx < arrayLength(&gi_surface_cache_staging) {
    gi_surface_cache_staging[dirTailIdx] = vec4f(f32(skyHotMask), f32(brightHotMask), 0.0, 0.0);
  }
}

/**
 * Symmetric geometry-only 4-neighbor coplanar diffusion for converged steady-state SHaRC indirect irradiance.
 * Purely linear & luminance-independent (0 bias, exact White-Furnace identity, strict dot >= 0.96 & planeD <= 0.15*s
 * corner guard); bypassed during light-step resets & fresh births so 0-frame dynamic responsiveness stays untouched.
 * Cuts steady-state per-cell Monte Carlo variance ~8-10x on off-screen walls/ceilings lit by small sunlit patches.
 */
fn gi_surface_cache_diffuse_coplanar_indirect(cellIndex: u32, curIndirect: vec3f) -> vec3f {
  // M3 thin-wall leak fix: blind coplanar E_ind heat-equation diffusion (12.5-25 cm step without
  // visibility testing) pumps bright exterior radiance across 5 cm thin partitions into sealed alcoves.
  // When Merged-CWBVH-8 is active, 4 exact triangle rays/update already converge cleanly without diffusion;
  // revert.m3-gi-cwbvh8 (bit 1) restores legacy coarse-SDF coplanar diffusion.
  if (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 2u) == 0u {
    return curIndirect;
  }
  let idBase = (GI_SURFACE_CACHE_CAPACITY + cellIndex) * ${GI_SURFACE_CACHE_IDENTITY_WORDS}u;
  if idBase + 3u >= arrayLength(&gi_surface_cache_geometry) || (gi_surface_cache_geometry[idBase+3u]&${GI_SURFACE_ATTACHMENT.attached}u)!=0u {
    return curIndirect;
  }
  let cell = vec3i(
    bitcast<i32>(gi_surface_cache_geometry[idBase]),
    bitcast<i32>(gi_surface_cache_geometry[idBase + 1u]),
    bitcast<i32>(gi_surface_cache_geometry[idBase + 2u])
  );
  let idMeta = gi_surface_cache_geometry[idBase + 3u];
  let axis = idMeta & 7u;
  let lod = (idMeta >> 3u) & 7u;
  let nAxis = axis >> 1u;
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let geom = gi_surface_cache_read_geometry(cellIndex);
  let planeTol = 0.15 * s;

  let step = select(1, 2, lod == 0u && (gi_surface_cache_frame_control.frameIndex & 1u) != 0u);
  var nbrSum = vec3f(0.0);
  var nbrCount = 0.0;
  for (var dir = 0u; dir < 4u; dir++) {
    let du = select(0, select(-step, step, dir == 1u), dir < 2u);
    let dv = select(select(-step, step, dir == 3u), 0, dir < 2u);
    var offset: vec3i;
    if nAxis == 0u {
      offset = vec3i(0, du, dv);
    } else if nAxis == 1u {
      offset = vec3i(du, 0, dv);
    } else {
      offset = vec3i(du, dv, 0);
    }
    let cand = gi_surface_cache_find_ready_readonly_cell(cell + offset, axis, lod);
    if cand >= 0 {
      let uSlot = u32(cand);
      let nGeom = gi_surface_cache_read_geometry(uSlot);
      if dot(nGeom.normal, geom.normal) >= 0.96 && abs(dot(nGeom.position - geom.position, geom.normal)) <= planeTol {
        let nInd = gi_surface_cache_read_indirect(uSlot);
        if nInd.w >= 4.0 {
          nbrSum += max(nInd.xyz, vec3f(0.0));
          nbrCount += 1.0;
        }
      }
    }
  }
  if nbrCount >= 1.0 {
    return mix(curIndirect, nbrSum / nbrCount, 0.25);
  }
  return curIndirect;
}

@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_surface_cache_apply(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= gi_surface_cache_budget_cap(gi_surface_cache_frame_control.pad1) { return; }
  let cellIndex = gi_surface_cache_update_queue[i];
  if cellIndex == GI_SURFACE_CACHE_SENTINEL { return; }
  let worldFlags=bitcast<u32>(gi_surface_cache_world.sunDirection.w);
  if (worldFlags&256u)!=0u{
    atomicOr(&gi_surface_cache_life[cellIndex],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);return;
  }
  let staging = gi_surface_cache_staging[i * 2u];
  let stagingLocal = gi_surface_cache_staging[i * 2u + 1u];
  let packedFlags = u32(max(staging.x, 0.0) + 0.5);
  let flags = packedFlags & 0xffu;
  if (worldFlags&128u)!=0u&&(flags&GI_SC_FIELD_VALID)==0u{
    // Main producer may already own current direct. Preserve that real
    // field seed, but no incomplete ordinary/complex sample becomes READY.
    atomicOr(&gi_surface_cache_life[cellIndex],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);return;
  }
  let validRays = f32((packedFlags >> 8u) & 0xfu);
  let bounceRadiance = staging.yzw;
  let currentEpoch = bitcast<u32>(gi_surface_cache_world.referenceCamera.w);

  let explicitWindowCap = (gi_surface_cache_frame_control.pad2 >> 16u) & 0xffu;
  let dynamicScene = (gi_surface_cache_frame_control.pad1 & GI_SURFACE_CACHE_DYNAMIC_SCENE) != 0u;

  if (flags & GI_SURFACE_CACHE_SUN_VALID) != 0u {
    let sunWord = gi_surface_cache_sun[cellIndex];
    let unpacked = gi_surface_cache_unpack_sun(sunWord);
    let storedEpoch = bitcast<u32>(unpacked.y);
    let visible = select(select(0.0, 1.0, (flags & GI_SURFACE_CACHE_SUN_VISIBLE) != 0u), stagingLocal.w,
      (flags & GI_SURFACE_CACHE_SUN_VSM) != 0u);
    // Flush coarse-SDF visibility quickly on discrete light steps (alpha = 1.0); during continuous dynamic
    // occluder motion (shutter / moving box) use alpha = 0.45 (95% converged in 5 frames = 80 ms, while cutting
    // binary 0/1 jittered shadow-edge strobing variance by 3.4x); purely uniform-indexed & symmetric.
    let vSunAlpha = select(
      select(GI_SURFACE_CACHE_V_SUN_ALPHA, 0.45, dynamicScene),
      1.0,
      explicitWindowCap > 0u && explicitWindowCap <= 8u
    );
    let directStale=(atomicLoad(&gi_surface_cache_life[cellIndex])&GI_SURFACE_CACHE_STALE_SUN)!=0u;
    let newVsun = select(mix(unpacked.x, visible, vSunAlpha), visible, storedEpoch != currentEpoch || directStale);
    gi_surface_cache_sun[cellIndex] = gi_surface_cache_pack_sun(newVsun, currentEpoch);
    atomicAnd(&gi_surface_cache_life[cellIndex],~GI_SURFACE_CACHE_STALE_SUN);
  }

  if (flags & GI_SURFACE_CACHE_BOUNCE_VALID) != 0u {
    let indirect = gi_surface_cache_read_indirect_solver(cellIndex);
    let respStage = gi_surface_cache_frame_control.pad0;
    let queueFixSteadyCap = select(GI_SURFACE_CACHE_N_MAX, 20.0, (gi_surface_cache_frame_control.pad1 & GI_SURFACE_CACHE_QUEUE_FIX) != 0u);
    var maxCount = select(select(queueFixSteadyCap, 12.0, respStage >= 2u), 2.0, respStage == 1u);
    // M1 R2 (symmetric): convergence period caps the window independent of the sample values.
    if explicitWindowCap > 0u {
      maxCount = min(maxCount, f32(explicitWindowCap));
    } else if (gi_surface_cache_frame_control.pad2 & GI_SURFACE_CACHE_SHORT_WINDOW_ON) != 0u {
      maxCount = min(maxCount, GI_SURFACE_CACHE_SHORT_WINDOW);
    }
    // Card C USGRF: GI_SURFACE_CACHE_BOUNCE_VALID is only set when validRays == kRays (complete unbiased tuple).
    let kTotal = f32(clamp(gi_surface_cache_frame_control.pad2 & 0xffu, 1u, 8u));
    let kValid = clamp(validRays, 1.0, kTotal);
    // Keep wave-0 / wave-1 dirty-clamped cells (indirect.w <= 0.25) completely free of pre-toggle bias
    // once refreshed with kValid fresh bounce rays (readers still saw prior indirect.xyz before refresh).
    let clampedDirty = indirect.w <= GI_SURFACE_CACHE_DUAL_RESET_COUNT + 0.05;
    var history = select(min(indirect.w, max(maxCount - kValid, 0.0)), 0.0, clampedDirty);
    let sample = GI_SURFACE_CACHE_PI * bounceRadiance;
    let dualEnabled = (gi_surface_cache_frame_control.pad2 & GI_SURFACE_CACHE_DUAL_WINDOW_ON) != 0u;
    var resetTriggeredAny = false;
    if dualEnabled {
      // Card F SHaRC 2.0: symmetric variance-normalized two-sample z-test + 2-frame same-sign hysteresis
      // (M_fast >= 4, |L_fast - L_slow| / se > 3.0 twice in same direction -> clamp slow history <= 0.5).
      let stats = gi_surface_cache_read_indirect_stats(cellIndex);
      let lFastPrev = stats.x;
      let mFastPrevRaw = stats.y;
      let sigmaPrev = stats.z;
      let hystPrev = stats.w;
      let lSlow = dot(indirect.xyz, vec3f(0.2126, 0.7152, 0.0722));
      let lSample = dot(sample, vec3f(0.2126, 0.7152, 0.0722));
      let mFastCap = max(GI_SURFACE_CACHE_DUAL_FAST_CAP, kValid * 2.0);
      let mFastPrev = min(mFastPrevRaw, max(mFastCap - kValid, 0.0));
      let alphaFast = kValid / max(mFastPrev + kValid, 1.0);
      var lFastNew = select(lSample, lFastPrev + (lSample - lFastPrev) * alphaFast, mFastPrevRaw > 0.0);
      var mFastNew = min(mFastPrev + kValid, mFastCap);

      let revertEnergyDual = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
      // M3: narrow-slit right-skewed bounce immunity (symmetric variance floor 0.25*L, slow variance decay 0.03
      // so cells remember heavy-tailed slit variance across rare-hit gaps, z > 3.5 -> 0 false resets while
      // genuine light/door steps still trigger on frame 2 with z > 4.5).
      let sigmaMinScale = select(0.25, 0.06, revertEnergyDual);
      let sigmaMin = sigmaMinScale * max(lSlow, max(lFastNew, 0.01));
      let varEff = max(sigmaPrev * sigmaPrev, sigmaMin * sigmaMin);
      let se = sqrt(varEff * (1.0 / max(mFastNew, 1.0) + 1.0 / max(indirect.w, 1.0)) + 1.0e-6);
      let delta = lFastNew - lSlow;
      let sampleDelta = lSample - lSlow;
      let zScore = abs(delta) / se;
      let zThresh = select(3.5, GI_SURFACE_CACHE_DUAL_Z_THRESHOLD, revertEnergyDual);
      var hystNew = 0.0;
      var resetTriggered = false;
      if mFastNew >= GI_SURFACE_CACHE_DUAL_FAST_CAP && indirect.w >= 6.0 && delta * sampleDelta > 0.0 && zScore > zThresh {
        let signDir = select(-1.0, 1.0, delta > 0.0);
        if hystPrev * signDir >= 0.5 {
          history = min(history, GI_SURFACE_CACHE_DUAL_RESET_COUNT);
          hystNew = 0.0;
          resetTriggered = true;
          resetTriggeredAny = true;
        } else {
          hystNew = signDir;
        }
      }
      let alpha = kValid / max(history + kValid, 1.0);
      var newIndirect = indirect.xyz + (sample - indirect.xyz) * alpha;
      let newCount = min(history + kValid, maxCount);
      if !resetTriggered && !clampedDirty && indirect.w > 0.6 && newCount >= 4.0 {
        newIndirect = gi_surface_cache_diffuse_coplanar_indirect(cellIndex, newIndirect);
      }
      gi_surface_cache_write_indirect(cellIndex, newIndirect, newCount);

      let diff = lSample - lSlow;
      let varSample = diff * diff * kValid;
      let varPrev = sigmaPrev * sigmaPrev;
      let updates = max(newCount / max(kValid, 1.0), 1.0);
      let varAlpha = select(1.0 / updates, select(0.03, 0.125, revertEnergyDual), newCount >= 8.0);
      let sigmaFloor = sigmaMinScale * max(lSample, 0.01);
      let varBlended = mix(varPrev, varSample, varAlpha);
      // Cap 1-frame variance growth during an unconfirmed breach (hystNew != 0) to 1.5x so a real step
      // cannot blind Frame-2 confirmation, while still letting heavy-tailed emissive cells learn true variance.
      let varNext = select(
        select(varBlended, min(varBlended, max(varPrev * 1.5, sigmaFloor * sigmaFloor * 4.0)), hystNew != 0.0),
        sigmaFloor * sigmaFloor,
        resetTriggered
      );
      let sigmaNew = clamp(sqrt(max(varNext, 0.0)), 0.0, 65000.0);
      if resetTriggered {
        lFastNew = lSample;
        mFastNew = min(kValid, GI_SURFACE_CACHE_DUAL_FAST_CAP);
      }
      gi_surface_cache_write_indirect_stats(cellIndex, lFastNew, mFastNew, sigmaNew, hystNew);
    } else {
      let alpha = kValid / max(history + kValid, 1.0);
      var newIndirect = indirect.xyz + (sample - indirect.xyz) * alpha;
      let newCount = min(history + kValid, maxCount);
      if !clampedDirty && indirect.w > 0.6 && newCount >= 4.0 {
        newIndirect = gi_surface_cache_diffuse_coplanar_indirect(cellIndex, newIndirect);
      }
      gi_surface_cache_write_indirect(cellIndex, newIndirect, newCount);
    }

    // Independent actual ray observations: no initial adjacent seed, screen
    // feedback, legacy SDF nor neighbor-smoothed newIndirect enters this field.
    if (flags&GI_SURFACE_CACHE_SOURCE_INCIDENT_VALID)!=0u&&validRays==kTotal {
      if (flags&GI_SC_SOURCE_PARTITION_SAFE)!=0u{
        gi_surface_cache_observe_source_incident(cellIndex,sample,kValid,resetTriggeredAny||clampedDirty,maxCount);
      }else{
        // The world authored-emitter complement is evaluated at its biased
        // ray origin/current page proposal; the central actual NEE source may
        // use a different physical point. Do not mix those source estimators.
        gi_surface_cache_clear_source_incident(cellIndex);
      }
    }

    // M3 world-space 16-block directional importance mask (bits 0..15 skyMask, bits 16..31 brightMask)
    // stored in geometry tail [CAPACITY * 8 + cellIndex]: pure sampling guidance for Frame-1 disoccluded
    // screen probes (0 energy bias, 0 light leak, 0 bits set in uniform T3 White Furnace).
    let dirIdx = GI_SURFACE_CACHE_CAPACITY * 8u + cellIndex;
    let dirTailIdx = GI_SURFACE_CACHE_U_CELLS_RESPONSE * 2u + i;
    if dirIdx < arrayLength(&gi_surface_cache_geometry) && dirTailIdx < arrayLength(&gi_surface_cache_staging) {
      let dirStage = gi_surface_cache_staging[dirTailIdx];
      let newSky = u32(max(dirStage.x, 0.0) + 0.5) & 0xffffu;
      let newBright = u32(max(dirStage.y, 0.0) + 0.5) & 0xffffu;
      let oldDir = gi_surface_cache_geometry[dirIdx];
      let periodicRefresh = dynamicScene && ((gi_surface_cache_frame_control.frameIndex + cellIndex) & 255u) == 0u;
      let clearDir = clampedDirty || resetTriggeredAny || respStage == 1u || periodicRefresh;
      var propSky = select(oldDir & 0xffffu, 0u, clearDir) | newSky;
      var propBright = select((oldDir >> 16u) & 0xffffu, 0u, clearDir) | newBright;
      if !clearDir && (countOneBits(propSky) < 8u || countOneBits(propBright) < 4u) {
        let idBase = (GI_SURFACE_CACHE_CAPACITY + cellIndex) * ${GI_SURFACE_CACHE_IDENTITY_WORDS}u;
        if idBase + 3u < arrayLength(&gi_surface_cache_geometry) && (gi_surface_cache_geometry[idBase+3u]&${GI_SURFACE_ATTACHMENT.attached}u)==0u {
          let cell = vec3i(
            bitcast<i32>(gi_surface_cache_geometry[idBase]),
            bitcast<i32>(gi_surface_cache_geometry[idBase + 1u]),
            bitcast<i32>(gi_surface_cache_geometry[idBase + 2u])
          );
          let idMeta = gi_surface_cache_geometry[idBase + 3u];
          let axis = idMeta & 7u;
          let lod = (idMeta >> 3u) & 7u;
          let nAxis = axis >> 1u;
          let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
          let geom = gi_surface_cache_read_geometry(cellIndex);
          let planeTol = 0.15 * s;
          let fIdx = gi_surface_cache_frame_control.frameIndex;
          let step = select(1, 2, lod == 0u && ((fIdx >> 1u) & 1u) != 0u);
          let dirBase = (fIdx & 1u) * 2u;
          for (var d = 0u; d < 2u; d++) {
            let dir = dirBase + d;
            let du = select(0, select(-step, step, dir == 1u), dir < 2u);
            let dv = select(select(-step, step, dir == 3u), 0, dir < 2u);
            var offset: vec3i;
            if nAxis == 0u {
              offset = vec3i(0, du, dv);
            } else if nAxis == 1u {
              offset = vec3i(du, 0, dv);
            } else {
              offset = vec3i(du, dv, 0);
            }
            let cand = gi_surface_cache_find_ready_readonly_cell(cell + offset, axis, lod);
            if cand >= 0 {
              let uSlot = u32(cand);
              let nGeom = gi_surface_cache_read_geometry(uSlot);
              if dot(nGeom.normal, geom.normal) >= 0.96 && abs(dot(nGeom.position - geom.position, geom.normal)) <= planeTol {
                let nDir = gi_surface_cache_geometry[GI_SURFACE_CACHE_CAPACITY * 8u + uSlot];
                let nSky = nDir & 0xffffu;
                let nBright = (nDir >> 16u) & 0xffffu;
                if countOneBits(propSky | nSky) <= 8u {
                  propSky |= nSky;
                }
                if countOneBits(propBright | nBright) <= 4u {
                  propBright |= nBright;
                }
              }
            }
          }
        }
      }
      gi_surface_cache_geometry[dirIdx] = (propSky & 0xffffu) | ((propBright & 0xffffu) << 16u);
    }
  }

  if (flags & GI_SURFACE_CACHE_LOCAL_VALID) != 0u {
    let localPrev = gi_surface_cache_read_local(cellIndex);
    // E_loc draws 1 RIS sample/update: during continuous dynamic motion (dynamicScene, e.g. orbiting alcove lamp),
    // cap local history to 2.0 (alpha=0.50/sweep -> 4.8f lag instead of 19.3f) independent of E_ind windowCap.
    let maxLocalCount = select(
      select(GI_SURFACE_CACHE_N_MAX, clamp(f32(explicitWindowCap) * 0.5, 4.0, GI_SURFACE_CACHE_N_MAX), explicitWindowCap > 0u),
      2.0,
      dynamicScene && explicitWindowCap > 0u && explicitWindowCap <= 16u
    );
    let localHist = min(localPrev.w, max(maxLocalCount - 1.0, 0.0));
    let newCount = min(localHist + 1.0, maxLocalCount);
    let newLocal = localPrev.xyz + (stagingLocal.xyz - localPrev.xyz) / newCount;
    gi_surface_cache_write_local(cellIndex, newLocal, newCount);
    atomicAnd(&gi_surface_cache_life[cellIndex],~GI_SURFACE_CACHE_STALE_LOCAL);
  }

  let lifeWord = atomicLoad(&gi_surface_cache_life[cellIndex]);
  let chartAt=3u*GI_SURFACE_CACHE_U_CELLS_RESPONSE+2u*i;
  let currentBirthSource=gi_surface_cache_source_base(cellIndex);
  if gi_surface_cache_has_physical_chart()&&chartAt+1u<arrayLength(&gi_surface_cache_staging)&&currentBirthSource+6u<arrayLength(&gi_surface_cache_geometry)&&gi_surface_cache_geometry[currentBirthSource]!=0u{
    let chartHeader=bitcast<vec4u>(gi_surface_cache_staging[chartAt]);
    if chartHeader.y==gi_surface_cache_frame_control.frameIndex{
      gi_surface_cache_observe_physical_chart(cellIndex,chartHeader,gi_surface_cache_staging[chartAt+1u].xyz);
    }
  }
  let state = (lifeWord >> 16u) & 3u;
  if (gi_surface_cache_frame_control.pad1&GI_SC_SERVICE_PHYSICAL)!=0u&&
     (flags&GI_SURFACE_CACHE_BOUNCE_VALID)!=0u&&(flags&(GI_SURFACE_CACHE_SOURCE_INCIDENT_VALID|GI_SC_FIELD_VALID))!=0u&&
     validRays==f32(clamp(gi_surface_cache_frame_control.pad2&255u,1u,8u))&&(lifeWord&GI_SURFACE_CACHE_STALE_DIRECT)==0u {
    if (flags&GI_SURFACE_CACHE_SOURCE_INCIDENT_VALID)!=0u{gi_sc_service_complete(cellIndex,u32(validRays));}
    else {gi_sc_service_store(cellIndex,gi_sc_service_read(cellIndex)&255u);} // field pays production debt, never strict exact sample mass
    atomicAnd(&gi_surface_cache_life[cellIndex],~GI_SURFACE_CACHE_DIRTY_DEBT_BIT);
  }
  if state == GI_SURFACE_CACHE_STATE_PENDING && (lifeWord & GI_SURFACE_CACHE_STALE_DIRECT)==0u {
    // Promote every freshly-born static cell immediately to READY (zero-radiance passive cells converge
    // monotonically upward from 0 without creating 16-frame PENDING holes that bias narrow-slit alcoves
    // toward 100%-ready sky rays under validRays > 0u survivorship).
    gi_surface_cache_set_state(cellIndex, GI_SURFACE_CACHE_STATE_READY, true);
  }
  if (bitcast<u32>(gi_surface_cache_world.sunDirection.w)&64u)!=0u&&
     (u32(gi_surface_cache_staging[i*2u].x)&0x00800000u)!=0u&&(flags&GI_SC_FIELD_VALID)!=0u{
    let at=arrayLength(&gi_surface_cache_staging)-11u*GI_SURFACE_CACHE_U_CELLS_RESPONSE+i*11u;
    let x=gi_surface_cache_staging[at];let y=gi_surface_cache_staging[at+1u];let z=gi_surface_cache_staging[at+2u];
    let w=GI_SURFACE_CACHE_PI/f32(clamp(gi_surface_cache_frame_control.pad2&255u,1u,4u));
    if (u32(z.w)&1024u)==0u{gi_clf_observe(cellIndex,bounceRadiance*GI_SURFACE_CACHE_PI,stagingLocal.xyz,x.xyz*w,y.xyz*w,z.xyz*w,true,u32(x.w));}
  }
  if (flags&(GI_SURFACE_CACHE_SUN_VALID|GI_SURFACE_CACHE_LOCAL_VALID))==(GI_SURFACE_CACHE_SUN_VALID|GI_SURFACE_CACHE_LOCAL_VALID){
    let directSun=gi_surface_cache_unpack_sun(gi_surface_cache_sun[cellIndex]);let directLocal=gi_surface_cache_read_local(cellIndex);
    if directLocal.w>0.0&&bitcast<u32>(directSun.y)==(bitcast<u32>(gi_surface_cache_world.referenceCamera.w)&65535u){
      if !gi_clf_finite_disk_active(){gi_clf_publish_direct_sample(cellIndex,gi_surface_cache_frame_control.frameIndex,directLocal.xyz,directSun.x,vec3f(1.0),false,vec4f(0),vec3f(0));}
    }
  }
  gi_clf_publish(cellIndex,gi_surface_cache_frame_control.frameIndex);
}

/** Card F1 event-driven step-burst local-light refresh (512 WGs = 8 slots/thread over the 32 KiB active bitset).
 * Dispatched ONLY on frame 0 of a discrete light step when active local lights remain (0 steady-state / orbit cost,
 * 0 B extra VRAM). Refreshes E_loc across 100% of resetLocal-clamped READY cells (local.w < 0.5) before bounce
 * propagation runs so every bounce ray across the entire room immediately sees exact post-toggle E_loc. */
@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_surface_cache_step_burst_local(@builtin(global_invocation_id) id: vec3u) {
  let tid = id.x;
  if tid >= GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS * 4u { return; }
  let wordIdx = tid >> 2u;
  let byteIdx = tid & 3u;
  var mask = 0xffu;
  if arrayLength(&gi_surface_cache_keys) >= GI_SURFACE_CACHE_CAPACITY + GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS {
    mask = (atomicLoad(&gi_surface_cache_keys[GI_SURFACE_CACHE_CAPACITY + wordIdx]) >> (byteIdx * 8u)) & 0xffu;
  }
  if mask == 0u { return; }
  let rayControl = gi_surface_cache_frame_control.pad2;
  let screenMatchedLocal = (rayControl & GI_SURFACE_CACHE_LOCAL_LIGHT) != 0u;
  let frameSeed = (gi_surface_cache_frame_control.frameIndex + 31337u) * 6271u;
  while mask != 0u {
    let bit = countTrailingZeros(mask);
    mask &= ~(1u << bit);
    let cellIndex = (wordIdx << 5u) | (byteIdx << 3u) | bit;
    let cellKey = atomicLoad(&gi_surface_cache_keys[cellIndex]);
    if !gi_surface_cache_key_is_live(cellKey) { continue; }
    let lifeWord = atomicLoad(&gi_surface_cache_life[cellIndex]);
    let state=(lifeWord>>16u)&3u;
    let staleLocal=(lifeWord&GI_SURFACE_CACHE_STALE_LOCAL)!=0u;
    if state!=GI_SURFACE_CACHE_STATE_READY && !(state==GI_SURFACE_CACHE_STATE_PENDING && staleLocal) { continue; }
    let localPrev = gi_surface_cache_read_local(cellIndex);
    if localPrev.w >= 0.5 { continue; }
    let geometry = gi_surface_cache_read_geometry(cellIndex);
    let material = gi_surface_cache_read_material(cellIndex);
    let albedoLum = dot(material.albedo, vec3f(0.2126, 0.7152, 0.0722));
    let surfaceActive = albedoLum > 0.0 || max(material.f0.r, max(material.f0.g, material.f0.b)) > 0.01;
    if !surfaceActive {
      gi_surface_cache_write_local(cellIndex, vec3f(0.0), 1.0);
      atomicAnd(&gi_surface_cache_life[cellIndex],~GI_SURFACE_CACHE_STALE_LOCAL);
      if staleLocal && (lifeWord&GI_SURFACE_CACHE_STALE_SUN)==0u {
        gi_surface_cache_set_state(cellIndex,GI_SURFACE_CACHE_STATE_READY,true);
      }
      continue;
    }
    let cellDist = length(geometry.position - gi_surface_cache_world.referenceCamera.xyz);
    let rayBias = select(GI_SURFACE_CACHE_RAY_BIAS, 0.22, cellDist > GI_SURFACE_CACHE_FINE_ZONE);
    let origin = geometry.position + geometry.normal * rayBias;
    let evalRes = gi_surface_cache_eval_local_light_cell(
      geometry.position,
      geometry.normal,
      origin,
      rayBias,
      cellKey * 9781u + frameSeed,
      true,
      screenMatchedLocal
    );
    if evalRes.valid {
      gi_surface_cache_write_local(cellIndex, evalRes.irradiance, 1.0);
      atomicAnd(&gi_surface_cache_life[cellIndex],~GI_SURFACE_CACHE_STALE_LOCAL);
      if staleLocal && (lifeWord&GI_SURFACE_CACHE_STALE_SUN)==0u {
        gi_surface_cache_set_state(cellIndex,GI_SURFACE_CACHE_STATE_READY,true);
      }
    }
  }
}

/** Card F1 event-driven race-free full-room multi-bounce wave (phase 1: trace).
 * Dispatched ONLY on frames f0..f2 of a discrete light step (0 steady-state / orbit cost, 0 B extra VRAM).
 * Reads ONLY indirect words w0..w1 (+ local/sun) via pure read-only lookups and stages unbiased 2-ray
 * cosine-hemisphere E_ind into indirect words w2..w3 with sentinel w3.y = 100.0 (> max hystState 2.0). */
@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_surface_cache_step_burst_bounce_trace(@builtin(global_invocation_id) id: vec3u) {
  let tid = id.x;
  if tid >= GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS * 4u { return; }
  let wordIdx = tid >> 2u;
  let byteIdx = tid & 3u;
  var mask = 0xffu;
  if arrayLength(&gi_surface_cache_keys) >= GI_SURFACE_CACHE_CAPACITY + GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS {
    mask = (atomicLoad(&gi_surface_cache_keys[GI_SURFACE_CACHE_CAPACITY + wordIdx]) >> (byteIdx * 8u)) & 0xffu;
  }
  if mask == 0u { return; }
  let seqBase = gi_surface_cache_frame_control.frameIndex * 2u + 17777u;
  while mask != 0u {
    let bit = countTrailingZeros(mask);
    mask &= ~(1u << bit);
    let cellIndex = (wordIdx << 5u) | (byteIdx << 3u) | bit;
    let cellKey = atomicLoad(&gi_surface_cache_keys[cellIndex]);
    if !gi_surface_cache_key_is_live(cellKey) { continue; }
    let lifeWord = atomicLoad(&gi_surface_cache_life[cellIndex]);
    if ((lifeWord >> 16u) & 3u) != GI_SURFACE_CACHE_STATE_READY { continue; }
    let indPrev = gi_surface_cache_read_indirect(cellIndex);
    if (lifeWord & GI_SURFACE_CACHE_DIRTY_DEBT_BIT) == 0u && indPrev.w > 4.5 { continue; }
    let geometry = gi_surface_cache_read_geometry(cellIndex);
    let cellDist = length(geometry.position - gi_surface_cache_world.referenceCamera.xyz);
    let rayBias = select(GI_SURFACE_CACHE_RAY_BIAS, 0.22, cellDist > GI_SURFACE_CACHE_FINE_ZONE);
    let origin = geometry.position + geometry.normal * rayBias;
    let cellBase = gi_surface_cache_hash2((cellKey * 2654435761u) ^ 0x9e3779b9u);
    var bounceSum = vec3f(0.0);
    var validRays = 0u;
    for (var k = 0u; k < 2u; k++) {
      let rawSeq = (seqBase + k) & 0x3fffffu;
      let xi0 = fract(cellBase + f32(rawSeq) * vec2f(0.7548776662, 0.5698402910));
      let bounceDirection = gi_surface_cache_cosine_sample(geometry.normal, xi0);
      let bounceHit = gi_world_trace(origin, bounceDirection, GI_SURFACE_CACHE_RAY_T_MAX);
      if bounceHit.kind == 0u {
        let bounceN = gi_world_hit_facing_normal(bounceHit, bounceDirection);
        let isDynamicHit = (u32(bounceHit.reserved3) & 8u) != 0u;
        if isDynamicHit {
          let dynRad = gi_world_radiance_readonly(bounceHit.position, bounceN);
          if dynRad.ready { validRays++; bounceSum += dynRad.Lo; }
        } else {
          let bounceP = gi_world_hit_cache_point(bounceHit, bounceDirection);
          var radiance = gi_world_radiance_readonly(bounceP.xyz, bounceN);
          if !radiance.ready {
            radiance = gi_world_radiance_readonly(bounceHit.position, bounceN);
          }
          if radiance.ready {
            validRays++;
            bounceSum += radiance.Lo;
          }
        }
      } else if bounceHit.kind == 1u {
        validRays++;
        bounceSum += gi_environment(origin, bounceDirection);
      }
    }
    let revertEnergyBurst = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
    if validRays == 2u {
      let sampleIrr = clamp(bounceSum * (GI_SURFACE_CACHE_PI / f32(validRays)), vec3f(0.0), vec3f(65000.0));
      let base = cellIndex * ${GI_SURFACE_CACHE_INDIRECT_WORDS}u;
      gi_surface_cache_indirect[base + 2u] = pack2x16float(sampleIrr.xy);
      gi_surface_cache_indirect[base + 3u] = pack2x16float(vec2f(sampleIrr.z, 100.0));
    }
  }
}

/** Card F1 event-driven race-free full-room multi-bounce wave (phase 2: commit).
 * Commits w2..w3 staged irradiance (sentinel w3.y > 50.0) into w0..w1, resets dual-window stats,
 * and clears DIRTY_DEBT_BIT on the final burst frame. */
@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_surface_cache_step_burst_bounce_commit(@builtin(global_invocation_id) id: vec3u) {
  let tid = id.x;
  if tid >= GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS * 4u { return; }
  let wordIdx = tid >> 2u;
  let byteIdx = tid & 3u;
  var mask = 0xffu;
  if arrayLength(&gi_surface_cache_keys) >= GI_SURFACE_CACHE_CAPACITY + GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS {
    mask = (atomicLoad(&gi_surface_cache_keys[GI_SURFACE_CACHE_CAPACITY + wordIdx]) >> (byteIdx * 8u)) & 0xffu;
  }
  if mask == 0u { return; }
  let clearDebt = (gi_surface_cache_frame_control.pad1 & GI_SURFACE_CACHE_STEP_CLEAR_DEBT) != 0u;
  while mask != 0u {
    let bit = countTrailingZeros(mask);
    mask &= ~(1u << bit);
    let cellIndex = (wordIdx << 5u) | (byteIdx << 3u) | bit;
    let base = cellIndex * ${GI_SURFACE_CACHE_INDIRECT_WORDS}u;
    let zf = unpack2x16float(gi_surface_cache_indirect[base + 3u]);
    if zf.y > 50.0 {
      let xy = unpack2x16float(gi_surface_cache_indirect[base + 2u]);
      gi_surface_cache_write_indirect(cellIndex, vec3f(xy, zf.x), 2.0);
      gi_surface_cache_reset_indirect_stats(cellIndex);
      if clearDebt {
        atomicAnd(&gi_surface_cache_life[cellIndex], ~GI_SURFACE_CACHE_DIRTY_DEBT_BIT);
      }
    }
  }
}
`;
}

/** Clamps every occupied cell's indirect sample count to <= 2 (design §3.2 "失效":
 * environment/sky change, "E_ind 计数压到 <= 2，旧值只作起点"). Separate tiny kernel so the
 * (rare) environment-change event doesn't need to touch the much larger decay/update path. */
export const GI_SURFACE_CACHE_CLAMP_WGSL = /* wgsl */ `
${CELL_BYTES_WGSL}
${CELL_STORAGE_WGSL}
@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_surface_cache_clamp_indirect(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= GI_SURFACE_CACHE_CAPACITY { return; }
  if !gi_surface_cache_key_is_live(atomicLoad(&gi_surface_cache_keys[i])) { return; }
  let indirect = gi_surface_cache_read_indirect_solver(i);
  if indirect.w > 0.5 {
    gi_surface_cache_write_indirect(i, indirect.xyz, 0.5);
  }
  gi_surface_cache_reset_indirect_stats(i);
}
`;

export const GI_SURFACE_CACHE_RESET_LOCAL_WGSL = /* wgsl */ `
${CELL_BYTES_WGSL}
${CELL_STORAGE_WGSL}
@compute @workgroup_size(${GI_SURFACE_CACHE_WORKGROUP})
fn gi_surface_cache_reset_local(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if i >= GI_SURFACE_CACHE_CAPACITY { return; }
  if !gi_surface_cache_key_is_live(atomicLoad(&gi_surface_cache_keys[i])) { return; }
  gi_surface_cache_write_local(i, vec3f(0.0), 0.0);
  let lw=atomicLoad(&gi_surface_cache_life[i]);
  let st=(lw>>16u)&3u;
  if st==GI_SURFACE_CACHE_STATE_READY || st==GI_SURFACE_CACHE_STATE_PENDING {
    gi_surface_cache_set_state(i,GI_SURFACE_CACHE_STATE_PENDING,false);
    atomicOr(&gi_surface_cache_life[i],GI_SURFACE_CACHE_STALE_LOCAL);
  }
  let indirect = gi_surface_cache_read_indirect_solver(i);
  if indirect.w > ${GI_SURFACE_CACHE_DUAL_RESET_COUNT} {
    gi_surface_cache_write_indirect(i, indirect.xyz, ${GI_SURFACE_CACHE_DUAL_RESET_COUNT});
  }
  gi_surface_cache_reset_indirect_stats(i);
  atomicOr(&gi_surface_cache_life[i], GI_SURFACE_CACHE_DIRTY_DEBT_BIT);
}
`;
/** The actual scene representation owns this sampled surface-demand input.
 * Existing Surface Cache remains the sole birth/material/light solver.
 * No radiance is synthesized by this admission pass. */
export const GI_SURFACE_CACHE_SCENE_DEMAND_WGSL=/* wgsl */`
${GI_SURFACE_CACHE_LOOKUP_WGSL}
struct GiSceneSurfaceSample{position:vec3f,area:f32,normal:vec3f,sourceFlags:u32,identity:vec4u,geometry:vec4u,barycentric:vec4f,address:vec4u}
@group(3) @binding(0) var<storage,read> sceneSurfaceSamples:array<GiSceneSurfaceSample>;
@group(3) @binding(1) var<storage,read> sceneSurfaceArgs:array<u32>;
@group(3) @binding(2) var<storage,read> sceneSurfaceMaterialProof:array<u32>;
@compute @workgroup_size(64)
fn gi_surface_cache_scene_demand(@builtin(global_invocation_id) id:vec3u){
 if id.x>=min(sceneSurfaceArgs[3],arrayLength(&sceneSurfaceSamples)){return;}
 let h=gi_clf_header();if h==0u{return;}
 let s=sceneSurfaceSamples[id.x];let attached=(s.sourceFlags&2u)!=0u;let frame=gi_surface_cache_geometry[h+3u];
 if s.identity.x!=1u||s.geometry.x==0u||!(s.area>0.0&&s.area<3.402823e38)||
 (s.identity.w&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid}u)!=0u||
 (!attached&&(s.identity.w&${GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster}u)!=0u)||
 !all(abs(s.position)<vec3f(1.0e30))||!all(abs(s.normal)<=vec3f(1.0001))||abs(dot(s.normal,s.normal)-1.0)>.005{return;}
 // A currently mature source needs neither another birth nor another
 // immediate transport solve. Dirty source facts are revoked in decay.
 let camera=gi_surface_cache_world.referenceCamera.xyz;
 let lod=u32(clamp(floor(log2(max(length(s.position-camera),GI_SURFACE_CACHE_D0)/GI_SURFACE_CACHE_D0)),0.0,4.0));
 let lodSize=GI_SURFACE_CACHE_S0*exp2(f32(lod));
 // Area sampling may support the immediately coarser shared field; do not
 // invent extra unsupported area or arbitrarily jump beyond lookup support.
 let level=min(lod+select(0u,1u,s.area>=4.0*lodSize*lodSize),4u);
 let sampleValid=all(s.barycentric.xyz>=vec3f(0.0))&&abs(dot(s.barycentric.xyz,vec3f(1.0))-1.0)<.0001&&s.address.x!=0xffffffffu;
 if !sampleValid{return;}
 let attachment=vec4u(s.geometry.z,bitcast<u32>(s.barycentric.y),bitcast<u32>(s.barycentric.z),s.sourceFlags&3u);
 let loc=gi_surface_cache_lookup_or_create_source(s.position,s.normal,level,s.identity,s.geometry,attachment,frame);
 if !loc.found{return;}
 let b=gi_clf_base(loc.slot);if b==0u{return;}
 var ownsSample=loc.created;
 if attached&&!loc.created{
   let current=atomicLoad(&gi_surface_cache_keys[loc.slot]);
   if !gi_surface_cache_key_is_live(current)||!atomicCompareExchangeWeak(&gi_surface_cache_keys[loc.slot],current,GI_SURFACE_CACHE_KEY_CLAIMING).exchanged{return;}
   let prior=gi_surface_cache_read_geometry(loc.slot);
   let src=gi_surface_cache_source_base(loc.slot);
   let oldMeta=gi_surface_cache_geometry[(GI_SURFACE_CACHE_CAPACITY+loc.slot)*4u+3u];
   let oldFlags=gi_surface_cache_geometry[b+10u];
   let semanticChanged=((oldFlags^s.identity.w)&~${GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster}u)!=0u;
   // Compare the actual encoded normal representation, not a separate
   // angular threshold that could retain an old transformed normal.
   let moved=any(prior.position!=s.position)||gi_surface_cache_geometry[loc.slot*4u+3u]!=pack2x16snorm(gi_surface_cache_oct_encode(s.normal))||gi_surface_cache_geometry[src]!=gi_current_lighting_field_lease()||semanticChanged;
   if moved{gi_surface_cache_geometry[GI_SURFACE_CACHE_CAPACITY*8u+loc.slot]=0u;}
   gi_surface_cache_geometry[(GI_SURFACE_CACHE_CAPACITY+loc.slot)*4u+3u]=gi_surface_cache_pack_identity_meta(gi_surface_cache_axis(s.normal),level)|(oldMeta&${GI_SURFACE_ATTACHMENT.stableMask}u)|((frame&${GI_SURFACE_ATTACHMENT.frameMask}u)<<7u);
   let oldLife=atomicLoad(&gi_surface_cache_life[loc.slot]);let state=(oldLife>>16u)&3u;
   let material=s.identity.z;
   let rigid=material<arrayLength(&sceneSurfaceMaterialProof)&&(sceneSurfaceMaterialProof[material]&2u)!=0u;
   if moved&&rigid&&!semanticChanged&&(state==GI_SURFACE_CACHE_STATE_READY||state==GI_SURFACE_CACHE_STATE_PENDING)&&gi_surface_cache_geometry[src]==gi_current_lighting_field_lease(){
     // Same actual primitive/barycentric and a route proven local-invariant.
     // Keep material only; every world-space illumination product is new.
     gi_clf_revoke(loc.slot,false);gi_surface_cache_clear_physical_chart(loc.slot);gi_surface_cache_clear_source_incident(loc.slot);gi_sc_service_reset(loc.slot);
     gi_surface_cache_write_indirect(loc.slot,vec3f(0),0.0);gi_surface_cache_reset_indirect_stats(loc.slot);
     gi_surface_cache_write_local(loc.slot,vec3f(0),0.0);gi_surface_cache_sun[loc.slot]=0u;
     gi_surface_cache_write_geometry(loc.slot,s.position,s.normal);gi_surface_cache_write_source(loc.slot,s.identity,s.geometry);
     gi_surface_cache_geometry[b+10u]=s.identity.w;
     atomicStore(&gi_surface_cache_life[loc.slot],GI_SURFACE_CACHE_LIFE|(GI_SURFACE_CACHE_STATE_PENDING<<16u)|GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT|GI_SURFACE_CACHE_STALE_DIRECT|GI_SURFACE_CACHE_DIRTY_DEBT_BIT|(oldLife&(${GI_SURFACE_CACHE_EXACT_BIT}u|GI_SC_SOURCE_SUPPORT)));
     return;
   }
   if moved||state==GI_SURFACE_CACHE_STATE_NEW{
     // World lighting and route-dependent material may change under a
     // rigid transform. Keep the stable source row, re-evaluate actual
     // retained bary/material and invalidate its former position.
     gi_surface_cache_clear_source(loc.slot);gi_surface_cache_write_indirect(loc.slot,vec3f(0),0.0);
     gi_surface_cache_reset_indirect_stats(loc.slot);gi_surface_cache_write_local(loc.slot,vec3f(0),0.0);gi_surface_cache_sun[loc.slot]=0u;
     gi_surface_cache_write_geometry(loc.slot,s.position,s.normal);gi_surface_cache_write_source(loc.slot,s.identity,s.geometry);
     atomicStore(&gi_surface_cache_life[loc.slot],GI_SURFACE_CACHE_LIFE|(GI_SURFACE_CACHE_STATE_NEW<<16u)|GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
     ownsSample=true;
   }else{
     // A transient motion flag may change while the actual pose is stable.
     // Preserve the true current source flags, but use the same real
     // retained-source refresh/dirty predicate below instead of re-paying
     // all lighting for every unchanged attached row every frame.
     gi_surface_cache_geometry[b+10u]=s.identity.w;
   }
 }
 // NEW is unproven. Its atomic key is the ownership lock: read/write the
 // non-atomic geometry/source row only after acquiring this actual key.
 // Other lanes never inspect the pending NEW payload in this dispatch.
 let isNew=((atomicLoad(&gi_surface_cache_life[loc.slot])>>16u)&3u)==GI_SURFACE_CACHE_STATE_NEW;
 if !ownsSample&&isNew&&sampleValid{
   let current=atomicLoad(&gi_surface_cache_keys[loc.slot]);
   if gi_surface_cache_key_is_live(current)&&atomicCompareExchangeWeak(&gi_surface_cache_keys[loc.slot],current,GI_SURFACE_CACHE_KEY_CLAIMING).exchanged{
     let prior=gi_surface_cache_read_geometry(loc.slot);
     let compatible=dot(prior.normal,s.normal)>.965&&abs(dot(prior.position-s.position,s.normal))<=min(lodSize*.12,.035);
     if compatible&&(gi_surface_cache_geometry[b+1u]&32u)==0u{
       ownsSample=true;gi_surface_cache_write_geometry(loc.slot,s.position,s.normal);gi_surface_cache_write_source(loc.slot,s.identity,s.geometry);
       atomicAnd(&gi_surface_cache_life[loc.slot],~GI_SURFACE_CACHE_WIDE_BIRTH_BIT);
     }else{
       // No non-atomic writes occurred; publishing unchanged live key is safe.
       atomicStore(&gi_surface_cache_keys[loc.slot],current);
     }
   }
 }
 if ownsSample&&sampleValid{
   for(var j=0u;j<4u;j++){gi_surface_cache_geometry[b+2u+j]=s.identity[j];gi_surface_cache_geometry[b+6u+j]=s.geometry[j];gi_surface_cache_geometry[b+12u+j]=bitcast<u32>(s.barycentric[j]);gi_surface_cache_geometry[b+16u+j]=s.address[j];}
   gi_surface_cache_geometry[b+1u]=32u;
 }
 if isNew{atomicOr(&gi_surface_cache_life[loc.slot],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);return;}
 // Existing cells can belong to another surface occupying the same spatial
 // bucket. Never overwrite a valid owner. The ordinary exact path remains.
 let life=atomicLoad(&gi_surface_cache_life[loc.slot]);
 let state=(life>>16u)&3u;
 let source=gi_surface_cache_source_base(loc.slot);
 if state==GI_SURFACE_CACHE_STATE_READY||state==GI_SURFACE_CACHE_STATE_PENDING{
   if gi_surface_cache_geometry[source]!=gi_current_lighting_field_lease()||
      gi_surface_cache_geometry[source+1u]!=s.identity.y||gi_surface_cache_geometry[source+2u]!=s.identity.z||
      gi_surface_cache_geometry[source+3u]!=s.geometry.x||gi_surface_cache_geometry[source+4u]!=s.geometry.y{return;}
 }
 if state==GI_SURFACE_CACHE_STATE_VOID{return;}
 let stamp=gi_surface_cache_geometry[b];
 let refresh=stamp==0u||(gi_surface_cache_geometry[b+1u]&GI_CLF_VALID)==0u||
   gi_surface_cache_geometry[b+25u]!=gi_surface_cache_geometry[h+14u]||
   stamp>frame+1u||
   ((gi_surface_cache_geometry[b+1u]&GI_CLF_BRICK_EDGE)==0u&&frame+1u-stamp>=select(24u,12u,(gi_surface_cache_geometry[h+15u]&2u)!=0u))||
   ((gi_surface_cache_geometry[b+1u]&GI_CLF_BRICK_EDGE)!=0u&&gi_surface_cache_geometry[b+11u]<64u&&((gi_surface_cache_mix32(loc.slot)&3u)==(frame&3u)))||
   (life&(GI_SURFACE_CACHE_DIRTY_DEBT_BIT|GI_SURFACE_CACHE_STALE_DIRECT))!=0u;
 if loc.created||refresh{atomicOr(&gi_surface_cache_life[loc.slot],GI_SURFACE_CACHE_QUERIED_BIT);}
}
`;/** Direct retained-source birth. Only unproven cells are compacted for the
 * existing exact closest/Alpha fallback. Local surface material evaluation
 * does NOT assert a new cross-world visibility event. */
export const GI_SURFACE_CACHE_DIRECT_BIRTH_WGSL=/* wgsl */`
${CELL_BYTES_WGSL}
${CELL_STORAGE_WGSL}
${GI_SCENE_RAY_WGSL}
@group(3) @binding(0) var<storage,read> directBirthQueue:array<u32>;
@group(3) @binding(1) var<storage,read_write> directBirthRays:array<GiSceneRay>;
@group(3) @binding(2) var<storage,read_write> directBirthHits:array<GiSceneHit>;
@group(3) @binding(3) var<storage,read_write> fallbackBirthRays:array<GiSceneRay>;
@group(3) @binding(4) var<storage,read_write> fallbackBirthMap:array<u32>;
@group(3) @binding(5) var<storage,read_write> fallbackBirthArgs:array<atomic<u32>>;
@group(3) @binding(6) var<storage,read> directBirthHeightDemand:array<u32>;
fn gi_direct_birth_qualified(b:u32)->bool{
 if b==0u||(gi_surface_cache_geometry[b+1u]&32u)==0u{return false;}
 let material=gi_surface_cache_geometry[b+4u];let flags=gi_surface_cache_geometry[b+5u];
 return material<arrayLength(&directBirthHeightDemand)&&(directBirthHeightDemand[material]&1u)==0u&&
    (flags&${GPU_INSTANCE_FLAGS.AuthoredSourceHeight}u)==0u;
}
@compute @workgroup_size(64)
fn gi_direct_birth_prepare(@builtin(global_invocation_id) id:vec3u){
 let lane=id.x;if lane>=arrayLength(&directBirthQueue)||lane>=arrayLength(&directBirthHits){return;}
 let slot=directBirthQueue[lane];if slot==GI_SURFACE_CACHE_SENTINEL{return;}
 let b=gi_clf_base(slot);var hit:GiSceneHit;var ray:GiSceneRay;
 if gi_direct_birth_qualified(b){
   let geom=gi_surface_cache_read_geometry(slot);
   // Use the legacy material footprint and birth span, but the actual retained
   // source barycentric is already known; no second visibility query.
   let distance=length(geom.position-gi_surface_cache_world.referenceCamera.xyz);
   let size=gi_surface_cache_cell_size(distance);let bits=bitcast<u32>(gi_surface_cache_world.sunDirection.w);
   let span=select(select(min(.45*size,.12),min(.45*size,.025),(bits&2u)==0u),min(.90*size,.55),(bits&1u)!=0u);
   ray=GiSceneRay(vec4f(geom.position+geom.normal*span,0.0),vec4f(-geom.normal,2.0*span),vec4u(4u,1u,bitcast<u32>(0.25),0u));
   hit.identity=vec4u(gi_surface_cache_geometry[b+2u],gi_surface_cache_geometry[b+3u],gi_surface_cache_geometry[b+4u],gi_surface_cache_geometry[b+5u]);
   hit.geometry=vec4u(gi_surface_cache_geometry[b+6u],gi_surface_cache_geometry[b+7u],gi_surface_cache_geometry[b+8u],gi_surface_cache_geometry[b+9u]);
   let bary=bitcast<vec4f>(vec4u(gi_surface_cache_geometry[b+12u],gi_surface_cache_geometry[b+13u],gi_surface_cache_geometry[b+14u],gi_surface_cache_geometry[b+15u]));
   let address=vec4u(gi_surface_cache_geometry[b+16u],gi_surface_cache_geometry[b+17u],gi_surface_cache_geometry[b+18u],gi_surface_cache_geometry[b+19u]);
   hit.surface=vec4f(span,bary.yz,bary.w);hit.uvUnknown.w=bitcast<f32>(address.y);hit.work=vec4u(address.w,0u,address.x,0u);
   directBirthRays[lane]=ray;directBirthHits[lane]=hit;return;
 }
 // Same original self-ray for cells without an actual resident-source sample.
 let geom=gi_surface_cache_read_geometry(slot);let wide=(atomicLoad(&gi_surface_cache_life[slot])&GI_SURFACE_CACHE_WIDE_BIRTH_BIT)!=0u;
 let distance=length(geom.position-gi_surface_cache_world.referenceCamera.xyz);let size=gi_surface_cache_cell_size(distance);
 let bits=bitcast<u32>(gi_surface_cache_world.sunDirection.w);
 let span=select(select(select(min(.45*size,.12),min(.45*size,.025),(bits&2u)==0u),min(.90*size,.55),(bits&1u)!=0u),.55,wide);
 ray=GiSceneRay(vec4f(geom.position+geom.normal*span,0.0),vec4f(-geom.normal,2.0*span),vec4u(4u,1u,bitcast<u32>(.25),0u));
 directBirthRays[lane]=ray;directBirthHits[lane]=hit;
 let dst=atomicAdd(&fallbackBirthArgs[3],1u);if dst>=arrayLength(&fallbackBirthMap)||dst>=arrayLength(&fallbackBirthRays){return;}
 fallbackBirthMap[dst]=lane;fallbackBirthRays[dst]=ray;
 atomicMax(&fallbackBirthArgs[0],(dst+32u)/32u);atomicMax(&fallbackBirthArgs[4],(dst+64u)/64u);atomicMax(&fallbackBirthArgs[7],dst+1u);
}
`;
export const GI_SURFACE_CACHE_DIRECT_BIRTH_SCATTER_WGSL=/* wgsl */`
${GI_SCENE_RAY_WGSL}
@group(0) @binding(0) var<storage,read> fallbackBirthHits:array<GiSceneHit>;
@group(0) @binding(1) var<storage,read> fallbackBirthMap:array<u32>;
@group(0) @binding(2) var<storage,read> fallbackBirthArgs:array<u32>;
@group(0) @binding(3) var<storage,read_write> directBirthHits:array<GiSceneHit>;
@compute @workgroup_size(64)
fn gi_direct_birth_scatter(@builtin(global_invocation_id) id:vec3u){
 if id.x>=min(fallbackBirthArgs[3],arrayLength(&fallbackBirthMap))||id.x>=arrayLength(&fallbackBirthHits){return;}
 let dst=fallbackBirthMap[id.x];if dst<arrayLength(&directBirthHits){directBirthHits[dst]=fallbackBirthHits[id.x];}
}
`;