import { geometryVertexFormat } from "../../.test-dist/assets/GeometryAbiV4.js";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "node:http";
import { Worker } from "node:worker_threads";
import { streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";
import {
  CookedAssetPreparation,
  cookedAssetPreparation,
} from "../../.test-dist/assets/codec/CookedAssetPreparation.js";
import { cookedGeometrySpans } from "../../.test-dist/assets/codec/CookedAssetProtocol.js";
import {
  releasePreparedPage,
  preparedResidentPage,
} from "../../.test-dist/assets/geometry-product/GeometryProductResidentAttributes.js";
import { isPageIntegrityPreverifiedV1 } from "../../.test-dist/assets/geometry-product/GeometryProductV1.js";
import { VirtualGeometryResidency } from "../../.test-dist/gpu/VirtualGeometryResidency.js";
import { CookedAssetCredit } from "../../.test-dist/assets/codec/CookedAssetCredit.js";
import { ReusableGeometryProducts } from "../../.test-dist/assets/geometry-product/ReusableGeometryProducts.js";
import { MemoryWebGeometryPageSpillStoreV1 } from "../../.test-dist/assets/geometry-product/WebGeometryPageSpillStoreV1.js";
import { geometryAnalysisResidentBytes } from "../../.test-dist/assets/geometry-product/GeometryProductAnalysis.js";
import { cloneGeometryProductDescriptorV1 } from "../../.test-dist/assets/geometry-product/GeometryProductV1.js";
import { ModelAsset } from "../../.test-dist/assets/ModelAsset.js";
import { ModelDefinition } from "../../.test-dist/assets/ModelDefinition.js";
import { RangeStageStore } from "../../.test-dist/assets/RangeIoStaging.js";

globalThis.GPUBufferUsage ??= { STORAGE: 128, COPY_DST: 8 };

function device() {
  return {
    features: new Set(),
    limits: {
      maxBufferSize: 256 * 1024 * 1024,
      maxStorageBufferBindingSize: 256 * 1024 * 1024,
      maxStorageBuffersPerShaderStage: 16,
    },
    createBuffer(descriptor) {
      return { ...descriptor, destroy() {} };
    },
    queue: { writeBuffer() {}, async onSubmittedWorkDone() {} },
  };
}

// Real isolated JS realm and actual transferable ownership. Only browser event
// names are adapted; the production Worker entry and kernels are unchanged.
class DedicatedWorker {
  onmessage = null;
  onerror = null;
  onmessageerror = null;
  detached = [];
  registrations = [];
  constructor() {
    this.inner = new Worker(new URL("../helpers/cooked-worker-host.mjs", import.meta.url));
    this.inner.on("message", (data) => {
      if (data.transferProof) this.detached.push(data.detached);
      else this.onmessage?.({ data });
    });
    this.inner.on("error", (error) => this.onerror?.({ message: error.message, preventDefault() {} }));
    this.inner.on("messageerror", () => this.onmessageerror?.());
  }
  postMessage(message, transfer) {
    for (const entry of message.registrations ?? []) this.registrations.push(entry.key);
    this.inner.postMessage(message, transfer);
  }
  terminate() {
    void this.inner.terminate();
  }
  crash() {
    this.inner.postMessage({ crash: true });
  }
}

globalThis.Worker = DedicatedWorker;
after(() => cookedAssetPreparation().dispose());

test("model content forwards explicit CPU metadata admission, rejects exhaustion and retires failed sources", async () => {
  const fixture = await streamingProductFixture(1);
  const descriptor = cloneGeometryProductDescriptorV1(fixture.source.descriptor);
  await cookedAssetPreparation().prepareGeometryDescriptor(descriptor);
  const bytes = geometryAnalysisResidentBytes(descriptor);
  const material = {
    materialIndex: 0,
    alphaMode: "OPAQUE",
    doubleSided: false,
    baseColorFactor: [1, 1, 1, 1],
    metallicFactor: 1,
    roughnessFactor: 1,
    emissiveFactor: [0, 0, 0],
    alphaCutoff: 0.5,
    unlit: false,
  };
  const definition = new ModelDefinition({
    nodes: [
      {
        id: 0,
        parentId: null,
        name: "root",
        localMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      },
    ],
    primitives: [{ nodeId: 0, geometryIndex: 0, materialSlot: 0 }],
    materials: [material],
    animations: [],
  });
  for (const capacity of [bytes - 1, bytes]) {
    let releases = 0;
    const asset = ModelAsset.from(definition, {
      geometryMetadataBytes: capacity,
      store: new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 1024 }),
      task: {
        provider: {
          async *revisions() {
            yield {
              ...fixture.source,
              descriptor,
              replayable: true,
              release() {
                releases++;
              },
            };
          },
        },
        finish: async () => {},
        release() {},
      },
      release() {},
    });
    const lease = asset.acquireGeometry();
    if (capacity < bytes) {
      await assert.rejects(lease.settled, /metadata capacity exceeded/);
      await assert.rejects(lease.revisions().next(), /metadata capacity exceeded/);
    } else {
      await lease.settled;
      assert.equal((await lease.revisions().next()).value.descriptor, descriptor);
    }
    lease.release();
    asset.release();
    await asset.released;
    assert.equal(
      releases,
      1,
      "the final consumer releases successful and failed metadata sources exactly once",
    );
  }
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function fixture() {
  const f = await streamingProductFixture(2);
  const pages = await Promise.all([0, 1].map((id) => f.source.readPage(id)));
  const payload = new Uint8Array(520);
  const directories = pages.map((page, id) => {
    const geometry = new Uint8Array(page.bytes),
      query = new Uint8Array(page.queryBytes);
    payload.set(geometry, id * 260);
    payload.set(query, id * 260 + 176);
    const block = (bytes, kind, offset) => ({
      blobId: createHash("sha256").update(bytes).digest("hex"),
      offset: BigInt(offset),
      encodedBytes: bytes.length,
      decodedBytes: bytes.length,
      codec: 0,
      checksum: crc32(bytes),
      kind,
      logicalId: id,
    });
    return {
      compressedFileOffset: BigInt(id * 260),
      compressedBytes: 176,
      decodedBytes: 176,
      codec: 0,
      firstGroup: id,
      groupCount: 1,
      compressedChecksum: crc32(geometry),
      decodedContentHash128: "00".repeat(16),
      geometry: block(geometry, 0, id * 260),
      query: block(query, 1, id * 260 + 176),
    };
  });
  const registration = {
    descriptor: f.descriptor,
    pages: directories,
    groups: [0, 1].map((pageId) => ({ pageId, offsetInDecodedPage: 0, payloadBytes: 176, meshletCount: 1 })),
    formats: [geometryVertexFormat(3, 0)],
    init: {},
    verifyPageSha256: true,
  };
  return { payload, registration };
}

const waitUntil = async (predicate) => {
  const until = performance.now() + 5000;
  while (!predicate()) {
    if (performance.now() > until) throw Error("Worker observation timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test("Cooked Worker batch validates, transfers, cancels, re-registers and releases bounded results", async () => {
  const f = await fixture();
  let bytes = f.payload,
    delayed = false,
    requests = [];
  const server = createServer(async (request, response) => {
    const data = bytes;
    if (request.method === "HEAD") {
      response.writeHead(200, { "content-length": data.length });
      response.end();
      return;
    }
    requests.push(request.headers.range ?? "texture");
    if (delayed) await new Promise((resolve) => setTimeout(resolve, 200));
    if (request.headers.range) {
      const match = /bytes=(\d+)-(\d+)/u.exec(request.headers.range);
      const start = Number(match[1]),
        end = Number(match[2]);
      response.writeHead(206, {
        "content-range": "bytes " + start + "-" + end + "/" + data.length,
        "content-length": end - start + 1,
      });
      response.end(data.subarray(start, end + 1));
    } else {
      response.writeHead(200, { "content-length": data.length });
      response.end(data);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const workers = [];
  let crashNext = false;
  const preparation = new CookedAssetPreparation({
    maxWorkers: 1,
    createWorker: () => {
      const worker = new DedicatedWorker();
      workers.push(worker);
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (message, transfer) => {
        if (crashNext && message.kind === "geometry-batch") {
          crashNext = false;
          worker.crash();
        }
        post(message, transfer);
      };
      return worker;
    },
  });
  const session = preparation.openSession();
  const registration = { ...f.registration, url: url + "/geometry" };
  try {
    const pages = await preparation.readGeometry(session, registration, [1, 0]);
    assert.deepEqual(
      pages.map((page) => page.pageId),
      [1, 0],
    );
    assert.equal(requests.length, 1, "adjacent pages share one HTTP range");
    assert.ok(pages.every(isPageIntegrityPreverifiedV1));
    assert.equal(preparedResidentPage(pages[0]).triangleCount, 1);
    // Two pages, each with two ready copies. Include the 80B 3-stream resident row,
    // 192B repacked AoS payload bound, 12B group lookup/offsets, and refine pair
    // (provoking topology retired in Wave 4).
    const onePage = 176 + 84 + 80 + 12 + 192 + 40 + 24 + 8;
    assert.equal(preparation.evidence().credit.used.ready, 4 * onePage);
    pages.forEach(releasePreparedPage);
    assert.equal(preparation.evidence().credit.used.total, preparation.evidence().registeredBytes);

    await waitUntil(() => workers[0].detached.length >= 1);
    assert.ok(
      workers[0].detached.flat().every((length) => length === 0),
      "sender buffers really detach",
    );
    assert.equal(workers[0].registrations.length, 1);

    requests = [];
    const renderPages = await preparation.readGeometry(
      session,
      registration,
      [0, 1],
      undefined,
      0,
      undefined,
      "render",
    );
    // Render reads skip query payloads. The 84-byte hole between the two render
    // spans is 24% of their useful bytes, above the 12.5% overfetch bound, so
    // they stay two requests instead of one coalesced range.
    assert.deepEqual(requests.sort(), ["bytes=0-175", "bytes=260-435"]);
    for (const page of renderPages) {
      assert.equal(page.queryBytes, undefined);
      assert.equal(preparedResidentPage(page).queryGeometry, undefined);
      assert.equal(preparedResidentPage(page).triangleCount, 1);
      releasePreparedPage(page);
    }
    assert.equal(
      workers[0].registrations.length,
      1,
      "render and Query batches share one authenticated directory in the actual Worker",
    );
    assert.ok(preparation.evidence().registeredBytes > 0);
    assert.equal(preparation.evidence().credit.used.total, preparation.evidence().registeredBytes);

    // Deterministic transport, layout and numeric metadata failures each keep
    // their original validation owner, including with decoded SHA disabled.
    // Vertex values are verified by the cook (ValidateOegPackV4File) and bound
    // to these bytes by the block SHA-256; the runtime no longer rescans them.
    for (const [offset, value, pattern, updateCrc] of [
      [12, 1, /identity mismatch/, false],
      [48, 0, /offset|section|header/, true],
      [16, 0x7f800000, /non-finite metadata/, true],
    ]) {
      bytes = f.payload.slice();
      new DataView(bytes.buffer).setUint32(offset, value, true);
      const corrupt = structuredClone(registration);
      if (updateCrc) {
        corrupt.pages[0].compressedChecksum = crc32(bytes.subarray(0, 176));
        corrupt.pages[0].geometry.checksum = corrupt.pages[0].compressedChecksum;
        corrupt.pages[0].geometry.blobId = createHash("sha256").update(bytes.subarray(0, 176)).digest("hex");
      }
      corrupt.verifyPageSha256 = false;
      const badSession = preparation.openSession();
      await assert.rejects(preparation.readGeometry(badSession, corrupt, [0]), pattern);
      preparation.closeSession(badSession);
      assert.equal(preparation.evidence().credit.used.total, preparation.evidence().registeredBytes);
    }
    bytes = f.payload;

    delayed = true;
    const controller = new AbortController();
    const count = requests.length;
    const cancelled = preparation.readGeometry(session, registration, [0], controller.signal);
    await waitUntil(() => requests.length > count);
    controller.abort();
    await assert.rejects(cancelled, { name: "AbortError" });
    assert.equal(preparation.evidence().credit.used.total, preparation.evidence().registeredBytes);
    delayed = false;
    const afterCancel = await preparation.readGeometry(session, registration, [0]);
    afterCancel.forEach(releasePreparedPage);
    assert.equal(workers.length, 1, "HTTP cancellation must not kill a reusable decoder Worker");
    assert.equal(workers[0].registrations.filter((key) => key === session).length, 1);

    crashNext = true;
    const crashed = preparation.readGeometry(session, registration, [1]);
    await assert.rejects(crashed, /deliberate Worker crash/);
    delayed = false;
    const recovered = await preparation.readGeometry(session, registration, [1]);
    recovered.forEach(releasePreparedPage);
    assert.equal(workers[1].registrations.length, 1, "a crashed decoder reauthenticates its registration");
    assert.equal(preparation.evidence().credit.used.total, preparation.evidence().registeredBytes);
    assert.equal(preparation.evidence().activeWorkers, 0);
    const source = {
      descriptor: registration.descriptor,
      readPages: (ids) => preparation.readGeometry(session, registration, ids),
      readPage: async (id) => (await preparation.readGeometry(session, registration, [id]))[0],
      release: () => preparation.closeSession(session),
    };
    const owner = await VirtualGeometryResidency.create(device(), source, 9, 0, undefined, {
      configuredCapacityBytes: 2 * 1024 * 1024,
    });
    assert.equal(
      preparation.evidence().credit.used.total,
      preparation.evidence().registeredBytes,
      "bootstrap consumes the ready lease",
    );
    const checkpoint = owner.checkpointForDeviceLoss();
    const replay = await VirtualGeometryResidency.create(device(), checkpoint, 10, 0, undefined, {
      configuredCapacityBytes: 2 * 1024 * 1024,
    });
    assert.ok(replay.pageLocation(0), "device-independent Worker source replays into the replacement device");
    replay.destroy();
    assert.equal(preparation.evidence().sessions, 0);
    const releasedSession = preparation.openSession();
    const discarded = await preparation.readGeometry(releasedSession, registration, [1]);
    assert.ok(preparation.evidence().credit.used.ready > 0);
    preparation.closeSession(releasedSession);
    assert.equal(
      preparation.evidence().credit.used.total,
      0,
      "source release revokes outstanding ready credit",
    );
    discarded.forEach(releasePreparedPage);
    preparation.closeSession(session);
    await assert.rejects(preparation.readGeometry(session, registration, [0]), /closed/);
  } finally {
    preparation.dispose();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** The production stage store on this thread standing in for one range IO
 * Worker; the decode Worker realm claims over real transferred MessagePorts. */
function stagingTransport() {
  const store = new RangeStageStore();
  const live = new Set();
  let nextId = 1,
    nextClient = 1;
  return {
    store,
    live,
    stage(url, init, start, bytes, signal, error) {
      const id = nextId++;
      store.open(id);
      live.add(id);
      const controller = new AbortController();
      const onAbort = () => controller.abort(signal.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      const done = (async () => {
        try {
          const end = start + BigInt(bytes) - 1n;
          const response = await fetch(url, { signal: controller.signal, headers: { Range: `bytes=${start}-${end}` } });
          if (response.status !== 206) throw error(`server did not honor byte range (${response.status})`);
          const buffer = await response.arrayBuffer();
          if (!store.fulfil(id, buffer)) throw new DOMException("Staged range released", "AbortError");
          return buffer.byteLength;
        } catch (cause) {
          store.fail(id, String(cause?.message ?? cause), controller.signal.aborted);
          throw cause;
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
      })();
      return {
        io: 0,
        id,
        done,
        release() {
          controller.abort(new DOMException("Staged range released", "AbortError"));
          store.release(id);
          live.delete(id);
        },
      };
    },
    connect() {
      const client = nextClient++;
      const channel = new MessageChannel();
      store.connect(client, channel.port1);
      return { ports: [channel.port2], close: () => store.disconnect(client) };
    },
  };
}

test("staged geometry ranges reach the decode Worker off this thread, equal the inline path and are all released", async () => {
  const { registration, payload } = await fixture();
  const server = await payloadServer(payload);
  const transport = stagingTransport();
  const inline = new CookedAssetPreparation({ maxWorkers: 1, rangeIo: null });
  const staged = new CookedAssetPreparation({ maxWorkers: 1, rangeIo: transport });
  const source = { ...registration, url: server.url };
  const inlineSession = inline.openSession(),
    stagedSession = staged.openSession();
  try {
    const expected = await inline.readGeometry(inlineSession, source, [1, 0]);
    const actual = await staged.readGeometry(stagedSession, source, [1, 0]);
    for (let index = 0; index < expected.length; index++) {
      assert.equal(actual[index].pageId, expected[index].pageId);
      assert.deepEqual([...new Uint8Array(actual[index].bytes)], [...new Uint8Array(expected[index].bytes)]);
      assert.deepEqual([...new Uint8Array(actual[index].queryBytes)], [...new Uint8Array(expected[index].queryBytes)]);
    }
    [...expected, ...actual].forEach(releasePreparedPage);
    assert.ok(staged.evidence().geometryStagedRanges > 0, "every envelope must be staged");
    assert.equal(inline.evidence().geometryStagedRanges, 0);
    await waitUntil(() => transport.live.size === 0);

    const cancelled = new AbortController();
    cancelled.abort(new Error("cancel staged"));
    await assert.rejects(staged.readGeometry(stagedSession, source, [0], cancelled.signal), /cancel staged/);
    const racing = new AbortController();
    const raced = staged.readGeometry(stagedSession, source, [0, 1], racing.signal);
    setTimeout(() => racing.abort(new Error("cancel racing")), 0);
    await raced.then(
      (pages) => pages.forEach(releasePreparedPage),
      (error) => assert.match(String(error?.message ?? error), /cancel racing|abort/i),
    );
    const retry = await staged.readGeometry(stagedSession, source, [0]);
    retry.forEach(releasePreparedPage);
    await waitUntil(() => transport.live.size === 0);
    assert.equal(transport.store.stagedBytes, 0);
    assert.equal(transport.store.openEntries, 0);
  } finally {
    inline.closeSession(inlineSession);
    staged.closeSession(stagedSession);
    inline.dispose();
    staged.dispose();
    await server.close();
  }
});

test("Worker creation failure is explicit and releases Cooked task credit", async () => {
  const { registration, payload } = await fixture();
  const server = await payloadServer(payload);
  const preparation = new CookedAssetPreparation({
    createWorker() {
      throw new Error("Dedicated Worker unavailable");
    },
  });
  try {
    const session = preparation.openSession();
    await assert.rejects(
      preparation.readGeometry(session, { ...registration, url: server.url }, [0]),
      /Dedicated Worker unavailable/,
    );
    assert.equal(preparation.evidence().credit.used.total, preparation.evidence().registeredBytes);
    assert.equal(preparation.evidence().inFlightEstimatedBytes, 0);
  } finally {
    preparation.dispose();
    await server.close();
  }
});

test("a delivered result with the wrong session epoch cannot gain a prepared-page brand", async () => {
  const { registration, payload } = await fixture();
  const server = await payloadServer(payload);
  const preparation = new CookedAssetPreparation({
    createWorker: () => ({
      onmessage: null,
      postMessage(task) {
        if (task.forget) {
          return;
        }
        const child = task.tasks[0];
        queueMicrotask(() =>
          this.onmessage?.({
            data: {
              kind: "geometry-batch",
              decoderMemoryBytes: 0,
              results: [
                {
                  version: child.version,
                  session: child.session,
                  epoch: child.epoch + 1,
                  task: child.task,
                  ok: true,
                  decoderMemoryBytes: 0,
                  kind: "geometry",
                  pages: [],
                  encodedBytes: 0,
                  ioMs: 0,
                  busyMs: 0,
                },
              ],
            },
          }),
        );
      },
      terminate() {},
    }),
  });
  try {
    const session = preparation.openSession();
    await assert.rejects(
      preparation.readGeometry(session, { ...registration, url: server.url }, [0]),
      /protocol\/session\/task epoch mismatch/,
    );
    assert.equal(preparation.evidence().credit.used.total, preparation.evidence().registeredBytes);
  } finally {
    preparation.dispose();
    await server.close();
  }
});

test("cross-Product envelope retains cancelled input credit until its sibling drains", async () => {
  const f = await fixture();
  let entered, unblock;
  const waiting = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    unblock = resolve;
  });
  const server = createServer(async (request, response) => {
    entered();
    await gate;
    const [, begin, end] = /bytes=(\d+)-(\d+)/.exec(request.headers.range).map(Number);
    response.writeHead(206, {
      "Content-Range": `bytes ${begin}-${end}/${f.payload.length}`,
      "Content-Length": end - begin + 1,
    });
    response.end(f.payload.subarray(begin, end + 1));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/geometry`;
  const envelopes = [];
  const preparation = new CookedAssetPreparation({
    maxWorkers: 1,
    createWorker: () => {
      const worker = new DedicatedWorker();
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (message, transfer) => {
        if (message.kind === "geometry-batch") envelopes.push(message);
        post(message, transfer);
      };
      return worker;
    },
  });
  const a = preparation.openSession(),
    b = preparation.openSession();
  const registration = { ...f.registration, url };
  try {
    const first = preparation.readGeometry(a, { ...registration, init: {} }, [0]);
    const rejected = assert.rejects(first, /closed|abort/i);
    const second = preparation.readGeometry(b, { ...registration, init: {} }, [0]);
    await waiting;
    assert.equal(envelopes.length, 0, "HTTP waits must not occupy a Worker");
    const held = preparation.evidence().credit.used.total;
    preparation.closeSession(a);
    assert.equal(preparation.evidence().credit.used.total, held, "cancel cannot release live compound input");
    unblock();
    await rejected;
    const pages = await second;
    assert.equal(envelopes.length, 1);
    assert.equal(envelopes[0].tasks.length, 2);
    assert.equal(
      preparation.evidence().geometryHttpRanges,
      1,
      "equal request options coalesce across Products",
    );
    assert.equal(preparedResidentPage(pages[0]).triangleCount, 1);
    pages.forEach(releasePreparedPage);
    preparation.closeSession(b);
    assert.equal(preparation.evidence().credit.used.total, preparation.evidence().registeredBytes);
    assert.equal(preparation.evidence().io.used.total, 0);
  } finally {
    unblock();
    preparation.dispose();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("range coalescing preserves its caller-selected domain and encoded bound", async () => {
  const { registration } = await fixture();
  assert.equal(cookedGeometrySpans(registration.pages, [0, 1]).length, 1);
  assert.deepEqual(cookedGeometrySpans(registration.pages, [1])[0].pageIds, [1]);
  assert.equal(cookedGeometrySpans(registration.pages, [0, 1], 260).length, 2);
  assert.throws(() => cookedGeometrySpans(registration.pages, [3]), /directory/);
});

test("decoder heaps are reserved before task admission, not hidden in per-task credit", () => {
  const MiB = 1024 * 1024;
  assert.throws(
    () => new CookedAssetPreparation({ maxWorkers: 4, maxTemporaryBytes: 19 * MiB }),
    /decoder reservations/,
  );
  const preparation = new CookedAssetPreparation({ maxWorkers: 4 });
  try {
    assert.equal(preparation.evidence().decoderReservedBytes, 16 * MiB);
    assert.equal(preparation.evidence().taskCapacityBytes, 384 * MiB);
  } finally {
    preparation.dispose();
  }
});

test("returned ready storage blocks new admission until consumption or cancellation", async () => {
  const credit = new CookedAssetCredit({ total: 256, encoded: 32, ready: 64 });
  const signal = new AbortController().signal;
  const first = await credit.acquire({ total: 100, encoded: 16, ready: 64 }, 0, signal);
  first({ total: 64, encoded: 0, ready: 64 });
  let admitted = false;
  const second = credit.acquire({ total: 80, encoded: 16, ready: 16 }, 1, signal).then((release) => {
    admitted = true;
    return release;
  });
  await Promise.resolve();
  assert.equal(admitted, false, "Worker completion alone does not free ready storage");
  first();
  const releaseSecond = await second;
  const controller = new AbortController();
  const cancelled = credit.acquire({ total: 256, encoded: 0, ready: 0 }, 2, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  releaseSecond();
  const large = await credit.acquire({ total: 256, encoded: 0, ready: 0 }, 2, signal);
  assert.equal(credit.evidence().used.total, 256, "one full-size texture eventually gets its entire credit");
  large();
  assert.deepEqual(credit.evidence().used, { total: 0, encoded: 0, ready: 0 });
});

test("reusable content releases real Worker ready pages after durable put, failure and cancellation", async () => {
  const f = await fixture();
  const server = createServer((request, response) => {
    const match = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.range ?? "");
    if (!match) return response.writeHead(400).end();
    const start = Number(match[1]),
      end = Number(match[2]);
    response.writeHead(206, {
      "content-length": end - start + 1,
      "content-range": `bytes ${start}-${end}/${f.payload.length}`,
    });
    response.end(f.payload.subarray(start, end + 1));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const preparation = new CookedAssetPreparation({
    maxWorkers: 1,
    createWorker: () => new DedicatedWorker(),
  });
  const session = preparation.openSession();
  const registration = { ...f.registration, url: `http://127.0.0.1:${server.address().port}/geometry` };
  try {
    for (const mode of ["success", "storage-failure", "identity-failure", "cancel"]) {
      const store = new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 4 * 1024 * 1024 });
      let released = 0;
      let products;
      const put = store.put.bind(store);
      store.put = async (page) => {
        assert(
          preparation.evidence().credit.used.ready > 0,
          "ready credit remains held throughout storage IO",
        );
        if (mode === "storage-failure") throw new Error("deliberate storage failure");
        if (mode === "cancel") products.release();
        return put(page);
      };
      products = new ReusableGeometryProducts(
        {
          async *revisions() {
            yield {
              descriptor: f.registration.descriptor,
              async readPage(id, signal) {
                const page = (await preparation.readGeometry(session, registration, [id], signal))[0];
                if (mode === "identity-failure") page.productId[0] ^= 1;
                return page;
              },
              release() {
                released++;
              },
            };
          },
        },
        store,
      );
      if (mode === "success") await products.settled;
      else
        await assert.rejects(
          products.settled,
          mode === "storage-failure"
            ? /storage failure/
            : mode === "identity-failure"
              ? /identity/
              : /lease released/,
        );
      assert.equal(released, 1);
      assert.equal(
        preparation.evidence().credit.used.ready,
        0,
        `${mode} must retire the producer page lease`,
      );
      assert.equal(preparation.evidence().credit.used.total, preparation.evidence().registeredBytes);
      products.release();
      await products.waitForRelease();
      assert.equal(store.evidence().currentBytes, 0);
    }
  } finally {
    preparation.dispose();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

async function payloadServer(payload) {
  const server = createServer((request, response) => {
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(request.headers.range).map(Number);
    response.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${payload.length}`,
      "Content-Length": end - start + 1,
    });
    response.end(payload.subarray(start, end + 1));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/geometry`,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("admitted HTTP input overlaps an occupied decoder without holding IO credit through decode", async () => {
  const f = await fixture(),
    server = await payloadServer(f.payload);
  let started, unblock;
  const entered = new Promise((resolve) => (started = resolve));
  const gate = new Promise((resolve) => (unblock = resolve));
  let held = false;
  const preparation = new CookedAssetPreparation({
    maxWorkers: 1,
    createWorker: () => {
      const worker = new DedicatedWorker(),
        post = worker.postMessage.bind(worker);
      worker.postMessage = (message, transfer) => {
        if (!held && message.kind === "geometry-batch") {
          held = true;
          started();
          void gate.then(() => post(message, transfer));
        } else post(message, transfer);
      };
      return worker;
    },
  });
  const a = preparation.openSession(),
    b = preparation.openSession();
  const registration = { ...f.registration, url: server.url };
  try {
    const first = preparation.readGeometry(a, registration, [0]);
    await entered;
    const second = preparation.readGeometry(b, registration, [1]);
    await waitUntil(() => preparation.evidence().geometryHttpRanges === 2);
    assert.equal(preparation.evidence().activeWorkers, 1);
    assert.equal(preparation.evidence().io.used.total, 0);
    assert.ok(preparation.evidence().credit.used.encoded > 0);
    unblock();
    for (const pages of await Promise.all([first, second])) {
      assert.equal(preparedResidentPage(pages[0]).triangleCount, 1);
      pages.forEach(releasePreparedPage);
    }
    preparation.closeSession(a);
    preparation.closeSession(b);
    assert.equal(preparation.evidence().credit.used.total, 0);
    assert.equal(preparation.evidence().workersCreated, 1);
  } finally {
    unblock();
    preparation.dispose();
    await server.close();
  }
});
