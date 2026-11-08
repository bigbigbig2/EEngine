import { PipelineCompilationQueue } from "../../../gpu/PipelineCompilationQueue.js";
import { beginNativeComputePass } from "../../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import { surfelGridWgsl } from "../../../shaders/surfel_grid.js";
import type { SurfelGiPool } from "./SurfelGiPool.js";

const entries = [
  "grid_clear",
  "grid_count",
  "grid_scan",
  "grid_collect",
  "grid_prefix_sums",
  "grid_merge",
  "grid_slot"
] as const;

export class SurfelGiGrid {
  readonly buffer: GPUBuffer;
  readonly frame: GPUBuffer;
  readonly cells: number;
  readonly segments: number;
  private constructor(
    readonly pool: SurfelGiPool,
    readonly cascades: number,
    buffer: GPUBuffer,
    frame: GPUBuffer,
    private readonly group: GPUBindGroup,
    private readonly pipelines: Readonly<Record<(typeof entries)[number], GPUComputePipeline>>
  ) {
    this.buffer = buffer;
    this.frame = frame;
    this.cells = 32768 * cascades;
    pool.account(buffer, "work-cache");
    pool.account(frame, "resident");
    this.segments = Math.ceil((this.cells + 1) / 512);
  }

  static async create(pool: SurfelGiPool, cascades: number): Promise<SurfelGiGrid> {
    if (!Number.isInteger(cascades) || cascades < 1 || cascades > 8) {
      throw new RangeError("Surfel GI cascades must be in [1, 8]");
    }
    const device = pool.device;
    const cells = 32768 * cascades;
    const bytes = ((cells + 1) * 65 + Math.ceil((cells + 1) / 512)) * 4;
    if (
      bytes > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize) ||
      device.limits.maxComputeInvocationsPerWorkgroup < 256 ||
      device.limits.maxComputeWorkgroupSizeX < 256
    ) {
      throw new RangeError("Surfel GI complete grid exceeds negotiated buffer/compute capacity");
    }
    const buffer = device.createBuffer({
      label: "SurfelGI/cascaded dense grid",
      size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    let frame: GPUBuffer | undefined;
    try {
      frame = device.createBuffer({
        label: "SurfelGI/grid frame",
        size: 64,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      const first = device.createBindGroupLayout({ entries: [] });
      const layout = device.createBindGroupLayout({
        entries: [
          ...[0, 1, 2].map((binding) => ({
            binding,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: "storage" as const }
          })),
          { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } }
        ]
      });
      const module = device.createShaderModule({
        label: "SurfelGI/donor grid",
        code: surfelGridWgsl(pool.layout, cascades)
      });
      const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [first, layout] });
      const pipelines = {} as Record<(typeof entries)[number], GPUComputePipeline>;
      for (const entryPoint of entries) {
        pipelines[entryPoint] = await PipelineCompilationQueue.forDevice(device).run(() => device.createComputePipelineAsync({
          label: `SurfelGI/${entryPoint}`,
          layout: pipelineLayout,
          compute: { module, entryPoint }
        }));
      }
      const group = device.createBindGroup({
        layout,
        entries: [pool.buffer, buffer, pool.control, frame].map((buffer, binding) => ({
          binding,
          resource: { buffer }
        }))
      });
      return new SurfelGiGrid(pool, cascades, buffer, frame, group, pipelines);
    } catch (error) {
      buffer.destroy();
      frame?.destroy();
      throw error;
    }
  }

  encode(command: GPUCommandContext, camera: readonly [number, number, number], parity: 0 | 1): void {
    const data = new ArrayBuffer(64),
      floats = new Float32Array(data),
      words = new Uint32Array(data);
    floats.set(camera, 0);
    floats.set(
      camera.map((value) => Math.floor(value / 0.2) * 0.2 + 0.001),
      4
    );
    words[8] = parity;
    command.uploadRegions([{ destination: this.frame, destinationOffset: 0, bytes: new Uint8Array(data) }]);
    const sizes = [
      Math.ceil((this.cells + 1) / 256),
      0,
      this.segments,
      Math.ceil(this.segments / 64),
      1,
      Math.ceil((this.cells + 1) / 256),
      0
    ];
    entries.forEach((entry, i) => {
      const pass = beginNativeComputePass(command, 234 + i, { label: `SurfelGI/${entry}` });
      pass.setBindGroup(1, this.group);
      pass.setPipeline(this.pipelines[entry]);
      if (entry === "grid_count" || entry === "grid_slot")
        pass.dispatchWorkgroupsIndirect(this.pool.indirect, 0);
      else pass.dispatchWorkgroups(sizes[i]!);
      pass.end();
    });
  }

  destroy(): void {
    this.pool.release(this.buffer);
    this.pool.release(this.frame);
  }
}
