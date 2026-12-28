import test from "node:test";
import assert from "node:assert/strict";
import {GlassReceiverBatchLease} from "../../src/render/lighting/GlassReceiverBatch.ts";
const command={id:9,closed:false};
const batch=(overrides={})=>Object.freeze({domain:"glass",command,commandId:9,receiverBase:0,laneCapacity:64,conservativeReceiverCount:63,compactFacts:false,compactMaterials:false,extensionCounter:null,...overrides});
test("actual current batch must be serviced and consumed once before scratch reuse",()=>{
 const owner=new GlassReceiverBatchLease(command),a=batch(),b=batch({receiverBase:64,conservativeReceiverCount:11});
 assert.equal(owner.publish(a),a);
 assert.throws(()=>owner.publish(b));assert.throws(()=>owner.beginConsume(a));assert.throws(()=>owner.beginService(b));
 owner.beginService(a);assert.throws(()=>owner.beginService(a));assert.throws(()=>owner.finishConsume(a));
 owner.beginConsume(a);assert.throws(()=>owner.beginConsume(a));assert.throws(()=>owner.finishConsume(b));
 owner.finishConsume(a);assert.throws(()=>owner.finishConsume(a));assert.equal(owner.publish(b),b);
 owner.beginService(b);owner.beginConsume(b);owner.finishConsume(b);owner.requireIdle();
});
test("no stale command or impossible conservative count can acquire a batch lease",()=>{
 const owner=new GlassReceiverBatchLease(command);
 for(const b of [batch({command:{id:9,closed:false}}),batch({commandId:8}),batch({receiverBase:-1}),batch({laneCapacity:0}),batch({conservativeReceiverCount:65}),batch({compactFacts:true}),batch({compactFacts:true,compactMaterials:true})])assert.throws(()=>owner.publish(b));
 const closed={id:9,closed:true};assert.throws(()=>new GlassReceiverBatchLease(closed).publish(batch({command:closed})));
});
