import assert from "node:assert/strict";
import test from "node:test";
import { triangleProductFixture, streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { encodeVisibilityKey, decodeVisibilityKey } from "../../.test-dist/gpu/GpuVisibilityKeyAbi.js";
import { GeometryGroupReadiness } from "../../.test-dist/gpu/GeometryGroupReadiness.js";
import { geometryTraversalPlan } from "../../.test-dist/render/GeometryTraversalPlan.js";
import { viewGeometryCapacity, VIEW_GEOMETRY_CONTROL_BYTES, VIEW_GEOMETRY_CONTROL_HIGH_OFFSETS, VIEW_GEOMETRY_CONTROL_OFFSETS, viewGeometryControlSnapshot } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { GeometryTraversalBounds } from "../../.test-dist/assets/geometry-product/GeometryTraversalBounds.js";
import { materialCoverageMode } from "../../.test-dist/material/CanonicalMaterial.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { TransparencyMode } from "../../.test-dist/material/enums.js";

test("only proven constant alpha-one Standard BLEND is reduced to opaque", () => {
  const material = new StandardMaterial();
  material.transparency_mode = TransparencyMode.Transparent;
  assert.equal(materialCoverageMode(material), "opaque");
  const classification = material.onStructureChanged.generation;
  material.diffuse_color.a = 0.999;
  assert.equal(materialCoverageMode(material), "transparent");
  assert.ok(material.onStructureChanged.generation > classification, "alpha class transition must invalidate instance flags");
  material.diffuse_color.a = 1;
  material.texture_albedo = {};
  assert.equal(materialCoverageMode(material), "transparent");
  material.texture_albedo = undefined;
  material.appearance_definition = {};
  assert.equal(materialCoverageMode(material), "transparent");
  material.transparency_mode = TransparencyMode.AlphaTested;
  assert.equal(materialCoverageMode(material), "masked");
});

test("ABI5 retains full instance identity and resident identity independently of temporary work slots", () => {
  const key = encodeVisibilityKey(0xfffffffd, 0xfffffe, 127);
  assert.deepEqual(key, [0xfffffffd, 0x7ffffffe]);
  assert.deepEqual(decodeVisibilityKey(key), {
    kind: "valid",
    instanceSlot: 0xfffffffd,
    descriptorSlot: 0xfffffe,
    localPrimitive: 127
  });
  assert.deepEqual(decodeVisibilityKey([0xffffffff, 0xffffffff]), { kind: "empty" });
  assert.equal(decodeVisibilityKey([1, 0x00ffffff]).kind, "invalid");
  assert.throws(() => encodeVisibilityKey(0xffffffff, 1, 0), RangeError);
  assert.throws(() => encodeVisibilityKey(0, 1, 128), RangeError);
});

test("effective capacity includes the candidate map, restores on abort and never drops the tail batch", () => {
  const { descriptor } = triangleProductFixture();
  const readiness = new GeometryGroupReadiness(descriptor);
  assert.equal(readiness.traversal.counts[0], 0);
  const candidate = readiness.plan([0], []);
  assert.equal(readiness.traversal.counts[0], 0, "planning cannot mutate an unowned transaction");
  candidate.activate();
  assert.equal(readiness.traversal.counts[0], 1);
  candidate.rollback();
  assert.equal(readiness.traversal.counts[0], 0);
  readiness.plan([0], []).commit();
  const asset = { descriptor, asset: 0, hierarchyRelocation: 0, bounds: readiness.traversal };
  const plan = geometryTraversalPlan(
    Array.from({ length: 130 }, (_, instance) => ({ instance, geometry: 0, asset })),
    128
  );
  assert.equal(plan.clusterBound, 130);
  assert.deepEqual(
    plan.batches.map((batch) => batch.upperBound),
    [128, 2]
  );
  assert.deepEqual(
    Array.from({ length: 130 }, (_, i) => plan.seeds[i * 4]),
    Array.from({ length: 130 }, (_, i) => i)
  );
});

test("missing ancestor blocks fine readiness and retirement preserves the terminal cut", async () => {
  const { descriptor } = await streamingProductFixture(3);
  const readiness = new GeometryGroupReadiness(descriptor);
  readiness.plan([2], []).commit();
  assert.deepEqual([...readiness.effective], [0, 0, 0]);
  readiness.plan([0, 1], []).commit();
  assert.deepEqual([...readiness.effective], [1, 1, 1]);
  assert.equal(readiness.canRetire(0), false);
  assert.equal(readiness.canRetire(1), false);
  readiness.plan([], [2]).commit();
  assert.deepEqual([...readiness.effective], [1, 1, 0]);
  assert.equal(readiness.canRetire(1), true);
});

test("residency certificate retains every first missing refine edge and rolls it back atomically", async () => {
  const { descriptor } = await streamingProductFixture(4);
  const readiness = new GeometryGroupReadiness(descriptor);
  const frontier = () => [...readiness.traversal.queueNodes];
  assert.deepEqual(frontier(), [1, 0, 0, 0], "bootstrap demand must survive an entirely missing map");
  readiness.plan([0], []).commit();
  assert.deepEqual(frontier(), [1, 1, 0, 0], "root plus first missing successor, not all absent fine levels");
  const candidate = readiness.plan([1], []);
  candidate.activate();
  assert.deepEqual(frontier(), [1, 1, 1, 0]);
  candidate.rollback();
  assert.deepEqual(frontier(), [1, 1, 0, 0], "aborted activation cannot leave a next-level demand certificate");
  readiness.plan([1, 2, 3], []).commit();
  assert.deepEqual(frontier(), [1, 1, 1, 1]);
  assert.equal(readiness.traversal.assetCutBounds[0], 1,
    "four resident representations of one source triangle are alternatives, not four output refs");
  const asset = { descriptor, bounds: readiness.traversal, asset: 0, hierarchyRelocation: 0 };
  const plan = geometryTraversalPlan(Array.from({ length: 40 }, (_, instance) =>
    ({ instance, geometry: 0, asset })), 128, 32768);
  assert.equal(plan.clusterBound, 40);
  assert.equal(plan.batches.length, 1);
  assert.equal(plan.seeds.length / 4, 160, "all four spatial roots per instance remain, even with a one-ref cut bound");
  readiness.plan([], [3]).commit();
  assert.deepEqual(frontier(), [1, 1, 1, 1], "retired fine payload remains reachable as a demand frontier");
  readiness.plan([], [2]).commit();
  assert.deepEqual(frontier(), [1, 1, 1, 0]);
});

test("complementary cut bound dominates independent enumeration of a shared-descendant multi-terminal DAG", () => {
  const { descriptor: base } = triangleProductFixture();
  // Two terminal roots share fine group2, which refines into exact leaf group3.
  // This fixture deliberately makes summed recursive cuts overcount shared DAG
  // descendants. A certificate may overcount, but can never miss an alternative.
  const fine = [[2, 2], [2], [3, 3, 3], [-1, -1, -1, -1]];
  const clusterCount = fine.flat().length, groups = 64, clusters = groups + 4 * 80;
  const controlIndex = new Uint8Array(clusters + clusterCount * 16);
  const control = new DataView(controlIndex.buffer);
  [0x3543474f, 5, controlIndex.length, 4, clusterCount, groups, clusters].forEach((v, i) => control.setUint32(i * 4, v, true));
  const hierarchyNodes = new Uint8Array(4 * 48), groupDirectory = new Uint8Array(4 * 16);
  const nodes = new DataView(hierarchyNodes.buffer), directory = new DataView(groupDirectory.buffer);
  const assetRecords = base.assetRecords.slice(), asset = new DataView(assetRecords.buffer);
  asset.setUint32(76, 4, true); asset.setUint32(84, 4, true); asset.setUint32(92, 4, true);
  let first = 0;
  fine.forEach((children, group) => {
    const flags = group < 2 ? 1 : 0, at = groups + group * 80;
    directory.setUint32(group * 16, group, true);
    directory.setUint32(group * 16 + 12, flags, true);
    control.setUint32(at, group, true); control.setUint32(at + 8, first, true);
    control.setUint32(at + 12, children.length, true); control.setUint32(at + 20, group < 2 ? 2 : group === 2 ? 1 : 0, true);
    control.setUint32(at + 24, flags, true); control.setFloat32(at + 28, 1, true);
    nodes.setUint32(group * 48 + 44, (1 | (group << 1) | ((children.length - 1) << 25)) >>> 0, true);
    children.forEach((child, local) => {
      const c = clusters + first++ * 16;
      control.setUint32(c, child >>> 0, true); control.setUint32(c + 4, 3 | (1 << 16), true);
      control.setUint32(c + 12, 64 + local * 44, true);
    });
  });
  const descriptor = { ...base, assetRecords, hierarchyNodes, groupDirectory,
    rootNodeIds: new Uint32Array([0, 1, 2, 3]), controlIndex };
  const bounds = new GeometryTraversalBounds(descriptor);
  for (let resident = 0; resident < 16; resident++) {
    if ((resident & 4) && (resident & 3) !== 3) continue;
    if ((resident & 8) && !(resident & 4)) continue;
    bounds.update(new Map(fine.map((_, group) => [group, (resident & (1 << group)) !== 0])));
    for (let choices = 0; choices < 4; choices++) {
      const selected = group => group < 2 || (choices & (1 << (group - 2))) !== 0;
      let actual = 0;
      fine.forEach((children, group) => {
        if (!(resident & (1 << group)) || !selected(group)) return;
        for (const child of children) {
          if (child < 0 || !(resident & (1 << child)) || !selected(child)) actual++;
        }
      });
      assert.ok(bounds.assetCutBounds[0] >= actual,
        `all legal outputs fit: residency=${resident}, refine choices=${choices}, actual=${actual}`);
    }
  }
  const nonmonotone = controlIndex.slice();
  new DataView(nonmonotone.buffer).setFloat32(groups + 28, 0, true);
  const external = { ...descriptor, controlIndex: nonmonotone };
  const unproved = new GeometryTraversalBounds(external);
  unproved.update(new Map(fine.map((_, group) => [group, true])));
  assert.equal(unproved.assetCutBounds[0], Infinity,
    "an accepted nonmonotone metric cannot borrow a downward-closed cut proof");
  const plan = geometryTraversalPlan([{ instance: 0, geometry: 0,
    asset: { descriptor: external, asset: 0, hierarchyRelocation: 0, bounds: unproved } }], 128);
  assert.equal(plan.clusterBound, clusterCount,
    "all effective representations stay capacity-covered when the tighter proof is unavailable");
});

test("all execution bins partition one packet and optional topology has a separate exact bound", () => {
  const native = viewGeometryCapacity(16384, 6, false);
  const portable = viewGeometryCapacity(16384, 6, true);
  assert.equal(native.payloadBytes, 16 * 128 * 16384);
  assert.equal(portable.payloadBytes, 12 * 128 * 16384);
  const large = viewGeometryCapacity(131072, 6, false);
  assert.equal(large.payloadBytes, 256 * 1024 ** 2);
  assert.equal(((1048575 << 8) | 255) >>> 0, 268435455,
    "largest ref/alias remains an exact uint32 index independent of pixel identity");
  assert.throws(() => viewGeometryCapacity(1048577, 6, false), RangeError);
  // A whole traversal batch is one packet: refs follow the queue, while the
  // byte budget caps only the triangle payload the GPU reserves from.
  const batch = viewGeometryCapacity(1048576, 6, false, 8 * 1024 * 1024);
  assert.equal(batch.refs, 1048576);
  assert.equal(batch.triangleCapacity, 8 * 1024 * 1024);
  assert.equal(batch.payloadBytes, 128 * 1024 ** 2);
  assert.equal(viewGeometryCapacity(16384, 100, false).payloadBytes, native.payloadBytes);
});

test("conservative multi-billion triangle certificates split complete queues without a diagnostic u32 veto", () => {
  const { descriptor: base } = triangleProductFixture();
  const assetRecords = base.assetRecords.slice();
  const roots = 2;
  new DataView(assetRecords.buffer).setUint32(72, 0, true);
  new DataView(assetRecords.buffer).setUint32(76, roots, true);
  const hierarchyNodes = new Uint8Array(roots * 48);
  for (let root = 0; root < roots; root++) new DataView(hierarchyNodes.buffer).setUint32(root * 48 + 44, 1, true);
  const descriptor = { ...base, assetRecords, hierarchyNodes, rootNodeIds: new Uint32Array([0, 1]) };
  const perInstance = 900000;
  const bounds = { counts: new Float64Array([perInstance / 2, perInstance / 2]), queueNodes: new Uint32Array([1, 1]), assetCutBounds: new Float64Array([perInstance]), revision: 1 };
  const asset = { descriptor, bounds, asset: 0, hierarchyRelocation: 0 };
  const inputs = Array.from({ length: 64 }, (_, instance) => ({ instance, geometry: 0, asset }));
  const plan = geometryTraversalPlan(inputs, 1048576);
  assert.equal(plan.clusterBound, 64 * perInstance);
  assert.ok(plan.clusterBound * 128 > 2 ** 32);
  assert.equal(plan.seeds.length / 4, 64 * roots);
  assert.equal(plan.batches.reduce((n, b) => n + b.upperBound, 0), plan.clusterBound);
  assert.ok(plan.batches.every(b => b.upperBound <= 1048576));
  const bytes = new ArrayBuffer(VIEW_GEOMETRY_CONTROL_BYTES), view = new DataView(bytes);
  const expected = 2 ** 32 + 987;
  view.setUint32(VIEW_GEOMETRY_CONTROL_OFFSETS.emittedTriangles, 987, true);
  view.setUint32(VIEW_GEOMETRY_CONTROL_HIGH_OFFSETS.emittedTriangles, 1, true);
  view.setUint32(VIEW_GEOMETRY_CONTROL_OFFSETS.status, 8, true);
  const snapshot = viewGeometryControlSnapshot(bytes);
  assert.equal(snapshot.emittedTriangles, expected);
  assert.equal(snapshot.status, 8, "failure status is never truncated or mixed with diagnostic carry");
});

test("control queues split a branching forest independently of packet scratch and retain every leaf", () => {
  const { descriptor: base } = triangleProductFixture();
  const hierarchyNodes = new Uint8Array(63 * 48);
  const data = new DataView(hierarchyNodes.buffer);
  const counts = new Float64Array(63);
  for (let node = 62; node >= 0; node--) {
    if (node >= 31) {
      data.setUint32(node * 48 + 44, 1 | ((node - 31) << 1), true);
      counts[node] = 1;
    } else {
      data.setUint32(node * 48 + 44, ((node * 2 + 1) << 1) | (2 << 28), true);
      counts[node] = counts[node * 2 + 1] + counts[node * 2 + 2];
    }
  }
  const descriptor = { ...base, hierarchyNodes, groupDirectory: new Uint8Array(32 * 16) };
  const queueNodes = new Uint32Array(63);
  for (let node = 62; node >= 0; node--) {
    queueNodes[node] = node >= 31 ? 1 : 1 + queueNodes[node * 2 + 1] + queueNodes[node * 2 + 2];
  }
  const bounds = { counts, queueNodes, revision: 1 };
  const asset = { descriptor, bounds, asset: 0, hierarchyRelocation: 7 };
  const members = Array.from({ length: 130 }, (_, instance) => ({ instance, geometry: 0, asset }));
  const plan = geometryTraversalPlan(members, 131072, 16);
  assert.equal(plan.clusterBound, 130 * 32);
  const leaves = new Set();
  const visit = (instance, node) => {
    if (node >= 31) {
      const key = `${instance}/${node}`;
      assert.equal(leaves.has(key), false, "seed subtrees must be disjoint");
      leaves.add(key);
    } else {
      visit(instance, node * 2 + 1);
      visit(instance, node * 2 + 2);
    }
  };
  for (let index = 0; index < plan.seeds.length; index += 4)
    visit(plan.seeds[index], plan.seeds[index + 2] - 7);
  assert.equal(leaves.size, 130 * 32);
  for (const batch of plan.batches) {
    assert.ok(batch.nodeBound <= 16);
    assert.equal(batch.maxDepth, 4);
  }
  counts.fill(0);
  bounds.revision++;
  const missing = geometryTraversalPlan(members, 131072, 16);
  assert.equal(missing.clusterBound, 0);
  assert.equal(missing.nodeBound, plan.nodeBound, "missing pages cannot erase demand traversal");
});
