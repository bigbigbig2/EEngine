import { sameAlphaHash } from "../material/AlphaHash.js";
import { nativeTransparencyDescriptor } from "../shaders/native_transparency.js";
import type { AmbientOcclusionConsumer } from "../render/ao/AmbientOcclusionSettings.js";
import type { VsmFilterMode } from "./GpuVsmFilterAbi.js";
import type { SssrProfile } from "../render/reflections/SssrAbi.js";
import { prepareVsmGeometryProfile } from "../render/vsm/VsmGeometryRaster.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { CompiledAppearanceGraph } from "../material/AppearanceGraphCompiler.js";
import { appearanceCoatIsAbsent } from "../material/AppearanceGraphCompiler.js";
import { standardAppearanceParameters } from "../material/AppearanceRuntimeInputs.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import { observeNativeMaterial } from "../material/NativeMaterialMutation.js";
import { DrawSide, TransparencyMode } from "../material/enums.js";
import { materialCoverageMode } from "../material/CanonicalMaterial.js";
import { NATIVE_MATERIAL_HASHED_ALPHA_FLAG } from "./NativePublicationAbi.js";
import {
  lowerNativeMaterial,
  nativeMaterialDynamicInputs,
  nativeMaterialParameters
} from "../shaders/native_material.js";
import {
  nativeSurfaceMaterialGraph,
  nativeSurfaceBindingGroups,
  nativeSurfacePublicationDescriptors,
  type NativeSurfaceShaderProfile,
  type NativeSurfaceCostSlice
} from "../shaders/native_surface.js";
import { prepareNativePacketPipelines } from "./NativePacketPipelines.js";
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
import { createNativeGiBindings } from "./NativeGiMaterial.js";

export interface NativeSceneGiLease {
  readonly valid: boolean;
  readonly revision: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly materials: readonly NativeSceneGiMaterial[];
  isCurrent(command: GPUCommandContext): boolean;
  release(): void;
  releaseAfter(completion: PromiseLike<void>): Promise<void>;
}

export interface NativeSceneMaterialSource {
  readonly materialSlot: number;
  readonly material: StandardMaterial;
  readonly textureBindingSetId: number;
  readonly graph: CompiledAppearanceGraph;
  readonly textureRefs: ReadonlyMap<Texture, number>;
}

interface Snapshot {
  readonly bootstrap: boolean;
  readonly surfaceDiagnostic: boolean;
  readonly clouds: boolean;
  readonly localLights: boolean;
  readonly reflections: SssrProfile;
  readonly vsmFilter: VsmFilterMode;
  readonly ambientOcclusion: AmbientOcclusionConsumer;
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
  readonly hasOpaqueLit: boolean;
  readonly usesVirtualTextures: boolean;
  readonly surfelGiEnabled: boolean;
  readonly surfaceGiEnabled: boolean;
  readonly giMaterials: readonly NativeSceneGiMaterial[];
  readonly surfaceGiMaterials: readonly NativeSceneGiMaterial[];
  ready: boolean;
}

export interface NativeSceneGiMaterial {
  readonly materialSlot: number;
  readonly binding: NativeMaterialBindings;
  /** Exact native GI projection constants, including physical texture routes. */
  readonly constants: Float32Array<ArrayBuffer>;
  readonly unlit: boolean;
  readonly viewDependent: boolean;
  readonly alphaCutoff?: number;
  readonly alphaHash?: import("../material/AlphaHash.js").AlphaHashProfile;
}

interface MaterialBindingSnapshot {
  readonly identity: readonly unknown[];
  readonly bindings: NativeMaterialBindings;
}

/** One immutable native scene revision and its exact resident resources. Query
 * consumers release after their final successful GPU fence. A rejected fence
 * quarantines the snapshot until device/owner teardown. */
interface NativeSceneResourceLease {
  readonly valid: boolean;
  /** Current frame publication identity, separate from retained resource life. */
  isCurrent(command: GPUCommandContext): boolean;
  readonly revision: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly sources: readonly NativeMaterialPublicationSource[];
  readonly bindings: readonly NativeMaterialBindings[];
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
  private surfaceDiagnostic = false;
  setSurfaceDiagnostic(enabled: boolean): void {
    if (this.prepared !== null || this.stopped)
      throw new Error("Surface diagnostics require a live frame boundary");
    if (enabled !== this.surfaceDiagnostic) {
      this.surfaceDiagnostic = enabled;
      this.dirty = true;
    }
  }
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
  private clouds = false;
  setCloudProfile(enabled: boolean): void {
    if (enabled !== this.clouds) {
      this.clouds = enabled;
      this.dirty = true;
    }
  }
  setLocalLights(enabled: boolean): void {
    if (enabled !== this.localLights) {
      this.localLights = enabled;
      this.dirty = true;
    }
  }
  private active: Snapshot | null = null;
  private candidate: Snapshot | null = null;
  private upgrade: Snapshot | null = null;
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
  private readonly materialProfiles: readonly Readonly<{
    sides: number;
    unlit: boolean;
    masked: boolean;
    transparent: boolean;
    emissive: boolean;
  }>[];
  private readonly materialBindings: (MaterialBindingSnapshot | undefined)[] = [];
  private descriptors = new Map<
    string,
    Map<string, ReturnType<typeof nativeSurfacePublicationDescriptors>>
  >();
  private bindingBuilds = 0;
  private bindingReuses = 0;
  private descriptorBuilds = 0;
  private descriptorReuses = 0;
  preparationEvidence() {
    return {
      bindingBuilds: this.bindingBuilds,
      bindingReuses: this.bindingReuses,
      descriptorBuilds: this.descriptorBuilds,
      descriptorReuses: this.descriptorReuses
    };
  }
  private nextRevision = 1;
  private dirty = true;
  private reflections: SssrProfile = "off";
  private vsmFilter: VsmFilterMode = "stable-pcf";
  private ambientOcclusion: AmbientOcclusionConsumer = "scalar";
  private readonly detachMutations: (() => void)[] = [];
  private queryReferences = 0;
  private readonly querySnapshots = new Map<Snapshot, number>();
  private queryPoisoned = false;
  private retirementComplete = false;
  private destroyed = false;
  private surfelGiEnabled = false;
  private surfaceGiEnabled = false;
  private upgrading = false;
  private upgradeError: unknown;
  private readonly budgetedPreparation: boolean;
  private refresh: Promise<void> | undefined;
  private refreshingSnapshot: Snapshot | undefined;

  constructor(
    private readonly graphics: GraphicsContext,
    private readonly materialSources: readonly NativeSceneMaterialSource[],
    private readonly bindingSets: () => readonly TextureBindingSet[],
    private readonly mipRanges: ReadonlyMap<Texture, readonly [number, number]>,
    private readonly texturePublications: ReadonlyMap<Texture, TextureSurfacePublication>,
    command: GPUCommandContext,
    private readonly physicalSun: boolean,
    initialReflectionProfile: SssrProfile = "off",
    surfelGi = false,
    private localLights = true,
    initialVsmFilter: VsmFilterMode = "stable-pcf",
    initialAmbientOcclusion: AmbientOcclusionConsumer = "scalar",
    initialClouds = false,
    previous?: GpuNativeMaterialScene,
    bootstrapFirstFrame = false
  ) {
    this.budgetedPreparation = bootstrapFirstFrame || previous?.budgetedPreparation === true;
    if (command.closed || command.device !== graphics.device) {
      throw new Error("Native scene publication requires its open upload transaction");
    }
    this.materialProfiles = materialSources.map(({ material }) =>
      Object.freeze({
        sides: material.draw_side === DrawSide.Double ? 2 : 1,
        unlit: material.is_unlit,
        masked: material.transparency_mode === TransparencyMode.AlphaTested,
        transparent: materialCoverageMode(material) === "transparent",
        emissive: material.texture_emissive !== undefined
      })
    );
    this.clouds = initialClouds;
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
    // Carry immutable CPU work by authored material identity. Resource identity
    // is still checked by obtainMaterialBindings; GPU publications and fences
    // remain owned by this candidate alone. No reference to the old owner lives on.
    if (previous && previous.graphics.device === graphics.device) {
      const bindings = new Map(
        previous.materialSources.map(
          (source, index) => [source.material, previous.materialBindings[index]] as const
        )
      );
      for (let index = 0; index < materialSources.length; index++) {
        this.materialBindings[index] = bindings.get(materialSources[index]!.material);
      }
      this.descriptors = previous.descriptors;
    }
    try {
      const changed = () => {
        this.dirty = true;
      };
      for (const source of materialSources)
        this.detachMutations.push(observeNativeMaterial(source.material, changed));
      const residency = graphics.texture_residency;
      // A texture-free native publication has no dependency on unrelated model
      // texture-directory generations. Resnapshotting it on every arrival
      // blocks committed frames while the next world is being prepared.
      if (
        residency?.onPublicationChanged &&
        materialSources.some(
          (source) =>
            source.textureRefs.size > 0 ||
            source.graph.samples.length > 0 ||
            source.graph.productReads?.some((read) => read.field.constant === undefined)
        )
      )
        this.detachMutations.push(residency.onPublicationChanged.subscribe(changed));
      this.reflections = initialReflectionProfile;
      this.vsmFilter = initialVsmFilter;
      this.ambientOcclusion = initialAmbientOcclusion;
      this.surfelGiEnabled = surfelGi;
      let initial: Snapshot | undefined;
      this.dirty = false;
      this.ready = (async () => {
        initial = await this.buildSnapshot(bootstrapFirstFrame);
        if (this.stopped) {
          initial.publication.abort();
          throw new Error("Native scene publication stopped during preparation");
        }
        this.candidate = initial;
        await Promise.all([initial.publication.ready, this.prepareRasterPrograms(initial)]);
        if (this.stopped) throw new Error("Native scene publication stopped during pipeline preparation");
        initial.ready = true;
      })();
      void this.ready.catch(() => undefined);
      command.onBeforeFinish.addOne(() => {
        if (!initial?.ready || this.stopped) {
          throw new Error("Native scene programs must be ready before upload submission");
        }
      });
      command.onFinished.addOne(() => {
        if (!initial) throw new Error("Native material preparation did not finish");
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

  get usesVirtualTextures(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.usesVirtualTextures ?? false;
  }

  private retainResources(command?: GPUCommandContext): NativeSceneResourceLease {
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
      textures = this.graphics.texture_residency.retainQuery(this.texturePublications);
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

  /** Lightweight diffuse projection over the exact retained material/texture
   * publication. No normal/coat or full Surface query evaluation. */
  retainGi(command: GPUCommandContext, surface = false): NativeSceneGiLease {
    const lease = this.retainResources(command);
    try {
      const snapshot = this.prepared ?? this.active!;
      if (!(surface ? snapshot.surfaceGiEnabled : snapshot.surfelGiEnabled)) {
        throw new Error("GI material demand is not published");
      }
      // Never resample authored state here: it may have changed after this
      // command selected its immutable native publication.
      const materials = surface ? snapshot.surfaceGiMaterials : snapshot.giMaterials;
      return Object.freeze({
        get valid() {
          return lease.valid;
        },
        revision: lease.revision,
        publication: lease.publication,
        materials,
        isCurrent: (current: GPUCommandContext) => lease.isCurrent(current),
        release: () => lease.release(),
        releaseAfter: (completion: PromiseLike<void>) => lease.releaseAfter(completion)
      });
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  get viewDependentCoverage(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.viewDependentCoverage ?? false;
  }

  /** Lighting demand follows the same candidate/commit owner as native code. */
  get hasTransparency(): boolean {
    return ((this.prepared ?? this.candidate ?? this.active)?.publication.transparentRoutes.length ?? 0) > 0;
  }

  get hasOpaqueLit(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.hasOpaqueLit ?? false;
  }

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

  setAmbientOcclusionProfile(profile: AmbientOcclusionConsumer): void {
    if (this.prepared !== null || this.stopped) {
      throw new Error("AO consumer profile changes require a live frame boundary");
    }
    if (this.ambientOcclusion !== profile) {
      this.ambientOcclusion = profile;
      this.dirty = true;
    }
  }
  get ambientOcclusionProfile(): AmbientOcclusionConsumer {
    return (this.prepared ?? this.candidate ?? this.active)?.ambientOcclusion ?? "off";
  }

  setVsmFilterProfile(mode: VsmFilterMode): void {
    if (this.prepared !== null || this.stopped) {
      throw new Error("VSM shader profile changes require a live frame boundary");
    }
    if (this.vsmFilter !== mode) {
      this.vsmFilter = mode;
      this.dirty = true;
    }
  }

  /** GI shader demand and its lightweight projection share the existing native
   * candidate/commit boundary. Disabled scenes build no GI projection. */
  setSurfelGiEnabled(enabled: boolean): void {
    if (this.prepared !== null || this.stopped) {
      throw new Error("Query material demand changes require a live frame boundary");
    }
    if (this.surfelGiEnabled !== enabled) {
      this.surfelGiEnabled = enabled;
      this.dirty = true;
    }
  }

  /** Staged V3 demand; does not enable a second production lighting path. */
  setSurfaceGiEnabled(enabled: boolean): void {
    if (this.prepared !== null || this.stopped) {
      throw new Error("Surface GI projection changes require a live frame boundary");
    }
    if (this.surfaceGiEnabled !== enabled) {
      this.surfaceGiEnabled = enabled;
      this.dirty = true;
    }
  }

  get reflectionProfile(): SssrProfile {
    return (this.prepared ?? this.candidate ?? this.active)?.reflections ?? "off";
  }

  get bootstrapShading(): boolean {
    return (this.prepared ?? this.candidate ?? this.active)?.bootstrap ?? false;
  }

  get committedBootstrapShading(): boolean {
    return this.active?.bootstrap ?? false;
  }

  get fullUpgradeError(): unknown {
    return this.upgradeError;
  }

  /** No GPU work/control readback. A not-yet-ready candidate defers the entire tick. */
  canPrepareFrame(allowFullUpgrade = true): boolean {
    if (this.error !== undefined) {
      throw this.error;
    }
    if (!this.resident || this.stopped || this.prepared !== null) {
      throw new Error("Native scene is unavailable or already prepared");
    }
    if (this.active!.bootstrap) {
      if (this.dirty && this.candidate !== null) {
        this.candidate.publication.abort();
        this.candidate = null;
      }
      if (this.upgrade?.ready) {
        if (this.dirty) {
          this.upgrade.publication.abort();
          this.upgrade = null;
        } else if (allowFullUpgrade) {
          this.candidate = this.upgrade;
          this.upgrade = null;
        }
      }
      if (this.candidate !== null) return true;
      if (this.surfaceDiagnostic || this.surfelGiEnabled || this.surfaceGiEnabled) {
        if (this.upgradeError !== undefined) throw this.upgradeError;
        return false;
      }
      return true;
    }
    if (this.refresh) {
      return true;
    }
    if (!this.dirty) return (this.candidate ?? this.active!).ready;
    if (this.budgetedPreparation) {
      if (!this.refresh) {
        this.refresh = this.refreshSnapshot().finally(() => {
          this.refresh = undefined;
        });
      }
      return true;
    }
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

  get fullUpgradePublication(): GpuNativeMaterialPublication | undefined {
    return this.upgrade?.ready ? this.upgrade.publication : undefined;
  }

  get fullUpgradeRevision(): number | undefined {
    return this.upgrade?.ready ? this.upgrade.revision : undefined;
  }

  private async refreshSnapshot(): Promise<void> {
    let snapshot: Snapshot | undefined;
    this.dirty = false;
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (this.stopped || this.dirty) {
        return;
      }
      const previous = this.candidate ?? this.active!;
      snapshot = await this.buildSnapshot(false, previous);
      if (!snapshot || snapshot === previous) {
        return;
      }
      if (this.stopped || this.dirty) {
        return;
      }
      this.refreshingSnapshot = snapshot;
      await Promise.all([snapshot.publication.ready, this.prepareRasterPrograms(snapshot)]);
      if (this.stopped || this.dirty) {
        return;
      }
      this.candidate?.publication.abort();
      snapshot.ready = true;
      this.candidate = snapshot;
    } catch (error) {
      if (!this.stopped && !this.dirty) {
        this.error = error ?? new Error("Native Surface refresh failed");
      }
    } finally {
      if (this.refreshingSnapshot === snapshot) {
        this.refreshingSnapshot = undefined;
      }
      if (snapshot && !snapshot.ready) {
        snapshot.publication.abort();
      }
    }
  }

  /** Admit the complete native surface after the bootstrap frame has committed.
   * Lowering yields by CPU time; PSO preparation is asynchronous. Frames keep
   * drawing the committed bootstrap publication until the replacement is
   * completely ready. */
  beginFullUpgrade(): Promise<void> | undefined {
    if (
      !this.active?.bootstrap ||
      this.candidate ||
      this.upgrade ||
      this.upgrading ||
      this.stopped ||
      this.upgradeError !== undefined
    ) {
      return;
    }
    this.upgrading = true;
    this.dirty = false;
    return this.prepareFullSnapshot(this.active).finally(() => {
      this.upgrading = false;
    });
  }

  private async prepareFullSnapshot(previous: Snapshot): Promise<void> {
    let snapshot: Snapshot | undefined;
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (this.stopped || this.dirty) return;
      snapshot = await this.buildSnapshot(false, previous);
      if (!snapshot || this.stopped || this.dirty) return;
      this.upgrade = snapshot;
      await Promise.all([snapshot.publication.ready, this.prepareRasterPrograms(snapshot)]);
      if (this.stopped || this.dirty) return;
      snapshot.ready = true;
    } catch (error) {
      if (!this.stopped && !this.dirty) {
        this.upgradeError = error ?? new Error("Native Surface upgrade failed");
      }
    } finally {
      if (snapshot && !snapshot.ready) {
        if (this.upgrade === snapshot) this.upgrade = null;
        snapshot.publication.abort();
      }
    }
  }

  private buildSnapshot(bootstrap: boolean): Promise<Snapshot>;
  private buildSnapshot(bootstrap: boolean, previous: Snapshot): Promise<Snapshot | undefined>;
  private async buildSnapshot(bootstrap: boolean, previous?: Snapshot): Promise<Snapshot | undefined> {
    const iterator = this.snapshotSteps(previous, bootstrap);
    let sliceAt = performance.now();
    for (;;) {
      if (this.stopped) {
        throw new Error("Native scene publication stopped during preparation");
      }
      if (previous && this.dirty) return;
      const step = iterator.next();
      if (step.done) return step.value;
      if (performance.now() - sliceAt >= 6) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        sliceAt = performance.now();
      }
    }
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
    const iterator = this.snapshotSteps(previous);
    for (;;) {
      const step = iterator.next();
      if (step.done) return step.value;
    }
  }

  private *snapshotSteps(previous?: Snapshot, bootstrap = false): Generator<void, Snapshot> {
    const bindings: NativeMaterialBindings[] = [];
    const unlit: boolean[] = [];
    const sources: Omit<NativeMaterialPublicationSource, "bindingSet" | "descriptor">[] = [];
    const values: Float32Array<ArrayBuffer>[] = [];
    const giMaterials: NativeSceneGiMaterial[] = [];
    const surfaceGiMaterials: NativeSceneGiMaterial[] = [];
    const bindingSets = this.bindingSets();
    const resolved = this.materialSources.map((source, sourceIndex) => {
      const set = bindingSets.find((set) => set.id === source.textureBindingSetId);
      if (!set) throw new Error("Native material texture set is not resident");
      const graph = nativeSurfaceMaterialGraph(
        source.graph,
        this.materialProfiles[sourceIndex]!.unlit,
        this.materialProfiles[sourceIndex]!.transparent
      );
      const groups = nativeSurfaceBindingGroups([], {
        compact: true,
        reactive: true,
        finalPixel: true,
        unlit: this.materialProfiles[sourceIndex]!.unlit,
        physicalSun: this.physicalSun && !this.materialProfiles[sourceIndex]!.unlit,
        forward: this.materialProfiles[sourceIndex]!.transparent,
        clouds: this.clouds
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
            (this.materialProfiles[sourceIndex]!.transparent && this.physicalSun ? 3 : 0) -
            (this.clouds && this.materialProfiles[sourceIndex]!.transparent ? 4 : 0) -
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
        const graph = this.materialProfiles[index]!.masked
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
    let sliceAt = performance.now();
    for (let sourceIndex = 0; sourceIndex < this.materialSources.length; sourceIndex++) {
      if (sourceIndex !== 0 && performance.now() - sliceAt >= 2) {
        yield;
        sliceAt = performance.now();
      }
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
      const alphaHash =
        source.material.alpha_method === "hashed"
          ? {
              scale: source.material.alpha_hash_scale,
              domain: [...source.material.alpha_hash_domain] as [number, number, number, number],
              maxLod: source.material.alpha_hash_max_lod
            }
          : undefined;
      const parameters = parametersFor(program);
      const inputs = inputsFor(program);
      const constants = nativeMaterialParameters(program, parameters);
      if (this.surfelGiEnabled || this.surfaceGiEnabled) {
        const masked = this.materialProfiles[sourceIndex]!.masked;
        for (const surface of [false, true]) {
          if (!(surface ? this.surfaceGiEnabled : this.surfelGiEnabled)) {
            continue;
          }
          const binding = createNativeGiBindings(
            {
              graph: source.graph,
              program: lowerNativeMaterial(source.graph),
              bindingSet: set,
              textureRoutingRefs: source.textureRefs,
              textureMipRanges: this.mipRanges,
              texturePublications: this.texturePublications,
              alphaMaxLod: alphaHash?.maxLod,
              ...(this.products ? { packedProducts: this.products } : {}),
              obtainSampler: (descriptor) => this.graphics.samplers.obtain(descriptor)
            },
            masked,
            surface
          );
          const numeric = nativeMaterialParameters(binding.program, parametersFor(binding.program));
          const dynamic = inputsFor(binding.program);
          const giConstants = new Float32Array(numeric.length + dynamic.length);
          giConstants.set(numeric);
          giConstants.set(dynamic, numeric.length);
          (surface ? surfaceGiMaterials : giMaterials).push(
            Object.freeze({
              materialSlot: source.materialSlot,
              binding,
              constants: giConstants,
              unlit: this.materialProfiles[sourceIndex]!.unlit,
              viewDependent: binding.program.inputs.some((input) => input.domain === "view"),
              ...(masked ? { alphaCutoff: source.material.alpha_cutoff } : {}),
              ...(alphaHash ? { alphaHash } : {})
            })
          );
        }
      }
      const coverageParameters = bound.coverage ? parametersFor(bound.coverage.program) : undefined;
      const coverageInputs = bound.coverage ? inputsFor(bound.coverage.program) : undefined;
      const coverageConstants = bound.coverage
        ? nativeMaterialParameters(bound.coverage.program, coverageParameters)
        : new Float32Array(0);
      const mainLength = constants.length + 2 + inputs.length;
      const dataLength =
        mainLength + coverageConstants.length + (coverageInputs?.length ?? 0) + (alphaHash ? 5 : 0);
      const data = new Float32Array(dataLength);
      data.set(constants);
      data[constants.length] = Math.max(0, Math.min(1, source.material.alpha_cutoff));
      data[constants.length + 1] =
        Number(this.materialProfiles[sourceIndex]!.masked) |
        (Number(this.materialProfiles[sourceIndex]!.emissive) << 1) |
        (alphaHash ? NATIVE_MATERIAL_HASHED_ALPHA_FLAG : 0);
      data.set(inputs, constants.length + 2);
      data.set(coverageConstants, mainLength);
      if (coverageInputs) data.set(coverageInputs, mainLength + coverageConstants.length);
      if (alphaHash) data.set([alphaHash.scale, ...alphaHash.domain], dataLength - 5);
      if (!data.every(Number.isFinite)) {
        throw new RangeError("Native instance publication requires finite material data");
      }
      values.push(data);
      bindings.push(bound);
      unlit.push(this.materialProfiles[sourceIndex]!.unlit);
      const oldIndex =
        previous?.sources[sourceIndex]?.materialSlot === source.materialSlot
          ? sourceIndex
          : (previous?.sources.findIndex((entry) => entry.materialSlot === source.materialSlot) ?? -1);
      const old = oldIndex < 0 ? undefined : previous!.sources[oldIndex];
      const gi = giMaterials[sourceIndex];
      const previousGi = oldIndex < 0 ? undefined : previous?.giMaterials[oldIndex];
      const giUnchanged =
        gi === undefined
          ? previousGi === undefined
          : previousGi !== undefined &&
            gi.binding.program.key === previousGi.binding.program.key &&
            gi.alphaCutoff === previousGi.alphaCutoff &&
            sameAlphaHash(gi.alphaHash, previousGi.alphaHash) &&
            gi.constants.length === previousGi.constants.length &&
            gi.constants.every((value, i) => Object.is(value, previousGi.constants[i])) &&
            gi.binding.entries.length === previousGi.binding.entries.length &&
            gi.binding.entries.every(
              (entry, i) => entry.resource === previousGi.binding.entries[i]!.resource
            );
      const unchanged =
        old !== undefined &&
        giUnchanged &&
        previous!.bindings[oldIndex] === bound &&
        previous!.values[oldIndex]!.length === data.length &&
        previous!.values[oldIndex]!.every((value, index) => Object.is(value, data[index]));
      const valueRevision = unchanged ? old!.valueRevision! : (old?.valueRevision ?? 0) + 1;
      if (valueRevision > 0xffffffff) {
        throw new RangeError("Native material revision exhausted; republish the scene");
      }
      sources.push({
        materialSlot: source.materialSlot,
        sides: this.materialProfiles[sourceIndex]!.sides,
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
          ...(alphaHash ? { alphaHash } : {}),
          alphaMask: this.materialProfiles[sourceIndex]!.masked,
          hasEmissiveTexture: this.materialProfiles[sourceIndex]!.emissive
        }
      });
    }
    const hasOpaqueLit = this.materialSources.some(
      (_source, sourceIndex) =>
        !this.materialProfiles[sourceIndex]!.unlit && !this.materialProfiles[sourceIndex]!.transparent
    );
    const reflections =
      bootstrap || !hasOpaqueLit || this.reflections === "off"
        ? "off"
        : this.materialSources.some((source, sourceIndex) => {
              if (
                this.materialProfiles[sourceIndex]!.transparent ||
                this.materialProfiles[sourceIndex]!.unlit
              ) {
                return false;
              }
              const standard = standardAppearanceParameters(source.material);
              return !appearanceCoatIsAbsent(
                source.graph,
                (name) => source.material.appearance_inputs.get(name)?.[0] ?? standard.get(name)
              );
            })
          ? "base-coat"
          : "base";
    if (
      previous !== undefined &&
      previous.bootstrap === bootstrap &&
      previous.surfaceDiagnostic === this.surfaceDiagnostic &&
      previous.clouds === this.clouds &&
      previous.localLights === this.localLights &&
      previous.surfelGiEnabled === this.surfelGiEnabled &&
      previous.surfaceGiEnabled === this.surfaceGiEnabled &&
      surfaceGiMaterials.every((material, index) => {
        const old = previous.surfaceGiMaterials[index];
        return old !== undefined && material.binding.program.key === old.binding.program.key &&
          old.alphaCutoff === material.alphaCutoff && sameAlphaHash(old.alphaHash,material.alphaHash) &&
          material.constants.length === old.constants.length && material.constants.every((value, i) => Object.is(value, old.constants[i])) &&
          material.binding.entries.length === old.binding.entries.length &&
          material.binding.entries.every((entry, i) => entry.resource === old.binding.entries[i]!.resource);
      }) &&
      giMaterials.every((material, index) => {
        const old = previous.giMaterials[index];
        return (
          old !== undefined &&
          old.binding.program.key === material.binding.program.key &&
          old.alphaCutoff === material.alphaCutoff &&
          sameAlphaHash(old.alphaHash, material.alphaHash) &&
          old.constants.length === material.constants.length &&
          old.constants.every((value, word) => Object.is(value, material.constants[word])) &&
          old.binding.entries.length === material.binding.entries.length &&
          old.binding.entries.every((entry, i) => entry.resource === material.binding.entries[i]!.resource)
        );
      }) &&
      previous.reflections === reflections &&
      previous.vsmFilter === this.vsmFilter &&
      previous.ambientOcclusion === this.ambientOcclusion &&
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
      routedSources.flatMap((source, index) =>
        this.materialProfiles[index]!.transparent
          ? []
          : [`${source.program.key}/${source.bindingSet}/${this.materialProfiles[index]!.unlit}`]
      )
    );
    // One composed shader descriptor per exact code/layout/profile in this
    // candidate. Material constants/resources still publish independently.
    // A streamed model must not compose/stringify a ~100KB Surface shader for
    // every unchanged material in the newly admitted complete world.
    const descriptors = new Map<
      string,
      Map<string, ReturnType<typeof nativeSurfacePublicationDescriptors>>
    >();
    const complete: NativeMaterialPublicationSource[] = [];
    sliceAt = performance.now();
    for (let index = 0; index < routedSources.length; index++) {
      if (index !== 0 && performance.now() - sliceAt >= 2) {
        yield;
        sliceAt = performance.now();
      }
      const source = routedSources[index]!;
      if (this.materialProfiles[index]!.transparent) {
        complete.push({
          ...source,
          forward: {
            descriptor: nativeTransparencyDescriptor(source.program, bindings[index]!.layoutEntries, {
              provoking: !this.graphics.device.features.has("primitive-index" as GPUFeatureName),
              unlit: this.materialProfiles[index]!.unlit,
              physical: this.physicalSun,
              vsmFilter: this.vsmFilter,
              layers: "shade",
              clouds: this.clouds
            }),
            insertion: nativeTransparencyDescriptor(source.program, bindings[index]!.layoutEntries, {
              provoking: !this.graphics.device.features.has("primitive-index" as GPUFeatureName),
              unlit: true,
              physical: false,
              vsmFilter: this.vsmFilter,
              layers: "insert"
            }),
            temporal: nativeTransparencyDescriptor(source.program, bindings[index]!.layoutEntries, {
              provoking: !this.graphics.device.features.has("primitive-index" as GPUFeatureName),
              unlit: true,
              physical: false,
              vsmFilter: this.vsmFilter,
              layers: "temporal"
            }),
            materialEntries: bindings[index]!.entries,
            unlit: this.materialProfiles[index]!.unlit
          }
        });
        continue;
      }
      const profile: NativeSurfaceShaderProfile = {
        diagnostic: this.surfaceDiagnostic,
        bootstrap,
        compact: binKeys.size > 1,
        clouds: this.clouds,
        reflections,
        unlit: this.materialProfiles[index]!.unlit,
        reactive: true,
        finalPixel: true,
        surfelGi: this.surfelGiEnabled,
        localLights: this.localLights,
        vsmFilter: this.vsmFilter,
        ambientOcclusion: bootstrap ? "off" : this.ambientOcclusion,
        physicalSun: this.physicalSun && !this.materialProfiles[index]!.unlit,
        costSlice: this.graphics.diagnosticExperiment.nativeCostSlice
      };
      let variants = descriptors.get(source.program.key);
      if (!variants) {
        variants = new Map();
        descriptors.set(source.program.key, variants);
      }
      const key = JSON.stringify([bindings[index]!.layoutEntries, profile]);
      let descriptor = variants.get(key);
      if (!descriptor) {
        descriptor = this.descriptors.get(source.program.key)?.get(key);
        if (descriptor) this.descriptorReuses++;
      }
      if (!descriptor) {
        this.descriptorBuilds++;
        descriptor = nativeSurfacePublicationDescriptors(
          source.program,
          bindings[index]!.layoutEntries,
          profile,
          this.graphics.device.limits
        );
      }
      variants.set(key, descriptor);
      complete.push({ ...source, ...descriptor });
    }
    this.descriptors = descriptors;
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
        unlit: this.materialProfiles[sourceIndex]!.unlit
      };
    });
    return {
      bootstrap,
      revision: this.nextRevision++,
      surfaceDiagnostic: this.surfaceDiagnostic,
      clouds: this.clouds,
      localLights: this.localLights,
      surfelGiEnabled: this.surfelGiEnabled,
      surfaceGiEnabled: this.surfaceGiEnabled,
      giMaterials: Object.freeze(giMaterials),
      surfaceGiMaterials: Object.freeze(surfaceGiMaterials),
      reflections,
      vsmFilter: this.vsmFilter,
      ambientOcclusion: bootstrap ? "off" : this.ambientOcclusion,
      publication,
      sources: complete,
      bindings,
      values,
      unlit,
      routes,
      hasLit: this.materialProfiles.some((profile) => !profile.unlit),
      hasOpaqueLit,
      usesVirtualTextures: bindings.some((binding) => binding.program.virtualTextures),
      hasMask: this.materialProfiles.some((profile) => profile.masked),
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
    const mask = this.materialProfiles[index]!.masked;
    const identity: unknown[] = [
      source.graph,
      mask,
      source.material.alpha_method === "hashed" ? source.material.alpha_hash_max_lod : undefined,
      this.materialProfiles[index]!.transparent,
      this.materialProfiles[index]!.unlit,
      ...(source.graph.samples.length || this.products ? [set.id, set.generation] : []),
      this.products,
      this.surfelGiEnabled,
      ...(source.graph.samples.length ? set.textureBanks : []),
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
      this.bindingReuses++;
      return previous.bindings;
    }
    this.bindingBuilds++;
    const bindingSource = {
      graph: source.graph,
      program: lowerNativeMaterial(source.graph),
      bindingSet: set,
      textureRoutingRefs: source.textureRefs,
      textureMipRanges: this.mipRanges,
      texturePublications: this.texturePublications,
      alphaMaxLod: source.material.alpha_method === "hashed" ? source.material.alpha_hash_max_lod : undefined,
      ...(this.products ? { packedProducts: this.products } : {}),
      obtainSampler: (descriptor: GPUSamplerDescriptor) => this.graphics.samplers.obtain(descriptor)
    };
    const shadingGraph = nativeSurfaceMaterialGraph(
      source.graph,
      this.materialProfiles[index]!.unlit,
      this.materialProfiles[index]!.transparent
    );
    const bound = createNativeMaterialBindings({
      ...bindingSource,
      graph: shadingGraph,
      program: lowerNativeMaterial(shadingGraph),
      physicalProfile
    });
    const coverage = mask
      ? createNativeCoverageBindings({ ...bindingSource, physicalProfile: coverageProfile })
      : undefined;
    const bindings = Object.freeze({
      ...bound,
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

  async prepareShadowPipelines(pageCapacity = 64, fullUpgrade = false): Promise<void> {
    const snapshot = (fullUpgrade ? this.upgrade : null) ?? this.candidate ?? this.active;
    if (!snapshot || this.stopped) {
      throw new Error("Native shadow preparation requires a live scene");
    }
    await prepareVsmGeometryProfile(this.graphics, snapshot.publication, pageCapacity);
  }

  /** Explicit retry after reporting a candidate error; the committed publication
   * was never replaced. Rebuild failed leases through their normal owners. */
  retryPreparation(): void {
    if (this.prepared || this.stopped) {
      throw new Error("Native retry requires a live frame boundary");
    }
    this.upgradeError = undefined;
    if (this.error === undefined) {
      return;
    }
    this.candidate?.publication.abort();
    this.candidate = null;
    this.error = undefined;
    this.dirty = true;
  }

  private async prepareRasterProfile(snapshot: Snapshot): Promise<void> {
    await prepareNativePacketPipelines(this.graphics, snapshot.publication);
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
    const stagingBytes =
      (this.candidate?.publication.allocatedBytes ?? 0) +
      (this.upgrade?.publication.allocatedBytes ?? 0) +
      (this.refreshingSnapshot?.publication.allocatedBytes ?? 0);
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
    this.refreshingSnapshot?.publication.abort();
    this.refreshingSnapshot = undefined;
    this.upgrade?.publication.abort();
    this.upgrade = null;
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
    this.descriptors = new Map();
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
    !sameAlphaHash(previous?.raster?.alphaHash, next.raster.alphaHash) ||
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
