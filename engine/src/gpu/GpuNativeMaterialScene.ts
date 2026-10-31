import type { SssrProfile } from "../render/reflections/SssrAbi.js";
import { prepareVsmGeometryProfile } from "../render/vsm/VsmGeometryRaster.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { CompiledAppearanceGraph } from "../material/AppearanceGraphCompiler.js";
import { appearanceCoatIsAbsent } from "../material/AppearanceGraphCompiler.js";
import { standardAppearanceParameters } from "../material/AppearanceRuntimeInputs.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import { observeNativeMaterial } from "../material/NativeMaterialMutation.js";
import { TransparencyMode } from "../material/enums.js";
import {
  lowerNativeMaterial,
  nativeMaterialDynamicInputs,
  nativeMaterialParameters
} from "../shaders/native_material.js";
import {
  nativeSurfaceMaterialGraph,
  nativeSurfaceBindingGroups,
  nativeSurfacePublicationDescriptors,
  type NativeSurfaceCostSlice
} from "../shaders/native_surface.js";
import { nativeVisibilityShader } from "../shaders/native_visibility.js";
import { nativeVisibilityPipelineDescriptor } from "../render/surface/NativeVisibilityPass.js";
import type { NativeSurfaceRoute } from "../render/surface/NativeSurface.js";
import type { Texture } from "../texture/Texture.js";
import type { GraphicsContext } from "./GraphicsContext.js";
import {
  GpuNativeMaterialPublication,
  type NativeMaterialPublicationSource
} from "./GpuNativeMaterialPublication.js";
import {
  createNativeMaterialBindings,
  createNativeCoverageBindings,
  createNativeDiffuseBindings,
  nativeMaterialCoverageProgram,
  type NativeMaterialBindings
} from "./NativeMaterialBindings.js";
import { NativeMaterialProducts } from "./NativeMaterialProducts.js";
import type { TextureBindingSet, TextureQueryLease } from "./TextureResidency.js";
import type { TextureSurfacePublication } from "./TextureSurfacePublication.js";
import {
  nativeMaterialRequiredBanks,
  nativeMaterialVirtualTextures,
  planNativeMaterialPhysicalBanks,
  type NativeMaterialPhysicalBankProfile
} from "./NativeMaterialPhysicalBanks.js";

export interface NativeSceneMaterialSource {
  readonly materialSlot: number;
  readonly material: StandardMaterial;
  readonly textureBindingSetId: number;
  readonly graph: CompiledAppearanceGraph;
  readonly textureRefs: ReadonlyMap<Texture, number>;
}

interface Snapshot {
  readonly reflections: SssrProfile;
  readonly revision: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly sources: readonly NativeMaterialPublicationSource[];
  readonly bindings: readonly NativeMaterialBindings[];
  readonly values: readonly Float32Array<ArrayBuffer>[];
  readonly unlit: readonly boolean[];
  readonly routes: readonly NativeSurfaceRoute[];
  readonly viewDependentCoverage: boolean;
  readonly hasMask: boolean;
  readonly hasLit: boolean;
  readonly queryProjection: boolean;
  readonly queryMaterials: readonly NativeSceneQueryMaterial[];
  ready: boolean;
}

export interface NativeSceneQueryMaterial {
  readonly materialSlot: number;
  readonly binding: NativeMaterialBindings;
  /** Parameters, two raster words and complete instance input slots. */
  readonly constants: Float32Array<ArrayBuffer>;
  readonly unlit: boolean;
  readonly viewDependent: boolean;
}

interface MaterialBindingSnapshot {
  readonly identity: readonly unknown[];
  readonly bindings: NativeMaterialBindings;
}

/** One immutable native scene revision and its exact resident resources. Query
 * consumers release after their final successful GPU fence. A rejected fence
 * quarantines the snapshot until device/owner teardown. */
export interface NativeSceneQueryLease {
  readonly valid: boolean;
  /** Current frame publication identity, separate from retained resource life. */
  isCurrent(command: GPUCommandContext): boolean;
  readonly revision: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly sources: readonly NativeMaterialPublicationSource[];
  readonly bindings: readonly NativeMaterialBindings[];
  readonly materials: readonly NativeSceneQueryMaterial[];
  release(): void;
  releaseAfter(completion: PromiseLike<void>): Promise<void>;
}

/** Scene publication of native programs, instance data and exact resource sets.
 * No Surface intermediate, scheduler, submit or old publication is involved.
 * CPU edits build an immutable candidate. Only a successful frame transaction
 * advances the active pointer; abort keeps the candidate available for retry.
 * Pipeline readiness is polled before the synchronous production frame begins.
 */
export class GpuNativeMaterialScene {
  private static nextIdentity = 1;
  readonly identity = GpuNativeMaterialScene.allocateIdentity();
  private static allocateIdentity(): number {
    if (!Number.isSafeInteger(this.nextIdentity)) {
      throw new RangeError("Native material owner identity exhausted");
    }
    return this.nextIdentity++;
  }
  readonly ready: Promise<void>;
  readonly products: NativeMaterialProducts | null;
  private active: Snapshot | null = null;
  private candidate: Snapshot | null = null;
  private prepared: Snapshot | null = null;
  private preparedCommand: GPUCommandContext | null = null;
  private error: unknown;
  private stopped = false;
  private resident = false;
  private lastCompletion: Promise<void> = Promise.resolve();
  private readonly retiring = new Set<Snapshot>();
  private readonly listeners = new Set<() => void>();
  // One immutable code/resource binding per authored material source. Numeric
  // frame inputs remain live and are checked separately by snapshot().
  private readonly materialBindings: (MaterialBindingSnapshot | undefined)[] = [];
  private nextRevision = 1;
  private dirty = true;
  private reflections: SssrProfile = "off";
  private readonly detachMutations: (() => void)[] = [];
  private queryReferences = 0;
  private readonly querySnapshots = new Map<Snapshot, number>();
  private queryPoisoned = false;
  private retirementComplete = false;
  private destroyed = false;
  private queryProjection = false;

  constructor(
    private readonly graphics: GraphicsContext,
    private readonly materialSources: readonly NativeSceneMaterialSource[],
    private readonly bindingSets: () => readonly TextureBindingSet[],
    private readonly mipRanges: ReadonlyMap<Texture, readonly [number, number]>,
    private readonly texturePublications: ReadonlyMap<Texture, TextureSurfacePublication>,
    command: GPUCommandContext,
    private readonly productGeometry: boolean,
    private readonly physicalSun: boolean,
    initialReflectionProfile: SssrProfile = "off",
    surfaceCacheGi = false,
    private readonly localLights = true
  ) {
    if (command.closed || command.device !== graphics.device) {
      throw new Error("Native scene publication requires its open upload transaction");
    }
    const graphs = materialSources.map((source) => source.graph);
    this.products = graphs.some((graph) =>
      graph.productReads?.some((read) => read.field.constant === undefined)
    )
      ? new NativeMaterialProducts(
          graphics.device,
          graphs,
          command,
          undefined,
          undefined,
          graphics.resource_accounting
        )
      : null;
    try {
      const changed = () => {
        this.dirty = true;
      };
      for (const source of materialSources)
        this.detachMutations.push(observeNativeMaterial(source.material, changed));
      const residency = graphics.texture_residency;
      if (residency?.onPublicationChanged)
        this.detachMutations.push(residency.onPublicationChanged.subscribe(changed));
      this.reflections = initialReflectionProfile;
      this.queryProjection = surfaceCacheGi;
      const initial = this.snapshot();
      this.dirty = false;
      this.candidate = initial;
      this.ready = Promise.all([initial.publication.ready, this.prepareRasterPrograms(initial)]).then(() => {
        if (this.stopped) {
          throw new Error("Native scene publication stopped during pipeline preparation");
        }
        initial.ready = true;
      });
      void this.ready.catch(() => undefined);
      command.onBeforeFinish.addOne(() => {
        if (!initial.ready || this.stopped) {
          throw new Error("Native scene programs must be ready before upload submission");
        }
      });
      command.onFinished.addOne(() => {
        initial.publication.commit();
        this.active = initial;
        this.candidate = null;
        this.resident = true;
        this.lastCompletion = command.gpuDone;
      });
      command.onAborted.addOne(() => this.destroy());
    } catch (error) {
      this.detachMutations.forEach((detach) => detach());
      this.products?.destroy();
      throw error;
    }
    void graphics.device.lost.then(() => this.destroy());
  }

  get publication(): GpuNativeMaterialPublication {
    const snapshot = this.prepared ?? this.candidate ?? this.active;
    if (snapshot === null || this.stopped) {
      throw new Error("Native scene has no available publication");
    }
    return snapshot.publication;
  }

  get revision(): number {
    return (this.prepared ?? this.candidate ?? this.active)?.revision ?? 0;
  }

  get bindings(): readonly NativeMaterialBindings[] {
    const snapshot = this.prepared ?? this.candidate ?? this.active;
    if (snapshot === null || this.stopped) {
      throw new Error("Native scene has no material binding snapshot");
    }
    return snapshot.bindings;
  }

  retainQuery(command?: GPUCommandContext): NativeSceneQueryLease {
    if (command !== undefined && (command.closed || command.device !== this.graphics.device)) {
      throw new Error("Query material snapshot requires its live device and command");
    }
    if (this.prepared !== null && command !== this.preparedCommand) {
      throw new Error("Query material candidate requires its native frame command");
    }
    const snapshot = this.prepared ?? this.active;
    if (snapshot === null || !snapshot.ready || this.stopped || this.queryPoisoned) {
      throw new Error("Query material snapshot requires a prepared or committed live scene");
    }
    const publication = snapshot.publication.retainQuery();
    let textures: TextureQueryLease;
    try {
      textures = this.graphics.texture_residency.retainQuery(
        this.materialSources.map((source) => source.material)
      );
    } catch (error) {
      publication.release();
      throw error;
    }
    this.queryReferences++;
    this.querySnapshots.set(snapshot, (this.querySnapshots.get(snapshot) ?? 0) + 1);
    let released = false;
    let poisoned = false;
    const owner = this;
    const release = () => {
      if (released || poisoned) {
        return;
      }
      released = true;
      textures.release();
      publication.release();
      this.queryReferences--;
      const references = this.querySnapshots.get(snapshot)! - 1;
      if (references === 0) {
        this.querySnapshots.delete(snapshot);
      } else {
        this.querySnapshots.set(snapshot, references);
      }
      if (this.retirementComplete && this.queryReferences === 0 && !this.queryPoisoned) {
        this.destroy();
      }
    };
    return Object.freeze({
      get valid() {
        return !released && !poisoned && !owner.destroyed && publication.valid && textures.valid;
      },
      isCurrent: (frameCommand: GPUCommandContext): boolean =>
        !released &&
        !poisoned &&
        !owner.destroyed &&
        !owner.stopped &&
        !frameCommand.closed &&
        frameCommand.device === this.graphics.device &&
        (this.prepared === null
          ? this.active === snapshot
          : this.preparedCommand === frameCommand && this.prepared === snapshot),
      revision: snapshot.revision,
      publication: snapshot.publication,
      sources: snapshot.sources,
      bindings: snapshot.bindings,
      materials: snapshot.queryMaterials,
      release,
      releaseAfter: async (completion: PromiseLike<void>) => {
        try {
          await completion;
        } catch (error) {
          poisoned = true;
          this.queryPoisoned = true;
          // Propagate failure to both physical owners; neither may recycle on
          // a later explicit release or an unrelated successful raster fence.
          await Promise.allSettled([
            publication.releaseAfter(Promise.reject(error)),
            textures.releaseAfter(Promise.reject(error))
          ]);
          throw error;
        }
        release();
      }
    });
  }

  get queryVirtualTextures() {
    return this.graphics.texture_residency.virtualTextures;
  }

  get viewDependentCoverage(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.viewDependentCoverage ?? false;
  }

  /** Lighting demand follows the same candidate/commit owner as native code. */
  get hasLit(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.hasLit ?? false;
  }

  get routes(): readonly NativeSurfaceRoute[] {
    const snapshot = this.prepared ?? this.candidate ?? this.active;
    if (snapshot === null || this.stopped) {
      throw new Error("Native scene has no routes");
    }
    return snapshot.routes;
  }

  setReflectionProfile(profile: SssrProfile): void {
    if (this.prepared !== null) {
      throw new Error("Native output profile changes require a frame boundary");
    }
    if (this.reflections !== profile) {
      this.reflections = profile;
      this.dirty = true;
    }
  }

  /** Prepare query projections through the existing async native publication
   * boundary. Disabled scenes allocate no query material buffers or programs. */
  setQueryProjectionEnabled(enabled: boolean): void {
    if (this.prepared !== null || this.stopped) {
      throw new Error("Query material demand changes require a live frame boundary");
    }
    if (this.queryProjection !== enabled) {
      this.queryProjection = enabled;
      this.dirty = true;
    }
  }

  get reflectionProfile(): SssrProfile {
    return (this.prepared ?? this.candidate ?? this.active)?.reflections ?? "off";
  }

  /** No GPU work/control readback. A not-yet-ready candidate defers the entire tick. */
  canPrepareFrame(): boolean {
    if (this.error !== undefined) {
      throw this.error;
    }
    if (!this.resident || this.stopped || this.prepared !== null) {
      throw new Error("Native scene is unavailable or already prepared");
    }
    if (!this.dirty) return (this.candidate ?? this.active!).ready;
    const next = this.snapshot(this.candidate ?? this.active!);
    this.dirty = false;
    if (next !== this.candidate && next !== this.active) {
      this.candidate?.publication.abort();
      this.candidate = next;
      void Promise.all([next.publication.ready, this.prepareRasterPrograms(next)]).then(
        () => {
          next.ready = true;
        },
        (error: unknown) => {
          if (this.candidate === next && !this.stopped) {
            this.error = error;
          }
        }
      );
    }
    return (this.candidate ?? this.active!).ready;
  }

  /** Returns alpha invalidation conservatively; the VSM owner owns its history. */
  prepareFrame(command: GPUCommandContext): boolean {
    const selected = this.candidate ?? this.active;
    if (selected === null || !selected.ready || this.prepared !== null || command.closed) {
      throw new Error("Native scene frame requires a completely ready publication");
    }
    this.prepared = selected;
    this.preparedCommand = command;
    const changed = selected !== this.active;
    command.onFinished.addOne(() => {
      if (selected !== this.active) {
        selected.publication.commit();
        const previous = this.active;
        if (previous !== null) {
          this.retiring.add(previous);
          void previous.publication.retire(this.lastCompletion).then(
            () => this.retiring.delete(previous),
            () => this.retiring.delete(previous)
          );
        }
        this.active = selected;
        if (this.candidate === selected) {
          this.candidate = null;
        }
      }
      this.prepared = null;
      this.preparedCommand = null;
      this.lastCompletion = command.gpuDone;
    });
    command.onAborted.addOne(() => {
      this.prepared = null;
      this.preparedCommand = null;
    });
    // Shading mip changes are not coverage changes. Compare the independently
    // lowered alpha dependency, including its resources, values and inputs.
    // Removing MASK also invalidates old shadow coverage.
    return (
      changed &&
      (this.active === null ||
        selected.sources.some((source, index) => nativeCoverageChanged(this.active!.sources[index], source)))
    );
  }

  private snapshot(previous?: Snapshot): Snapshot {
    const bindings: NativeMaterialBindings[] = [];
    const unlit: boolean[] = [];
    const sources: Omit<NativeMaterialPublicationSource, "bindingSet" | "descriptor">[] = [];
    const values: Float32Array<ArrayBuffer>[] = [];
    const queryMaterials: NativeSceneQueryMaterial[] = [];
    const bindingSets = this.bindingSets();
    const resolved = this.materialSources.map((source) => {
      const set = bindingSets.find((set) => set.id === source.textureBindingSetId);
      if (!set) throw new Error("Native material texture set is not resident");
      const graph = nativeSurfaceMaterialGraph(source.graph, source.material.is_unlit);
      const groups = nativeSurfaceBindingGroups([], {
        compact: true,
        productGeometry: this.productGeometry,
        reactive: true,
        finalPixel: true,
        unlit: source.material.is_unlit,
        physicalSun: this.physicalSun && !source.material.is_unlit
      });
      const providers = groups.reduce((sum, group) => sum + group.filter((entry) => entry.texture).length, 0);
      const productTextures = graph.productReads?.some((read) => read.field.constant === undefined) ? 1 : 0;
      return {
        set,
        graph,
        limit: Math.min(
          16,
          this.graphics.device.limits.maxSampledTexturesPerShaderStage -
            providers -
            productTextures -
            nativeMaterialVirtualTextures(graph, this.texturePublications).length
        )
      };
    });
    const profiles = planNativeMaterialPhysicalBanks(
      resolved.map((entry, index) => ({
        banks: nativeMaterialRequiredBanks(
          entry.graph,
          entry.set,
          this.materialSources[index]!.textureRefs,
          this.texturePublications
        ),
        limit: entry.limit
      }))
    );
    const coverageProfiles = planNativeMaterialPhysicalBanks(
      resolved.map((entry, index) => {
        const source = this.materialSources[index]!;
        const graph =
          source.material.transparency_mode === TransparencyMode.AlphaTested
            ? nativeMaterialCoverageProgram(source.graph)
            : undefined;
        return {
          banks: graph
            ? nativeMaterialRequiredBanks(graph, entry.set, source.textureRefs, this.texturePublications)
            : [],
          limit: Math.min(
            16,
            this.graphics.device.limits.maxSampledTexturesPerShaderStage -
              (graph?.productReads?.some((read) => read.field.constant === undefined) ? 1 : 0)
          )
        };
      })
    );
    for (let sourceIndex = 0; sourceIndex < this.materialSources.length; sourceIndex++) {
      const source = this.materialSources[sourceIndex]!;
      const set = bindingSets.find((set) => set.id === source.textureBindingSetId);
      if (set === undefined) {
        throw new Error("Native material texture set is not resident");
      }
      const bound = this.obtainMaterialBindings(
        sourceIndex,
        source,
        set,
        profiles[sourceIndex],
        coverageProfiles[sourceIndex]
      );
      const program = bound.program;
      const standard = standardAppearanceParameters(source.material);
      const parametersFor = (target: typeof program): Record<string, readonly number[]> => {
        const parameters: Record<string, readonly number[]> = {};
        for (const name of Object.keys(target.parameterSlots)) {
          const authored = source.material.appearance_inputs.get(name);
          const value = standard.get(name);
          if (authored !== undefined) parameters[name] = Array.from(authored);
          else if (value !== undefined) parameters[name] = [value];
        }
        return parameters;
      };
      const inputsFor = (target: typeof program): Float32Array<ArrayBuffer> => {
        const dynamic: Record<string, readonly number[]> = {};
        for (const input of target.inputs) {
          if (input.domain === "dynamic" || input.domain === "nonlocal") {
            const value = source.material.appearance_inputs.get(input.name);
            if (value === undefined)
              throw new RangeError(`Native material input '${input.name}' has no authored value`);
            dynamic[input.name] = Array.from(value);
          }
        }
        return nativeMaterialDynamicInputs(target, dynamic);
      };
      const parameters = parametersFor(program);
      const inputs = inputsFor(program);
      const constants = nativeMaterialParameters(program, parameters);
      const coverageParameters = bound.coverage ? parametersFor(bound.coverage.program) : undefined;
      const coverageInputs = bound.coverage ? inputsFor(bound.coverage.program) : undefined;
      const coverageConstants = bound.coverage
        ? nativeMaterialParameters(bound.coverage.program, coverageParameters)
        : new Float32Array(0);
      const mainLength = constants.length + 2 + inputs.length;
      const diffuseParameters = bound.diffuse
        ? nativeMaterialParameters(bound.diffuse.program, parametersFor(bound.diffuse.program))
        : new Float32Array(0);
      const diffuseInputs = bound.diffuse ? inputsFor(bound.diffuse.program) : new Float32Array(0);
      const diffuseData = bound.diffuse
        ? new Float32Array(diffuseParameters.length + 2 + diffuseInputs.length)
        : new Float32Array(0);
      if (bound.diffuse !== undefined) {
        diffuseData.set(diffuseParameters);
        diffuseData.set(diffuseInputs, diffuseParameters.length + 2);
        queryMaterials.push(
          Object.freeze({
            materialSlot: source.materialSlot,
            binding: bound.diffuse,
            constants: diffuseData,
            unlit: source.material.is_unlit,
            viewDependent: bound.diffuse.program.inputs.some(
              (input) =>
                input.domain === "view" ||
                input.name === "cameraPosition" ||
                input.name === "viewDirection" ||
                input.name === "viewPosition" ||
                input.name === "viewNormal"
            )
          })
        );
      }
      const queryOffset = mainLength + coverageConstants.length + (coverageInputs?.length ?? 0);
      const data = new Float32Array(queryOffset + diffuseData.length);
      data.set(constants);
      data[constants.length] = Math.max(0, Math.min(1, source.material.alpha_cutoff));
      data[constants.length + 1] =
        Number(source.material.transparency_mode === TransparencyMode.AlphaTested) |
        (Number(source.material.texture_emissive !== undefined) << 1);
      data.set(inputs, constants.length + 2);
      data.set(coverageConstants, mainLength);
      if (coverageInputs) data.set(coverageInputs, mainLength + coverageConstants.length);
      data.set(diffuseData, queryOffset);
      if (!data.every(Number.isFinite)) {
        throw new RangeError("Native instance publication requires finite material data");
      }
      values.push(data);
      bindings.push(bound);
      unlit.push(source.material.is_unlit);
      const oldIndex =
        previous?.sources[sourceIndex]?.materialSlot === source.materialSlot
          ? sourceIndex
          : (previous?.sources.findIndex((entry) => entry.materialSlot === source.materialSlot) ?? -1);
      const old = oldIndex < 0 ? undefined : previous!.sources[oldIndex];
      const unchanged =
        old !== undefined &&
        previous!.bindings[oldIndex] === bound &&
        previous!.values[oldIndex]!.length === data.length &&
        previous!.values[oldIndex]!.every((value, index) => Object.is(value, data[index]));
      const valueRevision = unchanged ? old!.valueRevision! : (old?.valueRevision ?? 0) + 1;
      if (valueRevision > 0xffffffff) {
        throw new RangeError("Native material revision exhausted; republish the scene");
      }
      sources.push({
        materialSlot: source.materialSlot,
        program,
        parameters,
        inputs,
        valueRevision,
        ...(bound.coverage
          ? {
              coverage: {
                program: bound.coverage.program,
                layoutEntries: bound.coverage.layoutEntries,
                materialEntries: bound.coverage.entries,
                parameters: coverageParameters,
                inputs: coverageInputs
              }
            }
          : {}),
        raster: {
          alphaCutoff: data[constants.length]!,
          alphaMask: source.material.transparency_mode === TransparencyMode.AlphaTested,
          hasEmissiveTexture: source.material.texture_emissive !== undefined
        }
      });
    }
    const reflections =
      this.reflections === "off"
        ? "off"
        : this.materialSources.some(
              (source) => !source.material.is_unlit && !appearanceCoatIsAbsent(source.graph)
            )
          ? "base-coat"
          : "base";
    if (
      previous !== undefined &&
      previous.queryProjection === this.queryProjection &&
      previous.reflections === reflections &&
      previous.bindings.length === bindings.length &&
      // obtainMaterialBindings preserves identity only after exact resource and
      // route checks. Stable frames need neither physical-set deduplication nor
      // native code/key reconstruction; every numeric input was validated above.
      bindings.every((bound, index) => bound === previous.bindings[index]) &&
      unlit.every((value, index) => value === previous.unlit[index]) &&
      values.every(
        (data, index) =>
          previous.values[index]!.length === data.length &&
          previous.values[index]!.every((value, word) => Object.is(value, data[word]))
      )
    ) {
      return previous;
    }
    const physicalSets: (readonly GPUBindGroupEntry[])[] = [];
    const routedSources = sources.map((source, index) => {
      const bound = bindings[index]!;
      // Resource equality is exact object/offset/size equality, never a hash.
      let bindingSet = physicalSets.findIndex(
        (entries) =>
          entries.length === bound.entries.length &&
          entries.every(
            (entry, word) =>
              entry.binding === bound.entries[word]!.binding &&
              entry.resource === bound.entries[word]!.resource
          )
      );
      if (bindingSet < 0) {
        bindingSet = physicalSets.length;
        physicalSets.push(bound.entries);
      }
      return { ...source, bindingSet };
    });
    const binKeys = new Set(
      routedSources.map(
        (source, index) =>
          `${source.program.key}/${source.bindingSet}/${this.materialSources[index]!.material.is_unlit}`
      )
    );
    const complete = routedSources.map((source, index) => ({
      ...source,
      ...nativeSurfacePublicationDescriptors(
        source.program,
        bindings[index]!.layoutEntries,
        {
          compact: binKeys.size > 1,
          reflections,
          productGeometry: this.productGeometry,
          unlit: this.materialSources[index]!.material.is_unlit,
          reactive: true,
          finalPixel: true,
          surfaceCacheGi: this.queryProjection,
          localLights: this.localLights,
          physicalSun: this.physicalSun && !this.materialSources[index]!.material.is_unlit,
          costSlice: this.graphics.diagnosticExperiment.nativeCostSlice
        },
        this.graphics.device.limits
      )
    }));
    const publication = new GpuNativeMaterialPublication(
      this.graphics.device,
      this.graphics.appearance_programs,
      complete,
      this.graphics.resource_accounting
    );
    const routes = publication.bins.map((bin, index) => {
      const sourceIndex = publication.entries.findIndex((entry) => entry.executionBin === index);
      return {
        ...bin,
        materialEntries: bindings[sourceIndex]!.entries,
        frameInputs: new Float32Array(Math.max(1, complete[sourceIndex]!.program.inputCount) * 4),
        unlit: this.materialSources[sourceIndex]!.material.is_unlit
      };
    });
    return {
      revision: this.nextRevision++,
      queryProjection: this.queryProjection,
      queryMaterials: Object.freeze(queryMaterials),
      reflections,
      publication,
      sources: complete,
      bindings,
      values,
      unlit,
      routes,
      hasLit: routes.some((route) => !route.unlit),
      hasMask: this.materialSources.some(
        (source) => source.material.transparency_mode === TransparencyMode.AlphaTested
      ),
      viewDependentCoverage: complete.some(
        (source) =>
          source.raster?.alphaMask &&
          source.coverage?.program.inputs.some(
            (input) =>
              input.domain === "view" ||
              ["cameraPosition", "viewDirection", "viewPosition", "viewNormal"].includes(input.name)
          )
      ),
      ready: false
    };
  }

  private obtainMaterialBindings(
    index: number,
    source: NativeSceneMaterialSource,
    set: TextureBindingSet,
    physicalProfile?: NativeMaterialPhysicalBankProfile,
    coverageProfile?: NativeMaterialPhysicalBankProfile
  ): NativeMaterialBindings {
    // Compiled graph/Product contents are immutable until Scene resync. The
    // mutable residency inputs below are compared by exact values and physical
    // object identity, never a hash or a frame number. No GPU resource is owned
    // by this CPU memo; replacement/loss still belongs to the existing owners.
    const mask = source.material.transparency_mode === TransparencyMode.AlphaTested;
    const identity: unknown[] = [
      source.graph,
      mask,
      source.material.is_unlit,
      set.id,
      set.generation,
      this.products,
      this.queryProjection,
      ...set.textureBanks,
      ...(physicalProfile?.banks.flatMap((bank) => [bank.segment, bank.view]) ?? []),
      "coverage-profile",
      ...(coverageProfile?.banks.flatMap((bank) => [bank.segment, bank.view]) ?? [])
    ];
    for (const sample of source.graph.samples) {
      const texture = sample.binding.texture;
      const mipRange = this.mipRanges.get(texture);
      const publication = this.texturePublications.get(texture);
      identity.push(
        source.textureRefs.get(texture),
        mipRange?.[0],
        mipRange?.[1],
        publication?.slot,
        publication?.generation,
        publication?.currentRevision ?? publication?.revision,
        publication?.currentMinimumMip,
        publication?.virtual,
        texture.image_source?.directory.width,
        texture.image_source?.directory.height
      );
    }
    const previous = this.materialBindings[index];
    if (
      previous !== undefined &&
      previous.identity.length === identity.length &&
      previous.identity.every((value, word) => Object.is(value, identity[word]))
    ) {
      return previous.bindings;
    }
    const bindingSource = {
      graph: source.graph,
      program: lowerNativeMaterial(source.graph),
      bindingSet: set,
      textureRoutingRefs: source.textureRefs,
      textureMipRanges: this.mipRanges,
      texturePublications: this.texturePublications,
      ...(this.products ? { packedProducts: this.products } : {}),
      obtainSampler: (descriptor: GPUSamplerDescriptor) => this.graphics.samplers.obtain(descriptor)
    };
    const shadingGraph = nativeSurfaceMaterialGraph(source.graph, source.material.is_unlit);
    const bound = createNativeMaterialBindings({
      ...bindingSource,
      graph: shadingGraph,
      program: lowerNativeMaterial(shadingGraph),
      physicalProfile
    });
    const coverage = mask
      ? createNativeCoverageBindings({ ...bindingSource, physicalProfile: coverageProfile })
      : undefined;
    const diffuse = this.queryProjection ? createNativeDiffuseBindings(bindingSource) : undefined;
    const bindings = Object.freeze({
      ...bound,
      ...(diffuse
        ? {
            diffuse: Object.freeze({
              ...diffuse,
              program: Object.freeze({
                ...diffuse.program,
                instanceInputs: true,
                key: `${diffuse.program.key}/instance-inputs`
              })
            })
          }
        : {}),
      ...(coverage
        ? {
            coverage: Object.freeze({
              ...coverage,
              program: Object.freeze({
                ...coverage.program,
                instanceInputs: true,
                key: `${coverage.program.key}/instance-inputs`
              })
            })
          }
        : {}),
      program: Object.freeze({
        ...bound.program,
        instanceInputs: true,
        key: `${bound.program.key}/instance-inputs`
      })
    });
    this.materialBindings[index] = { identity, bindings };
    return bindings;
  }

  private async prepareRasterPrograms(snapshot: Snapshot): Promise<void> {
    await this.prepareRasterProfile(snapshot);
  }

  async prepareShadowPipelines(pageCapacity = 64): Promise<void> {
    const snapshot = this.candidate ?? this.active;
    if (!snapshot || this.stopped) {
      throw new Error("Native shadow preparation requires a live scene");
    }
    await prepareVsmGeometryProfile(this.graphics, snapshot.publication, this.productGeometry, pageCapacity);
  }

  /** Explicit retry after reporting a candidate error; the committed publication
   * was never replaced. Rebuild failed leases through their normal owners. */
  retryPreparation(): void {
    if (this.prepared || this.stopped) {
      throw new Error("Native retry requires a live frame boundary");
    }
    if (this.error === undefined) {
      return;
    }
    this.candidate?.publication.abort();
    this.candidate = null;
    this.error = undefined;
    this.dirty = true;
  }

  private async prepareRasterProfile(snapshot: Snapshot): Promise<void> {
    const jobs: Promise<GPURenderPipeline>[] = [];
    for (const rasterClass of snapshot.publication.rasterClasses) {
      const shader = nativeVisibilityShader(rasterClass.program, rasterClass.layoutEntries, {
        partitioned: true,
        productGeometry: this.productGeometry
      });
      for (const cullMode of ["back", "none"] as const) {
        jobs.push(
          this.graphics.render_pipelines.prepare(nativeVisibilityPipelineDescriptor(shader, cullMode))
        );
      }
    }
    await Promise.all(jobs);
  }

  release(command: GPUCommandContext): void {
    if (command.closed || command.device !== this.graphics.device) {
      throw new Error("Native scene retirement requires its open transaction");
    }
    command.onFinished.addOne(() => {
      this.stopped = true;
      void command.gpuDone.then(
        () => {
          this.retirementComplete = true;
          if (this.queryReferences === 0 && !this.queryPoisoned) {
            this.destroy();
          }
        },
        () => {
          this.queryPoisoned = true;
        }
      );
    });
  }

  evidence(): Readonly<{
    allocatedBytes: number;
    residentBytes: number;
    retiringBytes: number;
    stagingBytes: number;
  }> {
    const residentBytes =
      (this.active?.publication.allocatedBytes ?? 0) + (this.products?.physicalBytes ?? 0);
    const stagingBytes = this.candidate?.publication.allocatedBytes ?? 0;
    let retiringBytes = [...this.retiring].reduce(
      (bytes, snapshot) => bytes + snapshot.publication.allocatedBytes,
      0
    );
    // A raster retirement fence may complete before the last query consumer.
    // Such snapshots have left `retiring` but still own physical GPU buffers.
    for (const snapshot of this.querySnapshots.keys()) {
      if (snapshot !== this.active && snapshot !== this.candidate && !this.retiring.has(snapshot)) {
        retiringBytes += snapshot.publication.allocatedBytes;
      }
    }
    return {
      allocatedBytes: residentBytes + stagingBytes + retiringBytes,
      residentBytes,
      stagingBytes,
      retiringBytes
    };
  }

  onDestroyed(callback: () => void): void {
    this.listeners.add(callback);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.detachMutations.forEach((detach) => detach());
    this.detachMutations.length = 0;
    this.stopped = true;
    this.active?.publication.destroy();
    this.candidate?.publication.destroy();
    this.retiring.forEach((snapshot) => snapshot.publication.destroy());
    this.querySnapshots.forEach((_references, snapshot) => snapshot.publication.destroy());
    this.querySnapshots.clear();
    this.products?.destroy();
    this.active = null;
    this.candidate = null;
    this.prepared = null;
    this.retiring.clear();
    this.materialBindings.length = 0;
    this.listeners.forEach((callback) => callback());
    this.listeners.clear();
  }
}

export function nativeCoverageChanged(
  previous: NativeMaterialPublicationSource | undefined,
  next: NativeMaterialPublicationSource
): boolean {
  if (previous?.raster?.alphaMask !== next.raster?.alphaMask) {
    return true;
  }
  if (!next.raster?.alphaMask) {
    return false;
  }
  const a = previous?.coverage;
  const b = next.coverage;
  if (
    !a ||
    !b ||
    previous?.raster?.alphaCutoff !== next.raster.alphaCutoff ||
    a.program.key !== b.program.key ||
    a.program.resourceRevision !== b.program.resourceRevision ||
    a.materialEntries.length !== b.materialEntries.length ||
    a.materialEntries.some(
      (entry, index) =>
        entry.binding !== b.materialEntries[index]!.binding ||
        entry.resource !== b.materialEntries[index]!.resource
    )
  ) {
    return true;
  }
  const oldValues = nativeMaterialParameters(a.program, a.parameters);
  const newValues = nativeMaterialParameters(b.program, b.parameters);
  const oldInputs = a.inputs;
  const newInputs = b.inputs;
  return (
    oldValues.length !== newValues.length ||
    oldValues.some((value, index) => !Object.is(value, newValues[index])) ||
    oldInputs?.length !== newInputs?.length ||
    (oldInputs?.some((value, index) => !Object.is(value, newInputs![index])) ?? false)
  );
}
