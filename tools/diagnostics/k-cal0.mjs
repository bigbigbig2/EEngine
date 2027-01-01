#!/usr/bin/env node
// M0 K-CAL0 Hardware Roofline empirical calibration runner.
// Runs `k-cal0-stream` GPU oracle under serial GPU lock + nvidia-smi clock bracket, validates unquantized
// timestamps and stable clocks, and freezes `.local/validation/k-cal0-<gpu-id>.json` for optional actual hardware calibration.
//   node tools/diagnostics/k-cal0.mjs [--out file.json]
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { REPO_ROOT } from "./browser/session.mjs";
import { clockInvalidReason, sampleGpuClocks } from "./lib/gpu-clock.mjs";
import { CALIBRATION_PROTOCOL, deviceKey, validCalibration } from "./lib/device-calibration.mjs";
import { exitCodeFor } from "./verdict.mjs";

function parseArgs(argv) {
  const o = { out: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") o.out = resolve(argv[++i]);
    else throw new Error(`unknown option ${argv[i]}`);
  }
  return o;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "m0-k-cal0", waitMs: 5_000 });
  const clockSamples = [];
  let oracleReport;
  try {
    oracleReport = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [resolve(REPO_ROOT, "tools/gpu-oracle.mjs"), "k-cal0-stream", "--json", "--timeout", "60000"], {
        cwd: REPO_ROOT,
        env: { ...process.env, EENGINE_PARENT_GPU_LOCK_TOKEN: lock.token },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      let stderrBuf = "";
      const timer = setTimeout(() => {
        child.kill();
        rejectPromise(new Error("k-cal0-stream oracle timed out after 100s"));
      }, 100_000);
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
  const key = deviceKey({ adapter: oracleReport.adapter, chromeVersion: oracleReport.chrome?.version,
    driverVersion: clockBefore.driverVersion, timestampQuery: oracleReport.device?.features?.includes("timestamp-query") });
  const record = {
    protocol: CALIBRATION_PROTOCOL,
    status: "PASS",
    verifiedAt: new Date().toISOString(),
    deviceKey: key,
    adapter: oracleReport.adapter,
    device: oracleReport.device,
    chromeVersion: oracleReport.chrome?.version,
    oracleSha256: oracleReport.oracleSha256,
    answers: cal.answers,
    effectiveBandwidthGBps: cal.effectiveBandwidthGBps,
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

  const valid = oracleReport.status === "passed" && cal.protocol === "eengine-k-cal0-stream-v2" &&
    !clockErr && clockSamples.length >= 2 && validCalibration(record, key);
  const status = valid ? "PASS" : "INVALID";
  record.status = status;
  const outPath = args.out ?? resolve(REPO_ROOT, ".local/validation", "k-cal0-" + (valid ? key : "invalid") + ".json");
  mkdirSync(resolve(outPath, ".."), { recursive: true });
  writeFileSync(outPath, JSON.stringify(record, null, 2) + "\n", "utf8");
  console.log(
    JSON.stringify({
      stage: "done",
      status,
      deviceKey: key,
      clockErr,
      answers: record.answers,
      effectiveBandwidthGBps: record.effectiveBandwidthGBps,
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
