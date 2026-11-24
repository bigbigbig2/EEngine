// GI W6 gate (docs/history/workstreams/gi-w6.md; to be replaced by the single-load closure session, docs/VALIDATION.md).
//
//   node validation/labs/gi-visual/gate.mjs [--full] [--skip=perf,ref,sky,oracles,quick] [--label=NAME] [--no-host] [--keep-host]
//
// Default (~7 min, measured 2026-11-20): GI oracles (shaders, sun-bounce,
// screen), sky-check, path-traced reference ratios for Sponza and Dungeon
// (overall), GPU timing for both scenes. --full (~15 min) adds the sun/sky split
// of the reference and the Sponza quick visual run. Every child line is echoed
// live as "[elapsed step] ..." so a run shows where it is. Browser labs attach to
// the resident lab host (validation/labs/host/host.mjs; started here when none
// runs and stopped at the end unless --keep-host; --no-host = cold starts). The
// CPU path-traced reference of one scene overlaps the GPU export of the next.
// Results go to
// .local/audit/gi-gate/<run>/summary.json and a one-screen table on stdout;
// compare two runs with --compare=<runA>,<runB>.
import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const full = args.includes("--full");
const skip = new Set(option("skip", "").split(",").filter(Boolean));
const label = option("label", "");
const useHost = !args.includes("--no-host");
const keepHost = args.includes("--keep-host");
const runId = new Date().toISOString().replaceAll(":", "-") + (label ? `-${label}` : "");
const out = resolve(root, ".local/audit/gi-gate", runId);

// Thresholds of design §1 (W6 completion) and §4.2 (S3 acceptance).
const LIMITS = {
  giSponzaMs: 4.5, frameP95SponzaMs: 22, giDungeonMs: 3.5,
  refLow: 0.8, refHigh: 1.25, splitLow: 0.6, splitHigh: 1.6,
  skyVoxelMesh: 0.8, probeVoxelLow: 0.8, probeVoxelHigh: 1.25,
  staticCv: 0.05, flickerStage: 0.06
};
// 241 probe setup, 232 screen march, 242 world resolve, 243 hit resolve (W6 S3 trace split).
const TRACE_SCOPES = [241, 232, 242, 243];
const GI_SCOPES = [228, 229, 230, 231, ...TRACE_SCOPES, 233, 234, 235, 236, 239, 240, 237];

const gateStart = Date.now();
const elapsed = () => `${Math.round((Date.now() - gateStart) / 1000)}s`.padStart(5);
// Echo a child stream line by line (prefixed, truncated); `keep` sees every line.
function forward(stream, tag, sink, keep) {
  let pending = "";
  const emit = (line) => {
    keep?.(line);
    if (sink && line.trim()) sink.write(`[${elapsed()} ${tag}] ${line.length > 200 ? line.slice(0, 200) + "…" : line}\n`);
  };
  stream.on("data", (d) => {
    const lines = (pending + d).split(/\r?\n/);
    pending = lines.pop();
    lines.forEach(emit);
  });
  return () => { if (pending) emit(pending); };
}
// echoStdout = false for children whose stdout is one machine-readable report.
function run(script, scriptArgs = [], env = {}, { echoStdout = true } = {}) {
  const tag = [script.split("/").pop().replace(/\.mjs$/, ""), ...scriptArgs.filter((a) => a !== "--json")].join(" ").slice(0, 48);
  log("start", { step: tag, at: elapsed().trim() });
  return new Promise((ok) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [resolve(root, script), ...scriptArgs], { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    const tail = [];
    child.stdout.on("data", (d) => { stdout += d; });
    const flushOut = forward(child.stdout, tag, echoStdout ? process.stdout : null);
    const flushErr = forward(child.stderr, tag, process.stderr, (line) => { tail.push(line); if (tail.length > 20) tail.shift(); });
    child.on("close", (code) => {
      flushOut(); flushErr();
      ok({ code, stdout, ms: Date.now() - t0, ...(code ? { stderrTail: tail.join("\n") } : {}) });
    });
  });
}
async function newest(dir, suffix, since) {
  if (!existsSync(dir)) return null;
  const entries = [];
  for (const name of await readdir(dir)) {
    if (!name.endsWith(suffix)) continue;
    const s = await stat(resolve(dir, name));
    if (s.mtimeMs >= since) entries.push([s.mtimeMs, name]);
  }
  entries.sort((a, b) => b[0] - a[0]);
  return entries[0] ? resolve(dir, entries[0][1]) : null;
}
const log = (stage, data = {}) => console.log(JSON.stringify({ stage, ...data }));

async function compare(a, b) {
  const load = async (id) => JSON.parse(await readFile(resolve(root, ".local/audit/gi-gate", id, "summary.json"), "utf8"));
  const [A, B] = [await load(a), await load(b)];
  const flat = (o, p = "", acc = {}) => {
    for (const [k, v] of Object.entries(o ?? {})) {
      const key = p ? `${p}.${k}` : k;
      if (v && typeof v === "object" && !Array.isArray(v)) flat(v, key, acc); else if (typeof v === "number") acc[key] = v;
    }
    return acc;
  };
  const fa = flat(A.metrics), fb = flat(B.metrics);
  for (const key of Object.keys({ ...fa, ...fb }).sort()) {
    const x = fa[key], y = fb[key];
    console.log(`${key.padEnd(48)} ${x?.toFixed?.(4) ?? "—"}`.padEnd(64) + ` → ${y?.toFixed?.(4) ?? "—"}`);
  }
}

if (option("compare", "")) {
  const [a, b] = option("compare", "").split(",");
  await compare(a, b);
  process.exit(0);
}

await mkdir(out, { recursive: true });
const t0 = Date.now();
const summary = { runId, full, skip: [...skip], started: new Date().toISOString(), steps: {}, metrics: {}, checks: [] };
const check = (group, name, value, limit, pass) => summary.checks.push({ group, name, value, limit, pass });
const save = () => writeFile(resolve(out, "summary.json"), JSON.stringify(summary, null, 2));

// ---------------------------------------------------------------- lab host
let hostStarted = false;
if (useHost) {
  const { readHostState, hostRequest } = await import("../host/lab-host.mjs");
  const alive = async () => { const st = readHostState(); if (!st) return false; try { await hostRequest(st, "/ping", 3000); return true; } catch { return false; } };
  if (!(await alive())) {
    const r = await run("validation/labs/host/host.mjs", ["start", "--idle=20"]);
    hostStarted = r.code === 0;
    if (!hostStarted) { log("error", { step: "lab host", stderrTail: r.stderrTail }); await save(); process.exit(2); }
  }
  process.env.EENGINE_LAB_HOST = "require";
  summary.host = { started: hostStarted };
}
async function stopHost() {
  if (hostStarted && !keepHost) await run("validation/labs/host/host.mjs", ["stop"]);
}

// ---------------------------------------------------------------- build
{
  const r = await new Promise((ok) => {
    const child = spawn(process.platform === "win32" ? "npm.cmd" : "npm", ["--prefix", "engine", "run", "build:test"], { cwd: root, shell: true, stdio: "inherit" });
    child.on("close", (code) => ok(code));
  });
  summary.steps.build = { code: r };
  if (r !== 0) { log("error", { step: "build" }); await save(); await stopHost(); process.exit(2); }
}

// ---------------------------------------------------------------- oracles
if (!skip.has("oracles")) {
  for (const oracle of ["gi-v3-screen-shaders", "gi-sun-bounce", "gi-v3-screen"]) {
    const r = await run("tools/gpu-oracle.mjs", [oracle, "--json"], {}, { echoStdout: false });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch {}
    const status = json?.status ?? "no-output";
    summary.steps[oracle] = { ms: r.ms, status, error: json?.error?.message ?? null, ...(r.stderrTail ? { stderrTail: r.stderrTail } : {}) };
    if (oracle === "gi-v3-screen" && json?.summary) {
      summary.metrics.screen = { noiseFloor: json.summary.noiseFloor, convergedFrame: json.summary.convergedFrame };
    }
    check("oracle", oracle, status, "passed", status === "passed");
    log("oracle", { oracle, status, ms: r.ms });
    await save();
  }
}

// ---------------------------------------------------------------- sky-check
if (!skip.has("sky")) {
  const since = Date.now();
  const r = await run("validation/labs/gi-visual/sky-check.mjs");
  const dir = await newest(resolve(root, ".local/validation/gi-visual"), "-sky-check", since);
  const json = dir && existsSync(resolve(dir, "sky-check.json")) ? JSON.parse(await readFile(resolve(dir, "sky-check.json"), "utf8")) : null;
  summary.steps.sky = { ms: r.ms, code: r.code, ...(r.stderrTail ? { stderrTail: r.stderrTail } : {}) };
  if (json) {
    summary.metrics.sky = {
      floorVoxelOverMesh: json["atrium-floor"].voxelV / json["atrium-floor"].meshV,
      midVoxelOverMesh: json["atrium-mid"].voxelV / json["atrium-mid"].meshV,
      probeOverVoxel: json.probe.gpuSkyFraction / Math.max(1e-6, json.probe.cpuVoxelSkyLifted)
    };
    const m = summary.metrics.sky;
    check("sky", "voxel / mesh (floor, mid) min", Math.min(m.floorVoxelOverMesh, m.midVoxelOverMesh), `>= ${LIMITS.skyVoxelMesh}`, Math.min(m.floorVoxelOverMesh, m.midVoxelOverMesh) >= LIMITS.skyVoxelMesh);
    check("sky", "probe / voxel", m.probeOverVoxel, `${LIMITS.probeVoxelLow}–${LIMITS.probeVoxelHigh}`, m.probeOverVoxel >= LIMITS.probeVoxelLow && m.probeOverVoxel <= LIMITS.probeVoxelHigh);
  }
  log("sky", { ms: r.ms, metrics: summary.metrics.sky ?? null });
  await save();
}

// ---------------------------------------------------------------- reference ratios
if (!skip.has("ref")) {
  summary.metrics.reference = {};
  // GPU export of scene N+1 runs while the CPU path tracer works on scene N.
  const finish = async (scene, e1, referencing) => {
    const cache = resolve(root, `.local/audit/${scene}-ref`);
    const r = await referencing;
    const ref = JSON.parse(await readFile(resolve(cache, "reference.json"), "utf8"));
    const poses = {};
    for (const [name, pose] of Object.entries(ref.poses)) {
      const all = pose.summary.all;
      poses[name] = { ratio: all.ratio400, ...(all.split ? { sun: all.split.sunRatio, sky: all.split.skyRatio } : {}) };
      check("reference", `${scene}/${name}`, all.ratio400, `${LIMITS.refLow}–${LIMITS.refHigh}`, all.ratio400 >= LIMITS.refLow && all.ratio400 <= LIMITS.refHigh);
      if (all.split) {
        const lo = Math.min(all.split.sunRatio, all.split.skyRatio), hi = Math.max(all.split.sunRatio, all.split.skyRatio);
        check("reference", `${scene}/${name} sun/sky`, `${all.split.sunRatio}/${all.split.skyRatio}`, `${LIMITS.splitLow}–${LIMITS.splitHigh}`, lo >= LIMITS.splitLow && hi <= LIMITS.splitHigh);
      }
    }
    summary.metrics.reference[scene] = poses;
    summary.steps[`ref-${scene}`] = { exportMs: e1.ms, referenceMs: r.ms, ...(e1.stderrTail ? { stderrTail: e1.stderrTail } : {}) };
    log("reference", { scene, poses });
    await save();
  };
  let pending = null;
  for (const scene of ["sponza", "dungeon"]) {
    const cache = resolve(root, `.local/audit/${scene}-ref`);
    // A split from another build must not be compared with this run's D.
    if (!full && existsSync(resolve(cache, "engine-split.json"))) await rm(resolve(cache, "engine-split.json"));
    const e1 = await run("validation/labs/gi-visual/ref-export.mjs", [`--scene=${scene}`, ...(full ? ["--with-split"] : [])]);
    const referencing = run("validation/labs/gi-visual/sponza-reference.mjs", [`--scene=${scene}`, "--paths=2048", "--bounces=12"]);
    if (pending) await pending;
    pending = finish(scene, e1, referencing).catch((error) => {
      summary.steps[`ref-${scene}`] = { exportMs: e1.ms, error: String(error?.message ?? error) };
      log("error", { step: `ref-${scene}`, error: String(error?.message ?? error) });
    });
  }
  await pending;
}

// ---------------------------------------------------------------- performance
if (!skip.has("perf")) {
  summary.metrics.perf = {};
  for (const scene of ["sponza", "dungeon"]) {
    const since = Date.now();
    const r = await run("validation/labs/architecture-reconstruction/run.mjs", [`--scene=${scene}`, "--target=GTX 1650 Ti", "--frames=128", "--warmup=60", ...(useHost ? ["--host"] : [])]);
    const dir = await newest(resolve(root, ".local/validation/reconstruction/phase0"), `-${scene}`, since);
    const s = dir ? JSON.parse(await readFile(resolve(dir, "summary.json"), "utf8")) : null;
    const w = s?.windows?.find((x) => x.kind === "timestamp");
    if (w) {
      const p = (id) => w.passTimesMs?.[String(id)]?.p50 ?? 0;
      const gi = GI_SCOPES.reduce((sum, id) => sum + p(id), 0);
      summary.metrics.perf[scene] = { giMs: gi, traceMs: TRACE_SCOPES.reduce((sum, id) => sum + p(id), 0), worldMs: p(228) + p(229) + p(230) + p(231),
        frameP50: s.aggregate.timestamp.gpuCommandSpanMs.p50, frameP95: s.aggregate.timestamp.gpuCommandSpanMs.p95 };
      const m = summary.metrics.perf[scene];
      if (scene === "sponza") {
        check("perf", "Sponza GI P50 (ms)", m.giMs, `<= ${LIMITS.giSponzaMs}`, m.giMs <= LIMITS.giSponzaMs);
        check("perf", "Sponza frame P95 (ms)", m.frameP95, `< ${LIMITS.frameP95SponzaMs}`, m.frameP95 < LIMITS.frameP95SponzaMs);
      } else {
        check("perf", "Dungeon GI P50 (ms)", m.giMs, `<= ${LIMITS.giDungeonMs}`, m.giMs <= LIMITS.giDungeonMs);
      }
    }
    summary.steps[`perf-${scene}`] = { ms: r.ms, code: r.code, dir, ...(r.stderrTail ? { stderrTail: r.stderrTail } : {}) };
    log("perf", { scene, ...(summary.metrics.perf[scene] ?? {}) });
    await save();
  }
}

// ---------------------------------------------------------------- quick visual
if (full && !skip.has("quick")) {
  const since = Date.now();
  const r = await run("validation/labs/gi-visual/run.mjs", ["--scene=sponza", "--quick"]);
  const dir = await newest(resolve(root, ".local/validation/gi-visual"), "-sponza", since);
  const m = dir ? JSON.parse(await readFile(resolve(dir, "metrics.json"), "utf8")) : null;
  if (m) {
    summary.metrics.visual = {
      staticCv: m.motion?.static?.meanTemporalCv, staticNoisy: m.motion?.static?.noisyFraction,
      dollyFlickerP95: m.motion?.dolly?.flickerP95, panFlickerP95: m.motion?.pan?.flickerP95,
      runtimeToggle: m.runtimeToggle?.ok ? 1 : 0, failedVerdicts: m.verdicts.filter((v) => !v.pass).length
    };
    const v = summary.metrics.visual;
    check("visual", "static D CV", v.staticCv, `<= ${LIMITS.staticCv}`, v.staticCv <= LIMITS.staticCv);
    check("visual", "flicker p95 max(dolly, pan)", Math.max(v.dollyFlickerP95, v.panFlickerP95), `<= ${LIMITS.flickerStage} (stage)`, Math.max(v.dollyFlickerP95, v.panFlickerP95) <= LIMITS.flickerStage);
    check("visual", "runtime GI toggle", v.runtimeToggle, "1", v.runtimeToggle === 1);
  }
  summary.steps.quick = { ms: r.ms, code: r.code, dir, ...(r.stderrTail ? { stderrTail: r.stderrTail } : {}) };
  log("visual", summary.metrics.visual ?? null);
  await save();
}

await stopHost();
summary.ended = new Date().toISOString();
summary.totalMs = Date.now() - t0;
summary.passed = summary.checks.every((c) => c.pass);
await save();
console.log("\nGI gate", runId, `${Math.round(summary.totalMs / 1000)} s`, summary.passed ? "PASS" : "FAIL");
for (const c of summary.checks) {
  const value = typeof c.value === "number" ? c.value.toFixed(3) : String(c.value);
  console.log(`${c.pass ? "PASS" : "FAIL"}  ${c.group.padEnd(10)} ${c.name.padEnd(38)} ${value.padStart(12)}   ${c.limit}`);
}
console.log(`summary: ${resolve(out, "summary.json")}`);
process.exitCode = summary.passed ? 0 : 1;
