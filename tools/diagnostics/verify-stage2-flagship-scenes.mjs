#!/usr/bin/env node
/**
 * Stage 2 Closure — Reproducible Flagship 4-Scene Strict WebGPU Core-8 Hardware Verification Runner.
 *
 * Strictly serial via machine GPU lock (`tools/ecp/gpu-lock.mjs`). Writes screenshots and verbose
 * per-scene artifacts to `--out <dir>` (defaults to OS temp dir so Git is never polluted by binaries).
 *
 * Usage:
 *   node tools/diagnostics/verify-stage2-flagship-scenes.mjs --scene <sponza|lone-monk|classroom|barcelona|all> [--out <dir>] [--skip-debug-views]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "../..");
const { acquireGpuLock } = await import(pathToFileURL(path.join(REPO_ROOT, "tools/ecp/gpu-lock.mjs")).href);
const { openSession } = await import(pathToFileURL(path.join(REPO_ROOT, "tools/diagnostics/browser/session.mjs")).href);

const SCENES = {
  sponza: {
    url: "/integrated/sponza/index.html?ecp=1&renderScale=1&view=atrium",
    viewport: [1920, 1080],
    warmupFrames: 30,
    extraProbes: [
      { name: "arch-shadow-left", x: 280, y: 560 },
      { name: "atrium-floor", x: 960, y: 880 }
    ],
    debugViews: [
      "base-color",
      "shading-normal",
      "depth",
      "direct-diffuse",
      "direct-specular",
      "sun-shadow-visibility",
      "indirect-diffuse",
      "indirect-specular",
      "gi-validity",
      "optical-classification"
    ]
  },
  "lone-monk": {
    url: "/blender-scenes/index.html?ecp=1&renderScale=1&scene=lone-monk&view=cam.001&fixedExposure=1",
    viewport: [1440, 1080],
    warmupFrames: 30,
    extraProbes: [
      { name: "vault-ceiling-center", x: 720, y: 160 },
      { name: "vault-ceiling-left", x: 460, y: 200 },
      { name: "interior-wall-right", x: 1120, y: 540 }
    ],
    debugViews: [
      "base-color",
      "shading-normal",
      "depth",
      "direct-diffuse",
      "direct-specular",
      "sun-shadow-visibility",
      "indirect-diffuse",
      "indirect-specular",
      "gi-validity",
      "optical-classification"
    ]
  },
  classroom: {
    url: "/blender-scenes/index.html?ecp=1&renderScale=1&scene=classroom&view=renderCam&fixedExposure=1",
    viewport: [1920, 1080],
    warmupFrames: 40,
    extraProbes: [
      { name: "ceiling-beam", x: 700, y: 180 },
      { name: "sunlit-wall-right", x: 1480, y: 450 }
    ],
    debugViews: ["base-color", "shading-normal", "direct-diffuse", "indirect-diffuse", "gi-validity"]
  },
  barcelona: {
    url: "/blender-scenes/index.html?ecp=1&renderScale=1&scene=barcelona&view=Camera&fixedExposure=1",
    viewport: [1280, 720],
    warmupFrames: 45,
    extraProbes: [
      { name: "roof-underside", x: 640, y: 210 },
      { name: "sunlit-travertine-left", x: 200, y: 310 }
    ],
    debugViews: ["base-color", "shading-normal", "direct-diffuse", "indirect-diffuse", "gi-validity"]
  }
};

function checkGpu(label) {
  const raw = execFileSync(
    "nvidia-smi.exe",
    ["--query-gpu=memory.used,memory.total,utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"],
    { encoding: "utf8", timeout: 5000, windowsHide: true }
  ).trim();
  const parts = raw.split(",").map((s) => Number(s.trim()));
  const freeGB = Number((os.freemem() / 2 ** 30).toFixed(2));
  const entry = {
    label,
    vramUsedMiB: parts[0],
    vramTotalMiB: parts[1],
    gpuUtilPct: parts[2],
    tempC: parts[3],
    freeRamGB: freeGB
  };
  if (parts[0] > 3850 || parts[3] > 84 || freeGB < 1.5) {
    throw new Error(`GPU/Host safety stop at ${label}: ${JSON.stringify(entry)}`);
  }
  return entry;
}

async function waitSceneReady(page, warmupFrames, timeoutMs = 180000) {
  let qualifiedFrame = null;
  const deadline = performance.now() + timeoutMs;
  let last = null;
  while (performance.now() < deadline) {
    last = await page.evaluate(() => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b?.renderer;
      if (!r) return { attached: false, rendered: 0 };
      if (!globalThis.__STAGE2_GPU_ERR_HOOKED && r.device) {
        globalThis.__STAGE2_GPU_ERR_HOOKED = true;
        globalThis.__STAGE2_GPU_ERRORS = [];
        r.device.addEventListener("uncapturederror", (ev) => {
          globalThis.__STAGE2_GPU_ERRORS.push(String(ev.error?.message ?? ev.error));
        });
      }
      const q = r.pipelinePreparationEvidence();
      const ref = b.scene ? r.sceneRefinementEvidence(b.scene) : null;
      const tr = b.scene ? r.transportAvailability(b.scene) : null;
      const demoRep =
        typeof globalThis.sponzaDemo?.report === "function"
          ? globalThis.sponzaDemo.report()
          : typeof globalThis.blenderDemo?.report === "function"
            ? globalThis.blenderDemo.report()
            : null;
      return {
        attached: true,
        rendered: r.frameSubmissionEvidence().renderedFrameCount,
        materialCompleted: ref ? ref.firstCompletedAtMs != null : true,
        refPhase: ref?.phase ?? null,
        queued: q.queued,
        active: q.active,
        failed: q.failed,
        deviceLost: r.deviceLost,
        maxStorage: r.device?.limits?.maxStorageBuffersPerShaderStage ?? null,
        transport: tr,
        demoFailure: demoRep?.failure ?? null,
        demoPhase: demoRep?.phase ?? null,
        demoGpuErrors: demoRep?.gpuErrors ?? [],
        gpuErrors: [...(globalThis.__STAGE2_GPU_ERRORS ?? [])]
      };
    });
    if (last.gpuErrors?.length || last.demoGpuErrors?.length) {
      throw new Error(
        `WebGPU uncapturederror: ${[...(last.gpuErrors ?? []), ...(last.demoGpuErrors ?? [])].join(" | ")}`
      );
    }
    if (last.deviceLost || last.failed || last.demoFailure) {
      throw new Error(`Device lost or pipeline failed: ${JSON.stringify(last)}`);
    }
    if (last.transport?.missing?.length) {
      throw new Error(`Transport availability missing: ${last.transport.missing.join("; ")}`);
    }
    const ready = last.attached && last.rendered >= 4 && last.materialCompleted && !last.queued && !last.active;
    if (!ready) {
      qualifiedFrame = null;
    } else if (qualifiedFrame === null) {
      qualifiedFrame = last.rendered;
    }
    if (ready && qualifiedFrame !== null && last.rendered >= qualifiedFrame + warmupFrames) {
      return last;
    }
    await page.waitForTimeout(250);
  }
  throw new Error(`Scene readiness timeout after ${timeoutMs}ms: ${JSON.stringify(last)}`);
}

async function waitDebugViewFrames(page, minDelta = 3, timeoutMs = 45000) {
  const start = await page.evaluate(
    () => globalThis.__EENGINE_ECP__.renderer.frameSubmissionEvidence().renderedFrameCount
  );
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    await page.evaluate(async () => {
      const r = globalThis.__EENGINE_ECP__?.renderer;
      if (typeof r?.waitForPendingPipelines === "function") await r.waitForPendingPipelines();
    });
    const st = await page.evaluate(() => {
      const r = globalThis.__EENGINE_ECP__.renderer;
      const q = r.pipelinePreparationEvidence();
      return {
        rendered: r.frameSubmissionEvidence().renderedFrameCount,
        queued: q.queued,
        active: q.active,
        failed: q.failed,
        deviceLost: r.deviceLost,
        gpuErrors: [...(globalThis.__STAGE2_GPU_ERRORS ?? [])]
      };
    });
    if (st.deviceLost || st.failed || st.gpuErrors.length > 0) {
      throw new Error(`Debug view GPU/pipeline error: ${JSON.stringify(st)}`);
    }
    if (!st.queued && !st.active && st.rendered >= start + minDelta) {
      return st;
    }
    await page.waitForTimeout(100);
  }
  throw new Error("Timed out waiting for debug view render");
}

async function runSingleScene(sceneId, baseOutDir, skipDebugViews) {
  const cfg = SCENES[sceneId];
  if (!cfg) {
    throw new Error(`Unknown scene: ${sceneId}`);
  }
  const outDir = path.join(baseOutDir, sceneId);
  fs.mkdirSync(outDir, { recursive: true });

  const hostLog = [];
  const result = {
    sceneId,
    url: cfg.url,
    viewport: cfg.viewport,
    status: "running",
    error: null,
    core8: null,
    readiness: null,
    memory: null,
    perfCapture: null,
    hdrAnomalies: null,
    centerPixel: null,
    extraProbes: {},
    sharedWorkspace: null,
    debugViews: [],
    consoleErrors: [],
    gpuUncapturedErrors: [],
    hostLog
  };

  try {
    hostLog.push(checkGpu(`${sceneId}:before-launch`));
    const session = await openSession({ viewport: cfg.viewport });
    try {
      await session.page.goto(`${session.origin}${cfg.url}`, { waitUntil: "domcontentloaded", timeout: 90000 });
      const ready = await waitSceneReady(session.page, cfg.warmupFrames);
      result.readiness = ready;
      hostLog.push(checkGpu(`${sceneId}:after-warmup`));

      const hwInfo = await session.page.evaluate(() => {
        const b = globalThis.__EENGINE_ECP__;
        const r = b.renderer;
        const audit = r.inspectAuditProducts?.() ?? null;
        return {
          maxStorageBuffersPerShaderStage: r.device.limits.maxStorageBuffersPerShaderStage,
          maxStorageBufferBindingSize: r.device.limits.maxStorageBufferBindingSize,
          maxBufferSize: r.device.limits.maxBufferSize,
          features: [...r.device.features],
          resolution: r.resolutionEvidence(),
          graph: r.mainFrameGraphEvidence(),
          sharedWorkspace: r.graphics?.shared_traversal?.evidence?.() ?? null,
          gpuWorld: audit?.gpuWorld ?? r.graphics?.world_if_created?.productionSnapshot?.() ?? null,
          runtimePipelineAudit: audit?.runtimePipelineAudit ?? null,
          renderedFrameCount: r.frameSubmissionEvidence().renderedFrameCount,
          gpuUncapturedErrors: [...(globalThis.__STAGE2_GPU_ERRORS ?? [])]
        };
      });

      const rpa = hwInfo.runtimePipelineAudit;
      result.core8 = {
        maxStorageBuffersPerShaderStage: hwInfo.maxStorageBuffersPerShaderStage,
        strictCore8Compliant:
          hwInfo.maxStorageBuffersPerShaderStage === 8 && rpa?.core8Compliant === true,
        maxObservedStorageBuffersPerStage: rpa?.maxObservedStorageBuffersPerStage ?? null,
        maxExecutedStorageBuffersPerStage: rpa?.maxExecutedStorageBuffersPerStage ?? null,
        preparedPipelineCount: rpa?.preparedPipelineCount ?? 0,
        executedInLastFrameCount: rpa?.executedInLastFrameCount ?? 0,
        primaryVisibilityPipelineCount: rpa?.primaryVisibilityPipelineCount ?? 0,
        executedPrimaryVisibilityInLastFrameCount: rpa?.executedPrimaryVisibilityInLastFrameCount ?? 0,
        fragmentUavFree: rpa?.fragmentUavFree ?? false,
        hardwareEarlyZPreserved: rpa?.hardwareEarlyZPreserved ?? false,
        earlyZVerificationMethod: rpa?.earlyZVerificationMethod ?? null,
        earlyZNote: rpa?.earlyZNote ?? null,
        auditViolations: rpa?.violations ?? [],
        resolution: hwInfo.resolution,
        graphPassCount: hwInfo.graph?.passCount ?? hwInfo.graph?.passes?.length ?? null,
        renderedFrameCount: hwInfo.renderedFrameCount
      };
      result.sharedWorkspace = hwInfo.sharedWorkspace;
      result.gpuWorld = hwInfo.gpuWorld;
      result.runtimePipelineAudit = rpa;

      await session.ecp("visual", "set_ui_visible", { visible: false }).catch(() => {});
      await session.page.locator("canvas").first().screenshot({
        path: path.join(outDir, "production.png"),
        timeout: 30000
      });

      result.memory = await session.ecp("perf", "audit_memory", {});
      hostLog.push(checkGpu(`${sceneId}:after-memory-audit`));

      result.perfCapture = await session.ecp("perf", "capture", {
        frames: 30,
        warmup: 10,
        profile: "daily",
        includeDocument: false
      });
      if ((result.perfCapture?.completeGpuFrames ?? 0) < 10) {
        await waitDebugViewFrames(session.page, 15, 45000);
        result.perfCapture = await session.ecp("perf", "capture", {
          frames: 30,
          warmup: 10,
          profile: "daily",
          includeDocument: false
        });
      }
      hostLog.push(checkGpu(`${sceneId}:after-perf-capture`));

      result.hdrAnomalies = await session.ecp("visual", "scan_anomalies", {});
      result.centerPixel = await session.ecp("visual", "inspect_pixel_pipeline", {
        x: Math.floor(cfg.viewport[0] / 2),
        y: Math.floor(cfg.viewport[1] / 2)
      });
      for (const p of cfg.extraProbes ?? []) {
        result.extraProbes[p.name] = await session.ecp("visual", "inspect_pixel_pipeline", {
          x: p.x,
          y: p.y
        });
      }

      if (!skipDebugViews) {
        const viewDir = path.join(outDir, "views");
        fs.mkdirSync(viewDir, { recursive: true });
        for (const view of cfg.debugViews) {
          try {
            await session.ecp("visual", "set_debug_view", { view, preserveHistory: true });
            await waitDebugViewFrames(session.page, 3, 45000);
            const pngPath = path.join(viewDir, `${view}.png`);
            await session.page.locator("canvas").first().screenshot({ path: pngPath, timeout: 30000 });
            result.debugViews.push({ view, ok: true, file: pngPath });
          } catch (err) {
            result.debugViews.push({ view, ok: false, error: String(err?.message ?? err) });
          }
        }
        await session.ecp("visual", "set_debug_view", { view: "none", preserveHistory: true });
      }

      const finalErrs = await session.page.evaluate(() => ({
        gpuUncapturedErrors: [...(globalThis.__STAGE2_GPU_ERRORS ?? [])],
        deviceLost: globalThis.__EENGINE_ECP__?.renderer?.deviceLost ?? false,
        renderedFrameCount:
          globalThis.__EENGINE_ECP__?.renderer?.frameSubmissionEvidence?.()?.renderedFrameCount ?? 0
      }));
      result.gpuUncapturedErrors = finalErrs.gpuUncapturedErrors;
      result.finalRenderedFrameCount = finalErrs.renderedFrameCount;
      result.consoleErrors = [...session.consoleErrors];
      result.status =
        finalErrs.deviceLost ||
        finalErrs.gpuUncapturedErrors.length > 0 ||
        !result.core8.strictCore8Compliant ||
        !result.core8.hardwareEarlyZPreserved ||
        result.core8.executedInLastFrameCount <= 0
          ? "failed"
          : "passed";
      hostLog.push(checkGpu(`${sceneId}:done`));
    } finally {
      result.consoleErrors = [...session.consoleErrors];
      await session.close().catch(() => {});
    }
  } catch (err) {
    result.status = "failed";
    result.error = String(err?.stack ?? err?.message ?? err);
    try {
      hostLog.push(checkGpu(`${sceneId}:on-error`));
    } catch {}
  }

  const reportPath = path.join(outDir, "report.json");
  fs.writeFileSync(reportPath, JSON.stringify(result, null, 2));
  return {
    sceneId: result.sceneId,
    status: result.status,
    error: result.error,
    viewport: result.viewport,
    strictCore8: result.core8?.strictCore8Compliant ?? false,
    maxStorage: result.core8?.maxStorageBuffersPerShaderStage ?? null,
    maxObservedStorage: result.core8?.maxObservedStorageBuffersPerStage ?? null,
    maxExecutedStorage: result.core8?.maxExecutedStorageBuffersPerStage ?? null,
    preparedPipelines: result.core8?.preparedPipelineCount ?? 0,
    executedInLastFramePipelines: result.core8?.executedInLastFrameCount ?? 0,
    earlyZPreserved: result.core8?.hardwareEarlyZPreserved ?? false,
    earlyZVerificationMethod: result.core8?.earlyZVerificationMethod ?? null,
    renderedFrames: result.finalRenderedFrameCount ?? result.readiness?.rendered ?? 0,
    accountedTotalMiB: result.memory?.totalMiB ?? result.memory?.liveMiB ?? null,
    vramUsedPeakMiB: Math.max(...hostLog.map((x) => x.vramUsedMiB ?? 0)),
    gpuP50Ms: result.perfCapture?.gpuProductionUnionMs?.p50 ?? result.perfCapture?.gpuCommandMs?.p50 ?? null,
    gpuP95Ms: result.perfCapture?.gpuProductionUnionMs?.p95 ?? result.perfCapture?.gpuCommandMs?.p95 ?? null,
    transportP50Ms:
      result.perfCapture?.topScopes?.find((s) => s.owner === "UnifiedTransport")?.p50Ms ?? null,
    hdrAnomalies: result.hdrAnomalies
      ? {
          nan: result.hdrAnomalies.nanCount,
          inf: result.hdrAnomalies.infCount,
          neg: result.hdrAnomalies.negCount
        }
      : null,
    centerTransport: result.centerPixel?.transport ?? null,
    extraProbesTransport: Object.fromEntries(
      Object.entries(result.extraProbes).map(([k, v]) => [k, v?.transport ?? null])
    ),
    gpuUncapturedErrors: result.gpuUncapturedErrors,
    debugViewsOk: skipDebugViews
      ? "skipped"
      : `${result.debugViews.filter((v) => v.ok).length}/${result.debugViews.length}`,
    reportPath
  };
}

const sceneArgIdx = process.argv.indexOf("--scene");
const requestedScene = sceneArgIdx >= 0 && process.argv[sceneArgIdx + 1] ? process.argv[sceneArgIdx + 1] : "all";
const outArgIdx = process.argv.indexOf("--out");
const baseOutDir =
  outArgIdx >= 0 && process.argv[outArgIdx + 1]
    ? path.resolve(process.argv[outArgIdx + 1])
    : path.join(os.tmpdir(), "eengine-stage2-flagship-verify");
const skipDebugViews = process.argv.includes("--skip-debug-views");

const sceneList = requestedScene === "all" ? Object.keys(SCENES) : [requestedScene];

const lock = await acquireGpuLock({
  repoRoot: REPO_ROOT,
  owner: `stage2-flagship-${requestedScene}`,
  waitMs: 0,
  command: `verify-stage2-flagship-scenes.mjs --scene ${requestedScene}`
});

const summaries = [];
try {
  for (const sceneId of sceneList) {
    const summary = await runSingleScene(sceneId, baseOutDir, skipDebugViews);
    summaries.push(summary);
  }
} finally {
  await lock.release();
}

console.log(JSON.stringify({ scenes: summaries }, null, 2));
if (summaries.some((s) => s.status !== "passed")) {
  process.exitCode = 1;
}
