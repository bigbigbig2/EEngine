import { DrawSide, TransparencyMode } from "../../material/enums.js";
import { StandardMaterial } from "../../material/StandardMaterial.js";
import { TextureImage, Texture } from "../../texture/Texture.js";
import { TextureFilterType } from "../../texture/TextureFilterType.js";
import type { GeometryProductDescriptorV1 } from "../geometry-product/GeometryProductV1.js";
import {
  buildVirtualGeometrySceneSourceV1,
  type VirtualGeometrySceneInstanceV1,
  type VirtualGeometrySceneSourceOptionsV1,
  type VirtualGeometrySceneSourceResultV1
} from "../geometry-product/VirtualGeometrySceneSourceV1.js";
import type { WebCookSceneCatalogSnapshot } from "./WebCookClient.js";
import type { VirtualGeometryGeometryProfile } from "../../gpu/GpuRenderWorld.js";
import { OEGPACK_V4_ASSET_STRIDE } from "../GeometryAbiV4.js";
import { compileMaterialUsage, type MaterialUsage } from "../MaterialUsage.js";

export type WebCookSceneSourceOptions = VirtualGeometrySceneSourceOptionsV1 & {
  /** Map geometry and instances without reading authored images or materials. */
  readonly geometryOnly?: boolean;
  /** Use one lit material while preserving all geometry for diagnosis. */
  readonly singleLitMaterial?: boolean;
  /** Preserve authored material factors while omitting textures for diagnosis. */
  readonly skipAuthoredTextures?: boolean;
  /** Catalog primitive indices represented by the Product asset table. */
  readonly sceneAssetIndices?: readonly number[];
  /**
   * Shared decode/residency cache for authored textures, keyed by source image,
   * sampler and color/mipmap usage.
   *
   * A Product replacement maps the same authored images a second time while the
   * previous revision is still resident. Without sharing, both revisions hold
   * distinct `Texture` objects for identical bytes, which doubles the
   * texture layers a bank must hold and can exhaust a size class outright.
   * Texture residency is reference counted, so a shared texture stays resident
   * until the last revision using it is released.
   */
  readonly textureCache?: Map<string, Promise<Texture>>;
  /** Negotiated GPU dimension limit for decoded authored images. */
  /** Optional diagnostic timing for this Product's material mapping. */
  readonly onMappingTiming?: (timing: WebCookSceneMappingTiming) => void;
};
export interface WebCookSceneMappingTiming {
  readonly textureCacheHits: number;
  readonly textureCacheMisses: number;
  readonly imageReadMs: number;
  readonly imageDecodeMs: number;
}
export type WebCookSceneSourceResult = VirtualGeometrySceneSourceResultV1;
export type WebCookImageReader = (
  imageIndex: number,
  signal?: AbortSignal
) => Promise<{ readonly bytes: ArrayBuffer; readonly mimeType?: string }>;

/**
 * Web Runtime Cooker producer adapter: maps a Cook catalog revision plus the
 * Product asset dictionary onto the producer-neutral Scene source builder.
 *
 * The Web cooker emits one Product asset per canonical domain. A subset
 * bootstrap carries an explicit catalog-index mapping; the mapping is metadata
 * only and never changes the immutable Product binary ABI.
 */
export function createWebCookSceneSource(
  catalog: WebCookSceneCatalogSnapshot,
  descriptor: GeometryProductDescriptorV1,
  options: WebCookSceneSourceOptions = {}
): WebCookSceneSourceResult {
  const assetCount = descriptor.assetRecords.byteLength / OEGPACK_V4_ASSET_STRIDE;
  if (assetCount === 0) throw new Error("The Web Cook Product asset dictionary must not be empty");
  const catalogIndices =
    options.sceneAssetIndices === undefined
      ? Array.from({ length: assetCount }, (_, index) => index)
      : [...options.sceneAssetIndices];
  if (
    catalogIndices.length !== assetCount ||
    catalogIndices.some(
      (index) => !Number.isSafeInteger(index) || index < 0 || index >= catalog.primitives.length
    )
  ) {
    throw new Error("The Web Cook Product sceneAssetIndices do not identify catalog primitives");
  }
  const instanceByNode = instancesByNode(catalog);
  const materials: StandardMaterial[] = [];
  const materialForIndex = new Map<number, StandardMaterial>();
  const materialFor = (index: number, value: Readonly<Record<string, unknown>>): number => {
    const key = index === 0xffffffff ? 0 : index;
    if (!materialForIndex.has(key)) {
      const material = new StandardMaterial();
      const base = finiteTuple(value.baseColorFactor, 4, [1, 1, 1, 1]);
      material.diffuse_color.set(base[0]!, base[1]!, base[2]!, base[3]!);
      material.metallic_factor = finiteScalar(value.metallicFactor, 1);
      material.roughness_factor = finiteScalar(value.roughnessFactor, 1);
      const emissive = finiteTuple(value.emissiveFactor, 3, [0, 0, 0]);
      material.emissive_factor.set(emissive[0]!, emissive[1]!, emissive[2]!);
      material.alpha_cutoff = finiteScalar(value.alphaCutoff, 0.5);
      material.is_unlit = value.unlit === true;
      material.draw_side = value.doubleSided === true ? DrawSide.Double : DrawSide.Front;
      material.transparency_mode =
        value.alphaMode === "MASK"
          ? TransparencyMode.AlphaTested
          : value.alphaMode === "BLEND"
            ? TransparencyMode.Transparent
            : TransparencyMode.Opaque;
      materialForIndex.set(key, material);
      materials[key] = material;
    }
    return key;
  };
  const profiles: VirtualGeometryGeometryProfile[] = [];
  const instances: VirtualGeometrySceneInstanceV1[] = [];
  for (let assetIndex = 0; assetIndex < assetCount; assetIndex++) {
    const primitive = catalog.primitives[catalogIndices[assetIndex]!]!;
    const materialIndex = materialFor(primitive.materialIndex, primitive.material);
    profiles.push({
      hasAuthoredVertexColor: primitive.attributeSemantics.includes("COLOR_0"),
      hasUv0: primitive.attributeSemantics.includes("TEXCOORD_0"),
      hasUv1: primitive.attributeSemantics.includes("TEXCOORD_1"),
      hasUv2: false,
      hasNormal: true,
      hasTangent: primitive.attributeSemantics.includes("TANGENT")
    });
    for (const nodeIndex of primitive.instanceNodeIndices) {
      const nodeInstances = instanceByNode.get(nodeIndex);
      if (!nodeInstances?.length)
        throw new Error(`Web Cook Product instance node ${nodeIndex} is missing from the GLB catalog`);
      for (const instance of nodeInstances)
        instances.push({
          assetIndex,
          materialIndex,
          flags: instance.flags,
          transform: Float32Array.from(instance.worldMatrix)
        });
    }
  }
  for (let index = 0; index < materials.length; index++)
    if (!materials[index]) materials[index] = new StandardMaterial();
  return buildVirtualGeometrySceneSourceV1(descriptor, profiles, instances, materials, options);
}

/**
 * Async Web route mapper. Image bytes are fetched/decoded before the caller
 * enters the existing GpuRenderWorld transaction; no partially textured
 * material can become an active Product revision.
 */
export async function createWebCookSceneSourceAsync(
  catalog: WebCookSceneCatalogSnapshot,
  descriptor: GeometryProductDescriptorV1,
  readImage: WebCookImageReader,
  signal?: AbortSignal,
  options: WebCookSceneSourceOptions = {}
): Promise<WebCookSceneSourceResult> {
  const assetCount = descriptor.assetRecords.byteLength / OEGPACK_V4_ASSET_STRIDE;
  if (assetCount === 0) throw new Error("The Web Cook Product asset dictionary must not be empty");
  const catalogIndices = sceneAssetIndices(catalog, assetCount, options.sceneAssetIndices);
  if (options.geometryOnly || options.singleLitMaterial) {
    const material = new StandardMaterial();
    material.diffuse_color.set(0.04, 0.38, 0.3, 1);
    material.is_unlit = !options.singleLitMaterial;
    material.draw_side = DrawSide.Double;
    const { profiles, instances } = buildProfilesAndInstances(
      catalog,
      catalogIndices,
      catalogIndices.map(() => 0)
    );
    const result = buildVirtualGeometrySceneSourceV1(descriptor, profiles, instances, [material], options);
    options.onMappingTiming?.({
      textureCacheHits: 0,
      textureCacheMisses: 0,
      imageReadMs: 0,
      imageDecodeMs: 0
    });
    return result;
  }
  const materials = await readWebCookMaterials(catalog, readImage, signal, options, catalogIndices);
  const materialIndices = catalogIndices.map((index) => {
    const authored = catalog.primitives[index]!.materialIndex;
    return authored === 0xffffffff ? 0 : authored;
  });
  const { profiles, instances } = buildProfilesAndInstances(catalog, catalogIndices, materialIndices);
  const result = buildVirtualGeometrySceneSourceV1(descriptor, profiles, instances, materials, options);
  return result;
}

/** Device-independent authored material mapping. Call once per content owner;
 * retains real image/sampler/UV/color-space behavior independently of placement. */
export async function readWebCookMaterials(
  catalog: WebCookSceneCatalogSnapshot,
  readImage: WebCookImageReader,
  signal?: AbortSignal,
  options: WebCookSceneSourceOptions = {},
  catalogIndices: readonly number[] = catalog.primitives.map((_, index) => index)
): Promise<readonly StandardMaterial[]> {
  const materialByIndex = new Map<number, StandardMaterial>();
  const textureBySource = options.textureCache ?? new Map<string, Promise<Texture>>();
  const timing = options.onMappingTiming
    ? { textureCacheHits: 0, textureCacheMisses: 0, imageReadMs: 0, imageDecodeMs: 0 }
    : undefined;
  const textureFor = (textureIndex: number, usage: "srgb" | "linear" | "normal"): Promise<Texture> => {
    const info = catalog.textures.find((value) => value.textureIndex === textureIndex);
    if (!info) throw new Error(`Web Cook material references missing texture ${textureIndex}`);
    const imageInfo = catalog.images.find((value) => value.imageIndex === info.sourceIndex);
    if (!imageInfo)
      throw new Error(`Web Cook texture ${textureIndex} references missing image ${info.sourceIndex}`);
    const key = JSON.stringify([
      info.sourceIndex,
      info.sampler.magFilter ?? null,
      info.sampler.minFilter ?? null,
      info.sampler.wrapS ?? null,
      info.sampler.wrapT ?? null,
      usage
    ]);
    let pending = textureBySource.get(key);
    if (!pending) {
      if (timing) timing.textureCacheMisses++;
      const readStarted = timing ? performance.now() : 0;
      pending = readImage(info.sourceIndex, signal).then(async (payload) => {
        if (timing) timing.imageReadMs += performance.now() - readStarted;
        if (signal?.aborted)
          throw signal.reason instanceof Error
            ? signal.reason
            : new DOMException("The operation was aborted", "AbortError");
        const image = TextureImage.fromEncodedImage(
          payload.bytes,
          payload.mimeType ?? imageInfo.mimeType ?? "application/octet-stream"
        );
        const texture = Texture.from(image);
        texture.magFilter = filterValue(info.sampler.magFilter, false);
        texture.minFilter = filterValue(info.sampler.minFilter, false);
        texture.mipmapFilter = filterValue(info.sampler.minFilter, true);
        texture.wrapS = wrapValue(info.sampler.wrapS);
        texture.wrapT = wrapValue(info.sampler.wrapT);
        if (usage === "srgb") texture.image!.color_space = 1;
        if (usage === "normal") texture.mipmapGenerationFilter = TextureFilterType.LinearNormal;
        return texture;
      });
      textureBySource.set(key, pending);
      pending.catch(() => {
        if (textureBySource.get(key) === pending) textureBySource.delete(key);
      });
    } else if (timing) timing.textureCacheHits++;
    return pending;
  };
  const materialFor = async (index: number, value: Readonly<Record<string, unknown>>): Promise<number> => {
    const key = index === 0xffffffff ? 0 : index;
    if (materialByIndex.has(key)) return key;
    const material = createMaterial(value);
    materialByIndex.set(key, material);
    if (options.skipAuthoredTextures) return key;
    if (value.baseColorTexture && typeof value.baseColorTexture === "object") {
      const slot = value.baseColorTexture as Readonly<Record<string, unknown>>;
      material.texture_albedo = await textureFor(requireTextureIndex(slot, "baseColorTexture"), "srgb");
      applyUv(material, "base_color", slot);
    }
    if (!material.is_unlit) {
      const normal = value.normalTexture;
      if (normal && typeof normal === "object") {
        const slot = normal as Readonly<Record<string, unknown>>;
        material.texture_normal = await textureFor(requireTextureIndex(slot, "normalTexture"), "normal");
        applyUv(material, "normal", slot);
        material.normal_scale = finiteScalar(slot.normalScale, 1);
      }
      const orm = value.metallicRoughnessTexture;
      if (orm && typeof orm === "object") {
        const slot = orm as Readonly<Record<string, unknown>>;
        material.texture_orm = await textureFor(
          requireTextureIndex(slot, "metallicRoughnessTexture"),
          "linear"
        );
        applyUv(material, "orm", slot);
      }
      const occlusion = value.occlusionTexture;
      if (occlusion && typeof occlusion === "object") {
        const slot = occlusion as Readonly<Record<string, unknown>>;
        material.texture_occlusion = await textureFor(
          requireTextureIndex(slot, "occlusionTexture"),
          "linear"
        );
        applyUv(material, "occlusion", slot);
        material.ambient_factors.a = finiteScalar(slot.occlusionStrength, 1);
      }
      const emissive = value.emissiveTexture;
      if (emissive && typeof emissive === "object") {
        const slot = emissive as Readonly<Record<string, unknown>>;
        material.texture_emissive = await textureFor(requireTextureIndex(slot, "emissiveTexture"), "srgb");
        applyUv(material, "emissive", slot);
      }
    } else if (value.emissiveTexture && typeof value.emissiveTexture === "object") {
      const slot = value.emissiveTexture as Readonly<Record<string, unknown>>;
      material.texture_emissive = await textureFor(requireTextureIndex(slot, "emissiveTexture"), "srgb");
      applyUv(material, "emissive", slot);
    }
    return key;
  };
  const materials: StandardMaterial[] = [];
  for (const catalogIndex of catalogIndices) {
    const primitive = catalog.primitives[catalogIndex]!;
    await materialFor(primitive.materialIndex, primitive.material);
  }
  for (const [index, material] of materialByIndex) materials[index] = material;
  for (let index = 0; index < materials.length; index++)
    if (!materials[index]) materials[index] = new StandardMaterial();
  if (timing) options.onMappingTiming?.(timing);
  return materials;
}

function sceneAssetIndices(
  catalog: WebCookSceneCatalogSnapshot,
  assetCount: number,
  requested?: readonly number[]
): number[] {
  const values =
    requested === undefined ? Array.from({ length: assetCount }, (_, index) => index) : [...requested];
  if (
    values.length !== assetCount ||
    values.some((index) => !Number.isSafeInteger(index) || index < 0 || index >= catalog.primitives.length)
  )
    throw new Error("The Web Cook Product sceneAssetIndices do not identify catalog primitives");
  return values;
}

/** Metadata-only counterpart of readWebCookMaterials. The same authored
 * material and UV lowering determines emission; no image or GPU work occurs. */
export function compileWebCookMaterialUsage(value: Readonly<Record<string, unknown>>): MaterialUsage {
  const { material, textureIndices } = webCookMaterialSnapshotV1(value);
  return compileMaterialUsage([material], (texture) => textureIndices.get(texture)!);
}

/**
 * The authored material with placeholder textures, plus the glTF texture index of each
 * placeholder: the same mapping readWebCookMaterials applies, without reading an image.
 * Shared by material usage and the mesh SDF alpha coverage (WebCookMeshSdf.ts).
 */
export function webCookMaterialSnapshotV1(value: Readonly<Record<string, unknown>>): {
  readonly material: StandardMaterial;
  readonly textureIndices: ReadonlyMap<Texture, number>;
} {
  const material = createMaterial(value);
  const indices = new Map<Texture, number>();
  const slots = [
    ["baseColorTexture", "texture_albedo", "base_color"],
    ["normalTexture", "texture_normal", "normal"],
    ["metallicRoughnessTexture", "texture_orm", "orm"],
    ["occlusionTexture", "texture_occlusion", "occlusion"],
    ["emissiveTexture", "texture_emissive", "emissive"]
  ] as const;
  for (const [name, property, role] of slots) {
    if (material.is_unlit && name !== "baseColorTexture") continue;
    const slot = value[name] as Readonly<Record<string, unknown>> | undefined;
    if (!slot) continue;
    const texture = new Texture();
    indices.set(texture, requireTextureIndex(slot, name));
    material[property] = texture;
    applyUv(material, role, slot);
  }
  return { material, textureIndices: indices };
}

function createMaterial(value: Readonly<Record<string, unknown>>): StandardMaterial {
  const material = new StandardMaterial();
  const base = finiteTuple(value.baseColorFactor, 4, [1, 1, 1, 1]);
  material.diffuse_color.set(base[0]!, base[1]!, base[2]!, base[3]!);
  material.metallic_factor = finiteScalar(value.metallicFactor, 1);
  material.roughness_factor = finiteScalar(value.roughnessFactor, 1);
  const emissive = finiteTuple(value.emissiveFactor, 3, [0, 0, 0]);
  material.emissive_factor.set(emissive[0]!, emissive[1]!, emissive[2]!);
  material.alpha_cutoff = finiteScalar(value.alphaCutoff, 0.5);
  material.is_unlit = value.unlit === true;
  material.draw_side = value.doubleSided === true ? DrawSide.Double : DrawSide.Front;
  material.transparency_mode =
    value.alphaMode === "MASK"
      ? TransparencyMode.AlphaTested
      : value.alphaMode === "BLEND"
        ? TransparencyMode.Transparent
        : TransparencyMode.Opaque;
  return material;
}

function buildProfilesAndInstances(
  catalog: WebCookSceneCatalogSnapshot,
  catalogIndices: readonly number[],
  materialIndices: readonly number[]
): { profiles: VirtualGeometryGeometryProfile[]; instances: VirtualGeometrySceneInstanceV1[] } {
  const instanceByNode = instancesByNode(catalog);
  const profiles: VirtualGeometryGeometryProfile[] = [];
  const instances: VirtualGeometrySceneInstanceV1[] = [];
  for (let assetIndex = 0; assetIndex < catalogIndices.length; assetIndex++) {
    const primitive = catalog.primitives[catalogIndices[assetIndex]!]!;
    profiles.push({
      hasAuthoredVertexColor: primitive.attributeSemantics.includes("COLOR_0"),
      hasUv0: primitive.attributeSemantics.includes("TEXCOORD_0"),
      hasUv1: primitive.attributeSemantics.includes("TEXCOORD_1"),
      hasUv2: false,
      hasNormal: true,
      hasTangent: primitive.attributeSemantics.includes("TANGENT")
    });
    for (const nodeIndex of primitive.instanceNodeIndices) {
      const nodeInstances = instanceByNode.get(nodeIndex);
      if (!nodeInstances?.length)
        throw new Error(`Web Cook Product instance node ${nodeIndex} is missing from the GLB catalog`);
      for (const instance of nodeInstances)
        instances.push({
          assetIndex,
          materialIndex: materialIndices[assetIndex]!,
          flags: instance.flags,
          transform: Float32Array.from(instance.worldMatrix)
        });
    }
  }
  return { profiles, instances };
}

function requireTextureIndex(slot: Readonly<Record<string, unknown>>, role: string): number {
  const value = slot.textureIndex;
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw new Error(`Web Cook ${role} texture index is invalid`);
  return value as number;
}
function applyUv(
  material: StandardMaterial,
  role: "base_color" | "normal" | "orm" | "occlusion" | "emissive",
  slot: Readonly<Record<string, unknown>>
): void {
  const texCoord = Number.isSafeInteger(slot.texCoord) ? (slot.texCoord as number) : 0;
  const offset = finiteTuple(slot.offset, 2, [0, 0]);
  const scale = finiteTuple(slot.scale, 2, [1, 1]);
  const rotation = finiteScalar(slot.rotation, 0);
  material[`${role}_uv_set`] = texCoord;
  material[`${role}_uv_offset`] = [offset[0]!, offset[1]!];
  material[`${role}_uv_scale`] = [scale[0]!, scale[1]!];
  material[`${role}_uv_rotation`] = rotation;
}
function filterValue(value: number | undefined, mipmap: boolean): number {
  if (value === 9728 || value === 9984 || value === 9986) return TextureFilterType.Nearest;
  return TextureFilterType.Linear;
}
function wrapValue(value: number | undefined): number {
  return value === 33071 ? 0 : value === 33648 ? 2 : 1;
}

function finiteScalar(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
function finiteTuple(value: unknown, length: number, fallback: readonly number[]): readonly number[] {
  return Array.isArray(value) &&
    value.length === length &&
    value.every((item) => typeof item === "number" && Number.isFinite(item))
    ? value
    : fallback;
}

function instancesByNode(
  catalog: WebCookSceneCatalogSnapshot
): Map<number, WebCookSceneCatalogSnapshot["instances"][number][]> {
  const result = new Map<number, WebCookSceneCatalogSnapshot["instances"][number][]>();
  for (const instance of catalog.instances) {
    const list = result.get(instance.nodeIndex) ?? [];
    list.push(instance);
    result.set(instance.nodeIndex, list);
  }
  return result;
}
