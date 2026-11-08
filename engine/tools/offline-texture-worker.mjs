import { fork } from "node:child_process";

/** Build-scoped process, one canonical image/encoder request at a time. The
 * parent bounds the worker count; no daemon, persistent service or GPU owner. */
export class OfflineTextureWorker {
  #pending;
  #failure;
  #closing = false;
  constructor(module) {
    this.child = fork(module, ["--texture-worker"], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe", "ipc"]
    });
    this.child.stdout.on("data", (bytes) => process.stdout.write(bytes));
    this.child.stderr.on("data", (bytes) => process.stderr.write(bytes));
    this.exited = new Promise((resolve) => this.child.once("exit", resolve));
    const fail = (error) => {
      this.#failure ??= error;
      this.#pending?.reject(this.#failure);
      this.#pending = undefined;
    };
    this.child.on("error", fail);
    this.child.on("exit", (code) => {
      if (!this.#closing || this.#pending) fail(new Error(`Texture worker exited unexpectedly: ${code}`));
    });
    this.child.on("message", (result) => {
      const pending = this.#pending;
      if (!pending) return fail(new Error("Texture worker returned an unowned completion"));
      this.#pending = undefined;
      if (result.ok) pending.resolve();
      else pending.reject(Object.assign(new Error(result.message), { stack: result.stack }));
    });
  }
  run(path) {
    if (this.#failure) return Promise.reject(this.#failure);
    if (this.#closing || this.#pending) return Promise.reject(new Error("Texture worker unavailable"));
    return new Promise((resolve, reject) => {
      this.#pending = { resolve, reject };
      this.child.send({ path }, (error) => {
        if (!error) return;
        this.#pending = undefined;
        this.#failure = error;
        reject(error);
      });
    });
  }
  async close() {
    this.#closing = true;
    if (this.#pending) {
      this.#pending.reject(new Error("Texture worker cancelled"));
      this.#pending = undefined;
      this.child.kill();
    } else if (this.child.connected) this.child.disconnect();
    await this.exited;
  }
}
