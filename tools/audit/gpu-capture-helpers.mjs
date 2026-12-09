#!/usr/bin/env node
/**
 * Layer 3 & Layer 4 GPU Frame Capture & MCP Integration Helper.
 *
 * Generates ready-to-use MCP client configurations for ALL FOUR rendering R&D MCP servers:
 *   1. `eengine-ecp`            (EEngine ECP v2 live session, AOV EXR, pixel microscope, FrameGraph audit)
 *   2. `nvidia-nsight-graphics` (NVIDIA Nsight Graphics 2026.4.1 `ngfx-mcp.exe` hardware GPU Trace / Stall / Occupancy)
 *   3. `renderdoc-mcp`          (RenderDoc 1.47 headless `.rdc` D3D12 Pixel History & pipeline state inspector)
 *   4. `webgpu-inspector`       (WebGPU Inspector MCP pass/buffer/texture/WGSL debugger)
 *
 * Also exposes exact Windows Chromium/Dawn launch flags for RenderDoc D3D12 injection and
 * NVIDIA Nsight Graphics `ngfx-capture.exe` GPU Trace CLI invocation.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadToolchainManifest, REPO_ROOT } from "./toolchain-paths.mjs";

export const DAWN_DEBUG_CHROME_ARGS = Object.freeze([
  "--force-device-scale-factor=1",
  "--force-high-performance-gpu",
  "--enable-webgpu-developer-features",
  "--enable-unsafe-webgpu",
  "--no-sandbox",
  "--disable-gpu-sandbox",
  "--disable-direct-composition",
  "--disable-gpu-watchdog",
  "--enable-dawn-features=enable_renderdoc_process_injection,use_user_defined_labels_in_backend,emit_hlsl_debug_symbols,disable_symbol_renaming"
]);

export function buildMcpServersConfig() {
  const m = loadToolchainManifest();
  return {
    mcpServers: {
      "eengine-ecp": {
        command: "node",
        args: [path.join(REPO_ROOT, "tools", "eengine-mcp.mjs")],
        env: {}
      },
      "nvidia-nsight-graphics": {
        command: m.nsightGraphics.ngfxMcp,
        args: ["--transport", "stdio", "--profile", "native", "--tool-discovery", "progressive"],
        env: {}
      },
      "nvidia-nsight-graphics-workflow-http": {
        command: m.nsightGraphics.ngfxMcp,
        args: ["--transport", "http", "--profile", "workflow", "--allow-unauthenticated", "--port", "7661"],
        env: {}
      },
      "renderdoc-mcp": {
        command: m.pythonAudit.exe,
        args: ["-m", "renderdoc_mcp.server"],
        env: {
          PYTHONPATH: m.pythonAudit.sitePackages,
          RENDERDOC_PYTHON_PATH: m.renderdoc.dir
        }
      },
      "webgpu-inspector": {
        command: "node",
        args: [m.webgpuInspector.mcpEntry],
        env: {}
      }
    }
  };
}

export function verifyNsightMcpReady() {
  const m = loadToolchainManifest();
  const exe = m.nsightGraphics.ngfxMcp;
  const run = spawnSync(exe, ["--help"], { encoding: "utf8", timeout: 15_000 });
  return {
    ready: run.status === 0,
    exe,
    version: m.nsightGraphics.version,
    ngfxCaptureExe: m.nsightGraphics.ngfxCapture,
    helpFirstLine: (run.stdout || run.stderr || "").split(/\r?\n/).find((l) => l.trim().length > 0) || ""
  };
}

export function buildNsightCaptureCommand({
  targetUrl = "http://127.0.0.1:5173/integrated/simready-warehouse/index.html?ecp=1",
  outDir = path.join(REPO_ROOT, ".local", "validation", "nsight-traces"),
  chromeExe = "C:/Program Files/Google/Chrome/Application/chrome.exe"
} = {}) {
  const m = loadToolchainManifest();
  const profileDir = path.join(REPO_ROOT, ".local", "ecp", "nsight-chrome-profile");
  return {
    exe: m.nsightGraphics.ngfxCapture,
    args: [
      "--activity=GPU Trace Profiler",
      `--output-dir=${outDir}`,
      "--terminate-after-capture",
      "--frames-to-capture=2",
      "--",
      chromeExe,
      `--user-data-dir=${profileDir}`,
      ...DAWN_DEBUG_CHROME_ARGS,
      "--window-size=1280,720",
      targetUrl
    ]
  };
}

export function buildRenderDocCaptureCommand({
  targetUrl = "http://127.0.0.1:5173/integrated/simready-warehouse/index.html?ecp=1",
  outPrefix = path.join(REPO_ROOT, ".local", "validation", "renderdoc", "eengine_frame"),
  chromeExe = "C:/Program Files/Google/Chrome/Application/chrome.exe"
} = {}) {
  const m = loadToolchainManifest();
  const profileDir = path.join(REPO_ROOT, ".local", "ecp", "rdoc-chrome-profile");
  return {
    exe: m.renderdoc.cmdExe,
    args: [
      "capture",
      "--capture-file",
      outPrefix,
      chromeExe,
      `--user-data-dir=${profileDir}`,
      ...DAWN_DEBUG_CHROME_ARGS,
      "--window-size=1280,720",
      targetUrl
    ]
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) {
  const outPath = path.join(REPO_ROOT, ".local", "tools", "mcp-servers-config.json");
  const cfg = buildMcpServersConfig();
  fs.writeFileSync(outPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  const nsight = verifyNsightMcpReady();
  console.log(JSON.stringify({
    mcpConfigPath: outPath,
    nsight,
    dawnFlags: DAWN_DEBUG_CHROME_ARGS,
    nsightCaptureExample: buildNsightCaptureCommand(),
    renderdocCaptureExample: buildRenderDocCaptureCommand()
  }, null, 2));
}
