import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {AppearanceGraphBuilder} from "../../.test-dist/material/AppearanceGraph.js";
import {configureAuthoredIndependentClosure} from "../../.test-dist/material/InternalAuthoredSourceGraph.js";
import {compileCanonicalMaterial} from "../../.test-dist/material/CanonicalMaterial.js";
import {lowerNativeMaterial} from "../../.test-dist/shaders/native/native_material.js";
import {nativePacketMrtShader} from "../../.test-dist/shaders/native/native_packet_visibility.js";
import {sourceIndependentNeedsInstanceScale} from "../../.test-dist/shaders/native/authored_source_closure.js";
import {canUseMicroVisAttr} from "../../.test-dist/shaders/native/native_surface.js";
function makeProgram(kind){
 const m=new StandardMaterial();
 if(kind!=="ordinary") {
  const g=new AppearanceGraphBuilder();for(const [k,v] of Object.entries({_eeClosureDiffuse:[.3,.2,.1],_eeClosureGlossy:[.1,.2,.3],_eeClosureRoughness:.4,_eeClosureDistribution:2}))g.output(k,g.constant(v));
  if(kind==="height"||kind==="object"){
   for(const lobe of ["Diffuse","Glossy"]){g.output("_eeClosure"+lobe+"Height",g.constant(.37));g.output("_eeClosure"+lobe+"Strength",g.constant(.2));g.output("_eeClosure"+lobe+"Distance",g.constant(.1));}
   if(kind==="object")g.output("_eeClosureObjectDisplacement",g.constant(1));
  }
  configureAuthoredIndependentClosure(m,g.build());
 }
 return lowerNativeMaterial(compileCanonicalMaterial(m).appearance);
}
test("R3 source object displacement alone expands frame-instance fragment visibility and retains exact T^T N",()=>{
 for(const kind of ["ordinary","independent","height","object"]){
  const program=makeProgram(kind),needs=kind==="object";assert.equal(sourceIndependentNeedsInstanceScale(program),needs);
  for(const foliageOptics of [false,true])for(const surfaceWeather of [false,true]){
   const cls={sides:3,tier:kind==="ordinary"?"fast":"extended-sparse",masked:false,wind:false,rasterClass:0,physicalSun:false,surfaceWeather,foliageOptics,program,layoutEntries:[],materialEntries:[],frameInputs:new Float32Array(4)};
   const w=nativePacketMrtShader(cls,1,{indexedMrt:true});
   assert.equal(w.groups[0].find(x=>x.binding===3).visibility,needs||foliageOptics?3:1,kind+" actual fragment stage");
   const tail=w.source.slice(w.source.indexOf("fn native_visibility_fragment("));
   const read=/frame_instances\[fragment\.identity\.x\]\.affine_0/.test(tail);assert.equal(read,needs);
   if(needs)assert.match(tail,/length\(vec3f\(dot\(frame_instances\[fragment\.identity\.x\]\.affine_0\.xyz,normal\)/);
  }
  if(kind==="object")assert.equal(canUseMicroVisAttr(program,{compact:true,deferredLighting:true}),false);
  if(kind==="height")assert.equal(canUseMicroVisAttr(program,{compact:true,deferredLighting:true,finalPixel:true}),true);
 }
});
