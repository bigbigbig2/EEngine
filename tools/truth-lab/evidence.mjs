import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sourceIdentity } from "../diagnostics/lib/evidence-set.mjs";

// Keep one provenance mechanism for production performance and optical diagnostics.
// An identified run is observation, never product acceptance.
export function beginEvidence(repoRoot, args) {
  return {
    schema: "truth-lab-observation-v2",
    qualification: "OBSERVATION_NOT_PRODUCT_ACCEPTANCE",
    startedAt: new Date().toISOString(),
    implementation: sourceIdentity(repoRoot),
    renderSource: sourceIdentity(repoRoot, ["engine", "examples"]),
    args,
  };
}

export function endEvidence(repoRoot, evidence) {
  const end = sourceIdentity(repoRoot);
  const sameSource = JSON.stringify(end) === JSON.stringify(evidence.implementation);
  return { ...evidence, finishedAt: new Date().toISOString(), endImplementation: end, sameSource };
}

export function claimFreshDirectory(path) {
  // Refuse to replace any existing raw receipt, including failed runs.
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(path);
}

export function inputFile(path) {
  if (!existsSync(path)) return { status: "MISSING", path };
  const bytes = readFileSync(path);
  return { status: "PRESENT", path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function sceneInput(repoRoot, scene) {
  if (scene === "atrium") return { kind: "procedural-source-bound", scene };
  const base = join(repoRoot, ".local/assets", "blender-" + scene);
  return {
    kind: "local-cooked-manifest-bound",
    scene,
    metadata: inputFile(join(base, "scene-info.json")),
    release: inputFile(join(base, "release.json")),
    payloadHashes: "NOT_REHASHED",
  };
}

export async function runtimeEvidence(session) {
  return {
    chromeVersion: session.chromeVersion,
    ...(await session.page.evaluate(() => {
      const r = globalThis.__EENGINE_ECP__?.renderer;
      if (!r) throw new Error("renderer missing");
      const camera = globalThis.__EENGINE_ECP__?.camera;
      const scene = globalThis.__EENGINE_ECP__?.scene;
      const mem = r.memoryEvidence?.();
      return {
        frame: r.frame_count,
        adapter: r.adapter_info,
        features: [...r.device.features].sort(),
        dpr: window.devicePixelRatio,
        canvasSize: r.canvas ? [r.canvas.width, r.canvas.height] : null,
        renderScale: r.internal_resolution_scale,
        resolution: r.resolutionEvidence?.() ?? null,
        deviceLost: r.deviceLost,
        giSettings: r.globalIlluminationSettings,
        giEvidence: r.globalIlluminationEvidence?.(scene) ?? null,
        submission: r.frameSubmissionEvidence?.() ?? null,
        startup: r.initializationEvidence?.(scene) ?? null,
        resourceAccounting: mem ? { allocatedBytes: mem.allocatedBytes, transientPoolBytes: mem.transientPoolBytes, retiringBytes: mem.retiringBytes, vramGovernor: mem.vramGovernor } : null,
        reflectionSettings: r.screenSpaceReflectionsSettings,
        camera: camera ? {
          position: [camera.position.x, camera.position.y, camera.position.z],
          viewMatrix: Array.from(camera.viewMatrix),
          projection: Array.from(camera.projectionMatrix ?? []),
          fov: camera.fovDegrees,
          shift: [camera.shiftX ?? 0, camera.shiftY ?? 0],
        } : null,
      };
    })),
  };
}

export function validatePerfCapture(cap, requestedFrames) {
  // Missing/incomplete command samples cannot be replaced with scope or host time.
  const errors = [];
  if (cap.capturedFrames !== requestedFrames) errors.push("captured-frame-count");
  if (cap.completeGpuFrames !== requestedFrames) errors.push("complete-gpu-frame-count");
  if (cap.hasTimestampQuery !== true) errors.push("timestamp-query-required");
  const samples = cap.frameSamples?.commandMs;
  if (!Array.isArray(samples) || samples.length !== requestedFrames || samples.some((v) => !Number.isFinite(v) || v <= 0)) {
    errors.push("command-samples");
  }
  if (cap.gpuCommandMs?.count !== requestedFrames) errors.push("command-stats-count");
  return errors;
}
