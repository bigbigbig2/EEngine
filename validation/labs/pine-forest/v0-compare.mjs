import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const [referenceDirectory, candidateDirectory, compareMode] = process.argv.slice(2);
const diagnosticMode = { "--same-resolution": "quality", "--aligned": "aligned-reference", "--footprint": "footprint-diagnostic",
  "--supersample": "footprint-supersample", "--sse": "sse-diagnostic", "--phase": "phase-diagnostic",
  "--integrated": "integrated-reference", "--native-footprint": "native-footprint-reference",
  "--native-repeat": "native-footprint-reference" };
assert(referenceDirectory && candidateDirectory && (compareMode === undefined || Object.hasOwn(diagnosticMode, compareMode)),
  `Usage: v0-compare.mjs <A reference run> <candidate run> [${Object.keys(diagnosticMode).join("|")}]`);

async function load(directory) {
  const report = JSON.parse(await readFile(join(directory, "result.json")));
  assert.equal(report.status, "quality-captured");
  const images = [];
  for (const image of report.images) {
    const decoded = gunzipSync(await readFile(join(directory, image.file)));
    assert.equal(decoded.length, report.capture.roiPixels ** 2 * 3 * 4);
    images.push({ ...image, samples: new Float32Array(decoded.buffer, decoded.byteOffset, decoded.length / 4) });
  }
  return { report, images };
}

function axialSpanMask(samples, width) {
  const minRow = new Int32Array(width).fill(width);
  const maxRow = new Int32Array(width).fill(-1);
  const minCol = new Int32Array(width).fill(width);
  const maxCol = new Int32Array(width).fill(-1);
  for (let row = 0; row < width; row++) {
    for (let col = 0; col < width; col++) {
      if (samples[(row * width + col) * 3] < .5) continue;
      minRow[col] = Math.min(minRow[col], row);
      maxRow[col] = Math.max(maxRow[col], row);
      minCol[row] = Math.min(minCol[row], col);
      maxCol[row] = Math.max(maxCol[row], col);
    }
  }
  return (row, col) => row >= minRow[col] && row <= maxRow[col] && col >= minCol[row] && col <= maxCol[row];
}

function compare(reference, candidate) {
  assert.equal(reference.diameterPixels, candidate.diameterPixels);
  const extent = reference.samples.length;
  const width = Math.sqrt(extent / 3);
  let intersect = 0, union = 0, areaA = 0, areaB = 0;
  let fractionalIntersection = 0, fractionalUnion = 0;
  let commonLumaA = 0, commonLumaB = 0, fullLumaA = 0, fullLumaB = 0, coverageAbs = 0;
  let minimumX = width, minimumY = width, maximumX = -1, maximumY = -1;
  const viewDepthDeltas = [];
  for (let offset = 0; offset < extent; offset += 3) {
    const maskA = reference.samples[offset];
    const maskB = candidate.samples[offset];
    const coveredA = maskA >= .5;
    const coveredB = maskB >= .5;
    const lumaA = reference.samples[offset + 1];
    const lumaB = candidate.samples[offset + 1];
    areaA += maskA;
    areaB += maskB;
    fullLumaA += lumaA;
    fullLumaB += lumaB;
    coverageAbs += Math.abs(maskA - maskB);
    fractionalIntersection += Math.min(maskA, maskB);
    fractionalUnion += Math.max(maskA, maskB);
    if (coveredA || coveredB) union++;
    if (coveredA) {
      const pixel = offset / 3;
      const col = pixel % width;
      const row = Math.floor(pixel / width);
      minimumX = Math.min(minimumX, col);
      minimumY = Math.min(minimumY, row);
      maximumX = Math.max(maximumX, col);
      maximumY = Math.max(maximumY, row);
    }
    if (coveredA && coveredB) {
      intersect++;
      const coverage = Math.min(maskA, maskB);
      commonLumaA += coverage * lumaA / maskA;
      commonLumaB += coverage * lumaB / maskB;
      const depthA = reference.samples[offset + 2];
      const depthB = candidate.samples[offset + 2];
      if (depthA > 0 && depthB > 0) viewDepthDeltas.push(Math.abs(1 / depthA - 1 / depthB));
    }
  }
  let gapsA = 0, gapsB = 0, filledGaps = 0, lostInside = 0;
  let axialIntersection = 0, axialUnion = 0, axialGapsA = 0, axialGapsB = 0;
  const axialA = axialSpanMask(reference.samples, width);
  const axialB = axialSpanMask(candidate.samples, width);
  for (let row = 0; row < width; row++) {
    for (let col = 0; col < width; col++) {
      const filledA = axialA(row, col);
      const filledB = axialB(row, col);
      if (filledA || filledB) axialUnion++;
      if (filledA && filledB) axialIntersection++;
      const offset = (row * width + col) * 3;
      if (filledA && reference.samples[offset] < .5) axialGapsA++;
      if (filledB && candidate.samples[offset] < .5) axialGapsB++;
    }
  }
  for (let row = minimumY; row <= maximumY; row++) {
    for (let col = minimumX; col <= maximumX; col++) {
      const offset = (row * width + col) * 3;
      const coveredA = reference.samples[offset] >= .5;
      const coveredB = candidate.samples[offset] >= .5;
      if (!coveredA) gapsA++;
      if (!coveredB) gapsB++;
      if (!coveredA && coveredB) filledGaps++;
      if (coveredA && !coveredB) lostInside++;
    }
  }
  const iou = union > 0 ? intersect / union : null;
  const ratio = commonLumaA > 0 ? commonLumaB / commonLumaA : null;
  const invalid = [reference, candidate].some((image) => !image.occupied || image.nonfinite || image.missingWinner ||
    image.missingDepth || image.invalidKey || image.border || image.refinement?.phase !== "view-settled" || !image.refinement.vsmValid);
  const covered = iou !== null && iou >= .92;
  const lit = ratio !== null && ratio >= .95 && ratio <= 1.05;
  const sortedDepth = viewDepthDeltas.sort((left, right) => left - right);
  return { diameterPixels: reference.diameterPixels, screenBounds: [maximumX - minimumX + 1, maximumY - minimumY + 1],
    iou, fractionalIou: fractionalUnion > 0 ? fractionalIntersection / fractionalUnion : null,
    axialSpanDiagnostic: { iou: axialUnion > 0 ? axialIntersection / axialUnion : null,
      referenceInteriorGaps: axialGapsA, candidateInteriorGaps: axialGapsB },
    commonLumaRatio: ratio, wholeSpecimenLumaRatio: fullLumaA > 0 ? fullLumaB / fullLumaA : null,
    coverageAreaRatio: areaA > 0 ? areaB / areaA : null, coverageAbsoluteError: areaA > 0 ? coverageAbs / areaA : null,
    gaps: { reference: gapsA, candidate: gapsB, filledReferenceGaps: filledGaps, lostReferencePixels: lostInside },
    absoluteViewDepthP95InNearUnits: sortedDepth[Math.ceil(sortedDepth.length * .95) - 1] ?? null,
    status: invalid ? "invalid" : covered && lit ? "screen-gates-only" : "failed-screen-gates" };
}

const [reference, candidate] = await Promise.all([load(referenceDirectory), load(candidateDirectory)]);
assert.equal(reference.report.mode, diagnosticMode[compareMode] ?? "reference");
assert.equal(candidate.report.mode, compareMode === "--integrated" ? "integrated-control" :
  compareMode === "--native-repeat" ? "native-footprint-repeat" : "quality");
const nativeFootprint = compareMode === "--native-footprint" || compareMode === "--native-repeat";
if (nativeFootprint) {
  assert.equal(reference.report.sampling.sse, candidate.report.sampling.sse);
  assert.equal(reference.report.sampling.coverageGradientScale, 1);
  assert.equal(candidate.report.sampling.coverageGradientScale, 1);
  assert.deepEqual(reference.report.resolution, candidate.report.resolution);
  const cycles = reference.report.sampling.independentJitterCycles;
  assert([8, 32].includes(cycles));
  if (compareMode === "--native-repeat") {
    assert.equal(reference.report.releaseId, candidate.report.releaseId);
    assert.equal(candidate.report.sampling.independentJitterCycles, cycles);
  }
  const referenceCount = cycles * 8;
  const candidateCount = compareMode === "--native-repeat" ? referenceCount : 8;
  for (const [index, image] of reference.images.entries()) {
    const current = candidate.images[index];
    assert.equal(image.pose, current.pose);
    const offsets = (frames) => new Set(frames.map(({ jitter }) => JSON.stringify(jitter.lastJitter)));
    const referenceOffsets = offsets(image.frames);
    const currentOffsets = offsets(current.frames);
    assert.equal(image.frames.length, referenceCount);
    assert.equal(referenceOffsets.size, referenceCount);
    assert.equal(current.frames.length, candidateCount);
    assert.equal(currentOffsets.size, candidateCount);
    assert([...currentOffsets].every((offset) => !referenceOffsets.has(offset)));
  }
}
if (compareMode === "--integrated") {
  assert.equal(reference.report.sampling.sse, 2 * candidate.report.sampling.sse);
  assert.equal(reference.report.sampling.coverageGradientScale, 2);
  assert.equal(candidate.report.sampling.coverageGradientScale, 1);
  const cycles = reference.report.sampling.independentJitterCycles;
  assert([8, 32].includes(cycles));
  assert.equal(cycles, candidate.report.sampling.independentJitterCycles);
  const sampleCount = cycles * 8;
  for (const image of [...reference.images, ...candidate.images]) {
    assert.equal(image.frames.length, sampleCount);
    assert.equal(new Set(image.frames.map((frame) => JSON.stringify(frame.jitter.lastJitter))).size, sampleCount);
  }
  for (const [index, image] of reference.images.entries()) {
    const candidateJitter = new Set(candidate.images[index].frames.map((frame) => JSON.stringify(frame.jitter.lastJitter)));
    assert(image.frames.every((frame) => !candidateJitter.has(JSON.stringify(frame.jitter.lastJitter))));
  }
}
if (["--aligned", "--footprint", "--sse"].includes(compareMode)) {
  assert.equal(reference.report.releaseId, candidate.report.releaseId);
  for (const [index, image] of reference.images.entries()) {
    for (const frame of image.frames) {
      const unaligned = candidate.images[index].frames.find(({ phaseIndex }) => phaseIndex === frame.phaseIndex);
      assert(unaligned);
      assert.deepEqual(frame.jitter.lastJitter, unaligned.jitter.lastJitter.map((offset) => 2 * offset + .5));
    }
  }
}
assert.equal(reference.report.factor, nativeFootprint || ["--same-resolution", "--phase"].includes(compareMode) ? 1 : 2);
assert.equal(candidate.report.factor, 1);
assert.equal(reference.report.protocolSha256, candidate.report.protocolSha256);
assert.equal(reference.report.labSha256, candidate.report.labSha256);
assert.equal(reference.report.shotId, candidate.report.shotId);
assert.deepEqual(reference.report.capture, candidate.report.capture);
assert.deepEqual(reference.report.adapter, candidate.report.adapter);
assert.equal(reference.report.chrome, candidate.report.chrome);
assert.equal(reference.images.length, candidate.images.length);
console.log(JSON.stringify({ shot: reference.report.shotId, referenceFactor: reference.report.factor,
  diagnosticOnly: compareMode !== undefined, compareMode: compareMode ?? "independent-2x", reference: reference.report.releaseId,
  candidate: candidate.report.releaseId, samples: reference.images.map((sample, index) => compare(sample, candidate.images[index])) }, null, 2));
