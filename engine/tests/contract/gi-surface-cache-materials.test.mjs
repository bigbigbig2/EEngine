import assert from "node:assert/strict";
import test from "node:test";

globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 4 };
globalThis.GPUShaderStage ??= { COMPUTE: 4 };

const { GiSurfaceCache } = await import("../../.test-dist/render/gi/GiSurfaceCache.js");
const { GiRenderer } = await import("../../.test-dist/render/gi/GiRenderer.js");

/*
 * GI P3-S1 S2: a new Native material publication (scene revision) marks every
 * admitted card pending again (re-capture), without evicting any card.
 */

function device() {
  return {
    lost: new Promise(() => {}),
    limits: { maxTextureDimension2D: 8192 },
    createBuffer: ({ size }) => ({ size, destroy() {} }),
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    queue: { writeBuffer() {} }
  };
}

function command(gpu) {
  return { closed: false, device: gpu, observeSubmission() {} };
}

function cacheWithCards() {
  const coords = [];
  for (let z = 0; z < 2; z++) for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) coords.push(x, y, z);
  const section = {
    assets: [{ origin: [0, 0, 0], flags: 0, brixelSize: 0.1, firstBrick: [0, 0, 0], brickCount: [8, 0, 0], gridBricks: [[64, 64, 64], [32, 32, 32], [16, 16, 16]] }],
    brickCoords: Uint16Array.from(coords)
  };
  const gpu = device();
  const cache = new GiSurfaceCache(gpu);
  const transform = Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  assert.equal(
    cache.prepare({
      assets: [{ key: "a", section, asset: 0 }],
      instances: [{ asset: 0, transform, boundsMin: [0, 0, 0], boundsMax: [1.4, 1.4, 1.4] }],
      camera: [3, 0, 0]
    }),
    true
  );
  cache.encode(command(gpu));
  assert.ok(cache.cards.length > 0);
  cache.markCaptured(cache.cards, 5);
  assert.equal(cache.evidence().pendingCards, 0);
  return cache;
}

test("GI surface cache: invalidateMaterials marks every card pending and evicts none", () => {
  const cache = cacheWithCards();
  const count = cache.cards.length;
  cache.invalidateMaterials();
  assert.equal(cache.cards.length, count);
  assert.equal(cache.evidence().pendingCards, count);
});

test("GI renderer: a material revision change (not publication identity) re-captures all cards", () => {
  const cache = cacheWithCards();
  const graphics = { device: device(), gpu_scene: {}, resource_accounting: { created: () => ({}), destroyed() {} } };
  const renderer = new GiRenderer(graphics, 1, { enabled: true, profile: "performance", contactOcclusion: 0 });
  renderer.world = { surfaceCache: cache };
  const publication = { id: "p" };
  const scene = { revision: 1, publication };
  const input = { runtime: { nativeMaterials: scene } };
  assert.equal(renderer.materials(input), publication);
  cache.markCaptured(cache.cards, 6);
  // Same revision: cards stay captured.
  assert.equal(renderer.materials(input), publication);
  assert.equal(cache.evidence().pendingCards, 0);
  // New revision, even with the same publication object: all cards pending.
  scene.revision = 2;
  renderer.materials(input);
  assert.equal(cache.evidence().pendingCards, cache.cards.length);
  // No Native scene: null publication.
  assert.equal(renderer.materials({ runtime: { nativeMaterials: null } }), null);
});
