import {
  WORLD_INSTANCE_HEADER_BYTES,
  WORLD_INSTANCE_STRIDE
} from "./WorldInstanceAbi.js";
import { geometryQuerySourceBytes } from "./GeometryQuerySourceAbi.js";
import type { ResourceAccounting, ResourceHandle } from "./ResourceAccounting.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { GpuScene, GpuSceneQueryBindings, InstanceSetHandle } from "./GpuScene.js";

/** One immutable copy of scene instance truth, shared by every query AS shard.
 * It contains no geometry payload and never selects camera-visible instances.
 * The caller retains this owner through the last query consumer fence. */
export class GeometryQueryInstanceSnapshot {
  readonly sourceSnapshot: GPUBuffer;

  readonly count: number;
  readonly geometryKeys: Uint32Array;
  readonly contentRevision: number;
  private readonly source: GpuSceneQueryBindings;
  private readonly domain: ReturnType<GpuScene["domain"]>;
  private readonly handles: ResourceHandle[] = [];
  private encodedCommand: GPUCommandContext | null = null;
  private copied = false;
  private publishedRevision: number | null = null;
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
    this.domain = scene.domain(world);
    this.count = this.domain.count;
    this.geometryKeys = scene.queryGeometryKeys(world, mutationCommand);
    this.contentRevision = this.source.contentRevision;
    const maximum = Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize);
    if (
      !Number.isSafeInteger(this.count) ||
      this.count < 0 ||
      geometryQuerySourceBytes(this.count) > maximum ||
      this.source.instances.size <
        WORLD_INSTANCE_HEADER_BYTES + this.source.highWaterCount * WORLD_INSTANCE_STRIDE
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
      this.sourceSnapshot = allocate("Geometry/query immutable source", geometryQuerySourceBytes(this.count));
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
    const current = this.scene.queryBindings(command);
    const domain = this.scene.domain(this.world);
    return (
      current.instances === this.source.instances &&
      current.contentRevision === (this.publishedRevision ?? this.contentRevision) &&
      domain.activeSlots === this.domain.activeSlots &&
      domain.count === this.count &&
      current.mutationSerial === this.source.mutationSerial
    );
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
      current.contentRevision !== this.contentRevision ||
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
      this.publishedRevision = this.scene.queryBindings().contentRevision;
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
    const header = new Uint32Array([this.count]);
    command.writeBuffer(this.sourceSnapshot, 0, header.buffer, 0, header.byteLength);
    this.scene.encodeQuerySnapshot(command, this.sourceSnapshot, this.domain.activeSlots, this.count);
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
    for (const handle of this.handles) {
      this.accounting!.destroyed(handle);
    }
  }
}
