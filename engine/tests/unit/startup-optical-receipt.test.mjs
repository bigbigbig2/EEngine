import test from "node:test";
import assert from "node:assert/strict";
import { StartupOpticalReceipt, canCompleteStartupOptical } from "../../.test-dist/render/program/StartupOpticalReceipt.js";

const context = () => ({ command: {}, scene: {}, view: {}, session: {}, frameIndex: 0, sceneEpoch: 1, deviceEpoch: 2 });
const full = (frame, demand={gi:["surface"],reflection:["surface"]}) => {
  const r=new StartupOpticalReceipt(frame,demand), gi=[{},{}], refl=[{},7];
  r.produce("gi",frame.command,gi,true);
  r.consume("gi","surface",frame.command,gi,true);
  r.produce("reflection",frame.command,refl,true);
  r.consume("reflection","surface",frame.command,refl,true);
  return r;
};
test("actual frame zero can complete when all requested production and consumption matches",()=>{
  const s=context(), v=full(s).seal(true,true);
  assert.equal(v.complete,true);assert.equal(v.scope.frameIndex,0);
  assert.equal(canCompleteStartupOptical(v,s),true);
});
test("ready owner or partial fade is not qualified consumption",()=>{
  const s=context(), r=new StartupOpticalReceipt(s,{gi:["surface"]});
  const p=[{}];
  r.produce("gi",s.command,p,true);
  r.consume("gi","surface",s.command,p,false,"actual fade 2816/65535");
  const v=r.seal(true,true);
  assert.equal(v.complete,false);assert.match(v.reasons.join(" "),/2816/);
  assert.equal(canCompleteStartupOptical(v,s),false);
});
test("same count/different GPU product, other command, no actual encode cannot certify",()=>{
  const s=context(), r=new StartupOpticalReceipt(s,{gi:["surface"],fog:["resolve"]});
  const p=[{}];r.produce("gi",s.command,p,true);r.consume("gi","surface",s.command,[{}],true);
  r.produce("fog",{},p,true);r.consume("fog","resolve",s.command,p,true);
  const v=r.seal(true,false);
  assert.equal(v.complete,false);assert.match(v.reasons.join(" "),/wrong producer command/);
  assert.match(v.reasons.join(" "),/identity mismatch/);assert.match(v.reasons.join(" "),/no completed encoding/);
});
test("old read cannot be repaired by a later wave and all consumers of a shared product are required",()=>{
  const s=context(), r=new StartupOpticalReceipt(s,{world:["gi","reflection"]}), p=[{}];
  r.consume("world","gi",s.command,p,true);
  r.produce("world",s.command,p,true);
  r.consume("world","gi",s.command,p,true);
  const v=r.seal(true,true);
  assert.equal(v.complete,false);assert.match(v.reasons.join(" "),/read before production/);
  assert.match(v.reasons.join(" "),/world\/reflection/);
});
test("replaced scope, scene epoch or view rejects a complete old fence",()=>{
  const s=context(), v=full(s).seal(true,true);
  assert.equal(canCompleteStartupOptical(v,{...s,session:{}}),false);
  assert.equal(canCompleteStartupOptical(v,{...s,sceneEpoch:s.sceneEpoch+1}),false);
  assert.equal(canCompleteStartupOptical(v,{...s,view:{}}),false);
  assert.equal(canCompleteStartupOptical(v,s),true);
});
test("bootstrap or authorization-free but unencoded frame stays incomplete",()=>{
  const s=context();
  assert.equal(new StartupOpticalReceipt(s,{}).seal(false,true).complete,false);
  assert.equal(new StartupOpticalReceipt(s,{}).seal(true,false).complete,false);
  assert.equal(new StartupOpticalReceipt(s,{}).seal(true,true).complete,true);
});

