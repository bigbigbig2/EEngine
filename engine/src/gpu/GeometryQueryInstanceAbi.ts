/** Per-instance affine pair written by GeometryQueryTransforms (geometry_query_instances.ts). */
export const GEOMETRY_QUERY_INSTANCE_WGSL = /* wgsl */ `
struct GeometryQueryInstance {
  objectToWorld: array<f32, 12>,
  worldToObject: array<f32, 12>,
  slotSetLifetimeRoot: array<u32, 4>,
  shardGenerationMaskFlags: array<u32, 4>,
}
`;
