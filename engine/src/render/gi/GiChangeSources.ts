/**
 * GI World change sources (design §3.2 "失效", anchor A1): every source keeps its own key and
 * its own response; none restarts another. Pure CPU state, one observation per World serial.
 *
 * | source            | key                                   | response                         |
 * | ----------------- | ------------------------------------- | -------------------------------- |
 * | sun direction     | direction (any change)                | V_sun epoch bump (fast resample) |
 * | sun intensity     | irradiance                            | none (applied at read time)      |
 * | environment       | environmentEpoch + physical sky flag  | E_ind count clamp (≤ 2)          |
 * | local lights      | lightEpoch                            | recorded only (G3b injects)      |
 * | materials         | Native material identity + revision   | full cache clear + SDF recompose |
 * | geometry content  | instance snapshot contentRevision     | full cache clear + SDF recompose |
 * | lease window      | lease generation serial               | none (world-stable keys)         |
 */
export interface GiChangeInput {
  readonly sunDirection: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly environmentEpoch: number;
  readonly physical: boolean;
  readonly lightEpoch: number;
  readonly materialIdentity: number;
  readonly materialRevision: number;
  readonly contentRevision: number;
  readonly leaseSerial: number;
  /** True when G3a classified all changes since last serial as local (non-structural, non-overflow). */
  readonly localGeometryOnly?: boolean;
}

export interface GiChangeEvents {
  /** First observation: everything is new (cold start), no separate events are reported. */
  readonly cold: boolean;
  readonly sunDirection: boolean;
  readonly sunIntensity: boolean;
  readonly environment: boolean;
  readonly localLights: boolean;
  readonly materials: boolean;
  readonly geometry: boolean;
  /** Non-structural local geometry/material/visibility patch handled by G3a without full clear. */
  readonly geometryLocal: boolean;
  readonly window: boolean;
  /** materials || (geometry && !geometryLocal): full cache clear. */
  readonly clear: boolean;
  /** Sun-direction epoch after this observation (u16, wraps; 0 is never used). */
  readonly sunEpoch: number;
}

export interface GiChangeCounters {
  readonly sunDirection: number;
  readonly environment: number;
  readonly localLights: number;
  readonly geometryLocal: number;
  readonly clears: number;
  readonly windows: number;
}

interface State {
  readonly input: GiChangeInput;
  readonly sunEpoch: number;
  readonly counters: GiChangeCounters;
}

const ZERO: GiChangeCounters = Object.freeze({ sunDirection: 0, environment: 0, localLights: 0, geometryLocal: 0, clears: 0, windows: 0 });

function same3(a: readonly number[], b: readonly number[]): boolean {
  return Math.fround(a[0]!) === Math.fround(b[0]!) && Math.fround(a[1]!) === Math.fround(b[1]!) && Math.fround(a[2]!) === Math.fround(b[2]!);
}

export function nextSunEpoch(epoch: number): number {
  return epoch >= 0xffff ? 1 : epoch + 1;
}

export class GiChangeSources {
  private state: State | null = null;

  get counters(): GiChangeCounters {
    return this.state?.counters ?? ZERO;
  }

  get sunEpoch(): number {
    return this.state?.sunEpoch ?? 0;
  }

  /** Opaque snapshot for abort rollback. */
  save(): unknown {
    return this.state;
  }

  restore(saved: unknown): void {
    this.state = saved as State | null;
  }

  /** Forget everything (profile change, owner rebuild): the next observation is cold. */
  reset(): void {
    this.state = null;
  }

  observe(input: GiChangeInput): GiChangeEvents {
    const copy: GiChangeInput = Object.freeze({ ...input,
      sunDirection: [...input.sunDirection] as [number, number, number],
      sunIrradiance: [...input.sunIrradiance] as [number, number, number] });
    const previous = this.state;
    if (previous === null) {
      this.state = { input: copy, sunEpoch: 1, counters: ZERO };
      return Object.freeze({ cold: true, sunDirection: false, sunIntensity: false, environment: false, localLights: false,
        materials: false, geometry: false, geometryLocal: false, window: false, clear: false, sunEpoch: 1 });
    }
    const p = previous.input;
    const sunDirection = !same3(p.sunDirection, input.sunDirection);
    const sunIntensity = !same3(p.sunIrradiance, input.sunIrradiance);
    const environment = p.environmentEpoch !== input.environmentEpoch || p.physical !== input.physical;
    const localLights = p.lightEpoch !== input.lightEpoch;
    const materials = p.materialIdentity !== input.materialIdentity || p.materialRevision !== input.materialRevision;
    const geometry = p.contentRevision !== input.contentRevision;
    const geometryLocal = geometry && input.localGeometryOnly === true;
    const window = p.leaseSerial !== input.leaseSerial;
    const clear = materials || (geometry && !geometryLocal);
    const sunEpoch = sunDirection ? nextSunEpoch(previous.sunEpoch) : previous.sunEpoch;
    const c = previous.counters;
    this.state = {
      input: copy,
      sunEpoch,
      counters: Object.freeze({
        sunDirection: c.sunDirection + Number(sunDirection),
        environment: c.environment + Number(environment),
        localLights: c.localLights + Number(localLights),
        geometryLocal: c.geometryLocal + Number(geometryLocal),
        clears: c.clears + Number(clear),
        windows: c.windows + Number(window)
      })
    };
    return Object.freeze({ cold: false, sunDirection, sunIntensity, environment, localLights, materials, geometry, geometryLocal, window,
      clear, sunEpoch });
  }
}
