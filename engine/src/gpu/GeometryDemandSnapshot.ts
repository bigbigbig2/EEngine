import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { PreparedComputePipeline } from "./PreparedPipeline.js";
import { writeGpuBuffer } from "./GpuQueueEvidence.js";
import {
  GEOMETRY_PAGE_DEMAND_HEADER_BYTES,
  GEOMETRY_PAGE_DEMAND_RECORD_BYTES
} from "./GeometryPageDemandAbiV1.js";

// Internal ownership lookup, not a second scheduler. A readback result releases
// only the exact frozen window that produced it, never the current active bits.
const owners = new WeakMap<GPUBuffer, GeometryDemandSnapshot>();
const pipelinePacks = new WeakMap<
  GPUDevice,
  { layout: GPUBindGroupLayout; pipelines: readonly PreparedComputePipeline[] }
>();
function pipelinePack(device: GPUDevice) {
  const cached = pipelinePacks.get(device);
  if (cached) return cached;
  const layout = device.createBindGroupLayout({
    label: "Geometry feedback/layout",
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 32 } },
      ...[1, 2, 5].map((binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "read-only-storage" as const }
      })),
      ...[3, 4].map((binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "storage" as const }
      }))
    ]
  });
  const module = device.createShaderModule({
    label: "Geometry feedback/compact",
    code: GEOMETRY_DEMAND_COMPACTION_WGSL
  });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
  const pipelines = ["count_pages", "prefix_chunks", "export_pages"].map(
    (entryPoint) =>
      new PreparedComputePipeline(device, {
        label: `Geometry feedback/${entryPoint}`,
        layout: pipelineLayout,
        compute: { module, entryPoint }
      })
  );
  const pack = { layout, pipelines };
  pipelinePacks.set(device, pack);
  return pack;
}
export async function prepareGeometryDemandSnapshot(device: GPUDevice): Promise<void> {
  await Promise.all(pipelinePack(device).pipelines.map((pipeline) => pipeline.prepare()));
}
export function geometryDemandSnapshot(buffer: GPUBuffer): GeometryDemandSnapshot | undefined {
  return owners.get(buffer);
}

/** Device-local View feedback. Traversal accumulates unique page/class records
 * in active. Frozen is immutable until every exported window is CPU-accepted.
 * Ring pressure, abort and mapping failure leave that window available to retry.
 * Buffers are allocated/accounted/retired by the hierarchy work owner. */
export class GeometryDemandSnapshot {
  readonly output: GPUBuffer;
  private readonly frozen: GPUBuffer;
  private readonly frozenMask: GPUBuffer;
  private readonly params: GPUBuffer;
  private readonly counts: GPUBuffer;
  private readonly group: GPUBindGroup;
  private readonly pipelines: readonly PreparedComputePipeline[];
  private readonly chunkCount: number;
  private frozenValid = false;
  private frozenFrame = 0;
  private cursor = 0;
  private revision = 0;
  private exportTicket: { readonly frame: number; readonly revision: number } | undefined;
  private encoded:
    | { readonly frame: number; readonly revision: number; readonly froze: boolean; readonly reset: boolean }
    | undefined;
  private resetPending = false;
  private resetInFrame = false;
  private epoch = 0;
  private readonly observedCommands = new WeakSet<GPUCommandContext>();
  /** Install at the producer boundary, before any pass can throw. Feedback
   * attachment happens later and cannot own rollback of an earlier encoder. */
  watchAbort(command: GPUCommandContext): void {
    if (this.observedCommands.has(command)) return;
    this.observedCommands.add(command);
    command.onAborted.addOne(() => {
      // A failed frame cannot certify a frozen window. Regenerate current
      // misses/usage in the next normal traversal; late receipts are revoked.
      this.revision++;
      this.resetPending = true;
      this.frozenValid = false;
      this.exportTicket = undefined;
      this.encoded = undefined;
    });
  }

  constructor(
    private readonly device: GPUDevice,
    private readonly active: GPUBuffer,
    private readonly activeMask: GPUBuffer,
    private readonly pageCount: number,
    private readonly capacity: number,
    allocate: (descriptor: GPUBufferDescriptor) => GPUBuffer
  ) {
    this.chunkCount = Math.ceil(pageCount / 64);
    const storage = (label: string, size: number, copy = false) =>
      allocate({
        label: `Geometry feedback/${label}`,
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | (copy ? GPUBufferUsage.COPY_SRC : 0)
      });
    this.frozen = storage("frozen records", active.size);
    this.frozenMask = storage("frozen mask", activeMask.size);
    this.counts = storage("chunk counts and prefixes", this.chunkCount * 16);
    this.output = storage(
      "export",
      GEOMETRY_PAGE_DEMAND_HEADER_BYTES + capacity * 2 * GEOMETRY_PAGE_DEMAND_RECORD_BYTES,
      true
    );
    this.params = allocate({
      label: "Geometry feedback/window",
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const { layout, pipelines } = pipelinePack(device);
    this.group = device.createBindGroup({
      label: "Geometry feedback/bindings",
      layout,
      entries: [this.params, this.frozen, this.frozenMask, this.counts, this.output, active].map(
        (buffer, binding) => ({ binding, resource: { buffer } })
      )
    });
    this.pipelines = pipelines;
    owners.set(this.output, this);
  }

  async prepare(): Promise<void> {
    await Promise.all(this.pipelines.map((pipeline) => pipeline.prepare()));
  }

  /** Epoch invalidation never clears a bank from a delayed callback. */
  setEpoch(epoch: number): boolean {
    if (epoch <= this.epoch) return false;
    this.epoch = epoch;
    this.resetPending = true;
    return true;
  }

  /** Called before traversal, in the same ordinary frame command encoder. */
  begin(encoder: GPUCommandEncoder): void {
    this.resetInFrame = this.resetPending;
    if (!this.resetPending) return;
    encoder.clearBuffer(this.active);
    encoder.clearBuffer(this.activeMask);
    this.frozenValid = false;
    this.cursor = 0;
    this.exportTicket = undefined;
    this.revision++;
    this.resetPending = false;
  }

  /** Called after traversal. No GPU-to-CPU visibility dependency is introduced. */
  encode(encoder: GPUCommandEncoder, frame: number): void {
    let froze = false;
    if (!this.frozenValid) {
      encoder.copyBufferToBuffer(this.active, 0, this.frozen, 0, this.active.size);
      encoder.copyBufferToBuffer(this.activeMask, 0, this.frozenMask, 0, this.activeMask.size);
      encoder.clearBuffer(this.active);
      encoder.clearBuffer(this.activeMask);
      this.frozenValid = true;
      this.frozenFrame = frame;
      this.cursor = 0;
      this.revision++;
      froze = true;
    }
    this.encoded = { frame, revision: this.revision, froze, reset: this.resetInFrame };
    if (this.exportTicket) return;
    writeGpuBuffer(
      this.device.queue,
      "Geometry feedback/window",
      this.params,
      0,
      new Uint32Array([
        this.pageCount,
        this.chunkCount,
        this.capacity,
        this.cursor,
        this.frozenFrame,
        0,
        0,
        0
      ])
    );
    const max = Number(this.device.limits.maxComputeWorkgroupsPerDimension);
    const x = Math.min(max, this.chunkCount),
      y = Math.ceil(this.chunkCount / x);
    if (y > max) throw new RangeError("Geometry feedback dispatch exceeds device limits");
    // V2-W4A: Coalesce count_pages + prefix_chunks + export_pages into ONE GPUComputePassEncoder.
    const pass = encoder.beginComputePass({ label: "Geometry/demand snapshot" });
    pass.setBindGroup(0, this.group);
    for (let index = 0; index < this.pipelines.length; index++) {
      pass.setPipeline(this.pipelines[index]!.requirePrepared());
      pass.dispatchWorkgroups(index === 1 ? 1 : x, index === 1 ? 1 : y);
    }
    pass.end();
  }

  /** Attach even if the ring is full: an unsubmitted freeze must be rolled back. */
  observe(command: GPUCommandContext, frame: number): void {
    const encoded = this.encoded;
    if (!encoded || encoded.frame !== frame >>> 0)
      throw new Error("Geometry feedback was not encoded for this frame");
    command.onAborted.addOne(() => {
      if (encoded.revision !== this.revision) return;
      if (encoded.froze) this.frozenValid = false;
      if (encoded.reset) this.resetPending = true;
      if (this.exportTicket?.frame === frame) this.exportTicket = undefined;
    });
  }

  reserve(frame: number): boolean {
    if (
      this.resetPending ||
      this.exportTicket ||
      this.encoded?.frame !== frame >>> 0 ||
      this.encoded.revision !== this.revision
    )
      return false;
    this.exportTicket = { frame, revision: this.revision };
    return true;
  }

  /** Accepted bytes have already passed the scheduler's complete packet checks. */
  acknowledge(frame: number, bytes?: ArrayBuffer): boolean {
    const ticket = this.exportTicket;
    if (!ticket || ticket.frame !== frame || ticket.revision !== this.revision) return false;
    this.exportTicket = undefined;
    if (!bytes) return false;
    const total = new DataView(bytes).getUint32(28, true) & 0x7fffffff;
    if (total > this.pageCount) throw new RangeError("Geometry feedback frozen extent is invalid");
    this.cursor += this.capacity;
    if (this.cursor >= total) {
      this.frozenValid = false;
      this.cursor = 0;
      return true;
    }
    return false;
  }
}

/** Local WebGPU integration, not an upstream algorithm adoption. 64 lanes per
 * chunk; two linear bitmask reads and one serial prefix over N/64 chunks.
 * Two class records/page are separate to avoid concurrent non-atomic writers. */
export const GEOMETRY_DEMAND_COMPACTION_WGSL = /* wgsl */ `
struct Params { pages: u32, chunks: u32, capacity: u32, cursor: u32, frame: u32, a: u32, b: u32, c: u32 };
struct Queue { header: array<u32, 8>, records: array<vec4<u32>> };
// Scalar header preserves the 16B ABI without rounding a one-word tail to 32B.
struct Mask { header: array<u32, 4>, words: array<u32> };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> frozen: Queue;
@group(0) @binding(2) var<storage, read> mask: Mask;
// xy = class counts, zw = exclusive class prefixes.
@group(0) @binding(3) var<storage, read_write> chunks: array<vec4<u32>>;
@group(0) @binding(4) var<storage, read_write> output: Queue;
@group(0) @binding(5) var<storage, read> active_queue: Queue;
var<workgroup> scan: array<vec2<u32>, 64>;
fn flags(page: u32) -> vec2<u32> {
  if (page >= params.pages) { return vec2<u32>(0u); }
  let pair = (mask.words[page / 16u] >> ((page % 16u) * 2u)) & 3u;
  return vec2<u32>(pair & 1u, (pair >> 1u) & 1u);
}
fn scan_chunk(lane: u32, value: vec2<u32>) {
  scan[lane] = value;
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride *= 2u) {
    var add = vec2<u32>(0u);
    if (lane >= stride) { add = scan[lane - stride]; }
    workgroupBarrier();
    scan[lane] += add;
    workgroupBarrier();
  }
}
@compute @workgroup_size(64)
fn count_pages(@builtin(workgroup_id) group: vec3<u32>, @builtin(num_workgroups) grid: vec3<u32>,
               @builtin(local_invocation_index) lane: u32) {
  let chunk = group.x + group.y * grid.x;
  if (chunk >= params.chunks) { return; }
  scan_chunk(lane, flags(chunk * 64u + lane));
  if (lane == 63u) { chunks[chunk] = vec4<u32>(scan[63], 0u, 0u); }
}
@compute @workgroup_size(1)
fn prefix_chunks() {
  var total = vec2<u32>(0u);
  for (var chunk = 0u; chunk < params.chunks; chunk++) {
    let count = chunks[chunk].xy;
    chunks[chunk] = vec4<u32>(count, total);
    total += count;
  }
  let written = min(total - min(total, vec2<u32>(params.cursor)), vec2<u32>(params.capacity));
  output.header[0] = written.x;
  output.header[1] = params.capacity;
  // A zero-miss snapshot is required to certify convergence. Work accumulating
  // in active is never hidden by exporting an older frozen window.
  output.header[2] = select(0u, 1u, total.x > written.x || active_queue.header[0] != 0u);
  output.header[3] = params.frame;
  output.header[4] = written.y;
  output.header[5] = params.capacity;
  output.header[6] = select(0u, 1u, total.y > params.cursor + written.y);
  // Frozen extent and current-active misses have distinct meanings. The latter
  // prevents convergence, but must not deadlock eviction of old view pages.
  output.header[7] = max(total.x, total.y) | select(0u, 0x80000000u, active_queue.header[0] != 0u);
}
@compute @workgroup_size(64)
fn export_pages(@builtin(workgroup_id) group: vec3<u32>, @builtin(num_workgroups) grid: vec3<u32>,
                @builtin(local_invocation_index) lane: u32) {
  let chunk = group.x + group.y * grid.x;
  if (chunk >= params.chunks) { return; }
  let page = chunk * 64u + lane;
  let present = flags(page);
  scan_chunk(lane, present);
  let rank = chunks[chunk].zw + scan[lane] - present;
  if (present.x != 0u && rank.x >= params.cursor && rank.x - params.cursor < params.capacity) {
    output.records[rank.x - params.cursor] = frozen.records[page * 2u];
  }
  if (present.y != 0u && rank.y >= params.cursor && rank.y - params.cursor < params.capacity) {
    output.records[params.capacity + rank.y - params.cursor] = frozen.records[page * 2u + 1u];
  }
}
`;
