import { ModelAsset } from "../ModelAsset.js";
import { ModelDefinition } from "../ModelDefinition.js";
import type { Geometry } from "../../geometry/Geometry.js";
import type { StandardMaterial } from "../../material/StandardMaterial.js";
import { DrawSide, TransparencyMode } from "../../material/enums.js";
import { mat4Identity } from "../../core/math/Mat4.js";
import { canonicalizeGeometry } from "./SceneGeometryCanonicalizerV1.js";
import { MemoryWebGeometryPageSpillStoreV1 } from "./WebGeometryPageSpillStoreV1.js";
import { cookWasmGeometryProductRevisionV1 } from "./WasmGeometryProductV1.js";
import { createGeometryCookRecipeV4 } from "../GeometryCookRecipe.js";
import { decodeGeometryProductDescriptorBinaryV1 } from "./GeometryProductBinaryV1.js";
import { meshSdfSourceFromPagesV1, type GeometryMeshSdfSourceV1 } from "./GeometryMeshSdfSourceV1.js";
import {
  createDefaultWebGeometryCookerModule,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
  type EmscriptenWebGeometryCookerModuleV1
} from "../web-cook/wasm/WebGeometryCookerAbi.js";
import type { ModelInstanceContent } from "../../scene/ModelInstance.js";

// CPU-only sharing follows the immutable Geometry version. Weak entries cannot
// extend source/Worker/page lifetime or share mutable device publications.
const contents = new WeakMap<Geometry, Map<string, WeakRef<ModelInstanceContent>>>();
// Reuse a single Emscripten cooker module across procedural models so multi-mesh scenes
// (e.g. 48+ procedural geometries) do not instantiate dozens of redundant WASM heaps (~3.4 GiB).
let sharedCookerModule: Promise<EmscriptenWebGeometryCookerModuleV1> | null = null;
function getSharedProceduralCookerModule(): Promise<EmscriptenWebGeometryCookerModuleV1> {
  if (sharedCookerModule === null) {
    sharedCookerModule = createDefaultWebGeometryCookerModule().catch((error) => {
      sharedCookerModule = null;
      throw error;
    });
  }
  return sharedCookerModule;
}

/** Ordinary immutable Geometry uses the same content/Product owner as GLB.
 * Only baked compatibility enters its key; parameter edits never restart cook. */
export function proceduralModelKey(geometry: Geometry, material: StandardMaterial): string {
  const roles = [
    "base_color",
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
  const textures = [
    material.texture_albedo,
    material.texture_normal,
    material.texture_orm,
    material.texture_occlusion,
    material.texture_emissive,
    material.texture_specular,
    material.texture_specular_color,
    material.texture_clearcoat,
    material.texture_clearcoat_roughness,
    material.texture_clearcoat_normal
  ];
  return JSON.stringify([
    geometry.id,
    material.transparency_mode,
    material.draw_side,
    material.anisotropy_strength > 1e-4,
    roles.map((role, i) => (textures[i] ? [material[`${role}_uv_set`], material[`${role}_uv_scale`]] : null))
  ]);
}

export function createProceduralModel(geometry: Geometry, material: StandardMaterial): ModelAsset {
  const key = proceduralModelKey(geometry, material);
  let variants = contents.get(geometry);
  const existing = variants?.get(key)?.deref();
  if (existing && !existing.disposed) {
    return ModelAsset._fromContent(existing);
  }
  if (!variants) {
    variants = new Map();
    contents.set(geometry, variants);
  }
  for (const [prior, reference] of variants) {
    const content = reference.deref();
    if (!content || content.disposed) {
      variants.delete(prior);
    }
  }
  const { domain, profile } = canonicalizeGeometry(geometry, material, 0);
  const definition = new ModelDefinition({
    nodes: [{ id: 0, parentId: null, localMatrix: mat4Identity() }],
    primitives: [
      {
        nodeId: 0,
        geometryIndex: 0,
        materialSlot: 0,
        boundsSphere: [...geometry.bounds.sphere] as [number, number, number, number]
      }
    ],
    materials: [
      {
        materialIndex: 0,
        alphaMode:
          material.transparency_mode === TransparencyMode.AlphaTested
            ? "MASK"
            : material.transparency_mode === TransparencyMode.Transparent
              ? "BLEND"
              : "OPAQUE",
        doubleSided: material.draw_side === DrawSide.Double,
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: 1,
        roughnessFactor: 1,
        emissiveFactor: [0, 0, 0],
        alphaCutoff: 0.5,
        unlit: false
      }
    ]
  });
  let released = false;
  // Keep the transient canonical bytes in the cook activation, not in the
  // long-lived content closures that retain its immutable profile and receipt.
  const result = (async (input: ArrayBuffer) => {
    const module = await getSharedProceduralCookerModule();
    const sourceIdentityHash = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
    const revision = await cookWasmGeometryProductRevisionV1(
      module,
      input,
      encodeWebGeometryCookRecipeV1(createGeometryCookRecipeV4()),
      {
        producerId: "eengine-procedural-geometry",
        producerVersion: "1",
        sourceIdentityKind: "content-sha256",
        sourceIdentityHash,
        revision: 0,
        maxDecodedProductBytes: 256 * 1024 * 1024
      }
    );
    if (released) {
      revision.release();
      throw new Error("Procedural content released during cook");
    }
    return revision;
  })(encodeWebCanonicalGeometryV1([domain]));
  void result.catch(() => undefined);
  const release = async () => {
    if (released) {
      return;
    }
    released = true;
    const revision = await result.catch(() => undefined);
    revision?.release();
  };
  const asset = ModelAsset.from(definition, {
    store: new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 256 * 1024 * 1024 }),
    task: {
      provider: {
        async *revisions() {
          const revision = await result;
          let meshSdf: Promise<GeometryMeshSdfSourceV1 | null> | undefined;
          yield {
            descriptor: decodeGeometryProductDescriptorBinaryV1(revision.descriptor),
            readPage: (pageId: number) => revision.readPage(pageId),
            // GI P2-3: one shared content serves every placement, so the SDF is built at
            // scale 1 (0.1 m asset-local brixel); compose rescales distances per instance.
            // MASK triangles stay excluded (no coverage image decoder on this path).
            openMeshSdf: (): Promise<GeometryMeshSdfSourceV1 | null> =>
              (meshSdf ??= released
                ? Promise.resolve(null)
                : revision
                    .buildMeshSdf({ maxInstanceScales: [1] })
                    .then((sdf) => meshSdfSourceFromPagesV1(sdf.sectionBytes, 1, sdf.pages))),
            release: () => revision.release()
          };
        }
      },
      finish: release,
      release
    },
    mapProduct: async () => ({ materials: [material], profiles: [profile] }),
    release() {}
  });
  variants.set(key, new WeakRef(asset._renderContent));
  return asset;
}
