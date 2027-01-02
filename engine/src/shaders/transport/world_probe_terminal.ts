/**
 * Secondary optical endpoint indirect termination.
 * Evaluates strictly non-negative diffuse and glossy indirect radiance from
 * the persistent World Radiance Cache (`worldProbeSampleIrradiance` and
 * `worldProbeSampleRadiance`) at mirror and glass continuation endpoints.
 * Replaces the legacy 479 KB IncidentHemisphereTransfer LUT and signed L2 SH.
 */
import {
  AUTHORED_INDEPENDENT_CLOSURE_WGSL,
  LIGHTING_BRDF_TYPES_WGSL,
  LIGHTING_GGX_WGSL,
  LIGHTING_PROJECTED_BRDF_WGSL,
  OPENPBR_CLOSURE_MATH_WGSL
} from "../lighting_brdf.js";
import { INCIDENT_SOURCE_MATERIAL_WGSL } from "./incident_source_math.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../gi/gi_secondary_material.js";
import { GI_SECONDARY_EXTENDED_BRDF_WGSL } from "../gi/gi_secondary_extended.js";
import { GI_DIELECTRIC_TRANSPORT_WGSL } from "../gi/gi_dielectric_transport.js";
import { ENVIRONMENT_BRDF_WGSL } from "../native/native_environment_brdf.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "../ambient_occlusion_composition.js";
import { SPECULAR_AMBIENT_OCCLUSION_WGSL } from "../specular_ambient_occlusion.js";
import { worldProbeFieldBindingsWgsl } from "./world_probe_field.js";

export function worldProbeTerminalWgsl(extended = false, dielectric = false, independent = false): string {
  if (dielectric && !extended) {
    throw new Error("Dielectric terminal needs actual Native tail");
  }
  return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${worldProbeFieldBindingsWgsl(0, 6)}
${ENVIRONMENT_BRDF_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${extended ? "" : LIGHTING_GGX_WGSL + OPENPBR_CLOSURE_MATH_WGSL + AUTHORED_INDEPENDENT_CLOSURE_WGSL}
${INCIDENT_SOURCE_MATERIAL_WGSL}
${NATIVE_DIFFUSE_AO_WGSL}
${SPECULAR_AMBIENT_OCCLUSION_WGSL}
const PI: f32 = 3.14159265358979323846;
const RECIPROCAL_PI: f32 = 0.31830988618379067154;
const EPSILON: f32 = 1e-6;
fn saturate(x: f32) -> f32 {
  return clamp(x, 0.0, 1.0);
}
${extended ? LIGHTING_PROJECTED_BRDF_WGSL + GI_SECONDARY_EXTENDED_BRDF_WGSL : ""}
${dielectric ? GI_DIELECTRIC_TRANSPORT_WGSL : ""}

@group(0) @binding(0) var<uniform> p: vec4u; // x=epoch, y=span, z=opticalTerminalMode, w=reserved
@group(0) @binding(1) var<storage, read> rays: array<GiSceneRay>;
@group(0) @binding(2) var<storage, read> hits: array<GiSceneHit>;
@group(0) @binding(3) var<storage, read> materials: array<GiSecondaryMaterial>;
@group(0) @binding(5) var<storage, read_write> li: array<vec4f>;
@group(0) @binding(9) var dfg: texture_2d<f32>;
@group(0) @binding(10) var dfgSampler: sampler;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= p.y) {
    return;
  }
  let h = hits[i];
  let r = rays[i];
  let m = materials[i];
  if (h.identity.x != 1u || (li[i].w != 1.0 && li[i].w != 2.0) || m.energy.w == 0.0) {
    return;
  }
  if (m.energy.w == 2.0) {
    return;
  }
  if (m.energy.w != 1.0) {
    li[i].w = 2.0;
    return;
  }
  let kind = bitcast<u32>(m.glossy.w);
  let d = r.directionFar.xyz;
  let wo = -d;
  let point = r.originNear.xyz + d * h.surface.x;
  let ng = select(-h.attributes.geometric.xyz, h.attributes.geometric.xyz, dot(h.attributes.geometric.xyz, -d) > 0.0);
  let n = m.normal.xyz;
  let nv = max(dot(n, wo), 0.0);
  let rough = clamp(m.normal.w, 0.02, 1.0);

  let frontIrr = worldProbeSampleIrradiance(point, n);
  if (kind == 6u) {
    ${dielectric ? `
    if (p.y + i < arrayLength(&materials)) {
      let tail = materials[p.y + i];
      if (tail.normal.z == 1.0 && tail.normal.y == 0.0 && tail.specular.w >= 1.0) {
        let diffuseOnly = p.z != 0u;
        var indirect = vec3f(0.0);
        if (frontIrr.w > 0.0) {
          let g = SurfaceGeometry(n, ng, point, wo);
          let coatAtten = 1.0 - dielectric_coat_weight_geom(tail, g);
          indirect = frontIrr.rgb * m.diffuse.xyz * RECIPROCAL_PI * coatAtten;
        }
        let value = li[i].rgb + max(indirect, vec3f(0.0));
        if (transport_finite_vec3(value)) {
          li[i] = vec4f(value, select(2.0, 3.0, diffuseOnly));
        }
      }
    }
    ` : ""}
    return;
  }

  if (frontIrr.w <= 0.0) {
    li[i].w = 2.0;
    return;
  }

  let rawRefl = reflect(-wo, select(n, m.glossy.xyz, ${independent ? "kind == 1u || kind == 2u" : "false"}));
  let reflDir = normalize(mix(rawRefl, n, rough * rough * 0.45));
  let reflSample = worldProbeSampleRadiance(point, ng, reflDir);
  let glossyRad = mix(
    select(frontIrr.rgb * RECIPROCAL_PI, reflSample.rgb, reflSample.w > 0.0),
    frontIrr.rgb * RECIPROCAL_PI,
    smoothstep(0.15, 0.85, rough * rough)
  );

  let dfgSample = sample_environment_dfg(dfg, dfgSampler, nv, rough);
  let specWeight = select(
    vec3f(0.0),
    environment_dfg_multi_scatter_f90(dfgSample, m.specular.xyz, m.specular.w),
    m.specular.w > 0.0
  );
  let diffEnergy = select(environment_ibl_diffuse_energy(specWeight), vec3f(1.0), kind == 1u || kind == 2u);
  let diff = frontIrr.rgb * m.diffuse.xyz * RECIPROCAL_PI *
    environment_eon_diffuse_ratio(m.diffuse.xyz, nv, m.diffuse.w) *
    diffEnergy *
    native_diffuse_multi_bounce(m.emission.w, m.diffuse.xyz);
  let glossy = glossyRad * specWeight * eengine_specular_ao_lagarde(nv, m.emission.w, rough);
  let result = li[i].rgb + max(diff, vec3f(0.0)) + max(glossy, vec3f(0.0));
  if (transport_finite_vec3(result)) {
    li[i] = vec4f(result, select(2.0, 1.0, li[i].w == 1.0 && frontIrr.w >= 0.99));
  }
}
`;
}
