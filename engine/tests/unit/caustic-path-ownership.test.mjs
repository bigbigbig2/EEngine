import test from "node:test";
import assert from "node:assert/strict";
import {beginCausticPathClass,advanceCausticPathClass,causticPathOwned,CAUSTIC_PATH_EVENT,CAUSTIC_PATH_ALL_PROOF} from "../../.test-dist/shaders/lighting/caustic_path_ownership.js";
const caster=[42,5,91,12],source=[2,1234,4,8],measure=27,cmd=71,lease=99;
const {transmission:T,reflection:R,other:O}=CAUSTIC_PATH_EVENT;
const receiver=[3,8,19,2],receiverDomain=271;
const proof={receiver,receiverDomain,commandId:cmd,leaseSerial:lease,caster,source,measureDomain:measure,flags:CAUSTIC_PATH_ALL_PROOF};
const start=()=>beginCausticPathClass(true,receiver,receiverDomain);
function path(events){return events.reduce((p,[e,c,entering,q])=>advanceCausticPathClass(p,e,c,entering,q),start());}
test("only true diffuse -> same solid entry/internal reflection/exit may transfer source ownership",()=>{
 const p=path([[T,caster,true,true],[R,caster,false,true],[R,caster,false,true],[T,caster,false,true]]);
 assert.equal(p.phase,3);
 assert.equal(p.interfaces,4);
 assert.equal(causticPathOwned(p,source,measure,cmd,lease,proof),true);
 for(const bad of [
   [[R,caster,true,true]],[[T,caster,true,false]],[[T,caster,true,true],[O,caster,false,true]],
   [[T,caster,true,true],[T,[42,5,91,13],false,true]],[[T,caster,true,true]],
   [[T,caster,true,true],[T,caster,false,true],[T,caster,true,true]]
 ]){
   assert.equal(causticPathOwned(path(bad),source,measure,cmd,lease,proof),false);
 }
 assert.equal(advanceCausticPathClass(beginCausticPathClass(false,receiver,receiverDomain),T,caster,true,true).phase,4);
});
test("positive photon event alone, partial source support, wrong source measure or stale coverage cannot transfer ownership",()=>{
 const p=path([[T,caster,true,true],[T,caster,false,true]]);
 assert.equal(causticPathOwned(p,source,measure,cmd,lease,null),false);
 for(let bit=1;bit<=64;bit*=2){
   assert.equal(causticPathOwned(p,source,measure,cmd,lease,{...proof,flags:proof.flags^bit}),false);
 }
 for(const wrong of [{commandId:cmd+1},{leaseSerial:lease+1},{measureDomain:0},{source:[2,1235,4,8]},{caster:[42,5,91,13]},{receiver:[3,8,19,3]},{receiverDomain:272}]){
   assert.equal(causticPathOwned(p,source,measure,cmd,lease,{...proof,...wrong}),false);
 }
});
