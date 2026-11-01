// Frozen P1 JSON locators are a test oracle only, never a runtime compatibility path.
// Usage: node ... <frozen-release-directory> <output-directory>
import { readFile, writeFile, mkdir, open } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { zstdDecompressSync, zstdCompressSync, constants } from "node:zlib";
import assert from "node:assert/strict";

const source = resolve(process.argv[2]),
  output = resolve(process.argv[3]);
await mkdir(output, { recursive: true });
const receipt = JSON.parse(await readFile(join(source, "compiler-release.json")));
const rows = receipt.rows;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const list = [],
  masks = [];
const zstd = (bytes, level = 19) =>
  zstdCompressSync(bytes, {
    params: {
      [constants.ZSTD_c_compressionLevel]: level,
      [constants.ZSTD_c_checksumFlag]: 1,
      [constants.ZSTD_c_windowLog]: 19
    }
  });
for (const row of rows.filter((row) => ["geometry", "query", "exact-alpha"].includes(row.kind))) {
  const file = await open(join(source, row.uri), "r");
  const bytes = Buffer.alloc(row.bytes);
  try {
    assert.equal((await file.read(bytes, 0, bytes.length, Number(row.offset))).bytesRead, bytes.length);
  } finally {
    await file.close();
  }
  assert.equal(hash(bytes), row.id);
  const decoded =
    bytes.length >= 4 && bytes.readUInt32LE(0) === 0xfd2fb528 ? zstdDecompressSync(bytes) : bytes;
  assert.equal(decoded.length, row.decodedBytes);
  if (row.kind === "exact-alpha") masks.push({ name: row.id, bytes: decoded });
  else {
    const path = join(output, `${row.kind}-${row.id}.bin`);
    await writeFile(path, decoded);
    list.push(path);
  }
}
// Bit patterns, not float equality: signed zero, subnormal, finite extremes,
// infinities, and distinct NaN payloads must all survive a transport kernel.
const words = Uint32Array.from(
  { length: 16384 },
  (_, i) =>
    [0, 0x80000000, 1, 0x80000001, 0x7f7fffff, 0xff7fffff, 0x7f800000, 0xff800000, 0x7fc00001, 0xffc00102][
      i % 10
    ]
);
const extreme = join(output, "extreme-f32.bin");
await writeFile(extreme, new Uint8Array(words.buffer));
list.push(extreme);
await writeFile(join(output, "geometry-files.txt"), list.join("\n") + "\n");

// Exact mask transforms include their full local headers and round-trip to R8.
// Simple local data packing; no claim of an upstream codec implementation.
const maskResults = [];
for (const sample of [
  ...masks,
  {
    name: "binary-foliage",
    bytes: Uint8Array.from({ length: 65536 }, (_, i) => ((i * 31) % 127 < 60 ? 0 : 255))
  },
  {
    name: "binary-exceptions",
    bytes: Uint8Array.from({ length: 65536 }, (_, i) => (i % 127 === 0 ? 73 : i % 8 < 3 ? 0 : 255))
  },
  { name: "gradient", bytes: Uint8Array.from({ length: 65536 }, (_, i) => (i * 13 + (i >> 8)) & 255) }
]) {
  const input = sample.bytes,
    palette = [...new Set(input)].sort((a, b) => a - b);
  const bits = Math.max(1, Math.ceil(Math.log2(palette.length)));
  const indices = new Map(palette.map((value, index) => [value, index]));
  const packed = Buffer.alloc(8 + palette.length + Math.ceil((input.length * bits) / 8));
  packed.writeUInt32LE(input.length, 0);
  packed.writeUInt16LE(palette.length, 4);
  packed[6] = bits;
  packed.set(palette, 8);
  const restored = new Uint8Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const index = indices.get(input[i]),
      bit = i * bits,
      at = 8 + palette.length + (bit >> 3);
    packed[at] |= (index << (bit & 7)) & 255;
    if ((bit & 7) + bits > 8) packed[at + 1] |= index >> (8 - (bit & 7));
  }
  for (let i = 0; i < input.length; i++) {
    const bit = i * bits,
      at = 8 + palette.length + (bit >> 3);
    restored[i] = palette[((packed[at] | ((packed[at + 1] ?? 0) << 8)) >> (bit & 7)) & ((1 << bits) - 1)];
  }
  assert.deepEqual(Buffer.from(restored), Buffer.from(input));
  const planes = Buffer.alloc(Math.ceil(input.length / 8) * 8 + 8);
  planes.writeUInt32LE(input.length);
  for (let i = 0; i < input.length; i++)
    for (let b = 0; b < 8; b++)
      planes[8 + b * Math.ceil(input.length / 8) + (i >> 3)] |= ((input[i] >> b) & 1) << (i & 7);
  // Each run is an R8 + u32 count; no implicit max-run truncation.
  const runs = [];
  for (let i = 0; i < input.length; ) {
    let end = i + 1;
    while (end < input.length && input[end] === input[i]) end++;
    const run = Buffer.alloc(5);
    run[0] = input[i];
    run.writeUInt32LE(end - i, 1);
    runs.push(run);
    i = end;
  }
  const binary = Buffer.alloc(8 + Math.ceil(input.length / 8)),
    exceptions = [];
  binary.writeUInt32LE(input.length);
  for (let i = 0; i < input.length; i++) {
    if (input[i] === 255) binary[8 + (i >> 3)] |= 1 << (i & 7);
    else if (input[i] !== 0) {
      const entry = Buffer.alloc(5);
      entry.writeUInt32LE(i);
      entry[4] = input[i];
      exceptions.push(entry);
    }
  }
  binary.writeUInt32LE(exceptions.length, 4);
  const fromPlanes = new Uint8Array(input.length),
    fromBinary = new Uint8Array(input.length);
  const fromRuns = [];
  for (let i = 0; i < input.length; i++) {
    for (let b = 0; b < 8; b++)
      fromPlanes[i] |= ((planes[8 + b * Math.ceil(input.length / 8) + (i >> 3)] >> (i & 7)) & 1) << b;
    fromBinary[i] = (binary[8 + (i >> 3)] >> (i & 7)) & 1 ? 255 : 0;
  }
  for (const entry of exceptions) fromBinary[entry.readUInt32LE(0)] = entry[4];
  for (const run of runs) for (let count = run.readUInt32LE(1); count; count--) fromRuns.push(run[0]);
  for (const restored of [fromPlanes, fromBinary, Uint8Array.from(fromRuns)])
    assert.deepEqual(Buffer.from(restored), Buffer.from(input));
  const candidates = {
    raw: Buffer.from(input),
    zstd9: zstd(input, 9),
    zstd19: zstd(input),
    palette: packed,
    paletteZstd: zstd(packed),
    bitplaneZstd: zstd(planes),
    rle: Buffer.concat(runs),
    rleZstd: zstd(Buffer.concat(runs)),
    binaryExceptionsZstd: zstd(Buffer.concat([binary, ...exceptions]))
  };
  maskResults.push({
    name: sample.name,
    decodedBytes: input.length,
    sizes: Object.fromEntries(Object.entries(candidates).map(([name, bytes]) => [name, bytes.length]))
  });
}
await writeFile(join(output, "masks.json"), JSON.stringify(maskResults, null, 2));
await writeFile(
  join(output, "baseline.json"),
  JSON.stringify({
    releaseId: receipt.root.releaseId,
    geometryFiles: list.length,
    source,
    masks: maskResults.length
  })
);
console.log(JSON.stringify({ geometryFiles: list.length, masks: maskResults.length }));
