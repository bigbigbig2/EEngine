/**
 * Programmatic & CLI client for the local WebGPU Inspector MCP server
 * (`.local/tools/webgpu-inspector/mcp-repo/index.js`).
 *
 * Keeps WebGPU API frame capture strictly on-demand (single-frame capture,
 * bounded VRAM for GTX 1650 Ti 4GB, serial GPU lock when invoked as CLI).
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..", "..");
export const MCP_ENTRY = path.join(REPO_ROOT, ".local", "tools", "webgpu-inspector", "mcp-repo", "index.js");

export class WebGpuInspectorMcpClient {
  #proc = null;
  #nextId = 1;
  #pending = new Map();
  #buf = "";
  #stderr = [];

  async start(envOverrides = {}) {
    if (!fs.existsSync(MCP_ENTRY)) {
      throw new Error(`WebGPU Inspector MCP server not found at ${MCP_ENTRY}`);
    }
    const capturesDir = path.join(REPO_ROOT, ".local", "diagnostics", "webgpu-inspector-captures");
    fs.mkdirSync(capturesDir, { recursive: true });
    this.#proc = spawn(process.execPath, [MCP_ENTRY], {
      cwd: path.dirname(MCP_ENTRY),
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        WEBGPU_BRIDGE_CAPTURES_DIR: capturesDir,
        ...envOverrides
      }
    });
    this.#proc.stdout.on("data", (chunk) => {
      this.#buf += chunk.toString("utf8");
      let nl;
      while ((nl = this.#buf.indexOf("\n")) >= 0) {
        const line = this.#buf.slice(0, nl).trim();
        this.#buf = this.#buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && this.#pending.has(msg.id)) {
            const { resolve, reject } = this.#pending.get(msg.id);
            this.#pending.delete(msg.id);
            if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else resolve(msg.result);
          }
        } catch {
          // Ignore non-JSON stderr leakage if any
        }
      }
    });
    this.#proc.stderr.on("data", (d) => {
      this.#stderr.push(d.toString("utf8"));
      if (this.#stderr.length > 64) this.#stderr.shift();
    });
    await new Promise((r) => setTimeout(r, 500));
    await this.#request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "eengine-diagnostics", version: "1.0.0" }
    });
    return this;
  }

  #request(method, params, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      if (!this.#proc) {
        reject(new Error("WebGPU Inspector MCP client not started"));
        return;
      }
      const id = this.#nextId++;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`WebGPU Inspector MCP timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        }
      });
      this.#proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async listTools() {
    const res = await this.#request("tools/list", {});
    return res.tools ?? [];
  }

  async callTool(name, args = {}, timeoutMs = 60000) {
    const res = await this.#request("tools/call", { name, arguments: args }, timeoutMs);
    if (res.isError) {
      const text = (res.content ?? []).map((c) => c.text ?? "").join("\n");
      throw new Error(`WebGPU Inspector tool '${name}' failed: ${text}`);
    }
    const text = (res.content ?? []).map((c) => c.text ?? "").join("\n").trim();
    try {
      return JSON.parse(text);
    } catch {
      return { text, rawContent: res.content };
    }
  }

  get recentLogs() {
    return this.#stderr.join("");
  }

  async stop() {
    if (!this.#proc) return;
    const p = this.#proc;
    this.#proc = null;
    try {
      p.kill("SIGTERM");
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function runCli() {
  const argv = process.argv.slice(2);
  const arg = (flag, def = null) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
  };
  const checkOnly = argv.includes("--check-tools");
  const rawUrl = arg("--url", "");
  const outPath = arg("--out", "");
  const waitMs = Number(arg("--wait-ms", "12000"));
  const headless = argv.includes("--headless");
  const payloads = arg("--payloads", "none");
  // On 144Hz displays with ExampleFramePacing (~20-60ms GPU frames), spanning ~8 rAF ticks
  // guarantees catching a full GPU-submitted frame rather than an idle pacing tick.
  const frames = Math.max(1, Number(arg("--frames", "8")));
  const passLabel = arg("--pass-label", "");
  const profilePasses = !argv.includes("--no-profile");
  const maxBufferSize = arg("--max-buffer-size", null);
  const maxTextureSize = arg("--max-texture-size", null);

  const client = new WebGpuInspectorMcpClient();
  let viteServer = null;
  try {
    await client.start();
    const tools = await client.listTools();
    if (checkOnly || !rawUrl) {
      const summary = {
        protocol: "eengine-webgpu-inspector-check-v1",
        mcpEntry: MCP_ENTRY,
        toolCount: tools.length,
        tools: tools.map((t) => t.name)
      };
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    const { acquireGpuLock } = await import("../ecp/gpu-lock.mjs");
    const lock = await acquireGpuLock({
      repoRoot: REPO_ROOT,
      owner: "webgpu-inspector-cli",
      waitMs: 0,
      command: `webgpu-inspector-client --url ${rawUrl}`
    });
    try {
      let targetUrl = rawUrl;
      if (rawUrl.startsWith("/")) {
        const { pathToFileURL } = await import("node:url");
        const viteMod = pathToFileURL(path.resolve(REPO_ROOT, "examples/node_modules/vite/dist/node/index.js")).href;
        const { createServer } = await import(viteMod);
        viteServer = await createServer({
          configFile: path.resolve(REPO_ROOT, "examples/vite.config.ts"),
          clearScreen: false,
          logLevel: "warn",
          server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null }
        });
        await viteServer.listen();
        targetUrl = `http://127.0.0.1:${viteServer.httpServer.address().port}${rawUrl}`;
      }

      const launched = await client.callTool("launch_browser", { url: targetUrl, headless }, 60000);
      await new Promise((r) => setTimeout(r, waitMs));
      const pages = await client.callTool("list_pages", {});
      const stats = await client.callTool("get_frame_stats", { durationMs: 1500 }).catch((e) => ({ error: e.message }));
      const capArgs = { frames, payloads, profilePasses };
      if (passLabel) capArgs.passLabel = passLabel;
      if (maxBufferSize !== null) capArgs.maxBufferSize = Number(maxBufferSize);
      if (maxTextureSize !== null) capArgs.maxTextureSize = Number(maxTextureSize);
      const cap = await client.callTool("capture_frames", capArgs, 60000).catch((e) => ({ error: e.message }));
      const summary = await client.callTool("get_capture_summary", { includeMethodCounts: true, includePasses: true, includeIssues: true }).catch((e) => ({ error: e.message }));
      const valErrors = await client.callTool("get_validation_errors", {}).catch((e) => ({ error: e.message }));
      const perf = await client.callTool("analyze_performance", {}).catch((e) => ({ error: e.message }));
      await client.callTool("close_browser", {}).catch(() => {});

      const report = {
        protocol: "eengine-webgpu-inspector-capture-v1",
        provenance: "actual_captured",
        url: targetUrl,
        payloads,
        profilePasses,
        launched,
        pages,
        frameStats: stats,
        capture: cap,
        summary,
        validationErrors: valErrors,
        performance: perf
      };
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(path.resolve(outPath), JSON.stringify(report, null, 2));
      }
      console.log(JSON.stringify(report, null, 2));
    } finally {
      if (viteServer) {
        viteServer.httpServer?.closeAllConnections?.();
        await Promise.race([viteServer.close(), new Promise((r) => setTimeout(r, 2000))]);
      }
      await lock.release();
    }
  } finally {
    await client.stop();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
