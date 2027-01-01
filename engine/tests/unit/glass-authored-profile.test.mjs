import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {createAuthoredDirectionalSky} from "../../.test-dist/material/InternalAuthoredDirectionalSky.js";
import {packAuthoredMaterialProfiles,attachAuthoredMaterialProfile,authoredMaterialProfileForOptics,AUTHORED_MATERIAL_PROFILE_WORDS} from "../../.test-dist/gpu/GpuAuthoredMaterialProfile.js";
import {packSolidGlassParams,SOLID_GLASS_PARAMS_BYTES} from "../../.test-dist/shaders/lighting/solid_glass_refraction.js";
const fixture=JSON.parse(readFileSync(new URL("../fixtures/r030-authored-sky-source.json",import.meta.url),"utf8"));
const profile=createAuthoredDirectionalSky(fixture.profile);
test("sparse actual authored ray source only, exact material slot and optics handle identity",()=>{
 assert.equal(packAuthoredMaterialProfiles([{materialSlot:7}]).byteLength,0);
 const words=packAuthoredMaterialProfiles([{materialSlot:7,authoredSky:profile},{materialSlot:21},{materialSlot:91,authoredSky:profile}]);
 assert.equal(words.length,2*AUTHORED_MATERIAL_PROFILE_WORDS);
 assert.equal(words[0],7);assert.equal(words[AUTHORED_MATERIAL_PROFILE_WORDS],91);
 const f=new Float32Array(words.buffer);
 assert.deepEqual([...f.slice(1,AUTHORED_MATERIAL_PROFILE_WORDS)],profile.words.map(Math.fround));
 assert.throws(()=>packAuthoredMaterialProfiles([{materialSlot:7,authoredSky:profile},{materialSlot:7,authoredSky:profile}]),/identity/);
 const optics={},other={},packed={size:words.byteLength};
 attachAuthoredMaterialProfile(optics,packed);
 assert.equal(authoredMaterialProfileForOptics(optics),packed);
 assert.equal(authoredMaterialProfileForOptics(other),null);
 assert.throws(()=>attachAuthoredMaterialProfile(optics,packed),/owner/);
});
test("Current glass frame ABI preserves the authored angular source and optical history flags",()=>{
 const matrix=new Float32Array(16);
 const common={inverseViewProjection:matrix,viewProjection:matrix,cameraPosition:[0,0,0],preExposure:1,
 sunDirection:[0,1,0],sunActive:true,sunIrradiance:[10,11,12],width:133,height:71,skyScale:0.7,
 frameIndex:35,hasWrf:true,writeVirtualMotion:true,clearStandaloneVirtualMotion:false,solarRadius:0.004675};
 const data=packSolidGlassParams(common),f=new Float32Array(data),u=new Uint32Array(data);
 assert.equal(data.byteLength,SOLID_GLASS_PARAMS_BYTES);assert.equal(data.byteLength,272);
 assert.equal(f[51],1);assert.equal(f[55],1);assert.deepEqual([...f.slice(56,59)],[10,11,12]);
 assert.equal(u[60],133);assert.equal(u[61],71);assert.equal(u[62],(35<<16)|9);
 assert.equal(f[63],Math.fround(common.solarRadius));
});
