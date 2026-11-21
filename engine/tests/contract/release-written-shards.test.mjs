import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, readdir, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssetCompilerStore } from "../../tools/asset-compiler-store.mjs";
import { planAssetRelease, verifyAssetRelease } from "../../tools/asset-package-planner.mjs";

async function release() {
  const root = await mkdtemp(join(tmpdir(), "written-shards-")),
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
  const output = join(root, "release");
  await planAssetRelease({
    output,
    store,
    blobs: [
      { ...material, kind: "material", priority: 0 },
      { ...scene, kind: "scene", priority: 0 }
    ],
    scene: scene.id
  });
  return output;
}

test("publication trusts the shards it just wrote; a later full verification still re-reads them", async () => {
  const output = await release();
  const root = JSON.parse(await readFile(join(output, "release.json"), "utf8"));
  const [shard] = (await readdir(join(output, "shards"))).filter((name) => name.endsWith(".oepack"));
  const uri = `shards/${shard}`;
  const full = await verifyAssetRelease(output, root);
  assert.equal(full.rows.length, root.blobCount);
  // A shard written by this process is accepted from its record without re-reading.
  const size = (await readFile(join(output, uri))).length;
  const writtenShards = new Map([[uri, { bytes: size, sha256: shard.replace(".oepack", "") }]]);
  const trusted = await verifyAssetRelease(output, root, undefined, { writtenShards });
  assert.deepEqual(trusted.rows, full.rows);
  // Without a record the bytes are re-read: one flipped byte is rejected.
  const file = await open(join(output, uri), "r+");
  const byte = Buffer.alloc(1);
  await file.read(byte, 0, 1, size - 1);
  byte[0] ^= 0xff;
  await file.write(byte, 0, 1, size - 1);
  await file.close();
  await assert.rejects(verifyAssetRelease(output, root), /hash mismatch/);
  // A trusted record must still match the file name and the on-disk size.
  await assert.rejects(
    verifyAssetRelease(output, root, undefined, {
      writtenShards: new Map([[uri, { bytes: size + 1, sha256: shard.replace(".oepack", "") }]])
    }),
    /Written shard identity\/extent mismatch|physical extent/
  );
  await assert.rejects(
    verifyAssetRelease(output, root, undefined, {
      writtenShards: new Map([[uri, { bytes: size, sha256: "0".repeat(64) }]])
    }),
    /Written shard identity\/extent mismatch/
  );
});
