import assert from "node:assert/strict";
import test from "node:test";
test("Independent temporal metric: measureEdgeWobbleRms passes ideal shift-invariant AA and catches stairstep & 0.05px wobble", async () => {
  const { measureEdgeWobbleRms } = await import("../oracle/lib/tsr-slanted-edge-metrics.mjs");
  const W = 144;
  const H = 192;
  const slope = Math.tan((5 * Math.PI) / 180);
  const erf = (x) => {
    const s = x < 0 ? -1 : 1;
    const ax = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * ax);
    return s * (1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-ax * ax));
  };
  const makeSeq = (mode) => {
    const seq = [];
    for (let t = 0; t < 16; t++) {
      const p = new Float32Array(W * H);
      const cx = 60 + t * 0.25;
      const cy = H * 0.5;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const ex = cx + (y + 0.5 - cy) * slope;
          if (mode === "smooth") p[y * W + x] = 0.15 + 1.2 * 0.5 * (1 + erf((x + 0.5 - ex) / (0.55 * Math.SQRT2)));
          else if (mode === "stairstep") p[y * W + x] = x + 0.5 >= ex ? 1.35 : 0.15;
          else p[y * W + x] = 0.15 + 1.2 * 0.5 * (1 + erf((x + 0.5 - (ex + 0.05 * Math.sin(t * 1.7))) / (0.55 * Math.SQRT2)));
        }
      }
      seq.push(p);
    }
    return seq;
  };
  const smooth = measureEdgeWobbleRms(makeSeq("smooth"), W, H, { angleDeg: 5, shiftPerFramePx: 0.25, edgeX0: 60, lowLevel: 0.15, highLevel: 1.35 });
  const stair = measureEdgeWobbleRms(makeSeq("stairstep"), W, H, { angleDeg: 5, shiftPerFramePx: 0.25, edgeX0: 60, lowLevel: 0.15, highLevel: 1.35 });
  const wobble05 = measureEdgeWobbleRms(makeSeq("wobble05"), W, H, { angleDeg: 5, shiftPerFramePx: 0.25, edgeX0: 60, lowLevel: 0.15, highLevel: 1.35 });
  assert.equal(smooth.wobblePass, true, `shift-invariant smooth AA must pass (got ${smooth.edgeWobbleRms})`);
  assert.equal(stair.wobblePass, false, `deterministic stairstep crawl must fail (got ${stair.edgeWobbleRms})`);
  assert.equal(wobble05.wobblePass, false, `0.05px periodic wobble must fail (got ${wobble05.edgeWobbleRms})`);
});
