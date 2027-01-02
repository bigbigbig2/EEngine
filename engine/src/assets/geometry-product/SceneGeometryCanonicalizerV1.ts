import { compileMaterialUsage } from "../MaterialUsage.js";
import { INSTANCE_CASTS_SHADOW, INSTANCE_RECEIVES_SHADOW } from "../../core/InstanceShadowSemantics.js";
import type { Geometry } from "../../geometry/Geometry.js";
import { decodeGeometryVertexComponent } from "../VertexComponentDecode.js";
import type { SourceVertexStream } from "../SourceGeometry.js";
import type { Mesh } from "../../scene/Mesh.js";
import type { Scene } from "../../scene/Scene.js";
import { DrawSide, TransparencyMode } from "../../material/enums.js";
import type { StandardMaterial } from "../../material/StandardMaterial.js";
import type { VirtualGeometryGeometryProfile } from "../../gpu/GpuRenderWorld.js";
import {
  WEB_GEOMETRY_ATTRIBUTE_COLOR,
  WEB_GEOMETRY_ATTRIBUTE_NORMAL,
  WEB_GEOMETRY_ATTRIBUTE_POSITION,
  WEB_GEOMETRY_ATTRIBUTE_TANGENT,
  WEB_GEOMETRY_ATTRIBUTE_UV0,
  WEB_GEOMETRY_ATTRIBUTE_UV1,
  WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS,
  WEB_GEOMETRY_MESHLET_BLEND,
  WEB_GEOMETRY_MESHLET_CASTS_SHADOW,
  WEB_GEOMETRY_MESHLET_MASK,
  WEB_GEOMETRY_MESHLET_OPAQUE,
  WEB_GEOMETRY_MESHLET_TWO_SIDED,
  cookWebGeometryWasmV1,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
  type EmscriptenWebGeometryCookerModuleV1,
  type WebCanonicalGeometryDomainV1
} from "../web-cook/wasm/WebGeometryCookerAbi.js";
import { createGeometryCookRecipeV4, type GeometryCookRecipeV4 } from "../GeometryCookRecipe.js";
import type { GeometryProductRevisionSourceV1, GeometryProductProviderV1 } from "./GeometryProductV1.js";
import { meshSdfSourceFromPagesV1, type GeometryMeshSdfSourceV1 } from "./GeometryMeshSdfSourceV1.js";
import { decodeGeometryProductDescriptorBinaryV1 } from "./GeometryProductBinaryV1.js";
import {
  cookWasmGeometryProductRevisionV1,
  type WasmGeometryProductRevisionV1
} from "./WasmGeometryProductV1.js";
import type { VirtualGeometrySceneInstanceV1 } from "./VirtualGeometrySceneSourceV1.js";

/**
 * Runtime ordinary-Scene producer.
 *
 * It converts owned authoring geometry versions from an ordinary `Scene` into
 * the same canonical geometry ABI the GLB route feeds the WASM cooker, so a
 * procedural, deserialized or cooked-in-app Scene reaches the identical
 * Geometry Product, residency and Visibility path instead of the V2
 * GeometryAssetPackage owner. It owns no GPU object, never parses files and
 * never uploads.
 */
export interface SceneGeometryCanonicalizationV1 {
  /** One domain per geometry and cook compatibility, in stable Scene order. */
  readonly domains: readonly WebCanonicalGeometryDomainV1[];
  /** Per-domain geometry profile, index-aligned with `domains`. */
  readonly profiles: readonly VirtualGeometryGeometryProfile[];
  /** Material dictionary; `instances[].materialIndex` addresses it. */
  readonly materials: readonly StandardMaterial[];
  /** Instances in stable Scene order, addressing `domains` by asset index. */
  readonly instances: readonly VirtualGeometrySceneInstanceV1[];
  /** `mesh.geometry` per domain, for callers that keep a CPU association. */
  readonly geometries: readonly Geometry[];
  /** Canonical cook input; its SHA-256 is the Product source identity. */
  readonly canonicalInput: ArrayBuffer;
}

export interface SceneGeometryProductOptions {
  readonly module: EmscriptenWebGeometryCookerModuleV1;
  readonly producerId: string;
  readonly producerVersion: string;
  readonly recipe?: Partial<GeometryCookRecipeV4>;
  readonly maxDecodedProductBytes: number;
  readonly revision?: number;
  readonly replaces?: Readonly<{ productId: Uint8Array; revision: number }>;
}

export interface CookedSceneGeometryProductV1 {
  readonly revision: WasmGeometryProductRevisionV1;
  readonly canonicalization: SceneGeometryCanonicalizationV1;
  /** Single-revision provider for CPU Product model consumers. */
  readonly provider: GeometryProductProviderV1;
}

import { geometryAppearanceProfile } from "../GeometryAppearanceProfile.js";

/**
 * Canonicalizes one ordinary Scene into cookable geometry domains plus the
 * instance records the Product scene source needs.
 *
 * Concrete material bindings remain on instances. Only flags, live attributes
 * and the authored LOD metric can require a different geometry prototype.
 */
export function canonicalizeSceneGeometryV1(scene: Scene): SceneGeometryCanonicalizationV1 {
  if (scene.hasModelInstances || scene.sources.length > 0)
    throw new Error(
      "ModelInstance requires the unified source publisher; it cannot be cooked as ordinary Mesh nodes"
    );
  scene.updateMatrices();
  const meshes = scene.instances.instances.slice();
  if (meshes.length === 0) throw new RangeError("Runtime Geometry Product requires a non-empty Scene");
  const domains: WebCanonicalGeometryDomainV1[] = [];
  const profiles: VirtualGeometryGeometryProfile[] = [];
  const geometries: Geometry[] = [];
  const materials: StandardMaterial[] = [];
  const instances: VirtualGeometrySceneInstanceV1[] = [];
  const domainByKey = new Map<string, number>();
  const materialIndexByMaterial = new Map<StandardMaterial, number>();

  for (const mesh of meshes) {
    if ((mesh as Mesh & { readonly isSkinnedMesh?: boolean }).isSkinnedMesh === true) {
      throw new Error("Runtime Geometry Product does not support SkinnedMesh yet");
    }
    const geometry = mesh.geometry as Geometry;
    const material = mesh.material as StandardMaterial | undefined;
    if (!material || typeof material !== "object") throw new Error(`Scene mesh ${mesh.id} has no material`);
    if (typeof geometry?.getVertexCount !== "function")
      throw new Error(`Scene mesh ${mesh.id} is not backed by authoring geometry`);
    let materialIndex = materialIndexByMaterial.get(material);
    if (materialIndex === undefined) {
      materialIndex = materials.length;
      materials.push(material);
      materialIndexByMaterial.set(material, materialIndex);
    }
    const usage = compileMaterialUsage([material], () => 0);
    const slots = [
      "albedo",
      "normal",
      "orm",
      "occlusion",
      "emissive",
      "specular",
      "specular_color",
      "clearcoat",
      "clearcoat_roughness",
      "clearcoat_normal"
    ] as const;
    const sampling = slots.map((slot) => {
      const prefix = slot === "albedo" ? "base_color" : slot;
      const values = material as unknown as Record<string, unknown>;
      return values[`texture_${slot}`] ? [values[`${prefix}_uv_set`], values[`${prefix}_uv_scale`]] : null;
    });
    const key = JSON.stringify([
      geometry.id,
      material.transparency_mode,
      material.draw_side,
      usage.geometry,
      sampling
    ]);
    let domainIndex = domainByKey.get(key);
    if (domainIndex === undefined) {
      const canonical = canonicalizeGeometry(geometry, material, 0);
      domainIndex = domains.length;
      domains.push(canonical.domain);
      profiles.push(canonical.profile);
      geometries.push(geometry);
      domainByKey.set(key, domainIndex);
    }
    instances.push({
      assetIndex: domainIndex,
      materialIndex,
      transform: Float32Array.from(mesh.worldMatrix),
      flags:
        (mesh.castShadow ? INSTANCE_CASTS_SHADOW : 0) | (mesh.receiveShadow ? INSTANCE_RECEIVES_SHADOW : 0)
    });
  }

  const canonicalInput = encodeWebCanonicalGeometryV1(domains);
  return Object.freeze({
    domains: Object.freeze(domains),
    profiles: Object.freeze(profiles),
    materials: Object.freeze(materials),
    instances: Object.freeze(instances),
    geometries: Object.freeze(geometries),
    canonicalInput
  });
}

/** Cooks one ordinary Scene into a Product revision ready for admission. */
export async function cookSceneGeometryProductV1(
  scene: Scene,
  options: SceneGeometryProductOptions
): Promise<CookedSceneGeometryProductV1> {
  if (!options?.module) throw new RangeError("Runtime Geometry Product requires a WASM cooker module");
  if (options.replaces !== undefined && (options.revision ?? 0) <= options.replaces.revision)
    throw new RangeError("a replacement revision must be newer than the revision it replaces");
  const canonicalization = canonicalizeSceneGeometryV1(scene);
  const sourceIdentityHash = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", canonicalization.canonicalInput)
  );
  const recipeInput = encodeWebGeometryCookRecipeV1(createGeometryCookRecipeV4(options.recipe));
  const revision = await cookWasmGeometryProductRevisionV1(
    options.module,
    canonicalization.canonicalInput,
    recipeInput,
    {
      producerId: options.producerId,
      producerVersion: options.producerVersion,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash,
      revision: options.revision ?? 0,
      ...(options.replaces === undefined ? {} : { replaces: options.replaces }),
      maxDecodedProductBytes: options.maxDecodedProductBytes
    }
  );
  return Object.freeze({
    revision,
    canonicalization,
    provider: singleRevisionProvider(revision, canonicalization)
  });
}

/**
 * Largest placement scale per Product asset (column lengths of the instance transforms);
 * an asset without an instance takes 1. The mesh SDF brixel of an asset is 0.1 m
 * divided by this, so no placement is coarser than 0.1 m (design 4.1).
 */
export function sceneGeometryMaxInstanceScalesV1(canonicalization: SceneGeometryCanonicalizationV1): number[] {
  const scales = new Array<number>(canonicalization.domains.length).fill(0);
  for (const instance of canonicalization.instances) {
    const m = instance.transform;
    let scale = 0;
    for (let column = 0; column < 3; column++)
      scale = Math.max(scale, Math.hypot(m[column * 4]!, m[column * 4 + 1]!, m[column * 4 + 2]!));
    if (scale > 0 && Number.isFinite(scale))
      scales[instance.assetIndex] = Math.max(scales[instance.assetIndex]!, scale);
  }
  return scales.map((scale) => (scale > 0 ? scale : 1));
}

/**
 * Provider over one already-cooked revision. CPU Product model consumers calls
 * `revisions()` once; the revision stays re-readable because the WASM result
 * keeps its pages until `release()`. GI P2-3: the mesh SDF stage runs on the first
 * `openMeshSdf` (one asset per macrotask) and is kept with the source; MASK
 * triangles stay excluded on this path (no coverage image decoder).
 */
function singleRevisionProvider(
  revision: WasmGeometryProductRevisionV1,
  canonicalization: SceneGeometryCanonicalizationV1
): CookedSceneGeometryProductV1["provider"] {
  let consumed = false;
  let released = false;
  let meshSdf: Promise<GeometryMeshSdfSourceV1 | null> | undefined;
  const source: GeometryProductRevisionSourceV1 = Object.freeze({
    descriptor: decodeDescriptor(revision.descriptor),
    readPage: (pageId: number, signal?: AbortSignal) =>
      signal?.aborted
        ? Promise.reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"))
        : revision.readPage(pageId),
    openMeshSdf: (): Promise<GeometryMeshSdfSourceV1 | null> =>
      (meshSdf ??= released
        ? Promise.resolve(null)
        : revision
            .buildMeshSdf(
              { maxInstanceScales: sceneGeometryMaxInstanceScalesV1(canonicalization) },
              { assetsPerStep: 1, yieldStep: () => new Promise<void>((resolve) => setTimeout(resolve, 0)) }
            )
            .then((sdf) =>
              meshSdfSourceFromPagesV1(sdf.sectionBytes, canonicalization.domains.length, sdf.pages)
            )),
    release: () => {
      released = true;
      revision.release();
    }
  });
  const provider = {
    async *revisions(): AsyncIterable<GeometryProductRevisionSourceV1> {
      if (consumed) return;
      consumed = true;
      yield source;
    }
  };
  return provider;
}

interface CanonicalGeometry {
  readonly domain: WebCanonicalGeometryDomainV1;
  readonly profile: VirtualGeometryGeometryProfile;
}

export function canonicalizeGeometry(
  geometry: Geometry,
  material: StandardMaterial,
  materialId: number
): CanonicalGeometry {
  const source = geometry.snapshot();
  const vertexCount = source.vertexCount;
  const vertices = new Float32Array(vertexCount * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const offset = vertex * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
    vertices[offset + 9] = 1;
    vertices[offset + 14] = vertices[offset + 15] = vertices[offset + 16] = vertices[offset + 17] = 1;
  }
  const attributes = source.attributes;
  let attributeMask = WEB_GEOMETRY_ATTRIBUTE_POSITION;
  copyStream(attributes.get("position"), 3, vertices, 0, vertexCount, "position");
  const streams = [
    ["normal", 3, 3, WEB_GEOMETRY_ATTRIBUTE_NORMAL],
    ["tangent", 4, 6, WEB_GEOMETRY_ATTRIBUTE_TANGENT],
    ["uv0", 2, 10, WEB_GEOMETRY_ATTRIBUTE_UV0],
    ["uv1", 2, 12, WEB_GEOMETRY_ATTRIBUTE_UV1],
    ["color", 3, 14, WEB_GEOMETRY_ATTRIBUTE_COLOR]
  ] as const;
  for (const [name, components, offset, mask] of streams) {
    const stream = attributes.get(name);
    if (stream !== undefined) {
      copyStream(stream, components, vertices, offset, vertexCount, name);
      attributeMask |= mask;
    }
  }
  const indices = source.indices;

  const alpha =
    material.transparency_mode === TransparencyMode.Transparent
      ? WEB_GEOMETRY_MESHLET_BLEND
      : material.transparency_mode === TransparencyMode.AlphaTested
        ? WEB_GEOMETRY_MESHLET_MASK
        : WEB_GEOMETRY_MESHLET_OPAQUE;
  const meshletFlags =
    alpha |
    WEB_GEOMETRY_MESHLET_CASTS_SHADOW |
    (material.draw_side === DrawSide.Double ? WEB_GEOMETRY_MESHLET_TWO_SIDED : 0);
  const slots = [
    [material.texture_albedo, material.base_color_uv_set, material.base_color_uv_scale],
    [material.texture_normal, material.normal_uv_set, material.normal_uv_scale],
    [material.texture_orm, material.orm_uv_set, material.orm_uv_scale],
    [material.texture_occlusion, material.occlusion_uv_set, material.occlusion_uv_scale],
    [material.texture_emissive, material.emissive_uv_set, material.emissive_uv_scale],
    [material.texture_specular, material.specular_uv_set, material.specular_uv_scale],
    [material.texture_specular_color, material.specular_color_uv_set, material.specular_color_uv_scale],
    [material.texture_clearcoat, material.clearcoat_uv_set, material.clearcoat_uv_scale],
    [
      material.texture_clearcoat_roughness,
      material.clearcoat_roughness_uv_set,
      material.clearcoat_roughness_uv_scale
    ],
    [material.texture_clearcoat_normal, material.clearcoat_normal_uv_set, material.clearcoat_normal_uv_scale]
  ] as const;
  const textureSlots = slots.map(([texture, texCoord, scale]) => (texture ? { texCoord, scale } : undefined));
  const appearance = geometryAppearanceProfile(textureSlots, textureSlots[1]);
  return Object.freeze({
    domain: Object.freeze({
      materialId,
      emissionMask: compileMaterialUsage([material], () => 0).geometry.attributeMask,
      meshletFlags,
      attributeMask,
      generateNormals: !attributes.has("normal"),
      appearance,
      vertices,
      indices
    }),
    profile: Object.freeze({
      hasAuthoredVertexColor: attributes.has("color"),
      hasUv0: attributes.has("uv0"),
      hasUv1: attributes.has("uv1"),
      hasUv2: false,
      hasNormal: true,
      hasTangent: attributes.has("tangent")
    })
  });
}

function copyStream(
  stream: SourceVertexStream | undefined,
  components: number,
  vertices: Float32Array,
  offset: number,
  vertexCount: number,
  name: string
): void {
  if (
    stream === undefined ||
    stream.vertexCount !== vertexCount ||
    (stream.componentCount !== components && !(name === "color" && stream.componentCount === 4))
  ) {
    throw new RangeError(`Geometry ${name} stream does not match its required layout`);
  }
  for (let vertex = 0; vertex < vertexCount; vertex++) {
    for (let component = 0; component < stream.componentCount; component++) {
      const raw = stream.data[vertex * stream.componentCount + component]!;
      const value = decodeGeometryVertexComponent(raw, stream.dataType, stream.normalized);
      if (!Number.isFinite(Math.fround(value))) {
        throw new RangeError(`Geometry ${name} contains non-finite data`);
      }
      vertices[vertex * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS + offset + component] = value;
    }
  }
}

function decodeDescriptor(bytes: ArrayBuffer): GeometryProductRevisionSourceV1["descriptor"] {
  // The revision already validated its own descriptor; decode it again so the
  // provider hands admission exactly the frozen descriptor it will verify.
  return decodeGeometryProductDescriptorBinaryV1(bytes);
}
