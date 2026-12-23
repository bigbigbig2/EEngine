import { NATIVE_COOKER_PATH } from "./native-compiler.mjs";
import { OfflineTextureWorker } from "./offline-texture-worker.mjs";
import { fitAlphaCoverage } from "./offline-alpha-coverage.mjs";
import { writeAssetSizeReport } from "./asset-size-accounting.mjs";
import { readOfflineCatalog } from "./offline-asset-catalog.mjs";
import { OfflineReleaseVerificationSession } from "./offline-release-verifier.mjs";
import { compileOfflineGeometry } from "./compile-offline-geometry.mjs";
import { offlineMaterialInputs } from "./offline-material-usage.mjs";
import { compileAssetRelease } from "./compile-asset-release.mjs";
import { readFile, writeFile, mkdir, rename, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { resolve, relative, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readOfflineSourceImage } from "./offline-source-image.mjs";
import { verifyTestBuild } from "../../tools/test-build.mjs";
import { prepareOfflineImage } from "./offline-image-canonical.mjs";
import { optimizeImage } from "./extreme-web-asset/optimize.mjs";
import { nativeCook } from "./extreme-web-asset/cook.mjs";
import { offlineCookBudget } from "./offline-cook-budget.mjs";
import { avifSpeedForProfile, qualityAnchors } from "./extreme-web-asset/native-profiles.mjs";
import { createOfflineEvaluator } from "./extreme-web-asset/evaluation-host.mjs";
import {
  materialTextureLeaves,
  materialExactAlphaLeaves
} from "../.test-dist/assets/PcMaterialTextures.js";
import { gltfTextureSourceIndex } from "../.test-dist/loaders/gltf/GltfTextureSource.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const self = fileURLToPath(import.meta.url);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const MiB = 1024 * 1024;
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + "\n");
const run = (command, args, onLine = () => {}) =>
  new Promise((accept, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (bytes) => {
      stdout += bytes;
      onLine(bytes.toString());
    });
    child.stderr.on("data", (bytes) => {
      stderr += bytes;
    });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? accept(stdout) : reject(new Error(`${command}: exit ${code}\n${stderr}`))
    );
  });
const log = (value) => console.log(JSON.stringify({ time: new Date().toISOString(), ...value }));

async function textureTask(taskPath) {
  const task = await json(taskPath);
  const started = performance.now();
  const encoded = await readOfflineSourceImage(task.imageSource);
  const sourceReadMs = performance.now() - started;
  const canonicalStarted = performance.now();
  const { inputs, semantic, provided, canonicalToolHash } = await prepareOfflineImage(task, encoded);
  const fitted = task.options.coverageProfile?.method === "nvtt-bilinear-coverage-v1" ? await fitAlphaCoverage(inputs, task.options.coverageProfile) : null;
  const canonicalMs = performance.now() - canonicalStarted;
  const request = {
    semantic,
    quality: task.quality,
    mode: task.virtual ? "virtual" : "resident",
    mips: provided ? "provided" : "runtime",
    inputs,
    addressU: task.options.coverageProfile?.addressU ?? task.options.addressU ?? "clamp-to-edge",
    addressV: task.options.coverageProfile?.addressV ?? task.options.addressV ?? "clamp-to-edge",
    canonicalToolHash,
    ...(task.options.exactAlpha ? { exactCoverage: fitted?.coverage ?? inputs } : {}),
    ...(task.options.coverageProfile ? { coverageProfile: task.options.coverageProfile } : {}),
    ...(task.options.colorEncoding ? { colorEncoding: task.options.colorEncoding } : {}),
    channelMask: task.options.channelMask,
    cellSize: 512
  };
  const fixed = task.cookMode === "fixed";
  const evaluator = fixed
    ? null
    : await createOfflineEvaluator({
        moduleInventory: process.env.EENGINE_IMAGE_MODULE_INVENTORY
          ? await json(resolve(process.env.EENGINE_IMAGE_MODULE_INVENTORY))
          : null
      });
  let result;
  const encodeStarted = performance.now();
  try {
    result = fixed
      ? await nativeCook(request, dirname(task.output), undefined, {
          bcThreads: task.bcThreads,
          profile: task.profile ?? "ship",
          ...(task.virtualCodec ? { virtualCodec: task.virtualCodec } : {})
        })
      : await optimizeImage(request, dirname(task.output), evaluator, {
          trace: task.trace ?? null,
          execution: {
            bcThreads: task.bcThreads,
            profile: task.profile ?? "ship",
            ...(task.virtualCodec ? { virtualCodec: task.virtualCodec } : {})
          },
          onCandidate: (value) => log({ phase: "candidate", image: task.imageIndex, ...value })
        });
  } finally {
    await evaluator?.close();
  }
  const identity = hash(result.bytes);
  const receipt = {
    imageIndex: task.imageIndex,
    encodedHash: hash(encoded),
    identity,
    directory: result.directory,
    byteLength: result.bytes.length,
    payloadBytes: result.directory.items.reduce((sum, item) => sum + item.bytes, 0),
    sourceReadMs,
    canonicalMs,
    encodeMs: performance.now() - encodeStarted,
    wallMs: performance.now() - started,
    ...(fitted ? { coverage: { action: fitted.action, profile: task.options.coverageProfile, mips: fitted.reports } } : {}),
    ...(fixed
      ? {
          cookMode: "fixed",
          profile: task.profile ?? "ship",
          candidate: {
            quality: qualityAnchors[task.quality],
            speed: avifSpeedForProfile(task.profile ?? "ship"),
            cellSize: request.cellSize
          },
          qualityEvaluated: false,
          commands: "commands.json",
          commandsHash: hash(await readFile(join(dirname(task.output), "commands.json")))
        }
      : {
          searchIdentity: result.report.identity,
          searchReport: result.reportName,
          searchReportHash: hash(await readFile(join(dirname(task.output), result.reportName)))
        })
  };
  // Scene manifests reference immutable product directories. The local search
  // checkpoint may change during a recook without invalidating a live scene.
  const directoryName = `directory-${identity}.json`;
  await writeFile(join(dirname(task.output), directoryName), result.bytes);
  await writeJson(task.output + ".receipt.json", receipt);
  log({ phase: "image", image: task.imageIndex, bytes: result.bytes.length });
}

export async function cookOfflineScene(options) {
  const input = resolve(options.input), output = resolve(options.output);
  const { workers = 4, tiled = false, virtualMaterials = null, publishOnly = false, cookMode = "search",
    profile = "ship", virtualCodec, startupIndex = false, signal, catalog: borrowedCatalog, ...geometryBudgets } = options;
  const virtualMaterialSet = virtualMaterials ? new Set(virtualMaterials) : null;
  if (!["fixed", "search"].includes(cookMode)) throw new Error("Offline image Cook mode must be fixed or search");
  if (!["dev", "ship"].includes(profile)) throw new Error("Offline cook profile must be dev or ship");
  signal?.throwIfAborted();
  await verifyTestBuild(root);
  const started = performance.now();
  const budget = offlineCookBudget(workers);
  await mkdir(output, { recursive: true });
  const catalog = borrowedCatalog ?? await readOfflineCatalog(input, options);
  const verificationSession = new OfflineReleaseVerificationSession(options.cooker);
  try {
  const document = catalog.document;
  const sourceBytes = catalog.sourceBytes;
  const selected = {
    sceneIndex: catalog.scene,
    meshes: [...new Set(catalog.tasks.map((task) => task.mesh))]
  };
  const sourceHash = catalog.sourceHash;
  log({ phase: "catalog", sourceBytes, sourceHash });

  const sourceImages = document.images ?? [];
  const sourceTextures = document.textures ?? [];
  const materialInputs = offlineMaterialInputs(document);
  const { sourceMaterials, textures, materials } = materialInputs;
  const sourceSamplers = document.samplers ?? [];
  // The standard appearance graph always exposes an alpha output, so a readMask
  // bit alone does not mean the material needs exact coverage. Only masked
  // coverage consumes it; opaque/transparent materials would otherwise ship a
  // constant opaque R8 plane and full provided color mips.
  const textureIndices = materialInputs.textureIndices;
  const tasks = new Map();
  const demandTraces = process.env.EENGINE_IMAGE_DEMAND_TRACES
    ? await json(resolve(process.env.EENGINE_IMAGE_DEMAND_TRACES))
    : {};
  const activeMaterials = new Set(catalog.tasks.map((task) => task.material));
  // Pre-hash every referenced source image before building the task DAG so
  // duplicate embedded images converge to one unique task (eliminating worker
  // races and redundant PNG decode/mip resampling).
  const referencedImageIndices = new Set();
  for (let index = 0; index < materials.length; index++) {
    if (!activeMaterials.has(index)) continue;
    const live = new Set(materialTextureLeaves(materials[index]));
    for (const sourceBinding of materialInputs.textureBindings[index]) {
      if (!sourceBinding.texture || !live.has(sourceBinding.texture)) continue;
      const textureIndex = textureIndices.get(sourceBinding.texture);
      const imageIndex = gltfTextureSourceIndex(document.textures[textureIndex], sourceImages.length);
      referencedImageIndices.add(imageIndex);
    }
  }
  const sourceImageHashes = new Map();
  for (const imageIndex of referencedImageIndices) {
    const imageSource = catalog.imageSources[imageIndex];
    if (!imageSource) throw new Error("Texture references a missing source image");
    sourceImageHashes.set(imageIndex, hash(await readOfflineSourceImage(imageSource)));
  }

  const bindings = materials.map((material, index) => {
    if (!activeMaterials.has(index)) return {};
    const result = {};
    const live = new Set(materialTextureLeaves(material));
    const exact = new Set(materialExactAlphaLeaves(material));
    for (const sourceBinding of materialInputs.textureBindings[index]) {
      const { key: property, texture, semantic } = sourceBinding;
      if (!texture || !live.has(texture)) continue;
      const textureIndex = textureIndices.get(texture);
      const imageIndex = gltfTextureSourceIndex(document.textures[textureIndex], sourceImages.length);
      const imageSource = catalog.imageSources[imageIndex];
      if (!imageSource) throw new Error("Texture references a missing source image");
      if (document.textures[textureIndex].extensions?.KHR_texture_basisu && imageSource.mimeType !== "image/ktx2")
        throw new Error("KHR_texture_basisu source must use image/ktx2");

      const options = {
        semantic,
        channelMask: materialInputs.usages[index].textures
          .filter((usage) => usage.texture === textureIndex)
          .reduce((mask, usage) => mask | usage.channelMask, 0),
        exactAlpha: exact.has(texture),
        addressU: ["clamp-to-edge", "repeat", "mirror-repeat"][texture.wrapS],
        addressV: ["clamp-to-edge", "repeat", "mirror-repeat"][texture.wrapT]
      };
      const forceVirtual =
        virtualMaterialSet !== null &&
        virtualMaterialSet.has(sourceMaterials[index]?.name ?? "") &&
        property === "texture_albedo";
      const virtual = (tiled || forceVirtual) && !sourceBinding.residentPrimary;
      const preserveFlag = sourceMaterials[index].extras?.eengineFoliage?.preserveCoverage;
      const autoMaskCoverage =
        preserveFlag !== false &&
        material.transparency_mode === 1 &&
        material.diffuse_color.a === 1 &&
        material.alpha_cutoff > 0 &&
        material.alpha_cutoff <= 1 &&
        material.appearance_definition == null;
      if (exact.has(texture) && property === "texture_albedo" &&
          (preserveFlag === true || autoMaskCoverage)) {
        if (material.diffuse_color.a !== 1) throw new Error("Foliage coverage requires alpha factor one");
        const finalFoliage = materialInputs.foliageProfiles[index];
        options.coverageProfile = finalFoliage
          ? { method: "mean-alpha-v1", alphaFactor: 1, addressU: options.addressU, addressV: options.addressV }
          : { method: "nvtt-bilinear-coverage-v1", cutoff: material.alpha_cutoff,
              alphaFactor: 1, addressU: options.addressU, addressV: options.addressV };
        if (finalFoliage) options.colorEncoding = "premultiplied-linear-v1";
      }
      const encodedHash = sourceImageHashes.get(imageIndex);
      const key = hash(
        JSON.stringify([
          encodedHash,
          { semantic: options.semantic, exactAlpha: options.exactAlpha, channelMask: options.channelMask,
            virtual,
            ...(virtual ? { addressU: options.addressU, addressV: options.addressV } : {}),
            ...(options.coverageProfile ? { coverageProfile: options.coverageProfile } : {}),
            ...(options.colorEncoding ? { colorEncoding: options.colorEncoding } : {}) }
        ])
      );
      const uri = `textures/${key}/directory.json`;
      if (!tasks.has(key)) {
        tasks.set(key, {
          imageSource,
          imageIndex,
          encodedHash,
          mimeType: imageSource.mimeType,
          options,
          output: join(output, uri),
          // RGB dependencies of coverage/UV require the primary plane;
          // alpha-only dependencies continue to use the exact resident R8.
          virtual,
          quality: process.env.EENGINE_IMAGE_QUALITY ?? "high",
          cookMode,
          profile,
          ...(virtualCodec ? { virtualCodec } : {}),
          bcThreads: budget.bcThreads,
          trace: demandTraces[key] ?? null
        });
      }
      result[property] = { textureIndex, uri, decode: sourceBinding.decode };
    }
    return result;
  });
  const cookedImages = new Set([...tasks.values()].map((task) => task.imageIndex));
  // Canonical glTF alpha uses its exact R8 plane. Custom graphs must supply their
  // actual coverage closure to ImageTextureCook, rather than infer it from names.
  await mkdir(join(output, "textures"), { recursive: true });

  const geometryReceipt = await compileOfflineGeometry({
    input,
    output,
    catalog,
    materialInputs,
    ...geometryBudgets,
    signal
  });
  log({ phase: "geometry", state: "ready", jobs: geometryReceipt.jobs.length });
  const list = [...tasks.entries()];
  let next = 0,
    completed = 0;
  log({ phase: "textures", state: "cooking", tasks: list.length, sourceImages: cookedImages.size, workers, budget });
  let textureFailure;
  if (!publishOnly) {
    const outcomes = await Promise.allSettled(
      Array.from({ length: workers }, async (_, slot) => {
        const worker = new OfflineTextureWorker(self);
        try {
          const scratch = join(output, ".scratch", String(process.pid), String(slot));
          await mkdir(scratch, { recursive: true });
          while (!textureFailure && next < list.length) {
            signal?.throwIfAborted();
            const [key, task] = list[next++];
            const path = join(scratch, "task.json");
            await mkdir(dirname(task.output), { recursive: true });
            await writeJson(path, task);
            try {
              await worker.run(path);
              signal?.throwIfAborted();
            } catch (error) {
              textureFailure ??= error;
              return;
            }
            completed++;
            const receipt = await json(task.output + ".receipt.json");
            log({
              phase: "textures",
              completed,
              total: list.length,
              key,
              image: task.imageIndex,
              encodeMs: receipt.encodeMs,
              wallMs: receipt.wallMs
            });
            await writeJson(join(output, "cook-progress.json"), {
              phase: "textures",
              completed,
              total: list.length,
              elapsedMs: performance.now() - started
            });
          }
        } finally {
          await worker.close();
        }
      })
    );
    // Drain every admitted worker before the task closes its immutable source
    // lease. An aborted/failed sibling cannot leave another worker reading a
    // source that has already become writable again.
    for (const outcome of outcomes)
      if (outcome.status === "rejected") textureFailure ??= outcome.reason;
  }
  if (textureFailure) throw textureFailure;
  signal?.throwIfAborted();
  const receipts = await Promise.all([...tasks.values()].map((task) => json(task.output + ".receipt.json")));
  for (let index = 0; index < list.length; index++) {
    const task = list[index][1],
      receipt = receipts[index];
    if (
      receipt.encodedHash !== hash(await readOfflineSourceImage(task.imageSource)) ||
      receipt.directory.quality !== task.quality ||
      receipt.directory.planes[0].mode !== (task.virtual ? "virtual" : "resident")
    ) {
      throw new Error("Completed image checkpoint differs from the requested source/profile");
    }
    if (cookMode === "fixed") {
      const expectedSpeed = avifSpeedForProfile(task.profile ?? "ship");
      if (
        receipt.cookMode !== "fixed" ||
        receipt.qualityEvaluated !== false ||
        receipt.candidate.quality !== qualityAnchors[task.quality] ||
        receipt.candidate.speed !== expectedSpeed ||
        hash(await readFile(join(dirname(task.output), receipt.commands))) !== receipt.commandsHash
      ) {
        throw new Error("Fixed cook checkpoint differs from its actual encoder receipt");
      }
      continue;
    }
    const reportBytes = await readFile(join(dirname(task.output), receipt.searchReport));
    const report = JSON.parse(reportBytes);
    if (
      hash(reportBytes) !== receipt.searchReportHash ||
      report.identity !== receipt.searchIdentity ||
      report.report.rows.length !== (tiled ? 60 : 20) ||
      !report.report.selected.accepted ||
      !report.report.selected.evaluation.hardSemantics ||
      report.report.selected.evaluation.inputHash !== receipt.identity
    ) {
      throw new Error("Completed image checkpoint lacks the complete qualified search");
    }
  }
  const triangles = selected.meshes
    .map((index) => document.meshes[index])
    .reduce(
      (sum, mesh) =>
        sum +
        mesh.primitives.reduce(
          (n, p) => n + document.accessors[p.indices ?? p.attributes.POSITION].count / 3,
          0
        ),
      0
    );
  const productUris = receipts.map(
    (receipt, index) => `textures/${list[index][0]}/directory-${receipt.identity}.json`
  );
  const receiptUris = await Promise.all(
    receipts.map(async (receipt, index) => {
      const bytes = JSON.stringify(receipt, null, 2) + "\n";
      const uri = `textures/${list[index][0]}/receipt-${hash(bytes)}.json`;
      await writeFile(join(output, uri), bytes);
      // Revalidate every completed checkpoint before publishing the scene root.
      const directory = await readFile(join(output, `textures/${list[index][0]}/directory.json`));
      if (hash(directory) !== receipt.identity)
        throw new Error("Completed image directory changed before scene publication");
      await writeFile(join(output, productUris[index]), directory);
      return uri;
    })
  );
  const result = {
    schema: "eengine-offline-cook-receipt-v1",
    source: {
      path: input,
      bytes: sourceBytes,
      rootBytes: catalog.rootBytes,
      snapshot: catalog.sourceSnapshot,
      sha256: sourceHash,
      triangles,
      scene: selected.sceneIndex,
      meshes: selected.meshes.length,
      primitives: selected.meshes.reduce((sum, index) => sum + document.meshes[index].primitives.length, 0),
      materials: document.materials?.length ?? 0,
      textures: sourceTextures.length,
      images: sourceImages.length,
      cookedImages: cookedImages.size
    },
    products: receipts.map((receipt, index) => ({
      uri: productUris[index],
      identity: receipt.identity,
      byteLength: receipt.byteLength,
      receipt: receiptUris[index],
      ...(cookMode === "fixed"
        ? {}
        : {
            searchReport: `textures/${list[index][0]}/${receipt.searchReport}`,
            searchReportHash: receipt.searchReportHash
          })
    })),
    evidence: {
      cookMode,
      qualityEvaluated: cookMode === "search",
      products: receipts.length,
      directoryBytes: receipts.reduce((sum, value) => sum + value.byteLength, 0),
      payloadBytes: receipts.reduce((sum, value) => sum + value.payloadBytes, 0),
      imageCodec: tiled
        ? `super-tile-avif-10bit-444-${process.env.EENGINE_IMAGE_QUALITY ?? "high"}-${profile}`
        : `native-avif-10bit-444-${process.env.EENGINE_IMAGE_QUALITY ?? "high"}-${profile}`,
      runtimeTextureEncoding: "MIT DirectXTex BC7 / Betsy BC5/BC4 GPU runtime transcoding, exact R8",
      runtimeMipGeneration: "GPU for runtime profile, canonical provided otherwise",
      wallMs: performance.now() - started
    }
  };
  const pendingManifest = join(output, `cook-receipt.json.${process.pid}.partial`);
  await catalog.assertSnapshot();
  await writeJson(pendingManifest, result);
  await rename(pendingManifest, join(output, "cook-receipt.json"));
  const textureProducts = new Map();
  for (let materialIndex = 0; materialIndex < bindings.length; materialIndex++) {
    for (const [property, binding] of Object.entries(bindings[materialIndex])) {
      const index = list.findIndex(
        ([, task]) => relative(output, task.output).replaceAll("\\", "/") === binding.uri
      );
      const texture = materialInputs.textureBindings[materialIndex].find((source) => source.key === property).texture;
      let images = textureProducts.get(texture);
      if (!images) textureProducts.set(texture, (images = new Map()));
      const decode = binding.decode;
      const existing = images.get(decode);
      if (existing && existing !== receipts[index].identity)
        throw new Error("Same source/decode requires an explicit union image profile");
      images.set(decode, receipts[index].identity);
    }
  }
  const release = await compileAssetRelease({
    verificationSession,
    signal,
    cas: options.cas,
    lodCas: options.lodCas,
    layout: options.layout,
    startupIndex,
    spatialCellSize: options.spatialCellSize,
    publicationConcurrency: options.publicationConcurrency,
    onProgress: options.onProgress,
    output,
    compiled: geometryReceipt,
    catalog,
    materials,
    textureProducts,
    imageProducts: receipts.map((receipt, index) => ({
      identity: receipt.identity,
      path: join(output, productUris[index]),
      directory: dirname(list[index][1].output)
    })),
    qualityEvaluated: cookMode === "search",
    trace: process.env.EENGINE_ASSET_TRACE ? await json(resolve(process.env.EENGINE_ASSET_TRACE)) : []
  });
  log({
    phase: "release",
    releaseId: release.root.releaseId,
    blobs: release.rows.length,
    shards: release.shards.length
  });
  const size = await writeAssetSizeReport(output, { producerEvidence: geometryReceipt, verificationSession, signal });
  log({
    phase: "complete",
    output,
    ...result.evidence,
    wallMs: performance.now() - started,
    sizeAccounting: size.TOTAL
  });
  } finally {
    await verificationSession.close();
    if (!borrowedCatalog) await catalog.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
try {
  if (process.argv[2] === "--vegetation") {
    // M2-1b: vegetation stage A + OEGPACK 7 species / cell packs, folded into this entry point.
    //   cook-offline-scene.mjs --vegetation <scene.gltf> <manifest-dir> <cardify-dir> <coverage-dir> <out-dir>
    //     [--pack <pack-dir>] [--assemblies a,b|none] [--layout <layout-dir> [--patch-every N]] [--threads N]
    const [gltfArg, manifestArg, cardifyArg, coverageArg, outArg, ...rest] = process.argv.slice(3);
    if (!outArg) throw new Error("usage: cook-offline-scene.mjs --vegetation <scene.gltf> <manifest-dir> <cardify-dir> <coverage-dir> <out-dir> [--pack <dir>] [--assemblies a,b] [--layout <dir> [--patch-every N]] [--threads N]");
    const option = (name) => {
      const i = rest.indexOf(name);
      if (i < 0) return undefined;
      if (!rest[i + 1] || rest[i + 1].startsWith("--")) throw new Error(`${name} requires a value`);
      return rest[i + 1];
    };
    const { assemblyStageA } = await import("./vegetation/assembly-stage-a.mjs");
    const threads = Number(option("--threads") ?? 8), patchEvery = Number(option("--patch-every") ?? 1);
    if (!Number.isSafeInteger(threads) || threads < 1) throw new Error("--threads must be a positive integer");
    if (!Number.isSafeInteger(patchEvery) || patchEvery < 1) throw new Error("--patch-every must be a positive integer");
    const { summary } = await assemblyStageA(resolve(gltfArg), resolve(manifestArg), resolve(cardifyArg), resolve(coverageArg), resolve(outArg), {
      assemblies: option("--assemblies") ? new Set(option("--assemblies").split(",")) : null,
      threads, patchEvery,
      layoutDir: option("--layout") ? resolve(option("--layout")) : null,
      packDir: option("--pack") ? resolve(option("--pack")) : null
    });
    console.log(JSON.stringify(summary));
  } else if (process.argv[2] === "--texture-worker") {
    let busy = false;
    process.on("message", async (message) => {
      if (busy) throw new Error("Texture worker accepts one image at a time");
      busy = true;
      try {
        await textureTask(resolve(message.path));
        process.send({ ok: true });
      } catch (error) {
        process.send({ ok: false, message: error.message, stack: error.stack });
      } finally {
        busy = false;
      }
    });
  } else {
    const input = resolve(
      process.argv[2] ?? resolve(root, ".local/models/BistroExterior_static_fixed_occlusion.glb")
    );
    const output = resolve(process.argv[3] ?? resolve(root, ".local/assets/bistro/.cook"));
    const workers = Number(process.argv[4] ?? 4);
    const optionValue = (name) => {
      const index = process.argv.indexOf(name);
      if (index < 0) return undefined;
      const value = process.argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
      return Number(value);
    };
    const memoryMiB = optionValue("--memory-mib");
    const systemReserveMiB = optionValue("--system-reserve-mib");
    const geometryConcurrency = optionValue("--geometry-concurrency");
    for (const [name, value] of [
      ["--memory-mib", memoryMiB],
      ["--system-reserve-mib", systemReserveMiB],
      ["--geometry-concurrency", geometryConcurrency]
    ]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
        throw new Error(`${name} must be a positive integer`);
      }
    }
    const geometryBudgets =
      memoryMiB === undefined && systemReserveMiB === undefined && geometryConcurrency === undefined
        ? {}
        : {
            ...(memoryMiB === undefined
              ? {}
              : {
                  memoryLimit: memoryMiB * 1024 ** 2,
                  assemblyMemoryBudget: memoryMiB * 1024 ** 2
                }),
            ...(systemReserveMiB === undefined
              ? {}
              : { systemReserveBytes: systemReserveMiB * 1024 ** 2 }),
            ...(geometryConcurrency === undefined
              ? {}
              : {
                  prepareConcurrency: geometryConcurrency,
                  assemblyConcurrency: geometryConcurrency,
                  compressionConcurrency: geometryConcurrency
                })
          };
    const stringOption = (name) => {
      const index = process.argv.indexOf(name);
      if (index < 0) return undefined;
      const value = process.argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
      return value;
    };
    const profile = stringOption("--profile") ?? "ship";
    const virtualCodec = stringOption("--virtual-codec");
    const layout = stringOption("--layout");
    const startupIndex = process.argv.includes("--startup-index");
    if (!Number.isInteger(workers) || workers < 1 || workers > 8) throw new Error("Workers must be 1..8");
    const abort = new AbortController();
    process.once("SIGINT", () => abort.abort());
    process.once("SIGTERM", () => abort.abort());
    await cookOfflineScene({ input, output, workers,
      tiled: process.argv.includes("--vt"), publishOnly: process.argv.includes("--publish-only"),
      cookMode: process.argv.includes("--fixed") ? "fixed" : "search", profile,
      ...(virtualCodec ? { virtualCodec } : {}),
      ...(layout ? { layout } : {}), startupIndex,
      signal: abort.signal,
      ...geometryBudgets });
  }
} catch (error) {
  console.error(error.stack ?? error);
  process.exitCode = 1;
}
}
