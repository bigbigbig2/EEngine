#!/usr/bin/env node
// Three-way renderer comparison for gi-lab / lighting-parity: EEngine / EEVEE / Cycles, same scene, same camera, same resolution.
//   node tools/diagnostics/compare-renderers.mjs [--case pg-seed-gi-lab] [--poses a,b] [--eevee-samples 64]
//        [--reference] (decision tier T1_JUDGE: 1024 spp, no denoise, no adaptive stop, Filter Glossy 0, caustics on)
//        [--seed 0] [--seed-count <K>] (K >= 2 independent-seed linear .f32 ensemble -> K * 1024 effective spp, 0 bias)
//        [--no-caustics] (decomposition only) [--lobe-bounces d,g,t] (per-lobe truncation check) [--sky] (bake the engine's physical sky for Cycles)
//        [--glass name,name] (extra Cycles render with these materials as physical glass, gap evidence only)
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS, resetPoseState, waitWorldSdfQuiet } from "./browser/adapters.mjs";
import { REPO_ROOT, openSession } from "./browser/session.mjs";
import { T1_DEFAULTS, T1_JUDGE, blenderExe, combineT1SeedEnsemble, distanceFadeWarnings, exportSceneForCycles, loadT1, renderT1 } from "./oracles/t1-cycles/index.mjs";
import { canonicalKey, displayKey } from "./lib/reference-cache.mjs";
import { capturePairedSignals } from "./lib/signal-identity.mjs";
import { referenceIdentity } from "./lib/capture-identity.mjs";
import { luminance } from "./detectors/numeric.mjs";
import { encodePng } from "./lib/png.mjs";
import { captureDisplayState, engineDisplayTransform } from "./lib/engine-display.mjs";
import { L1_BUDGET_MS, withBudget } from "./lib/l1-budget.mjs";
import { exitCodeFor } from "./verdict.mjs";
import { buildReceipt } from "./lib/evidence-set.mjs";

const DEFAULT_POSES = ["t1-specular-floor", "t1-specular", "t1-cornell", "t1-pillars"];
const log = (stage, o = {}) => console.log(JSON.stringify({ stage, ...o }));
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

function bounceCount(value) {
  const count = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count)) {
    throw new Error(`invalid bounce count: ${value}`);
  }
  return count;
}

export function parseComparisonArgs(argv) {
  const o = {
    caseId: "pg-seed-gi-lab",
    poses: null,
    eeveeSamples: 64,
    reference: false,
    noCaustics: false,
    lobeBounces: null,
    sky: false,
    glass: [],
    noGlass: false,
    poseSettle: null,
    coldPoses: false,
    seed: 0,
    seedCount: 1
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--case") {
      o.caseId = argv[++i];
    } else if (argv[i] === "--poses") {
      o.poses = argv[++i].split(",");
    } else if (argv[i] === "--build-references") {
      o.buildReferences = true;
    } else if (argv[i] === "--reference") {
      o.reference = true;
    } else if (argv[i] === "--ready-only") {
      o.readyOnly = true;
    } else if (argv[i] === "--no-caustics") {
      o.noCaustics = true;
    } else if (argv[i] === "--max-bounces") {
      o.maxBounces = bounceCount(argv[++i]);
    } else if (argv[i] === "--lobe-bounces") {
      const parts = argv[++i]?.split(",");
      if (parts?.length !== 3 || parts.every((value) => !value)) {
        throw new Error("--lobe-bounces needs diffuse,glossy,transmission");
      }
      const [diffuse, glossy, transmission] = parts.map((value) => (value === "" ? null : bounceCount(value)));
      o.lobeBounces = { diffuse, glossy, transmission };
    } else if (argv[i] === "--sky") {
      o.sky = true;
    } else if (argv[i] === "--glass") {
      o.glass = argv[++i].split(",").filter(Boolean);
    } else if (argv[i] === "--no-glass") {
      o.noGlass = true;
    } else if (argv[i] === "--eevee-samples") {
      o.eeveeSamples = Number(argv[++i]);
    } else if (argv[i] === "--pose-settle") {
      o.poseSettle = Number(argv[++i]);
    } else if (argv[i] === "--cold-poses") {
      o.coldPoses = true;
    } else if (argv[i] === "--seed") {
      o.seed = Number(argv[++i]);
    } else if (argv[i] === "--seed-count") {
      o.seedCount = Number(argv[++i]);
    } else {
      throw new Error(`unknown option ${argv[i]}`);
    }
  }
  if (o.noGlass && o.glass.length) {
    throw new Error("--no-glass cannot be combined with --glass");
  }
  if ((o.noCaustics || o.lobeBounces || o.maxBounces !== undefined) && !o.reference) {
    throw new Error("--no-caustics / --max-bounces / --lobe-bounces require --reference");
  }
  const total = o.maxBounces ?? T1_DEFAULTS.maxBounces;
  if (Object.values(o.lobeBounces ?? {}).some((count) => count !== null && count > total)) {
    throw new Error(`lobe cap exceeds --max-bounces ${total}`);
  }
  if (!Number.isSafeInteger(o.seed) || o.seed < 0) {
    throw new Error("--seed needs a non-negative integer");
  }
  if (!Number.isSafeInteger(o.seedCount) || o.seedCount < 1 || o.seedCount > 64) {
    throw new Error("--seed-count needs an integer in [1, 64]");
  }
  if (o.readyOnly && (o.reference || o.poses?.length !== 1 || !o.poses[0])) {
    throw new Error("--ready-only requires one --poses entry without --reference");
  }
  return o;
}

function surfaceMeanLum(hdr, depth) {
  const n = depth.length;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (!(depth[i] > 0 && depth[i] < 1e4)) {
      continue;
    }
    const L = luminance(hdr[i * 3], hdr[i * 3 + 1], hdr[i * 3 + 2]);
    if (Number.isFinite(L)) {
      sum += L;
      count++;
    }
  }
  return count ? sum / count : 0;
}

function lumStats(hdr, ref, valid, n) {
  let s = 0;
  let r = 0;
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (!valid[i]) {
      continue;
    }
    s += luminance(hdr[i * 3], hdr[i * 3 + 1], hdr[i * 3 + 2]);
    r += luminance(ref[i * 3], ref[i * 3 + 1], ref[i * 3 + 2]);
    k++;
  }
  return { meanLumRatioToCycles: r > 0 ? +(s / r).toFixed(3) : null, pixels: k };
}

/**
 * Screen mask of alpha-blended (transparencyMode 2) meshes: ECP linear_hdr is the TAA output, captured BEFORE
 * Post-TSR Separate Translucency, so the CPU display of it lacks transparency while the on-screen frame has it.
 */
function transparentMask(desc, geom, camera, width, height) {
  const mask = new Uint8Array(width * height);
  const P = camera.projectionMatrix;
  const V = camera.viewMatrix;
  const mul = (M, v) => [0, 1, 2, 3].map((r) => M[r] * v[0] + M[4 + r] * v[1] + M[8 + r] * v[2] + M[12 + r] * v[3]);
  let covered = 0;
  for (const m of desc.meshes) {
    if ((m.material?.transparencyMode ?? 0) !== 2) {
      continue;
    }
    const pos = new Float32Array(geom.buffer, geom.byteOffset + m.positionOffset, m.triangles * 9);
    for (let t = 0; t < m.triangles; t++) {
      const s = [];
      let behind = false;
      for (let k = 0; k < 3; k++) {
        const c = mul(P, mul(V, [pos[t * 9 + k * 3], pos[t * 9 + k * 3 + 1], pos[t * 9 + k * 3 + 2], 1]));
        if (c[3] <= 1e-4) {
          behind = true;
          break;
        }
        s.push([(c[0] / c[3] * 0.5 + 0.5) * width, (0.5 - c[1] / c[3] * 0.5) * height]);
      }
      if (behind) {
        continue;
      }
      const [a, b, cc] = s;
      const area = (b[0] - a[0]) * (cc[1] - a[1]) - (b[1] - a[1]) * (cc[0] - a[0]);
      if (Math.abs(area) < 1e-6) {
        continue;
      }
      const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], cc[0])));
      const x1 = Math.min(width - 1, Math.ceil(Math.max(a[0], b[0], cc[0])));
      const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], cc[1])));
      const y1 = Math.min(height - 1, Math.ceil(Math.max(a[1], b[1], cc[1])));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const px = x + 0.5;
          const py = y + 0.5;
          const w0 = (b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]);
          const w1 = (cc[0] - b[0]) * (py - b[1]) - (cc[1] - b[1]) * (px - b[0]);
          const w2 = (a[0] - cc[0]) * (py - cc[1]) - (a[1] - cc[1]) * (px - cc[0]);
          if ((w0 >= 0 && w1 >= 0 && w2 >= 0) || (w0 <= 0 && w1 <= 0 && w2 <= 0)) {
            if (!mask[y * width + x]) {
              covered++;
            }
            mask[y * width + x] = 255;
          }
        }
      }
    }
  }
  return { mask, covered };
}

async function renderPose(c, args, t1Options, compare) {
  const { id, dir, width, height, camera, engineHdr, depth, exported, environmentMap, skyInfo, warnings, display } = c;
  const n = width * height;
  const tc = Date.now();
  const seedCount = args.seedCount ?? 1;
  const runs = [];
  for (let k = 0; k < seedCount; k++) {
    const runSeed = (t1Options.seed ?? 0) + k;
    const t1Run = renderT1({
      repoRoot: REPO_ROOT,
      desc: exported.desc,
      geom: exported.geom,
      textures: exported.textures,
      environmentMap,
      camera,
      width,
      height,
      options: { ...t1Options, seed: runSeed, ...(k > 0 ? { skipSunRender: true } : {}) }
    });
    if (t1Run.status !== "VALID") {
      throw Object.assign(new Error(`${id} (seed ${runSeed}): Cycles failed: ${t1Run.reason}`), { status: t1Run.status });
    }
    const metadata = JSON.parse(readFileSync(join(t1Run.dir, "meta.json"), "utf8"));
    const reference = referenceIdentity(metadata, { ...T1_DEFAULTS, ...t1Options, seed: runSeed }, width, height);
    runs.push({ ...t1Run, reference });
  }
  const primaryRun = runs[0];
  let cycles;
  let seedEnsemble = null;
  if (seedCount === 1) {
    cycles = loadT1(primaryRun.dir).main.combined;
  } else {
    const ens = combineT1SeedEnsemble(runs, { planes: ["main.combined"] });
    if (ens.status !== "VALID") {
      throw new Error(`${id}: Cycles ensemble invalid: ${ens.reason}`);
    }
    cycles = ens.main.combined;
    seedEnsemble = {
      seedCount: ens.seedCount,
      seeds: ens.seeds,
      dirs: ens.dirs,
      samplesPerSeed: ens.samplesPerSeed,
      effectiveSamples: ens.effectiveSamples,
      splitHalfRelMad: ens.splitHalfRelMad
    };
  }
  const cyclesMs = Date.now() - tc;
  // Self-check of sky units: camera-visible sky (depth 0) must agree between the engine and Cycles.
  const ratios = [];
  for (let i = 0; i < n; i += 13) {
    if (depth[i] > 0) {
      continue;
    }
    const e = luminance(c.physicalHdr[i * 3], c.physicalHdr[i * 3 + 1], c.physicalHdr[i * 3 + 2]);
    const cy = luminance(cycles[i * 3], cycles[i * 3 + 1], cycles[i * 3 + 2]);
    if (cy > 1e-6) {
      ratios.push(e / cy);
    }
  }
  ratios.sort((a, b) => a - b);
  const skyCheck = ratios.length ? { skyPixelsSampled: ratios.length, medianEngineOverCycles: +ratios[ratios.length >> 1].toFixed(4) } : { skyPixelsSampled: 0 };

  const te = Date.now();
  let eeveeMeta = null;
  let eevee = null;
  if (args.buildReferences) {
    const r = spawnSync(blenderExe(REPO_ROOT), [
      "-b", "--factory-startup", "--python-exit-code", "1",
      "--python", resolve(REPO_ROOT, "tools/diagnostics/oracles/t1-cycles/render_eevee.py"), "--",
      "--desc", join(primaryRun.dir, "scene.json"), "--geom", join(primaryRun.dir, "scene.bin"), "--out", dir,
      "--samples", String(args.eeveeSamples)
    ], { encoding: "utf8", timeout: 15 * 60_000, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0 || !existsSync(join(dir, "eevee.meta.json"))) {
      const tail = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split(/\r?\n/).filter(Boolean).slice(-15).join("\n");
      throw new Error(`${id}: EEVEE failed (${r.status ?? r.signal}):\n${tail}`);
    }
    eeveeMeta = JSON.parse(readFileSync(join(dir, "eevee.meta.json"), "utf8"));
    const eb = readFileSync(join(dir, eeveeMeta.planes.combined.file));
    eevee = new Float32Array(eb.buffer, eb.byteOffset, eb.byteLength / 4).slice();
  }
  if ((eevee && eevee.length !== n * 3) || cycles.length !== n * 3 || engineHdr.length !== n * 3) {
    throw new Error(`${id}: resolution mismatch`);
  }
  const eeveeMs = Date.now() - te;

  const valid = new Uint8Array(n);
  const lums = [];
  for (let i = 0; i < n; i++) {
    if (depth[i] > 0 && Number.isFinite(depth[i])) {
      valid[i] = 1;
    }
    if (valid[i] && (i % 7) === 0) {
      lums.push(luminance(cycles[i * 3], cycles[i * 3 + 1], cycles[i * 3 + 2]));
    }
  }
  lums.sort((a, b) => a - b);
  const exposure = 0.18 / Math.max(lums[lums.length >> 1] ?? 1, 1e-6);
  const view = await engineDisplayTransform(REPO_ROOT, display);
  const panels = [engineHdr, eevee, cycles].map((plane) => plane && view.apply(plane, width, height));
  const tmask = transparentMask(exported.desc, exported.geom, camera, width, height);
  if (tmask.covered > 0) {
    const rgba = new Uint8Array(n * 4);
    for (let i = 0; i < n; i++) {
      rgba[i * 4] = tmask.mask[i];
      rgba[i * 4 + 1] = tmask.mask[i];
      rgba[i * 4 + 2] = tmask.mask[i];
      rgba[i * 4 + 3] = 255;
    }
    writeFileSync(join(dir, "transparent_mask.png"), encodePng(width, height, rgba));
  }
  writeFileSync(join(dir, "display.json"), JSON.stringify({ ...view.info, state: { fixedExposure: display.fixedExposure, displayExposure: display.displayExposure, toneMapping: display.toneMapping } }, null, 2));
  writeFileSync(join(dir, "cycles.f32"), Buffer.from(cycles.buffer, cycles.byteOffset, cycles.byteLength));
  ["engine_linear", "eevee", "cycles"].forEach((name, index) => {
    if (panels[index]) writeFileSync(join(dir, `${name}.png`), encodePng(width, height, panels[index]));
  });
  copyFileSync(join(dir, "engine_display.png"), join(dir, "engine.png"));
  const entry = {
    id,
    width,
    height,
    exposure: +exposure.toFixed(4),
    display: view.info,
    hdrChannel: c.hdrChannel,
    signals: c.signals,
    convergence: c.convergence ?? null,
    isolation: c.isolation ?? null,
    engine: {
      ...lumStats(c.physicalHdr, cycles, valid, n),
      note: "engine.f32 is physical.composite; display reconstruction uses present.input"
    },
    transparentPixels: tmask.covered,
    linearKeys: runs.map(canonicalKey),
    displayKey: displayKey(runs.map(canonicalKey), JSON.parse(readFileSync(join(dir, "display.json"), "utf8"))),
    eevee: eevee ? { ...lumStats(eevee, cycles, valid, n), engineName: eeveeMeta.engine, probe: eeveeMeta.probe, renderSeconds: eeveeMeta.renderSeconds, wallMs: eeveeMs } : null,
    cycles: {
      cached: runs.every((run) => run.cached),
      wallMs: cyclesMs,
      dir: primaryRun.dir,
      options: { ...T1_DEFAULTS, ...t1Options },
      inputs: runs.map((run) => ({ ...run.reference, sceneHash: run.sceneHash, cameraHash: run.cameraHash })),
      ...(seedEnsemble ? { seedEnsemble } : {})
    },
    sky: skyInfo,
    skyCheck,
    warnings
  };
  const glass = args.noGlass ? [] : args.glass.length ? args.glass : compare.glass ?? [];
  if (glass.length) {
    const glassRuns = [];
    let glassFail = null;
    for (let k = 0; k < seedCount; k++) {
      const g = renderT1({
        repoRoot: REPO_ROOT,
        desc: exported.desc,
        geom: exported.geom,
        textures: exported.textures,
        environmentMap,
        camera,
        width,
        height,
        options: { ...t1Options, seed: (t1Options.seed ?? 0) + k, glassMaterials: glass, ...(k > 0 ? { skipSunRender: true } : {}) }
      });
      if (g.status !== "VALID") {
        glassFail = g;
        break;
      }
      glassRuns.push(g);
    }
    if (!glassFail && glassRuns.length === seedCount) {
      const glassCombined =
        seedCount === 1
          ? loadT1(glassRuns[0].dir).main.combined
          : combineT1SeedEnsemble(glassRuns, { planes: ["main.combined"] }).main.combined;
      writeFileSync(join(dir, "cycles_glass.png"), encodePng(width, height, view.apply(glassCombined, width, height)));
      entry.cyclesGlass = {
        dir: glassRuns[0].dir,
        cached: glassRuns.every((r) => r.cached),
        seedCount
      };
    } else {
      entry.cyclesGlass = { status: glassFail?.status ?? "INVALID", reason: glassFail?.reason ?? "glass render failed" };
    }
  }
  return entry;
}

async function main() {
  const args = parseComparisonArgs(process.argv.slice(2));
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, `validation/labs/proving-ground/${args.caseId}/pg.case.json`), "utf8"));
  const compare = caseDef.compare ?? {};
  const poseIds = args.poses ?? compare.poses ?? DEFAULT_POSES;
  const t1Options = {
    allowReferenceBuild: args.buildReferences === true,
    ...(args.reference ? T1_JUDGE : {}),
    ...(args.noCaustics ? { caustics: false } : {}),
    ...(args.maxBounces !== undefined ? { maxBounces: args.maxBounces } : compare.maxBounces !== undefined ? { maxBounces: compare.maxBounces } : {}),
    ...(args.lobeBounces ? { lobeBounces: args.lobeBounces } : {}),
    ...(compare.directIbl ? { directIbl: true } : {}),
    seed: args.seed
  };
  const outRoot = resolve(REPO_ROOT, ".local/diagnostics", `compare-${stamp()}`);
  if (!args.readyOnly) {
    mkdirSync(outRoot, { recursive: true });
  }
  const captureReceipt = args.readyOnly ? null : buildReceipt({
    repoRoot: REPO_ROOT,
    caseDir: resolve(REPO_ROOT, "validation/labs/proving-ground", args.caseId),
    thresholdsFile: resolve(REPO_ROOT, "validation/labs/proving-ground", args.caseId, caseDef.thresholds ?? "thresholds.json"),
    args: { ...args, caseId: args.caseId, poses: poseIds, referenceOptions: t1Options }
  });
  const summary = await runComparison(caseDef, args, poseIds, outRoot, t1Options);
  if (captureReceipt) summary.receipt = captureReceipt;
  if (args.readyOnly) {
    log("ready-only", summary);
    process.exitCode = exitCodeFor(summary.status);
    return;
  }
  writeFileSync(join(outRoot, "summary.json"), JSON.stringify(summary, null, 2));
  log("done", { out: outRoot });
  if (summary.poses.some((pose) => pose.error)) process.exitCode = summary.poses.some((pose) => pose.error && pose.status !== "UNCOVERED") ? 2 : 4;
}

export async function runComparison(caseDef, args, poseIds, outRoot, t1Options, startSession = openSession, budgetMs = L1_BUDGET_MS) {
  const started = Date.now();
  const summary = {
    viewport: caseDef.viewport,
    environmentRadiance: caseDef.t1?.environmentRadiance,
    isolationMode: args.coldPoses ? "cold-reload" : "fast-in-page-reset",
    reference: {
      tier: args.reference ? (args.noCaustics || args.lobeBounces || t1Options.directIbl ? "decomposition" : "judge") : "iterative",
      seed: args.seed ?? 0,
      seedCount: args.seedCount ?? 1
    },
    requested: [...poseIds],
    poses: []
  };
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "diagnostics-compare", waitMs: args.readyOnly ? 0 : 120_000 });
  try {
    if (args.readyOnly) {
      const pose = caseDef.poses.find((entry) => entry.id === poseIds[0]);
      if (!pose) {
        throw new Error(`unknown pose ${poseIds[0]}`);
      }
      const session = await startSession({ viewport: caseDef.viewport });
      let result;
      try {
        const remaining = Math.max(0, budgetMs - (Date.now() - started));
        if (remaining > 0) {
          result = await withBudget(checkFirstFrame(session, caseDef, pose, args.sky), remaining, "first frame");
        }
      } finally {
        await session.close();
      }
      const wallMs = Date.now() - started;
      if (!result || wallMs > budgetMs) {
        result = { status: "UNCOVERED", timedOut: true, reasons: ["first frame exceeded total budget"] };
      }
      return { caseId: args.caseId, pose: pose.id, wallMs, ...result };
    }
    const captured = await capturePoses(caseDef, args, poseIds, outRoot, startSession);
    for (const capture of captured) {
      try {
        const entry = await renderPose(capture, args, t1Options, caseDef.compare ?? {});
        summary.poses.push(entry);
        log("pose", entry);
      } catch (error) {
        summary.poses.push({ id: capture.id, status: error.status ?? "INVALID", error: String(error?.message ?? error) });
        log("pose-failed", { id: capture.id, error: String(error?.message ?? error).slice(0, 2000) });
      }
    }
  } finally {
    lock.release();
  }
  return summary;
}

async function configurePage(session, caseDef, wantSky) {
  const adapter = ADAPTERS[caseDef.adapter];
  const compare = caseDef.compare ?? {};
  try {
    await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
    const ready = await adapter.ready(session);
    log("page-ready", { frame: ready.frame, phase: ready.phase });
    await adapter.configure(session, caseDef);
    await adapter.step(session, 2);
    const lighting = "lighting" in compare ? compare.lighting : wantSky ? null : "authored";
    if (lighting) {
      await adapter.setLighting(session, lighting);
    }
    const dynamicsOff = "dynamicsOff" in compare ? compare.dynamicsOff : { shutterAuto: false, movingBox: false, alcoveLightOrbit: false };
    if (dynamicsOff) {
      await adapter.setDynamics(session, dynamicsOff);
    }
    const frames = await adapter.waitForFrames(session);
    if (!frames.ready) {
      throw new Error("no frame after configuring the comparison scene");
    }
  } catch (error) {
    log("page-failed", { error: error.message, consoleErrors: session.consoleErrors?.slice(-5) });
    throw error;
  }
}

async function checkFirstFrame(session, caseDef, pose, sky) {
  const adapter = ADAPTERS[caseDef.adapter];
  await configurePage(session, caseDef, sky || !!caseDef.compare?.sky);
  if (pose.lighting) {
    await adapter.setLighting(session, pose.lighting);
  }
  await adapter.setPose(session, pose);
  const frames = await adapter.waitForFrames(session);
  if (!frames.ready) {
    throw new Error(`no frame for pose ${pose.id}`);
  }
  const report = await adapter.report(session);
  if (!report.ready || report.failure || report.gpuErrors?.length || session.consoleErrors.length) {
    throw new Error(`invalid first frame for ${pose.id}: ${JSON.stringify({ failure: report.failure, gpuErrors: report.gpuErrors, consoleErrors: session.consoleErrors.slice(-5) })}`);
  }
  return { status: "PASS", firstFrame: true, frame: report.frame };
}

async function capturePoses(caseDef, args, poseIds, outRoot, startSession) {
  const adapter = ADAPTERS[caseDef.adapter];
  const compare = caseDef.compare ?? {};
  const wantSky = args.sky || !!compare.sky;
  let session;
  const captured = [];
  const bootPage = async () => {
    session = await startSession({ viewport: caseDef.viewport });
    await configurePage(session, caseDef, wantSky);
    return waitWorldSdfQuiet(session, adapter);
  };
  try {
    let sdfQuiet = null;
    if (!args.coldPoses) {
      sdfQuiet = await bootPage();
      log("session", { origin: session.origin, out: outRoot, isolation: "fast-in-page-reset", sdfQuiet });
    }
    for (const id of poseIds) {
      const pose = caseDef.poses.find((p) => p.id === id);
      if (!pose) {
        throw new Error(`unknown pose ${id}`);
      }
      if (args.coldPoses) {
        const previous = session;
        session = undefined;
        await previous?.close();
        sdfQuiet = await bootPage();
      }
      if (pose.lighting) {
        await adapter.setLighting(session, pose.lighting);
      }
      await adapter.setPose(session, pose);
      const dir = join(outRoot, id);
      mkdirSync(dir, { recursive: true });
      const reset = await resetPoseState(session, adapter, { giCache: true, vsm: true, flushFrames: 2 });
      // Ensure any pose-specific lazy deferred/MegaLightsV2/LocalVSM PSOs triggered ONLY once the camera
      // faces this pose's lights finish compiling BEFORE the settle window starts (prevents cold-PSO black frames!).
      await session.page.evaluate(async () => {
        const r = globalThis.__EENGINE_ECP__?.renderer;
        if (r?.waitForPendingPipelines) {
          await r.waitForPendingPipelines();
        }
      });
      await adapter.step(session, 2);
      await session.page.evaluate(async () => {
        const r = globalThis.__EENGINE_ECP__?.renderer;
        if (r?.waitForPendingPipelines) {
          await r.waitForPendingPipelines();
        }
        r?.invalidateTemporalHistory?.();
      });
      const settle = args.poseSettle ?? Math.max(pose.settleFrames ?? 240, 360);
      const tailWindow = Math.min(120, Math.max(30, Math.floor(settle / 3)));
      const earlySteps = Math.max(1, settle - tailWindow);
      if (settle <= earlySteps) throw new Error("two committed samples required for convergence");
      const early = await capturePairedSignals(session, () => adapter.step(session, earlySteps), false);
      const late = await capturePairedSignals(session, () => adapter.step(session, settle - earlySteps));
      if (late.signals.present.view <= early.signals.present.view || late.width !== early.width || late.height !== early.height) {
        throw new Error("stale convergence capture or changed grid");
      }
      const { width, height, camera, depth, presentHdr: engineHdr, physicalHdr, signals } = late;
      const hdrChannel = "post_translucency_hdr";
      const earlyLum = surfaceMeanLum(early.presentHdr, early.depth);
      const lateLum = surfaceMeanLum(engineHdr, depth);
      const drift = earlyLum > 1e-6 ? +(lateLum / earlyLum).toFixed(4) : lateLum > 1e-6 ? null : 1;
      const convergence = {
        settleFrames: settle,
        tailWindowFrames: settle - earlySteps,
        earlyMeanLum: +earlyLum.toFixed(5),
        lateMeanLum: +lateLum.toFixed(5),
        drift,
        converged: drift !== null && Math.abs(drift - 1) <= 0.015
      };
      await session.page.evaluate(() => {
        for (const el of document.querySelectorAll("body > *:not(main), #loading, .engine-loading-screen")) {
          el.style.visibility = "hidden";
        }
      });
      await session.page.screenshot({ path: join(dir, "engine_display.png") });
      const display = await captureDisplayState(session);
      if (display.viewFrame !== signals.present.view || display.displayExposure !== signals.present.displayExposure) throw new Error("display state not paired with captured view");
      writeFileSync(join(dir, "engine.f32"), Buffer.from(physicalHdr.buffer, physicalHdr.byteOffset, physicalHdr.byteLength));
      const exported = await exportSceneForCycles(session, {
        environmentRadiance: pose.environmentRadiance ?? caseDef.t1?.environmentRadiance ?? null
      });
      let environmentMap = null;
      let skyInfo = null;
      if (wantSky && exported.desc.environment?.source !== "authored") {
        const s = await session.ecp("visual", "bake_sky_equirect", { width: compare.skyWidth ?? 2048, height: compare.skyHeight ?? 1024 });
        const b = Buffer.from(s.rgbBase64, "base64");
        environmentMap = { width: s.width, height: s.height, data: new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice() };
        skyInfo = { width: s.width, height: s.height, skyLuminanceScale: s.skyLuminanceScale, skyIblScale: s.skyIblScale, source: s.source, groundSunIrradiance: s.groundSunIrradiance };
        if (s.source === "physical" && exported.desc.sun.enabled) {
          exported.desc.sun.irradiance = [...s.groundSunIrradiance];
        }
      }
      const warnings = [...(exported.desc.warnings ?? []), ...distanceFadeWarnings(exported.desc, exported.geom)];
      if (skyInfo && Math.abs(skyInfo.skyIblScale - 1) > 1e-3) {
        warnings.push(`engine sky_ibl_scale = ${skyInfo.skyIblScale}: surfaces see a scaled sky, the camera an unscaled one (Cycles uses the camera-visible sky)`);
      }
      if (!convergence.converged) {
        warnings.push(`pose '${id}' GI/temporal tail drift = ${drift} over last ${convergence.tailWindowFrames} frames (> 1.5 %; consider larger --pose-settle)`);
      }
      writeFileSync(join(dir, "export-warnings.json"), JSON.stringify(warnings, null, 2));
      const isolation = { mode: args.coldPoses ? "cold-reload" : "fast-in-page-reset", giCacheCleared: !!reset.giCacheCleared, vsmInvalidated: !!reset.vsmInvalidated, sdfQuiet };
      captured.push({ id, dir, width, height, camera, engineHdr, physicalHdr, signals, hdrChannel, depth, exported, environmentMap, skyInfo, warnings, display, convergence, isolation });
      log("captured", { id, drift, converged: convergence.converged, settleFrames: settle });
    }
    return captured;
  } catch (error) {
    log("capture-failed", { out: outRoot, completed: captured.map((item) => item.id), consoleErrors: session?.consoleErrors?.slice(-5) });
    throw error;
  } finally {
    await session?.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((error) => {
    console.error(error?.stack ?? error);
    process.exitCode = 1;
  });
}
