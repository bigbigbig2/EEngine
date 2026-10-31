/** A bounded caller owns the key map; each waiter has independent cancellation. */
export class SharedRead<T> {
  readonly #controller = new AbortController();
  readonly #promise: Promise<T>;
  #readers = 0;
  #settled = false;
  get cancelled(): boolean {
    return this.#controller.signal.aborted;
  }

  constructor(start: (signal: AbortSignal) => Promise<T>, onSettled: () => void) {
    this.#promise = Promise.resolve()
      .then(() => start(this.#controller.signal))
      .finally(() => {
        this.#settled = true;
        onSettled();
      });
    void this.#promise.catch(() => {});
  }
  read(signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    this.#readers++;
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = () => {
        if (done) return false;
        done = true;
        signal?.removeEventListener("abort", abort);
        if (--this.#readers === 0 && !this.#settled)
          this.#controller.abort(new DOMException("Last reader cancelled", "AbortError"));
        return true;
      };
      const abort = () => {
        if (finish()) reject(signal?.reason);
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.#promise.then(
        (value) => {
          if (finish()) resolve(value);
        },
        (error) => {
          if (finish()) reject(error);
        }
      );
    });
  }
}
