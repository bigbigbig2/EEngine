#!/usr/bin/env node
// Component ledger: EEngine vs Cycles, split by rendering-equation term & sub-terms, same scene / camera / resolution.
//   node tools/diagnostics/component-ledger.mjs [--case pg-lighting-parity] [--poses a,b] [--pose-settle 2400]
//        [--frames 1] [--fast-reset | --cold-poses | --shared-page] [--engine-only] [--override id[,id]] [--keep-raw]
//        [--query k=v[&k=v]]   (extra page query, forwarded by quick/run.mjs terms)
//
// Coarse 5-Term Closure + 10+ Sub-Term Physical Ledger:
//   emit       surface emission                 engine term_emit                  Cycles Emit
//   sun        direct sun (diffuse + specular)  engine term_sun                   Cycles sun stage (sunDiffuse + sunSpecular)
//              sub-terms: sunDiffuse (term_sun_diff), sunSpecular (lum(term_sun) - term_sun_diff)
//   local      direct local lights              engine term_local                 Cycles local stage (localDiffuse + localSpecular)
//              sub-terms: localDiffuse (term_local_diff), localSpecular (term_local - term_local_diff)
//   diffInd    indirect diffuse (sky + bounce)  engine term_diff_ind              Cycles diffEnvDirect + diffMultiBounce
//              diagnostics: gi_irradiance, gi_sky_vis, ao
//   specInd    indirect specular (sky + refl)   engine term_spec_ind              Cycles specEnvDirect + specMultiBounce
//              diagnostics: sssr_raw, roughness_metallic material cohorts
//   trans      transmission (M6 physical glass) Cycles transDirect + transIndirect (included in Cycles closure)
//
// Isolation (2026-12-11 upgrade):
// - Default `--fast-reset`: loads the page once, waits for World SDF build quiescence (`waitWorldSdfQuiet`), and clears
//   GI surface cache + VSM pages + all temporal histories in-place (`resetPoseState`) before each pose (~10x faster
//   startup than per-pose cold page reloads while eliminating the 7-8 % shared-page GI cache contamination).
// - `--cold-poses`: forces a full page reload per pose.
// - `--shared-page`: disables cache reset between poses (legacy contamination reproduction only).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS, resetPoseState, waitWorldSdfQuiet } from "./browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession, pick } from "./browser/session.mjs";
import { T1_DEFAULTS, T1_JUDGE, blenderExe, combineT1SeedEnsemble, exportSceneForCycles, renderT1 } from "./oracles/t1-cycles/index.mjs";
import { exitCodeFor } from "./verdict.mjs";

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

/** Deletes the per-pixel raw arrays under a run directory; returns { files, mib } removed. */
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

export function parseArgs(argv) {
  const o = {
    caseId: "pg-lighting-parity",
    poses: null,
    poseSettle: 2400,
    frames: 1,
    isolation: "fast-reset", // "fast-reset" | "cold-poses" | "shared-page"
    engineOnly: false,
    reference: false,
    samples: null,
    localSamples: null,
    seed: 0,
    seedCount: 1,
    override: [],
    keepRaw: false,
    query: ""
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--case") o.caseId = argv[++i];
    else if (argv[i] === "--poses") o.poses = argv[++i].split(",");
    else if (argv[i] === "--pose-settle") o.poseSettle = Number(argv[++i]);
    else if (argv[i] === "--frames") o.frames = Math.max(1, Number(argv[++i]));
    else if (argv[i] === "--fast-reset") o.isolation = "fast-reset";
    else if (argv[i] === "--cold-poses") o.isolation = "cold-poses";
    else if (argv[i] === "--shared-page") o.isolation = "shared-page";
    else if (argv[i] === "--engine-only") o.engineOnly = true;
    else if (argv[i] === "--build-references") o.buildReferences = true;
    else if (argv[i] === "--reference") o.reference = true;
    else if (argv[i] === "--samples") o.samples = Number(argv[++i]);
    else if (argv[i] === "--local-samples") o.localSamples = Number(argv[++i]);
    else if (argv[i] === "--seed") o.seed = Number(argv[++i]);
    else if (argv[i] === "--seed-count") o.seedCount = Number(argv[++i]);
    else if (argv[i] === "--override") o.override = argv[++i].split(",");
    else if (argv[i] === "--keep-raw") o.keepRaw = true;
    else if (argv[i] === "--query") o.query = argv[++i];
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (!Number.isSafeInteger(o.seedCount) || o.seedCount < 1 || o.seedCount > 32) {
    throw new Error("--seed-count needs an integer in [1, 32]");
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

/** Mean Rec.709 luminance of an rgb(a) or scalar (stride = 1) channel over pixels where mask[i] is true. */
function meanLum(data, stride, mask) {
  if (!data) return 0;
  let s = 0, n = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    if (stride === 1) {
      const v = data[i];
      if (Number.isFinite(v)) { s += v; n++; }
    } else {
      const o = i * stride;
      const v = W709[0] * data[o] + W709[1] * data[o + 1] + W709[2] * data[o + 2];
      if (Number.isFinite(v)) { s += v; n++; }
    }
  }
  return n ? s / n : 0;
}

/** Masked mean pre-TAA luminance over attributed deferred pixels (excludes sky/background so drift is exact). */
async function attributedPreTaaMeanLum(session) {
  const ch = await captureChannels(session, ["term_total", "term_emit"], { float32: false });
  if (!ch.term_total?.available || !ch.term_emit?.available) return null;
  const tot = pick(ch.term_total, [0, 1, 2]);
  const attr = pick(ch.term_emit, [3]);
  const mask = new Uint8Array(attr.length);
  for (let i = 0; i < attr.length; i++) mask[i] = attr[i] > 0.5 ? 1 : 0;
  return meanLum(tot, 3, mask);
}

/**
 * One pose: terms armed for the whole settle, optional fast in-page cache reset, drift probe DRIFT_GAP frames
 * before capture (evaluated over the same attributed mask), then `frames` consecutive frames averaged.
 */
async function capturePoseTerms(session, adapter, pose, args, dir) {
  await session.ecp("visual", "set_lighting_terms", { on: true });
  await adapter.setPose(session, pose);
  let resetInfo = null;
  if (args.isolation === "fast-reset") {
    resetInfo = await resetPoseState(session, adapter, { giCache: true, vsm: true, flushFrames: 2 });
  }
  const settleTotal = Math.max(args.poseSettle, pose.settleFrames ?? 160);
  await adapter.step(session, settleTotal - DRIFT_GAP);
  const early = await attributedPreTaaMeanLum(session);
  await adapter.step(session, DRIFT_GAP);

  const sums = {};
  const scalarSums = {};
  let attributed = null, base = null;
  for (let f = 0; f < args.frames; f++) {
    if (f > 0) await adapter.step(session, 1);
    // Split readback into bounded batches so base64 payloads never stall the CDP pipe at 1080p.
    // M0: capture real independent RGB writers `term_local_spec`, `term_ambient_fill`, `term_media`, `term_transmission`.
    const names = ["linear_hdr", "term_total", ...TERMS.map(([, ch]) => ch)];
    const ch = await captureChannels(session, names, { float32: false });
    Object.assign(
      ch,
      await captureChannels(
        session,
        ["term_sun_diff", "term_sun_spec", "term_local_diff", "term_local_spec", "term_ambient_fill", "sssr_raw"],
        { float32: false }
      )
    );
    Object.assign(
      ch,
      await captureChannels(
        session,
        ["term_env_diff", "term_gi_diff", "term_env_spec", "term_gi_spec", "term_media", "term_transmission"],
        { float32: false }
      )
    );
    if (f === 0) {
      Object.assign(ch, await captureChannels(session, ["depth_linear", "gi_irradiance", "gi_sky_vis", "albedo", "roughness_metallic", "ao"], { float32: false }));
      names.push("depth_linear", "albedo");
    }
    for (const n of names) if (!ch[n]?.available) throw new Error(`pose ${pose.id}: ${n} unavailable: ${ch[n]?.reason}`);
    if (f === 0) {
      base = ch.depth_linear;
      writeF32(join(dir, "engine.albedo.f32"), pick(ch.albedo, [0, 1, 2]));
      if (ch.roughness_metallic?.available) {
        writeF32(join(dir, "engine.rm.f32"), pick(ch.roughness_metallic, [0, 1]));
      }
      if (ch.ao?.available) {
        writeF32(join(dir, "engine.ao.f32"), pick(ch.ao, [0]));
      }
      if (ch.gi_irradiance?.available) {
        writeF32(join(dir, "engine.giIrr.f32"), pick(ch.gi_irradiance, [0, 1, 2]));
        writeFileSync(join(dir, "engine.giIrr.json"), JSON.stringify({ width: ch.gi_irradiance.width, height: ch.gi_irradiance.height }));
      }
      if (ch.gi_sky_vis?.available) {
        writeF32(join(dir, "engine.giSkyVis.f32"), pick(ch.gi_sky_vis, [0]));
        writeFileSync(join(dir, "engine.giSkyVis.json"), JSON.stringify({ width: ch.gi_sky_vis.width, height: ch.gi_sky_vis.height }));
      }
    }
    const addRgb = (key, c) => {
      if (!c?.available) return;
      const rgb = pick(c, [0, 1, 2]);
      if (!sums[key]) sums[key] = new Float32Array(rgb.length);
      for (let i = 0; i < rgb.length; i++) sums[key][i] += rgb[i] / args.frames;
    };
    const addScalar = (key, c) => {
      if (!c?.available) return;
      const s = pick(c, [0]);
      if (!scalarSums[key]) scalarSums[key] = new Float32Array(s.length);
      for (let i = 0; i < s.length; i++) scalarSums[key][i] += s[i] / args.frames;
    };
    const addLuma = (key, c) => {
      if (!c?.available) return;
      const rgb = pick(c, [0, 1, 2]);
      const nPx = rgb.length / 3;
      if (!scalarSums[key]) scalarSums[key] = new Float32Array(nPx);
      for (let i = 0; i < nPx; i++) {
        const lum = 0.2126 * rgb[i * 3] + 0.7152 * rgb[i * 3 + 1] + 0.0722 * rgb[i * 3 + 2];
        scalarSums[key][i] += lum / args.frames;
      }
    };
    addRgb("all", ch.term_total);
    addRgb("display", ch.linear_hdr);
    for (const [key, name] of TERMS) addRgb(key, ch[name]);
    addRgb("localDiff", ch.term_local_diff);
    addRgb("localSpec", ch.term_local_spec);
    addRgb("ambientFill", ch.term_ambient_fill);
    addRgb("media", ch.term_media);
    addRgb("trans", ch.term_transmission);
    addRgb("sssrRaw", ch.sssr_raw);
    addRgb("sunDiff", ch.term_sun_diff);
    addRgb("sunSpec", ch.term_sun_spec);
    addRgb("envDiff", ch.term_env_diff);
    addRgb("giDiff", ch.term_gi_diff);
    addRgb("envSpec", ch.term_env_spec);
    addRgb("giSpec", ch.term_gi_spec);
    addLuma("sunDiffLum", ch.term_sun_diff);

    const a = pick(ch.term_emit, [3]);
    if (!attributed) attributed = new Uint8Array(a.length).fill(1);
    for (let i = 0; i < a.length; i++) if (!(a[i] > 0.5)) attributed[i] = 0;
  }
  await session.ecp("visual", "set_lighting_terms", { on: false });
  const { width, height } = base;
  writeF32(join(dir, "depth.f32"), pick(base, [0]));
  for (const [key, a] of Object.entries(sums)) writeF32(join(dir, `engine.${key}.f32`), a);
  for (const [key, a] of Object.entries(scalarSums)) writeF32(join(dir, `engine.${key}.f32`), a);
  writeFileSync(join(dir, "engine.attributed.u8"), Buffer.from(attributed.buffer));

  const terms = Object.fromEntries(TERMS.map(([k]) => [k, meanLum(sums[k], 3, attributed)]));
  const sunDiff = sums.sunDiff ? meanLum(sums.sunDiff, 3, attributed) : (scalarSums.sunDiffLum ? meanLum(scalarSums.sunDiffLum, 1, attributed) : null);
  const sunSpec = sums.sunSpec ? meanLum(sums.sunSpec, 3, attributed) : (sunDiff !== null ? Math.max(0, terms.sun - sunDiff) : null);
  const localDiff = sums.localDiff ? meanLum(sums.localDiff, 3, attributed) : null;
  const localSpec = sums.localSpec ? meanLum(sums.localSpec, 3, attributed) : (localDiff !== null ? Math.max(0, terms.local - localDiff) : null);
  const ambientFill = sums.ambientFill ? meanLum(sums.ambientFill, 3, attributed) : null;
  const media = sums.media ? meanLum(sums.media, 3, attributed) : null;
  const trans = sums.trans ? meanLum(sums.trans, 3, attributed) : null;
  const envDiff = sums.envDiff ? meanLum(sums.envDiff, 3, attributed) : null;
  const giDiff = sums.giDiff ? meanLum(sums.giDiff, 3, attributed) : null;
  const envSpec = sums.envSpec ? meanLum(sums.envSpec, 3, attributed) : null;
  const giSpec = sums.giSpec ? meanLum(sums.giSpec, 3, attributed) : null;
  const sssrRaw = sums.sssrRaw ? meanLum(sums.sssrRaw, 3, attributed) : null;
  const all = meanLum(sums.all, 3, attributed);
  const display = meanLum(sums.display, 3, attributed);
  const summary = {
    id: pose.id,
    width,
    height,
    frames: args.frames,
    isolation: args.isolation,
    reset: resetInfo,
    poseSettle: settleTotal,
    attributedShare: attributed.reduce((s, v) => s + v, 0) / attributed.length,
    terms,
    subTerms: {
      emit: terms.emit,
      sunDiffuse: sunDiff,
      sunSpecular: sunSpec,
      localDiffuse: localDiff,
      localSpecular: localSpec,
      diffInd: terms.diffInd,
      diffEnvDirect: envDiff,
      diffMultiBounce: giDiff,
      specInd: terms.specInd,
      specEnvDirect: envSpec,
      specMultiBounce: giSpec,
      sssrRaw
    },
    all,
    closure: Object.values(terms).reduce((s, v) => s + v, 0) / Math.max(all, 1e-12),
    displayOverTotal: display / Math.max(all, 1e-12),
    drift: early !== null ? +(all / Math.max(early, 1e-12)).toFixed(5) : null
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
        const url = `${session.origin}${adapter.url(caseDef)}`;
        await session.page.goto(args.query ? `${url}${url.includes("?") ? "&" : "?"}${args.query}` : url, { waitUntil: "domcontentloaded" });
        await adapter.ready(session);
        await adapter.configure(session, caseDef);
        await adapter.step(session, 2);
        const lighting = "lighting" in compare ? compare.lighting : compare.sky ? null : "authored";
        if (lighting) await adapter.setLighting(session, lighting);
        const dynamicsOff = "dynamicsOff" in compare ? compare.dynamicsOff : { shutterAuto: false, movingBox: false, alcoveLightOrbit: false };
        if (dynamicsOff) await adapter.setDynamics(session, dynamicsOff);
        if (args.override.length) await session.ecp("visual", "set_capture_overrides", { off: args.override });
        if (!(await adapter.waitForFrames(session)).ready) throw new Error("no frame after configuring the scene");
        if (args.isolation === "fast-reset") await waitWorldSdfQuiet(session, adapter);
      };
      const loadScene = async () => {
        for (let attempt = 1; ; attempt++) {
          try { return await loadSceneOnce(); } catch (e) {
            if (attempt >= 3) throw e;
            log("reload", { attempt, reason: String(e?.message ?? e).slice(0, 200) });
            await session?.close().catch(() => {});
            session = await openSession({ viewport: caseDef.viewport });
          }
        }
      };
      log("session", { out: outRoot, poseSettle: args.poseSettle, frames: args.frames, isolation: args.isolation, engineOnly: args.engineOnly, override: args.override });
      let loaded = false;
      for (const id of poseIds) {
        const pose = caseDef.poses.find((p) => p.id === id);
        if (!pose) throw new Error(`unknown pose ${id}`);
        const dir = join(outRoot, id);
        mkdirSync(dir, { recursive: true });
        const t0 = Date.now();
        if (!loaded || args.isolation === "cold-poses") {
          await loadScene();
          loaded = true;
        }
        if (pose.lighting) {
          await adapter.setLighting(session, pose.lighting);
        }
        const { width, height, camera, summary } = await capturePoseTerms(session, adapter, pose, args, dir);
        log("engine", { ...summary, wallS: Math.round((Date.now() - t0) / 100) / 10 });
        if (args.engineOnly) continue;
        const exported = await exportSceneForCycles(session, {
          environmentRadiance: pose.environmentRadiance ?? caseDef.t1?.environmentRadiance ?? null
        });
        let environmentMap = null;
        if (compare.sky && exported.desc.environment?.source !== "authored") {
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
          transmission: m.material?.transmission ?? 0,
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
    const t1BaseOpts = {
      allowReferenceBuild: args.buildReferences === true,
      ...(args.reference ? T1_JUDGE : T1_DEFAULTS),
      ...(compare.directIbl ? { directIbl: true } : {}),
      ...(compare.maxBounces !== undefined ? { maxBounces: compare.maxBounces } : {}),
      ...(args.samples !== null ? { samples: args.samples } : {}),
      seed: args.seed
    };
    const localSamples = args.localSamples ?? (args.reference ? 256 : 64);
    let failedPoses = 0;
    for (const c of captured) {
      const runs = [];
      let failReason = null;
      for (let k = 0; k < args.seedCount; k++) {
        const t1Run = renderT1({
          repoRoot: REPO_ROOT,
          desc: c.exported.desc,
          geom: c.exported.geom,
          textures: c.exported.textures,
          environmentMap: c.environmentMap,
          camera: c.camera,
          width: c.width,
          height: c.height,
          options: { ...t1BaseOpts, seed: args.seed + k, ...(k > 0 ? { skipSunRender: true } : {}) }
        });
        if (t1Run.status !== "VALID") {
          failReason = t1Run.reason;
          break;
        }
        runs.push(t1Run);
      }
      if (failReason || runs.length !== args.seedCount) {
        failedPoses++;
        log("pose-failed", { id: c.id, reason: failReason ?? "missing T1 run" });
        continue;
      }
      const primaryRun = runs[0];
      const localMetaPath = join(primaryRun.dir, "components", "local.meta.json");
      let needLocal = !existsSync(localMetaPath);
      if (!needLocal) {
        try {
          const lm = JSON.parse(readFileSync(localMetaPath, "utf8"));
          if ((lm.samples ?? 0) < localSamples || Boolean(lm.judge) !== Boolean(args.reference)) {
            needLocal = true;
          }
        } catch {
          needLocal = true;
        }
      }
      if (needLocal && !args.buildReferences) {
        failedPoses++;
        log("pose-failed", { id: c.id, reason: "missing local reference; use --build-references explicitly" });
        continue;
      }
      if (needLocal) {
        const calibration = resolve(REPO_ROOT, ".local/diagnostics/t1-calibration.json");
        const r = spawnSync(
          blenderExe(REPO_ROOT),
          [
            "-b", "--factory-startup", "--python-exit-code", "1",
            "--python", resolve(REPO_ROOT, "tools/diagnostics/oracles/t1-cycles/render_components.py"), "--",
            "--t1", primaryRun.dir,
            "--samples", String(localSamples),
            ...(args.reference ? ["--judge"] : []),
            ...(existsSync(calibration) ? ["--calibration", calibration] : [])
          ],
          { encoding: "utf8", timeout: 15 * 60_000, maxBuffer: 64 * 1024 * 1024 }
        );
        if (r.status !== 0) {
          failedPoses++;
          log("pose-failed", { id: c.id, reason: `local stage: ${(r.stdout + r.stderr).split(/\r?\n/).slice(-8).join(" | ")}` });
          continue;
        }
      }
      const ensembleInfo = args.seedCount > 1 ? { dirs: runs.map((x) => x.dir), seeds: runs.map((x) => x.seed), seedCount: args.seedCount } : null;
      writeFileSync(
        join(c.dir, "pose.json"),
        JSON.stringify(
          {
            id: c.id,
            width: c.width,
            height: c.height,
            t1: primaryRun.dir,
            t1Cached: runs.every((x) => x.cached),
            tier: args.reference ? "judge" : "iterate",
            ...(ensembleInfo ? { t1Ensemble: ensembleInfo } : {})
          },
          null,
          2
        )
      );
      log("cycles", { id: c.id, cached: runs.every((x) => x.cached), tier: args.reference ? "judge" : "iterate", seedCount: args.seedCount, dir: primaryRun.dir });
    }
    if (failedPoses > 0) {
      process.exitCode = exitCodeFor("INVALID");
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

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 1; });
}
