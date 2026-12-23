import assert from "node:assert/strict";
import test from "node:test";
import { fitAlphaCoverage } from "../../tools/offline-alpha-coverage.mjs";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { ImageTextureSource } from "../../.test-dist/assets/ImageTextureSource.js";
import {
  readImageTextureDirectory,
  validateImageTextureDirectory
} from "../../.test-dist/assets/ImageTextureProduct.js";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";

const profile = { method: "nvtt-bilinear-coverage-v1", cutoff: 0.5, alphaFactor: 1,
  addressU: "repeat", addressV: "repeat" };
// Exercise Windows text-mode translation and EOF bytes in the binary pixel stream.
const mip = (width, height, values) => ({ width, height,
  rgba: Uint8Array.from(values.flatMap(value => [0x0a, 0x0d, 0x1a, value])) });

// Independent pixel-domain sampler: no fitter calls or donor search logic.
function sampledCoverage(image, address, samples = 256) {
  let count = 0;
  const index = (x, size) => address === "repeat" ? (x % size + size) % size : Math.min(size - 1, Math.max(0, x));
  for (let y = 0; y < samples; y++) {
    for (let x = 0; x < samples; x++) {
      const px = (x + 0.5) / samples * image.width - 0.5;
      const py = (y + 0.5) / samples * image.height - 0.5;
      const ix = Math.floor(px), iy = Math.floor(py), fx = px - ix, fy = py - iy;
      const at = (dx, dy) => image.rgba[(index(iy + dy, image.height) * image.width + index(ix + dx, image.width)) * 4 + 3] / 255;
      const a = (at(0, 0) * (1 - fx) + at(1, 0) * fx) * (1 - fy) +
        (at(0, 1) * (1 - fx) + at(1, 1) * fx) * fy;
      if (a >= 0.5) count++;
    }
  }
  return count / samples ** 2;
}

test("coverage fitter restores a filtered leaf without changing RGB or level zero", async () => {
  const inputs = [mip(4, 4, [255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0]),
    mip(2, 2, [160, 20, 160, 20]), mip(1, 1, [90])];
  const fitted = await fitAlphaCoverage(inputs, profile);
  assert.deepEqual(fitted.coverage[0].rgba, inputs[0].rgba);
  const expected = sampledCoverage(inputs[0], "repeat");
  const before = Math.abs(sampledCoverage(inputs[1], "repeat") - expected);
  const after = Math.abs(sampledCoverage(fitted.coverage[1], "repeat") - expected);
  assert.ok(before > 0.1);
  assert.ok(after <= 0.04, `independent coverage error ${after}`);
  for (let level = 0; level < inputs.length; level++) {
    for (let at = 0; at < inputs[level].rgba.length; at++) {
      if (at % 4 !== 3) assert.equal(fitted.coverage[level].rgba[at], inputs[level].rgba[at]);
    }
  }
  assert.equal(fitted.reports.at(-1).desired, 0.5);
  assert.ok(Math.abs(fitted.reports.at(-1).after - 0.5) === 0.5,
    "1x1 fixed MASK cannot represent fractional coverage; its residual must stay visible");
});

test("coverage boundaries retain empty/solid and degenerate dimensions for clamp/repeat/mirror", async () => {
  for (const address of ["clamp-to-edge", "repeat", "mirror-repeat"]) {
    for (const value of [0, 255]) {
      const result = await fitAlphaCoverage([mip(1, 3, [value, value, value]), mip(1, 1, [value])],
        { ...profile, addressU: address, addressV: address });
      assert.equal(result.reports[0].before, value / 255);
      assert.equal(result.reports[1].after, value / 255);
    }
  }
});

test("cooked coverage profile survives the real product writer and requires exact alpha", async () => {
  const input = mip(1, 1, [128]);
  const request = { semantic: "color-rgba", quality: "high", mode: "virtual", mips: "provided",
    toolHash: "d".repeat(64), inputs: [input], exactCoverage: [input], coverageProfile: profile,
    addressU: "repeat", addressV: "repeat" };
  const sink = { encodeAvif() { throw new Error("Constant channels need no encoder"); },
    put() { throw new Error("Constant channels need no payload"); } };
  const result = await cookImageTexture(request, sink);
  assert.deepEqual(readImageTextureDirectory(result.bytes).coverageProfile, profile);
  assert.equal(result.directory.planes[1].target, "r8");
  await assert.rejects(cookImageTexture({ ...request, exactCoverage: undefined }, sink), /complete resident/);
});

test("derived alpha publication rejects cutoff/factor/address edits and remains valid after restoring them", () => {
  const plane = { semantic: "color-rgb", target: "bc7-rgb", mode: "resident", mips: "provided",
    addressU: "repeat", addressV: "repeat", alphaScales: [], constants: [255, 255, 255, 255] };
  const directory = { schemaVersion: 6, width: 1, height: 1, mipCount: 1, quality: "high",
    sourceRevision: "a".repeat(64), recipe: "b".repeat(64), coverageProfile: profile,
    planes: [plane, { ...plane, semantic: "exact-r", target: "r8", constants: [128, 0, 0, 255] }], items: [] };
  validateImageTextureDirectory(directory);
  assert.throws(() => validateImageTextureDirectory({ ...directory, planes: [plane] }), /complete resident/);
  assert.throws(() => validateImageTextureDirectory({ ...directory,
    planes: [plane, { ...directory.planes[1], mips: "runtime" }] }), /complete resident/);
  const source = ImageTextureSource.fromDirectory("c".repeat(64), "http://localhost/coverage.json", directory, new Map());
  const material = new StandardMaterial();
  const texture = Texture.fromImageSource(source);
  texture.wrapS = texture.wrapT = 1;
  material.texture_albedo = texture;
  material.transparency_mode = 1;
  material.alpha_cutoff = 0.5;
  const validateProfile = () => compileCanonicalMaterial(material);
  const original = validateProfile();
  material.alpha_cutoff = 0.4;
  assert.throws(validateProfile, /recook before publication/);
  material.alpha_cutoff = 0.5;
  material.diffuse_color.a = 0.8;
  assert.throws(validateProfile, /recook before publication/);
  material.diffuse_color.a = 1;
  texture.wrapS = 0;
  assert.throws(validateProfile, /recook before publication/);
  texture.wrapS = 1;
  assert.equal(validateProfile().coverage, original.coverage);
  source.close();
});


test("mean-alpha products authenticate color encoding and independently publish numeric hash scale", async () => {
  const mean = { method: "mean-alpha-v1", alphaFactor: 1, addressU: "repeat", addressV: "repeat" };
  const plane = { semantic: "color-rgba", target: "bc7-rgba", mode: "virtual", mips: "provided",
    addressU: "repeat", addressV: "repeat", alphaScales: [], constants: [64, 64, 64, 128] };
  const directory = { schemaVersion: 6, width: 1, height: 1, mipCount: 1, quality: "high",
    sourceRevision: "a".repeat(64), recipe: "b".repeat(64), coverageProfile: mean,
    colorEncoding: "premultiplied-linear-v1", logicalSemantic: "color-rgba",
    planes: [plane, { ...plane, semantic: "exact-r", target: "r8", mode: "resident", constants: [128, 0, 0, 255] }], items: [] };
  validateImageTextureDirectory(directory);
  assert.throws(() => validateImageTextureDirectory({ ...directory, colorEncoding: undefined }), /complete resident/);
  assert.throws(() => validateImageTextureDirectory({ ...directory, coverageProfile: { ...mean, cutoff: 0.5 } }), /complete resident/);
  assert.throws(() => validateImageTextureDirectory({ ...directory, channelMask: 7 }), /Premultiplied color/);
  assert.throws(() => validateImageTextureDirectory({ ...directory,
    planes: [{ ...plane, semantic: "color-rgb", target: "bc7-rgb" }, directory.planes[1]] }), /Premultiplied color/);
  const source = ImageTextureSource.fromDirectory("c".repeat(64), "http://localhost/mean.json", directory, new Map());
  const material = new StandardMaterial();
  material.texture_albedo = Texture.fromImageSource(source);
  material.texture_albedo.wrapS = material.texture_albedo.wrapT = 1;
  material.transparency_mode = 1;
  assert.throws(() => compileCanonicalMaterial(material), /recook/);
  material.alpha_method = "hashed";
  material.alpha_hash_domain = [1, 2, 3, 0.25];
  compileCanonicalMaterial(material);
  material.alpha_hash_max_lod = 6;
  const { compileMaterialProduct, instantiateMaterialProduct } = await import("../../.test-dist/assets/MaterialProduct.js");
  const sampledSource = ImageTextureSource.fromDirectory("d".repeat(64), "http://localhost/sampled-mean.json", {
    ...directory,
    planes: [plane, { ...directory.planes[1], constants: [null, 0, 0, 255] }],
    items: [{ id: 0, plane: 1, mip: 0, x: 0, y: 0, width: 1, height: 1,
      kind: "exact", codec: "raw", bytes: 1, decodedBytes: 1, sha256: "e".repeat(64) }]
  }, new Map([["e".repeat(64), { uri: "http://localhost/alpha.bin", offset: null, objectBytes: "1" }]]));
  material.texture_albedo = Texture.fromImageSource(sampledSource);
  const product = compileMaterialProduct([material], () => "d".repeat(64));
  const [restored] = instantiateMaterialProduct(JSON.parse(JSON.stringify(product)), new Map([["d".repeat(64), sampledSource]]));
  assert.equal(restored.alpha_hash_max_lod, 6);
  material.alpha_hash_max_lod = -1;
  assert.throws(() => compileCanonicalMaterial(material), /maximum LOD/);
  material.alpha_hash_max_lod = 6;
  material.alpha_hash_scale = 0.5;
  material.alpha_cutoff = 0.9;
  assert.equal(compileCanonicalMaterial(material).coverage, "masked", "hash has no second fixed cutoff");
  material.alpha_hash_domain[3] = 0.3;
  assert.throws(() => compileCanonicalMaterial(material), /power-of-two/);
  material.alpha_hash_domain[3] = 0.25;
  material.alpha_hash_scale = 1e-50;
  assert.throws(() => compileCanonicalMaterial(material), /finite positive/);
  source.close();
  sampledSource.close();
});

test("complete VSM attribute union includes the object domain without truncating sources", async () => {
  const { vsmAttributeLayout } = await import("../../.test-dist/shaders/vsm/vsm_prepared_raster.js");
  const { planVsmCompactGeometryChunks } = await import("../../.test-dist/gpu/GpuVsmGeometryAbi.js");
  const attributes = vsmAttributeLayout(127);
  assert.equal(attributes.vectors, 8);
  assert.equal(attributes.object, 7);
  const work = 1000;
  const budget = 9600;
  const seven = planVsmCompactGeometryChunks(work, 64, budget, 7, 4);
  const eight = planVsmCompactGeometryChunks(work, 64, budget, attributes.vectors, 4);
  // A source record references resident geometry. The raster stage reads
  // the extra attribute without adding to the scratch record or losing work.
  assert.equal(eight.vertexVectors, attributes.vectors);
  assert.equal(eight.sourceStride, seven.sourceStride);
  assert.equal(eight.chunkSize, seven.chunkSize);
  assert.ok(eight.chunkCount > 1);
  assert.equal(eight.chunkCount, Math.ceil(work / eight.chunkSize));
  assert.ok(eight.sourceBytes + eight.streamBytes + eight.indexBytes <= budget);
});

test("alpha mip ceiling changes sampling resources without multiplying programs per numeric ceiling", async () => {
  const { AppearanceGraphBuilder, snapshotAppearanceTexture } = await import("../../.test-dist/material/AppearanceGraph.js");
  const { compileAppearanceGraph } = await import("../../.test-dist/material/AppearanceGraphCompiler.js");
  const { lowerNativeMaterial } = await import("../../.test-dist/shaders/native/native_material.js");
  const { createNativeMaterialBindings } = await import("../../.test-dist/gpu/NativeMaterialBindings.js");
  const { encodeGpuTextureRef } = await import("../../.test-dist/gpu/GpuTextureRefAbi.js");
  globalThis.GPUShaderStage = { COMPUTE: 4, FRAGMENT: 2 };
  const texture = new Texture();
  const builder = new AppearanceGraphBuilder();
  const sample = builder.texture(snapshotAppearanceTexture(texture, "linear-rgb"), builder.input("uv0", 2, "surface", undefined, "uv0"));
  builder.output("baseColor", builder.swizzle(sample, [0, 1, 2]));
  builder.output("alpha", builder.swizzle(sample, [3]));
  const graph = compileAppearanceGraph(builder.build());
  const source = { graph, program: lowerNativeMaterial(graph),
    bindingSet: { id: 0, generation: 1, textureBanks: [{}], bankDescriptors: [{ segment: 1 }] },
    textureRoutingRefs: new Map([[texture, encodeGpuTextureRef(0, 1)]]),
    textureMipRanges: new Map([[texture, [0, 13]]]), texturePublications: new Map(),
    obtainSampler: descriptor => ({ descriptor }) };
  const a = createNativeMaterialBindings({ ...source, alphaMaxLod: 6 });
  const b = createNativeMaterialBindings({ ...source, alphaMaxLod: 8 });
  assert.equal(a.program.key, b.program.key, "numeric mip ceiling stays out of generated code identity");
  assert.notDeepEqual(a.program.constants, b.program.constants);
  const descriptors = a.entries.map(entry => entry.resource.descriptor).filter(Boolean);
  assert.ok(descriptors.some(descriptor => descriptor.maxAnisotropy === 8 && descriptor.lodMaxClamp === undefined));
  assert.ok(descriptors.some(descriptor => descriptor.maxAnisotropy === 1 && descriptor.lodMaxClamp === 6));
  const ordinary = createNativeMaterialBindings(source);
  assert.ok(!ordinary.program.source.includes("fn image_texture_sample_capped("));
});

test("R1.08 offline cooker fits nvtt-bilinear-coverage-v1 automatically on standard glTF MASK without extras.eengineFoliage", async () => {
  const { mkdtemp, writeFile, readFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const { createRequire } = await import("node:module");
  const { cookRangeScene } = await import("../../tools/cook-range-gltf-scene.mjs");
  const { verifyAssetRelease } = await import("../../tools/offline-release-verifier.mjs");
  const sharp = createRequire(resolve(".local/offline-cook-deps/package.json"))("sharp");

  const root = await mkdtemp(join(tmpdir(), "eengine-r108-auto-mask-"));
  const input = join(root, "scene.gltf");
  const output = join(root, "out");
  const cas = join(root, "cas");
  const positions = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
  const uv = Buffer.from(new Float32Array([0, 0, 1, 0, 0, 1]).buffer);
  await writeFile(join(root, "mesh.bin"), Buffer.concat([positions, uv]));
  const raw = Buffer.alloc(4 * 4 * 4);
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const i = (y * 4 + x) * 4;
      raw[i] = 60;
      raw[i + 1] = 150;
      raw[i + 2] = 40;
      raw[i + 3] = (x % 2 === 0 && y % 2 === 0) ? 255 : 0;
    }
  }
  await writeFile(join(root, "leaf.png"), await sharp(raw, { raw: { width: 4, height: 4, channels: 4 } }).png().toBuffer());
  const document = {
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    buffers: [{ uri: "mesh.bin", byteLength: positions.length + uv.length }],
    bufferViews: [
      { buffer: 0, byteLength: positions.length },
      { buffer: 0, byteOffset: positions.length, byteLength: uv.length }
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, type: "VEC3", count: 3, min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, type: "VEC2", count: 3 }
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
    images: [{ uri: "leaf.png" }],
    textures: [{ source: 0 }],
    materials: [{
      alphaMode: "MASK",
      alphaCutoff: 0.35,
      doubleSided: true,
      pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 }
    }]
  };
  await writeFile(input, JSON.stringify(document));
  await cookRangeScene({
    input, output, cas, workers: 1, tiled: true, cookMode: "fixed",
    memoryLimit: 1024 ** 3, assemblyMemoryBudget: 1024 ** 3, domainCapacityBytes: 128 * 1024 ** 2
  });
  const verified = await verifyAssetRelease(output);
  const imageRow = verified.rows.find((row) => row.kind === "image-product");
  assert.ok(imageRow, "Must produce image-product row");
  const shard = await readFile(join(output, imageRow.uri));
  const off = Number(BigInt(imageRow.offset));
  const dir = readImageTextureDirectory(new Uint8Array(shard.subarray(off, off + imageRow.bytes)));
  assert.deepEqual(dir.coverageProfile, {
    method: "nvtt-bilinear-coverage-v1",
    cutoff: 0.35,
    alphaFactor: 1,
    addressU: "repeat",
    addressV: "repeat"
  });
  assert.ok(verified.rows.some((row) => row.kind === "exact-alpha"), "Must emit resident exact-alpha plane");
});
