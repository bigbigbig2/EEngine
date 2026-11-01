// Experimental WASI adapter for the pinned upstream complete C API. Not shipped.
import { WASI } from "node:wasi";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";

export async function basisCandidateWasm(path) {
  const started = performance.now(),
    bytes = await readFile(path);
  const wasi = new WASI({ version: "preview1", args: [], env: {}, returnOnExit: true });
  const compiled = await WebAssembly.compile(bytes);
  const instance = await WebAssembly.instantiate(compiled, { wasi_snapshot_preview1: wasi.wasiImport });
  if (instance.exports._start) wasi.start(instance);
  else wasi.initialize(instance);
  const api = instance.exports;
  api.bt_init();
  const coldMs = performance.now() - started;
  return {
    moduleBytes: bytes.length,
    coldMs,
    decode(input, width, height, format) {
      const started = performance.now();
      const formats = { BC7: [6, 16], BC5: [5, 16], BC4: [4, 8] };
      const [target, blockBytes] = formats[format];
      const count = Math.ceil(width / 4) * Math.ceil(height / 4);
      const source = api.bt_alloc(BigInt(input.length)),
        output = api.bt_alloc(BigInt(count * blockBytes));
      if (!source || !output) throw new Error("Candidate WASM allocation failed");
      let handle = 0n;
      try {
        new Uint8Array(api.memory.buffer).set(input, Number(source));
        handle = api.bt_ktx2_open(source, input.length);
        if (!handle || !api.bt_ktx2_start_transcoding(handle)) throw new Error("Candidate KTX2 rejected");
        assert.equal(api.bt_ktx2_get_width(handle), width);
        assert.equal(api.bt_ktx2_get_height(handle), height);
        if (!api.bt_ktx2_transcode_image_level(handle, 0, 0, 0, output, count, target, 0, 0, 0, -1, -1, 0n))
          throw new Error("Candidate cannot recover the required BC target");
        return {
          bytes: new Uint8Array(api.memory.buffer).slice(Number(output), Number(output) + count * blockBytes),
          ms: performance.now() - started,
          heapBytes: api.memory.buffer.byteLength
        };
      } finally {
        if (handle) api.bt_ktx2_close(handle);
        api.bt_free(source);
        api.bt_free(output);
      }
    }
  };
}
