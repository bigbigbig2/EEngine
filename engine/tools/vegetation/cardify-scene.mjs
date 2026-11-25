/**
 * Card geometrization over every MASK primitive of a scene (vegetation M1-3).
 *
 *   node engine/tools/vegetation/cardify-scene.mjs <scene.gltf> <coverage-dir> <out-dir>
 *        [--threads N] [--meshes 1,2] [--iou-target 0.975] [--world-tolerance 0.00025] [--max-growth 8]
 *
 * For each (mesh, primitive) whose material has a reducible coverage descriptor: export the
 * canonical prototype (asset-core --canonical-output) and cardify it (asset-core cardify).
 * Contour tolerance per material = max(the largest TOLERANCE_LADDER step whose area-weighted
 * IoU stays at or above the target, the world floor / texel size).
 * Mode per material (decision log M1-3, design §5.4):
 *   "part"         growth <= maxGrowth: the MASK domain is replaced for the whole part DAG;
 *   "coarse-layer" otherwise: the part keeps MASK (finest two DAG levels only, I6) and the
 *                  assembly / patch coarse layer is built from geometry cardified at the
 *                  proxy error (M1-4).
 * Writes cardify-report.json (tolerance, ladder trace, mode, growth unique and by placement).
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NATIVE_COOKER_PATH } from "../native-compiler.mjs";

export const TOLERANCE_LADDER = Object.freeze([0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3]);
export const DEFAULT_IOU_TARGET = 0.975;
/** 0.25 mm: a quarter pixel at 1 m (1080p, 60° vertical FOV), the nearest expected view. */
export const DEFAULT_WORLD_TOLERANCE_METRES = 0.00025;
export const DEFAULT_MAX_PART_GROWTH = 8;
/**
 * M2-0-10 gates (calibrated on Pine, docs/performance/vegetation.md §2.11). A part-mode material
 * replaces MASK in every DAG level, so its area-weighted IoU at the chosen tolerance must reach
 * the floor; coarse-layer materials keep MASK in the part and are gated by the proxy error (M1-4).
 * The unique MASK-domain growth after mode selection must stay within the scene budget.
 */
export const DEFAULT_PART_IOU_FLOOR = 0.95;
export const DEFAULT_MAX_SCENE_GROWTH = 4;

/** Largest ladder step whose IoU reaches the target, or null (rows must follow ladder order). */
export function chooseLadderStep(ladder, iouTarget) {
  let chosen = null;
  for (const row of ladder) {
    if (row.iou < iouTarget) break;
    chosen = row.tolerance;
  }
  return chosen;
}

export const selectMode = (growth, maxGrowth = DEFAULT_MAX_PART_GROWTH) => (growth <= maxGrowth ? "part" : "coarse-layer");

/** Every violated gate as "what: actual vs threshold"; empty when the cook may proceed. */
export function cardifyTargetViolations(report, { partIouFloor = DEFAULT_PART_IOU_FLOOR, maxSceneGrowth = DEFAULT_MAX_SCENE_GROWTH } = {}) {
  const failures = [];
  for (const m of report.materials)
    if (m.mode === "part" && !(m.iou >= partIouFloor))
      failures.push(`${m.name}: part-mode IoU ${m.iou.toFixed(4)} < floor ${partIouFloor} (tolerance ${m.tolerance}, effective ${m.effectiveToleranceTexels.toFixed(2)} texel)`);
  if (!(report.growth <= maxSceneGrowth))
    failures.push(`MASK-domain growth x${report.growth.toFixed(3)} > budget x${maxSceneGrowth}`);
  return failures;
}

function run(args) {
  return new Promise((accept, reject) => {
    const child = spawn(NATIVE_COOKER_PATH, args, { windowsHide: true });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? accept(JSON.parse(out.trim().split("\n").pop())) : reject(new Error(`cooker ${args[0]} exit ${code}: ${err.trim()}`)));
  });
}

const sum = (rows, f) => rows.reduce((s, r) => s + f(r), 0);
const areaWeightedIou = (rows) => sum(rows, (r) => r.iou * r.sourceAreaTexels) / Math.max(1e-9, sum(rows, (r) => r.sourceAreaTexels));

/**
 * Quantile (default p95) of the uniform scale (max column length) of every placement of each
 * mesh: node world matrix × EXT_mesh_gpu_instancing SCALE. The largest instances need the
 * finest local tolerance; quantile 1 gives the maximum.
 */
export async function placementScales(gltf, gltfPath, quantile = 0.95) {
  const scales = new Map();
  const add = (mesh, s) => { let l = scales.get(mesh); if (!l) scales.set(mesh, (l = [])); l.push(s); };
  const handles = new Map();
  const readFloats = async (accessorIndex) => {
    const a = gltf.accessors[accessorIndex], v = gltf.bufferViews[a.bufferView];
    const width = { VEC3: 3, VEC4: 4 }[a.type];
    const stride = v.byteStride ?? width * 4;
    const uri = gltf.buffers[v.buffer].uri;
    let handle = handles.get(uri);
    if (!handle) handles.set(uri, (handle = await open(join(dirname(gltfPath), decodeURIComponent(uri)), "r")));
    const bytes = Buffer.alloc(stride * (a.count - 1) + width * 4);
    await handle.read(bytes, 0, bytes.length, (v.byteOffset ?? 0) + (a.byteOffset ?? 0));
    return Array.from({ length: a.count }, (_, i) => Array.from({ length: width }, (_, k) => bytes.readFloatLE(i * stride + k * 4)));
  };
  const columnScale = (m) => Math.max(Math.hypot(m[0], m[1], m[2]), Math.hypot(m[4], m[5], m[6]), Math.hypot(m[8], m[9], m[10]));
  const nodeScale = (node) => node.matrix ? columnScale(node.matrix) : Math.max(...(node.scale ?? [1, 1, 1]).map(Math.abs));
  // Instanced Pine nodes sit at the scene root; nested nodes inherit their parents' scale.
  const parentScale = new Map();
  const visit = (index, s) => {
    const node = gltf.nodes[index];
    const own = s * nodeScale(node);
    parentScale.set(index, own);
    for (const child of node.children ?? []) visit(child, own);
  };
  for (const root of gltf.scenes[gltf.scene ?? 0].nodes) visit(root, 1);
  for (const [index, node] of gltf.nodes.entries()) {
    if (node.mesh === undefined || !parentScale.has(index)) continue;
    const base = parentScale.get(index);
    const scale = node.extensions?.EXT_mesh_gpu_instancing?.attributes?.SCALE;
    if (scale === undefined) add(node.mesh, base);
    else for (const s of await readFloats(scale)) add(node.mesh, base * Math.max(...s.map(Math.abs)));
  }
  for (const handle of handles.values()) await handle.close();
  return new Map([...scales].map(([mesh, list]) => {
    list.sort((a, b) => a - b);
    return [mesh, list[Math.min(list.length - 1, Math.floor(list.length * quantile))]];
  }));
}

export async function cardifyScene(gltfPath, coverageDir, outDir, {
  threads = 8, meshes = null, iouTarget = DEFAULT_IOU_TARGET,
  worldTolerance = DEFAULT_WORLD_TOLERANCE_METRES, maxGrowth = DEFAULT_MAX_PART_GROWTH,
  partIouFloor = DEFAULT_PART_IOU_FLOOR, maxSceneGrowth = DEFAULT_MAX_SCENE_GROWTH
} = {}) {
  const gltf = JSON.parse(await readFile(gltfPath, "utf8"));
  const coverage = JSON.parse(await readFile(join(coverageDir, "coverage-descriptors.json"), "utf8"));
  const byMaterial = new Map(coverage.descriptors.filter((d) => d.reducible).map((d) => [d.material, d]));
  const placements = new Map();
  for (const node of gltf.nodes ?? []) {
    if (node.mesh === undefined) continue;
    const attributes = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
    const count = attributes ? gltf.accessors[attributes.TRANSLATION ?? attributes.ROTATION ?? attributes.SCALE].count : 1;
    placements.set(node.mesh, (placements.get(node.mesh) ?? 0) + count);
  }
  const scales = await placementScales(gltf, gltfPath);
  await mkdir(join(outDir, "prototypes"), { recursive: true });
  const primitives = [];
  for (const [mesh, m] of gltf.meshes.entries()) {
    if (meshes && !meshes.has(mesh)) continue;
    m.primitives.forEach((p, primitive) => {
      if (byMaterial.has(p.material)) primitives.push({ mesh, primitive, material: p.material, name: m.name });
    });
  }
  for (const item of primitives) {
    item.source = join(outDir, "prototypes", `m${item.mesh}-p${item.primitive}.canonical`);
    item.output = join(outDir, "prototypes", `m${item.mesh}-p${item.primitive}.cardified`);
    item.placements = placements.get(item.mesh) ?? 0;
    item.worldScale = scales.get(item.mesh) ?? 1;
    if (!existsSync(item.source))
      await run([gltfPath, "--canonical-output", item.source, "--mesh", String(item.mesh), "--primitive", String(item.primitive)]);
  }
  const scratch = join(outDir, "calibration.tmp");
  const cardify = (item, tolerance, output) =>
    run(["cardify", item.source, join(coverageDir, byMaterial.get(item.material).file), output, "--tolerance", String(tolerance),
      "--world-tolerance", String(worldTolerance), "--world-min-area", String((2 * worldTolerance) ** 2),
      "--world-scale", String(item.worldScale), "--threads", String(threads)]);

  const materials = [];
  const results = [];
  for (const [material, descriptor] of byMaterial) {
    const items = primitives.filter((p) => p.material === material);
    if (!items.length) continue;
    const ladder = [];
    let chosen = null;
    for (const tolerance of TOLERANCE_LADDER) {
      const rows = [];
      for (const item of items) rows.push((await cardify(item, tolerance, scratch)).report);
      const iou = areaWeightedIou(rows);
      ladder.push({ tolerance, iou: Number(iou.toFixed(5)), growth: Number((sum(rows, (r) => r.outputTriangles) / sum(rows, (r) => r.sourceTriangles)).toFixed(3)) });
      if (iou < iouTarget) break;
    }
    chosen = chooseLadderStep(ladder, iouTarget);
    // No step reaches the target: the finest step is the only candidate, and the part-mode IoU
    // floor below decides whether the cook may proceed (M2-0-10; no silent acceptance).
    const tolerance = chosen ?? TOLERANCE_LADDER[0];
    const rows = [];
    for (const item of items) {
      const report = (await cardify(item, tolerance, item.output)).report;
      rows.push(report);
      results.push({ mesh: item.mesh, primitive: item.primitive, material, name: item.name, placements: item.placements,
        worldScale: item.worldScale, tolerance, ...report });
    }
    const source = sum(rows, (r) => r.sourceTriangles), output = sum(rows, (r) => r.outputTriangles);
    const placedRows = results.filter((r) => r.material === material);
    const placedSource = sum(placedRows, (r) => r.sourceTriangles * r.placements), placedOutput = sum(placedRows, (r) => r.outputTriangles * r.placements);
    const growth = output / source;
    const entry = {
      material, name: descriptor.name, primitives: items.length, tolerance, meetsIouTarget: chosen !== null,
      mode: selectMode(growth, maxGrowth),
      sourceTriangles: source, outputTriangles: output, growth,
      placedGrowth: placedSource ? placedOutput / placedSource : null, iou: areaWeightedIou(rows),
      minPrimitiveIou: Math.min(...rows.map((r) => r.iou)), sourceAreaTexels: sum(rows, (r) => r.sourceAreaTexels),
      outputAreaTexels: sum(rows, (r) => r.outputAreaTexels),
      texelWorldMetres: sum(rows, (r) => r.texelWorldMetres * r.sourceAreaTexels) / Math.max(1e-9, sum(rows, (r) => r.sourceAreaTexels)),
      effectiveToleranceTexels: Math.max(...rows.map((r) => r.effectiveToleranceTexels)), ladder
    };
    materials.push(entry);
    console.log(`${entry.name.padEnd(20)} ${entry.mode.padEnd(12)} tol ${tolerance} (eff ${entry.effectiveToleranceTexels.toFixed(2)}, texel ${(entry.texelWorldMetres * 1000).toFixed(3)} mm)  x${growth.toFixed(2)} (placed x${(entry.placedGrowth ?? 0).toFixed(2)})  IoU ${entry.iou.toFixed(4)}  area kept ${(100 * entry.outputAreaTexels / entry.sourceAreaTexels).toFixed(1)}%`);
  }
  await rm(scratch, { force: true });
  const partMaterials = materials.filter((m) => m.mode === "part");
  const allSource = sum(materials, (m) => m.sourceTriangles);
  const report = {
    schema: "eengine-vegetation-cardify-report-v2", gltf: gltfPath, coverage: coverageDir, iouTarget, toleranceLadder: TOLERANCE_LADDER,
    worldToleranceMetres: worldTolerance, maxPartGrowth: maxGrowth,
    sourceTriangles: allSource, outputTriangles: sum(materials, (m) => m.outputTriangles),
    // Unique MASK-domain triangles after M1-3: part-mode materials cardified, coarse-layer ones unchanged.
    partModeTriangles: sum(partMaterials, (m) => m.outputTriangles) + sum(materials.filter((m) => m.mode !== "part"), (m) => m.sourceTriangles),
    materials, primitives: results
  };
  report.growthAllCardified = report.outputTriangles / Math.max(1, allSource);
  report.growth = report.partModeTriangles / Math.max(1, allSource);
  report.gates = { partIouFloor, maxSceneGrowth };
  report.failures = cardifyTargetViolations(report, report.gates);
  await writeFile(join(outDir, "cardify-report.json"), JSON.stringify(report, null, 2));
  if (report.failures.length) throw new Error(`cardify targets not met:\n  ${report.failures.join("\n  ")}`);
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [gltfArg, coverageArg, outArg, ...rest] = process.argv.slice(2);
  if (!gltfArg || !coverageArg || !outArg) throw new Error("usage: cardify-scene.mjs <scene.gltf> <coverage-dir> <out-dir> [--threads N] [--meshes 1,2] [--iou-target X]");
  const option = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  const report = await cardifyScene(resolve(gltfArg), resolve(coverageArg), resolve(outArg), {
    threads: Number(option("--threads") ?? 8),
    meshes: option("--meshes") ? new Set(option("--meshes").split(",").map(Number)) : null,
    iouTarget: Number(option("--iou-target") ?? DEFAULT_IOU_TARGET),
    worldTolerance: Number(option("--world-tolerance") ?? DEFAULT_WORLD_TOLERANCE_METRES),
    maxGrowth: Number(option("--max-growth") ?? DEFAULT_MAX_PART_GROWTH),
    partIouFloor: Number(option("--part-iou-floor") ?? DEFAULT_PART_IOU_FLOOR),
    maxSceneGrowth: Number(option("--max-scene-growth") ?? DEFAULT_MAX_SCENE_GROWTH)
  });
  console.log(`MASK triangles ${report.sourceTriangles} -> ${report.partModeTriangles} with mode selection (x${report.growth.toFixed(2)}); all cardified x${report.growthAllCardified.toFixed(2)}`);
}
