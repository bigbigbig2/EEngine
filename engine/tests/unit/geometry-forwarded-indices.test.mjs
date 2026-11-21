import assert from "node:assert/strict";
import test from "node:test";
import { streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { cloneGeometryProductDescriptorV1 } from "../../.test-dist/assets/geometry-product/GeometryProductV1.js";
import { geometryControlIndex } from "../../.test-dist/assets/geometry-product/GeometryControlIndex.js";
import { geometryProductWorkload } from "../../.test-dist/assets/geometry-product/GeometryProductWorkload.js";
import { importForwardedGeometryIndices } from "../../.test-dist/assets/geometry-product/GeometryForwardedIndices.js";

async function forwarded() {
  const { descriptor } = await streamingProductFixture(2);
  const { bytes: _bytes, view: _view, ...control } = geometryControlIndex(descriptor);
  return { descriptor, derived: { control, workload: geometryProductWorkload(descriptor) } };
}

test("forwarded indices install on a structurally equal descriptor without a rescan", async () => {
  const { descriptor, derived } = await forwarded();
  // A Worker receives a structured clone: a new descriptor object, cold caches.
  const received = cloneGeometryProductDescriptorV1(descriptor);
  importForwardedGeometryIndices(received, derived);
  const index = geometryControlIndex(received);
  assert.equal(index.incomingOffsets, derived.control.incomingOffsets, "installed, not recomputed");
  assert.equal(index.bytes, received.controlIndex, "views the receiving descriptor's own bytes");
  assert.equal(geometryProductWorkload(received), derived.workload);
});

test("a forward that does not match its descriptor is rejected before install", async () => {
  const { descriptor, derived } = await forwarded();
  const cases = [
    { ...derived, control: { ...derived.control, groupCount: derived.control.groupCount + 1 } },
    { ...derived, control: { ...derived.control, clusterCount: derived.control.clusterCount + 1 } },
    { ...derived, control: { ...derived.control, incomingOffsets: [...derived.control.incomingOffsets] } },
    {
      ...derived,
      control: { ...derived.control, incomingClusters: derived.control.incomingClusters.subarray(1) }
    },
    {
      ...derived,
      workload: { ...derived.workload, groupMeshletCounts: derived.workload.groupMeshletCounts.subarray(1) }
    },
    { ...derived, workload: { ...derived.workload, assets: [] } }
  ];
  for (const bad of cases) {
    const received = cloneGeometryProductDescriptorV1(descriptor);
    assert.throws(() => importForwardedGeometryIndices(received, bad), /indices .* match their descriptor/);
    // Nothing was installed: the receiving Worker still derives its own indices.
    assert.notEqual(geometryControlIndex(received).incomingOffsets, derived.control.incomingOffsets);
  }
});
