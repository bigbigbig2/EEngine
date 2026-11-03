/** Captured-publication indices remain full u32, never VisibilityKey identities. */
export const WORLD_RAY_ABI = Object.freeze({
  // Builder-owned TLAS offsets keep traversal independent of scene capacity.
  // Relocated BLAS views instead get their offsets from the scene directory.
  bvhHeader: Object.freeze({ stride: 64, nodes: 9, references: 10, payload: 11 }),
  node: Object.freeze({ stride: 64 }),
  links: Object.freeze({ stride: 8 }),
  ray: Object.freeze({ stride: 32, originTMin: 0, directionTMax: 16 }),
  request: Object.freeze({ stride: 16, slotGenerationSampleKind: 0 }),
  result: Object.freeze({
    stride: 48,
    distanceBaryStatus: 0,
    instancePrimitiveGenerationFront: 16,
    descriptorPageMaterialFlags: 32
  }),
  hit: Object.freeze({
    stride: 64,
    positionDistance: 0,
    geometricNormalFlags: 16,
    uv0Uv1: 32,
    materialInstancePrimitiveStatus: 48
  }),
  material: Object.freeze({ stride: 16, diffuseFlags: 0 }),
  materialDirectory: Object.freeze({ stride: 16, programConstantsResourcesFlags: 0 })
});

export const WORLD_RAY_STATUS = Object.freeze({
  Hit: 0,
  Miss: 1,
  Unknown: 2,
  StaleInstance: 3,
  Fault: 5
} as const);

export const WORLD_RAY_ABI_WGSL = /* wgsl */ `
struct WorldRay {
  origin: vec3f,
  t_min: f32,
  direction: vec3f,
  t_max: f32,
}
struct WorldRayResult {
  distance: f32,
  bary_u: f32,
  bary_v: f32,
  status: u32,
  instance_primitive_generation_front: vec4u,
  descriptor_page_material_flags: vec4u,
}
`;

/** Captured query transforms: scalar arrays match GeometryQueryTransforms. */
export const WORLD_RAY_INSTANCE_WGSL = /* wgsl */ `
struct WorldRayInstance {
  objectToWorld: array<f32, 12>,
  worldToObject: array<f32, 12>,
  slotSetLifetimeRoot: array<u32, 4>,
  shardGenerationMaskFlags: array<u32, 4>,
}
`;
