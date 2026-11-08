import type { GeometryRowEdit } from "./GeometrySceneDelta.js";

/** Scene publication's CPU columns. Capacity growth copies once; an ordinary
 * delta journals only overwritten records and tail moves. Submission abort
 * restores authoring columns along with the GPU instance transaction. */
export class GeometryPublicationColumns {
  private capacity = 0;
  private count = 0;
  private current = allocate(0);
  private pending = false;
  private retained = new Int32Array(0);
  get hasCandidate(): boolean {
    return this.pending;
  }
  evidence() {
    return {
      count: this.count,
      capacity: this.capacity,
      bytes: NAMES.reduce((sum, name) => sum + this.current[name].byteLength, 0),
      pending: this.pending
    };
  }
  clear(): void {
    if (this.pending) throw new Error("Cannot clear CPU columns during publication");
    this.current = allocate(0);
    this.retained = new Int32Array(0);
    this.capacity = this.count = 0;
  }

  /** Full array entry is for independent callers. The scene producer uses the
   * sparse journal directly; unchanged rows are represented by identity. */
  begin(count: number, retained: Int32Array, changed: Uint8Array) {
    if (retained.length !== count || changed.length !== count)
      throw new Error("Geometry CPU column delta domain mismatch");
    const seen = new Set<number>();
    const edits: GeometryRowEdit[] = [];
    for (let index = 0; index < count; index++) {
      const old = retained[index]!;
      if (old < -1 || old >= this.count || (old >= 0 && seen.has(old)) || (!changed[index] && old < 0))
        throw new Error("Geometry CPU columns require unique retained rows and initialized new rows");
      if (old >= 0) seen.add(old);
      if (changed[index] || old !== index)
        edits.push({ index, previous: old, changed: changed[index] !== 0 });
    }
    const removed: number[] = [];
    for (let index = 0; index < this.count; index++) if (!seen.has(index)) removed.push(index);
    return this.beginDelta(count, edits, Uint32Array.from(removed));
  }

  /** Complete edit/removal domain, validated in O(edits + removals). Every
   * unspecified destination retains its identical old ordinal. */
  beginDelta(count: number, edits: readonly GeometryRowEdit[], removed: Uint32Array) {
    if (this.pending) throw new Error("Geometry CPU columns already belong to a publication");
    if (!Number.isSafeInteger(count) || count < 0 || count >= 0xffffffff)
      throw new RangeError("Geometry CPU column count must be a representable u32");
    const destinations = new Set<number>();
    const sources = new Set<number>();
    const removals = new Set(removed);
    if (removals.size !== removed.length) throw new Error("Geometry CPU removal ordinals must be unique");
    let added = 0;
    for (const { index, previous, changed } of edits) {
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= count ||
        destinations.has(index) ||
        !Number.isInteger(previous) ||
        previous < -1 ||
        previous >= this.count ||
        (previous < 0 && !changed) ||
        (previous >= 0 && (sources.has(previous) || removals.has(previous)))
      )
        throw new Error("Geometry CPU columns require unique retained rows and initialized new rows");
      destinations.add(index);
      if (previous < 0) added++;
      else sources.add(previous);
    }
    for (const { index, previous } of edits) {
      if (previous >= 0 && previous !== index && previous < count && !destinations.has(previous))
        throw new Error("Geometry CPU moved source collides with an unchanged row");
    }
    for (const index of removed) {
      if (index >= this.count || (index < count && !destinations.has(index)))
        throw new Error("Geometry CPU removal domain is incomplete");
    }
    if (count - added !== this.count - removed.length || count - this.count > added)
      throw new Error("Geometry CPU edit domain does not preserve complete row coverage");
    // New tail destinations cannot be implicit identity rows. Cardinality alone
    // does not prove this when a removed middle row is replaced by a new tail.
    for (let index = this.count; index < count; index++) {
      if (!destinations.has(index)) throw new Error("Geometry CPU new rows require initialization");
    }
    const old = this.current;
    const grows = count > this.capacity;
    const capacity = grows ? Math.max(count, 64, Math.ceil(this.capacity * 1.5)) : this.capacity;
    const next = grows ? allocate(capacity) : old;
    if (grows) for (const name of NAMES) next[name].set(old[name]);
    if (capacity > this.retained.length) {
      this.retained = Int32Array.from({ length: capacity }, (_, index) => index);
    }
    const retained = this.retained.subarray(0, count);
    const undoIndices = grows
      ? []
      : edits.filter((edit) => edit.index < this.count).map((edit) => edit.index);
    const undo = allocate(undoIndices.length);
    const moves = allocate(edits.length);
    const copy = (destination: Columns, at: number, source: Columns, from: number) => {
      for (const name of NAMES) {
        const stride = STRIDES[name];
        destination[name].set(source[name].subarray(from * stride, (from + 1) * stride), at * stride);
      }
    };
    for (let index = 0; index < undoIndices.length; index++) copy(undo, index, old, undoIndices[index]!);
    for (let ordinal = 0; ordinal < edits.length; ordinal++) {
      const edit = edits[ordinal]!;
      if (!edit.changed) copy(moves, ordinal, old, edit.previous);
    }
    for (let ordinal = 0; ordinal < edits.length; ordinal++) {
      const edit = edits[ordinal]!;
      retained[edit.index] = edit.previous;
      if (!edit.changed) copy(next, edit.index, moves, ordinal);
    }
    this.pending = true;
    let closed = false;
    const close = () => {
      for (const edit of edits) retained[edit.index] = edit.index;
      this.pending = false;
      closed = true;
    };
    const columns = {
      geometryIndices: next.geometryIndices.subarray(0, count),
      geometryProfileIndices: next.geometryProfileIndices.subarray(0, count),
      productTableSlots: next.productTableSlots.subarray(0, count),
      productGenerations: next.productGenerations.subarray(0, count),
      instanceMaterials: next.instanceMaterials.subarray(0, count),
      currentTransforms: next.currentTransforms.subarray(0, count * 16),
      flags: next.flags.subarray(0, count),
      boundsSpheres: next.boundsSpheres.subarray(0, count * 4),
      boundsMin: next.boundsMin.subarray(0, count * 3),
      boundsMax: next.boundsMax.subarray(0, count * 3)
    };
    return {
      columns,
      retained,
      commit: () => {
        if (closed) throw new Error("Geometry CPU column publication was already closed");
        this.current = next;
        this.capacity = capacity;
        this.count = count;
        close();
      },
      abort: () => {
        if (closed) return;
        for (let index = 0; index < undoIndices.length; index++) copy(old, undoIndices[index]!, undo, index);
        close();
      }
    };
  }
}

const STRIDES = {
  geometryIndices: 1,
  geometryProfileIndices: 1,
  productTableSlots: 1,
  productGenerations: 1,
  instanceMaterials: 1,
  currentTransforms: 16,
  flags: 1,
  boundsSpheres: 4,
  boundsMin: 3,
  boundsMax: 3
} as const;
const NAMES = Object.keys(STRIDES) as (keyof typeof STRIDES)[];
function allocate(capacity: number) {
  return {
    geometryIndices: new Uint32Array(capacity),
    geometryProfileIndices: new Uint32Array(capacity),
    productTableSlots: new Uint32Array(capacity),
    productGenerations: new Uint32Array(capacity),
    instanceMaterials: new Uint32Array(capacity),
    currentTransforms: new Float32Array(capacity * 16),
    flags: new Uint32Array(capacity),
    boundsSpheres: new Float32Array(capacity * 4),
    boundsMin: new Float32Array(capacity * 3),
    boundsMax: new Float32Array(capacity * 3)
  };
}
type Columns = ReturnType<typeof allocate>;
