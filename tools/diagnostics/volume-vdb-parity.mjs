#!/usr/bin/env node
/**
 * Card I/M6 W-T1 OpenVDB Cycles Participating Media Parity Runner.
 *
 * 1. Acquires the repo-wide GPU lock (strictly serial GPU discipline).
 * 2. Runs Blender 5.3.1 `render_volume_vdb.py` to generate a lossless OpenVDB `.vdb` 3D density grid,
 *    verify `volume_bounces = 64` vs `128` zero-truncation (<= 1.0%), Beer-Lambert transmittance, and
 *    HG forward silver-lining ratio.
 * 3. Cross-checks EEngine's `evaluateOffAxisMediaSegmentCpu` exact 8-step segment optical transmittance
 *    directly against Cycles' OpenVDB measured transmittance (|T_eengine - T_cycles| <= 0.025).
 * 4. Writes receipt to `.local/validation/volume-vdb-parity-<timestamp>.json`.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { evaluateOffAxisMediaSegmentCpu } from "../../engine/.test-dist/shaders/atmosphere/height_fog.js";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const REPO_ROOT = resolve(__dirname, "..", "..");

async function main() {
  const manifest = JSON.parse(
    readFileSync(resolve(REPO_ROOT, ".local/tools/toolchain-manifest.json"), "utf8")
  );
  const blenderExe = manifest.blender?.exe;
  if (!blenderExe) {
    throw new Error("Blender executable missing from .local/tools/toolchain-manifest.json");
  }
  const ts = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  const outDir = resolve(REPO_ROOT, ".local/validation", `volume-vdb-parity-${ts}`);
  mkdirSync(outDir, { recursive: true });

  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "w-t1-openvdb", waitMs: 120_000 });
  try {
    const script = resolve(REPO_ROOT, "tools/diagnostics/oracles/t1-cycles/render_volume_vdb.py");
    execFileSync(
      blenderExe,
      ["--background", "--factory-startup", "--python", script, "--", "--out-dir", outDir, "--res", "96", "--samples", "64"],
      { cwd: REPO_ROOT, stdio: "inherit", timeout: 180_000 }
    );
  } finally {
    lock.release();
  }

  const cycles = JSON.parse(readFileSync(join(outDir, "volume-vdb-cycles-report.json"), "utf8"));
  // Evaluate EEngine's exact segment integrator over the identical 8 m heterogeneous slab at z = 2.0 m.
  const sigmaAtCam = cycles.grid.d0 * Math.exp(-cycles.grid.falloff * cycles.grid.camHeightM);
  const segs = Array.from({ length: 8 }, () => ({
    lengthM: 1.0,
    sigmaT: [sigmaAtCam, sigmaAtCam, sigmaAtCam],
    inscatter: [0, 0, 0]
  }));
  const eengineSeg = evaluateOffAxisMediaSegmentCpu(segs);
  const eengineTrans = eengineSeg.transmittance[1];
  const eengineVsCyclesTransErr = Math.abs(eengineTrans - cycles.transmittanceMeasured);

  const summary = {
    protocol: "eengine-card-i-m6-volume-vdb-parity-v1",
    outDir,
    cycles,
    eengine: {
      segmentTransmittance: eengineTrans,
      vsCyclesTransmittanceAbsErr: eengineVsCyclesTransErr
    },
    pass: Boolean(cycles.pass && eengineVsCyclesTransErr <= 0.025)
  };
  const receiptPath = resolve(REPO_ROOT, ".local/validation", `volume-vdb-parity-${ts}.json`);
  writeFileSync(receiptPath, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ receiptPath, pass: summary.pass, eengineVsCyclesTransErr, bounces64vs128RelDiff: cycles.bounces64vs128RelDiff, silverLiningRatio: cycles.silverLiningRatio }, null, 2));
  if (!summary.pass) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err?.stack ?? err);
  process.exitCode = 1;
});
