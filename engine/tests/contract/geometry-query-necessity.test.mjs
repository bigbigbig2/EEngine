import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { triangleProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { attachTriangleQuerySection } from "../helpers/geometry-query-fixture.mjs";
import { validateGeometryQueryIndex, verifyGeometryQueryIndexContent, verifyGeometryQueryPage, decodeGeometryQueryPage, geometryQueryPrimitiveIdentity } from "../../.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";

function cohortFixture() {
  const { descriptor, page } = triangleProductFixture();
  descriptor.groupDirectory = new Uint8Array(48);
  descriptor.hierarchyNodes = new Uint8Array(144);
  descriptor.rootNodeIds = new Uint32Array([0, 1, 2]);
  descriptor.pageRecords = new Uint8Array(64);
  const groups = new DataView(descriptor.groupDirectory.buffer);
  const nodes = new DataView(descriptor.hierarchyNodes.buffer);
  const assets = new DataView(descriptor.assetRecords.buffer);
  for (let group = 0; group < 3; group++) {
    groups.setUint32(group * 16, group < 2 ? 0 : 1, true);
    groups.setUint32(group * 16 + 4, group === 1 ? 176 : 0, true);
    groups.setUint32(group * 16 + 8, 176, true);
    groups.setUint32(group * 16 + 12, group < 2 ? 1 : 0, true);
    nodes.setUint32(group * 48 + 44, 1 | (group << 1), true);
  }
  for (const at of [76, 84, 92, 112]) assets.setUint32(at, 3, true);
  const coarse = new Uint8Array(352);
  coarse.set(page); coarse.set(page, 176);
  const cv = new DataView(coarse.buffer);
  for (const at of [0, 176]) { cv.setUint32(at + 76, 2, true); coarse[at + 46] = 1; }
  cv.setFloat32(16, 100, true); cv.setFloat32(28, 101, true);
  attachTriangleQuerySection(descriptor, [coarse, page]);
  const index = descriptor.queryIndex, pages = descriptor.queryPages;
  Object.defineProperty(descriptor, "queryIndex", { value: index, writable: true });
  Object.defineProperty(descriptor, "queryPages", { value: pages });
  const raw = new Uint8Array(128), view = new DataView(raw.buffer);
  raw.set(pages[0]); view.setUint32(16, 128, true);
  view.setUint32(72, 0xfffffffe, true);
  view.setUint32(76, 1, true); view.setUint32(80, 0, true);
  view.setUint32(96, 1, true); view.setUint32(100, 3, true);
  [0xffffffff, 19, 0xffffffff, 23, 29, 31].forEach((value, i) => view.setUint32(104 + i * 4, value, true));
  pages[0] = raw;
  const iv = new DataView(index.buffer), directory = iv.getUint32(72, true);
  index.set(createHash("sha256").update(raw).digest(), directory);
  iv.setUint32(directory + 32, 128, true);
  index.fill(0, 80, 112); index.set(createHash("sha256").update(index).digest(), 80);
  return descriptor;
}

test("coarse u32 identity and partial-invalid vertex exceptions remain authenticated", async () => {
  const descriptor = cohortFixture(), index = validateGeometryQueryIndex(descriptor);
  await verifyGeometryQueryIndexContent(index);
  await verifyGeometryQueryPage(descriptor, 0, descriptor.queryPages[0].buffer);
  const page = decodeGeometryQueryPage(descriptor, 0, descriptor.queryPages[0].buffer);
  assert.equal(geometryQueryPrimitiveIdentity(page, 0, 0), 0xfffffffe);
  assert.equal(page.view.getUint32(page.data + 4, true), 19);
  assert.deepEqual([...index.incomingClusters], [0, 1]);
  const cut = geometryQueryCut(descriptor, [{ active: true, domain: null, maximumError: 1e20 }]);
  assert.deepEqual(cut.clusters, [2]); assert.deepEqual(cut.pages, [1]);
  descriptor.queryPages[0][108] ^= 1;
  await assert.rejects(verifyGeometryQueryPage(descriptor, 0, descriptor.queryPages[0].buffer), /hash mismatch/);
});

test("descendant bounds survive outside coarse geometry; shared leaf appears once and cycles fail", () => {
  const descriptor = cohortFixture();
  const demand = { active: true, domain: { min: [0.1, 0.1, -0.1], max: [0.2, 0.2, 0.1] }, maximumError: 0 };
  assert.deepEqual(geometryQueryCut(descriptor, [demand]).clusters, [2]);
  const view = new DataView(descriptor.queryIndex.buffer);
  view.setUint32(view.getUint32(68, true), 0, true);
  assert.throws(() => validateGeometryQueryIndex(descriptor), /cycle|refinement/);
});
