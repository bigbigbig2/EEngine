import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../native/native_environment_sample.js";
import { atmosphereRuntimeWgsl } from "../atmosphere/runtime.js";

/** Environment group of the B1 World field passes (GiWorldField binds group 2). */
export const GI_WORLD_ENVIRONMENT_BINDINGS = Object.freeze({
  group: 2,
  environment: 2,
  atmosphere: 3,
  transmittance: 4,
  scattering: 5,
  higherOrder: 6,
  atmosphereSampler: 7
});

const B = GI_WORLD_ENVIRONMENT_BINDINGS;

/** Environment radiance for World field rays that Miss (leave the leased scene): the
 * physical sky through the shared atmosphere LUTs, or the raw octahedral map. */
export function giWorldEnvironmentWgsl(physical: boolean): string {
  const atmosphereBindings = physical
    ? /* wgsl */ `
@group(${B.group}) @binding(${B.atmosphere})
var<uniform> atmosphere: PhysicalEnvironmentParameters;

@group(${B.group}) @binding(${B.transmittance})
var transmittance: texture_2d<f32>;

@group(${B.group}) @binding(${B.scattering})
var scattering: texture_3d<f32>;

@group(${B.group}) @binding(${B.higherOrder})
var higher_order: texture_3d<f32>;

@group(${B.group}) @binding(${B.atmosphereSampler})
var atmosphere_sampler: sampler;
`
    : "";
  const environment = physical
    ? /* wgsl */ `
  let planet = atmosphere_world_to_planet(position, atmosphere.world_to_unit);
  let value = atmosphere_sky(planet, direction, normalize(atmosphere.sun_direction_world),
    transmittance, scattering, higher_order, atmosphere_sampler) * atmosphere.sky_luminance_scale;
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
