import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GI_CARD_ATLAS_TIERS,
  GI_CARD_MAX_PER_PRODUCT,
  GiCardAtlasAllocator,
  deriveGiAssetCards,
  giCardAtlasBytes,
  giCardAtlasPages,
  giCardSizeForDistance,
  planGiCardAdmission
} from "../../.test-dist/render/gi/GiSurfaceCacheLayout.js";

const small = { size: 256 };

test("GI surface cache: tiers, pages and admitted bytes", () => {
  assert.equal(giCardAtlasPages(GI_CARD_ATLAS_TIERS.performance), 256);
  assert.equal(giCardAtlasPages(GI_CARD_ATLAS_TIERS.quality), 1024);
  // 2048^2 x 16 B + 16k x 64 B card table.
  assert.equal(giCardAtlasBytes(GI_CARD_ATLAS_TIERS.performance), 2048 * 2048 * 16 + 16384 * 64 + 65536 * 8);
});

test("GI surface cache: allocator packs buddies, never overlaps, and frees exactly", () => {
  const allocator = new GiCardAtlasAllocator(small);
  const rects = [];
  for (const size of [128, 64, 64, 32, 8, 8, 16, 64]) {
    const rect = allocator.allocate(size);
    assert.ok(rect !== null, `size ${size}`);
    assert.equal(rect.x % size, 0);
    assert.equal(rect.y % size, 0);
    rects.push(rect);
  }
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i];
      const b = rects[j];
      const overlap = a.x < b.x + b.size && b.x < a.x + a.size && a.y < b.y + b.size && b.y < a.y + a.size;
      assert.ok(!overlap, `rect ${i} overlaps ${j}`);
    }
  }
  // Second 64 and later small cards reuse the partially used page before opening a new one.
  assert.equal(allocator.usedPages, 2);
  const texels = rects.reduce((sum, rect) => sum + rect.size * rect.size, 0);
  assert.equal(allocator.allocatedTexels, texels);
  for (const rect of rects) {
    allocator.free(rect);
  }
  assert.equal(allocator.allocatedTexels, 0);
  assert.equal(allocator.usedPages, 0);
  assert.throws(() => allocator.free(rects[0]), RangeError);
  assert.throws(() => allocator.allocate(24), RangeError);
  assert.throws(() => allocator.allocate(256), RangeError);
});

test("GI surface cache: a full atlas returns null, and a freed hole is reused", () => {
  const allocator = new GiCardAtlasAllocator(small);
  const rects = [];
  for (let i = 0; i < 4; i++) {
    rects.push(allocator.allocate(128));
  }
  assert.equal(allocator.allocate(8), null);
  allocator.free(rects[2]);
  const again = allocator.allocate(32);
  assert.deepEqual([again.x, again.y], [rects[2].x, rects[2].y]);
});

test("GI surface cache: card size by distance has four tiers down to 8", () => {
  assert.deepEqual([4, 12, 24, 48, 200].map(giCardSizeForDistance), [128, 64, 32, 16, 8]);
});

function section(coords, brixelSize = 0.1) {
  return {
    assets: [
      {
        origin: [0, 0, 0],
        flags: 0,
        brixelSize,
        firstBrick: [0, 0, 0],
        brickCount: [coords.length / 3, 0, 0],
        gridBricks: [[64, 64, 64], [32, 32, 32], [16, 16, 16]]
      }
    ],
    brickCoords: Uint16Array.from(coords)
  };
}

test("GI surface cache: a compact asset gets six axis cards with full coverage", () => {
  const coords = [];
  for (let z = 0; z < 2; z++) {
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 2; x++) {
        coords.push(x, y, z);
      }
    }
  }
  const cards = deriveGiAssetCards(section(coords), 0);
  assert.deepEqual(cards.map((card) => card.axis), [0, 1, 2, 3, 4, 5]);
  assert.ok(cards.every((card) => card.coverage === 1 && card.cluster === 0));
  // Brick edge = 7 brixels x 0.1 m.
  assert.ok(Math.abs(cards[0].boxMax[0] - 1.4) < 1e-6);
});

test("GI surface cache: a large merged asset splits into <= 4 m clusters, capped at 64 cards", () => {
  // A 20 m x 0.7 m x 20 m floor slab: 29 x 1 x 29 bricks of 0.7 m.
  const coords = [];
  for (let z = 0; z < 29; z++) {
    for (let x = 0; x < 29; x++) {
      coords.push(x, 0, z);
    }
  }
  const cards = deriveGiAssetCards(section(coords), 0);
  assert.ok(cards.length <= GI_CARD_MAX_PER_PRODUCT);
  const clusters = new Set(cards.map((card) => card.cluster));
  assert.ok(clusters.size > 1);
  for (const card of cards) {
    for (let a = 0; a < 3; a++) {
      assert.ok(card.boxMax[a] - card.boxMin[a] <= 4 * 2 + 1e-9);
    }
  }
  // An uncapped derivation keeps 4 m (5-brick) clusters: 6 x 6 clusters x 6 cards.
  const uncapped = deriveGiAssetCards(section(coords), 0, 1e9);
  assert.equal(new Set(uncapped.map((card) => card.cluster)).size, 36);
  assert.ok(uncapped.every((card) => card.boxMax[0] - card.boxMin[0] <= 4 + 1e-9));
});

test("GI surface cache: admission is nearest first and bounded by the atlas", () => {
  const plan = planGiCardAdmission(
    [
      { instance: 2, cards: 6, distance: 100 },
      { instance: 1, cards: 6, distance: 2 },
      { instance: 3, cards: 6, distance: 2 }
    ],
    small
  );
  // 256^2 holds four 128^2 cards: instance 1 gets 4, instance 3 none at 128, far ones fit at 8^2.
  assert.deepEqual(plan.admitted.slice(0, 4).map((entry) => entry.instance), [1, 1, 1, 1]);
  assert.ok(plan.admitted.every((entry) => entry.instance !== 3));
  assert.equal(plan.admitted.filter((entry) => entry.instance === 2).length, 0);
  assert.equal(plan.rejected, 14);
});
