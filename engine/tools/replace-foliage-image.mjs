import assert from "node:assert/strict";
import { mkdir, open, readFile, writeFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AssetCompilerStore,
  DEFAULT_ASSET_COMPILER_STORE,
  contentHash,
  canonicalJson
} from "./asset-compiler-store.mjs";
import { verifyAssetRelease, planAssetRelease } from "./asset-package-planner.mjs";
import { readBlob } from "./asset-release-accounting.mjs";
import { assignReleaseLocality } from "./repack-asset-release.mjs";
import { prepareOfflineImage } from "./offline-image-canonical.mjs";
import { nativeCook } from "./extreme-web-asset/cook.mjs";
import { readImageTextureDirectory } from "../.test-dist/assets/ImageTextureProduct.js";

/** Targeted Standard foliage update. Only one image is encoded; authenticated
 * original shard extents feed the existing planner without per-blob CAS writes.
 * A separate output keeps the active release intact until normal publication. */
export async function replaceFoliageImage(input, sourceGlb, output, hashScale = 0.3, alphaMaxLod = 32) {
  input = resolve(input);
  sourceGlb = resolve(sourceGlb);
  output = resolve(output);
  assert.notEqual(input, output);
  assert.ok(Number.isFinite(hashScale) && hashScale > 0);
  assert.ok(Number.isFinite(alphaMaxLod) && alphaMaxLod >= 0 && alphaMaxLod <= 32);
  await mkdir(output, { recursive: true });
  const closure = await verifyAssetRelease(input);
  const rows = new Map(closure.rows.map((row) => [row.id, row]));
  const read = (id) => readBlob(input, rows, id);
  const scene = JSON.parse(await read(closure.root.scene));
  const material = JSON.parse(await read(scene.material));
  const leaf = material.instances.filter(
    (instance) => material.definitions[instance.definition].alphaMode === 1
  );
  assert.equal(leaf.length, 1, "Target release must identify exactly one leaf MASK");
  const instance = leaf[0];
  const images = await Promise.all(
    scene.images.map(async (id) => [id, readImageTextureDirectory(await read(id))])
  );
  const selected = images.filter(([, image]) => image.coverageProfile);
  assert.equal(selected.length, 1);
  const [oldImageId, oldImage] = selected[0];
  assert.ok(material.bindings[instance.bindings].some((binding) => binding.image === oldImageId));

  const source = await open(sourceGlb, "r");
  let encoded, document;
  try {
    const header = Buffer.alloc(20);
    assert.equal((await source.read(header, 0, 20, 0)).bytesRead, 20);
    assert.equal(header.readUInt32LE(0), 0x46546c67);
    assert.equal(header.readUInt32LE(4), 2);
    const jsonBytes = Buffer.alloc(header.readUInt32LE(12));
    assert.equal((await source.read(jsonBytes, 0, jsonBytes.length, 20)).bytesRead, jsonBytes.length);
    document = JSON.parse(jsonBytes.toString("utf8"));
    const leaves = document.materials.filter((value) => value.alphaMode === "MASK");
    assert.equal(leaves.length, 1);
    const texture = document.textures[leaves[0].pbrMetallicRoughness.baseColorTexture.index];
    const image = document.images[texture.source];
    assert.equal(image.mimeType, "image/png");
    const view = document.bufferViews[image.bufferView];
    encoded = Buffer.alloc(view.byteLength);
    const bytes = await source.read(
      encoded,
      0,
      encoded.length,
      20 + jsonBytes.length + 8 + (view.byteOffset ?? 0)
    );
    assert.equal(bytes.bytesRead, encoded.length);
  } finally {
    await source.close();
  }
  // All primitives share the original mesh rest frame, including future LODs.
  const bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const mesh of document.meshes)
    for (const primitive of mesh.primitives) {
      const accessor = document.accessors[primitive.attributes.POSITION];
      for (let axis = 0; axis < 3; axis++) {
        bounds[axis] = Math.min(bounds[axis], accessor.min[axis]);
        bounds[axis + 3] = Math.max(bounds[axis + 3], accessor.max[axis]);
      }
    }
  const origin = bounds.slice(0, 3).map((value, axis) => (value + bounds[axis + 3]) * 0.5);
  const extent = Math.max(...origin.map((value, axis) => bounds[axis + 3] - value));
  const domain = [...origin, 2 ** -Math.ceil(Math.log2(extent))];
  const coverageProfile = {
    method: "mean-alpha-v1",
    alphaFactor: 1,
    addressU: oldImage.coverageProfile.addressU,
    addressV: oldImage.coverageProfile.addressV
  };
  const colorEncoding = "premultiplied-linear-v1";
  const imageOutput = join(output, "leaf-image");
  const identity = contentHash(
    canonicalJson({
      encoded: contentHash(encoded),
      colorEncoding,
      coverageProfile,
      canonical: contentHash(await readFile(new URL("./offline-image-canonical.mjs", import.meta.url))),
      cooker: contentHash(
        await readFile(new URL("../.test-dist/assets/codec/ImageTextureCook.js", import.meta.url))
      ),
      nativeCook: contentHash(await readFile(new URL("./extreme-web-asset/cook.mjs", import.meta.url)))
    })
  );
  const receiptPath = join(imageOutput, "receipt.json");
  const prior = await readFile(receiptPath, "utf8").then(JSON.parse, (error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  let newImageBytes, newImage;
  let nativeCookInvocations = 0;
  if (prior?.identity === identity) {
    newImageBytes = await readFile(join(imageOutput, "directory.json"));
    assert.equal(contentHash(newImageBytes), prior.imageId);
    newImage = readImageTextureDirectory(newImageBytes);
  } else {
    nativeCookInvocations++;
    console.log(
      JSON.stringify({
        phase: "leaf-premultiplied-mean-cook",
        encodedBytes: encoded.length,
        reusedImages: scene.images.length - 1
      })
    );
    const canonical = await prepareOfflineImage(
      {
        mimeType: "image/png",
        virtual: true,
        options: { semantic: "color-rgba", exactAlpha: true, colorEncoding }
      },
      encoded
    );
    const result = await nativeCook(
      {
        semantic: "color-rgba",
        quality: "high",
        mode: "virtual",
        mips: "provided",
        inputs: canonical.inputs,
        exactCoverage: canonical.inputs,
        coverageProfile,
        colorEncoding,
        channelMask: 15,
        cellSize: 512,
        canonicalToolHash: canonical.canonicalToolHash
      },
      imageOutput
    );
    newImageBytes = Buffer.from(result.bytes);
    newImage = result.directory;
    await writeFile(
      receiptPath,
      JSON.stringify(
        {
          identity,
          imageId: contentHash(result.bytes),
          domain,
          canonicalAction: canonical.canonicalAction,
          nativeCookInvocations: 1
        },
        null,
        2
      )
    );
  }
  const newImageId = contentHash(newImageBytes);
  if (
    newImageId === oldImageId &&
    canonicalJson(instance.alphaHash) === canonicalJson({ scale: hashScale, domain,
      ...(alphaMaxLod < 32 ? { maxLod: alphaMaxLod } : {}) })
  ) {
    return { releaseId: closure.root.releaseId, reused: true, directory: input, newImageId, nativeCookInvocations };
  }
  const store = new AssetCompilerStore(DEFAULT_ASSET_COMPILER_STORE);
  const blobs = [],
    derived = new Map(),
    sources = new Map();
  const put = async (bytes, kind) => {
    const id = contentHash(bytes);
    const path = join(output, id);
    await writeFile(path, bytes);
    const source = await store.openFileSlices(path, bytes.length);
    blobs.push({ ...store.registerSlice(source, id, bytes.length, 0n), kind, priority: 1 });
    derived.set(id, bytes);
    return id;
  };
  const putJson = (value, kind) => put(Buffer.from(canonicalJson(value)), kind);
  const retainedItems = new Set(
    images.filter(([id]) => id !== oldImageId).flatMap(([, image]) => image.items.map((item) => item.sha256))
  );
  const removed = new Set([
    oldImageId,
    scene.material,
    closure.root.scene,
    ...oldImage.items.filter((item) => !retainedItems.has(item.sha256)).map((item) => item.sha256)
  ]);
  for (const row of closure.rows) {
    if (removed.has(row.id)) continue;
    let source = sources.get(row.uri);
    if (!source) {
      const path = join(input, row.uri);
      source = await store.openFileSlices(path, (await stat(path)).size);
      sources.set(row.uri, source);
    }
    blobs.push({ ...row, ...store.registerSlice(source, row.id, row.bytes, BigInt(row.offset)) });
  }
  assert.equal(await put(newImageBytes, "image-product"), newImageId);
  for (const item of newImage.items) {
    const path = join(imageOutput, `${item.sha256}.blob`);
    const source = await store.openFileSlices(path, item.bytes);
    blobs.push({
      ...store.registerSlice(source, item.sha256, item.bytes, 0n),
      kind: item.kind === "exact" ? "exact-alpha" : "image",
      priority: 1
    });
  }
  for (const table of material.bindings)
    for (const binding of table) {
      if (binding.image === oldImageId) binding.image = newImageId;
    }
  instance.alphaHash = { scale: hashScale, domain, ...(alphaMaxLod < 32 ? { maxLod: alphaMaxLod } : {}) };
  scene.material = await putJson(material, "material");
  scene.images = scene.images.map((id) => (id === oldImageId ? newImageId : id));
  scene.foliageCoverage = { method: "hashed", sourceRelease: closure.root.releaseId, oldImageId, newImageId };
  const sceneId = await putJson(scene, "scene");
  await assignReleaseLocality(blobs, sceneId, (id) => derived.get(id) ?? read(id));
  console.log(
    JSON.stringify({
      phase: "pack-targeted-release",
      blobs: blobs.length,
      reusedImages: scene.images.length - 1
    })
  );
  const result = await planAssetRelease({ output, store, blobs, scene: sceneId, qualityEvaluated: false });
  const report = {
    oldRelease: closure.root.releaseId,
    releaseId: result.root.releaseId,
    oldImageId,
    newImageId,
    hashScale,
    alphaMaxLod,
    nativeCookInvocations,
    domain,
    reusedImages: scene.images.length - 1,
    reusedGeometry: true,
    timings: result.timings,
    ioMetrics: result.ioMetrics
  };
  await writeFile(join(output, "foliage-replacement.json"), JSON.stringify(report, null, 2));
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [input, source, output, scale, maximumLod] = process.argv.slice(2);
  if (!input || !source || !output)
    throw new Error("Usage: replace-foliage-image input-release source.glb output-release [hashScale] [alphaMaxLod]");
  console.log(
    JSON.stringify(
      await replaceFoliageImage(input, source, output, scale === undefined ? 0.3 : Number(scale),
        maximumLod === undefined ? 32 : Number(maximumLod)),
      null,
      2
    )
  );
}
