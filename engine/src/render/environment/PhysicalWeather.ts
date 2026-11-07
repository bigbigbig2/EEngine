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
      next.absorption < 0
    ) {
      throw new RangeError("Invalid physical weather input");
    }
    const layers = next.layers.map((l) => {
      if (
        Object.values(l)
          .flat()
          .some((v) => !Number.isFinite(v)) ||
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
      return Object.freeze({ ...l, profile: Object.freeze([...l.profile]) as CloudLayerInput["profile"] });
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

/** Shared cloud ABI: twenty-three vec4s, padded/aligned for every shader stage. */
export const CLOUD_PARAMETERS_BYTES = 368;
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
  data.set([weather.wind[0], weather.wind[1], 0, 0], 12);
  for (let i = 0; i < 3; i++) {
    const l = weather.layers[i]!;
    data.set([l.altitude, l.altitude + l.thickness, l.density, l.shape], 16 + i * 4);
    data.set([l.detail, l.weatherExponent, l.heightBias, l.filterWidth], 28 + i * 4);
    data.set(l.profile, 40 + i * 4);
  }
  data.set([...anchor, 0], 52);
  for (let i = 0; i < 3; i++) data.set([...anchor, 0], 80 + i * 4);
  return data;
}
