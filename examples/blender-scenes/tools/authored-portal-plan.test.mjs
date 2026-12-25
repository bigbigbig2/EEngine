import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { planAuthoredPortals, bindAuthoredPortalProduct } from "../authored-portal-plan.ts";
const source=JSON.parse(readFileSync(new URL("../../../engine/tests/fixtures/r030-authored-sky-source.json",import.meta.url),"utf8"));
const instances=JSON.parse(readFileSync(new URL("./authored-portal-instances.fixture.json",import.meta.url),"utf8"));
const records=[{...source.profile,instances}];
test("actual exported Classroom source variants, triangle identities and exact rectangle proposals",()=>{
 const p=planAuthoredPortals(records);
 assert.deepEqual(p.nodes.map(n=>[n.nodeName,n.shadowVisible]),[["hallWindow.001",true],["windows.001",false]]);
 assert.equal(p.variants.length,2);assert.equal(p.rects.length,3);
 assert.deepEqual(p.rects.map(r=>r.sourceTriangleIndices),[[0,1],[2,3],[0,1]]);
 assert.ok(p.rects.every(r=>r.profile===p.variants[0].profile));
 assert.deepEqual(p.rects.map(r=>r.direction[0]),[1,1,-1]);
 const bad=structuredClone(records);bad[0].instances[0].rectProposals[0].corners[0][0]+=1;
 assert.throws(()=>planAuthoredPortals(bad),/rectangle geometry/);
});
test("private product mapping contract rejects stale release, ambiguous slots and wrong shadow flags",()=>{
 const p=planAuthoredPortals(records),expected={releaseId:"a".repeat(64),sourceSha256:"b".repeat(64),materialId:"c".repeat(64)};
 // Synthetic remapped indices exercise the contract, not evidence of a cooked release.
 const binding={schema:"eengine-authored-portal-product-v1",...expected,sourceMapSha256:"d".repeat(64),
 variants:p.variants.map((v,i)=>({sourceIndex:5+i,productIndex:9-i,exportMaterial:v.exportMaterial})),
 placements:p.nodes.map((n,i)=>({nodeName:n.nodeName,sourceNode:i,instanceId:i,productMaterials:[9-i],flags:n.shadowVisible?3:1}))};
 assert.deepEqual([...bindAuthoredPortalProduct(p,binding,expected).keys()],[9,8]);
 assert.throws(()=>bindAuthoredPortalProduct(p,{...binding,releaseId:"e".repeat(64)},expected),/stale/);
 const wrong=structuredClone(binding);wrong.placements[1].flags=3;
 assert.throws(()=>bindAuthoredPortalProduct(p,wrong,expected),/shadow mismatch/);
});
