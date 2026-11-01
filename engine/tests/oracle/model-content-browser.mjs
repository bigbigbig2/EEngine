import { modelGlbFixture } from "../helpers/model-glb-fixture.mjs";
import { loadModel } from "../../.test-dist/loaders/loadModel.js";
import { createWebCookWorker } from "../../.test-dist/assets/web-cook/WebCookWorkerFactory.js";
import { OpfsWebGeometryPageSpillStoreV1 } from "../../.test-dist/assets/geometry-product/WebGeometryPageSpillStoreV1.js";

function check(value, message) {
  if (!value) throw new Error(message);
}

/** Actual browser Dedicated Worker/WASM + OPFS lifetime, not Renderer qualification. */
export async function runModelContentBrowser() {
  const { blob } = modelGlbFixture((doc) => {
    doc.images = [{ uri: "placeholder" }];
  });
  const root = await navigator.storage.getDirectory();
  const store = new OpfsWebGeometryPageSpillStoreV1({
    directory: root,
    namespace: `model-oracle-${crypto.randomUUID()}`,
    maxBytes: 16 * 1024 * 1024
  });
  let created = 0,
    terminated = 0;
  const options = {
    store,
    createWorker: () => {
      created++;
      const worker = new Worker(
        new URL("../../.test-dist/assets/web-cook/WebCookWorkerEntrypoint.js", import.meta.url),
        { type: "module" }
      );
      const terminate = worker.terminate.bind(worker);
      worker.terminate = () => {
        terminated++;
        terminate();
      };
      return createWebCookWorker({
        wasmModuleUrl: new URL(
          "../../.test-dist/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.mjs",
          import.meta.url
        ),
        wasmBinaryUrl: new URL(
          "../../.test-dist/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.wasm",
          import.meta.url
        ),
        maxCanonicalInputBytes: 4 * 1024 * 1024,
        maxSourceWindowBytes: 4 * 1024 * 1024,
        maxDecodedProductBytes: 4 * 1024 * 1024,
        createWorker: () => worker
      });
    },
    cook: {
      initialOutputPageCredits: 2,
      budgets: {
        maxConcurrentWorkers: 1,
        maxSourceBytes: 4 * 1024 * 1024,
        maxWasmBytes: 4 * 1024 * 1024,
        maxOutputBytes: 4 * 1024 * 1024,
        maxQueuedEvents: 64
      }
    }
  };
  let asset, one, two, a, b;
  try {
    asset = await loadModel(blob, options);
    a = asset.instantiate();
    b = asset.instantiate();
    one = asset.acquireGeometry();
    two = asset.acquireGeometry();
    const r1 = (await one.revisions()[Symbol.asyncIterator]().next()).value;
    const r2 = (await two.revisions()[Symbol.asyncIterator]().next()).value;
    const [p1, p2] = await Promise.all([r1.readPage(0), r2.readPage(0)]);
    check(p1.bytes !== p2.bytes, "Page hand-offs alias");
    structuredClone(p1.bytes, { transfer: [p1.bytes] });
    const pageBytes = new DataView(r2.descriptor.pageRecords.buffer).getUint32(24, true);
    check(p1.bytes.byteLength === 0 && p2.bytes.byteLength === pageBytes, "Transfer broke another lease");
    one.release();
    one = undefined;
    await two.settled;
    check(created === terminated, "Settled worker did not retire after artifact hand-off");
    check((await r2.readPage(0)).bytes.byteLength === pageBytes, "OPFS reread after worker termination failed");
    const image = await asset.readImageSource(0);
    check(new Uint8Array(image.bytes).join(",") === "1,2,3,4", "Authored image disappeared with session");
    const counts = [];
    a.forEachPrimitive((_g, _m, w) => counts.push(w[12]));
    check(counts.join(",") === "10,13", "Instancing multiplicity or composition lost");
    check(a.nodeHandleCount === 0 && a.children.length === 0, "Model expanded a proxy hierarchy");
    asset.release();
    two.release();
    two = undefined;
    check(store.evidence().currentBytes > 0, "Instance references failed to keep content alive");
    a.dispose();
    a = undefined;
    b.dispose();
    b = undefined;
    await asset.released;
    const evidence = store.evidence();
    check(evidence.currentBytes === 0 && evidence.ownerCount === 0, "OPFS artifacts leaked");
    const early = await loadModel(blob, {
      ...options,
      store: new OpfsWebGeometryPageSpillStoreV1({
        directory: root,
        namespace: `model-cancel-${crypto.randomUUID()}`,
        maxBytes: 16 * 1024 * 1024
      })
    });
    early.release();
    await early.released;
    check(created === terminated, "Last-reference cancellation stranded worker");
    return {
      verdict: "passed",
      createdWorkers: created,
      terminatedWorkers: terminated,
      store: evidence,
      limitations: ["CPU/source closure only; ModelInstance GPU publication intentionally remains U3"]
    };
  } finally {
    one?.release();
    two?.release();
    a?.dispose();
    b?.dispose();
    asset?.release();
    if (asset) await asset.released;
  }
}
