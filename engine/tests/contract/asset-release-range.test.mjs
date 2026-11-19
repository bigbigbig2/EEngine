import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssetCompilerStore } from "../../tools/asset-compiler-store.mjs";
import { planAssetRelease } from "../../tools/asset-package-planner.mjs";
import { AssetRelease } from "../../.test-dist/assets/AssetRelease.js";
import { contentHash } from "../../tools/asset-compiler-store.mjs";
import { writeReleaseLocators } from "../../.test-dist/assets/ReleaseLocator.js";
import { canonicalJson } from "../../tools/asset-compiler-store.mjs";

test("compact locator working set avoids prefix churn inside the unchanged 8MiB budget", async () => {
  const pages = {};
  const payloads = new Map();
  for (let prefix = 0; prefix < 256; prefix++) {
    const key = prefix.toString(16).padStart(2, "0");
    const rows = Array.from({ length: 192 }, (_, index) => ({
      id: key + index.toString(16).padStart(62, "0"),
      bytes: 1,
      decodedBytes: 1,
      uri: `shards/${"12".repeat(32)}.oepack`,
      offset: String(index),
      objectBytes: "192",
      kind: "model",
      kinds: ["model"],
      priority: 1
    }));
    const bytes = writeReleaseLocators(rows);
    const id = contentHash(bytes);
    pages[key] = { id, uri: `locators/${id}.oelc`, bytes: bytes.length };
    payloads.set(`/${pages[key].uri}`, bytes);
  }
  const root = {
    schema: "eengine-asset-release-v2",
    profile: "exact-soa4-query4-image5-scene1",
    scene: "00".repeat(32),
    locatorPages: pages,
    blobCount: 49152,
    qualityEvaluated: false
  };
  const fetch = globalThis.fetch;
  const counts = new Map();
  globalThis.fetch = async (input) => {
    const path = new URL(input).pathname;
    if (path === "/release.json")
      return new Response(canonicalJson({ ...root, releaseId: contentHash(canonicalJson(root)) }));
    counts.set(path, (counts.get(path) ?? 0) + 1);
    return new Response(payloads.get(path));
  };
  let release;
  try {
    release = await AssetRelease.open("https://compact.test/release.json");
    for (let round = 0; round < 3; round++) {
      for (let index = 0; index < 256; index++) {
        const key = ((index * 73) % 256).toString(16).padStart(2, "0");
        const id = key + (round * 83).toString(16).padStart(62, "0");
        assert.equal((await release.location(id)).id, id);
      }
    }
    assert.equal(counts.size, 256);
    assert.ok(
      [...counts.values()].every((count) => count === 1),
      "each authenticated prefix loads once"
    );
    assert.ok(release.evidence().locatorRetainedBytes < 4 * 1024 ** 2);
    release.close();
    assert.equal(release.evidence().locatorRetainedBytes, 0);
  } finally {
    release?.close();
    globalThis.fetch = fetch;
  }
});

test("range frontier uses four existing IO credits and drains corrupt/cancelled batches without revoking siblings", async () => {
  const bodies = Array.from({ length: 8 }, (_, index) => Buffer.from(`range-${index}-payload`));
  const shard = Buffer.concat(bodies.flatMap((body) => [body, Buffer.alloc(8192)]));
  const shardId = contentHash(shard);
  let offset = 0;
  const rows = bodies.map((body) => {
    const row = {
      id: contentHash(body),
      bytes: body.length,
      decodedBytes: body.length,
      uri: `shards/${shardId}.oepack`,
      offset: String(offset),
      objectBytes: String(shard.length),
      kind: "instance",
      kinds: ["instance"],
      priority: 1
    };
    offset += body.length + 8192;
    return row;
  });
  const pages = {};
  const locators = new Map();
  for (const prefix of new Set(rows.map((row) => row.id.slice(0, 2)))) {
    const bytes = writeReleaseLocators(
      rows.filter((row) => row.id.startsWith(prefix)).sort((a, b) => a.id.localeCompare(b.id))
    );
    const id = contentHash(bytes);
    pages[prefix] = { id, uri: `locators/${id}.oelc`, bytes: bytes.length };
    locators.set(`/${pages[prefix].uri}`, bytes);
  }
  const root = {
    schema: "eengine-asset-release-v2",
    profile: "exact-soa4-query4-image5-scene1",
    scene: rows[0].id,
    locatorPages: pages,
    blobCount: rows.length,
    qualityEvaluated: false
  };
  const fetch = globalThis.fetch;
  let active = 0,
    peak = 0,
    corrupt = false;
  globalThis.fetch = async (input, init) => {
    const path = new URL(input).pathname;
    if (path === "/release.json")
      return new Response(canonicalJson({ ...root, releaseId: contentHash(canonicalJson(root)) }));
    if (locators.has(path)) return new Response(locators.get(path));
    const [, begin, end] = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("Range")).map(Number);
    active++;
    peak = Math.max(peak, active);
    try {
      await new Promise((resolve, reject) => {
        const signal = init.signal;
        const abort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", abort);
          resolve();
        }, 10);
        signal.addEventListener("abort", abort, { once: true });
      });
      const bytes = Buffer.from(shard.subarray(begin, end + 1));
      if (corrupt && begin === 0) bytes[0] ^= 1;
      return new Response(bytes, {
        status: 206,
        headers: { "Content-Range": `bytes ${begin}-${end}/${shard.length}` }
      });
    } finally {
      active--;
    }
  };
  let release;
  try {
    const events = [];
    release = await AssetRelease.open("https://frontier.test/release.json", undefined, (e) => events.push(e));
    const ids = rows.map((row) => row.id);
    const batch = await release.readMany(ids);
    assert.equal(peak, 4);
    for (let index = 0; index < rows.length; index++)
      assert.deepEqual(Buffer.from(batch.get(ids[index])), bodies[index]);
    const before = events.length;
    corrupt = true;
    const failed = release.readMany(ids);
    const sibling = release.read(ids[7]);
    await assert.rejects(failed, /hash mismatch/);
    assert.deepEqual(Buffer.from(await sibling), bodies[7]);
    assert.equal(events.length, before + 1, "failed batch never publishes partial authenticated evidence");
    assert.equal(release.evidence().inFlight, 0);
    corrupt = false;
    const controller = new AbortController();
    const cancelled = release.readMany(ids, controller.signal);
    setTimeout(() => controller.abort(new Error("cancel frontier")), 5);
    await assert.rejects(cancelled, /cancel frontier/);
    assert.equal(release.evidence().inFlight, 0);
    assert.equal(release.evidence().inFlightEncodedBytes, 0);
    assert.equal(active, 0);
    assert.ok(peak <= 4);
    assert.equal((await release.readMany(ids)).size, 8, "retry succeeds after all credits drain");

    const closing = release.readMany(ids);
    const closed = assert.rejects(closing, /release closed under range pressure/);
    for (let attempt = 0; attempt < 100 && release.evidence().waiting === 0; attempt++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(release.evidence().waiting > 0);
    assert.equal(release.evidence().inFlight, 4);
    release.close(new Error("release closed under range pressure"));
    await closed;
    assert.equal(release.evidence().waiting, 0);
    assert.equal(release.evidence().inFlight, 0);
    assert.equal(release.evidence().inFlightEncodedBytes, 0);
    assert.equal(active, 0);
  } finally {
    release?.close();
    globalThis.fetch = fetch;
  }
});

test("compact locator eviction stays bounded and refreshes hits without retaining evicted pages", async () => {
  const pages = {};
  const payloads = new Map();
  const counts = new Map();
  let pageCharge;
  for (let prefix = 0; prefix < 136; prefix++) {
    const key = prefix.toString(16).padStart(2, "0");
    const bytes = writeReleaseLocators(
      Array.from({ length: 1024 }, (_, index) => ({
        id: key + index.toString(16).padStart(62, "0"),
        bytes: 1,
        decodedBytes: 1,
        uri: `shards/${"12".repeat(32)}.oepack`,
        offset: String(index),
        objectBytes: "1024",
        kind: "model",
        kinds: ["model"],
        priority: 1
      }))
    );
    const id = contentHash(bytes);
    pages[key] = { id, uri: `locators/${id}.oelc`, bytes: bytes.length };
    payloads.set(`/${pages[key].uri}`, bytes);
    pageCharge = bytes.length + 512;
  }
  const root = {
    schema: "eengine-asset-release-v2",
    profile: "exact-soa4-query4-image5-scene1",
    scene: "00".repeat(32),
    locatorPages: pages,
    blobCount: 136 * 1024,
    qualityEvaluated: false
  };
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const path = new URL(input).pathname;
    if (path === "/release.json")
      return new Response(canonicalJson({ ...root, releaseId: contentHash(canonicalJson(root)) }));
    counts.set(path, (counts.get(path) ?? 0) + 1);
    return new Response(payloads.get(path));
  };
  let release;
  try {
    release = await AssetRelease.open("https://eviction.test/release.json");
    const lookup = (prefix) => release.location(prefix.toString(16).padStart(2, "0") + "00".repeat(31));
    for (let prefix = 0; prefix < 136; prefix++) {
      await lookup(prefix);
      assert.ok(release.evidence().locatorRetainedBytes <= 8 * 1024 ** 2);
    }
    const capacity = Math.floor((8 * 1024 ** 2) / pageCharge);
    const oldest = 136 - capacity;
    const oldestPath = `/${pages[oldest.toString(16).padStart(2, "0")].uri}`;
    await lookup(oldest);
    await lookup(0);
    assert.equal(counts.get(`/${pages["00"].uri}`), 2, "an evicted prefix is authenticated again");
    await lookup(oldest);
    assert.equal(counts.get(oldestPath), 1, "a hit refreshes LRU order before a new admission");
    assert.equal(release.evidence().locatorRetainedBytes, capacity * pageCharge);
    release.close();
    assert.equal(release.evidence().locatorRetainedBytes, 0);
    counts.clear();
    release = await AssetRelease.open("https://eviction.test/release.json", undefined, undefined, {
      locatorCacheBytes: 16 * 1024 ** 2
    });
    for (let round = 0; round < 2; round++) {
      for (let prefix = 0; prefix < 136; prefix++) await lookup(prefix);
    }
    assert.ok([...counts.values()].every(count => count === 1),
      "a negotiated cache that holds this release authenticates each prefix only once");
    assert.equal(release.evidence().locatorRetainedBytes, 136 * pageCharge);
    assert.equal(release.evidence().locatorReads, 136);
    assert.equal(release.evidence().locatorEvictions, 0);
    assert.equal(release.evidence().locatorHits, 136);
    release.close();
    assert.equal(release.evidence().locatorRetainedBytes, 0);
    await assert.rejects(AssetRelease.open("https://eviction.test/release.json", undefined, undefined, {
      locatorCacheBytes: Infinity
    }), /locator cache/);
  } finally {
    release?.close();
    globalThis.fetch = fetch;
  }
});

test("bounded-gap cold batches share one Range and still authenticate every blob; corruption and capacity reject", async () => {
  const payloads = [Buffer.from("first payload"), Buffer.from("second payload")];
  const ids = payloads.map(contentHash),
    shard = Buffer.concat([payloads[0], Buffer.from([0]), payloads[1]]),
    shardId = contentHash(shard);
  const rows = payloads.map((bytes, index) => ({
    id: ids[index],
    bytes: bytes.length,
    decodedBytes: bytes.length,
    offset: String(index ? payloads[0].length + 1 : 0),
    objectBytes: String(shard.length),
    uri: `shards/${shardId}.oepack`,
    kind: "instance",
    kinds: ["instance"],
    priority: 1
  }));
  const locators = new Map();
  const pages = {};
  for (const prefix of new Set(ids.map((id) => id.slice(0, 2)))) {
    const bytes = Buffer.from(writeReleaseLocators(rows.filter((row) => row.id.startsWith(prefix))));
    const id = contentHash(bytes),
      uri = `locators/${id}.oelc`;
    pages[prefix] = { uri, id, bytes: bytes.length };
    locators.set(`/${uri}`, bytes);
  }
  const { canonicalJson } = await import("../../tools/asset-compiler-store.mjs");
  const root = {
    schema: "eengine-asset-release-v2",
    profile: "exact-soa4-query4-image5-scene1",
    scene: ids[0],
    locatorPages: pages,
    blobCount: 2,
    qualityEvaluated: false
  };
  const originalFetch = globalThis.fetch;
  let requests = 0,
    corrupt = false;
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/release.json")
      return new Response(canonicalJson({ ...root, releaseId: contentHash(canonicalJson(root)) }));
    if (locators.has(path)) return new Response(locators.get(path));
    const range = new Headers(init?.headers).get("Range");
    const [, first, last] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
    const bytes = shard.subarray(first, last + 1).slice();
    if (corrupt) bytes[bytes.length - 1] ^= 1;
    requests++;
    return new Response(bytes, {
      status: 206,
      headers: { "Content-Range": `bytes ${first}-${last}/${shard.length}` }
    });
  };
  let release;
  try {
    const events = [];
    release = await AssetRelease.open("https://fixture.test/release.json", undefined, (event) =>
      events.push(event)
    );
    const batch = await release.readMany(ids, undefined, { cell: "0/0/0" });
    assert.equal(requests, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].ranges, requests);
    assert.equal(events[0].bytes, shard.length);
    assert.equal(events[0].usefulBytes, payloads[0].length + payloads[1].length);
    assert.equal(events[0].cell, "0/0/0");
    assert.deepEqual([...events[0].ids].sort(), [...ids].sort());
    for (const [index, id] of ids.entries()) assert.deepEqual(Buffer.from(batch.get(id)), payloads[index]);
    corrupt = true;
    await assert.rejects(release.readMany(ids), /hash mismatch/);
    assert.equal(events.length, 1, "failed unauthenticated reads cannot enter demand evidence");
    await assert.rejects(release.readMany(new Array(65).fill(ids[0])), /64 blobs/);
    const aborted = new AbortController();
    aborted.abort(new Error("cancelled empty batch"));
    await assert.rejects(release.readMany([], aborted.signal), /cancelled empty batch/);
    release.close(new Error("closed empty batch"));
    await assert.rejects(release.readMany([]), /closed empty batch/);
  } finally {
    release?.close();
    globalThis.fetch = originalFetch;
  }
});

test("Release Range rejects status/hash/extent corruption; cancelled locator waiter cannot revoke a sibling", async () => {
  const root = await mkdtemp(join(tmpdir(), "release-range-")),
    store = new AssetCompilerStore(join(root, "cas"));
  const put = async (name, value) => {
    const path = join(root, name);
    await writeFile(path, JSON.stringify(value));
    return store.put(path);
  };
  const material = await put("material", { schema: "eengine-material-product-v1", bindings: [] });
  const scene = await put("scene", {
    schema: "eengine-scene-product-v1",
    material: material.id,
    images: [],
    models: [],
    cellPages: []
  });
  await planAssetRelease({
    output: root,
    store,
    blobs: [
      { ...material, kind: "material", priority: 0 },
      { ...scene, kind: "scene", priority: 0 }
    ],
    scene: scene.id
  });
  const fetch = globalThis.fetch;
  let mode = "valid",
    unblock,
    entered;
  const blocked = new Promise((resolve) => {
    entered = resolve;
  });
  globalThis.fetch = async (input, init) => {
    const url = new URL(input),
      bytes = new Uint8Array(await readFile(join(root, url.pathname)));
    const range = new Headers(init?.headers).get("Range");
    if (!range) {
      if (mode === "blocked" && url.pathname.startsWith("/locators/")) {
        entered();
        await new Promise((resolve) => {
          unblock = resolve;
        });
      }
      return new Response(bytes, { status: 200 });
    }
    const [, first, last] = /bytes=(\d+)-(\d+)/.exec(range),
      begin = Number(first),
      end = Number(last);
    const payload = bytes.slice(begin, end + 1);
    if (mode === "hash") payload[0] ^= 1;
    return new Response(payload, {
      status: mode === "status" ? 200 : 206,
      headers: {
        "Content-Range": `bytes ${mode === "extent" ? begin + 1 : begin}-${end}/${bytes.length}`,
        "Content-Length": String(payload.length)
      }
    });
  };
  try {
    const release = await AssetRelease.open("https://release.test/release.json");
    assert.equal((await release.json(scene.id)).schema, "eengine-scene-product-v1");
    for (mode of ["status", "extent", "hash"]) await assert.rejects(release.read(scene.id));
    mode = "valid";
    assert.equal((await release.read(scene.id)).length, scene.bytes);
    release.close();
    const pendingRelease = await AssetRelease.open("https://release.test/release.json");
    mode = "blocked";
    const cancel = new AbortController(),
      cancelled = pendingRelease.location(scene.id, cancel.signal),
      sibling = pendingRelease.location(scene.id);
    await blocked;
    cancel.abort(new Error("caller cancelled"));
    await assert.rejects(cancelled, /caller cancelled/);
    unblock();
    assert.equal((await sibling).id, scene.id);
    pendingRelease.close();
    await assert.rejects(pendingRelease.read(scene.id), /closed/);
    mode = "valid";
    const lateRelease = await AssetRelease.open("https://release.test/release.json");
    const lateEntered = new Promise((resolve) => {
      entered = resolve;
    });
    mode = "blocked";
    const late = lateRelease.location(scene.id);
    await lateEntered;
    lateRelease.close();
    unblock();
    await assert.rejects(late, /closed/);
    // The caller rejects immediately; wait for the shared IO finally before
    // asserting its credit. A closed source must never repopulate its cache.
    const deadline = Date.now() + 1000;
    while (lateRelease.evidence().inFlight && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(lateRelease.evidence().locatorRetainedBytes, 0);
    assert.equal(lateRelease.evidence().inFlightEncodedBytes, 0);
  } finally {
    globalThis.fetch = fetch;
  }
});
