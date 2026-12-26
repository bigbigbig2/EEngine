import { beginNativeComputePass } from "../devtools/NativeScopes.js";
import type { ResourceAccounting, ResourceHandle } from "./ResourceAccounting.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { PipelineCompilationQueue } from "./PipelineCompilationQueue.js";
import type { GeometryQueryInstanceSnapshot } from "./GeometryQueryInstanceSnapshot.js";
import { geometryQueryTransformsWgsl } from "../shaders/geometry_query_instances.js";

/** One affine/bounds derivation per captured scene, shared by every TLAS shard.
 * Addressing is the captured world's compact ordinal; immutable lineage keeps
 * logical identity independent from physical slots. Neither visibility nor CPU object walks
 * participate in selection. Lifetime belongs to the immutable query scene. */
const transformPipelineCache = new WeakMap<GPUDevice, Promise<GPUComputePipeline>>();
const sparseTransformPipelineCache = new WeakMap<GPUDevice, Promise<GPUComputePipeline>>();

function compileTransformPipeline(device: GPUDevice, sparse = false): Promise<GPUComputePipeline> {
  const cache = sparse ? sparseTransformPipelineCache : transformPipelineCache;
  let pending = cache.get(device);
  if (pending === undefined) {
    const module = device.createShaderModule({
      label: "Geometry/shared query transforms",
      code: geometryQueryTransformsWgsl(sparse)
    });
    pending = PipelineCompilationQueue.forDevice(device).run(
      () =>
        device.createComputePipelineAsync({
          label: "Geometry/shared query transforms",
          layout: "auto",
          compute: { module, entryPoint: "main" }
        }),
      "Geometry/shared query transforms"
    );
    cache.set(device, pending);
    void pending.catch(() => {
      cache.delete(device);
    });
  }
  return pending;
}

export class GeometryQueryTransforms {
  private encoded = false;
  private destroyed = false;
  private sparsePipeline: GPUComputePipeline | null = null;
  private sparseBuffer: GPUBuffer | null = null;
  private sparseGroup: GPUBindGroup | null = null;
  private sparseCompiling = false;
  private readonly handles: ResourceHandle[] = [];

  private constructor(
    private readonly device: GPUDevice,
    readonly source: GeometryQueryInstanceSnapshot,
    readonly records: GPUBuffer,
    readonly bounds: GPUBuffer,
    private readonly pipeline: GPUComputePipeline,
    private readonly group: GPUBindGroup,
    private readonly accounting?: ResourceAccounting
  ) {
    for (const buffer of [records, bounds]) {
      if (accounting !== undefined) {
        this.handles.push(
          accounting.created(
            {
              kind: "buffer",
              category: "resident",
              owner: "Geometry/query transforms",
              label: buffer.label,
              bytes: buffer.size
            },
            buffer
          )
        );
      }
    }
  }

  static async create(
    device: GPUDevice,
    source: GeometryQueryInstanceSnapshot,
    accounting?: ResourceAccounting
  ): Promise<GeometryQueryTransforms> {
    const limit = Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize);
    if (
      !source.valid ||
      Math.max(1, source.count) * 128 > limit ||
      Math.ceil(source.count / 128) > device.limits.maxComputeWorkgroupsPerDimension
    ) {
      throw new RangeError("Shared query transforms exceed the complete scene capacity");
    }
    const pipeline = await compileTransformPipeline(device);
    const buffers: GPUBuffer[] = [];
    try {
      const records = device.createBuffer({
        label: "Geometry/shared query affine instances",
        size: Math.max(128, source.count * 128),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      buffers.push(records);
      const bounds = device.createBuffer({
        label: "Geometry/shared query world bounds",
        size: Math.max(32, source.count * 32),
        usage: GPUBufferUsage.STORAGE
      });
      buffers.push(bounds);
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: source.sourceSnapshot } },
          { binding: 1, resource: { buffer: source.identitySnapshot } },
          { binding: 2, resource: { buffer: records } },
          { binding: 3, resource: { buffer: bounds } }
        ]
      });
      return new GeometryQueryTransforms(device, source, records, bounds, pipeline, group, accounting);
    } catch (error) {
      for (const buffer of buffers) {
        buffer.destroy();
      }
      throw error;
    }
  }

  get byteLength(): number {
    return this.records.size + this.bounds.size + (this.sparseBuffer?.size ?? 0);
  }

  encode(command: GPUCommandContext): void {
    if (this.destroyed || command.closed || command.device !== this.device) {
      throw new Error("Shared query transforms require their live scene command");
    }
    this.source.encode(command);
    if (this.encoded) {
      return;
    }
    this.encoded = true;
    command.observeSubmission({submitted: () => {}, aborted: () => { this.encoded = false; }, failed: () => { this.encoded = false; }});
    if (this.source.count === 0) {
      return;
    }
    const pass = beginNativeComputePass(command.gpu_encoder, 101, {
      label: "Geometry/shared query transforms"
    });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.group);
    pass.dispatchWorkgroups(Math.ceil(this.source.count / 128));
    pass.end();
  }

  /** Re-encodes world bounds and inverse transforms in place after a non-structural patch (GI G3a). */
  refresh(command: GPUCommandContext): void {
    const delta = this.source.deltaFor(command)?.transformOrdinals;
    if (!this.encoded || delta === null || delta === undefined) {
      this.encoded = false;
      this.encode(command);
      return;
    }
    if (delta.length === 0) return;
    // Dense work is cheaper on the original contiguous route; never add a
    // dirty buffer to an entirely static scene.
    if (Math.ceil(delta.length / 128) >= Math.ceil(this.source.count / 128)) {
      this.encoded = false;
      this.encode(command);
      return;
    }
    if (this.sparsePipeline === null) {
      if (!this.sparseCompiling) {
        this.sparseCompiling = true;
        void compileTransformPipeline(this.device, true).then(
          pipeline => { if (!this.destroyed) this.sparsePipeline = pipeline; },
          () => { this.sparseCompiling = false; }
        );
      }
      this.encoded = false;
      this.encode(command);
      return;
    }
    if (this.sparseBuffer === null) {
      const size = (this.source.count + 1) * 4;
      this.sparseBuffer = this.device.createBuffer({
        label: "Geometry/query changed ordinals", size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      if (this.accounting !== undefined) this.handles.push(this.accounting.created({
        kind: "buffer", category: "resident", owner: "Geometry/query transforms",
        label: this.sparseBuffer.label, bytes: size
      },this.sparseBuffer));
      this.sparseGroup = this.device.createBindGroup({
        layout: this.sparsePipeline.getBindGroupLayout(0),
        entries: [this.source.sourceSnapshot,this.source.identitySnapshot,this.records,this.bounds,this.sparseBuffer]
          .map((buffer,binding)=>({binding,resource:{buffer}}))
      });
    }
    const data = new Uint32Array(delta.length + 1);
    data[0] = delta.length;
    data.set(delta,1);
    command.writeBuffer(this.sparseBuffer,0,data.buffer,0,data.byteLength);
    const pass = beginNativeComputePass(command.gpu_encoder,101,{label:"Geometry/shared query changed transforms"});
    pass.setPipeline(this.sparsePipeline);
    pass.setBindGroup(0,this.sparseGroup!);
    pass.dispatchWorkgroups(Math.ceil(delta.length/128));
    pass.end();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.records.destroy();
    this.bounds.destroy();
    this.sparseBuffer?.destroy();
    for (const handle of this.handles) {
      this.accounting!.destroyed(handle);
    }
  }
}
