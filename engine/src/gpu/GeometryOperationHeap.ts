/** Indexed binary heap for live scheduling records. Updating/removing a record
 * never leaves stale tickets, and memory follows the active working set. */
export class GeometryOperationHeap<T extends object> {
  private readonly values: T[] = [];
  private readonly indices = new Map<T, number>();
  constructor(private readonly compare: (left: T, right: T) => number) {}
  get size(): number {
    return this.values.length;
  }
  peek(): T | undefined {
    return this.values[0];
  }

  has(value: T): boolean {
    return this.indices.has(value);
  }

  update(value: T): void {
    const old = this.indices.get(value);
    if (old === undefined) {
      this.indices.set(value, this.values.length);
      this.values.push(value);
      this.up(this.values.length - 1);
    } else {
      this.down(this.up(old));
    }
  }

  pop(): T | undefined {
    const first = this.peek();
    if (first !== undefined) this.delete(first);
    return first;
  }

  delete(value: T): void {
    const index = this.indices.get(value);
    if (index === undefined) return;
    this.indices.delete(value);
    const tail = this.values.pop()!;
    if (index === this.values.length) return;
    this.values[index] = tail;
    this.indices.set(tail, index);
    this.down(this.up(index));
  }

  private swap(left: number, right: number): void {
    const value = this.values[left]!;
    this.values[left] = this.values[right]!;
    this.values[right] = value;
    this.indices.set(value, right);
    this.indices.set(this.values[left]!, left);
  }
  private up(index: number): number {
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (this.compare(this.values[parent]!, this.values[index]!) <= 0) break;
      this.swap(parent, index);
      index = parent;
    }
    return index;
  }
  private down(index: number): void {
    for (;;) {
      const left = index * 2 + 1;
      if (left >= this.values.length) return;
      const right = left + 1;
      const child =
        right < this.values.length && this.compare(this.values[right]!, this.values[left]!) < 0
          ? right
          : left;
      if (this.compare(this.values[index]!, this.values[child]!) <= 0) return;
      this.swap(index, child);
      index = child;
    }
  }
}
