import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import { planReleaseStartup } from "../../.test-dist/assets/ReleaseStartup.js";
import { AssetRangeScheduler } from "../../.test-dist/assets/AssetRangeScheduler.js";
import { AssetRelease } from "../../.test-dist/assets/AssetRelease.js";
import { productBytes } from "../../.test-dist/assets/MaterialProduct.js";

test("startup selects intersecting complete blocks and their deduplicated geometry/texture inputs", () => {
  const id = "a".repeat(64),
    image = "b".repeat(64);
  const index = {
    schema: "eengine-release-startup-v1",
    scene: "c".repeat(64),
    locations: [id, image].map((id) => ({
      id,
      uri: "shards/test.bin",
      offset: "0",
      bytes: 1,
      objectBytes: "1"
    })),
    modelPayloads: [[image]],
    cells: [
      {
        key: "cell",
        blob: id,
        count: 2,
        bounds: [-3, -1, -1, 3, 1, 1],
        blocks: [
          { index: 0, model: 0, bounds: [1, -1, -1, 3, 1, 1], dependencies: [id] },
          { index: 1, model: 0, bounds: [-3, -1, -1, -1, 1, 1], dependencies: [id] }
        ]
      }
    ]
  };
  const frustum = new Array(24).fill(0);
  frustum[0] = 1;
  const plan = planReleaseStartup(index, frustum, 0);
  assert.deepEqual(plan.selected, [{ cell: 0, blocks: [0] }]);
  assert.deepEqual(plan.dependencies, [id]);
  assert.deepEqual(plan.payloadDependencies, [image]);
  assert.equal(plan.totalBlocks, 2);
  assert.equal(plan.selectedBlocks, 1);
  assert.equal(planReleaseStartup(index, frustum, 2).selectedBlocks, 2);
  assert.throws(() => planReleaseStartup({ ...index, locations: [] }, frustum, 0), /missing|cell domain/);
  assert.throws(
    () => planReleaseStartup({ ...index, cells: [{ ...index.cells[0], count: 1.5 }] }, frustum, 0),
    /domain/
  );
  assert.throws(
    () => planReleaseStartup({ ...index, locations: [...index.locations, index.locations[0]] }, frustum, 0),
    /locator/
  );
  assert.throws(
    () =>
      planReleaseStartup({ ...index, locations: [{ ...index.locations[0], uri: "../escape" }] }, frustum, 0),
    /locator/
  );
  const scaled = frustum.map((value) => value * 7);
  assert.deepEqual(
    planReleaseStartup(index, scaled, 2).selected,
    planReleaseStartup(index, frustum, 2).selected
  );
});

test("startup plan is parsed and authenticated by the actual cooked worker", async () => {
  const worker = new Worker(new URL("../helpers/cooked-worker-host.mjs", import.meta.url));
  const scene = "c".repeat(64);
  const bytes = Buffer.from(
    JSON.stringify({
      schema: "eengine-release-startup-v1",
      scene,
      cells: [],
      modelPayloads: [],
      locations: []
    })
  );
  const identity = createHash("sha256").update(bytes).digest("hex");
  let task = 0;
  const submit = async (overrides = {}) => {
    const input = Uint8Array.from(bytes).buffer;
    worker.postMessage(
      {
        version: 14,
        kind: "release-startup",
        task: ++task,
        session: "startup-test",
        bytes: input,
        identity,
        scene,
        frustum: new Array(24).fill(0),
        marginMeters: 0,
        ...overrides
      },
      [input]
    );
    assert.equal(input.byteLength, 0);
    for (;;) {
      const [result] = await once(worker, "message");
      if (result.version === 14) return result;
    }
  };
  try {
    const valid = await submit();
    assert.equal(valid.ok, true);
    assert.equal(valid.plan.scene, scene);
    assert.deepEqual(valid.plan.selected, []);
    const badHash = await submit({ identity: "0".repeat(64) });
    assert.equal(badHash.ok, false);
    assert.match(badHash.message, /hash/);
    const badScene = await submit({ scene: "b".repeat(64) });
    assert.equal(badScene.ok, false);
    assert.match(badScene.message, /scene/);
  } finally {
    await worker.terminate();
  }
});

test("range scheduler merges adjacent readers, keeps priorities distinct and drains cancellation", async () => {
  const requests = [];
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
  const server = createServer((request, response) => {
    requests.push(request.headers.range);
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range);
    const start = Number(first),
      end = Number(last);
    response.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${bytes.length}`,
      "Content-Length": end - start + 1
    });
    response.end(bytes.subarray(start, end + 1));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const scheduler = new AssetRangeScheduler();
  const signal = new AbortController().signal;
  const url = `http://127.0.0.1:${server.address().port}/pack`;
  try {
    const [first, second] = await Promise.all([
      scheduler.read(url, 0n, 16, signal, 0),
      scheduler.read(url, 16n, 16, signal, 0)
    ]);
    assert.deepEqual([...new Uint8Array(first)], [...bytes.subarray(0, 16)]);
    assert.deepEqual([...new Uint8Array(second)], [...bytes.subarray(16, 32)]);
    assert.deepEqual(requests, ["bytes=0-31"]);
    await Promise.all([scheduler.read(url, 32n, 16, signal, 0), scheduler.read(url, 48n, 16, signal, 2)]);
    assert.equal(requests.length, 3);
    scheduler.setDemand([
      { uri: url, offset: "128", bytes: 16 },
      { uri: url, offset: "144", bytes: 16 }
    ]);
    const beforePlannedReads = requests.length;
    assert.deepEqual(
      [...new Uint8Array(await scheduler.read(url, 128n, 16, signal, 1))],
      [...bytes.subarray(128, 144)]
    );
    assert.deepEqual(
      [...new Uint8Array(await scheduler.read(url, 144n, 16, signal, 1))],
      [...bytes.subarray(144, 160)]
    );
    assert.deepEqual(requests.slice(beforePlannedReads), ["bytes=128-159"]);
    assert.equal(scheduler.evidence().cacheHits, 1);
    scheduler.setDemand([]);
    assert.equal(scheduler.evidence().cachedBytes, 0);
    const siblingAbort = new AbortController();
    const sibling = scheduler.read(url, 96n, 16, siblingAbort.signal, 0);
    const survivor = scheduler.read(url, 112n, 16, signal, 0);
    siblingAbort.abort(new Error("only sibling"));
    await assert.rejects(sibling, /only sibling/);
    assert.deepEqual([...new Uint8Array(await survivor)], [...bytes.subarray(112, 128)]);
    const cancelled = new AbortController();
    const pending = scheduler.read(url, 64n, 16, cancelled.signal, 0);
    cancelled.abort(new Error("cancel reader"));
    await assert.rejects(pending, /cancel reader/);
    assert.equal(scheduler.evidence().credit.used.total, 0);
    const closing = scheduler.read(url, 80n, 16, signal, 0);
    scheduler.close();
    await assert.rejects(closing, /closed/);
    assert.equal(scheduler.evidence().outstanding, 0);
  } finally {
    scheduler.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("startup metadata cache cannot bypass readMany byte bounds and drains on close", async () => {
  const bodies = [1, 2, 3].map((value) => Buffer.alloc(3 * 1024 ** 2, value));
  const shard = Buffer.concat(bodies);
  const rows = bodies.map((body, index) => ({
    id: createHash("sha256").update(body).digest("hex"),
    uri: "shards/cache.oepack",
    bytes: body.length,
    offset: String(index * body.length),
    objectBytes: String(shard.length),
    kind: "model",
    kinds: ["model"],
    priority: 1,
    decodedBytes: body.length
  }));
  const content = {
    schema: "eengine-asset-release-v2",
    profile: "exact-soa4-query4-image5-scene1",
    scene: rows[0].id,
    locatorPages: {},
    blobCount: rows.length,
    qualityEvaluated: false
  };
  const root = { ...content, releaseId: createHash("sha256").update(productBytes(content)).digest("hex") };
  const originalFetch = globalThis.fetch;
  let release;
  globalThis.fetch = async (input, init) => {
    if (new URL(input).pathname.endsWith("release.json")) return new Response(JSON.stringify(root));
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get("Range"));
    return new Response(shard.subarray(Number(start), Number(end) + 1), {
      status: 206,
      headers: { "Content-Range": `bytes ${start}-${end}/${shard.length}` }
    });
  };
  try {
    release = await AssetRelease.open("https://startup-cache.test/release.json");
    await release.installStartupLocations(rows);
    await release.prefetchStartup(rows.map((row) => row.id));
    assert.equal(release.evidence().startupRetainedBytes, shard.length);
    await assert.rejects(release.readMany(rows.map((row) => row.id)), /8MiB/);
    assert.equal(release.evidence().startupRetainedBytes, shard.length);
    assert.deepEqual(Buffer.from(await release.read(rows[0].id)), bodies[0]);
    assert.equal(release.evidence().startupRetainedBytes, shard.length - bodies[0].length);
    release.close();
    assert.equal(release.evidence().startupRetainedBytes, 0);
    assert.equal(release.evidence().rangeScheduling.outstanding, 0);
  } finally {
    release?.close();
    globalThis.fetch = originalFetch;
  }
});
