import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildReferenceScene, THREE_REVISION } from "./prepare.mjs";
import { verifyAssetRelease } from "../../../engine/tools/asset-package-planner.mjs";
import { readBlob } from "../../../engine/tools/asset-release-accounting.mjs";
import { readInstanceProduct } from "../../../engine/.test-dist/assets/InstanceProduct.js";

import { localAssetPaths } from "../../lib/local-asset-paths.mjs";

const directory = fileURLToPath(new URL("./", import.meta.url));
const root = resolve(directory, "../../..");
const paths = localAssetPaths(root, "scgi-cornell-box");
const THREE = await import(
  pathToFileURL(resolve(root, ".local/three-cornell/0.187.0/package/build/three.module.js")).href
);
const source = resolve(directory, "assets/source");
const info = JSON.parse(await readFile(resolve(paths.root, "scene-info.json"), "utf8"));
assert.equal(info.upstream.revision, THREE_REVISION);
for (const file of info.upstream.files) {
  const bytes = await readFile(resolve(source, file.file));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
}
const glb = await readFile(resolve(source, "three-ssgi-cornell.glb"));
assert.equal(createHash("sha256").update(glb).digest("hex"), info.sourceSha256);
const document = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)));
const binary = glb.subarray(28 + glb.readUInt32LE(12));
const scene = buildReferenceScene(
  THREE,
  await readFile(resolve(source, "webgpu_postprocessing_ssgi.html"), "utf8")
);
const meshes = scene.children.filter((object) => object.isMesh);
assert.equal(document.nodes.length, 8);
assert.equal(info.triangles, 290);
const arrays = { 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const components = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
function accessor(index) {
  const record = document.accessors[index];
  const view = document.bufferViews[record.bufferView];
  const array = arrays[record.componentType];
  assert(array && !record.sparse, "Expected supported exporter arrays");
  const count = components[record.type];
  const stride = view.byteStride ?? count * array.BYTES_PER_ELEMENT;
  const offset = (view.byteOffset ?? 0) + (record.byteOffset ?? 0);
  const result = new array(record.count * count);
  const data = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  const read = { 5123: "getUint16", 5125: "getUint32", 5126: "getFloat32" }[record.componentType];
  for (let index = 0; index < record.count; index++) {
    for (let channel = 0; channel < count; channel++) {
      result[index * count + channel] = data[read](
        offset + index * stride + channel * array.BYTES_PER_ELEMENT,
        true
      );
    }
  }
  return result;
}
for (const [index, mesh] of meshes.entries()) {
  const node = document.nodes[index];
  assert.equal(node.name, mesh.name);
  // glTF JSON serializes -0 as 0; binary geometry below stays bit-exact.
  assert.deepEqual(node.matrix, JSON.parse(JSON.stringify(mesh.matrix.toArray())));
  assert.equal(node.extras.castShadow, mesh.castShadow);
  assert.equal(node.extras.receiveShadow, mesh.receiveShadow);
  const primitives = document.meshes[node.mesh].primitives;
  const indices = primitives.flatMap((primitive) => Array.from(accessor(primitive.indices)));
  assert.deepEqual(indices, Array.from(mesh.geometry.index.array));
  for (const [semantic, attribute] of [
    ["POSITION", "position"],
    ["NORMAL", "normal"],
    ["TEXCOORD_0", "uv"]
  ]) {
    for (const primitive of primitives) {
      assert.deepEqual(
        Array.from(accessor(primitive.attributes[semantic])),
        Array.from(mesh.geometry.attributes[attribute].array)
      );
    }
  }
  for (const primitive of primitives) {
    const material = document.materials[primitive.material];
    const pbr = material.pbrMetallicRoughness;
    assert.deepEqual(pbr.baseColorFactor ?? [1, 1, 1, 1], [...mesh.material.color.toArray(), 1]);
    assert.equal(material.doubleSided ?? false, false);
    if (mesh.material.isMeshBasicMaterial) assert.deepEqual(material.extensions.KHR_materials_unlit, {});
    else {
      assert.equal(pbr.roughnessFactor, mesh.material.roughness);
      assert.equal(pbr.metallicFactor, mesh.material.metalness);
    }
    assert.equal(material.emissiveFactor, undefined);
  }
}
const releaseDirectory = paths.root,
  closure = await verifyAssetRelease(releaseDirectory);
const manifest = JSON.parse(await readBlob(releaseDirectory, closure.rows, closure.root.scene));
assert.equal(manifest.source.sha256, info.sourceSha256);
assert.equal(manifest.placements, 8);
assert.equal(manifest.source.images, 0);
const flags = new Map();
for (const page of manifest.cellPages)
  for (const cell of JSON.parse(await readBlob(releaseDirectory, closure.rows, page))) {
    const value = JSON.parse(await readBlob(releaseDirectory, closure.rows, cell.blob));
    for (const block of value.blocks) {
      const rows = readInstanceProduct(await readBlob(releaseDirectory, closure.rows, block.blob));
      rows.ids.forEach((id, index) => flags.set(id, rows.flags[index] & 6));
    }
  }
assert.deepEqual(
  [...flags].sort(([a], [b]) => a - b).map(([, value]) => value),
  [4, 4, 4, 4, 4, 6, 6, 0]
);
console.log(
  "Cornell source/export/cooked identity: 8 instances / 290 instanced triangles / unchanged geometry, materials and cast/receive flags"
);
