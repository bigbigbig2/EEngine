import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../native/native_environment_sample.js";
import { atmosphereRuntimeWgsl } from "../atmosphere/runtime.js";

/** Environment group of the GI world/screen passes (binds group 2).
 * W1 Hillaire 4-LUT replaces 2x 3D textures (scattering + higherOrder) with a single 2D skyView. */
export const GI_WORLD_ENVIRONMENT_BINDINGS = Object.freeze({
  group: 2,
  environment: 2,
  atmosphere: 3,
  transmittance: 4,
  skyView: 5,
  atmosphereSampler: 7,
});

const B = GI_WORLD_ENVIRONMENT_BINDINGS;

/** Environment radiance for GI rays that Miss (leave the leased scene): the
 * physical sky through Hillaire 2D Transmittance + SkyView LUTs, or the raw octahedral map. */
export function giWorldEnvironmentWgsl(physical: boolean): string {
  const atmosphereBindings = physical
    ? /* wgsl */ `
@group(${B.group}) @binding(${B.atmosphere})
var<uniform> atmosphere: PhysicalEnvironmentParameters;

@group(${B.group}) @binding(${B.transmittance})
var transmittance: texture_2d<f32>;

@group(${B.group}) @binding(${B.skyView})
var sky_view: texture_2d<f32>;

@group(${B.group}) @binding(${B.atmosphereSampler})
var atmosphere_sampler: sampler;
`
    : "";
  const environment = physical
    ? /* wgsl */ `
  // USGRF Pillar 1: when dynamic clouds or lightning are active, environment_map holds the
  // 0-frame SkyCloudField (already scaled by sky_luminance_scale * sky_ibl_scale). On clear
  // sky without dynamic clouds/lightning, a 1x1 dummy is bound and we evaluate Hillaire LUTs.
  // Authored sky source may be a genuine 1x1 constant (including black).
  // Actual authored Sun/gas resources do not select a procedural sky.
  if (atmosphere.ground_sun_transmittance.w > 0.5 || textureDimensions(environment_map, 0).x > 1u) {
    return sample_native_environment_mip(environment_map, direction, 0u);
  }
  let planet = atmosphere_world_to_planet_radius(position, atmosphere.world_to_unit, atmosphere.bottom_radius);
  let value = atmosphere_sky_radiance_lut(
    planet,
    direction,
    atmosphere,
    transmittance,
    sky_view,
    atmosphere_sampler
  ) * atmosphere.sky_luminance_scale;
  // Surface sky-light scale, shared with the baked sky IBL so GI sky rays and the
  // IBL fallback see the same sky energy (the visible sky is unscaled).
  return value * atmosphere.sky_ibl_scale;`
    : "return sample_native_environment_mip(environment_map, direction, 0u);";
  return /* wgsl */ `
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${physical ? atmosphereRuntimeWgsl() : ""}

// Environment input
@group(${B.group}) @binding(${B.environment})
var environment_map: texture_2d<f32>;
${atmosphereBindings}

fn gi_environment(position: vec3f, direction: vec3f) -> vec3f {
  ${environment}
}
`;
}

/**
 * Single-tap hardware-bilinear folded-gutter octahedral atlas environment sampler for GI & WRF.
 * Consumes `physical.ibl.views.specular` (mip 0 = exact sky_luminance_scale * sky_ibl_scale,
 * including dynamic clouds & lightning) or `authoredIbl.views.specular` in 1 `textureSampleLevel`
 * (zero Hillaire atmosphere trig, zero 4-tap software loads, falls back cleanly on square/1x1 maps).
 */
export function giWorldEnvironmentAtlasWgsl(groupIndex: number = B.group): string {
  return /* wgsl */ `
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}

// Baked folded-gutter sky atlas (mip 0) + linear sampler
@group(${groupIndex}) @binding(${B.environment})
var environment_map: texture_2d<f32>;

@group(${groupIndex}) @binding(${B.atmosphereSampler})
var environment_sampler: sampler;

fn gi_environment(_position: vec3f, direction: vec3f) -> vec3f {
  let ext = textureDimensions(environment_map, 0);
  if (ext.x <= 1u && ext.y <= 1u) {
    return textureLoad(environment_map, vec2i(0), 0).rgb;
  }
  return sample_native_environment_atlas_mip(environment_map, environment_sampler, direction, 0u);
}
`;
}
