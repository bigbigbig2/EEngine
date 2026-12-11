#!/usr/bin/env node
// Component ledger: EEngine vs Cycles, split by rendering-equation term, same scene / camera / resolution.
//   node tools/diagnostics/component-ledger.mjs [--case pg-lighting-parity] [--poses a,b] [--pose-settle 2400]
//        [--frames 1] [--shared-page] [--engine-only] [--override id[,id]] [--keep-raw]
//
// Terms (linear radiance, per pixel):
//   emit       surface emission                 engine "emissive-only"            Cycles Emit
//   sun        direct sun (diffuse + specular)  engine direct-only − solar-off    Cycles sun stage (render.py)
//   local      direct local lights              engine direct-only, solar off     Cycles local stage (render_components.py)
//   diffInd    all other diffuse light: sky + emitters' first bounce + every multi-bounce
//              engine "diffuse-only" (sky IBL / GI)   Cycles DiffInd·DiffCol + (DiffDir − sun − local)·DiffCol
//   specInd    all other specular light, same split
//              engine "specular-only" (IBL / GI / SSSR)   Cycles GlossInd·GlossCol + (GlossDir − sun − local)·GlossCol
// Engine terms (M0 / C0, 2026-12-10): one frame, full lighting, no diagnostic mode switch and no sun toggle. The
// deferred env-gi pass writes each pixel's { emit, sun, local (incl. folded rect fill), diffInd, specInd } from the
// same statements that build the HDR pixel (ECP visual.set_lighting_terms + term_* channels; production WGSL is
// byte-identical), and `all` is the composition's own total of the same pixel (term_total). Pixels the deferred
// pass does not own (background, non-deferred bins) carry attributed = 0 and are excluded.
// `display` (linear_hdr: the TAA output the viewer sees) is saved too; display / all is logged as
// `displayOverTotal` so what happens after the composition (environment-resolve, TAA history lag) is visible
// instead of being mixed into a term. (ECP pre_taa_hdr is not used: it reads a frame-graph transient that is
// recycled after the frame, 2026-12-10 M0 finding.)
// Isolation: every pose starts on a freshly loaded page (GI surface cache, screen-probe / TAA history, VSM pages
// all cold), so a pose's numbers do not depend on which poses ran before it (the shared-page sequence of the
// old ledger moved hall / floor by 7-8 %). --shared-page restores the old sequencing for comparison.
// Closure: engine Σ terms / term_total (exact up to f16 storage) and Cycles combined ≈ Σ Cycles terms per view.
// Convergence: mean pre-TAA luminance 240 frames before the capture vs at the capture is logged as `drift`.
// Phase 1 (browser) captures and exports; phase 2 (Blender + Python) renders / reuses Cycles and writes the ledger.
// Output: .local/diagnostics/ledger-<stamp>/<pose>/*.f32 + objects + ledger.json, report.html (component-ledger.py).
// Disk (2026-12-10): the per-pixel arrays (*.f32 / *.u8 / *.u16, ~200 MB per pose at 1080p) are read only by
// component-ledger.py. They are deleted once it has written ledger.json / report.html (or, with --engine-only, once
// engine.summary.json is written); a failed analysis keeps them so `python component-ledger.py <dir>` can be rerun.
// --keep-raw keeps them for per-pixel follow-up work. 52 runs had filled D: with 19 GB of them.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession, pick } from "./browser/session.mjs";
import { blenderExe, exportSceneForCycles, renderT1 } from "./oracles/t1-cycles/index.mjs";

const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
// [ledger key, ECP channel]
const TERMS = [
  ["emit", "term_emit"],
  ["sun", "term_sun"],
  ["local", "term_local"],
  ["diffInd", "term_diff_ind"],
  ["specInd", "term_spec_ind"]
];
const DRIFT_GAP = 240;
const RAW_EXT = /\.(f32|u8|u16)$/i;

/** Deletes the per-pixel raw arrays under a run directory; returns { files, bytes } removed. */
function pruneRaw(outRoot) {
  let files = 0, bytes = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (RAW_EXT.test(e.name)) {
        try { const n = statSync(p).size; rmSync(p, { force: true }); files++; bytes += n; } catch { /* keep going */ }
      }
    }
  };
  if (existsSync(outRoot)) walk(outRoot);
  return { files, mib: Math.round(bytes / 1048576) };
}

function parseArgs(argv) {
  // Pose settle stays long until GI converges faster (M1 target ≤ 300 frames): corridor GI was still rising 12 %
  // between frame 480 and 2400, and every 160–480-frame capture under-read indirect light (2026-12-10).
  const o = { caseId: "pg-lighting-parity", poses: null, poseSettle: 2400, frames: 1, sharedPage: false, engineOnly: false, override: [], keepRaw: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--case") o.caseId = argv[++i];
    else if (argv[i] === "--poses") o.poses = argv[++i].split(",");
    else if (argv[i] === "--pose-settle") o.poseSettle = Number(argv[++i]);
    else if (argv[i] === "--frames") o.frames = Math.max(1, Number(argv[++i]));
    else if (argv[i] === "--shared-page") o.sharedPage = true;
    else if (argv[i] === "--engine-only") o.engineOnly = true;
    // Capture-only switches (CaptureOverrides.ts) armed for every pose: A/B of an M-module change.
    else if (argv[i] === "--override") o.override = argv[++i].split(",");
    else if (argv[i] === "--keep-raw") o.keepRaw = true;
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (!(o.poseSettle > DRIFT_GAP)) throw new Error(`--pose-settle must exceed ${DRIFT_GAP}`);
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
const W709 = [0.2126, 0.7152, 0.0722];

/** Mean Rec.709 luminance of an rgb(a) channel over pixels where mask[i] is true. */
function meanLum(data, stride, mask) {
  let s = 0, n = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const o = i * stride;
    s += W709[0] * data[o] + W709[1] * data[o + 1] + W709[2] * data[o + 2];
    n++;
  }
  return n ? s / n : 0;
}

async function preTaaMeanLuminance(session) {
  const r = await session.ecp("visual", "capture_aov_float", { channels: ["term_total"], includeBinary: false });
  const m = r.channels?.term_total?.stats?.mean;
  return m ? W709[0] * m[0] + W709[1] * m[1] + W709[2] * m[2] : null;
}

/**
 * One pose: terms armed for the whole settle (the capture variant compiles once and fills every frame), drift
 * probe DRIFT_GAP frames before the capture, then `frames` consecutive frames averaged.
 */
async function capturePoseTerms(session, adapter, pose, args, dir) {
  await session.ecp("visual", "set_lighting_terms", { on: true });
  await adapter.setPose(session, pose);
  await adapter.step(session, Math.max(args.poseSettle, pose.settleFrames ?? 160) - DRIFT_GAP);
  const early = await preTaaMeanLuminance(session);
  await adapter.step(session, DRIFT_GAP);
  const sums = {};
  let attributed = null, base = null;
  for (let f = 0; f < args.frames; f++) {
    if (f > 0) await adapter.step(session, 1);
    // gi_irradiance (half-res screen-probe GI, irradiance / pi) + albedo: split diffInd into "GI input" and
    // "composition multipliers" (AO / material occlusion / energy terms) in component-ledger.py.
    // Two readback calls: one call with every channel returns ~200 MB of base64 and stalls the CDP channel
    // (renderer idle, no error; 2026-12-10). Both calls read the same last frame (no frame is stepped between).
    const names = ["linear_hdr", "term_total", ...TERMS.map(([, ch]) => ch)];
    const ch = await captureChannels(session, names, { float32: false });
    if (f === 0) Object.assign(ch, await captureChannels(session, ["depth_linear", "gi_irradiance", "albedo"], { float32: false }));
    if (f === 0) names.push("depth_linear", "albedo");
    for (const n of names) if (!ch[n].available && n !== "gi_irradiance") throw new Error(`pose ${pose.id}: ${n} unavailable: ${ch[n].reason}`);
    if (f === 0) {
      base = ch.depth_linear;
      writeF32(join(dir, "engine.albedo.f32"), pick(ch.albedo, [0, 1, 2]));
      if (ch.gi_irradiance.available) {
        writeF32(join(dir, "engine.giIrr.f32"), pick(ch.gi_irradiance, [0, 1, 2]));
        writeFileSync(join(dir, "engine.giIrr.json"), JSON.stringify({ width: ch.gi_irradiance.width, height: ch.gi_irradiance.height }));
      }
    }
    const add = (key, c) => {
      const rgb = pick(c, [0, 1, 2]);
      if (!sums[key]) sums[key] = new Float32Array(rgb.length);
      for (let i = 0; i < rgb.length; i++) sums[key][i] += rgb[i] / args.frames;
    };
    add("all", ch.term_total);
    add("display", ch.linear_hdr);
    for (const [key, name] of TERMS) add(key, ch[name]);
    const a = pick(ch.term_emit, [3]);
    if (!attributed) attributed = new Uint8Array(a.length).fill(1);
    for (let i = 0; i < a.length; i++) if (!(a[i] > 0.5)) attributed[i] = 0;
  }
  await session.ecp("visual", "set_lighting_terms", { on: false });
  const { width, height } = base;
  writeF32(join(dir, "depth.f32"), pick(base, [0]));
  for (const [key, a] of Object.entries(sums)) writeF32(join(dir, `engine.${key}.f32`), a);
  writeFileSync(join(dir, "engine.attributed.u8"), Buffer.from(attributed.buffer));
  const terms = Object.fromEntries(TERMS.map(([k]) => [k, meanLum(sums[k], 3, attributed)]));
  const all = meanLum(sums.all, 3, attributed);
  const display = meanLum(sums.display, 3, attributed);
  const late = meanLum(sums.all, 3, new Uint8Array(attributed.length).fill(1));
  const summary = {
    id: pose.id,
    width,
    height,
    frames: args.frames,
    poseSettle: Math.max(args.poseSettle, pose.settleFrames ?? 160),
    attributedShare: attributed.reduce((s, v) => s + v, 0) / attributed.length,
    terms,
    all,
    closure: Object.values(terms).reduce((s, v) => s + v, 0) / Math.max(all, 1e-12),
    displayOverTotal: display / Math.max(all, 1e-12),
    drift: early !== null ? late / Math.max(early, 1e-12) : null
  };
  writeFileSync(join(dir, "engine.summary.json"), JSON.stringify(summary, null, 2));
  return { width, height, camera: base.meta.camera, summary };
}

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
      const loadSceneOnce = async () => {
        await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
        await adapter.ready(session);
        await adapter.configure(session, caseDef);
        await adapter.step(session, 2);
        const lighting = "lighting" in compare ? compare.lighting : compare.sky ? null : "authored";
        if (lighting) await adapter.setLighting(session, lighting);
        const dynamicsOff = "dynamicsOff" in compare ? compare.dynamicsOff : { shutterAuto: false, movingBox: false, alcoveLightOrbit: false };
        if (dynamicsOff) await adapter.setDynamics(session, dynamicsOff);
        if (args.override.length) await session.ecp("visual", "set_capture_overrides", { off: args.override });
        if (!(await adapter.waitForFrames(session)).ready) throw new Error("no frame after configuring the scene");
      };
      // A fresh page load occasionally fails in the asset codec worker ("Asset codec Worker failed", 2026-12-10);
      // that is a load-time flake, not a lighting result, so retry the load before giving up.
      const loadScene = async () => {
        for (let attempt = 1; ; attempt++) {
          try { return await loadSceneOnce(); } catch (e) {
            if (attempt >= 3) throw e;
            log("reload", { attempt, reason: String(e?.message ?? e).slice(0, 200) });
            // Relaunch the browser: a wedged renderer does not recover with another page.goto.
            await session?.close().catch(() => {});
            session = await openSession({ viewport: caseDef.viewport });
          }
        }
      };
      log("session", { out: outRoot, poseSettle: args.poseSettle, frames: args.frames, sharedPage: args.sharedPage, engineOnly: args.engineOnly, override: args.override });
      let loaded = false;
      for (const id of poseIds) {
        const pose = caseDef.poses.find((p) => p.id === id);
        if (!pose) throw new Error(`unknown pose ${id}`);
        const dir = join(outRoot, id);
        mkdirSync(dir, { recursive: true });
        const t0 = Date.now();
        if (!loaded || !args.sharedPage) {
          await loadScene();
          loaded = true;
        }
        const { width, height, camera, summary } = await capturePoseTerms(session, adapter, pose, args, dir);
        log("engine", { ...summary, wallS: Math.round((Date.now() - t0) / 100) / 10 });
        if (args.engineOnly) continue;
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
    if (args.engineOnly) {
      log("done", { out: outRoot, engineOnly: true, ...(args.keepRaw ? { raw: "kept" } : { rawPruned: pruneRaw(outRoot) }) });
      return;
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
  const raw = args.keepRaw ? { raw: "kept" } : r.status !== 0 ? { raw: "kept (analysis failed)" } : { rawPruned: pruneRaw(outRoot) };
  log("done", { out: outRoot, report: join(outRoot, "report.html"), ...raw });
}

main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 1; });
