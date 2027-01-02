import { instanceShadowFlagsFromExtras } from "../core/InstanceShadowSemantics.js";
import { WEB_COOK_TRANSFER_BYTES } from "../assets/web-cook/protocol/CookSessionProtocol.js";
/**
 * glTF 加载入口：读取 GLB 或 glTF 资源，并转换为场景、材质、纹理和动画对象。
 */

import { StandardMaterial } from "../material/StandardMaterial.js";
import { TransparencyMode } from "../material/enums.js";
import type { SceneDeformation } from "../scene/Scene.js";
import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import {
  buildSparseOpacityMicromapN3,
  materialBaseColorUvAffine,
  textureWrapToAddressMode,
  withOpacityMicromapBinding,
  type SparseOpacityMicromapN3
} from "../geometry/SparseOpacityMicromap.js";
import {
  createSourceGeometry,
  type SourceGeometry,
  type SourceNumericArray
} from "../assets/SourceGeometry.js";
import { GltfLoader, type GltfDocument, type GltfFileMap, type GltfPrimitive } from "./gltf/GltfLoader.js";
import {
  readAccessor,
  createGltfGeometryBuildContext,
  primitiveToSourceGeometry
} from "./gltf/gltfGeometry.js";
import { parseGltfMaterial } from "./gltf/gltfMaterials.js";
import { buildGltfTextures } from "./gltf/gltfTextures.js";
import { WebCookRuntimeAsset } from "../assets/web-cook/WebCookRuntimeAsset.js";
import type {
  WebCookClientOptions,
  WebCookProgress,
  WebCookSceneCatalogSnapshot
} from "../assets/web-cook/WebCookClient.js";
import type { WebCookProductTaskTraceEventV1 } from "../assets/web-cook/ProductTaskTrace.js";
import { createDefaultWebCookWorker } from "../assets/web-cook/WebCookWorkerFactory.js";
import type { WebCookWorkerPort } from "../assets/web-cook/WebCookWorkerTransport.js";
import { WebCookBudgetLedger } from "../assets/web-cook/WebCookBudget.js";
import type {
  WebCookBudgets,
  WebCookBootstrapOptions,
  WebCookRuntimeProfile
} from "../assets/web-cook/protocol/CookSessionProtocol.js";
import type { GlbRangeSourceOptions } from "./gltf/streaming/GlbRangeSource.js";

/** Options for the public Product-first glTF facade. */
export interface LoadGltfOptions {
  readonly scene?: WebCookClientOptions["scene"];
  readonly maxMetadataBytes?: WebCookClientOptions["maxMetadataBytes"];
  readonly materialOverrides?: WebCookClientOptions["materialOverrides"];
  readonly expectedSourceIdentityHash?: WebCookClientOptions["expectedSourceIdentityHash"];
  readonly worker?: WebCookWorkerPort;
  readonly sessionId?: string;
  readonly sessionGeneration?: number;
  readonly runtimeProfile?: WebCookRuntimeProfile;
  readonly budgets?: Partial<WebCookBudgets>;
  readonly recipe?: Readonly<Record<string, unknown>>;
  readonly initialOutputPageCredits?: number;
  readonly maxBufferedPages?: number;
  readonly maxBufferedBytes?: number;
  readonly ledger?: WebCookBudgetLedger;
  readonly priority?: number;
  readonly initialSourcePriorities?: readonly {
    readonly assetKey: string;
    readonly score: number;
    readonly cameraHintRevision: number;
  }[];
  /** Bounds the first Product cut; omit to use the visibility-driven automatic selection. */
  readonly bootstrap?: WebCookBootstrapOptions;
  readonly source?: GlbRangeSourceOptions;
  readonly onSceneCatalogReady?: (catalog: WebCookSceneCatalogSnapshot) => void;
  /** Reports cook progress against the catalog total while the Product cooks. */
  readonly onProgress?: (progress: WebCookProgress) => void;
  /** Optional per-Product diagnostic trace. */
  readonly onProductTaskTrace?: (trace: WebCookProductTaskTraceEventV1) => void;
}

const DEFAULT_LOAD_GLTF_BUDGETS: WebCookBudgets = Object.freeze({
  maxConcurrentWorkers: 1,
  maxSourceBytes: 128 * 1024 * 1024,
  maxWasmBytes: 128 * 1024 * 1024,
  maxOutputBytes: 256 * 1024 * 1024,
  maxQueuedEvents: 1024
});
const DEFAULT_LOAD_GLTF_LEDGER = new WebCookBudgetLedger({
  maxActiveSessions: 4,
  maxOutputBytes: 512 * 1024 * 1024,
  maxSourceBytes: 512 * 1024 * 1024,
  maxWasmBytes: 512 * 1024 * 1024
});

export interface PackedGltfDeformation {
  readonly instanceIndex: number;
  readonly nodeIndex: number;
  readonly skinIndex: number;
  readonly vertexCount: number;
  /** Packed BaseVertex[vertexCount] (64 B/vtx: pos+wind, normal+0, tangent+sign, uv0+0) matching DeformationComputePass ABI. */
  readonly baseVertices: Float32Array;
  /** Packed SkinInfluence[vertexCount] (32 B/vtx: joints u32x4, weights f32x4) matching DeformationComputePass ABI. */
  readonly skinData: ArrayBuffer;
  /** Triangle index list (`u32`, length = 3 * triangleCount) for GPU primary/shadow/spatial query consumers. */
  readonly indices: Uint32Array;
  /** Column-major mat4x4f per joint (`jointWorld * inverseBindMatrix`). */
  readonly boneMatrices: Float32Array;
  readonly jointNodeIndices: Uint32Array;
  readonly inverseBindMatrices: Float32Array;
  /** Node world transform applied after morph & skinning (identity when skinning already puts joints in world space). */
  readonly worldMatrix: Float32Array;
  /** Packed morph POSITION deltas (up to 8 targets x vertexCount x vec4f). */
  readonly morphDeltas: Float32Array;
  readonly morphWeights: Float32Array;
  readonly material?: StandardMaterial;
  readonly baseColor: readonly [number, number, number];
  readonly alpha?: number;
  readonly metallic: number;
  readonly roughness: number;
  readonly ior: number;
  readonly emissive?: readonly [number, number, number];
  readonly alphaTested?: boolean;
  readonly alphaCutoff?: number;
  readonly doubleSided: boolean;
  readonly enableSkinning: boolean;
  readonly enableMorph: boolean;
}

/** Convert packed glTF deformation payloads into live mutable `SceneDeformation` records for `scene.addDeformation()`. */
export function createSceneDeformationsFromPacked(packed: PackedGltfSource): SceneDeformation[] {
  const src = packed.deformations ?? [];
  return src.map((d, idx) => ({
    id: d.instanceIndex + 1 + idx * 0,
    vertexCount: d.vertexCount,
    baseVertices: d.baseVertices,
    skinData: d.skinData,
    indices: d.indices,
    morphDeltas: d.morphDeltas,
    morphWeights: Float32Array.from(d.morphWeights),
    boneMatrices: Float32Array.from(d.boneMatrices),
    worldMatrix: Float32Array.from(d.worldMatrix),
    material: d.material,
    baseColor: d.baseColor,
    alpha: d.alpha ?? d.material?.diffuse_color.a ?? 1.0,
    metallic: d.metallic,
    roughness: d.roughness,
    ior: d.ior,
    ao: d.material?.ambient_factors.a ?? 1.0,
    emissive: d.emissive ?? [
      d.material?.emissive_factor.r ?? 0,
      d.material?.emissive_factor.g ?? 0,
      d.material?.emissive_factor.b ?? 0
    ],
    alphaTested: d.alphaTested ?? (d.material?.transparency_mode === TransparencyMode.AlphaTested),
    alphaCutoff: d.alphaCutoff ?? d.material?.alpha_cutoff ?? 0.5,
    enableSkinning: d.enableSkinning,
    enableMorph: d.enableMorph,
    enableWind: false,
    castsShadow: true,
    doubleSided: d.doubleSided,
    revision: 1
  }));
}

export interface PackedGltfSource {
  readonly geometries: readonly SourceGeometry[];
  readonly materials: readonly StandardMaterial[];
  readonly geometryIndices: Uint32Array;
  readonly materialIndices: Uint32Array;
  readonly transforms: Float32Array;
  readonly boundsSpheres: Float32Array;
  readonly boundsMin: Float32Array;
  readonly boundsMax: Float32Array;
  readonly flags: Uint32Array;
  readonly debugIds: Uint32Array;
  readonly opacityMicromaps?: readonly (SparseOpacityMicromapN3 | undefined)[];
  readonly deformations?: readonly PackedGltfDeformation[];
}

function tryBuildGltfMaskOmm(
  source: SourceGeometry,
  material: StandardMaterial
): SparseOpacityMicromapN3 | undefined {
  if (material.transparency_mode !== TransparencyMode.AlphaTested) {
    return undefined;
  }
  const tex = material.texture_albedo;
  const img = tex?.image as
    | {
        readonly width?: number;
        readonly height?: number;
        readonly data?: Uint8Array | Uint8ClampedArray;
        readonly source?: {
          readonly width?: number;
          readonly height?: number;
          readonly itemSize?: number;
          readonly data?: Uint8Array | Uint8ClampedArray;
        };
      }
    | undefined;
  const src = img?.source?.data ? img.source : img;
  const width = src?.width ?? img?.width;
  const height = src?.height ?? img?.height;
  const stride = (src && "itemSize" in src && typeof src.itemSize === "number" ? src.itemSize : 4);
  if (
    !src ||
    !src.data ||
    !(width && height) ||
    (stride !== 4 && stride !== 1) ||
    src.data.byteLength < width * height * stride
  ) {
    return undefined;
  }
  const uvSet = material.base_color_uv_set;
  if (uvSet !== 0 && uvSet !== 1) {
    return undefined;
  }
  const uvAttr =
    uvSet === 0
      ? (source.attributes.get("uv0") ?? source.attributes.get("uv"))
      : source.attributes.get("uv1");
  if (!uvAttr || uvAttr.componentCount < 2) {
    return undefined;
  }
  const rawUvs =
    uvAttr.data instanceof Float32Array
      ? uvAttr.data
      : Float32Array.from(uvAttr.data as ArrayLike<number>);
  const uvAffine = materialBaseColorUvAffine(
    material.base_color_uv_offset,
    material.base_color_uv_scale,
    material.base_color_uv_rotation
  );
  const [a, b, c, d, tx, ty] = uvAffine;
  const isIdentity = a === 1 && b === 0 && c === 0 && d === 1 && tx === 0 && ty === 0;
  let uvs = rawUvs;
  if (!isIdentity) {
    uvs = new Float32Array(rawUvs.length);
    for (let i = 0; i < rawUvs.length; i += 2) {
      const u = rawUvs[i]!;
      const v = rawUvs[i + 1]!;
      uvs[i] = a * u + b * v + tx;
      uvs[i + 1] = c * u + d * v + ty;
    }
  }
  const addressU = textureWrapToAddressMode(tex?.wrapS);
  const addressV = textureWrapToAddressMode(tex?.wrapT);
  const alphaCutoff = material.alpha_cutoff ?? 0.5;
  const data =
    src.data instanceof Uint8Array
      ? src.data
      : new Uint8Array(src.data.buffer, src.data.byteOffset, src.data.byteLength);
  const omm = buildSparseOpacityMicromapN3({
    indices: source.indices,
    uvs,
    alphaSource: {
      width,
      height,
      data,
      stride,
      alphaOffset: stride === 4 ? 3 : 0,
      addressU,
      addressV
    },
    alphaCutoff,
    alphaFactor: material.diffuse_color.a,
    isAlphaTested: true
  });
  if (omm.packedWords.length === 0) return undefined;
  return withOpacityMicromapBinding(omm, {
    sourceKind: "runtime-importer",
    sourceTriangleCount: omm.triangleCount,
    uvSet,
    alphaCutoff,
    addressU,
    addressV,
    uvAffine
  });
}

export function buildPackedGltfSource(doc: GltfDocument): PackedGltfSource {
  const textures = buildGltfTextures(doc);
  const materials = (doc.materials ?? []).map((material) => parseGltfMaterial(material, textures));
  const defaultMaterial = new StandardMaterial();
  const geometryContext = createGltfGeometryBuildContext();
  // A glTF mesh primitive is immutable within one parsed document. Cache by
  // its stable source identity so nodes that reference the same mesh become
  // true Packed instances instead of duplicate Runtime geometry packages.
  const geometryMap = new Map<string, number>();
  const packedGeometries: SourceGeometry[] = [];
  const packedMaterials = [...materials];
  let defaultMaterialIndex = -1;
  const geometryIndices: number[] = [];
  const materialIndices: number[] = [];
  const transforms: number[] = [];
  const boundsSpheres: number[] = [];
  const boundsMin: number[] = [];
  const boundsMax: number[] = [];
  const flags: number[] = [];
  const debugIds: number[] = [];
  const ommCache = new Map<string, SparseOpacityMicromapN3 | undefined>();
  const instanceOmms: (SparseOpacityMicromapN3 | undefined)[] = [];
  const deformations: PackedGltfDeformation[] = [];
  let hasAnyOmm = false;

  const multiplyMat4ColMajor = (a: ArrayLike<number>, b: ArrayLike<number>, out: Float32Array, offset: number): void => {
    for (let col = 0; col < 4; col++) {
      const b0 = b[col * 4 + 0]!;
      const b1 = b[col * 4 + 1]!;
      const b2 = b[col * 4 + 2]!;
      const b3 = b[col * 4 + 3]!;
      out[offset + col * 4 + 0] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
      out[offset + col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
      out[offset + col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
      out[offset + col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
    }
  };

  const buildDeformationPayload = (
    instanceIndex: number,
    nodeIndex: number,
    skinIndex: number,
    meshIndex: number,
    primitive: GltfPrimitive,
    source: SourceGeometry,
    material: StandardMaterial,
    nodeWorld: ArrayLike<number>
  ): PackedGltfDeformation | null => {
    const hasSkin = skinIndex >= 0 && doc.skins?.[skinIndex] !== undefined;
    const rawTargets = primitive.targets ?? [];
    const morphCount = Math.min(8, rawTargets.length);
    if (!hasSkin && morphCount === 0) {
      return null;
    }
    const vertexCount = source.vertexCount;
    const posAttr = source.attributes.get("position");
    const nrmAttr = source.attributes.get("normal");
    const tanAttr = source.attributes.get("tangent");
    const uvAttr = source.attributes.get("uv0") ?? source.attributes.get("uv");
    const baseVertices = new Float32Array(vertexCount * 16);
    for (let v = 0; v < vertexCount; v++) {
      const dst = v * 16;
      if (posAttr) {
        baseVertices[dst + 0] = Number(posAttr.data[v * 3 + 0] ?? 0);
        baseVertices[dst + 1] = Number(posAttr.data[v * 3 + 1] ?? 0);
        baseVertices[dst + 2] = Number(posAttr.data[v * 3 + 2] ?? 0);
      }
      let nx = 0;
      let ny = 1;
      let nz = 0;
      if (nrmAttr) {
        nx = Number(nrmAttr.data[v * 3 + 0] ?? 0);
        ny = Number(nrmAttr.data[v * 3 + 1] ?? 1);
        nz = Number(nrmAttr.data[v * 3 + 2] ?? 0);
      }
      baseVertices[dst + 4] = nx;
      baseVertices[dst + 5] = ny;
      baseVertices[dst + 6] = nz;
      if (tanAttr && tanAttr.componentCount >= 3) {
        const stride = tanAttr.componentCount;
        baseVertices[dst + 8] = Number(tanAttr.data[v * stride + 0] ?? 1);
        baseVertices[dst + 9] = Number(tanAttr.data[v * stride + 1] ?? 0);
        baseVertices[dst + 10] = Number(tanAttr.data[v * stride + 2] ?? 0);
        baseVertices[dst + 11] = stride >= 4 && Number(tanAttr.data[v * stride + 3] ?? 1) < 0 ? -1 : 1;
      } else {
        const upX = Math.abs(ny) < 0.999 ? 0 : 1;
        const upY = Math.abs(ny) < 0.999 ? 1 : 0;
        let tx = upY * nz;
        let ty = -upX * nz;
        let tz = upX * ny - upY * nx;
        const tLen = Math.hypot(tx, ty, tz);
        if (tLen > 1e-6) {
          tx /= tLen;
          ty /= tLen;
          tz /= tLen;
        } else {
          tx = 1;
          ty = 0;
          tz = 0;
        }
        baseVertices[dst + 8] = tx;
        baseVertices[dst + 9] = ty;
        baseVertices[dst + 10] = tz;
        baseVertices[dst + 11] = 1;
      }
      if (uvAttr && uvAttr.componentCount >= 2) {
        baseVertices[dst + 12] = Number(uvAttr.data[v * uvAttr.componentCount + 0] ?? 0);
        baseVertices[dst + 13] = Number(uvAttr.data[v * uvAttr.componentCount + 1] ?? 0);
      }
    }

    const skinData = new ArrayBuffer(Math.max(1, vertexCount) * 32);
    const skinView = new DataView(skinData);
    const jointsAttr = source.attributes.get("joints");
    const weightsAttr = source.attributes.get("weights");
    const enableSkinning = hasSkin && jointsAttr !== undefined && weightsAttr !== undefined;
    for (let v = 0; v < vertexCount; v++) {
      const off = v * 32;
      if (enableSkinning) {
        const j0 = Number(jointsAttr.data[v * 4 + 0] ?? 0) >>> 0;
        const j1 = Number(jointsAttr.data[v * 4 + 1] ?? 0) >>> 0;
        const j2 = Number(jointsAttr.data[v * 4 + 2] ?? 0) >>> 0;
        const j3 = Number(jointsAttr.data[v * 4 + 3] ?? 0) >>> 0;
        let w0 = Number(weightsAttr.data[v * 4 + 0] ?? 0);
        let w1 = Number(weightsAttr.data[v * 4 + 1] ?? 0);
        let w2 = Number(weightsAttr.data[v * 4 + 2] ?? 0);
        let w3 = Number(weightsAttr.data[v * 4 + 3] ?? 0);
        const wSum = w0 + w1 + w2 + w3;
        if (wSum > 1e-6) {
          w0 /= wSum;
          w1 /= wSum;
          w2 /= wSum;
          w3 /= wSum;
        } else {
          w0 = 1;
          w1 = 0;
          w2 = 0;
          w3 = 0;
        }
        skinView.setUint32(off + 0, j0, true);
        skinView.setUint32(off + 4, j1, true);
        skinView.setUint32(off + 8, j2, true);
        skinView.setUint32(off + 12, j3, true);
        skinView.setFloat32(off + 16, w0, true);
        skinView.setFloat32(off + 20, w1, true);
        skinView.setFloat32(off + 24, w2, true);
        skinView.setFloat32(off + 28, w3, true);
      } else {
        skinView.setFloat32(off + 16, 1, true);
      }
    }

    const skin = hasSkin ? doc.skins![skinIndex]! : undefined;
    const jointNodes = skin?.joints ?? [];
    const jointCount = Math.max(1, jointNodes.length);
    const inverseBindMatrices = new Float32Array(jointCount * 16);
    const boneMatrices = new Float32Array(jointCount * 16);
    for (let j = 0; j < jointCount; j++) {
      inverseBindMatrices[j * 16 + 0] = 1;
      inverseBindMatrices[j * 16 + 5] = 1;
      inverseBindMatrices[j * 16 + 10] = 1;
      inverseBindMatrices[j * 16 + 15] = 1;
      boneMatrices[j * 16 + 0] = 1;
      boneMatrices[j * 16 + 5] = 1;
      boneMatrices[j * 16 + 10] = 1;
      boneMatrices[j * 16 + 15] = 1;
    }
    if (skin && skin.inverseBindMatrices !== undefined && doc.accessors?.[skin.inverseBindMatrices]) {
      const ibm = readAccessor(doc, skin.inverseBindMatrices, "inverseBindMatrices");
      const count = Math.min(jointNodes.length, ibm.count);
      for (let j = 0; j < count; j++) {
        for (let k = 0; k < 16; k++) {
          inverseBindMatrices[j * 16 + k] = Number(ibm.data[j * 16 + k] ?? 0);
        }
      }
    }
    for (let j = 0; j < jointNodes.length; j++) {
      const jNode = nodes[jointNodes[j]!];
      const jWorld = jNode?.worldMatrix;
      if (jWorld && jWorld.length === 16) {
        multiplyMat4ColMajor(
          jWorld,
          inverseBindMatrices.subarray(j * 16, j * 16 + 16),
          boneMatrices,
          j * 16
        );
      }
    }

    const morphDeltas = new Float32Array(Math.max(1, morphCount) * Math.max(1, vertexCount) * 4);
    const morphWeights = new Float32Array(morphCount);
    const weightSrc = nodes[nodeIndex]?.weights ?? meshes[meshIndex]?.weights;
    for (let m = 0; m < morphCount; m++) {
      morphWeights[m] = Number(weightSrc?.[m] ?? 0);
      const posTargetAccessor = rawTargets[m]?.POSITION;
      if (posTargetAccessor !== undefined && doc.accessors?.[posTargetAccessor]) {
        const deltaAcc = readAccessor(doc, posTargetAccessor, `morph_pos_${m}`);
        const n = Math.min(vertexCount, deltaAcc.count);
        for (let v = 0; v < n; v++) {
          const dst = (m * vertexCount + v) * 4;
          morphDeltas[dst + 0] = Number(deltaAcc.data[v * 3 + 0] ?? 0);
          morphDeltas[dst + 1] = Number(deltaAcc.data[v * 3 + 1] ?? 0);
          morphDeltas[dst + 2] = Number(deltaAcc.data[v * 3 + 2] ?? 0);
        }
      }
    }

    const identityMat4 = new Float32Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1
    ]);
    const worldMatrix = enableSkinning ? identityMat4 : Float32Array.from(nodeWorld);
    const indices =
      source.indices instanceof Uint32Array ? source.indices : Uint32Array.from(source.indices);
    return Object.freeze({
      instanceIndex,
      nodeIndex,
      skinIndex,
      vertexCount,
      baseVertices,
      skinData,
      indices,
      boneMatrices,
      jointNodeIndices: Uint32Array.from(jointNodes),
      inverseBindMatrices,
      worldMatrix,
      morphDeltas,
      morphWeights,
      material,
      baseColor: [
        material.diffuse_color.r,
        material.diffuse_color.g,
        material.diffuse_color.b
      ] as readonly [number, number, number],
      alpha: material.diffuse_color.a,
      metallic: material.metallic_factor ?? 0,
      roughness: material.roughness_factor ?? 0.5,
      ior: material.ior_factor ?? 1.5,
      emissive: [
        material.emissive_factor.r,
        material.emissive_factor.g,
        material.emissive_factor.b
      ] as readonly [number, number, number],
      alphaTested: material.transparency_mode === TransparencyMode.AlphaTested,
      alphaCutoff: material.alpha_cutoff ?? 0.5,
      doubleSided: source.materialRanges[0]?.doubleSided === true || material.draw_side === 2,
      enableSkinning,
      enableMorph: morphCount > 0
    });
  };

  type NormalizedMeshPrimitive = Readonly<{
    source: SourceGeometry;
    materialIndex: number;
    rawPrimitive?: GltfPrimitive;
  }>;
  const normalizedMeshes = new Map<number, readonly NormalizedMeshPrimitive[]>();
  const resolveMaterialIndex = (primitive: GltfPrimitive): number => {
    let materialIndex = primitive.material;
    if (materialIndex === undefined || materials[materialIndex] === undefined) {
      if (defaultMaterialIndex < 0) {
        defaultMaterialIndex = packedMaterials.length;
        packedMaterials.push(defaultMaterial);
      }
      materialIndex = defaultMaterialIndex;
    }
    return materialIndex;
  };
  const normalizeMesh = (meshIndex: number, preserveDeformPrimitives: boolean): readonly NormalizedMeshPrimitive[] => {
    if (!preserveDeformPrimitives) {
      const cached = normalizedMeshes.get(meshIndex);
      if (cached !== undefined) return cached;
    }
    const mesh = meshes[meshIndex];
    if (mesh === undefined) throw new Error(`glTF references missing mesh ${meshIndex}`);
    if (preserveDeformPrimitives || mesh.primitives.some((p) => (p.targets?.length ?? 0) > 0)) {
      const direct = Object.freeze(
        mesh.primitives.map((primitive, primitiveIndex) =>
          Object.freeze({
            source: primitiveToSourceGeometry(
              doc,
              primitive,
              `${mesh.name ?? `mesh-${meshIndex}`}/primitive-${primitiveIndex}`,
              geometryContext
            ),
            materialIndex: resolveMaterialIndex(primitive),
            rawPrimitive: primitive
          })
        )
      );
      if (!preserveDeformPrimitives) {
        normalizedMeshes.set(meshIndex, direct);
      }
      return direct;
    }
    const groups = new Map<
      string,
      {
        materialIndex: number;
        sources: SourceGeometry[];
      }
    >();
    for (let primitiveIndex = 0; primitiveIndex < mesh.primitives.length; primitiveIndex++) {
      const primitive = mesh.primitives[primitiveIndex]!;
      const source = primitiveToSourceGeometry(
        doc,
        primitive,
        `${mesh.name ?? `mesh-${meshIndex}`}/primitive-${primitiveIndex}`,
        geometryContext
      );
      const materialIndex = resolveMaterialIndex(primitive);
      const key = `${materialIndex}|${sourceGeometryMergeKey(source)}`;
      let group = groups.get(key);
      if (group === undefined) {
        group = { materialIndex, sources: [] };
        groups.set(key, group);
      }
      group.sources.push(source);
    }
    const normalized = Object.freeze(
      [...groups.values()].map((group, groupIndex) =>
        Object.freeze({
          source:
            group.sources.length === 1
              ? group.sources[0]!
              : mergeSourceGeometryGroup(
                  group.sources,
                  `${mesh.name ?? `mesh-${meshIndex}`}/static-merge-${groupIndex}`
                ),
          materialIndex: group.materialIndex
        })
      )
    );
    normalizedMeshes.set(meshIndex, normalized);
    return normalized;
  };

  const nodes = doc.nodes ?? [];
  const meshes = doc.meshes ?? [];
  for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex++) {
    const node = nodes[nodeIndex]!;
    if (node.mesh === undefined) continue;
    const skinIndex = node.skin !== undefined ? node.skin : -1;
    const normalized = normalizeMesh(node.mesh, skinIndex >= 0);
    const world = node.worldMatrix;
    if (world === undefined || world.length !== 16) {
      throw new Error(`glTF node ${nodeIndex} has no validated world transform`);
    }
    for (let primitiveIndex = 0; primitiveIndex < normalized.length; primitiveIndex++) {
      const product = normalized[primitiveIndex]!;
      const geometryKey = `${node.mesh}:${primitiveIndex}`;
      let geometryIndex = geometryMap.get(geometryKey);
      if (geometryIndex === undefined) {
        geometryIndex = packedGeometries.length;
        packedGeometries.push(product.source);
        geometryMap.set(geometryKey, geometryIndex);
      }
      const source = packedGeometries[geometryIndex]!;
      const materialIndex = product.materialIndex;
      const material = packedMaterials[materialIndex]!;
      const instanceIndex = geometryIndices.length;
      let isDeformedPrimitive = false;
      if (product.rawPrimitive !== undefined) {
        const deform = buildDeformationPayload(
          instanceIndex,
          nodeIndex,
          skinIndex,
          node.mesh,
          product.rawPrimitive,
          source,
          material,
          world
        );
        if (deform !== null) {
          deformations.push(deform);
          isDeformedPrimitive = true;
        }
      }
      if (isDeformedPrimitive) {
        // Rendered live via GpuWorld -> DeformationComputePass -> DeformedGeometryPass
        // (no frozen bind-pose duplicate static ghost in GpuScene).
        continue;
      }
      let instanceFlags = instanceShadowFlagsFromExtras(node.extras);
      if (material.transparency_mode === TransparencyMode.AlphaTested) {
        instanceFlags |= GPU_INSTANCE_FLAGS.AlphaTested;
      }
      if (material.transparency_mode === TransparencyMode.Transparent) {
        instanceFlags |= GPU_INSTANCE_FLAGS.Transparent;
        const solidFullRefractiveShadow =
          (material.transmission_factor ?? 0) >= 0.95 &&
          (material.diffuse_color?.a ?? 1) >= 0.99 &&
          (material.thickness_factor ?? 0) > 1e-5 &&
          (material.roughness_factor ?? 1) <= 0.08;
        if (!solidFullRefractiveShadow) {
          instanceFlags |= GPU_INSTANCE_FLAGS.NonBlockingTransparentShadow;
        }
      }
      const materialRange = source.materialRanges[0];
      if (materialRange?.doubleSided === true) instanceFlags |= GPU_INSTANCE_FLAGS.DoubleSided;
      geometryIndices.push(geometryIndex);
      materialIndices.push(materialIndex);
      transforms.push(...world);
      boundsSpheres.push(...source.bounds.sphere);
      boundsMin.push(source.bounds.box[0]!, source.bounds.box[1]!, source.bounds.box[2]!);
      boundsMax.push(source.bounds.box[3]!, source.bounds.box[4]!, source.bounds.box[5]!);
      flags.push(instanceFlags);
      debugIds.push(debugIds.length + 1);
      if (material.transparency_mode === TransparencyMode.AlphaTested) {
        const ommKey = `${geometryIndex}:${materialIndex}`;
        let omm = ommCache.get(ommKey);
        if (!ommCache.has(ommKey)) {
          omm = tryBuildGltfMaskOmm(source, material);
          ommCache.set(ommKey, omm);
        }
        instanceOmms.push(omm);
        if (omm !== undefined) hasAnyOmm = true;
      } else {
        instanceOmms.push(undefined);
      }
    }
  }
  if (geometryIndices.length === 0 && deformations.length === 0) {
    throw new Error("glTF contains no triangle primitives for Packed import");
  }
  return Object.freeze({
    geometries: Object.freeze(packedGeometries),
    materials: Object.freeze(packedMaterials),
    geometryIndices: Uint32Array.from(geometryIndices),
    materialIndices: Uint32Array.from(materialIndices),
    transforms: Float32Array.from(transforms),
    boundsSpheres: Float32Array.from(boundsSpheres),
    boundsMin: Float32Array.from(boundsMin),
    boundsMax: Float32Array.from(boundsMax),
    flags: Uint32Array.from(flags),
    debugIds: Uint32Array.from(debugIds),
    ...(hasAnyOmm ? { opacityMicromaps: Object.freeze(instanceOmms) } : {}),
    ...(deformations.length > 0 ? { deformations: Object.freeze(deformations) } : {})
  });
}

function sourceGeometryMergeKey(source: SourceGeometry): string {
  const material = source.materialRanges[0];
  return JSON.stringify({
    topology: source.topology,
    material: material && [material.materialId, material.alphaMode, material.doubleSided],
    attributes: [...source.attributes.values()].map((stream) => [
      stream.semantic,
      stream.componentCount,
      stream.normalized,
      stream.dataType
    ])
  });
}

/** Merges material/layout-compatible primitives without baking node transforms. */
function mergeSourceGeometryGroup(sources: readonly SourceGeometry[], sourceId: string): SourceGeometry {
  if (sources.length < 2) throw new RangeError("Static merge requires at least two sources");
  const first = sources[0]!;
  const key = sourceGeometryMergeKey(first);
  if (sources.some((source) => sourceGeometryMergeKey(source) !== key)) {
    throw new Error("Static merge sources have incompatible material or attribute layouts");
  }
  const totalVertices = sources.reduce((sum, source) => sum + source.vertexCount, 0);
  const totalIndices = sources.reduce((sum, source) => sum + source.indices.length, 0);
  if (
    !Number.isSafeInteger(totalVertices) ||
    totalVertices > 0xffffffff ||
    !Number.isSafeInteger(totalIndices) ||
    totalIndices > 0xffffffff
  ) {
    throw new RangeError("Static merge exceeds u32 geometry capacity");
  }
  const indices = new Uint32Array(totalIndices);
  let indexCursor = 0;
  let vertexBase = 0;
  for (const source of sources) {
    for (let index = 0; index < source.indices.length; index++) {
      const value = vertexBase + source.indices[index]!;
      if (value > 0xffffffff) throw new RangeError("Static merge index exceeds u32");
      indices[indexCursor++] = value;
    }
    vertexBase += source.vertexCount;
  }
  const attributes = [...first.attributes.values()].map((firstStream) => {
    const totalValues = totalVertices * firstStream.componentCount;
    const Constructor = firstStream.data.constructor as unknown as new (length: number) => SourceNumericArray;
    const data = new Constructor(totalValues);
    let valueCursor = 0;
    for (const source of sources) {
      const stream = source.attributes.get(firstStream.semantic)!;
      (data as SourceNumericArray & { set(values: ArrayLike<number>, offset: number): void }).set(
        stream.data,
        valueCursor
      );
      valueCursor += stream.data.length;
    }
    return {
      semantic: firstStream.semantic,
      componentCount: firstStream.componentCount,
      normalized: firstStream.normalized,
      data
    };
  });
  const material = first.materialRanges[0]!;
  return createSourceGeometry({
    sourceId,
    indices,
    attributes,
    materialRanges: [
      {
        firstTriangle: 0,
        triangleCount: totalIndices / 3,
        materialId: material.materialId,
        alphaMode: material.alphaMode,
        doubleSided: material.doubleSided
      }
    ]
  });
}

/**
 * Public Product-first glTF facade.
 *
 * The facade owns only the Worker/Product provider. GPU admission and Scene
 * publication belong to Renderer.prepare(), independently of the loader lifetime.
 */
export function load_gltf(source: string | Blob, options: LoadGltfOptions = {}): WebCookRuntimeAsset {
  const budgets: WebCookBudgets = Object.freeze({
    ...DEFAULT_LOAD_GLTF_BUDGETS,
    ...(options.budgets ?? {})
  });
  const worker =
    options.worker ??
    createDefaultWebCookWorker({
      maxCanonicalInputBytes: budgets.maxSourceBytes,
      maxSourceWindowBytes: budgets.maxSourceBytes,
      maxDecodedProductBytes: budgets.maxOutputBytes,
      runtimeProfile: options.runtimeProfile,
      maxWorkers: budgets.maxConcurrentWorkers
    });
  const sessionId = options.sessionId ?? `load-gltf-${crypto.randomUUID()}`;
  const sessionGeneration = options.sessionGeneration ?? 1;
  const initialOutputPageCredits = options.initialOutputPageCredits ?? 64;
  return WebCookRuntimeAsset.open(source, {
    scene: options.scene,
    maxMetadataBytes: options.maxMetadataBytes,
    materialOverrides: options.materialOverrides,
    expectedSourceIdentityHash: options.expectedSourceIdentityHash,
    worker,
    sessionId,
    sessionGeneration,
    runtimeProfile: options.runtimeProfile,
    budgets,
    recipe: options.recipe,
    initialOutputPageCredits,
    maxBufferedPages: options.maxBufferedPages ?? initialOutputPageCredits,
    maxBufferedBytes: options.maxBufferedBytes ?? initialOutputPageCredits * WEB_COOK_TRANSFER_BYTES,
    ledger: options.ledger ?? DEFAULT_LOAD_GLTF_LEDGER,
    priority: options.priority,
    initialSourcePriorities: options.initialSourcePriorities,
    bootstrap: options.bootstrap,
    source: options.source,
    onSceneCatalogReady: options.onSceneCatalogReady,
    onProgress: options.onProgress,
    onProductTaskTrace: options.onProductTaskTrace
  });
}

/**
 * Loads glTF into the R2 device-independent Packed seam. Expensive Meshlet,
 * hierarchy and BVH generation remains the Geometry Cooker responsibility.
 */
/** @internal Legacy oracle/tool route; not exported from the public package. */
export async function load_gltf_packed(
  url: string,
  { fileMap }: { fileMap?: GltfFileMap } = {}
): Promise<PackedGltfSource> {
  const loader = new GltfLoader();
  if (fileMap) loader.fileMap = fileMap;
  const doc = await loader.loadFromUrl(url);
  return buildPackedGltfSource(doc);
}

export type { GltfFileMap };
