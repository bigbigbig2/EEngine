import type { ResourceAccounting, ResourceHandle } from "./ResourceAccounting.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { GPU_INSTANCE_IDENTITY_STRIDE, GPU_INSTANCE_RECORD_STRIDE, GPU_INSTANCE_RECORD_OFFSETS, GPU_INSTANCE_FLAGS } from "./GpuInstanceAbi.js";
import type { GpuScene, GpuSceneQueryBindings, InstanceSetHandle } from "./GpuScene.js";

/** One immutable copy of scene instance truth, shared by every query AS shard.
 * It contains no geometry payload and never selects camera-visible instances.
 * The caller retains this owner through the last query consumer fence. */
export interface GeometryQueryInstanceDelta {
  /** null means the exact full fallback. Empty means no changed ordinal in this domain. */
  readonly ordinals: readonly number[] | null;
  /** Material-only changes without a geometry/classification change do not rebuild AS. */
  readonly transformOrdinals: readonly number[] | null;
  /** Stable occupancy identity and spatially local movement permit a refit. */
  readonly refitEligible: boolean;
  readonly wpoMembershipChanged:boolean;
}

export class GeometryQueryInstanceSnapshot {
  // Internal exact production fallback comparator. No external setting or quality switch.
  static fullRefreshForComparison=false;
  static captureRefreshEvidence=false;
  private lastRefresh:{commandId:number,rows:number,identityRows:number,transformRows:number,refitEligible:boolean}|null=null;
  get lastRefreshEvidence(){return this.lastRefresh;}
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
  private pendingCount = 0;
  get pendingInstanceCount(): number {return this.pendingCount;}
  private countPendingFlags(flags:Uint32Array):number {
    let count=0;
    for(const value of flags)if((value&GPU_INSTANCE_FLAGS.GeometryPending)!==0)count++;
    return count;
  }
  private readonly ordinalByPhysicalSlot = new Map<number, number>();
  private refreshDelta: { readonly command: GPUCommandContext; readonly delta: GeometryQueryInstanceDelta } | null = null;

  deltaFor(command: GPUCommandContext): GeometryQueryInstanceDelta | null {
    return this.refreshDelta?.command === command ? this.refreshDelta.delta : null;
  }
  private publishedRevision: number | null = null;

  /** Latest committed GpuScene content revision reflected in this snapshot (updates on refreshInPlace). */
  get currentContentRevision(): number {
    return this.publishedRevision ?? this.contentRevision;
  }

  /** Exact read-only journal over the currently published query source. A
   * staged same-command source is visible; stale/aborted publication is not. */
  opticalChangesSince(revision:number,command:GPUCommandContext):ReturnType<GpuScene["changesSince"]>|null {
    if(!this.isCurrent(command)||!Number.isSafeInteger(revision)||revision<0||
       revision>this.currentContentRevision||
       this.scene.effectiveContentRevision(command)!==this.currentContentRevision)return null;
    const journal=this.scene.changesSince(revision,command);
    return journal.toRevision===this.currentContentRevision?journal:null;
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
    this.domain.physicalSlots.forEach((slot, ordinal) => this.ordinalByPhysicalSlot.set(slot, ordinal));
    this.geometryKeys = scene.queryGeometryKeys(world, mutationCommand);
    this.instanceFlags = scene.queryInstanceFlags(world, mutationCommand);
    this.pendingCount=this.countPendingFlags(this.instanceFlags);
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
    if (!this.valid || !this.copied || command.closed || command.device !== this.device ||
        !this.scene.hasDomain(this.world) || !this.scene.queryBindingsReadable(command)) return false;
    if (this.encodedCommand !== null && this.encodedCommand !== command && !this.encodedCommand.closed) return false;
    const nextDomain = this.scene.domain(this.world);
    const effectiveRev = this.scene.effectiveContentRevision(command);
    const priorRevision = this.currentContentRevision;
    const journal = typeof this.scene.changesSince === "function" ? this.scene.changesSince(priorRevision, command) : null;
    // Require a complete non-structural journal and unchanged physical tuple.
    // Aborted/replaced table admissions or missing revision entries always use
    // the already strict full geometry/lifetime proof, never a sparse guess.
    const revisions = journal?.kind === "ok" ? new Set(journal.entries.map(entry => entry.revision)) : null;
    const journalComplete = journal?.kind === "ok" && journal.toRevision === effectiveRev &&
      effectiveRev > priorRevision && revisions!.size === effectiveRev - priorRevision &&
      journal.entries.every(entry => entry.revision > priorRevision && entry.revision <= effectiveRev &&
        entry.kind !== "structural");
    const sparse = !GeometryQueryInstanceSnapshot.fullRefreshForComparison && this.canRefreshInPlace(command) && journalComplete &&
      typeof this.scene.geometryTraversalRecords === "function";
    let nextFlags: Uint32Array | null = null;
    let sparseFlags: { ordinal: number; prior: number; next: number }[] = [];
    let ordinals: number[] | null = null;
    let transformOrdinals: number[] | null = null;
    let refitEligible = false;
    let wpoMembershipChanged=true;
    if (sparse && journal?.kind === "ok") {
      refitEligible = true;
      wpoMembershipChanged=false;
      const changed = new Set<number>();
      const transformed = new Set<number>();
      for (const entry of journal.entries) {
        const ordinal = this.ordinalByPhysicalSlot.get(entry.physicalSlot);
        if (ordinal === undefined) continue;
        changed.add(ordinal);
        if (entry.kind !== "material") {
          transformed.add(ordinal);
          // Avoid preserving badly displaced Morton leaves; nonoverlapping
          // movement takes the original spatial rebuild. This is an execution
          // choice, not an approximation of the queried surface.
          const a=entry.oldWorldAabb,b=entry.newWorldAabb;
          if (a===null||b===null||[0,1,2].some(axis=>a[axis]!>b[axis+3]!||b[axis]!>a[axis+3]!))
            refitEligible=false;
        }
      }
      ordinals = [...changed].sort((a, b) => a - b);
      const records = this.scene.geometryTraversalRecords(this.world);
      for (const ordinal of ordinals) {
        const offset = ordinal * GPU_INSTANCE_RECORD_STRIDE;
        const previous = this.instanceFlags[ordinal]!;
        const next = records.getUint32(offset + GPU_INSTANCE_RECORD_OFFSETS.flags, true);
        // Geometry identity remains unchanged under a patch; additionally
        // verify the changed rows against the original lineage, not only hints.
        if (records.getUint32(offset + GPU_INSTANCE_RECORD_OFFSETS.product_table_slot,true) !== this.geometryKeys[ordinal*3] ||
            records.getUint32(offset + GPU_INSTANCE_RECORD_OFFSETS.geometry_generation,true) !== this.geometryKeys[ordinal*3+1] ||
            records.getUint32(offset + GPU_INSTANCE_RECORD_OFFSETS.geometry_record_index,true) !== this.geometryKeys[ordinal*3+2] ||
            records.getUint32(offset + GPU_INSTANCE_RECORD_OFFSETS.instance_lifetime_generation,true) !== this.lifetimeGenerations[ordinal]) return false;
        if (previous !== next) {
          const wpoFlags=GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.WindAnimated;
          if(((previous&wpoFlags)===wpoFlags) !== ((next&wpoFlags)===wpoFlags))wpoMembershipChanged=true;
          if (((previous ^ next) & (GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry | GPU_INSTANCE_FLAGS.GeometryPending)) !== 0)
            refitEligible=false;
          transformed.add(ordinal);
          sparseFlags.push({ordinal, prior: previous, next});
        }
      }
      transformOrdinals = [...transformed].sort((a,b) => a-b);
    } else {
      if (!proveMaterialRemap && !this.canRefreshInPlace(command)) return false;
      const same = (a: Uint32Array, b: Uint32Array): boolean =>
        a.length === b.length && a.every((value, i) => value === b[i]);
      if (nextDomain.count !== this.count || !same(nextDomain.physicalSlots, this.domain.physicalSlots) ||
          !same(this.scene.queryGeometryKeys(this.world, command), this.geometryKeys) ||
          !same(this.scene.queryInstanceLifetimeGenerations(this.world, command), this.lifetimeGenerations)) return false;
      nextFlags = this.scene.queryInstanceFlags(this.world, command);
      if (nextFlags.length !== this.instanceFlags.length) return false;
    }
    const current = this.scene.queryBindings(command);
    const prevSource = this.source;
    const prevPublished = this.publishedRevision;
    const prevDomain = this.domain;
    const prevFlags = nextFlags === null ? null : this.instanceFlags.slice();
    const prevPendingCount=this.pendingCount;
    this.source = current;
    if (nextFlags !== null) {
      const domain = this.scene.domain(this.world);
      this.domain = { ...domain, physicalSlots: domain.physicalSlots.slice() };
      this.instanceFlags.set(nextFlags);
      this.pendingCount=this.countPendingFlags(nextFlags);
    }
    for (const flag of sparseFlags) {
      this.instanceFlags[flag.ordinal] = flag.next;
      this.pendingCount+=Number((flag.next&GPU_INSTANCE_FLAGS.GeometryPending)!==0)-Number((flag.prior&GPU_INSTANCE_FLAGS.GeometryPending)!==0);
    }
    this.refreshDelta = {command, delta: {ordinals, transformOrdinals, refitEligible, wpoMembershipChanged}};
    command.onBeforeFinish.addOne(() => this.assertCurrent(command));
    this.publishedRevision = effectiveRev;
    this.encodedCommand = command;
    command.onFinished.addOne(() => {
      this.publishedRevision = this.scene.queryBindingsReadable()
        ? this.scene.queryBindings().contentRevision
        : effectiveRev;
      this.encodedCommand = null;
      this.refreshDelta = null;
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
        for (const flag of sparseFlags) this.instanceFlags[flag.ordinal] = flag.prior;
        this.pendingCount=prevPendingCount;
        this.refreshDelta = null;
        this.publishedRevision = prevPublished;
        this.encodedCommand = null;
      },
      failed: () => {
        this.poisoned = true;
      }
    });
    const copyCount = ordinals?.length ?? this.count;
    if(GeometryQueryInstanceSnapshot.captureRefreshEvidence){
      this.lastRefresh={commandId:command.id,rows:copyCount,identityRows:nextFlags!==null?copyCount:0,transformRows:transformOrdinals?.length??this.count,refitEligible};
    }
    for (let cursor = 0; cursor < copyCount; ) {
      const first = ordinals?.[cursor] ?? cursor;
      let end = cursor + 1;
      while (end < copyCount) {
        const previous = ordinals?.[end - 1] ?? end - 1;
        const next = ordinals?.[end] ?? end;
        if (next !== previous + 1 || this.domain.physicalSlots[next] !== this.domain.physicalSlots[previous]! + 1) break;
        end++;
      }
      const slot = this.domain.physicalSlots[first]!;
      command.copyBufferToBuffer(
        current.instances, slot * GPU_INSTANCE_RECORD_STRIDE,
        this.sourceSnapshot, first * GPU_INSTANCE_RECORD_STRIDE,
        (end - cursor) * GPU_INSTANCE_RECORD_STRIDE
      );
      if (nextFlags !== null) {
        command.copyBufferToBuffer(
          current.identities, slot * GPU_INSTANCE_IDENTITY_STRIDE,
          this.identitySnapshot, first * GPU_INSTANCE_IDENTITY_STRIDE,
          (end - cursor) * GPU_INSTANCE_IDENTITY_STRIDE
        );
      }
      cursor = end;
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
