/**
 * Explicit offline authoring cooker for `hello-standard` ("Atelier Lumière").
 *
 * 1. Bakes all 6 procedural PBR material sets (18 x 512x512 RGBA8 maps) once offline on WebGPU
 *    using the exact `ProceduralMaterialBaker` and Atrium bespoke WGSL compute shaders.
 * 2. Generates canonical 10-level mip chains using the pinned Basis WASM resampler (sRGB albedo,
 *    linear Toksvig `moment-xyz` normal mips preserving ||avg(n)|| <= 1, linear ORM).
 * 3. Pre-encodes every 144x144 virtual page into full-quality MIT BC7 blocks offline via
 *    `ImageTextureTranscoder.encodeRgbaPagesToBc` and Zstd-compresses them into zero-decode
 *    `bc-page` `ImageTextureProduct`s — so normal startup compiles ZERO `ImageTextureTranscoder`
 *    BC7 compute shaders and uploads directly into promoted <=1K resident GPU BC7 2D arrays.
 * 4. Packages via `compileAssetRelease` (`startupIndex: true`, `layout: "locality"`), verifies
 *    every SHA-256 block via `verifyAssetRelease`, and publishes to `.local/assets/hello-standard/`.
 *
 * Usage:
 *   npm --prefix examples run cook:hello-standard
 */
import "../../engine/tests/webgpu-test-globals.mjs";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";
import { verifyTestBuild } from "../../tools/test-build.mjs";
import { acquireGpuLock } from "../../tools/ecp/gpu-lock.mjs";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";
import { chromium } from "../../validation/node_modules/playwright-core/index.mjs";
import { localAssetPaths } from "../lib/local-asset-paths.mjs";
import { createImagePayloadWriter } from "../../engine/tools/image-payloads.mjs";
import { compileAssetRelease } from "../../engine/tools/compile-asset-release.mjs";
import { verifyAssetRelease } from "../../engine/tools/offline-release-verifier.mjs";
import { publishScenePackage } from "../../engine/tools/extreme-web-asset/scene-package.mjs";
import {
  ATRIUM_BAKE_SIZE,
  ATRIUM_BESPOKE_SPECS,
  ATRIUM_GPU_EVAL_WGSL,
  ATRIUM_GPU_NORMAL_WGSL,
  ATRIUM_GPU_RECIPES,
  ATRIUM_TEXTURED_MATERIAL_SPECS
} from "../modules/hello-standard/atrium-material-recipes.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

await verifyTestBuild(root);

const { StandardMaterial } = await import("../../engine/.test-dist/material/StandardMaterial.js");
const { Texture } = await import("../../engine/.test-dist/texture/Texture.js");
const { TextureFlags } = await import("../../engine/.test-dist/texture/TextureFlags.js");
const { TextureImage } = await import("../../engine/.test-dist/texture/TextureImage.js");
const {
  IMAGE_PAGE_INTERIOR,
  IMAGE_PAGE_SIZE
} = await import("../../engine/.test-dist/assets/ImageTexturePages.js");
const { imageTailFirst } = await import("../../engine/.test-dist/assets/ImageTextureProduct.js");
const {
  cookImageTexture,
  extractVirtualRegionRgba
} = await import("../../engine/.test-dist/assets/codec/ImageTextureCook.js");
const { default: createImageResampleModule } = await import(
  "../../engine/.test-dist/assets/codec/vendor/image-resample/image_resample.js"
);

const resampleDir = resolve(root, "engine/.test-dist/assets/codec/vendor/image-resample");
const resampleIdentity = JSON.parse(await readFile(join(resampleDir, "source.json"), "utf8"));
if (resampleIdentity.pins?.basis !== "99f52d63aa6799cbdaecfe977111dc5ec3b31d47") {
  throw new Error("Canonical Basis resampler revision mismatch");
}
const resampleWasmBytes = await readFile(join(resampleDir, "image_resample.wasm"));
if (hash(resampleWasmBytes) !== resampleIdentity.hashes?.["image_resample.wasm"]) {
  throw new Error("Canonical Basis resampler WASM hash mismatch");
}
const resampleNative = await createImageResampleModule({
  wasmBinary: resampleWasmBytes.buffer.slice(
    resampleWasmBytes.byteOffset,
    resampleWasmBytes.byteOffset + resampleWasmBytes.byteLength
  )
});
const CANONICAL_RESAMPLE_TOOL_HASH = hash(
  Buffer.from(
    JSON.stringify({ basis: resampleIdentity.pins.basis, wasm: resampleIdentity.hashes["image_resample.wasm"] })
  )
);
const COOK_TOOL_HASH = hash(Buffer.from("eengine-hello-standard-bc7-page-v1"));

function resampleCanonicalMipNode(input, srgb, normal) {
  const width = Math.max(1, Math.floor(input.width / 2));
  const height = Math.max(1, Math.floor(input.height / 2));
  let srcPtr = 0;
  let dstPtr = 0;
  try {
    srcPtr = resampleNative._malloc(input.rgba.byteLength);
    dstPtr = resampleNative._malloc(width * height * 4);
    if (!srcPtr || !dstPtr) throw new Error("Canonical resampler WASM allocation failed");
    resampleNative.HEAPU8.set(input.rgba, srcPtr);
    if (
      resampleNative._image_resample(
        srcPtr,
        input.width,
        input.height,
        dstPtr,
        width,
        height,
        Number(srgb),
        Number(normal)
      ) !== 1
    ) {
      throw new Error("Canonical Basis resampler failed");
    }
    return {
      width,
      height,
      rgba: resampleNative.HEAPU8.slice(dstPtr, dstPtr + width * height * 4)
    };
  } finally {
    if (srcPtr) resampleNative._free(srcPtr);
    if (dstPtr) resampleNative._free(dstPtr);
  }
}

function buildCanonicalMipChain(rgba, size, semantic) {
  const base = new Uint8Array(rgba.byteLength);
  base.set(rgba);
  if (semantic === "moment-xyz") {
    // Match ImageTextureImport.ts unit-normal canonicalization at mip 0 before linear Toksvig downsampling.
    for (let at = 0; at < base.length; at += 4) {
      const x = (base[at] * 2) / 255 - 1;
      const y = (base[at + 1] * 2) / 255 - 1;
      const z = Math.max(0, (base[at + 2] * 2) / 255 - 1);
      const len = Math.hypot(x, y, z);
      if (len <= 1e-12) {
        base[at] = 128;
        base[at + 1] = 128;
        base[at + 2] = 255;
      } else {
        base[at] = Math.round(((x / len) * 0.5 + 0.5) * 255);
        base[at + 1] = Math.round(((y / len) * 0.5 + 0.5) * 255);
        base[at + 2] = Math.round(((z / len) * 0.5 + 0.5) * 255);
      }
      base[at + 3] = 255;
    }
  }
  const srgb = semantic.startsWith("color-");
  const inputs = [{ width: size, height: size, rgba: base }];
  while (Math.max(inputs.at(-1).width, inputs.at(-1).height) > 1) {
    inputs.push(resampleCanonicalMipNode(inputs.at(-1), srgb, false));
  }
  return inputs;
}

function enumerateVirtualPages(width, height, tailFirst) {
  const jobs = [];
  for (let mip = 0; mip < tailFirst; mip++) {
    const mw = Math.max(1, Math.floor(width / 2 ** mip));
    const mh = Math.max(1, Math.floor(height / 2 ** mip));
    for (let y = 0; y < mh; y += IMAGE_PAGE_INTERIOR) {
      for (let x = 0; x < mw; x += IMAGE_PAGE_INTERIOR) {
        jobs.push({ mip, x, y, tail: false });
      }
    }
  }
  jobs.push({ mip: tailFirst, x: 0, y: 0, tail: true });
  return jobs;
}

/**
 * Single offline WebGPU Chrome session:
 *  - Step 1: bake all 18 x 512x512 procedural RGBA8 maps
 *  - Step 2: Node builds canonical 10-mip chains & 144x144 virtual pages (Basis WASM)
 *  - Step 3: Chrome GPU BC7-encodes all 144x144 virtual pages via MIT ImageTextureTranscoder
 */
async function bakeAndEncodeOfflineGpu() {
  const distRoot = resolve(root, "engine/.test-dist");
  const bakedMaps = new Map();
  const pageInputBatches = new Map();
  const bcOutputBatches = new Map();

  const server = createServer(async (req, res) => {
    const url = req.url?.split("?")[0] ?? "/";
    if (req.method === "POST" && url.startsWith("/upload-map/")) {
      const key = decodeURIComponent(url.slice("/upload-map/".length));
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      bakedMaps.set(key, Buffer.concat(chunks));
      res.writeHead(200).end("ok");
      return;
    }
    if (req.method === "GET" && url.startsWith("/pages-in/")) {
      const key = decodeURIComponent(url.slice("/pages-in/".length));
      const buf = pageInputBatches.get(key);
      if (!buf) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(buf);
      return;
    }
    if (req.method === "POST" && url.startsWith("/pages-bc/")) {
      const key = decodeURIComponent(url.slice("/pages-bc/".length));
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      bcOutputBatches.set(key, Buffer.concat(chunks));
      res.writeHead(200).end("ok");
      return;
    }
    if (url === "/") {
      res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html>");
      return;
    }
    if (url.startsWith("/dist/")) {
      const rel = url.slice("/dist/".length);
      if (rel.includes("..") || rel.includes("\\")) {
        res.writeHead(403).end();
        return;
      }
      try {
        const full = resolve(distRoot, rel);
        const body = await readFile(full);
        const mime = extname(full) === ".js" ? "application/javascript" : "application/octet-stream";
        res.writeHead(200, { "content-type": mime }).end(body);
      } catch {
        res.writeHead(404).end();
      }
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((accept) => server.listen(0, "127.0.0.1", accept));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const lock = await acquireGpuLock({ repoRoot: root, owner: "cook-hello-standard", waitMs: 30000 });
  try {
    const chrome = await launchChrome({
      chromium,
      executablePath: process.env.EENGINE_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe",
      headless: true
    });
    try {
      await chrome.page.goto(`${origin}/`);

      // Step 1: Bake all 18 x 512x512 RGBA8 maps on WebGPU
      const tBake0 = performance.now();
      const bakeSummary = await chrome.page.evaluate(
        async ({ origin, size, recipes, specs, evalWgsl, normWgsl }) => {
          const { ProceduralMaterialBaker } = await import(`${origin}/dist/procedural/ProceduralMaterialBaker.js`);
          const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
          if (!adapter) throw new Error("No WebGPU adapter available for offline hello-standard bake");
          if (!adapter.features.has("texture-compression-bc")) {
            throw new Error("Offline BC7 cook requires texture-compression-bc WebGPU feature");
          }
          const device = await adapter.requestDevice({ requiredFeatures: ["texture-compression-bc"] });
          const errors = [];
          device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
          globalThis.__cookDevice = device;
          globalThis.__cookErrors = errors;

          const upload = async (key, bytes) => {
            const resp = await fetch(`${origin}/upload-map/${encodeURIComponent(key)}`, {
              method: "POST",
              body: bytes
            });
            if (!resp.ok) throw new Error(`Upload ${key} failed: ${resp.status}`);
          };

          const baker = new ProceduralMaterialBaker(device);
          try {
            const batch = await baker.bakeBatch(recipes);
            for (const r of recipes) {
              const set = batch.sets.get(r.id);
              if (!set) throw new Error(`Missing baked recipe ${r.id}`);
              await upload(`${r.id}:albedo`, set.rawBytes.albedo);
              await upload(`${r.id}:normal`, set.rawBytes.normal);
              await upload(`${r.id}:orm`, set.rawBytes.orm);
            }
          } finally {
            baker.dispose();
          }

          const evalLayout = device.createBindGroupLayout({
            entries: [
              { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
              { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
              { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
              { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
            ]
          });
          const normLayout = device.createBindGroupLayout({
            entries: [
              { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
              { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
              { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
            ]
          });
          const [evalPipe, normPipe] = await Promise.all([
            device.createComputePipelineAsync({
              layout: device.createPipelineLayout({ bindGroupLayouts: [evalLayout] }),
              compute: { module: device.createShaderModule({ code: evalWgsl }), entryPoint: "main" }
            }),
            device.createComputePipelineAsync({
              layout: device.createPipelineLayout({ bindGroupLayouts: [normLayout] }),
              compute: { module: device.createShaderModule({ code: normWgsl }), entryPoint: "main" }
            })
          ]);
          const mapBytes = size * size * 4;
          const albedoBuf = device.createBuffer({ size: mapBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
          const ormBuf = device.createBuffer({ size: mapBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
          const heightBuf = device.createBuffer({ size: mapBytes, usage: GPUBufferUsage.STORAGE });
          const normalBuf = device.createBuffer({ size: mapBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
          const readback = device.createBuffer({ size: mapBytes * 3 * specs.length, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          const ubos = [];
          const groups = Math.ceil(size / 8);
          try {
            const enc = device.createCommandEncoder();
            for (let i = 0; i < specs.length; i++) {
              const s = specs[i];
              const ubo = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
              ubos.push(ubo);
              const raw = new ArrayBuffer(48);
              const u32 = new Uint32Array(raw, 0, 4);
              const f32 = new Float32Array(raw, 16, 8);
              u32[0] = size; u32[1] = s.kind; u32[2] = s.seed; u32[3] = s.flags;
              f32[0] = s.baseRgb[0]; f32[1] = s.baseRgb[1]; f32[2] = s.baseRgb[2]; f32[3] = s.normalStrength;
              f32[4] = s.rough[0]; f32[5] = s.rough[1];
              device.queue.writeBuffer(ubo, 0, raw);
              const pass = enc.beginComputePass();
              pass.setPipeline(evalPipe);
              pass.setBindGroup(0, device.createBindGroup({
                layout: evalLayout,
                entries: [
                  { binding: 0, resource: { buffer: ubo } },
                  { binding: 1, resource: { buffer: albedoBuf } },
                  { binding: 2, resource: { buffer: ormBuf } },
                  { binding: 3, resource: { buffer: heightBuf } }
                ]
              }));
              pass.dispatchWorkgroups(groups, groups, 1);
              pass.setPipeline(normPipe);
              pass.setBindGroup(0, device.createBindGroup({
                layout: normLayout,
                entries: [
                  { binding: 0, resource: { buffer: ubo } },
                  { binding: 1, resource: { buffer: heightBuf } },
                  { binding: 2, resource: { buffer: normalBuf } }
                ]
              }));
              pass.dispatchWorkgroups(groups, groups, 1);
              pass.end();
              const baseOff = i * 3 * mapBytes;
              enc.copyBufferToBuffer(albedoBuf, 0, readback, baseOff, mapBytes);
              enc.copyBufferToBuffer(normalBuf, 0, readback, baseOff + mapBytes, mapBytes);
              enc.copyBufferToBuffer(ormBuf, 0, readback, baseOff + 2 * mapBytes, mapBytes);
            }
            device.queue.submit([enc.finish()]);
            await readback.mapAsync(GPUMapMode.READ);
            const mapped = new Uint8Array(readback.getMappedRange());
            for (let i = 0; i < specs.length; i++) {
              const s = specs[i];
              const baseOff = i * 3 * mapBytes;
              await upload(`${s.id}:albedo`, mapped.slice(baseOff, baseOff + mapBytes));
              await upload(`${s.id}:normal`, mapped.slice(baseOff + mapBytes, baseOff + 2 * mapBytes));
              await upload(`${s.id}:orm`, mapped.slice(baseOff + 2 * mapBytes, baseOff + 3 * mapBytes));
            }
            readback.unmap();
          } finally {
            albedoBuf.destroy(); ormBuf.destroy(); heightBuf.destroy(); normalBuf.destroy(); readback.destroy();
            for (const u of ubos) u.destroy();
          }
          return { adapter: adapter.info.description, errors: [...errors] };
        },
        {
          origin,
          size: ATRIUM_BAKE_SIZE,
          recipes: ATRIUM_GPU_RECIPES,
          specs: ATRIUM_BESPOKE_SPECS,
          evalWgsl: ATRIUM_GPU_EVAL_WGSL,
          normWgsl: ATRIUM_GPU_NORMAL_WGSL
        }
      );
      if (bakeSummary.errors.length > 0) {
        throw new Error(`Offline GPU bake reported WebGPU errors: ${bakeSummary.errors.join("; ")}`);
      }
      const gpuBakeMs = performance.now() - tBake0;

      // Step 2: Build canonical 10-mip chains & 144x144 virtual pages in Node (Basis WASM)
      const tMip0 = performance.now();
      const tailFirst = imageTailFirst(ATRIUM_BAKE_SIZE, ATRIUM_BAKE_SIZE);
      const pageJobs = enumerateVirtualPages(ATRIUM_BAKE_SIZE, ATRIUM_BAKE_SIZE, tailFirst);
      const mipChains = new Map();
      const encodeTasks = [];
      const roles = [
        { role: "albedo", semantic: "color-rgba" },
        { role: "normal", semantic: "moment-xyz" },
        { role: "orm", semantic: "data-rgb" }
      ];
      for (const spec of ATRIUM_TEXTURED_MATERIAL_SPECS) {
        for (const r of roles) {
          const key = `${spec.sourceId}:${r.role}`;
          const raw = bakedMaps.get(key);
          if (!raw || raw.byteLength !== ATRIUM_BAKE_SIZE * ATRIUM_BAKE_SIZE * 4) {
            throw new Error(`Missing baked map ${key}`);
          }
          const rgba = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
          const inputs = buildCanonicalMipChain(rgba, ATRIUM_BAKE_SIZE, r.semantic);
          mipChains.set(key, inputs);
          const pageBytes = IMAGE_PAGE_SIZE * IMAGE_PAGE_SIZE * 4;
          const packed = Buffer.allocUnsafe(pageBytes * pageJobs.length);
          for (let j = 0; j < pageJobs.length; j++) {
            const job = pageJobs[j];
            const tile = extractVirtualRegionRgba(
              inputs,
              job.mip,
              job.x,
              job.y,
              IMAGE_PAGE_SIZE,
              IMAGE_PAGE_SIZE,
              job.tail,
              tailFirst,
              "repeat",
              "repeat",
              [null, null, null, 255]
            );
            packed.set(tile, j * pageBytes);
          }
          pageInputBatches.set(key, packed);
          encodeTasks.push({ key, pageCount: pageJobs.length, target: "bc7-rgb" });
        }
      }
      const mipBuildMs = performance.now() - tMip0;

      // Step 3: Encode all 144x144 virtual pages to BC7 on WebGPU via MIT ImageTextureTranscoder
      const tBc0 = performance.now();
      const bcErrors = await chrome.page.evaluate(
        async ({ origin, pageSize, tasks }) => {
          const { ImageTextureTranscoder, BUILTIN_MIT_IMAGE_KERNELS } = await import(
            `${origin}/dist/gpu/ImageTextureTranscoder.js`
          );
          const device = globalThis.__cookDevice;
          const errors = globalThis.__cookErrors;
          const transcoder = await ImageTextureTranscoder.create(device, BUILTIN_MIT_IMAGE_KERNELS, {
            bc7Quality: "full"
          });
          try {
            const pageRgbaBytes = pageSize * pageSize * 4;
            for (const task of tasks) {
              const resp = await fetch(`${origin}/pages-in/${encodeURIComponent(task.key)}`);
              if (!resp.ok) throw new Error(`Fetch pages-in ${task.key} failed: ${resp.status}`);
              const raw = new Uint8Array(await resp.arrayBuffer());
              const pages = [];
              for (let i = 0; i < task.pageCount; i++) {
                pages.push(raw.subarray(i * pageRgbaBytes, (i + 1) * pageRgbaBytes));
              }
              const encoded = await transcoder.encodeRgbaPagesToBc(pages, pageSize, pageSize, task.target, [
                null,
                null,
                null,
                255
              ]);
              const pageBcBytes = encoded[0].byteLength;
              const combined = new Uint8Array(pageBcBytes * encoded.length);
              for (let i = 0; i < encoded.length; i++) {
                combined.set(encoded[i], i * pageBcBytes);
              }
              const post = await fetch(`${origin}/pages-bc/${encodeURIComponent(task.key)}`, {
                method: "POST",
                body: combined
              });
              if (!post.ok) throw new Error(`POST pages-bc ${task.key} failed: ${post.status}`);
            }
          } finally {
            transcoder.dispose();
            device.destroy();
          }
          return [...errors];
        },
        { origin, pageSize: IMAGE_PAGE_SIZE, tasks: encodeTasks }
      );
      if (bcErrors.length > 0) {
        throw new Error(`Offline GPU BC7 encode reported WebGPU errors: ${bcErrors.join("; ")}`);
      }
      const gpuBcMs = performance.now() - tBc0;

      return {
        maps: bakedMaps,
        mipChains,
        bcBatches: bcOutputBatches,
        pageJobs,
        adapter: bakeSummary.adapter,
        gpuBakeMs,
        mipBuildMs,
        gpuBcMs
      };
    } finally {
      await chrome.close();
    }
  } finally {
    await lock.release();
    server.close();
  }
}

const startedMs = performance.now();
const paths = localAssetPaths(root, "hello-standard");
const cookDir = paths.cook;
const imagesDir = join(cookDir, "images");
await rm(cookDir, { recursive: true, force: true });
await mkdir(imagesDir, { recursive: true });

console.log("[cook:hello-standard] Baking 18 x 512x512 procedural PBR maps + pre-encoding MIT BC7 pages offline...");
const { maps, mipChains, bcBatches, pageJobs, adapter, gpuBakeMs, mipBuildMs, gpuBcMs } =
  await bakeAndEncodeOfflineGpu();
console.log(
  `[cook:hello-standard] Offline GPU bake ${gpuBakeMs.toFixed(0)} ms, canonical mips ${mipBuildMs.toFixed(0)} ms, MIT BC7 (${pageJobs.length} pages/map) ${gpuBcMs.toFixed(0)} ms (${adapter}).`
);

const imageProducts = [];
const textureProducts = new Map();
const materials = [];
const sourceHashes = {};

function makePlaceholderTexture(rgba, colorSpace, label) {
  const img = TextureImage.fromSampler2D({ width: ATRIUM_BAKE_SIZE, height: ATRIUM_BAKE_SIZE, itemSize: 4, data: rgba });
  img.color_space = colorSpace;
  const tex = Texture.from(img);
  tex.label = label;
  tex.flags = TextureFlags.GenerateMipMaps;
  tex.wrapS = 1;
  tex.wrapT = 1;
  return tex;
}

const packStart = performance.now();
const bcPageDecodedBytes = (IMAGE_PAGE_SIZE / 4) * (IMAGE_PAGE_SIZE / 4) * 16; // 36 * 36 * 16 = 20736

for (const spec of ATRIUM_TEXTURED_MATERIAL_SPECS) {
  const mat = new StandardMaterial();
  mat.name = spec.name;
  mat.diffuse_color.set(1, 1, 1, 1);
  mat.normal_scale = spec.normalScale;
  mat.roughness_factor = spec.roughnessFactor;
  mat.metallic_factor = spec.metallicFactor;
  mat.ambient_factors.a = spec.occlusionStrength;
  mat.diffuse_roughness_factor = spec.diffuseRoughness;
  mat.clearcoat_factor = spec.clearcoatFactor;
  mat.clearcoat_roughness_factor = spec.clearcoatRoughnessFactor;
  mat.base_color_uv_scale = [spec.uvScale[0], spec.uvScale[1]];
  mat.normal_uv_scale = [spec.uvScale[0], spec.uvScale[1]];
  mat.orm_uv_scale = [spec.uvScale[0], spec.uvScale[1]];

  const roles = [
    { role: "albedo", prop: "texture_albedo", semantic: "color-rgba", channelMask: 15, colorSpace: 1 },
    { role: "normal", prop: "texture_normal", semantic: "moment-xyz", channelMask: 7, colorSpace: 0 },
    { role: "orm", prop: "texture_orm", semantic: "data-rgb", channelMask: 7, colorSpace: 0 }
  ];

  for (const r of roles) {
    const key = `${spec.sourceId}:${r.role}`;
    const raw = maps.get(key);
    const rgba = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    sourceHashes[key] = hash(rgba);
    const inputs = mipChains.get(key);
    const bcBatch = bcBatches.get(key);
    if (!bcBatch || bcBatch.byteLength !== bcPageDecodedBytes * pageJobs.length) {
      throw new Error(`BC7 batch size mismatch for ${key}`);
    }
    const outDir = join(imagesDir, `${spec.sourceId}-${r.role}`);
    await mkdir(outDir, { recursive: true });
    const payloads = await createImagePayloadWriter(outDir);
    let cooked;
    try {
      cooked = await cookImageTexture(
        {
          semantic: r.semantic,
          quality: "high",
          mode: "virtual",
          mips: "provided",
          inputs,
          addressU: "repeat",
          addressV: "repeat",
          canonicalToolHash: CANONICAL_RESAMPLE_TOOL_HASH,
          channelMask: r.channelMask,
          cellSize: 512,
          toolHash: COOK_TOOL_HASH
        },
        {
          async encodeBcPlane() {
            const pagesOut = [];
            for (let i = 0; i < pageJobs.length; i++) {
              const job = pageJobs[i];
              const rawPage = new Uint8Array(
                bcBatch.buffer,
                bcBatch.byteOffset + i * bcPageDecodedBytes,
                bcPageDecodedBytes
              );
              const compressed = zstdCompressSync(rawPage, {
                params: {
                  [zlibConstants.ZSTD_c_compressionLevel]: 9,
                  [zlibConstants.ZSTD_c_checksumFlag]: 1,
                  [zlibConstants.ZSTD_c_contentSizeFlag]: 1,
                  [zlibConstants.ZSTD_c_dictIDFlag]: 0,
                  [zlibConstants.ZSTD_c_windowLog]: 19
                }
              });
              const useZstd = compressed.byteLength < rawPage.byteLength;
              const payload = useZstd
                ? new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength)
                : rawPage;
              const sha256 = hash(payload);
              await payloads.put(sha256, payload);
              pagesOut.push({
                mip: job.mip,
                x: job.x,
                y: job.y,
                codec: useZstd ? "zstd" : "raw",
                bytes: payload.byteLength,
                decodedBytes: bcPageDecodedBytes,
                sha256
              });
            }
            return pagesOut;
          },
          put: async (id, bytes) => payloads.put(id, bytes)
        }
      );
      await payloads.finish();
    } finally {
      await payloads.close();
    }
    const identity = hash(cooked.bytes);
    const dirPath = join(outDir, `directory-${identity}.json`);
    await writeFile(dirPath, cooked.bytes);
    imageProducts.push({ identity, path: dirPath, directory: outDir });

    const tex = makePlaceholderTexture(rgba, r.colorSpace, key);
    mat[r.prop] = tex;
    textureProducts.set(tex, identity);
  }
  materials.push(mat);
}
const packMs = performance.now() - packStart;
console.log(
  `[cook:hello-standard] Packaged ${imageProducts.length} zero-decode bc-page ImageTextureProducts in ${packMs.toFixed(0)} ms.`
);

const releaseSourceHash = hash(
  Buffer.from(
    JSON.stringify({
      specs: ATRIUM_TEXTURED_MATERIAL_SPECS,
      recipes: ATRIUM_GPU_RECIPES,
      bespoke: ATRIUM_BESPOKE_SPECS,
      sourceHashes
    })
  )
);

const compiledRelease = await compileAssetRelease({
  output: cookDir,
  compiled: { packs: [], prototypes: [], modelPlacements: [], jobs: [], sourceTriangles: 0 },
  catalog: {
    input: "examples/modules/hello-standard/atrium-material-recipes.mjs",
    sourceBytes: ATRIUM_BAKE_SIZE * ATRIUM_BAKE_SIZE * 4 * maps.size,
    sourceHash: releaseSourceHash,
    placements: [],
    document: { materials: [] }
  },
  imageProducts,
  materials,
  textureProducts,
  qualityEvaluated: false,
  layout: "locality",
  startupIndex: true
});

const verified = await verifyAssetRelease(cookDir);
const published = await publishScenePackage(cookDir, paths.root, { prune: true });
const totalMs = performance.now() - startedMs;

console.log(
  JSON.stringify(
    {
      scene: "hello-standard",
      format: "bc7-page-zstd",
      releaseId: compiledRelease.root.releaseId,
      blobCount: compiledRelease.root.blobCount,
      verifiedFiles: verified.files.size + 1,
      published,
      gpuBakeMs: Number(gpuBakeMs.toFixed(1)),
      mipBuildMs: Number(mipBuildMs.toFixed(1)),
      gpuBcMs: Number(gpuBcMs.toFixed(1)),
      packMs: Number(packMs.toFixed(1)),
      totalMs: Number(totalMs.toFixed(1))
    },
    null,
    2
  )
);
