import test from "node:test";
import assert from "node:assert/strict";
import {opticalGeometryDelta,opticalReplayGeometryDisjoint} from "../../src/render/gi/OpticalReplayProof.ts";
const command={};
const box=[0,0,0,1,1,1],far=[3,3,3,4,4,4];
function fixture(journal){
 const source={opticalChangesSince:()=>journal};
 const base={source,lease:7,revision:4,address:3,opticsIdentity:4,opticsRevision:5,opticsEpoch:6,omm:7,materialsIdentity:8,materialsRevision:9,materialsContent:10,alphaCoverageIdentity:11,alphaCoverageRevision:12,unresolvedGeometryPresent:false};
 return [base,{...base,revision:journal.toRevision}];
}
const moved={revision:5,physicalSlot:12,kind:"transform",oldWorldAabb:box,newWorldAabb:far};
test("complete geometry publication proves separation from old AND new occluder bounds",()=>{
 const [a,b]=fixture({kind:"ok",fromRevision:4,toRevision:5,entries:[moved]});
 const d=opticalGeometryDelta(a,b,command);assert.ok(d);
 assert.equal(d.packed.length,12);assert.deepEqual([...d.packed.slice(0,4)],[1,1,4,5]);
 assert.equal(opticalReplayGeometryDisjoint([1.5,1.5,1.5,2,2,2],d),false,"swept corridor conservatively rejected");
 assert.equal(opticalReplayGeometryDisjoint(box,d),false);assert.equal(opticalReplayGeometryDisjoint(far,d),false);
 assert.equal(opticalReplayGeometryDisjoint([5,5,5,6,6,6],d),true);
 assert.equal(opticalReplayGeometryDisjoint(null,d),false);
});
test("no stale, partial, unbounded or changed material source can look like an empty transform journal",()=>{
 for(const journal of [
  {kind:"overflow",fromRevision:4,toRevision:5},
  {kind:"ok",fromRevision:4,toRevision:5,entries:[]},
  {kind:"ok",fromRevision:4,toRevision:6,entries:[moved]},
  {kind:"ok",fromRevision:4,toRevision:5,entries:[{...moved,kind:"material"}]},
  {kind:"ok",fromRevision:4,toRevision:5,entries:[{...moved,kind:"visibility"}]},
  {kind:"ok",fromRevision:4,toRevision:5,entries:[{...moved,kind:"structural"}]},
  {kind:"ok",fromRevision:4,toRevision:5,entries:[{...moved,oldWorldAabb:null}]},
  {kind:"ok",fromRevision:4,toRevision:5,entries:[{...moved,newWorldAabb:[0,0,0,NaN,1,1]}]}
 ]){const [a,b]=fixture(journal);assert.equal(opticalGeometryDelta(a,b,command),null);}
 const [a,b]=fixture({kind:"ok",fromRevision:4,toRevision:5,entries:[moved]});
 for(const key of ["lease","address","opticsIdentity","opticsRevision","opticsEpoch","omm","materialsIdentity","materialsRevision","materialsContent","alphaCoverageIdentity","alphaCoverageRevision"]){
  assert.equal(opticalGeometryDelta(a,{...b,[key]:b[key]+1},command),null,key);
 }
 assert.equal(opticalGeometryDelta(a,{...b,unresolvedGeometryPresent:true},command),null);
});
test("fully unchanged publication still requires a valid complete path support",()=>{
 const [a,b]=fixture({kind:"ok",fromRevision:4,toRevision:4,entries:[]});
 const d=opticalGeometryDelta(a,b,command);assert.ok(d);
 assert.equal(opticalReplayGeometryDisjoint(box,d),true);assert.equal(opticalReplayGeometryDisjoint([1,0,0,0,1,1],d),false);
});
