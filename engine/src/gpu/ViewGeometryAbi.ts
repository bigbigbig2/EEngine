export interface ViewGeometryBudget {
  readonly maxBytes: number;
}
// Wave 4 eliminates the 128 MiB indexed triangle packet payload; this default
// cap now bounds per-view cluster queues and SW raster scratch.
export const DEFAULT_VIEW_GEOMETRY_MAX_BYTES = 128 * 1024 ** 2;
export const DEFAULT_VIEW_GEOMETRY_OWNER_MAX_BYTES = 1024 * 1024 ** 2;
export const VIEW_CLUSTER_REF_BYTES = 8;
/** Spec B 32-bit 2-pass SW raster surviving triangle compact record (32 B / tri). */
export const SW_SURVIVING_TRI_BYTES = 32;
/** Default Spec B surviving triangle ring capacity (524,288 tris = 16 MiB; overflow fuse protects above cap). */
export const SW_SURVIVING_TRI_DEFAULT_CAPACITY = 524288;
/** Compact HW-MRT-only culled triangle index ceiling (2,097,152 tris @ 12 B/tri = 24 MiB max; replaces 128 MiB payload). */
export const HW_MRT_INDEX_TRI_DEFAULT_CAPACITY = 2621440;
/** Indirect dispatch byte offsets inside ViewGeometryExecution's 160 B dispatch buffer. */
export const VIEW_GEOMETRY_DISPATCH_BYTES = 160;
export const VIEW_GEOMETRY_DISPATCH_OFFSETS = Object.freeze({
  traversal: 0,
  selectGroups: 16,
  routeScatter: 32,
  swClear: 48,
  swRaster: 64,
  swVis32: 80,
  swOverflow32: 96,
  microTiles: 112,
  microDense: 128,
  hwCull: 144
});
// Control/queue addresses remain u32. Vertex/triangle diagnostics use carry
// words so a conservative full-scene bound cannot reject otherwise legal work.
export const VIEW_GEOMETRY_CONTROL_BYTES = 96;
export const VIEW_GEOMETRY_CONTROL_HIGH_OFFSETS = Object.freeze({
  transformedVertices: 64,
  emittedVertices: 68,
  emittedTriangles: 72,
  selectedVertices: 76
});
// Separate bounded control working set (scales dynamically up to 24 MiB on mega-scenes,
// while small scenes allocate only their power-of-2 demand). Larger worlds retain complete
// batch splitting at these portable limits.
export const VIEW_GEOMETRY_NODE_CAPACITY = 524288;
export const VIEW_GEOMETRY_REF_QUEUE_CAPACITY = 1048576;
export const VIEW_GEOMETRY_CONTROL_OFFSETS = Object.freeze({
  count: 0,
  status: 4,
  generation: 8,
  groupTasks: 12,
  visitedNodes: 16,
  selectedClusters: 20,
  predictedNodes: 24,
  recoveredNodes: 28,
  transformedVertices: 32,
  emittedVertices: 36,
  emittedTriangles: 40,
  culledTriangles: 44,
  predictedClusters: 48,
  currentClusterTests: 52,
  rejectPressure: 56,
  selectedVertices: 60,
  // Triangles a full packet could not hold, and bins whose reservation was
  // scaled down. Nonzero is degraded output, not a failed frame.
  packetDroppedTriangles: 80,
  packetScaledBins: 84,
  // Traversal work a full node/group/ref queue could not hold (review 10.20),
  // and the largest single wave seen. Nonzero drops are degraded output.
  traversalDropped: 88,
  traversalPeakWave: 92
});
export type ViewGeometryControlSnapshot = Readonly<
  Record<keyof typeof VIEW_GEOMETRY_CONTROL_OFFSETS, number>
>;
export function viewGeometryControlSnapshot(bytes: ArrayBuffer): ViewGeometryControlSnapshot {
  if (bytes.byteLength !== VIEW_GEOMETRY_CONTROL_BYTES)
    throw new RangeError("Invalid View completion extent");
  const view = new DataView(bytes);
  return Object.freeze(
    Object.fromEntries(
      Object.entries(VIEW_GEOMETRY_CONTROL_OFFSETS).map(([name, offset]) => [
        name,
        view.getUint32(offset, true) +
          (name in VIEW_GEOMETRY_CONTROL_HIGH_OFFSETS
            ? view.getUint32(VIEW_GEOMETRY_CONTROL_HIGH_OFFSETS[name as keyof typeof VIEW_GEOMETRY_CONTROL_HIGH_OFFSETS], true) * 2 ** 32
            : 0)
      ])
    )
  ) as ViewGeometryControlSnapshot;
}
// Wave 4 hybrid SW+HW cluster binning ABI:
// Header: 16 u32 words (64 B):
//   [0]=status, [1]=sw_count, [2]=hw_count, [3]=total_clusters (0 on error),
//   [4]=vis_hw_count, [5]=sw_dropped, [6]=hw_dropped, [7]=mrt_hw_count,
//   [8..11]=SW Merge DrawIndirectArgs (vertexCount=0|3, instanceCount=1, 0, 0),
//   [12]=total_tris, [13]=mrt_raw_tris, [14]=mrt_spilled_tris (zero-drop overflow to vis_bins), [15]=empty_flag.
// Per-bin records at word 16 + bin * VIEW_GEOMETRY_BIN_WORDS (12 words = 48 B/bin):
//   [+0]=count, [+1]=first_cluster, [+2]=write_cursor, [+3]=raw_tris,
//   [+4..+8]=DrawIndirectArgs(384, count, 0, firstInstance) for VisBuffer/Transparency bins OR
//            DrawIndexedIndirectArgs(indexCount, 1, firstIndex, 0, 0) for Scheme 2B HW MRT bins,
//   [+9]=slice_tris (max surviving tris in hwIndices slice), [+10]=write_tris, [+11]=reserved.
export const VIEW_GEOMETRY_BIN_HEADER_WORDS = 16;
export const VIEW_GEOMETRY_BIN_WORDS = 12;
export const VIEW_GEOMETRY_BIN_DRAW_WORD_OFFSET = 4;
export const VIEW_GEOMETRY_SW_MERGE_DRAW_BYTE_OFFSET = 8 * 4;
export const VIEW_GEOMETRY_KEY_FORMAT: GPUTextureFormat = "rg32uint";
export const VIEW_GEOMETRY_KEY_BYTES = 8;
export const VIEW_GEOMETRY_REJECT_BYTES = 32;
export const VIEW_GEOMETRY_STATUS = Object.freeze({
  InvalidMetadata: 1,
  CapacityCertificate: 2,
  InvalidDescriptor: 4,
  InvalidTopology: 8
});

export const VIEW_GEOMETRY_WGSL = /* wgsl */ `
struct ViewClusterRef {
  instance_slot: u32,
  descriptor_slot: u32,
}
struct ViewGeometryControl {
  count: atomic<u32>,
  status: atomic<u32>,
  generation: atomic<u32>,
  group_tasks: atomic<u32>,
  visited_nodes: atomic<u32>,
  selected_clusters: atomic<u32>,
  predicted_nodes: atomic<u32>,
  recovered_nodes: atomic<u32>,
  transformed_vertices: atomic<u32>,
  emitted_vertices: atomic<u32>,
  emitted_triangles: atomic<u32>,
  culled_triangles: atomic<u32>,
  predicted_clusters: atomic<u32>,
  current_cluster_tests: atomic<u32>,
  reject_pressure: atomic<u32>,
  selected_vertices: atomic<u32>,
  transformed_vertices_high: atomic<u32>,
  emitted_vertices_high: atomic<u32>,
  emitted_triangles_high: atomic<u32>,
  selected_vertices_high: atomic<u32>,
  packet_dropped_triangles: atomic<u32>,
  packet_scaled_bins: atomic<u32>,
  traversal_dropped: atomic<u32>,
  traversal_peak_wave: atomic<u32>,
}
struct ViewClusterQueue {
  control: ViewGeometryControl,
  refs: array<ViewClusterRef>,
}
struct ViewGeometryControlRead {
  count: u32, status: u32, generation: u32, group_tasks: u32,
  visited_nodes: u32, selected_clusters: u32, predicted_nodes: u32, recovered_nodes: u32,
  transformed_vertices: u32, emitted_vertices: u32, emitted_triangles: u32, culled_triangles: u32,
  predicted_clusters: u32, current_cluster_tests: u32, reject_pressure: u32, selected_vertices: u32,
  transformed_vertices_high: u32, emitted_vertices_high: u32, emitted_triangles_high: u32, selected_vertices_high: u32,
  packet_dropped_triangles: u32, packet_scaled_bins: u32,
  traversal_dropped: u32, traversal_peak_wave: u32,
}
struct ViewClusterQueueRead {
  control: ViewGeometryControlRead,
  refs: array<ViewClusterRef>,
}
struct ViewGeometryReject {
  instance_slot: u32,
  geometry_slot: u32,
  node: u32,
  mask0: u32,
  mask1: u32,
  mask2: u32,
  mask3: u32,
  kind: u32,
}
struct ViewGeometryKey {
  instance_slot: u32,
  descriptor_slot: u32,
  primitive: u32,
  valid: bool,
  empty: bool,
}
const VIEW_GEOMETRY_KEY_MRT_BIT: u32 = 0x80000000u;
fn view_geometry_key_encode(instance_slot: u32, descriptor_slot: u32, primitive: u32) -> vec2u {
  return vec2u(instance_slot, descriptor_slot | (primitive << 24u));
}
fn view_geometry_key_is_mrt(key: vec2u) -> bool {
  return !all(key == vec2u(0xffffffffu)) && (key.y & VIEW_GEOMETRY_KEY_MRT_BIT) != 0u;
}
fn view_geometry_key_decode(key: vec2u) -> ViewGeometryKey {
  let raw_y = key.y & 0x7fffffffu;
  let primitive = raw_y >> 24u;
  let descriptor = raw_y & 0xffffffu;
  let empty = all(key == vec2u(0xffffffffu));
  return ViewGeometryKey(key.x, descriptor, primitive,
    !empty && !all(key==vec2u(0xfffffffeu)) && key.x != 0xffffffffu && descriptor != 0u && descriptor != 0xffffffu && primitive < 128u,
    empty);
}
`;

/** Carry is counted by the invocation whose low-word atomic crosses 2^32.
 * Readers consume only after the normal frame fence, never between the words. */
export function viewGeometryWideCounterAdd(owner: string, field: string, value: string): string {
  return /* wgsl */ `{
    let counter_increment = ${value};
    let counter_previous = atomicAdd(&${owner}.control.${field}, counter_increment);
    if counter_previous > 0xffffffffu - counter_increment {
      atomicAdd(&${owner}.control.${field}_high, 1u);
    }
  }`;
}

export interface ViewGeometryCapacity {
  readonly refs: number;
  readonly bins: number;
  readonly hwClustersBytes: number;
  readonly swClustersBytes: number;
  readonly binTagsBytes: number;
  readonly controlBytes: number;
}

/**
 * Wave 4 cluster-queue capacity for non-indexed HW drawIndirect(384) + Compute SW micro-tri raster.
 * Zero 128 MiB triangle index payload, zero provoking topology aliases.
 */
export function viewGeometryCapacity(
  refs: number,
  bins: number
): ViewGeometryCapacity {
  if (
    !Number.isInteger(refs) ||
    refs < 128 ||
    refs > VIEW_GEOMETRY_REF_QUEUE_CAPACITY ||
    !Number.isInteger(bins) ||
    bins < 1 ||
    bins > 65535
  ) {
    throw new RangeError("Geometry cluster queue/bin profile is invalid");
  }
  return Object.freeze({
    refs,
    bins,
    hwClustersBytes: refs * VIEW_CLUSTER_REF_BYTES,
    swClustersBytes: refs * VIEW_CLUSTER_REF_BYTES,
    binTagsBytes: refs * 4,
    controlBytes:
      Math.ceil(((VIEW_GEOMETRY_BIN_HEADER_WORDS + bins * VIEW_GEOMETRY_BIN_WORDS) * 4) / 256) * 256
  });
}
