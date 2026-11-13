import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { zstdCompressSync, constants } from "node:zlib";
import { Worker } from "node:worker_threads";
import { CookedAssetPreparation } from "../../.test-dist/assets/codec/CookedAssetPreparation.js";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import { imageTextureHash, writeImageTextureDirectory } from "../../.test-dist/assets/ImageTextureProduct.js";
import { ImageTextureSource } from "../../.test-dist/assets/ImageTextureSource.js";

class DedicatedWorker {
  constructor() {
    this.inner = new Worker(new URL("../helpers/cooked-worker-host.mjs", import.meta.url));
    this.inner.on("message", (data) => {
      if (!data.transferProof) this.onmessage?.({ data });
    });
    this.inner.on("error", (error) => this.onerror?.({ message: error.message, preventDefault() {} }));
  }
  postMessage(value, transfer) {
    this.inner.postMessage(value, transfer);
  }
  terminate() {
    void this.inner.terminate();
  }
}

async function fixture() {
  const payloads = new Map();
  const decodedPayloads = new Map();
  const inputs = [];
  for (let size = 385; ; size = Math.max(1, Math.floor(size / 2))) {
    const rgba = new Uint8Array(size * size * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = (i >> 2) % 251;
      rgba[i + 3] = (i * 31) & 255;
    }
    inputs.push({ width: size, height: size, rgba });
    if (size === 1) break;
  }
  const { directory } = await cookImageTexture(
    {
      semantic: "data-rgb",
      quality: "high",
      mode: "virtual",
      mips: "provided",
      inputs,
      exactCoverage: inputs,
      exactMode: "virtual",
      cellSize: 128,
      addressU: "repeat",
      addressV: "repeat",
      toolHash: "a".repeat(64)
    },
    {
      encodeBcPage: async (input, target) => {
        const raw = input.rgba.slice(0, target === "bc4-r" ? 10368 : 20736);
        if ((raw[0] & 1) === 0) {
          const compressed = new Uint8Array(
            zstdCompressSync(raw, { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
          );
          if (compressed.byteLength < raw.byteLength) {
            return { codec: "zstd", bytes: compressed };
          }
        }
        return { codec: "raw", bytes: raw };
      },
      put: async (hash, bytes, kind) => {
        const uri = hash + ".blob";
        payloads.set("/" + uri, bytes);
        decodedPayloads.set("/" + uri, kind);
        return uri;
      }
    }
  );
  return {
    directory: {
      ...directory,
      planes: directory.planes.map((plane) => ({ ...plane, addressU: "repeat", addressV: "repeat" }))
    },
    payloads,
    decodedPayloads
  };
}

test("source open, bc-page zstd/raw transfer, aggregate admission, failure/cancel/retry and source retirement", async () => {
  const { directory, payloads } = await fixture();
  const bytes = writeImageTextureDirectory(directory);
  const identity = await imageTextureHash(bytes);
  payloads.set("/directory.oeim", bytes);
  let corrupt = false;
  let delay = false;
  let requests = 0;
  const server = createServer(async (request, response) => {
    const original = payloads.get(request.url);
    if (!original) {
      response.writeHead(404).end();
      return;
    }
    requests++;
    if (request.headers.range) {
      const [, begin, end] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range);
      const data = original.slice(Number(begin), Number(end) + 1);
      response.writeHead(206, {
        "content-length": data.length,
        "content-range": `bytes ${begin}-${end}/${original.length}`
      });
      response.end(data);
      return;
    }
    if (delay) await new Promise((resolve) => setTimeout(resolve, 100));
    const data = original.slice();
    if (corrupt && request.url.endsWith(".blob")) data[0] ^= 255;
    response.writeHead(200, { "content-length": data.byteLength });
    response.end(data);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/directory.oeim`;
  const preparation = new CookedAssetPreparation({
    maxWorkers: 2,
    createWorker: () => new DedicatedWorker()
  });
  let source;
  try {
    await assert.rejects(
      ImageTextureSource.open(url, "f".repeat(64), bytes.length, undefined, preparation),
      /SHA256/
    );
    assert.equal(preparation.evidence().sessions, 0);
    assert.equal(preparation.evidence().credit.used.total, 0);
    source = await ImageTextureSource.open(url, identity, bytes.length, undefined, preparation);
    const metadataBytes = preparation.evidence().imageDirectoryBytes;
    assert.ok(metadataBytes > source.pages.indexBytes);
    const page = source.pages.page(1, 0, 0, 0);
    assert.equal(page.owners.length, 1);
    let created = 0;
    const constrained = new CookedAssetPreparation({
      maxWorkers: 1,
      maxEncodedBytes: 100,
      createWorker: () => {
        created++;
        return new DedicatedWorker();
      }
    });
    const constrainedSession = constrained.openSession();
    try {
      const before = requests;
      await assert.rejects(
        constrained.readImageItems(constrainedSession, source.directory, page.owners, url),
        /credit capacity/
      );
      assert.equal(created, 0, "impossible aggregate rejected before creating a Worker");
      assert.equal(requests, before, "impossible aggregate starts no partial IO");
      assert.equal(constrained.evidence().credit.used.total, 0);
    } finally {
      constrained.dispose();
    }
    const events = [];
    source.observeAccess((event) => events.push(event));
    const beforeRead = requests;
    const lease = await source.readPage(page);
    assert.equal(events.length, 1, "trace preserves the logical page batch");
    assert.equal(events[0].ranges, requests - beforeRead, "trace counts actual completed HTTP requests");
    assert.equal(events[0].ids.length, page.owners.length);
    assert.equal(events[0].mip, page.mip);
    assert.equal(events[0].plane, page.plane);
    assert.equal(events[0].pageX, page.x);
    assert.equal(events[0].pageY, page.y);
    assert.equal(events[0].bytes, page.encodedBytes);
    assert.equal(events[0].usefulBytes, page.encodedBytes);
    assert.equal(lease.length, 1);
    for (const item of lease) {
      assert.equal(item.result.representation, "exact-bytes");
      assert.equal(item.result.bytes.byteLength, item.item.decodedBytes);
    }
    const held = preparation.evidence().credit.used.ready;
    assert.equal(held, page.decodedBytes * 2);
    const shared = lease[0].retain();
    lease[0].close();
    lease[0].close();
    assert.equal(
      preparation.evidence().credit.used.ready,
      held,
      "retained backing keeps its original ready charge"
    );
    assert.equal(shared.live, true);
    shared.close();
    assert.equal(preparation.evidence().credit.used.ready, held - lease[0].item.decodedBytes * 2);
    for (const item of lease) item.close();
    assert.equal(preparation.evidence().credit.used.total, 0);

    corrupt = true;
    await assert.rejects(source.readPage(page));
    assert.equal(events.length, 1, "failed neighborhoods are not successful access trace batches");
    assert.equal(preparation.evidence().credit.used.total, 0);
    corrupt = false;
    delay = true;
    const cancel = new AbortController();
    const pending = source.readPage(page, cancel.signal);
    setTimeout(() => cancel.abort(new Error("deliberate batch cancellation")), 20);
    await assert.rejects(pending);
    assert.equal(preparation.evidence().credit.used.total, 0);
    delay = false;
    const retry = await source.readPage(page);
    assert.equal(retry.length, 1);
    const stale = retry[0].retain();
    source.close();
    assert.equal(stale.live, false, "source retirement invalidates every retained handle");
    assert.throws(() => stale.retain(), /released/);
    stale.close();
    assert.equal(preparation.evidence().credit.used.total, 0);
    assert.equal(preparation.evidence().imageDirectoryBytes, 0);
    for (const item of retry)
      assert.equal(item.result.bytes.byteLength, 0, "source close detaches ready buffers");
    await assert.rejects(source.readPage(page), /closed/);

    source = await ImageTextureSource.open(url, identity, bytes.length, undefined, preparation);
    assert.throws(() => source.readPage(page), /another immutable source/);
    const fresh = source.pages.page(1, 0, 0, 0);
    const deduplicated = await source.read([fresh.owners[0], fresh.owners[0]]);
    assert.equal(deduplicated.length, 1);
    deduplicated[0].close();
    source.close();
    assert.equal(preparation.evidence().sessions, 0);
    assert.equal(preparation.evidence().credit.used.total, 0);
    const packed = structuredClone(directory);
    const parts = [],
      locations = new Map();
    let offset = 0;
    for (const item of packed.items) {
      if (item.plane !== 1) continue;
      if (locations.has(item.sha256)) continue;
      const bytes = payloads.get("/" + item.sha256 + ".blob");
      parts.push(bytes);
      locations.set(item.sha256, { uri: "pack.bin", offset: String(offset), objectBytes: "0" });
      offset += bytes.length;
    }
    for (const location of locations.values()) location.objectBytes = String(offset);
    for (const item of packed.items)
      if (item.plane !== 1)
        locations.set(item.sha256, {
          uri: item.sha256 + ".blob",
          offset: null,
          objectBytes: String(item.bytes)
        });
    payloads.set("/pack.bin", Buffer.concat(parts));
    source = ImageTextureSource.fromDirectory(
      await imageTextureHash(writeImageTextureDirectory(packed)),
      url,
      packed,
      locations,
      preparation
    );
    const before = requests;
    const packedEvents = [];
    source.observeAccess((event) => packedEvents.push(event));
    const mip0Ids = packed.items.filter((item) => item.plane === 1 && item.mip === 0).slice(0, 4).map((item) => item.id);
    const batch = await source.read(mip0Ids);
    assert.equal(
      requests - before,
      1,
      "one bounded range supplies the requested packed bc-page batch"
    );
    assert.equal(batch.length, mip0Ids.length);
    for (const lease of batch) lease.close();
    source.close();
    assert.equal(preparation.evidence().credit.used.total, 0);
    assert.ok(requests >= 2);
  } finally {
    source?.close();
    preparation.dispose();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("bc-page preparation shares retained leases without retaining CPU cache and retires source generations", async () => {
  const { directory, payloads } = await fixture();
  const server = createServer((request, response) => {
    const bytes = payloads.get(request.url);
    if (!bytes) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-length": bytes.length }); response.end(bytes);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  let tasks = 0,
    closed = 0;
  class PageWorker {
    postMessage(task) {
      tasks++;
      queueMicrotask(() => {
        const bytes = new ArrayBuffer(task.item.decodedBytes);
        this.onmessage?.({
          data: {
            version: 7,
            session: task.session,
            epoch: task.epoch,
            task: task.task,
            sourceRevision: task.sourceRevision,
            recipe: task.recipe,
            itemId: task.item.id,
            decoderMemoryBytes: 0,
            ok: true,
            representation: "exact-bytes",
            bytes,
            encodedBytes: task.item.bytes,
            ioMs: 0,
            busyMs: 0
          }
        });
      });
    }
    terminate() {}
  }
  const preparation = new CookedAssetPreparation({ maxWorkers: 1, createWorker: () => new PageWorker() });
  const session = preparation.openSession();
  const events = [];
  preparation.observeSession(session, (event) => events.push(event));
  const id = directory.items.find((item) => item.kind === "bc-page").id;
  try {
    const first = await preparation.readImageItem(session, directory, id, url);
    const held = preparation.evidence().credit.used.ready;
    const sibling = first.retain();
    first.close();
    assert.equal(sibling.live, true);
    assert.equal(preparation.evidence().credit.used.ready, held);
    assert.equal(tasks, 1);
    assert.equal(preparation.evidence().decodedImageCacheBytes, 0);
    preparation.releaseImageDirectory(session, directory);
    assert.equal(sibling.live, false);
    sibling.close();
    assert.equal(preparation.evidence().credit.used.total, 0);
    const fresh = await preparation.readImageItem(session, directory, id, url);
    assert.equal(tasks, 2, "retired generation cannot reuse a prior cached receipt");
    fresh.close();
    preparation.closeSession(session);
    assert.equal(preparation.evidence().decodedImageCacheBytes, 0);
    assert.equal(preparation.evidence().credit.used.total, 0);
  } finally {
    preparation.dispose();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("independent BC receipts publish before a slow sibling and survive another page's integrity failure", async () => {
  const { directory, payloads } = await fixture();
  const unique = [...new Map(directory.items.filter((item) => item.kind === "bc-page")
    .map((item) => [item.sha256, item])).values()];
  assert.ok(unique.length >= 3);
  const [fast, slow, bad] = unique;
  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  const server = createServer(async (request, response) => {
    const original = payloads.get(request.url);
    if (!original) { response.writeHead(404); response.end(); return; }
    if (request.url === `/${slow.sha256}.blob`) await slowGate;
    const bytes = original.slice();
    if (request.url === `/${bad.sha256}.blob`) bytes[0] ^= 1;
    response.writeHead(200, { "content-length": bytes.length }); response.end(bytes);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const preparation = new CookedAssetPreparation({ maxWorkers: 1, createWorker: () => new DedicatedWorker() });
  const source = ImageTextureSource.fromDirectory("f".repeat(64),
    `http://127.0.0.1:${server.address().port}/`, directory, undefined, preparation);
  const leases = new Map(), failures = new Map();
  let resolveFast;
  const fastReady = new Promise((resolve) => { resolveFast = resolve; });
  let settled = false;
  const pending = source.readPages([slow.id, fast.id, bad.id], {
    ready(id, lease) { leases.set(id, lease); if (id === fast.id) resolveFast(); },
    failed(id, error) { failures.set(id, error); }
  }).finally(() => { settled = true; });
  try {
    await Promise.race([fastReady, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("fast page blocked behind slow IO")), 5000);
      timer.unref();
    })]);
    assert.equal(settled, false);
    assert.equal(leases.get(fast.id).live, true);
    releaseSlow();
    await pending;
    assert.deepEqual([...failures.keys()], [bad.id]);
    assert.match(String(failures.get(bad.id)), /SHA256/);
    assert.equal(leases.size, 2);
    assert.ok([...leases.values()].every((lease) => lease.live));
    for (const lease of leases.values()) lease.close();
    assert.equal(preparation.evidence().credit.used.total, 0);
    assert.equal(preparation.evidence().io.used.total, 0);
  } finally {
    releaseSlow();
    source.close();
    await pending;
    preparation.dispose();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
