import assert from "node:assert/strict";
import test from "node:test";
import { scgiDemandMultiplier } from "../../.test-dist/render/gi/ScgiDemand.js";

test("SCGI demand is a bounded exact full-domain bijection at odd and segmented extents", () => {
  for (const [width, height] of [
    [1, 1],
    [2, 3],
    [7, 5],
    [65, 65],
    [1280, 720],
    [1707, 811],
    [1920, 1080],
    [4096, 2160]
  ]) {
    const w = Math.ceil(width / 2),
      h = Math.ceil(height / 2),
      n = w * h;
    const multiplier = scgiDemandMultiplier(n, w),
      seen = new Uint8Array(n);
    assert.ok(BigInt(n - 1) * BigInt(multiplier) <= 0xffffffffn);
    for (let i = 0; i < n; i++) {
      const permuted = Number((BigInt(i) * BigInt(multiplier)) % BigInt(n));
      assert.equal(seen[permuted], 0);
      seen[permuted] = 1;
    }
    assert.ok(seen.every(Boolean));
  }
});

test("SCGI demand preserves Q, retry phase, spatial distribution and bounded-cycle fairness", () => {
  const n = 640 * 360,
    multiplier = scgiDemandMultiplier(n, 640),
    q = 8192;
  const visits = new Uint16Array(n),
    frames = Math.ceil(n / q),
    rows = new Set();
  for (let frame = 0; frame < frames; frame++) {
    const first = (frame * q) % n;
    let count = 0;
    for (let i = 0; i < n; i++) {
      const permuted = (i * multiplier) % n;
      const priority = permuted >= first ? permuted - first : n - (first - permuted);
      if (priority < q) {
        count++;
        visits[i]++;
        if (frame === 0) rows.add(Math.floor(i / 640));
      }
    }
    assert.equal(count, q);
  }
  assert.equal(rows.size, 360, "one budget covers every row, not a horizontal scan strip");
  assert.ok(visits.every((x) => x >= 1 && x <= 2));
  assert.equal(scgiDemandMultiplier(n, 640), multiplier, "abort/retry does not randomize the permutation");
  assert.equal(scgiDemandMultiplier(0xffffffff, 65535), 1);
  assert.throws(() => scgiDemandMultiplier(0, 1), /domain/);
});
