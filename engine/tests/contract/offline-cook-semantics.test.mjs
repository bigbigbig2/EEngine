import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { encodePng } from "../../tools/extreme-web-asset/cook.mjs";
import { NATIVE_COOKER_PATH } from "../../tools/native-compiler.mjs";
import { readOfflineCatalog } from "../../tools/offline-asset-catalog.mjs";
import { cookRangeScene } from "../../tools/cook-range-gltf-scene.mjs";
import { gltfTextureSourceIndex } from "../../.test-dist/loaders/gltf/GltfTextureSource.js";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import { importCanonicalKtx } from "../../.test-dist/assets/codec/ImageTextureKtxImport.js";
import {
  materialTextureSemantic,
  prepareMaterialTextureProducts,
  materialExactAlphaLeaves
} from "../../.test-dist/assets/PcMaterialTextures.js";
import { TransparencyMode } from "../../.test-dist/material/enums.js";
import { imageGpuFormat } from "../../.test-dist/gpu/ImageTextureTranscoder.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { evaluateCompiledAppearance } from "../../.test-dist/material/AppearanceGraphEvaluation.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { TextureImage } from "../../.test-dist/texture/TextureImage.js";
import { Sampler2D } from "../../.test-dist/texture/Sampler2D.js";
import { ImageQualityMetrics } from "../../tools/extreme-web-asset/metrics.mjs";
import { validateEvaluation } from "../../tools/extreme-web-asset/search.mjs";
import { nativeAvifArguments } from "../../tools/extreme-web-asset/native-profiles.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const binary = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
const readResource = async (url) => binary(await readFile(url));

test("linear specular A survives canonical Cook and the actual Standard graph; coverage is independent", async () => {
  const rgba = new Uint8Array([17, 93, 201, 64, 220, 7, 49, 192]);
  const material = new StandardMaterial();
  material.specular_factor = 0.5;
  material.texture_specular = Texture.from(TextureImage.fromSampler2D(new Sampler2D(rgba, 4, 2, 1)));
  const semantic = materialTextureSemantic("texture_specular");
  const request = {
    semantic,
    quality: "high",
    mode: "resident",
    mips: "runtime",
    toolHash: "a".repeat(64),
    inputs: [{ width: 2, height: 1, rgba }]
  };
  let canonical;
  const sink = {
    imageCodec: "png",
    async encodeAvif(input) {
      canonical = input.rgba.slice();
      return input.rgba;
    },
    async put(hash) {
      return hash;
    }
  };
  const cooked = await cookImageTexture(request, sink);
  assert.equal(semantic, "data-rgba");
  assert.equal(cooked.directory.planes[0].target, "bc7-rgba");
  assert.equal(imageGpuFormat(semantic), "bc7-rgba-unorm");
  assert.deepEqual(canonical, rgba);
  assert.equal(cooked.directory.planes.length, 1);
  const program = compileCanonicalMaterial(material).appearance;
  assert.equal(program.samples[0].readMask, 8);
  for (let pixel = 0; pixel < 2; pixel++) {
    const result = evaluateCompiledAppearance(program, {
      inputs: { uv0: [0, 0], uv1: [0, 0], uv2: [0, 0], vertexColor: [1, 1, 1] },
      sample: () => [...canonical.subarray(pixel * 4, pixel * 4 + 4)].map((x) => x / 255)
    });
    assert.ok(Math.abs(result.specularWeight[0] - (0.5 * rgba[pixel * 4 + 3]) / 255) < 1e-7);
  }
  const old = await cookImageTexture({ ...request, semantic: "data-rgb" }, sink);
  assert.notEqual(old.directory.recipe, cooked.directory.recipe);
  assert.equal(canonical[3], 255);
  const supplied = [];
  await cookImageTexture(
    {
      ...request,
      mips: "provided",
      inputs: [request.inputs[0], { width: 1, height: 1, rgba: new Uint8Array([9, 31, 57, 123]) }]
    },
    {
      ...sink,
      async encodeAvif(input) {
        supplied.push(input.rgba.slice());
        return input.rgba;
      }
    }
  );
  assert.deepEqual([supplied[0][3], supplied[0][7], supplied[1][3]], [64, 192, 123]);
  const base = Texture.from(TextureImage.fromSampler2D(new Sampler2D(rgba, 4, 2, 1)));
  material.texture_albedo = base;
  material.transparency_mode = TransparencyMode.AlphaTested;
  assert.deepEqual(materialExactAlphaLeaves(material), [base]);
  material.transparency_mode = TransparencyMode.Opaque;
  assert.deepEqual(materialExactAlphaLeaves(material), []);
  const stale = new Texture();
  Object.defineProperty(stale, "image_source", { value: { directory: old.directory } });
  const staleMaterial = new StandardMaterial();
  staleMaterial.texture_specular = stale;
  await assert.rejects(prepareMaterialTextureProducts([staleMaterial]), /eliminated image channel.*recook/);
  const args = nativeAvifArguments(semantic, 80);
  assert.equal(args[args.indexOf("--cicp") + 1], "1/8/0");
  assert.equal(args[args.indexOf("--qalpha") + 1], "80");
});

test("linear RGBA search cannot ignore alpha-only errors", () => {
  const reference = new Float32Array(28).fill(0.25),
    candidate = reference.slice();
  candidate[3] = 0.75;
  const metrics = new ImageQualityMetrics("data-rgba");
  metrics.add(reference, candidate, { width: 1, height: 1 });
  const vector = metrics.vector();
  assert.equal(vector.channelA, 0.5);
  assert.equal(vector.channelAMean, 0.5);
  assert.ok(vector.channelAP95 >= 0.5);
  const evaluation = {
    representation: "gpu-final",
    identity: "a".repeat(64),
    inputHash: "b".repeat(64),
    hardSemantics: true,
    metrics: vector
  };
  validateEvaluation(evaluation, "data-rgba");
  delete vector.channelA;
  assert.throws(() => validateEvaluation(evaluation, "data-rgba"), /Incomplete/);
});

test("source selection honors Basis then WebP then fallback; malformed preferred sources never fall through", async () => {
  assert.equal(
    gltfTextureSourceIndex(
      { source: 0, extensions: { KHR_texture_basisu: { source: 1 }, EXT_texture_webp: { source: 2 } } },
      3
    ),
    1
  );
  assert.equal(gltfTextureSourceIndex({ source: 0, extensions: { EXT_texture_webp: { source: 2 } } }, 3), 2);
  assert.equal(gltfTextureSourceIndex({ extensions: { KHR_texture_basisu: { source: 1 } } }, 2), 1);
  assert.equal(gltfTextureSourceIndex({ source: 0 }, 1), 0);
  assert.throws(
    () => gltfTextureSourceIndex({ source: 0, extensions: { KHR_texture_basisu: {} } }, 1),
    /source/
  );
  assert.throws(
    () => gltfTextureSourceIndex({ source: 0, extensions: { KHR_texture_basisu: { source: 99 } } }, 1),
    /source/
  );
  const input = await readFile(
    new URL("../fixtures/texture-codec/luminance-alpha-32x32-uastc.ktx2", import.meta.url)
  );
  const mips = await importCanonicalKtx(binary(input), false, readResource);
  assert.equal(mips[0].width, 32);
  assert.equal(mips[0].height, 32);
  assert.ok(mips[0].rgba.some((x, i) => i % 4 === 3 && x !== 255));
  await assert.rejects(importCanonicalKtx(new ArrayBuffer(16), false, readResource), /KTX/);
});

function sourceFixture(images = []) {
  const bin = Buffer.alloc(60 + images.reduce((sum, bytes) => sum + Math.ceil(bytes.length / 4) * 4, 0));
  new Float32Array(bin.buffer, bin.byteOffset, 12).set([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
  [0, 1, 2, 0, 2, 3].forEach((value, i) => bin.writeUInt16LE(value, 48 + i * 2));
  const views = [
    { buffer: 0, byteOffset: 0, byteLength: 48 },
    { buffer: 0, byteOffset: 48, byteLength: 12 }
  ];
  let offset = 60;
  for (const image of images) {
    views.push({ buffer: 0, byteOffset: offset, byteLength: image.length });
    image.copy(bin, offset);
    offset += Math.ceil(image.length / 4) * 4;
  }
  const primitive = { attributes: { POSITION: 0 }, indices: 1 };
  return {
    bin,
    document: {
      asset: { version: "2.0" },
      buffers: [{ byteLength: bin.length }],
      bufferViews: views,
      accessors: [
        { bufferView: 0, componentType: 5126, type: "VEC3", count: 4, min: [0, 0, 0], max: [1, 1, 0] },
        { bufferView: 1, componentType: 5123, type: "SCALAR", count: 6 }
      ],
      materials: [{ name: "authored red", pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } }],
      meshes: [{ primitives: [primitive] }, { primitives: [{ ...primitive, material: 0 }] }],
      nodes: [
        { mesh: 0, translation: [1, 0, 0] },
        { mesh: 1, translation: [99, 0, 0] },
        { mesh: 1, translation: [5, 2, 0] }
      ],
      scenes: [{ nodes: [0] }, { nodes: [2] }],
      scene: 0
    }
  };
}
async function writeGlb(path, document, bin) {
  let json = Buffer.from(JSON.stringify(document));
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 32)]);
  const bytes = Buffer.alloc(28 + json.length + bin.length);
  bytes.write("glTF");
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(json.length, 12);
  bytes.writeUInt32LE(0x4e4f534a, 16);
  json.copy(bytes, 20);
  bytes.writeUInt32LE(bin.length, 20 + json.length);
  bytes.writeUInt32LE(0x004e4942, 24 + json.length);
  bin.copy(bytes, 28 + json.length);
  await writeFile(path, bytes);
}
function native(args) {
  const result = spawnSync(NATIVE_COOKER_PATH, args, { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
// Each cook gets a private compiler store next to its output. The default store
// (.local/asset-compiler-segments-v2) is shared by every process, and its
// exclusive producer-geometry lock made concurrent test files contend.
function offline(input, output) {
  return spawnSync(
    process.execPath,
    [resolve("engine/tools/cook-offline-scene.mjs"), input, output, "1", "--fixed"],
    {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, EENGINE_ASSET_COMPILER_STORE: `${output}-cas` }
    }
  );
}

test("Native, range and ordinary offline import select one scene and preserve the unassigned default material", async () => {
  const root = await mkdtemp(join(tmpdir(), "cook-scenes-")),
    fixture = sourceFixture();
  delete fixture.document.scene;
  for (const scene of [0, 1]) {
    fixture.document.scene = scene;
    const input = join(root, `scene${scene}.glb`),
      output = join(root, `native${scene}`);
    await writeGlb(input, fixture.document, fixture.bin);
    const result = native([input, "--out", output, "--threads", "1"]);
    assert.equal(result.sourceTriangles, 2);
    assert.equal(result.sourceCanonicalVertices, 4);
    const cooked = JSON.parse(await readFile(join(output, "scene.oescene")));
    assert.equal(cooked.assets.length, 1);
    assert.equal(cooked.instances.length, 1);
    assert.deepEqual(cooked.instances[0].transform.slice(12, 15), scene ? [5, 2, 0] : [1, 0, 0]);
  }
  fixture.document.scene = 0;
  const input = join(root, "offline.glb"),
    output = join(root, "offline");
  await writeGlb(input, fixture.document, fixture.bin);
  const run = offline(input, output);
  assert.equal(run.status, 0, run.stderr);
  const material = JSON.parse(await readFile(join(output, "cook-receipt.json")));
  assert.equal(material.instanceMaterials, undefined);
  assert.equal(material.geometryManifest, undefined);
  assert.equal(material.source.meshes, 1);
  assert.equal(material.source.primitives, 1);
  await writeFile(join(root, "data.bin"), fixture.bin);
  fixture.document.buffers = [{ uri: "data.bin", byteLength: fixture.bin.length }];
  await writeFile(join(root, "scene.gltf"), JSON.stringify(fixture.document));
  const rangeOut = join(root, "range");
  const result = await cookRangeScene({ input: join(root, "scene.gltf"), output: rangeOut, cas: join(root, "range-cas") });
  assert.equal(result.source.meshes, 1);
  assert.equal(result.source.triangles, 2);
  assert.equal(JSON.parse(await readFile(join(rangeOut, "cook-receipt.json"))).source.primitives, 1);
  fixture.document.scenes[0].nodes = [0, 0];
  await writeGlb(input, fixture.document, fixture.bin);
  await assert.rejects(readOfflineCatalog(input), /repeated|cycle/i);
  const instanced = sourceFixture();
  instanced.document.extensionsUsed = ["EXT_mesh_gpu_instancing"];
  instanced.document.extensionsRequired = ["EXT_mesh_gpu_instancing"];
  instanced.document.nodes[0].extensions = { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 0 } } };
  const instancedInput = join(root, "instanced.glb");
  await writeGlb(instancedInput, instanced.document, instanced.bin);
  const catalog = await readOfflineCatalog(instancedInput);
  assert.equal(catalog.placements.length, 4);
  const accepted = offline(instancedInput, join(root, "instanced-offline"));
  assert.equal(accepted.status, 0, accepted.stderr);
  const { verifyAssetRelease } = await import("../../tools/asset-package-planner.mjs");
  const { readBlob } = await import("../../tools/asset-release-accounting.mjs");
  const release = await verifyAssetRelease(join(root, "instanced-offline"));
  const scene = JSON.parse(await readBlob(join(root, "instanced-offline"), release.rows, release.root.scene));
  assert.equal(scene.models.length, 1);
  assert.equal(scene.placements, 4);
});

test("offline extension-only and fallback Basis sources decode selected KTX; unsupported MIME is explicit", async () => {
  const root = await mkdtemp(join(tmpdir(), "cook-image-source-"));
  const ktx = await readFile(
    new URL("../fixtures/texture-codec/luminance-alpha-32x32-uastc.ktx2", import.meta.url)
  );
  const png = encodePng({ width: 1, height: 1, rgba: new Uint8Array([255, 0, 0, 255]) });
  for (const fallback of [false, true]) {
    const { document, bin } = sourceFixture([png, ktx]);
    document.nodes = [{ mesh: 1 }];
    document.scenes = [{ nodes: [0] }];
    document.images = [
      { bufferView: 2, mimeType: "image/png" },
      { bufferView: 3, mimeType: "image/ktx2" }
    ];
    document.textures = [
      { ...(fallback ? { source: 0 } : {}), extensions: { KHR_texture_basisu: { source: 1 } } }
    ];
    document.extensionsUsed = ["KHR_texture_basisu", "KHR_materials_specular"];
    if (!fallback) document.extensionsRequired = ["KHR_texture_basisu"];
    document.materials = [{ extensions: { KHR_materials_specular: { specularTexture: { index: 0 } } } }];
    const input = join(root, `${fallback}.glb`),
      output = join(root, String(fallback));
    await writeGlb(input, document, bin);
    const run = offline(input, output);
    assert.equal(run.status, 0, run.stderr);
    const manifest = JSON.parse(await readFile(join(output, "cook-receipt.json")));
    assert.equal(manifest.products.length, 1);
    const receipt = JSON.parse(await readFile(join(output, manifest.products[0].receipt)));
    assert.equal(receipt.imageIndex, 1);
    assert.equal(receipt.encodedHash, hash(ktx));
    assert.equal(receipt.directory.logicalSemantic, "data-rgba");
    assert.equal(receipt.directory.channelMask, 8);
    assert.equal(receipt.directory.planes[0].semantic, "scalar-r");
    assert.equal(receipt.directory.planes[0].target, "bc4-r");
    assert.equal(receipt.directory.planes.length, 1);
    document.textures = [{ source: 0 }];
    document.images[0].mimeType = "image/bmp";
    await writeGlb(input, document, bin);
    const bad = offline(input, join(root, `unsupported-${fallback}`));
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Unsupported offline image decoder/);
  }
  const sharp = createRequire(resolve(".local/offline-cook-deps/package.json"))("sharp");
  const webp = await sharp(Buffer.from([17, 93, 201, 32, 17, 93, 201, 224]), {
    raw: { width: 2, height: 1, channels: 4 }
  })
    .webp({ lossless: true })
    .toBuffer();
  const { document, bin } = sourceFixture([png, webp]);
  document.nodes = [{ mesh: 1 }];
  document.scenes = [{ nodes: [0] }];
  document.images = [
    { bufferView: 2, mimeType: "image/png" },
    { bufferView: 3, mimeType: "image/webp" }
  ];
  document.textures = [{ source: 0, extensions: { EXT_texture_webp: { source: 1 } } }];
  document.materials = [{ extensions: { KHR_materials_specular: { specularTexture: { index: 0 } } } }];
  const input = join(root, "webp.glb"),
    output = join(root, "webp");
  await writeGlb(input, document, bin);
  const run = offline(input, output);
  assert.equal(run.status, 0, run.stderr);
  const material = JSON.parse(await readFile(join(output, "cook-receipt.json")));
  const receipt = JSON.parse(await readFile(join(output, material.products[0].receipt)));
  assert.equal(receipt.imageIndex, 1);
  assert.equal(receipt.encodedHash, hash(webp));
  assert.equal(receipt.directory.planes[0].constants[0], null);
  assert.equal(receipt.directory.channelMap[3], 0);
});
