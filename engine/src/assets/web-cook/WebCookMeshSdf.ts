/**
 * GI P2-1c: mesh SDF of a Web-cooked Geometry Product (docs/design/eengine-gi-p2-sdf-2026-11.md §4.1).
 *
 * The Web cooker runs the same C++ as the offline pack writer (MeshSdf.cpp, MeshSdfMask.cpp,
 * Cardify.cpp in WASM). This module supplies what the offline cook takes from its Catalog:
 *   - the largest linear placement scale of every Product asset, from the GLB scene instances,
 *     so h stays 0.1 m in world space for every instance (MeshSdfAssetBrixelSizeV1);
 *   - the alpha coverage of every MASK material, evaluated by the engine's own appearance
 *     program (material/AlphaCoverage.ts, the producer offline-mask-coverage.mjs uses).
 *
 * It is a separate stage: the descriptor and every page payload are published without it, and
 * the caller runs it when GI needs the SDF (P2-2). Run it before the revision is released.
 */
import type {
  GlbByteRange,
  GlbCookImageInfo,
  GlbCookPrimitive,
  GlbSceneCatalog
} from "../../loaders/gltf/streaming/GlbSceneCatalog.js";
import { selectAppearanceProductProgram } from "../../material/AppearanceGraphCompiler.js";
import { compileCanonicalMaterial } from "../../material/CanonicalMaterial.js";
import {
  ECOV_WRAP_FROM_GLTF,
  encodeEcov,
  evaluateCoverage,
  type AlphaCoverageImage
} from "../../material/AlphaCoverage.js";
import type {
  WasmMeshSdfStageOptionsV1,
  WasmGeometryProductRevisionV1,
  WasmMeshSdfProductV1
} from "../geometry-product/WasmGeometryProductV1.js";
import { webCookMaterialSnapshotV1 } from "./WebCookSceneSource.js";

/** Decoded RGBA8 of one GLB image, row 0 at v = 0. */
export interface WebCookDecodedImageV1 {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

export type WebCookCoverageImageDecoderV1 = (
  image: GlbCookImageInfo,
  signal?: AbortSignal
) => Promise<WebCookDecodedImageV1>;

/** ECOV bytes of a MASK material, or why its MASK triangles stay excluded from the SDF. */
export type WebCookMaskCoverageV1 =
  | {
      readonly reducible: true;
      readonly ecov: Uint8Array<ArrayBuffer>;
      readonly uvSet: number;
      readonly exactness: string;
    }
  | { readonly reducible: false; readonly reason: string };

export interface WebCookMeshSdfOptionsV1 {
  /** Decodes coverage images; absent keeps every MASK material excluded ("no image decoder"). */
  readonly decodeImage?: WebCookCoverageImageDecoderV1;
  /** pthread profile only; portable-single always runs serially. */
  readonly threads?: number;
  readonly signal?: AbortSignal;
  /** Per-session cache by glTF material index; coverage depends on the material and images only. */
  readonly coverageCache?: Map<number, Promise<WebCookMaskCoverageV1>>;
  /** Incremental stage scheduling (GI P2-2); default builds every asset in one call. */
  readonly assetsPerStep?: WasmMeshSdfStageOptionsV1["assetsPerStep"];
  readonly yieldStep?: WasmMeshSdfStageOptionsV1["yieldStep"];
}

export interface WebCookMeshSdfResultV1 {
  readonly sdf: WasmMeshSdfProductV1;
  readonly maxInstanceScales: readonly number[];
  /** Assets whose catalog primitive has no scene instance (scale 1 was used). */
  readonly unplacedAssets: number;
  /** MASK materials and their coverage outcome, by glTF material index. */
  readonly maskMaterials: ReadonlyMap<number, WebCookMaskCoverageV1>;
}

/** Largest column length of the linear part of a column-major 4x4 matrix (MaxLinearScaleV1). */
export function maxLinearScaleV1(matrix: ArrayLike<number>): number {
  let scale = 0;
  for (let column = 0; column < 3; column++) {
    const x = matrix[column * 4]!,
      y = matrix[column * 4 + 1]!,
      z = matrix[column * 4 + 2]!;
    scale = Math.max(scale, Math.sqrt(x * x + y * y + z * z));
  }
  if (!(scale > 0) || !Number.isFinite(scale))
    throw new RangeError("mesh SDF instance transform has no finite positive scale");
  return scale;
}

/**
 * Largest placement scale of every Product asset. `sceneAssetIndices[i]` is the catalog
 * primitive of asset i (spatial shards repeat their primitive); absent means asset i is
 * catalog primitive i.
 */
export function webCookMaxInstanceScalesV1(
  catalog: GlbSceneCatalog,
  assetCount: number,
  sceneAssetIndices?: readonly number[]
): { readonly scales: number[]; readonly unplaced: number } {
  if (sceneAssetIndices !== undefined && sceneAssetIndices.length !== assetCount)
    throw new Error("mesh SDF scene asset mapping does not cover every Product asset");
  const byNode = new Map<number, number>();
  for (const instance of catalog.instances) {
    const scale = maxLinearScaleV1(instance.worldMatrix);
    byNode.set(instance.nodeIndex, Math.max(byNode.get(instance.nodeIndex) ?? 0, scale));
  }
  let unplaced = 0;
  const scales = Array.from({ length: assetCount }, (_, asset) => {
    const primitive = catalogPrimitive(catalog, sceneAssetIndices?.[asset] ?? asset);
    let scale = 0;
    for (const node of primitive.instanceNodeIndices) scale = Math.max(scale, byNode.get(node) ?? 0);
    if (scale > 0) return scale;
    unplaced++;
    return 1;
  });
  return { scales, unplaced };
}

/** Alpha coverage of one MASK material, from its own appearance program. */
export async function webCookMaskCoverageV1(
  catalog: GlbSceneCatalog,
  primitive: GlbCookPrimitive,
  decodeImage: WebCookCoverageImageDecoderV1 | undefined,
  signal?: AbortSignal
): Promise<WebCookMaskCoverageV1> {
  if (primitive.material.alphaMode !== "MASK") return { reducible: false, reason: "not a MASK material" };
  const { material, textureIndices } = webCookMaterialSnapshotV1(
    primitive.material as unknown as Readonly<Record<string, unknown>>
  );
  const program = compileCanonicalMaterial(material).appearance;
  const alpha = program.outputs.alpha;
  if (!alpha) return { reducible: false, reason: "no alpha output" };
  const coverage = selectAppearanceProductProgram(program, { alpha });
  const sampled = [...new Set(coverage.samples.map((sample) => textureIndices.get(sample.binding.texture)))];
  if (sampled.some((texture) => texture === undefined))
    return { reducible: false, reason: "alpha samples an unknown texture" };
  if (sampled.length > 0 && !decodeImage) return { reducible: false, reason: "no image decoder" };
  const images = new Map<number, AlphaCoverageImage>();
  for (const texture of sampled as number[]) {
    const info = catalog.textures.find((value) => value.textureIndex === texture);
    const image = info && catalog.images.find((value) => value.imageIndex === info.sourceIndex);
    if (!info || !image) return { reducible: false, reason: `texture ${texture} has no source image` };
    const decoded = await decodeImage!(image, signal);
    if (decoded.rgba.byteLength !== decoded.width * decoded.height * 4)
      throw new Error(`MASK coverage image ${image.imageIndex} is not RGBA8`);
    images.set(texture, {
      ...decoded,
      wrapS: ECOV_WRAP_FROM_GLTF.get(info.sampler.wrapS ?? 10497) ?? 0,
      wrapT: ECOV_WRAP_FROM_GLTF.get(info.sampler.wrapT ?? 10497) ?? 0
    });
  }
  const cutoff = primitive.material.alphaCutoff;
  const evaluated = evaluateCoverage({
    coverage,
    textureIndexOf: (texture) => textureIndices.get(texture),
    images,
    cutoff
  });
  if (!evaluated.reducible) return evaluated;
  return {
    reducible: true,
    ecov: encodeEcov({ ...evaluated, cutoff }),
    uvSet: evaluated.uvSet,
    exactness: evaluated.exactness
  };
}

/** Runs the mesh SDF stage of one Web Product revision. */
export async function buildWebCookMeshSdfV1(
  revision: WasmGeometryProductRevisionV1,
  catalog: GlbSceneCatalog,
  options: WebCookMeshSdfOptionsV1 = {}
): Promise<WebCookMeshSdfResultV1> {
  const assetCount = revision.product.assetRecords.byteLength / 128;
  const { scales, unplaced } = webCookMaxInstanceScalesV1(catalog, assetCount, revision.sceneAssetIndices);
  const cache = options.coverageCache ?? new Map<number, Promise<WebCookMaskCoverageV1>>();
  const maskMaterials = new Map<number, WebCookMaskCoverageV1>();
  const maskCoverages: (Uint8Array | null)[] = [];
  for (let asset = 0; asset < assetCount; asset++) {
    options.signal?.throwIfAborted();
    const primitive = catalogPrimitive(catalog, revision.sceneAssetIndices?.[asset] ?? asset);
    if (primitive.material.alphaMode !== "MASK") {
      maskCoverages.push(null);
      continue;
    }
    let pending = cache.get(primitive.materialIndex);
    if (!pending) {
      pending = webCookMaskCoverageV1(catalog, primitive, options.decodeImage, options.signal);
      cache.set(primitive.materialIndex, pending);
      pending.catch(() => {
        if (cache.get(primitive.materialIndex) === pending) cache.delete(primitive.materialIndex);
      });
    }
    const coverage = await pending;
    maskMaterials.set(primitive.materialIndex, coverage);
    maskCoverages.push(coverage.reducible ? coverage.ecov : null);
  }
  const sdf = await revision.buildMeshSdf(
    {
      maxInstanceScales: scales,
      maskCoverages,
      ...(options.threads === undefined ? {} : { threads: options.threads })
    },
    {
      ...(options.assetsPerStep === undefined ? {} : { assetsPerStep: options.assetsPerStep }),
      ...(options.yieldStep === undefined ? {} : { yieldStep: options.yieldStep }),
      ...(options.signal === undefined ? {} : { signal: options.signal })
    }
  );
  return Object.freeze({
    sdf,
    maxInstanceScales: Object.freeze(scales),
    unplacedAssets: unplaced,
    maskMaterials
  });
}

/**
 * Browser decoder for coverage images: GLB buffer views through the session range reader,
 * external images by URI. Decoding keeps the authored bytes (no premultiply, no colour
 * conversion); alpha is exact, RGB under zero alpha is not observable through a canvas.
 * Returns undefined where the Worker has no image decoding (Node tests inject their own).
 */
export function createBrowserCoverageImageDecoderV1(
  readRange: (range: GlbByteRange) => Promise<ArrayBuffer>
): WebCookCoverageImageDecoderV1 | undefined {
  const scope = globalThis as {
    createImageBitmap?: (image: Blob, options?: ImageBitmapOptions) => Promise<ImageBitmap>;
    OffscreenCanvas?: typeof OffscreenCanvas;
  };
  if (typeof scope.createImageBitmap !== "function" || typeof scope.OffscreenCanvas !== "function")
    return undefined;
  const create = scope.createImageBitmap.bind(globalThis),
    Canvas = scope.OffscreenCanvas;
  return async (image, signal) => {
    let bytes: ArrayBuffer;
    if (image.bufferView) bytes = await readRange(image.bufferView);
    else if (image.uri) {
      const response = await fetch(image.uri, signal ? { signal } : {});
      if (!response.ok)
        throw new Error(`MASK coverage image ${image.imageIndex} failed: HTTP ${response.status}`);
      bytes = await response.arrayBuffer();
    } else throw new Error(`MASK coverage image ${image.imageIndex} has no source`);
    const bitmap = await create(new Blob([bytes], { type: image.mimeType ?? "application/octet-stream" }), {
      premultiplyAlpha: "none",
      colorSpaceConversion: "none"
    });
    try {
      const canvas = new Canvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("MASK coverage image decoding needs a 2D canvas");
      context.drawImage(bitmap, 0, 0);
      const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
      return {
        width: bitmap.width,
        height: bitmap.height,
        rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      };
    } finally {
      bitmap.close();
    }
  };
}

function catalogPrimitive(catalog: GlbSceneCatalog, index: number): GlbCookPrimitive {
  const primitive = catalog.primitives[index];
  if (!primitive) throw new Error(`mesh SDF asset maps to missing catalog primitive ${index}`);
  return primitive;
}
