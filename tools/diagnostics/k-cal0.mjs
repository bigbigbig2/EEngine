#!/usr/bin/env node
// M0 K-CAL0 Hardware Roofline empirical calibration runner.
// Runs `k-cal0-stream` GPU oracle under serial GPU lock + nvidia-smi clock bracket, validates unquantized
// timestamps and stable clocks, and freezes `.local/validation/k-cal0-<gpu-id>.json` for roofline-ledger.mjs.
//   node tools/diagnostics/k-cal0.mjs [--gpu rtx-2060-super|gtx-1650-ti] [--out file.json]
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { REPO_ROOT } from "./browser/session.mjs";
import { clockInvalidReason, sampleGpuClocks } from "./lib/gpu-clock.mjs";
import { resolveGpuProfile } from "./lib/roofline-model.mjs";
import { exitCodeFor } from "./verdict.mjs";

function parseArgs(argv) {
  const o = { gpu: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--gpu") o.gpu = argv[++i];
    else if (argv[i] === "--out") o.out = resolve(argv[++i]);
    else throw new Error(`unknown option ${argv[i]}`);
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
    } catch {
      /* fallback */
    }
  }
  return "gtx-1650-ti";
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const profile = resolveGpuProfile(defaultGpuHint(args.gpu));
  const outPath = args.out ?? resolve(REPO_ROOT, ".local/validation", `k-cal0-${profile.id}.json`);
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "m0-k-cal0", waitMs: 120_000 });
  const clockSamples = [];
  let oracleReport;
  try {
    oracleReport = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [resolve(REPO_ROOT, "tools/gpu-oracle.mjs"), "k-cal0-stream", "--json"], {
        cwd: REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      let stderrBuf = "";
      const timer = setTimeout(() => {
        child.kill();
        rejectPromise(new Error("k-cal0-stream oracle timed out after 180s"));
      }, 180_000);
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stderr += text;
        stderrBuf += text;
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? "";
        for (const line of lines) {
          if (line.includes("oracle-progress k-cal0-clock-")) {
            clockSamples.push({ marker: line.trim(), ...sampleGpuClocks() });
          }
        }
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          rejectPromise(new Error(`k-cal0-stream oracle failed (exit ${code}): ${(stderr || stdout).slice(-1000)}`));
          return;
        }
        try {
          resolvePromise(JSON.parse(stdout));
        } catch (err) {
          rejectPromise(new Error(`failed to parse k-cal0-stream JSON: ${err.message}`));
        }
      });
    });
  } finally {
    lock.release();
  }

  const cal = oracleReport?.summary ?? oracleReport?.result ?? oracleReport;
  const clockBefore = clockSamples[0] ?? sampleGpuClocks();
  const clockAfter = clockSamples[clockSamples.length - 1] ?? sampleGpuClocks();
  const clockErr = clockInvalidReason({ before: clockBefore, after: clockAfter, samples: clockSamples });
  const bwRatio = cal.effectiveBandwidthGBps / profile.bandwidthGBps;
  const valid =
    !cal.quantized &&
    !clockErr &&
    typeof cal.effectiveBandwidthGBps === "number" &&
    cal.effectiveBandwidthGBps > 0 &&
    bwRatio >= 0.45 &&
    bwRatio <= 1.08;

  const status = valid ? "PASS" : "INVALID";
  const record = {
    protocol: "eengine-k-cal0-calibration-v1",
    status,
    verifiedAt: new Date().toISOString(),
    gpuId: profile.id,
    gpuName: clockBefore?.name ?? profile.name,
    theoreticalPeak: {
      bandwidthGBps: profile.bandwidthGBps,
      fp32Tflops: profile.fp32Tflops,
      xuGopsPs: profile.xuGopsPs
    },
    effectiveBandwidthGBps: cal.effectiveBandwidthGBps,
    bandwidthEfficiencyOfPeak: Number(bwRatio.toFixed(4)),
    effectiveFp32Tflops: cal.effectiveFp32Tflops,
    effectiveXuGopsPs: cal.effectiveXuGopsPs,
    quantized: cal.quantized,
    tickGcdNs: cal.tickGcdNs,
    clock: { before: clockBefore, after: clockAfter, samples: clockSamples, invalidReason: clockErr },
    kernels: {
      streamCopy: cal.streamCopy,
      streamTriad: cal.streamTriad,
      fp32Fma: cal.fp32Fma,
      pipeXu: cal.pipeXu
    }
  };

  mkdirSync(resolve(outPath, ".."), { recursive: true });
  writeFileSync(outPath, JSON.stringify(record, null, 2) + "\n", "utf8");
  console.log(
    JSON.stringify({
      stage: "done",
      status,
      gpuId: profile.id,
      effectiveBandwidthGBps: record.effectiveBandwidthGBps,
      theoreticalBandwidthGBps: profile.bandwidthGBps,
      bandwidthEfficiencyOfPeak: record.bandwidthEfficiencyOfPeak,
      effectiveFp32Tflops: record.effectiveFp32Tflops,
      effectiveXuGopsPs: record.effectiveXuGopsPs,
      out: outPath
    })
  );
  process.exitCode = exitCodeFor(status);
}

main().catch((err) => {
  console.error(err?.stack ?? err);
  process.exitCode = 3;
});
