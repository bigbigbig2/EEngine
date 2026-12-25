import test from "node:test";
import assert from "node:assert/strict";
import { authoredHeightNormal, AUTHORED_HEIGHT_BUMP_WGSL } from "../../.test-dist/shaders/authored_height_bump.js";
const eq=(a,b)=>a.forEach((x,i)=>assert.ok(Math.abs(x-b[i])<1e-12,`${a} != ${b}`));
const unit=v=>{const l=Math.hypot(...v);return v.map(x=>x/l);};
const n=[0,0,1], x=[2,0,0], y=[0,3,0];

test("constant heights, zero footprint and zero strength preserve source normal",()=>{
  eq(authoredHeightNormal(n,x,y,[.4,.4,.4],.06,.1,1),n);
  eq(authoredHeightNormal(n,[0,0,0],[0,0,0],[0,1,2],.06,.1,1),n);
  eq(authoredHeightNormal(n,x,y,[0,1,2],0,.1,1),n);
});
test("actual geometric lengths, winding and filtered height govern signed perturbation",()=>{
  // A linear slope of +.5 per world unit in x and -.25 in y.
  const steep=unit([-.05,.025,1]);
  eq(authoredHeightNormal(n,x,y,[0,1,-.75],1,.1,1),steep);
  eq(authoredHeightNormal(n,y,x,[0,-.75,1],1,.1,1),steep);
  eq(authoredHeightNormal(n,x,y,[0,1,-.75],1,-.1,1),unit([.05,-.025,1]));
  eq(authoredHeightNormal(n,x,y,[0,2,-1.5],1,.1,2),steep);
});
test("authored strength blends normals after perturbation normalization, not height scale",()=>{
  const q=unit([-.05,.025,1]);
  eq(authoredHeightNormal(n,x,y,[0,1,-.75],.06,.1,1),unit([.06*q[0],.06*q[1],.94+.06*q[2]]));
  assert.match(AUTHORED_HEIGHT_BUMP_WGSL,/fn ee_authored_height_normal/);
});

import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { configureAuthoredHeightMaterial, AUTHORED_HEIGHT_OUTPUT, AUTHORED_HEIGHT_OUTPUTS } from "../../.test-dist/material/InternalAuthoredHeightMaterial.js";
import { lowerNativeMaterial, projectNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
const { nativeSurfaceMaterialGraph } = await import("../../.test-dist/shaders/native/native_surface.js");
const { nativeTransparencyDescriptor } = await import("../../.test-dist/shaders/native/native_transparency.js");
import { TransparencyMode } from "../../.test-dist/material/enums.js";

test("real canonical primary projection demands three lossless source-channel planes with exactly three height samples each and no ordinary work",()=>{
  const glass=new StandardMaterial();
  glass.transparency_mode=TransparencyMode.Transparent;
  glass.transmission_factor=1;glass.roughness_factor=0;glass.ior_factor=1.45;
  const planes=[0,1,2].map(i=>Texture.fromImageSource({identity:`authored-height-test-${i}`,directory:{schemaVersion:6,planes:[{semantic:"exact-r",target:"r8",addressU:"repeat",addressV:"repeat",constants:[null,0,0,255]}]}}));
  const prior=compileCanonicalMaterial(glass);
  assert.equal(prior.appearance.outputs[AUTHORED_HEIGHT_OUTPUT],undefined);
  configureAuthoredHeightMaterial(glass,planes,.06,.1,1);
  const canonical=compileCanonicalMaterial(glass);
  assert.equal(canonical.transmission,1);
  assert.equal(canonical.appearance.samples.filter(s=>planes.includes(s.binding.texture)).length,3);
  const graph=nativeSurfaceMaterialGraph(canonical.appearance,false,true);
  const program=lowerNativeMaterial(graph);
  assert.equal(program.outputs[AUTHORED_HEIGHT_OUTPUT].length,3);
  const indices=planes.map(t=>graph.samples.findIndex(s=>s.binding.texture===t));
  for(const index of indices){
    assert.ok(index>=0);assert.equal(graph.samples[index].binding.decode,"linear-alpha");
    assert.equal(program.textureQueries[index],3);
  }
  assert.equal(program.inputPointCounts[program.inputs.findIndex(i=>i.name==="uv0")],3);
  const alphaOnly=projectNativeMaterial(program,["alpha"]);
  assert.equal(alphaOnly.outputs[AUTHORED_HEIGHT_OUTPUT],undefined);
  for(const index of indices)assert.doesNotMatch(alphaOnly.source,new RegExp(`let sample_${index}_[012] =`));
  const projected=projectNativeMaterial(program,AUTHORED_HEIGHT_OUTPUTS);
  for(const index of indices)assert.equal((projected.source.match(new RegExp(`let sample_${index}_[012] =`,"g"))??[]).length,3);
  const desc=nativeTransparencyDescriptor(program,[],{unlit:false,physical:false,vsmFilter:"stable-pcf",layers:"refractive"});
  assert.match(desc.source,/ee_authored_height_normal\(normal, pos_dx, pos_dy, authored_h/);
  assert.ok(desc.source.indexOf("let pos_dx = dpdx(")<desc.source.indexOf("let authored_h ="));
  const ordinary=lowerNativeMaterial(nativeSurfaceMaterialGraph(prior.appearance,false,true));
  assert.equal(ordinary.outputs[AUTHORED_HEIGHT_OUTPUT],undefined);
  assert.doesNotMatch(nativeTransparencyDescriptor(ordinary,[],{unlit:false,physical:false,vsmFilter:"stable-pcf",layers:"refractive"}).source,/ee_authored_height_normal/);
  assert.throws(()=>configureAuthoredHeightMaterial(new StandardMaterial(),planes,.06,.1,2),/Unqualified/);
});
