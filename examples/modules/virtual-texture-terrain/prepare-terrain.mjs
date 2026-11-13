import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const require = createRequire(join(root, ".local/offline-cook-deps/package.json"));
const sharp = require("sharp");
sharp.concurrency(1);
sharp.cache(false);
const requested = resolve(process.argv[2] ?? "D:/models/aerial_rocks_02_8k.blend");
const directory = (await stat(requested)).isDirectory() ? requested : dirname(requested);
const blend = (await stat(requested)).isDirectory() ? join(directory, "aerial_rocks_02_8k.blend") : requested;
const output = join(root, ".local/aerial-rocks-terrain/source");
await mkdir(output, { recursive: true });
const hash = (bytes, algorithm = "sha256") => createHash(algorithm).update(bytes).digest("hex");
const sourceFiles = [];
const readSource = async (path) => {
  const bytes = await readFile(path);
  sourceFiles.push({ path, bytes: bytes.length, sha256: hash(bytes) });
  return bytes;
};
await readSource(blend);
const texture = (name) => join(directory, "textures", `aerial_rocks_02_${name}_8k`);
const diffuse = await readSource(texture("diff") + ".jpg");
const roughness = await readSource(texture("rough") + ".jpg");
const displacement = await readSource(texture("disp") + ".png");
await readSource(texture("nor_gl") + ".exr");
const normalSource = {
  url: "https://dl.polyhaven.org/file/ph-assets/Textures/png/8k/aerial_rocks_02/aerial_rocks_02_nor_gl_8k.png",
  bytes: 123446558,
  md5: "97153dd2efa0a3ceebb1af062d5b1aa2"
};
const normalPath = join(output, "aerial_rocks_02_nor_gl_8k.png");
let normal = await readFile(normalPath).catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return null;
});
if (!normal) {
  console.log(JSON.stringify({ phase: "download-normal", ...normalSource }));
  const response = await fetch(normalSource.url);
  if (!response.ok) throw new Error(`Official normal download failed: ${response.status}`);
  normal = Buffer.from(await response.arrayBuffer());
}
assert.equal(normal.length, normalSource.bytes);
assert.equal(hash(normal, "md5"), normalSource.md5);
await writeFile(normalPath, normal);
for (const image of [diffuse, roughness, displacement, normal]) {
  const metadata = await sharp(image).metadata();
  assert.equal(metadata.width, 8192);
  assert.equal(metadata.height, 8192);
}
const recipe = {
  widthMeters: 50,
  depthMeters: 50,
  segments: 256,
  uv: [0, 0, 1, 1],
  repeat: false,
  displacementMeters: 0.35,
  minimumClearanceMeters: 0.15,
  slope: [0.35, 0.15],
  hills: [
    { x: -11, z: -8, height: 2.8, radiusX: 10, radiusZ: 13 },
    { x: 13, z: -13, height: 1.8, radiusX: 9, radiusZ: 10 },
    { x: -12, z: 14, height: 1.2, radiusX: 12, radiusZ: 9 }
  ]
};
const identity = hash(Buffer.from(JSON.stringify({
  sourceFiles,
  normal: hash(normal),
  recipe,
  sharp: sharp.versions,
  script: hash(await readFile(fileURLToPath(import.meta.url)))
})));
const target = join(output, "aerial-rocks-terrain.glb");
const reportPath = join(output, "source-report.json");
const prior = await readFile(reportPath, "utf8").then(JSON.parse, (error) => {
  if (error.code !== "ENOENT") throw error;
  return null;
});
if (prior?.identity === identity && hash(await readFile(target)) === prior.sha256) {
  console.log(JSON.stringify({ phase: "terrain-ready", target, reused: true }));
} else {
  const side = recipe.segments + 1;
  const sampled = await sharp(displacement).resize(side, side).extractChannel(0).raw().toBuffer();
  assert.equal(sampled.length, side * side);
  const heights = new Float32Array(side * side);
  let minimum = Infinity;
  for (let row = 0; row < side; row++) {
    for (let column = 0; column < side; column++) {
      const horizontal = (column / recipe.segments - 0.5) * recipe.widthMeters;
      const depth = (row / recipe.segments - 0.5) * recipe.depthMeters;
      let height = recipe.slope[0] * horizontal / 25 + recipe.slope[1] * depth / 25;
      for (const hill of recipe.hills) {
        height += hill.height * Math.exp(-(((horizontal - hill.x) / hill.radiusX) ** 2 + ((depth - hill.z) / hill.radiusZ) ** 2));
      }
      const index = row * side + column;
      height += recipe.displacementMeters * sampled[index] / 255;
      heights[index] = height;
      minimum = Math.min(minimum, height);
    }
  }
  const positions = new Float32Array(side * side * 3);
  const normals = new Float32Array(side * side * 3);
  const tangents = new Float32Array(side * side * 4);
  const uvs = new Float32Array(side * side * 2);
  const indices = new Uint32Array(recipe.segments * recipe.segments * 6);
  const bounds = { min: [-25, Infinity, -25], max: [25, -Infinity, 25] };
  for (let row = 0; row < side; row++) {
    for (let column = 0; column < side; column++) {
      const index = row * side + column;
      const left = Math.max(0, column - 1), right = Math.min(recipe.segments, column + 1);
      const front = Math.max(0, row - 1), back = Math.min(recipe.segments, row + 1);
      const slopeX = (heights[row * side + right] - heights[row * side + left]) / ((right - left) * 50 / recipe.segments);
      const slopeZ = (heights[back * side + column] - heights[front * side + column]) / ((back - front) * 50 / recipe.segments);
      const height = heights[index] - minimum + recipe.minimumClearanceMeters;
      positions.set([(column / recipe.segments - 0.5) * 50, height, (row / recipe.segments - 0.5) * 50], index * 3);
      const normalLength = Math.hypot(slopeX, 1, slopeZ);
      normals.set([-slopeX / normalLength, 1 / normalLength, -slopeZ / normalLength], index * 3);
      const tangentLength = Math.hypot(1, slopeX);
      tangents.set([1 / tangentLength, slopeX / tangentLength, 0, -1], index * 4);
      uvs.set([column / recipe.segments, row / recipe.segments], index * 2);
      bounds.min[1] = Math.min(bounds.min[1], positions[index * 3 + 1]);
      bounds.max[1] = Math.max(bounds.max[1], positions[index * 3 + 1]);
      if (column < recipe.segments && row < recipe.segments) {
        indices.set([index, index + side, index + 1, index + 1, index + side, index + side + 1], (row * recipe.segments + column) * 6);
      }
    }
  }
  const rough = await sharp(roughness).extractChannel(0).raw().toBuffer();
  assert.equal(rough.length, 8192 ** 2);
  const orm = Buffer.alloc(rough.length * 3);
  for (let pixel = 0; pixel < rough.length; pixel++) {
    orm[pixel * 3] = 255;
    orm[pixel * 3 + 1] = rough[pixel];
  }
  const ormPng = await sharp(orm, { raw: { width: 8192, height: 8192, channels: 3 } }).png().toBuffer();
  const chunks = [], bufferViews = [], accessors = [];
  let offset = 0;
  const append = (bytes, targetType) => {
    const padding = (4 - offset % 4) % 4;
    chunks.push(Buffer.alloc(padding), bytes);
    offset += padding;
    const view = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, ...(targetType ? { target: targetType } : {}) });
    offset += bytes.length;
    return view;
  };
  const attribute = (array, type, components, limits = {}) => {
    const index = accessors.length;
    accessors.push({ bufferView: append(Buffer.from(array.buffer), 34962), componentType: 5126, count: array.length / components, type, ...limits });
    return index;
  };
  const attributes = {
    POSITION: attribute(positions, "VEC3", 3, bounds),
    NORMAL: attribute(normals, "VEC3", 3),
    TANGENT: attribute(tangents, "VEC4", 4),
    TEXCOORD_0: attribute(uvs, "VEC2", 2, { min: [0, 0], max: [1, 1] })
  };
  const indexAccessor = accessors.length;
  accessors.push({ bufferView: append(Buffer.from(indices.buffer), 34963), componentType: 5125, count: indices.length, type: "SCALAR", min: [0], max: [side * side - 1] });
  const images = [
    { bufferView: append(diffuse), mimeType: "image/jpeg" },
    { bufferView: append(normal), mimeType: "image/png" },
    { bufferView: append(ormPng), mimeType: "image/png" }
  ];
  const document = {
    asset: { version: "2.0", generator: "EEngine offline Aerial Rocks terrain" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: "Aerial Rocks 02 · 50m terrain", mesh: 0 }],
    meshes: [{ primitives: [{ attributes, indices: indexAccessor, material: 0 }] }],
    materials: [{ name: "Aerial Rocks 02", alphaMode: "OPAQUE", pbrMetallicRoughness: {
      baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 2 }, metallicFactor: 0, roughnessFactor: 1
    }, normalTexture: { index: 1 } }],
    textures: images.map((image, source) => ({ source, sampler: 0 })),
    samplers: [{ wrapS: 33071, wrapT: 33071, magFilter: 9729, minFilter: 9987 }],
    images, accessors, bufferViews, buffers: [{ byteLength: offset }]
  };
  const json = Buffer.from(JSON.stringify(document));
  const paddedJson = Buffer.alloc(Math.ceil(json.length / 4) * 4, 0x20);
  json.copy(paddedJson);
  const binary = Buffer.concat([...chunks, Buffer.alloc((4 - offset % 4) % 4)]);
  const header = Buffer.alloc(12), jsonHeader = Buffer.alloc(8), binaryHeader = Buffer.alloc(8);
  header.writeUInt32LE(0x46546c67); header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + paddedJson.length + binary.length, 8);
  jsonHeader.writeUInt32LE(paddedJson.length); jsonHeader.writeUInt32LE(0x4e4f534a, 4);
  binaryHeader.writeUInt32LE(binary.length); binaryHeader.writeUInt32LE(0x004e4942, 4);
  const glb = Buffer.concat([header, jsonHeader, paddedJson, binaryHeader, binary]);
  await writeFile(target, glb);
  const report = {
    identity, input: blend, sourceFiles, asset: "aerial_rocks_02", license: "CC0",
    sourceUrl: "https://polyhaven.com/a/aerial_rocks_02", normalSource,
    normalAdaptation: "Official lossless 8K PNG replaces the local EXR for the existing PNG/JPEG cooker; no resolution reduction.",
    geometry: { ...recipe, vertices: side * side, triangles: indices.length / 3, bounds },
    images: { count: 3, width: 8192, height: 8192, orm: "R=1 (unused AO), G=source roughness, B=0 (nonmetal)" },
    target, sha256: hash(glb), bytes: glb.length
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ phase: "terrain-ready", target, geometry: report.geometry, bytes: glb.length }));
}
