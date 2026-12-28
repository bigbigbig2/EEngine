import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {giScreenProbeBrickFeedbackWgsl,giScreenProbeScreenTraceWgsl,giScreenProbeWorldShadeCwbvh8Wgsl,giScreenProbeBroadWorldWgsl,giScreenProbeOctTemporalWgsl} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import {giCurrentLightingFieldWgsl,GI_CLF_SPATIAL_INDEX_WGSL,GI_CLF_SPATIAL_MAP_CAPACITY,GI_CURRENT_LIGHTING_FIELD_CAPACITY,GI_CLF_SPATIAL_BYTES} from "../../.test-dist/shaders/gi/gi_current_lighting_field.js";
import {GI_SURFACE_CACHE_PROBE_EDGE_APPLY_WGSL} from "../../.test-dist/shaders/gi/gi_surface_cache.js";
const mix=v=>{let x=v>>>0;x=(x^(x>>>16))>>>0;x=Math.imul(x,0x7feb352d)>>>0;x=(x^(x>>>15))>>>0;x=Math.imul(x,0x846ca68b)>>>0;return (x^(x>>>16))>>>0;};
function dir(probe,frame){
 const seed=mix(probe^mix((frame+0x08c4d539)>>>0));
 const u=((mix(seed^0xaf13cc09)&0x7fffff)+.5)/8388608;
 const phi=((mix(seed^0x2fd10e57)&0x7fffff)+.5)*(2*Math.PI/8388608);
 const z=Math.sqrt(u),r=Math.sqrt(1-u);
 return [Math.cos(phi)*r,Math.sin(phi)*r,z];
}
test("actual independent probe edge integrates constant and first-moment physical hemisphere measures",()=>{
 const N=1<<17, a=.55;
 let e=0,mx=0,my=0,mz=0,white=0;
 for(let i=0;i<N;i++){
  const d=dir(i,31337),L=1+a*d[2];
  assert.ok(d[2]>0&&Math.abs(d.reduce((s,v)=>s+v*v,0)-1)<1e-12);
  e+=Math.PI*L;white+=Math.PI;mx+=Math.PI*L*d[0];my+=Math.PI*L*d[1];mz+=Math.PI*L*d[2];
 }
 assert.ok(Math.abs(white/N-Math.PI)<1e-10);
 assert.ok(Math.abs(e/N-Math.PI*(1+2*a/3))<.006);
 assert.ok(Math.abs(mx/e)<.006&&Math.abs(my/e)<.006);
 assert.ok(Math.abs(mz/e-(2/3+a/2)/(1+2*a/3))<.004);
});
test("candidate feedback is actual selected raw world F32, not reconstructed or independently sampled screen RGB",()=>{
 const trace=giScreenProbeScreenTraceWgsl(false,8,true,true),shade=giScreenProbeWorldShadeCwbvh8Wgsl(true,false,true);
 const gather=giScreenProbeBrickFeedbackWgsl(true,8),broad=giScreenProbeBroadWorldWgsl("fog",true);
 const temporal=giScreenProbeOctTemporalWgsl(8);
 assert.match(trace,/brickEdge=.*8388608u.*localRay==0u/);
 assert.match(trace,/if brickEdge\{[\s\S]*?isMiss=true;missReason=0u;[\s\S]*?else\{[\s\S]*?gi_screen_trace/);
 assert.match(shade,/gi_brick_packets\[at\]=vec4u\(bitcast<vec3u>\(L\),0u\);gi_brick_ray_dirs\[ray\]\|=0x80000000u/);
 assert.match(shade,/gi_brick_mark_actual_edge\(item.rayIndex,bitcast<vec3f>\(ch.surf.xyz\)\)/);
 assert.match(broad,/gi_broad_medium\([\s\S]*?L=segment.inscattering\+segment.transmittance\*L/);
 assert.match(broad,/gi_brick_packets\[at\]=vec4u\(bitcast<vec3u>\(L\),0u\)/);
 assert.match(gather,/dirs\[ray\]&0x80000040u\)!=0x80000040u/);
 assert.match(gather,/let L=bitcast<vec3f>\(packets\[i\].L.xyz\)/);
 assert.doesNotMatch(gather,/gi_in_sh|gi_oct_cur|prev_lit|unpack2x16float\(packed.x\)/);
 assert.match(gather,/atomicMax\(&wins\[slot\],i\+1u\)/);
 assert.match(temporal,/unpack2x16float\(dirInfo&0x7fffffffu\)/);
 assert.match(temporal,/if rayIdx==0u/);
 assert.match(GI_SURFACE_CACHE_PROBE_EDGE_APPLY_WGSL,/GI_SURFACE_CACHE_PI\*max\(dot\(geom.normal,dir\),0.0\)\/dot\(n,dir\)/);
 // The collision rule depends only on actual probe/source ID, not the ray value.
 const wins=[0,0,0,0],samples=[[1,0],[2,0],[3,1],[4,0],[5,3],[6,3]];
 for(const [i,s] of samples.slice().reverse())wins[s]=Math.max(wins[s],i);
 assert.deepEqual(wins,[4,3,0,6]);
});
test("brick read-side retains actual current source, normalized same-plane valid support, and age semantics",()=>{
 const f=giCurrentLightingFieldWgsl("field");
 assert.match(f,/GI_CLF_BRICK_EDGE=512u/);assert.match(f,/GI_CLF_BRICK_DIRECT=1024u/);
 assert.match(f,/gi_current_lighting_field_spatial_support\([^)]*\)->u32/);
 assert.match(f,/gi_clf_probe_source_slot\(/);
 assert.match(f,/!gi_clf_spatial_same_source\(out.anchor,slot\)/);
 assert.match(f,/planeHi-planeLo>min\(\.12\*size,\.035\)/);
 assert.match(f,/let L=sum\/weight/);
 assert.match(f,/out.momentCount>=select\(2u,1u,\(flags&GI_CLF_BRICK_EDGE\)!=0u\)/);
 assert.match(f,/flags&GI_CLF_BRICK_DIRECT/);
 const ts=readFileSync(new URL("../../src/render/gi/GiScreenProbes.ts",import.meta.url),"utf8");
 assert.ok(ts.indexOf("pass.setPipeline(brickApply)")<ts.indexOf("// 6. Octahedral Directional Temporal"));
 assert.match(ts,/if \(!resetHistory&&!sceneCandidate\)/);
 assert.match(ts,/currentSceneFieldWinnerScratch\(command:GPUCommandContext\):GPUBuffer\|null/);
 assert.match(ts,/fieldPrimary=sourceEligible&&currentField!==null&&!physical&&input.sourceFog\?\.enabled!==true/);
 // Actual cell points use normalized positive radial support. A missing
 // row contributes no weight, not black radiance.
 const w=[.2,.13,.6,.77];
 const active=[true,false,true,true],den=w.reduce((s,x,i)=>s+(active[i]?x:0),0);
 const L=3.7;assert.ok(Math.abs(w.reduce((s,x,i)=>s+(active[i]?x*L:0),0)/den-L)<1e-12);
});


test("source-keyed chains retain every actual row and both levels without extending arena; only full key and side select",()=>{
 const cap=GI_CURRENT_LIGHTING_FIELD_CAPACITY,map=GI_CLF_SPATIAL_MAP_CAPACITY;
 assert.equal(2*cap,map);
 assert.equal(2*(map+2*cap)*4,GI_CLF_SPATIAL_BYTES);
 const f=giCurrentLightingFieldWgsl("field");
 assert.match(GI_CLF_SPATIAL_INDEX_WGSL,/let old=atomicExchange\(&geometry\[head\],node\+1u\)/);
 assert.match(GI_CLF_SPATIAL_INDEX_WGSL,/atomicStore\(&geometry\[base\+MAP\+node\],old\)/);
 assert.match(f,/entry=field\[links\+node\];examined\+\+/);
 assert.match(f,/any\(vec4u\(field\[src\+1u\],field\[src\+2u\],field\[src\+3u\],field\[src\+4u\]\)!=source\)/);
 assert.match(f,/gi_clf_axis\(sn\)!=axis\|\|any\(vec3i\(floor\(pos\/size\)\)!=cell\)/);
 assert.match(f,/if node>=2u\*GI_CLF_CAPACITY\|\|examined>=64u\{return 0xffffffffu;\}/);
 assert.match(f,/if node>=2u\*GI_CLF_CAPACITY\|\|examined>=64u\{return gi_clf_empty_pick\(\);\}/);
 assert.match(f,/gi_clf_known_oriented_slot\(p,n,level,h,identity,geometry,0u\)/);
 // A deliberately tiny hash table creates many same-bucket collisions. All
 // source rows remain linked; source tuples, cells and sides decide identity,
 // never a hash value or rival source's priority.
 const c=32,M=4,heads=new Uint32Array(M),links=new Uint32Array(c*2);
 const rows=Array.from({length:c},(_,i)=>({source:[i%7,i%3,9,2+i%2],p:[(i%4)*.22,.02,0],axis:i%2?4:5,rank:1+i%3}));
 const combine=(a,b)=>mix(a^mix(b)),hash=(cell,axis,level,source)=>{
   let h=mix(cell[0]);for(const v of [cell[1],cell[2],Math.imul(axis,2654435761),Math.imul(level,2246822519),...source])h=combine(h,v);
   return h%M;
 };
 const cell=(p,l)=>p.map(v=>Math.floor(v/(l?1:.25)));
 for(let l=0;l<2;l++)for(let i=c-1;i>=0;i--){
  const r=rows[i],node=l*c+i,b=hash(cell(r.p,l),r.axis,l,r.source);
  links[node]=heads[b];heads[b]=node+1;
 }
 const eq=(a,b)=>a.every((v,k)=>v===b[k]);
 for(let l=0;l<2;l++)for(let i=0;i<c;i++){
  const row=rows[i],key=cell(row.p,l),bucket=hash(key,row.axis,l,row.source),found=[];
  let at=heads[bucket],count=0;
  while(at){const node=at-1;at=links[node];assert.ok(++count<=c*2);
   const r=rows[node%c];if(Math.floor(node/c)===l&&r.axis===row.axis&&eq(r.source,row.source)&&eq(cell(r.p,l),key))found.push(node%c);
  }
  assert.ok(found.includes(i));
  assert.deepEqual(found.sort((a,b)=>a-b),rows.map((r,j)=>[r,j]).filter(([r])=>r.axis===row.axis&&eq(r.source,row.source)&&eq(cell(r.p,l),key)).map(([,j])=>j));
 }
});

test("actual command scratch lease independent of probe/world readiness, shared and revoked on abort",async()=>{
 const {GiScreenProbes}=await import("../../.test-dist/render/gi/GiScreenProbes.js");
 const {armCaptureOverrides,clearCaptureOverrides}=await import("../../.test-dist/devtools/CaptureOverrides.js");
 const orig=globalThis.GPUBufferUsage;globalThis.GPUBufferUsage={STORAGE:1,COPY_DST:2,COPY_SRC:4};
 const bytes=GI_CURRENT_LIGHTING_FIELD_CAPACITY*4;let allocations=0,tracked=0,underPressure=false,budgetSnapshot=()=>({underPressure,currentBytes:0,ceiling:bytes});
 const owner={stopped:false,brickWinner:null,brickWinners:new WeakMap(),
  canAdmitScratchBytes:GiScreenProbes.prototype.canAdmitScratchBytes,
  receiverBudget:()=>budgetSnapshot(),
  device:{limits:{maxBufferSize:bytes,maxStorageBufferBindingSize:bytes},createBuffer:d=>{allocations++;return d;}},
  accounting:{created:()=>++tracked}};
 const cmd=()=>({closed:false,observeSubmission(v){this.life=v;}});
 const a=cmd(),b=cmd(),c=cmd(),fn=GiScreenProbes.prototype.currentSceneFieldWinnerScratch;
 try{
  armCaptureOverrides(["revert.transport-lumen-field"]);assert.equal(fn.call(owner,a),null);assert.equal(allocations,0);
  clearCaptureOverrides();underPressure=true;
  assert.equal(fn.call(owner,a),null);assert.equal(allocations,0);
  budgetSnapshot=()=>({underPressure:false,currentBytes:1,ceiling:bytes});
  assert.equal(fn.call(owner,a),null);assert.equal(allocations,0);
  // Standard WebGPU sessions without an explicit adapter VRAM quota report null receiverBudget.
  budgetSnapshot=()=>null;
  const scratch=fn.call(owner,a);assert.ok(scratch);assert.equal(scratch.size,bytes);
  assert.equal(fn.call(owner,a),scratch);assert.equal(fn.call(owner,b),scratch);
  assert.equal(allocations,1);assert.equal(tracked,1);
  a.life.aborted();a.closed=true;assert.equal(owner.brickWinners.has(a),false);assert.equal(fn.call(owner,a),null);
  b.life.failed();b.closed=true;assert.equal(owner.brickWinners.has(b),false);
  const reused=fn.call(owner,c);assert.equal(reused,scratch);assert.equal(allocations,1);
 }finally{clearCaptureOverrides();globalThis.GPUBufferUsage=orig;}
});

test("the known-source query enumerates all spatial support and normal-axis bins without relaxing the original footprint",()=>{
 // Independently sample points in the exact half-cell support sphere.
 for(let i=0;i<4096;i++){
  const p=[0,1,2].map(k=>(mix(i*3+k)/2**32-.5)*50);
  const d=[0,1,2].map(k=>mix(i*3+k+0x7ac8)/2**32-.5);
  const len=Math.hypot(...d);if(!len)continue;
  const q=p.map((v,k)=>v+d[k]/len*.499*(mix(i+700)/2**32));
  const lo=p.map(v=>Math.floor(v-.5));
  assert.ok(q.every((v,k)=>Math.floor(v)===lo[k]||Math.floor(v)===lo[k]+1));
 }
 // For a genuine unit normal match, the dominant axis can change only
 // inside this bound; side sign cannot change on the selected axis.
 const axis=n=>Math.abs(n[0])>=Math.abs(n[1])&&Math.abs(n[0])>=Math.abs(n[2])?0:Math.abs(n[1])>=Math.abs(n[2])?1:2;
 for(const dotMin of [.965,.999]){
  const gap=2*Math.sqrt(1-dotMin);
  for(let i=0;i<8192;i++){
   const a=dir(i,22),b=dir(i+8192,91),dot=a.reduce((r,v,k)=>r+v*b[k],0);
   if(dot<dotMin)continue;
   const k=axis(b),j=axis(a);assert.ok(Math.abs(a[j])-Math.abs(a[k])<=gap+1e-12);
   assert.equal(Math.sign(a[k]),Math.sign(b[k]));
  }
 }
});
test("reflection coarse donor's actual outgoing medium ownership is required before current segment integration",async()=>{
 const {reflTraceCoarseSceneWgsl}=await import("../../.test-dist/shaders/sssr/sssr_intersect.js");
 for(const fog of [false,true]){
  const wgsl=reflTraceCoarseSceneWgsl(true,fog,false,false);
  assert.match(wgsl,/if !donor.valid\|\|!donor.indirectMediumQualified/);
  assert.ok(wgsl.indexOf("!donor.indirectMediumQualified")<wgsl.indexOf("let media=gi_broad_medium_segment"));
 }
 assert.doesNotMatch(reflTraceCoarseSceneWgsl(false,false,false,false),/if !donor.valid\|\|!donor.indirectMediumQualified/);
});

test("candidate screen hits consume current directional radiance and merge only owed exact paths before any world work",async()=>{
 const {giScreenProbeCurrentScreenWgsl,giScreenProbeBroadWorldWgsl,GI_SCREEN_PROBE_CURRENT_SCREEN_MERGE_WGSL}=await import("../../.test-dist/shaders/gi/gi_screen_probe.js");
 const owner=readFileSync(new URL("../../src/render/gi/GiScreenProbes.ts",import.meta.url),"utf8");
 const trace=giScreenProbeScreenTraceWgsl(false,8,true,true);
 assert.match(trace,/select\(hitNormal,rayDir,\(gi_probe_params.prevDims.w&33554432u\)!=0u\)/);
 assert.match(trace,/screenPixel=u32\(hit.hitPixel.y\)\*gi_probe_params.dims.x/);
 assert.match(trace,/let opticalRisk=\(gi_probe_params.prevDims.w&33554432u\)==0u/);
 for(const mode of ["none","air","fog"]){
  const screen=giScreenProbeCurrentScreenWgsl(mode),broad=giScreenProbeBroadWorldWgsl(mode,true);
  assert.match(screen,/let at=atomicLoad\(&counts\[0\]\)\+atomicAdd\(&counts\[3\],1u\)/);
  assert.match(screen,/field.outgoingRadiance/);
  assert.match(screen,/!field.indirectMediumQualified/);
  assert.match(screen,/gi_broad_uncertain_clear\(screenOrigin,end,residual\+windPad,0u,lease\)/);
  assert.match(broad,/if id.x>=count\{append_broad_fallback\(item\);return;\}/);
  if(mode!=="none")assert.match(screen,/L=segment.inscattering\+segment.transmittance\*L/);
 }
 assert.match(owner,/sourceMediumPhysical\?\?null/);
 assert.match(owner,/mediumPhysical\?"fog":null/);
 assert.match(trace,/hit.hit&&\(gi_probe_params.prevDims.w&67108864u\)==0u/);
 assert.match(GI_SCREEN_PROBE_CURRENT_SCREEN_MERGE_WGSL,/counts\[0\]\+counts\[3\]/);
 assert.ok(owner.indexOf("pass.setPipeline(currentScreen.resolve)")<owner.indexOf("pass.setPipeline(broad.trace)"));
 assert.match(owner,/if\(!currentScreen\)\{\s*pass.setPipeline\(pipes.screenResolve\)/);
 // Distinct input buffers: misses and screen hits may collectively fill every
 // allocated ray slot. Fallback append order never overwrites unread input.
 for(const cap of [1,64,65,129])for(let m=0;m<=cap;m++){
  const h=cap-m,raw=Array(cap).fill(-1),sorted=Array(cap).fill(-1);
  for(let i=0;i<m;i++)sorted[i]=i;
  for(let i=0;i<h;i++)raw[cap-1-i]=m+i;
  let owed=0;const accepted=[];
  for(let i=h-1;i>=0;i--){const x=raw[cap-1-i];if(i%3===0)accepted.push(x);else sorted[m+owed++]=x;}
  let out=0;
  for(let i=m+owed-1;i>=0;i--){const x=sorted[i];if(i<m&&x%2===0)accepted.push(x);else raw[out++]=x;}
  assert.equal(out+accepted.length,cap);assert.equal(new Set([...accepted,...raw.slice(0,out)]).size,cap);
 }
});

// All actual spatial cells survive arbitrary hash collisions, while genuine
// competing source/planes remain unknown. The old pre-expanded single-slot
// reducer poisoned unrelated space and did 16 structural writes per row.
test("anonymous field chains distinguish directory collisions from true surface ambiguity",()=>{
 const M=1,C=6,heads=new Uint32Array(M),links=new Uint32Array(C*2);
 const rows=[
  {p:[.10,0,0],source:11,simple:true,L:3},
  {p:[.24,0,0],source:11,simple:true,L:3},
  {p:[.26,0,0],source:11,simple:true,L:3},
  {p:[-50,0,0],source:12,simple:false,L:100},
  {p:[.34,0,0],source:12,simple:true,L:10},
  {p:[.13,0,.025],source:11,simple:false,L:100}
 ];
 for(let l=0;l<2;l++)for(let i=0;i<C;i++){const node=l*C+i;links[node]=heads[0];heads[0]=node+1;}
 function pick(p,r,include){
  const size=.25,lo=p.map(v=>Math.floor(v/size-.5));let source=null,sum=0,weight=0;
  const eq=(a,b)=>a.every((v,i)=>v===b[i]);
  for(let k=0;k<8;k++){
   const cell=lo.map((v,i)=>v+((k>>i)&1));let best=null,bestD=Infinity;
   for(let at=heads[0];at;){let node=at-1;at=links[node];if(node>=C||!include(node))continue;
    const x=rows[node],key=x.p.map(v=>Math.floor(v/size));
    const d=x.p.map((v,i)=>v-p[i]),d2=d.reduce((s,v)=>s+v*v,0);
    if(!eq(key,cell)||d2>=r*r||Math.abs(d[2])>.03)continue;
    if(!x.simple||source!==null&&source!==x.source)return null;
    source=x.source;if(d2<bestD){best=x;bestD=d2;}
   }
   if(best){const w=1-bestD/(r*r);sum+=best.L*w;weight+=w;}
  }
  return weight?sum/weight:null;
 }
 assert.ok(Math.abs(pick([.2,0,0],.125,i=>i<4)-3)<1e-12); // far colliding geometry is not ambiguity
 assert.equal(pick([.25,0,0],.125,i=>i<5),null); // true competing surface source
 assert.equal(pick([.2,0,0],.125,i=>i!==4),null); // true unresolved surface, never disappear
 assert.match(GI_CLF_SPATIAL_INDEX_WGSL,/insert_spatial\(slot,p,side,l,size,h\)/);
 assert.doesNotMatch(GI_CLF_SPATIAL_INDEX_WGSL,/atomicCompareExchangeWeak|atomicMax\(&geometry/);
 const f=giCurrentLightingFieldWgsl("field");
 assert.match(f,/gi_clf_axis\(dn\)!=side\|\|any\(vec3i\(floor\(pos\/size\)\)!=cell\)/);
 assert.match(f,/if !gi_clf_structural_row[\s\S]*?return gi_clf_empty_pick\(\)/);
 assert.doesNotMatch(f,/gi_clf_donor\(|gi_clf_spatial_current_slot\(/);
});

test("dynamic known-screen debt goes directly exact before field and actual paid rigid-probe raw may feed retained source",async()=>{
 const {giScreenProbeCurrentScreenWgsl}=await import("../../.test-dist/shaders/gi/gi_screen_probe.js");
 const {GPU_INSTANCE_FLAGS:F}=await import("../../.test-dist/gpu/GpuInstanceAbi.js");
 const screen=giScreenProbeCurrentScreenWgsl("fog");
 assert.match(screen,/inst.dynamic_revision!=0u/);
 assert.ok(screen.indexOf("if !gi_broad_uncertain_clear(screenOrigin")<screen.indexOf("let field=gi_current_lighting_field(item.point"));
 const trace=giScreenProbeScreenTraceWgsl(false,8,true,true);
 assert.match(trace,/acceptScreenHit && cwbvh8Active && \(gi_probe_params.prevDims.w & 4096u\) == 0u && \(gi_probe_params.prevDims.w&33554432u\)==0u/);
 assert.match(trace,/let brickEdge=\(gi_probe_params.prevDims.w&8388608u\)!=0u&&localRay==0u;/);
 const gather=giScreenProbeBrickFeedbackWgsl(true,8);
 const sourceGate=gather.slice(gather.indexOf("let inst=instances[ordinal]"),gather.indexOf("let p=q.positionDepth"));
 const rejected=F.Transparent|F.AlphaTested|F.WindAnimated|F.GeometryPending|F.Unlit|F.MotionInvalid|F.HasImpostor|F.ImpostorProxyFollower|F.ForceImpostor;
 assert.ok(sourceGate.includes("flags&"+(rejected>>>0)+"u"));
 assert.equal(rejected&F.MotionNonIdentity,0);assert.equal(rejected&F.DynamicShadowCaster,0);
 assert.match(gather,/gi_clf_probe_source_slot\(p,n,identity,geometry,lease\)/);
 assert.match(gather,/dirs\[ray\]&0x80000040u\)!=0x80000040u/);
});
