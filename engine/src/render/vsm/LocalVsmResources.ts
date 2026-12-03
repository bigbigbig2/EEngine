/**
 * Lazy persistent GPU storage for Local Light VSM.
 * Strictly 0 B allocated until a frame has active shadow-casting local lights (A5).
 * Shares VsmResources.atlasDepth (and staticAtlasDepth) for physical depth storage (+0 MiB atlas).
 */
import {
  LOCAL_VSM_CONSTANTS_BYTES,
  LOCAL_VSM_DIAGNOSTICS_BYTES,
  LOCAL_VSM_DIRTY_WORK_BYTES,
  LOCAL_VSM_DRAW_ITEM_BYTES,
  LOCAL_VSM_FACE_BITSET_WORDS,
  LOCAL_VSM_FACE_PROJ_BYTES,
  LOCAL_VSM_LIGHT_HEADER_BYTES,
  LOCAL_VSM_MAX_DRAW_ITEMS,
  LOCAL_VSM_MAX_FACES,
  LOCAL_VSM_MAX_LIGHTS,
  LOCAL_VSM_META_BYTES,
  LOCAL_VSM_PAGE_ENTRY_BYTES,
  LOCAL_VSM_TOTAL_VIRTUAL_ENTRIES,
} from "../../gpu/GpuLocalVsmAbi.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";

export type LocalVsmBufferKey =
  | "constants"
  | "lightHeaders"
  | "faceProjections"
  | "pageTable"
  | "samplingDescriptors"
  | "metaTable"
  | "requestedBits"
  | "priorityTable"
  | "dirtyPages"
  | "dirtyFaceMask"
  | "indirectArgs"
  | "cullIndirect"
  | "drawItems"
  | "diagnostics";

export const LOCAL_VSM_INDIRECT_BYTES = 256;
/** Header of dirtyPages buffer: dirtyCount, staticDirtyCount, dynamicOnlyCount, overflowCount. */
export const LOCAL_VSM_DIRTY_HEADER_BYTES = 16;

export class LocalVsmResources {
  private readonly buffers = new Map<LocalVsmBufferKey, GPUBuffer>();
  private readonly handles: ResourceHandle[] = [];
  private allocatedSlots = 0;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get isAllocated(): boolean {
    return this.buffers.size > 0;
  }

  get slotCount(): number {
    return this.allocatedSlots;
  }

  get allocatedBytes(): number {
    let total = 0;
    for (const buffer of this.buffers.values()) {
      total += buffer.size;
    }
    return total;
  }

  /** Lazily allocate persistent Local VSM buffers for the negotiated local slot quota. */
  ensureAllocated(localSlotCount: number): void {
    if (this.destroyed) {
      throw new Error("LocalVsmResources is destroyed");
    }
    if (localSlotCount < 1) {
      throw new RangeError("Local VSM requires at least 1 reserved physical atlas slot");
    }
    if (this.buffers.size > 0 && this.allocatedSlots === localSlotCount) {
      return;
    }
    this.releaseBuffers();
    this.allocatedSlots = localSlotCount;

    const requestedWords = Math.ceil(LOCAL_VSM_TOTAL_VIRTUAL_ENTRIES / 32);
    // dirtyFaceMask layout:
    //   [0..127] active dirty face count + active face list
    //   [128..255] per-face dirty linked-list head (0xffffffff = empty)
    //   [256..5759] per-face bitset (128 * 43 u32)
    //   [5760..5760 + localSlotCount) per-dirty-work next index in face linked list
    const dirtyFaceMaskBytes = (256 + LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_BITSET_WORDS + localSlotCount) * 4;

    this.create("constants", LOCAL_VSM_CONSTANTS_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    this.create(
      "lightHeaders",
      LOCAL_VSM_MAX_LIGHTS * LOCAL_VSM_LIGHT_HEADER_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.create(
      "faceProjections",
      LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_PROJ_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.create(
      "pageTable",
      LOCAL_VSM_TOTAL_VIRTUAL_ENTRIES * LOCAL_VSM_PAGE_ENTRY_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.create(
      "samplingDescriptors",
      LOCAL_VSM_TOTAL_VIRTUAL_ENTRIES * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.create(
      "metaTable",
      localSlotCount * LOCAL_VSM_META_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.create(
      "requestedBits",
      requestedWords * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.create(
      "priorityTable",
      LOCAL_VSM_TOTAL_VIRTUAL_ENTRIES * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.create(
      "dirtyPages",
      LOCAL_VSM_DIRTY_HEADER_BYTES + localSlotCount * LOCAL_VSM_DIRTY_WORK_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.create(
      "dirtyFaceMask",
      dirtyFaceMaskBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.create(
      "indirectArgs",
      LOCAL_VSM_INDIRECT_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.create(
      "cullIndirect",
      16,
      GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    );
    this.create(
      "drawItems",
      LOCAL_VSM_MAX_DRAW_ITEMS * LOCAL_VSM_DRAW_ITEM_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    this.create(
      "diagnostics",
      LOCAL_VSM_DIAGNOSTICS_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
  }

  getBuffer(key: LocalVsmBufferKey): GPUBuffer {
    const buffer = this.buffers.get(key);
    if (!buffer) {
      throw new Error(`LocalVsmResources buffer '${key}' is not allocated`);
    }
    return buffer;
  }

  /** Release all Local VSM buffers back to 0 B when local shadows become inactive (A5). */
  releaseBuffers(): void {
    for (const handle of this.handles) {
      this.accounting?.destroyed(handle);
    }
    this.handles.length = 0;
    for (const buffer of this.buffers.values()) {
      buffer.destroy();
    }
    this.buffers.clear();
    this.allocatedSlots = 0;
  }

  destroy(): void {
    this.destroyed = true;
    this.releaseBuffers();
  }

  private create(key: LocalVsmBufferKey, bytes: number, usage: GPUBufferUsageFlags): GPUBuffer {
    const alignedBytes = Math.max(16, Math.ceil(bytes / 16) * 16);
    const buffer = this.device.createBuffer({
      label: `LocalVSM/${key}`,
      size: alignedBytes,
      usage,
    });
    this.buffers.set(key, buffer);
    if (this.accounting) {
      this.handles.push(
        this.accounting.created(
          {
            owner: "LocalVsmResources",
            label: `LocalVSM/${key}`,
            kind: "buffer",
            category: "resident",
            bytes: alignedBytes,
          },
          buffer
        )
      );
    }
    return buffer;
  }
}
