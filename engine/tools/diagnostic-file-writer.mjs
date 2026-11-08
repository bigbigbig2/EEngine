import { Worker } from "node:worker_threads";

/** Optional diagnostics never await storage on the task scheduler. A dedicated
 * worker owns synchronous file IO, leaving both the event loop and libuv's
 * shared filesystem pool available to the cooker. Only one batch is in flight.
 * The byte limit includes that batch; snapshots replace older pending samples.
 * IO/overflow errors surface from close(), without interrupting native tasks.
 * This is not the durable CAS/publication writer. */
export class DiagnosticFileWriter {
  #worker;
  #queue = [];
  #queuedBytes = 0;
  #inFlightBytes = 0;
  #snapshot;
  #ready = false;
  #busy = false;
  #closing = false;
  #settled = false;
  #failure;
  #timer;
  #deadline;
  #finished;
  #resolve;
  #reject;
  #accepted = 0;
  #written = 0;
  #rejected = 0;

  constructor({ logPath, snapshotPath, maxBufferedBytes = 8 * 1024 ** 2 }) {
    if (!Number.isSafeInteger(maxBufferedBytes) || maxBufferedBytes < 1)
      throw new RangeError("Diagnostic byte capacity must be a positive integer");
    this.maxBufferedBytes = maxBufferedBytes;
    this.snapshotPath = snapshotPath;
    this.#finished = new Promise((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    // IO may fail before close is called. Preserve its rejection for close,
    // while preventing an unhandled rejection during an unrelated native task.
    void this.#finished.catch(() => {});
    this.#worker = new Worker(new URL("./diagnostic-file-writer-worker.mjs", import.meta.url), {
      workerData: { logPath, snapshotPath }
    });
    this.#worker.on("message", (message) => {
      if (message.type === "ready") this.#ready = true;
      else if (message.type === "written") {
        this.#written += message.events;
        this.#busy = false;
        this.#inFlightBytes = 0;
      } else if (message.type === "closed") {
        this.#finish();
        return;
      }
      this.#pump();
    });
    this.#worker.on("error", (error) => this.#finish(error));
    this.#worker.on("exit", (code) => {
      if (!this.#settled) this.#finish(new Error(`Diagnostic worker exited before draining (${code})`));
    });
    this.#timer = setInterval(() => this.#pump(), 100);
    this.#timer.unref();
  }

  record(event) {
    if (this.#closing) throw new Error("Diagnostic writer is closed");
    const text = JSON.stringify(event) + "\n";
    const bytes = Buffer.byteLength(text);
    if (!this.#admit(bytes)) {
      this.#rejected++;
      return false;
    }
    this.#queue.push(text);
    this.#queuedBytes += bytes;
    this.#accepted++;
    return true;
  }

  snapshot(value) {
    if (this.#closing) throw new Error("Diagnostic writer is closed");
    if (!this.snapshotPath) throw new Error("Diagnostic snapshot path is not configured");
    const text = JSON.stringify(value, null, 2) + "\n";
    const bytes = Buffer.byteLength(text);
    if (!this.#admit(bytes - (this.#snapshot?.bytes ?? 0))) return false;
    this.#snapshot = { text, bytes };
    return true;
  }

  get status() {
    return {
      acceptedEvents: this.#accepted,
      writtenEvents: this.#written,
      rejectedEvents: this.#rejected,
      bufferedBytes: this.#queuedBytes + this.#inFlightBytes + (this.#snapshot?.bytes ?? 0),
      error: this.#failure?.message ?? null
    };
  }

  #admit(bytes) {
    if (this.#failure) return false;
    if (this.status.bufferedBytes + bytes <= this.maxBufferedBytes) return true;
    this.#failure = new Error(`Diagnostic queue exceeded ${this.maxBufferedBytes} bytes; diagnostics incomplete`);
    return false;
  }

  #pump() {
    if (!this.#ready || this.#busy || this.#settled) return;
    if (this.#queue.length || this.#snapshot) {
      const events = this.#queue;
      const snapshot = this.#snapshot;
      this.#inFlightBytes = this.#queuedBytes + (snapshot?.bytes ?? 0);
      this.#queue = [];
      this.#queuedBytes = 0;
      this.#snapshot = undefined;
      this.#busy = true;
      this.#worker.postMessage({ type: "write", events, snapshot: snapshot?.text });
    } else if (this.#closing) {
      this.#busy = true;
      this.#worker.postMessage({ type: "close" });
    }
  }

  close({ timeoutMs = 5000 } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw new RangeError("Diagnostic drain timeout must be positive");
    if (!this.#closing && !this.#settled) {
      this.#closing = true;
      this.#deadline = setTimeout(() => {
        this.#finish(new Error(`Diagnostic storage did not drain within ${timeoutMs}ms; diagnostics incomplete`));
        // Never wait for a blocked filesystem syscall to finish terminating.
        void this.#worker.terminate();
      }, timeoutMs);
      this.#pump();
    }
    this.#closing = true;
    return this.#finished;
  }

  #finish(error) {
    if (this.#settled) return;
    this.#settled = true;
    this.#failure ??= error;
    clearInterval(this.#timer);
    clearTimeout(this.#deadline);
    this.#worker.unref();
    if (this.#failure) this.#reject(this.#failure);
    else this.#resolve(this.status);
  }
}
