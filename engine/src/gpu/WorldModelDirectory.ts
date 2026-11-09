import type { ModelInstanceContent } from "../scene/ModelInstance.js";

export interface WorldModelDirectoryRow {
  readonly key: string;
  readonly content: ModelInstanceContent;
}

/** Authored membership for one Scene/device epoch. Every member retains its
 * complete coarse cut through ScenePublication's Model lease. Camera motion
 * controls fine pages in GPU traversal, never the existence of a Model.
 * GPU retirement belongs to leases and their final raster/query fences. */
export class WorldModelDirectory {
  private readonly rows = new Map<string, ModelInstanceContent>();
  private readonly models = new Map<
    object,
    { content: ModelInstanceContent; count: number; release(): void }
  >();
  private readonly identities = new Set<object>();
  private revision = 0;
  private published = false;
  private destroyed = false;
  constructor(private readonly changed: () => void) {}
  get isReady(): boolean {
    return this.published && !this.destroyed;
  }
  get hasDirectory(): boolean {
    return this.published;
  }
  get modelCount(): number {
    return this.models.size;
  }
  get coarseIdentities(): ReadonlySet<object> {
    return this.identities;
  }
  *coarseContents(): Iterable<ModelInstanceContent> {
    for (const model of this.models.values()) yield model.content;
  }
  contains(identity: object): boolean {
    return this.models.has(identity);
  }
  publish(rows: readonly WorldModelDirectoryRow[]): void {
    const keys = new Set(rows.map((row) => row.key));
    if (keys.size !== rows.length) throw new Error("Duplicate model directory row identity");
    this.patch(
      rows,
      [...this.rows.keys()].filter((key) => !keys.has(key)),
    );
  }
  /** Validate and retain before mutation. Replacement needs no temporary slot;
   * a failed retain leaves the entire previous membership alive. */
  patch(upserts: readonly WorldModelDirectoryRow[], removed: readonly string[]): void {
    if (this.destroyed) throw new Error("Model directory is destroyed");
    const seen = new Set<string>();
    const edits = new Map<string, ModelInstanceContent | undefined>();
    for (const key of removed) edits.set(key, undefined);
    for (const row of upserts) {
      if (seen.has(row.key)) throw new Error("Duplicate model directory row identity");
      seen.add(row.key);
      edits.set(row.key, row.content);
    }
    const counts = new Map<object, number>();
    const contents = new Map<object, ModelInstanceContent>();
    const adjust = (content: ModelInstanceContent, amount: number) => {
      counts.set(
        content.identity,
        (counts.get(content.identity) ?? this.models.get(content.identity)?.count ?? 0) + amount,
      );
      contents.set(content.identity, content);
    };
    for (const [key, next] of edits) {
      const previous = this.rows.get(key);
      if (previous?.identity === next?.identity) continue;
      if (previous) adjust(previous, -1);
      if (next) adjust(next, 1);
    }
    let modelCount = this.models.size;
    for (const [identity, count] of counts) {
      if (count < 0) throw new Error("Model directory reference underflow");
      modelCount += Number(count > 0) - Number(this.models.has(identity));
    }
    if (modelCount > 65536) throw new RangeError("Model slot capacity exceeded");
    const acquired = new Map<object, () => void>();
    try {
      for (const [identity, count] of counts) {
        if (count && !this.models.has(identity)) acquired.set(identity, contents.get(identity)!.retain());
      }
    } catch (error) {
      for (const release of acquired.values()) release();
      throw error;
    }
    for (const [key, next] of edits) {
      if (next) this.rows.set(key, next);
      else this.rows.delete(key);
    }
    for (const [identity, count] of counts) {
      const previous = this.models.get(identity);
      if (!count) {
        this.models.delete(identity);
        this.identities.delete(identity);
        previous!.release();
      } else if (previous) previous.count = count;
      else {
        this.models.set(identity, {
          content: contents.get(identity)!,
          count,
          release: acquired.get(identity)!,
        });
        this.identities.add(identity);
      }
    }
    this.published = true;
    this.revision++;
    if (counts.size) this.changed();
  }
  async dispose(fence: Promise<void>): Promise<void> {
    await fence;
    this.destroy();
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const model of this.models.values()) model.release();
    this.models.clear();
    this.rows.clear();
    this.identities.clear();
  }
  evidence() {
    return {
      revision: this.revision,
      authoredRows: this.rows.size,
      models: this.models.size,
      coarseModels: this.models.size,
      coarseCoverageKnown: this.isReady,
    };
  }
}
