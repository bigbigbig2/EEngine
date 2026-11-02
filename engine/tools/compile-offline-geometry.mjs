import { mkdir, readFile, writeFile, rename, copyFile } from "node:fs/promises";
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
    assetIds = new Map(),
    domains = [];
  await mkdir(output, { recursive: true });
  for (const task of catalog.tasks) {
    if (options.mesh !== undefined && task.mesh !== options.mesh) continue;
    const usage = materialInputs.usages[task.material];
    const compatibility = materialInputs.compatibility[task.material];
    const sourceMask = task.attributes.reduce(
      (mask, name) =>
        mask |
        ({ POSITION: 1, NORMAL: 2, TANGENT: 4, TEXCOORD_0: 8, TEXCOORD_1: 16, COLOR_0: 32 }[name] ?? 0),
      3
    );
    // This static profile has no deformation/source-attribute consumer. Normal
    // stays LOD-live; tangent and its UV charts stay topology-live only when a
    // graph normal consumer requires them. Indices/source vertex IDs are never
    // welded or renumbered by this elimination.
    const liveMask = sourceMask & usage.geometry.attributeMask;
    task.profile = {
      hasNormal: true,
      hasTangent: !!(liveMask & 4),
      hasUv0: !!(liveMask & 8),
      hasUv1: !!(liveMask & 16),
      hasUv2: false,
      hasAuthoredVertexColor: !!(liveMask & 32)
    };
    const canonical = await store.action(
      {
        stage: "geometry-import-live-v2",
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
          "--cook-mask",
          String(usage.geometry.attributeMask),
          "--normal-uv",
          String(usage.geometry.normalUvSet),
          ...usage.geometry.uvWeights.flatMap((weight, index) => [`--uv-weight-${index}`, String(weight)]),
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
    const lod = await store.action(
      {
        stage: "geometry-lod-domain-v1",
        tools: { cooker: cookerHash },
        profile: "exact",
        inputs: [canonicalBlob.id],
        recipe: {},
        dependencies: []
      },
      async (work) => {
        if ((await hashFile(cooker, options.signal)) !== cookerHash)
          throw new Error("Cooker changed during compilation");
        const value = JSON.parse(
          await runNative(
            cooker,
            [
              canonicalPath,
              "--domain-output",
              join(work, "domain.oelod"),
              "--threads",
              "1",
              "--memory-limit",
              String(memoryLimit)
            ],
            { signal: options.signal }
          )
        );
        return { files: ["domain.oelod"], value };
      }
    );
    const lodBlob = lod.outputs[0],
      lodPath = await store.blob(lodBlob.id, lodBlob.bytes);
    domains.push({
      task,
      usage,
      compatibility,
      liveMask,
      canonical,
      canonicalBlob,
      canonicalPath,
      lod,
      lodBlob,
      lodPath
    });
  }
  // Authoring tasks are bounded import domains, not deployment products. Keep
  // independent asset/hierarchy/query domains inside a bounded compatible pack.
  const groups = [];
  const pending = new Map();
  for (const domain of domains) {
    const { task, usage, compatibility, canonicalBlob } = domain;
    const key = canonicalJson({
      mesh: task.mesh,
      alphaMode: compatibility.alphaMode,
      twoSided: compatibility.twoSided,
      mask: domain.liveMask,
      normalUvSet: usage.geometry.normalUvSet
    });
    let group = pending.get(key);
    const bounds = domain.canonical.value;
    const separated = group?.some((item) => {
      const other = item.canonical.value;
      const extent = Math.max(
        ...bounds.boundsMax.map((value, axis) => value - bounds.boundsMin[axis]),
        ...other.boundsMax.map((value, axis) => value - other.boundsMin[axis])
      );
      return bounds.boundsMin.some(
        (value, axis) =>
          Math.max(value - other.boundsMax[axis], other.boundsMin[axis] - bounds.boundsMax[axis]) > extent * 2
      );
    });
    if (
      !group ||
      group.length >= 8 ||
      separated ||
      group.reduce((sum, item) => sum + item.canonicalBlob.bytes, 0) + canonicalBlob.bytes > 32 * 1024 ** 2 ||
      group.reduce((sum, item) => sum + item.lodBlob.bytes, 0) + domain.lodBlob.bytes > 512 * 1024 ** 2
    ) {
      group = [];
      groups.push(group);
      pending.set(key, group);
    }
    group.push(domain);
  }
  const prototypes = [];
  for (const group of groups) {
    const action = await store.action(
      {
        stage: "geometry-prototype-assembly-v3",
        tools: { cooker: cookerHash },
        profile: "exact",
        inputs: group.map((domain) => domain.lodBlob.id),
        recipe: {},
        dependencies: []
      },
      async (work) => {
        if ((await hashFile(cooker, options.signal)) !== cookerHash)
          throw new Error("Cooker changed during compilation");
        const list = join(work, "domains.txt");
        for (let index = 0; index < group.length; index++)
          await copyFile(group[index].lodPath, join(work, `domain-${index}.oelod`));
        await writeFile(list, group.map((_, index) => `domain-${index}.oelod`).join("\n") + "\n");
        const result = JSON.parse(
          await runNative(
            cooker,
            [
              list,
              "--domain-list",
              "1",
              "--out",
              work,
              "--threads",
              "1",
              "--memory-limit",
              String(memoryLimit)
            ],
            { signal: options.signal }
          )
        );
        const local = JSON.parse(await readFile(join(work, "scene.oescene"), "utf8"));
        if (local.instances.length !== group.length || local.packs.length !== 1)
          throw new Error("Prototype action changed its domain dictionary");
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
    const assets = local.assets.map((asset) => {
      const assetKey = `${packMap[asset.pack]}/${asset.assetRecordIndex}`;
      let index = assetIds.get(assetKey);
      if (index === undefined) {
        index = scene.assets.length;
        assetIds.set(assetKey, index);
        scene.assets.push({ ...asset, pack: packMap[asset.pack] });
      }
      return index;
    });
    prototypes.push({
      mesh: group[0].task.mesh,
      domains: group.map((domain, slot) => ({
        asset: assets[local.instances[slot].asset],
        // The pack's independent geometry domain uses slot 0. The prototype
        // dictionary maps that domain to a model-local concrete binding, once.
        materialSlot: slot,
        material:
          domain.task.material === invalid ? (catalog.document.materials?.length ?? 0) : domain.task.material,
        profile: domain.task.profile,
        sourcePrimitive: domain.task.primitive
      }))
    });
    for (const [ordinal, domain] of group.entries()) {
      const { task, usage, canonical, canonicalBlob, lod, lodBlob } = domain;
      taskAssets.set(`${task.mesh}:${task.primitive}`, assets[local.instances[ordinal].asset]);
      const sourceMask = task.attributes.reduce(
        (mask, attribute) =>
          mask |
          ({ POSITION: 1, NORMAL: 2, TANGENT: 4, TEXCOORD_0: 8, TEXCOORD_1: 16, COLOR_0: 32 }[attribute] ??
            0),
        3
      );
      jobs.push({
        mesh: task.mesh,
        primitive: task.primitive,
        importActionKey: canonical.key,
        canonicalBlob: canonicalBlob.id,
        canonicalBytes: canonicalBlob.bytes,
        actionKey: action.key,
        reused: lod.reused,
        lodActionKey: lod.key,
        lodBlob: lodBlob.id,
        lodBytes: lodBlob.bytes,
        canonicalMs: canonical.value.canonicalMs,
        canonicalReused: canonical.reused,
        assemblyReused: action.reused,
        attributeMask: sourceMask,
        cookAttributeMask: sourceMask & usage.geometry.attributeMask,
        runtimeAttributeMask: sourceMask & usage.geometry.attributeMask,
        lodAttributeMask: sourceMask & usage.geometry.attributeMask & ~4,
        topologyAttributeMask:
          usage.geometry.normalUvSet < 0 ? 0 : sourceMask & (4 | (usage.geometry.normalUvSet === 0 ? 8 : 16)),
        deadAttributeMask: sourceMask & ~usage.geometry.attributeMask,
        emittedAttributeMask: sourceMask & usage.geometry.attributeMask,
        remarks: [
          "Cook-live attributes retain runtime, LOD and tangent topology consumers; authored-only fields canonicalize before hash/weld/LOD",
          ...(action.reused
            ? ["Compatible canonical prototype reused independently of concrete material"]
            : [])
        ],
        ...lod.value,
        ...Object.fromEntries(
          Object.entries(action.value)
            .filter(([key]) =>
              [
                "pageCount",
                "compressedPageBytes",
                "decodedPageBytes",
                "bootstrapPageCount",
                "bootstrapGeometryBytes",
                "wastedPaddingBytes"
              ].includes(key)
            )
            .map(([key, value]) => [
              key,
              ordinal === 0 || typeof value !== "number" || key === "peakWorkingBytes" ? value : 0
            ])
        ),
        peakWorkingBytes: Math.max(
          action.value.peakWorkingBytes,
          canonical.value.peakWorkingBytes,
          lod.value.peakWorkingBytes
        )
      });
    }
  }
  const instanceMaterials = [],
    instanceProfiles = [],
    sourceInstances = [],
    modelPlacements = [];
  const defaultMaterial = catalog.document.materials?.length ?? 0;
  const tasksByMesh = new Map();
  for (const task of catalog.tasks) {
    let list = tasksByMesh.get(task.mesh);
    if (!list) tasksByMesh.set(task.mesh, (list = []));
    list.push(task);
  }
  for (const placement of catalog.placements) {
    for (let prototype = 0; prototype < prototypes.length; prototype++) {
      if (prototypes[prototype].mesh === placement.mesh)
        modelPlacements.push({
          prototype,
          flags: placement.flags,
          transform: placement.transform,
          node: placement.node,
          ordinal: placement.ordinal
        });
    }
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
    prototypes,
    modelPlacements,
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
