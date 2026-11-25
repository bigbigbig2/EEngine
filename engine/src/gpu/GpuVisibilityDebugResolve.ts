import { GPU_INSTANCE_FLAGS } from "./GpuInstanceAbi.js";
import {
  GPU_MATERIAL_VISIBILITY_ALPHA_MODE,
  GPU_MATERIAL_VISIBILITY_FLAGS,
  type GpuMaterialVisibilityPackedSource
} from "./GpuMaterialVisibilityAbi.js";
import { decodeVisibilityKey, type VisibilityKey } from "./GpuVisibilityKeyAbi.js";
const GPU_VISIBILITY_DEBUG_SETTINGS_U32_COUNT = 8;
export const GPU_VISIBILITY_DEBUG_SETTINGS_SIZE = GPU_VISIBILITY_DEBUG_SETTINGS_U32_COUNT * 4;

const GPU_VISIBILITY_DEBUG_STATUS = Object.freeze({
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
