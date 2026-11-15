import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshoptEncoder } from "meshoptimizer/encoder";
import { readOfflineCatalog } from "../../tools/offline-asset-catalog.mjs";
import { compileOfflineGeometry } from "../../tools/compile-offline-geometry.mjs";

await MeshoptEncoder.ready;
async function fixture(mode = "stride", rotationBits = 8) {
  const root = await mkdtemp(join(tmpdir(), "eengine-catalog-"));
  const chunks = [],
    views = [];
  let size = 0;
  const append = (bytes, extra = {}) => {
    bytes = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const padding = (4 - (size % 4)) % 4;
    chunks.push(Buffer.alloc(padding), bytes);
    const id = views.length;
    views.push({ buffer: 0, byteOffset: size + padding, byteLength: bytes.length, ...extra });
    size += padding + bytes.length;
    return id;
  };
  const position = append(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const uv = append(new Float32Array([0, 0, 1, 0, 0, 1]));
  const indices = append(new Uint16Array([0, 1, 2]));
  let translation;
  const accessors = [
    { bufferView: position, componentType: 5126, type: "VEC3", count: 3, min: [0, 0, 0], max: [1, 1, 0] },
    { bufferView: uv, componentType: 5126, type: "VEC2", count: 3 },
    { bufferView: indices, componentType: 5123, type: "SCALAR", count: 3 }
  ];
  if (mode === "sparse") {
    const ids = append(new Uint8Array([1]));
    const values = append(new Float32Array([2, 3, 4]));
    translation = {
      componentType: 5126,
      type: "VEC3",
      count: 2,
      sparse: { count: 1, indices: { bufferView: ids, componentType: 5121 }, values: { bufferView: values } }
    };
  } else if (mode === "meshopt") {
    const raw = new Uint8Array(new Float32Array([0, 0, 0, 2, 3, 4]).buffer);
    const compressed = MeshoptEncoder.encodeVertexBuffer(raw, 2, 12);
    const encoded = append(compressed);
    const decoded = views.length;
    views.push({
      buffer: 1,
      byteLength: raw.length,
      byteStride: 12,
      extensions: {
        EXT_meshopt_compression: {
          buffer: 0,
          byteOffset: views[encoded].byteOffset,
          byteLength: compressed.length,
          byteStride: 12,
          count: 2,
          mode: "ATTRIBUTES"
        }
      }
    });
    translation = { bufferView: decoded, componentType: 5126, type: "VEC3", count: 2 };
  } else {
    const view = append(new Float32Array([999, 0, 0, 0, 999, 2, 3, 4, 999]), { byteStride: 16 });
    translation = { bufferView: view, byteOffset: 4, componentType: 5126, type: "VEC3", count: 2 };
  }
  accessors.push(translation);
  const rotation =
    rotationBits === 8
      ? new Int8Array([0, 0, 0, 127, 0, 0, 0, 127])
      : new Int16Array([0, 0, 0, 32767, 0, 0, 0, 32767]);
  accessors.push({
    bufferView: append(rotation),
    componentType: rotationBits === 8 ? 5120 : 5122,
    type: "VEC4",
    count: 2,
    normalized: true
  });
  accessors.push({
    bufferView: append(new Float32Array([1, 1, 1, -1, 0, 2])),
    componentType: 5126,
    type: "VEC3",
    count: 2
  });
  const carrier = [1, 0, 0, 0, 0.25, 1, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1];
  const document = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }, { nodes: [3] }],
    buffers: [{ uri: "data.bin", byteLength: size }, ...(mode === "meshopt" ? [{ byteLength: 24 }] : [])],
    bufferViews: views,
    accessors,
    materials: [
      { pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } },
      { pbrMetallicRoughness: { baseColorFactor: [0, 1, 0, 1] } }
    ],
    meshes: [
      {
        primitives: [0, 1].map((material) => ({
          attributes: { POSITION: 0, TEXCOORD_0: 1 },
          indices: 2,
          material
        }))
      }
    ],
    nodes: [
      { matrix: carrier, children: [1, 2] },
      {
        mesh: 0,
        extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 3, ROTATION: 4, SCALE: 5 } } }
      },
      { mesh: 0, translation: [1, 2, 3] },
      { mesh: 0, translation: [99, 0, 0] }
    ],
    extensionsUsed: ["EXT_mesh_gpu_instancing", ...(mode === "meshopt" ? ["EXT_meshopt_compression"] : [])]
  };
  const input = join(root, "scene.gltf");
  await writeFile(join(root, "data.bin"), Buffer.concat(chunks));
  await writeFile(input, JSON.stringify(document));
  return { root, input, document };
}

test("one Catalog preserves shared nodes, extension TRS, shear, sparse, stride and meshopt instance views", async (t) => {
  for (const [mode, bits] of [
    ["stride", 8],
    ["sparse", 16],
    ["meshopt", 16]
  ]) {
    const source = await fixture(mode, bits),
      catalog = await readOfflineCatalog(source.input);
    t.after(() => catalog.close());
    const placements = await Array.fromAsync(catalog.placements);
    assert.equal(catalog.tasks.length, 2);
    assert.equal(catalog.placements.length, 3);
    assert.deepEqual(
      placements.map((value) => value.node),
      [1, 1, 2]
    );
    assert.deepEqual(
      placements.map((value) => value.transform.slice(12, 15)),
      [
        [10, 20, 30],
        [12.75, 23, 34],
        [11.5, 22, 33]
      ]
    );
    assert.deepEqual(
      placements[1].transform.slice(0, 12).map((value) => (value === 0 ? 0 : value)),
      [-1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0]
    );
    const compiled = await compileOfflineGeometry({
      input: source.input,
      output: join(source.root, "out"),
      catalog,
      cas: join(source.root, "cas")
    });
    assert.equal(compiled.assets.length, 1, "concrete colors do not create geometry prototypes");
    assert.equal(compiled.modelPlacements.length, 3);
    assert.equal(compiled.scene, undefined);
    assert.deepEqual(
      compiled.prototypes[0].domains.map((domain) => domain.material),
      [0, 1]
    );
    assert.equal(compiled.jobs[1].reused, true);
    assert.deepEqual(
      compiled.prototypes[0].domains.map((value) => value.sourcePrimitive),
      [0, 1]
    );
    assert.equal(compiled.packs.length, 1);
  }
});

test("snapshots authenticate geometry spans and instance source dependencies before publication", async (t) => {
  const source = await fixture(),
    catalog = await readOfflineCatalog(source.input);
  t.after(() => catalog.close());
  if (process.platform === "win32") {
    await assert.rejects(open(join(source.root, "data.bin"), "r+"), { code: "EBUSY" });
    await assert.rejects(open(source.input, "r+"), { code: "EBUSY" });
    await catalog.assertSnapshot();
    await catalog.close();
    source.document.accessors[4].count = 1;
    await writeFile(source.input, JSON.stringify(source.document));
    await assert.rejects(readOfflineCatalog(source.input), /count|cgltf_validate/i);
    return;
  }
  const binary = await open(join(source.root, "data.bin"), "r+");
  try {
    await binary.write(Buffer.from([1]), 0, 1, 0);
    await assert.rejects(catalog.assertSnapshot(catalog.tasks[0]), /dependency changed/);
    await binary.write(Buffer.from([0]), 0, 1, 0);
    const translation = source.document.accessors[3];
    const offset = source.document.bufferViews[translation.bufferView].byteOffset + translation.byteOffset;
    const changed = Buffer.alloc(4);
    changed.writeFloatLE(9);
    await binary.write(changed, 0, 4, offset);
    await assert.rejects(catalog.assertSnapshot(), /dependency changed/);
  } finally {
    await binary.close();
  }
  source.document.accessors[4].count = 1;
  await writeFile(source.input, JSON.stringify(source.document));
  await assert.rejects(readOfflineCatalog(source.input), /count|cgltf_validate/i);
});

test("custom instance columns and invalid rotation contracts fail explicitly", async () => {
  const source = await fixture();
  source.document.nodes[1].extensions.EXT_mesh_gpu_instancing.attributes._CUSTOM = 3;
  await writeFile(source.input, JSON.stringify(source.document));
  await assert.rejects(readOfflineCatalog(source.input), /custom|unsupported/i);
  delete source.document.nodes[1].extensions.EXT_mesh_gpu_instancing.attributes._CUSTOM;
  source.document.accessors[4].normalized = false;
  await writeFile(source.input, JSON.stringify(source.document));
  await assert.rejects(readOfflineCatalog(source.input), /rotation|normalization/i);
});
