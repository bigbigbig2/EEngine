import { spawn } from "node:child_process";

/** Shared process-commit ledger across import/LOD and assembly stages. Idle
 * retained heaps remain charged until their child actually exits. */
export class NativeCookerMemory {
  records = new Set();
  listeners = new Set();
  constructor(bytes) {
    this.bytes = bytes;
  }
  changed() {
    for (const listener of this.listeners) listener();
  }
}

/** Build-scoped native sessions. Admission counts active commit reservations
 * AND the measured idle processes. A large task no longer charges its maximum
 * to every small sibling. Idle high-water heaps may retire before replacement. */
export class NativeCookerPool {
  #workers = new Set();
  #waiters = [];
  #closed = false;
  #draining = new Set();

  constructor(executable, capacity, signal, memoryBudget, memory = new NativeCookerMemory(memoryBudget)) {
    if (
      !Number.isSafeInteger(capacity) ||
      capacity < 1 ||
      !Number.isSafeInteger(memoryBudget) ||
      memoryBudget < 1
    ) {
      throw new RangeError("Native cooker capacity/memory budget must be positive integers");
    }
    signal?.throwIfAborted();
    this.executable = executable;
    this.capacity = capacity;
    this.memoryBudget = memoryBudget;
    this.memory = memory;
    this.wake = () => this.#pump();
    memory.listeners.add(this.wake);
    this.signal = signal;
    this.abort = () => {
      void this.close(signal.reason);
    };
    signal?.addEventListener("abort", this.abort, { once: true });
  }

  async acquire(bytes) {
    this.signal?.throwIfAborted();
    if (this.#closed) throw new Error("Native cooker pool is closed");
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > this.memoryBudget)
      throw new RangeError("Native task commit reservation exceeds pool budget");
    const record = await new Promise((resolve, reject) => {
      this.#waiters.push({ bytes, resolve, reject });
      this.#pump();
    });
    let released = false,
      idleBytes;
    return {
      get reservedBytes() { return record.bytes; },
      run: async (args) => {
        if (released) throw new Error("Native task lease was released");
        const limit = args.indexOf("--memory-limit");
        // The reused process owns parsed source/cache/allocator commit before
        // this task starts. Its actual reservation includes that retained heap.
        // The task estimate is additional allowance, not a new process ceiling.
        const command = limit < 0 ? args : args.with(limit + 1, String(record.bytes));
        const result = await record.worker.run(command);
        if (args[0] === "release") {
          const retained = JSON.parse(result).retainedBytes;
          if (!Number.isSafeInteger(retained) || retained < 1 || retained > record.bytes)
            throw new Error("Native idle commit receipt exceeds its reservation");
          idleBytes = retained;
        }
        return result;
      },
      release: () => {
        if (released) return;
        released = true;
        if (this.#closed) return;
        record.busy = false;
        if (record.worker.failed || idleBytes === undefined) {
          this.#retire(
            record,
            record.worker.failed ?? new Error("Native task omitted its idle commit receipt")
          );
        } else {
          record.bytes = idleBytes;
        }
        this.#pump();
        this.memory.changed();
      }
    };
  }

  #pump() {
    if (this.#closed) return;
    while (this.#waiters.length) {
      const request = this.#waiters[0];
      const used = [...this.memory.records].reduce((sum, record) => sum + record.bytes, 0);
      const idle = [...this.#workers].filter((record) => !record.busy && !record.closing);
      // A task's allowance is added to the retained heap by acquire/run. A
      // smaller next task therefore does not lower the process ceiling and is
      // safe to reuse whenever the combined reservation fits the shared budget.
      const reusable = idle
        .filter(
          (record) =>
            used + request.bytes <= this.memory.bytes
        )
        .sort((a, b) => b.bytes - a.bytes)[0];
      if (reusable) {
        reusable.busy = true;
        reusable.bytes += request.bytes;
        this.#waiters.shift().resolve(reusable);
        continue;
      }
      if (this.#workers.size < this.capacity && used + request.bytes <= this.memory.bytes) {
        const record = {
          worker: new NativeCookerSession(this.executable),
          bytes: request.bytes,
          busy: true,
          closing: false
        };
        record.retire = (reason) => this.#retire(record, reason);
        this.#workers.add(record);
        this.memory.records.add(record);
        this.#waiters.shift().resolve(record);
        continue;
      }
      const reclaimable = [...this.memory.records].filter((record) => !record.busy && !record.closing);
      if (reclaimable.length) {
        reclaimable.sort((a, b) => b.bytes - a.bytes);
        reclaimable[0].retire();
      }
      break;
    }
  }

  #retire(record, reason) {
    if (record.closing) return;
    record.closing = true;
    // Its memory stays charged until the actual child exit, including overlap
    // with a process created for a different available slot.
    const retirement = record.worker.close(reason).finally(() => {
      this.#workers.delete(record);
      this.memory.records.delete(record);
      this.#draining.delete(retirement);
      this.#pump();
      this.memory.changed();
    });
    this.#draining.add(retirement);
    void retirement.catch((error) => {
      void this.close(error);
    });
  }

  async close(reason) {
    if (this.#closed) return this.drained;
    this.#closed = true;
    this.memory.listeners.delete(this.wake);
    this.signal?.removeEventListener("abort", this.abort);
    for (const waiter of this.#waiters.splice(0)) waiter.reject(reason ?? new Error("Native pool closed"));
    this.drained = Promise.all(
      [...this.#workers].map(async (record) => {
        await record.worker.close(reason);
        this.memory.records.delete(record);
        this.memory.changed();
      })
    );
    return this.drained;
  }
}

class NativeCookerSession {
  #pending;
  #bytes = Buffer.alloc(0);
  #failure;
  #stderr = "";

  get failed() {
    return this.#failure;
  }

  constructor(executable) {
    this.child = spawn(executable, ["--worker"], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.closed = new Promise((resolve) => this.child.once("close", resolve));
    this.child.stderr.on("data", (bytes) => {
      this.#stderr = (this.#stderr + bytes).slice(-65536);
    });
    this.child.on("error", (error) => this.#fail(error));
    this.child.stdin.on("error", (error) => this.#fail(error));
    this.child.stdout.on("error", (error) => this.#fail(error));
    this.child.stderr.on("error", (error) => this.#fail(error));
    this.child.on("close", (code) => this.#fail(new Error(`Native worker exited ${code}: ${this.#stderr}`)));
    this.child.stdout.on("data", (bytes) => {
      this.#bytes = Buffer.concat([this.#bytes, bytes]);
      if (this.#bytes.length > 64 * 1024 ** 2 + 8) {
        this.#fail(new Error("Native worker response exceeds capacity"));
        this.child.kill();
        return;
      }
      if (this.#bytes.length < 8) return;
      const code = this.#bytes.readUInt32LE(0),
        length = this.#bytes.readUInt32LE(4);
      if (length > 64 * 1024 ** 2) {
        this.#fail(new Error("Native worker declared an oversized response"));
        this.child.kill();
        return;
      }
      if (this.#bytes.length < length + 8) return;
      const pending = this.#pending;
      if (!pending || this.#bytes.length !== length + 8) {
        this.#fail(new Error("Native worker response framing mismatch"));
        this.child.kill();
        return;
      }
      const text = this.#bytes.toString("utf8", 8);
      this.#bytes = Buffer.alloc(0);
      this.#pending = undefined;
      if (code) pending.reject(new Error(`Native command failed: ${this.#stderr}`));
      else pending.resolve(text);
    });
  }

  #fail(error) {
    this.#failure ??= error;
    this.#pending?.reject(error);
    this.#pending = undefined;
  }

  async run(args) {
    if (this.#failure) throw this.#failure;
    if (this.#pending) throw new Error("Native session already owns a task");
    if (args.length < 1 || args.length > 128) throw new Error("Native argv capacity exceeded");
    const values = args.map((value) => Buffer.from(String(value)));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(values.length);
    const pieces = [header];
    for (const bytes of values) {
      if (bytes.length > 1048576 || bytes.includes(0)) throw new Error("Invalid native argument");
      const length = Buffer.alloc(4);
      length.writeUInt32LE(bytes.length);
      pieces.push(length, bytes);
    }
    const response = new Promise((resolve, reject) => {
      this.#pending = { resolve, reject };
    });
    // A broken pipe may reject the response before the write callback settles.
    // Observe immediately while keeping the original failure visible to callers.
    void response.catch(() => undefined);
    // Metadata requests are small; respect pipe backpressure independently of
    // native memory/task credits. Response rejection remains observed on failure.
    try {
      await new Promise((resolve, reject) => {
        this.child.stdin.write(Buffer.concat(pieces), (error) => (error ? reject(error) : resolve()));
      });
    } catch (error) {
      this.#fail(error);
    }
    return response;
  }

  async close(reason) {
    if (reason) {
      this.#fail(reason);
      this.child.kill();
    } else {
      this.child.stdin.end();
    }
    await this.closed;
  }
}
