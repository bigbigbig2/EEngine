/** Authored optical inputs. These types describe physical source data without owning GPU work. */
export interface SolidGlassPunctualLightInput {
  readonly position: readonly [number, number, number];
  readonly range: number;
  readonly colorIntensity: readonly [number, number, number];
  readonly isSpot: boolean;
  readonly direction: readonly [number, number, number];
  readonly cosOuter: number;
  readonly invCosRange: number;
  readonly castsShadow: boolean;
  readonly radius?: number;
  readonly smoothM2?: number;
}

export interface SolidGlassRefractiveBox {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}
