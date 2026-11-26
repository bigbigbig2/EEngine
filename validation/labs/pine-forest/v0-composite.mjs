import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const [inputPath, recipePath, protocolPath, outputPath, variant] = process.argv.slice(2);
assert(inputPath && recipePath && protocolPath && outputPath && ["A", "B50", "C50", "C75"].includes(variant),
  "Usage: v0-composite.mjs <fixture scene.gltf> <fixture recipe> <protocol.json> <new directory> <A|B50|C50|C75>");
const input = resolve(inputPath);
const output = resolve(outputPath);
const source = dirname(input);
const [gltfBytes, recipeBytes, protocolBytes, geometry] = await Promise.all([
  readFile(input), readFile(recipePath), readFile(protocolPath), readFile(join(source, "geometry.bin"))
]);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const recipe = JSON.parse(recipeBytes);
const protocol = JSON.parse(protocolBytes);
assert.equal(hash(gltfBytes), recipe.variants[variant].sourceSha256);
assert.equal(hash(geometry), recipe.variants[variant].bufferSha256);
assert.equal(hash(recipeBytes), protocol.source.fixtureRecipeSha256);
const document = JSON.parse(gltfBytes);
assert.deepEqual(document.buffers, [{ uri: "geometry.bin", byteLength: geometry.length }]);
const chunks = [geometry];
const append = (values, kind, components, bounds) => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
  const bufferView = document.bufferViews.length;
  document.bufferViews.push({ buffer: 0, byteOffset: document.buffers[0].byteLength, byteLength: bytes.length });
  document.buffers[0].byteLength += bytes.length;
  chunks.push(bytes);
  const accessor = document.accessors.length;
  document.accessors.push({ bufferView, componentType: 5126, count: values.length / components, type: kind, ...bounds });
  return accessor;
};
const addNode = (node) => {
  document.scenes[0].nodes.push(document.nodes.length);
  document.nodes.push(node);
};
const receiverMaterial = document.materials.length;
document.materials.push({ name: "v0-receiver", doubleSided: true, pbrMetallicRoughness: {
  baseColorFactor: [.5, .5, .5, 1], roughnessFactor: 1, metallicFactor: 0
} });
const addReceiver = (name, vertices, normal) => {
  const positions = [0, 1, 2, 0, 2, 3].flatMap((index) => vertices[index]);
  const min = [0, 1, 2].map((axis) => Math.min(...vertices.map((point) => point[axis])));
  const max = [0, 1, 2].map((axis) => Math.max(...vertices.map((point) => point[axis])));
  const mesh = document.meshes.length;
  document.meshes.push({ name, primitives: [{ material: receiverMaterial, attributes: {
    POSITION: append(positions, "VEC3", 3, { min, max }),
    NORMAL: append(Array.from({ length: 6 }, () => normal).flat(), "VEC3", 3)
  } }] });
  addNode({ name, mesh });
};

for (const [mesh, [name, plant]] of Object.entries(recipe.specimens).entries()) {
  assert.equal(document.meshes[mesh].name, name);
  const size = Math.hypot(...plant.max.map((value, axis) => value - plant.min[axis]));
  const x = 240 + mesh * 40;
  const ground = plant.min[1] + size * .045;
  const wall = plant.min[2] - size * .55;
  const width = 3 * size;
  const top = plant.max[1] + size * 2;
  const near = size * 2;
  addNode({ name: `${name}-front`, translation: [x - size * .13, 0, size * .15], mesh });
  addNode({ name: `${name}-rear`, translation: [x + size * .13, 0, -size * .08], mesh });
  addReceiver(`${name}-ground`, [[x - width, ground, near], [x + width, ground, near],
    [x + width, ground, wall], [x - width, ground, wall]], [0, 1, 0]);
  addReceiver(`${name}-wall`, [[x - width, ground, wall], [x + width, ground, wall],
    [x + width, top, wall], [x - width, top, wall]], [0, 0, 1]);

  const offscreenX = x + 80;
  const offscreenLight = [.96, .205, .10];
  const caster = [offscreenX + size * 4.15, size * .62, size * .37];
  const casterBounds = [plant.min, plant.max].map((bound) => bound.map((value, axis) => value + caster[axis]));
  addNode({ name: `${name}-offscreen-caster`, translation: caster, mesh });
  addReceiver(`${name}-offscreen-ground`, [[offscreenX - width, ground, width], [offscreenX + width, ground, width],
    [offscreenX + width, ground, -width], [offscreenX - width, ground, -width]], [0, 1, 0]);
  for (const [kind, diameterPixels] of [["overlap", 224], ["motion", 160], ["offscreen", 320]]) {
    const target = kind === "offscreen" ? [offscreenX, ground, 0] :
      [x, (plant.min[1] + plant.max[1]) / 2, 0];
    const fov = 32;
    const distance = size * protocol.render.height / (2 * diameterPixels * Math.tan(fov * Math.PI / 360));
    const light = kind === "offscreen" ? offscreenLight : [.43, .68, .58];
    const frames = Array.from({ length: kind === "motion" ? 17 : 8 }, (_, index) => {
      const yaw = kind === "motion" ? (-16 + 2 * index) * Math.PI / 180 : 0;
      const tilt = kind === "offscreen" ? .32 : kind === "overlap" ? .15 : -.035;
      return { eye: [target[0] + distance * Math.sin(yaw), target[1] + distance * tilt,
        target[2] + distance * Math.cos(yaw)], target, fov, index, diameterPixels,
      seconds: index * protocol.render.stepSeconds };
    });
    protocol.shots[`composite-${name}-${kind}`] = {
      lightDirection: light.map((value) => value / Math.hypot(...light)), frames,
      capture: { roiPixels: 512, specimen: name, kind, ground, wall: kind === "offscreen" ? null : wall,
        ...(kind === "offscreen" ? { casterBounds } : {}) }
    };
  }
}

await mkdir(output);
for (const uri of new Set(document.images.map((image) => image.uri))) {
  const destination = resolve(output, uri);
  assert(destination.startsWith(`${output}\\`) || destination.startsWith(`${output}/`));
  await mkdir(dirname(destination), { recursive: true });
  await cp(join(source, uri), destination, { force: false, errorOnExist: true });
}
await writeFile(join(output, "geometry.bin"), Buffer.concat(chunks), { flag: "wx" });
await writeFile(join(output, "scene.gltf"), JSON.stringify(document), { flag: "wx" });
await writeFile(join(output, "protocol.json"), JSON.stringify(protocol, null, 2) + "\n", { flag: "wx" });
