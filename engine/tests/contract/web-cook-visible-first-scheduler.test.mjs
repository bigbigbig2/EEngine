import { webCookTransferFixture } from "../helpers/web-cook-transfer-fixture.mjs";
import { attachTriangleQuerySection } from "../helpers/geometry-query-fixture.mjs";
import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";

const { WebCookCoordinator } = await import("../../.test-dist/assets/web-cook/WebCookCoordinator.js");
const { encodeGeometryProductDescriptorBinaryV1 } = await import(
  "../../.test-dist/assets/geometry-product/GeometryProductBinaryV1.js"
);

function makeGlb() {
  const document = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: 42 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  };
  const encoded = new TextEncoder().encode(JSON.stringify(document));
  const json = new Uint8Array(Math.ceil(encoded.byteLength / 4) * 4);
  json.set(encoded);
  json.fill(0x20, encoded.byteLength);
  const bin = new Uint8Array(42),
    view = new DataView(bin.buffer);
  [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
  ].forEach((vertex, index) =>
    vertex.forEach((component, axis) => view.setFloat32(index * 12 + axis * 4, component, true)),
  );
  view.setUint16(36, 0, true);
  view.setUint16(38, 1, true);
  view.setUint16(40, 2, true);
  const bytes = new Uint8Array(12 + 8 + json.byteLength + 8 + bin.byteLength),
    header = new DataView(bytes.buffer);
  header.setUint32(0, 0x46546c67, true);
  header.setUint32(4, 2, true);
  header.setUint32(8, bytes.byteLength, true);
  header.setUint32(12, json.byteLength, true);
  header.setUint32(16, 0x4e4f534a, true);
  bytes.set(json, 20);
  const binHeader = 20 + json.byteLength;
  header.setUint32(binHeader, bin.byteLength, true);
  header.setUint32(binHeader + 4, 0x004e4942, true);
  bytes.set(bin, binHeader + 8);
  return bytes;
}

function productFixture() {
  return webCookTransferFixture(1,0);
}

test("Phase F contract separates first activation from total progressive completion", async () => {
  const glb = makeGlb(),
    product = productFixture();
  let releaseRefinement;
  const refinement = new Promise((resolve) => {
    releaseRefinement = resolve;
  });
  const fetch = async (_url, init) => {
    const match = String(init.headers.Range).match(/bytes=(\d+)-(\d+)/);
    const start = Number(match[1]),
      end = Number(match[2]);
    return new Response(glb.slice(start, end + 1), {
      status: 206,
      headers: { "Content-Range": `bytes ${start}-${end}/${glb.byteLength}`, "Content-Encoding": "identity" },
    });
  };
  const coordinator = new WebCookCoordinator("phase-f-contract", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 2 * 786432,
      maxQueuedEvents: 32,
    },
    source: { fetch },
    bootstrapUnitCount: 1,
    cooker: {
      async cookProgressive(_units, _context, onRevision) {
        await onRevision({
          descriptor: encodeGeometryProductDescriptorBinaryV1(product.descriptor),
          productId: product.productId,
          revision: 0,
          pageCount: 1,
          async readPage(pageId) {
            return {
              pageId,
              decodedHash128: product.hash.subarray(0, 16),
              decodedPageHash128: product.hash.subarray(0, 16),
              queryBytes: product.descriptor.queryPages[0].slice().buffer, bytes: product.page.slice().buffer,
            };
          },
          release() {},
        });
        await refinement;
      },
    },
  });
  await coordinator.open("https://example.test/phase-f-contract.glb");
  coordinator.grantOutputCredits(1, 786432);
  await coordinator.cookBootstrap();
  assert.equal(coordinator.evidence().state, "cooking");
  assert.equal(typeof coordinator.evidence().firstMeaningfulFrameMs, "number");
  assert.equal(coordinator.evidence().totalCookMs, undefined);
  releaseRefinement();
  await coordinator.waitForCookCompletion();
  assert.equal(coordinator.evidence().state, "complete");
  assert.equal(typeof coordinator.evidence().totalCookMs, "number");
  coordinator.dispose();
});

test("Phase F rejects a producer that never offers a first revision", async () => {
  const glb = makeGlb();
  const coordinator = new WebCookCoordinator("phase-f-no-revision", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 786432,
      maxQueuedEvents: 16,
    },
    source: {
      fetch: async (_url, init) => {
        const match = String(init.headers.Range).match(/bytes=(\d+)-(\d+)/);
        const start = Number(match[1]),
          end = Number(match[2]);
        return new Response(glb.slice(start, end + 1), {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end}/${glb.byteLength}`,
            "Content-Encoding": "identity",
          },
        });
      },
    },
    bootstrapUnitCount: 1,
    cooker: { async cookProgressive() {} },
  });
  await coordinator.open("https://example.test/phase-f-no-revision.glb");
  coordinator.grantOutputCredits(1, 786432);
  await assert.rejects(coordinator.cookBootstrap(), /without offering a revision/);
  assert.equal(coordinator.evidence().state, "failed");
  coordinator.dispose();
});
