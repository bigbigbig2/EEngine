import test from "node:test";
import assert from "node:assert/strict";
import { vsmReceiverDispatch } from "../../.test-dist/render/vsm/VsmReceiverDemandPass.js";
import { vsmSamplingWgsl } from "../../.test-dist/shaders/vsm_sampling.js";
import { VSM_RECEIVER_GUIDE_BYTES } from "../../.test-dist/gpu/GpuVsmReceiverAbi.js";

test("fixed execution domains cover odd tails, reject adaptive rates and exclude native atlas sampling", () => {
  assert.deepEqual(vsmReceiverDispatch(1920, 1080), [120, 68]);
  assert.deepEqual(vsmReceiverDispatch(65, 49), [5, 4]);
  assert.deepEqual(vsmReceiverDispatch(65, 49, 1), [9, 7]);
  for (const rate of [0, 3, 0.5, NaN]) assert.throws(() => vsmReceiverDispatch(65, 49, rate), RangeError);
  assert.equal(VSM_RECEIVER_GUIDE_BYTES, 32);
  assert.doesNotMatch(
    vsmSamplingWgsl(true, "fast"),
    /textureSampleCompareLevel|textureGather|vsm_sample_directional/,
  );
  assert.match(vsmSamplingWgsl(true, "quality"), /textureSampleCompareLevel/);
  assert.doesNotMatch(vsmSamplingWgsl(), /textureGather|vsm_bilinear_tap|vsm_search_for_blockers/);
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
