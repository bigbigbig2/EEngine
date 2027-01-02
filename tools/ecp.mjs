#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  REPO_ROOT,
  daemonRpc,
  pingDaemon,
  readDaemonState,
  startDaemon,
  stopDaemon
} from "./ecp/client.mjs";
import { readGpuLockStatus } from "./ecp/gpu-lock.mjs";
import { generatePresetTypeScript } from "./ecp/preset-codegen.mjs";

const USAGE = `EEngine Control Plane (ECP v1) CLI

Usage:
  node tools/ecp.mjs start [--headed] [--width 1280] [--height 720] [--idle-min 30]
  node tools/ecp.mjs status
  node tools/ecp.mjs stop
  node tools/ecp.mjs examples
  node tools/ecp.mjs open <example|url> [--width N] [--height N] [--query k=v] [--show-ui] [--wait-frames N] [--no-wait-surface] [--wait-settled] [--timeout-ms N]
  node tools/ecp.mjs reload [--no-preserve] [--wait-frames N] [--no-wait-surface] [--wait-settled] [--timeout-ms N]
  node tools/ecp.mjs hotswap [file1 file2 ...] [--no-fallback] [--full-reload] [--frames N]
  node tools/ecp.mjs logs [--clear] [--limit N]
  node tools/ecp.mjs capture [--out file.png] [--view <debugView>] [--frames N] [--wait-vsm] [--show-ui]
  node tools/ecp.mjs contact-sheet [--views a,b,c,d] [--out file.png] [--columns N] [--tile-width N]
  node tools/ecp.mjs diff <baseline.png> [candidate.png] [--out heatmap.png] [--threshold N] [--amplify N]
  node tools/ecp.mjs sweep --start-pos x,y,z --end-pos x,y,z --start-target x,y,z --end-target x,y,z [--steps 12] [--out file.png]
  node tools/ecp.mjs pick [u] [v] [--x px --y py]
  node tools/ecp.mjs pixel [u] [v] [--x px --y py]
  node tools/ecp.mjs pixel-pipeline [u] [v] [--x px --y py]
  node tools/ecp.mjs spatial-snapshot [--x px --y py] [--radius 24] [--max-probes 2048] [--max-cells 4096] [--out file.json]
  node tools/ecp.mjs scan-hdr [--threshold 100]
  node tools/ecp.mjs undo
  node tools/ecp.mjs redo
  node tools/ecp.mjs history
  node tools/ecp.mjs perf [--frames 32] [--warmup 8] [--profile daily|work|visibility]
  node tools/ecp.mjs abba <json-or-file.json>
  node tools/ecp.mjs memory
  node tools/ecp.mjs preset-export [out.json]
  node tools/ecp.mjs preset-apply <preset.json>
  node tools/ecp.mjs export-code [out.ts] [--mode standalone|preset] [--from preset.json] [--import-path path] [--fn name]
  node tools/ecp.mjs cook <input.glb> [--out dir] [--workers N] [--mount] [--mount-raw] [--auto-frame]
  node tools/ecp.mjs mount-cooked <release-dir|release.json> [--no-frame]
  node tools/ecp.mjs toolsets
  node tools/ecp.mjs call <domain> <action> [json-or-@file.json]
`;

function parseFlagList(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 0) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function parseVec3Flag(raw, name) {
  if (!raw || typeof raw !== "string") {
    throw new Error(`Missing required --${name} x,y,z`);
  }
  const parts = raw.split(",").map(Number);
  if (parts.length !== 3 || !parts.every(Number.isFinite)) {
    throw new Error(`Invalid --${name} '${raw}' (expected x,y,z)`);
  }
  return parts;
}

function parseJsonOrFile(raw) {
  if (!raw) {
    return {};
  }
  const trimmed = String(raw).trim();
  if (trimmed.startsWith("@")) {
    const filePath = path.resolve(process.cwd(), trimmed.slice(1));
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  }
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[") && fs.existsSync(trimmed)) {
    return JSON.parse(fs.readFileSync(trimmed, "utf8"));
  }
  return JSON.parse(trimmed);
}

function parseQueryFlag(raw) {
  if (!raw || typeof raw !== "string") {
    return undefined;
  }
  const query = {};
  for (const pair of raw.split("&")) {
    if (!pair) {
      continue;
    }
    const idx = pair.indexOf("=");
    if (idx < 0) {
      query[pair] = "1";
    } else {
      query[decodeURIComponent(pair.slice(0, idx))] = decodeURIComponent(pair.slice(idx + 1));
    }
  }
  return query;
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    console.log(USAGE);
    return;
  }
  const cmd = argv[0];
  const { positionals, flags } = parseFlagList(argv.slice(1));

  switch (cmd) {
    case "start": {
      const res = await startDaemon({
        headed: Boolean(flags.headed),
        port: flags.port ? Number(flags.port) : 0,
        vitePort: flags["vite-port"] ? Number(flags["vite-port"]) : 0,
        width: flags.width ? Number(flags.width) : 1280,
        height: flags.height ? Number(flags.height) : 720,
        idleMinutes: flags["idle-min"] !== undefined ? Number(flags["idle-min"]) : 30,
        chrome: typeof flags.chrome === "string" ? flags.chrome : undefined
      });
      printJson({
        alreadyRunning: res.alreadyRunning,
        pid: res.state.pid,
        url: res.state.url,
        viteOrigin: res.state.viteOrigin,
        chromeVersion: res.state.chromeVersion,
        headed: res.state.headed,
        viewport: res.state.viewport
      });
      return;
    }
    case "stop": {
      printJson(await stopDaemon());
      return;
    }
    case "status": {
      const live = await pingDaemon();
      const gpuLock = readGpuLockStatus(REPO_ROOT);
      if (!live) {
        printJson({
          daemonRunning: false,
          staleState: Boolean(readDaemonState()),
          gpuLock
        });
        return;
      }
      let session = null;
      if (live.ping.activeUrl) {
        try {
          session = await daemonRpc("session", "status", {}, { autoStart: false });
        } catch {
          session = null;
        }
      }
      printJson({
        daemonRunning: true,
        daemon: live.ping,
        gpuLock,
        session
      });
      return;
    }
    case "examples": {
      printJson(await daemonRpc("session", "list_examples", {}));
      return;
    }
    case "open": {
      const target = positionals[0] || "hello-cube";
      const result = await daemonRpc("session", "open", {
        target,
        width: flags.width ? Number(flags.width) : undefined,
        height: flags.height ? Number(flags.height) : undefined,
        query: parseQueryFlag(flags.query),
        hideUi: flags["show-ui"] ? false : true,
        waitFrames: flags["wait-frames"] ? Number(flags["wait-frames"]) : undefined,
        waitSurface: flags["no-wait-surface"] ? false : true,
        waitSettled: Boolean(flags["wait-settled"]),
        timeoutMs: flags["timeout-ms"] ? Number(flags["timeout-ms"]) : undefined
      });
      printJson(result);
      return;
    }
    case "reload": {
      const result = await daemonRpc("session", "reload", {
        preserveState: !flags["no-preserve"],
        waitFrames: flags["wait-frames"] ? Number(flags["wait-frames"]) : undefined,
        waitSurface: flags["no-wait-surface"] ? false : true,
        waitSettled: Boolean(flags["wait-settled"]),
        timeoutMs: flags["timeout-ms"] ? Number(flags["timeout-ms"]) : undefined
      });
      printJson(result);
      return;
    }
    case "hotswap": {
      const result = await daemonRpc("dev", "hot_swap", {
        files: positionals.length > 0 ? positionals : undefined,
        fallbackReload: flags["no-fallback"] ? false : true,
        forceReload: Boolean(flags["full-reload"]),
        settleFrames: flags.frames ? Number(flags.frames) : undefined,
        preserveState: !flags["no-preserve"]
      });
      printJson(result);
      return;
    }
    case "logs": {
      const result = await daemonRpc("session", "logs", {
        clear: Boolean(flags.clear),
        limit: flags.limit ? Number(flags.limit) : undefined
      });
      printJson(result);
      return;
    }
    case "capture": {
      const result = await daemonRpc("visual", "capture", {
        outPath: typeof flags.out === "string" ? flags.out : undefined,
        debugView: typeof flags.view === "string" ? flags.view : undefined,
        settleFrames: flags.frames ? Number(flags.frames) : undefined,
        waitVsmClean: Boolean(flags["wait-vsm"]),
        hideUi: flags["show-ui"] ? false : true
      });
      printJson(result);
      return;
    }
    case "contact-sheet": {
      const views =
        typeof flags.views === "string"
          ? flags.views.split(",").map((s) => s.trim()).filter(Boolean)
          : undefined;
      const result = await daemonRpc("visual", "contact_sheet", {
        views,
        outPath: typeof flags.out === "string" ? flags.out : undefined,
        columns: flags.columns ? Number(flags.columns) : undefined,
        tileWidth: flags["tile-width"] ? Number(flags["tile-width"]) : undefined,
        settleFrames: flags.frames ? Number(flags.frames) : undefined
      });
      printJson(result);
      return;
    }
    case "diff": {
      const baselinePath = positionals[0];
      if (!baselinePath) {
        throw new Error("Usage: node tools/ecp.mjs diff <baseline.png> [candidate.png]");
      }
      const result = await daemonRpc("visual", "diff", {
        baselinePath,
        candidatePath: positionals[1],
        heatmapPath: typeof flags.out === "string" ? flags.out : undefined,
        threshold: flags.threshold ? Number(flags.threshold) : undefined,
        amplify: flags.amplify ? Number(flags.amplify) : undefined
      });
      printJson(result);
      return;
    }
    case "sweep": {
      const result = await daemonRpc("visual", "sweep_capture", {
        startPos: parseVec3Flag(flags["start-pos"], "start-pos"),
        endPos: parseVec3Flag(flags["end-pos"], "end-pos"),
        startTarget: parseVec3Flag(flags["start-target"], "start-target"),
        endTarget: parseVec3Flag(flags["end-target"], "end-target"),
        steps: flags.steps ? Number(flags.steps) : 12,
        outPath: typeof flags.out === "string" ? flags.out : undefined
      });
      printJson(result);
      return;
    }
    case "pick":
    case "pixel":
    case "pixel-pipeline": {
      const args = {};
      if (flags.x !== undefined && flags.y !== undefined) {
        args.x = Number(flags.x);
        args.y = Number(flags.y);
      } else {
        args.u = positionals[0] !== undefined ? Number(positionals[0]) : 0.5;
        args.v = positionals[1] !== undefined ? Number(positionals[1]) : 0.5;
      }
      const result =
        cmd === "pick"
          ? await daemonRpc("spatial", "pick", args)
          : cmd === "pixel-pipeline"
            ? await daemonRpc("visual", "inspect_pixel_pipeline", args)
            : await daemonRpc("visual", "inspect_pixel", args);
      printJson(result);
      return;
    }
    case "spatial-snapshot": {
      const args = {
        radius: flags.radius ? Number(flags.radius) : 24,
        maxProbes: flags["max-probes"] ? Number(flags["max-probes"]) : 2048,
        maxCells: flags["max-cells"] ? Number(flags["max-cells"]) : 4096
      };
      if (flags.x !== undefined && flags.y !== undefined) {
        args.x = Number(flags.x);
        args.y = Number(flags.y);
      } else if (positionals.length >= 2) {
        args.u = Number(positionals[0]);
        args.v = Number(positionals[1]);
      }
      const result = await daemonRpc("visual", "spatial_snapshot", args);
      if (typeof flags.out === "string") {
        fs.mkdirSync(path.dirname(path.resolve(flags.out)), { recursive: true });
        fs.writeFileSync(path.resolve(flags.out), JSON.stringify(result, null, 2));
        printJson({ saved: path.resolve(flags.out), worldProbes: result.worldProbes?.returned ?? 0, surfaceVoxels: result.surfaceVoxels?.returned ?? 0 });
      } else {
        printJson(result);
      }
      return;
    }
    case "scan-hdr": {
      printJson(
        await daemonRpc("visual", "scan_anomalies", {
          fireflyThreshold: flags.threshold ? Number(flags.threshold) : undefined
        })
      );
      return;
    }
    case "undo": {
      printJson(await daemonRpc("scene", "undo", {}));
      return;
    }
    case "redo": {
      printJson(await daemonRpc("scene", "redo", {}));
      return;
    }
    case "history": {
      printJson(await daemonRpc("scene", "history", {}));
      return;
    }
    case "perf": {
      const result = await daemonRpc("perf", "capture", {
        frames: flags.frames ? Number(flags.frames) : 32,
        warmup: flags.warmup ? Number(flags.warmup) : 8,
        profile: typeof flags.profile === "string" ? flags.profile : "daily"
      });
      printJson(result);
      return;
    }
    case "abba": {
      const config = parseJsonOrFile(positionals[0]);
      const result = await daemonRpc("perf", "abba", config, { timeoutMs: 300000 });
      printJson(result);
      return;
    }
    case "memory": {
      printJson(await daemonRpc("perf", "audit_memory", {}));
      return;
    }
    case "preset-export": {
      const preset = await daemonRpc("scene", "preset_export", {});
      if (positionals[0]) {
        const outPath = path.isAbsolute(positionals[0])
          ? positionals[0]
          : path.resolve(process.cwd(), positionals[0]);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, JSON.stringify(preset, null, 2) + "\n", "utf8");
        printJson({ exported: true, path: outPath, schema: preset.schema, example: preset.example });
      } else {
        printJson(preset);
      }
      return;
    }
    case "preset-apply": {
      if (!positionals[0]) {
        throw new Error("Usage: node tools/ecp.mjs preset-apply <preset.json>");
      }
      const preset = parseJsonOrFile(positionals[0]);
      printJson(await daemonRpc("scene", "preset_apply", { preset }));
      return;
    }
    case "export-code": {
      const mode = flags.mode === "preset" ? "preset" : "standalone";
      const engineImportPath = typeof flags["import-path"] === "string" ? flags["import-path"] : undefined;
      const devtoolsImportPath = typeof flags["devtools-import-path"] === "string" ? flags["devtools-import-path"] : undefined;
      const functionName = typeof flags.fn === "string" ? flags.fn : undefined;
      const outPath = positionals[0]
        ? path.isAbsolute(positionals[0])
          ? positionals[0]
          : path.resolve(process.cwd(), positionals[0])
        : null;
      if (typeof flags.from === "string") {
        const preset = parseJsonOrFile(flags.from);
        const generated = generatePresetTypeScript(preset, {
          mode,
          engineImportPath,
          devtoolsImportPath,
          functionName
        });
        if (outPath) {
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, generated.code, "utf8");
          printJson({
            exported: true,
            mode: generated.mode,
            path: outPath,
            lineCount: generated.lineCount,
            byteLength: generated.byteLength
          });
        } else {
          process.stdout.write(generated.code);
        }
        return;
      }
      const res = await daemonRpc("scene", "export_code", {
        mode,
        outPath: outPath ?? undefined,
        engineImportPath,
        devtoolsImportPath,
        functionName
      });
      if (!outPath && typeof res.code === "string") {
        process.stdout.write(res.code);
      } else {
        printJson(res);
      }
      return;
    }
    case "cook": {
      if (!positionals[0]) {
        throw new Error("Usage: node tools/ecp.mjs cook <input.glb> [--out dir] [--workers N] [--mount] [--mount-raw] [--auto-frame]");
      }
      const result = await daemonRpc(
        "pipeline",
        "cook",
        {
          input: positionals[0],
          outputDir: typeof flags.out === "string" ? flags.out : undefined,
          workers: flags.workers ? Number(flags.workers) : undefined,
          mount: Boolean(flags.mount),
          mountMode: flags["mount-raw"] ? "glb" : "cooked",
          autoFrame: flags["auto-frame"] !== undefined ? Boolean(flags["auto-frame"]) : true
        },
        { timeoutMs: 600000 }
      );
      printJson(result);
      return;
    }
    case "mount-cooked": {
      if (!positionals[0]) {
        throw new Error("Usage: node tools/ecp.mjs mount-cooked <release-dir|release.json> [--no-frame]");
      }
      const result = await daemonRpc("scene", "mount_cooked", {
        url: positionals[0],
        autoFrame: !flags["no-frame"]
      });
      printJson(result);
      return;
    }
    case "toolsets": {
      printJson(await daemonRpc("session", "toolsets", {}));
      return;
    }
    case "call": {
      const [domain, action, rawArgs] = positionals;
      if (!domain || !action) {
        throw new Error("Usage: node tools/ecp.mjs call <domain> <action> [json-or-@file.json]");
      }
      const args = parseJsonOrFile(rawArgs);
      printJson(await daemonRpc(domain, action, args));
      return;
    }
    default:
      throw new Error(`Unknown ECP command '${cmd}'. Run with --help for usage.`);
  }
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  process.exit(1);
});
