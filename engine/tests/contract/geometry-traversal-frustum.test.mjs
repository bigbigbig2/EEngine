import assert from "node:assert/strict";
import test from "node:test";
import { triangleProductFixture } from "../helpers/geometry-product-fixture.mjs";
import {
  geometryTraversalOutsideFrustum,
  geometryTraversalFrustumCertificate,
  GeometryTraversalCertificateView,
  GeometryTraversalCertificateBuilder
} from "../../.test-dist/render/GeometryTraversalFrustum.js";
import { geometryTraversalPlan } from "../../.test-dist/render/GeometryTraversalPlan.js";
import { GeometryGroupReadiness } from "../../.test-dist/gpu/GeometryGroupReadiness.js";
import {
  GPU_INSTANCE_RECORD_STRIDE,
  GPU_INSTANCE_RECORD_OFFSETS
} from "../../.test-dist/gpu/GpuInstanceAbi.js";

const planes = [
  [1, 0, 0, 1],
  [-1, 0, 0, 1],
  [0, 1, 0, 1],
  [0, -1, 0, 1],
  [0, 0, 1, 1],
  [0, 0, -1, 1]
];
const view = {
  kind: "orthographic",
  frustumPlanes: planes,
  cameraPosition: [0, 0, 0],
  viewportHeight: 1080,
  verticalWorldSize: 2
};
function fixture() {
  const { descriptor } = triangleProductFixture();
  const node = new DataView(descriptor.hierarchyNodes.buffer);
  for (let axis = 0; axis < 3; axis++) {
    node.setFloat32(16 + axis * 4, -0.5, true);
    node.setFloat32(28 + axis * 4, 0.5, true);
  }
  const readiness = new GeometryGroupReadiness(descriptor);
  readiness.plan([0], []).commit();
  return { descriptor, asset: 0, hierarchyRelocation: 0, bounds: readiness.traversal };
}
function records(matrix) {
  const bytes = new DataView(new ArrayBuffer(GPU_INSTANCE_RECORD_STRIDE));
  for (let i = 0; i < 12; i++)
    bytes.setFloat32(GPU_INSTANCE_RECORD_OFFSETS.current_affine + i * 4, matrix[i], true);
  return bytes;
}

test("reused proof scratch invalidates a cached plan when the same instance returns into view", () => {
  const asset = fixture();
  const scratch = new GeometryTraversalCertificateBuilder(asset);
  const input = { instance: 3, geometry: 5, asset };
  scratch.prepare(records([1, 0, 0, 4, 0, 1, 0, 0, 0, 0, 1, 0]), 0, new GeometryTraversalCertificateView(view));
  input.certificate = scratch.prove({ remaining: 1 });
  const first = geometryTraversalPlan([input], 128, 16);
  assert.equal(first.clusterBound, 0);
  const revision = scratch.revision;
  scratch.prepare(records([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]), 0, new GeometryTraversalCertificateView(view));
  // Force group traversal without a metric predicate: no proven zero survives.
  input.certificate = scratch.prove({ remaining: 1 });
  const returned = geometryTraversalPlan([input], 128, 16);
  assert.ok(scratch.revision > revision);
  assert.equal(returned.clusterBound, 1);
  assert.deepEqual(returned.seeds.slice(0, 3), first.seeds.slice(0, 3));
  // Exhausting optional work restores the complete bound on the next use.
  scratch.prepare(records([1, 0, 0, 4, 0, 1, 0, 0, 0, 0, 1, 0]), 0, new GeometryTraversalCertificateView(view));
  input.certificate = scratch.prove({ remaining: 0 });
  assert.equal(geometryTraversalPlan([input], 128, 16).clusterBound, 1);
});

test("shared builder snapshots retain independent affine proofs after workspace reuse", () => {
  const asset = fixture();
  const scratch = new GeometryTraversalCertificateBuilder(asset);
  const context = new GeometryTraversalCertificateView(view);
  const outside = records([1, 0, 0, 4, 0, 1, 0, 0, 0, 0, 1, 0]);
  const inside = records([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  scratch.prepare(outside, 0, context);
  assert(scratch.prove({ remaining: 1 }));
  const outsideProof = scratch.snapshot();
  const frozen = [...outsideProof.nodes].map(([node, pair]) => [node, [...pair]]);
  // Prove that pairs as well as the Map are detached; a shallow Map copy
  // would retain the builder's pooled mutable pair values.
  for (const pair of scratch.nodes.values()) pair[0] = 12345;
  assert.deepEqual([...outsideProof.nodes], frozen);
  scratch.prepare(inside, 0, context);
  const insideProof = scratch.prove({ remaining: 1 }) ? scratch.snapshot() : undefined;
  assert.deepEqual([...outsideProof.nodes], frozen);
  assert.notEqual(outsideProof.nodes, scratch.nodes);
  const inputs = [{ instance: 0, geometry: 0, asset, certificate: outsideProof },
    { instance: 1, geometry: 0, asset, certificate: insideProof }];
  const shared = geometryTraversalPlan(inputs, 128, 16);
  const independent = geometryTraversalPlan([
    { ...inputs[0], certificate: geometryTraversalFrustumCertificate(asset, outside, 0, view, { remaining: 1 }) },
    { ...inputs[1], certificate: geometryTraversalFrustumCertificate(asset, inside, 0, view, { remaining: 1 }) }
  ], 128, 16);
  assert.deepEqual(shared, independent);
  scratch.prepare(outside, 0, context);
  scratch.prove({ remaining: 1 });
  assert.deepEqual(geometryTraversalPlan(inputs, 128, 16), independent);
});

test("view certificate preserves every root seed and only removes proven zero output credit", () => {
  const asset = fixture();
  const input = Array.from({ length: 40 }, (_, instance) => ({
    instance,
    geometry: 0,
    asset,
    certifiedEmpty: instance < 30
  }));
  const result = geometryTraversalPlan(input, 128, 16);
  assert.equal(result.clusterBound, 10);
  assert.deepEqual(
    Array.from({ length: result.seeds.length / 4 }, (_, i) => result.seeds[i * 4]),
    Array.from({ length: 40 }, (_, i) => i)
  );
  assert.ok(result.batches.every((batch) => batch.nodeBound <= 16 && batch.count <= 16));
  assert.equal(
    result.batches.reduce((sum, batch) => sum + batch.upperBound, 0),
    10
  );
});

test("frustum proof includes full render bounds, mirrors, shear and viewport contact", () => {
  const asset = fixture();
  const inside = records([1, 0, 0, 0, 0, 2, 0, 0, 0, 0, -3, 0]);
  assert.equal(geometryTraversalOutsideFrustum(asset, inside, 0, view), false);
  const touch = records([1, 0, 0, 1.5, 2, 1, 0, 0, 0, 0, 1, 0]);
  assert.equal(geometryTraversalOutsideFrustum(asset, touch, 0, view), false);
  const outside = records([1, 0, 0, 4, 0, 1, 0, 0, 0, 0, 1, 0]);
  assert.equal(geometryTraversalOutsideFrustum(asset, outside, 0, view), true);
  outside.setFloat32(GPU_INSTANCE_RECORD_OFFSETS.current_affine, NaN, true);
  assert.equal(geometryTraversalOutsideFrustum(asset, outside, 0, view), false);
});

test("zero-output certificates never reject a transformed render corner inside the frustum", () => {
  const asset = fixture();
  let state = 19;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  for (let sample = 0; sample < 4000; sample++) {
    const matrix = Array.from({ length: 12 }, (_, i) =>
      Math.fround((random() - 0.5) * (i % 4 === 3 ? 12 : 4))
    );
    let hasInsideCorner = false;
    for (let corner = 0; corner < 8; corner++) {
      const p = [0, 1, 2].map((axis) => ((corner >> axis) & 1) - 0.5);
      const w = [0, 1, 2].map(
        (axis) =>
          matrix[axis] * p[0] + matrix[axis + 4] * p[1] + matrix[axis + 8] * p[2] + matrix[axis * 4 + 3]
      );
      hasInsideCorner ||= w.every((value) => value >= -1 && value <= 1);
    }
    if (hasInsideCorner)
      assert.equal(geometryTraversalOutsideFrustum(asset, records(matrix), 0, view), false);
  }
});

test("bounded spatial proof removes disjoint offscreen credit while preserving the GPU root and demand tail", () => {
  const base = fixture(),
    hierarchy = new Uint8Array(3 * 48),
    nodes = new DataView(hierarchy.buffer);
  for (let node = 0; node < 3; node++) {
    nodes.setFloat32(node * 48 + 12, 6, true);
    for (let axis = 0; axis < 3; axis++) {
      const center = axis === 0 && node !== 0 ? (node === 1 ? -4 : 4) : 0;
      nodes.setFloat32(node * 48 + 16 + axis * 4, center - (node === 0 ? 5 : 0.25), true);
      nodes.setFloat32(node * 48 + 28 + axis * 4, center + (node === 0 ? 5 : 0.25), true);
    }
    nodes.setFloat32(node * 48 + 40, 3.402823466e38, true);
    nodes.setUint32(node * 48 + 44, node === 0 ? (1 << 1) | (2 << 28) : 1, true);
  }
  const descriptor = { ...base.descriptor, hierarchyNodes: hierarchy };
  const asset = {
    ...base,
    descriptor,
    bounds: {
      revision: 1,
      counts: new Float64Array([2, 1, 1]),
      queueNodes: new Uint32Array([2, 1, 1]),
      assetCutBounds: new Float64Array([2])
    }
  };
  const affine = records([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  for (const limit of [0, 1, 2, 3]) {
    const certificate = geometryTraversalFrustumCertificate(asset, affine, 0, view, { remaining: limit });
    const plan = geometryTraversalPlan([{ instance: 7, geometry: 9, asset, certificate }], 128, 16);
    assert.deepEqual([...plan.seeds].slice(0, 3), [7, 9, 0]);
    assert.equal(
      plan.nodeBound,
      2,
      "both children are still enqueued and rejected by the normal GPU predicate"
    );
    assert.equal(plan.clusterBound, Math.max(0, 3 - limit) > 1 ? 2 : Math.max(0, 3 - limit));
  }
  const scratch = new GeometryTraversalCertificateBuilder(asset);
  const input = { instance: 7, geometry: 9, asset };
  scratch.prepare(affine, 0, new GeometryTraversalCertificateView(view));
  input.certificate = scratch.prove({ remaining: 3 });
  const certificate = input.certificate;
  assert.equal(geometryTraversalPlan([input], 128, 16).clusterBound, 0);
  // Both children now intersect the frustum. The same mutable scratch owner
  // must not retrieve the cached zero bound from the preceding camera.
  const wide = { ...view, frustumPlanes: planes.map(p => [p[0], p[1], p[2], 10]) };
  scratch.prepare(affine, 0, new GeometryTraversalCertificateView(wide));
  input.certificate = scratch.prove({ remaining: 3 });
  assert.equal(input.certificate, certificate);
  assert.equal(geometryTraversalPlan([input], 128, 16).clusterBound, 2);
});

test("metric credit changes with SSE, projection, transform and near/w while every GPU root survives", () => {
  const asset = fixture();
  const node = new DataView(asset.descriptor.hierarchyNodes.buffer);
  node.setFloat32(8, 10, true);
  node.setFloat32(12, 0.1, true);
  node.setFloat32(40, 0.01, true);
  const affine = records([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  const perspective = {
    ...view,
    kind: "perspective",
    nearPlane: 0.02,
    verticalFovRadians: Math.PI / 3,
    frustumPlanes: Array.from({ length: 6 }, () => [0, 0, 0, 1])
  };
  const focal = 1 / Math.tan(Math.PI / 6);
  const matrix = [(focal * 1080) / 1920, 0, 0, 0, 0, focal, 0, 0, 0, 0, 0, 1, 0, 0, 0.02, 0];
  const proof = (projection = { matrix, width: 1920, sse: 2 }, input = affine, budget = 1) => {
    const certificate = geometryTraversalFrustumCertificate(
      asset,
      input,
      0,
      perspective,
      { remaining: budget },
      projection
    );
    const plan = geometryTraversalPlan([{ instance: 7, geometry: 9, asset, certificate }], 128, 16);
    assert.deepEqual([...plan.seeds].slice(0, 3), [7, 9, 0]);
    assert.equal(plan.nodeBound, 1);
    return plan.clusterBound;
  };
  assert.equal(proof(), 0);
  assert.equal(proof({ matrix, width: 1920, sse: 0.5 }), 1);
  assert.equal(proof({ matrix, width: 7680, sse: 2 }), 1);
  assert.equal(proof({ matrix, width: 1920, sse: 2 }, affine, 0), 1, "proof exhaustion fails open");
  assert.equal(proof({ matrix, width: 1920, sse: 2 }, records([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -10])), 1);
  assert.equal(proof({ matrix, width: 1920, sse: 2 }, records([-5, 0, 0, 0, 3, 1, 0, 0, 0, 0, 1, 0])), 1);
  node.setFloat32(40, 3.402823466e38, true);
  assert.equal(proof(), 1, "terminal roots are never suppressed by metric credit");
});

test("capacity proof cannot erase finite source displacements exceeding the requested pixel error", () => {
  const asset = fixture(),
    node = new DataView(asset.descriptor.hierarchyNodes.buffer);
  const affine = records([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  const perspective = {
    ...view,
    kind: "perspective",
    nearPlane: 0.02,
    verticalFovRadians: Math.PI / 3,
    frustumPlanes: Array.from({ length: 6 }, () => [0, 0, 0, 1])
  };
  const focal = 1 / Math.tan(Math.PI / 6),
    pixels = focal * 540;
  const matrix = [(focal * 1080) / 1920, 0, 0, 0, 0, focal, 0, 0, 0, 0, 0, 1, 0, 0, 0.02, 0];
  let negatives = 0,
    positives = 0;
  for (let sample = 0; sample < 180; sample++) {
    const center = [
      Math.fround(((sample % 13) - 6) * 1.3),
      Math.fround(((sample % 7) - 3) * 0.7),
      Math.fround(1 + sample / 8)
    ];
    const error = Math.fround(0.001 * (1 + (sample % 11))),
      radius = Math.fround(0.1);
    center.forEach((v, axis) => node.setFloat32(axis * 4, v, true));
    node.setFloat32(12, radius, true);
    node.setFloat32(40, error, true);
    const certificate = geometryTraversalFrustumCertificate(
      asset,
      affine,
      0,
      perspective,
      { remaining: 1 },
      { matrix, width: 1920, sse: 2 }
    );
    const empty = certificate?.nodes.get(0)?.[0] === 0;
    positives += Number(empty);
    for (let i = 0; i < 64; i++) {
      const a = (i * Math.PI) / 32;
      const p = [center[0] + radius * Math.cos(a), center[1], center[2] + radius * Math.sin(a)];
      for (let j = 0; j < 16; j++) {
        const b = (j * Math.PI) / 8;
        const q = [p[0] + error * Math.cos(b), p[1], p[2] + error * Math.sin(b)];
        const displacement = pixels * Math.hypot(p[0] / p[2] - q[0] / q[2], p[1] / p[2] - q[1] / q[2]);
        if (displacement > 2) {
          negatives++;
          assert.equal(empty, false, `lost ${displacement}px source displacement`);
        }
      }
    }
  }
  assert.ok(positives > 10);
  assert.ok(negatives > 100);
});
