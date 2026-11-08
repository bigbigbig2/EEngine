import { GPU_INSTANCE_FLAGS } from "./GpuInstanceAbi.js";
import {
  GPU_MATERIAL_VISIBILITY_ALPHA_MODE,
  GPU_MATERIAL_VISIBILITY_FLAGS,
  type GpuMaterialVisibilityPackedSource
} from "./GpuMaterialVisibilityAbi.js";
import { decodeVisibilityKey, type VisibilityKey } from "./GpuVisibilityKeyAbi.js";

export const GPU_VISIBILITY_DEBUG_RESOLVE_ABI_VERSION = 3;
export const GPU_VISIBILITY_DEBUG_SETTINGS_U32_COUNT = 8;
export const GPU_VISIBILITY_DEBUG_SETTINGS_SIZE = GPU_VISIBILITY_DEBUG_SETTINGS_U32_COUNT * 4;

export const GPU_VISIBILITY_DEBUG_STATUS = Object.freeze({
  Valid: 0,
  Empty: 1,
  InvalidKey: 2,
  MeshletWorkOutOfRange: 3,
  MeshletOutOfRange: 4,
  TriangleOutOfRange: 5,
  InstanceOutOfRange: 6,
  GeometryOutOfRange: 7,
  MaterialOutOfRange: 8,
  MaterialRecordInvalid: 9,
  InactiveInstance: 10,
  IdentityMismatch: 11,
  BlendMaterial: 12
} as const);

export type GpuVisibilityDebugStatus =
  (typeof GPU_VISIBILITY_DEBUG_STATUS)[keyof typeof GPU_VISIBILITY_DEBUG_STATUS];

export const GPU_VISIBILITY_DEBUG_COLORS = Object.freeze({
  Empty: Object.freeze([0, 0, 0] as const),
  InvalidKey: Object.freeze([1, 0, 1] as const),
  MeshletWorkOutOfRange: Object.freeze([1, 0, 0] as const),
  MeshletOutOfRange: Object.freeze([1, 1, 0] as const),
  TriangleOutOfRange: Object.freeze([0.5, 1, 0] as const),
  InstanceOutOfRange: Object.freeze([0, 1, 1] as const),
  GeometryOutOfRange: Object.freeze([0, 0.5, 1] as const),
  MaterialOutOfRange: Object.freeze([0.5, 0, 1] as const),
  MaterialRecordInvalid: Object.freeze([1, 1, 1] as const),
  InactiveInstance: Object.freeze([0.5, 0.5, 0.5] as const),
  IdentityMismatch: Object.freeze([1, 0.25, 0.5] as const),
  BlendMaterial: Object.freeze([1, 0.5, 1] as const)
} as const);

export const GPU_VISIBILITY_DEBUG_STATUS_WGSL = /* wgsl */ `
const EENGINE_VIS_DEBUG_VALID: u32 = ${GPU_VISIBILITY_DEBUG_STATUS.Valid}u;
const EENGINE_VIS_DEBUG_EMPTY: u32 = ${GPU_VISIBILITY_DEBUG_STATUS.Empty}u;
const EENGINE_VIS_DEBUG_INVALID_KEY: u32 = ${GPU_VISIBILITY_DEBUG_STATUS.InvalidKey}u;
const EENGINE_VIS_DEBUG_RASTER_WORK_OOB: u32 = ${GPU_VISIBILITY_DEBUG_STATUS.MeshletWorkOutOfRange}u;
const EENGINE_VIS_DEBUG_MESHLET_OOB: u32 = ${GPU_VISIBILITY_DEBUG_STATUS.MeshletOutOfRange}u;
const EENGINE_VIS_DEBUG_TRIANGLE_OOB: u32 = ${GPU_VISIBILITY_DEBUG_STATUS.TriangleOutOfRange}u;
const EENGINE_VIS_DEBUG_INSTANCE_OOB: u32 = ${GPU_VISIBILITY_DEBUG_STATUS.InstanceOutOfRange}u;
const EENGINE_VIS_DEBUG_GEOMETRY_OOB: u32 = ${GPU_VISIBILITY_DEBUG_STATUS.GeometryOutOfRange}u;
const EENGINE_VIS_DEBUG_MATERIAL_OOB: u32 = ${GPU_VISIBILITY_DEBUG_STATUS.MaterialOutOfRange}u;
const EENGINE_VIS_DEBUG_MATERIAL_INVALID: u32 = ${GPU_VISIBILITY_DEBUG_STATUS.MaterialRecordInvalid}u;
const EENGINE_VIS_DEBUG_INACTIVE_INSTANCE: u32 = ${GPU_VISIBILITY_DEBUG_STATUS.InactiveInstance}u;
const EENGINE_VIS_DEBUG_IDENTITY_MISMATCH: u32 = ${GPU_VISIBILITY_DEBUG_STATUS.IdentityMismatch}u;
const EENGINE_VIS_DEBUG_BLEND_MATERIAL: u32 = ${GPU_VISIBILITY_DEBUG_STATUS.BlendMaterial}u;
`;

export interface GpuVisibilityDebugInstanceRecord {
  readonly geometryRecordIndex: number;
  readonly materialHandle: number;
  readonly flags: number;
  readonly debugId: number;
}

export interface GpuVisibilityDebugResolveTables {
  readonly descriptors: readonly Readonly<{
    triangleCount: number;
    cluster: number;
    geometry: number;
    generation: number;
  }>[];
  readonly visibilityGeneration: number;
  readonly instanceGeneration: number;
  readonly instances: readonly GpuVisibilityDebugInstanceRecord[];
  readonly geometryRecordCount: number;
  readonly materials: readonly Pick<GpuMaterialVisibilityPackedSource, "alphaMode" | "flags">[];
}
export type GpuVisibilityDebugResolveResult = Readonly<{
  kind: "empty" | "invalid" | "valid";
  status: GpuVisibilityDebugStatus;
  reason: string;
  descriptorSlot?: number;
  meshletRecordIndex?: number;
  localTriangle?: number;
  instanceRecordIndex?: number;
  instanceDebugId?: number;
  geometryRecordIndex?: number;
  materialHandle?: number;
  alphaMode?: number;
  materialFlags?: number;
}>;

/** CPU oracle for the final resident identity, independent of packet order. */
export function resolveVisibilityDebugReference(
  key: VisibilityKey,
  tables: GpuVisibilityDebugResolveTables
): GpuVisibilityDebugResolveResult {
  const decoded = decodeVisibilityKey(key);
  if (decoded.kind === "empty")
    return Object.freeze({ kind: "empty", status: GPU_VISIBILITY_DEBUG_STATUS.Empty, reason: "empty" });
  const fields: Partial<GpuVisibilityDebugResolveResult> = {};
  const failure = (status: GpuVisibilityDebugStatus, reason: string): GpuVisibilityDebugResolveResult =>
    Object.freeze({ ...fields, kind: "invalid", status, reason });
  if (decoded.kind === "invalid") return failure(GPU_VISIBILITY_DEBUG_STATUS.InvalidKey, "reserved-key");
  if (!tables.visibilityGeneration || tables.visibilityGeneration !== tables.instanceGeneration) {
    return failure(GPU_VISIBILITY_DEBUG_STATUS.InvalidKey, "frozen-context-mismatch");
  }
  Object.assign(fields, {
    descriptorSlot: decoded.descriptorSlot,
    instanceRecordIndex: decoded.instanceSlot,
    localTriangle: decoded.localPrimitive
  });
  const cluster = tables.descriptors[decoded.descriptorSlot];
  if (!cluster || !cluster.generation)
    return failure(GPU_VISIBILITY_DEBUG_STATUS.MeshletOutOfRange, "descriptor-out-of-range");
  if (decoded.localPrimitive >= cluster.triangleCount)
    return failure(GPU_VISIBILITY_DEBUG_STATUS.TriangleOutOfRange, "triangle-out-of-range");
  const instance = tables.instances[decoded.instanceSlot];
  if (!instance) return failure(GPU_VISIBILITY_DEBUG_STATUS.InstanceOutOfRange, "instance-out-of-range");
  Object.assign(fields, {
    meshletRecordIndex: cluster.cluster,
    instanceDebugId: instance.debugId,
    geometryRecordIndex: instance.geometryRecordIndex,
    materialHandle: instance.materialHandle
  });
  if (
    (instance.flags & (GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.GeometryPending)) !==
    GPU_INSTANCE_FLAGS.Active
  ) {
    return failure(GPU_VISIBILITY_DEBUG_STATUS.InactiveInstance, "inactive-instance");
  }
  if (instance.geometryRecordIndex >= tables.geometryRecordCount)
    return failure(GPU_VISIBILITY_DEBUG_STATUS.GeometryOutOfRange, "geometry-out-of-range");
  if (instance.geometryRecordIndex !== cluster.geometry)
    return failure(GPU_VISIBILITY_DEBUG_STATUS.IdentityMismatch, "descriptor-instance-mismatch");
  const material = tables.materials[instance.materialHandle];
  if (!material) return failure(GPU_VISIBILITY_DEBUG_STATUS.MaterialOutOfRange, "material-out-of-range");
  if ((material.flags & GPU_MATERIAL_VISIBILITY_FLAGS.Valid) === 0)
    return failure(GPU_VISIBILITY_DEBUG_STATUS.MaterialRecordInvalid, "material-record-invalid");
  if (material.alphaMode === GPU_MATERIAL_VISIBILITY_ALPHA_MODE.Blend)
    return failure(GPU_VISIBILITY_DEBUG_STATUS.BlendMaterial, "blend-in-opaque-visibility");
  return Object.freeze({
    ...fields,
    kind: "valid",
    status: GPU_VISIBILITY_DEBUG_STATUS.Valid,
    reason: "valid",
    alphaMode: material.alphaMode,
    materialFlags: material.flags
  });
}
