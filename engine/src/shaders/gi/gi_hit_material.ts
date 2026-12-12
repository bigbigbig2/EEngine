import type { NativeMaterialProgram } from "../native/native_material.js";
import { nativeCoverageEvaluationWgsl } from "../native/native_coverage.js";
import { VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL } from "../virtual_texture.js";

export const GI_HIT_INPUTS = [
  "uv0", "uv1", "vertexColor",
] as const;

export const GI_HIT_FOOTPRINT_WGSL = /* wgsl */ `
struct GiHitFootprint {
  valid: bool,
  barycentricNeighbors: vec4f,
}

fn gi_hit_footprint(edge0: vec3f, edge1: vec3f, rayDirection: vec3f, radius: f32) -> GiHitFootprint {
  var missing: GiHitFootprint;
  let area = cross(edge0, edge1);
  let areaSquared = dot(area, area);
  if !(areaSquared > 1.0e-20 && areaSquared < 1.0e20 && radius >= 0.0 && radius < 1.0e10) {
    return missing;
  }
  let normal = area * inverseSqrt(areaSquared);
  let edgeDirection = normalize(select(edge1, edge0, dot(edge0, edge0) >= dot(edge1, edge1)));
  let stretch = radius / max(abs(dot(normal, rayDirection)), 0.125);
  let dx = edgeDirection * stretch;
  let dy = cross(normal, edgeDirection) * stretch;
  let gradient0 = cross(edge1, area) / areaSquared;
  let gradient1 = cross(area, edge0) / areaSquared;
  let footprint = vec4f(dot(gradient0, dx), dot(gradient1, dx), dot(gradient0, dy), dot(gradient1, dy));
  if !all(abs(footprint) <= vec4f(1.0e10)) {
    return missing;
  }
  return GiHitFootprint(true, clamp(footprint, vec4f(-8.0), vec4f(8.0)));
}
`;

export function giHitMaterialWgsl(program: NativeMaterialProgram, coverage: boolean): string {
  const count = Math.max(1, program.inputCount);
  const scalar = (name: string, fallback: string): string => {
    const id = program.outputs[name]?.[0];
    return id === undefined ? fallback : `values[${id}u]`;
  };
  const vector = (name: string, fallback: string): string => {
    const ids = program.outputs[name];
    return ids?.length === 3 ? `vec3f(${ids.map((id) => `values[${id}u]`).join(", ")})` : fallback;
  };
  return /* wgsl */ `
${program.virtualTextures ? VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL : ""}
${program.source}
${coverage ? nativeCoverageEvaluationWgsl(program) : ""}
struct GiHitMaterial {
  diffuse: vec3f,
  emission: vec3f,
  tangentNormal: vec3f,
  packedSpec: f32,
}

fn gi_hit_interpolate(first: array<vec4f, ${count}>, second: array<vec4f, ${count}>,
  third: array<vec4f, ${count}>, barycentrics: vec2f, neighbors: vec4f) -> NativeMaterialInputs {
  var inputs: NativeMaterialInputs;
  for (var field = 0u; field < ${count}u; field++) {
    let edge0 = second[field] - first[field];
    let edge1 = third[field] - first[field];
    let center = first[field] + edge0 * barycentrics.x + edge1 * barycentrics.y;
    inputs.center[field] = center;
    inputs.x[field] = center + edge0 * neighbors.x + edge1 * neighbors.y;
    inputs.y[field] = center + edge0 * neighbors.z + edge1 * neighbors.w;
  }
  return inputs;
}
${coverage ? /* wgsl */ `
fn gi_hit_coverage(base: u32, inputs: NativeMaterialInputs) -> u32 {
  let alpha = native_coverage_alpha(base, inputs);
  let cutoff = native_coverage_cutoff(base);
  if !(abs(alpha) <= 3.402823466e38 && cutoff >= 0.0 && cutoff <= 1.0) {
    return 2u;
  }
  return u32(clamp(alpha, 0.0, 1.0) >= cutoff);
}` : /* wgsl */ `
fn gi_hit_material(base: u32, inputs: NativeMaterialInputs) -> GiHitMaterial {
  let values = native_material_evaluate(base, inputs);
  let color = max(${vector("baseColor", "vec3f(1.0)")}, vec3f(0.0));
  let metallic = clamp(${scalar("metallic", "0.0")}, 0.0, 1.0);
  let roughness = clamp(${scalar("roughness", "0.88")}, 0.04, 1.0);
  let coat = clamp(${scalar("coatWeight", "0.0")}, 0.0, 1.0);
  let coatR = clamp(${scalar("coatRoughness", "0.08")}, 0.04, 1.0);
  let f0Base = clamp(mix(vec3f(0.04), min(color, vec3f(1.0)), metallic), vec3f(0.04), vec3f(1.0));
  let coatSpecShare = clamp(sqrt(coat) * (0.82 - 0.30 * coatR), 0.0, 0.85);
  let f0Eff = clamp(f0Base * (1.0 - 0.04 * coat) + vec3f(0.04 * coat), vec3f(0.04), vec3f(1.0));
  let rEff = clamp(mix(roughness, min(roughness, max(coatR, 0.05)), coatSpecShare), 0.04, 1.0);
  let specWord = pack4x8unorm(vec4f(f0Eff, rEff));
  let emission = max(${vector("emissive", "vec3f(0.0)")}, vec3f(0.0));
  let normal = select(vec3f(0.0, 0.0, 1.0), ${vector("normalTS", "vec3f(0.0, 0.0, 1.0)")},
    ${scalar("normalTSValidity", "1.0")} > 0.5);
  return GiHitMaterial(color * (1.0 - metallic), emission, normal, bitcast<f32>(specWord));
}`}
`;
}
