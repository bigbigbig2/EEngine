/** Proposed shared actual world density. Consumers include FOG_CORE_TYPES,
 * FOG_LOCAL_VOLUME_WGSL (authored volume shape + lattice noise) and
 * GLOBAL_WIND_TYPES_WGSL from existing source. No camera depth, WG centre,
 * camera projection or previous-frame scattering enters this field. */
export const FOG_WORLD_DENSITY_WGSL=/* wgsl */`
struct FogWorldDensity {primary:vec3f,scattering:vec3f,extinction:vec3f,weight:f32,weightedG:f32,valid:bool}
fn fog_world_height_base(p:vec3f,f:FogParameters)->f32{
 let d0=exp(-max(f.primary_extinction_falloff.w,0.0)*max(p.y-f.height_range_and_flags.x,0.0));
 let d1=max(f.second_layer_and_noise.x,0.0)*exp(-max(f.height_range_and_flags.w,0.0)*max(p.y-f.height_range_and_flags.z,0.0));
 return d0+d1;
}
fn fog_world_noise_multiplier(p:vec3f,f:FogParameters,wind:GlobalWindParameters,gust:texture_2d<f32>,gustSampler:sampler)->f32{
 let strength=max(f.second_layer_and_noise.y,0.0);if strength==0.0{return 1.0;}
 // Same scene's actual current wind texture and advection, at actual world
 // point. Full authored noise octaves have one source field everywhere.
 let adv=wind_advect_xz(p.xz,wind,0.65);
 let vertical=wind_sample_world(p,wind,gust,gustSampler).y;
 let q=vec3f(adv.x,p.y*1.4-vertical*0.2,adv.y)*max(f.second_layer_and_noise.z,0.0);
 let n=0.65*fog_noise_3d(q)+0.35*fog_noise_3d(q*2.17+vec3f(7.3,2.1,4.9));
 return max(0.0,1.0+(n-0.5)*2.4*strength);
}
fn fog_world_density(p:vec3f,f:FogParameters,volumes:ptr<storage,array<FogLocalVolume>,read>,wind:GlobalWindParameters,gust:texture_2d<f32>,gustSampler:sampler)->FogWorldDensity{
 if !fog_is_enabled(f){return FogWorldDensity(vec3f(0),vec3f(0),vec3f(0),0,0,true);}
 if f.control_and_counts.y>arrayLength(volumes){return FogWorldDensity(vec3f(0),vec3f(0),vec3f(0),0,0,false);}
 var height=0.0;
 if any(f.primary_scattering_g.rgb>vec3f(0))||any(f.primary_extinction_falloff.rgb>vec3f(0)){height=fog_world_height_base(p,f)*fog_world_noise_multiplier(p,f,wind,gust,gustSampler);}
 let primary=f.primary_scattering_g.rgb*height;
 var s=primary;var extinction=f.primary_extinction_falloff.rgb*height;
 var weight=dot(primary,vec3f(0.33333334));var weightedG=f.primary_scattering_g.w*weight;
 for(var i=0u;i<f.control_and_counts.y;i++){
  let vol=(*volumes)[i];let w=fog_eval_local_volume(p,vol);
  let localS=w*vol.scattering_g.rgb;s+=localS;extinction+=w*vol.extinction_density.rgb;
  let localWeight=dot(localS,vec3f(0.33333334));weight+=localWeight;weightedG+=vol.scattering_g.w*localWeight;
 }
 let valid=all(s>=vec3f(0))&&all(extinction>=vec3f(0))&&all(s<=vec3f(3.402823466e38))&&all(extinction<=vec3f(3.402823466e38));
 if !valid{return FogWorldDensity(vec3f(0),vec3f(0),vec3f(0),0,0,false);}
 return FogWorldDensity(primary,s,extinction,weight,weightedG,true);
}
// For a direct event with actual incident direction. The density mixture is
// linear in each physical phase, not one scattering-weighted mean g.
fn fog_world_phase_hg(p:vec3f,cosTheta:f32,field:FogWorldDensity,f:FogParameters,volumes:ptr<storage,array<FogLocalVolume>,read>)->vec3f{
 var coeff=field.primary*fog_hg_phase(f.primary_scattering_g.w,cosTheta);
 for(var i=0u;i<f.control_and_counts.y;i++){
  let vol=(*volumes)[i];let w=fog_eval_local_volume(p,vol);
  coeff+=w*vol.scattering_g.rgb*fog_hg_phase(vol.scattering_g.w,cosTheta);
 }return coeff;
}
// Density integral of an unclamped exponential layer along actual world
// interval. Evaluate from lower height to avoid reciprocal overflow; exact
// zero-falloff limit and stable small-x expansion.
fn fog_world_layer_integral(y:f32,dy:f32,t0:f32,t1:f32,base:f32,k:f32)->f32{
 let len=max(t1-t0,0.0);if len==0.0||k<=0.0{return len;}
 let h0=y+dy*t0-base;let h1=y+dy*t1-base;
 if h0<=0.0&&h1<=0.0{return len;}
 var positive=len;var flat=0.0;
 if h0*h1<0.0{let fraction=abs(h0)/abs(h1-h0);flat=select(len*(1.0-fraction),len*fraction,h0<0.0);positive=len-flat;}
 let low=max(min(h0,h1),0.0);let high=max(max(h0,h1),0.0);
 let x=k*(high-low);
 var mean=1.0;
 if x<1.0e-3{mean=1.0-x*0.5+x*x/6.0-x*x*x/24.0;}else{mean=(1.0-exp(-x))/x;}
 return flat+positive*exp(-k*low)*mean;
}
fn fog_world_primary_base_integral(origin:vec3f,d:vec3f,t0:f32,t1:f32,f:FogParameters)->f32{
 return fog_world_layer_integral(origin.y,d.y,t0,t1,f.height_range_and_flags.x,f.primary_extinction_falloff.w)+
 max(f.second_layer_and_noise.x,0.0)*fog_world_layer_integral(origin.y,d.y,t0,t1,f.height_range_and_flags.z,f.height_range_and_flags.w);
}
// Global upper bound for the derivative of the actual noise multiplier along
// a unit world ray. Lattice noise interpolation derivative <=1.5 per axis;
// actual baked gust Z is [-1,1], repeat-bilinear texture derivative bounded
// by 2*N/period per axis; actual gust detail coordinate scale 2.3. This
// bound permits interval integration with explicit tau error, not guessed
// sample count or accepted noise mean.
fn fog_world_noise_lipschitz(d:vec3f,f:FogParameters,wind:GlobalWindParameters,gustDims:vec2u)->f32{
 let dxz=abs(d.xz);let texelDerivative=2.0*abs(wind.turbulence_shear_pad.x)*dot(vec2f(gustDims),dxz);
 let verticalDerivative=texelDerivative*(0.65+0.35*2.3)*abs(wind.direction_speed_gust.w*wind.direction_speed_gust.z*0.12);
 let coordDerivative=max(f.second_layer_and_noise.z,0.0)*(dxz.x+dxz.y+1.4*abs(d.y)+0.2*verticalDerivative);
 return 2.4*max(f.second_layer_and_noise.y,0.0)*1.5*(0.65+0.35*2.17)*coordDerivative;
}
struct FogWorldTauInterval {estimate:vec3f,error:vec3f}
fn fog_world_primary_tau_interval(origin:vec3f,d:vec3f,t0:f32,t1:f32,f:FogParameters,wind:GlobalWindParameters,gust:texture_2d<f32>,gustSampler:sampler)->FogWorldTauInterval{
 let base=f.primary_extinction_falloff.rgb*fog_world_primary_base_integral(origin,d,t0,t1,f);
 let m=fog_world_noise_multiplier(origin+d*((t0+t1)*0.5),f,wind,gust,gustSampler);
 let bound=fog_world_noise_lipschitz(d,f,wind,textureDimensions(gust))*max(t1-t0,0.0)*0.5;
 return FogWorldTauInterval(base*m,base*bound);
}

// Predeclared conservative physical interval service. Per-channel absolute
// optical-depth error <=0.0025 (transmittance relative factor exp(±0.0025)).
// Capacity is explicit pending, never silently clamp the required samples.
const FOG_WORLD_TAU_ABS_BUDGET:f32=0.0025;
const FOG_WORLD_MAX_INTERVAL_SAMPLES:u32=128u;
struct FogWorldInterval{lo:f32,hi:f32,valid:bool}
struct FogWorldTransmittance{value:vec3f,errorBound:vec3f,samples:u32,valid:bool}
fn fog_world_local_origin(p:vec3f,v:FogLocalVolume)->vec3f{
 return vec3f(dot(v.inv_row0.xyz,p)+v.inv_row0.w,dot(v.inv_row1.xyz,p)+v.inv_row1.w,dot(v.inv_row2.xyz,p)+v.inv_row2.w);
}
fn fog_world_local_direction(d:vec3f,v:FogLocalVolume)->vec3f{
 return vec3f(dot(v.inv_row0.xyz,d),dot(v.inv_row1.xyz,d),dot(v.inv_row2.xyz,d));
}
// World ray affine into actual authored shape. Clip before quadrature to
// ensure thin/local heterogeneous volumes cannot be missed by broad steps.
fn fog_world_clip_shape(o:vec3f,d:vec3f,radius:f32,halfBox:f32,limit:f32)->FogWorldInterval{
 var lo=0.0;var hi=limit;
 if radius>0.0{
   let a=dot(d,d);let b=dot(o,d);let c=dot(o,o)-radius*radius;
   if a==0.0{return FogWorldInterval(0.0,limit,c<0.0);}
   let disc=b*b-a*c;if !(disc>0.0){return FogWorldInterval(0,0,false);}
   // Stable quadratic roots avoid cancellation on a distant thin sphere.
   let q=-b-select(-sqrt(disc),sqrt(disc),b>=0.0);
   if q==0.0{return FogWorldInterval(0,0,false);}
   let r0=q/a;let r1=c/q;lo=max(lo,min(r0,r1));hi=min(hi,max(r0,r1));
 }else{
   if halfBox<=0.0{return FogWorldInterval(0,0,false);}
   for(var axis=0u;axis<3u;axis++){
     if d[axis]==0.0{if abs(o[axis])>=halfBox{return FogWorldInterval(0,0,false);}}
     else{let a=(-halfBox-o[axis])/d[axis];let b=(halfBox-o[axis])/d[axis];lo=max(lo,min(a,b));hi=min(hi,max(a,b));}
   }
 }
 return FogWorldInterval(lo,hi,hi>lo);
}
fn fog_world_local_clip(origin:vec3f,d:vec3f,distance:f32,v:FogLocalVolume,inner:bool)->FogWorldInterval{
 let o=fog_world_local_origin(origin,v);let localD=fog_world_local_direction(d,v);
 let fade=select(0.0,max(v.shape_fade_pad.x,1e-4),inner);
 let radius=v.shape_fade_pad.y;
 if radius>0.0{
   if radius<=fade{return FogWorldInterval(0,0,false);}
   return fog_world_clip_shape(o,localD,radius-fade,0.0,distance);
 }
 return fog_world_clip_shape(o,localD,0.0,0.5-fade,distance);
}
fn fog_world_max3(v:vec3f)->f32{return max(v.x,max(v.y,v.z));}
fn fog_world_transmittance_finite(origin:vec3f,d:vec3f,distance:f32,f:FogParameters,volumes:ptr<storage,array<FogLocalVolume>,read>,wind:GlobalWindParameters,gust:texture_2d<f32>,gustSampler:sampler)->FogWorldTransmittance{
 let unknown=FogWorldTransmittance(vec3f(0),vec3f(0),0u,false);
 if !fog_is_enabled(f){return FogWorldTransmittance(vec3f(1),vec3f(0),0u,true);}
 if !(distance>0.0&&distance<1.0e20&&dot(d,d)>0.99&&dot(d,d)<1.01)||f.control_and_counts.y>arrayLength(volumes){return unknown;}
 let base=f.primary_extinction_falloff.rgb*fog_world_primary_base_integral(origin,d,0.0,distance,f);
 let primaryNoise=f.second_layer_and_noise.y>0.0&&any(base>vec3f(0));
 var terms=u32(primaryNoise);
 // Count only real overlapping extinction components for the rigorous
 // shared error budget. Constant cores integrate analytically.
 for(var i=0u;i<f.control_and_counts.y;i++){
   let v=(*volumes)[i];
   if v.extinction_density.w>0.0&&any(v.extinction_density.rgb>vec3f(0))&&fog_world_local_clip(origin,d,distance,v,false).valid{terms+=1u;}
 }
 let budget=FOG_WORLD_TAU_ABS_BUDGET/f32(max(terms,1u));var tau=base;var err=vec3f(0.0);var samples=0u;
 if primaryNoise{
   let l=fog_world_noise_lipschitz(d,f,wind,textureDimensions(gust));
   let required=ceil(max(1.0,fog_world_max3(base)*l*distance*0.5/budget));
   if !(required<=f32(FOG_WORLD_MAX_INTERVAL_SAMPLES)){return unknown;}
   let n=u32(required);let ds=distance/f32(n);tau=vec3f(0.0);samples=n;
   for(var i=0u;i<n;i++){
     let a=f32(i)*ds;let b=select(f32(i+1u)*ds,distance,i+1u==n);
     let q=fog_world_primary_tau_interval(origin,d,a,b,f,wind,gust,gustSampler);
     tau+=q.estimate;err+=q.error;
   }
 }
 for(var i=0u;i<f.control_and_counts.y;i++){
   let v=(*volumes)[i];let sigma=v.extinction_density.rgb;
   if !(v.extinction_density.w>0.0&&any(sigma>vec3f(0))){continue;}
   let outer=fog_world_local_clip(origin,d,distance,v,false);if !outer.valid{continue;}
   let inner=fog_world_local_clip(origin,d,distance,v,true);
   var edge0=outer;var edge1=FogWorldInterval(0,0,false);
   if inner.valid{
     let a=max(outer.lo,inner.lo);let b=min(outer.hi,inner.hi);
     tau+=sigma*(v.extinction_density.w*max(b-a,0.0));
     edge0=FogWorldInterval(outer.lo,a,a>outer.lo);edge1=FogWorldInterval(b,outer.hi,outer.hi>b);
   }
   let localD=fog_world_local_direction(d,v);let fade=max(v.shape_fade_pad.x,1e-4);
   let speed=select(fog_world_max3(abs(localD)),length(localD),v.shape_fade_pad.y>0.0);
   let slope=v.extinction_density.w*speed/fade;
   for(var j=0u;j<2u;j++){
     var edge=edge0;if j==1u{edge=edge1;}if !edge.valid{continue;}
     let len=edge.hi-edge.lo;
     let required=ceil(max(1.0,fog_world_max3(sigma)*slope*len*len/budget));
     if !(required<=f32(FOG_WORLD_MAX_INTERVAL_SAMPLES-samples)){return unknown;}
     let n=u32(required);samples+=n;let ds=len/f32(n);
     for(var k=0u;k<n;k++){
       let a=edge.lo+f32(k)*ds;let b=select(edge.lo+f32(k+1u)*ds,edge.hi,k+1u==n);
       let density=fog_eval_local_volume(origin+d*((a+b)*0.5),v);
       tau+=sigma*(density*(b-a));err+=sigma*(slope*(b-a)*(b-a)*0.5);
     }
   }
 }
 if !all(tau>=vec3f(0))||!all(err>=vec3f(0))||any(err>vec3f(FOG_WORLD_TAU_ABS_BUDGET+1.0e-7)){return unknown;}
 return FogWorldTransmittance(exp(-tau),err,samples,true);
}
`;
