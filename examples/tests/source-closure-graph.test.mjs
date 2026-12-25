import test from "node:test";
import assert from "node:assert/strict";
import {lowerIndependentClosureGraph} from "../blender-scenes/source-closure-graph.ts";
import {evaluateAppearanceOperation} from "../../engine/src/material/AppearanceGraph.ts";
const socket=(identifier,value,links=[])=>({identifier,value,links});
const node=(name,type,inputs,more={})=>({name,type,inputs,...more});
const source=(linked=false)=>({kind:"independent-closure-mix",material:"proof",surfaceNode:"Mix",factor:.02,lobes:[{slot:1,node:"D"},{slot:2,node:"G"}],sourceNodes:[
 node("D","ShaderNodeBsdfDiffuse",[socket("Color",[.1,.2,.3,1],linked?[["RGB","Color"]]:[]),socket("Normal",[0,0,0]),socket("Roughness",0)]),
 node("G","ShaderNodeBsdfAnisotropic",[socket("Color",[.8,.6,.4,1]),socket("Normal",[0,0,0]),socket("Tangent",[0,0,0]),socket("Rotation",0),socket("Anisotropy",0),socket("Roughness",.3)],{distribution:"BECKMANN"}),
 node("Mix","ShaderNodeMixShader",[socket("Fac",.02),socket("Shader",null,[["D","BSDF"]]),socket("Shader_001",null,[["G","BSDF"]])]),node("RGB","ShaderNodeRGB",[])
]});
const evalConstants=graph=>{
 const values=[];
 for(const n of graph.nodes){
   if(n.kind==="constant")values.push(n.value.map(Math.fround));
   else if(n.kind==="operation")values.push(Array.from({length:n.width},(_,i)=>evaluateAppearanceOperation(n.op,n.args.map(a=>values[a][values[a].length===1?0:i]),n.sourceCurve)));
   else if(n.kind==="swizzle")values.push(n.channels.map(ch=>values[n.source][ch]));
   else if(n.kind==="combine")values.push(n.sources.flatMap(i=>values[i]));
   else throw Error("Unexpected dynamic input");
 }
 return Object.fromEntries(Object.entries(graph.outputs).map(([k,i])=>[k,values[i]]));
};
test("exact weight split, roughness and distribution retain independent semantics",()=>{
 const r=evalConstants(lowerIndependentClosureGraph(source()));
 assert.deepEqual(r._eeClosureDiffuse,[.1,.2,.3].map(x=>Math.fround(Math.fround(x)*Math.fround(.98))));
 assert.deepEqual(r._eeClosureGlossy,[.8,.6,.4].map(x=>Math.fround(Math.fround(x)*Math.fround(.02))));
 assert.deepEqual(r._eeClosureRoughness,[Math.fround(.3)]);assert.deepEqual(r._eeClosureDistribution,[2]);
});
test("linked RGB must use digest-qualified supplement output, never socket fallback",()=>{
 assert.equal(lowerIndependentClosureGraph(source(true)),undefined);
 const extra={nodeFields:{RGB:{outputDefaults:{Color:[.9,.4,.2,1]}}}};
 const r=evalConstants(lowerIndependentClosureGraph(source(true),extra));
 assert.deepEqual(r._eeClosureDiffuse,[.9,.4,.2].map(x=>Math.fround(Math.fround(x)*Math.fround(.98))));
});
test("unsupported displacement and linked normal cannot be called equivalent",()=>{
 const s=source();s.sourceNodes.push(node("Out","ShaderNodeOutputMaterial",[socket("Displacement",[0,0,0],[["Unknown","Value"]])]));
 assert.equal(lowerIndependentClosureGraph(s),undefined);
 const t=source();t.sourceNodes[0].inputs[1].links=[["Unknown","Normal"]];
 assert.equal(lowerIndependentClosureGraph(t),undefined);
});

test("exact encoded source color decodes after filtering",()=>{
 const mid=evaluateAppearanceOperation("source-srgb",[.5]);
 assert.ok(Math.abs(mid-.21404114)<2e-7);
 assert.ok(mid<.3); // decoding endpoints then filtering would give .5.
});
test("exact Cycles curve table interpolates source knots and extrapolates",()=>{
 const v=Array.from({length:257},(_,i)=>Math.fround((i/256)**2));
 const curve={min:0,max:1,extrapolate:true,values:v};
 const e=x=>evaluateAppearanceOperation("source-curve",[Math.fround(x)],curve);
 for(let i=0;i<=256;i++)assert.equal(e(i/256),v[i]);
 const between=(73.5/256);
 assert.equal(e(between),Math.fround(Math.fround(v[73]*.5)+Math.fround(v[74]*.5)));
 assert.equal(e(-1/256),Math.fround(v[0]-v[1]));
 assert.equal(e(1+1/256),Math.fround(v[256]+Math.fround(v[256]-v[255])));
});
test("source RGB Curves node keeps independently selected lobe values",()=>{
 const s=source();s.sourceNodes[0].inputs[0].links=[["Curve","Color"]];
 s.sourceNodes.push(node("Curve","ShaderNodeRGBCurve",[socket("Color",[.25,.5,.75,1]),socket("Fac",1)]));
 const table=Array.from({length:257},(_,i)=>[Math.fround(i/256),Math.fround((i/256)**2),Math.fround(i/256)]);
 const extra={nodeFields:{Curve:{curveTable:{min:0,max:1,extrapolate:true,table},curveMapping:{tone:"STANDARD",blackLevel:[0,0,0],whiteLevel:[1,1,1]}}}};
 const graph=lowerIndependentClosureGraph(s,extra);assert.ok(graph);
 assert.equal(graph.nodes.filter(n=>n.op==="source-curve").length,3);
 assert.deepEqual(evalConstants(graph)._eeClosureDiffuse,[.25,.25,.75].map(x=>Math.fround(Math.fround(x)*Math.fround(.98))));
});
