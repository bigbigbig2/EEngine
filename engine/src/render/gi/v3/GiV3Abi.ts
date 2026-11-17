/** Internal GI V3 planning ABI. No production owner is switched by this module.
 * Full identities remain u32 lanes; a hot locator indexes a captured directory. */
export const GI_V3_ABI = Object.freeze({
  version: 1,
  brickEdge: 8,
  voxelsPerBrick: 512,
  voxelBytes: 116,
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

/** M2 immutable window ABI, with an explicit ordinary plane and source-pin flags. */
export const GI_V3_VOXEL_ABI = Object.freeze({
  headerWords: 32,
  cellWords: 8,
  fragmentBytes: 32,
  fragmentMaterialBytes: 16,
  attributeBytes: 64,
  parametersBytes: 112,
  queryBytes: 48,
  queryResultBytes: 32,
  attachmentBankRecords: GI_V3_ABI.bankRecordCapacity,
  maximumAttachmentBanks: GI_V3_ABI.maximumBanks,
  header: Object.freeze({
    fault: 0,
    fragments: 4,
    attachments: 8,
    resolved: 12,
    publishedGeneration: 16,
    sourceGeneration: 20,
    resolveIndirect: 32
  }),
  cell: Object.freeze({
    count: 0,
    winner: 4,
    risk: 8,
    fragmentOffset: 12,
    attachmentOffset: 16,
    scatterCursor: 20,
    kind: 24,
    sideCount: 28
  }),
  kind: Object.freeze({ ordinaryPlane: 1, exact: 2 })
});

/** M1 directory/queue ABI. Publication zero invalidates the whole candidate. */
export const GI_V3_WORLD_ABI = Object.freeze({
  brickBytes: 64,
  rowBytes: 32,
  clusterBytes: 64,
  assetCoverageBytes: 48,
  referenceBytes: 16,
  controlHeaderWords: 16,
  row: Object.freeze({
    flags: 0,
    count: 4,
    offset: 8,
    state: 12,
    slot: 16,
    generation: 20,
    dirty: 24,
    reserved: 28
  }),
  control: Object.freeze({
    fault: 0,
    referenceCount: 4,
    newSlotCount: 8,
    candidateGeneration: 12,
    publishedGeneration: 16,
    dirtyCount: 20,
    scheduledBuildCount: 24,
    indirectByte: 32
  }),
  state: Object.freeze({ unknown: 0, knownEmpty: 1, sourcesReady: 2, capacityRejected: 4 }),
  flags: Object.freeze({
    missingProduct: 1,
    deformation: 2,
    material: 4,
    transparent: 8,
    missingCoverage: 16,
    countOverflow: 32,
    invalidTransform: 64
  })
});
