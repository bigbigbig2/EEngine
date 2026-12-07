import assert from "node:assert/strict";
import test from "node:test";
import {
  COLD_CLUSTER_META_WORDS,
  HOT_CULL_CLUSTER_OFFSETS,
  HOT_CULL_CLUSTER_WORDS,
  HOT_RASTER_CLUSTER_OFFSETS,
  HOT_RASTER_CLUSTER_WORDS,
  RESIDENT_CLUSTER_BYTES,
  RESIDENT_CLUSTER_WORDS,
  computeResidentClusterCone
} from "../../.test-dist/gpu/ResidentClusterAbi.js";
import { prepareResidentClusterPage } from "../../.test-dist/assets/geometry-product/ResidentClusterPage.js";
import { GeometryGroupReadiness } from "../../.test-dist/gpu/GeometryGroupReadiness.js";
import {
  geometryTraversalClusterUpperBound,
  geometryTraversalPlan,
  geometryTraversalTriangleUpperBound
} from "../../.test-dist/render/GeometryTraversalPlan.js";
import { viewGeometryCapacity } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import {
  triangleProductFixture,
  deepProductFixture,
  streamingProductFixture
} from "../helpers/geometry-product-fixture.mjs";

function unpackSnorm4(word) {
  const s8 = (shift) => {
    const byte = (word >>> shift) & 0xff;
    const signed = byte >= 128 ? byte - 256 : byte;
    return Math.max(-1, signed / 127);
  };
  return [s8(0), s8(8), s8(16), s8(24)];
}

test("ResidentCluster 3-stream AoS cone ABI keeps 80-byte total stride (32+32+16 B) and encodes planar/degenerate cones", async () => {
  assert.equal(HOT_RASTER_CLUSTER_WORDS, 8);
  assert.equal(HOT_CULL_CLUSTER_WORDS, 8);
  assert.equal(COLD_CLUSTER_META_WORDS, 4);
  assert.equal(RESIDENT_CLUSTER_WORDS, 20);
  assert.equal(RESIDENT_CLUSTER_BYTES, 80);
  assert.equal(HOT_RASTER_CLUSTER_OFFSETS.positionOrigin, 4);
  assert.equal(HOT_RASTER_CLUSTER_OFFSETS.posScale, 7);
  assert.equal(HOT_CULL_CLUSTER_OFFSETS.cone, 3);

  const { descriptor, page } = triangleProductFixture();
  const prepared = await prepareResidentClusterPage(descriptor, 0, page.buffer.slice(page.byteOffset, page.byteOffset + page.byteLength));
  assert.equal(prepared.rasterRows.length, HOT_RASTER_CLUSTER_WORDS);
  assert.equal(prepared.cullRows.length, HOT_CULL_CLUSTER_WORDS);
  assert.equal(prepared.coldRows.length, COLD_CLUSTER_META_WORDS);
  const cone = prepared.cullRows[HOT_CULL_CLUSTER_OFFSETS.cone];
  assert.notEqual(cone, 0, "planar triangle cluster must produce a valid normal cone");
  const [ax, ay, az, cutoff] = unpackSnorm4(cone);
  assert.ok(Math.abs(ax) < 0.02 && Math.abs(ay) < 0.02 && az > 0.99);
  assert.ok(cutoff > 0 && cutoff < 0.05);

  // Opposed front/back triangles span 180 degrees -> mindp <= 0.1 -> 0 sentinel.
  const opposedSoA = new Float32Array([
    -1, 1, 0,
    -1, -1, 1,
    0, 0, 0
  ]);
  const opposedIndices = new Uint8Array([0, 1, 2, 0, 2, 1]);
  assert.equal(computeResidentClusterCone(opposedSoA, 3, opposedIndices, 2), 0);

  // Collinear degenerate triangle -> 0 sentinel.
  const collinearSoA = new Float32Array([0, 1, 2, 0, 0, 0, 0, 0, 0]);
  assert.equal(computeResidentClusterCone(collinearSoA, 3, new Uint8Array([0, 1, 2]), 1), 0);
});

test("quantized object-space normal cone culling has zero false rejections across sheared and mirrored transforms", () => {
  let state = 0x6d3c9a71;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const randSigned = () => rand() * 2 - 1;

  let validCones = 0;
  let culledTrials = 0;
  for (let trial = 0; trial < 5000; trial++) {
    // Build a curved cap of 8 triangles on a random spherical patch.
    const vertexCount = 10;
    const xs = new Float32Array(vertexCount);
    const ys = new Float32Array(vertexCount);
    const zs = new Float32Array(vertexCount);
    const spread = 0.15 + rand() * 0.95;
    xs[0] = 0;
    ys[0] = 0;
    zs[0] = 1;
    for (let v = 1; v < vertexCount; v++) {
      const angle = ((v - 1) / (vertexCount - 1)) * Math.PI * 2;
      const r = spread * (0.6 + 0.4 * rand());
      const z = Math.cos(r);
      const s = Math.sin(r);
      xs[v] = Math.cos(angle) * s;
      ys[v] = Math.sin(angle) * s;
      zs[v] = z;
    }
    const soa = new Float32Array(vertexCount * 3);
    soa.set(xs, 0);
    soa.set(ys, vertexCount);
    soa.set(zs, vertexCount * 2);
    const triCount = vertexCount - 1;
    const tris = new Uint8Array(triCount * 3);
    for (let t = 0; t < triCount; t++) {
      tris[t * 3] = 0;
      tris[t * 3 + 1] = t + 1;
      tris[t * 3 + 2] = t + 2 < vertexCount ? t + 2 : 1;
    }
    const cone = computeResidentClusterCone(soa, vertexCount, tris, triCount);
    if (cone === 0) continue;
    validCones++;

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let v = 0; v < vertexCount; v++) {
      minX = Math.min(minX, xs[v]); maxX = Math.max(maxX, xs[v]);
      minY = Math.min(minY, ys[v]); maxY = Math.max(maxY, ys[v]);
      minZ = Math.min(minZ, zs[v]); maxZ = Math.max(maxZ, zs[v]);
    }

    // Random invertible 3x3 linear part including shear, non-uniform scale and negative determinant.
    const c0 = [randSigned() * 2, randSigned() * 0.6, randSigned() * 0.6];
    const c1 = [randSigned() * 0.6, randSigned() * 2, randSigned() * 0.6];
    const c2 = [randSigned() * 0.6, randSigned() * 0.6, (trial % 2 === 0 ? -1 : 1) * (0.5 + rand() * 2)];
    const cross = (a, b) => [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0]
    ];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const nx = cross(c1, c2);
    const ny = cross(c2, c0);
    const nz = cross(c0, c1);
    const det = dot(c0, nx);
    if (Math.abs(det) <= 1e-3) continue;
    const tx = [randSigned() * 10, randSigned() * 10, randSigned() * 10];
    const eyeWorld = [randSigned() * 8, randSigned() * 8, randSigned() * 8];

    const dEye = [eyeWorld[0] - tx[0], eyeWorld[1] - tx[1], eyeWorld[2] - tx[2]];
    const eyeObj = [dot(nx, dEye) / det, dot(ny, dEye) / det, dot(nz, dEye) / det];
    const center = [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];
    const radius = Math.hypot((maxX - minX) * 0.5, (maxY - minY) * 0.5, (maxZ - minZ) * 0.5);
    const toCenter = [center[0] - eyeObj[0], center[1] - eyeObj[1], center[2] - eyeObj[2]];
    const dist = Math.hypot(toCenter[0], toCenter[1], toCenter[2]);
    const [ax, ay, az, cutoff] = unpackSnorm4(cone);
    const guard = (dist + radius + Math.hypot(eyeObj[0], eyeObj[1], eyeObj[2])) * 1e-4;
    const coneOccluded =
      dist > radius &&
      toCenter[0] * ax + toCenter[1] * ay + toCenter[2] * az >= cutoff * dist + radius + guard;
    if (!coneOccluded) continue;
    culledTrials++;

    // Every world-space triangle (with winding swap when det < 0, matching emit_indexed_packet)
    // must be strictly backfacing from eyeWorld!
    const mirror = det < 0;
    const toWorld = (v) => [
      c0[0] * xs[v] + c1[0] * ys[v] + c2[0] * zs[v] + tx[0],
      c0[1] * xs[v] + c1[1] * ys[v] + c2[1] * zs[v] + tx[1],
      c0[2] * xs[v] + c1[2] * ys[v] + c2[2] * zs[v] + tx[2]
    ];
    for (let t = 0; t < triCount; t++) {
      const i0 = tris[t * 3];
      const i1 = mirror ? tris[t * 3 + 2] : tris[t * 3 + 1];
      const i2 = mirror ? tris[t * 3 + 1] : tris[t * 3 + 2];
      const w0 = toWorld(i0), w1 = toWorld(i1), w2 = toWorld(i2);
      const e1 = [w1[0] - w0[0], w1[1] - w0[1], w1[2] - w0[2]];
      const e2 = [w2[0] - w0[0], w2[1] - w0[1], w2[2] - w0[2]];
      const nWorld = cross(e1, e2);
      const viewVec = [w0[0] - eyeWorld[0], w0[1] - eyeWorld[1], w0[2] - eyeWorld[2]];
      assert.ok(dot(viewVec, nWorld) > 0, `false cone cull at trial ${trial}, tri ${t}`);
    }
  }
  assert.ok(validCones > 2000, "fixture must exercise thousands of valid normal cones");
  assert.ok(culledTrials > 400, "fixture must exercise hundreds of backfacing culled trials");
});

test("static complementary DAG cut bounds tighten cluster/triangle upper bounds and roleExcluded omits non-matching seeds", async () => {
  const { descriptor } = await streamingProductFixture(4);
  const readiness = new GeometryGroupReadiness(descriptor);
  readiness.plan([0], []).commit();
  const asset = { descriptor, asset: 0, hierarchyRelocation: 0, bounds: readiness.traversal };
  assert.ok(Number.isFinite(asset.bounds.assetCutBounds[0]));

  const cutClusters = geometryTraversalClusterUpperBound(asset);
  const cutTriangles = geometryTraversalTriangleUpperBound(asset);
  // 4-level refine chain has 4 groups (all-LOD = 4) refining 0->1->2->3, so complementary cut is 1!
  assert.equal(cutClusters, 1);
  assert.equal(cutTriangles, 1);

  // Disjoint spatial forest of 5 leaves has cut == 5.
  const spatial = deepProductFixture(4).descriptor;
  const spatialReadiness = new GeometryGroupReadiness(spatial);
  spatialReadiness.plan([0], []).commit();
  const spatialAsset = { descriptor: spatial, asset: 0, hierarchyRelocation: 0, bounds: spatialReadiness.traversal };
  assert.equal(geometryTraversalClusterUpperBound(spatialAsset), 5);
  assert.equal(geometryTraversalTriangleUpperBound(spatialAsset), 5);

  const inputs = [
    { instance: 0, geometry: 0, asset, roleExcluded: false },
    { instance: 1, geometry: 0, asset, roleExcluded: true },
    { instance: 2, geometry: 0, asset, roleExcluded: false }
  ];
  const roots = new DataView(descriptor.assetRecords.buffer, descriptor.assetRecords.byteOffset).getUint32(76, true);
  const plan = geometryTraversalPlan(inputs, 128, 16);
  assert.equal(plan.batches.length, 1);
  assert.equal(plan.batches[0].count, 2 * roots);
  assert.equal(plan.clusterBound, 2, "the reported bound is the static complementary cut per instance");
  assert.equal(plan.seeds.length, 2 * roots * 4);
  for (let i = 0; i < plan.seeds.length; i += 4) {
    assert.notEqual(plan.seeds[i], 1, "excluded instance 1 must never emit seeds");
  }

  const queue = viewGeometryCapacity(32768, 8);
  assert.equal(queue.refs, 32768);
  assert.equal(queue.hwClustersBytes, 32768 * 8);
  assert.equal(queue.swClustersBytes, 32768 * 8);
  assert.equal(queue.binTagsBytes, 32768 * 4);
});
