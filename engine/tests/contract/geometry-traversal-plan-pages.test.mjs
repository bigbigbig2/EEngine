import assert from "node:assert/strict";
import test from "node:test";
import { triangleProductFixture, deepProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { GeometryGroupReadiness } from "../../.test-dist/gpu/GeometryGroupReadiness.js";
import { geometryTraversalPlan } from "../../.test-dist/render/GeometryTraversalPlan.js";
import { GeometryTraversalPlanPages } from "../../.test-dist/render/GeometryTraversalPlanPages.js";

function fixture(count = 65) {
  const { descriptor } = triangleProductFixture();
  const readiness = new GeometryGroupReadiness(descriptor);
  readiness.plan([0], []).commit();
  const asset = { descriptor, asset: 0, hierarchyRelocation: 0, bounds: readiness.traversal };
  const inputs = Array.from({ length: count }, (_, instance) => ({ instance, geometry: 0, asset }));
  return { inputs, readiness, asset };
}

function emitted(pages) {
  const seeds = [];
  for (const batch of pages.batches) {
    const page = pages.pages.find((page) => batch.first >= page.offset / 4 &&
      batch.first < (page.offset + page.words) / 4);
    // A merged batch can cross adjacent pages, so collect by global offsets.
    for (let index = batch.first; index < batch.first + batch.count; index++) {
      const owner = pages.pages.find((value) => index >= value.offset / 4 &&
        index < (value.offset + value.plan.seeds.length) / 4);
      assert(owner, `No active seed at global slot ${index}`);
      const local = index * 4 - owner.offset;
      seeds.push(...owner.plan.seeds.subarray(local, local + 4));
    }
    assert(page);
    assert(batch.nodeBound <= 16);
    assert(batch.upperBound <= 128);
  }
  return Uint32Array.from(seeds);
}

test("paged plans preserve every complete seed and exact queue credit across incremental proofs", () => {
  const { inputs } = fixture();
  const pages = new GeometryTraversalPlanPages(inputs, 128, 16, 8);
  assert(pages.update());
  assert.deepEqual(emitted(pages), geometryTraversalPlan(inputs, 128, 16).seeds);
  const untouched = pages.pages[5].plan;
  const storage = pages.pages[0].plan.seeds.buffer;
  inputs[2].certificate = { nodes: new Map([[0, [0, 1]]]), revision: 1 };
  pages.invalidateInput(2);
  assert(pages.update());
  assert.deepEqual(pages.uploads, [pages.pages[0]]);
  assert.equal(pages.pages[5].plan, untouched);
  assert.equal(pages.pages[0].plan.seeds.buffer, storage);
  let expected = geometryTraversalPlan(inputs, 128, 16);
  assert.deepEqual(emitted(pages), expected.seeds);
  assert.equal(pages.clusterBound, expected.clusterBound);
  assert.equal(pages.nodeBound, expected.nodeBound);
  assert(!pages.update());
  assert.equal(pages.uploads.length, 0);
  // A new view or aborted submission must not retain a previous zero credit.
  inputs[2].certificate = undefined;
  pages.invalidateAll();
  assert(pages.update());
  expected = geometryTraversalPlan(inputs, 128, 16);
  assert.deepEqual(emitted(pages), expected.seeds);
  assert.equal(pages.clusterBound, 65);
});

test("readiness revisions invalidate all referencing pages without scanning membership again", () => {
  const { inputs, readiness } = fixture(33);
  const pages = new GeometryTraversalPlanPages(inputs, 128, 16, 8);
  pages.update();
  assert(!pages.boundsChanged());
  readiness.plan([], [0], () => true).commit();
  assert(pages.boundsChanged());
  pages.update();
  let expected = geometryTraversalPlan(inputs, 128, 16);
  assert.deepEqual(emitted(pages), expected.seeds);
  assert.equal(pages.clusterBound, expected.clusterBound);
  readiness.plan([0], []).commit();
  pages.update();
  expected = geometryTraversalPlan(inputs, 128, 16);
  assert.deepEqual(emitted(pages), expected.seeds);
  assert.equal(pages.clusterBound, 33);
});

test("empty worlds and independent page workspaces retain no stale seed ranges", () => {
  const empty = new GeometryTraversalPlanPages([], 128, 16);
  assert(!empty.update());
  assert.equal(empty.seedWords, 0);
  const { inputs } = fixture(9);
  const pages = new GeometryTraversalPlanPages(inputs, 128, 16, 4);
  pages.update();
  const last = pages.pages[2].plan.seeds.slice();
  inputs[0].certifiedEmpty = true;
  pages.invalidateInput(0);
  pages.update();
  assert.deepEqual(pages.pages[2].plan.seeds, last);
  assert.deepEqual(emitted(pages), geometryTraversalPlan(inputs, 128, 16).seeds);
  assert.throws(() => new GeometryTraversalPlanPages(inputs, 128, 16, 0), /page size/);
});

test("page growth relocates and reuploads later seeds, while holes never become GPU work", () => {
  const first = fixture(4);
  const middle = fixture(4);
  const last = fixture(4);
  middle.readiness.plan([], [0], () => true).commit();
  // A real retired root keeps its demand seed. Use an explicit synthetic
  // zero queue bound here to exercise relocation and reserved storage gaps.
  middle.asset.bounds.queueNodes[0] = 0;
  middle.asset.bounds.revision++;
  const inputs = [...first.inputs, ...middle.inputs, ...last.inputs].map((input, index) => ({
    ...input, instance: index
  }));
  const pages = new GeometryTraversalPlanPages(inputs, 128, 16, 4);
  pages.update();
  const oldOffset = pages.pages[2].offset;
  assert.deepEqual(emitted(pages), geometryTraversalPlan(inputs, 128, 16).seeds);
  middle.readiness.plan([0], []).commit();
  pages.update();
  assert(pages.layoutChanged);
  assert(pages.pages[2].offset > oldOffset);
  assert.equal(pages.uploads.length, 3);
  assert.deepEqual(emitted(pages), geometryTraversalPlan(inputs, 128, 16).seeds);
  middle.readiness.plan([], [0], () => true).commit();
  middle.asset.bounds.queueNodes[0] = 0;
  middle.asset.bounds.revision++;
  pages.update();
  assert(!pages.layoutChanged);
  assert.equal(pages.uploads.length, 1);
  assert.equal(pages.pages[1].plan.seeds.length, 0);
  assert.deepEqual(emitted(pages), geometryTraversalPlan(inputs, 128, 16).seeds);
  assert.deepEqual(Array.from(emitted(pages)).filter((_, index) => index % 4 === 0),
    [0, 1, 2, 3, 8, 9, 10, 11]);
});

test("oversize forests split inside a page without losing or duplicating spatial group coverage", () => {
  const { descriptor } = deepProductFixture(20);
  const readiness = new GeometryGroupReadiness(descriptor);
  readiness.plan([0], []).commit();
  const asset = { descriptor, asset: 0, hierarchyRelocation: 0, bounds: readiness.traversal };
  const inputs = Array.from({ length: 9 }, (_, instance) => ({ instance, geometry: 0, asset }));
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
  for (let instance = 0; instance < 9; instance++) {
    for (let group = 0; group < 21; group++) assert(leaves.has(`${instance}/${group}`));
  }
});
