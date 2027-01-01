// Contribution table and RGB closure judge (refactoring plan V2 §2.2 step 4, A2 / Q7; Card B RGB local sub-terms). CPU only.
import test from "node:test";
import assert from "node:assert/strict";
import { pairedSignals, signalIdentity, validateTermBatch } from "../diagnostics/lib/signal-identity.mjs";
import { validateCapturedTermChannels } from "../diagnostics/lib/term-attribution.mjs";

test("R0.06: separate translucency is physical, precipitation is late, a missing present tap is not linear_hdr", () => {
  const meta = { frameCount: 16, viewFrame: 10, taaFrame: 7, preExposure: 2, displayExposure: 1,
    outputResolution: [2, 1], internalResolution: [1, 1] };
  function plane(stage, serial, color) {
    return { available: true, width: 2, height: 1, stride: 3, meta, colorSpace: "linear-rec709-cdm2",
      probe: { source: "capture-tap " + stage, ownerFrame: 9, commitSerial: serial, grid: [2, 1] },
      data: new Float32Array([...color, ...color]) };
  }
  const channels = {
    physical_composite: plane("physical.composite", 14, [1, 1, 0]),
    post_translucency_hdr: plane("present.input", 15, [1, 1, 1]),
    linear_hdr: plane("taa.output", 13, [1, 0, 0]),
    depth_linear: { available: true, width: 1, height: 1, meta, stride: 1, data: new Float32Array([2]) }
  };
  const pair = pairedSignals(channels);
  assert.deepEqual([...pair.depth], [2, 2]);
  assert.deepEqual([...pair.physicalHdr], [1, 1, 0, 1, 1, 0]);
  assert.deepEqual([...pair.presentHdr], [1, 1, 1, 1, 1, 1]);
  assert.throws(() => signalIdentity("linear_hdr", channels.linear_hdr), /not a measured signal/);
  assert.throws(() => pairedSignals({ ...channels, post_translucency_hdr: null }), /unavailable/);
  assert.throws(() => pairedSignals({ ...channels, physical_composite: channels.linear_hdr }), /mismatched tap/);
  const bad = structuredClone(channels.post_translucency_hdr);
  bad.probe.ownerFrame--;
  assert.throws(() => pairedSignals({ ...channels, post_translucency_hdr: bad }), /stale/);
  bad.probe.ownerFrame++;
  bad.meta.preExposure = 4;
  assert.throws(() => pairedSignals({ ...channels, post_translucency_hdr: bad }), /unpaired/);
  bad.meta.outputResolution = [1, 2];
  assert.throws(() => pairedSignals({ ...channels, post_translucency_hdr: bad }), /grid/);
});

test("R0.06: term batches compare view/exposure and serials within each actual producer", () => {
  const channel = { available: true, width: 2, height: 1, colorSpace: "linear-rec709-cdm2", meta: {
    frameCount: 11, viewFrame: 9, lightingSerial: 7, mediumSerial: 4, internalResolution: [2, 1], preExposure: 1, displayExposure: 1
  } };
  const channels = { term_sun: channel, term_total: structuredClone(channel), term_media: structuredClone(channel) };
  const names = Object.keys(channels);
  assert.deepEqual(validateTermBatch(channels, names).serials, { lighting: 7, medium: 4 });
  for (const field of ["frameCount", "viewFrame", "preExposure", "lightingSerial"]) {
    const stale = structuredClone(channels);
    stale.term_total.meta[field]++;
    assert.equal(validateCapturedTermChannels(stale, names).verdict.status, "INVALID");
  }
  assert.equal(validateCapturedTermChannels({ ...channels, term_media: null }, names).verdict.status, "UNCOVERED");
});
import { CLOSURE_TERMS, CONTRIBUTION_TABLE, LOCAL_SUB_TERMS, judgeClosure, missingEvidence } from "../diagnostics/lib/term-attribution.mjs";

const N = 4000;
function frame(fill) {
  const planes = {};
  for (const k of [...CLOSURE_TERMS, "term_total", ...LOCAL_SUB_TERMS]) planes[k] = new Float32Array(N * 4);
  for (let p = 0; p < N; p++) {
    const t = {
      term_emit: [0.01, 0.02, 0.0],
      term_sun: [0.5, 0.4, 0.3],
      term_local: [0.2, 0.1, 0.05],
      term_diff_ind: [0.1, 0.12, 0.15],
      term_spec_ind: [0.05, 0.05, 0.06]
    };
    fill?.(t, p);
    for (const k of CLOSURE_TERMS) { planes[k].set([...t[k], 1], p * 4); }
    const tot = [0, 1, 2].map((c) => CLOSURE_TERMS.reduce((s, k) => s + t[k][c], 0));
    planes.term_total.set([...(t.total ?? tot), 1], p * 4);
    const localDiff = t.localDiff ?? t.term_local.map((v) => v * 0.75);
    const localSpec = t.localSpec ?? t.term_local.map((v, c) => v - localDiff[c]);
    const ambientFill = t.ambientFill ?? t.term_local.map((v) => v * 0.15);
    planes.term_local_diff.set([...localDiff, 1], p * 4);
    planes.term_local_spec.set([...localSpec, 1], p * 4);
    planes.term_ambient_fill.set([...ambientFill, 1], p * 4);
  }
  return planes;
}

test("closure: a consistent frame passes (primary + RGB local sub-closure + ambient fill); missing channels are UNCOVERED", () => {
  const ok = judgeClosure(frame(), N);
  assert.equal(ok.status, "PASS", JSON.stringify(ok));
  assert.equal(ok.covered, N);
  assert.equal(ok.localSplitPixels, N);
  const { term_spec_ind, ...noSpec } = frame();
  assert.equal(judgeClosure(noSpec, N).status, "UNCOVERED");
});

test("negative controls: cancelling errors, equal-luminance colour swap, iso-luminance local lobe swap, duplicated environment, non-finite, broken split & fill", () => {
  // +e on half the pixels, -e on the other half: signed frame residual ~0, absolute residual large.
  const cancel = judgeClosure(frame((t, p) => { t.total = [0, 1, 2].map((c) => CLOSURE_TERMS.reduce((s, k) => s + t[k][c], 0) + (p % 2 ? 0.05 : -0.05)); }), N);
  assert.equal(cancel.status, "FAIL", JSON.stringify(cancel));
  assert.ok(Math.abs(cancel.frameSignedResidual[0]) < 1e-3, "signed residual cancels");
  // total with the same Rec.709 luminance but swapped colour.
  const swap = judgeClosure(frame((t) => { const s = [0, 1, 2].map((c) => CLOSURE_TERMS.reduce((a, k) => a + t[k][c], 0)); t.total = [s[2], s[1], s[0]]; }), N);
  assert.equal(swap.status, "FAIL");
  // Iso-luminance R/B perturbation on term_local_diff alone: lum(term_local_diff) is unchanged, but RGB sub-closure fails!
  const isoLocal = judgeClosure(frame((t) => {
    const ld = t.term_local.map((v) => v * 0.75);
    t.localSpec = t.term_local.map((v, c) => v - ld[c]);
    t.localDiff = [ld[2] * (0.0722 / 0.2126), ld[1], ld[0] * (0.2126 / 0.0722)];
  }), N);
  assert.equal(isoLocal.status, "FAIL", JSON.stringify(isoLocal));
  // environment light counted twice in the terms (total written once).
  const dup = judgeClosure(frame((t) => { t.total = [0, 1, 2].map((c) => CLOSURE_TERMS.reduce((s, k) => s + t[k][c], 0)); t.term_diff_ind = t.term_diff_ind.map((v) => 2 * v); }), N);
  assert.equal(dup.status, "FAIL");
  const nan = judgeClosure(frame((t, p) => { if (p === 7) t.term_sun = [NaN, 0.4, 0.3]; }), N);
  assert.equal(nan.status, "INVALID");
  assert.equal(nan.nonFinitePixels, 1);
  // Negative local specular when localDiff > term_local.
  const split = judgeClosure(frame((t, p) => { if (p < 10) t.localDiff = t.term_local.map((v) => v * 1.5); }), N);
  assert.equal(split.status, "INVALID", "term_local_diff > term_local -> negative term_local_spec");
  // Ambient fill exceeding term_local is INVALID.
  const badFill = judgeClosure(frame((t, p) => { if (p < 5) t.ambientFill = t.term_local.map((v) => v * 1.25); }), N);
  assert.equal(badFill.status, "INVALID", "term_ambient_fill > term_local");
  // f16-scale rounding stays inside the budget.
  const round = judgeClosure(frame((t) => {
    t.total = [0, 1, 2].map((c) => CLOSURE_TERMS.reduce((s, k) => s + t[k][c], 0) * (1 + 2 ** -11));
    t.localDiff = t.term_local.map((v) => v * 0.75 * (1 + 2 ** -11));
    t.localSpec = t.term_local.map((v) => v * 0.25 * (1 - 2 ** -11));
  }), N);
  assert.equal(round.status, "PASS", JSON.stringify(round));
});

test("table: all C3 lighting + multi-domain rows (sun/local/env/gi/transmission/media) are real RGB writers", () => {
  const miss = missingEvidence();
  assert.equal(miss.length, 0, "all C3 contribution rows including transmission and participating media have real RGB writers");
  for (const ch of [
    "term_local_diff",
    "term_local_spec",
    "term_ambient_fill",
    "term_sun_diff",
    "term_sun_spec",
    "term_env_diff",
    "term_gi_diff",
    "term_env_spec",
    "term_gi_spec",
    "term_transmission",
    "term_media",
  ]) {
    assert.ok(
      CONTRIBUTION_TABLE.some((r) => typeof r.carrier === "string" && r.carrier.includes(ch) && r.form === "rgb"),
      `${ch} must be a real RGB writer`
    );
  }
});
