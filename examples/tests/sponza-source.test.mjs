import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { embedGltf, fetchSourceFile, sha256, sourcePath } from "../integrated/sponza/source.mjs";

test("Sponza container conversion preserves original geometry, encoded images and authored semantics", async () => {
  const geometry = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const image = Buffer.from([137, 80, 78, 71, 0, 1, 255]);
  const source = {
    asset: { version: "2.0" },
    buffers: [{ uri: "Sponza.bin", byteLength: 8 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 8 }],
    accessors: [{ bufferView: 0, count: 1, type: "VEC2", componentType: 5126 }],
    images: [{ mimeType: "image/png", uri: "image.png" }],
    textures: [{ source: 0 }],
    samplers: [{ wrapS: 10497, wrapT: 33648 }],
    materials: [
      {
        alphaMode: "MASK",
        alphaCutoff: 0.5,
        doubleSided: true,
        pbrMetallicRoughness: { baseColorFactor: [0.588, 0.588, 0.588, 1] }
      }
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    nodes: [{ mesh: 0, scale: [0.008, 0.008, 0.008] }],
    scenes: [{ nodes: [0] }]
  };
  const original = structuredClone(source);
  const packed = await embedGltf(source, async (uri) => (uri.endsWith(".bin") ? geometry : image));
  assert.deepEqual(source, original, "container conversion never mutates the source document");
  const bytes = packed.bytes;
  assert.equal(bytes.readUInt32LE(0), 0x46546c67);
  assert.equal(bytes.readUInt32LE(8), bytes.length);
  const jsonLength = bytes.readUInt32LE(12);
  const document = JSON.parse(bytes.subarray(20, 20 + jsonLength));
  const binary = bytes.subarray(28 + jsonLength);
  assert.deepEqual(binary.subarray(0, 8), geometry);
  const view = document.bufferViews[document.images[0].bufferView];
  assert.equal(view.byteOffset % 4, 0);
  assert.deepEqual(binary.subarray(view.byteOffset, view.byteOffset + view.byteLength), image);
  for (const key of ["nodes", "scenes", "accessors", "materials", "meshes", "samplers", "textures"])
    assert.deepEqual(document[key], original[key]);
  await assert.rejects(
    embedGltf(source, async () => Buffer.alloc(1)),
    /extent mismatch/
  );
});

test("pinned source downloads reject corrupt data and traversal before publishing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sponza-source-"));
  try {
    const bytes = Buffer.from("original source");
    const entry = {
      path: "source.bin",
      url: "https://example.invalid/source",
      bytes: bytes.length,
      sha256: sha256(bytes)
    };
    await assert.rejects(
      fetchSourceFile(directory, entry, async () => new Response("corrupt")),
      /identity mismatch/
    );
    await assert.rejects(readFile(join(directory, entry.path)), { code: "ENOENT" });
    await fetchSourceFile(directory, entry, async () => new Response(bytes));
    assert.deepEqual(await readFile(join(directory, entry.path)), bytes);
    await fetchSourceFile(directory, entry, () => {
      assert.fail("verified downloads need no network");
    });
    for (const path of [
      "../escape",
      "%2e%2e/escape",
      "C:\\escape",
      "https://example.invalid/file",
      "file?query"
    ])
      assert.throws(() => sourcePath(directory, path));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Sponza lock contains only the requested complete pinned model and its license records", async () => {
  const lock = JSON.parse(await readFile(new URL("../integrated/sponza/source-lock.json", import.meta.url)));
  assert.equal(lock.revision, "8f492390ddc7a2ae221a1369ef560589cf8c70fb");
  assert.equal(lock.files.filter((file) => /\.(jpg|png)$/.test(file.path)).length, 69);
  assert.equal(
    lock.files
      .filter((file) => !file.path.startsWith("LICENSES/"))
      .reduce((sum, file) => sum + file.bytes, 0),
    52686624
  );
  assert.equal(new Set(lock.files.map((file) => file.path)).size, lock.files.length);
  assert(lock.files.every((file) => file.url.includes(`/${lock.revision}/`)));
});
