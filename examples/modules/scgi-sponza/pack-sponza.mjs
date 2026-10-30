import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const moduleRoot = resolve(root, "examples/modules/scgi-sponza");
const sourceRoot = resolve(moduleRoot, "assets/source");
const revision = "8f492390ddc7a2ae221a1369ef560589cf8c70fb";
const base = `https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/${revision}/Models/Sponza/glTF`;
const gltfPath = resolve(sourceRoot, "Sponza.gltf");
const glbPath = resolve(sourceRoot, "Sponza.source.glb");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const align4 = (value) => (value + 3) & ~3;

async function fetchBytes(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

await mkdir(sourceRoot, { recursive: true });
const documentBytes = await fetchBytes(`${base}/Sponza.gltf`);
const document = JSON.parse(documentBytes.toString("utf8"));
const files = [{ path: "Sponza.gltf", url: `${base}/Sponza.gltf`, bytes: documentBytes }];

const buffer = await fetchBytes(`${base}/${document.buffers[0].uri}`);
files.push({ path: document.buffers[0].uri, url: `${base}/${document.buffers[0].uri}`, bytes: buffer });
const imageBytes = [];
for (const image of document.images ?? []) {
  if (!image.uri || image.uri.startsWith("data:")) throw new Error("Sponza image must be an external file");
  const bytes = await fetchBytes(`${base}/${image.uri}`);
  const path = image.uri;
  imageBytes.push({ image, path, bytes });
  files.push({ path, url: `${base}/${path}`, bytes });
}

let payload = Buffer.from(buffer);
for (const value of imageBytes) {
  const offset = payload.length;
  const padded = Buffer.alloc(align4(value.bytes.length));
  value.bytes.copy(padded);
  payload = Buffer.concat([payload, padded]);
  document.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: value.bytes.length });
  value.image.bufferView = document.bufferViews.length - 1;
  delete value.image.uri;
}
document.buffers[0].byteLength = payload.length;

const json = Buffer.from(JSON.stringify(document));
const jsonPadded = Buffer.alloc(align4(json.length), 0x20);
json.copy(jsonPadded);
const binPadded = Buffer.alloc(align4(payload.length));
payload.copy(binPadded);
const header = Buffer.alloc(12);
header.writeUInt32LE(0x46546c67, 0);
header.writeUInt32LE(2, 4);
header.writeUInt32LE(12 + 8 + jsonPadded.length + 8 + binPadded.length, 8);
const jsonHeader = Buffer.alloc(8);
jsonHeader.writeUInt32LE(jsonPadded.length, 0);
jsonHeader.writeUInt32LE(0x4e4f534a, 4);
const binHeader = Buffer.alloc(8);
binHeader.writeUInt32LE(binPadded.length, 0);
binHeader.writeUInt32LE(0x004e4942, 4);
const glb = Buffer.concat([header, jsonHeader, jsonPadded, binHeader, binPadded]);
await writeFile(gltfPath, documentBytes);
await writeFile(glbPath, glb);
for (const file of files) await writeFile(resolve(sourceRoot, file.path), file.bytes);

const manifest = {
  asset: "KhronosGroup/glTF-Sample-Assets Sponza",
  revision,
  sourceBaseUrl: base,
  files: files.map((file) => ({ path: file.path, url: file.url, bytes: file.bytes.length, sha256: sha256(file.bytes) })),
  packedGlb: { path: "Sponza.source.glb", bytes: glb.length, sha256: sha256(glb), embeddedImages: imageBytes.length },
  license: "Crytek / CryEngine Limited License Agreement; see README and source/LICENSES/CRYENGINE-Agreement.txt"
};
await writeFile(resolve(sourceRoot, "source-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(JSON.stringify(manifest, null, 2));
