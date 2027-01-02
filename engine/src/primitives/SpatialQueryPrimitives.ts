/**
 * Layer-2 Production Core-8 Exact Spatial Intersection Contract (Stage 2 / S2).
 *
 * Operates directly on the real production wide `CWBVH-8` (`GiSceneQuery` / `WorldSceneQuery`)
 * built over compact `OEGPACK 7` Virtual Geometry residency + `TextureResidency` / SW-OMM
 * alpha-mask evaluation — ZERO uncompressed triangle soup, ZERO CPU BVH-2, ZERO secondary
 * 65 MiB `CoreMeta` mirror copy (in-place Core-8 unified directory arena).
 *
 * Enforces the Three-State Transport Contract:
 *   - `TRANSPORT_STATUS.Resolved`    (0): exact opaque hit or verified sky escape inside domain
 *   - `TRANSPORT_STATUS.Transparent` (1): traversed transparent/transmissive surface with spectral T
 *   - `TRANSPORT_STATUS.Unresolved`  (2): unbacked page, overflow, or out-of-domain (NEVER sky!)
 */

import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { GiSceneQuery } from "../render/gi/GiSceneQuery.js";
import {
  GI_CWBVH8_SHADOW_ALPHA_FALLBACK,
  GI_CWBVH8_SHADOW_CLEAR,
  GI_CWBVH8_SHADOW_OCCLUDED,
  GI_CWBVH8_SHADOW_TRANSMISSIVE,
  GI_CWBVH8_SHADOW_UNKNOWN
} from "../shaders/gi/gi_cwbvh8.js";
import { assertCore8StorageBudget, TRANSPORT_STATUS } from "../world/Core8WorldAbi.js";

export type TransportStatus = (typeof TRANSPORT_STATUS)[keyof typeof TRANSPORT_STATUS];

/** Maximum storage buffers per stage for Core-8 inline CWBVH-8 spatial queries (nodes, leaves, bank0, unifiedCoreMeta = 4 read-only). */
export const REAL_CWBVH8_CORE8_WORLD_STORAGE_BUFFERS = 4;

export interface Core8SpatialQueryBindingResult {
  readonly bindGroup: GPUBindGroup;
  readonly storageBufferCount: number;
  readonly inPlaceZeroCopyMeta: boolean;
}

/**
 * Map `GiCwbvh8ShadowHit.statusFlags` into the canonical Three-State Transport Contract.
 * Strictly preserves `UNKNOWN` / unbacked alpha fallback as `TRANSPORT_STATUS.Unresolved`
 * (NEVER silently downgraded to sky or clear!).
 */
export function mapCwbvhShadowStatusToTransport(statusFlags: number): TransportStatus {
  if ((statusFlags & (GI_CWBVH8_SHADOW_UNKNOWN | GI_CWBVH8_SHADOW_ALPHA_FALLBACK)) !== 0) {
    return TRANSPORT_STATUS.Unresolved;
  }
  if ((statusFlags & GI_CWBVH8_SHADOW_TRANSMISSIVE) !== 0 && (statusFlags & GI_CWBVH8_SHADOW_OCCLUDED) === 0) {
    return TRANSPORT_STATUS.Transparent;
  }
  if ((statusFlags & (GI_CWBVH8_SHADOW_CLEAR | GI_CWBVH8_SHADOW_OCCLUDED)) !== 0 || statusFlags === 0) {
    return TRANSPORT_STATUS.Resolved;
  }
  return TRANSPORT_STATUS.Unresolved;
}

/**
 * Shared WGSL Three-State helper converting `GiCwbvh8ShadowHit.statusFlags` into
 * canonical `TRANSPORT_STATUS_*` codes inside any Core-8 compute consumer.
 */
export const CWBVH8_THREE_STATE_WGSL = /* wgsl */ `
fn cwbvh8_status_to_transport(status_flags: u32) -> u32 {
  if ((status_flags & (${GI_CWBVH8_SHADOW_UNKNOWN}u | ${GI_CWBVH8_SHADOW_ALPHA_FALLBACK}u)) != 0u) {
    return TRANSPORT_STATUS_UNRESOLVED;
  }
  if ((status_flags & ${GI_CWBVH8_SHADOW_TRANSMISSIVE}u) != 0u && (status_flags & ${GI_CWBVH8_SHADOW_OCCLUDED}u) == 0u) {
    return TRANSPORT_STATUS_TRANSPARENT;
  }
  return TRANSPORT_STATUS_RESOLVED;
}
`;

/**
 * Acquire the real production Core-8 `CWBVH-8` inline bind group directly from `GiSceneQuery`
 * (backed by the single zero-copy in-place directory + meta arena and resident VG bank 0).
 */
export function acquireCore8SpatialQueryGroup(
  query: GiSceneQuery,
  command: GPUCommandContext,
  layout: GPUBindGroupLayout,
  consumerExtraStorageBuffers: number,
  smoothNormals = true
): Core8SpatialQueryBindingResult | null {
  const totalStorage = REAL_CWBVH8_CORE8_WORLD_STORAGE_BUFFERS + consumerExtraStorageBuffers;
  assertCore8StorageBudget("Core8SpatialQuery(CWBVH-8)", totalStorage);
  const group = query.encodeInlineCore8ShadowGroup(command, layout, { smoothNormals });
  if (group === null) {
    return null;
  }
  return Object.freeze({
    bindGroup: group,
    storageBufferCount: totalStorage,
    inPlaceZeroCopyMeta: true
  });
}

export { TRANSPORT_STATUS };
