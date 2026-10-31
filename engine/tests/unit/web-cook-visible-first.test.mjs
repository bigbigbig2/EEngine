import { attachTriangleQuerySection } from "../helpers/geometry-query-fixture.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

const { WebCookCoordinator } = await import("../../.test-dist/assets/web-cook/WebCookCoordinator.js");
const { encodeGeometryProductDescriptorBinaryV1, decodeGeometryProductDescriptorBinaryV1 } = await import(
  "../../.test-dist/assets/geometry-product/GeometryProductBinaryV1.js"
);

function makeTwoPrimitiveGlb() {
  const document = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: 86 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
      { buffer: 0, byteOffset: 44, byteLength: 36 },
      { buffer: 0, byteOffset: 80, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
      { bufferView: 2, componentType: 5126, count: 3, type: "VEC3", min: [10, 0, 0], max: [11, 1, 0] },
      { bufferView: 3, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] },
      { primitives: [{ attributes: { POSITION: 2 }, indices: 3 }] },
    ],
    nodes: [{ mesh: 0 }, { mesh: 1 }],
    scenes: [{ nodes: [0, 1] }],
  };
  const encoded = new TextEncoder().encode(JSON.stringify(document));
  const json = new Uint8Array(Math.ceil(encoded.byteLength / 4) * 4);
  json.set(encoded);
  json.fill(0x20, encoded.byteLength);
  const bin = new Uint8Array(86);
  const view = new DataView(bin.buffer);
  [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
    [10, 0, 0],
    [11, 0, 0],
    [10, 1, 0],
  ].forEach((vertex, index) =>
    vertex.forEach((component, axis) =>
      view.setFloat32(index * 12 + axis * 4 + (index >= 3 ? 8 : 0), component, true),
    ),
  );
  view.setUint16(36, 0, true);
  view.setUint16(38, 1, true);
  view.setUint16(40, 2, true);
  view.setUint16(80, 0, true);
  view.setUint16(82, 1, true);
  view.setUint16(84, 2, true);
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
  const page = new Uint8Array(262144),
    hash = createHash("sha256").update(page).digest(),
    productId = new Uint8Array(32).fill(7);
  const asset = new Uint8Array(128),
    av = new DataView(asset.buffer);
  asset.fill(1, 0, 32);
  for (const [at, value] of [
    [72, 0],
    [76, 1],
    [80, 0],
    [84, 1],
    [88, 0],
    [92, 1],
    [96, 0],
    [100, 1],
    [104, 1],
    [108, 1],
    [112, 1],
    [116, 0],
  ])
    av.setUint32(at, value, true);
  const hierarchy = new Uint8Array(48),
    hv = new DataView(hierarchy.buffer);
  hv.setFloat32(12, 1, true);
  hv.setUint32(44, 1, true);
  const groups = new Uint8Array(16),
    gv = new DataView(groups.buffer);
  gv.setUint32(8, 64, true);
  gv.setUint32(12, 1, true);
  const pages = new Uint8Array(32);
  pages.set(hash.subarray(0, 16));
  new DataView(pages.buffer).setUint32(20, 1, true);
  const formats = new Uint8Array(16),
    fv = new DataView(formats.buffer);
  fv.setUint16(0, 16, true);
  fv.setUint16(2, 3, true);
  fv.setUint8(5, 12);
  fv.setUint8(10, 2);
  for (let channel = 6; channel < 10; channel++) {
    fv.setUint8(channel, 255);
  }
  return {
    page,
    hash,
    productId,
    descriptor: attachTriangleQuerySection({
      schemaVersion: 3,
      productId,
      revision: 0,
      producerKind: "web-runtime",
      producerId: "visible-first-test",
      producerVersion: "1",
      sourceIdentityKind: "session",
      sourceIdentityHash: new Uint8Array(32).fill(3),
      recipeHash: new Uint8Array(32).fill(4),
      runtimeProfile: "eengine-vg-v3-soa4-query3",
      decodedPageBytes: 262144,
      assetRecords: asset,
      rootNodeIds: new Uint32Array([0]),
      hierarchyNodes: hierarchy,
      groupDirectory: groups,
      pageRecords: pages,
      bootstrapPageIds: new Uint32Array([0]),
      vertexFormats: formats,
      activationPageIds: new Uint32Array([0]),
    }),
  };
}

test("Web Cook visible-first selects one prioritized primitive before reading the other", async (t) => {
  const glb = makeTwoPrimitiveGlb(),
    product = productFixture(),
    fetched = [];
  const coordinator = new WebCookCoordinator("visible-first", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 262144,
      maxQueuedEvents: 16,
    },
    source: {
      fetch: async (_url, init) => {
        const match = String(init.headers.Range).match(/bytes=(\d+)-(\d+)/);
        const start = Number(match[1]),
          end = Number(match[2]);
        fetched.push([start, end]);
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
    cooker: {
      async cookProgressive(units, context, onRevision) {
        assert.equal(units.length, 2);
        assert.equal(context.bootstrapUnits.length, 1);
        for (const range of context.bootstrapUnits[0].ranges) await context.readRange(range);
        await onRevision({
          descriptor: encodeGeometryProductDescriptorBinaryV1(product.descriptor),
          productId: product.productId,
          revision: 0,
          pageCount: 1,
          sceneAssetIndices: [1],
          async readPage(pageId) {
            return {
              pageId,
              decodedHash128: product.hash.subarray(0, 16),
              decodedPageHash128: product.hash.subarray(0, 16),
              bytes: product.page.buffer,
            };
          },
          release() {},
        });
      },
    },
  });
  t.after(() => coordinator.dispose());
  await coordinator.open("https://example.test/visible-first.glb");
  const catalogEvent = coordinator.drainEvents().find((event) => event.type === "SceneCatalogReady");
  const secondKey = catalogEvent.catalog.primitives[1].assetKey;
  coordinator.setSourcePriority(secondKey, 100, 1);
  coordinator.grantOutputCredits(1, 262144);
  await coordinator.cookBootstrap();
  assert.equal(coordinator.evidence().bootstrapUnits, 1);
  assert.equal(coordinator.evidence().completedUnits, 1);
  assert.equal(
    coordinator
      .drainEvents()
      .some((event) => event.type === "RevisionOffered" && event.sceneAssetIndices?.[0] === 1),
    true,
  );
  assert.ok(fetched.every(([start]) => start < glb.byteLength));
  coordinator.dispose();
});

test("Web Cook returns at TTFMF while richer refinement continues in the background", async (t) => {
  const glb = makeTwoPrimitiveGlb(),
    product = productFixture();
  let releaseRefinement;
  const refinement = new Promise((resolve) => {
    releaseRefinement = resolve;
  });
  const revision = (number, replaces) => ({
    descriptor: encodeGeometryProductDescriptorBinaryV1({
      ...product.descriptor,
      revision: number,
      ...(replaces === undefined ? {} : { replaces }),
    }),
    productId: product.productId,
    revision: number,
    pageCount: 1,
    async readPage(pageId) {
      return {
        pageId,
        decodedHash128: product.hash.subarray(0, 16),
        decodedPageHash128: product.hash.subarray(0, 16),
        bytes: product.page.buffer,
      };
    },
    release() {},
  });
  const coordinator = new WebCookCoordinator("ttfmf-boundary", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 2 * 262144,
      maxQueuedEvents: 32,
    },
    source: makeRangeFetch(glb),
    bootstrapUnitCount: 1,
    cooker: {
      async cookProgressive(_units, _context, onRevision) {
        await onRevision(revision(0));
        await refinement;
        await onRevision(revision(1, { productId: product.productId, revision: 0 }));
      },
    },
  });
  t.after(() => coordinator.dispose());
  await coordinator.open("https://example.test/ttfmf.glb");
  coordinator.grantOutputCredits(2, 2 * 262144);
  await coordinator.cookBootstrap();
  assert.equal(coordinator.evidence().state, "cooking", "first cut must not masquerade as total completion");
  assert.equal(coordinator.evidence().totalCookMs, undefined);
  assert.equal(typeof coordinator.evidence().firstMeaningfulFrameMs, "number");
  assert.equal(coordinator.drainEvents().filter((event) => event.type === "PageReady").length, 1);
  coordinator.returnOutputCredits(1, 262144);
  releaseRefinement();
  await coordinator.waitForCookCompletion();
  assert.equal(coordinator.evidence().state, "complete");
  assert.equal(typeof coordinator.evidence().totalCookMs, "number");
  coordinator.dispose();
});

test("Web Cook fails when a required later Product leaves catalog coverage incomplete", async (t) => {
  const glb = makeTwoPrimitiveGlb(),
    product = productFixture();
  const coordinator = new WebCookCoordinator("ttfmf-recoverable", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 262144,
      maxQueuedEvents: 16,
    },
    source: makeRangeFetch(glb),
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
              bytes: product.page.buffer,
            };
          },
          release() {},
        });
        throw new Error("richer refinement failed");
      },
    },
  });
  t.after(() => coordinator.dispose());
  await coordinator.open("https://example.test/ttfmf-recoverable.glb");
  coordinator.grantOutputCredits(1, 262144);
  await coordinator.cookBootstrap();
  await assert.rejects(coordinator.waitForCookCompletion(), /richer refinement failed/);
  const evidence = coordinator.evidence();
  assert.equal(evidence.state, "failed");
  assert.equal(evidence.completedUnits, 1);
  assert.deepEqual(evidence.recoverableFailures, []);
  const events = coordinator.drainEvents();
  assert.equal(
    events.some((event) => event.type === "RecoverableFailure"),
    false,
  );
  assert.equal(
    events.some((event) => event.type === "Progress" && event.stage === "cook-complete"),
    false,
  );
  coordinator.dispose();
});

test("Web Cook treats only post-coverage optional refinement failure as recoverable", async (t) => {
  const glb = makeTwoPrimitiveGlb(),
    product = productFixture();
  const secondProductId = new Uint8Array(32).fill(8);
  const coordinator = new WebCookCoordinator("post-coverage-recoverable", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 2 * 262144,
      maxQueuedEvents: 16,
    },
    source: makeRangeFetch(glb),
    bootstrapUnitCount: 1,
    cooker: {
      async cookProgressive(_units, _context, onRevision) {
        await onRevision({
          descriptor: encodeGeometryProductDescriptorBinaryV1(product.descriptor),
          productId: product.productId,
          revision: 0,
          pageCount: 1,
          sceneAssetIndices: [0],
          async readPage(pageId) {
            return {
              pageId,
              decodedHash128: product.hash.subarray(0, 16),
              decodedPageHash128: product.hash.subarray(0, 16),
              bytes: product.page.buffer,
            };
          },
          release() {},
        });
        await onRevision({
          descriptor: encodeGeometryProductDescriptorBinaryV1({
            ...product.descriptor,
            productId: secondProductId,
          }),
          productId: secondProductId,
          revision: 0,
          pageCount: 1,
          sceneAssetIndices: [1],
          async readPage(pageId) {
            return {
              pageId,
              decodedHash128: product.hash.subarray(0, 16),
              decodedPageHash128: product.hash.subarray(0, 16),
              bytes: product.page.buffer,
            };
          },
          release() {},
        });
        throw new Error("optional refinement failed");
      },
    },
  });
  t.after(() => coordinator.dispose());
  await coordinator.open("https://example.test/post-coverage-recoverable.glb");
  coordinator.grantOutputCredits(2, 2 * 262144);
  await coordinator.cookBootstrap();
  for (const event of coordinator.drainEvents()) {
    if (event.type === "PageReady") coordinator.returnOutputCredits(1, 262144);
  }
  await coordinator.waitForCookCompletion();
  const evidence = coordinator.evidence();
  assert.equal(evidence.state, "complete");
  assert.equal(evidence.completedUnits, 2);
  assert.deepEqual(evidence.recoverableFailures, ["optional refinement failed"]);
  coordinator.dispose();
});

test("Web Cook cancellation prevents a late richer revision publication", async (t) => {
  const glb = makeTwoPrimitiveGlb(),
    product = productFixture();
  let releaseRefinement;
  const refinement = new Promise((resolve) => {
    releaseRefinement = resolve;
  });
  const coordinator = new WebCookCoordinator("ttfmf-cancel", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 2 * 262144,
      maxQueuedEvents: 32,
    },
    source: makeRangeFetch(glb),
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
              bytes: product.page.buffer,
            };
          },
          release() {},
        });
        await refinement;
        await onRevision({
          descriptor: encodeGeometryProductDescriptorBinaryV1({
            ...product.descriptor,
            revision: 1,
            replaces: { productId: product.productId, revision: 0 },
          }),
          productId: product.productId,
          revision: 1,
          pageCount: 1,
          async readPage(pageId) {
            return {
              pageId,
              decodedHash128: product.hash.subarray(0, 16),
              decodedPageHash128: product.hash.subarray(0, 16),
              bytes: product.page.buffer,
            };
          },
          release() {},
        });
      },
    },
  });
  t.after(() => coordinator.dispose());
  await coordinator.open("https://example.test/ttfmf-cancel.glb");
  coordinator.grantOutputCredits(1, 262144);
  await coordinator.cookBootstrap();
  coordinator.drainEvents();
  coordinator.cancel();
  releaseRefinement();
  await assert.rejects(coordinator.waitForCookCompletion(), /cancelled/i);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(coordinator.evidence().state, "cancelled");
  assert.equal(
    coordinator.drainEvents().some((event) => event.type === "RevisionOffered"),
    false,
    "late richer revision must not be published after cancellation",
  );
  coordinator.dispose();
});

test("Web Cook disposal keeps the terminal disposed state during a late producer callback", async (t) => {
  const glb = makeTwoPrimitiveGlb(),
    product = productFixture();
  let releaseRefinement;
  const refinement = new Promise((resolve) => {
    releaseRefinement = resolve;
  });
  const coordinator = new WebCookCoordinator("ttfmf-dispose", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 2 * 262144,
      maxQueuedEvents: 32,
    },
    source: makeRangeFetch(glb),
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
              bytes: product.page.buffer,
            };
          },
          release() {},
        });
        await refinement;
        await onRevision({
          descriptor: encodeGeometryProductDescriptorBinaryV1({
            ...product.descriptor,
            revision: 1,
            replaces: { productId: product.productId, revision: 0 },
          }),
          productId: product.productId,
          revision: 1,
          pageCount: 1,
          async readPage(pageId) {
            return {
              pageId,
              decodedHash128: product.hash.subarray(0, 16),
              decodedPageHash128: product.hash.subarray(0, 16),
              bytes: product.page.buffer,
            };
          },
          release() {},
        });
      },
    },
  });
  t.after(() => coordinator.dispose());
  await coordinator.open("https://example.test/ttfmf-dispose.glb");
  coordinator.grantOutputCredits(1, 262144);
  await coordinator.cookBootstrap();
  coordinator.dispose();
  releaseRefinement();
  await assert.rejects(coordinator.waitForCookCompletion(), /disposed/i);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(coordinator.evidence().state, "disposed");
  assert.equal(
    coordinator.drainEvents().length,
    0,
    "dispose clears the event queue and rejects late publication",
  );
});

test("Web Cook progress heartbeat never claims units the producer has not delivered", async (t) => {
  // The refinement is one opaque cooker call, so between the bootstrap revision
  // and the richer revision the coordinator has no new milestone to report. The
  // heartbeat must keep `units` at the last delivered revision instead of
  // jumping to the full catalog size, and must advance only elapsed time.
  const glb = makeTwoPrimitiveGlb(),
    product = productFixture();
  const coordinator = new WebCookCoordinator("progress-heartbeat", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 262144,
      maxQueuedEvents: 64,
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
    cooker: {
      async cookProgressive(units, context, onRevision) {
        // Mirror the real producer: revision 0 is the bootstrap cut, revision 1
        // the richer replacement. The coordinator keys the reported unit count
        // off that number, so both must be distinct.
        const revision = (number, replaces) => ({
          descriptor: encodeGeometryProductDescriptorBinaryV1({
            ...product.descriptor,
            revision: number,
            ...(replaces === undefined ? {} : { replaces }),
          }),
          productId: product.productId,
          revision: number,
          pageCount: 1,
          async readPage(pageId) {
            return {
              pageId,
              decodedHash128: product.hash.subarray(0, 16),
              decodedPageHash128: product.hash.subarray(0, 16),
              bytes: product.page.buffer,
            };
          },
          release() {},
        });
        await onRevision(revision(0));
        for (let tick = 0; tick < 8; tick++) {
          await new Promise((resolve) => setTimeout(resolve, 60));
          // The client collector owns event draining and page-credit returns.
        }
        await onRevision(revision(1, { productId: product.productId, revision: 0 }));
      },
    },
  });
  t.after(() => coordinator.dispose());
  await coordinator.open("https://example.test/progress.glb");
  const events = [];
  coordinator.grantOutputCredits(1, 262144);
  const cooking = coordinator.cookBootstrap();
  // Consume and return page credit the way the real client does, so the second
  // revision is not left waiting for a page lease.
  const reads = [];
  const collector = setInterval(() => {
    const drained = coordinator.drainEvents();
    events.push(...drained);
    for (const event of drained) if (event.type === "PageReady") coordinator.returnOutputCredits(1, 262144);
    for (const event of drained.filter(event => event.type === "RevisionOffered")) {
      const descriptor = decodeGeometryProductDescriptorBinaryV1(event.descriptor);
      const pending = descriptor.activationPageIds.filter(pageId => !drained.some(candidate =>
        candidate.type === "PageReady" && candidate.revision === descriptor.revision && candidate.pageId === pageId));
      if (pending.length) reads.push(coordinator.requestPages(descriptor.productId, descriptor.revision, pending, 0));
    }
  }, 20);
  t.after(() => clearInterval(collector));
  await cooking;
  await coordinator.waitForCookCompletion();
  await Promise.all(reads);
  clearInterval(collector);
  const tail = coordinator.drainEvents();
  events.push(...tail);
  for (const event of tail) if (event.type === "PageReady") coordinator.returnOutputCredits(1, 262144);
  const progress = events.filter((event) => event.type === "Progress");
  assert.ok(progress.length >= 2, `expected heartbeat progress events, saw ${progress.length}`);
  // The first Progress reports the bootstrap revision itself; everything before
  // the completion event is a heartbeat or richer revision emitted while the
  // refinement runs. TTFMF and total cook completion are separate timings.
  assert.equal(progress[0].stage, "bootstrap-cook");
  assert.equal(progress[0].units, 1);
  assert.equal(typeof progress[0].timings.bootstrapCookMs, "number");
  for (const event of progress.slice(1, -1)) {
    assert.equal(event.stage, "refinement");
    if (event.timings.elapsedMs !== undefined) {
      assert.equal(event.units, 1, "heartbeat must not claim uncooked units");
      assert.equal(typeof event.timings.elapsedMs, "number");
    }
  }
  assert.equal(progress.at(-1).units, 2, "the completion progress reports the full cook");
  assert.equal(progress.at(-1).stage, "cook-complete");
  assert.equal(typeof progress.at(-1).timings.totalCookMs, "number");
  assert.equal(typeof coordinator.evidence().firstMeaningfulFrameMs, "number");
  assert.equal(typeof coordinator.evidence().totalCookMs, "number");
  assert.ok(
    coordinator.evidence().firstMeaningfulFrameMs < coordinator.evidence().totalCookMs,
    "TTFMF must precede total cook completion",
  );
  coordinator.dispose();
});

test("Web Cook progress heartbeat gives up instead of failing a saturated queue", async (t) => {
  // Heartbeats run on a timer, outside the cook's error path. A consumer that
  // stops draining must cost progress ticks, not the whole session.
  const glb = makeTwoPrimitiveGlb(),
    product = productFixture();
  let resumeRefinement;
  const refinement = new Promise((resolve) => {
    resumeRefinement = resolve;
  });
  t.after(() => resumeRefinement());
  const coordinator = new WebCookCoordinator("progress-saturated", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 262144,
      maxQueuedEvents: 4,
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
    cooker: {
      async cookProgressive(units, context, onRevision) {
        const revision = (number, replaces) => ({
          descriptor: encodeGeometryProductDescriptorBinaryV1({
            ...product.descriptor,
            revision: number,
            ...(replaces === undefined ? {} : { replaces }),
          }),
          productId: product.productId,
          revision: number,
          pageCount: 1,
          async readPage(pageId) {
            return {
              pageId,
              decodedHash128: product.hash.subarray(0, 16),
              decodedPageHash128: product.hash.subarray(0, 16),
              bytes: product.page.buffer,
            };
          },
          release() {},
        });
        await onRevision(revision(0));
        await refinement;
        await onRevision(revision(1, { productId: product.productId, revision: 0 }));
      },
    },
  });
  t.after(() => coordinator.dispose());
  await coordinator.open("https://example.test/saturated.glb");
  coordinator.grantOutputCredits(1, 262144);
  await coordinator.cookBootstrap();
  for (const event of coordinator.drainEvents()) {
    if (event.type === "PageReady") {
      coordinator.returnOutputCredits(1, 262144);
    }
  }
  // Pause the only consumer while the real 250 ms heartbeat fills four slots.
  // Two further ticks must be dropped without failing the cook/session.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const saturated = coordinator.drainEvents();
  assert.equal(saturated.length, 4, "actual event queue reaches capacity");
  assert.ok(saturated.every((event) => event.type === "Progress"));
  assert.equal(coordinator.evidence().state, "cooking");
  resumeRefinement();
  await new Promise(resolve => setImmediate(resolve));
  await coordinator.requestPages(product.productId, 1, new Uint32Array([0]), 0);
  await coordinator.waitForCookCompletion();
  assert.equal(coordinator.evidence().state, "complete", "a saturated queue must not fail the cook");
  assert.equal(coordinator.evidence().completedUnits, 2);
  coordinator.dispose();
});

/**
 * Builds a GLB with `primitiveCount` independent single-triangle meshes whose
 * POSITION extents are `1, 2, ... primitiveCount`.
 *
 * Spatial coverage is therefore strictly monotonic in catalog index, which lets
 * a test separate coverage ranking from caller priority ranking.
 */
function makePrimitiveGlb(primitiveCount) {
  const STRIDE = 44;
  const bufferViews = [],
    accessors = [],
    meshes = [],
    nodes = [];
  for (let index = 0; index < primitiveCount; index++) {
    bufferViews.push({ buffer: 0, byteOffset: index * STRIDE, byteLength: 36 });
    bufferViews.push({ buffer: 0, byteOffset: index * STRIDE + 36, byteLength: 6 });
    accessors.push({
      bufferView: index * 2,
      componentType: 5126,
      count: 3,
      type: "VEC3",
      min: [0, 0, 0],
      max: [index + 1, 1, 0],
    });
    accessors.push({ bufferView: index * 2 + 1, componentType: 5123, count: 3, type: "SCALAR" });
    meshes.push({ primitives: [{ attributes: { POSITION: index * 2 }, indices: index * 2 + 1 }] });
    nodes.push({ mesh: index });
  }
  const document = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: primitiveCount * STRIDE }],
    bufferViews,
    accessors,
    meshes,
    nodes,
    scenes: [{ nodes: nodes.map((_, index) => index) }],
  };
  const encoded = new TextEncoder().encode(JSON.stringify(document));
  const json = new Uint8Array(Math.ceil(encoded.byteLength / 4) * 4);
  json.set(encoded);
  json.fill(0x20, encoded.byteLength);
  const bin = new Uint8Array(primitiveCount * STRIDE);
  const view = new DataView(bin.buffer);
  for (let index = 0; index < primitiveCount; index++) {
    const base = index * STRIDE,
      size = index + 1;
    const vertices = [
      [0, 0, 0],
      [size, 0, 0],
      [0, 1, 0],
    ];
    for (let vertex = 0; vertex < 3; vertex++) {
      for (let axis = 0; axis < 3; axis++)
        view.setFloat32(base + vertex * 12 + axis * 4, vertices[vertex][axis], true);
    }
    view.setUint16(base + 36, 0, true);
    view.setUint16(base + 38, 1, true);
    view.setUint16(base + 40, 2, true);
  }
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

function makeRangeFetch(glb) {
  return {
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
  };
}

test("Web Cook automatic bootstrap ranks by caller priority before spatial coverage", async (t) => {
  // `bootstrapUnitCount` is deliberately omitted. The automatic selection is the
  // path the examples actually take, and it used to rank purely by spatial
  // coverage, which made the caller's camera-aware priorities no more than a
  // tie-break. Catalog index 0 has the smallest POSITION bounds, so coverage
  // alone can never place it in a 24-unit cut taken from 30 primitives.
  const primitiveCount = 30;
  const glb = makePrimitiveGlb(primitiveCount);
  const run = async (promoteSmallest) => {
    const product = productFixture();
    let cut = undefined;
    const coordinator = new WebCookCoordinator(`priority-ranking-${promoteSmallest}`, 1, {
      budgets: {
        maxConcurrentWorkers: 1,
        maxSourceBytes: glb.byteLength,
        maxWasmBytes: 4096,
        maxOutputBytes: 262144,
        maxQueuedEvents: 64,
      },
      source: makeRangeFetch(glb),
      cooker: {
        async cookProgressive(_units, context, onRevision) {
          cut = [...context.bootstrapAssetIndices];
          await onRevision({
            descriptor: encodeGeometryProductDescriptorBinaryV1(product.descriptor),
            productId: product.productId,
            revision: 0,
            pageCount: 1,
            sceneAssetIndices: [cut[0]],
            async readPage(pageId) {
              return {
                pageId,
                decodedHash128: product.hash.subarray(0, 16),
                decodedPageHash128: product.hash.subarray(0, 16),
                bytes: product.page.buffer,
              };
            },
            release() {},
          });
        },
      },
    });
    t.after(() => coordinator.dispose());
    await coordinator.open("https://example.test/priority-ranking.glb");
    if (promoteSmallest) {
      const catalog = coordinator.drainEvents().find((event) => event.type === "SceneCatalogReady").catalog;
      coordinator.setSourcePriority(catalog.primitives[0].assetKey, 100, 1);
    }
    coordinator.grantOutputCredits(1, 262144);
    await coordinator.cookBootstrap();
    const lateSourcePriorities = coordinator.evidence().lateSourcePriorities;
    coordinator.dispose();
    return { cut, lateSourcePriorities };
  };

  const byCoverage = await run(false);
  const byPriority = await run(true);
  assert.equal(byCoverage.cut.length, 24, "the automatic cut is bounded by the unit limit");
  assert.equal(byCoverage.cut.includes(0), false, "coverage ranking cannot reach the smallest primitive");
  assert.equal(
    byPriority.cut.includes(0),
    true,
    "a caller priority must promote the smallest primitive into the cut",
  );
  assert.equal(byPriority.cut.length, 24, "priority must displace a unit, not extend the cut");
  assert.equal(
    byPriority.cut.includes(6),
    false,
    "the displaced unit is the lowest-priority, lowest-coverage one",
  );
  assert.equal(byPriority.lateSourcePriorities, 0, "a priority sent before cooking is not late");
});

test("Web Cook coordinator counts a priority that arrives after the first cut", async (t) => {
  // A priority that lands once the cut is already chosen cannot change the first
  // frame. It must be counted rather than looking like a successful ranking.
  const glb = makeTwoPrimitiveGlb(),
    product = productFixture();
  let coordinator = undefined;
  coordinator = new WebCookCoordinator("late-priority", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 262144,
      maxQueuedEvents: 16,
    },
    source: makeRangeFetch(glb),
    bootstrapUnitCount: 1,
    cooker: {
      async cookProgressive(_units, context, onRevision) {
        coordinator.setSourcePriority(`${context.bootstrapUnits[0].nodeIndex}`, 50, 0);
        await onRevision({
          descriptor: encodeGeometryProductDescriptorBinaryV1(product.descriptor),
          productId: product.productId,
          revision: 0,
          pageCount: 1,
          sceneAssetIndices: [context.bootstrapAssetIndices[0]],
          async readPage(pageId) {
            return {
              pageId,
              decodedHash128: product.hash.subarray(0, 16),
              decodedPageHash128: product.hash.subarray(0, 16),
              bytes: product.page.buffer,
            };
          },
          release() {},
        });
      },
    },
  });
  t.after(() => coordinator.dispose());
  await coordinator.open("https://example.test/late-priority.glb");
  coordinator.grantOutputCredits(1, 262144);
  await coordinator.cookBootstrap();
  assert.equal(coordinator.evidence().lateSourcePriorities, 1, "a priority after selection must be counted");
  coordinator.dispose();
});
