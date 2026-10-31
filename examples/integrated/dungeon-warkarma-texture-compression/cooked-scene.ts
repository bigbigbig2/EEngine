import { loadProductModel } from "../../../engine/src/loaders/loadProductModel.ts";
import type { ModelAsset } from "../../../engine/src/assets/ModelAsset.ts";
import type { ModelInstance } from "../../../engine/src/scene/ModelInstance.ts";
import { loadAssetBatch } from "../../../engine/src/assets/AssetLoadBatch.ts";
import { uniqueCookedTextures } from "../../../engine/src/assets/CookedTextureCatalog.ts";
import { cookedAssetPreparation } from "../../../engine/src/assets/codec/CookedAssetPreparation.ts";
import type { Renderer, Scene } from "../../../engine/src/index.ts";
import {
  load_oegpack_product,
  type OegPackProductAsset
} from "../../../engine/src/assets/geometry-product/OegPackProductAsset.ts";
import { parseOegPackSceneManifestV4 } from "../../../engine/src/assets/geometry-product/OegPackSceneManifestV4.ts";
import { buildVirtualGeometrySceneSourceV1 } from "../../../engine/src/assets/geometry-product/VirtualGeometrySceneSourceV1.ts";
import type {
  VirtualGeometryGeometryProfile,
  VirtualGeometrySceneSource
} from "../../../engine/src/gpu/GpuRenderWorld.ts";
import {
  MATERIAL_TEXTURE_PROPERTIES,
  materialTextureLeaves
} from "../../../engine/src/assets/PcMaterialTextures.ts";
import { imageTextureHash } from "../../../engine/src/assets/ImageTextureProduct.ts";
import { parseGltfMaterial } from "../../../engine/src/loaders/gltf/gltfMaterials.ts";
import {
  textureFromGltf,
  type GltfTextureDef,
  type GltfSamplerDef
} from "../../../engine/src/loaders/gltf/gltfTextures.ts";
import type { GltfMaterial } from "../../../engine/src/loaders/gltf/GltfLoader.ts";
import { TextureImage } from "../../../engine/src/texture/TextureImage.ts";
import { Texture } from "../../../engine/src/texture/Texture.ts";
import { ImageTextureSource } from "../../../engine/src/assets/ImageTextureSource.ts";
import { geometryProductWorkload } from "../../../engine/src/assets/geometry-product/GeometryProductWorkload.ts";
import type { StandardMaterial } from "../../../engine/src/material/StandardMaterial.ts";

const COOKED_TEXTURE_FETCH_CONCURRENCY = 8;

type Property = (typeof MATERIAL_TEXTURE_PROPERTIES)[number];
interface CookedManifest {
  schema: "eengine-image-scene-materials-v2";
  source: {
    path: string;
    bytes: number;
    sha256: string;
    triangles: number;
    primitives: number;
    meshes: number;
    materials: number;
    textures: number;
    images: number;
  };
  geometryManifest: string;
  geometryManifestHash: string;
  gltf: { materials: GltfMaterial[]; textures: GltfTextureDef[]; samplers?: GltfSamplerDef[] };
  bindings: Partial<Record<Property, { textureIndex: number; uri: string }>>[];
  instanceMaterials: number[];
  instanceProfiles: VirtualGeometryGeometryProfile[];
  products: {
    uri: string;
    identity: string;
    byteLength: number;
  }[];
  evidence: Record<string, number | string>;
  framing?: { center: [number, number, number]; radius: number };
  playground?: { counts: Record<string, number>; groundSize: number; floor: number; seed: string };
}

export async function loadCookedScene(
  renderer: Renderer,
  scene: Scene,
  base: string,
  signal: AbortSignal,
  phase: (value: string) => void,
  geometryCapacityBytes = 1024 * 1024 ** 2,
  fitHeight?: number,
  onMaterials?: (materials: readonly StandardMaterial[], hasPlayground: boolean) => void
) {
  const initialization = {
    catalogStartedAtMs: performance.now(),
    navigationTimeOriginMs: performance.timeOrigin,
    catalogReadyAtMs: null as number | null,
    textureProductsReadyAtMs: null as number | null,
    materialPreparationStartedAtMs: null as number | null,
    necessaryPipelinesReadyAtMs: null as number | null,
    materialPipelinesReadyAtMs: null as number | null,
    mandatoryTexturesReadyAtMs: null as number | null,
    rootsReadyAtMs: null as number | null,
    bootstrapReadyAtMs: null as number | null,
    textureAliases: 0,
    uniqueTextureProducts: 0
  };
  const fetchBytes = async (uri: string) => {
    const response = await fetch(new URL(uri, base), { signal });
    if (!response.ok) throw new Error(`Cooked asset ${uri}: HTTP ${response.status}`);
    return response.arrayBuffer();
  };
  phase("Reading offline scene/material catalog");
  const manifest = JSON.parse(
    new TextDecoder().decode(await fetchBytes("scene.materials.json"))
  ) as CookedManifest;
  if (manifest.schema !== "eengine-image-scene-materials-v2")
    throw new Error("Offline material schema mismatch");
  const sceneBytes = await fetchBytes(manifest.geometryManifest);
  if ((await imageTextureHash(new Uint8Array(sceneBytes))) !== manifest.geometryManifestHash) {
    throw new Error("Offline geometry/material manifest identity mismatch");
  }
  const geometryManifest = parseOegPackSceneManifestV4(sceneBytes);
  if (
    geometryManifest.instances.length !== manifest.instanceMaterials.length ||
    manifest.instanceProfiles.length !== manifest.instanceMaterials.length ||
    manifest.bindings.length !== manifest.gltf.materials.length
  )
    throw new Error("Offline material/instance dictionary mismatch");

  // Importer-only image identities. No pixel payload is decoded or published.
  const images = Array.from({ length: manifest.source.images }, () =>
    TextureImage.fromEncodedImage(new ArrayBuffer(0), "image/png")
  );
  const textures = manifest.gltf.textures.map((t) => textureFromGltf(t, images, manifest.gltf.samplers));
  const materials = manifest.gltf.materials.map((m) => parseGltfMaterial(m, textures));
  initialization.catalogReadyAtMs = performance.now();
  const localAbort = new AbortController();
  signal = AbortSignal.any([signal, localAbort.signal]);
  const preparation = cookedAssetPreparation();
  // Start metadata IO before texture IO; the shared Worker/HTTP credits bound both.
  const geometryAssets = loadAssetBatch(
    geometryManifest.packs,
    4,
    signal,
    (pack, _index, batchSignal) =>
      load_oegpack_product(
        { kind: "http-range", url: new URL(pack.uri, base).href },
        { signal: batchSignal, manifest: sceneBytes, verifyPageSha256: false }
      ),
    (asset) => asset.release()
  );
  void geometryAssets.catch(() => undefined);
  const textureReady = (async () => {
    const products = new Map<string, ImageTextureSource>();
    const coverageUris = new Set<string>();
    manifest.gltf.materials.forEach((material, index) => {
      const albedo = manifest.bindings[index]?.texture_albedo;
      if (material.alphaMode === "MASK" && albedo) {
        coverageUris.add(albedo.uri);
      }
    });
    const catalog = new Map(manifest.products.map((entry) => [entry.identity, entry]));
    const { aliases: entries, reads: textureEntries } = uniqueCookedTextures(
      manifest.products.map((entry) => ({
        uri: entry.uri,
        identity: entry.identity
      })),
      coverageUris
    );
    initialization.textureAliases = entries.size;
    initialization.uniqueTextureProducts = textureEntries.length;
    phase("Reading AVIF image directories; GPU encoding prepares demanded pages");
    const loadedTextures = await loadAssetBatch(
      textureEntries,
      COOKED_TEXTURE_FETCH_CONCURRENCY,
      signal,
      async (entry, _index, batchSignal) => {
        const asset = catalog.get(entry.identity)!;
        return ImageTextureSource.open(
          new URL(entry.uri, base).href,
          entry.identity,
          asset.byteLength,
          batchSignal,
          preparation
        );
      },
      (source) => source.close()
    );
    loadedTextures.forEach((product) => {
      products.set(product.identity, product);
      signal.addEventListener("abort", () => product.close(), { once: true });
      if (signal.aborted) product.close();
    });
    for (const [index, material] of materials.entries()) {
      const bindings = manifest.bindings[index]!;
      const liveTextures = new Set(materialTextureLeaves(material));
      for (const property of MATERIAL_TEXTURE_PROPERTIES) {
        if (!liveTextures.has(material[property]!)) {
          continue;
        }
        const binding = bindings[property];
        if (!binding) {
          // The cooker's compiled material graph is authoritative: properties
          // that have no product binding are not part of the cooked graph.
          material[property] = undefined;
          continue;
        }
        const product = products.get(entries.get(binding.uri)!);
        const sampler = textures[binding.textureIndex];
        if (!product || !sampler || !entries.has(binding.uri) || material[property] !== sampler) {
          throw new Error(`Offline material ${index} invalid ${property} binding`);
        }
        const texture = Texture.fromImageSource(product);
        for (const name of [
          "minFilter",
          "magFilter",
          "mipmapFilter",
          "wrapS",
          "wrapT",
          "wrapR",
          "dimensions"
        ] as const) {
          texture[name] = sampler[name];
        }
        material[property] = texture;
      }
    }

    initialization.textureProductsReadyAtMs = performance.now();
    signal.throwIfAborted();
    if (new URLSearchParams(location.search).get("aoLightingMaterialProbe") === "1") {
      const { configureAoLightingMaterialProbe } = await import("../../shared/ao-lighting-material-probe");
      configureAoLightingMaterialProbe(materials);
    }
    onMaterials?.(materials, manifest.playground !== undefined);
    initialization.materialPreparationStartedAtMs = performance.now();
    return materials;
  })();
  void textureReady.catch((error) => localAbort.abort(error));
  const assets: OegPackProductAsset[] = [];
  const models: ModelAsset[] = [];
  const modelInstances: ModelInstance[] = [];
  const mappedSources: VirtualGeometrySceneSource[] = [];
  let published = false;
  const dispose = () => {
    localAbort.abort();
    for (const instance of modelInstances) {
      scene.remove(instance);
      instance.dispose();
    }
    for (const model of models) model.release();
    for (const asset of assets) asset.release();
  };
  try {
    phase("Opening offline Geometry Products (no geometry cook)");
    const openedAssets = await geometryAssets;
    assets.push(...openedAssets);
    const boundsMin = [Infinity, Infinity, Infinity];
    const boundsMax = [-Infinity, -Infinity, -Infinity];
    let sourceTriangles = 0;
    for (const instance of geometryManifest.instances) {
      const reference = geometryManifest.assets[instance.asset]!;
      const record = openedAssets[reference.pack]!.pack.assets[reference.assetRecordIndex];
      if (!record || record.assetId !== reference.assetId) {
        throw new Error("Offline instance references a different immutable asset");
      }
      sourceTriangles += record.sourceTriangleCount;
      const m = instance.transform;
      for (let corner = 0; corner < 8; corner++) {
        const x = (corner & 1 ? record.boundsMax : record.boundsMin)[0];
        const y = (corner & 2 ? record.boundsMax : record.boundsMin)[1];
        const z = (corner & 4 ? record.boundsMax : record.boundsMin)[2];
        for (let axis = 0; axis < 3; axis++) {
          const value = m[axis]! * x + m[4 + axis]! * y + m[8 + axis]! * z + m[12 + axis]!;
          boundsMin[axis] = Math.min(boundsMin[axis]!, value);
          boundsMax[axis] = Math.max(boundsMax[axis]!, value);
        }
      }
    }
    if (sourceTriangles !== manifest.source.triangles) {
      throw new Error("Offline source triangle union is incomplete");
    }
    if (fitHeight !== undefined && (!Number.isFinite(fitHeight) || fitHeight <= 0)) {
      throw new RangeError("Offline scene fitHeight must be positive and finite");
    }
    const scale = fitHeight === undefined ? 1 : fitHeight / Math.max(1e-5, boundsMax[1]! - boundsMin[1]!);
    const offset: [number, number, number] =
      fitHeight === undefined
        ? [0, 0, 0]
        : [
            -(boundsMin[0]! + boundsMax[0]!) * 0.5 * scale,
            -boundsMin[1]! * scale,
            -(boundsMin[2]! + boundsMax[2]!) * 0.5 * scale
          ];
    await textureReady;
    for (const [packIndex, pack] of geometryManifest.packs.entries()) {
      signal.throwIfAborted();
      const asset = openedAssets[packIndex]!;
      if (
        Array.from(asset.descriptor.productId, (b) => b.toString(16).padStart(2, "0")).join("") !==
        pack.packId
      ) {
        throw new Error("Offline pack does not match scene manifest");
      }
      const profiles: VirtualGeometryGeometryProfile[] = new Array(
        asset.descriptor.assetRecords.length / 128
      );
      const instances = geometryManifest.instances.flatMap((instance, index) => {
        const reference = geometryManifest.assets[instance.asset]!;
        if (reference.pack !== packIndex) return [];
        profiles[reference.assetRecordIndex] = manifest.instanceProfiles[index]!;
        return [
          {
            assetIndex: reference.assetRecordIndex,
            materialIndex: manifest.instanceMaterials[index]!,
            transform: instance.transform,
            flags: instance.flags
          }
        ];
      });
      if (profiles.some((profile) => !profile) || profiles.filter(Boolean).length !== profiles.length) {
        throw new Error("Offline Product has an uninstantiated geometry profile");
      }
      const mapped = buildVirtualGeometrySceneSourceV1(asset.descriptor, profiles, instances, materials, {
        scale,
        offset
      });
      mappedSources.push(mapped.source);
      const model = await loadProductModel(asset, () => mapped, { signal });
      models.push(model);
      const instance = model.instantiate();
      modelInstances.push(instance);
      scene.add(instance);
    }
    initialization.rootsReadyAtMs = performance.now();
    phase("Waiting for material pipelines / critical texture residency");
    phase("Preparing shared content / material programs and publishing Scene");
    await renderer.prepare(scene);
    initialization.necessaryPipelinesReadyAtMs = performance.now();
    initialization.materialPipelinesReadyAtMs = initialization.necessaryPipelinesReadyAtMs;
    initialization.mandatoryTexturesReadyAtMs = initialization.necessaryPipelinesReadyAtMs;
    published = true;
    initialization.bootstrapReadyAtMs = performance.now();
    return {
      manifest,
      framing: manifest.framing ?? sceneFraming(mappedSources),
      dispose,
      settled: () => renderer.whenSceneSettled(scene, signal),
      initialization: Object.freeze(initialization),
      geometry: Object.freeze({
        sourceTriangles,
        instances: geometryManifest.instances.length,
        assets: geometryManifest.assets.length,
        packs: geometryManifest.packs.length
      })
    };
  } catch (error) {
    localAbort.abort(error);
    const results = await Promise.allSettled([geometryAssets, textureReady]);
    if (results[0].status === "fulfilled") {
      for (const asset of results[0].value) {
        if (!assets.includes(asset)) asset.release();
      }
    }
    if (published) await renderer.releaseScene(scene);
    dispose();
    throw error;
  }
}

function sceneFraming(sources: readonly VirtualGeometrySceneSource[]) {
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  for (const source of sources)
    for (let instance = 0; instance < source.count; instance++) {
      const m = source.currentTransforms.subarray(instance * 16, instance * 16 + 16);
      for (let corner = 0; corner < 8; corner++) {
        const v = [0, 1, 2].map(
          (axis) => (corner & (1 << axis) ? source.boundsMax! : source.boundsMin!)[instance * 3 + axis]!
        );
        for (let axis = 0; axis < 3; axis++) {
          const value = m[axis]! * v[0]! + m[4 + axis]! * v[1]! + m[8 + axis]! * v[2]! + m[12 + axis]!;
          min[axis] = Math.min(min[axis]!, value);
          max[axis] = Math.max(max[axis]!, value);
        }
      }
    }
  const center = min.map((value, axis) => (value + max[axis]!) / 2) as [number, number, number];
  return { center, radius: Math.hypot(...max.map((value, axis) => (value - min[axis]!) / 2)) };
}
