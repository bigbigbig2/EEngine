/** Immutable CPU weather input. Distances/velocities are metres and metres per
 * second, independent of Scene worldToUnit. Rendering never advances time.
 * Changes publish at the next frame boundary; invalid inputs throw immediately.
 * Enabling clouds allocates scoped solar/IBL and View optical resources. */
export interface CloudLayerInput {
  readonly altitude: number;
  readonly thickness: number;
  readonly density: number;
  readonly shape: number;
  readonly detail: number;
  readonly weatherExponent: number;
  readonly heightBias: number;
  readonly filterWidth: number;
  readonly profile: readonly [number, number, number, number];
  /** "classic" (default) keeps the original stratiform density. "cumulus":
   * weather coverage also sets the cloud-top height, flat base, rounded top,
   * gradual (unsaturated) core density and distance-faded erosion. */
  readonly type?: "classic" | "cumulus";
  /** Cumulus: fraction of the cell height over which the base ramps in. */
  readonly baseSharpness?: number;
  /** Cumulus: how much low-coverage cells lose height (0 = all equal). */
  readonly heightVariation?: number;
  /** Cumulus: top falloff exponent (higher = fuller, flatter-topped cells). */
  readonly topRoundness?: number;
  /** Layer-own noise shaping. When present it replaces the snapshot-level
   * shapeScale/detailScale/shapeStretch/shapeShear/warpAmount/warpScale
   * inside this layer (absent fields fall back to the snapshot values). */
  readonly noise?: CloudLayerNoise;
}
export interface CloudLayerNoise {
  readonly shapeScale?: number;
  readonly detailScale?: number;
  readonly shapeStretch?: number;
  readonly shapeShear?: number;
  readonly warpAmount?: number;
  readonly warpScale?: number;
}
export interface AuthoredWeatherField {
  readonly width: number;
  readonly height: number;
  /** Linear RGBA8 coverage channels for low/mid/thin cloud. Copied on set. */
  readonly rgba: Uint8Array<ArrayBuffer>;
}
export interface PhysicalWeatherSnapshot {
  readonly enabled: boolean;
  readonly revision: number;
  readonly coverage: number;
  readonly wind: readonly [number, number];
  readonly layers: readonly CloudLayerInput[];
  readonly scattering: number;
  readonly absorption: number;
  readonly field: AuthoredWeatherField | null;
  readonly prefixBudgetBytes: number;
  /** World metres covered by one repeat of the 128³ base shape noise. Smaller
   * values give smaller, crisper cumulus cells. Absent means 20000 (the
   * original fixed tiling). */
  readonly shapeScale?: number;
  /** World metres covered by one repeat of the 32³ erosion detail noise.
   * Absent means 2500 (shapeScale / 8 at the original tiling). */
  readonly detailScale?: number;
  /** View-ray density step multiplier. Smaller removes slice banding in thick
   * cumulus; cost is one density sample per extra cell. Absent means 1. */
  readonly marchStepScale?: number;
  /** View-ray in-scattering light step multiplier: one light evaluation is
   * reused while the ray advances this far. Absent means marchStepScale (the
   * original one light evaluation per cell). */
  readonly marchLightScale?: number;
  /** View cloud grid divisor: the cloud transport is integrated at
   * internal resolution / viewDivisor (4 = original quarter resolution,
   * 3 ≈ 1.8x the rays, 2 = 4x the rays). Absent means 2. */
  readonly viewDivisor?: 1 | 2 | 3 | 4;
  /** Elongate noise cells along the wind (1 = isotropic, 3 = 3x longer). */
  readonly shapeStretch?: number;
  /** Shift noise downwind with altitude, metres per km (0 = upright). */
  readonly shapeShear?: number;
  /** Edge domain-warp amplitude in metres (0 = off; costs 2 noise samples). */
  readonly warpAmount?: number;
  /** World metres per repeat of the warp noise. Absent means 8000. */
  readonly warpScale?: number;
  /** Temporal interleave of the view cloud grid: each cloud pixel is
   * re-integrated every stride² frames and reprojected in between. 2 (the
   * original 2x2, 1/4 of the pixels per frame) or 4 (4x4, 1/16 per frame:
   * a 1/2 grid then costs about as many rays as the default 1/4 grid).
   * Absent means 4. */
  readonly viewPhaseStride?: 2 | 4 | 8;
  /** Sky composite magnification filter: "smooth" (cubic B-spline) or
   * "sharp" (Catmull-Rom clamped to the nearest 2x2 texels). Absent = sharp
   * below the 1/4 grid, smooth on it; sharp is never used on the 1/4 grid. */
  readonly cloudUpsample?: "smooth" | "sharp" | "cubic";
  /** Toward-sun self-shadow samples per lighting evaluation. 2 (absent) is
   * the original 150 m probe; 4-8 cover selfShadowDistance metres. */
  readonly selfShadowSteps?: number;
  /** Distance covered by the self-shadow probe. Absent means 1200 m. */
  readonly selfShadowDistance?: number;
  /** Sky-light occlusion by cloud above each point (0 = off). */
  readonly skyOcclusion?: number;
  /** Noise footprint filter: noise texels are kept at least this many cloud
   * pixels wide (mip from the per-pixel footprint), and erosion fades out
   * where it is fully averaged. Removes sub-pixel shimmer. 0 (absent) = the
   * original fixed 100 m LOD threshold; 1 = one texel per pixel. */
  readonly noiseFilter?: number;
  /** Jitter view-ray density slices per refresh; the temporal reconstruction
   * accumulates them, removing slice banding ("wood grain"). Absent = on
   * (row banding on clouds 0.66 off -> 0.37 on, 2026-11-24). */
  readonly marchJitter?: boolean | "spatial";
  /** Temporal accumulation cap: a refreshed cloud pixel blends at
   * 1 / (historySamples + 2) at most. Higher converges march jitter further
   * (smoother, less shimmer) but trails more under motion. Absent means 3. */
  readonly historySamples?: number;
  /** "cubic" upsample sharpness: 0 = B-spline (smooth), 1 = Catmull-Rom.
   * Absent means 0.5. */
  readonly cloudSharpness?: number;
  /** How strongly cloud opacity marks pixels reactive for the temporal
   * upscaler (FSR3): 1 (absent) = original, 0 = clouds are accumulated like
   * the rest of the sky. The cloud grid has its own temporal reconstruction. */
  readonly cloudReactive?: number;
}
const layer = (altitude: number, thickness: number, density: number, detail = 1): CloudLayerInput =>
  Object.freeze({
    altitude,
    thickness,
    density,
    shape: 1,
    detail,
    weatherExponent: 1,
    heightBias: 0.35,
    filterWidth: 0.6,
    profile: Object.freeze([0, 0, 0.75, 0.25] as const),
  });

export const CLOUD_SHAPE_SCALE_DEFAULT = 20000;
/** Default view cloud grid: 1/2 internal resolution with a 4x4 interleave
 * (1/64 of internal pixels traced per frame). The former 1/4 grid magnified
 * every cloud texel to 4x4 screen pixels: smooth lost all erosion detail,
 * sharp produced stair-stepped edges. Measured 2026-11-24: static 1px detail
 * 0.67 -> 1.20, cloud GPU +~0.3 ms (sky-clouds, Turing, 1080p). */
export const CLOUD_VIEW_DIVISOR_DEFAULT = 2;
export const CLOUD_VIEW_PHASE_STRIDE_DEFAULT = 4;
export const CLOUD_DETAIL_SCALE_DEFAULT = 2500;
/** Composite filter code (reserved.w): 0 smooth, 1 sharp, 2 cubic. Sharp is
 * clamped to the nearest 2x2 cloud texels, which on a 1/4 grid flattens each
 * 4x4 screen block into stair steps, so it falls back to smooth there. */
export function cloudUpsampleMode(weather: { readonly cloudUpsample?: "smooth" | "sharp" | "cubic"; readonly viewDivisor?: number }): number {
  const divisor = weather.viewDivisor ?? CLOUD_VIEW_DIVISOR_DEFAULT;
  // Absent: sharp below the 1/4 grid (smooth B-spline on a 1/2 grid measured
  // the same 1px detail as the old 1/4 grid, 0.68 vs 1.20 sharp).
  const mode = weather.cloudUpsample ?? (divisor >= 4 ? "smooth" : "sharp");
  if (mode === "sharp") return divisor >= 4 ? 0 : 1;
  return mode === "cubic" ? 2 : 0;
}
const validScale = (value: number | undefined, low: number, high: number): boolean =>
  value === undefined || (Number.isFinite(value) && value >= low && value <= high);

export class PhysicalWeatherInput {
  private value: PhysicalWeatherSnapshot = Object.freeze({
    enabled: false,
    revision: 0,
    coverage: 0.3,
    wind: Object.freeze([10, 0] as const),
    layers: Object.freeze([layer(1500, 2500, 0.2), layer(5000, 2000, 0.12), layer(9500, 500, 0.03, 0.2)]),
    scattering: 1,
    absorption: 0,
    field: null,
    prefixBudgetBytes: 16 * 1024 * 1024,
    shapeScale: CLOUD_SHAPE_SCALE_DEFAULT,
    detailScale: CLOUD_DETAIL_SCALE_DEFAULT,
    marchStepScale: 1,
    viewDivisor: CLOUD_VIEW_DIVISOR_DEFAULT,
    viewPhaseStride: CLOUD_VIEW_PHASE_STRIDE_DEFAULT,
  });

  snapshot(): PhysicalWeatherSnapshot {
    return this.value.field
      ? Object.freeze({
          ...this.value,
          field: Object.freeze({ ...this.value.field, rgba: this.value.field.rgba.slice() }),
        })
      : this.value;
  }

  configure(input: Partial<Omit<PhysicalWeatherSnapshot, "revision" | "field">>): void {
    const next = { ...this.value, ...input, revision: this.value.revision + 1 };
    if (
      typeof next.enabled !== "boolean" ||
      !Number.isFinite(next.coverage) ||
      next.coverage < 0 ||
      next.coverage > 1 ||
      next.wind.length !== 2 ||
      next.wind.some((v) => !Number.isFinite(v)) ||
      !Number.isInteger(next.prefixBudgetBytes) ||
      next.prefixBudgetBytes < 512 ||
      next.prefixBudgetBytes > 256 * 1024 * 1024 ||
      next.prefixBudgetBytes % 512 !== 0 ||
      next.layers.length !== 3 ||
      !Number.isFinite(next.scattering) ||
      next.scattering < 0 ||
      !Number.isFinite(next.absorption) ||
      next.absorption < 0 ||
      !validScale(next.shapeScale, 500, 200000) ||
      !validScale(next.detailScale, 50, 50000) ||
      !validScale(next.marchStepScale, 0.1, 4) ||
      !validScale(next.marchLightScale, 0.1, 4) ||
      !(next.viewDivisor === undefined || next.viewDivisor === 1 || next.viewDivisor === 2 || next.viewDivisor === 3 || next.viewDivisor === 4) ||
      !validScale(next.shapeStretch, 1, 16) ||
      !validScale(next.shapeShear, -5000, 5000) ||
      !validScale(next.warpAmount, 0, 20000) ||
      !validScale(next.warpScale, 100, 200000) ||
      !(next.viewPhaseStride === undefined || next.viewPhaseStride === 2 || next.viewPhaseStride === 4 || next.viewPhaseStride === 8) ||
      !(next.cloudUpsample === undefined || next.cloudUpsample === "smooth" || next.cloudUpsample === "sharp" || next.cloudUpsample === "cubic") ||
      !(next.selfShadowSteps === undefined || (Number.isInteger(next.selfShadowSteps) && next.selfShadowSteps >= 2 && next.selfShadowSteps <= 8)) ||
      !validScale(next.selfShadowDistance, 100, 10000) ||
      !validScale(next.skyOcclusion, 0, 20) ||
      !validScale(next.noiseFilter, 0, 8) ||
      !(next.marchJitter === undefined || typeof next.marchJitter === "boolean" || next.marchJitter === "spatial") ||
      !validScale(next.cloudSharpness, 0, 1) ||
      !validScale(next.cloudReactive, 0, 1) ||
      !(next.historySamples === undefined || (Number.isInteger(next.historySamples) && next.historySamples >= 1 && next.historySamples <= 63))
    ) {
      throw new RangeError("Invalid physical weather input");
    }
    const layers = next.layers.map((l) => {
      const { type, noise, ...numeric } = l;
      if (
        !(type === undefined || type === "classic" || type === "cumulus") ||
        (noise !== undefined &&
          (typeof noise !== "object" ||
            !validScale(noise.shapeScale, 500, 200000) ||
            !validScale(noise.detailScale, 50, 50000) ||
            !validScale(noise.shapeStretch, 1, 16) ||
            !validScale(noise.shapeShear, -5000, 5000) ||
            !validScale(noise.warpAmount, 0, 20000) ||
            !validScale(noise.warpScale, 100, 200000))) ||
        Object.values(numeric)
          .flat()
          .some((v) => !Number.isFinite(v)) ||
        !validScale(l.baseSharpness, 0.005, 0.8) ||
        !validScale(l.heightVariation, 0, 0.95) ||
        !validScale(l.topRoundness, 0.5, 12) ||
        l.altitude < 0 ||
        l.thickness <= 0 ||
        l.altitude + l.thickness > 60000 ||
        l.density < 0 ||
        l.shape < 0 ||
        l.shape > 1 ||
        l.detail < 0 ||
        l.detail > 1 ||
        l.weatherExponent <= 0 ||
        l.heightBias <= 0 ||
        l.filterWidth <= 0 ||
        l.filterWidth > 1 ||
        l.profile.length !== 4
      ) {
        throw new RangeError("Invalid cloud layer input");
      }
      return Object.freeze({
        ...l,
        profile: Object.freeze([...l.profile]) as CloudLayerInput["profile"],
        ...(l.noise ? { noise: Object.freeze({ ...l.noise }) } : {})
      });
    });
    this.value = Object.freeze({
      ...next,
      layers: Object.freeze(layers),
      wind: Object.freeze([...next.wind]) as readonly [number, number],
    });
  }

  setField(field: AuthoredWeatherField | null): void {
    if (
      field &&
      (!Number.isInteger(field.width) ||
        !Number.isInteger(field.height) ||
        field.width < 1 ||
        field.height < 1 ||
        field.width > 4096 ||
        field.height > 4096 ||
        field.rgba.length !== field.width * field.height * 4)
    ) {
      throw new RangeError("Weather field requires complete RGBA8 coverage within 4096 squared");
    }
    this.value = Object.freeze({
      ...this.value,
      revision: this.value.revision + 1,
      field: field ? Object.freeze({ ...field, rgba: field.rgba.slice() }) : null,
    });
  }
}

/** Shared cloud ABI: thirty-five vec4s, padded/aligned for every shader stage. */
export const CLOUD_PARAMETERS_BYTES = 560;
export function packCloudParameters(
  weather: PhysicalWeatherSnapshot,
  time: number,
  worldToUnit: number,
  sun: readonly number[],
  irradiance: readonly number[],
  anchor: readonly number[],
): Float32Array<ArrayBuffer> {
  const data = new Float32Array(CLOUD_PARAMETERS_BYTES / 4);
  data.set([Number(weather.enabled), weather.coverage, time, worldToUnit]);
  data.set([...sun, weather.scattering], 4);
  data.set([...irradiance, weather.absorption], 8);
  data.set([
    weather.wind[0],
    weather.wind[1],
    weather.shapeScale ?? CLOUD_SHAPE_SCALE_DEFAULT,
    weather.detailScale ?? CLOUD_DETAIL_SCALE_DEFAULT,
  ], 12);
  for (let i = 0; i < 3; i++) {
    const l = weather.layers[i]!;
    data.set([l.altitude, l.altitude + l.thickness, l.density, l.shape], 16 + i * 4);
    data.set([l.detail, l.weatherExponent, l.heightBias, l.filterWidth], 28 + i * 4);
    data.set(l.profile, 40 + i * 4);
  }
  data.set([...anchor, 0], 52);
  data.set([weather.marchStepScale ?? 1, weather.shapeStretch ?? 1, weather.marchLightScale ?? 0, weather.shapeShear ?? 0], 76);
  // reserved.x is written by the owner (physical source flag).
  data.set([weather.warpAmount ?? 0, weather.warpScale ?? 0, cloudUpsampleMode(weather)], 73);
  for (let i = 0; i < 3; i++) data.set([...anchor, 0], 80 + i * 4);
  for (let i = 0; i < 3; i++) {
    const l = weather.layers[i]!;
    data.set(
      [l.type === "cumulus" ? 1 : 0, l.baseSharpness ?? 0.08, l.heightVariation ?? 0.5, l.topRoundness ?? 2],
      92 + i * 4
    );
  }
  data.set([weather.selfShadowSteps ?? 0, weather.selfShadowDistance ?? 1200, weather.skyOcclusion ?? 0, weather.noiseFilter ?? 0], 104);
  for (let i = 0; i < 3; i++) {
    const n = weather.layers[i]!.noise;
    if (!n) continue;
    data.set(
      [
        n.shapeScale ?? weather.shapeScale ?? CLOUD_SHAPE_SCALE_DEFAULT,
        n.detailScale ?? weather.detailScale ?? CLOUD_DETAIL_SCALE_DEFAULT,
        n.shapeStretch ?? weather.shapeStretch ?? 1,
        n.shapeShear ?? weather.shapeShear ?? 0
      ],
      108 + i * 4
    );
    data.set([n.warpAmount ?? weather.warpAmount ?? 0, n.warpScale ?? weather.warpScale ?? 8000, 1, 0], 120 + i * 4);
  }
  data.set([(weather.marchJitter ?? true) === "spatial" ? 2 : (weather.marchJitter ?? true) ? 1 : 0, weather.historySamples ?? 0, 0, weather.cloudSharpness ?? 0.5], 132);
  data.set([weather.cloudReactive ?? 1, 0, 0, 0], 136);
  return data;
}
