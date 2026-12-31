import { MESH_SDF_BRICK_BRIXELS_V1, MESH_SDF_BRICK_SPAN_V1 } from "../../assets/MeshSdfFormatV1.js";

/**
 * Minimal World SDF numeric constants retained temporarily for `volumetric_fog.ts`
 * and `GiLightGrid.ts` until Cutover 2/3 migrates them and deletes this file completely.
 */
export const GI_WORLD_SDF_TILE_BRIXELS = MESH_SDF_BRICK_BRIXELS_V1;
export const GI_WORLD_SDF_TILE_SPAN = MESH_SDF_BRICK_SPAN_V1;
export const GI_WORLD_SDF_COARSE_VOXEL = 0.5;
export const GI_WORLD_SDF_FAR_VOXEL = 2.0;
export const GI_WORLD_SDF_ATLAS_GRID = 32;
export const GI_WORLD_SDF_TABLE_DIM = 23;
export const GI_WORLD_SDF_TABLE_SLOTS = GI_WORLD_SDF_TABLE_DIM ** 3;
export const GI_WORLD_SDF_FAR_TABLE_DIM_XZ = 23;
export const GI_WORLD_SDF_FAR_TABLE_DIM_Y = 9;
export const GI_WORLD_SDF_FAR_TABLE_SLOTS =
  GI_WORLD_SDF_FAR_TABLE_DIM_XZ * GI_WORLD_SDF_FAR_TABLE_DIM_Y * GI_WORLD_SDF_FAR_TABLE_DIM_XZ;
export const GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS =
  GI_WORLD_SDF_TABLE_SLOTS + GI_WORLD_SDF_FAR_TABLE_SLOTS;
export const GI_WORLD_SDF_PAGE_UNKNOWN = 0xffffffff;
export const GI_WORLD_SDF_PAGE_EMPTY = 0xfffffffe;
export const GI_WORLD_SDF_PAGE_SLOT_MASK = 0x1fffffff;
export const GI_WORLD_LOCAL_THIN_AXIS_MAX_M = 0.095;
