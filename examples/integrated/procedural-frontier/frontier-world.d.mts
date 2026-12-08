export function computeFrontierGroundCoverDensityRgba(params: {
  readonly width?: number;
  readonly height?: number;
  readonly originX?: number;
  readonly originZ?: number;
  readonly sizeX?: number;
  readonly sizeZ?: number;
  readonly gridRes?: number;
  readonly regions: Uint8Array;
  readonly roadMask: Uint8Array;
  readonly creekMask: Uint8Array;
  readonly padMask: Uint8Array;
  readonly grassSeed?: number;
  readonly meadowDensity?: number;
  readonly fernDensity?: number;
  readonly mossDensity?: number;
  readonly litterDensity?: number;
}): Uint8Array;
