import { Worker } from "node:worker_threads";

/** Browser event-name adapter around an isolated Node realm running the real
 * asset Worker entry. No analysis, codec, hashing or transfer stages are mocked. */
export class CookedDedicatedWorker {
  constructor() {
    this.inner = new Worker(new URL("./cooked-worker-host.mjs", import.meta.url));
    this.inner.on("message", (data) => {
      if (!data.transferProof) this.onmessage?.({ data });
    });
    this.inner.on("error", (error) => this.onerror?.({ message: error.message, preventDefault() {} }));
    this.inner.on("messageerror", (error) => this.onmessageerror?.(error));
  }
  postMessage(value, transfer) {
    this.inner.postMessage(value, transfer);
  }
  terminate() {
    void this.inner.terminate();
  }
}
