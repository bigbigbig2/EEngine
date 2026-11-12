import assert from "node:assert/strict";
import test from "node:test";
import { planBufferUpload } from "../../.test-dist/framegraph/BufferUploadPlan.js";

function applyPlan(regions) {
  const plan = planBufferUpload(regions);
  const staging = new Uint8Array(plan.bytes);
  let offset = 0;
  for (const region of plan.regions) {
    staging.set(region.bytes, offset);
    offset += region.bytes.length;
  }
  for (const copy of plan.copies) {
    copy.destination.bytes.set(staging.subarray(copy.sourceOffset, copy.sourceOffset + copy.byteLength), copy.destinationOffset);
  }
  return plan;
}

test("unordered adjacent page locations merge without writing untouched flag gaps", () => {
  const destination = { size: 512, bytes: new Uint8Array(512).fill(73) };
  const regions = [64, 0, 32, 300, 396].map((offset, index) => ({
    destination, destinationOffset: offset,
    bytes: new Uint8Array(index < 3 ? 32 : 4).fill(index + 1)
  }));
  const expected = destination.bytes.slice();
  for (const region of regions) expected.set(region.bytes, region.destinationOffset);
  const plan = applyPlan(regions);
  assert.equal(plan.copies.length, 3);
  assert.equal(plan.bytes, 104);
  assert.deepEqual(destination.bytes, expected);
});

test("overlap keeps caller write ordering across multiple destination buffers", () => {
  const first = { size: 48, bytes: new Uint8Array(48).fill(91) };
  const second = { size: 48, bytes: new Uint8Array(48).fill(91) };
  const regions = [
    { destination: first, destinationOffset: 8, bytes: new Uint8Array(16).fill(1) },
    { destination: second, destinationOffset: 0, bytes: new Uint8Array(4).fill(8) },
    { destination: first, destinationOffset: 0, bytes: new Uint8Array(16).fill(2) },
    { destination: first, destinationOffset: 16, bytes: new Uint8Array(8).fill(3) }
  ];
  const expected = new Uint8Array(48).fill(91);
  for (const region of regions) if (region.destination === first) expected.set(region.bytes, region.destinationOffset);
  applyPlan(regions);
  assert.deepEqual(first.bytes, expected);
  assert.deepEqual(second.bytes.slice(0, 8), Uint8Array.of(8, 8, 8, 8, 91, 91, 91, 91));
});

test("empty, invalid alignment and out-of-range uploads fail before encoding", () => {
  assert.equal(planBufferUpload([]).copies.length, 0);
  for (const [offset, length] of [[-4, 4], [2, 4], [0, 0], [0, 3], [16, 4], [NaN, 4]]) {
    assert.throws(() => planBufferUpload([{ destination: { size: 16 }, destinationOffset: offset, bytes: new Uint8Array(length) }]), /aligned destination/);
  }
});
