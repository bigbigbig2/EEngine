import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { AppearanceMaterialDefinition } from "../../.test-dist/material/AppearanceMaterialDefinition.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { nativeDeferredClosureDemand,nativeConstantEonByte,nativeDirectionalFieldSource,nativeEonFieldSource } from "../../.test-dist/gpu/GpuNativeMaterialScene.js";
import { NATIVE_MATERIAL_CONSTANT_EON_FLAG } from "../../.test-dist/gpu/NativePublicationAbi.js";
import { NATIVE_RASTER_CONSTANT_EON_BIT,NATIVE_RASTER_CONSTANT_EON_SHIFT,packNativeLightingRecord,NATIVE_DIRECTIONAL_SOURCE_POINT,NATIVE_DIRECTIONAL_SOURCE_TEXTURE_POINT,NATIVE_DIRECTIONAL_SOURCE_FOOTPRINT,NATIVE_EON_FIELD_SOURCE } from "../../.test-dist/gpu/GpuNativeMaterialPublication.js";
import { planSparseTileClosurePool,sparseClosurePoolMetaWords,TILE_CLOSURE_PRE_ALLOC_WGSL,SPARSE_CLOSURE_POOL_WRITE_WGSL } from "../../.test-dist/gpu/SparseTileClosurePoolAbi.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { nativePacketMrtShader } from "../../.test-dist/shaders/native/native_packet_visibility.js";
import { nativeSurfaceBindingGroups } from "../../.test-dist/shaders/native/native_surface.js";
import { SSSR_LOBE_COMPUTE_BINDING,sssrLobeWriterWgsl } from "../../.test-dist/shaders/sssr/sssr_surface_lobes.js";
const compiled=material=>({material,graph:compileCanonicalMaterial(material).appearance});
function graphWithEon(value){
 const g=new AppearanceGraphBuilder(),z=g.constant(0),one=g.constant(1),eon=value(g);
 for(const [k,v] of Object.entries({baseColor:g.constant([.24,.43,.64]),alpha:one,metallic:z,roughness:g.constant(.61),occlusion:one,emissive:g.constant([0,0,0]),normalTS:g.constant([0,0,1]),ior:g.constant(1.5),specularWeight:one,specularColor:g.constant([1,1,1]),coatWeight:z,coatRoughness:g.constant(.08),coatNormalTS:g.constant([0,0,1]),diffuseRoughness:eon}))g.output(k,v);
 const m=new StandardMaterial();m.appearance_definition=new AppearanceMaterialDefinition(g.build());return compiled(m);
}
test("R3.03 exact direct material EON byte: actual f32 parameter, threshold, nearest-even, no unsafe dynamic graph proof",()=>{
 const m=new StandardMaterial();
 for(const [v,expected] of [[0,0],[.002,0],[.0021,1],[.47,120],[.5,128],[.7,178],[1,255]]){
  m.diffuse_roughness_factor=v;const x=compiled(m);
  assert.equal(nativeConstantEonByte(x),expected,"actual standard parameter "+v);
  assert.equal(nativeDeferredClosureDemand(x).slab1,false);
 }
 assert.equal(nativeConstantEonByte(graphWithEon(g=>g.constant(.5))),128);
 const dynamic=graphWithEon(g=>g.swizzle(g.input("uv0",2,"surface",{low:0,high:1},"uv0"),[0]));
 assert.equal(nativeDeferredClosureDemand(dynamic).eon,true);
 assert.equal(nativeConstantEonByte(dynamic),undefined);
 assert.equal(NATIVE_MATERIAL_CONSTANT_EON_FLAG,16);
 assert.equal(NATIVE_RASTER_CONSTANT_EON_BIT,2);assert.equal(NATIVE_RASTER_CONSTANT_EON_SHIFT,8);
});
test("final packed tile ownership covers partial/mixed current winners, recovery, disjoint dynamic OR and no Slab corruption",()=>{
 const p=planSparseTileClosurePool(13,11,true,true,{hasEon:true,hasSlab1:true});
 const u=new Uint32Array(p.totalBytes/4);u.fill(0xdeadbeef);
 assert.equal(p.eonWordBase%4,0);assert.equal(p.eonWordBase+p.eonBytes/4,p.slab1WordBase);
 const final=Array.from({length:p.tileCount*64},(_,i)=>i%7===0?120:i%5===0?178:0),dynamics=final.map((x,i)=>x?0:(i%3===0?64:i%2===0?192:0));
 // The previous (early pre-recovery) owner can contain arbitrary stale bytes. Final writer overwrites every const/missing lane.
 for(let tile=0;tile<p.tileCount;tile++)for(let lane=0;lane<4;lane++)for(let w=0;w<4;w++){
  let at=tile*64+lane*16+w*4;u[p.eonWordBase+tile*16+lane*4+w]=final[at]|final[at+1]<<8|final[at+2]<<16|final[at+3]<<24;
 }
 for(let tile=0;tile<p.tileCount;tile++)for(let lane=0;lane<16;lane++){
  let at=tile*64+lane*4;u[p.eonWordBase+tile*16+lane]|=dynamics[at]|dynamics[at+1]<<8|dynamics[at+2]<<16|dynamics[at+3]<<24;
 }
 for(let i=0;i<final.length;i++)assert.equal((u[p.eonWordBase+Math.floor(i/4)]>>>((i%4)*8))&255,final[i]|dynamics[i]);
 assert.equal(u[p.eonWordBase-1],0xdeadbeef);assert.equal(u[p.slab1WordBase],0xdeadbeef);
 const none=planSparseTileClosurePool(13,11,false);assert.equal(none.totalBytes,0);
 assert.match(TILE_CLOSURE_PRE_ALLOC_WGSL,/let final_eon=\(settings\.tiles_y & 0x80000000u\)!=0u/);
 assert.match(TILE_CLOSURE_PRE_ALLOC_WGSL,/if\(final_eon && \(rdir\.w & 3u\)==3u\)/);
 assert.match(TILE_CLOSURE_PRE_ALLOC_WGSL,/pool\[\(base>>2u\)\+tile_idx\*4u\+lane\]=packed/);
 assert.match(TILE_CLOSURE_PRE_ALLOC_WGSL,/if \(slab_enabled && lane == 0u/);
 assert.match(SPARSE_CLOSURE_POOL_WRITE_WGSL,/if\(is_uniform_tile\) \{[\s\S]*?wg_cl_eon_bytes\[lane\]=eon_value;[\s\S]*?atomicOr\(&deferred_closure_pool\[wg_cl_eon_base\+wg_cl_tile_idx\*16u\+lane\],packed\)/);
});
test("actual generated HW shaders: no EON fragment mutation, fast variant no closure storage",()=>{
 const m=new StandardMaterial();m.diffuse_roughness_factor=.47;let p=lowerNativeMaterial(compiled(m).graph);
 const mrt={sides:3,masked:false,wind:false,rasterClass:0,physicalSun:false,surfaceWeather:false,foliageOptics:false,program:p,layoutEntries:[],materialEntries:[],frameInputs:new Float32Array(4)};
 for(const tier of ["fast","extended-sparse"]){
   const w=nativePacketMrtShader({...mrt,tier},1).source;
   assert.doesNotMatch(w,/closure_pool_write_eon\(pixel, packed\.eon_u8\)/);
   if(tier==="fast")assert.doesNotMatch(w,/var<storage, read_write> deferred_closure_pool/);
 }
});

test("F90 source admission, exact fractional tail capacity, and Core four storage textures",()=>{
 const m=new StandardMaterial();
 for(const [s,metal,expected] of [[1,0,false],[0,0,false],[.35,0,true],[1e-15,0,true],[0,.5,true],[.35,1,false]]){
  m.specular_factor=s;m.metallic_factor=metal;
  const d=nativeDeferredClosureDemand(compiled(m));
  assert.equal(d.fractionalF90,expected);
  assert.equal(d.slab1,expected);
 }
 const base=planSparseTileClosurePool(13,11,true,true,{hasSlab1:true,slab1Ratio:1,slab2Ratio:1});
 const extra=planSparseTileClosurePool(13,11,true,true,{hasSlab1:true,slab1Ratio:1,slab2Ratio:1,hasF90Tail:true});
 assert.equal(base.f90TailWordBase,0);
 assert.equal(extra.totalBytes-base.totalBytes,4*extra.slab1Cap);
 assert.equal(extra.f90TailWordBase+extra.slab1Cap,extra.mixedNodesWordBase);
 assert.equal(sparseClosurePoolMetaWords(extra)[14],extra.f90TailWordBase);
 const constrained=planSparseTileClosurePool(64,64,true,true,{hasSlab1:true,hasF90Tail:true,slab1Ratio:1,slab2Ratio:1,maxStorageBytes:65536});
 assert.ok(constrained.totalBytes<=65536&&constrained.slab1Cap>=64&&constrained.slab2Cap>=64&&constrained.maxWaves>1);
 const profile={compact:true,unlit:false,reactive:true,finalPixel:true,deferredLighting:true,bankCount:1,foliageOptics:false,surfaceWeather:false};
 for(const exactF90 of [false,true]){
  const groups=nativeSurfaceBindingGroups([],{...profile,reflectionF90:exactF90});
  assert.equal(groups[0].filter(e=>e.storageTexture).length,4,"no fifth Core storage texture");
  assert.equal(groups[0].find(e=>e.binding===SSSR_LOBE_COMPUTE_BINDING).storageTexture.format,exactF90?"rgba32uint":"rg32uint");
  const src=sssrLobeWriterWgsl(0,SSSR_LOBE_COMPUTE_BINDING,exactF90);
  if(exactF90)assert.match(src,/bitcast<u32>\(source_f90\)/);
  else assert.doesNotMatch(src,/source_f90/);
 }
});

test("ordinary field source qualification uses actual unsliced Native roots, including positive EON, coat and anisotropy",()=>{
 const m=new StandardMaterial();assert.equal(nativeDirectionalFieldSource(compiled(m)),false);
 for(const name of ["anisotropy_strength","diffuse_roughness_factor","clearcoat_factor","thin_film_weight","fuzz_weight","translucency_weight"]){
   m[name]=.3;assert.equal(nativeDirectionalFieldSource(compiled(m)),true,name);m[name]=0;
 }
 assert.equal(nativeDirectionalFieldSource(compiled(m)),false);
 const ordinary={albedo:[.4,.4,.4],emissive:[0,0,0],f0:[.04,.04,.04],roughness:.8};
 assert.equal(packNativeLightingRecord({surfaceSummary:ordinary})[5],0xffffffff);
 for(const [directionalTransport,tag] of [["point",NATIVE_DIRECTIONAL_SOURCE_POINT],["texturedPoint",NATIVE_DIRECTIONAL_SOURCE_TEXTURE_POINT],["footprint",NATIVE_DIRECTIONAL_SOURCE_FOOTPRINT]]){
   const row=packNativeLightingRecord({surfaceSummary:{...ordinary,directionalTransport}});
   assert.equal(row[5],tag);assert.equal(row.length,12);
 }
});

test("current source EON owns only actual base-response graphs; original precise route remains for unsupported live roots",()=>{
 const m=new StandardMaterial();assert.equal(nativeEonFieldSource(compiled(m)),false);
 m.diffuse_roughness_factor=.35;assert.equal(nativeEonFieldSource(compiled(m)),true);
 for(const name of ["anisotropy_strength","clearcoat_factor","thin_film_weight","fuzz_weight","translucency_weight","transmission_factor"]){
  m[name]=.3;assert.equal(nativeEonFieldSource(compiled(m)),false,name);m[name]=0;
 }
 assert.equal(nativeEonFieldSource(graphWithEon(g=>g.constant(.5))),true);
 assert.equal(nativeEonFieldSource(graphWithEon(g=>g.swizzle(g.input("uv0",2,"surface",{low:0,high:1},"uv0"),[0]))),true);
 assert.equal(nativeEonFieldSource(graphWithEon(g=>g.swizzle(g.input("viewDirection",3,"view",{low:0,high:1}),[0]))),false);
 const ordinary={albedo:[.4,.4,.4],emissive:[0,0,0],f0:[.04,.04,.04],roughness:.8};
 const row=packNativeLightingRecord({surfaceSummary:{...ordinary,eonFieldTransport:true,directionalTransport:"texturedPoint"}});
 assert.equal(row.length,12);assert.equal(row[5],NATIVE_EON_FIELD_SOURCE);
 assert.equal(packNativeLightingRecord({surfaceSummary:{...ordinary,eonFieldTransport:false,directionalTransport:"texturedPoint"}})[5],NATIVE_DIRECTIONAL_SOURCE_TEXTURE_POINT);
});
