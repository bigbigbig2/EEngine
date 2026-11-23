/**
 * Position quantization report over every primitive of a scene (vegetation M1-5).
 *
 *   node engine/tools/vegetation/quantization-report.mjs <scene.gltf> <cardify-dir> <out-dir>
 *        [--world-tolerance 0.000125] [--threads N]
 *
 * One quantization domain per source primitive: tolerance = world tolerance / max placement
 * scale of its mesh; step = ChoosePositionStepLog2V5(tolerance, max |bounds|) (asset-core).
 * Primitives of "part"-mode MASK materials use their cardified prototype (the geometry the
 * product will actually carry, M1-3); all others the canonical prototype. Runs
 * `eengine-asset-cooker geometry-v5-report`, which cooks V4 and V5, validates the V5 decode
 * (no cracks, |error| ≤ q/2 per axis, bounds) and reports decoded and zstd page bytes.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NATIVE_COOKER_PATH } from "../native-compiler.mjs";
import { placementScales } from "./cardify-scene.mjs";

/** 1/8 pixel at 1 m (1080p, 60° vertical FOV) and half the cardify contour floor (M1-3). */
export const DEFAULT_WORLD_POSITION_TOLERANCE_METRES = 0.000125;

function run(args, { stream = false } = {}) {
  return new Promise((accept, reject) => {
    const child = spawn(NATIVE_COOKER_PATH, args, { windowsHide: true });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => { err += d; if (stream) process.stderr.write(d); });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? accept(out) : reject(new Error(`cooker ${args[0]} exit ${code}: ${err.trim().split("\n").slice(-8).join("\n")}`))));
  });
}

export async function quantizationReport(gltfPath, cardifyDir, outDir, { worldTolerance = DEFAULT_WORLD_POSITION_TOLERANCE_METRES, threads = 8 } = {}) {
  const gltf = JSON.parse(await readFile(gltfPath, "utf8"));
  const cardify = existsSync(join(cardifyDir, "cardify-report.json")) ? JSON.parse(await readFile(join(cardifyDir, "cardify-report.json"), "utf8")) : { materials: [] };
  const partMode = new Set(cardify.materials.filter((m) => m.mode === "part").map((m) => m.material));
  const scales = await placementScales(gltf, gltfPath, 1);
  await mkdir(join(outDir, "prototypes"), { recursive: true });
  const lines = [];
  const meta = [];
  for (const [mesh, m] of gltf.meshes.entries()) {
    const scale = scales.get(mesh);
    if (scale === undefined) continue; // not placed in the scene
    for (const [primitive, p] of m.primitives.entries()) {
      const cardified = join(cardifyDir, "prototypes", `m${mesh}-p${primitive}.cardified`);
      let path;
      if (partMode.has(p.material) && existsSync(cardified)) path = cardified;
      else {
        path = join(outDir, "prototypes", `m${mesh}-p${primitive}.canonical`);
        const cached = join(cardifyDir, "prototypes", `m${mesh}-p${primitive}.canonical`);
        if (existsSync(cached)) path = cached;
        else if (!existsSync(path)) await run([gltfPath, "--canonical-output", path, "--mesh", String(mesh), "--primitive", String(primitive)]);
      }
      const tolerance = worldTolerance / Math.max(scale, 1e-6);
      const id = `m${mesh}-p${primitive}`;
      lines.push(`${id} ${path} ${tolerance}`);
      meta.push({ id, mesh, primitive, name: m.name, material: p.material, maxPlacementScale: scale, cardified: path === cardified });
    }
  }
  const listPath = join(outDir, "quantization-list.txt");
  await writeFile(listPath, lines.join("\n") + "\n");
  const totals = JSON.parse((await run(["geometry-v5-report", listPath, outDir, "--threads", String(threads)], { stream: true })).trim().split("\n").pop());
  const report = JSON.parse(await readFile(join(outDir, "geometry-v5-report.json"), "utf8"));
  const byId = new Map(meta.map((m) => [m.id, m]));
  report.items = report.items.map((item) => ({ ...byId.get(item.id), ...item }));
  report.worldToleranceMetres = worldTolerance;
  await writeFile(join(outDir, "geometry-v5-report.json"), JSON.stringify(report, null, 2));
  return { totals, report };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [gltfArg, cardifyArg, outArg, ...rest] = process.argv.slice(2);
  if (!outArg) throw new Error("usage: quantization-report.mjs <scene.gltf> <cardify-dir> <out-dir> [--world-tolerance X] [--threads N]");
  const option = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  const { totals } = await quantizationReport(resolve(gltfArg), resolve(cardifyArg), resolve(outArg), {
    worldTolerance: Number(option("--world-tolerance") ?? DEFAULT_WORLD_POSITION_TOLERANCE_METRES),
    threads: Number(option("--threads") ?? 8)
  });
  console.log(JSON.stringify(totals, null, 2));
}
