// Frozen receipts are a test oracle, not a legacy format runtime reader.
import { readFile, open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { readInstanceProduct } from "../../.test-dist/assets/InstanceProduct.js";
async function snapshot(root) {
  const receipt = JSON.parse(await readFile(join(root, "compiler-release.json")));
  const rows = new Map(receipt.rows.map((row) => [row.id, row]));
  async function blob(id) {
    const row = rows.get(id),
      file = await open(join(root, row.uri), "r"),
      bytes = Buffer.alloc(row.bytes);
    try {
      assert.equal((await file.read(bytes, 0, bytes.length, Number(row.offset))).bytesRead, bytes.length);
      return bytes;
    } finally {
      await file.close();
    }
  }
  const scene = JSON.parse(await blob(receipt.root.scene)),
    models = [];
  for (const id of scene.models) {
    const model = JSON.parse(await blob(id)),
      geometry = JSON.parse(await blob(model.geometry));
    models.push({ ...model, geometry: geometry.productId });
  }
  const placements = new Map();
  for (const row of receipt.rows.filter((row) => row.kind === "cell")) {
    const cell = JSON.parse(await blob(row.id));
    for (const block of cell.blocks) {
      const value = readInstanceProduct(await blob(block.blob));
      for (let i = 0; i < value.ids.length; i++) {
        assert.equal(placements.has(value.ids[i]), false);
        placements.set(value.ids[i], {
          model: models[block.model],
          flags: value.flags[i],
          matrixBits: [...new Uint32Array(value.matrices.buffer, value.matrices.byteOffset + i * 64, 16)]
        });
      }
    }
  }
  return { scene, placements };
}
const before = await snapshot(process.argv[2]),
  after = await snapshot(process.argv[3]);
assert.deepEqual(
  before.placements,
  after.placements,
  "Complete prototype/material/flag/F32 placement identity"
);
assert.equal(before.scene.material, after.scene.material);
assert.deepEqual(before.scene.images, after.scene.images);
assert.deepEqual(before.scene.source, after.scene.source);
const report = {
  placements: before.placements.size,
  images: before.scene.images.length,
  unchanged:
    "logical geometry prototypes, materials/images, source, stable IDs, flags, all matrix F32 bits including signed zero"
};
if (process.argv[4]) await writeFile(process.argv[4], JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));
