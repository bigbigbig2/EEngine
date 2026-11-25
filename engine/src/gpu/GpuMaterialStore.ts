import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import { compileCanonicalMaterial } from "../material/CanonicalMaterial.js";
import type { CanonicalMaterial } from "../material/CanonicalMaterial.js";
import type { CompiledAppearanceGraph } from "../material/AppearanceGraphCompiler.js";
import { updateAppearanceFieldVersions } from "../material/AppearanceFieldIdentity.js";
import type { TextureSurfacePublication } from "./TextureSurfacePublication.js";
import type { Texture } from "../texture/Texture.js";
import {
  GPU_MATERIAL_VISIBILITY_INVALID_TEXTURE,
  materialVisibilitySource
} from "./GpuMaterialVisibilityAbi.js";
import {
  GPU_SHADING_MATERIAL_ABI_VERSION,
  GPU_SHADING_MATERIAL_FLAGS,
  GPU_SHADING_MATERIAL_HEADER_OFFSETS,
  GPU_SHADING_MATERIAL_RECORD_STRIDE,
  GPU_SHADING_TEXTURE_ROUTES_PER_MATERIAL,
  GPU_SHADING_TEXTURE_ROUTE_STRIDE,
  packGpuShadingMaterialRecord,
  packGpuShadingTextureRoute
} from "./GpuShadingMaterialAbi.js";
import { GPU_SHADING_PROGRAM } from "./GpuShadingProgramAbi.js";
import { packGpuClosureMaterial } from "./GpuClosureMaterialAbi.js";

declare const GPU_MATERIAL_STAGE_HANDLE_BRAND: unique symbol;

/**
 * The previous capacity promised 4096 material dictionary entries. An unlit
 * material can legally require two association records (color/no-color), so
 * the association table preserves that promise with two slots per entry.
 */
export const GPU_MATERIAL_DICTIONARY_CAPACITY = 4096;
export const GPU_MATERIAL_CAPACITY = GPU_MATERIAL_DICTIONARY_CAPACITY * 2;

export interface GpuMaterialStageHandle {
  readonly [GPU_MATERIAL_STAGE_HANDLE_BRAND]: true;
}

export interface GpuMaterialBindings {
  readonly abiVersion: number;
  readonly materialCapacity: number;
  readonly materialRecords: GPUBuffer;
  readonly textureRouteRecords: GPUBuffer;
}

/** One immutable material × geometry-program association to publish. */
export interface GpuMaterialAssociationSource {
  readonly material: StandardMaterial;
  readonly programId: number;
  readonly textureBindingSetId: number;
}

export interface GpuMaterialStage {
  readonly handle: GpuMaterialStageHandle;
  readonly bindings: GpuMaterialBindings;
  /** GPU slots in exactly the same order as the staged association sources. */
  readonly associationSlots: readonly number[];
  /** Immutable publication products, aligned with slots; new Surface lowering consumes these. */
  readonly appearancePrograms: readonly CompiledAppearanceGraph[];
  readonly appearanceFieldVersions: readonly ReadonlyMap<
    string,
    { readonly key: string; readonly version: number; readonly changed: boolean }
  >[];
  readonly materialGeneration: number;
  readonly textureGeneration: number;
  readonly publicationRevision: number;
}

export interface GpuMaterialStoreEvidence {
  readonly schemaVersion: 2;
  readonly abiVersion: number;
  readonly materialCapacity: number;
  readonly residentPublicationCount: number;
  readonly retiringPublicationCount: number;
  readonly residentMaterialSlotCount: number;
  readonly retiringMaterialSlotCount: number;
  readonly freeMaterialSlotCount: number;
  readonly textureFallbackCount: number;
  readonly samplerFallbackCount: number;
  readonly allocatedBytes: number;
  readonly privateSubmitCount: 0;
}

interface ResidentPublication {
  readonly handle: GpuMaterialStageHandle;
  readonly slots: readonly number[];
  readonly generation: number;
  state: "pending" | "resident" | "pending-release" | "retiring" | "aborted" | "released";
}

interface EncodedMaterial {
  readonly canonical: CanonicalMaterial;
  readonly bindingSet: number;
  readonly witness: readonly number[];
  readonly material: Uint8Array;
  readonly routes: Uint8Array;
  readonly textureFallback: boolean;
  readonly samplerFallback: boolean;
}

const STAGE_RUNTIME = new WeakMap<
  object,
  {
    readonly store: GpuMaterialStore;
    readonly publication: ResidentPublication;
  }
>();

/**
 * Unique owner for the production shading-material table and texture-routing
 * table. Slots belong to one immutable RenderWorld publication instead of to
 * a StandardMaterial object: ShadingProgramId is an association property,
 * so material-only deduplication is not a valid GPU identity.
 */
export class GpuMaterialStore {
  // Pure immutable encoding, at most one entry per material/program. This
  // owns no GPU slot, resource, generation, publication or retirement fence.
  private readonly encodings = new WeakMap<StandardMaterial, Map<number, EncodedMaterial>>();
  private readonly appearanceVersions = new WeakMap<
    StandardMaterial,
    ReadonlyMap<string, { readonly key: string; readonly version: number }>
  >();
  private readonly materialRecords: GPUBuffer;
  private readonly textureRouteRecords: GPUBuffer;
  private readonly freeSlots: number[] = [];
  private readonly publications = new Set<ResidentPublication>();
  private readonly textureFallbackSlots = new Set<number>();
  private readonly samplerFallbackSlots = new Set<number>();
  private committedGeneration = 0;
  private pendingPublication: ResidentPublication | null = null;
  private destroyed = false;

  constructor(private readonly device: GPUDevice) {
    const materialBytes = GPU_MATERIAL_CAPACITY * GPU_SHADING_MATERIAL_RECORD_STRIDE;
    const routeBytes =
      GPU_MATERIAL_CAPACITY * GPU_SHADING_TEXTURE_ROUTES_PER_MATERIAL * GPU_SHADING_TEXTURE_ROUTE_STRIDE;
    const storageLimit = Math.min(
      Number(device.limits.maxBufferSize),
      Number(device.limits.maxStorageBufferBindingSize)
    );
    if (materialBytes > storageLimit || routeBytes > storageLimit) {
      throw new RangeError(
        `GpuMaterialStore requires ${materialBytes} material bytes and ${routeBytes} route bytes ` +
          `but the storage-buffer limit is ${storageLimit}`
      );
    }
    this.materialRecords = createZeroBuffer(device, "GpuMaterialStore/shading-records", materialBytes);
    this.textureRouteRecords = createZeroBuffer(device, "GpuMaterialStore/texture-routes", routeBytes);
    for (let slot = GPU_MATERIAL_CAPACITY - 1; slot >= 0; slot--) this.freeSlots.push(slot);
  }

  stage(
    associations: readonly GpuMaterialAssociationSource[],
    textureRefsByMaterial: ReadonlyMap<StandardMaterial, ReadonlyMap<Texture, number>>,
    command: GPUCommandContext,
    textureMipRanges?: ReadonlyMap<Texture, readonly [number, number]>,
    surfacePublications?: ReadonlyMap<Texture, TextureSurfacePublication>
  ): GpuMaterialStage {
    this.assertStageCommand(command);
    const canonicalMaterials = this.preflight(associations, textureRefsByMaterial);
    const versions = new Map<StandardMaterial, ReturnType<typeof updateAppearanceFieldVersions>>();
    associations.forEach((association, index) => {
      if (!versions.has(association.material))
        versions.set(
          association.material,
          updateAppearanceFieldVersions(
            canonicalMaterials[index]!.appearance,
            this.appearanceVersions.get(association.material)
          )
        );
    });
    const generation = nextGeneration(this.committedGeneration);
    // Association order is independent of slot order. Sorting just the newly
    // reserved slots also coalesces recycled publications without moving any
    // live record or waiting for a fence.
    const slots = Object.freeze(associations.map(() => this.freeSlots.pop()!).sort((a, b) => a - b));
    const handle = Object.freeze({}) as GpuMaterialStageHandle;
    const publication: ResidentPublication = {
      handle,
      slots,
      generation,
      state: "pending"
    };
    this.pendingPublication = publication;
    this.publications.add(publication);
    STAGE_RUNTIME.set(handle as object, { store: this, publication });

    let rolledBack = false;
    const rollback = (): void => {
      if (rolledBack || publication.state !== "pending") return;
      rolledBack = true;
      publication.state = "aborted";
      for (const slot of slots) {
        this.textureFallbackSlots.delete(slot);
        this.samplerFallbackSlots.delete(slot);
        this.freeSlots.push(slot);
      }
      this.publications.delete(publication);
      STAGE_RUNTIME.delete(handle as object);
      if (this.pendingPublication === publication) this.pendingPublication = null;
    };
    command.onAborted.addOne(rollback);

    try {
      const materialBytes = new Uint8Array(associations.length * GPU_SHADING_MATERIAL_RECORD_STRIDE);
      const routeStride = GPU_SHADING_TEXTURE_ROUTES_PER_MATERIAL * GPU_SHADING_TEXTURE_ROUTE_STRIDE;
      const routeBytes = new Uint8Array(associations.length * routeStride);
      for (let index = 0; index < associations.length; index++) {
        const association = associations[index]!;
        const canonical = canonicalMaterials[index]!;
        const textureRefs = textureRefsByMaterial.get(association.material)!;
        const witness: number[] = [association.textureBindingSetId];
        for (const sample of canonical.appearance.samples) {
          const texture = sample.binding.texture;
          const range = textureMipRanges?.get(texture);
          const surface = surfacePublications?.get(texture);
          witness.push(
            textureRefs.get(texture) ?? GPU_MATERIAL_VISIBILITY_INVALID_TEXTURE,
            range?.[0] ?? -1,
            range?.[1] ?? -1,
            surface?.slot ?? 0,
            surface?.revision ?? 0
          );
        }
        const cached = this.encodings.get(association.material)?.get(association.programId);
        const slot = slots[index]!;
        if (
          cached?.canonical === canonical &&
          cached.witness.length === witness.length &&
          cached.witness.every((value, at) => value === witness[at])
        ) {
          const materialOffset = index * GPU_SHADING_MATERIAL_RECORD_STRIDE;
          materialBytes.set(cached.material, materialOffset);
          const header = new DataView(
            materialBytes.buffer,
            materialOffset,
            GPU_SHADING_MATERIAL_RECORD_STRIDE
          );
          header.setUint32(GPU_SHADING_MATERIAL_HEADER_OFFSETS.materialGeneration, generation, true);
          header.setUint32(GPU_SHADING_MATERIAL_HEADER_OFFSETS.textureGeneration, generation, true);
          header.setUint32(GPU_SHADING_MATERIAL_HEADER_OFFSETS.publicationRevision, generation, true);
          routeBytes.set(cached.routes, index * routeStride);
          const routes = new DataView(routeBytes.buffer, index * routeStride, routeStride);
          for (let route = 0; route < GPU_SHADING_TEXTURE_ROUTES_PER_MATERIAL; route++) {
            routes.setUint32(route * GPU_SHADING_TEXTURE_ROUTE_STRIDE + 4, generation, true);
            routes.setUint32(route * GPU_SHADING_TEXTURE_ROUTE_STRIDE + 8, generation, true);
          }
          writeSet(this.textureFallbackSlots, slot, cached.textureFallback);
          writeSet(this.samplerFallbackSlots, slot, cached.samplerFallback);
          continue;
        }
        const liveTextures = new Set(canonical.appearance.samples.map((sample) => sample.binding.texture));
        const textureRef = (texture: Texture | undefined): number =>
          texture === undefined || !liveTextures.has(texture)
            ? GPU_MATERIAL_VISIBILITY_INVALID_TEXTURE
            : (textureRefs.get(texture) ?? GPU_MATERIAL_VISIBILITY_INVALID_TEXTURE);
        const source = materialVisibilitySource(
          association.material,
          {
            baseColor: textureRef(association.material.texture_albedo),
            normal: textureRef(association.material.texture_normal),
            orm: textureRef(association.material.texture_orm),
            emissive: textureRef(association.material.texture_emissive),
            occlusion: textureRef(association.material.texture_occlusion)
          },
          slot,
          association.textureBindingSetId,
          textureMipRanges,
          liveTextures
        );
        const baseImage = association.material.texture_albedo?.image;
        const uniformBaseTexture =
          association.programId === GPU_SHADING_PROGRAM.UnlitTexture &&
          baseImage?.width === 1 &&
          baseImage.height === 1 &&
          baseImage.depth === 1 &&
          !source.textureFallback &&
          !source.samplerFallback &&
          source.packed.textureRef !== GPU_MATERIAL_VISIBILITY_INVALID_TEXTURE;
        const packed = packGpuShadingMaterialRecord(
          {
            programId: association.programId,
            textureBindingSetId: association.textureBindingSetId,
            materialGeneration: generation,
            textureGeneration: generation,
            publicationRevision: generation,
            flags: uniformBaseTexture ? GPU_SHADING_MATERIAL_FLAGS.UniformBaseTexture : 0,
            family: canonical.family,
            featureMask: canonical.featureMask
          },
          source.packed,
          packGpuClosureMaterial(association.material, canonical, textureRefs, textureMipRanges)
        );
        materialBytes.set(packed, index * GPU_SHADING_MATERIAL_RECORD_STRIDE);
        const routeRefs = [
          source.packed.textureRef,
          source.packed.normalTextureRef,
          source.packed.ormTextureRef,
          source.packed.emissiveTextureRef,
          source.packed.occlusionTextureRef,
          textureRef(association.material.texture_specular),
          textureRef(association.material.texture_specular_color),
          textureRef(association.material.texture_clearcoat),
          textureRef(association.material.texture_clearcoat_roughness),
          textureRef(association.material.texture_clearcoat_normal)
        ];
        const routeTextures = [
          association.material.texture_albedo,
          association.material.texture_normal,
          association.material.texture_orm,
          association.material.texture_emissive,
          association.material.texture_occlusion,
          association.material.texture_specular,
          association.material.texture_specular_color,
          association.material.texture_clearcoat,
          association.material.texture_clearcoat_roughness,
          association.material.texture_clearcoat_normal
        ].map((texture) => (texture !== undefined && liveTextures.has(texture) ? texture : undefined));
        for (let routeIndex = 0; routeIndex < routeRefs.length; routeIndex++) {
          const texture = routeTextures[routeIndex];
          const publication = texture === undefined ? undefined : surfacePublications?.get(texture);
          let routeSignature = new DataView(packed.buffer).getUint32(36, true);
          for (const value of [routeIndex, routeRefs[routeIndex]!, publication?.revision ?? 0]) {
            routeSignature = Math.imul(routeSignature ^ value, 16777619) >>> 0;
          }
          const route = packGpuShadingTextureRoute({
            textureRef: routeRefs[routeIndex]!,
            textureGeneration: generation,
            publicationRevision: generation,
            textureBindingSetId: association.textureBindingSetId,
            residencySlot: publication?.slot ?? 0,
            residencyRevision: publication?.revision ?? 0,
            samplingSignature: routeSignature
          });
          routeBytes.set(route, index * routeStride + routeIndex * GPU_SHADING_TEXTURE_ROUTE_STRIDE);
        }
        writeSet(this.textureFallbackSlots, slot, source.textureFallback);
        writeSet(this.samplerFallbackSlots, slot, source.samplerFallback);
        let encodings = this.encodings.get(association.material);
        if (!encodings) this.encodings.set(association.material, (encodings = new Map()));
        encodings.set(association.programId, {
          canonical,
          bindingSet: association.textureBindingSetId,
          witness,
          material: packed,
          routes: routeBytes.slice(index * routeStride, (index + 1) * routeStride),
          textureFallback: source.textureFallback,
          samplerFallback: source.samplerFallback
        });
      }
      // One upload allocation/write for the complete immutable publication.
      // Copy contiguous slot runs, preserving holes and other live owners.
      // Encoder abort discards all copies; no pending values reach old worlds.
      const regions: { destination: GPUBuffer; destinationOffset: number; bytes: Uint8Array }[] = [];
      for (let first = 0; first < slots.length; ) {
        let end = first + 1;
        while (end < slots.length && slots[end] === slots[end - 1]! + 1) end++;
        regions.push({
          destination: this.materialRecords,
          destinationOffset: slots[first]! * GPU_SHADING_MATERIAL_RECORD_STRIDE,
          bytes: materialBytes.subarray(
            first * GPU_SHADING_MATERIAL_RECORD_STRIDE,
            end * GPU_SHADING_MATERIAL_RECORD_STRIDE
          )
        });
        regions.push({
          destination: this.textureRouteRecords,
          destinationOffset: slots[first]! * routeStride,
          bytes: routeBytes.subarray(first * routeStride, end * routeStride)
        });
        first = end;
      }
      command.uploadRegions(regions);
      command.onFinished.addOne(() => {
        if (publication.state !== "pending") return;
        publication.state = "resident";
        this.committedGeneration = generation;
        for (const [material, fields] of versions) this.appearanceVersions.set(material, fields);
        if (this.pendingPublication === publication) this.pendingPublication = null;
      });
      return Object.freeze({
        handle,
        bindings: this.bindings(),
        associationSlots: slots,
        appearancePrograms: Object.freeze(canonicalMaterials.map((material) => material.appearance)),
        appearanceFieldVersions: Object.freeze(
          associations.map((association) => versions.get(association.material)!)
        ),
        materialGeneration: generation,
        textureGeneration: generation,
        publicationRevision: generation
      });
    } catch (error) {
      rollback();
      throw error;
    }
  }

  release(handle: GpuMaterialStageHandle, command: GPUCommandContext): void {
    this.assertAlive();
    if (command.device !== this.device) {
      throw new Error("GpuMaterialStore release command belongs to another GPUDevice");
    }
    const runtime = STAGE_RUNTIME.get(handle as object);
    if (runtime === undefined || runtime.store !== this || runtime.publication.state !== "resident") {
      throw new Error("GpuMaterialStageHandle is stale or not resident");
    }
    const publication = runtime.publication;
    publication.state = "pending-release";
    command.onAborted.addOne(() => {
      if (publication.state === "pending-release") publication.state = "resident";
    });
    command.onFinished.addOne(() => {
      if (publication.state !== "pending-release") return;
      publication.state = "retiring";
      const retire = (): void => this.retire(publication);
      void command.gpuDone.then(retire, retire);
    });
  }

  bindings(): GpuMaterialBindings {
    this.assertAlive();
    return Object.freeze({
      abiVersion: GPU_SHADING_MATERIAL_ABI_VERSION,
      materialCapacity: GPU_MATERIAL_CAPACITY,
      materialRecords: this.materialRecords,
      textureRouteRecords: this.textureRouteRecords
    });
  }

  evidence(): GpuMaterialStoreEvidence {
    let residentPublicationCount = 0;
    let retiringPublicationCount = 0;
    let residentMaterialSlotCount = 0;
    let retiringMaterialSlotCount = 0;
    for (const publication of this.publications) {
      if (publication.state === "resident" || publication.state === "pending-release") {
        residentPublicationCount++;
        residentMaterialSlotCount += publication.slots.length;
      } else if (publication.state === "retiring") {
        retiringPublicationCount++;
        retiringMaterialSlotCount += publication.slots.length;
      }
    }
    return Object.freeze({
      schemaVersion: 2,
      abiVersion: GPU_SHADING_MATERIAL_ABI_VERSION,
      materialCapacity: GPU_MATERIAL_CAPACITY,
      residentPublicationCount,
      retiringPublicationCount,
      residentMaterialSlotCount,
      retiringMaterialSlotCount,
      freeMaterialSlotCount: this.freeSlots.length,
      textureFallbackCount: this.textureFallbackSlots.size,
      samplerFallbackCount: this.samplerFallbackSlots.size,
      allocatedBytes:
        GPU_MATERIAL_CAPACITY * GPU_SHADING_MATERIAL_RECORD_STRIDE +
        GPU_MATERIAL_CAPACITY * GPU_SHADING_TEXTURE_ROUTES_PER_MATERIAL * GPU_SHADING_TEXTURE_ROUTE_STRIDE,
      privateSubmitCount: 0
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.materialRecords.destroy();
    this.textureRouteRecords.destroy();
    for (const publication of this.publications) {
      publication.state = "released";
      STAGE_RUNTIME.delete(publication.handle as object);
    }
    this.publications.clear();
    this.freeSlots.length = 0;
    this.textureFallbackSlots.clear();
    this.samplerFallbackSlots.clear();
    this.pendingPublication = null;
  }

  private preflight(
    associations: readonly GpuMaterialAssociationSource[],
    textureRefsByMaterial: ReadonlyMap<StandardMaterial, ReadonlyMap<Texture, number>>
  ): readonly CanonicalMaterial[] {
    if (associations.length === 0) {
      throw new RangeError("GpuMaterialStore requires at least one shading association");
    }
    if (associations.length > this.freeSlots.length) {
      throw new RangeError(
        `GpuMaterialStore requires ${associations.length} association slots but only ` +
          `${this.freeSlots.length} of ${GPU_MATERIAL_CAPACITY} are free`
      );
    }
    const compiled = new Map<StandardMaterial, CanonicalMaterial>();
    const result: CanonicalMaterial[] = [];
    for (const association of associations) {
      if (!textureRefsByMaterial.has(association.material)) {
        throw new Error(
          `GpuMaterialStore is missing TextureBindingSet routing for '${association.material.name}'`
        );
      }
      let canonical = compiled.get(association.material);
      if (canonical === undefined) {
        canonical = compileCanonicalMaterial(association.material);
        compiled.set(association.material, canonical);
      }
      result.push(canonical);
      const cached = this.encodings.get(association.material)?.get(association.programId);
      if (cached?.canonical === canonical && cached.bindingSet === association.textureBindingSetId) continue;
      const source = materialVisibilitySource(
        association.material,
        GPU_MATERIAL_VISIBILITY_INVALID_TEXTURE,
        0,
        association.textureBindingSetId
      );
      // Header validation is deliberately part of preflight, before slots are reserved.
      packGpuShadingMaterialRecord(
        {
          programId: association.programId,
          textureBindingSetId: association.textureBindingSetId,
          materialGeneration: 1,
          textureGeneration: 1,
          publicationRevision: 1,
          flags: 0,
          family: canonical.family,
          featureMask: canonical.featureMask
        },
        source.packed
      );
    }
    return Object.freeze(result);
  }

  private retire(publication: ResidentPublication): void {
    if (this.destroyed || publication.state !== "retiring") return;
    publication.state = "released";
    for (const slot of publication.slots) {
      this.textureFallbackSlots.delete(slot);
      this.samplerFallbackSlots.delete(slot);
      this.freeSlots.push(slot);
    }
    this.publications.delete(publication);
    STAGE_RUNTIME.delete(publication.handle as object);
  }

  private assertStageCommand(command: GPUCommandContext): void {
    this.assertAlive();
    if (command.device !== this.device) {
      throw new Error("GpuMaterialStore stage command belongs to another GPUDevice");
    }
    if (this.pendingPublication !== null) {
      throw new Error("GpuMaterialStore already has a pending publication");
    }
  }

  private assertAlive(): void {
    if (this.destroyed) throw new Error("GpuMaterialStore has been destroyed");
  }
}

function createZeroBuffer(device: GPUDevice, label: string, size: number): GPUBuffer {
  const buffer = device.createBuffer({
    label,
    size,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    mappedAtCreation: true
  });
  new Uint8Array(buffer.getMappedRange()).fill(0);
  buffer.unmap();
  return buffer;
}

function nextGeneration(value: number): number {
  const next = (value + 1) >>> 0;
  return next === 0 ? 1 : next;
}

function writeSet(set: Set<number>, value: number, present: boolean): void {
  if (present) set.add(value);
  else set.delete(value);
}
