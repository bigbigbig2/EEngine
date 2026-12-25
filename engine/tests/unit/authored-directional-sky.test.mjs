import test from "node:test";import assert from "node:assert/strict";import fs from "node:fs";
import {AppearanceGraphBuilder} from "../../.test-dist/material/AppearanceGraph.js";
import {compileAppearanceGraph} from "../../.test-dist/material/AppearanceGraphCompiler.js";
import {evaluateCompiledAppearance} from "../../.test-dist/material/AppearanceGraphEvaluation.js";
import {lowerNativeMaterial,projectNativeMaterial} from "../../.test-dist/shaders/native/native_material.js";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {configureAuthoredPortalMaterial} from "../../.test-dist/material/InternalAuthoredPortalMaterial.js";
import {AUTHORED_SKY_INPUT,AUTHORED_SKY_WORDS,createAuthoredDirectionalSky,evaluateAuthoredDirectionalSky} from "../../.test-dist/material/InternalAuthoredDirectionalSky.js";
import {RAY_MATERIAL_INPUT} from "../../.test-dist/shaders/native/native_ray_material_context.js";
const fixture=JSON.parse(fs.readFileSync(new URL("../fixtures/r030-authored-sky-source.json",import.meta.url),"utf8"));
const profile=createAuthoredDirectionalSky(fixture.profile);
function world(v){return [v[0],v[2],-v[1]];}
test("authored private source is evaluated from real outgoing/front and exact source curve samples",()=>{
  assert.equal(profile.words.length,AUTHORED_SKY_WORDS);
  const material=new StandardMaterial();configureAuthoredPortalMaterial(material,profile,true);
  const graph=material.appearance_definition.graph,compiled=compileAppearanceGraph(graph),native=lowerNativeMaterial(compiled);
  assert.equal(native.inputs.some(v=>v.name===AUTHORED_SKY_INPUT),false,"never expect caller-supplied radiance");
  assert.ok(native.inputs.some(v=>v.name===RAY_MATERIAL_INPUT.outgoing));
  assert.ok(native.inputs.some(v=>v.name===RAY_MATERIAL_INPUT.geometricNormal));
  assert.deepEqual(native.constants.slice(0,AUTHORED_SKY_WORDS),profile.words);
  assert.equal((native.source.match(/let ee_sky_ray_0 = ee_authored_sky_le/g)||[]).length,1);
  for(const r of fixture.directionControls){
    const wo=world(r.actualVector),n=wo.map(x=>-x),a=evaluateAuthoredDirectionalSky(profile,wo,n,0);
    const result=evaluateCompiledAppearance(compiled,{inputs:{[RAY_MATERIAL_INPUT.outgoing]:wo,[RAY_MATERIAL_INPUT.geometricNormal]:n,[RAY_MATERIAL_INPUT.front]:[0]},sample:()=>{throw Error("not a fitted texture")}});
    for(let k=0;k<3;k++){assert.ok(Math.abs(a[k]-r.mean[k])<0.0001,r.name+" "+a+" vs "+r.mean);assert.ok(Math.abs(result.emissive[k]-a[k])<1e-5);}
  }
  assert.deepEqual(evaluateAuthoredDirectionalSky(profile,[0,0,1],[0,0,1],1),[0,0,0]);
  const coverage=projectNativeMaterial(native,["alpha"]);
  assert.ok(!coverage.source.includes("let ee_sky_ray_0 ="),"exact front coverage does not evaluate emission");
  const ordinary=new AppearanceGraphBuilder();ordinary.output("emissive",ordinary.constant([.2,.3,.4]));
  const normal=lowerNativeMaterial(compileAppearanceGraph(ordinary.build()));
  assert.ok(!normal.source.includes("ee_authored_sky_le")&&normal.constants.length<AUTHORED_SKY_WORDS);
});
test("unbound, stale or malformed authored source is rejected, not substituted",()=>{
  const broken=structuredClone(fixture.profile);broken.evaluation.coefficientBlob="stale";
  assert.throws(()=>createAuthoredDirectionalSky(broken),/Unqualified/);
  const b=new AppearanceGraphBuilder();b.output("emissive",b.input(AUTHORED_SKY_INPUT,3,"geometry"));
  assert.throws(()=>compileAppearanceGraph(b.build()),/exact private source/);
});
