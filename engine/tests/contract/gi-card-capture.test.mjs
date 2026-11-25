import assert from "node:assert/strict";
import test from "node:test";

globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16, COPY_DST: 2, COPY_SRC: 1 };
globalThis.GPUShaderStage ??= { COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { UNIFORM: 64, STORAGE: 128, COPY_SRC: 4, COPY_DST: 8 };

const { GiSurfaceCache } = await import("../../.test-dist/render/gi/GiSurfaceCache.js");
const { planGiCardCapture, giCardView, giCardClipFromAsset } = await import("../../.test-dist/render/gi/GiCardCapture.js");

/* GI P3-S1 S5: budgeted pending cards are planned, given a card view, and leave pending. */

function device() {
  return {
    lost: new Promise(() => {}),
    limits: { maxTextureDimension2D: 8192 },
    createBuffer: ({ size }) => ({ size, destroy() {} }),
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    queue: { writeBuffer() {}, writeTexture() {} }
  };
}

function cache() {
  const coords = [];
  for (let z = 0; z < 2; z++) for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) coords.push(x, y, z);
  const section = {
    assets: [{ origin: [0, 0, 0], flags: 0, brixelSize: 0.1, firstBrick: [0, 0, 0], brickCount: [8, 0, 0], gridBricks: [[64, 64, 64], [32, 32, 32], [16, 16, 16]] }],
    brickCoords: Uint16Array.from(coords)
  };
  const gpu = device();
  const c = new GiSurfaceCache(gpu);
  const transform = Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1]);
  assert.equal(c.prepare({ assets: [{ key: "a", section, asset: 0 }], instances: [{ asset: 0, transform, boundsMin: [2, 0, 0], boundsMax: [3.4, 1.4, 1.4] }], camera: [6, 0, 0] }), true);
  c.encode({ closed: false, device: gpu, observeSubmission() {} });
  return c;
}

test("GI card capture: budget-limited plan takes pending cards; markCaptured clears pending", () => {
  const c = cache();
  const n = c.cards.length;
  assert.ok(n > 1);
  assert.equal(c.evidence().pendingCards, n);
  const one = c.cards[0].atlasRect.size ** 2;
  const plan = planGiCardCapture(c.cards, one, 64);
  assert.equal(plan.length, 1);
  c.markCaptured(plan, 7);
  assert.equal(c.cards[0].lastCaptureFrame, 7);
  assert.equal(c.evidence().pendingCards, n - 1);
  const rest = planGiCardCapture(c.cards);
  assert.equal(rest.length, n - 1);
  assert.ok(!rest.includes(c.cards[0]));
  c.markCaptured(rest, 8);
  assert.equal(c.evidence().pendingCards, 0);
  assert.equal(planGiCardCapture(c.cards).length, 0);
});

test("GI card capture: card view maps the card box onto clip [-1,1]^2 x [0,1]", () => {
  const c = cache();
  for (const card of c.cards) {
    const clip = giCardClipFromAsset(card);
    const { boxMin, boxMax } = card.desc;
    for (const p of [boxMin, boxMax]) {
      for (let r = 0; r < 3; r++) {
        const v = clip[r] * p[0] + clip[4 + r] * p[1] + clip[8 + r] * p[2] + clip[12 + r];
        assert.ok(v >= (r === 2 ? -1e-5 : -1 - 1e-5) && v <= 1 + 1e-5, `axis ${card.desc.axis} row ${r} = ${v}`);
      }
    }
    const view = giCardView(card);
    assert.equal(view.length, 40);
    // World translation +2 in x: world point (boxMin + t) projects like asset boxMin.
    const w = [boxMin[0] + 2, boxMin[1], boxMin[2]];
    const a = [0, 1, 2].map((r) => clip[r] * boxMin[0] + clip[4 + r] * boxMin[1] + clip[8 + r] * boxMin[2] + clip[12 + r]);
    const b = [0, 1, 2].map((r) => view[r] * w[0] + view[4 + r] * w[1] + view[8 + r] * w[2] + view[12 + r]);
    for (let r = 0; r < 3; r++) assert.ok(Math.abs(a[r] - b[r]) < 1e-4);
  }
});
