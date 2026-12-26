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


test("same-command pending physical qualification cannot certify the startup optical product",async()=>{
  const s=context(),r=new StartupOpticalReceipt(s,{world:["local"],localLights:["surface"]}),w=[{}],l=[{}];
  r.produce("world",s.command,w,true);r.consume("world","local",s.command,w,true);
  r.produce("localLights",s.command,l,true);r.consume("localLights","surface",s.command,l,true);
  r.qualifyGpu("world",s.command,Promise.resolve(true),"geometry missing");
  r.qualifyGpu("localLights",s.command,Promise.resolve(false),"actual local visibility unresolved");
  const preliminary=r.seal(true,true);assert.equal(preliminary.complete,true);
  const final=await r.afterGpu(preliminary);
  assert.equal(final.complete,false);assert.equal(canCompleteStartupOptical(final,s),false);
  assert.equal(final.consumed.includes("localLights"),false);assert.equal(final.consumed.includes("world"),true);
  assert.match(final.reasons.join(" "),/actual local visibility unresolved/);
});
test("all actual qualifications resolve on the same receipt, never its replaced session",async()=>{
  const s=context(),r=new StartupOpticalReceipt(s,{sunShadow:["surface"]}),p=[{}];
  r.produce("sunShadow",s.command,p,true);r.consume("sunShadow","surface",s.command,p,true);
  r.qualifyGpu("sunShadow",s.command,Promise.resolve(true),"sun pending");
  const final=await r.afterGpu(r.seal(true,true));
  assert.equal(canCompleteStartupOptical(final,s),true);assert.equal(canCompleteStartupOptical(final,{...s,session:{}}),false);
});

test("caustics domain distinguishes known-zero and no-demand from pending dependencies",()=>{
  const s=context(),hdr=[{}];
  const rPending=new StartupOpticalReceipt(s,{caustics:["resolve"]});
  rPending.produce("caustics",s.command,hdr,false,"caustics compute pipelines compiling","pending");
  rPending.consume("caustics","resolve",s.command,hdr,false,"caustics compute pipelines compiling","pending");
  const vPending=rPending.seal(true,true);
  assert.equal(vPending.complete,false);
  assert.equal(vPending.domainQualifications.caustics,"pending");

  const rZero=new StartupOpticalReceipt(s,{caustics:["resolve"]});
  rZero.produce("caustics",s.command,hdr,true,"no active solar or punctual illumination","known-zero");
  rZero.consume("caustics","resolve",s.command,hdr,true,"no active solar or punctual illumination","known-zero");
  const vZero=rZero.seal(true,true);
  assert.equal(vZero.complete,true);
  assert.equal(vZero.domainQualifications.caustics,"known-zero");
});

test("pending, invalid, unsupported, and provisional-approx qualifications can never certify startup optical completion",async()=>{
  const nonCertifying=[
    ["pending","shader compiling"],
    ["invalid","corrupted optical input"],
    ["unsupported","exceeds permanent device capability"],
    ["provisional-approx","caustics range-culled or GI provisional hole-fill"]
  ];
  for(const [qual,reason] of nonCertifying){
    // Even if caller mistakenly passes valid=true, non-certifying qualification MUST block certification
    const s=context(),p=[{}];
    const r=new StartupOpticalReceipt(s,{gi:["surface"]});
    r.produce("gi",s.command,p,true,reason,qual);
    r.consume("gi","surface",s.command,p,true,reason,qual);
    const v=r.seal(true,true);
    assert.equal(v.complete,false,`produce/consume with ${qual} must never seal complete`);
    assert.equal(v.domainQualifications.gi,qual);
    assert.equal(canCompleteStartupOptical(v,s),false,`canCompleteStartupOptical must reject ${qual}`);

    // Producer exact-complete + consumer non-certifying MUST downgrade domain and block completion
    const s2=context();
    const r2=new StartupOpticalReceipt(s2,{gi:["surface"]});
    r2.produce("gi",s2.command,p,true,null,"exact-complete");
    r2.consume("gi","surface",s2.command,p,true,reason,qual);
    const v2=r2.seal(true,true);
    assert.equal(v2.complete,false,`consumer ${qual} must block certification`);
    assert.equal(v2.domainQualifications.gi,qual);
    assert.equal(canCompleteStartupOptical(v2,s2),false);

    // Multi-wave repeated consume cannot overwrite an earlier non-certifying wave with exact-complete
    const s3=context();
    const r3=new StartupOpticalReceipt(s3,{gi:["surface"]});
    r3.produce("gi",s3.command,p,true,null,"exact-complete");
    r3.consume("gi","surface",s3.command,p,false,reason,qual);
    r3.consume("gi","surface",s3.command,p,true,null,"exact-complete");
    const v3=r3.seal(true,true);
    assert.equal(v3.complete,false,`later wave exact-complete must not erase earlier ${qual}`);
    assert.equal(v3.domainQualifications.gi,qual);

    // Post-fence qualifyGpu failure with non-certifying qualification must downgrade verdict
    const s4=context();
    const r4=new StartupOpticalReceipt(s4,{gi:["surface"]});
    r4.produce("gi",s4.command,p,true,null,"exact-complete");
    r4.consume("gi","surface",s4.command,p,true,null,"exact-complete");
    r4.qualifyGpu("gi",s4.command,Promise.resolve(false),reason,qual);
    const settled=await r4.afterGpu(r4.seal(true,true));
    assert.equal(settled.complete,false);
    assert.equal(settled.domainQualifications.gi,qual);
    assert.equal(canCompleteStartupOptical(settled,s4),false);
  }

  // Severity ordering across multiple consumers: invalid > unsupported > pending > provisional-approx
  const s=context(),w=[{}];
  const r=new StartupOpticalReceipt(s,{world:["gi","reflection","glass"]});
  r.produce("world",s.command,w,true,null,"exact-complete");
  r.consume("world","gi",s.command,w,false,"provisional","provisional-approx");
  r.consume("world","reflection",s.command,w,false,"unsupported cap","unsupported");
  r.consume("world","glass",s.command,w,false,"pending build","pending");
  const v=r.seal(true,true);
  assert.equal(v.complete,false);
  assert.equal(v.domainQualifications.world,"unsupported");

  // Unknown JS runtime qualification strings sanitize to "invalid" (never undefined severity)
  const sUnknown = context(), pUnknown = [{}];
  const rUnknown = new StartupOpticalReceipt(sUnknown, { gi: ["surface"] });
  rUnknown.produce("gi", sUnknown.command, pUnknown, true, null, "exact-complete");
  rUnknown.consume("gi", "surface", sUnknown.command, pUnknown, true, null, "exact-complete");
  rUnknown.consume("gi", "surface", sUnknown.command, pUnknown, true, "bogus", "partial");
  const vUnknown = rUnknown.seal(true, true);
  assert.equal(vUnknown.complete, false);
  assert.equal(vUnknown.domainQualifications.gi, "invalid");

  // Empty consumer array on demanded domain fails closed instead of silently dropping demand
  const sEmpty = context();
  const rEmpty = new StartupOpticalReceipt(sEmpty, { gi: [] });
  const vEmpty = rEmpty.seal(true, true);
  assert.equal(vEmpty.complete, false);
  assert.ok(vEmpty.reasons.some((msg) => msg.includes("no consumers")));

  // Dynamic post-fence qualifyGpu outcome overrides static failureQualification
  const sDyn = context(), pDyn = [{}];
  const rDyn = new StartupOpticalReceipt(sDyn, { gi: ["surface"] });
  rDyn.produce("gi", sDyn.command, pDyn, true, null, "exact-complete");
  rDyn.consume("gi", "surface", sDyn.command, pDyn, true, null, "exact-complete");
  rDyn.qualifyGpu(
    "gi",
    sDyn.command,
    Promise.resolve({
      ok: false,
      failureQualification: "pending",
      reason: "unresolved indoor gaps without provisional fill"
    }),
    "fallback reason",
    "provisional-approx"
  );
  const vDyn = await rDyn.afterGpu(rDyn.seal(true, true));
  assert.equal(vDyn.complete, false);
  assert.equal(vDyn.domainQualifications.gi, "pending");
  assert.ok(vDyn.reasons.some((msg) => msg.includes("unresolved indoor gaps")));
});
