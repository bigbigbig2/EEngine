#!/usr/bin/env node
// Automated Hardware Roofline (T_floor, eta), P2 Dynamic Tail-Spike, P4 `0 Pass / 0 B` Feature-Off, and
// Serial 4-Leg `A1 -> B1 -> B2 -> A2` ABBA Gate (`docs/performance/README.md`).
//
// Subcommands:
//   node tools/diagnostics/roofline-ledger.mjs audit [--case pg-lighting-parity] [--poses hall,atrium]
//        [--render-scale 1.0] [--frames 48] [--settle 360] [--gpu gtx-1650-ti|rtx-2060-super] [--motion]
//   node tools/diagnostics/roofline-ledger.mjs zero-tax [--case pg-lighting-parity] [--features ao,sssr,gi,bloom]
//   node tools/diagnostics/roofline-ledger.mjs abba --a-override <id[,id]> [--b-override <id[,id]>]
//        [--a-effects <json>] [--b-effects <json>] [--case pg-lighting-parity] [--pose hall] [--frames 48]
//   node tools/diagnostics/roofline-ledger.mjs offline <input.json> [--gpu gtx-1650-ti]
//
// Exit code (verdict.mjs contract): 0 PASS, 1 FAIL (Roofline debt / tail spike / residual pass or VRAM / ABBA
// regression), 2 INVALID (incl. two production scopes sharing one owner/name key: their times would be summed),
// 3 run error, 4 UNCOVERED. abba reports two judgements: `status` = regression screen (≤ +2 %), `abba.netWin` =
// the only basis for an optimisation claim (block-mean interval, B−A upper bound < 0).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { probeGpuClockLock, sampleGpuClocks } from "./lib/gpu-clock.mjs";
import { buildReceipt } from "./lib/evidence-set.mjs";
import { ADAPTERS, resetPoseState, waitWorldSdfQuiet } from "./browser/adapters.mjs";
import { REPO_ROOT, openSession } from "./browser/session.mjs";
import {
  evaluateAbba,
  evaluateSteadyRoofline,
  evaluateTailSpikes,
  evaluateZeroWhenOff,
  resolveGpuProfile
} from "./lib/roofline-model.mjs";
import { combine, exitCodeFor } from "./verdict.mjs";

const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

export function parseRooflineArgs(argv) {
  const mode = argv[0] && !argv[0].startsWith("--") ? argv[0] : "audit";
  const rest = argv[0] === mode ? argv.slice(1) : argv;
  const o = {
    mode, // "audit" | "zero-tax" | "abba" | "offline"
    input: null,
    caseId: "pg-lighting-parity",
    poses: null,
    pose: "hall",
    renderScale: 1.0,
    // Card D5: FrameStore supports >= 512 continuous capture frames in a single session.
    frames: 48,
    captures: 3,
    warmup: 12,
    settle: 360,
    gpu: null,
    motion: false,
    features: ["ao", "sssr", "gi", "bloom"],
    aOverride: [],
    bOverride: [],
    aEffects: null,
    bEffects: null,
    maxLivePasses: null,
    minScopeEta: 0.15,
    minModeledCoverage: 0.85
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--case") o.caseId = rest[++i];
    else if (a === "--poses") o.poses = rest[++i].split(",").filter(Boolean);
    else if (a === "--pose") o.pose = rest[++i];
    else if (a === "--render-scale") o.renderScale = Number(rest[++i]);
    else if (a === "--frames") o.frames = Math.max(8, Math.min(512, Number(rest[++i])));
    else if (a === "--captures") o.captures = Math.max(1, Number(rest[++i]));
    else if (a === "--warmup") o.warmup = Math.max(2, Number(rest[++i]));
    else if (a === "--settle") o.settle = Math.max(16, Number(rest[++i]));
    else if (a === "--gpu") o.gpu = rest[++i];
    else if (a === "--motion") o.motion = true;
    else if (a === "--features") o.features = rest[++i].split(",").filter(Boolean);
    else if (a === "--a-override") o.aOverride = rest[++i].split(",").filter(Boolean);
    else if (a === "--b-override") o.bOverride = rest[++i].split(",").filter(Boolean);
    else if (a === "--a-effects") o.aEffects = JSON.parse(rest[++i]);
    else if (a === "--b-effects") o.bEffects = JSON.parse(rest[++i]);
    else if (a === "--max-live-passes") o.maxLivePasses = Number(rest[++i]);
    else if (a === "--min-eta") o.minScopeEta = Number(rest[++i]);
    else if (a === "--min-coverage") o.minModeledCoverage = Math.max(0, Math.min(1, Number(rest[++i])));
    else if (!a.startsWith("--") && mode === "offline") o.input = resolve(a);
    else throw new Error(`Unknown option '${a}'`);
  }
  return o;
}

function defaultGpuHint(cliGpu) {
  if (cliGpu) return cliGpu;
  const manifestPath = resolve(REPO_ROOT, ".local/tools/toolchain-manifest.json");
  if (existsSync(manifestPath)) {
    try {
      const m = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (m.gpu?.name) return m.gpu.name;
    } catch { /* fallback */ }
  }
  return "gtx-1650-ti";
}

/** Drive `frames + warmup` live stepped frames while `perf.capture` records hardware GPU timestamps for ALL scopes. */
async function captureGpuPerf(session, opts) {
  // R0-5: bracket every capture with GPU clock samples (clock locking is unsupported on mobile GPUs).
  const before = sampleGpuClocks();
  const cap = await captureGpuPerfInPage(session, opts);
  return { ...cap, clock: { before, after: sampleGpuClocks() } };
}

async function captureGpuPerfInPage(session, { hook, frames = 48, warmup = 12, driver = null }) {
  return session.page.evaluate(async ({ hook, frames, warmup, driver }) => {
    const lab = globalThis[hook];
    const bridge = globalThis.__EENGINE_ECP__;
    const device = bridge.renderer.device;
    let done = false, res = null, err = null;
    const p = bridge.invoke("perf", "capture", { frames, warmup, includeDocument: true, timeoutMs: 90000 })
      .then((x) => { res = x; })
      .catch((e) => { err = String(e?.message ?? e); })
      .finally(() => { done = true; });

    const totalDrive = frames + warmup + 8;
    let deferredStalls = 0;
    for (let i = 0; !done && i < totalDrive + 400; i++) {
      if (driver?.whipFrom) {
        const k = Math.min(1, (i + 1) / Math.max(1, frames + warmup));
        const a = ((driver.whipDeg ?? 70) * Math.PI / 180) * Math.sin(k * Math.PI * 4);
        const f = driver.whipFrom;
        const dx = f.target[0] - f.position[0], dz = f.target[2] - f.position[2];
        const c = Math.cos(a), sn = Math.sin(a);
        lab.setCamera(f.position, [f.position[0] + dx * c - dz * sn, f.target[1], f.position[2] + dx * sn + dz * c], false);
      }
      const prevCount = Number(bridge.renderer?.frame_count ?? bridge.renderer?.frameCount ?? -1);
      lab.frames(1, 1 / 60);
      await device.queue.onSubmittedWorkDone();
      const nextCount = Number(bridge.renderer?.frame_count ?? bridge.renderer?.frameCount ?? -1);
      // If async PSO compilation caused the frame to defer (0 commands submitted), yield wall time
      // instead of burning all loop iterations in milliseconds before the pipeline finishes compiling.
      if (prevCount >= 0 && nextCount === prevCount && deferredStalls < 200) {
        deferredStalls++;
        i--;
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    await p;
    if (err || !res) throw new Error(err ?? "perf.capture returned null");

    // Summarize ALL production GPU scopes from `res.document` so scopes outside top-20 are never omitted.
    let allScopes = res.topScopes ?? [];
    const doc = res.document;
    let scopeKeyCollisions = [];
    const docScopes = doc?.catalogs?.scopes ?? doc?.catalog?.scopes ?? null;
    if (docScopes) {
      const ids = new Map();
      for (const s of docScopes) {
        if (s.domain !== "gpu" || s.role !== "production") continue;
        const k = `${s.owner}/${s.name}`;
        ids.set(k, [...(ids.get(k) ?? []), s.id]);
      }
      scopeKeyCollisions = [...ids].filter(([, v]) => v.length > 1).map(([key, v]) => ({ key, ids: v }));
    }
    if (doc?.frames?.length && docScopes) {
      const cat = new Map(docScopes.map((s) => [s.id, s]));
      const series = new Map();
      for (const fr of doc.frames) {
        if (fr.outcome !== "submitted" || fr.finalization !== "complete") continue;
        const perFrame = new Map();
        for (const t of fr.timings ?? []) {
          const sc = cat.get(t.scopeId);
          if (!sc || sc.domain !== "gpu" || sc.role !== "production" || t.status !== "available" || t.durationMs == null) continue;
          const key = `${sc.owner}/${sc.name}`;
          perFrame.set(key, { owner: sc.owner, name: sc.name, ms: (perFrame.get(key)?.ms ?? 0) + t.durationMs });
        }
        for (const [k, v] of perFrame) {
          if (!series.has(k)) series.set(k, { owner: v.owner, name: v.name, samples: [] });
          series.get(k).samples.push(v.ms);
        }
      }
      const pct = (arr, q) => {
        const s = [...arr].sort((a, b) => a - b);
        return s[Math.min(s.length - 1, Math.floor((q / 100) * (s.length - 1)))];
      };
      if (series.size > 0) {
        allScopes = [...series.values()].map((e) => ({
          owner: e.owner,
          name: e.name,
          samples: e.samples.length,
          meanMs: e.samples.reduce((a, b) => a + b, 0) / e.samples.length,
          p50Ms: pct(e.samples, 50),
          p95Ms: pct(e.samples, 95),
          p99Ms: pct(e.samples, 99)
        }));
      }
    }
    const { document: _drop, ...clean } = res;
    return { ...clean, allScopes, scopeKeyCollisions, frameSamplesMs: res.frameSamples?.productionUnionMs ?? null };
  }, { hook, frames, warmup, driver });
}

export function aggregateMotionTailCaptures(captures) {
  const gpuSamples = [];
  let hostMax = null;
  for (const cap of captures ?? []) {
    const chunk = Array.isArray(cap?.frameSamples?.commandMs)
      ? cap.frameSamples.commandMs
      : Array.isArray(cap?.frameSamplesMs)
        ? cap.frameSamplesMs
        : [];
    for (const v of chunk) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) gpuSamples.push(v);
    }
    const hm = typeof cap?.hostAttemptWallMs?.max === "number" && Number.isFinite(cap.hostAttemptWallMs.max)
      ? cap.hostAttemptWallMs.max
      : Array.isArray(cap?.hostAttemptWallMs) && cap.hostAttemptWallMs.length
        ? Math.max(...cap.hostAttemptWallMs.filter((v) => typeof v === "number" && Number.isFinite(v)))
        : null;
    if (hm !== null) hostMax = hostMax === null ? hm : Math.max(hostMax, hm);
  }
  if (!gpuSamples.length) {
    return evaluateTailSpikes(null, hostMax !== null ? { max: hostMax } : null);
  }
  const sorted = [...gpuSamples].sort((a, b) => a - b);
  const pct = (q) => sorted[Math.min(sorted.length - 1, Math.floor((q / 100) * (sorted.length - 1)))];
  const gpuStats = {
    count: sorted.length,
    p50: pct(50),
    p95: pct(95),
    p99: pct(99),
    max: sorted[sorted.length - 1]
  };
  return evaluateTailSpikes(gpuStats, hostMax !== null ? { max: hostMax } : null);
}

export function renderRooflineHtml(report) {
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const cls = (st) => (st === "PASS" || st === "healthy" ? "ok" : st === "FAIL" || st === "roofline-debt" ? "bad" : "mid");
  let body = "";

  if (report.poses) {
    for (const p of report.poses) {
      const r = p.roofline;
      const f = r.frame ?? {};
      const rows = (r.scopes ?? []).map((s) => `<tr>
        <td style="text-align:left">${esc(s.key)}</td>
        <td>${s.p50Ms ?? "–"}</td>
        <td>${s.p95Ms ?? "–"}</td>
        <td>${s.tFloorMs ?? "–"}</td>
        <td class="${cls(s.status)}">${s.etaPct != null ? `${s.etaPct}%` : "–"}</td>
        <td>${s.wasteMs ?? "–"}</td>
        <td>${s.dramMiB ?? "–"}</td>
        <td style="text-align:left"><small>${esc(s.bottleneck)} · ${esc(s.note)}</small></td>
      </tr>`).join("");
      body += `<h2>机位 ${esc(p.id)} · <span class="${cls(r.status)}">${esc(r.status)}</span></h2>
      <p>GPU Command P50 <b>${f.commandP50Ms ?? "–"} ms</b>（P99 ${f.commandP99Ms ?? "–"} ms / Max ${f.commandMaxMs ?? "–"} ms）
      · Production Union P50 <b>${f.productionUnionP50Ms ?? "–"} ms</b>
      · 已建模理论下限合计 <b>${f.modeledFloorSumMs ?? "–"} ms</b>（聚合效率 η = <b>${f.modeledAggregateEtaPct ?? "–"}%</b>，DRAM 流量 ${f.modeledDramTrafficMiB ?? "–"} MiB/f）
      · 未归因单队列间隙 <b>${f.unattributedP50Ms ?? "–"} ms</b> (${f.unattributedFraction != null ? (f.unattributedFraction * 100).toFixed(1) : "–"}%)
      · 活跃 Pass <b>${f.livePassCount ?? "–"}</b> · 死瞬态资源 <b>${f.deadOrSingleUseResourceCount ?? 0}</b></p>
      <table><tr><th style="text-align:left">GPU Scope (按可回收余量排序)</th><th>P50 (ms)</th><th>P95 (ms)</th><th>T_floor (ms)</th><th>极限效率 η</th><th>距下限余量 (ms)</th><th>DRAM (MiB)</th><th style="text-align:left">瓶颈与字节账</th></tr>${rows}</table>`;
      if (p.tail) {
        const tm = p.tail.metrics ?? {};
        body += `<p>P2 动态甩镜长尾：<span class="${cls(p.tail.status)}">${esc(p.tail.status)}</span> · P50 ${tm.p50Ms} ms / P99 ${tm.p99Ms} ms (${tm.p99OverP50}×) / Max ${tm.maxMs} ms (${tm.maxOverP50}×，尖刺超额 +${tm.spikeExcessMs} ms)</p>`;
      }
    }
  }

  if (report.zeroTax) {
    const rows = report.zeroTax.map((z) => `<tr>
      <td style="text-align:left">${esc(z.feature)}</td>
      <td class="${cls(z.status)}">${esc(z.status)}</td>
      <td>${z.residualPassCount}</td>
      <td>${z.residualBytes}</td>
      <td style="text-align:left"><small>${esc((z.residualPasses ?? []).join(", ") || "0 Pass / 0 B 达标")}</small></td>
    </tr>`).join("");
    body += `<h2>P4 特性关闭态 0 Pass / 0 B 审计（Anchor A5）</h2>
    <table><tr><th style="text-align:left">子系统</th><th>判定</th><th>残留活跃 Pass</th><th>残留显存 (Bytes)</th><th style="text-align:left">详情</th></tr>${rows}</table>`;
  }

  if (report.abba) {
    const a = report.abba;
    const rows = (a.scopeDeltas ?? []).map((s) => `<tr>
      <td style="text-align:left">${esc(s.scope)}</td>
      <td>${s.aMs}</td><td>${s.bMs}</td>
      <td class="${s.deltaMs <= 0 ? "ok" : "bad"}">${s.deltaMs > 0 ? "+" : ""}${s.deltaMs}</td>
      <td>${s.deltaPct != null ? `${s.deltaPct > 0 ? "+" : ""}${s.deltaPct}%` : "–"}</td>
    </tr>`).join("");
    body += `<h2>串行四腿 A1 → B1 → B2 → A2 ABBA 归因 · <span class="${cls(a.status)}">${esc(a.status)}</span></h2>
    <p>A 均值 <b>${a.aMeanMs ?? "–"} ms</b>（热漂移 ${a.aDriftPct ?? "–"}%） → B 均值 <b>${a.bMeanMs ?? "–"} ms</b>（热漂移 ${a.bDriftPct ?? "–"}%）
    · 净变化 <b>${a.deltaMs ?? "–"} ms (${a.deltaPct ?? "–"}%)</b> ${a.reason ? `· 原因：${esc(a.reason)}` : ""}</p>
    <table><tr><th style="text-align:left">GPU Scope</th><th>A (ms)</th><th>B (ms)</th><th>Δ (ms)</th><th>Δ (%)</th></tr>${rows}</table>`;
  }

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>硬件 Roofline 与生命周期门禁账本</title>
<style>body{font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif;margin:18px;background:#101216;color:#e4e6eb}
table{border-collapse:collapse;width:100%;margin:10px 0}td,th{border:1px solid #2d323e;padding:4px 8px;text-align:right}
th{background:#1b1f28;color:#b8c0d4}.ok{color:#66d386;font-weight:600}.bad{color:#ee6e6e;font-weight:600}.mid{color:#e6bd5d}small{color:#949cb0}</style></head>
<body><h1>硬件 Roofline (T_floor / η) 与全生命周期门禁账本</h1>
<p>目标显卡：<b>${esc(report.gpu?.name ?? "")}</b>（峰值带宽 ${report.gpu?.bandwidthGBps ?? "–"} GB/s · FP32 ${report.gpu?.fp32Tflops ?? "–"} TFLOPS） · 总结论：<span class="${cls(report.status)}">${esc(report.status)}</span></p>
${body}</body></html>`;
}

function loadKCal0ForGpu(gpuId) {
  const p = resolve(REPO_ROOT, ".local/validation", `k-cal0-${gpuId}.json`);
  if (!existsSync(p)) return { path: null, data: null };
  try {
    const data = JSON.parse(readFileSync(p, "utf8"));
    return { path: p, data: data?.status === "PASS" ? data : null };
  } catch {
    return { path: p, data: null };
  }
}

async function main() {
  const args = parseRooflineArgs(process.argv.slice(2));
  const baseGpu = resolveGpuProfile(defaultGpuHint(args.gpu));
  const kCal0 = loadKCal0ForGpu(baseGpu.id);
  const gpu = resolveGpuProfile(baseGpu, { kCal0: kCal0.data });
  const outRoot = resolve(REPO_ROOT, ".local/diagnostics", `roofline-${args.mode}-${stamp()}`);
  mkdirSync(outRoot, { recursive: true });

  if (args.mode === "offline") {
    if (!args.input || !existsSync(args.input)) throw new Error("offline mode requires an existing capture JSON file");
    const raw = JSON.parse(readFileSync(args.input, "utf8"));
    const roofline = evaluateSteadyRoofline({
      capture: raw.capture ?? raw,
      frameGraph: raw.frameGraph ?? null,
      gpuProfile: gpu,
      viewport: raw.viewport ?? [1920, 1080],
      renderScale: raw.renderScale ?? args.renderScale,
      thresholds: {
        minScopeEta: args.minScopeEta,
        maxLivePasses: args.maxLivePasses,
        minModeledTimeCoverage: args.minModeledCoverage > 0 ? args.minModeledCoverage : null
      }
    });
    const report = { protocol: "eengine-roofline-ledger-v1", mode: "offline", status: roofline.status, gpu, poses: [{ id: raw.pose ?? "offline", roofline }] };
    writeFileSync(join(outRoot, "roofline.json"), JSON.stringify(report, null, 2));
    writeFileSync(join(outRoot, "report.html"), renderRooflineHtml(report));
    log("done", { status: report.status, out: outRoot, report: join(outRoot, "report.html") });
    process.exitCode = exitCodeFor(report.status);
    return;
  }

  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${args.caseId}/pg.case.json`), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  const hook =
    adapter.hookName ??
    (caseDef.adapter === "lighting-parity" ? "parityLab" : caseDef.adapter === "gi-lab" ? "giLab" : "provingGround");
  const viewport = caseDef.viewport ?? [1920, 1080];
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `roofline-${args.mode}`, waitMs: 120_000 });
  let session;
  let report;
  try {
    session = await openSession({ viewport });
    await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
    await adapter.ready(session);
    await adapter.configure(session, caseDef);
    await adapter.step(session, 2);
    if (!(await adapter.waitForFrames(session)).ready) throw new Error("Renderer produced no frame after configuring scene");
    await waitWorldSdfQuiet(session, adapter);
    await session.ecp("perf", "set_effects", { renderScale: args.renderScale, temporal: true });
    // Wait for async pipeline compilation (e.g. 3-Pass Native TSR v2 at renderScale < 1.0) to finish
    // and commit at least 2 real frames before driving the perf capture loop.
    const waitCommittedFrames = async (minCommitted = 2, maxWaitMs = 20_000) => {
      const fg0 = await session.ecp("arch", "audit_framegraph", {});
      const baseFrame = Number(fg0?.frameCount ?? 0);
      let lastFrame = baseFrame;
      const deadline = Date.now() + maxWaitMs;
      while (Date.now() < deadline) {
        await adapter.step(session, 2);
        const fg = await session.ecp("arch", "audit_framegraph", {});
        const cur = Number(fg?.frameCount ?? 0);
        if (cur >= baseFrame + minCommitted) break;
        if (cur === lastFrame) await new Promise((r) => setTimeout(r, 50));
        lastFrame = cur;
      }
    };
    await waitCommittedFrames(2);
    const capabilities = await session.ecp("session", "capabilities", {}).catch(() => null);
    const adapterInfo = await session.page.evaluate(async () => {
      const a = await navigator.gpu?.requestAdapter?.();
      const info = a?.info ?? null;
      return info
        ? { vendor: info.vendor ?? null, architecture: info.architecture ?? null, device: info.device ?? null, description: info.description ?? null }
        : null;
    }).catch(() => null);
    const initialClock = sampleGpuClocks();
    const clockLock = probeGpuClockLock({ sample: initialClock });
    const host = {
      chromeVersion: session.chromeVersion ?? null,
      adapter: adapterInfo,
      hasTimestampQuery: capabilities?.hasTimestampQuery ?? null,
      driverVersion: initialClock.driverVersion ?? null,
      gpuName: initialClock.name ?? null,
      clockLock,
      gpuLockFile: lock.lockFile
    };
    const caseDir = resolve(REPO_ROOT, `validation/labs/proving-ground/${args.caseId}`);
    const receipt = buildReceipt({ repoRoot: REPO_ROOT, caseDir, args, extra: { gpuLockFile: lock.lockFile, chromeVersion: session.chromeVersion ?? null, driverVersion: initialClock.driverVersion ?? null } });

    if (args.mode === "audit") {
      const poseIds = args.poses ?? (caseDef.compare?.poses?.slice(0, 2) ?? [args.pose]);
      const poses = [];
      for (const id of poseIds) {
        const pose = caseDef.poses.find((p) => p.id === id);
        if (!pose) throw new Error(`Unknown pose '${id}'`);
        if (pose.lighting) {
          await adapter.setLighting(session, pose.lighting);
          await adapter.waitForFrames(session);
          await waitCommittedFrames(2);
        }
        const resolved = await adapter.setPose(session, pose);
        await resetPoseState(session, adapter, { giCache: true, vsm: true, flushFrames: 2 });
        await waitCommittedFrames(2);
        await adapter.step(session, args.settle);
        const frameGraphBeforeSteady = await session.ecp("arch", "audit_framegraph", {});
        const liveGiStats = await session.page
          .evaluate(() => {
            const bridge = globalThis.__EENGINE_ECP__;
            const renderer = bridge?.renderer;
            const ev = renderer?.globalIlluminationEvidence?.(bridge.scene);
            const sc = ev?.surfaceCache ?? null;
            const budget = typeof sc?.budgetWord === "number" ? (sc.budgetWord & 0xffff) : null;
            const rays = typeof sc?.raysPerUpdate === "number" ? sc.raysPerUpdate : null;
            const giProfile = renderer?.globalIlluminationSettings?.profile ?? null;
            return {
              giProfile,
              activeCacheCells: budget && budget > 0 ? budget : null,
              cacheRaysPerUpdate: rays && rays > 0 ? rays : null
            };
          })
          .catch(() => null);
        const giProfile = liveGiStats?.giProfile ?? null;
        const giIsQuality = giProfile === "quality";
        const viewportOptions = {
          ...(giProfile
            ? {
                raysPerProbe: giIsQuality ? 32 : 8,
                // Static settled poses engage temporal probe checkerboard after settle frames.
                probeCheckerboard: args.settle >= 4
              }
            : {}),
          ...(liveGiStats?.activeCacheCells ? { activeCacheCells: liveGiStats.activeCacheCells } : {})
        };
        const capture = await captureGpuPerf(session, { hook, frames: args.frames, warmup: args.warmup });
        const frameGraph = await session.ecp("arch", "audit_framegraph", {});
        const roofline = evaluateSteadyRoofline({
          capture,
          frameGraph,
          frameGraphBeforeSteady,
          gpuProfile: gpu,
          viewport,
          renderScale: args.renderScale,
          viewportOptions,
          thresholds: {
            minScopeEta: args.minScopeEta,
            maxLivePasses: args.maxLivePasses,
            minModeledTimeCoverage: args.minModeledCoverage > 0 ? args.minModeledCoverage : null
          }
        });
        let tail = null;
        if (args.motion) {
          // Card D5: Single continuous >= 300-frame motion capture (no artificial 45-frame segmentation).
          const motionFrames = Math.max(300, args.frames);
          const mCap = await captureGpuPerf(session, {
            hook,
            frames: motionFrames,
            warmup: 8,
            driver: { whipFrom: resolved, whipDeg: 70 }
          });
          tail = evaluateTailSpikes(mCap.gpuCommandMs, mCap.hostAttemptWallMs);
        }
        if (capture.scopeKeyCollisions?.length) roofline.status = "INVALID";
        const timing = {
          timestampResolution: capture.timestampResolution ?? null,
          clock: capture.clock ?? null,
          frameSamplesMs: capture.frameSamplesMs ?? null
        };
        poses.push({ id, roofline, timing, tail, scopeKeyCollisions: capture.scopeKeyCollisions ?? [] });
        log("pose", { id, status: roofline.status, etaPct: roofline.frame?.modeledAggregateEtaPct, tailStatus: tail?.status ?? null });
      }
      const statuses = poses.flatMap((p) => [p.roofline.status, ...(p.tail ? [p.tail.status] : [])]);
      const status = combine(statuses);
      report = { protocol: "eengine-roofline-ledger-v1", mode: "audit", status, gpu, kCal0Source: kCal0.path, host, receipt, poses };
    } else if (args.mode === "zero-tax") {
      const pose = caseDef.poses.find((p) => p.id === args.pose) ?? caseDef.poses[0];
      await adapter.setPose(session, pose);
      await adapter.step(session, 60);
      const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
      const stepCommitted = async (minCommitted = 3, maxWaitMs = 20000) => {
        const beforeFg = await session.ecp("arch", "audit_framegraph", {});
        const baseFrame = Number(beforeFg?.frameCount ?? 0);
        let curFg = beforeFg;
        let lastFrame = baseFrame;
        const deadline = Date.now() + maxWaitMs;
        while (Date.now() < deadline) {
          await adapter.step(session, 2);
          curFg = await session.ecp("arch", "audit_framegraph", {});
          const curFrame = Number(curFg?.frameCount ?? 0);
          if (curFrame >= baseFrame + minCommitted) break;
          // If renderer deferred while async PSO compilation is in flight, yield wall time so
          // the browser GPU process can finish compiling instead of spinning through step budget.
          if (curFrame === lastFrame) await sleepMs(50);
          lastFrame = curFrame;
        }
        // Extra drain frames + GPU fence + brief settle so retiring async owners (e.g. GI pipelinePending) destroy cleanly.
        await adapter.step(session, 4);
        await session.page.evaluate(() => globalThis.__EENGINE_ECP__?.renderer?.device?.queue?.onSubmittedWorkDone?.()).catch(() => {});
        await sleepMs(250);
        return await session.ecp("arch", "audit_framegraph", {});
      };
      const initialEffects = await session.ecp("perf", "set_effects", {});
      const zeroTax = [];
      for (const feat of args.features) {
        const wasOn = Boolean(initialEffects?.[feat]);
        if (!wasOn) {
          await session.ecp("perf", "set_effects", { [feat]: true });
          await stepCommitted(2);
          if (feat === "gi") await waitWorldSdfQuiet(session, adapter, { consecutiveFrames: 4, maxFrames: 180 });
        }
        await session.ecp("perf", "set_effects", { [feat]: false });
        const fg = await stepCommitted(4);
        const mem = await session.ecp("perf", "audit_memory", {});
        const res = evaluateZeroWhenOff({ feature: feat, frameGraph: fg, memoryAudit: mem });
        zeroTax.push(res);
        log("zero-tax", res);
        await session.ecp("perf", "set_effects", { [feat]: wasOn });
        await stepCommitted(2);
      }
      const statuses = zeroTax.map((z) => z.status);
      const status = combine(statuses);
      report = { protocol: "eengine-roofline-ledger-v1", mode: "zero-tax", status, gpu, host, receipt, zeroTax };
    } else if (args.mode === "abba") {
      const pose = caseDef.poses.find((p) => p.id === args.pose) ?? caseDef.poses[0];
      if (pose?.lighting) {
        await adapter.setLighting(session, pose.lighting);
        await adapter.waitForFrames(session);
        await waitCommittedFrames(2);
      }
      const runLeg = async (label, overrides, effects) => {
        if (effects) {
          await session.ecp("perf", "set_effects", effects);
          await waitCommittedFrames(2);
        }
        if (overrides?.length) await session.ecp("visual", "set_capture_overrides", { off: overrides });
        else await session.ecp("visual", "clear_capture_overrides", {});
        await adapter.setPose(session, pose);
        await resetPoseState(session, adapter, { giCache: true, vsm: true, flushFrames: 2 });
        await waitCommittedFrames(2);
        await adapter.step(session, args.settle);
        // Concatenate `captures` back-to-back captures so the net-win blocks have enough independent units.
        const caps = [];
        for (let k = 0; k < args.captures; k++) caps.push(await captureGpuPerf(session, { hook, frames: args.frames, warmup: k === 0 ? args.warmup : 2 }));
        const cap = caps[0];
        const samples = caps.flatMap((c) => c.frameSamplesMs ?? []);
        const sorted = [...samples].sort((x, y) => x - y);
        const p50 = sorted.length ? sorted[Math.floor(0.5 * (sorted.length - 1))] : cap.gpuProductionUnionMs?.p50;
        // Timing evidence of the merged leg: preserve every capture segment so start/end clocks can never hide mid-leg drift (plan V2 §2.9 R0b · Q17).
        const res = caps.map((c) => c.timestampResolution).filter(Boolean);
        const worst = res.length === caps.length ? res.reduce((w, r) => (r.quantized || Number(r.gcdNs) > Number(w.gcdNs) ? r : w)) : null;
        const timestampResolution = worst ? { ...worst, samples: Math.min(...res.map((r) => r.samples)) } : null;
        const clockSamples = caps.flatMap((c) => [c.clock?.before, c.clock?.after]).filter(Boolean);
        const clock = { before: caps[0].clock?.before, after: caps[caps.length - 1].clock?.after, samples: clockSamples };
        const segments = caps.map((c, index) => ({
          index,
          capturedFrames: c.capturedFrames ?? null,
          completeGpuFrames: c.completeGpuFrames ?? null,
          unionP50Ms: c.gpuProductionUnionMs?.p50 ?? null,
          commandP50Ms: c.gpuCommandMs?.p50 ?? null,
          timestampResolution: c.timestampResolution ?? null,
          clock: c.clock ?? null
        }));
        const merged = { ...cap, frameSamplesMs: samples, gpuProductionUnionMs: { ...(cap.gpuProductionUnionMs ?? {}), p50 }, scopeKeyCollisions: caps.flatMap((c) => c.scopeKeyCollisions ?? []), timestampResolution, clock, segments };
        log("abba-leg", { leg: label, unionP50Ms: p50, frames: samples.length, captures: caps.length });
        return merged;
      };
      const A1 = await runLeg("A1", args.aOverride, args.aEffects);
      const B1 = await runLeg("B1", args.bOverride, args.bEffects);
      const B2 = await runLeg("B2", args.bOverride, args.bEffects);
      const A2 = await runLeg("A2", args.aOverride, args.aEffects);
      await session.ecp("visual", "clear_capture_overrides", {});
      // Same-host identical-arms calibration (plan V2 §2.4): a run with identical arms WRITES the null residual; every
      // other ABBA reads it, and without one its net-win judgement stays UNCOVERED.
      const sameArmsRun = JSON.stringify([args.aOverride, args.aEffects]) === JSON.stringify([args.bOverride, args.bEffects]);
      const calPath = resolve(REPO_ROOT, ".local/validation", `abba-null-${String(gpu?.id ?? gpu?.name ?? "gpu").replace(/[^\w.-]+/g, "_")}.json`);
      const cal = !sameArmsRun && existsSync(calPath) ? JSON.parse(readFileSync(calPath, "utf8")) : null;
      const abba = evaluateAbba({ A1, B1, B2, A2 }, { nullResidualMs: cal?.nullResidualMs ?? null });
      let updatedCalibration = cal;
      if (sameArmsRun && abba.status !== "INVALID" && Number.isFinite(abba.netWin?.diffMs)) {
        // Runs accumulate only when timing/clock validity passed; the calibration is the LARGEST identical-arms residual seen on this host.
        const prev = existsSync(calPath) ? JSON.parse(readFileSync(calPath, "utf8")) : null;
        const runs = [...(prev?.runs ?? []), { pose: args.pose, frames: args.frames, captures: args.captures, residualMs: Math.abs(abba.netWin.diffMs), legMeansMs: abba.netWin.legMeansMs, out: outRoot, at: new Date().toISOString() }];
        mkdirSync(resolve(calPath, ".."), { recursive: true });
        updatedCalibration = { protocol: "eengine-abba-null-v2", gpu, nullResidualMs: Math.max(...runs.map((x) => x.residualMs)), runs };
        writeFileSync(calPath, JSON.stringify(updatedCalibration, null, 2));
      }
      const collisions = [A1, B1, B2, A2].flatMap((l) => l.scopeKeyCollisions ?? []);
      log("abba", { regression: abba.status, deltaPct: abba.deltaPct, netWin: abba.netWin, sameArms: sameArmsRun, calibration: existsSync(calPath) ? calPath : null });
      report = {
        protocol: "eengine-roofline-ledger-v1",
        mode: "abba",
        status: collisions.length ? "INVALID" : abba.status,
        gpu,
        host,
        receipt,
        sameArms: sameArmsRun,
        calibrationSource: existsSync(calPath) ? calPath : null,
        calibration: updatedCalibration,
        abba,
        legs: { A1, B1, B2, A2 },
        scopeKeyCollisions: collisions
      };
    } else {
      throw new Error(`Unknown roofline mode '${args.mode}'`);
    }
  } finally {
    await session?.close().catch(() => {});
    lock.release();
  }

  writeFileSync(join(outRoot, "roofline.json"), JSON.stringify(report, null, 2));
  writeFileSync(join(outRoot, "report.html"), renderRooflineHtml(report));
  log("done", { mode: args.mode, status: report.status, out: outRoot, report: join(outRoot, "report.html") });
  process.exitCode = exitCodeFor(report.status);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((e) => { console.error(e?.stack ?? e); process.exitCode = 3; });
}
