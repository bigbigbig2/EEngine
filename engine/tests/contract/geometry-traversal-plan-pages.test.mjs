import assert from "node:assert/strict";
import test from "node:test";
import { triangleProductFixture, deepProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { GeometryGroupReadiness } from "../../.test-dist/gpu/GeometryGroupReadiness.js";
import { geometryTraversalPlan, geometryTraversalQueueBounds } from "../../.test-dist/render/GeometryTraversalPlan.js";
import { GeometryTraversalPlanPages } from "../../.test-dist/render/GeometryTraversalPlanPages.js";

function fixture(count = 65, factory = triangleProductFixture) {
  const { descriptor } = factory();
  const readiness = new GeometryGroupReadiness(descriptor);
  readiness.plan([0], []).commit();
  const asset = { descriptor, asset: 0, hierarchyRelocation: 0, bounds: readiness.traversal };
  const inputs = Array.from({ length: count }, (_, instance) => ({ instance, geometry: 0, asset }));
  return { inputs, readiness, asset, descriptor };
}

function emitted(pages, nodeCapacity = 16) {
  const seeds = [];
  for (const batch of pages.batches) {
    // A merged batch can cross adjacent pages, so collect by global offsets.
    for (let index = batch.first; index < batch.first + batch.count; index++) {
      const owner = pages.pages.find((value) => index >= value.offset / 4 &&
        index < (value.offset + value.plan.seeds.length) / 4);
      assert(owner, `No active seed at global slot ${index}`);
      const local = index * 4 - owner.offset;
      seeds.push(...owner.plan.seeds.subarray(local, local + 4));
    }
    // A single asset wider than a queue keeps its own batch (the GPU still counts drops).
    assert(batch.nodeBound <= nodeCapacity || batch.count === 1, "a batch's static node wave fits the queue");
    assert(batch.groupBound <= nodeCapacity || batch.count === 1, "a batch's static group queue fits");
    assert(batch.count <= nodeCapacity);
    assert(batch.upperBound <= 128, "the reported static bound is clipped to the ref capacity");
  }
  return Uint32Array.from(seeds);
}

test("root-seed plans emit every admitted root once, batched only by node queue capacity", () => {
  const { inputs, descriptor } = fixture(65);
  const plan = geometryTraversalPlan(inputs, 128, 16);
  const roots = descriptor.rootNodeIds.length;
  assert.equal(plan.seeds.length / 4, 65 * roots);
  assert.equal(plan.nodeBound, 65 * roots);
  assert.equal(plan.batches.reduce((sum, batch) => sum + batch.count, 0), 65 * roots);
  assert(plan.batches.every((batch) => batch.nodeBound <= 16 && batch.maxDepth >= 1));
  // No camera, residency or certificate input: the same instances always
  // produce the same seeds, and the GPU decides visibility and overflow.
  assert.deepEqual(geometryTraversalPlan(inputs, 128, 16), plan);
  assert.throws(() => geometryTraversalPlan(inputs, 64, 16), RangeError);
});

test("paged plans rebuild only invalidated pages and match the whole-world plan", () => {
  const { inputs } = fixture();
  const pages = new GeometryTraversalPlanPages(inputs, 128, 16, 8);
  assert(pages.update());
  assert.deepEqual(emitted(pages), geometryTraversalPlan(inputs, 128, 16).seeds);
  const untouched = pages.pages[5].plan;
  const storage = pages.pages[0].plan.seeds.buffer;
  inputs[2].roleExcluded = true;
  pages.invalidateInput(2);
  assert(pages.update());
  assert.deepEqual(pages.uploads, [pages.pages[0]]);
  assert.equal(pages.pages[5].plan, untouched);
  assert.equal(pages.pages[0].plan.seeds.buffer, storage);
  const expected = geometryTraversalPlan(inputs, 128, 16);
  assert.deepEqual(emitted(pages), expected.seeds);
  assert.equal(pages.nodeBound, expected.nodeBound);
  assert.equal(pages.clusterBound, expected.clusterBound);
  assert(!pages.update());
  assert.equal(pages.uploads.length, 0);
});

test("residency revisions change neither seeds nor batches", () => {
  const { inputs, readiness } = fixture(33);
  const pages = new GeometryTraversalPlanPages(inputs, 128, 16, 8);
  pages.update();
  const batches = pages.batches;
  readiness.plan([], [0], () => true).commit();
  assert.equal(pages.update(), false, "a readiness revision is not a plan change");
  assert.equal(pages.batches, batches);
  readiness.plan([0], []).commit();
  assert.equal(pages.update(), false);
  assert.deepEqual(emitted(pages), geometryTraversalPlan(inputs, 128, 16).seeds);
});

test("empty worlds and independent page workspaces retain no stale seed ranges", () => {
  const empty = new GeometryTraversalPlanPages([], 128, 16);
  assert(!empty.update());
  assert.equal(empty.seedWords, 0);
  const { inputs } = fixture(9);
  const pages = new GeometryTraversalPlanPages(inputs, 128, 16, 4);
  pages.update();
  const last = pages.pages[2].plan.seeds.slice();
  inputs[0].roleExcluded = true;
  pages.invalidateInput(0);
  pages.update();
  assert.deepEqual(pages.pages[2].plan.seeds, last);
  assert.deepEqual(emitted(pages), geometryTraversalPlan(inputs, 128, 16).seeds);
  assert.throws(() => new GeometryTraversalPlanPages(inputs, 128, 16, 0), /page size/);
});

test("page growth relocates and reuploads later seeds, while holes never become GPU work", () => {
  const { inputs } = fixture(12);
  for (let index = 4; index < 8; index++) inputs[index].roleExcluded = true;
  const pages = new GeometryTraversalPlanPages(inputs, 128, 16, 4);
  pages.update();
  const oldOffset = pages.pages[2].offset;
  assert.deepEqual(emitted(pages), geometryTraversalPlan(inputs, 128, 16).seeds);
  for (let index = 4; index < 8; index++) {
    inputs[index].roleExcluded = false;
    pages.invalidateInput(index);
  }
  pages.update();
  assert(pages.layoutChanged);
  assert(pages.pages[2].offset > oldOffset);
  assert.equal(pages.uploads.length, 3);
  assert.deepEqual(emitted(pages), geometryTraversalPlan(inputs, 128, 16).seeds);
  for (let index = 4; index < 8; index++) {
    inputs[index].roleExcluded = true;
    pages.invalidateInput(index);
  }
  pages.update();
  assert(!pages.layoutChanged);
  assert.equal(pages.uploads.length, 1);
  assert.equal(pages.pages[1].plan.seeds.length, 0);
  assert.deepEqual(Array.from(emitted(pages)).filter((_, index) => index % 4 === 0),
    [0, 1, 2, 3, 8, 9, 10, 11]);
});

test("static queue bounds cover first and recovery waves and split batches before any queue overflows", () => {
  const { inputs } = fixture(9, () => deepProductFixture(20));
  const bound = geometryTraversalQueueBounds(inputs[0].asset);
  // The first pass is at most 2 wide here, but a recovery pass may re-enter every
  // rejected node together: the 20 terminal leaves and the deepest node form an
  // antichain of 21 entered at wave 0. Every group node is one group task.
  assert.equal(bound.wave, 21);
  assert.equal(bound.groups, 21);
  const plan = geometryTraversalPlan(inputs, 128, 64);
  assert.equal(plan.batches.reduce((sum, batch) => sum + batch.count, 0), 9);
  for (const batch of plan.batches) {
    assert(batch.nodeBound <= 64 && batch.groupBound <= 64 && batch.upperBound <= 128);
  }
  // Three instances (3 × 21 = 63) fill each 64-entry queue, so exactly 3 batches.
  assert.equal(plan.batches.length, 3);
  // Without the wave/group certificate the roots alone (9) would fit one batch.
  assert.equal(plan.nodeBound, 9);
  // Paged plans merge adjacent pages only while all three bounds fit.
  const pages = new GeometryTraversalPlanPages(inputs, 128, 64, 2);
  pages.update();
  assert(pages.batches.every((batch) => batch.nodeBound <= 64 && batch.groupBound <= 64 && batch.upperBound <= 128));
  assert.deepEqual(emitted(pages, 64), plan.seeds);
});

test("deep forests keep whole roots: every spatial leaf is reachable exactly once", () => {
  const { inputs, descriptor } = fixture(9, () => deepProductFixture(20));
  const pages = new GeometryTraversalPlanPages(inputs, 128, 16, 4);
  pages.update();
  const seeds = emitted(pages);
  assert.deepEqual(seeds, geometryTraversalPlan(inputs, 128, 16).seeds);
  const hierarchy = new DataView(descriptor.hierarchyNodes.buffer);
  const leaves = new Set();
  for (let index = 0; index < seeds.length; index += 4) {
    const instance = seeds[index];
    const pending = [seeds[index + 2]];
    while (pending.length) {
      const node = pending.pop();
      const packed = hierarchy.getUint32(node * 48 + 44, true);
      if (packed & 1) {
        const key = `${instance}/${(packed >>> 1) & 0x7fffff}`;
        assert(!leaves.has(key), `Repeated spatial leaf ${key}`);
        leaves.add(key);
      } else {
        const first = (packed >>> 1) & 0x7ffffff;
        for (let child = 0; child < (packed >>> 28); child++) pending.push(first + child);
      }
    }
  }
  assert.equal(leaves.size, 9 * 21);
});
