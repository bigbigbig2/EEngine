import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { PHYSICAL_ATMOSPHERE_UNIFORM_BYTES } from "../../render/environment/PhysicalEnvironmentState.js";
import { atmosphereRuntimeWgsl } from "../atmosphere/runtime.js";
import { cloudBindingsWgsl } from "../clouds.js";

export interface NativeSurfacePhysicalSunProvider {
  /** PhysicalEnvironmentRuntime.parameters; the shared 176-byte uniform. */
  readonly parameters: GPUBuffer;
}

export function nativeSurfacePhysicalSunLayoutEntries(): GPUBindGroupLayoutEntry[] {
  return [
    {
      binding: 12,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "uniform", minBindingSize: PHYSICAL_ATMOSPHERE_UNIFORM_BYTES },
    },
  ];
}

/** Prepare-time binding glue; the atmosphere owner retains the actual resources. */
export function nativeSurfacePhysicalSunEntries(
  provider: NativeSurfacePhysicalSunProvider,
): GPUBindGroupEntry[] {
  return [{ binding: 12, resource: { buffer: provider.parameters } }];
}

/**
 * Compose only into a lit physical-environment program, after the shared direct
 * BRDF/VSM math. Uses the existing Takram atmosphere provider unchanged: world
 * scale, altitude, finite solar disk/horizon, transmission and photometry.
 * Surface exposure/color conversion happens once after the sum of all lighting.
 * Opaque consumes the full-rate directional product. World-space consumers
 * sample the original atmosphere LUT and retain their own VSM query.
 */
export function nativeSurfacePhysicalSunWgsl(
  shadowed: boolean,
  clouds = false,
  directionalProduct = false,
  uniformTransmittance = false
): string {
  if (directionalProduct) {
    return /* wgsl */ `
${atmosphereRuntimeWgsl().split("fn atmosphere_sqrt_safe")[0]}
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
fn native_surface_product_sun(
  product: vec4f,
  geometry: SurfaceGeometry,
  material: StandardMaterial,
  occlusion: NativeSurfaceOcclusion
) -> vec3f {
  if (product.a <= 0.0 || all(product.rgb == vec3f(0.0))) { return vec3f(0.0); }
  let sun_direction = normalize(native_physical_sun.sun_direction_world);
  let response = prepare_direct_physical(sun_direction, geometry, material);
  if (!direct_physical_can_contribute(response)) { return vec3f(0.0); }
  let micro_visibility = native_micro_visibility(sun_direction, occlusion);
  var reflected: ReflectedLight;
  apply_direct_physical_visible(
    product.rgb,
    native_light_visibility(product.a, micro_visibility),
    response,
    &reflected
  );
  return reflected.diffuse + reflected.specular;
}
`;
  }
  return /* wgsl */ `
${atmosphereRuntimeWgsl()}
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
${
  uniformTransmittance
    ? ""
    : `@group(1) @binding(14) var air_transmittance: texture_2d<f32>;
@group(1) @binding(20) var air_sampler: sampler;`
}
${clouds ? cloudBindingsWgsl(1, 21, true) : ""}

fn native_surface_physical_sun(response: DirectPhysicalResponse, position: vec3f, instance_flags: u32, sun_visibility: f32) -> vec3f {
  if (!direct_physical_can_contribute(response) || !(sun_visibility>=0.0)) {
    return vec3f(0.0);
  }
  ${
    shadowed
      ? `if ((instance_flags & ${GPU_INSTANCE_FLAGS.ReceivesShadow}u) != 0u && sun_visibility == 0.0) {
    // Exact zero irradiance has zero diffuse and specular contribution. The
    // complete point-PCF already ran; no tap or geometry work is omitted.
    return vec3f(0.0);
  }`
      : ""
  }
  var incident_color = ${
    uniformTransmittance
      ? "atmosphere_sun_irradiance_uniform(position, native_physical_sun)"
      : "atmosphere_sun_irradiance(position, native_physical_sun, air_transmittance, air_sampler)"
  };
  ${clouds ? "incident_color *= cloud_solar_world(position);" : ""}
  // The caller composes receiver-qualified geometric and micro visibility.
  // Micro visibility is material-local, not conditional on ReceivesShadow/VSM.
  var reflected: ReflectedLight;
  apply_direct_physical_visible(incident_color, sun_visibility, response, &reflected);
  return reflected.diffuse + reflected.specular;
}
`;
}
