import assert from "node:assert/strict";

// Balanced for position and first-order carryover. A round is the pairing unit,
// not each autocorrelated frame; never pool frames to invent independent trials.
export const MODE_ORDERS = [
  ["off", "live-hidden", "capture", "live-visible"],
  ["live-hidden", "live-visible", "off", "capture"],
  ["live-visible", "capture", "live-hidden", "off"],
  ["capture", "off", "live-visible", "live-hidden"]
];

export function distribution(values) {
  assert.ok(values.every((value) => Number.isFinite(value) && value >= 0));
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p) => sorted.length ? sorted[Math.ceil(p * sorted.length) - 1] : null;
  return { count: sorted.length, p50: rank(0.5), p95: rank(0.95), p99: rank(0.99) };
}

export function pairedDeltas(windows) {
  const pairs = [];
  for (const candidate of windows.filter((window) => window.name !== "off")) {
    const baseline = windows.find((window) => window.round === candidate.round && window.name === "off");
    if (!baseline) continue;
    const reasons = [...new Set([...baseline.invalidReasons, ...candidate.invalidReasons])];
    if (JSON.stringify(baseline.conditions) !== JSON.stringify(candidate.conditions)) {
      reasons.push("render-conditions-differ");
    }
    const sensors = [...baseline.sensors, ...candidate.sensors].filter((sensor) => sensor !== null);
    if (sensors.length !== 4) reasons.push("sensor-unavailable");
    else {
      if (Math.max(...sensors.map((s) => s.temperature)) - Math.min(...sensors.map((s) => s.temperature)) > 2) {
        reasons.push("temperature-span-over-2C");
      }
      const clocks = sensors.map((s) => s.graphicsClock);
      if (Math.max(...clocks) > Math.min(...clocks) * 1.05) reasons.push("graphics-clock-span-over-5pct");
      if (new Set(sensors.map((s) => `${s.name}/${s.driver}/${s.uuid}`)).size !== 1) reasons.push("device-differs");
    }
    const valid = reasons.length === 0;
    pairs.push({
      round: candidate.round,
      mode: candidate.name,
      valid,
      reasons,
      // Descriptive paired differences, not proof of causal attribution or a performance pass.
      cpuP50DeltaMs: valid ? candidate.cpu.p50 - baseline.cpu.p50 : null,
      cpuP95DeltaMs: valid ? candidate.cpu.p95 - baseline.cpu.p95 : null,
      intervalP50DeltaMs: valid ? candidate.interval.p50 - baseline.interval.p50 : null,
      intervalP95DeltaMs: valid ? candidate.interval.p95 - baseline.interval.p95 : null
    });
  }
  return pairs;
}
