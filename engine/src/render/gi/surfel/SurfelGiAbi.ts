/** WebGIYA 0cd7f968, MIT. The cache stores diffuse irradiance / pi, unexposed.
 * See render/assets/surfel-gi/{source.json,LICENSE.webgiya.txt,NOTICE.txt}.
 * Layout changes here must change the matching WGSL declaration below. */
export const SURFEL_GI_ABI = Object.freeze({
  spatial: Object.freeze({ stride: 32, position: 0, birthFrame: 12, normal: 16, age: 28 }),
  lifecycle: Object.freeze({
    stride: 48,
    instanceIdentity: 0,
    geometryIdentity: 16,
    transformRevision: 32,
    materialRevision: 36,
    slotGeneration: 40,
    flags: 44
  }),
  moments: Object.freeze({ stride: 48, diffuse: 0, count: 12, shortMeanVbbr: 16, varianceInconsistency: 32 }),
  guiding: Object.freeze({ stride: 288, dimension: 8, weights: 64, rowOffset: 64, scalars: 72 }),
  radial: Object.freeze({ stride: 256, dimension: 4, texels: 16, momentCount: 4 }),
  grid: Object.freeze({ headerStride: 64, dimension: 32, offsetStride: 4, indexStride: 4 }),
  candidate: Object.freeze({ stride: 400, header: 0, spatial: 16, lifecycle: 48, seed: 96, guiding: 112 }),
  reference: Object.freeze({ stride: 4 }),
  indirect: Object.freeze({ stride: 16 })
});

export const SURFEL_GI_CONSTANTS = Object.freeze({
  baseRadius: 0.24,
  cellDiameter: 0.2,
  radiusOverscale: 1.25,
  normalSquish: 2,
  ttl: 500,
  recycled: 0x08000001,
  kill: 255,
  maximumHealth: 100,
  indirectImportance: 50,
  directImportance: 100,
  fadeFrames: 4,
  targetUpdateCount: 32,
  maximumUpdateCount: 200,
  baseSamples: 4,
  unstableExtraSamples: 12,
  newbornSamples: 32,
  maximumGuidingProbability: 0.9,
  guidingLearningRate: 0.02
});

export const SURFEL_GI_ABI_WGSL = /* wgsl */ `
struct SurfelSpatial {
  position: vec3f,
  birth_frame: u32,
  normal: vec3f,
  age: i32,
}
struct SurfelLifecycle {
  instance_identity: vec4u,
  geometry_identity: vec4u,
  transform_revision: u32,
  material_revision: u32,
  slot_generation: u32,
  flags: u32,
}
struct SurfelMoments {
  diffuse_count: vec4f,
  short_mean_vbbr: vec4f,
  variance_inconsistency: vec4f,
}
struct SurfelCandidate {
  header: vec4u,
  spatial: SurfelSpatial,
  lifecycle: SurfelLifecycle,
  seed: vec4f,
  guiding: array<f32, 72>,
}
`;

/** One spatial/lifecycle, two numeric/radial/active roles, guiding, touch, free,
 * and the per-slot lifecycle validity consumed before the old grid is rebuilt. */
export function surfelGiPoolBytes(capacity: number): number {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 0x00ffffff) {
    throw new RangeError("Surfel GI capacity must be a positive representable slot count");
  }
  const abi = SURFEL_GI_ABI;
  return (
    capacity *
    (abi.spatial.stride +
      abi.lifecycle.stride +
      abi.moments.stride * 2 +
      abi.guiding.stride +
      abi.radial.stride * 2 +
      abi.reference.stride * 5)
  );
}
