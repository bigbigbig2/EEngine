/** Clipmap addresses use floor, including for negative world coordinates.
 * Caller supplies a captured origin; ring indices alone are never identities. */
export function giV3WrapCoordinate(coordinate: number, dimension: number): number {
  if (!Number.isSafeInteger(coordinate) || !Number.isSafeInteger(dimension) || dimension < 1) {
    throw new RangeError("GI V3 wrap requires safe integer coordinates and a positive dimension");
  }
  return ((coordinate % dimension) + dimension) % dimension;
}

export function giV3BrickOrigin(position: number, voxelSize: number, logicalBricks: number): number {
  if (
    !Number.isFinite(position) ||
    !Number.isFinite(voxelSize) ||
    voxelSize <= 0 ||
    !Number.isSafeInteger(logicalBricks) ||
    logicalBricks < 2
  ) {
    throw new RangeError("GI V3 origin requires a finite position and clipmap dimensions");
  }
  const origin = Math.floor(position / (8 * voxelSize)) - Math.floor(logicalBricks / 2);
  if (!Number.isSafeInteger(origin) || origin < -2147483648 || origin + logicalBricks > 2147483647) {
    throw new RangeError("GI V3 origin requires a world-origin rebase before i32 overflow");
  }
  return origin;
}
