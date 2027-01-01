import { LIGHTING_BRDF_TYPES_WGSL,LIGHTING_BRDF_MATH_WGSL } from "../lighting_brdf.js";
export const WRF_MATERIAL_DIRECT_WGSL=/* wgsl */ `
const PI:f32=3.14159265358979323846;
const RECIPROCAL_PI:f32=0.31830988618379067154;
const EPSILON:f32=1.0e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
struct GpuPrimitiveTypeTable{direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
struct WrfDirectReceiver{n:vec3f,gn:vec3f,glossy:vec3f,v:vec3f,kd:vec3f,sp:vec4f,flags:u32}
fn wrf_direct_response(r:WrfDirectReceiver,l:vec3f,radius:f32)->vec3f{
 if dot(r.gn,l)<=-sin(max(radius,0.0))||dot(r.gn,r.v)<=0.0{return vec3f(0.0);}
 var m:StandardMaterial;
 m.diffuse=r.kd;m.roughness=max(r.sp.a*r.sp.a,0.002);m.occlusion=1.0;
 m.specularF0=r.sp.rgb*r.sp.rgb;m.specularF90=select(1.0,0.0,(r.flags&0x20000000u)!=0u);
 m.energyCompensation=vec3f(1.0);m.opacity=1.0;m.f82Tint=vec3f(1.0);m.coatTint=vec3f(1.0);
 m.coatNormal=r.n;m.independentGlossyNormal=r.glossy;m.independentKind=(r.flags>>24u)&3u;
 let coat=unpack4x8unorm(r.flags);
 if m.independentKind==0u{
   m.coatFactor=coat.x;m.coatRoughness=max(coat.y*coat.y,0.002);m.coatIor=1.0+1.5*coat.z;
   if (r.flags&0x04000000u)!=0u{m.diffuseRoughness=coat.y;}
 }
 if (r.flags&0xc0000000u)==0xc0000000u{return vec3f(0.0);}
 let g=SurfaceGeometry(r.n,r.gn,vec3f(0.0),r.v);
 var result:ReflectedLight;
 apply_direct_physical(vec3f(1.0),prepare_direct_physical_sphere(l,radius,g,m),&result);
 return result.diffuse+result.specular;
}
`;

