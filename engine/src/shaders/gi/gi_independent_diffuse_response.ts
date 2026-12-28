/**
 * Independent low-frequency indirect diffuse product. No local/Sun illumination
 * is read. The caller retains all-lobe current direct NEE and independently
 * samples the remaining glossy lobe. This is a production approximation to
 * the observed directional field, never a per-path exact reference.
 *
 * Angularly linear RGB radiance is reconstructed from cosine-weighted moments.
 * Slopes are reduced, not clipped radiance, to preserve positive energy.
 * Closed-form OpenPBR EON directional albedo, clipped-cosine hemisphere moment
 * transfer, and cosine-weighted micro-aperture mean match the unified field
 * response without per-lane quadrature loops or register-spilling arrays.
 */
export const GI_INDEPENDENT_DIFFUSE_RESPONSE_WGSL=/* wgsl */`
fn gi_idf_unit(n:vec3f)->bool {let q=dot(n,n);return q>0.998&&q<1.002;}
fn gi_idf_rgb(v:vec3f)->bool {return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
// Parallel-transport the explicitly low-frequency angular model between
// two nearby same-source oriented supports. Preserve its normalized
// cosine measure and nonnegative hemispherical model rather than
// extrapolate it into directions outside the donor hemisphere.
fn gi_idf_rotate(v:vec3f,k:vec3f,c:f32)->vec3f {
 let t=cross(k,v);return v+t+cross(k,t)/(1.0+c);
}
fn gi_idf_eon_albedo(diffuse:vec3f,rough:f32,nv:f32)->vec3f {
 if rough<=0.0001 {
   return diffuse;
 }
 let af=1.0/(1.0+0.2877934092*rough);
 let bf=rough*af;
 let ev=af+bf*openpbr_eon_g(nv);
 let ea=af+bf*0.0725007729;
 let rho=clamp(diffuse,vec3f(0.0),vec3f(1.0));
 let multi=rho*ea/max(vec3f(1.0)-rho*(1.0-ea),vec3f(1.0e-4));
 return diffuse*clamp(vec3f(ev)+multi*(1.0-ev),vec3f(0.0),vec3f(1.0));
}
fn gi_idf_micro_mean(occlusion:f32)->f32 {
 if occlusion>=1.0 {
   return 1.0;
 }
 let a=sqrt(max(1.0000001-occlusion,1.0e-7));
 let t=clamp(a-0.1,0.0,1.0);
 return (1.0-t*t)+(2.0/a)*(t*t*t/3.0+0.05*t*t);
}
fn gi_independent_diffuse_eval(
 m:StandardMaterial,
 g:SurfaceGeometry,
 sn:vec3f,
 indirectIrradiance:vec3f,
 indirectMomentX:vec3f,
 indirectMomentY:vec3f,
 indirectMomentZ:vec3f,
 momentCount:u32,
 varianceRatio:f32
)->vec4f{
 if !gi_idf_unit(sn)||!gi_idf_unit(g.shading_normal)||
    !gi_idf_unit(g.geometric_normal)||!gi_idf_unit(g.view_direction)||!gi_idf_rgb(indirectIrradiance)||
    !gi_idf_rgb(m.diffuse)||!gi_idf_rgb(m.specularF0)||m.independentKind>2u||
    !(m.roughness>=0.0&&m.roughness<=1.0&&m.diffuseRoughness>=0.0&&m.diffuseRoughness<=1.0&&
      m.occlusion>=0.0&&m.occlusion<=1.0&&m.specularF90>=0.0&&m.specularF90<=1.0)||
    m.coatFactor>0.0||m.thinFilmWeight>0.0||m.fuzzWeight>0.0||m.anisotropyStrength>0.0||m.translucencyWeight>0.0||
    dot(g.geometric_normal,g.view_direction)<=0.0 {return vec4f(0.0);}
 let n=g.shading_normal;let ng=g.geometric_normal;
 let nv=dot(n,g.view_direction);let gc=clamp(dot(n,ng),-1.0,1.0);
 let supportCos=clamp(dot(sn,ng),-1.0,1.0);
 // Same-source radius/plane/normal .999 support was established by the
 // actual world lookup. No unrelated surface or wider normal support.
 if nv<=0.0||gc<=0.0||supportCos<.999{return vec4f(0.0);}
 let independent=m.independentKind!=0u;
 let rough=select(m.diffuseRoughness,0.0,independent||m.diffuseRoughness<=1e-4);
 var attenuation=vec3f(1.0);
 if !independent&&(m.specularF90>0.0||any(m.specularF0>vec3f(0.0))){
   attenuation=openpbr_dielectric_diffuse_trans(m.specularF0,vec3f(0.0),nv,m.roughness,false,false,m.specularF90);
 }
 let scale=indirectIrradiance*attenuation*RECIPROCAL_PI;
 if all(scale==vec3f(0.0))||all(m.diffuse==vec3f(0.0)){return vec4f(0.0,0.0,0.0,1.0);}
 if momentCount==0u||!(varianceRatio>=0.0&&varianceRatio<=3.402823466e38)||
    !all(abs(indirectMomentX)<=vec3f(1.0001))||!all(abs(indirectMomentY)<=vec3f(1.0001))||
    !all(abs(indirectMomentZ)<=vec3f(1.0001)){return vec4f(0.0);}
 let diffuseAlbedo=gi_idf_eon_albedo(m.diffuse,rough,nv)*gi_idf_micro_mean(m.occlusion);
 // Exactly normalized cosine integral over the unclipped shading hemisphere.
 if gc>0.999999 {
   let directProduct=scale*diffuseAlbedo;
   if gi_idf_rgb(directProduct){return vec4f(directProduct,1.0);}
   return vec4f(0.0);
 }
 let mn=indirectMomentX*sn.x+indirectMomentY*sn.y+indirectMomentZ*sn.z;
 let an=18.0*(mn-vec3f(2.0/3.0));
 let ax=4.0*(indirectMomentX-mn*sn.x);let ay=4.0*(indirectMomentY-mn*sn.y);let az=4.0*(indirectMomentZ-mn*sn.z);
 let negative=sqrt(ax*ax+ay*ay+az*az)+max(an*(2.0/3.0),-an*(1.0/3.0));
 let confidence=1.0/(1.0+varianceRatio*varianceRatio/f32(momentCount));
 let slopeScale=confidence/max(vec3f(1.0),negative);
 var slopeX=(ax+an*sn.x)*slopeScale;var slopeY=(ay+an*sn.y)*slopeScale;var slopeZ=(az+an*sn.z)*slopeScale;
 if supportCos<.9999999{
   let k=cross(sn,ng);
   let r=gi_idf_rotate(vec3f(slopeX.r,slopeY.r,slopeZ.r),k,supportCos);
   let gRot=gi_idf_rotate(vec3f(slopeX.g,slopeY.g,slopeZ.g),k,supportCos);
   let bRot=gi_idf_rotate(vec3f(slopeX.b,slopeY.b,slopeZ.b),k,supportCos);
   slopeX=vec3f(r.x,gRot.x,bRot.x);slopeY=vec3f(r.y,gRot.y,bRot.y);slopeZ=vec3f(r.z,gRot.z,bRot.z);
 }
 let base=vec3f(1.0)-an*(2.0/3.0)*slopeScale;
 let theta=acos(gc);let beta=0.5*(PI-theta);
 let integratedDir=((4.0*beta)*n+2.0*sqrt(max(0.0,1.0-gc*gc))*ng)*(RECIPROCAL_PI/3.0);
 let angular=max(vec3f(0.0),base*(0.5*(1.0+gc))+slopeX*integratedDir.x+slopeY*integratedDir.y+slopeZ*integratedDir.z);
 let rgb=scale*diffuseAlbedo*angular;
 if !gi_idf_rgb(rgb){return vec4f(0.0);}
 return vec4f(rgb,1.0);
}
fn gi_independent_diffuse_response(m:StandardMaterial,g:SurfaceGeometry,field:GiCurrentLightingField)->vec4f{
 if !field.indirectValid||!field.indirectMediumQualified||!field.indirectMomentsQualified{return vec4f(0.0);}
 return gi_independent_diffuse_eval(
   m,
   g,
   field.irradianceNormal,
   field.indirectIrradiance,
   field.indirectMomentX,
   field.indirectMomentY,
   field.indirectMomentZ,
   field.momentCount,
   field.varianceRatio
 );
}
`;

