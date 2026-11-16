import { geometryQuerySourceRowWgsl, GEOMETRY_QUERY_SOURCE_OFFSETS } from "../../gpu/GeometryQuerySourceAbi.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GpuScene, InstanceSetHandle } from "../../gpu/GpuScene.js";
import { GeometryQueryInstanceSnapshot } from "../../gpu/GeometryQueryInstanceSnapshot.js";
import { GeometryQueryTransforms } from "../../gpu/GeometryQueryTransforms.js";
import { GeometryQueryCoverage } from "../../gpu/GeometryQueryCoverage.js";
import type {
  GeometryQueryGeometryLease,
  VirtualGeometryResidency
} from "../../gpu/VirtualGeometryResidency.js";
import { GPU_INSTANCE_RECORD_STRIDE } from "../../gpu/GpuInstanceAbi.js";
import { planWorldRayBvh, type WorldRayBvhPlan } from "./WorldRayBvhLayout.js";
import { WorldRayBvh } from "./WorldRayBvh.js";
import { WorldRayBlas } from "./WorldRayBlas.js";
import { WorldRayGeometry } from "./WorldRayGeometry.js";
import { worldRayAlign } from "./WorldRayCapacity.js";
import type { WorldRayMaterialPlan } from "./WorldRayMaterial.js";
import type { GeometryQueryCut } from "../../gpu/GeometryQueryCut.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";

interface SceneBlas {
  readonly entry: WorldRayBlas;
  readonly geometry: WorldRayGeometry;
  readonly build: boolean;
  readonly count: number;
  readonly inlineOffset: number;
  readonly triangleOffset: number;
}

/** Complete immutable inline query scene. Preparation borrows current Product
 * leases; all builds/copies use the caller's command. No GI/cache semantics. */
export class WorldRayScene {
  readonly source: GeometryQueryInstanceSnapshot;
  readonly plan: WorldRayBvhPlan;
  readonly top: GPUBuffer;
  readonly directory: GPUBuffer;
  readonly arena: GPUBuffer;
  readonly banks: readonly GPUBuffer[];
  readonly instances: GPUBuffer;
  readonly coverage: GPUBuffer;
  private encoded = false;
  private submitted = false;
  private poisoned = false;
  private destroyed = false;
  private readonly useCommands = new WeakSet<GPUCommandContext>();
  private readonly pendingCommands = new Set<GPUCommandContext>();
  private completion: Promise<void> = Promise.resolve();
  private references = 1;
  private retiring = false;
  private readonly retired: Promise<void>;
  private finishRetirement!: () => void;

  private constructor(
    private readonly device: GPUDevice,
    source: GeometryQueryInstanceSnapshot,
    private readonly transforms: GeometryQueryTransforms,
    private readonly certificate: GeometryQueryCoverage,
    private readonly leases: readonly GeometryQueryGeometryLease[],
    private readonly blas: readonly SceneBlas[],
    private readonly buildPlan: WorldRayBvhPlan,
    private readonly builder: WorldRayBvh,
    private readonly buildHierarchy: GPUBuffer,
    private readonly buildScratch: GPUBuffer,
    plan: WorldRayBvhPlan,
    private readonly topBuilder: WorldRayBvh,
    private readonly topScratch: GPUBuffer,
    top: GPUBuffer,
    directory: GPUBuffer,
    private readonly preparePipeline: GPUComputePipeline,
    private readonly prepareGroup: GPUBindGroup,
    private readonly pairs: number,
    private readonly empty: GPUBuffer,
    private readonly packedArena: GPUBuffer | null,
    private readonly accounting?: ResourceAccounting,
    private readonly handles: readonly ResourceHandle[] = []
  ) {
    this.retired = new Promise((resolve) => {
      this.finishRetirement = resolve;
    });
    this.source = source;
    this.plan = plan;
    this.top = top;
    this.directory = directory;
    this.arena = packedArena ?? blas[0]?.entry.buffer ?? empty;
    this.banks = leases[0]?.banks ?? [empty, empty, empty, empty];
    this.instances = transforms.records;
    this.coverage = certificate.status;
    const weak = new WeakRef(this);
    void device.lost.then(() => weak.deref()?.destroyResources());
  }

  static async create(
    device: GPUDevice,
    scene: GpuScene,
    world: InstanceSetHandle,
    products: readonly VirtualGeometryResidency[],
    materialDirectory: GPUBuffer,
    command: GPUCommandContext,
    materials?: WorldRayMaterialPlan,
    cuts?: readonly GeometryQueryCut[],
    accounting?: ResourceAccounting,
    sharedSource?: GeometryQueryInstanceSnapshot
  ): Promise<WorldRayScene> {
    const source =
      sharedSource?.retain() ?? new GeometryQueryInstanceSnapshot(device, scene, world, accounting, command);
    const leases: GeometryQueryGeometryLease[] = [];
    const blas: SceneBlas[] = [];
    const buffers: GPUBuffer[] = [];
    const handles: ResourceHandle[] = [];
    let transforms: GeometryQueryTransforms | undefined;
    let certificate: GeometryQueryCoverage | undefined;
    let builder: WorldRayBvh | undefined;
    let topBuilder: WorldRayBvh | undefined;
    const allocate = (label: string, size: number, mapped = false): GPUBuffer => {
      const buffer = device.createBuffer({
        label,
        size: Math.max(4, size),
        mappedAtCreation: mapped,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      buffers.push(buffer);
      if (accounting !== undefined)
        handles.push(
          accounting.created(
            {
              kind: "buffer",
              category: "work-cache",
              owner: "WorldRay/Scene",
              label,
              bytes: buffer.size
            },
            buffer
          )
        );
      return buffer;
    };
    try {
      if (
        cuts !== undefined &&
        (cuts.length !== products.length || cuts.some((cut, i) => cut.descriptor !== products[i]!.descriptor))
      ) {
        throw new Error("WorldRay cuts must cover the exact Product publication");
      }
      for (let i = 0; i < products.length; i++) {
        leases.push(products[i]!.retainQueryGeometry(command, undefined, cuts?.[i]));
      }
      if (leases.some((lease) => lease.banks.some((bank, i) => bank !== leases[0]!.banks[i]))) {
        throw new RangeError("Inline WorldRay requires one complete shared Product bank generation");
      }
      const chunks: {
        lease: GeometryQueryGeometryLease;
        segment: GeometryQueryGeometryLease["segments"][number];
        asset: number;
        offset: number;
        count: number;
      }[] = [];
      let largest = 1;
      for (const lease of leases)
        for (const segment of lease.segments) {
          segment.queryAssets.forEach((range, asset) => {
            for (let offset = 0; offset < range.primitiveCount; offset += 4096) {
              const count = Math.min(4096, range.primitiveCount - offset);
              chunks.push({ lease, segment, asset, offset, count });
              largest = Math.max(largest, count);
            }
          });
        }
      const empty = allocate("WorldRay/empty domain binding", 64);
      let buildCapacity = 1;
      while (buildCapacity < largest) buildCapacity *= 2;
      const buildPlan = planWorldRayBvh(device.limits, buildCapacity);
      const alignment = device.limits.minStorageBufferOffsetAlignment;
      let pageBytes = worldRayAlign(16 + 2048 * 96, alignment);
      for (const chunk of chunks) {
        const plan = planWorldRayBvh(device.limits, chunk.count);
        pageBytes +=
          worldRayAlign(plan.hierarchy.bytes, alignment) + worldRayAlign(chunk.count * 48, alignment);
      }
      pageBytes += buildPlan.hierarchy.bytes + buildCapacity * 48 + alignment * 2;
      if (pageBytes > Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize)) {
        throw new RangeError(
          `Inline WorldRay complete AS page requires ${pageBytes} bytes before allocation`
        );
      }
      const buildHierarchy = allocate("WorldRay/BLAS build hierarchy", buildPlan.hierarchy.bytes);
      const buildScratch = allocate("WorldRay/BLAS build scratch", buildPlan.scratch.bytes);
      builder = await WorldRayBvh.create(device, buildPlan, false, accounting);
      const metadataOffsets = new Map<GPUBuffer, number>();
      const descriptorByte = worldRayAlign(32 + Math.max(1, source.count) * 4, 16);
      let directoryBytes = descriptorByte + chunks.length * 96;
      for (const lease of leases)
        for (const segment of lease.segments) {
          if (!metadataOffsets.has(segment.metadata)) {
            directoryBytes = worldRayAlign(directoryBytes, 16);
            metadataOffsets.set(segment.metadata, directoryBytes);
            directoryBytes += segment.metadata.size;
          }
        }
      const constantsByte = worldRayAlign(directoryBytes, 16);
      const materialsByte = constantsByte + (materials?.constants.byteLength ?? 0);
      directoryBytes = materialsByte + (materials?.directory.byteLength ?? 0);
      if (directoryBytes > device.limits.maxStorageBufferBindingSize) {
        throw new RangeError("Inline WorldRay complete hit directory exceeds storage binding capacity");
      }
      const directory = allocate("WorldRay/complete hit directory", directoryBytes);
      const descriptors: Uint32Array[] = [];
      let packedBytes = 0;
      for (const chunk of chunks) {
        const plan = planWorldRayBvh(device.limits, chunk.count);
        const acquired = WorldRayBlas.acquire(
          device,
          plan,
          chunk.lease,
          chunk.lease.segments.indexOf(chunk.segment),
          chunk.asset,
          chunk.offset,
          chunk.count,
          accounting,
          pageBytes
        );
        let geometry: WorldRayGeometry;
        try {
          geometry = await WorldRayGeometry.create(
            device,
            buildPlan,
            buildScratch,
            chunk.lease,
            chunk.asset,
            chunk.segment,
            chunk.offset,
            chunk.count,
            acquired.entry.buffer,
            accounting,
            acquired.entry.triangleOffset
          );
        } catch (error) {
          acquired.entry.release();
          throw error;
        }
        const inlineOffset = packedBytes;
        const triangleOffset = inlineOffset + worldRayAlign(plan.hierarchy.bytes, alignment);
        packedBytes = worldRayAlign(triangleOffset + chunk.count * 48, alignment);
        blas.push({ ...acquired, geometry, count: chunk.count, inlineOffset, triangleOffset });
        const range = chunk.segment.queryAssets[chunk.asset]!;
        const words = new Uint32Array([
          8,
          chunk.segment.queryTrianglePrefixWordOffset,
          chunk.asset,
          chunk.lease.productGeneration,
          range.primitiveBegin + chunk.offset,
          chunk.count,
          range.cutBegin,
          range.cutCount,
          chunk.lease.productTableSlot,
          chunk.lease.assetReferenceBegin + chunk.asset,
          0,
          0,
          new DataView(
            chunk.lease.cut.descriptor.assetRecords.buffer,
            chunk.lease.cut.descriptor.assetRecords.byteOffset
          ).getUint32(chunk.asset * 128 + 88, true),
          0,
          0,
          0,
          acquired.entry.byteOffset / 4,
          plan.hierarchy.ranges.nodes!.offset / 4,
          plan.hierarchy.ranges.links!.offset / 4,
          acquired.entry.triangleOffset / 4,
          chunk.offset,
          acquired.entry.sourceGroup,
          metadataOffsets.get(chunk.segment.metadata)! / 4,
          0
        ]);
        // Descriptor addresses are private to this immutable scene. Shared BLAS
        // ranges never receive another publication's hit-metadata offsets.
        descriptors.push(words);
      }
      // Streaming/canonical sharing can span pages even when the complete scene
      // fits one binding. Pack that immutable view once, not once per ray/frame.
      const packedArena = blas.some((item) => item.entry.buffer !== blas[0]!.entry.buffer)
        ? allocate("WorldRay/complete packed tracing view", packedBytes)
        : null;
      for (let i = 0; i < descriptors.length; i++) {
        const words = descriptors[i]!;
        if (packedArena !== null) {
          words[16] = blas[i]!.inlineOffset / 4;
          words[19] = blas[i]!.triangleOffset / 4;
        }
        command.uploadRegions([
          {
            destination: directory,
            destinationOffset: descriptorByte + i * 96,
            bytes: new Uint8Array(words.buffer)
          }
        ]);
      }
      const pairs: number[] = [];
      for (let slot = 0; slot < source.count; slot++) {
        chunks.forEach((chunk, i) => {
          const key = source.geometryKeys;
          if (
            key[slot * 3] === chunk.lease.productTableSlot &&
            key[slot * 3 + 1] === chunk.lease.productGeneration &&
            key[slot * 3 + 2] === chunk.lease.assetReferenceBegin + chunk.asset
          ) {
            pairs.push(slot, i, 0, 0);
          }
        });
      }
      const plan = planWorldRayBvh(device.limits, Math.max(1, pairs.length / 4));
      const top = allocate("WorldRay/complete TLAS", plan.hierarchy.bytes + pairs.length * 4, true);
      new Uint32Array(top.getMappedRange(), plan.hierarchy.bytes).set(pairs);
      top.unmap();
      const topScratch = allocate("WorldRay/TLAS build scratch", plan.scratch.bytes);
      topBuilder = await WorldRayBvh.create(device, plan, false, accounting);
      transforms = await GeometryQueryTransforms.create(device, source, accounting);
      certificate = await GeometryQueryCoverage.create(device, source, leases, materialDirectory, accounting);
      const code = worldRayTopBoundsWgsl(plan, source.count, pairs.length / 4);
      const module = device.createShaderModule({ label: "WorldRay/TLAS complete pair bounds", code });
      const preparePipeline = await PipelineCompilationQueue.forDevice(device).run(() => device.createComputePipelineAsync({
        label: "WorldRay/TLAS complete pair bounds",
        layout: "auto",
        compute: { module, entryPoint: "main" }
      }));
      const prepareGroup = device.createBindGroup({
        layout: preparePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: transforms.bounds } },
          { binding: 1, resource: { buffer: top } },
          { binding: 2, resource: { buffer: topScratch } },
          { binding: 3, resource: { buffer: source.sourceSnapshot } },
          { binding: 4, resource: { buffer: directory } },
          { binding: 5, resource: { buffer: packedArena ?? blas[0]?.entry.buffer ?? empty } },
          { binding: 6, resource: { buffer: transforms.records } }
        ]
      });
      for (const [metadata, offset] of metadataOffsets) {
        command.copyBufferToBuffer(metadata, 0, directory, offset, metadata.size);
      }
      const uploads = [
        {
          destination: directory,
          destinationOffset: 0,
          bytes: new Uint8Array(
            new Uint32Array([
              8,
              source.count,
              descriptorByte / 4,
              chunks.length,
              constantsByte / 4,
              materialsByte / 4,
              (materials?.directory.length ?? 0) / 4,
              0
            ]).buffer
          )
        }
      ];
      if (materials !== undefined) {
        if (materials.constants.byteLength !== 0)
          uploads.push({
            destination: directory,
            destinationOffset: constantsByte,
            bytes: new Uint8Array(
              materials.constants.buffer,
              materials.constants.byteOffset,
              materials.constants.byteLength
            )
          });
        uploads.push({
          destination: directory,
          destinationOffset: materialsByte,
          bytes: new Uint8Array(
            materials.directory.buffer,
            materials.directory.byteOffset,
            materials.directory.byteLength
          )
        });
      }
      command.uploadRegions(uploads);
      return new WorldRayScene(
        device,
        source,
        transforms,
        certificate,
        leases,
        blas,
        buildPlan,
        builder,
        buildHierarchy,
        buildScratch,
        plan,
        topBuilder,
        topScratch,
        top,
        directory,
        preparePipeline,
        prepareGroup,
        pairs.length / 4,
        empty,
        packedArena,
        accounting,
        handles
      );
    } catch (error) {
      for (const b of buffers) b.destroy();
      for (const handle of handles) accounting!.destroyed(handle);
      for (const item of blas) {
        item.geometry.destroy();
        item.entry.release();
      }
      builder?.destroy();
      topBuilder?.destroy();
      transforms?.destroy();
      certificate?.destroy();
      source.destroy();
      for (const lease of leases) lease.release();
      throw error;
    }
  }

  encode(command: GPUCommandContext): void {
    if (this.destroyed || this.poisoned || this.encoded || command.device !== this.device || command.closed) {
      throw new Error("WorldRay scene requires its live unencoded immutable publication");
    }
    this.source.assertCurrent(command);
    this.encoded = true;
    this.source.encode(command);
    this.certificate.encode(command);
    this.transforms.encode(command);
    for (const item of this.blas) {
      if (!item.build) continue;
      item.geometry.encodeBounds(command);
      this.builder.encode(command, this.buildHierarchy, this.buildScratch, item.count);
      for (const name of ["header", "nodes", "links", "references"] as const) {
        const from = this.buildPlan.hierarchy.ranges[name]!;
        const to = item.entry.plan.hierarchy.ranges[name]!;
        command.copyBufferToBuffer(
          this.buildHierarchy,
          from.offset,
          item.entry.buffer,
          item.entry.byteOffset + to.offset,
          to.bytes
        );
      }
      item.entry.observeBuild(command);
    }
    if (this.packedArena !== null) {
      for (const item of this.blas) {
        command.copyBufferToBuffer(
          item.entry.buffer,
          item.entry.byteOffset,
          this.packedArena,
          item.inlineOffset,
          item.entry.plan.hierarchy.bytes
        );
        command.copyBufferToBuffer(
          item.entry.buffer,
          item.entry.triangleOffset,
          this.packedArena,
          item.triangleOffset,
          item.count * 48
        );
      }
    }
    const pass = command.gpu_encoder.beginComputePass({ label: "WorldRay/TLAS complete pair bounds" });
    pass.setPipeline(this.preparePipeline);
    pass.setBindGroup(0, this.prepareGroup);
    pass.dispatchWorkgroups(Math.ceil(Math.max(1, this.pairs, this.source.count) / 128));
    pass.end();
    this.topBuilder.encode(command, this.top, this.topScratch, this.pairs);
    command.observeSubmission({
      submitted: (fence) => {
        this.submitted = true;
        this.completion = fence;
        void fence.catch(() => {
          this.poisoned = true;
        });
      },
      aborted: () => {
        this.poisoned = true;
      },
      failed: () => {
        this.poisoned = true;
      }
    });
    this.observeUse(command);
  }

  get valid(): boolean {
    return (
      this.encoded &&
      !this.poisoned &&
      !this.destroyed &&
      this.source.valid &&
      this.leases.every((lease) => lease.valid)
    );
  }

  /** Every later query command extends the scene lease through its last fence. */
  observeUse(command: GPUCommandContext): void {
    if (!this.valid || command.closed || command.device !== this.device) {
      throw new Error("WorldRay query requires its complete live captured scene");
    }
    if (this.useCommands.has(command)) return;
    this.useCommands.add(command);
    this.pendingCommands.add(command);
    command.observeSubmission({
      submitted: (fence) => {
        this.completion = Promise.all([this.completion, fence]).then(() => undefined);
        void this.completion.catch(() => {
          this.poisoned = true;
        });
        this.pendingCommands.delete(command);
        this.tryRetire();
      },
      aborted: () => {
        this.pendingCommands.delete(command);
        this.tryRetire();
      },
      failed: () => {
        this.poisoned = true;
        this.pendingCommands.delete(command);
        this.tryRetire();
      }
    });
  }

  retain(): void {
    if (this.destroyed || this.retiring) {
      throw new Error("Cannot retain a retired WorldRay publication");
    }
    this.references++;
  }

  release(): void {
    if (this.references <= 0) throw new Error("Unbalanced WorldRay publication release");
    this.references--;
    this.tryRetire();
  }

  retire(): Promise<void> {
    // Device loss can force destruction before the parent retirement callback.
    // Its accounting handles have already left the ledger at that point.
    if (this.destroyed) return this.retired;
    if (!this.retiring) {
      this.retiring = true;
      for (const handle of this.handles) this.accounting!.setRetired(handle, true);
      this.release();
    }
    return this.retired;
  }

  private tryRetire(): void {
    if (!this.retiring || this.references !== 0 || this.pendingCommands.size !== 0 || this.destroyed) return;
    void this.completion.then(
      () => this.destroyResources(),
      () => this.destroyResources()
    );
  }

  private destroyResources(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.builder.destroy();
    this.topBuilder.destroy();
    this.buildHierarchy.destroy();
    this.buildScratch.destroy();
    this.top.destroy();
    this.topScratch.destroy();
    this.directory.destroy();
    this.transforms.destroy();
    this.certificate.destroy();
    this.source.destroy();
    this.empty.destroy();
    this.packedArena?.destroy();
    for (const handle of this.handles) this.accounting!.destroyed(handle);
    for (const item of this.blas) {
      item.geometry.destroy();
      item.entry.release();
    }
    for (const lease of this.leases) lease.release();
    this.finishRetirement();
  }
}

function worldRayTopBoundsWgsl(plan: WorldRayBvhPlan, instances: number, pairs: number): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read> bounds: array<vec4f>;
@group(0) @binding(1) var<storage, read> top: array<u32>;
@group(0) @binding(2) var<storage, read_write> scratch: array<u32>;
@group(0) @binding(3) var<storage, read> source: array<u32>;
@group(0) @binding(4) var<storage, read_write> directory: array<u32>;
@group(0) @binding(5) var<storage, read> acceleration: array<u32>;
@group(0) @binding(6) var<storage, read> transforms: array<f32>;
fn world_ray_build_vec3(at: u32) -> vec3f {
  return bitcast<vec3f>(vec3u(acceleration[at], acceleration[at + 1u], acceleration[at + 2u]));
}
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < ${instances}u) {
    directory[8u + id.x] = source[${geometryQuerySourceRowWgsl("id.x")} + ${GEOMETRY_QUERY_SOURCE_OFFSETS.material / 4}u];
  }
  if (id.x >= ${pairs}u) {
    return;
  }
  let pair = ${plan.hierarchy.bytes / 4}u + id.x * 4u;
  let slot = top[pair];
  let at = ${plan.scratch.ranges.primitiveBounds!.offset / 4}u + id.x * 8u;
  var low = bounds[slot * 2u].xyz;
  var high = bounds[slot * 2u + 1u].xyz;
  let descriptor = directory[2] + top[pair + 1u] * 24u;
  let base = directory[descriptor + 16u];
  // A TLAS leaf represents one BLAS shard, not the whole instance. Repeating
  // the whole model AABB for every shard destroys spatial traversal quality.
  // Derive the exact transformed shard bound from its completed BLAS root.
  // Invalid transforms/builds retain the conservative bounds and fault path.
  let affine = slot * 32u;
  if (acceleration[base] > 0u && acceleration[base + 2u] == 0u &&
      (bitcast<u32>(transforms[affine + 31u]) & 0x80000000u) == 0u) {
    let node = base + directory[descriptor + 17u] + acceleration[base + 1u] * 16u;
    let object_low = min(world_ray_build_vec3(node), world_ray_build_vec3(node + 8u));
    let object_high = max(world_ray_build_vec3(node + 4u), world_ray_build_vec3(node + 12u));
    low = vec3f(3.402823466e38);
    high = vec3f(-3.402823466e38);
    for (var corner = 0u; corner < 8u; corner++) {
      let p = vec3f(select(object_low.x, object_high.x, (corner & 1u) != 0u),
        select(object_low.y, object_high.y, (corner & 2u) != 0u),
        select(object_low.z, object_high.z, (corner & 4u) != 0u));
      let world = vec3f(
        dot(vec3f(transforms[affine], transforms[affine + 4u], transforms[affine + 8u]), p) + transforms[affine + 3u],
        dot(vec3f(transforms[affine + 1u], transforms[affine + 5u], transforms[affine + 9u]), p) + transforms[affine + 7u],
        dot(vec3f(transforms[affine + 2u], transforms[affine + 6u], transforms[affine + 10u]), p) + transforms[affine + 11u]);
      low = min(low, world);
      high = max(high, world);
    }
    // Outward rounding covers f32 affine error without tightening away a hit.
    let error = max(max(abs(low), abs(high)), vec3f(1.0)) * 1e-6;
    low -= error;
    high += error;
  }
  for (var axis = 0u; axis < 3u; axis++) {
    scratch[at + axis] = bitcast<u32>(low[axis]);
    scratch[at + 4u + axis] = bitcast<u32>(high[axis]);
  }
  scratch[at + 3u] = id.x;
  scratch[at + 7u] = 0u;
}
`;
}
