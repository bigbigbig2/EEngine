import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";
import { verifyAssetRelease } from "../../../engine/tools/asset-package-planner.mjs";
import { localAssetPaths } from "../../lib/local-asset-paths.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const paths = localAssetPaths(root, "sky-atmosphere");
const cookedAssets = fileURLToPath(new URL("./assets/cooked/", import.meta.url));
const sourceDirectory = join(paths.cook, "source");
const sourcePath = join(sourceDirectory, "mesa-commons.glb");
const receiptPath = join(cookedAssets, "cook-assets-receipt.json");
const force = process.argv.includes("--force");

function align4(value) {
  return (value + 3) & ~3;
}

function srgbToLinear(value) {
  const normalized = value / 255;
  return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

function linearColor(hex) {
  return [
    srgbToLinear((hex >>> 16) & 0xff),
    srgbToLinear((hex >>> 8) & 0xff),
    srgbToLinear(hex & 0xff),
    1
  ];
}

function material(name, hex, roughness, metallic = 0, textureIndex = undefined) {
  return {
    name,
    doubleSided: false,
    pbrMetallicRoughness: {
      baseColorFactor: linearColor(hex),
      roughnessFactor: roughness,
      metallicFactor: metallic,
      ...(textureIndex === undefined ? {} : { baseColorTexture: { index: textureIndex } })
    }
  };
}

function createSphereGeometry(radius = 1, rings = 24, segments = 40) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  for (let ring = 0; ring <= rings; ring++) {
    const phi = (ring / rings) * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let segment = 0; segment <= segments; segment++) {
      const theta = (segment / segments) * Math.PI * 2;
      const normal = [sinPhi * Math.cos(theta), cosPhi, sinPhi * Math.sin(theta)];
      positions.push(normal[0] * radius, normal[1] * radius, normal[2] * radius);
      normals.push(...normal);
      uvs.push(segment / segments, ring / rings);
    }
  }
  for (let ring = 0; ring < rings; ring++) {
    for (let segment = 0; segment < segments; segment++) {
      const first = ring * (segments + 1) + segment;
      const second = first + segments + 1;
      if (ring > 0) indices.push(first, first + 1, second);
      if (ring < rings - 1) indices.push(first + 1, second + 1, second);
    }
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uvs: new Float32Array(uvs),
    indices: new Uint32Array(indices)
  };
}

function createCubeGeometry(halfExtent = 0.27) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  const h = halfExtent;
  const faces = [
    { normal: [1, 0, 0], corners: [[h, -h, -h], [h, h, -h], [h, h, h], [h, -h, h]] },
    { normal: [-1, 0, 0], corners: [[-h, -h, h], [-h, h, h], [-h, h, -h], [-h, -h, -h]] },
    { normal: [0, 1, 0], corners: [[-h, h, -h], [-h, h, h], [h, h, h], [h, h, -h]] },
    { normal: [0, -1, 0], corners: [[-h, -h, h], [-h, -h, -h], [h, -h, -h], [h, -h, h]] },
    { normal: [0, 0, 1], corners: [[-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h]] },
    { normal: [0, 0, -1], corners: [[h, -h, -h], [-h, -h, -h], [-h, h, -h], [h, h, -h]] }
  ];
  const faceUvs = [[0, 0], [1, 0], [1, 1], [0, 1]];
  for (const face of faces) {
    const first = positions.length / 3;
    for (let corner = 0; corner < 4; corner++) {
      positions.push(...face.corners[corner]);
      normals.push(...face.normal);
      uvs.push(...faceUvs[corner]);
    }
    indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uvs: new Float32Array(uvs),
    indices: new Uint32Array(indices)
  };
}

const crcTable = new Uint32Array(256);
for (let index = 0; index < 256; index++) {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  crcTable[index] = value >>> 0;
}

function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, "ascii");
  const output = Buffer.alloc(12 + data.length);
  output.writeUInt32BE(data.length, 0);
  name.copy(output, 4);
  data.copy(output, 8);
  output.writeUInt32BE(crc32(Buffer.concat([name, data])), 8 + data.length);
  return output;
}

const GRID_SIZE = 1_280;
const GRID_CELLS = 10;

function createGridRgba() {
  const pixels = new Uint8Array(GRID_SIZE * GRID_SIZE * 4);
  const pixelsPerCell = GRID_SIZE / GRID_CELLS;
  const background = [0xfc, 0xfd, 0xfe, 0xff];
  const minor = [0xc9, 0xc9, 0xc9, 0xff];
  const major = [0x00, 0x00, 0x00, 0xff];
  for (let y = 0; y < GRID_SIZE; y++) {
    for (let x = 0; x < GRID_SIZE; x++) {
      const color =
        x < 1 || y < 1
          ? major
          : x % pixelsPerCell < 1 || y % pixelsPerCell < 1
            ? minor
            : background;
      pixels.set(color, (y * GRID_SIZE + x) * 4);
    }
  }
  return pixels;
}

function createGridPng() {
  const rgba = createGridRgba();
  const size = GRID_SIZE;
  const stride = size * 4 + 1;
  const scanlines = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    const row = y * stride;
    scanlines[row] = 0;
    scanlines.set(rgba.subarray(y * size * 4, (y + 1) * size * 4), row + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanlines, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

function createSceneGlb() {
  const views = [];
  const accessors = [];
  const chunks = [];
  let byteLength = 0;

  const addView = (bytes, target = undefined) => {
    const offset = align4(byteLength);
    if (offset > byteLength) {
      chunks.push(Buffer.alloc(offset - byteLength));
      byteLength = offset;
    }
    const view = { buffer: 0, byteOffset: byteLength, byteLength: bytes.length };
    if (target !== undefined) view.target = target;
    views.push(view);
    chunks.push(bytes);
    byteLength += bytes.length;
    return views.length - 1;
  };

  const addAccessor = (array, components, type, componentType, target, bounds = false) => {
    const bytes = Buffer.from(array.buffer, array.byteOffset, array.byteLength);
    const accessor = {
      bufferView: addView(bytes, target),
      componentType,
      count: array.length / components,
      type
    };
    if (bounds) {
      accessor.min = Array(components).fill(Infinity);
      accessor.max = Array(components).fill(-Infinity);
      for (let index = 0; index < array.length; index++) {
        accessor.min[index % components] = Math.min(accessor.min[index % components], array[index]);
        accessor.max[index % components] = Math.max(accessor.max[index % components], array[index]);
      }
    }
    accessors.push(accessor);
    return accessors.length - 1;
  };

  const addGeometry = (geometry) => ({
    attributes: {
      POSITION: addAccessor(geometry.positions, 3, "VEC3", 5126, 34962, true),
      NORMAL: addAccessor(geometry.normals, 3, "VEC3", 5126, 34962),
      TEXCOORD_0: addAccessor(geometry.uvs, 2, "VEC2", 5126, 34962)
    },
    indices: addAccessor(geometry.indices, 1, "SCALAR", 5125, 34963)
  });

  const extent = 15_000;
  const ground = addGeometry({
    positions: new Float32Array([-extent, 0, -extent, extent, 0, -extent, extent, 0, extent, -extent, 0, extent]),
    normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]),
    uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
    indices: new Uint32Array([0, 2, 1, 0, 3, 2])
  });
  const sphere = addGeometry(createSphereGeometry());
  const cube = addGeometry(createCubeGeometry());

  const columns = [-2.5, -1.25, 0, 1.25, 2.5];
  const roughnessValues = [0.03, 0.16, 0.34, 0.6, 0.92];
  const metallicValues = [0, 0.2, 0.45, 0.72, 1];
  const cubeColors = [
    0xe88372, 0xe3b85a, 0x70b7c8, 0x77a8df, 0xb6a7dd, 0x8dc7a2, 0xf0a76f, 0xd88eb2, 0x95a4cf, 0xc8d17b
  ];
  const cubeRoughness = [0.24, 0.64, 0.38, 0.72, 0.46, 0.3, 0.58, 0.42, 0.76, 0.52];
  const cubeMetallic = [0, 0.08, 0, 0.2, 0, 0.05, 0.12, 0, 0.24, 0];

  const materials = [
    material("Editable ground", 0xd8d8ce, 0.87, 0.07, 0)
  ];
  const objects = [
    { name: "Mesa Commons ground", geometry: ground, material: 0, translation: [0, 0, 0] }
  ];
  for (let index = 0; index < columns.length; index++) {
    const roughness = roughnessValues[index];
    materials.push(material(`Roughness ${roughness.toFixed(2)}`, 0xd3d9dc, roughness));
    objects.push({
      name: `Roughness ${roughness.toFixed(2)} sphere`,
      geometry: sphere,
      material: materials.length - 1,
      translation: [columns[index], 0.341, -2.4],
      scale: [0.34, 0.34, 0.34]
    });
  }
  for (let index = 0; index < columns.length; index++) {
    const metallic = metallicValues[index];
    materials.push(material(`Metallic ${metallic.toFixed(2)}`, 0x6f9fca, 0.22, metallic));
    objects.push({
      name: `Metallic ${metallic.toFixed(2)} sphere`,
      geometry: sphere,
      material: materials.length - 1,
      translation: [columns[index], 0.341, -0.8],
      scale: [0.34, 0.34, 0.34]
    });
  }
  for (let row = 0; row < 2; row++) {
    for (let column = 0; column < columns.length; column++) {
      const index = row * columns.length + column;
      materials.push(
        material(`Color cube ${index + 1}`, cubeColors[index], cubeRoughness[index], cubeMetallic[index])
      );
      objects.push({
        name: `Color cube ${index + 1}`,
        geometry: cube,
        material: materials.length - 1,
        translation: [columns[column], 0.271, 0.8 + row * 1.6]
      });
    }
  }

  const imageView = addView(createGridPng());
  const paddedLength = align4(byteLength);
  if (paddedLength > byteLength) chunks.push(Buffer.alloc(paddedLength - byteLength));
  byteLength = paddedLength;

  const document = {
    asset: { version: "2.0", generator: "EEngine sky-atmosphere offline source v1" },
    scene: 0,
    scenes: [
      {
        name: "Mesa Commons",
        nodes: objects.map((_, index) => index),
        extras: {
          camera: {
            position: [4.4, 2.6, 7.2],
            target: [0, 0.5, 0.25],
            fovDegrees: 60
          }
        }
      }
    ],
    nodes: objects.map((object, index) => ({
      name: object.name,
      mesh: index,
      translation: object.translation,
      ...(object.scale ? { scale: object.scale } : {})
    })),
    meshes: objects.map((object, index) => ({
      name: `${object.name} mesh`,
      primitives: [
        {
          attributes: object.geometry.attributes,
          indices: object.geometry.indices,
          material: object.material,
          mode: 4
        }
      ]
    })),
    materials,
    textures: [{ sampler: 0, source: 0 }],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    images: [{ name: "Ground grid 1 m", bufferView: imageView, mimeType: "image/png" }],
    accessors,
    bufferViews: views,
    buffers: [{ byteLength }]
  };

  let json = Buffer.from(JSON.stringify(document));
  json = Buffer.concat([json, Buffer.alloc(align4(json.length) - json.length, 0x20)]);
  const bin = Buffer.concat(chunks);
  const header = Buffer.alloc(20);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + json.length + bin.length, 8);
  header.writeUInt32LE(json.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, json, binHeader, bin]);
}

function run(script, args, env = process.env) {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [resolve(root, script), ...args], {
      cwd: root,
      env,
      windowsHide: true,
      stdio: "inherit"
    });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? accept() : reject(new Error(`${script} exited ${code}`))));
  });
}

const identity = createHash("sha256").update(await readFile(fileURLToPath(import.meta.url))).digest("hex");
const prior = await readFile(receiptPath, "utf8").then(JSON.parse, () => null);
if (
  !force &&
  prior?.identity === identity &&
  (await stat(join(cookedAssets, "release.json")).catch(() => null))
) {
  console.log(`Sky atmosphere release ready (${prior.releaseId}); no generation/cook.`);
} else {
  await mkdir(sourceDirectory, { recursive: true });
  const source = createSceneGlb();
  await writeFile(sourcePath, source);
  const nativeWorkspace = await mkdtemp(join(tmpdir(), "eengine-sky-atmosphere-"));
  const nativeSource = join(nativeWorkspace, "mesa-commons.glb");
  const nativeCook = join(nativeWorkspace, "cook");
  const nativeStore = join(nativeWorkspace, "compiler-store");
  await writeFile(nativeSource, source);
  await run(
    "engine/tools/cook-offline-scene.mjs",
    [
      nativeSource,
      nativeCook,
      "1",
      "--fixed",
      "--memory-mib",
      "768",
      "--system-reserve-mib",
      "512",
      "--geometry-concurrency",
      "1"
    ],
    {
      ...process.env,
      EENGINE_ASSET_COMPILER_STORE: nativeStore
    }
  );
  const publication = await publishScenePackage(nativeCook, cookedAssets);
  const { files: activeFiles } = await verifyAssetRelease(cookedAssets);
  for (const subdirectory of ["locators", "shards"]) {
    const directory = resolve(cookedAssets, subdirectory);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!activeFiles.has(`${subdirectory}/${entry.name}`)) {
        const target = resolve(directory, entry.name);
        if (target.startsWith(directory + sep)) await rm(target);
      }
    }
  }
  const cooked = JSON.parse(await readFile(join(nativeCook, "cook-receipt.json"), "utf8"));
  const releaseRoot = JSON.parse(await readFile(join(cookedAssets, "release.json"), "utf8"));
  await writeFile(
    receiptPath,
    JSON.stringify(
      {
        identity,
        releaseId: releaseRoot.releaseId,
        sourceSha256: cooked.source.sha256,
        sourceTriangles: cooked.source.triangles,
        sourceMeshes: cooked.source.meshes,
        sourceMaterials: cooked.source.materials,
        sourceImages: cooked.source.images,
        textureProducts: cooked.products.length,
        cookMode: cooked.evidence.cookMode,
        runtimeTextureEncoding: cooked.evidence.runtimeTextureEncoding,
        publication
      },
      null,
      2
    ) + "\n"
  );
  console.log(
    JSON.stringify({
      releaseId: releaseRoot.releaseId,
      placements: cooked.source.meshes,
      sourceTriangles: cooked.source.triangles,
      textureProducts: cooked.products.length,
      output: cookedAssets
    })
  );
}
