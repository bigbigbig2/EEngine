#!/usr/bin/env node
/**
 * EEngine Layer 4 Offline WGSL -> Naga-WASM (SPIR-V) -> AMD RGA (gfx1100 RDNA3) ISA & Register Spill Audit.
 *
 * Compiles all core EEngine production compute shaders offline in seconds without requiring
 * AMD hardware, producing exact VGPR, SGPR, LDS, Scratch Memory (Register Spill), ISA size,
 * and ALU/TEX/VMEM instruction ratios.
 *
 * Hard Gate: ANY shader with SCRATCH_MEM > 0 || VGPR_SPILLS > 0 || SGPR_SPILLS > 0 is flagged FAIL.
 * Warning:   USED_VGPRs > 96 or USED_LDS_BYTES > 32768 (low wave occupancy).
 */
import "../../engine/tests/webgpu-test-globals.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { loadToolchainManifest, REPO_ROOT } from "./toolchain-paths.mjs";

function parseArgs(argv) {
  const opts = {
    outDir: path.join(REPO_ROOT, ".local", "validation", "audit-shader-isa"),
    asic: "gfx1100",
    filter: null
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") opts.outDir = path.resolve(argv[++i]);
    else if (a === "--asic") opts.asic = argv[++i];
    else if (a === "--filter") opts.filter = argv[++i].toLowerCase();
  }
  return opts;
}

async function loadNaga() {
  const manifest = loadToolchainManifest();
  const nagaDir = manifest.shaderIsa.nagaWasmDir;
  const idxUrl = pathToFileURL(path.join(nagaDir, "node_modules", "naga-wasm", "dist", "index.js")).href;
  const wasmPath = path.join(nagaDir, "node_modules", "naga-wasm", "dist", "wasm", "naga_bg.wasm");
  const mod = await import(idxUrl);
  const wasmBytes = fs.readFileSync(wasmPath);
  await mod.init({ module_or_path: wasmBytes });
  return mod;
}

async function importEngineModule(relPath) {
  const full = path.join(REPO_ROOT, "engine", ".test-dist", relPath);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing ${full}. Run 'npm --prefix engine run build:test' first.`);
  }
  return import(pathToFileURL(full).href);
}

/** Collect all key EEngine production compute shader WGSL sources with representative hot profiles. */
async function collectCoreShaders() {
  const shaders = [];
  const add = (name, category, wgsl, entryPoint = null) => {
    if (typeof wgsl === "string" && wgsl.includes("@compute")) {
      shaders.push({ name, category, wgsl, entryPoint });
    }
  };
  const safeAdd = async (name, category, fn) => {
    try {
      const code = await fn();
      add(name, category, code);
    } catch (err) {
      shaders.push({ name, category, wgsl: null, extractError: String(err?.message || err) });
    }
  };

  // 1. Deferred Lighting & ReSTIR DI / MegaLights (hottest full-screen lighting shaders!)
  const deferredMod = await importEngineModule("shaders/opaque_deferred_lighting.js");
  const nativeSurfaceMod = await importEngineModule("shaders/native/native_surface.js");
  const baseProfile = {
    physicalSun: true,
    sunShadows: true,
    localLights: true,
    localShadows: true,
    localContactShadows: false,
    bendSss: true,
    globalIllumination: true,
    reflections: "base-coat",
    ambientOcclusion: "scalar",
    ambientFill: true,
    clouds: false,
    hasCoat: true,
    hasTranslucency: true,
    vsmFilter: "stable-pcf"
  };

  await safeAdd("deferred_env_gi_full_f32", "lighting", () =>
    deferredMod.opaqueDeferredEnvGiWgsl(baseProfile, "", false)
  );
  await safeAdd("deferred_env_gi_full_f16", "lighting", () =>
    deferredMod.opaqueDeferredEnvGiWgsl(baseProfile, "", true)
  );
  await safeAdd("deferred_env_gi_dir_ao", "lighting", () =>
    deferredMod.opaqueDeferredEnvGiWgsl({ ...baseProfile, ambientOcclusion: "directional" }, "", false)
  );
  await safeAdd("deferred_local_direct", "lighting", () =>
    deferredMod.opaqueDeferredLocalLightWgsl(baseProfile)
  );
  await safeAdd("deferred_restir_modeA_vrs_classify", "lighting", () =>
    deferredMod.opaqueDeferredRestirModeAVrsClassifyWgsl(false)
  );
  await safeAdd("deferred_restir_modeA_full", "lighting", () =>
    deferredMod.opaqueDeferredRestirModeAWgsl({ ...baseProfile, restirMode: "modeA" })
  );
  await safeAdd("deferred_restir_modeA_coarse", "lighting", () =>
    deferredMod.opaqueDeferredRestirModeACoarseWgsl({ ...baseProfile, restirMode: "modeA" })
  );
  await safeAdd("deferred_restir_modeB_initial", "lighting", () =>
    deferredMod.opaqueDeferredRestirModeBInitialWgsl()
  );
  await safeAdd("deferred_restir_modeB_spatial", "lighting", () =>
    deferredMod.opaqueDeferredRestirModeBSpatialWgsl({ ...baseProfile, restirMode: "modeB" })
  );
  await safeAdd("deferred_megalights_denoise", "lighting", () =>
    deferredMod.opaqueDeferredMegaLightsDenoiseWgsl()
  );
  await safeAdd("deferred_sun_shadow_vsm_bendsss", "shadows", () =>
    deferredMod.opaqueDeferredSunShadowWgsl("stable-pcf", true)
  );
  await safeAdd("deferred_half_res_gi", "gi", () =>
    deferredMod.opaqueDeferredHalfResGiWgsl(nativeSurfaceMod.NATIVE_GI_DIFFUSE_WGSL, false)
  );

  // 2. Contact AO
  const aoMod = await importEngineModule("shaders/ao/contact_ao.js");
  await safeAdd("contact_ao_fast", "ao", () => aoMod.contactAoWgsl("fast"));
  await safeAdd("contact_ao_directional", "ao", () => aoMod.contactAoWgsl("directional"));
  await safeAdd("contact_ao_reference", "ao", () => aoMod.contactAoWgsl("reference"));

  // 3. SSSR Reflections
  const sssrInt = await importEngineModule("shaders/sssr/sssr_intersect.js");
  const sssrTmp = await importEngineModule("shaders/sssr/sssr_temporal.js");
  await safeAdd("sssr_classify", "reflections", () => sssrInt.reflClassifyWgsl(false));
  await safeAdd("sssr_trace_hiz", "reflections", () => sssrInt.reflTraceHizWgsl());
  await safeAdd("sssr_mirror_sdf_trace", "reflections", () => sssrInt.reflMirrorSdfTraceWgsl());
  await safeAdd("sssr_temporal", "reflections", () => sssrTmp.SSSR_TEMPORAL_WGSL);

  // 4. Temporal TAA / TSR & Seed & Radiometry
  const taaMod = await importEngineModule("render/temporal/NativeTaaRuntime.js");
  const seedMod = await importEngineModule("shaders/native/native_temporal_seed.js");
  const radMod = await importEngineModule("render/temporal/GpuRadiometryPass.js");
  await safeAdd("native_taa_1x", "temporal", () => taaMod.NATIVE_TAA_WGSL);
  await safeAdd("native_tsr_prepare", "temporal", () => taaMod.NATIVE_TSR_PREPARE_WGSL);
  await safeAdd("native_tsr_accumulate", "temporal", () => taaMod.NATIVE_TSR_ACCUMULATE_WGSL);
  await safeAdd("temporal_seed_classify", "temporal", () => seedMod.NATIVE_TEMPORAL_SEED_CLASSIFY_WGSL);
  await safeAdd("radiometry_histogram_reduce", "temporal", () => radMod.GPU_RADIOMETRY_WGSL);

  // 5. GI World SDF & Screen Probes
  const giSdf = await importEngineModule("shaders/gi/gi_world_sdf.js");
  await safeAdd("gi_world_sdf_compose", "gi", () => giSdf.giWorldSdfComposeWgsl());
  await safeAdd("gi_world_sdf_table_patch", "gi", () => giSdf.giWorldSdfTablePatchWgsl());

  // 6. VSM Shadows & BendSSS
  const vsmDemand = await importEngineModule("shaders/vsm/vsm_receiver_demand.js");
  const vsmAlloc = await importEngineModule("shaders/vsm/vsm_allocate_pages.js");
  const vsmAdmit = await importEngineModule("shaders/vsm/vsm_admission.js");
  const bendMod = await importEngineModule("shaders/foliage/bend_sss.js");
  await safeAdd("vsm_receiver_demand", "shadows", () => vsmDemand.VSM_RECEIVER_DEMAND_WGSL);
  await safeAdd("vsm_allocate_pages", "shadows", () => vsmAlloc.VSM_ALLOCATE_PAGES_WGSL);
  await safeAdd("vsm_admission", "shadows", () => vsmAdmit.VSM_ADMISSION_WGSL);
  await safeAdd("bend_sss_compute", "shadows", () => bendMod.bendSssComputeWgsl("r8unorm"));

  return shaders;
}

function parseRgaCsv(csvText) {
  const lines = csvText.trim().split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return null;
  const headers = lines[0].split(",").map((s) => s.trim());
  const values = lines[1].split(",").map((s) => s.trim());
  const row = {};
  for (let i = 0; i < headers.length; i++) {
    const num = Number(values[i]);
    row[headers[i]] = Number.isFinite(num) ? num : values[i];
  }
  return row;
}

function parseIsaHistogram(isaPath) {
  if (!fs.existsSync(isaPath)) return null;
  const text = fs.readFileSync(isaPath, "utf8");
  let aluValu = 0;
  let aluSalu = 0;
  let vmemImg = 0;
  let ldsDs = 0;
  let branches = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith(".") || line.endsWith(":")) continue;
    const op = line.split(/\s+/)[0] || "";
    if (op.startsWith("v_")) aluValu++;
    else if (op.startsWith("s_cbranch") || op.startsWith("s_branch")) branches++;
    else if (op.startsWith("s_")) aluSalu++;
    else if (op.startsWith("image_") || op.startsWith("buffer_") || op.startsWith("global_") || op.startsWith("flat_")) vmemImg++;
    else if (op.startsWith("ds_")) ldsDs++;
  }
  return {
    valuInstr: aluValu,
    saluInstr: aluSalu,
    vmemTexInstr: vmemImg,
    ldsInstr: ldsDs,
    branchInstr: branches,
    aluToMemRatio: Number(((aluValu + aluSalu) / Math.max(1, vmemImg)).toFixed(2))
  };
}

function extractComputeEntryPoints(wgsl) {
  const matches = [...wgsl.matchAll(/@compute[\s\S]*?fn\s+([A-Za-z0-9_]+)\s*\(/g)];
  return matches.map((m) => m[1]);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });
  const manifest = loadToolchainManifest();
  const rgaExe = manifest.shaderIsa.rgaExe;
  const naga = await loadNaga();

  // RGA must work in an ASCII-clean temp directory (Windows non-ASCII path safety!)
  const tmpDir = path.join(os.tmpdir(), `eengine-rga-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const allShaders = await collectCoreShaders();
  const targets = opts.filter
    ? allShaders.filter((s) => s.name.toLowerCase().includes(opts.filter) || s.category.includes(opts.filter))
    : allShaders;

  const results = [];
  try {
    for (const item of targets) {
      if (!item.wgsl) {
        results.push({
          name: item.name,
          category: item.category,
          status: "EXTRACT_ERROR",
          error: item.extractError
        });
        continue;
      }

      // 1. Parse & validate WGSL -> SPIR-V via naga-wasm
      let spvBytes;
      const wgslLines = item.wgsl.split(/\r?\n/).length;
      const portabilityNotes = [];
      let prepWgsl = item.wgsl;
      // Materialize pipeline-overridable constants (`override x: T = v;`) as `const` for offline SPIR-V lowering.
      if (/\boverride\s+[A-Za-z0-9_]+/.test(prepWgsl)) {
        prepWgsl = prepWgsl.replace(
          /^(\s*)(?:@id\([^)]*\)\s*)?override\s+([A-Za-z0-9_]+\s*(?::[^=;]+)?=\s*[^;]+;)/gm,
          "$1const $2"
        );
      }
      // Note uniform_buffer_standard_layout usage on work_args so we can still measure exact VGPR/Spill.
      if (/var<uniform>\s+work_args\s*:/.test(prepWgsl)) {
        portabilityNotes.push("UNIFORM_STD_LAYOUT(work_args)");
        prepWgsl = prepWgsl.replace(/var<uniform>\s+work_args\s*:/g, "var<storage, read> work_args:");
      }
      try {
        const mod = naga.parseWgsl(prepWgsl);
        const info = naga.validate(mod);
        spvBytes = naga.writeSpirv(mod, info);
      } catch (err) {
        results.push({
          name: item.name,
          category: item.category,
          wgslLines,
          status: "NAGA_ERROR",
          error: String(err?.formatted || err?.message || err).slice(0, 600)
        });
        continue;
      }

      const spvPath = path.join(tmpDir, `${item.name}.spv`);
      const csvBase = path.join(tmpDir, `${item.name}.csv`);
      const isaBase = path.join(tmpDir, `${item.name}.isa`);
      fs.writeFileSync(spvPath, spvBytes);

      const entryPoints = extractComputeEntryPoints(item.wgsl);
      const entry = entryPoints[0] || "main";

      // 2. Run AMD RGA offline compiler for target ASIC (default gfx1100 RDNA3)
      const rgaArgs = [
        "-s", "vk-spv-offline",
        "-c", opts.asic,
        "--comp", spvPath,
        "--cs-entry", entry,
        "-a", csvBase,
        "--isa", isaBase
      ];
      const run = spawnSync(rgaExe, rgaArgs, { encoding: "utf8", timeout: 60_000 });
      const csvFiles = fs
        .readdirSync(tmpDir)
        .filter((f) => f.includes(item.name) && f.endsWith(".csv"));
      const isaFiles = fs
        .readdirSync(tmpDir)
        .filter((f) => f.includes(item.name) && f.endsWith(".isa"));

      if (run.status !== 0 || csvFiles.length === 0) {
        results.push({
          name: item.name,
          category: item.category,
          entry,
          wgslLines,
          spvBytes: spvBytes.byteLength,
          status: "RGA_ERROR",
          error: `${run.stdout || ""}\n${run.stderr || ""}`.trim().slice(0, 600)
        });
        continue;
      }

      const stats = parseRgaCsv(fs.readFileSync(path.join(tmpDir, csvFiles[0]), "utf8"));
      const isaHist = isaFiles.length > 0 ? parseIsaHistogram(path.join(tmpDir, isaFiles[0])) : null;

      const vgprs = Number(stats?.USED_VGPRs ?? 0);
      const vgprSpills = Number(stats?.VGPR_SPILLS ?? 0);
      const sgprs = Number(stats?.USED_SGPRs ?? 0);
      const sgprSpills = Number(stats?.SGPR_SPILLS ?? 0);
      const ldsBytes = Number(stats?.USED_LDS_BYTES ?? 0);
      const scratchMem = Number(stats?.SCRATCH_MEM ?? 0);
      const isaSize = Number(stats?.ISA_SIZE ?? 0);

      let status = "PASS";
      const flags = [];
      if (scratchMem > 0 || vgprSpills > 0 || sgprSpills > 0) {
        status = "FAIL";
        flags.push(`REGISTER_SPILL(scratch=${scratchMem}B, vgprSpills=${vgprSpills}, sgprSpills=${sgprSpills})`);
      } else if (vgprs > 96) {
        status = "WARN";
        flags.push(`HIGH_VGPR(${vgprs}/256)`);
      }
      if (ldsBytes > 32768) {
        if (status === "PASS") status = "WARN";
        flags.push(`HIGH_LDS(${ldsBytes}B)`);
      }

      // Clean per-shader temp outputs
      for (const f of [...csvFiles, ...isaFiles]) {
        fs.rmSync(path.join(tmpDir, f), { force: true });
      }
      fs.rmSync(spvPath, { force: true });

      results.push({
        name: item.name,
        category: item.category,
        entry,
        wgslLines,
        spvBytes: spvBytes.byteLength,
        asic: opts.asic,
        status,
        flags,
        vgprs,
        vgprSpills,
        sgprs,
        sgprSpills,
        ldsBytes,
        scratchMemBytes: scratchMem,
        isaSizeBytes: isaSize,
        isaHistogram: isaHist
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Sort worst first: FAIL (spills) -> WARN (high VGPR) -> PASS, descending by scratch then VGPR
  const rankOrder = { FAIL: 0, WARN: 1, RGA_ERROR: 2, NAGA_ERROR: 3, EXTRACT_ERROR: 4, PASS: 5 };
  results.sort((a, b) => {
    const r = (rankOrder[a.status] ?? 9) - (rankOrder[b.status] ?? 9);
    if (r !== 0) return r;
    if ((b.scratchMemBytes ?? 0) !== (a.scratchMemBytes ?? 0)) {
      return (b.scratchMemBytes ?? 0) - (a.scratchMemBytes ?? 0);
    }
    return (b.vgprs ?? 0) - (a.vgprs ?? 0);
  });

  const summary = {
    asic: opts.asic,
    nagaVersion: naga.nagaVersion,
    rgaVersion: manifest.shaderIsa.rgaVersion,
    totalAudited: results.length,
    passCount: results.filter((r) => r.status === "PASS").length,
    warnCount: results.filter((r) => r.status === "WARN").length,
    failSpillCount: results.filter((r) => r.status === "FAIL").length,
    errorCount: results.filter((r) => r.status.endsWith("_ERROR")).length,
    maxVgprs: Math.max(0, ...results.map((r) => r.vgprs ?? 0)),
    spillingShaders: results.filter((r) => r.status === "FAIL").map((r) => ({
      name: r.name,
      vgprs: r.vgprs,
      scratchMemBytes: r.scratchMemBytes,
      vgprSpills: r.vgprSpills,
      sgprSpills: r.sgprSpills
    })),
    highVgprShaders: results.filter((r) => (r.vgprs ?? 0) > 96).map((r) => ({
      name: r.name,
      vgprs: r.vgprs,
      sgprs: r.sgprs,
      ldsBytes: r.ldsBytes,
      scratchMemBytes: r.scratchMemBytes
    })),
    shaders: results
  };

  const outPath = path.join(opts.outDir, "shader-isa-report.json");
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({
    reportPath: outPath,
    totalAudited: summary.totalAudited,
    passCount: summary.passCount,
    warnCount: summary.warnCount,
    failSpillCount: summary.failSpillCount,
    errorCount: summary.errorCount,
    maxVgprs: summary.maxVgprs,
    spillingShaders: summary.spillingShaders,
    highVgprShaders: summary.highVgprShaders
  }, null, 2));
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
