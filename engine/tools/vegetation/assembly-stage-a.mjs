/**
 * Vegetation stage A, assembly part (M1-4): parts, part split, coarse-layer DAG, PART_PROXY.
 *
 *   node engine/tools/vegetation/assembly-stage-a.mjs <scene.gltf> <manifest-dir> <cardify-dir> <coverage-dir> <out-dir>
 *        [--assemblies pine_01,pine_02] [--layout <layout-dir> [--patch-every N]] [--threads N]
 *
 * With --layout (cells.mjs output) the scatter patches are added as `patch` records: every
 * placement × primitive is a part instance of the shared prototype (no merging). --patch-every N
 * keeps every N-th patch (a deterministic sample for measurement); --assemblies none skips the
 * manifest assemblies.
 *
 * Part geometry per (mesh, primitive): MASK materials in "part" mode use the cardified prototype
 * (cardify-scene.mjs); "coarse-layer" MASK materials keep the MASK prototype and pass their
 * coverage image so the coarse layer is cardified at the proxy error; everything else uses the
 * canonical prototype (exported here with asset-core --canonical-output when missing).
 * Writes job.txt and runs `eengine-asset-cooker vegetation-assembly`, which writes
 * assembly-report.json (per assembly and material domain: part instances, coarse levels,
 * root clusters, invariant checks).
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NATIVE_COOKER_PATH } from "../native-compiler.mjs";

function run(args, { stream = false } = {}) {
  return new Promise((accept, reject) => {
    const child = spawn(NATIVE_COOKER_PATH, args, { windowsHide: true });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => { err += d; if (stream) process.stderr.write(d); });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? accept(out) : reject(new Error(`cooker ${args[0]} exit ${code}: ${err.trim().split("\n").slice(-5).join("\n")}`))));
  });
}

const affine12 = (m) => [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10], m[12], m[13], m[14]];

// M2-0-5: component transforms are written as f32 bit patterns (`0x` + 8 hex digits) so the cooker
// reads back exactly the same bits (−0 and subnormals included); decimal text only kept the value.
const f32BitsView = new DataView(new ArrayBuffer(4));
export function f32BitsText(v) {
  f32BitsView.setFloat32(0, v, true);
  return `0x${f32BitsView.getUint32(0, true).toString(16).padStart(8, "0")}`;
}
export function parseF32Text(token) {
  if (/^0[xX][0-9a-fA-F]{8}$/.test(token)) {
    f32BitsView.setUint32(0, Number.parseInt(token.slice(2), 16), true);
    return f32BitsView.getFloat32(0, true);
  }
  return Math.fround(Number(token));
}
export const componentLine = (part, m12) => `c ${part} ${m12.map(f32BitsText).join(" ")}`;

function transformedBox(gltf, mesh, primitive, m) {
  const a = gltf.accessors[gltf.meshes[mesh].primitives[primitive].attributes.POSITION];
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let corner = 0; corner < 8; ++corner) {
    const p = [0, 1, 2].map((k) => (corner >> k) & 1 ? a.max[k] : a.min[k]);
    for (let r = 0; r < 3; ++r) {
      const v = m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r];
      min[r] = Math.min(min[r], v);
      max[r] = Math.max(max[r], v);
    }
  }
  return { min, max };
}

export async function assemblyStageA(gltfPath, manifestDir, cardifyDir, coverageDir, outDir,
  { assemblies: only = null, threads = 8, layoutDir = null, patchEvery = 1, packDir = null } = {}) {
  const gltf = JSON.parse(await readFile(gltfPath, "utf8"));
  const manifest = JSON.parse(await readFile(join(manifestDir, "assembly-manifest.json"), "utf8"));
  const cardify = JSON.parse(await readFile(join(cardifyDir, "cardify-report.json"), "utf8"));
  const coverage = JSON.parse(await readFile(join(coverageDir, "coverage-descriptors.json"), "utf8"));
  const modeOf = new Map(cardify.materials.map((m) => [m.material, m.mode]));
  const coverageOf = new Map(coverage.descriptors.filter((d) => d.reducible).map((d) => [d.material, join(coverageDir, d.file)]));
  await mkdir(join(outDir, "prototypes"), { recursive: true });

  const partIds = new Map();
  const partLines = [];
  const partFor = async (mesh, primitive) => {
    const key = `${mesh}/${primitive}`;
    if (partIds.has(key)) return partIds.get(key);
    const material = gltf.meshes[mesh].primitives[primitive].material;
    const mode = modeOf.get(material);
    const cardified = join(cardifyDir, "prototypes", `m${mesh}-p${primitive}.cardified`);
    const canonicalFromCardify = join(cardifyDir, "prototypes", `m${mesh}-p${primitive}.canonical`);
    let path, cov = "-";
    if (mode === "part") path = cardified;
    else if (mode === "coarse-layer") { path = canonicalFromCardify; cov = coverageOf.get(material); }
    else {
      path = join(outDir, "prototypes", `m${mesh}-p${primitive}.canonical`);
      if (!existsSync(path)) await run([gltfPath, "--canonical-output", path, "--mesh", String(mesh), "--primitive", String(primitive)]);
    }
    if (!existsSync(path)) throw new Error(`Missing part prototype ${path}; run cardify-scene.mjs first`);
    const id = partIds.size;
    partIds.set(key, id);
    partLines.push(`part ${id} ${material ?? 4294967295} ${path} ${cov}`);
    return id;
  };

  // plantScale (job field 3): largest column scale of any plant placement of the assembly, so the
  // cooker's quantization step (0.125 mm ÷ max placement scale, §3.5) holds in world space.
  const plantRows = await readFile(join(manifestDir, manifest.plants.uri));
  const plantScaleOf = new Map();
  for (let i = 0; i < manifest.plants.count; ++i) {
    const at = i * 96;
    const index = plantRows.readUInt32LE(at);
    let s = 0;
    for (let c = 0; c < 3; ++c) s = Math.max(s, Math.hypot(...[0, 1, 2].map((r) => plantRows.readFloatLE(at + 32 + (c * 4 + r) * 4))));
    plantScaleOf.set(index, Math.max(plantScaleOf.get(index) ?? 0, s));
  }
  const assemblyLines = [];
  for (const [assemblyIndex, assembly] of manifest.assemblies.entries()) {
    if (only && !only.has(assembly.name)) continue;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const components = [];
    for (const part of assembly.parts) {
      const box = transformedBox(gltf, part.mesh, part.primitive, part.transform);
      for (let k = 0; k < 3; ++k) { min[k] = Math.min(min[k], box.min[k]); max[k] = Math.max(max[k], box.max[k]); }
      components.push(componentLine(await partFor(part.mesh, part.primitive), affine12(part.transform)));
    }
    const size = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    const plantScale = plantScaleOf.get(assemblyIndex) ?? 1;
    assemblyLines.push(`assembly ${assembly.name} ${size} ${plantScale}`, ...components, "end");
  }
  if (layoutDir) {
    const layout = JSON.parse(await readFile(join(layoutDir, "vegetation-layout.json"), "utf8"));
    const instances = await readFile(join(layoutDir, "patch-instances.bin"));
    const patchAssemblies = new Map(layout.assemblies.filter((a) => a.kind === "patch").map((a) => [a.patch, a]));
    // §3.11 cell packs: `cell <index> <cx> <cz> <boundsMin xyz> <boundsMax xyz>` records (CellRecord order);
    // each patch line carries plantScale 1 and its cell index as 3rd / 4th fields.
    const cellOf = new Map(layout.cells.map((c, i) => [c.grid.join(","), i]));
    layout.cells.forEach((c, i) => {
      if (!c.boundsMin) throw new Error("vegetation-layout.json lacks cell bounds; rerun cells.mjs");
      assemblyLines.push(`cell ${i} ${c.grid[0]} ${c.grid[1]} ${[...c.boundsMin, ...c.boundsMax].join(" ")}`);
    });
    for (const patch of layout.patches) {
      if (patch.index % patchEvery !== 0) continue;
      const a = patchAssemblies.get(patch.index);
      const size = Math.hypot(...a.boundsMax.map((v, k) => v - a.boundsMin[k]));
      const components = [];
      for (let i = 0; i < patch.instances; ++i) {
        const at = (patch.firstInstance + i) * 56;
        const entry = manifest.scatter[instances.readUInt32LE(at)];
        const m = Array.from({ length: 12 }, (_, k) => instances.readFloatLE(at + 8 + k * 4));
        for (const primitive of entry.primitives) components.push(`c ${await partFor(entry.mesh, primitive)} ${m.join(" ")}`);
      }
      const cell = cellOf.get(patch.cell);
      if (cell === undefined) throw new Error(`patch ${patch.index} cell ${patch.cell} not in layout cells`);
      assemblyLines.push(`patch patch_${patch.index} ${size} 1 ${cell}`, ...components, "end");
    }
  }
  const jobPath = join(outDir, "job.txt");
  await writeFile(jobPath, [...partLines, ...assemblyLines].join("\n") + "\n");
  // packDir (M2-1b, cook-offline-scene.mjs --vegetation): also write the OEGPACK 7 species / cell packs.
  const packArgs = packDir ? ["--pack", packDir] : [];
  const summary = JSON.parse((await run(["vegetation-assembly", jobPath, outDir, "--threads", String(threads), ...packArgs], { stream: true })).trim().split("\n").pop());
  const report = JSON.parse(await readFile(join(outDir, "assembly-report.json"), "utf8"));
  return { summary, report };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [gltfArg, manifestArg, cardifyArg, coverageArg, outArg, ...rest] = process.argv.slice(2);
  if (!outArg) throw new Error("usage: assembly-stage-a.mjs <scene.gltf> <manifest-dir> <cardify-dir> <coverage-dir> <out-dir> [--assemblies a,b] [--threads N]");
  const option = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  const { summary, report } = await assemblyStageA(resolve(gltfArg), resolve(manifestArg), resolve(cardifyArg), resolve(coverageArg), resolve(outArg), {
    assemblies: option("--assemblies") ? new Set(option("--assemblies").split(",")) : null,
    threads: Number(option("--threads") ?? 8),
    layoutDir: option("--layout") ? resolve(option("--layout")) : null,
    patchEvery: Number(option("--patch-every") ?? 1)
  });
  console.log("\nassembly                 material  inst  parts merged  level0     coarse  levels roots  E_proxy max   checks  ms");
  for (const a of report.assemblies)
    for (const d of a.domains)
      console.log(`${a.name.padEnd(24)} ${String(d.material).padStart(8)} ${String(d.result.partInstances).padStart(5)} ${String(d.parts).padStart(6)} ${String(d.mergedComponents).padStart(6)} ${String(d.result.level0Triangles).padStart(8)} ${String(d.result.coarseTriangles).padStart(10)} ${String(d.result.levels).padStart(7)} ${String(d.result.rootClusters).padStart(5)}  ${d.result.eProxyMax.toExponential(2)}  ${String(d.invariantChecks).padStart(8)}  ${Math.round(d.result.wallMilliseconds)}${d.valid ? "" : "  INVALID " + d.error}`);
  console.log(JSON.stringify(summary));
}
