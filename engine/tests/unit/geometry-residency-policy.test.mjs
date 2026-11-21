import assert from "node:assert/strict";
import test from "node:test";
import { geometryResidencyBid, planGeometryReplacement, selectGeometryUnusedHeadroom } from "../../.test-dist/gpu/GeometryResidencyPolicy.js";
import { OffsetAllocator } from "../../.test-dist/gpu/OffsetAllocator.js";

const candidate = (pageId, priority, bytes = 32, category = 3) => ({
  pageId, priority, bytes, category, productGeneration: 1, keepScore: priority
});

test("full-pool headroom reclaims only stale pages, bounded by target bytes and page count", () => {
  const paid = candidate(1, 20);
  const unused = Array.from({ length: 40 }, (_, i) => candidate(i + 2, 0, 32, 0));
  const active = candidate(50, 1, 32, 3);
  const predictive = candidate(51, 100, 32, 0);
  const pages = [paid, active, predictive, ...unused];
  assert.deepEqual(selectGeometryUnusedHeadroom(pages, 0, 8), [], "no target means no reclaim");
  assert.deepEqual(selectGeometryUnusedHeadroom(pages, -64, 8), [], "pending capacity above the target means no reclaim");
  const result = selectGeometryUnusedHeadroom(pages, 256, 64);
  assert.equal(result.length, 8, "the byte target bounds the reclaim");
  assert.equal(result.filter(page => page.category > 0).length, 0, "headroom never spends a live bid");
  assert.equal(result.includes(predictive), false, "a live predictive page is not unused");
  assert.equal(new Set(result).size, result.length);
  assert.equal(result.reduce((sum, page) => sum + page.bytes, 0), 256);
  assert.equal(selectGeometryUnusedHeadroom(pages, 256, 3).length, 3, "the page bound remains effective");
  assert.deepEqual(selectGeometryUnusedHeadroom([paid, active], 256, 8), [], "no stale page means no reclaim");
  assert.equal(selectGeometryUnusedHeadroom(pages, 100000, 1000).length, 40, "the reclaim stops when stale pages run out");
});

test("one incoming bid pays for every victim and requires a complete variable-size fit", () => {
  const pages = [candidate(0, 20), candidate(1, 20), candidate(2, 80)];
  const fits = values => values.reduce((sum, value) => sum + value.bytes, 0) >= 64;
  assert.equal(planGeometryReplacement({ category: 3, priority: 79 }, pages, fits), undefined);
  assert.deepEqual(planGeometryReplacement({ category: 3, priority: 80 }, pages, fits).map(page => page.pageId), [0, 1]);
  assert.equal(planGeometryReplacement({ category: 0, priority: 65535 }, pages, fits), undefined);
  assert.equal(planGeometryReplacement({ category: 2, priority: 65535 }, pages, fits), undefined);
  assert.deepEqual(planGeometryReplacement({ category: 0, priority: 1 }, [candidate(7, 0, 64, 0)], fits).map(page => page.pageId), [7]);
  assert.deepEqual(planGeometryReplacement({ category: 3, priority: 1 }, pages, () => true), []);
  assert.equal(geometryResidencyBid({ priority: 3, currentViewMissing: true, shadow: true }).category, 3);
});

test("fragmented byte totals cannot retire pages unless the real allocator can fit", () => {
  const allocator = new OffsetAllocator(128, 33);
  const leases = Array.from({ length: 8 }, () => allocator.allocate(16));
  const pages = leases.map((lease, pageId) => ({ ...candidate(pageId, 1, 16, 0), lease }));
  const separated = [pages[0], pages[2], pages[4], pages[6]];
  assert.equal(planGeometryReplacement({ category: 3, priority: 100 }, separated,
    values => allocator.canAllocateAfterFree(32, values.map(value => value.lease))), undefined);
  const contiguous = [pages[0], pages[1], pages[3], pages[5]];
  assert.deepEqual(planGeometryReplacement({ category: 3, priority: 100 }, contiguous,
    values => allocator.canAllocateAfterFree(32, values.map(value => value.lease))).map(value => value.pageId), [0, 1]);
  assert.equal(allocator.freeUnits, 0, "preview never changes live allocations");
});

test("pressure-only allocation preview matches real free/allocate across random fragmentation and node exhaustion", () => {
  let seed = 17;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let trace = 0; trace < 160; trace++) {
    const allocator = new OffsetAllocator(257, trace % 2 ? 17 : 65);
    const live = [];
    for (let step = 0; step < 35; step++) {
      if (live.length && random() % 3 === 0) {
        allocator.free(live.splice(random() % live.length, 1)[0]);
      } else {
        const allocation = allocator.allocate(1 + random() % 32);
        if (allocation) live.push(allocation);
      }
    }
    const released = live.filter(() => random() % 2 === 0);
    const requested = 1 + random() % 130;
    const freeBefore = allocator.freeUnits;
    const predicted = allocator.canAllocateAfterFree(requested, released);
    assert.equal(allocator.freeUnits, freeBefore);
    for (const allocation of released) allocator.free(allocation);
    assert.equal(allocator.allocate(requested) !== undefined, predicted, `trace ${trace}, request ${requested}`);
  }
});
