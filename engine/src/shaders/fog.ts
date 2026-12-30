/**
 * W2 Unified Three-Segment Fog shader barrel.
 * Replaces legacy flat-buffer `fog_words` / `fog_header()` with:
 * - `FOG_TYPES_AND_SAMPLING_WGSL` (HG-Draine phase + dual-layer analytic height fog + Froxel sampling)
 * - `FOG_LOCAL_VOLUME_WGSL` (local participating media volumes + 3D noise + analytical density query)
 */

export {
  FOG_ANALYTIC_HOISTED_WGSL,
  FOG_CORE_TYPES_WGSL,
  FOG_FLAG_CLOUDS_BSM,
  FOG_FLAG_ENABLED,
  FOG_FLAG_FROXEL_ENABLED,
  FOG_FLAG_HISTORY_VALID,
  FOG_FLAG_LOCAL_LIGHTING,
  FOG_FLAG_SHADOWS,
  FOG_FLAG_SOLAR_LIGHTING,
  FOG_FLAG_SPATIAL_FILTER,
  FOG_TYPES_AND_SAMPLING_WGSL,
  FOG_RGB_CAMERA_WGSL,
  FOG_UNIFORM_BYTES,
  HG_DRAINE_PHASE_WGSL,
} from "./atmosphere/height_fog.js";

export {
  FOG_LOCAL_VOLUME_BYTES,
  FOG_LOCAL_VOLUME_WGSL,
  VOLUMETRIC_FOG_INTEGRATE_WGSL,
  volumetricFogInjectScatterWgsl,
  volumetricFogIntegrateWgsl,
} from "./atmosphere/volumetric_fog.js";

import { FOG_CORE_TYPES_WGSL } from "./atmosphere/height_fog.js";
import { FOG_LOCAL_VOLUME_WGSL } from "./atmosphere/volumetric_fog.js";

/** Lightweight read-only media density query WGSL for VSM receiver demand & LocalLight occupancy. */
export const FOG_MEDIA_OCCUPANCY_WGSL = /* wgsl */ `
${FOG_CORE_TYPES_WGSL}
${FOG_LOCAL_VOLUME_WGSL}
@group(0) @binding(34) var<uniform> fog_params: FogParameters;
@group(0) @binding(35) var<storage, read> fog_volumes: array<FogLocalVolume>;
`;
