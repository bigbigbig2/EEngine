import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_OFFSETS, GPU_INSTANCE_RECORD_STRIDE } from "../../gpu/GpuInstanceAbi.js";

/** Actual raster-boundary optical transport. Core8 materializes physical
 * instance identity/geometry; no proxy exit, fake thickness or global ray
 * restart to recover the raster winner. The shared outgoing-radiance
 * callbacks belong to the consumer, not this geometry solver.
 */
export const GLASS_GEOMETRY_PATH_WGSL = /* wgsl */ `
const GLASS_NO_MEDIUM:u32=0xffffffffu;
const GLASS_BOUNDARY_BUDGET:u32=8u;
const GLASS_MEDIUM_CAPACITY:u32=4u;
const GLASS_INF:f32=1e6;
struct GlassMedium {
 ordinal:u32,eta:f32,sigma:vec3f,
}
struct GlassPathResult {
 radiance:vec3f, endpoint:vec3f, ordinal:u32, qualified:bool, sampled:bool, escaped:bool, reactive:bool,
}
struct GlassBoundary {
 candidate:RfrQueryResult, ownBoundaryKnown:bool,screenSupported:bool,
}
fn glass_done(value:vec3f,pos:vec3f,ordinal:u32,qualified:bool,sampled:bool,escaped:bool,reactive:bool)->GlassPathResult{
 return GlassPathResult(value,pos,ordinal,qualified,sampled,escaped,reactive);
}
fn glass_instance_reactive(ord:u32)->bool{
 if ord>=shi_core_cfg.counts.x{return true;}
 let f=shi_inst_flags(ord);
 let base=shi_core_cfg.offsets0.z+ord*${GPU_INSTANCE_RECORD_STRIDE/4}u;
 return (f&${GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.MotionNonIdentity}u)!=0u||
    (shi_core_meta[base+${GPU_INSTANCE_RECORD_OFFSETS.motion_flags/4}u]&${GPU_INSTANCE_FLAGS.MotionInvalid}u)!=0u;
}
fn glass_previous_position(p:vec3f,ord:u32)->vec3f{
 let base=shi_core_cfg.offsets0.z+ord*${GPU_INSTANCE_RECORD_STRIDE/4}u+${GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine/4}u;
 let a=bitcast<vec4f>(vec4u(shi_core_meta[base],shi_core_meta[base+1u],shi_core_meta[base+2u],shi_core_meta[base+3u]));
 let b=bitcast<vec4f>(vec4u(shi_core_meta[base+4u],shi_core_meta[base+5u],shi_core_meta[base+6u],shi_core_meta[base+7u]));
 let c=bitcast<vec4f>(vec4u(shi_core_meta[base+8u],shi_core_meta[base+9u],shi_core_meta[base+10u],shi_core_meta[base+11u]));
 return a.xyz*p.x+b.xyz*p.y+c.xyz*p.z+vec3f(a.w,b.w,c.w);
}
fn glass_origin(p:vec3f,gn:vec3f,dir:vec3f)->vec3f{
 let scale=max(1.0,max(abs(p.x),max(abs(p.y),abs(p.z))));
 return p+gn*select(-1.0,1.0,dot(gn,dir)>0.0)*max(5e-5,scale*4.768371582e-7);
}
fn glass_rand(seed:u32)->f32{return f32(wrf_hash32(seed)>>8u)*(1.0/16777216.0);}
fn glass_channel_eta(ior:f32,disp:f32,channel:u32)->f32{
 if channel>=3u{return ior;}
 return max(1.0,ior+(f32(channel)-1.0)*(ior-1.0)*disp/40.0);
}
fn glass_channel_weight(channel:u32)->vec3f{
 if channel>=3u{return vec3f(1.0);}
 var w=vec3f(0.0);w[channel]=3.0;return w;
}
fn glass_microfacet(n:vec3f,rough:f32,seed:u32)->vec3f{
 if rough==0.0{return n;}
 let alpha=max(rough*rough,1.0e-5);
 let xi=glass_rand(seed);let phi=6.28318530718*glass_rand(seed^0x829da4e5u);
 let rad=alpha*sqrt(xi/max(1.0-xi,1.0e-20));
 let up=select(vec3f(1.0,0.0,0.0),vec3f(0.0,0.0,1.0),abs(n.z)<0.99);
 let t=normalize(cross(up,n));let b=cross(n,t);
 return normalize(n+rad*(t*cos(phi)+b*sin(phi)));
}
fn glass_smith_g1(c:f32,a:f32)->f32{
 let x=abs(c);return 2.0*x/max(x+sqrt(a*a+(1.0-a*a)*x*x),1e-8);
}
fn glass_micro_weight(n:vec3f,m:vec3f,v:vec3f,l:vec3f,rough:f32)->f32{
 if rough==0.0{return 1.0;}
 let nv=dot(n,v);let vh=dot(v,m);let nh=dot(n,m);
 if nv<=0.0||vh<=0.0||nh<=0.0{return 0.0;}
 let a=max(rough*rough,1.0e-5);
 return glass_smith_g1(nv,a)*glass_smith_g1(dot(n,l),a)*vh/max(nv*nh,1.0e-8);
}
// Stackless conservative traversal of the actual complete heap TLAS. A
// positive means POSSIBLE foreign geometry, never a fabricated interaction;
// negative specifically proves every other active matching leaf AABB misses
// the given finite segment. The visit guard returns possible, not false.
fn glass_other_bounds_before(ro:vec3f,rd:vec3f,far:f32,excluded:u32,mask:u32)->bool{
 let leaf=shi_core_cfg.limits.w;
 if leaf==0u||leaf>0x80000u||leaf*2u*8u>shi_core_cfg.offsets0.y-shi_core_cfg.offsets0.x{return true;}
 let safe=select(rd,select(vec3f(1e-18),vec3f(-1e-18),rd<vec3f(0.0)),abs(rd)<vec3f(1e-18));
 let inv=1.0/safe;let oi=ro*inv;var node=1u;var visited=0u;
 loop{
   if node==0u||node>=leaf*2u||visited>=512u{return true;}
   visited+=1u;
   let n=shi_load_top(node);
   if (n.occupied&mask)!=0u{
     let t=rfr_box_span_inv(oi,inv,n.low,n.high,vec2f(0.0,far));
     if t.x<=t.y{
       if node<leaf{node*=2u;continue;}
       if n.instance!=excluded{return true;}
     }
   }
   // Fixed left-to-right heap walk, no private/lane stack.
   while node>1u&&(node&1u)!=0u{node>>=1u;}
   if node==1u{return false;}
   node+=1u;
 }
 return true;
}
// Single Core8 call site. In a medium first find its own REAL nearest BLAS
// boundary. Only foreign intersecting world bounds can trigger the second,
// instance-excluded exact world query, limited to that own exact distance.
fn glass_next_boundary(ro:vec3f,rd:vec3f,medium:u32,lid:u32,preferSamePixel:bool)->GlassBoundary{
 // One Core8 call site for real local/world continuations. A certified
 // actual cap may answer the own nearest triangle without any BVH. A
 // same-pixel source candidate only requests that real opaque instance;
 // the single-layer screen approximation is kept separately incomplete.
 var ordinalFilter=medium;var far=GLASS_INF;
 var own=rfr_query_without_hit(far,RFR_QUERY_UNRESOLVED);
 var ownKnown=medium==GLASS_NO_MEDIUM;
 var screen=glass_screen_candidate_missing();
 if medium==GLASS_NO_MEDIUM{
   if preferSamePixel{screen=glass_try_same_pixel_candidate(ro,rd); }
   if screen.ordinal!=GLASS_NO_MEDIUM{ordinalFilter=screen.ordinal;far=screen.far;}
 }else{
   own=glass_accel_cap_hit(ro,rd,medium,far);ownKnown=own.status==RFR_QUERY_HIT;
 }
 for(var phase=0u;phase<2u;phase++){
   var q=own;
   if !(phase==0u&&medium!=GLASS_NO_MEDIUM&&ownKnown){
     q=rfr_trace_with_alpha_candidate(ro,rd,5e-5,far,7u,ordinalFilter,false,false,false,lid,vec3u(0u));
   }
   if medium==GLASS_NO_MEDIUM{
     if phase==0u&&screen.ordinal!=GLASS_NO_MEDIUM{
       if q.status==RFR_QUERY_HIT&&glass_confirm_same_pixel_candidate(ro,rd,screen,q){return GlassBoundary(q,true,true);}
       ordinalFilter=GLASS_NO_MEDIUM;far=GLASS_INF;continue;
     }
     return GlassBoundary(q,true,false);
   }
   if phase==1u{
     if q.status==RFR_QUERY_MISS&&ownKnown{return GlassBoundary(own,true,false);}
     return GlassBoundary(q,ownKnown,false);
   }
   if q.status==RFR_QUERY_ALPHA||q.status==RFR_QUERY_UNRESOLVED{return GlassBoundary(q,false,false);}
   own=q;ownKnown=q.status==RFR_QUERY_HIT;
   if ownKnown{far=bitcast<f32>(q.key.x);}
   let foreign=glass_accel_foreign_before(ro,rd,far,medium);
   if foreign==0u||(foreign==GLASS_NO_MEDIUM&&!glass_other_bounds_before(ro,rd,far,medium,7u)){
     return GlassBoundary(q,ownKnown,false);
   }
   ordinalFilter=0x80000000u|medium;
 }
 return GlassBoundary(own,ownKnown,false);
}
// One stochastic internal path per deterministic front branch. All Beer
// distance comes from real consecutive interfaces or opaque endpoints.
// Nested media use a real stack, not accumulated guessed slab depth.
// Russian roulette is unbiased; a safety budget overflow is unfinished
// radiance, never squeezed into a fake sky/background contribution.
fn glass_trace_path(origin:vec3f,entryNormal:vec3f,dir0:vec3f,medium0:GlassMedium,
                    weight0:vec3f,channel0:u32,rough0:f32,seed:u32,lid:u32,
                    includeSun0:bool,preferSamePixel:bool)->GlassPathResult{
 var media:array<GlassMedium,${4}>;var depth=0u;
 if medium0.ordinal!=GLASS_NO_MEDIUM{media[0]=medium0;depth=1u;}
 var p=origin;var gn=entryNormal;var rd=dir0;var weight=weight0;
 var channel=channel0;var rough=rough0;var complete=true;var reactive=false;
 for(var event=0u;event<GLASS_BOUNDARY_BUDGET;event++){
   if all(weight==vec3f(0.0)){return glass_done(vec3f(0.0),p,GLASS_NO_MEDIUM,true,true,false,reactive);}
   var current=GlassMedium(GLASS_NO_MEDIUM,1.0,vec3f(0.0));
   if depth>0u{current=media[depth-1u];}
   let ro=glass_origin(p,gn,rd);
   // Broad product may answer radiance only within explicitly declared
   // low-frequency support. It does not invent a geometric exit.
   if depth==0u{
      let broad=glass_try_broad_terminal(ro,rd,rough);
      if broad.accepted{return glass_done(weight*broad.rgb,ro,GLASS_NO_MEDIUM,false,false,false,true);}
   }
   let step=glass_next_boundary(ro,rd,current.ordinal,lid,preferSamePixel);
   let q=step.candidate;
   complete=complete&&step.ownBoundaryKnown&&!step.screenSupported;
   if q.status==RFR_QUERY_MISS{
     if depth!=0u{return glass_done(vec3f(0.0),p,GLASS_NO_MEDIUM,false,false,false,true);}
     return glass_done(weight*glass_environment(rd,includeSun0||event>0u),ro+rd*GLASS_INF,GLASS_NO_MEDIUM,complete,true,true,reactive||glass_accel_motion_intersects(ro,rd,GLASS_INF));
   }
   if q.status!=RFR_QUERY_HIT{return glass_done(vec3f(0.0),p,GLASS_NO_MEDIUM,false,false,false,true);}
   let h=rfr_decode_hit_with_bary_opts(rfr_pack_compact(q,GLASS_INF),rd,q.barycentric,false,true);
   if !h.hit||h.matSlot>=shi_optics_count(){return glass_done(vec3f(0.0),p,GLASS_NO_MEDIUM,false,false,false,true);}
   let hp=ro+rd*h.hitT;let segment=length(hp-p);reactive=reactive||glass_accel_motion_intersects(ro,rd,h.hitT);
   if depth>0u{weight*=exp(-current.sigma*segment);}
   p=hp;gn=h.worldGeomNormal;
   reactive=reactive||glass_instance_reactive(h.ordinal);
   let opt=shi_load_optics(h.matSlot);
   let tr=clamp(bitcast<f32>(opt.optMeta.w),0.0,1.0);
   if tr==0.0{
     let n=select(-gn,gn,dot(gn,rd)<0.0);
     let terminal=glass_eval_terminal(p,n,rd,rough,params.camera_pos_exposure.w,h.ordinal,h.matSlot);
     let opaque=(shi_inst_flags(h.ordinal)&${GPU_INSTANCE_FLAGS.Transparent}u)==0u;
     return glass_done(weight*terminal.rgb,p,h.ordinal,complete&&terminal.qualified&&opaque,terminal.sampled&&opaque,false,reactive);
   }
   let front=dot(gn,rd)<0.0;let thin=bitcast<f32>(opt.optMeta.x)<=1e-5;
   let exiting=!thin&&depth>0u&&current.ordinal==h.ordinal&&!front;
   if !thin&&((!front&&!exiting)||(front&&depth>0u&&current.ordinal==h.ordinal)){
     return glass_done(vec3f(0.0),p,h.ordinal,false,false,false,true);
   }
   let bseed=wrf_hash32(seed^((event+1u)*0x9e3779b9u));
   let disp=max(bitcast<f32>(opt.optMeta.z),0.0);
   if channel>=3u&&disp>0.0&&!exiting{channel=min(u32(glass_rand(bseed^0x1ba4e5d3u)*3.0),2u);weight*=glass_channel_weight(channel);}
   let etaI=current.eta;
   var etaT=glass_channel_eta(max(opt.sigmaAIor.w,1.0),disp,channel);
   if exiting{etaT=1.0;if depth>1u{etaT=media[depth-2u].eta;}}
   let nG=select(-gn,gn,front);let nS=select(-h.worldNormal,h.worldNormal,front);
   let summary=unpack4x8unorm(opt.surfaceMeta.z);let r=summary.a*summary.a;
   let n=select(nG,nS,dot(nS,nG)>0.0&&dot(nS,-rd)>0.0);
   let m=glass_microfacet(n,r,bseed);let v=-rd;
   if dot(v,m)<=0.0{return glass_done(vec3f(0.0),p,h.ordinal,complete,true,false,reactive);}
   let f=glass_fresnel_exact(dot(v,m),etaI,etaT);
   let fr=select(f,2.0*f/max(1.0+f,1e-8),thin);
   let reflectEvent=glass_rand(bseed^0x56c514d3u)<fr;
   var next=reflect(rd,m);
   if !reflectEvent{
     if thin{
       next=rd;
       if r>0.0{next=reflect(reflect(rd,m),n);complete=false;}
     }else{
       next=refract(rd,m,etaI/etaT);
       if dot(next,next)<=1e-12{return glass_done(vec3f(0.0),p,h.ordinal,false,false,false,true);}
       weight*=(etaI/etaT)*(etaI/etaT);
       if exiting{depth-=1u;}
       else{
         if depth>=GLASS_MEDIUM_CAPACITY{return glass_done(vec3f(0.0),p,h.ordinal,false,false,false,true);}
         media[depth]=GlassMedium(h.ordinal,etaT,max(opt.sigmaAIor.rgb,vec3f(0.0)));depth+=1u;
       }
     }
     // Actual front graph is raster-evaluated by the caller. Secondary
     // texture/coat/normal projections are not fully represented by optics;
     // retain known material values but never qualify unsupported rich lobes.
     if !exiting||thin{
       weight*=unpack4x8unorm(opt.surfaceMeta.x).rgb*tr;
       complete=complete&&((opt.surfaceMeta.w>>24u)==255u||(opt.surfaceMeta.w>>24u)==4u);
     }
   }
   if (reflectEvent&&dot(next,nG)<=0.0)||(!reflectEvent&&dot(next,nG)>=0.0){
     return glass_done(vec3f(0.0),p,h.ordinal,complete,true,false,reactive);
   }
   weight*=glass_micro_weight(n,m,v,next,r);rough=max(rough,r);rd=normalize(next);
   if event>=2u{
      let survive=clamp(max(weight.x,max(weight.y,weight.z)),0.05,0.95);
      if glass_rand(bseed^0xad99bf11u)>=survive{return glass_done(vec3f(0.0),p,h.ordinal,complete,true,false,reactive);}
      weight/=survive;
   }
 }
 return glass_done(vec3f(0.0),p,GLASS_NO_MEDIUM,false,false,false,true);
}
`;
