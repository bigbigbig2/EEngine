#!/usr/bin/env node
// V1 quick checks for lighting / GI work (lighting / shading architecture §8.1; replaces the ad-hoc .local/probe
// scripts of R0–R4a). Fixed scene (pg-lighting-parity, 1080p, paused page), fresh page per run, JSON lines out,
// optional --out <file.json>. Each check is 1–3 min; none touches Cycles. Holds the GPU lock like the ledger.
//
//   node tools/diagnostics/quick/run.mjs <check> [options]
//
// checks
//   terms     per-pixel lighting terms of one frame (emit / sun / local / diffInd / specInd) + closure, per pose
//             --poses hall,floor  --settle 2400      (wraps component-ledger.mjs --engine-only)
//   converge  GI convergence curve: mean term_diff_ind / term_total every --every frames up to --frames
//             --pose hall  --frames 2400  --every 60
//   noise     frame-to-frame spread of every term's mean after settling (how many frames a capture should average)
//             plus per-pixel temporal flicker of term_diff_ind / term_spec_ind (mean over lit pixels of the per-pixel
//             relative std across frames, 2x2-box filtered so TAA-scale jitter does not count)
//             --pose hall  --settle 2400  --frames 16
//   cells     GI surface cache state: capacity, occupancy, new / pending / ready / void, wide; --box x0,y0,z0,x1,y1,z1
//             adds per-normal-axis groups (eInd, sun visibility, albedo) inside the box
//             --pose hall  --settle 1200
//   cachevs   surface cache vs screen at READY cells that project onto a visible pixel of the same surface: sun visibility
//             (near / far-snapped / far-unsnapped), local DIFFUSE (term_local_diff), indirect diffuse, outgoing radiance
//             (cache diffuse-only Lo vs screen total: specular energy the cache misses) and the screen specular share;
//             see the measurement contract at the top of the check   --pose hall  --settle 1200
//   timing    per-scope GPU time, static and converged (perf capture 24 f after 8 warm-up)
//             --poses hall,corridor  --settle 300
//   motion    camera route hall→floor→shafts→atrium→glass→corridor→hall (120 f smoothstep legs) + hall ±70° whip;
//             GPU frame / GI scope times measured while moving, cache occupancy after every leg
//             --settle 600
//
// common options
//   --override id[,id]   arm Capture-only overrides (CaptureOverrides.ts) for the whole run (A/B of an M-module switch)
//   --query k=v[&k=v]    extra page query (e.g. gi=0, ssr=0, profile=performance)
//   --out file.json      also write the collected records
// Each check accepts only the options it consumes (ACCEPTS); any other option is an error instead of being
// silently dropped, and the first record (`stage: "effective"`) echoes every effective value (plan V2 §2.6, A1).
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { acquireGpuLock } from "../../ecp/gpu-lock.mjs";
import { ADAPTERS } from "../browser/adapters.mjs";
import { REPO_ROOT, captureChannels, openSession } from "../browser/session.mjs";

const CASE_ID = "pg-lighting-parity";
const W709 = [0.2126, 0.7152, 0.0722];

const COMMON = ["override", "query", "out"];
/** Options each check really consumes (terms forwards its options to component-ledger.mjs). */
export const ACCEPTS = {
  terms: ["poses", "pose", "settle", "frames", ...COMMON],
  converge: ["pose", "frames", "every", "flush", ...COMMON],
  noise: ["pose", "settle", "frames", ...COMMON],
  cells: ["pose", "settle", "box", ...COMMON],
  sunsrc: ["pose", "settle", ...COMMON],
  specshare: ["pose", "settle", ...COMMON],
  cachevs: ["pose", "settle", ...COMMON],
  timing: ["poses", "pose", "settle", ...COMMON],
  motion: ["settle", ...COMMON]
};
/** Per-check defaults (previously one global --frames 2400 also fed noise, which caps it at 64). */
const DEFAULTS = {
  terms: { settle: 2400, frames: 1 },
  converge: { frames: 2400, every: 60 },
  noise: { settle: 2400, frames: 64 },
  cells: { settle: 1200 },
  sunsrc: { settle: 240 },
  specshare: { settle: 600 },
  cachevs: { settle: 1200 },
  timing: { settle: 300 },
  motion: { settle: 600 }
};
const FLAG = { "--poses": "poses", "--pose": "pose", "--settle": "settle", "--frames": "frames", "--every": "every", "--box": "box", "--override": "override", "--query": "query", "--out": "out", "--flush": "flush" };

export function parse(argv) {
  const [check, ...rest] = argv;
  if (!ACCEPTS[check]) throw new Error(`usage: run.mjs <${Object.keys(ACCEPTS).join("|")}> [options]`);
  const o = { check, poses: null, pose: "hall", settle: null, frames: null, every: null, box: null, override: [], query: "", out: null, flush: false, given: [] };
  const positive = (a, s) => {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${a} needs a positive number, got ${JSON.stringify(s)}`);
    return n;
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const v = () => {
      const s = rest[++i];
      if (s === undefined || s.startsWith("--")) throw new Error(`${a} needs a value`);
      return s;
    };
    if (a === "--poses") o.poses = v().split(",");
    else if (a === "--pose") o.pose = v();
    else if (a === "--settle") o.settle = positive(a, v());
    else if (a === "--frames") o.frames = positive(a, v());
    else if (a === "--every") o.every = positive(a, v());
    else if (a === "--box") o.box = v().split(",").map(Number);
    else if (a === "--override") o.override = v().split(",");
    else if (a === "--query") o.query = v();
    else if (a === "--out") o.out = v();
    else if (a === "--flush") o.flush = true;
    else throw new Error(`unknown option ${a}`);
    o.given.push(FLAG[a]);
  }
  const rejected = [...new Set(o.given)].filter((k) => !ACCEPTS[check].includes(k));
  if (rejected.length) throw new Error(`${check} does not use ${rejected.map((k) => `--${k}`).join(", ")} (accepts ${ACCEPTS[check].map((k) => `--${k}`).join(", ")})`);
  for (const [k, d] of Object.entries(DEFAULTS[check])) o[k] ??= d;
  return o;
}

/** Effective values of every option the check consumes (first output record). */
export function effective(o) {
  return { stage: "effective", check: o.check, given: [...new Set(o.given)], options: Object.fromEntries(ACCEPTS[o.check].map((k) => [k, o[k]])) };
}

/** component-ledger.mjs argv of the terms check: every option terms accepts is forwarded. */
export function termsArgs(o) {
  const args = ["tools/diagnostics/component-ledger.mjs", "--engine-only", "--poses", (o.poses ?? [o.pose]).join(","), "--pose-settle", String(o.settle), "--frames", String(o.frames)];
  if (o.override.length) args.push("--override", o.override.join(","));
  if (o.query) args.push("--query", o.query);
  return args;
}

const records = [];
const emit = (r) => { records.push(r); console.log(JSON.stringify(r)); };

/** Fresh paused lighting-parity page set up exactly like component-ledger.mjs. */
async function openScene(o) {
  for (let attempt = 1; ; attempt++) {
    try { return await openSceneOnce(o); } catch (e) {
      if (attempt >= 3) throw e;
      emit({ stage: "reload", attempt, reason: String(e?.message ?? e).slice(0, 200) });
    }
  }
}

async function openSceneOnce(o) {
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${CASE_ID}/pg.case.json`), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  const s = await openSession({ viewport: caseDef.viewport });
  try {
    return await setupScene(o, s, caseDef, adapter);
  } catch (e) {
    await s.close().catch(() => {});
    throw e;
  }
}

async function setupScene(o, s, caseDef, adapter) {
  const url = `${s.origin}${adapter.url(caseDef)}`;
  await s.page.goto(o.query ? `${url}${url.includes("?") ? "&" : "?"}${o.query}` : url, { waitUntil: "domcontentloaded" });
  await adapter.ready(s);
  await adapter.configure(s, caseDef);
  await adapter.step(s, 2);
  const compare = caseDef.compare ?? {};
  const lighting = "lighting" in compare ? compare.lighting : compare.sky ? null : "authored";
  if (lighting) await adapter.setLighting(s, lighting);
  if (compare.dynamicsOff) await adapter.setDynamics(s, compare.dynamicsOff);
  if (o.override.length) emit({ stage: "overrides", ...(await s.ecp("visual", "set_capture_overrides", { off: o.override })) });
  if (!(await adapter.waitForFrames(s)).ready) throw new Error("no frame after configuring the scene");
  const pose = (id) => {
    const p = caseDef.poses.find((x) => x.id === id);
    if (!p) throw new Error(`unknown pose ${id}`);
    return p;
  };
  return { s, adapter, caseDef, pose };
}

const lum = (m) => (m ? W709[0] * m[0] + W709[1] * m[1] + W709[2] * m[2] : null);

/** Surface-cache state histogram (+ optional box groups), read in the page. */
function readCells(s, box) {
  return s.page.evaluate(async (box) => {
    const bridge = globalThis.__EENGINE_ECP__, R = bridge.renderer, device = R.device;
    const state = R.globalIlluminationOracleWorldState(bridge.scene);
    if (!state?.surfaceCache) return { error: "no surface cache" };
    const res = state.surfaceCache.lookupResources;
    const read = async (buf) => {
      const rb = device.createBuffer({ size: buf.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const enc = device.createCommandEncoder(); enc.copyBufferToBuffer(buf, 0, rb, 0, buf.size); device.queue.submit([enc.finish()]);
      await rb.mapAsync(GPUMapMode.READ); const a = rb.getMappedRange().slice(0); rb.unmap(); rb.destroy(); return a;
    };
    const need = box ? [res.keys, res.life, res.geometry, res.indirect, res.sun, res.material, res.counters] : [res.keys, res.life, res.counters];
    const bufs = await Promise.all(need.map(read));
    const keys = new Uint32Array(bufs[0]), life = new Uint32Array(bufs[1]);
    // keys carries an 8,192-word active bitset appended after the GI_SURFACE_CACHE_CAPACITY (life.length) cells.
    const N = Math.min(keys.length, life.length), st = [0, 0, 0, 0];
    let empty = 0, wide = 0;
    for (let i = 0; i < N; i++) { if (keys[i] < 3) { empty++; continue; } st[(life[i] >> 16) & 3]++; wide += (life[i] >> 19) & 1; }
    const out = { capacity: N, occupancy: +((N - empty) / N).toFixed(4), wide, byState: { new: st[0], pending: st[1], ready: st[2], void: st[3] } };
    // M1: what the owner ran last step, and the decay counters ([12]/[13] queried active cells, [14] tier-1 demand).
    const c = new Uint32Array(bufs[bufs.length - 1]);
    out.diag = { ...state.surfaceCache.diagnostics, counters: Array.from(c) };
    if (!box) return out;
    const gu = new Uint32Array(bufs[2]), gf = new Float32Array(bufs[2]), ind = new Uint32Array(bufs[3]), sun = new Uint32Array(bufs[4]), mat = new Uint32Array(bufs[5]);
    const iw = ind.length / N, mw = mat.length / N;
    const f16 = (h) => { const e = (h >> 10) & 31, m = h & 1023, sg = h & 0x8000 ? -1 : 1; return e === 0 ? sg * m * 2 ** -24 : e === 31 ? NaN : sg * (1 + m / 1024) * 2 ** (e - 15); };
    const snorm = (v) => Math.max(-1, ((v << 16) >> 16) / 32767);
    const groups = {};
    for (let i = 0; i < N; i++) {
      if (keys[i] < 3) continue;
      const x = gf[i * 4], y = gf[i * 4 + 1], z = gf[i * 4 + 2];
      if (x < box[0] || y < box[1] || z < box[2] || x > box[3] || y > box[4] || z > box[5]) continue;
      const w = gu[i * 4 + 3];
      let ex = snorm(w & 0xffff), ey = snorm(w >>> 16), nz = 1 - Math.abs(ex) - Math.abs(ey);
      const t = Math.max(-nz, 0); ex += ex >= 0 ? -t : t; ey += ey >= 0 ? -t : t;
      const a = [ex, ey, nz], k = [0, 1, 2].reduce((b, c) => (Math.abs(a[c]) > Math.abs(a[b]) ? c : b), 0);
      const key = `${a[k] < 0 ? "-" : "+"}${"xyz"[k]} ${["new", "pending", "ready", "void"][(life[i] >> 16) & 3]}${(life[i] >> 19) & 1 ? " wide" : ""}`;
      const g = (groups[key] ??= { n: 0, eInd: 0, sunVis: 0, alb: 0, albHist: [0, 0, 0, 0, 0, 0] });
      const w0 = ind[i * iw], w1 = ind[i * iw + 1], m0 = mat[i * mw];
      g.n++;
      g.eInd += 0.2126 * f16(w0 & 0xffff) + 0.7152 * f16(w0 >>> 16) + 0.0722 * f16(w1 & 0xffff);
      g.sunVis += f16(sun[i] & 0xffff);
      const albL = 0.2126 * (m0 & 255) / 255 + 0.7152 * ((m0 >>> 8) & 255) / 255 + 0.0722 * ((m0 >>> 16) & 255) / 255; // pack4x8unorm
      g.alb += albL;
      // Histogram (2026-12-11): [<0.005, <0.02, <0.05, <0.15, <0.4, >=0.4] separates stale / black / dim / correct.
      g.albHist[albL < 0.005 ? 0 : albL < 0.02 ? 1 : albL < 0.05 ? 2 : albL < 0.15 ? 3 : albL < 0.4 ? 4 : 5]++;
      // Mean linear RGB of the dark bin [0.005, 0.02) (2026-12-11): identifies which texel the dark cells read.
      if (albL >= 0.005 && albL < 0.02) {
        g.darkRgb ??= [0, 0, 0, 0];
        g.darkRgb[0] += (m0 & 255) / 255; g.darkRgb[1] += ((m0 >>> 8) & 255) / 255; g.darkRgb[2] += ((m0 >>> 16) & 255) / 255; g.darkRgb[3]++;
      }
    }
    for (const g of Object.values(groups)) {
      g.eInd = +(g.eInd / g.n).toFixed(4); g.sunVis = +(g.sunVis / g.n).toFixed(3); g.alb = +(g.alb / g.n).toFixed(3);
      if (g.darkRgb) g.darkRgb = g.darkRgb.slice(0, 3).map((v) => +(v / g.darkRgb[3]).toFixed(4));
    }
    out.box = Object.fromEntries(Object.entries(groups).sort((a, b) => b[1].n - a[1].n));
    // GI material routes (2026-12-11): virtual-texture routes sample VT pages at the birth footprint.
    // Birth batch probe (2026-12-11, H13): hit UV, footprint validity and evaluated diffuse of the last birth batch.
    if (res.birthHits && res.birthMaterials && res.birthQueue) {
      const [bq, bh, bm] = await Promise.all([res.birthQueue, res.birthHits, res.birthMaterials].map(read));
      const q = new Uint32Array(bq), hu = new Uint32Array(bh), hf = new Float32Array(bh), mf = new Float32Array(bm);
      const b = { lanes: 0, hits: 0, uvZero: 0, footprintInvalid: 0, uMin: Infinity, uMax: -Infinity, vMin: Infinity, vMax: -Infinity,
        diffHist: [0, 0, 0, 0, 0, 0], diffHistUvZero: [0, 0, 0, 0, 0, 0] };
      const bin = (x) => (x < 0.005 ? 0 : x < 0.02 ? 1 : x < 0.05 ? 2 : x < 0.15 ? 3 : x < 0.4 ? 4 : 5);
      for (let lane = 0; lane < q.length; lane++) {
        if (q[lane] === 0xffffffff) continue;
        b.lanes++;
        const h = lane * 48; // 192 B / 4
        if (hu[h] !== 1) continue;
        b.hits++;
        const u = hf[h + 12], v = hf[h + 13];
        const zero = Math.abs(u) < 1e-6 && Math.abs(v) < 1e-6;
        if (zero) b.uvZero++;
        if (hf[h + 27] === 0) b.footprintInvalid++; // attributes.geometric.w (byte 108)
        const m = lane * 12, dl = 0.2126 * mf[m] + 0.7152 * mf[m + 1] + 0.0722 * mf[m + 2];
        if (!Number.isFinite(u) || !Number.isFinite(v)) b.uvNonFinite = (b.uvNonFinite ?? 0) + 1;
        else { b.uMin = Math.min(b.uMin, u); b.uMax = Math.max(b.uMax, u); b.vMin = Math.min(b.vMin, v); b.vMax = Math.max(b.vMax, v); }
        // Dark (textured-floor-like) hits: keep a few raw samples (uv, footprint, diffuse, world position from ray?).
        if (dl >= 0.005 && dl < 0.02 && (b.darkSamples ??= []).length < 8) {
          b.darkSamples.push({ uv: [u, v], fp: [hf[h + 36], hf[h + 37], hf[h + 38], hf[h + 39]], t: hf[h + 8], bary: [hf[h + 9], hf[h + 10]],
            inst: hu[h + 1], mat: hu[h + 2], prim: hu[h + 6], diffuse: [mf[m], mf[m + 1], mf[m + 2]] });
        }
        b.diffHist[bin(dl)]++; if (zero) b.diffHistUvZero[bin(dl)]++;
      }
      out.birthProbe = b;
    }
    const mats = state.materials;
    out.giMaterials = mats ? { virtual: mats.virtual === true, hasCoverage: mats.hasCoverage === true } : null;
    return out;
  }, box);
}

/** perf capture (24 f after 8 warm-up) while `perFrame(i)` drives each frame in the page. */
function perfWhile(s, spec) {
  return s.page.evaluate(async ({ from, to, frames, whipDeg }) => {
    const lab = globalThis.parityLab, bridge = globalThis.__EENGINE_ECP__, device = bridge.renderer.device;
    let done = false, result = null, error = null;
    const p = bridge.invoke("perf", "capture", { frames: 24, warmup: 8, timeoutMs: 60000 })
      .then((x) => { result = x; }).catch((e) => { error = String(e?.message ?? e); }).finally(() => { done = true; });
    const pose = (i) => {
      const k = Math.min(1, (i + 1) / frames), w = k * k * (3 - 2 * k);
      if (whipDeg) {
        const a = (whipDeg * Math.PI / 180) * Math.sin(k * Math.PI * 4);
        const d = from.target.map((v, j) => v - from.position[j]);
        const c = Math.cos(a), sn = Math.sin(a);
        return [from.position, [from.position[0] + d[0] * c - d[2] * sn, from.target[1], from.position[2] + d[0] * sn + d[2] * c]];
      }
      const lerp = (a, b) => a.map((v, j) => v + (b[j] - v) * w);
      return [lerp(from.position, to.position), lerp(from.target, to.target)];
    };
    for (let i = 0; (from ? i < frames : false) || !done; i++) {
      if (from) { const [pp, tt] = pose(Math.min(i, frames - 1)); lab.setCamera(pp, tt, false); }
      lab.frames(1, 1 / 60);
      await device.queue.onSubmittedWorkDone();
      if (i > (frames ?? 0) + 400) break;
    }
    await p;
    if (error || !result?.gpuCommandMs) return { error: error ?? "no frames" };
    const num = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === "number").map(([k, v]) => [k, +v.toFixed(3)]));
    return {
      frame: num(result.gpuCommandMs),
      scopes: Object.fromEntries((result.topScopes ?? []).slice(0, 40).map((x) => [x.name, num(x)]))
    };
  }, spec);
}

export const CHECKS = {
  async terms(o) {
    const r = spawnSync(process.execPath, termsArgs(o), { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    for (const line of r.stdout.split(/\r?\n/)) {
      try { const j = JSON.parse(line); if (j.stage === "session" || j.stage === "engine" || j.stage === "done") emit(j); } catch { /* not a record */ }
    }
    if (r.status !== 0) throw new Error(r.stderr.split(/\r?\n/).slice(-6).join(" | "));
    return "external";
  },
  async converge(o, { s, adapter, pose }) {
    await s.ecp("visual", "set_lighting_terms", { on: true });
    await adapter.setPose(s, pose(o.pose));
    if (o.flush) {
      // --flush (2026-12-11): wait until the World SDF backlog has been 0 for 30 consecutive frames (max 1500), then
      // clear the surface cache and count frames from the clear. Separates streaming-order effects (which births
      // saw which SDF level / texture residency) from the GI estimator itself.
      let quiet = 0, waited = 0;
      while (quiet < 30 && waited < 1500) {
        await adapter.step(s, 10);
        waited += 10;
        const backlog = await s.page.evaluate(() => {
          const b = globalThis.__EENGINE_ECP__;
          return b.renderer.globalIlluminationOracleWorldState(b.scene)?.worldSdf?.pendingBacklog ?? -1;
        });
        quiet = backlog === 0 ? quiet + 10 : 0;
      }
      await s.page.evaluate(() => {
        const b = globalThis.__EENGINE_ECP__;
        b.renderer.globalIlluminationOracleWorldState(b.scene).surfaceCache.requestDiagnosticClear();
      });
      emit({ check: "converge", pose: o.pose, flush: { waitedFrames: waited, backlogQuiet: quiet >= 30 } });
    }
    for (let f = o.every; f <= o.frames; f += o.every) {
      await adapter.step(s, o.every);
      const r = await s.ecp("visual", "capture_aov_float", { channels: ["term_total", "term_diff_ind", "term_spec_ind"], includeBinary: false });
      const c = r.channels;
      // H24 (2026-12-11): the surface cache's own state at the same frame (mean E_ind luminance and history length
      // over READY cells, and the cell count): separates a cache lag from a screen-probe / pixel temporal lag.
      const cache = o.cacheTrack === false ? null : await s.page.evaluate(async () => {
        const b = globalThis.__EENGINE_ECP__, device = b.renderer.device;
        const res = b.renderer.globalIlluminationOracleWorldState(b.scene).surfaceCache.lookupResources;
        const read = async (buf) => {
          const rb = device.createBuffer({ size: buf.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
          const enc = device.createCommandEncoder(); enc.copyBufferToBuffer(buf, 0, rb, 0, buf.size); device.queue.submit([enc.finish()]);
          await rb.mapAsync(GPUMapMode.READ); const a = rb.getMappedRange().slice(0); rb.unmap(); rb.destroy(); return a;
        };
        const [kb, lb, ib] = await Promise.all([res.keys, res.life, res.indirect].map(read));
        const keys = new Uint32Array(kb), life = new Uint32Array(lb), ind = new Uint32Array(ib);
        const N = Math.min(keys.length, life.length), iw = ind.length / N;
        const f16 = (h) => { const e = (h >> 10) & 31, m = h & 1023; return e === 0 ? m * 2 ** -24 : e === 31 ? NaN : (1 + m / 1024) * 2 ** (e - 15); };
        let n = 0, sum = 0, hist = 0;
        for (let i = 0; i < N; i++) {
          if (keys[i] < 3 || ((life[i] >> 16) & 3) !== 2) continue;
          const w0 = ind[i * iw], w1 = ind[i * iw + 1];
          const v = 0.2126 * f16(w0 & 0xffff) + 0.7152 * f16(w0 >>> 16) + 0.0722 * f16(w1 & 0xffff);
          if (!Number.isFinite(v)) continue;
          n++; sum += v; hist += f16(w1 >>> 16);
        }
        return { ready: n, meanEind: n ? sum / n : 0, meanHistory: n ? hist / n : 0 };
      });
      emit({ check: "converge", pose: o.pose, frame: f, total: lum(c.term_total?.stats?.mean), diffInd: lum(c.term_diff_ind?.stats?.mean), specInd: lum(c.term_spec_ind?.stats?.mean), cache });
    }
    const last = records.filter((x) => x.check === "converge");
    const end = last.at(-1)?.diffInd ?? 0;
    // frameToXX (2026-12-11): first frame from which EVERY later sample stays within (1 - q) of the end value, in
    // both directions (the old "first sample >= q x end" called an overshooting curve converged at its first sample).
    const reach = (q) => last.find((x, i) => last.slice(i).every((y) => Math.abs(y.diffInd / end - 1) <= 1 - q))?.frame ?? null;
    // frameToXX is relative to the LAST sample, so it is meaningless while the curve is still rising: report the
    // relative change over the final 240 frames and refuse to call it converged above 0.5 % (M1 measurement fix).
    const ref = [...last].reverse().find((x) => x.frame <= (last.at(-1)?.frame ?? 0) - 240);
    const tailRise = ref && ref.diffInd > 0 ? +((end / ref.diffInd) - 1).toFixed(4) : null;
    const converged = tailRise !== null && Math.abs(tailRise) <= 0.005;
    emit({ check: "converge", pose: o.pose, summary: { diffIndEnd: end, tailRise240: tailRise, converged,
      frameTo90: reach(0.9), frameTo95: reach(0.95), frameTo99: reach(0.99),
      ...(converged ? {} : { warning: "not converged at the last frame: frameToXX understate the true settling time" }) } });
  },
  async noise(o, { s, adapter, pose }) {
    const names = ["term_emit", "term_sun", "term_local", "term_diff_ind", "term_spec_ind", "term_total"];
    await s.ecp("visual", "set_lighting_terms", { on: true });
    await adapter.setPose(s, pose(o.pose));
    await adapter.step(s, o.settle ?? 2400);
    const series = Object.fromEntries(names.map((n) => [n, []]));
    const n = Math.min(o.frames, 64);
    const flick = { term_diff_ind: null, term_spec_ind: null };
    let W = 0, H = 0;
    for (let f = 0; f < n; f++) {
      if (f > 0) await adapter.step(s, 1);
      const r = await s.ecp("visual", "capture_aov_float", { channels: names, includeBinary: false });
      for (const k of names) series[k].push(lum(r.channels[k]?.stats?.mean));
      const px = await captureChannels(s, ["term_diff_ind", "term_spec_ind"], { float32: false });
      for (const k of Object.keys(flick)) {
        const c = px[k];
        W = c.width; H = c.height;
        const w2 = W >> 1, h2 = H >> 1;
        const acc = (flick[k] ??= { s: new Float64Array(w2 * h2), s2: new Float64Array(w2 * h2) });
        for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
          let v = 0;
          for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
            const i = ((2 * y + dy) * W + 2 * x + dx) * c.stride;
            v += W709[0] * c.data[i] + W709[1] * c.data[i + 1] + W709[2] * c.data[i + 2];
          }
          acc.s[y * w2 + x] += v / 4;
          acc.s2[y * w2 + x] += (v / 4) ** 2;
        }
      }
    }
    const flicker = {};
    for (const [k, acc] of Object.entries(flick)) {
      let num = 0, den = 0, m = 0;
      for (let i = 0; i < acc.s.length; i++) {
        const mu = acc.s[i] / n;
        if (mu <= 1e-5) continue;
        const sd = Math.sqrt(Math.max(acc.s2[i] / n - mu * mu, 0));
        num += sd; den += mu; m++;
      }
      flicker[k] = m ? +(num / den).toFixed(5) : 0;
    }
    const spread = (a, w) => {
      const m = [];
      for (let i = 0; i + w <= a.length; i += w) m.push(a.slice(i, i + w).reduce((x, y) => x + y, 0) / w);
      const mu = m.reduce((x, y) => x + y, 0) / m.length;
      return mu > 0 ? +(Math.sqrt(m.reduce((x, y) => x + (y - mu) ** 2, 0) / m.length) / mu).toFixed(5) : 0;
    };
    emit({
      check: "noise", pose: o.pose, frames: n,
      relStd1: Object.fromEntries(names.map((k) => [k, spread(series[k], 1)])),
      relStd4: Object.fromEntries(names.map((k) => [k, spread(series[k], 4)])),
      pixelFlicker: flicker
    });
  },
  async cells(o, { s, adapter, pose }) {
    await adapter.setPose(s, pose(o.pose));
    await adapter.step(s, o.settle ?? 1200);
    emit({ check: "cells", pose: o.pose, settle: o.settle ?? 1200, ...(await readCells(s, o.box)) });
  },
  async sunsrc(o, { s, adapter, pose }) {
    // H19 (2026-12-11): is the sun irradiance the GI cache uses (CPU physicalGroundSunIrradiance, RendererCore.ts:5140)
    // the one the screen uses (atmosphere_sun_irradiance_uniform)? Per lit pixel: term_sun_diff / (albedo/pi x E_cache
    // x n.l x sun_shadow). Same irradiance -> ratio = (1 - F(v.h)) x micro-aperture ~ 0.93-0.98.
    await s.ecp("visual", "set_lighting_terms", { on: true });
    await adapter.setPose(s, pose(o.pose));
    await adapter.step(s, o.settle ?? 240);
    const ch = await captureChannels(s, ["term_sun_diff", "albedo", "normal", "sun_shadow"], { float32: false });
    const diag = await s.page.evaluate(() => {
      const b = globalThis.__EENGINE_ECP__;
      const d = b.renderer.globalIlluminationOracleWorldState(b.scene).surfaceCache.diagnostics;
      return { dir: d.sunDirection, irr: d.sunIrradiance };
    });
    const W = ch.albedo.width, H = ch.albedo.height, E = diag.irr, L = diag.dir;
    const ratios = [];
    for (let i = 0; i < W * H; i++) {
      const a = [0, 1, 2].map((k) => ch.albedo.data[i * ch.albedo.stride + k]);
      const n = [0, 1, 2].map((k) => ch.normal.data[i * ch.normal.stride + k]);
      const nl = n[0] * L[0] + n[1] * L[1] + n[2] * L[2];
      const v = ch.sun_shadow.data[i * ch.sun_shadow.stride];
      const al = W709[0] * a[0] + W709[1] * a[1] + W709[2] * a[2];
      if (!(v > 0.95 && nl > 0.4 && al > 0.05)) continue;
      const ref = (W709[0] * a[0] * E[0] + W709[1] * a[1] * E[1] + W709[2] * a[2] * E[2]) / Math.PI * nl * v;
      const sd = ch.term_sun_diff.data, st = ch.term_sun_diff.stride;
      ratios.push((W709[0] * sd[i * st] + W709[1] * sd[i * st + 1] + W709[2] * sd[i * st + 2]) / ref);
    }
    ratios.sort((x, y) => x - y);
    const q = (p) => +(ratios[Math.floor(p * (ratios.length - 1))] ?? NaN).toFixed(4);
    emit({ check: "sunsrc", pose: o.pose, cacheSun: { dir: L, irr: E }, pixels: ratios.length,
      screenOverCache: { p10: q(0.1), p50: q(0.5), p90: q(0.9), mean: +(ratios.reduce((x, y) => x + y, 0) / Math.max(ratios.length, 1)).toFixed(4) } });
  },
  async specshare(o, { s, adapter, pose }) {
    // H17 (2026-12-11): GI screen hits read prev-lit = the full shaded colour toward the CAMERA (PrevLitHistory.ts:59,
    // FrameProgramLowering.ts:2544), so its view-dependent specular (sun glint, specInd, local specular) enters the
    // diffuse bounce. Luminance-weighted over opaque pixels (what a screen-traced ray samples), split per term.
    await s.ecp("visual", "set_lighting_terms", { on: true });
    await adapter.setPose(s, pose(o.pose));
    await adapter.step(s, o.settle ?? 600);
    const names = ["term_sun", "term_sun_diff", "term_local", "term_local_diff", "term_spec_ind", "term_diff_ind", "term_emit", "term_total"];
    const ch = await captureChannels(s, names, { float32: false });
    const W = ch.term_total.width, H = ch.term_total.height;
    const Lp = (c, i) => W709[0] * c.data[i * c.stride] + W709[1] * c.data[i * c.stride + 1] + W709[2] * c.data[i * c.stride + 2];
    const sum = { sunSpec: 0, specInd: 0, localSpec: 0, sunDiff: 0, localDiff: 0, diffInd: 0, emit: 0, total: 0 };
    let px = 0;
    for (let i = 0; i < W * H; i++) {
      if (!(ch.term_total.data[i * 4 + 3] > 0.5)) continue;
      const sun = Lp(ch.term_sun, i), sd = Lp(ch.term_sun_diff, i), lo = Lp(ch.term_local, i), ld = Lp(ch.term_local_diff, i);
      sum.sunSpec += Math.max(sun - sd, 0); sum.sunDiff += sd;
      sum.localSpec += Math.max(lo - ld, 0); sum.localDiff += ld;
      sum.specInd += Lp(ch.term_spec_ind, i); sum.diffInd += Lp(ch.term_diff_ind, i);
      sum.emit += Lp(ch.term_emit, i); sum.total += Lp(ch.term_total, i);
      px++;
    }
    const r = (v) => +(v / Math.max(sum.total, 1e-9)).toFixed(4);
    emit({ check: "specshare", pose: o.pose, settle: o.settle ?? 600, pixels: px,
      specShare: r(sum.sunSpec + sum.specInd + sum.localSpec),
      parts: { sunSpec: r(sum.sunSpec), specInd: r(sum.specInd), localSpec: r(sum.localSpec), sunDiff: r(sum.sunDiff),
        localDiff: r(sum.localDiff), diffInd: r(sum.diffInd), emit: r(sum.emit) } });
  },
  async cachevs(o, { s, adapter, pose }) {
    // Measurement contract (M1 measurement fix, 2026-12-10). Every ratio compares the SAME physical quantity:
    //   sunVis      cache V_sun vs the screen's sun VSM visibility (sun_shadow) at the same point, over cells that
    //               geometrically face the sun (cell n.l > 0.05; symmetric, 2026-12-11); split by distance (fine SDF
    //               zone vs beyond) and, beyond, by whether the cell was snapped onto the exact surface.
    //   sunDiffuse  cache albedo/pi x E_sun x V x n.l vs screen term_sun_diff (diffuse sun only, 2026-12-11).
    //   updateCodes last step's per-lane diagnostic codes (GI_SURFACE_CACHE_DIAG): sun source / VSM fallback reason,
    //               local shadow rays traced / blocked / blocked within 0.5 m of the emitter / ray end in coarse SDF.
    //   local       cache albedo/pi x E_loc  vs  screen term_local_diff (DIFFUSE local light incl. ambient fill).
    //               The old comparison used term_local (diffuse + specular + fill) and read ~0.5 by construction.
    //   ind         cache albedo/pi x E_ind  vs  screen term_diff_ind (screen also applies AO / energy terms: the
    //               composition multiplier, owned by M2, so ~0.90-0.95 here is expected and not a cache defect).
    //   outgoing    cache Lo (what a bounce ray that hits this point receives from the cache: emission + diffuse
    //               only) vs screen term_total (what a screen-traced ray receives from prev-lit). The gap is the
    //               view-direction proxy of the specular energy the cache cannot carry (c).
    //   specShare   (term_spec_ind + term_local - term_local_diff) / term_total: specular share of the screen's
    //               outgoing radiance at those points, LOWER bound (sun specular is not separable from term_sun).
    // The sun the cache used comes from the owner's diagnostics (the world uniform has no COPY_SRC); the old code
    // fabricated sunIrradiance = 0, so the cache sun term always read 0.
    await s.ecp("visual", "set_lighting_terms", { on: true });
    await adapter.setPose(s, pose(o.pose));
    await adapter.step(s, o.settle ?? 1200);
    const ch = await captureChannels(s, ["term_sun", "term_sun_diff", "term_local", "term_local_diff", "term_diff_ind", "term_spec_ind",
      "term_total", "depth_linear", "albedo", "sun_shadow", "instance_id"], { float32: false });
    // instance_id is uint32 (captureChannels reads it as f32 bits): reinterpret.
    const instanceIds = ch.instance_id?.available ? new Uint32Array(ch.instance_id.data.buffer, ch.instance_id.data.byteOffset, ch.instance_id.data.length) : null;
    const W = ch.term_sun.width, H = ch.term_sun.height, cam = ch.term_sun.meta.camera;
    const cells = await s.page.evaluate(async () => {
      const bridge = globalThis.__EENGINE_ECP__, R = bridge.renderer, device = R.device;
      const cache = R.globalIlluminationOracleWorldState(bridge.scene).surfaceCache;
      const res = cache.lookupResources, diag = cache.diagnostics;
      const read = async (buf) => {
        const rb = device.createBuffer({ size: buf.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        const enc = device.createCommandEncoder(); enc.copyBufferToBuffer(buf, 0, rb, 0, buf.size); device.queue.submit([enc.finish()]);
        await rb.mapAsync(GPUMapMode.READ); const a = rb.getMappedRange().slice(0); rb.unmap(); rb.destroy(); return a;
      };
      if (!Array.isArray(diag.sunIrradiance)) return { error: "surface cache diagnostics carry no sunIrradiance (stale build?)" };
      const [kb, lb, gb, ib, sb, mb, ob] = await Promise.all([res.keys, res.life, res.geometry, res.indirect, res.sun, res.material, res.local].map(read));
      const keys = new Uint32Array(kb), life = new Uint32Array(lb), gu = new Uint32Array(gb), gf = new Float32Array(gb);
      const ind = new Uint32Array(ib), sun = new Uint32Array(sb), mat = new Uint32Array(mb), loc = new Uint32Array(ob);
      const N = Math.min(keys.length, life.length), iw = ind.length / N, mw = mat.length / N, lw = loc.length / N;
      const f16 = (h) => { const e = (h >> 10) & 31, m = h & 1023, sg = h & 0x8000 ? -1 : 1; return e === 0 ? sg * m * 2 ** -24 : e === 31 ? NaN : sg * (1 + m / 1024) * 2 ** (e - 15); };
      const snorm = (v) => Math.max(-1, ((v << 16) >> 16) / 32767);
      const sunDir = diag.sunDirection, sunIrr = diag.sunIrradiance;
      const L = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const out = [];
      for (let i = 0; i < N; i++) {
        if (keys[i] < 3 || ((life[i] >> 16) & 3) !== 2) continue;
        const w = gu[i * 4 + 3];
        let ex = snorm(w & 0xffff), ey = snorm(w >>> 16), nz = 1 - Math.abs(ex) - Math.abs(ey);
        const t = Math.max(-nz, 0); ex += ex >= 0 ? -t : t; ey += ey >= 0 ? -t : t;
        const nl = Math.hypot(ex, ey, nz), n = [ex / nl, ey / nl, nz / nl];
        const m0 = mat[i * mw], m1 = mat[i * mw + 1], m2 = mat[i * mw + 2];
        const alb = [(m0 & 255) / 255, ((m0 >>> 8) & 255) / 255, ((m0 >>> 16) & 255) / 255]; // pack4x8unorm
        const emit = L(f16(m1 & 0xffff), f16(m1 >>> 16), f16(m2 & 0xffff));
        const ndl = Math.max(0, n[0] * sunDir[0] + n[1] * sunDir[1] + n[2] * sunDir[2]);
        const v = f16(sun[i] & 0xffff);
        const w0 = ind[i * iw], w1 = ind[i * iw + 1], l0 = loc[i * lw], l1 = loc[i * lw + 1];
        const k = 1 / Math.PI;
        out.push(gf[i * 4], gf[i * 4 + 1], gf[i * 4 + 2], n[0], n[1], n[2],
          L(alb[0] * sunIrr[0], alb[1] * sunIrr[1], alb[2] * sunIrr[2]) * v * ndl * k,
          L(alb[0] * f16(l0 & 0xffff), alb[1] * f16(l0 >>> 16), alb[2] * f16(l1 & 0xffff)) * k,
          L(alb[0] * f16(w0 & 0xffff), alb[1] * f16(w0 >>> 16), alb[2] * f16(w1 & 0xffff)) * k,
          f16(w1 >>> 16), v, ndl, emit, (life[i] >> 19) & 1, (life[i] >> 20) & 1,
          L(alb[0] * sunIrr[0], alb[1] * sunIrr[1], alb[2] * sunIrr[2]) * k, L(alb[0], alb[1], alb[2]));
      }
      // Last step's per-lane diagnostic codes (GI_SURFACE_CACHE_DIAG, staging flags word bits 12..20).
      const code = {};
      if (res.staging && res.updateQueue) {
        const [qb, stb] = await Promise.all([res.updateQueue, res.staging].map(read));
        const q = new Uint32Array(qb), st = new Float32Array(stb);
        const c = { lanes: 0, sunNear: 0, sunVsm: 0, vsmPage: 0, vsmUnqualified: 0,
          hall: { traced: 0, blocked: 0, blockedNearLight: 0, endCoarse: 0, unknown: 0 },
          corridor: { traced: 0, blocked: 0, blockedNearLight: 0, endCoarse: 0, unknown: 0 } };
        for (let lane = 0; lane < q.length; lane++) {
          const cell = q[lane];
          if (cell === 0xffffffff || cell >= N) continue;
          const w = Math.round(st[lane * 8]);
          c.lanes++;
          if (w & (1 << 12)) { c.sunNear++; if (w & (1 << 13)) c.sunVsm++; if (w & (1 << 14)) c.vsmPage++; if (w & (1 << 15)) c.vsmUnqualified++; }
          if (w & (1 << 16)) {
            const g = gf[cell * 4] > 6.0 ? c.corridor : c.hall;
            g.traced++;
            if (w & (1 << 17)) { g.blocked++; if (w & (1 << 18)) g.blockedNearLight++; }
            if (w & (1 << 19)) g.endCoarse++;
            if (w & (1 << 20)) g.unknown++;
          }
        }
        Object.assign(code, c);
      }
      return { stride: 17, data: out, sunDirection: sunDir, sunIrradiance: sunIrr, rayWord: diag.rayWord ?? null,
        sunVsmReady: diag.sunVsmReady ?? null, code };
    });
    if (cells.error) throw new Error(cells.error);
    const FINE_ZONE = 7.2; // GI_SURFACE_CACHE_FINE_ZONE_M (gi_world_trace FINE_GUARANTEED_RADIUS - 0.15)
    const P = cam.projectionMatrix, V = cam.viewMatrix, C = cam.position;
    const mul = (M, v) => [0, 1, 2, 3].map((r) => M[r] * v[0] + M[4 + r] * v[1] + M[8 + r] * v[2] + M[12 + r] * v[3]);
    const Lp = (c, i) => W709[0] * c.data[i * c.stride] + W709[1] * c.data[i * c.stride + 1] + W709[2] * c.data[i * c.stride + 2];
    const acc = { sun: [0, 0], local: [0, 0], localHall: [0, 0], localCorridor: [0, 0], ind: [0, 0], outgoing: [0, 0], spec: [0, 0] }, byCount = {};
    const vis = { near: [0, 0, 0, 0], farExact: [0, 0, 0, 0], farUnsnapped: [0, 0, 0, 0] }; // n, sumCache, sumScreen, litOnScreenDarkInCache
    let matched = 0, nonFinite = 0, localPixels = 0, localDiffZero = 0, localDiffExceeds = 0, sunDiffExceeds = 0;
    // Sun decomposition (2026-12-11): C cache, R2 cache albedo + screen V, R1 screen albedo + screen V, S term_sun_diff.
    const dec = { C: 0, R2: 0, R1: 0, S: 0 };
    const E = cells.sunIrradiance;
    // H11 (2026-12-11): per screen instance, cache vs screen albedo, sun-weighted (R2 / R1) and unweighted.
    const perInst = new Map();
    // H22 (2026-12-11): screen diffInd / cache E_ind binned by the camera's view cosine |n.v| at the cell, INCLUDING
    // grazing cells (< 0.2) that every other statistic here skips. The cache is view-independent; if the ratio rises
    // at grazing the extra energy comes from the view-dependent screen-probe pipeline.
    const COSV_EDGES = [0, 0.1, 0.2, 0.3, 0.5, 0.7, 1.01], byCosV = COSV_EDGES.slice(1).map(() => [0, 0, 0]);
    const d = cells.data, S = cells.stride;
    for (let j = 0; j < d.length; j += S) {
      const p = [d[j], d[j + 1], d[j + 2]], n = [d[j + 3], d[j + 4], d[j + 5]];
      const toCam = [C[0] - p[0], C[1] - p[1], C[2] - p[2]], dist = Math.hypot(...toCam);
      const cosV = (toCam[0] * n[0] + toCam[1] * n[1] + toCam[2] * n[2]) / dist;
      if (cosV < 0.02) continue;
      const c = mul(P, mul(V, [...p, 1]));
      if (c[3] <= 1e-3) continue;
      const x = Math.floor((c[0] / c[3] * 0.5 + 0.5) * W), y = Math.floor((0.5 - c[1] / c[3] * 0.5) * H);
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      const i = y * W + x;
      if (!(ch.term_sun.data[i * 4 + 3] > 0.5)) continue;
      const cellSize = 0.125 * 2 ** Math.max(0, Math.floor(Math.log2(Math.max(dist, 6) / 6)));
      // Depth match: unchanged for cosV >= 0.2; at grazing the footprint along the surface grows as 1 / cos.
      if (Math.abs(ch.depth_linear.data[i * ch.depth_linear.stride] - dist) > (0.6 * cellSize + 0.05) * Math.max(1, 0.2 / cosV)) continue;
      if (Lp(ch.albedo, i) < 0.02) continue;
      if (!Number.isFinite(d[j + 6] + d[j + 7] + d[j + 8] + d[j + 12])) { nonFinite++; continue; }
      {
        const b = COSV_EDGES.findIndex((e, k) => cosV >= e && cosV < COSV_EDGES[k + 1]);
        if (b >= 0) { byCosV[b][0]++; byCosV[b][1] += d[j + 8]; byCosV[b][2] += Lp(ch.term_diff_ind, i); }
      }
      if (cosV < 0.2) continue;
      matched++;
      const cellDist = Math.hypot(p[0] - cam.position[0], p[1] - cam.position[1], p[2] - cam.position[2]);
      // Symmetric (2026-12-11): group by the CELL's geometric facing (n.l > 0.05), not by term_sun > 0 (already
      // multiplied by the screen shadow, which kept only screen-lit pixels and biased vScreen toward 1).
      if (d[j + 11] > 0.05) {
        const sv = ch.sun_shadow.data[i * ch.sun_shadow.stride];
        const g = cellDist <= FINE_ZONE ? vis.near : d[j + 14] ? vis.farExact : vis.farUnsnapped;
        g[0]++; g[1] += d[j + 10]; g[2] += sv; if (sv > 0.5 && d[j + 10] < 0.5) g[3]++;
      }
      const tLocal = Lp(ch.term_local, i), tLocalDiff = Lp(ch.term_local_diff, i), tTotal = Lp(ch.term_total, i);
      if (tLocal > 1e-5) { localPixels++; if (tLocalDiff <= 0) localDiffZero++; }
      // Self-check of the channel: the diffuse part can never exceed the whole term (beyond f16 rounding).
      if (tLocalDiff > tLocal * 1.01 + 1e-6) localDiffExceeds++;
      acc.sun[0] += d[j + 6]; acc.sun[1] += Lp(ch.term_sun_diff, i);
      {
        const vS = ch.sun_shadow.data[i * ch.sun_shadow.stride], ndl = d[j + 11], a = ch.albedo, ai = i * a.stride;
        dec.C += d[j + 6];
        dec.R2 += d[j + 15] * vS * ndl;
        dec.R1 += (W709[0] * a.data[ai] * E[0] + W709[1] * a.data[ai + 1] * E[1] + W709[2] * a.data[ai + 2] * E[2]) / Math.PI * vS * ndl;
        dec.S += Lp(ch.term_sun_diff, i);
        if (Lp(ch.term_sun_diff, i) > Lp(ch.term_sun, i) * 1.01 + 1e-6) sunDiffExceeds++;
        if (instanceIds) {
          const id = instanceIds[i];
          const g = perInst.get(id) ?? { n: 0, r2: 0, r1: 0, albCache: 0, albScreen: 0, ratioSum: 0, ratioN: 0, x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, staleSuspect: 0 };
          const aScreen = W709[0] * a.data[ai] + W709[1] * a.data[ai + 1] + W709[2] * a.data[ai + 2], aCache = d[j + 16];
          g.n++; g.r2 += d[j + 15] * vS * ndl;
          g.r1 += (W709[0] * a.data[ai] * E[0] + W709[1] * a.data[ai + 1] * E[1] + W709[2] * a.data[ai + 2] * E[2]) / Math.PI * vS * ndl;
          g.albCache += aCache; g.albScreen += aScreen;
          if (aScreen > 0.02) { g.ratioSum += aCache / aScreen; g.ratioN++; }
          g.x += p[0]; g.y += p[1]; g.z += p[2]; g.nx += n[0]; g.ny += n[1]; g.nz += n[2];
          perInst.set(id, g);
        }
      }
      acc.local[0] += d[j + 7]; acc.local[1] += tLocalDiff;
      const lg = p[0] > 6.0 ? acc.localCorridor : acc.localHall;
      lg[0] += d[j + 7]; lg[1] += tLocalDiff;
      acc.ind[0] += d[j + 8]; acc.ind[1] += Lp(ch.term_diff_ind, i);
      acc.outgoing[0] += d[j + 12] + d[j + 6] + d[j + 7] + d[j + 8]; acc.outgoing[1] += tTotal;
      acc.spec[0] += Lp(ch.term_spec_ind, i) + Math.max(tLocal - tLocalDiff, 0); acc.spec[1] += tTotal;
      const b = d[j + 9] >= 32 ? "32" : d[j + 9] >= 16 ? "16-31" : d[j + 9] >= 6 ? "6-15" : "<6";
      (byCount[b] ??= [0, 0, 0])[0]++;
      byCount[b][1] += d[j + 8]; byCount[b][2] += Lp(ch.term_diff_ind, i);
    }
    const r = (a) => (a[1] > 0 ? +(a[0] / a[1]).toFixed(3) : null);
    const vg = (g) => ({ cells: g[0], vCache: g[0] ? +(g[1] / g[0]).toFixed(3) : null, vScreen: g[0] ? +(g[2] / g[0]).toFixed(3) : null, litOnScreenDarkInCache: g[3] });
    emit({
      check: "cachevs", pose: o.pose, settle: o.settle ?? 1200, readyCells: d.length / S, matched, nonFinite,
      sun: { direction: cells.sunDirection, irradiance: cells.sunIrradiance },
      sunVis: { nearFineZone: vg(vis.near), farSnapped: vg(vis.farExact), farUnsnapped: vg(vis.farUnsnapped) },
      cacheOverScreen: {
        local: r(acc.local), localHall: r(acc.localHall), localCorridor: r(acc.localCorridor),
        ind: r(acc.ind), outgoing: r(acc.outgoing),
        // cache albedo/pi x E_sun x V x n.l vs screen DIFFUSE sun (term_sun_diff): same quantity both sides.
        sunDiffuse: r(acc.sun)
      },
      updateCodes: cells.code, sunVsmReady: cells.sunVsmReady,
      albedoByInstance: (() => {
        const totalR1 = [...perInst.values()].reduce((s, g) => s + g.r1, 0) || 1;
        const f = (v) => +v.toFixed(3);
        return [...perInst.entries()].sort((a, b) => b[1].r1 - a[1].r1).slice(0, 16).map(([id, g]) => ({
          instance: id, cells: g.n, sunWeightShare: f(g.r1 / totalR1), sunWeighted_R2_over_R1: g.r1 > 0 ? f(g.r2 / g.r1) : null,
          meanAlbCache: f(g.albCache / g.n), meanAlbScreen: f(g.albScreen / g.n), meanCellRatio: g.ratioN ? f(g.ratioSum / g.ratioN) : null,
          centroid: [f(g.x / g.n), f(g.y / g.n), f(g.z / g.n)], meanNormal: [f(g.nx / g.n), f(g.ny / g.n), f(g.nz / g.n)] }));
      })(),
      sunDecomposition: { visibility_C_over_R2: r([dec.C, dec.R2]), albedo_R2_over_R1: r([dec.R2, dec.R1]),
        screenChannel_R1_over_S: r([dec.R1, dec.S]), total_C_over_S: r([dec.C, dec.S]),
        sunDiffExceedsSun: sunDiffExceeds, sums: { C: +dec.C.toExponential(3), R2: +dec.R2.toExponential(3), R1: +dec.R1.toExponential(3), S: +dec.S.toExponential(3) } },
      screenSpecShareLowerBound: r(acc.spec),
      localDiffCoverage: { pixelsWithLocal: localPixels, localDiffZero, localDiffExceeds,
        note: localDiffExceeds > 0.01 * matched ? "INVALID: term_local_diff > term_local (channel broken)"
          : localDiffZero > 0.5 * localPixels ? "term_local_diff ~0: MegaLights path (unsupported), local ratio invalid" : "ok" },
      indBySampleCount: Object.fromEntries(Object.entries(byCount).map(([k, v]) => [k, { cells: v[0], ratio: r([v[1], v[2]]) }])),
      indScreenOverCacheByCosV: Object.fromEntries(byCosV.map((v, k) => [`${COSV_EDGES[k]}-${COSV_EDGES[k + 1]}`,
        { cells: v[0], screenOverCache: v[1] > 0 ? +(v[2] / v[1]).toFixed(3) : null }]))
    });
  },
  async timing(o, { s, adapter, pose }) {
    for (const id of o.poses ?? [o.pose]) {
      await adapter.setPose(s, pose(id));
      await adapter.step(s, o.settle ?? 300);
      emit({ check: "timing", pose: id, ...(await perfWhile(s, {})) });
    }
  },
  async motion(o, { s, adapter }) {
    const views = await s.page.evaluate(() => globalThis.parityLab.views);
    const V = (id) => ({ position: views[id].position, target: views[id].target });
    await adapter.setPose(s, { view: "hall" });
    await adapter.step(s, o.settle ?? 600);
    emit({ check: "motion", leg: `static hall ${o.settle ?? 600}`, cache: await readCells(s, null) });
    const route = ["hall", "floor", "shafts", "atrium", "glass", "corridor", "hall"];
    for (let i = 0; i + 1 < route.length; i++) {
      const t = await perfWhile(s, { from: V(route[i]), to: V(route[i + 1]), frames: 120 });
      const gi = Object.fromEntries(Object.entries(t.scopes ?? {}).filter(([k]) => k.startsWith("GI/")));
      emit({ check: "motion", leg: `${route[i]}->${route[i + 1]}`, frame: t.frame, gi, error: t.error, cache: await readCells(s, null) });
    }
    const w = await perfWhile(s, { from: V("hall"), to: V("hall"), frames: 120, whipDeg: 70 });
    emit({ check: "motion", leg: "whip hall ±70°", frame: w.frame, error: w.error, cache: await readCells(s, null) });
  }
};

async function main() {
  const o = parse(process.argv.slice(2));
  emit(effective(o));
  const t0 = Date.now();
  if (o.check === "terms") {
    await CHECKS.terms(o);
  } else {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `quick-${o.check}`, waitMs: 120_000 });
    let scene;
    try {
      scene = await openScene(o);
      await CHECKS[o.check](o, scene);
      // Async pipeline-compile failures only reach the console (the engine falls back silently): surface them.
      if (scene.s.consoleErrors.length) {
        const gpuErrors = await scene.s.page.evaluate(() => {
          const lab = globalThis.parityLab ?? globalThis.giLab;
          return lab?.report?.().gpuErrors ?? null;
        }).catch(() => null);
        emit({ stage: "console-errors", errors: scene.s.consoleErrors.slice(0, 6), gpuErrors: (gpuErrors ?? []).slice(0, 4).map((e) => String(e).slice(0, 500)) });
      }
    } finally {
      await scene?.s.close().catch(() => {});
      lock.release();
    }
  }
  emit({ stage: "done", check: o.check, wallS: Math.round((Date.now() - t0) / 100) / 10 });
  if (o.out) writeFileSync(resolve(o.out), JSON.stringify(records, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 1; });
}
