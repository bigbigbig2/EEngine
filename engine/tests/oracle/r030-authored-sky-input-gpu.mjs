import assert from "node:assert/strict";
import {installR301StaticAuthoredAudit} from "./r301-static-authored-source-gpu.mjs";
import {Mesh} from "../../.test-dist/scene/Mesh.js";
import {Geometry} from "../../.test-dist/geometry/Geometry.js";
import {DrawSide} from "../../.test-dist/material/enums.js";
import {addAuthoredRectProposal,auditAuthoredRectProposal} from "./r030-authored-rect-input-gpu.mjs";
import {runR030DirectionalMaterialGpu} from "./r030-directional-material-gpu.mjs";
import {StandardMaterial} from "../../.test-dist/material/StandardMaterial.js";
import {configureAuthoredPortalMaterial} from "../../.test-dist/material/InternalAuthoredPortalMaterial.js";
import {createAuthoredDirectionalSky,evaluateAuthoredDirectionalSky} from "../../.test-dist/material/InternalAuthoredDirectionalSky.js";

export async function runR030AuthoredSkyInputGpu(){
 const response=await fetch(new URL("../fixtures/r030-authored-sky-source.json",import.meta.url));
 assert.ok(response.ok,"actual authored profile fixture");
 const fixture=await response.json(),profile=createAuthoredDirectionalSky(fixture.profile);
 const factory=(hidden=false)=>{const m=new StandardMaterial();m.name=hidden?"actual-source-window-noncamera":"actual-source-window-primary";configureAuthoredPortalMaterial(m,profile,!hidden);return m};
 const expected=(wo,n)=>evaluateAuthoredDirectionalSky(profile,wo,n,0);
 // Original source-plane/front/back controls remain unchanged. Off their
 // camera and exact-ray ROIs, a genuinely small unbound source and close
 // matte receiver give large cosine solid-angle support without rare draws.
 const smallCenter=[2.8,0,0],half=.12;
 const smallHit=p=>Math.abs(p[0]-smallCenter[0])<half+.002&&Math.abs(p[1])<half+.002&&Math.abs(p[2])<.002;
 const plane=(id,h)=>new Geometry({sourceId:id,indices:new Uint16Array([0,1,2,0,2,3]),attributes:[
  {semantic:"position",data:Float32Array.of(-h,-h,0,h,-h,0,h,h,0,-h,h,0),componentCount:3},
  {semantic:"normal",data:Float32Array.of(0,0,1,0,0,1,0,0,1,0,0,1),componentCount:3},
  {semantic:"uv0",data:Float32Array.of(0,0,1,0,1,1,0,1),componentCount:2}
 ]});
 const result=await runR030DirectionalMaterialGpu({materialFactory:factory,expectedEmission:expected,verifyPrimaryBack:(rgb)=>rgb.every(Number.isFinite)&&Math.max(...rgb)>.2,
  setupScene:({scene})=>{addAuthoredRectProposal(scene,profile);const emitter=Mesh.from(plane("r301-small-unbound-emitter",half),factory());emitter.position.set(...smallCenter);emitter.castShadow=true;
   const matte=new StandardMaterial();matte.diffuse_color.set(.8,.8,.8,1);matte.specular_factor=0;matte.roughness_factor=1;matte.draw_side=DrawSide.Double;
   const receiver=Mesh.from(plane("r301-small-near-white-receiver",.14),matte);receiver.position.set(smallCenter[0],0,-.12);scene.add(emitter,receiver);},
  auditScene:async context=>{
   const direct=await auditAuthoredRectProposal(context);
   const {renderer,view,device}=context,audit=installR301StaticAuthoredAudit({maximumCaptures:3});
   try{for(let i=0;i<6&&audit.captureCount<3;i++){const old=renderer.frame_count,until=performance.now()+10000;while(renderer.frame_count===old&&performance.now()<until){renderer.render(view);await new Promise(r=>setTimeout(r,4));}assert.ok(renderer.frame_count>old,"actual GI source frame did not submit");await device.queue.onSubmittedWorkDone();}
    const raw=await audit.read({unboundNormalAt:({hitP})=>smallHit(hitP)?[0,0,1]:undefined});
    const small=raw.flatMap(r=>r.rows).filter(x=>smallHit(x.hitP)),tuples=raw.flatMap(r=>r.independentTuples).filter(t=>t.sourceHits.every(x=>smallHit(x.hitP)));
    assert.ok(small.length>0,"near-receiver had no actual small authored source hit in fixed three world waves");
    assert.ok(small.every(x=>!x.registered&&x.error!==null&&x.error<.001&&Math.max(...x.actual)>0),"unbound source hit did not retain exact directional Le");
    assert.ok(tuples.length>0,"no complete real small-source cosine tuple");
    assert.ok(tuples.every(t=>t.actual.every((v,k)=>Math.abs(v-t.expected[k])<=1e-5*Math.max(1,t.expected[k]))),"unbound source terminal sample not consumed at original sample normalization");
    return {...direct,smallUnboundStaticGi:{waves:raw.length,sourceHits:small.length,tuples,maximumRelativeError:Math.max(...small.map(x=>x.error)),samples:small.slice(0,16)}};
   }finally{audit.uninstall();}
  }});
 return {...result,profileSourceSha:fixture.sourceSha256,authoredSourceControls:fixture.directionControls,worldSource:"Actual Native authored directional evaluator, real hit/coverage/cache eligibility, not a direct-integral gate"};
}
