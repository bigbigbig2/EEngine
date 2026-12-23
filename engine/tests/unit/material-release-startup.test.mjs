import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { TextureFlags } from "../../.test-dist/texture/TextureFlags.js";
import { TextureImage } from "../../.test-dist/texture/TextureImage.js";
import { compileMaterialProduct, instantiateMaterialProduct } from "../../.test-dist/assets/MaterialProduct.js";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import { planReleaseStartup } from "../../.test-dist/assets/ReleaseStartup.js";
import { AssetReleaseScene, loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { encodePng } from "../../tools/extreme-web-asset/cook.mjs";
import { createImagePayloadWriter } from "../../tools/image-payloads.mjs";
import { compileAssetRelease } from "../../tools/compile-asset-release.mjs";
import { verifyAssetRelease } from "../../tools/offline-release-verifier.mjs";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const TOOL_HASH = sha256(Buffer.from("material-release-startup-test-v1"));

function patternedRgba(size, r, g, b, a = 255) {
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const delta = ((x + y) & 1) ? 12 : -12;
      out[i] = Math.max(0, Math.min(255, r + delta));
      out[i + 1] = Math.max(0, Math.min(255, g - delta));
      out[i + 2] = Math.max(0, Math.min(255, b + ((x & 1) ? 7 : -7)));
      out[i + 3] = a;
    }
  }
  return out;
}

async function buildStandaloneMaterialRelease(root, { startupIndex }) {
  const cookDir = join(root, startupIndex ? "release-startup" : "release-direct");
  const imagesDir = join(cookDir, "images");
  const size = 16;

  const makeMat = async (name, rgb, roughByte, diffuseRoughness, clearcoatFactor) => {
    const mat = new StandardMaterial();
    mat.name = name;
    mat.diffuse_color.set(1, 1, 1, 1);
    mat.normal_scale = 0.35;
    mat.roughness_factor = 0.92;
    mat.metallic_factor = 0.0;
    mat.ambient_factors.a = 0.55;
    mat.diffuse_roughness_factor = diffuseRoughness;
    mat.clearcoat_factor = clearcoatFactor;
    mat.clearcoat_roughness_factor = clearcoatFactor > 0 ? 0.22 : 0;
    mat.base_color_uv_scale = [0.28, 0.28];
    mat.normal_uv_scale = [0.28, 0.28];
    mat.orm_uv_scale = [0.28, 0.28];

    const roles = [
      { prop: "texture_albedo", semantic: "color-rgba", channelMask: 15, rgba: patternedRgba(size, rgb[0], rgb[1], rgb[2]), colorSpace: 1 },
      { prop: "texture_orm", semantic: "data-rgb", channelMask: 7, rgba: patternedRgba(size, 240, roughByte, 0), colorSpace: 0 }
    ];
    const items = [];
    for (const r of roles) {
      const outDir = join(imagesDir, `${name}-${r.prop}`);
      await mkdir(outDir, { recursive: true });
      const payloads = await createImagePayloadWriter(outDir);
      let cooked;
      try {
        cooked = await cookImageTexture(
          {
            semantic: r.semantic,
            quality: "high",
            mode: "resident",
            mips: "runtime",
            inputs: [{ width: size, height: size, rgba: r.rgba }],
            addressU: "repeat",
            addressV: "repeat",
            channelMask: r.channelMask,
            cellSize: 64,
            toolHash: TOOL_HASH
          },
          {
            imageCodec: "png",
            encodeAvif: async (input) => encodePng(input),
            put: async (id, bytes) => payloads.put(id, bytes)
          }
        );
        await payloads.finish();
      } finally {
        await payloads.close();
      }
      const identity = sha256(cooked.bytes);
      const dirPath = join(outDir, `directory-${identity}.json`);
      await writeFile(dirPath, cooked.bytes);
      const img = TextureImage.fromSampler2D({ width: size, height: size, itemSize: 4, data: r.rgba });
      img.color_space = r.colorSpace;
      const tex = Texture.from(img);
      tex.flags = TextureFlags.GenerateMipMaps;
      tex.wrapS = 1;
      tex.wrapT = 1;
      mat[r.prop] = tex;
      items.push({ tex, identity, path: dirPath, directory: outDir });
    }
    return { mat, items };
  };

  const m0 = await makeMat("concrete", [180, 175, 168], 200, 0.38, 0.0);
  const m1 = await makeMat("basalt", [35, 38, 44], 120, 0.0, 0.22);
  const imageProducts = [];
  const textureProducts = new Map();
  for (const m of [m0, m1]) {
    for (const it of m.items) {
      imageProducts.push({ identity: it.identity, path: it.path, directory: it.directory });
      textureProducts.set(it.tex, it.identity);
    }
  }
  const compiled = await compileAssetRelease({
    output: cookDir,
    compiled: { packs: [], prototypes: [], modelPlacements: [], jobs: [], sourceTriangles: 0 },
    catalog: {
      input: "material-release-startup-test",
      sourceBytes: 1024,
      sourceHash: sha256(Buffer.from("material-release-startup-source")),
      placements: [],
      document: { materials: [] }
    },
    imageProducts,
    materials: [m0.mat, m1.mat],
    textureProducts,
    qualityEvaluated: false,
    layout: "locality",
    startupIndex
  });
  return { cookDir, compiled };
}

function installLocalReleaseFetch(baseDir, overrides = {}) {
  const prev = globalThis.fetch;
  const stats = { requests: [], rangeRequests: 0 };
  globalThis.fetch = async (input, init) => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    const rel = url.pathname.replace(/^\/+/, "");
    stats.requests.push({ rel, range: new Headers(init?.headers).get("Range") });
    if (overrides.missingPaths?.has(rel)) {
      return new Response("Not Found", { status: 404 });
    }
    let bytes = Buffer.from(await readFile(join(baseDir, rel)));
    if (overrides.corruptPath && rel === overrides.corruptPath) {
      bytes = Buffer.from(bytes);
      const at = Math.min(bytes.length - 1, overrides.corruptOffset ?? 0);
      bytes[at] ^= 0x01;
    }
    const range = new Headers(init?.headers).get("Range");
    if (!range) {
      return new Response(bytes, { status: 200, headers: { "Content-Length": String(bytes.length) } });
    }
    stats.rangeRequests++;
    const [, begin, end] = /bytes=(\d+)-(\d+)/.exec(range).map(Number);
    const slice = bytes.subarray(begin, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        "Content-Range": `bytes ${begin}-${end}/${bytes.length}`,
        "Content-Length": String(slice.length)
      }
    });
  };
  return {
    stats,
    restore() {
      globalThis.fetch = prev;
    }
  };
}

test("MaterialProduct round-trips diffuseRoughness while keeping zero omitted and rejecting invalid values", () => {
  const a = new StandardMaterial();
  a.diffuse_roughness_factor = 0.38;
  const b = new StandardMaterial();
  b.diffuse_roughness_factor = 0;

  const product = compileMaterialProduct([a, b], () => "a".repeat(64));
  assert.ok(Math.abs(product.instances[0].diffuseRoughness - Math.fround(0.38)) < 1e-6);
  assert.equal(product.instances[1].diffuseRoughness, undefined);

  const restored = instantiateMaterialProduct(product, new Map());
  assert.ok(Math.abs(restored[0].diffuse_roughness_factor - Math.fround(0.38)) < 1e-6);
  assert.equal(restored[1].diffuse_roughness_factor, 0);

  const bad = {
    ...product,
    instances: [{ ...product.instances[0], diffuseRoughness: 1.5 }, product.instances[1]]
  };
  assert.throws(() => instantiateMaterialProduct(bad, new Map()), /diffuse roughness/);
});

test("standalone material AssetRelease compiles, verifies, indexes startup images, and loads via Range reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "eengine-r106-mat-rel-"));
  try {
    // 1. Startup-indexed release verifies cleanly and indexes all image + payload locations even with 0 cells.
    const withStartup = await buildStandaloneMaterialRelease(root, { startupIndex: true });
    const verifiedStartup = await verifyAssetRelease(withStartup.cookDir);
    assert.ok(verifiedStartup.files.size >= 4);
    assert.ok(withStartup.compiled.root.startup, "startup index must be emitted for standalone material release");
    const startupJson = JSON.parse(
      await readFile(join(withStartup.cookDir, withStartup.compiled.root.startup.uri), "utf8")
    );
    const plan = planReleaseStartup(startupJson, new Array(24).fill(0), 0);
    assert.equal(plan.totalBlocks, 0);
    assert.ok(plan.locations.length >= 8, "all 4 image directories + 4 PNG payloads must be indexed");

    // 1b. Standalone startup-indexed release loads cleanly via loadMaterials() without needing a Web Worker.
    const netStartup = installLocalReleaseFetch(withStartup.cookDir);
    let startupScene;
    try {
      startupScene = await loadAssetRelease("https://r106-startup.test/release.json");
      const startupMats = await startupScene.loadMaterials([0, 1]);
      assert.equal(startupMats.length, 2);
      assert.ok(startupMats[0].texture_albedo?.image_source);
      assert.ok(startupMats[1].texture_orm?.image_source);
    } finally {
      await startupScene?.close();
      netStartup.restore();
    }

    // 2. Load via AssetReleaseScene.loadMaterials() (direct locator + coalesced Range read path in Node).
    const direct = await buildStandaloneMaterialRelease(root, { startupIndex: false });
    await verifyAssetRelease(direct.cookDir);
    const net = installLocalReleaseFetch(direct.cookDir);
    let sceneRelease;
    try {
      sceneRelease = await loadAssetRelease("https://r106.test/release.json");
      assert.equal(sceneRelease.release.root.releaseId, direct.compiled.root.releaseId);
      const mats = await sceneRelease.loadMaterials([0, 1]);
      assert.equal(mats.length, 2);
      assert.ok(mats[0].texture_albedo?.image_source);
      assert.ok(mats[0].texture_orm?.image_source);
      assert.ok(Math.abs(mats[0].diffuse_roughness_factor - Math.fround(0.38)) < 1e-6);
      assert.equal(mats[1].diffuse_roughness_factor, 0);
      assert.ok(Math.abs(mats[1].clearcoat_factor - Math.fround(0.22)) < 1e-6);
      assert.deepEqual(mats[0].base_color_uv_scale, [0.28, 0.28]);
      assert.ok(net.stats.rangeRequests >= 1, "must read image product blobs via HTTP Range");
    } finally {
      await sceneRelease?.close();
      net.restore();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("corrupt-one-block and missing-pack negative controls reject with zero silent fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "eengine-r106-neg-"));
  try {
    const { cookDir, compiled } = await buildStandaloneMaterialRelease(root, { startupIndex: false });

    // Negative control A: missing release.json (404) rejects explicitly.
    const netMissing = installLocalReleaseFetch(cookDir, { missingPaths: new Set(["release.json"]) });
    try {
      await assert.rejects(AssetReleaseScene.open("https://r106.test/release.json"), /404|HTTP|Release/i);
    } finally {
      netMissing.restore();
    }

    // Negative control B: corrupt 1 byte inside an image shard rejects in loadMaterials() (batch hash mismatch).
    const shardFiles = (await readdir(join(cookDir, "shards"))).filter((f) => f.endsWith(".oepack"));
    assert.ok(shardFiles.length >= 1, "expected at least one .oepack shard file");
    const shardUri = `shards/${shardFiles[0]}`;
    const netCorruptShard = installLocalReleaseFetch(cookDir, { corruptPath: shardUri, corruptOffset: 0 });
    let sceneRelease;
    try {
      await assert.rejects(async () => {
        sceneRelease = await loadAssetRelease("https://r106.test/release.json");
        await sceneRelease.loadMaterials([0, 1]);
      }, /hash mismatch/i);
    } finally {
      await sceneRelease?.close();
      netCorruptShard.restore();
    }

    // Negative control C: corrupt 1 byte on disk inside shard fails verifyAssetRelease().
    const shardPath = join(cookDir, shardUri);
    const orig = await readFile(shardPath);
    const tampered = Buffer.from(orig);
    tampered[0] ^= 0xff;
    await writeFile(shardPath, tampered);
    await assert.rejects(verifyAssetRelease(cookDir), /mismatch|hash|invalid/i);
    await writeFile(shardPath, orig);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("hello-standard normal startup consumes offline AssetRelease with zero online bake or mapAsync", async () => {
  const mainSrc = await readFile(resolve(repoRoot, "examples/modules/hello-standard/main.ts"), "utf8");
  const sceneSrc = await readFile(resolve(repoRoot, "examples/modules/hello-standard/scene.ts"), "utf8");

  assert.doesNotMatch(mainSrc, /\bbakeAtriumMaterials\b|\bProceduralMaterialBaker\b|\bmapAsync\b/);
  assert.doesNotMatch(sceneSrc, /\bbakeAtriumMaterials\b|\bProceduralMaterialBaker\b|\bmapAsync\b/);
  assert.match(sceneSrc, /\bloadAtriumMaterialsFromRelease\b/);
});
