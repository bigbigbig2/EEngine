import { attachTriangleQuerySection } from "../helpers/geometry-query-fixture.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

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
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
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
  const bin = new Uint8Array(42).map((_, index) => index);
  const bytes = new Uint8Array(12 + 8 + json.byteLength + 8 + bin.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, bytes.byteLength, true);
  view.setUint32(12, json.byteLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.set(json, 20);
  const binHeader = 20 + json.byteLength;
  view.setUint32(binHeader, bin.byteLength, true);
  view.setUint32(binHeader + 4, 0x004e4942, true);
  bytes.set(bin, binHeader + 8);
  return bytes;
}

function makeLargePrimitiveGlb(vertexCount = 600) {
  assert.equal(vertexCount % 3, 0);
  const positionBytes = vertexCount * 12,
    indexBytes = vertexCount * 2,
    bufferBytes = positionBytes + indexBytes;
  const document = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: bufferBytes }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positionBytes },
      { buffer: 0, byteOffset: positionBytes, byteLength: indexBytes },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: vertexCount,
        type: "VEC3",
        min: [0, 0, 0],
        max: [1, 1, 1],
      },
      { bufferView: 1, componentType: 5123, count: vertexCount, type: "SCALAR" },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  };
  const encoded = new TextEncoder().encode(JSON.stringify(document));
  const json = new Uint8Array(Math.ceil(encoded.byteLength / 4) * 4);
  json.set(encoded);
  json.fill(0x20, encoded.byteLength);
  const bin = new Uint8Array(bufferBytes),
    view = new DataView(bin.buffer);
  for (let index = 0; index < vertexCount; index++) {
    view.setFloat32(index * 12, index / vertexCount, true);
    view.setFloat32(index * 12 + 4, 0, true);
    view.setFloat32(index * 12 + 8, 0, true);
    view.setUint16(positionBytes + index * 2, index, true);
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

function productFixture() {
  const page = new Uint8Array(262144);
  const hash = createHash("sha256").update(page).digest();
  const productId = new Uint8Array(32).fill(7);
  const asset = new Uint8Array(128);
  const av = new DataView(asset.buffer);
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
  const hierarchy = new Uint8Array(48);
  const hv = new DataView(hierarchy.buffer);
  hv.setFloat32(12, 1, true);
  hv.setUint32(44, 1, true);
  const groups = new Uint8Array(16);
  const gv = new DataView(groups.buffer);
  gv.setUint32(8, 64, true);
  gv.setUint32(12, 1, true);
  const pages = new Uint8Array(32);
  pages.set(hash.subarray(0, 16));
  const pv = new DataView(pages.buffer);
  pv.setUint32(20, 1, true);
  const formats = new Uint8Array(16);
  const fv = new DataView(formats.buffer);
  fv.setUint16(0, 16, true);
  fv.setUint16(2, 3, true);
  fv.setUint8(5, 12);
  fv.setUint8(10, 2);
  for (let channel = 6; channel < 10; channel++) {
    fv.setUint8(channel, 255);
  }
  const descriptor = {
    schemaVersion: 3,
    productId,
    revision: 1,
    producerKind: "web-runtime",
    producerId: "web-test",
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
  };
  attachTriangleQuerySection(descriptor);
  return { descriptor, productId, page, hash };
}

for (const failure of ["activation", "remainder-spill"])
  test(`required shard ${failure} failure cannot settle after primitive coverage`, async () => {
    const glb = makeGlb(),
      product = productFixture();
    const revision = (ordinal) => ({
      descriptor: encodeGeometryProductDescriptorBinaryV1({ ...product.descriptor, revision: ordinal }),
      productId: product.productId,
      revision: ordinal,
      pageCount: 1,
      sceneAssetIndices: [0],
      async readPage(pageId) {
        if (ordinal === 2 && failure === "activation") throw new Error("required activation failed");
        return {
          pageId,
          decodedHash128: product.hash.subarray(0, 16),
          decodedPageHash128: product.hash.subarray(0, 16),
          bytes: product.page.buffer.slice(0),
        };
      },
      release() {},
    });
    const coordinator = new WebCookCoordinator(`required-${failure}`, 1, {
      budgets: {
        maxConcurrentWorkers: 1,
        maxSourceBytes: glb.byteLength,
        maxWasmBytes: 4096,
        maxOutputBytes: 4 * 262144,
        maxQueuedEvents: 32,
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
      cooker: {
        requiredIndependentProducts: true,
        async cookProgressive(_units, _context, publish) {
          await publish(revision(1));
          await publish(revision(2));
          if (failure === "remainder-spill") throw new Error("required remainder spill failed");
        },
      },
    });
    await coordinator.open("https://example.test/required.glb");
    coordinator.grantOutputCredits(4, 4 * 262144);
    await coordinator.cookBootstrap();
    await assert.rejects(coordinator.waitForCookCompletion(), /required/);
    assert.equal(coordinator.evidence().state, "failed");
    assert.equal(
      coordinator.drainEvents().some((event) => event.type === "Progress" && event.stage === "cook-complete"),
      false,
    );
    coordinator.dispose();
  });

test("activation page already delivered can be reread before the cut completion flag", async () => {
  const glb = makeGlb(),
    product = productFixture();
  let requested = false,
    reread;
  const events = [];
  const coordinator = new WebCookCoordinator("activation-reread", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 2 * 262144,
      maxQueuedEvents: 32,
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
    onEvent() {
      const pending = coordinator.drainEvents();
      events.push(...pending);
      if (!requested && pending.some((event) => event.type === "PageReady")) {
        requested = true;
        reread = coordinator.requestPages(product.productId, 1, new Uint32Array([0]), 0);
      }
    },
    cooker: {
      async cookProgressive(_units, _context, publish) {
        await publish({
          descriptor: encodeGeometryProductDescriptorBinaryV1(product.descriptor),
          productId: product.productId,
          revision: 1,
          pageCount: 1,
          sceneAssetIndices: [0],
          async readPage(pageId) {
            return {
              pageId,
              decodedHash128: product.hash.subarray(0, 16),
              decodedPageHash128: product.hash.subarray(0, 16),
              bytes: product.page.buffer.slice(0),
            };
          },
          release() {},
        });
      },
    },
  });
  await coordinator.open("https://example.test/reread.glb");
  coordinator.grantOutputCredits(2, 2 * 262144);
  await coordinator.cookBootstrap();
  await coordinator.waitForCookCompletion();
  await reread;
  assert.equal(events.filter((event) => event.type === "PageReady").length, 2);
  coordinator.dispose();
});

test("a current Product reread bypasses blocked future activation within two credits", async () => {
  const glb = makeGlb();
  const products = Array.from({ length: 3 }, (_, index) => {
    const product = productFixture();
    product.productId.fill(index + 11);
    return product;
  });
  const events = [];
  let secondBuffered = false;
  const coordinator = new WebCookCoordinator("bounded-reread-progress", 1, {
    budgets: { maxConcurrentWorkers: 1, maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096, maxOutputBytes: 2 * 262144, maxQueuedEvents: 32 },
    source: {
      fetch: async (_url, init) => {
        const range = String(init.headers.Range).match(/bytes=(\d+)-(\d+)/);
        const start = Number(range[1]), end = Number(range[2]);
        return new Response(glb.slice(start, end + 1), { status: 206, headers: {
          "Content-Range": `bytes ${start}-${end}/${glb.byteLength}`, "Content-Encoding": "identity" } });
      }
    },
    onEvent() {
      const pending = coordinator.drainEvents();
      events.push(...pending);
      for (const event of pending.filter(event => event.type === "PageReady")) {
        if (event.productId[0] === products[0].productId[0]) {
          // The current reader consumes both its first transfer and reread.
          coordinator.returnOutputCredits(1, 262144);
        } else if (event.productId[0] === products[1].productId[0]) {
          secondBuffered = true;
        }
      }
    },
    cooker: {
      async cookProgressive(_units, _context, publish) {
        for (const product of products) await publish({
          descriptor: encodeGeometryProductDescriptorBinaryV1(product.descriptor),
          productId: product.productId, revision: 1, pageCount: 1, sceneAssetIndices: [0],
          async readPage(pageId) { return { pageId, decodedHash128: product.hash.subarray(0, 16),
            decodedPageHash128: product.hash.subarray(0, 16), bytes: product.page.buffer.slice(0) }; },
          release() {}
        });
      }
    }
  });
  let timeout;
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error("current reread deadlocked behind future activation")), 1500);
  });
  try {
    await coordinator.open("https://example.test/bounded.glb");
    coordinator.grantOutputCredits(2, 2 * 262144);
    await coordinator.cookBootstrap();
    while (events.filter(event => event.type === "RevisionOffered").length !== 3) {
      await Promise.race([new Promise(resolve => setImmediate(resolve)), deadline]);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(secondBuffered, true);
    const reread = coordinator.requestPages(products[0].productId, 1, new Uint32Array([0]), 0);
    await Promise.race([reread, deadline]);
    assert.equal(events.filter(event => event.type === "PageReady" &&
      event.productId[0] === products[0].productId[0]).length, 2, "current page really retransferred");
    // Only now advance the buffered second Product; the third cut may prefetch.
    coordinator.returnOutputCredits(1, 262144);
    await Promise.race([coordinator.waitForCookCompletion(), deadline]);
    assert.equal(events.filter(event => event.type === "PageReady").length, 4);
    assert.equal(coordinator.evidence().state, "complete");
  } finally {
    clearTimeout(timeout);
    coordinator.dispose();
  }
});

test("Web Cook coordinator bounds source work and emits credited Product events", async () => {
  const glb = makeGlb(),
    product = productFixture(),
    fetched = [];
  const coordinator = new WebCookCoordinator("session-a", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 1024,
      maxOutputBytes: 262144,
      maxQueuedEvents: 8,
    },
    source: {
      fetch: async (_url, init) => {
        const range = String(init.headers.Range).match(/bytes=(\d+)-(\d+)/);
        const start = Number(range[1]),
          end = Number(range[2]);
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
    cooker: {
      async cookBootstrap(unit, context) {
        for (const range of unit.ranges) await context.readRange(range);
        return {
          descriptor: encodeGeometryProductDescriptorBinaryV1(product.descriptor),
          productId: product.productId,
          revision: 1,
          pageCount: 1,
          async readPage(pageId) {
            assert.equal(pageId, 0);
            return {
              pageId,
              decodedHash128: product.hash.subarray(0, 16),
              decodedPageHash128: product.hash.subarray(0, 16),
              bytes: product.page.buffer,
            };
          },
          release() {},
        };
      },
    },
  });
  await coordinator.open("https://example.test/scene.glb");
  coordinator.grantOutputCredits(1, 262144);
  await coordinator.cookBootstrap();
  assert.equal(coordinator.evidence().state, "complete");
  assert.equal(coordinator.evidence().completedUnits, 1);
  assert.ok(fetched.length >= 5);
  assert.deepEqual(
    coordinator.drainEvents().map((event) => event.type),
    ["SceneCatalogReady", "RevisionOffered", "PageReady", "Progress"],
  );
  coordinator.dispose();
});

test("Web Cook coordinator admits a giant range only with a bounded live-source capability", async () => {
  const glb = makeLargePrimitiveGlb(),
    product = productFixture();
  let ordinaryCalls = 0;
  const observed = [];
  const ordinary = new WebCookCoordinator("giant-ordinary", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 1024,
      maxOutputBytes: 262144,
      maxQueuedEvents: 8,
    },
    source: {
      fetch: async (_url, init) => {
        const range = String(init.headers.Range).match(/bytes=(\d+)-(\d+)/);
        const start = Number(range[1]),
          end = Number(range[2]);
        return new Response(glb.slice(start, end + 1), {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end}/${glb.byteLength}`,
            "Content-Encoding": "identity",
          },
        });
      },
    },
    onEvent: () => observed.push(...ordinary.drainEvents()),
    cooker: {
      evidence() {
        return { spatialExternalScratchReleases: 1 };
      },
      async cookBootstrap() {
        ordinaryCalls++;
        throw new Error("ordinary cooker should not run");
      },
    },
  });
  await ordinary.open("https://example.test/giant-ordinary.glb");
  await assert.rejects(ordinary.cookBootstrap(), /maxWasmBytes=1024/);
  assert.equal(ordinaryCalls, 0, "an unbounded producer must fail closed before cooking");
  assert.equal(
    observed.find((event) => event.type === "Progress" && event.stage === "failed")?.timings
      .spatialExternalScratchReleases,
    1,
  );
  ordinary.dispose();

  let boundedCalls = 0;
  const bounded = new WebCookCoordinator("giant-bounded", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 1024,
      maxOutputBytes: 262144,
      maxQueuedEvents: 8,
    },
    source: {
      fetch: async (_url, init) => {
        const range = String(init.headers.Range).match(/bytes=(\d+)-(\d+)/);
        const start = Number(range[1]),
          end = Number(range[2]);
        return new Response(glb.slice(start, end + 1), {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end}/${glb.byteLength}`,
            "Content-Encoding": "identity",
          },
        });
      },
    },
    cooker: {
      estimateLiveSourceBytes(units) {
        assert.equal(units.length, 1);
        return 64;
      },
      async cookBootstrap() {
        boundedCalls++;
        return {
          descriptor: encodeGeometryProductDescriptorBinaryV1(product.descriptor),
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
        };
      },
    },
  });
  await bounded.open("https://example.test/giant-bounded.glb");
  bounded.grantOutputCredits(1, 262144);
  await bounded.cookBootstrap();
  assert.equal(boundedCalls, 1, "a bounded producer must receive the giant unit");
  assert.equal(bounded.evidence().bootstrapSourceBytes, 64);
  assert.equal(bounded.evidence().refinementSourceBytes, 64);
  bounded.dispose();
});

test("Web Cook coordinator waits for a whole page lease before copying output", async () => {
  const glb = makeGlb(),
    product = productFixture();
  let reads = 0,
    released = 0;
  const coordinator = new WebCookCoordinator("session-credit", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 1024,
      maxOutputBytes: 262144,
      maxQueuedEvents: 8,
    },
    source: {
      fetch: async (_url, init) => {
        const range = String(init.headers.Range).match(/bytes=(\d+)-(\d+)/);
        const start = Number(range[1]),
          end = Number(range[2]);
        return new Response(glb.slice(start, end + 1), {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end}/${glb.byteLength}`,
            "Content-Encoding": "identity",
          },
        });
      },
    },
    cooker: {
      async cookBootstrap() {
        return {
          descriptor: encodeGeometryProductDescriptorBinaryV1(product.descriptor),
          productId: product.productId,
          revision: 1,
          pageCount: 1,
          async readPage(pageId) {
            reads++;
            return {
              pageId,
              decodedHash128: product.hash.subarray(0, 16),
              decodedPageHash128: product.hash.subarray(0, 16),
              bytes: product.page.buffer,
            };
          },
          release() {
            released++;
          },
        };
      },
    },
  });
  await coordinator.open("https://example.test/credit.glb");
  let settled = false;
  const cooking = coordinator.cookBootstrap().finally(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(reads, 0);
  assert.equal(settled, false);
  coordinator.grantOutputCredits(1, 262144);
  await cooking;
  assert.equal(reads, 1);
  coordinator.returnOutputCredits(1, 262144);
  coordinator.dispose();
  assert.equal(released, 1);
});

test("Web Cook coordinator prefers the whole-source immutable batch entry", async () => {
  const glb = makeGlb(),
    product = productFixture();
  let batchCalls = 0,
    unitCalls = 0;
  const coordinator = new WebCookCoordinator("session-batch", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 1024,
      maxOutputBytes: 262144,
      maxQueuedEvents: 8,
    },
    source: {
      fetch: async (_url, init) => {
        const range = String(init.headers.Range).match(/bytes=(\d+)-(\d+)/);
        const start = Number(range[1]),
          end = Number(range[2]);
        return new Response(glb.slice(start, end + 1), {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end}/${glb.byteLength}`,
            "Content-Encoding": "identity",
          },
        });
      },
    },
    cooker: {
      async cookBootstrap() {
        unitCalls++;
        throw new Error("unit cooker should not be selected");
      },
      async cookBootstrapBatch(units) {
        batchCalls++;
        assert.equal(units.length, 1);
        return {
          descriptor: encodeGeometryProductDescriptorBinaryV1(product.descriptor),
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
        };
      },
    },
  });
  await coordinator.open("https://example.test/batch.glb");
  coordinator.grantOutputCredits(1, 262144);
  await coordinator.cookBootstrap();
  assert.equal(batchCalls, 1);
  assert.equal(unitCalls, 0);
  assert.equal(coordinator.evidence().completedUnits, 1);
  coordinator.dispose();
});

test("Web Cook coordinator streams a plan-backed revision without materialising it up front", async () => {
  // ADR-0017 third slice. The richer revision is offered with its descriptor
  // frozen and its payloads still PENDING; the coordinator must publish the ID
  // graph, stream only the activation cut, and leave every other page unproduced
  // until GPU demand asks for it.
  const glb = makeGlb(),
    product = productFixture();
  const produced = [];
  const richer = (revision, replaces) => ({
    descriptor: encodeGeometryProductDescriptorBinaryV1({
      ...product.descriptor,
      revision,
      ...(replaces === undefined ? {} : { replaces }),
    }),
    productId: product.productId,
    revision,
    pageCount: 1,
    hasPendingPages: revision === 1,
    async readPage(pageId) {
      produced.push({ revision, pageId });
      return {
        pageId,
        decodedHash128: product.hash.subarray(0, 16),
        decodedPageHash128: product.hash.subarray(0, 16),
        bytes: product.page.buffer,
      };
    },
    release() {},
  });
  const coordinator = new WebCookCoordinator("session-plan", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 4 * 262144,
      maxQueuedEvents: 32,
    },
    source: {
      fetch: async (_url, init) => {
        const range = String(init.headers.Range).match(/bytes=(\d+)-(\d+)/);
        const start = Number(range[1]),
          end = Number(range[2]);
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
      async cookProgressive(_units, _context, onRevision) {
        await onRevision(richer(0));
        await onRevision(richer(1, { productId: product.productId, revision: 0 }));
      },
    },
  });
  await coordinator.open("https://example.test/plan.glb");
  // Drain the first cut as a real provider does. Later prefetch leaves one
  // transfer credit available to explicit readers, not another allocation.
  coordinator.grantOutputCredits(2, 2 * 262144);
  await coordinator.cookBootstrap();
  const firstEvents = coordinator.drainEvents();
  const consumed = firstEvents.filter(event => event.type === "PageReady").length;
  assert.equal(consumed, 1);
  coordinator.returnOutputCredits(consumed, consumed * 262144);
  await coordinator.waitForCookCompletion();
  const events = [...firstEvents, ...coordinator.drainEvents()];
  const offered = events.filter((event) => event.type === "RevisionOffered");
  // Both descriptors are published, richer included, even though its payloads
  // were never produced during the cook.
  assert.equal(offered.length, 2);
  assert.equal(offered[1].descriptor.byteLength > 0, true);
  const pageReady = events.filter((event) => event.type === "PageReady");
  assert.deepEqual(
    pageReady.map((event) => event.revision),
    [0, 1],
    "each revision streams exactly its activation cut",
  );
  assert.deepEqual(produced, [
    { revision: 0, pageId: 0 },
    { revision: 1, pageId: 0 },
  ]);
  coordinator.dispose();
});

test("Web Cook coordinator produces a pending page when GPU demand asks for it", async () => {
  const glb = makeGlb(),
    product = productFixture();
  const produced = [];
  const richer = (revision, replaces) => ({
    descriptor: encodeGeometryProductDescriptorBinaryV1({
      ...product.descriptor,
      revision,
      ...(replaces === undefined ? {} : { replaces }),
    }),
    productId: product.productId,
    revision,
    pageCount: 1,
    hasPendingPages: revision === 1,
    async readPage(pageId) {
      produced.push({ revision, pageId });
      return {
        pageId,
        decodedHash128: product.hash.subarray(0, 16),
        decodedPageHash128: product.hash.subarray(0, 16),
        bytes: product.page.buffer,
      };
    },
    release() {},
  });
  const coordinator = new WebCookCoordinator("session-demand", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 4 * 262144,
      maxQueuedEvents: 32,
    },
    source: {
      fetch: async (_url, init) => {
        const range = String(init.headers.Range).match(/bytes=(\d+)-(\d+)/);
        const start = Number(range[1]),
          end = Number(range[2]);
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
      // Only the bootstrap cut is offered; page 0 stays PENDING in the richer
      // revision so the demand path is what has to produce it.
      async cookProgressive(_units, _context, onRevision) {
        await onRevision(richer(0));
      },
    },
  });
  await coordinator.open("https://example.test/demand.glb");
  coordinator.grantOutputCredits(2, 2 * 262144);
  await coordinator.cookBootstrap();
  coordinator.drainEvents();
  produced.length = 0;
  // A demand for a page the activation cut already streamed is re-served; a
  // demand for a still-pending page advances its payload stage.
  await coordinator.requestPages(product.productId, 0, new Uint32Array([0]), 1);
  assert.deepEqual(produced, [{ revision: 0, pageId: 0 }]);
  const ready = coordinator.drainEvents().filter((event) => event.type === "PageReady");
  assert.equal(ready.length, 1);
  assert.equal(ready[0].revision, 0);
  coordinator.dispose();
});

test("Web Cook coordinator re-serves a streamed activation page and survives a cancel race", async () => {
  // ADR-0017 third slice, third exit condition. A revision publishes its
  // descriptor before its payloads are all produced, so the coordinator has to
  // keep that already-published revision usable:
  //
  //  * a demand for an activation page whose cut has streamed is a re-read (the
  //    consumer lost its copy) and must be re-served, and
  //  * a cancel that loses the race to a completed cook must not tear down the
  //    revision it already handed to the consumer.
  const glb = makeGlb(),
    product = productFixture();
  const produced = [];
  const makeRevision = (revision, replaces) => ({
    descriptor: encodeGeometryProductDescriptorBinaryV1({
      ...product.descriptor,
      revision,
      ...(replaces === undefined ? {} : { replaces }),
    }),
    productId: product.productId,
    revision,
    pageCount: 1,
    // The activation cut is streamed, but the descriptor may still declare
    // payloads that no demand has reached yet.
    hasPendingPages: true,
    async readPage(pageId) {
      produced.push({ revision, pageId });
      return {
        pageId,
        decodedHash128: product.hash.subarray(0, 16),
        decodedPageHash128: product.hash.subarray(0, 16),
        bytes: product.page.buffer,
      };
    },
    release() {
      produced.push({ released: revision });
    },
  });
  const coordinator = new WebCookCoordinator("session-cache", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 8 * 262144,
      maxQueuedEvents: 32,
    },
    source: {
      fetch: async (_url, init) => {
        const range = String(init.headers.Range).match(/bytes=(\d+)-(\d+)/);
        const start = Number(range[1]),
          end = Number(range[2]);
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
      async cookProgressive(_units, _context, onRevision) {
        await onRevision(makeRevision(0));
        await onRevision(makeRevision(1, { productId: product.productId, revision: 0 }));
      },
    },
  });
  const ready = () =>
    coordinator
      .drainEvents()
      .filter((event) => event.type === "PageReady")
      .map((event) => ({ revision: event.revision, pageId: event.pageId }));
  await coordinator.open("https://example.test/cache.glb");
  coordinator.grantOutputCredits(4, 4 * 262144);
  await coordinator.cookBootstrap();
  await coordinator.waitForCookCompletion();
  assert.deepEqual(
    ready(),
    [
      { revision: 0, pageId: 0 },
      { revision: 1, pageId: 0 },
    ],
    "each revision streams exactly its activation cut",
  );
  // A demand for the replacing revision's activation page now that its cut has
  // streamed is re-served: the page was published once, and the consumer asking
  // again means it no longer holds it.
  await coordinator.requestPages(product.productId, 1, new Uint32Array([0]), 1);
  assert.deepEqual(
    ready(),
    [{ revision: 1, pageId: 0 }],
    "the demand re-serves the already streamed activation page",
  );
  // The cook already completed, so a later cancel is a no-op: it must not
  // release a revision the consumer is still rendering from, and it must not
  // turn a request that was legal a moment ago into a failure.
  coordinator.cancel();
  assert.equal(coordinator.evidence().state, "complete", "cancel cannot unwind a completed cook");
  assert.deepEqual(
    produced,
    [
      { revision: 0, pageId: 0 },
      { revision: 1, pageId: 0 },
      { revision: 1, pageId: 0 },
    ],
    "cancel re-cooks nothing and releases nothing",
  );
  await coordinator.requestPages(product.productId, 1, new Uint32Array([0]), 1);
  assert.deepEqual(ready(), [{ revision: 1, pageId: 0 }], "a completed revision keeps answering demand");
  coordinator.dispose();
  assert.deepEqual(
    produced.filter((entry) => "released" in entry),
    [{ released: 0 }, { released: 1 }],
    "dispose releases every live revision",
  );
});
