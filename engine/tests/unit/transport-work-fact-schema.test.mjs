import "../webgpu-test-globals.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync,readdirSync} from "node:fs";
import {fileURLToPath} from "node:url";
import path from "node:path";
import ts from "typescript";
import {RendererInstrumentation,prepareRendererProfile,DEFAULT_RENDERER_DEVTOOLS_BUDGET,
 VSM_COUNTERS,GEOMETRY_COUNTERS,VISIBILITY_COUNTERS,SHADOW_GEOMETRY_COUNTERS} from "../../.test-dist/devtools/RendererInstrumentation.js";
import {DevToolsRuntime} from "../../.test-dist/devtools/DevToolsRuntime.js";
import {CommandDiagnostics} from "../../.test-dist/devtools/CommandDiagnostics.js";
import {bindNativeScopes,unbindNativeScopes,recordNativeFact} from "../../.test-dist/devtools/NativeScopes.js";
import {WORK_FACTS} from "../../.test-dist/devtools/WorkFacts.js";
import {WEATHER_FIELDS,WEATHER_METRICS} from "../../.test-dist/devtools/WeatherMetrics.js";
import {OBSERVATION_METRICS} from "../../.test-dist/devtools/RendererObservations.js";
import {SURFACE_AUDIT_METRICS} from "../../.test-dist/devtools/SurfaceAuditMetrics.js";

const root=fileURLToPath(new URL("../../src/",import.meta.url));
function* files(dir){
 for(const e of readdirSync(dir,{withFileTypes:true})){
  const p=path.join(dir,e.name);
  if(e.isDirectory())yield* files(p); else if(p.endsWith(".ts"))yield p;
 }
}
const ownCall=n=>ts.isIdentifier(n.expression)?n.expression.text:
 ts.isPropertyAccessExpression(n.expression)?n.expression.name.text:"";
const metricArgs={recordNativeFact:1,hostFact:0,requestMetric:1,recordMetric:1,metricIndex:0};
const scopeArgs={beginNativeComputePass:1,beginNativeRenderPass:1,nativeComputeScopeWrites:1,beginCpu:0};
const metricArrays=[VSM_COUNTERS,GEOMETRY_COUNTERS,VISIBILITY_COUNTERS,SHADOW_GEOMETRY_COUNTERS];
// All nonliteral metric arguments are central forwarding/descriptor-driven boundaries.
// A future production emitter of free-form metric names fails here, not in a GPU frame.
const dynamic = {
 "CaptureValidation.ts":new Set(["sample.metricId"]),
 "CommandDiagnostics.ts":new Set(["m.id","id","counter.metric","metric","fact.id"]),
 "DevToolsRuntime.ts":new Set(["this.resolveMetric(metric)","metric"]),
 "GpuMetricReadback.ts":new Set(["field.metric"]),
 "RendererInstrumentation.ts":new Set(["counter.metric","metric",'weather-prefix',"id"]),
};
function values(n,constants,stack=new Set()){
 if(!n)return null;
 if(ts.isStringLiteralLike(n))return [n.text];
 if(ts.isNumericLiteral(n))return [Number(n.text)];
 if(ts.isParenthesizedExpression(n))return values(n.expression,constants,stack);
 if(ts.isConditionalExpression(n)){
  const a=values(n.whenTrue,constants,stack),b=values(n.whenFalse,constants,stack);
  return a&&b?[...a,...b]:null;
 }
 if(ts.isIdentifier(n)&&constants.has(n.text)&&!stack.has(n.text)){
  const copy=new Set(stack);copy.add(n.text);return values(constants.get(n.text),constants,copy);
 }
 return null;
}

test("complete production graph work facts and dynamic metric sources resolve in the actual renderer schema",()=>{
 const owner=new RendererInstrumentation(),catalog=owner.runtime.catalog;
 const runtime=new DevToolsRuntime({sessionId:"schema-fixture",catalog,budget:DEFAULT_RENDERER_DEVTOOLS_BUDGET,automaticDeadlines:false});
 try {
  const facts=new Set(WORK_FACTS.map(m=>m.id));
  const scopeCount=Math.max(...catalog.scopes.map(s=>s.id))+1;
  const actualFacts=new Set(),scopeIds=new Set(),counters=new Set(),dynamicSeen=new Set();
  let factCalls=0,metricCalls=0,scopeCalls=0;
  for(const file of files(root)){
   const relative=path.relative(root,file).split(path.sep).join("/");
   const sf=ts.createSourceFile(file,readFileSync(file,"utf8"),ts.ScriptTarget.Latest,true);
   const constants=new Map();
   function collect(n){
    if(ts.isVariableDeclaration(n)&&ts.isIdentifier(n.name)&&n.initializer&&
       (n.parent.flags&ts.NodeFlags.Const)!==0)constants.set(n.name.text,n.initializer);
    ts.forEachChild(n,collect);
   }collect(sf);
   function visit(n){
    if(ts.isCallExpression(n)){
     const name=ownCall(n),loc=relative+":"+(sf.getLineAndCharacterOfPosition(n.getStart()).line+1);
     if(Object.hasOwn(metricArgs,name)){
      const arg=n.arguments[metricArgs[name]];
      if(arg){
       metricCalls++;
       const resolved=values(arg,constants);
       if(resolved) for(const id of resolved){
        if(typeof id==="string")catalog.metricIndex(id);
        else assert.ok(catalog.metrics[id],loc+" metric ordinal "+id);
        if(name==="recordNativeFact"||name==="hostFact"){
         assert.ok(facts.has(id),loc+" is not a CPU work fact: "+id);
         actualFacts.add(id);factCalls++;
        }
       }else{
        const key=ts.isTemplateExpression(arg)&&arg.head.text==="weather."&&arg.templateSpans.length===1
          &&arg.templateSpans[0].expression.getText()==="name"&&arg.templateSpans[0].literal.text===""
          ?"weather-prefix":arg.getText();
        assert.ok(relative.startsWith("devtools/")&&dynamic[path.basename(file)]?.has(key),loc+" unresolved metric expression "+key);
        dynamicSeen.add(path.basename(file)+":"+key);
       }
      }
     }
     if(Object.hasOwn(scopeArgs,name)){
      const found=values(n.arguments[scopeArgs[name]],constants);
      if(found){for(const id of found){catalog.scope(id);scopeIds.add(id);scopeCalls++;}}
      else {
       // Reviewed scope-only generic command wrappers. Their defaults/consumers are
       // separately covered by the pre-existing native-scope catalog contract.
       assert.ok(
        relative==="framegraph/GPUCommandContext.ts"||
        (relative==="render/environment/PhysicalSkyIblResources.ts"&&n.arguments[1].getText()==="scopeId"),
        loc+" unreviewed native scope argument");
      }
     }
     if(name==="copyCounter"||name==="counterNotApplicable"){
      const field=values(n.arguments[0],constants);
      assert.ok(field?.length,loc+" unknown counter field");
      for(const f of field){assert.ok(VSM_COUNTERS.some(c=>c.field===f),loc+" "+f);counters.add(f);}
     }
    }ts.forEachChild(n,visit);
   }visit(sf);
  }
  assert.ok(factCalls>35&&actualFacts.size>20&&metricCalls>70&&scopeCalls>200);
  assert.ok(dynamicSeen.has("RendererInstrumentation.ts:weather-prefix"));
  // Resolve every descriptor-backed numeric readback and every generated weather name.
  for(const arr of metricArrays)for(const row of arr)assert.equal(catalog.metricIndex(row.id),row.metric);
  for(const [name] of WEATHER_FIELDS)assert.equal(catalog.metrics[catalog.metricIndex("weather."+name)].origin,"gpu");
  for(const m of [...WORK_FACTS,...WEATHER_METRICS,...OBSERVATION_METRICS,...SURFACE_AUDIT_METRICS])assert.equal(catalog.metrics[catalog.metricIndex(m.id)].id,m.id);
  // Execute the actual native fact -> CommandDiagnostics.hostFact -> DevToolsRuntime
  // resolve/record chain for EVERY graph fact, both with work selected and not selected.
  runtime.registerConfiguration({revision:1,outputRevision:1,outputWidth:64,outputHeight:64,
   internalWidth:64,internalHeight:64,cssWidth:null,cssHeight:null,pixelRatio:1,
   renderScale:1,admissionProfile:"latency",temporalPolicy:"none",debugViewId:"none",
   values:[],alteredWorkload:false,alteredReasons:[]});
  for(const enabled of [false,true]){
   const profile=prepareRendererProfile(runtime,{mode:"live",timestampEveryAttempts:1,
    producerGroups:enabled?["work"]:[]});
   runtime.selectProfile(profile);runtime.setMode("live");
   const frame=runtime.beginAttempt({rendererFrameIndex:enabled?2:1,submissionSerial:null,
    topologyId:null,configRevision:1,outputRevision:1,temporalRevision:1,temporalFrameIndex:1});
   assert.ok(frame);
   const diagnostics={owner:{runtime},frame,weatherFacts:new Map()},encoder={};
   bindNativeScopes(encoder,{timing:{},occurrences:new Uint32Array(scopeCount),clockDomain:"cpu-schema",
    topologyId:null,passId:null,fact:(id,value)=>CommandDiagnostics.prototype.hostFact.call(diagnostics,id,value)});
   try{
    for(const id of actualFacts){
     recordNativeFact(encoder,id,1);
    }
    for(const id of actualFacts)CommandDiagnostics.prototype.hostFact.call(diagnostics,id,1);
    assert.equal(diagnostics.weatherFacts.size,enabled?[...actualFacts].filter(x=>x.startsWith("weather.")).length:0);
    // The original failing class must still fail on an unregistered name.
    assert.throws(()=>recordNativeFact(encoder,"refl.thisFactDoesNotExist",1),/Unknown metric/);
   }finally{unbindNativeScopes(encoder);runtime.endAttempt(frame,"aborted");}
  }
  console.log("schema checked",JSON.stringify({factCalls,facts:actualFacts.size,metricCalls,
   dynamicSources:dynamicSeen.size,scopeCalls,scopeIds:scopeIds.size,counters:counters.size}));
 }finally{runtime.dispose();owner.destroy();}
});
