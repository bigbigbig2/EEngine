import { InstanceSlotTable } from "./InstanceSlotTable.js";
import { geometryInstanceDelta } from "./GeometrySceneDelta.js";
import { DEFAULT_INSTANCE_SHADOW_FLAGS } from "../core/InstanceShadowSemantics.js";
import type { CommandSubmissionObserver, GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { AssetHandle, GpuAssetStore } from "./GpuAssetStore.js";
import { mat4 } from "gl-matrix";
import {
  computePreviousFromCurrent,
  createGpuInstanceMotionScratch,
  readGpuInstanceAffineMatrix,
  writeGpuInstanceAffineMatrix,
  GPU_INSTANCE_ABI_VERSION,
  GPU_INSTANCE_IDENTITY_STRIDE,
  GPU_INSTANCE_DYNAMIC_RECORD_STRIDE,
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK,
  GPU_INSTANCE_VISIBILITY_FLAGS_MASK,
  GPU_INSTANCE_RECORD_OFFSETS,
  GPU_INSTANCE_RECORD_STRIDE,
  GPU_INSTANCE_STATIC_RECORD_STRIDE
} from "./GpuInstanceAbi.js";
import {
  buildInstanceGroupIndexCpu,
  recomputeInstanceGroupRecord,
  GPU_INSTANCE_GROUP_RECORD_STRIDE,
  type GpuInstanceGroupBindings
} from "./GpuInstanceGroups.js";
import {
  GPU_FRAME_INSTANCE_STRIDE,
  GPU_WORLD_INSTANCE_BOUNDS_STRIDE,
  packWorldDerivedInstanceSlot,
  registerWorldHotInstancesBuffer
} from "./GpuFrameInstanceAbi.js";
import { recordGpuQueueUpload } from "./GpuQueueEvidence.js";
import type { ResourceAccounting, ResourceHandle as AccountingResourceHandle } from "./ResourceAccounting.js";

declare const INSTANCE_SET_HANDLE_BRAND: unique symbol;

// Keep staging objects bounded while preserving one-copy sparse patches.
const TRANSFORM_UPLOAD_RECORDS = 32768;

/** Opaque world domain over independently fenced physical instance slots. */
export interface InstanceSetHandle {
  readonly [INSTANCE_SET_HANDLE_BRAND]: true;
}

/**
 * Structure-of-arrays source for bulk/mostly-static instances.
 * Geometry indices address `geometryHandles`, never a GPU record or byte offset.
 */
export interface InstanceSource {
  readonly count: number;
  /** Logical publication frame for new motion lifetimes; explicit numeric
   * fixtures without a frame supply their own previous-transform sample. */
  readonly motionFrameId?: number;
  readonly geometryHandles: readonly AssetHandle[];
  /** Direct Product asset references for virtual geometry instances. */
  readonly virtualGeometry?: Readonly<{
    readonly productTableSlot: number;
    readonly productGeneration: number;
    readonly assetCount: number;
    /** Multi-Product scenes override the scalar identity per instance. */
    readonly productTableSlots?: Uint32Array;
    readonly productGenerations?: Uint32Array;
  }>;
  readonly geometryIndices: Uint32Array;
  readonly materialHandles: Uint32Array;
  readonly currentTransforms: Float32Array;
  readonly previousTransforms?: Float32Array;
  /** Monotonic current deformation revision (skin/morph/Product deformation). */
  readonly deformationRevisions?: Uint32Array;
  /** Optional proof that a previous deformation sample exists for motion. */
  readonly deformationMotionValid?: Uint8Array;
  /** Object-space bounds; GPU visibility applies currentTransforms exactly once. */
  readonly boundsSpheres: Float32Array;
  /** Object-space AABB minimum. */
  readonly boundsMin?: Float32Array;
  /** Object-space AABB maximum. */
  readonly boundsMax?: Float32Array;
  /** Optional packed per-instance wind params written to bounds_max.w (byte 60). */
  readonly windParams?: Uint32Array;
  readonly flags?: Uint32Array;
  readonly debugIds?: Uint32Array;
}

export interface InstanceTransformPatch {
  readonly indices: Uint32Array;
  readonly transforms: Float32Array;
}

export interface InstanceMaterialPatch {
  readonly indices: Uint32Array;
  readonly materialHandles: Uint32Array;
  /** Optional classification flags written atomically with each material handle. */
  readonly flags?: Uint32Array;
  /** Optional packed wind params written to bounds_max.w atomically with the material handle. */
  readonly windParams?: Uint32Array;
}

/** Low-frequency fields that do not belong to transform or material updates. */
export interface InstanceStaticPatch {
  readonly indices: Uint32Array;
  readonly boundsSpheres?: Float32Array;
  readonly boundsMin?: Float32Array;
  readonly boundsMax?: Float32Array;
  readonly debugIds?: Uint32Array;
}

/** Visibility/lifecycle flags only; material routing bits are preserved. */
export interface InstanceVisibilityPatch {
  readonly indices: Uint32Array;
  readonly flags: Uint32Array;
}

/** One explicit frame batch. Duplicate indices use the final value in the batch. */
export interface InstancePatchBatch {
  readonly frameId: number;
  readonly staticInstances?: InstanceStaticPatch;
  readonly transforms?: InstanceTransformPatch;
  readonly materials?: InstanceMaterialPatch;
  readonly visibility?: InstanceVisibilityPatch;
}

/** Structural subset implemented by GPUCommandContext and browser evidence commands. */
export interface GpuSceneCommand {
  readonly device: GPUDevice;
  readonly closed?: boolean;
  readonly gpuDone: Promise<void>;
  observeSubmission(observer: CommandSubmissionObserver): void;
  copyBufferToBuffer(
    source: GPUBuffer,
    sourceOffset: number,
    destination: GPUBuffer,
    destinationOffset: number,
    size?: number
  ): void;
  writeBuffer(
    buffer: GPUBuffer,
    bufferOffset: number,
    data: ArrayBuffer,
    dataOffset: number,
    size: number
  ): void;
}

export interface GpuSceneBindings {
  readonly abiVersion: number;
  /** Changes only when the bound GPU buffer identity changes. */
  readonly resourceEpoch: number;
  /** Changes after a committed instance/content mutation. */
  readonly contentRevision: number;
  readonly instances: GPUBuffer;
  /** Exact set/local slot lineage, 16B per physical instance, same publication. */
  readonly identities: GPUBuffer;
  readonly recordStride: number;
  readonly highWaterCount: number;
  readonly activeCount: number;
}

export interface GpuSceneQueryBindings extends GpuSceneBindings {
  /** Changes at mutation admission, including release+replace in one command. */
  readonly mutationSerial: number;
}

export const GPU_SCENE_CHANGE_LOG_CAPACITY = 2048;

export type GpuSceneChangeKind = "transform" | "material" | "visibility" | "structural";

export interface GpuSceneChangeEntry {
  readonly revision: number;
  readonly physicalSlot: number;
  readonly kind: GpuSceneChangeKind;
  readonly oldWorldAabb: readonly [number, number, number, number, number, number] | null;
  readonly newWorldAabb: readonly [number, number, number, number, number, number] | null;
}

export type GpuSceneChangesResult =
  | {
      readonly kind: "ok";
      readonly fromRevision: number;
      readonly toRevision: number;
      readonly entries: readonly GpuSceneChangeEntry[];
    }
  | {
      readonly kind: "overflow";
      readonly fromRevision: number;
      readonly toRevision: number;
    };

function recordWorldAabb(bytes: Uint8Array, byteOffset: number): readonly [number, number, number, number, number, number] | null {
  if (byteOffset < 0 || byteOffset + GPU_INSTANCE_RECORD_STRIDE > bytes.byteLength) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset + byteOffset, GPU_INSTANCE_RECORD_STRIDE);
  const minX = view.getFloat32(GPU_INSTANCE_RECORD_OFFSETS.bounds_min, true);
  const minY = view.getFloat32(GPU_INSTANCE_RECORD_OFFSETS.bounds_min + 4, true);
  const minZ = view.getFloat32(GPU_INSTANCE_RECORD_OFFSETS.bounds_min + 8, true);
  const maxX = view.getFloat32(GPU_INSTANCE_RECORD_OFFSETS.bounds_max, true);
  const maxY = view.getFloat32(GPU_INSTANCE_RECORD_OFFSETS.bounds_max + 4, true);
  const maxZ = view.getFloat32(GPU_INSTANCE_RECORD_OFFSETS.bounds_max + 8, true);
  if (
    !Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(minZ) ||
    !Number.isFinite(maxX) || !Number.isFinite(maxY) || !Number.isFinite(maxZ) ||
    maxX < minX || maxY < minY || maxZ < minZ
  ) {
    return null;
  }
  const a = GPU_INSTANCE_RECORD_OFFSETS.current_affine;
  const c0x = view.getFloat32(a, true);
  const c0y = view.getFloat32(a + 4, true);
  const c0z = view.getFloat32(a + 8, true);
  const tx = view.getFloat32(a + 12, true);
  const c1x = view.getFloat32(a + 16, true);
  const c1y = view.getFloat32(a + 20, true);
  const c1z = view.getFloat32(a + 24, true);
  const ty = view.getFloat32(a + 28, true);
  const c2x = view.getFloat32(a + 32, true);
  const c2y = view.getFloat32(a + 36, true);
  const c2z = view.getFloat32(a + 40, true);
  const tz = view.getFloat32(a + 44, true);
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const ex = (maxX - minX) * 0.5;
  const ey = (maxY - minY) * 0.5;
  const ez = (maxZ - minZ) * 0.5;
  const wcx = c0x * cx + c1x * cy + c2x * cz + tx;
  const wcy = c0y * cx + c1y * cy + c2y * cz + ty;
  const wcz = c0z * cx + c1z * cy + c2z * cz + tz;
  const wex = Math.abs(c0x) * ex + Math.abs(c1x) * ey + Math.abs(c2x) * ez;
  const wey = Math.abs(c0y) * ex + Math.abs(c1y) * ey + Math.abs(c2y) * ez;
  const wez = Math.abs(c0z) * ex + Math.abs(c1z) * ey + Math.abs(c2z) * ez;
  return [wcx - wex, wcy - wey, wcz - wez, wcx + wex, wcy + wey, wcz + wez];
}

export interface InstancePatchResult {
  readonly staticCount: number;
  readonly transformCount: number;
  readonly materialCount: number;
  readonly visibilityCount: number;
  readonly dirtyInstanceCount: number;
  readonly dirtySpanCount: number;
  readonly sourceBytes: number;
  readonly uploadedBytes: number;
  readonly density: number;
  /** World-space union AABB (old + new) of patched transform/visibility instances for localized shadow invalidation. */
  readonly movingWorldBounds?: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
    readonly boxes?: readonly {
      readonly slot: number;
      readonly min: readonly [number, number, number];
      readonly max: readonly [number, number, number];
    }[];
  } | null;
}

export interface GpuSceneEvidence {
  readonly schemaVersion: 2;
  readonly abiVersion: number;
  readonly recordStride: number;
  readonly staticRecordStride: number;
  readonly dynamicRecordStride: number;
  readonly instanceSetCount: number;
  readonly activeInstanceCount: number;
  readonly highWaterInstanceCount: number;
  readonly logicalBytes: number;
  readonly residentBytes: number;
  readonly allocatedBytes: number;
  readonly retiringBytes: number;
  readonly peakAllocatedBytes: number;
  readonly identityAllocatedBytes: number;
  readonly identityResidentBytes: number;
  readonly activeSlotBytes: number;
  readonly cpuAllocatorBytes: number;
  readonly reclaimableBytes: number;
  readonly cpuShadowBytes: number;
  readonly cpuStaticShadowBytes: number;
  readonly cpuDynamicShadowBytes: number;
  readonly bulkInstantiateCount: number;
  readonly bulkInstanceCount: number;
  readonly patchBatchCount: number;
  readonly patchedTransformCount: number;
  readonly patchedMaterialCount: number;
  readonly patchedStaticCount: number;
  readonly patchedVisibilityCount: number;
  readonly staticPatchBytes: number;
  readonly transformPatchBytes: number;
  readonly materialPatchBytes: number;
  readonly visibilityPatchBytes: number;
  readonly dirtySpanCount: number;
  readonly stableNoopCount: number;
  readonly uploadCalls: number;
  readonly uploadSourceBytes: number;
  readonly uploadedBytes: number;
  readonly uploadPaddingBytes: number;
  readonly patchExpansionBytes: number;
  readonly attemptedGrowCount: number;
  readonly committedGrowCount: number;
  readonly retiredBufferCount: number;
  readonly destroyedRetiredBufferCount: number;
  readonly abortedMutationCount: number;
  readonly releaseCount: number;
  readonly privateSubmitCount: 0;
  readonly pendingMutation:
    | "instantiate"
    | "append"
    | "patch"
    | "remove"
    | "release"
    | "replace"
    | "reconcile"
    | null;
  readonly lastPatch: InstancePatchResult | null;
}

type EntryState =
  | "pending"
  | "resident"
  | "pending-append"
  | "pending-patch"
  | "pending-release"
  | "pending-remove"
  | "pending-reconcile"
  | "released"
  | "aborted";

export interface GpuDerivedInstanceBindings {
  readonly hotInstances: GPUBuffer;
  readonly worldBounds: GPUBuffer;
  readonly instanceGeneration: number;
  readonly highWater: number;
  readonly revision: number;
  readonly flushedSlots: number;
}

export interface GpuDerivedInstanceEvidence {
  readonly allocated: boolean;
  readonly revision: number;
  readonly flushCount: number;
  readonly slotUpdateCount: number;
  readonly zeroedSlotCount: number;
  readonly uploadedBytes: number;
}

interface DerivedInstanceBackup {
  readonly physicalSlots: readonly number[];
  readonly previousHotBytes: Uint8Array<ArrayBuffer>;
  readonly previousBoundsBytes: Uint8Array<ArrayBuffer>;
}

interface InstanceGroupIndexBackup {
  readonly groupIds: readonly number[];
  readonly previousBytes: Uint8Array<ArrayBuffer>;
}

interface InstanceGroupIndexEntry {
  readonly groups: GPUBuffer;
  readonly members: GPUBuffer;
  readonly groupCount: number;
  readonly groupBytes: Uint8Array<ArrayBuffer>;
  readonly memberLocalOrdinals: Uint32Array;
  readonly localToGroup: Int32Array;
  revision: number;
}

interface InstanceSetEntry {
  readonly handle: InstanceSetHandle;
  readonly slot: number;
  readonly generation: number;
  readonly physicalSlots: Uint32Array;
  readonly physicalGenerations: Uint32Array;
  readonly activeSlots: GPUBuffer;
  groupIndex: InstanceGroupIndexEntry | null;
  readonly dirtyGroupLocals: Set<number>;
  pendingPatchDirtyLocals: number[] | null;
  pendingPatchGroupBackup: InstanceGroupIndexBackup | null;
  allDerivedDirty: boolean;
  readonly dirtyDerivedLocals: Set<number>;
  pendingPatchDirtyDerivedLocals: number[] | null;
  pendingPatchDerivedBackup: DerivedInstanceBackup | null;
  readonly count: number;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly lastTransformFrame: Uint32Array;
  readonly nextLocalId: number;
  state: EntryState;
}

interface SlotState {
  generation: number;
  entry?: InstanceSetEntry;
}

interface HandleRuntimeState {
  readonly scene: GpuScene;
  readonly slot: number;
  readonly generation: number;
}

interface BufferReplacement {
  readonly previous: GPUBuffer;
  readonly next: GPUBuffer;
  readonly previousIdentity: GPUBuffer;
  readonly nextIdentity: GPUBuffer;
  readonly previousHotInstances?: GPUBuffer;
  readonly nextHotInstances?: GPUBuffer;
  readonly previousWorldBounds?: GPUBuffer;
  readonly nextWorldBounds?: GPUBuffer;
}

interface MutationUpload {
  calls: number;
  sourceBytes: number;
  uploadedBytes: number;
}

const HANDLE_STATE = new WeakMap<object, HandleRuntimeState>();
const STORAGE_USAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
const U32_MAX = 0xffffffff;
const NEVER_PATCHED_FRAME = U32_MAX;

/** Public semantic flags accepted by InstanceSource; byte layout stays internal. */
export const INSTANCE_SOURCE_FLAGS = GPU_INSTANCE_FLAGS;

/**
 * Unique owner of physical instance records and per-world active-slot domains.
 * Slots stay stable across non-tail removal; only active ordinals swap. All
 * writes/growth use the caller's command and all reuse follows its real fence.
 */
export class GpuScene {
  private readonly motionScratch = createGpuInstanceMotionScratch();
  private buffer: GPUBuffer;
  private identityBuffer: GPUBuffer;
  private hotInstancesBuffer: GPUBuffer | null = null;
  private worldBoundsBuffer: GPUBuffer | null = null;
  private hotInstancesBytes: Uint8Array<ArrayBuffer> | null = null;
  private worldBoundsBytes: Uint8Array<ArrayBuffer> | null = null;
  private readonly hotInstanceGeneration = 1;
  private derivedRevision = 0;
  private derivedFlushCount = 0;
  private derivedSlotUpdateCount = 0;
  private derivedZeroedSlotCount = 0;
  private derivedUploadedBytes = 0;
  private readonly dirtyRemovedDerivedSlots = new Set<number>();
  private readonly slots: SlotState[] = [{ generation: 0 }];
  private readonly freeSlots: number[] = [];
  private readonly physical: InstanceSlotTable;
  private candidateDomain: {
    handle: InstanceSetHandle;
    activeSlots: GPUBuffer;
    groupIndex: InstanceGroupIndexEntry | null;
    physicalSlots: Uint32Array;
    bytes: Uint8Array<ArrayBuffer>;
    allDerivedDirty: boolean;
    changedDerivedLocals: Uint32Array | null;
    removedDerivedSlots: Uint32Array | null;
    derivedFlushed: boolean;
    derivedBackup: DerivedInstanceBackup | null;
  } | null = null;
  private groupIndexRevision = 0;
  private activeInstanceCount = 0;
  private instanceSetCount = 0;
  private resourceEpoch = 1;
  private contentRevision = 1;
  private readonly changeLog: GpuSceneChangeEntry[] = [];
  private changeLogFloorRevision = 1;

  private recordChanges(entries: readonly GpuSceneChangeEntry[]): void {
    if (entries.length === 0) return;
    if (entries.length > GPU_SCENE_CHANGE_LOG_CAPACITY) {
      this.changeLog.length = 0;
      this.changeLogFloorRevision = this.contentRevision;
      return;
    }
    for (const entry of entries) {
      this.changeLog.push(entry);
    }
    const excess = this.changeLog.length - GPU_SCENE_CHANGE_LOG_CAPACITY;
    if (excess > 0) {
      const evicted = this.changeLog.splice(0, excess);
      const lastEvicted = evicted[evicted.length - 1];
      if (lastEvicted !== undefined && lastEvicted.revision > this.changeLogFloorRevision) {
        this.changeLogFloorRevision = lastEvicted.revision;
      }
    }
  }

  /** Read-only bounded change log over `(revision, contentRevision]` (GI G3a, anchor A5).
   * When `command` matches the active in-flight patch mutation, includes that command's staged
   * changes at `contentRevision + 1` so same-frame consumers (e.g. GI Plane-2 frame-0 admission)
   * observe rigid transforms with 0-frame latency instead of waiting until after queue submit. */
  changesSince(
    revision: number,
    command?: GPUCommandContext | GpuSceneCommand
  ): GpuSceneChangesResult {
    const includePending =
      command !== undefined &&
      command === this.pendingMutationCommand &&
      this.pendingChangeEntries !== null;
    const toRevision = this.contentRevision + (includePending ? 1 : 0);
    if (revision >= toRevision) {
      return { kind: "ok", fromRevision: revision, toRevision, entries: [] };
    }
    if (revision < this.changeLogFloorRevision) {
      return { kind: "overflow", fromRevision: revision, toRevision };
    }
    const entries: GpuSceneChangeEntry[] = [];
    for (let i = 0; i < this.changeLog.length; i++) {
      const e = this.changeLog[i]!;
      if (e.revision > revision) {
        entries.push(e);
      }
    }
    if (includePending && this.pendingChangeEntries !== null) {
      for (let i = 0; i < this.pendingChangeEntries.length; i++) {
        const e = this.pendingChangeEntries[i]!;
        if (e.revision > revision) {
          entries.push(e);
        }
      }
    }
    return { kind: "ok", fromRevision: revision, toRevision, entries };
  }
  /** Committed `contentRevision`, plus `+1` when `command` owns an in-place
   * `"patch"` mutation whose new transforms are already written into `this.buffer`
   * on `command` (so same-frame VSM invalidation & receiver demand react on frame 0
   * instead of waiting until after `queue.submit()`, while `bindings().contentRevision`
   * preserves its post-submit commit contract). */
  effectiveContentRevision(command?: GPUCommandContext | GpuSceneCommand): number {
    this.assertAlive();
    const inPlacePatchForCommand =
      this.pendingMutation === "patch" &&
      this.pendingReplacement === null &&
      command !== undefined &&
      command === this.pendingMutationCommand;
    return this.contentRevision + (inPlacePatchForCommand ? 1 : 0);
  }
  private destroyed = false;
  private poisoned = false;
  private deviceLost = false;
  private readonly ownedBuffers = new Set<GPUBuffer>();
  private pendingMutation: GpuSceneEvidence["pendingMutation"] = null;
  private pendingMutationCommand: GPUCommandContext | GpuSceneCommand | null = null;
  private pendingChangeEntries: readonly GpuSceneChangeEntry[] | null = null;
  private pendingReleaseEntry: InstanceSetEntry | null = null;
  private mutationSerial = 0;
  private pendingReplacement: BufferReplacement | null = null;
  private publishedCursorCount = 0;
  private logicalBytes = 0;
  private cpuShadowBytes = 0;
  private retiringBytes = 0;
  private peakAllocatedBytes = 0;
  private bulkInstantiateCount = 0;
  private bulkInstanceCount = 0;
  private patchBatchCount = 0;
  private patchedTransformCount = 0;
  private patchedMaterialCount = 0;
  private patchedStaticCount = 0;
  private patchedVisibilityCount = 0;
  private staticPatchBytes = 0;
  private transformPatchBytes = 0;
  private materialPatchBytes = 0;
  private visibilityPatchBytes = 0;
  private profiledStaticPatchBytes = 0;
  private profiledTransformPatchBytes = 0;
  private profiledMaterialPatchBytes = 0;
  private profiledVisibilityPatchBytes = 0;
  private dirtySpanCount = 0;
  private stableNoopCount = 0;
  private uploadCalls = 0;
  private uploadSourceBytes = 0;
  private uploadedBytes = 0;
  private attemptedGrowCount = 0;
  private committedGrowCount = 0;
  private retiredBufferCount = 0;
  private destroyedRetiredBufferCount = 0;
  private abortedMutationCount = 0;
  private releaseCount = 0;
  private lastPatch: InstancePatchResult | null = null;
  private readonly accountedBuffers = new Map<GPUBuffer, AccountingResourceHandle>();

  constructor(
    private readonly device: GPUDevice,
    private readonly assets: GpuAssetStore,
    private readonly resourceAccounting?: ResourceAccounting
  ) {
    this.physical = new InstanceSlotTable(Math.floor(this.storageLimit() / GPU_INSTANCE_RECORD_STRIDE));
    this.buffer = this.createZeroBuffer("GpuScene/instances/fallback", GPU_INSTANCE_RECORD_STRIDE);
    try {
      this.identityBuffer = this.createZeroBuffer("GpuScene/identity/fallback", GPU_INSTANCE_IDENTITY_STRIDE);
    } catch (cause) {
      this.destroyBuffer(this.buffer);
      throw cause;
    }
    this.peakAllocatedBytes = this.buffer.size + this.identityBuffer.size;
    void device.lost.then(() => {
      this.deviceLost = true;
    });
  }

  instantiate(source: InstanceSource, command: GPUCommandContext | GpuSceneCommand): InstanceSetHandle {
    this.assertMutation(command, "instantiate");
    let replacement: BufferReplacement | null = null;
    let reservation: ReturnType<InstanceSlotTable["reserve"]> | undefined;
    let activeSlots: GPUBuffer | undefined;
    let slot = -1;
    let reusedSlot = false;
    try {
      validateInstanceSource(source);
      const records = this.packSource(source);
      reservation = this.physical.reserve(source.count);
      const requiredCount = this.physical.evidence().highWater;
      this.assertCapacity(requiredCount);
      if (requiredCount * GPU_INSTANCE_RECORD_STRIDE > this.buffer.size) {
        replacement = this.grow(requiredCount, command);
      }
      reusedSlot = this.freeSlots.length > 0;
      slot = this.freeSlots.pop() ?? this.slots.length;
      const generation = reusedSlot ? nextGeneration(this.slots[slot]!.generation) : 1;
      if (!reusedSlot) {
        this.slots.push({ generation });
      }
      this.slots[slot]!.generation = generation;
      this.stampPhysicalGenerations(records, reservation.generations);
      activeSlots = this.createActiveSlots(reservation.slots, command);
      const handle = Object.freeze({}) as InstanceSetHandle;
      const entry: InstanceSetEntry = {
        handle,
        slot,
        generation,
        physicalSlots: reservation.slots,
        physicalGenerations: reservation.generations,
        activeSlots,
        groupIndex: null,
        dirtyGroupLocals: new Set(),
        pendingPatchDirtyLocals: null,
        pendingPatchGroupBackup: null,
        allDerivedDirty: true,
        dirtyDerivedLocals: new Set(),
        pendingPatchDirtyDerivedLocals: null,
        pendingPatchDerivedBackup: null,
        count: source.count,
        bytes: records,
        nextLocalId: source.count,
        lastTransformFrame: new Uint32Array(source.count).fill(source.motionFrameId ?? NEVER_PATCHED_FRAME),
        state: "pending"
      };
      this.slots[slot]!.entry = entry;
      HANDLE_STATE.set(handle as object, { scene: this, slot, generation });
      const recordCalls = this.writeScatteredRecords(
        command,
        replacement?.next ?? this.buffer,
        records,
        reservation.slots,
        GPU_INSTANCE_RECORD_STRIDE
      );
      const identityCalls = this.writeIdentities(
        command,
        replacement?.nextIdentity ?? this.identityBuffer,
        reservation.slots,
        reservation.generations,
        slot,
        generation,
        0
      );
      const reserved = reservation;
      const growth = replacement;
      command.observeSubmission({
        submitted: (fence) => {
          void fence.catch(() => {
            this.poisoned = true;
          });
          if (entry.state !== "pending") return;
          reserved.commit();
          entry.state = "resident";
          this.instanceSetCount++;
          this.activeInstanceCount += entry.count;
          this.logicalBytes += records.byteLength;
          this.cpuShadowBytes += records.byteLength + entry.count * 12;
          this.bulkInstantiateCount++;
          this.bulkInstanceCount += entry.count;
          this.commitUpload({
            calls: recordCalls + identityCalls + Number(source.count > 0),
            sourceBytes: records.byteLength + entry.count * 20,
            uploadedBytes: records.byteLength + entry.count * 20
          });
          if (growth !== null) {
            this.commitReplacement(growth);
            this.resourceEpoch++;
          }
          this.contentRevision++;
          this.recordChanges([{ revision: this.contentRevision, physicalSlot: 0, kind: "structural", oldWorldAabb: null, newWorldAabb: null }]);
          this.publishedCursorCount = this.physical.evidence().highWater;
          this.pendingMutation = null;
          this.pendingReleaseEntry = null;
        },
        aborted: () => {
          if (entry.state !== "pending") return;
          entry.state = "aborted";
          this.rollbackPendingPatchDerived(entry);
          reserved.abort();
          this.destroyBuffer(entry.activeSlots);
          this.destroyGroupIndex(entry.groupIndex);
          entry.groupIndex = null;
          this.slots[slot]!.entry = undefined;
          if (generation < U32_MAX) this.freeSlots.push(slot);
          if (growth !== null) this.rollbackReplacement(growth);
          this.abortedMutationCount++;
          this.pendingMutation = null;
          this.pendingReleaseEntry = null;
        },
        failed: () => {
          this.poisoned = true;
        }
      });
      return handle;
    } catch (error) {
      reservation?.abort();
      if (activeSlots) this.destroyBuffer(activeSlots);
      if (slot >= 1) {
        this.slots[slot]!.entry = undefined;
        if (!reusedSlot && slot === this.slots.length - 1) this.slots.pop();
        else this.freeSlots.push(slot);
      }
      if (replacement !== null) this.rollbackReplacement(replacement);
      this.pendingMutation = null;
      this.pendingReleaseEntry = null;
      throw error;
    }
  }

  /** Active ordinals address physical slots; there is no tail ownership. */
  append(
    handle: InstanceSetHandle,
    source: InstanceSource,
    previousMaterialHandles: Uint32Array,
    command: GPUCommandContext | GpuSceneCommand
  ): void {
    this.assertMutation(command, "append");
    let replacement: BufferReplacement | null = null;
    let reservation: ReturnType<InstanceSlotTable["reserve"]> | undefined;
    let activeSlots: GPUBuffer | undefined;
    let entry: InstanceSetEntry | undefined;
    let remapCount = 0;
    try {
      entry = this.requireEntry(handle, "resident");
      if (previousMaterialHandles.length !== entry.count) {
        throw new Error("Instance append requires one material handle per old instance");
      }
      validateInstanceSource(source);
      const nextLocalId = checkedAdd(entry.nextLocalId, source.count, "Instance local identity capacity");
      const appended = this.packSource(source);
      reservation = this.physical.reserve(source.count);
      const requiredCount = this.physical.evidence().highWater;
      if (requiredCount * GPU_INSTANCE_RECORD_STRIDE > this.buffer.size) {
        replacement = this.grow(requiredCount, command);
      }
      this.stampPhysicalGenerations(appended, reservation.generations);
      const target = replacement?.next ?? this.buffer;
      const bytes = new Uint8Array(entry.count * GPU_INSTANCE_RECORD_STRIDE + appended.byteLength);
      bytes.set(entry.bytes.subarray(0, entry.count * GPU_INSTANCE_RECORD_STRIDE));
      bytes.set(appended, entry.count * GPU_INSTANCE_RECORD_STRIDE);
      const view = new DataView(bytes.buffer);
      const remappedLocals: number[] = [];
      for (let index = 0; index < entry.count; index++) {
        const offset = index * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.material_handle;
        const next = previousMaterialHandles[index]!;
        if (view.getUint32(offset, true) !== next) {
          view.setUint32(offset, next, true);
          command.writeBuffer(
            target,
            entry.physicalSlots[index]! * GPU_INSTANCE_RECORD_STRIDE +
              GPU_INSTANCE_RECORD_OFFSETS.material_handle,
            bytes.buffer,
            offset,
            4
          );
          remappedLocals.push(index);
          remapCount++;
        }
      }
      const recordCalls = this.writeScatteredRecords(
        command,
        target,
        appended,
        reservation.slots,
        GPU_INSTANCE_RECORD_STRIDE
      );
      const identityCalls = this.writeIdentities(
        command,
        replacement?.nextIdentity ?? this.identityBuffer,
        reservation.slots,
        reservation.generations,
        entry.slot,
        entry.generation,
        entry.nextLocalId
      );
      const physicalSlots = new Uint32Array(entry.count + source.count);
      const physicalGenerations = new Uint32Array(physicalSlots.length);
      physicalSlots.set(entry.physicalSlots.subarray(0, entry.count));
      physicalSlots.set(reservation.slots, entry.count);
      physicalGenerations.set(entry.physicalGenerations.subarray(0, entry.count));
      physicalGenerations.set(reservation.generations, entry.count);
      activeSlots = this.createActiveSlots(physicalSlots, command);
      const appendDirtyLocals = new Uint32Array(remappedLocals.length + source.count);
      for (let i = 0; i < remappedLocals.length; i++) appendDirtyLocals[i] = remappedLocals[i]!;
      for (let i = 0; i < source.count; i++) appendDirtyLocals[remappedLocals.length + i] = entry.count + i;
      const candidate = {
        handle,
        activeSlots,
        groupIndex: null as InstanceGroupIndexEntry | null,
        physicalSlots,
        bytes,
        allDerivedDirty: entry.allDerivedDirty,
        changedDerivedLocals: appendDirtyLocals,
        removedDerivedSlots: null as Uint32Array | null,
        derivedFlushed: false,
        derivedBackup: null as DerivedInstanceBackup | null
      };
      this.candidateDomain = candidate;
      const lastTransformFrame = new Uint32Array(physicalSlots.length).fill(NEVER_PATCHED_FRAME);
      lastTransformFrame.set(entry.lastTransformFrame.subarray(0, entry.count));
      const nextEntry: InstanceSetEntry = {
        ...entry,
        count: physicalSlots.length,
        bytes,
        physicalSlots,
        physicalGenerations,
        activeSlots,
        groupIndex: null,
        dirtyGroupLocals: new Set(),
        pendingPatchDirtyLocals: null,
        pendingPatchGroupBackup: null,
        allDerivedDirty: false,
        dirtyDerivedLocals: new Set(),
        pendingPatchDirtyDerivedLocals: null,
        pendingPatchDerivedBackup: null,
        lastTransformFrame,
        nextLocalId,
        state: "resident"
      };
      const previous = entry;
      const reserved = reservation;
      const growth = replacement;
      previous.state = "pending-append";
      command.observeSubmission({
        submitted: (fence) => {
          void fence.catch(() => {
            this.poisoned = true;
          });
          if (previous.state !== "pending-append") return;
          reserved.commit();
          previous.state = "released";
          nextEntry.groupIndex = candidate.groupIndex;
          if (!candidate.derivedFlushed) {
            nextEntry.allDerivedDirty = candidate.allDerivedDirty;
            for (const localIndex of previous.dirtyDerivedLocals) nextEntry.dirtyDerivedLocals.add(localIndex);
            if (candidate.changedDerivedLocals !== null) {
              for (let i = 0; i < candidate.changedDerivedLocals.length; i++) {
                nextEntry.dirtyDerivedLocals.add(candidate.changedDerivedLocals[i]!);
              }
            }
          }
          candidate.derivedBackup = null;
          this.slots[previous.slot]!.entry = nextEntry;
          this.candidateDomain = null;
          this.activeInstanceCount += source.count;
          this.logicalBytes += appended.byteLength;
          const uploadBytes =
            appended.byteLength +
            source.count * GPU_INSTANCE_IDENTITY_STRIDE +
            physicalSlots.byteLength +
            remapCount * 4;
          this.commitUpload({
            calls: recordCalls + identityCalls + 1 + remapCount,
            sourceBytes: uploadBytes,
            uploadedBytes: uploadBytes
          });
          this.cpuShadowBytes +=
            bytes.byteLength +
            physicalSlots.length * 12 -
            previous.bytes.byteLength -
            metadataBytes(previous);
          this.retireBuffer(previous.activeSlots, command.gpuDone);
          this.retireGroupIndex(previous.groupIndex, command.gpuDone);
          previous.groupIndex = null;
          if (growth !== null) {
            this.commitReplacement(growth);
            this.resourceEpoch++;
          }
          this.contentRevision++;
          this.recordChanges([{ revision: this.contentRevision, physicalSlot: 0, kind: "structural", oldWorldAabb: null, newWorldAabb: null }]);
          this.publishedCursorCount = this.physical.evidence().highWater;
          this.pendingMutation = null;
        },
        aborted: () => {
          if (previous.state !== "pending-append") return;
          this.restoreDerivedBackup(candidate.derivedBackup);
          candidate.derivedBackup = null;
          previous.state = "resident";
          reserved.abort();
          this.candidateDomain = null;
          this.destroyBuffer(nextEntry.activeSlots);
          this.destroyGroupIndex(candidate.groupIndex);
          candidate.groupIndex = null;
          if (growth !== null) this.rollbackReplacement(growth);
          this.abortedMutationCount++;
          this.pendingMutation = null;
        },
        failed: () => {
          this.poisoned = true;
        }
      });
    } catch (error) {
      reservation?.abort();
      if (this.candidateDomain?.handle === handle) {
        this.destroyGroupIndex(this.candidateDomain.groupIndex);
      }
      this.candidateDomain = null;
      if (activeSlots) this.destroyBuffer(activeSlots);
      if (entry?.state === "pending-append") entry.state = "resident";
      if (replacement !== null) this.rollbackReplacement(replacement);
      this.pendingMutation = null;
      throw error;
    }
  }

  /** Structural publication. retainedIndices maps each new ordinal to an old
   * ordinal, or -1 for a new lifetime. Surviving physical identities never move.
   * Field-only frames use patch(), not this cold structural path. */
  reconcile(
    handle: InstanceSetHandle,
    source: InstanceSource,
    retainedIndices: Int32Array,
    frameId: number,
    command: GPUCommandContext | GpuSceneCommand
  ): void {
    this.assertMutation(command, "reconcile");
    let reservation: ReturnType<InstanceSlotTable["reserve"]> | undefined;
    let replacement: BufferReplacement | null = null;
    let activeSlots: GPUBuffer | undefined;
    let previous: InstanceSetEntry | undefined;
    let restoreCpu: (() => void) | undefined;
    try {
      previous = this.requireEntry(handle, "resident");
      const delta = geometryInstanceDelta(source);
      if (delta && delta.world !== handle) throw new Error("Instance delta belongs to another world");
      const changedMask = delta ? new Set(delta.changed) : undefined;
      if (changedMask && changedMask.size !== delta!.changed.length)
        throw new RangeError("Instance delta ordinals are duplicated");
      if (changedMask)
        for (const index of changedMask) {
          if (index >= source.count) throw new RangeError("Instance delta ordinal is outside its domain");
        }
      validateInstanceSource(
        source,
        delta?.edits.map((edit) => edit.index)
      );
      assertU32(frameId, "Reconcile frameId");
      if (retainedIndices.length !== source.count) {
        throw new RangeError("Reconcile requires one retained ordinal per new instance");
      }
      const retained = new Set<number>();
      let addedCount = 0;
      if (delta) {
        addedCount = delta.edits.reduce((count, edit) => count + Number(edit.previous < 0), 0);
      } else
        for (const index of retainedIndices) {
          if (index === -1) addedCount++;
          else if (index < 0 || index >= previous.count || retained.has(index))
            throw new RangeError("Reconcile retained ordinals must be unique and in the old domain");
          else retained.add(index);
        }
      // The internal producer already validated the complete sparse row domain.
      // Public sources still validate every retained lifetime above.
      const touched = delta
        ? delta.edits.map((edit) => edit.index)
        : Array.from({ length: source.count }, (_, index) => index);
      const oldIndices = Uint32Array.from(
        new Set(touched.map((index) => retainedIndices[index]!).filter((index) => index >= 0))
      );
      const oldOrdinals = new Map<number, number>(
        Array.from(oldIndices, (index, ordinal) => [index, ordinal])
      );
      const oldBytes = copyRecords(previous.bytes, oldIndices);
      const packRetained = new Map<number, number>();
      for (const index of touched) {
        const old = retainedIndices[index]!;
        if (old >= 0) packRetained.set(index, oldOrdinals.get(old)!);
      }
      const requiredBytes = source.count * GPU_INSTANCE_RECORD_STRIDE;
      let destination: Uint8Array<ArrayBuffer>;
      if (requiredBytes <= previous.bytes.byteLength) {
        destination = previous.bytes;
        const undoIndices = Uint32Array.from(touched.filter((index) => index < previous!.count));
        const undo = copyRecords(previous.bytes, undoIndices);
        const oldBuffer = previous.bytes;
        restoreCpu = () => restoreRecords(oldBuffer, undoIndices, undo);
      } else {
        const capacity = Math.max(
          source.count,
          Math.ceil((previous.bytes.byteLength / GPU_INSTANCE_RECORD_STRIDE) * 1.5)
        );
        destination = new Uint8Array(capacity * GPU_INSTANCE_RECORD_STRIDE);
        destination.set(previous.bytes.subarray(0, previous.count * GPU_INSTANCE_RECORD_STRIDE));
      }
      const nextLocalId = checkedAdd(previous.nextLocalId, addedCount, "Instance local identity capacity");
      // Capture the committed transform, never an authoring journal's earlier
      // value: aborted candidates must not advance the motion baseline.
      const resizeMetadata = (array: Uint32Array) => {
        const capacity = array.buffer.byteLength / 4;
        if (capacity >= source.count) return new Uint32Array(array.buffer, 0, source.count);
        const grown = new Uint32Array(Math.max(source.count, 64, Math.ceil(capacity * 1.5)));
        grown.set(array);
        return grown.subarray(0, source.count);
      };
      const metadata = new Map<number, readonly [number, number, number]>();
      const rememberMetadata = (index: number) => {
        if (index < 0 || index >= previous!.count || metadata.has(index)) return;
        metadata.set(index, [
          previous!.physicalSlots[index]!,
          previous!.physicalGenerations[index]!,
          previous!.lastTransformFrame[index]!
        ]);
      };
      for (const index of touched) {
        rememberMetadata(index);
        rememberMetadata(retainedIndices[index]!);
      }
      if (delta) for (const index of delta.removed) rememberMetadata(index);
      const physicalSlots = resizeMetadata(previous.physicalSlots);
      const physicalGenerations = resizeMetadata(previous.physicalGenerations);
      const lastTransformFrame = resizeMetadata(previous.lastTransformFrame);
      const restoreRecordsCpu = restoreCpu;
      const priorEntry = previous;
      restoreCpu = () => {
        restoreRecordsCpu?.();
        for (const index of touched) {
          if (index >= priorEntry.count) continue;
          const values = metadata.get(index)!;
          priorEntry.physicalSlots[index] = values[0];
          priorEntry.physicalGenerations[index] = values[1];
          priorEntry.lastTransformFrame[index] = values[2];
        }
      };
      const bytes = this.packSource(
        source,
        { bytes: oldBytes, indices: packRetained, changed: changedMask },
        destination,
        touched
      );
      reservation = this.physical.reserve(addedCount);
      const requiredCount = this.physical.evidence().highWater;
      this.assertCapacity(requiredCount);
      if (requiredCount * GPU_INSTANCE_RECORD_STRIDE > this.buffer.size) {
        replacement = this.grow(requiredCount, command);
      }
      const view = new DataView(bytes.buffer);
      const oldView = new DataView(oldBytes.buffer, oldBytes.byteOffset, oldBytes.byteLength);
      let added = 0;
      for (const index of touched) {
        const old = retainedIndices[index]!;
        if (old < 0) {
          lastTransformFrame[index] = frameId;
          physicalSlots[index] = reservation.slots[added]!;
          physicalGenerations[index] = reservation.generations[added++]!;
          view.setUint32(
            index * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.motion_flags,
            GPU_INSTANCE_FLAGS.MotionInvalid,
            true
          );
        } else {
          const priorMetadata = metadata.get(old)!;
          physicalSlots[index] = priorMetadata[0];
          physicalGenerations[index] = priorMetadata[1];
          lastTransformFrame[index] = priorMetadata[2];
          if (changedMask && !changedMask.has(index)) continue;
          const oldRecord = oldOrdinals.get(old)!;
          // Unchanged transforms retain their existing same-frame motion facts.
          let unchanged = true;
          for (let byte = 0; byte < 48; byte++) {
            const offset = GPU_INSTANCE_RECORD_OFFSETS.current_affine + byte;
            if (
              bytes[index * GPU_INSTANCE_RECORD_STRIDE + offset] !==
              oldBytes[oldRecord * GPU_INSTANCE_RECORD_STRIDE + offset]
            ) {
              unchanged = false;
              break;
            }
          }
          if (
            unchanged &&
            (source.deformationRevisions?.[index] ?? 0) ===
              oldView.getUint32(
                oldRecord * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.dynamic_revision,
                true
              )
          ) {
            bytes.set(
              oldBytes.subarray(
                oldRecord * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.current_affine,
                (oldRecord + 1) * GPU_INSTANCE_RECORD_STRIDE
              ),
              index * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.current_affine
            );
            if (priorMetadata[2] !== frameId) {
              // Cross-frame unchanged instance: motion has settled to identity and valid
              // unless caller explicitly invalidated deformation motion on this publication.
              const deformationValid =
                source.deformationMotionValid === undefined || source.deformationMotionValid[index] !== 0;
              mat4.identity(this.motionScratch.previousFromCurrent);
              writeGpuInstanceAffineMatrix(
                bytes,
                index * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine,
                this.motionScratch.previousFromCurrent,
                0,
                "previousFromCurrent"
              );
              view.setUint32(
                index * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.motion_flags,
                deformationValid ? 0 : GPU_INSTANCE_FLAGS.MotionInvalid,
                true
              );
            }
          } else {
            lastTransformFrame[index] = frameId;
            // A second publication in the same logical frame must keep the
            // original previous transform, including its invalid-motion bit.
            if (metadata.get(old)![2] === frameId) {
              const flags = oldView.getUint32(
                oldRecord * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.motion_flags,
                true
              );
              if ((flags & GPU_INSTANCE_FLAGS.MotionInvalid) !== 0) {
                view.setUint32(
                  index * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.motion_flags,
                  flags,
                  true
                );
              } else {
                readGpuInstanceAffineMatrix(
                  this.motionScratch.current,
                  oldBytes,
                  oldRecord * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.current_affine
                );
                readGpuInstanceAffineMatrix(
                  this.motionScratch.previousFromCurrent,
                  oldBytes,
                  oldRecord * GPU_INSTANCE_RECORD_STRIDE +
                    GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine
                );
                mat4.multiply(
                  this.motionScratch.previous,
                  this.motionScratch.previousFromCurrent,
                  this.motionScratch.current
                );
                const valid = computePreviousFromCurrent(
                  this.motionScratch.previousFromCurrent,
                  source.currentTransforms,
                  this.motionScratch.previous,
                  index * 16,
                  0,
                  this.motionScratch
                );
                writeGpuInstanceAffineMatrix(
                  bytes,
                  index * GPU_INSTANCE_RECORD_STRIDE +
                    GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine,
                  this.motionScratch.previousFromCurrent,
                  0,
                  "previousFromCurrent"
                );
                view.setUint32(
                  index * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.motion_flags,
                  valid ? 0 : GPU_INSTANCE_FLAGS.MotionInvalid,
                  true
                );
              }
            }
          }
        }
      }
      this.stampPhysicalGenerations(bytes, physicalGenerations, touched);
      const removedSlots: number[] = [];
      const removedGenerations: number[] = [];
      const removedOrdinals = delta
        ? delta.removed
        : Uint32Array.from(
            Array.from({ length: previous.count }, (_, index) => index).filter(
              (index) => !retained.has(index)
            )
          );
      for (const old of removedOrdinals) {
        const values = metadata.get(old);
        removedSlots.push(values?.[0] ?? previous.physicalSlots[old]!);
        removedGenerations.push(values?.[1] ?? previous.physicalGenerations[old]!);
      }
      let calls = 0;
      let uploadedBytes = 0;
      if (
        physicalSlots.byteLength > previous.activeSlots.size ||
        physicalSlots.byteLength < previous.activeSlots.size / 4
      ) {
        activeSlots = this.createActiveSlots(physicalSlots, command);
        calls += Number(source.count > 0);
        uploadedBytes += physicalSlots.byteLength;
      } else {
        activeSlots = previous.activeSlots;
        const dirtySlots = touched.filter(
          (index) => index >= previous!.count || physicalSlots[index] !== metadata.get(index)![0]
        );
        dirtySlots.sort((left, right) => left - right);
        for (let ordinal = 0; ordinal < dirtySlots.length; ) {
          const first = dirtySlots[ordinal++]!;
          let end = first + 1;
          while (ordinal < dirtySlots.length && dirtySlots[ordinal] === end) {
            ordinal++;
            end++;
          }
          const size = (end - first) * 4;
          command.writeBuffer(activeSlots, first * 4, physicalSlots.buffer as ArrayBuffer, first * 4, size);
          recordGpuQueueUpload(this.device.queue, "GpuScene/active-slots", size);
          calls++;
          uploadedBytes += size;
        }
      }
      const candidate = {
        handle,
        activeSlots,
        groupIndex: null as InstanceGroupIndexEntry | null,
        physicalSlots,
        bytes,
        allDerivedDirty: previous.allDerivedDirty,
        changedDerivedLocals: null as Uint32Array | null,
        removedDerivedSlots: null as Uint32Array | null,
        derivedFlushed: false,
        derivedBackup: null as DerivedInstanceBackup | null
      };
      this.candidateDomain = candidate;
      const target = replacement?.next ?? this.buffer;
      const changedRecords: number[] = [];
      for (const index of touched) {
        const old = retainedIndices[index]!;
        if (changedMask && !changedMask.has(index) && old >= 0) continue;
        const oldRecord = oldOrdinals.get(old)!;
        let changed = old < 0;
        if (!changed) {
          for (let byte = 0; byte < GPU_INSTANCE_RECORD_STRIDE; byte++) {
            if (
              bytes[index * GPU_INSTANCE_RECORD_STRIDE + byte] !==
              oldBytes[oldRecord * GPU_INSTANCE_RECORD_STRIDE + byte]
            ) {
              changed = true;
              break;
            }
          }
        }
        if (changed) changedRecords.push(index);
      }
      changedRecords.sort((a, b) => physicalSlots[a]! - physicalSlots[b]!);
      const changedLocalArray = Uint32Array.from(changedRecords);
      const changedSlots = Uint32Array.from(changedRecords, (index) => physicalSlots[index]!);
      const changedBytes = copyRecords(bytes, changedLocalArray);
      calls += this.writeScatteredRecords(
        command,
        target,
        changedBytes,
        changedSlots,
        GPU_INSTANCE_RECORD_STRIDE
      );
      uploadedBytes += changedBytes.byteLength;
      calls += this.writeIdentities(
        command,
        replacement?.nextIdentity ?? this.identityBuffer,
        reservation.slots,
        reservation.generations,
        previous.slot,
        previous.generation,
        previous.nextLocalId
      );
      uploadedBytes += addedCount * GPU_INSTANCE_IDENTITY_STRIDE;
      const removed = Uint32Array.from(removedSlots);
      const removedLifetimes = Uint32Array.from(removedGenerations);
      candidate.changedDerivedLocals = changedLocalArray;
      candidate.removedDerivedSlots = removed;
      const zero = new Uint8Array(removed.length * GPU_INSTANCE_RECORD_STRIDE);
      calls += this.writeScatteredRecords(
        command,
        target,
        zero,
        removed.slice().sort(),
        GPU_INSTANCE_RECORD_STRIDE
      );
      uploadedBytes += zero.byteLength;
      const next: InstanceSetEntry = {
        ...previous,
        bytes,
        physicalSlots,
        physicalGenerations,
        activeSlots,
        groupIndex: null,
        dirtyGroupLocals: new Set(),
        pendingPatchDirtyLocals: null,
        pendingPatchGroupBackup: null,
        allDerivedDirty: false,
        dirtyDerivedLocals: new Set(),
        pendingPatchDirtyDerivedLocals: null,
        pendingPatchDerivedBackup: null,
        lastTransformFrame,
        count: source.count,
        nextLocalId,
        state: "resident"
      };
      const old = previous;
      const reserved = reservation;
      const growth = replacement;
      old.state = "pending-reconcile";
      command.observeSubmission({
        submitted: (fence) => {
          void fence.catch(() => {
            this.poisoned = true;
          });
          reserved.commit();
          old.state = "released";
          next.groupIndex = candidate.groupIndex;
          if (!candidate.derivedFlushed) {
            if (candidate.allDerivedDirty || old.dirtyDerivedLocals.size > 0) {
              next.allDerivedDirty = true;
            } else if (candidate.changedDerivedLocals !== null) {
              for (let i = 0; i < candidate.changedDerivedLocals.length; i++) {
                next.dirtyDerivedLocals.add(candidate.changedDerivedLocals[i]!);
              }
            }
            if (candidate.removedDerivedSlots !== null) {
              for (let i = 0; i < candidate.removedDerivedSlots.length; i++) {
                this.dirtyRemovedDerivedSlots.add(candidate.removedDerivedSlots[i]!);
              }
            }
          }
          candidate.derivedBackup = null;
          this.slots[old.slot]!.entry = next;
          this.candidateDomain = null;
          this.activeInstanceCount += next.count - old.count;
          this.logicalBytes += (next.count - old.count) * GPU_INSTANCE_RECORD_STRIDE;
          this.cpuShadowBytes +=
            next.bytes.byteLength + metadataBytes(next) - old.bytes.byteLength - metadataBytes(old);
          if (next.activeSlots !== old.activeSlots) {
            this.retireBuffer(old.activeSlots, fence);
          }
          this.retireGroupIndex(old.groupIndex, fence);
          old.groupIndex = null;
          if (growth) {
            this.commitReplacement(growth);
            this.resourceEpoch++;
          }
          this.contentRevision++;
          this.recordChanges([{ revision: this.contentRevision, physicalSlot: 0, kind: "structural", oldWorldAabb: null, newWorldAabb: null }]);
          this.publishedCursorCount = this.physical.evidence().highWater;
          this.pendingMutation = null;
          this.commitUpload({ calls, sourceBytes: uploadedBytes, uploadedBytes });
          void this.physical.retire(removed, removedLifetimes, fence).then(
            () => {
              this.publishedCursorCount = this.physical.evidence().highWater;
            },
            () => undefined
          );
        },
        aborted: () => {
          this.restoreDerivedBackup(candidate.derivedBackup);
          candidate.derivedBackup = null;
          restoreCpu?.();
          old.state = "resident";
          reserved.abort();
          this.candidateDomain = null;
          if (next.activeSlots !== old.activeSlots) {
            this.destroyBuffer(next.activeSlots);
          }
          this.destroyGroupIndex(candidate.groupIndex);
          candidate.groupIndex = null;
          if (growth) this.rollbackReplacement(growth);
          this.pendingMutation = null;
          this.abortedMutationCount++;
        },
        failed: () => {
          this.poisoned = true;
        }
      });
    } catch (error) {
      restoreCpu?.();
      reservation?.abort();
      if (activeSlots && activeSlots !== previous?.activeSlots) this.destroyBuffer(activeSlots);
      if (this.candidateDomain?.handle === handle) {
        this.destroyGroupIndex(this.candidateDomain.groupIndex);
      }
      if (replacement) this.rollbackReplacement(replacement);
      if (previous?.state === "pending-reconcile") previous.state = "resident";
      this.candidateDomain = null;
      this.pendingMutation = null;
      throw error;
    }
  }

  patch(
    handle: InstanceSetHandle,
    batch: InstancePatchBatch,
    command: GPUCommandContext | GpuSceneCommand
  ): InstancePatchResult {
    this.assertAlive();
    const entry = this.requireEntry(handle, "resident");
    assertU32(batch.frameId, "Patch frameId");
    const staticOrders = normalizeStaticPatch(batch.staticInstances, entry.count);
    const transformOrders = normalizePatch(
      batch.transforms?.indices,
      batch.transforms?.transforms,
      16,
      entry.count,
      "transform"
    );
    const materialOrders = normalizePatch(
      batch.materials?.indices,
      batch.materials?.materialHandles,
      1,
      entry.count,
      "material"
    );
    const visibilityOrders = normalizePatch(
      batch.visibility?.indices,
      batch.visibility?.flags,
      1,
      entry.count,
      "visibility"
    );
    if (
      batch.materials?.flags !== undefined &&
      batch.materials.flags.length !== batch.materials.materialHandles.length
    ) {
      throw new RangeError("material patch flags and materialHandles must match");
    }
    if (
      batch.materials?.windParams !== undefined &&
      batch.materials.windParams.length !== batch.materials.materialHandles.length
    ) {
      throw new RangeError("material patch windParams and materialHandles must match");
    }
    if (batch.transforms !== undefined) {
      for (let index = 0; index < batch.transforms.transforms.length; index++) {
        if (!Number.isFinite(batch.transforms.transforms[index])) {
          throw new RangeError(`transform patch value ${index} must be finite`);
        }
      }
    }
    for (const order of visibilityOrders) {
      assertU32(batch.visibility!.flags[order]!, `visibility flags[${order}]`);
    }
    if (
      staticOrders.length === 0 &&
      transformOrders.length === 0 &&
      materialOrders.length === 0 &&
      visibilityOrders.length === 0
    ) {
      this.stableNoopCount++;
      return Object.freeze({
        staticCount: 0,
        transformCount: 0,
        materialCount: 0,
        visibilityCount: 0,
        dirtyInstanceCount: 0,
        dirtySpanCount: 0,
        sourceBytes: 0,
        uploadedBytes: 0,
        density: 0
      });
    }
    this.assertMutation(command, "patch");
    entry.state = "pending-patch";

    const dirty = new Set<number>();
    for (const [indices, orders] of [
      [batch.staticInstances?.indices, staticOrders],
      [batch.transforms?.indices, transformOrders],
      [batch.materials?.indices, materialOrders],
      [batch.visibility?.indices, visibilityOrders]
    ] as const) {
      for (const order of orders) {
        dirty.add(indices![order]!);
      }
    }
    const dirtyIndices = Uint32Array.from(dirty).sort();
    const previousRecords = copyRecords(entry.bytes, dirtyIndices);
    const previousFrames = new Uint32Array(transformOrders.length);
    const transformIndices = batch.transforms?.indices;
    const transformValues = batch.transforms?.transforms;
    const materialIndices = batch.materials?.indices;
    const materialValues = batch.materials?.materialHandles;
    const materialFlags = batch.materials?.flags;
    const staticPatch = batch.staticInstances;
    const visibilityPatch = batch.visibility;
    const recordView = new DataView(entry.bytes.buffer, entry.bytes.byteOffset, entry.bytes.byteLength);

    try {
      for (const order of staticOrders) {
        const localIndex = staticPatch!.indices[order]!;
        const recordOffset = localIndex * GPU_INSTANCE_RECORD_STRIDE;
        if (staticPatch!.boundsSpheres !== undefined) {
          copyFiniteF32(
            recordView,
            recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_sphere,
            staticPatch!.boundsSpheres,
            order * 4,
            4,
            "static boundsSpheres"
          );
        }
        if (staticPatch!.boundsMin !== undefined) {
          copyFiniteF32(
            recordView,
            recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_min,
            staticPatch!.boundsMin,
            order * 3,
            3,
            "static boundsMin"
          );
        }
        if (staticPatch!.boundsMax !== undefined) {
          copyFiniteF32(
            recordView,
            recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_max,
            staticPatch!.boundsMax,
            order * 3,
            3,
            "static boundsMax"
          );
        }
        if (staticPatch!.debugIds !== undefined) {
          const debugId = staticPatch!.debugIds[order]!;
          assertU32(debugId, `static debugIds[${order}]`);
          recordView.setUint32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.debug_id, debugId, true);
        }
      }
      for (let cursor = 0; cursor < transformOrders.length; cursor++) {
        const order = transformOrders[cursor]!;
        const localIndex = transformIndices![order]!;
        previousFrames[cursor] = entry.lastTransformFrame[localIndex]!;
        const recordOffset = localIndex * GPU_INSTANCE_RECORD_STRIDE;
        const flagsOffset = recordOffset + GPU_INSTANCE_RECORD_OFFSETS.motion_flags;
        const previousFlags = recordView.getUint32(flagsOffset, true);
        const sameFrame = entry.lastTransformFrame[localIndex] === batch.frameId;
        let motionValid = false;
        if (sameFrame && (previousFlags & GPU_INSTANCE_FLAGS.MotionInvalid) !== 0) {
          // The prior-frame transform cannot be reconstructed from an invalid
          // motion record. Keep velocity disabled for the rest of this frame.
          mat4.identity(this.motionScratch.previousFromCurrent);
        } else {
          readGpuInstanceAffineMatrix(
            this.motionScratch.inverseCurrent,
            entry.bytes,
            recordOffset + GPU_INSTANCE_RECORD_OFFSETS.current_affine
          );
          if (sameFrame) {
            readGpuInstanceAffineMatrix(
              this.motionScratch.previous,
              entry.bytes,
              recordOffset + GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine
            );
            mat4.multiply(
              this.motionScratch.inverseCurrent,
              this.motionScratch.previous,
              this.motionScratch.inverseCurrent
            );
          }
          motionValid = computePreviousFromCurrent(
            this.motionScratch.previousFromCurrent,
            transformValues!,
            this.motionScratch.inverseCurrent,
            order * 16,
            0,
            this.motionScratch
          );
        }
        writeGpuInstanceAffineMatrix(
          entry.bytes,
          recordOffset + GPU_INSTANCE_RECORD_OFFSETS.current_affine,
          transformValues!,
          order * 16,
          `transforms[${order}]`
        );
        writeGpuInstanceAffineMatrix(
          entry.bytes,
          recordOffset + GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine,
          this.motionScratch.previousFromCurrent,
          0,
          `previousFromCurrent[${order}]`
        );
        recordView.setUint32(
          flagsOffset,
          (motionValid
            ? previousFlags & ~GPU_INSTANCE_FLAGS.MotionInvalid
            : previousFlags | GPU_INSTANCE_FLAGS.MotionInvalid) >>> 0,
          true
        );
        // Rigid motion changes only the affine pair. dynamic_revision identifies
        // shared vertex deformation; replacing it with a frame number would
        // invalidate rigid query coverage and erase an existing skin revision.
        entry.lastTransformFrame[localIndex] = batch.frameId;
      }
      const materialWindParams = batch.materials?.windParams;
      for (let cursor = 0; cursor < materialOrders.length; cursor++) {
        const order = materialOrders[cursor]!;
        const localIndex = materialIndices![order]!;
        const material = materialValues![order]!;
        assertU32(material, `materialHandles[${order}]`);
        recordView.setUint32(
          localIndex * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.material_handle,
          material,
          true
        );
        if (materialFlags !== undefined) {
          const flagsOffset = localIndex * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.flags;
          const previousFlags = recordView.getUint32(flagsOffset, true);
          const persistentFlags = previousFlags & ~GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK;
          const classificationFlags = materialFlags[order]! & GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK;
          recordView.setUint32(flagsOffset, (persistentFlags | classificationFlags) >>> 0, true);
        }
        if (materialWindParams !== undefined) {
          const windBits = materialWindParams[order]!;
          assertU32(windBits, `windParams[${order}]`);
          recordView.setUint32(
            localIndex * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.wind_params,
            windBits,
            true
          );
        }
      }
      for (const order of visibilityOrders) {
        const localIndex = visibilityPatch!.indices[order]!;
        const flagsOffset = localIndex * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.flags;
        const previousFlags = recordView.getUint32(flagsOffset, true);
        const flags = visibilityPatch!.flags[order]! & GPU_INSTANCE_VISIBILITY_FLAGS_MASK;
        recordView.setUint32(
          flagsOffset,
          ((previousFlags & ~GPU_INSTANCE_VISIBILITY_FLAGS_MASK) | flags) >>> 0,
          true
        );
      }

      const density = dirtyIndices.length / entry.count;
      let uploadedBytes = 0;
      let uploadCalls = 0;
      let staticUploadedBytes = 0;
      for (const order of staticOrders) {
        const localIndex = staticPatch!.indices[order]!;
        const writes: readonly [number, number, boolean][] = [
          [GPU_INSTANCE_RECORD_OFFSETS.bounds_sphere, 16, staticPatch!.boundsSpheres !== undefined],
          [GPU_INSTANCE_RECORD_OFFSETS.bounds_min, 12, staticPatch!.boundsMin !== undefined],
          [GPU_INSTANCE_RECORD_OFFSETS.bounds_max, 12, staticPatch!.boundsMax !== undefined],
          [GPU_INSTANCE_RECORD_OFFSETS.debug_id, 4, staticPatch!.debugIds !== undefined]
        ];
        for (const [fieldOffset, byteLength, enabled] of writes) {
          if (!enabled) continue;
          const localByteOffset = localIndex * GPU_INSTANCE_RECORD_STRIDE + fieldOffset;
          command.writeBuffer(
            this.buffer,
            entry.physicalSlots[localIndex]! * GPU_INSTANCE_RECORD_STRIDE + fieldOffset,
            entry.bytes.buffer,
            entry.bytes.byteOffset + localByteOffset,
            byteLength
          );
          recordGpuQueueUpload(this.device.queue, "GpuScene/patch-static", byteLength);
          uploadedBytes += byteLength;
          staticUploadedBytes += byteLength;
          uploadCalls++;
        }
      }
      let transformUploadedBytes = 0;
      for (let first = 0; first < transformOrders.length; ) {
        const localIndex = transformIndices![transformOrders[first]!]!;
        const firstSlot = entry.physicalSlots[localIndex]!;
        let end = first + 1;
        while (end < transformOrders.length && end - first < TRANSFORM_UPLOAD_RECORDS) {
          const at = transformIndices![transformOrders[end]!]!;
          if (at !== localIndex + end - first || entry.physicalSlots[at] !== firstSlot + end - first) {
            break;
          }
          end++;
        }
        // The CPU mirror owns every byte of these live records. Include the
        // intervening static fields only within a fully patched contiguous run;
        // neither neighboring instances nor their lineage are uploaded.
        const dynamicOffset = GPU_INSTANCE_RECORD_OFFSETS.current_affine;
        const byteLength = (end - first - 1) * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_DYNAMIC_RECORD_STRIDE;
        command.writeBuffer(
          this.buffer,
          firstSlot * GPU_INSTANCE_RECORD_STRIDE + dynamicOffset,
          entry.bytes.buffer,
          entry.bytes.byteOffset + localIndex * GPU_INSTANCE_RECORD_STRIDE + dynamicOffset,
          byteLength
        );
        transformUploadedBytes += byteLength;
        uploadCalls++;
        first = end;
      }
      if (transformUploadedBytes) {
        recordGpuQueueUpload(this.device.queue, "GpuScene/patch-transform", transformUploadedBytes);
        uploadedBytes += transformUploadedBytes;
      }
      for (const order of materialOrders) {
        const localIndex = materialIndices![order]!;
        const byteLength = materialFlags === undefined ? 4 : 8;
        const localByteOffset =
          localIndex * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.material_handle;
        command.writeBuffer(
          this.buffer,
          entry.physicalSlots[localIndex]! * GPU_INSTANCE_RECORD_STRIDE +
            GPU_INSTANCE_RECORD_OFFSETS.material_handle,
          entry.bytes.buffer,
          entry.bytes.byteOffset + localByteOffset,
          byteLength
        );
        recordGpuQueueUpload(this.device.queue, "GpuScene/patch-material", byteLength);
        uploadedBytes += byteLength;
        uploadCalls++;
        if (materialWindParams !== undefined) {
          const windLocalOffset =
            localIndex * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.wind_params;
          command.writeBuffer(
            this.buffer,
            entry.physicalSlots[localIndex]! * GPU_INSTANCE_RECORD_STRIDE +
              GPU_INSTANCE_RECORD_OFFSETS.wind_params,
            entry.bytes.buffer,
            entry.bytes.byteOffset + windLocalOffset,
            4
          );
          recordGpuQueueUpload(this.device.queue, "GpuScene/patch-material-wind", 4);
          uploadedBytes += 4;
          uploadCalls++;
        }
      }
      for (const order of visibilityOrders) {
        const localIndex = visibilityPatch!.indices[order]!;
        const localByteOffset = localIndex * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.flags;
        command.writeBuffer(
          this.buffer,
          entry.physicalSlots[localIndex]! * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.flags,
          entry.bytes.buffer,
          entry.bytes.byteOffset + localByteOffset,
          4
        );
        recordGpuQueueUpload(this.device.queue, "GpuScene/patch-visibility", 4);
        uploadedBytes += 4;
        uploadCalls++;
      }

      // Record touched local indices for lazy spatial-group refresh on demand;
      // keeps patch() write spans strictly scoped to the instance table.
      const affectsGroups =
        (staticOrders.length > 0 &&
          (staticPatch!.boundsMin !== undefined || staticPatch!.boundsMax !== undefined)) ||
        transformOrders.length > 0 ||
        (materialOrders.length > 0 && materialFlags !== undefined) ||
        visibilityOrders.length > 0;
      const pendingDirtyLocals: number[] = [];
      if (affectsGroups) {
        if (staticPatch !== undefined && (staticPatch.boundsMin !== undefined || staticPatch.boundsMax !== undefined)) {
          for (const order of staticOrders) {
            pendingDirtyLocals.push(staticPatch.indices[order]!);
          }
        }
        for (const order of transformOrders) {
          pendingDirtyLocals.push(transformIndices![order]!);
        }
        if (materialFlags !== undefined) {
          for (const order of materialOrders) {
            pendingDirtyLocals.push(materialIndices![order]!);
          }
        }
        for (const order of visibilityOrders) {
          pendingDirtyLocals.push(visibilityPatch!.indices[order]!);
        }
      }
      entry.pendingPatchDirtyLocals = pendingDirtyLocals.length > 0 ? pendingDirtyLocals : null;
      entry.pendingPatchGroupBackup = null;
      entry.pendingPatchDirtyDerivedLocals = dirtyIndices.length > 0 ? Array.from(dirtyIndices) : null;
      entry.pendingPatchDerivedBackup = null;

      const sourceBytes =
        staticUploadedBytes +
        transformOrders.length * 16 * 4 +
        materialOrders.length * ((materialFlags === undefined ? 4 : 8) + (materialWindParams === undefined ? 0 : 4)) +
        visibilityOrders.length * 4;
      const upload = { calls: uploadCalls, sourceBytes, uploadedBytes };
      const pendingRev = this.contentRevision + 1;
      const logEntries: GpuSceneChangeEntry[] = [];
      const prevOffsetByLocal = new Map<number, number>();
      for (let i = 0; i < dirtyIndices.length; i++) {
        prevOffsetByLocal.set(dirtyIndices[i]!, i * GPU_INSTANCE_RECORD_STRIDE);
      }
      let movMinX = Infinity;
      let movMinY = Infinity;
      let movMinZ = Infinity;
      let movMaxX = -Infinity;
      let movMaxY = -Infinity;
      let movMaxZ = -Infinity;
      const movBoxes: {
        readonly slot: number;
        readonly min: readonly [number, number, number];
        readonly max: readonly [number, number, number];
      }[] = [];
      let movBoxesOverflow = false;
      const expandMoving = (aabb: readonly [number, number, number, number, number, number] | null) => {
        if (aabb === null) return;
        const [x0, y0, z0, x1, y1, z1] = aabb;
        if (!Number.isFinite(x0) || !Number.isFinite(x1)) return;
        if (x0 < movMinX) movMinX = x0;
        if (y0 < movMinY) movMinY = y0;
        if (z0 < movMinZ) movMinZ = z0;
        if (x1 > movMaxX) movMaxX = x1;
        if (y1 > movMaxY) movMaxY = y1;
        if (z1 > movMaxZ) movMaxZ = z1;
      };
      const emitKind = (indices: Uint32Array | undefined, orders: ArrayLike<number>, kind: GpuSceneChangeKind) => {
        if (indices === undefined || orders.length === 0) return;
        const trackBounds = kind === "transform" || kind === "visibility";
        for (let k = 0; k < orders.length; k++) {
          const order = orders[k]!;
          const localIndex = indices[order]!;
          const physicalSlot = entry.physicalSlots[localIndex]!;
          const prevOff = prevOffsetByLocal.get(localIndex);
          const oldWorldAabb = prevOff !== undefined ? recordWorldAabb(previousRecords, prevOff) : null;
          const newWorldAabb = recordWorldAabb(entry.bytes, localIndex * GPU_INSTANCE_RECORD_STRIDE);
          if (trackBounds) {
            expandMoving(oldWorldAabb);
            expandMoving(newWorldAabb);
            if (!movBoxesOverflow) {
              let bx0 = Infinity, by0 = Infinity, bz0 = Infinity;
              let bx1 = -Infinity, by1 = -Infinity, bz1 = -Infinity;
              if (oldWorldAabb !== null && Number.isFinite(oldWorldAabb[0]) && Number.isFinite(oldWorldAabb[3])) {
                bx0 = oldWorldAabb[0]; by0 = oldWorldAabb[1]; bz0 = oldWorldAabb[2];
                bx1 = oldWorldAabb[3]; by1 = oldWorldAabb[4]; bz1 = oldWorldAabb[5];
              }
              if (newWorldAabb !== null && Number.isFinite(newWorldAabb[0]) && Number.isFinite(newWorldAabb[3])) {
                if (newWorldAabb[0] < bx0) bx0 = newWorldAabb[0];
                if (newWorldAabb[1] < by0) by0 = newWorldAabb[1];
                if (newWorldAabb[2] < bz0) bz0 = newWorldAabb[2];
                if (newWorldAabb[3] > bx1) bx1 = newWorldAabb[3];
                if (newWorldAabb[4] > by1) by1 = newWorldAabb[4];
                if (newWorldAabb[5] > bz1) bz1 = newWorldAabb[5];
              }
              if (bx0 <= bx1) {
                if (movBoxes.length < 8) {
                  movBoxes.push(Object.freeze({
                    slot: physicalSlot,
                    min: Object.freeze([bx0, by0, bz0] as const),
                    max: Object.freeze([bx1, by1, bz1] as const)
                  }));
                } else {
                  movBoxesOverflow = true;
                }
              }
            }
          }
          logEntries.push({ revision: pendingRev, physicalSlot, kind, oldWorldAabb, newWorldAabb });
        }
      };
      emitKind(batch.staticInstances?.indices, staticOrders, "transform");
      emitKind(batch.transforms?.indices, transformOrders, "transform");
      emitKind(batch.materials?.indices, materialOrders, "material");
      emitKind(batch.visibility?.indices, visibilityOrders, "visibility");
      const movingWorldBounds =
        movMinX <= movMaxX
          ? Object.freeze({
              min: Object.freeze([movMinX, movMinY, movMinZ] as const),
              max: Object.freeze([movMaxX, movMaxY, movMaxZ] as const),
              ...(!movBoxesOverflow && movBoxes.length > 0 ? { boxes: Object.freeze(movBoxes) } : {})
            })
          : null;
      const result = Object.freeze({
        staticCount: staticOrders.length,
        transformCount: transformOrders.length,
        materialCount: materialOrders.length,
        visibilityCount: visibilityOrders.length,
        dirtyInstanceCount: dirtyIndices.length,
        dirtySpanCount: uploadCalls,
        sourceBytes,
        uploadedBytes,
        density,
        movingWorldBounds
      });
      this.pendingChangeEntries = logEntries;
      command.observeSubmission({
        submitted: (fence) => {
          void fence.catch(() => {
            this.poisoned = true;
          });
          if (entry.state !== "pending-patch") return;
          entry.state = "resident";
          if (entry.pendingPatchDirtyLocals !== null && entry.groupIndex !== null) {
            for (let i = 0; i < entry.pendingPatchDirtyLocals.length; i++) {
              entry.dirtyGroupLocals.add(entry.pendingPatchDirtyLocals[i]!);
            }
          }
          entry.pendingPatchDirtyLocals = null;
          entry.pendingPatchGroupBackup = null;
          if (entry.pendingPatchDirtyDerivedLocals !== null) {
            for (let i = 0; i < entry.pendingPatchDirtyDerivedLocals.length; i++) {
              entry.dirtyDerivedLocals.add(entry.pendingPatchDirtyDerivedLocals[i]!);
            }
          }
          entry.pendingPatchDirtyDerivedLocals = null;
          entry.pendingPatchDerivedBackup = null;
          this.patchBatchCount++;
          this.patchedTransformCount += result.transformCount;
          this.patchedMaterialCount += result.materialCount;
          this.patchedStaticCount += result.staticCount;
          this.patchedVisibilityCount += result.visibilityCount;
          this.staticPatchBytes += staticUploadedBytes;
          this.transformPatchBytes += transformUploadedBytes;
          this.materialPatchBytes += result.materialCount * (materialFlags === undefined ? 4 : 8);
          this.visibilityPatchBytes += result.visibilityCount * 4;
          this.dirtySpanCount += result.dirtySpanCount;
          this.lastPatch = result;
          this.commitUpload(upload);
          this.contentRevision++;
          this.recordChanges(logEntries);
          this.pendingChangeEntries = null;
          this.pendingMutation = null;
          this.pendingMutationCommand = null;
        },
        aborted: () => {
          if (entry.state !== "pending-patch") return;
          restoreRecords(entry.bytes, dirtyIndices, previousRecords);
          this.rollbackPendingPatchGroups(entry);
          this.rollbackPendingPatchDerived(entry);
          for (let cursor = 0; cursor < transformOrders.length; cursor++) {
            const order = transformOrders[cursor]!;
            entry.lastTransformFrame[transformIndices![order]!] = previousFrames[cursor]!;
          }
          entry.state = "resident";
          this.abortedMutationCount++;
          this.pendingChangeEntries = null;
          this.pendingMutation = null;
          this.pendingMutationCommand = null;
        },
        failed: () => {
          this.pendingChangeEntries = null;
          this.poisoned = true;
        }
      });
      return result;
    } catch (error) {
      restoreRecords(entry.bytes, dirtyIndices, previousRecords);
      this.rollbackPendingPatchGroups(entry);
      for (let cursor = 0; cursor < transformOrders.length; cursor++) {
        const order = transformOrders[cursor]!;
        entry.lastTransformFrame[transformIndices![order]!] = previousFrames[cursor]!;
      }
      entry.state = "resident";
      this.pendingChangeEntries = null;
      this.pendingMutation = null;
      this.pendingMutationCommand = null;
      throw error;
    }
  }

  /** Swap only active ordinals. Live physical records and their lineage never
   * move; removal uploads zeroed retired records and changed active-list words. */
  remove(
    handle: InstanceSetHandle,
    indices: Uint32Array,
    command: GPUCommandContext | GpuSceneCommand
  ): void {
    const entry = this.requireEntry(handle, "resident");
    const selected = [...new Set(indices)].sort((a, b) => b - a);
    for (const index of selected) {
      if (index >= entry.count) {
        throw new RangeError("Instance removal index is outside the active domain");
      }
    }
    if (!selected.length) {
      return;
    }
    this.assertMutation(command, "remove");
    const touched = new Set<number>(selected);
    for (let i = 0; i < selected.length; i++) {
      touched.add(entry.count - i - 1);
    }
    const undoIndices = Uint32Array.from(touched);
    const undoRecords = copyRecords(entry.bytes, undoIndices);
    const undoSlots = Uint32Array.from(undoIndices, (i) => entry.physicalSlots[i]!);
    const undoGenerations = Uint32Array.from(undoIndices, (i) => entry.physicalGenerations[i]!);
    const undoFrames = Uint32Array.from(undoIndices, (i) => entry.lastTransformFrame[i]!);
    const removedSlots = new Uint32Array(selected.length);
    const removedGenerations = new Uint32Array(selected.length);
    const restore = () => {
      restoreRecords(entry.bytes, undoIndices, undoRecords);
      for (let i = 0; i < undoIndices.length; i++) {
        const at = undoIndices[i]!;
        entry.physicalSlots[at] = undoSlots[i]!;
        entry.physicalGenerations[at] = undoGenerations[i]!;
        entry.lastTransformFrame[at] = undoFrames[i]!;
      }
      entry.state = "resident";
      this.candidateDomain = null;
      this.pendingMutation = null;
    };
    let count = entry.count;
    try {
      entry.state = "pending-remove";
      const changedActive: number[] = [];
      for (let i = 0; i < selected.length; i++) {
        const at = selected[i]!;
        removedSlots[i] = entry.physicalSlots[at]!;
        removedGenerations[i] = entry.physicalGenerations[at]!;
        const tail = --count;
        if (at !== tail) {
          entry.bytes.copyWithin(
            at * GPU_INSTANCE_RECORD_STRIDE,
            tail * GPU_INSTANCE_RECORD_STRIDE,
            (tail + 1) * GPU_INSTANCE_RECORD_STRIDE
          );
          entry.physicalSlots[at] = entry.physicalSlots[tail]!;
          entry.physicalGenerations[at] = entry.physicalGenerations[tail]!;
          entry.lastTransformFrame[at] = entry.lastTransformFrame[tail]!;
          changedActive.push(at);
        }
      }
      const changedIndices = Uint32Array.from(changedActive).sort();
      const changedValues = Uint32Array.from(changedIndices, (i) => entry.physicalSlots[i]!);
      const activeCalls = this.writeScatteredRecords(
        command,
        entry.activeSlots,
        new Uint8Array(changedValues.buffer),
        changedIndices,
        4
      );
      const zero = new Uint8Array(selected.length * GPU_INSTANCE_RECORD_STRIDE);
      const clearCalls = this.writeScatteredRecords(
        command,
        this.buffer,
        zero,
        removedSlots.slice().sort(),
        GPU_INSTANCE_RECORD_STRIDE
      );
      const remainingSlots = entry.physicalSlots.subarray(0, count);
      const candidate = {
        handle,
        activeSlots: entry.activeSlots,
        groupIndex: null as InstanceGroupIndexEntry | null,
        physicalSlots: remainingSlots,
        bytes: entry.bytes,
        allDerivedDirty: entry.allDerivedDirty,
        changedDerivedLocals: null as Uint32Array | null,
        removedDerivedSlots: removedSlots,
        derivedFlushed: false,
        derivedBackup: null as DerivedInstanceBackup | null
      };
      this.candidateDomain = candidate;
      command.observeSubmission({
        submitted: (fence) => {
          void fence.catch(() => {
            this.poisoned = true;
          });
          if (entry.state !== "pending-remove") {
            return;
          }
          entry.state = "released";
          const nextEntry: InstanceSetEntry = {
            ...entry,
            count,
            groupIndex: candidate.groupIndex,
            dirtyGroupLocals: new Set(),
            pendingPatchDirtyLocals: null,
            pendingPatchGroupBackup: null,
            allDerivedDirty: !candidate.derivedFlushed && (entry.allDerivedDirty || entry.dirtyDerivedLocals.size > 0),
            dirtyDerivedLocals: new Set(),
            pendingPatchDirtyDerivedLocals: null,
            pendingPatchDerivedBackup: null,
            state: "resident"
          };
          if (!candidate.derivedFlushed) {
            for (let i = 0; i < removedSlots.length; i++) {
              this.dirtyRemovedDerivedSlots.add(removedSlots[i]!);
            }
          }
          candidate.derivedBackup = null;
          this.slots[entry.slot]!.entry = nextEntry;
          this.candidateDomain = null;
          this.pendingMutation = null;
          this.activeInstanceCount -= selected.length;
          this.logicalBytes -= zero.byteLength;
          const uploadBytes = zero.byteLength + changedValues.byteLength;
          this.commitUpload({
            calls: activeCalls + clearCalls,
            sourceBytes: uploadBytes,
            uploadedBytes: uploadBytes
          });
          this.retireGroupIndex(entry.groupIndex, command.gpuDone);
          entry.groupIndex = null;
          this.contentRevision++;
          this.recordChanges([{ revision: this.contentRevision, physicalSlot: 0, kind: "structural", oldWorldAabb: null, newWorldAabb: null }]);
          void this.physical.retire(removedSlots, removedGenerations, command.gpuDone).then(
            () => {
              this.publishedCursorCount = this.physical.evidence().highWater;
            },
            () => undefined
          );
        },
        aborted: () => {
          if (entry.state === "pending-remove") {
            this.restoreDerivedBackup(candidate.derivedBackup);
            candidate.derivedBackup = null;
            this.destroyGroupIndex(candidate.groupIndex);
            candidate.groupIndex = null;
            restore();
            this.abortedMutationCount++;
          }
        },
        failed: () => {
          this.poisoned = true;
        }
      });
    } catch (error) {
      if (this.candidateDomain?.handle === handle) {
        this.destroyGroupIndex(this.candidateDomain.groupIndex);
      }
      restore();
      throw error;
    }
  }

  release(handle: InstanceSetHandle, command: GPUCommandContext | GpuSceneCommand): void {
    this.assertMutation(command, "release");
    try {
      const entry = this.requireEntry(handle, "resident");
      this.pendingReleaseEntry = entry;
      entry.state = "pending-release";
      const zero = new Uint8Array(entry.count * GPU_INSTANCE_RECORD_STRIDE);
      const physicalSlots = entry.physicalSlots.subarray(0, entry.count);
      const physicalGenerations = entry.physicalGenerations.subarray(0, entry.count);
      const clearCalls = this.writeScatteredRecords(
        command,
        this.buffer,
        zero,
        physicalSlots,
        GPU_INSTANCE_RECORD_STRIDE
      );
      command.observeSubmission({
        submitted: (fence) => {
          void fence.catch(() => {
            this.poisoned = true;
          });
          if (entry.state !== "pending-release") return;
          entry.state = "released";
          const slot = this.slots[entry.slot]!;
          slot.entry = undefined;
          slot.generation = entry.generation;
          if (entry.generation < U32_MAX) this.freeSlots.push(entry.slot);
          this.instanceSetCount--;
          this.activeInstanceCount -= entry.count;
          this.logicalBytes -= zero.byteLength;
          this.commitUpload({
            calls: clearCalls,
            sourceBytes: zero.byteLength,
            uploadedBytes: zero.byteLength
          });
          this.cpuShadowBytes -= entry.bytes.byteLength + metadataBytes(entry);
          this.releaseCount++;
          this.contentRevision++;
          this.recordChanges([{ revision: this.contentRevision, physicalSlot: 0, kind: "structural", oldWorldAabb: null, newWorldAabb: null }]);
          this.pendingMutation = null;
          this.pendingReleaseEntry = null;
          void this.physical.retire(physicalSlots, physicalGenerations, command.gpuDone).then(
            () => {
              this.publishedCursorCount = this.physical.evidence().highWater;
            },
            () => undefined
          );
          this.retireBuffer(entry.activeSlots, command.gpuDone);
          this.retireGroupIndex(entry.groupIndex, command.gpuDone);
          entry.groupIndex = null;
          if (this.hotInstancesBuffer !== null) {
            for (let i = 0; i < physicalSlots.length; i++) {
              this.dirtyRemovedDerivedSlots.add(physicalSlots[i]!);
            }
          }
        },
        aborted: () => {
          if (entry.state !== "pending-release") return;
          entry.state = "resident";
          this.abortedMutationCount++;
          this.pendingMutation = null;
          this.pendingReleaseEntry = null;
        },
        failed: () => {
          this.poisoned = true;
        }
      });
    } catch (error) {
      this.pendingMutation = null;
      this.pendingReleaseEntry = null;
      throw error;
    }
  }

  bindings(): GpuSceneBindings {
    this.assertAlive();
    return Object.freeze({
      abiVersion: GPU_INSTANCE_ABI_VERSION,
      resourceEpoch: this.resourceEpoch,
      contentRevision: this.contentRevision,
      instances: this.buffer,
      identities: this.identityBuffer,
      recordStride: GPU_INSTANCE_RECORD_STRIDE,
      highWaterCount: this.publishedCursorCount,
      activeCount: this.activeInstanceCount
    });
  }

  /** Non-throwing companion of {@link queryBindings}: true when `command` may
   * read query bindings now (no uncommitted mutation, or `command` owns it).
   * Currentness predicates use this so a mutation owned by another command
   * (for example the frame a trailing transaction joins) reads as "stale"
   * instead of escaping as an exception. */
  queryBindingsReadable(command?: GPUCommandContext | GpuSceneCommand): boolean {
    return this.pendingMutation === null || (command !== undefined && command === this.pendingMutationCommand);
  }

  /** Query captures the same frame-readable table used by this mutation's
   * consumers, including growth and new high-water slots. Another command must
   * wait for publication; it must never combine old counts with candidate bytes.
   * This is a GPU table copy contract, not a CPU walk of instance records. */
  queryBindings(command?: GPUCommandContext | GpuSceneCommand): GpuSceneQueryBindings {
    this.assertAlive();
    if (command !== undefined && (command.closed || command.device !== this.device)) {
      throw new Error("Query source candidate requires its live mutation command");
    }
    const pending = this.pendingMutation !== null;
    if (pending && (command === undefined || command !== this.pendingMutationCommand)) {
      throw new Error("Query source snapshot requires its mutation command or a committed GpuScene boundary");
    }
    const published = this.bindings();
    return Object.freeze({
      ...published,
      instances: pending ? (this.pendingReplacement?.next ?? this.buffer) : this.buffer,
      identities: pending
        ? (this.pendingReplacement?.nextIdentity ?? this.identityBuffer)
        : this.identityBuffer,
      highWaterCount: pending ? this.physical.evidence().highWater : this.publishedCursorCount,
      mutationSerial: this.mutationSerial
    });
  }

  /** Internal consumer/debug seam; not exported through Renderer. */
  domain(
    handle: InstanceSetHandle
  ): Readonly<{ activeSlots: GPUBuffer; physicalSlots: Uint32Array; count: number }> {
    const entry = this.requireEntry(
      handle,
      "pending",
      "resident",
      "pending-patch",
      "pending-append",
      "pending-remove",
      "pending-reconcile"
    );
    const domain = this.candidateDomain?.handle === handle ? this.candidateDomain : entry;
    const count = domain === entry ? entry.count : domain.physicalSlots.length;
    return Object.freeze({
      activeSlots: domain.activeSlots,
      physicalSlots: domain.physicalSlots.subarray(0, count),
      count
    });
  }

  /** Spatial 64-instance group index for coarse GPU frustum/shadow culling.
   * Built lazily on demand and updated incrementally from committed or in-flight patches. */
  instanceGroups(
    handle: InstanceSetHandle,
    command?: GPUCommandContext | GpuSceneCommand
  ): GpuInstanceGroupBindings {
    const entry = this.requireEntry(
      handle,
      "pending",
      "resident",
      "pending-patch",
      "pending-append",
      "pending-remove",
      "pending-reconcile"
    );
    if (this.candidateDomain?.handle === handle) {
      if (this.candidateDomain.groupIndex === null) {
        this.candidateDomain.groupIndex = this.createGroupIndex(
          this.candidateDomain.physicalSlots,
          this.candidateDomain.bytes,
          this.candidateDomain.physicalSlots.length
        );
      }
      const groupIndex = this.candidateDomain.groupIndex;
      return Object.freeze({
        groups: groupIndex.groups,
        members: groupIndex.members,
        groupCount: groupIndex.groupCount,
        highWater: this.physical.evidence().highWater,
        revision: groupIndex.revision
      });
    }
    if (entry.groupIndex === null) {
      entry.groupIndex = this.createGroupIndex(entry.physicalSlots, entry.bytes, entry.count);
      entry.dirtyGroupLocals.clear();
      entry.pendingPatchGroupBackup = null;
    } else if (entry.dirtyGroupLocals.size > 0 || entry.pendingPatchDirtyLocals !== null) {
      this.flushDirtyGroups(entry, command);
    }
    const groupIndex = entry.groupIndex;
    return Object.freeze({
      groups: groupIndex.groups,
      members: groupIndex.members,
      groupCount: groupIndex.groupCount,
      highWater: this.physical.evidence().highWater,
      revision: groupIndex.revision
    });
  }

  /**
   * Single world-scoped InstanceDelta publication for all views (Main, Transparent, Sun VSM,
   * Local VSM, Precipitation). Lazily allocates world-persistent 64 B `hotInstances` and
   * 64 B `worldBounds` buffers on first view request and flushes ONLY changed/removed physical
   * slots once per world delta; subsequent views in the same frame return in O(1) with 0 updates.
   */
  syncDerivedInstances(
    handle: InstanceSetHandle,
    command?: GPUCommandContext | GpuSceneCommand
  ): GpuDerivedInstanceBindings {
    const entry = this.requireEntry(
      handle,
      "pending",
      "resident",
      "pending-patch",
      "pending-append",
      "pending-remove",
      "pending-reconcile"
    );
    const pending = this.pendingMutation !== null;
    const activeMainBuffer = pending ? (this.pendingReplacement?.next ?? this.buffer) : this.buffer;
    const requiredSlots = Math.max(
      1,
      Math.ceil(Math.max(activeMainBuffer.size, this.buffer.size) / GPU_INSTANCE_RECORD_STRIDE)
    );
    if (this.hotInstancesBuffer === null || this.worldBoundsBuffer === null) {
      this.hotInstancesBuffer = this.createZeroBuffer(
        "GpuScene/world-hot-instances",
        requiredSlots * GPU_FRAME_INSTANCE_STRIDE
      );
      registerWorldHotInstancesBuffer(this.hotInstancesBuffer, this.hotInstanceGeneration);
      this.worldBoundsBuffer = this.createZeroBuffer(
        "GpuScene/world-instance-bounds",
        requiredSlots * GPU_WORLD_INSTANCE_BOUNDS_STRIDE
      );
      this.hotInstancesBytes = new Uint8Array(requiredSlots * GPU_FRAME_INSTANCE_STRIDE);
      this.worldBoundsBytes = new Uint8Array(requiredSlots * GPU_WORLD_INSTANCE_BOUNDS_STRIDE);
      this.dirtyRemovedDerivedSlots.clear();
      for (const slot of this.slots) {
        if (slot.entry !== undefined && slot.entry.state !== "released" && slot.entry.state !== "aborted") {
          slot.entry.allDerivedDirty = true;
          slot.entry.dirtyDerivedLocals.clear();
          slot.entry.pendingPatchDirtyDerivedLocals = null;
        }
      }
      if (this.candidateDomain !== null) {
        this.candidateDomain.allDerivedDirty = true;
        this.candidateDomain.derivedFlushed = false;
      }
    }

    const targetHot =
      pending && this.pendingReplacement?.nextHotInstances !== undefined
        ? this.pendingReplacement.nextHotInstances
        : this.hotInstancesBuffer;
    const targetBounds =
      pending && this.pendingReplacement?.nextWorldBounds !== undefined
        ? this.pendingReplacement.nextWorldBounds
        : this.worldBoundsBuffer;
    const targetSlots = Math.max(
      1,
      Math.floor(targetHot.size / GPU_FRAME_INSTANCE_STRIDE)
    );
    if (this.hotInstancesBytes === null || this.hotInstancesBytes.byteLength < targetSlots * GPU_FRAME_INSTANCE_STRIDE) {
      const nextHotBytes = new Uint8Array(targetSlots * GPU_FRAME_INSTANCE_STRIDE);
      if (this.hotInstancesBytes !== null) nextHotBytes.set(this.hotInstancesBytes);
      this.hotInstancesBytes = nextHotBytes;
    }
    if (
      this.worldBoundsBytes === null ||
      this.worldBoundsBytes.byteLength < targetSlots * GPU_WORLD_INSTANCE_BOUNDS_STRIDE
    ) {
      const nextBoundsBytes = new Uint8Array(targetSlots * GPU_WORLD_INSTANCE_BOUNDS_STRIDE);
      if (this.worldBoundsBytes !== null) nextBoundsBytes.set(this.worldBoundsBytes);
      this.worldBoundsBytes = nextBoundsBytes;
    }

    const hotBytes = this.hotInstancesBytes;
    const boundsBytes = this.worldBoundsBytes;
    const hotView = new DataView(hotBytes.buffer, hotBytes.byteOffset, hotBytes.byteLength);
    const boundsView = new DataView(boundsBytes.buffer, boundsBytes.byteOffset, boundsBytes.byteLength);

    const candidate = this.candidateDomain?.handle === handle ? this.candidateDomain : null;
    const isInFlight =
      candidate !== null || entry.state === "pending" || entry.state === "pending-patch";
    const activeBytes = candidate !== null ? candidate.bytes : entry.bytes;
    const activePhysicalSlots = candidate !== null ? candidate.physicalSlots : entry.physicalSlots;
    const activeCount = candidate !== null ? candidate.physicalSlots.length : entry.count;

    // 1. Collect dirty active local indices to pack.
    const dirtyLocalList: number[] = [];
    const seenLocals = new Set<number>();
    const pushLocal = (localIndex: number) => {
      if (localIndex >= 0 && localIndex < activeCount && !seenLocals.has(localIndex)) {
        seenLocals.add(localIndex);
        dirtyLocalList.push(localIndex);
      }
    };
    if (candidate !== null) {
      if (!candidate.derivedFlushed) {
        if (candidate.allDerivedDirty) {
          for (let i = 0; i < activeCount; i++) pushLocal(i);
        } else {
          for (const localIndex of entry.dirtyDerivedLocals) pushLocal(localIndex);
          if (candidate.changedDerivedLocals !== null) {
            for (let i = 0; i < candidate.changedDerivedLocals.length; i++) {
              pushLocal(candidate.changedDerivedLocals[i]!);
            }
          }
        }
      }
    } else if (entry.allDerivedDirty) {
      for (let i = 0; i < activeCount; i++) pushLocal(i);
    } else {
      for (const localIndex of entry.dirtyDerivedLocals) pushLocal(localIndex);
      if (entry.pendingPatchDirtyDerivedLocals !== null) {
        for (let i = 0; i < entry.pendingPatchDirtyDerivedLocals.length; i++) {
          pushLocal(entry.pendingPatchDirtyDerivedLocals[i]!);
        }
      }
    }

    // Map dirty locals -> unique physical slots being written.
    const writtenPhysSet = new Set<number>();
    for (let i = 0; i < dirtyLocalList.length; i++) {
      writtenPhysSet.add(activePhysicalSlots[dirtyLocalList[i]!]!);
    }

    // 2. Collect removed physical slots to zero (excluding any slot overwritten right now).
    const zeroPhysList: number[] = [];
    const seenZero = new Set<number>();
    const pushZero = (slot: number) => {
      if (slot >= 0 && slot < targetSlots && !writtenPhysSet.has(slot) && !seenZero.has(slot)) {
        seenZero.add(slot);
        zeroPhysList.push(slot);
      }
    };
    for (const slot of this.dirtyRemovedDerivedSlots) pushZero(slot);
    if (candidate !== null && !candidate.derivedFlushed && candidate.removedDerivedSlots !== null) {
      for (let i = 0; i < candidate.removedDerivedSlots.length; i++) {
        pushZero(candidate.removedDerivedSlots[i]!);
      }
    }

    let flushedSlots = 0;
    let zeroedSlots = 0;
    let uploadedBytes = 0;

    if (dirtyLocalList.length > 0 || zeroPhysList.length > 0) {
      // Save CPU mirror backup when flushing an in-flight transaction so abort restores cleanly.
      if (isInFlight) {
        const needsBackup =
          candidate !== null ? candidate.derivedBackup === null : entry.pendingPatchDerivedBackup === null;
        if (needsBackup) {
          const allBackupSlots: number[] = [];
          for (const slot of writtenPhysSet) {
            if (slot < targetSlots) allBackupSlots.push(slot);
          }
          for (let i = 0; i < zeroPhysList.length; i++) allBackupSlots.push(zeroPhysList[i]!);
          const previousHotBytes = new Uint8Array(allBackupSlots.length * GPU_FRAME_INSTANCE_STRIDE);
          const previousBoundsBytes = new Uint8Array(allBackupSlots.length * GPU_WORLD_INSTANCE_BOUNDS_STRIDE);
          for (let i = 0; i < allBackupSlots.length; i++) {
            const slot = allBackupSlots[i]!;
            previousHotBytes.set(
              hotBytes.subarray(slot * GPU_FRAME_INSTANCE_STRIDE, (slot + 1) * GPU_FRAME_INSTANCE_STRIDE),
              i * GPU_FRAME_INSTANCE_STRIDE
            );
            previousBoundsBytes.set(
              boundsBytes.subarray(slot * GPU_WORLD_INSTANCE_BOUNDS_STRIDE, (slot + 1) * GPU_WORLD_INSTANCE_BOUNDS_STRIDE),
              i * GPU_WORLD_INSTANCE_BOUNDS_STRIDE
            );
          }
          const backup: DerivedInstanceBackup = {
            physicalSlots: allBackupSlots,
            previousHotBytes,
            previousBoundsBytes
          };
          if (candidate !== null) candidate.derivedBackup = backup;
          else entry.pendingPatchDerivedBackup = backup;
        }
      }

      const srcView = new DataView(activeBytes.buffer, activeBytes.byteOffset, activeBytes.byteLength);
      const dirtyPhysSlots: number[] = [];
      for (let i = 0; i < dirtyLocalList.length; i++) {
        const localIndex = dirtyLocalList[i]!;
        const physSlot = activePhysicalSlots[localIndex]!;
        if (physSlot >= targetSlots) continue;
        packWorldDerivedInstanceSlot(
          srcView,
          localIndex * GPU_INSTANCE_RECORD_STRIDE,
          hotView,
          physSlot * GPU_FRAME_INSTANCE_STRIDE,
          boundsView,
          physSlot * GPU_WORLD_INSTANCE_BOUNDS_STRIDE,
          this.hotInstanceGeneration
        );
        dirtyPhysSlots.push(physSlot);
      }
      flushedSlots = dirtyPhysSlots.length;

      for (let i = 0; i < zeroPhysList.length; i++) {
        const physSlot = zeroPhysList[i]!;
        hotBytes.fill(0, physSlot * GPU_FRAME_INSTANCE_STRIDE, (physSlot + 1) * GPU_FRAME_INSTANCE_STRIDE);
        boundsBytes.fill(0, physSlot * GPU_WORLD_INSTANCE_BOUNDS_STRIDE, (physSlot + 1) * GPU_WORLD_INSTANCE_BOUNDS_STRIDE);
        dirtyPhysSlots.push(physSlot);
      }
      zeroedSlots = zeroPhysList.length;

      // Upload contiguous physical-slot runs in one coalesced pass.
      dirtyPhysSlots.sort((a, b) => a - b);
      for (let first = 0; first < dirtyPhysSlots.length; ) {
        const startSlot = dirtyPhysSlots[first]!;
        let end = first + 1;
        while (end < dirtyPhysSlots.length && dirtyPhysSlots[end] === startSlot + (end - first)) {
          end++;
        }
        const runSlots = end - first;
        const hotOffset = startSlot * GPU_FRAME_INSTANCE_STRIDE;
        const hotLen = runSlots * GPU_FRAME_INSTANCE_STRIDE;
        const boundsOffset = startSlot * GPU_WORLD_INSTANCE_BOUNDS_STRIDE;
        const boundsLen = runSlots * GPU_WORLD_INSTANCE_BOUNDS_STRIDE;
        if (command !== undefined) {
          command.writeBuffer(targetHot, hotOffset, hotBytes.buffer, hotBytes.byteOffset + hotOffset, hotLen);
          command.writeBuffer(targetBounds, boundsOffset, boundsBytes.buffer, boundsBytes.byteOffset + boundsOffset, boundsLen);
        } else {
          this.device.queue.writeBuffer(targetHot, hotOffset, hotBytes.buffer, hotBytes.byteOffset + hotOffset, hotLen);
          this.device.queue.writeBuffer(
            targetBounds,
            boundsOffset,
            boundsBytes.buffer,
            boundsBytes.byteOffset + boundsOffset,
            boundsLen
          );
        }
        uploadedBytes += hotLen + boundsLen;
        first = end;
      }

      recordGpuQueueUpload(this.device.queue, "GpuScene/world-derived-instances", uploadedBytes);
      this.derivedRevision++;
      this.derivedFlushCount++;
      this.derivedSlotUpdateCount += flushedSlots;
      this.derivedZeroedSlotCount += zeroedSlots;
      this.derivedUploadedBytes += uploadedBytes;
    }

    if (this.dirtyRemovedDerivedSlots.size > 0) {
      if (command !== undefined && isInFlight) {
        const readd = Array.from(this.dirtyRemovedDerivedSlots);
        command.observeSubmission({
          submitted: () => {},
          aborted: () => {
            for (let i = 0; i < readd.length; i++) this.dirtyRemovedDerivedSlots.add(readd[i]!);
          },
          failed: () => {}
        });
      }
      this.dirtyRemovedDerivedSlots.clear();
    }
    if (candidate !== null) {
      candidate.allDerivedDirty = false;
      candidate.changedDerivedLocals = null;
      candidate.removedDerivedSlots = null;
      candidate.derivedFlushed = true;
    } else {
      entry.allDerivedDirty = false;
      entry.dirtyDerivedLocals.clear();
      entry.pendingPatchDirtyDerivedLocals = null;
    }

    return Object.freeze({
      hotInstances: targetHot,
      worldBounds: targetBounds,
      instanceGeneration: this.hotInstanceGeneration,
      highWater: pending ? this.physical.evidence().highWater : this.publishedCursorCount,
      revision: this.derivedRevision,
      flushedSlots
    });
  }

  /** Diagnostics seam for R2.04 once-per-delta world publication verification. */
  derivedInstanceEvidence(): GpuDerivedInstanceEvidence {
    return Object.freeze({
      allocated: this.hotInstancesBuffer !== null && this.worldBoundsBuffer !== null,
      revision: this.derivedRevision,
      flushCount: this.derivedFlushCount,
      slotUpdateCount: this.derivedSlotUpdateCount,
      zeroedSlotCount: this.derivedZeroedSlotCount,
      uploadedBytes: this.derivedUploadedBytes
    });
  }

  /** Low-frequency query topology capture from the same admitted CPU records
   * as queryBindings(command). Never a GPU readback or visible-work decision. */
  queryGeometryKeys(handle: InstanceSetHandle, command?: GPUCommandContext): Uint32Array {
    this.queryBindings(command);
    const entry = this.requireEntry(
      handle,
      "pending",
      "resident",
      "pending-patch",
      "pending-append",
      "pending-remove",
      "pending-reconcile"
    );
    const domain = this.candidateDomain?.handle === handle ? this.candidateDomain : entry;
    const count = domain === entry ? entry.count : domain.physicalSlots.length;
    const view = new DataView(domain.bytes.buffer, domain.bytes.byteOffset, domain.bytes.byteLength);
    const keys = new Uint32Array(count * 3);
    for (let index = 0; index < count; index++) {
      const at = index * GPU_INSTANCE_RECORD_STRIDE;
      keys[index * 3] = view.getUint32(at + GPU_INSTANCE_RECORD_OFFSETS.product_table_slot, true);
      keys[index * 3 + 1] = view.getUint32(at + GPU_INSTANCE_RECORD_OFFSETS.geometry_generation, true);
      keys[index * 3 + 2] = view.getUint32(at + GPU_INSTANCE_RECORD_OFFSETS.geometry_record_index, true);
    }
    return keys;
  }

  /** Low-frequency CPU flag capture parallel to `queryGeometryKeys` for material-class auditing (0 GPU readback). */
  queryInstanceFlags(handle: InstanceSetHandle, command?: GPUCommandContext): Uint32Array {
    this.queryBindings(command);
    const entry = this.requireEntry(
      handle,
      "pending",
      "resident",
      "pending-patch",
      "pending-append",
      "pending-remove",
      "pending-reconcile"
    );
    const domain = this.candidateDomain?.handle === handle ? this.candidateDomain : entry;
    const count = domain === entry ? entry.count : domain.physicalSlots.length;
    const view = new DataView(domain.bytes.buffer, domain.bytes.byteOffset, domain.bytes.byteLength);
    const flags = new Uint32Array(count);
    for (let index = 0; index < count; index++) {
      flags[index] = view.getUint32(index * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.flags, true);
    }
    return flags;
  }

  /** Non-ABA identity proof for a material-only remap of an existing query.
   * Reads the same frame-admitted CPU instance records as the geometry keys. */
  queryInstanceLifetimeGenerations(handle: InstanceSetHandle, command?: GPUCommandContext): Uint32Array {
    this.queryBindings(command);
    const entry = this.requireEntry(
      handle, "pending", "resident", "pending-patch", "pending-append", "pending-remove", "pending-reconcile"
    );
    const domain = this.candidateDomain?.handle === handle ? this.candidateDomain : entry;
    const count = domain === entry ? entry.count : domain.physicalSlots.length;
    const view = new DataView(domain.bytes.buffer, domain.bytes.byteOffset, domain.bytes.byteLength);
    const generations = new Uint32Array(count);
    for (let i = 0; i < count; i++) {
      generations[i] = view.getUint32(i * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.instance_lifetime_generation, true);
    }
    return generations;
  }

  hasDomain(handle: InstanceSetHandle): boolean {
    const runtime = HANDLE_STATE.get(handle as object);
    const entry = runtime?.scene === this ? this.slots[runtime.slot]?.entry : undefined;
    return (
      !this.destroyed &&
      !this.poisoned &&
      entry !== undefined &&
      entry.generation === runtime!.generation &&
      entry.state !== "released" &&
      entry.state !== "aborted" &&
      entry.state !== "pending-release"
    );
  }

  /** Structural CPU metadata only. Used to build a frame-stable traversal
   * capacity plan; camera movement never calls this iterator. */
  *geometryTraversalMembers(handle: InstanceSetHandle): IterableIterator<Readonly<{
    instance: number; geometry: number; ordinal: number;
  }>> {
    const entry = this.requireEntry(handle, "pending", "resident", "pending-patch",
      "pending-append", "pending-remove", "pending-reconcile");
    const domain = this.candidateDomain?.handle === handle ? this.candidateDomain : entry;
    const count = domain === entry ? entry.count : domain.physicalSlots.length;
    const view = new DataView(domain.bytes.buffer, domain.bytes.byteOffset, domain.bytes.byteLength);
    for (let index = 0; index < count; index++) {
      const at = index * GPU_INSTANCE_RECORD_STRIDE;
      const flags = view.getUint32(at + GPU_INSTANCE_RECORD_OFFSETS.flags, true);
      // Inactive members can become active by a flags-only delta. Their seed
      // remains in the certificate; the GPU tests current flags each frame.
      if ((flags & GPU_INSTANCE_FLAGS.GeometryPending) !== 0) continue;
      yield { instance: domain.physicalSlots[index]!, ordinal: index,
        geometry: view.getUint32(at + GPU_INSTANCE_RECORD_OFFSETS.geometry_record_index, true) };
    }
  }

  /** Same admitted CPU columns as the frozen GPU instance upload. No readback
   * and no CPU LOD/occlusion decision. Pending patches are rolled back by their
   * existing command transaction; callers must not retain this across frames. */
  geometryTraversalRecords(handle: InstanceSetHandle): DataView {
    const entry = this.requireEntry(handle, "pending", "resident", "pending-patch",
      "pending-append", "pending-remove", "pending-reconcile");
    const domain = this.candidateDomain?.handle === handle ? this.candidateDomain : entry;
    return new DataView(domain.bytes.buffer, domain.bytes.byteOffset, domain.bytes.byteLength);
  }

  /** Cold device-recovery checkpoint from CPU truth, never GPU readback. */
  recoveryInstances(
    handle: InstanceSetHandle
  ): Pick<
    InstanceSource,
    "currentTransforms" | "boundsSpheres" | "boundsMin" | "boundsMax" | "flags" | "debugIds"
  > {
    const entry = this.requireEntry(handle, "resident");
    const currentTransforms = new Float32Array(entry.count * 16);
    const boundsSpheres = new Float32Array(entry.count * 4);
    const boundsMin = new Float32Array(entry.count * 3);
    const boundsMax = new Float32Array(entry.count * 3);
    const flags = new Uint32Array(entry.count);
    const debugIds = new Uint32Array(entry.count);
    const bytes = new DataView(entry.bytes.buffer, entry.bytes.byteOffset, entry.bytes.byteLength);
    for (let index = 0; index < entry.count; index++) {
      const offset = index * GPU_INSTANCE_RECORD_STRIDE;
      readGpuInstanceAffineMatrix(
        currentTransforms.subarray(index * 16, index * 16 + 16),
        entry.bytes,
        offset + GPU_INSTANCE_RECORD_OFFSETS.current_affine
      );
      for (let lane = 0; lane < 4; lane++) {
        boundsSpheres[index * 4 + lane] = bytes.getFloat32(
          offset + GPU_INSTANCE_RECORD_OFFSETS.bounds_sphere + lane * 4,
          true
        );
      }
      for (let lane = 0; lane < 3; lane++) {
        boundsMin[index * 3 + lane] = bytes.getFloat32(
          offset + GPU_INSTANCE_RECORD_OFFSETS.bounds_min + lane * 4,
          true
        );
        boundsMax[index * 3 + lane] = bytes.getFloat32(
          offset + GPU_INSTANCE_RECORD_OFFSETS.bounds_max + lane * 4,
          true
        );
      }
      flags[index] =
        bytes.getUint32(offset + GPU_INSTANCE_RECORD_OFFSETS.flags, true) &
        GPU_INSTANCE_VISIBILITY_FLAGS_MASK;
      debugIds[index] = bytes.getUint32(offset + GPU_INSTANCE_RECORD_OFFSETS.debug_id, true);
    }
    return { currentTransforms, boundsSpheres, boundsMin, boundsMax, flags, debugIds };
  }

  evidence(): GpuSceneEvidence {
    const physical = this.physical.evidence();
    const highWater = this.destroyed ? 0 : physical.highWater;
    let allBufferBytes = 0;
    let activeSlotBytes = 0;
    let shadowRecordBytes = 0;
    let shadowFrameBytes = 0;
    for (const buffer of this.ownedBuffers) {
      allBufferBytes += buffer.size;
    }
    for (const slot of this.slots) {
      if (slot.entry?.state === "resident" || slot.entry?.state === "pending-patch") {
        activeSlotBytes += slot.entry.activeSlots.size;
        shadowRecordBytes += slot.entry.bytes.byteLength;
        shadowFrameBytes += slot.entry.lastTransformFrame.byteLength;
      }
    }
    return Object.freeze({
      schemaVersion: 2,
      abiVersion: GPU_INSTANCE_ABI_VERSION,
      recordStride: GPU_INSTANCE_RECORD_STRIDE,
      staticRecordStride: GPU_INSTANCE_STATIC_RECORD_STRIDE,
      dynamicRecordStride: GPU_INSTANCE_DYNAMIC_RECORD_STRIDE,
      instanceSetCount: this.instanceSetCount,
      activeInstanceCount: this.activeInstanceCount,
      highWaterInstanceCount: highWater,
      logicalBytes: this.logicalBytes,
      residentBytes: highWater * GPU_INSTANCE_RECORD_STRIDE,
      allocatedBytes: allBufferBytes - this.retiringBytes,
      retiringBytes: this.retiringBytes,
      peakAllocatedBytes: this.peakAllocatedBytes,
      identityAllocatedBytes: this.destroyed ? 0 : this.identityBuffer.size,
      identityResidentBytes: highWater * GPU_INSTANCE_IDENTITY_STRIDE,
      activeSlotBytes,
      cpuAllocatorBytes: physical.cpuBytes,
      reclaimableBytes: physical.free * GPU_INSTANCE_RECORD_STRIDE,
      cpuShadowBytes: this.cpuShadowBytes + physical.cpuBytes,
      cpuStaticShadowBytes:
        (shadowRecordBytes / GPU_INSTANCE_RECORD_STRIDE) * GPU_INSTANCE_STATIC_RECORD_STRIDE,
      cpuDynamicShadowBytes:
        (shadowRecordBytes / GPU_INSTANCE_RECORD_STRIDE) * GPU_INSTANCE_DYNAMIC_RECORD_STRIDE +
        shadowFrameBytes,
      bulkInstantiateCount: this.bulkInstantiateCount,
      bulkInstanceCount: this.bulkInstanceCount,
      patchBatchCount: this.patchBatchCount,
      patchedTransformCount: this.patchedTransformCount,
      patchedMaterialCount: this.patchedMaterialCount,
      patchedStaticCount: this.patchedStaticCount,
      patchedVisibilityCount: this.patchedVisibilityCount,
      staticPatchBytes: this.staticPatchBytes,
      transformPatchBytes: this.transformPatchBytes,
      materialPatchBytes: this.materialPatchBytes,
      visibilityPatchBytes: this.visibilityPatchBytes,
      dirtySpanCount: this.dirtySpanCount,
      stableNoopCount: this.stableNoopCount,
      uploadCalls: this.uploadCalls,
      uploadSourceBytes: this.uploadSourceBytes,
      uploadedBytes: this.uploadedBytes,
      uploadPaddingBytes: 0,
      patchExpansionBytes: this.uploadedBytes - this.uploadSourceBytes,
      attemptedGrowCount: this.attemptedGrowCount,
      committedGrowCount: this.committedGrowCount,
      retiredBufferCount: this.retiredBufferCount,
      destroyedRetiredBufferCount: this.destroyedRetiredBufferCount,
      abortedMutationCount: this.abortedMutationCount,
      releaseCount: this.releaseCount,
      privateSubmitCount: 0,
      pendingMutation: this.pendingMutation,
      lastPatch: this.lastPatch
    });
  }

  get hasPendingMutation(): boolean {
    return this.pendingMutation !== null;
  }

  /** Internal once-per-frame profiler seam; values are deltas since the prior sample. */
  profilePatchByteDeltas(): Readonly<{
    staticPatchBytes: number;
    transformPatchBytes: number;
    materialPatchBytes: number;
    visibilityPatchBytes: number;
  }> {
    const result = Object.freeze({
      staticPatchBytes: this.staticPatchBytes - this.profiledStaticPatchBytes,
      transformPatchBytes: this.transformPatchBytes - this.profiledTransformPatchBytes,
      materialPatchBytes: this.materialPatchBytes - this.profiledMaterialPatchBytes,
      visibilityPatchBytes: this.visibilityPatchBytes - this.profiledVisibilityPatchBytes
    });
    this.profiledStaticPatchBytes = this.staticPatchBytes;
    this.profiledTransformPatchBytes = this.transformPatchBytes;
    this.profiledMaterialPatchBytes = this.materialPatchBytes;
    this.profiledVisibilityPatchBytes = this.visibilityPatchBytes;
    return result;
  }

  destroy(): void {
    if (this.destroyed) return;
    if (this.pendingMutation !== null && !this.deviceLost) {
      throw new Error("GpuScene cannot be destroyed during a pending mutation");
    }
    this.pendingMutation = null;
    this.pendingMutationCommand = null;
    this.pendingChangeEntries = null;
    this.destroyed = true;
    this.physical.destroy();
    for (const buffer of this.ownedBuffers) {
      this.destroyBuffer(buffer);
    }
    for (const slot of this.slots) {
      if (slot.entry !== undefined) {
        slot.entry.state = "released";
        this.destroyBuffer(slot.entry.activeSlots);
        this.destroyGroupIndex(slot.entry.groupIndex);
        slot.entry.groupIndex = null;
      }
      slot.entry = undefined;
    }
    this.freeSlots.length = 0;
    this.hotInstancesBuffer = null;
    this.worldBoundsBuffer = null;
    this.hotInstancesBytes = null;
    this.worldBoundsBytes = null;
    this.dirtyRemovedDerivedSlots.clear();
    this.activeInstanceCount = 0;
    this.instanceSetCount = 0;
    this.cpuShadowBytes = 0;
    this.logicalBytes = 0;
    this.retiringBytes = 0;
  }

  private packSource(
    source: InstanceSource,
    retained?: Readonly<{
      bytes: Uint8Array;
      indices: ReadonlyMap<number, number>;
      changed?: ReadonlySet<number>;
    }>,
    destination?: Uint8Array<ArrayBuffer>,
    selected?: readonly number[]
  ): Uint8Array<ArrayBuffer> {
    const bytes = destination ?? new Uint8Array(source.count * GPU_INSTANCE_RECORD_STRIDE);
    const view = new DataView(bytes.buffer);
    const retainedView =
      retained && new DataView(retained.bytes.buffer, retained.bytes.byteOffset, retained.bytes.byteLength);
    const geometryIdentities = source.geometryHandles.map((handle) =>
      this.assets.publicationIdentity(handle)
    );
    for (let ordinal = 0; ordinal < (selected?.length ?? source.count); ordinal++) {
      const index = selected?.[ordinal] ?? ordinal;
      const base = index * GPU_INSTANCE_RECORD_STRIDE;
      if (retained?.changed && !retained.changed.has(index) && (retained.indices.get(index) ?? -1) >= 0) {
        const oldBase = (retained.indices.get(index) ?? -1) * GPU_INSTANCE_RECORD_STRIDE;
        bytes.set(retained.bytes.subarray(oldBase, oldBase + GPU_INSTANCE_RECORD_STRIDE), base);
        continue;
      }
      const geometryLocal = source.geometryIndices[index]!;
      const geometryIdentity =
        source.virtualGeometry === undefined ? geometryIdentities[geometryLocal] : undefined;
      if (source.virtualGeometry === undefined && geometryIdentity === undefined) {
        throw new RangeError(`geometryIndices[${index}] is outside geometryHandles`);
      }
      view.setUint32(
        base + GPU_INSTANCE_RECORD_OFFSETS.geometry_record_index,
        source.virtualGeometry === undefined ? geometryIdentity!.slot : geometryLocal,
        true
      );
      view.setUint32(
        base + GPU_INSTANCE_RECORD_OFFSETS.geometry_generation,
        source.virtualGeometry === undefined
          ? geometryIdentity!.generation
          : (source.virtualGeometry.productGenerations?.[index] ?? source.virtualGeometry.productGeneration),
        true
      );
      view.setUint32(
        base + GPU_INSTANCE_RECORD_OFFSETS.product_table_slot,
        source.virtualGeometry === undefined
          ? 0
          : (source.virtualGeometry.productTableSlots?.[index] ?? source.virtualGeometry.productTableSlot),
        true
      );
      view.setUint32(
        base + GPU_INSTANCE_RECORD_OFFSETS.material_handle,
        source.materialHandles[index]!,
        true
      );
      let flags = source.flags?.[index] ?? DEFAULT_INSTANCE_SHADOW_FLAGS | GPU_INSTANCE_FLAGS.Active;
      if (source.virtualGeometry !== undefined) flags |= GPU_INSTANCE_FLAGS.VirtualGeometry;
      view.setUint32(base + GPU_INSTANCE_RECORD_OFFSETS.debug_id, source.debugIds?.[index] ?? index, true);
      copyFiniteF32(
        view,
        base + GPU_INSTANCE_RECORD_OFFSETS.bounds_sphere,
        source.boundsSpheres,
        index * 4,
        4,
        "boundsSpheres"
      );
      if (source.boundsMin === undefined) {
        writeDefaultBounds(view, base + GPU_INSTANCE_RECORD_OFFSETS.bounds_min, -1);
      } else {
        copyFiniteF32(
          view,
          base + GPU_INSTANCE_RECORD_OFFSETS.bounds_min,
          source.boundsMin,
          index * 3,
          3,
          "boundsMin"
        );
      }
      if (source.boundsMax === undefined) {
        writeDefaultBounds(view, base + GPU_INSTANCE_RECORD_OFFSETS.bounds_max, 1);
      } else {
        copyFiniteF32(
          view,
          base + GPU_INSTANCE_RECORD_OFFSETS.bounds_max,
          source.boundsMax,
          index * 3,
          3,
          "boundsMax"
        );
      }
      const windBits = source.windParams === undefined ? 0 : source.windParams[index]!;
      assertU32(windBits, `windParams[${index}]`);
      view.setUint32(base + GPU_INSTANCE_RECORD_OFFSETS.wind_params, windBits, true);
      writeGpuInstanceAffineMatrix(
        bytes,
        base + GPU_INSTANCE_RECORD_OFFSETS.current_affine,
        source.currentTransforms,
        index * 16,
        "currentTransforms"
      );
      const old = retained?.indices.get(index) ?? -1;
      if (old >= 0 && source.deformationMotionValid === undefined) {
        const oldBase = old * GPU_INSTANCE_RECORD_STRIDE;
        let unchanged =
          (source.deformationRevisions?.[index] ?? 0) ===
          retainedView!.getUint32(oldBase + GPU_INSTANCE_RECORD_OFFSETS.dynamic_revision, true);
        for (let lane = 0; unchanged && lane < 48; lane++) {
          const offset = GPU_INSTANCE_RECORD_OFFSETS.current_affine + lane;
          unchanged = bytes[base + offset] === retained!.bytes[oldBase + offset];
        }
        if (unchanged) {
          view.setUint32(
            base + GPU_INSTANCE_RECORD_OFFSETS.flags,
            flags & ~GPU_INSTANCE_FLAGS.MotionInvalid,
            true
          );
          bytes.set(
            retained!.bytes.subarray(
              oldBase + GPU_INSTANCE_RECORD_OFFSETS.current_affine,
              oldBase + GPU_INSTANCE_RECORD_OFFSETS.instance_lifetime_generation
            ),
            base + GPU_INSTANCE_RECORD_OFFSETS.current_affine
          );
          continue;
        }
      }
      // Reconcile reads the committed transform directly from the sparse old
      // record. Avoid a 64N-byte temporary matrix column for a handful of edits.
      let previousMatrix = source.previousTransforms ?? source.currentTransforms;
      let previousOffset = index * 16;
      if (retained) {
        if (old >= 0) {
          readGpuInstanceAffineMatrix(
            this.motionScratch.previous,
            retained.bytes,
            old * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.current_affine
          );
          previousMatrix = this.motionScratch.previous;
          previousOffset = 0;
        } else previousMatrix = source.currentTransforms;
      }
      const motionValid = computePreviousFromCurrent(
        this.motionScratch.previousFromCurrent,
        source.currentTransforms,
        previousMatrix,
        index * 16,
        previousOffset,
        this.motionScratch
      );
      flags &= ~GPU_INSTANCE_FLAGS.MotionInvalid;
      view.setUint32(base + GPU_INSTANCE_RECORD_OFFSETS.flags, flags >>> 0, true);
      writeGpuInstanceAffineMatrix(
        bytes,
        base + GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine,
        this.motionScratch.previousFromCurrent,
        0,
        "previousFromCurrent"
      );
      view.setUint32(
        base + GPU_INSTANCE_RECORD_OFFSETS.dynamic_revision,
        source.deformationRevisions?.[index] ?? 0,
        true
      );
      const deformationMotionValid =
        source.deformationMotionValid === undefined || source.deformationMotionValid[index] !== 0;
      view.setUint32(
        base + GPU_INSTANCE_RECORD_OFFSETS.motion_flags,
        motionValid && deformationMotionValid ? 0 : GPU_INSTANCE_FLAGS.MotionInvalid,
        true
      );
    }
    return bytes;
  }

  private createActiveSlots(slots: Uint32Array, command: GPUCommandContext | GpuSceneCommand): GPUBuffer {
    const buffer = this.createBuffer({
      label: "GpuScene/world active slots",
      size: 2 ** Math.ceil(Math.log2(Math.max(1, slots.length))) * 4,
      usage: STORAGE_USAGE
    });
    try {
      if (slots.byteLength)
        command.writeBuffer(buffer, 0, slots.buffer as ArrayBuffer, slots.byteOffset, slots.byteLength);
      recordGpuQueueUpload(this.device.queue, "GpuScene/active-slots", slots.byteLength);
      return buffer;
    } catch (error) {
      this.destroyBuffer(buffer);
      throw error;
    }
  }

  private createGroupIndex(
    physicalSlots: Uint32Array,
    bytes: Uint8Array,
    count: number
  ): InstanceGroupIndexEntry {
    const cpu = buildInstanceGroupIndexCpu(physicalSlots, bytes, count);
    const groups = this.createBuffer({
      label: "GpuScene/spatial instance groups",
      size: cpu.groupBytes.byteLength,
      usage: STORAGE_USAGE,
      mappedAtCreation: true
    });
    let members: GPUBuffer | undefined;
    try {
      new Uint8Array(groups.getMappedRange()).set(cpu.groupBytes);
      groups.unmap();
      members = this.createBuffer({
        label: "GpuScene/spatial instance group members",
        size: cpu.memberPhysicalSlots.byteLength,
        usage: STORAGE_USAGE,
        mappedAtCreation: true
      });
      new Uint32Array(members.getMappedRange()).set(cpu.memberPhysicalSlots);
      members.unmap();
      return {
        groups,
        members,
        groupCount: cpu.groupCount,
        groupBytes: cpu.groupBytes,
        memberLocalOrdinals: cpu.memberLocalOrdinals,
        localToGroup: cpu.localToGroup,
        revision: ++this.groupIndexRevision
      };
    } catch (error) {
      this.destroyBuffer(groups);
      if (members !== undefined) {
        this.destroyBuffer(members);
      }
      throw error;
    }
  }

  private flushDirtyGroups(
    entry: InstanceSetEntry,
    command?: GPUCommandContext | GpuSceneCommand
  ): void {
    const groupIndex = entry.groupIndex;
    if (groupIndex === null || groupIndex.groupCount === 0) {
      entry.dirtyGroupLocals.clear();
      return;
    }
    const pendingLocals = entry.pendingPatchDirtyLocals;
    const seen = new Set<number>();
    const dirtyGroupIds: number[] = [];
    const addLocal = (localIndex: number) => {
      if (localIndex >= groupIndex.localToGroup.length) {
        return;
      }
      const groupId = groupIndex.localToGroup[localIndex]!;
      if (groupId >= 0 && !seen.has(groupId)) {
        seen.add(groupId);
        dirtyGroupIds.push(groupId);
      }
    };
    for (const localIndex of entry.dirtyGroupLocals) {
      addLocal(localIndex);
    }
    if (pendingLocals !== null) {
      for (let i = 0; i < pendingLocals.length; i++) {
        addLocal(pendingLocals[i]!);
      }
    }
    if (dirtyGroupIds.length === 0) {
      entry.dirtyGroupLocals.clear();
      return;
    }
    dirtyGroupIds.sort((left, right) => left - right);

    // Save pre-patch CPU group records if an in-flight patch is being flushed,
    // so an abort restores the exact prior CPU state cleanly.
    if (pendingLocals !== null && entry.pendingPatchGroupBackup === null) {
      const previousBytes = new Uint8Array(dirtyGroupIds.length * GPU_INSTANCE_GROUP_RECORD_STRIDE);
      for (let i = 0; i < dirtyGroupIds.length; i++) {
        const srcOffset = dirtyGroupIds[i]! * GPU_INSTANCE_GROUP_RECORD_STRIDE;
        previousBytes.set(
          groupIndex.groupBytes.subarray(srcOffset, srcOffset + GPU_INSTANCE_GROUP_RECORD_STRIDE),
          i * GPU_INSTANCE_GROUP_RECORD_STRIDE
        );
      }
      entry.pendingPatchGroupBackup = { groupIds: dirtyGroupIds.slice(), previousBytes };
    }

    const groupView = new DataView(groupIndex.groupBytes.buffer);
    const recordView = new DataView(entry.bytes.buffer, entry.bytes.byteOffset, entry.bytes.byteLength);
    for (let i = 0; i < dirtyGroupIds.length; i++) {
      recomputeInstanceGroupRecord(groupView, dirtyGroupIds[i]!, groupIndex.memberLocalOrdinals, recordView);
    }

    let uploadedBytes = 0;
    for (let first = 0; first < dirtyGroupIds.length; ) {
      const firstGroup = dirtyGroupIds[first]!;
      let end = first + 1;
      while (end < dirtyGroupIds.length && dirtyGroupIds[end] === firstGroup + (end - first)) {
        end++;
      }
      const byteOffset = firstGroup * GPU_INSTANCE_GROUP_RECORD_STRIDE;
      const byteLength = (end - first) * GPU_INSTANCE_GROUP_RECORD_STRIDE;
      if (command !== undefined) {
        command.writeBuffer(groupIndex.groups, byteOffset, groupIndex.groupBytes.buffer, byteOffset, byteLength);
      } else {
        this.device.queue.writeBuffer(
          groupIndex.groups,
          byteOffset,
          groupIndex.groupBytes.buffer,
          byteOffset,
          byteLength
        );
      }
      uploadedBytes += byteLength;
      first = end;
    }
    recordGpuQueueUpload(this.device.queue, "GpuScene/instance-groups", uploadedBytes);
    groupIndex.revision = ++this.groupIndexRevision;
    entry.dirtyGroupLocals.clear();
    entry.pendingPatchDirtyLocals = null;
  }

  private rollbackPendingPatchGroups(entry: InstanceSetEntry): void {
    const backup = entry.pendingPatchGroupBackup;
    if (backup !== null && entry.groupIndex !== null) {
      for (let i = 0; i < backup.groupIds.length; i++) {
        const dstOffset = backup.groupIds[i]! * GPU_INSTANCE_GROUP_RECORD_STRIDE;
        entry.groupIndex.groupBytes.set(
          backup.previousBytes.subarray(
            i * GPU_INSTANCE_GROUP_RECORD_STRIDE,
            (i + 1) * GPU_INSTANCE_GROUP_RECORD_STRIDE
          ),
          dstOffset
        );
      }
    }
    entry.pendingPatchDirtyLocals = null;
    entry.pendingPatchGroupBackup = null;
  }

  private restoreDerivedBackup(backup: DerivedInstanceBackup | null): void {
    if (backup === null || this.hotInstancesBytes === null || this.worldBoundsBytes === null) {
      return;
    }
    for (let i = 0; i < backup.physicalSlots.length; i++) {
      const slot = backup.physicalSlots[i]!;
      const hotDst = slot * GPU_FRAME_INSTANCE_STRIDE;
      const boundsDst = slot * GPU_WORLD_INSTANCE_BOUNDS_STRIDE;
      if (hotDst + GPU_FRAME_INSTANCE_STRIDE <= this.hotInstancesBytes.byteLength) {
        this.hotInstancesBytes.set(
          backup.previousHotBytes.subarray(
            i * GPU_FRAME_INSTANCE_STRIDE,
            (i + 1) * GPU_FRAME_INSTANCE_STRIDE
          ),
          hotDst
        );
      }
      if (boundsDst + GPU_WORLD_INSTANCE_BOUNDS_STRIDE <= this.worldBoundsBytes.byteLength) {
        this.worldBoundsBytes.set(
          backup.previousBoundsBytes.subarray(
            i * GPU_WORLD_INSTANCE_BOUNDS_STRIDE,
            (i + 1) * GPU_WORLD_INSTANCE_BOUNDS_STRIDE
          ),
          boundsDst
        );
      }
    }
  }

  private rollbackPendingPatchDerived(entry: InstanceSetEntry): void {
    this.restoreDerivedBackup(entry.pendingPatchDerivedBackup);
    entry.pendingPatchDirtyDerivedLocals = null;
    entry.pendingPatchDerivedBackup = null;
  }

  private destroyGroupIndex(index: InstanceGroupIndexEntry | null): void {
    if (index === null) {
      return;
    }
    this.destroyBuffer(index.groups);
    this.destroyBuffer(index.members);
  }

  private retireGroupIndex(index: InstanceGroupIndexEntry | null, fence: Promise<void>): void {
    if (index === null) {
      return;
    }
    this.retireBuffer(index.groups, fence);
    this.retireBuffer(index.members, fence);
  }

  private stampPhysicalGenerations(
    records: Uint8Array,
    generations: Uint32Array,
    selected?: readonly number[]
  ): void {
    const view = new DataView(records.buffer, records.byteOffset, records.byteLength);
    for (let ordinal = 0; ordinal < (selected?.length ?? generations.length); ordinal++) {
      const index = selected?.[ordinal] ?? ordinal;
      view.setUint32(
        index * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.instance_lifetime_generation,
        generations[index]!,
        true
      );
    }
  }

  private writeScatteredRecords(
    command: GPUCommandContext | GpuSceneCommand,
    target: GPUBuffer,
    bytes: Uint8Array,
    slots: Uint32Array,
    stride: number
  ): number {
    let calls = 0;
    for (let first = 0; first < slots.length; ) {
      let end = first + 1;
      while (end < slots.length && slots[end] === slots[end - 1]! + 1) end++;
      command.writeBuffer(
        target,
        slots[first]! * stride,
        bytes.buffer as ArrayBuffer,
        bytes.byteOffset + first * stride,
        (end - first) * stride
      );
      calls++;
      first = end;
    }
    recordGpuQueueUpload(this.device.queue, "GpuScene/records", bytes.byteLength);
    return calls;
  }

  private writeIdentities(
    command: GPUCommandContext | GpuSceneCommand,
    target: GPUBuffer,
    slots: Uint32Array,
    generations: Uint32Array,
    set: number,
    generation: number,
    local: number
  ): number {
    const words = new Uint32Array(slots.length * 4);
    for (let index = 0; index < slots.length; index++) {
      words.set([set, generations[index]!, local + index, generation], index * 4);
    }
    return this.writeScatteredRecords(
      command,
      target,
      new Uint8Array(words.buffer),
      slots,
      GPU_INSTANCE_IDENTITY_STRIDE
    );
  }

  private retireBuffer(buffer: GPUBuffer, fence: Promise<void>): void {
    this.retiringBytes += buffer.size;
    void fence.then(
      () => {
        if (this.destroyed) {
          return;
        }
        this.destroyBuffer(buffer);
        this.retiringBytes -= buffer.size;
      },
      () => undefined
    );
  }

  private grow(requiredCount: number, command: GPUCommandContext | GpuSceneCommand): BufferReplacement {
    const previous = this.buffer;
    const requiredBytes = requiredCount * GPU_INSTANCE_RECORD_STRIDE;
    const limit = this.storageLimit();
    let nextSize = Math.max(requiredBytes, previous.size + Math.max(previous.size >>> 1, 4096));
    nextSize = align4(Math.min(nextSize, limit));
    if (nextSize < requiredBytes) nextSize = requiredBytes;
    const next = this.createBuffer({
      label: `GpuScene/instances/grow-${nextSize}`,
      size: nextSize,
      usage: STORAGE_USAGE
    });
    const previousIdentity = this.identityBuffer;
    const previousHotInstances = this.hotInstancesBuffer ?? undefined;
    const previousWorldBounds = this.worldBoundsBuffer ?? undefined;
    const nextSlots = Math.ceil(nextSize / GPU_INSTANCE_RECORD_STRIDE);
    let nextIdentity: GPUBuffer | undefined;
    let nextHotInstances: GPUBuffer | undefined;
    let nextWorldBounds: GPUBuffer | undefined;
    try {
      nextIdentity = this.createZeroBuffer(
        "GpuScene/identity/grow",
        nextSlots * GPU_INSTANCE_IDENTITY_STRIDE
      );
      command.copyBufferToBuffer(previous, 0, next, 0, previous.size);
      command.copyBufferToBuffer(previousIdentity, 0, nextIdentity, 0, previousIdentity.size);
      if (previousHotInstances !== undefined && previousWorldBounds !== undefined) {
        nextHotInstances = this.createZeroBuffer(
          "GpuScene/world-hot-instances/grow",
          nextSlots * GPU_FRAME_INSTANCE_STRIDE
        );
        registerWorldHotInstancesBuffer(nextHotInstances, this.hotInstanceGeneration);
        nextWorldBounds = this.createZeroBuffer(
          "GpuScene/world-instance-bounds/grow",
          nextSlots * GPU_WORLD_INSTANCE_BOUNDS_STRIDE
        );
        command.copyBufferToBuffer(previousHotInstances, 0, nextHotInstances, 0, previousHotInstances.size);
        command.copyBufferToBuffer(previousWorldBounds, 0, nextWorldBounds, 0, previousWorldBounds.size);
      }
    } catch (cause) {
      this.destroyBuffer(next);
      if (nextIdentity !== undefined) {
        this.destroyBuffer(nextIdentity);
      }
      if (nextHotInstances !== undefined) {
        this.destroyBuffer(nextHotInstances);
      }
      if (nextWorldBounds !== undefined) {
        this.destroyBuffer(nextWorldBounds);
      }
      throw cause;
    }
    this.attemptedGrowCount++;
    this.peakAllocatedBytes = Math.max(
      this.peakAllocatedBytes,
      previous.size +
        next.size +
        previousIdentity.size +
        nextIdentity.size +
        (previousHotInstances?.size ?? 0) +
        (nextHotInstances?.size ?? 0) +
        (previousWorldBounds?.size ?? 0) +
        (nextWorldBounds?.size ?? 0) +
        this.retiringBytes
    );
    const replacement: BufferReplacement = {
      previous,
      next,
      previousIdentity,
      nextIdentity,
      ...(previousHotInstances !== undefined && nextHotInstances !== undefined
        ? { previousHotInstances, nextHotInstances }
        : {}),
      ...(previousWorldBounds !== undefined && nextWorldBounds !== undefined
        ? { previousWorldBounds, nextWorldBounds }
        : {})
    };
    this.pendingReplacement = replacement;
    return replacement;
  }

  private commitReplacement(replacement: BufferReplacement): void {
    this.pendingReplacement = null;
    this.buffer = replacement.next;
    this.identityBuffer = replacement.nextIdentity;
    if (replacement.nextHotInstances !== undefined) {
      this.hotInstancesBuffer = replacement.nextHotInstances;
    }
    if (replacement.nextWorldBounds !== undefined) {
      this.worldBoundsBuffer = replacement.nextWorldBounds;
    }
    this.committedGrowCount++;
    this.retiredBufferCount++;
    const retiredDelta =
      replacement.previous.size +
      replacement.previousIdentity.size +
      (replacement.previousHotInstances?.size ?? 0) +
      (replacement.previousWorldBounds?.size ?? 0);
    this.retiringBytes += retiredDelta;
    const destroy = (): void => {
      if (this.destroyed) {
        return;
      }
      this.destroyBuffer(replacement.previous);
      this.destroyBuffer(replacement.previousIdentity);
      if (replacement.previousHotInstances !== undefined) {
        this.destroyBuffer(replacement.previousHotInstances);
      }
      if (replacement.previousWorldBounds !== undefined) {
        this.destroyBuffer(replacement.previousWorldBounds);
      }
      this.retiringBytes -= retiredDelta;
      this.destroyedRetiredBufferCount++;
    };
    void this.device.queue.onSubmittedWorkDone().then(destroy, () => {
      this.poisoned = true;
    });
  }

  private rollbackReplacement(replacement: BufferReplacement): void {
    this.pendingReplacement = null;
    this.buffer = replacement.previous;
    this.identityBuffer = replacement.previousIdentity;
    if (replacement.previousHotInstances !== undefined) {
      this.hotInstancesBuffer = replacement.previousHotInstances;
    }
    if (replacement.previousWorldBounds !== undefined) {
      this.worldBoundsBuffer = replacement.previousWorldBounds;
    }
    this.destroyBuffer(replacement.next);
    this.destroyBuffer(replacement.nextIdentity);
    if (replacement.nextHotInstances !== undefined) {
      this.destroyBuffer(replacement.nextHotInstances);
    }
    if (replacement.nextWorldBounds !== undefined) {
      this.destroyBuffer(replacement.nextWorldBounds);
    }
  }

  private commitUpload(upload: MutationUpload): void {
    this.uploadCalls += upload.calls;
    this.uploadSourceBytes += upload.sourceBytes;
    this.uploadedBytes += upload.uploadedBytes;
  }

  private requireEntry(handle: InstanceSetHandle, ...states: EntryState[]): InstanceSetEntry {
    const runtime = HANDLE_STATE.get(handle as object);
    if (runtime === undefined || runtime.scene !== this) {
      throw new Error("InstanceSetHandle belongs to another GpuScene or is invalid");
    }
    const entry = this.slots[runtime.slot]?.entry;
    if (entry === undefined || entry.generation !== runtime.generation || !states.includes(entry.state)) {
      throw new Error("InstanceSetHandle is stale or not resident");
    }
    return entry;
  }

  private assertMutation(
    command: GPUCommandContext | GpuSceneCommand,
    kind: NonNullable<GpuSceneEvidence["pendingMutation"]>
  ): void {
    this.assertAlive();
    if (command.device !== this.device) {
      throw new Error("GpuScene command belongs to another GPUDevice");
    }
    if (command.closed === true) throw new Error("GpuScene command is already closed");
    if (
      this.pendingMutation === "release" &&
      kind === "instantiate" &&
      this.pendingMutationCommand === command
    ) {
      this.pendingMutation = "replace";
      this.mutationSerial++;
      return;
    }
    if (this.pendingMutation !== null) {
      throw new Error(`GpuScene already has a pending ${this.pendingMutation} mutation`);
    }
    this.pendingMutation = kind;
    this.mutationSerial++;
    this.pendingMutationCommand = command;
    if (kind === "release") this.pendingReleaseEntry = null;
  }

  private assertCapacity(requiredCount: number): void {
    assertU32(requiredCount, "Instance capacity");
    const requiredBytes = requiredCount * GPU_INSTANCE_RECORD_STRIDE;
    if (!Number.isSafeInteger(requiredBytes) || requiredBytes > this.storageLimit()) {
      throw new RangeError(
        `Instance table requires ${requiredBytes} bytes, adapter storage limit is ${this.storageLimit()}`
      );
    }
  }

  private storageLimit(): number {
    return Math.min(
      Number(this.device.limits.maxBufferSize ?? Number.MAX_SAFE_INTEGER),
      Number(this.device.limits.maxStorageBufferBindingSize ?? Number.MAX_SAFE_INTEGER)
    );
  }

  private createZeroBuffer(label: string, size: number): GPUBuffer {
    if (size > this.storageLimit()) throw new RangeError(`${label} exceeds adapter limit`);
    const buffer = this.createBuffer({
      label,
      size,
      usage: STORAGE_USAGE,
      mappedAtCreation: true
    });
    new Uint8Array(buffer.getMappedRange()).fill(0);
    buffer.unmap();
    return buffer;
  }

  private createBuffer(descriptor: GPUBufferDescriptor): GPUBuffer {
    const buffer = this.device.createBuffer(descriptor);
    this.ownedBuffers.add(buffer);
    let allocated = 0;
    for (const owned of this.ownedBuffers) {
      allocated += owned.size;
    }
    this.peakAllocatedBytes = Math.max(this.peakAllocatedBytes, allocated);
    if (this.resourceAccounting !== undefined) {
      this.accountedBuffers.set(
        buffer,
        this.resourceAccounting.created({
          kind: "buffer",
          category: "resident",
          owner: "GpuScene",
          bytes: descriptor.size,
          label: descriptor.label
        })
      );
    }
    return buffer;
  }

  private destroyBuffer(buffer: GPUBuffer): void {
    if (!this.ownedBuffers.delete(buffer)) {
      return;
    }
    const handle = this.accountedBuffers.get(buffer);
    if (handle !== undefined) {
      this.accountedBuffers.delete(buffer);
      this.resourceAccounting!.destroyed(handle);
    }
    buffer.destroy();
  }

  private assertAlive(): void {
    if (this.destroyed || this.poisoned) {
      throw new Error("GpuScene requires a live, unpoisoned device epoch");
    }
  }
}

function validateInstanceSource(source: InstanceSource, selected?: readonly number[]): void {
  assertU32(source.count, "Instance source count");
  if (source.motionFrameId !== undefined) {
    assertU32(source.motionFrameId, "Instance motion publication frame");
  }
  if (source.count > 0 && source.geometryHandles.length === 0 && source.virtualGeometry === undefined) {
    throw new RangeError("Instance source must reference at least one geometry handle");
  }
  if (source.geometryHandles.length !== 0 && source.virtualGeometry !== undefined) {
    throw new RangeError("Instance source cannot mix package and Product geometry references");
  }
  if (source.virtualGeometry !== undefined) {
    const product = source.virtualGeometry;
    if (
      !Number.isSafeInteger(product.productTableSlot) ||
      product.productTableSlot < 0 ||
      product.productTableSlot >= 0xffffffff ||
      !Number.isSafeInteger(product.productGeneration) ||
      product.productGeneration < 0 ||
      (product.productGeneration === 0 && product.productGenerations === undefined) ||
      product.productGeneration >= 0xffffffff ||
      !Number.isSafeInteger(product.assetCount) ||
      product.assetCount <= 0
    ) {
      throw new RangeError("Instance Product identity is invalid");
    }
    if ((product.productTableSlots === undefined) !== (product.productGenerations === undefined)) {
      throw new RangeError("Instance Product identity arrays must be supplied together");
    }
    if (product.productTableSlots !== undefined && product.productGenerations !== undefined) {
      assertLength(product.productTableSlots, source.count, "productTableSlots");
      assertLength(product.productGenerations, source.count, "productGenerations");
      for (let ordinal = 0; ordinal < (selected?.length ?? source.count); ordinal++) {
        const index = selected?.[ordinal] ?? ordinal;
        const slot = product.productTableSlots[index]!;
        const generation = product.productGenerations[index]!;
        if (
          slot >= 0xffffffff ||
          (generation === 0 && ((source.flags?.[index] ?? 0) & GPU_INSTANCE_FLAGS.GeometryPending) === 0) ||
          generation >= 0xffffffff
        ) {
          throw new RangeError(`Instance Product identity at ${index} is invalid`);
        }
      }
    }
  }
  assertLength(source.geometryIndices, source.count, "geometryIndices");
  assertLength(source.materialHandles, source.count, "materialHandles");
  assertLength(source.currentTransforms, source.count * 16, "currentTransforms");
  if (source.previousTransforms !== undefined) {
    assertLength(source.previousTransforms, source.count * 16, "previousTransforms");
  }
  if (source.deformationRevisions !== undefined)
    assertLength(source.deformationRevisions, source.count, "deformationRevisions");
  if (source.deformationMotionValid !== undefined)
    assertLength(source.deformationMotionValid, source.count, "deformationMotionValid");
  assertLength(source.boundsSpheres, source.count * 4, "boundsSpheres");
  if (source.boundsMin !== undefined) assertLength(source.boundsMin, source.count * 3, "boundsMin");
  if (source.boundsMax !== undefined) assertLength(source.boundsMax, source.count * 3, "boundsMax");
  if (source.windParams !== undefined) assertLength(source.windParams, source.count, "windParams");
  if (source.flags !== undefined) assertLength(source.flags, source.count, "flags");
  if (source.debugIds !== undefined) assertLength(source.debugIds, source.count, "debugIds");
}

function assertLength(value: ArrayLike<unknown>, expected: number, label: string): void {
  if (value.length !== expected) {
    throw new RangeError(`${label} length ${value.length} does not match ${expected}`);
  }
}

function normalizePatch(
  indices: Uint32Array | undefined,
  values: ArrayLike<unknown> | undefined,
  valueStride: number,
  instanceCount: number,
  label: string
): Uint32Array {
  if (indices === undefined && values === undefined) return new Uint32Array(0);
  if (indices === undefined || values === undefined) {
    throw new RangeError(`${label} patch requires both indices and values`);
  }
  if (values.length !== indices.length * valueStride) {
    throw new RangeError(`${label} patch value length does not match its indices`);
  }
  const orders = new Uint32Array(indices.length);
  for (let order = 0; order < indices.length; order++) {
    const index = indices[order]!;
    if (index >= instanceCount) {
      throw new RangeError(`${label} patch index ${index} is outside instance set`);
    }
    orders[order] = order;
  }
  orders.sort((left, right) => {
    const delta = indices[left]! - indices[right]!;
    return delta === 0 ? left - right : delta;
  });
  let write = 0;
  for (let read = 0; read < orders.length; ) {
    const index = indices[orders[read]!]!;
    let lastOrder = orders[read]!;
    read++;
    while (read < orders.length && indices[orders[read]!] === index) {
      lastOrder = orders[read]!;
      read++;
    }
    orders[write++] = lastOrder;
  }
  return orders.slice(0, write);
}

function normalizeStaticPatch(patch: InstanceStaticPatch | undefined, instanceCount: number): Uint32Array {
  if (patch === undefined) return new Uint32Array(0);
  const hasField =
    patch.boundsSpheres !== undefined ||
    patch.boundsMin !== undefined ||
    patch.boundsMax !== undefined ||
    patch.debugIds !== undefined;
  if (!hasField) throw new RangeError("static-instance patch requires at least one field");
  const orders = normalizePatch(patch.indices, patch.indices, 1, instanceCount, "static-instance");
  if (patch.boundsSpheres !== undefined) {
    assertLength(patch.boundsSpheres, patch.indices.length * 4, "static boundsSpheres");
  }

  if (patch.boundsMin !== undefined) {
    assertLength(patch.boundsMin, patch.indices.length * 3, "static boundsMin");
  }
  if (patch.boundsMax !== undefined) {
    assertLength(patch.boundsMax, patch.indices.length * 3, "static boundsMax");
  }
  if (patch.debugIds !== undefined) {
    assertLength(patch.debugIds, patch.indices.length, "static debugIds");
  }
  return orders;
}

function copyRecords(source: Uint8Array, indices: Uint32Array): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(indices.length * GPU_INSTANCE_RECORD_STRIDE);
  for (let cursor = 0; cursor < indices.length; cursor++) {
    const begin = indices[cursor]! * GPU_INSTANCE_RECORD_STRIDE;
    result.set(
      source.subarray(begin, begin + GPU_INSTANCE_RECORD_STRIDE),
      cursor * GPU_INSTANCE_RECORD_STRIDE
    );
  }
  return result;
}

function restoreRecords(destination: Uint8Array, indices: Uint32Array, records: Uint8Array): void {
  for (let cursor = 0; cursor < indices.length; cursor++) {
    destination.set(
      records.subarray(cursor * GPU_INSTANCE_RECORD_STRIDE, (cursor + 1) * GPU_INSTANCE_RECORD_STRIDE),
      indices[cursor]! * GPU_INSTANCE_RECORD_STRIDE
    );
  }
}

function copyFiniteF32(
  view: DataView,
  destinationByteOffset: number,
  source: Float32Array,
  sourceOffset: number,
  count: number,
  label: string
): void {
  for (let index = 0; index < count; index++) {
    const value = source[sourceOffset + index]!;
    if (!Number.isFinite(value)) {
      throw new RangeError(`${label}[${sourceOffset + index}] must be finite`);
    }
    view.setFloat32(destinationByteOffset + index * 4, value, true);
  }
}

function writeDefaultBounds(view: DataView, byteOffset: number, value: number): void {
  view.setFloat32(byteOffset, value, true);
  view.setFloat32(byteOffset + 4, value, true);
  view.setFloat32(byteOffset + 8, value, true);
}

function assertU32(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > U32_MAX) {
    throw new RangeError(`${label} ${value} is outside the R2 u32 ABI`);
  }
}

function checkedAdd(left: number, right: number, label: string): number {
  const value = left + right;
  assertU32(value, label);
  return value;
}

function align4(value: number): number {
  return Math.ceil(value / 4) * 4;
}

function nextGeneration(value: number): number {
  if (value >= U32_MAX) {
    throw new RangeError("Instance set identity generation exhausted");
  }
  return value + 1;
}

function metadataBytes(entry: InstanceSetEntry): number {
  return (
    entry.physicalSlots.buffer.byteLength +
    entry.physicalGenerations.buffer.byteLength +
    entry.lastTransformFrame.buffer.byteLength
  );
}
