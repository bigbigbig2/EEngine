import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { resolve, join } from "node:path";
import {
  AssetCompilerStore,
  DEFAULT_ASSET_COMPILER_STORE,
  hashFile,
  canonicalJson,
  contentHash
} from "./asset-compiler-store.mjs";
import { readOfflineCatalog, runNative } from "./offline-asset-catalog.mjs";
import { NATIVE_COOKER_PATH } from "./native-compiler.mjs";
import { offlineMaterialInputs } from "./offline-material-usage.mjs";

const invalid = 0xffffffff;
async function atomicJson(path, value) {
  const temporary = `${path}.${process.pid}.partial`;
  await writeFile(temporary, canonicalJson(value) + "\n");
  await rename(temporary, path);
}

/** Both Offline entry points compile the same immutable primitive actions. */
export async function compileOfflineGeometry(options) {
  const input = resolve(options.input),
    output = resolve(options.output);
  const cooker = options.cooker ?? NATIVE_COOKER_PATH;
  const catalog = options.catalog ?? (await readOfflineCatalog(input, options));
  const materialInputs = options.materialInputs ?? offlineMaterialInputs(catalog.document);
  const store = new AssetCompilerStore(options.cas ?? DEFAULT_ASSET_COMPILER_STORE, options.signal);
  const cookerHash = await hashFile(cooker, options.signal);
  const memoryLimit = options.memoryLimit ?? 2 * 1024 ** 3;
  if (!Number.isSafeInteger(memoryLimit) || memoryLimit < 256 * 1024 ** 2)
    throw new Error("Invalid Native memory budget");
  const scene = {
    schema: "eengine-scene-v4",
    instanceSemantics: "cast-receive-explicit-v1",
    packs: [],
    assets: [],
    instances: []
  };
  const jobs = [],
    taskAssets = new Map(),
    packIds = new Map(),
    assetIds = new Map();
  await mkdir(output, { recursive: true });
  for (const task of catalog.tasks) {
    if (options.mesh !== undefined && task.mesh !== options.mesh) continue;
    const usage = materialInputs.usages[task.material];
    const compatibility = materialInputs.compatibility[task.material];
    const canonical = await store.action(
      {
        stage: "geometry-import-v1",
        tools: { importer: cookerHash },
        profile: "exact",
        inputs: [task.inputHash],
        recipe: { compatibility, usage: usage?.geometry ?? null },
        dependencies: []
      },
      async (work) => {
        await catalog.assertSnapshot(task);
        if ((await hashFile(cooker, options.signal)) !== cookerHash)
          throw new Error("Cooker changed during compilation");
        const args = [
          input,
          "--canonical-output",
          join(work, "primitive.oecanonical"),
          "--mesh",
          String(task.mesh),
          "--primitive",
          String(task.primitive),
          "--prototype",
          "1",
          "--emit-mask",
          String(usage.geometry.attributeMask),
          "--threads",
          "1",
          "--memory-limit",
          String(memoryLimit),
          "--shard-bytes",
          String(64 * 1024 ** 2)
        ];
        const result = JSON.parse(await runNative(cooker, args, { signal: options.signal }));
        await catalog.assertSnapshot(task);
        return { files: ["primitive.oecanonical"], value: result };
      }
    );
    // Equivalent encodings and source indices converge here. Placement,
    // concrete material identity and package location do not enter this key.
    const canonicalBlob = canonical.outputs[0];
    const canonicalPath = await store.blob(canonicalBlob.id, canonicalBlob.bytes);
    const action = await store.action(
      {
        stage: "geometry-lod-product-v1",
        tools: { cooker: cookerHash },
        profile: "exact",
        inputs: [canonicalBlob.id],
        recipe: {},
        dependencies: []
      },
      async (work) => {
        if ((await hashFile(cooker, options.signal)) !== cookerHash)
          throw new Error("Cooker changed during compilation");
        const args = [
          canonicalPath,
          "--canonical-input",
          "1",
          "--out",
          work,
          "--threads",
          "1",
          "--memory-limit",
          String(memoryLimit)
        ];
        const result = JSON.parse(await runNative(cooker, args, { signal: options.signal }));
        const local = JSON.parse(await readFile(join(work, "scene.oescene"), "utf8"));
        if (local.assets.length !== 1 || local.instances.length !== 1)
          throw new Error("Primitive action changed its prototype domain");
        return { files: ["scene.oescene", ...local.packs.map((pack) => pack.uri)], value: result };
      }
    );
    const directory = join(output, "geometry", action.key);
    await store.materialize(action, directory);
    const local = JSON.parse(await readFile(join(directory, "scene.oescene"), "utf8"));
    const packMap = [];
    for (const pack of local.packs) {
      await store.materialize(
        { outputs: action.outputs.filter((item) => item.name === pack.uri) },
        join(output, "geometry", pack.packId)
      );
      let index = packIds.get(pack.packId);
      if (index === undefined) {
        index = scene.packs.length;
        packIds.set(pack.packId, index);
        scene.packs.push({ ...pack, uri: `geometry/${pack.packId}/${pack.uri}` });
      }
      packMap.push(index);
    }
    const asset = local.assets[0];
    let index = assetIds.get(asset.assetId);
    if (index === undefined) {
      index = scene.assets.length;
      assetIds.set(asset.assetId, index);
      scene.assets.push({ ...asset, pack: packMap[asset.pack] });
    }
    taskAssets.set(`${task.mesh}:${task.primitive}`, index);
    const sourceMask = task.attributes.reduce(
      (mask, attribute) =>
        mask |
        ({ POSITION: 1, NORMAL: 2, TANGENT: 4, TEXCOORD_0: 8, TEXCOORD_1: 16, COLOR_0: 32 }[attribute] ?? 0),
      3
    );
    jobs.push({
      mesh: task.mesh,
      primitive: task.primitive,
      importActionKey: canonical.key,
      canonicalBlob: canonicalBlob.id,
      canonicalBytes: canonicalBlob.bytes,
      actionKey: action.key,
      reused: action.reused,
      attributeMask: sourceMask,
      emittedAttributeMask: sourceMask & usage.geometry.attributeMask,
      remarks: [
        "LOD uses all authored attributes; emission retains only the material variant union",
        ...(action.reused ? ["Compatible canonical prototype reused independently of concrete material"] : [])
      ],
      ...action.value,
      peakWorkingBytes: Math.max(action.value.peakWorkingBytes, canonical.value.peakWorkingBytes)
    });
  }
  const instanceMaterials = [],
    instanceProfiles = [],
    sourceInstances = [];
  const defaultMaterial = catalog.document.materials?.length ?? 0;
  const tasksByMesh = new Map();
  for (const task of catalog.tasks) {
    let list = tasksByMesh.get(task.mesh);
    if (!list) tasksByMesh.set(task.mesh, (list = []));
    list.push(task);
  }
  for (const placement of catalog.placements) {
    for (const task of tasksByMesh.get(placement.mesh) ?? []) {
      const asset = taskAssets.get(`${task.mesh}:${task.primitive}`);
      if (asset === undefined) continue;
      scene.instances.push({
        asset,
        materialBindingTable: 0,
        flags: placement.flags,
        transform: placement.transform
      });
      instanceMaterials.push(task.material === invalid ? defaultMaterial : task.material);
      instanceProfiles.push(task.profile);
      sourceInstances.push({
        node: placement.node,
        mesh: task.mesh,
        primitive: task.primitive,
        instance: placement.ordinal
      });
    }
  }
  // All dependencies must still match before publishing a new root. Partial
  // actions may survive cancellation in CAS; a partial scene cannot publish.
  for (const task of catalog.tasks) await catalog.assertSnapshot(task);
  await catalog.assertPlacements();
  const manifestHash = contentHash(canonicalJson(scene) + "\n");
  const geometryManifest = `geometry-${manifestHash}.oescene`;
  await atomicJson(join(output, geometryManifest), scene);
  await atomicJson(join(output, "scene.oescene"), scene);
  const result = {
    geometryManifest,
    geometryManifestHash: manifestHash,
    scene,
    jobs,
    instanceMaterials,
    instanceProfiles,
    sourceInstances,
    sourceTriangles: catalog.tasks
      .filter((task) => taskAssets.has(`${task.mesh}:${task.primitive}`))
      .reduce((sum, task) => sum + task.triangles, 0),
    sourceCanonicalVertices: catalog.tasks.reduce((sum, task) => sum + task.vertices, 0),
    peakWorkingBytes: Math.max(0, ...jobs.map((job) => job.peakWorkingBytes))
  };
  await atomicJson(join(output, "geometry-cook.json"), {
    jobs,
    geometryManifest,
    geometryManifestHash: manifestHash,
    sourceTriangles: result.sourceTriangles,
    peakWorkingBytes: result.peakWorkingBytes
  });
  return result;
}
