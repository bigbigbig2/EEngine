export function clamp(v: number, lo: number, hi: number): number;
export function saturate(v: number): number;
export function lerp(a: number, b: number, t: number): number;
export function inverseLerp(a: number, b: number, v: number): number;
export function smoothstep(edge0: number, edge1: number, x: number): number;
export function pow8(x: number): number;
export function weightNorm4(w: [number, number, number, number]): [number, number, number, number];
export function grassBandWeight(weight: number, edge: number): number;
export function mixHash64(x: bigint): bigint;
export function hashU01(h: bigint): number;

export class WickedPerlinNoise {
  readonly state: Uint8Array;
  constructor(seed?: number);
  init(seed: number): void;
  compute1(x: number, y: number, z: number): number;
  compute(x: number, y: number, z: number, octaves?: number, persistence?: number): number;
}

export function wickedVoronoiCompute(x: number, y: number, seed: number): {
  readonly distance: number;
  readonly cellId: number;
};

export interface TerrainModifier {
  readonly type: "perlin" | "voronoi";
  apply(worldX: number, worldZ: number, height: number): number;
}

export function createPerlinModifier(options?: {
  scale?: number;
  frequency?: number;
  octaves?: number;
  weight?: number;
  blend?: "normal" | "additive" | "multiply";
  persistence?: number;
  seed?: number;
}): TerrainModifier;

export function createVoronoiModifier(options?: {
  scale?: number;
  frequency?: number;
  fade?: number;
  shape?: number;
  falloff?: number;
  perturbation?: number;
  weight?: number;
  blend?: "normal" | "additive" | "multiply";
  seed?: number;
}): TerrainModifier;

export interface WickedGrassDensityParams {
  readonly width: number;
  readonly height: number;
  readonly originX: number;
  readonly originZ: number;
  readonly sizeX: number;
  readonly sizeZ: number;
  readonly gridRes: number;
  readonly heights: Float32Array;
  readonly regions: Uint8Array;
  readonly splineTrail: Uint8Array;
  readonly splineBrook: Uint8Array;
  readonly region1?: number;
  readonly region2?: number;
  readonly region3?: number;
  readonly grassSeed?: number;
  readonly grassNoiseFreq?: number;
  readonly trailExclusionBoost?: number;
  readonly meadowDensity?: number;
  readonly fernDensity?: number;
  readonly mossDensity?: number;
  readonly litterDensity?: number;
  readonly canopyShade?: Uint8Array | null;
}

export function computeWickedGrassDensityRgba(params: WickedGrassDensityParams): Uint8Array;
