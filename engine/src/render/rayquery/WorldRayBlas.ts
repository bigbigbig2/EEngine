import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GeometryQueryGeometryLease } from "../../gpu/VirtualGeometryResidency.js";
import { OffsetAllocator, type OffsetAllocation } from "../../gpu/OffsetAllocator.js";
import { worldRayAlign } from "./WorldRayCapacity.js";
import type { WorldRayBvhPlan } from "./WorldRayBvhLayout.js";

interface BlasCut {
  readonly key: string;
  readonly cuts: Map<string, BlasCut>;
  readonly entries: Map<string, WorldRayBlas>;
  liveEntries: number;
  readonly sourceGroups: Map<string, number>;
}

interface BlasDevice {
  readonly products: WeakMap<object, Map<string, BlasCut>>;
  readonly leases: WeakMap<GeometryQueryGeometryLease, BlasCut>;
  readonly pages: Set<WorldRayPage>;
  nextPage: number;
  nextSourceGroup: number;
}

const DESCRIPTORS = 2048;
const DESCRIPTOR_BYTES = 16 + DESCRIPTORS * 96;

/** Canonical immutable ranges, not a second packed copy of static geometry.
 * Free ranges can be written while other submitted ranges are being read. */
export interface WorldRayPage {
  readonly buffer: GPUBuffer;
  readonly id: number;
  readonly allocator: OffsetAllocator;
  readonly slots: number[];
  readonly pages: Set<WorldRayPage>;
  readonly accounting?: ResourceAccounting;
  readonly handle?: ResourceHandle;
  live: number;
}

/** Immutable static BLAS sharing, scoped to a device and immutable Product
 * descriptor. Every scene still owns its current decoder/page lease. Object
 * space nodes contain no physical page addresses, so relocation can share
 * bounds while rebinding the new Product directory. No idle cache allocation
 * survives the last scene fence. Preparing/aborted builds never enter reuse. */
export class WorldRayBlas {
  private static readonly devices = new WeakMap<GPUDevice, BlasDevice>();
  private references = 1;
  private submitted = false;
  private poisoned = false;
  private released = false;
  readonly triangles: GPUBuffer;
  readonly buffer: GPUBuffer;
  readonly triangleOffset: number;
  readonly byteOffset: number;
  readonly sourceGroup: number;

  private constructor(
    readonly page: WorldRayPage,
    readonly descriptor: number,
    readonly allocation: OffsetAllocation,
    readonly plan: WorldRayBvhPlan,
    private readonly cut: BlasCut,
    private readonly key: string,
    segmentIndex: number,
    alignment: number
  ) {
    this.buffer = this.triangles = page.buffer;
    this.byteOffset = allocation.offset * alignment;
    this.triangleOffset = this.byteOffset + worldRayAlign(plan.hierarchy.bytes, alignment);
    this.sourceGroup = segmentIndex;
  }

  static acquire(
    device: GPUDevice,
    plan: WorldRayBvhPlan,
    lease: GeometryQueryGeometryLease,
    segmentIndex: number,
    asset: number,
    offset: number,
    count: number,
    accounting?: ResourceAccounting,
    pageBytes = 1024 * 1024
  ): { entry: WorldRayBlas; build: boolean } {
    let state = this.devices.get(device);
    if (state === undefined) {
      state = {
        products: new WeakMap(),
        leases: new WeakMap(),
        pages: new Set(),
        nextPage: 1,
        nextSourceGroup: 1
      };
      this.devices.set(device, state);
    }
    let cut = state.leases.get(lease);
    if (cut === undefined || cut.liveEntries === 0) {
      let cuts = state.products.get(lease.cut.descriptor);
      if (cuts === undefined) {
        cuts = new Map();
        state.products.set(lease.cut.descriptor, cuts);
      }
      // Compute/hash the complete logical cut once per lease, not once per
      // cluster shard. Otherwise large cuts produce quadratic cold CPU work.
      const cutKey = `${lease.segments.map((segment) => segment.metadata.size).join(",")}/${lease.cut.clusters.join(",")}`;
      cut = cuts.get(cutKey);
      if (cut === undefined) {
        cut = { key: cutKey, cuts, entries: new Map(), liveEntries: 0, sourceGroups: new Map() };
        cuts.set(cutKey, cut);
      }
      state.leases.set(lease, cut);
    }
    const key = `${lease.productTableSlot}/${lease.productGeneration}/${lease.assetReferenceBegin}/${plan.primitiveCapacity}/${segmentIndex}/${asset}/${offset}/${count}`;
    const existing = cut.entries.get(key);
    if (existing !== undefined && existing.submitted && !existing.poisoned && !existing.released) {
      existing.references++;
      return { entry: existing, build: false };
    }
    const alignment = device.limits.minStorageBufferOffsetAlignment;
    const units = Math.ceil((worldRayAlign(plan.hierarchy.bytes, alignment) + count * 48) / alignment);
    let page: WorldRayPage | undefined;
    let allocation: OffsetAllocation | undefined;
    for (const candidate of state.pages) {
      if (candidate.slots.length === 0) {
        continue;
      }
      const range = candidate.allocator.allocate(units);
      if (range !== undefined) {
        page = candidate;
        allocation = range;
        break;
      }
    }
    if (page === undefined) {
      const prefix = worldRayAlign(DESCRIPTOR_BYTES, alignment);
      const size = Math.min(
        device.limits.maxStorageBufferBindingSize,
        device.limits.maxBufferSize,
        Math.max(pageBytes, prefix + units * alignment)
      );
      if (size < prefix + units * alignment) {
        throw new RangeError("Canonical query shard exceeds the negotiated AS page");
      }
      const buffer = device.createBuffer({
        label: "WorldRay/canonical AS page",
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      const allocator = new OffsetAllocator(Math.floor(size / alignment), DESCRIPTORS * 2 + 4);
      allocator.allocate(prefix / alignment);
      page = {
        buffer,
        id: state.nextPage++,
        allocator,
        slots: [],
        pages: state.pages,
        live: 0,
        accounting,
        handle: accounting?.created(
          {
            kind: "buffer",
            category: "resident",
            owner: "WorldRay/canonical AS page",
            label: buffer.label,
            bytes: size
          },
          buffer
        )
      };
      for (let index = DESCRIPTORS - 1; index >= 0; index--) {
        page.slots.push(index);
      }
      state.pages.add(page);
      allocation = allocator.allocate(units);
    }
    if (allocation === undefined) {
      throw new Error("Canonical AS page allocation failed");
    }
    page.live++;
    const sourceKey = `${lease.productTableSlot}/${lease.productGeneration}/${lease.assetReferenceBegin}/${segmentIndex}`;
    let sourceGroup = cut.sourceGroups.get(sourceKey);
    if (sourceGroup === undefined) {
      sourceGroup = state.nextSourceGroup++;
      if (sourceGroup >= 0xffffffff) {
        throw new RangeError("Query source group identity exhausted");
      }
      cut.sourceGroups.set(sourceKey, sourceGroup);
    }
    const entry = new WorldRayBlas(
      page,
      page.slots.pop()!,
      allocation,
      plan,
      cut,
      key,
      sourceGroup,
      alignment
    );
    cut.liveEntries++;
    // A concurrently prepared candidate may build separately. Only a submitted
    // entry replaces this index; that does not change any retained old entry.
    return { entry, build: true };
  }

  descriptorUpload(words: Uint32Array):
    | {
        destination: GPUBuffer;
        destinationOffset: number;
        bytes: Uint8Array;
      }
    | undefined {
    if (this.submitted) {
      return undefined;
    }
    return {
      destination: this.buffer,
      destinationOffset: 16 + this.descriptor * 96,
      bytes: new Uint8Array(words.buffer, words.byteOffset, words.byteLength)
    };
  }

  observeBuild(command: GPUCommandContext): void {
    command.observeSubmission({
      submitted: (fence) => {
        this.submitted = true;
        this.cut.entries.set(this.key, this);
        void fence.catch(() => {
          this.poisoned = true;
        });
      },
      aborted: () => {},
      failed: () => {
        this.poisoned = true;
      }
    });
  }

  /** Each holder calls this only after its complete scene retirement/abort. */
  release(): void {
    if (this.released) {
      return;
    }
    if (--this.references !== 0) {
      return;
    }
    this.released = true;
    if (this.cut.entries.get(this.key) === this) {
      this.cut.entries.delete(this.key);
    }
    if (--this.cut.liveEntries === 0) {
      this.cut.cuts.delete(this.cut.key);
    }
    this.page.allocator.free(this.allocation);
    this.page.slots.push(this.descriptor);
    if (--this.page.live === 0) {
      this.page.pages.delete(this.page);
      this.page.buffer.destroy();
      if (this.page.handle !== undefined) {
        this.page.accounting!.destroyed(this.page.handle);
      }
    }
  }
}
