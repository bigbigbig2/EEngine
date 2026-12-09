#!/usr/bin/env node
/**
 * Programmatic NVIDIA Nsight Graphics 2026.4.1 Workflow MCP Bridge (`ngfx-mcp.exe`).
 *
 * Uses official Streamable HTTP MCP (protocol 2025-11-25) on localhost to:
 *   1. Launch Chrome WebGPU with Dawn D3D12 debug labels under Nsight GPU Trace Profiler or Graphics Capture
 *   2. Collect real hardware `.ngfx-gputrace` traces (SM Occupancy, Warp Stalls, L1/L2 Cache, VRAM, Timelines)
 *      or `.ngfx-capture` D3D12 frame captures
 *   3. Open and query artifact entities into compact JSON reports for EEngine audit modules
 *
 * Strictly acquires `.local/gpu-lock.json` during live GPU capture so it never contends on GTX 1650 Ti 4 GB.
 *
 * Usage:
 *   node tools/audit/nsight-bridge.mjs capture-trace --url <http://...> --out <dir> [--settle-sec 14] [--frames 1]
 *   node tools/audit/nsight-bridge.mjs capture-frame --url <http://...> --out <dir> [--settle-sec 14] [--frames 1]
 *   node tools/audit/nsight-bridge.mjs analyze --file <path.ngfx-gputrace|path.ngfx-capture> --out <dir>
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { loadToolchainManifest, REPO_ROOT } from "./toolchain-paths.mjs";
import { DAWN_DEBUG_CHROME_ARGS } from "./gpu-capture-helpers.mjs";

const MCP_PROTOCOL_VERSION = "2025-11-25";
const DEFAULT_CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";

function parseSseOrJson(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const lines = trimmed.split(/\r?\n/);
  let lastJson = null;
  for (const line of lines) {
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (payload.startsWith("{")) {
        try {
          lastJson = JSON.parse(payload);
        } catch {
          // ignore keepalive/partial lines
        }
      }
    }
  }
  return lastJson;
}

export class NsightWorkflowClient {
  constructor(port = 17665) {
    this.port = port;
    this.url = `http://127.0.0.1:${port}/mcp`;
    this.proc = null;
    this.sessionId = null;
    this.reqId = 0;
  }

  async start() {
    const manifest = loadToolchainManifest();
    const exe = manifest.nsightGraphics.ngfxMcp;
    if (!fs.existsSync(exe)) {
      throw new Error(`ngfx-mcp.exe not found at ${exe}`);
    }
    this.proc = spawn(
      exe,
      [
        "--transport", "http",
        "--profile", "workflow",
        "--allow-unauthenticated",
        "--port", String(this.port),
        "--tool-discovery", "flat-compact",
        "--log-level", "warning"
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let stderrBuf = "";
    this.proc.stderr.on("data", (d) => {
      stderrBuf += d.toString();
    });

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        const res = await this._rawPost({
          jsonrpc: "2.0",
          id: ++this.reqId,
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "eengine-audit", version: "2.0" }
          }
        });
        if (res?.result?.protocolVersion) {
          await this._rawPost({ jsonrpc: "2.0", method: "notifications/initialized" });
          return res.result;
        }
      } catch {
        // server still booting
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`Timed out connecting to ngfx-mcp on port ${this.port}. stderr:\n${stderrBuf.slice(-800)}`);
  }

  async _rawPost(body) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
      ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {})
    };
    const resp = await fetch(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(180_000)
    });
    const sid = resp.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`ngfx-mcp HTTP ${resp.status}: ${text.slice(0, 500)}`);
    }
    return parseSseOrJson(text);
  }

  async callTool(name, args = {}) {
    const msg = await this._rawPost({
      jsonrpc: "2.0",
      id: ++this.reqId,
      method: "tools/call",
      params: { name, arguments: args }
    });
    if (msg?.error) {
      throw new Error(`ngfx-mcp RPC error in ${name}: ${JSON.stringify(msg.error)}`);
    }
    const result = msg?.result;
    if (result?.isError) {
      const txt = (result.content || []).map((c) => c.text || "").join("\n");
      throw new Error(`ngfx-mcp tool error in ${name}: ${txt || JSON.stringify(result)}`);
    }
    if (result?.structuredContent) return result.structuredContent;
    const textBlocks = (result?.content || []).filter((c) => c.type === "text").map((c) => c.text);
    const joined = textBlocks.join("\n").trim();
    if (joined.startsWith("{") || joined.startsWith("[")) {
      try {
        return JSON.parse(joined);
      } catch {
        return { rawText: joined };
      }
    }
    return result;
  }

  async stop() {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }
}

export async function analyzeNsightArtifact(client, artifactPathOrId, outDir, isPath = true) {
  fs.mkdirSync(outDir, { recursive: true });
  let artifactId = artifactPathOrId;
  let openInfo = null;
  let tempAsciiCopy = null;
  try {
    if (isPath) {
      let openPath = artifactPathOrId;
      if (/[^\x20-\x7e]/.test(openPath)) {
        const tmpDir = path.join(process.env.LOCALAPPDATA || "C:/Users/ooco/AppData/Local", "Temp", `eengine-nsight-open-${Date.now()}`);
        fs.mkdirSync(tmpDir, { recursive: true });
        openPath = path.join(tmpDir, path.basename(artifactPathOrId));
        fs.copyFileSync(artifactPathOrId, openPath);
        tempAsciiCopy = tmpDir;
      }
      openInfo = await client.callTool("ngfx_open_artifact", { path: openPath });
      artifactId = openInfo?.artifactId || openInfo?.artifact?.artifactId || openInfo?.id;
      if (!artifactId) {
        throw new Error(`ngfx_open_artifact did not return artifactId: ${JSON.stringify(openInfo).slice(0, 500)}`);
      }
    }
    const desc = await client.callTool("ngfx_describe_artifact", { artifactId });
    const rawEntities =
      desc?.summary?.queryableEntities ||
      openInfo?.artifact?.queryableEntities ||
      Object.keys(desc?.entityCounts || {}) ||
      desc?.entities ||
      [];
    const entities = rawEntities.map((e) => (typeof e === "string" ? e : e.name || e.entity)).filter(Boolean);

    const schemas = {};
    const queries = {};
    for (const entity of entities) {
      if (!entity) continue;
      try {
        schemas[entity] = await client.callTool("ngfx_get_schema", { artifactId, entity });
      } catch (err) {
        schemas[entity] = { error: String(err?.message || err) };
      }
      try {
        const limit = entity === "metrics" ? 200 : entity === "actions" ? 150 : 80;
        queries[entity] = await client.callTool("ngfx_query", { artifactId, from: entity, limit });
      } catch (err) {
        queries[entity] = { error: String(err?.message || err) };
      }
    }

    const summary = {
      schema: "eengine-nsight-artifact-analysis-v1",
      generatedAt: new Date().toISOString(),
      artifactPath: isPath ? artifactPathOrId : openInfo?.path || null,
      artifactId,
      openInfo,
      description: desc,
      entities,
      schemas,
      queries
    };
    const outPath = path.join(outDir, "nsight_artifact_analysis.json");
    fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
    return { summary, outPath };
  } finally {
    if (tempAsciiCopy) {
      try { fs.rmSync(tempAsciiCopy, { recursive: true, force: true }); } catch {}
    }
  }
}

export async function captureNsightSession({
  activity = "trace",
  targetUrl,
  outDir,
  settleSec = 14,
  frames = 1,
  width = 1280,
  height = 720,
  chromeExe = DEFAULT_CHROME,
  label = "eengine"
}) {
  // Nsight tools prefer ASCII-clean output directories on Windows!
  fs.mkdirSync(outDir, { recursive: true });
  const asciiWorkDir = path.join(
    process.env.LOCALAPPDATA || "C:/Users/ooco/AppData/Local",
    "Temp",
    `eengine-nsight-${label}-${Date.now()}`
  );
  fs.mkdirSync(asciiWorkDir, { recursive: true });
  const profileDir = path.join(asciiWorkDir, "chrome-profile");
  fs.mkdirSync(profileDir, { recursive: true });

  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `nsight-${activity}-${label}`, waitMs: 120_000 });
  const client = new NsightWorkflowClient(17665 + Math.floor(Math.random() * 200));
  try {
    await client.start();
    const manifest = await client.callTool("ngfx_get_api_manifest", {});
    // `--in-process-gpu` keeps Chrome's D3D12 WebGPU device inside the Nsight-injected main process!
    const chromeArgs = [
      `--user-data-dir=${profileDir}`,
      "--in-process-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--window-size=${width},${height}`,
      ...DAWN_DEBUG_CHROME_ARGS,
      targetUrl
    ];

    const tm = loadToolchainManifest();
    const ngfxExe = path.join(tm.nsightGraphics.hostDir, "ngfx.exe");
    const cliExe = activity === "trace" ? ngfxExe : tm.nsightGraphics.ngfxCapture;
    const startAfterMs = Math.max(4000, Math.round(settleSec * 1000));
    // IMPORTANT: Chrome WebGPU (Dawn D3D12) hands off frames to Chrome's D3D11/DirectComposition
    // compositor via shared textures rather than calling D3D12 IDXGISwapChain::Present().
    // Therefore `--start-after-ms` + `--max-duration-ms` (time-windowed trace) reliably captures
    // full Dawn D3D12 command lists without ever stalling on D3D12 Present() frame counters!
    const traceDurationMs = Math.max(80, Math.min(400, (Number(frames) || 2) * 55));
    const cliArgs = activity === "trace"
      ? [
          "--activity", "GPU Trace Profiler",
          "--output-dir", asciiWorkDir,
          "--start-after-ms", String(startAfterMs),
          "--max-duration-ms", String(traceDurationMs),
          "--exe", chromeExe,
          "--args", chromeArgs.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ")
        ]
      : [
          "--exe", chromeExe,
          "--output-dir", asciiWorkDir,
          "--capture-countdown-timer", String(startAfterMs),
          "--frame-count", String(Math.max(1, Number(frames) || 1)),
          "--terminate-after-capture",
          "--no-bundle-replayer",
          "--args", chromeArgs.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ")
        ];

    console.log(`[nsight] Launching ${path.basename(cliExe)} (${activity}, startAfterMs=${startAfterMs}, durMs=${traceDurationMs}) -> ${targetUrl}`);
    const child = spawn(cliExe, cliArgs, { stdio: ["ignore", "pipe", "pipe"] });
    let cliOut = "";
    child.stdout.on("data", (d) => { cliOut += d.toString(); });
    child.stderr.on("data", (d) => { cliOut += d.toString(); });
    const cliTimeoutMs = Math.max(90_000, (settleSec + 75) * 1000);
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve();
      }, cliTimeoutMs);
      child.on("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });

    const found = [];
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        if (ent.name === "chrome-profile") continue;
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (/\.(ngfx-gputrace|ngfx-capture|nv-gpudmp)$/i.test(ent.name)) found.push(p);
      }
    };
    walk(asciiWorkDir);
    const acquisition = { cliExe, cliLogTail: cliOut.slice(-1600), foundFiles: found };
    const artifactPath = found[0] || null;
    if (!artifactPath) {
      throw new Error(`Nsight CLI produced no trace/capture file. CLI log:\n${cliOut.slice(-1200)}`);
    }

    console.log(`[nsight] Trace/capture produced: ${artifactPath} -> querying via ngfx-mcp...`);
    const analysis = await analyzeNsightArtifact(client, artifactPath, outDir, true);

    const copiedFiles = [];
    const copyWalk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        if (ent.name === "chrome-profile") continue;
        const src = path.join(d, ent.name);
        if (ent.isDirectory()) copyWalk(src);
        else {
          const dst = path.join(outDir, ent.name);
          fs.copyFileSync(src, dst);
          copiedFiles.push(dst);
        }
      }
    };
    copyWalk(asciiWorkDir);

    const receipt = {
      schema: "eengine-nsight-capture-receipt-v1",
      generatedAt: new Date().toISOString(),
      activity,
      captureMethod: "ngfx-cli-plus-mcp-analyze",
      targetUrl,
      manifestVersion: manifest?.apiVersion || manifest?.version || null,
      acquisition,
      copiedFiles,
      analysisPath: analysis?.outPath || null,
      entitiesDiscovered: analysis?.summary?.entities || []
    };
    const receiptPath = path.join(outDir, `nsight_${activity}_receipt.json`);
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n", "utf8");
    return { receipt, receiptPath };
  } finally {
    await client.stop();
    try {
      fs.rmSync(asciiWorkDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
    lock.release();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const getFlag = (name, def = null) => {
    const idx = args.indexOf(name);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
  };

  if (cmd === "capture-trace" || cmd === "capture-frame") {
    const url = getFlag("--url");
    const out = path.resolve(getFlag("--out", path.join(REPO_ROOT, ".local", "validation", "nsight-capture")));
    const settleSec = Number(getFlag("--settle-sec", "14"));
    const frames = Number(getFlag("--frames", "1"));
    const label = getFlag("--label", "eengine");
    if (!url) throw new Error("Missing --url");
    const { receipt, receiptPath } = await captureNsightSession({
      activity: cmd === "capture-trace" ? "trace" : "capture",
      targetUrl: url,
      outDir: out,
      settleSec,
      frames,
      label
    });
    console.log(JSON.stringify({
      receiptPath,
      copiedFiles: receipt.copiedFiles,
      entitiesDiscovered: receipt.entitiesDiscovered,
      analysisPath: receipt.analysisPath
    }, null, 2));
  } else if (cmd === "analyze") {
    const file = path.resolve(getFlag("--file", ""));
    const out = path.resolve(getFlag("--out", path.dirname(file)));
    const client = new NsightWorkflowClient(17675);
    try {
      await client.start();
      const { summary, outPath } = await analyzeNsightArtifact(client, file, out, true);
      console.log(JSON.stringify({ outPath, entities: summary.entities }, null, 2));
    } finally {
      await client.stop();
    }
  } else {
    console.error("Usage: nsight-bridge.mjs <capture-trace|capture-frame|analyze> ...");
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err?.stack || err);
    process.exit(1);
  });
}
