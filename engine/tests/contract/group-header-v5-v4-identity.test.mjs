import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decodeGroupHeaderV4 } from "../../.test-dist/assets/GeometryAbiV4.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));

// V5 / OEGPACK 7 keeps the 64-byte group header (C++: `using GroupHeaderV5 = GroupHeaderV4`).
// OegPackV7.ts decodes it with decodeGroupHeaderV4; this pins that every byte maps to the
// same V5 field and that no byte of the 64 is ignored or read twice.
const V5_GROUP_HEADER = [
  ["boundsSphere", 0, "f32", 4],
  ["bboxMin", 16, "f32", 3],
  ["bboxMax", 28, "f32", 3],
  ["parentError", 40, "f32", 1],
  ["meshletCount", 44, "u16", 1],
  ["lodLevel", 46, "u8", 1],
  ["vertexFormatId", 47, "u8", 1],
  ["meshletHeaderOffset", 48, "u32", 1],
  ["triangleDataOffset", 52, "u32", 1],
  ["vertexDataOffset", 56, "u32", 1],
  ["payloadBytes", 60, "u32", 1]
];
const WIDTH = { f32: 4, u32: 4, u16: 2, u8: 1 };

test("OegPackV7 group header decode is byte-identical to the V5 group header layout", () => {
  const covered = new Uint8Array(64);
  for (const [, at, type, count] of V5_GROUP_HEADER)
    for (let i = 0; i < WIDTH[type] * count; i++) covered[at + i]++;
  assert.deepEqual([...covered], new Array(64).fill(1), "V5 group header must tile 64 bytes exactly");

  for (const offset of [0, 16, 4096]) {
    const view = new DataView(new ArrayBuffer(offset + 64));
    const expected = {};
    for (const [name, at, type, count] of V5_GROUP_HEADER) {
      const values = [];
      for (let i = 0; i < count; i++) {
        const p = offset + at + i * WIDTH[type], seed = at * 31 + i * 7 + 3;
        if (type === "f32") { view.setFloat32(p, seed + 0.25, true); values.push(Math.fround(seed + 0.25)); }
        else if (type === "u32") { view.setUint32(p, (0x9e3779b9 * seed) >>> 0, true); values.push((0x9e3779b9 * seed) >>> 0); }
        else if (type === "u16") { view.setUint16(p, (seed * 257) & 0xffff, true); values.push((seed * 257) & 0xffff); }
        else { view.setUint8(p, (seed * 13) & 0xff); values.push((seed * 13) & 0xff); }
      }
      expected[name] = count === 1 ? values[0] : values;
    }
    const decoded = decodeGroupHeaderV4(view, offset);
    assert.deepEqual(Object.keys(decoded).sort(), V5_GROUP_HEADER.map(([n]) => n).sort());
    for (const [name] of V5_GROUP_HEADER) assert.deepEqual(decoded[name], expected[name], name);
    // Flip each byte: exactly one field must change.
    for (let b = 0; b < 64; b++) {
      const copy = new DataView(view.buffer.slice(0));
      copy.setUint8(offset + b, copy.getUint8(offset + b) ^ 0x5a);
      const changed = V5_GROUP_HEADER.filter(([n]) => JSON.stringify(decodeGroupHeaderV4(copy, offset)[n]) !== JSON.stringify(decoded[n]));
      assert.equal(changed.length, 1, `byte ${b} must belong to exactly one field`);
    }
  }

  const abi = readFileSync(`${root}engine/tools/asset-core/include/eengine_asset/GeometryAbi.h`, "utf8");
  assert.match(abi, /using GroupHeaderV5 = GroupHeaderV4;/u);
  assert.match(abi, /static_assert\(sizeof\(GroupHeaderV4\) == 64u\);/u);
  const pack = readFileSync(`${root}engine/src/assets/OegPackV7.ts`, "utf8");
  assert.match(pack, /import \{ decodeGroupHeaderV4 \} from "\.\/GeometryAbiV4\.js";/u);
});
