/** Live numeric read view. It exposes neither mutable storage nor a buffer. */
export class ReadonlyNumericView implements ArrayLike<number>, Iterable<number> {
  readonly [index: number]: number;
  readonly length: number;
  readonly #source: ArrayLike<number>;

  constructor(source: ArrayLike<number>) {
    if (source.length > 16) {
      throw new RangeError("Numeric view supports at most 16 components");
    }
    this.#source = source;
    this.length = source.length;
    Object.freeze(this);
  }

  static {
    // Shared accessors avoid allocating 16 closures per spatial object.
    for (let index = 0; index < 16; index++) {
      Object.defineProperty(this.prototype, index, {
        get(this: ReadonlyNumericView) {
          return this.#source[index];
        }
      });
    }
  }

  *[Symbol.iterator](): IterableIterator<number> {
    for (let index = 0; index < this.length; index++) {
      yield this.#source[index]!;
    }
  }
}
