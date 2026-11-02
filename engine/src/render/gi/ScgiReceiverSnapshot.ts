import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import {
  GPU_INSTANCE_RECORD_WGSL,
  GPU_INSTANCE_RECORD_STRIDE,
  GPU_INSTANCE_IDENTITY_STRIDE
} from "../../gpu/GpuInstanceAbi.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";

/** Immutable projection of an already captured scene/material publication, not a
 * per-pixel identity table. Each screen role leases this exact revision. */
export const SCGI_RECEIVER_SNAPSHOT_BYTES = 112;
/** Four u32 words: count, forward offset, physical domain, reverse offset.
 * Both directory offsets are word-relative to the publication header. */
export const SCGI_RECEIVER_SNAPSHOT_HEADER_BYTES = 16;
export function scgiReceiverSnapshotByteLength(count: number, physicalDomain = count): number {
  return (
    SCGI_RECEIVER_SNAPSHOT_HEADER_BYTES +
    Math.max(1, count) * SCGI_RECEIVER_SNAPSHOT_BYTES +
    Math.max(1, physicalDomain) * 4 +
    Math.max(1, count) * 4
  );
}
export const SCGI_RECEIVER_SNAPSHOT_WGSL = /* wgsl */ `
struct ScgiReceiverSnapshotRecord {
  identity: array<u32, 16>,
  previous_from_current: array<vec4f, 3>,
}
struct ScgiReceiverPublication {
  words: array<u32>,
}
fn scgi_receiver_index(publication: ptr<storage, ScgiReceiverPublication, read>, base: u32, physical: u32) -> u32 {
  if (physical >= (*publication).words[base + 2u]) { return 0xffffffffu; }
  return (*publication).words[base + (*publication).words[base + 1u] + physical];
}
fn scgi_receiver_at(publication: ptr<storage, ScgiReceiverPublication, read>, base: u32, ordinal: u32) -> ScgiReceiverSnapshotRecord {
  var record: ScgiReceiverSnapshotRecord;
  if (ordinal >= (*publication).words[base]) { return record; }
  let at = base + 4u + ordinal * 28u;
  for (var i = 0u; i < 16u; i++) { record.identity[i] = (*publication).words[at + i]; }
  for (var i = 0u; i < 3u; i++) {
    let p = at + 16u + i * 4u;
    record.previous_from_current[i] = bitcast<vec4f>(vec4u((*publication).words[p], (*publication).words[p + 1u], (*publication).words[p + 2u], (*publication).words[p + 3u]));
  }
  return record;
}
fn scgi_receiver_lineage(publication: ptr<storage, ScgiReceiverPublication, read>, ordinal: u32) -> vec4u {
  if (ordinal >= (*publication).words[0u]) { return vec4u(0u); }
  let at = 4u + ordinal * 28u;
  return vec4u((*publication).words[at], (*publication).words[at + 1u], (*publication).words[at + 2u], (*publication).words[at + 3u]);
}
fn scgi_receiver_physical(publication: ptr<storage, ScgiReceiverPublication, read>, ordinal: u32) -> u32 {
  if (ordinal >= (*publication).words[0u]) { return 0xffffffffu; }
  return (*publication).words[(*publication).words[3u] + ordinal];
}
fn scgi_receiver_load(publication: ptr<storage, ScgiReceiverPublication, read>, base: u32, physical: u32) -> ScgiReceiverSnapshotRecord {
  return scgi_receiver_at(publication, base, scgi_receiver_index(publication, base, physical));
}
fn scgi_receiver_identity(record: ScgiReceiverSnapshotRecord, reference: array<u32, 4>) -> array<u32, 16> {
  var identity = record.identity;
  identity[6] = reference[1];
  identity[8] = reference[2];
  identity[12] = reference[3];
  identity[13] = 0u;
  identity[14] = 0u;
  identity[15] = 0u;
  return identity;
}
fn scgi_receiver_previous(record: ScgiReceiverSnapshotRecord, position: vec3f) -> vec3f {
  return record.previous_from_current[0].xyz * position.x +
    record.previous_from_current[1].xyz * position.y +
    record.previous_from_current[2].xyz * position.z +
    vec3f(record.previous_from_current[0].w, record.previous_from_current[1].w, record.previous_from_current[2].w);
}
`;

export class ScgiReceiverSnapshot {
  readonly buffer: GPUBuffer;
  readonly physicalDomain: number;
  private references = 1;
  private destroyed = false;
  private encoded = false;
  private initialized = false;
  private handle?: ResourceHandle;
  private readonly consumers = new Set<Promise<void>>();

  private constructor(
    readonly device: GPUDevice,
    readonly count: number,
    private readonly pipeline: GPUComputePipeline,
    private readonly accounting?: ResourceAccounting,
    private readonly physicalSlots?: Uint32Array
  ) {
    let domain = count;
    if (physicalSlots !== undefined) {
      if (physicalSlots.length !== count) {
        throw new RangeError("SCGI snapshot physical domain mismatch");
      }
      domain = 0;
      for (const slot of physicalSlots) {
        domain = Math.max(domain, slot + 1);
      }
    }
    this.physicalDomain = domain;
    const bytes = scgiReceiverSnapshotByteLength(count, domain);
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      Math.ceil(Math.max(1, count) / 64) > device.limits.maxComputeWorkgroupsPerDimension ||
      bytes > Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize)
    ) {
      throw new RangeError("SCGI immutable receiver snapshot exceeds the negotiated instance domain");
    }
    this.buffer = device.createBuffer({
      label: "SCGI/immutable receiver publication",
      size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    this.handle = accounting?.created(
      {
        kind: "buffer",
        owner: "SCGI/receiver snapshot",
        category: "history",
        bytes,
        label: this.buffer.label
      },
      this.buffer
    );
    let totals = allocations.get(device);
    if (totals === undefined) {
      totals = { liveBytes: 0, peakBytes: 0, publications: 0 };
      allocations.set(device, totals);
    }
    totals.liveBytes += bytes;
    totals.publications++;
    totals.peakBytes = Math.max(totals.peakBytes, totals.liveBytes);
    const owner = new WeakRef(this);
    void device.lost.then(() => owner.deref()?.destroy());
  }

  static async create(
    device: GPUDevice,
    count: number,
    accounting?: ResourceAccounting,
    physicalSlots?: Uint32Array
  ): Promise<ScgiReceiverSnapshot> {
    let pipeline = pipelines.get(device);
    if (pipeline === undefined) {
      pipeline = PipelineCompilationQueue.forDevice(device).run(() =>
        device.createComputePipelineAsync({
          label: "SCGI/project immutable receiver facts",
          layout: "auto",
          compute: {
            entryPoint: "main",
            module: device.createShaderModule({
              code: /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${SCGI_RECEIVER_SNAPSHOT_WGSL}
@group(0) @binding(0) var<storage, read> instances: array<EEngineInstanceRecord>;
@group(0) @binding(1) var<storage, read> lineage: array<vec4u>;
@group(0) @binding(2) var<storage, read> materials: array<u32>;
@group(0) @binding(3) var<storage, read_write> result: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= result[0u] || id.x >= arrayLength(&instances) || id.x >= arrayLength(&lineage)) { return; }
  let source = instances[id.x];
  var record: ScgiReceiverSnapshotRecord;
  if (eengine_instance_active(source) && source.material_handle < materials[1u]) {
    let material = materials[0u] + source.material_handle * 8u;
    record.identity[0] = lineage[id.x].x;
    record.identity[1] = lineage[id.x].y;
    record.identity[2] = lineage[id.x].z;
    record.identity[3] = lineage[id.x].w;
    record.identity[4] = select(0u, source.product_table_slot, eengine_instance_virtual_geometry(source));
    record.identity[5] = select(0u, eengine_instance_geometry_generation(source), eengine_instance_virtual_geometry(source));
    record.identity[7] = eengine_instance_geometry_generation(source);
    record.identity[9] = source.material_handle;
    record.identity[10] = materials[material + 5u];
    record.identity[11] = source.dynamic_revision;
    record.identity[13] = u32(eengine_instance_motion_valid(source) && source.dynamic_revision == 0u);
    record.previous_from_current[0] = source.previous_from_current_affine_0;
    record.previous_from_current[1] = source.previous_from_current_affine_1;
    record.previous_from_current[2] = source.previous_from_current_affine_2;
  }
  let at = 4u + id.x * 28u;
  for (var i = 0u; i < 16u; i++) { result[at + i] = record.identity[i]; }
  for (var i = 0u; i < 3u; i++) {
    let affine = bitcast<vec4u>(record.previous_from_current[i]);
    for (var lane = 0u; lane < 4u; lane++) { result[at + 16u + i * 4u + lane] = affine[lane]; }
  }
}`
            })
          }
        })
      );
      pipelines.set(device, pipeline);
    }
    return new ScgiReceiverSnapshot(device, count, await pipeline, accounting, physicalSlots?.slice());
  }

  encode(command: GPUCommandContext, instances: GPUBuffer, lineage: GPUBuffer, materials: GPUBuffer): void {
    if (
      this.destroyed ||
      this.encoded ||
      command.closed ||
      command.device !== this.device ||
      instances.size < this.count * GPU_INSTANCE_RECORD_STRIDE ||
      lineage.size < this.count * GPU_INSTANCE_IDENTITY_STRIDE
    ) {
      throw new Error("SCGI receiver projection requires one complete immutable source publication");
    }
    this.initialize(command);
    this.encoded = true;
    const group = this.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [instances, lineage, materials, this.buffer].map((buffer, binding) => ({
        binding,
        resource: { buffer }
      }))
    });
    const pass = command.gpu_encoder.beginComputePass({ label: "SCGI/receiver snapshot projection" });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(Math.max(1, this.count) / 64));
    pass.end();
  }

  /** Immutable exact physical-slot directory into the world-local compact records. */
  initialize(command: GPUCommandContext): void {
    if (this.initialized || this.destroyed || command.closed || command.device !== this.device) {
      throw new Error("SCGI receiver publication directory can only initialize once");
    }
    this.initialized = true;
    const directoryOffset = 4 + Math.max(1, this.count) * 28;
    const forwardCount = Math.max(1, this.physicalDomain);
    const directory = new Uint32Array(forwardCount + Math.max(1, this.count)).fill(0xffffffff);
    for (let ordinal = 0; ordinal < this.count; ordinal++) {
      const physical = this.physicalSlots?.[ordinal] ?? ordinal;
      directory[physical] = ordinal;
      directory[forwardCount + ordinal] = physical;
    }
    command.uploadRegions([
      {
        destination: this.buffer,
        destinationOffset: 0,
        bytes: new Uint8Array(
          new Uint32Array([
            this.count,
            directoryOffset,
            this.physicalDomain,
            directoryOffset + forwardCount
          ]).buffer
        )
      },
      {
        destination: this.buffer,
        destinationOffset: directoryOffset * 4,
        bytes: new Uint8Array(directory.buffer)
      }
    ]);
  }

  get valid(): boolean {
    return !this.destroyed && this.references > 0;
  }

  retain(): this {
    if (this.destroyed || this.references === 0) {
      throw new Error("SCGI receiver snapshot has retired");
    }
    this.references++;
    return this;
  }

  release(completion?: Promise<void>): void {
    if (this.destroyed) {
      return;
    }
    if (this.references === 0) {
      throw new Error("SCGI receiver snapshot lease released twice");
    }
    if (completion !== undefined) {
      this.consumers.add(completion);
      void completion.then(
        () => {
          this.consumers.delete(completion);
          this.collect();
        },
        () => {
          // Failed GPU work quarantines this allocation until device teardown.
        }
      );
    }
    this.references--;
    this.collect();
  }

  private collect(): void {
    if (this.references === 0 && this.consumers.size === 0) {
      this.destroy();
    }
  }

  private destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.buffer.destroy();
    const totals = allocations.get(this.device)!;
    totals.liveBytes -= this.buffer.size;
    totals.publications--;
    if (this.handle !== undefined) {
      this.accounting!.destroyed(this.handle);
    }
  }
}

export function scgiReceiverSnapshotCost(device: GPUDevice) {
  return {
    ...(allocations.get(device) ?? { liveBytes: 0, peakBytes: 0, publications: 0 }),
    scope:
      "device-wide receiver projections, including query, screen-history, retiring and quarantined publications"
  };
}
const allocations = new WeakMap<GPUDevice, { liveBytes: number; peakBytes: number; publications: number }>();
const pipelines = new WeakMap<GPUDevice, Promise<GPUComputePipeline>>();
