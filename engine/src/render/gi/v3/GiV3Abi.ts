/** Internal GI V3 planning ABI. No production owner is switched by this module.
 * Full identities remain u32 lanes; a hot locator indexes a captured directory. */
export const GI_V3_ABI = Object.freeze({
  version: 1,
  brickEdge: 8,
  voxelsPerBrick: 512,
  voxelBytes: 52,
  brickMetadataBytes: 128,
  occupancyBytes: 64,
  indirectionBytes: 16,
  surfaceIdentityBytes: 64,
  sourceReferenceBytes: 16,
  bankRecordCapacity: 1048576,
  maximumBanks: 4,
  exception: Object.freeze({
    stride: 96,
    instanceIdentity: 0,
    geometryIdentity: 16,
    source: 32,
    barycentric: 48,
    normal: 56,
    area: 60,
    state: 64,
    previousRadiance: 80,
    candidateRadiance: 88
  }),
  probeBytes: 176,
  rayResultBytes: 8,
  continuationBytes: 128,
  traversalStackBytes: 544,
  workgroupSize: 128,
  localDistanceScratchBytes: 2048
});

/** The exception allocation reconstructs position from retained exact source and barycentric.
 * This declaration is shared by the future allocator and the M0 layout oracle. */
export const GI_V3_EXCEPTION_WGSL = /* wgsl */ `
struct GiExceptionSurface {
  instance_identity: vec4u,
  geometry_identity: vec4u,
  source: vec4u,
  barycentric: vec2f,
  normal: u32,
  area: f32,
  state: vec4u,
  previous_radiance: vec2u,
  candidate_radiance: vec2u,
}
`;
