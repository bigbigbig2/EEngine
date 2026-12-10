#!/usr/bin/env node
// Component ledger: EEngine vs Cycles, split by rendering-equation term, same scene / camera / resolution.
//   node tools/diagnostics/component-ledger.mjs [--case pg-lighting-parity] [--poses a,b] [--settle 200] [--pose-settle 480]
//
// Terms (linear radiance, per pixel):
//   emit       surface emission                 engine "emissive-only"            Cycles Emit
//   sun        direct sun (diffuse + specular)  engine direct-only − solar-off    Cycles sun stage (render.py)
//   local      direct local lights              engine direct-only, solar off     Cycles local stage (render_components.py)
//   diffInd    all other diffuse light: sky + emitters' first bounce + every multi-bounce
//              engine "diffuse-only" (sky IBL / GI)   Cycles DiffInd·DiffCol + (DiffDir − sun − local)·DiffCol
//   specInd    all other specular light, same split
//              engine "specular-only" (IBL / GI / SSSR)   Cycles GlossInd·GlossCol + (GlossDir − sun − local)·GlossCol
// Engine terms come from PhysicalLightingDiagnostic modes; while a mode is active the previous-lit capture that
// feeds SSSR and GI screen hits is held at the last full frame (FrameProgramLowering), so each term is what it
// contributes to the full frame, not to a frame lit by that term alone.
// Closure: engine "all" ≈ Σ engine terms and Cycles combined ≈ Σ Cycles terms are checked per view, so a term that
// leaks into two diagnostic modes (or none) shows up instead of silently distorting a ratio.
// Phase 1 (browser) captures and exports; phase 2 (Blender + Python) renders / reuses Cycles and writes the ledger.
// Output: .local/diagnostics/ledger-<stamp>/<pose>/*.f32 + objects + ledger.json, report.html (component-ledger.py).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession, pick } from "./browser/session.mjs";
import { blenderExe, exportSceneForCycles, renderT1 } from "./oracles/t1-cycles/index.mjs";

const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
const MODES = [
  ["all", "all", true],
  ["direct", "direct-only", true],
  ["diffuse", "diffuse-only", true],
  ["specular", "specular-only", true],
  ["emissive", "emissive-only", true],
  // Drift check: GI / temporal state must not have moved while the terms were captured.
  ["allEnd", "all", true],
  // Last: the sun is off, so GI has to reconverge before the next pose (its settle frames cover that).
  ["directLocal", "direct-only", false]
];

function parseArgs(argv) {
  // Pose settle is long on purpose: corridor GI was still rising 15 % between frame 160 and 520 (2026-12-10).
  // Per-mode settle: after a diagnostic switch the first capture still carried ~9 % of the previous mode at
  // 48 frames (temporal history, 2026-12-10: corridor direct-only 0.291 -> 0.266 at the next capture), which
  // showed up as a fake sun term in sunless views, 6-8 % closure excess and 16 % drift. 200 frames removes it.
  const o = { caseId: "pg-lighting-parity", poses: null, settle: 200, poseSettle: 480 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--case") o.caseId = argv[++i];
    else if (argv[i] === "--poses") o.poses = argv[++i].split(",");
    else if (argv[i] === "--settle") o.settle = Number(argv[++i]);
    else if (argv[i] === "--pose-settle") o.poseSettle = Number(argv[++i]);
    else throw new Error(`unknown option ${argv[i]}`);
  }
  return o;
}

/** Nearest exported mesh per pixel (z-buffered CPU raster of the exported triangles, engine camera). */
function objectRaster(desc, geom, camera, width, height) {
  const id = new Uint16Array(width * height).fill(0xffff);
  const zbuf = new Float32Array(width * height).fill(Infinity);
  const P = camera.projectionMatrix, V = camera.viewMatrix;
  const mul = (M, v) => [0, 1, 2, 3].map((r) => M[r] * v[0] + M[4 + r] * v[1] + M[8 + r] * v[2] + M[12 + r] * v[3]);
  desc.meshes.forEach((m, mi) => {
    const pos = new Float32Array(geom.buffer, geom.byteOffset + m.positionOffset, m.triangles * 9);
    for (let t = 0; t < m.triangles; t++) {
      const s = [];
      for (let k = 0; k < 3; k++) {
        const c = mul(P, mul(V, [pos[t * 9 + k * 3], pos[t * 9 + k * 3 + 1], pos[t * 9 + k * 3 + 2], 1]));
        if (c[3] <= 1e-3) break;
        s.push([(c[0] / c[3] * 0.5 + 0.5) * width, (0.5 - c[1] / c[3] * 0.5) * height, c[3]]);
      }
      if (s.length < 3) continue;
      const [a, b, cc] = s;
      const area = (b[0] - a[0]) * (cc[1] - a[1]) - (b[1] - a[1]) * (cc[0] - a[0]);
      if (Math.abs(area) < 1e-9) continue;
      const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], cc[0]))), x1 = Math.min(width - 1, Math.ceil(Math.max(a[0], b[0], cc[0])));
      const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], cc[1]))), y1 = Math.min(height - 1, Math.ceil(Math.max(a[1], b[1], cc[1])));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const px = x + 0.5, py = y + 0.5;
        const w0 = ((cc[0] - b[0]) * (py - b[1]) - (cc[1] - b[1]) * (px - b[0])) / area;
        const w1 = ((a[0] - cc[0]) * (py - cc[1]) - (a[1] - cc[1]) * (px - cc[0])) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        // Perspective-correct view depth (clip w): 1/w interpolates linearly in screen space.
        const z = 1 / (w0 / a[2] + w1 / b[2] + w2 / cc[2]);
        const i = y * width + x;
        if (z < zbuf[i]) { zbuf[i] = z; id[i] = mi; }
      }
    }
  });
  return id;
}

const writeF32 = (path, a) => writeFileSync(path, Buffer.from(a.buffer, a.byteOffset, a.byteLength));

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${args.caseId}/pg.case.json`), "utf8"));
  const compare = caseDef.compare ?? {};
  const poseIds = args.poses ?? compare.poses;
  const adapter = ADAPTERS[caseDef.adapter];
  const outRoot = resolve(REPO_ROOT, ".local/diagnostics", `ledger-${stamp()}`);
  mkdirSync(outRoot, { recursive: true });
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "diagnostics-ledger", waitMs: 120_000 });
  const captured = [];
  let session;
  try {
    try {
      session = await openSession({ viewport: caseDef.viewport });
      await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
      await adapter.ready(session);
      await adapter.configure(session, caseDef);
      await adapter.step(session, 2);
      const lighting = "lighting" in compare ? compare.lighting : compare.sky ? null : "authored";
      if (lighting) await adapter.setLighting(session, lighting);
      const dynamicsOff = "dynamicsOff" in compare ? compare.dynamicsOff : { shutterAuto: false, movingBox: false, alcoveLightOrbit: false };
      if (dynamicsOff) await adapter.setDynamics(session, dynamicsOff);
      if (!(await adapter.waitForFrames(session)).ready) throw new Error("no frame after configuring the scene");
      log("session", { out: outRoot });
      for (const id of poseIds) {
        const pose = caseDef.poses.find((p) => p.id === id);
        if (!pose) throw new Error(`unknown pose ${id}`);
        const dir = join(outRoot, id);
        mkdirSync(dir, { recursive: true });
        await adapter.setPose(session, pose);
        await adapter.step(session, Math.max(args.poseSettle, pose.settleFrames ?? 160));
        const base = await captureChannels(session, ["depth_linear"]);
        const { width, height } = base.depth_linear;
        const camera = base.depth_linear.meta.camera;
        writeF32(join(dir, "depth.f32"), pick(base.depth_linear, [0]));
        for (const [key, mode, solar] of MODES) {
          await session.page.evaluate(([mode, solar]) => {
            const env = globalThis.__EENGINE_ECP__.scene.physical_environment;
            env.setLightingDiagnostic(mode);
            env.setSolarEnabled(solar);
          }, [mode, solar]);
          await adapter.step(session, args.settle);
          const ch = await captureChannels(session, ["linear_hdr"]);
          writeF32(join(dir, `engine.${key}.f32`), pick(ch.linear_hdr, [0, 1, 2]));
        }
        await session.page.evaluate(() => {
          const env = globalThis.__EENGINE_ECP__.scene.physical_environment;
          env.setLightingDiagnostic("all");
          env.setSolarEnabled(true);
        });
        await adapter.step(session, 120);
        // Export after restoring "all" + sun so the Cycles scene (and so its cache key) is the comparison scene.
        const exported = await exportSceneForCycles(session, { environmentRadiance: caseDef.t1?.environmentRadiance ?? null });
        let environmentMap = null;
        if (compare.sky) {
          const s = await session.ecp("visual", "bake_sky_equirect", { width: compare.skyWidth ?? 2048, height: compare.skyHeight ?? 1024 });
          const b = Buffer.from(s.rgbBase64, "base64");
          environmentMap = { width: s.width, height: s.height, data: new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice() };
          if (s.source === "physical" && exported.desc.sun.enabled) exported.desc.sun.irradiance = [...s.groundSunIrradiance];
        }
        const objects = objectRaster(exported.desc, exported.geom, camera, width, height);
        writeFileSync(join(dir, "objects.u16"), Buffer.from(objects.buffer));
        writeFileSync(join(dir, "objects.json"), JSON.stringify(exported.desc.meshes.map((m) => ({
          name: m.name, material: m.material?.name ?? "", transparencyMode: m.material?.transparencyMode ?? 0,
          metallic: m.material?.metallic ?? null, roughness: m.material?.roughness ?? null,
          emissive: m.material?.emissive ?? null, clearcoat: m.material?.clearcoat ?? 0
        })), null, 2));
        captured.push({ id, dir, width, height, camera, exported, environmentMap });
        log("captured", { id });
      }
    } finally {
      await session?.close().catch(() => {});
    }
    for (const c of captured) {
      const t1Run = renderT1({ repoRoot: REPO_ROOT, desc: c.exported.desc, geom: c.exported.geom, textures: c.exported.textures, environmentMap: c.environmentMap, camera: c.camera, width: c.width, height: c.height, options: {} });
      if (t1Run.status !== "VALID") { log("pose-failed", { id: c.id, reason: t1Run.reason }); continue; }
      if (!existsSync(join(t1Run.dir, "components", "local.meta.json"))) {
        const calibration = resolve(REPO_ROOT, ".local/diagnostics/t1-calibration.json");
        const r = spawnSync(blenderExe(REPO_ROOT), [
          "-b", "--factory-startup", "--python-exit-code", "1",
          "--python", resolve(REPO_ROOT, "tools/diagnostics/oracles/t1-cycles/render_components.py"), "--",
          "--t1", t1Run.dir, ...(existsSync(calibration) ? ["--calibration", calibration] : [])
        ], { encoding: "utf8", timeout: 15 * 60_000, maxBuffer: 64 * 1024 * 1024 });
        if (r.status !== 0) { log("pose-failed", { id: c.id, reason: `local stage: ${(r.stdout + r.stderr).split(/\r?\n/).slice(-8).join(" | ")}` }); continue; }
      }
      writeFileSync(join(c.dir, "pose.json"), JSON.stringify({ id: c.id, width: c.width, height: c.height, t1: t1Run.dir, t1Cached: t1Run.cached }, null, 2));
      log("cycles", { id: c.id, cached: t1Run.cached, dir: t1Run.dir });
    }
  } finally {
    lock.release();
  }
  const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, ".local/tools/toolchain-manifest.json"), "utf8"));
  const py = manifest.pythonAudit;
  const env = { ...process.env, PYTHONPATH: py.sitePackages ?? "", PYTHONIOENCODING: "utf-8" };
  const r = spawnSync(py.exe, [resolve(REPO_ROOT, "tools/diagnostics/component-ledger.py"), outRoot], { encoding: "utf8", env, stdio: "inherit" });
  if (r.status !== 0) process.exitCode = 1;
  log("done", { out: outRoot, report: join(outRoot, "report.html") });
}

main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 1; });
