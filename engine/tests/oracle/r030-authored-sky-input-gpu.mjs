import assert from "node:assert/strict";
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
 const result=await runR030DirectionalMaterialGpu({materialFactory:factory,expectedEmission:expected,verifyPrimaryBack:(rgb)=>rgb.every(Number.isFinite)&&Math.max(...rgb)>.2,setupScene:({scene})=>addAuthoredRectProposal(scene,profile),auditScene:auditAuthoredRectProposal});
 return {...result,profileSourceSha:fixture.sourceSha256,authoredSourceControls:fixture.directionControls,worldSource:"Actual Native authored directional evaluator, real hit/coverage/cache eligibility, not a direct-integral gate"};
}
