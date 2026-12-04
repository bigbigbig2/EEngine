import { NativeCookerPool, NativeCookerMemory } from "./native-cooker-pool.mjs";
import { availableParallelism } from "node:os";
import {
  groupOfflineGeometry,
  cohortOfflineGeometry,
  mergeOfflineGeometryPrototype,
  offlineGeometryPlacements
} from "./offline-geometry-products.mjs";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { resolve, join } from "node:path";
import {
  AssetCompilerStore,
  DEFAULT_ASSET_COMPILER_STORE,
  hashFile,
  canonicalJson,
  actionKey
} from "./asset-compiler-store.mjs";
import { readOfflineCatalog } from "./offline-asset-catalog.mjs";
import { acquireOfflineSourceLease } from "./offline-source-lease.mjs";
import { NATIVE_COOKER_PATH } from "./native-compiler.mjs";
import { writeOfflineSourceMap, snapshotOfflinePlacements } from "./offline-placement-store.mjs";
import { offlineMaterialInputs } from "./offline-material-usage.mjs";
import { createOfflineGate, sharedTaskThreads } from "./offline-work.mjs";
import {
  scheduleOfflineAssembly,
  offlineMemoryBudget,
  offlineAssemblyCommit,
  OfflineDependencyAssembly
} from "./offline-assembly-scheduler.mjs";
import {
  createOfflineGeometryCheckpoint,
  loadOfflineGeometryCheckpoint,
  offlineGeometryRecipe,
  offlineGeometryRecipeArgs,
  geometryAssemblyDescriptor,
  meshInstanceScales,
  domainInstanceScale,
  geometryImportDescriptor,
  geometrySourceIndexDescriptor,
  lodOutputsByName
} from "./offline-geometry-checkpoint.mjs";
import { offlineMaskCoverages, domainMaskCoverage, stageDomainMaskCoverage } from "./offline-mask-coverage.mjs";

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

/** Root of the store holding import indexes and LOD domains (lodCas, else cas). */
export function offlineLodStoreRoot(options) {
  return resolve(options.lodCas ?? options.cas ?? DEFAULT_ASSET_COMPILER_STORE);
}

/** Both Offline entry points compile the same immutable primitive actions. */
export async function compileOfflineGeometry(options) {
  const input = resolve(options.input),
    output = resolve(options.output);
  const cooker = options.cooker ?? NATIVE_COOKER_PATH;
  const catalog = options.catalog ?? (await readOfflineCatalog(input, options));
  let toolLease,
    producer,
    assemblyProducer,
    geometrySucceeded = false;
  try {
    toolLease = await acquireOfflineSourceLease(
      cooker,
      [...new Set([resolve(cooker), resolve(options.assemblyCooker ?? cooker)])],
      options.signal
    );
    const pipelineCancellation = new AbortController();
    options = {
      ...options,
      signal: options.signal
        ? AbortSignal.any([options.signal, pipelineCancellation.signal])
        : pipelineCancellation.signal
    };
    const memory = new NativeCookerMemory(
      offlineMemoryBudget(
        options.prepareMemoryBudget ?? options.assemblyMemoryBudget ?? options.memoryLimit ?? 2 * 1024 ** 3,
        undefined,
        options.systemReserveBytes
      )
    );
    let domainCommitted = async () => {};
    const materialInputs = options.materialInputs ?? offlineMaterialInputs(catalog.document);
    // Import indexes and LOD domains live in the LOD store; prototype assembly
    // packs (read by publication) live in the assembly store. They are the
    // same root unless lodCas is given, so random-read LOD domains can sit on
    // a fast disk and sequential assembly/publication output on a large one.
    // Action identities are independent of where they are stored.
    const assemblyRoot = options.cas ?? DEFAULT_ASSET_COMPILER_STORE;
    const store = new AssetCompilerStore(offlineLodStoreRoot(options), options.signal);
    const cookerHash = await hashFile(cooker, options.signal);
    const geometryRecipe = offlineGeometryRecipe(options);
    // Execution only: threads for independent per-group work inside one domain.
    // A fixed count when given; otherwise shared by the LOD builds running at
    // each build's start (sharedTaskThreads).
    const cookThreads = options.cookThreads;
    if (cookThreads !== undefined && (!Number.isInteger(cookThreads) || cookThreads < 1 || cookThreads > 256))
      throw new Error("Invalid cook thread count");
    let activeLodBuilds = 0;
    if (options.importConcurrency !== undefined && (!Number.isInteger(options.importConcurrency) || options.importConcurrency < 1))
      throw new Error("Invalid source import concurrency");
    const memoryLimit = options.memoryLimit ?? 2 * 1024 ** 3;
    if (!Number.isSafeInteger(memoryLimit) || memoryLimit < 256 * 1024 ** 2)
      throw new Error("Invalid Native memory budget");
    // File admission is not a resident-memory estimate. Native process commit
    // remains independently bounded; large single domains never attract siblings.
    const domainCapacityBytes = options.domainCapacityBytes ?? Math.min(memoryLimit, 512 * 1024 ** 2);
    const prototypeTargetBytes =
      options.prototypeTargetBytes ?? Math.min(domainCapacityBytes, 512 * 1024 ** 2);
    if (
      !Number.isSafeInteger(domainCapacityBytes) ||
      domainCapacityBytes < 1 ||
      domainCapacityBytes > memoryLimit
    )
      throw new Error("Invalid cooked domain capacity; it must fit the Native memory budget");
    if (
      !Number.isSafeInteger(prototypeTargetBytes) ||
      prototypeTargetBytes < 1 ||
      prototypeTargetBytes > domainCapacityBytes
    )
      throw new Error("Invalid prototype input target; it must fit the cooked domain capacity");
    if (options.assemblyPilot !== undefined)
      throw new Error(
        "assemblyPilot is retired; choose bounded assemblyConcurrency for the dependency pipeline"
      );
    const assemblyConcurrency =
      options.assemblyConcurrency ?? Math.min(4, Math.max(1, Math.floor(availableParallelism() / 3)));
    const compressionConcurrency =
      options.compressionConcurrency ??
      Math.max(1, Math.min(4, Math.floor(availableParallelism() / assemblyConcurrency)));
    const assemblyMemoryBudget = options.assemblyMemoryBudget ?? memoryLimit;
    if (
      !Number.isInteger(assemblyConcurrency) ||
      assemblyConcurrency < 1 ||
      assemblyConcurrency > 13 ||
      !Number.isSafeInteger(assemblyMemoryBudget) ||
      assemblyMemoryBudget < 1 ||
      !Number.isInteger(compressionConcurrency) ||
      compressionConcurrency < 1 ||
      compressionConcurrency > 16
    )
      throw new Error("Invalid assembly concurrency/memory budget");
    producer = await store.acquireGeometryProducer(
      Math.min(128, (options.prepareConcurrency ?? Math.min(13, Math.max(1, availableParallelism() - 2))) * 2 + assemblyConcurrency * 2)
    );
    const assemblyRootStore = new AssetCompilerStore(assemblyRoot, options.signal);
    assemblyProducer =
      assemblyRootStore.root === store.root ? producer : await assemblyRootStore.acquireGeometryProducer(Math.min(128, assemblyConcurrency * 2));
    // P1-2: the largest placement scale of each mesh sets both its mesh SDF resolution (GI P2-1) and,
    // for OEGPACK 7, the V5 quantization step of its domains (0.125 mm / scale, design §3.5). It is
    // read before the first stage because the V5 step belongs to the LOD product identity.
    const sdfScales = await meshInstanceScales(catalog.placements);
    const packFormat = options.packFormat ?? 7;
    if (packFormat !== 6 && packFormat !== 7) throw new Error("packFormat must be 6 or 7");
    const lodFormat = (task) =>
      packFormat === 7 ? { maxInstanceScale: domainInstanceScale(sdfScales, { task }) } : undefined;
    const lodFiles = packFormat === 7 ? ["domain.oelod", "domain-v5.oelod"] : ["domain.oelod"];
    const packs = [],
      assets = [],
      jobs = [],
      packIds = new Map(),
      assetIds = new Map(),
      domains = options.checkpoint
        ? await loadOfflineGeometryCheckpoint(options.checkpoint, {
            catalog,
            cookerHash,
            geometryRecipe,
            materialInputs,
            store,
            mesh: options.mesh,
            lodFormat,
            lodFiles,
            domainCapacityBytes,
            signal: options.signal,
            onProgress: options.onProgress
          })
        : [];
    await mkdir(output, { recursive: true });
    const prepareDomains = async () => {
      if (!options.checkpoint) {
        const tasks = catalog.tasks.filter(
          (task) => options.mesh === undefined || task.mesh === options.mesh
        );
        const estimate = (task) =>
          Math.max(
            256 * 1024 ** 2,
            // Include the bounded per-group coverage BVH/triangle scratch and
            // the fine-first transition arrays, separately from retained LOD.
            136 * 1024 ** 2 +
              task.vertices * 320 +
              task.triangles * 208 +
              (task.boundaryWorkingBytes ?? 0) +
              task.views.reduce((sum, view) => sum + view.decodedBytes, 0)
          );
        const workerBytes = Math.max(256 * 1024 ** 2, ...tasks.map(estimate));
        const prepareBudget = offlineMemoryBudget(options.prepareMemoryBudget ?? assemblyMemoryBudget, undefined, options.systemReserveBytes);
        if (workerBytes > memoryLimit || workerBytes > prepareBudget) {
          throw new Error(`Native working set cannot be admitted: ${workerBytes} bytes required`);
        }
        const concurrency = Math.max(
          1,
          Math.min(
            options.prepareConcurrency ?? Math.min(13, Math.max(1, availableParallelism() - 2)),
            availableParallelism(),
            Math.floor(prepareBudget / (256 * 1024 ** 2))
          )
        );
        // Disk credits are independent of Native commit. One additional bounded
        // wave can await storage without retaining the compute workers.
        const outputTasks = concurrency * 2;
        const outputBudget = options.prepareOutputBudgetBytes ?? domainCapacityBytes * outputTasks;
        const pool = new NativeCookerPool(cooker, concurrency, options.signal, prepareBudget, memory);
        // Source reads are admitted separately from compute: concurrent large
        // reads from one rotational disk interleave seeks, and on 11-16 Zorah
        // imports of a few seconds each took up to ~190 s at 16-way.
        // Default 4: on 11-16 a few-second import took ~3 minutes at 16-way on one HDD.
        const importGate = createOfflineGate(options.importConcurrency ?? Math.min(4, concurrency));
        let completed = 0;
        try {
          const prepared = await scheduleOfflineAssembly(
            tasks,
            {
              concurrency,
              memoryBudget: prepareBudget,
              systemReserveBytes: options.systemReserveBytes,
              signal: options.signal,
              weight: estimate,
              order: estimate,
              outputWeight: () => domainCapacityBytes,
              outputBudget,
              outputTasks
            },
            async (task, ordinal, signal, workerBytes, releaseCompute) => {
              const usage = materialInputs.usages[task.material];
              const compatibility = materialInputs.compatibility[task.material];
              const liveMask =
                task.attributes.reduce(
                  (mask, name) =>
                    mask |
                    ({ POSITION: 1, NORMAL: 2, TANGENT: 4, TEXCOORD_0: 8, TEXCOORD_1: 16, COLOR_0: 32 }[
                      name
                    ] ?? 0),
                  3
                ) & usage.geometry.attributeMask;
              // Transport snapshot + exact selection locates the semantic import
              // result. Canonical identity remains the native hash, never this key.
              const importIndex = geometrySourceIndexDescriptor(
                task, usage, compatibility, cookerHash, catalog.sourceSnapshot, geometryRecipe
              );
              const importKey = actionKey({ schema: "eengine-action-v1", ...importIndex });
              if (await store.hasAction(importKey)) {
                releaseCompute();
                const indexed = await store.actionMetadata(importKey);
                const imported = indexed.value.imported;
                const descriptor = geometryImportDescriptor(
                  task,
                  usage,
                  compatibility,
                  cookerHash,
                  imported.canonicalHash,
                  geometryRecipe,
                  lodFormat(task)
                );
                if (indexed.value.lodKey !== actionKey({ schema: "eengine-action-v1", ...descriptor }))
                  throw new Error("Source import index has conflicting semantic identity");
                const lod = await store.action(
                  descriptor,
                  () => {
                    throw new Error("Indexed LOD output disappeared; refusing implicit producer replay");
                  },
                  { producer }
                );
                const lodBlob = lodOutputsByName(lod.outputs, lodFiles)?.[0];
                if (
          !lodBlob ||
                  lod.outputs.some((item) => item.bytes > domainCapacityBytes) ||
                  lodBlob.bytes > domainCapacityBytes
                )
                  throw new Error("Indexed LOD output exceeds its declared domain");
                options.onProgress?.({
                  phase: "prepare",
                  completed: ++completed,
                  total: tasks.length,
                  workerBytes: 0,
                  concurrency,
                  mesh: task.mesh,
                  primitive: task.primitive,
                  importReused: true
                });
                const domain = {
                  task,
                  usage,
                  compatibility,
                  liveMask,
                  imported: lod.value.imported,
                  lod,
                  lodBlob,
                  importExecutions: 0,
                  lodExecutions: 0
                };
                await domainCommitted(domain, ordinal);
                return domain;
              }
              const worker = await pool.acquire(workerBytes);
              let workerReleased = false;
              const releaseWorker = async () => {
                if (workerReleased) return;
                workerReleased = true;
                try {
                  if (!signal.aborted) await worker.run(["release"]);
                } finally {
                  worker.release();
                  releaseCompute();
                }
              };
              const cancel = () => {
                void pool.close(signal.reason);
              };
              signal.addEventListener("abort", cancel, { once: true });
              try {
                signal.throwIfAborted();
                await catalog.assertUnchanged();
                const imported = JSON.parse(
                  await importGate.run(() => worker.run([
                    input,
                    "--prepare-only",
                    "1",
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
                    ...usage.geometry.uvWeights.flatMap((weight, index) => [
                      `--uv-weight-${index}`,
                      String(weight)
                    ]),
                    "--memory-limit",
                    String(workerBytes)
                  ]), signal)
                );
                const descriptor = geometryImportDescriptor(
                  task,
                  usage,
                  compatibility,
                  cookerHash,
                  imported.canonicalHash,
                  geometryRecipe,
                  lodFormat(task)
                );
                let lodExecutions = 0;
                const taskStore = new AssetCompilerStore(store.root, signal);
                const lod = await taskStore.action(
                  descriptor,
                  async (work) => {
                    lodExecutions++;
                    activeLodBuilds++;
                    const threads = cookThreads ?? sharedTaskThreads(availableParallelism(), activeLodBuilds);
                    let value;
                    try {
                      value = JSON.parse(
                        await worker.run([
                          input,
                          "--prepared",
                          "1",
                          "--domain-output",
                          join(work, "domain.oelod"),
                          ...(packFormat === 7
                            ? [
                                "--pack-format",
                                "7",
                                "--domain-output-v5",
                                join(work, "domain-v5.oelod"),
                                "--max-instance-scale",
                                String(lodFormat(task).maxInstanceScale)
                              ]
                            : ["--pack-format", String(packFormat)]),
                          "--memory-limit",
                          String(workerBytes),
                          "--domain-bytes",
                          String(domainCapacityBytes),
                          "--threads",
                          String(threads),
                          ...offlineGeometryRecipeArgs(geometryRecipe)
                        ])
                      );
                    } finally {
                      activeLodBuilds--;
                    }
                    await releaseWorker();
                    return { files: lodFiles, value: { ...value, imported } };
                  },
                  { deferCommit: true, onCacheHit: releaseWorker, producer }
                );
                const lodBlob = lodOutputsByName(lod.outputs, lodFiles)?.[0];
                if (!lodBlob || lod.outputs.some((item) => item.bytes > domainCapacityBytes))
                  throw new Error("Cooked domain exceeds capacity or changed its outputs");
                await taskStore.geometryIndex(
                  importIndex,
                  { imported: lod.value.imported, lodKey: lod.key },
                  producer
                );
                await catalog.assertUnchanged();
                options.onProgress?.({
                  phase: "prepare",
                  completed: ++completed,
                  total: tasks.length,
                  workerBytes,
                  concurrency,
                  mesh: task.mesh,
                  primitive: task.primitive
                });
                const domain = {
                  task,
                  usage,
                  compatibility,
                  liveMask,
                  imported: lod.value.imported,
                  lod,
                  lodBlob,
                  importExecutions: 1,
                  lodExecutions
                };
                await domainCommitted(domain, ordinal);
                return domain;
              } finally {
                signal.removeEventListener("abort", cancel);
                await releaseWorker();
              }
            }
          );
          await store.flush();
          domains.push(...prepared);
        } catch (error) {
          await pool.close(error);
          throw error;
        } finally {
          await pool.close();
        }
      }
    };
    if (options.prepareOnly) {
      await prepareDomains();
      await catalog.assertSnapshot();
      geometrySucceeded = true;
      return createOfflineGeometryCheckpoint({
        sourceSnapshot: catalog.sourceSnapshot,
        cookerHash,
        geometryRecipe,
        tasks: domains.map((domain) => ({
          task: domain.task,
          lodKey: domain.lod.key,
          lodBlob: domain.lodBlob
        }))
      });
    }
    // Authoring tasks are bounded import domains, not deployment products. Keep
    // independent asset/hierarchy/query domains inside a bounded compatible pack.
    // A checkpoint retains its original domain producer identity. A separately
    // versioned assembly tool can consume those authenticated domains without
    // pretending that the producer binary or LOD result has changed identity.
    const assemblyCooker = options.assemblyCooker ?? cooker;
    const assemblyCookerHash =
      assemblyCooker === cooker ? cookerHash : await hashFile(assemblyCooker, options.signal);
    const groups = [];
    const prototypes = [];
    let built = 0;
    // MASK materials contribute SDF distance only where their alpha reaches the cutoff (GI P2-1b).
    const maskCoverages = await offlineMaskCoverages({ catalog, materialInputs, store, signal: options.signal });
    const assemblyPool = new NativeCookerPool(
      assemblyCooker,
      assemblyConcurrency,
      options.signal,
      assemblyMemoryBudget,
      memory
    );
    const buildPrototype = async (group, groupIndex, signal, commitLimit) => {
      const progress = { phase: "assemble", group: groupIndex, completed: built, total: groups.length };
      options.onProgress?.({ ...progress, stage: "start" });
      const descriptor = geometryAssemblyDescriptor(
        assemblyCookerHash,
        group.flatMap((domain) => (packFormat === 7 ? lodOutputsByName(domain.lod.outputs, lodFiles).map((item) => item.id) : [domain.lodBlob.id])),
        geometryRecipe,
        group.map((domain) => domainInstanceScale(sdfScales, domain)),
        group.map((domain) => domainMaskCoverage(maskCoverages, domain)),
        packFormat
      );
      const assemblyStore = new AssetCompilerStore(assemblyRoot, signal);
      const lodStore = new AssetCompilerStore(store.root, signal);
      const action = await assemblyStore.action(
        descriptor,
        async (work) => {
          toolLease.assert();
          const list = join(work, "domains.txt");
          for (let index = 0; index < group.length; index++) {
            const domain = group[index];
            const source = await lodStore.extent(domain.lodBlob.id, domain.lodBlob.bytes, (event) =>
              options.onProgress?.({ ...progress, stage: "verify-lod", ...event })
            );
            if (/[\t\r\n]/.test(source.path)) throw new Error("Invalid domain extent path");
            group[index].assemblyExtent = source;
            if (packFormat === 7) {
              const v5 = lodOutputsByName(domain.lod.outputs, lodFiles)[1];
              const extent = await lodStore.extent(v5.id, v5.bytes, (event) =>
                options.onProgress?.({ ...progress, stage: "verify-lod", ...event })
              );
              if (/[\t\r\n]/.test(extent.path)) throw new Error("Invalid domain extent path");
              group[index].assemblyExtentV5 = extent;
            }
            group[index].maskCoveragePath = await stageDomainMaskCoverage(maskCoverages, domain, store, work);
            if (/[\t\r\n]/.test(group[index].maskCoveragePath)) throw new Error("Invalid MASK coverage path");
          }
          await writeFile(
            list,
            group
              .map((domain) => {
                const source = domain.assemblyExtent;
                const scale = String(domainInstanceScale(sdfScales, domain));
                // Columns: offset, bytes, max instance scale, MASK coverage ('-' when none), path.
                const head = source.offset + "\t" + source.bytes + "\t" + scale + "\t" + domain.maskCoveragePath + "\t";
                if (packFormat !== 7) return head + source.path;
                // OEGPACK 7 adds the V5 domain extent before the V4 path (OegPackWriter.cpp CookDomainListV7).
                const v5 = domain.assemblyExtentV5;
                return head + v5.offset + "\t" + v5.bytes + "\t" + v5.path + "\t" + source.path;
              })
              .join("\n") + "\n"
          );
          const worker = await assemblyPool.acquire(commitLimit);
          let result;
          const cancel = () => {
            void assemblyPool.close(signal.reason);
          };
          signal.addEventListener("abort", cancel, { once: true });
          try {
            signal.throwIfAborted();
            result = JSON.parse(
              await worker.run([
                list,
                "--domain-list",
                "1",
                "--pack-format", String(packFormat),
                "--out",
                work,
                "--threads",
                String(compressionConcurrency),
                // The mesh SDF is the CPU-bound part of assembly and its bytes never depend on the thread count.
                "--sdf-threads",
                String(Math.max(1, Math.floor(availableParallelism() / assemblyConcurrency))),
                "--memory-limit",
                String(commitLimit),
                "--domain-bytes",
                String(Math.min(domainCapacityBytes, commitLimit)),
                ...offlineGeometryRecipeArgs(geometryRecipe)
              ])
            );
          } finally {
            signal.removeEventListener("abort", cancel);
            try {
              if (!signal.aborted) await worker.run(["release"]);
            } finally {
              worker.release();
            }
          }
          const local = JSON.parse(await readFile(join(work, "prototype.json"), "utf8"));
          if (local.domains.length !== group.length || local.packs.length !== 1)
            throw new Error("Prototype action changed its domain dictionary");
          return { files: ["prototype.json", ...local.packs.map((pack) => pack.uri)], value: result };
        },
        { producer: assemblyProducer }
      );
      built++;
      options.onProgress?.({
        phase: "assemble",
        group: groupIndex,
        stage: "built",
        completed: built,
        total: groups.length,
        lodBytes: group.reduce((sum, domain) => sum + domain.lodBlob.bytes, 0),
        reused: action.reused,
        reservedBytes: commitLimit,
        peakWorkingBytes: action.value.peakWorkingBytes
      });
      return action;
    };
    // Cohorts use only authored task metadata, so arrival order cannot change
    // the product layout. Each ready cohort is split by actual LOD extents/bounds.
    const tasks = catalog.tasks.filter((task) => options.mesh === undefined || task.mesh === options.mesh);
    const { cohorts, cohortByTask } = cohortOfflineGeometry(tasks, materialInputs);
    const actionByGroup = new Map();
    const assembly = new OfflineDependencyAssembly(
      assemblyConcurrency,
      async ({ group, key }) => {
        const commit = offlineAssemblyCommit(group, memoryLimit, compressionConcurrency, options.assemblyBaseBytes);
        const action = await buildPrototype(group, key, options.signal, commit);
        actionByGroup.set(group, action);
      },
      (error) => pipelineCancellation.abort(error)
    );
    domainCommitted = async (domain, ordinal) => {
      const cohort = cohortByTask.get(ordinal);
      cohort.domains[cohort.ordinals.indexOf(ordinal)] = domain;
      if (++cohort.ready !== cohort.ordinals.length) return;
      // Only a durable segment may become an assembly dependency. Flush is
      // shared by the segment writer, never a separate payload copy per task.
      await store.flush();
      options.signal.throwIfAborted();
      cohort.groups = groupOfflineGeometry(cohort.domains, prototypeTargetBytes);
      for (let local = 0; local < cohort.groups.length; local++)
        assembly.push({ group: cohort.groups[local], key: cohort.ordinal + "/" + local });
    };
    try {
      if (options.checkpoint) {
        const ready = groupOfflineGeometry(domains, prototypeTargetBytes);
        cohorts.length = 0;
        cohorts.push({ groups: ready });
        for (let index = 0; index < ready.length; index++) assembly.push({ group: ready[index], key: index });
      } else await prepareDomains();
      await assembly.drain();
      for (const cohort of cohorts) groups.push(...cohort.groups);
    } catch (error) {
      pipelineCancellation.abort(error);
      await assemblyPool.close(error);
      await assembly.drain().catch(() => {});
      throw error;
    } finally {
      await assemblyPool.close();
    }
    const actions = groups.map((group) => actionByGroup.get(group));
    for (const [groupIndex, group] of groups.entries()) {
      const action = actions[groupIndex];
      const manifest = action.outputs.find((item) => item.name === "prototype.json");
      if (!manifest) throw new Error("Assembly has no authenticated prototype dictionary");
      const local = JSON.parse(await assemblyRootStore.readBlob(manifest.id, manifest.bytes));
      mergeOfflineGeometryPrototype(
        { packs, assets, prototypes, packIds, assetIds },
        group,
        action,
        local,
        catalog.document.materials?.length ?? 0
      );
      options.onProgress?.({
        phase: "assemble",
        stage: "complete",
        completed: groupIndex + 1,
        total: groups.length
      });
      for (const [ordinal, domain] of group.entries()) {
        const { task, usage, imported, lod, lodBlob } = domain;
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
          semanticGeometryHash: imported.canonicalHash,
          workingGeometryBytes: imported.workingGeometryBytes,
          canonicalBytes: 0,
          actionKey: action.key,
          reused: lod.reused,
          lodActionKey: lod.key,
          lodBlob: lodBlob.id,
          lodBytes: lodBlob.bytes,
          importMs: imported.importMs,
          importExecutions: domain.importExecutions,
          lodExecutions: domain.lodExecutions,
          assemblyReused: action.reused,
          attributeMask: sourceMask,
          cookAttributeMask: sourceMask & usage.geometry.attributeMask,
          runtimeAttributeMask: sourceMask & usage.geometry.attributeMask,
          lodAttributeMask: sourceMask & usage.geometry.attributeMask & ~4,
          topologyAttributeMask:
            usage.geometry.normalUvSet < 0
              ? 0
              : sourceMask & (4 | (usage.geometry.normalUvSet === 0 ? 8 : 16)),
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
            imported.peakWorkingBytes,
            lod.value.peakWorkingBytes
          )
        });
      }
    }
    const placementSource = options.catalog ? catalog.placements :
      await snapshotOfflinePlacements(output, catalog.placements, options.signal);
    const modelPlacements = offlineGeometryPlacements(prototypes, placementSource, options.mesh);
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
      geometryRecipe,
      packFormat,
      sourceTriangles: result.sourceTriangles,
      peakWorkingBytes: result.peakWorkingBytes
    });
    await writeOfflineSourceMap(output, modelPlacements, options.signal);
    geometrySucceeded = true;
    return result;
  } finally {
    try {
      if (assemblyProducer && assemblyProducer !== producer) await assemblyProducer.close(!geometrySucceeded);
      await producer?.close(!geometrySucceeded);
    } finally {
      await toolLease?.close();
      if (!options.catalog) await catalog.close();
    }
  }
}
