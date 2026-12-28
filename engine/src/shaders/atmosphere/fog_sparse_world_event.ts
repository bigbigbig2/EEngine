/** Sparse physical world-medium event sampler for the common RR graph.
 * Requires FOG_WORLD_DENSITY_WGSL and its actual source dependencies.
 * No froxel/source-angle approximation. This first exact event measure
 * is grey extinction (Bistro); RGB scattering weights remain full RGB.
 * RGB extinction must use a separately qualified spectral estimator. */
export const FOG_SPARSE_WORLD_EVENT_WGSL=/* wgsl */`
const FOG_EVENT_INFINITY:f32=3.402823466e38;
const FOG_EVENT_MARGIN:f32=1.0000152587890625;
const FOG_EVENT_NULL_LIMIT:u32=64u;
struct FogSparseCandidate{t:f32,valid:bool}
struct FogSparseEvent{position:vec3f,t:f32,scattering:vec3f,sigmaT:f32,kind:u32,attempts:u32,channel:u32}
struct FogSparsePhase{direction:vec3f,weight:vec3f,pdf:f32,valid:bool}
fn fog_sparse_hash(x:u32)->u32{var v=x;v^=v>>16u;v*=0x7feb352du;v^=v>>15u;v*=0x846ca68bu;return v^(v>>16u);}
fn fog_sparse_bits(seed:ptr<function,u32>)->u32{*seed+=0x9e3779b9u;return fog_sparse_hash(*seed);}
fn fog_sparse_rand(seed:ptr<function,u32>)->f32{return (f32(fog_sparse_bits(seed)>>9u)+0.5)*1.1920928955078125e-7;}
fn fog_sparse_exponential(seed:ptr<function,u32>)->f32{return -log(fog_sparse_rand(seed));}
fn fog_sparse_none()->FogSparseCandidate{return FogSparseCandidate(FOG_EVENT_INFINITY,true);}
fn fog_sparse_unknown()->FogSparseCandidate{return FogSparseCandidate(FOG_EVENT_INFINITY,false);}
fn fog_sparse_advance(t:f32,dt:f32,limit:f32,escape:bool)->FogSparseCandidate{
 if !(dt>=0.0){return fog_sparse_unknown();}
 if dt>=limit-t{if escape{return fog_sparse_unknown();}return fog_sparse_none();}
 let result=t+dt;if !(result>t&&result<limit){return fog_sparse_unknown();}
 return FogSparseCandidate(result,true);
}
fn fog_sparse_log1p(x:f32)->f32{
 if abs(x)<0.001{return x*(1.0-x*0.5+x*x/3.0-x*x*x*0.25);}
 return log(1.0+x);
}
fn fog_sparse_one_minus_exp(x:f32)->f32{
 if x<0.001{return x*(1.0-x*0.5+x*x/6.0-x*x*x/24.0);}return 1.0-exp(-x);
}
fn fog_sparse_log1p_exp(x:f32)->f32{
 if x>16.0{return x+fog_sparse_log1p(exp(-x));}return fog_sparse_log1p(exp(x));
}
// Draw the next event of one analytic clamped exponential height layer.
// Its Poisson intensity is coeff * exp(-k*max(y-base,0)). Superposition
// with the other layer/actual local volumes handles all source support.
fn fog_sparse_layer_event(y:f32,dy:f32,start:f32,limit:f32,base:f32,kIn:f32,coeff:f32,escape:bool,seed:ptr<function,u32>)->FogSparseCandidate{
 if !(coeff>0.0){return fog_sparse_none();}
 var t=start;var remaining=fog_sparse_exponential(seed)/coeff;let k=max(kIn,0.0);
 if !(remaining>0.0){return fog_sparse_unknown();}
 if k==0.0{return fog_sparse_advance(t,remaining,limit,escape);}
 var height=y+dy*t-base;
 if dy==0.0{
   let den=exp(-k*max(height,0.0));
   if den==0.0{if escape{return fog_sparse_unknown();}return fog_sparse_none();}
   return fog_sparse_advance(t,remaining/den,limit,escape);
 }
 if height<=0.0{
   if dy<0.0{return fog_sparse_advance(t,remaining,limit,escape);}
   let toBase=-height/dy;
   if remaining<=toBase{return fog_sparse_advance(t,remaining,limit,escape);}
   if toBase>=limit-t{return fog_sparse_none();}
   remaining-=toBase;t+=toBase;height=0.0;
 }
 if dy>0.0{
   let rate=k*dy;let den=exp(-k*height);
   if den==0.0{return fog_sparse_none();}
   let infinity=den/rate;if remaining>=infinity{return fog_sparse_none();}
   let x=remaining/infinity;
   if !(x>0.0&&x<1.0){return fog_sparse_unknown();}
   return fog_sparse_advance(t,-fog_sparse_log1p(-x)/rate,limit,escape);
 }
 let rate=-k*dy;let toBase=height/(-dy);
 let before=fog_sparse_one_minus_exp(k*height)/rate;
 if remaining<=before{
   let logX=log(remaining)+log(rate)+k*height;
   return fog_sparse_advance(t,fog_sparse_log1p_exp(logX)/rate,limit,escape);
 }
 if toBase>=limit-t{return fog_sparse_none();}
 remaining-=before;t+=toBase;
 return fog_sparse_advance(t,remaining,limit,escape);
}
fn fog_sparse_local_event(interval:FogWorldInterval,start:f32,rate:f32,escape:bool,seed:ptr<function,u32>)->FogSparseCandidate{
 if !interval.valid||!(rate>0.0)||start>=interval.hi{return fog_sparse_none();}
 let a=max(interval.lo,start);let dt=fog_sparse_exponential(seed)/rate;
 return fog_sparse_advance(a,dt,interval.hi,escape&&interval.hi==FOG_EVENT_INFINITY);
}
// RGB hero channel 0..2 selects an actual authored coefficient; 3 retains
// the original true gray scalar process with full RGB scattering.
fn fog_sparse_component(v:vec3f,channel:u32)->f32{
 if channel==4u{return max(v.x,max(v.y,v.z));} // actual full-RGB mixture event normalization
 return v[select(channel,0u,channel>=3u)];
}
fn fog_sparse_mask(channel:u32)->vec3f{return select(select(vec3f(0),vec3f(1),vec3u(0,1,2)==vec3u(channel)),vec3f(1),channel>=3u);}
fn fog_sparse_masked(v:vec3f,channel:u32)->vec3f{return select(vec3f(0),v,fog_sparse_mask(channel)>vec3f(0));}
fn fog_sparse_hero_channel(key:f32)->u32{if key==4.0{return 4u;}return select(3u,u32(key)-1u,key>=1.0&&key<=3.0); }
fn fog_sparse_profile_gray(f:FogParameters,volumes:ptr<storage,array<FogLocalVolume>,read>)->bool{
 if f.control_and_counts.y>arrayLength(volumes)||!all(f.primary_extinction_falloff.rgb==vec3f(f.primary_extinction_falloff.r)){return false;}
 for(var i=0u;i<f.control_and_counts.y;i++){let v=(*volumes)[i];if !all(v.extinction_density.rgb==vec3f(v.extinction_density.r)){return false;}}
 return true;
}
fn fog_sparse_rgb_mix_eligible(f:FogParameters)->bool {
 if !fog_is_enabled(f)||!fog_sparse_analytic_profile(f){return false;}
 let sigma=f.primary_extinction_falloff.rgb;let hi=max(sigma.x,max(sigma.y,sigma.z));let lo=min(sigma.x,min(sigma.y,sigma.z));
 // This is an admissible variance/support choice, not an extinction clamp.
 // Positive equal-gray retains its existing analog path without a new RNG.
 return hi>lo&&lo>=hi*0.5&&lo>0.0;
}
// Marginalize the actually uniform channel proposal J. The common exp(-minσ H)
// cancels exactly, so even very long (but finite) flights do not underflow
// all three terms. Event ratio uses max actual coefficient because the existing
// phase/NEE divide by the event's actual max extinction at this same position.
fn fog_sparse_rgb_mix_ratio(origin:vec3f,d:vec3f,distance:f32,escape:bool,event:bool,f:FogParameters)->vec4f {
 if !fog_sparse_rgb_mix_eligible(f){return vec4f(0);}
 let column=fog_sparse_analytic_column(origin,d,distance,escape,f);if !column.valid||column.infinite{return vec4f(0);}
 let sigma=f.primary_extinction_falloff.rgb;let hi=max(sigma.x,max(sigma.y,sigma.z));let lo=min(sigma.x,min(sigma.y,sigma.z));
 let relative=exp(-(sigma-vec3f(lo))*column.value);
 // Scale sigma by hi first: identical event ratio avoids underflow of the
 // denominator even with small positive authored coefficients.
 let denominator=dot(relative*select(vec3f(1),sigma/hi,event),vec3f(0.3333333333333333));
 if !(denominator>0.0&&denominator<=1.000001){return vec4f(0);}
 let ratio=relative/denominator;
 return vec4f(ratio,f32(all(ratio>=vec3f(0))&&all(ratio<=vec3f(FOG_EVENT_INFINITY))));
}
fn fog_sparse_analytic_event_channel(origin:vec3f,d:vec3f,distance:f32,escape:bool,f:FogParameters,seed:ptr<function,u32>,channel:u32)->FogSparseEvent {
 let unknown=FogSparseEvent(origin,0.0,vec3f(0),0.0,2u,0u,channel);
 let limit=select(distance,FOG_EVENT_INFINITY,escape);let sigma=f.primary_extinction_falloff.rgb;
 if !fog_sparse_analytic_profile(f)||channel>3u||(channel==3u&&!all(sigma==vec3f(sigma.r)))||
    !(limit>0.0&&dot(d,d)>0.99&&dot(d,d)<1.01)||!all(abs(origin)<=vec3f(FOG_EVENT_INFINITY)){return unknown;}
 if !fog_is_enabled(f){return FogSparseEvent(origin,limit,vec3f(0),0,0u,0u,channel);}
 let rate=fog_sparse_component(sigma,channel);
 let a=fog_sparse_layer_event(origin.y,d.y,0.0,limit,f.height_range_and_flags.x,f.primary_extinction_falloff.w,rate,escape,seed);
 let b=fog_sparse_layer_event(origin.y,d.y,0.0,limit,f.height_range_and_flags.z,f.height_range_and_flags.w,rate*max(f.second_layer_and_noise.x,0.0),escape,seed);
 if !a.valid||!b.valid{return unknown;}let t=min(a.t,b.t);
 if t==FOG_EVENT_INFINITY{return FogSparseEvent(origin,limit,vec3f(0),0.0,0u,1u,channel);}
 let p=origin+d*t;let height=fog_world_height_base(p,f);let ext=sigma*height;let scattering=f.primary_scattering_g.rgb*height;
 let selected=fog_sparse_component(ext,channel);
 if !(selected>0.0&&selected<=FOG_EVENT_INFINITY)||!all(scattering>=vec3f(0))||!all(scattering<=ext)||!all(ext<=vec3f(FOG_EVENT_INFINITY)){return unknown;}
 return FogSparseEvent(p,t,fog_sparse_masked(scattering,channel),selected,1u,1u,channel);
}
struct FogSparseMixedFlight{event:FogSparseEvent,proposal:u32}
// Authored fog emission is j=σ_t.rgb*color. A mixed event uses max σ_t
// as the normalization for ALL volume source terms; scattering terms already
// divide by event.sigmaT, whereas constant emissive color needs this factor.
fn fog_sparse_event_emissive_scale(event:FogSparseEvent,f:FogParameters)->vec3f {
 if event.channel!=4u{return vec3f(1);}
 let sigma=f.primary_extinction_falloff.rgb;let hi=max(sigma.x,max(sigma.y,sigma.z));
 if !(hi>0.0)||!fog_sparse_analytic_profile(f){return vec3f(0);}
 return sigma/hi;
}
fn fog_sparse_rgb_mix_event(origin:vec3f,d:vec3f,distance:f32,escape:bool,f:FogParameters,seed:ptr<function,u32>)->FogSparseMixedFlight {
 let unknown=FogSparseEvent(origin,0.0,vec3f(0),0.0,2u,0u,4u);
 if !fog_sparse_rgb_mix_eligible(f){return FogSparseMixedFlight(unknown,4u);}
 let pick=fog_sparse_pick(seed,3u);if pick.y!=1u{return FogSparseMixedFlight(unknown,4u);}
 let q=fog_sparse_analytic_event_channel(origin,d,distance,escape,f,seed,pick.x);
 if q.kind==2u{return FogSparseMixedFlight(unknown,4u);}
 if q.kind==0u{return FogSparseMixedFlight(FogSparseEvent(origin,q.t,vec3f(0),0.0,0u,q.attempts,4u),pick.x);}
 let height=fog_world_height_base(q.position,f);let ext=f.primary_extinction_falloff.rgb*height;let scattering=f.primary_scattering_g.rgb*height;
 let m=fog_sparse_component(ext,4u);
 if !(m>0.0&&m<=FOG_EVENT_INFINITY)||!all(scattering>=vec3f(0))||!all(scattering<=ext){return FogSparseMixedFlight(unknown,4u);}
 return FogSparseMixedFlight(FogSparseEvent(q.position,q.t,scattering,m,1u,q.attempts,4u),pick.x);
}
// kind: 0 = actual sampled no gas event before world hit/escape,
// 1 = actual extinction event with full physical RGB scattering,
// 2 = unqualified. Zero scattering is a true absorbed event, not missing.
fn fog_sparse_world_event_channel(origin:vec3f,d:vec3f,distance:f32,escape:bool,f:FogParameters,volumes:ptr<storage,array<FogLocalVolume>,read>,wind:GlobalWindParameters,gust:texture_2d<f32>,gustSampler:sampler,seed:ptr<function,u32>,channel:u32)->FogSparseEvent{
 let unknown=FogSparseEvent(origin,0.0,vec3f(0),0.0,2u,0u,channel);
 let limit=select(distance,FOG_EVENT_INFINITY,escape);
 if !(limit>0.0&&dot(d,d)>0.99&&dot(d,d)<1.01)||f.control_and_counts.y>arrayLength(volumes){return unknown;}
 if !fog_is_enabled(f){return FogSparseEvent(origin,limit,vec3f(0),0,0u,0u,channel);}
 let primary=f.primary_extinction_falloff.rgb;
 if channel>3u||!all(primary>=vec3f(0))||(channel==3u&&!all(primary==vec3f(primary.r))){return unknown;}
 if fog_sparse_analytic_profile(f){return fog_sparse_analytic_event_channel(origin,d,distance,escape,f,seed,channel);}
 for(var i=0u;i<f.control_and_counts.y;i++){
  let v=(*volumes)[i];if !all(v.extinction_density.rgb>=vec3f(0))||!(v.extinction_density.w>=0.0)||(channel==3u&&!all(v.extinction_density.rgb==vec3f(v.extinction_density.r))){return unknown;}
 }
 let amp=1.0+1.2*max(f.second_layer_and_noise.y,0.0);
 let primaryRate=fog_sparse_component(primary,channel)*amp*FOG_EVENT_MARGIN;
 var start=0.0;
 for(var attempt=0u;attempt<FOG_EVENT_NULL_LIMIT;attempt++){
   var candidate=fog_sparse_layer_event(origin.y,d.y,start,limit,f.height_range_and_flags.x,f.primary_extinction_falloff.w,primaryRate,escape,seed);
   let q1=fog_sparse_layer_event(origin.y,d.y,start,limit,f.height_range_and_flags.z,f.height_range_and_flags.w,primaryRate*max(f.second_layer_and_noise.x,0.0),escape,seed);
   if !candidate.valid||!q1.valid{return unknown;}
   if q1.t<candidate.t{candidate=q1;}
   for(var i=0u;i<f.control_and_counts.y;i++){
    let v=(*volumes)[i];let interval=fog_world_local_clip(origin,d,limit,v,false);
    let q=fog_sparse_local_event(interval,start,fog_sparse_component(v.extinction_density.rgb,channel)*v.extinction_density.w*FOG_EVENT_MARGIN,escape,seed);
    if !q.valid{return unknown;}if q.t<candidate.t{candidate=q;}
   }
   if candidate.t==FOG_EVENT_INFINITY{return FogSparseEvent(origin,limit,vec3f(0),0.0,0u,attempt+1u,channel);}
   let p=origin+d*candidate.t;
   let field=fog_world_density(p,f,volumes,wind,gust,gustSampler);if !field.valid||(channel==3u&&!all(field.extinction==vec3f(field.extinction.r))){return unknown;}
   let extinction=fog_sparse_component(field.extinction,channel);
   var majorant=primaryRate*fog_world_height_base(p,f);
   for(var i=0u;i<f.control_and_counts.y;i++){
    let v=(*volumes)[i];let interval=fog_world_local_clip(origin,d,limit,v,false);
    if interval.valid&&candidate.t>=interval.lo&&candidate.t<=interval.hi{majorant+=fog_sparse_component(v.extinction_density.rgb,channel)*v.extinction_density.w*FOG_EVENT_MARGIN;}
   }
   // The analytic Poisson majorant and actual shared source must agree.
   // Do not clamp an invalid acceptance probability or hide stale density.
   if !(majorant>0.0&&extinction>=0.0&&extinction<=majorant){return unknown;}
   if fog_sparse_rand(seed)<extinction/majorant{
     if !(extinction>0.0)||any(field.scattering>field.extinction){return unknown;}
     return FogSparseEvent(p,candidate.t,fog_sparse_masked(field.scattering,channel),extinction,1u,attempt+1u,channel);
   }
   start=candidate.t;
 }
 return unknown; // service envelope exceeded, never silently truncate
}
// Historical gray caller remains identical and fails closed if misused.
fn fog_sparse_world_event(origin:vec3f,d:vec3f,distance:f32,escape:bool,f:FogParameters,volumes:ptr<storage,array<FogLocalVolume>,read>,wind:GlobalWindParameters,gust:texture_2d<f32>,gustSampler:sampler,seed:ptr<function,u32>)->FogSparseEvent{
 return fog_sparse_world_event_channel(origin,d,distance,escape,f,volumes,wind,gust,gustSampler,seed,3u);
}
fn fog_sparse_basis(n:vec3f)->mat3x3f{
 let a=select(vec3f(0,0,1),vec3f(0,1,0),abs(n.z)>0.99);let x=normalize(cross(a,n));return mat3x3f(x,cross(n,x),n);
}
fn fog_sparse_pick(seed:ptr<function,u32>,n:u32)->vec2u{
 if n==0u{return vec2u(0);}
 let threshold=(0u-n)%n;
 for(var attempt=0u;attempt<4u;attempt++){let x=fog_sparse_bits(seed);if x>=threshold{return vec2u(x%n,1u);}}
 return vec2u(0);
}
// The actual persistent channel contract. Initial chromatic selection gets
// inverse 1/(1/3) once. Later uses are conditional probability 1 and mask
// only. The ordinary gray path never consumes a channel RNG draw.
struct FogSparseHero{channel:u32,key:f32,scale:vec3f,valid:bool}
fn fog_sparse_hero_step(key:f32,chromatic:bool,seed:ptr<function,u32>)->FogSparseHero{
 if key!=0.0&&key!=1.0&&key!=2.0&&key!=3.0{return FogSparseHero(3u,0.0,vec3f(0),false);}
 let hero=fog_sparse_hero_channel(key);
 if hero<3u{return FogSparseHero(hero,key,fog_sparse_mask(hero),true);}
 if !chromatic{return FogSparseHero(3u,0.0,vec3f(1),true);}
 let pick=fog_sparse_pick(seed,3u);if pick.y!=1u{return FogSparseHero(3u,0.0,vec3f(0),false);}
 return FogSparseHero(pick.x,f32(pick.x+1u),3.0*fog_sparse_mask(pick.x),true);
}
// Volume phase sampling. All positive constituent phases have uniform
// discrete proposal support; evaluates the identical combined PDF and
// actual RGB sigma_s HG coefficient. No scattering-weighted mean g.
fn fog_sparse_phase(event:FogSparseEvent,incoming:vec3f,f:FogParameters,volumes:ptr<storage,array<FogLocalVolume>,read>,wind:GlobalWindParameters,gust:texture_2d<f32>,gustSampler:sampler,seed:ptr<function,u32>)->FogSparsePhase{
 let empty=FogSparsePhase(vec3f(0,0,1),vec3f(0),0.0,true);
 if event.kind!=1u||event.sigmaT<=0.0{return FogSparsePhase(vec3f(0),vec3f(0),0.0,false);}
 let field=fog_world_density(event.position,f,volumes,wind,gust,gustSampler);if !field.valid||fog_sparse_component(field.extinction,event.channel)!=event.sigmaT||!all(fog_sparse_masked(field.scattering,event.channel)==event.scattering){return FogSparsePhase(vec3f(0),vec3f(0),0.0,false);}
 let primary=any(fog_sparse_masked(field.primary,event.channel)>vec3f(0));if primary&&!(abs(f.primary_scattering_g.w)<1.0){return FogSparsePhase(vec3f(0),vec3f(0),0.0,false);}var count=u32(primary);
 for(var i=0u;i<f.control_and_counts.y;i++){let v=(*volumes)[i];if any(fog_sparse_masked(v.scattering_g.rgb*fog_eval_local_volume(event.position,v),event.channel)>vec3f(0)){if !(abs(v.scattering_g.w)<1.0){return FogSparsePhase(vec3f(0),vec3f(0),0.0,false);}count+=1u;}}
 if count==0u{return empty;}
 let pick=fog_sparse_pick(seed,count);if pick.y!=1u{return FogSparsePhase(vec3f(0),vec3f(0),0.0,false);}
 var g=f.primary_scattering_g.w;var index=u32(primary);
 if !(primary&&pick.x==0u){
   for(var i=0u;i<f.control_and_counts.y;i++){
    let v=(*volumes)[i];if any(fog_sparse_masked(v.scattering_g.rgb*fog_eval_local_volume(event.position,v),event.channel)>vec3f(0)){if index==pick.x{g=v.scattering_g.w;break;}index+=1u;}
   }
 }
 if !(abs(g)<1.0){return FogSparsePhase(vec3f(0),vec3f(0),0.0,false);}
 let a=2.0*fog_sparse_rand(seed)-1.0;let den=1.0+g*a;
 // Algebraically equivalent HG inverse CDF, stable all the way to g=0.
 let cosTheta=clamp((a+0.5*g*(a*a+3.0)+g*g*a+0.5*g*g*g*(a*a-1.0))/(den*den),-1.0,1.0);
 let phi=6.283185307179586*fog_sparse_rand(seed);let sine=sqrt(max(0.0,1.0-cosTheta*cosTheta));
 let l=normalize(fog_sparse_basis(incoming)*vec3f(sine*cos(phi),sine*sin(phi),cosTheta));
 let actualCos=dot(incoming,l);var pdf=0.0;var coeff=vec3f(0);
 if primary{let p=fog_hg_phase(f.primary_scattering_g.w,actualCos);pdf+=p;coeff+=fog_sparse_masked(field.primary,event.channel)*p;}
 for(var i=0u;i<f.control_and_counts.y;i++){
   let v=(*volumes)[i];let s=fog_sparse_masked(v.scattering_g.rgb*fog_eval_local_volume(event.position,v),event.channel);
   if any(s>vec3f(0)){let p=fog_hg_phase(v.scattering_g.w,actualCos);pdf+=p;coeff+=s*p;}
 }
 pdf/=f32(count);if !(pdf>0.0){return FogSparsePhase(vec3f(0),vec3f(0),0.0,false);}
 let weight=coeff/(pdf*event.sigmaT);
 return FogSparsePhase(l,weight,pdf,all(weight>=vec3f(0))&&all(weight<=vec3f(3.402823466e38)));
}
// Per-volume-vertex NEE response (already divided by sampled extinction
// event density). The source's own proposal, T and actual visibility are
// multiplied by the shared existing light source generator.
fn fog_sparse_phase_weight(event:FogSparseEvent,actualCos:f32,f:FogParameters,volumes:ptr<storage,array<FogLocalVolume>,read>,wind:GlobalWindParameters,gust:texture_2d<f32>,gustSampler:sampler)->vec4f{
 if event.kind!=1u||!(event.sigmaT>0.0){return vec4f(0);}
 let field=fog_world_density(event.position,f,volumes,wind,gust,gustSampler);if !field.valid||fog_sparse_component(field.extinction,event.channel)!=event.sigmaT||!all(fog_sparse_masked(field.scattering,event.channel)==event.scattering){return vec4f(0);}
 if any(fog_sparse_masked(field.primary,event.channel)>vec3f(0))&&!(abs(f.primary_scattering_g.w)<1.0){return vec4f(0);}
 for(var i=0u;i<f.control_and_counts.y;i++){let v=(*volumes)[i];if any(fog_sparse_masked(v.scattering_g.rgb*fog_eval_local_volume(event.position,v),event.channel)>vec3f(0))&&!(abs(v.scattering_g.w)<1.0){return vec4f(0);}}
 var coeff=fog_sparse_masked(field.primary,event.channel)*fog_hg_phase(f.primary_scattering_g.w,actualCos);
 for(var i=0u;i<f.control_and_counts.y;i++){let v=(*volumes)[i];let s=fog_sparse_masked(v.scattering_g.rgb*fog_eval_local_volume(event.position,v),event.channel);coeff+=s*fog_hg_phase(v.scattering_g.w,actualCos);}
 let rgb=coeff/event.sigmaT;
 return vec4f(rgb,f32(all(rgb>=vec3f(0))&&all(rgb<=vec3f(3.402823466e38))));
}

// Actual authored solar phase/tint applies only to a sampled Sun source.
// All other local/celestial/phase-continuation PDFs use genuine HG.
fn fog_sparse_solar_weight(event:FogSparseEvent,actualCos:f32,f:FogParameters,volumes:ptr<storage,array<FogLocalVolume>,read>,wind:GlobalWindParameters,gust:texture_2d<f32>,gustSampler:sampler)->vec4f{
 if event.kind!=1u||!(event.sigmaT>0.0){return vec4f(0);}
 let field=fog_world_density(event.position,f,volumes,wind,gust,gustSampler);
 if !field.valid||fog_sparse_component(field.extinction,event.channel)!=event.sigmaT||!all(fog_sparse_masked(field.scattering,event.channel)==event.scattering){return vec4f(0);}
 let exponent=f.inscatter_exp_and_filter.x;
 var coeff=fog_sparse_masked(field.primary,event.channel)*fog_solar_phase(actualCos,f.primary_scattering_g.w,exponent,false);
 for(var i=0u;i<f.control_and_counts.y;i++){
   let v=(*volumes)[i];let s=fog_sparse_masked(v.scattering_g.rgb*fog_eval_local_volume(event.position,v),event.channel);
   coeff+=s*fog_solar_phase(actualCos,v.scattering_g.w,exponent,false);
 }
 let rgb=coeff*f.inscatter_color_and_max_opacity.rgb/event.sigmaT;
 return vec4f(rgb,f32(all(rgb>=vec3f(0))&&all(rgb<=vec3f(3.402823466e38))));
}
`;
