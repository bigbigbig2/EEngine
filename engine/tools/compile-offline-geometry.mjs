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
  // File admission is not a resident-memory estimate. Native process commit
  // remains independently bounded; large single domains never attract siblings.
  const domainCapacityBytes = options.domainCapacityBytes ?? Math.min(memoryLimit, 512 * 1024 ** 2);
  const prototypeTargetBytes = options.prototypeTargetBytes ?? Math.min(domainCapacityBytes, 512 * 1024 ** 2);
  if (!Number.isSafeInteger(domainCapacityBytes) || domainCapacityBytes < 1 || domainCapacityBytes > memoryLimit)
    throw new Error("Invalid cooked domain capacity; it must fit the Native memory budget");
  if (!Number.isSafeInteger(prototypeTargetBytes) || prototypeTargetBytes < 1 || prototypeTargetBytes > domainCapacityBytes)
    throw new Error("Invalid prototype input target; it must fit the cooked domain capacity");
  const packs = [],
    assets = [],
    jobs = [],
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
    let canonicalExecutions = 0,
      lodExecutions = 0;
    const canonical = await store.action(
      {
        stage: "geometry-import-semantic-v3",
        tools: { importer: cookerHash },
        profile: "exact",
        inputs: [await catalog.semanticInput(task, liveMask)],
        recipe: {
          alphaMode: compatibility.alphaMode,
          twoSided: compatibility.twoSided,
          mask: liveMask,
          normalUvSet: usage.geometry.normalUvSet,
          uvWeights: usage.geometry.uvWeights.map((weight, index) =>
            liveMask & (index < 2 ? 8 : 16) ? weight : 0
          )
        },
        dependencies: []
      },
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
      group.reduce((sum, item) => sum + item.lodBlob.bytes, 0) + domain.lodBlob.bytes > prototypeTargetBytes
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
        stage: "geometry-prototype-assembly-v4",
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
              String(memoryLimit),
              "--domain-bytes",
              String(domainCapacityBytes)
            ],
            { signal: options.signal }
          )
        );
        const local = JSON.parse(await readFile(join(work, "prototype.json"), "utf8"));
        if (local.domains.length !== group.length || local.packs.length !== 1)
          throw new Error("Prototype action changed its domain dictionary");
        return { files: ["prototype.json", ...local.packs.map((pack) => pack.uri)], value: result };
      }
    );
    const directory = join(output, "geometry", action.key);
    await store.materialize(action, directory);
    const local = JSON.parse(await readFile(join(directory, "prototype.json"), "utf8"));
    const packMap = [];
    for (const pack of local.packs) {
      await store.materialize(
        { outputs: action.outputs.filter((item) => item.name === pack.uri) },
        join(output, "geometry", pack.packId)
      );
      let index = packIds.get(pack.packId);
      if (index === undefined) {
        index = packs.length;
        packIds.set(pack.packId, index);
        packs.push({ ...pack, uri: `geometry/${pack.packId}/${pack.uri}` });
      }
      packMap.push(index);
    }
    const localAssets = local.assets.map((asset) => {
      const assetKey = `${packMap[asset.pack]}/${asset.assetRecordIndex}`;
      let index = assetIds.get(assetKey);
      if (index === undefined) {
        index = assets.length;
        assetIds.set(assetKey, index);
        assets.push({ ...asset, pack: packMap[asset.pack] });
      }
      return index;
    });
    prototypes.push({
      mesh: group[0].task.mesh,
      domains: group.map((domain, slot) => ({
        asset: localAssets[local.domains[slot].asset],
        // The pack's independent geometry domain uses slot 0. The prototype
        // dictionary maps that domain to a model-local concrete binding, once.
        materialSlot: slot,
        material:
          domain.task.material === invalid ? (catalog.document.materials?.length ?? 0) : domain.task.material,
        sourcePrimitive: domain.task.primitive
      }))
    });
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
  const modelPlacements = [],
    prototypesByMesh = new Map();
  for (let prototype = 0; prototype < prototypes.length; prototype++) {
    const mesh = prototypes[prototype].mesh;
    let list = prototypesByMesh.get(mesh);
    if (!list) prototypesByMesh.set(mesh, (list = []));
    list.push(prototype);
  }
  for (const placement of catalog.placements)
    for (const prototype of prototypesByMesh.get(placement.mesh) ?? [])
      modelPlacements.push({
        prototype,
        flags: placement.flags,
        transform: placement.transform,
        node: placement.node,
        ordinal: placement.ordinal
      });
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
