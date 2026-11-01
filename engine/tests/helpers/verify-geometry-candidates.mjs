import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const root = resolve(".local/p2-research");
const { default: create } = await import(pathToFileURL(resolve(root, "geometry_candidate.mjs")));
const started = performance.now(),
  module = await create();
const coldMs = performance.now() - started;
const results = [];
for (const list of process.argv.slice(2)) {
  let count = 0,
    decodedBytes = 0,
    decodeMs = 0;
  for (const path of (await readFile(list, "utf8")).trim().split(/\r?\n/)) {
    const raw = await readFile(path);
    for (const codec of ["mesh4", "mesh16", "nv"]) {
      const encoded = await readFile(path + "." + codec);
      const stride = codec === "mesh16" ? 16 : 4;
      const size = Math.ceil(raw.length / stride) * stride;
      const input = module._malloc(encoded.length + 1),
        output = module._malloc(size);
      assert.ok(input && output);
      try {
        module.HEAPU8.set(encoded, input);
        const decode = (bytes, decoded = size) =>
          codec === "nv"
            ? module._candidate_nv_decode(input, bytes, output, decoded)
            : module._candidate_mesh_decode(input, bytes, output, decoded, stride);
        const start = performance.now();
        assert.equal(decode(encoded.length), 0, `${codec} valid frame`);
        decodeMs += performance.now() - start;
        assert.deepEqual(Buffer.from(module.HEAPU8.subarray(output, output + raw.length)), raw);
        for (let i = raw.length; i < size; i++) assert.equal(module.HEAPU8[output + i], 0);
        assert.notEqual(decode(0), 0);
        assert.notEqual(decode(encoded.length - 1), 0, `${codec} truncated`);
        assert.notEqual(decode(encoded.length + 1), 0, `${codec} trailing`);
        assert.notEqual(decode(encoded.length, 524289), 0, `${codec} decode capacity`);
        if (codec !== "nv") {
          module.HEAPU8[input] ^= 0xff;
          assert.notEqual(decode(encoded.length), 0, "invalid mesh header");
        } else if (encoded.length >= 8) {
          module.HEAPU8.fill(0xff, input, input + 4);
          assert.notEqual(decode(encoded.length), 0, "invalid arithmetic extent");
        }
      } finally {
        module._free(input);
        module._free(output);
      }
      count++;
      decodedBytes += raw.length;
    }
  }
  results.push({ list, count, decodedBytes, decodeMs });
}
const report = {
  coldMs,
  moduleBytes: (await readFile(resolve(root, "geometry_candidate.wasm"))).length,
  heapBytes: module.HEAPU8.length,
  results
};
await writeFile(resolve(root, "geometry-wasm-results.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));
