import { parentPort } from "node:worker_threads";
import { readFile } from "node:fs/promises";
import { installWebCookWorkerEntry } from "../../.test-dist/assets/web-cook/WebCookWorkerEntry.js";
import { MemoryWebGeometryPageSpillStoreV1 } from "../../.test-dist/assets/geometry-product/WebGeometryPageSpillStoreV1.js";
import { blobFetch } from "./model-glb-fixture.mjs";
const listeners = new Set();
let ready;
parentPort.on("message", async (message) => {
  if (message.type === "blob") {
    ready = (async () => {
      const fetch = blobFetch(message.blob);
      const factory = (await import("../../src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.mjs"))
        .default;
      const wasmBinary = await readFile(
        new URL("../../src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.wasm", import.meta.url)
      );
      await installWebCookWorkerEntry({
        port: {
          postMessage: (m, t) => parentPort.postMessage(m, t),
          addEventListener: (_t, l) => listeners.add(l),
          removeEventListener: (_t, l) => listeners.delete(l)
        },
        moduleFactory: () =>
          factory({
            instantiateWasm(info, receive) {
              WebAssembly.instantiate(wasmBinary, info).then((result) => receive(result.instance));
              return {};
            }
          }),
        maxCanonicalInputBytes: 4 * 1024 * 1024,
        maxSourceWindowBytes: 4 * 1024 * 1024,
        maxDecodedProductBytes: 4 * 1024 * 1024,
        source: { fetch },
        spillStore: new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 8 * 1024 * 1024 })
      });
    })();
    return;
  }
  try {
    await ready;
    for (const listener of [...listeners]) listener({ data: message });
  } catch (error) {
    parentPort.postMessage({ type: "worker-test-error", error: String(error.stack ?? error) });
  }
});
