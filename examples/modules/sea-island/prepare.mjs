// Offline cook for Sea Island. Same chain as Weather: generate a texture-free
// GLB (terrain mesh + vegetation meshes referenced by many nodes), compile it
// with the existing offline geometry compiler and publish an immutable release
// under .local/assets/sea-island/.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve, join } from "node:path";
import { createIslandPrimitives, ISLAND_REVISION } from "./island.mjs";
import { createVegetation, VEGETATION_REVISION } from "./vegetation.mjs";
import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";
import { readOfflineCatalog } from "../../../engine/tools/offline-asset-catalog.mjs";
import { compileOfflineGeometry } from "../../../engine/tools/compile-offline-geometry.mjs";
import { compileAssetRelease } from "../../../engine/tools/compile-asset-release.mjs";
import { verifyTestBuild } from "../../../tools/test-build.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const directory = resolve(root, ".local/assets/sea-island");
const identity = createHash("sha256");
for (const name of ["mesh.mjs", "island.mjs", "vegetation.mjs"]) identity.update(await readFile(new URL(name, import.meta.url)));
identity.update(await readFile(import.meta.filename));
const digest = identity.digest("hex");
const revision = `${ISLAND_REVISION}+${VEGETATION_REVISION}`;
const receiptPath = join(directory, "terrain-receipt.json");
const prior = await readFile(receiptPath, "utf8").then(JSON.parse, () => null);
if (prior?.identity === digest && (await stat(join(directory, "release.json")).catch(() => null))) {
  console.log(`Sea Island release ready (${revision}); no generation/cook.`);
} else {
  await mkdir(directory, { recursive: true });
  const start = performance.now();
  const terrain = createIslandPrimitives(),
    vegetation = createVegetation();
  const materials = [...terrain.map(({ name, roughness }) => ({ name, roughness })), ...vegetation.materials];
  const materialIndex = new Map(materials.map((m, i) => [m.name, i]));
  const meshes = [
    { name: "Sea Island terrain", primitives: terrain.map((p) => ({ ...p, material: p.name })) },
    ...vegetation.meshes
  ];
  const nodes = [
    { name: "Sea Island terrain", mesh: 0 },
    ...vegetation.nodes.map((node) => ({ ...node, mesh: node.mesh + 1 }))
  ];

  const buffers = [],
    views = [],
    accessors = [];
  let offset = 0;
  function add(array, type, components, bounds = false) {
    const bytes = Buffer.from(array.buffer, array.byteOffset, array.byteLength);
    views.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
    const accessor = {
      bufferView: views.length - 1,
      componentType: array instanceof Uint32Array ? 5125 : 5126,
      count: array.length / components,
      type
    };
    if (bounds) {
      accessor.min = Array(components).fill(Infinity);
      accessor.max = Array(components).fill(-Infinity);
      for (let i = 0; i < array.length; i++) {
        accessor.min[i % components] = Math.min(accessor.min[i % components], array[i]);
        accessor.max[i % components] = Math.max(accessor.max[i % components], array[i]);
      }
    }
    accessors.push(accessor);
    buffers.push(bytes);
    offset += bytes.length;
    return accessors.length - 1;
  }
  const triangles = {};
  const gltfMeshes = meshes.map((mesh) => ({
    name: mesh.name,
    primitives: mesh.primitives.map((p) => {
      const material = materialIndex.get(p.material);
      if (material === undefined) throw new Error(`Unknown material ${p.material}`);
      triangles[`${mesh.name} / ${p.material}`] = p.indices.length / 3;
      return {
        attributes: {
          POSITION: add(p.positions, "VEC3", 3, true),
          NORMAL: add(p.normals, "VEC3", 3),
          COLOR_0: add(p.colors, "VEC3", 3),
          TEXCOORD_0: add(p.uv, "VEC2", 2),
          TANGENT: add(p.tangents, "VEC4", 4)
        },
        indices: add(p.indices, "SCALAR", 1),
        material
      };
    })
  }));
  const doc = {
    asset: { version: "2.0", generator: revision },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes: nodes.map(({ name, mesh, translation, rotation, scale }) => ({
      name,
      mesh,
      ...(translation ? { translation } : {}),
      ...(rotation ? { rotation } : {}),
      ...(scale ? { scale } : {})
    })),
    meshes: gltfMeshes,
    materials: materials.map((m) => ({
      name: m.name,
      pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], roughnessFactor: m.roughness, metallicFactor: 0 }
    })),
    accessors,
    bufferViews: views,
    buffers: [{ byteLength: offset }]
  };
  let json = Buffer.from(JSON.stringify(doc));
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 32)]);
  const bin = Buffer.concat(buffers),
    header = Buffer.alloc(20),
    binHeader = Buffer.alloc(8);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + json.length + bin.length, 8);
  header.writeUInt32LE(json.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  const input = join(directory, "island.glb"),
    cook = join(directory, ".cook");
  await writeFile(input, Buffer.concat([header, json, binHeader, bin]));
  console.log(`Generated ${nodes.length} nodes (${JSON.stringify(vegetation.counts)}), ${bin.length} bytes`);
  await verifyTestBuild(root);
  const catalog = await readOfflineCatalog(input);
  const compiled = await compileOfflineGeometry({
    input,
    output: cook,
    catalog,
    memoryLimit: 1536 * 1024 ** 2,
    assemblyMemoryBudget: 1536 * 1024 ** 2,
    assemblyConcurrency: 1,
    systemReserveBytes: 512 * 1024 ** 2,
    onProgress: (event) => console.log(JSON.stringify(event))
  });
  await compileAssetRelease({ output: cook, compiled, catalog, publicationConcurrency: 1 });
  const publication = await publishScenePackage(cook, directory);
  await writeFile(
    receiptPath,
    JSON.stringify(
      {
        identity: digest,
        revision,
        placements: vegetation.counts,
        triangles,
        sourceBytes: bin.length,
        preparationMs: performance.now() - start,
        publication
      },
      null,
      2
    )
  );
  console.log(`Sea Island ready: ${JSON.stringify(triangles)}`);
}
