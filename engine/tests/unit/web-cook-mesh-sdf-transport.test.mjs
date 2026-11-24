// GI P2-2: the mesh SDF travels with its Product: Worker stage -> MeshSdfReady -> provider source
// -> materialized copy in the Model content store, and OEGPACK / Release sources read it in place.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { webCookTransferFixture } from "../helpers/web-cook-transfer-fixture.mjs";

globalThis.GPUBufferUsage ??= Object.freeze({ COPY_DST: 8, STORAGE: 128 });
const abi = await import("../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js");
const { cookWasmGeometryProductRevisionV1 } =
  await import("../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js");
const { WebCookCoordinator } = await import("../../.test-dist/assets/web-cook/WebCookCoordinator.js");
const { WebCookProductProvider } = await import("../../.test-dist/assets/web-cook/WebCookProductProvider.js");
const { WebCookSessionProtocol } =
  await import("../../.test-dist/assets/web-cook/protocol/CookSessionProtocol.js");
const { ReusableGeometryProducts } =
  await import("../../.test-dist/assets/geometry-product/ReusableGeometryProducts.js");
const { MemoryWebGeometryPageSpillStoreV1 } =
  await import("../../.test-dist/assets/geometry-product/WebGeometryPageSpillStoreV1.js");
const { encodeGeometryProductDescriptorBinaryV1 } =
  await import("../../.test-dist/assets/geometry-product/GeometryProductBinaryV1.js");
const sdfSource = await import("../../.test-dist/assets/geometry-product/GeometryMeshSdfSourceV1.js");
const Module = (await import("../../src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.mjs"))
  .default;

async function loadArtifact() {
  const wasm = await readFile(
    new URL("../../src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.wasm", import.meta.url)
  );
  return Module({
    instantiateWasm(info, receive) {
      WebAssembly.instantiate(wasm, info).then((result) => receive(result.instance));
      return {};
    }
  });
}

function cubeDomain(offset = 0) {
  const F = abi.WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
  const positions = [
    [-1, -1, -1],
    [1, -1, -1],
    [1, 1, -1],
    [-1, 1, -1],
    [-1, -1, 1],
    [1, -1, 1],
    [1, 1, 1],
    [-1, 1, 1]
  ];
  const vertices = new Float32Array(positions.length * F);
  positions.forEach((p, i) => {
    vertices.set([p[0] + offset, p[1], p[2]], i * F);
    vertices[i * F + 6] = 1;
    vertices[i * F + 9] = 1;
    vertices.set([1, 1, 1, 1], i * F + 14);
  });
  return {
    materialId: 0,
    meshletFlags: abi.WEB_GEOMETRY_MESHLET_OPAQUE | abi.WEB_GEOMETRY_MESHLET_CASTS_SHADOW,
    attributeMask: abi.WEB_GEOMETRY_ATTRIBUTE_POSITION,
    generateNormals: true,
    vertices,
    indices: new Uint32Array([
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4,
      7
    ])
  };
}

/** A real one-asset section (the transfer fixture Product has one asset). */
async function realSdf(domains = [cubeDomain()]) {
  const module = await loadArtifact();
  const revision = await cookWasmGeometryProductRevisionV1(
    module,
    abi.encodeWebCanonicalGeometryV1(domains),
    abi.encodeWebGeometryCookRecipeV1(),
    {
      producerId: "transport",
      producerVersion: "1",
      revision: 0,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash: new Uint8Array(32),
      maxDecodedProductBytes: 16 * 262144
    }
  );
  try {
    let steps = 0;
    const sdf = await revision.buildMeshSdf(
      { maxInstanceScales: domains.map(() => 1) },
      { assetsPerStep: 1, yieldStep: async () => void steps++ }
    );
    return { sdf, steps };
  } finally {
    revision.release();
  }
}

test("the incremental Web stage yields once per remaining asset and builds the one-shot section", async () => {
  const domains = [cubeDomain(0), cubeDomain(5), cubeDomain(10)];
  const stepped = await realSdf(domains);
  assert.equal(stepped.steps, 2, "three assets, one per step: two yields");
  const module = await loadArtifact();
  const oneShot = await cookWasmGeometryProductRevisionV1(
    module,
    abi.encodeWebCanonicalGeometryV1(domains),
    abi.encodeWebGeometryCookRecipeV1(),
    {
      producerId: "transport",
      producerVersion: "1",
      revision: 0,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash: new Uint8Array(32),
      maxDecodedProductBytes: 16 * 262144
    }
  );
  try {
    const whole = await oneShot.buildMeshSdf({ maxInstanceScales: [1, 1, 1] });
    assert.deepEqual(whole.sectionBytes, stepped.sdf.sectionBytes);
  } finally {
    oneShot.release();
  }
  const aborted = await cookWasmGeometryProductRevisionV1(
    module,
    abi.encodeWebCanonicalGeometryV1(domains),
    abi.encodeWebGeometryCookRecipeV1(),
    {
      producerId: "transport",
      producerVersion: "1",
      revision: 0,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash: new Uint8Array(32),
      maxDecodedProductBytes: 16 * 262144
    }
  );
  const controller = new AbortController();
  await assert.rejects(
    aborted.buildMeshSdf(
      { maxInstanceScales: [1, 1, 1] },
      {
        assetsPerStep: 1,
        yieldStep: async () => controller.abort(new Error("stop")),
        signal: controller.signal
      }
    ),
    /stop/
  );
  aborted.release();
});

test("the session protocol admits one MeshSdfReady per revision with bounded pages", () => {
  const protocol = new WebCookSessionProtocol("sdf", 1);
  protocol.accept({
    protocolVersion: 2,
    sessionId: "sdf",
    sessionGeneration: 1,
    type: "CreateSession",
    runtimeProfile: "portable-single",
    recipe: {},
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: 1,
      maxWasmBytes: 1,
      maxOutputBytes: 1,
      maxQueuedEvents: 8
    }
  });
  const header = { protocolVersion: 2, sessionId: "sdf", sessionGeneration: 1 };
  const productId = new Uint8Array(32).fill(3);
  assert.equal(
    protocol.emit({ ...header, type: "MeshSdfReady", productId, revision: 1, section: null, pages: [] }),
    true
  );
  assert.throws(
    () =>
      protocol.emit({
        ...header,
        type: "MeshSdfReady",
        productId,
        revision: 1,
        section: null,
        pages: [new ArrayBuffer(8)]
      }),
    /invalid/
  );
  assert.throws(
    () =>
      protocol.emit({
        ...header,
        type: "MeshSdfReady",
        productId,
        revision: 1,
        section: new ArrayBuffer(64),
        pages: [new ArrayBuffer(65537)]
      }),
    /invalid/
  );
  assert.throws(
    () =>
      protocol.emit({
        ...header,
        type: "MeshSdfReady",
        productId: new Uint8Array(4),
        revision: 1,
        section: null,
        pages: []
      }),
    /invalid/
  );
});

test("the coordinator runs the stage after the cook settles and settles every offered revision once", async () => {
  const product = webCookTransferFixture();
  const { sdf } = await realSdf();
  const glb = makeGlb();
  const released = [];
  const revision = (ordinal) => ({
    descriptor: encodeGeometryProductDescriptorBinaryV1({ ...product.descriptor, revision: ordinal }),
    productId: product.productId,
    revision: ordinal,
    pageCount: 1,
    sceneAssetIndices: [0],
    async readPage(pageId) {
      return {
        pageId,
        decodedHash128: product.hash.subarray(0, 16),
        decodedPageHash128: product.hash.subarray(0, 16),
        queryBytes: product.descriptor.queryPages[0].slice().buffer,
        bytes: product.page.buffer.slice(0)
      };
    },
    release() {
      released.push(ordinal);
    }
  });
  const built = [];
  const events = [];
  const coordinator = new WebCookCoordinator("mesh-sdf", 1, {
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: glb.byteLength,
      maxWasmBytes: 4096,
      maxOutputBytes: 4 * 786432,
      maxQueuedEvents: 64
    },
    source: rangeFetch(glb),
    onEvent() {
      events.push(...coordinator.drainEvents());
    },
    cooker: {
      async cookBootstrapBatch() {
        return revision(1);
      },
      async buildMeshSdf(value) {
        built.push(value.revision);
        return { sdf: { sectionBytes: sdf.sectionBytes, pages: sdf.pages.map((page) => page.slice(0)) } };
      }
    }
  });
  await coordinator.open("https://example.test/sdf.glb");
  coordinator.grantOutputCredits(4, 4 * 786432);
  await coordinator.cookBootstrap();
  await coordinator.waitForCookCompletion();
  await waitFor(() =>
    events.some((event) => event.type === "Progress" && event.stage === "mesh-sdf-complete")
  );
  const ready = events.filter((event) => event.type === "MeshSdfReady");
  assert.deepEqual(built, [1]);
  assert.equal(ready.length, 1);
  assert.equal(ready[0].revision, 1);
  assert.deepEqual(new Uint8Array(ready[0].section), sdf.sectionBytes);
  const lastPage = events.map((event) => event.type).lastIndexOf("PageReady");
  assert.ok(
    lastPage >= 0 && lastPage < events.indexOf(ready[0]),
    "the stage runs after the activation cut streamed"
  );
  coordinator.dispose();
  assert.equal(
    events.filter((event) => event.type === "MeshSdfReady").length,
    1,
    "no second event at dispose"
  );
});

test("a producer without the stage, or a failing stage, offers null and keeps the session healthy", async () => {
  for (const mode of ["absent", "failing"]) {
    const product = webCookTransferFixture();
    const glb = makeGlb();
    const events = [];
    const cooker = {
      async cookBootstrapBatch() {
        return {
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
              queryBytes: product.descriptor.queryPages[0].slice().buffer,
              bytes: product.page.buffer.slice(0)
            };
          },
          release() {}
        };
      },
      ...(mode === "failing"
        ? {
            async buildMeshSdf() {
              throw new Error("stage failed");
            }
          }
        : {})
    };
    const coordinator = new WebCookCoordinator(`mesh-sdf-${mode}`, 1, {
      budgets: {
        maxConcurrentWorkers: 1,
        maxSourceBytes: glb.byteLength,
        maxWasmBytes: 4096,
        maxOutputBytes: 4 * 786432,
        maxQueuedEvents: 64
      },
      source: rangeFetch(glb),
      onEvent() {
        events.push(...coordinator.drainEvents());
      },
      cooker
    });
    await coordinator.open("https://example.test/sdf.glb");
    coordinator.grantOutputCredits(4, 4 * 786432);
    await coordinator.cookBootstrap();
    await waitFor(() => events.some((event) => event.type === "MeshSdfReady"));
    const ready = events.find((event) => event.type === "MeshSdfReady");
    assert.equal(ready.section, null);
    assert.match(ready.reason, mode === "absent" ? /no mesh SDF stage/ : /stage failed/);
    assert.equal(coordinator.evidence().state, "complete");
    coordinator.dispose();
  }
});

test("the provider source opens the revision's SDF, authenticates pages and settles null at stream end", async () => {
  const product = webCookTransferFixture(1, 2, 9);
  const { sdf } = await realSdf();
  const header = { protocolVersion: 2, sessionId: "p", sessionGeneration: 1 };
  const offered = {
    ...header,
    type: "RevisionOffered",
    descriptor: encodeGeometryProductDescriptorBinaryV1(product.descriptor)
  };
  const ready = (pages) => ({
    ...header,
    type: "MeshSdfReady",
    productId: product.productId,
    revision: 2,
    section: sdf.sectionBytes.slice().buffer,
    pages
  });
  const run = async (stream) => {
    const provider = new WebCookProductProvider(stream(), {
      maxBufferedPages: 1,
      maxBufferedBytes: 262144,
      returnOutputCredits() {},
      requestPage() {}
    });
    const iterator = provider.revisions()[Symbol.asyncIterator]();
    const source = (await iterator.next()).value;
    return { provider, source };
  };
  {
    const { provider, source } = await run(async function* () {
      yield offered;
      yield ready(sdf.pages.map((page) => page.slice(0)));
    });
    const opened = await source.openMeshSdf();
    assert.equal(opened.section.brickCount, sdf.section.brickCount);
    assert.deepEqual(await opened.readPage(0), new Uint8Array(sdf.pages[0]));
    source.release();
    provider.release();
  }
  {
    const corrupt = sdf.pages.map((page) => page.slice(0));
    new Uint8Array(corrupt[0])[3] ^= 1;
    const { provider, source } = await run(async function* () {
      yield offered;
      yield ready(corrupt);
    });
    const opened = await source.openMeshSdf();
    await assert.rejects(opened.readPage(0), /hash/);
    source.release();
    provider.release();
  }
  {
    const { provider, source } = await run(async function* () {
      yield offered;
    });
    assert.equal(await source.openMeshSdf(), null, "a stream that ends without the event offers no SDF");
    provider.release();
  }
});

// ReusableGeometryProducts prepares descriptors in the cooked-asset Dedicated Worker, which Node
// lacks (env:node-worker); the browser oracle gi-sdf-world runs this same check.
test(
  "the Model content store copies a Web SDF before releasing its producer",
  {
    skip: typeof Worker === "undefined" && "needs a Dedicated Worker (covered by the gi-sdf-world GPU oracle)"
  },
  async () => {
    const product = webCookTransferFixture();
    const { sdf } = await realSdf();
    let producerReleased = false;
    let resolveSdf;
    const pendingSdf = new Promise((resolve) => (resolveSdf = resolve));
    const source = {
      descriptor: product.descriptor,
      sceneAssetIndices: [0],
      async readPage(pageId) {
        return {
          productId: product.productId,
          revision: product.descriptor.revision,
          pageId,
          decodedHash128: product.hash.subarray(0, 16),
          decodedPageHash128: product.hash.subarray(0, 16),
          bytes: product.page.slice().buffer,
          queryBytes: product.descriptor.queryPages[0].slice().buffer
        };
      },
      openMeshSdf() {
        return pendingSdf;
      },
      release() {
        producerReleased = true;
      }
    };
    const content = new ReusableGeometryProducts(
      {
        async *revisions() {
          yield source;
        }
      },
      new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 4 * 1024 * 1024 })
    );
    const reader = content.acquire();
    const iterator = reader.revisions()[Symbol.asyncIterator]();
    const lease = (await iterator.next()).value;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(producerReleased, false, "the producer stays alive while its SDF is pending");
    resolveSdf(
      sdfSource.meshSdfSourceFromPagesV1(
        sdf.sectionBytes,
        1,
        sdf.pages.map((page) => page.slice(0))
      )
    );
    await content.settled;
    assert.equal(producerReleased, true);
    const copy = await lease.openMeshSdf();
    assert.equal(copy.section.brickCount, sdf.section.brickCount);
    assert.deepEqual(await copy.readPage(0), new Uint8Array(sdf.pages[0]));
    assert.equal(content.meshSdfBytes, sdf.section.brickCount * 512);
    lease.release();
    reader.release();
    content.release();
  }
);

function makeGlb() {
  const document = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: 42 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 }
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" }
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }]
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

function rangeFetch(glb) {
  return {
    fetch: async (_url, init) => {
      const match = String(init.headers.Range).match(/bytes=(\d+)-(\d+)/);
      const start = Number(match[1]),
        end = Number(match[2]);
      return new Response(glb.slice(start, end + 1), {
        status: 206,
        headers: {
          "Content-Range": `bytes ${start}-${end}/${glb.byteLength}`,
          "Content-Encoding": "identity"
        }
      });
    }
  };
}

async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
