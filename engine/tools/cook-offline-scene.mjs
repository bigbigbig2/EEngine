import { NATIVE_COOKER_PATH } from "./native-compiler.mjs";
import { OfflineTextureWorker } from "./offline-texture-worker.mjs";
import { fitAlphaCoverage } from "./offline-alpha-coverage.mjs";
import { writeAssetSizeReport } from "./asset-size-accounting.mjs";
import { readOfflineCatalog } from "./offline-asset-catalog.mjs";
import { OfflineReleaseVerificationSession } from "./offline-release-verifier.mjs";
import { compileOfflineGeometry } from "./compile-offline-geometry.mjs";
import { offlineMaterialInputs } from "./offline-material-usage.mjs";
import { compileAssetRelease } from "./compile-asset-release.mjs";
import { open, readFile, writeFile, mkdir, rename, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { resolve, relative, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyTestBuild } from "../../tools/test-build.mjs";
import { prepareOfflineImage } from "./offline-image-canonical.mjs";
import { optimizeImage } from "./extreme-web-asset/optimize.mjs";
import { nativeCook } from "./extreme-web-asset/cook.mjs";
import { offlineCookBudget } from "./offline-cook-budget.mjs";
import { bcPageAnchors, qualityAnchors } from "./extreme-web-asset/native-profiles.mjs";
import { createOfflineEvaluator } from "./extreme-web-asset/evaluation-host.mjs";
import {
  MATERIAL_TEXTURE_PROPERTIES,
  materialTextureSemantic,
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

async function range(path, offset, length) {
  const file = await open(path, "r");
  try {
    const bytes = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const result = await file.read(bytes, read, length - read, offset + read);
      if (!result.bytesRead) throw new Error("Unexpected GLB EOF");
      read += result.bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

async function textureTask(taskPath) {
  const task = await json(taskPath);
  const started = performance.now();
  const encoded = await range(task.source, task.offset, task.length);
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
      ? await nativeCook(request, dirname(task.output), undefined, { bcThreads: task.bcThreads })
      : await optimizeImage(request, dirname(task.output), evaluator, {
          trace: task.trace ?? null,
          execution: { bcThreads: task.bcThreads },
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
          candidate: task.virtual
            ? bcPageAnchors[task.quality]
            : { quality: qualityAnchors[task.quality], speed: 4, cellSize: request.cellSize },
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

async function cookScene(
  input,
  output,
  workers,
  tiled = false,
  publishOnly = false,
  cookMode = "search",
  geometryBudgets = {}
) {
  await verifyTestBuild(root);
  const started = performance.now();
  const budget = offlineCookBudget(workers);
  await mkdir(output, { recursive: true });
  const header = await range(input, 0, 20);
  if (
    header.readUInt32LE(0) !== 0x46546c67 ||
    header.readUInt32LE(4) !== 2 ||
    header.readUInt32LE(16) !== 0x4e4f534a
  ) {
    throw new Error("Expected GLB2 JSON chunk");
  }
  const sourceBytes = header.readUInt32LE(8);
  const jsonLength = header.readUInt32LE(12);
  const catalog = await readOfflineCatalog(input);
  const verificationSession = new OfflineReleaseVerificationSession();
  try {
  const document = catalog.document;
  if (header.readUInt32LE(8) !== catalog.sourceBytes)
    throw new Error("Source changed before catalog admission");
  const selected = {
    sceneIndex: catalog.scene,
    meshes: [...new Set(catalog.tasks.map((task) => task.mesh))]
  };
  const binHeader = await range(input, 20 + jsonLength, 8);
  if (binHeader.readUInt32LE(4) !== 0x004e4942 || document.buffers?.length !== 1)
    throw new Error("Expected one embedded GLB buffer");
  const binOffset = 28 + jsonLength;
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
  const bindings = materials.map((material, index) => {
    if (!activeMaterials.has(index)) return {};
    const result = {};
    const live = new Set(materialTextureLeaves(material));
    const exact = new Set(materialExactAlphaLeaves(material));
    for (const property of MATERIAL_TEXTURE_PROPERTIES) {
      const texture = material[property];
      if (!texture || !live.has(texture)) continue;
      const textureIndex = textureIndices.get(texture);
      const imageIndex = gltfTextureSourceIndex(document.textures[textureIndex], sourceImages.length);
      const image = document.images[imageIndex];
      if (document.textures[textureIndex].extensions?.KHR_texture_basisu && image.mimeType !== "image/ktx2")
        throw new Error("KHR_texture_basisu source must use image/ktx2");
      if (!["image/png", "image/jpeg", "image/webp", "image/ktx2"].includes(image.mimeType))
        throw new Error(`Unsupported offline image decoder: ${image.mimeType}`);
      if (image.bufferView === undefined) throw new Error("Expected embedded image");
      const view = document.bufferViews[image.bufferView];
      const semantic = materialTextureSemantic(property);

      const options = {
        semantic,
        channelMask: materialInputs.usages[index].textures
          .filter((usage) => usage.texture === textureIndex)
          .reduce((mask, usage) => mask | usage.channelMask, 0),
        exactAlpha: exact.has(texture),
        addressU: ["clamp-to-edge", "repeat", "mirror-repeat"][texture.wrapS],
        addressV: ["clamp-to-edge", "repeat", "mirror-repeat"][texture.wrapT]
      };
      if (exact.has(texture) && property === "texture_albedo" &&
          sourceMaterials[index].extras?.eengineFoliage?.preserveCoverage === true) {
        if (material.diffuse_color.a !== 1) throw new Error("Foliage coverage requires alpha factor one");
        const finalFoliage = materialInputs.foliageProfiles[index];
        options.coverageProfile = finalFoliage
          ? { method: "mean-alpha-v1", alphaFactor: 1, addressU: options.addressU, addressV: options.addressV }
          : { method: "nvtt-bilinear-coverage-v1", cutoff: material.alpha_cutoff,
              alphaFactor: 1, addressU: options.addressU, addressV: options.addressV };
        if (finalFoliage) options.colorEncoding = "premultiplied-linear-v1";
      }
      const key = hash(
        JSON.stringify([
          imageIndex,
          { semantic: options.semantic, exactAlpha: options.exactAlpha, channelMask: options.channelMask,
            ...(tiled ? { addressU: options.addressU, addressV: options.addressV } : {}),
            ...(options.coverageProfile ? { coverageProfile: options.coverageProfile } : {}),
            ...(options.colorEncoding ? { colorEncoding: options.colorEncoding } : {}) }
        ])
      );
      const uri = `textures/${key}/directory.json`;
      if (!tasks.has(key)) {
        tasks.set(key, {
          source: input,
          offset: binOffset + (view.byteOffset ?? 0),
          length: view.byteLength,
          imageIndex,
          mimeType: image.mimeType,
          options,
          output: join(output, uri),
          // The canonical glTF graph reads alpha independently: RGB may be
          // virtual while its exact alpha plane remains fully resident.
          virtual: tiled,
          quality: process.env.EENGINE_IMAGE_QUALITY ?? "high",
          cookMode,
          bcThreads: budget.bcThreads,
          trace: demandTraces[key] ?? null
        });
      }
      result[property] = { textureIndex, uri };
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
    ...geometryBudgets
  });
  log({ phase: "geometry", state: "ready", jobs: geometryReceipt.jobs.length });
  const list = [...tasks.entries()];
  let next = 0,
    completed = 0;
  log({ phase: "textures", state: "cooking", tasks: list.length, sourceImages: cookedImages.size, workers, budget });
  let textureFailure;
  if (!publishOnly)
    await Promise.all(
      Array.from({ length: workers }, async (_, slot) => {
        const worker = new OfflineTextureWorker(self);
        try {
          const scratch = join(output, ".scratch", String(process.pid), String(slot));
          await mkdir(scratch, { recursive: true });
          while (!textureFailure && next < list.length) {
            const [key, task] = list[next++];
            const path = join(scratch, "task.json");
            await mkdir(dirname(task.output), { recursive: true });
            await writeJson(path, task);
            try {
              await worker.run(path);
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
  if (textureFailure) throw textureFailure;
  const receipts = await Promise.all([...tasks.values()].map((task) => json(task.output + ".receipt.json")));
  for (let index = 0; index < list.length; index++) {
    const task = list[index][1],
      receipt = receipts[index];
    if (
      receipt.encodedHash !== hash(await range(input, task.offset, task.length)) ||
      receipt.directory.quality !== task.quality ||
      receipt.directory.planes[0].mode !== (task.virtual ? "virtual" : "resident")
    ) {
      throw new Error("Completed image checkpoint differs from the requested source/profile");
    }
    if (cookMode === "fixed") {
      const bcAnchor = bcPageAnchors[task.quality];
      if (
        receipt.cookMode !== "fixed" ||
        receipt.qualityEvaluated !== false ||
        (task.virtual
          ? receipt.candidate.uber !== bcAnchor.uber ||
            receipt.candidate.lambda !== bcAnchor.lambda ||
            receipt.candidate.lookbackBytes !== bcAnchor.lookbackBytes
          : receipt.candidate.quality !== qualityAnchors[task.quality] ||
            receipt.candidate.speed !== 4) ||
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
        ? `native-rdo-bc-zstd-${process.env.EENGINE_IMAGE_QUALITY ?? "high"}`
        : `native-avif-10bit-444-${process.env.EENGINE_IMAGE_QUALITY ?? "high"}`,
      runtimeTextureEncoding: tiled
        ? "Offline BC7/BC5/BC4/R8 pages + Zstd (no runtime VT Spark)"
        : "Spark BC7/BC5/BC4, exact R8",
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
      const texture = materials[materialIndex][property];
      let images = textureProducts.get(texture);
      if (!images) textureProducts.set(texture, (images = new Map()));
      const decode =
        property === "texture_albedo" ||
        property === "texture_specular_color" ||
        property === "texture_emissive"
          ? "srgb-rgb"
          : property === "texture_specular"
            ? "linear-alpha"
            : "linear-rgb";
      const existing = images.get(decode);
      if (existing && existing !== receipts[index].identity)
        throw new Error("Same source/decode requires an explicit union image profile");
      images.set(decode, receipts[index].identity);
    }
  }
  const release = await compileAssetRelease({
    verificationSession,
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
  const size = await writeAssetSizeReport(output, { producerEvidence: geometryReceipt, verificationSession });
  log({
    phase: "complete",
    output,
    ...result.evidence,
    wallMs: performance.now() - started,
    sizeAccounting: size.TOTAL
  });
  } finally {
    await verificationSession.close();
    await catalog.close();
  }
}

try {
  if (process.argv[2] === "--texture-worker") {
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
    if (!Number.isInteger(workers) || workers < 1 || workers > 8) throw new Error("Workers must be 1..8");
    await cookScene(
      input,
      output,
      workers,
      process.argv.includes("--vt"),
      process.argv.includes("--publish-only"),
      process.argv.includes("--fixed") ? "fixed" : "search",
      geometryBudgets
    );
  }
} catch (error) {
  console.error(error.stack ?? error);
  process.exitCode = 1;
}
