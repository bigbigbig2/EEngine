import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import { generatePresetTypeScript } from "../ecp/preset-codegen.mjs";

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

test("MCP server exposes concise 10-tool progressive disclosure catalog", () => {
  assert.equal(MCP_TOOLS.length, 10);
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
    "ecp_audit",
    "ecp_call"
  ]);
  for (const tool of MCP_TOOLS) {
    assert.ok(tool.description.length > 20);
    assert.equal(tool.inputSchema.type, "object");
  }
});

test("preset-codegen emits valid standalone and preset TypeScript write-back modules", () => {
  const samplePreset = {
    schema: "eengine-scene-preset-v2",
    example: "bistro-texture-compression",
    exportedAt: "2026-12-06T18:00:00.000Z",
    camera: { position: [1, 2, 3], target: [0, 1, 0], fovDegrees: 42, near: 0.1, far: 400 },
    output: { internalResolutionScale: 0.75, toneMapping: "engine", presentationExposure: 1.15, bloomEnabled: true },
    lighting: {
      shadowVisibilityEnabled: true,
      lights: [
        { name: "HeroSoftbox", kind: "rectArea", position: [2, 3, -1], target: [0, 1, 0], color: [1, 0.9, 0.8], intensity: 45, width: 2.5, height: 1.5, twoSided: true },
        { name: "RimPoint", kind: "point", position: [-2, 2, 1], color: [0.6, 0.8, 1], intensity: 12, distance: 10 }
      ]
    },
    materialOverrides: [{ name: "WoodTable", roughness_factor: 0.18, metallic_factor: 0.05 }]
  };

  const standalone = generatePresetTypeScript(samplePreset, { mode: "standalone" });
  assert.equal(standalone.mode, "standalone");
  assert.ok(standalone.code.includes("new RectAreaLight()"));
  assert.ok(standalone.code.includes("new PointLight()"));
  assert.ok(standalone.code.includes("camera.position.set(1, 2, 3)"));
  assert.ok(standalone.code.includes("renderer.setToneMapping(\"engine\")"));
  assert.ok(standalone.code.includes("WoodTable"));

  const presetMode = generatePresetTypeScript(samplePreset, { mode: "preset" });
  assert.equal(presetMode.mode, "preset");
  assert.ok(presetMode.code.includes("applyScenePresetV2"));
  assert.ok(presetMode.code.includes("TUNED_SCENE_PRESET_V2"));
});

test("MCP stdio server completes JSON-RPC 2.0 initialize and tools/list handshake over real pipes", async () => {
  const mcpScript = path.resolve(import.meta.dirname, "../eengine-mcp.mjs");
  const child = spawn(process.execPath, [mcpScript], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  try {
    const responses = [];
    let buffer = "";
    const waitForCount = (n) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${n} MCP responses (got ${responses.length})`)), 8000);
        const check = () => {
          if (responses.length >= n) {
            clearTimeout(timer);
            resolve();
          }
        };
        child.stdout.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          let nl;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) {
              responses.push(JSON.parse(line));
              check();
            }
          }
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

    const waitTwo = waitForCount(2);
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "unit-test", version: "1.0" } }
      }) + "\n"
    );
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");

    await waitTwo;
    assert.equal(responses[0].id, 1);
    assert.equal(responses[0].result.serverInfo.name, "eengine-ecp");
    assert.equal(responses[1].id, 2);
    assert.equal(responses[1].result.tools.length, 10);
    assert.ok(responses[1].result.tools.some((t) => t.name === "ecp_hotswap"));
  } finally {
    child.stdin.end();
    child.kill();
  }
});
