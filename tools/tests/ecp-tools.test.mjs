import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  acquireGpuLock,
  gpuLockPath,
  readGpuLockStatus,
  releaseGpuLock
} from "../ecp/gpu-lock.mjs";
import {
  analyzePng,
  composeContactSheet,
  decodePng,
  diffPngs,
  encodePng
} from "../ecp/image-analysis.mjs";
import { MCP_TOOLS } from "../eengine-mcp.mjs";

function makeGradientRgba(width, height, biasR = 0) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      rgba[o] = Math.min(255, Math.round((x / Math.max(1, width - 1)) * 220) + biasR);
      rgba[o + 1] = Math.round((y / Math.max(1, height - 1)) * 200);
      rgba[o + 2] = 96;
      rgba[o + 3] = 255;
    }
  }
  return { width, height, rgba };
}

test("gpu-lock enforces mutual exclusion, recovers stale dead-PID locks, and releases cleanly", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "eengine-gpu-lock-test-"));
  try {
    const lock1 = await acquireGpuLock({ repoRoot: tmpRoot, owner: "test-1", waitMs: 0 });
    assert.equal(readGpuLockStatus(tmpRoot).locked, true);

    await assert.rejects(
      () => acquireGpuLock({ repoRoot: tmpRoot, owner: "test-2", waitMs: 0 }),
      /GPU lock busy/
    );

    assert.equal(releaseGpuLock(lock1), true);
    assert.equal(readGpuLockStatus(tmpRoot).locked, false);

    // Simulate a crashed owner with a non-existent PID; next acquirer must auto-recover.
    const lockFile = gpuLockPath(tmpRoot);
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ owner: "crashed", pid: 9999999, token: "dead", acquiredAt: new Date().toISOString() })
    );
    assert.equal(readGpuLockStatus(tmpRoot).stale, true);

    const lock2 = await acquireGpuLock({ repoRoot: tmpRoot, owner: "recovered", waitMs: 0 });
    assert.equal(readGpuLockStatus(tmpRoot).record.owner, "recovered");
    assert.equal(releaseGpuLock(lock2), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("PNG codec round-trips bit-identically and analyzePng/diffPngs/composeContactSheet report accurate metrics", () => {
  const imgA = makeGradientRgba(64, 48, 0);
  const pngA = encodePng(imgA);
  const decodedA = decodePng(pngA);
  assert.equal(decodedA.width, 64);
  assert.equal(decodedA.height, 48);
  assert.deepEqual(decodedA.rgba, imgA.rgba);

  const statsA = analyzePng(pngA);
  assert.equal(statsA.isFlatOrBlank, false);
  assert.ok(statsA.lumaPercentiles.p05 < statsA.lumaPercentiles.p50);
  assert.ok(statsA.lumaPercentiles.p50 < statsA.lumaPercentiles.p95);

  const flatBlack = encodePng({ width: 32, height: 32, rgba: new Uint8Array(32 * 32 * 4).fill(0) });
  const flatStats = analyzePng(flatBlack);
  assert.equal(flatStats.isFlatOrBlank, true);
  assert.ok(flatStats.warnings.length > 0);

  const identical = diffPngs(pngA, pngA);
  assert.equal(identical.exactMatch, true);
  assert.equal(identical.mae, 0);
  assert.equal(identical.ssim, 1);
  assert.ok(identical.psnrDb >= 99);

  const imgB = makeGradientRgba(64, 48, 30);
  const pngB = encodePng(imgB);
  const changed = diffPngs(pngA, pngB);
  assert.equal(changed.exactMatch, false);
  assert.ok(changed.mae > 0.02);
  assert.ok(changed.changedPxPct > 90);
  assert.ok(changed.ssim < 1);
  const heatmapDecoded = decodePng(changed.heatmapPng);
  assert.equal(heatmapDecoded.width, 64);
  assert.equal(heatmapDecoded.height, 48);

  const sheet = composeContactSheet(
    [
      { label: "FINAL", png: pngA },
      { label: "BASE-COLOR", png: pngB },
      { label: "NORMAL", png: pngA },
      { label: "ROUGHNESS", png: pngB }
    ],
    { columns: 2, tileWidth: 64, tileHeight: 48 }
  );
  assert.equal(sheet.columns, 2);
  assert.equal(sheet.rows, 2);
  const sheetDecoded = decodePng(sheet.png);
  assert.equal(sheetDecoded.width, sheet.width);
  assert.equal(sheetDecoded.height, sheet.height);
});

test("MCP server exposes concise 9-tool progressive disclosure catalog", () => {
  assert.equal(MCP_TOOLS.length, 9);
  const names = MCP_TOOLS.map((t) => t.name);
  assert.deepEqual(names, [
    "ecp_session",
    "ecp_capture",
    "ecp_contact_sheet",
    "ecp_diff",
    "ecp_inspect_pixel",
    "ecp_lookdev",
    "ecp_perf",
    "ecp_hotswap",
    "ecp_call"
  ]);
  for (const tool of MCP_TOOLS) {
    assert.ok(tool.description.length > 20);
    assert.equal(tool.inputSchema.type, "object");
  }
});
