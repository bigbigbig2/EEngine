import {
  DIRECTIONAL_LIGHT_DESCRIPTOR,
  LIGHT_DATABASE_READ_CHUNK,
  LIGHT_FLAG_CASTS_SHADOW,
  POINT_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR
} from "../../gpu/LightDatabase.js";
import { LOCAL_LIGHT_TYPES_WGSL } from "../../gpu/GpuLocalLightWorkAbi.js";
import { LIGHTING_BRDF_MATH_WGSL, LIGHTING_BRDF_TYPES_WGSL } from "../lighting_brdf.js";
import { VSM_LOCAL_SAMPLING_WGSL } from "../vsm/vsm_local_sampling.js";

/** New local-light consumer. Reads only finalized products; never owns work generation. */
export function nativeLocalLighting(
  finalPixel = false,
  localShadows = false,
  localContactShadows = false
): { declarations: string; source: string } {
  const lookupDeclaration = finalPixel
    ? ""
    : "@group(1) @binding(2) var<storage, read> local_lookup: array<LocalLightLookup>;";
  const lookup = finalPixel
    ? "final_pixel_receiver_lookup(local_light_cluster(vec2u(pixel), view_depth, local_parameters))"
    : "local_lookup[local_light_cluster(vec2u(pixel), view_depth, local_parameters)]";
  const localShadowHelpers = finalPixel && localShadows ? VSM_LOCAL_SAMPLING_WGSL : "";
  const localShadowEval =
    finalPixel && localShadows
      ? `if (shadow > 0.0 && (light_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && lighting_ranges.local_shadow_meta.w > 0u) {
      shadow = min(shadow, vsm_sample_local_shadow(light_shadow_id, light_pos, geometry.position, geometry.geometric_normal, pixel));
    }`
      : "";
  const localContactEval =
    finalPixel && localContactShadows
      ? `if (shadow > 0.0) {
      let cs_channel = select(
        select(
          select(
            select(-1, 3, tuple == lighting_ranges.local_contact_tuples.w),
            2,
            tuple == lighting_ranges.local_contact_tuples.z
          ),
          1,
          tuple == lighting_ranges.local_contact_tuples.y
        ),
        0,
        tuple == lighting_ranges.local_contact_tuples.x
      );
      if (cs_channel >= 0 && cs_channel < i32(textureNumLayers(local_contact_shadow_mask))) {
        let cs_dims = vec2i(textureDimensions(local_contact_shadow_mask));
        let cs_coord = clamp(vec2i(pixel) >> vec2u(1u), vec2i(0), cs_dims - vec2i(1));
        shadow = min(shadow, textureLoad(local_contact_shadow_mask, cs_coord, cs_channel, 0).r);
      }
    }`
      : "";
  return {
    declarations: /* wgsl */ `
${LOCAL_LIGHT_TYPES_WGSL}
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
${lookupDeclaration}
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
`,
    source: /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}

${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${localShadowHelpers}
fn native_local_accumulate(tuple: u32, geometry: SurfaceGeometry, material: StandardMaterial, occlusion: NativeSurfaceOcclusion, pixel: vec2f, reflected: ptr<function, ReflectedLight>) {
  let slot = tuple & 0xffffffu;
  var incident: GpuPrimitiveTypeTable;
  var light_flags = 0u;
  var light_shadow_id = 0u;
  var light_pos = vec3f(0.0);
  if tuple >> 24u == 0u {
    let source = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    light_flags = source.flags;
    light_shadow_id = source.shadow_id;
    light_pos = source.position;
    incident = get_point_light_info(source, geometry.position);
  } else {
    let source = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    light_flags = source.flags;
    light_shadow_id = source.shadow_id;
    light_pos = source.position;
    incident = get_spot_light_info(source, geometry.position);
  }
  if any(incident.color != vec3f(0.0)) {
    let can_light =
      dot(geometry.shading_normal, incident.direction) > 0.0 ||
      material.translucencyWeight > 0.0 ||
      (material.coatFactor > 0.0 && dot(material.coatNormal, incident.direction) > 0.0);
    if (!can_light) {
      return;
    }
    // Evaluate cheap 1-tap half-res contact shadow before 14-tap Local VSM PCSS:
    // min(contact, vsm) is commutative so fully contact-occluded pixels skip VSM entirely.
    var shadow = 1.0;
    ${localContactEval}
    ${localShadowEval}
    if (shadow <= 0.0) {
      return;
    }
    incident.color *= native_light_visibility(shadow, native_micro_visibility(incident.direction, occlusion));
    re_direct_physical(incident, geometry, material, reflected);
  }
}
fn shade_standard_material_direct(material: StandardMaterial, geometry: SurfaceGeometry, pixel: vec2f, view_depth: f32, occlusion: NativeSurfaceOcclusion) -> vec3f {
  var reflected: ReflectedLight;
  var directional_mask = directional_lights_iteration_mask(&node);
  while directional_mask != 0u {
    let slot = countTrailingZeros(directional_mask);
    directional_mask &= ~(1u << slot);
    let source = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    var incident = get_directional_light_info(source);
    // LightDatabase rejects authored directional shadow references before publication.
    // Directional VSM belongs exclusively to Physical Sun's mask consumer.
    incident.color *= native_light_visibility(1.0, native_micro_visibility(incident.direction, occlusion));
    re_direct_physical(incident, geometry, material, &reflected);
  }
  // Poison stale output for the HDR numeric gate; rgba16float may clamp the sentinel.
  if local_data.abi != 1u || local_data.epoch != local_parameters.context.x || local_data.frame != local_parameters.context.y || local_data.frame != shading_view.frame_index || local_parameters.grid.x != shading_view.width || local_parameters.grid.y != shading_view.height || local_data.publication != local_parameters.context.z || local_data.admitted != local_parameters.context.w || (local_data.flags & 12u) != 0u {
    return vec3f(3.402823e38);
  }
  if local_data.mode == 1u {
    for (var i = 0u; i < local_data.admitted; i++) {
      native_local_accumulate(local_data.ids[local_data.all_offset + i], geometry, material, occlusion, pixel, &reflected);
    }
  } else if local_data.mode == 2u {
    let range = ${lookup};
    for (var i = 0u; i < range.count; i++) {
      native_local_accumulate(local_data.ids[local_data.indices_offset + range.offset + i], geometry, material, occlusion, pixel, &reflected);
    }
    for (var i = 0u; i < local_data.global_count; i++) {
      native_local_accumulate(local_data.ids[local_data.global_offset + i], geometry, material, occlusion, pixel, &reflected);
    }
  }
  // Direct-only diagnostics exclude emission without subtractive cancellation.
  let emissive = select(material.emissive, vec3f(0.0), shading_view.lighting_mode == 4u);
  return reflected.diffuse + reflected.specular + emissive;
}
`,
  };
}

/** Core types/math needed by physical Sun/VSM when the scene has no local-light consumer. */
export function nativeLightingCoreWgsl(): string {
  return `const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
struct GpuPrimitiveTypeTable {
  direction: vec3f,
  color: vec3f,
  radius: f32,
  distance: f32,
}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}`;
}

export const NATIVE_LOCAL_LIGHTING = nativeLocalLighting();
