import { loadAssetBatch } from "../../../OEngine/src/assets/AssetLoadBatch.ts";
import { uniqueCookedTextures } from "../../../OEngine/src/assets/CookedTextureCatalog.ts";
import { cookedAssetPreparation } from "../../../OEngine/src/assets/codec/CookedAssetPreparation.ts";
import type { Renderer, Scene } from "../../../OEngine/src/index.ts";
import {
  load_oegpack_product,
  type OegPackProductAsset,
} from "../../../OEngine/src/assets/geometry-product/OegPackProductAsset.ts";
import { parseOegPackSceneManifestV4 } from "../../../OEngine/src/assets/geometry-product/OegPackSceneManifestV4.ts";
import {
  buildVirtualGeometrySceneSourceV1,
  mergeVirtualGeometryProductSceneSourcesV1,
  type VirtualGeometryProductScenePartV1,
} from "../../../OEngine/src/assets/geometry-product/VirtualGeometrySceneSourceV1.ts";
import {
  GeometryProductMultiRuntimeV1,
  type GeometryProductShardHandleV1,
} from "../../../OEngine/src/gpu/GeometryProductMultiRuntime.ts";
import { GeometryPageStreamingRuntimeV1 } from "../../../OEngine/src/gpu/GeometryPageStreamingRuntime.ts";
import type {
  VirtualGeometryGeometryProfile,
  VirtualGeometrySceneSource,
} from "../../../OEngine/src/gpu/GpuRenderWorld.ts";
import {
  MATERIAL_TEXTURE_PROPERTIES,
  materialTextureLeaves,
} from "../../../OEngine/src/assets/PcMaterialTextures.ts";
import { imageTextureHash } from "../../../OEngine/src/assets/ImageTextureProduct.ts";
import { parseGltfMaterial } from "../../../OEngine/src/loaders/gltf/gltfMaterials.ts";
import {
  textureFromGltf,
  type GltfTextureDef,
  type GltfSamplerDef,
} from "../../../OEngine/src/loaders/gltf/gltfTextures.ts";
import type { GltfMaterial } from "../../../OEngine/src/loaders/gltf/GltfLoader.ts";
import { ShadeImage } from "../../../OEngine/src/texture/ShadeImage.ts";
import { ShadeTexture } from "../../../OEngine/src/texture/ShadeTexture.ts";
import { ImageTextureSource } from "../../../OEngine/src/assets/ImageTextureSource.ts";
import { geometryProductWorkload } from "../../../OEngine/src/assets/geometry-product/GeometryProductWorkload.ts";
import type { StandardShadeMaterial } from "../../../OEngine/src/material/StandardShadeMaterial.ts";

const COOKED_TEXTURE_FETCH_CONCURRENCY = 8;

type Property = (typeof MATERIAL_TEXTURE_PROPERTIES)[number];
interface CookedManifest {
  schema: "oengine-image-scene-materials-v2";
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
  onMaterials?: (materials: readonly StandardShadeMaterial[], hasPlayground: boolean) => void,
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
    uniqueTextureProducts: 0,
  };
  const fetchBytes = async (uri: string) => {
    const response = await fetch(new URL(uri, base), { signal });
    if (!response.ok) throw new Error(`Cooked asset ${uri}: HTTP ${response.status}`);
    return response.arrayBuffer();
  };
  phase("Reading offline scene/material catalog");
  const manifest = JSON.parse(
    new TextDecoder().decode(await fetchBytes("scene.materials.json")),
  ) as CookedManifest;
  if (manifest.schema !== "oengine-image-scene-materials-v2")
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
    ShadeImage.fromEncodedImage(new ArrayBuffer(0), "image/png"),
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
        { signal: batchSignal, manifest: sceneBytes, verifyPageSha256: false },
      ),
    (asset) => asset.release(),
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
    const catalog = new Map(
      manifest.products.map((entry) => [entry.identity, entry]),
    );
    const { aliases: entries, reads: textureEntries } = uniqueCookedTextures(
      manifest.products.map((entry) => ({
        uri: entry.uri,
        identity: entry.identity,
      })),
      coverageUris,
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
        return ImageTextureSource.open(new URL(entry.uri, base).href, entry.identity,
          asset.byteLength, batchSignal, preparation);
      },
      (source) => source.close(),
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
        const texture = ShadeTexture.fromImageSource(product);
        for (const name of [
          "minFilter",
          "magFilter",
          "mipmapFilter",
          "wrapS",
          "wrapT",
          "wrapR",
          "dimensions",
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
    const prepared = await renderer.prepareVirtualGeometryMaterials(
      materials,
      manifest.instanceProfiles,
      signal,
      false,
    );
    void prepared.programsReady.then(
      () => {
        initialization.necessaryPipelinesReadyAtMs = performance.now();
        initialization.materialPipelinesReadyAtMs = initialization.necessaryPipelinesReadyAtMs;
      },
      () => undefined,
    );
    void prepared.texturesReady.then(
      () => {
        initialization.mandatoryTexturesReadyAtMs = performance.now();
      },
      () => undefined,
    );
    return prepared;
  })();
  void textureReady.catch((error) => localAbort.abort(error));
  const assets: OegPackProductAsset[] = [];
  let runtime: GeometryProductMultiRuntimeV1 | undefined;
  let streaming: GeometryPageStreamingRuntimeV1 | null = null;
  let published = false;
  const dispose = () => {
    localAbort.abort();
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
    const offset: [number, number, number] = fitHeight === undefined ? [0, 0, 0] : [
      -(boundsMin[0]! + boundsMax[0]!) * 0.5 * scale,
      -boundsMin[1]! * scale,
      -(boundsMin[2]! + boundsMax[2]!) * 0.5 * scale,
    ];
    runtime = new GeometryProductMultiRuntimeV1(renderer.device, {
      descriptors: openedAssets.map((asset) => asset.descriptor),
      residency: {
        requestedProfile: "HighEnd",
        configuredCapacityBytes: geometryCapacityBytes,
        configuredBankBytes: geometryCapacityBytes / 4,
      },
    });
    const geometryPipelines = renderer.prepareVirtualGeometryPipelines({
      product: true,
      hierarchyMaxDepth: Math.max(0, ...openedAssets.flatMap((asset) =>
        geometryProductWorkload(asset.descriptor).assets.map((entry) => entry.maxDepth))),
    });
    void geometryPipelines.catch((error) => localAbort.abort(error));
    const parts: VirtualGeometryProductScenePartV1[] = [];
    let first: GeometryProductShardHandleV1 | undefined;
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
        asset.descriptor.assetRecords.length / 128,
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
            flags: instance.flags,
          },
        ];
      });
      if (profiles.some((profile) => !profile) || profiles.filter(Boolean).length !== profiles.length) {
        throw new Error("Offline Product has an uninstantiated geometry profile");
      }
      const mapped = buildVirtualGeometrySceneSourceV1(asset.descriptor, profiles, instances, materials, { scale, offset });
      for await (const source of asset.revisions(signal)) {
        const shard = await runtime.load(source);
        first ??= shard;
        signal.throwIfAborted();
        streaming ??= new GeometryPageStreamingRuntimeV1(renderer.device, shard.residency);
        streaming.registerProduct(source, shard.residency);
        parts.push({
          source: mapped.source,
          productTableSlot: shard.productTableSlot,
          productGeneration: shard.productGeneration,
          assetReferenceBegin: shard.assetReferenceBegin,
        });
      }
    }
    initialization.rootsReadyAtMs = performance.now();
    phase("Waiting for material pipelines / critical texture residency");
    const combined = mergeVirtualGeometryProductSceneSourcesV1(parts);
    if (!first) throw new Error("Offline scene has no admitted geometry");
    const preparedMaterials = await textureReady;
    await Promise.all([preparedMaterials.ready, geometryPipelines]);
    phase("Publishing GPU Render World / critical texture residency");
    await renderer.uploadVirtualGeometryScene(
      scene,
      combined,
      first.residency,
      streaming,
      () => signal.throwIfAborted(),
      {
        bindings: runtime.bindings(),
        assetCount: combined.assetCount,
        registerStreaming: false,
        multiRuntime: runtime,
        releaseWithScene: true,
        materials: preparedMaterials,
      },
    );
    published = true;
    initialization.bootstrapReadyAtMs = performance.now();
    return {
      manifest,
      source: combined,
      framing: manifest.framing ?? sceneFraming(combined),
      dispose,
      settled: () => renderer.whenSceneSettled(scene, signal),
      runtime,
      streaming,
      initialization: Object.freeze(initialization),
      geometry: Object.freeze({ sourceTriangles, instances: geometryManifest.instances.length,
        assets: geometryManifest.assets.length, packs: geometryManifest.packs.length }),
    };
  } catch (error) {
    localAbort.abort(error);
    const results = await Promise.allSettled([geometryAssets, textureReady]);
    if (results[0].status === "fulfilled") {
      for (const asset of results[0].value) {
        if (!assets.includes(asset)) asset.release();
      }
    }
    if (results[1].status === "fulfilled") results[1].value.cancel();
    if (published) await renderer.releaseScene(scene);
    streaming?.destroy();
    runtime?.destroy();
    dispose();
    throw error;
  }
}

function sceneFraming(source: VirtualGeometrySceneSource) {
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  for (let instance = 0; instance < source.count; instance++) {
    const m = source.currentTransforms.subarray(instance * 16, instance * 16 + 16);
    for (let corner = 0; corner < 8; corner++) {
      const v = [0, 1, 2].map(
        (axis) => (corner & (1 << axis) ? source.boundsMax! : source.boundsMin!)[instance * 3 + axis]!,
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
