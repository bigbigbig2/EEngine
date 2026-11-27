import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const [referencePath, candidatePath] = process.argv.slice(2);
assert(referencePath && candidatePath, "Usage: v0-composite-compare.mjs <A run> <candidate run>");
const read = async (directory) => {
  const report = JSON.parse(await readFile(join(directory, "result.json")));
  assert.equal(report.status, "quality-captured");
  assert.equal(report.mode, "composite");
  if (report.capture.stationary === true) {
    const protocol = await readFile(join(directory, "protocol.json"));
    assert.equal(createHash("sha256").update(protocol).digest("hex"), report.protocolSha256);
    const { capture, frames } = JSON.parse(protocol).shots[report.shotId];
    assert.deepEqual(capture, report.capture);
    assert.equal(capture.kind, "motion");
    assert.equal(frames.length, report.images.length);
    assert.equal(frames.length % 8, 0);
    assert(frames.length >= 16);
    const camera = ({ eye, target, fov }) => ({ eye, target, fov });
    for (const [index, frame] of frames.entries()) {
      assert.deepEqual(camera(frame), camera(frames[0]));
      assert.equal(report.images[index].pose, frame.index);
    }
  }
  const channels = report.capture.kind === "motion" ? 7 : 6;
  const images = await Promise.all(report.images.map(async (image) => {
    const data = gunzipSync(await readFile(join(directory, image.file)));
    assert.equal(data.length, report.capture.roiPixels ** 2 * channels * 4);
    return { ...image, channels, samples: new Float32Array(data.buffer, data.byteOffset, data.length / 4) };
  }));
  return { report, images };
};

function compare(reference, candidate, previous) {
  assert.equal(candidate.pose, reference.pose);
  assert.equal(candidate.diameterPixels, reference.diameterPixels);
  assert.deepEqual(candidate.frames.map((frame) => frame.jitter.lastJitter), reference.frames.map((frame) => frame.jitter.lastJitter));
  let frontA = 0, frontB = 0, intersection = 0, union = 0;
  let receiverLost = 0, receiverGained = 0, receiverHole = 0;
  let mixedOwnerA = 0, mixedOwnerB = 0;
  let revealed = 0, revealedDelta = 0, revealedLuma = 0;
  const planes = { ground: { shared: 0, shadeA: 0, shadeB: 0, union: 0, intersection: 0, delta: 0 },
    wall: { shared: 0, shadeA: 0, shadeB: 0, union: 0, intersection: 0, delta: 0 } };
  const depthDelta = [];
  for (let offset = 0; offset < reference.samples.length; offset += reference.channels) {
    const [coverageA, , depthA, groundA, wallA, visibilityA, taaA] = reference.samples.subarray(offset, offset + reference.channels);
    const [coverageB, , depthB, groundB, wallB, visibilityB, taaB] = candidate.samples.subarray(offset, offset + candidate.channels);
    const receiverA = groundA + wallA;
    const receiverB = groundB + wallB;
    const plantA = coverageA - receiverA > .5;
    const plantB = coverageB - receiverB > .5;
    const receiverWinsA = receiverA > .5;
    const receiverWinsB = receiverB > .5;
    if (coverageA > .5 && !plantA && !receiverWinsA) mixedOwnerA++;
    if (coverageB > .5 && !plantB && !receiverWinsB) mixedOwnerB++;
    frontA += Number(plantA);
    frontB += Number(plantB);
    intersection += Number(plantA && plantB);
    union += Number(plantA || plantB);
    if (receiverWinsA && plantB) receiverLost++;
    if (receiverWinsB && plantA) receiverGained++;
    if (receiverA === 1 && coverageB === 0) receiverHole++;
    if (plantA && plantB && depthA > 0 && depthB > 0) depthDelta.push(Math.abs(1 / depthA - 1 / depthB));
    const plane = groundA === 1 && groundB === 1 ? planes.ground : wallA === 1 && wallB === 1 ? planes.wall : null;
    if (plane) {
      if (previous && previous.samples[offset] - previous.samples[offset + 3] - previous.samples[offset + 4] >= .5) {
        revealed++;
        revealedDelta += Math.abs(taaA - taaB);
        revealedLuma += Math.abs(taaA);
      }
      const shadowA = visibilityA < .5;
      const shadowB = visibilityB < .5;
      plane.shared++;
      plane.shadeA += Number(shadowA);
      plane.shadeB += Number(shadowB);
      plane.union += Number(shadowA || shadowB);
      plane.intersection += Number(shadowA && shadowB);
      plane.delta += Math.abs(visibilityA - visibilityB);
    }
  }
  depthDelta.sort((left, right) => left - right);
  const bad = [reference, candidate].some((image) => image.nonfinite || image.missingWinner || image.missingDepth || image.invalidKey);
  const shadows = Object.fromEntries(Object.entries(planes).map(([name, plane]) => [name, {
    commonReceiverPixels: plane.shared, refShadowPixels: plane.shadeA, candidateShadowPixels: plane.shadeB,
    iouAtHalfVisibility: plane.union ? plane.intersection / plane.union : null,
    meanVisibilityError: plane.shared ? plane.delta / plane.shared : null
  }]));
  return { pose: reference.pose, frontA, frontB, plantIou: union ? intersection / union : null,
    receiverLost, receiverGained, receiverHole, mixedOwnerA, mixedOwnerB, shadows,
    newlyRevealed: { commonPixels: revealed, taaRelativeAbsoluteError: revealedLuma > 0 ? revealedDelta / revealedLuma : null },
    depthP95InNearUnits: depthDelta[Math.ceil(depthDelta.length * .95) - 1] ?? null,
    invalid: Boolean(bad || receiverHole), vsmValid: [reference.refinement.vsmValid, candidate.refinement.vsmValid],
    historyValid: [reference.frames.every((frame) => frame.historyValid), candidate.frames.every((frame) => frame.historyValid)] };
}

function stationaryHistory(reference, candidate) {
  for (const images of [reference, candidate]) {
    assert(images.every(({ frames, refinement }) => frames.length === 1 && frames[0].historyValid && refinement.vsmValid));
    for (let start = 0; start < images.length; start += 8) {
      assert.equal(new Set(images.slice(start, start + 8).map(({ frames }) => frames[0].phaseIndex)).size, 8);
    }
  }
  const groups = Object.fromEntries(["plant", "ground", "wall"].map((name) => [name, { pixels: 0, reference: 0, candidate: 0 }]));
  const owner = (records, offset) => records[offset + 3] === 1 && records[offset + 4] === 0 ? "ground" :
    records[offset + 4] === 1 && records[offset + 3] === 0 ? "wall" :
      records[offset] === 1 && records[offset + 3] === 0 && records[offset + 4] === 0 ? "plant" : null;
  const variance = (sum, squared, count) => Math.max(0, squared / count - (sum / count) ** 2);
  const count = reference.length;
  for (let offset = 0; offset < reference[0].samples.length; offset += 7) {
    const name = owner(reference[0].samples, offset);
    if (!name) continue;
    let sumA = 0, sumB = 0, squaresA = 0, squaresB = 0;
    let shared = true;
    for (let frame = 0; frame < count; frame++) {
      const recordsA = reference[frame].samples;
      const recordsB = candidate[frame].samples;
      if (owner(recordsA, offset) !== name || owner(recordsB, offset) !== name) {
        shared = false;
        break;
      }
      const lumaA = recordsA[offset + 6];
      const lumaB = recordsB[offset + 6];
      assert(Number.isFinite(lumaA) && Number.isFinite(lumaB));
      sumA += lumaA;
      sumB += lumaB;
      squaresA += lumaA ** 2;
      squaresB += lumaB ** 2;
    }
    if (!shared) continue;
    groups[name].pixels++;
    groups[name].reference += variance(sumA, squaresA, count);
    groups[name].candidate += variance(sumB, squaresB, count);
  }
  return { frames: count, mask: "same owner in both runs at every frame", groups: Object.fromEntries(Object.entries(groups)
    .map(([name, { pixels, reference, candidate }]) => [name, { pixels, referenceMeanVariance: pixels ? reference / pixels : null,
      candidateMeanVariance: pixels ? candidate / pixels : null, varianceRatio: reference > 0 ? candidate / reference : null }])) };
}

const [reference, candidate] = await Promise.all([read(referencePath), read(candidatePath)]);
for (const field of ["protocolSha256", "labSha256", "chrome", "shotId", "adapter", "capture"]) {
  assert.deepEqual(reference.report[field], candidate.report[field]);
}
assert.equal(reference.images.length, candidate.images.length);
const stationary = reference.report.capture.stationary === true;
const samples = reference.images.map((image, index) => compare(image, candidate.images[index],
  stationary ? undefined : reference.images[index - 1]));
console.log(JSON.stringify({ shot: reference.report.shotId, reference: reference.report.releaseId,
  candidate: candidate.report.releaseId, scope: "same-resolution-composition-diagnostic", samples,
  ...(stationary && { stationaryHistory: stationaryHistory(reference.images, candidate.images) }) }, null, 2));
