// Self-calibration & negative-control tests for the USGRF Ruler-v2 verification upgrades:
// 1. Roofline: ContactAO half-res default floor (4x deflation fix), non-inflated GI/screen probes fused 13-stage floor,
//    expanded rules for ReSTIR DI / Cloud / CloudIBL / FogView / VSM / GI/rough specular / GI/LBVH,
//    and `minModeledTimeCoverage` anti-exemption check + `HybridReflectionsRuntime` P4 zero-when-off alias.
// 2. T1 Cycles multi-seed linear `.f32` ensemble (`combineT1SeedEnsemble`) unbiased variance 1/K averaging & rejection
//    of duplicate seeds, duplicate cache dirs, mismatched camera/settings, or non-finite pixels.
// 3. Parity gate (`parity.mjs`): `flipMedian`, `--require-judge` (`128 spp + OIDN` block), `worstRoiMeanMax`,
//    and `hdrFlipMeanMax` negative controls.
// 4. Closed-cavity multi-bounce T3 white-furnace detector (`detectClosedCavityFurnace`) across roughness cohorts.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  GPU_PROFILES,
  buildViewportContext,
  computeScopeRoofline,
  evaluateSteadyRoofline,
  evaluateZeroWhenOff
} from "../diagnostics/lib/roofline-model.mjs";
import { combineT1SeedEnsemble } from "../diagnostics/oracles/t1-cycles/index.mjs";
import { parseComparisonArgs } from "../diagnostics/compare-renderers.mjs";
import { gate, parseParityArgs } from "../diagnostics/parity.mjs";
import { PHENOMENA_KEYS } from "../diagnostics/lib/phenomena.mjs";
import { detectClosedCavityFurnace } from "../diagnostics/detectors/furnace.mjs";
import { selectCases } from "../diagnostics/gate.mjs";

const ROOT = resolve(import.meta.dirname, "../..");

test("Ruler-v2 Roofline: ContactAO defaults to half-res quarterPixels (0.054 ms) and GI/screen probes fused exposes 3.48 ms debt", () => {
  const gpu = GPU_PROFILES["gtx-1650-ti"];
  const ctxHalf = buildViewportContext({ outputWidth: 1920, outputHeight: 1080, renderScale: 1.0 });
  const ctxFull = buildViewportContext({ outputWidth: 1920, outputHeight: 1080, renderScale: 1.0, contactAoHalfRes: false });

  const aoHalf = computeScopeRoofline({ owner: "ContactAoPass", name: "ContactAO/horizon & LDS bilateral", p50Ms: 0.48 }, gpu, ctxHalf);
  const aoFull = computeScopeRoofline({ owner: "ContactAoPass", name: "ContactAO/horizon & LDS bilateral", p50Ms: 0.48 }, gpu, ctxFull);
  assert.equal(aoHalf.unit, "quarter-px");
  assert.equal(aoFull.unit, "internal-px");
  assert.ok(Math.abs(aoFull.tFloorMs / aoHalf.tFloorMs - 4.0) < 0.01, "full-res AO floor is 4x half-res floor");
  assert.ok(aoHalf.tFloorMs < 0.06, `1080p half-res ContactAO floor (${aoHalf.tFloorMs} ms) is ~0.054 ms, not 0.216 ms`);

  // With realistic per-probe placement/project/reproject and 50% Hi-Z miss rate, A3's 3.48 ms screen-probe span is flagged as roofline-debt (< 15% eta).
  const fused = computeScopeRoofline({ owner: "GI", name: "GI/screen probes fused", p50Ms: 3.48 }, gpu, ctxHalf);
  assert.equal(fused.modeled, true);
  assert.ok(fused.tFloorMs < 0.40, `non-inflated 13-stage floor (${fused.tFloorMs} ms) is below 0.40 ms`);
  assert.equal(fused.status, "roofline-debt", "3.48 ms fused screen probes can no longer hide behind an inflated 0.54 ms floor");
});

test("Ruler-v2 Roofline: ReSTIR DI, Cloud/CloudIBL, FogView, VSM, GI/rough specular, GI/LBVH and minModeledTimeCoverage are modeled", () => {
  const gpu = GPU_PROFILES["gtx-1650-ti"];
  const ctx = buildViewportContext({ outputWidth: 1920, outputHeight: 1080, renderScale: 0.67 });
  const mustModel = [
    ["OpaqueDeferredLightingPass", "Opaque deferred/ReSTIR DI initial & temporal"],
    ["OpaqueDeferredLightingPass", "Opaque deferred/ReSTIR DI spatial & shade"],
    ["OpaqueDeferredLightingPass", "Opaque deferred/ReSTIR DI ReBLUR-lite denoise"],
    ["GI", "GI/rough specular"],
    ["GI", "GI/LBVH build & refit"],
    ["Cloud", "Cloud/solar BSM"],
    ["Cloud", "Cloud/view integration"],
    ["Cloud", "Cloud/temporal resolve"],
    ["CloudIBL", "CloudIBL/capture"],
    ["CloudIBL", "CloudIBL/GGX"],
    ["FogView", "FogView/inject & scatter"],
    ["FogView", "FogView/integrate"],
    ["Fog", "Camera joint transmission prefix"],
    ["LightShaftsPass", "LightShafts/occlusion"],
    ["VsmAtlasRasterPass", "VsmAtlasRasterPass/addToGraph/render-1"],
    ["VsmReceiverDemandPass", "VsmReceiverDemandPass/addToGraph/compute-1"],
    ["LocalVsmPass", "LocalVSM/raster"],
    ["HybridReflectionsRuntime", "HybridReflectionsRuntime/Refl/Trace"],
    ["HybridReflectionsRuntime", "HybridReflectionsRuntime/Refl/Denoise"]
  ];
  for (const [owner, name] of mustModel) {
    const res = computeScopeRoofline({ owner, name, p50Ms: 0.3 }, gpu, ctx);
    assert.equal(res.modeled, true, `${owner}/${name} must be modeled`);
    assert.ok(res.tFloorMs > 0, `${owner}/${name} floor > 0`);
  }

  const envClear = computeScopeRoofline({ owner: "Cloud", name: "Environment/empty input clear", p50Ms: 0.2 }, gpu, ctx);
  const envResolve = computeScopeRoofline({ owner: "EnvironmentResolvePass", name: "EnvironmentResolvePass/addToGraph/compute-1", p50Ms: 0.2 }, gpu, ctx);
  assert.equal(envClear.readMiB, 0, "Scope 264 loadOp:clear pass performs zero reads and must not inherit EnvironmentResolvePass floor");
  assert.ok(envClear.tFloorMs < envResolve.tFloorMs * 0.5, "empty input clear floor is < 50% of full EnvironmentResolvePass floor");
  const bend = computeScopeRoofline({ owner: "BendScreenSpaceShadowsPass", name: "Foliage/bend screen-space shadows", p50Ms: 0.15 }, gpu, ctx);
  assert.equal(bend.modeled, true);

  // Anti-exemption check: an unmodeled 5.0 ms hotspot fails when minModeledTimeCoverage = 0.85 is enforced.
  const capture = {
    hasTimestampQuery: true,
    timestampResolution: { samples: 64, gcdNs: "32", quantized: false },
    clock: { before: { available: true, smMHz: 1860, memMHz: 6000 }, after: { available: true, smMHz: 1860, memMHz: 6000 } },
    gpuCommandMs: { p50: 5.5, p95: 5.7, p99: 5.8, max: 6.0 },
    gpuProductionUnionMs: { p50: 5.4 },
    gpuUnattributedMs: { p50: 0.1 },
    allScopes: [
      { owner: "SurfacePresentPass", name: "SurfacePresentPass/addToGraph/render-1", p50Ms: 0.35 },
      { owner: "CustomPass", name: "CustomPass/unmodeled-heavy-work", p50Ms: 5.05 }
    ]
  };
  const gated = evaluateSteadyRoofline({
    capture,
    gpuProfile: "gtx-1650-ti",
    thresholds: { minModeledTimeCoverage: 0.85 }
  });
  assert.equal(gated.status, "FAIL");
  assert.equal(gated.checks.modeledCoverageMet, false);
  assert.ok(gated.frame.modeledTimeCoverage < 0.10);

  // HybridReflectionsRuntime alias is caught by P4 zero-when-off under both `sssr` and `reflections`.
  const leakyFg = {
    available: true,
    passes: [{ name: "HybridReflectionsRuntime/Refl/Trace", owner: "HybridReflectionsRuntime", culled: false }]
  };
  const leakyMem = { topOwners: [{ owner: "HybridReflectionsRuntime", bytes: 8388608 }] };
  assert.equal(evaluateZeroWhenOff({ feature: "sssr", frameGraph: leakyFg, memoryAudit: leakyMem }).status, "FAIL");
  assert.equal(evaluateZeroWhenOff({ feature: "reflections", frameGraph: leakyFg, memoryAudit: leakyMem }).status, "FAIL");
});

test("Ruler-v2 T1 multi-seed ensemble: unbiased linear average scales variance by 1/K and rejects duplicate seeds or mismatched identity", () => {
  const root = mkdtempSync(join(tmpdir(), "ee-t1-ens-"));
  const writeSeedDir = (tag, seed, rgbValues, { samples = 1024, view = 0 } = {}) => {
    const dir = join(root, tag);
    mkdirSync(dir, { recursive: true });
    const file = "main.combined.f32";
    const posFile = "main.position.f32";
    const bytes = Buffer.from(new Float32Array(rgbValues).buffer);
    const posBytes = Buffer.from(new Float32Array([1, 2, 3, 4, 5, 6]).buffer);
    const meta = {
      width: 2,
      height: 1,
      samples,
      seed,
      tier: "judge",
      blenderVersion: "5.3.0",
      settings: { seed, samples, judge: true, denoise: false, filterGlossy: 0, caustics: true },
      planes: {
        main: {
          combined: { file, components: 3 },
          position: { file: posFile, components: 3 }
        },
        sun: {}
      },
      outputs: {
        [file]: { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
        [posFile]: { bytes: posBytes.length, sha256: createHash("sha256").update(posBytes).digest("hex") }
      }
    };
    writeFileSync(join(dir, "scene.json"), JSON.stringify({ camera: { width: 2, height: 1, viewMatrix: [view] } }));
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
    writeFileSync(join(dir, file), bytes);
    writeFileSync(join(dir, posFile), posBytes);
    return dir;
  };

  try {
    const d0 = writeSeedDir("s0", 0, [1.0, 2.0, 3.0, 10.0, 0.0, 2.0]);
    const d1 = writeSeedDir("s1", 1, [3.0, 2.0, 1.0, 2.0, 4.0, 2.0]);
    const d2 = writeSeedDir("s2", 2, [1.2, 2.0, 2.8, 9.0, 0.5, 2.0]);
    const d3 = writeSeedDir("s3", 3, [2.8, 2.0, 1.2, 3.0, 3.5, 2.0]);

    const ens = combineT1SeedEnsemble([d0, d1, d2, d3], { blender: "5.3.0" });
    assert.equal(ens.status, "VALID");
    assert.equal(ens.seedCount, 4);
    assert.equal(ens.effectiveSamples, 4096);
    assert.deepEqual([...ens.main.combined].map((x) => +x.toFixed(4)), [2.0, 2.0, 2.0, 6.0, 2.0, 2.0]);
    assert.equal(ens.splitHalfRelMad[0], 0, "symmetric first-half vs second-half pair cancels to 0 MAD");

    // Negative controls: < 2 runs, duplicate dir, duplicate seed, mismatched samples, mismatched camera, NaN pixel
    assert.equal(combineT1SeedEnsemble([d0]).status, "INVALID");
    assert.equal(combineT1SeedEnsemble([d0, d0]).status, "INVALID");
    const dupSeed = writeSeedDir("s0_dup", 0, [1, 1, 1, 1, 1, 1]);
    assert.equal(combineT1SeedEnsemble([d0, dupSeed]).status, "INVALID");
    const wrongSpp = writeSeedDir("s_128", 4, [1, 1, 1, 1, 1, 1], { samples: 128 });
    assert.equal(combineT1SeedEnsemble([d0, wrongSpp]).status, "INVALID");
    const wrongCam = writeSeedDir("s_cam", 5, [1, 1, 1, 1, 1, 1], { view: 9 });
    assert.equal(combineT1SeedEnsemble([d0, wrongCam]).status, "INVALID");
    const nanSeed = writeSeedDir("s_nan", 6, [NaN, 1, 1, 1, 1, 1]);
    assert.equal(combineT1SeedEnsemble([d0, nanSeed]).status, "INVALID");

    // CLI argument checks for --seed-count and --require-judge
    const cmpArgs = parseComparisonArgs(["--reference", "--seed", "2", "--seed-count", "8"]);
    assert.equal(cmpArgs.seed, 2);
    assert.equal(cmpArgs.seedCount, 8);
    assert.throws(() => parseComparisonArgs(["--seed-count", "0"]), /seed-count/);
    const parArgs = parseParityArgs(["--require-judge", "--seed-count", "8"]);
    assert.equal(parArgs.requireJudge, true);
    assert.equal(parArgs.reference, true);
    assert.equal(parArgs.seedCount, 8);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Ruler-v2 parity gate: enforces flipMedian, --require-judge (blocks 128 spp + OIDN), worstRoiMeanMax and hdrFlipMeanMax", () => {
  const fullCard = () => Object.fromEntries(PHENOMENA_KEYS.map((k) => [k, { s: "到位" }]));
  const cards = { hall: fullCard() };
  const baseParity = { jodMin: 9.5, flipMeanMax: 0.05, flipMedianMax: 0.05, flipBelow01Min: 0.9, scorecardAllPass: true };
  const makePose = (
    engineOver = {},
    cyclesOptions = { judge: true, denoise: false, caustics: true, filterGlossy: 0, samples: 1024, sunSamples: 64 }
  ) => ({
    id: "hall",
    cycles: { options: cyclesOptions },
    metrics: {
      displaySelfCheck: { pass: true },
      engine: {
        jod: 9.72,
        flipMean: 0.038,
        flipMedian: 0.029,
        pixelsBelow0_1: 0.94,
        local: { worstRoiMean: 0.14 },
        hdr: { hdrFlipMean: 0.08 },
        ...engineOver
      }
    }
  });

  assert.equal(gate({ requested: ["hall"], poses: [makePose()] }, baseParity, cards, { requireJudge: true }).status, "PASS");

  // flipMedian > 0.05 independently fails even if flipMean <= 0.05
  assert.equal(gate({ requested: ["hall"], poses: [makePose({ flipMedian: 0.058 })] }, baseParity, cards).status, "FAIL");

  // 128 spp + OIDN iterative tier AND decomposition overrides (--no-caustics / filterGlossy / truncated bounces)
  // are all blocked as INVALID when requireJudge is active
  const iterativePose = makePose({}, { judge: false, denoise: true, samples: 128 });
  const blocked = gate({ requested: ["hall"], poses: [iterativePose] }, baseParity, cards, { requireJudge: true });
  assert.equal(blocked.status, "INVALID");
  assert.equal(blocked.poses[0].checks.referenceTier, "INVALID");

  for (const badOpts of [
    { judge: true, denoise: false, caustics: false, filterGlossy: 0, samples: 1024, sunSamples: 64 },
    { judge: true, denoise: false, caustics: true, filterGlossy: 1, samples: 1024, sunSamples: 64 },
    { judge: true, denoise: false, caustics: true, filterGlossy: 0, samples: 256, sunSamples: 64 },
    { judge: true, denoise: false, caustics: true, filterGlossy: 0, samples: 1024, sunSamples: 64, maxBounces: 2 },
    { judge: true, denoise: false, caustics: true, filterGlossy: 0, samples: 1024, sunSamples: 64, lobeBounces: { diffuse: 1 } }
  ]) {
    const decomp = gate({ requested: ["hall"], poses: [makePose({}, badOpts)] }, baseParity, cards, { requireJudge: true });
    assert.equal(decomp.status, "INVALID", `decomposition options ${JSON.stringify(badOpts)} must be INVALID under --require-judge`);
    assert.equal(decomp.poses[0].checks.referenceTier, "INVALID");
  }

  // Optional local worst-ROI and HDR-FLIP hard gates trigger FAIL when exceeded
  const strictLocal = { ...baseParity, worstRoiMeanMax: 0.12 };
  assert.equal(gate({ requested: ["hall"], poses: [makePose()] }, strictLocal, cards).status, "FAIL");
  const strictHdr = { ...baseParity, hdrFlipMeanMax: 0.06 };
  assert.equal(gate({ requested: ["hall"], poses: [makePose()] }, strictHdr, cards).status, "FAIL");
});

test("Ruler-v2 closed-cavity T3 white-furnace detector: catches energy gain, AO double-occlusion loss and glossy handoff seams", () => {
  const width = 12;
  const height = 10;
  const n = width * height;
  const roughness = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    roughness[i] = i < 40 ? 0.08 : i < 80 ? 0.28 : 0.72;
  }

  // Exact conservation across mirror / glossy / rough -> PASS
  const cleanHdr = new Float32Array(n * 3).fill(2.5);
  const ok = detectClosedCavityFurnace({ width, height, hdr: cleanHdr, roughness, expectedRadiance: 2.5 });
  assert.equal(ok.status, "PASS");
  assert.equal(ok.metrics.signedRelBias, 0);
  assert.equal(ok.metrics.maxRoughnessSeamStepRel, 0);

  // Inject +8% energy gain in glossy cohort (`r = 0.28` GI + SSSR double-counting) -> FAIL
  const seamHdr = Float32Array.from(cleanHdr);
  for (let i = 40; i < 80; i++) {
    seamHdr[i * 3] = 2.72;
    seamHdr[i * 3 + 1] = 2.72;
    seamHdr[i * 3 + 2] = 2.72;
  }
  const seam = detectClosedCavityFurnace({ width, height, hdr: seamHdr, roughness, expectedRadiance: 2.5 });
  assert.equal(seam.status, "FAIL");
  assert.ok(seam.metrics.maxRoughnessSeamStepRel > 0.08);
  assert.ok(seam.metrics.maxEnergyGainRel > 0.08);

  // Inject -12% AO * GI double-occlusion darkening -> FAIL
  const darkHdr = new Float32Array(n * 3).fill(2.5 * 0.88);
  const dark = detectClosedCavityFurnace({ width, height, hdr: darkHdr, roughness, expectedRadiance: 2.5 });
  assert.equal(dark.status, "FAIL");
  assert.ok(dark.metrics.maxEnergyLossRel >= 0.119);
});

test("Ruler-v2 source-map: environment/weather shaders select pg-lighting-parity alongside white-furnace and gi-lab", () => {
  const map = JSON.parse(readFileSync(resolve(ROOT, "tools/diagnostics/source-map.json"), "utf8"));
  for (const file of [
    "engine/src/shaders/clouds.ts",
    "engine/src/shaders/atmosphere/volumetric_fog.ts",
    "engine/src/shaders/native/native_surface_weather.ts"
  ]) {
    const sel = selectCases([file], map);
    const ids = sel.cases.map((c) => c.id).sort();
    assert.deepEqual(ids, ["pg-lighting-parity", "pg-seed-gi-lab", "pg-t3-white-furnace"], file);
  }
});
