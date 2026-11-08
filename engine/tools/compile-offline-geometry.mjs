import { groupOfflineGeometry, mergeOfflineGeometryPrototype, offlineGeometryPlacements } from "./offline-geometry-products.mjs";
import { mkdir, readFile, writeFile, rename, link, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import {
  AssetCompilerStore,
  DEFAULT_ASSET_COMPILER_STORE,
  hashFile,
  canonicalJson,
  actionKey
} from "./asset-compiler-store.mjs";
import { readOfflineCatalog, runNative } from "./offline-asset-catalog.mjs";
import { NATIVE_COOKER_PATH } from "./native-compiler.mjs";
import { offlineMaterialInputs } from "./offline-material-usage.mjs";
import { scheduleOfflineAssembly, offlineAssemblyCommit, pilotOfflineAssembly } from "./offline-assembly-scheduler.mjs";
import {
  createOfflineGeometryCheckpoint, loadOfflineGeometryCheckpoint, geometryImportDescriptor
} from "./offline-geometry-checkpoint.mjs";

const invalid = 0xffffffff;
async function atomicJson(path, value) {
  const temporary = `${path}.${process.pid}.partial`;
  await writeFile(temporary, canonicalJson(value) + "\n");
  await rename(temporary, path);
}

/** Produces durable metadata for a later assembly with the same source snapshot. */
export function prepareOfflineGeometry(options) {
  return compileOfflineGeometry({ ...options, checkpoint: undefined, prepareOnly: true });
}

/** Consumes completed preparation; cannot fall back to import or LOD rebuilding. */
export function assembleOfflineGeometry(options) {
  if (!options.checkpoint) throw new Error("Assembly requires a prepared geometry checkpoint");
  return compileOfflineGeometry({ ...options, prepareOnly: false });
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
  // File admission is not a resident-memory estimate. Native process commit
  // remains independently bounded; large single domains never attract siblings.
  const domainCapacityBytes = options.domainCapacityBytes ?? Math.min(memoryLimit, 512 * 1024 ** 2);
  const prototypeTargetBytes = options.prototypeTargetBytes ?? Math.min(domainCapacityBytes, 512 * 1024 ** 2);
  if (!Number.isSafeInteger(domainCapacityBytes) || domainCapacityBytes < 1 || domainCapacityBytes > memoryLimit)
    throw new Error("Invalid cooked domain capacity; it must fit the Native memory budget");
  if (!Number.isSafeInteger(prototypeTargetBytes) || prototypeTargetBytes < 1 || prototypeTargetBytes > domainCapacityBytes)
    throw new Error("Invalid prototype input target; it must fit the cooked domain capacity");
  const assemblyConcurrency = options.assemblyConcurrency ?? (options.assemblyPilot ? 2 : 1);
  const assemblyMemoryBudget = options.assemblyMemoryBudget ?? memoryLimit;
  if (!Number.isInteger(assemblyConcurrency) || assemblyConcurrency < 1 || assemblyConcurrency > 13 ||
    !Number.isSafeInteger(assemblyMemoryBudget) || assemblyMemoryBudget < 1 ||
    (options.assemblyPilot && assemblyConcurrency < 2))
    throw new Error("Invalid assembly concurrency/memory/pilot budget");
  const packs = [],
    assets = [],
    jobs = [],
    packIds = new Map(),
    assetIds = new Map(),
    domains = options.checkpoint
      ? await loadOfflineGeometryCheckpoint(options.checkpoint, {
        catalog, cookerHash, materialInputs, store, mesh: options.mesh,
        domainCapacityBytes, signal: options.signal, onProgress: options.onProgress
      })
      : [];
  await mkdir(output, { recursive: true });
  for (const task of options.checkpoint ? [] : catalog.tasks) {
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
    let canonicalExecutions = 0,
      lodExecutions = 0;
    const canonical = await store.action(
      geometryImportDescriptor(task, usage, compatibility, cookerHash, await catalog.semanticInput(task, liveMask)),
      async (work) => {
        canonicalExecutions++;
        await catalog.assertUnchanged();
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
        await catalog.assertUnchanged();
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
        lodExecutions++;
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
              String(memoryLimit),
              "--domain-bytes",
              String(domainCapacityBytes)
            ],
            { signal: options.signal }
          )
        );
        return { files: ["domain.oelod"], value };
      }
    );
    const lodBlob = lod.outputs[0],
      lodPath = await store.blob(lodBlob.id, lodBlob.bytes);
    // A cache hit must obey this invocation's admission just like a fresh write.
    if (lodBlob.bytes > domainCapacityBytes)
      throw new Error(`Cooked domain exceeds capacity: ${lodBlob.bytes} > ${domainCapacityBytes}`);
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
      lodPath,
      canonicalExecutions,
      lodExecutions
    });
    options.onProgress?.({ phase: "prepare", completed: domains.length, total: catalog.tasks.length });
  }
  if (options.prepareOnly) {
    await catalog.assertSnapshot();
    return createOfflineGeometryCheckpoint({
      sourceSnapshot: catalog.sourceSnapshot, cookerHash,
      tasks: domains.map(domain => ({
        task: domain.task, canonicalKey: domain.canonical.key,
        canonicalBlob: domain.canonicalBlob, lodKey: domain.lod.key, lodBlob: domain.lodBlob
      }))
    });
  }
  // Authoring tasks are bounded import domains, not deployment products. Keep
  // independent asset/hierarchy/query domains inside a bounded compatible pack.
  const groups = groupOfflineGeometry(domains, prototypeTargetBytes);
  const prototypes = [];
  let built = 0;
  const descriptors = groups.map(group => ({
    stage: "geometry-prototype-assembly-v4",
    tools: { cooker: cookerHash }, profile: "exact", inputs: group.map(domain => domain.lodBlob.id),
    recipe: {}, dependencies: []
  }));
  const existingActions = new Set(await readdir(join(store.root, "actions")));
  const cachedGroups = new Map(groups.map((group, index) => [group,
    existingActions.has(`${actionKey({ schema: "eengine-action-v1", ...descriptors[index] })}.json`)]));
  const scheduling = {
    concurrency: assemblyConcurrency,
    memoryBudget: assemblyMemoryBudget,
    systemReserveBytes: options.systemReserveBytes,
    signal: options.signal,
    weight: group => cachedGroups.get(group) ? Math.min(memoryLimit, 256 * 1024 ** 2) :
      options.assemblyConcurrency !== undefined || options.assemblyPilot ? offlineAssemblyCommit(group, memoryLimit) : memoryLimit,
    onWait: event => options.onProgress?.({ phase: "assemble", completed: built, total: groups.length, ...event })
  };
  const buildPrototype = async (group, groupIndex, signal, commitLimit) => {
    const progress = { phase: "assemble", group: groupIndex, completed: built, total: groups.length };
    options.onProgress?.({ ...progress, stage: "start" });
    const assemblyStore = new AssetCompilerStore(options.cas ?? DEFAULT_ASSET_COMPILER_STORE, signal);
    const action = await assemblyStore.action(
      descriptors[groupIndex],
      async (work) => {
        if (cachedGroups.get(group)) throw new Error("Cached assembly action disappeared; retry with a fresh action inventory");
        if ((await hashFile(cooker, signal)) !== cookerHash)
          throw new Error("Cooker changed during compilation");
        const list = join(work, "domains.txt");
        for (let index = 0; index < group.length; index++) {
          const domain = group[index];
          const source = domain.lodPath ?? await assemblyStore.blob(domain.lodBlob.id, domain.lodBlob.bytes,
            event => options.onProgress?.({ ...progress, stage: "verify-lod", ...event }));
          // Both paths are in this CAS filesystem. Native opens immutable LOD
          // inputs read-only; a hard link avoids a full temporary input copy.
          await link(source, join(work, `domain-${index}.oelod`));
        }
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
              String(commitLimit),
              "--domain-bytes",
              String(Math.min(domainCapacityBytes, commitLimit))
            ],
            { signal }
          )
        );
        const local = JSON.parse(await readFile(join(work, "prototype.json"), "utf8"));
        if (local.domains.length !== group.length || local.packs.length !== 1)
          throw new Error("Prototype action changed its domain dictionary");
        return { files: ["prototype.json", ...local.packs.map((pack) => pack.uri)], value: result };
      }
    );
    built++;
    options.onProgress?.({
      phase: "assemble", group: groupIndex, stage: "built", completed: built, total: groups.length,
      lodBytes: group.reduce((sum, domain) => sum + domain.lodBlob.bytes, 0), reused: action.reused,
      reservedBytes: commitLimit, peakWorkingBytes: action.value.peakWorkingBytes
    });
    return action;
  };
  let pilot;
  if (options.assemblyPilot) {
    pilot = await pilotOfflineAssembly(groups, {
      ...options.assemblyPilot, signal: options.signal,
      cost: group => group.reduce((sum, domain) => sum + domain.lodBlob.bytes, 0),
      onProgress: options.onProgress
    }, (indices, concurrency, signal) => scheduleOfflineAssembly(indices, {
      ...scheduling, concurrency, signal, weight: index => scheduling.weight(groups[index])
    }, (index, _, combined, bytes) => buildPrototype(groups[index], index, combined, bytes)));
    scheduling.concurrency = pilot.concurrency;
    options.onProgress?.({
      phase: "assembly-pilot", stage: "selected", concurrency: pilot.concurrency,
      profiles: pilot.profiles, inputBytes: pilot.inputBytes, qualified: pilot.qualified
    });
  }
  const actions = await scheduleOfflineAssembly(groups, scheduling, (group, index, signal, bytes) =>
    pilot?.results.has(index) ? pilot.results.get(index) : buildPrototype(group, index, signal, bytes));
  for (const [groupIndex, group] of groups.entries()) {
    const action = actions[groupIndex];
    const directory = join(output, "geometry", action.key);
    await store.materialize(action, directory);
    const local = JSON.parse(await readFile(join(directory, "prototype.json"), "utf8"));
    for (const pack of local.packs) {
      await store.materialize(
        { outputs: action.outputs.filter((item) => item.name === pack.uri) },
        join(output, "geometry", pack.packId)
      );
    }
    mergeOfflineGeometryPrototype({ packs, assets, prototypes, packIds, assetIds }, group, action, local,
      catalog.document.materials?.length ?? 0);
    options.onProgress?.({ phase: "assemble", stage: "complete", completed: prototypes.length, total: groups.length });
    for (const [ordinal, domain] of group.entries()) {
      const { task, usage, canonical, canonicalBlob, lod, lodBlob } = domain;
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
        canonicalExecutions: domain.canonicalExecutions,
        lodExecutions: domain.lodExecutions,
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
  const modelPlacements = offlineGeometryPlacements(prototypes, catalog.placements);
  await catalog.assertSnapshot();
  const result = {
    packs,
    assets,
    jobs,
    prototypes,
    modelPlacements,
    sourceTriangles: domains.reduce((sum, domain) => sum + domain.task.triangles, 0),
    sourceCanonicalVertices: domains.reduce((sum, domain) => sum + domain.task.vertices, 0),
    peakWorkingBytes: Math.max(0, ...jobs.map((job) => job.peakWorkingBytes))
  };
  await atomicJson(join(output, "geometry-cook.json"), {
    jobs,
    prototypes,
    limits: { memoryLimit, domainCapacityBytes, prototypeTargetBytes },
    sourceTriangles: result.sourceTriangles,
    peakWorkingBytes: result.peakWorkingBytes
  });
  await atomicJson(join(output, "source-map.json"), {
    schema: "eengine-offline-source-map-v1",
    placements: modelPlacements.map(({ prototype, node, ordinal }, id) => ({ id, prototype, node, ordinal }))
  });
  return result;
}
