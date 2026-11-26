import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { VIEW_GEOMETRY_NODE_CAPACITY } from "../../../engine/src/gpu/ViewGeometryAbi.ts";

const [originalPath, capacityPath] = process.argv.slice(2);
assert(originalPath && capacityPath, "Usage: v0-baseline-evidence.mjs <fixed dense result.json> <capacity diagnostic result.json>");
const [original, capacity] = await Promise.all([originalPath, capacityPath].map(async (path) =>
  JSON.parse(await readFile(path, "utf8"))));
assert.equal(original.mode, "diagnose");
assert.equal(capacity.mode, "capacity-diagnostic");
assert.equal(original.shotId, "dense-forest");
for (const field of ["shotId", "releaseId", "releaseRootSha256", "protocolSha256", "chrome"]) {
  assert.equal(original[field], capacity[field]);
}
assert.deepEqual(original.lastReport.adapter, capacity.lastReport.adapter);

function summarize(report) {
  assert.equal(report.status, "failed");
  assert.match(report.error, /wait-view-settled deadline/);
  const { trace, streaming, submission, errors, refinement } = report.lastReport;
  assert.deepEqual(report.errors, []);
  assert.deepEqual(errors, []);
  assert.equal(submission.failedCompletionCount, 0);
  assert(submission.completedCount > 0);
  assert(trace.checkpoints.some(({ poll }) => poll?.consumedReadbacks > 0));
  assert.equal(trace.epochs.filter(({ viewChanged }) => viewChanged).length, 1);

  const { workStatus, packetOverflow, publication } = streaming;
  const { lastSample } = trace;
  assert.equal(workStatus.shadow, true);
  assert(workStatus.header.traversalPeakWave > VIEW_GEOMETRY_NODE_CAPACITY);
  assert(workStatus.header.traversalDropped > 0);
  assert(packetOverflow.peakWave > VIEW_GEOMETRY_NODE_CAPACITY);
  assert(packetOverflow.traversalDropped > 0 && packetOverflow.shadowTraversalDropped > 0);
  assert(lastSample.frame < lastSample.minimumFrame);

  return { mode: report.mode, submittedFrames: submission.submittedCount, completedFrames: submission.completedCount,
    traversedNodeCapacityLimit: VIEW_GEOMETRY_NODE_CAPACITY,
    mainPeakRequestedWave: packetOverflow.peakWave, shadowRequestedWave: workStatus.header.traversalPeakWave,
    cumulativePacketTriangleDrops: packetOverflow.droppedTriangles,
    cumulativeMainTraversalDrops: packetOverflow.traversalDropped,
    cumulativeShadowTraversalDrops: packetOverflow.shadowTraversalDropped,
    lastShadowWorkFrame: workStatus.frameIndex, lastShadowWorkTraversalDrops: workStatus.header.traversalDropped,
    lastAcceptedRefinementFrame: refinement.completedFrame, lastSampleFrame: lastSample.frame,
    minimumFrame: lastSample.minimumFrame, geometryPending: lastSample.pendingGeometry, geometryStaged: lastSample.stagedGeometry,
    texturesFull: lastSample.texturesFull, vsmPending: publication.shadowStatus.pendingPages,
    vsmAllocationMisses: publication.shadowStatus.allocationMisses, vsmRasterFailure: publication.shadowStatus.rasterFailure };
}

console.log(JSON.stringify({ releaseId: original.releaseId, protocolSha256: original.protocolSha256, timingEligible: false,
  original: summarize(original), capacity: summarize(capacity) }, null, 2));
