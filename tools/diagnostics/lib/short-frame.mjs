import { isDeepStrictEqual } from "node:util";
import { gpuFrameIntervals } from "../../../engine/src/devtools/FrameQueries.ts";

export function shortFrame(catalog, frame, observed, mode, target) {
  const scopes = new Map(catalog.map(scope => [scope.id, scope]));
  const context = frame.context;
  const issues = [];
  const intervals = gpuFrameIntervals({ scope: id => {
    if (!scopes.has(id)) throw new Error("unknown scope " + id);
    return scopes.get(id);
  } }, frame);
  if (!intervals.complete || intervals.commandMs <= 0 || intervals.productionUnionMs > intervals.commandMs + 1e-6) {
    issues.push("incomplete GPU coverage");
  }
  if (catalog.length !== scopes.size || !frame.key?.sessionId || !Number.isSafeInteger(frame.key.attemptSerial) ||
      !Number.isSafeInteger(frame.key.deviceEpoch) || !Number.isSafeInteger(context.rendererFrameIndex)) issues.push("invalid frame key or catalog");
  if (!observed || context.rendererFrameIndex !== observed.rendererIndex || !Number.isSafeInteger(context.submissionSerial) ||
      !Number.isSafeInteger(observed?.view) || observed.view < 1) issues.push("missing frame identity");
  const seen = new Set();
  const rows = [];
  for (const timing of frame.timings) {
    const scope = scopes.get(timing.scopeId);
    if (scope.domain !== "gpu") continue;
    if (!Number.isSafeInteger(timing.occurrence) || timing.occurrence < 0) issues.push("invalid occurrence");
    const key = scope.id + ":" + timing.occurrence;
    if (seen.has(key)) issues.push("duplicate " + key);
    seen.add(key);
    const { status, rawStartNs, rawEndNs, occurrence, clockDomain, passId } = timing;
    rows.push({ id: scope.id, occurrence, passId, clockDomain, status, rawStartNs, rawEndNs,
      ms: status === "available" && rawStartNs != null && rawEndNs != null ? Number(BigInt(rawEndNs) - BigInt(rawStartNs)) / 1e6 : null });
  }
  if (rows.filter(row => row.id === 227).length !== 1) issues.push("ambiguous command span");
  const dispatches = observed?.dispatches ?? [];
  if (mode === "split" || mode === "counts") {
    const targets = Array.isArray(target) ? target : [target];
    const parents = rows.filter(row => targets.includes(row.id));
    if (!parents.length || !dispatches.length) issues.push("missing dispatch coverage");
    for (const parent of parents) {
      const children = dispatches.filter(child => child.scope === parent.id && child.occurrence === parent.occurrence);
      if (!children.length) issues.push("missing occurrence " + parent.occurrence);
      for (const [index, child] of children.entries()) {
        if (child.ordinal !== index || child.scope !== parent.id || child.status !== "available") issues.push("broken dispatch identity");
        if (mode === "counts" && (!Array.isArray(child.groups) || child.groups.length !== 3 ||
            !child.groups.every(count => Number.isSafeInteger(count) && count >= 0))) issues.push("missing work count");
        if (mode === "split" && (child.start == null || child.end == null || BigInt(child.start) < BigInt(parent.rawStartNs) ||
            BigInt(child.end) > BigInt(parent.rawEndNs) || BigInt(child.end) < BigInt(child.start))) issues.push("child outside parent");
      }
    }
    if (dispatches.some(child => !seen.has(child.scope + ":" + child.occurrence))) issues.push("orphan dispatch");
  }
  return { key: frame.key, context, observed, issues, rows,
    validity: { outcome: frame.outcome, finalization: frame.finalization, incompleteReasons: frame.incompleteReasons }, commandMs: intervals.commandMs,
    unionMs: intervals.complete ? intervals.productionUnionMs : null,
    uncoveredMs: intervals.complete ? intervals.unattributedMs : null };
}

export function checkSequence(frames, expected) {
  if (!frames.length || frames.length !== expected) throw new Error("missing frame");
  for (const [index, frame] of frames.entries()) {
    if (!Number.isFinite(frame.commandMs) || !(frame.commandMs > 0) || !Number.isFinite(frame.unionMs) || frame.unionMs < 0 ||
        frame.unionMs > frame.commandMs + 1e-6) throw new Error("invalid interval in frame " + index);
    if (frame.issues.length) throw new Error("frame " + index + ": " + frame.issues.join(", "));
    const prior = frames[index - 1];
    if (prior && (frame.key.sessionId !== prior.key.sessionId || frame.key.deviceEpoch !== prior.key.deviceEpoch ||
        frame.key.attemptSerial <= prior.key.attemptSerial || frame.context.submissionSerial <= prior.context.submissionSerial ||
        frame.context.rendererFrameIndex !== prior.context.rendererFrameIndex + 1 || frame.observed.view !== prior.observed.view + 1)) {
      throw new Error("broken frame sequence at " + index);
    }
  }
}

export function replayShort(report) {
  if (report.status !== "MEASURED" || report.legs?.length !== 1 || !report.probeHash) throw new Error("expected complete one-leg receipt");
  const leg = report.legs[0];
  if (leg.mode !== "ordinary" || leg.state !== "finalized" || leg.bootstrap !== false || !leg.condition.device ||
      leg.condition.samples.length !== leg.expected || Object.values(leg.pending).some(Boolean)) throw new Error("not a complete ordinary capture");
  checkSequence(leg.frames, leg.expected);
  for (const [index, row] of leg.frames.entries()) {
    const replay = shortFrame(leg.catalog, { key: row.key, context: row.context, ...row.validity,
      timings: row.rows.map(timing => ({ ...timing, scopeId: timing.id })) }, row.observed, leg.mode);
    if (replay.issues.length || replay.commandMs !== row.commandMs || replay.unionMs !== row.unionMs ||
        !isDeepStrictEqual(leg.condition.samples[index], { sample: row.observed.sample, camera: row.observed.camera })) {
      throw new Error("receipt replay mismatch at frame " + index);
    }
  }
  return leg;
}

export function compareShort(left, right, variable = null) {
  for (const leg of [left, right]) checkSequence(leg.frames, leg.expected);
  if (left.mode !== "ordinary" || right.mode !== "ordinary") throw new Error("instrumented frame is attribution only");
  const condition = leg => {
    const identity = structuredClone(leg.condition);
    if (variable === "renderScale") {
      delete identity.grid.internal;
      delete identity.grid.internalProduct;
      delete identity.grid.renderScale;
    } else if (variable) delete identity.grid.effects[variable];
    return identity;
  };
  if (left.expected !== right.expected || !isDeepStrictEqual(condition(left), condition(right))) throw new Error("different capture conditions");
  const deltas = left.frames.map((frame, index) => right.frames[index].commandMs - frame.commandMs);
  return { deltas, meanDeltaMs: deltas.reduce((total, value) => total + value, 0) / deltas.length,
    status: "LOCALIZATION_ONLY", reason: "stepped queue; no matched history, visual or sustained throughput proof" };
}
