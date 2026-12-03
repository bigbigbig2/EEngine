/**
 * W6 Thunderstorm Lightning Director (`LightningDirector`).
 *
 * Pure deterministic simulation & event emitter owned by `WeatherController` (zero GPU/audio deps):
 * - Deterministic seeded Poisson arrival scheduler driven by preset `frequency` & `activity`
 * - Multi-peak physical return-stroke envelope (1-3 peaks across 150-400 ms) + 250 ms post-pulse
 *   exposure-hold tail window feeding `GpuRadiometryPass` Anchor A7 upward-adaptation freeze
 * - Two strike modes: `sheet` (~65% intra-cloud cumulonimbus illumination) and `cloud-to-ground`
 *   (~35% forked plasma channel from cloud base to 300-4500 m ground inside the camera forward cone)
 * - 4-way photometric coupling: CloudView point light, FogView/height_fog flash, Atmosphere sky/IBL
 *   flash, and compact midpoint-displacement forked bolt geometry (< 64 KiB, strictly null when idle)
 * - Emits pure-data `LightningEvent` with `thunderDelaySeconds = distance / 343.0` for optional audio
 */
import type { Vec3Tuple } from "./WeatherPresets.js";

export type LightningStrikeType = "sheet" | "cloud-to-ground";

export const LIGHTNING_SPEED_OF_SOUND_MPS = 343.0;
export const LIGHTNING_EXPOSURE_HOLD_TAIL_SECONDS = 0.25;
export const LIGHTNING_MIN_DURATION_SECONDS = 0.15;
export const LIGHTNING_MAX_DURATION_SECONDS = 0.40;
export const LIGHTNING_MAX_BOLT_SEGMENTS = 512;
export const LIGHTNING_BOLT_SEGMENT_FLOATS = 8;
export const LIGHTNING_BOLT_SEGMENT_BYTES = LIGHTNING_BOLT_SEGMENT_FLOATS * 4;
export const LIGHTNING_BOLT_MAX_BUFFER_BYTES = LIGHTNING_MAX_BOLT_SEGMENTS * LIGHTNING_BOLT_SEGMENT_BYTES;

const DEFAULT_LIGHTNING_SEED = 0x57364c54;
const CLOUD_LIGHT_COLOR: Vec3Tuple = Object.freeze([0.74, 0.85, 1.0] as const);
const BOLT_CORE_COLOR: Vec3Tuple = Object.freeze([1.0, 0.97, 1.0] as const);
const BOLT_CORONA_COLOR: Vec3Tuple = Object.freeze([0.48, 0.68, 1.0] as const);
const ZERO_VEC3: Vec3Tuple = Object.freeze([0, 0, 0] as const);
const DEG2RAD = Math.PI / 180;

export interface LightningReturnStrokePeak {
  readonly timeNormalized: number;
  readonly amplitude: number;
  readonly decaySeconds: number;
}

export interface LightningEvent {
  readonly id: number;
  readonly type: LightningStrikeType;
  readonly worldPosition: Vec3Tuple;
  readonly strikeGroundPosition: Vec3Tuple;
  readonly peakIntensity: number;
  readonly durationSeconds: number;
  readonly distanceMeters: number;
  readonly thunderDelaySeconds: number;
}

export type LightningEventListener = (event: LightningEvent) => void;

export interface LightningTriggerOptions {
  readonly type?: LightningStrikeType;
  readonly worldPosition?: Vec3Tuple;
  readonly strikeGroundPosition?: Vec3Tuple;
  readonly peakIntensity?: number;
  readonly durationSeconds?: number;
  readonly distanceMeters?: number;
  readonly azimuthOffsetDeg?: number;
  readonly cloudBaseAltitudeM?: number;
  readonly cloudThicknessM?: number;
  readonly daylightFactor?: number;
}

export interface LightningBoltGeometry {
  readonly id: number;
  readonly segmentCount: number;
  /** Packed as `segmentCount * 8` floats: [x0, y0, z0, halfWidthM, x1, y1, z1, relativeIntensity]. */
  readonly segmentData: Float32Array<ArrayBuffer>;
  readonly topPosition: Vec3Tuple;
  readonly groundPosition: Vec3Tuple;
  readonly coreColor: Vec3Tuple;
  readonly coronaColor: Vec3Tuple;
}

export interface LightningCloudLightState {
  readonly position: Vec3Tuple;
  readonly radius: number;
  readonly color: Vec3Tuple;
  readonly intensity: number;
}

export interface LightningFrameState {
  readonly active: boolean;
  readonly exposureHold: boolean;
  readonly strikeId: number;
  readonly strikeType: LightningStrikeType | null;
  readonly envelope: number;
  readonly cloudLight: LightningCloudLightState;
  readonly fogFlashRgb: Vec3Tuple;
  readonly skyFlash: number;
  readonly activeBolt: LightningBoltGeometry | null;
  readonly lastEvent: LightningEvent | null;
}

export interface LightningUpdateConfig {
  readonly enabled: boolean;
  readonly frequency: number;
  readonly activity: number;
  readonly cloudBaseAltitudeM: number;
  readonly cloudThicknessM: number;
  readonly daylightFactor?: number;
}

interface ActiveStrikeInternal {
  readonly event: LightningEvent;
  readonly peaks: readonly LightningReturnStrokePeak[];
  readonly cloudLightPosition: Vec3Tuple;
  readonly cloudLightRadius: number;
  readonly bolt: LightningBoltGeometry | null;
  daylightFactor: number;
  elapsed: number;
}

const IDLE_CLOUD_LIGHT: LightningCloudLightState = Object.freeze({
  position: ZERO_VEC3,
  radius: 0,
  color: CLOUD_LIGHT_COLOR,
  intensity: 0,
});

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v) || v < lo) {
    return lo;
  }
  if (v > hi) {
    return hi;
  }
  return v;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / Math.max(e1 - e0, 1e-6), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Deterministic 32-bit mulberry32 PRNG returning floats in [0, 1). */
class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = (seed >>> 0) || DEFAULT_LIGHTNING_SEED;
  }

  reset(seed: number): void {
    this.state = (seed >>> 0) || DEFAULT_LIGHTNING_SEED;
  }

  next(): number {
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  range(lo: number, hi: number): number {
    return lo + (hi - lo) * this.next();
  }

  signed(): number {
    return this.next() * 2.0 - 1.0;
  }
}

/**
 * Evaluates a multi-peak physical lightning return-stroke envelope.
 * Guarantees finite values >= 0, crisp onset at t=0 so immediate captures see the flash,
 * distinct multi-stroke peaks, and strict 0 for elapsed >= durationSeconds.
 */
export function evaluateLightningEnvelope(
  elapsedSeconds: number,
  durationSeconds: number,
  peaks: readonly LightningReturnStrokePeak[]
): number {
  if (
    !Number.isFinite(elapsedSeconds) ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0 ||
    elapsedSeconds < 0 ||
    elapsedSeconds >= durationSeconds
  ) {
    return 0;
  }

  let value = 0;
  for (let i = 0; i < peaks.length; i++) {
    const peak = peaks[i]!;
    const center = peak.timeNormalized * durationSeconds;
    const dt = elapsedSeconds - center;
    let pulse: number;
    if (dt < 0) {
      // Razor-sharp stepped-leader ionization rise (~10 ms); first peak already bright at t=0
      const riseTau = i === 0 ? 0.018 : 0.008;
      const ratio = dt / riseTau;
      pulse = Math.exp(-ratio * ratio);
    } else {
      const decayTau = Math.max(peak.decaySeconds, 0.012);
      pulse = Math.exp(-dt / decayTau);
    }
    value = Math.max(value, peak.amplitude * pulse);
  }

  const endFade = 1.0 - smoothstep(durationSeconds * 0.86, durationSeconds, elapsedSeconds);
  const result = value * endFade;
  return Number.isFinite(result) && result > 1e-5 ? result : 0;
}

function buildReturnStrokePeaks(rng: SeededRng, durationSeconds: number, type: LightningStrikeType): LightningReturnStrokePeak[] {
  const count = type === "cloud-to-ground" ? (rng.next() < 0.65 ? 3 : 2) : rng.next() < 0.55 ? 2 : 3;
  const peaks: LightningReturnStrokePeak[] = [
    {
      timeNormalized: 0.035,
      amplitude: 1.0,
      decaySeconds: clamp(durationSeconds * rng.range(0.16, 0.23), 0.032, 0.085),
    },
  ];
  if (count >= 2) {
    peaks.push({
      timeNormalized: rng.range(0.36, 0.48),
      amplitude: rng.range(0.72, 0.94),
      decaySeconds: clamp(durationSeconds * rng.range(0.14, 0.21), 0.028, 0.075),
    });
  }
  if (count >= 3) {
    peaks.push({
      timeNormalized: rng.range(0.68, 0.78),
      amplitude: rng.range(0.42, 0.66),
      decaySeconds: clamp(durationSeconds * rng.range(0.11, 0.17), 0.024, 0.062),
    });
  }
  return peaks;
}

interface PolyPoint {
  x: number;
  y: number;
  z: number;
}

function subdividePolyline(
  start: PolyPoint,
  end: PolyPoint,
  levels: number,
  jitterRatio: number,
  taperEnds: boolean,
  rng: SeededRng
): PolyPoint[] {
  let pts: PolyPoint[] = [start, end];
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dz = end.z - start.z;
  const len = Math.max(Math.hypot(dx, dy, dz), 1e-3);
  const ux = dx / len;
  const uy = dy / len;
  const uz = dz / len;

  // Orthonormal basis perpendicular to segment axis
  let ax = 1;
  let ay = 0;
  let az = 0;
  if (Math.abs(ux) > 0.85) {
    ax = 0;
    ay = 0;
    az = 1;
  }
  let px = uy * az - uz * ay;
  let py = uz * ax - ux * az;
  let pz = ux * ay - uy * ax;
  const pLen = Math.max(Math.hypot(px, py, pz), 1e-6);
  px /= pLen;
  py /= pLen;
  pz /= pLen;
  const qx = uy * pz - uz * py;
  const qy = uz * px - ux * pz;
  const qz = ux * py - uy * px;

  let dispScale = len * jitterRatio;
  for (let lvl = 0; lvl < levels; lvl++) {
    const next: PolyPoint[] = new Array(pts.length * 2 - 1);
    const segCount = pts.length - 1;
    for (let i = 0; i < segCount; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      next[i * 2] = a;
      const frac = (i + 0.5) / segCount;
      // Preserve both cloud anchor and ground impact point smoothly
      const taper = taperEnds ? Math.sin(Math.PI * frac) : 0.35 + 0.65 * Math.sin(Math.PI * frac);
      const offP = rng.signed() * dispScale * taper;
      const offQ = rng.signed() * dispScale * taper;
      next[i * 2 + 1] = {
        x: 0.5 * (a.x + b.x) + px * offP + qx * offQ,
        y: 0.5 * (a.y + b.y) + py * offP + qy * offQ,
        z: 0.5 * (a.z + b.z) + pz * offP + qz * offQ,
      };
    }
    next[next.length - 1] = pts[pts.length - 1]!;
    pts = next;
    dispScale *= 0.54;
  }
  return pts;
}

/**
 * Generates a deterministic recursive midpoint-displacement forked lightning bolt
 * (64 main trunk segments + 3 levels of downward-biased capillary forks, capped <= 512 segments).
 */
export function generateLightningBoltGeometry(
  id: number,
  topPosition: Vec3Tuple,
  groundPosition: Vec3Tuple,
  seed: number
): LightningBoltGeometry {
  const rng = new SeededRng(seed ^ Math.imul(id | 1, 0x9e3779b1));
  const raw = new Float32Array(LIGHTNING_MAX_BOLT_SEGMENTS * LIGHTNING_BOLT_SEGMENT_FLOATS);
  let segmentCount = 0;

  const pushSegment = (a: PolyPoint, b: PolyPoint, halfWidthM: number, energy: number): void => {
    if (segmentCount >= LIGHTNING_MAX_BOLT_SEGMENTS) {
      return;
    }
    const base = segmentCount * LIGHTNING_BOLT_SEGMENT_FLOATS;
    raw[base] = a.x;
    raw[base + 1] = a.y;
    raw[base + 2] = a.z;
    raw[base + 3] = halfWidthM;
    raw[base + 4] = b.x;
    raw[base + 5] = b.y;
    raw[base + 6] = b.z;
    raw[base + 7] = energy;
    segmentCount++;
  };

  const totalHeight = Math.max(Math.abs(topPosition[1] - groundPosition[1]), 120.0);
  const trunkBaseWidthM = clamp(totalHeight * 0.0014, 0.85, 2.2);
  const topPt: PolyPoint = { x: topPosition[0], y: topPosition[1], z: topPosition[2] };
  const groundPt: PolyPoint = { x: groundPosition[0], y: groundPosition[1], z: groundPosition[2] };

  // Main trunk: 2^6 = 64 segments (midpoint displacement)
  const mainPts = subdividePolyline(topPt, groundPt, 6, 0.24, true, rng);
  for (let i = 0; i < mainPts.length - 1; i++) {
    const t = i / (mainPts.length - 1);
    const widthM = trunkBaseWidthM * (1.12 - 0.34 * t + 0.12 * rng.next());
    const energy = 0.92 + 0.16 * (1.0 - Math.abs(t * 2.0 - 1.0));
    pushSegment(mainPts[i]!, mainPts[i + 1]!, widthM, energy);
  }

  interface PendingBranch {
    readonly origin: PolyPoint;
    readonly dirX: number;
    readonly dirY: number;
    readonly dirZ: number;
    readonly lengthM: number;
    readonly widthM: number;
    readonly energy: number;
    readonly depth: number;
  }

  const queue: PendingBranch[] = [];
  // Primary forks off upper/mid/lower main trunk (7-9 dramatic forked branches)
  const primaryCount = 7 + Math.floor(rng.next() * 3);
  for (let b = 0; b < primaryCount; b++) {
    const idx = Math.floor(rng.range(0.08, 0.78) * (mainPts.length - 2));
    const origin = mainPts[idx]!;
    const remainingH = Math.max(origin.y - groundPosition[1], 80.0);
    const phi = rng.range(0, Math.PI * 2);
    const spread = rng.range(0.38, 0.78);
    const dy = -Math.sqrt(Math.max(0.18, 1.0 - spread * spread));
    const dx = Math.cos(phi) * spread;
    const dz = Math.sin(phi) * spread;
    const len = remainingH * rng.range(0.28, 0.56);
    queue.push({
      origin,
      dirX: dx,
      dirY: dy,
      dirZ: dz,
      lengthM: len,
      widthM: trunkBaseWidthM * rng.range(0.46, 0.62),
      energy: rng.range(0.50, 0.68),
      depth: 1,
    });
  }

  // Expand up to 3 branch depth levels (primary -> secondary -> fine capillary twigs)
  let head = 0;
  while (head < queue.length && segmentCount < LIGHTNING_MAX_BOLT_SEGMENTS - 8) {
    const branch = queue[head++]!;
    const endPt: PolyPoint = {
      x: branch.origin.x + branch.dirX * branch.lengthM,
      y: Math.max(groundPosition[1] + 8.0, branch.origin.y + branch.dirY * branch.lengthM),
      z: branch.origin.z + branch.dirZ * branch.lengthM,
    };
    const levels = branch.depth === 1 ? 4 : branch.depth === 2 ? 3 : 2;
    const pts = subdividePolyline(branch.origin, endPt, levels, 0.25, false, rng);
    for (let i = 0; i < pts.length - 1; i++) {
      const frac = i / Math.max(pts.length - 1, 1);
      const fade = 1.0 - frac * 0.68;
      pushSegment(pts[i]!, pts[i + 1]!, branch.widthM * (0.45 + 0.55 * fade), branch.energy * fade);
    }

    if (branch.depth < 3 && segmentCount < LIGHTNING_MAX_BOLT_SEGMENTS - 16) {
      const childCount = branch.depth === 1 ? 2 : 1;
      for (let c = 0; c < childCount; c++) {
        const splitIdx = Math.max(1, Math.floor(rng.range(0.25, 0.72) * (pts.length - 1)));
        const childOrigin = pts[splitIdx]!;
        const yaw = rng.range(-1.1, 1.1);
        const cosY = Math.cos(yaw);
        const sinY = Math.sin(yaw);
        const ndx = branch.dirX * cosY - branch.dirZ * sinY + rng.signed() * 0.25;
        const ndz = branch.dirX * sinY + branch.dirZ * cosY + rng.signed() * 0.25;
        const ndy = Math.min(-0.35, branch.dirY - rng.range(0.05, 0.25));
        const nLen = Math.max(Math.hypot(ndx, ndy, ndz), 1e-6);
        queue.push({
          origin: childOrigin,
          dirX: ndx / nLen,
          dirY: ndy / nLen,
          dirZ: ndz / nLen,
          lengthM: branch.lengthM * rng.range(0.45, 0.68),
          widthM: branch.widthM * 0.62,
          energy: branch.energy * 0.58,
          depth: branch.depth + 1,
        });
      }
    }
  }

  return Object.freeze({
    id,
    segmentCount,
    segmentData: raw.subarray(0, segmentCount * LIGHTNING_BOLT_SEGMENT_FLOATS),
    topPosition: Object.freeze([...topPosition] as const),
    groundPosition: Object.freeze([...groundPosition] as const),
    coreColor: BOLT_CORE_COLOR,
    coronaColor: BOLT_CORONA_COLOR,
  });
}

export class LightningDirector {
  private readonly rng: SeededRng;
  private seedValue: number;
  private nextStrikeId = 1;
  private activeStrike: ActiveStrikeInternal | null = null;
  private lastEventValue: LightningEvent | null = null;
  private cooldownSeconds = -1;
  private cameraPosition: [number, number, number] = [0, 1.7, 0];
  private cameraForward: [number, number, number] = [0, 0, -1];
  private readonly listeners = new Set<LightningEventListener>();
  private cachedState: LightningFrameState | null = null;

  constructor(seed = DEFAULT_LIGHTNING_SEED) {
    this.seedValue = (seed >>> 0) || DEFAULT_LIGHTNING_SEED;
    this.rng = new SeededRng(this.seedValue);
  }

  get seed(): number {
    return this.seedValue;
  }

  /** Resets deterministic PRNG stream & arrival schedule (for reproducible tests & replays). */
  setSeed(seed: number): void {
    if (!Number.isFinite(seed)) {
      throw new RangeError("Lightning seed must be finite");
    }
    this.seedValue = (Math.trunc(seed) >>> 0) || DEFAULT_LIGHTNING_SEED;
    this.rng.reset(this.seedValue);
    this.cooldownSeconds = -1;
    this.nextStrikeId = 1;
    this.activeStrike = null;
    this.lastEventValue = null;
    this.cachedState = null;
  }

  setCameraContext(positionWorld: Vec3Tuple, forwardWorld: Vec3Tuple): void {
    if (
      !positionWorld.every(Number.isFinite) ||
      !forwardWorld.every(Number.isFinite)
    ) {
      return;
    }
    this.cameraPosition[0] = positionWorld[0];
    this.cameraPosition[1] = positionWorld[1];
    this.cameraPosition[2] = positionWorld[2];
    const hLen = Math.hypot(forwardWorld[0], forwardWorld[2]);
    if (hLen > 1e-4) {
      this.cameraForward[0] = forwardWorld[0] / hLen;
      this.cameraForward[1] = 0;
      this.cameraForward[2] = forwardWorld[2] / hLen;
    }
  }

  onLightning(listener: LightningEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Immediately clears active strike, exposure-hold tail, and photometric slots (Anchor A5). */
  reset(): void {
    this.activeStrike = null;
    this.cooldownSeconds = -1;
    this.cachedState = null;
  }

  /** Deterministically triggers a lightning strike immediately and emits `LightningEvent`. */
  trigger(options: LightningTriggerOptions = {}): LightningEvent {
    const type: LightningStrikeType =
      options.type ?? (this.rng.next() < 0.65 ? "sheet" : "cloud-to-ground");
    const cloudBaseM = clamp(options.cloudBaseAltitudeM ?? 1400, 350, 5000);
    const cloudThickM = clamp(options.cloudThicknessM ?? 3200, 400, 8000);

    const camX = this.cameraPosition[0];
    const camY = this.cameraPosition[1];
    const camZ = this.cameraPosition[2];
    const fwdX = this.cameraForward[0];
    const fwdZ = this.cameraForward[2];
    const rightX = -fwdZ;
    const rightZ = fwdX;

    let worldPosition: Vec3Tuple;
    let strikeGroundPosition: Vec3Tuple;
    let cloudLightPosition: Vec3Tuple;
    let cloudLightRadius: number;

    if (type === "sheet") {
      if (options.worldPosition) {
        worldPosition = Object.freeze([...options.worldPosition] as const);
      } else {
        const dist = clamp(options.distanceMeters ?? this.rng.range(1100, 4600), 300, 12000);
        const angle = (options.azimuthOffsetDeg ?? this.rng.range(-44, 44)) * DEG2RAD;
        const dirX = fwdX * Math.cos(angle) + rightX * Math.sin(angle);
        const dirZ = fwdZ * Math.cos(angle) + rightZ * Math.sin(angle);
        const alt = cloudBaseM + cloudThickM * this.rng.range(0.28, 0.65);
        worldPosition = Object.freeze([camX + dirX * dist, alt, camZ + dirZ * dist] as const);
      }
      strikeGroundPosition = options.strikeGroundPosition
        ? Object.freeze([...options.strikeGroundPosition] as const)
        : Object.freeze([worldPosition[0], 0, worldPosition[2]] as const);
      cloudLightPosition = worldPosition;
      cloudLightRadius = this.rng.range(1700, 2700);
    } else {
      if (options.strikeGroundPosition) {
        strikeGroundPosition = Object.freeze([...options.strikeGroundPosition] as const);
      } else {
        const dist = clamp(options.distanceMeters ?? this.rng.range(450, 2400), 120, 4500);
        const angle = (options.azimuthOffsetDeg ?? this.rng.range(-24, 24)) * DEG2RAD;
        const dirX = fwdX * Math.cos(angle) + rightX * Math.sin(angle);
        const dirZ = fwdZ * Math.cos(angle) + rightZ * Math.sin(angle);
        strikeGroundPosition = Object.freeze([
          camX + dirX * dist,
          0,
          camZ + dirZ * dist,
        ] as const);
      }

      if (options.worldPosition) {
        worldPosition = Object.freeze([...options.worldPosition] as const);
      } else {
        const topAlt = Math.max(cloudBaseM + cloudThickM * 0.14, strikeGroundPosition[1] + 550);
        const lateralJitter = Math.min(topAlt * 0.12, 240);
        worldPosition = Object.freeze([
          strikeGroundPosition[0] + this.rng.signed() * lateralJitter,
          topAlt,
          strikeGroundPosition[2] + this.rng.signed() * lateralJitter,
        ] as const);
      }
      cloudLightPosition = Object.freeze([
        worldPosition[0],
        Math.max(worldPosition[1], cloudBaseM + cloudThickM * 0.22),
        worldPosition[2],
      ] as const);
      cloudLightRadius = this.rng.range(1900, 2900);
    }

    const durationSeconds = clamp(
      options.durationSeconds ??
        (type === "cloud-to-ground" ? this.rng.range(0.24, 0.38) : this.rng.range(0.18, 0.34)),
      LIGHTNING_MIN_DURATION_SECONDS,
      LIGHTNING_MAX_DURATION_SECONDS
    );
    const peakIntensity = clamp(
      options.peakIntensity ?? (type === "cloud-to-ground" ? this.rng.range(1.05, 1.45) : this.rng.range(0.85, 1.25)),
      0.1,
      4.0
    );

    const refPos = type === "cloud-to-ground" ? strikeGroundPosition : worldPosition;
    const distanceMeters = Math.hypot(refPos[0] - camX, refPos[1] - camY, refPos[2] - camZ);
    const id = this.nextStrikeId++;
    const event: LightningEvent = Object.freeze({
      id,
      type,
      worldPosition,
      strikeGroundPosition,
      peakIntensity,
      durationSeconds,
      distanceMeters,
      thunderDelaySeconds: distanceMeters / LIGHTNING_SPEED_OF_SOUND_MPS,
    });

    const peaks = buildReturnStrokePeaks(this.rng, durationSeconds, type);
    const bolt =
      type === "cloud-to-ground"
        ? generateLightningBoltGeometry(id, worldPosition, strikeGroundPosition, this.seedValue)
        : null;

    this.activeStrike = {
      event,
      peaks,
      cloudLightPosition,
      cloudLightRadius,
      bolt,
      daylightFactor: clamp(options.daylightFactor ?? 0, 0, 1),
      elapsed: 0,
    };
    this.lastEventValue = event;
    this.cachedState = null;

    for (const listener of this.listeners) {
      listener(event);
    }
    return event;
  }

  update(dtSeconds: number, config: LightningUpdateConfig): LightningFrameState {
    if (!Number.isFinite(dtSeconds) || dtSeconds < 0) {
      throw new RangeError("LightningDirector.update dtSeconds must be finite and >= 0");
    }

    if (!config.enabled) {
      if (this.activeStrike !== null || this.cooldownSeconds >= 0) {
        this.activeStrike = null;
        this.cooldownSeconds = -1;
        this.cachedState = null;
      }
      return this.state();
    }

    if (this.activeStrike !== null) {
      this.activeStrike.elapsed += dtSeconds;
      if (config.daylightFactor !== undefined) {
        this.activeStrike.daylightFactor = clamp(config.daylightFactor, 0, 1);
      }
      const totalLifetime = this.activeStrike.event.durationSeconds + LIGHTNING_EXPOSURE_HOLD_TAIL_SECONDS;
      if (this.activeStrike.elapsed >= totalLifetime) {
        this.activeStrike = null;
      }
      this.cachedState = null;
    }

    const rate = Math.max(0, config.frequency) * Math.max(0, config.activity);
    if (rate > 1e-4) {
      // Mean arrival interval ~ 10 s / (frequency * activity), clamped to [1.4 s, 45 s]
      const meanInterval = clamp(10.0 / rate, 1.4, 45.0);
      if (this.cooldownSeconds < 0) {
        this.cooldownSeconds = -Math.log(Math.max(this.rng.next(), 1e-6)) * meanInterval;
      } else if (this.activeStrike === null) {
        this.cooldownSeconds -= dtSeconds;
        if (this.cooldownSeconds <= 0) {
          this.trigger({
            cloudBaseAltitudeM: config.cloudBaseAltitudeM,
            cloudThicknessM: config.cloudThicknessM,
            daylightFactor: config.daylightFactor,
          });
          this.cooldownSeconds = -Math.log(Math.max(this.rng.next(), 1e-6)) * meanInterval;
        }
      }
    } else {
      this.cooldownSeconds = -1;
    }

    return this.state();
  }

  state(): LightningFrameState {
    if (this.cachedState !== null) {
      return this.cachedState;
    }

    const strike = this.activeStrike;
    if (strike === null) {
      this.cachedState = Object.freeze({
        active: false,
        exposureHold: false,
        strikeId: 0,
        strikeType: null,
        envelope: 0,
        cloudLight: IDLE_CLOUD_LIGHT,
        fogFlashRgb: ZERO_VEC3,
        skyFlash: 0,
        activeBolt: null,
        lastEvent: this.lastEventValue,
      });
      return this.cachedState;
    }

    const rawEnv = evaluateLightningEnvelope(
      strike.elapsed,
      strike.event.durationSeconds,
      strike.peaks
    );
    const energy = rawEnv * strike.event.peakIntensity;
    const active = energy > 1e-4;
    const exposureHold =
      strike.elapsed >= 0 &&
      strike.elapsed < strike.event.durationSeconds + LIGHTNING_EXPOSURE_HOLD_TAIL_SECONDS;

    if (!active) {
      this.cachedState = Object.freeze({
        active: false,
        exposureHold,
        strikeId: strike.event.id,
        strikeType: strike.event.type,
        envelope: 0,
        cloudLight: IDLE_CLOUD_LIGHT,
        fogFlashRgb: ZERO_VEC3,
        skyFlash: 0,
        activeBolt: null,
        lastEvent: this.lastEventValue,
      });
      return this.cachedState;
    }

    const distM = strike.event.distanceMeters;
    const distAtten = 1.0 / (1.0 + (distM / 2200.0) * (distM / 2200.0));
    const isBolt = strike.event.type === "cloud-to-ground";
    const dayScale = 1.0 + strike.daylightFactor * 4.2;

    // 1. Intra-cloud volumetric point light (consumed by clouds.ts:cloud_eval_lightning)
    // Calibrated so night storms glow dramatically inside the localized thunderhead without clipping the sky to white,
    // while daytime storms remain clearly visible against sunlit cloud decks.
    const cloudIntensity = clamp(energy * (isBolt ? 68.0 : 95.0) * dayScale, 0, 1000.0);
    const cloudLight: LightningCloudLightState = Object.freeze({
      position: strike.cloudLightPosition,
      radius: strike.cloudLightRadius,
      color: CLOUD_LIGHT_COLOR,
      intensity: cloudIntensity,
    });

    // 2. Volumetric & analytic fog flash (consumed by volumetric_fog.ts & height_fog.ts)
    const fogMag = energy * (0.45 + 0.85 * distAtten) * (isBolt ? 0.65 : 0.90) * dayScale;
    const fogFlashRgb: Vec3Tuple = Object.freeze([
      0.66 * fogMag,
      0.80 * fogMag,
      1.0 * fogMag,
    ] as const);

    // 3. Physical sky & specular IBL flash (consumed by shaders/atmosphere/runtime.ts + W7 puddles)
    // Keeps stormy night sky rich dark indigo while lighting wet puddles & architecture in electric blue-white.
    const skyFlash = clamp(
      energy * (0.42 + 0.58 * distAtten) * (isBolt ? 0.055 : 0.085) * dayScale,
      0,
      4.0
    );

    this.cachedState = Object.freeze({
      active: true,
      exposureHold,
      strikeId: strike.event.id,
      strikeType: strike.event.type,
      envelope: energy,
      cloudLight,
      fogFlashRgb,
      skyFlash,
      activeBolt: strike.bolt,
      lastEvent: this.lastEventValue,
    });
    return this.cachedState;
  }
}
