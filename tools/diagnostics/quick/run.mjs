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
//             --pose hall  --settle 2400  --frames 16
//   cells     GI surface cache state: capacity, occupancy, new / pending / ready / void, wide; --box x0,y0,z0,x1,y1,z1
//             adds per-normal-axis groups (eInd, sun visibility, albedo) inside the box
//             --pose hall  --settle 1200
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
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { acquireGpuLock } from "../../ecp/gpu-lock.mjs";
import { ADAPTERS } from "../browser/adapters.mjs";
import { REPO_ROOT, openSession } from "../browser/session.mjs";

const CASE_ID = "pg-lighting-parity";
const W709 = [0.2126, 0.7152, 0.0722];

function parse(argv) {
  const [check, ...rest] = argv;
  const o = { check, poses: null, pose: "hall", settle: null, frames: 2400, every: 60, box: null, override: [], query: "", out: null };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i], v = () => rest[++i];
    if (a === "--poses") o.poses = v().split(",");
    else if (a === "--pose") o.pose = v();
    else if (a === "--settle") o.settle = Number(v());
    else if (a === "--frames") o.frames = Number(v());
    else if (a === "--every") o.every = Number(v());
    else if (a === "--box") o.box = v().split(",").map(Number);
    else if (a === "--override") o.override = v().split(",");
    else if (a === "--query") o.query = v();
    else if (a === "--out") o.out = v();
    else throw new Error(`unknown option ${a}`);
  }
  if (!CHECKS[o.check]) throw new Error(`usage: run.mjs <${Object.keys(CHECKS).join("|")}> [options]`);
  return o;
}

const records = [];
const emit = (r) => { records.push(r); console.log(JSON.stringify(r)); };

/** Fresh paused lighting-parity page set up exactly like component-ledger.mjs. */
async function openScene(o) {
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${CASE_ID}/pg.case.json`), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  const s = await openSession({ viewport: caseDef.viewport });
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
    const need = box ? [res.keys, res.life, res.geometry, res.indirect, res.sun, res.material] : [res.keys, res.life];
    const bufs = await Promise.all(need.map(read));
    const keys = new Uint32Array(bufs[0]), life = new Uint32Array(bufs[1]);
    const N = keys.length, st = [0, 0, 0, 0];
    let empty = 0, wide = 0;
    for (let i = 0; i < N; i++) { if (keys[i] === 0) { empty++; continue; } st[(life[i] >> 16) & 3]++; wide += (life[i] >> 19) & 1; }
    const out = { capacity: N, occupancy: +((N - empty) / N).toFixed(4), wide, byState: { new: st[0], pending: st[1], ready: st[2], void: st[3] } };
    if (!box) return out;
    const gu = new Uint32Array(bufs[2]), gf = new Float32Array(bufs[2]), ind = new Uint32Array(bufs[3]), sun = new Uint32Array(bufs[4]), mat = new Uint32Array(bufs[5]);
    const iw = ind.length / N, mw = mat.length / N;
    const f16 = (h) => { const e = (h >> 10) & 31, m = h & 1023, sg = h & 0x8000 ? -1 : 1; return e === 0 ? sg * m * 2 ** -24 : e === 31 ? NaN : sg * (1 + m / 1024) * 2 ** (e - 15); };
    const snorm = (v) => Math.max(-1, ((v << 16) >> 16) / 32767);
    const groups = {};
    for (let i = 0; i < N; i++) {
      if (keys[i] === 0) continue;
      const x = gf[i * 4], y = gf[i * 4 + 1], z = gf[i * 4 + 2];
      if (x < box[0] || y < box[1] || z < box[2] || x > box[3] || y > box[4] || z > box[5]) continue;
      const w = gu[i * 4 + 3];
      let ex = snorm(w & 0xffff), ey = snorm(w >>> 16), nz = 1 - Math.abs(ex) - Math.abs(ey);
      const t = Math.max(-nz, 0); ex += ex >= 0 ? -t : t; ey += ey >= 0 ? -t : t;
      const a = [ex, ey, nz], k = [0, 1, 2].reduce((b, c) => (Math.abs(a[c]) > Math.abs(a[b]) ? c : b), 0);
      const key = `${a[k] < 0 ? "-" : "+"}${"xyz"[k]} ${["new", "pending", "ready", "void"][(life[i] >> 16) & 3]}${(life[i] >> 19) & 1 ? " wide" : ""}`;
      const g = (groups[key] ??= { n: 0, eInd: 0, sunVis: 0, alb: 0 });
      const w0 = ind[i * iw], w1 = ind[i * iw + 1], m0 = mat[i * mw], m1 = mat[i * mw + 1];
      g.n++;
      g.eInd += 0.2126 * f16(w0 & 0xffff) + 0.7152 * f16(w0 >>> 16) + 0.0722 * f16(w1 & 0xffff);
      g.sunVis += f16(sun[i] & 0xffff);
      g.alb += 0.2126 * f16(m0 & 0xffff) + 0.7152 * f16(m0 >>> 16) + 0.0722 * f16(m1 & 0xffff);
    }
    for (const g of Object.values(groups)) { g.eInd = +(g.eInd / g.n).toFixed(4); g.sunVis = +(g.sunVis / g.n).toFixed(3); g.alb = +(g.alb / g.n).toFixed(3); }
    out.box = Object.fromEntries(Object.entries(groups).sort((a, b) => b[1].n - a[1].n));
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

const CHECKS = {
  async terms(o) {
    const args = ["tools/diagnostics/component-ledger.mjs", "--engine-only", "--poses", (o.poses ?? [o.pose]).join(","), "--pose-settle", String(o.settle ?? 2400)];
    const r = spawnSync(process.execPath, args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    for (const line of r.stdout.split(/\r?\n/)) {
      try { const j = JSON.parse(line); if (j.stage === "engine" || j.stage === "done") emit(j); } catch { /* not a record */ }
    }
    if (r.status !== 0) throw new Error(r.stderr.split(/\r?\n/).slice(-6).join(" | "));
    return "external";
  },
  async converge(o, { s, adapter, pose }) {
    await s.ecp("visual", "set_lighting_terms", { on: true });
    await adapter.setPose(s, pose(o.pose));
    for (let f = o.every; f <= o.frames; f += o.every) {
      await adapter.step(s, o.every);
      const r = await s.ecp("visual", "capture_aov_float", { channels: ["term_total", "term_diff_ind", "term_spec_ind"], includeBinary: false });
      const c = r.channels;
      emit({ check: "converge", pose: o.pose, frame: f, total: lum(c.term_total?.stats?.mean), diffInd: lum(c.term_diff_ind?.stats?.mean), specInd: lum(c.term_spec_ind?.stats?.mean) });
    }
    const last = records.filter((x) => x.check === "converge");
    const end = last.at(-1)?.diffInd ?? 0;
    const reach = (q) => last.find((x) => x.diffInd >= q * end)?.frame ?? null;
    emit({ check: "converge", pose: o.pose, summary: { diffIndEnd: end, frameTo90: reach(0.9), frameTo95: reach(0.95), frameTo99: reach(0.99) } });
  },
  async noise(o, { s, adapter, pose }) {
    const names = ["term_emit", "term_sun", "term_local", "term_diff_ind", "term_spec_ind", "term_total"];
    await s.ecp("visual", "set_lighting_terms", { on: true });
    await adapter.setPose(s, pose(o.pose));
    await adapter.step(s, o.settle ?? 2400);
    const series = Object.fromEntries(names.map((n) => [n, []]));
    const n = Math.min(o.frames, 64);
    for (let f = 0; f < n; f++) {
      if (f > 0) await adapter.step(s, 1);
      const r = await s.ecp("visual", "capture_aov_float", { channels: names, includeBinary: false });
      for (const k of names) series[k].push(lum(r.channels[k]?.stats?.mean));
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
      relStd4: Object.fromEntries(names.map((k) => [k, spread(series[k], 4)]))
    });
  },
  async cells(o, { s, adapter, pose }) {
    await adapter.setPose(s, pose(o.pose));
    await adapter.step(s, o.settle ?? 1200);
    emit({ check: "cells", pose: o.pose, settle: o.settle ?? 1200, ...(await readCells(s, o.box)) });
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
  const t0 = Date.now();
  if (o.check === "terms") {
    await CHECKS.terms(o);
  } else {
    const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `quick-${o.check}`, waitMs: 120_000 });
    let scene;
    try {
      scene = await openScene(o);
      await CHECKS[o.check](o, scene);
    } finally {
      await scene?.s.close().catch(() => {});
      lock.release();
    }
  }
  emit({ stage: "done", check: o.check, wallS: Math.round((Date.now() - t0) / 100) / 10 });
  if (o.out) writeFileSync(resolve(o.out), JSON.stringify(records, null, 2));
}

main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 1; });
