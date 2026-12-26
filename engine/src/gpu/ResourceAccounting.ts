export type AccountedResourceKind = "buffer" | "texture" | "sampler" | "bindGroup" | "pipeline";
export type AccountedResourceCategory =
  | "resident"
  | "transient"
  | "history"
  | "atlas"
  | "work-cache"
  | "upload"
  | "readback"
  | "profiler";

export type ResourceLifecycleState =
  | "preparing"
  | "published"
  | "transient-active"
  | "reusable-cache"
  | "upload-readback"
  | "retiring";

export const RESOURCE_LIFECYCLE_STATES: readonly ResourceLifecycleState[] = Object.freeze([
  "preparing",
  "published",
  "transient-active",
  "reusable-cache",
  "upload-readback",
  "retiring"
]);

export interface ResourceAccountedInput {
  readonly kind: AccountedResourceKind;
  readonly category?: AccountedResourceCategory;
  readonly state?: ResourceLifecycleState;
  readonly owner: string;
  readonly bytes: number;
  readonly label?: string;
}

export interface ResourceHandle extends Omit<ResourceAccountedInput, "category" | "state"> {
  readonly id: number;
  readonly category: AccountedResourceCategory;
}

export interface ResourceCategorySnapshot {
  readonly bytes: number;
  readonly peakBytes: number;
  readonly count: number;
}

export interface ResourceStateSnapshot {
  readonly bytes: number;
  readonly peakBytes: number;
  readonly count: number;
}

export interface ResourceAccountingSnapshot {
  readonly revision: number;
  readonly resources: readonly {
    owner: string;
    category: string;
    kind: string;
    liveCount: number;
    retiredCount: number;
    retiredBytes: number;
    knownLogicalBytes: number;
    estimatedFootprintBytes: number;
    unknownSizeCount: number;
  }[];
  readonly totalBytes: number;
  readonly peakBytes: number;
  readonly liveBytes: number;
  readonly retiredBytes: number;
  readonly livePeakBytes: number;
  readonly retiredPeakBytes: number;
  readonly uniquePhysicalCount: number;
  readonly createdCount: number;
  readonly destroyedCount: number;
  readonly counts: Readonly<Record<AccountedResourceKind, number>>;
  readonly categories: Readonly<Partial<Record<AccountedResourceCategory, ResourceCategorySnapshot>>>;
  readonly byState: Readonly<Record<ResourceLifecycleState, ResourceStateSnapshot>>;
  readonly owners: Readonly<Record<string, Readonly<Partial<Record<AccountedResourceKind, number>>>>>;
}

export interface ResourceAccountingEvent {
  readonly sequence: number;
  readonly atMs: number;
  readonly action: "created" | "retired" | "reactivated" | "destroyed" | "borrowed" | "suballocation";
  readonly resourceId: number;
  readonly owner: string;
  readonly bytes: number;
  readonly offset?: number;
  readonly totalBytes: number;
  readonly retiredBytes: number;
}

/** Explicit bounded diagnostic recording; never required by production consumers. */
export interface ResourceAccountingRecording {
  readonly schemaVersion: 1;
  readonly initial: readonly (ResourceHandle & { readonly retired: boolean })[];
  readonly events: readonly ResourceAccountingEvent[];
  readonly droppedEvents: number;
}

export class ResourceAccounting {
  private revision = 0;
  private nextId = 1;
  private currentBytes = 0;
  private peakBytes = 0;
  private createdCount = 0;
  private destroyedCount = 0;
  private retiredBytes = 0;
  private livePeakBytes = 0;
  private retiredPeakBytes = 0;
  private readonly retired = new Set<number>();
  private readonly retiredDestroyedListeners = new Set<() => void>();
  private readonly physical = new WeakMap<object, ResourceHandle>();
  private readonly resources = new Map<number, ResourceHandle>();
  private readonly resourceStates = new Map<number, ResourceLifecycleState>();
  private readonly preRetireState = new Map<number, ResourceLifecycleState>();
  private readonly categoryStats = new Map<
    AccountedResourceCategory,
    { bytes: number; peakBytes: number; count: number }
  >();
  private readonly stateStats = new Map<
    ResourceLifecycleState,
    { bytes: number; peakBytes: number; count: number }
  >(
    RESOURCE_LIFECYCLE_STATES.map((state) => [state, { bytes: 0, peakBytes: 0, count: 0 }])
  );

  private recording: {
    capacity: number;
    initial: ResourceAccountingRecording["initial"];
    events: ResourceAccountingEvent[];
    droppedEvents: number;
    sequence: number;
  } | null = null;

  get totalBytes(): number {
    return this.currentBytes;
  }

  get liveBytes(): number {
    return this.currentBytes - this.retiredBytes;
  }

  get currentRetiredBytes(): number {
    return this.retiredBytes;
  }

  get reusableCacheBytes(): number {
    return this.stateStats.get("reusable-cache")?.bytes ?? 0;
  }

  get peakTotalBytes(): number {
    return this.peakBytes;
  }

  onRetiredDestroyed(listener: () => void): () => void {
    this.retiredDestroyedListeners.add(listener);
    return () => {
      this.retiredDestroyedListeners.delete(listener);
    };
  }

  resourceDetails(): ResourceAccountingRecording["initial"] {
    return [...this.resources.values()].map((resource) => ({
      ...resource,
      retired: this.retired.has(resource.id)
    }));
  }

  beginRecording(capacity = 65536): void {
    if (this.recording !== null) {
      throw new Error("Resource accounting recording is already active");
    }
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("Invalid resource event capacity");
    }
    this.recording = {
      capacity,
      initial: this.resourceDetails(),
      events: [],
      droppedEvents: 0,
      sequence: 0
    };
  }

  endRecording(): ResourceAccountingRecording {
    const recording = this.recording;
    if (recording === null) {
      throw new Error("Resource accounting recording is not active");
    }
    this.recording = null;
    return {
      schemaVersion: 1,
      initial: recording.initial,
      events: recording.events,
      droppedEvents: recording.droppedEvents
    };
  }

  /** A borrowed view or suballocation is a relation, never a second allocation. */
  recordRelation(handle: ResourceHandle, owner: string, offset = 0, bytes = handle.bytes): void {
    if (this.resources.get(handle.id) !== handle || !owner) {
      throw new Error("Resource relation requires a live physical allocation and consumer owner");
    }
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(bytes) ||
        offset < 0 || bytes < 0 || offset > handle.bytes - bytes) {
      throw new RangeError("Resource relation exceeds physical allocation");
    }
    this.recordEvent(offset === 0 && bytes === handle.bytes ? "borrowed" : "suballocation",
      handle, owner, offset, bytes);
  }

  private recordEvent(
    action: ResourceAccountingEvent["action"],
    handle: ResourceHandle,
    owner = handle.owner,
    offset?: number,
    bytes = handle.bytes
  ): void {
    const recording = this.recording;
    if (recording === null) {
      return;
    }
    const sequence = recording.sequence++;
    if (recording.events.length >= recording.capacity) {
      recording.droppedEvents++;
      return;
    }
    recording.events.push({
      sequence,
      atMs: performance.now(),
      action,
      resourceId: handle.id,
      owner,
      bytes,
      ...(offset === undefined ? {} : { offset }),
      totalBytes: this.currentBytes,
      retiredBytes: this.retiredBytes
    });
  }

  created(input: ResourceAccountedInput, physical?: object): ResourceHandle {
    validateInput(input);
    if (physical) {
      const existing = this.physical.get(physical);
      if (existing && this.resources.has(existing.id)) {
        if (
          existing.bytes !== input.bytes ||
          existing.owner !== input.owner ||
          existing.kind !== input.kind ||
          existing.category !== (input.category ?? "resident")
        ) {
          throw new Error("Physical resource has conflicting accounting owners");
        }
        return existing;
      }
    }
    const categoryName = input.category ?? "resident";
    const initialState = input.state ?? defaultLifecycleStateForCategory(categoryName);
    const handle = Object.freeze({
      kind: input.kind,
      owner: input.owner,
      bytes: input.bytes,
      ...(input.label === undefined ? {} : { label: input.label }),
      category: categoryName,
      id: this.nextId++
    });
    this.resources.set(handle.id, handle);
    this.resourceStates.set(handle.id, initialState);
    this.revision++;
    if (physical) {
      this.physical.set(physical, handle);
    }
    this.currentBytes += handle.bytes;
    if (initialState === "retiring") {
      this.retired.add(handle.id);
      this.retiredBytes += handle.bytes;
      this.retiredPeakBytes = Math.max(this.retiredPeakBytes, this.retiredBytes);
    }
    this.peakBytes = Math.max(this.peakBytes, this.currentBytes);
    this.livePeakBytes = Math.max(this.livePeakBytes, this.currentBytes - this.retiredBytes);
    this.createdCount++;
    const category = this.categoryStats.get(handle.category) ?? {
      bytes: 0,
      peakBytes: 0,
      count: 0
    };
    category.bytes += handle.bytes;
    category.count++;
    category.peakBytes = Math.max(category.peakBytes, category.bytes);
    this.categoryStats.set(handle.category, category);
    const stateBucket = this.stateStats.get(initialState)!;
    stateBucket.bytes += handle.bytes;
    stateBucket.count++;
    stateBucket.peakBytes = Math.max(stateBucket.peakBytes, stateBucket.bytes);
    this.recordEvent("created", handle);
    return handle;
  }

  destroyed(handle: ResourceHandle): void {
    const current = this.resources.get(handle.id);
    if (current === undefined || current !== handle) {
      throw new Error(`Resource ${handle.id} is already released, unknown, or belongs to another ledger`);
    }
    this.resources.delete(handle.id);
    const currentState = this.resourceStates.get(handle.id) ?? "published";
    this.resourceStates.delete(handle.id);
    this.preRetireState.delete(handle.id);
    this.revision++;
    this.currentBytes -= current.bytes;
    const wasRetired = this.retired.delete(handle.id);
    if (wasRetired) {
      this.retiredBytes -= current.bytes;
    }
    this.destroyedCount++;
    const category = this.categoryStats.get(current.category)!;
    category.bytes -= current.bytes;
    category.count--;
    const stateBucket = this.stateStats.get(currentState)!;
    stateBucket.bytes -= current.bytes;
    stateBucket.count--;
    this.recordEvent("destroyed", current);
    if (wasRetired && this.retiredDestroyedListeners.size > 0) {
      for (const listener of this.retiredDestroyedListeners) {
        listener();
      }
    }
  }

  trackBuffer(
    buffer: GPUBuffer,
    owner: string,
    category: AccountedResourceCategory = "resident",
    state?: ResourceLifecycleState
  ): ResourceHandle {
    return this.created(
      {
        kind: "buffer",
        owner,
        category,
        ...(state === undefined ? {} : { state }),
        bytes: buffer.size,
        ...(buffer.label ? { label: buffer.label } : {})
      },
      buffer
    );
  }

  trackTexture(
    texture: GPUTexture,
    bytes: number,
    owner: string,
    category: AccountedResourceCategory = "resident",
    state?: ResourceLifecycleState
  ): ResourceHandle {
    return this.created(
      {
        kind: "texture",
        owner,
        category,
        ...(state === undefined ? {} : { state }),
        bytes,
        ...(texture.label ? { label: texture.label } : {})
      },
      texture
    );
  }

  retirePhysical(physical: object | null | undefined): void {
    if (!physical) {
      return;
    }
    const handle = this.physical.get(physical);
    if (handle !== undefined && this.resources.get(handle.id) === handle) {
      this.setState(handle, "retiring");
    }
  }

  destroyedPhysical(physical: object | null | undefined): void {
    if (!physical) {
      return;
    }
    const handle = this.physical.get(physical);
    if (handle !== undefined && this.resources.get(handle.id) === handle) {
      this.physical.delete(physical);
      this.destroyed(handle);
    }
  }

  stateOf(handle: ResourceHandle): ResourceLifecycleState {
    if (this.resources.get(handle.id) !== handle) {
      throw new Error("Unknown accounting resource");
    }
    return this.resourceStates.get(handle.id) ?? "published";
  }

  setState(handle: ResourceHandle, nextState: ResourceLifecycleState): void {
    if (this.resources.get(handle.id) !== handle) {
      throw new Error("Unknown accounting resource");
    }
    const prevState = this.resourceStates.get(handle.id) ?? "published";
    if (prevState === nextState) {
      return;
    }
    const prevBucket = this.stateStats.get(prevState)!;
    prevBucket.bytes -= handle.bytes;
    prevBucket.count--;
    const nextBucket = this.stateStats.get(nextState)!;
    nextBucket.bytes += handle.bytes;
    nextBucket.count++;
    nextBucket.peakBytes = Math.max(nextBucket.peakBytes, nextBucket.bytes);
    this.resourceStates.set(handle.id, nextState);
    this.revision++;
    if (nextState === "retiring" && prevState !== "retiring") {
      this.preRetireState.set(handle.id, prevState);
      if (!this.retired.has(handle.id)) {
        this.retired.add(handle.id);
        this.retiredBytes += handle.bytes;
      }
      this.retiredPeakBytes = Math.max(this.retiredPeakBytes, this.retiredBytes);
      this.livePeakBytes = Math.max(this.livePeakBytes, this.currentBytes - this.retiredBytes);
      this.recordEvent("retired", handle);
    } else if (prevState === "retiring" && nextState !== "retiring") {
      this.preRetireState.delete(handle.id);
      if (this.retired.delete(handle.id)) {
        this.retiredBytes -= handle.bytes;
      }
      this.retiredPeakBytes = Math.max(this.retiredPeakBytes, this.retiredBytes);
      this.livePeakBytes = Math.max(this.livePeakBytes, this.currentBytes - this.retiredBytes);
      this.recordEvent("reactivated", handle);
    }
  }

  setRetired(handle: ResourceHandle, retired: boolean): void {
    if (this.resources.get(handle.id) !== handle) {
      throw new Error("Unknown accounting resource");
    }
    if (retired) {
      this.setState(handle, "retiring");
      return;
    }
    if (this.retired.has(handle.id)) {
      const restore = this.preRetireState.get(handle.id) ?? defaultLifecycleStateForCategory(handle.category);
      this.setState(handle, restore === "retiring" ? "published" : restore);
    }
  }

  snapshot(includeResourceRows = false): ResourceAccountingSnapshot {
    const counts: Record<AccountedResourceKind, number> = {
      buffer: 0,
      texture: 0,
      sampler: 0,
      bindGroup: 0,
      pipeline: 0
    };
    const ownerBytes: Record<string, Record<AccountedResourceKind, number>> = {};
    const rows = includeResourceRows
      ? new Map<string, ResourceAccountingSnapshot["resources"][number]>()
      : null;
    for (const resource of this.resources.values()) {
      if (rows) {
        const key = JSON.stringify([resource.owner, resource.category, resource.kind]);
        let row = rows.get(key);
        if (!row) {
          row = {
            owner: resource.owner,
            category: resource.category,
            kind: resource.kind,
            liveCount: 0,
            retiredCount: 0,
            retiredBytes: 0,
            knownLogicalBytes: 0,
            estimatedFootprintBytes: 0,
            unknownSizeCount: 0
          };
          rows.set(key, row);
        }
        const isRetired = this.retired.has(resource.id);
        row.liveCount++;
        if (isRetired) {
          row.retiredCount++;
          row.retiredBytes += resource.bytes;
        }
        if (resource.kind === "buffer") {
          row.knownLogicalBytes += resource.bytes;
        } else if (resource.kind === "texture" && resource.bytes > 0) {
          row.estimatedFootprintBytes += resource.bytes;
        } else {
          row.unknownSizeCount++;
        }
      }
      counts[resource.kind]++;
      const owner = (ownerBytes[resource.owner] ??= {
        buffer: 0,
        texture: 0,
        sampler: 0,
        bindGroup: 0,
        pipeline: 0
      });
      owner[resource.kind] += resource.bytes;
    }
    return Object.freeze({
      revision: this.revision,
      resources: rows
        ? Object.freeze([...rows.values()].map((row) => Object.freeze(row)))
        : EMPTY_RESOURCE_ROWS,
      totalBytes: this.currentBytes,
      peakBytes: this.peakBytes,
      liveBytes: this.currentBytes - this.retiredBytes,
      retiredBytes: this.retiredBytes,
      livePeakBytes: this.livePeakBytes,
      retiredPeakBytes: this.retiredPeakBytes,
      uniquePhysicalCount: this.resources.size,
      createdCount: this.createdCount,
      destroyedCount: this.destroyedCount,
      counts: Object.freeze({ ...counts }),
      categories: Object.freeze(
        Object.fromEntries(
          [...this.categoryStats.entries()].map(([category, values]) => [
            category,
            Object.freeze({ ...values })
          ])
        )
      ),
      byState: Object.freeze(
        Object.fromEntries(
          RESOURCE_LIFECYCLE_STATES.map((state) => [
            state,
            Object.freeze({ ...this.stateStats.get(state)! })
          ])
        ) as Record<ResourceLifecycleState, ResourceStateSnapshot>
      ),
      owners: Object.freeze(
        Object.fromEntries(
          Object.entries(ownerBytes).map(([owner, values]) => [
            owner,
            Object.freeze(Object.fromEntries(Object.entries(values).filter(([, bytes]) => bytes > 0)))
          ])
        )
      )
    });
  }
}

const EMPTY_RESOURCE_ROWS: ResourceAccountingSnapshot["resources"] = Object.freeze([]);

interface TextureBlockInfo {
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly compressed?: boolean;
}

const FORMAT_BYTES: Readonly<Record<string, number>> = {
  r8unorm: 1,
  r8snorm: 1,
  r8uint: 1,
  r8sint: 1,
  rg8unorm: 2,
  rg8snorm: 2,
  rg8uint: 2,
  rg8sint: 2,
  rgba8unorm: 4,
  "rgba8unorm-srgb": 4,
  rgba8snorm: 4,
  rgba8uint: 4,
  rgba8sint: 4,
  bgra8unorm: 4,
  "bgra8unorm-srgb": 4,
  r16float: 2,
  rg16float: 4,
  r16unorm: 2,
  rg16unorm: 4,
  rgba16float: 8,
  r16uint: 2,
  r16sint: 2,
  rg16uint: 4,
  rg16sint: 4,
  rgba16uint: 8,
  rgba16sint: 8,
  r32float: 4,
  r32uint: 4,
  r32sint: 4,
  rg32float: 8,
  rg32uint: 8,
  rg32sint: 8,
  rgba32float: 16,
  rgba32uint: 16,
  rgba32sint: 16,
  rgb10a2unorm: 4,
  rg11b10ufloat: 4,
  rgb9e5ufloat: 4,
  depth16unorm: 2,
  depth24plus: 4,
  "depth24plus-stencil8": 4,
  depth32float: 4,
  "depth32float-stencil8": 8
};

const COMPRESSED_FORMAT_BLOCKS: Readonly<Record<string, TextureBlockInfo>> = {
  "bc1-rgba-unorm": block(4, 4, 8),
  "bc1-rgba-unorm-srgb": block(4, 4, 8),
  "bc2-rgba-unorm": block(4, 4, 16),
  "bc2-rgba-unorm-srgb": block(4, 4, 16),
  "bc3-rgba-unorm": block(4, 4, 16),
  "bc3-rgba-unorm-srgb": block(4, 4, 16),
  "bc4-r-unorm": block(4, 4, 8),
  "bc4-r-snorm": block(4, 4, 8),
  "bc5-rg-unorm": block(4, 4, 16),
  "bc5-rg-snorm": block(4, 4, 16),
  "bc6h-rgb-ufloat": block(4, 4, 16),
  "bc6h-rgb-float": block(4, 4, 16),
  "bc7-rgba-unorm": block(4, 4, 16),
  "bc7-rgba-unorm-srgb": block(4, 4, 16),
  "etc2-rgb8unorm": block(4, 4, 8),
  "etc2-rgb8unorm-srgb": block(4, 4, 8),
  "etc2-rgb8a1unorm": block(4, 4, 8),
  "etc2-rgb8a1unorm-srgb": block(4, 4, 8),
  "etc2-rgba8unorm": block(4, 4, 16),
  "etc2-rgba8unorm-srgb": block(4, 4, 16),
  "eac-r11unorm": block(4, 4, 8),
  "eac-r11snorm": block(4, 4, 8),
  "eac-rg11unorm": block(4, 4, 16),
  "eac-rg11snorm": block(4, 4, 16)
};

export function estimateBufferBytes(input: { readonly size: number }): number {
  if (!Number.isFinite(input.size)) throw new RangeError("buffer size must be finite");
  if (!Number.isInteger(input.size) || input.size < 0) {
    throw new RangeError("buffer size must be a non-negative integer");
  }
  return input.size;
}

export function estimateTextureBytes(input: {
  format: string;
  width: number;
  height: number;
  depthOrArrayLayers?: number;
  mipLevelCount?: number;
  sampleCount?: number;
  dimension?: "1d" | "2d" | "3d";
}): number {
  const format = textureBlockInfo(input.format);
  if (format === undefined) throw new RangeError(`unsupported texture format '${input.format}'`);
  assertPositiveInteger(input.width, "width");
  assertPositiveInteger(input.height, "height");
  const layers = input.depthOrArrayLayers ?? 1;
  const mipCount = input.mipLevelCount ?? 1;
  const sampleCount = input.sampleCount ?? 1;
  assertPositiveInteger(layers, "depthOrArrayLayers");
  assertPositiveInteger(mipCount, "mipLevelCount");
  if (sampleCount !== 1 && sampleCount !== 4) throw new RangeError("sampleCount must be 1 or 4");
  if (format.compressed && sampleCount !== 1)
    throw new RangeError("compressed textures cannot be multisampled");
  if (sampleCount !== 1 && mipCount !== 1)
    throw new RangeError("multisampled textures must have one mip level");
  let total = 0;
  for (let mip = 0; mip < mipCount; mip++) {
    const width = Math.max(1, input.width >> mip);
    const height = Math.max(1, input.height >> mip);
    const depth = input.dimension === "3d" ? Math.max(1, layers >> mip) : layers;
    total +=
      Math.ceil(width / format.width) *
      Math.ceil(height / format.height) *
      depth *
      format.bytes *
      sampleCount;
  }
  return total;
}

function block(width: number, height: number, bytes: number): TextureBlockInfo {
  return Object.freeze({ width, height, bytes, compressed: true });
}

export function textureBlockInfo(format: string): TextureBlockInfo | undefined {
  const bytes = FORMAT_BYTES[format];
  if (bytes !== undefined) return { width: 1, height: 1, bytes };
  const compressed = COMPRESSED_FORMAT_BLOCKS[format];
  if (compressed !== undefined) return compressed;
  const astc =
    /^astc-(4x4|5x4|5x5|6x5|6x6|8x5|8x6|8x8|10x5|10x6|10x8|10x10|12x10|12x12)-unorm(?:-srgb)?$/.exec(format);
  if (astc === null) return undefined;
  const [width, height] = astc[1]!.split("x").map(Number);
  return block(width!, height!, 16);
}

function validateInput(input: ResourceAccountedInput): void {
  if (!input.owner) throw new TypeError("Resource owner is required");
  if (
    input.category !== undefined &&
    !["resident", "transient", "history", "atlas", "work-cache", "upload", "readback", "profiler"].includes(
      input.category,
    )
  ) {
    throw new TypeError(`Unknown resource category '${String(input.category)}'`);
  }
  if (!Number.isFinite(input.bytes) || input.bytes < 0)
    throw new RangeError("Resource bytes must be finite and non-negative");
  if (!Number.isInteger(input.bytes)) throw new RangeError("Resource bytes must be an integer");
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

function defaultLifecycleStateForCategory(
  category: AccountedResourceCategory
): ResourceLifecycleState {
  switch (category) {
    case "transient":
      return "transient-active";
    case "work-cache":
      return "reusable-cache";
    case "upload":
    case "readback":
      return "upload-readback";
    default:
      return "published";
  }
}
