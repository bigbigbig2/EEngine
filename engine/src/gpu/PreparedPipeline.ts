import { PipelineCompilationQueue } from "./PipelineCompilationQueue.js";

/** Exact native descriptor owned by its pass. No automatic compilation in encode,
 * no descriptor scan, and no GPU work. Repeated preparation shares one job. */
export class PreparedComputePipeline {
  private pipeline: GPUComputePipeline | null = null;
  private pending: Promise<void> | null = null;
  private readonly queue: PipelineCompilationQueue;

  constructor(
    private readonly device: GPUDevice,
    private readonly descriptor: GPUComputePipelineDescriptor
  ) {
    this.queue = PipelineCompilationQueue.forDevice(device);
  }

  prepare(): Promise<void> {
    this.queue.assertAlive();
    if (this.pipeline) {
      return Promise.resolve();
    }
    return (this.pending ??= this.queue
      .run(
        () => this.device.createComputePipelineAsync(this.descriptor),
        {
          label: this.descriptor.label ?? this.descriptor.compute.entryPoint ?? "compute",
          caller: "PreparedComputePipeline"
        }
      )
      .then((pipeline) => {
        this.queue.assertAlive();
        this.pipeline = pipeline;
      })
      .catch(async (cause: unknown) => {
        const mod = this.descriptor.compute.module;
        if (typeof mod.getCompilationInfo !== "function") throw cause;
        const info = await mod.getCompilationInfo();
        const errors = info.messages.filter((message) => message.type === "error");
        if (!errors.length) throw cause;
        throw new Error(
          `${this.descriptor.label ?? "Compute pipeline"}: ${errors
            .map((message) => `${message.lineNum}:${message.linePos} ${message.message}`)
            .join("\n")}`,
          { cause }
        );
      })
      .finally(() => {
        this.pending = null;
      }));
  }

  requirePrepared(): GPUComputePipeline {
    this.queue.assertAlive();
    if (!this.pipeline) {
      throw new Error(
        `Compute pipeline requires completed owner preparation: ${this.descriptor.label ?? this.descriptor.compute.entryPoint ?? ""}`
      );
    }
    return this.pipeline;
  }

  get isPrepared(): boolean {
    return this.pipeline !== null;
  }

  get label(): string {
    return this.descriptor.label ?? "";
  }
}

export class PreparedRenderPipeline {
  private pipeline: GPURenderPipeline | null = null;
  private pending: Promise<void> | null = null;
  private readonly queue: PipelineCompilationQueue;

  constructor(
    private readonly device: GPUDevice,
    private readonly descriptor: GPURenderPipelineDescriptor
  ) {
    this.queue = PipelineCompilationQueue.forDevice(device);
  }

  prepare(): Promise<void> {
    this.queue.assertAlive();
    if (this.pipeline) {
      return Promise.resolve();
    }
    return (this.pending ??= this.queue
      .run(
        () => this.device.createRenderPipelineAsync(this.descriptor),
        {
          label: this.descriptor.label ?? this.descriptor.vertex.entryPoint ?? "render",
          caller: "PreparedRenderPipeline"
        }
      )
      .then((pipeline) => {
        this.queue.assertAlive();
        this.pipeline = pipeline;
      })
      .catch(async (cause: unknown) => {
        const modules = new Set<GPUShaderModule>([this.descriptor.vertex.module]);
        if (this.descriptor.fragment) {
          modules.add(this.descriptor.fragment.module);
        }
        const lines: string[] = [];
        for (const module of modules) {
          if (typeof module.getCompilationInfo !== "function") continue;
          const info = await module.getCompilationInfo();
          for (const message of info.messages) {
            if (message.type === "error") {
              lines.push(`${message.lineNum}:${message.linePos} ${message.message}`);
            }
          }
        }
        if (lines.length === 0) {
          throw cause;
        }
        throw new Error(
          `${this.descriptor.label ?? "Render pipeline"}: ${lines.join("\n")}`,
          { cause }
        );
      })
      .finally(() => {
        this.pending = null;
      }));
  }

  requirePrepared(): GPURenderPipeline {
    this.queue.assertAlive();
    if (!this.pipeline) {
      throw new Error(
        `Render pipeline requires completed owner preparation: ${this.descriptor.label ?? this.descriptor.vertex.entryPoint ?? ""}`
      );
    }
    return this.pipeline;
  }

  get isPrepared(): boolean {
    return this.pipeline !== null;
  }

  get label(): string {
    return this.descriptor.label ?? "";
  }
}
