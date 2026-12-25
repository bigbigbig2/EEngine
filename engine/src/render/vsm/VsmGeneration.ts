/** CPU transaction for VSM content/projection epochs. Page work stays on GPU. */
export type VsmInvalidationReason =
  | "initial"
  | "device-epoch"
  | "scene"
  | "camera-cut"
  | "sun"
  | "caster-publication"
  | "resize"
  | "page-quantum"
  | "none";
export interface VsmGenerationInput {
  readonly deviceEpoch: number;
  readonly partitionEpoch?: number;
  readonly scene: object;
  readonly sceneRevision: number;
  readonly casterRevision: number;
  /** GPU Scene publications, including direct instance patch/release callers. */
  readonly instanceRevision?: number;
  readonly sourceRevision?: number;
  readonly coverageChanged?: boolean;
  readonly sunDirection: readonly [number, number, number];
  /** Optional angular hysteresis (radians); changes within this angle snap to committed sunDirection. */
  readonly sunDirectionHysteresisRad?: number;
  readonly cameraCut: boolean;
  readonly clipOriginExtent: readonly (readonly [number, number, number, number])[];
  readonly width: number;
  readonly height: number;
  /** Optional foliage WPO state for M4 static/dynamic VSM invalidation. */
  readonly windWpoActive?: boolean;
  readonly windGeneration?: number;
  readonly windMaxDisplacement?: number;
  readonly wpoDisableDistance?: number;
  readonly separateStaticDynamicCache?: boolean;
  readonly wpoOriginKey?: string;
  readonly impostorShadowActive?: boolean;
}
export interface VsmGenerationState {
  readonly generation: number;
  readonly projectionEpoch: number;
  /** Advances when caster spatial coverage (footprint/clip/WPO config) may change. */
  readonly coverageEpoch: number;
  /** Advances when caster shadow content (transforms, residency, wind phase, masks) may change. */
  readonly contentEpoch: number;
  readonly frameSerial: number;
  readonly deviceEpoch: number;
  readonly sceneRevision: number;
  readonly casterRevision: number;
  readonly reason: VsmInvalidationReason;
  readonly reasonMask: number;
  readonly fullInvalidate: boolean;
  readonly temporalInvalidate: boolean;
  readonly pageQuantumChanged: boolean;
  readonly resized: boolean;
  readonly rebuildDepth: boolean;
  /** Residency changes affect local content, not the authored caster extent. */
  readonly rebuildDepthRange: boolean;
  readonly invalidateMask: boolean;
  /** True when VSM WPO parameters/origin/mode changed and spatial coverage should refresh. */
  readonly wpoConfigChanged: boolean;
  /** A real shadow-caster route change must not expose obsolete clean pairs. */
  readonly impostorShadowRouteChanged?: boolean;
}
const REASONS: VsmInvalidationReason[] = [
  "initial",
  "device-epoch",
  "scene",
  "camera-cut",
  "sun",
  "caster-publication",
  "resize",
  "page-quantum"
];
export function vsmInvalidationReasonMask(reason: VsmInvalidationReason): number {
  const index = REASONS.indexOf(reason);
  return index < 0 ? 0 : 1 << index;
}
function advance(value: number): number {
  if (value >= 0xfffffffe) {
    throw new RangeError("VSM epoch exhausted; recreate the device owner namespace");
  }
  return value + 1;
}
/** prepare has no submitted side effects; abort retains the previous epoch/window. */
export class VsmGeneration {
  private generation = 1;
  private projectionEpoch = 1;
  private coverageEpoch = 1;
  private contentEpoch = 1;
  private frameSerial = 0;
  private previous: VsmGenerationInput | null = null;
  private pending: { state: VsmGenerationState; input: VsmGenerationInput } | null = null;
  private forced = true;
  private invalidationSerial = 0;
  private preparedInvalidationSerial = 0;
  get currentGeneration(): number {
    return this.generation;
  }
  get currentProjectionEpoch(): number {
    return this.projectionEpoch;
  }
  get currentCoverageEpoch(): number {
    return this.coverageEpoch;
  }
  get currentContentEpoch(): number {
    return this.contentEpoch;
  }
  /** Snap sunDirection to the last committed direction while within angular hysteresis (prevents cache thrash & swimming). */
  resolveSunDirection(
    sunDirection: readonly [number, number, number],
    hysteresisRad: number
  ): readonly [number, number, number] {
    const prev = this.previous?.sunDirection;
    if (prev === undefined || !(hysteresisRad > 0)) {
      return sunDirection;
    }
    const lenA = Math.hypot(sunDirection[0], sunDirection[1], sunDirection[2]);
    const lenB = Math.hypot(prev[0], prev[1], prev[2]);
    if (!(lenA > 1e-6) || !(lenB > 1e-6)) {
      return sunDirection;
    }
    const cosAngle =
      (sunDirection[0] * prev[0] + sunDirection[1] * prev[1] + sunDirection[2] * prev[2]) / (lenA * lenB);
    return cosAngle >= Math.cos(hysteresisRad) ? prev : sunDirection;
  }
  invalidate(): void {
    this.forced = true;
    this.invalidationSerial = advance(this.invalidationSerial);
  }
  prepare(input: VsmGenerationInput): VsmGenerationState {
    if (this.pending !== null) {
      throw new Error("VSM already has a pending frame");
    }
    for (const value of [
      input.deviceEpoch,
      input.partitionEpoch ?? 0,
      input.sceneRevision,
      input.casterRevision,
      input.instanceRevision ?? 0,
      input.sourceRevision ?? 0
    ]) {
      if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
        throw new RangeError("VSM revision must be uint32");
      }
    }
    if (
      ![input.width, input.height].every((value) => Number.isSafeInteger(value) && value > 0) ||
      !input.sunDirection.every(Number.isFinite) ||
      !input.clipOriginExtent.every((level) => level.every(Number.isFinite))
    ) {
      throw new RangeError("VSM frame inputs must be finite with positive render extent");
    }
    const previous = this.previous;
    const deviceChanged = previous !== null && previous.deviceEpoch !== input.deviceEpoch;
    const partitionChanged =
      previous !== null && (previous.partitionEpoch ?? 0) !== (input.partitionEpoch ?? 0);
    const sceneChanged = previous !== null && previous.scene !== input.scene;
    const effectiveSun =
      input.sunDirectionHysteresisRad && input.sunDirectionHysteresisRad > 0
        ? this.resolveSunDirection(input.sunDirection, input.sunDirectionHysteresisRad)
        : input.sunDirection;
    const sunChanged =
      previous !== null &&
      effectiveSun.some((value, i) => Math.fround(value) !== Math.fround(previous.sunDirection[i]!));
    const casterChanged =
      input.coverageChanged === true ||
      (previous !== null &&
        (previous.casterRevision !== input.casterRevision ||
          previous.instanceRevision !== input.instanceRevision ||
          previous.sourceRevision !== input.sourceRevision ||
          previous.sceneRevision !== input.sceneRevision));
    const prevWindWpoActive = previous?.windWpoActive === true;
    const currWindWpoActive = input.windWpoActive === true;
    const wpoActiveOrExiting = currWindWpoActive || prevWindWpoActive;
    const wpoConfigChanged =
      previous !== null &&
      wpoActiveOrExiting &&
      (prevWindWpoActive !== currWindWpoActive ||
        (previous.wpoDisableDistance ?? 0) !== (input.wpoDisableDistance ?? 0) ||
        (previous.separateStaticDynamicCache ?? false) !== (input.separateStaticDynamicCache ?? false) ||
        (previous.windMaxDisplacement ?? 0) !== (input.windMaxDisplacement ?? 0) ||
        (previous.wpoOriginKey ?? "") !== (input.wpoOriginKey ?? ""));
    const windPhaseChanged =
      previous !== null &&
      currWindWpoActive &&
      (previous.windGeneration ?? 0) !== (input.windGeneration ?? 0);
    const windInvalidation = wpoConfigChanged || windPhaseChanged;
    const profileChanged =
      previous !== null &&
      (previous.clipOriginExtent.length !== input.clipOriginExtent.length ||
        input.clipOriginExtent.some((level, i) => level[2] !== previous.clipOriginExtent[i]?.[2]));
    const pageQuantumChanged =
      previous !== null &&
      input.clipOriginExtent.some(
        (level, i) =>
          level[0] !== previous.clipOriginExtent[i]?.[0] || level[1] !== previous.clipOriginExtent[i]?.[1]
      );
    const resized = previous !== null && (previous.width !== input.width || previous.height !== input.height);
    const impostorShadowRouteChanged = previous !== null &&
      Boolean(previous.impostorShadowActive) !== Boolean(input.impostorShadowActive);
    const fullInvalidate =
      impostorShadowRouteChanged ||
      this.forced ||
      previous === null ||
      deviceChanged ||
      partitionChanged ||
      sceneChanged ||
      sunChanged ||
      profileChanged;
    const reason: VsmInvalidationReason =
      this.forced || previous === null
        ? "initial"
        : deviceChanged
          ? "device-epoch"
          : sceneChanged
            ? "scene"
            : sunChanged || profileChanged || partitionChanged
              ? "sun"
              : casterChanged || windInvalidation || impostorShadowRouteChanged
                ? "caster-publication"
                : pageQuantumChanged
                  ? "page-quantum"
                  : resized
                    ? "resize"
                    : input.cameraCut
                      ? "camera-cut"
                      : "none";
    const rebuildDepth = fullInvalidate || casterChanged || windInvalidation;
    const coverageChangedEpoch =
      fullInvalidate || pageQuantumChanged || wpoConfigChanged || casterChanged;
    const state: VsmGenerationState = Object.freeze({
      generation: fullInvalidate ? advance(this.generation) : this.generation,
      projectionEpoch: fullInvalidate ? advance(this.projectionEpoch) : this.projectionEpoch,
      coverageEpoch: coverageChangedEpoch ? advance(this.coverageEpoch) : this.coverageEpoch,
      contentEpoch: rebuildDepth ? advance(this.contentEpoch) : this.contentEpoch,
      frameSerial: advance(this.frameSerial),
      deviceEpoch: input.deviceEpoch,
      sceneRevision: input.sceneRevision,
      casterRevision: input.casterRevision,
      reason,
      reasonMask: vsmInvalidationReasonMask(reason),
      fullInvalidate,
      rebuildDepth,
      rebuildDepthRange:
        fullInvalidate ||
        (previous !== null &&
          (previous.casterRevision !== input.casterRevision ||
            previous.instanceRevision !== input.instanceRevision ||
            previous.sceneRevision !== input.sceneRevision ||
            (currWindWpoActive &&
              (!prevWindWpoActive ||
                (input.windMaxDisplacement ?? 0) > (previous.windMaxDisplacement ?? 0))))),
      invalidateMask: input.coverageChanged === true,
      temporalInvalidate: fullInvalidate || input.cameraCut || resized,
      pageQuantumChanged,
      resized,
      wpoConfigChanged,
      impostorShadowRouteChanged
    });
    this.pending = {
      state,
      input: {
        ...input,
        sunDirection: [...effectiveSun],
        clipOriginExtent: input.clipOriginExtent.map(
          (level) => [...level] as [number, number, number, number]
        )
      }
    };
    this.preparedInvalidationSerial = this.invalidationSerial;
    return state;
  }
  commit(state: VsmGenerationState): void {
    if (this.pending?.state !== state) {
      throw new Error("VSM commit does not own the pending frame");
    }
    this.previous = this.pending.input;
    this.generation = state.generation;
    this.projectionEpoch = state.projectionEpoch;
    this.coverageEpoch = state.coverageEpoch;
    this.contentEpoch = state.contentEpoch;
    this.frameSerial = state.frameSerial;
    this.pending = null;
    this.forced = this.preparedInvalidationSerial !== this.invalidationSerial;
  }
  abort(): void {
    this.pending = null;
  }
}
