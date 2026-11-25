import { mkdir, readFile, writeFile, rename, stat, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readOfflineCatalog } from "./offline-asset-catalog.mjs";
import { compileOfflineGeometry, prepareOfflineGeometry, offlineLodStoreRoot } from "./compile-offline-geometry.mjs";
import { readAssembledOfflineGeometry } from "./offline-assembled-geometry.mjs";
import { canonicalJson, hashFile } from "./asset-compiler-store.mjs";
import { writeAssetSizeReport } from "./asset-size-accounting.mjs";
import { compileAssetRelease } from "./compile-asset-release.mjs";
import { OfflineReleaseVerificationSession } from "./offline-release-verifier.mjs";
import { NATIVE_COOKER_PATH } from "./native-compiler.mjs";
import { cookOfflineScene } from "./cook-offline-scene.mjs";

const GiB = 1024 ** 3;
async function atomicJson(path, value) {
  const temporary = `${path}.${process.pid}.partial`;
  await writeFile(temporary, canonicalJson(value) + "\n");
  await rename(temporary, path);
}

export async function cookRangeScene(options) {
  // discardLodDomains removes the separate LOD store after a complete cook:
  // the next cook re-imports and rebuilds every LOD domain, and publication
  // resume is no longer possible. It never touches a shared cas.
  if (options.discardLodDomains && (!options.lodCas || offlineLodStoreRoot(options) === resolve(options.cas ?? offlineLodStoreRoot({}))))
    throw new Error("discardLodDomains requires a separate lodCas directory");
  if (options.checkpoint && options.prepareCheckpoint)
    throw new Error("Choose checkpoint assembly or preparation, not both");
  if (options.resumePublication && (options.checkpoint || options.prepareCheckpoint || options.mesh !== undefined))
    throw new Error("Publication resume requires the complete already assembled scene, without a checkpoint/mesh override");
  const input = resolve(options.input),
    output = resolve(options.output);
  await mkdir(output, { recursive: true });
  const started = performance.now();
  const catalog = await readOfflineCatalog(input, options);
  const stages = { catalogMs: performance.now() - started };
  const verificationSession = new OfflineReleaseVerificationSession(options.cooker);
  try {
    if ((catalog.document.images?.length ?? 0) || (catalog.document.textures?.length ?? 0)) {
      if (options.checkpoint || options.prepareCheckpoint || options.resumePublication || options.mesh !== undefined)
        throw new Error("Textured source requires complete scene Image/Geometry publication; geometry-only checkpoint/mesh selection is not valid");
      return await cookOfflineScene({ ...options, input, output, catalog });
    }
    let mesh = options.mesh;
    const meshes = [...new Set(catalog.tasks.map((task) => task.mesh))];
    if (mesh === "largest") {
      mesh = meshes.reduce((largest, current) => {
        const count = (index) =>
          catalog.tasks.filter((task) => task.mesh === index).reduce((sum, task) => sum + task.triangles, 0);
        return count(current) > count(largest) ? current : largest;
      });
    } else if (mesh !== undefined) mesh = Number(mesh);
    if (mesh !== undefined && (!Number.isSafeInteger(mesh) || !meshes.includes(mesh)))
      throw new Error("Invalid mesh selection");
    if (options.prepareCheckpoint) {
      const checkpoint = await prepareOfflineGeometry({ ...options, input, output, catalog, mesh });
      const path = resolve(options.prepareCheckpoint);
      await atomicJson(path, checkpoint);
      return {
        phase: "prepared",
        checkpoint: path,
        tasks: checkpoint.tasks.length,
        checkpointHash: checkpoint.checkpointHash
      };
    }
    let stageStarted = performance.now();
    const compiled = options.resumePublication
      ? await readAssembledOfflineGeometry({
          ...options, output, catalog, cookerHash: await hashFile(options.cooker ?? NATIVE_COOKER_PATH, options.signal)
        })
      : await compileOfflineGeometry({ ...options, input, output, catalog, mesh });
    stages.geometryPipelineMs = performance.now() - stageStarted;
    const tasks = catalog.tasks.filter((task) => mesh === undefined || task.mesh === mesh);
    const source = {
      path: input,
      bytes: catalog.sourceBytes,
      sha256: catalog.sourceHash,
      scene: catalog.scene,
      triangles: compiled.sourceTriangles,
      meshes: new Set(tasks.map((task) => task.mesh)).size,
      primitives: tasks.length,
      materials: catalog.document.materials?.length ?? 0,
      textures: 0,
      images: 0,
      cookedImages: 0
    };
    const fullScene = mesh === undefined;
    const report = {
      source,
      fullScene,
      geometryPipelineMode: options.resumePublication ? "restore-assembled" : "compile",
      selection: [...new Set(tasks.map((task) => task.mesh))],
      instances: compiled.modelPlacements.length,
      jobs: compiled.jobs,
      processPeakWorkingBytes: compiled.peakWorkingBytes,
      stages,
      wallMs: performance.now() - started
    };
    stageStarted = performance.now();
    await compileAssetRelease({
      output,
      compiled,
      catalog,
      cas: options.cas,
      signal: options.signal,
      trace: options.trace,
      layout: options.layout,
      publicationConcurrency: options.publicationConcurrency ?? 1,
      verificationSession,
      onProgress: options.onProgress
    });
    stages.publicationAndIntegrityMs = performance.now() - stageStarted;
    stageStarted = performance.now();
    await writeAssetSizeReport(output, {
      signal: options.signal,
      producerEvidence: compiled,
      verificationSession,
      workers: options.accountingWorkers,
      onProgress: options.onProgress
    });
    stages.accountingMs = performance.now() - stageStarted;
    report.wallMs = performance.now() - started;
    await atomicJson(join(output, "cook-receipt.json"), {
      schema: "eengine-offline-cook-receipt-v1",
      source,
      evidence: { wallMs: report.wallMs },
      products: []
    });
    await atomicJson(join(output, "cook-report.json"), report);
    if (options.discardLodDomains) {
      const lodRoot = offlineLodStoreRoot(options);
      await rm(lodRoot, { recursive: true, force: true });
      report.discardedLodStore = lodRoot;
      await atomicJson(join(output, "cook-report.json"), report);
    }
    return report;
  } finally {
    await verificationSession.close();
    await catalog.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [input, output, ...args] = process.argv.slice(2);
  if (!input || !output)
    throw new Error(
      "Usage: node cook-range-gltf-scene.mjs <scene.gltf> <output> [--mesh largest|index] [--memory-gib N] [--domain-gib N] [--cas directory] [--lod-cas directory] [--discard-lod-domains] [--hierarchy-algorithm version] [--border-dilation two-sided-v1|foliage-v1] [--cook-threads N] [--import-concurrency N] [--prepare-checkpoint file | --checkpoint file | --resume-publication]"
    );
  const options = { input, output };
  for (let index = 0; index < args.length; index++) {
    const option = args[index],
      value = ["--resume-publication", "--vt", "--fixed", "--publish-only", "--discard-lod-domains"].includes(option) ? undefined : args[++index];
    if (["--resume-publication", "--vt", "--fixed", "--publish-only", "--discard-lod-domains"].includes(option)) {
      if (option === "--discard-lod-domains") options.discardLodDomains = true;
      if (option === "--resume-publication") options.resumePublication = true;
      if (option === "--vt") options.tiled = true;
      if (option === "--fixed") options.cookMode = "fixed";
      if (option === "--publish-only") options.publishOnly = true;
      continue;
    }
    if (value === undefined) throw new Error(`Missing value for ${option}`);
    if (option === "--mesh") options.mesh = value;
    else if (option === "--image-workers") options.workers = Number(value);
    else if (option === "--memory-gib") options.memoryLimit = Number(value) * GiB;
    else if (option === "--domain-gib") options.domainCapacityBytes = Number(value) * GiB;
    else if (option === "--prepare-checkpoint") options.prepareCheckpoint = value;
    else if (option === "--cas") options.cas = resolve(value);
    else if (option === "--lod-cas") options.lodCas = resolve(value);
    else if (option === "--assembly-workers") options.assemblyConcurrency = Number(value);
    else if (option === "--assembly-cooker") options.assemblyCooker = resolve(value);
    else if (option === "--assembly-memory-gib") options.assemblyMemoryBudget = Number(value) * GiB;
    else if (option === "--checkpoint") {
      if ((await stat(resolve(value))).size > 64 * 1024 ** 2)
        throw new Error("Geometry checkpoint exceeds 64MiB admission");
      options.checkpoint = JSON.parse(await readFile(resolve(value), "utf8"));
    } else if (option === "--trace") options.trace = JSON.parse(await readFile(resolve(value), "utf8"));
    else if (option === "--layout") options.layout = value;
    else if (option === "--hierarchy-algorithm") options.hierarchyAlgorithm = value;
    else if (option === "--border-dilation") options.borderDilation = value;
    else if (option === "--cook-threads") options.cookThreads = Number(value);
    else if (option === "--import-concurrency") options.importConcurrency = Number(value);
    else if (option === "--pack-format") {
      if (value !== "6" && value !== "7") throw new Error("--pack-format must be 6 or 7");
      options.packFormat = Number(value);
    }
    else throw new Error(`Unknown option ${option}`);
  }
  const abort = new AbortController();
  process.once("SIGINT", () => abort.abort());
  process.once("SIGTERM", () => abort.abort());
  try {
    await cookRangeScene({ ...options, signal: abort.signal });
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
