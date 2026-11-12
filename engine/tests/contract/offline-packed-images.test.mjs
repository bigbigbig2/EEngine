import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createImagePayloadWriter, readImagePayload, readImagePayloadIndex } from "../../tools/image-payloads.mjs";
import { parseImagePayloadIndex } from "../../tools/image-payload-index.mjs";
import { offlineCookBudget } from "../../tools/offline-cook-budget.mjs";
import { offlineMaterialInputs } from "../../tools/offline-material-usage.mjs";
import { foliageHashDomain } from "../../tools/offline-foliage-profile.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("packed plane aliases and exact payloads survive publication without loose page files", async () => {
  const root = await mkdtemp(join(tmpdir(), "packed-image-"));
  const directory = join(root, "image");
  await mkdir(directory);
  const a = Buffer.from([1, 3, 7, 15]), b = Buffer.from([255, 0, 255]);
  const plane = join(root, "plane.bin");
  await writeFile(plane, a);
  const writer = await createImagePayloadWriter(directory);
  try {
    await writer.appendPlane({ path: plane, offset: 0n, bytes: a.length }, [
      { sha256: hash(a), offset: 0, bytes: a.length },
      { sha256: hash(a), offset: 0, bytes: a.length }
    ]);
    await Promise.all([writer.put(hash(b), b), writer.put(hash(a), a)]);
    await writer.finish();
  } finally {
    await writer.close();
  }
  const index = await readImagePayloadIndex(directory);
  assert.equal(index.items.size, 2);
  assert.equal(index.bytes, a.length + b.length);
  assert.deepEqual(await readImagePayload(index, hash(a)), a);
  assert.deepEqual(await readImagePayload(index, hash(b)), b);
  assert.ok((await readdir(directory)).every((name) => !name.endsWith(".blob")));
});

test("an aborted packed update retains the previous product and corrupt payloads fail authentication", async () => {
  const directory = await mkdtemp(join(tmpdir(), "packed-abort-"));
  const input = Buffer.from([10, 20, 30]);
  const first = await createImagePayloadWriter(directory);
  await first.put(hash(input), input);
  await first.finish();
  const before = await readFile(join(directory, "image-payloads.json"));
  const aborted = await createImagePayloadWriter(directory);
  await assert.rejects(aborted.put(hash(input), Buffer.from([10, 20, 31])), /digest mismatch/);
  await aborted.close();
  assert.deepEqual(await readFile(join(directory, "image-payloads.json")), before);
  assert.deepEqual(await readImagePayload(directory, hash(input)), input);
  const index = await readImagePayloadIndex(directory);
  await writeFile(index.path, Buffer.from([10, 20, 31]));
  await assert.rejects(readImagePayload(directory, hash(input)), /hash mismatch/);
  assert.throws(() => parseImagePayloadIndex({ schema: "eengine-image-payloads-v1", uri: "../escape", bytes: 3, items: [] }));
});

test("scene CPU admission prevents each image worker claiming the entire machine", () => {
  assert.deepEqual(offlineCookBudget(4, { EENGINE_COOK_CPU_THREADS: "16" }), { imageWorkers: 4, cpuThreads: 16, bcThreads: 4 });
  assert.throws(() => offlineCookBudget(4, { EENGINE_COOK_CPU_THREADS: "16", EENGINE_BC_THREADS: "8" }), /must fit/);
});

test("authored final foliage recipe survives usage planning before its physical product exists", () => {
  const document = {
    images: [{}], textures: [{ source: 0 }], samplers: [],
    accessors: [{ min: [-1, 0, -2], max: [1, 4, 2] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    materials: [{ alphaMode: "MASK", pbrMetallicRoughness: { baseColorTexture: { index: 0 } },
      extras: { eengineFoliage: { preserveCoverage: true, translucencyWeight: 0.35,
        alphaHash: { scale: 0.3, maxLod: 6, domain: [0, 2, 0, 0.5] } } } }]
  };
  assert.deepEqual(foliageHashDomain(document), [0, 2, 0, 0.5]);
  const inputs = offlineMaterialInputs(document);
  assert.deepEqual(inputs.foliageProfiles[0], { scale: 0.3, maxLod: 6, domain: [0, 2, 0, 0.5] });
  assert.equal(inputs.materials[0].alpha_method, "threshold");
  assert.equal(inputs.usages.length, 2);
});
