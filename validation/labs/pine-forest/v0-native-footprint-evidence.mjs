import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [directory] = process.argv.slice(2);
assert(directory, "Usage: v0-native-footprint-evidence.mjs <native-footprint run directory>");
const comparator = fileURLToPath(new URL("./v0-compare.mjs", import.meta.url));
const lights = ["front", "back", "top"];
const variants = ["B50", "C50", "B25", "C25"];
const summarize = (sample) => ({
  valid: sample.status !== "invalid", axialIou: sample.axialSpanDiagnostic.iou, occupancyIou: sample.iou,
  wholeLuma: sample.wholeSpecimenLumaRatio, commonLuma: sample.commonLumaRatio,
  areaRatio: sample.coverageAreaRatio, coverageAbsoluteError: sample.coverageAbsoluteError,
  referenceInteriorGaps: sample.axialSpanDiagnostic.referenceInteriorGaps,
  candidateInteriorGaps: sample.axialSpanDiagnostic.candidateInteriorGaps
});
const lightInBand = (ratio) => ratio !== null && ratio >= .95 && ratio <= 1.05;
const compare = (light, run, mode) => {
  const reference = join(directory, `${light}-A-native-footprint-reference`);
  const candidate = join(directory, `${light}-${run}`);
  const result = JSON.parse(execFileSync(process.execPath, [comparator, reference, candidate, mode], { encoding: "utf8" }));
  assert.equal(result.shot, `specimen-pine-${light}`);
  assert.equal(result.diagnosticOnly, true);
  assert.equal(result.compareMode, mode);
  const samples = new Map(result.samples.map((sample) => [sample.diameterPixels, summarize(sample)]));
  assert.equal(samples.size, result.samples.length, `Duplicate size in ${candidate}`);
  return { reference, candidate, referenceId: result.reference, releaseId: result.candidate, samples };
};

const rows = [];
for (const light of lights) {
  const repeat = compare(light, "A-native-footprint-repeat", "--native-repeat");
  const native = compare(light, "A-quality", "--native-footprint");
  assert.equal(native.releaseId, repeat.referenceId);
  const candidates = variants.map((variant) => compare(light, `${variant}-quality`, "--native-footprint"));
  for (const candidate of candidates) {
    assert.notEqual(candidate.releaseId, native.releaseId);
    assert.deepEqual([...candidate.samples.keys()], [...native.samples.keys()]);
  }
  assert.deepEqual([...repeat.samples.keys()], [...native.samples.keys()]);
  for (const [diameterPixels, productionA] of native.samples) {
    const independentA = repeat.samples.get(diameterPixels);
    const control = !independentA.valid || !productionA.valid ? "invalid" :
      independentA.axialIou === null || independentA.axialIou < .92 ? "independent-axial-not-reproducible" :
      productionA.axialIou === null || productionA.axialIou < .92 ? "native-axial-not-calibrated" :
      "diagnostic-axial-control-only";
    rows.push({ light, diameterPixels, control, productionA, independentA,
      evidence: { reference: repeat.reference, independentA: repeat.candidate, productionA: native.candidate },
      candidates: Object.fromEntries(candidates.map((candidate, index) => {
        const sample = candidate.samples.get(diameterPixels);
        return [variants[index], { ...sample, differentLumaBand: lightInBand(sample.wholeLuma) !== lightInBand(sample.commonLuma),
          evidence: candidate.candidate, releaseId: candidate.releaseId }];
      })) });
  }
}
console.log(JSON.stringify({ scope: "native-footprint-diagnostic", performanceEligible: false,
  reason: "Isolated phase controls do not qualify a production reference, composition, or the dense baseline.", rows }, null, 2));
