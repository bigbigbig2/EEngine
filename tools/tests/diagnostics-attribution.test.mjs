// Render diagnostics v3 D2: sun-shadow attribution on synthetic probe decompositions.
import test from "node:test";
import assert from "node:assert/strict";
import { attributeSunShadow, classifyPixel, counterfactualAgreement, decodeProbe, OWNERS, PROBE_FLAGS, recompositionGate } from "../diagnostics/attribution/sun-shadow.mjs";

const W = 8, H = 8, N = W * H;

/** Build probe words: per pixel { filtered, unfiltered, bend, status, level, mip, selected, receives }. */
function words(pixels) {
  const buf = new ArrayBuffer(N * 16);
  const f = new Float32Array(buf), u = new Uint32Array(buf);
  for (let i = 0; i < N; i++) {
    const p = { filtered: 1, unfiltered: 1, bend: 1, status: 0, level: 0, mip: 0, selected: 0, receives: true, ...(pixels[i] ?? {}) };
    f[i * 4] = p.filtered; f[i * 4 + 1] = p.unfiltered; f[i * 4 + 2] = p.bend;
    u[i * 4 + 3] = (p.status & 0xf) | (p.level << PROBE_FLAGS.levelShift) | (p.mip << PROBE_FLAGS.mipShift) |
      (p.selected << PROBE_FLAGS.selectedShift) | (p.receives ? PROBE_FLAGS.receivesShadow : 0) | PROBE_FLAGS.vsmActive | PROBE_FLAGS.evaluated;
  }
  return u;
}

const surface = { width: W, height: H, evalMask: new Uint8Array(N).fill(1) };

test("each disagreement maps to the first wrong stage of the production chain", () => {
  // truth: everything in shadow except pixel 7 (lit).
  const truth = new Float32Array(N).fill(0); truth[7] = 1;
  const px = {
    0: { status: 2 }, // missing page -> sampled as lit
    1: { status: 4 }, // dirty page
    2: { status: 1, filtered: 1, unfiltered: 1 }, // coarse fallback wrong
    3: { status: 0, level: 2, selected: 0, filtered: 1, unfiltered: 1 }, // fell back to a coarser clip level
    4: { status: 6 }, // page flagged empty although a caster exists
    5: { status: 0, filtered: 0.9, unfiltered: 0 }, // filter washed out a correct texel
    6: { status: 0, filtered: 0.9, unfiltered: 0.9 }, // depth content itself is wrong
    7: { status: 0, filtered: 1, unfiltered: 1, bend: 0 }, // truth lit, Bend SSS darkened it
    8: { receives: false, status: 7 }
  };
  const probe = decodeProbe(words(px), W, H);
  const engine = new Float32Array(N).fill(0);
  for (const i of [0, 1, 2, 3, 4, 5, 6, 8]) engine[i] = 1;
  engine[7] = 0;
  const expected = ["vsm/page-not-ready", "vsm/page-not-ready", "vsm/coarse-fallback", "vsm/level-fallback", "vsm/empty-page", "vsm/filter", "vsm/depth-content", "bend-sss", "not-receiver"];
  expected.forEach((owner, i) => assert.equal(classifyPixel(i, probe, truth[i] >= 0.5), owner, `pixel ${i}`));
  const a = attributeSunShadow({ surface, truth, engine, probe, findings: [{ bbox: [0, 0, 1, 0] }] });
  assert.equal(a.pose.total, 9);
  assert.equal(a.pose.dominant, "vsm/page-not-ready");
  assert.equal(a.perFinding[0].dominant, "vsm/page-not-ready");
  assert.equal(a.perFinding[0].total, 2);
  assert.equal(a.ownerMap[63], 255, "agreeing pixels carry no owner");
  assert.ok(OWNERS.includes(a.pose.dominant));
});

test("recomposition gate: passes when min(filtered, bend) reproduces the product, fails on stale input", () => {
  const px = {};
  for (let i = 0; i < N; i++) px[i] = { filtered: (i % 5) / 4, bend: i % 3 === 0 ? 0.5 : 1 };
  const probe = decodeProbe(words(px), W, H);
  const engine = new Float32Array(N);
  for (let i = 0; i < N; i++) engine[i] = Math.round(Math.min(px[i].filtered, px[i].bend) * 255) / 255;
  assert.equal(recompositionGate(probe, engine, surface.evalMask).pass, true);
  const stale = Float32Array.from(engine);
  for (let i = 0; i < 4; i++) stale[i] = 1 - stale[i] || 0.5;
  const g = recompositionGate(probe, stale, surface.evalMask);
  assert.equal(g.pass, false);
  assert.ok(g.maxError > 0.25);
});

test("counterfactual agreement counts only pixels attributed to the named owners", () => {
  const truth = new Float32Array(N).fill(0);
  const probe = decodeProbe(words({ 0: { status: 0, filtered: 1, unfiltered: 0 }, 1: { status: 0, filtered: 1, unfiltered: 0 }, 2: { status: 2 } }), W, H);
  const engine = new Float32Array(N).fill(0); engine[0] = engine[1] = engine[2] = 1;
  const base = attributeSunShadow({ surface, truth, engine, probe });
  const cf = Float32Array.from(engine); cf[0] = 0; // point filter fixed pixel 0 only
  const r = counterfactualAgreement({ base, cfEngine: cf, truth, evalMask: surface.evalMask, owners: ["vsm/filter"] });
  assert.deepEqual([r.attributedPx, r.fixedPx, r.agreement], [2, 1, 0.5]);
});

test("probe flag layout mirrors the engine constant", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../../engine/src/shaders/opaque_deferred_lighting.ts", import.meta.url), "utf8");
  const block = src.slice(src.indexOf("export const SUN_SHADOW_PROBE_FLAGS"), src.indexOf("});", src.indexOf("export const SUN_SHADOW_PROBE_FLAGS")));
  for (const [key, value] of Object.entries(PROBE_FLAGS)) {
    const m = block.match(new RegExp(`\\b${key}: ([^,\\n]+)`));
    assert.ok(m, `engine constant lacks ${key}`);
    assert.equal(Function(`return ${m[1]}`)(), value, key);
  }
});
