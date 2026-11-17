/** Point-query safety bound only. M3 owns the occupancy transform, DDA and
 * valid-domain proof; this function must never certify a missing neighbour. */
export const GI_V3_DISTANCE_BOUND_WGSL = /* wgsl */ `
fn gi_local_distance_lower_bound(
  manhattan_cells: u32,
  voxel_size: f32,
  point_to_cell_center: f32,
  distance_to_valid_domain_exit: f32,
) -> f32 {
  // Deliberately below 1/sqrt(3) and above sqrt(3)/2 after f32 rounding.
  let seed_lower = f32(manhattan_cells) * voxel_size * 0.5773502;
  let cell_radius_upper = voxel_size * 0.8660255;
  let roundoff = voxel_size * 0.00001;
  let local = max(0.0, seed_lower - cell_radius_upper - point_to_cell_center - roundoff);
  return max(0.0, min(local, distance_to_valid_domain_exit - roundoff));
}
`;

/** Clipmap addresses use floor, including for negative world coordinates.
 * Caller supplies a captured origin; ring indices alone are never identities. */
export function giV3WrapCoordinate(coordinate: number, dimension: number): number {
  if (!Number.isSafeInteger(coordinate) || !Number.isSafeInteger(dimension) || dimension < 1) {
    throw new RangeError("GI V3 wrap requires safe integer coordinates and a positive dimension");
  }
  return ((coordinate % dimension) + dimension) % dimension;
}

export function giV3BrickOrigin(position: number, voxelSize: number, logicalBricks: number): number {
  if (!Number.isFinite(position) || !Number.isFinite(voxelSize) || voxelSize <= 0 ||
      !Number.isSafeInteger(logicalBricks) || logicalBricks < 2) {
    throw new RangeError("GI V3 origin requires a finite position and clipmap dimensions");
  }
  const origin = Math.floor(position / (8 * voxelSize)) - Math.floor(logicalBricks / 2);
  if (!Number.isSafeInteger(origin) || origin < -2147483648 || origin + logicalBricks > 2147483647) {
    throw new RangeError("GI V3 origin requires a world-origin rebase before i32 overflow");
  }
  return origin;
}
