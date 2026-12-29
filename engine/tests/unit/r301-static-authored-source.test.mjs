import test from "node:test";
import assert from "node:assert/strict";
import {giAuthoredCoverageTable,giBuildLightGridCpu,GI_LIGHT_TYPE_RECT_AREA} from "../../.test-dist/render/gi/GiLightGrid.js";
import {registerAuthoredEmitterPlacements,bindAuthoredEmitterRuntime,authoredEmitterPlacementIdentity} from "../../.test-dist/light/InternalAuthoredEmitterBinding.js";
import {giSurfaceCacheSplitCwbvh8TraceWgsl,giSurfaceCacheSplitShadeWgsl} from "../../.test-dist/shaders/gi/gi_surface_cache_cwbvh8.js";
const words=Object.freeze(Array(821).fill(0).map((_,i)=>i/821));
const profile=(key)=>({sourceGeometryIdentity:key,key,words});
const hall=profile("verified:679:39"),other=profile("verified:827:75");
function rect(id,sky,triangles,range=0){return {id,type:GI_LIGHT_TYPE_RECT_AREA,posOrDir:[0,0,0],colorIntensity:[1,1,1],range,spotDir:[0,0,1],coneCos:0,penumbraCos:0,radius:1,importance:1,rectRight:[1,0,0],rectHalfW:1,rectHalfH:1,castsShadow:true,authoredSky:sky,...(triangles?{sourceTriangleIndices:triangles}:{})};}
test("only authenticated original placement and unchanged transform qualify; clone/streaming generations cannot alias",()=>{
 const release={},current={},clone={},next={};const matrix=new Float32Array(16);matrix[0]=matrix[5]=matrix[10]=matrix[15]=1;
 registerAuthoredEmitterPlacements(release,new Map([[679,hall.sourceGeometryIdentity]]));
 bindAuthoredEmitterRuntime(release,current,Uint32Array.of(679),Float64Array.of(4294967296),matrix);
 assert.equal(authoredEmitterPlacementIdentity(current,4294967296,matrix),hall.sourceGeometryIdentity);
 assert.equal(authoredEmitterPlacementIdentity(current,4294967297,matrix),undefined);assert.equal(authoredEmitterPlacementIdentity(clone,4294967296,matrix),undefined);
 const moved=matrix.slice();moved[12]=0.125;assert.equal(authoredEmitterPlacementIdentity(current,4294967296,moved),undefined);
 bindAuthoredEmitterRuntime(release,next,Uint32Array.of(679),Float64Array.of(8589934592),matrix);
 assert.equal(authoredEmitterPlacementIdentity(next,4294967296,matrix),undefined);assert.equal(authoredEmitterPlacementIdentity(next,8589934592,matrix),hall.sourceGeometryIdentity);
});
test("source triangle, material, actual proposal ordinal and finite range retained without ordinary grid tax",()=>{
 const a=rect(1,hall,[0,1]),b=rect(2,hall,[2,3]),c=rect(3,other,[0,1],1),clone=rect(4,hall),ordinary={...rect(5,hall),authoredSky:undefined};
 const materials=[{materialSlot:39,authoredSky:hall},{materialSlot:75,authoredSky:other},{materialSlot:90,authoredSky:profile("uncovered") }];
 const table=giAuthoredCoverageTable([a,b,c,clone],materials);
 assert.deepEqual(table,[39,0,0,39,1,0,39,2,1,39,3,1,75,0,2,75,1,2]);
 assert.deepEqual(giAuthoredCoverageTable([b,c,clone],materials),[39,2,0,39,3,0,75,0,1,75,1,1]);
 assert.deepEqual(giAuthoredCoverageTable([clone],materials),[]);
 const built=giBuildLightGridCpu([a,b,c,clone],[0,0,0],3,2,2,materials),tail=built.profileData,tailWords=new Uint32Array(tail.buffer,tail.byteOffset,tail.length);
 assert.equal(built.authoredCoverageCount,6);assert.equal(tailWords.at(-1),6);assert.deepEqual([...tailWords.slice(-19,-1)],table);
 const wide=giBuildLightGridCpu([rect(9,hall,[0x1ffffff])],[0,0,0],3,2,2,materials).profileData;assert.equal(new Uint32Array(wide.buffer).at(-3),0x1ffffff);
 for(let i=0;i<4;i++){const tag=built.recordData[i*16+3],back=(tag&0x7fffff)>>2;assert.deepEqual([...tail.slice(tail.length-back,tail.length-back+821)],words.map(Math.fround));}
 const plain=giBuildLightGridCpu([ordinary],[0,0,0],3,2,2,materials);assert.equal(plain.authoredCoverageCount,0);assert.equal(plain.profileData.length,0);
 assert.throws(()=>giAuthoredCoverageTable([a,a],materials),/Duplicate/);
});
test("authored source grid preserves exact biased receiver support at finite page boundaries",()=>{
 const slot=0; // current coarse cell [0, 0, 0], dim=3.
 const back={...rect(11,hall,[0],1),posOrDir:[1,1,3.51]};
 // Same source consumer's true shifted sample may cross the authored plane.
 const plainBack={...back,authoredSky:undefined};
 assert.equal(giBuildLightGridCpu([back],[0,0,0],3,2,2).pageCounts[slot],1);
 assert.equal(giBuildLightGridCpu([plainBack],[0,0,0],3,2,2).pageCounts[slot],0);
 const edge={...rect(12,hall,[0],1),posOrDir:[3.5+1+Math.SQRT2+.012,1,0]};
 // The possible 25 mm true-origin displacement also expands finite reach.
 const plainEdge={...edge,authoredSky:undefined};
 assert.equal(giBuildLightGridCpu([edge],[0,0,0],3,2,2).pageCounts[slot],1);
 assert.equal(giBuildLightGridCpu([plainEdge],[0,0,0],3,2,2).pageCounts[slot],0);
});
test("actual split shaders evaluate Core8 same source ray, terminal sample and actual current selection support",()=>{
 const trace=giSurfaceCacheSplitCwbvh8TraceWgsl(true),shade=giSurfaceCacheSplitShadeWgsl(false);
 assert.match(trace,/ee_authored_sky_le\(&shi_core_meta,profileBase,-ray.dir,n,front\)/);
 assert.match(trace,/hit.origTriIdx/);assert.match(trace,/out.surf=vec4u\(bitcast<vec3u>\(le\)/);
 assert.match(shade,/gi_sc_partition_candidate_supported\(ordinal,selectionPosition\)/);
 assert.match(shade,/baseLo\*=1.0-fraction/);assert.match(shade,/cellGeom.position,ray.origin,cellGeom.normal,hitP/);assert.match(shade,/validRays\+\+;\s*bounceSum \+= sampleLo/);
});
