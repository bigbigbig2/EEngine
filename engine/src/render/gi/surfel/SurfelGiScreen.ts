import { PipelineCompilationQueue } from "../../../gpu/PipelineCompilationQueue.js";
import { beginNativeComputePass } from "../../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { NativeSurfaceGeometry } from "../../surface/NativeSurface.js";
import { surfelFindMissingWgsl } from "../../../shaders/surfel_find_missing.js";
import { surfelResolveWgsl } from "../../../shaders/surfel_resolve.js";
import { GPU_MESHLET_WORK_QUEUE_HEADER_OFFSETS } from "../../../gpu/GpuMeshletRasterWorkAbi.js";
import type { SurfelGiPool } from "./SurfelGiPool.js";
import type { SurfelGiGrid } from "./SurfelGiGrid.js";

export interface SurfelGiScreenFrame {
  readonly geometry: NativeSurfaceGeometry;
  readonly visibility: GPUTextureView;
  readonly lifecycle: GPUBuffer;
  readonly instanceCapacity: number;
  readonly camera: readonly [number, number, number];
  readonly viewMatrix: ArrayLike<number>;
  readonly inverseViewProjection: ArrayLike<number>;
  readonly previousOrigin: readonly [number, number, number];
  readonly frame: number;
  readonly previousParity: 0 | 1;
  readonly parity: 0 | 1;
  readonly radialDepth?: boolean;
  readonly debug?: number;
  readonly diagnostics?: boolean;
}

export class SurfelGiScreen {
  readonly candidates: GPUBuffer;
  readonly diffuse: GPUTexture;
  readonly tiles: number;
  readonly diffuseView: GPUTextureView;
  private readonly groups: Array<{ identity: readonly unknown[]; geometry: GPUBindGroup }> = [];
  private constructor(
    readonly width: number,
    readonly height: number,
    private readonly pool: SurfelGiPool,
    private readonly geometryLayout: GPUBindGroupLayout,
    private readonly findPipeline: GPUComputePipeline,
    private readonly resolvePipeline: GPUComputePipeline,
    private readonly findGroup: GPUBindGroup,
    private readonly resolveGroup: GPUBindGroup,
    private readonly frame: GPUBuffer,
    candidates: GPUBuffer,
    diffuse: GPUTexture
  ) {
    pool.account(frame, "resident");
    pool.account(candidates, "transient");
    pool.account(diffuse, "transient", width * height * 8);
    this.candidates = candidates;
    this.diffuse = diffuse;
    this.diffuseView = diffuse.createView();
    this.tiles = Math.ceil(width / 8) * Math.ceil(height / 8);
  }

  static async create(
    pool: SurfelGiPool,
    grid: SurfelGiGrid,
    width: number,
    height: number,
    product: boolean
  ): Promise<SurfelGiScreen> {
    const device = pool.device;
    const tiles = Math.ceil(width / 8) * Math.ceil(height / 8);
    if (
      ![width, height].every(
        (value) => Number.isInteger(value) && value > 0 && value <= device.limits.maxTextureDimension2D
      ) ||
      tiles * 400 > device.limits.maxStorageBufferBindingSize
    )
      throw new RangeError("Surfel GI complete screen candidate domain exceeds limits");
    const storage = (binding: number, writable = false): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: writable ? "storage" : "read-only-storage" }
    });
    const geometryEntries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      ...[1, 2, 3, 4, 6, ...(product ? [7, 8, 9, 10, 11] : [])].map((binding) => storage(binding)),
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } }
    ];
    const geometryLayout = device.createBindGroupLayout({ entries: geometryEntries });
    const findLayout = device.createBindGroupLayout({
      entries: [storage(0, true), storage(1), storage(2, true), storage(3, true)]
    });
    const resolveLayout = device.createBindGroupLayout({
      entries: [
        storage(0, true),
        storage(1),
        storage(2, true),
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        }
      ]
    });
    const findModule = device.createShaderModule({
      label: "SurfelGI/find missing",
      code: surfelFindMissingWgsl(pool.layout, grid.cascades, product)
    });
    const resolveModule = device.createShaderModule({
      label: "SurfelGI/full-resolution resolve",
      code: surfelResolveWgsl(pool.layout, grid.cascades, product)
    });
    const [findPipeline, resolvePipeline] = await Promise.all([
      PipelineCompilationQueue.forDevice(device).run(() => device.createComputePipelineAsync({
        label: "SurfelGI/find missing",
        layout: device.createPipelineLayout({ bindGroupLayouts: [geometryLayout, findLayout] }),
        compute: { module: findModule, entryPoint: "surfel_find_missing" }
      })),
      PipelineCompilationQueue.forDevice(device).run(() => device.createComputePipelineAsync({
        label: "SurfelGI/full-resolution resolve",
        layout: device.createPipelineLayout({ bindGroupLayouts: [geometryLayout, resolveLayout] }),
        compute: { module: resolveModule, entryPoint: "surfel_resolve" }
      }))
    ]);
    const allocated: (GPUBuffer | GPUTexture)[] = [];
    try {
      const frame = device.createBuffer({
        label: "SurfelGI/screen frame",
        size: 224,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      allocated.push(frame);
      const candidates = device.createBuffer({
        label: "SurfelGI/frozen winner seeds",
        size: tiles * 400,
        usage: GPUBufferUsage.STORAGE
      });
      allocated.push(candidates);
      const diffuse = device.createTexture({
        label: "SurfelGI/diffuse irradiance over pi",
        size: [width, height],
        format: "rgba16float",
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
      });
      allocated.push(diffuse);
      const base = [pool.buffer, grid.buffer, pool.control].map((buffer, binding) => ({
        binding,
        resource: { buffer }
      }));
      const findGroup = device.createBindGroup({
        layout: findLayout,
        entries: [...base, { binding: 3, resource: { buffer: candidates } }]
      });
      const resolveGroup = device.createBindGroup({
        layout: resolveLayout,
        entries: [...base, { binding: 3, resource: diffuse.createView() }]
      });
      return new SurfelGiScreen(
        width,
        height,
        pool,
        geometryLayout,
        findPipeline,
        resolvePipeline,
        findGroup,
        resolveGroup,
        frame,
        candidates,
        diffuse
      );
    } catch (error) {
      for (const resource of allocated) pool.release(resource);
      throw error;
    }
  }

  private geometryGroup(input: SurfelGiScreenFrame): GPUBindGroup {
    const g = input.geometry;
    const identity = [
      g.meshletWork,
      g.arena,
      g.vertexPayload,
      g.instances,
      input.visibility,
      input.lifecycle,
      g.productHeap,
      ...(g.productBanks ?? [])
    ];
    const existing = this.groups.find(
      (value) =>
        value.identity.length === identity.length && value.identity.every((v, i) => v === identity[i])
    );
    if (existing !== undefined) return existing.geometry;
    const entries: GPUBindGroupEntry[] = [
      this.frame,
      g.meshletWork,
      g.arena,
      g.vertexPayload,
      g.instances
    ].map((buffer, binding) => ({ binding, resource: { buffer } }));
    entries.push(
      { binding: 5, resource: input.visibility },
      { binding: 6, resource: { buffer: input.lifecycle } }
    );
    if (g.productHeap !== undefined && g.productBanks !== undefined) {
      entries.push(
        { binding: 7, resource: { buffer: g.productHeap } },
        ...g.productBanks.map((buffer, i) => ({ binding: 8 + i, resource: { buffer } }))
      );
    }
    const geometry = this.pool.device.createBindGroup({ layout: this.geometryLayout, entries });
    if (this.groups.length >= 4) this.groups.shift();
    this.groups.push({ identity, geometry });
    return geometry;
  }

  find(command: GPUCommandContext, input: SurfelGiScreenFrame): void {
    const data = new ArrayBuffer(224),
      f = new Float32Array(data),
      u = new Uint32Array(data);
    u.set(input.geometry.source, 0);
    u.set(input.geometry.sourcePayload, 4);
    u.set([this.width, this.height, 0, 0], 8);
    u[5] = input.debug ?? 0;
    u[6] = Number(input.diagnostics ?? false);
    f.set(input.camera, 12);
    f.set(input.viewMatrix, 16);
    f.set(input.inverseViewProjection, 32);
    f.set(input.previousOrigin, 48);
    f[15] = Number(input.radialDepth ?? true);
    u.set([input.previousParity, input.parity, input.frame, input.instanceCapacity], 52);
    command.uploadRegions([{ destination: this.frame, destinationOffset: 0, bytes: new Uint8Array(data) }]);
    command.copyBufferToBuffer(
      input.geometry.meshletWork,
      GPU_MESHLET_WORK_QUEUE_HEADER_OFFSETS.generation,
      this.frame,
      44,
      4
    );
    const pass = beginNativeComputePass(command, 230, { label: "SurfelGI/find missing" });
    pass.setPipeline(this.findPipeline);
    pass.setBindGroup(0, this.geometryGroup(input));
    pass.setBindGroup(1, this.findGroup);
    pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
    pass.end();
  }

  resolve(command: GPUCommandContext, input: SurfelGiScreenFrame): void {
    const pass = beginNativeComputePass(command, 242, { label: "SurfelGI/resolve" });
    pass.setPipeline(this.resolvePipeline);
    pass.setBindGroup(0, this.geometryGroup(input));
    pass.setBindGroup(1, this.resolveGroup);
    pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
    pass.end();
  }

  destroy(): void {
    this.groups.length = 0;
    this.pool.release(this.frame);
    this.pool.release(this.candidates);
    this.pool.release(this.diffuse);
  }
}
