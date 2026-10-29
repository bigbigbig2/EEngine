import assert from "node:assert/strict";

/** Occurrences follow SssrRuntime.encode's base/coat loop, not scope averages. */
export function summarizeCosts(document, reflectionsEnabled) {
  const scopes = new Map(document.catalogs.scopes.map((scope) => [scope.id, scope]));
  const values = new Map();
  const stages = ["classify", "intersect", "reproject", "prefilter", "resolve"];
  for (const frame of document.frames) {
    const frameCosts = new Map();
    let commonCount = 0;
    for (const timing of frame.timings) {
      const scope = scopes.get(timing.scopeId);
      if (scope?.domain !== "gpu" || timing.status !== "available") continue;
      let name;
      if (scope.name?.startsWith("XeGtao")) name = scope.name;
      if (scope.name === "SurfaceV4/encode/compute-3") name = "Native Surface";
      if (scope.name === "SssrRuntime/dispatch/compute-1") name = "SSSR depth/noise/args";
      if (scope.name === "SssrRuntime/dispatchCommon/compute-2") {
        commonCount++;
        assert.ok(timing.occurrence < 12, "SSSR stage mapping needs revision");
        name = timing.occurrence < 10
          ? `SSSR ${timing.occurrence < 5 ? "base" : "coat"} ${stages[timing.occurrence % 5]}`
          : `SSSR ${timing.occurrence === 10 ? "composite" : "snapshot"}`;
      }
      if (name) frameCosts.set(name, (frameCosts.get(name) ?? 0) + timing.durationMs);
    }
    assert.ok(frameCosts.has("Native Surface"), "missing Surface timestamp");
    assert.equal(commonCount, reflectionsEnabled ? 12 : 0, "incomplete SSSR timestamp coverage");
    for (const [name, value] of frameCosts) {
      const samples = values.get(name) ?? [];
      samples.push(value);
      values.set(name, samples);
    }
  }
  return [...values].map(([name, samples]) => {
    samples.sort((a, b) => a - b);
    const quantile = (q) => samples[Math.floor((samples.length - 1) * q)];
    return { name, frames: samples.length, p50: quantile(0.5), p95: quantile(0.95) };
  });
}
