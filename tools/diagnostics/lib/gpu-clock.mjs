// GPU clock evidence for timing captures (refactoring plan V2 §2.9 R0-5 / Q17). nvidia-smi clock locking is documented
// for discrete GPUs only; probeGpuClockLock tests -lgc/-lmc support explicitly and resets immediately if supported,
// while every capture segment is bracketed by clock samples. Multi-segment legs validate the full sample series so
// matching start/end clocks can never hide an intra-leg frequency excursion (> maxDeviationPct -> INVALID).
import { spawnSync } from "node:child_process";

export const CLOCK_MAX_DEVIATION_PCT = 2;

export function sampleGpuClocks({ exe = "nvidia-smi", run = spawnSync } = {}) {
  const r = run(
    exe,
    ["--query-gpu=name,driver_version,clocks.sm,clocks.mem,clocks.max.sm,clocks_throttle_reasons.active", "--format=csv,noheader,nounits"],
    { encoding: "utf8", timeout: 10_000 }
  );
  if (r.error || r.status !== 0) {
    return { available: false, reason: String(r.error?.message ?? r.stderr ?? `exit ${r.status}`).trim() };
  }
  const cols = r.stdout.split(/\r?\n/)[0].split(",").map((s) => s.trim());
  const [name, driverVersion, sm, mem, maxSm, throttle] =
    cols.length >= 6 ? cols : [cols[0], null, cols[1], cols[2], cols[3], cols[4]];
  return {
    available: true,
    name,
    driverVersion: driverVersion || null,
    smMHz: Number(sm),
    memMHz: Number(mem),
    maxSmMHz: Number(maxSm),
    throttle,
    at: Date.now()
  };
}

function cleanReason(res) {
  return String(res?.error?.message || res?.stderr || res?.stdout || `exit ${res?.status ?? "?"}`)
    .trim()
    .split(/\r?\n/)[0]
    .slice(0, 240);
}

/**
 * Probe whether `nvidia-smi -lgc` / `-lmc` is supported and permitted on this GPU/host (plan V2 §2.9 R0-5).
 * Always resets (`-rgc` / `-rmc`) immediately if a lock command succeeds so host power policy is never left altered.
 */
export function probeGpuClockLock({ exe = "nvidia-smi", run = spawnSync, sample = null } = {}) {
  const base = sample ?? sampleGpuClocks({ exe, run });
  if (!base?.available || !(base.smMHz > 0) || !(base.memMHz > 0)) {
    return {
      attempted: false,
      supported: false,
      smLockSupported: false,
      memLockSupported: false,
      policy: "unavailable",
      reason: base?.reason ?? "GPU clock sample unavailable"
    };
  }
  const sm = Math.round(base.smMHz);
  const mem = Math.round(base.memMHz);
  const lgc = run(exe, ["-lgc", `${sm},${sm}`], { encoding: "utf8", timeout: 10_000 });
  const smOk = !lgc.error && lgc.status === 0;
  if (smOk) {
    run(exe, ["-rgc"], { encoding: "utf8", timeout: 10_000 });
  }

  const lmc = run(exe, ["-lmc", `${mem},${mem}`], { encoding: "utf8", timeout: 10_000 });
  const memOk = !lmc.error && lmc.status === 0;
  if (memOk) {
    run(exe, ["-rmc"], { encoding: "utf8", timeout: 10_000 });
  }

  const supported = smOk && memOk;
  return {
    attempted: true,
    supported,
    smLockSupported: smOk,
    memLockSupported: memOk,
    policy: supported ? "lock-capable-bracketed-sampling" : "bracketed-sampling-2pct-gate",
    testedClocksMHz: { sm, mem },
    smReason: smOk ? "ok (reset via -rgc)" : cleanReason(lgc),
    memReason: memOk ? "ok (reset via -rmc)" : cleanReason(lmc)
  };
}

/** null when the bracket (and all intermediate segment samples, if present) proves stable clocks, else INVALID reason. */
export function clockInvalidReason(clock, maxDeviationPct = CLOCK_MAX_DEVIATION_PCT) {
  const series =
    Array.isArray(clock?.samples) && clock.samples.length >= 2
      ? clock.samples
      : [clock?.before, clock?.after];
  if (series.length < 2 || series.some((s) => !s?.available)) {
    const missing = series.find((s) => !s?.available);
    return `no GPU clock evidence (${missing?.reason ?? "clock not sampled"})`;
  }
  for (const k of ["smMHz", "memMHz"]) {
    const vals = series.map((s) => s[k]);
    if (vals.some((v) => !(typeof v === "number" && v > 0))) {
      return `GPU clock ${k} unreadable`;
    }
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const dev = ((hi - lo) / lo) * 100;
    if (dev > maxDeviationPct) {
      return series.length > 2
        ? `GPU ${k} moved ${dev.toFixed(1)}% across ${series.length} capture samples (${lo}..${hi} MHz, limit ${maxDeviationPct}%)`
        : `GPU ${k} moved ${dev.toFixed(1)}% during capture (${vals[0]} -> ${vals[1]} MHz, limit ${maxDeviationPct}%)`;
    }
  }
  return null;
}
