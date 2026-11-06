import test from "node:test";
import assert from "node:assert/strict";
import { vsmReceiverDispatch } from "../../.test-dist/render/vsm/VsmReceiverDemandPass.js";
import { vsmSamplingWgsl } from "../../.test-dist/shaders/vsm_sampling.js";
test("full-rate receiver domain and compile-time fixed PCF profiles", () => {
  assert.deepEqual(vsmReceiverDispatch(1920, 1080), [240, 135]);
  assert.deepEqual(vsmReceiverDispatch(65, 49), [9, 7]);
  for (const width of [0, -1, 0.5, NaN]) assert.throws(() => vsmReceiverDispatch(width, 49), RangeError);
  const fast = vsmSamplingWgsl(true, "fast");
  const quality = vsmSamplingWgsl(true, "quality");
  assert.match(fast, /vsm_sample_directional/);
  assert.match(fast, /textureSampleCompareLevel/);
  assert.doesNotMatch(fast, /for \(var tap|vsm_reconstruct|textureGather/);
  assert.match(quality, /tap < 4u/);
});

test("all Gaussian bilinear texels stay inside the complete 4-texel physical gutter", () => {
  let minimum = Infinity,
    maximum = -Infinity;
  for (let sample = 0; sample <= 65536; sample++) {
    const receiver = (sample * 64) / 65536;
    if (receiver === 64) continue;
    const uv = receiver + 0.5,
      s = uv - Math.floor(uv),
      base = Math.floor(uv) - 0.5;
    const w = [3 - 2 * s, 1 + 2 * s],
      u = [(2 - s) / w[0] - 1, s / w[1] + 1];
    assert.ok(Math.abs(w[0] + w[1] - 4) < 1e-12);
    for (const offset of u) {
      const lo = Math.floor(base + offset - 0.5),
        hi = lo + 1;
      minimum = Math.min(minimum, lo);
      maximum = Math.max(maximum, hi);
      assert.ok(lo >= -4 && hi < 68);
    }
  }
  assert.deepEqual([minimum, maximum], [-2, 65]);
});
