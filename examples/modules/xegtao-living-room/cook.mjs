import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";

import { localAssetPaths } from "../../lib/local-asset-paths.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
if (process.argv.length > 3) throw new Error("Usage: npm run cook:ao-room -- [original-living-room.glb]");
const source = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(root, "examples/assets/living_room_2_extended.glb");
const expectedSourceSha256 = "ca63016604a24a317ed452c7194bbcc3fb7f7c3af2f233a933ba9027aa7e758e";
const paths = localAssetPaths(root, "xegtao-living-room");
const scratch = paths.cook;
const assets = paths.root;
const require = createRequire(new URL("../../../engine/package.json", import.meta.url));
const { mat4, vec3 } = require("gl-matrix");

function run(script, args) {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [resolve(root, script), ...args], {
      cwd: root,
      windowsHide: true,
      stdio: "inherit"
    });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? accept() : reject(new Error(`${script} exited ${code}`))));
  });
}

let bytes;
try {
  bytes = await readFile(source);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  throw new Error(
    `Living-room source is missing: ${source}. Supply the original GLB with SHA256 ${expectedSourceSha256} ` +
      "using npm run cook:ao-room -- <source.glb>; no replacement scene will be generated.",
    { cause: error }
  );
}
const sourceSha256 = createHash("sha256").update(bytes).digest("hex");
if (sourceSha256 !== expectedSourceSha256) {
  throw new Error(
    `Living-room source SHA256 mismatch: expected ${expectedSourceSha256}, got ${sourceSha256}`
  );
}
if (
  bytes.readUInt32LE(0) !== 0x46546c67 ||
  bytes.readUInt32LE(4) !== 2 ||
  bytes.readUInt32LE(16) !== 0x4e4f534a
)
  throw new Error("Expected source GLB2");
const document = JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12)).toString("utf8"));
// Explicitly approved AO observation adaptation. Preserve every geometry/image
// byte and material property except unsupported transmission; never edit GLB.
const materialAdaptations = [];
const approvedTransmissionMaterials = new Set(["TvBevel", "CandleHolders", "RadioGlass", "BlackMarble"]);
for (const [index, material] of document.materials.entries()) {
  const transmission = material.extensions?.KHR_materials_transmission;
  if ((transmission?.transmissionFactor ?? 0) > 0) {
    if (!approvedTransmissionMaterials.has(material.name)) {
      throw new Error(`Unapproved transmission adaptation: ${material.name}`);
    }
    materialAdaptations.push({
      index,
      name: material.name,
      transmissionFactor: transmission.transmissionFactor
    });
    delete material.extensions.KHR_materials_transmission;
  }
}
const min = [Infinity, Infinity, Infinity],
  max = [-Infinity, -Infinity, -Infinity];
let camera;
function visit(index, parent) {
  const node = document.nodes[index];
  const local =
    node.matrix ??
    mat4.fromRotationTranslationScale(
      mat4.create(),
      node.rotation ?? [0, 0, 0, 1],
      node.translation ?? [0, 0, 0],
      node.scale ?? [1, 1, 1]
    );
  const world = mat4.multiply(mat4.create(), parent, local);
  if (node.mesh !== undefined) {
    for (const primitive of document.meshes[node.mesh].primitives) {
      const positions = document.accessors[primitive.attributes.POSITION];
      if (!positions.min || !positions.max) throw new Error("Source POSITION bounds are required");
      for (let corner = 0; corner < 8; corner++) {
        const point = vec3.transformMat4(
          vec3.create(),
          [0, 1, 2].map((axis) => (corner & (1 << axis) ? positions.max : positions.min)[axis]),
          world
        );
        for (let axis = 0; axis < 3; axis++) {
          min[axis] = Math.min(min[axis], point[axis]);
          max[axis] = Math.max(max[axis], point[axis]);
        }
      }
    }
  }
  if (node.camera !== undefined && !camera) {
    const definition = document.cameras[node.camera];
    if (definition.type !== "perspective") throw new Error("Expected the source perspective camera");
    const position = Array.from(world.subarray(12, 15));
    // glTF cameras look down local -Z; EEngine's controller looks along +Z.
    const forward = vec3.normalize(vec3.create(), [-world[8], -world[9], -world[10]]);
    camera = {
      position,
      target: position.map((value, axis) => value + forward[axis]),
      fovDegrees: (definition.perspective.yfov * 180) / Math.PI,
      near: definition.perspective.znear,
      far: definition.perspective.zfar ?? 100
    };
  }
  for (const child of node.children ?? []) visit(child, world);
}
for (const node of document.scenes[document.scene ?? 0].nodes) visit(node, mat4.create());
if (!camera || !min.every(Number.isFinite) || !max.every(Number.isFinite))
  throw new Error("Source scene bounds/camera missing");

// Keep the source's authored scale and complete geometry. High is the existing
// fixed image profile, not a quality-search result. The browser never cooks GLB.
await mkdir(scratch, { recursive: true });
const jsonBytes = Buffer.from(JSON.stringify(document));
const paddedJson = Buffer.alloc((jsonBytes.length + 3) & ~3, 0x20);
jsonBytes.copy(paddedJson);
const binChunk = bytes.subarray(20 + bytes.readUInt32LE(12));
const header = Buffer.alloc(20);
header.writeUInt32LE(0x46546c67, 0);
header.writeUInt32LE(2, 4);
header.writeUInt32LE(20 + paddedJson.length + binChunk.length, 8);
header.writeUInt32LE(paddedJson.length, 12);
header.writeUInt32LE(0x4e4f534a, 16);
const derivedSource = resolve(scratch, "living-room-ao-observation.glb");
await writeFile(derivedSource, Buffer.concat([header, paddedJson, binChunk]));
await run("engine/tools/cook-offline-scene.mjs", [
  derivedSource,
  scratch,
  "4",
  "--vt",
  "--fixed",
  "--resume"
]);
const result = await publishScenePackage(scratch, paths.root);
const cookedManifest = JSON.parse(await readFile(resolve(scratch, "cook-receipt.json"), "utf8"));
const nativeBuild = JSON.parse(
  await readFile(resolve(root, ".local/extreme-web-asset/native-build.json"), "utf8")
);
const info = {
  source: "examples/assets/living_room_2_extended.glb",
  sourceSha256,
  cookedSourceSha256: cookedManifest.source.sha256,
  materialAdaptations,
  metersPerWorldUnit: 1,
  scaleBasis: "glTF metre convention; no normalization or instance rescaling",
  bounds: { min, max, size: max.map((value, axis) => value - min[axis]) },
  camera,
  cookProfile: "existing full geometry + Image5 virtual images / fixed High / immutable release",
  imageEncoder: nativeBuild.binaries["avifenc.exe"],
  imageEncoderDifference: nativeBuild.encoderDifference ?? null,
  publication: result
};
await mkdir(assets, { recursive: true });
await writeFile(resolve(assets, "scene-info.json.partial"), JSON.stringify(info, null, 2) + "\n");
await rename(resolve(assets, "scene-info.json.partial"), resolve(assets, "scene-info.json"));
console.log(JSON.stringify(info, null, 2));
