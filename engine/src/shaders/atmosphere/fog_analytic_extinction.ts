/** Exact shared authored two-layer extinction mathematics.
 * Requires only FOG_CORE_TYPES_WGSL. Physical source transport, not camera
 * presentation. Local/noisy density is explicitly unresolved by this
 * profile. Ordinary light and sparse event solvers use the same column. */
export const FOG_ANALYTIC_EXTINCTION_WGSL=/* wgsl */ `
const FOG_ANALYTIC_INFINITY:f32=3.402823466e38;
// Density integral of an unclamped exponential layer along actual world
// interval. Evaluate from lower height to avoid reciprocal overflow; exact
// zero-falloff limit and stable small-x expansion.
fn fog_world_layer_integral(y:f32,dy:f32,t0:f32,t1:f32,base:f32,k:f32)->f32{
 let len=max(t1-t0,0.0);if len==0.0||k<=0.0{return len;}
 let h0=y+dy*t0-base;let h1=y+dy*t1-base;
 if h0<=0.0&&h1<=0.0{return len;}
 var positive=len;var flat=0.0;
 if (h0<0.0&&h1>0.0)||(h1<0.0&&h0>0.0){let fraction=abs(h0)/abs(h1-h0);flat=select(len*(1.0-fraction),len*fraction,h0<0.0);positive=len-flat;}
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
// Exact shared analytic height profile: no local medium, no occupied noise
// field, no majorant/acceptance approximation. Both clamped exponential
// layers have the same actual RGB extinction and scattering coefficients.
fn fog_sparse_analytic_profile(f:FogParameters)->bool {
 let sigma=f.primary_extinction_falloff.rgb;let scattering=f.primary_scattering_g.rgb;
 return f.control_and_counts.y==0u&&max(f.second_layer_and_noise.y,0.0)==0.0&&
   all(sigma>=vec3f(0))&&all(sigma<=vec3f(FOG_ANALYTIC_INFINITY))&&
   all(scattering>=vec3f(0))&&all(scattering<=sigma)&&
   all(abs(f.height_range_and_flags.xzw)<=vec3f(FOG_ANALYTIC_INFINITY))&&
   abs(f.primary_extinction_falloff.w)<=FOG_ANALYTIC_INFINITY&&abs(f.second_layer_and_noise.x)<=FOG_ANALYTIC_INFINITY;
}
fn fog_sparse_escape_finite(d:vec3f,f:FogParameters)->bool {
 return d.y>0.0&&f.primary_extinction_falloff.w>0.0&&
    (f.second_layer_and_noise.x<=0.0||f.height_range_and_flags.w>0.0);
}
fn fog_sparse_escape_column_layer(y:f32,dy:f32,base:f32,k:f32)->f32 {
 return max(base-y,0.0)/dy+exp(-k*max(y-base,0.0))/(k*dy);
}
struct FogSparseColumn{value:f32,valid:bool,infinite:bool}
fn fog_sparse_analytic_column(origin:vec3f,d:vec3f,distance:f32,escape:bool,f:FogParameters)->FogSparseColumn {
 if !(dot(d,d)>0.99&&dot(d,d)<1.01)||!all(abs(origin)<=vec3f(FOG_ANALYTIC_INFINITY)){return FogSparseColumn(0.0,false,false);}
 if !escape&&!(distance>=0.0&&distance<FOG_ANALYTIC_INFINITY){return FogSparseColumn(0.0,false,false);}
 if !fog_is_enabled(f){return FogSparseColumn(0.0,true,false);}
 if !fog_sparse_analytic_profile(f){return FogSparseColumn(0.0,false,false);}
 if escape&&!fog_sparse_escape_finite(d,f){return FogSparseColumn(FOG_ANALYTIC_INFINITY,true,true);}
 var value=0.0;
 if escape{
   value=fog_sparse_escape_column_layer(origin.y,d.y,f.height_range_and_flags.x,f.primary_extinction_falloff.w);
   if f.second_layer_and_noise.x>0.0{value+=f.second_layer_and_noise.x*fog_sparse_escape_column_layer(origin.y,d.y,f.height_range_and_flags.z,f.height_range_and_flags.w);}
 }else{
   if !(distance>=0.0&&distance<FOG_ANALYTIC_INFINITY){return FogSparseColumn(0.0,false,false);}
   value=fog_world_primary_base_integral(origin,d,0.0,distance,f);
 }
 return FogSparseColumn(value,value>=0.0&&value<FOG_ANALYTIC_INFINITY,false);
}
fn fog_sparse_analytic_transmittance(origin:vec3f,d:vec3f,distance:f32,escape:bool,f:FogParameters)->vec4f {
 let column=fog_sparse_analytic_column(origin,d,distance,escape,f);if !column.valid{return vec4f(0);}
 if !fog_is_enabled(f){return vec4f(1.0);}
 let sigma=f.primary_extinction_falloff.rgb;
 if column.infinite{return vec4f(select(vec3f(0),vec3f(1),sigma==vec3f(0)),1);}
 return vec4f(exp(-sigma*column.value),1);
}

fn fog_light_analytic_transmittance(origin:vec3f,d:vec3f,distance:f32,escape:bool,f:FogParameters)->vec4f {
 return fog_sparse_analytic_transmittance(origin,d,distance,escape,f);
}
// Existing atmospheric solar irradiance already owns Air and horizon.
fn fog_light_solar_transmittance(origin:vec3f,d:vec3f,f:FogParameters)->vec4f {
 return fog_light_analytic_transmittance(origin,d,0.0,true,f);
}
`;

/** Optional finite source Air transport. Compose after the existing
 * ATMOSPHERE_RUNTIME_WGSL and FOG_ANALYTIC_EXTINCTION_WGSL.
 * No new bindings; current actual parameters, transmittance LUT and sampler.
 * Geometry visibility remains a separate source owner. */
export const FOG_LIGHT_AIR_TRANSMITTANCE_WGSL=/* wgsl */ `
fn fog_light_air_transmittance(origin:vec3f,d:vec3f,distance:f32,env:PhysicalEnvironmentParameters,
 trans:texture_2d<f32>,s:sampler)->vec4f{
 if !(distance>=0.0&&distance<FOG_ANALYTIC_INFINITY)||!(dot(d,d)>0.99&&dot(d,d)<1.01)||!all(abs(origin)<=vec3f(FOG_ANALYTIC_INFINITY)){return vec4f(0.0);}
 if distance==0.0||env.aerial_disabled!=0u||env.diagnostic_mode!=0u{return vec4f(1.0);}
 if !(env.world_to_unit>0.0&&env.bottom_radius>0.0&&env.top_radius>env.bottom_radius){return vec4f(0.0);}
 let o=atmosphere_world_to_planet_radius(origin,env.world_to_unit,env.bottom_radius);
 let dist=distance*env.world_to_unit;
 if !(dist>=0.0&&dist<FOG_ANALYTIC_INFINITY){return vec4f(0.0);}
 if dist<=1.0e-5{return vec4f(1.0);}
 // Clip actual finite segment to real atmosphere shell.
 let r=length(o);let c=(r-env.top_radius)*(r+env.top_radius);let b=dot(o,d);
 let disc=b*b-c;if disc<0.0{return vec4f(1.0);}
 let root=sqrt(max(disc,0.0));
 let q=-b-select(-root,root,b>=0.0);
 let other=select(-b,c/q,abs(q)>1.0e-20);
 let lo=max(0.0,min(q,other));let hi=min(dist,max(q,other));
 if hi<=lo{return vec4f(1.0);}
 let a=o+d*lo;let z=o+d*hi;let middle=o+d*clamp(-b,lo,hi);
 // World scenes use actual Air profile clamped to sea level. Where the
 // LUT shell does not cover a below-grade finite scene segment, use its
 // own physical extinction quadrature (same sample count as LUT ratio
 // grazing guard). Geometry/planet shadow is not inferred for local lights.
 var T=vec3f(1.0);
 if min(length(a),min(length(z),length(middle)))<env.bottom_radius{
   let ds=(hi-lo)/8.0;var tau=vec3f(0.0);
   for(var i=0u;i<8u;i++){
     let x=o+d*(lo+(f32(i)+.5)*ds);
     tau+=atmosphere_sample_medium(max(length(x)-env.bottom_radius,0.0),env).extinction*ds;
   }
   if !all(tau>=vec3f(0.0))||!all(tau<=vec3f(FOG_ANALYTIC_INFINITY)){return vec4f(0.0);}
   T=exp(-tau);
 }else{T=atmosphere_transmittance_between(a,z,env,trans,s);}
 if !all(T>=vec3f(0.0))||!all(T<=vec3f(1.0)){return vec4f(0.0);}
 return vec4f(T,1.0);
}
fn fog_light_source_transmittance(origin:vec3f,d:vec3f,distance:f32,f:FogParameters,env:PhysicalEnvironmentParameters,
 trans:texture_2d<f32>,s:sampler)->vec4f{
 let gas=fog_light_analytic_transmittance(origin,d,distance,false,f);
 if gas.w==0.0{return gas;}
 let air=fog_light_air_transmittance(origin,d,distance,env,trans,s);
 return vec4f(gas.rgb*air.rgb,gas.w*air.w);
}
`;
