import type { GeometryAssetPackage } from "../assets/GeometryAssetPackage.js";
import type { Material } from "../material/Material.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import type { Mesh } from "../scene/Mesh.js";
import type { Scene } from "../scene/Scene.js";
import type { Geometry } from "../geometry/Geometry.js";
import type { PackedSceneSource } from "./GpuRenderWorld.js";
import { instanceShadowFlagsFromExtras } from "../core/InstanceShadowSemantics.js";

/** Explicit CPU geometry-to-package binding used by the ordinary Scene adapter. */
export interface SceneGeometryAssetBinding {
  readonly geometry: Geometry;
  readonly asset: GeometryAssetPackage;
}

export interface AdaptedSceneSource {
  readonly source: PackedSceneSource;
  /** Stable initial instance order used to translate SceneChangeSet nodes to indices. */
  readonly meshes: readonly Mesh[];
}

/**
 * Legacy ordinary-Scene adapter for the pre-Product package path. New public
 * loading and Product Scene publication must use SceneGeometryCanonicalizerV1
 * plus Renderer.uploadCookedSceneProduct. RendererCore still uses this bridge
 * for ordinary-scene recovery; retiring it requires a separate ownership cutover.
 */
export function createPackedSceneSourceFromScene(
  scene: Scene,
  geometryAssets: readonly SceneGeometryAssetBinding[]
): AdaptedSceneSource {
  if (scene.hasModelInstances)
    throw new Error(
      "ModelInstance requires the unified source publisher; ordinary Mesh adaptation would omit its content"
    );
  scene.updateMatrices();
  const meshes = scene.instances.instances.slice();
  if (meshes.length === 0) {
    throw new RangeError("Cannot register an empty ordinary Scene in the GPU Render World");
  }

  const packageByGeometry = new Map<Geometry, GeometryAssetPackage>();
  for (const binding of geometryAssets) {
    const previous = packageByGeometry.get(binding.geometry);
    if (previous !== undefined && previous !== binding.asset) {
      throw new Error("Scene geometry has more than one cooked GeometryAssetPackage binding");
    }
    packageByGeometry.set(binding.geometry, binding.asset);
  }

  const geometries: GeometryAssetPackage[] = [];
  const geometryIndexByGeometry = new Map<Geometry, number>();
  const materials: StandardMaterial[] = [];
  const materialIndexByMaterial = new Map<StandardMaterial, number>();
  const geometryIndices = new Uint32Array(meshes.length);
  const materialIndices = new Uint32Array(meshes.length);
  const currentTransforms = new Float32Array(meshes.length * 16);
  const boundsSpheres = new Float32Array(meshes.length * 4);
  const boundsMin = new Float32Array(meshes.length * 3);
  const boundsMax = new Float32Array(meshes.length * 3);
  const debugIds = new Uint32Array(meshes.length);

  for (let index = 0; index < meshes.length; index++) {
    const mesh = meshes[index]!;
    if ((mesh as Mesh & { readonly isSkinnedMesh?: boolean }).isSkinnedMesh === true) {
      throw new Error(
        "Ordinary Scene SkinnedMesh is unsupported by the current GPU Render World product scope"
      );
    }
    const asset = packageByGeometry.get(mesh.geometry);
    if (asset === undefined) {
      throw new Error(`Ordinary Scene mesh ${mesh.id} has no cooked GeometryAssetPackage binding`);
    }
    let geometryIndex = geometryIndexByGeometry.get(mesh.geometry);
    if (geometryIndex === undefined) {
      geometryIndex = geometries.length;
      geometries.push(asset);
      geometryIndexByGeometry.set(mesh.geometry, geometryIndex);
    }
    const material = requireStandardMaterial(mesh.material, mesh);
    let materialIndex = materialIndexByMaterial.get(material);
    if (materialIndex === undefined) {
      materialIndex = materials.length;
      materials.push(material);
      materialIndexByMaterial.set(material, materialIndex);
    }
    geometryIndices[index] = geometryIndex;
    materialIndices[index] = materialIndex;
    currentTransforms.set(mesh.worldMatrix, index * 16);
    // Culling bounds follow the cooked package that owns the GPU geometry,
    // not a mutable loader/runtime geometry object.
    boundsSpheres.set(asset.directory.boundsSphere, index * 4);
    boundsMin.set(asset.directory.boundsBox.subarray(0, 3), index * 3);
    boundsMax.set(asset.directory.boundsBox.subarray(3, 6), index * 3);
    debugIds[index] = mesh.id >>> 0;
  }

  return Object.freeze({
    meshes: Object.freeze(meshes),
    source: Object.freeze({
      geometries: Object.freeze(geometries),
      materials: Object.freeze(materials),
      count: meshes.length,
      geometryIndices,
      materialIndices,
      currentTransforms,
      previousTransforms: currentTransforms.slice(),
      boundsSpheres,
      boundsMin,
      boundsMax,
      flags: Uint32Array.from(meshes, (mesh) => instanceShadowFlagsFromExtras(mesh)),
      debugIds
    })
  });
}

function requireStandardMaterial(material: Material, mesh: Mesh): StandardMaterial {
  if ((material as StandardMaterial).isStandardMaterial !== true) {
    throw new Error(`Ordinary Scene mesh ${mesh.id} uses an unsupported non-standard material`);
  }
  return material as StandardMaterial;
}
