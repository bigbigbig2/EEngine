import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";

// Keep the complete real source mesh, every material/image and all geometry
// bytes. Only add shared-node and EXT placement metadata for the load fixture.
const [input, output, countText = "100"] = process.argv.slice(2);
const count = Number(countText);
if (!input || !output || !Number.isInteger(count) || count < 3 || count > 1000)
  throw new Error("Usage: semantic-instanced-scene.mjs <single-node-source.glb> <output.glb> [placements]");
const bytes = await readFile(input),
  jsonBytes = bytes.readUInt32LE(12),
  document = JSON.parse(bytes.toString("utf8", 20, 20 + jsonBytes));
if (document.nodes.length !== 1 || document.nodes[0].mesh !== 0 || document.buffers.length !== 1)
  throw new Error("This explicit fixture requires one complete source mesh/node");
const original = bytes.subarray(28 + jsonBytes),
  offset = Math.ceil(document.buffers[0].byteLength / 4) * 4,
  translations = Float32Array.from({ length: (count - 2) * 3 }, (_, i) =>
    i % 3 === 0 ? (Math.floor(i / 3) + 2) * 5000 : 0
  );
const view = document.bufferViews.length,
  accessor = document.accessors.length;
document.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: translations.byteLength });
document.accessors.push({ bufferView: view, componentType: 5126, type: "VEC3", count: count - 2 });
document.nodes.push(
  { ...structuredClone(document.nodes[0]), translation: [50, 0, 0] },
  {
    ...structuredClone(document.nodes[0]),
    extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: accessor } } }
  }
);
document.scenes[document.scene ?? 0].nodes = [0, 1, 2];
document.extensionsRequired = [
  ...new Set([...(document.extensionsRequired ?? []), "EXT_mesh_gpu_instancing"])
];
document.buffers[0].byteLength = offset + translations.byteLength;
const binary = Buffer.alloc(Math.ceil(document.buffers[0].byteLength / 4) * 4);
original.copy(binary, 0, 0, offset);
Buffer.from(translations.buffer).copy(binary, offset);
const text = Buffer.from(JSON.stringify(document)),
  json = Buffer.alloc(Math.ceil(text.length / 4) * 4, 32);
text.copy(json);
const result = Buffer.alloc(28 + json.length + binary.length);
result.writeUInt32LE(0x46546c67, 0);
result.writeUInt32LE(2, 4);
result.writeUInt32LE(result.length, 8);
result.writeUInt32LE(json.length, 12);
result.writeUInt32LE(0x4e4f534a, 16);
json.copy(result, 20);
result.writeUInt32LE(binary.length, 20 + json.length);
result.writeUInt32LE(0x004e4942, 24 + json.length);
binary.copy(result, 28 + json.length);
await mkdir(dirname(resolve(output)), { recursive: true });
await writeFile(output, result);
console.log(
  JSON.stringify({ input, output, placements: count, primitives: document.meshes[0].primitives.length })
);
