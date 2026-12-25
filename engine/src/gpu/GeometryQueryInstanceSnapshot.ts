import type { ResourceAccounting, ResourceHandle } from "./ResourceAccounting.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { GPU_INSTANCE_IDENTITY_STRIDE, GPU_INSTANCE_RECORD_STRIDE } from "./GpuInstanceAbi.js";
import type { GpuScene, GpuSceneQueryBindings, InstanceSetHandle } from "./GpuScene.js";

/** One immutable copy of scene instance truth, shared by every query AS shard.
 * It contains no geometry payload and never selects camera-visible instances.
 * The caller retains this owner through the last query consumer fence. */
export class GeometryQueryInstanceSnapshot {
  readonly sourceSnapshot: GPUBuffer;
  readonly identitySnapshot: GPUBuffer;
  readonly count: number;
  readonly geometryKeys: Uint32Array;
  readonly instanceFlags: Uint32Array;
  private readonly lifetimeGenerations: Uint32Array;
  readonly contentRevision: number;
  private source: GpuSceneQueryBindings;
  private domain: ReturnType<GpuScene["domain"]>;
  private readonly handles: ResourceHandle[] = [];
  private encodedCommand: GPUCommandContext | null = null;
  private copied = false;
  private publishedRevision: number | null = null;

  /** Latest committed GpuScene content revision reflected in this snapshot (updates on refreshInPlace). */
  get currentContentRevision(): number {
    return this.publishedRevision ?? this.contentRevision;
  }

  /** Compacted-ordinal -> GpuScene physical-slot mapping (length === this.count) for remapping physical-slot masks. */
  get physicalSlots(): Uint32Array {
    return this.domain.physicalSlots;
  }
  private destroyed = false;
  private references = 1;
  retain(): this {
    if (this.destroyed) throw new Error("Query snapshot is destroyed");
    this.references++;
    return this;
  }
  private poisoned = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly scene: GpuScene,
    private readonly world: InstanceSetHandle,
    private readonly accounting?: ResourceAccounting,
    private mutationCommand?: GPUCommandContext
  ) {
    this.source = scene.queryBindings(mutationCommand);
    const domain = scene.domain(world);
    // Physical slots are immutable snapshot truth, not a view into a mutable scene entry.
    this.domain = { ...domain, physicalSlots: domain.physicalSlots.slice() };
    this.count = this.domain.count;
    this.geometryKeys = scene.queryGeometryKeys(world, mutationCommand);
    this.instanceFlags = scene.queryInstanceFlags(world, mutationCommand);
    this.lifetimeGenerations = scene.queryInstanceLifetimeGenerations(world, mutationCommand);
    this.contentRevision = scene.effectiveContentRevision(mutationCommand);
    const maximum = Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize);
    if (
      !Number.isSafeInteger(this.count) ||
      this.count < 0 ||
      this.count * GPU_INSTANCE_RECORD_STRIDE > maximum ||
      this.source.instances.size < this.source.highWaterCount * GPU_INSTANCE_RECORD_STRIDE ||
      this.source.identities.size < this.source.highWaterCount * GPU_INSTANCE_IDENTITY_STRIDE
    ) {
      throw new RangeError("Query source snapshot exceeds the negotiated instance domain");
    }
    const buffers: GPUBuffer[] = [];
    const allocate = (label: string, bytes: number) => {
      const buffer = device.createBuffer({
        label,
        size: Math.max(4, bytes),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
      buffers.push(buffer);
      if (accounting !== undefined) {
        this.handles.push(
          accounting.created(
            {
              kind: "buffer",
              category: "transient",
              owner: "Geometry/query source snapshot",
              label,
              bytes: buffer.size
            },
            buffer
          )
        );
      }
      return buffer;
    };
    try {
      this.sourceSnapshot = allocate(
        "Geometry/query immutable source instances",
        Math.max(GPU_INSTANCE_RECORD_STRIDE, this.count * GPU_INSTANCE_RECORD_STRIDE)
      );
      this.identitySnapshot = allocate(
        "Geometry/query immutable instance lineage",
        Math.max(GPU_INSTANCE_IDENTITY_STRIDE, this.count * GPU_INSTANCE_IDENTITY_STRIDE)
      );
    } catch (error) {
      for (const buffer of buffers) {
        buffer.destroy();
      }
      for (const handle of this.handles) {
        accounting!.destroyed(handle);
      }
      throw error;
    }
    void device.lost.then(() => {
      this.references = 1;
      this.destroy();
    });
  }

  get valid(): boolean {
    return !this.destroyed && !this.poisoned;
  }

  /** Resource validity preserves a historical snapshot. New transport work
   * additionally requires the current scene publication; retaining old pages
   * cannot make a newly added raster occluder disappear from query truth. */
  assertCurrent(command: GPUCommandContext): void {
    if (!this.valid || command.closed || command.device !== this.device) {
      throw new Error("Query source requires its live current scene and command");
    }
    if (!this.isCurrent(command)) {
      throw new Error("GpuScene changed after query capture; prepare a fresh candidate");
    }
  }

  isCurrent(command: GPUCommandContext): boolean {
    if (
      !this.valid ||
      command.closed ||
      command.device !== this.device ||
      !this.scene.hasDomain(this.world)
    ) {
      return false;
    }
    // Another command's uncommitted GpuScene mutation means this capture is
    // already stale for `command`; a predicate must not throw for that.
    if (!this.scene.queryBindingsReadable(command)) {
      return false;
    }
    const current = this.scene.queryBindings(command);
    const effectiveRev = this.scene.effectiveContentRevision(command);
    const domain = this.scene.domain(this.world);
    return (
      current.instances === this.source.instances &&
      current.identities === this.source.identities &&
      effectiveRev === (this.publishedRevision ?? this.contentRevision) &&
      domain.activeSlots === this.domain.activeSlots &&
      domain.count === this.count &&
      current.mutationSerial === this.source.mutationSerial
    );
  }

  /** Cold failure detail only; no loosened currentness predicate or GPU readback. */
  staleReason(command: GPUCommandContext): string | null {
    if (!this.valid) return "invalid-snapshot";
    if (command.closed || command.device !== this.device) return "command-or-device";
    if (!this.scene.hasDomain(this.world)) return "world-domain-absent";
    if (!this.scene.queryBindingsReadable(command)) return "other-command-mutation";
    const current = this.scene.queryBindings(command);
    const domain = this.scene.domain(this.world);
    if (domain.count !== this.count) return "ordinal-count-change";
    if (domain.activeSlots !== this.domain.activeSlots) return "active-slot-table-change";
    if (current.instances !== this.source.instances) return "instance-table-change";
    if (current.identities !== this.source.identities) return "identity-table-change";
    if (this.scene.effectiveContentRevision(command) !== (this.publishedRevision ?? this.contentRevision)) return "content-revision-change";
    if (current.mutationSerial !== this.source.mutationSerial) return "mutation-serial-change";
    return null;
  }

  /** The first shard records the copy; other shards in that command share it.
   * A later command may only use the already submitted immutable snapshot. */
  encode(command: GPUCommandContext): void {
    if (!this.valid || command.closed || command.device !== this.device) {
      throw new Error("Query source snapshot requires its live device and command");
    }
    if (this.copied) {
      if (this.encodedCommand !== null && this.encodedCommand !== command && !this.encodedCommand.closed) {
        throw new Error("Query source snapshot has an unsubmitted producer");
      }
      return;
    }
    if (this.mutationCommand !== undefined && command !== this.mutationCommand) {
      throw new Error("Query source candidate must be copied in its mutation command");
    }
    const current = this.scene.queryBindings(this.mutationCommand);
    if (
      current.instances !== this.source.instances ||
      current.identities !== this.source.identities ||
      this.scene.effectiveContentRevision(this.mutationCommand) !== this.contentRevision ||
      this.scene.domain(this.world).activeSlots !== this.domain.activeSlots ||
      current.mutationSerial !== this.source.mutationSerial
    ) {
      throw new Error("GpuScene changed while preparing the query snapshot; prepare a fresh candidate");
    }
    this.encodedCommand = command;
    this.copied = true;
    command.onBeforeFinish.addOne(() => this.assertCurrent(command));
    // GpuScene registers its publication before consumers capture it. Capture
    // the committed revision after that callback; candidate admission itself
    // already checked buffer identity, count and the non-ABA mutation serial.
    command.onFinished.addOne(() => {
      // A trailing transaction finishes inside the frame it joins; that frame
      // may still hold its own uncommitted GpuScene mutation. This copy read
      // the committed table, so keep the captured revision: when the frame's
      // mutation commits, the revision moves and isCurrent() reports stale.
      this.publishedRevision = this.scene.queryBindingsReadable()
        ? this.scene.queryBindings().contentRevision
        : this.contentRevision;
      this.encodedCommand = null;
      this.mutationCommand = undefined;
    });
    command.observeSubmission({
      submitted: (fence) => {
        void fence.catch(() => {
          this.poisoned = true;
        });
      },
      aborted: () => this.destroy(),
      failed: () => {
        this.poisoned = true;
      }
    });
    for (let first = 0; first < this.count; ) {
      let end = first + 1;
      while (end < this.count && this.domain.physicalSlots[end] === this.domain.physicalSlots[end - 1]! + 1) {
        end++;
      }
      const slot = this.domain.physicalSlots[first]!;
      command.copyBufferToBuffer(
        this.source.instances,
        slot * GPU_INSTANCE_RECORD_STRIDE,
        this.sourceSnapshot,
        first * GPU_INSTANCE_RECORD_STRIDE,
        (end - first) * GPU_INSTANCE_RECORD_STRIDE
      );
      command.copyBufferToBuffer(
        this.source.identities,
        slot * GPU_INSTANCE_IDENTITY_STRIDE,
        this.identitySnapshot,
        first * GPU_INSTANCE_IDENTITY_STRIDE,
        (end - first) * GPU_INSTANCE_IDENTITY_STRIDE
      );
      first = end;
    }
  }

  /** Whether an in-place snapshot copy can update this generation without rebuilding leases (GI G3a). */
  canRefreshInPlace(command: GPUCommandContext): boolean {
    if (
      !this.valid ||
      !this.copied ||
      command.closed ||
      command.device !== this.device ||
      !this.scene.hasDomain(this.world) ||
      !this.scene.queryBindingsReadable(command)
    ) {
      return false;
    }
    const current = this.scene.queryBindings(command);
    const domain = this.scene.domain(this.world);
    return (
      current.instances === this.source.instances &&
      current.identities === this.source.identities &&
      domain.activeSlots === this.domain.activeSlots &&
      domain.count === this.count
    );
  }

  /** Re-copy the same physical instances; material publication may remap all
   * directory handles and replace the active-slot buffer without changing the
   * query's geometry. In that case prove every ordinal, Product generation and
   * lifetime before reusing the AS. No geometry/identity change is tolerated. */
  refreshInPlace(command: GPUCommandContext, proveMaterialRemap = false): boolean {
    let nextFlags: Uint32Array | null = null;
    if (!proveMaterialRemap) {
      if (!this.canRefreshInPlace(command)) return false;
    } else {
      if (!this.valid || !this.copied || command.closed || command.device !== this.device ||
          !this.scene.hasDomain(this.world) || !this.scene.queryBindingsReadable(command)) return false;
      const same = (a: Uint32Array, b: Uint32Array): boolean =>
        a.length === b.length && a.every((value, i) => value === b[i]);
      const nextDomain = this.scene.domain(this.world);
      if (nextDomain.count !== this.count || !same(nextDomain.physicalSlots, this.domain.physicalSlots) ||
          !same(this.scene.queryGeometryKeys(this.world, command), this.geometryKeys) ||
          !same(this.scene.queryInstanceLifetimeGenerations(this.world, command), this.lifetimeGenerations)) return false;
      nextFlags = this.scene.queryInstanceFlags(this.world, command);
      if (nextFlags.length !== this.instanceFlags.length) return false;
    }
    const current = this.scene.queryBindings(command);
    const effectiveRev = this.scene.effectiveContentRevision(command);
    const prevSource = this.source;
    const prevPublished = this.publishedRevision;
    const prevDomain = this.domain;
    const prevFlags = nextFlags === null ? null : this.instanceFlags.slice();
    this.source = current;
    if (nextFlags !== null) {
      const domain = this.scene.domain(this.world);
      this.domain = { ...domain, physicalSlots: domain.physicalSlots.slice() };
      this.instanceFlags.set(nextFlags);
      command.onBeforeFinish.addOne(() => this.assertCurrent(command));
    }
    this.publishedRevision = effectiveRev;
    this.encodedCommand = command;
    command.onFinished.addOne(() => {
      this.publishedRevision = this.scene.queryBindingsReadable()
        ? this.scene.queryBindings().contentRevision
        : effectiveRev;
      this.encodedCommand = null;
    });
    command.observeSubmission({
      submitted: (fence) => {
        void fence.catch(() => {
          this.poisoned = true;
        });
      },
      aborted: () => {
        this.source = prevSource;
        this.domain = prevDomain;
        if (prevFlags !== null) this.instanceFlags.set(prevFlags);
        this.publishedRevision = prevPublished;
        this.encodedCommand = null;
      },
      failed: () => {
        this.poisoned = true;
      }
    });
    for (let first = 0; first < this.count; ) {
      let end = first + 1;
      while (end < this.count && this.domain.physicalSlots[end] === this.domain.physicalSlots[end - 1]! + 1) {
        end++;
      }
      const slot = this.domain.physicalSlots[first]!;
      command.copyBufferToBuffer(
        current.instances,
        slot * GPU_INSTANCE_RECORD_STRIDE,
        this.sourceSnapshot,
        first * GPU_INSTANCE_RECORD_STRIDE,
        (end - first) * GPU_INSTANCE_RECORD_STRIDE
      );
      if (nextFlags !== null) {
        command.copyBufferToBuffer(
          current.identities, slot * GPU_INSTANCE_IDENTITY_STRIDE,
          this.identitySnapshot, first * GPU_INSTANCE_IDENTITY_STRIDE,
          (end - first) * GPU_INSTANCE_IDENTITY_STRIDE
        );
      }
      first = end;
    }
    return true;
  }

  /** Final successful consumer fence, pre-submit cancellation, or device loss. */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    if (--this.references !== 0) return;
    this.destroyed = true;
    this.encodedCommand = null;
    this.mutationCommand = undefined;
    this.sourceSnapshot.destroy();
    this.identitySnapshot.destroy();
    for (const handle of this.handles) {
      this.accounting!.destroyed(handle);
    }
  }
}
