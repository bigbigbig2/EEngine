import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { foliageHashDomain } from "../../../engine/tools/offline-foliage-profile.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const require = createRequire(join(root, ".local/offline-cook-deps/package.json"));
const sharp = require("sharp");
const inputArg = process.argv[2];
if (!inputArg) throw new Error("Usage: node prepare-tree.mjs <source.gltf or directory>");
const input = (await stat(inputArg)).isDirectory() ? join(inputArg, "island_tree_01_8k.gltf") : resolve(inputArg);
const directory = dirname(input);
const output = join(root, ".local/island-tree/foliage-source");
await mkdir(output, { recursive: true });
const hash = (bytes, algorithm = "sha256") => createHash(algorithm).update(bytes).digest("hex");
const source = await readFile(input);
const document = JSON.parse(source);
if (document.buffers.length !== 1 || document.buffers[0].uri.startsWith("data:")) {
  throw new Error("Island Tree preparation requires the complete external source buffer");
}
const leaf = document.materials.find(material => material.name === "island_tree_01_leaves");
if (!leaf || leaf.alphaMode !== "BLEND" || !leaf.doubleSided) throw new Error("Unexpected Island Tree source material");
const imageIndex = document.textures[leaf.pbrMetallicRoughness.baseColorTexture.index].source;
const alphaUrl = "https://dl.polyhaven.org/file/ph-assets/Models/png/8k/island_tree_01/island_tree_01_leaves_alpha_8k.png";
const alphaMd5 = "b18449bc7013da8db121b585fa70ec7f";
const alphaPath = join(output, "official-leaves-alpha-8k.png");
let alphaBytes = await readFile(alphaPath).catch(error => {
  if (error.code !== "ENOENT") throw error;
  return null;
});
if (!alphaBytes) {
  const response = await fetch(alphaUrl);
  if (!response.ok) throw new Error(`Official leaf alpha fetch failed: ${response.status}`);
  alphaBytes = Buffer.from(await response.arrayBuffer());
}
if (hash(alphaBytes, "md5") !== alphaMd5) throw new Error("Official leaf alpha differs from the pinned Poly Haven source");
await writeFile(alphaPath, alphaBytes);
const alpha = await sharp(alphaBytes).extractChannel(0).raw().toBuffer({ resolveWithObject: true });
if (alpha.info.width !== 8192 || alpha.info.height !== 8192) throw new Error("Official alpha must retain its 8K source domain");
const leafRgb = await readFile(join(directory, document.images[imageIndex].uri));
const diffuse = await sharp(leafRgb).removeAlpha().raw().toBuffer({ resolveWithObject: true });
if (diffuse.info.width !== alpha.info.width || diffuse.info.height !== alpha.info.height) {
  throw new Error("Leaf diffuse/alpha source domains differ");
}
const leafRgba = await sharp(diffuse.data, { raw: diffuse.info })
  .joinChannel(alpha.data, { raw: { width: alpha.info.width, height: alpha.info.height, channels: 1 } })
  .png().toBuffer();
const sourceBuffer = await readFile(join(directory, document.buffers[0].uri));
if (sourceBuffer.length !== document.buffers[0].byteLength) throw new Error("Source geometry buffer is incomplete");
const chunks = [sourceBuffer];
let offset = sourceBuffer.length;
const records = [{ uri: document.buffers[0].uri, sha256: hash(sourceBuffer), bytes: sourceBuffer.length }];
for (let index = 0; index < document.images.length; index++) {
  const image = document.images[index];
  const original = await readFile(join(directory, image.uri));
  records.push({ uri: image.uri, sha256: hash(original), bytes: original.length });
  const bytes = index === imageIndex ? leafRgba : original;
  const padding = (4 - offset % 4) % 4;
  chunks.push(Buffer.alloc(padding), bytes);
  offset += padding;
  image.bufferView = document.bufferViews.length;
  document.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
  if (index === imageIndex) image.mimeType = "image/png";
  delete image.uri;
  offset += bytes.length;
}
leaf.alphaMode = "MASK";
leaf.alphaCutoff = 0.5;
leaf.extras = { ...leaf.extras, eengineFoliage: {
  preserveCoverage: true,
  translucencyWeight: 0.35,
  alphaHash: { scale: 0.3, maxLod: 6, domain: foliageHashDomain(document) }
} };
document.buffers = [{ byteLength: offset }];
const json = Buffer.from(JSON.stringify(document));
const paddedJson = Buffer.alloc((json.length + 3) & ~3, 0x20);
json.copy(paddedJson);
const binary = Buffer.concat([...chunks, Buffer.alloc((4 - offset % 4) % 4)]);
const header = Buffer.alloc(12), jsonHeader = Buffer.alloc(8), binaryHeader = Buffer.alloc(8);
header.writeUInt32LE(0x46546c67); header.writeUInt32LE(2, 4);
header.writeUInt32LE(28 + paddedJson.length + binary.length, 8);
jsonHeader.writeUInt32LE(paddedJson.length); jsonHeader.writeUInt32LE(0x4e4f534a, 4);
binaryHeader.writeUInt32LE(binary.length); binaryHeader.writeUInt32LE(0x004e4942, 4);
const glb = Buffer.concat([header, jsonHeader, paddedJson, binaryHeader, binary]);
const target = join(output, "island-tree-mask.glb");
await writeFile(target, glb);
const histogram = new Uint32Array(256);
for (const value of alpha.data) histogram[value]++;
const report = { input, sourceJsonHash: hash(source), sourceFiles: records,
  officialAlpha: { url: alphaUrl, md5: alphaMd5, sha256: hash(alphaBytes), license: "CC0" },
  leaf: { material: leaf.name, imageIndex, alphaMode: leaf.alphaMode, cutoff: leaf.alphaCutoff,
    thinTransmissionWeight: 0.35, alphaHistogram: [...histogram] },
  geometryBytesUnchanged: true, target, sha256: hash(glb), bytes: glb.length };
await writeFile(join(output, "source-report.json"), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ target, sha256: report.sha256, bytes: glb.length,
  alphaNonzero: 1 - histogram[0] / alpha.data.length, alphaOpaque: histogram[255] / alpha.data.length }));
