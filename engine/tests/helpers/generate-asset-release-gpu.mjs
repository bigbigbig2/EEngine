import { mkdir, writeFile, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { modelGlbFixture } from "./model-glb-fixture.mjs";
import { encodePng } from "../../tools/extreme-web-asset/cook.mjs";
import { NATIVE_COOKER_PATH } from "../../tools/native-compiler.mjs";
import { prepareOfflineImage } from "../../tools/offline-image-canonical.mjs";

const root = resolve(".local/validation/asset-release-gpu");
await mkdir(root, { recursive: true });
const virtual = process.argv.includes("--vt"),
  size = virtual ? 256 : 64;
const rgba = new Uint8Array(size * size * 4);
for (let y = 0; y < size; y++)
  for (let x = 0; x < size; x++) {
    rgba.set(
      [128 + (x % 8) * 4, 128 + (y % 8) * 4, 240, x % 16 < 5 ? 0 : x % 16 < 8 ? 73 : 255],
      (y * size + x) * 4
    );
  }
const image = encodePng({ width: size, height: size, rgba });
const reference = await prepareOfflineImage(
  { mimeType: "image/png", virtual: false, options: { semantic: "color-rgba", exactAlpha: true } },
  image
);
await writeFile(
  join(root, "exact-reference.json"),
  JSON.stringify(
    reference.inputs.map((input) =>
      Buffer.from(
        Uint8Array.from({ length: input.width * input.height }, (_, i) => input.rgba[i * 4 + 3])
      ).toString("base64")
    )
  )
);
const { glb } = modelGlbFixture((document, accessor) => {
  document.scene = 0;
  document.scenes = [{ nodes: [0, 1] }];
  const translations = accessor(new Float32Array([-1, 0, 0, 1, 0, 0]), "VEC3");
  document.nodes = [
    { mesh: 0, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: translations } } } },
    { mesh: 0, translation: [0, 1.5, 0] }
  ];
  document.images = [{}];
  document.textures = [{ source: 0 }, { source: 0 }, { source: 0 }, { source: 0 }];
  const uv = accessor(new Float32Array([0, 0, 1, 0, 0, 1]), "VEC2");
  document.meshes[0].primitives[0].attributes.TEXCOORD_0 = uv;
  document.materials[0] = {
    alphaMode: "MASK",
    alphaCutoff: 0.4,
    doubleSided: true,
    pbrMetallicRoughness: { baseColorTexture: { index: 0 } },
    normalTexture: { index: 1 },
    extensions: {
      KHR_materials_specular: { specularTexture: { index: 2 }, specularFactor: 0.5 },
      KHR_materials_clearcoat: {
        clearcoatFactor: 0.5,
        clearcoatTexture: { index: 3 },
        clearcoatRoughnessFactor: 0.3,
        clearcoatRoughnessTexture: { index: 3 }
      }
    }
  };
  document.materials.push({
    pbrMetallicRoughness: { baseColorFactor: [0.1, 0.8, 0.2, 1] },
    doubleSided: true
  });
  document.meshes[0].primitives.push({ ...document.meshes[0].primitives[0], material: 1 });
  delete document.animations;
}, image);
const input = join(root, "source.glb");
await writeFile(input, glb);
const search = process.argv.includes("--search");
const run = spawnSync(
  process.execPath,
  [
    resolve("engine/tools/cook-offline-scene.mjs"),
    input,
    root,
    "1",
    ...(search ? [] : ["--fixed"]),
    ...(virtual ? ["--vt"] : [])
  ],
  {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, EENGINE_NATIVE_COOKER_OUTPUT: NATIVE_COOKER_PATH },
    maxBuffer: 8 * 1024 ** 2
  }
);
if (run.status !== 0) throw new Error(run.stderr || run.stdout);
const accounting = JSON.parse(await readFile(join(root, "size-accounting.json")));
console.log(
  JSON.stringify({
    root,
    search,
    TOTAL: accounting.TOTAL,
    material: accounting.material,
    instance: accounting.instance
  })
);
