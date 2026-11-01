import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { geometryQueryPipelines } from "../../gpu/GeometryQueryPipelines.js";
import type {
  GeometryQueryGeometryLease,
  GeometryQueryGeometrySegment
} from "../../gpu/VirtualGeometryResidency.js";
import type { GeometryQueryInstanceSnapshot } from "../../gpu/GeometryQueryInstanceSnapshot.js";
import type { GeometryQueryTransforms } from "../../gpu/GeometryQueryTransforms.js";
import type { GpuNativeMaterialPublication } from "../../gpu/GpuNativeMaterialPublication.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { SCGI_ABI_WGSL } from "./ScgiAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { planScgiBvh, type ScgiBvhPlan } from "./ScgiBvhLayout.js";
import { ScgiBvhBuild } from "./ScgiBvhBuild.js";
import type { ScgiQueryBlas } from "./ScgiQueryBlas.js";
import { geometryQueryDomainWords, type GeometryQueryDomain } from "../../gpu/GeometryQueryDomain.js";

/** One page owns stable six-vec4u descriptor slots and canonical BLAS ranges with
 * exact decoded f32 positions. Source attributes remain in Product pages. */
export const SCGI_QUERY_DESCRIPTOR_WORDS = 24;

export interface ScgiQueryArenaGeometry {
  readonly entry: ScgiQueryBlas;
  readonly lease: GeometryQueryGeometryLease;
  readonly segment: GeometryQueryGeometrySegment;
  readonly asset: number;
  readonly primitiveOffset: number;
  readonly primitiveCount: number;
}

export interface ScgiQueryArenaRoute {
  readonly segment: GeometryQueryGeometrySegment;
  readonly lease: GeometryQueryGeometryLease;
  readonly classIndex: number;
  readonly sourceGroup: number;
  readonly tlas: GPUBuffer;
  readonly group: GPUBindGroup;
  readonly settings: GPUBuffer;
}

/** Finite physical arena. Geometry descriptors are sorted by complete Product
 * asset identity; GPU instance selection never scans every asset per ray. */
export class ScgiQueryArena {
  readonly routes: ScgiQueryArenaRoute[] = [];
  private readonly owned: GPUBuffer[] = [];
  private destroyed = false;
  private readonly handles: ResourceHandle[] = [];
  private accounting: ResourceAccounting | undefined;
  private buildRetired = false;
  private constructor(
    readonly buffer: GPUBuffer,
    readonly plan: ScgiBvhPlan,
    readonly geometries: readonly ScgiQueryArenaGeometry[],
    readonly descriptorOffsets: readonly number[],
    readonly payloadOffsets: readonly number[],
    readonly pairCount: number,
    readonly pairWords: Uint32Array,
    private readonly device: GPUDevice,
    private readonly scratch: GPUBuffer,
    private readonly builder: ScgiBvhBuild,
    private readonly pipelines: readonly GPUComputePipeline[],
    private readonly previous?: ScgiQueryArena
  ) {}

  get byteLength(): number {
    return (
      (this.buildRetired ? 0 : this.builder.byteLength + this.scratch.size) +
      this.buffer.size +
      this.owned.reduce(
        (n, b) => n + (this.buildRetired && this.routes.some((route) => route.settings === b) ? 0 : b.size),
        0
      )
    );
  }

  static async create(
    device: GPUDevice,
    geometries: readonly ScgiQueryArenaGeometry[],
    source: GeometryQueryInstanceSnapshot,
    transforms: GeometryQueryTransforms,
    materials: GpuNativeMaterialPublication,
    subgroup: boolean,
    domain?: GeometryQueryDomain,
    previous?: ScgiQueryArena,
    maximumBytes = Number.MAX_SAFE_INTEGER,
    accounting?: ResourceAccounting
  ): Promise<ScgiQueryArena> {
    const sorted = [...geometries].sort(
      (a, b) =>
        a.lease.productTableSlot - b.lease.productTableSlot ||
        a.lease.productGeneration - b.lease.productGeneration ||
        a.lease.assetReferenceBegin + a.asset - b.lease.assetReferenceBegin - b.asset ||
        a.segment.queryAssets[a.asset]!.primitiveBegin +
          a.primitiveOffset -
          b.segment.queryAssets[b.asset]!.primitiveBegin -
          b.primitiveOffset
    );
    const page = sorted[0]!.entry.page;
    if (sorted.some((item) => item.entry.page !== page)) {
      throw new Error("A query arena must bind one canonical AS page");
    }
    const buffer = page.buffer;
    const byAsset = new Map<string, number[]>();
    for (let index = 0; index < sorted.length; index++) {
      const item = sorted[index]!;
      const key = `${item.lease.productTableSlot}/${item.lease.productGeneration}/${item.lease.assetReferenceBegin + item.asset}`;
      let indices = byAsset.get(key);
      if (indices === undefined) {
        indices = [];
        byAsset.set(key, indices);
      }
      indices.push(index);
    }
    const pairs: number[] = [];
    for (let slot = 0; slot < source.count; slot++) {
      const keys = source.geometryKeys;
      const indices = byAsset.get(`${keys[slot * 3]}/${keys[slot * 3 + 1]}/${keys[slot * 3 + 2]}`);
      if (indices === undefined) {
        continue;
      }
      for (const index of indices) {
        const item = sorted[index]!;
        pairs.push(slot, item.entry.descriptor, item.primitiveOffset, item.primitiveCount);
      }
    }
    const pairCount = pairs.length / 4;
    const capacity = Math.max(1, pairCount);
    const plan = planScgiBvh(device.limits, capacity);
    if (Math.ceil(capacity / 128) > device.limits.maxComputeWorkgroupsPerDimension) {
      throw new RangeError("Complete instance-shard query domain exceeds dispatch limits");
    }
    const segments = [...new Set(sorted.map((item) => item.segment))];
    const routeCount = 1 + segments.length * Math.max(0, materials.rasterClasses.length - 1);
    const tlasBytes = plan.hierarchy.bytes + Math.max(16, pairs.length * 4);
    if (tlasBytes > Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize)) {
      throw new RangeError("Complete TLAS leaf references exceed binding limits");
    }
    const requiredBytes =
      buffer.size +
      plan.scratch.bytes +
      ScgiBvhBuild.allocationBytes(device, plan) +
      routeCount * (64 + tlasBytes);
    if (requiredBytes > maximumBytes) {
      throw new RangeError(
        "Complete canonical AS page exceeds remaining publication budget before allocation"
      );
    }
    const offsets = sorted.map((item) => item.entry.byteOffset);
    const payloads = sorted.map((item) => item.entry.triangleOffset);
    const pairWords = Uint32Array.from(pairs);
    let scratch: GPUBuffer | undefined;
    let builder: ScgiBvhBuild | undefined;
    let owner: ScgiQueryArena | undefined;
    try {
      scratch = device.createBuffer({
        label: "SCGI/scene TLAS scratch",
        size: plan.scratch.bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      builder = await ScgiBvhBuild.create(device, plan, subgroup, accounting);
      const cache = geometryQueryPipelines(device);
      const entries: GPUBindGroupLayoutEntry[] = Array.from({ length: 7 }, (_, binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: binding === 0 ? "uniform" : binding === 6 ? "storage" : "read-only-storage" }
      }));
      const layout = cache.layouts.obtainBindGroupLayout({ entries });
      const code = scgiArenaInstancesWgsl(plan);
      const pipelines: GPUComputePipeline[] = [];
      for (const entryPoint of ["classify", "offsets", "scatter"]) {
        pipelines.push(
          await cache.prepare({
            label: `SCGI/scene instances ${entryPoint}`,
            layout: { bindGroupLayouts: [{ entries }] },
            compute: { module: { code }, entryPoint }
          })
        );
      }
      const compatible =
        previous !== undefined &&
        previous.geometries.length === sorted.length &&
        previous.plan.primitiveCapacity === plan.primitiveCapacity &&
        previous.pairWords.length === pairWords.length &&
        previous.pairWords.every((word, index) => word === pairWords[index]) &&
        previous.geometries.every(
          (item, i) =>
            item.entry === sorted[i]!.entry &&
            item.lease.segments.indexOf(item.segment) ===
              sorted[i]!.lease.segments.indexOf(sorted[i]!.segment)
        );
      owner = new ScgiQueryArena(
        buffer,
        plan,
        sorted,
        offsets,
        payloads,
        pairCount,
        pairWords,
        device,
        scratch,
        builder,
        pipelines,
        compatible ? previous : undefined
      );
      // Opaque uses one scene-wide route; MASK only uses source banks belonging
      // to that physical segment, with its complete native coverage program.
      for (let segmentIndex = -1; segmentIndex < segments.length; segmentIndex++) {
        const segment = segments[Math.max(0, segmentIndex)]!;
        const item = sorted.find((item) => item.segment === segment)!;
        const classIndices = segmentIndex < 0 ? [0] : materials.rasterClasses.map((_, i) => i).slice(1);
        for (const classIndex of classIndices) {
          const sourceGroup = segmentIndex < 0 ? 0xffffffff : item.entry.sourceGroup;
          const settings = device.createBuffer({
            label: "SCGI/scene route",
            size: 64,
            usage: GPUBufferUsage.UNIFORM,
            mappedAtCreation: true
          });
          owner.owned.push(settings);
          const values = settings.getMappedRange();
          new Uint32Array(values).set([pairCount, Math.ceil(capacity / 128), sourceGroup, classIndex]);
          new Float32Array(values).set(geometryQueryDomainWords(domain), 8);
          settings.unmap();
          const tlas = device.createBuffer({
            label: "SCGI/scene TLAS",
            size: tlasBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
            mappedAtCreation: true
          });
          new Uint32Array(tlas.getMappedRange(), plan.hierarchy.bytes).set(pairWords);
          tlas.unmap();
          owner.owned.push(tlas);
          const group = device.createBindGroup({
            layout,
            entries: [
              settings,
              source.sourceSnapshot,
              transforms.records,
              tlas,
              buffer,
              materials.rasterDirectory,
              scratch
            ].map((resource, binding) => ({ binding, resource: { buffer: resource } }))
          });
          owner.routes.push({ segment, lease: item.lease, classIndex, sourceGroup, tlas, group, settings });
        }
      }
      owner.accounting = accounting;
      if (accounting !== undefined) {
        for (const resource of [scratch, ...owner.owned]) {
          owner.handles.push(
            accounting.created(
              {
                kind: "buffer",
                owner: "SCGI/shared query arena",
                category: "resident",
                label: resource.label,
                bytes: resource.size
              },
              resource
            )
          );
        }
      }
      // Source-group IDs are immutable arena descriptor fields, not material
      // identities. Publish them with an encoder copy before instance building.
      return owner;
    } catch (error) {
      if (owner !== undefined) {
        owner.destroy();
      } else {
        scratch?.destroy();
        builder?.destroy();
      }
      throw error;
    }
  }

  encode(command: GPUCommandContext, reusePrevious = false): void {
    if (this.destroyed) {
      throw new Error("Query arena is retired");
    }
    const descriptors: { destination: GPUBuffer; destinationOffset: number; bytes: Uint8Array }[] = [];
    for (const item of this.geometries) {
      const range = item.segment.queryAssets[item.asset]!;
      const values = new Uint32Array([
        8,
        item.segment.queryTrianglePrefixWordOffset,
        item.asset,
        item.lease.productGeneration,
        range.primitiveBegin + item.primitiveOffset,
        item.primitiveCount,
        range.cutBegin,
        range.cutCount,
        item.lease.productTableSlot,
        item.lease.assetReferenceBegin + item.asset,
        0,
        0,
        new DataView(
          item.lease.cut.descriptor.assetRecords.buffer,
          item.lease.cut.descriptor.assetRecords.byteOffset
        ).getUint32(item.asset * 128 + 88, true),
        0,
        0,
        0,
        item.entry.byteOffset / 4,
        item.entry.plan.hierarchy.ranges.nodes!.offset / 4,
        item.entry.plan.hierarchy.ranges.links!.offset / 4,
        item.entry.triangleOffset / 4,
        item.primitiveOffset,
        item.entry.sourceGroup,
        0,
        0
      ]);
      const upload = item.entry.descriptorUpload(values);
      if (upload !== undefined) {
        descriptors.push(upload);
      }
    }
    command.uploadRegions(descriptors);
    for (let routeIndex = 0; routeIndex < this.routes.length; routeIndex++) {
      const route = this.routes[routeIndex]!;
      for (let phase = 0; phase < 3; phase++) {
        const pass = beginNativeComputePass(command, 153, { label: "SCGI/scene TLAS selection" });
        pass.setPipeline(this.pipelines[phase]!);
        pass.setBindGroup(0, route.group);
        pass.dispatchWorkgroups(phase === 1 ? 1 : Math.ceil(this.plan.primitiveCapacity / 128));
        pass.end();
      }
      const previous =
        !reusePrevious || this.previous?.destroyed ? undefined : this.previous?.routes[routeIndex];
      if (
        previous !== undefined &&
        previous.classIndex === route.classIndex &&
        previous.sourceGroup === route.sourceGroup
      ) {
        command.copyBufferToBuffer(previous.tlas, 0, route.tlas, 0, this.plan.hierarchy.bytes);
        this.builder.encodeUpdate(command, route.tlas, this.scratch, this.plan.primitiveCapacity);
      } else {
        this.builder.encode(command, route.tlas, this.scratch, this.plan.primitiveCapacity, true);
      }
    }
  }

  /** Only the immutable page/TLAS survive their publication build fence. */
  retireBuildResources(): void {
    if (this.destroyed || this.buildRetired) {
      return;
    }
    this.builder.destroy();
    this.scratch.destroy();
    for (const route of this.routes) {
      route.settings.destroy();
    }
    if (this.accounting !== undefined) {
      for (let index = 0; index < this.handles.length; index++) {
        if (index === 0 || this.routes.some((route) => route.settings === this.owned[index - 1])) {
          this.accounting.destroyed(this.handles[index]!);
        }
      }
    }
    this.buildRetired = true;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    if (!this.buildRetired) {
      this.builder.destroy();
      this.scratch.destroy();
    }
    for (const buffer of this.owned) {
      if (this.buildRetired && this.routes.some((route) => route.settings === buffer)) {
        continue;
      }
      buffer.destroy();
    }
    for (let index = 0; index < this.handles.length; index++) {
      if (
        this.buildRetired &&
        (index === 0 || this.routes.some((route) => route.settings === this.owned[index - 1]))
      ) {
        continue;
      }
      this.accounting!.destroyed(this.handles[index]!);
    }
  }
}

function scgiArenaInstancesWgsl(plan: ScgiBvhPlan): string {
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${SCGI_ABI_WGSL}
struct Settings { count: u32, blocks: u32, source_group: u32, coverage_class: u32,
  reserved: vec4u, domain_low: vec4f, domain_high: vec4f, }
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var<storage, read> source: array<EEngineInstanceRecord>;
@group(0) @binding(2) var<storage, read> instances: array<ScgiInstance>;
@group(0) @binding(3) var<storage, read> leaves: array<u32>;
@group(0) @binding(4) var<storage, read> arena: array<u32>;
@group(0) @binding(5) var<storage, read> materials: array<vec4u>;
@group(0) @binding(6) var<storage, read_write> scratch: array<u32>;
var<workgroup> prefix: array<u32, 128>;
const COUNTS = ${plan.scratch.ranges.selectionCounts!.offset / 4}u;
const OFFSETS = ${plan.scratch.ranges.selectionOffsets!.offset / 4}u;
const BOUNDS = ${plan.scratch.ranges.primitiveBounds!.offset / 4}u;
const INPUT = ${plan.scratch.ranges.input!.offset / 4}u;
const LEAVES = ${plan.hierarchy.bytes / 4}u;
fn shard_bounds(pair: u32) -> mat2x3f {
  let leaf_ref = LEAVES + pair * 4u;
  let slot = leaves[leaf_ref];
  let at = 4u + leaves[leaf_ref + 1u] * 24u;
  let base = arena[at + 16u];
  let root = arena[base + 1u];
  let node = base + arena[at + 17u] + root * 16u;
  var low = min(bitcast<vec3f>(vec3u(arena[node], arena[node + 1u], arena[node + 2u])),
    bitcast<vec3f>(vec3u(arena[node + 8u], arena[node + 9u], arena[node + 10u])));
  var high = max(bitcast<vec3f>(vec3u(arena[node + 4u], arena[node + 5u], arena[node + 6u])),
    bitcast<vec3f>(vec3u(arena[node + 12u], arena[node + 13u], arena[node + 14u])));
  // Corrupt BLAS/transform must remain reachable and report unknown/fault.
  if (arena[base + 2u] != 0u || root >= arena[base] * 2u - 1u ||
      (instances[slot].shardGenerationMaskFlags[3] & 0x80000000u) != 0u) {
    low = source[slot].bounds_min.xyz;
    high = source[slot].bounds_max.xyz;
  }
  let model = eengine_instance_current_object_to_world(source[slot]);
  var world_low = vec3f(3.402823466e38);
  var world_high = vec3f(-3.402823466e38);
  for (var corner = 0u; corner < 8u; corner++) {
    let position = vec3f(select(low.x, high.x, (corner & 1u) != 0u),
      select(low.y, high.y, (corner & 2u) != 0u), select(low.z, high.z, (corner & 4u) != 0u));
    let world = (model * vec4f(position, 1.0)).xyz;
    world_low = min(world_low, world);
    world_high = max(world_high, world);
  }
  return mat2x3f(world_low, world_high);
}
fn selected(pair: u32) -> bool {
  if (pair >= settings.count) { return false; }
  let leaf_ref = LEAVES + pair * 4u;
  let slot = leaves[leaf_ref];
  let item = source[slot];
  if (!eengine_instance_active(item) || !eengine_instance_virtual_geometry(item) ||
      item.material_handle >= arrayLength(&materials)) { return false; }
  let route = materials[item.material_handle];
  let at = 4u + leaves[leaf_ref + 1u] * 24u;
  let bounds = shard_bounds(pair);
  return route.w != 0u && route.y == settings.coverage_class &&
    (settings.source_group == 0xffffffffu || arena[at + 21u] == settings.source_group) &&
    (settings.domain_low.w == 0.0 ||
      (all(bounds[1] >= settings.domain_low.xyz) && all(bounds[0] <= settings.domain_high.xyz)));
}
@compute @workgroup_size(128)
fn classify(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  prefix[lane] = u32(selected(group.x * 128u + lane));
  workgroupBarrier();
  for (var width = 64u; width > 0u; width >>= 1u) {
    if (lane < width) { prefix[lane] += prefix[lane + width]; }
    workgroupBarrier();
  }
  if (lane == 0u) { scratch[COUNTS + group.x] = prefix[0]; }
}
@compute @workgroup_size(1)
fn offsets() {
  var total = 0u;
  for (var block = 0u; block < settings.blocks; block++) {
    scratch[OFFSETS + block] = total;
    total += scratch[COUNTS + block];
  }
  scratch[INPUT] = total;
}
@compute @workgroup_size(128)
fn scatter(@builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {
  let pair = group.x * 128u + lane;
  let keep = u32(selected(pair));
  prefix[lane] = keep;
  workgroupBarrier();
  for (var width = 1u; width < 128u; width <<= 1u) {
    var add = 0u;
    if (lane >= width) { add = prefix[lane - width]; }
    workgroupBarrier();
    prefix[lane] += add;
    workgroupBarrier();
  }
  if (keep == 0u) { return; }
  let bounds = shard_bounds(pair);
  let at = BOUNDS + (scratch[OFFSETS + group.x] + prefix[lane] - 1u) * 8u;
  for (var axis = 0u; axis < 3u; axis++) {
    scratch[at + axis] = bitcast<u32>(bounds[0][axis]);
    scratch[at + 4u + axis] = bitcast<u32>(bounds[1][axis]);
  }
  // Full pair ID is reversible without a per-instance descriptor copy.
  scratch[at + 3u] = pair;
  scratch[at + 7u] = 0xffffffffu;
}
`;
}
