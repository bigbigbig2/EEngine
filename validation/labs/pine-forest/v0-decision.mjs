import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const [directory] = process.argv.slice(2);
assert(directory, "Usage: v0-decision.mjs <quality matrix directory>");
const shots = ["pine", "broadleaf"].flatMap((specimen) => ["front", "back", "top"].map((light) => `specimen-${specimen}-${light}`));
const candidates = ["A", "B50", "C50", "B25", "C25"];
const files = new Set(await readdir(directory));
const samples = [];
for (const shot of shots) {
  const read = async (factor, candidate) => {
    const name = `${factor}-${shot}-${candidate}.json`;
    if (!files.has(name)) return null;
    const result = JSON.parse(await readFile(join(directory, name)));
    assert.equal(result.shot, shot);
    assert.equal(result.referenceFactor, factor === "2x" ? 2 : 1);
    assert.equal(result.diagnosticOnly, factor === "1x", `${name}: diagnostic samples are not independent reference evidence`);
    return new Map(result.samples.map((sample) => [sample.diameterPixels, sample]));
  };
  const calibration = await read("2x", "A");
  for (const candidate of candidates) {
    const measurements = await read("2x", candidate);
    if (!measurements || !calibration) continue;
    const attribution = candidate === "A" ? null : await read("1x", candidate);
    for (const [diameterPixels, sample] of measurements) {
      const a = calibration.get(diameterPixels);
      assert(a);
      const same = attribution?.get(diameterPixels);
      const decision = a.status !== "screen-gates-only" ? "not-calibrated" : sample.status;
      samples.push({ shot, candidate, diameterPixels, decision, aIou: a.iou, aLuma: a.commonLumaRatio,
        iou: sample.iou, luma: sample.commonLumaRatio, sameResolutionIou: same?.iou ?? null,
        sameResolutionLuma: same?.commonLumaRatio ?? null });
    }
  }
}
const expected = shots.length * candidates.length * 6;
const complete = samples.length === expected;
const screenOnly = [];
for (const specimen of ["pine", "broadleaf"]) {
  for (const candidate of candidates.slice(1)) {
    const sizes = [320, 224, 160, 112, 80, 48].filter((diameterPixels) =>
      shots.filter((shot) => shot.startsWith(`specimen-${specimen}-`)).every((shot) => samples.some((sample) =>
        sample.shot === shot && sample.candidate === candidate && sample.diameterPixels === diameterPixels &&
        sample.decision === "screen-gates-only")));
    screenOnly.push({ specimen, candidate, sizes });
  }
}
console.log(JSON.stringify({ complete, expected, measured: samples.length, screenOnly,
  performanceEligible: false, reason: "Isolated screen gates do not establish occlusion, projected shadow shape or transition safety.",
  samples }, null, 2));
