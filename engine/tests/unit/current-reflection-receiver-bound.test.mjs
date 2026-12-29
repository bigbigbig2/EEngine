import test from 'node:test';
import assert from 'node:assert/strict';
import {GPU_INSTANCE_FLAGS as F,GPU_INSTANCE_RECORD_OFFSETS as O,GPU_INSTANCE_RECORD_STRIDE as STRIDE} from '../../.test-dist/gpu/GpuInstanceAbi.js';
globalThis.GPUShaderStage ??= {VERTEX:1,FRAGMENT:2,COMPUTE:4};
const {GpuNativeMaterialScene}=await import('../../.test-dist/gpu/GpuNativeMaterialScene.js');
import {boundPrimaryReflectionReceivers,nativeReflectionAlphaLowerBound} from '../../.test-dist/render/reflections/SecondaryReceiverBound.js';
import {reflPrepareWorldArgsWgsl} from '../../.test-dist/shaders/sssr/sssr_intersect.js';

const affine=[1,0,0,0,0,1,0,0,0,0,1,0],vp=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
const c={width:640,height:480,rate:1,traceMode:2,traceWidth:320,traceHeight:240,traceTilesX:40,traceTilesY:30};

test('frozen Native scalar roots certify only true base-only roughness; independent, coat and unknown remain possible',()=>{
 const scene=Object.create(GpuNativeMaterialScene.prototype);
 const product={};const constant=v=>({outputs:{roughness:[0]},instructions:[{kind:'constant',value:v}]});
 const graphs=[constant(.8),{outputs:{roughness:[0]},instructions:[{kind:'parameter',parameter:'R',channel:0,value:.1}]},{outputs:{roughness:[0]},instructions:[{kind:'operation',op:'multiply',args:[]}]},{...constant(.9),outputs:{roughness:[0],_eeClosureDistribution:[0]}},constant(.9)];
 scene.materialSources=graphs.map((graph,materialSlot)=>({materialSlot,graph}));
 scene.reflectionRoughnessByPublication=new WeakMap();
 scene.prepared={publication:product,sources:graphs.map((_,materialSlot)=>({materialSlot,raster:{extendedTileFlags:materialSlot===4?2:0},parameters:{R:[.7]}}))};
 const map=scene.primaryReflectionRoughnessLowerSlots;
 assert.deepEqual([...map.values()], [Math.fround(.8),Math.fround(.7),0,0,0]);
 assert.equal(scene.primaryReflectionRoughnessLowerSlots,map);
 scene.prepared.surfaceWeather=true;assert.equal(scene.primaryReflectionRoughnessLowerSlots,null);
});

test('Native RT1 quadratic UNORM8 proof never exceeds converted positive roughness including zero base specular',()=>{
 for(let i=0;i<=10000;i++){
  const r=Math.fround(i/10000),actual=Math.max(.002,Math.min(1,r));
  const enc=Math.round(Math.fround(Math.sqrt(actual))*255)/255;
  const decoded=Math.fround(enc*enc),physical=Math.fround(decoded*decoded);
  assert.ok(nativeReflectionAlphaLowerBound(r)<=physical+1e-10, `${r}`);
 }
 assert.equal(nativeReflectionAlphaLowerBound(0),0);
});

test('real current projected source union excludes only proved roughness and never caps uncertain geometry',()=>{
 const records=new DataView(new ArrayBuffer(3*STRIDE));
 for(let i=0;i<3;i++){
  const at=i*STRIDE;records.setUint32(at+O.flags,F.Active,true);records.setUint32(at+O.material_handle,i,true);records.setUint32(at+O.geometry_record_index,i,true);
  for(let j=0;j<12;j++)records.setFloat32(at+O.current_affine+j*4,affine[j],true);
 }
 const slots=new Map([[0,.9],[1,.2],[2,.2]]);
 const runtime={nativeMaterials:{revision:3,primaryReflectionRoughnessLowerSlots:slots},virtualGeometry:{certifiedRenderBounds:i=>i===0?[-1,-1,.2,1,1,.8]:[-.15,-.1,.2,.15,.1,.8]},instanceHandle:{},hasImpostors:false};
 const scene={geometryTraversalRecords:()=>records,geometryTraversalMembers:()=>[{ordinal:0},{ordinal:1},{ordinal:2}]};
 const get=()=>boundPrimaryReflectionReceivers(runtime,scene,vp,c,.55**2,false,88,9);
 const small=get();assert.equal(small.excludedRoughInstances,1);assert.equal(small.candidateInstances,2);
 assert.ok(small.upper<.1*(320*240)&&small.upper>=48*24);assert.equal(small.frameIndex,88);
 // New current material, without history, can immediately increase the bound.
 slots.set(0,.1);assert.equal(get().upper,320*240);
 slots.set(0,.9);records.setUint32(STRIDE+O.flags,F.Active|F.WindAnimated,true);assert.equal(get().upper,320*240);
 slots.delete(1);assert.equal(get().upper,320*240);
 const shader=reflPrepareWorldArgsWgsl();assert.match(shader,/raw_miss > served/);assert.match(shader,/counts\[396u\] \+= raw_miss - served/);
 // Reversed-Z floor extending behind the camera (z_view > 0 => w_clip < 0) clips against w - z >= 0 instead of returning full-screen "unknown".
 const revNear = 0.05;
 const revVp = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, -1, 0, 0, revNear, 0];
 const floorRuntime = {
   nativeMaterials: { revision: 4, primaryReflectionRoughnessLowerSlots: new Map([[0, 0.2]]) },
   virtualGeometry: { certifiedRenderBounds: () => [-0.4, -1.0, -20.0, 0.4, -0.5, 5.0] },
   instanceHandle: {},
   hasImpostors: false
 };
 const floorRecords = new DataView(new ArrayBuffer(STRIDE));
 floorRecords.setUint32(O.flags, F.Active, true);
 floorRecords.setUint32(O.material_handle, 0, true);
 floorRecords.setUint32(O.geometry_record_index, 0, true);
 for (let j = 0; j < 12; j++) floorRecords.setFloat32(O.current_affine + j * 4, affine[j], true);
 const floorScene = { geometryTraversalRecords: () => floorRecords, geometryTraversalMembers: () => [{ ordinal: 0 }] };
 const floorBound = boundPrimaryReflectionReceivers(floorRuntime, floorScene, revVp, c, 0.55 ** 2, false, 89, 10);
 assert.equal(floorBound.reason, 'current-certified-primary-render-bounds');
 assert.ok(floorBound.upper > 0 && floorBound.upper < 0.6 * (320 * 240), `expected clipped floor bound < 60% view, got ${floorBound.upper}`);
});

test("already direction-sorted current world queue retains all rays without second HiZ/rebin",()=>{
 const direct=reflPrepareWorldArgsWgsl(true),mixed=reflPrepareWorldArgsWgsl(false);
 assert.ok(direct.includes("let cwbvh_cnt = min(args.trace_args.w, cap)"));
 assert.ok(direct.includes("args.compact_args = vec4u(0u)"));
 assert.ok(direct.includes("counts[1]=cwbvh_cnt;counts[2]=0u"));
 assert.ok(!direct.includes("wg_scan"));assert.ok(mixed.includes("wg_scan"));
 for(const cap of [63,64,65,12287,12288,12289,98304])for(const count of [0,1,Math.floor(cap*.63),cap]){
  const stride=12288,counts=Array.from({length:Math.ceil(cap/stride)},(_,i)=>Math.max(0,Math.min(count-i*stride,stride)));
  assert.equal(counts.reduce((a,b)=>a+b,0),count);
  assert.ok(counts.every(n=>n>=0&&n<=stride));
 }
});
