import {giBroadUncertainRiskWgsl} from "../gi/gi_broad_uncertain_risk.js";
import { giMissingLeafFeedbackWgsl } from "../gi/gi_missing_leaf_feedback.js";
/**
 * Card H2 (V2-H2-Ultra Pillar 1): 3-Stage Hybrid Sun Shadow + Posterior-Variance Elliptical SIGMA-Pyramid.
 *
 * Replaces legacy 1-pass VSM + `BendScreenSpaceShadowsPass` (Scope 334, retired):
 *   Stage 1 (`SunShadow/ClassifyAndPreMarch`, WG 8x4, <= 36 VGPR):
 *     - 0-25 cm full-res 6-step linear screen-depth pre-march explicitly reading
 *       `groundCoverDepth ?? result.frame.depth` (catches 215k uninstanced grass blades and
 *       lifts CWBVH start past `GiSceneLease` simplified proxy grooves).
 *     - 8x4 tile classifier reading `vsm_cull_aux` 8x8 Min/Max PageHZB (+ < 15 cm thin-caster guard)
 *       to short-circuit 70-80% fully-lit / deep-umbra tiles before launching `Merged-CWBVH-8`.
 *     - Evaluates `VSM 2.0` 6-step `SMRT` (unified metric `blocker_dist_m`) for far field (> 45 m),
 *       dynamic WPO union, `[39 m, 45 m]` handoff, and Guardrail #4 fallback when CWBVH-8 is inactive.
 *   Stage 2 (`SunShadow/Cwbvh8ActiveTiles`, WG 32 = 1 warp/tile, indirect, <= 44 VGPR, 0 B spill):
 *     - Traces 1-SPP STBN jittered sun-disk ray in `[0.25 m, 45 m]` via inline `Merged-CWBVH-8`
 *       (sparse N=3 SW-OMM, backface `-N_g` bias, optional dual-interface Fresnel + Beer RGB tint).
 *     - Zero 64 B ray / 32 B hit scratch buffer round-trip.
 *   Stage 3A (`SunShadow/TemporalAccum`, WG 8x8): motion-vector reprojection (`NativeTemporalSeedView`
 *     + `previousDepth` disocclusion rejection), `N_eff` in `[1..8]`.
 *   Stage 3B (`SunShadow/DilateAndPyr0`, WG 8x8, 16x16 LDS = 2 KiB): 9x9 coplanar min-hitDist dilation,
 *     5x5 span `delta_v_5x5`, and fused 2x2 dominant-plane bilateral `pyr0` (`W/2 x H/2`).
 *   Stage 3C (`SunShadow/PyrDown`, WG 8x8): dominant-plane bilateral `pyr0 -> pyr1 -> pyr2`.
 *   Stage 4 (`SunShadow/SigmaResolve`, WG 8x8, <= 36 VGPR):
 *     - 0-tap fast passthrough for uniform (`delta_v_5x5 < 1e-3`) or contact (`r_par <= 1.35 px` @ 1080p).
 *     - Posterior Bernoulli variance-gated elliptical Gaussian over `pyr0..2` aligned with projected
 *       sun azimuth axis; outputs `rgba8unorm` `sun_shadow_mask` (`.rgb = T_rgb`, `.a = 0` normal / `1` debug).
 *
 * Strictly zero closed-source NRD code; equations derived directly from §6.4 first principles.
 */
import {
  FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL,
  NATIVE_TEMPORAL_GROUND_COVER_SENTINEL,
  NATIVE_TEMPORAL_SEED_VIEW_WGSL
} from "../../gpu/FinalPixelAbi.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { VSM_SPATIAL_EMPTY_FILTER, VSM_SPATIAL_VALID } from "../../gpu/GpuVsmProjectionAbi.js";
import { atmosphereRuntimeWgsl } from "../atmosphere/runtime.js";
import { CLOSURE_PIXEL_FLAG_INDEPENDENT } from "../../gpu/SparseTileClosurePoolAbi.js";
import {
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW,
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT
} from "../deferred_surface_read.js";
import {
  GI_CWBVH8_MASK_ALPHA_OMM,
  GI_CWBVH8_MASK_OPAQUE,
  GI_CWBVH8_MASK_TRANSPARENT_TINT,
  giCwbvh8ShadowInlineWgsl
} from "../gi/gi_cwbvh8.js";
import { giInlineShadowAlphaAppendWgsl, giInlineShadowAlphaReadWgsl } from "../gi/gi_inline_shadow_alpha.js";
import { DEFERRED_SETTINGS_AND_VIEW_WGSL } from "../opaque_deferred_lighting.js";
import { vsmCullAuxReadWgsl } from "../vsm/vsm_cull_aux.js";
import { vsmSamplingWgsl } from "../vsm/vsm_sampling.js";

export const SUN_SHADOW_V2_MAX_TRANS_BOXES = 24;
export const SUN_SHADOW_V2_MAX_MOVING_BOXES = 8;
export const SUN_SHADOW_V2_PARAMS_BYTES =
  160 + SUN_SHADOW_V2_MAX_TRANS_BOXES * 32 + SUN_SHADOW_V2_MAX_MOVING_BOXES * 32;
export const SUN_SHADOW_ACTIVE_TILE_HEADER_WORDS = 4;
// Two original compact lists followed, only for a transmissive source, by
// tile-major u64 actual-transmission and cone-support masks. No pixel record,
// global compaction or additional storage binding; both lists retain capacity.
export const SUN_SHADOW_TYPED_LANE_WORDS_PER_TILE = 4;
export function sunShadowActiveTileBytes(tiles:number,typedLanes:boolean):number {
  if(!Number.isSafeInteger(tiles)||tiles<1) throw Error("invalid Sun tile capacity");
  return (SUN_SHADOW_ACTIVE_TILE_HEADER_WORDS+tiles*(2+(typedLanes?SUN_SHADOW_TYPED_LANE_WORDS_PER_TILE:0)))*4;
}
// 1.5 cm CWBVH-8 ray start (decoupled from Stage 1A 0-25 cm contact pre-march):
// closes the [1.5 cm, 25 cm] corner light-leak gap without collapsing grass/slender-leg contact shadows.
export const SUN_SHADOW_V2_DEFAULT_CWBVH_START_M = 0.015;
export const SUN_SHADOW_V2_DEFAULT_CONTACT_MAX_DIST_M = 0.25;
export const SUN_SHADOW_V2_DEFAULT_HANDOFF_START_M = 39.0;
export const SUN_SHADOW_V2_DEFAULT_HANDOFF_END_M = 45.0;
export const SUN_SHADOW_V2_CONTACT_PASSTHROUGH_PX = 1.35;
export const SUN_SHADOW_V2_MAX_NEFF = 8.0;

export const SUN_SHADOW_V2_FLAGS = Object.freeze({
  cwbvhActive: 1 << 0,
  wpoActive: 1 << 1,
  contactEnabled: 1 << 2,
  hasTransparent: 1 << 3,
  bypassSigma: 1 << 4,
  hasRt2: 1 << 5,
  temporalValid: 1 << 6,
  vsmActive: 1 << 7,
  hasCullAux: 1 << 8,
  hasPrevDepth: 1 << 9,
  hasDynamicReproj: 1 << 10,
  hasGroundCover: 1 << 11,
  hasMovingInstances: 1 << 12,
  staticCamera: 1 << 13,
  historyPing: 1 << 14,
  revertM2fEdge: 1 << 15,
  hasMovingBounds: 1 << 16,
  hasAlphaTested: 1 << 17,
  hasUnbackedAlpha: 1 << 18,
  certAuditForceTrace: 1 << 19,
  disableTileEvidence: 1 << 20,
  transparentPending:1<<21,
  opticsChanged:1<<22,
  disableHardHistoryAudit:1<<23,
  staticUniformHold:1<<24
} as const);

/** R2.10 explicit 8x8 tile solar shadow certificate ABI (`16 B / tile`: state/reasons, blocker [min,max] m, receiver span m). */
export const SUN_SHADOW_TILE_EVIDENCE_WORDS = 4;
export const SUN_SHADOW_TILE_EVIDENCE_BYTES = SUN_SHADOW_TILE_EVIDENCE_WORDS * 4;

/** Cold per-pixel path receipts. Stored only on explicit oracle demand after
 * the existing 256 trace-audit words; no production allocation or operations. */
export const SUN_CERT_PIXEL_AUDIT_HEADER_WORDS=256;
export const SUN_CERT_PIXEL_AUDIT_STRIDE_WORDS=12;
export const SUN_CERT_PIXEL_AUDIT_FLAGS=Object.freeze({
  surface:1,eligible:2,excluded:4,short:8,queued:16,stage2:32,traced:64,
  everPending:128,resolved:256,handoff:512,proofLit:1024,proofDark:2048,vsmPending:4096,alphaPending:8192,routePending:16384,distancePromoted:32768,tileCandidateUsed:65536
});

export const SUN_SHADOW_CERT_STATE = Object.freeze({
  unknown: 0,
  allLit: 1,
  allDark: 2
} as const);

export const SUN_SHADOW_CERT_REASON = Object.freeze({
  missingPage: 1 << 0,
  crossLayer: 1 << 1,
  unknownMaterial: 1 << 2,
  dynamicCaster: 1 << 3,
  thinContact: 1 << 4,
  mixedVis: 1 << 5,
  blockersAmbiguous: 1 << 6
} as const);

export interface UnpackedSunShadowTileEvidence {
  readonly certState: 0 | 1 | 2;
  readonly visFlags: number;
  readonly unknownReasons: number;
  readonly minClipLevel: number;
  readonly maxClipLevel: number;
  readonly anyValidSurface: boolean;
  readonly anyNeedsCwbvh: boolean;
  readonly anyDynamicCone: boolean;
  readonly anyTransCone: boolean;
  readonly minBlockerM: number;
  readonly maxBlockerM: number;
  readonly receiverSpanM: number;
}

export function unpackSunShadowTileEvidenceCpu(
  buffer: ArrayBufferLike,
  tileIndex: number
): UnpackedSunShadowTileEvidence {
  const u32 = new Uint32Array(buffer);
  const f32 = new Float32Array(buffer);
  const base = tileIndex * SUN_SHADOW_TILE_EVIDENCE_WORDS;
  const word = u32[base] ?? 0;
  return {
    certState: (word & 3) as 0 | 1 | 2,
    visFlags: (word >>> 2) & 3,
    unknownReasons: (word >>> 4) & 0xff,
    minClipLevel: (word >>> 12) & 0xf,
    maxClipLevel: (word >>> 16) & 0xf,
    anyValidSurface: ((word >>> 20) & 1) !== 0,
    anyNeedsCwbvh: ((word >>> 21) & 1) !== 0,
    anyDynamicCone: ((word >>> 22) & 1) !== 0,
    anyTransCone: ((word >>> 23) & 1) !== 0,
    minBlockerM: f32[base + 1] ?? 0,
    maxBlockerM: f32[base + 2] ?? 0,
    receiverSpanM: f32[base + 3] ?? 0
  };
}

export interface SunShadowV2ParamsInput {
  /** Existing world alpha batch tiles admitted per dispatch (0 when inactive). */
  readonly alphaTilesPerBatch?: number;
  readonly sunDirectionToLight: readonly [number, number, number];
  /** Half-angle tangent `tan(theta_sun_half_rad)`. Physical 0.533 deg sun => ~0.00465. */
  readonly tanSunAngularRadius: number;
  readonly width: number;
  readonly height: number;
  /** World meters per pixel at z = 1 m (`2 * tan(fovY / 2) / height`). */
  readonly pxSizePerMeter: number;
  readonly frameIndex: number;
  readonly maxActiveTiles: number;
  readonly cwbvhActive: boolean;
  readonly wpoActive: boolean;
  readonly wpoDisableDistanceM: number;
  readonly contactEnabled: boolean;
  readonly contactThicknessM?: number;
  readonly contactSteps?: number;
  readonly hasTransparent: boolean;
  readonly transparentPending?:boolean;
  /** A freshly published optical epoch may invalidate affected RGB history. */
  readonly opticsChanged?:boolean;
  readonly bypassSigma: boolean;
  readonly hasRt2: boolean;
  readonly temporalValid: boolean;
  readonly vsmActive: boolean;
  readonly hasCullAux: boolean;
  readonly hasPrevDepth: boolean;
  /** Enables rigid-body instance motion reprojection + symmetric 3x3 neighborhood rejection. */
  readonly hasDynamicReproj?: boolean;
  /** True when uninstanced ground-cover depth is merged into contactDepth (must run Stage 1A even on VSM empty pages). */
  readonly hasGroundCover?: boolean;
  /** True when at least one rigid scene instance moved on this or the preceding frame (gates identity/motion reads). */
  readonly hasMovingInstances?: boolean;
  /** True when camera unjittered VP is bit-identical to previous frame, sun is steady, and no instances moved. */
  readonly staticCamera?: boolean;
  /** Current history ping-pong index (0 or 1) used to address `tile_flags` slots. */
  readonly historyPing?: number;
  /** M2f A/B revert switch: restores legacy 1-SPP dynamic sun shadow & biased 3x3 temporal clamp. */
  readonly revertM2fEdge?: boolean;
  /** Unjitter delta `(currJitterPx - prevJitterPx)` so static reprojection cancels Halton jitter drift. */
  readonly jitterDeltaPx?: readonly [number, number];
  /** Independent Stage 1A ground-contact pre-march reach (default 0.25 m; decoupled from cwbvhStartM). */
  readonly contactMaxDistM?: number;
  /** Dynamic upper bound on temporal N_eff (default 8.0; shrinks smoothly to 1..2 when sun rotates). */
  readonly maxNeff?: number;
  readonly cwbvhStartM?: number;
  readonly handoffStartM?: number;
  readonly handoffEndM?: number;
  /** World-space union AABB of transparent shadow casters (padded for solar angular radius); null = unbounded fallback. */
  readonly transparentAabbMin?: readonly [number, number, number] | null;
  readonly transparentAabbMax?: readonly [number, number, number] | null;
  /** Optional tight per-object transparent caster AABBs (padded, <= 12); eliminates empty-room union false positives. */
  readonly transparentBoxes?: readonly {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  }[];
  /** World-space trailing union AABB of moving casters (padded for solar angular radius); null = unbounded moving fallback. */
  readonly movingAabbMin?: readonly [number, number, number] | null;
  readonly movingAabbMax?: readonly [number, number, number] | null;
  /** Optional tight per-object moving caster AABBs (padded, <= 8); eliminates empty-air union false positives. */
  readonly movingBoxes?: readonly {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  }[];
  /** True when the scene contains any active shadow-casting AlphaTested (MASK) instance (forces unknown material on non-empty VSM pages). */
  readonly hasAlphaTested?: boolean;
  /** True when at least one AlphaTested shadow caster lacks an OMM sidecar (merges VSM native alpha cutout with CWBVH-8). */
  readonly hasUnbackedAlpha?: boolean;
  /** R2.10 Gate E audit switch: forces 100% of CWBVH-range pixels to run exact Stage-2 trace while Stage-1 still emits TileEvidence. */
  readonly certAuditForceTrace?: boolean;
  /** R2.10 ABBA isolation switch: skips writing TileEvidence to measure its isolated generation cost. */
  readonly disableTileEvidence?: boolean;
  readonly disableHardHistoryForAudit?: boolean;
  readonly staticUniformHold?: boolean;
  /** Actual device per-dimension indirect dispatch bound (diagnostic lower limit may be used). */
  readonly dispatchLimit?: number;
  /** Same-command real scene risk publication; zero keeps strict reference. */
  readonly primarySmrtLease?:number;
}

export function packSunShadowV2Params(
  input: SunShadowV2ParamsInput,
  target = new ArrayBuffer(SUN_SHADOW_V2_PARAMS_BYTES)
): ArrayBuffer {
  const f32 = new Float32Array(target);
  const u32 = new Uint32Array(target);
  const sx = input.sunDirectionToLight[0];
  const sy = input.sunDirectionToLight[1];
  const sz = input.sunDirectionToLight[2];
  const slen = Math.hypot(sx, sy, sz);
  const invLen = slen > 1e-6 ? 1 / slen : 1;
  f32[0] = slen > 1e-6 ? sx * invLen : 0;
  f32[1] = slen > 1e-6 ? sy * invLen : 1;
  f32[2] = slen > 1e-6 ? sz * invLen : 0;
  f32[3] = Math.max(0.0002, Math.min(0.25, input.tanSunAngularRadius));

  f32[4] = input.cwbvhStartM ?? SUN_SHADOW_V2_DEFAULT_CWBVH_START_M;
  f32[5] = input.handoffStartM ?? SUN_SHADOW_V2_DEFAULT_HANDOFF_START_M;
  f32[6] = input.handoffEndM ?? SUN_SHADOW_V2_DEFAULT_HANDOFF_END_M;
  f32[7] = Math.max(0, input.wpoDisableDistanceM);

  f32[8] = Math.max(1, input.width);
  f32[9] = Math.max(1, input.height);
  f32[10] = Math.max(1e-6, input.pxSizePerMeter);
  f32[11] = Math.max(0.005, Math.min(0.25, input.contactThicknessM ?? 0.035));

  let flags = 0;
  if (input.cwbvhActive) {
    flags |= SUN_SHADOW_V2_FLAGS.cwbvhActive;
  }
  if (input.wpoActive) {
    flags |= SUN_SHADOW_V2_FLAGS.wpoActive;
  }
  if (input.contactEnabled) {
    flags |= SUN_SHADOW_V2_FLAGS.contactEnabled;
  }
  if (input.hasTransparent) {
    flags |= SUN_SHADOW_V2_FLAGS.hasTransparent;
  }
  if(input.transparentPending===true)flags|=SUN_SHADOW_V2_FLAGS.transparentPending;
  if(input.opticsChanged===true)flags|=SUN_SHADOW_V2_FLAGS.opticsChanged;
  if (input.bypassSigma) {
    flags |= SUN_SHADOW_V2_FLAGS.bypassSigma;
  }
  if (input.hasRt2) {
    flags |= SUN_SHADOW_V2_FLAGS.hasRt2;
  }
  if (input.temporalValid) {
    flags |= SUN_SHADOW_V2_FLAGS.temporalValid;
  }
  if (input.vsmActive) {
    flags |= SUN_SHADOW_V2_FLAGS.vsmActive;
  }
  if (input.hasCullAux) {
    flags |= SUN_SHADOW_V2_FLAGS.hasCullAux;
  }
  if (input.hasPrevDepth) {
    flags |= SUN_SHADOW_V2_FLAGS.hasPrevDepth;
  }
  if (input.hasDynamicReproj) {
    flags |= SUN_SHADOW_V2_FLAGS.hasDynamicReproj;
  }
  if (input.hasGroundCover) {
    flags |= SUN_SHADOW_V2_FLAGS.hasGroundCover;
  }
  if (input.hasMovingInstances) {
    flags |= SUN_SHADOW_V2_FLAGS.hasMovingInstances;
  }
  if (input.staticCamera) {
    flags |= SUN_SHADOW_V2_FLAGS.staticCamera;
  }
  if (input.historyPing === 1) {
    flags |= SUN_SHADOW_V2_FLAGS.historyPing;
  }
  if (input.revertM2fEdge) {
    flags |= SUN_SHADOW_V2_FLAGS.revertM2fEdge;
  }
  const mMin = input.movingAabbMin;
  const mMax = input.movingAabbMax;
  const hasMovingBounds = Boolean(input.hasMovingInstances && mMin != null && mMax != null);
  if (hasMovingBounds) {
    flags |= SUN_SHADOW_V2_FLAGS.hasMovingBounds;
  }
  if (input.hasAlphaTested) {
    flags |= SUN_SHADOW_V2_FLAGS.hasAlphaTested;
  }
  if (input.hasUnbackedAlpha) {
    flags |= SUN_SHADOW_V2_FLAGS.hasUnbackedAlpha;
  }
  if (input.certAuditForceTrace) {
    flags |= SUN_SHADOW_V2_FLAGS.certAuditForceTrace;
  }
  if (input.disableHardHistoryForAudit) flags |= SUN_SHADOW_V2_FLAGS.disableHardHistoryAudit;
  if (input.staticUniformHold) flags |= SUN_SHADOW_V2_FLAGS.staticUniformHold;
  if (input.disableTileEvidence) {
    flags |= SUN_SHADOW_V2_FLAGS.disableTileEvidence;
  }

  u32[12] = input.frameIndex >>> 0;
  u32[13] = flags >>> 0;
  u32[14] = Math.max(1, input.maxActiveTiles) >>> 0;
  u32[15] = Math.max(1, Math.min(12, Math.round(input.contactSteps ?? 6))) >>> 0;
  f32[16] = input.jitterDeltaPx?.[0] ?? 0;
  f32[17] = input.jitterDeltaPx?.[1] ?? 0;
  f32[18] = Math.max(0.01, Math.min(1.0, input.contactMaxDistM ?? SUN_SHADOW_V2_DEFAULT_CONTACT_MAX_DIST_M));
  f32[19] = Math.max(1.0, Math.min(SUN_SHADOW_V2_MAX_NEFF, input.maxNeff ?? SUN_SHADOW_V2_MAX_NEFF));
  const tMin = input.transparentAabbMin;
  const tMax = input.transparentAabbMax;
  const tBoxes = input.hasTransparent ? input.transparentBoxes : undefined;
  const tBoxCount =
    tBoxes !== undefined && tBoxes.length > 0 && tBoxes.length <= SUN_SHADOW_V2_MAX_TRANS_BOXES
      ? tBoxes.length
      : 0;
  if (input.hasTransparent && tMin != null && tMax != null) {
    f32[20] = tMin[0];
    f32[21] = tMin[1];
    f32[22] = tMin[2];
    f32[23] = 1.0;
    f32[24] = tMax[0];
    f32[25] = tMax[1];
    f32[26] = tMax[2];
    u32[27] = tBoxCount >>> 0;
  } else {
    f32[20] = 0.0;
    f32[21] = 0.0;
    f32[22] = 0.0;
    f32[23] = 0.0;
    f32[24] = 0.0;
    f32[25] = 0.0;
    f32[26] = 0.0;
    u32[27] = 0;
  }
  const mBoxes = hasMovingBounds ? input.movingBoxes : undefined;
  const mBoxCount =
    mBoxes !== undefined && mBoxes.length > 0 && mBoxes.length <= SUN_SHADOW_V2_MAX_MOVING_BOXES
      ? mBoxes.length
      : 0;
  if (hasMovingBounds) {
    f32[28] = mMin![0];
    f32[29] = mMin![1];
    f32[30] = mMin![2];
    f32[31] = 1.0;
    f32[32] = mMax![0];
    f32[33] = mMax![1];
    f32[34] = mMax![2];
    u32[35] = mBoxCount >>> 0;
  } else {
    f32[28] = 0.0;
    f32[29] = 0.0;
    f32[30] = 0.0;
    f32[31] = 0.0;
    f32[32] = 0.0;
    f32[33] = 0.0;
    f32[34] = 0.0;
    u32[35] = 0;
  }
  for (let i = 0; i < SUN_SHADOW_V2_MAX_TRANS_BOXES; i++) {
    const base = 36 + i * 8;
    if (i < tBoxCount) {
      const b = tBoxes![i]!;
      f32[base] = b.min[0];
      f32[base + 1] = b.min[1];
      f32[base + 2] = b.min[2];
      f32[base + 3] = 0.0;
      f32[base + 4] = b.max[0];
      f32[base + 5] = b.max[1];
      f32[base + 6] = b.max[2];
      f32[base + 7] = 0.0;
    } else {
      f32[base] = 0.0;
      f32[base + 1] = 0.0;
      f32[base + 2] = 0.0;
      f32[base + 3] = 0.0;
      f32[base + 4] = 0.0;
      f32[base + 5] = 0.0;
      f32[base + 6] = 0.0;
      f32[base + 7] = 0.0;
    }
  }
  const movBoxesBase = 36 + SUN_SHADOW_V2_MAX_TRANS_BOXES * 8;
  for (let i = 0; i < SUN_SHADOW_V2_MAX_MOVING_BOXES; i++) {
    const base = movBoxesBase + i * 8;
    if (i < mBoxCount) {
      const b = mBoxes![i]!;
      f32[base] = b.min[0];
      f32[base + 1] = b.min[1];
      f32[base + 2] = b.min[2];
      f32[base + 3] = 0.0;
      f32[base + 4] = b.max[0];
      f32[base + 5] = b.max[1];
      f32[base + 6] = b.max[2];
      f32[base + 7] = 0.0;
    } else {
      f32[base] = 0.0;
      f32[base + 1] = 0.0;
      f32[base + 2] = 0.0;
      f32[base + 3] = 0.0;
      f32[base + 4] = 0.0;
      f32[base + 5] = 0.0;
      f32[base + 6] = 0.0;
      f32[base + 7] = 0.0;
    }
  }
  const dispatchLimit = input.dispatchLimit ?? 65535;
  if (!Number.isSafeInteger(dispatchLimit) || dispatchLimit < 1 || dispatchLimit > 0xffffffff ||
      input.maxActiveTiles > dispatchLimit * dispatchLimit * dispatchLimit) {
    throw new RangeError("SunShadow active tile grid exceeds complete indirect dispatch domain");
  }
  const dispatchWord = movBoxesBase + SUN_SHADOW_V2_MAX_MOVING_BOXES * 8;
  u32[dispatchWord] = dispatchLimit >>> 0;
  u32[dispatchWord + 1] = input.alphaTilesPerBatch ?? 0;
  u32[dispatchWord + 2] = input.primarySmrtLease??0;
  u32[dispatchWord + 3] = 0;
  return target;
}

/**
 * Pure CPU exact mirror of §6.4 posterior Bernoulli variance-gated elliptical SIGMA-Pyramid
 * bandwidth equation & 1080p contact passthrough rule.
 */
export function computeSigmaEllipticalBandwidthCpu(input: {
  readonly hitDistM: number;
  readonly tanSunAngularRadius: number;
  readonly pxSizeM: number;
  readonly nDotL: number;
  readonly meanVis: number;
  readonly span5x5: number;
  readonly nEff: number;
}): {
  readonly rPerpPx: number;
  readonly rParPx: number;
  readonly passthrough: boolean;
  readonly sigmaPerpPx: number;
  readonly sigmaParPx: number;
} {
  const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
  const rPerpPx = (Math.max(0, input.hitDistM) * Math.max(0, input.tanSunAngularRadius)) / Math.max(input.pxSizeM, 1e-6);
  const rParPx = rPerpPx / Math.max(input.nDotL, 0.18);
  const passthrough = input.span5x5 < 1e-3 || rParPx <= SUN_SHADOW_V2_CONTACT_PASSTHROUGH_PX;
  if (passthrough) {
    return { rPerpPx, rParPx, passthrough: true, sigmaPerpPx: 0, sigmaParPx: 0 };
  }
  const nEff = clamp(input.nEff, 1.0, SUN_SHADOW_V2_MAX_NEFF);
  const v = clamp(input.meanVis, 0.0, 1.0);
  // Jeffreys Beta(0.5, 0.5) posterior mean prevents 4*v*(1-v) from collapsing to 0 on 1-SPP binary samples
  // (nEff=1, v in {0,1} -> pHat in {0.25,0.75} -> 4*pHat*(1-pHat)=0.75) while staying identical at v=0.5.
  const pHat = (nEff * v + 0.5) / (nEff + 1.0);
  const postVar = clamp(4.0 * pHat * (1.0 - pHat) + 0.12 * Math.max(0.0, input.span5x5), 0.04, 1.0);
  const scale = (0.62 / Math.pow(nEff, 0.58)) * Math.sqrt(postVar);
  const sigmaPerpPx = clamp(rPerpPx * scale, 0.5, 48.0);
  const sigmaParPx = clamp(rParPx * scale, 0.5, 48.0);
  return { rPerpPx, rParPx, passthrough: false, sigmaPerpPx, sigmaParPx };
}

/** Pure CPU mirror of [39 m, 45 m] smoothstep handoff probability (0 = CWBVH-8, 1 = VSM 2.0 SMRT). */
export function computeSunShadowHandoffWeightCpu(
  camDistM: number,
  startM = SUN_SHADOW_V2_DEFAULT_HANDOFF_START_M,
  endM = SUN_SHADOW_V2_DEFAULT_HANDOFF_END_M
): number {
  const t = Math.max(0, Math.min(1, (camDistM - startM) / Math.max(endM - startM, 1e-4)));
  return t * t * (3 - 2 * t);
}

// The three compact lists share one buffer with separate exact counts. Mixed tiles
// may own both opaque and transmission lists, with disjoint pending lane masks.
// SIGMA reuses the opaque payload only after Stage 2.
// Indirect args are monotonic dimensions and are never themselves a request count.
export const SUN_SHADOW_COMPACT_LIST_WGSL = /* wgsl */ `
const SUN_ACTIVE_HEADER_WORDS: u32 = 4u;
// Slice 0 bits 0..23 are existing visibility/certificate/halo metadata.
// Bit24 independently receipts an opaque-list entry on mixed tiles.
const SUN_TILE_OPAQUE_WORK:u32=0x01000000u;
fn sun_typed_lane_offset(tile:u32,cap:u32,lane:u32,support:bool)->u32{
  return SUN_ACTIVE_HEADER_WORDS+cap*2u+tile*4u+select(0u,2u,support)+(lane>>5u);
}
fn sun_indirect_bump_group(args: ptr<storage, array<atomic<u32>>, read_write>,
                           argBase: u32, wgIdx: u32, maxDim: u32) {
  if (wgIdx < maxDim) {
    atomicAdd(&(*args)[argBase], 1u);
  } else if (wgIdx % maxDim == 0u) {
    let row = wgIdx / maxDim;
    atomicMax(&(*args)[argBase + 1u], min(row + 1u, maxDim));
    if (row >= maxDim && row % maxDim == 0u) {
      atomicMax(&(*args)[argBase + 2u], row / maxDim + 1u);
    }
  }
}
fn sun_compact_append_slot(list: ptr<storage, array<atomic<u32>>, read_write>,
                           args: ptr<storage, array<atomic<u32>>, read_write>,
                           countWord: u32, argBase: u32, listBase: u32, capacity: u32,
                           maxDim: u32, packedTile: u32) -> u32 {
  let slot = atomicAdd(&(*list)[countWord], 1u);
  // One append per producer workgroup and capacity=actual grid; overflow is an
  // invalid header (consumers check it), rather than silently wrapping identities.
  if (slot >= capacity) { return slot; }
  atomicStore(&(*list)[listBase + slot], packedTile);
  sun_indirect_bump_group(args, argBase, slot, maxDim);
  return slot;
}
fn sun_compact_append(list: ptr<storage, array<atomic<u32>>, read_write>,
                      args: ptr<storage, array<atomic<u32>>, read_write>,
                      countWord: u32, argBase: u32, listBase: u32, capacity: u32,
                      maxDim: u32, packedTile: u32) {
  _ = sun_compact_append_slot(list, args, countWord, argBase, listBase, capacity, maxDim, packedTile);
}
fn sun_compact_group_index(id: vec3u, extent: vec3u) -> u32 {
  return id.x + extent.x * (id.y + extent.y * id.z);
}
`;

const SUN_SHADOW_V2_COMMON_WGSL = /* wgsl */ `
struct SunShadowV2Params {
  sun_dir_tan: vec4f,           // xyz = unit dir toward sun, w = tan(sun_angular_radius)
  range_params: vec4f,          // x = cwbvh_start_m (0.015), y = handoff_start (39), z = handoff_end (45), w = wpo_disable_dist
  screen_params: vec4f,         // x = width, y = height, z = px_size_per_m, w = contact_thickness_m
  flags_frame: vec4u,           // x = frame_index, y = flags, z = max_active_tiles, w = contact_steps
  jitter_contact_params: vec4f, // xy = jitter_delta_px, z = contact_max_dist_m (0.25), w = max_neff (1..8)
  trans_aabb_min: vec4f,        // xyz = world min of transparent shadow casters (padded), w = 1 if valid else 0
  trans_aabb_max: vec4f,        // xyz = world max of transparent shadow casters (padded), w = bitcast<f32>(trans_box_count)
  moving_aabb_min: vec4f,       // xyz = world min of moving casters (3-frame trailing union, solar-cone padded), w = 1 if bounded
  moving_aabb_max: vec4f,       // xyz = world max of moving casters, w = bitcast<f32>(moving_box_count)
  trans_boxes: array<vec4f, ${SUN_SHADOW_V2_MAX_TRANS_BOXES * 2}>,   // [2*i] = min, [2*i+1] = max (solar-cone padded)
  moving_boxes: array<vec4f, ${SUN_SHADOW_V2_MAX_MOVING_BOXES * 2}>, // [2*i] = min, [2*i+1] = max (solar-cone padded)
  dispatch_limits: vec4u,      // x = actual maxComputeWorkgroupsPerDimension
}

const SUN_FLAG_CWBVH: u32 = ${SUN_SHADOW_V2_FLAGS.cwbvhActive}u;
const SUN_FLAG_WPO: u32 = ${SUN_SHADOW_V2_FLAGS.wpoActive}u;
const SUN_FLAG_CONTACT: u32 = ${SUN_SHADOW_V2_FLAGS.contactEnabled}u;
const SUN_FLAG_TRANSPARENT: u32 = ${SUN_SHADOW_V2_FLAGS.hasTransparent}u;
const SUN_FLAG_OPTICS_CHANGED:u32=${SUN_SHADOW_V2_FLAGS.opticsChanged}u;
const SUN_FLAG_TRANSPARENT_PENDING:u32=${SUN_SHADOW_V2_FLAGS.transparentPending}u;
const SUN_FLAG_BYPASS_SIGMA: u32 = ${SUN_SHADOW_V2_FLAGS.bypassSigma}u;
const SUN_FLAG_HAS_RT2: u32 = ${SUN_SHADOW_V2_FLAGS.hasRt2}u;
const SUN_FLAG_TEMPORAL_VALID: u32 = ${SUN_SHADOW_V2_FLAGS.temporalValid}u;
const SUN_FLAG_VSM_ACTIVE: u32 = ${SUN_SHADOW_V2_FLAGS.vsmActive}u;
const SUN_FLAG_HAS_CULL_AUX: u32 = ${SUN_SHADOW_V2_FLAGS.hasCullAux}u;
const SUN_FLAG_HAS_PREV_DEPTH: u32 = ${SUN_SHADOW_V2_FLAGS.hasPrevDepth}u;
const SUN_FLAG_DYNAMIC_REPROJ: u32 = ${SUN_SHADOW_V2_FLAGS.hasDynamicReproj}u;
const SUN_FLAG_HAS_GROUND_COVER: u32 = ${SUN_SHADOW_V2_FLAGS.hasGroundCover}u;
const SUN_FLAG_HAS_MOVING_INSTANCES: u32 = ${SUN_SHADOW_V2_FLAGS.hasMovingInstances}u;
const SUN_FLAG_STATIC_CAMERA: u32 = ${SUN_SHADOW_V2_FLAGS.staticCamera}u;
const SUN_FLAG_HIST_PING: u32 = ${SUN_SHADOW_V2_FLAGS.historyPing}u;
const SUN_FLAG_REVERT_M2F_EDGE: u32 = ${SUN_SHADOW_V2_FLAGS.revertM2fEdge}u;
const SUN_FLAG_MOVING_BOUNDED: u32 = ${SUN_SHADOW_V2_FLAGS.hasMovingBounds}u;
const SUN_FLAG_HAS_ALPHA_TESTED: u32 = ${SUN_SHADOW_V2_FLAGS.hasAlphaTested}u;
const SUN_FLAG_HAS_UNBACKED_ALPHA: u32 = ${SUN_SHADOW_V2_FLAGS.hasUnbackedAlpha}u;
const SUN_FLAG_CERT_AUDIT_FORCE_TRACE: u32 = ${SUN_SHADOW_V2_FLAGS.certAuditForceTrace}u;
const SUN_FLAG_DISABLE_HARD_HISTORY_AUDIT:u32=${SUN_SHADOW_V2_FLAGS.disableHardHistoryAudit}u;
const SUN_FLAG_STATIC_UNIFORM_HOLD:u32=${SUN_SHADOW_V2_FLAGS.staticUniformHold}u;
const SUN_FLAG_DISABLE_TILE_EVIDENCE: u32 = ${SUN_SHADOW_V2_FLAGS.disableTileEvidence}u;
const SUN_NO_HIT_DIST: f32 = 65000.0;

const SUN_CERT_UNKNOWN: u32 = ${SUN_SHADOW_CERT_STATE.unknown}u;
const SUN_CERT_ALL_LIT: u32 = ${SUN_SHADOW_CERT_STATE.allLit}u;
const SUN_CERT_ALL_DARK: u32 = ${SUN_SHADOW_CERT_STATE.allDark}u;

const SUN_CERT_REASON_MISSING_PAGE: u32 = ${SUN_SHADOW_CERT_REASON.missingPage}u;
const SUN_CERT_REASON_CROSS_LAYER: u32 = ${SUN_SHADOW_CERT_REASON.crossLayer}u;
const SUN_CERT_REASON_UNKNOWN_MATERIAL: u32 = ${SUN_SHADOW_CERT_REASON.unknownMaterial}u;
const SUN_CERT_REASON_DYNAMIC_CASTER: u32 = ${SUN_SHADOW_CERT_REASON.dynamicCaster}u;
const SUN_CERT_REASON_THIN_CONTACT: u32 = ${SUN_SHADOW_CERT_REASON.thinContact}u;
const SUN_CERT_REASON_MIXED_VIS: u32 = ${SUN_SHADOW_CERT_REASON.mixedVis}u;
const SUN_CERT_REASON_BLOCKERS_AMBIGUOUS: u32 = ${SUN_SHADOW_CERT_REASON.blockersAmbiguous}u;

struct SunShadowTileEvidence {
  state_and_reasons: u32,
  min_blocker_m: f32,
  max_blocker_m: f32,
  receiver_span_m: f32,
}

fn sun_ordered_f32_encode(v: f32) -> u32 {
  let b = bitcast<u32>(v);
  return b ^ select(0x80000000u, 0xffffffffu, (b & 0x80000000u) != 0u);
}

fn sun_ordered_f32_decode(u: u32) -> f32 {
  return bitcast<f32>(u ^ select(0xffffffffu, 0x80000000u, (u & 0x80000000u) != 0u));
}

fn sun_saturate(v: f32) -> f32 {
  return clamp(v, 0.0, 1.0);
}

// Low-discrepancy spatio-temporal blue-noise hash (Interleaved Gradient Noise + R2 golden sequence).
fn sun_stbn_2d(pixel: vec2u, frame: u32) -> vec2f {
  let f = f32(frame & 63u);
  let p = vec2f(pixel) + vec2f(f * 5.588238, f * 11.176476);
  let u0 = fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
  let u1 = fract(52.9829189 * fract(dot(p + vec2f(17.0, 31.0), vec2f(0.00583715, 0.06711056))));
  return vec2f(u0, u1);
}

fn sun_concentric_disk(u: vec2f) -> vec2f {
  let s = u * 2.0 - vec2f(1.0);
  if (s.x == 0.0 && s.y == 0.0) {
    return vec2f(0.0);
  }
  var r: f32;
  var theta: f32;
  if (abs(s.x) > abs(s.y)) {
    r = s.x;
    theta = 0.785398163 * (s.y / s.x);
  } else {
    r = s.y;
    theta = 1.570796327 - 0.785398163 * (s.x / s.y);
  }
  return vec2f(cos(theta), sin(theta)) * r;
}

fn sun_build_basis(n: vec3f) -> mat2x3<f32> {
  let sign_z = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sign_z + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + sign_z * n.x * n.x * a, sign_z * b, -sign_z * n.x);
  let bt = vec3f(b, sign_z + n.y * n.y * a, -n.y);
  return mat2x3<f32>(t, bt);
}

struct SunQueryRay {
  originNear: vec4f,
  directionFar: vec4f,
}

fn sun_pack_raw(vis: f32, dist_m: f32, needs_cwbvh: bool) -> u32 {
  let v16 = pack2x16float(vec2f(sun_saturate(vis), 0.0)) & 0xffffu;
  let d15 = pack2x16float(vec2f(clamp(dist_m, 0.0, SUN_NO_HIT_DIST), 0.0)) & 0x7fffu;
  return v16 | (d15 << 16u) | select(0u, 0x80000000u, needs_cwbvh);
}

// Visibility is nonnegative f16. Its otherwise unused sign bit is the VSM
// qualification receipt when pending; for completed proved-black samples it
// marks approximate blocker distance. Bit 31 still denotes an unfinished sample.
const SUN_RAW_VSM_UNQUALIFIED:u32=0x8000u;
fn sun_unpack_raw_vis(word: u32) -> f32 {
  return unpack2x16float(word & 0x7fffu).x;
}
fn sun_raw_vsm_unqualified(word:u32)->bool{return (word&0x80008000u)==0x80008000u;}

fn sun_unpack_raw_dist(word: u32) -> f32 {
  return unpack2x16float((word >> 16u) & 0x7fffu).x;
}

// Packs (mean_vis[12b], log_hit_dist[14b], n_eff_x4[6b]) into 1 u32 (4 B/px).
const SUN_HIST_LOG_DENOM: f32 = 12.0003521; // log2(1.0 + 256.0 * 16.0)

fn sun_encode_d14(hit_dist_m: f32) -> u32 {
  if (hit_dist_m < 255.9) {
    let norm = clamp(log2(1.0 + max(hit_dist_m, 0.0) * 16.0) / SUN_HIST_LOG_DENOM, 0.0, 1.0);
    return min(u32(round(norm * 16382.0)), 16382u);
  }
  return 16383u;
}

fn sun_pack_history(mean_vis: f32, hit_dist_m: f32, n_eff: f32) -> u32 {
  let v12 = u32(round(sun_saturate(mean_vis) * 4095.0)) & 0xfffu;
  let d14 = sun_encode_d14(hit_dist_m);
  let n6 = min(u32(round(clamp(n_eff, 0.0, 15.75) * 4.0)), 63u);
  return v12 | (d14 << 12u) | (n6 << 26u);
}

fn sun_decode_d14(d14: u32) -> f32 {
  if (d14 >= 16383u) {
    return SUN_NO_HIT_DIST;
  }
  let norm = f32(d14) * (1.0 / 16382.0);
  return max((exp2(norm * SUN_HIST_LOG_DENOM) - 1.0) * 0.0625, 0.0);
}

fn sun_unpack_history(word: u32) -> vec3f {
  let mean_vis = f32(word & 0xfffu) * (1.0 / 4095.0);
  let d14 = (word >> 12u) & 0x3fffu;
  let hit_dist = sun_decode_d14(d14);
  let n_eff = f32((word >> 26u) & 0x3fu) * 0.25;
  return vec3f(mean_vis, hit_dist, n_eff);
}

fn sun_view_z_from_rz(reverse_z: f32, inv_vp: mat4x4f) -> f32 {
  return 1.0 / max(inv_vp[2].w * reverse_z + inv_vp[3].w, 1.0e-7);
}

fn sun_ray_hits_aabb_inv(origin: vec3f, inv_d: vec3f, bmin: vec3f, bmax: vec3f, t_max: f32) -> bool {
  let t0 = (bmin - origin) * inv_d;
  let t1 = (bmax - origin) * inv_d;
  let tmin = min(t0, t1);
  let tmax = max(t0, t1);
  let enter_t = max(max(tmin.x, tmin.y), max(tmin.z, 0.0));
  let exit_t = min(min(tmax.x, tmax.y), min(tmax.z, t_max));
  return enter_t <= exit_t;
}
`;

const SUN_SHADOW_PARAMS_QUERY_WGSL = /* wgsl */ `
fn sun_geometry_query_ray(
  position: vec3f,
  sun_face: vec3f,
  mapped_face: vec3f,
  cam_dist: f32,
  stbn: vec2f,
  flags: u32,
  hasRt2: bool
) -> SunQueryRay {
  let sun_dir = sun_params.sun_dir_tan.xyz;
  let disk = sun_concentric_disk(stbn) * sun_params.sun_dir_tan.w;
  let basis = sun_build_basis(sun_dir);
  let ray_dir = normalize(sun_dir + basis[0] * disk.x + basis[1] * disk.y);
  let revert = (flags & SUN_FLAG_REVERT_M2F_EDGE) != 0u;
  let grazing = 1.0 - max(dot(sun_face, sun_dir), 0.0);
  let curve = select(clamp((1.0 - max(dot(sun_face, mapped_face), 0.0)) * 20.0, 0.0, 1.0), 1.0, revert || !hasRt2);
  let lift = max(0.0015, cam_dist * 0.00025) + max(0.0095, cam_dist * 0.00095) * grazing * grazing * curve;
  return SunQueryRay(
    vec4f(position + sun_face * lift, sun_params.range_params.x),
    vec4f(ray_dir, select(max(sun_params.range_params.z, 45.0), 3.402823466e38, sun_params.dispatch_limits.z != 0u))
  );
}

fn sun_ray_hits_trans_aabb(
  origin: vec3f,
  dir: vec3f,
  t_max: f32,
  flags: u32
) -> bool {
  if ((flags & SUN_FLAG_TRANSPARENT) == 0u) {
    return false;
  }
  if (sun_params.trans_aabb_min.w < 0.5) {
    return true;
  }
  let inv_d = vec3f(
    select(1.0 / dir.x, 1.0e12, abs(dir.x) < 1.0e-8),
    select(1.0 / dir.y, 1.0e12, abs(dir.y) < 1.0e-8),
    select(1.0 / dir.z, 1.0e12, abs(dir.z) < 1.0e-8)
  );
  if (!sun_ray_hits_aabb_inv(origin, inv_d, sun_params.trans_aabb_min.xyz, sun_params.trans_aabb_max.xyz, t_max)) {
    return false;
  }
  let box_cnt = min(bitcast<u32>(sun_params.trans_aabb_max.w), ${SUN_SHADOW_V2_MAX_TRANS_BOXES}u);
  if (box_cnt == 0u) {
    return true;
  }
  for (var i = 0u; i < box_cnt; i++) {
    if (sun_ray_hits_aabb_inv(origin, inv_d, sun_params.trans_boxes[i * 2u].xyz, sun_params.trans_boxes[i * 2u + 1u].xyz, t_max)) {
      return true;
    }
  }
  return false;
}

fn sun_ray_hits_moving_aabb(
  origin: vec3f,
  dir: vec3f,
  t_max: f32,
  flags: u32
) -> bool {
  if ((flags & SUN_FLAG_HAS_MOVING_INSTANCES) == 0u) {
    return false;
  }
  if ((flags & SUN_FLAG_MOVING_BOUNDED) == 0u || sun_params.moving_aabb_min.w < 0.5) {
    return true;
  }
  let inv_d = vec3f(
    select(1.0 / dir.x, 1.0e12, abs(dir.x) < 1.0e-8),
    select(1.0 / dir.y, 1.0e12, abs(dir.y) < 1.0e-8),
    select(1.0 / dir.z, 1.0e12, abs(dir.z) < 1.0e-8)
  );
  if (!sun_ray_hits_aabb_inv(origin, inv_d, sun_params.moving_aabb_min.xyz, sun_params.moving_aabb_max.xyz, t_max)) {
    return false;
  }
  let box_cnt = min(bitcast<u32>(sun_params.moving_aabb_max.w), ${SUN_SHADOW_V2_MAX_MOVING_BOXES}u);
  if (box_cnt == 0u) {
    return true;
  }
  for (var i = 0u; i < box_cnt; i++) {
    if (sun_ray_hits_aabb_inv(origin, inv_d, sun_params.moving_boxes[i * 2u].xyz, sun_params.moving_boxes[i * 2u + 1u].xyz, t_max)) {
      return true;
    }
  }
  return false;
}
`;

const SUN_SHADOW_NORMAL_2TAP_WGSL = /* wgsl */ `
// Lean 2-tap depth-normal fallback (compiled ONLY when hasRt2 == false for pure forward paths).
fn sun_reconstruct_normal_2tap(
  pixel: vec2u,
  dims: vec2u,
  pos: vec3f,
  cam_pos: vec3f,
  depth_tex: texture_depth_2d,
  inv_vp: mat4x4f
) -> vec3f {
  let px_x = vec2u(select(pixel.x - 1u, pixel.x + 1u, pixel.x + 1u < dims.x), pixel.y);
  let px_y = vec2u(pixel.x, select(pixel.y - 1u, pixel.y + 1u, pixel.y + 1u < dims.y));
  let sgn_x = select(-1.0, 1.0, pixel.x + 1u < dims.x);
  let sgn_y = select(-1.0, 1.0, pixel.y + 1u < dims.y);
  let rz_x = textureLoad(depth_tex, vec2i(px_x), 0);
  let rz_y = textureLoad(depth_tex, vec2i(px_y), 0);
  let fallback = native_safe_normal(cam_pos - pos, vec3f(0.0, 1.0, 0.0));
  if (!(rz_x > 0.0 && rz_y > 0.0)) {
    return fallback;
  }
  let dx = (deferred_reconstruct_position(px_x, dims, rz_x, inv_vp) - pos) * sgn_x;
  let dy = (deferred_reconstruct_position(px_y, dims, rz_y, inv_vp) - pos) * sgn_y;
  let n = cross(dy, dx);
  let len2 = dot(n, n);
  if (len2 <= 1.0e-14) {
    return fallback;
  }
  let unit_n = n * inverseSqrt(len2);
  return select(unit_n, -unit_n, dot(unit_n, fallback) < 0.0);
}
`;

const SUN_INDEPENDENT_SOURCE_SUPPORT_WGSL = /* wgsl */ `
@group(0) @binding(12) var sun_source_lobes: texture_2d<u32>;
fn sun_source_support_normal(pixel:vec2u,base:vec3f,sun:vec3f)->vec3f {
  let q=textureLoad(sun_source_lobes,vec2i(pixel),0).xy;
  if (((q.y>>24u)&${CLOSURE_PIXEL_FLAG_INDEPENDENT}u)==0u) {return base;}
  let glossy=deferred_oct_decode(unpack2x16snorm(q.x));
  return select(base,glossy,dot(glossy,sun)>dot(base,sun));
}
`;

export type SunShadowClassifyMode = "smrt" | "point" | "debug";

/**
 * Stage 1 (`SunShadow/ClassifyAndPreMarch`, WG 8x4, <= 56 VGPR):
 *   - Compile-time specialized on `mode` ("smrt" | "point" | "debug") and `hasRt2`:
 *     production `mode = "smrt"` compiles ONLY lean 6-step `vsm_sample_smrt_directional` (zero
 *     Castano/Jimenez/PCSS/debug bloat) + Reverse-Z 1-FMA linear-depth 0-25 cm contact pre-march.
 */
export function sunShadowClassifyAndPreMarchWgsl(
  vsmFilter: "point" | "stable-pcf" | "soft-pcss",
  vsmActive: boolean,
  mode: SunShadowClassifyMode = "smrt",
  hasRt2 = true,
  needFarSmrt = true,
  certPixelAudit=false,
  independentSource=false,
  typedLanes=false,
  primarySmrt=false,
  primaryReceiverDepth=false
): string {
  const isSmrt = mode === "smrt";
  const isPoint = mode === "point";
  const isDebug = mode === "debug";
  const smrtOnly = isSmrt;
  const effectiveFilter = isPoint ? "point" : vsmFilter;

  const vsmDirectoryWgsl = vsmActive
    ? /* wgsl */ `
${FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL}
fn final_pixel_vsm_descriptor_count() -> u32 {
  return lighting_ranges.local_vsm.w;
}
fn final_pixel_vsm_descriptor(index: u32) -> VsmSamplingDescriptor {
  let at = lighting_ranges.local_vsm.z + index * 4u;
  if (index >= lighting_ranges.local_vsm.w || at + 3u >= arrayLength(&lighting_directory)) {
    return VsmSamplingDescriptor(0u, 0u, VSM_QUERY_MISSING, 0u);
  }
  return VsmSamplingDescriptor(lighting_directory[at], lighting_directory[at + 1u],
    lighting_directory[at + 2u], lighting_directory[at + 3u]);
}
${vsmSamplingWgsl(true, effectiveFilter, smrtOnly)}
${isSmrt ? vsmCullAuxReadWgsl("vsm_cull_aux") : ""}
`
    : "";

  const group1Wgsl = vsmActive
    ? /* wgsl */ `
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(8) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;${
        smrtOnly ? "" : "\n@group(1) @binding(16) var vsm_atlas_sampler: sampler;"
      }
`
    : /* wgsl */ `
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
`;

  const hzbClassifyWgsl =
    vsmActive && isSmrt && !primarySmrt
      ? /* wgsl */ `
  // R2.11: Certificate-driven selective sun shadow trace.
  // R2.10's verified 0-FP VSM PageHZB certificate (conservative floor/ceil 8x8 HZB + word-64 slot_minmax
  // over full 45 m solar cone + deferred exact depth32float 3x3 self-plane check + conservative umbra cone)
  // is the single source of truth for short-circuiting deterministic ALL_LIT / ALL_DARK pixels, INCLUDING
  // inside moving-caster AABBs whenever R2.08 committed the current-frame composite page (VSM_QUERY_FINE).
  // Uncertain zones (missing/dirty pages, cross-layer, alpha-tested/glass/WPO, thin contact, penumbra edges)
  // always preserve exact CWBVH-8 occlusion and transmittance.
  let cert_enabled = (flags & SUN_FLAG_DISABLE_TILE_EVIDENCE) == 0u;
  let cert_audit_force = (flags & SUN_FLAG_CERT_AUDIT_FORCE_TRACE) != 0u;
  let unbacked_alpha = (flags & SUN_FLAG_HAS_UNBACKED_ALPHA) != 0u;
  let has_alpha_tested = (flags & (SUN_FLAG_HAS_ALPHA_TESTED | SUN_FLAG_HAS_UNBACKED_ALPHA)) != 0u;
  let dyn_cone_px = moving_hit || moving_unbounded || sun_params.jitter_contact_params.w <= 1.5;
  let allow_spatial_empty = !dyn_cone_px && sun_params.sun_dir_tan.w <= 0.025;
  let allow_short_circuit =
    !cert_audit_force &&
    !unbacked_alpha &&
    cam_dist > 0.35;

  if (receives_shadow && !backface_culled && contact_vis > 0.0 && vsm_constants.depth_range.w != 0.0 && (allow_short_circuit || cert_enabled)) {
    let light_p = (vsm_constants.light_view * vec4f(position, 1.0)).xyz;
    let pages = vsm_constants.dimensions.x;
    let levels = vsm_constants.control.x;
    let base_clip = vsm_select_clip(
      cam_dist,
      vsm_constants.clip_origin_extent[0].z,
      vsm_constants.selector.w,
      levels,
      pages
    );
    var clip_level = base_clip;
    var clip = vec4f(0.0);
    var page_w = 1.0;
    var wp = vec2i(0);
    var desc = VsmSamplingDescriptor(0u, 0u, VSM_QUERY_MISSING, 0u);
    var page_empty = false;
    var has_hzb_page = false;
    let max_try_level = min(base_clip + 2u, levels);
    for (var try_lvl = base_clip; try_lvl < max_try_level; try_lvl++) {
      let c_try = vsm_constants.clip_origin_extent[try_lvl];
      let pw_try = c_try.z / f32(pages);
      let wp_try = vec2i(floor(light_p.xy / pw_try));
      if (vsm_world_in_window(wp_try, c_try, 0u, pages)) {
        let d_try = final_pixel_vsm_descriptor(vsm_sampling_index(try_lvl, 0u, wp_try, pages));
        let pe_try =
          allow_spatial_empty &&
          (d_try.reserved & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u) ==
          ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u;
        if (pe_try || d_try.status == VSM_QUERY_FINE) {
          clip_level = try_lvl;
          clip = c_try;
          page_w = pw_try;
          wp = wp_try;
          desc = d_try;
          page_empty = pe_try;
          has_hzb_page = true;
          break;
        }
      }
    }
    th_min_rz = light_p.z;
    th_max_rz = light_p.z;
    if (!has_hzb_page) {
      px_cert_reasons |= SUN_CERT_REASON_MISSING_PAGE;
      if (dyn_cone_px) {
        px_cert_reasons |= SUN_CERT_REASON_DYNAMIC_CASTER;
      }
    } else {
      th_cert_packed |= (1u << (16u + min(clip_level, 15u)));
      if (clip_level != base_clip) {
        // Fell back from base_clip to a coarser clip level -> mark cross-layer for conservative auditing.
        px_cert_reasons |= SUN_CERT_REASON_CROSS_LAYER;
      }
      let trans_hit = trans_hit_px;
      if (page_empty) {
        px_blk_min = SUN_NO_HIT_DIST;
        px_blk_max = SUN_NO_HIT_DIST;
        if (!trans_hit && px_cert_reasons == 0u) {
          px_cert_state = SUN_CERT_ALL_LIT;
          if (allow_short_circuit) {
            needs_cwbvh = false;
            hzb_short_circuit = true;
            vis = contact_vis;
            blocker_dist = contact_dist;
          }
        }
      } else if (
        desc.status != VSM_QUERY_FINE ||
        (flags & SUN_FLAG_HAS_CULL_AUX) == 0u ||
        !vsm_cull_aux_hzb_valid()
      ) {
        px_cert_reasons |= SUN_CERT_REASON_MISSING_PAGE;
        if (dyn_cone_px) {
          px_cert_reasons |= SUN_CERT_REASON_DYNAMIC_CASTER;
        }
      } else {
        if (has_alpha_tested) {
          // Non-empty page in a scene with AlphaTested/thin-leaf casters: sub-texel leaf cutouts cannot
          // be certified purely from 8x8 HZB depth min/max -> always emit UNKNOWN_MATERIAL!
          px_cert_reasons |= SUN_CERT_REASON_UNKNOWN_MATERIAL;
        }
        let frac_uv = clamp(fract(light_p.xy / page_w), vec2f(0.0), vec2f(0.999999));
        let blk_f = frac_uv * 8.0;
        let bx = u32(blk_f.x);
        let by = u32(blk_f.y);
        let local_f = fract(blk_f);
        let atlas_axis = max(1u, vsm_constants.dimensions.w);
        let slot = desc.slot_y * atlas_axis + desc.slot_x;
        let mm = vsm_cull_aux_page_hzb_minmax(slot, bx, by);
        let recv_rz = (vsm_constants.depth_range.y - light_p.z) * vsm_constants.depth_range.z;
        let depth_scale = max(vsm_constants.depth_range.z, 1.0e-6);

        // Observed center-block blocker distance interval [min_m, max_m] toward sun.
        px_blk_min = clamp((mm.x - recv_rz) / depth_scale, 0.0, SUN_NO_HIT_DIST);
        px_blk_max = clamp((mm.y - recv_rz) / depth_scale, px_blk_min, SUN_NO_HIT_DIST);

        // Single verified R2.10/R2.11 certificate path:
        // Note: VSM depth atlas contains strictly OPAQUE casters (transparent glass is excluded from VSM),
        // and non-empty pages in scenes with AlphaTested foliage emit SUN_CERT_REASON_UNKNOWN_MATERIAL above
        // because sub-texel leaf cutouts cannot be certified from 8x8 PageHZB depth min/max.
        let can_cert_dark_px = px_cert_reasons == 0u && !is_translucent && !wpo_near;
        let can_cert_lit_px = px_cert_reasons == 0u && !trans_hit && !is_translucent && !wpo_near;
        if (can_cert_lit_px || can_cert_dark_px) {
          // R2.10 depth32float precision floors + explicit 1 ULP conservative 16-bit PageHZB quantization.
          let hzb_quant = 1.0 / 65535.0;
          let margin_rz = max(0.04 * depth_scale, 4.0e-6);
          let thin_guard_rz = 0.15 * depth_scale;
          let eps_rz = max(0.015 * depth_scale, 2.0e-6);

          let blk_w = max(page_w * 0.125, 1.0e-5);
          let vsm_size = vsm_constants.dimensions.y;
          let vsm_size_f = max(f32(vsm_size), 1.0);
          let texel_w = page_w / vsm_size_f;
          let tan_sun = max(sun_params.sun_dir_tan.w, 1.0e-4);
          let p_blk = vec2f(f32(bx), f32(by)) + local_f;

          let cert_center_clear = can_cert_lit_px && !trans_hit && (mm.y + margin_rz < recv_rz);
          var cert_need_tex3x3 = false;
          var cert_missing_nbr = false;
          var use_self_plane = false;
          var grad_blk = vec2f(0.0);
          let max_self_cert_rz = max((texel_w / tan_sun) * 0.80 * depth_scale - hzb_quant, 0.0);
          let vsm_border = vsm_constants.dimensions.z;
          let vsm_stride = vsm_size + 2u * vsm_border;
          let base_tx = vec2i(vec2u(desc.slot_x * vsm_stride + vsm_border, desc.slot_y * vsm_stride + vsm_border));
          let texel_f = frac_uv * vsm_size_f;
          let local_tx = clamp(vec2i(floor(texel_f)), vec2i(0), vec2i(i32(vsm_size) - 1));
          if (
            can_cert_lit_px &&
            !cert_center_clear &&
            !trans_hit &&
            cam_dist < 18.0 &&
            (flags & SUN_FLAG_CONTACT) != 0u &&
            sun_params.jitter_contact_params.z >= 0.15 &&
            sun_ndl_g > 0.25
          ) {
            grad_blk = vsm_receiver_plane_gradient(sun_face, blk_w * depth_scale);
            let du_c = select(0.0, 1.0, grad_blk.x > 0.0) - local_f.x;
            let dv_c = select(0.0, 1.0, grad_blk.y > 0.0) - local_f.y;
            let self_span_c = max(grad_blk.x * du_c + grad_blk.y * dv_c, 0.0);
            if (self_span_c <= max_self_cert_rz && mm.y <= recv_rz + self_span_c + eps_rz + hzb_quant) {
              let texel_tol = (abs(grad_blk.x) + abs(grad_blk.y)) * (8.0 / vsm_size_f) * 0.75 + eps_rz;
              if (mm.y <= recv_rz + texel_tol || textureLoad(vsm_atlas_depth, base_tx + local_tx, 0) <= recv_rz + texel_tol) {
                use_self_plane = true;
                cert_need_tex3x3 = true;
              }
            }
          }
          let cert_lit_m_raw = (max(sun_params.range_params.z, 45.0) * tan_sun) / blk_w + 0.125;
          let cert_center_eligible = can_cert_lit_px && (cert_center_clear || cert_need_tex3x3);
          var cert_cone_lit = false;
          if (cert_center_eligible && cert_lit_m_raw <= 7.5) {
            // Cover up to 2.75 HZB blocks directly in Tier 1 so clip-0 45 m solar cones (~1.8 blocks)
            // never fall back to overly coarse whole-page slot_minmax when a louver/ring sits 0.4 m away!
            let scan_m = min(cert_lit_m_raw, 2.75);
            let x0 = i32(floor(p_blk.x - scan_m));
            let x1 = i32(floor(p_blk.x + scan_m));
            let y0 = i32(floor(p_blk.y - scan_m));
            let y1 = i32(floor(p_blk.y + scan_m));
            var strict_lit = x0 >= -7 && x1 <= 15 && y0 >= -7 && y1 <= 15;
            if (!strict_lit) {
              cert_missing_nbr = true;
            }
            for (var ny = y0; ny <= y1 && strict_lit; ny++) {
              for (var nx = x0; nx <= x1 && strict_lit; nx++) {
                if (nx == i32(bx) && ny == i32(by)) {
                  continue;
                }
                let b_lo = vec2f(f32(nx), f32(ny));
                let d_blk_v = max(b_lo - p_blk, max(p_blk - (b_lo + vec2f(1.0)), vec2f(0.0)));
                let d_min_safe = max(0.0, length(d_blk_v) * blk_w - 1.5 * texel_w);
                var strict_self_ok_rz = recv_rz + (d_min_safe / tan_sun) * depth_scale - margin_rz;
                if (use_self_plane && abs(nx - i32(bx)) <= 1 && abs(ny - i32(by)) <= 1) {
                  let du_n = f32(nx) + select(0.0, 1.0, grad_blk.x > 0.0) - p_blk.x;
                  let dv_n = f32(ny) + select(0.0, 1.0, grad_blk.y > 0.0) - p_blk.y;
                  let span_n = max(grad_blk.x * du_n + grad_blk.y * dv_n, 0.0);
                  if (span_n <= max_self_cert_rz) {
                    strict_self_ok_rz = max(strict_self_ok_rz, recv_rz + span_n + eps_rz + hzb_quant);
                  }
                }
                if (nx >= 0 && nx <= 7 && ny >= 0 && ny <= 7) {
                  let nmm = vsm_cull_aux_page_hzb_minmax(slot, u32(nx), u32(ny));
                  if (!(nmm.y <= strict_self_ok_rz)) {
                    strict_lit = false;
                  }
                } else {
                  let dpx = select(select(0, 1, nx > 7), -1, nx < 0);
                  let dpy = select(select(0, 1, ny > 7), -1, ny < 0);
                  let nwp = wp + vec2i(dpx, dpy);
                  if (!vsm_world_in_window(nwp, clip, 0u, pages)) {
                    strict_lit = false;
                    cert_missing_nbr = true;
                  } else {
                    let ndesc = final_pixel_vsm_descriptor(vsm_sampling_index(clip_level, 0u, nwp, pages));
                    let np_empty =
                      allow_spatial_empty &&
                      (ndesc.reserved & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u) ==
                      ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u;
                    if (!np_empty) {
                      if (ndesc.status != VSM_QUERY_FINE) {
                        strict_lit = false;
                        cert_missing_nbr = true;
                      } else {
                        let nslot = ndesc.slot_y * atlas_axis + ndesc.slot_x;
                        let nmm = vsm_cull_aux_page_hzb_minmax(nslot, u32((nx + 8) & 7), u32((ny + 8) & 7));
                        if (!(nmm.y <= strict_self_ok_rz)) {
                          strict_lit = false;
                        }
                      }
                    }
                  }
                }
              }
            }
            // Tier 2 outer solar cone verification via O(1) whole-page slot_minmax over remaining blocks up to cert_lit_m_raw.
            if (strict_lit && cert_lit_m_raw > scan_m) {
              let d_inf_out = max(
                0.0,
                min(
                  min(p_blk.x - f32(x0), f32(x1 + 1) - p_blk.x),
                  min(p_blk.y - f32(y0), f32(y1 + 1) - p_blk.y)
                )
              );
              let ox0 = i32(floor(p_blk.x - cert_lit_m_raw));
              let ox1 = i32(floor(p_blk.x + cert_lit_m_raw));
              let oy0 = i32(floor(p_blk.y - cert_lit_m_raw));
              let oy1 = i32(floor(p_blk.y + cert_lit_m_raw));
              let px_min = select(select(0, 1, ox0 > 7), -1, ox0 < 0);
              let px_max = select(select(0, 1, ox1 > 7), -1, ox1 < 0);
              let py_min = select(select(0, 1, oy0 > 7), -1, oy0 < 0);
              let py_max = select(select(0, 1, oy1 > 7), -1, oy1 < 0);
              for (var dpy = py_min; dpy <= py_max && strict_lit; dpy++) {
                for (var dpx = px_min; dpx <= px_max && strict_lit; dpx++) {
                  let p_lo = vec2f(f32(dpx * 8), f32(dpy * 8));
                  let dp_v = max(p_lo - p_blk, max(p_blk - (p_lo + vec2f(8.0)), vec2f(0.0)));
                  let d_blk_eff = max(length(dp_v), d_inf_out);
                  let d_page_safe = max(0.0, d_blk_eff * blk_w - 1.5 * texel_w);
                  let page_ok_rz = recv_rz + (d_page_safe / tan_sun) * depth_scale - margin_rz;
                  if (dpx == 0 && dpy == 0) {
                    let pmm = vsm_cull_aux_page_slot_minmax(slot);
                    if (!(pmm.y <= page_ok_rz)) {
                      strict_lit = false;
                    }
                  } else {
                    let nwp = wp + vec2i(dpx, dpy);
                    if (!vsm_world_in_window(nwp, clip, 0u, pages)) {
                      strict_lit = false;
                      cert_missing_nbr = true;
                    } else {
                      let ndesc = final_pixel_vsm_descriptor(vsm_sampling_index(clip_level, 0u, nwp, pages));
                      let np_empty =
                        allow_spatial_empty &&
                        (ndesc.reserved & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u) ==
                        ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u;
                      if (!np_empty) {
                        if (ndesc.status != VSM_QUERY_FINE) {
                          strict_lit = false;
                          cert_missing_nbr = true;
                        } else {
                          let nslot = ndesc.slot_y * atlas_axis + ndesc.slot_x;
                          let pmm = vsm_cull_aux_page_slot_minmax(nslot);
                          if (!(pmm.y <= page_ok_rz)) {
                            strict_lit = false;
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
            // Deferred exact depth32float 3x3 texel check: ONLY executes on the small subset of sloped self-plane
            // pixels that ALREADY survived both Tier-1 & Tier-2 HZB cone checks!
            if (strict_lit && cert_need_tex3x3) {
              let half_tx_slope = (abs(grad_blk.x) + abs(grad_blk.y)) * (0.5 / 8.0);
              let isize = i32(vsm_size);
              for (var oy = -1; oy <= 1 && strict_lit; oy++) {
                for (var ox = -1; ox <= 1 && strict_lit; ox++) {
                  let txy = local_tx + vec2i(ox, oy);
                  let d_blk_t = (vec2f(f32(txy.x) + 0.5, f32(txy.y) + 0.5) - texel_f) * 0.125;
                  let plane_ok = recv_rz + max(dot(grad_blk, d_blk_t), 0.0) + half_tx_slope + eps_rz;
                  if (txy.x >= 0 && txy.x < isize && txy.y >= 0 && txy.y < isize) {
                    if (textureLoad(vsm_atlas_depth, base_tx + txy, 0) > plane_ok) {
                      strict_lit = false;
                    }
                  } else {
                    let tdpx = select(select(0, 1, txy.x >= isize), -1, txy.x < 0);
                    let tdpy = select(select(0, 1, txy.y >= isize), -1, txy.y < 0);
                    let tnwp = wp + vec2i(tdpx, tdpy);
                    if (!vsm_world_in_window(tnwp, clip, 0u, pages)) {
                      strict_lit = false;
                      cert_missing_nbr = true;
                    } else {
                      let tndesc = final_pixel_vsm_descriptor(vsm_sampling_index(clip_level, 0u, tnwp, pages));
                      let tnp_empty =
                        allow_spatial_empty &&
                        (tndesc.reserved & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u) ==
                        ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_FILTER}u;
                      if (!tnp_empty) {
                        if (tndesc.status != VSM_QUERY_FINE) {
                          strict_lit = false;
                          cert_missing_nbr = true;
                        } else {
                          let nbase = vec2i(vec2u(tndesc.slot_x * vsm_stride + vsm_border, tndesc.slot_y * vsm_stride + vsm_border));
                          let ntxy = vec2i((txy.x + isize) % isize, (txy.y + isize) % isize);
                          if (textureLoad(vsm_atlas_depth, nbase + ntxy, 0) > plane_ok) {
                            strict_lit = false;
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
            if (strict_lit) {
              cert_cone_lit = true;
              px_blk_min = SUN_NO_HIT_DIST;
              px_blk_max = SUN_NO_HIT_DIST;
              px_cert_state = SUN_CERT_ALL_LIT;
              if (allow_short_circuit) {
                needs_cwbvh = false;
                hzb_short_circuit = true;
                vis = contact_vis;
                blocker_dist = contact_dist;
              }
            }
          } else if (cert_center_eligible && cert_lit_m_raw > 7.5) {
            px_cert_reasons |= SUN_CERT_REASON_CROSS_LAYER;
          }

          var cert_cone_dark = false;
          if (!cert_cone_lit && can_cert_dark_px && mm.x - margin_rz > recv_rz && (mm.x - recv_rz) > thin_guard_rz) {
            // Conservative umbra cone distance: use mm.y (farthest possible blocker in block) so
            // tall blockers further up the sun ray cannot shrink the angular penumbra search window!
            let d_far = max((mm.y - recv_rz) / depth_scale, 0.25);
            let cone_m_raw = (d_far * sun_params.sun_dir_tan.w) / blk_w + 0.08;
            if (cone_m_raw <= 2.95) {
              let ux0 = i32(floor(f32(bx) + local_f.x - cone_m_raw));
              let ux1 = i32(floor(f32(bx) + local_f.x + cone_m_raw));
              let uy0 = i32(floor(f32(by) + local_f.y - cone_m_raw));
              let uy1 = i32(floor(f32(by) + local_f.y + cone_m_raw));
              if (ux0 >= -7 && ux1 <= 15 && uy0 >= -7 && uy1 <= 15) {
                var all_umbra = true;
                var min_x = mm.x;
                var max_y = mm.y;
                for (var ny = uy0; ny <= uy1 && all_umbra; ny++) {
                  for (var nx = ux0; nx <= ux1 && all_umbra; nx++) {
                    if (nx == i32(bx) && ny == i32(by)) {
                      continue;
                    }
                    if (nx >= 0 && nx <= 7 && ny >= 0 && ny <= 7) {
                      let nmm = vsm_cull_aux_page_hzb_minmax(slot, u32(nx), u32(ny));
                      min_x = min(min_x, nmm.x);
                      max_y = max(max_y, nmm.y);
                      if (!(nmm.x - margin_rz > recv_rz && (nmm.x - recv_rz) > thin_guard_rz)) {
                        all_umbra = false;
                      }
                    } else {
                      let dpx = select(select(0, 1, nx > 7), -1, nx < 0);
                      let dpy = select(select(0, 1, ny > 7), -1, ny < 0);
                      let nwp = wp + vec2i(dpx, dpy);
                      if (!vsm_world_in_window(nwp, clip, 0u, pages)) {
                        all_umbra = false;
                        cert_missing_nbr = true;
                      } else {
                        let ndesc = final_pixel_vsm_descriptor(vsm_sampling_index(clip_level, 0u, nwp, pages));
                        if (ndesc.status != VSM_QUERY_FINE) {
                          all_umbra = false;
                          cert_missing_nbr = true;
                        } else {
                          let nslot = ndesc.slot_y * atlas_axis + ndesc.slot_x;
                          let nmm = vsm_cull_aux_page_hzb_minmax(nslot, u32((nx + 8) & 7), u32((ny + 8) & 7));
                          min_x = min(min_x, nmm.x);
                          max_y = max(max_y, nmm.y);
                          if (!(nmm.x - margin_rz > recv_rz && (nmm.x - recv_rz) > thin_guard_rz)) {
                            all_umbra = false;
                          }
                        }
                      }
                    }
                  }
                }
                if (all_umbra) {
                  cert_cone_dark = true;
                  px_blk_min = max((min_x - recv_rz) / depth_scale, 0.015);
                  px_blk_max = max((max_y - recv_rz) / depth_scale, px_blk_min);
                  // Solid opaque VSM umbra over full solar cone proves 0.0 visibility even if a transparent
                  // glass box also intersects the ray (0.0 * T_glass === 0.0; clear UNKNOWN_MATERIAL for trans_hit).
                  if (trans_hit && !is_translucent && !wpo_near && !has_alpha_tested) {
                    px_cert_reasons &= ~SUN_CERT_REASON_UNKNOWN_MATERIAL;
                  }
                  if (px_cert_reasons == 0u) {
                    px_cert_state = SUN_CERT_ALL_DARK;
                  }
                  if (allow_short_circuit&&px_cert_state==SUN_CERT_ALL_DARK) {
                    needs_cwbvh = false;
                    hzb_short_circuit = true;
                    vis = 0.0;
                    blocker_dist = max((min_x - recv_rz) / depth_scale, 0.25);
                  }
                }
              } else {
                cert_missing_nbr = true;
              }
            } else {
              px_cert_reasons |= SUN_CERT_REASON_CROSS_LAYER;
            }
          }
          if (cert_missing_nbr) {
            px_cert_reasons |= SUN_CERT_REASON_MISSING_PAGE;
          }
          if (!cert_cone_lit && !cert_cone_dark) {
            px_cert_reasons |= SUN_CERT_REASON_BLOCKERS_AMBIGUOUS;
            if (dyn_cone_px) {
              px_cert_reasons |= SUN_CERT_REASON_DYNAMIC_CASTER;
            }
          }
        }
      }
    }
  }
`
      : "";

  const vsmEvalWgsl = !vsmActive
    ? /* wgsl */ `
  if (backface_culled) {
    vis = 0.0;
    blocker_dist = 0.05;
  }
`
    : isDebug
      ? /* wgsl */ `
  var incident: GpuPrimitiveTypeTable;
  incident.direction = sun_dir;
  incident.color = vec3f(1.0);
  var raw_vsm=1.0;
  if receives_shadow {
    let sample=vsm_sample_qualified_directional(position,sun_bias_n,incident,pixel);
    vsm_pending=!sample.qualified;raw_vsm=select(0.0,sample.visibility,sample.qualified);
  }
  let dbg = select(clamp(vsm_debug_color(position, receives_shadow, raw_vsm), vec3f(0.0), vec3f(1.0)),
    vec3f(1.0,0.0,1.0),vsm_pending);
  raw_vis_dist[pixel_idx] = sun_pack_raw(raw_vsm, SUN_NO_HIT_DIST, vsm_pending)|select(0u,SUN_RAW_VSM_UNQUALIFIED,vsm_pending);
  textureStore(direct_out, vec2i(pixel), vec4f(dbg, 1.0));
`
      : isPoint
        ? /* wgsl */ `
  if (backface_culled) {
    vis = 0.0;
    blocker_dist = 0.05;
  } else if (receives_shadow && contact_vis>0.0) {
    var incident: GpuPrimitiveTypeTable;
    incident.direction = sun_dir;
    incident.color = vec3f(1.0);
    let vsm_v = vsm_sample_qualified_directional(position, select(sun_bias_n, -sun_face, is_translucent && sun_ndl_g < 0.0), incident, pixel);
    vsm_pending=!vsm_v.qualified;
    if vsm_v.qualified {
      vis = min(contact_vis, vsm_v.visibility * term_fade);
      blocker_dist = select(SUN_NO_HIT_DIST, min(contact_dist, 1.0), vis < 0.999);
    }
  }
`
        : primarySmrt
          ? /* wgsl */ `
  // Ordinary opaque current shadow-map ray tracing. Exact risk uses the
  // actual same sampled ray; no whole-cone certificate or distance halo.
  // The procedural receiver and screen-contact caster are not part of
  // the canonical world query. Preserve the current legacy depth/VSM
  // estimate explicitly as provisional, not exact or native SMRT.
  if !native_receiver||ground_contact {
    needs_cwbvh=false;ground_provisional=true;
    px_cert_state=SUN_CERT_UNKNOWN;px_cert_reasons|=SUN_CERT_REASON_THIN_CONTACT|SUN_CERT_REASON_UNKNOWN_MATERIAL;
    atomicOr(&wg_tile_needs_cwbvh,32u);
    if trans_hit_px{vsm_pending=true;}
    else if backface_culled{vis=0.0;blocker_dist=.05;}
    else if receives_shadow&&contact_vis>0.0{
      let bn=sun_stbn_2d(pixel,sun_params.flags_frame.x);
      let sample=vsm_sample_qualified_smrt(position,sun_bias_n,sun_dir,sun_concentric_disk(bn),sun_params.sun_dir_tan.w,bn.y);
      vsm_pending=!sample.qualified;
      if sample.qualified{vis=min(contact_vis,sample.visibility*term_fade);blocker_dist=select(contact_dist,min(contact_dist,sample.distance),sample.visibility<.999);}
    }
  }
  else if backface_culled {vis=0.0;blocker_dist=.05;}
  else if receives_shadow&&needs_cwbvh&&!wpo_near&&
     (flags&SUN_FLAG_CERT_AUDIT_FORCE_TRACE)==0u&&
     vsm_primary_ok{
     let static_omitted_only=!moving_hit&&!moving_unbounded;
     if contact_vis<=0.001{
       vis=0.0;blocker_dist=contact_dist;needs_cwbvh=false;primary_solved=true;
     }else if primary_occluded_prefix{
       vis=0.0;blocker_dist=primary_prefix_dist;needs_cwbvh=false;primary_solved=true;
     }else if !trans_hit_px{
       if primary_risk_clear{
         if primary_exit.t<=primary_ray.originNear.w{
           vis=min(contact_vis,term_fade);blocker_dist=SUN_NO_HIT_DIST;needs_cwbvh=false;primary_solved=true;
         }else{
           let footprint=max(cam_dist*sun_params.screen_params.z,1e-5);
           let sample=vsm_sample_primary_smrt(primary_ray.originNear.xyz,primary_ray.directionFar.xyz,primary_ray.originNear.w,primary_exit.t,cam_dist,footprint,primary_stbn.y);
           if sample.qualified{
             vis=min(contact_vis,sample.visibility*term_fade);blocker_dist=select(contact_dist,min(contact_dist,sample.distance),sample.visibility<0.999);needs_cwbvh=false;primary_solved=true;
           }else{
             vsm_pending=true;
           }
         }
       }else if primary_smrt_cached.qualified&&static_omitted_only{
         vis=min(contact_vis,primary_smrt_cached.visibility*term_fade);blocker_dist=select(contact_dist,min(contact_dist,primary_smrt_cached.distance),primary_smrt_cached.visibility<0.999);needs_cwbvh=false;primary_solved=true;
       }else{
         vsm_pending=true;
       }
     }else{
       var t_sample=primary_smrt_cached;
       if !t_sample.qualified&&!primary_smrt_tried&&(primary_risk_clear||static_omitted_only)&&primary_exit.valid&&primary_exit.t>primary_ray.originNear.w{
         let footprint=max(cam_dist*sun_params.screen_params.z,1e-5);
         t_sample=vsm_sample_primary_smrt(primary_ray.originNear.xyz,primary_ray.directionFar.xyz,primary_ray.originNear.w,primary_exit.t,cam_dist,footprint,primary_stbn.y);
       }
       if primary_exit.valid&&primary_exit.t<=primary_ray.originNear.w&&(primary_risk_clear||static_omitted_only){
         vis=min(contact_vis,term_fade);blocker_dist=SUN_NO_HIT_DIST;vsm_pending=false;
       }else if t_sample.qualified&&(primary_risk_clear||static_omitted_only){
         vis=min(contact_vis,t_sample.visibility*term_fade);
         blocker_dist=select(contact_dist,min(contact_dist,t_sample.distance),t_sample.visibility<0.999);
         vsm_pending=false;
         if vis<=0.001{needs_cwbvh=false;primary_solved=true;}
       }else{
         vsm_pending=true;
       }
     }
  }
  if vsm_pending&&(cam_dist>sun_params.range_params.z||wpo_near||(flags&SUN_FLAG_CWBVH)==0u){
    let far_bn=sun_stbn_2d(pixel,sun_params.flags_frame.x);
    let far_smrt=vsm_sample_qualified_smrt(
      position,
      select(sun_bias_n,-sun_face,is_translucent&&sun_ndl_g<0.0),
      sun_dir,
      sun_concentric_disk(far_bn),
      sun_params.sun_dir_tan.w,
      far_bn.y
    );
    needs_cwbvh=false;
    vsm_pending=!far_smrt.qualified;
    if far_smrt.qualified{
      vis=min(contact_vis,far_smrt.visibility*term_fade);
      blocker_dist=select(contact_dist,min(contact_dist,far_smrt.distance),far_smrt.visibility<0.999);
    }
  }
  if primary_solved{atomicOr(&wg_tile_needs_cwbvh,16u);px_cert_state=SUN_CERT_UNKNOWN;px_cert_reasons|=SUN_CERT_REASON_BLOCKERS_AMBIGUOUS;}
`
        : needFarSmrt
          ? /* wgsl */ `
  let need_vsm_now =
    receives_shadow &&
    contact_vis>0.0 &&
    !hzb_short_circuit &&
    (!needs_cwbvh || wpo_near || cam_dist >= sun_params.range_params.y);
  if (backface_culled) {
    vis = 0.0;
    blocker_dist = 0.05;
  } else if (need_vsm_now) {
    let smrt_bn = sun_stbn_2d(pixel, sun_params.flags_frame.x);
    let smrt_disk = sun_concentric_disk(smrt_bn);
    let smrt = vsm_sample_qualified_smrt(
      position,
      select(sun_bias_n, -sun_face, is_translucent && sun_ndl_g < 0.0),
      sun_dir,
      smrt_disk,
      sun_params.sun_dir_tan.w,
      smrt_bn.y
    );
    vsm_pending=!smrt.qualified;
    if smrt.qualified {
      vis = min(contact_vis, smrt.visibility * term_fade);
      blocker_dist = select(contact_dist, min(contact_dist, smrt.distance), smrt.visibility < 0.999);
    } else {
      px_cert_reasons|=SUN_CERT_REASON_MISSING_PAGE;
      px_cert_state=SUN_CERT_UNKNOWN;
    }
  }
`
          : /* wgsl */ `
  if (backface_culled) {
    vis = 0.0;
    blocker_dist = 0.05;
  }
`;

  const normalDecodeWgsl = hasRt2
    ? /* wgsl */ `
      let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
      let rt2_valid = deferred_is_valid_pixel(rt2.y, shading_view.frame_index)&&native_receiver;
      let view_dir = native_safe_normal(cam_pos - position, vec3f(0.0, 1.0, 0.0));
      let receives_shadow = select(true, (rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u, rt2_valid);
      let is_translucent = rt2_valid && ((rt2.y & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u);
      let raw_geometry_normal = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
      var geometry_normal = raw_geometry_normal;
      if (!rt2_valid) {
        let px_x = vec2u(select(pixel.x - 1u, pixel.x + 1u, pixel.x + 1u < dims.x), pixel.y);
        let px_y = vec2u(pixel.x, select(pixel.y - 1u, pixel.y + 1u, pixel.y + 1u < dims.y));
        let sgn_x = select(-1.0, 1.0, pixel.x + 1u < dims.x);
        let sgn_y = select(-1.0, 1.0, pixel.y + 1u < dims.y);
        let rz_x = textureLoad(contact_depth, vec2i(px_x), 0);
        let rz_y = textureLoad(contact_depth, vec2i(px_y), 0);
        geometry_normal = view_dir;
        if (rz_x > 0.0 && rz_y > 0.0) {
          let dx_n = (deferred_reconstruct_position(px_x, dims, rz_x, settings.inverse_view_projection) - position) * sgn_x;
          let dy_n = (deferred_reconstruct_position(px_y, dims, rz_y, settings.inverse_view_projection) - position) * sgn_y;
          let cr_n = cross(dy_n, dx_n);
          let cr_l2 = dot(cr_n, cr_n);
          if (cr_l2 > 1.0e-14) {
            let unit_n = cr_n * inverseSqrt(cr_l2);
            geometry_normal = select(unit_n, -unit_n, dot(unit_n, view_dir) < 0.0);
          }
        }
      }
      let rt2_x_packed = rt2.x;
`
    : /* wgsl */ `
      let receives_shadow = true;
      let is_translucent = false;
      let geometry_normal = sun_reconstruct_normal_2tap(pixel, dims, position, cam_pos, contact_depth, settings.inverse_view_projection);
      let view_dir = native_safe_normal(cam_pos - position, geometry_normal);
`;

  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
fn saturate(value: f32) -> f32 { return clamp(value, 0.0, 1.0); }
${
  isSmrt
    ? ""
    : `struct GpuPrimitiveTypeTable {
  direction: vec3f,
  color: vec3f,
  radius: f32,
  distance: f32,
}`
}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${atmosphereRuntimeWgsl().split("fn atmosphere_sqrt_safe")[0]}
${SUN_SHADOW_V2_COMMON_WGSL}
${isSmrt ? SUN_SHADOW_COMPACT_LIST_WGSL : ""}
${hasRt2 ? "" : SUN_SHADOW_NORMAL_2TAP_WGSL}
${vsmDirectoryWgsl}
${primarySmrt?giBroadUncertainRiskWgsl("sun_risk"):""}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
${hasRt2 ? "@group(0) @binding(1) var deferred_rt2: texture_2d<u32>;" : ""}
${independentSource && hasRt2 ? SUN_INDEPENDENT_SOURCE_SUPPORT_WGSL : ""}
@group(0) @binding(2) var contact_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> sun_params: SunShadowV2Params;
${SUN_SHADOW_PARAMS_QUERY_WGSL}

var<workgroup> wg_trans_min: array<vec3f, ${SUN_SHADOW_V2_MAX_TRANS_BOXES}>;
var<workgroup> wg_trans_max: array<vec3f, ${SUN_SHADOW_V2_MAX_TRANS_BOXES}>;
var<workgroup> wg_trans_cnt: u32;
var<workgroup> wg_moving_min: array<vec3f, ${SUN_SHADOW_V2_MAX_MOVING_BOXES}>;
var<workgroup> wg_moving_max: array<vec3f, ${SUN_SHADOW_V2_MAX_MOVING_BOXES}>;
var<workgroup> wg_moving_cnt: u32;

fn sun_ray_hits_trans_aabb_wg(origin: vec3f, dir: vec3f, t_max: f32, flags: u32) -> bool {
  if ((flags & SUN_FLAG_TRANSPARENT) == 0u) {
    return false;
  }
  if (sun_params.trans_aabb_min.w < 0.5) {
    return true;
  }
  let inv_d = vec3f(
    select(1.0 / dir.x, 1.0e12, abs(dir.x) < 1.0e-8),
    select(1.0 / dir.y, 1.0e12, abs(dir.y) < 1.0e-8),
    select(1.0 / dir.z, 1.0e12, abs(dir.z) < 1.0e-8)
  );
  if (!sun_ray_hits_aabb_inv(origin, inv_d, sun_params.trans_aabb_min.xyz, sun_params.trans_aabb_max.xyz, t_max)) {
    return false;
  }
  let box_cnt = wg_trans_cnt;
  if (box_cnt == 0u) {
    return true;
  }
  for (var i = 0u; i < box_cnt; i++) {
    if (sun_ray_hits_aabb_inv(origin, inv_d, wg_trans_min[i], wg_trans_max[i], t_max)) {
      return true;
    }
  }
  return false;
}

fn sun_trans_broad_mask_wg(origin: vec3f, inv_d: vec3f, t_max: f32, expand: vec3f) -> u32 {
  if (sun_params.trans_aabb_min.w < 0.5) {
    return 0xffffffffu;
  }
  let box_cnt = wg_trans_cnt;
  if (box_cnt == 0u) {
    if (sun_params.dispatch_limits.z != 0u || sun_ray_hits_aabb_inv(origin, inv_d, sun_params.trans_aabb_min.xyz - expand, sun_params.trans_aabb_max.xyz + expand, t_max)) {
      return 0xffffffffu;
    }
    return 0u;
  }
  if (sun_params.dispatch_limits.z != 0u) {
    return select((1u << box_cnt) - 1u, 0xffffffffu, box_cnt >= 32u);
  }
  if (!sun_ray_hits_aabb_inv(origin, inv_d, sun_params.trans_aabb_min.xyz - expand, sun_params.trans_aabb_max.xyz + expand, t_max)) {
    return 0u;
  }
  var mask = 0u;
  for (var i = 0u; i < box_cnt; i++) {
    if (sun_ray_hits_aabb_inv(origin, inv_d, wg_trans_min[i] - expand, wg_trans_max[i] + expand, t_max)) {
      mask |= (1u << i);
    }
  }
  return mask;
}

fn sun_ray_hits_trans_mask_wg(origin: vec3f, dir: vec3f, t_max: f32, mask_in: u32) -> bool {
  if (mask_in == 0u) {
    return false;
  }
  let inv_d = vec3f(
    select(1.0 / dir.x, 1.0e12, abs(dir.x) < 1.0e-8),
    select(1.0 / dir.y, 1.0e12, abs(dir.y) < 1.0e-8),
    select(1.0 / dir.z, 1.0e12, abs(dir.z) < 1.0e-8)
  );
  if (mask_in == 0xffffffffu) {
    if (sun_params.trans_aabb_min.w < 0.5) {
      return true;
    }
    return sun_ray_hits_aabb_inv(origin, inv_d, sun_params.trans_aabb_min.xyz, sun_params.trans_aabb_max.xyz, t_max);
  }
  var m = mask_in;
  while (m != 0u) {
    let i = countTrailingZeros(m);
    m &= m - 1u;
    if (sun_ray_hits_aabb_inv(origin, inv_d, wg_trans_min[i], wg_trans_max[i], t_max)) {
      return true;
    }
  }
  return false;
}

fn sun_ray_hits_moving_aabb_wg(origin: vec3f, dir: vec3f, t_max: f32, flags: u32) -> bool {
  if ((flags & SUN_FLAG_HAS_MOVING_INSTANCES) == 0u) {
    return false;
  }
  if ((flags & SUN_FLAG_MOVING_BOUNDED) == 0u || sun_params.moving_aabb_min.w < 0.5) {
    return true;
  }
  let inv_d = vec3f(
    select(1.0 / dir.x, 1.0e12, abs(dir.x) < 1.0e-8),
    select(1.0 / dir.y, 1.0e12, abs(dir.y) < 1.0e-8),
    select(1.0 / dir.z, 1.0e12, abs(dir.z) < 1.0e-8)
  );
  if (!sun_ray_hits_aabb_inv(origin, inv_d, sun_params.moving_aabb_min.xyz, sun_params.moving_aabb_max.xyz, t_max)) {
    return false;
  }
  let box_cnt = wg_moving_cnt;
  if (box_cnt == 0u) {
    return true;
  }
  for (var i = 0u; i < box_cnt; i++) {
    if (sun_ray_hits_aabb_inv(origin, inv_d, wg_moving_min[i], wg_moving_max[i], t_max)) {
      return true;
    }
  }
  return false;
}
${vsmActive && isSmrt ? "@group(0) @binding(4) var<storage, read> vsm_cull_aux: array<u32>;" : ""}
@group(0) @binding(5) var<storage, read_write> raw_vis_dist: array<u32>;
${isSmrt ? "@group(0) @binding(6) var<storage, read_write> active_tiles: array<atomic<u32>>;\n@group(0) @binding(7) var<storage, read_write> tile_indirect: array<atomic<u32>>;\n@group(0) @binding(9) var<storage, read_write> tile_flags: array<u32>;\n@group(0) @binding(10) var<storage, read_write> tile_evidence: array<SunShadowTileEvidence>;" : ""}
${primarySmrt?"@group(0) @binding(13) var<storage,read> sun_risk:array<u32>;":""}
${primaryReceiverDepth?"@group(0) @binding(14) var native_receiver_depth:texture_depth_2d;":""}
${certPixelAudit&&isSmrt?"@group(0) @binding(11) var<storage,read_write> trace_audit:array<atomic<u32>>;":""}
${isSmrt ? "" : "@group(0) @binding(8) var direct_out: texture_storage_2d<rgba8unorm, write>;"}

${group1Wgsl}

${primarySmrt?`
// The current TLAS root and actual 8x8 receiver volume bound the entire solar
// disk cone. One conservative omitted-caster proof is shared by all ordinary
// lanes. A rejected tile is not shadowed/visible: each true proposal keeps
// its original exact segment and fallback. No sample direction changes.
var<workgroup> wg_sun_receiver_max:array<vec3f,64>;
var<workgroup> wg_sun_tile_risk_clear:u32;
var<workgroup> wg_sun_root_state:u32;
var<workgroup> wg_sun_vsm_primary_ok:u32;
var<workgroup> wg_sun_root_lo:vec3f;
var<workgroup> wg_sun_root_hi:vec3f;
var<workgroup> wg_tile_any_valid:atomic<u32>;
var<workgroup> wg_tile_static_hold:u32;
fn sun_fast_scene_exit_wg(o:vec3f,d:vec3f,tMax:f32)->GiBroadSceneExit{
 var out:GiBroadSceneExit;
 if !(tMax>0.0&&tMax<=3.402823466e38)||!all(abs(o)<=vec3f(1e25))||
    !all(abs(d)<=vec3f(3.402823466e38))||!(dot(d,d)>0.0)||wg_sun_root_state==0u{return out;}
 if wg_sun_root_state==1u{return GiBroadSceneExit(true,0.0);}
 let lo=wg_sun_root_lo;let hi=wg_sun_root_hi;
 var enter=0.0;var leave=3.402823466e38;
 for(var axis=0u;axis<3u;axis++){
  let pad=max(.0001,3.814697266e-6*max(abs(o[axis]),max(abs(lo[axis]),abs(hi[axis]))));
  let mn=lo[axis]-pad;let mx=hi[axis]+pad;
  if d[axis]==0.0{if o[axis]<mn||o[axis]>mx{return GiBroadSceneExit(true,0.0);}}
  else{let x=(mn-o[axis])/d[axis];let y=(mx-o[axis])/d[axis];enter=max(enter,min(x,y));leave=min(leave,max(x,y));if enter>leave{return GiBroadSceneExit(true,0.0);}}
 }
 let end=leave+max(.0001,abs(leave)*3.814697266e-6);
 if !(end>0.0&&end<=3.402823466e38){return out;}
 return GiBroadSceneExit(true,min(end,tMax));
}
fn sun_tile_omitted_clear(lo:vec3f,hi:vec3f,cam:vec3f,dir:vec3f,tanSun:f32,lease:u32,includeAlpha:bool)->bool{
 if !all(lo<=hi)||!all(abs(lo)<vec3f(1e25))||!all(abs(hi)<vec3f(1e25))||!(tanSun>=0.0&&tanSun<1.0)||wg_sun_root_state==0u{return false;}
 if wg_sun_root_state==1u{return true;}
 let rootLo=wg_sun_root_lo;
 let rootHi=wg_sun_root_hi;
 let c=(lo+hi)*.5;let r=length((hi-lo)*.5);let maxCam=length(c-cam)+r;
 let lift=max(.0015,maxCam*.00025)+max(.0095,maxCam*.00095);
 let reach=length(max(abs(rootLo-c),abs(rootHi-c)))+r+lift;
 let guard=max(.0001,reach*3.814697266e-6)+select(0.0,max(0.05,maxCam*0.004),includeAlpha);
 let pad=r+lift+reach*tanSun+guard;
 return gi_broad_uncertain_clear_from_source(c,c+dir*(reach+guard),pad,0u,lease,select(0xfffffffeu,0xfffffffcu,includeAlpha));
}
`:""}

${
  isSmrt
    ? `var<workgroup> wg_tile_needs_cwbvh: atomic<u32>;
var<workgroup> wg_tile_vis_flags: atomic<u32>;
${typedLanes?"var<workgroup> wg_sun_lane_masks:array<atomic<u32>,4>;":""}
// Lock-free 64-thread vectorized tree reduction for TileEvidence (1.25 KiB LDS, 1 u32 + 1 vec4f min!).
var<workgroup> wg_r_packed: array<u32, 64>;
var<workgroup> wg_r_bounds: array<vec4f, 64>;`
    : ""
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let preload_flags = sun_params.flags_frame.y;
  let preload_trans_cnt = select(
    0u,
    min(bitcast<u32>(sun_params.trans_aabb_max.w), ${SUN_SHADOW_V2_MAX_TRANS_BOXES}u),
    (preload_flags & SUN_FLAG_TRANSPARENT) != 0u && sun_params.trans_aabb_min.w >= 0.5
  );
  let preload_mov_cnt = select(
    0u,
    min(bitcast<u32>(sun_params.moving_aabb_max.w), ${SUN_SHADOW_V2_MAX_MOVING_BOXES}u),
    (preload_flags & (SUN_FLAG_HAS_MOVING_INSTANCES | SUN_FLAG_MOVING_BOUNDED)) ==
      (SUN_FLAG_HAS_MOVING_INSTANCES | SUN_FLAG_MOVING_BOUNDED) &&
      sun_params.moving_aabb_min.w >= 0.5
  );
  if (lid < preload_trans_cnt) {
    wg_trans_min[lid] = sun_params.trans_boxes[lid * 2u].xyz;
    wg_trans_max[lid] = sun_params.trans_boxes[lid * 2u + 1u].xyz;
  }
  if (lid >= 32u && (lid - 32u) < preload_mov_cnt) {
    let mi = lid - 32u;
    wg_moving_min[mi] = sun_params.moving_boxes[mi * 2u].xyz;
    wg_moving_max[mi] = sun_params.moving_boxes[mi * 2u + 1u].xyz;
  }
  if (lid == 0u) {
    wg_trans_cnt = preload_trans_cnt;
    wg_moving_cnt = preload_mov_cnt;
  }
  ${
    isSmrt
      ? `if (lid == 0u) {
    atomicStore(&wg_tile_needs_cwbvh, 0u);
    atomicStore(&wg_tile_vis_flags, 0u);
    ${primarySmrt ? "atomicStore(&wg_tile_any_valid, 0u);\n    wg_tile_static_hold = 0u;" : ""}
    ${typedLanes?"for(var i=0u;i<4u;i++){atomicStore(&wg_sun_lane_masks[i],0u);}":""}
  }
  workgroupBarrier();
  var th_cert_packed = 0u;
  var th_min_blk = SUN_NO_HIT_DIST;
  var th_max_blk = 0.0;
  var th_min_rz = 1.0e30;
  var th_max_rz = -1.0e30;`
      : "workgroupBarrier();"
  }

  let dims = settings.dimensions.xy;
  let in_bounds = all(id.xy < dims);
  let flags = sun_params.flags_frame.y;
  let lighting_mode = shading_view.lighting_mode;
  let direct_enabled = (lighting_mode == 0u) || (lighting_mode == 4u);
  let sun_active = (native_physical_sun.solar_disabled == 0u) &&
    any(native_physical_sun.sun_irradiance > vec3f(0.0)) &&
    (native_physical_sun.sun_direction_world.y > -0.15);
  let moon_active = (native_physical_sun.moon_intensity > 0.0) &&
    (native_physical_sun.moon_direction_world.y > -0.15);
  let evaluate_sun = ${isDebug ? "true" : "direct_enabled && (sun_active || moon_active)"};

  ${primarySmrt?`
  var tile_depth=0.0;var tile_position=vec3f(0);
  if in_bounds&&evaluate_sun{tile_depth=textureLoad(contact_depth,vec2i(id.xy),0);}
  let tile_valid=tile_depth>0.0&&tile_depth<=1.0;
  ${!certPixelAudit ? `atomicOr(&wg_tile_any_valid, select(2u, 1u, tile_valid));
  if (lid == 0u && (flags & SUN_FLAG_STATIC_UNIFORM_HOLD) != 0u) {
    let h_phase = (wg_id.x & 1u) | ((wg_id.y & 1u) << 1u);
    if (h_phase != (sun_params.flags_frame.x & 3u)) {
      let max_tiles = sun_params.flags_frame.z;
      let ping = select(0u, 1u, (flags & SUN_FLAG_HIST_PING) != 0u);
      let prev_tbase = (1u + ping) * max_tiles;
      let tiles_x = (dims.x + 7u) >> 3u;
      let tiles_y = (dims.y + 7u) >> 3u;
      let max_tx = i32(tiles_x) - 1;
      let max_ty = i32(tiles_y) - 1;
      let tx_i = i32(wg_id.x);
      let ty_i = i32(wg_id.y);
      let tf_len = arrayLength(&tile_flags);
      var tf_or = 0u;
      var ok_3x3 = true;
      for (var dy = -1; dy <= 1 && ok_3x3; dy++) {
        let ny = u32(clamp(ty_i + dy, 0, max_ty));
        for (var dx = -1; dx <= 1 && ok_3x3; dx++) {
          let nx = u32(clamp(tx_i + dx, 0, max_tx));
          let nidx = ny * tiles_x + nx;
          if (nidx >= max_tiles || prev_tbase + nidx >= tf_len) {
            ok_3x3 = false;
          } else {
            let tf_w = tile_flags[prev_tbase + nidx];
            let vf = tf_w & 3u;
            if ((tf_w & 4u) != 0u || (vf != 1u && vf != 2u)) {
              ok_3x3 = false;
            } else {
              tf_or |= vf;
            }
          }
        }
      }
      if (ok_3x3 && (tf_or == 1u || tf_or == 2u)) {
        wg_tile_static_hold = tf_or;
      }
    }
  }
  workgroupBarrier();
  let any_valid_bits = workgroupUniformLoad(&wg_tile_any_valid);
  let static_hold_cls = workgroupUniformLoad(&wg_tile_static_hold);
  if ((any_valid_bits & 1u) == 0u) {
    if (in_bounds) {
      raw_vis_dist[id.y * dims.x + id.x] = sun_pack_raw(1.0, SUN_NO_HIT_DIST, false);
    }
    if (lid == 0u) {
      let tiles_x = (dims.x + 7u) >> 3u;
      let tidx = wg_id.y * tiles_x + wg_id.x;
      let max_tiles = sun_params.flags_frame.z;
      ${typedLanes ? `let route_base = SUN_ACTIVE_HEADER_WORDS + 2u * max_tiles + 4u * tidx;
      if (tidx < max_tiles && route_base + 3u < arrayLength(&active_tiles)) {
        for (var i = 0u; i < 4u; i++) { atomicStore(&active_tiles[route_base + i], 0u); }
      }` : ""}
      if (tidx < max_tiles) {
        let min_blk_d14 = sun_encode_d14(SUN_NO_HIT_DIST);
        if ((flags & SUN_FLAG_DISABLE_TILE_EVIDENCE) == 0u && tidx < arrayLength(&tile_evidence)) {
          tile_evidence[tidx] = SunShadowTileEvidence(1u | (1u << 2u), SUN_NO_HIT_DIST, SUN_NO_HIT_DIST, 0.0);
          tile_flags[tidx] = 1u | (1u << 2u) | ((min_blk_d14 & 0x3fffu) << 8u);
        } else {
          tile_flags[tidx] = 1u | 32u;
        }
      }
    }
    return;
  }
  if (any_valid_bits == 1u && static_hold_cls != 0u) {
    let is_lit_h = static_hold_cls == 1u;
    let h_dist = select(1.0, SUN_NO_HIT_DIST, is_lit_h);
    if (in_bounds) {
      raw_vis_dist[id.y * dims.x + id.x] = sun_pack_raw(select(0.0, 1.0, is_lit_h), h_dist, false);
    }
    if (lid == 0u) {
      let tiles_x = (dims.x + 7u) >> 3u;
      let tidx = wg_id.y * tiles_x + wg_id.x;
      let max_tiles = sun_params.flags_frame.z;
      ${typedLanes ? `let route_base = SUN_ACTIVE_HEADER_WORDS + 2u * max_tiles + 4u * tidx;
      if (tidx < max_tiles && route_base + 3u < arrayLength(&active_tiles)) {
        for (var i = 0u; i < 4u; i++) { atomicStore(&active_tiles[route_base + i], 0u); }
      }` : ""}
      if (tidx < max_tiles) {
        let min_blk_d14 = sun_encode_d14(h_dist);
        if ((flags & SUN_FLAG_DISABLE_TILE_EVIDENCE) == 0u && tidx < arrayLength(&tile_evidence)) {
          let meta_bits = ((static_hold_cls & 3u) << 2u) | (1u << 20u);
          tile_evidence[tidx] = SunShadowTileEvidence(meta_bits, h_dist, h_dist, 0.0);
          tile_flags[tidx] = static_hold_cls | (static_hold_cls << 2u) | 16u | ((min_blk_d14 & 0x3fffu) << 8u);
        } else {
          tile_flags[tidx] = static_hold_cls | 32u;
        }
      }
    }
    return;
  }` : ""}
  if tile_valid{tile_position=deferred_reconstruct_position(id.xy,dims,tile_depth,settings.inverse_view_projection);}
  if lid==0u{
    wg_sun_tile_risk_clear=0u;
    wg_sun_root_state=0u;
    let r_lease=sun_params.dispatch_limits.z;
    wg_sun_vsm_primary_ok=u32(r_lease!=0u&&arrayLength(&vsm_cull_aux)>11u&&(vsm_cull_aux[11]&8u)!=0u);
    let r_len=arrayLength(&sun_risk);
    if r_len>=20u&&sun_risk[1u]==2u&&sun_risk[2u]==r_lease&&r_lease!=0u{
      let r_c=sun_risk[0u];let r_lim=sun_risk[3u];
      if r_lim!=0u&&r_lim<=262144u&&(r_lim&(r_lim-1u))==0u&&r_c==r_lim*2u&&r_c<=(r_len-4u)/8u{
        let r_flags=sun_risk[19u];
        let r_mask=16u;
        if (r_flags&r_mask)==0u||(flags&(SUN_FLAG_HAS_MOVING_INSTANCES|SUN_FLAG_WPO))==0u{wg_sun_tile_risk_clear=1u;}
        if (r_flags&1u)==0u{wg_sun_root_state=1u;}
        else{
          let r_round=bitcast<vec3f>(vec3u(sun_risk[4u],sun_risk[5u],sun_risk[6u]));
          let r_lo=bitcast<vec3f>(vec3u(sun_risk[12u],sun_risk[13u],sun_risk[14u]))-r_round;
          let r_hi=bitcast<vec3f>(vec3u(sun_risk[16u],sun_risk[17u],sun_risk[18u]))+r_round;
          if all(r_round>=vec3f(0.0))&&all(r_lo<=r_hi)&&all(abs(r_lo)<=vec3f(1.0e25))&&all(abs(r_hi)<=vec3f(1.0e25)){
            wg_sun_root_lo=r_lo;wg_sun_root_hi=r_hi;wg_sun_root_state=2u;
          }
        }
      }
    }
  }
  let vsm_primary_ok=workgroupUniformLoad(&wg_sun_vsm_primary_ok)!=0u;
  let root_risk_clear=workgroupUniformLoad(&wg_sun_tile_risk_clear)!=0u;
  if !root_risk_clear{
    wg_r_bounds[lid]=vec4f(select(vec3f(1e30),tile_position,tile_valid),0);
    wg_sun_receiver_max[lid]=select(vec3f(-1e30),tile_position,tile_valid);
    workgroupBarrier();
    for(var stride=32u;stride>0u;stride>>=1u){if lid<stride{wg_r_bounds[lid]=min(wg_r_bounds[lid],wg_r_bounds[lid+stride]);wg_sun_receiver_max[lid]=max(wg_sun_receiver_max[lid],wg_sun_receiver_max[lid+stride]);}workgroupBarrier();}
    if lid==0u{wg_sun_tile_risk_clear=u32(sun_tile_omitted_clear(wg_r_bounds[0].xyz,wg_sun_receiver_max[0],settings.camera_position_exposure.xyz,sun_params.sun_dir_tan.xyz,sun_params.sun_dir_tan.w,sun_params.dispatch_limits.z,false));}
  }
  let tile_risk_clear=workgroupUniformLoad(&wg_sun_tile_risk_clear)!=0u;
  `:""}
  if (in_bounds) {
    let pixel = id.xy;
    let pixel_idx = pixel.y * dims.x + pixel.x;
    let reverse_z = ${primarySmrt?"tile_depth":"textureLoad(contact_depth, vec2i(pixel), 0)"};
    if (!(reverse_z > 0.0 && reverse_z <= 1.0) || !evaluate_sun) {
      raw_vis_dist[pixel_idx] = sun_pack_raw(1.0, SUN_NO_HIT_DIST, false);
      ${certPixelAudit&&isSmrt?`atomicStore(&trace_audit[256u+pixel_idx*12u],260u);`:""}
      ${isSmrt ? "atomicOr(&wg_tile_vis_flags, 1u);\n      th_cert_packed = 128u;" : "textureStore(direct_out, vec2i(pixel), vec4f(1.0, 1.0, 1.0, 0.0));"}
    } else {
      let cam_pos = settings.camera_position_exposure.xyz;
      let position = ${primarySmrt?"tile_position":"deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection)"};
      let cam_dist = length(position - cam_pos);
      // Native and procedural depth share one jitter/projection. Only an
      // actually different current depth is an unrepresented receiver.
      let native_receiver=${primaryReceiverDepth?"textureLoad(native_receiver_depth,vec2i(pixel),0)==reverse_z":"true"};
      ${normalDecodeWgsl}

      let sun_face = select(geometry_normal, -geometry_normal, dot(geometry_normal, view_dir) < 0.0);
      let sun_dir = sun_params.sun_dir_tan.xyz;
      let sun_ndl_g = dot(sun_face, sun_dir);
      let backface_rough = !is_translucent && sun_ndl_g <= -0.12;

      // Stage 1A: 0-25 cm full-res linear Reverse-Z screen-depth pre-march (0 mat4x4 inside loop,
      // 0 VSM/shading-normal VGPRs live across loop). When CWBVH-8 covers (3.75 cm contact seam),
      // cutoff at 8 m since 3.75 cm is sub-pixel past 8 m; VSM-only keeps full 18 m contact coverage.
      var contact_vis = 1.0;
      var contact_dist = SUN_NO_HIT_DIST;
      var ground_contact=false;
      var ground_provisional=false;
      ${
        isDebug
          ? ""
          : `let cwbvh_covers = native_receiver&&(flags & SUN_FLAG_CWBVH) != 0u && cam_dist <= sun_params.range_params.z;
      if (receives_shadow && !backface_rough && (flags & SUN_FLAG_CONTACT) != 0u && cam_dist < select(18.0, 8.0, cwbvh_covers) && (!cwbvh_covers || sun_ndl_g > 0.12)) {
        // M2: decoupled 0-25 cm screen-depth contact pre-march (independent of 1.5 cm CWBVH-8 range_params.x).
        let max_contact_raw = sun_params.jitter_contact_params.z;
        let max_contact_m = select(
          max_contact_raw,
          min(max_contact_raw, max(sun_params.range_params.x * 2.5, 0.015)),
          cwbvh_covers
        );
        let steps = select(
          select(min(sun_params.flags_frame.w, 6u), 3u, cam_dist > 8.0),
          min(sun_params.flags_frame.w, 3u),
          cwbvh_covers
        );
        let jitter = sun_stbn_2d(pixel, sun_params.flags_frame.x).x;
        let ray_start = position + sun_face * max(0.003, cam_dist * sun_params.screen_params.z * 1.15);
        let thick_m = select(
          clamp(cam_dist * 0.005, 0.015, max(sun_params.screen_params.w, 0.04)),
          clamp(cam_dist * 0.0025, 0.006, min(sun_params.screen_params.w, 0.022)),
          cwbvh_covers
        );
        let min_sep_m = max(0.005, cam_dist * sun_params.screen_params.z * 1.15);
        let inv_w2 = settings.inverse_view_projection[2].w;
        let inv_w3 = settings.inverse_view_projection[3].w;
        // Hoist affine projection outside the contact loop: clip(t) = clip_start + clip_dir * t (1 FMA vs 16 FMAs!).
        let clip_start = settings.view_projection * vec4f(ray_start, 1.0);
        let clip_dir = settings.view_projection * vec4f(sun_dir, 0.0);
        let dims_f = vec2f(dims);
        let max_px = vec2i(dims) - vec2i(1);
        for (var k = 0u; k < steps; k++) {
          let u = (f32(k) + 0.25 + jitter * 0.75) / f32(steps);
          let t_m = max_contact_m * (u * u * 0.75 + u * 0.25);
          let clip = clip_start + clip_dir * t_m;
          if (clip.w <= 1.0e-5) {
            break;
          }
          let inv_cw = 1.0 / clip.w;
          let ndc_z = clip.z * inv_cw;
          let suv = clip.xy * inv_cw * vec2f(0.5, -0.5) + vec2f(0.5);
          if (any(suv < vec2f(0.0)) || any(suv >= vec2f(1.0)) || ndc_z <= 0.0 || ndc_z > 1.0) {
            break;
          }
          let spx = clamp(vec2i(floor(suv * dims_f)), vec2i(0), max_px);
          if (all(spx == vec2i(pixel))) {
            continue;
          }
          let sample_rz = textureLoad(contact_depth, spx, 0);
          if (sample_rz > ndc_z) {
            // Exact Reverse-Z linear view depth: 1 FMA + 1 RCP (eliminates 4x4 inverse projection inside loop).
            let d_buf = 1.0 / max(inv_w2 * sample_rz + inv_w3, 1.0e-7);
            let delta = clip.w - d_buf;
            if (delta > min_sep_m && delta < thick_m) {
              contact_vis = 0.0;
              contact_dist = t_m;
              ${primaryReceiverDepth?"ground_contact=textureLoad(native_receiver_depth,spx,0)!=sample_rz;":""}
              break;
            }
          }
        }
      }`
      }

      // Decode the receiver facts after Stage 1A so shading_normal/sun_bias_n never stay live across the contact loop.
      let raw_mapped_normal = ${hasRt2 ? "deferred_oct_decode(unpack2x16snorm(rt2_x_packed))" : "geometry_normal"};
      let raw_source_normal = ${independentSource && hasRt2 ? "sun_source_support_normal(pixel,raw_mapped_normal,sun_dir)" : "raw_mapped_normal"};
      let shading_normal = ${hasRt2?"select(view_dir,raw_source_normal,rt2_valid)":"raw_source_normal"};
      let sun_cos_gs = clamp(dot(sun_face, shading_normal), 0.0, 1.0);
      let sun_back_tol = clamp(sqrt(max(1.0 - sun_cos_gs * sun_cos_gs, 0.0)) * 0.55, 0.0, 0.12);
      let backface_culled = !is_translucent && (sun_ndl_g <= -sun_back_tol || (sun_ndl_g <= 0.0 && dot(shading_normal, sun_dir) <= 0.0));
      let term_fade = select(
        1.0,
        smoothstep(-sun_back_tol, max(sun_back_tol * 0.5, 0.03), sun_ndl_g),
        !is_translucent && sun_ndl_g < 0.06
      );
      let sun_term_gap = max(dot(shading_normal, sun_dir) - sun_ndl_g, 0.0);
      let sun_bias_n_raw = mix(sun_face, shading_normal, saturate(sun_term_gap * 2.5) * 0.5);
      let sun_bias_n = select(sun_face, normalize(sun_bias_n_raw), dot(sun_bias_n_raw, sun_bias_n_raw) > 1.0e-6);

      var vis = contact_vis;
      var blocker_dist = contact_dist;
      var vsm_pending=false;
      var primary_solved=false;
      let wpo_near = (flags & SUN_FLAG_WPO) != 0u && cam_dist <= sun_params.range_params.w;
      var needs_cwbvh = ${
        isSmrt
          ? primarySmrt?"receives_shadow && !backface_culled && (flags & SUN_FLAG_CWBVH) != 0u":"receives_shadow && !backface_culled && contact_vis > 0.0 && (flags & SUN_FLAG_CWBVH) != 0u && cam_dist <= sun_params.range_params.z"
          : "false"
      };
      ${primarySmrt?`
      // One actual finite solar proposal owns ordinary-vs-exact admission.
      // Risk is tested before any VSM samples. A positive exact tail does
      // not pay for a discarded 8–16 step SMRT evaluation or center ray.
      let primary_stbn=sun_stbn_2d(pixel,sun_params.flags_frame.x);
      var primary_ray:SunQueryRay;var primary_exit:GiBroadSceneExit;var primary_risk_clear=false;
      var primary_occluded_prefix=false;var primary_prefix_dist=SUN_NO_HIT_DIST;
      var primary_smrt_tried=false;
      var primary_smrt_cached=VsmSmrtSample(-1.0,-1.0,false,0u,0u);
      if receives_shadow&&!backface_culled{
        ${hasRt2?`let trace_geometry=geometry_normal;let trace_translucent=is_translucent;`:`let trace_geometry=geometry_normal;let trace_translucent=false;`}
        let trace_view=native_safe_normal(cam_pos-position,trace_geometry);
        let trace_face=select(trace_geometry,-trace_geometry,dot(trace_geometry,trace_view)<0.0);
        let trace_shading_face=select(raw_source_normal,-raw_source_normal,dot(raw_source_normal,trace_view)<0.0);
        primary_ray=sun_geometry_query_ray(position,trace_face,trace_shading_face,cam_dist,primary_stbn,flags,${hasRt2?"true":"false"});
        if trace_translucent&&dot(primary_ray.directionFar.xyz,trace_face)<0.0{
          primary_ray.originNear=vec4f(primary_ray.originNear.xyz-trace_face*0.015,max(primary_ray.originNear.w,0.030));
        }
        if needs_cwbvh&&native_receiver&&!ground_contact&&!wpo_near&&
           (flags&SUN_FLAG_CERT_AUDIT_FORCE_TRACE)==0u&&vsm_primary_ok{
          if contact_vis<=0.001{
            primary_occluded_prefix=true;primary_prefix_dist=contact_dist;
          }else{
            let o=primary_ray.originNear.xyz;let d=primary_ray.directionFar.xyz;
            primary_exit=sun_fast_scene_exit_wg(o,d,min(primary_ray.directionFar.w,180.0));
            if primary_exit.valid{
              // VSM atlas already rasterizes all static/alpha-cutout shadow casters; refractive
              // Transparent casters are routed via sampled_trans, so only non-transparent omitted casters need risk walks.
              let primary_risk_pad=0.0;
              let primary_risk_mask=0xfffffffeu;
              primary_risk_clear=primary_exit.t<=primary_ray.originNear.w||tile_risk_clear||gi_broad_uncertain_clear_from_source(o,o+d*primary_exit.t,primary_risk_pad,0u,sun_params.dispatch_limits.z,primary_risk_mask);
              if !primary_risk_clear&&primary_exit.t>primary_ray.originNear.w{
                let prefix_fp=max(cam_dist*sun_params.screen_params.z,1e-5);
                let prefix_smrt=vsm_sample_primary_smrt(o,d,primary_ray.originNear.w,primary_exit.t,cam_dist,prefix_fp,primary_stbn.y);
                primary_smrt_tried=true;
                primary_smrt_cached=prefix_smrt;
                let no_moving_omitted=(flags&(SUN_FLAG_HAS_MOVING_INSTANCES|SUN_FLAG_WPO))==0u;
                if prefix_smrt.qualified&&prefix_smrt.visibility<=0.0{
                  let prefix_t=min(primary_exit.t,prefix_smrt.distance+max(0.06,cam_dist*0.006));
                  if no_moving_omitted||gi_broad_uncertain_clear_from_source(o,o+d*prefix_t,primary_risk_pad,0u,sun_params.dispatch_limits.z,primary_risk_mask){
                    primary_occluded_prefix=true;primary_prefix_dist=prefix_smrt.distance;
                  }
                }
              }
            }
          }
        }
      }
      // The shared risk root contains every actual transparent source.
      // Only unresolved/risky lanes need specific transparency routing;
      // the exact fallback uses the same nonzero disk ray, never its center.
      var sampled_trans=false;
      if receives_shadow&&!backface_culled&&!primary_occluded_prefix&&(flags&SUN_FLAG_TRANSPARENT)!=0u{
        sampled_trans=sun_ray_hits_trans_aabb_wg(primary_ray.originNear.xyz,primary_ray.directionFar.xyz,primary_ray.directionFar.w,flags);
        ${hasRt2?`if !sampled_trans&&is_translucent&&dot(primary_ray.directionFar.xyz,sun_face)<0.0{
          sampled_trans=sun_ray_hits_trans_aabb_wg(primary_ray.originNear.xyz-sun_face*.015,primary_ray.directionFar.xyz,primary_ray.directionFar.w,flags);
        }`:""}
      }
      let trans_hit_px=sampled_trans;
      ${typedLanes?`if sampled_trans{atomicOr(&wg_sun_lane_masks[lid>>5u],1u<<(lid&31u));atomicOr(&wg_sun_lane_masks[2u+(lid>>5u)],1u<<(lid&31u));}`:""}
      `:`      ${isSmrt&&typedLanes?`// Classify the actual sampled ray, not its whole tile or only its center
      // cone. Reproduce the Stage 2 normal convention even on an invalid RT2
      // receiver. Preserve the cone support separately for VSM/hand-off.
      var trans_center_hit=false;
      var sampled_trans=false;
      if(receives_shadow&&!backface_culled&&(contact_vis>0.0||sun_params.dispatch_limits.z!=0u)&&(flags&SUN_FLAG_TRANSPARENT)!=0u){
        let reach=max(sun_params.range_params.z,45.0);
        let liftBound=max(0.0015,cam_dist*0.00025)+max(0.0095,cam_dist*0.00095)+0.015;
        let coordScale=max(max(abs(position.x),abs(position.y)),abs(position.z));
        let expand=vec3f(reach*sun_params.sun_dir_tan.w+liftBound+0.001+coordScale*1.0e-6);
        let invSun=vec3f(select(1.0/sun_dir.x,1.0e12,abs(sun_dir.x)<1.0e-8),select(1.0/sun_dir.y,1.0e12,abs(sun_dir.y)<1.0e-8),select(1.0/sun_dir.z,1.0e12,abs(sun_dir.z)<1.0e-8));
        let cand_mask=sun_trans_broad_mask_wg(position,invSun,reach,expand);
        if (cand_mask!=0u) {
        let center_reach=select(reach,3.402823466e38,sun_params.dispatch_limits.z!=0u);
        trans_center_hit=sun_ray_hits_trans_mask_wg(position,sun_dir,center_reach,cand_mask);
        ${hasRt2?`let trace_geometry=raw_geometry_normal;
        let trace_translucent=(rt2.y&${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u)!=0u;`:`let trace_geometry=geometry_normal;let trace_translucent=false;`}
        let trace_view=native_safe_normal(cam_pos-position,trace_geometry);
        let trace_face=select(trace_geometry,-trace_geometry,dot(trace_geometry,trace_view)<0.0);
        let trace_source=raw_source_normal;
        let trace_shading_face=select(trace_source,-trace_source,dot(trace_source,trace_view)<0.0);
        let trace_ray=sun_geometry_query_ray(position,trace_face,trace_shading_face,cam_dist,sun_stbn_2d(pixel,sun_params.flags_frame.x),flags,${hasRt2?"true":"false"});
        sampled_trans=sun_ray_hits_trans_mask_wg(trace_ray.originNear.xyz,trace_ray.directionFar.xyz,trace_ray.directionFar.w,cand_mask);
        if(!sampled_trans&&trace_translucent&&dot(trace_ray.directionFar.xyz,trace_face)<0.0){
          sampled_trans=sun_ray_hits_trans_mask_wg(trace_ray.originNear.xyz-trace_face*0.015,trace_ray.directionFar.xyz,trace_ray.directionFar.w,cand_mask);
        }
        }
      }
      let trans_hit_px=trans_center_hit||sampled_trans;
      if(sampled_trans){atomicOr(&wg_sun_lane_masks[lid>>5u],1u<<(lid&31u));}
      if(trans_hit_px){atomicOr(&wg_sun_lane_masks[2u+(lid>>5u)],1u<<(lid&31u));}`:`let trans_center_hit=receives_shadow&&!backface_culled&&(contact_vis>0.0||sun_params.dispatch_limits.z!=0u)&&
        (flags&SUN_FLAG_TRANSPARENT)!=0u&&sun_ray_hits_trans_aabb_wg(position,sun_dir,select(max(sun_params.range_params.z,45.0),3.402823466e38,sun_params.dispatch_limits.z!=0u),flags);
      let trans_hit_px=trans_center_hit;`}
`}
      var trans_component_pending=trans_hit_px&&(flags&SUN_FLAG_TRANSPARENT_PENDING)!=0u;
      ${isSmrt?"if trans_hit_px&&!trans_component_pending&&(flags&SUN_FLAG_CWBVH)!=0u {needs_cwbvh=true;}":""}
      var hzb_short_circuit = false;
      ${isSmrt?"let cert_was_eligible=needs_cwbvh;":""}
      ${
        isSmrt
          ? `let moving_unbounded =
        (flags & SUN_FLAG_HAS_MOVING_INSTANCES) != 0u &&
        (flags & SUN_FLAG_MOVING_BOUNDED) == 0u;
      let moving_hit =
        receives_shadow &&
        !backface_culled &&
        (cam_dist <= sun_params.range_params.z||sun_params.dispatch_limits.z!=0u) &&
        (flags & SUN_FLAG_MOVING_BOUNDED) != 0u &&
        sun_ray_hits_moving_aabb_wg(
          position,
          sun_dir,
          select(sun_params.range_params.z,3.402823466e38,sun_params.dispatch_limits.z!=0u),
          flags
        );
      var px_cert_reasons = 0u;
      var px_cert_state = SUN_CERT_UNKNOWN;
      var px_blk_min = SUN_NO_HIT_DIST;
      var px_blk_max = 0.0;
      if (backface_culled) {
        px_cert_state = SUN_CERT_ALL_DARK;
        px_blk_min = 0.05;
        px_blk_max = 0.05;
      } else if (!receives_shadow) {
        px_cert_state = SUN_CERT_ALL_LIT;
        px_blk_min = SUN_NO_HIT_DIST;
        px_blk_max = SUN_NO_HIT_DIST;
      } else {
        if (trans_hit_px || is_translucent || wpo_near) {
          px_cert_reasons |= SUN_CERT_REASON_UNKNOWN_MATERIAL;
        }
        if (contact_vis < 0.999 || ${primaryReceiverDepth?"!native_receiver":"(flags & SUN_FLAG_HAS_GROUND_COVER) != 0u"} || cam_dist <= 0.35) {
          px_cert_reasons |= SUN_CERT_REASON_THIN_CONTACT;
        }
        if (cam_dist >= sun_params.range_params.y && cam_dist <= sun_params.range_params.z) {
          px_cert_reasons |= SUN_CERT_REASON_CROSS_LAYER;
        }
        ${vsmActive ? "" : "px_cert_reasons |= SUN_CERT_REASON_MISSING_PAGE;"}
      }`
          : ""
      }

      ${hzbClassifyWgsl}
      ${isSmrt?"if trans_component_pending&&hzb_short_circuit&&px_cert_state==SUN_CERT_ALL_DARK {trans_component_pending=false;} if trans_component_pending {needs_cwbvh=false;}":""}
      ${vsmEvalWgsl}
      let component_pending=vsm_pending||trans_component_pending;

      ${
        isDebug
          ? ""
          : isPoint
            ? `raw_vis_dist[pixel_idx] = sun_pack_raw(vis, blocker_dist, component_pending)|select(0u,SUN_RAW_VSM_UNQUALIFIED,vsm_pending);
      let v_out = select(saturate(vis),0.0,component_pending);
      textureStore(direct_out, vec2i(pixel), vec4f(v_out, v_out, v_out, select(0.0,0.25,component_pending)));`
            : `// A completed visibility proof may still have only a proxy blocker distance.
      // Promote only pixels admitted to the same exact query in the forced control.
      let distance_approx=cert_was_eligible&&hzb_short_circuit&&px_cert_state==SUN_CERT_ALL_DARK&&vis==0.0&&!component_pending&&
        (flags&SUN_FLAG_DISABLE_TILE_EVIDENCE)==0u&&!(trans_hit_px&&(flags&SUN_FLAG_TRANSPARENT_PENDING)!=0u);
      if(distance_approx){atomicOr(&wg_tile_needs_cwbvh,4u|select(0u,8u,${typedLanes?"sampled_trans":"trans_hit_px"}));}
      if (needs_cwbvh) {
        let is_trans_lane = ${typedLanes?"sampled_trans":"trans_hit_px"};
        let trans_route_bits = select(2u, 3u, vsm_pending && sun_params.dispatch_limits.z != 0u && (flags & SUN_FLAG_CERT_AUDIT_FORCE_TRACE) == 0u);
        atomicOr(&wg_tile_needs_cwbvh, select(1u, trans_route_bits, is_trans_lane));
      } else {
        let vf_px = select(0u, 1u, vis > 0.001) | select(0u, 2u, vis < 0.999);
        atomicOr(&wg_tile_vis_flags, select(vf_px,3u,component_pending));
      }
      ${
        primarySmrt && !certPixelAudit
          ? `let px_is_dyn = moving_hit || moving_unbounded || (cam_dist > sun_params.range_params.z && (flags & SUN_FLAG_MOVING_BOUNDED) != 0u) || sun_params.jitter_contact_params.w <= 1.5;
      atomicOr(&wg_tile_vis_flags, 16u | select(0u, 32u, px_is_dyn));`
          : `if ((flags & SUN_FLAG_DISABLE_TILE_EVIDENCE) == 0u) {
        let st_bits =
          4u |
          select(0u, 1u, px_cert_state == SUN_CERT_ALL_LIT) |
          select(0u, 2u, px_cert_state == SUN_CERT_ALL_DARK) |
          select(0u, 8u, px_cert_state == SUN_CERT_UNKNOWN) |
          select(0u, 16u, needs_cwbvh) |
          select(0u, 32u, moving_hit || moving_unbounded || (cam_dist > sun_params.range_params.z && (flags & SUN_FLAG_MOVING_BOUNDED) != 0u) || sun_params.jitter_contact_params.w <= 1.5) |
          select(0u, 64u, trans_hit_px);
        th_cert_packed |= st_bits | ((px_cert_reasons & 0xffu) << 8u);
        th_min_blk = max(px_blk_min, 0.0);
        th_max_blk = max(px_blk_max, 0.0);
      }`
      }
      raw_vis_dist[pixel_idx] = sun_pack_raw(vis, blocker_dist, needs_cwbvh||component_pending)|select(0u,SUN_RAW_VSM_UNQUALIFIED,vsm_pending||distance_approx);
      ${certPixelAudit?`
      let ab=256u+pixel_idx*12u;
      let pending_now=needs_cwbvh||component_pending;
      let receipt=1u|select(4u,2u,cert_was_eligible)|select(0u,8u,hzb_short_circuit)|
        select(0u,16u,needs_cwbvh)|select(256u,128u,pending_now)|
        select(0u,1024u,px_cert_state==SUN_CERT_ALL_LIT)|select(0u,2048u,px_cert_state==SUN_CERT_ALL_DARK)|
        select(0u,4096u,vsm_pending)|select(0u,16384u,trans_component_pending)|select(0u,32768u,primary_solved)|select(0u,131072u,ground_provisional);
      atomicStore(&trace_audit[ab],receipt);atomicStore(&trace_audit[ab+1u],px_cert_reasons);
      let audit_face=select(shading_normal,-shading_normal,${independentSource && hasRt2 ? "dot(shading_normal,view_dir)<0.0" : "dot(geometry_normal,view_dir)<0.0"});
      let audit_ray=sun_geometry_query_ray(position,sun_face,audit_face,cam_dist,sun_stbn_2d(pixel,sun_params.flags_frame.x),flags,${hasRt2?"true":"false"});
      let audit_origin=audit_ray.originNear.xyz+select(vec3f(0.0),-sun_face*select(0.0,0.015,is_translucent),dot(audit_ray.directionFar.xyz,sun_face)<0.0);
      let ar0=bitcast<vec4u>(vec4f(audit_origin,audit_ray.originNear.w));
      let ar1=bitcast<vec4u>(audit_ray.directionFar);
      for(var k=0u;k<4u;k++){atomicStore(&trace_audit[ab+2u+k],ar0[k]);atomicStore(&trace_audit[ab+6u+k],ar1[k]);}
      atomicStore(&trace_audit[ab+10u],raw_vis_dist[pixel_idx]);atomicStore(&trace_audit[ab+11u],0xffffffffu);
      `:""}`
      }
    }
  }

  ${
    isSmrt
      ? `${
          primarySmrt && !certPixelAudit
            ? `workgroupBarrier();`
            : `if ((flags & SUN_FLAG_DISABLE_TILE_EVIDENCE) == 0u) {
    wg_r_packed[lid] = th_cert_packed;
    wg_r_bounds[lid] = vec4f(th_min_blk, -th_max_blk, th_min_rz, -th_max_rz);
    workgroupBarrier();
    for (var s = 32u; s > 0u; s >>= 1u) {
      if (lid < s) {
        wg_r_packed[lid] |= wg_r_packed[lid + s];
        wg_r_bounds[lid] = min(wg_r_bounds[lid], wg_r_bounds[lid + s]);
      }
      workgroupBarrier();
    }
  } else {
    workgroupBarrier();
  }`
        }
  if (lid == 0u) {
    let tiles_x = (dims.x + 7u) >> 3u;
    let tidx = wg_id.y * tiles_x + wg_id.x;
    let max_tiles = sun_params.flags_frame.z;
    let cb_receipt=atomicLoad(&wg_tile_needs_cwbvh);
    let has_approx=(cb_receipt&4u)!=0u;
    let has_approx_trans=(cb_receipt&8u)!=0u;
    ${typedLanes?`// Publish both disjoint lane masks before the exact dispatches. The
    // halo pass may independently append either previously absent route.
    // Each route owns at most one tile entry; each pixel one producer.
    let cb_mask=cb_receipt&3u;
    let route_base=SUN_ACTIVE_HEADER_WORDS+2u*max_tiles+4u*tidx;
    if(tidx<max_tiles&&route_base+3u<arrayLength(&active_tiles)){
      for(var i=0u;i<4u;i++){atomicStore(&active_tiles[route_base+i],atomicLoad(&wg_sun_lane_masks[i]));}
    }`:`// An existing opaque list entry must also be able to resolve any later
    // promoted glass lane. A tile is still appended only once.
    let cb_mask = (cb_receipt&3u)|select(0u,2u,(cb_receipt&3u)!=0u&&has_approx_trans);`}
    let raw_vf_flags = atomicLoad(&wg_tile_vis_flags);
    var out_vf = 3u;
    if (cb_mask != 0u) {
      let packed = (wg_id.x & 0xffffu) | ((wg_id.y & 0xffffu) << 16u);
      if ((cb_mask & 2u) != 0u) {
        let trans_slot = sun_compact_append_slot(&active_tiles, &tile_indirect, 1u, 4u, SUN_ACTIVE_HEADER_WORDS + max_tiles, max_tiles, sun_params.dispatch_limits.x, packed);
        if (trans_slot < max_tiles && (trans_slot & 3u) == 0u) {
          sun_indirect_bump_group(&tile_indirect, 8u, trans_slot >> 2u, sun_params.dispatch_limits.x);
        }
      } ${typedLanes?"if ((cb_mask&1u)!=0u)":"else"} {
        sun_compact_append(&active_tiles, &tile_indirect, 0u, 0u, SUN_ACTIVE_HEADER_WORDS, max_tiles, sun_params.dispatch_limits.x, packed);
      }
      if (tidx < max_tiles) {
        out_vf = 3u;
      }
    } else if (tidx < max_tiles) {
      let vf = raw_vf_flags & 3u;
      out_vf = select(3u, vf, vf != 0u);
    }
    ${
      primarySmrt && !certPixelAudit
        ? `if (tidx < max_tiles) {
      let any_surf = (raw_vf_flags & 16u) != 0u;
      let any_dyn = (raw_vf_flags & 32u) != 0u;
      let min_blk_d14 = sun_encode_d14(SUN_NO_HIT_DIST);
      if ((flags & SUN_FLAG_DISABLE_TILE_EVIDENCE) == 0u && tidx < arrayLength(&tile_evidence)) {
        let meta_bits =
          ((out_vf & 3u) << 2u) |
          ((SUN_CERT_REASON_BLOCKERS_AMBIGUOUS & 0xffu) << 4u) |
          select(0u, 1u << 20u, any_surf) |
          select(0u, 1u << 21u, cb_mask != 0u) |
          select(0u, 1u << 22u, any_dyn) |
          select(0u, 1u << 23u, (cb_mask & 2u) != 0u) |
          select(0u, 1u << 24u, (cb_receipt & 16u) != 0u) |
          select(0u, 1u << 25u, (cb_receipt & 32u) != 0u);
        tile_evidence[tidx] = SunShadowTileEvidence(meta_bits, SUN_NO_HIT_DIST, SUN_NO_HIT_DIST, 0.0);
        tile_flags[tidx] =
          (out_vf & 3u) |
          select(0u, 16u, any_surf) |
          select(0u, 32u, any_dyn) |
          select(0u, 64u, (cb_mask & 2u) != 0u) |
          select(0u, 128u, cb_mask != 0u) |
          ((min_blk_d14 & 0x3fffu) << 8u) |
          select(0u, 0x00400000u, has_approx) |
          select(0u, 0x00800000u, has_approx_trans)${typedLanes?"|select(0u,SUN_TILE_OPAQUE_WORK,(cb_mask&1u)!=0u)":""};
      } else {
        tile_flags[tidx] =
          (out_vf & 3u) |
          32u |
          select(0u, 64u, (cb_mask & 2u) != 0u) |
          select(0u, 128u, cb_mask != 0u)${typedLanes?"|select(0u,SUN_TILE_OPAQUE_WORK,(cb_mask&1u)!=0u)":""};
      }
    }`
        : `if ((flags & SUN_FLAG_DISABLE_TILE_EVIDENCE) == 0u && tidx < max_tiles && tidx < arrayLength(&tile_evidence)) {
      let p = wg_r_packed[0];
      let b = wg_r_bounds[0];
      let states = p & 0xffu;
      var reasons = (p >> 8u) & 0xffu;
      let clip_mask = p >> 16u;
      let any_surf = (states & 4u) != 0u;
      let any_sky = (states & 128u) != 0u;
      if (any_surf && any_sky) {
        reasons |= SUN_CERT_REASON_CROSS_LAYER;
      }
      let has_clip = clip_mask != 0u;
      let min_clip = select(0u, countTrailingZeros(clip_mask), has_clip);
      let max_clip = select(0u, 31u - countLeadingZeros(clip_mask), has_clip);
      if (any_surf && has_clip && min_clip < max_clip) {
        reasons |= SUN_CERT_REASON_CROSS_LAYER;
      }
      let rz_lo = b.z;
      let rz_hi = -b.w;
      let recv_span = select(0.0, max(0.0, rz_hi - rz_lo), any_surf && rz_hi >= rz_lo);
      if ((states & 3u) == 3u) {
        reasons |= SUN_CERT_REASON_MIXED_VIS;
      }
      var cert_state = SUN_CERT_UNKNOWN;
      if (reasons == 0u && (states & 8u) == 0u) {
        if ((states & 3u) == 1u) {
          cert_state = SUN_CERT_ALL_LIT;
        } else if ((states & 3u) == 2u) {
          cert_state = SUN_CERT_ALL_DARK;
        }
      }
      let min_blk = select(SUN_NO_HIT_DIST, b.x, any_surf);
      let max_blk = select(SUN_NO_HIT_DIST, -b.y, any_surf);
      let meta_bits =
        (cert_state & 3u) |
        ((out_vf & 3u) << 2u) |
        ((reasons & 0xffu) << 4u) |
        ((min_clip & 0xfu) << 12u) |
        ((max_clip & 0xfu) << 16u) |
        select(0u, 1u << 20u, any_surf) |
        select(0u, 1u << 21u, (states & 16u) != 0u) |
        select(0u, 1u << 22u, (states & 32u) != 0u) |
        select(0u, 1u << 23u, (states & 64u) != 0u)|select(0u,1u<<24u,(cb_receipt&16u)!=0u)|select(0u,1u<<25u,(cb_receipt&32u)!=0u);
      tile_evidence[tidx] = SunShadowTileEvidence(meta_bits, min_blk, max_blk, recv_span);
      // R2.12: pack verified certificate state, dynamic/trans cone bits, and d14 minBlockerM into
      // tile_flags Slice 0 (zero new storage bindings; TemporalAccum stays <= 8 storage buffers Core).
      let min_blk_d14 = sun_encode_d14(min_blk);
      tile_flags[tidx] =
        (out_vf & 3u) |
        ((cert_state & 3u) << 2u) |
        select(0u, 16u, any_surf) |
        select(0u, 32u, (states & 32u) != 0u) |
        select(0u, 64u, (cb_mask & 2u) != 0u) |
        select(0u, 128u, cb_mask != 0u) |
        ((min_blk_d14 & 0x3fffu) << 8u) |
        select(0u,0x00400000u,has_approx) |
        select(0u,0x00800000u,has_approx_trans)${typedLanes?"|select(0u,SUN_TILE_OPAQUE_WORK,(cb_mask&1u)!=0u)":""};
    } else if (tidx < max_tiles) {
      tile_flags[tidx] =
        (out_vf & 3u) |
        32u |
        select(0u, 64u, (cb_mask & 2u) != 0u) |
        select(0u, 128u, cb_mask != 0u)${typedLanes?"|select(0u,SUN_TILE_OPAQUE_WORK,(cb_mask&1u)!=0u)":""};
    }`
    }
  }`
      : ""
  }
}
`;
}

/** Visibility certificates do not prove the nearest blocker distance used by
 * SIGMA. Only 5x5 change support + 9x9 distance dilation consumes that distance
 * (the coarse pyramid sampling consumes visibility/depth, not its hit field).
 * One 8-pixel tile halo around a non-ALL_DARK tile therefore covers every
 * potentially consumed certified-dark distance. A hard interior cannot affect
 * that local footprint. Reuse the existing raw sign receipt and compact lists;
 * no extra full-resolution allocation, binding on consumers, or submit. */
export function sunShadowDistanceHaloWgsl(audit=false,typedLanes=false):string {
  return /* wgsl */ `
${SUN_SHADOW_V2_COMMON_WGSL}
${SUN_SHADOW_COMPACT_LIST_WGSL}
@group(0) @binding(0) var<uniform> sun_params:SunShadowV2Params;
@group(0) @binding(1) var<storage,read_write> raw:array<u32>;
@group(0) @binding(2) var<storage,read_write> tile_flags:array<atomic<u32>>;
@group(0) @binding(3) var<storage,read_write> active_tiles:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read_write> tile_indirect:array<atomic<u32>>;
@group(0) @binding(5) var<storage,read_write> evidence:array<atomic<u32>>;
${audit?"@group(0) @binding(6) var<storage,read_write> trace_audit:array<atomic<u32>>;":""}
var<workgroup> promote:u32;
var<workgroup> changed:atomic<u32>;
@compute @workgroup_size(8,8) fn main(@builtin(workgroup_id) g:vec3u,@builtin(local_invocation_index) lid:u32){
  // screen_params.xy contain the exact internal width/height from the common owner.
  let dims=vec2u(sun_params.screen_params.xy);
  let grid=(dims+vec2u(7u))>>vec2u(3u);
  let tile=g.y*grid.x+g.x;
  let max_tiles=sun_params.flags_frame.z;
  if(tile>=max_tiles){return;}
  if(lid==0u){
    let tf=atomicLoad(&tile_flags[tile]);var neighbor_mask=0u;
    if((tf&0x00400000u)!=0u){
      for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){
        let p=clamp(vec2i(g.xy)+vec2i(x,y),vec2i(0),vec2i(grid)-1);
        let word=atomicLoad(&tile_flags[u32(p.y)*grid.x+u32(p.x)]);
        if(((word>>2u)&3u)!=SUN_CERT_ALL_DARK){neighbor_mask|=1u<<u32((y+1)*3+x+1);}
      }}
    }
    promote=neighbor_mask;atomicStore(&changed,0u);
  }
  let neighbor_mask=workgroupUniformLoad(&promote);
  if(neighbor_mask==0u){return;}
  let x=lid&7u;let y=lid>>3u;
  let pixel=g.xy*8u+vec2u(x,y);
  // Radius 4 nearest-distance dilation can affect a filtered pixel only when
  // radius 2 of that pixel contains potentially nonblack history. Tighten the
  // conservative tile halo to its actual Chebyshev radius-6 support.
  let x_mask=2u|select(0u,1u,x<=5u)|select(0u,4u,x>=2u);
  let support=(x_mask<<3u)|select(0u,x_mask,y<=5u)|select(0u,x_mask<<6u,y>=2u);
  if(all(pixel<dims)&&(neighbor_mask&support)!=0u){
    let i=pixel.y*dims.x+pixel.x;let word=raw[i];
    // Bit15 with completed black means distance provenance; with pending it
    // remains the existing VSM-invalid receipt. Convert exactly this proved
    // lane to real near-query pending, clearing the provenance tag.
    if((word&0x8000ffffu)==SUN_RAW_VSM_UNQUALIFIED){
      raw[i]=(word&~SUN_RAW_VSM_UNQUALIFIED)|0x80000000u;
      ${typedLanes?`let offset=sun_typed_lane_offset(tile,max_tiles,lid,false);
      // A malformed/missing receipt fails closed (raw pending stays set).
      if(offset<arrayLength(&active_tiles)){
        let route=(atomicLoad(&active_tiles[offset])&(1u<<(lid&31u)))!=0u;
        atomicOr(&changed,select(1u,2u,route));
      }`:"atomicOr(&changed,1u);"}
      ${audit?`let ab=256u+i*12u; if(ab<arrayLength(&trace_audit)){atomicAnd(&trace_audit[ab],~(8u|256u));atomicOr(&trace_audit[ab],16u|128u|32768u);}`:""}
    }
  }
  workgroupBarrier();
  if(lid==0u&&atomicLoad(&changed)!=0u){
    let tf=atomicLoad(&tile_flags[tile]);
    ${typedLanes?`let routes=atomicLoad(&changed);
    let previous=atomicOr(&tile_flags[tile],128u|3u|select(0u,64u,(routes&2u)!=0u)|select(0u,SUN_TILE_OPAQUE_WORK,(routes&1u)!=0u));
    atomicOr(&evidence[tile*4u],1u<<21u);
    let packed=(g.x&0xffffu)|((g.y&0xffffu)<<16u);
    if((routes&2u)!=0u&&(previous&64u)==0u){sun_compact_append(&active_tiles,&tile_indirect,1u,4u,SUN_ACTIVE_HEADER_WORDS+max_tiles,max_tiles,sun_params.dispatch_limits.x,packed);}
    if((routes&1u)!=0u&&(previous&SUN_TILE_OPAQUE_WORK)==0u){sun_compact_append(&active_tiles,&tile_indirect,0u,0u,SUN_ACTIVE_HEADER_WORDS,max_tiles,sun_params.dispatch_limits.x,packed);}`:`let trans=(tf&0x00800000u)!=0u;
    let previous=atomicOr(&tile_flags[tile],128u|3u|select(0u,64u,trans));
    atomicOr(&evidence[tile*4u],1u<<21u);
    // A pre-existing opaque/transmissive tile already owns these promoted
    // lanes. Only a previously unqueued tile appends, so capacity is unchanged.
    if((previous&128u)==0u){
      let packed=(g.x&0xffffu)|((g.y&0xffffu)<<16u);
      if(trans){sun_compact_append(&active_tiles,&tile_indirect,1u,4u,SUN_ACTIVE_HEADER_WORDS+max_tiles,max_tiles,sun_params.dispatch_limits.x,packed);}
      else{sun_compact_append(&active_tiles,&tile_indirect,0u,0u,SUN_ACTIVE_HEADER_WORDS,max_tiles,sun_params.dispatch_limits.x,packed);}
    }`}
  }
}
`;
}

/**
 * Stage 2 (`SunShadow/Cwbvh8ActiveTiles`, WG 64 per uncertain 8x8 tile, indirect):
 * R2.11 unified lean zero-spill 1-SPP STBN stratified CWBVH-8 path (`<= 44 VGPR`, 0 B Turing spill):
 * - Deletes the wide dynamic-AABB fixed 4-SPP brute-force path.
 * - Executes strictly on tiles/pixels NOT proven deterministic by R2.10/R2.11 `TileEvidence`.
 * - Compile-time specialized on `transmissive`, `hasRt2`, `hasAlphaOmm`, and cold `traceAudit` (0 B/0 ops when false).
 */
export function sunShadowCwbvh8ActiveTilesWgsl(
  transmissive: boolean,
  hasRt2 = true,
  hasAlphaOmm = true,
  traceAudit = false,
  alphaBatch = false,
  independentSource=false,
  tileCandidates=false,withWpo=false,partial=false,leanOpaque=false,typedLanes=false
): string {
  if(tileCandidates&&(transmissive||alphaBatch))throw Error("Sun tile candidates only supports exact nontransmissive scene route");
  const tintBinding = transmissive
    ? `@group(0) @binding(6) var<storage, read_write> raw_tint_out: array<u32>;`
    : "";
  const auditBinding = traceAudit
    ? `@group(0) @binding(7) var<storage, read_write> trace_audit: array<atomic<u32>>;`
    : "";
  const tintWrite = transmissive
    ? `raw_tint_out[pixel_idx] = pack4x8unorm(vec4f(clamp(final_tint, vec3f(0.0), vec3f(1.0)), 1.0));`
    : "";
  const rayMaskExpr = transmissive
    ? `${GI_CWBVH8_MASK_OPAQUE | GI_CWBVH8_MASK_ALPHA_OMM | GI_CWBVH8_MASK_TRANSPARENT_TINT}u`
    : `${GI_CWBVH8_MASK_OPAQUE | GI_CWBVH8_MASK_ALPHA_OMM}u`;

  const rt2ReadWgsl = hasRt2
    ? /* wgsl */ `
  let rt2_xy = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  let rt2_y = rt2_xy.y;
  let is_translucent = (rt2_y & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u;
  let geometry_normal = deferred_unpack_oct8((rt2_y >> 8u) & 0xffffu);
  let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2_xy.x));
`
    : /* wgsl */ `
  let is_translucent = false;
  let geometry_normal = sun_reconstruct_normal_2tap(pixel, dims, position, cam_pos, contact_depth, settings.inverse_view_projection);
  let mapped_normal = geometry_normal;
`;

  const auditRecordWgsl = traceAudit
    ? /* wgsl */ `
  atomicAdd(&trace_audit[1], 1u);
  atomicAdd(&trace_audit[2], shi_audit_tlas);
  atomicAdd(&trace_audit[3], shi_audit_blas);
  atomicAdd(&trace_audit[4], shi_audit_tris);
  atomicAdd(&trace_audit[15], shi_audit_replays);
  atomicMax(&trace_audit[5], shi_audit_tris);
  atomicAdd(&trace_audit[${transmissive ? 7 : 6}], 1u);
  if (
    sun_params.jitter_contact_params.w <= 1.5 ||
    ((flags & SUN_FLAG_HAS_MOVING_INSTANCES) != 0u && (flags & SUN_FLAG_MOVING_BOUNDED) == 0u) ||
    ((flags & SUN_FLAG_MOVING_BOUNDED) != 0u && sun_ray_hits_moving_aabb(position, sun_dir, ray_t_max, flags))
  ) {
    atomicAdd(&trace_audit[8], 1u);
  }
  let hist_bin = select(200u + min((shi_audit_tris - 200u) >> 4u, 39u), shi_audit_tris, shi_audit_tris < 200u);
  atomicAdd(&trace_audit[16u + hist_bin], 1u);`
    : "";

  const stage2PrepareBody = /* wgsl */ `
  let dims = settings.dimensions.xy;
  if (any(pixel >= dims)) {
    return;
  }
  let pixel_idx = pixel.y * dims.x + pixel.x;
  let raw_word_init = raw_vis_dist[pixel_idx];
  if ((raw_word_init & 0x80000000u) == 0u) {
    ${transmissive ? "raw_tint_out[pixel_idx] = 0xffffffffu;" : ""}
    return;
  }
  let vsm_pending_init = sun_raw_vsm_unqualified(raw_word_init);
  ${typedLanes?`let route_tile=(pixel.y>>3u)*((dims.x+7u)>>3u)+(pixel.x>>3u);
  let route_lane=(pixel.x&7u)|((pixel.y&7u)<<3u);
  let route_offset=sun_typed_lane_offset(route_tile,sun_params.flags_frame.z,route_lane,false);
  let support_offset=sun_typed_lane_offset(route_tile,sun_params.flags_frame.z,route_lane,true);
  if(support_offset>=arrayLength(&active_tiles)){return;}
  let route_bit=1u<<(route_lane&31u);
  let route_trans=(active_tiles[route_offset]&route_bit)!=0u;
  // In primarySmrt mode, cwbvhOpaqueEntry MUST resolve vsm_pending opaque occlusion even on
  // route_trans lanes so cwbvhTransEntry only receives vsm_certified_opaque rays (clipped mask=4u).
  if(${transmissive ? "!route_trans" : "route_trans && !(sun_params.dispatch_limits.z != 0u && vsm_pending_init)"}){
    ${transmissive?"raw_tint_out[pixel_idx]=0xffffffffu;":""}
    return;
  }
  let route_support=(active_tiles[support_offset]&route_bit)!=0u;`:""}
  ${traceAudit ? "atomicAdd(&trace_audit[0], 1u);if arrayLength(&trace_audit)>256u+pixel_idx*12u {atomicOr(&trace_audit[256u+pixel_idx*12u],32u);}" : ""}

  let reverse_z = textureLoad(contact_depth, vec2i(pixel), 0);
  let cam_pos = settings.camera_position_exposure.xyz;
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let cam_dist = length(position - cam_pos);
  ${rt2ReadWgsl}
  let view_dir = native_safe_normal(cam_pos - position, geometry_normal);
  let sun_face = select(geometry_normal, -geometry_normal, dot(geometry_normal, view_dir) < 0.0);
  let source_mapped=${independentSource && hasRt2 ? "sun_source_support_normal(pixel,mapped_normal,sun_params.sun_dir_tan.xyz)" : "mapped_normal"};
  let mapped_face = select(source_mapped, -source_mapped, dot(source_mapped, view_dir) < 0.0);

  let flags = sun_params.flags_frame.y;
  let wpo_near = (flags & SUN_FLAG_WPO) != 0u && cam_dist <= sun_params.range_params.w;
  let trans_needed=${typedLanes?"route_support":"(flags&SUN_FLAG_TRANSPARENT)!=0u&&sun_ray_hits_trans_aabb(position,sun_params.sun_dir_tan.xyz,max(sun_params.range_params.z,45.0),flags)"};
  if trans_needed&&(flags&SUN_FLAG_TRANSPARENT_PENDING)!=0u {return;}
  let vsm_pending=sun_raw_vsm_unqualified(raw_vis_dist[pixel_idx]);
  ${!transmissive ? "if (sun_params.dispatch_limits.z != 0u && (flags & SUN_FLAG_CERT_AUDIT_FORCE_TRACE) == 0u && trans_needed && !vsm_pending) { return; }" : ""}
  // A distant missing VSM value may share a tile with a near native request.
  // Do not reinterpret it as admitted near geometry. WPO needs its actual
  // current displaced raster; a rest-pose triangle trace is not equivalent.
  if vsm_pending && (cam_dist>sun_params.range_params.z || wpo_near || (flags&SUN_FLAG_CWBVH)==0u) { return; }
  let handoff_start = sun_params.range_params.y;
  let stbn = sun_stbn_2d(pixel, sun_params.flags_frame.x);
  if (sun_params.dispatch_limits.z==0u && cam_dist >= handoff_start && !vsm_pending && !trans_needed) {
    let blend = smoothstep(handoff_start, sun_params.range_params.z, cam_dist);
    if (stbn.y < blend) {
      let raw_word = raw_vis_dist[pixel_idx];
      raw_vis_dist[pixel_idx] = raw_word & 0x7fffffffu;
      ${traceAudit?"if arrayLength(&trace_audit)>256u+pixel_idx*12u {atomicOr(&trace_audit[256u+pixel_idx*12u],768u);}":""}
      ${transmissive ? "raw_tint_out[pixel_idx] = 0xffffffffu;" : ""}
      return;
    }
  }

  let sun_dir=sun_params.sun_dir_tan.xyz;
  let ray=sun_geometry_query_ray(position,sun_face,mapped_face,cam_dist,stbn,flags,${hasRt2?"true":"false"});
  let ray_dir=ray.directionFar.xyz;
  let ray_origin=ray.originNear.xyz;
  var ray_t_min=sun_params.range_params.x;
  var ray_t_max=ray.directionFar.w;
  let vsm_certified_opaque = ${transmissive ? "sun_params.dispatch_limits.z != 0u && !vsm_pending" : "false"};
  ${transmissive ? `if (vsm_certified_opaque && sun_params.trans_aabb_min.w >= 0.5) {
    let inv_rd = vec3f(
      select(1.0 / ray_dir.x, 1.0e12, abs(ray_dir.x) < 1.0e-8),
      select(1.0 / ray_dir.y, 1.0e12, abs(ray_dir.y) < 1.0e-8),
      select(1.0 / ray_dir.z, 1.0e12, abs(ray_dir.z) < 1.0e-8)
    );
    var t_enter = 3.4e38;
    var t_leave = -1.0;
    let box_cnt = min(bitcast<u32>(sun_params.trans_aabb_max.w), ${SUN_SHADOW_V2_MAX_TRANS_BOXES}u);
    if (box_cnt > 0u) {
      for (var bi = 0u; bi < box_cnt; bi++) {
        let tb0 = (sun_params.trans_boxes[bi * 2u].xyz - vec3f(0.05) - ray_origin) * inv_rd;
        let tb1 = (sun_params.trans_boxes[bi * 2u + 1u].xyz + vec3f(0.05) - ray_origin) * inv_rd;
        let be = max(max(min(tb0.x, tb1.x), min(tb0.y, tb1.y)), min(tb0.z, tb1.z));
        let bl = min(min(max(tb0.x, tb1.x), max(tb0.y, tb1.y)), max(tb0.z, tb1.z));
        if (be <= bl && bl >= ray_t_min && be <= ray_t_max) {
          t_enter = min(t_enter, be);
          t_leave = max(t_leave, bl);
        }
      }
    } else {
      let t0_b = (sun_params.trans_aabb_min.xyz - vec3f(0.05) - ray_origin) * inv_rd;
      let t1_b = (sun_params.trans_aabb_max.xyz + vec3f(0.05) - ray_origin) * inv_rd;
      t_enter = max(max(min(t0_b.x, t1_b.x), min(t0_b.y, t1_b.y)), min(t0_b.z, t1_b.z));
      t_leave = min(min(max(t0_b.x, t1_b.x), max(t0_b.y, t1_b.y)), max(t0_b.z, t1_b.z));
    }
    if (t_leave < ray_t_min || t_enter > ray_t_max || t_enter > t_leave) {
      raw_vis_dist[pixel_idx] = raw_vis_dist[pixel_idx] & 0x7fffffffu;
      raw_tint_out[pixel_idx] = 0xffffffffu;
      return;
    }
    ray_t_min = max(ray_t_min, t_enter);
    ray_t_max = min(ray_t_max, t_leave);
  }` : ""}
  let base_ray_mask = ${
    transmissive && !typedLanes
      ? `select(${GI_CWBVH8_MASK_OPAQUE | GI_CWBVH8_MASK_ALPHA_OMM}u, ${rayMaskExpr}, sun_ray_hits_trans_aabb(ray_origin, ray_dir, ray_t_max, flags))`
      : rayMaskExpr
  };
  let eff_ray_mask = ${transmissive ? `select(base_ray_mask, ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u, vsm_certified_opaque)` : "base_ray_mask"};
`;
  const ordinaryGroup = /* wgsl */ `
  let local_idx = sun_compact_group_index(wg_id, wg_count);
  let compact_idx = local_idx ${alphaBatch ? "+ alpha_chunk.w" : ""};
  ${alphaBatch ? "if (local_idx >= sun_params.dispatch_limits.y) { return; }" : ""}
  let eligible = active_tiles[${transmissive ? "1u" : "0u"}];
  let max_tiles = sun_params.flags_frame.z;
  if (eligible > max_tiles || compact_idx >= eligible) { return; }
  let tile_idx_in = SUN_ACTIVE_HEADER_WORDS + ${transmissive ? "max_tiles + compact_idx" : "compact_idx"};
  if (tile_idx_in >= arrayLength(&active_tiles)) { return; }
  let packed_tile = active_tiles[tile_idx_in];
`;
  const candidateGroup = /* wgsl */ `
  if(lid==0u){
    sun_candidate_tile=0xffffffffu;
    let index=sun_compact_group_index(wg_id,wg_count);
    let eligible=active_tiles[0u];let cap=sun_params.flags_frame.z;
    if(eligible<=cap&&index<eligible&&SUN_ACTIVE_HEADER_WORDS+index<arrayLength(&active_tiles)){
      sun_candidate_tile=active_tiles[SUN_ACTIVE_HEADER_WORDS+index];
    }
  }
  let packed_tile=workgroupUniformLoad(&sun_candidate_tile);
  if(packed_tile==0xffffffffu){return;}
`;
  const candidatePrepare = tileCandidates ? /* wgsl */ `
struct SunTilePrepared {
  trace:bool, pixelIdx:u32, position:vec3f, camDist:f32,
  sunFace:vec3f, isTranslucent:bool, flags:u32, wpoNear:bool,
  transNeeded:bool, ray:SunQueryRay, effRayMask:u32,
}
fn sun_tile_prepare(pixel:vec2u)->SunTilePrepared {
  var result:SunTilePrepared;
${stage2PrepareBody.replaceAll("return;","return result;")}
  return SunTilePrepared(true,pixel_idx,position,cam_dist,sun_face,is_translucent,flags,wpo_near,trans_needed,ray,eff_ray_mask);
}
` : "";
  const candidateMain = tileCandidates ? /* wgsl */ `
  let prepared=sun_tile_prepare(pixel);
  let candidateOrigin=prepared.ray.originNear.xyz+select(vec3f(0.0),-prepared.sunFace*select(0.0,0.015,prepared.isTranslucent),dot(prepared.ray.directionFar.xyz,prepared.sunFace)<0.0);
  let useTileCandidates=shi_tile_collect(prepared.trace,candidateOrigin,prepared.ray.directionFar.xyz,
    sun_params.range_params.x,prepared.ray.directionFar.w,sun_params.sun_dir_tan.xyz,lid,${rayMaskExpr});
  ${traceAudit?"if(lid==0u){atomicAdd(&trace_audit[2],shi_tile_visits);}":""}
  if(!prepared.trace){return;}
  let pixel_idx=prepared.pixelIdx;let position=prepared.position;let cam_dist=prepared.camDist;
  let sun_face=prepared.sunFace;let is_translucent=prepared.isTranslucent;let flags=prepared.flags;
  let wpo_near=prepared.wpoNear;let trans_needed=prepared.transNeeded;let ray=prepared.ray;
  let sun_dir=sun_params.sun_dir_tan.xyz;
  let ray_dir=prepared.ray.directionFar.xyz;let ray_origin=prepared.ray.originNear.xyz;var ray_t_min=sun_params.range_params.x;let ray_t_max=prepared.ray.directionFar.w;
  let eff_ray_mask=prepared.effRayMask;
` : "";
  return giMissingLeafFeedbackWgsl(/* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SUN_SHADOW_V2_COMMON_WGSL}
${SUN_SHADOW_COMPACT_LIST_WGSL}
${hasRt2 ? "" : SUN_SHADOW_NORMAL_2TAP_WGSL}
${giCwbvh8ShadowInlineWgsl(transmissive, 64, 1, true, true, true, hasAlphaOmm, traceAudit, undefined, false,tileCandidates,withWpo,leanOpaque,false,1,partial)}
${alphaBatch ? giInlineShadowAlphaAppendWgsl(0,8,9) : ""}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
${hasRt2 ? "@group(0) @binding(1) var deferred_rt2: texture_2d<u32>;" : ""}
${independentSource && hasRt2 ? SUN_INDEPENDENT_SOURCE_SUPPORT_WGSL : ""}
@group(0) @binding(2) var contact_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> sun_params: SunShadowV2Params;
${SUN_SHADOW_PARAMS_QUERY_WGSL}
@group(0) @binding(4) var<storage, read> active_tiles: array<u32>;
@group(0) @binding(5) var<storage, read_write> raw_vis_dist: array<u32>;
${tintBinding}
${auditBinding}
${alphaBatch ? "@group(0) @binding(10) var<uniform> alpha_chunk: vec4u;" : ""}
${candidatePrepare}
${tileCandidates?"var<workgroup> sun_candidate_tile:u32;":""}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(num_workgroups) wg_count: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  ${tileCandidates ? candidateGroup : ordinaryGroup}
  let pixel = vec2u((packed_tile & 0xffffu) * 8u + (lid & 7u), (packed_tile >> 16u) * 8u + (lid >> 3u));
  ${tileCandidates?candidateMain:stage2PrepareBody}
  let tr = sh_trace_shadow_ray(
    ray_origin,
    ray_dir,
    ray_t_min,
    ray_t_max,
    sun_face,
    select(0.0, 0.015, is_translucent),
    eff_ray_mask,
    lid${tileCandidates?",useTileCandidates":""}
  );
  ${auditRecordWgsl}
  ${traceAudit?`
  let ab=256u+pixel_idx*12u;
  if arrayLength(&trace_audit)>ab+11u{
    atomicOr(&trace_audit[ab],64u|select(256u,128u,tr.w<0.0)${tileCandidates?"|select(0u,65536u,useTileCandidates)":""});
    let actual_origin=ray_origin+select(vec3f(0.0),-sun_face*select(0.0,0.015,is_translucent),dot(ray_dir,sun_face)<0.0);
    let ar0=bitcast<vec4u>(vec4f(actual_origin,ray.originNear.w));
    let ar1=bitcast<vec4u>(ray.directionFar);
    for(var k=0u;k<4u;k++){atomicStore(&trace_audit[ab+2u+k],ar0[k]);atomicStore(&trace_audit[ab+6u+k],ar1[k]);}
  }
  `:""}

  if (tr.w < 0.0) {
    // Raw pending bit survives until actual same-frame Native coverage has resolved.
    ${traceAudit ? "atomicAdd(&trace_audit[9],1u); if tr.w == -1.0 { atomicAdd(&trace_audit[13],1u); }" : ""}
    ${alphaBatch ? `
    if shi_alpha_pending(tr) {
      let exactOrigin = ray_origin + select(vec3f(0.0), -sun_face * select(0.0, 0.015, is_translucent), dot(ray_dir,sun_face) < 0.0);
      let knownAlphaDist = -tr.w - 2.0;
      let alphaFar = select(min(ray_t_max, knownAlphaDist), ray_t_max, knownAlphaDist >= SUN_NO_HIT_DIST);
      let alphaNear = max(sun_params.range_params.x, select(sun_params.range_params.x, shi_first_alpha_t * 0.9999 - 1.0e-4, shi_first_alpha_t < 1.0e30));
      let keep_trans_bit = ${!transmissive ? "select(0u, 0x40000000u, sun_params.dispatch_limits.z != 0u && (flags & SUN_FLAG_CERT_AUDIT_FORCE_TRACE) == 0u && trans_needed && (flags & SUN_FLAG_TRANSPARENT_PENDING) == 0u)" : "0u"};
      let admitted = shi_append_alpha(tr, exactOrigin, ray_dir, alphaNear, alphaFar, ${GI_CWBVH8_MASK_ALPHA_OMM}u, ${!transmissive ? "true" : "false"},
        pixel_idx | keep_trans_bit | select(0u, 0x80000000u, sun_params.dispatch_limits.z==0u&&(wpo_near||(trans_needed&&cam_dist>=sun_params.range_params.y))));
      ${traceAudit ? "if admitted { atomicAdd(&trace_audit[10],1u);if arrayLength(&trace_audit)>256u+pixel_idx*12u {atomicOr(&trace_audit[256u+pixel_idx*12u],8192u);} } else { atomicAdd(&trace_audit[14],1u); }" : "_ = admitted;"}
    }` : ""}
    return;
  }

  let cwbvh_luma = max(tr.x, max(tr.y, tr.z));
  var final_vis = cwbvh_luma;
  var final_dist = tr.w;
  ${transmissive ? "var final_tint = select(vec3f(1.0), tr.xyz / max(cwbvh_luma, 1.0e-4), cwbvh_luma > 1.0e-4);" : ""}

  if (vsm_certified_opaque) {
    final_vis *= sun_unpack_raw_vis(raw_vis_dist[pixel_idx]);
  } else if (sun_params.dispatch_limits.z==0u&&(wpo_near||(trans_needed&&cam_dist>=sun_params.range_params.y))) {
    let raw_word = raw_vis_dist[pixel_idx];
    let vsm_vis = sun_unpack_raw_vis(raw_word);
    if (vsm_vis < final_vis) {
      final_vis = vsm_vis;
      final_dist = min(final_dist, sun_unpack_raw_dist(raw_word));
    }
  }

  let keep_pending_for_trans = ${!transmissive ? "sun_params.dispatch_limits.z != 0u && (flags & SUN_FLAG_CERT_AUDIT_FORCE_TRACE) == 0u && trans_needed && (flags & SUN_FLAG_TRANSPARENT_PENDING) == 0u && final_vis > 0.001" : "false"};
  raw_vis_dist[pixel_idx] = sun_pack_raw(final_vis, final_dist, keep_pending_for_trans);
  ${tintWrite}
  ${traceAudit&&transmissive?"if arrayLength(&trace_audit)>256u+pixel_idx*12u+11u {atomicStore(&trace_audit[256u+pixel_idx*12u+11u],pack4x8unorm(vec4f(clamp(final_tint,vec3f(0.0),vec3f(1.0)),1.0)));}":""}
}
`,partial);
}

/** Derive bounded alpha-admitted chunks from the actual GPU compact lists.
 * Each record is both a valid 3D indirect argument and an immutable chunk base. */
export function sunShadowAlphaPartitionWgsl(strideWords: number): string {
  return /* wgsl */ `
${SUN_SHADOW_V2_COMMON_WGSL}
@group(0) @binding(0) var<storage,read> active_tiles:array<u32>;
@group(0) @binding(1) var<storage,read_write> args:array<u32>;
@group(0) @binding(2) var<uniform> sun_params:SunShadowV2Params;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid:vec3u) {
  let cap = sun_params.dispatch_limits.y;
  if cap == 0u { return; }
  let tiles = sun_params.flags_frame.z;
  let chunks = (tiles + cap - 1u) / cap;
  if gid.x >= chunks * 2u { return; }
  let kind = gid.x / chunks;
  let first = (gid.x % chunks) * cap;
  let eligible = active_tiles[kind];
  var n = 0u;
  if eligible <= tiles && eligible > first { n = min(cap, eligible - first); }
  let limit = sun_params.dispatch_limits.x;
  let x = min(n,limit);
  let y = min(max(1u,(n+max(x,1u)-1u)/max(x,1u)),limit);
  let z = max(1u,(n+max(x*y,1u)-1u)/max(x*y,1u));
  let dst=gid.x*${strideWords}u;
  args[dst]=x; args[dst+1u]=y; args[dst+2u]=z; args[dst+3u]=first;
  if (${strideWords}u >= 8u) {
    args[dst+4u]=select(0u,1u,n>0u); args[dst+5u]=1u; args[dst+6u]=1u; args[dst+7u]=0u;
  }
}
`;
}

/** Writes only sparse destinations whose actual exact query completed. For a
 * transparent ray preserve its proved tint if Native finds no opaque blocker. */
export function sunShadowInlineAlphaResolveWgsl(transmissive: boolean, audit=false): string {
  return /* wgsl */ `
${SUN_SHADOW_V2_COMMON_WGSL}
${giInlineShadowAlphaReadWgsl(1,0,1,2)}
@group(0) @binding(0) var<storage,read_write> raw_vis_dist:array<u32>;
${transmissive ? "@group(0) @binding(1) var<storage,read_write> raw_tint:array<u32>;" : ""}
${audit ? "@group(0) @binding(2) var<storage,read_write> trace_audit:array<atomic<u32>>;" : ""}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid:vec3u) {
  if gid.x >= shi_alpha_count.w { return; }
  let dst=shi_alpha_resolve_id(gid.x);
  let pixel=dst & 0x3fffffffu;
  if pixel>=arrayLength(&raw_vis_dist) { return; }
  let value=shi_alpha_resolve_value(gid.x);
  if value.w < 0.0 { ${audit ? "atomicAdd(&trace_audit[12],1u);" : ""} return; }
  ${audit ? "atomicAdd(&trace_audit[11],1u);if arrayLength(&trace_audit)>256u+pixel*12u {atomicOr(&trace_audit[256u+pixel*12u],256u);}" : ""}
  let luma=max(value.x,max(value.y,value.z));
  var vis=luma;
  var dist=value.w;
  if (dst & 0x80000000u) != 0u {
    let raw=raw_vis_dist[pixel];
    if sun_unpack_raw_vis(raw)<vis {
      vis=sun_unpack_raw_vis(raw); dist=min(dist,sun_unpack_raw_dist(raw));
    }
  }
  let keep_trans=${!transmissive ? "(dst & 0x40000000u) != 0u && vis > 0.001" : "false"};
  raw_vis_dist[pixel] = sun_pack_raw(vis,dist,keep_trans);
  ${transmissive ? "let tint=select(vec3f(1.0),value.rgb/max(luma,1e-4),luma>1e-4); raw_tint[pixel]=pack4x8unorm(vec4f(tint,1.0));": ""}
  ${audit&&transmissive?"if arrayLength(&trace_audit)>256u+pixel*12u+11u {atomicStore(&trace_audit[256u+pixel*12u+11u],raw_tint[pixel]);}":""}
}
`;
}

/**
 * Stage 3A (`SunShadow/TemporalAccum`, WG 8x8):
 * Compile-time specialized on `(transmissive, hasMovingInstances)`:
 *   - Static-instance frames (`hasMovingInstances == false`): omits `curr_identity`, `prev_identity`,
 *     `source_instances`, and `mat4x4f` instance reprojection (`<= 28 VGPR`, 2x Turing occupancy!).
 *   - Moving-instance frames (`hasMovingInstances == true`): full per-pixel rigid-body motion
 *     reprojection + identity mismatch rejection + symmetric 3x3 neighborhood moment clamp.
 */
export function sunShadowTemporalAccumWgsl(
  transmissive: boolean,
  hasMovingInstances = true,
  revertM2fEdge = false
): string {
  const tintBindings = transmissive
    ? /* wgsl */ `
@group(0) @binding(8) var<storage, read> raw_tint_in: array<u32>;
@group(0) @binding(9) var<storage, read> prev_tint_in: array<u32>;
@group(0) @binding(10) var<storage, read_write> curr_tint_out: array<u32>;
`
    : "";

  const movingBindings = hasMovingInstances
    ? /* wgsl */ `
@group(0) @binding(11) var curr_identity: texture_2d<u32>;
@group(0) @binding(12) var prev_identity: texture_2d<u32>;
@group(0) @binding(13) var<storage, read> source_instances: array<EEngineInstanceRecord>;
`
    : "";

  const movingReprojBlock = hasMovingInstances
    ? /* wgsl */ `
        // Camera motion can reveal a different receiver with nearly identical
        // depth. Identity is independent of the scene's rigid motion flag.
        let curr_id = textureLoad(curr_identity, vec2i(pixel), 0).x;
        let check_id = curr_id != 0u;
        var is_moving_body = false;
        if (has_moving_inst) {
          if (curr_id >= 1u && curr_id < ${NATIVE_TEMPORAL_GROUND_COVER_SENTINEL}u) {
            let slot = curr_id - 1u;
            if (slot < arrayLength(&source_instances)) {
              let p0 = source_instances[slot].previous_from_current_affine_0;
              let p1 = source_instances[slot].previous_from_current_affine_1;
              let p2 = source_instances[slot].previous_from_current_affine_2;
              let is_ident =
                all(p0 == vec4f(1.0, 0.0, 0.0, 0.0)) &&
                all(p1 == vec4f(0.0, 1.0, 0.0, 0.0)) &&
                all(p2 == vec4f(0.0, 0.0, 1.0, 0.0));
              if (!is_ident) {
                is_moving_body = true;
                if ((source_instances[slot].motion_flags & ${GPU_INSTANCE_FLAGS.MotionInvalid}u) != 0u) {
                  expected_z = 0.0;
                } else {
                  let world_pos = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
                  let prev_from_curr = mat4x4f(
                    vec4f(p0.xyz, 0.0),
                    vec4f(p1.xyz, 0.0),
                    vec4f(p2.xyz, 0.0),
                    vec4f(p0.w, p1.w, p2.w, 1.0)
                  );
                  let prev_world = (prev_from_curr * vec4f(world_pos, 1.0)).xyz;
                  let prev_view_pos = seed_view.previous_view * vec4f(prev_world, 1.0);
                  clip = seed_view.previous_projection * prev_view_pos;
                  expected_z = max(-prev_view_pos.z, 0.0);
                }
              }
            }
          }
        }
`
    : "        let is_moving_body = false;";

  const idCheckStaticTap = hasMovingInstances
    ? `if (check_id) {
                sample_ok = textureLoad(prev_identity, prev_px, 0).x == curr_id;
              }`
    : "";
  const idCheckBilinearTap = hasMovingInstances
    ? `if (check_id) {
                  d_ok = textureLoad(prev_identity, tp, 0).x == curr_id;
                }`
    : "";

  const tintAccum = transmissive
    ? /* wgsl */ `
  let raw_t_word = select(0u, raw_tint_in[pixel_idx], tile_has_raw_tint);
  let raw_t = select(vec3f(1.0), unpack4x8unorm(raw_t_word).rgb, raw_t_word != 0u);
  acc_t = select(raw_t, mix(prev_tint_accum, raw_t, alpha), reproj_ok);
  if (any(acc_t < vec3f(0.996))) {
    atomicStore(&wg_out_has_tint, 1u);
  }
`
    : "";

  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${hasMovingInstances ? DEFERRED_RECONSTRUCT_POSITION_WGSL : ""}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${hasMovingInstances ? GPU_INSTANCE_RECORD_WGSL : ""}
${SUN_SHADOW_V2_COMMON_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var contact_depth: texture_depth_2d;
@group(0) @binding(2) var prev_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> sun_params: SunShadowV2Params;
${SUN_SHADOW_PARAMS_QUERY_WGSL}
@group(0) @binding(4) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(5) var<storage, read> raw_vis_dist: array<u32>;
@group(0) @binding(6) var<storage, read> prev_history: array<u32>;
@group(0) @binding(7) var<storage, read_write> curr_history: array<u32>;
${tintBindings}
${movingBindings}
@group(0) @binding(14) var<storage, read_write> tile_flags: array<u32>;

${revertM2fEdge ? `var<workgroup> wg_raw_vis: array<f32, 100>;
var<workgroup> wg_raw_linz: array<f32, 100>;
var<workgroup> wg_need_clamp_a: atomic<u32>;
var<workgroup> wg_need_clamp_u: u32;` : ""}
var<workgroup> wg_fast_mode: u32;
var<workgroup> wg_tile_s0: u32;
var<workgroup> wg_prev_tf: u32;
var<workgroup> wg_out_vis_flags: atomic<u32>;
${transmissive ? "var<workgroup> wg_out_has_tint: atomic<u32>;\nvar<workgroup> wg_out_has_tint_u: u32;" : ""}

fn sun_s0_hard_cls(w: u32) -> u32 {
  if ((w & 128u) != 0u) {
    return 0u;
  }
  let cs = (w >> 2u) & 3u;
  if (cs == 2u) {
    return 2u;
  }
  let no_trans = (w & 64u) == 0u;
  let is_sky = (w & 16u) == 0u && (w & 3u) == 1u;
  if (no_trans && (cs == 1u || is_sky)) {
    return 1u;
  }
  return 0u;
}

fn sun_s0_vf_hard_cls(w: u32) -> u32 {
  if ((w & (128u | 64u | 32u)) != 0u) {
    return 0u;
  }
  let vf = w & 3u;
  return select(0u, vf, vf == 1u || vf == 2u);
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) group_id: vec3u
) {
  let dims = settings.dimensions.xy;
  let flags = sun_params.flags_frame.y;
  let max_tiles = sun_params.flags_frame.z;
  let tiles_x = (dims.x + 7u) >> 3u;
  let tiles_y = (dims.y + 7u) >> 3u;
  let tile_idx = group_id.y * tiles_x + group_id.x;
  let ping = select(0u, 1u, (flags & SUN_FLAG_HIST_PING) != 0u);
  let prev_tbase = (1u + ping) * max_tiles;
  let curr_tbase = (2u - ping) * max_tiles;

  if (lid == 0u) {
    ${revertM2fEdge ? "atomicStore(&wg_need_clamp_a, 0u);" : ""}
    atomicStore(&wg_out_vis_flags, 0u);
    ${transmissive ? "atomicStore(&wg_out_has_tint, 0u);" : ""}
    var fast_mode = 0u;
    var s0_center = 32u;
    var prev_tf_c = 0u;
    if (tile_idx < max_tiles) {
      s0_center = tile_flags[tile_idx];
      prev_tf_c = select(0u, tile_flags[prev_tbase + tile_idx] & 3u, (flags & SUN_FLAG_TEMPORAL_VALID) != 0u);
      // R2.12: Certificate-driven hard-shadow direct write (works with moving casters, moving camera, and glass!).
      //   fast_mode == 1: certified ALL_LIT or pure sky (0 reads, instant 0-frame invalidation on occlusion flip).
      //   fast_mode == 2: 3x3-interior certified ALL_DARK (0 reads, no distance demand).
      //   fast_mode == 3: 1-tile ALL_DARK halo next to a penumbra tile (1 coalesced raw_vis_dist read to preserve
      //                   exact per-pixel blocker_dist for adjacent DilateAndPyr0 halo with 0 seams).
      if ((flags & (SUN_FLAG_DISABLE_TILE_EVIDENCE | SUN_FLAG_DISABLE_HARD_HISTORY_AUDIT)) == 0u) {
        let hc = sun_s0_hard_cls(s0_center);
        if (hc == 1u) {
          fast_mode = 1u;
        } else if (hc == 2u) {
          var all_dark_3x3 = true;
          let tx_i = i32(group_id.x);
          let ty_i = i32(group_id.y);
          let max_tx = i32(tiles_x) - 1;
          let max_ty = i32(tiles_y) - 1;
          for (var dy = -1; dy <= 1 && all_dark_3x3; dy++) {
            let ny = u32(clamp(ty_i + dy, 0, max_ty));
            for (var dx = -1; dx <= 1 && all_dark_3x3; dx++) {
              let nx = u32(clamp(tx_i + dx, 0, max_tx));
              let nidx = ny * tiles_x + nx;
              if (nidx >= max_tiles || sun_s0_hard_cls(tile_flags[nidx]) != 2u) {
                all_dark_3x3 = false;
              }
            }
          }
          fast_mode = select(3u, 2u, all_dark_3x3);
        } else if ((flags & SUN_FLAG_TEMPORAL_VALID) != 0u) {
          let vhc = sun_s0_vf_hard_cls(s0_center);
          if (vhc != 0u && prev_tf_c == vhc) {
            var uniform_3x3 = true;
            let tx_i = i32(group_id.x);
            let ty_i = i32(group_id.y);
            let max_tx = i32(tiles_x) - 1;
            let max_ty = i32(tiles_y) - 1;
            for (var dy = -1; dy <= 1 && uniform_3x3; dy++) {
              let ny = u32(clamp(ty_i + dy, 0, max_ty));
              for (var dx = -1; dx <= 1 && uniform_3x3; dx++) {
                let nx = u32(clamp(tx_i + dx, 0, max_tx));
                let nidx = ny * tiles_x + nx;
                if (nidx >= max_tiles || (tile_flags[prev_tbase + nidx] & 3u) != vhc) {
                  uniform_3x3 = false;
                } else if (vhc == 2u) {
                  let nw = tile_flags[nidx];
                  if (sun_s0_hard_cls(nw) != 2u && sun_s0_vf_hard_cls(nw) != 2u) {
                    uniform_3x3 = false;
                  }
                }
              }
            }
            if (uniform_3x3) {
              fast_mode = vhc;
            } else if (vhc == 2u) {
              // Dark tile bordering a penumbra tile: both current & previous frames are uniform 0.0,
              // so read 1 coalesced raw_vis_dist for exact blocker_dist and skip depth/history reprojection.
              fast_mode = 3u;
            }
          }
        }
      }
    }
    wg_fast_mode = fast_mode;
    wg_tile_s0 = s0_center;
    wg_prev_tf = prev_tf_c;
  }
  let fast_mode = workgroupUniformLoad(&wg_fast_mode);
  let center_s0 = workgroupUniformLoad(&wg_tile_s0);
  let prev_tf_c = workgroupUniformLoad(&wg_prev_tf);
  let in_bounds = all(id.xy < dims);
  if (fast_mode != 0u) {
    let is_lit = fast_mode == 1u;
    let expect_tf = select(2u, 1u, is_lit);
    let is_sky_tile = (center_s0 & 16u) == 0u;
    let is_dyn_tile = (center_s0 & 32u) != 0u;
    let use_max_n = !(is_sky_tile || is_dyn_tile || prev_tf_c != expect_tf);
    if (fast_mode == 3u) {
      if (in_bounds) {
        let max_n = max(sun_params.jitter_contact_params.w, 1.0);
        let n_out = select(1.0, max_n, use_max_n);
        let pidx = id.y * dims.x + id.x;
        let rw = raw_vis_dist[pidx];
        let d_px = select(max(sun_unpack_raw_dist(rw), 0.05), SUN_NO_HIT_DIST, (rw & SUN_RAW_VSM_UNQUALIFIED) != 0u);
        curr_history[pidx] = sun_pack_history(0.0, d_px, n_out);
      }
      if (lid == 0u && tile_idx < max_tiles) {
        tile_flags[curr_tbase + tile_idx] = 2u;
      }
    } else if (lid == 0u && tile_idx < max_tiles) {
      // Uniform ALL_LIT / 3x3-interior ALL_DARK: skip all 64 curr_history writes (-6..7 MB DRAM/frame!)
      // and publish bit 8u (UNIFORM_SKIP_HIST) + bit 16u (UNIFORM_MAX_NEFF) for zero-read synthesis.
      tile_flags[curr_tbase + tile_idx] = expect_tf | 8u | select(0u, 16u, use_max_n);
    }
    return;
  }

  let dims_i = vec2i(dims);
  let pixel = min(id.xy, max(dims, vec2u(1u)) - vec2u(1u));
  let pixel_idx = pixel.y * dims.x + pixel.x;
  let dyn_reproj = (flags & SUN_FLAG_DYNAMIC_REPROJ) != 0u;
  let revert_m2f_edge = (flags & SUN_FLAG_REVERT_M2F_EDGE) != 0u;
  let max_n_param = max(sun_params.jitter_contact_params.w, 1.0);
  let dyn_instant = !revert_m2f_edge && max_n_param <= 1.5;
  ${hasMovingInstances ? "let has_moving_inst = dyn_reproj && (flags & SUN_FLAG_HAS_MOVING_INSTANCES) != 0u;\n  let tile_any_dyn = (center_s0 & 32u) != 0u;" : ""}
  ${transmissive ? "let tile_has_raw_tint = (center_s0 & 64u) != 0u;\n  var acc_t = vec3f(1.0);" : ""}

  var valid_surf = false;
  var raw_vis = 1.0;
  var raw_dist = SUN_NO_HIT_DIST;
  var raw_distance_unproved=false;
  var reproj_ok = false;
  var prev_data = vec3f(1.0, SUN_NO_HIT_DIST, 0.0);
  ${transmissive ? "var prev_tint_accum = vec3f(1.0);" : ""}

  if (in_bounds) {
    let reverse_z = textureLoad(contact_depth, vec2i(pixel), 0);
    if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
      curr_history[pixel_idx] = sun_pack_history(1.0, SUN_NO_HIT_DIST, 1.0);
      atomicOr(&wg_out_vis_flags, 1u);
    } else {
      valid_surf = true;
      let raw_word = raw_vis_dist[pixel_idx];
      if ((raw_word & 0x80000000u) != 0u) {
        // No completed current sample: exclude it from history and prevent hard
        // tile short-circuit. The explicit zero-weight token survives to output.
        valid_surf = false;
        curr_history[pixel_idx] = sun_pack_history(0.0, SUN_NO_HIT_DIST, 0.0);
        atomicOr(&wg_out_vis_flags,3u);
      } else {
      raw_vis = sun_unpack_raw_vis(raw_word);
      raw_distance_unproved=(raw_word&SUN_RAW_VSM_UNQUALIFIED)!=0u;
      raw_dist=select(sun_unpack_raw_dist(raw_word),SUN_NO_HIT_DIST,raw_distance_unproved);
      prev_data = vec3f(raw_vis, raw_dist, 0.0);
      ${
        hasMovingInstances
          ? `var px_moving_cone = false;
      if (tile_any_dyn && !dyn_instant && !revert_m2f_edge && (flags & SUN_FLAG_MOVING_BOUNDED) != 0u) {
        let wpos_m = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
        px_moving_cone = sun_ray_hits_moving_aabb(
          wpos_m,
          sun_params.sun_dir_tan.xyz,
          select(sun_params.range_params.z,3.402823466e38,sun_params.dispatch_limits.z!=0u),
          flags
        );
      }
      let px_dyn_instant = dyn_instant || px_moving_cone;`
          : "let px_dyn_instant = dyn_instant;"
      }

      if (!px_dyn_instant && (flags & SUN_FLAG_TEMPORAL_VALID) != 0u && seed_view.control.z != 0u) {
        let has_prev_d = (flags & SUN_FLAG_HAS_PREV_DEPTH) != 0u;
        if ((flags & SUN_FLAG_STATIC_CAMERA) != 0u) {
          let prev_px = vec2i(pixel);
          var sample_ok = true;
          if (has_prev_d) {
            let prev_rz = textureLoad(prev_depth, prev_px, 0);
            sample_ok = prev_rz > 0.0 && prev_rz <= 1.0 && abs(prev_rz - reverse_z) / max(reverse_z, 1.0e-5) < 0.035;
          }
          if (sample_ok) {
            let ptf_s = select(0u, tile_flags[prev_tbase + tile_idx], tile_idx < max_tiles);
            if ((ptf_s & 8u) != 0u) {
              prev_data = vec3f(select(0.0, 1.0, (ptf_s & 3u) == 1u), SUN_NO_HIT_DIST, select(1.0, max_n_param, (ptf_s & 16u) != 0u));
              reproj_ok = true;
            } else {
              prev_data = sun_unpack_history(prev_history[pixel_idx]);
              reproj_ok = prev_data.z >= 0.25;
              ${
                transmissive
                  ? `if ((ptf_s & 4u) != 0u) {
                let ptw = prev_tint_in[pixel_idx];
                prev_tint_accum = select(vec3f(1.0), unpack4x8unorm(ptw).rgb, ptw != 0u);
              }`
                  : ""
              }
            }
          }
        } else {
        let dims_f = max(vec2f(dims), vec2f(1.0));
        let uv = (vec2f(pixel) + vec2f(0.5)) / dims_f;
        let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
        let ndc4 = vec4f(ndc, reverse_z, 1.0);
        let w_cv = dot(seed_view.curr_inv_proj_row3, ndc4);
        let inv_w = select(0.0, 1.0 / w_cv, abs(w_cv) > 1.0e-12);
        var clip = (seed_view.prev_clip_from_curr_ndc * ndc4) * inv_w;
        var expected_z = max(dot(seed_view.prev_neg_z_from_curr_ndc, ndc4) * inv_w, 0.0);
${movingReprojBlock}
        if (
          all(abs(clip) < vec4f(3.402823466e38)) &&
          clip.w > 1.0e-6 &&
          clip.z >= 0.0 &&
          clip.z <= clip.w &&
          expected_z > 0.0
        ) {
          let prev_uv = clip.xy / clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
          // Cancel Halton(2,3) projection jitter delta so static cameras map 1:1 to pixel with 0 drift & 0 blur!
          let prev_pos = prev_uv * dims_f + sun_params.jitter_contact_params.xy - vec2f(0.5);
          if (all(prev_pos >= vec2f(-0.5)) && all(prev_pos < dims_f - vec2f(0.5))) {
            let expected_rz = clip.z / clip.w;
            if (!is_moving_body && all(abs(prev_pos - vec2f(pixel)) < vec2f(0.02))) {
              let prev_px = vec2i(pixel);
              var sample_ok = true;
              ${idCheckStaticTap}
              if (sample_ok && has_prev_d) {
                let prev_rz = textureLoad(prev_depth, prev_px, 0);
                sample_ok = prev_rz > 0.0 && prev_rz <= 1.0 && abs(prev_rz - expected_rz) / max(expected_rz, 1.0e-5) < 0.035;
              }
              if (sample_ok) {
                let prev_idx = u32(prev_px.y) * dims.x + u32(prev_px.x);
                let p_tidx = (u32(prev_px.y) >> 3u) * tiles_x + (u32(prev_px.x) >> 3u);
                let ptf_m = select(0u, tile_flags[prev_tbase + p_tidx], p_tidx < max_tiles);
                if ((ptf_m & 8u) != 0u) {
                  prev_data = vec3f(select(0.0, 1.0, (ptf_m & 3u) == 1u), SUN_NO_HIT_DIST, select(1.0, max_n_param, (ptf_m & 16u) != 0u));
                  reproj_ok = true;
                } else {
                  prev_data = sun_unpack_history(prev_history[prev_idx]);
                  reproj_ok = prev_data.z >= 0.25;
                  ${
                    transmissive
                      ? `if ((ptf_m & 4u) != 0u) {
                    let ptw = prev_tint_in[prev_idx];
                    prev_tint_accum = select(vec3f(1.0), unpack4x8unorm(ptw).rgb, ptw != 0u);
                  }`
                      : ""
                  }
                }
              }
            } else {
              let base_px = vec2i(floor(prev_pos));
              let f = clamp(prev_pos - vec2f(base_px), vec2f(0.0), vec2f(1.0));
              var w_sum = 0.0;
              var vis_sum = 0.0;
              var neff_sum = 0.0;
              var dist_min = SUN_NO_HIT_DIST;
              ${transmissive ? "var t_sum = vec3f(0.0);" : ""}
              for (var k = 0u; k < 4u; k++) {
                let ox = i32(k & 1u);
                let oy = i32(k >> 1u);
                let tp = clamp(base_px + vec2i(ox, oy), vec2i(0), dims_i - vec2i(1));
                var d_ok = true;
                ${idCheckBilinearTap}
                if (d_ok && has_prev_d) {
                  let prz = textureLoad(prev_depth, tp, 0);
                  d_ok = prz > 0.0 && prz <= 1.0 && abs(prz - expected_rz) / max(expected_rz, 1.0e-5) < 0.035;
                }
                if (d_ok) {
                  let tidx = u32(tp.y) * dims.x + u32(tp.x);
                  let p_tidx = (u32(tp.y) >> 3u) * tiles_x + (u32(tp.x) >> 3u);
                  let ptf_b = select(0u, tile_flags[prev_tbase + p_tidx], p_tidx < max_tiles);
                  let pd = select(
                    sun_unpack_history(prev_history[tidx]),
                    vec3f(select(0.0, 1.0, (ptf_b & 3u) == 1u), SUN_NO_HIT_DIST, select(1.0, max_n_param, (ptf_b & 16u) != 0u)),
                    (ptf_b & 8u) != 0u
                  );
                  if (pd.z >= 0.25) {
                    let wk = select(1.0 - f.x, f.x, ox != 0) * select(1.0 - f.y, f.y, oy != 0);
                    w_sum += wk;
                    vis_sum += pd.x * wk;
                    neff_sum += pd.z * wk;
                    dist_min = min(dist_min, pd.y);
                    ${
                      transmissive
                        ? `if ((ptf_b & 4u) != 0u) {
                      let ptw = prev_tint_in[tidx];
                      t_sum += select(vec3f(1.0), unpack4x8unorm(ptw).rgb, ptw != 0u) * wk;
                    } else {
                      t_sum += vec3f(wk);
                    }`
                        : ""
                    }
                  }
                }
              }
              if (w_sum > 1.0e-4) {
                let inv_ws = 1.0 / w_sum;
                prev_data = vec3f(vis_sum * inv_ws, dist_min, neff_sum * inv_ws);
                reproj_ok = true;
                ${transmissive ? "prev_tint_accum = t_sum * inv_ws;" : ""}
              }
            }
          }
        }
        }
      }
      ${transmissive ? /* wgsl */ `// An actual optical publication is an event, not STBN noise.
      // Reject the old RGB only on affected transparent routes, including a
      // previous colored sample whose current ray has become white.
      if (reproj_ok && (flags & SUN_FLAG_OPTICS_CHANGED) != 0u &&
          (tile_has_raw_tint || any(prev_tint_accum < vec3f(0.996)))) {
        let current_t_word = select(0u, raw_tint_in[pixel_idx], tile_has_raw_tint);
        let current_t = select(vec3f(1.0), unpack4x8unorm(current_t_word).rgb, current_t_word != 0u);
        if (any(abs(current_t * raw_vis - prev_tint_accum * prev_data.x) > vec3f(1.0 / 255.0))) {
          reproj_ok = false;
        }
      }` : ""}
      // A wholly certified black tile may need exact distance on its edge,
      // but its proved current visibility must remain black immediately even
      // on the slow (distance-promoted) history path.
      if(reproj_ok&&((center_s0>>2u)&3u)==SUN_CERT_ALL_DARK&&raw_vis==0.0&&prev_data.x>0.0){reproj_ok=false;}
      ${revertM2fEdge ? `if (revert_m2f_edge && reproj_ok && dyn_reproj && abs(raw_vis - prev_data.x) > 0.04) {
        atomicStore(&wg_need_clamp_a, 1u);
      }` : ""}
      }
    }
  }
  ${
    revertM2fEdge
      ? `workgroupBarrier();
  if (lid == 0u) {
    wg_need_clamp_u = atomicLoad(&wg_need_clamp_a);
  }
  // Load 10x10 LDS halo ONLY on the ~5-10% of tiles with actual temporal discrepancy (shadow edges / moving occluders)!
  if (workgroupUniformLoad(&wg_need_clamp_u) != 0u) {
    let tile_origin = vec2i(group_id.xy * 8u) - vec2i(1);
    for (var idx = lid; idx < 100u; idx += 64u) {
      let lx = i32(idx % 10u);
      let ly = i32(idx / 10u);
      let sp = clamp(tile_origin + vec2i(lx, ly), vec2i(0), max(dims_i - vec2i(1), vec2i(0)));
      let srz = textureLoad(contact_depth, sp, 0);
      let halo_word = raw_vis_dist[u32(sp.y) * dims.x + u32(sp.x)];
      if (srz > 0.0 && srz <= 1.0 && (halo_word & 0x80000000u) == 0u) {
        wg_raw_linz[idx] = sun_view_z_from_rz(srz, settings.inverse_view_projection);
        wg_raw_vis[idx] = sun_unpack_raw_vis(halo_word);
      } else {
        wg_raw_linz[idx] = -1.0;
        wg_raw_vis[idx] = 1.0;
      }
    }
    workgroupBarrier();
  }`
      : ""
  }

  if (valid_surf) {
    var n_eff = 1.0;
    var alpha = 1.0;
    var mean_vis = raw_vis;
    var hit_dist = raw_dist;

    if (reproj_ok) {
      if (dyn_reproj) {
        let max_n = max_n_param;
        ${
          revertM2fEdge
            ? `if (!revert_m2f_edge || abs(raw_vis - prev_data.x) <= 0.04) {
          n_eff = min(prev_data.z + 1.0, max_n);
          alpha = 1.0 / max(n_eff, 1.0);
          mean_vis = mix(prev_data.x, raw_vis, alpha);
          if (raw_dist < SUN_NO_HIT_DIST * 0.5 && prev_data.y < SUN_NO_HIT_DIST * 0.5) {
            hit_dist = mix(prev_data.y, raw_dist, max(alpha, 0.35));
          } else if (raw_dist < SUN_NO_HIT_DIST * 0.5) {
            hit_dist = raw_dist;
          } else {
            hit_dist = prev_data.y;
          }
        } else {
          let cx = i32(local_id.x) + 1;
          let cy = i32(local_id.y) + 1;
          let cz = wg_raw_linz[u32(cy * 10 + cx)];
          let z_tol = max(0.05, 0.04 * cz);
          var v_min = raw_vis;
          var v_max = raw_vis;
          var m1 = 0.0;
          var m2 = 0.0;
          var cnt = 0.0;
          for (var dy = -1; dy <= 1; dy++) {
            let row = u32((cy + dy) * 10);
            for (var dx = -1; dx <= 1; dx++) {
              let nidx = row + u32(cx + dx);
              let nz = wg_raw_linz[nidx];
              if (nz > 0.0 && abs(nz - cz) <= z_tol) {
                let nv = wg_raw_vis[nidx];
                v_min = min(v_min, nv);
                v_max = max(v_max, nv);
                m1 += nv;
                m2 += nv * nv;
                cnt += 1.0;
              }
            }
          }
          let inv_cnt = 1.0 / max(cnt, 1.0);
          m1 *= inv_cnt;
          let sigma = sqrt(max(m2 * inv_cnt - m1 * m1, 0.0));
          let outside_support = prev_data.x < v_min - 0.05 || prev_data.x > v_max + 0.05;
          if (outside_support) {
            reproj_ok = false;
            n_eff = 1.0;
            alpha = 1.0;
            mean_vis = raw_vis;
            hit_dist = raw_dist;
          } else {
            let lo_c = max(v_min, m1 - 1.5 * sigma - 0.04);
            let hi_c = min(v_max, m1 + 1.5 * sigma + 0.04);
            let clamped_prev = clamp(prev_data.x, lo_c, hi_c);
            n_eff = min(prev_data.z + 1.0, max_n);
            alpha = 1.0 / max(n_eff, 1.0);
            mean_vis = mix(clamped_prev, raw_vis, alpha);
            if (raw_dist < SUN_NO_HIT_DIST * 0.5 && prev_data.y < SUN_NO_HIT_DIST * 0.5) {
              hit_dist = mix(prev_data.y, raw_dist, max(alpha, 0.35));
            } else if (raw_dist < SUN_NO_HIT_DIST * 0.5) {
              hit_dist = raw_dist;
            } else if (v_min > 0.95 && prev_data.x < 0.25) {
              hit_dist = SUN_NO_HIT_DIST;
            } else {
              hit_dist = prev_data.y;
            }
          }
        }`
            : `// M2f: unbiased linear running average without dead 10x10 LDS halo or extra barrier.
        n_eff = min(prev_data.z + 1.0, max_n);
        alpha = 1.0 / max(n_eff, 1.0);
        mean_vis = mix(prev_data.x, raw_vis, alpha);
        if (raw_dist < SUN_NO_HIT_DIST * 0.5 && prev_data.y < SUN_NO_HIT_DIST * 0.5) {
          hit_dist = mix(prev_data.y, raw_dist, max(alpha, 0.35));
        } else if (raw_dist < SUN_NO_HIT_DIST * 0.5) {
          hit_dist = raw_dist;
        } else {
          hit_dist = prev_data.y;
        }`
        }
      } else {
        let diff = abs(raw_vis - prev_data.x);
        let max_n = select(${SUN_SHADOW_V2_MAX_NEFF}, 1.5, diff > 0.55 && prev_data.z > 2.0);
        n_eff = min(prev_data.z + 1.0, max_n);
        alpha = 1.0 / max(n_eff, 1.0);
        mean_vis = mix(prev_data.x, raw_vis, alpha);
        if (raw_dist < SUN_NO_HIT_DIST * 0.5 && prev_data.y < SUN_NO_HIT_DIST * 0.5) {
          hit_dist = mix(prev_data.y, raw_dist, max(alpha, 0.25));
        } else if (raw_dist < SUN_NO_HIT_DIST * 0.5) {
          hit_dist = raw_dist;
        } else if (raw_vis > 0.95 && prev_data.x < 0.25) {
          hit_dist = SUN_NO_HIT_DIST;
        } else {
          hit_dist = prev_data.y;
        }
      }
    }

    // The visibility certificate is compatible with accumulating visibility;
    // its absent nearest distance must not inherit a previous finite sample.
    let packed_h = sun_pack_history(mean_vis, select(hit_dist,SUN_NO_HIT_DIST,raw_distance_unproved), n_eff);
    curr_history[pixel_idx] = packed_h;
    let vq = packed_h & 0xfffu;
    atomicOr(&wg_out_vis_flags, select(0u, 1u, vq > 0u) | select(0u, 2u, vq < 4095u));
    ${tintAccum}
  }
  workgroupBarrier();
  if (lid == 0u) {
    let oflags = atomicLoad(&wg_out_vis_flags) & 3u;
    let has_tint = ${transmissive ? "atomicLoad(&wg_out_has_tint) != 0u" : "false"};
    ${transmissive ? "wg_out_has_tint_u = select(0u, 1u, has_tint);" : ""}
    if (tile_idx < max_tiles) {
      tile_flags[curr_tbase + tile_idx] = select(3u, oflags, oflags != 0u) | select(0u, 4u, has_tint);
    }
  }
  ${
    transmissive
      ? `if (workgroupUniformLoad(&wg_out_has_tint_u) != 0u && in_bounds) {
    curr_tint_out[pixel_idx] = pack4x8unorm(vec4f(clamp(acc_t, vec3f(0.0), vec3f(1.0)), 1.0));
  }`
      : ""
  }
}
`;
}

/**
 * Stage 3B (`SunShadow/DilateAndPyr0`, WG 8x8, 16x16 LDS = 3 KiB + 3x3 L2 tile-flag early-out):
 *   - Reads ONLY 9 L2-cached `tile_flags` u32s first! On ~80% uniform 24x24 neighborhoods:
 *     ZERO `curr_history` loads (-33 MB L2 / -8.3 MB DRAM!), ZERO `dilated_meta_out` writes,
 *     writes `sun_shadow_out` + quarter-res `pyr0_out` directly and skips `SigmaResolve`!
 *   - On ~20% mixed penumbra tiles: exact 9x9 separable integer dilation + 5x5 span + dominant-plane
 *     `pyr0_out`, writes `sun_shadow_out` directly on non-penumbra pixels, and emits ONLY active
 *     penumbra 8x8 tiles to `sigma_active_tiles`.
 */
export function sunShadowDilateAndPyr0Wgsl(transmissive = false): string {
  const tintBinding = transmissive
    ? `@group(0) @binding(8) var<storage, read> curr_tint: array<u32>;`
    : "";
  const uniformOutWrite = transmissive
    ? `if (center_has_tint) {
        let tv_w = curr_tint[pixel_idx];
        let tv_rgb = select(vec3f(1.0), unpack4x8unorm(tv_w).rgb, tv_w != 0u);
        textureStore(sun_shadow_out, vec2i(id.xy), vec4f(clamp(tv_rgb * u_vis, vec3f(0.0), vec3f(1.0)), 0.0));
      } else {
        textureStore(sun_shadow_out, vec2i(id.xy), vec4f(u_vis, u_vis, u_vis, 0.0));
      }`
    : `textureStore(sun_shadow_out, vec2i(id.xy), vec4f(u_vis, u_vis, u_vis, 0.0));`;

  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SUN_SHADOW_V2_COMMON_WGSL}
${SUN_SHADOW_COMPACT_LIST_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var contact_depth: texture_depth_2d;
@group(0) @binding(2) var<storage, read> curr_history: array<u32>;
@group(0) @binding(3) var<storage, read_write> dilated_meta_out: array<u32>;
@group(0) @binding(4) var<storage, read_write> pyr0_out: array<u32>;
@group(0) @binding(5) var sun_shadow_out: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(6) var<storage, read_write> sigma_active_tiles: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> sigma_indirect: array<atomic<u32>>;
${tintBinding}
@group(0) @binding(9) var<uniform> sun_params: SunShadowV2Params;
@group(0) @binding(10) var<storage, read> tile_flags: array<u32>;

var<workgroup> wg_hist: array<u32, 256>;
var<workgroup> wg_linz: array<f32, 256>;
var<workgroup> wg_row_hit: array<u32, 128>;
var<workgroup> wg_row_vm: array<u32, 128>;
var<workgroup> wg_nb_tf: array<u32, 9>;
var<workgroup> wg_tile_uniform: u32;
var<workgroup> wg_center_tint: u32;
var<workgroup> wg_need_sigma: atomic<u32>;

// Compact 4-byte SIGMA pyramid element: bits 0..9 = vis (10b), bits 10..15 = weight*60 (6b, exact quarters),
// bits 16..31 = f16(lin_z). Drops unused hit_dist to halve pyramid bandwidth (-2.73 MB/frame).
fn pyr_pack(v: vec4f) -> u32 {
  let vq = u32(round(clamp(v.x, 0.0, 1.0) * 1023.0)) & 0x3ffu;
  let wq = u32(round(clamp(v.w, 0.0, 1.0) * 60.0)) & 0x3fu;
  let zh = pack2x16float(vec2f(clamp(v.z, 0.0, 65000.0), 0.0)) & 0xffffu;
  return vq | (wq << 10u) | (zh << 16u);
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) flat_lid: u32
) {
  let dims = settings.dimensions.xy;
  if (flat_lid == 0u) {
    atomicStore(&wg_need_sigma, 0u);
    let max_tiles = sun_params.flags_frame.z;
    let ping = select(0u, 1u, (sun_params.flags_frame.y & SUN_FLAG_HIST_PING) != 0u);
    let curr_tbase = (2u - ping) * max_tiles;
    let tiles_x = (dims.x + 7u) >> 3u;
    let tiles_y = (dims.y + 7u) >> 3u;
    let max_tx = i32(tiles_x) - 1;
    let max_ty = i32(tiles_y) - 1;
    let tx_i = i32(wg_id.x);
    let ty_i = i32(wg_id.y);
    var tf_or = 0u;
    var center_tint = 0u;
    for (var dy = -1; dy <= 1; dy++) {
      let ny = u32(clamp(ty_i + dy, 0, max_ty));
      for (var dx = -1; dx <= 1; dx++) {
        let nx = u32(clamp(tx_i + dx, 0, max_tx));
        let nidx = ny * tiles_x + nx;
        let tf_w = select(3u, tile_flags[curr_tbase + nidx], nidx < max_tiles);
        wg_nb_tf[u32((dy + 1) * 3 + (dx + 1))] = tf_w;
        tf_or |= (tf_w & 3u);
        if (dx == 0 && dy == 0) {
          center_tint = select(0u, 1u, (tf_w & 4u) != 0u);
        }
      }
    }
    wg_tile_uniform = select(0u, tf_or, tf_or == 1u || tf_or == 2u);
    wg_center_tint = center_tint;
  }
  let fast_tf = workgroupUniformLoad(&wg_tile_uniform);
  let center_has_tint = workgroupUniformLoad(&wg_center_tint) != 0u;

  if (fast_tf != 0u) {
    // 3x3-tile uniform fast path (~80% of screen): ZERO curr_history reads (-33 MB L2 / -8.3 MB DRAM!),
    // ZERO dilated_meta_out writes, ZERO SigmaResolve dispatch!
    if (all(id.xy < dims)) {
      let pixel_idx = id.y * dims.x + id.x;
      let u_vis = select(0.0, 1.0, fast_tf == 1u);
      ${uniformOutWrite}
      if ((lid.x & 1u) == 0u && (lid.y & 1u) == 0u) {
        let out_xy = id.xy >> vec2u(1u);
        let pyr_dims = (dims + vec2u(1u)) >> vec2u(1u);
        if (all(out_xy < pyr_dims)) {
          let p00 = vec2i(id.xy);
          let crz = textureLoad(contact_depth, p00, 0);
          let dom_z = select(-1.0, sun_view_z_from_rz(crz, settings.inverse_view_projection), crz > 0.0 && crz <= 1.0);
          let out_idx = out_xy.y * pyr_dims.x + out_xy.x;
          if (dom_z > 0.0) {
            pyr0_out[out_idx] = pyr_pack(vec4f(u_vis, 0.0, dom_z, 1.0));
          } else {
            pyr0_out[out_idx] = pyr_pack(vec4f(1.0, 0.0, 0.0, 0.0));
          }
        }
      }
    }
    return;
  }

  let base_px = vec2i(wg_id.xy * 8u) - vec2i(4, 4);
  let max_n_d = max(sun_params.jitter_contact_params.w, 1.0);
  for (var i = 0u; i < 4u; i++) {
    let idx = flat_lid + i * 64u;
    let tx = i32(idx & 15u);
    let ty = i32(idx >> 4u);
    let spx = clamp(base_px + vec2i(tx, ty), vec2i(0), vec2i(dims) - vec2i(1));
    let ntx = u32(clamp(i32(u32(spx.x) >> 3u) - i32(wg_id.x) + 1, 0, 2));
    let nty = u32(clamp(i32(u32(spx.y) >> 3u) - i32(wg_id.y) + 1, 0, 2));
    let ntf = wg_nb_tf[nty * 3u + ntx];
    var hw: u32;
    if ((ntf & 8u) != 0u) {
      hw = sun_pack_history(select(0.0, 1.0, (ntf & 3u) == 1u), SUN_NO_HIT_DIST, select(1.0, max_n_d, (ntf & 16u) != 0u));
    } else {
      hw = curr_history[u32(spx.y) * dims.x + u32(spx.x)];
    }
    wg_hist[idx] = hw;
    let rz = textureLoad(contact_depth, spx, 0);
    wg_linz[idx] = select(-1.0, sun_view_z_from_rz(rz, settings.inverse_view_projection),
      rz > 0.0 && rz <= 1.0 && (hw >> 26u) != 0u);
  }
  workgroupBarrier();

  // Pass A: horizontal 9-tap integer reduction across 8x16 = 128 entries (0 exp2() SFU ops!).
  for (var p = 0u; p < 2u; p++) {
    let ridx = flat_lid + p * 64u;
    let hx = i32(ridx & 7u) + 4;
    let hy = i32(ridx >> 3u);
    let row = u32(hy * 16);
    let cz = wg_linz[row + u32(hx)];
    let chw = wg_hist[row + u32(hx)];
    var h_d14 = (chw >> 12u) & 0x3fffu;
    var h_vmin_q = chw & 0xfffu;
    var h_vmax_q = h_vmin_q;
    if (cz > 0.0) {
      let z_tol = max(0.06, 0.045 * cz);
      for (var dx = -4; dx <= 4; dx++) {
        let tidx = row + u32(hx + dx);
        let tz = wg_linz[tidx];
        if (tz > 0.0 && abs(tz - cz) <= z_tol) {
          let thw = wg_hist[tidx];
          h_d14 = min(h_d14, (thw >> 12u) & 0x3fffu);
          if (abs(dx) <= 2) {
            let vq = thw & 0xfffu;
            h_vmin_q = min(h_vmin_q, vq);
            h_vmax_q = max(h_vmax_q, vq);
          }
        }
      }
    }
    wg_row_hit[ridx] = h_d14;
    wg_row_vm[ridx] = (h_vmin_q & 0xfffu) | ((h_vmax_q & 0xfffu) << 12u);
  }
  workgroupBarrier();

  let cx = i32(lid.x) + 4;
  let cy = i32(lid.y) + 4;
  let cidx = u32(cy * 16 + cx);

  if (all(id.xy < dims)) {
    let pixel_idx = id.y * dims.x + id.x;
    let cz = wg_linz[cidx];
    let cridx = u32(cy * 8) + lid.x;
    let cvm = wg_row_vm[cridx];
    var min_d14 = wg_row_hit[cridx];
    var v_min_q = cvm & 0xfffu;
    var v_max_q = (cvm >> 12u) & 0xfffu;

    // Pass B: vertical 9-tap integer reduction over horizontal rows (0 exp2() SFU ops!).
    if (cz > 0.0) {
      let z_tol = max(0.06, 0.045 * cz);
      for (var dy = -4; dy <= 4; dy++) {
        let ny = cy + dy;
        let tz = wg_linz[u32(ny * 16 + cx)];
        if (tz > 0.0 && abs(tz - cz) <= z_tol) {
          let nridx = u32(ny * 8) + lid.x;
          min_d14 = min(min_d14, wg_row_hit[nridx]);
          if (abs(dy) <= 2) {
            let nvm = wg_row_vm[nridx];
            v_min_q = min(v_min_q, nvm & 0xfffu);
            v_max_q = max(v_max_q, (nvm >> 12u) & 0xfffu);
          }
        }
      }
    }
    let span_5x5 = f32(max(v_max_q, v_min_q) - v_min_q) * (1.0 / 4095.0);
    let dil_dist = min(sun_decode_d14(min_d14), 65000.0);
    dilated_meta_out[pixel_idx] = pack2x16float(vec2f(dil_dist, span_5x5));
    if ((wg_hist[cidx] >> 26u) == 0u) {
      // A pending visibility is not a black sample. Mark it on the existing
      // output alpha lane, distinct from normal (0) and VSM debug (1).
      textureStore(sun_shadow_out,vec2i(id.xy),vec4f(0.0,0.0,0.0,0.25));
    } else if (
      span_5x5 >= 1.0e-3 &&
      dil_dist < SUN_NO_HIT_DIST * 0.5 &&
      (cz <= 0.0 || (dil_dist * sun_params.sun_dir_tan.w) / max(cz * sun_params.screen_params.z * 0.18, 1.0e-5) > ${SUN_SHADOW_V2_CONTACT_PASSTHROUGH_PX})
    ) {
      atomicStore(&wg_need_sigma, 1u);
    } else {
      let u_vis = f32(wg_hist[cidx] & 0xfffu) * (1.0 / 4095.0);
      ${uniformOutWrite}
    }

    if ((lid.x & 1u) == 0u && (lid.y & 1u) == 0u) {
      let out_xy = id.xy >> vec2u(1u);
      let pyr_dims = (dims + vec2u(1u)) >> vec2u(1u);
      if (all(out_xy < pyr_dims)) {
        let i00 = u32(cy * 16 + cx);
        let i10 = u32(cy * 16 + cx + 1);
        let i01 = u32((cy + 1) * 16 + cx);
        let i11 = u32((cy + 1) * 16 + cx + 1);
        let z00 = wg_linz[i00];
        let z10 = wg_linz[i10];
        let z01 = wg_linz[i01];
        let z11 = wg_linz[i11];
        var dom_z = -1.0;
        if (z00 > dom_z) { dom_z = z00; }
        if (z10 > dom_z) { dom_z = z10; }
        if (z01 > dom_z) { dom_z = z01; }
        if (z11 > dom_z) { dom_z = z11; }
        var vis_sum = 0.0;
        var w_sum = 0.0;
        var z_sum = 0.0;
        if (dom_z > 0.0) {
          let dom_tol = max(0.08, 0.05 * dom_z);
          for (var k = 0u; k < 4u; k++) {
            let zk = select(select(z00, z10, k == 1u), select(z01, z11, k == 3u), k >= 2u);
            if (zk > 0.0 && abs(zk - dom_z) <= dom_tol) {
              let ik = select(select(i00, i10, k == 1u), select(i01, i11, k == 3u), k >= 2u);
              let hwk = wg_hist[ik];
              vis_sum += f32(hwk & 0xfffu) * (1.0 / 4095.0);
              z_sum += zk;
              w_sum += 1.0;
            }
          }
        }
        let out_idx = out_xy.y * pyr_dims.x + out_xy.x;
        if (w_sum > 0.0) {
          pyr0_out[out_idx] = pyr_pack(vec4f(vis_sum / w_sum, 0.0, z_sum / w_sum, w_sum * 0.25));
        } else {
          pyr0_out[out_idx] = pyr_pack(vec4f(1.0, 0.0, 0.0, 0.0));
        }
      }
    }
  }
  workgroupBarrier();

  if (flat_lid == 0u && atomicLoad(&wg_need_sigma) != 0u) {
    let packed_tile = (wg_id.x & 0x7fffu) | ((wg_id.y & 0x7fffu) << 15u) | select(0u, 0x80000000u, center_has_tint);
    sun_compact_append(&sigma_active_tiles, &sigma_indirect, 2u, 0u, SUN_ACTIVE_HEADER_WORDS, sun_params.flags_frame.z, sun_params.dispatch_limits.x, packed_tile);
  }
}
`;
}

export const SUN_SHADOW_DILATE_AND_PYR0_WGSL = sunShadowDilateAndPyr0Wgsl(false);

/**
 * Stage 3C (`SunShadow/PyrDown`, WG 8x8, <= 24 VGPR):
 * Dominant-plane bilateral 2x2 downsample (`pyr0 -> pyr1`, `pyr1 -> pyr2`) on compact 4-byte `u32` buffers.
 */
export const SUN_SHADOW_PYR_DOWN_WGSL = /* wgsl */ `
@group(0) @binding(0) var<uniform> pyr_dims: vec4u; // srcW, srcH, dstW, dstH
@group(0) @binding(1) var<storage, read> src_pyr: array<u32>;
@group(0) @binding(2) var<storage, read_write> dst_pyr: array<u32>;

fn pyr_unpack(p: u32) -> vec4f {
  let vis = f32(p & 0x3ffu) * (1.0 / 1023.0);
  let w = f32((p >> 10u) & 0x3fu) * (1.0 / 60.0);
  let lin_z = unpack2x16float(p >> 16u).x;
  return vec4f(vis, 0.0, lin_z, w);
}

fn pyr_pack(v: vec4f) -> u32 {
  let vq = u32(round(clamp(v.x, 0.0, 1.0) * 1023.0)) & 0x3ffu;
  let wq = u32(round(clamp(v.w, 0.0, 1.0) * 60.0)) & 0x3fu;
  let zh = pack2x16float(vec2f(clamp(v.z, 0.0, 65000.0), 0.0)) & 0xffffu;
  return vq | (wq << 10u) | (zh << 16u);
}

fn pyr_load(c: vec2i, sdims: vec2i) -> vec4f {
  let p = clamp(c, vec2i(0), sdims - vec2i(1));
  return pyr_unpack(src_pyr[u32(p.y) * u32(sdims.x) + u32(p.x)]);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let ddims = pyr_dims.zw;
  if (any(id.xy >= ddims)) {
    return;
  }
  let sdims = vec2i(pyr_dims.xy);
  let base = vec2i(id.xy * 2u);
  let s00 = pyr_load(base + vec2i(0, 0), sdims);
  let s10 = pyr_load(base + vec2i(1, 0), sdims);
  let s01 = pyr_load(base + vec2i(0, 1), sdims);
  let s11 = pyr_load(base + vec2i(1, 1), sdims);
  let out_idx = id.y * ddims.x + id.x;
  if (
    s00.w >= 0.99 && s10.w >= 0.99 && s01.w >= 0.99 && s11.w >= 0.99 &&
    s00.x == s10.x && s00.x == s01.x && s00.x == s11.x &&
    (s00.x == 1.0 || s00.x == 0.0)
  ) {
    dst_pyr[out_idx] = pyr_pack(vec4f(s00.x, 0.0, s00.z, 1.0));
    return;
  }
  let samples = array<vec4f, 4>(s00, s10, s01, s11);

  var dom_z = 0.0;
  var best_score = -1.0;
  for (var i = 0u; i < 4u; i++) {
    let si = samples[i];
    if (si.w <= 0.0 || si.z <= 0.0) {
      continue;
    }
    var support = si.w;
    let tol = max(0.10, 0.06 * si.z);
    for (var j = 0u; j < 4u; j++) {
      if (i != j && samples[j].w > 0.0 && abs(samples[j].z - si.z) <= tol) {
        support += samples[j].w;
      }
    }
    let score = support * 1000.0 + min(si.z, 500.0);
    if (score > best_score) {
      best_score = score;
      dom_z = si.z;
    }
  }

  if (dom_z <= 0.0) {
    dst_pyr[out_idx] = pyr_pack(vec4f(1.0, 0.0, 0.0, 0.0));
    return;
  }

  let tol = max(0.10, 0.06 * dom_z);
  var v_sum = 0.0;
  var z_sum = 0.0;
  var w_sum = 0.0;
  for (var i = 0u; i < 4u; i++) {
    let si = samples[i];
    if (si.w > 0.0 && si.z > 0.0 && abs(si.z - dom_z) <= tol) {
      v_sum += si.x * si.w;
      z_sum += si.z * si.w;
      w_sum += si.w;
    }
  }
  if (w_sum > 0.0) {
    dst_pyr[out_idx] = pyr_pack(vec4f(v_sum / w_sum, 0.0, z_sum / w_sum, min(w_sum * 0.25, 1.0)));
  } else {
    dst_pyr[out_idx] = pyr_pack(vec4f(1.0, 0.0, 0.0, 0.0));
  }
}
`;

/**
 * Fused Stage 3C+3D (`SunShadow/PyrDown12`, WG 8x8, 256 B LDS):
 * Computes both `pyr0 -> pyr1` (480x270) and `pyr1 -> pyr2` (240x135) in ONE compute dispatch
 * on compact 4-byte `u32` elements and early-outs immediately when `sigma_active_tiles[2] == 0`.
 */
export const SUN_SHADOW_PYR_DOWN_12_WGSL = /* wgsl */ `
@group(0) @binding(0) var<uniform> pyr1_dims: vec4u; // p0W, p0H, p1W, p1H
@group(0) @binding(1) var<storage, read> src_pyr0: array<u32>;
@group(0) @binding(2) var<storage, read_write> dst_pyr1: array<u32>;
@group(0) @binding(3) var<storage, read_write> dst_pyr2: array<u32>;
@group(0) @binding(4) var<storage, read> sigma_active_tiles: array<u32>;

var<workgroup> wg_p1: array<u32, 64>;

fn pyr_unpack(p: u32) -> vec4f {
  let vis = f32(p & 0x3ffu) * (1.0 / 1023.0);
  let w = f32((p >> 10u) & 0x3fu) * (1.0 / 60.0);
  let lin_z = unpack2x16float(p >> 16u).x;
  return vec4f(vis, 0.0, lin_z, w);
}

fn pyr_pack(v: vec4f) -> u32 {
  let vq = u32(round(clamp(v.x, 0.0, 1.0) * 1023.0)) & 0x3ffu;
  let wq = u32(round(clamp(v.w, 0.0, 1.0) * 60.0)) & 0x3fu;
  let zh = pack2x16float(vec2f(clamp(v.z, 0.0, 65000.0), 0.0)) & 0xffffu;
  return vq | (wq << 10u) | (zh << 16u);
}

fn pyr_load0(c: vec2i, sdims: vec2i) -> vec4f {
  let p = clamp(c, vec2i(0), sdims - vec2i(1));
  return pyr_unpack(src_pyr0[u32(p.y) * u32(sdims.x) + u32(p.x)]);
}

fn pyr_reduce4(s00: vec4f, s10: vec4f, s01: vec4f, s11: vec4f) -> vec4f {
  if (
    s00.w >= 0.99 && s10.w >= 0.99 && s01.w >= 0.99 && s11.w >= 0.99 &&
    s00.x == s10.x && s00.x == s01.x && s00.x == s11.x &&
    (s00.x == 1.0 || s00.x == 0.0)
  ) {
    return vec4f(s00.x, 0.0, s00.z, 1.0);
  }
  let samples = array<vec4f, 4>(s00, s10, s01, s11);
  var dom_z = 0.0;
  var best_score = -1.0;
  for (var i = 0u; i < 4u; i++) {
    let si = samples[i];
    if (si.w <= 0.0 || si.z <= 0.0) {
      continue;
    }
    var support = si.w;
    let tol = max(0.10, 0.06 * si.z);
    for (var j = 0u; j < 4u; j++) {
      if (i != j && samples[j].w > 0.0 && abs(samples[j].z - si.z) <= tol) {
        support += samples[j].w;
      }
    }
    let score = support * 1000.0 + min(si.z, 500.0);
    if (score > best_score) {
      best_score = score;
      dom_z = si.z;
    }
  }
  if (dom_z <= 0.0) {
    return vec4f(1.0, 0.0, 0.0, 0.0);
  }
  let tol = max(0.10, 0.06 * dom_z);
  var v_sum = 0.0;
  var z_sum = 0.0;
  var w_sum = 0.0;
  for (var i = 0u; i < 4u; i++) {
    let si = samples[i];
    if (si.w > 0.0 && si.z > 0.0 && abs(si.z - dom_z) <= tol) {
      v_sum += si.x * si.w;
      z_sum += si.z * si.w;
      w_sum += si.w;
    }
  }
  if (w_sum > 0.0) {
    return vec4f(v_sum / w_sum, 0.0, z_sum / w_sum, min(w_sum * 0.25, 1.0));
  }
  return vec4f(1.0, 0.0, 0.0, 0.0);
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  if (sigma_active_tiles[2u] == 0u) {
    return;
  }
  let p1dims = pyr1_dims.zw;
  let in_p1 = all(id.xy < p1dims);
  var p1_packed = pyr_pack(vec4f(1.0, 0.0, 0.0, 0.0));
  if (in_p1) {
    let sdims = vec2i(pyr1_dims.xy);
    let base = vec2i(id.xy * 2u);
    let p1_val = pyr_reduce4(
      pyr_load0(base + vec2i(0, 0), sdims),
      pyr_load0(base + vec2i(1, 0), sdims),
      pyr_load0(base + vec2i(0, 1), sdims),
      pyr_load0(base + vec2i(1, 1), sdims)
    );
    p1_packed = pyr_pack(p1_val);
    dst_pyr1[id.y * p1dims.x + id.x] = p1_packed;
  }
  wg_p1[lid.y * 8u + lid.x] = p1_packed;
  workgroupBarrier();

  if ((lid.x & 1u) == 0u && (lid.y & 1u) == 0u) {
    let p2dims = (p1dims + vec2u(1u)) >> vec2u(1u);
    let out2 = id.xy >> vec2u(1u);
    if (all(out2 < p2dims)) {
      let x1 = select(lid.x, lid.x + 1u, id.x + 1u < p1dims.x);
      let y1 = select(lid.y, lid.y + 1u, id.y + 1u < p1dims.y);
      let p2_val = pyr_reduce4(
        pyr_unpack(wg_p1[lid.y * 8u + lid.x]),
        pyr_unpack(wg_p1[lid.y * 8u + x1]),
        pyr_unpack(wg_p1[y1 * 8u + lid.x]),
        pyr_unpack(wg_p1[y1 * 8u + x1])
      );
      dst_pyr2[out2.y * p2dims.x + out2.x] = pyr_pack(p2_val);
    }
  }
}
`;

/**
 * Stage 4 (`SunShadow/SigmaResolve`, WG 8x8, <= 36 VGPR, 0 B spill):
 * Posterior Bernoulli variance-gated elliptical SIGMA-Pyramid resolve + 1080p contact passthrough.
 * Writes final `sun_shadow_mask` (`rgba8unorm`: `.rgb = T_rgb`, `.a = 0.0` normal).
 */
export function sunShadowSigmaResolveWgsl(transmissive: boolean, hasRt2 = true): string {
  const tintBinding = transmissive
    ? `@group(0) @binding(9) var<storage, read> curr_tint: array<u32>;`
    : "";
  const tintApply = transmissive
    ? `var tint_rgb = vec3f(1.0);
  if (tile_has_tint) {
    let tint_word = curr_tint[pixel_idx];
    tint_rgb = select(vec3f(1.0), unpack4x8unorm(tint_word).rgb, tint_word != 0u);
  }
  let out_rgb = clamp(tint_rgb * final_vis, vec3f(0.0), vec3f(1.0));`
    : `let v_sat = sun_saturate(final_vis);
  let out_rgb = vec3f(v_sat, v_sat, v_sat);`;

  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SUN_SHADOW_V2_COMMON_WGSL}
${SUN_SHADOW_COMPACT_LIST_WGSL}
${hasRt2 ? "" : SUN_SHADOW_NORMAL_2TAP_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
${hasRt2 ? "@group(0) @binding(1) var deferred_rt2: texture_2d<u32>;" : ""}
@group(0) @binding(2) var contact_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> sun_params: SunShadowV2Params;
@group(0) @binding(4) var<storage, read> curr_history: array<u32>;
@group(0) @binding(5) var<storage, read> dilated_meta: array<u32>;
@group(0) @binding(6) var<storage, read> pyr0: array<u32>;
@group(0) @binding(7) var<storage, read> pyr1: array<u32>;
@group(0) @binding(8) var<storage, read> pyr2: array<u32>;
${tintBinding}
@group(0) @binding(10) var sun_shadow_out: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(11) var<storage, read> sigma_active_tiles: array<u32>;
@group(0) @binding(12) var<storage, read> tile_flags: array<u32>;

const SIGMA_OFFSETS = array<vec2f, 8>(
  vec2f(1.0, 0.0),
  vec2f(-1.0, 0.0),
  vec2f(0.0, 1.0),
  vec2f(0.0, -1.0),
  vec2f(0.7071, 0.7071),
  vec2f(-0.7071, 0.7071),
  vec2f(0.7071, -0.7071),
  vec2f(-0.7071, -0.7071)
);

fn sigma_load_history(spx: vec2u, dims: vec2u, tiles_x: u32, max_tiles: u32, curr_tbase: u32, max_n: f32) -> vec3f {
  let tidx = (spx.y >> 3u) * tiles_x + (spx.x >> 3u);
  let tf = select(0u, tile_flags[curr_tbase + tidx], tidx < max_tiles);
  if ((tf & 8u) != 0u) {
    return vec3f(select(0.0, 1.0, (tf & 3u) == 1u), SUN_NO_HIT_DIST, select(1.0, max_n, (tf & 16u) != 0u));
  }
  return sun_unpack_history(curr_history[spx.y * dims.x + spx.x]);
}

fn sigma_unpack_pyr(p: u32) -> vec4f {
  let vis = f32(p & 0x3ffu) * (1.0 / 1023.0);
  let w = f32((p >> 10u) & 0x3fu) * (1.0 / 60.0);
  let lin_z = unpack2x16float(p >> 16u).x;
  return vec4f(vis, 0.0, lin_z, w);
}

fn sigma_sample_pyr_bilinear(
  level: u32,
  full_uv: vec2f,
  pdims: vec2u,
  ref_z: f32,
  z_tol: f32
) -> vec3f {
  // Depth-aware 2x2 bilinear fetch on SIGMA pyramid levels 1..3 eliminates 4x4/8x8 staircase jaggies
  // on moving penumbra edges without bleeding across foreground/background depth discontinuities.
  let fcoord = full_uv * vec2f(pdims) - vec2f(0.5);
  let p0 = vec2i(floor(fcoord));
  let f = clamp(fcoord - vec2f(p0), vec2f(0.0), vec2f(1.0));
  let pmax = vec2i(pdims) - vec2i(1);
  var v_acc = 0.0;
  var z_acc = 0.0;
  var w_acc = 0.0;
  for (var dy = 0; dy <= 1; dy++) {
    let wy = select(1.0 - f.y, f.y, dy == 1);
    for (var dx = 0; dx <= 1; dx++) {
      let wx = select(1.0 - f.x, f.x, dx == 1);
      let spx = clamp(p0 + vec2i(dx, dy), vec2i(0), pmax);
      let idx = u32(spx.y) * pdims.x + u32(spx.x);
      var raw_p: u32;
      if (level == 1u) {
        raw_p = pyr0[idx];
      } else if (level == 2u) {
        raw_p = pyr1[idx];
      } else {
        raw_p = pyr2[idx];
      }
      let s = sigma_unpack_pyr(raw_p);
      if (s.w <= 0.0 || s.z <= 0.0) {
        continue;
      }
      let dz = abs(s.z - ref_z) / max(z_tol, 1.0e-4);
      let wz = 1.0 / (1.0 + dz * dz * 1.5);
      let w = wx * wy * s.w * wz;
      if (w > 1.0e-5) {
        v_acc += s.x * w;
        z_acc += s.z * w;
        w_acc += w;
      }
    }
  }
  if (w_acc <= 1.0e-5) {
    return vec3f(1.0, 0.0, 0.0);
  }
  return vec3f(v_acc / w_acc, z_acc / w_acc, 1.0);
}

fn sigma_sample_level(
  level: u32,
  full_uv: vec2f,
  dims: vec2u,
  ref_z: f32,
  z_tol: f32,
  ref_n: vec3f,
  check_normal: bool,
  tiles_x: u32,
  max_tiles: u32,
  curr_tbase: u32,
  max_n: f32
) -> vec3f {
  if (level == 0u) {
    let spx = clamp(vec2i(floor(full_uv * vec2f(dims))), vec2i(0), vec2i(dims) - vec2i(1));
    let rz = textureLoad(contact_depth, spx, 0);
    if (!(rz > 0.0 && rz <= 1.0)) {
      return vec3f(1.0, 0.0, 0.0);
    }
    var nw = 1.0;
    ${
      hasRt2
        ? `if (check_normal) {
      let tn = deferred_unpack_oct8((textureLoad(deferred_rt2, spx, 0).y >> 8u) & 0xffffu);
      nw = smoothstep(0.55, 0.88, abs(dot(ref_n, tn)));
      if (nw <= 1.0e-4) {
        return vec3f(1.0, 0.0, 0.0);
      }
    }`
        : ""
    }
    let h = sigma_load_history(vec2u(spx), dims, tiles_x, max_tiles, curr_tbase, max_n);
    if h.z == 0.0 { return vec3f(1.0,0.0,0.0); }
    let lz = sun_view_z_from_rz(rz, settings.inverse_view_projection);
    return vec3f(h.x, lz, nw);
  }
  let p0dims = (dims + vec2u(1u)) >> vec2u(1u);
  if (level == 1u) {
    return sigma_sample_pyr_bilinear(1u, full_uv, p0dims, ref_z, z_tol);
  }
  let p1dims = (p0dims + vec2u(1u)) >> vec2u(1u);
  if (level == 2u) {
    return sigma_sample_pyr_bilinear(2u, full_uv, p1dims, ref_z, z_tol);
  }
  let p2dims = (p1dims + vec2u(1u)) >> vec2u(1u);
  return sigma_sample_pyr_bilinear(3u, full_uv, p2dims, ref_z, z_tol);
}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(num_workgroups) wg_count: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let compact_idx = sun_compact_group_index(wg_id, wg_count);
  let eligible = sigma_active_tiles[2u];
  if (eligible > sun_params.flags_frame.z || compact_idx >= eligible) { return; }
  let tile_idx = SUN_ACTIVE_HEADER_WORDS + compact_idx;
  if (tile_idx >= arrayLength(&sigma_active_tiles)) { return; }
  let packed_tile = sigma_active_tiles[tile_idx];
  let tile_has_tint = (packed_tile & 0x80000000u) != 0u;
  let pixel = vec2u(
    (packed_tile & 0x7fffu) * 8u + (lid & 7u),
    ((packed_tile >> 15u) & 0x7fffu) * 8u + (lid >> 3u)
  );
  let dims = settings.dimensions.xy;
  if (any(pixel >= dims)) {
    return;
  }
  let pixel_idx = pixel.y * dims.x + pixel.x;
  let max_tiles = sun_params.flags_frame.z;
  let tiles_x = (dims.x + 7u) >> 3u;
  let ping = select(0u, 1u, (sun_params.flags_frame.y & SUN_FLAG_HIST_PING) != 0u);
  let curr_tbase = (2u - ping) * max_tiles;
  let max_n_s = max(sun_params.jitter_contact_params.w, 1.0);
  let ch = sigma_load_history(pixel, dims, tiles_x, max_tiles, curr_tbase, max_n_s);
  if ch.z == 0.0 { textureStore(sun_shadow_out,vec2i(pixel),vec4f(0.0,0.0,0.0,0.25));return; }
  let dmeta = unpack2x16float(dilated_meta[pixel_idx]);
  let dilated_hit = dmeta.x;
  let span_5x5 = dmeta.y;
  let mean_vis = ch.x;
  let n_eff = clamp(ch.z, 1.0, ${SUN_SHADOW_V2_MAX_NEFF});

  // Early-out BEFORE touching contact_depth (saves 8.3 MB full-res depth read on ~85% sky/lit/umbra pixels;
  // sky pixels already have curr_history.vis == 1.0 and dilated_meta == (SUN_NO_HIT_DIST, 0.0)).
  if (span_5x5 < 1.0e-3 || dilated_hit >= SUN_NO_HIT_DIST * 0.5) {
    let final_vis = mean_vis;
    ${tintApply}
    textureStore(sun_shadow_out, vec2i(pixel), vec4f(out_rgb, 0.0));
    return;
  }

  let reverse_z = textureLoad(contact_depth, vec2i(pixel), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    textureStore(sun_shadow_out, vec2i(pixel), vec4f(1.0, 1.0, 1.0, 0.0));
    return;
  }

  let cam_pos = settings.camera_position_exposure.xyz;
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let lin_z = sun_view_z_from_rz(reverse_z, settings.inverse_view_projection);
  let px_size = max(lin_z * sun_params.screen_params.z, 1.0e-5);

  let n_geom = ${
    hasRt2
      ? "deferred_unpack_oct8((textureLoad(deferred_rt2, vec2i(pixel), 0).y >> 8u) & 0xffffu)"
      : "sun_reconstruct_normal_2tap(pixel, dims, position, cam_pos, contact_depth, settings.inverse_view_projection)"
  };
  let view_dir = native_safe_normal(cam_pos - position, n_geom);
  let surf_n = select(n_geom, -n_geom, dot(n_geom, view_dir) < 0.0);
  let sun_dir = sun_params.sun_dir_tan.xyz;
  let ndl = max(dot(surf_n, sun_dir), 0.18);

  let r_perp = (dilated_hit * sun_params.sun_dir_tan.w) / px_size;
  let r_par = r_perp / ndl;

  if (r_par <= ${SUN_SHADOW_V2_CONTACT_PASSTHROUGH_PX}) {
    let final_vis = mean_vis;
    ${tintApply}
    textureStore(sun_shadow_out, vec2i(pixel), vec4f(out_rgb, 0.0));
    return;
  }

  let flags = sun_params.flags_frame.y;
  let revert_m2f_edge = (flags & SUN_FLAG_REVERT_M2F_EDGE) != 0u;

  // Jeffreys Beta(0.5, 0.5) posterior variance (R2.11 unified 1-SPP inverse-variance SIGMA resolve;
  // maintain a smooth penumbra spatial floor on wide high-variance foliage penumbras like barcelona trees
  // so 1-spp shadow taps converge smoothly without 1-bit stipple dither).
  let p_hat = (n_eff * mean_vis + 0.5) / (n_eff + 1.0);
  let post_var = clamp(4.0 * p_hat * (1.0 - p_hat) + 0.16 * span_5x5, 0.04, 1.0);
  let bw_floor = select(0.18, 0.36, span_5x5 > 0.08 && r_par > 2.5);
  let bw_scale = max(bw_floor, 0.72 / pow(n_eff, 0.44)) * sqrt(post_var);
  let sigma_perp = clamp(r_perp * bw_scale, 0.5, 48.0);
  let sigma_par = clamp(r_par * bw_scale, 0.5, 48.0);

  let tang_world_raw = sun_dir - surf_n * dot(surf_n, sun_dir);
  let tang_world = select(
    vec3f(1.0, 0.0, 0.0),
    normalize(tang_world_raw),
    dot(tang_world_raw, tang_world_raw) > 1.0e-6
  );
  let p_step = position + tang_world * max(px_size * 2.0, 0.02);
  let clip1 = settings.view_projection * vec4f(p_step, 1.0);
  let uv0 = (vec2f(pixel) + vec2f(0.5)) / max(vec2f(dims), vec2f(1.0));
  var e_par = vec2f(1.0, 0.0);
  if (clip1.w > 1.0e-5) {
    let uv1 = (clip1.xy / clip1.w) * vec2f(0.5, -0.5) + vec2f(0.5);
    let duv = (uv1 - uv0) * vec2f(dims);
    let dlen = length(duv);
    if (dlen > 1.0e-4) {
      e_par = duv / dlen;
    }
  }
  let e_perp = vec2f(-e_par.y, e_par.x);

  let mip_f = clamp(log2(max(sigma_perp * 0.65, 1.0)), 0.0, 3.0);
  var mip_lo = u32(floor(mip_f));
  if (n_eff < 1.5 && sigma_perp >= 1.25) {
    // 1-SPP dynamic/disocclusion penumbra: tap depth-aware 2x2 bilateral pyr0 instead of binary curr_history.
    mip_lo = max(mip_lo, 1u);
  }
  let inv_dims = vec2f(1.0) / max(vec2f(dims), vec2f(1.0));
  let bn = sun_stbn_2d(pixel, sun_params.flags_frame.x);
  let rot_a = bn.x * 6.2831853;
  let ca = cos(rot_a);
  let sa = sin(rot_a);
  let z_tol = max(0.08, 0.05 * lin_z);

  let inv_z_tol2 = 1.0 / max(z_tol * z_tol, 1.0e-6);
  let tap_count = select(8u, 4u, n_eff >= 4.0 || (n_eff >= 2.0 && sigma_par <= 6.0));
  // Inverse-variance center weight: 1-SPP center gets 0.25 vs 2x2 bilateral pyr0 taps (0.6065 each).
  let w_center = select(1.0, 0.25, n_eff < 1.5 && mip_lo >= 1u);
  var acc = mean_vis * w_center;
  var w_total = w_center;

  for (var k = 0u; k < tap_count; k++) {
    let o = SIGMA_OFFSETS[k];
    let rx = o.x * ca - o.y * sa;
    let ry = o.x * sa + o.y * ca;
    let px_off = e_par * (rx * sigma_par) + e_perp * (ry * sigma_perp);
    let suv = uv0 + px_off * inv_dims;
    if (any(suv < vec2f(0.0)) || any(suv >= vec2f(1.0))) {
      continue;
    }
    let tap = sigma_sample_level(mip_lo, suv, dims, lin_z, z_tol, surf_n, !revert_m2f_edge, tiles_x, max_tiles, curr_tbase, max_n_s);
    if (tap.z <= 0.0 || tap.y <= 0.0) {
      continue;
    }
    let dz = abs(tap.y - lin_z);
    if (dz > z_tol * 2.5) {
      continue;
    }
    let w_z = 1.0 / (1.0 + dz * dz * inv_z_tol2);
    // All SIGMA_OFFSETS lie on the unit circle, so exp(-0.5 * (rx^2 + ry^2)) === exp(-0.5) = 0.60653066.
    let w = w_z * 0.60653066 * tap.z;
    acc += tap.x * w;
    w_total += w;
  }

  let final_vis = acc / max(w_total, 1.0e-5);
  ${tintApply}
  textureStore(sun_shadow_out, vec2i(pixel), vec4f(out_rgb, 0.0));
}
`;
}

/**
 * Wave 7F Adaptive 2x2 Quad Transmissive Glass-Tint Coarse Tracer (`SunShadow/Cwbvh8TransCoarse`,
 * WG 64 = 4 tiles x 16 quads = 100% active warps, indirect @ tile_indirect + 32):
 * Runs exclusively in `primarySmrt` mode (`vsm_certified_opaque`, `eff_ray_mask = 4u`) using the
 * lean `transOnly = true` CWBVH-8 kernel (2.0 KiB LDS, register-resident glass state, zero OMM/WPO).
 * Traces 1 leader ray per active 2x2 quad and packs `(T_rgb, leader_sub, hitDist, rz)` into `pyr0`
 * (reused as Stage-2 scratch with 0 B extra VRAM).
 */
export function sunShadowCwbvh8TransCoarseWgsl(
  hasRt2 = true,
  independentSource = false,
  partial = false
): string {
  const rt2ReadWgsl = hasRt2
    ? /* wgsl */ `
  let rt2_xy = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  let rt2_y = rt2_xy.y;
  let is_translucent = (rt2_y & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u;
  let geometry_normal = deferred_unpack_oct8((rt2_y >> 8u) & 0xffffu);
  let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2_xy.x));
`
    : /* wgsl */ `
  let is_translucent = false;
  let geometry_normal = sun_reconstruct_normal_2tap(pixel, dims, position, cam_pos, contact_depth, settings.inverse_view_projection);
  let mapped_normal = geometry_normal;
`;
  return giMissingLeafFeedbackWgsl(/* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SUN_SHADOW_V2_COMMON_WGSL}
${SUN_SHADOW_COMPACT_LIST_WGSL}
${hasRt2 ? "" : SUN_SHADOW_NORMAL_2TAP_WGSL}
${giCwbvh8ShadowInlineWgsl(true, 64, 1, true, true, true, false, false, undefined, false, false, false, false, false, 1, partial, true)}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
${hasRt2 ? "@group(0) @binding(1) var deferred_rt2: texture_2d<u32>;" : ""}
${independentSource && hasRt2 ? SUN_INDEPENDENT_SOURCE_SUPPORT_WGSL : ""}
@group(0) @binding(2) var contact_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> sun_params: SunShadowV2Params;
${SUN_SHADOW_PARAMS_QUERY_WGSL}
@group(0) @binding(4) var<storage, read> active_tiles: array<u32>;
@group(0) @binding(5) var<storage, read_write> raw_vis_dist: array<u32>;
@group(0) @binding(6) var<storage, read_write> raw_tint_out: array<u32>;
@group(0) @binding(7) var<storage, read_write> quad_cache_out: array<vec2u>;

var<workgroup> wg_trans_min: array<vec3f, ${SUN_SHADOW_V2_MAX_TRANS_BOXES}>;
var<workgroup> wg_trans_max: array<vec3f, ${SUN_SHADOW_V2_MAX_TRANS_BOXES}>;
var<workgroup> wg_trans_cnt: u32;

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(num_workgroups) wg_count: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let box_cnt = select(
    0u,
    min(bitcast<u32>(sun_params.trans_aabb_max.w), ${SUN_SHADOW_V2_MAX_TRANS_BOXES}u),
    sun_params.trans_aabb_min.w >= 0.5
  );
  if (lid < box_cnt) {
    wg_trans_min[lid] = sun_params.trans_boxes[lid * 2u].xyz - vec3f(0.05);
    wg_trans_max[lid] = sun_params.trans_boxes[lid * 2u + 1u].xyz + vec3f(0.05);
  }
  if (lid == 0u) {
    wg_trans_cnt = box_cnt;
  }
  workgroupBarrier();

  let group_idx = sun_compact_group_index(wg_id, wg_count);
  let sub_tile = lid >> 4u;
  let q_local = lid & 15u;
  let compact_tile_idx = group_idx * 4u + sub_tile;
  let eligible = active_tiles[1u];
  let max_tiles = sun_params.flags_frame.z;
  if (eligible > max_tiles || compact_tile_idx >= eligible) {
    return;
  }
  let tile_idx_in = SUN_ACTIVE_HEADER_WORDS + max_tiles + compact_tile_idx;
  if (tile_idx_in >= arrayLength(&active_tiles)) {
    return;
  }
  let packed_tile = active_tiles[tile_idx_in];
  let tile_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let qlx = q_local & 3u;
  let qly = q_local >> 2u;
  let dims = settings.dimensions.xy;
  let q_dims = (dims + vec2u(1u)) >> vec2u(1u);
  let q_xy = tile_xy * 4u + vec2u(qlx, qly);
  if (any(q_xy >= q_dims)) {
    return;
  }
  let q_idx = q_xy.y * q_dims.x + q_xy.x;
  let tiles_x = (dims.x + 7u) >> 3u;
  let route_tile = tile_xy.y * tiles_x + tile_xy.x;
  let mask_base = SUN_ACTIVE_HEADER_WORDS + max_tiles * 2u + route_tile * 4u;
  if (mask_base + 1u >= arrayLength(&active_tiles)) {
    quad_cache_out[q_idx] = vec2u(0u, 0xffffffffu);
    return;
  }
  let mask0 = active_tiles[mask_base];
  let mask1 = active_tiles[mask_base + 1u];

  var any_vsm_pending = false;
  var leader_sub = 4u;
  var leader_px = vec2u(0u);
  var leader_raw = 0u;
  for (var sub = 0u; sub < 4u; sub++) {
    let sx = qlx * 2u + (sub & 1u);
    let sy = qly * 2u + (sub >> 1u);
    let px = tile_xy * 8u + vec2u(sx, sy);
    if (any(px >= dims)) {
      continue;
    }
    let lane = sx | (sy << 3u);
    let is_trans = ((select(mask0, mask1, lane >= 32u) >> (lane & 31u)) & 1u) != 0u;
    if (!is_trans) {
      continue;
    }
    let rw = raw_vis_dist[px.y * dims.x + px.x];
    if ((rw & 0x80000000u) == 0u) {
      continue;
    }
    if (sun_raw_vsm_unqualified(rw)) {
      any_vsm_pending = true;
    } else if (leader_sub >= 4u) {
      leader_sub = sub;
      leader_px = px;
      leader_raw = rw;
    }
  }

  if (any_vsm_pending) {
    quad_cache_out[q_idx] = vec2u(0u, 0xffffffffu);
    return;
  }
  if (leader_sub >= 4u) {
    quad_cache_out[q_idx] = vec2u(0u, 0u);
    return;
  }

  let pixel = leader_px;
  let pixel_idx = pixel.y * dims.x + pixel.x;
  let reverse_z = textureLoad(contact_depth, vec2i(pixel), 0);
  let cam_pos = settings.camera_position_exposure.xyz;
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let cam_dist = length(position - cam_pos);
  ${rt2ReadWgsl}
  let view_dir = native_safe_normal(cam_pos - position, geometry_normal);
  let sun_face = select(geometry_normal, -geometry_normal, dot(geometry_normal, view_dir) < 0.0);
  let source_mapped = ${independentSource && hasRt2 ? "sun_source_support_normal(pixel, mapped_normal, sun_params.sun_dir_tan.xyz)" : "mapped_normal"};
  let mapped_face = select(source_mapped, -source_mapped, dot(source_mapped, view_dir) < 0.0);

  let flags = sun_params.flags_frame.y;
  let stbn = sun_stbn_2d(pixel, sun_params.flags_frame.x);
  let ray = sun_geometry_query_ray(position, sun_face, mapped_face, cam_dist, stbn, flags, ${hasRt2 ? "true" : "false"});
  let ray_dir = ray.directionFar.xyz;
  let ray_origin = ray.originNear.xyz;
  var ray_t_min = sun_params.range_params.x;
  var ray_t_max = ray.directionFar.w;

  if (sun_params.trans_aabb_min.w >= 0.5) {
    let inv_rd = vec3f(
      select(1.0 / ray_dir.x, 1.0e12, abs(ray_dir.x) < 1.0e-8),
      select(1.0 / ray_dir.y, 1.0e12, abs(ray_dir.y) < 1.0e-8),
      select(1.0 / ray_dir.z, 1.0e12, abs(ray_dir.z) < 1.0e-8)
    );
    var t_enter = 3.4e38;
    var t_leave = -1.0;
    let cnt = wg_trans_cnt;
    if (cnt > 0u) {
      for (var bi = 0u; bi < cnt; bi++) {
        let tb0 = (wg_trans_min[bi] - ray_origin) * inv_rd;
        let tb1 = (wg_trans_max[bi] - ray_origin) * inv_rd;
        let be = max(max(min(tb0.x, tb1.x), min(tb0.y, tb1.y)), min(tb0.z, tb1.z));
        let bl = min(min(max(tb0.x, tb1.x), max(tb0.y, tb1.y)), max(tb0.z, tb1.z));
        if (be <= bl && bl >= ray_t_min && be <= ray_t_max) {
          t_enter = min(t_enter, be);
          t_leave = max(t_leave, bl);
        }
      }
    } else {
      let t0_b = (sun_params.trans_aabb_min.xyz - vec3f(0.05) - ray_origin) * inv_rd;
      let t1_b = (sun_params.trans_aabb_max.xyz + vec3f(0.05) - ray_origin) * inv_rd;
      t_enter = max(max(min(t0_b.x, t1_b.x), min(t0_b.y, t1_b.y)), min(t0_b.z, t1_b.z));
      t_leave = min(min(max(t0_b.x, t1_b.x), max(t0_b.y, t1_b.y)), max(t0_b.z, t1_b.z));
    }
    if (t_leave < ray_t_min || t_enter > ray_t_max || t_enter > t_leave) {
      raw_vis_dist[pixel_idx] = leader_raw & 0x7fffffffu;
      raw_tint_out[pixel_idx] = 0xffffffffu;
      quad_cache_out[q_idx] = vec2u(
        0x00ffffffu | ((4u | leader_sub) << 24u),
        pack2x16float(vec2f(SUN_NO_HIT_DIST, reverse_z))
      );
      return;
    }
    ray_t_min = max(ray_t_min, t_enter);
    ray_t_max = min(ray_t_max, t_leave);
  }

  let tr = sh_trace_shadow_ray(
    ray_origin,
    ray_dir,
    ray_t_min,
    ray_t_max,
    sun_face,
    select(0.0, 0.015, is_translucent),
    ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u,
    lid
  );
  if (tr.w < 0.0) {
    quad_cache_out[q_idx] = vec2u(0u, 0xffffffffu);
    return;
  }

  let tr_rgb = clamp(tr.xyz, vec3f(0.0), vec3f(1.0));
  let cwbvh_luma = max(tr_rgb.x, max(tr_rgb.y, tr_rgb.z));
  let final_tint = select(vec3f(1.0), tr_rgb / max(cwbvh_luma, 1.0e-4), cwbvh_luma > 1.0e-4);
  let final_vis = cwbvh_luma * sun_unpack_raw_vis(leader_raw);
  let final_dist = min(tr.w, sun_unpack_raw_dist(leader_raw));
  raw_vis_dist[pixel_idx] = sun_pack_raw(final_vis, final_dist, false);
  raw_tint_out[pixel_idx] = pack4x8unorm(vec4f(final_tint, 1.0));
  quad_cache_out[q_idx] = vec2u(
    (pack4x8unorm(vec4f(tr_rgb, 0.0)) & 0x00ffffffu) | ((4u | leader_sub) << 24u),
    pack2x16float(vec2f(clamp(tr.w, 0.0, SUN_NO_HIT_DIST), reverse_z))
  );
}
`, partial);
}

/**
 * Wave 7F Adaptive 2x2 Quad Transmissive Resolver & Edge Compactor (`SunShadow/Cwbvh8TransResolve`,
 * WG 64 = 1 tile per WG, indirect @ tile_indirect + 16):
 * Resolves smooth glass-interior pixels directly from the 6x6 LDS quad cache (0 extra rays!)
 * while compacting boundary/frameless-edge/curved-lens/depth-discontinuity pixels into a flat
 * 64-lane refine queue (`dilated_meta` reused as Stage-2 scratch) for 100% full-res exact tracing.
 */
export function sunShadowCwbvh8TransResolveWgsl(): string {
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${SUN_SHADOW_V2_COMMON_WGSL}
${SUN_SHADOW_COMPACT_LIST_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var contact_depth: texture_depth_2d;
@group(0) @binding(2) var<uniform> sun_params: SunShadowV2Params;
@group(0) @binding(3) var<storage, read> active_tiles: array<u32>;
@group(0) @binding(4) var<storage, read> tile_flags: array<u32>;
@group(0) @binding(5) var<storage, read> quad_cache: array<vec2u>;
@group(0) @binding(6) var<storage, read_write> raw_vis_dist: array<u32>;
@group(0) @binding(7) var<storage, read_write> raw_tint_out: array<u32>;
@group(0) @binding(8) var<storage, read_write> refine_pixels_out: array<u32>;
@group(0) @binding(9) var<storage, read_write> refine_indirect: array<atomic<u32>>;

var<workgroup> wg_nbr_trans_mask: u32;
var<workgroup> wg_quad: array<vec2u, 36>;

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(num_workgroups) wg_count: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let compact_idx = sun_compact_group_index(wg_id, wg_count);
  let eligible = active_tiles[1u];
  let max_tiles = sun_params.flags_frame.z;
  if (eligible > max_tiles || compact_idx >= eligible) {
    return;
  }
  let tile_idx_in = SUN_ACTIVE_HEADER_WORDS + max_tiles + compact_idx;
  if (tile_idx_in >= arrayLength(&active_tiles)) {
    return;
  }
  let packed_tile = active_tiles[tile_idx_in];
  let tile_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let dims = settings.dimensions.xy;
  let tiles_x = (dims.x + 7u) >> 3u;
  let tiles_y = (dims.y + 7u) >> 3u;

  if (lid == 0u) {
    var mask = 0u;
    let tx_i = i32(tile_xy.x);
    let ty_i = i32(tile_xy.y);
    for (var dy = -1; dy <= 1; dy++) {
      let ny = ty_i + dy;
      if (ny < 0 || ny >= i32(tiles_y)) {
        continue;
      }
      for (var dx = -1; dx <= 1; dx++) {
        let nx = tx_i + dx;
        if (nx < 0 || nx >= i32(tiles_x)) {
          continue;
        }
        let nidx = u32(ny) * tiles_x + u32(nx);
        if (nidx < max_tiles && (tile_flags[nidx] & 64u) != 0u) {
          mask |= 1u << u32((dy + 1) * 3 + (dx + 1));
        }
      }
    }
    wg_nbr_trans_mask = mask;
  }
  let nbr_mask = workgroupUniformLoad(&wg_nbr_trans_mask);

  let q_dims = (dims + vec2u(1u)) >> vec2u(1u);
  if (lid < 36u) {
    let bx = lid % 6u;
    let by = lid / 6u;
    let nx = select(select(0, 1, bx == 5u), -1, bx == 0u);
    let ny = select(select(0, 1, by == 5u), -1, by == 0u);
    let nbr_bit = 1u << u32((ny + 1) * 3 + (nx + 1));
    let qx = i32(tile_xy.x * 4u) + i32(bx) - 1;
    let qy = i32(tile_xy.y * 4u) + i32(by) - 1;
    var qv = vec2u(0u, 0u);
    if ((nbr_mask & nbr_bit) != 0u && qx >= 0 && qy >= 0 && u32(qx) < q_dims.x && u32(qy) < q_dims.y) {
      qv = quad_cache[u32(qy) * q_dims.x + u32(qx)];
    }
    wg_quad[lid] = qv;
  }
  workgroupBarrier();

  let lx = lid & 7u;
  let ly = lid >> 3u;
  let pixel = tile_xy * 8u + vec2u(lx, ly);
  if (any(pixel >= dims)) {
    return;
  }
  let pixel_idx = pixel.y * dims.x + pixel.x;
  let qlx = lx >> 1u;
  let qly = ly >> 1u;
  let q_slot = (qly + 1u) * 6u + (qlx + 1u);
  let q_c = wg_quad[q_slot];
  let tag_c = q_c.x >> 24u;
  let my_sub = (lx & 1u) | ((ly & 1u) << 1u);
  let raw_w = raw_vis_dist[pixel_idx];

  if ((raw_w & 0x80000000u) == 0u) {
    if (tag_c < 4u || my_sub != (tag_c & 3u)) {
      raw_tint_out[pixel_idx] = 0xffffffffu;
    }
    return;
  }

  let route_tile = tile_xy.y * tiles_x + tile_xy.x;
  let route_offset = sun_typed_lane_offset(route_tile, max_tiles, lid, false);
  let route_trans = route_offset < arrayLength(&active_tiles) &&
    ((active_tiles[route_offset] & (1u << (lid & 31u))) != 0u);
  if (!route_trans || sun_raw_vsm_unqualified(raw_w)) {
    raw_tint_out[pixel_idx] = 0xffffffffu;
    return;
  }

  var quad_smooth = tag_c >= 4u && q_c.y != 0xffffffffu;
  var tr_c = vec3f(1.0);
  var dist_c = SUN_NO_HIT_DIST;
  if (quad_smooth) {
    tr_c = unpack4x8unorm(q_c.x).rgb;
    let drz_c = unpack2x16float(q_c.y);
    dist_c = drz_c.x;
    let rz_c = drz_c.y;
    let rz_p = textureLoad(contact_depth, vec2i(pixel), 0);
    if (abs(rz_p - rz_c) > max(rz_c * 0.04, 1.0e-4)) {
      quad_smooth = false;
    }
    if (quad_smooth) {
      let has_attenuation = any(tr_c < vec3f(0.985));
      let n0 = wg_quad[q_slot - 1u];
      let n1 = wg_quad[q_slot + 1u];
      let n2 = wg_quad[q_slot - 6u];
      let n3 = wg_quad[q_slot + 6u];
      for (var k = 0u; k < 4u; k++) {
        let qn = select(select(n0, n1, k == 1u), select(n2, n3, k == 3u), k >= 2u);
        if (qn.y == 0xffffffffu) {
          quad_smooth = false;
          break;
        }
        if ((qn.x >> 24u) < 4u) {
          if (has_attenuation) {
            quad_smooth = false;
            break;
          }
        } else {
          let tr_n = unpack4x8unorm(qn.x).rgb;
          if (any(abs(tr_n - tr_c) > vec3f(0.016))) {
            quad_smooth = false;
            break;
          }
        }
      }
    }
  }

  if (quad_smooth) {
    let cwbvh_luma = max(tr_c.x, max(tr_c.y, tr_c.z));
    let final_tint = select(vec3f(1.0), tr_c / max(cwbvh_luma, 1.0e-4), cwbvh_luma > 1.0e-4);
    let final_vis = cwbvh_luma * sun_unpack_raw_vis(raw_w);
    let final_dist = min(dist_c, sun_unpack_raw_dist(raw_w));
    raw_vis_dist[pixel_idx] = sun_pack_raw(final_vis, final_dist, false);
    raw_tint_out[pixel_idx] = pack4x8unorm(vec4f(final_tint, 1.0));
  } else {
    let rslot = atomicAdd(&refine_indirect[3u], 1u);
    if (rslot < arrayLength(&refine_pixels_out)) {
      refine_pixels_out[rslot] = pixel_idx;
      if ((rslot & 63u) == 0u) {
        sun_indirect_bump_group(&refine_indirect, 0u, rslot >> 6u, sun_params.dispatch_limits.x);
      }
    }
  }
}
`;
}

/**
 * Wave 7F Flat-64 Adaptive Transmissive Boundary Refiner (`SunShadow/Cwbvh8TransRefine`,
 * WG 64 100%-active compacted pixels, indirect @ tile_indirect + 48):
 * Traces exact full-res `transOnly` CWBVH-8 rays strictly on boundary/edge/curved-glass/depth-seam
 * pixels compacted by `Cwbvh8TransResolve`.
 */
export function sunShadowCwbvh8TransRefineWgsl(
  hasRt2 = true,
  independentSource = false,
  partial = false
): string {
  const rt2ReadWgsl = hasRt2
    ? /* wgsl */ `
  let rt2_xy = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  let rt2_y = rt2_xy.y;
  let is_translucent = (rt2_y & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u;
  let geometry_normal = deferred_unpack_oct8((rt2_y >> 8u) & 0xffffu);
  let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2_xy.x));
`
    : /* wgsl */ `
  let is_translucent = false;
  let geometry_normal = sun_reconstruct_normal_2tap(pixel, dims, position, cam_pos, contact_depth, settings.inverse_view_projection);
  let mapped_normal = geometry_normal;
`;
  return giMissingLeafFeedbackWgsl(/* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SUN_SHADOW_V2_COMMON_WGSL}
${SUN_SHADOW_COMPACT_LIST_WGSL}
${hasRt2 ? "" : SUN_SHADOW_NORMAL_2TAP_WGSL}
${giCwbvh8ShadowInlineWgsl(true, 64, 1, true, true, true, false, false, undefined, false, false, false, false, false, 1, partial, true)}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
${hasRt2 ? "@group(0) @binding(1) var deferred_rt2: texture_2d<u32>;" : ""}
${independentSource && hasRt2 ? SUN_INDEPENDENT_SOURCE_SUPPORT_WGSL : ""}
@group(0) @binding(2) var contact_depth: texture_depth_2d;
@group(0) @binding(3) var<uniform> sun_params: SunShadowV2Params;
${SUN_SHADOW_PARAMS_QUERY_WGSL}
@group(0) @binding(4) var<storage, read> refine_pixels: array<u32>;
@group(0) @binding(5) var<storage, read_write> raw_vis_dist: array<u32>;
@group(0) @binding(6) var<storage, read_write> raw_tint_out: array<u32>;
@group(0) @binding(7) var<storage, read> refine_indirect: array<u32>;

var<workgroup> wg_trans_min: array<vec3f, ${SUN_SHADOW_V2_MAX_TRANS_BOXES}>;
var<workgroup> wg_trans_max: array<vec3f, ${SUN_SHADOW_V2_MAX_TRANS_BOXES}>;
var<workgroup> wg_trans_cnt: u32;

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(num_workgroups) wg_count: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let box_cnt = select(
    0u,
    min(bitcast<u32>(sun_params.trans_aabb_max.w), ${SUN_SHADOW_V2_MAX_TRANS_BOXES}u),
    sun_params.trans_aabb_min.w >= 0.5
  );
  if (lid < box_cnt) {
    wg_trans_min[lid] = sun_params.trans_boxes[lid * 2u].xyz - vec3f(0.05);
    wg_trans_max[lid] = sun_params.trans_boxes[lid * 2u + 1u].xyz + vec3f(0.05);
  }
  if (lid == 0u) {
    wg_trans_cnt = box_cnt;
  }
  workgroupBarrier();

  let flat_idx = sun_compact_group_index(wg_id, wg_count) * 64u + lid;
  let refine_cnt = min(refine_indirect[3u], arrayLength(&refine_pixels));
  if (flat_idx >= refine_cnt) {
    return;
  }
  let pixel_idx = refine_pixels[flat_idx];
  let dims = settings.dimensions.xy;
  let pixel = vec2u(pixel_idx % dims.x, pixel_idx / dims.x);
  if (any(pixel >= dims)) {
    return;
  }
  let raw_w = raw_vis_dist[pixel_idx];
  if ((raw_w & 0x80000000u) == 0u) {
    return;
  }

  let reverse_z = textureLoad(contact_depth, vec2i(pixel), 0);
  let cam_pos = settings.camera_position_exposure.xyz;
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let cam_dist = length(position - cam_pos);
  ${rt2ReadWgsl}
  let view_dir = native_safe_normal(cam_pos - position, geometry_normal);
  let sun_face = select(geometry_normal, -geometry_normal, dot(geometry_normal, view_dir) < 0.0);
  let source_mapped = ${independentSource && hasRt2 ? "sun_source_support_normal(pixel, mapped_normal, sun_params.sun_dir_tan.xyz)" : "mapped_normal"};
  let mapped_face = select(source_mapped, -source_mapped, dot(source_mapped, view_dir) < 0.0);

  let flags = sun_params.flags_frame.y;
  let stbn = sun_stbn_2d(pixel, sun_params.flags_frame.x);
  let ray = sun_geometry_query_ray(position, sun_face, mapped_face, cam_dist, stbn, flags, ${hasRt2 ? "true" : "false"});
  let ray_dir = ray.directionFar.xyz;
  let ray_origin = ray.originNear.xyz;
  var ray_t_min = sun_params.range_params.x;
  var ray_t_max = ray.directionFar.w;

  if (sun_params.trans_aabb_min.w >= 0.5) {
    let inv_rd = vec3f(
      select(1.0 / ray_dir.x, 1.0e12, abs(ray_dir.x) < 1.0e-8),
      select(1.0 / ray_dir.y, 1.0e12, abs(ray_dir.y) < 1.0e-8),
      select(1.0 / ray_dir.z, 1.0e12, abs(ray_dir.z) < 1.0e-8)
    );
    var t_enter = 3.4e38;
    var t_leave = -1.0;
    let cnt = wg_trans_cnt;
    if (cnt > 0u) {
      for (var bi = 0u; bi < cnt; bi++) {
        let tb0 = (wg_trans_min[bi] - ray_origin) * inv_rd;
        let tb1 = (wg_trans_max[bi] - ray_origin) * inv_rd;
        let be = max(max(min(tb0.x, tb1.x), min(tb0.y, tb1.y)), min(tb0.z, tb1.z));
        let bl = min(min(max(tb0.x, tb1.x), max(tb0.y, tb1.y)), max(tb0.z, tb1.z));
        if (be <= bl && bl >= ray_t_min && be <= ray_t_max) {
          t_enter = min(t_enter, be);
          t_leave = max(t_leave, bl);
        }
      }
    } else {
      let t0_b = (sun_params.trans_aabb_min.xyz - vec3f(0.05) - ray_origin) * inv_rd;
      let t1_b = (sun_params.trans_aabb_max.xyz + vec3f(0.05) - ray_origin) * inv_rd;
      t_enter = max(max(min(t0_b.x, t1_b.x), min(t0_b.y, t1_b.y)), min(t0_b.z, t1_b.z));
      t_leave = min(min(max(t0_b.x, t1_b.x), max(t0_b.y, t1_b.y)), max(t0_b.z, t1_b.z));
    }
    if (t_leave < ray_t_min || t_enter > ray_t_max || t_enter > t_leave) {
      raw_vis_dist[pixel_idx] = raw_w & 0x7fffffffu;
      raw_tint_out[pixel_idx] = 0xffffffffu;
      return;
    }
    ray_t_min = max(ray_t_min, t_enter);
    ray_t_max = min(ray_t_max, t_leave);
  }

  let tr = sh_trace_shadow_ray(
    ray_origin,
    ray_dir,
    ray_t_min,
    ray_t_max,
    sun_face,
    select(0.0, 0.015, is_translucent),
    ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u,
    lid
  );
  if (tr.w < 0.0) {
    return;
  }

  let tr_rgb = clamp(tr.xyz, vec3f(0.0), vec3f(1.0));
  let cwbvh_luma = max(tr_rgb.x, max(tr_rgb.y, tr_rgb.z));
  let final_tint = select(vec3f(1.0), tr_rgb / max(cwbvh_luma, 1.0e-4), cwbvh_luma > 1.0e-4);
  let final_vis = cwbvh_luma * sun_unpack_raw_vis(raw_w);
  let final_dist = min(tr.w, sun_unpack_raw_dist(raw_w));
  raw_vis_dist[pixel_idx] = sun_pack_raw(final_vis, final_dist, false);
  raw_tint_out[pixel_idx] = pack4x8unorm(vec4f(final_tint, 1.0));
}
`, partial);
}
