import { GpuReadbackRing, type GpuReadbackRingStats, type GpuReadbackIssuance, type GpuReadbackTicket } from "./GpuReadbackRing.js";
import type {
  ResourceAccounting,
  ResourceHandle as AccountingResourceHandle
} from "./profiling/ResourceAccounting.js";

export const GPU_COUNTER_SCHEMA_VERSION = 30;
export const GPU_COUNTER_BYTE_SIZE = 848;

/** Stable schema holes; indices are never silently reused across ABI revisions. */
export const GPU_COUNTER_RESERVED_INDICES = Object.freeze([
  16, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 9, 10, 12, 88, 89, 90, 91,
  92, 93, 94, 95, 96, 97, 125, 126, 127, 128, 129, 130, 131
] as const);

/** Stable queueOverflowMask bits; material/light bits are reserved until wired. */
export const GPU_QUEUE_OVERFLOW_BITS = {
  sceneMeshList: 1 << 0,
  meshletList: 1 << 1,
  materialMeshletList: 1 << 2,
  lightList: 1 << 3
} as const;

export const GPU_COUNTER_FIELDS = [
  {
    name: "candidateInstances",
    index: 0,
    semantic: "scene GPU frustum-filter input rows across visibility jobs"
  },
  { name: "visibleInstances", index: 1, semantic: "scene GPU frustum-filter output rows" },
  { name: "visitedBvhNodes", index: 2, semantic: "hierarchy nodes visited" },
  {
    name: "candidateClusters",
    index: 3,
    semantic: "flat candidate Meshlets or hierarchy nodes visited, selected by implementation evidence"
  },
  {
    name: "selectedClusters",
    index: 4,
    semantic: "flat RasterWork items or hierarchy VisibleCluster records, selected by implementation evidence"
  },
  { name: "rejectedFrustum", index: 5, semantic: "scene GPU frustum-filter rejected rows" },
  { name: "rejectedCone", index: 6, semantic: "cone rejects" },
  { name: "rejectedHzb", index: 7, semantic: "HZB rejects" },
  { name: "swClusters", index: 8, semantic: "software raster clusters" },
  { name: "swTriangles", index: 11, semantic: "software raster triangles" },
  { name: "shadedPixels", index: 13, semantic: "resolved visible pixels" },
  { name: "emptyVisibilityPixels", index: 14, semantic: "empty resolve pixels" },
  {
    name: "activeMaterials",
    index: 15,
    semantic: "active non-transparent MaterialRecords addressable by the bounded Material Resolve kernel set"
  },
  { name: "queueOverflowMask", index: 17, semantic: "registered queue overflow bits" },
  {
    name: "rootStageQueueReservations",
    index: 18,
    semantic: "sampled fused root/leaf global bounded queue reservation attempts"
  },
  {
    name: "traversalQueueReservations",
    index: 19,
    semantic: "sampled post-root hierarchy global bounded queue reservation attempts"
  },
  {
    name: "workGenerationDispatchUpdates",
    index: 20,
    semantic: "sampled workgroups that publish a next-round indirect dispatch extent"
  },
  {
    name: "workGenerationCasRetries",
    index: 21,
    semantic: "sampled failed bounded queue compare-exchange attempts"
  },
  {
    name: "invalidVisibilityKeys",
    index: 22,
    semantic: "final VisibilityKey V2 pixels using reserved or invalid logical identity"
  },
  {
    name: "gradientFallbackPixels",
    index: 23,
    semantic: "Material Resolve pixels using the conservative analytic-gradient fallback"
  },
  {
    name: "reactiveSurfacePixels",
    index: 24,
    semantic: "Material Resolve pixels whose temporal history must be rejected"
  },
  {
    name: "normalTexturePixels",
    index: 25,
    semantic: "Material Resolve pixels using a normal texture feature bit"
  },
  {
    name: "ormTexturePixels",
    index: 26,
    semantic: "Material Resolve pixels using an ORM texture feature bit"
  },
  {
    name: "emissiveTexturePixels",
    index: 27,
    semantic: "Material Resolve pixels using an emissive texture feature bit"
  },
  { name: "unlitSurfacePixels", index: 28, semantic: "Material Resolve pixels using the unlit feature bit" },
  {
    name: "iblSampledPixels",
    index: 48,
    semantic: "valid Surface pixels included in sampled IBL mip evidence"
  },
  { name: "iblMip0", index: 49, semantic: "IBL pixels whose nearest specular mip is 0" },
  { name: "iblMip1", index: 50, semantic: "IBL pixels whose nearest specular mip is 1" },
  { name: "iblMip2", index: 51, semantic: "IBL pixels whose nearest specular mip is 2" },
  { name: "iblMip3", index: 52, semantic: "IBL pixels whose nearest specular mip is 3" },
  { name: "iblMip4", index: 53, semantic: "IBL pixels whose nearest specular mip is 4" },
  { name: "iblMip5", index: 54, semantic: "IBL pixels whose nearest specular mip is 5" },
  { name: "iblMip6", index: 55, semantic: "IBL pixels whose nearest specular mip is 6" },
  { name: "iblMip7", index: 56, semantic: "IBL pixels whose nearest specular mip is 7" },
  { name: "iblMip8", index: 57, semantic: "IBL pixels whose nearest specular mip is 8 or above" },
  {
    name: "shadowCascade0RasterWork",
    index: 58,
    semantic: "sampled SecondaryRasterWork written for directional cascade 0"
  },
  {
    name: "shadowCascade1RasterWork",
    index: 59,
    semantic: "sampled SecondaryRasterWork written for directional cascade 1"
  },
  {
    name: "shadowCascade2RasterWork",
    index: 60,
    semantic: "sampled SecondaryRasterWork written for directional cascade 2"
  },
  {
    name: "shadowAtlasPixelsUpdated",
    index: 61,
    semantic: "sampled directional shadow atlas pixels updated"
  },
  {
    name: "shadowAlphaRasterWork",
    index: 62,
    semantic: "sampled alpha-tested directional SecondaryRasterWork"
  },
  {
    name: "shadowQueueOverflowMask",
    index: 63,
    semantic: "sampled per-cascade SecondaryRasterWork overflow bits"
  },
  { name: "transparentRasterWork", index: 64, semantic: "sampled bounded TransparentRasterWork written" },
  { name: "transparentTriangles", index: 65, semantic: "sampled exact transparent meshlet triangles" },
  { name: "transparentReactivePixels", index: 66, semantic: "sampled pixels covered by BLEND geometry" },
  {
    name: "transparentMomentFiniteFailures",
    index: 67,
    semantic: "sampled non-finite optical or power-moment pixels"
  },
  { name: "transparentQueueOverflowMask", index: 68, semantic: "sampled TransparentRasterWork overflow bit" },
  {
    name: "temporalReactivePixels",
    index: 69,
    semantic:
      "sampled TAA output or NSS internal positions whose closest-surface/current reactive signal reaches the configured diagnostic threshold"
  },
  {
    name: "temporalDisoccludedPixels",
    index: 70,
    semantic:
      "sampled TAA output or NSS internal positions whose closest-surface confidence is below the configured diagnostic threshold"
  },
  {
    name: "temporalHistoryRejectedPixels",
    index: 71,
    semantic:
      "sampled TAA output positions rejected by production hard gates or NSS internal positions whose packed history validity rounds to zero"
  },
  {
    name: "aoEvaluatedPixels",
    index: 72,
    semantic: "sampled GTAO-resolution pixels evaluated by the temporal evidence reducer"
  },
  {
    name: "aoHistoryAcceptedPixels",
    index: 73,
    semantic: "sampled GTAO pixels whose current temporal policy assigns non-zero history weight"
  },
  {
    name: "aoHistoryRejectedPixels",
    index: 74,
    semantic: "sampled GTAO pixels whose current temporal policy rejects history"
  },
  {
    name: "ssrTracePixels",
    index: 75,
    semantic: "sampled non-background pixels entering the current SSR hierarchical trace"
  },
  {
    name: "ssrHitPixels",
    index: 76,
    semantic: "sampled SSR trace pixels producing non-zero validated hit confidence"
  },
  { name: "ssrTraceSteps", index: 77, semantic: "sampled sum of hierarchical SSR trace iterations" },
  {
    name: "ssrMaxTraceSteps",
    index: 78,
    semantic: "sampled maximum hierarchical SSR trace iterations for one pixel"
  },
  {
    name: "ssrRoughnessRejectedPixels",
    index: 79,
    semantic:
      "sampled pixels rejected before SSR trace by the active roughness policy; zero on the pre-Q04 implementation"
  },
  {
    name: "ssrDistanceRejectedPixels",
    index: 80,
    semantic: "sampled pixels rejected by max-distance termination; zero on the pre-Q04 implementation"
  },
  {
    name: "ssrHighRoughnessTracePixels",
    index: 81,
    semantic: "sampled pixels rejected before SSR trace by the active roughness cutoff"
  },
  {
    name: "ssrDistanceLimitExceededPixels",
    index: 82,
    semantic: "sampled rays rejected by max-distance termination"
  },
  {
    name: "ssrValidationRejectedPixels",
    index: 83,
    semantic: "sampled hierarchical hits rejected by current depth, facing, edge or confidence validation"
  },
  {
    name: "ssgiEvaluatedPixels",
    index: 84,
    semantic: "sampled SSGI-resolution pixels entering the Three-derived horizon-bitfield trace"
  },
  {
    name: "ssgiTraceSamples",
    index: 85,
    semantic: "sampled SSGI slice-side-step candidates requested by the configured trace budget"
  },
  {
    name: "ssgiHistoryAcceptedPixels",
    index: 86,
    semantic: "sampled SSGI pixels whose unified temporal policy assigns non-zero history weight"
  },
  {
    name: "ssgiHistoryRejectedPixels",
    index: 87,
    semantic: "sampled SSGI pixels rejecting history for global validity, motion or disocclusion"
  },
  {
    name: "geometryNodesTested",
    index: 103,
    semantic: "ADR-0008 hierarchy nodes whose bounds/SSE were tested"
  },
  {
    name: "geometryClustersAccepted",
    index: 104,
    semantic: "ADR-0008 clusters accepted as renderable leaves after hierarchy selection"
  },
  {
    name: "geometryMeshletsSelected",
    index: 105,
    semantic: "ADR-0008 meshlets contained by accepted clusters and admitted to raster work generation"
  },
  {
    name: "geometryMeshletWorksProduced",
    index: 106,
    semantic:
      "ADR-0008 bounded MeshletRasterWork records safely published; zero on the legacy triangle-work baseline"
  },
  {
    name: "geometryCandidateTriangles",
    index: 107,
    semantic: "ADR-0008 triangle candidates presented to correctness classification"
  },
  {
    name: "geometryRiskyTriangles",
    index: 108,
    semantic: "ADR-0008 triangles in meshlets exclusively routed through selective exact raster"
  },
  {
    name: "geometryExactSurvivedTriangles",
    index: 109,
    semantic: "ADR-0008 exact-path triangles surviving clipping and degeneracy rejection"
  },
  {
    name: "geometryRasterTriangles",
    index: 110,
    semantic: "ADR-0008 non-padding triangles submitted to fixed-function raster consumers"
  },
  {
    name: "geometryPaddedVertices",
    index: 111,
    semantic: "ADR-0008 bucket padding vertex invocations outside actual meshlet triangle ranges"
  },
  {
    name: "geometryVisiblePixels",
    index: 112,
    semantic: "ADR-0008 valid VisibilityKey pixels observed by the sampled visibility reducer"
  },
  {
    name: "geometryQueueBytes",
    index: 113,
    semantic:
      "ADR-0008 payload bytes safely published to geometry traversal/selection/raster/exact queues; headers and indirect records excluded"
  },
  {
    name: "meshletQueueAttempted",
    index: 114,
    semantic: "GpuMeshletRasterWork records requested from the correctness-critical bounded queue"
  },
  {
    name: "meshletQueueWritten",
    index: 115,
    semantic: "GpuMeshletRasterWork records safely published within capacity"
  },
  {
    name: "meshletQueueConsumed",
    index: 116,
    semantic: "GpuMeshletRasterWork records read by the GPU validation or raster consumer"
  },
  {
    name: "meshletQueueOverflow",
    index: 117,
    semantic:
      "GpuMeshletRasterWork records not published because an all-or-nothing reservation exceeded capacity"
  },
  {
    name: "meshletQueueInvalid",
    index: 118,
    semantic: "GpuMeshletRasterWork records rejected by the GPU identity/generation oracle"
  },
  {
    name: "meshletBucketNonEmpty",
    index: 119,
    semantic: "non-empty bounded meshlet raster buckets after GPU histogram/prefix"
  },
  {
    name: "meshletBucketDraws",
    index: 120,
    semantic: "fixed bounded standard drawIndirect records generated entirely on GPU"
  },
  {
    name: "meshletSubgroupReservations",
    index: 121,
    semantic: "workgroup tile reservations issued by the subgroup ballot/prefix compaction specialization"
  },
  {
    name: "meshletPortableReservations",
    index: 122,
    semantic: "workgroup tile reservations issued by the portable shared-memory prefix compaction fallback"
  },
  {
    name: "meshletIndirectInstances",
    index: 123,
    semantic: "sum of GPU-generated bucket drawIndirect instanceCount fields"
  },
  {
    name: "meshletRasterTriangles",
    index: 124,
    semantic: "non-padding triangles submitted through ADR-0008 meshlet bucket drawIndirect"
  },
  {
    name: "longRangeBrick4Receivers",
    index: 132,
    semantic: "sampled receivers selecting valid Brick4 long-range diffuse"
  },
  {
    name: "longRangeProbeReceivers",
    index: 133,
    semantic: "sampled receivers selecting valid Probe Volume long-range diffuse"
  },
  {
    name: "longRangeIblReceivers",
    index: 134,
    semantic: "sampled receivers falling back to IBL long-range diffuse"
  },
  {
    name: "longRangeBlackReceivers",
    index: 135,
    semantic: "sampled receivers falling back to black because no long-range provider is valid"
  },
  {
    name: "longRangeInvalidGeneration",
    index: 136,
    semantic:
      "sampled receiver/provider candidates rejected because the authored and resident generations differ"
  },
  {
    name: "longRangeNonresidentFallbacks",
    index: 137,
    semantic:
      "sampled receiver/provider candidates falling through because required long-range data is not resident"
  },
  {
    name: "longRangeProviderUnassigned",
    index: 138,
    semantic:
      "sampled valid receivers for which the authoritative long-range producer emitted no provider identity"
  },
  {
    name: "longRangeProviderDuplicates",
    index: 139,
    semantic: "sampled valid receivers for which more than one authoritative long-range provider was selected"
  },
  // Slots 140..191 are retired Surface ABI holes; live counter indices stay unchanged.
  {
    name: "localLightAbi",
    index: 192,
    semantic: "finalized LocalLightWork header word 0; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightMode",
    index: 193,
    semantic: "finalized LocalLightWork header word 1; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightFlags",
    index: 194,
    semantic: "finalized LocalLightWork header word 2; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightEpoch",
    index: 195,
    semantic: "finalized LocalLightWork header word 3; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightFrame",
    index: 196,
    semantic: "finalized LocalLightWork header word 4; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightPublication",
    index: 197,
    semantic: "finalized LocalLightWork header word 5; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightAdmitted",
    index: 198,
    semantic: "finalized LocalLightWork header word 6; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightAllOffset",
    index: 199,
    semantic: "finalized LocalLightWork header word 7; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightGlobalCount",
    index: 200,
    semantic: "finalized LocalLightWork header word 8; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightGlobalOffset",
    index: 201,
    semantic: "finalized LocalLightWork header word 9; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightClusters",
    index: 202,
    semantic: "finalized LocalLightWork header word 10; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightIndexCapacity",
    index: 203,
    semantic: "finalized LocalLightWork header word 11; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightIndicesOffset",
    index: 204,
    semantic: "finalized LocalLightWork header word 12; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightIndicesWritten",
    index: 205,
    semantic: "finalized LocalLightWork header word 13; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightRegionTasks",
    index: 206,
    semantic: "finalized LocalLightWork header word 14; sampled copy, not BRDF evaluations"
  },
  {
    name: "localLightTaskBudget",
    index: 207,
    semantic: "finalized LocalLightWork header word 15; sampled copy, not BRDF evaluations"
  },
  // Initialization-scheduling amplification. The three words come from buffers
  // that already exist and are already written in the same frame, so these are
  // sampled copies with no extra dispatch. Publication amplification is
  // invalidated/selected per published geometry page; the remaining dirty
  // backlog is dirty - selected.
  {
    name: "vsmDirtyPagesDirty",
    index: 208,
    semantic: "sampled VSM dirty page candidates before the bounded selection"
  },
  {
    name: "vsmDirtyPagesSelected",
    index: 209,
    semantic: "sampled VSM complete pages selected for raster work this frame"
  },
  {
    name: "vsmDirtyPagesInvalidated",
    index: 210,
    semantic: "sampled VSM pages whose content was invalidated by caster damage"
  },
  {
    name: "vsmDirtyPagesPending",
    index: 211,
    semantic: "sampled VSM dirty pages unselected this frame and carried in the backlog"
  }
] as const;

export type GpuCounterFieldName = (typeof GPU_COUNTER_FIELDS)[number]["name"];
export type GpuCounterValues = Record<GpuCounterFieldName, number>;

export interface GpuFrameCounterBufferOptions {
  slotCount?: number;
  onResult: (frameIndex: number, values: GpuCounterValues, identity: GpuFrameCounterReadbackIdentity) => void;
  onError?: (frameIndex: number, error: unknown, identity: GpuFrameCounterReadbackIdentity) => void;
  resourceAccounting?: ResourceAccounting;
}

export interface GpuFrameCounterReadbackIdentity {
  readonly generation: number;
  readonly sourceReceipt: object | undefined;
  readonly issuance: GpuReadbackIssuance | undefined;
}

/** Owner of the fixed GPU counter ABI and its sampled readback ring. */
export class GpuFrameCounterBuffer {
  readonly buffer: GPUBuffer;
  private readonly ring: GpuReadbackRing;
  private readonly accountingHandle?: AccountingResourceHandle;
  private readonly resourceAccounting?: ResourceAccounting;

  constructor(device: GPUDevice, options: GpuFrameCounterBufferOptions) {
    this.resourceAccounting = options.resourceAccounting;
    this.buffer = device.createBuffer({
      label: "FrameProfiler/GPU counters v1",
      size: GPU_COUNTER_BYTE_SIZE,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    this.accountingHandle = options.resourceAccounting?.created({
      kind: "buffer",
      category: "profiler",
      owner: "FrameProfiler/GPU counters",
      bytes: GPU_COUNTER_BYTE_SIZE,
      label: "FrameProfiler/GPU counters v1",
    });
    this.ring = new GpuReadbackRing(device, {
      byteLength: GPU_COUNTER_BYTE_SIZE,
      slotCount: options.slotCount ?? 3,
      label: "FrameProfiler/GPU counter readback",
      resourceAccounting: options.resourceAccounting,
      resourceCategory: "readback",
      resourceOwner: "FrameProfiler/GPU counter readback",
      onResult: ({ frameIndex, data, generation, sourceReceipt, issuance }) => {
        options.onResult(frameIndex, decodeGpuCounterValues(new Uint32Array(data)), {
          generation,
          sourceReceipt,
          issuance,
        });
      },
      onError: ({ frameIndex, error, generation, sourceReceipt, issuance }) =>
        options.onError?.(frameIndex, error, { generation, sourceReceipt, issuance }),
    });
  }

  get stats(): GpuReadbackRingStats {
    return this.ring.stats;
  }

  clear(encoder: Pick<GPUCommandEncoder, "clearBuffer">): void {
    encoder.clearBuffer(this.buffer, 0, GPU_COUNTER_BYTE_SIZE);
  }

  copyField(
    encoder: Pick<GPUCommandEncoder, "copyBufferToBuffer">,
    field: GpuCounterFieldName,
    source: GPUBuffer,
    sourceOffset = 0,
  ): void {
    encoder.copyBufferToBuffer(
      source,
      sourceOffset,
      this.buffer,
      counterByteOffset(field),
      Uint32Array.BYTES_PER_ELEMENT,
    );
  }

  encodeReadback(
    encoder: Pick<GPUCommandEncoder, "copyBufferToBuffer">,
    frameIndex: number,
    identity: {
      readonly runId?: string;
      readonly deviceEpoch?: number;
      readonly sourceReceipt?: object;
    } = {},
  ): GpuReadbackTicket | null {
    return this.ring.encodeCopy(encoder, this.buffer, 0, frameIndex, identity);
  }

  markSubmitted(ticket: GpuReadbackTicket, issuance?: GpuReadbackIssuance): void {
    this.ring.markSubmitted(ticket, issuance);
  }

  cancel(ticket: GpuReadbackTicket, error: unknown): void {
    this.ring.cancel(ticket, error);
  }

  destroy(): void {
    this.ring.destroy();
    this.buffer.destroy();
    if (this.accountingHandle !== undefined) {
      // The counter storage and staging ring have distinct categories.
      // Both are released only by this owner.
      this.resourceAccounting!.destroyed(this.accountingHandle);
    }
  }
}

export function counterByteOffset(field: GpuCounterFieldName): number {
  const definition = GPU_COUNTER_FIELDS.find((candidate) => candidate.name === field);
  if (definition === undefined) throw new RangeError(`Unknown GPU counter '${field}'`);
  return definition.index * Uint32Array.BYTES_PER_ELEMENT;
}

export function decodeGpuCounterValues(values: Uint32Array): GpuCounterValues {
  if (values.byteLength < GPU_COUNTER_BYTE_SIZE) {
    throw new RangeError(`GPU counter payload must contain ${GPU_COUNTER_BYTE_SIZE} bytes`);
  }
  const decoded = {} as GpuCounterValues;
  for (const field of GPU_COUNTER_FIELDS) decoded[field.name] = values[field.index] ?? 0;
  return decoded;
}
