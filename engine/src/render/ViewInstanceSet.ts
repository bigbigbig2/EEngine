import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { viewInstanceLayout } from "../gpu/ViewInstanceAbi.js";
import { registerViewInstanceWorld } from "../gpu/WorldInstanceArena.js";
import type { ResourceHandle } from "../gpu/ResourceAccounting.js";

/** One camera domain shared by opaque and BLEND. Light owns a separate set. */
export class ViewInstanceSet {
  readonly buffer: GPUBuffer;
  readonly layout: ReturnType<typeof viewInstanceLayout>;
  private readonly handle: ResourceHandle;
  private readonly releaseBudget: () => void;
  private references = 1;
  private command: GPUCommandContext | null = null;
  private epoch = 0;
  private destroyed = false;
  constructor(
    private readonly graphics: GraphicsContext,
    readonly world: GPUBuffer,
    capacity: number
  ) {
    this.layout = viewInstanceLayout(capacity);
    if (
      this.layout.bytes >
      Math.min(graphics.device.limits.maxBufferSize, graphics.device.limits.maxStorageBufferBindingSize)
    ) {
      throw new RangeError("Complete camera instance set exceeds negotiated binding capacity");
    }
    this.releaseBudget = graphics.reserveViewGeometry(this.layout.bytes);
    try {
      this.buffer = graphics.device.createBuffer({
        label: "View/physical-slot clip and stamp",
        size: this.layout.bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
    } catch (error) {
      this.releaseBudget();
      throw error;
    }
    registerViewInstanceWorld(this.buffer, world);
    this.handle = graphics.resource_accounting.created(
      {
        kind: "buffer",
        category: "transient",
        owner: "ViewInstanceSet",
        bytes: this.buffer.size,
        label: this.buffer.label
      },
      this.buffer
    );
  }
  retain(): this {
    if (this.destroyed) {
      throw new Error("View instance set destroyed");
    }
    this.references++;
    return this;
  }
  begin(command: GPUCommandContext, generation: number): boolean {
    if (this.destroyed) {
      throw new Error("View instance set destroyed");
    }
    if (this.command === command) {
      return false;
    }
    if (generation < 1 || generation >= 0xffffffff) {
      throw new RangeError("View instance epoch exhausted");
    }
    this.command = command;
    // Stamps are cleared only for first initialization/wrap. Normal frame uses stamp.
    if (this.epoch === 0 || generation <= this.epoch) {
      command.gpu_encoder.clearBuffer(this.buffer, this.layout.stamp, this.layout.capacity * 4);
    }
    this.epoch = generation;
    const words = new Uint32Array(16);
    words.set([this.layout.capacity, this.layout.clip / 4, this.layout.stamp / 4, 0, generation]);
    command.writeBuffer(this.buffer, 0, words.buffer, 0, words.byteLength);
    command.observeSubmission({
      submitted: () => {},
      aborted: () => {
        this.command = null;
        this.epoch = 0;
      },
      failed: () => {
        this.epoch = 0;
      }
    });
    return true;
  }
  destroy(): void {
    if (this.destroyed || --this.references !== 0) {
      return;
    }
    this.destroyed = true;
    this.graphics.resource_accounting.destroyed(this.handle);
    this.buffer.destroy();
    this.releaseBudget();
  }
}
