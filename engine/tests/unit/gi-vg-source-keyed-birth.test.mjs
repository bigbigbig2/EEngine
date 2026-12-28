import test from "node:test";import assert from "node:assert/strict";import {readFileSync} from "node:fs";
const s=readFileSync(new URL("../../src/shaders/gi/gi_surface_cache.ts",import.meta.url),"utf8");
const host=readFileSync(new URL("../../src/render/gi/GiSurfaceCache.ts",import.meta.url),"utf8");
const mat=readFileSync(new URL("../../src/render/gi/GiSceneMaterials.ts",import.meta.url),"utf8");
const mix=v=>{v=(v^(v>>>16))>>>0;v=Math.imul(v,0x7feb352d)>>>0;v=(v^(v>>>15))>>>0;v=Math.imul(v,0x846ca68b)>>>0;return(v^(v>>>16))>>>0;};
const key=(base,meta,src)=>src.reduce((x,y)=>mix(x^y),mix(base^0xa17c9e31^meta));
test("one existing arena has distinct physical source + plane ownership, not anonymous first winner",()=>{
 const base=12345,m0=(0x80000000|3|2<<3|7<<6)>>>0,m1=(m0+(1<<6))>>>0;
 const a=[4,9,7,1],b=[5,9,7,1],c=[4,9,7,2];
 const keys=[key(base,m0,a),key(base,m0,b),key(base,m0,c),key(base,m1,a)];assert.equal(new Set(keys).size,4);
 assert.match(s,/fn gi_surface_cache_source_seed\(cell:vec3i,sourceMeta:u32,source:vec4u\)/);
 assert.match(s,/gi_surface_cache_lookup_or_create_source\(s.position,s.normal,level,s.identity,s.geometry,attachment,frame\)/);
 assert.match(s,/if \(metaWord&0x80000000u\)!=0u/);
 assert.match(s,/any\(vec4u\(hit.identity.yz,hit.geometry.xy\)!=vec4u\(/);
 assert.match(s,/Do not allocate a second anonymous self-ray cell/);
});
test("height demand is actual source-route specific, global sourceHeight no longer disables known direct VG birth",()=>{
 const direct=host.slice(host.indexOf("private encodeDirectBirth"),host.indexOf("private ensureSceneDemandPipeline"));
 assert.doesNotMatch(direct,/hasSourceHeight\)return false/);
 assert.match(direct,/geometrySourceHeightDemand\(command\)/);
 assert.match(direct,/encodeHitAttributes\(command,this.birthRaysBuffer,birthHits,count,pass,0,0,this.counters,80,sourceHeight/);
 assert.match(s,/\(directBirthHeightDemand\[material\]&1u\)==0u/);
 assert.match(mat,/height.fill\(1\)/);
 assert.match(mat,/height\[source.slot\]=Number\(needsHeight\)\|\(rigid\?2:0\)/);
});
