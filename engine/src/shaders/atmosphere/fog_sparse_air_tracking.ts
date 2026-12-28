/** Actual finite conditional Air transfer for the existing fixed physical
 * atmospheric source. No aggregate composition with gas. Extinction majorant
 * follows actual source density factors <=1 (Rayleigh/Mie/ozone). */
export const FOG_SPARSE_AIR_TRACKING_WGSL=/* wgsl */`
struct SparseAirRatio{total:vec3f,prefix:vec3f,valid:bool}
struct SparseAirFlight{source:vec3f,transmittance:vec3f,valid:bool}
fn sparse_air_majorant(env:PhysicalEnvironmentParameters)->f32{
 if env.aerial_disabled!=0u||env.diagnostic_mode!=0u{return 0.0;}
 if !(env.world_to_unit>0.0&&env.rayleigh_density_exp_scale>=0.0&&env.mie_density_exp_scale>=0.0)||
    any(env.rayleigh_scattering<vec3f(0))||any(env.mie_extinction<vec3f(0))||any(env.absorption_extinction<vec3f(0)){return -1.0;}
 let k=max(env.rayleigh_scattering+env.mie_extinction+env.absorption_extinction,vec3f(1.0e-7))*env.world_to_unit;
 return max(k.x,max(k.y,k.z))*FOG_EVENT_MARGIN;
}
fn sparse_air_sigma(p:vec3f,env:PhysicalEnvironmentParameters)->vec3f{
 let planet=atmosphere_world_to_planet_radius(p,env.world_to_unit,env.bottom_radius);
 let radius=length(planet);if radius>env.top_radius{return vec3f(0);}
 let h=atmosphere_clamp_radius(radius,env.bottom_radius,env.top_radius)-env.bottom_radius;
 return atmosphere_sample_medium(h,env).extinction*env.world_to_unit;
}
// Unbiased simultaneous vector ratio tracking. A single Poisson sequence
// gives both total T(D) and independently chosen prefix T(U); each event
// multiplies channel weight by 1-sigma_t[channel]/M. Capacity never truncates.
fn sparse_air_ratio(origin:vec3f,d:vec3f,distance:f32,prefix:f32,env:PhysicalEnvironmentParameters,seed:ptr<function,u32>)->SparseAirRatio{
 let bad=SparseAirRatio(vec3f(0),vec3f(0),false);
 let m=sparse_air_majorant(env);
 if !(m>=0.0&&distance>=0.0&&distance<=FOG_EVENT_INFINITY&&prefix>=0.0&&prefix<=distance){return bad;}
 if m==0.0||distance==0.0{return SparseAirRatio(vec3f(1),vec3f(1),true);}
 var x=0.0;var t=vec3f(1);var u=vec3f(1);
 for(var i=0u;i<FOG_EVENT_NULL_LIMIT;i++){
   let dt=fog_sparse_exponential(seed)/m;if !(dt>0.0){return bad;}
   if dt>=distance-x{return SparseAirRatio(t,u,true);}
   let nx=x+dt;if !(nx>x&&nx<distance){return bad;}x=nx;
   let sigma=sparse_air_sigma(origin+d*x,env);
   if !all(sigma>=vec3f(0))||!all(sigma<=vec3f(m)){return bad;}
   let w=vec3f(1)-sigma/m;t*=w;if x<prefix{u*=w;}
 }
 return bad;
}
fn sparse_air_flight_at(origin:vec3f,d:vec3f,distance:f32,u:f32,env:PhysicalEnvironmentParameters,trans:texture_2d<f32>,multi:texture_2d<f32>,s:sampler,seed:ptr<function,u32>)->SparseAirFlight{
 let bad=SparseAirFlight(vec3f(0),vec3f(0),false);
 if env.aerial_disabled!=0u||env.diagnostic_mode!=0u||distance==0.0{return SparseAirFlight(vec3f(0),vec3f(1),true);}
 if !(distance>0.0&&distance<=FOG_EVENT_INFINITY){return bad;}
 if !(u>=0.0&&u<=distance){return bad;}
 let q=sparse_air_ratio(origin,d,distance,u,env,seed);if !q.valid{return bad;}
 let field=atmosphere_world_segment_field(origin+d*u,d,env,trans,multi,s);
 let value=field.source*distance*q.prefix;
 if !field.valid||!all(value>=vec3f(0))||!all(value<=vec3f(FOG_EVENT_INFINITY)){return bad;}
 return SparseAirFlight(value,q.total,true);
}
fn sparse_air_flight(origin:vec3f,d:vec3f,distance:f32,env:PhysicalEnvironmentParameters,trans:texture_2d<f32>,multi:texture_2d<f32>,s:sampler,seed:ptr<function,u32>)->SparseAirFlight{
 if env.aerial_disabled!=0u||env.diagnostic_mode!=0u||distance==0.0{return SparseAirFlight(vec3f(0),vec3f(1),true);}
 if !(distance>0.0&&distance<=FOG_EVENT_INFINITY){return SparseAirFlight(vec3f(0),vec3f(0),false);}
 let u=fog_sparse_rand(seed)*distance;
 return sparse_air_flight_at(origin,d,distance,u,env,trans,multi,s,seed);
}
// For a finite flight under the RGB mixture proposal, the chance that U is
// reached is mean(T_gas(U)). Correct the Air source at THAT independent U;
// the endpoint transmittance is multiplied separately by the flight consumer.
fn sparse_air_flight_rgb_mix(origin:vec3f,d:vec3f,distance:f32,f:FogParameters,env:PhysicalEnvironmentParameters,trans:texture_2d<f32>,multi:texture_2d<f32>,s:sampler,seed:ptr<function,u32>)->SparseAirFlight{
 if env.aerial_disabled!=0u||env.diagnostic_mode!=0u||distance==0.0{return SparseAirFlight(vec3f(0),vec3f(1),true);}
 if !(distance>0.0&&distance<=FOG_EVENT_INFINITY){return SparseAirFlight(vec3f(0),vec3f(0),false);}
 let u=fog_sparse_rand(seed)*distance;
 let q=sparse_air_flight_at(origin,d,distance,u,env,trans,multi,s,seed);
 let ratio=fog_sparse_rgb_mix_ratio(origin,d,u,false,false,f);
 let source=q.source*ratio.rgb;
 return SparseAirFlight(source,q.transmittance,q.valid&&ratio.w==1.0&&all(source>=vec3f(0))&&all(source<=vec3f(FOG_EVENT_INFINITY)));
}

`;
