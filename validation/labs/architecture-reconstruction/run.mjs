import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import os from "node:os";
import { createServer } from "../../node_modules/vite/dist/node/index.js";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { openLab } from "../host/lab-host.mjs";
import { sourceIdentity, verifyTestBuild } from "../../../tools/test-build.mjs";
import { layoutLedger } from "./layout.mjs";
import { summarizeRun } from "./analyze.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = resolve(option("workspace", resolve(import.meta.dirname, "../../..")));
const scenes = {
  bistro: { folder: "bistro-texture-compression", global: "bistroDemo", release: ".local/assets/bistro/release.json", route: "/assets/local-bistro/cooked/release.json" },
  sponza: { folder: "sponza", global: "sponzaDemo", release: ".local/assets/sponza/release.json", route: "/integrated/sponza/assets/cooked/release.json" },
  dungeon: { folder: "dungeon-warkarma-texture-compression", global: "dungeonDemo", release: ".local/assets/dungeon-playground/release.json", route: "/integrated/dungeon-warkarma-texture-compression/assets/playground-cooked/release.json" }
};
const scene = option("scene", "bistro");
if (!(scene in scenes)) throw Error("Unknown scene");
const spec = scenes[scene];
const target = option("target", "RTX 2060 SUPER");
const frames = Number(option("frames", "600"));
const warmup = Number(option("warmup", "120"));
const timeoutMs = Number(option("timeout-ms", "240000"));
const repeats = Number(option("repeats", "1"));
const coldRepeats = Number(option("cold-repeats", "1"));
const port = Number(option("port", "4197"));
const motion = option("motion", "static");
if (!["static", "sweep", "round-trip"].includes(motion)) throw Error(`Unknown motion: ${motion}`);
if (motion === "round-trip" && (scene !== "bistro" || frames !== 768 || repeats !== 1 || coldRepeats !== 1)) {
  throw Error("Round trip requires one Bistro document and 768 capture frames");
}
const traceVtCopies = args.includes("--trace-vt-copies");
const vtPoolMiB = option("vt-pool-mib", "");
const vtPools = vtPoolMiB ? vtPoolMiB.split(",").map(Number) : null;
if (vtPools && (motion !== "round-trip" || vtPools.length !== 3 || vtPools.some((value) => !Number.isSafeInteger(value) || value < 1))) {
  throw Error("VT pressure requires a round trip and three positive atlas budgets in MiB (color,linear,scalar)");
}
const vsmHeaders = args.includes("--vsm-headers");
const traceShadowPages = args.includes("--trace-shadow-pages");
if (traceShadowPages && motion !== "round-trip") throw Error("Shadow page tracing requires the Bistro round trip");
const geometryReplay = args.includes("--geometry-replay");
const replayPath = option("replay-from", "");
if ((geometryReplay && (scene !== "bistro" || motion !== "sweep" || !vsmHeaders || frames < 10 || frames > 128 || repeats !== 1 || coldRepeats !== 1)) || (replayPath && !geometryReplay)) {
  throw Error("Geometry replay requires Bistro sweep, VSM headers, 10–128 frames, and one fresh document/window");
}
const replayReference = replayPath ? JSON.parse(await readFile(resolve(replayPath), "utf8")) : null;
const vsmRepaint = args.includes("--vsm-repaint");
if (vsmRepaint && (motion !== "static" || !vsmHeaders)) {
  throw Error("VSM repaint requires static motion and --vsm-headers");
}
const sweepWarmup = Number(option("sweep-warmup", "0"));
if (!Number.isSafeInteger(sweepWarmup) || sweepWarmup < 0 || (sweepWarmup && motion !== "sweep")) {
  throw Error("Sweep warmup requires a nonnegative frame count and sweep motion");
}
// Example GI query (`?gi=`): "0" off, "1" performance, "quality" comparison. Without --gi the
// Bistro baseline stays GI off (`gi=0`; the example itself now defaults to GI on), other
// scenes keep their example default.
const gi = option("gi", "");
// --host: attach to the resident lab host (validation/labs/host/host.mjs) instead of a
// cold Vite + Chrome start. GPU pass timings are unaffected; load-time metrics are
// warm-cache values in this mode (raw.chrome.transport = "host").
const useHost = args.includes("--host");
// GI W6 S0 (test-only): `--gi-trace-sweep=1.5:200,1.5:0.01,0:200` re-times one loaded
// page per "screenDistance:worldDistance" pair (metres) by overriding the screen
// policy inside GiScreen.writeFrame only; production policies are untouched.
const giTraceSweep = option("gi-trace-sweep", "").split(",").filter(Boolean).map((pair) => {
  const [screen, world, mode = 0] = pair.split(":").map(Number);
  if (!Number.isFinite(screen) || !Number.isFinite(world)) throw Error(`Bad --gi-trace-sweep pair ${pair}`);
  return { screen, world, mode };
});
if (!["", "0", "1", "quality"].includes(gi) || (gi && scene === "sponza")) {
  throw Error("--gi accepts 0, 1 or quality and applies to the Bistro/Dungeon examples");
}
for (const [name, value] of Object.entries({ frames, warmup, timeoutMs, repeats, coldRepeats, port })) {
  if (!Number.isSafeInteger(value) || value < 1) throw Error(`Invalid ${name}`);
}
const runId = new Date().toISOString().replaceAll(":", "-") + "-" + scene;
const output = resolve(root, option("out", `.local/validation/reconstruction/phase0/${runId}`));
await mkdir(output, { recursive: true });
if (existsSync(resolve(output, "raw.json"))) throw Error("Refusing to overwrite existing run");
// Provenance diffs of a large uncommitted tree exceed the default 1 MiB buffer.
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 1 << 30 });
const sha = (b) => createHash("sha256").update(b).digest("hex");
const harnessFiles = ["run.mjs", "host.mjs", "layout.mjs", "analyze.mjs"];
async function harnessIdentity() {
  return Object.fromEntries(await Promise.all(harnessFiles.map(async (name) =>
    [name, sha(await readFile(resolve(import.meta.dirname, name)))])));
}
const raw = { schemaVersion: 1, harness: await harnessIdentity(), started: new Date().toISOString(), target, scene,
  policy: { frames, warmup, repeats, viewport: [1920, 1080], dpr: 1,
    configuration: "existing effect/SSE/asset defaults; camera follows explicit motion policy",
    cache: "isolated fresh Chrome profile; OS/HTTP/driver cache not cleared",
    motion, sweepWarmup, normalThenTimestamp: !geometryReplay && motion !== "round-trip", traceVtCopies, vsmHeaders, traceShadowPages, vsmRepaint, geometryReplay, vtPools, gi: gi || (scene === "bistro" ? "0 (baseline default)" : "example-default") },
  source: { head: git("rev-parse", "HEAD").trim(), branch: git("branch", "--show-current").trim(),
    status: git("status", "--porcelain=v1", "--untracked-files=all"), remote: git("remote", "-v"),
    tracking: git("rev-list", "--left-right", "--count", "HEAD...origin/master"),
    worktrees: git("worktree", "list", "--porcelain"),
    diffSha256: sha(git("diff", "HEAD", "--binary")), sourceSha256: await sourceIdentity(root) },
  machine: { cpu: os.cpus()[0]?.model, logicalProcessors: os.cpus().length, ramBytes: os.totalmem(),
    os: os.version(), release: os.release(), arch: os.arch() }, windows: [], errors: [], polls: [], processSamples: [] };
if ((motion !== "static" || vsmRepaint) && sha(await readFile(resolve(root, "validation/labs/architecture-reconstruction/host.mjs"))) !== raw.harness["host.mjs"]) {
  throw Error("Compared workspaces must serve the identical validation host");
}
try {
  raw.machine.nvidia = execFileSync("nvidia-smi", ["--query-gpu=name,driver_version,memory.total,memory.used,temperature.gpu,utilization.gpu", "--format=csv,noheader"], { encoding: "utf8", windowsHide: true });
} catch (e) { raw.machine.nvidiaUnavailable = String(e); }
try { raw.build = await verifyTestBuild(root); } catch (e) { raw.build = { status: "unverified", reason: String(e) }; }
raw.scenes = await Promise.all(Object.entries({ ...scenes,
  pine: { release: ".local/assets/pine-forest/release.json" }, zorah: { release: ".local/assets/zorah/release.json" } })
  .map(async ([id, item]) => {
    const path = resolve(root, item.release);
    return existsSync(path) ? { id, path: item.release, bytes: (await stat(path)).size,
      sha256: sha(await readFile(path)), availability: "manifest present; assets/runtime not yet qualified" }
      : { id, path: item.release, availability: "missing" };
  }));
let server, chrome, ledger;
let origin = `http://127.0.0.1:${port}`;
const save = async () => {
  await writeFile(resolve(output, "raw.json"), JSON.stringify(raw, null, 2));
  await writeFile(resolve(output, "summary.json"), JSON.stringify(summarizeRun(raw), null, 2));
};
try {
  if (useHost) {
    if (vtPools) throw Error("--host cannot serve --vt-pools (extra Vite plugin); run without --host");
    const lab = await openLab({ folder: spec.folder, profile: "plain", host: "require" });
    origin = lab.origin;
    chrome = { page: lab.page, browser: lab.browser, chromeVersion: lab.chromeVersion, transport: "host", close: () => lab.close() };
  } else {
    server = await createServer({ configFile: resolve(root, `examples/integrated/${spec.folder}/vite.config.ts`),
      plugins: vtPools ? [{ name: "validation-bistro-vt-pools", enforce: "pre", transform(code, id) {
        if (id.split("?")[0] !== resolve(root, `examples/integrated/${spec.folder}/main.ts`).replaceAll("\\", "/")) return;
        const entry = "renderer = new Renderer({";
        if (code.split(entry).length !== 2) throw Error("Bistro Renderer construction changed");
        const [colorBytes, linearBytes, scalarBytes] = vtPools.map((value) => value * 1024 ** 2);
        return code.replace(entry, `${entry}\n    virtualTextures: ${JSON.stringify({ colorBytes, linearBytes, scalarBytes })},`);
      } }] : [],
      clearScreen: false, server: { hmr: false, host: "127.0.0.1", port, strictPort: true,
        fs: { allow: [root] } } });
    await server.listen();
    chrome = await launchChrome({ chromium, executablePath: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe"),
      // Unquantised GPU timestamps (docs/performance/README.md, "Chrome 时间戳量化").
      headless: true, extraArgs: ["--force-device-scale-factor=1", "--enable-webgpu-developer-features"] });
  }
  const page = chrome.page;
  if (traceVtCopies) {
    await page.addInitScript(() => {
      const copy = GPUCommandEncoder.prototype.copyBufferToTexture;
      const finish = GPUCommandEncoder.prototype.finish;
      const pending = new WeakMap();
      const totals = Object.create(null);
      GPUCommandEncoder.prototype.copyBufferToTexture = function (source, destination, size) {
        copy.call(this, source, destination, size);
        const texture = destination.texture;
        const origin = destination.origin;
        if (!/^VT\/.+ atlas$/u.test(texture.label) || !Array.isArray(origin) || !Array.isArray(size) ||
            size[0] < 144 || size[0] % 144 !== 0 || size[1] !== 144 || size[2] !== 1) return;
        let pages = pending.get(this);
        if (!pages) pending.set(this, pages = []);
        pages.push({ texture, origin: [...origin], count: size[0] / 144, pitch: source.bytesPerRow, rows: source.rowsPerImage });
      };
      GPUCommandEncoder.prototype.finish = function (descriptor) {
        const commands = finish.call(this, descriptor);
        const pages = pending.get(this);
        if (!pages) return commands;
        pending.delete(this);
        const rows = new Map();
        for (const page of pages) {
          let textureRows = rows.get(page.texture);
          if (!textureRows) rows.set(page.texture, textureRows = new Map());
          const row = `${page.origin[1]}/${page.origin[2]}`;
          let members = textureRows.get(row);
          if (!members) textureRows.set(row, members = []);
          members.push(page);
        }
        for (const [texture, textureRows] of rows) {
          const format = texture.format;
          const unpadded = format === "r8unorm" ? 144 : format === "bc4-r-unorm" ? 288 : 576;
          const summary = totals[format] ??= { pages: 0, copies: 0, runs: 0, stagedBytes: 0, mergedBytes: 0, runLengths: {} };
          for (const members of textureRows.values()) {
            members.sort((left, right) => left.origin[0] - right.origin[0]);
            for (let first = 0; first < members.length;) {
              let end = first + 1;
              let count = members[first].count;
              while (end < members.length && members[end].origin[0] === members[first].origin[0] + count * 144) {
                count += members[end++].count;
              }
              summary.pages += count;
              summary.copies += end - first;
              summary.runs++;
              summary.runLengths[count] = (summary.runLengths[count] ?? 0) + 1;
              for (let index = first; index < end; index++) summary.stagedBytes += members[index].pitch * members[index].rows;
              summary.mergedBytes += Math.ceil(count * unpadded / 256) * 256 * members[first].rows;
              first = end;
            }
          }
        }
        return commands;
      };
      window.readVtCopyTrace = () => totals;
    });
  }
  await page.setViewportSize({ width: 1920, height: 1080 });
  page.setDefaultTimeout(timeoutMs);
  const cdp = await chrome.browser.newBrowserCDPSession();
  raw.chrome = { version: chrome.chromeVersion, transport: chrome.transport, headless: true,
    system: await cdp.send("SystemInfo.getInfo") };
  page.on("pageerror", (e) => raw.errors.push({ type: "pageerror", message: String(e.stack ?? e) }));
  page.on("console", (e) => { if (e.type() === "error") raw.errors.push({ type: "console", message: e.text() }); });
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  raw.probe = await page.evaluate(async () => {
    const limits = (value) => Object.fromEntries([...new Set([
      ...Object.getOwnPropertyNames(Object.getPrototypeOf(value)), ...Object.keys(value)])]
      .filter((k) => typeof value[k] === "number").map((k) => [k, value[k]]));
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance", featureLevel: "core" });
    if (!adapter) throw Error("No hardware WebGPU adapter");
    const required = ["core-features-and-limits", "indirect-first-instance", "texture-formats-tier1", "texture-compression-bc"];
    const features = [...required, ...["primitive-index", "subgroups", "timestamp-query", "float32-blendable", "clip-distances"].filter((f) => adapter.features.has(f))];
    const requestedLimits = { maxStorageBuffersPerShaderStage: 16,
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      maxBufferSize: adapter.limits.maxBufferSize,
      maxStorageTexturesPerShaderStage: adapter.limits.maxStorageTexturesPerShaderStage,
      maxSampledTexturesPerShaderStage: Math.min(19, adapter.limits.maxSampledTexturesPerShaderStage) };
    const device = await adapter.requestDevice({ requiredFeatures: features, requiredLimits: requestedLimits });
    const errors = [];
    device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    device.pushErrorScope("validation");
    const module = device.createShaderModule({ code: `@group(0) @binding(0) var<storage,read_write> value: array<u32>;
      @compute @workgroup_size(1) fn main() { value[0] = 0x12345678u; }` });
    const compilation = await module.getCompilationInfo();
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    const buffer = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const read = device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass(); pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer } }] }));
    pass.dispatchWorkgroups(1); pass.end(); encoder.copyBufferToBuffer(buffer, 0, read, 0, 4);
    device.queue.submit([encoder.finish()]); await read.mapAsync(GPUMapMode.READ);
    const value = new Uint32Array(read.getMappedRange())[0]; read.unmap();
    // Layout-only admission test. No future renderer/AS shader is claimed here.
    const layouts = [];
    for (const [name, storage, textures] of [["fused-count-model", 16, 19], ["query-4bank-model", 14, 0]]) {
      device.pushErrorScope("validation");
      let layoutFailure = null;
      try {
        const a = device.createBindGroupLayout({ entries: Array.from({ length: storage }, (_, binding) =>
          ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } })) });
        const b = device.createBindGroupLayout({ entries: Array.from({ length: textures }, (_, binding) =>
          ({ binding, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } })) });
        device.createPipelineLayout({ bindGroupLayouts: [a, b] });
      } catch (e) { layoutFailure = String(e); }
      const error = await device.popErrorScope();
      layouts.push({ name, storage, textures, error: error?.message ?? layoutFailure,
        qualification: "layout descriptor only; not generated shader or allocation proof" });
    }
    const validation = await device.popErrorScope();
    const result = { adapterInfo: adapter.info.toJSON?.() ?? { vendor: adapter.info.vendor,
      architecture: adapter.info.architecture, device: adapter.info.device, description: adapter.info.description,
      isFallbackAdapter: adapter.info.isFallbackAdapter }, adapterFeatures: [...adapter.features],
      adapterLimits: limits(adapter.limits), wgsl: [...navigator.gpu.wgslLanguageFeatures],
      requestedLimits, deviceLimits: limits(device.limits), deviceFeatures: [...device.features],
      layoutProbes: layouts,
      test: { value, expected: 0x12345678, dispatches: 1, validation: validation?.message ?? null,
        compilation: compilation.messages.map((m) => ({ type: m.type, message: m.message })), errors } };
    buffer.destroy(); read.destroy(); device.destroy(); return result;
  });
  raw.layout = layoutLedger(raw.probe.deviceLimits);
  const identity = JSON.stringify(raw.probe.adapterInfo) +
    String(raw.chrome.system.gpu.auxAttributes?.glRenderer ?? "");
  raw.targetMatched = identity.toLowerCase().includes(target.toLowerCase());
  console.log(JSON.stringify({ stage: "probe", adapter: raw.probe.adapterInfo, targetMatched: raw.targetMatched, output }));
  await save();
  if (!raw.targetMatched && !args.includes("--allow-other-device")) throw Error(`Requested ${target} unavailable; run explicitly with --allow-other-device for separate reference data`);
  if (!args.includes("--probe-only")) {
    for (let cold = 0; cold < coldRepeats; cold++) {
    raw.activeCold = cold;
    if (cold > 0) {
      await page.goto("about:blank");
      await page.waitForTimeout(1000);
    }
    if (!existsSync(resolve(root, spec.release))) throw Error("Scene manifest missing; no cook/repack allowed");
    const manifest = await readFile(resolve(root, spec.release));
    const releaseId = JSON.parse(manifest).releaseId;
    if (!/^[a-f0-9]{64}$/u.test(releaseId) || option("release-id", releaseId) !== releaseId) {
      throw Error(`Unexpected scene release: ${releaseId}`);
    }
    const releaseResponse = page.waitForResponse((response) => new URL(response.url()).pathname === spec.route);
    void releaseResponse.catch(() => {});
    // renderScale=1: Sponza and Bistro default to 0.75 + FSR3 interactively; baselines stay native.
    const giQuery = gi || (scene === "bistro" ? "0" : "");
    await page.goto(`${origin}/integrated/${spec.folder}/?performanceCapture=1&renderScale=1${giQuery ? `&gi=${giQuery}` : ""}`, { waitUntil: "domcontentloaded" });
    const served = await releaseResponse;
    if (!served.ok() || sha(await served.body()) !== sha(manifest)) {
      throw Error(`Browser scene manifest does not match ${spec.release}`);
    }
    (raw.sceneReleases ??= []).push({ cold, releaseId, manifestSha256: sha(manifest), route: spec.route });
    if (replayReference && (replayReference.frames !== frames || replayReference.releaseId !== releaseId || replayReference.manifestSha256 !== sha(manifest))) {
      throw Error("Reference uses a different frame count or asset release");
    }
    const deadline = Date.now() + timeoutMs;
    let startFrame = null;
    while (Date.now() < deadline) {
      const snapshot = await page.evaluate((global) => ({ report: window[global]?.report() ?? null,
        status: window.rendererDevTools?.status() ?? null }), spec.global);
      raw.polls.push({ cold, at: Date.now(), ...snapshot });
      console.log(JSON.stringify({ stage: "startup", phase: snapshot.report?.phase,
        frame: snapshot.status?.frame, failure: snapshot.report?.failure }));
      if (snapshot.report?.failure) throw Error(JSON.stringify(snapshot.report.failure));
      // Examples that publish renderState GI evidence count warmup only once the GI world
      // is live (Sponza gates its own `ready` on GI live).
      const giState = snapshot.report?.renderState?.globalIllumination;
      const giLive = !giState?.enabled || snapshot.report?.renderState?.globalIlluminationEvidence?.worldReady === true;
      if (snapshot.status?.ready && giLive) {
        startFrame ??= snapshot.status.frame;
        const report = snapshot.report;
        const loadReady = report?.load ? report.load.fullGeometrySettled && report.load.fullQualityMs !== null
          : report?.ready;
        if (loadReady && snapshot.status.frame >= startFrame + warmup) break;
      }
      await save();
      await page.waitForTimeout(2000);
    }
    if (Date.now() >= deadline) throw Error("Startup/warmup timeout; no complete baseline");
    if (traceVtCopies) {
      (raw.vtCopyTrace ??= []).push(await page.evaluate(() => window.readVtCopyTrace()));
      if (Object.keys(raw.vtCopyTrace.at(-1)).length === 0) throw Error("Cold workload recorded no finished VT atlas copies");
    }
    const moduleUrl = `/@fs/${root.replaceAll("\\", "/")}/validation/labs/architecture-reconstruction/host.mjs`;
    await page.evaluate(async ({ url, motion, scene, vsmHeaders, vsmRepaint, traceShadowPages }) => {
      window.phase0Ledger = (await import(url)).installLedger(motion === "sweep" ? scene : null, vsmHeaders, vsmRepaint, motion === "round-trip", traceShadowPages);
    }, { url: moduleUrl, motion, scene, vsmHeaders, vsmRepaint, traceShadowPages });
    ledger = true;
    raw.runtimeProbe = await page.evaluate(() => {
      const r = window.rendererDevTools.inspectRenderer();
      const limits = Object.fromEntries(Object.getOwnPropertyNames(Object.getPrototypeOf(r.device.limits))
        .filter((k) => typeof r.device.limits[k] === "number").map((k) => [k, r.device.limits[k]]));
      return { adapter: r.adapter_info, features: [...r.device.features], limits, initial: window.phase0Ledger.detail() };
    });
    if (sweepWarmup) {
      const warm = await page.evaluate(async ({ frames, timeoutMs }) =>
        window.phase0Ledger.run("normal", frames, timeoutMs), { frames: sweepWarmup, timeoutMs });
      (raw.motionWarmup ??= []).push({ motion: warm.motion, complete: warm.complete, failure: warm.failure,
        before: warm.before.report.load?.refinement, after: warm.after.report.load?.refinement });
      if (!warm.complete || !(warm.motion?.maxDisplacement > 0.1)) throw Error(warm.failure ?? "Missing sweep warmup");
    }
    if (geometryReplay) {
      await page.evaluate(({ frames, reference }) => window.phase0Ledger.replayGeometry(frames, reference),
        { frames, reference: replayReference });
    }
    for (const config of giTraceSweep) {
      raw.giTraceSweep ??= [];
      const applied = await page.evaluate((override) => {
        const r = window.rendererDevTools.inspectRenderer();
        const states = [...r.worldStates.values()].filter((s) => s?.gi);
        const screen = states.flatMap((s) => [...s.gi.views.values()].map((v) => v.screen)).find(Boolean);
        if (!screen) return { ok: false, reason: "no live GI screen" };
        const proto = Object.getPrototypeOf(screen);
        if (!proto.__giS0) {
          const original = proto.writeFrame;
          proto.writeFrame = function (...args) {
            const o = window.__giTraceOverride;
            if (!o) return original.apply(this, args);
            const saved = this.policy;
            this.policy = { ...saved, screenDistance: o.screen, worldDistance: o.world, diagnosticHitMode: o.mode ?? 0 };
            try { return original.apply(this, args); } finally { this.policy = saved; }
          };
          proto.__giS0 = true;
        }
        window.__giTraceOverride = override;
        return { ok: true, policy: screen.policy };
      }, config);
      if (!applied.ok) throw Error(`GI trace sweep: ${applied.reason}`);
      for (const kind of ["normal", "timestamp"]) {
        console.log(JSON.stringify({ stage: "window", giTrace: config, kind, frames: kind === "normal" ? 64 : frames }));
        const result = await page.evaluate(async ({ kind, frames, timeoutMs }) =>
          window.phase0Ledger.run(kind, frames, timeoutMs), { kind, frames: kind === "normal" ? 64 : Math.min(frames, 128), timeoutMs });
        if (!result.complete) throw Error(result.failure ?? "Incomplete diagnostic window");
        if (kind === "timestamp") raw.windows.push({ cold, repeat: 0, chunk: 0, giTrace: config, ...result });
      }
      // Ray outcome of the last traced frame (rays[].w = GI_SCREEN_RAY_CLASS).
      const classes = await page.evaluate(async () => {
        const r = window.rendererDevTools.inspectRenderer();
        const screen = [...r.worldStates.values()].filter((s) => s?.gi).flatMap((s) => [...s.gi.views.values()].map((v) => v.screen)).find(Boolean);
        const buffer = screen.diagnosticResources.rays;
        const staging = r.device.createBuffer({ size: buffer.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const encoder = r.device.createCommandEncoder();
        encoder.copyBufferToBuffer(buffer, 0, staging, 0, buffer.size);
        r.device.queue.submit([encoder.finish()]);
        await staging.mapAsync(GPUMapMode.READ);
        const f = new Float32Array(staging.getMappedRange().slice(0));
        staging.unmap(); staging.destroy();
        const out = {};
        for (let i = 3; i < f.length; i += 4) { const c = Math.round(f[i]); if (c > 0) out[c] = (out[c] ?? 0) + 1; }
        return out;
      });
      raw.giTraceSweep.push({ config, classes });
      await save();
    }
    if (giTraceSweep.length) await page.evaluate(() => { window.__giTraceOverride = null; });
    for (let repeat = 0; repeat < (giTraceSweep.length ? 0 : repeats); repeat++) {
      for (const kind of geometryReplay || motion === "round-trip" ? ["timestamp"] : ["normal", "timestamp"]) {
        console.log(JSON.stringify({ stage: "window", repeat, kind, frames }));
        let remaining = frames;
        let chunk = 0;
        while (remaining > 0) {
          // Existing demo reserves 512 capture slots. Keep each bounded capture
          // below that capacity; retain all chunks and aggregate only raw samples.
          const count = Math.min(remaining, 128);
          const result = await page.evaluate(async ({ kind, frames, timeoutMs }) =>
            window.phase0Ledger.run(kind, frames, timeoutMs), { kind, frames: count, timeoutMs });
          raw.windows.push({ cold, repeat, chunk: chunk++, ...result });
          remaining -= count;
          await save();
          if (!result.complete) throw Error(result.failure ?? "Incomplete diagnostic window");
          if (motion === "round-trip" && (result.intervals.length !== count || result.intervals.some((frame) => !frame.complete))) {
            throw Error("Round trip did not capture every frame in a timestamp window");
          }
          if (motion === "sweep" && !(result.motion?.maxDisplacement > (geometryReplay ? 0.02 : 0.1))) {
            throw Error("Sweep did not advance the submitted camera");
          }
          if (geometryReplay) {
            const replay = result.geometryReplay;
            if (replay.changes.length !== count || replay.raster.length !== count || result.intervals.length !== count ||
                result.intervals.some((frame) => !frame.complete) ||
                !replay.changes.some((step) => step.some(({ publish }) => publish.length)) ||
                !replay.changes.some((step) => step.some(({ evict }) => evict.length))) {
              throw Error("Replay requires complete timestamp/raster records and successful VG publication and retirement");
            }
            if (replayReference && (JSON.stringify(replay.changes) !== JSON.stringify(replayReference.changes) ||
                JSON.stringify(replay.final) !== JSON.stringify(replayReference.final))) {
              throw Error("Committed replay differs from the reference sequence");
            }
            await writeFile(resolve(output, "geometry-replay.json"), JSON.stringify({ frames, releaseId, manifestSha256: sha(manifest), ...replay }, null, 2));
          }
        }
        const processes = await cdp.send("SystemInfo.getProcessInfo");
        const telemetry = { at: Date.now(), processes };
        try {
          const ids = processes.processInfo.map((p) => p.id).filter(Number.isInteger);
          telemetry.processMemory = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-Command",
            `Get-Process -Id ${ids.join(",")} -ErrorAction SilentlyContinue | Select-Object Id,WorkingSet64,PrivateMemorySize64 | ConvertTo-Json -Compress`],
            { encoding: "utf8", windowsHide: true }));
          telemetry.nvidia = execFileSync("nvidia-smi", ["--query-gpu=name,memory.used,temperature.gpu,utilization.gpu", "--format=csv,noheader"],
            { encoding: "utf8", windowsHide: true });
        } catch (e) { telemetry.unavailable = String(e); }
        raw.processSamples.push(telemetry);
        await save();
      }
    }
    if (motion === "round-trip") {
      const samples = raw.windows.flatMap((window) => window.route);
      const first = samples[0], returned = samples.find((sample) => sample.step === 512);
      if (!first || !returned || returned.position.some((value, axis) => Math.abs(value - first.position[axis]) > 1e-5) ||
          !samples.some((sample) => Math.hypot(...sample.position.map((value, axis) => value - first.position[axis])) > 20)) {
        throw Error("Round trip did not traverse the authored path and return home");
      }
      if (samples.length !== frames || samples.some((sample, step) => sample.step !== step || sample.frame !== first.frame + step)) {
        throw Error("Round trip has missing submitted frames");
      }
      const final = samples.at(-1);
      const returnFeedback = samples.find((sample) => sample.observedFrame >= returned.frame);
      const atHomeMip = (sample) => sample.missing === 0 && sample.demand > 0 && sample.used === sample.demand &&
        sample.targetMip.every((value, index) => value === first.targetMip[index] && value === sample.actualMip[index]);
      const returnMissing = samples.findLast((sample) => sample.observedFrame >= returned.frame && !atHomeMip(sample));
      const converged = samples.find((sample) => sample.observedFrame >= returned.frame &&
        sample.step > (returnMissing?.step ?? -1) && sample.observedFrame < final.observedFrame && atHomeMip(sample));
      const excludedPauses = raw.windows.slice(1).map((window) => Math.max(0, window.started - samples[window.route[0].step - 1].at));
      const returnMs = converged ? converged.at - returned.at - excludedPauses.slice(4, Math.floor(converged.step / 128)).reduce((sum, pause) => sum + pause, 0) : null;
      const cold = raw.runtimeProbe.initial.report;
      raw.roundTrip = { first, returned, final, returnFeedback, converged, returnFrames: converged ? converged.step - returned.step : null,
        returnMs, returnWallMs: converged ? converged.at - returned.at : null, excludedPauses,
        cold: { fullQualityMs: cold.load.fullQualityMs, sceneSubmissionsAtSample: cold.load.startupSubmissions.frames,
          demand: cold.texture.virtual.demand },
        firstMissing: samples.find((sample) => sample.missing > 0) ?? null,
        firstEviction: samples.find((sample) => sample.evictions > first.evictions) ?? null,
        evictions: final.evictions - first.evictions, reloads: final.reloads - first.reloads };
      if (traceVtCopies) raw.roundTrip.atlasCopies = await page.evaluate(() => window.readVtCopyTrace());
      if (traceShadowPages && raw.windows.some((window) => !window.shadowPageTrace?.frames.length || window.shadowPageTrace.errors.length)) {
        throw Error("Shadow page trace failed or supplied no observations");
      }
    }
    await page.screenshot({ path: resolve(output, `scene-${cold}.png`) });
    await page.evaluate(() => window.phase0Ledger.dispose()); ledger = false;
    raw.eventsBeforeDispose = await page.evaluate(() => {
      const ledger = window.rendererDevTools.inspectRenderer().graphics.resource_accounting;
      ledger.beginRecording(); return ledger.snapshot(true);
    });
    await page.evaluate(() => {
      window.phase0Accounting = window.rendererDevTools.inspectRenderer().graphics.resource_accounting;
    });
    await page.evaluate(async (global) => window[global].release(), spec.global);
    raw.teardown = await page.evaluate((global) => ({ report: window[global].report(),
      resources: window.phase0Accounting.snapshot(true),
      events: window.phase0Accounting.endRecording() }), spec.global);
    (raw.teardowns ??= []).push({ cold, ...raw.teardown });
    if (vtPools && (!raw.roundTrip?.converged || raw.roundTrip.evictions <= 0 || raw.roundTrip.reloads <= 0 ||
        raw.roundTrip.final.reloads <= raw.roundTrip.returned.reloads || raw.teardown.resources.liveBytes !== 0 || raw.errors.length > 0)) {
      throw Error("Bistro pressure requires real eviction, reload after return, confirmed target mip and clean teardown");
    }
    await save();
    }
  }
} catch (e) {
  raw.failure = String(e.stack ?? e); console.error(raw.failure); process.exitCode = 1;
} finally {
  if (ledger) {
    try { await chrome.page.evaluate(() => window.phase0Ledger.dispose()); } catch (e) { raw.cleanupFailure = String(e); }
  }
  await chrome?.close();
  await server?.close();
  raw.ended = new Date().toISOString();
  raw.sourceChanged = (await sourceIdentity(root)) !== raw.source.sourceSha256;
  raw.harnessChanged = JSON.stringify(await harnessIdentity()) !== JSON.stringify(raw.harness);
  await save();
  console.log(JSON.stringify({ stage: "finished", output, failure: raw.failure ?? null }));
}
