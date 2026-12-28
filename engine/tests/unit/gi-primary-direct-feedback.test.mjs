import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const src=readFileSync(new URL("../../src/shaders/gi/gi_surface_cache.ts",import.meta.url),"utf8");
const marker=src.indexOf("export const GI_SURFACE_CACHE_PRIMARY_DIRECT_FEEDBACK_WGSL");
const writer=src.slice(marker,src.indexOf("export const GI_SURFACE_CACHE_PROBE_EDGE_APPLY_WGSL",marker));
test("primary source stores actual combined spectral attenuation, not fake legacy scalar visibility",()=>{
 const actual=[120,4,1.3];
 // Header could be 20: actual spectral source remains independent.
 const e=Math.max(0,Math.min(31,Math.floor(Math.log2(Math.max(...actual)/16))+16));
 const q=2**(e-20);const out=actual.map(x=>Math.round(x/q)*q);
 for(let i=0;i<3;i++)assert(Math.abs(out[i]-actual[i])<=q*.5+1e-8);
 assert.match(writer,/any\(solarE>vec3f\(1046528.0\)\)/);
 assert.match(writer,/gi_surface_cache_geometry\[b\+8u\]=gi_clf_pack_primary_solar\(actualSolar\)/);
 assert.doesNotMatch(writer,/gi_surface_cache_sun\[/);
 assert.doesNotMatch(writer,/gi_clf_observe\(/);
 assert.doesNotMatch(writer,/gi_sc_service_complete\(/);
});
test("direct injection honors current lease / epoch / geometry / medium, and true selected source demand",()=>{
 assert.match(writer,/epoch!=gi_surface_cache_geometry\[h\+14u\]/);
 assert.match(writer,/gi_clf_probe_source_slot\(p,n,identity,geometry,lease\)/);
 assert.match(writer,/dot\(n,gm.normal\)<.999/);
 assert.match(writer,/frame!=gi_surface_cache_geometry\[h\+3u\]\|\|!mediumQualified/);
 assert.match(writer,/atomicOr\(&gi_surface_cache_life\[slot\],GI_SURFACE_CACHE_QUERIED_BIT\|GI_SURFACE_CACHE_DIRECT_BIT\)/);
});
test("only actual static current primary direct is paid reuse in world prepass",()=>{
 const start=src.indexOf("Real prior primary source");
 const reuse=src.slice(start-530,start+650);
 assert.match(reuse,/gi_surface_cache_geometry\[fieldBase\+25u\]==gi_surface_cache_geometry\[h\+14u\]/);
 assert.match(reuse,/gi_surface_cache_geometry\[h\+15u\]&2u\)==0u/);
 assert.match(reuse,/gi_sc_broad_route\[routeAt\+1u\]=0x80000000u/);
 assert.doesNotMatch(reuse,/GI_SURFACE_CACHE_SUN_VALID/);
});

 test("authored Native local feedback never turns a nonzero world sun into known black",()=>{
 assert.match(writer,/retainWorldSolar=!rasterSolar&&any\(headerSolar>vec3f\(0\.0\)\)/);
 assert.match(writer,/gi_surface_cache_geometry\[b\+28u\]!=frame\+1u\{return false;\}/);
 assert.match(writer,/actualSolar=headerSolar\*gi_clf_solar_t\(slot\)\*vis/);
 assert.match(writer,/if !retainWorldSolar\{[\s\S]*?gi_clf_pack_primary_solar\(actualSolar\)/);
 assert.match(writer,/select\(2048u,flags&4096u,retainWorldSolar\)/);
 assert.match(writer,/if (?:\()oldFlags&4096u\)!=0u\{actualSolar=gi_clf_unpack_solar_rgb9e5/);
 const E=[3,4,7],T=[.8,.6,.3],vis=.5,mu=.7,local=[2,1,1],rho=.4;
 const direct=E.map((e,i)=>rho*(local[i]+e*T[i]*vis*mu)/Math.PI);
 assert.ok(direct.every((x,i)=>x>rho*local[i]/Math.PI));
 });
