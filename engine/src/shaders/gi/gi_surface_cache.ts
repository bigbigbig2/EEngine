/**
 * Minimal SHaRC ABI numeric constants retained temporarily for VolumetricFog,
 * HybridReflections, and SolidGlassRefraction until Cutover 3 migrates them
 * directly onto `WorldRadianceField` and deletes this file completely.
 */
export const GI_SURFACE_CACHE_CAPACITY_LOG2 = 18;
export const GI_SURFACE_CACHE_CAPACITY = 1 << GI_SURFACE_CACHE_CAPACITY_LOG2;
export const GI_SURFACE_CACHE_S0 = 0.125;
export const GI_SURFACE_CACHE_D0 = 8.0;
export const GI_SURFACE_CACHE_STATE = Object.freeze({ new: 0, pending: 1, ready: 2, void: 3 });
export const GI_SURFACE_CACHE_KEY_EMPTY = 0;
export const GI_SURFACE_CACHE_GEOMETRY_WORDS = 4;
export const GI_SURFACE_CACHE_IDENTITY_WORDS = 4;
export const GI_SURFACE_CACHE_MATERIAL_WORDS = 3;
export const GI_SURFACE_CACHE_INDIRECT_WORDS = 4;
export const GI_SURFACE_CACHE_LOCAL_WORDS = 2;
