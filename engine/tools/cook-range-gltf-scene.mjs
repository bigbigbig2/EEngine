import { mkdir, readFile, writeFile, rename, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readOfflineCatalog } from "./offline-asset-catalog.mjs";
import { compileOfflineGeometry } from "./compile-offline-geometry.mjs";
import { contentHash, canonicalJson, hashFile } from "./asset-compiler-store.mjs";
import { writeAssetSizeReport } from "./asset-size-accounting.mjs";
import { compileAssetRelease } from "./compile-asset-release.mjs";

const GiB = 1024 ** 3;
async function atomicJson(path, value) {
  const temporary = `${path}.${process.pid}.partial`;
  await writeFile(temporary, canonicalJson(value) + "\n");
  await rename(temporary, path);
}

export async function cookRangeScene(options) {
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
  const compiled = await compileOfflineGeometry({ ...options, input, output, catalog, mesh });
  const tasks = catalog.tasks.filter((task) => mesh === undefined || task.mesh === mesh);
  const materials = [...(catalog.document.materials ?? []), {}];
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
  const manifest = {
    schema: "eengine-image-scene-materials-v2",
    source,
    geometryManifest: compiled.geometryManifest,
    geometryManifestHash: compiled.geometryManifestHash,
    gltf: { materials, textures: [], samplers: [] },
    bindings: materials.map(() => ({})),
    instanceMaterials: compiled.instanceMaterials,
    instanceProfiles: compiled.instanceProfiles,
    products: [],
    evidence: {
      products: 0,
      runtimeGeometryCook: 0,
      runtimeDecode: 0,
      runtimeEncode: 0,
      wallMs: performance.now() - started
    }
  };
  const fullScene = mesh === undefined;
  const rootName = fullScene ? "scene.materials.json" : "probe.materials.json";
  // The only mutable release root is replaced after the complete closure exists.
  await atomicJson(join(output, rootName), manifest);
  const report = {
    source,
    fullScene,
    selection: [...new Set(tasks.map((task) => task.mesh))],
    instances: compiled.scene.instances.length,
    jobs: compiled.jobs,
    processPeakWorkingBytes: compiled.peakWorkingBytes,
    wallMs: performance.now() - started
  };
  await atomicJson(join(output, "source-map.json"), { fullScene, instances: compiled.sourceInstances });
  await compileAssetRelease({ output, compiled, catalog, cas: options.cas, signal: options.signal });
  await writeAssetSizeReport(output, {
    manifestName: rootName,
    signal: options.signal,
    producerEvidence: compiled
  });
  report.wallMs = performance.now() - started;
  await atomicJson(join(output, "cook-report.json"), report);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [input, output, ...args] = process.argv.slice(2);
  if (!input || !output)
    throw new Error(
      "Usage: node cook-range-gltf-scene.mjs <scene.gltf> <output> [--mesh largest|index] [--memory-gib N]"
    );
  const options = { input, output };
  for (let index = 0; index < args.length; index++) {
    const option = args[index],
      value = args[++index];
    if (value === undefined) throw new Error(`Missing value for ${option}`);
    if (option === "--mesh") options.mesh = value;
    else if (option === "--memory-gib") options.memoryLimit = Number(value) * GiB;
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
