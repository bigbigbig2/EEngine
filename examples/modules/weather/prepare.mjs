import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve, join } from "node:path";
import { createTerrainArrays, TERRAIN_REVISION } from "./terrain.mjs";
import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";
import { readOfflineCatalog } from "../../../engine/tools/offline-asset-catalog.mjs";
import { compileOfflineGeometry } from "../../../engine/tools/compile-offline-geometry.mjs";
import { compileAssetRelease } from "../../../engine/tools/compile-asset-release.mjs";
import { verifyTestBuild } from "../../../tools/test-build.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const directory = resolve(root, ".local/assets/weather");
const identity = createHash("sha256")
  .update(await readFile(new URL("terrain.mjs", import.meta.url)))
  .update(await readFile(import.meta.filename))
  .digest("hex");
const receiptPath = join(directory, "terrain-receipt.json");
const prior = await readFile(receiptPath, "utf8").then(JSON.parse, () => null);
if (prior?.identity === identity && (await stat(join(directory, "release.json")).catch(() => null))) {
  console.log(`Terrain release ready (${TERRAIN_REVISION}); no generation/cook.`);
} else {
  await mkdir(directory, { recursive: true });
  const start = performance.now(),
    a = createTerrainArrays();
  const buffers = [],
    views = [],
    accessors = [];
  let offset = 0;
  function add(array, type, components, bounds = false) {
    const bytes = Buffer.from(array.buffer, array.byteOffset, array.byteLength);
    const index = views.length;
    views.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
    const accessor = {
      bufferView: index,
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
  const attributes = {
    POSITION: add(a.positions, "VEC3", 3, true),
    NORMAL: add(a.normals, "VEC3", 3),
    COLOR_0: add(a.colors, "VEC3", 3),
    TEXCOORD_0: add(a.uv, "VEC2", 2),
    TANGENT: add(a.tangents, "VEC4", 4)
  };
  const indices = add(a.indices, "SCALAR", 1);
  const doc = {
    asset: { version: "2.0", generator: TERRAIN_REVISION },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: "Atmospheric Valley" }],
    meshes: [{ primitives: [{ attributes, indices, material: 0 }] }],
    materials: [
      {
        name: "Alpine grass and weathered schist",
        pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], roughnessFactor: 0.94, metallicFactor: 0 }
      }
    ],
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
  const input = join(directory, "valley.glb"),
    cook = join(directory, ".cook");
  await writeFile(input, Buffer.concat([header, json, binHeader, bin]));
  await verifyTestBuild(root);
  const catalog = await readOfflineCatalog(input);
  // Texture-free scene uses the existing compiler directly with an explicit,
  // small process budget. Default large-scene tooling budgets stay unchanged.
  const compiled = await compileOfflineGeometry({
    input,
    output: cook,
    catalog,
    memoryLimit: 4096 * 1024 ** 2,
    assemblyMemoryBudget: 4096 * 1024 ** 2,
    assemblyBaseBytes: 3072 * 1024 ** 2,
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
        identity,
        revision: TERRAIN_REVISION,
        triangles: a.indices.length / 3,
        sourceBytes: bin.length,
        preparationMs: performance.now() - start,
        publication
      },
      null,
      2
    )
  );
  console.log(`Pre-generated terrain ready: ${a.indices.length / 3} source triangles.`);
}
