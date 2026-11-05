// Combination-ablation diagnostics for the full Dungeon host.
// Read-only with respect to production rendering sources. Every variant is a
// legal devtools effect switch or a disposable in-page diagnostic override.
// Output layout is intentionally self-contained; use
// validation/tools/dungeon-runtime-ablation-report.mjs to summarise it.
import { createHash } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";

const root = resolve(import.meta.dirname, "../..");
const args = process.argv.slice(2);
const option = (key, fallback) => {
  const i = args.indexOf(`--${key}`);
  return i < 0 ? fallback : args[i + 1];
};
const out = resolve(root, option("out", ".local/validation/dungeon-runtime-2026-11-05/ablation"));
const rounds = Number(option("rounds", "2"));
const frames = Number(option("frames", "64"));
const warmup = Number(option("warmup", "60"));
const windowMs = Number(option("window-ms", "3000"));
const width = Number(option("width", "1920"));
const height = Number(option("height", "1080"));
const url = new URL(
  option("url", "http://localhost:5173/integrated/dungeon-warkarma-texture-compression/index.html"),
);
url.searchParams.set("devtools", "1");
if (rounds < 1 || rounds > 3 || frames < 16 || frames > 128) throw new Error("bad options");
await mkdir(out, { recursive: true });

// Each patch is applied on top of the full default effect set.
const variants = [
  ["all-on", {}],
  ["profile-throughput", { admissionProfile: "throughput" }],
  ["overlap-512", { overlapMib: 512 }],
  ["overlap-512-throughput", { overlapMib: 512, admissionProfile: "throughput" }],
  ["no-sssr", { sssr: false }],
  ["no-ao", { ao: false }],
  ["no-sssr-ao", { sssr: false, ao: false }],
  ["no-sssr-ao-temporal", { sssr: false, ao: false, temporal: false }],
  ["all-off", { sssr: false, ao: false, temporal: false, shadows: false }],
  ["scale75", { renderScale: 0.75 }],
  ["scale50", { renderScale: 0.5 }],
];
// Optional subset: keeps a focused re-check cheap without changing any variant.
const only = option("only", null);
const selected = only
  ? variants.filter(([name]) => only.split(",").includes(name))
  : variants;
if (only && selected.length === 0) throw new Error(`--only matched no variant: ${only}`);
// Lease composition is a static graph fact; it is captured once on the default variant.
const leaseRequested = args.includes("--lease");
let leaseCaptured = false;

const report = {
  schema: "dungeon-ablation-v1",
  revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  dirtyPaths: execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim(),
  url: url.href,
  options: { rounds, frames, warmup, windowMs, width, height },
  startedAt: new Date().toISOString(),
  windows: [],
  errors: [],
  sensors: [],
};
const save = () => writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
const log = (v) => console.log(JSON.stringify(v));

const sourcePaths = execFileSync(
  "git",
  ["ls-files", "engine/src", "examples/shared", "examples/integrated/dungeon-warkarma-texture-compression"],
  { cwd: root, encoding: "utf8" },
)
  .trim()
  .split(/\r?\n/)
  .filter((p) => /\.(ts|wgsl|mjs|html|json)$/.test(p));
const fingerprints = Object.fromEntries(
  await Promise.all(
    sourcePaths.map(async (p) => [
      p,
      createHash("sha256").update(await readFile(resolve(root, p))).digest("hex"),
    ]),
  ),
);
await writeFile(resolve(out, "source-fingerprint.json"), JSON.stringify(fingerprints, null, 2));

let run;
let sensorProcess;
let cdp;
let phase = "initialization";
try {
  sensorProcess = spawn(
    "nvidia-smi",
    [
      "--query-gpu=timestamp,name,driver_version,temperature.gpu,utilization.gpu,utilization.memory,clocks.gr,clocks.mem,power.draw,pstate,memory.used,memory.total,clocks_event_reasons.sw_thermal_slowdown,clocks_event_reasons.hw_thermal_slowdown",
      "--format=csv,noheader,nounits",
      "--loop-ms=1000",
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let pending = "";
  sensorProcess.stdout.on("data", (chunk) => {
    pending += chunk.toString();
    let i;
    while ((i = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, i).trim();
      pending = pending.slice(i + 1);
      report.sensors.push({ at: Date.now(), phase, values: line.split(",").map((v) => v.trim()) });
    }
  });
  sensorProcess.on("error", (e) => report.errors.push({ kind: "sensor", message: String(e) }));
  run = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: !args.includes("--headed"),
    extraArgs: ["--enable-unsafe-webgpu", "--enable-dawn-features=allow_unsafe_apis"],
  });
  report.chrome = run.chromeVersion;
  report.transport = run.transport;
  const browserCdp = await run.browser.newBrowserCDPSession();
  report.systemInfo = await browserCdp.send("SystemInfo.getInfo");
  const page = run.page;
  page.setDefaultTimeout(180000);
  cdp = await run.context.newCDPSession(page);
  await cdp.send("Performance.enable");
  page.on("pageerror", (e) => report.errors.push({ phase, kind: "page", message: String(e) }));
  page.on("console", (m) => {
    if (m.type() === "error") report.errors.push({ phase, kind: "console", message: m.text() });
  });
  await page.setViewportSize({ width, height });
  await page.addInitScript(() => {
    const p = (window.runtimeProbe = {
      longTasks: [],
      raf: [],
      renderCalls: [],
      active: false,
      counts: {},
    });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) p.longTasks.push({ at: e.startTime, ms: e.duration });
    }).observe({ type: "longtask", buffered: true });
    const tick = (at) => {
      if (p.active) p.raf.push({ timestamp: at, host: performance.now() });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 120000 });
  const waitUntil = async (predicate, value, timeout = 180000) =>
    page.waitForFunction(predicate, value, { polling: 500, timeout });
  await waitUntil(
    () => window.rendererDevTools?.report().failure || window.rendererDevTools?.report().load.firstUsefulMs != null,
  );
  report.firstUseful = await page.evaluate(() => window.rendererDevTools.report());
  if (report.firstUseful.failure) throw new Error(`load failure: ${report.firstUseful.failure}`);
  phase = "refinement";
  await waitUntil(() => {
    const r = window.rendererDevTools.report();
    return (
      r.failure ||
      (r.load.fullGeometrySettled && r.load.fullQualityMs != null &&
        !r.texture?.virtual?.pending && !r.geometryPages?.retiring)
    );
  });
  report.loaded = await page.evaluate(() => window.rendererDevTools.report());
  report.page = await page.evaluate(() => ({
    dpr: devicePixelRatio,
    visibility: document.visibilityState,
    canvas: [...document.querySelectorAll("canvas")].map((c) => ({ width: c.width, height: c.height })),
  }));
  // Capture the live renderer instance so an in-page diagnostic can change the
  // admission budget without touching production sources.
  await page.evaluate(async (moduleUrl) => {
    const { Renderer } = await import(moduleUrl);
    const original = Renderer.prototype.render;
    Renderer.prototype.render = function (...a) {
      window.runtimeProbe.renderer = this;
      const begin = performance.now();
      const first = this.frame_count;
      const value = original.apply(this, a);
      if (window.runtimeProbe.active)
        window.runtimeProbe.renderCalls.push({ at: begin, ms: performance.now() - begin, first, after: this.frame_count });
      return value;
    };
  }, `/@fs/${root.replaceAll("\\", "/")}/engine/src/render/pipeline/RendererCore.ts`);
  await page.evaluate(() => window.rendererDevTools.disposeUi());
  await page.evaluate(() => window.rendererDevTools.select({ enabled: false }));
  const waitFrames = async (n = warmup) => {
    const first = await page.evaluate(() => window.rendererDevTools.status().frame);
    await waitUntil((target) => window.rendererDevTools.status().frame >= target, first + n);
  };
  await waitFrames(120);

  const applyVariant = async (patch) => {
    const { overlapMib, ...effects } = patch;
    await page.evaluate(
      async ({ effects, overlapMib }) => {
        // Admission changes are rejected while a frame is encoding; retry on the
        // next display tick instead of failing the whole diagnostic.
        for (let attempt = 0; attempt < 8; attempt++) {
          try {
            window.rendererDevTools.setEffects({
              renderScale: 1,
              sssr: true,
              ao: true,
              temporal: true,
              shadows: true,
              bloom: false,
              admissionProfile: "latency",
              ...effects,
            });
            break;
          } catch (e) {
            if (attempt === 7) throw e;
            await new Promise(requestAnimationFrame);
          }
        }
        const renderer = window.runtimeProbe.renderer;
        if (!renderer) throw new Error("renderer instance not captured");
        renderer._frameCoordinator.transientOverlapBudget = overlapMib
          ? overlapMib * 1024 ** 2
          : 256 * 1024 ** 2;
      },
      { effects, overlapMib },
    );
    await waitFrames();
    // Report the actual negotiated state; a silently ignored switch is a finding.
    const state = await page.evaluate(() => ({
      renderState: {
        renderScale: window.rendererDevTools.report().renderState.resolution.renderScale,
        ssr: window.rendererDevTools.report().renderState.ssr.enabled,
        gtao: window.rendererDevTools.report().renderState.gtao,
        fsr3: window.rendererDevTools.report().renderState.fsr3,
        vsm: window.rendererDevTools.report().renderState.vsm,
      },
      admission: window.rendererDevTools.status().admission ?? null,
      coordinator: window.runtimeProbe.renderer._frameCoordinator.evidence(),
    }));
    if (leaseRequested && !leaseCaptured) {
      // Static compiled-graph facts: which transient resources the frame leases
      // and which pass produced each one. No GPU work, no production change.
      leaseCaptured = true;
      const lease = await page.evaluate(() => {
        const renderer = window.runtimeProbe.renderer;
        const evidence = renderer.mainFrameGraphEvidence();
        return {
          cacheKey: evidence.cacheKey,
          program: evidence.program,
          resources: evidence.resources,
          dump: evidence.dump,
          memory: renderer.memoryEvidence(),
          coordinator: renderer._frameCoordinator.evidence(),
          accounting: window.rendererDevTools.report().resourceAccounting ?? null,
        };
      });
      await writeFile(resolve(out, "lease-composition.json"), JSON.stringify(lease));
      log({ phase, lease: "captured", transients: lease.dump.resources.filter((r) => r.transient).length });
    }
    return state;
  };

  const offWindow = async (name) => {
    phase = name;
    const before = await page.evaluate(() => {
      const h = window.rendererDevTools;
      h.resetSamples();
      const p = window.runtimeProbe;
      p.raf = [];
      p.renderCalls = [];
      p.active = true;
      return { at: performance.now(), frame: h.status().frame };
    });
    await page.evaluate((ms) => new Promise((yes) => setTimeout(yes, ms)), windowMs);
    const after = await page.evaluate(() => {
      const p = window.runtimeProbe;
      p.active = false;
      return {
        at: performance.now(),
        frame: window.rendererDevTools.status().frame,
        raf: p.raf,
        renderCalls: p.renderCalls,
        longTasks: p.longTasks,
        observations: structuredClone(window.rendererDevTools.observations()),
      };
    });
    const submitted = after.frame - before.frame;
    const wallMs = after.at - before.at;
    const row = { name, mode: "off", submitted, wallMs, fps: (submitted * 1000) / wallMs, before, after };
    await writeFile(resolve(out, `${name}.json`), JSON.stringify(row));
    report.windows.push({ name, mode: "off", file: `${name}.json`, submitted, wallMs, fps: row.fps });
    await save();
    log({ phase, fps: +row.fps.toFixed(2), submitted });
    return row;
  };

  const gpuWindow = async (name, negotiated = null) => {
    phase = name;
    const before = await page.evaluate((f) => {
      const h = window.rendererDevTools;
      h.resetSamples();
      window.runtimeProbe.active = false;
      h.beginCapture({
        frames: f,
        timestampEveryAttempts: 1,
        workFacts: false,
        counterEveryAttempts: 1,
      });
      return { at: performance.now(), frame: h.status().frame };
    }, frames);
    await waitUntil(() => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state));
    const capture = await page.evaluate(() => window.rendererDevTools.capture());
    await writeFile(resolve(out, `${name}.capture.json`), JSON.stringify(capture));
    const after = await page.evaluate(() => {
      window.rendererDevTools.releaseCapture();
      window.rendererDevTools.select({ enabled: false });
      return { at: performance.now(), frame: window.rendererDevTools.status().frame };
    });
    const row = {
      name,
      mode: "gpu",
      submitted: after.frame - before.frame,
      wallMs: after.at - before.at,
      fps: ((after.frame - before.frame) * 1000) / (after.at - before.at),
      captureFile: `${name}.capture.json`,
      before,
      after,
      captureState: capture.capture,
    };
    report.windows.push({
      name,
      mode: "gpu",
      file: null,
      captureFile: row.captureFile,
      submitted: row.submitted,
      wallMs: row.wallMs,
      fps: row.fps,
      captureState: row.captureState,
      negotiated,
    });
    await save();
    log({ phase, captureFrames: capture.frames.length, state: capture.capture.state });
    return row;
  };

  report.anchors = [];
  for (let round = 0; round < rounds; round++) {
    const ordered = round % 2 ? [...selected].reverse() : selected;
    for (const [name, patch] of ordered) {
      const key = `${name}-${round}`;
      const negotiated = await applyVariant(patch);
      await offWindow(`${key}-off`);
      await gpuWindow(`${key}-gpu`, negotiated);
      await save();
    }
    const anchor = await applyVariant({});
    await offWindow(`anchor-${round}-off`);
    report.anchors.push({ round, at: Date.now(), ...anchor });
    await save();
  }

  phase = "release";
  report.beforeRelease = await page.evaluate(() => ({
    report: window.rendererDevTools.report(),
    resources: window.rendererDevTools.resources(),
  }));
  await page.evaluate(() => window.rendererDevTools.release());
  report.released = await page.evaluate(() => window.rendererDevTools.report());
  for (const [p, hash] of Object.entries(fingerprints)) {
    const now = createHash("sha256").update(await readFile(resolve(root, p))).digest("hex");
    if (now !== hash) throw new Error(`Source changed: ${p}`);
  }
  report.sourceUnchanged = true;
  report.completed = true;
} catch (e) {
  report.failure = { phase, message: String(e), stack: e.stack };
  process.exitCode = 1;
} finally {
  report.endedAt = new Date().toISOString();
  sensorProcess?.kill();
  await save();
  await run?.close();
  log({ out, completed: report.completed ?? false, failure: report.failure?.message ?? null, errors: report.errors.length });
}
