/**
 * Authoritative scene-level wind state for the global dual-frame wind field.
 * Holds only CPU input parameters and revision tracking; no GPU resources live here.
 */
export interface FoliageWindSnapshot {
  readonly revision: number;
  /** Normalized horizontal wind direction (X, Z) in world space. */
  readonly direction: readonly [number, number];
  /** Base wind speed in m/s (>= 0). Zero combined with zero gust disables GPU update dispatch. */
  readonly speed: number;
  /** Gust strength multiplier in [0, 4]. */
  readonly gust: number;
  /** Absolute simulation clock in seconds; rendering never advances this clock implicitly. */
  readonly timeSeconds: number;
  /** Spatial gust wave frequency in 1/m (WickedEngine wind.wavesize equivalent). */
  readonly gustFrequency: number;
  /** High-frequency twig/leaf flutter angular frequency in rad/s. */
  readonly flutterFrequency: number;
  /** Periodic world-space XZ repeat tile extent in meters. */
  readonly worldExtent: number;
  /** Hard clamp on per-vertex world-space displacement in meters (also drives conservative culling). */
  readonly maxDisplacement: number;
  /** Gust advection speed across world XZ in m/s. */
  readonly gustSpeed: number;
  /** Primary trunk arc-length bend response scale. */
  readonly trunkStiffness: number;
  /** Secondary branch sway and leaf flutter amplitude scale. */
  readonly flutterAmplitude: number;
}

export interface FoliageWindPatch {
  readonly direction?: readonly [number, number];
  readonly speed?: number;
  readonly gust?: number;
  readonly timeSeconds?: number;
  readonly gustFrequency?: number;
  readonly flutterFrequency?: number;
  readonly worldExtent?: number;
  readonly maxDisplacement?: number;
  readonly gustSpeed?: number;
  readonly trunkStiffness?: number;
  readonly flutterAmplitude?: number;
}

function assertFiniteNonNegative(value: number, label: string, max?: number): number {
  if (!Number.isFinite(value) || value < 0 || (max !== undefined && value > max)) {
    throw new RangeError(`Wind ${label} must be finite and within [0, ${max ?? "inf"}]; got ${value}`);
  }
  return value;
}

function assertFinitePositive(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`Wind ${label} must be finite and positive; got ${value}`);
  }
  return value;
}

function normalizeDirectionXZ(direction: readonly [number, number]): readonly [number, number] {
  const x = direction[0];
  const z = direction[1];
  if (!Number.isFinite(x) || !Number.isFinite(z)) {
    throw new RangeError("Wind direction components must be finite");
  }
  const length = Math.hypot(x, z);
  if (length <= 1e-6) {
    throw new RangeError("Wind direction must have non-zero length");
  }
  return Object.freeze([x / length, z / length] as const);
}

export class FoliageWindInput {
  private directionValue: readonly [number, number] = Object.freeze([1, 0] as const);
  private speedValue = 0;
  private gustValue = 0;
  private timeSecondsValue = 0;
  private gustFrequencyValue = 0.06;
  private flutterFrequencyValue = 5.2;
  private worldExtentValue = 128;
  private maxDisplacementValue = 1.5;
  private gustSpeedValue = 3.5;
  private trunkStiffnessValue = 0.35;
  private flutterAmplitudeValue = 0.08;
  private revisionValue = 0;
  private cachedSnapshot: FoliageWindSnapshot | null = null;

  get revision(): number {
    return this.revisionValue;
  }

  get direction(): readonly [number, number] {
    return this.directionValue;
  }
  set direction(value: readonly [number, number]) {
    this.setDirection(value[0], value[1]);
  }

  get speed(): number {
    return this.speedValue;
  }
  set speed(value: number) {
    this.speedValue = assertFiniteNonNegative(value, "speed", 100);
    this.bump();
  }

  get gust(): number {
    return this.gustValue;
  }
  set gust(value: number) {
    this.gustValue = assertFiniteNonNegative(value, "gust", 4);
    this.bump();
  }

  get timeSeconds(): number {
    return this.timeSecondsValue;
  }
  set timeSeconds(value: number) {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Wind timeSeconds must be finite; got ${value}`);
    }
    this.timeSecondsValue = value;
    this.bump();
  }

  get gustFrequency(): number {
    return this.gustFrequencyValue;
  }
  set gustFrequency(value: number) {
    this.gustFrequencyValue = assertFinitePositive(value, "gustFrequency");
    this.bump();
  }

  get flutterFrequency(): number {
    return this.flutterFrequencyValue;
  }
  set flutterFrequency(value: number) {
    this.flutterFrequencyValue = assertFiniteNonNegative(value, "flutterFrequency", 100);
    this.bump();
  }

  get worldExtent(): number {
    return this.worldExtentValue;
  }
  set worldExtent(value: number) {
    this.worldExtentValue = assertFinitePositive(value, "worldExtent");
    this.bump();
  }

  get maxDisplacement(): number {
    return this.maxDisplacementValue;
  }
  set maxDisplacement(value: number) {
    this.maxDisplacementValue = assertFiniteNonNegative(value, "maxDisplacement", 16);
    this.bump();
  }

  get gustSpeed(): number {
    return this.gustSpeedValue;
  }
  set gustSpeed(value: number) {
    this.gustSpeedValue = assertFiniteNonNegative(value, "gustSpeed", 100);
    this.bump();
  }

  get trunkStiffness(): number {
    return this.trunkStiffnessValue;
  }
  set trunkStiffness(value: number) {
    this.trunkStiffnessValue = assertFiniteNonNegative(value, "trunkStiffness", 8);
    this.bump();
  }

  get flutterAmplitude(): number {
    return this.flutterAmplitudeValue;
  }
  set flutterAmplitude(value: number) {
    this.flutterAmplitudeValue = assertFiniteNonNegative(value, "flutterAmplitude", 4);
    this.bump();
  }

  setDirection(x: number, z: number): void {
    this.directionValue = normalizeDirectionXZ([x, z]);
    this.bump();
  }

  configure(patch: FoliageWindPatch): void {
    const nextDirection =
      patch.direction !== undefined ? normalizeDirectionXZ(patch.direction) : this.directionValue;
    const nextSpeed =
      patch.speed !== undefined ? assertFiniteNonNegative(patch.speed, "speed", 100) : this.speedValue;
    const nextGust =
      patch.gust !== undefined ? assertFiniteNonNegative(patch.gust, "gust", 4) : this.gustValue;
    const nextTime = patch.timeSeconds !== undefined ? patch.timeSeconds : this.timeSecondsValue;
    if (!Number.isFinite(nextTime)) {
      throw new RangeError(`Wind timeSeconds must be finite; got ${nextTime}`);
    }
    const nextGustFrequency =
      patch.gustFrequency !== undefined
        ? assertFinitePositive(patch.gustFrequency, "gustFrequency")
        : this.gustFrequencyValue;
    const nextFlutterFrequency =
      patch.flutterFrequency !== undefined
        ? assertFiniteNonNegative(patch.flutterFrequency, "flutterFrequency", 100)
        : this.flutterFrequencyValue;
    const nextWorldExtent =
      patch.worldExtent !== undefined
        ? assertFinitePositive(patch.worldExtent, "worldExtent")
        : this.worldExtentValue;
    const nextMaxDisplacement =
      patch.maxDisplacement !== undefined
        ? assertFiniteNonNegative(patch.maxDisplacement, "maxDisplacement", 16)
        : this.maxDisplacementValue;
    const nextGustSpeed =
      patch.gustSpeed !== undefined
        ? assertFiniteNonNegative(patch.gustSpeed, "gustSpeed", 100)
        : this.gustSpeedValue;
    const nextTrunkStiffness =
      patch.trunkStiffness !== undefined
        ? assertFiniteNonNegative(patch.trunkStiffness, "trunkStiffness", 8)
        : this.trunkStiffnessValue;
    const nextFlutterAmplitude =
      patch.flutterAmplitude !== undefined
        ? assertFiniteNonNegative(patch.flutterAmplitude, "flutterAmplitude", 4)
        : this.flutterAmplitudeValue;

    this.directionValue = nextDirection;
    this.speedValue = nextSpeed;
    this.gustValue = nextGust;
    this.timeSecondsValue = nextTime;
    this.gustFrequencyValue = nextGustFrequency;
    this.flutterFrequencyValue = nextFlutterFrequency;
    this.worldExtentValue = nextWorldExtent;
    this.maxDisplacementValue = nextMaxDisplacement;
    this.gustSpeedValue = nextGustSpeed;
    this.trunkStiffnessValue = nextTrunkStiffness;
    this.flutterAmplitudeValue = nextFlutterAmplitude;
    this.bump();
  }

  snapshot(): FoliageWindSnapshot {
    if (this.cachedSnapshot === null) {
      this.cachedSnapshot = Object.freeze({
        revision: this.revisionValue,
        direction: this.directionValue,
        speed: this.speedValue,
        gust: this.gustValue,
        timeSeconds: this.timeSecondsValue,
        gustFrequency: this.gustFrequencyValue,
        flutterFrequency: this.flutterFrequencyValue,
        worldExtent: this.worldExtentValue,
        maxDisplacement: this.maxDisplacementValue,
        gustSpeed: this.gustSpeedValue,
        trunkStiffness: this.trunkStiffnessValue,
        flutterAmplitude: this.flutterAmplitudeValue
      });
    }
    return this.cachedSnapshot;
  }

  private bump(): void {
    this.revisionValue++;
    this.cachedSnapshot = null;
  }
}

export function isWindSnapshotActive(snapshot: FoliageWindSnapshot): boolean {
  return (snapshot.speed > 0 || snapshot.gust > 0) && snapshot.maxDisplacement > 0;
}
