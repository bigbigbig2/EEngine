/** Shared low-frequency surface-lighting consumer. The scene field owns
 * incident radiometry, not the previous camera's outgoing RGB. This reconstructs
 * one broad ordinary closure and leaves sharp/complex support to the real
 * directional solver. It is intentionally a production approximation; the
 * independent reference never binds the field. Caller supplies the scene field
 * struct and the common physical BRDF library.
 *
 * For a cosine-weighted hemisphere, E[d]=2n/3, E[d_t^2]=1/4 and
 * Var(d_n)=1/18. The three RGB first moments thus specify a linear directional
 * signal, projected to a nonnegative hemisphere while preserving irradiance.
 * A uniform signal has exactly unit reconstruction. The outgoing broad GGX
 * energy uses the same directional-albedo fit as the ordinary OpenPBR diffuse
 * interface; direct Sun remains a separate current visible directional term.
 */
import {GI_INDEPENDENT_DIFFUSE_RESPONSE_WGSL} from "./gi_independent_diffuse_response.js";
export const GI_CURRENT_LIGHTING_RESPONSE_WGSL=/* wgsl */`
${GI_INDEPENDENT_DIFFUSE_RESPONSE_WGSL}
struct GiCurrentLightingResponse { rgb:vec3f, valid:bool }
fn gi_field_rgb_valid(rgb:vec3f)->bool{
 return all(rgb>=vec3f(0.0))&&all(rgb<=vec3f(3.402823466e38));
}
fn gi_field_unit(n:vec3f)->bool{let q=dot(n,n);return q>0.998&&q<1.002;}
fn gi_field_ggx_albedo(m:StandardMaterial,nv:f32)->vec3f{
 let r=clamp(m.roughness,0.002,1.0);let r2=r*r;let omv=1.0-nv;
 let omv5=omv*omv*omv*omv*omv;
 let num=max(3.8718-4.53598*nv-8.20863*r+16.22648*nv*r-3.50057*nv*nv+4.36717*r2,0.0);
 let den=max(1.0+1.03728*nv+2.49429*r,0.1);
 let energy=clamp(1.0/(1.0+r2*num/den),0.25,1.0);
 let fc=clamp(omv5/max(1.0+r*(-0.51682+4.28871*r+16.67636*r2-2.2332*nv-16.02292*nv*nv)+0.328*(r*sqrt(r))/(nv+0.05735),1.0),0.0,energy);
 let single=m.specularF0*(energy-fc)+vec3f(m.specularF90*fc);
 return single*(vec3f(1.0)+m.specularF0*(1.0/energy-1.0))*m.energyCompensation;
}
fn gi_field_eon_albedo(m:StandardMaterial,nv:f32)->vec3f{
 let r=clamp(m.diffuseRoughness,0.0,1.0);let af=1.0/(1.0+0.2877934092*r);let bf=r*af;
 let ev=af+bf*openpbr_eon_g(nv);let ea=af+bf*0.0725007729;
 let rho=clamp(m.diffuse,vec3f(0.0),vec3f(1.0));
 let multi=rho*ea/max(vec3f(1.0)-rho*(1.0-ea),vec3f(0.0001));
 return m.diffuse*clamp(vec3f(ev)+multi*(1.0-ev),vec3f(0.0),vec3f(1.0));
}
fn gi_field_moment_eval(momentX:vec3f,momentY:vec3f,momentZ:vec3f,n:vec3f,d:vec3f)->vec3f{
 let mn=momentX*n.x+momentY*n.y+momentZ*n.z;
 let aN=18.0*(mn-vec3f(2.0/3.0));
 let ax=4.0*(momentX-mn*n.x);
 let ay=4.0*(momentY-mn*n.y);
 let az=4.0*(momentZ-mn*n.z);
 let tangent=sqrt(ax*ax+ay*ay+az*az);
 // Conservative bound on negative excursion over the hemisphere. Scaling
 // slopes, not RGB energy, keeps the cosine integral and positivity intact.
 let negative=tangent+max(aN*(2.0/3.0),-aN*(1.0/3.0));
 let norm=max(vec3f(1.0),negative);
 return max(vec3f(0.0),vec3f(1.0)+(ax*d.x+ay*d.y+az*d.z+aN*(dot(n,d)-2.0/3.0))/norm);
}
fn gi_field_moment_shape(field:GiCurrentLightingField,n:vec3f,d:vec3f)->vec3f{
 return gi_field_moment_eval(field.directionMomentX,field.directionMomentY,field.directionMomentZ,n,d);
}
// Exact first directional moment of a constant cosine distribution
// clipped by the true geometric hemisphere. For u=shading, v=geometry,
// I=pi(1+u.v)/2 and M=(4*beta*u+2*sin(theta)*v)/3, beta=(pi-theta)/2.
// A linear nonnegative incident field integrates at M/I, so normal maps
// retain their real directional response without requiring exact-path
// fallback at every ordinary non-identical shading normal.
fn gi_field_clipped_cosine_mean(u:vec3f,v:vec3f)->vec4f{
 let c=clamp(dot(u,v),-1.0,1.0);let horizon=0.5*(1.0+c);
 let th=acos(c);let beta=0.5*(PI-th);let st=sqrt(max(0.0,1.0-c*c));
 return vec4f((4.0*beta*u+2.0*st*v)/max(3.0*PI*horizon,1.0e-6),horizon);
}
// Mean authored micro-aperture under a cosine-weighted hemisphere.
// Integral 2*mu*clamp((mu+.1)/a,0,1) dmu. This applies to the visible
// pre-material GI component only. Local and solar visible components
// already carry their actual geometric/material min-visibility response.
fn gi_field_micro_mean(v:f32)->f32{
 if v==1.0{return 1.0;}
 let a=sqrt(max(1.0000001-v,1.0e-7));let t=clamp(a-0.1,0.0,1.0);
 return (1.0-t*t)+(2.0/a)*(t*t*t/3.0+0.05*t*t);
}
fn gi_field_micro_direction(mu:f32,v:f32)->f32{
 if v==1.0{return 1.0;}
 return clamp((clamp(mu,0.0,1.0)+0.1)*inverseSqrt(max(1.0000001-v,1.0e-7)),0.0,1.0);
}
// Forward-only singular source irradiance is a distinct product. It is
// never part of the backwards temporal estimate or its combined moments.
// The directional model explicitly has low-order support; a narrow glossy
// response whose direction distribution is unresolved remains pending.
fn gi_field_singular_response(m:StandardMaterial,g:SurfaceGeometry,field:GiCurrentLightingField)->vec4f{
 if field.singularPending{return vec4f(0.0);}
 if !field.singularValid||all(field.singularIrradiance==vec3f(0.0)){return vec4f(0.0,0.0,0.0,1.0);}
 if !gi_field_rgb_valid(field.singularIrradiance)||!gi_field_unit(field.singularNormal)||
    dot(field.singularNormal,g.geometric_normal)<.999||m.independentKind>2u||m.coatFactor>0.0||m.thinFilmWeight>0.0||
    m.fuzzWeight>0.0||m.anisotropyStrength>0.0||m.translucencyWeight>0.0{return vec4f(0.0);}
 let mean=field.singularDirection;let len=length(mean);
 let glossy=m.specularF90>0.0||any(m.specularF0>vec3f(0.0));
 if !(len>=0.0&&len<=1.02)||!gi_field_unit(g.shading_normal)||!gi_field_unit(g.geometric_normal)||!gi_field_unit(g.view_direction)||
    dot(g.geometric_normal,g.view_direction)<=0.0{return vec4f(0.0);}
 let n=g.shading_normal;let nv=dot(n,g.view_direction);
 if nv<=0.0{return vec4f(0.0);}
 // For a concentrated continuous irradiance estimate, preserve the actual
 // directional BRDF. Limit this approximation to diffuse/broad gloss;
 // a sharply focused arbitrary glossy direction requires actual photons.
 let broadGloss=!glossy||(m.independentKind==0u&&m.roughness*m.roughness>=.25);
 if !broadGloss{return vec4f(0.0);}
 if len>.95{
   let sourceDir=mean/len;let cs=dot(field.singularNormal,sourceDir);
   let d=gi_idf_rotate(sourceDir,cross(field.singularNormal,g.geometric_normal),dot(field.singularNormal,g.geometric_normal));
   if cs>.05&&dot(d,g.geometric_normal)>0.0{
     let q=prepare_direct_physical(d,g,m);
     let response=(q.diffuse*RECIPROCAL_PI+q.specular)*q.no_l/cs;
     let value=field.singularIrradiance*response*gi_field_micro_direction(dot(n,d),m.occlusion);
     if gi_field_rgb_valid(value){return vec4f(value,1.0);}
   }
 }
 // An observed spread of singular arrivals is represented by the same
 // positive first-order angular model, not by incorrectly replacing the
 // whole RGB density with one normalized direction. Evaluate directly
 // without duplicating the 35-field lighting record on the register stack.
 let mx=vec3f(mean.x);let my=vec3f(mean.y);let mz=vec3f(mean.z);
 let diffuse=gi_independent_diffuse_eval(m,g,field.singularNormal,field.singularIrradiance,mx,my,mz,1u,0.0);
 if diffuse.w!=1.0{return vec4f(0.0);}
 var rgb=diffuse.xyz;
 if glossy{
   let transfer=gi_field_clipped_cosine_mean(n,g.geometric_normal);
   let alpha=m.roughness*m.roughness;let d=mix(transfer.xyz,reflect(-g.view_direction,n),1.0-alpha);
   let horizon=transfer.w*clamp(1.0+min(0.0,dot(reflect(-g.view_direction,n),g.geometric_normal))/max(alpha,.25),0.0,1.0);
   rgb+=field.singularIrradiance*gi_field_ggx_albedo(m,nv)*gi_field_moment_eval(mx,my,mz,field.singularNormal,d)*
      (RECIPROCAL_PI*horizon*gi_field_micro_direction(dot(n,d),m.occlusion));
 }
 return vec4f(rgb,select(0.0,1.0,gi_field_rgb_valid(rgb)));
}
fn gi_current_lighting_response(m:StandardMaterial,g:SurfaceGeometry,field:GiCurrentLightingField,includeLocal:bool,includeSun:bool,sunRadius:f32)->GiCurrentLightingResponse{
 var result=GiCurrentLightingResponse(vec3f(0.0),false);
 if !field.valid||!field.indirectMediumQualified||!gi_field_unit(field.irradianceNormal)||!gi_field_unit(g.shading_normal)||!gi_field_unit(g.geometric_normal)||!gi_field_unit(g.view_direction)||
    dot(g.shading_normal,g.geometric_normal)<=0.25||dot(g.geometric_normal,g.view_direction)<=0.0||dot(g.shading_normal,g.view_direction)<=0.0||
    !gi_field_rgb_valid(m.diffuse)||!gi_field_rgb_valid(m.specularF0)||!gi_field_rgb_valid(m.energyCompensation)||
    !gi_field_rgb_valid(field.indirectIrradiance)||!gi_field_rgb_valid(field.localIrradiance)||
    !(m.roughness>=0.0&&m.roughness<=1.0&&m.diffuseRoughness>=0.0&&m.diffuseRoughness<=1.0&&m.specularF90>=0.0&&m.specularF90<=1.0&&m.occlusion>=0.0&&m.occlusion<=1.0){return result;}
 let n=g.shading_normal;let nv=dot(n,g.view_direction);
 let glossy=m.specularF90>0.0||any(m.specularF0>vec3f(0.0));
 // A first-order field cannot resolve a narrow GGX lobe. Half-energy GGX
 // normal width atan(alpha), alpha=r^2: require a genuinely broad support.
 // Independent glossy, layered and anisotropic closures use exact service.
 if glossy&&(m.independentKind!=0u||m.roughness*m.roughness<0.25||!gi_field_unit(m.independentGlossyNormal)||dot(m.independentGlossyNormal,n)<0.999){return result;}
 if m.coatFactor>0.0||m.thinFilmWeight>0.0||m.fuzzWeight>0.0||m.anisotropyStrength>0.0||m.translucencyWeight>0.0{return result;}
 // The actual field moment combines its current indirect and local
 // observations with the same RGB weights. A different participation
 // contract must not silently discard one component of that moment.
 if (!includeLocal&&any(field.localIrradiance>vec3f(0.0)))||(!includeSun&&any(field.sunIrradiance>vec3f(0.0))){return result;}
 let incoming=field.localIrradiance+field.indirectIrradiance;
 var diffuse=gi_field_eon_albedo(m,nv);
 var spec=vec3f(0.0);
 if glossy{
   diffuse*=openpbr_dielectric_diffuse_trans(m.specularF0,vec3f(0),nv,m.roughness,false,false,m.specularF90);
   spec=gi_field_ggx_albedo(m,nv);
   if !gi_field_rgb_valid(spec){return result;}
   if any(incoming>vec3f(0.0))&&field.momentCount==0u{return result;}
 }
 let supportN=field.irradianceNormal;
 let sameNormal=dot(n,supportN)>0.999;
 if !sameNormal&&dot(supportN,g.geometric_normal)<0.965{return result;}
 let transfer=select(gi_field_clipped_cosine_mean(n,g.geometric_normal),vec4f(n*(2.0/3.0),1.0),sameNormal);
 let reflectDir=reflect(-g.view_direction,n);
 let alpha=m.roughness*m.roughness;
 // A dominant lobe centered entirely below the true geometry horizon is
 // not supported by the coarse field. Actual specular query owns it.
 if glossy&&!sameNormal&&dot(reflectDir,g.geometric_normal)<-alpha{return result;}
 let broadDirection=mix(transfer.xyz,reflectDir,1.0-alpha);
 // Variance reduces only angular detail, never the mean incident energy.
 let uncertainty=field.varianceRatio*field.varianceRatio/max(f32(field.momentCount),1.0);
 let confidence=1.0/(1.0+uncertainty);
 let dShape=mix(vec3f(1.0),gi_field_moment_shape(field,supportN,transfer.xyz),confidence);
 let sShape=mix(vec3f(1.0),gi_field_moment_shape(field,supportN,broadDirection),confidence);
 let specHorizon=select(transfer.w*clamp(1.0+min(0.0,dot(reflectDir,g.geometric_normal))/max(alpha,0.25),0.0,1.0),1.0,sameNormal);
 let visibleDiffuseIncoming=field.localIrradiance+field.indirectIrradiance*gi_field_micro_mean(m.occlusion);
 let visibleSpecIncoming=field.localIrradiance+field.indirectIrradiance*gi_field_micro_direction(dot(n,broadDirection),m.occlusion);
 let localLen=clamp(length(field.localDirectionMean),0.0,1.0);
 let localAxis=select(n,field.localDirectionMean/max(localLen,1.0e-6),localLen>1.0e-4);
 let localDirMicro=gi_field_micro_direction(dot(n,localAxis),m.occlusion);
 let worldLocalDiffuseMicro=mix(gi_field_micro_mean(m.occlusion),localDirMicro,localLen);
 let worldLocalSpecMicro=mix(gi_field_micro_direction(dot(n,broadDirection),m.occlusion),localDirMicro,localLen);
 let diffuseIncoming=select(
   field.localIrradiance*worldLocalDiffuseMicro+field.indirectIrradiance*gi_field_micro_mean(m.occlusion),
   visibleDiffuseIncoming,
   field.visibleIncident
 );
 let specIncoming=select(
   field.localIrradiance*worldLocalSpecMicro+field.indirectIrradiance*gi_field_micro_direction(dot(n,broadDirection),m.occlusion),
   visibleSpecIncoming,
   field.visibleIncident
 );
 var rgb=(diffuseIncoming*diffuse*dShape*transfer.w+specIncoming*spec*sShape*specHorizon)*RECIPROCAL_PI;
 if includeSun&&field.sunProjected&&field.sunSourceActive{
   // This source row contains E = integral(Le visibility T cos(theta)
   // dOmega), not unprojected sun radiance. Reconstruct its broad BRDF
   // at the actual disk center, never multiply the source cosine again.
   if !gi_field_unit(field.sunDirection)||!gi_field_rgb_valid(field.sunIrradiance)||
      !(field.sunTanRadius>=0.0&&field.sunTanRadius<=3.402823466e38){return result;}
   let angle=atan(field.sunTanRadius);let sinR=sin(angle);
   let sourceCos=dot(supportN,field.sunDirection);let geomCos=dot(g.geometric_normal,field.sunDirection);let shadeCos=dot(n,field.sunDirection);
   if sourceCos<=-sinR&&geomCos<=-sinR {
     if any(field.sunIrradiance>vec3f(0.0)){return result;}
   }else{
     // Require the actual disk wholly above both current hemispheres.
     // The ordinary GGX sphere response's rough-dominant regime has
     // half-angle <= .35*alpha; wider/narrower or horizon-crossing
     // responses retain actual precise directional integration.
     if sourceCos<=sinR||geomCos<=sinR||shadeCos<=sinR||(glossy&&angle>.7*alpha){return result;}
     let q=prepare_direct_physical(field.sunDirection,g,m);
     let sunMicro=select(gi_field_micro_direction(shadeCos,m.occlusion),1.0,field.visibleIncident);
     rgb+=(q.diffuse*RECIPROCAL_PI+q.specular)*field.sunIrradiance*(q.no_l/sourceCos)*sunMicro;
   }
 }else if includeSun&&any(field.sunIrradiance>vec3f(0.0)){
   if !gi_field_unit(field.sunDirection)||!(field.sunVisibility>=0.0&&field.sunVisibility<=1.0)||!gi_field_rgb_valid(field.sunIrradiance){return result;}
   if dot(g.geometric_normal,field.sunDirection)>0.0&&field.sunVisibility>0.0{
     let q=prepare_direct_physical_sphere(field.sunDirection,sunRadius,g,m);
     let sunMicro=select(gi_field_micro_direction(dot(n,field.sunDirection),m.occlusion),1.0,field.visibleIncident);
     rgb+=(q.diffuse*RECIPROCAL_PI+q.specular)*q.no_l*field.sunIrradiance*min(field.sunVisibility,sunMicro);
   }
 }
 let C=gi_field_singular_response(m,g,field);
 if C.w!=1.0{return result;}rgb+=C.xyz;
 if gi_field_rgb_valid(rgb){result=GiCurrentLightingResponse(rgb,true);}
 return result;
}
`;
/** Current raster closures already evaluated the actual material. Both screen
 * transport consumers reconstruct the identical ordinary closure. */
export const GI_RASTER_FIELD_MATERIAL_WGSL=/* wgsl */`
fn gi_raster_field_material(d:vec4f,s:vec4f,mapped:vec3f,eon:u32)->StandardMaterial{
 var m:StandardMaterial;m.diffuse=d.rgb*d.rgb;m.roughness=deferred_decode_base_roughness(s.a);m.occlusion=d.a;m.specularF0=s.rgb*s.rgb;m.specularF90=deferred_base_f90(s.a);m.energyCompensation=vec3f(1);m.opacity=1.0;m.diffuseRoughness=f32(eon)/255.0;m.coatNormal=mapped;m.independentGlossyNormal=mapped;m.f82Tint=vec3f(1);m.coatTint=vec3f(1);m.coatIor=1.5;m.coatDarkening=1.0;m.thinFilmIor=1.3;return m;
}
`;
