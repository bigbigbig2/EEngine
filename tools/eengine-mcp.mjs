#!/usr/bin/env node
/**
 * EEngine Control Plane (ECP v1) — Zero-Dependency stdio JSON-RPC 2.0 MCP Server.
 *
 * Uses progressive disclosure (8 concise top-level tools) to keep agent context lean
 * while granting full access to all 6 ECP domains (session, camera, spatial, scene, visual, perf)
 * plus native MCP image content blocks for captures, contact sheets, and diff heatmaps.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { daemonRpc, pingDaemon, startDaemon, stopDaemon } from "./ecp/client.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

const SERVER_INFO = Object.freeze({
  name: "eengine-ecp",
  version: "2.0.0"
});

const MCP_TOOLS = [
  {
    name: "ecp_session",
    description:
      "Manage the live EEngine WebGPU session (open any integrated/module example with ?ecp=1, hot-reload preserving camera & lookdev, check status/health/logs, list examples, or stop daemon).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["open", "reload", "status", "health", "capabilities", "logs", "list_examples", "stop"]
        },
        target: { type: "string", description: "Example id (e.g. 'sponza', 'hello-cube', 'simready-warehouse') or URL" },
        width: { type: "number", description: "Viewport width in pixels (default 1280)" },
        height: { type: "number", description: "Viewport height in pixels (default 720)" },
        preserveState: { type: "boolean", description: "For reload: preserve camera & lookdev via Preset v2 (default true)" },
        hideUi: { type: "boolean", description: "Hide overlay chrome for clean viewport captures (default true)" },
        headed: { type: "boolean", description: "Launch visible browser window when starting daemon" },
        query: { type: "object", description: "Additional URL query params" }
      },
      required: ["action"]
    }
  },
  {
    name: "ecp_capture",
    description:
      "Capture a settled, UI-free PNG from the live WebGPU canvas along with exposure/histogram/flat-frame analysis and WebGPU health status.",
    inputSchema: {
      type: "object",
      properties: {
        debugView: { type: "string", description: "Optional RenderDebugView override (e.g. 'none', 'base-color', 'gi-diffuse', 'depth')" },
        settleFrames: { type: "number", description: "Frames to settle before capture (default 6)" },
        waitVsmClean: { type: "boolean", description: "Wait for VSM dirty/pending pages to drain" },
        hideUi: { type: "boolean", description: "Hide panels & director chrome (default true)" },
        outPath: { type: "string", description: "Optional output PNG path" }
      }
    }
  },
  {
    name: "ecp_contact_sheet",
    description:
      "Capture multiple RenderDebugView channels (default: final, base-color, shading-normal, roughness) and stitch them into a single labeled Contact Sheet PNG.",
    inputSchema: {
      type: "object",
      properties: {
        views: {
          type: "array",
          items: { type: "string" },
          description: "List of RenderDebugView ids (e.g. ['none','base-color','roughness','gi-diffuse'])"
        },
        columns: { type: "number" },
        tileWidth: { type: "number" },
        settleFrames: { type: "number" },
        outPath: { type: "string" }
      }
    }
  },
  {
    name: "ecp_diff",
    description:
      "Compare the live frame (or candidatePath) against a baseline PNG (e.g. Cycles render or previous commit). Returns SSIM, PSNR, MAE, changed-pixel % and a visual Diff Heatmap PNG.",
    inputSchema: {
      type: "object",
      properties: {
        baselinePath: { type: "string", description: "Path to baseline PNG" },
        candidatePath: { type: "string", description: "Optional candidate PNG path (omit to capture current live frame)" },
        heatmapPath: { type: "string", description: "Optional output heatmap PNG path" },
        threshold: { type: "number" },
        amplify: { type: "number" }
      },
      required: ["baselinePath"]
    }
  },
  {
    name: "ecp_inspect_pixel",
    description:
      "GPU Pixel Inspector, Spatial Pick (compatible with both scene-graph & cooked virtual-geometry scenes), and full-frame HDR NaN/Inf/firefly scanner (set scanAnomalies=true).",
    inputSchema: {
      type: "object",
      properties: {
        u: { type: "number", description: "Normalized horizontal coordinate 0..1 (default 0.5)" },
        v: { type: "number", description: "Normalized vertical coordinate 0..1 (default 0.5)" },
        x: { type: "number", description: "Optional integer pixel X" },
        y: { type: "number", description: "Optional integer pixel Y" },
        scanAnomalies: { type: "boolean", description: "If true, runs single-dispatch full-frame GPU HDR NaN/Inf/negative/firefly scan instead of single-pixel probe" },
        fireflyThreshold: { type: "number", description: "Luminance threshold for firefly detection when scanAnomalies=true (default 100)" }
      }
    }
  },
  {
    name: "ecp_lookdev",
    description:
      "Authoring & Lookdev controls: camera placement/orbit/frame_bounds/preset, light upsert/remove, material patching, lookdev/weather/post-process patching, scene inspection, undo/redo/checkpoints, and Preset v2 JSON or TypeScript code export.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", enum: ["camera", "scene"] },
        action: {
          type: "string",
          description:
            "camera: get|set|preset|orbit|frame_bounds|sweep_step; scene: inspect|mutate_node|upsert_light|remove_light|patch_material|patch_lookdev|mount_glb|checkpoint_save|checkpoint_restore|checkpoint_list|undo|redo|history|preset_export|preset_apply|export_code"
        },
        args: { type: "object", description: "Action-specific arguments" }
      },
      required: ["domain", "action"]
    }
  },
  {
    name: "ecp_perf",
    description:
      "Strict serial GPU performance profiling: single DevTools capture with hardware timestamps, A->B->B->A regression comparison, VRAM ResourceAccounting audit, or effect toggling.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["capture", "abba", "audit_memory", "set_effects"] },
        args: { type: "object", description: "Action-specific options (frames, warmup, profile, effectsA/effectsB, etc.)" }
      },
      required: ["action"]
    }
  },
  {
    name: "ecp_hotswap",
    description:
      "Fast in-place hot-swap for Tier 1 WGSL shaders and Tier 2 independent effect passes (~0.15-1.2s, preserves resident geometry/VT cache) with automatic safe state-preserving full-reload fallback for Tier 3/4 core/ABI edits and atomic rollback on WGSL syntax errors.",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional explicit repo-relative modified file paths (auto-detected from Vite moduleGraph when omitted)"
        },
        fallbackReload: { type: "boolean", description: "Auto-fallback to state-preserving session.reload for core/ABI edits (default true)" },
        forceReload: { type: "boolean", description: "Force full state-preserving reload (default false)" },
        settleFrames: { type: "number", description: "Rendered frames to wait after in-place swap (default 2)" }
      }
    }
  },
  {
    name: "ecp_audit",
    description:
      "Run EEngine ECP v2 5-layer rendering & architecture audit (cpu: Shader ISA VGPR/Spill + dependency-cruiser/knip; white-furnace: Stage 0 PBR energy conservation; gi-lab: Cycles AOV EXR vs EEngine HDR-FLIP + Top-5 1:1 microscopes + ColorVideoVDP; warehouse: Stage 3 AOV + temporal sweep + Perfetto Dawn trace + FrameGraph + VRAM soak; or full). Also supports live 'live_framegraph', 'live_pixel_full', and 'live_aov_stats' queries on the active session.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["live_framegraph", "live_pixel_full", "live_aov_stats", "cpu", "white-furnace", "gi-lab", "warehouse", "full"],
          description: "Audit mode to execute"
        },
        u: { type: "number", description: "Normalized X for live_pixel_full" },
        v: { type: "number", description: "Normalized Y for live_pixel_full" },
        channels: { type: "array", items: { type: "string" }, description: "AOV channels for live_aov_stats" },
        views: { type: "array", items: { type: "string" }, description: "gi-lab views (e.g. ['cornell','alcove','specular','thinwall'])" },
        outDir: { type: "string", description: "Optional output directory for offline/full audit packet" }
      },
      required: ["mode"]
    }
  },
  {
    name: "ecp_call",
    description:
      "Progressive-disclosure universal dispatcher for any ECP domain/action (pass domain='session', action='toolsets' to discover all actions; also supports pipeline.cook and visual.sweep_capture).",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string" },
        action: { type: "string" },
        args: { type: "object" }
      },
      required: ["domain", "action"]
    }
  }
];

function makeToolResult(data, imageBase64 = null) {
  const content = [];
  if (imageBase64) {
    content.push({
      type: "image",
      data: imageBase64,
      mimeType: "image/png"
    });
  }
  content.push({
    type: "text",
    text: JSON.stringify(data, null, 2)
  });
  return { content };
}

async function dispatchTool(name, args = {}) {
  switch (name) {
    case "ecp_session": {
      const action = args.action;
      if (action === "stop") {
        return makeToolResult(await stopDaemon());
      }
      if (action === "open") {
        const res = await daemonRpc(
          "session",
          "open",
          {
            target: args.target,
            width: args.width,
            height: args.height,
            hideUi: args.hideUi,
            query: args.query
          },
          { startOptions: { headed: Boolean(args.headed) } }
        );
        return makeToolResult(res);
      }
      if (action === "status") {
        const live = await pingDaemon();
        if (!live) {
          return makeToolResult({ daemonRunning: false });
        }
        const sessionStatus = live.ping.activeUrl
          ? await daemonRpc("session", "status", {}, { autoStart: false })
          : null;
        return makeToolResult({ daemonRunning: true, daemon: live.ping, session: sessionStatus });
      }
      return makeToolResult(await daemonRpc("session", action, args));
    }
    case "ecp_capture": {
      const res = await daemonRpc("visual", "capture", {
        ...args,
        returnBase64: true
      });
      const { base64, ...meta } = res;
      return makeToolResult(meta, base64 || null);
    }
    case "ecp_contact_sheet": {
      const res = await daemonRpc("visual", "contact_sheet", {
        ...args,
        returnBase64: true
      });
      const { base64, ...meta } = res;
      return makeToolResult(meta, base64 || null);
    }
    case "ecp_diff": {
      const res = await daemonRpc("visual", "diff", {
        ...args,
        returnBase64: true
      });
      const { base64, ...meta } = res;
      return makeToolResult(meta, base64 || null);
    }
    case "ecp_inspect_pixel": {
      if (args.scanAnomalies === true) {
        const res = await daemonRpc("visual", "scan_anomalies", {
          fireflyThreshold: args.fireflyThreshold
        });
        return makeToolResult(res);
      }
      const action = args.full === true ? "inspect_pixel_full" : "inspect_pixel";
      const res = await daemonRpc("visual", action, args);
      return makeToolResult(res);
    }
    case "ecp_audit": {
      const mode = args.mode;
      if (mode === "live_framegraph") {
        return makeToolResult(await daemonRpc("arch", "audit_framegraph", {}));
      }
      if (mode === "live_pixel_full") {
        return makeToolResult(await daemonRpc("visual", "inspect_pixel_full", { u: args.u ?? 0.5, v: args.v ?? 0.5 }));
      }
      if (mode === "live_aov_stats") {
        return makeToolResult(await daemonRpc("visual", "capture_aov_float", {
          channels: args.channels,
          includeBinary: false
        }));
      }
      const cliArgs = [path.join(REPO_ROOT, "tools", "diagnostics", "calibrate.mjs"), "--scene", args.scene || "lone-monk"];
      if (mode === "cycles" || mode === "full") {
        cliArgs.push("--render-cycles", "--split-direct");
      }
      if (Array.isArray(args.views) && args.views.length > 0) {
        cliArgs.push("--debug-views", args.views.join(","));
      }
      if (typeof args.outDir === "string" && args.outDir.length > 0) {
        cliArgs.push("--out", args.outDir);
      }
      const run = spawnSync(process.execPath, cliArgs, {
        cwd: REPO_ROOT,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        timeout: 900_000
      });
      if (run.status !== 0) {
        throw new Error(`ecp_audit(${mode}) failed (exit=${run.status}):\n${(run.stderr || run.stdout || "").slice(-2000)}`);
      }
      const match = (run.stdout || "").match(/CALIBRATE_DONE (.+)/);
      const packetPath = match ? match[1].trim() : null;
      return makeToolResult({
        ok: true,
        mode,
        packetPath,
        stdoutTail: (run.stdout || "").trim().slice(-2000)
      });
    }
    case "ecp_lookdev": {
      const res = await daemonRpc(args.domain, args.action, args.args || {});
      return makeToolResult(res);
    }
    case "ecp_perf": {
      const timeoutMs = args.action === "abba" ? 300000 : 180000;
      const res = await daemonRpc("perf", args.action, args.args || {}, { timeoutMs });
      return makeToolResult(res);
    }
    case "ecp_hotswap": {
      const res = await daemonRpc("dev", "hot_swap", args);
      return makeToolResult(res);
    }
    case "ecp_call": {
      const res = await daemonRpc(args.domain, args.action, args.args || {});
      if (res && typeof res === "object" && typeof res.base64 === "string") {
        const { base64, ...meta } = res;
        return makeToolResult(meta, base64);
      }
      return makeToolResult(res);
    }
    default:
      throw new Error(`Unknown MCP tool '${name}'`);
  }
}

// ── Minimal, Spec-Compliant JSON-RPC 2.0 stdio Transport (supports both LSP headers and NDJSON) ──

let transportMode = "ndjson";

function writeMessage(msg) {
  const json = JSON.stringify(msg);
  if (transportMode === "content-length") {
    const len = Buffer.byteLength(json, "utf8");
    process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + "\n");
  }
}

async function handleJsonRpc(message) {
  const { id, method, params } = message || {};
  if (!method) {
    return;
  }
  // Notifications have no id and require no response.
  const isNotification = id === undefined || id === null;
  try {
    let result;
    if (method === "initialize") {
      result = {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: {
          tools: { listChanged: false }
        },
        serverInfo: SERVER_INFO
      };
    } else if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return;
    } else if (method === "ping") {
      result = {};
    } else if (method === "tools/list") {
      result = { tools: MCP_TOOLS };
    } else if (method === "tools/call") {
      try {
        result = await dispatchTool(params?.name, params?.arguments || {});
      } catch (toolError) {
        result = {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: toolError instanceof Error ? toolError.message : String(toolError)
              })
            }
          ]
        };
      }
    } else {
      if (!isNotification) {
        writeMessage({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` }
        });
      }
      return;
    }

    if (!isNotification) {
      writeMessage({ jsonrpc: "2.0", id, result });
    }
  } catch (error) {
    if (!isNotification) {
      writeMessage({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error)
        }
      });
    }
  }
}

function startStdioServer() {
  let buffer = Buffer.alloc(0);

  const pump = () => {
    while (buffer.length > 0) {
      // Check for Content-Length framing first.
      const prefix = buffer.subarray(0, Math.min(32, buffer.length)).toString("ascii");
      if (/^Content-Length:/i.test(prefix)) {
        transportMode = "content-length";
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd < 0) {
          return;
        }
        const headerStr = buffer.subarray(0, headerEnd).toString("ascii");
        const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const bodyLen = Number(match[1]);
        const totalLen = headerEnd + 4 + bodyLen;
        if (buffer.length < totalLen) {
          return;
        }
        const bodyStr = buffer.subarray(headerEnd + 4, totalLen).toString("utf8");
        buffer = buffer.subarray(totalLen);
        try {
          void handleJsonRpc(JSON.parse(bodyStr));
        } catch (err) {
          process.stderr.write(`[eengine-mcp] invalid JSON frame: ${err.message}\n`);
        }
        continue;
      }

      // Otherwise parse newline-delimited JSON-RPC.
      const nl = buffer.indexOf(0x0a);
      if (nl < 0) {
        return;
      }
      const line = buffer.subarray(0, nl).toString("utf8").trim();
      buffer = buffer.subarray(nl + 1);
      if (!line) {
        continue;
      }
      try {
        void handleJsonRpc(JSON.parse(line));
      } catch (err) {
        process.stderr.write(`[eengine-mcp] invalid NDJSON line: ${err.message}\n`);
      }
    }
  };

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    pump();
  });
  process.stdin.on("end", () => {
    process.exit(0);
  });
}

// Export internals for unit testing without spawning stdio loop when imported.
export { MCP_TOOLS, dispatchTool, handleJsonRpc };

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replaceAll("\\", "/").split("/").pop());
if (isMain) {
  startStdioServer();
}
