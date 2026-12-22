export function dispatchWork(frame, internal) {
  const { headers, dispatches, rendererIndex } = frame.observed;
  const params = headers?.["GI/screen probe params"];
  const edge = headers?.["GI/edge stabilize params"];
  if (!params || !edge) throw new Error("unknown GI parameters");
  const [width, height, gridWidth, gridHeight, tile, spp, serial] = params;
  if (serial !== rendererIndex || serial !== frame.context.rendererFrameIndex) throw new Error("expired GI generation");
  if (width !== internal[0] || height !== internal[1] || tile !== 16 || ![8, 32].includes(spp) ||
      gridWidth !== Math.ceil(width / tile) || gridHeight !== Math.ceil(height / tile) ||
      ![2, 4].includes(edge[6]) || edge[4] !== Math.ceil(width / edge[6]) || edge[5] !== Math.ceil(height / edge[6])) {
    throw new Error("GI grid mismatch");
  }
  const checkerboard = Boolean(params[15] & 2);
  const traced = (checkerboard ? Math.ceil(gridWidth / 2) : gridWidth) * gridHeight;
  const scheduled = traced * spp;
  const probes = dispatches.filter(item => item.scope === 241);
  const march = probes.find(item => item.variant?.startsWith("GI/screen probe march"));
  const stabilize = probes.find(item => item.variant === "GI/edge stabilize");
  if (march?.groups[0] !== Math.ceil(scheduled / 64) || stabilize?.groups[0] !== Math.ceil(edge[4] / 16) ||
      stabilize.groups[1] !== Math.ceil(edge[5] / 16)) throw new Error("GI dispatch grid mismatch");
  const head = offset => {
    const calls = probes.filter(item => item.indirectOffset === offset);
    const count = calls[0]?.word3;
    if (!Number.isSafeInteger(count) || count < 0 || !calls.every(item => item.word3 === count &&
        item.groups[0] === Math.ceil(count / 64) && item.groups[1] === 1 && item.groups[2] === 1)) throw new Error("GI queue head mismatch");
    return count;
  };
  const misses = head(0), hits = head(16);
  if (misses + hits > scheduled) throw new Error("GI queue overflow");
  const counts = headers["HybridRefl/64-bin counters & cursors"], args = headers["HybridRefl/indirect dispatch args"];
  if (counts && args && (args[3] > counts[1] || args[7] > counts[2])) throw new Error("reflection head mismatch");
  const scopes = [241, 390, 393, 396].map(id => {
    const rows = dispatches.filter(item => item.scope === id);
    const active = rows.filter(item => item.groups.every(value => value > 0));
    const encoded = frame.rows.some(row => row.id === id);
    return { id, status: !encoded ? "inactive" : !rows.length ? "unknown" : active.length ? "active" : "zero-work",
      dispatches: rows.length, nonempty: active.length, empty: rows.length - active.length };
  });
  const traces = dispatches.filter(row => [390, 396].includes(row.scope) &&
    ["HybridRefl/traceCwbvh8", "HybridRefl/traceCwbvh8Hybrid", "HybridRefl/traceShadeTail"].includes(row.variant));
  const tracedRays = traces.reduce((sum, row) => {
    const [x, y, z] = row.groups;
    const groups = Math.ceil(row.word3 / 64);
    if (!Number.isSafeInteger(row.word3) || row.word3 < 0 ||
        (groups === 0 ? x !== 0 : x <= 0 || x > groups || y !== Math.ceil(groups / x) || z !== 1) ||
        (row.variant !== "HybridRefl/traceShadeTail" && groups > 0 && y !== 1)) throw new Error("reflection dispatch grid mismatch");
    return sum + row.word3;
  }, 0);
  if (scopes.some(scope => scope.id === 390 && scope.status === "active") && (!args || !counts || !traces.length || tracedRays !== args[3])) {
    throw new Error("reflection trace coverage mismatch");
  }
  const reflection = counts && args ? { tracedRays, requested: counts.slice(1, 3), scheduled: [args[3], args[7]],
    clipped: counts[1] - args[3] + counts[2] - args[7] } : null;
  return { serial, submission: frame.context.submissionSerial, scopes, reflection,
    gi: { edgePixels: edge[4] * edge[5], checkerboard, response: params[9], reset: Boolean(params[8]),
      spp, traced, scheduled, misses, hits, unclassified: scheduled - misses - hits } };
}
