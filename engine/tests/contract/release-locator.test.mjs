import test from "node:test";
import assert from "node:assert/strict";
import {
  writeReleaseLocators,
  readReleaseLocators,
  ReleaseLocatorPage
} from "../../.test-dist/assets/ReleaseLocator.js";
import { encodeExactMask } from "../../tools/exact-mask-transport.mjs";
import { zstdDecompressSync } from "node:zlib";

test("binary locator shares shard identity, keeps full u64 extents and rejects malformed records", () => {
  const row = {
    id: "ab" + "01".repeat(31),
    bytes: 16,
    decodedBytes: 262144,
    offset: "9007199254740993",
    objectBytes: "9007199254741025",
    uri: `shards/${"12".repeat(32)}.oepack`,
    kind: "geometry",
    kinds: ["geometry", "query"],
    priority: 1
  };
  const other = { ...row, id: "ab" + "02".repeat(31), offset: "9007199254741009" };
  const bytes = writeReleaseLocators([row, other]);
  assert.equal(bytes.length, 32 + 40 + 2 * 64);
  assert.deepEqual(readReleaseLocators(bytes, "ab"), [row, other]);
  const page = new ReleaseLocatorPage(bytes, "ab");
  assert.equal(page.retainedBytes, bytes.length + 512);
  assert.deepEqual(page.get(row.id), row);
  assert.deepEqual(page.get(other.id), other);
  assert.equal(page.get("ab" + "00".repeat(31)), undefined);
  assert.equal(page.get("ab" + "ff".repeat(31)), undefined);
  assert.throws(() => page.at(-1), /bounds/);
  assert.throws(() => page.at(2), /bounds/);
  assert.throws(() => page.get("invalid"), /hash/);
  const alias = Buffer.from(bytes);
  const immutable = new ReleaseLocatorPage(alias, "ab");
  alias.fill(0);
  assert.deepEqual(immutable.get(other.id), other, "validated bytes cannot alias mutable Buffer input");
  assert.throws(() => writeReleaseLocators([{ ...row, bytes: 2 ** 32 + 16 }]), /extent/);
  assert.throws(() => writeReleaseLocators([{ ...row, decodedBytes: -1 }]), /extent/);
  for (const at of [0, 4, 8, 12, 16, 72, 112, 116, 127, 128, 130, 131]) {
    const corrupt = bytes.slice();
    corrupt[at] ^= 128;
    assert.throws(() => readReleaseLocators(corrupt, "ab"), `corruption at ${at}`);
  }
  for (const length of [0, 31, 32, 71, bytes.length - 1])
    assert.throws(() => readReleaseLocators(bytes.subarray(0, length), "ab"));
  assert.throws(() => readReleaseLocators(new Uint8Array([...bytes, 0]), "ab"));
  assert.throws(() => readReleaseLocators(bytes, "ac"));
  assert.throws(() => writeReleaseLocators([other, row]), /locator record/);
});

test("exact mask selection is bit-exact for binary/gradient/noise/tiny owners and includes full frame cost", () => {
  let seed = 17;
  const noise = Uint8Array.from({ length: 262144 }, () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed & 255;
  });
  for (const input of [
    new Uint8Array([73]),
    new Uint8Array([0, 255, 73]),
    Uint8Array.from({ length: 65536 }, (_, i) => (i % 127 < 60 ? 0 : 255)),
    Uint8Array.from({ length: 87381 }, (_, i) => (i % 13 === 0 ? 73 : (i * 17) & 255)),
    noise
  ]) {
    const selected = encodeExactMask(input);
    assert.equal(selected.bytes.length, Math.min(...selected.candidates.map((candidate) => candidate.bytes)));
    assert.ok(selected.bytes.length <= input.length);
    assert.deepEqual(
      Buffer.from(selected.codec === "raw" ? selected.bytes : zstdDecompressSync(selected.bytes)),
      Buffer.from(input)
    );
  }
  assert.throws(() => encodeExactMask(new Uint8Array()), /capacity/);
  assert.throws(() => encodeExactMask(new Uint8Array(524289)), /capacity/);
});
