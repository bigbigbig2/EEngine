import test from "node:test";
import assert from "node:assert/strict";
import {giSourcePrimaryScratchLayout} from "../../.test-dist/render/gi/GiSourcePrimary.js";
import {GI_SURFACE_CACHE_U_CELLS_RESPONSE} from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import {resolveVramGovernorOptions} from "../../.test-dist/gpu/GpuVramGovernor.js";

const capacity=GI_SURFACE_CACHE_U_CELLS_RESPONSE*3;
const limits={minStorageBufferOffsetAlignment:256,maxStorageBufferBindingSize:128*1024*1024,maxBufferSize:256*1024*1024};

test("default uncapped renderer admits the same finite canonical world/screen source layout",()=>{
  const governor=resolveVramGovernorOptions();
  assert.equal(governor.budgetBytes,null);
  assert.equal(governor.softWatermarkBytes,null);
  const plan=giSourcePrimaryScratchLayout(capacity,limits,null);
  assert.ok(plan);
  assert.equal(plan.layout.capacity,capacity);
  assert.equal(plan.rayBytes,capacity*48);
  assert.equal(plan.bytes,plan.rayBytes+plan.layout.bytes);
  assert.deepEqual(giSourcePrimaryScratchLayout(capacity,limits),plan);
});

test("real current budget and device limits still reject canonical source scratch",()=>{
  const plan=giSourcePrimaryScratchLayout(capacity,limits,null);
  const budget={currentBytes:1024,ceiling:1024+plan.bytes,underPressure:false};
  assert.ok(giSourcePrimaryScratchLayout(capacity,limits,budget));
  assert.equal(giSourcePrimaryScratchLayout(capacity,limits,{...budget,ceiling:budget.ceiling-1}),null);
  assert.equal(giSourcePrimaryScratchLayout(capacity,limits,{...budget,underPressure:true}),null);
  assert.equal(giSourcePrimaryScratchLayout(capacity,{...limits,maxStorageBufferBindingSize:plan.layout.bytes-1}),null);
  assert.equal(giSourcePrimaryScratchLayout(capacity,{...limits,maxBufferSize:plan.layout.bytes-1}),null);
});
