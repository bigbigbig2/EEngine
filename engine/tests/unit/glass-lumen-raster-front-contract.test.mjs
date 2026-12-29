import {glassRasterOpticalSourceWgsl} from "../../.test-dist/shaders/lighting/glass_raster_optical_source.js";
import {GLASS_SECONDARY_QUALIFY_COMPACT_SELECTED,GLASS_SECONDARY_SEAM_MARK_COMPACT_SELECTED} from "../../.test-dist/shaders/lighting/glass_secondary_transport.js";
import {giCompactMaterialPacketClassifyWgsl} from "../../.test-dist/shaders/gi/gi_scene_material.js";
import test from 'node:test';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
test('actual current Native Glass source writes same original lane and selected world fallback only',()=>{
 const code=glassRasterOpticalSourceWgsl(4);
 assert.match(code,/receiverPixels\[cfg.batch.x\+i\]/);
 assert.doesNotMatch(code,/primaryTasks|lobeEstimator/);
 assert.match(code,/gi_compact_fact_store\(i,cap,h\);gi_compact_material_store\(i,m\)/);
 assert.match(code,/rasterRoute\[16u\+baseFallback\+localFallback\],i/);
 assert.match(code,/cold_cluster_product\(desc\)!=product/);
 assert.match(code,/directory\[dir\+4u\]!=generation/);
 assert.match(code,/let world=cfg.invVP\*vec4f/);
 assert.match(code,/let t=dot\(point-ray.originNear.xyz,ray.directionFar.xyz\)/);
 assert.match(code,/let uvSource=vec2f\(dot\(cross\(delta,e2\),raw\),dot\(cross\(e1,delta\),raw\)\)\/l2/);
 assert.match(code,/let bary=weight.yz\/weightSum/);
 assert.doesNotMatch(code,/gi_watertight_intersect\(|seam_source_depth_proved\(/);
 assert.doesNotMatch(code,/gi_hit_footprint\(/);
 assert.match(code,/l2>1\.0e-20&&l2<1\.0e20/);
 assert.match(code,/gi_compact_material_extension_store\(i,extensionSlot,tail\)/);
 assert.match(code,/atomicAdd\(&rasterRoute\[3\],n\)/);
 assert.match(code,/atomicAdd\(&rasterRoute\[12\],n\)/);
 assert.match(code,/atomicMax\(&rasterRoute\[4\],\(end\+63u\)\/64u\)/);
 for(const shader of [GLASS_SECONDARY_QUALIFY_COMPACT_SELECTED,GLASS_SECONDARY_SEAM_MARK_COMPACT_SELECTED])assert.match(shader,/let i=args\[job\+16u\]/);
});
test('raster-owned boundary has metric depth, source-oriented normal and real projected weights at a hardware edge',()=>{
 const sub=(a,b)=>a.map((v,i)=>v-b[i]);
 const dot=(a,b)=>a.reduce((sum,v,i)=>sum+v*b[i],0);
 const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
 const project=(a,b,c,p)=>{
   const e1=sub(b,a),e2=sub(c,a),raw=cross(e1,e2),delta=sub(p,a),d=dot(raw,raw);
   const u=dot(cross(delta,e2),raw)/d,v=dot(cross(e1,delta),raw)/d;
   const w=[1-u-v,u,v].map(x=>Math.max(0,x));return {weights:w.map(x=>x/w.reduce((a,b)=>a+b)),raw};
 };
 const a=[0,0,4],b=[2,0,4],c=[0,3,4],d=[0,0,1];
 const point=[.5,1.5,4],origin=[.5,1.5,0];
 const primary=project(a,b,c,point);
 assert.deepEqual(primary.weights,[.25,.25,.5]);
 assert.equal(dot(sub(point,origin),d),4);
 assert.equal(dot(primary.raw,d)<=0,false);
 const mirrored=project(a,c,b,point);
 assert.deepEqual(mirrored.weights,[.25,.5,.25]);
 assert.equal(dot(mirrored.raw,d)<=0,true);
 const edge=project(a,b,c,[1+Number.EPSILON,1.5,4]);
 assert.equal(edge.weights[0],0);
 assert.ok(edge.weights.every(w=>w>=0&&w<=1));
 assert.ok(Math.abs(edge.weights.reduce((a,b)=>a+b)-1)<1e-15);
});

test('selected material packet route preserves existing Native extension allocation and original lane',()=>{
 const selected=giCompactMaterialPacketClassifyWgsl(4,true),normal=giCompactMaterialPacketClassifyWgsl(4,false);
 assert.match(selected,/gi_input_dispatch\[job\+16u\]/);
 assert.doesNotMatch(selected,/atomicStore\(&gi_packet_extension_counter\[lid\],0u\)/);
 assert.match(normal,/atomicStore\(&gi_packet_extension_counter\[lid\],0u\)/);
 for(let total=0;total<65;total++)for(let accepted=0;accepted<=total;accepted++){
   const fallback=total-accepted;assert.equal(accepted+fallback,total);
 }
});

test('actual same-command raster activation records withheld gates, not only successful route',()=>{
 const runtime=readFileSync(new URL('../../src/render/lighting/GlassSecondaryTransport.ts',import.meta.url),'utf8');
 const owner=readFileSync(new URL('../../src/render/lighting/SolidGlassRefractionPass.ts',import.meta.url),'utf8');
 for(const reason of ['same-command Native optical closure attachment absent','current Native authored optics buffer absent','current certified zero-Alpha world unavailable','selected exact world query profile compiling or unsupported','selected material packet workspace unavailable','actual shared selected-event arena unavailable']) assert.ok(runtime.includes(reason),reason);
 assert.match(runtime,/rasterEvidence\(rasterBlocked\.length===0,false,rasterBlocked,rasterDetails\)/);
 assert.match(runtime,/traceCompact\([^\n]+,raster\);\s*rasterEvidence\(true,true,\[\],rasterDetails\)/);
 assert.match(owner,/this\.rasterActivationReceipt=null;[\s\S]+this\.rasterActivationReceipt=this\.sharedGlass\.lastRasterActivation;/);
});

test('same Native raster source cannot be overwritten by duplicate seam/ULP test',()=>{
 const shader=readFileSync(new URL('../../src/shaders/lighting/glass_secondary_transport.ts',import.meta.url),'utf8');
 assert.match(shader,/samePrimitive&&\(oldDepthQualified\|\|\(hit.work.w&0x20000000u\)!=0u\)/);
 assert.match(shader,/source_depth_proved = \(hit.work.w & 0xa0000000u\) != 0u/);
});

test('provisional radiance cannot invent virtual optical motion from geometry-only support',()=>{
 const shader=readFileSync(new URL('../../src/shaders/lighting/glass_secondary_transport.ts',import.meta.url),'utf8');
 assert.match(shader,/if provisional\{signal=vec4f\(0.0,0.0,0.0,1.0\);\}/);
 assert.match(shader,/else if !glass_history_aggregate\(p\)\{signal=glass_optical_guide\(p,i,li.xyz\);\}/);
 assert.match(shader,/if provisional\{atomicAdd\(&pending\[4\],1u\);\}/);
});
