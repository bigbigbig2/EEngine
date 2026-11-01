import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssetCompilerStore } from "../../tools/asset-compiler-store.mjs";
import { planAssetRelease } from "../../tools/asset-package-planner.mjs";
import { AssetRelease } from "../../.test-dist/assets/AssetRelease.js";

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
