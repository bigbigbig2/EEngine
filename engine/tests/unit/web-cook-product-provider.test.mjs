import { webCookTransferFixture } from "../helpers/web-cook-transfer-fixture.mjs";
import { attachTriangleQuerySection } from "../helpers/geometry-query-fixture.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

globalThis.GPUBufferUsage ??= Object.freeze({ COPY_DST: 8, STORAGE: 128 });
const { WebCookProductProvider } = await import("../../.test-dist/assets/web-cook/WebCookProductProvider.js");
const { encodeGeometryProductDescriptorBinaryV1 } = await import(
  "../../.test-dist/assets/geometry-product/GeometryProductBinaryV1.js"
);
const { GeometryProductAdmissionController } = await import(
  "../oracle/reference/retired-GeometryProductAdmission.mjs"
);

function fixture() {
  return webCookTransferFixture(1, 2, 9);
}

test("cook-complete ends revision enumeration but preserves page requests", async () => {
  const value = fixture();
  let request;
  const requested = new Promise((resolve) => {
    request = resolve;
  });
  async function* events() {
    const header = { protocolVersion: 2, sessionId: "settled", sessionGeneration: 1 };
    yield {
      ...header,
      type: "RevisionOffered",
      descriptor: encodeGeometryProductDescriptorBinaryV1(value.descriptor)
    };
    yield { ...header, type: "Progress", stage: "cook-complete", units: 1, bytes: 0, timings: {} };
    await requested;
    yield {
      ...header,
      type: "PageReady",
      productId: value.productId,
      revision: 2,
      pageId: 0,
      decodedHash128: value.hash.subarray(0, 16),
      decodedPageHash128: value.hash.subarray(0, 16),
      queryBytes: value.descriptor.queryPages[0].slice().buffer, bytes: value.page.buffer
    };
  }
  const provider = new WebCookProductProvider(events(), {
    maxBufferedPages: 1,
    maxBufferedBytes: 262144,
    returnOutputCredits() {},
    requestPage() {
      request();
    }
  });
  const iterator = provider.revisions()[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal((await iterator.next()).done, true);
  assert.equal((await first.value.readPage(0)).bytes.byteLength, 176);
  first.value.release();
  provider.release();
});

test("Web Product provider preserves metadata events and page ownership", async () => {
  const value = fixture(),
    credits = [],
    catalogs = [],
    progress = [];
  async function* events() {
    const header = { protocolVersion: 2, sessionId: "s", sessionGeneration: 1 };
    yield {
      ...header,
      type: "SceneCatalogReady",
      catalog: { primitiveCount: 1, mutable: { rejected: true } }
    };
    yield { ...header, type: "Progress", stage: "bootstrap", units: 1, bytes: 12, timings: { cook: 1 } };
    yield {
      ...header,
      type: "RevisionOffered",
      descriptor: encodeGeometryProductDescriptorBinaryV1(value.descriptor)
    };
    yield {
      ...header,
      type: "PageReady",
      productId: value.productId.slice(),
      revision: 2,
      pageId: 0,
      decodedHash128: value.hash.subarray(0, 16),
      decodedPageHash128: value.hash.subarray(0, 16),
      queryBytes: value.descriptor.queryPages[0].slice().buffer, bytes: value.page.buffer
    };
  }
  const provider = new WebCookProductProvider(events(), {
    maxBufferedPages: 1,
    maxBufferedBytes: 262144,
    returnOutputCredits: (blocks, bytes) => credits.push([blocks, bytes]),
    onSceneCatalogReady: (catalog) => catalogs.push(catalog),
    onProgress: (value) => progress.push(value)
  });
  const iterator = provider.revisions()[Symbol.asyncIterator]();
  const offered = await iterator.next();
  assert.equal(offered.done, false);
  const page = await offered.value.readPage(0);
  assert.strictEqual(page.bytes, value.page.buffer);
  assert.deepEqual(credits, [[1, 260]]);
  assert.deepEqual(catalogs, [{ primitiveCount: 1, mutable: { rejected: true } }]);
  assert.deepEqual(progress, [{ stage: "bootstrap", units: 1, bytes: 12, timings: { cook: 1 } }]);
  assert.deepEqual(provider.evidence(), {
    offeredRevisions: 1,
    bufferedPages: 0,
    bufferedBytes: 0,
    deliveredPages: 1,
    discardedPages: 0,
    staleEvents: 0,
    failures: 0
  });
  offered.value.release();
  provider.release();
});

test("Web Product provider reaches the shared Geometry Product admission and residency owner", async () => {
  const value = fixture(),
    credits = [],
    writes = [];
  async function* events() {
    const header = { protocolVersion: 2, sessionId: "s3", sessionGeneration: 4 };
    yield {
      ...header,
      type: "RevisionOffered",
      descriptor: encodeGeometryProductDescriptorBinaryV1(value.descriptor)
    };
    yield {
      ...header,
      type: "PageReady",
      productId: value.productId.slice(),
      revision: 2,
      pageId: 0,
      decodedHash128: value.hash.subarray(0, 16),
      decodedPageHash128: value.hash.subarray(0, 16),
      queryBytes: value.descriptor.queryPages[0].slice().buffer, bytes: value.page.buffer
    };
  }
  const provider = new WebCookProductProvider(events(), {
    maxBufferedPages: 1,
    maxBufferedBytes: 262144,
    returnOutputCredits: (blocks, bytes) => credits.push([blocks, bytes])
  });
  const device = {
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024 },
    createBuffer(d) {
      return { d, destroy() {} };
    },
    queue: {
      writeBuffer(buffer, offset, bytes) {
        writes.push({ buffer, offset, bytes: bytes.byteLength });
      }
    }
  };
  const controller = new GeometryProductAdmissionController(device);
  await controller.consume(provider);
  assert.equal(controller.evidence().activated, 1, JSON.stringify(controller.evidence()));
  assert.equal(controller.active?.residency.pageLocation(0)?.flags & 1, 1);
  assert.deepEqual(credits, [[1, 260]]);
  assert.equal(provider.evidence().deliveredPages, 1);
  controller.retireActive();
  provider.release();
});

test("Web Product provider asks the Worker for a page after a consumed transfer", async () => {
  const value = fixture(),
    credits = [],
    requests = [];
  let pushEvent;
  const pending = new Promise((resolve) => {
    pushEvent = resolve;
  });
  async function* events() {
    const header = { protocolVersion: 2, sessionId: "s4", sessionGeneration: 5 };
    yield {
      ...header,
      type: "RevisionOffered",
      descriptor: encodeGeometryProductDescriptorBinaryV1(value.descriptor)
    };
    await pending;
    yield {
      ...header,
      type: "PageReady",
      productId: value.productId.slice(),
      revision: 2,
      pageId: 0,
      decodedHash128: value.hash.subarray(0, 16),
      decodedPageHash128: value.hash.subarray(0, 16),
      queryBytes: value.descriptor.queryPages[0].slice().buffer, bytes: value.page.buffer
    };
  }
  const provider = new WebCookProductProvider(events(), {
    maxBufferedPages: 1,
    maxBufferedBytes: 262144,
    returnOutputCredits: (blocks, bytes) => credits.push([blocks, bytes]),
    requestPage: (productId, revision, pageId) => {
      requests.push([productId, revision, pageId]);
      pushEvent();
    }
  });
  const iterator = provider.revisions()[Symbol.asyncIterator]();
  const offered = await iterator.next();
  const page = await offered.value.readPage(0);
  assert.strictEqual(page.bytes, value.page.buffer);
  assert.deepEqual(
    requests.map((request) => [request[1], request[2]]),
    [[2, 0]]
  );
  assert.deepEqual(credits, [[1, 260]]);
  offered.value.release();
  provider.release();
});
