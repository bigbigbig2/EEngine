import type { FrameGraphResourceDomain, ResourceId } from "../../framegraph/ResourceHandle.js";

export type ResolutionDomain = FrameGraphResourceDomain;

export interface TextureDomain<D extends ResolutionDomain = ResolutionDomain> {
  readonly domain: D;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

/** Frame-local logical identity table consumed by VisibilityKey V2 users. */
export interface MeshletWorkFrame {
  readonly records: ResourceId;
  readonly capacity: number;
  readonly partition: 0;
  readonly generation: "queue-header";
}

/** Final Packed visibility product. Runtime state stays in its owning feature. */
export interface VisibilityFrame {
  readonly visibilityKey: ResourceId;
  /** Same depth winner as VisibilityKey; background is the 0xff sentinel. */
  readonly depth: ResourceId;
  /** Per-pixel r32uint instance_id_tex (slot+1, 0xffffffff = sky) written alongside VisibilityKey. */
  readonly instanceId?: ResourceId;
  /** Optional lazy rg32uint dynamic velocity written by sparse Early-Z wind pass when active. */
  readonly dynamicVelocity?: ResourceId;
  /** Optional per-instance temporal revision table stamped during instance build. */
  readonly instanceRevs?: ResourceId;
  readonly meshletWork: MeshletWorkFrame;
  /** GPU-selected current clip/normal transforms; Scene remains authoritative. */
  readonly frameInstances: ResourceId;
  /** Shared clip vertices and source/final directory namespaces. */
  readonly frameGeometry: ResourceId;
  readonly domain: TextureDomain<"internal-full">;
}

export function meshletWorkFrame(input: MeshletWorkFrame): MeshletWorkFrame {
  requireResourceId(input.records, "MeshletWorkFrame.records");
  if (!Number.isSafeInteger(input.capacity) || input.capacity <= 0) {
    throw new RangeError("MeshletWorkFrame.capacity must be a positive integer");
  }
  if (input.partition !== 0 || input.generation !== "queue-header") {
    throw new Error("MeshletWorkFrame requires partition 0 and queue-header generation");
  }
  return Object.freeze({ ...input });
}

export function textureDomain<D extends ResolutionDomain>(
  domain: D,
  width: number,
  height: number,
  scale: number,
): TextureDomain<D> {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError("TextureDomain width and height must be positive integers");
  }
  if (!Number.isFinite(scale) || scale <= 0) throw new RangeError("TextureDomain scale must be positive");
  return Object.freeze({ domain, width, height, scale });
}

/** Working-linear pre-exposure identity shared by every HDR-like FrameProduct. */
export interface PreExposureContract {
  readonly multiplier: number;
  readonly generation: number;
  readonly colorSpace: "working-linear";
}

/** Finalized frame-local local-light products consumed by native direct lighting. */
export interface LocalLightWorkProduct {
  readonly parameters: ResourceId;
  readonly lookup: ResourceId;
  readonly data: ResourceId;
  readonly width: number;
  readonly height: number;
  readonly tileSize: number;
  readonly depthSlices: number;
}

function requireResourceId(value: ResourceId | null, name: string): void {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0)) {
    throw new RangeError(`${name} must be a non-negative resource id or null`);
  }
}

export function visibilityFrame(input: VisibilityFrame): VisibilityFrame {
  requireResourceId(input.visibilityKey, "VisibilityFrame.visibilityKey");
  requireResourceId(input.depth, "VisibilityFrame.depth");
  requireResourceId(input.frameInstances, "VisibilityFrame.frameInstances");
  requireResourceId(input.frameGeometry, "VisibilityFrame.frameGeometry");
  if (input.domain.domain !== "internal-full") {
    throw new Error("VisibilityFrame must be produced at internal-full resolution");
  }
  return Object.freeze({
    ...input,
    meshletWork: meshletWorkFrame(input.meshletWork),
    domain: textureDomain("internal-full", input.domain.width, input.domain.height, input.domain.scale),
  });
}

/** Freeze the producer/consumer ABI for one finalized local-light frame. */
export function localLightWorkProduct(input: LocalLightWorkProduct): LocalLightWorkProduct {
  for (const name of ["parameters", "lookup", "data"] as const) {
    requireResourceId(input[name], `LocalLightWorkProduct.${name}`);
  }
  if (
    !Number.isInteger(input.width) ||
    input.width <= 0 ||
    !Number.isInteger(input.height) ||
    input.height <= 0
  ) {
    throw new RangeError("LocalLightWorkProduct dimensions must be positive integers");
  }
  if (
    !Number.isInteger(input.tileSize) ||
    input.tileSize <= 0 ||
    !Number.isInteger(input.depthSlices) ||
    input.depthSlices <= 0
  ) {
    throw new RangeError("LocalLightWorkProduct layout must be positive integers");
  }
  return Object.freeze({ ...input });
}
