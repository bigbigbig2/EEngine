import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { VsmCapabilities } from "./VsmCapabilities.js";
import type { VsmResources } from "./VsmResources.js";

/** GPU-owned residency publication for one VSM frame. No CPU page decisions live here. */
export interface VsmAllocationFrame {
  readonly allocation: ResourceId;
  readonly demand: ResourceId;
  readonly admitted: ResourceId;
  readonly pageTable: ResourceId;
  readonly metaTable: ResourceId;
  readonly contentVersion: ResourceId;
  readonly generation: number;
  readonly capacity: number;
}

export function virtualEntryCount(capabilities: VsmCapabilities): number {
  return capabilities.virtualEntryCount;
}
