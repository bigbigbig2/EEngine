// Node inspection uses the same pinned production WASM, never an approximate codec.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
let pending;
export async function decodeMeshTransport(encoded, decodedBytes) {
  if (!pending)
    pending = (async () => {
      const base = new URL("../.test-dist/assets/codec/vendor/geometry-zstd/", import.meta.url);
      const manifest = JSON.parse(await readFile(new URL("source.json", base)));
      const wasm = await readFile(new URL("geometry_zstd.wasm", base));
      if (createHash("sha256").update(wasm).digest("hex") !== manifest.hashes["geometry_zstd.wasm"])
        throw new Error("Production transport WASM identity changed");
      const { default: create } = await import(new URL("geometry_zstd.js", base));
      return create({ wasmBinary: wasm });
    })().catch((error) => {
      pending = undefined;
      throw error;
    });
  if (!encoded.length || encoded.length > 524288 || !decodedBytes || decodedBytes > 524288)
    throw new Error("Transport extent exceeds capacity");
  const module = await pending,
    input = module._malloc(encoded.length),
    output = module._malloc(decodedBytes);
  try {
    if (!input || !output) throw new Error("Transport fixed heap exhausted");
    module.HEAPU8.set(encoded, input);
    if (module._geometry_mesh_zstd_decode(input, encoded.length, output, decodedBytes))
      throw new Error("Invalid mesh transport frame");
    return Buffer.from(module.HEAPU8.slice(output, output + decodedBytes));
  } finally {
    if (input) module._free(input);
    if (output) module._free(output);
  }
}
