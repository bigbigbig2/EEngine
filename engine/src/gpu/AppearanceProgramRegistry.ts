import {
  PipelineCompilationPriority,
  PipelineCompilationQueue,
  pipelineCompilationConcurrency,
  type CompilationScope
} from "./PipelineCompilationQueue.js";

export interface OpaqueDeferredLightingDescriptorProfile {
  readonly physicalSun: boolean;
  readonly sunShadows?: boolean;
  readonly vsmFilter?: "point" | "stable-pcf" | "soft-pcss";
  readonly clouds?: boolean;
  readonly globalIllumination: boolean;
  readonly localLights: boolean;
  readonly localShadows: boolean;
  readonly localContactShadows: boolean;
  /** M2 Roofline specialization: when false (punctual-only scenes), strips LTC LUT + rect shader path. */
  readonly hasRectAreaLights?: boolean;
  readonly ambientOcclusion: "off" | "scalar" | "directional";
  readonly reflections: "off" | "base" | "base-coat";
  /** True only when HybridReflections runs at half rate (rate === 2); rate === 1 compiles out 864 B LDS & 18 VGPRs. */
  readonly reflHalfRate?: boolean;
  readonly hasCoat?: boolean;
  readonly hasTranslucency?: boolean;
  /** When false, compiles out Slab2/ThinFilm/Aniso/Fuzz/F82 branches from Pass 2B extended path. */
  readonly hasSlab2?: boolean;
  /** When false, compiles out Airy thin-film interference math from Pass 2B extended path. */
  readonly hasThinFilm?: boolean;
  /** Private source-closure shader specialization. Ordinary materials pay no authored integration. */
  readonly hasIndependentSourceClosures?: boolean;
  /** Routing only: actual local authored radiometry requires sampled light evaluation. */
  readonly hasAuthoredSourceRadiometry?: boolean;
  readonly ambientFill?: boolean;
  /** Wave 4.8H-3: Fuses opaque aerial perspective directly into Pass 2B env-gi (skips full-screen ROP blend in EnvironmentResolvePass). */
  readonly inlineAerial?: boolean;
  /** Wave 4.8H-6B: Fuses precomputed analytic height fog alongside inline aerial directly into Pass 2B env-gi. */
  readonly inlineAnalyticFog?: boolean;
  readonly debugView?: boolean;
  /**
   * Capture-only (M0 / C0): the env-gi pass also writes each pixel's lighting terms (emit, sun, local incl. folded
   * rect fill, diffInd, specInd) to a storage buffer. Armed only by the ECP diagnostic capture
   * (`LightingTermsCapture`); production profiles never set it and compile byte-identical WGSL.
   */
  readonly lightingTerms?: boolean;
}

/** Explicit compute resource profile; no implicit/auto pipeline layouts. */
export interface AppearanceProgramDescriptor {
  readonly deferredLighting?: OpaqueDeferredLightingDescriptorProfile;
  /** Card G.2: route consumes pre-interpolated 64 B MicroVisAttr records instead of inlining V5 vertex frontend. */
  readonly microVisAttr?: boolean;
  readonly source: string;
  readonly entryPoint: string;
  readonly workgroupSize: number;
  /** WGSL workgroup allocation, including padding; negotiated before resources. */
  readonly workgroupStorageBytes?: number;
  readonly constants?: Readonly<Record<string, GPUPipelineConstantValue>>;
  readonly groups: readonly (readonly GPUBindGroupLayoutEntry[])[];
}

export interface AppearanceProgramLease {
  readonly key: string;
  readonly ready: Promise<
    Readonly<{
      pipeline: GPUComputePipeline;
      layouts: readonly GPUBindGroupLayout[];
    }>
  >;
  /** Releases publication ownership, including during compilation. Idempotent. */
  release(): void;
}

/** Finite native forward raster profile, kept distinct from compute programs. */
export interface AppearanceRenderDescriptor {
  readonly source: string;
  readonly vertexEntryPoint: string;
  readonly fragmentEntryPoint: string;
  readonly groups: readonly (readonly GPUBindGroupLayoutEntry[])[];
  readonly targets: readonly GPUColorTargetState[];
  readonly depthWrite?: boolean;
  /** Optional [partition0, partition1] cull modes (defaults to ["back", "none"] for OIT; ["back", "front"] for Separate). */
  readonly cullModes?: readonly [GPUCullMode, GPUCullMode];
  /** Optional WGSL pipeline-overridable constants shared across vertex and fragment stages. */
  readonly constants?: Readonly<Record<string, GPUPipelineConstantValue>>;
}
export interface AppearanceRenderLease {
  readonly key: string;
  readonly ready: Promise<
    Readonly<{
      layouts: readonly GPUBindGroupLayout[];
      pipelines: readonly [GPURenderPipeline, GPURenderPipeline];
    }>
  >;
  /** Only the complete Native publication may promote a ready immutable PSO
   * pair to the bounded reusable cache. Aborted/failed candidates never do. */
  markPublished():void;
  release(): void;
}
interface RenderEntry {
  readonly ready: AppearanceRenderLease["ready"];
  refs: number;
  age:number;
  state:"compiling"|"ready"|"failed";
  published:boolean;
}

export interface AppearanceProgramBudget {
  readonly maxPrograms: number;
  readonly maxRenderPrograms?: number;
  readonly maxConcurrentCompiles: number;
  readonly maxSourceBytes: number;
}

interface Entry {
  readonly key: string;
  readonly descriptor: AppearanceProgramDescriptor;
  readonly ready: AppearanceProgramLease["ready"];
  readonly resolve: (value: Awaited<AppearanceProgramLease["ready"]>) => void;
  readonly reject: (reason: unknown) => void;
  readonly scope: CompilationScope | null;
  refs: number;
  age: number;
  state: "queued" | "compiling" | "ready" | "failed";
}

const canonicalComputeDescriptors = new WeakMap<AppearanceProgramDescriptor, string>();

export function immutableAppearanceProgramDescriptor(descriptor: AppearanceProgramDescriptor): AppearanceProgramDescriptor {
  const snapshot = snapshotDescriptor(descriptor);
  canonicalComputeDescriptors.set(snapshot, JSON.stringify(snapshot));
  return snapshot;
}

/**
 * GPU program lifecycle glue. Bounded topology/resource families shared across
 * material instances. Admission happens during publication, never during draw.
 * No encoder, submit, readback, or material-instance numeric values in the key.
 */
export class AppearanceProgramRegistry {
  private readonly renderEntries = new Map<string, RenderEntry>();
  private readonly entries = new Map<string, Entry>();
  private readonly shaderModules = new Map<string, GPUShaderModule>();
  private readonly queue: Entry[] = [];
  private readonly stopListeners = new Set<(reason: Error) => void>();
  private readonly fieldPublications = new Map<string, number>();
  private readonly publicationObjects = new WeakMap<object, number>();
  private readonly validatedComputeDescriptors = new WeakSet<AppearanceProgramDescriptor>();
  private nextPublicationObject = 1;
  private compiling = 0;
  private age = 0;
  private failure: Error | null = null;
  private readonly budget: AppearanceProgramBudget;

  constructor(
    private readonly device: GPUDevice,
    budget: AppearanceProgramBudget = {
      maxPrograms: 128,
      maxRenderPrograms: 256,
      // Native families compile asynchronously in the driver. The frontend uses
      // the same bounded credit count as the device queue, so a large material
      // publication cannot create a compiler working set proportional to the
      // whole scene. Runtime rendering is unaffected after publication.
      maxConcurrentCompiles: pipelineCompilationConcurrency(),
      maxSourceBytes: 512 * 1024
    }
  ) {
    for (const [name, value] of Object.entries(budget)) {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`Invalid Appearance ${name}`);
    }
    if (budget.maxConcurrentCompiles > budget.maxPrograms) {
      throw new RangeError("Appearance compile concurrency exceeds program capacity");
    }
    this.budget = Object.freeze({ ...budget });
    void device.lost.then(
      (info) => this.stop(new Error(`Appearance GPUDevice lost: ${info.reason}: ${info.message}`)),
      (cause) => this.stop(new Error("Appearance GPUDevice loss promise failed", { cause }))
    );
  }

  /** Publication-time exact interning, not a hash. IDs retain a complete
   * immutable field DAG/data witness across unrelated publication replacement.
   * Mutable values keep their GPU field version and material scope separately. */
  internFieldPublication(witness: string): number {
    const existing = this.fieldPublications.get(witness);
    if (existing !== undefined) {
      return existing;
    }
    if (this.fieldPublications.size >= 262144) {
      throw new RangeError("Appearance field publication identity budget exhausted");
    }
    const identity = this.fieldPublications.size + 1;
    this.fieldPublications.set(witness, identity);
    return identity;
  }

  publicationObjectIdentity(value: object): number {
    const existing = this.publicationObjects.get(value);
    if (existing !== undefined) {
      return existing;
    }
    if (this.nextPublicationObject >= 0xfffffffe) {
      throw new RangeError("Appearance source identity exhausted");
    }
    const identity = this.nextPublicationObject++;
    this.publicationObjects.set(value, identity);
    return identity;
  }

  acquire(descriptor: AppearanceProgramDescriptor): AppearanceProgramLease {
    if (this.failure !== null) throw this.failure;
    const canonicalKey = canonicalComputeDescriptors.get(descriptor);
    const snapshot = canonicalKey === undefined ? snapshotDescriptor(descriptor) : descriptor;
    this.validateComputeDescriptor(snapshot);
    const key = canonicalKey ?? JSON.stringify(snapshot);
    let entry = this.entries.get(key);
    if (entry === undefined) {
      this.reserve();
      let resolve!: Entry["resolve"], reject!: Entry["reject"];
      const ready = new Promise<Awaited<AppearanceProgramLease["ready"]>>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      // Releasing/aborting a publication before await must not create an unhandled rejection.
      void ready.catch(() => undefined);
      entry = {
        key,
        descriptor: snapshot,
        ready,
        resolve,
        reject,
        scope: PipelineCompilationQueue.forDevice(this.device).captureScope(),
        refs: 0,
        age: ++this.age,
        state: "queued"
      };
      this.entries.set(key, entry);
      this.queue.push(entry);
    }
    const owned = entry;
    owned.refs++;
    owned.age = ++this.age;
    let released = false;
    this.pump();
    return Object.freeze({
      key,
      ready: owned.ready,
      release: (): void => {
        if (released) return;
        released = true;
        owned.refs--;
        owned.age = ++this.age;
        if (owned.refs === 0 && owned.state === "queued") {
          const index = this.queue.indexOf(owned);
          if (index >= 0) this.queue.splice(index, 1);
          this.entries.delete(key);
          owned.state = "failed";
          owned.reject(new Error("Appearance publication cancelled before compilation"));
        } else if (owned.refs === 0 && owned.state === "failed") this.entries.delete(key);
      }
    });
  }

  acquireRender(descriptor: AppearanceRenderDescriptor): AppearanceRenderLease {
    if (this.failure !== null) {
      throw this.failure;
    }
    const snapshot = structuredClone(descriptor);
    this.preflightRender(snapshot);
    const key = JSON.stringify(snapshot);
    let entry = this.renderEntries.get(key);
    if (!entry) {
      if (this.renderEntries.size >= (this.budget.maxRenderPrograms ?? this.budget.maxPrograms)) {
        // A live publication or an in-flight candidate is never evicted.
        // Only previously committed, successful immutable PSO pairs can be
        // dormant LRU entries; no material binding/data lease is retained.
        let victim:readonly [string,RenderEntry]|undefined;
        for(const pair of this.renderEntries){
          const value=pair[1];
          if(value.refs===0&&value.state==="ready"&&value.published&&
            (victim===undefined||value.age<victim[1].age))victim=pair;
        }
        if (!victim) {
          throw new RangeError("Appearance render program capacity exhausted before publication");
        }
        this.renderEntries.delete(victim[0]);
      }
      const ready = PipelineCompilationQueue.forDevice(this.device).run(
        async () => {
          if (this.failure) {
            throw this.failure;
          }
          let module = this.shaderModules.get(snapshot.source);
          if (module === undefined) {
            module = this.device.createShaderModule({ label: "Appearance/render", code: snapshot.source });
            this.shaderModules.set(snapshot.source, module);
          }
          const info = await module.getCompilationInfo();
          const errors = info.messages.filter((message) => message.type === "error");
          if (errors.length) {
            throw new Error(
              errors
                .map(
                  (message) =>
                    `Native forward WGSL ${message.lineNum}:${message.linePos}: ${message.message}`
                )
                .join("\n")
            );
          }
          const layouts = snapshot.groups.map((entries) => this.device.createBindGroupLayout({ entries }));
          const layout = this.device.createPipelineLayout({ bindGroupLayouts: layouts });
          const pipelines: GPURenderPipeline[] = [];
          const cullModes = snapshot.cullModes ?? (["back", "none"] as const);
          const stageConstants = snapshot.constants ? { constants: { ...snapshot.constants } } : {};
          for (const cullMode of cullModes) {
            pipelines.push(
              await this.device.createRenderPipelineAsync({
                label: "Native transparency",
                layout,
                vertex: { module, entryPoint: snapshot.vertexEntryPoint, ...stageConstants },
                fragment: {
                  module,
                  entryPoint: snapshot.fragmentEntryPoint,
                  targets: snapshot.targets,
                  ...stageConstants
                },
                primitive: { topology: "triangle-list", frontFace: "ccw", cullMode },
                depthStencil: {
                  format: "depth32float",
                  depthWriteEnabled: snapshot.depthWrite ?? false,
                  depthCompare: "greater"
                }
              })
            );
          }
          if (this.failure) {
            throw this.failure;
          }
          return Object.freeze({ layouts, pipelines: pipelines as [GPURenderPipeline, GPURenderPipeline] });
        },
        {
          label: "Native transparency render",
          caller: "AppearanceProgramRegistry.acquireRender",
          priority: PipelineCompilationPriority.Material
        }
      );
      entry = { ready, refs: 0,age:++this.age,state:"compiling",published:false };
      this.renderEntries.set(key, entry);
      const candidate=entry;
      void ready.then(
        ()=>{candidate.state="ready";},
        ()=>{candidate.state="failed";if(this.renderEntries.get(key)===candidate)this.renderEntries.delete(key);}
      );
    }
    const owned = entry;
    owned.refs++;
    owned.age=++this.age;
    let released = false;
    return Object.freeze({
      key,
      ready: owned.ready,
      markPublished:()=>{
        if(released||owned.state!=="ready"||this.failure!==null||this.renderEntries.get(key)!==owned)
          throw new Error("Only a successful live appearance render lease may publish");
        owned.published=true;
        owned.age=++this.age;
      },
      release: () => {
        if (!released) {
          released = true;
          owned.refs--;
          owned.age=++this.age;
          // Retain only a complete, actually published immutable pipeline
          // pair. A cancelled uncommitted candidate or failed compile is
          // removed immediately; no old material resources survive.
          if (owned.refs === 0 && this.renderEntries.get(key) === owned &&
            !(owned.state==="ready"&&owned.published))this.renderEntries.delete(key);
        }
      }
    });
  }

  preflightRender(value: AppearanceRenderDescriptor): void {
    if (this.failure) {
      throw this.failure;
    }
    const limits = this.device.limits;
    const needsFloat32Blend = value.targets.some(
      (target) =>
        target.format === "r32float" ||
        target.format === "rg32float" ||
        target.format === "rgba32float"
    );
    const bytesPerSample = value.targets.reduce((total, target) => {
      if (target.format === "rgba32float" || target.format === "rgba32uint") return total + 16;
      if (target.format === "rgba16float" || target.format === "rg32float") return total + 8;
      return total + 4;
    }, 0);
    if (
      (needsFloat32Blend && !this.device.features.has("float32-blendable")) ||
      limits.maxColorAttachments < value.targets.length ||
      (value.depthWrite === true && value.targets.some((target) => target.blend !== undefined)) ||
      limits.maxColorAttachmentBytesPerSample < bytesPerSample ||
      value.targets.length > 3 ||
      new TextEncoder().encode(value.source).byteLength > this.budget.maxSourceBytes ||
      value.groups.length > limits.maxBindGroups
    ) {
      throw new RangeError(
        needsFloat32Blend
          ? "BLEND requires the complete FP32 transparency render profile before publication"
          : "Separate translucency render profile exceeds negotiated WebGPU Core limits"
      );
    }
    for (const stage of [GPUShaderStage.VERTEX, GPUShaderStage.FRAGMENT]) {
      let storage = 0,
        uniforms = 0,
        textures = 0,
        samplers = 0;
      for (const group of value.groups) {
        const seen = new Set<number>();
        for (const entry of group) {
          if (
            !Number.isInteger(entry.binding) ||
            entry.binding < 0 ||
            entry.binding >= limits.maxBindingsPerBindGroup ||
            seen.has(entry.binding) ||
            entry.visibility === 0 ||
            (entry.visibility & ~3) !== 0 ||
            [entry.buffer, entry.texture, entry.sampler, entry.storageTexture].filter(
              (kind) => kind !== undefined
            ).length !== 1
          ) {
            throw new RangeError("Native forward binding profile exceeds negotiated limits");
          }
          seen.add(entry.binding);
          if (entry.buffer) {
            const minimum = entry.buffer.minBindingSize ?? 0;
            const maximum =
              entry.buffer.type === "uniform"
                ? limits.maxUniformBufferBindingSize
                : limits.maxStorageBufferBindingSize;
            if (
              entry.buffer.hasDynamicOffset ||
              !Number.isSafeInteger(minimum) ||
              minimum < 0 ||
              minimum > maximum
            ) {
              throw new RangeError("Native forward buffer binding violates negotiated limits");
            }
          }
          if ((entry.visibility & stage) === 0) {
            continue;
          }
          if (entry.buffer) {
            if (entry.buffer.type === "uniform") {
              uniforms++;
            } else {
              storage++;
            }
          }
          if (entry.texture) {
            textures++;
          }
          if (entry.sampler) {
            samplers++;
          }
        }
      }
      if (
        storage > limits.maxStorageBuffersPerShaderStage ||
        uniforms > limits.maxUniformBuffersPerShaderStage ||
        textures > limits.maxSampledTexturesPerShaderStage ||
        samplers > limits.maxSamplersPerShaderStage
      ) {
        throw new RangeError("Native forward stage resources exceed negotiated limits");
      }
    }
  }

  /** Negotiate a complete resource profile before any publication resources are created. */
  preflight(descriptor: AppearanceProgramDescriptor): void {
    if (this.failure !== null) throw this.failure;
    this.validateComputeDescriptor(descriptor);
  }

  private validateComputeDescriptor(descriptor: AppearanceProgramDescriptor): void {
    if (this.validatedComputeDescriptors.has(descriptor)) {
      return;
    }
    validateProfile(this.device.limits, descriptor, this.budget.maxSourceBytes);
    if (canonicalComputeDescriptors.has(descriptor)) {
      this.validatedComputeDescriptors.add(descriptor);
    }
  }

  evidence(): Readonly<{
    programs: number;
    referenced: number;
    queued: number;
    compiling: number;
    stopped: boolean;
    renderPrograms: number;
    referencedRenderPrograms: number;
  }> {
    return Object.freeze({
      programs: this.entries.size,
      referenced: [...this.entries.values()].filter((entry) => entry.refs > 0).length,
      queued: this.queue.length,
      compiling: this.compiling,
      stopped: this.failure !== null,
      renderPrograms: this.renderEntries.size,
      referencedRenderPrograms: [...this.renderEntries.values()].filter((entry) => entry.refs > 0).length
    });
  }

  destroy(): void {
    this.stop(new Error("AppearanceProgramRegistry destroyed"));
  }

  /** Resident publications unregister on retirement; no per-scene device.lost closures. */
  onStopped(callback: (reason: Error) => void): () => void {
    if (this.failure !== null) callback(this.failure);
    else this.stopListeners.add(callback);
    return () => {
      this.stopListeners.delete(callback);
    };
  }

  private reserve(): void {
    if (this.entries.size < this.budget.maxPrograms) return;
    let victim: Entry | undefined;
    for (const entry of this.entries.values()) {
      if (
        entry.refs === 0 &&
        (entry.state === "ready" || entry.state === "failed") &&
        (victim === undefined || entry.age < victim.age)
      )
        victim = entry;
    }
    if (victim === undefined)
      throw new RangeError("Appearance program family capacity exhausted before publication");
    this.entries.delete(victim.key);
  }

  private pump(): void {
    while (
      this.failure === null &&
      this.compiling < this.budget.maxConcurrentCompiles &&
      this.queue.length > 0
    ) {
      const entry = this.queue.shift()!;
      entry.state = "compiling";
      this.compiling++;
      const src = entry.descriptor.source;
      const kb = Math.round(src.length / 1024);
      const tag = src.includes("uber_sample_")
        ? "uber"
        : src.includes("material_sample_")
          ? "graph"
          : "std";
      const mode = entry.descriptor.deferredLighting ? "deferred" : "fwd-or-boot";
      const label = `Appearance/${tag}/${mode}/${kb}KB`;
      void PipelineCompilationQueue.forDevice(this.device)
        .run(
          () => this.compile(entry),
          {
            label,
            caller: entry.scope?.caller ?? "AppearanceProgramRegistry",
            phase: entry.scope?.phase ?? "material-upgrade",
            dependencies: entry.scope?.dependencies,
            priority: PipelineCompilationPriority.Material
          }
        )
        .then(
          (value) => {
            if (this.failure !== null) return;
            entry.state = "ready";
            entry.resolve(value);
          },
          (error) => {
            entry.state = "failed";
            entry.reject(error);
            if (entry.refs === 0) this.entries.delete(entry.key);
          }
        )
        .finally(() => {
          this.compiling--;
          this.pump();
        });
    }
  }

  private async compile(entry: Entry): Promise<Awaited<AppearanceProgramLease["ready"]>> {
    // Pop synchronously before awaiting: concurrent compiles must not nest a
    // device-global error-scope stack across asynchronous boundaries.
    this.device.pushErrorScope("validation");
    let module: GPUShaderModule, layouts: GPUBindGroupLayout[], pipelineLayout: GPUPipelineLayout;
    let creationError: Promise<GPUError | null>;
    try {
      const cachedModule = this.shaderModules.get(entry.descriptor.source);
      if (cachedModule !== undefined) {
        module = cachedModule;
      } else {
        module = this.device.createShaderModule({ label: "Appearance/program", code: entry.descriptor.source });
        this.shaderModules.set(entry.descriptor.source, module);
      }
      layouts = entry.descriptor.groups.map((entries) => this.device.createBindGroupLayout({ entries }));
      pipelineLayout = this.device.createPipelineLayout({ bindGroupLayouts: layouts });
    } finally {
      creationError = this.device.popErrorScope();
    }
    const [scope, info] = await Promise.all([creationError, module.getCompilationInfo()]);
    if (scope !== null) throw new Error(`Appearance resource/module validation: ${scope.message}`);
    const errors = info.messages.filter((message) => message.type === "error");
    if (errors.length > 0)
      throw new Error(
        errors
          .map((message) => `Appearance WGSL ${message.lineNum}:${message.linePos}: ${message.message}`)
          .join("\n")
      );
    if (this.failure !== null) throw this.failure;
    const pipeline = await this.device.createComputePipelineAsync({
      label: "Appearance/program",
      layout: pipelineLayout,
      compute: entry.descriptor.constants
        ? {
            module,
            entryPoint: entry.descriptor.entryPoint,
            constants: { ...entry.descriptor.constants }
          }
        : { module, entryPoint: entry.descriptor.entryPoint }
    });
    if (this.failure !== null) throw this.failure;
    return Object.freeze({ pipeline, layouts: Object.freeze(layouts) });
  }

  private stop(reason: Error): void {
    if (this.failure !== null) return;
    this.failure = reason;
    for (const entry of this.entries.values()) if (entry.state !== "ready") entry.reject(reason);
    this.queue.length = 0;
    this.entries.clear();
    this.renderEntries.clear();
    this.shaderModules.clear();
    for (const callback of this.stopListeners) callback(reason);
    this.stopListeners.clear();
  }
}

function snapshotDescriptor(value: AppearanceProgramDescriptor): AppearanceProgramDescriptor {
  const groups = value.groups.map((group) =>
    Object.freeze(
      [...group]
        .sort((a, b) => a.binding - b.binding)
        .map((entry) =>
          Object.freeze({
            binding: entry.binding,
            visibility: entry.visibility,
            ...(entry.buffer === undefined ? {} : { buffer: Object.freeze({ ...entry.buffer }) }),
            ...(entry.sampler === undefined ? {} : { sampler: Object.freeze({ ...entry.sampler }) }),
            ...(entry.texture === undefined ? {} : { texture: Object.freeze({ ...entry.texture }) }),
            ...(entry.storageTexture === undefined
              ? {}
              : { storageTexture: Object.freeze({ ...entry.storageTexture }) })
          })
        )
    )
  );
  const canonicalConstants =
    value.constants === undefined
      ? undefined
      : Object.freeze(
          Object.fromEntries(
            Object.entries(value.constants).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          )
        );
  return Object.freeze({
    source: value.source,
    ...(value.deferredLighting ? { deferredLighting: Object.freeze({ ...value.deferredLighting }) } : {}),
    ...(value.microVisAttr ? { microVisAttr: true } : {}),
    entryPoint: value.entryPoint,
    workgroupSize: value.workgroupSize,
    ...(value.workgroupStorageBytes === undefined
      ? {}
      : { workgroupStorageBytes: value.workgroupStorageBytes }),
    ...(canonicalConstants !== undefined ? { constants: canonicalConstants } : {}),
    groups: Object.freeze(groups)
  });
}

function validateProfile(
  limits: GPUSupportedLimits,
  value: AppearanceProgramDescriptor,
  maxSourceBytes: number
): void {
  if (new TextEncoder().encode(value.source).byteLength > maxSourceBytes)
    throw new RangeError("Appearance WGSL source budget exceeded");
  if (
    value.entryPoint.length === 0 ||
    !Number.isSafeInteger(value.workgroupSize) ||
    value.workgroupSize < 1 ||
    value.workgroupSize > limits.maxComputeWorkgroupSizeX ||
    value.workgroupSize > limits.maxComputeInvocationsPerWorkgroup
  ) {
    throw new RangeError("Appearance workgroup/entry point exceeds negotiated profile");
  }
  if (value.groups.length > limits.maxBindGroups)
    throw new RangeError("Appearance bind group limit exceeded");
  const workgroupBytes = value.workgroupStorageBytes ?? 0;
  if (
    !Number.isSafeInteger(workgroupBytes) ||
    workgroupBytes < 0 ||
    (workgroupBytes > 0 && !(workgroupBytes <= limits.maxComputeWorkgroupStorageSize))
  ) {
    throw new RangeError("Appearance workgroup storage exceeds negotiated device limit");
  }
  let storage = 0,
    uniform = 0,
    textures = 0,
    samplers = 0,
    storageTextures = 0;
  for (const group of value.groups) {
    if (group.length > limits.maxBindingsPerBindGroup)
      throw new RangeError("Appearance group binding capacity exceeded");
    const seen = new Set<number>();
    for (const entry of group) {
      if (
        !Number.isInteger(entry.binding) ||
        entry.binding < 0 ||
        entry.binding >= limits.maxBindingsPerBindGroup ||
        seen.has(entry.binding) ||
        entry.visibility !== GPUShaderStage.COMPUTE
      )
        throw new RangeError("Invalid Appearance compute binding");
      seen.add(entry.binding);
      if (
        [entry.buffer, entry.sampler, entry.texture, entry.storageTexture].filter((x) => x !== undefined)
          .length !== 1
      ) {
        throw new TypeError("Appearance binding requires one explicit resource kind");
      }
      if (entry.buffer !== undefined) {
        if (entry.buffer.hasDynamicOffset)
          throw new TypeError("Appearance profile uses task offsets, not dynamic bindings");
        const isUniform = entry.buffer.type === "uniform" || entry.buffer.type === undefined;
        if (isUniform) uniform++;
        else storage++;
        const maximum = Math.min(
          Number(limits.maxBufferSize),
          Number(isUniform ? limits.maxUniformBufferBindingSize : limits.maxStorageBufferBindingSize)
        );
        const minimum = entry.buffer.minBindingSize ?? 0;
        if (!Number.isSafeInteger(minimum) || minimum < 0 || minimum > maximum)
          throw new RangeError("Appearance binding byte limit exceeded");
      } else if (entry.texture !== undefined) textures++;
      else if (entry.sampler !== undefined) samplers++;
      else storageTextures++;
    }
  }
  for (const [used, maximum, name] of [
    [storage, limits.maxStorageBuffersPerShaderStage, "storage buffers"],
    [uniform, limits.maxUniformBuffersPerShaderStage, "uniform buffers"],
    [textures, limits.maxSampledTexturesPerShaderStage, "textures"],
    [samplers, limits.maxSamplersPerShaderStage, "samplers"],
    [storageTextures, limits.maxStorageTexturesPerShaderStage, "storage textures"]
  ] as const) {
    if (used > maximum)
      throw new RangeError(`Appearance ${name} exceed negotiated device limit (${used}/${maximum})`);
  }
}
