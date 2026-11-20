/** Captured query transforms: scalar arrays match GeometryQueryTransforms.
 * Shared by the M1 GI source directory and the voxel build source decode. */
export const WORLD_RAY_INSTANCE_WGSL = /* wgsl */ `
struct WorldRayInstance {
  objectToWorld: array<f32, 12>,
  worldToObject: array<f32, 12>,
  slotSetLifetimeRoot: array<u32, 4>,
  shardGenerationMaskFlags: array<u32, 4>,
}
`;
