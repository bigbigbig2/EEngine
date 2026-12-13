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
  let rawRoughness = clamp(${scalar("roughness", "0.88")}, 0.002, 1.0);
  let ior = max(${scalar("ior", "1.5")}, 1.0);
  let specWeight = clamp(${scalar("specularWeight", "1.0")}, 0.0, 1.0);
  let specColor = max(${vector("specularColor", "vec3f(1.0)")}, vec3f(0.0));
  let coat = clamp(${scalar("coatWeight", "0.0")}, 0.0, 1.0);
  let coatR = clamp(${scalar("coatRoughness", "0.08")}, 0.002, 1.0);
  // OpenPBR / Cycles Principled v2 dual-interface unification with primary NativeSurface:
  // 1) Relative base dielectric IOR eta_s = mix(ior, ior / 1.5, coat) (eliminates +96% double Fresnel).
  // 2) Coat-induced base roughness broadening r_b' = (r_b^4 + 2 * coat * r_c^4)^(1/4).
  // 3) Clearcoat TIR diffuse darkening Delta(rho_d, K0 = 0.59635), exact 1.0 at rho_d = 1 (White Furnace).
  let etaS = mix(ior, ior * (1.0 / 1.5), coat);
  let f0Diel = (etaS - 1.0) / (etaS + 1.0);
  let f0Base = clamp(
    mix(vec3f(f0Diel * f0Diel), min(color, vec3f(1.0)), metallic) * specWeight * specColor,
    vec3f(0.0),
    vec3f(1.0)
  );
  let rb2 = rawRoughness * rawRoughness;
  let rc2 = coatR * coatR;
  let roughness = select(
    rawRoughness,
    clamp(sqrt(sqrt(rb2 * rb2 + 2.0 * coat * rc2 * rc2)), 0.002, 1.0),
    coat > 0.0
  );
  let f0Coat = 0.04 * coat;
  let f0Eff = clamp(f0Base * (1.0 - f0Coat) + vec3f(f0Coat), vec3f(0.0), vec3f(1.0));
  let basePeak = max(f0Base.r, max(f0Base.g, f0Base.b)) * (1.0 - f0Coat);
  let coatSpecShare = select(0.0, clamp(f0Coat / max(f0Coat + basePeak, 1.0e-4), 0.0, 1.0), coat > 0.0);
  let rEff = clamp(mix(roughness, coatR, coatSpecShare), 0.002, 1.0);
  // Floorless sqrt encoding matching deferred RT1 codec (unlocks F0 < 0.04 e.g. water 0.0204 & roughness 0.002).
  let specWord = pack4x8unorm(vec4f(sqrt(f0Eff), sqrt(rEff)));
  let baseDiff = color * (1.0 - metallic);
  let k0 = 0.59635;
  let tirRatio = select(
    vec3f(1.0),
    mix(vec3f(1.0), vec3f(1.0 - k0) / max(vec3f(1.0) - min(baseDiff, vec3f(1.0)) * k0, vec3f(1.0e-4)), coat),
    coat > 0.0
  );
  let emission = max(${vector("emissive", "vec3f(0.0)")}, vec3f(0.0));
  let normal = select(vec3f(0.0, 0.0, 1.0), ${vector("normalTS", "vec3f(0.0, 0.0, 1.0)")},
    ${scalar("normalTSValidity", "1.0")} > 0.5);
  return GiHitMaterial(baseDiff * tirRatio, emission, normal, bitcast<f32>(specWord));
}`}
`;
}
