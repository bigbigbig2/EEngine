export const INCIDENT_BRDF_CONSTANTS_WGSL = /* wgsl */ `
const PI: f32 = 3.14159265358979323846;
const RECIPROCAL_PI: f32 = 0.31830988618379067154;
const EPSILON: f32 = 1e-6;
fn saturate(x: f32)->f32 {return clamp(x,0.0,1.0);}
`;

/** Shared exact authored source closure and complete-domain light selection. */
export const INCIDENT_SOURCE_CHOOSE_WGSL=/* wgsl */ `
// Unbiased discrete selection by rejection over the full 32-bit domain. A
// pathological bounded rejection failure is unresolved, never a zero sample.
fn ep_choose(count:u32, seed:u32)->u32 {
  if count==0u {return 0xffffffffu;}
  let threshold=(0u-count)%count;
  var h=seed;
  for(var j=0u;j<8u;j++){
    h=authored_light_hash(h^((j+1u)*0x9e3779b9u));
    if h>=threshold {return h%count;}
  }
  return 0xffffffffu;
}
`;
export const INCIDENT_SOURCE_MATERIAL_WGSL=/* wgsl */ `
fn ep_material(s:GiSecondaryMaterial,kind:u32)->StandardMaterial {
  var m:StandardMaterial;
  m.diffuse=s.diffuse.xyz;
  m.roughness=s.normal.w;
  m.occlusion=s.emission.w;
  m.specularF0=s.specular.xyz;
  m.specularF90=s.specular.w;
  m.energyCompensation=s.energy.xyz;
  m.emissive=s.emission.xyz;
  m.opacity=1.0;
  m.coatRoughness=1.0;
  m.coatNormal=s.normal.xyz;
  m.diffuseRoughness=s.diffuse.w;
  m.f82Tint=vec3f(1.0);
  m.coatTint=vec3f(1.0);
  m.coatIor=1.5;
  m.coatDarkening=1.0;
  m.thinFilmIor=1.3;
  m.fuzzRoughness=0.5;
  m.fuzzColor=vec3f(1.0);
  m.independentKind=select(0u,kind,kind==1u||kind==2u);
  m.independentGlossyNormal=s.glossy.xyz;
  return m;
}
`;

export const INCIDENT_SOURCE_BRDF_WGSL=INCIDENT_SOURCE_CHOOSE_WGSL+INCIDENT_SOURCE_MATERIAL_WGSL;
