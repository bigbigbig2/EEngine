export const ISLAND_REVISION: string;
export const SEA_LEVEL: number;
export const CLIFF_FOOT: number;
export function coastRadius(theta: number): number;
export function islandSurfaceHeight(x: number, z: number): number;
export function islandRadialFraction(x: number, z: number): number;
export function islandSurfaceNormal(x: number, z: number): [number, number, number];
export interface IslandPrimitive {
  name: string;
  roughness: number;
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  uv: Float32Array;
  tangents: Float32Array;
  indices: Uint32Array;
}
export function createIslandPrimitives(): IslandPrimitive[];
