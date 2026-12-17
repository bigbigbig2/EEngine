// R0-3 (refactoring plan V2 §2.9): local and pre-tonemap statistics catch what the frame mean hides.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { unsupportedDisplayEffects } from "../diagnostics/lib/display-guard.mjs";
import { clockInvalidReason } from "../diagnostics/lib/gpu-clock.mjs";
import { T1_JUDGE, t1Quality } from "../diagnostics/oracles/t1-cycles/index.mjs";
import { timingInvalidReason } from "../diagnostics/lib/roofline-model.mjs";
import { gate } from "../diagnostics/parity.mjs";
import { evaluateDynamicGates } from "../diagnostics/dynamic-t1.mjs";

const ROOT = resolve(import.meta.dirname, "../..");

function auditPython() {
  if (process.env.EENGINE_PYTHON) return { exe: process.env.EENGINE_PYTHON, path: process.env.PYTHONPATH ?? "" };
  const mf = join(ROOT, ".local/tools/toolchain-manifest.json");
  if (existsSync(mf)) {
    const py = JSON.parse(readFileSync(mf, "utf8")).pythonAudit;
    if (py?.exe && existsSync(py.exe)) return { exe: py.exe, path: py.sitePackages ?? "" };
  }
  return { exe: "python", path: "" };
}

function py(body) {
  const p = auditPython();
  const script = [
    "import sys, json, importlib.util, numpy as np",
    "spec = importlib.util.spec_from_file_location('cm', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
    body
  ].join("\n");
  const r = spawnSync(p.exe, ["-c", script, join(ROOT, "tools/diagnostics/compare-metrics.py")], {
    encoding: "utf8", env: { ...process.env, PYTHONPATH: p.path, PYTHONIOENCODING: "utf-8" }
  });
  return r;
}

test("local stats: a 5% region error passes the frame mean but the worst ROI and p99 catch it", (t) => {
  const r = py([
    "err = np.full((540, 960), 0.03, np.float32); err[100:220, 300:516] = 0.6",
    "ref = np.full((540, 960, 3), 128, np.uint8)",
    "s = m.local_stats(err, ref)",
    "print(json.dumps({'mean': float(err.mean()), 's': s}))"
  ].join("\n"));
  if (r.error?.code === "ENOENT") { t.skip("no audit Python"); return; }
  assert.equal(r.status, 0, r.stderr);
  const { mean, s } = JSON.parse(r.stdout);
  assert.ok(mean <= 0.06, `frame mean ${mean} would pass a 0.05-ish gate`);
  assert.ok(s.worstRoiMean >= 0.55, `worst ROI ${s.worstRoiMean}`);
  assert.ok(s.flipP99 >= 0.55, `p99 ${s.flipP99}`);
  assert.equal(s.verdict, "REPORT");
  assert.equal(s.ci95.mean.length, 2);
});

test("EV bands: a dark-region bias invisible after tonemapping is reported with its sign", (t) => {
  const r = py([
    "ref = np.full((200, 300, 3), 1.0, np.float32); ref[:, :60] = 1/64.0",
    "eng = ref.copy(); eng[:, :60] *= 0.5",
    "print(json.dumps(m.ev_band_bias(eng, ref, min_pixels=100)))"
  ].join("\n"));
  if (r.error?.code === "ENOENT") { t.skip("no audit Python"); return; }
  assert.equal(r.status, 0, r.stderr);
  const bands = JSON.parse(r.stdout);
  const dark = bands.find((b) => b.ev <= -6);
  const mid = bands.find((b) => b.ev === 0);
  assert.ok(dark && dark.signedBias <= -0.45, JSON.stringify(bands));
  assert.ok(mid && Math.abs(mid.signedBias) < 1e-6, JSON.stringify(bands));
});

test("display guard reads the effective renderer state, and DoF / motion blur are covered", () => {
  const post = { bloom: { enabled: true }, depthOfField: { enabled: false }, motionBlur: { enabled: false } };
  assert.deepEqual(unsupportedDisplayEffects({ post, effective: { bloom: false, depthOfField: false, motionBlur: false } }), []);
  assert.deepEqual(unsupportedDisplayEffects({ post, effective: { bloom: true, depthOfField: false, motionBlur: false } }), ["bloom"]);
  assert.deepEqual(unsupportedDisplayEffects({ post: { ...post, depthOfField: { enabled: true } }, effective: { bloom: false, depthOfField: true, motionBlur: true } }), ["depth of field", "motion blur"]);
  assert.deepEqual(unsupportedDisplayEffects({ post }), ["bloom"], "pre-guard states fall back to the scene setting");
});

test("judge-tier T1: 1024 spp, undenoised, caustics on, Filter Glossy 0, and every option is in the identity", () => {
  assert.deepEqual({ ...T1_JUDGE }, { samples: 1024, sunSamples: 64, denoise: false, caustics: true, judge: true, filterGlossy: 0 });
  const base = t1Quality({ samples: 128, sunSamples: 32, maxBounces: 8, contactAoDistance: 1, seed: 0 });
  for (const change of [{ filterGlossy: 1 }, { judge: true }, { lobeBounces: { diffuse: 8 } }, { caustics: true }]) {
    assert.notDeepEqual(t1Quality({ samples: 128, sunSamples: 32, maxBounces: 8, contactAoDistance: 1, seed: 0, ...change }), base, JSON.stringify(change));
  }
});

test("timing self-proof: quantized ticks, missing evidence or a moving clock make a capture INVALID", () => {
  const clock = { before: { available: true, smMHz: 1500, memMHz: 5000 }, after: { available: true, smMHz: 1510, memMHz: 5000 } };
  const ok = { timestampResolution: { samples: 64, gcdNs: "1", quantized: false }, clock };
  assert.equal(timingInvalidReason(ok), null);
  assert.match(timingInvalidReason({ ...ok, timestampResolution: { samples: 64, gcdNs: "65536", quantized: true } }), /quantized/);
  assert.match(timingInvalidReason({ ...ok, timestampResolution: { samples: 64, gcdNs: "100000", quantized: false } }), /quantized/);
  assert.match(timingInvalidReason({ clock }), /no timestamp-resolution evidence/);
  assert.match(timingInvalidReason({ ...ok, clock: { before: clock.before, after: { available: true, smMHz: 1200, memMHz: 5000 } } }), /smMHz moved/);
  assert.match(clockInvalidReason({ before: { available: false, reason: "no nvidia-smi" }, after: clock.after }), /no GPU clock evidence/);
});

test("M2-F local & edge hard gates: union edge band catches engine-only stairs, parity.mjs and dynamic-t1.mjs enforce detail thresholds", (t) => {
  const p = auditPython();
  const r = spawnSync(p.exe, [join(ROOT, "tools/diagnostics/lib/local_metrics.py")], {
    encoding: "utf8",
    env: { ...process.env, PYTHONPATH: p.path, PYTHONIOENCODING: "utf-8" }
  });
  if (r.error?.code === "ENOENT") { t.skip("no audit Python"); return; }
  assert.equal(r.status, 0, r.stderr);
  const selfOut = JSON.parse(r.stdout.trim());
  assert.equal(selfOut.selfTest, "PASS");
  assert.ok(selfOut.unionEdgeFrac > selfOut.refCannyFrac * 5, "union edge band must capture smooth penumbra + engine stairs");

  // Static parity gate catches edgeBandP95 / flipP95 / worstRoiMean even when frame mean passes
  const parityThresholds = {
    jodMin: 9.6,
    flipMeanMax: 0.04,
    flipMedianMax: 0.04,
    flipBelow01Min: 0.93,
    flipP95Max: 0.1,
    worstRoiMeanMax: 0.09,
    edgeBandMeanMax: 0.06,
    edgeBandP95Max: 0.14,
    scorecardAllPass: false
  };
  const makePose = (localOver = {}, flipP95 = 0.08) => ({
    id: "white-local-soft",
    metrics: {
      displaySelfCheck: { pass: true },
      engine: {
        jod: 9.75,
        flipMean: 0.025,
        flipMedian: 0.02,
        flipP95,
        pixelsBelow0_1: 0.96,
        local: {
          flipP95,
          worstRoiMean: 0.06,
          edgeBand: { mean: 0.04, p95: 0.10 },
          ...localOver
        }
      }
    }
  });
  assert.equal(gate({ requested: ["white-local-soft"], poses: [makePose()] }, parityThresholds, null).status, "PASS");
  const badEdge = gate({ requested: ["white-local-soft"], poses: [makePose({ edgeBand: { mean: 0.05, p95: 0.24 } })] }, parityThresholds, null);
  assert.equal(badEdge.status, "FAIL");
  assert.equal(badEdge.poses[0].checks.edgeBandP95, "FAIL");
  const badRoi = gate({ requested: ["white-local-soft"], poses: [makePose({ worstRoiMean: 0.16 })] }, parityThresholds, null);
  assert.equal(badRoi.status, "FAIL");
  assert.equal(badRoi.poses[0].checks.worstRoiMean, "FAIL");

  // Dynamic hard gate catches worstFrameWorstRoiMean / worstFrameEdgeBandP95 / edgeJitterRms
  const dynThresholds = {
    flipMeanMax: 0.04,
    flipMedianMax: 0.04,
    flipBelow01Min: 0.93,
    flipP95Max: 0.12,
    worstFrameWorstRoiMeanMax: 0.11,
    worstFrameEdgeBandMeanMax: 0.075,
    worstFrameEdgeBandP95Max: 0.16,
    edgeJitterRmsMax: 0.025
  };
  const goodVideo = {
    flip: { mean: 0.028, median: 0.022, pixelsBelow0_1Mean: 0.96, flipP95Max: 0.09 },
    local: { flipP95Max: 0.09, worstFrameWorstRoiMean: 0.08, worstFrameEdgeBandMean: 0.05, worstFrameEdgeBandP95: 0.12 },
    edgeTemporalJitter: { edgeJitterRms: 0.012 }
  };
  const okDyn = evaluateDynamicGates(goodVideo, dynThresholds);
  assert.ok(Object.values(okDyn).every((v) => v === "PASS"), JSON.stringify(okDyn));
  const jitterFail = evaluateDynamicGates({ ...goodVideo, edgeTemporalJitter: { edgeJitterRms: 0.055 } }, dynThresholds);
  assert.equal(jitterFail.edgeJitterRms, "FAIL");
  const edgeFail = evaluateDynamicGates({ ...goodVideo, local: { ...goodVideo.local, worstFrameEdgeBandP95: 0.28 } }, dynThresholds);
  assert.equal(edgeFail.worstFrameEdgeBandP95, "FAIL");
});
