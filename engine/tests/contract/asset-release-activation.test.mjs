import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { offlineSemanticFixture } from "../helpers/offline-semantic-fixture.mjs";
import { readOfflineCatalog } from "../../tools/offline-asset-catalog.mjs";
import { compileOfflineGeometry } from "../../tools/compile-offline-geometry.mjs";
import { compileAssetRelease } from "../../tools/compile-asset-release.mjs";
import { AssetReleaseScene } from "../../.test-dist/loaders/loadAssetRelease.js";
import { Scene } from "../../.test-dist/scene/Scene.js";

async function fixture(placements = 3) {
  const root = await mkdtemp(join(tmpdir(), "activation-frontier-"));
  const input = join(root, "source.glb");
  const output = join(root, "release");
  await writeFile(
    input,
    offlineSemanticFixture({
      placements,
      edit(document) {
        document.materials[1].alphaMode = "MASK";
        document.materials[2].doubleSided = true;
      }
    }).glb
  );
  const catalog = await readOfflineCatalog(input);
  const compiled = await compileOfflineGeometry({ input, output, catalog, cas: join(root, "cas") });
  assert.equal(compiled.prototypes.length, 3);
  const release = await compileAssetRelease({ output, compiled, catalog, cas: join(root, "cas") });
  return { output, release };
}

test("explicit active placement capacity rejects atomically and admits the exact complete domain", async () => {
  for (const activePlacementCapacity of [0, -1, 1.5, 0xffffffff]) {
    await assert.rejects(AssetReleaseScene.open('https://capacity.test/release.json', undefined, undefined,
      { activePlacementCapacity }), /active placement capacity/);
  }
  const { output } = await fixture();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const bytes = await readFile(join(output, new URL(input).pathname));
    const range = new Headers(init?.headers).get('Range');
    if (!range) return new Response(bytes);
    const [, begin, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
    return new Response(bytes.subarray(begin, end + 1), { status: 206, headers: {
      'Content-Range': `bytes ${begin}-${end}/${bytes.length}`, 'Content-Length': String(end - begin + 1)
    } });
  };
  const scene = new Scene();
  let source;
  try {
    source = await AssetReleaseScene.open('https://capacity.test/release.json', undefined, undefined,
      { activePlacementCapacity: 8 });
    await assert.rejects(source.attach(scene), /placement capacity/);
    assert.equal(scene.sources.length, 0);
    assert.equal(source.evidence().instances, 0);
    assert.equal(source.evidence().loading, 0);
    await source.close();
    source = await AssetReleaseScene.open('https://capacity.test/release.json', undefined, undefined,
      { activePlacementCapacity: 9 });
    const attachment = await source.attach(scene);
    assert.equal(attachment.placements, 9);
    assert.equal(source.evidence().activePlacementCapacity, 9);
    attachment.detach();
    await source.close();
    assert.equal(scene.sources.length, 0);
  } finally {
    await source?.close();
    globalThis.fetch = previousFetch;
  }
});

test("activation frontier preserves complete atomic cells across corruption, cancellation, retirement and retry", async () => {
  const { output, release } = await fixture();
  const fetch = globalThis.fetch;
  const byExtent = new Map(release.rows.map((row) => [`/${row.uri}:${row.offset}`, row]));
  let mode = "valid",
    active = 0,
    peak = 0;
  let entered, unblock;
  let enteredPromise;
  const block = () => {
    enteredPromise = new Promise((resolve) => {
      entered = resolve;
    });
    return new Promise((resolve) => {
      unblock = resolve;
    });
  };
  let gate;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    const bytes = await readFile(join(output, url.pathname));
    const range = new Headers(init?.headers).get("Range");
    if (!range) return new Response(bytes);
    const [, begin, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
    const row = byExtent.get(`${url.pathname}:${begin}`);
    active++;
    peak = Math.max(peak, active);
    try {
      if (row?.kind === "model") {
        if (mode === "blocked") {
          entered();
          await gate;
        } else await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const payload = Buffer.from(bytes.subarray(begin, end + 1));
      if (mode === "corrupt" && row?.kind === "model") payload[0] ^= 1;
      return new Response(payload, {
        status: 206,
        headers: {
          "Content-Range": `bytes ${begin}-${end}/${bytes.length}`,
          "Content-Length": String(payload.length)
        }
      });
    } finally {
      active--;
    }
  };
  let source;
  try {
    source = await AssetReleaseScene.open("https://activation.test/release.json");
    const scene = new Scene();
    const cells = [];
    for await (const cell of source.cells()) cells.push(cell);
    assert.equal(cells.length, 1);
    const cell = cells[0];
    mode = "corrupt";
    await assert.rejects(source.activateCell(cell, scene), /hash mismatch/);
    assert.equal(scene.sources.length, 0);
    assert.equal(source.evidence().instances, 0);
    assert.equal(source.evidence().loading, 0);
    mode = "blocked";
    gate = block();
    const controller = new AbortController();
    const cancelled = source.activateCell(cell, scene, controller.signal);
    await enteredPromise;
    assert.equal(scene.sources.length, 0, "no partial cell can become visible while model dependencies wait");
    controller.abort(new Error("cancel activation frontier"));
    unblock();
    await assert.rejects(cancelled, /cancel activation frontier/);
    assert.equal(source.evidence().models, 0);
    assert.equal(source.evidence().loading, 0);
    mode = "blocked";
    gate = block();
    const retired = source.activateCell(cell, scene);
    await enteredPromise;
    source.deactivateCell(cell.key);
    unblock();
    await assert.rejects(retired, /retired during IO/);
    assert.equal(scene.sources.length, 0);
    mode = "valid";
    await source.activateCell(cell, scene);
    const placements = source.placements(cell.key);
    assert.equal(placements.length, 9);
    assert.equal(new Set(placements.map((row) => row.sourceId)).size, 9);
    assert.equal(source.evidence().instances, 9);
    assert.equal(source.evidence().models, 3);
    assert.equal(source.materials.length, 0, "authored membership does not prepare material/image consumers");
    assert.equal(source.evidence().geometryMetadataBytes, 0, "geometry metadata is admitted by model demand");
    assert.ok(peak >= 1 && peak <= 4, "coalesced frontiers retain the four-IO hard bound");
    const snapshot = placements.map((row) => [
      row.sourceId,
      ...row.source.snapshot().transforms,
      ...row.source.snapshot().flags
    ]);
    source.deactivateCell(cell.key);
    assert.equal(scene.sources.length, 0);
    await source.activateCell(cell, scene);
    assert.deepEqual(
      source
        .placements(cell.key)
        .map((row) => [row.sourceId, ...row.source.snapshot().transforms, ...row.source.snapshot().flags]),
      snapshot
    );
    await source.close();
    assert.equal(source.evidence().cells, 0);
    assert.equal(source.evidence().instances, 0);
    assert.equal(source.evidence().locatorRetainedBytes, 0);
    assert.equal(source.evidence().inFlight, 0);
    assert.equal(active, 0);
  } finally {
    unblock?.();
    await source?.close();
    globalThis.fetch = fetch;
  }
});

test("cancelling one cell cannot revoke shared model readers and close drains pending activation", async () => {
  const { output, release } = await fixture(80);
  const fetch = globalThis.fetch;
  const metadata = new Set(
    release.rows.filter((row) => row.kind === "model").map((row) => `/${row.uri}:${row.offset}`)
  );
  let entered, unblock, gate;
  const makeGate = () => {
    const ready = new Promise((resolve) => {
      entered = resolve;
    });
    gate = new Promise((resolve) => {
      unblock = resolve;
    });
    return ready;
  };
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    const bytes = await readFile(join(output, url.pathname));
    const range = new Headers(init?.headers).get("Range");
    if (!range) return new Response(bytes);
    const [, begin, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
    if (metadata.has(`${url.pathname}:${begin}`)) {
      entered();
      await gate;
    }
    return new Response(bytes.subarray(begin, end + 1), {
      status: 206,
      headers: {
        "Content-Range": `bytes ${begin}-${end}/${bytes.length}`,
        "Content-Length": String(end - begin + 1)
      }
    });
  };
  let source;
  try {
    source = await AssetReleaseScene.open("https://shared.test/release.json");
    const cells = [];
    for await (const cell of source.cells()) cells.push(cell);
    assert.ok(cells.length >= 2);
    const scene = new Scene();
    const ready = makeGate();
    const controller = new AbortController();
    const cancelled = source.activateCell(cells[0], scene, controller.signal);
    const sibling = source.activateCell(cells[1], scene);
    await ready;
    assert.equal(scene.sources.length, 0);
    controller.abort(new Error("cancel one cell"));
    unblock();
    await assert.rejects(cancelled, /cancel one cell/);
    await sibling;
    assert.equal(source.evidence().instances, cells[1].count);
    assert.equal(source.placements(cells[0].key).length, 0);
    assert.equal(source.placements(cells[1].key).length, cells[1].count);
    await source.activateCell(cells[0], scene);
    assert.equal(source.evidence().instances, cells[0].count + cells[1].count);
    assert.equal(source.evidence().models, 3, "both cells retain the same three shared models");
    source.deactivateCell(cells[0].key);
    assert.equal(source.evidence().instances, cells[1].count);
    assert.equal(source.evidence().models, 3);
    await source.close();
    source = await AssetReleaseScene.open("https://shared.test/release.json");
    const closingReady = makeGate();
    const pending = source.activateCell(cells[0], scene);
    const rejected = assert.rejects(pending);
    await closingReady;
    const closing = source.close();
    unblock();
    await rejected;
    await closing;
    assert.equal(source.evidence().loading, 0);
    assert.equal(source.evidence().instances, 0);
    assert.equal(source.evidence().geometryMetadataBytes, 0);
    assert.equal(source.evidence().imageMetadataBytes, 0);
    assert.equal(source.evidence().inFlightEncodedBytes, 0);
    assert.equal(source.evidence().locatorRetainedBytes, 0);
    assert.equal(scene.sources.length, 0);
  } finally {
    unblock?.();
    await source?.close();
    globalThis.fetch = fetch;
  }
});
