import { imagePlaneConstant, imageTailFirst } from "../assets/ImageTextureProduct.js";
import { IMAGE_PAGE_GUTTER, IMAGE_TAIL_ORIGINS } from "../assets/ImageTexturePages.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import { compileCanonicalMaterial } from "../material/CanonicalMaterial.js";
import { materialTextureLeaves } from "../assets/PcMaterialTextures.js";
import type { ImageTextureSource } from "../assets/ImageTextureSource.js";
import { imageTextureResidentLayout, type ImageTextureResidentLayout } from "./ImageTextureLayout.js";
import {
  imageGpuFormat,
  type ImageEncodeRegion,
  type ImageRecordCommand,
  type ImageTextureTranscoder
} from "./ImageTextureTranscoder.js";
import { VirtualTextureResidency } from "./VirtualTextureResidency.js";
import {
  virtualTextureSettings,
  type VirtualTextureRoute,
  type VirtualTextureSettings
} from "./VirtualTextureAbi.js";
import type { Texture } from "../texture/Texture.js";
import type { TextureSurfacePublication } from "./TextureSurfacePublication.js";
import { Signal } from "../core/Signal.js";
import type { GraphicsContext } from "./GraphicsContext.js";
import { encodeGpuTextureRef, GPU_TEXTURE_BANK_COUNT, GPU_TEXTURE_REF_INVALID } from "./GpuTextureRefAbi.js";
import {
  decodeTextureHandle,
  encodeTextureHandle,
  nextTextureHandleGeneration,
  TEXTURE_HANDLE_MAX_SLOT
} from "./TextureHandleAbi.js";
import type { ResourceHandle } from "./ResourceAccounting.js";
import { textureBindingSetPolicy } from "./TextureBindingSetPolicy.js";
import { encodeSamplerClass, GPU_MATERIAL_VISIBILITY_SAMPLER } from "./GpuMaterialVisibilityAbi.js";
import { selectAppearanceProductProgram } from "../material/AppearanceGraphCompiler.js";
import { TransparencyMode } from "../material/enums.js";

export const TEXTURE_RESIDENCY_MAX_SIZE = 16384;
export const TEXTURE_RESIDENCY_BUDGET_BYTES = 2 * 1024 * 1024 * 1024;
export interface TextureBindingSetBankDescriptor {
  readonly bindingSlot: number;
  readonly formatClass: GPUTextureFormat;
  readonly sizeClass: number;
  readonly segment: number;
}
export interface TextureBindingSet {
  readonly id: number;
  readonly generation: number;
  readonly textureBanks: readonly GPUTextureView[];
  readonly bankDescriptors: readonly TextureBindingSetBankDescriptor[];
  readonly textureBankMask: number;
}
export interface TextureResidencyBindings {
  readonly textureCapacity: number;
  readonly bindingSets: readonly TextureBindingSet[];
}
export interface TextureResidencyStage {
  /** Immutable tuple incarnation; all lifetime operations use this exact list. */
  readonly materials: readonly StandardMaterial[];
  readonly bindings: TextureResidencyBindings;
  readonly materialBindingSetIds: ReadonlyMap<StandardMaterial, number>;
  readonly textureRefs: ReadonlyMap<Texture, number>;
  readonly materialTextureRoutingRefs: ReadonlyMap<StandardMaterial, ReadonlyMap<Texture, number>>;
  readonly textureMipRanges: ReadonlyMap<Texture, readonly [number, number]>;
  readonly surfacePublications: ReadonlyMap<Texture, TextureSurfacePublication>;
}
export interface TextureResidencyDescriptor {
  readonly slot: number;
  readonly generation: number;
  readonly formatClass: GPUTextureFormat;
  readonly sizeClass: number;
  readonly segment: number;
  readonly layer: number;
  readonly logicalSize: readonly [number, number];
  readonly uvScaleBias: readonly [number, number, number, number];
  readonly residentMipRange: readonly [number, number];
}
interface Segment {
  readonly id: number;
  readonly key: string;
  readonly plane: ImageTextureResidentLayout;
  readonly capacity: number;
  readonly bytes: number;
  texture?: GPUTexture;
  view?: GPUTextureView;
  accounting?: ResourceHandle;
  readonly free: number[];
}
interface PlaneAllocation {
  readonly segment: Segment;
  readonly layer: number;
  readonly layout: ImageTextureResidentLayout;
}
interface ResidentSource {
  readonly identity: string;
  readonly source: ImageTextureSource;
  readonly planes: readonly ImageTextureResidentLayout[];
}
interface Entry {
  readonly product: ResidentSource;
  readonly virtual?: ReadonlyMap<number, VirtualTextureRoute>;
  readonly promotedVirtual?: boolean;
  readonly promotedBytes?: number;
  bootstrap?: { command: GPUCommandContext; ready: Promise<void>; complete: boolean };
  readonly slot: number;
  readonly generation: number;
  readonly planes: readonly PlaneAllocation[];
  refs: number;
  revision: number;
  minMip: number;
  retirement: number;
  staging?: GPUCommandContext;
}
interface MaterialEntry {
  refs: number;
  readonly entries: readonly Entry[];
  readonly textures: readonly Texture[];
  readonly set: TextureBindingSet;
  retirement: number;
  pendingReleases: number;
  staging?: GPUCommandContext;
  releasing?: GPUCommandContext;
}

export interface TextureQueryLease {
  readonly valid: boolean;
  release(): void;
  releaseAfter(completion: PromiseLike<void>): Promise<void>;
}

/** Sole material GPU owner. Immutable segments follow batch demand. Uploads
 * and sampling clamps share a command transaction; retirement waits for its
 * actual queue fence. Handles and material tuples are CPU-owned. */
export class TextureResidency {
  /** Committed physical/route/mip changes; stable frames perform no ledger scan. */
  readonly onPublicationChanged = new Signal();
  private readonly segments = new Set<Segment>();
  private readonly entries = new Map<string, Entry>();
  private readonly quarantined = new Set<Entry>();
  private readonly materials = new Map<StandardMaterial, MaterialEntry>();
  private readonly publications = new WeakMap<
    readonly StandardMaterial[],
    ReadonlyMap<StandardMaterial, MaterialEntry>
  >();
  private readonly descriptors = new Map<number, Entry>();
  private readonly freeSlots: number[] = [];
  private readonly generations = new Uint32Array(TEXTURE_HANDLE_MAX_SLOT + 1).fill(1);
  private readonly sets = new Map<string, { set: TextureBindingSet; refs: number }>();
  private readonly freeSetIds: number[] = [];
  private nextSetId = 0;
  private nextSegmentId = 1;
  private nextRevision = 1;
  private residencySerial = 0;
  private readonly residencyQueries = new WeakMap<
    readonly StandardMaterial[],
    { serial: number; ready: boolean }
  >();
  private allocated = 0;
  private peak = 0;
  private uploadBytes = 0;
  private mipUploads = 0;
  private failures = 0;
  private copyOperations = 0;
  private physicalCopyBytes = 0;
  private committedUploadBytes = 0;
  private destroyed = false;
  private cachedBindings?: TextureResidencyBindings;
  private readonly imageSources = new WeakMap<ImageTextureSource, ResidentSource>();
  private transcoder: ImageTextureTranscoder | undefined;
  private virtualValue: VirtualTextureResidency | null = null;
  private readonly vtSettings: VirtualTextureSettings;
  private promotedBytes = 0;
  get virtualTextures(): VirtualTextureResidency | null {
    return this.virtualValue;
  }
  private source(texture: Texture): ResidentSource {
    const image = texture.image_source;
    if (!image) throw new Error("Material texture requires a schema6 image source before staging");
    let product = this.imageSources.get(image);
    if (!product) {
      const compressed = this.graphics.device.features.has("texture-compression-bc");
      if (!compressed && image.directory.planes.some(
        plane => plane.mode === "virtual" && !imagePlaneConstant(plane) && plane.target !== "r8"
      )) {
        throw new Error("Image source requires texture-compression-bc: " + image.identity);
      }
      const planes = image.directory.planes.flatMap((plane, index) =>
        plane.mode === "resident" && !imagePlaneConstant(plane)
          ? [
              imageTextureResidentLayout(
                image.directory,
                index,
                this.graphics.device.limits,
                this.graphics.device.features.has("texture-compression-unaligned" as GPUFeatureName),
                false,
                compressed
              )
            ]
          : []
      );
      product = { identity: image.identity, source: image, planes };
      this.imageSources.set(image, product);
    }
    return product;
  }

  async prepare(): Promise<void> {
    this.transcoder ??= await this.graphics.prepareImageTranscoder();
  }
  constructor(
    private readonly graphics: GraphicsContext,
    virtualSettings?: Partial<VirtualTextureSettings>
  ) {
    this.vtSettings = virtualTextureSettings(virtualSettings);
    this.onPublicationChanged.subscribe(() => this.advanceResidencySerial());
    textureBindingSetPolicy(graphics.device.limits);
    for (let slot = TEXTURE_HANDLE_MAX_SLOT; slot >= 1; slot--) {
      this.freeSlots.push(slot);
    }
  }

  private virtualRoute(texture: Texture, entry: Entry): VirtualTextureRoute | undefined {
    const source = entry.product.source;
    const sampler = encodeSamplerClass(texture).value;
    const address = (value: number) =>
      value === 0 ? "clamp-to-edge" : value === 2 ? "mirror-repeat" : "repeat";
    const expectedU = address(sampler & GPU_MATERIAL_VISIBILITY_SAMPLER.AddressMask);
    const expectedV = address(
      (sampler >> GPU_MATERIAL_VISIBILITY_SAMPLER.AddressVBits) & GPU_MATERIAL_VISIBILITY_SAMPLER.AddressMask
    );
    const plane = source.directory.planes[0]!;
    if (plane.addressU !== expectedU || plane.addressV !== expectedV) {
      throw new Error("VT sampler and immutable image address recipe disagree; recook required");
    }
    const route = entry.virtual?.get(0);
    if (!route) throw new Error("Virtual primary image route is absent");
    return route;
  }

  /** The scene owner submits hidden bounded batches; this owner only records.
   * Publication stays on the original scene command after every mandatory input. */
  async uploadImages(
    materials: readonly StandardMaterial[],
    command: GPUCommandContext,
    batch: (record: (command: ImageRecordCommand) => "recorded" | "needs-drain" | void) => Promise<void>
  ): Promise<void> {
    const owners = this.publicationOwners(materials);
    const entries = new Set(materials.flatMap((material) => owners.get(material)!.entries));
    if (entries.size === 0) return;
    const transcoderPlanes = [...entries].flatMap((entry) =>
      entry.product.source.directory.planes.filter((plane, planeIndex) => {
        if (imagePlaneConstant(plane)) return false;
        const planeItems = entry.product.source.directory.items.filter((it) => it.plane === planeIndex);
        return !planeItems.every((it) => it.kind === "bc-page");
      })
    );
    if (transcoderPlanes.length > 0) {
      await this.prepare();
      await this.transcoder!.prepare(transcoderPlanes);
    }
    this.assertCommand(command);
    const abort = new AbortController();
    command.onAborted.addOne(() => abort.abort());
    const pending = [...entries];
    let next = 0;
    const upload = async (entry: Entry): Promise<void> => {
      abort.signal.throwIfAborted();
      if (!entry.staging) return;
      if (entry.bootstrap) {
        if (entry.bootstrap.command !== command)
          throw new Error("Image bootstrap belongs to another transaction");
        await entry.bootstrap.ready;
        return;
      }
      const bootstrap = { command, complete: false, ready: Promise.resolve() };
      entry.bootstrap = bootstrap;
      bootstrap.ready = (async () => {
        const source = entry.product.source;
        if (entry.virtual) {
          await this.virtualValue!.bootstrap(source, command, abort.signal, batch);
        }
        for (const allocation of entry.planes) {
          const layout = allocation.layout;
          const profile = source.directory.planes[layout.plane]!;
          const items = source.directory.items.filter((item) => item.plane === layout.plane);
          if (entry.promotedVirtual && layout.plane === 0) {
            const dir = source.directory;
            const tailFirst = imageTailFirst(dir.width, dir.height);
            for (let chunkStart = 0; chunkStart < items.length; chunkStart += 16) {
              const chunkItems = items.slice(chunkStart, chunkStart + 16);
              const leases = await source.read(
                chunkItems.map((it) => it.id),
                abort.signal,
                0
              );
              if (leases.length !== chunkItems.length) {
                for (const lease of leases) lease.close();
                throw new Error("Promoted virtual image requires one lease per requested fragment");
              }
              const allBcPage = chunkItems.every((item) => item.kind === "bc-page");
              if (allBcPage) {
                const blockBytes = profile.target === "bc4-r" ? 8 : 16;
                const srcRowBlocks = 36;
                const expectedBytes = srcRowBlocks * srcRowBlocks * blockBytes;
                const copies: Array<{
                  readonly srcBytes: Uint8Array;
                  readonly srcBlockX: number;
                  readonly srcBlockY: number;
                  readonly blocksX: number;
                  readonly blocksY: number;
                  readonly rowBytes: number;
                  readonly pitch: number;
                  readonly offset: number;
                  readonly dstMip: number;
                  readonly dstX: number;
                  readonly dstY: number;
                }> = [];
                let totalStagingBytes = 0;
                let totalRegions = 0;
                let totalBytes = 0;
                try {
                  for (let idx = 0; idx < chunkItems.length; idx++) {
                    const item = chunkItems[idx]!;
                    const lease = leases[idx]!;
                    abort.signal.throwIfAborted();
                    if (command.closed || this.destroyed) throw new Error("Image bootstrap was cancelled");
                    if (lease.result.representation !== "exact-bytes") {
                      throw new Error("Promoted bc-page item requires exact decoded BC blocks");
                    }
                    if (lease.result.bytes.byteLength !== expectedBytes) {
                      throw new Error("Promoted bc-page byte extent mismatch");
                    }
                    const srcBytes = new Uint8Array(lease.result.bytes);
                    const regions: ImageEncodeRegion[] = [];
                    if (item.mip === tailFirst) {
                      for (let m = tailFirst; m < dir.mipCount; m++) {
                        const origin = IMAGE_TAIL_ORIGINS[m - tailFirst]!;
                        const mw = Math.max(1, Math.floor(dir.width / 2 ** m));
                        const mh = Math.max(1, Math.floor(dir.height / 2 ** m));
                        regions.push({
                          srcX: origin[0] + IMAGE_PAGE_GUTTER,
                          srcY: origin[1] + IMAGE_PAGE_GUTTER,
                          width: mw,
                          height: mh,
                          destination: {
                            texture: allocation.segment.texture!,
                            mip: m,
                            layer: allocation.layer,
                            x: 0,
                            y: 0
                          }
                        });
                      }
                    } else {
                      const mipW = Math.max(1, Math.floor(dir.width / 2 ** item.mip));
                      const mipH = Math.max(1, Math.floor(dir.height / 2 ** item.mip));
                      const w = Math.min(item.width - 2 * IMAGE_PAGE_GUTTER, mipW - item.x);
                      const h = Math.min(item.height - 2 * IMAGE_PAGE_GUTTER, mipH - item.y);
                      regions.push({
                        srcX: IMAGE_PAGE_GUTTER,
                        srcY: IMAGE_PAGE_GUTTER,
                        width: w,
                        height: h,
                        destination: {
                          texture: allocation.segment.texture!,
                          mip: item.mip,
                          layer: allocation.layer,
                          x: item.x,
                          y: item.y
                        }
                      });
                    }
                    for (const region of regions) {
                      if (region.srcX % 4 !== 0 || region.srcY % 4 !== 0) {
                        throw new Error("Promoted bc-page gutter crop must be 4px block aligned");
                      }
                      const blocksX = Math.ceil(region.width / 4);
                      const blocksY = Math.ceil(region.height / 4);
                      const rowBytes = blocksX * blockBytes;
                      const pitch = Math.ceil(rowBytes / 256) * 256;
                      const offset = Math.ceil(totalStagingBytes / 256) * 256;
                      copies.push({
                        srcBytes,
                        srcBlockX: region.srcX / 4,
                        srcBlockY: region.srcY / 4,
                        blocksX,
                        blocksY,
                        rowBytes,
                        pitch,
                        offset,
                        dstMip: region.destination.mip,
                        dstX: region.destination.x,
                        dstY: region.destination.y
                      });
                      totalStagingBytes = offset + pitch * blocksY;
                      totalRegions++;
                      totalBytes += blocksX * blocksY * blockBytes;
                    }
                  }
                  const staging = this.graphics.device.createBuffer({
                    label: "TextureResidency/promoted-bc-page-chunk",
                    size: Math.max(256, totalStagingBytes),
                    usage: GPUBufferUsage.COPY_SRC,
                    mappedAtCreation: true
                  });
                  const dstBytes = new Uint8Array(staging.getMappedRange());
                  for (const copy of copies) {
                    for (let r = 0; r < copy.blocksY; r++) {
                      const srcAt = ((copy.srcBlockY + r) * srcRowBlocks + copy.srcBlockX) * blockBytes;
                      dstBytes.set(
                        copy.srcBytes.subarray(srcAt, srcAt + copy.rowBytes),
                        copy.offset + r * copy.pitch
                      );
                    }
                  }
                  staging.unmap();
                  let destroyed = false;
                  const destroyStaging = () => {
                    if (destroyed) return;
                    destroyed = true;
                    staging.destroy();
                  };
                  try {
                    await batch((hidden) => {
                      abort.signal.throwIfAborted();
                      if (command.closed || this.destroyed) {
                        throw new Error("Image bootstrap was cancelled before recording");
                      }
                      for (const copy of copies) {
                        hidden.gpu_encoder.copyBufferToTexture(
                          {
                            buffer: staging,
                            offset: copy.offset,
                            bytesPerRow: copy.pitch,
                            rowsPerImage: copy.blocksY
                          },
                          {
                            texture: allocation.segment.texture!,
                            mipLevel: copy.dstMip,
                            origin: { x: copy.dstX, y: copy.dstY, z: allocation.layer }
                          },
                          { width: copy.blocksX * 4, height: copy.blocksY * 4 }
                        );
                      }
                      hidden.observeSubmission({
                        submitted: (completion) => {
                          void completion.then(destroyStaging, destroyStaging);
                        },
                        aborted: destroyStaging,
                        failed: destroyStaging
                      });
                      return "recorded";
                    });
                  } catch (error) {
                    destroyStaging();
                    throw error;
                  }
                  this.mipUploads += totalRegions;
                  this.uploadBytes += totalBytes;
                  this.physicalCopyBytes += totalBytes;
                  this.copyOperations += totalRegions;
                } finally {
                  for (const lease of leases) lease.close();
                }
                continue;
              }
              for (let idx = 0; idx < chunkItems.length; idx++) {
                const item = chunkItems[idx]!;
                const lease = leases[idx]!;
                try {
                  abort.signal.throwIfAborted();
                  if (command.closed || this.destroyed) throw new Error("Image bootstrap was cancelled");
                  const regions: ImageEncodeRegion[] = [];
                  if (item.mip === tailFirst) {
                    for (let m = tailFirst; m < dir.mipCount; m++) {
                      const origin = IMAGE_TAIL_ORIGINS[m - tailFirst]!;
                      const mw = Math.max(1, Math.floor(dir.width / 2 ** m));
                      const mh = Math.max(1, Math.floor(dir.height / 2 ** m));
                      regions.push({
                        srcX: origin[0] + IMAGE_PAGE_GUTTER,
                        srcY: origin[1] + IMAGE_PAGE_GUTTER,
                        width: mw,
                        height: mh,
                        destination: {
                          texture: allocation.segment.texture!,
                          mip: m,
                          layer: allocation.layer,
                          x: 0,
                          y: 0
                        }
                      });
                    }
                  } else {
                    const mipW = Math.max(1, Math.floor(dir.width / 2 ** item.mip));
                    const mipH = Math.max(1, Math.floor(dir.height / 2 ** item.mip));
                    const w = Math.min(item.width - 2 * IMAGE_PAGE_GUTTER, mipW - item.x);
                    const h = Math.min(item.height - 2 * IMAGE_PAGE_GUTTER, mipH - item.y);
                    regions.push({
                      srcX: IMAGE_PAGE_GUTTER,
                      srcY: IMAGE_PAGE_GUTTER,
                      width: w,
                      height: h,
                      destination: {
                        texture: allocation.segment.texture!,
                        mip: item.mip,
                        layer: allocation.layer,
                        x: item.x,
                        y: item.y
                      }
                    });
                  }
                  if (item.kind === "bc-page") {
                    if (lease.result.representation !== "exact-bytes") {
                      throw new Error("Promoted bc-page item requires exact decoded BC blocks");
                    }
                    const blockBytes = profile.target === "bc4-r" ? 8 : 16;
                    const srcRowBlocks = 36;
                    const expectedBytes = srcRowBlocks * srcRowBlocks * blockBytes;
                    if (lease.result.bytes.byteLength !== expectedBytes) {
                      throw new Error("Promoted bc-page byte extent mismatch");
                    }
                    const srcBytes = new Uint8Array(lease.result.bytes);
                    const copies: Array<{
                      readonly srcBlockX: number;
                      readonly srcBlockY: number;
                      readonly blocksX: number;
                      readonly blocksY: number;
                      readonly rowBytes: number;
                      readonly pitch: number;
                      readonly offset: number;
                      readonly dstMip: number;
                      readonly dstX: number;
                      readonly dstY: number;
                    }> = [];
                    let totalStagingBytes = 0;
                    for (const region of regions) {
                      if (region.srcX % 4 !== 0 || region.srcY % 4 !== 0) {
                        throw new Error("Promoted bc-page gutter crop must be 4px block aligned");
                      }
                      const blocksX = Math.ceil(region.width / 4);
                      const blocksY = Math.ceil(region.height / 4);
                      const rowBytes = blocksX * blockBytes;
                      const pitch = Math.ceil(rowBytes / 256) * 256;
                      const offset = Math.ceil(totalStagingBytes / 256) * 256;
                      copies.push({
                        srcBlockX: region.srcX / 4,
                        srcBlockY: region.srcY / 4,
                        blocksX,
                        blocksY,
                        rowBytes,
                        pitch,
                        offset,
                        dstMip: region.destination.mip,
                        dstX: region.destination.x,
                        dstY: region.destination.y
                      });
                      totalStagingBytes = offset + pitch * blocksY;
                    }
                    const staging = this.graphics.device.createBuffer({
                      label: "TextureResidency/promoted-bc-page",
                      size: Math.max(256, totalStagingBytes),
                      usage: GPUBufferUsage.COPY_SRC,
                      mappedAtCreation: true
                    });
                    const dstBytes = new Uint8Array(staging.getMappedRange());
                    for (const copy of copies) {
                      for (let r = 0; r < copy.blocksY; r++) {
                        const srcAt = ((copy.srcBlockY + r) * srcRowBlocks + copy.srcBlockX) * blockBytes;
                        dstBytes.set(
                          srcBytes.subarray(srcAt, srcAt + copy.rowBytes),
                          copy.offset + r * copy.pitch
                        );
                      }
                    }
                    staging.unmap();
                    let destroyed = false;
                    const destroyStaging = () => {
                      if (destroyed) return;
                      destroyed = true;
                      staging.destroy();
                    };
                    try {
                      await batch((hidden) => {
                        abort.signal.throwIfAborted();
                        if (command.closed || this.destroyed) {
                          throw new Error("Image bootstrap was cancelled before recording");
                        }
                        for (const copy of copies) {
                          hidden.gpu_encoder.copyBufferToTexture(
                            {
                              buffer: staging,
                              offset: copy.offset,
                              bytesPerRow: copy.pitch,
                              rowsPerImage: copy.blocksY
                            },
                            {
                              texture: allocation.segment.texture!,
                              mipLevel: copy.dstMip,
                              origin: { x: copy.dstX, y: copy.dstY, z: allocation.layer }
                            },
                            { width: copy.blocksX * 4, height: copy.blocksY * 4 }
                          );
                        }
                        hidden.observeSubmission({
                          submitted: (completion) => {
                            void completion.then(destroyStaging, destroyStaging);
                          },
                          aborted: destroyStaging,
                          failed: destroyStaging
                        });
                        return "recorded";
                      });
                    } catch (error) {
                      destroyStaging();
                      throw error;
                    }
                  } else {
                    await batch((hidden) => {
                      abort.signal.throwIfAborted();
                      if (command.closed || this.destroyed) {
                        throw new Error("Image bootstrap was cancelled before recording");
                      }
                      const encodeLease = lease.retain();
                      const status = this.transcoder!.recordRegions(hidden, encodeLease, regions);
                      if (status === "needs-drain") {
                        encodeLease.close();
                      }
                      return status;
                    });
                  }
                  this.mipUploads += regions.length;
                  const block = 4;
                  const blockBytes = profile.target === "bc4-r" ? 8 : 16;
                  let bytes = 0;
                  for (const r of regions) {
                    bytes += Math.ceil(r.width / block) * Math.ceil(r.height / block) * blockBytes;
                  }
                  this.uploadBytes += bytes;
                  this.physicalCopyBytes += bytes;
                  this.copyOperations += regions.length;
                } finally {
                  lease.close();
                }
              }
            }
            continue;
          }
          for (const item of items) {
            const leases = await source.read([item.id], abort.signal, 0);
            if (leases.length !== 1) {
              for (const lease of leases) lease.close();
              throw new Error("Image bootstrap requires exactly one lease per resident fragment");
            }
            const lease = leases[0]!;
            try {
              abort.signal.throwIfAborted();
              if (command.closed || this.destroyed) throw new Error("Image bootstrap was cancelled");
              const destinations = (
                profile.mips === "runtime" ? layout.levels : [layout.levels[item.mip]!]
              ).map((level) => ({
                texture: allocation.segment.texture!,
                mip: level.mip,
                layer: allocation.layer,
                x: item.x,
                y: item.y
              }));
              await batch((hidden) => {
                abort.signal.throwIfAborted();
                if (command.closed || this.destroyed) {
                  throw new Error("Image bootstrap was cancelled before recording");
                }
                return profile.target === "r8"
                  ? this.transcoder!.recordExact(hidden, lease, destinations[0]!)
                  : this.transcoder!.record(hidden, lease, destinations);
              });
              this.mipUploads += destinations.length;
              const compressed = layout.format.startsWith("bc");
              const block = compressed ? 4 : 1;
              const blockBytes = compressed ? (profile.target === "bc4-r" ? 8 : 16)
                : layout.format === "r8unorm" ? 1 : layout.format === "r16unorm" ? 2 : 4;
              const bytes =
                profile.mips === "runtime"
                  ? layout.bytesPerLayer
                  : Math.ceil(item.width / block) * Math.ceil(item.height / block) * blockBytes;
              this.uploadBytes += bytes;
              this.physicalCopyBytes += bytes;
              this.copyOperations += destinations.length;
            } finally {
              lease.close();
            }
          }
        }
        if (command.closed || this.destroyed) throw new Error("Image bootstrap was cancelled");
        bootstrap.complete = true;
        command.onFinished.addOne(() => {
          this.committedUploadBytes += entry.product.planes.reduce(
            (sum, plane) => sum + plane.bytesPerLayer,
            0
          );
        });
      })();
      await bootstrap.ready;
    };
    // Bounded CPU readers overlap fetch/decode with the scene owner's serialized
    // GPU batches. The shared release source still bounds transport reads, and
    // preparation credit keeps every decoded item admitted.
    const consume = async (): Promise<void> => {
      try {
        while (next < pending.length) {
          await upload(pending[next++]!);
        }
      } catch (error) {
        abort.abort(error);
        throw error;
      }
    };
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(8, pending.length) }, consume)
    );
    for (const result of results) {
      if (result.status === "rejected") {
        throw abort.signal.aborted ? abort.signal.reason : result.reason;
      }
    }
  }

  stage(materials: readonly StandardMaterial[], command: GPUCommandContext): TextureResidencyStage {
    this.assertCommand(command);
    this.advanceResidencySerial();
    const counts = countMaterials(materials);
    const leaves = new Map<StandardMaterial, readonly Texture[]>();
    const products = new Map<string, ResidentSource>();
    for (const material of counts.keys()) {
      const textures = materialTextureLeaves(material);
      leaves.set(material, textures);
      if (material.transparency_mode === TransparencyMode.AlphaTested) {
        const graph = compileCanonicalMaterial(material).appearance;
        const coverage = selectAppearanceProductProgram(graph, { alpha: graph.outputs.alpha! });
        for (const sample of coverage.samples) {
          const image = sample.binding.texture.image_source;
          if (image) {
            const coverage = image.directory.planes.some((plane) => plane.semantic === "exact-r");
            if (
              ((sample.readMask & 7) !== 0 || ((sample.readMask & 8) !== 0 && !coverage)) &&
              image.directory.planes[0]!.mode === "virtual"
            ) {
              throw new Error("Alpha/UV dependency requires a resident primary plane; recook required");
            }
          }
        }
      }
      for (const texture of textures) {
        const product = this.source(texture);
        products.set(product.identity, product);
        const entry = this.entries.get(product.identity);
        if (entry?.staging && entry.staging !== command) {
          throw new Error("Texture has an uncommitted transaction");
        }
      }
      const prior = this.materials.get(material);
      if (prior?.staging && prior.staging !== command) {
        throw new Error("Material has an uncommitted transaction");
      }
      if (prior?.releasing && prior.releasing !== command) {
        throw new Error("Material has an uncommitted release");
      }
    }
    const fresh = [...products.values()].filter((product) => !this.entries.has(product.identity));
    if (fresh.length > this.freeSlots.length) {
      throw new RangeError("Texture logical descriptor budget exhausted");
    }
    // Zero-recook <=1K POT virtual -> resident 2D array promotion (V2-W1: supports zero-decode bc-page & image).
    const promotedLayouts = new Map<string, ImageTextureResidentLayout>();
    if (
      this.vtSettings.promoteSmallVirtualTextures &&
      this.vtSettings.smallPromotionBudgetBytes > 0
    ) {
      const unaligned = this.graphics.device.features.has("texture-compression-unaligned" as GPUFeatureName);
      let freshVirtualCount = 0;
      for (const product of fresh) {
        const p0 = product.source.directory.planes[0];
        if (p0 && p0.mode === "virtual" && !imagePlaneConstant(p0) && p0.target !== "r8") {
          freshVirtualCount++;
        }
      }
      // Zero-decode "bc-page" promotes up to 1024px across the full budget (256 MiB);
      // legacy AVIF "image" promotes up to 1024px ONLY for compact scenes (<=96 VTs, e.g. Sponza,
      // eliminating the entire 240 MiB VT pool & VT page-table cost) while large legacy AVIF scenes
      // (>96 VTs, e.g. Bistro/Warehouse) stream lazily through VT so startup never stalls.
      const allowLegacySmall = freshVirtualCount <= 96;
      const candidates: Array<{
        product: ResidentSource;
        layout: ImageTextureResidentLayout;
        key: string;
        zeroDecode: boolean;
      }> = [];
      for (const product of fresh) {
        const dir = product.source.directory;
        const p0 = dir.planes[0];
        if (!p0 || p0.mode !== "virtual" || imagePlaneConstant(p0) || p0.target === "r8") continue;
        if (dir.width < 4 || dir.height < 4 || dir.width > 1024 || dir.height > 1024) continue;
        if ((dir.width & (dir.width - 1)) !== 0 || (dir.height & (dir.height - 1)) !== 0) continue;
        if (dir.planes.some((p, idx) => idx > 0 && p.mode === "virtual" && !imagePlaneConstant(p))) continue;
        const tailFirst = imageTailFirst(dir.width, dir.height);
        if (tailFirst >= dir.mipCount || dir.mipCount - tailFirst > IMAGE_TAIL_ORIGINS.length) continue;
        const p0Items = dir.items.filter((it) => it.plane === 0);
        if (p0Items.length === 0) continue;
        // Never promote `ntc-guided-bc` tiles into <=1K resident arrays: MNTC payloads decode exclusively
        // through VirtualTextureResidency's single-kernel FusedMicroNtcGuidedBc7Bc5CS path.
        if (p0Items.some((it) => it.kind === "ntc-guided-bc" || it.kind === "oprc-procedural-bc")) continue;
        const zeroDecode = p0Items.every((it) => it.kind === "bc-page");
        if (!zeroDecode && !allowLegacySmall) continue;
        try {
          const layout = imageTextureResidentLayout(dir, 0, this.graphics.device.limits, unaligned, true);
          candidates.push({ product, layout, key: segmentKey(layout), zeroDecode });
        } catch {
          // Skip if device dimensions disallow.
        }
      }
      // Cap total distinct resident segment keys so promoted <=1K textures fit cleanly inside
      // one unified Uber-Standard Group 3 profile (<= 10 resident banks + <= 5 VT textures <= 15).
      const existingResidentKeys = new Set<string>();
      for (const seg of this.segments) existingResidentKeys.add(seg.key);
      for (const product of fresh) {
        for (const pl of product.planes) existingResidentKeys.add(segmentKey(pl));
      }
      const maxSampled = Number(this.graphics.device.limits.maxSampledTexturesPerShaderStage);
      const maxResidentSegments = Math.max(4, Math.min(10, maxSampled - 7));
      const buckets = new Map<string, typeof candidates>();
      for (const candidate of candidates) {
        let bucket = buckets.get(candidate.key);
        if (!bucket) {
          bucket = [];
          buckets.set(candidate.key, bucket);
        }
        bucket.push(candidate);
      }
      const orderedBuckets = [...buckets.entries()].sort((a, b) => {
        const existingDelta =
          Number(existingResidentKeys.has(b[0])) - Number(existingResidentKeys.has(a[0]));
        if (existingDelta !== 0) return existingDelta;
        if (b[1].length !== a[1].length) return b[1].length - a[1].length;
        return a[1][0]!.layout.bytesPerLayer - b[1][0]!.layout.bytesPerLayer || a[0].localeCompare(b[0]);
      });
      const activeSegmentKeys = new Set(existingResidentKeys);
      let budgetUsed = this.promotedBytes;
      for (const [key, bucket] of orderedBuckets) {
        if (!activeSegmentKeys.has(key) && activeSegmentKeys.size >= maxResidentSegments) {
          continue;
        }
        bucket.sort(
          (a, b) =>
            Number(b.zeroDecode) - Number(a.zeroDecode) ||
            a.product.identity.localeCompare(b.product.identity)
        );
        let promotedInBucket = 0;
        for (const candidate of bucket) {
          if (budgetUsed + candidate.layout.bytesPerLayer > Math.min(this.vtSettings.smallPromotionBudgetBytes, this.graphics.vram_governor?.budgetBytes ?? Infinity)) {
            continue;
          }
          promotedLayouts.set(candidate.product.identity, candidate.layout);
          budgetUsed += candidate.layout.bytesPerLayer;
          promotedInBucket++;
        }
        if (promotedInBucket > 0) {
          activeSegmentKeys.add(key);
        }
      }
      // Guard per-material sampled-texture and 16-bank binding limits before allocation.
      if (promotedLayouts.size > 0) {
        const maxSampled = Number(this.graphics.device.limits.maxSampledTexturesPerShaderStage);
        for (const [material, textures] of leaves) {
          const graph = compileCanonicalMaterial(material).appearance;
          const productTexture = graph.productReads?.some((read) => read.field.constant === undefined) ? 1 : 0;
          const checkFits = (): boolean => {
            const segKeys = new Set<string>();
            const usedKeys = new Set<string>();
            const vtFormats = new Set<GPUTextureFormat>();
            for (const tex of textures) {
              const base = this.source(tex);
              const existing = this.entries.get(base.identity);
              if (existing) {
                for (const pl of existing.planes) segKeys.add(pl.segment.key);
              } else {
                const promo = promotedLayouts.get(base.identity);
                if (promo) segKeys.add(segmentKey(promo));
                for (const pl of base.planes) segKeys.add(segmentKey(pl));
              }
            }
            if (segKeys.size > GPU_TEXTURE_BANK_COUNT) return false;
            for (const sample of graph.samples) {
              const base = this.source(sample.binding.texture);
              const existing = this.entries.get(base.identity);
              const promo = existing ? undefined : promotedLayouts.get(base.identity);
              const planes = existing
                ? existing.product.planes
                : promo
                  ? [promo, ...base.planes]
                  : base.planes;
              const mask = sample.readMask;
              const coverageIdx = planes.findIndex((p) => p.format === "r8unorm");
              const primaryIdx = planes.findIndex((p) => p.plane === 0);
              if (((mask & 7) !== 0 || ((mask & 8) !== 0 && coverageIdx < 0)) && primaryIdx >= 0) {
                usedKeys.add(segmentKey(planes[primaryIdx]!));
              }
              if ((mask & 8) !== 0 && coverageIdx >= 0) {
                usedKeys.add(segmentKey(planes[coverageIdx]!));
              }
              if (!promo && (!existing || existing.virtual)) {
                const image = sample.binding.texture.image_source;
                if (image) {
                  for (const pl of image.directory.planes) {
                    if (pl.mode === "virtual" && !imagePlaneConstant(pl)) {
                      vtFormats.add(imageGpuFormat(pl.semantic));
                    }
                  }
                }
              }
            }
            return usedKeys.size + productTexture + (vtFormats.size ? vtFormats.size + 1 : 0) + 6 <= maxSampled;
          };
          while (!checkFits()) {
            let largestId: string | null = null;
            let largestBytes = -1;
            for (const tex of textures) {
              const id = this.source(tex).identity;
              const promo = promotedLayouts.get(id);
              if (promo && promo.bytesPerLayer > largestBytes) {
                largestBytes = promo.bytesPerLayer;
                largestId = id;
              }
            }
            if (largestId === null) break;
            promotedLayouts.delete(largestId);
          }
        }
      }
      if (promotedLayouts.size > 0) {
        for (let i = 0; i < fresh.length; i++) {
          const base = fresh[i]!;
          const promo = promotedLayouts.get(base.identity);
          if (promo) {
            const promotedProduct: ResidentSource = {
              identity: base.identity,
              source: base.source,
              planes: [promo, ...base.planes]
            };
            fresh[i] = promotedProduct;
            products.set(base.identity, promotedProduct);
          }
        }
      }
    }
    const plans: Segment[] = [];
    const assignments = new Map<string, PlaneAllocation[]>();
    const available = new Map([...this.segments].map((segment) => [segment, [...segment.free]]));
    const groups = new Map<
      string,
      Array<{ product: ResidentSource; index: number; plane: ImageTextureResidentLayout }>
    >();
    for (const product of fresh) {
      assignments.set(product.identity, []);
      product.planes.forEach((plane, index) => {
        const key = segmentKey(plane),
          group = groups.get(key) ?? [];
        group.push({ product, index, plane });
        groups.set(key, group);
      });
    }
    for (const [key, group] of groups) {
      let position = 0;
      for (const [segment, free] of available) {
        if (segment.key !== key) {
          continue;
        }
        while (free.length && position < group.length) {
          const item = group[position++]!;
          assignments.get(item.product.identity)![item.index] = {
            segment,
            layer: free.pop()!,
            layout: item.plane
          };
        }
      }
      while (position < group.length) {
        const length = Math.min(
          group.length - position,
          Number(this.graphics.device.limits.maxTextureArrayLayers) - 1
        );
        if (length <= 0) {
          throw new RangeError("Texture array requires neutral plus live layer");
        }
        const plane = group[position]!.plane;
        const segment: Segment = {
          id: this.nextSegmentId++,
          key,
          plane,
          capacity: length + 1,
          bytes: plane.bytesPerLayer * (length + 1),
          free: Array.from({ length }, (_, index) => length - index)
        };
        plans.push(segment);
        for (let layer = 1; layer <= length; layer++) {
          const item = group[position++]!;
          assignments.get(item.product.identity)![item.index] = { segment, layer, layout: item.plane };
        }
      }
    }
    // Full lit descriptor admission is CPU-only, before allocation or writes.
    for (const [material, textures] of leaves) {
      const allocations = new Map(
        textures.map((texture) => [
          texture,
          this.entries.get(this.source(texture).identity)?.planes ??
            assignments.get(this.source(texture).identity)!
        ])
      );
      const tuple = new Set(
        [...allocations.values()].flatMap((planes) => planes.map((plane) => plane.segment))
      );
      if (tuple.size > GPU_TEXTURE_BANK_COUNT) {
        this.failures++;
        throw new RangeError(`Material '${material.name}' exceeds 16 local slots`);
      }
      const graph = compileCanonicalMaterial(material).appearance,
        used = new Set<Segment>(),
        samplers = new Set<string>();
      for (const sample of graph.samples) {
        const baseProduct = this.source(sample.binding.texture);
        const existingEntry = this.entries.get(baseProduct.identity);
        const product = existingEntry?.product ?? products.get(baseProduct.identity) ?? baseProduct;
        const planes = allocations.get(sample.binding.texture)!;
        if (
          (sample.readMask & 8) !== 0 &&
          product.source.directory.planes.some(
            (plane) => plane.semantic === "exact-r" && plane.mode !== "resident"
          )
        ) {
          throw new Error("Material exact alpha requires a resident coverage plane; recook required");
        }
        const mask = sample.readMask;
        const coverage = product.planes.findIndex((plane) => plane.format === "r8unorm");
        const primary = product.planes.findIndex((plane) => plane.plane === 0);
        if (((mask & 7) !== 0 || ((mask & 8) !== 0 && coverage < 0)) && primary >= 0) {
          used.add(planes[primary]!.segment);
        }
        if ((mask & 8) !== 0 && coverage >= 0) used.add(planes[coverage]!.segment);
        const sampler = encodeSamplerClass({
          wrapS: sample.binding.sampler[4],
          wrapT: sample.binding.sampler[5],
          minFilter: sample.binding.sampler[1],
          magFilter: sample.binding.sampler[2],
          image_source: sample.binding.texture.image_source
        } as Texture);
        samplers.add(
          String(
            sampler.value &
              (GPU_MATERIAL_VISIBILITY_SAMPLER.AddressMask |
                (GPU_MATERIAL_VISIBILITY_SAMPLER.AddressMask <<
                  GPU_MATERIAL_VISIBILITY_SAMPLER.AddressVBits) |
                GPU_MATERIAL_VISIBILITY_SAMPLER.LinearBit)
          )
        );
      }
      const productTexture = graph.productReads?.some((read) => read.field.constant === undefined) ? 1 : 0;
      const virtualFormats = new Set(
        graph.samples.flatMap((sample) => {
          const image = sample.binding.texture.image_source;
          if (!image) return [];
          const existing = this.entries.get(image.identity);
          if (existing ? !existing.virtual : promotedLayouts.has(image.identity)) return [];
          return (
            image.directory.planes
              .filter((plane) => plane.mode === "virtual" && !imagePlaneConstant(plane))
              .map((plane) => imageGpuFormat(plane.semantic)) ?? []
          );
        })
      );
      if (
        // Final Pixel providers: Visibility, three IBL, VSM depth and AO.
        // Solar/GI share the existing directory, with no sampled binding.
        used.size + productTexture + (virtualFormats.size ? virtualFormats.size + 1 : 0) + 6 >
          Number(this.graphics.device.limits.maxSampledTexturesPerShaderStage) ||
        samplers.size + 2 > Number(this.graphics.device.limits.maxSamplersPerShaderStage)
      ) {
        this.failures++;
        throw new RangeError(
          `Material '${material.name}' full native descriptor exceeds negotiated limits before allocation`
        );
      }
    }
    if (
      this.allocated + plans.reduce((sum, segment) => sum + segment.bytes, 0) >
      TEXTURE_RESIDENCY_BUDGET_BYTES
    ) {
      throw new RangeError("Texture transaction peak budget exceeded");
    }
    const created: Entry[] = [];
    const retained: Array<{
      material: StandardMaterial;
      entry: MaterialEntry;
      prior?: MaterialEntry;
      count: number;
      created: boolean;
    }> = [];
    let rolledBack = false;
    let publicationMaterials: readonly StandardMaterial[] | undefined;
    const rollback = () => {
      if (rolledBack || this.destroyed) {
        return;
      }
      rolledBack = true;
      if (publicationMaterials) this.publications.delete(publicationMaterials);
      this.advanceResidencySerial();
      for (const operation of retained.reverse()) {
        if (operation.created) {
          if (this.materials.get(operation.material) === operation.entry) {
            if (operation.prior) {
              this.materials.set(operation.material, operation.prior);
            } else {
              this.materials.delete(operation.material);
            }
          }
          for (const entry of operation.entry.entries) {
            entry.refs--;
            if (entry.refs === 0 && !created.includes(entry)) {
              this.retireEntry(entry, this.graphics.device.queue.onSubmittedWorkDone());
            }
          }
          this.releaseSet(operation.entry.set);
        } else {
          operation.entry.refs -= operation.count;
          operation.entry.staging = undefined;
        }
      }
      for (const entry of created) {
        if (this.entries.get(entry.product.identity) === entry) {
          this.entries.delete(entry.product.identity);
        }
        entry.staging = undefined;
        this.quarantined.add(entry);
      }
      this.cachedBindings = undefined;
      // A publication abort does not stop an already submitted hidden batch.
      // Do not return its destination layers while its producer is unwinding.
      const producersStopped = Promise.all(
        created.map((entry) =>
          entry.bootstrap?.ready.then(
            () => undefined,
            () => undefined
          )
        )
      );
      void producersStopped
        .then(() => this.graphics.device.queue.onSubmittedWorkDone())
        .then(() =>
          Promise.all(
            created.map((entry) =>
              entry.virtual ? this.virtualValue?.release(entry.product.source, Promise.resolve()) : undefined
            )
          )
        )
        .then(
          () => {
            if (this.destroyed) {
              return;
            }
            for (const entry of created) {
              this.quarantined.delete(entry);
              this.freeEntry(entry);
            }
            for (const segment of plans) {
              this.reclaim(segment);
            }
          },
          () => {
            /* Rejected fence never grants reuse; destruction owns loss cleanup. */
          }
        );
    };
    command.onAborted.addOne(rollback);
    try {
      for (const segment of plans) {
        segment.texture = this.graphics.device.createTexture({
          label: `TextureResidency/${segment.id}/${segment.key}`,
          size: [segment.plane.width, segment.plane.height, segment.capacity],
          format: segment.plane.format,
          mipLevelCount: segment.plane.mipCount,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC |
            (!segment.plane.format.startsWith("bc") && segment.plane.format !== "r8unorm" ? GPUTextureUsage.RENDER_ATTACHMENT : 0)
        });
        this.segments.add(segment);
        this.allocated += segment.bytes;
        this.peak = Math.max(this.peak, this.allocated);
        segment.view = segment.texture.createView({ dimension: "2d-array" });
        segment.accounting = this.graphics.resource_accounting?.created({
          kind: "texture",
          category: "resident",
          owner: "TextureResidency",
          bytes: segment.bytes,
          label: segment.texture.label
        });
      }
      // Group up to 3 same-dimension fresh virtual PBR sources per material into
      // shared rgba16uint page-table rows (.r/.g/.b) before staging singletons.
      const stagedVirtualRoutes = new Map<ImageTextureSource, ReadonlyMap<number, VirtualTextureRoute>>();
      const freshVirtualSet = new Set<ImageTextureSource>();
      for (const product of fresh) {
        if (
          !promotedLayouts.has(product.identity) &&
          product.source.directory.planes.some(
            (plane) => plane.mode === "virtual" && !imagePlaneConstant(plane)
          )
        ) {
          freshVirtualSet.add(product.source);
        }
      }
      if (freshVirtualSet.size > 0) {
        const vt = (this.virtualValue ??= new VirtualTextureResidency(
          this.graphics,
          this.vtSettings
        ));
        const linearDemand = new Map<GPUTextureFormat, number>();
        const poolDemand = new Map<GPUTextureFormat, { sources: number; totalPages: number }>();
        for (const src of freshVirtualSet) {
          const dir = src.directory;
          const approxPages = Math.max(1, Math.ceil(dir.width / 128) * Math.ceil(dir.height / 128));
          for (const pl of dir.planes) {
            if (pl.mode !== "virtual" || imagePlaneConstant(pl)) continue;
            const fmt = imageGpuFormat(pl.semantic);
            const entry = poolDemand.get(fmt);
            if (entry) {
              entry.sources += 1;
              entry.totalPages += approxPages;
            } else {
              poolDemand.set(fmt, { sources: 1, totalPages: approxPages });
            }
            if (fmt === "bc5-rg-unorm" || fmt === "bc7-rgba-unorm") {
              linearDemand.set(fmt, (linearDemand.get(fmt) ?? 0) + approxPages);
            }
          }
        }
        if (linearDemand.size > 0) {
          vt.setLinearPoolDemandHint(linearDemand);
        }
        if (poolDemand.size > 0) {
          vt.setPoolDemandHint(poolDemand);
        }
        const grouped = new Set<ImageTextureSource>();
        const semanticOrder = (src: ImageTextureSource): number => {
          const sem = src.directory.planes[0]?.semantic;
          if (sem === "color-rgb" || sem === "color-rgba") return 0;
          if (sem === "normal-xy" || sem === "data-rg") return 1;
          if (sem === "data-rgb" || sem === "data-rgba") return 2;
          return 3;
        };
        const isMicroNtcSource = (src: ImageTextureSource): boolean =>
          src.directory.items.some(
            (it) => it.plane === 0 && (it.kind === "ntc-guided-bc" || it.kind === "oprc-procedural-bc")
          );
        for (const textures of leaves.values()) {
          const ntcBuckets = new Map<string, ImageTextureSource[]>();
          const stdBuckets = new Map<string, ImageTextureSource[]>();
          const seenInMat = new Set<ImageTextureSource>();
          for (const tex of textures) {
            const src = tex.image_source;
            if (!src || !freshVirtualSet.has(src) || grouped.has(src) || seenInMat.has(src)) continue;
            seenInMat.add(src);
            const dir = src.directory;
            const p0 = dir.planes[0];
            if (!p0 || p0.mode !== "virtual" || imagePlaneConstant(p0)) continue;
            if (dir.planes.some((p, idx) => idx > 0 && p.mode === "virtual" && !imagePlaneConstant(p))) {
              continue;
            }
            const key = `${dir.width}x${dir.height}/${dir.mipCount}/${imageTailFirst(dir.width, dir.height)}`;
            const targetBuckets = isMicroNtcSource(src) ? ntcBuckets : stdBuckets;
            const list = targetBuckets.get(key) ?? [];
            list.push(src);
            targetBuckets.set(key, list);
          }
          // Stage 3-plane PBR `ntc-guided-bc` triples in canonical [Plane0=color, Plane1=normal-xy, Plane2=data-rgb]
          // order first so VirtualTextureResidency.stageGroup creates a groupedNtc SharedTableGroup.
          for (const list of ntcBuckets.values()) {
            const p0 = list.find((s) => semanticOrder(s) === 0);
            const p1 = list.find((s) => semanticOrder(s) === 1);
            const p2 = list.find((s) => semanticOrder(s) === 2);
            if (p0 && p1 && p2) {
              const triple = [p0, p1, p2];
              const routes = vt.stageGroup(triple, command);
              for (const [src, routeMap] of routes) {
                stagedVirtualRoutes.set(src, routeMap);
                grouped.add(src);
              }
            }
          }
          for (const list of stdBuckets.values()) {
            list.sort((a, b) => semanticOrder(a) - semanticOrder(b));
            for (let i = 0; i + 1 < list.length; i += 3) {
              const chunk = list.slice(i, Math.min(i + 3, list.length));
              if (chunk.length < 2) break;
              const routes = vt.stageGroup(chunk, command);
              for (const [src, routeMap] of routes) {
                stagedVirtualRoutes.set(src, routeMap);
                grouped.add(src);
              }
            }
          }
        }
        for (const src of freshVirtualSet) {
          if (!grouped.has(src)) {
            stagedVirtualRoutes.set(src, vt.stage(src, command));
          }
        }
      }
      for (const product of fresh) {
        const planes = assignments.get(product.identity)!;
        for (const plane of planes) {
          if (!plane.segment.free.includes(plane.layer)) {
            throw new Error("Texture reservation changed after admission");
          }
        }
        const needsTranscoder = planes.some((p) => {
          const planeItems = product.source.directory.items.filter((it) => it.plane === p.layout.plane);
          return !planeItems.every((it) => it.kind === "bc-page");
        });
        if (needsTranscoder && !this.transcoder) {
          throw new Error("Prepare image pipelines before staging scene resources");
        }
        const promotedLayout = promotedLayouts.get(product.identity);
        const virtual = promotedLayout ? undefined : stagedVirtualRoutes.get(product.source);
        const slot = this.freeSlots.pop()!;
        const entry: Entry = {
          product,
          ...(virtual ? { virtual } : {}),
          ...(promotedLayout
            ? { promotedVirtual: true, promotedBytes: promotedLayout.bytesPerLayer }
            : {}),
          planes,
          slot,
          generation: this.generations[slot]!,
          refs: 0,
          retirement: 0,
          revision: this.nextRevision++,
          minMip: 0,
          staging: command
        };
        if (promotedLayout) {
          this.promotedBytes += promotedLayout.bytesPerLayer;
        }
        {
          command.onBeforeFinish.addOne(() => {
            if (!entry.bootstrap?.complete) {
              throw new Error("Scene cannot publish before mandatory texture/tail upload completes");
            }
          });
        }
        for (const plane of planes) {
          const index = plane.segment.free.indexOf(plane.layer);
          plane.segment.free.splice(index, 1);
        }
        this.entries.set(product.identity, entry);
        created.push(entry);
      }
      for (const [material, count] of counts) {
        const prior = this.materials.get(material);
        if (prior && prior.refs > 0 && sameTextures(prior.textures, leaves.get(material)!)) {
          prior.refs += count;
          prior.staging = command;
          retained.push({ material, entry: prior, count, created: false });
          continue;
        }
        const textures = leaves.get(material)!,
          entries = [...new Set(textures.map((texture) => this.entries.get(this.source(texture).identity)!))];
        const tuple = [...new Set(entries.flatMap((entry) => entry.planes.map((plane) => plane.segment)))];
        const set = this.retainSet(tuple);
        for (const entry of entries) {
          entry.refs++;
          entry.retirement++;
        }
        const entry: MaterialEntry = {
          refs: count,
          entries,
          textures,
          set,
          retirement: 0,
          pendingReleases: 0,
          staging: command
        };
        this.materials.set(material, entry);
        retained.push({ material, entry, prior, count, created: true });
      }
      this.cachedBindings = undefined;
      command.onFinished.addOne(() => {
        if (this.destroyed || rolledBack) {
          return;
        }
        for (const entry of created) {
          entry.staging = undefined;
          this.descriptors.set(entry.slot, entry);
        }
        for (const operation of retained) {
          operation.entry.staging = undefined;
        }
        this.onPublicationChanged.emit();
      });
      const refs = new Map<Texture, number>(),
        publications = new Map<Texture, TextureSurfacePublication>();
      const routes = new Map<StandardMaterial, ReadonlyMap<Texture, number>>(),
        materialSets = new Map<StandardMaterial, number>();
      for (const material of counts.keys()) {
        const owner = this.materials.get(material)!,
          local = new Map<Texture, number>();
        materialSets.set(material, owner.set.id);
        for (const texture of owner.textures) {
          const entry = this.entries.get(this.source(texture).identity)!,
            primary = entry.planes.find((plane) => plane.layout.plane === 0);
          const bank = owner.set.bankDescriptors.findIndex(
            (descriptor) => descriptor.segment === primary?.segment.id
          );
          local.set(
            texture,
            primary && !entry.virtual ? encodeGpuTextureRef(bank, primary.layer, 0) : GPU_TEXTURE_REF_INVALID
          );
          refs.set(texture, encodeTextureHandle(entry.slot, entry.generation));
          const ci = entry.product.planes.findIndex((plane) => plane.format === "r8unorm"),
            coverage = ci < 0 ? undefined : entry.planes[ci]!;
          publications.set(
            texture,
            Object.freeze({
              ...(entry.virtual ? { virtual: this.virtualRoute(texture, entry) } : {}),
              slot: entry.slot,
              generation: entry.generation,
              revision: entry.revision,
              get currentRevision() {
                return entry.revision;
              },
              get currentMinimumMip() {
                return entry.minMip;
              },
              ...(coverage ? { coverage: { segment: coverage.segment.id, layer: coverage.layer } } : {})
            })
          );
        }
        routes.set(material, local);
      }
      const residency = this;
      publicationMaterials = Object.freeze([...materials]);
      const capturedMaterials = publicationMaterials;
      this.publications.set(
        publicationMaterials,
        new Map(retained.map((operation) => [operation.material, operation.entry]))
      );
      return Object.freeze({
        materials: publicationMaterials,
        get bindings() {
          return residency.bindings();
        },
        materialBindingSetIds: materialSets,
        textureRefs: refs,
        materialTextureRoutingRefs: routes,
        get textureMipRanges() {
          return residency.mipRanges(capturedMaterials);
        },
        surfacePublications: publications
      });
    } catch (error) {
      rollback();
      if (!command.closed) {
        command.abort(error);
      }
      throw error;
    }
  }

  /** Retains exact allocations through the final query-consumer fence. */
  retainQuery(publications: ReadonlyMap<Texture, TextureSurfacePublication>): TextureQueryLease {
    this.assertAlive();
    const entries = new Set<Entry>();
    for (const publication of publications.values()) {
      const entry = this.descriptors.get(publication.slot);
      if (
        entry === undefined ||
        entry.generation !== publication.generation ||
        entry.staging !== undefined ||
        entry.refs === 0
      ) {
        throw new Error("Query textures require a committed resident material tuple");
      }
      entries.add(entry);
    }
    for (const entry of entries) {
      entry.refs++;
    }
    let released = false;
    let poisoned = false;
    const owner = this;
    const release = () => {
      // A rejected completion is not permission to recycle a physical layer.
      // Keep these references until the residency owner tears down the device.
      if (released || poisoned) {
        return;
      }
      released = true;
      if (this.destroyed) {
        return;
      }
      for (const entry of entries) {
        entry.refs--;
        if (entry.refs === 0) {
          this.retireEntry(entry, Promise.resolve());
        }
      }
    };
    return Object.freeze({
      get valid() {
        return !released && !poisoned && !owner.destroyed;
      },
      release,
      releaseAfter: async (completion: PromiseLike<void>) => {
        try {
          await completion;
        } catch (error) {
          poisoned = true;
          throw error;
        }
        release();
      }
    });
  }

  release(materials: readonly StandardMaterial[], command: GPUCommandContext): void {
    this.assertCommand(command);
    const counts = countMaterials(materials);
    const owners = new Map<StandardMaterial, MaterialEntry>();
    const publication = this.publicationOwners(materials);
    for (const [material, count] of counts) {
      const owner = publication.get(material);
      if (!owner || owner.refs - owner.pendingReleases < count) {
        throw new Error("Texture material release underflow");
      }
      if (owner.staging && owner.staging !== command) {
        throw new Error("Texture material has an uncommitted transaction");
      }
      if (owner.releasing && owner.releasing !== command) {
        throw new Error("Texture material has an uncommitted release");
      }
      owners.set(material, owner);
    }
    for (const [material, count] of counts) {
      owners.get(material)!.pendingReleases += count;
      owners.get(material)!.releasing = command;
    }
    command.onAborted.addOne(() => {
      for (const [material, count] of counts) {
        const owner = owners.get(material)!;
        owner.pendingReleases -= count;
        if (owner.pendingReleases === 0) {
          owner.releasing = undefined;
        }
      }
    });
    command.onFinished.addOne(() => {
      if (this.destroyed) {
        return;
      }
      for (const [material, count] of counts) {
        const owner = owners.get(material)!;
        owner.pendingReleases -= count;
        if (owner.pendingReleases === 0) {
          owner.releasing = undefined;
        }
        owner.refs -= count;
        if (owner.refs !== 0) {
          continue;
        }
        const generation = ++owner.retirement;
        for (const entry of owner.entries) {
          entry.refs--;
          if (entry.refs !== 0) {
            continue;
          }
          this.retireEntry(entry, command.gpuDone);
        }
        void command.gpuDone.then(
          () => {
            if (this.destroyed || owner.refs !== 0 || owner.retirement !== generation) {
              return;
            }
            if (this.materials.get(material) === owner) {
              this.materials.delete(material);
            }
            this.releaseSet(owner.set);
            this.cachedBindings = undefined;
            this.onPublicationChanged.emit();
          },
          () => {
            /* Device destruction owns loss cleanup. */
          }
        );
      }
    });
  }
  bindings(): TextureResidencyBindings {
    this.assertAlive();
    return (this.cachedBindings ??= Object.freeze({
      textureCapacity: TEXTURE_HANDLE_MAX_SLOT,
      bindingSets: Object.freeze(
        [...this.sets.values()].map((value) => value.set).sort((a, b) => a.id - b.id)
      )
    }));
  }
  /** Scalar owner epoch for material consumers; no ledger/bank enumeration. */
  get publicationRevision(): number {
    return this.nextRevision;
  }
  /** No bank/ledger allocation; only queried by active refinement observation. */
  fullyResident(materials: readonly StandardMaterial[]): boolean {
    const cached = this.residencyQueries.get(materials);
    if (cached?.serial === this.residencySerial) return cached.ready;
    let ready = true;
    const publication = this.publicationOwners(materials);
    for (const material of materials) {
      for (const entry of publication.get(material)!.entries) {
        if (entry.staging) {
          ready = false;
          break;
        }
      }
      if (!ready) break;
    }
    this.residencyQueries.set(materials, { serial: this.residencySerial, ready });
    return ready;
  }

  private advanceResidencySerial(): void {
    if (this.residencySerial === Number.MAX_SAFE_INTEGER)
      throw new RangeError("Texture residency revision exhausted");
    this.residencySerial++;
  }
  descriptor(reference: number): TextureResidencyDescriptor | null {
    const handle = decodeTextureHandle(reference),
      entry = handle ? this.descriptors.get(handle.slot) : undefined;
    if (!entry || entry.generation !== handle!.generation) {
      return null;
    }
    const plane = entry.planes[0];
    if (!plane) {
      return null;
    }
    const metadata = entry.product.source.directory;
    return {
      slot: entry.slot,
      generation: entry.generation,
      formatClass: plane.segment.plane.format,
      sizeClass: plane.segment.plane.width,
      segment: plane.segment.id,
      layer: plane.layer,
      logicalSize: [metadata.width, metadata.height],
      uvScaleBias: [1, 1, 0, 0],
      residentMipRange: [entry.minMip, plane.segment.plane.mipCount - 1]
    };
  }
  private mipRanges(materials: readonly StandardMaterial[]): ReadonlyMap<Texture, readonly [number, number]> {
    const result = new Map<Texture, readonly [number, number]>();
    const publication = this.publicationOwners(materials);
    for (const material of materials) {
      for (const texture of publication.get(material)!.textures) {
        const entry = this.entries.get(this.source(texture).identity);
        if (entry) {
          result.set(texture, [entry.minMip, entry.product.source.directory.mipCount - 1]);
        }
      }
    }
    return result;
  }
  private publicationOwners(
    materials: readonly StandardMaterial[]
  ): ReadonlyMap<StandardMaterial, MaterialEntry> {
    const publication = this.publications.get(materials);
    if (!publication) throw new Error("Texture lifetime requires its captured material publication");
    return publication;
  }
  evidence() {
    const entries = [...this.entries.values(), ...this.quarantined],
      live = entries.filter((entry) => entry.refs > 0),
      retired = entries.filter((entry) => entry.refs === 0);
    const bytes = (values: Entry[]) =>
      values.reduce(
        (sum, entry) =>
          sum + entry.planes.reduce((total, plane) => total + plane.segment.plane.bytesPerLayer, 0),
        0
      );
    const distribution = new Map<GPUTextureFormat, { residentTextureCount: number; residentBytes: number }>();
    for (const entry of live) {
      for (const plane of entry.product.planes) {
        const value = distribution.get(plane.format) ?? { residentTextureCount: 0, residentBytes: 0 };
        value.residentTextureCount++;
        value.residentBytes += plane.bytesPerLayer;
        distribution.set(plane.format, value);
      }
    }
    const packageSegments = [...this.segments].map((segment) => {
      let resident = 0,
        retiring = 0;
      for (const entry of entries) {
        for (const plane of entry.planes) {
          if (plane.segment === segment) {
            if (entry.refs > 0) {
              resident++;
            } else {
              retiring++;
            }
          }
        }
      }
      return {
        segment: segment.id,
        format: segment.plane.format,
        width: segment.plane.width,
        height: segment.plane.height,
        mipLevelCount: segment.plane.mipCount,
        allocatedCapacity: segment.capacity,
        residentTextureCount: resident,
        retiringTextureCount: retiring,
        freeLayerCount: segment.free.length,
        allocatedBytes: segment.bytes
      };
    });
    return {
      schemaVersion: 8 as const,
      virtual: this.virtualValue?.evidence() ?? null,
      textureCapacity: TEXTURE_HANDLE_MAX_SLOT,
      residentTextureCount: live.length,
      retiringTextureCount: retired.length,
      pendingTextureCount: live.filter((entry) => entry.staging).length,
      imageEncoding: this.transcoder?.evidence() ?? null,
      uploadCopyOperations: this.copyOperations,
      physicalCopyBytes: this.physicalCopyBytes,
      committedUploadBytes: this.committedUploadBytes,
      quarantinedTextureCount: this.quarantined.size,
      allocatedBytes: this.allocated,
      allocatedPeakBytes: this.peak,
      physicalAllocatedBytes: this.allocated,
      transactionPeakBytes: this.peak,
      descriptorBytes: 0,
      residentTextureBytes: bytes(live),
      retiringTextureBytes: bytes(retired),
      retiringBytes: bytes(retired),
      logicalResidentBytes: bytes(live),
      rgbaEquivalentResidentBytes: live.reduce(
        (sum, entry) =>
          sum + (entry.product.source.directory.width * entry.product.source.directory.height * 4 * 4) / 3,
        0
      ),
      uploadBytes: this.uploadBytes,
      copyBytes: this.uploadBytes,
      formatDistribution: [...distribution].map(([format, value]) => ({ format, ...value })),
      bankGrowCount: this.nextSegmentId - 1,
      cookedResidentTextureCount: live.length,
      compressedResidentTextureCount: live.filter((entry) =>
        entry.product.planes.some((plane) => plane.format.startsWith("bc"))
      ).length,
      segmentCount: this.segments.size,
      bindingSetCount: this.sets.size,
      bindingSlotUtilization: this.sets.size
        ? [...this.sets.values()].reduce((sum, value) => sum + value.set.textureBanks.length, 0) /
          (this.sets.size * GPU_TEXTURE_BANK_COUNT)
        : 0,
      bindingSetPreflightFailures: this.failures,
      highResolutionArrayAllocated: packageSegments.some((segment) => segment.width > 256),
      banks: [],
      packageSegments,
      textureLedger: entries.flatMap((entry) =>
        entry.planes.map((plane, index) => ({
          assetIdentity: entry.product.identity,
          sourceUri: entry.product.source.url,
          state: entry.refs > 0 ? "resident" : "retiring",
          refCount: entry.refs,
          bankClass: index,
          segment: plane.segment.id,
          layer: plane.layer,
          sourceWidth: entry.product.source.directory.width,
          sourceHeight: entry.product.source.directory.height,
          decodedWidth: entry.product.source.directory.width,
          decodedHeight: entry.product.source.directory.height,
          gpuWidth: plane.segment.plane.width,
          gpuHeight: plane.segment.plane.height,
          format: plane.segment.plane.format,
          mipLevelCount: plane.segment.plane.mipCount,
          minimumResidentMip: entry.minMip,
          logicalBytes: entry.product.source.directory.width * entry.product.source.directory.height * 4,
          residentBytes: plane.segment.plane.bytesPerLayer,
          allocatedBytes: plane.segment.plane.bytesPerLayer
        }))
      ),
      privateSubmitCount: 0,
      mipUploadCount: this.mipUploads
    };
  }
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.virtualValue?.destroy();
    this.onPublicationChanged.clear();
    for (const segment of this.segments) {
      this.destroySegment(segment);
    }
    this.entries.clear();
    this.quarantined.clear();
    this.materials.clear();
    this.descriptors.clear();
    this.sets.clear();
    this.cachedBindings = undefined;
  }
  private retainSet(segments: readonly Segment[]): TextureBindingSet {
    const key = segments.map((segment) => segment.id).join(",");
    let owner = this.sets.get(key);
    if (!owner) {
      const id = this.freeSetIds.pop() ?? this.nextSetId++;
      const set: TextureBindingSet = Object.freeze({
        id,
        generation: this.nextRevision++,
        textureBanks: Object.freeze(segments.map((segment) => segment.view!)),
        bankDescriptors: Object.freeze(
          segments.map((segment, bindingSlot) => ({
            bindingSlot,
            formatClass: segment.plane.format,
            sizeClass: segment.plane.width,
            segment: segment.id
          }))
        ),
        textureBankMask: (1 << segments.length) - 1 || 1
      });
      owner = { set, refs: 0 };
      this.sets.set(key, owner);
    }
    owner.refs++;
    return owner.set;
  }
  private releaseSet(set: TextureBindingSet): void {
    for (const [key, owner] of this.sets) {
      if (owner.set === set) {
        if (--owner.refs === 0) {
          this.sets.delete(key);
          this.freeSetIds.push(set.id);
        }
        return;
      }
    }
  }
  private freeEntry(entry: Entry): void {
    if (entry.promotedBytes) {
      this.promotedBytes = Math.max(0, this.promotedBytes - entry.promotedBytes);
    }
    if (entry.virtual && this.virtualValue) {
      const virtual = this.virtualValue;
      virtual.releaseCompleted(entry.product.source);
      if (virtual.sourceCount === 0 && this.virtualValue === virtual) {
        virtual.destroy();
        this.virtualValue = null;
      }
    }
    this.descriptors.delete(entry.slot);
    this.generations[entry.slot] = nextTextureHandleGeneration(entry.generation);
    this.freeSlots.push(entry.slot);
    for (const plane of entry.planes) {
      plane.segment.free.push(plane.layer);
      this.reclaim(plane.segment);
    }
  }
  private retireEntry(entry: Entry, fence: Promise<void>): void {
    const retirement = ++entry.retirement;
    void fence.then(
      () => {
        if (
          this.destroyed ||
          entry.refs !== 0 ||
          entry.retirement !== retirement ||
          this.entries.get(entry.product.identity) !== entry
        ) {
          return;
        }
        this.entries.delete(entry.product.identity);
        this.freeEntry(entry);
      },
      () => {
        /* Rejected completion never grants reuse. */
      }
    );
  }
  private reclaim(segment: Segment): void {
    if (segment.free.length === segment.capacity - 1 && this.segments.has(segment)) {
      this.destroySegment(segment);
    }
  }
  private destroySegment(segment: Segment): void {
    if (!this.segments.delete(segment)) {
      return;
    }
    segment.texture?.destroy();
    if (segment.accounting) {
      this.graphics.resource_accounting?.destroyed(segment.accounting);
    }
    this.allocated -= segment.bytes;
  }
  private assertAlive(): void {
    if (this.destroyed) {
      throw new Error("TextureResidency destroyed");
    }
  }
  private assertCommand(command: GPUCommandContext): void {
    this.assertAlive();
    if (command.closed || command.device !== this.graphics.device) {
      throw new Error("Texture Residency requires an open same-device transaction");
    }
  }
}
export type TextureResidencyEvidence = ReturnType<TextureResidency["evidence"]>;
function countMaterials(materials: readonly StandardMaterial[]) {
  const counts = new Map<StandardMaterial, number>();
  for (const material of materials) {
    counts.set(material, (counts.get(material) ?? 0) + 1);
  }
  return counts;
}
function segmentKey(plane: ImageTextureResidentLayout) {
  return `${plane.format}/${plane.width}/${plane.height}/${plane.mipCount}`;
}
function sameTextures(a: readonly Texture[], b: readonly Texture[]) {
  return a.length === b.length && a.every((texture, index) => texture === b[index]);
}
