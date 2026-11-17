import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "../../../gpu/ResourceAccounting.js";
import { planWorldRayBvh } from "../../rayquery/WorldRayBvhLayout.js";
import { WorldRayBvh } from "../../rayquery/WorldRayBvh.js";
import { WorldRayBlas } from "../../rayquery/WorldRayBlas.js";
import { WorldRayGeometry } from "../../rayquery/WorldRayGeometry.js";
import type { GiBrickPoolSnapshot } from "./GiBrickPool.js";
import { offsetClassSize, offsetSizeClass } from "../../../gpu/OffsetAllocator.js";
import { geometryQueryIndex } from "../../../assets/geometry-product/GeometryQueryProduct.js";

export interface GiExactShard {
  readonly blas: WorldRayBlas;
  readonly build: boolean;
  readonly geometry: WorldRayGeometry;
  readonly segment: number;
  readonly assetReference: number;
  readonly primitiveBegin: number;
  readonly primitiveCount: number;
  readonly selectedClusters: readonly number[];
}

/** Shared immutable object-space BLAS only. There is no TLAS, complete tracing
 * arena, instance/triangle copy or independently owned scene hierarchy. M2's
 * fragment index selects shard/primitive candidates for an entered brick. */
export class GiExactGeometry {
  readonly shards: readonly GiExactShard[];
  private destroyed = false;
  private readonly hierarchy: GPUBuffer;
  private readonly scratch: GPUBuffer;
  private readonly owned: GPUBuffer[] = [];
  private readonly plan;
  private readonly handles: ResourceHandle[] = [];
  readonly reservedBytes: number;
  revision = 0;
  get pinBytes(): number {
    let bytes = 0;
    const retained = this.source.retainedSourcePages;
    for (let i = 0; i < this.source.leases.length; i++) {
      for (const page of this.source.leases[i]!.pages) {
        if (retained[i]!.has(page.pageId)) {
          bytes += page.location.payloadBytes;
        }
      }
    }
    return bytes;
  }
  private builder!: WorldRayBvh;

  private constructor(
    private readonly source: GiBrickPoolSnapshot,
    private readonly accounting: ResourceAccounting | undefined,
    reservedBytes: number
  ) {
    this.reservedBytes = reservedBytes;
    this.plan = planWorldRayBvh(source.device.limits, 4096);
    this.hierarchy = source.device.createBuffer({
      label: "GI V3/exact BLAS batch hierarchy",
      size: this.plan.hierarchy.bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    this.owned.push(this.hierarchy);
    try {
      this.scratch = source.device.createBuffer({
        label: "GI V3/exact BLAS batch scratch",
        size: this.plan.scratch.bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      this.owned.push(this.scratch);
    } catch (error) {
      this.hierarchy.destroy();
      throw error;
    }
    this.shards = [];
    for (const buffer of this.owned) {
      if (accounting !== undefined) {
        this.handles.push(
          accounting.created(
            {
              kind: "buffer",
              owner: "GI V3/exact build scratch",
              bytes: buffer.size,
              category: "transient",
              label: buffer.label
            },
            buffer
          )
        );
      }
    }
  }

  static async create(
    source: GiBrickPoolSnapshot,
    maximumBytes: number,
    accounting?: ResourceAccounting
  ): Promise<GiExactGeometry> {
    const plan = planWorldRayBvh(source.device.limits, 4096);
    let required =
      plan.hierarchy.bytes + plan.scratch.bytes + WorldRayBvh.allocationBytes(source.device, plan);
    for (const lease of source.leases) {
      for (const page of lease.pages) {
        required += page.location.payloadBytes;
      }
    }
    let shards = 0;
    let rangeBytes = 0;
    let maximumRange = 0;
    const alignment = source.device.limits.minStorageBufferOffsetAlignment;
    const assets = new Set<string>();
    for (let i = 0; i < source.source.geometryKeys.length; i += 3) {
      assets.add(
        `${source.source.geometryKeys[i]}/${source.source.geometryKeys[i + 1]}/${source.source.geometryKeys[i + 2]}`
      );
    }
    for (const lease of source.leases) {
      for (const segment of lease.segments) {
        for (let assetIndex = 0; assetIndex < segment.queryAssets.length; assetIndex++) {
          if (
            !assets.has(
              `${lease.productTableSlot}/${lease.productGeneration}/${lease.assetReferenceBegin + assetIndex}`
            )
          ) {
            continue;
          }
          const asset = segment.queryAssets[assetIndex]!;
          for (let offset = 0; offset < asset.primitiveCount; offset += 4096) {
            shards++;
            const count = Math.min(4096, asset.primitiveCount - offset);
            const hierarchy = planWorldRayBvh(source.device.limits, count).hierarchy.bytes;
            const bytes =
              Math.ceil((Math.ceil(hierarchy / alignment) * alignment + count * 48) / alignment) * alignment;
            rangeBytes += bytes;
            maximumRange = Math.max(
              maximumRange,
              offsetClassSize(offsetSizeClass(bytes / alignment, true)) * alignment
            );
            required +=
              planWorldRayBvh(source.device.limits, count).hierarchy.bytes +
              count * 48 +
              source.device.limits.minStorageBufferOffsetAlignment * 2 +
              96;
          }
        }
      }
    }
    // A new page is needed only after all existing pages have less than one
    // rounded maximum range free. Charge descriptor prefix and worst tail, not
    // a whole 4MiB page for each 4096-triangle shard.
    const pageBytes = 4 * 1024 ** 2;
    const prefix = Math.ceil((16 + 2048 * 96) / alignment) * alignment;
    const minimumFill = pageBytes - prefix - maximumRange;
    if (minimumFill <= 0) {
      throw new RangeError("GI exact shard cannot fit the canonical page size class");
    }
    required += shards === 0 ? 0 : Math.ceil(rangeBytes / minimumFill) * pageBytes;
    if (!Number.isSafeInteger(required) || required > maximumBytes) {
      throw new RangeError("GI complete exact shard set exceeds its source reservation");
    }
    const result = new GiExactGeometry(source, accounting, required);
    try {
      result.builder = await WorldRayBvh.create(source.device, result.plan, false, accounting);
      let segmentIndex = 0;
      for (const lease of source.leases) {
        for (const segment of lease.segments) {
          for (let asset = 0; asset < segment.queryAssets.length; asset++) {
            if (
              !assets.has(
                `${lease.productTableSlot}/${lease.productGeneration}/${lease.assetReferenceBegin + asset}`
              )
            ) {
              continue;
            }
            const range = segment.queryAssets[asset]!;
            for (let offset = 0; offset < range.primitiveCount; offset += 4096) {
              const count = Math.min(4096, range.primitiveCount - offset);
              const selectedClusters: number[] = [];
              let clusterCursor = 0;
              let primitiveCursor = 0;
              for (const prior of lease.segments) {
                if (prior === segment) {
                  break;
                }
                clusterCursor += prior.queryAssets.reduce((sum, entry) => sum + entry.cutCount, 0);
              }
              const index = geometryQueryIndex(lease.cut.descriptor);
              for (let local = 0; local < range.cutCount; local++) {
                const cluster = lease.cut.clusters[clusterCursor + range.cutBegin + local]!;
                const triangles = index.view.getUint32(index.clusters + cluster * 8 + 4, true) & 65535;
                if (primitiveCursor + triangles > offset && primitiveCursor < offset + count) {
                  selectedClusters.push(cluster);
                }
                primitiveCursor += triangles;
              }
              const acquired = WorldRayBlas.acquire(
                source.device,
                planWorldRayBvh(source.device.limits, count),
                lease,
                lease.segments.indexOf(segment),
                asset,
                offset,
                count,
                accounting,
                4 * 1024 ** 2
              );
              let geometry: WorldRayGeometry;
              try {
                geometry = await WorldRayGeometry.create(
                  source.device,
                  result.plan,
                  result.scratch,
                  lease,
                  asset,
                  segment,
                  offset,
                  count,
                  acquired.entry.buffer,
                  accounting,
                  acquired.entry.triangleOffset
                );
              } catch (error) {
                acquired.entry.release();
                throw error;
              }
              (result.shards as GiExactShard[]).push({
                blas: acquired.entry,
                build: acquired.build,
                geometry,
                segment: segmentIndex,
                assetReference: lease.assetReferenceBegin + asset,
                primitiveBegin: range.primitiveBegin + offset,
                primitiveCount: count,
                selectedClusters: Object.freeze(selectedClusters)
              });
            }
          }
          segmentIndex++;
        }
      }
      return result;
    } catch (error) {
      result.destroy();
      throw error;
    }
  }

  releaseOrdinaryShards(requiredClusters: ReadonlySet<string>): void {
    for (let i = this.shards.length - 1; i >= 0; i--) {
      const shard = this.shards[i]!;
      const lease = shard.geometry.lease;
      if (
        shard.selectedClusters.some((cluster) =>
          requiredClusters.has(`${lease.productTableSlot}/${lease.productGeneration}/${cluster}`)
        )
      ) {
        continue;
      }
      shard.geometry.destroy();
      shard.blas.release();
      (this.shards as GiExactShard[]).splice(i, 1);
      this.revision++;
    }
  }

  releaseBuildResources(): void {
    this.builder?.destroy();
    for (const shard of this.shards) {
      shard.geometry.destroy();
    }
    for (const buffer of this.owned) {
      buffer.destroy();
    }
    for (const handle of this.handles) {
      this.accounting!.destroyed(handle);
    }
    this.owned.length = 0;
    this.handles.length = 0;
  }

  encode(command: GPUCommandContext): void {
    if (this.destroyed || command.closed || !this.source.valid) {
      throw new Error("GI exact geometry source unavailable");
    }
    for (const shard of this.shards) {
      if (!shard.build) {
        continue;
      }
      shard.geometry.encodeBounds(command);
      this.builder.encode(command, this.hierarchy, this.scratch, shard.primitiveCount);
      for (const name of ["header", "nodes", "links", "references"] as const) {
        const from = this.plan.hierarchy.ranges[name]!,
          to = shard.blas.plan.hierarchy.ranges[name]!;
        command.copyBufferToBuffer(
          this.hierarchy,
          from.offset,
          shard.blas.buffer,
          shard.blas.byteOffset + to.offset,
          to.bytes
        );
      }
      shard.blas.observeBuild(command);
    }
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.builder?.destroy();
    for (const shard of this.shards) {
      shard.geometry.destroy();
      shard.blas.release();
    }
    for (const buffer of this.owned) {
      buffer.destroy();
    }
    for (const handle of this.handles) {
      this.accounting!.destroyed(handle);
    }
  }
}
