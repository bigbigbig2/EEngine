import { SURFEL_GI_ABI } from "./SurfelGiAbi.js";
import { worldRayAlign } from "../../rayquery/WorldRayCapacity.js";
import type {
  ResourceAccounting,
  ResourceHandle,
  AccountedResourceCategory
} from "../../../gpu/ResourceAccounting.js";

export interface SurfelGiPoolLayout {
  readonly capacity: number;
  readonly words: number;
  readonly spatial: number;
  readonly lifecycle: number;
  readonly moments: readonly [number, number];
  readonly guiding: number;
  readonly radial: readonly [number, number];
  readonly touched: number;
  readonly free: number;
  readonly active: readonly [number, number];
  readonly valid: number;
}

/** One finite arena reduces integrator binding pressure, without aliasing any
 * numeric role. Offsets are u32 words; bind whole arena once per dispatch. */
export function planSurfelGiPool(capacity: number, maximumBytes: number): SurfelGiPoolLayout {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity >= 0x00ffffff) {
    throw new RangeError("Surfel GI pool capacity must fit the slot domain");
  }
  let words = 0;
  const range = (stride: number): number => {
    const at = worldRayAlign(words * 4, 16) / 4;
    words = at + (capacity * stride) / 4;
    return at;
  };
  const spatial = range(SURFEL_GI_ABI.spatial.stride);
  const lifecycle = range(SURFEL_GI_ABI.lifecycle.stride);
  const moments = [range(SURFEL_GI_ABI.moments.stride), range(SURFEL_GI_ABI.moments.stride)] as const;
  const guiding = range(SURFEL_GI_ABI.guiding.stride);
  const radial = [range(SURFEL_GI_ABI.radial.stride), range(SURFEL_GI_ABI.radial.stride)] as const;
  const free = range(4);
  const active = [range(4), range(4)] as const;
  const valid = range(4);
  // Only touched has concurrent writers. Keep it last so the numeric arena
  // uses ordinary cached loads without spending another storage binding.
  const touched = range(4);
  if (!Number.isSafeInteger(words) || words > 0xffffffff || words * 4 > maximumBytes) {
    throw new RangeError(`Surfel GI complete pool requires ${words * 4} bytes, limit ${maximumBytes}`);
  }
  return Object.freeze({
    capacity,
    words,
    spatial,
    lifecycle,
    moments,
    guiding,
    radial,
    touched,
    free,
    active,
    valid
  });
}

export class SurfelGiPool {
  readonly layout: SurfelGiPoolLayout;
  readonly buffer: GPUBuffer;
  readonly control: GPUBuffer;
  readonly indirect: GPUBuffer;
  private destroyed = false;
  private readonly resources = new Map<object, ResourceHandle>();

  constructor(
    readonly device: GPUDevice,
    capacity: number,
    private readonly accounting?: ResourceAccounting
  ) {
    this.layout = planSurfelGiPool(
      capacity,
      Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize)
    );
    const allocated: GPUBuffer[] = [];
    try {
      this.buffer = device.createBuffer({
        label: "SurfelGI/persistent pool",
        size: this.layout.words * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      allocated.push(this.buffer);
      this.control = device.createBuffer({
        label: "SurfelGI/counters and publication",
        size: 512,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
      allocated.push(this.control);
      this.indirect = device.createBuffer({
        label: "SurfelGI/active dispatch arguments",
        size: 32,
        usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      });
      allocated.push(this.indirect);
      this.account(this.buffer, "history");
      this.account(this.control, "resident");
      this.account(this.indirect, "resident");
    } catch (error) {
      for (const buffer of allocated) this.release(buffer);
      throw error;
    }
  }

  /** Accounting only: subowners retain their own resources and destruction. */
  account(
    resource: GPUBuffer | GPUTexture,
    category: AccountedResourceCategory,
    textureBytes?: number
  ): void {
    if (this.accounting === undefined) return;
    const texture = textureBytes !== undefined;
    this.resources.set(
      resource,
      this.accounting.created(
        {
          kind: texture ? "texture" : "buffer",
          category,
          owner: "SurfelGI/View",
          bytes: textureBytes ?? (resource as GPUBuffer).size,
          label: resource.label
        },
        resource
      )
    );
  }

  release(resource: GPUBuffer | GPUTexture): void {
    resource.destroy();
    const handle = this.resources.get(resource);
    if (handle !== undefined) {
      this.accounting!.destroyed(handle);
      this.resources.delete(resource);
    }
  }

  markRetired(): void {
    if (this.destroyed) return;
    for (const handle of this.resources.values()) this.accounting!.setRetired(handle, true);
  }

  get byteLength(): number {
    return this.buffer.size + this.control.size + this.indirect.size;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.release(this.buffer);
    this.release(this.control);
    this.release(this.indirect);
  }
}

/** One binding, two disjoint access domains. Numeric fields have one invocation
 * writer and dispatch-separated readers; only touched/control require atomics. */
export function surfelGiPoolWgsl(layout: SurfelGiPoolLayout): string {
  return /* wgsl */ `
const SURFEL_CAPACITY: u32 = ${layout.capacity}u;
const SURFEL_SPATIAL: u32 = ${layout.spatial}u;
const SURFEL_LIFECYCLE: u32 = ${layout.lifecycle}u;
const SURFEL_MOMENTS: vec2u = vec2u(${layout.moments[0]}u, ${layout.moments[1]}u);
const SURFEL_GUIDING: u32 = ${layout.guiding}u;
const SURFEL_RADIAL: vec2u = vec2u(${layout.radial[0]}u, ${layout.radial[1]}u);
const SURFEL_TOUCHED: u32 = ${layout.touched}u;
const SURFEL_FREE: u32 = ${layout.free}u;
const SURFEL_ACTIVE: vec2u = vec2u(${layout.active[0]}u, ${layout.active[1]}u);
const SURFEL_VALID: u32 = ${layout.valid}u;
struct SurfelPoolStorage {
  data: array<u32, ${layout.touched}>, touched: array<atomic<u32>, ${layout.capacity}>,
}
@group(1) @binding(0) var<storage, read_write> surfel_pool: SurfelPoolStorage;
@group(1) @binding(2) var<storage, read_write> surfel_control: array<atomic<u32>>;
fn surfel_word(at: u32) -> u32 {
  return surfel_pool.data[at];
}
fn surfel_float(at: u32) -> f32 {
  return bitcast<f32>(surfel_word(at));
}
fn surfel_vec3(at: u32) -> vec3f {
  return vec3f(surfel_float(at), surfel_float(at + 1u), surfel_float(at + 2u));
}
fn surfel_vec4(at: u32) -> vec4f {
  return vec4f(surfel_vec3(at), surfel_float(at + 3u));
}
fn surfel_store(at: u32, value: u32) {
  surfel_pool.data[at] = value;
}
fn surfel_touch(slot: u32, income: u32) {
  // All writers in Find/Integrate/Resolve monotonically increase this value;
  // Age exchanges it only in a separate dispatch. Skipping a saturated max
  // preserves donor rent/importance exactly and avoids contended writes.
  if (atomicLoad(&surfel_pool.touched[slot]) < income) {
    atomicMax(&surfel_pool.touched[slot], income);
  }
}
fn surfel_store_float(at: u32, value: f32) {
  surfel_store(at, bitcast<u32>(value));
}
fn surfel_store_vec4(at: u32, value: vec4f) {
  for (var c = 0u; c < 4u; c++) {
    surfel_store_float(at + c, value[c]);
  }
}
fn surfel_position(slot: u32) -> vec3f {
  return surfel_vec3(SURFEL_SPATIAL + slot * 8u);
}
fn surfel_normal(slot: u32) -> vec3f {
  return surfel_vec3(SURFEL_SPATIAL + slot * 8u + 4u);
}
`;
}
