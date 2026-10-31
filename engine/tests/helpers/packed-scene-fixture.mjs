import { instanceShadowFlagsFromExtras } from "../../.test-dist/core/InstanceShadowSemantics.js";
/** Independent packed-package fixture for low-level numeric oracles, never a Renderer owner. */
export function packedSceneFixture(scene, geometryAssets) {
  if (scene.hasModelInstances || scene.sources.length > 0)
    throw new Error(
      "ModelInstance requires the unified source publisher; ordinary Mesh adaptation would omit its content"
    );
  scene.updateMatrices();
  const meshes = scene.instances.instances.slice();
  if (meshes.length === 0) {
    throw new RangeError("Cannot register an empty ordinary Scene in the GPU Render World");
  }
  const packageByGeometry = new Map();
  for (const binding of geometryAssets) {
    const previous = packageByGeometry.get(binding.geometry);
    if (previous !== undefined && previous !== binding.asset) {
      throw new Error("Scene geometry has more than one cooked GeometryAssetPackage binding");
    }
    packageByGeometry.set(binding.geometry, binding.asset);
  }
  const geometries = [];
  const geometryIndexByGeometry = new Map();
  const materials = [];
  const materialIndexByMaterial = new Map();
  const geometryIndices = new Uint32Array(meshes.length);
  const materialIndices = new Uint32Array(meshes.length);
  const currentTransforms = new Float32Array(meshes.length * 16);
  const boundsSpheres = new Float32Array(meshes.length * 4);
  const boundsMin = new Float32Array(meshes.length * 3);
  const boundsMax = new Float32Array(meshes.length * 3);
  const debugIds = new Uint32Array(meshes.length);
  for (let index = 0; index < meshes.length; index++) {
    const mesh = meshes[index];
    if (mesh.isSkinnedMesh === true) {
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
function requireStandardMaterial(material, mesh) {
  if (material.isStandardMaterial !== true) {
    throw new Error(`Ordinary Scene mesh ${mesh.id} uses an unsupported non-standard material`);
  }
  return material;
}
