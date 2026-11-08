import { ChangeSignal } from "../core/Signal.js";
import type { ModelAsset } from "../assets/ModelAsset.js";
import {
  RENDER_SOURCE_DEFAULT_FLAGS,
  validatePlacementFlags,
  validatePlacementMatrix,
  type RenderSource,
  type RenderSourceChanges,
  type RenderSourceRecords,
  type RenderSourceSnapshot
} from "./RenderSource.js";

const ABSENT = 0xffffffff;

interface Change {
  readonly revision: number;
  readonly ids: Float64Array;
}

/** Static model placements in Scene space, without Nodes or draw-batch ownership.
 * Bulk mutations validate the entire batch before modifying truth. Input arrays
 * may be reused immediately. Retains one model handle until dispose(). */
export class InstanceSet implements RenderSource {
  readonly onChanged = new ChangeSignal();
  readonly #model: ModelAsset;
  readonly #maximum: number;
  readonly #historyCapacity: number;
  #capacity = 0;
  #count = 0;
  #slotCount = 0;
  #revision = 0;
  #generation = 1;
  #disposed = false;
  #transforms = new Float32Array(0);
  #flags = new Uint32Array(0);
  #denseSlots = new Uint32Array(0);
  #slotDense = new Uint32Array(0);
  #slotGenerations = new Uint32Array(0);
  #freeSlots: number[] = [];
  #history: (Change | undefined)[] = [];
  #historyHead = 0;
  #historyIds = 0;
  #historyFloor = 0;

  constructor(model: ModelAsset, options: { maxInstances?: number; historyCapacity?: number } = {}) {
    const maximum = options.maxInstances ?? 1_048_576;
    const historyCapacity = options.historyCapacity ?? 65_536;
    if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum >= ABSENT) {
      throw new RangeError("InstanceSet maxInstances must be a positive u32 capacity");
    }
    if (!Number.isSafeInteger(historyCapacity) || historyCapacity < 1) {
      throw new RangeError("InstanceSet historyCapacity must be positive");
    }
    this.#maximum = maximum;
    this.#historyCapacity = historyCapacity;
    this.#model = model.acquire();
  }

  get count(): number {
    return this.#count;
  }
  get revision(): number {
    return this.#revision;
  }
  get generation(): number {
    return this.#generation;
  }
  get disposed(): boolean {
    return this.#disposed;
  }

  addMany(transforms: Float32Array, flags?: Uint32Array): Float64Array {
    this.assertAlive();
    const count = transforms.length / 16;
    if (!Number.isInteger(count) || (flags && flags.length !== count)) {
      throw new RangeError("InstanceSet addMany requires complete matrix/flag columns");
    }
    if (this.#count + count > this.#maximum) {
      throw new RangeError("InstanceSet capacity exceeded");
    }
    const newSlots = Math.max(0, count - this.#freeSlots.length);
    if (this.#slotCount + newSlots > this.#maximum) {
      throw new RangeError("InstanceSet identity capacity exhausted");
    }
    for (let i = 0; i < count; i++) {
      validatePlacementMatrix(transforms, i * 16);
      if (flags) {
        validatePlacementFlags(flags[i]!);
      }
    }
    if (!count) {
      return new Float64Array(0);
    }
    this.assertRevision();
    const ids = new Float64Array(count);
    this.grow(Math.max(this.#count + count, this.#slotCount + newSlots));
    for (let i = 0; i < count; i++) {
      const slot = this.#freeSlots.pop() ?? this.#slotCount++;
      if (this.#slotGenerations[slot] === 0) {
        this.#slotGenerations[slot] = 1;
      }
      const dense = this.#count++;
      this.#slotDense[slot] = dense;
      this.#denseSlots[dense] = slot;
      this.#transforms.set(transforms.subarray(i * 16, i * 16 + 16), dense * 16);
      this.#flags[dense] = flags?.[i] ?? RENDER_SOURCE_DEFAULT_FLAGS;
      ids[i] = this.id(slot);
    }
    this.record(ids);
    return ids;
  }

  setTransforms(ids: Float64Array, transforms: Float32Array): void {
    this.assertAlive();
    if (transforms.length !== ids.length * 16) {
      throw new RangeError("InstanceSet setTransforms requires one matrix per ID");
    }
    for (let i = 0; i < ids.length; i++) {
      this.dense(ids[i]!);
      validatePlacementMatrix(transforms, i * 16);
    }
    if (!ids.length) {
      return;
    }
    this.assertRevision();
    for (let i = 0; i < ids.length; i++) {
      this.#transforms.set(transforms.subarray(i * 16, i * 16 + 16), this.dense(ids[i]!) * 16);
    }
    this.record(ids);
  }

  setFlags(ids: Float64Array, flags: Uint32Array): void {
    this.assertAlive();
    if (flags.length !== ids.length) {
      throw new RangeError("InstanceSet setFlags requires one value per ID");
    }
    for (let i = 0; i < ids.length; i++) {
      this.dense(ids[i]!);
      validatePlacementFlags(flags[i]!);
    }
    if (!ids.length) {
      return;
    }
    this.assertRevision();
    for (let i = 0; i < ids.length; i++) {
      this.#flags[this.dense(ids[i]!)] = flags[i]!;
    }
    this.record(ids);
  }

  removeMany(ids: Float64Array): void {
    this.assertAlive();
    const unique = new Set<number>();
    for (const id of ids) {
      this.dense(id);
      unique.add(id);
    }
    if (!unique.size) {
      return;
    }
    this.assertRevision();
    for (const id of unique) {
      const dense = this.dense(id);
      const slot = this.#denseSlots[dense]!;
      const tail = --this.#count;
      if (dense !== tail) {
        const moved = this.#denseSlots[tail]!;
        this.#denseSlots[dense] = moved;
        this.#slotDense[moved] = dense;
        this.#transforms.copyWithin(dense * 16, tail * 16, tail * 16 + 16);
        this.#flags[dense] = this.#flags[tail]!;
      }
      this.#slotDense[slot] = ABSENT;
      const generation = this.#slotGenerations[slot]!;
      const nextId = generation * this.#maximum + slot + 1;
      if (generation < 0xffffffff && Number.isSafeInteger(nextId)) {
        this.#slotGenerations[slot] = generation + 1;
        this.#freeSlots.push(slot);
      }
    }
    this.record(Float64Array.from(unique));
  }

  snapshot(): RenderSourceSnapshot {
    this.assertAlive();
    return Object.freeze({
      ...this.records(),
      generation: this.#generation,
      revision: this.#revision
    });
  }

  changesSince(revision: number): RenderSourceChanges {
    this.assertAlive();
    if (!Number.isSafeInteger(revision) || revision < this.#historyFloor || revision > this.#revision) {
      return { kind: "snapshot-required", generation: this.#generation, revision: this.#revision };
    }
    const changed = new Set<number>();
    for (let i = this.#historyHead; i < this.#history.length; i++) {
      const event = this.#history[i]!;
      if (event.revision > revision) {
        for (const id of event.ids) {
          changed.add(id);
        }
      }
    }
    const live: number[] = [];
    const removed: number[] = [];
    for (const id of changed) {
      if (this.tryDense(id) === ABSENT) {
        removed.push(id);
      } else {
        live.push(id);
      }
    }
    return {
      kind: "delta",
      generation: this.#generation,
      fromRevision: revision,
      revision: this.#revision,
      upserts: this.records(live),
      removed: Float64Array.from(removed)
    };
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#generation++;
    this.#count = 0;
    this.#transforms = new Float32Array(0);
    this.#flags = new Uint32Array(0);
    this.#denseSlots = new Uint32Array(0);
    this.#slotDense = new Uint32Array(0);
    this.#slotGenerations = new Uint32Array(0);
    this.#freeSlots = [];
    this.#history = [];
    this.#historyIds = 0;
    this.#historyHead = 0;
    this.#model.release();
    this.onChanged.send1(this);
    this.onChanged.removeAll();
  }

  evidence(): Readonly<{ count: number; capacity: number; arrayBytes: number; historyBytes: number }> {
    return {
      count: this.#count,
      capacity: this.#disposed ? 0 : this.#capacity,
      arrayBytes:
        this.#transforms.byteLength +
        this.#flags.byteLength +
        this.#denseSlots.byteLength +
        this.#slotDense.byteLength +
        this.#slotGenerations.byteLength,
      historyBytes: this.#historyIds * Float64Array.BYTES_PER_ELEMENT
    };
  }

  private records(selected?: readonly number[]): RenderSourceRecords {
    const count = selected?.length ?? this.#count;
    const ids = new Float64Array(count);
    const transforms = new Float32Array(count * 16);
    const flags = new Uint32Array(count);
    for (let i = 0; i < count; i++) {
      const dense = selected ? this.dense(selected[i]!) : i;
      ids[i] = selected?.[i] ?? this.id(this.#denseSlots[dense]!);
      transforms.set(this.#transforms.subarray(dense * 16, dense * 16 + 16), i * 16);
      flags[i] = this.#flags[dense]!;
    }
    return { models: [this.#model], ids, modelIndices: new Uint32Array(count), transforms, flags };
  }

  private id(slot: number): number {
    return (this.#slotGenerations[slot]! - 1) * this.#maximum + slot + 1;
  }
  private tryDense(id: number): number {
    if (!Number.isSafeInteger(id) || id < 1) {
      return ABSENT;
    }
    const slot = (id - 1) % this.#maximum;
    const generation = Math.floor((id - 1) / this.#maximum) + 1;
    return slot < this.#slotCount && this.#slotGenerations[slot] === generation
      ? this.#slotDense[slot]!
      : ABSENT;
  }
  private dense(id: number): number {
    const dense = this.tryDense(id);
    if (dense === ABSENT) {
      throw new RangeError("InstanceSet placement ID is invalid or stale");
    }
    return dense;
  }
  private assertAlive(): void {
    if (this.#disposed) {
      throw new Error("InstanceSet has been disposed");
    }
  }
  private assertRevision(): void {
    if (this.#revision === Number.MAX_SAFE_INTEGER) {
      throw new RangeError("InstanceSet revision exhausted");
    }
  }
  private record(ids: Float64Array): void {
    const revision = ++this.#revision;
    if (ids.length > this.#historyCapacity) {
      this.#history = [];
      this.#historyHead = 0;
      this.#historyIds = 0;
      this.#historyFloor = revision;
      this.onChanged.send1(this);
      return;
    }
    this.#history.push({ revision, ids: ids.slice() });
    this.#historyIds += ids.length;
    while (this.#historyIds > this.#historyCapacity) {
      const event = this.#history[this.#historyHead]!;
      this.#history[this.#historyHead++] = undefined;
      this.#historyFloor = event.revision;
      this.#historyIds -= event.ids.length;
    }
    if (this.#historyHead * 2 >= this.#history.length) {
      this.#history = this.#history.slice(this.#historyHead);
      this.#historyHead = 0;
    }
    // Observers may synchronously read changesSince(). Publish only after the
    // journal and its retention floor describe this revision completely.
    this.onChanged.send1(this);
  }
  private grow(required: number): void {
    if (required <= this.#capacity) {
      return;
    }
    const capacity = Math.min(this.#maximum, Math.max(required, this.#capacity * 2, 16));
    const transforms = new Float32Array(capacity * 16);
    const flags = new Uint32Array(capacity);
    const denseSlots = new Uint32Array(capacity);
    const slotDense = new Uint32Array(capacity).fill(ABSENT);
    const generations = new Uint32Array(capacity);
    transforms.set(this.#transforms);
    flags.set(this.#flags);
    denseSlots.set(this.#denseSlots);
    slotDense.set(this.#slotDense);
    generations.set(this.#slotGenerations);
    this.#transforms = transforms;
    this.#flags = flags;
    this.#denseSlots = denseSlots;
    this.#slotDense = slotDense;
    this.#slotGenerations = generations;
    this.#capacity = capacity;
  }
}
