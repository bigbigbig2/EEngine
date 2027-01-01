/**
 * 帧图：收集渲染通道与资源依赖，编译资源生命周期，并按依赖顺序执行 GPU 命令。
 */

import { estimateTextureBytes, textureBlockInfo } from "../gpu/ResourceAccounting.js";
import { Signal } from "../core/Signal.js";
import type {
  FrameGraphResourceDomain,
  ResourceDescriptor,
  ResourceEntry,
  ResourceId,
  ResourceNode,
} from "./ResourceHandle.js";
import { isTransientEntry } from "./ResourceHandle.js";
import type { GPUBufferAllocator, GPUBufferClearEncoder } from "../gpu/GPUBufferAllocator.js";
import type { GPUTextureAllocator } from "../gpu/GPUTextureAllocator.js";
import type { GPUTextureContext } from "../gpu/GPUTextureContext.js";
import { createNativeTexture } from "../gpu/GPUTextureDescriptors.js";
import type { CapturedTopology } from "../devtools/CaptureSchema.js";
import type { AsyncSampleTicket } from "../devtools/FrameStore.js";

export type FrameGraphCommandEncoder = {
  readonly gpu_encoder: GPUCommandEncoder;
  readonly device?: GPUDevice;
  readonly isGPUCommandContext?: boolean;
  beginRenderPass?(descriptor: GPURenderPassDescriptor): GPURenderPassEncoder;
  beginComputePass?(descriptor?: GPUComputePassDescriptor): GPUComputePassEncoder;
  clearBuffer?(buffer: GPUBuffer, offset?: number, size?: number): void;
};

export type FrameGraphGraphicsResources = {
  readonly device: GPUDevice;
  readonly buffer_allocator_main: GPUBufferAllocator;
  readonly allocator_textures: GPUTextureAllocator;
};

/** Optional deep-capture hook for attributing CPU command-encoding cost per pass. */
export interface FrameGraphDiagnostics {
  beginPass(passId: number): AsyncSampleTicket | null;
  endPass(ticket: AsyncSampleTicket | null): void;
}

/** 帧图执行期间共享的设备、命令编码器和资源管理上下文。 */
export class FrameGraphContext {
  encoder: FrameGraphCommandEncoder | GPUCommandEncoder | null;
  device?: GPUDevice;
  graphics?: unknown;
  resource_manager: FrameGraphResourceManager;
  readonly diagnostics?: FrameGraphDiagnostics;

  constructor(
    opts: {
      encoder?: FrameGraphCommandEncoder | GPUCommandEncoder | null;
      device?: GPUDevice;
      graphics?: unknown;
      resource_manager?: FrameGraphResourceManager;
      completion?: Promise<void>;
      diagnostics?: FrameGraphDiagnostics;
    } = {},
  ) {
    this.encoder = opts.encoder ?? null;
    this.device = opts.device;
    this.graphics = opts.graphics;
    this.resource_manager =
      opts.resource_manager ?? new FrameGraphResourceManager(opts.device ?? null, opts.completion);
    this.diagnostics = opts.diagnostics;
    if (isFrameGraphGraphicsResources(opts.graphics)) {
      this.resource_manager.attachGraphics(opts.graphics, this.encoder);
    }
    if (opts.device) {
      this.resource_manager.attach(opts.device);
    }
  }

  get gpu_encoder(): GPUCommandEncoder | undefined {
    return resolveGpuEncoder(this);
  }
}

export type FrameGraphExecuteContext = FrameGraphContext;

export interface FrameGraphEvidence {
  readonly builds: number;
  readonly compiled: boolean;
  readonly totalPasses: number;
  readonly executablePasses: number;
  readonly culledPasses: number;
  readonly resources: number;
  readonly transientResources: number;
  readonly transientResourcePeak: number;
  /** Logical declared bytes over executable live ranges; not physical allocator/driver memory. */
  readonly transientLogicalBytePeak: number;
  readonly transientUnknownSizeCount: number;
}

export function resolveGpuEncoder(ctx: FrameGraphContext): GPUCommandEncoder | undefined {
  const e = ctx.encoder;
  if (!e) return undefined;
  if (typeof e === "object" && e !== null && "gpu_encoder" in e) {
    const ge = (e as FrameGraphCommandEncoder).gpu_encoder;
    if (ge) return ge;
  }
  if (
    typeof e === "object" &&
    e !== null &&
    "beginRenderPass" in e &&
    !("isGPUCommandContext" in e && (e as FrameGraphCommandEncoder).isGPUCommandContext)
  ) {
    return e as GPUCommandEncoder;
  }
  return undefined;
}

export type PassExecuteFn<TData = unknown> = (
  data: TData,
  resources: PassResources,
  ctx: FrameGraphContext,
) => void;

type BindingResolver = (bindings: unknown) => unknown;

type FrameGraphBindingSlot = {
  readonly owner: object;
  readonly name: string;
  readonly resolve: BindingResolver;
  readonly releaseInitial: () => void;
};

const FRAME_GRAPH_BINDING_SLOTS = new WeakMap<object, FrameGraphBindingSlot>();
const NO_ACTIVE_FRAME_GRAPH_BINDINGS = Symbol("no-active-frame-graph-bindings");
let ACTIVE_FRAME_GRAPH_BINDINGS: unknown = NO_ACTIVE_FRAME_GRAPH_BINDINGS;
const ACTIVE_PASS_VALUES=new Map<FrameGraphBindingSlot,unknown>();
let PASS_BINDINGS_ACTIVE=false;
function resolvePassBinding(slot:FrameGraphBindingSlot,bindings:unknown):unknown{
  const values=ACTIVE_PASS_VALUES;
  if(!PASS_BINDINGS_ACTIVE)return slot.resolve(bindings);
  if(values.has(slot))return values.get(slot);
  const value=slot.resolve(bindings);values.set(slot,value);return value;
}

/** Defines named late-bound values while a graph recipe is built. */
export class FrameGraphBindingLayout<TBindings> {
  private readonly names = new Set<string>();
  private readonly initialBindingReleases = new Set<() => void>();

  slot<TValue extends object>(
    name: string,
    initialBindings: TBindings,
    resolve: (bindings: TBindings) => TValue,
  ): TValue {
    if (this.names.has(name)) {
      throw new Error(`FrameGraph binding slot '${name}' is duplicated`);
    }
    this.names.add(name);
    const initialValue = resolve(initialBindings);
    if (typeof initialValue !== "object" || initialValue === null) {
      throw new Error(`FrameGraph binding slot '${name}' must resolve to an object`);
    }
    let buildBindings: unknown = initialBindings;
    const releaseOwnInitialBindings = (): void => {
      buildBindings = NO_ACTIVE_FRAME_GRAPH_BINDINGS;
    };
    this.initialBindingReleases.add(releaseOwnInitialBindings);
    const binding: FrameGraphBindingSlot = {
      owner: this,
      name,
      resolve: (bindings) => resolve(bindings as TBindings),
      // A Pass often wraps a bound job inside another data object. Releasing the
      // complete layout here also clears those nested proxies when any imported
      // resource or directly-bound Pass registers this layout with the graph.
      releaseInitial: () => this.releaseInitialBindings(),
    };
    const resolveCurrent = (): object => {
      const currentBindings =
        ACTIVE_FRAME_GRAPH_BINDINGS === NO_ACTIVE_FRAME_GRAPH_BINDINGS
          ? buildBindings
          : ACTIVE_FRAME_GRAPH_BINDINGS;
      if (currentBindings === NO_ACTIVE_FRAME_GRAPH_BINDINGS) {
        throw new Error(`FrameGraph binding slot '${name}' is only available while building or executing`);
      }
      return resolvePassBinding(binding,currentBindings) as object;
    };
    const proxy = new Proxy({} as TValue, {
      get(_target, property): unknown {
        const current = resolveCurrent();
        return Reflect.get(current, property, current);
      },
      has(_target, property): boolean {
        return Reflect.has(resolveCurrent(), property);
      },
      ownKeys(): ArrayLike<string | symbol> {
        return Reflect.ownKeys(resolveCurrent());
      },
      getOwnPropertyDescriptor(_target, property): PropertyDescriptor | undefined {
        const descriptor = Reflect.getOwnPropertyDescriptor(resolveCurrent(), property);
        return descriptor === undefined ? undefined : { ...descriptor, configurable: true };
      },
      getPrototypeOf(): object | null {
        return Reflect.getPrototypeOf(resolveCurrent());
      },
      set(): boolean {
        throw new Error(`FrameGraph binding slot '${name}' is read-only`);
      },
    });
    FRAME_GRAPH_BINDING_SLOTS.set(proxy, binding);
    return proxy;
  }

  get slotNames(): readonly string[] {
    return Object.freeze([...this.names]);
  }

  releaseInitialBindings(): void {
    for (const release of this.initialBindingReleases) release();
    this.initialBindingReleases.clear();
  }
}

export type CompiledFrameGraphPassDump = {
  readonly id: number;
  readonly name: string;
  readonly stage: string;
  readonly owner: string;
  readonly role: "production" | "instrumentation";
  readonly culled: boolean;
  readonly reads: readonly number[];
  readonly writes: readonly number[];
  readonly dependencies: readonly number[];
  readonly scheduleIndex?: number;
  readonly encoderWork?: FrameGraphEncoderWork;
  readonly resourceSlots?: readonly number[];
  readonly acquireBefore?: readonly number[];
  readonly releaseAfter?: readonly number[];
};

export type CompiledFrameGraphResourceDump = {
  readonly logicalSlot: number;
  readonly name: string;
  readonly imported: boolean;
  readonly binding?: string;
  readonly transient: boolean;
  readonly aliasSlot?: number;
  readonly firstUsePass?: number;
  readonly lastUsePass?: number;
  readonly logicalBytes?: number;
  readonly description?: string;
  readonly domain?: FrameGraphResourceDomain;
};

export type FrameGraphEncoderWork = Readonly<{
  readonly renderPasses: number;
  readonly computePasses: number;
  readonly dispatches: number;
  readonly draws: number;
}>;

export type CompiledFrameGraphDump = {
  readonly name: string;
  readonly executablePassOrder: readonly number[];
  readonly passes: readonly CompiledFrameGraphPassDump[];
  readonly resources: readonly CompiledFrameGraphResourceDump[];
};

/** 用于声明一个渲染阶段读取、写入或创建哪些资源。 */
export class PassBuilder {
  private graph: FrameGraph;
  private pass: PassNode;

  constructor(graph: FrameGraph, pass: PassNode) {
    this.graph = graph;
    this.pass = pass;
  }

  create(name: string, descriptor: ResourceDescriptor): ResourceId {
    this.graph.assertBuilding();
    const id = this.graph.create_resource(name, descriptor);
    this.pass.resource_creates.push(id);
    this.pass.resource_writes.push(id);
    return id;
  }

  read(id: ResourceId): ResourceId {
    this.graph.assertBuilding();
    return this.pass.read(id);
  }

  readDomain(id: ResourceId, expected: FrameGraphResourceDomain, conversionOwner?: string): ResourceId {
    this.graph.assertBuilding();
    this.pass.readDomain(id, expected, conversionOwner);
    return this.pass.read(id);
  }

  declareEncoderWork(work: Partial<FrameGraphEncoderWork>): void {
    this.graph.assertBuilding();
    this.pass.encoder_work = Object.freeze({
      renderPasses: nonNegativeInteger(work.renderPasses ?? 0, "renderPasses"),
      computePasses: nonNegativeInteger(work.computePasses ?? 0, "computePasses"),
      dispatches: nonNegativeInteger(work.dispatches ?? 0, "dispatches"),
      draws: nonNegativeInteger(work.draws ?? 0, "draws"),
    });
  }

  dependsOn(other: PassBuilder): void {
    this.graph.assertBuilding();
    if (other.graph !== this.graph) {
      throw new Error("FrameGraph pass dependency must belong to the same graph");
    }
    if (other.pass === this.pass) throw new Error("FrameGraph pass cannot depend on itself");
    this.pass.explicit_dependencies.add(other.pass.id);
  }

  write(id: ResourceId): ResourceId {
    this.graph.assertBuilding();
    const entry = this.graph.getResourceEntry(id);
    if (entry.imported) {
      this.pass.has_side_effects = true;
    }
    if (this.pass.creates(id)) {
      return this.pass.write(id);
    }
    this.pass.read(id);
    return this.pass.write(this.graph.clone_resource(id));
  }

  make_side_effect(): void {
    this.graph.assertBuilding();
    this.pass.has_side_effects = true;
  }
}

/** 在阶段执行时把逻辑资源句柄解析为实际 GPU 资源。 */
export class PassResources {
  private graph: FrameGraph;
  private pass: PassNode;
  private readonly slots = new Set<ResourceEntry>();
  private readonly nodes: readonly ResourceEntry[];

  constructor(graph: FrameGraph, pass: PassNode) {
    this.graph = graph;
    this.pass = pass;
    this.nodes = graph.compiledResourceSlots;
    for (const id of [...pass.resource_creates, ...pass.resource_reads, ...pass.resource_writes]) {
      this.slots.add(graph.getResourceEntry(id));
    }
  }

  get pass_name(): string {
    return this.pass.name;
  }

  get pass_id(): number {
    return this.pass.id;
  }

  get(id: ResourceId): unknown {
    const entry = this.nodes[id];
    if (!entry || !this.slots.has(entry)) {
      throw new Error(
        `FrameGraph pass '${this.pass.name}' accessed undeclared resource ${id} (${this.graph.getResourceNode(id).name})`,
      );
    }
    return entry.resource;
  }

  getDescriptor(id: ResourceId): ResourceDescriptor | null {
    const entry = this.nodes[id];
    if (!entry || !this.slots.has(entry)) {
      throw new Error(`FrameGraph pass '${this.pass.name}' accessed undeclared descriptor ${id}`);
    }
    return entry.resource_descriptor;
  }
}

class PassNode {
  readonly acquire_before: ResourceEntry[] = [];
  readonly release_after: ResourceEntry[] = [];
  readonly resource_slots: ResourceEntry[] = [];
  resources: PassResources | null = null;
  stage = "external";
  owner = "external";
  role: "production" | "instrumentation" = "production";
  id = 0;
  name = "";
  version = 0;
  ref_count = 0;
  has_side_effects = false;
  data: unknown = {};
  data_binding: FrameGraphBindingSlot | null = null;
  execute: PassExecuteFn = () => {};
  resource_creates: ResourceId[] = [];
  resource_reads: ResourceId[] = [];
  resource_writes: ResourceId[] = [];
  readonly domain_reads = new Map<
    ResourceId,
    {
      readonly expected: FrameGraphResourceDomain;
      readonly conversionOwner?: string;
    }
  >();
  readonly dependencies = new Set<number>();
  readonly explicit_dependencies = new Set<number>();
  encoder_work: FrameGraphEncoderWork | null = null;

  creates(id: ResourceId): boolean {
    return this.resource_creates.includes(id);
  }
  reads(id: ResourceId): boolean {
    return this.resource_reads.includes(id);
  }
  writes(id: ResourceId): boolean {
    return this.resource_writes.includes(id);
  }
  write(id: ResourceId): ResourceId {
    if (!this.writes(id)) this.resource_writes.push(id);
    return id;
  }
  read(id: ResourceId): ResourceId {
    if (!this.reads(id)) this.resource_reads.push(id);
    return id;
  }
  readDomain(id: ResourceId, expected: FrameGraphResourceDomain, conversionOwner?: string): void {
    this.domain_reads.set(id, {
      expected,
      ...(conversionOwner === undefined ? {} : { conversionOwner }),
    });
  }
  can_execute(): boolean {
    return this.ref_count > 0 || this.has_side_effects;
  }
}

/** 管理瞬态资源的创建、复用和释放，并接管外部导入资源。 */
export class FrameGraphResourceManager {
  private device: GPUDevice | null = null;
  private graphics: FrameGraphGraphicsResources | null = null;
  private encoder: GPUBufferClearEncoder | null = null;
  private readonly fallbackOwned = new Set<object>();
  private readonly fallbackActive = new Set<object>();
  private readonly fallbackDescriptors = new WeakMap<object, ResourceDescriptor>();
  private readonly availableFallback: Array<{ resource: object; descriptor: ResourceDescriptor }> = [];
  private readonly pooledBuffers = new Set<GPUBuffer>();
  private readonly pooledTextures = new Set<GPUTextureContext>();
  private readonly availableBuffers: GPUBuffer[] = [];
  private readonly availableTextures: GPUTextureContext[] = [];
  constructor(
    device?: GPUDevice | null,
    private readonly reuseAfter?: Promise<void>,
    private readonly commandOwned = false,
  ) {
    this.device = device ?? null;
  }

  attach(device: GPUDevice | null | undefined): void {
    this.device = device ?? null;
  }

  attachEncoder(encoder: FrameGraphCommandEncoder | GPUCommandEncoder | null): void {
    this.encoder =
      encoder && typeof encoder.clearBuffer === "function" ? (encoder as GPUBufferClearEncoder) : null;
  }

  attachGraphics(
    graphics: FrameGraphGraphicsResources,
    encoder: FrameGraphCommandEncoder | GPUCommandEncoder | null,
  ): void {
    this.graphics = graphics;
    this.device = graphics.device;
    this.encoder =
      encoder && typeof encoder.clearBuffer === "function" ? (encoder as GPUBufferClearEncoder) : null;
  }

  get deviceOrNull(): GPUDevice | null {
    return this.device;
  }

  get(descriptor: ResourceDescriptor | null): unknown {
    if (!descriptor) {
      return null;
    }
    if (descriptor.kind === "imported") {
      return null;
    }

    if (!this.device) {
      return descriptor;
    }
    if (this.graphics === null && this.encoder && this.device.queue && this.reuseAfter === undefined) {
      throw new Error("Native FrameGraph transient allocation requires an explicit submit/completion fence");
    }
    if (this.graphics === null) {
      const index = this.availableFallback.findIndex((entry) =>
        compatibleFallback(entry.descriptor, descriptor),
      );
      if (index >= 0) {
        const reused = this.availableFallback.splice(index, 1)[0]!;
        this.fallbackActive.add(reused.resource);
        if (
          descriptor.kind === "transient_buffer" &&
          descriptor.ensure_cleared &&
          descriptor.ensure_cleared[1] > 0
        ) {
          if (!this.encoder) {
            throw new Error("FrameGraph ensure_cleared requires a command encoder");
          }
          this.encoder.clearBuffer(reused.resource as GPUBuffer, ...descriptor.ensure_cleared);
        }
        return reused.resource;
      }
    }

    if (descriptor.kind === "transient_buffer") {
      if (
        !Number.isSafeInteger(descriptor.size) ||
        descriptor.size < 0 ||
        descriptor.size > this.device.limits.maxBufferSize
      ) {
        throw new RangeError("FrameGraph buffer exceeds negotiated limits");
      }
      const size = Math.max(4, Math.ceil(descriptor.size / 4) * 4);
      let usage =
        descriptor.usage ??
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | GPUBufferUsage.UNIFORM;
      if ((descriptor.ensure_cleared?.[1] ?? 0) > 0) {
        if (!this.encoder) {
          throw new Error("FrameGraph ensure_cleared requires a command encoder");
        }
        usage |= GPUBufferUsage.COPY_DST;
      }
      let buf: GPUBuffer;
      if (this.graphics) {
        const localIndex = this.availableBuffers.findIndex(
          (candidate) =>
            candidate.size >= size &&
            (candidate.usage & usage) === usage &&
            !(candidate.size > 2 * size && candidate.size - size > 1024),
        );
        if (localIndex >= 0) {
          buf = this.availableBuffers.splice(localIndex, 1)[0]!;
          const clear = descriptor.ensure_cleared;
          if (clear !== undefined && clear[1] > 0) {
            if (this.encoder === null) {
              throw new Error("FrameGraph transient ensure_cleared requires an encoder");
            }
            this.encoder.clearBuffer(buf, clear[0], clear[1]);
          }
        } else {
          buf = this.graphics.buffer_allocator_main.get(
            {
              size,
              usage,
              ensure_cleared: descriptor.ensure_cleared,
            },
            this.encoder ?? undefined,
          );
        }
      } else {
        buf = this.device.createBuffer({
          label: descriptor.label ?? "FrameGraph/transient_buffer",
          size,
          usage,
        });
        const clear = descriptor.ensure_cleared;
        if (clear && clear[1] > 0) {
          if (!this.encoder) {
            throw new Error("FrameGraph ensure_cleared requires a command encoder");
          }
          this.encoder.clearBuffer(buf, clear[0], clear[1]);
        }
      }
      if (this.graphics) {
        this.pooledBuffers.add(buf);
      } else {
        this.fallbackOwned.add(buf);
        this.fallbackActive.add(buf);
        this.fallbackDescriptors.set(buf, descriptor);
      }
      return buf;
    }

    if (descriptor.kind === "transient_texture") {
      const w = Math.max(1, descriptor.width | 0);
      const h = Math.max(1, descriptor.height | 0);
      const d = Math.max(1, descriptor.depthOrArrayLayers ?? 1);
      const format = (descriptor.format || "rgba8unorm") as GPUTextureFormat;
      const usage =
        descriptor.usage ??
        GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.COPY_DST;
      if (this.graphics) {
        const textureDescriptor = {
          width: w,
          height: h,
          depthOrArrayLayers: d,
          dimension: descriptor.dimension ?? "2d",
          format,
          usage,
          mipLevelCount: Math.max(1, descriptor.mipLevelCount ?? 1),
        };
        let localIndex = -1;
        let bestExtraBits = Number.MAX_SAFE_INTEGER;
        for (let i = 0; i < this.availableTextures.length; i++) {
          const candidate = this.availableTextures[i]!;
          if (
            candidate.width !== textureDescriptor.width ||
            candidate.height !== textureDescriptor.height ||
            candidate.depthOrArrayLayers !== textureDescriptor.depthOrArrayLayers ||
            candidate.dimension !== textureDescriptor.dimension ||
            candidate.format !== textureDescriptor.format ||
            candidate.mipLevelCount !== textureDescriptor.mipLevelCount
          ) {
            continue;
          }
          if ((candidate.usage & textureDescriptor.usage) !== textureDescriptor.usage) {
            continue;
          }
          const extraBits = candidate.usage ^ textureDescriptor.usage;
          if (extraBits === 0) {
            localIndex = i;
            break;
          }
          if (extraBits < bestExtraBits) {
            bestExtraBits = extraBits;
            localIndex = i;
          }
        }
        const context =
          localIndex >= 0
            ? this.availableTextures.splice(localIndex, 1)[0]!
            : this.graphics.allocator_textures.get(textureDescriptor);
        this.pooledTextures.add(context);
        return context;
      }
      const tex = createNativeTexture(this.device, {
        label: descriptor.label ?? "FrameGraph/transient_texture",
        size: { width: w, height: h, depthOrArrayLayers: d },
        dimension: descriptor.dimension ?? "2d",
        format,
        usage,
        mipLevelCount: Math.max(1, descriptor.mipLevelCount ?? 1),
      });
      this.fallbackOwned.add(tex);
      this.fallbackActive.add(tex);
      this.fallbackDescriptors.set(tex, descriptor);
      return tex;
    }

    return descriptor;
  }

  release(resource: unknown): void {
    if (!resource || typeof resource !== "object") {
      return;
    }
    if (this.graphics && this.pooledBuffers.has(resource as GPUBuffer)) {
      this.pooledBuffers.delete(resource as GPUBuffer);
      this.availableBuffers.push(resource as GPUBuffer);
      return;
    }
    if (this.graphics && this.pooledTextures.has(resource as GPUTextureContext)) {
      this.pooledTextures.delete(resource as GPUTextureContext);
      this.availableTextures.push(resource as GPUTextureContext);
      return;
    }
    if (!this.fallbackActive.delete(resource as object)) {
      return;
    }
    this.availableFallback.push({ resource, descriptor: this.fallbackDescriptors.get(resource)! });
  }

  destroy(): void {
    this.settle();
    for (const r of this.fallbackOwned) {
      const o = r as { destroy?: () => void };
      o.destroy?.();
    }
    this.fallbackOwned.clear();
  }

  /** Standalone executors retain completion-only release. Command-owned pools
   * remain private until GPUCommandContext settles submit or abort. */
  finish(): void {
    if (!this.commandOwned) {
      this.settle();
    }
  }

  settle(submissionFence?: Promise<void>, completionFence?: Promise<void>): void {
    for (const buffer of this.pooledBuffers) {
      this.availableBuffers.push(buffer);
    }
    for (const texture of this.pooledTextures) {
      this.availableTextures.push(texture);
    }
    this.pooledBuffers.clear();
    this.pooledTextures.clear();
    const completion = completionFence ?? this.reuseAfter;
    for (const object of this.fallbackOwned) {
      const resource = object as { destroy?: () => void };
      if (completion) {
        void completion.then(
          () => resource.destroy?.(),
          () => resource.destroy?.(),
        );
      } else {
        resource.destroy?.();
      }
    }
    this.fallbackOwned.clear();
    this.fallbackActive.clear();
    this.availableFallback.length = 0;
    if (this.graphics === null) {
      return;
    }
    for (const buffer of this.availableBuffers) {
      if (submissionFence) {
        this.graphics.buffer_allocator_main.releaseSubmitted(buffer, submissionFence);
      } else {
        this.graphics.buffer_allocator_main.release(
          buffer,
          completionFence ?? (this.commandOwned ? undefined : this.reuseAfter),
        );
      }
    }
    this.availableBuffers.length = 0;
    for (const texture of this.availableTextures) {
      if (submissionFence) {
        this.graphics.allocator_textures.releaseSubmitted(texture, submissionFence);
      } else {
        this.graphics.allocator_textures.release(
          texture,
          completionFence ?? (this.commandOwned ? undefined : this.reuseAfter),
        );
      }
    }
    this.availableTextures.length = 0;
  }
}

function isFrameGraphGraphicsResources(value: unknown): value is FrameGraphGraphicsResources {
  return (
    typeof value === "object" &&
    value !== null &&
    "device" in value &&
    "buffer_allocator_main" in value &&
    "allocator_textures" in value
  );
}

function compatibleFallback(a: ResourceDescriptor, b: ResourceDescriptor): boolean {
  if (a.kind === "transient_buffer" && b.kind === "transient_buffer") {
    const defaultUsage =
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | GPUBufferUsage.UNIFORM;
    const usageA =
      (a.usage ?? defaultUsage) | ((a.ensure_cleared?.[1] ?? 0) > 0 ? GPUBufferUsage.COPY_DST : 0);
    const usageB =
      (b.usage ?? defaultUsage) | ((b.ensure_cleared?.[1] ?? 0) > 0 ? GPUBufferUsage.COPY_DST : 0);
    return (
      a.size >= b.size && (usageA & usageB) === usageB && !(a.size > 2 * b.size && a.size - b.size > 1024)
    );
  }
  if (a.kind === "transient_texture" && b.kind === "transient_texture") {
    const defaultUsage =
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC |
      GPUTextureUsage.COPY_DST;
    const usageA = a.usage ?? defaultUsage;
    const usageB = b.usage ?? defaultUsage;
    return (
      a.width === b.width &&
      a.height === b.height &&
      a.format === b.format &&
      (usageA & usageB) === usageB &&
      (a.depthOrArrayLayers ?? 1) === (b.depthOrArrayLayers ?? 1) &&
      (a.dimension ?? "2d") === (b.dimension ?? "2d") &&
      (a.mipLevelCount ?? 1) === (b.mipLevelCount ?? 1)
    );
  }
  return false;
}

/**
 * 以资源依赖为核心组织一帧 GPU 工作。
 * 构建阶段声明读写关系，编译阶段计算引用和生命周期，执行阶段按顺序运行有效阶段。
 */
export class FrameGraph {
  private diagnosticStage = "external";
  private diagnosticOwner = "external";
  private diagnosticRole: "production" | "instrumentation" = "production";
  programKey = "external";
  diagnosticLayoutKey = "none";
  /** Cold construction context only; never schedules GPU work or classifies labels. */
  setStage(stage: string, owner: string, role: "production" | "instrumentation" = "production"): void {
    this.assertBuilding();
    this.diagnosticStage = stage;
    this.diagnosticOwner = owner;
    this.diagnosticRole = role;
  }
  withStage<T>(
    stage: string,
    owner: string,
    build: () => T,
    role: "production" | "instrumentation" = "production",
  ): T {
    const previousStage = this.diagnosticStage;
    const previousOwner = this.diagnosticOwner;
    const previousRole = this.diagnosticRole;
    this.setStage(stage, owner, role);
    try {
      return build();
    } finally {
      this.setStage(previousStage, previousOwner, previousRole);
    }
  }

  /** @internal Immutable logical-node to physical-entry table, resolved at compile. */
  compiledResourceSlots: readonly ResourceEntry[] = [];
  name: string;
  declare readonly isFrameGraph: boolean;
  readonly onExecuted = new Signal<[FrameGraphContext, FrameGraph]>();

  private __pass_nodes: PassNode[] = [];
  private __resource_nodes: ResourceNode[] = [];
  private __resource_registry: ResourceEntry[] = [];
  private readonly __imported_bindings = new Map<number, FrameGraphBindingSlot>();
  private __compiled: CompiledFrameGraph | null = null;
  private __execution_order: PassNode[] = [];
  private __build_count = 0;
  private readonly importedObjects = new WeakMap<object, ResourceEntry>();
  private readonly importedNames = new Map<object, Map<string, ResourceEntry>>();
  private readonly liveImports: Array<{ entry: ResourceEntry; binding: FrameGraphBindingSlot }> = [];
  private readonly liveTransients: ResourceEntry[] = [];
  private executionDevice: GPUDevice | null = null;
  private readonly acquired = new Set<ResourceEntry>();

  constructor(name = "") {
    this.name = name;
  }

  get passCount(): number {
    return this.__pass_nodes.length;
  }

  get resourceNodeCount(): number {
    return this.__resource_nodes.length;
  }

  evidence(): FrameGraphEvidence {
    const executable = this.__execution_order.length;
    const transientResources = this.__resource_registry.reduce(
      (count, entry) => count + (isTransientEntry(entry) ? 1 : 0),
      0,
    );
    return Object.freeze({
      builds: this.__build_count,
      compiled: this.__compiled !== null,
      totalPasses: this.__pass_nodes.length,
      executablePasses: executable,
      culledPasses: Math.max(0, this.__pass_nodes.length - executable),
      resources: this.__resource_registry.length,
      transientResources,
      transientResourcePeak: this.transientResourcePeak(),
      ...this.transientByteEvidence(),
    });
  }

  getResourceNode(id: ResourceId): ResourceNode {
    const n = this.__resource_nodes[id];
    if (n === undefined) {
      throw new Error(`Resource Node ${id} not found`);
    }
    return n;
  }

  getResourceEntry(id: ResourceId): ResourceEntry {
    const node = this.getResourceNode(id);
    const entry = this.__resource_registry[node.resource_id];
    if (!entry) {
      throw new Error(`Resource entry missing for node ${id}`);
    }
    return entry;
  }

  getDescriptor(id: ResourceId): ResourceDescriptor | null {
    return this.getResourceEntry(id).resource_descriptor;
  }

  create_resource(name: string, descriptor: ResourceDescriptor): ResourceId {
    this.assertBuilding();
    const entry = this._createResourceEntry(descriptor);
    return this._createResourceNode(name, entry.resource_id).id;
  }

  import_resource(name: string, descriptor: ResourceDescriptor, resource: unknown): ResourceId {
    this.assertBuilding();
    const binding = objectBindingSlot(resource);
    const object = typeof resource === "object" && resource !== null ? resource : null;
    let namedEntries = binding ? this.importedNames.get(binding.owner) : undefined;
    let entry = binding
      ? namedEntries?.get(binding.name)
      : object
        ? this.importedObjects.get(object)
        : undefined;
    if (entry) {
      if (entry.resource_descriptor?.domain !== descriptor.domain) {
        throw new Error(`Conflicting imported domains for '${name}'`);
      }
    } else {
      entry = this._createResourceEntry(descriptor);
      if (binding === null) {
        entry.resource = resource;
      } else {
        this.__imported_bindings.set(entry.resource_id, binding);
        if (!namedEntries) {
          namedEntries = new Map();
          this.importedNames.set(binding.owner, namedEntries);
        }
        namedEntries.set(binding.name, entry);
      }
      if (!binding && object) {
        this.importedObjects.set(object, entry);
      }
      entry.imported = true;
    }
    // Imports share a physical slot, but observe the current logical version.
    const node = this._createResourceNode(name, entry.resource_id);
    node.version = entry.resource_version;
    return node.id;
  }

  clone_resource(id: ResourceId): ResourceId {
    this.assertBuilding();
    const node = this.getResourceNode(id);
    const entry = this.__resource_registry[node.resource_id]!;
    entry.resource_version++;
    const n: ResourceNode = {
      id: this.__resource_nodes.length,
      name: node.name,
      resource_id: node.resource_id,
      version: entry.resource_version,
      ref_count: 0,
      producer: null,
      isResourceNode: true,
    };
    this.__resource_nodes.push(n);
    return n.id;
  }

  is_valid_resource(id: ResourceId): boolean {
    const node = this.getResourceNode(id);
    const entry = this.getResourceEntry(id);
    return node.version === entry.resource_version;
  }

  add<TData>(name: string, data: TData, execute: PassExecuteFn<TData>): PassBuilder {
    this.assertBuilding();
    const pass = new PassNode();
    pass.id = this.__pass_nodes.length;
    pass.name = name;
    pass.stage = this.diagnosticStage;
    pass.owner = this.diagnosticOwner;
    pass.role = this.diagnosticRole;
    const binding = objectBindingSlot(data);
    if (binding === null) pass.data = data;
    else pass.data_binding = binding;
    pass.execute = execute as PassExecuteFn;
    this.__pass_nodes.push(pass);
    const builder = new PassBuilder(this, pass);
    return builder;
  }

  validate(_resource: ResourceId, _pass: PassBuilder): boolean {
    return Number.isInteger(_resource) && this.__resource_nodes[_resource] !== undefined;
  }

  /** 计算资源引用、剔除无效阶段，并确定瞬态资源的最后使用位置。 */
  compile(): CompiledFrameGraph {
    if (this.__compiled !== null) {
      return this.__compiled;
    }
    this.__build_count++;
    const passes = this.__pass_nodes;
    const resources = this.__resource_nodes;

    for (const node of resources) {
      node.ref_count = 0;
      node.producer = null;
      const entry = this.__resource_registry[node.resource_id]!;
      if (node.version < 0 || node.version > entry.resource_version) {
        throw new Error(
          `FrameGraph '${this.name}' resource '${node.name}' has invalid version ${node.version}`,
        );
      }
    }
    for (const entry of this.__resource_registry) {
      entry.producer = null;
      entry.last = null;
    }

    for (const p of passes) {
      p.dependencies.clear();
      for (const dependency of p.explicit_dependencies) {
        p.dependencies.add(dependency);
      }
      this.assertPassResources(p, "create", p.resource_creates);
      this.assertPassResources(p, "read", p.resource_reads);
      this.assertPassResources(p, "write", p.resource_writes);
      p.ref_count = p.resource_writes.length;
      for (const r of p.resource_reads) {
        const node = resources[r];
        if (node) {
          node.ref_count++;
        }
      }
      for (const w of p.resource_writes) {
        const node = resources[w];
        if (node !== undefined && node.producer !== null && node.producer !== p) {
          throw new Error(
            `FrameGraph '${this.name}' resource '${node.name}' v${node.version} has multiple producers`,
          );
        }
        if (node) {
          node.producer = p;
        }
      }
    }

    const stack: ResourceNode[] = [];
    for (const n of resources) {
      if (n.ref_count === 0) {
        stack.push(n);
      }
    }

    while (stack.length > 0) {
      const node = stack.pop()!;
      const producer = node.producer as PassNode | null;
      if (producer !== null && !producer.has_side_effects) {
        producer.ref_count--;
        if (producer.ref_count === 0) {
          for (const r of producer.resource_reads) {
            const rn = resources[r];
            if (!rn) {
              continue;
            }
            rn.ref_count--;
            if (rn.ref_count === 0) {
              stack.push(rn);
            }
          }
        }
      }
    }

    // Explicit ordering dependencies are real work, even without resource output.
    const retain = (pass: PassNode, visited: Set<number>): void => {
      if (visited.has(pass.id)) {
        return;
      }
      visited.add(pass.id);
      pass.ref_count = Math.max(1, pass.ref_count);
      for (const id of pass.explicit_dependencies) {
        retain(passes[id]!, visited);
      }
      for (const id of pass.resource_reads) {
        const producer = resources[id]!.producer as PassNode | null;
        if (producer && producer !== pass) {
          retain(producer, visited);
        }
      }
    };
    const retained = new Set<number>();
    for (const pass of passes) {
      if (pass.can_execute()) {
        retain(pass, retained);
      }
    }

    const executable = passes.filter((pass) => pass.can_execute());
    for (const p of executable) {
      for (const [id, requirement] of p.domain_reads) {
        const descriptor = this.getDescriptor(id);
        const actual = descriptor?.domain;
        if (actual !== requirement.expected && !requirement.conversionOwner) {
          throw new Error(
            `FrameGraph '${this.name}' pass '${p.name}' reads ${actual ?? "untyped"} ` +
              `resource '${resources[id]!.name}' as ${requirement.expected} without a conversion owner`,
          );
        }
      }
      for (const r of p.resource_reads) {
        const node = resources[r]!;
        const entry = this.__resource_registry[node.resource_id]!;
        const producer = node.producer as PassNode | null;
        if (!entry.imported && producer === null) {
          throw new Error(
            `FrameGraph '${this.name}' pass '${p.name}' reads transient resource ` +
              `'${node.name}' v${node.version} before it is written`,
          );
        }
        if (producer !== null && producer !== p && producer.can_execute()) {
          p.dependencies.add(producer.id);
        }
      }
    }
    // All logical aliases of one slot/version share a producer. Readers of the
    // previous version must finish before an in-place writer overwrites it.
    const versions = new Map<
      ResourceEntry,
      Map<number, { writer: PassNode | null; readers: Set<PassNode> }>
    >();
    const version = (id: ResourceId) => {
      const node = resources[id]!,
        entry = this.__resource_registry[node.resource_id]!;
      let chain = versions.get(entry);
      if (!chain) {
        chain = new Map();
        versions.set(entry, chain);
      }
      let value = chain.get(node.version);
      if (!value) {
        value = { writer: null, readers: new Set() };
        chain.set(node.version, value);
      }
      return value;
    };
    for (const pass of executable) {
      for (const id of pass.resource_reads) {
        version(id).readers.add(pass);
      }
      for (const id of pass.resource_writes) {
        const value = version(id);
        if (value.writer && value.writer !== pass) {
          throw new Error(`FrameGraph '${this.name}' aliased version has multiple producers`);
        }
        value.writer = pass;
      }
    }
    for (const chain of versions.values()) {
      const ordered = [...chain.entries()].sort(([a], [b]) => a - b);
      for (let index = 0; index < ordered.length; index++) {
        const [, value] = ordered[index]!;
        for (const reader of value.readers) {
          if (value.writer && value.writer !== reader) {
            reader.dependencies.add(value.writer.id);
          }
        }
        if (value.writer && index > 0) {
          const previous = ordered[index - 1]![1];
          if (previous.writer && previous.writer !== value.writer) {
            value.writer.dependencies.add(previous.writer.id);
          }
          for (const reader of previous.readers) {
            if (reader !== value.writer) {
              value.writer.dependencies.add(reader.id);
            }
          }
        }
      }
    }
    this.__execution_order = stableTopologicalOrder(this.name, executable);
    this.compiledResourceSlots = this.__resource_nodes.map(
      (node) => this.__resource_registry[node.resource_id]!,
    );

    for (const p of this.__execution_order) {
      if (!p.can_execute()) {
        continue;
      }
      for (const e of p.resource_creates) {
        const entry = this.getResourceEntry(e);
        entry.producer = p;
        entry.last = p;
      }
      for (const e of p.resource_writes) {
        this.getResourceEntry(e).last = p;
      }
      for (const e of p.resource_reads) {
        this.getResourceEntry(e).last = p;
      }
      const slots = new Set<ResourceEntry>();
      for (const id of [...p.resource_creates, ...p.resource_reads, ...p.resource_writes]) {
        slots.add(this.getResourceEntry(id));
      }
      for (const entry of slots) {
        p.resource_slots.push(entry);
        if (!entry.imported && entry.producer === null) {
          entry.producer = p;
        }
      }
      p.resources = new PassResources(this, p);
    }
    for (const entry of this.__resource_registry) {
      if (isTransientEntry(entry) && entry.producer && entry.last) {
        passes[entry.producer.id]!.acquire_before.push(entry);
        passes[entry.last.id]!.release_after.push(entry);
        this.liveTransients.push(entry);
      }
      const binding = this.__imported_bindings.get(entry.resource_id);
      if (binding && entry.last) {
        this.liveImports.push({ entry, binding });
      }
    }
    this.planTransientTextureAliasing();
    this.__compiled = new CompiledFrameGraph(this);
    const bindingSlots = new Set(this.__imported_bindings.values());
    for (const pass of this.__pass_nodes) {
      if (pass.data_binding !== null) {
        bindingSlots.add(pass.data_binding);
      }
    }
    for (const binding of bindingSlots) {
      binding.releaseInitial();
    }
    return this.__compiled;
  }

  private planTransientTextureAliasing(): void {
    const schedule = new Map<number, number>();
    for (let i = 0; i < this.__execution_order.length; i++) {
      schedule.set(this.__execution_order[i]!.id, i);
    }
    const defaultTextureUsage =
      typeof GPUTextureUsage !== "undefined"
        ? GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.COPY_DST
        : 0x10 | 0x04 | 0x01 | 0x02;
    const TRANSIENT_ATTACHMENT_BIT = 0x20;
    type TextureInterval = {
      entry: ResourceEntry;
      descriptor: Extract<ResourceDescriptor, { kind: "transient_texture" }>;
      first: number;
      last: number;
      usage: number;
    };
    const groups = new Map<string, TextureInterval[]>();
    for (const entry of this.liveTransients) {
      const desc = entry.resource_descriptor;
      if (!desc || desc.kind !== "transient_texture" || entry.producer === null || entry.last === null) {
        continue;
      }
      const first = schedule.get(entry.producer.id);
      const last = schedule.get(entry.last.id);
      if (first === undefined || last === undefined) {
        continue;
      }
      const w = Math.max(1, desc.width | 0);
      const h = Math.max(1, desc.height | 0);
      const d = Math.max(1, desc.depthOrArrayLayers ?? 1);
      const dim = desc.dimension ?? "2d";
      const mips = Math.max(1, desc.mipLevelCount ?? 1);
      const usage = desc.usage ?? defaultTextureUsage;
      const key =
        (usage & TRANSIENT_ATTACHMENT_BIT) !== 0
          ? `ta|${entry.resource_id}`
          : `${w}x${h}x${d}|${dim}|${desc.format}|${mips}`;
      let list = groups.get(key);
      if (list === undefined) {
        list = [];
        groups.set(key, list);
      }
      list.push({ entry, descriptor: desc, first, last, usage });
    }

    let nextAliasSlot = 0;
    for (const intervals of groups.values()) {
      intervals.sort((a, b) => (a.first !== b.first ? a.first - b.first : a.last - b.last));
      const slots: Array<{ slotId: number; end: number; unionUsage: number; members: TextureInterval[] }> = [];
      for (const interval of intervals) {
        let assigned: (typeof slots)[number] | undefined;
        for (let i = 0; i < slots.length; i++) {
          const slot = slots[i]!;
          if (slot.end < interval.first) {
            assigned = slot;
            break;
          }
        }
        if (assigned === undefined) {
          assigned = {
            slotId: nextAliasSlot++,
            end: interval.last,
            unionUsage: interval.usage,
            members: [interval],
          };
          slots.push(assigned);
        } else {
          assigned.end = interval.last;
          assigned.unionUsage |= interval.usage;
          assigned.members.push(interval);
        }
      }
      for (const slot of slots) {
        for (const member of slot.members) {
          member.entry.alias_slot = slot.slotId;
          if (slot.members.length > 1 && slot.unionUsage !== member.usage) {
            member.entry.aliased_descriptor = {
              ...member.descriptor,
              usage: slot.unionUsage,
            };
          } else {
            member.entry.aliased_descriptor = null;
          }
        }
      }
    }
  }

  private transientByteEvidence(): Pick<FrameGraphEvidence,
    "transientLogicalBytePeak" | "transientUnknownSizeCount"> {
    const schedule = new Map(this.__execution_order.map((pass, index) => [pass.id, index]));
    const deltas = new Float64Array(this.__execution_order.length + 1);
    let unknown = 0;
    for (const entry of this.__resource_registry) {
      if (!isTransientEntry(entry) || entry.producer === null || entry.last === null) {
        continue;
      }
      const first = schedule.get(entry.producer.id);
      const last = schedule.get(entry.last.id);
      if (first === undefined || last === undefined) {
        continue;
      }
      const bytes = descriptorLogicalBytes(entry.resource_descriptor);
      if (bytes === undefined) {
        unknown++;
        continue;
      }
      deltas[first] = deltas[first]! + bytes;
      deltas[last + 1] = deltas[last + 1]! - bytes;
    }
    let active = 0;
    let peak = 0;
    for (const delta of deltas) {
      active += delta;
      peak = Math.max(peak, active);
    }
    return { transientLogicalBytePeak: peak, transientUnknownSizeCount: unknown };
  }

  private transientResourcePeak(): number {
    if (this.__execution_order.length === 0) return 0;
    const schedule = new Map(this.__execution_order.map((pass, index) => [pass.id, index]));
    const deltas = new Int32Array(this.__execution_order.length + 1);
    for (const entry of this.__resource_registry) {
      if (!isTransientEntry(entry) || entry.producer === null || entry.last === null) continue;
      const first = schedule.get(entry.producer.id);
      const last = schedule.get(entry.last.id);
      if (first === undefined || last === undefined) continue;
      deltas[first] = (deltas[first] ?? 0) + 1;
      deltas[last + 1] = (deltas[last + 1] ?? 0) - 1;
    }
    let active = 0;
    let peak = 0;
    for (let index = 0; index < this.__execution_order.length; index++) {
      active += deltas[index]!;
      peak = Math.max(peak, active);
    }
    return peak;
  }

  private assertPassResources(
    pass: PassNode,
    usage: "create" | "read" | "write",
    resourceIds: readonly ResourceId[],
  ): void {
    for (const id of resourceIds) {
      if (!Number.isInteger(id) || this.__resource_nodes[id] === undefined) {
        throw new Error(
          `FrameGraph '${this.name}' pass '${pass.name}' declares invalid ${usage} resource ${String(id)}`,
        );
      }
    }
  }

  /** 按编译结果执行渲染阶段，并在资源最后一次使用后及时回收瞬态资源。 */
  execute(ctx: FrameGraphContext = new FrameGraphContext()): void {
    this.compile().execute(ctx, undefined);
  }

  /** @internal CompiledFrameGraph is the reusable execution owner. */
  executeCompiled(ctx: FrameGraphContext, bindings: unknown): void {
    const rm = ctx.resource_manager ?? new FrameGraphResourceManager(ctx.device ?? null);
    if (ctx.device) {
      rm.attach(ctx.device);
    }
    rm.attachEncoder(ctx.encoder);
    ctx.resource_manager = rm;
    if (ctx.device) {
      if (this.executionDevice && this.executionDevice !== ctx.device) {
        throw new Error("CompiledFrameGraph device changed; rebuild topology and owners");
      }
      this.executionDevice = ctx.device;
    }

    if (ACTIVE_FRAME_GRAPH_BINDINGS !== NO_ACTIVE_FRAME_GRAPH_BINDINGS) {
      throw new Error("Nested CompiledFrameGraph execution is not supported");
    }
    ACTIVE_FRAME_GRAPH_BINDINGS = bindings;
    let executionFailure: unknown;
    try {
      for (const { entry, binding } of this.liveImports) {
        entry.resource = binding.resolve(bindings);
      }
      for (const pass of this.__execution_order) {
        for (const entry of pass.acquire_before) {
          entry.resource = rm.get(entry.aliased_descriptor ?? entry.resource_descriptor);
          this.acquired.add(entry);
        }
        const resources = pass.resources!;
        const cpuScope = ctx.diagnostics?.beginPass(pass.id) ?? null;
        try {
          ACTIVE_PASS_VALUES.clear();PASS_BINDINGS_ACTIVE=true;
          const data = pass.data_binding === null ? pass.data : resolvePassBinding(pass.data_binding,bindings);
          pass.execute(data, resources, ctx);
        } catch (cause) {
          const detail = cause instanceof Error ? cause.name + ": " + cause.message : String(cause);
          throw new Error("RenderPass '" + pass.name + "' failed to execute: " + detail, { cause });
        } finally {
          ACTIVE_PASS_VALUES.clear();PASS_BINDINGS_ACTIVE=false;
          ctx.diagnostics?.endPass(cpuScope);
        }

        for (const entry of pass.release_after) {
          rm.release(entry.resource);
          entry.resource = null;
          this.acquired.delete(entry);
        }
      }
    } catch (cause) {
      executionFailure = cause;
      throw cause;
    } finally {
      for (const { entry } of this.liveImports) {
        entry.resource = null;
      }
      ACTIVE_PASS_VALUES.clear();PASS_BINDINGS_ACTIVE=false;
      ACTIVE_FRAME_GRAPH_BINDINGS = NO_ACTIVE_FRAME_GRAPH_BINDINGS;
      let cleanupFailure: unknown;
      for (const entry of this.acquired) {
        try {
          rm.release(entry.resource);
        } catch (cause) {
          cleanupFailure ??= cause;
        } finally {
          entry.resource = null;
        }
      }
      this.acquired.clear();
      try {
        rm.finish();
      } catch (cause) {
        cleanupFailure ??= cause;
      }
      if (cleanupFailure !== undefined) {
        if (executionFailure !== undefined) {
          throw new AggregateError(
            [executionFailure, cleanupFailure],
            "FrameGraph execute and cleanup failed",
          );
        }
        throw cleanupFailure;
      }
    }

    this.onExecuted.emit([ctx, this]);
  }

  debugLastPassName(id: ResourceId): string | null {
    const last = this.getResourceEntry(id).last;
    return last?.name ?? null;
  }

  debugPassRefCount(name: string): number | null {
    const p = this.__pass_nodes.find((x) => x.name === name);
    return p ? p.ref_count : null;
  }

  listExecutablePasses(): { id: number; name: string; culled: boolean }[] {
    return this.__pass_nodes.map((p) => ({
      id: p.id,
      name: p.name,
      culled: !p.can_execute(),
    }));
  }

  exportToJson(): {
    passes: { id: number; name: string; culled: boolean; reads: number[]; writes: number[] }[];
    resources: Array<{
      id: number;
      name: string;
      transient: boolean;
      description?: string;
      createdBy?: number;
    }>;
  } {
    const resources: Array<{
      id: number;
      name: string;
      transient: boolean;
      description?: string;
      createdBy?: number;
    }> = [];
    this.__resource_registry.forEach((entry, id) => {
      const resource = {
        id,
        name: this.__resource_nodes.find((node) => node.resource_id === id)?.name ?? `resource-${id}`,
        transient: isTransientEntry(entry),
      } as {
        id: number;
        name: string;
        transient: boolean;
        description?: string;
        createdBy?: number;
      };
      const description = resourceDescriptorToString(entry.resource_descriptor);
      if (description) {
        resource.description = description;
      }
      if (entry.producer !== null) {
        resource.createdBy = entry.producer.id;
      }
      resources[id] = resource;
    });
    return {
      passes: this.__pass_nodes.map((p) => ({
        id: p.id,
        name: p.name,
        culled: !p.can_execute(),
        reads: [...p.resource_reads],
        writes: [...p.resource_writes],
      })),
      resources,
    };
  }

  exportToDot(): string {
    const output = new DotTextBuilder();
    output.add("digraph FrameGraph {");
    output.indent();
    output.add('graph [style=invis, rankdir="TB" ordering=out, splines=spline]');
    output.add('node [shape=record, fontname="helvetica", fontsize=10, margin="0.2,0.03"]');
    output.add("");
    output.add("# Pass Nodes");

    for (const pass of this.__pass_nodes) {
      output.add(
        `P${pass.id} [label=<{ {<B>${pass.name}</B>} | {${pass.has_side_effects ? "&#x2605; " : ""} Refs: ${pass.ref_count}<BR/> Index: ${pass.id}} }> style="rounded,filled", fillcolor=${pass.ref_count > 0 || pass.has_side_effects ? "orange" : "lightgray"}]`,
      );
    }

    output.add("");
    output.add("# Resource Nodes");
    for (const node of this.__resource_nodes) {
      const entry = this.__resource_registry[node.resource_id]!;
      const descriptorType = escapeDotRecord(resourceDescriptorType(entry.resource_descriptor));
      const name = `${entry.imported ? "↪" : ""}${node.name}`;
      const tooltip = escapeDotRecord(resourceDescriptorToString(entry.resource_descriptor));
      output.add(
        `R${entry.resource_id}_${node.version} [label=<{ {<B>${name}</B>${node.version > 0 ? ` <FONT>v${node.version + 1}</FONT>` : ""}<BR/>${descriptorType}} | {Index: ${entry.resource_id}<BR/> Refs : ${node.ref_count} } }> style=filled, fillcolor="${frameGraphResourceColor(entry)}" tooltip="${tooltip}"]`,
      );
    }

    output.add("");
    output.add("# Resource Writes");
    for (const pass of this.__pass_nodes) {
      output.add(`P${pass.id} -> {`);
      output.indent();
      for (const resourceId of pass.resource_writes) {
        const node = this.__resource_nodes[resourceId]!;
        output.add(`R${node.resource_id}_${node.version} `);
      }
      output.dedent();
      output.add("} [color=orangered]");
    }

    output.add("");
    output.add("# Resource Reads");
    for (const node of this.__resource_nodes) {
      output.add(`R${node.resource_id}_${node.version} -> {`);
      output.indent();
      for (const pass of this.__pass_nodes) {
        for (const resourceId of pass.resource_reads) {
          if (resourceId === node.id) {
            output.add(`P${pass.id} `);
          }
        }
      }
      output.dedent();
      output.add("} [color=olivedrab3]");
    }

    output.dedent();
    output.add("}");
    return output.build();
  }

  private _createResourceEntry(descriptor: ResourceDescriptor): ResourceEntry {
    const entry: ResourceEntry = {
      resource_id: this.__resource_registry.length,
      resource_descriptor: descriptor,
      resource_version: 0,
      resource: null,
      imported: false,
      producer: null,
      last: null,
    };
    this.__resource_registry.push(entry);
    return entry;
  }

  private _createResourceNode(name: string, resource_id: number): ResourceNode {
    const node: ResourceNode = {
      id: this.__resource_nodes.length,
      name,
      resource_id,
      version: 0,
      ref_count: 0,
      producer: null,
      isResourceNode: true,
    };
    this.__resource_nodes.push(node);
    return node;
  }

  /** @internal */
  createCompiledDump(): CompiledFrameGraphDump {
    const executablePassOrder = this.__execution_order.map((pass) => pass.id);
    const scheduleIndex = new Map(executablePassOrder.map((id, index) => [id, index]));
    const uses = new Map<ResourceEntry, { first: number; last: number }>();
    const names = new Map<number, string>();
    for (const node of this.__resource_nodes) {
      if (!names.has(node.resource_id)) {
        names.set(node.resource_id, node.name);
      }
    }
    for (const pass of this.__execution_order) {
      for (const entry of pass.resource_slots) {
        const use = uses.get(entry);
        if (use) {
          use.last = pass.id;
        } else {
          uses.set(entry, { first: pass.id, last: pass.id });
        }
      }
    }
    const resources = this.__resource_registry.map((entry, logicalSlot) => {
      const use = uses.get(entry);
      const binding = this.__imported_bindings.get(logicalSlot);
      const description = resourceDescriptorToString(entry.resource_descriptor);
      const dump: CompiledFrameGraphResourceDump = {
        logicalSlot,
        name: names.get(logicalSlot) ?? `resource-${logicalSlot}`,
        imported: entry.imported,
        transient: isTransientEntry(entry),
        ...(entry.alias_slot === undefined ? {} : { aliasSlot: entry.alias_slot }),
        ...(binding === undefined ? {} : { binding: binding.name }),
        ...(use === undefined
          ? {}
          : {
              firstUsePass: use.first,
              lastUsePass: use.last,
            }),
        ...(descriptorLogicalBytes(entry.resource_descriptor) === undefined
          ? {}
          : { logicalBytes: descriptorLogicalBytes(entry.resource_descriptor) }),
        ...(description ? { description } : {}),
        ...(entry.resource_descriptor?.domain === undefined
          ? {}
          : { domain: entry.resource_descriptor.domain }),
      };
      return Object.freeze(dump);
    });
    return Object.freeze({
      name: this.name,
      executablePassOrder: Object.freeze(executablePassOrder),
      passes: Object.freeze(
        this.__pass_nodes.map((pass) =>
          Object.freeze({
            id: pass.id,
            name: pass.name,
            stage: pass.stage,
            owner: pass.owner,
            role: pass.role,
            culled: !pass.can_execute(),
            reads: Object.freeze([...pass.resource_reads]),
            writes: Object.freeze([...pass.resource_writes]),
            dependencies: Object.freeze([...pass.dependencies].sort((a, b) => a - b)),
            resourceSlots: Object.freeze(pass.resource_slots.map((entry) => entry.resource_id)),
            acquireBefore: Object.freeze(pass.acquire_before.map((entry) => entry.resource_id)),
            releaseAfter: Object.freeze(pass.release_after.map((entry) => entry.resource_id)),
            ...(scheduleIndex.has(pass.id) ? { scheduleIndex: scheduleIndex.get(pass.id) } : {}),
            ...(pass.encoder_work === null ? {} : { encoderWork: pass.encoder_work }),
          }),
        ),
      ),
      resources: Object.freeze(resources),
    });
  }

  /** @internal PassBuilder uses this to enforce immutable compiled topology. */
  assertBuilding(): void {
    if (this.__compiled !== null) {
      throw new Error(`FrameGraph '${this.name}' topology is already compiled`);
    }
  }

  /** Eviction releases closures and imported objects; the dump remains diagnostic. */
  releaseCompiledReferences(): void {
    for (const entry of this.__resource_registry) {
      entry.resource = null;
    }
    for (const pass of this.__pass_nodes) {
      pass.data = null;
      pass.data_binding = null;
      pass.execute = () => {};
    }
    this.liveImports.length = 0;
    this.__imported_bindings.clear();
    this.importedNames.clear();
    this.executionDevice = null;
  }
}

/** Immutable compiled topology with late-bound per-frame inputs. */
export class CompiledFrameGraph {
  private readonly compiledDump: CompiledFrameGraphDump;
  private readonly diagnosticDescriptor: Omit<CapturedTopology, "id">;
  private destroyed = false;

  constructor(private readonly graph: FrameGraph) {
    this.compiledDump = graph.createCompiledDump();
    const executable = new Set(this.compiledDump.executablePassOrder);
    const passes = this.compiledDump.executablePassOrder
      .map((id) => this.compiledDump.passes[id]!)
      .map((pass) => ({
        id: pass.id,
        logicalId: pass.stage + "/" + pass.name + "/" + pass.id,
        stage: pass.stage,
        owner: pass.owner,
        role: pass.role,
        dependencies: pass.dependencies.filter((id) => executable.has(id)),
      }));
    for (const pass of passes) {
      Object.freeze(pass.dependencies);
      Object.freeze(pass);
    }
    Object.freeze(passes);
    this.diagnosticDescriptor = Object.freeze({
      programKey: graph.programKey,
      diagnosticLayoutKey: graph.diagnosticLayoutKey,
      passes,
    });
  }

  execute(ctx: FrameGraphContext, bindings: unknown): void {
    if (this.destroyed) {
      throw new Error(`CompiledFrameGraph '${this.compiledDump.name}' is destroyed`);
    }
    this.graph.executeCompiled(ctx, bindings);
  }

  diagnostics(): Omit<CapturedTopology, "id"> {
    return this.diagnosticDescriptor;
  }

  dump(): CompiledFrameGraphDump {
    return this.compiledDump;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.graph.releaseCompiledReferences();
  }
}

function stableTopologicalOrder(name: string, passes: readonly PassNode[]): PassNode[] {
  const byId = new Map(passes.map((pass) => [pass.id, pass]));
  const indegree = new Map(passes.map((pass) => [pass.id, 0]));
  const consumers = new Map<number, number[]>();
  for (const pass of passes) {
    for (const dependency of pass.dependencies) {
      if (!byId.has(dependency)) {
        continue;
      }
      indegree.set(pass.id, (indegree.get(pass.id) ?? 0) + 1);
      const list = consumers.get(dependency) ?? [];
      list.push(pass.id);
      consumers.set(dependency, list);
    }
  }
  const ready = passes.filter((pass) => indegree.get(pass.id) === 0).sort((a, b) => a.id - b.id);
  const result: PassNode[] = [];
  while (ready.length > 0) {
    const pass = ready.shift()!;
    result.push(pass);
    for (const consumerId of consumers.get(pass.id) ?? []) {
      const next = (indegree.get(consumerId) ?? 0) - 1;
      indegree.set(consumerId, next);
      if (next === 0) {
        ready.push(byId.get(consumerId)!);
        ready.sort((a, b) => a.id - b.id);
      }
    }
  }
  if (result.length !== passes.length) {
    const active = new Set<number>();
    const complete = new Set<number>();
    const path: PassNode[] = [];
    let cycle: string[] = [];
    const visit = (pass: PassNode): boolean => {
      if (active.has(pass.id)) {
        cycle = path.slice(path.findIndex((item) => item.id === pass.id)).map((item) => item.name);
        cycle.push(pass.name);
        return true;
      }
      if (complete.has(pass.id)) {
        return false;
      }
      active.add(pass.id);
      path.push(pass);
      for (const id of pass.dependencies) {
        const dependency = byId.get(id);
        if (dependency && visit(dependency)) {
          return true;
        }
      }
      path.pop();
      active.delete(pass.id);
      complete.add(pass.id);
      return false;
    };
    for (const pass of passes) {
      if (!result.includes(pass) && visit(pass)) {
        break;
      }
    }
    throw new Error(`FrameGraph '${name}' contains a resource dependency cycle: ${cycle.join(" -> ")}`);
  }
  return result;
}

function nonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`FrameGraph encoder work '${label}' must be a non-negative integer`);
  }
  return value;
}

function objectBindingSlot(value: unknown): FrameGraphBindingSlot | null {
  if (typeof value !== "object" || value === null) return null;
  return FRAME_GRAPH_BINDING_SLOTS.get(value) ?? null;
}

(FrameGraph.prototype as FrameGraph & { isFrameGraph: boolean }).isFrameGraph = true;

function resourceDescriptorType(descriptor: ResourceDescriptor | null): string {
  if (!descriptor) return "";
  const explicitType = (descriptor as { type?: unknown }).type;
  if (typeof explicitType === "string") return explicitType;
  switch (descriptor.kind) {
    case "transient_texture":
      return "texture";
    case "transient_buffer":
      return "buffer";
    case "imported":
      return "imported";
    case "opaque":
      return "opaque";
  }
}

function resourceDescriptorToString(descriptor: ResourceDescriptor | null): string {
  if (!descriptor) return "";
  const customToString = descriptor.toString;
  if (customToString !== Object.prototype.toString) {
    return customToString.call(descriptor);
  }
  return JSON.stringify(descriptor) ?? resourceDescriptorType(descriptor);
}

function escapeDotRecord(value: string): string {
  return value
    .replace(/([|{}\\])/g, "\\$1")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n");
}

function hashString(value: string, offset = 0, length = value.length - offset): number {
  let hash = length;
  const end = offset + length;
  for (let i = offset; i < end; i++) {
    hash = (hash << 5) - hash + value.charCodeAt(i);
  }
  return hash >>> 0;
}

function linearMix(min: number, max: number, value: number): number {
  return (max - min) * value + min;
}

function oklabToLinearSrgb(out: number[], l: number, a: number, b: number): void {
  const lRoot = l + 0.3963377774 * a + 0.2158037573 * b;
  const mRoot = l - 0.1055613458 * a - 0.0638541728 * b;
  const sRoot = l - 0.0894841775 * a - 1.291485548 * b;
  const lCube = lRoot * lRoot * lRoot;
  const mCube = mRoot * mRoot * mRoot;
  const sCube = sRoot * sRoot * sRoot;
  out[0] = 4.0767416621 * lCube - 3.3077115913 * mCube + 0.2309699292 * sCube;
  out[1] = -1.2684380046 * lCube + 2.6097574011 * mCube - 0.3413193965 * sCube;
  out[2] = -0.0041960863 * lCube - 0.7034186147 * mCube + 1.707614701 * sCube;
}

const FRAME_GRAPH_OKLAB_RGB = [0, 0, 0];
const FRAME_GRAPH_CUSP = [0, 0];
const FRAME_GRAPH_GAMUT_RGB = [0, 0, 0];
const FRAME_GRAPH_TOE_SCALE = 1.206 / 1.03;

function frameGraphToe(value: number): number {
  return (value * value + 0.206 * value) / (FRAME_GRAPH_TOE_SCALE * (value + 0.03));
}

function computeMaxSaturation(a: number, b: number): number {
  let k0: number;
  let k1: number;
  let k2: number;
  let k3: number;
  let k4: number;
  let wl: number;
  let wm: number;
  let ws: number;

  if (-1.88170328 * a - 0.80936493 * b > 1) {
    k0 = 1.19086277;
    k1 = 1.76576728;
    k2 = 0.59662641;
    k3 = 0.75515197;
    k4 = 0.56771245;
    wl = 4.0767416621;
    wm = -3.3077115913;
    ws = 0.2309699292;
  } else if (1.81444104 * a - 1.19445276 * b > 1) {
    k0 = 0.73956515;
    k1 = -0.45954404;
    k2 = 0.08285427;
    k3 = 0.1254107;
    k4 = 0.14503204;
    wl = -1.2684380046;
    wm = 2.6097574011;
    ws = -0.3413193965;
  } else {
    k0 = 1.35733652;
    k1 = -0.00915799;
    k2 = -1.1513021;
    k3 = -0.50559606;
    k4 = 0.00692167;
    wl = -0.0041960863;
    wm = -0.7034186147;
    ws = 1.707614701;
  }

  let saturation = k0 + k1 * a + k2 * b + k3 * a * a + k4 * a * b;
  const kl = 0.3963377774 * a + 0.2158037573 * b;
  const km = -0.1055613458 * a - 0.0638541728 * b;
  const ks = -0.0894841775 * a - 1.291485548 * b;
  const lRoot = 1 + saturation * kl;
  const mRoot = 1 + saturation * km;
  const sRoot = 1 + saturation * ks;
  const value = wl * lRoot * lRoot * lRoot + wm * mRoot * mRoot * mRoot + ws * sRoot * sRoot * sRoot;
  const firstDerivative =
    wl * (3 * kl * lRoot * lRoot) + wm * (3 * km * mRoot * mRoot) + ws * (3 * ks * sRoot * sRoot);
  const secondDerivative =
    wl * (6 * kl * kl * lRoot) + wm * (6 * km * km * mRoot) + ws * (6 * ks * ks * sRoot);
  saturation -=
    (value * firstDerivative) / (firstDerivative * firstDerivative - 0.5 * value * secondDerivative);
  return saturation;
}

function frameGraphOklchToRgb(out: number[], hue: number, chroma: number): void {
  const a = Math.cos(2 * Math.PI * hue);
  const b = Math.sin(2 * Math.PI * hue);
  const saturation = computeMaxSaturation(a, b);
  oklabToLinearSrgb(FRAME_GRAPH_OKLAB_RGB, 1, saturation * a, saturation * b);
  const maxChannel = Math.max(
    FRAME_GRAPH_OKLAB_RGB[0]!,
    FRAME_GRAPH_OKLAB_RGB[1]!,
    FRAME_GRAPH_OKLAB_RGB[2]!,
  );
  const lightnessAtCusp = Math.cbrt(1 / maxChannel);
  FRAME_GRAPH_CUSP[0] = lightnessAtCusp;
  FRAME_GRAPH_CUSP[1] = lightnessAtCusp * saturation;

  const slope = FRAME_GRAPH_CUSP[1]! / (1 - FRAME_GRAPH_CUSP[0]!);
  const midpoint = 0.5;
  const intercept = 1 - midpoint / (FRAME_GRAPH_CUSP[1]! / FRAME_GRAPH_CUSP[0]!);
  const lightness = 1 - (chroma * midpoint) / (midpoint + slope - slope * intercept * chroma);
  const mappedChroma = (chroma * slope * midpoint) / (midpoint + slope - slope * intercept * chroma);

  let mappedLightness = lightness;
  let mappedSaturation = mappedChroma;
  const toeLightness = frameGraphToe(lightness);
  const toeChroma = (mappedChroma * toeLightness) / lightness;
  const remappedLightness = frameGraphToe(mappedLightness);
  mappedSaturation = mappedLightness !== 0 ? (mappedSaturation * remappedLightness) / mappedLightness : 0;
  mappedLightness = remappedLightness;

  oklabToLinearSrgb(FRAME_GRAPH_GAMUT_RGB, toeLightness, a * toeChroma, b * toeChroma);
  const gamutScale = Math.cbrt(
    1 / Math.max(FRAME_GRAPH_GAMUT_RGB[0]!, FRAME_GRAPH_GAMUT_RGB[1]!, FRAME_GRAPH_GAMUT_RGB[2]!, 0),
  );
  mappedLightness *= gamutScale;
  mappedSaturation *= gamutScale;
  oklabToLinearSrgb(out, mappedLightness, mappedSaturation * a, mappedSaturation * b);
}

function byteToHex(value: number): string {
  const hex = Math.round(value).toString(16);
  return hex.length === 1 ? `0${hex}` : hex;
}

function frameGraphResourceColor(entry: ResourceEntry): string {
  const type = resourceDescriptorType(entry.resource_descriptor);
  const hash = hashString(type);
  const folded = ((hash & 65535) ^ (hash >>> 16)) / 65535;
  const hue = linearMix(0.1, 0.9, folded);
  const rgb: number[] = [];
  frameGraphOklchToRgb(rgb, hue, entry.imported ? 0.2 : 0.07);
  return `#${byteToHex(Math.round(255 * rgb[0]!))}${byteToHex(Math.round(255 * rgb[1]!))}${byteToHex(Math.round(255 * rgb[2]!))}`;
}

class DotTextBuilder {
  private readonly lines: { text: string; indentation: number }[] = [];
  private indentation = 0;
  readonly indentSpaces = 4;

  indent(): this {
    this.indentation++;
    return this;
  }

  dedent(): this {
    this.indentation = Math.max(0, this.indentation - 1);
    return this;
  }

  add(text: string): this {
    this.lines.push({ text, indentation: this.indentation });
    return this;
  }

  build(): string {
    const unit = " ".repeat(this.indentSpaces);
    return this.lines.map((line) => unit.repeat(line.indentation) + line.text).join("\n");
  }
}

/** Unknown opaque/imported products stay unknown; never infer physical bytes from names. */
function descriptorLogicalBytes(descriptor: ResourceDescriptor | null): number | undefined {
  if (descriptor?.kind === "transient_buffer") {
    return descriptor.size;
  }
  if (descriptor?.kind === "transient_texture") {
    if (textureBlockInfo(descriptor.format) === undefined) {
      return undefined;
    }
    return estimateTextureBytes({
      format: descriptor.format,
      width: descriptor.width,
      height: descriptor.height,
      depthOrArrayLayers: descriptor.depthOrArrayLayers,
      dimension: descriptor.dimension,
      mipLevelCount: descriptor.mipLevelCount
    });
  }
  return undefined;
}
