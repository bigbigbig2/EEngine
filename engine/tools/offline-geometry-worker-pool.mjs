import { Worker } from "node:worker_threads";
import os from "node:os";
import { mapOfflineWork } from "./offline-work.mjs";
import { readReleaseExtent } from "./offline-release-reader.mjs";

export function offlineWorkerCount(value = process.env.EENGINE_OFFLINE_WORKERS) {
  const count =
    value === undefined ? Math.min(13, Math.max(1, Math.round(os.cpus().length * 0.8))) : Number(value);
  if (!Number.isInteger(count) || count < 1 || count > 13)
    throw new Error("Invalid offline CPU worker count");
  return count;
}

/** Independent product ownership keeps leaf coverage local to one worker. */
export async function runGeometryWorkers(
  directory,
  rows,
  { workers, mode = "verify", signal, onProgress } = {}
) {
  signal?.throwIfAborted();
  const count = offlineWorkerCount(workers),
    products = rows.filter((row) => row.kind === "geometry-product");
  const entries = new Map(rows.map((row) => [row.id, row])),
    pool = [],
    idle = [];
  let completed = 0,
    primaryError;
  try {
    for (let i = 0; i < Math.min(count, products.length); i++) {
      const worker = new Worker(new URL("./offline-geometry-verify-worker.mjs", import.meta.url), {
        resourceLimits: { maxOldGenerationSizeMb: 512 }
      });
      const slot = { worker, busy: null, fatal: null, intentional: false };
      pool.push(slot);
      idle.push(slot);
      worker.on("error", (error) => {
        slot.fatal = error;
        slot.busy?.reject(error);
      });
      worker.on("exit", (code) => {
        if (!slot.intentional) {
          const error = slot.fatal ?? new Error(`Geometry worker exited unexpectedly: ${code}`);
          slot.fatal = error;
          slot.busy?.reject(error);
        }
      });
      worker.on("message", (message) => {
        const busy = slot.busy;
        if (!busy) return;
        if (message.type === "result") busy.resolve(message.result);
        else if (message.type === "failure") {
          const error = new Error(message.message);
          error.stack = message.stack;
          busy.reject(error);
        } else if (message.type === "progress") {
          try {
            onProgress?.({
              phase: `${mode}-geometry`,
              productsCompleted: completed,
              productsTotal: products.length,
              worker: worker.threadId,
              product: busy.product,
              ...message.progress
            });
          } catch (error) {
            busy.reject(error);
          }
        }
      });
    }
    return await mapOfflineWork(
      products,
      Math.max(1, pool.length),
      async (row, index, workSignal) => {
        const slot = idle.pop();
        try {
          if (slot.fatal) throw slot.fatal;
          const product = JSON.parse(
            new TextDecoder().decode(await readReleaseExtent(directory, row, 8 * 1024 ** 2, workSignal))
          );
          const ids = new Set([
            product.metadata,
            ...product.pages.flatMap((page) => [page.geometry, page.query]),
            ...(product.meshSdf ?? [])
          ]);
          const records = [...ids].map((id) => {
            const value = entries.get(id);
            if (!value) throw new Error("Missing geometry worker dependency");
            return value;
          });
          workSignal.throwIfAborted();
          const result = await new Promise((resolve, reject) => {
            const abort = () => reject(workSignal.reason ?? new Error("Geometry worker cancelled"));
            slot.busy = {
              resolve: (value) => {
                workSignal.removeEventListener("abort", abort);
                resolve(value);
              },
              reject: (error) => {
                workSignal.removeEventListener("abort", abort);
                reject(error);
              },
              product: product.productId
            };
            workSignal.addEventListener("abort", abort, { once: true });
            if (slot.fatal) {
              slot.busy.reject(slot.fatal);
              return;
            }
            onProgress?.({
              phase: `${mode}-geometry`,
              stage: "start",
              worker: slot.worker.threadId,
              workers: pool.length,
              activeWorkers: pool.filter((s) => s.busy).length,
              product: product.productId,
              productsCompleted: completed,
              productsTotal: products.length
            });
            slot.worker.postMessage({ directory, product, records, mode });
          });
          completed++;
          onProgress?.({
            phase: `${mode}-geometry`,
            stage: "complete",
            productsCompleted: completed,
            productsTotal: products.length,
            workers: pool.length,
            worker: slot.worker.threadId
          });
          return mode === "verify" ? { ...result, geometryBlobId: row.id } : result;
        } finally {
          slot.busy = null;
          idle.push(slot);
        }
      },
      signal
    );
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    const stopped = await Promise.allSettled(
      pool.map((slot) => {
        slot.intentional = true;
        if (slot.fatal) return Promise.resolve();
        // A decoder can still have WASM compilation/async IO unwinding after
        // publishing its result. Close its mailbox and let the isolate drain;
        // forced Worker.terminate() interrupts that lifecycle on Windows V8.
        return new Promise((accept, reject) => {
          slot.worker.once("exit", (code) => code === 0 ? accept() : reject(new Error(`Geometry worker close failed: ${code}`)));
          slot.worker.once("error", reject);
          slot.worker.postMessage({ type: "close" });
        });
      })
    );
    const errors = stopped.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (errors.length)
      throw new AggregateError(
        primaryError ? [primaryError, ...errors] : errors,
        "Could not drain all geometry workers"
      );
  }
}
