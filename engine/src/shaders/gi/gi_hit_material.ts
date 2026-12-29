import { RAY_MATERIAL_INPUT } from "../native/native_ray_material_context.js";
import type { NativeMaterialProgram } from "../native/native_material.js";
import { AUTHORED_HEIGHT_BUMP_WGSL } from "../authored_height_bump.js";
import { giProgramNeedsSourceHeight } from "./gi_source_height_context.js";
import { nativeCoverageEvaluationWgsl } from "../native/native_coverage.js";
import { VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL } from "../virtual_texture.js";

export const GI_HIT_INPUTS = [
  "uv0", "uv1", "vertexColor", "_eeSourceObjectPosition",
  RAY_MATERIAL_INPUT.outgoing, RAY_MATERIAL_INPUT.geometricNormal, RAY_MATERIAL_INPUT.front, RAY_MATERIAL_INPUT.primary,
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

// Intrinsic actual triangle tangent Jacobian, not a displaced UV sample.
fn gi_hit_point_jacobian(edge0:vec3f,edge1:vec3f)->GiHitFootprint{
 var bad:GiHitFootprint;
 let area=cross(edge0,edge1);let a2=dot(area,area);
 if !(a2>1.0e-20&&a2<1.0e20){return bad;}
 let n=area*inverseSqrt(a2);
 let t=normalize(select(edge1,edge0,dot(edge0,edge0)>=dot(edge1,edge1)));
 let b=cross(n,t);
 let g0=cross(edge1,area)/a2;let g1=cross(area,edge0)/a2;
 let jac=vec4f(dot(g0,t),dot(g1,t),dot(g0,b),dot(g1,b));
 if !all(abs(jac)<=vec4f(1.0e20)){return bad;}
 return GiHitFootprint(true,jac);
}
`;

export function giHitMaterialWgsl(program: NativeMaterialProgram, coverage: boolean): string {
  const count = Math.max(1, program.inputCount);
  const height = !coverage && giProgramNeedsSourceHeight(program);
  const normal=(lobe:string)=>program.outputs["_eeClosure"+lobe+"Height"]===undefined ? "baseNormal" :
    `ee_authored_height_normal(baseNormal, context.attributes.geometric.xyz, context.attributes.normal.xyz, ${vector("_eeClosure"+lobe+"Height","vec3f(0.0)")},
      ${scalar("_eeClosure"+lobe+"Strength","0.0")}, ${scalar("_eeClosure"+lobe+"Distance","0.0")}${program.outputs._eeClosureObjectDisplacement!==undefined?" * context.attributes.geometric.w, 0.1":", 1.0"})`;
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
${height ? AUTHORED_HEIGHT_BUMP_WGSL : ""}
${coverage ? nativeCoverageEvaluationWgsl(program) : ""}
// The same actual Native evaluation also serves physical source cards.
var<private> gi_card_native0:vec4f;
var<private> gi_card_native1:vec4f;
var<private> gi_card_native2:vec4f;
var<private> gi_card_native3:vec4f;
struct GiHitMaterial {
  diffuse: vec3f,
  emission: vec3f,
  tangentNormal: vec3f,
  packedSpec: f32,
  packedCoat: f32,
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
fn gi_hit_material(base: u32, inputs: NativeMaterialInputs${height ? ", baseNormal:vec3f, context:GiSceneHit" : ""}) -> GiHitMaterial {
  let values = native_material_evaluate(base, inputs);
  ${program.terminalAuthoredSky && program.outputs.emissive !== undefined ? `
  // Bit31 identifies terminal authored Le. Bit30 makes this a finite normal
  // f32 bit pattern (-2), not a negative-zero marker subject to canonicalization.
  return GiHitMaterial(vec3f(0.0),max(${vector("emissive","vec3f(0.0)")},vec3f(0.0)),vec3f(0.0,0.0,1.0),0.0,bitcast<f32>(0xc0000000u));
  ` : program.outputs._eeClosureDistribution !== undefined ? `
  let independentDiffuse = ${vector("_eeClosureDiffuse","vec3f(0.0)")};
  let independentGlossy = ${vector("_eeClosureGlossy","vec3f(0.0)")};
  let independentRoughness = ${scalar("_eeClosureRoughness","0.0")};
  let independentKind = u32(${scalar("_eeClosureDistribution","0.0")});
  let specWord = pack4x8unorm(vec4f(sqrt(max(independentGlossy,vec3f(0.0))),sqrt(max(independentRoughness,0.0))));
  // Independent source closure has zero emission. Qualified height profile
  // reuses those channels for the uncorrected glossy world normal (bit27).
  // The directional consumer applies actual geometric/outgoing correction.
  // True source Lambert qualification needs authored unquantized zero
  // glossy coefficient; ordinary StandardMaterial has F90 even at F0=0.
  let sourceLambert = ${height ? "false" : "all(independentGlossy==vec3f(0.0))"};
  let sourceWord = (independentKind | ${height ? "8u" : "0u"} | select(0u,16u,sourceLambert)) << 24u;
  ${height ? `return GiHitMaterial(independentDiffuse, ${normal("Glossy")}, ${normal("Diffuse")}, bitcast<f32>(specWord), bitcast<f32>(sourceWord));` :
  `return GiHitMaterial(independentDiffuse, vec3f(0.0), vec3f(0.0,0.0,1.0), bitcast<f32>(specWord), bitcast<f32>(sourceWord));`}
  ` : `

  let color = max(${vector("baseColor", "vec3f(1.0)")}, vec3f(0.0));
  let metallic = clamp(${scalar("metallic", "0.0")}, 0.0, 1.0);
  let rawRoughness = clamp(${scalar("roughness", "0.88")}, 0.002, 1.0);
  let ior = max(${scalar("ior", "1.5")}, 1.0);
  let specWeight = clamp(${scalar("specularWeight", "1.0")}, 0.0, 1.0);
  let specColor = max(${vector("specularColor", "vec3f(1.0)")}, vec3f(0.0));
  let coat = clamp(${scalar("coatWeight", "0.0")}, 0.0, 1.0);
  let coatR = clamp(${scalar("coatRoughness", "0.08")}, 0.002, 1.0);
  let coatIor = clamp(${scalar("coatIor", "1.5")}, 1.0, 2.5);
  let coatDark = clamp(${scalar("coatDarkening", "0.0")}, 0.0, 1.0);
  let coatTint = clamp(${vector("coatTint", "vec3f(1.0)")}, vec3f(0.0), vec3f(1.0));
  // OpenPBR 1.1 / Cycles Principled v2 dual-interface unification with primary NativeSurface:
  // 1) Preserve base dielectric IOR under clearcoat (glTF KHR_materials_clearcoat & Cycles Principled v2 closure.h:364).
  // 2) Coat-induced base roughness broadening r_b' = (r_b^4 + 2 * coat * r_c^4)^(1/4).
  // 3) Clearcoat TIR diffuse darkening Delta(rho_d, K0(coatIor)) * coatTint transmission.
  let f0Diel = (ior - 1.0) / (ior + 1.0);
  // M1 glTF KHR_materials_specular / OpenPBR 1.1: specular weight & color modulate dielectric F0 only (never metallic conductors).
  let dielectricF0 = min(vec3f(f0Diel * f0Diel) * specColor, vec3f(1.0)) * specWeight;
  let f0Base = clamp(
    mix(dielectricF0, min(color, vec3f(1.0)), metallic),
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
  // Floorless sqrt encoding matching deferred RT1 codec: preserves un-smeared OpenPBR base lobe (f0Base, r_b')
  // and packs independent clearcoat (coatFactor, sqrt(coatRoughness), normalized coatIor) into emission.w (0 B extra VRAM).
  let fractionalF90=mix(specWeight,1.0,metallic);
  let disabledBase=specWeight==0.0&&metallic==0.0&&clamp(${scalar("thinFilmWeight","0.0")},0.0,1.0)==0.0;
  let eon=clamp(${scalar("diffuseRoughness","0.0")},0.0,1.0);
  let ao=clamp(${scalar("occlusion","1.0")},0.0,1.0);
  let eonPayload=coat==0.0&&eon>0.0;
  let ts=${vector("normalTS","vec3f(0.0,0.0,1.0)")};
  let validTS=${scalar("normalTSValidity","1.0")}>0.5;
  let rawLen=clamp(length(ts),0.1,1.0);
  let variance=min(.18,select(0.0,.25*max(0.0,(1.0-rawLen)/rawLen-.001),validTS));
  let eonRoughness=clamp(sqrt(sqrt(rb2*rb2+variance)),.002,1.0);
  let specWord = pack4x8unorm(vec4f(sqrt(f0Base), select(max(1.0/255.0,sqrt(select(roughness,eonRoughness,eonPayload))),0.0,disabledBase&&coat==0.0)));
  let coatWord = select(
    0u,
    pack4x8unorm(vec4f(coat, sqrt(coatR), clamp((coatIor - 1.0) * (1.0 / 1.5), 0.0, 1.0), 0.0)),
    coat > 0.0
  ) | select(0u,0x40000000u,fractionalF90>0.0&&fractionalF90<1.0) | select(0u,0x20000000u,disabledBase&&coat==0.0) | select(0u,0x10000000u,disabledBase&&coat==0.0&&clamp(${scalar("diffuseRoughness","0.0")},0.0,1.0)==0.0);
  // Private existing 48B Native birth value: coat-free EON uses two actual
  // spare coat bytes (same quantization as the raster EON/AO product).
  let eonBytes=pack4x8unorm(vec4f(0,eon,ao,0));
  let sourceCoatWord=coatWord|select(0u,0x04000000u|eonBytes,eonPayload);
  let baseDiff = color * (1.0 - metallic);
  let coatEAvg = (coatIor - 1.0) / (4.08567 + 1.00071 * coatIor);
  let k0 = clamp(1.0 - (1.0 - coatEAvg) / (coatIor * coatIor), 0.0, 0.99);
  let coatEff = clamp(coat * coatDark, 0.0, 1.0);
  let tirRatio = select(
    vec3f(1.0),
    mix(vec3f(1.0), vec3f(1.0 - k0) / max(vec3f(1.0) - min(color, vec3f(1.0)) * k0, vec3f(1.0e-4)), coatEff),
    coatEff > 0.0
  );
  let coatTrans = select(vec3f(1.0), mix(vec3f(1.0), coatTint, coat), coat > 0.0);
  let emission = max(${vector("emissive", "vec3f(0.0)")}, vec3f(0.0));
  let normal = select(vec3f(0.0, 0.0, 1.0), ${vector("normalTS", "vec3f(0.0, 0.0, 1.0)")},
    ${scalar("normalTSValidity", "1.0")} > 0.5);
  // Physical base closure before legacy packing, with the same filtered
  // normal variance and actual F90 as the Native exact ray owner.
  let cardRoughInput=clamp(${scalar("roughness","1.0")},.002,1.0);
  let cardA=cardRoughInput*cardRoughInput;
  let cardRough=clamp(sqrt(sqrt(cardA*cardA+variance)),.002,1.0);
  let cardF0=mix(dielectricF0,min(color,vec3f(1.0)),metallic);
  let cardSupported=coat==0.0&&clamp(${scalar("anisotropyStrength","0.0")},0.0,1.0)==0.0&&
     clamp(${scalar("thinFilmWeight","0.0")},0.0,1.0)==0.0&&clamp(${scalar("fuzzWeight","0.0")},0.0,1.0)==0.0&&
     clamp(${scalar("translucencyWeight","0.0")},0.0,1.0)==0.0&&clamp(${scalar("transmission","0.0")},0.0,1.0)==0.0&&
     all(clamp(${vector("f82Tint","vec3f(1.0)")},vec3f(0),vec3f(1))==vec3f(1))&&all(emission==vec3f(0))&&
     all(baseDiff>=vec3f(0))&&all(baseDiff<=vec3f(3.402823466e38))&&all(cardF0>=vec3f(0))&&all(cardF0<=vec3f(1))&&
     ((all(cardF0==vec3f(0))&&fractionalF90==0.0)||cardRough*cardRough>=.25);
  if cardSupported{
    gi_card_native0=vec4f(baseDiff,eon);gi_card_native1=vec4f(cardF0,fractionalF90);gi_card_native2=vec4f(normal,cardRough);
    // No source-point substitution for a varying graph or tangent normal.
    let constantMaterial=${!height&&!program.virtualTextures&&!program.instanceInputs&&program.textureQueries.every(n=>n===0)&&program.productQueries.every(n=>n===0)&&program.inputs.every(i=>i.domain==="dynamic")?"true":"false"}&&all(normal==vec3f(0,0,1));
    gi_card_native3=vec4f(ao,0.0,f32(constantMaterial),1.0);
  }
  return GiHitMaterial(baseDiff * tirRatio * coatTrans, emission, normal, bitcast<f32>(specWord), bitcast<f32>(sourceCoatWord));
  `}
}`}
`;
}
