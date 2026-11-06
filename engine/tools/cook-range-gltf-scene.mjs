import { mkdir, readFile, writeFile, rename, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readOfflineCatalog } from "./offline-asset-catalog.mjs";
import { compileOfflineGeometry, prepareOfflineGeometry } from "./compile-offline-geometry.mjs";
import { canonicalJson, hashFile } from "./asset-compiler-store.mjs";
import { writeAssetSizeReport } from "./asset-size-accounting.mjs";
import { compileAssetRelease } from "./compile-asset-release.mjs";

const GiB = 1024 ** 3;
async function atomicJson(path, value) {
  const temporary = `${path}.${process.pid}.partial`;
  await writeFile(temporary, canonicalJson(value) + "\n");
  await rename(temporary, path);
}

export async function cookRangeScene(options) {
  if (options.checkpoint && options.prepareCheckpoint)
    throw new Error("Choose checkpoint assembly or preparation, not both");
  const input = resolve(options.input),
    output = resolve(options.output);
  await mkdir(output, { recursive: true });
  const started = performance.now();
  const catalog = await readOfflineCatalog(input, options);
  if ((catalog.document.images?.length ?? 0) || (catalog.document.textures?.length ?? 0)) {
    throw new Error("Range geometry entry requires the Image producer for textured scenes");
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
    return { phase: "prepared", checkpoint: path, tasks: checkpoint.tasks.length, checkpointHash: checkpoint.checkpointHash };
  }
  const compiled = await compileOfflineGeometry({ ...options, input, output, catalog, mesh });
  const tasks = catalog.tasks.filter((task) => mesh === undefined || task.mesh === mesh);
  const source = {
    path: input,
    bytes: catalog.sourceBytes,
    sha256: await hashFile(input, options.signal),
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
    selection: [...new Set(tasks.map((task) => task.mesh))],
    instances: compiled.modelPlacements.length,
    jobs: compiled.jobs,
    processPeakWorkingBytes: compiled.peakWorkingBytes,
    wallMs: performance.now() - started
  };
  await compileAssetRelease({
    output,
    compiled,
    catalog,
    cas: options.cas,
    signal: options.signal,
    trace: options.trace,
    layout: options.layout
  });
  await writeAssetSizeReport(output, {
    signal: options.signal,
    producerEvidence: compiled
  });
  report.wallMs = performance.now() - started;
  await atomicJson(join(output, "cook-receipt.json"), {
    schema: "eengine-offline-cook-receipt-v1",
    source,
    evidence: { wallMs: report.wallMs },
    products: []
  });
  await atomicJson(join(output, "cook-report.json"), report);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [input, output, ...args] = process.argv.slice(2);
  if (!input || !output)
    throw new Error(
      "Usage: node cook-range-gltf-scene.mjs <scene.gltf> <output> [--mesh largest|index] [--memory-gib N] [--domain-gib N] [--cas directory] [--prepare-checkpoint file | --checkpoint file]"
    );
  const options = { input, output };
  for (let index = 0; index < args.length; index++) {
    const option = args[index],
      value = args[++index];
    if (value === undefined) throw new Error(`Missing value for ${option}`);
    if (option === "--mesh") options.mesh = value;
    else if (option === "--memory-gib") options.memoryLimit = Number(value) * GiB;
    else if (option === "--domain-gib") options.domainCapacityBytes = Number(value) * GiB;
    else if (option === "--prepare-checkpoint") options.prepareCheckpoint = value;
    else if (option === "--cas") options.cas = resolve(value);
    else if (option === "--assembly-workers") options.assemblyConcurrency = Number(value);
    else if (option === "--assembly-memory-gib") options.assemblyMemoryBudget = Number(value) * GiB;
    else if (option === "--checkpoint") {
      if ((await stat(resolve(value))).size > 64 * 1024 ** 2) throw new Error("Geometry checkpoint exceeds 64MiB admission");
      options.checkpoint = JSON.parse(await readFile(resolve(value), "utf8"));
    }
    else if (option === "--trace") options.trace = JSON.parse(await readFile(resolve(value), "utf8"));
    else if (option === "--layout") options.layout = value;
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
