// GPU clock evidence for timing captures (refactoring plan V2 §2.9 R0-5). nvidia-smi clock locking is documented for
// discrete GPUs only, so on the laptop GTX 1650 Ti the capture is bracketed by clock samples instead: a capture whose
// SM or memory clock moved by more than maxDeviationPct, or that has no clock evidence, is INVALID.
import { spawnSync } from "node:child_process";

export const CLOCK_MAX_DEVIATION_PCT = 2;

export function sampleGpuClocks({ exe = "nvidia-smi" } = {}) {
  const r = spawnSync(exe, ["--query-gpu=name,clocks.sm,clocks.mem,clocks.max.sm,clocks_throttle_reasons.active", "--format=csv,noheader,nounits"], { encoding: "utf8", timeout: 10_000 });
  if (r.error || r.status !== 0) return { available: false, reason: String(r.error?.message ?? r.stderr ?? `exit ${r.status}`).trim() };
  const [name, sm, mem, maxSm, throttle] = r.stdout.split(/\r?\n/)[0].split(",").map((s) => s.trim());
  return { available: true, name, smMHz: Number(sm), memMHz: Number(mem), maxSmMHz: Number(maxSm), throttle, at: Date.now() };
}

/** null when the bracket proves stable clocks, else the INVALID reason. */
export function clockInvalidReason(clock, maxDeviationPct = CLOCK_MAX_DEVIATION_PCT) {
  const a = clock?.before, b = clock?.after;
  if (!a?.available || !b?.available) return `no GPU clock evidence (${a?.reason ?? b?.reason ?? "clock not sampled"})`;
  for (const k of ["smMHz", "memMHz"]) {
    if (!(a[k] > 0 && b[k] > 0)) return `GPU clock ${k} unreadable`;
    const dev = (Math.abs(b[k] - a[k]) / Math.min(a[k], b[k])) * 100;
    if (dev > maxDeviationPct) return `GPU ${k} moved ${dev.toFixed(1)}% during capture (${a[k]} -> ${b[k]} MHz, limit ${maxDeviationPct}%)`;
  }
  return null;
}
