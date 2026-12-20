import { mat4Invert } from "../core/math/Mat4.js";
import { decodeVisibilityKey } from "../gpu/GpuVisibilityKeyAbi.js";
import type { PerspectiveCamera } from "../camera/PerspectiveCamera.js";
import type { Renderer } from "../render/pipeline/RendererCore.js";
import type { Scene } from "../scene/Scene.js";
import type { Node3D } from "../scene/Node3D.js";
import type { Mesh } from "../scene/Mesh.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import type { Light } from "../light/Light.js";
import { DirectionalLight } from "../light/DirectionalLight.js";
import { PointLight } from "../light/PointLight.js";
import { SpotLight } from "../light/SpotLight.js";
import { RectAreaLight } from "../light/RectAreaLight.js";
import {
  RENDER_DEBUG_VIEW_OPTIONS,
  getRenderDebugViewStatus,
  type RenderDebugView
} from "../debug/RenderDebugView.js";
import type { CaptureConditions, CaptureDocument } from "./CaptureSchema.js";
import { compareCaptures } from "./CaptureCompare.js";
import { gpuFrameIntervals, nativeScopeSummary } from "./FrameQueries.js";
import { prepareRendererProfile } from "./RendererInstrumentation.js";
import { summarizeSeries } from "./Statistics.js";
import type { ScreenSpaceReflectionResolution } from "../render/reflections/ScreenSpaceReflectionsSettings.js";
import { loadModel } from "../loaders/loadModel.js";
import { loadAssetRelease, type AssetReleaseScene } from "../loaders/loadAssetRelease.js";
import { lookupCameraControls } from "../camera/CameraControlsRegistry.js";
import {
  applyCameraPose,
  applyLightSpecToInstance,
  applyMaterialOverrideToMaterial,
  applyScenePresetV2,
  classifyLightKind,
  collectSceneMaterials,
  computeSceneWorldBounds,
  exportScenePresetV2,
  extractCameraPresetV2,
  serializeLightV2,
  type CameraControlsLike,
  type LightKindV2,
  type LightPresetV2,
  type MaterialOverrideV2,
  type ScenePresetV2,
  type Vec3Tuple
} from "./ScenePresetV2.js";

import { EcpAuditReadback, ECP_AOV_CHANNELS, ECP_PRODUCT_CATALOG } from "./EcpAuditReadback.js";
import { armCaptureOverrides, CAPTURE_OVERRIDE_IDS, clearCaptureOverrides } from "./CaptureOverrides.js";
import { armCaptureTaps, CAPTURE_TAP_IDS, clearCaptureTaps } from "./CaptureTaps.js";
import { setLightingTermsCapture } from "./LightingTermsCapture.js";
import { bakeSkyEquirect } from "./SkyEquirectBake.js";
import { physicalGroundSunIrradiance } from "../render/environment/PhysicalEnvironmentState.js";
import type { PhysicalEnvironmentRuntime } from "../render/environment/PhysicalEnvironmentRuntime.js";

export const ECP_PROTOCOL_VERSION = "2.0.0";

export interface EcpToolsetActionSpec {
  readonly action: string;
  readonly summary: string;
  readonly params?: Readonly<Record<string, string | undefined>>;
}

export interface EcpToolsetSpec {
  readonly domain: string;
  readonly description: string;
  readonly actions: readonly EcpToolsetActionSpec[];
}

export const ECP_TOOLSETS: readonly EcpToolsetSpec[] = Object.freeze([
  {
    domain: "session",
    description: "Runtime status, WebGPU capabilities, device/VSM/streaming health, and render pacing",
    actions: [
      { action: "status", summary: "Read active scene/renderer status, resolution, frame count, and attached hooks" },
      { action: "capabilities", summary: "Query adapter features, limits, timestamp-query support, and VSM capabilities" },
      { action: "health", summary: "Audit uncaptured WebGPU errors, deviceLost, VSM dirty/pending backlog, and VRAM ledger" },
      { action: "pause", summary: "Pause rendering when the host registered a frame-control hook" },
      { action: "resume", summary: "Resume rendering when paused" },
      { action: "step", summary: "Advance a single rendered frame when paused" }
    ]
  },
  {
    domain: "camera",
    description: "Deterministic camera placement, named presets, spherical orbit, AABB framing, and motion sweeps",
    actions: [
      { action: "get", summary: "Read current camera pose, projection, controls, and available named presets" },
      {
        action: "set",
        summary: "Set camera position, target, fovDegrees, near, far (with cut=true default temporal reset)",
        params: { position: "[x,y,z]", target: "[x,y,z]", fovDegrees: "number", cut: "boolean" }
      },
      { action: "preset", summary: "Jump to a named camera preset registered by the scene", params: { name: "string" } },
      {
        action: "orbit",
        summary: "Spherical orbit around target by yawDeg, pitchDeg, and distance/radiusScale",
        params: { yawDeg: "number", pitchDeg: "number", distance: "number", radiusScale: "number", target: "[x,y,z]" }
      },
      {
        action: "frame_bounds",
        summary: "Auto-frame scene or named node world AABB at optimal distance",
        params: { node: "string?", padding: "number?", yawDeg: "number?", pitchDeg: "number?" }
      },
      {
        action: "sweep_step",
        summary: "Interpolate camera smoothly at t in [0,1] without cutting temporal history",
        params: { startPos: "[x,y,z]", endPos: "[x,y,z]", startTarget: "[x,y,z]", endTarget: "[x,y,z]", t: "0..1" }
      }
    ]
  },
  {
    domain: "spatial",
    description: "True GPU Reverse-Z depth + VisibilityKey spatial ray-pick and surface normal reconstruction",
    actions: [
      {
        action: "pick",
        summary: "GPU pick at normalized (u,v) or pixel (x,y): returns exact worldPos, geometricNormal, depth, VisibilityKey, mesh & material",
        params: { u: "0..1", v: "0..1", x: "int?", y: "int?" }
      }
    ]
  },
  {
    domain: "scene",
    description: "Scene graph inspection, transforms, lights, materials, lookdev patching, GLB mounting, and Preset v2 checkpoints",
    actions: [
      { action: "inspect", summary: "List scene nodes, meshes, lights, StandardMaterials, bounds, and environment", params: { filter: "string?", limit: "number?" } },
      { action: "mutate_node", summary: "Update transform or visibility on a named Node3D", params: { name: "string", position: "[x,y,z]?", rotation: "[x,y,z]?", scale: "[x,y,z]?", visible: "boolean?", lookAt: "[x,y,z]?" } },
      { action: "upsert_light", summary: "Create or update directional/point/spot/rectArea light in the scene", params: { name: "string", kind: "directional|point|spot|rectArea", position: "[x,y,z]?", target: "[x,y,z]?", color: "[r,g,b]?", intensity: "number?" } },
      { action: "remove_light", summary: "Remove a named light from the scene", params: { name: "string" } },
      { action: "patch_material", summary: "Patch PBR parameters on named/indexed StandardMaterial(s)", params: { name: "string?", index: "number?", diffuse_color: "[r,g,b,a]?", roughness_factor: "number?", metallic_factor: "number?" } },
      { action: "patch_lookdev", summary: "Apply a partial ScenePresetV2 patch (output, lighting, exposure, postProcess, environment, weather)" },
      { action: "mount_glb", summary: "Load and mount a glTF/GLB URL into the live scene and prepare GPU residency", params: { url: "string", name: "string?", position: "[x,y,z]?", scale: "number?", autoFrame: "boolean?" } },
      { action: "mount_cooked", summary: "Load and attach an immutable offline-cooked AssetRelease (release.json) directly into the live scene", params: { url: "string", autoFrame: "boolean?", replaceScene: "boolean?" } },
      { action: "checkpoint_save", summary: "Save full ScenePresetV2 checkpoint in memory for instant rollback", params: { name: "string?" } },
      { action: "checkpoint_restore", summary: "Restore a named in-memory ScenePresetV2 checkpoint", params: { name: "string?" } },
      { action: "checkpoint_list", summary: "List saved in-memory checkpoint names and timestamps" },
      { action: "undo", summary: "Undo the most recent mutating scene or camera edit from the in-memory undo stack" },
      { action: "redo", summary: "Redo the most recently undone edit from the in-memory redo stack" },
      { action: "history", summary: "Inspect in-memory undo/redo stack depth, labels, and named checkpoints" },
      { action: "preset_export", summary: "Export complete bidirectional ScenePresetV2 JSON" },
      { action: "preset_apply", summary: "Apply a ScenePresetV2 or ScenePresetV1 JSON payload", params: { preset: "ScenePresetV2" } }
    ]
  },
  {
    domain: "visual",
    description: "Debug views, UI chrome hiding, warmup/settle barriers, GPU HDR/NaN Pixel Inspector, and full-frame HDR anomaly scanner",
    actions: [
      { action: "list_debug_views", summary: "List all RenderDebugView modes with real-time supported/unsupported status" },
      { action: "set_debug_view", summary: "Switch Renderer.render_debug_view with capability validation", params: { view: "RenderDebugView" } },
      { action: "set_ui_visible", summary: "Hide or show overlay panels, director chrome, and DevTools UI for clean captures", params: { visible: "boolean" } },
      { action: "wait_settle", summary: "Wait N rendered frames, GPU completion, and optional VSM/streaming quiescence", params: { frames: "number?", waitVsmClean: "boolean?", waitStreaming: "boolean?", timeoutMs: "number?" } },
      { action: "inspect_pixel", summary: "Read exact linear HDR RGB (NaN/Inf/luminance), Reverse-Z depth, worldPos, normal, VisibilityKey, mesh & material at (u,v)", params: { u: "0..1", v: "0..1", x: "int?", y: "int?" } },
      { action: "inspect_pixel_full", summary: "Single-dispatch multi-channel pixel microscope returning pre/post-TAA physical Rec.709 HDR, albedo, normal, roughness/F0, emissive, localDirect, GI, SSSR, sunShadow, instanceId, and material", params: { u: "0..1", v: "0..1", x: "int?", y: "int?" } },
      { action: "capture_aov_float", summary: "Read back un-tonemapped linear float16/float32 AOV buffers (linear_hdr, albedo, normal, roughness_metallic, indirect_diffuse, indirect_specular, ao, depth_linear, velocity, instance_id, etc.) plus full-frame float statistics", params: { channels: "string[]?", channel: "string?", maxWidth: "int?", includeBinary: "boolean?", float32: "boolean?" } },
      { action: "bake_sky_equirect", summary: "Capture-only: evaluate the scene's physical sky (same Hillaire LUTs) into an equirect float RGB map for offline reference renders", params: { width: "int?", height: "int?" } },
      { action: "reset_temporal_and_caches", summary: "Capture-only: atomically clear GI surface cache, temporal histories (TAA/FSR3/SSSR/AO/screen probes), optional VSM pages, and optional exposure metering without page reload", params: { giCache: "boolean?", vsm: "boolean?", exposure: "boolean?" } },
      { action: "scan_anomalies", summary: "Single-dispatch full-frame GPU compute scan over HDR radiance for NaN, Inf, negative RGB, and bright fireflies with resolved mesh/material", params: { fireflyThreshold: "number?" } }
    ]
  },
  {
    domain: "arch",
    description: "Compiled FrameGraph DAG topology, TemporalHistoryRegistry invalidation ledger, and VRAM ownership audits",
    actions: [
      { action: "audit_framegraph", summary: "Dump compiled main FrameGraph passes, resource lifetimes, dead/single-use resources, TemporalHistoryRegistry invalidation counts, and exposure diagnostics" },
      { action: "vram_snapshot", summary: "Return complete ResourceAccounting VRAM breakdown across every owner and category for soak delta tracking" }
    ]
  },
  {
    domain: "perf",
    description: "Hardware GPU timestamp captures, per-scope p50/p95/p99 breakdown, VRAM accounting, effect toggles, and CaptureCompare",
    actions: [
      { action: "capture", summary: "Run a DevToolsRuntime capture with warmup and return GPU/CPU distributions + per-scope breakdown", params: { frames: "number?", warmup: "number?", profile: "daily|work|visibility?", includeDocument: "boolean?" } },
      { action: "audit_memory", summary: "Snapshot ResourceAccounting VRAM breakdown by category, owner, and top allocations" },
      { action: "set_effects", summary: "Toggle AO/SSSR/GI/shadows/bloom/temporal/HZB/renderScale and invalidate history" },
      { action: "compare", summary: "Run canonical CaptureCompare between two CaptureDocuments", params: { baseline: "CaptureDocument", candidate: "CaptureDocument" } }
    ]
  },
  {
    domain: "dev",
    description: "In-place Tier 1 WGSL shader and Tier 2 independent pass hot-swap without reloading scene assets",
    actions: [
      { action: "hot_swap", summary: "Dynamically load fresh Vite modules and transactionally replace target passes/shaders in place", params: { targets: "Array<{id,moduleUrl,exportName?}>", settleFrames: "number?" } },
      { action: "hot_swap_targets", summary: "List engine-supported in-place hot-swap target IDs" }
    ]
  }
]);

export interface AgentBridgeEnrichment {
  readonly exampleId?: string;
  readonly title?: string;
  readonly controls?: () => CameraControlsLike | undefined;
  readonly cameraPresets?: {
    readonly choices: readonly { readonly value: string; readonly label: string }[];
    readonly read: () => string;
    readonly write: (value: string) => void;
  };
  readonly setUiVisible?: (visible: boolean) => void;
  readonly frameControl?: {
    readonly isPaused: () => boolean;
    readonly setPaused: (paused: boolean) => void;
    readonly stepFrame: () => void;
  };
}

export interface UnprojectedPixelResult {
  readonly hit: boolean;
  readonly worldPos: Vec3Tuple | null;
  readonly linearDistance: number | null;
}

const PIXEL_PROBE_WGSL = /* wgsl */ `
@group(0) @binding(0) var depth_tex: texture_depth_2d;
@group(0) @binding(1) var vis_tex: texture_2d<u32>;
@group(0) @binding(2) var hdr_tex: texture_2d<f32>;
@group(0) @binding(3) var<uniform> params: vec4u;
@group(0) @binding(4) var<storage, read_write> out_words: array<u32>;

@compute @workgroup_size(1, 1, 1)
fn main() {
  let dims = vec2i(textureDimensions(depth_tex));
  let max_c = max(dims - vec2i(1, 1), vec2i(0, 0));
  let center = clamp(vec2i(i32(params.x), i32(params.y)), vec2i(0, 0), max_c);
  var idx = 0u;
  for (var dy = -1; dy <= 1; dy = dy + 1) {
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      let c = clamp(center + vec2i(dx, dy), vec2i(0, 0), max_c);
      let d = textureLoad(depth_tex, c, 0);
      out_words[idx] = bitcast<u32>(d);
      idx = idx + 1u;
    }
  }
  let vis_dims = vec2i(textureDimensions(vis_tex));
  let vis_c = clamp(center, vec2i(0, 0), max(vis_dims - vec2i(1, 1), vec2i(0, 0)));
  let v = textureLoad(vis_tex, vis_c, 0);
  out_words[9] = v.x;
  out_words[10] = v.y;

  let hdr_dims = vec2i(textureDimensions(hdr_tex));
  let hdr_c = clamp(center, vec2i(0, 0), max(hdr_dims - vec2i(1, 1), vec2i(0, 0)));
  let h = textureLoad(hdr_tex, hdr_c, 0);
  out_words[11] = bitcast<u32>(h.r);
  out_words[12] = bitcast<u32>(h.g);
  out_words[13] = bitcast<u32>(h.b);
  out_words[14] = bitcast<u32>(h.a);
  out_words[15] = u32(dims.x);
  out_words[16] = u32(dims.y);
  out_words[17] = u32(center.x);
  out_words[18] = u32(center.y);
}
`;

const HDR_ANOMALY_MAX_SAMPLES = 16;
const HDR_ANOMALY_SAMPLE_WORDS = 8;
const HDR_ANOMALY_HEADER_WORDS = 8;
const HDR_ANOMALY_OUT_BYTES = (HDR_ANOMALY_HEADER_WORDS + HDR_ANOMALY_MAX_SAMPLES * HDR_ANOMALY_SAMPLE_WORDS) * 4;
const MAX_UNDO_DEPTH = 32;

const HDR_ANOMALY_SCAN_WGSL = /* wgsl */ `
struct ScanParams {
  width: u32,
  height: u32,
  firefly_threshold: f32,
  pad0: u32,
}

struct AnomalyStats {
  nan_count: atomic<u32>,
  inf_count: atomic<u32>,
  neg_count: atomic<u32>,
  firefly_count: atomic<u32>,
  max_luma_bits: atomic<u32>,
  max_pixel_packed: atomic<u32>,
  sample_count: atomic<u32>,
  pad0: u32,
  samples: array<u32, 128>,
}

@group(0) @binding(0) var hdr_tex: texture_2d<f32>;
@group(0) @binding(1) var vis_tex: texture_2d<u32>;
@group(0) @binding(2) var<uniform> params: ScanParams;
@group(0) @binding(3) var<storage, read_write> stats: AnomalyStats;

fn f32_is_nan(v: f32) -> bool {
  let bits = bitcast<u32>(v);
  return ((bits & 0x7f800000u) == 0x7f800000u) && ((bits & 0x007fffffu) != 0u);
}

fn f32_is_inf(v: f32) -> bool {
  let bits = bitcast<u32>(v);
  return ((bits & 0x7f800000u) == 0x7f800000u) && ((bits & 0x007fffffu) == 0u);
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= params.width || gid.y >= params.height) {
    return;
  }
  let coord = vec2i(i32(gid.x), i32(gid.y));
  let h = textureLoad(hdr_tex, coord, 0);
  let has_nan = f32_is_nan(h.r) || f32_is_nan(h.g) || f32_is_nan(h.b) || f32_is_nan(h.a);
  let has_inf = !has_nan && (f32_is_inf(h.r) || f32_is_inf(h.g) || f32_is_inf(h.b) || f32_is_inf(h.a));
  let has_neg = !has_nan && !has_inf && (h.r < 0.0 || h.g < 0.0 || h.b < 0.0);

  var anomaly_kind = 0u;
  if (has_nan) {
    atomicAdd(&stats.nan_count, 1u);
    anomaly_kind = 1u;
  } else if (has_inf) {
    atomicAdd(&stats.inf_count, 1u);
    anomaly_kind = 2u;
  } else {
    if (has_neg) {
      atomicAdd(&stats.neg_count, 1u);
      anomaly_kind = 3u;
    }
    let luma = max(0.0, 0.2126 * h.r + 0.7152 * h.g + 0.0722 * h.b);
    let luma_bits = bitcast<u32>(luma);
    let prev_max = atomicMax(&stats.max_luma_bits, luma_bits);
    if (luma_bits > prev_max) {
      let packed = ((gid.y & 0xffffu) << 16u) | (gid.x & 0xffffu);
      atomicStore(&stats.max_pixel_packed, packed);
    }
    if (luma > params.firefly_threshold) {
      atomicAdd(&stats.firefly_count, 1u);
      if (anomaly_kind == 0u) {
        anomaly_kind = 4u;
      }
    }
  }

  if (anomaly_kind != 0u) {
    let slot = atomicAdd(&stats.sample_count, 1u);
    if (slot < 16u) {
      let vis_dims = vec2i(textureDimensions(vis_tex));
      let vis_c = clamp(coord, vec2i(0, 0), max(vis_dims - vec2i(1, 1), vec2i(0, 0)));
      let vis = textureLoad(vis_tex, vis_c, 0);
      let base = slot * 8u;
      stats.samples[base + 0u] = anomaly_kind;
      stats.samples[base + 1u] = gid.x;
      stats.samples[base + 2u] = gid.y;
      stats.samples[base + 3u] = bitcast<u32>(h.r);
      stats.samples[base + 4u] = bitcast<u32>(h.g);
      stats.samples[base + 5u] = bitcast<u32>(h.b);
      stats.samples[base + 6u] = vis.x;
      stats.samples[base + 7u] = vis.y;
    }
  }
}
`;

const PIXEL_PROBE_OUT_BYTES = 32 * 4;
const ECP_HIDE_UI_STYLE_ID = "eengine-ecp-hide-ui-style";

/**
 * Unproject a framebuffer pixel `(u, v)` in `[0, 1]` with Reverse-Z depth in `(0, 1]`
 * back into world space using `inv(camera.viewProjectionMatrix)`.
 */
export function unprojectReverseZPixel(
  u: number,
  v: number,
  depth: number,
  invViewProj: ArrayLike<number>,
  cameraPos?: Vec3Tuple
): UnprojectedPixelResult {
  if (!Number.isFinite(depth) || depth <= 0) {
    return { hit: false, worldPos: null, linearDistance: null };
  }
  const ndcX = u * 2 - 1;
  const ndcY = 1 - v * 2;
  const ndcZ = depth;
  const wx =
    invViewProj[0]! * ndcX + invViewProj[4]! * ndcY + invViewProj[8]! * ndcZ + invViewProj[12]!;
  const wy =
    invViewProj[1]! * ndcX + invViewProj[5]! * ndcY + invViewProj[9]! * ndcZ + invViewProj[13]!;
  const wz =
    invViewProj[2]! * ndcX + invViewProj[6]! * ndcY + invViewProj[10]! * ndcZ + invViewProj[14]!;
  const ww =
    invViewProj[3]! * ndcX + invViewProj[7]! * ndcY + invViewProj[11]! * ndcZ + invViewProj[15]!;
  if (!Number.isFinite(ww) || Math.abs(ww) < 1e-12) {
    return { hit: false, worldPos: null, linearDistance: null };
  }
  const invW = 1 / ww;
  const px = wx * invW;
  const py = wy * invW;
  const pz = wz * invW;
  if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) {
    return { hit: false, worldPos: null, linearDistance: null };
  }
  const linearDistance = cameraPos
    ? Math.hypot(px - cameraPos[0], py - cameraPos[1], pz - cameraPos[2])
    : null;
  return {
    hit: true,
    worldPos: [px, py, pz],
    linearDistance
  };
}

function roundNum(value: number, digits = 5): number {
  if (!Number.isFinite(value)) {
    return value;
  }
  const factor = 10 ** digits;
  const r = Math.round(value * factor) / factor;
  return Object.is(r, -0) ? 0 : r;
}

function normalizeVec3(x: number, y: number, z: number): Vec3Tuple | null {
  const len = Math.hypot(x, y, z);
  if (!Number.isFinite(len) || len < 1e-9) {
    return null;
  }
  return [x / len, y / len, z / len];
}

function asVec3(value: unknown, label: string): Vec3Tuple {
  if (!Array.isArray(value) || value.length !== 3 || !value.every((n) => typeof n === "number" && Number.isFinite(n))) {
    throw new TypeError(`Expected finite [x, y, z] tuple for '${label}'`);
  }
  return [value[0]!, value[1]!, value[2]!];
}

function asVec4(value: unknown, label: string): readonly [number, number, number, number] {
  if (!Array.isArray(value) || value.length !== 4 || !value.every((n) => typeof n === "number" && Number.isFinite(n))) {
    throw new TypeError(`Expected finite [r, g, b, a] tuple for '${label}'`);
  }
  return [value[0]!, value[1]!, value[2]!, value[3]!];
}

function findNodeByName(scene: Scene, name: string): Node3D | null {
  const targetLower = name.toLowerCase();
  let partial: Node3D | null = null;
  const visit = (node: Node3D): Node3D | null => {
    if (node.name === name) {
      return node;
    }
    if (!partial && node.name && node.name.toLowerCase().includes(targetLower)) {
      partial = node;
    }
    for (const child of node.children) {
      const hit = visit(child);
      if (hit) {
        return hit;
      }
    }
    return null;
  };
  for (const root of scene.root.children) {
    const exact = visit(root);
    if (exact) {
      return exact;
    }
  }
  return partial;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextAnimationFrame(): Promise<void> {
  if (typeof requestAnimationFrame === "function") {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }
  return delayMs(16);
}

/**
 * Guard check cached once per Renderer construction.
 * Returns false in production (`0 B / 0 Pass`), true only when `?ecp=1` or `__EENGINE_ECP_AUTO__ === true`.
 */
export function shouldAutoAttachAgentBridge(): boolean {
  const g = globalThis as Record<string, unknown>;
  if (g.__EENGINE_ECP_AUTO__ === true) {
    return true;
  }
  if (typeof location !== "undefined" && typeof location.search === "string") {
    try {
      return new URLSearchParams(location.search).get("ecp") === "1";
    } catch {
      return false;
    }
  }
  return false;
}

export class EngineAgentBridge {
  readonly version = ECP_PROTOCOL_VERSION;
  private renderer: Renderer | null = null;
  private scene: Scene | null = null;
  private camera: PerspectiveCamera | null = null;
  private enrichment: AgentBridgeEnrichment = {};
  private readonly uiToggleHandlers = new Set<(visible: boolean) => void>();
  private readonly checkpoints = new Map<string, { savedAt: string; preset: ScenePresetV2 }>();
  private readonly undoStack: Array<{ label: string; savedAt: string; preset: ScenePresetV2 }> = [];
  private readonly redoStack: Array<{ label: string; savedAt: string; preset: ScenePresetV2 }> = [];
  private readonly managedLights = new Set<string>();
  private readonly materialOverrides = new Map<string, MaterialOverrideV2>();
  private readonly materialBaselines = new Map<string, MaterialOverrideV2>();
  private mountedRelease: AssetReleaseScene | null = null;
  private uiVisible = true;

  // Lazy GPU pixel probe, HDR anomaly scan & ECP v2 AOV readback (0 B until invoked).
  private probeDevice: GPUDevice | null = null;
  private probePipeline: GPUComputePipeline | null = null;
  private probeLayout: GPUBindGroupLayout | null = null;
  private scanDevice: GPUDevice | null = null;
  private scanPipeline: GPUComputePipeline | null = null;
  private scanLayout: GPUBindGroupLayout | null = null;
  private readonly auditReadback = new EcpAuditReadback();
  // Universal frame-lock gate for deterministic 1-frame stepping (zero overhead when resumed).
  private bridgePaused = false;
  private gatedRenderer: Renderer | null = null;
  private savedRenderMethod: Renderer["render"] | null = null;
  private savedControlsDamping: boolean | null = null;
  private savedControlsEnabled: boolean | null = null;
  private savedRenderScaleBeforeTemporalOff: number | null = null;

  bindFrame(renderer: Renderer, scene: Scene, camera: PerspectiveCamera): void {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
  }

  enrich(enrichment: AgentBridgeEnrichment): () => void {
    this.enrichment = {
      ...this.enrichment,
      ...enrichment
    };
    if (enrichment.setUiVisible) {
      this.uiToggleHandlers.add(enrichment.setUiVisible);
    }
    return () => {
      if (enrichment.setUiVisible) {
        this.uiToggleHandlers.delete(enrichment.setUiVisible);
      }
    };
  }

  registerUiToggle(handler: (visible: boolean) => void): () => void {
    this.uiToggleHandlers.add(handler);
    return () => {
      this.uiToggleHandlers.delete(handler);
    };
  }

  toolsets(): readonly EcpToolsetSpec[] {
    return ECP_TOOLSETS;
  }

  async invoke(domain: string, action: string, args: Record<string, unknown> = {}): Promise<unknown> {
    switch (domain) {
      case "session":
        return this.handleSession(action, args);
      case "camera":
        return this.handleCamera(action, args);
      case "spatial":
        return this.handleSpatial(action, args);
      case "scene":
        return this.handleScene(action, args);
      case "visual":
        return this.handleVisual(action, args);
      case "arch":
        return this.handleArch(action);
      case "perf":
        return this.handlePerf(action, args);
      case "dev":
        return this.handleDev(action, args);
      default:
        throw new Error(`Unknown ECP domain '${domain}'. Call toolsets() to inspect available domains.`);
    }
  }

  private requireRenderer(): Renderer {
    if (!this.renderer || !this.renderer.device) {
      throw new Error("ECP: Renderer is not bound or not initialized yet");
    }
    return this.renderer;
  }

  private requireScene(): Scene {
    if (!this.scene) {
      throw new Error("ECP: Scene is not bound yet (wait for at least one rendered frame)");
    }
    return this.scene;
  }

  private requireCamera(): PerspectiveCamera {
    if (!this.camera) {
      throw new Error("ECP: Camera is not bound yet (wait for at least one rendered frame)");
    }
    return this.camera;
  }

  private resolveControls(): CameraControlsLike | undefined {
    return this.enrichment.controls?.() ?? (this.camera ? lookupCameraControls(this.camera) : undefined);
  }

  // ── Domain 1: session ────────────────────────────────────────────────────

  private installFrameGate(renderer: Renderer): void {
    if (this.gatedRenderer === renderer && this.savedRenderMethod !== null) {
      return;
    }
    this.releaseFrameGate();
    const orig = renderer.render;
    this.gatedRenderer = renderer;
    this.savedRenderMethod = orig;
    const bridge = this;
    (renderer as unknown as { render: Renderer["render"] }).render = function gatedRender(
      this: Renderer,
      ...renderArgs: Parameters<Renderer["render"]>
    ): boolean {
      if (bridge.bridgePaused) {
        return false;
      }
      return (orig as (...a: Parameters<Renderer["render"]>) => boolean).apply(this, renderArgs);
    } as Renderer["render"];
  }

  private releaseFrameGate(): void {
    if (this.gatedRenderer !== null) {
      delete (this.gatedRenderer as unknown as { render?: Renderer["render"] }).render;
      this.gatedRenderer = null;
      this.savedRenderMethod = null;
    }
  }

  private async handleSession(action: string, args: Record<string, unknown> = {}): Promise<unknown> {
    switch (action) {
      case "status":
        return this.sessionStatus();
      case "capabilities":
        return this.sessionCapabilities();
      case "health":
        return this.sessionHealth();
      case "pause": {
        const renderer = this.renderer;
        if (!renderer && !this.enrichment.frameControl) {
          return { supported: false, paused: false };
        }
        this.bridgePaused = true;
        const ctrl = this.resolveControls();
        if (ctrl && "enableDamping" in ctrl && typeof ctrl.enableDamping === "boolean" && this.savedControlsDamping === null) {
          this.savedControlsDamping = ctrl.enableDamping;
          ctrl.enableDamping = false;
        }
        if (ctrl && "enabled" in ctrl && typeof (ctrl as { enabled?: unknown }).enabled === "boolean" && this.savedControlsEnabled === null) {
          this.savedControlsEnabled = (ctrl as { enabled: boolean }).enabled;
          (ctrl as { enabled: boolean }).enabled = false;
        }
        if (renderer) {
          this.installFrameGate(renderer);
          await renderer.device?.queue.onSubmittedWorkDone();
        }
        this.enrichment.frameControl?.setPaused(true);
        return {
          supported: true,
          paused: true,
          frameCount: renderer?.frame_count ?? 0
        };
      }
      case "resume": {
        this.bridgePaused = false;
        this.releaseFrameGate();
        const ctrl = this.resolveControls();
        if (ctrl && "enableDamping" in ctrl && this.savedControlsDamping !== null) {
          ctrl.enableDamping = this.savedControlsDamping;
          this.savedControlsDamping = null;
        }
        if (ctrl && "enabled" in ctrl && this.savedControlsEnabled !== null) {
          (ctrl as { enabled: boolean }).enabled = this.savedControlsEnabled;
          this.savedControlsEnabled = null;
        }
        this.enrichment.frameControl?.setPaused(false);
        return {
          supported: true,
          paused: false,
          frameCount: this.renderer?.frame_count ?? 0
        };
      }
      case "step": {
        const renderer = this.renderer;
        const scene = this.scene;
        const camera = this.camera;
        if (!renderer || !scene || !camera) {
          if (!this.enrichment.frameControl) {
            return { supported: false };
          }
          this.enrichment.frameControl.stepFrame();
          return { supported: true, frameCount: this.renderer?.frame_count ?? 0 };
        }
        if (!this.bridgePaused) {
          this.bridgePaused = true;
          const ctrl = this.resolveControls();
          if (ctrl && "enableDamping" in ctrl && typeof ctrl.enableDamping === "boolean" && this.savedControlsDamping === null) {
            this.savedControlsDamping = ctrl.enableDamping;
            ctrl.enableDamping = false;
          }
          if (ctrl && "enabled" in ctrl && typeof (ctrl as { enabled?: unknown }).enabled === "boolean" && this.savedControlsEnabled === null) {
            this.savedControlsEnabled = (ctrl as { enabled: boolean }).enabled;
            (ctrl as { enabled: boolean }).enabled = false;
          }
          this.installFrameGate(renderer);
          this.enrichment.frameControl?.setPaused(true);
        }
        const dt =
          typeof args.dt === "number" && Number.isFinite(args.dt) && args.dt >= 0 && args.dt <= 1
            ? args.dt
            : 1 / 60;
        const count =
          typeof args.count === "number" && Number.isFinite(args.count)
            ? Math.max(1, Math.min(120, Math.floor(args.count)))
            : 1;
        const rawRender = (this.savedRenderMethod ?? renderer.render) as (
          this: Renderer,
          scene: Scene,
          camera: PerspectiveCamera,
          dt: number
        ) => boolean;
        const startCount = renderer.frame_count;
        for (let s = 0; s < count; s++) {
          const before = renderer.frame_count;
          const deadline = performance.now() + 2000;
          while (renderer.frame_count === before && performance.now() < deadline) {
            if (renderer.deviceLost) {
              throw new Error("Device lost during session.step");
            }
            rawRender.call(renderer, scene, camera, dt);
            if (renderer.frame_count > before) {
              break;
            }
            await nextAnimationFrame();
          }
          await renderer.device?.queue.onSubmittedWorkDone();
        }
        return {
          supported: true,
          paused: true,
          dt,
          advanced: renderer.frame_count - startCount,
          frameCount: renderer.frame_count
        };
      }
      default:
        throw new Error(`Unknown session action '${action}'`);
    }
  }

  private sessionStatus(): Record<string, unknown> {
    const renderer = this.renderer;
    const ready = Boolean(renderer && renderer.device && this.scene && this.camera);
    if (!renderer || !renderer.device) {
      return {
        version: this.version,
        ready: false,
        exampleId: this.enrichment.exampleId ?? null,
        title: this.enrichment.title ?? (typeof document !== "undefined" ? document.title : null),
        frameCount: 0,
        deviceLost: false,
        devtoolsMode: "off",
        captureState: null,
        uiVisible: this.uiVisible
      };
    }
    const res = renderer.resolutionEvidence();
    return {
      version: this.version,
      ready,
      exampleId: this.enrichment.exampleId ?? null,
      title: this.enrichment.title ?? (typeof document !== "undefined" ? document.title : null),
      url: typeof location !== "undefined" ? location.href : null,
      frameCount: renderer.frame_count,
      deviceLost: renderer.deviceLost,
      devtoolsMode: renderer.devtools.mode,
      captureState: renderer.devtools.captureState,
      debugView: renderer.render_debug_view,
      resolution: {
        outputWidth: res.output[0],
        outputHeight: res.output[1],
        internalWidth: res.internal[0],
        internalHeight: res.internal[1],
        renderScale: roundNum(res.renderScale, 4),
        pixelRatio: roundNum(res.pixelRatio, 3)
      },
      hasControls: Boolean(this.resolveControls()),
      cameraPresets: this.enrichment.cameraPresets?.choices.map((c) => c.value) ?? [],
      checkpoints: [...this.checkpoints.keys()],
      hasSurfaceProducts: renderer.inspectSurfaceProducts() !== null,
      bootstrapShading: this.scene ? renderer.sceneUsesBootstrapShading(this.scene) : false,
      sceneRefinement: (() => {
        const ref = this.scene ? renderer.sceneRefinementEvidence(this.scene) : null;
        return ref
          ? {
              phase: ref.phase,
              texturesFull: ref.texturesFull,
              geometryTarget: ref.geometryTarget,
              vsmValid: ref.vsmValid,
              error: ref.error
            }
          : null;
      })(),
      uiVisible: this.uiVisible,
      paused: this.bridgePaused || (this.enrichment.frameControl?.isPaused() ?? false)
    };
  }

  private sessionCapabilities(): Record<string, unknown> {
    const renderer = this.requireRenderer();
    const device = renderer.device;
    const limits = device.limits;
    return {
      version: this.version,
      features: [...device.features].sort(),
      hasTimestampQuery: device.features.has("timestamp-query"),
      hasClipDistances: device.features.has("clip-distances"),
      limits: {
        maxBufferSize: limits.maxBufferSize,
        maxStorageBufferBindingSize: limits.maxStorageBufferBindingSize,
        maxTextureDimension2D: limits.maxTextureDimension2D,
        maxComputeWorkgroupStorageSize: limits.maxComputeWorkgroupStorageSize,
        maxComputeInvocationsPerWorkgroup: limits.maxComputeInvocationsPerWorkgroup
      },
      vsmCapabilities: renderer.vsmCapabilities,
      supportedDebugViewCount: renderer.devtoolsPort.read
        .debugViews()
        .filter((v) => v.status === "supported").length
    };
  }

  private sessionHealth(): Record<string, unknown> {
    const renderer = this.requireRenderer();
    const warnings: string[] = [];
    const monitor = renderer.devtools.jobRecords().find((job) => job.kind === "device-monitor") ?? null;
    const uncapturedErrors =
      Number(monitor?.metrics.find((m) => m.metricId === "device.uncapturedErrorCount")?.value ?? 0);
    const deviceLosses =
      Number(monitor?.metrics.find((m) => m.metricId === "device.deviceLostCount")?.value ?? 0);
    if (renderer.deviceLost || deviceLosses > 0) {
      warnings.push("WebGPU device lost detected");
    }
    if (uncapturedErrors > 0) {
      warnings.push(`WebGPU uncaptured errors: ${uncapturedErrors}`);
    }
    if (renderer.devtoolsFailure) {
      warnings.push(`DevTools failure: ${renderer.devtoolsFailure}`);
    }
    const rawVsm = renderer.shadowVisibilityEnabled ? renderer.vsmDiagnostics() : null;
    const vsm = rawVsm
      ? {
          atlasPixels: rawVsm.atlasPixels,
          staticAtlasBytes: rawVsm.staticAtlasBytes,
          fineCapacity: rawVsm.admission?.fineCapacity ?? null,
          samplingFallback: rawVsm.samplingFallback,
          overflowMask: rawVsm.overflowMask
        }
      : null;
    const giEv = this.scene ? renderer.globalIlluminationEvidence(this.scene) : null;
    const gi = {
      enabled: renderer.globalIlluminationSettings.enabled,
      worldReady: Boolean(giEv?.worldReady),
      screens: Number(giEv?.screens ?? 0),
      probesPerUpdate: Number(giEv?.probesPerUpdate ?? 0),
      worldUpdates: Number(giEv?.worldUpdates ?? 0)
    };
    const acct = renderer.graphics.resource_accounting.snapshot(true);
    const liveCount = acct.resources.reduce((acc, row) => acc + row.liveCount, 0);
    const retiredCount = acct.resources.reduce((acc, row) => acc + row.retiredCount, 0);
    return {
      ok: !renderer.deviceLost && uncapturedErrors === 0 && deviceLosses === 0 && !renderer.devtoolsFailure,
      deviceLost: renderer.deviceLost,
      uncapturedErrorCount: uncapturedErrors,
      deviceLostCount: deviceLosses,
      devtoolsFailure: renderer.devtoolsFailure,
      frameCount: renderer.frame_count,
      vsm,
      gi,
      resources: {
        liveBytes: acct.liveBytes,
        retiredBytes: acct.retiredBytes,
        liveCount,
        retiredCount
      },
      warnings
    };
  }

  // ── Domain 2: camera ─────────────────────────────────────────────────────

  private handleCamera(action: string, args: Record<string, unknown>): unknown {
    const camera = this.requireCamera();
    const controls = this.resolveControls();
    const renderer = this.renderer ?? undefined;

    switch (action) {
      case "get": {
        return {
          ...extractCameraPresetV2(camera, controls),
          presets: this.enrichment.cameraPresets?.choices ?? [],
          activePreset: this.enrichment.cameraPresets?.read() ?? null
        };
      }
      case "set": {
        const position = args.position !== undefined ? asVec3(args.position, "position") : undefined;
        const target = args.target !== undefined ? asVec3(args.target, "target") : undefined;
        const fovDegrees = typeof args.fovDegrees === "number" ? args.fovDegrees : undefined;
        const near = typeof args.near === "number" ? args.near : undefined;
        const far = typeof args.far === "number" ? args.far : undefined;
        const cut = args.cut !== false;
        if (args.recordUndo !== false) {
          this.pushUndoSnapshot("camera.set");
        }
        applyCameraPose(camera, { position, target, fovDegrees, near, far }, controls, renderer, cut);
        return extractCameraPresetV2(camera, controls);
      }
      case "preset": {
        const name = typeof args.name === "string" ? args.name : "";
        if (!this.enrichment.cameraPresets) {
          throw new Error("This scene has not registered named cameraPresets");
        }
        const choices = this.enrichment.cameraPresets.choices;
        const match = choices.find(
          (c) => c.value === name || c.label === name || c.value.toLowerCase() === name.toLowerCase()
        );
        if (!match) {
          throw new Error(
            `Unknown camera preset '${name}'. Available: ${choices.map((c) => c.value).join(", ")}`
          );
        }
        if (args.recordUndo !== false) {
          this.pushUndoSnapshot(`camera.preset(${match.value})`);
        }
        this.enrichment.cameraPresets.write(match.value);
        renderer?.invalidateTemporalHistory();
        return {
          preset: match.value,
          camera: extractCameraPresetV2(camera, controls)
        };
      }
      case "orbit": {
        const current = extractCameraPresetV2(camera, controls);
        const target = args.target !== undefined ? asVec3(args.target, "target") : current.target;
        const dx = current.position[0] - target[0];
        const dy = current.position[1] - target[1];
        const dz = current.position[2] - target[2];
        const currentDist = Math.max(1e-3, Math.hypot(dx, dy, dz));
        const currentYaw = Math.atan2(dx, dz);
        const currentPitch = Math.asin(Math.max(-1, Math.min(1, dy / currentDist)));

        const yawRad =
          typeof args.yawDeg === "number"
            ? (args.absolute === true ? 0 : currentYaw) + (args.yawDeg * Math.PI) / 180
            : currentYaw;
        const rawPitchRad =
          typeof args.pitchDeg === "number"
            ? (args.absolute === true ? 0 : currentPitch) + (args.pitchDeg * Math.PI) / 180
            : currentPitch;
        const maxPitch = (85 * Math.PI) / 180;
        const pitchRad = Math.max(-maxPitch, Math.min(maxPitch, rawPitchRad));
        const dist =
          typeof args.distance === "number" && Number.isFinite(args.distance) && args.distance > 1e-3
            ? args.distance
            : typeof args.radiusScale === "number" && Number.isFinite(args.radiusScale) && args.radiusScale > 0
              ? currentDist * args.radiusScale
              : currentDist;

        const cosPitch = Math.cos(pitchRad);
        const nextPos: Vec3Tuple = [
          target[0] + dist * cosPitch * Math.sin(yawRad),
          target[1] + dist * Math.sin(pitchRad),
          target[2] + dist * cosPitch * Math.cos(yawRad)
        ];
        if (args.recordUndo !== false) {
          this.pushUndoSnapshot("camera.orbit");
        }
        applyCameraPose(camera, { position: nextPos, target }, controls, renderer, args.cut !== false);
        return extractCameraPresetV2(camera, controls);
      }
      case "frame_bounds": {
        const scene = this.requireScene();
        const nodeFilter = typeof args.node === "string" ? args.node : undefined;
        const bounds = computeSceneWorldBounds(scene, nodeFilter, renderer);
        if (!bounds) {
          throw new Error(
            nodeFilter ? `No mesh bounds found matching '${nodeFilter}'` : "No mesh bounds found in scene"
          );
        }
        const padding = typeof args.padding === "number" && args.padding > 0 ? args.padding : 1.35;
        const yawRad = ((typeof args.yawDeg === "number" ? args.yawDeg : 35) * Math.PI) / 180;
        const pitchRad = ((typeof args.pitchDeg === "number" ? args.pitchDeg : 20) * Math.PI) / 180;
        const halfFov = Math.max(0.1, camera.fovRadians * 0.5);
        const dist = (bounds.radius / Math.sin(halfFov)) * padding;
        const cosPitch = Math.cos(pitchRad);
        const pos: Vec3Tuple = [
          bounds.center[0] + dist * cosPitch * Math.sin(yawRad),
          bounds.center[1] + dist * Math.sin(pitchRad),
          bounds.center[2] + dist * cosPitch * Math.cos(yawRad)
        ];
        if (args.recordUndo !== false) {
          this.pushUndoSnapshot("camera.frame_bounds");
        }
        applyCameraPose(camera, { position: pos, target: bounds.center }, controls, renderer, true);
        return {
          bounds,
          camera: extractCameraPresetV2(camera, controls)
        };
      }
      case "sweep_step": {
        const startPos = asVec3(args.startPos, "startPos");
        const endPos = asVec3(args.endPos, "endPos");
        const startTarget = asVec3(args.startTarget, "startTarget");
        const endTarget = asVec3(args.endTarget, "endTarget");
        const rawT = typeof args.t === "number" ? args.t : 0;
        const t = Math.max(0, Math.min(1, rawT));
        const pos: Vec3Tuple = [
          startPos[0] + (endPos[0] - startPos[0]) * t,
          startPos[1] + (endPos[1] - startPos[1]) * t,
          startPos[2] + (endPos[2] - startPos[2]) * t
        ];
        const target: Vec3Tuple = [
          startTarget[0] + (endTarget[0] - startTarget[0]) * t,
          startTarget[1] + (endTarget[1] - startTarget[1]) * t,
          startTarget[2] + (endTarget[2] - startTarget[2]) * t
        ];
        applyCameraPose(camera, { position: pos, target }, controls, renderer, false);
        return { t, camera: extractCameraPresetV2(camera, controls) };
      }
      default:
        throw new Error(`Unknown camera action '${action}'`);
    }
  }

  // ── Domain 3: spatial ────────────────────────────────────────────────────

  private async handleSpatial(action: string, args: Record<string, unknown>): Promise<unknown> {
    if (action !== "pick") {
      throw new Error(`Unknown spatial action '${action}'`);
    }
    const probe = await this.probeGpuPixel(args, false);
    return probe;
  }

  private ensureProbePipeline(device: GPUDevice): {
    pipeline: GPUComputePipeline;
    layout: GPUBindGroupLayout;
  } {
    if (this.probeDevice === device && this.probePipeline && this.probeLayout) {
      return { pipeline: this.probePipeline, layout: this.probeLayout };
    }
    const layout = device.createBindGroupLayout({
      label: "ECP/pixel-probe-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const module = device.createShaderModule({
      label: "ECP/pixel-probe-wgsl",
      code: PIXEL_PROBE_WGSL
    });
    const pipeline = device.createComputePipeline({
      label: "ECP/pixel-probe-pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module, entryPoint: "main" }
    });
    this.probeDevice = device;
    this.probeLayout = layout;
    this.probePipeline = pipeline;
    return { pipeline, layout };
  }

  private resolveInstanceIdentity(instanceSlot: number): {
    localIndex: number;
    mesh: Record<string, unknown> | null;
    material: {
      index: number;
      name: string;
      roughness: number;
      metallic: number;
      diffuse: readonly number[];
      emissive: readonly number[];
      isUnlit: boolean;
    } | null;
  } | null {
    const renderer = this.renderer;
    const scene = this.scene;
    if (!renderer || !scene) {
      return null;
    }
    const renderWorld = renderer.graphics.render_world_if_created;
    const runtime = renderWorld?.runtime(scene);
    if (!renderWorld || !runtime) {
      return null;
    }
    const domain = renderer.graphics.gpu_scene.domain(runtime.instanceHandle);
    const slots = domain.physicalSlots;
    let localIndex = -1;
    for (let i = 0; i < domain.count; i++) {
      if (slots[i] === instanceSlot) {
        localIndex = i;
        break;
      }
    }
    if (localIndex < 0) {
      return null;
    }
    const source = renderWorld.publicationSource(scene);
    const meshObj = source?.meshes?.[localIndex] as Mesh | undefined;
    const matIdx = source?.materialIndices?.[localIndex];
    const matObj =
      matIdx !== undefined ? (source?.materials?.[matIdx] ?? runtime.materials[matIdx]) : undefined;

    let meshInfo: Record<string, unknown> | null = null;
    if (meshObj) {
      meshInfo = {
        source: "scene-graph",
        name: meshObj.name || `Mesh#${localIndex}`,
        localIndex,
        instanceSlot,
        position: [
          roundNum(meshObj.worldMatrix[12] ?? 0, 4),
          roundNum(meshObj.worldMatrix[13] ?? 0, 4),
          roundNum(meshObj.worldMatrix[14] ?? 0, 4)
        ]
      };
    } else if (source && localIndex < source.count) {
      const mBase = localIndex * 16;
      const position: Vec3Tuple =
        source.currentTransforms.length >= mBase + 16
          ? [
              roundNum(source.currentTransforms[mBase + 12]!, 4),
              roundNum(source.currentTransforms[mBase + 13]!, 4),
              roundNum(source.currentTransforms[mBase + 14]!, 4)
            ]
          : [0, 0, 0];
      const sBase = localIndex * 4;
      const boundsCenter: Vec3Tuple | null =
        source.boundsSpheres.length >= sBase + 4
          ? [
              roundNum(source.boundsSpheres[sBase]!, 4),
              roundNum(source.boundsSpheres[sBase + 1]!, 4),
              roundNum(source.boundsSpheres[sBase + 2]!, 4)
            ]
          : null;
      const boundsRadius =
        source.boundsSpheres.length >= sBase + 4
          ? roundNum(source.boundsSpheres[sBase + 3]!, 4)
          : null;
      const bBase = localIndex * 3;
      const boundsMin =
        source.boundsMin && source.boundsMin.length >= bBase + 3
          ? [
              roundNum(source.boundsMin[bBase]!, 4),
              roundNum(source.boundsMin[bBase + 1]!, 4),
              roundNum(source.boundsMin[bBase + 2]!, 4)
            ]
          : null;
      const boundsMax =
        source.boundsMax && source.boundsMax.length >= bBase + 3
          ? [
              roundNum(source.boundsMax[bBase]!, 4),
              roundNum(source.boundsMax[bBase + 1]!, 4),
              roundNum(source.boundsMax[bBase + 2]!, 4)
            ]
          : null;
      meshInfo = {
        source: "cooked-virtual-geometry",
        name: `CookedInstance#${localIndex}`,
        localIndex,
        instanceSlot,
        geometryIndex: source.geometryIndices[localIndex] ?? null,
        productSlot: source.productTableSlots?.[localIndex] ?? null,
        debugId: source.debugIds?.[localIndex] ?? null,
        position,
        boundsCenter,
        boundsRadius,
        ...(boundsMin && boundsMax ? { boundsMin, boundsMax } : {})
      };
    }

    return {
      localIndex,
      mesh: meshInfo,
      material: matObj
        ? {
            index: matIdx!,
            name: matObj.name || `Material#${matIdx}`,
            roughness: roundNum(matObj.roughness_factor, 4),
            metallic: roundNum(matObj.metallic_factor, 4),
            diffuse: [
              roundNum(matObj.diffuse_color.r, 4),
              roundNum(matObj.diffuse_color.g, 4),
              roundNum(matObj.diffuse_color.b, 4),
              roundNum(matObj.diffuse_color.a, 4)
            ],
            emissive: [
              roundNum(matObj.emissive_factor.x, 4),
              roundNum(matObj.emissive_factor.y, 4),
              roundNum(matObj.emissive_factor.z, 4)
            ],
            isUnlit: matObj.is_unlit
          }
        : null
    };
  }

  private async probeGpuPixel(
    args: Record<string, unknown>,
    includeHdr: boolean
  ): Promise<Record<string, unknown>> {
    const renderer = this.requireRenderer();
    const camera = this.requireCamera();
    const products = renderer.inspectSurfaceProducts();
    if (!products) {
      throw new Error("ECP: No prepared NativeSurface products yet (render at least one frame first)");
    }
    const device = renderer.device;
    const width = products.depth.width;
    const height = products.depth.height;

    let px: number;
    let py: number;
    if (typeof args.x === "number" && typeof args.y === "number") {
      px = Math.max(0, Math.min(width - 1, Math.round(args.x)));
      py = Math.max(0, Math.min(height - 1, Math.round(args.y)));
    } else {
      const uIn = typeof args.u === "number" && Number.isFinite(args.u) ? args.u : 0.5;
      const vIn = typeof args.v === "number" && Number.isFinite(args.v) ? args.v : 0.5;
      px = Math.max(0, Math.min(width - 1, Math.floor(Math.max(0, Math.min(1, uIn)) * width)));
      py = Math.max(0, Math.min(height - 1, Math.floor(Math.max(0, Math.min(1, vIn)) * height)));
    }

    const { pipeline, layout } = this.ensureProbePipeline(device);
    const uniformBuf = device.createBuffer({
      label: "ECP/pixel-probe-params",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const outBuf = device.createBuffer({
      label: "ECP/pixel-probe-out",
      size: PIXEL_PROBE_OUT_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const stagingBuf = device.createBuffer({
      label: "ECP/pixel-probe-staging",
      size: PIXEL_PROBE_OUT_BYTES,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });

    try {
      device.queue.writeBuffer(uniformBuf, 0, new Uint32Array([px, py, width, height]));
      const bindGroup = device.createBindGroup({
        label: "ECP/pixel-probe-bg",
        layout,
        entries: [
          { binding: 0, resource: products.depth.createView({ aspect: "depth-only" }) },
          { binding: 1, resource: products.visibility.createView() },
          { binding: 2, resource: products.hdr.createView() },
          { binding: 3, resource: { buffer: uniformBuf } },
          { binding: 4, resource: { buffer: outBuf } }
        ]
      });
      const encoder = device.createCommandEncoder({ label: "ECP/pixel-probe" });
      const pass = encoder.beginComputePass({ label: "ECP/pixel-probe-pass" });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(1, 1, 1);
      pass.end();
      encoder.copyBufferToBuffer(outBuf, 0, stagingBuf, 0, PIXEL_PROBE_OUT_BYTES);
      device.queue.submit([encoder.finish()]);

      await stagingBuf.mapAsync(GPUMapMode.READ, 0, PIXEL_PROBE_OUT_BYTES);
      const mapped = stagingBuf.getMappedRange(0, PIXEL_PROBE_OUT_BYTES);
      const u32 = new Uint32Array(mapped.slice(0));
      const f32 = new Float32Array(u32.buffer);
      stagingBuf.unmap();

      const depthCenter = f32[4]!;
      const depthRight = f32[5]!;
      const depthDown = f32[7]!;
      const depthLeft = f32[3]!;
      const depthUp = f32[1]!;

      const uCenter = (px + 0.5) / width;
      const vCenter = (py + 0.5) / height;

      camera.update();
      const invVP = new Float32Array(16);
      const inverted = mat4Invert(invVP, camera.viewProjectionMatrix);
      const camPos: Vec3Tuple = [camera.position.x, camera.position.y, camera.position.z];

      const centerUnproj = inverted
        ? unprojectReverseZPixel(uCenter, vCenter, depthCenter, invVP, camPos)
        : { hit: false, worldPos: null, linearDistance: null };

      let geometricNormal: Vec3Tuple | null = null;
      if (inverted && centerUnproj.hit && centerUnproj.worldPos) {
        const useRight = px + 1 < width && depthRight > 0;
        const useLeft = px - 1 >= 0 && depthLeft > 0;
        const useDown = py + 1 < height && depthDown > 0;
        const useUp = py - 1 >= 0 && depthUp > 0;

        const pX = useRight
          ? unprojectReverseZPixel((px + 1.5) / width, vCenter, depthRight, invVP)
          : useLeft
            ? unprojectReverseZPixel((px - 0.5) / width, vCenter, depthLeft, invVP)
            : null;
        const pY = useDown
          ? unprojectReverseZPixel(uCenter, (py + 1.5) / height, depthDown, invVP)
          : useUp
            ? unprojectReverseZPixel(uCenter, (py - 0.5) / height, depthUp, invVP)
            : null;

        if (pX?.hit && pX.worldPos && pY?.hit && pY.worldPos) {
          const sx = useRight ? 1 : -1;
          const sy = useDown ? 1 : -1;
          const ax = (pX.worldPos[0] - centerUnproj.worldPos[0]) * sx;
          const ay = (pX.worldPos[1] - centerUnproj.worldPos[1]) * sx;
          const az = (pX.worldPos[2] - centerUnproj.worldPos[2]) * sx;
          const bx = (pY.worldPos[0] - centerUnproj.worldPos[0]) * sy;
          const by = (pY.worldPos[1] - centerUnproj.worldPos[1]) * sy;
          const bz = (pY.worldPos[2] - centerUnproj.worldPos[2]) * sy;
          let nx = ay * bz - az * by;
          let ny = az * bx - ax * bz;
          let nz = ax * by - ay * bx;
          // Orient geometric normal toward the camera.
          const toCamX = camPos[0] - centerUnproj.worldPos[0];
          const toCamY = camPos[1] - centerUnproj.worldPos[1];
          const toCamZ = camPos[2] - centerUnproj.worldPos[2];
          if (nx * toCamX + ny * toCamY + nz * toCamZ < 0) {
            nx = -nx;
            ny = -ny;
            nz = -nz;
          }
          const unit = normalizeVec3(nx, ny, nz);
          if (unit) {
            geometricNormal = [roundNum(unit[0], 5), roundNum(unit[1], 5), roundNum(unit[2], 5)];
          }
        }
      }

      const visDecoded = decodeVisibilityKey([u32[9]!, u32[10]!]);
      const identity =
        visDecoded.kind === "valid" ? this.resolveInstanceIdentity(visDecoded.instanceSlot) : null;

      const result: Record<string, unknown> = {
        hit: centerUnproj.hit || visDecoded.kind === "valid",
        pixel: [px, py],
        resolution: [width, height],
        uv: [roundNum(uCenter, 5), roundNum(vCenter, 5)],
        depthReverseZ: depthCenter,
        linearDistance: centerUnproj.linearDistance !== null ? roundNum(centerUnproj.linearDistance, 4) : null,
        worldPos: centerUnproj.worldPos
          ? [
              roundNum(centerUnproj.worldPos[0], 4),
              roundNum(centerUnproj.worldPos[1], 4),
              roundNum(centerUnproj.worldPos[2], 4)
            ]
          : null,
        geometricNormal,
        visibility: visDecoded,
        mesh: identity?.mesh ?? null,
        material: identity?.material ?? null
      };

      if (includeHdr) {
        const r = f32[11]!;
        const g = f32[12]!;
        const b = f32[13]!;
        const a = f32[14]!;
        const hasNan = Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) || Number.isNaN(a);
        const hasInf =
          !hasNan &&
          (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a));
        const hasNegative = !hasNan && (r < 0 || g < 0 || b < 0);
        const luminance = !hasNan && !hasInf ? 0.2126 * r + 0.7152 * g + 0.0722 * b : null;
        result.hdrLinearRgba = [
          Number.isFinite(r) ? roundNum(r, 6) : String(r),
          Number.isFinite(g) ? roundNum(g, 6) : String(g),
          Number.isFinite(b) ? roundNum(b, 6) : String(b),
          Number.isFinite(a) ? roundNum(a, 6) : String(a)
        ];
        result.hdrLuminance = luminance !== null ? roundNum(luminance, 6) : null;
        result.hasNan = hasNan;
        result.hasInf = hasInf;
        result.hasNegative = hasNegative;
      }

      return result;
    } finally {
      uniformBuf.destroy();
      outBuf.destroy();
      stagingBuf.destroy();
    }
  }

  // ── Domain 4: scene ──────────────────────────────────────────────────────

  private async handleScene(action: string, args: Record<string, unknown>): Promise<unknown> {
    const scene = this.requireScene();
    const renderer = this.renderer ?? undefined;
    const camera = this.camera ?? undefined;
    const controls = this.resolveControls();

    switch (action) {
      case "inspect": {
        const filter = typeof args.filter === "string" ? args.filter.toLowerCase() : null;
        const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(500, Math.floor(args.limit)) : 100;
        const nodes: Array<Record<string, unknown>> = [];
        let totalNodes = 0;
        let meshNodeCount = 0;
        const visit = (node: Node3D, depth: number): void => {
          totalNodes++;
          const isMesh = (node as unknown as { isMesh?: boolean }).isMesh === true;
          if (isMesh) {
            meshNodeCount++;
          }
          const matches = !filter || (node.name && node.name.toLowerCase().includes(filter));
          if (matches && nodes.length < limit) {
            nodes.push({
              name: node.name || `Node#${totalNodes}`,
              depth,
              isMesh,
              visible: (node as unknown as { visible?: boolean }).visible ?? true,
              position: [
                roundNum(node.position.x, 4),
                roundNum(node.position.y, 4),
                roundNum(node.position.z, 4)
              ],
              scale: [roundNum(node.scale.x, 4), roundNum(node.scale.y, 4), roundNum(node.scale.z, 4)]
            });
          }
          for (const child of node.children) {
            visit(child, depth + 1);
          }
        };
        for (const root of scene.root.children) {
          visit(root, 0);
        }
        const lights = scene.lights.elements.map((light, index) =>
          serializeLightV2(light, index, this.managedLights)
        );
        const materials = collectSceneMaterials(scene, renderer)
          .map((m, index) => ({
            m,
            index,
            canonicalName: m.name && m.name.trim().length > 0 ? m.name : `Material#${index}`
          }))
          .filter((row) => !filter || row.canonicalName.toLowerCase().includes(filter))
          .slice(0, limit)
          .map(({ m, index, canonicalName }) => ({
            index,
            name: canonicalName,
            diffuse_color: [
              roundNum(m.diffuse_color.r, 4),
              roundNum(m.diffuse_color.g, 4),
              roundNum(m.diffuse_color.b, 4),
              roundNum(m.diffuse_color.a, 4)
            ],
            roughness_factor: roundNum(m.roughness_factor, 4),
            metallic_factor: roundNum(m.metallic_factor, 4),
            emissive_factor: [
              roundNum(m.emissive_factor.x, 4),
              roundNum(m.emissive_factor.y, 4),
              roundNum(m.emissive_factor.z, 4)
            ],
            clearcoat_factor: roundNum(m.clearcoat_factor, 4),
            is_unlit: m.is_unlit
          }));
        const pubSource = renderer?.graphics.render_world_if_created?.publicationSource(scene) ?? null;
        const cookedInstanceCount = pubSource ? pubSource.count : 0;
        const cookedInstances: Array<Record<string, unknown>> = [];
        if (meshNodeCount === 0 && pubSource && pubSource.count > 0) {
          for (let i = 0; i < pubSource.count && cookedInstances.length < limit; i++) {
            const matIdx = pubSource.materialIndices[i];
            const matName = matIdx !== undefined ? (pubSource.materials[matIdx]?.name || `Material#${matIdx}`) : "";
            const instName = `CookedInstance#${i}`;
            if (filter && !instName.toLowerCase().includes(filter) && !matName.toLowerCase().includes(filter)) {
              continue;
            }
            const mBase = i * 16;
            cookedInstances.push({
              name: instName,
              localIndex: i,
              geometryIndex: pubSource.geometryIndices[i] ?? null,
              materialIndex: matIdx ?? null,
              materialName: matName || null,
              position:
                pubSource.currentTransforms.length >= mBase + 16
                  ? [
                      roundNum(pubSource.currentTransforms[mBase + 12]!, 4),
                      roundNum(pubSource.currentTransforms[mBase + 13]!, 4),
                      roundNum(pubSource.currentTransforms[mBase + 14]!, 4)
                    ]
                  : [0, 0, 0]
            });
          }
        }
        return {
          totalNodes,
          cookedInstanceCount,
          nodes,
          ...(cookedInstances.length > 0 ? { cookedInstances } : {}),
          lights,
          materials,
          bounds: computeSceneWorldBounds(scene, filter ?? undefined, renderer),
          undoDepth: this.undoStack.length,
          redoDepth: this.redoStack.length,
          environment: {
            source: scene.physical_environment.source,
            solarEnabled: scene.physical_environment.solarEnabled,
            weatherEnabled: scene.weather.snapshot().enabled,
            weatherPreset: scene.weather.snapshot().preset,
            fogEnabled: scene.volumetrics.enabled,
            lightShaftsEnabled: scene.volumetrics.lightShaftsEnabled
          }
        };
      }
      case "mutate_node": {
        const name = typeof args.name === "string" ? args.name : "";
        if (!name) {
          throw new Error("mutate_node requires a non-empty 'name'");
        }
        const node = findNodeByName(scene, name);
        if (!node) {
          throw new Error(`Node '${name}' not found in scene`);
        }
        if (args.recordUndo !== false) {
          this.pushUndoSnapshot(`scene.mutate_node(${name})`);
        }
        if (args.position !== undefined) {
          const p = asVec3(args.position, "position");
          node.position.set(p[0], p[1], p[2]);
        }
        if (args.rotation !== undefined) {
          const r = asVec3(args.rotation, "rotation");
          const cx = Math.cos(r[0] * 0.5);
          const sx = Math.sin(r[0] * 0.5);
          const cy = Math.cos(r[1] * 0.5);
          const sy = Math.sin(r[1] * 0.5);
          const cz = Math.cos(r[2] * 0.5);
          const sz = Math.sin(r[2] * 0.5);
          node.quaternion.set(
            sx * cy * cz + cx * sy * sz,
            cx * sy * cz - sx * cy * sz,
            cx * cy * sz + sx * sy * cz,
            cx * cy * cz - sx * sy * sz
          );
        }
        if (args.scale !== undefined) {
          if (typeof args.scale === "number" && Number.isFinite(args.scale)) {
            node.scale.set(args.scale, args.scale, args.scale);
          } else {
            const s = asVec3(args.scale, "scale");
            node.scale.set(s[0], s[1], s[2]);
          }
        }
        if (args.lookAt !== undefined) {
          const t = asVec3(args.lookAt, "lookAt");
          node.lookAt({ x: t[0], y: t[1], z: t[2] });
        }
        if (typeof args.visible === "boolean" && "visible" in node) {
          (node as unknown as { visible: boolean }).visible = args.visible;
        }
        node.updateMatrices();
        renderer?.invalidateTemporalHistory();
        return {
          name: node.name,
          position: [roundNum(node.position.x, 4), roundNum(node.position.y, 4), roundNum(node.position.z, 4)],
          scale: [roundNum(node.scale.x, 4), roundNum(node.scale.y, 4), roundNum(node.scale.z, 4)]
        };
      }
      case "upsert_light": {
        const name = typeof args.name === "string" && args.name.trim().length > 0 ? args.name.trim() : `ecp-light-${this.managedLights.size + 1}`;
        const kind = (typeof args.kind === "string" ? args.kind : "point") as LightKindV2;
        if (!["directional", "point", "spot", "rectArea"].includes(kind)) {
          throw new Error(`Unsupported light kind '${kind}'`);
        }
        if (args.recordUndo !== false) {
          this.pushUndoSnapshot(`scene.upsert_light(${name})`);
        }
        let light: Light | undefined = scene.lights.elements.find((l) => l.name === name);
        let created = false;
        if (light && classifyLightKind(light) !== kind) {
          scene.remove(light);
          light = undefined;
        }
        if (!light) {
          light =
            kind === "rectArea"
              ? new RectAreaLight()
              : kind === "spot"
                ? new SpotLight()
                : kind === "point"
                  ? new PointLight()
                  : new DirectionalLight();
          light.name = name;
          scene.add(light);
          this.managedLights.add(name);
          created = true;
        }
        const spec: Partial<LightPresetV2> = {
          name,
          kind,
          ...(typeof args.castsShadow === "boolean" ? { castsShadow: args.castsShadow } : {}),
          ...(args.position !== undefined ? { position: asVec3(args.position, "position") } : {}),
          ...(args.target !== undefined ? { target: asVec3(args.target, "target") } : {}),
          ...(args.color !== undefined ? { color: asVec3(args.color, "color") } : {}),
          ...(typeof args.intensity === "number" ? { intensity: args.intensity } : {}),
          ...(typeof args.distance === "number" ? { distance: args.distance } : {}),
          ...(typeof args.angle === "number" ? { angle: args.angle } : {}),
          ...(typeof args.penumbra === "number" ? { penumbra: args.penumbra } : {}),
          ...(typeof args.width === "number" ? { width: args.width } : {}),
          ...(typeof args.height === "number" ? { height: args.height } : {}),
          ...(typeof args.twoSided === "boolean" ? { twoSided: args.twoSided } : {})
        };
        applyLightSpecToInstance(light, spec);
        renderer?.invalidateTemporalHistory();
        return {
          created,
          light: serializeLightV2(light, scene.lights.elements.indexOf(light), this.managedLights)
        };
      }
      case "remove_light": {
        const name = typeof args.name === "string" ? args.name : "";
        const target = scene.lights.elements.find((l) => l.name === name);
        if (!target) {
          return { removed: false, name };
        }
        if (args.recordUndo !== false) {
          this.pushUndoSnapshot(`scene.remove_light(${name})`);
        }
        scene.remove(target);
        this.managedLights.delete(name);
        renderer?.invalidateTemporalHistory();
        return { removed: true, name };
      }
      case "patch_material": {
        const materials = collectSceneMaterials(scene, renderer);
        const indexed = materials.map((mat, index) => ({
          mat,
          index,
          canonicalName: mat.name && mat.name.trim().length > 0 ? mat.name : `Material#${index}`
        }));
        let targets: Array<{ mat: StandardMaterial; index: number; canonicalName: string }> = [];
        if (typeof args.index === "number" && Number.isInteger(args.index)) {
          const item = indexed[args.index];
          if (item) {
            targets = [item];
          }
        } else if (typeof args.name === "string" && args.name.length > 0) {
          const exact = indexed.filter(
            (item) => item.canonicalName === args.name || `Material#${item.index}` === args.name
          );
          if (exact.length > 0) {
            targets = exact;
          } else {
            const lower = args.name.toLowerCase();
            targets = indexed.filter((item) => item.canonicalName.toLowerCase().includes(lower));
          }
        } else {
          throw new Error("patch_material requires 'name' or 'index'");
        }
        if (targets.length === 0) {
          throw new Error(`No matching StandardMaterial found for ${JSON.stringify({ name: args.name, index: args.index })}`);
        }
        if (args.recordUndo !== false) {
          this.pushUndoSnapshot(`scene.patch_material(${String(args.name ?? args.index)})`);
        }
        const patched: string[] = [];
        for (const { mat, canonicalName } of targets) {
          const matKey = canonicalName;
          if (!this.materialBaselines.has(matKey)) {
            this.materialBaselines.set(matKey, {
              name: matKey,
              diffuse_color: [
                mat.diffuse_color.r,
                mat.diffuse_color.g,
                mat.diffuse_color.b,
                mat.diffuse_color.a
              ],
              roughness_factor: mat.roughness_factor,
              metallic_factor: mat.metallic_factor,
              emissive_factor: [mat.emissive_factor.x, mat.emissive_factor.y, mat.emissive_factor.z],
              normal_scale: mat.normal_scale,
              clearcoat_factor: mat.clearcoat_factor,
              clearcoat_roughness_factor: mat.clearcoat_roughness_factor,
              alpha_cutoff: mat.alpha_cutoff,
              is_unlit: mat.is_unlit
            });
          }
          const override: MaterialOverrideV2 = {
            name: matKey,
            ...(args.diffuse_color !== undefined ? { diffuse_color: asVec4(args.diffuse_color, "diffuse_color") } : {}),
            ...(typeof args.roughness_factor === "number" ? { roughness_factor: args.roughness_factor } : {}),
            ...(typeof args.metallic_factor === "number" ? { metallic_factor: args.metallic_factor } : {}),
            ...(args.emissive_factor !== undefined ? { emissive_factor: asVec3(args.emissive_factor, "emissive_factor") } : {}),
            ...(typeof args.normal_scale === "number" ? { normal_scale: args.normal_scale } : {}),
            ...(typeof args.clearcoat_factor === "number" ? { clearcoat_factor: args.clearcoat_factor } : {}),
            ...(typeof args.clearcoat_roughness_factor === "number"
              ? { clearcoat_roughness_factor: args.clearcoat_roughness_factor }
              : {}),
            ...(typeof args.alpha_cutoff === "number" ? { alpha_cutoff: args.alpha_cutoff } : {}),
            ...(typeof args.is_unlit === "boolean" ? { is_unlit: args.is_unlit } : {})
          };
          applyMaterialOverrideToMaterial(mat, override);
          const prev = this.materialOverrides.get(override.name);
          this.materialOverrides.set(override.name, { ...prev, ...override });
          patched.push(override.name);
        }
        renderer?.invalidateTemporalHistory();
        return { patchedCount: patched.length, materials: patched };
      }
      case "patch_lookdev": {
        if (args.recordUndo !== false) {
          this.pushUndoSnapshot("scene.patch_lookdev");
        }
        return applyScenePresetV2(args, {
          renderer,
          scene,
          camera,
          controls,
          managedLightNames: this.managedLights,
          recordMaterialOverride: (ov) => this.materialOverrides.set(ov.name, ov)
        });
      }
      case "mount_glb": {
        const url = typeof args.url === "string" ? args.url : "";
        if (!url) {
          throw new Error("mount_glb requires a 'url'");
        }
        const activeRenderer = this.requireRenderer();
        const asset = await loadModel(url);
        const instance = asset.instantiate();
        const mountName = typeof args.name === "string" && args.name.length > 0 ? args.name : `glb-${Date.now()}`;
        instance.name = mountName;
        if (args.position !== undefined) {
          const p = asVec3(args.position, "position");
          instance.position.set(p[0], p[1], p[2]);
        }
        if (typeof args.scale === "number" && Number.isFinite(args.scale)) {
          instance.scale.set(args.scale, args.scale, args.scale);
        } else if (Array.isArray(args.scale)) {
          const s = asVec3(args.scale, "scale");
          instance.scale.set(s[0], s[1], s[2]);
        }
        instance.updateMatrices();
        scene.add(instance);
        await activeRenderer.prepare(scene);
        activeRenderer.invalidateTemporalHistory();
        let framed: unknown = null;
        if (args.autoFrame === true && camera) {
          framed = this.handleCamera("frame_bounds", { node: mountName });
        }
        return { mounted: true, name: mountName, url, framed };
      }
      case "mount_cooked": {
        const url = typeof args.url === "string" ? args.url : "";
        if (!url) {
          throw new Error("mount_cooked requires a 'url' pointing to release.json");
        }
        const activeRenderer = this.requireRenderer();
        const replaceScene = args.replaceScene !== false;
        // Fetch and verify release metadata BEFORE releasing the active scene so
        // requestAnimationFrame cannot re-prepare an empty CPU scene in the gap.
        const source = await loadAssetRelease(url, undefined, undefined, { rangeConcurrency: 8 });
        try {
          if (replaceScene) {
            if (activeRenderer.graphics.render_world_if_created?.runtime(scene)) {
              await activeRenderer.releaseScene(scene);
            }
            if (this.mountedRelease) {
              await this.mountedRelease.close();
              this.mountedRelease = null;
            }
            for (const child of [...scene.root.children]) {
              const isLight = (child as unknown as { isLight?: boolean }).isLight === true;
              if (!isLight) {
                scene.remove(child);
              }
            }
          }
          this.mountedRelease = source;
          const b = source.product.bounds;
          const center: Vec3Tuple = [
            roundNum((b[0]! + b[3]!) * 0.5, 4),
            roundNum((b[1]! + b[4]!) * 0.5, 4),
            roundNum((b[2]! + b[5]!) * 0.5, 4)
          ];
          const radius = roundNum(
            Math.max(1e-3, Math.hypot(b[3]! - b[0]!, b[4]! - b[1]!, b[5]! - b[2]!) * 0.5),
            4
          );
          let framed: unknown = null;
          if (args.autoFrame !== false && camera) {
            const halfFov = Math.max(0.1, camera.fovRadians * 0.5);
            const dist = (radius / Math.sin(halfFov)) * 1.35;
            const yawRad =
              typeof args.yawDeg === "number" && Number.isFinite(args.yawDeg)
                ? (args.yawDeg * Math.PI) / 180
                : (35 * Math.PI) / 180;
            const pitchRad =
              typeof args.pitchDeg === "number" && Number.isFinite(args.pitchDeg)
                ? (args.pitchDeg * Math.PI) / 180
                : (20 * Math.PI) / 180;
            const pos: Vec3Tuple = [
              center[0] + dist * Math.cos(pitchRad) * Math.sin(yawRad),
              center[1] + dist * Math.sin(pitchRad),
              center[2] + dist * Math.cos(pitchRad) * Math.cos(yawRad)
            ];
            const orbitCtrl = controls as { maxDistance?: number } | undefined;
            if (orbitCtrl && typeof orbitCtrl.maxDistance === "number" && orbitCtrl.maxDistance < dist * 3) {
              orbitCtrl.maxDistance = dist * 4;
            }
            applyCameraPose(camera, { position: pos, target: center }, controls, activeRenderer, true);
            framed = extractCameraPresetV2(camera, controls);
          }
          await activeRenderer.attachAssetRelease(scene, source, { camera });
          activeRenderer.invalidateTemporalHistory();
          // Wait until cooked geometry/materials finish initial streaming & render live frames.
          const settleAbort = new AbortController();
          const settleTimer = setTimeout(() => settleAbort.abort(), 15000);
          try {
            await activeRenderer.whenSceneSettled(scene, settleAbort.signal);
          } catch {
            // Bounded wait: proceed if view refinement is still streaming beyond 15s.
          } finally {
            clearTimeout(settleTimer);
          }
          const startFrame = activeRenderer.frame_count;
          const deadline = performance.now() + 8000;
          while (
            (activeRenderer.frame_count < startFrame + 4 ||
              activeRenderer.inspectSurfaceProducts() === null) &&
            performance.now() < deadline
          ) {
            await nextAnimationFrame();
          }
          await activeRenderer.device.queue.onSubmittedWorkDone();
          return {
            mounted: true,
            mode: "cooked",
            releaseId: source.release.root.releaseId,
            url,
            materialCount: source.materials.length,
            imageCount: source.product.images.length,
            bounds: {
              min: [roundNum(b[0]!, 4), roundNum(b[1]!, 4), roundNum(b[2]!, 4)],
              max: [roundNum(b[3]!, 4), roundNum(b[4]!, 4), roundNum(b[5]!, 4)],
              center,
              radius
            },
            framed
          };
        } catch (error) {
          if (this.mountedRelease === source) {
            this.mountedRelease = null;
          }
          await source.close().catch(() => {});
          throw error;
        }
      }
      case "checkpoint_save": {
        const name = typeof args.name === "string" && args.name.trim().length > 0 ? args.name.trim() : "default";
        const preset = this.exportCurrentPreset();
        const savedAt = preset.exportedAt;
        this.checkpoints.set(name, { savedAt, preset });
        return { name, savedAt, checkpointCount: this.checkpoints.size };
      }
      case "checkpoint_restore": {
        const name = typeof args.name === "string" && args.name.trim().length > 0 ? args.name.trim() : "default";
        const entry = this.checkpoints.get(name);
        if (!entry) {
          throw new Error(
            `Checkpoint '${name}' not found. Available: ${[...this.checkpoints.keys()].join(", ") || "none"}`
          );
        }
        if (args.recordUndo !== false) {
          this.pushUndoSnapshot(`scene.checkpoint_restore(${name})`);
        }
        const report = this.restorePresetSnapshot(entry.preset);
        return { restored: name, savedAt: entry.savedAt, ...report };
      }
      case "checkpoint_list": {
        return [...this.checkpoints.entries()].map(([name, entry]) => ({
          name,
          savedAt: entry.savedAt
        }));
      }
      case "undo": {
        const entry = this.undoStack.pop();
        if (!entry) {
          return {
            undone: false,
            reason: "Undo stack is empty",
            undoDepth: 0,
            redoDepth: this.redoStack.length
          };
        }
        const current = this.exportCurrentPreset();
        this.redoStack.push({ label: entry.label, savedAt: current.exportedAt, preset: current });
        if (this.redoStack.length > MAX_UNDO_DEPTH) {
          this.redoStack.shift();
        }
        const report = this.restorePresetSnapshot(entry.preset);
        return {
          undone: true,
          label: entry.label,
          savedAt: entry.savedAt,
          undoDepth: this.undoStack.length,
          redoDepth: this.redoStack.length,
          ...report
        };
      }
      case "redo": {
        const entry = this.redoStack.pop();
        if (!entry) {
          return {
            redone: false,
            reason: "Redo stack is empty",
            undoDepth: this.undoStack.length,
            redoDepth: 0
          };
        }
        const current = this.exportCurrentPreset();
        this.undoStack.push({ label: entry.label, savedAt: current.exportedAt, preset: current });
        if (this.undoStack.length > MAX_UNDO_DEPTH) {
          this.undoStack.shift();
        }
        const report = this.restorePresetSnapshot(entry.preset);
        return {
          redone: true,
          label: entry.label,
          savedAt: entry.savedAt,
          undoDepth: this.undoStack.length,
          redoDepth: this.redoStack.length,
          ...report
        };
      }
      case "history": {
        return {
          maxDepth: MAX_UNDO_DEPTH,
          undoDepth: this.undoStack.length,
          redoDepth: this.redoStack.length,
          undoLabels: this.undoStack.map((e) => ({ label: e.label, savedAt: e.savedAt })),
          redoLabels: this.redoStack.map((e) => ({ label: e.label, savedAt: e.savedAt })),
          checkpoints: [...this.checkpoints.entries()].map(([name, e]) => ({ name, savedAt: e.savedAt }))
        };
      }
      case "preset_export": {
        return this.exportCurrentPreset();
      }
      case "preset_apply": {
        const payload = (args.preset ?? args) as Record<string, unknown>;
        if (args.recordUndo !== false) {
          this.pushUndoSnapshot("scene.preset_apply");
        }
        return applyScenePresetV2(payload, {
          renderer,
          scene,
          camera,
          controls,
          managedLightNames: this.managedLights,
          recordMaterialOverride: (ov) => this.materialOverrides.set(ov.name, ov)
        });
      }
      default:
        throw new Error(`Unknown scene action '${action}'`);
    }
  }

  private pushUndoSnapshot(label: string): void {
    const preset = this.exportCurrentPreset();
    this.undoStack.push({ label, savedAt: preset.exportedAt, preset });
    if (this.undoStack.length > MAX_UNDO_DEPTH) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0;
  }

  private restorePresetSnapshot(targetPreset: ScenePresetV2): ReturnType<typeof applyScenePresetV2> {
    const targetNames = new Set((targetPreset.materialOverrides ?? []).map((ov) => ov.name));
    const revertOverrides: MaterialOverrideV2[] = [];
    for (const [matName, baseline] of this.materialBaselines) {
      if (!targetNames.has(matName) && this.materialOverrides.has(matName)) {
        revertOverrides.push(baseline);
        this.materialOverrides.delete(matName);
      }
    }
    const presetToApply: ScenePresetV2 =
      revertOverrides.length > 0
        ? {
            ...targetPreset,
            materialOverrides: [...revertOverrides, ...(targetPreset.materialOverrides ?? [])]
          }
        : targetPreset;
    return applyScenePresetV2(presetToApply, {
      renderer: this.renderer ?? undefined,
      scene: this.scene ?? undefined,
      camera: this.camera ?? undefined,
      controls: this.resolveControls(),
      managedLightNames: this.managedLights,
      recordMaterialOverride: (ov) => {
        if (targetNames.has(ov.name)) {
          this.materialOverrides.set(ov.name, ov);
        }
      }
    });
  }

  private exportCurrentPreset(): ScenePresetV2 {
    return exportScenePresetV2({
      example: this.enrichment.exampleId ?? "unknown",
      title: this.enrichment.title ?? (typeof document !== "undefined" ? document.title : undefined),
      url: typeof location !== "undefined" ? location.href : undefined,
      renderer: this.renderer ?? undefined,
      scene: this.scene ?? undefined,
      camera: this.camera ?? undefined,
      controls: this.resolveControls(),
      materialOverrides: [...this.materialOverrides.values()],
      managedLightNames: this.managedLights
    });
  }

  // ── Domain 5: visual ─────────────────────────────────────────────────────

  private async handleVisual(action: string, args: Record<string, unknown>): Promise<unknown> {
    const renderer = this.requireRenderer();
    switch (action) {
      case "list_debug_views": {
        return {
          active: renderer.render_debug_view,
          views: renderer.devtoolsPort.read.debugViews()
        };
      }
      case "set_debug_view": {
        const view = typeof args.view === "string" ? (args.view as RenderDebugView) : "none";
        if (!RENDER_DEBUG_VIEW_OPTIONS.some((entry) => entry.view === view)) {
          throw new Error(`Unknown RenderDebugView '${view}'`);
        }
        const status = getRenderDebugViewStatus(view);
        if (status.status === "unsupported") {
          throw new Error(`RenderDebugView '${view}' is unsupported: ${status.reason}`);
        }
        const portEntry = renderer.devtoolsPort.read.debugViews().find((entry) => entry.view === view);
        if (portEntry && portEntry.status === "unsupported") {
          throw new Error(`RenderDebugView '${view}' is currently unavailable: ${portEntry.reason}`);
        }
        renderer.render_debug_view = view;
        renderer.invalidateTemporalHistory();
        return { active: renderer.render_debug_view };
      }
      case "set_ui_visible": {
        const visible = Boolean(args.visible);
        this.applyUiVisibility(visible);
        return { uiVisible: this.uiVisible };
      }
      case "wait_settle": {
        const targetFrames =
          typeof args.frames === "number" && Number.isFinite(args.frames)
            ? Math.max(1, Math.min(240, Math.floor(args.frames)))
            : 6;
        const waitVsmClean = args.waitVsmClean === true;
        const timeoutMs =
          typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
            ? Math.max(500, Math.min(60000, args.timeoutMs))
            : 15000;
        const startFrame = renderer.frame_count;
        const startAt = performance.now();
        const deadline = startAt + timeoutMs;

        while (renderer.frame_count < startFrame + targetFrames) {
          if (renderer.deviceLost) {
            throw new Error("Device lost while waiting for frames to settle");
          }
          if (performance.now() > deadline) {
            break;
          }
          await nextAnimationFrame();
        }
        if (waitVsmClean && renderer.shadowVisibilityEnabled) {
          while (performance.now() < deadline) {
            const diag = renderer.vsmDiagnostics() as unknown as Record<string, unknown>;
            const pending = Number(diag?.pendingPages ?? 0);
            if (pending === 0) {
              break;
            }
            await nextAnimationFrame();
          }
        }
        await renderer.device.queue.onSubmittedWorkDone();
        return {
          settledFrames: renderer.frame_count - startFrame,
          frameCount: renderer.frame_count,
          elapsedMs: roundNum(performance.now() - startAt, 2),
          vsmDiagnostics: renderer.shadowVisibilityEnabled ? renderer.vsmDiagnostics() : null
        };
      }
      case "inspect_pixel": {
        return this.probeGpuPixel(args, true);
      }
      case "inspect_pixel_full": {
        return this.auditReadback.inspectPixelFull(
          renderer,
          this.requireCamera(),
          args,
          (slot) => this.resolveInstanceIdentity(slot)
        );
      }
      case "capture_aov_float": {
        return this.auditReadback.captureAovChannels(renderer, this.requireCamera(), args);
      }
      case "list_aov_channels": {
        return { channels: ECP_AOV_CHANNELS, catalog: ECP_PRODUCT_CATALOG };
      }
      case "set_capture_overrides": {
        // Capture-only altered workload (render diagnostics v3 knob sweep / T2 reference mode).
        const ids = Array.isArray(args.off) ? args.off.map((id) => String(id)) : [];
        return { ...armCaptureOverrides(ids), known: CAPTURE_OVERRIDE_IDS };
      }
      case "clear_capture_overrides": {
        return { ...clearCaptureOverrides(), known: CAPTURE_OVERRIDE_IDS };
      }
      case "set_capture_taps": {
        // Capture-only in-pass copies of transient products at their real write domain (plan V2 §2.2 step 3).
        const ids = Array.isArray(args.taps) ? args.taps.map((id) => String(id)) : [];
        return { ...armCaptureTaps(ids), known: CAPTURE_TAP_IDS };
      }
      case "clear_capture_taps": {
        return { ...clearCaptureTaps(), known: CAPTURE_TAP_IDS };
      }
      case "poison_taa_input_transient": {
        // Negative control (plan V2 §2.2 step 3): overwrite the recycled transient NativeTaa last read with a known
        // pattern after submit. pre_taa_hdr_legacy must then read the pattern; the taa.input tap must not.
        const renderer = this.requireRenderer();
        const tex = renderer.inspectAuditProducts()?.preTaaHdr ?? null;
        if (!tex) return { poisoned: false, reason: "no NativeTaa input texture recorded" };
        if (tex.format !== "rgba16float") return { poisoned: false, reason: `unsupported format ${tex.format}` };
        if ((tex.usage & GPUTextureUsage.COPY_DST) === 0) return { poisoned: false, reason: "transient lacks COPY_DST" };
        const value = typeof args.value === "number" ? args.value : 4096;
        const half = float32ToHalf(value);
        const data = new Uint16Array(tex.width * 4 * tex.height);
        for (let i = 0; i < tex.width * tex.height; i++) data.set([half, 0, half, 0x3c00], i * 4);
        renderer.device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: tex.width * 8 }, [tex.width, tex.height]);
        return { poisoned: true, value, width: tex.width, height: tex.height, label: tex.label ?? "" };
      }
      case "set_lighting_terms": {
        // Capture-only (M0 / C0): the deferred env-gi pass also writes per-pixel lighting terms, read back
        // through capture_aov_float term_* channels from the next rendered frame on.
        return setLightingTermsCapture(args.on !== false);
      }
      case "reset_temporal_and_caches": {
        // Capture-only fast in-page pose isolation: clears GI surface cache + temporal histories + optional VSM/exposure
        // without paying a cold page reload, eliminating cross-pose cache contamination on shared sessions.
        const scene = this.scene ?? null;
        const clearGi = args.giCache !== false;
        const clearVsm = args.vsm === true;
        const clearExposure = args.exposure === true;
        let giCacheCleared = false;
        let worldSdfPendingBacklog: number | null = null;
        if (scene) {
          const giState = renderer.globalIlluminationOracleWorldState(scene);
          worldSdfPendingBacklog = (giState?.worldSdf as { pendingBacklog?: number } | undefined)?.pendingBacklog ?? null;
          if (clearGi && giState) {
            if (typeof giState.resetDiagnosticState === "function") {
              giState.resetDiagnosticState();
              giCacheCleared = true;
            } else if (giState.surfaceCache) {
              giState.surfaceCache.requestDiagnosticClear();
              giCacheCleared = true;
            }
          }
        }
        if (clearVsm) {
          renderer.invalidateVsmPages(); // also calls invalidateTemporalHistory()
        } else {
          renderer.invalidateTemporalHistory();
        }
        let exposureReset = false;
        if (clearExposure) {
          try {
            renderer.resetExposure();
            exposureReset = true;
          } catch {
            // Default view may not have rendered yet.
          }
        }
        return {
          giCacheCleared,
          vsmInvalidated: clearVsm,
          temporalInvalidated: true,
          exposureReset,
          worldSdfPendingBacklog
        };
      }
      case "scan_anomalies": {
        return this.scanHdrAnomalies(args);
      }
      case "bake_sky_equirect": {
        // Capture-only: the engine's own physical sky as an equirect map for the T1 Cycles oracle.
        const scene = this.requireScene();
        const worlds = (renderer as unknown as { worldStates?: Map<Scene, { physical: PhysicalEnvironmentRuntime | null }> }).worldStates;
        const physical = worlds?.get(scene)?.physical ?? null;
        if (!physical) throw new Error("bake_sky_equirect needs a scene with the physical environment");
        const camera = this.requireCamera();
        const m = camera.worldMatrix;
        const skyViewOverride = (
          renderer as unknown as { _defaultViewState?: { atmosphereView?: { skyView?: GPUTextureView } } }
        )._defaultViewState?.atmosphereView?.skyView;
        const bake = await bakeSkyEquirect(
          renderer.device!,
          physical,
          [m[12]!, m[13]!, m[14]!],
          typeof args.width === "number" ? args.width : 1024,
          typeof args.height === "number" ? args.height : 512,
          skyViewOverride
        );
        // The physical sun is stored top-of-atmosphere; direct lighting and GI use the ground-level value.
        const snap = scene.physical_environment.snapshot();
        const sd = snap.sunDirectionWorld;
        const sl = Math.hypot(sd[0]!, sd[1]!, sd[2]!) || 1;
        const groundSunIrradiance = physicalGroundSunIrradiance(snap.sunIrradiance, sd[1]! / sl);
        const bytes = new Uint8Array(bake.rgb.buffer, bake.rgb.byteOffset, bake.rgb.byteLength);
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
        return {
          width: bake.width,
          height: bake.height,
          layout: "f32-rgb-linear-equirect, rows top-to-bottom, Blender Environment Texture convention",
          skyLuminanceScale: bake.skyLuminanceScale,
          skyIblScale: bake.skyIblScale,
          worldToUnit: bake.worldToUnit,
          source: scene.physical_environment.source,
          sunIrradianceTopOfAtmosphere: [...snap.sunIrradiance],
          groundSunIrradiance,
          rgbBase64: btoa(bin)
        };
      }
      default:
        throw new Error(`Unknown visual action '${action}'`);
    }
  }

  // ── Domain 5B: arch (FrameGraph DAG, TemporalHistory, VRAM soak) ─────────

  private async handleArch(action: string): Promise<unknown> {
    const renderer = this.requireRenderer();
    switch (action) {
      case "audit_framegraph":
        return this.auditReadback.auditFrameGraph(renderer);
      case "vram_snapshot": {
        const snap = renderer.graphics.resource_accounting.snapshot(true);
        const byOwner = new Map<string, { logicalBytes: number; estimatedBytes: number; liveCount: number; retiredCount: number }>();
        const byCategory = new Map<string, { logicalBytes: number; estimatedBytes: number; liveCount: number; retiredCount: number }>();
        for (const row of snap.resources) {
          const own = byOwner.get(row.owner) ?? { logicalBytes: 0, estimatedBytes: 0, liveCount: 0, retiredCount: 0 };
          own.logicalBytes += row.knownLogicalBytes;
          own.estimatedBytes += row.estimatedFootprintBytes;
          own.liveCount += row.liveCount;
          own.retiredCount += row.retiredCount;
          byOwner.set(row.owner, own);

          const cat = byCategory.get(row.category) ?? { logicalBytes: 0, estimatedBytes: 0, liveCount: 0, retiredCount: 0 };
          cat.logicalBytes += row.knownLogicalBytes;
          cat.estimatedBytes += row.estimatedFootprintBytes;
          cat.liveCount += row.liveCount;
          cat.retiredCount += row.retiredCount;
          byCategory.set(row.category, cat);
        }
        return {
          frameCount: renderer.frame_count,
          revision: snap.revision,
          liveBytes: snap.liveBytes,
          liveMiB: roundNum(snap.liveBytes / 1048576, 3),
          retiredBytes: snap.retiredBytes,
          retiredMiB: roundNum(snap.retiredBytes / 1048576, 3),
          owners: [...byOwner.entries()]
            .map(([owner, v]) => ({
              owner,
              bytes: v.logicalBytes + v.estimatedBytes,
              miB: roundNum((v.logicalBytes + v.estimatedBytes) / 1048576, 3),
              liveCount: v.liveCount,
              retiredCount: v.retiredCount
            }))
            .sort((a, b) => b.bytes - a.bytes),
          categories: Object.fromEntries(
            [...byCategory.entries()].map(([k, v]) => [
              k,
              {
                bytes: v.logicalBytes + v.estimatedBytes,
                miB: roundNum((v.logicalBytes + v.estimatedBytes) / 1048576, 3),
                liveCount: v.liveCount,
                retiredCount: v.retiredCount
              }
            ])
          )
        };
      }
      default:
        throw new Error(`Unknown arch action '${action}'`);
    }
  }

  private ensureAnomalyScanPipeline(device: GPUDevice): {
    pipeline: GPUComputePipeline;
    layout: GPUBindGroupLayout;
  } {
    if (this.scanDevice === device && this.scanPipeline && this.scanLayout) {
      return { pipeline: this.scanPipeline, layout: this.scanLayout };
    }
    const layout = device.createBindGroupLayout({
      label: "ECP/hdr-anomaly-scan-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const module = device.createShaderModule({
      label: "ECP/hdr-anomaly-scan-wgsl",
      code: HDR_ANOMALY_SCAN_WGSL
    });
    const pipeline = device.createComputePipeline({
      label: "ECP/hdr-anomaly-scan-pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module, entryPoint: "main" }
    });
    this.scanDevice = device;
    this.scanLayout = layout;
    this.scanPipeline = pipeline;
    return { pipeline, layout };
  }

  private async scanHdrAnomalies(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const renderer = this.requireRenderer();
    const products = renderer.inspectSurfaceProducts();
    if (!products) {
      throw new Error("ECP: No prepared NativeSurface products yet (render at least one frame first)");
    }
    const device = renderer.device;
    const width = products.hdr.width;
    const height = products.hdr.height;
    const fireflyThreshold =
      typeof args.fireflyThreshold === "number" && Number.isFinite(args.fireflyThreshold) && args.fireflyThreshold > 0
        ? args.fireflyThreshold
        : 100.0;

    const { pipeline, layout } = this.ensureAnomalyScanPipeline(device);
    const paramBuf = device.createBuffer({
      label: "ECP/hdr-anomaly-params",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const statsBuf = device.createBuffer({
      label: "ECP/hdr-anomaly-stats",
      size: HDR_ANOMALY_OUT_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    const stagingBuf = device.createBuffer({
      label: "ECP/hdr-anomaly-staging",
      size: HDR_ANOMALY_OUT_BYTES,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });

    try {
      const paramRaw = new ArrayBuffer(16);
      const paramU32 = new Uint32Array(paramRaw);
      const paramF32 = new Float32Array(paramRaw);
      paramU32[0] = width;
      paramU32[1] = height;
      paramF32[2] = fireflyThreshold;
      paramU32[3] = 0;
      device.queue.writeBuffer(paramBuf, 0, paramRaw);
      device.queue.writeBuffer(statsBuf, 0, new Uint32Array(HDR_ANOMALY_OUT_BYTES / 4));

      const bindGroup = device.createBindGroup({
        label: "ECP/hdr-anomaly-bg",
        layout,
        entries: [
          { binding: 0, resource: products.hdr.createView() },
          { binding: 1, resource: products.visibility.createView() },
          { binding: 2, resource: { buffer: paramBuf } },
          { binding: 3, resource: { buffer: statsBuf } }
        ]
      });

      const t0 = performance.now();
      const encoder = device.createCommandEncoder({ label: "ECP/hdr-anomaly-scan" });
      const pass = encoder.beginComputePass({ label: "ECP/hdr-anomaly-scan-pass" });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8), 1);
      pass.end();
      encoder.copyBufferToBuffer(statsBuf, 0, stagingBuf, 0, HDR_ANOMALY_OUT_BYTES);
      device.queue.submit([encoder.finish()]);

      await stagingBuf.mapAsync(GPUMapMode.READ, 0, HDR_ANOMALY_OUT_BYTES);
      const mapped = stagingBuf.getMappedRange(0, HDR_ANOMALY_OUT_BYTES);
      const u32 = new Uint32Array(mapped.slice(0));
      const f32 = new Float32Array(u32.buffer);
      stagingBuf.unmap();
      const elapsedMs = roundNum(performance.now() - t0, 2);

      const nanCount = u32[0]!;
      const infCount = u32[1]!;
      const negativeCount = u32[2]!;
      const fireflyCount = u32[3]!;
      const maxLuminance = f32[4]!;
      const maxPacked = u32[5]!;
      const maxX = maxPacked & 0xffff;
      const maxY = (maxPacked >>> 16) & 0xffff;
      const recordedCount = Math.min(HDR_ANOMALY_MAX_SAMPLES, u32[6]!);
      const kindLabel = (k: number): string =>
        k === 1 ? "nan" : k === 2 ? "inf" : k === 3 ? "negative" : "firefly";

      const samples: Array<Record<string, unknown>> = [];
      for (let i = 0; i < recordedCount; i++) {
        const base = HDR_ANOMALY_HEADER_WORDS + i * HDR_ANOMALY_SAMPLE_WORDS;
        const k = u32[base]!;
        const sx = u32[base + 1]!;
        const sy = u32[base + 2]!;
        const sr = f32[base + 3]!;
        const sg = f32[base + 4]!;
        const sb = f32[base + 5]!;
        const vis = decodeVisibilityKey([u32[base + 6]!, u32[base + 7]!]);
        const identity = vis.kind === "valid" ? this.resolveInstanceIdentity(vis.instanceSlot) : null;
        samples.push({
          kind: kindLabel(k),
          pixel: [sx, sy],
          uv: [roundNum((sx + 0.5) / width, 5), roundNum((sy + 0.5) / height, 5)],
          hdrRgb: [
            Number.isFinite(sr) ? roundNum(sr, 6) : String(sr),
            Number.isFinite(sg) ? roundNum(sg, 6) : String(sg),
            Number.isFinite(sb) ? roundNum(sb, 6) : String(sb)
          ],
          visibility: vis,
          mesh: identity?.mesh ?? null,
          material: identity?.material ?? null
        });
      }

      return {
        clean: nanCount === 0 && infCount === 0 && negativeCount === 0,
        resolution: [width, height],
        totalPixels: width * height,
        fireflyThreshold,
        nanCount,
        infCount,
        negativeCount,
        fireflyCount,
        maxLuminance: Number.isFinite(maxLuminance) ? roundNum(maxLuminance, 4) : String(maxLuminance),
        maxPixel: [maxX, maxY],
        maxUv: [roundNum((maxX + 0.5) / width, 5), roundNum((maxY + 0.5) / height, 5)],
        sampleCount: recordedCount,
        samples,
        elapsedMs
      };
    } finally {
      paramBuf.destroy();
      statsBuf.destroy();
      stagingBuf.destroy();
    }
  }

  private applyUiVisibility(visible: boolean): void {
    this.uiVisible = visible;
    for (const handler of this.uiToggleHandlers) {
      try {
        handler(visible);
      } catch {
        // Keep sibling UI controllers isolated.
      }
    }
    if (typeof document !== "undefined") {
      let styleEl = document.getElementById(ECP_HIDE_UI_STYLE_ID) as HTMLStyleElement | null;
      if (!styleEl) {
        styleEl = document.createElement("style");
        styleEl.id = ECP_HIDE_UI_STYLE_ID;
        styleEl.textContent = `
          html[data-ecp-hide-ui="1"] .eengine-director-root,
          html[data-ecp-hide-ui="1"] .example-debug-panel,
          html[data-ecp-hide-ui="1"] .example-devtools-launcher,
          html[data-ecp-hide-ui="1"] .eengine-loading-screen,
          html[data-ecp-hide-ui="1"] .eengine-vt-inspector,
          html[data-ecp-hide-ui="1"] .tp-dfwv,
          html[data-ecp-hide-ui="1"] body > :not(canvas):not(main):not(#app):not(#root):not(#viewport) {
            opacity: 0 !important;
            visibility: hidden !important;
            pointer-events: none !important;
          }
        `;
        document.head.append(styleEl);
      }
      if (visible) {
        document.documentElement.removeAttribute("data-ecp-hide-ui");
      } else {
        document.documentElement.setAttribute("data-ecp-hide-ui", "1");
      }
    }
  }

  // ── Domain 6: perf ───────────────────────────────────────────────────────

  private async handlePerf(action: string, args: Record<string, unknown>): Promise<unknown> {
    const renderer = this.requireRenderer();
    switch (action) {
      case "capture":
        return this.runPerfCapture(renderer, args);
      case "audit_memory":
        return this.auditMemory(renderer);
      case "set_effects":
        return this.applyEffectsPatch(renderer, args);
      case "compare": {
        const baseline = args.baseline as CaptureDocument | undefined;
        const candidate = args.candidate as CaptureDocument | undefined;
        if (!baseline || !candidate) {
          throw new Error("perf.compare requires 'baseline' and 'candidate' CaptureDocuments");
        }
        return compareCaptures(baseline, candidate);
      }
      default:
        throw new Error(`Unknown perf action '${action}'`);
    }
  }

  private async runPerfCapture(
    renderer: Renderer,
    args: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const runtime = renderer.devtools;
    const capacities = runtime.capacities;
    const frames = Math.max(
      1,
      Math.min(
        capacities.captureFrameSlots,
        typeof args.frames === "number" && Number.isFinite(args.frames) ? Math.floor(args.frames) : 32
      )
    );
    const warmup = Math.max(
      0,
      Math.min(120, typeof args.warmup === "number" && Number.isFinite(args.warmup) ? Math.floor(args.warmup) : 8)
    );
    const profileKind =
      args.profile === "work" || args.profile === "visibility" ? args.profile : "daily";
    const includeDocument = args.includeDocument === true;
    const timeoutMs =
      typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
        ? Math.max(5000, Math.min(180000, args.timeoutMs))
        : 60000;

    const priorMode = runtime.mode;
    if (runtime.captureState === "finalized" || runtime.captureState === "partial") {
      runtime.releaseCapture();
    } else if (runtime.captureState !== null) {
      runtime.stopCapture("ecp-preempt");
    }

    // Ensure any retiring timing/readback slots from prior captures settle cleanly.
    await renderer.device.queue.onSubmittedWorkDone();
    await delayMs(20);

    const profileId = prepareRendererProfile(runtime, {
      mode: "capture",
      timestampEveryAttempts: 1,
      commandSpan: true,
      geometryHeaders: profileKind === "work",
      vsmHeaders: profileKind === "work",
      visibilityCounters: profileKind === "visibility",
      producerGroups: profileKind === "work" ? ["work", "weather"] : []
    });

    const conditions: CaptureConditions = (args.conditions as CaptureConditions | undefined) ?? {
      scene: this.enrichment.exampleId ?? "live-scene",
      camera: JSON.stringify(this.camera ? extractCameraPresetV2(this.camera, this.resolveControls()).position : "none"),
      residency: "settled",
      thermal: "controlled"
    };

    const startAt = performance.now();
    const deadline = startAt + timeoutMs;

    runtime.startCapture({
      profileId,
      warmupSuccessfulFrames: warmup,
      conditions,
      limits: {
        maxFrames: frames,
        maxBytes: capacities.budgetBytes,
        maxSpansPerFrame: capacities.spansPerFrame,
        maxMetricSamplesPerFrame: capacities.metricsPerFrame,
        maxJobs: capacities.maxJobs,
        maxTopologyVersions: capacities.maxTopologies,
        prepareTimeoutMs: timeoutMs,
        warmupTimeoutMs: timeoutMs,
        maxRecordDurationMs: timeoutMs,
        drainTimeoutMs: 15000
      }
    });
    runtime.capturePrepared();
    renderer.observeDevToolsResources();

    try {
      while (runtime.captureState !== "finalized" && runtime.captureState !== "partial") {
        if (renderer.deviceLost) {
          throw new Error("WebGPU device lost during perf capture");
        }
        if (performance.now() > deadline) {
          runtime.stopCapture("ecp-timeout");
        }
        runtime.poll();
        await nextAnimationFrame();
      }
      await renderer.device.queue.onSubmittedWorkDone();
      runtime.poll();

      const doc = runtime.captureDocument();
      const commandMs: number[] = [];
      const productionUnionMs: number[] = [];
      const unattributedMs: number[] = [];
      const hostWallMs: number[] = [];
      const scopeSeries = new Map<string, { owner: string; name: string; samples: number[] }>();
      let completeGpuFrames = 0;

      for (const frame of doc.frames) {
        if (frame.outcome !== "submitted" || frame.finalization !== "complete") {
          continue;
        }
        if (frame.cpuEndMs !== null) {
          hostWallMs.push(frame.cpuEndMs - frame.cpuBeginMs);
        }
        const intervals = gpuFrameIntervals(runtime.catalog, frame);
        if (intervals.complete) {
          completeGpuFrames++;
        }
        if (intervals.commandMs !== null) {
          commandMs.push(intervals.commandMs);
        }
        if (intervals.productionUnionMs > 0) {
          productionUnionMs.push(intervals.productionUnionMs);
        }
        if (intervals.unattributedMs !== null) {
          unattributedMs.push(intervals.unattributedMs);
        }
        const perFrameScopes = new Map<string, { owner: string; name: string; ms: number }>();
        for (const timing of frame.timings) {
          const scope = runtime.catalog.scope(timing.scopeId);
          if (scope.domain !== "gpu" || scope.role !== "production") {
            continue;
          }
          if (timing.status !== "available" || timing.durationMs === null) {
            continue;
          }
          const key = `${scope.owner}/${scope.name}`;
          const prev = perFrameScopes.get(key);
          if (prev) {
            prev.ms += timing.durationMs;
          } else {
            perFrameScopes.set(key, { owner: scope.owner, name: scope.name, ms: timing.durationMs });
          }
        }
        for (const [key, entry] of perFrameScopes) {
          let series = scopeSeries.get(key);
          if (!series) {
            series = { owner: entry.owner, name: entry.name, samples: [] };
            scopeSeries.set(key, series);
          }
          series.samples.push(entry.ms);
        }
      }

      const lastFrame = doc.frames.at(-1);
      const lastNativeSummary = lastFrame ? nativeScopeSummary(runtime, lastFrame) : null;
      const topScopes = [...scopeSeries.values()]
        .map((entry) => {
          const stats = summarizeSeries(entry.samples);
          return {
            owner: entry.owner,
            name: entry.name,
            samples: entry.samples.length,
            meanMs: stats ? roundNum(stats.mean, 4) : 0,
            p50Ms: stats ? roundNum(stats.p50, 4) : 0,
            p95Ms: stats ? roundNum(stats.p95, 4) : 0,
            p99Ms: stats ? roundNum(stats.p99, 4) : 0
          };
        })
        .sort((a, b) => b.p50Ms - a.p50Ms)
        .slice(0, 20);

      // Timestamp self-proof (refactoring plan V2 §2.9 R0-5): the GCD of all raw GPU ticks reveals quantization
      // (Chrome 100 µs, Dawn mask ≈ 65.5 µs). Read-only over the captured document; no GPU work.
      let tickGcd = BigInt(0);
      let tickSamples = 0;
      const gcd = (a: bigint, b: bigint): bigint => {
        while (b !== BigInt(0)) {
          [a, b] = [b, a % b];
        }
        return a;
      };
      for (const frame of doc.frames) {
        for (const t of frame.timings) {
          for (const raw of [t.rawStartNs, t.rawEndNs]) {
            if (raw !== null) {
              tickGcd = gcd(tickGcd, BigInt(raw));
              tickSamples++;
            }
          }
        }
      }
      const timestampResolution = {
        samples: tickSamples,
        gcdNs: tickSamples ? tickGcd.toString() : null,
        quantized: tickSamples ? tickGcd >= BigInt(1000) : null
      };

      const roundStats = (s: ReturnType<typeof summarizeSeries>) =>
        s
          ? {
              count: s.count,
              min: roundNum(s.min, 4),
              mean: roundNum(s.mean, 4),
              p50: roundNum(s.p50, 4),
              p95: roundNum(s.p95, 4),
              p99: roundNum(s.p99, 4),
              max: roundNum(s.max, 4)
            }
          : null;

      return {
        state: doc.capture.state,
        reasons: doc.capture.reasons,
        profile: profileKind,
        capturedFrames: doc.frames.length,
        warmupFrames: doc.capture.warmupSuccessfulFrames,
        completeGpuFrames,
        hasTimestampQuery: renderer.device.features.has("timestamp-query"),
        timestampResolution,
        elapsedMs: roundNum(performance.now() - startAt, 2),
        gpuCommandMs: roundStats(summarizeSeries(commandMs)),
        gpuProductionUnionMs: roundStats(summarizeSeries(productionUnionMs)),
        // Raw per-frame series (plan V2 §2.2 step 6, A3): ABBA net-win blocks need the samples, not the summary.
        frameSamples: { productionUnionMs: productionUnionMs.map((v) => roundNum(v, 4)), commandMs: commandMs.map((v) => roundNum(v, 4)) },
        gpuUnattributedMs: roundStats(summarizeSeries(unattributedMs)),
        hostAttemptWallMs: roundStats(summarizeSeries(hostWallMs)),
        lastStageScopeSumMs: lastNativeSummary?.stageScopeSumMs ?? {},
        topScopes,
        ...(includeDocument ? { document: doc } : {})
      };
    } finally {
      if (runtime.captureState === "finalized" || runtime.captureState === "partial") {
        runtime.releaseCapture();
      }
      if (priorMode === "off" && runtime.mode !== "off") {
        runtime.setMode("off");
      }
      await renderer.device.queue.onSubmittedWorkDone();
    }
  }

  private auditMemory(renderer: Renderer): Record<string, unknown> {
    const snap = renderer.graphics.resource_accounting.snapshot(true);
    const byCategory = new Map<string, { logicalBytes: number; estimatedBytes: number; count: number }>();
    const byOwner = new Map<string, { logicalBytes: number; estimatedBytes: number; count: number }>();
    for (const row of snap.resources) {
      const cat = byCategory.get(row.category) ?? { logicalBytes: 0, estimatedBytes: 0, count: 0 };
      cat.logicalBytes += row.knownLogicalBytes;
      cat.estimatedBytes += row.estimatedFootprintBytes;
      cat.count += row.liveCount;
      byCategory.set(row.category, cat);

      const own = byOwner.get(row.owner) ?? { logicalBytes: 0, estimatedBytes: 0, count: 0 };
      own.logicalBytes += row.knownLogicalBytes;
      own.estimatedBytes += row.estimatedFootprintBytes;
      own.count += row.liveCount;
      byOwner.set(row.owner, own);
    }
    const allOwners = [...byOwner.entries()]
      .map(([owner, v]) => ({
        owner,
        bytes: v.logicalBytes + v.estimatedBytes,
        miB: roundNum((v.logicalBytes + v.estimatedBytes) / 1048576, 3),
        count: v.count
      }))
      .sort((a, b) => b.bytes - a.bytes);
    const topOwners = allOwners.slice(0, 20);
    const liveCount = snap.resources.reduce((acc, row) => acc + row.liveCount, 0);
    const retiredCount = snap.resources.reduce((acc, row) => acc + row.retiredCount, 0);
    return {
      revision: snap.revision,
      totalBytes: snap.totalBytes,
      totalMiB: roundNum(snap.totalBytes / 1048576, 3),
      peakBytes: snap.peakBytes,
      peakMiB: roundNum(snap.peakBytes / 1048576, 3),
      liveBytes: snap.liveBytes,
      liveMiB: roundNum(snap.liveBytes / 1048576, 3),
      livePeakBytes: snap.livePeakBytes,
      livePeakMiB: roundNum(snap.livePeakBytes / 1048576, 3),
      retiredBytes: snap.retiredBytes,
      retiredMiB: roundNum(snap.retiredBytes / 1048576, 3),
      retiredPeakBytes: snap.retiredPeakBytes,
      retiredPeakMiB: roundNum(snap.retiredPeakBytes / 1048576, 3),
      uniquePhysicalCount: snap.uniquePhysicalCount,
      liveCount,
      retiredCount,
      byState: snap.byState,
      vramGovernor: renderer.graphics.vram_governor.evidence(),
      byCategory: Object.fromEntries(
        [...byCategory.entries()].map(([k, v]) => [
          k,
          {
            bytes: v.logicalBytes + v.estimatedBytes,
            miB: roundNum((v.logicalBytes + v.estimatedBytes) / 1048576, 3),
            count: v.count
          }
        ])
      ),
      byOwner: allOwners,
      topOwners
    };
  }

  private applyEffectsPatch(renderer: Renderer, args: Record<string, unknown>): Record<string, unknown> {
    const before = {
      ao: renderer.ambientOcclusionSettings.enabled,
      aoMode: renderer.ambientOcclusionSettings.mode,
      sssr: renderer.screenSpaceReflectionsSettings.enabled,
      reflectionResolution: renderer.screenSpaceReflectionsSettings.reflectionResolution,
      gi: renderer.globalIlluminationSettings.enabled,
      giProfile: renderer.globalIlluminationSettings.profile,
      shadows: renderer.shadowVisibilityEnabled,
      bloom: renderer.bloom_enabled,
      clouds: this.scene ? this.scene.physical_environment.weather.snapshot().enabled : false,
      fog: this.scene
        ? this.scene.volumetrics.heightFog.enabled || this.scene.volumetrics.volumes.length > 0
        : false,
      precipitation: this.scene
        ? this.scene.weather.enabled && this.scene.weather.snapshot().controls.precipitationEnabled
        : false,
      weather: this.scene ? this.scene.weather.enabled : false,
      quality: renderer.quality_preset ?? null,
      renderScale: renderer.internal_resolution_scale,
      temporal: renderer.fsr3_enabled,
      temporalJitter: renderer.temporal_jitter_enabled,
      hzb: renderer.packed_visibility_hzb_enabled,
      lateHzb: renderer.packed_visibility_current_hzb_late_recheck_enabled,
      vsmBudget: renderer.vsmSettings.dirtyPageBudget,
      sseThreshold: renderer.packed_visibility_sse_threshold,
      peripherySseBoost: renderer.packed_visibility_periphery_sse_boost
    };
    if (typeof args.ao === "boolean") {
      renderer.setAmbientOcclusionSettings({ enabled: args.ao });
    }
    if (typeof args.aoMode === "string") {
      renderer.setAmbientOcclusionSettings({
        mode: args.aoMode as "performance" | "fast" | "directional" | "reference"
      });
    }
    if (typeof args.sssr === "boolean") {
      renderer.setScreenSpaceReflectionsSettings({ enabled: args.sssr });
    }
    if (typeof args.reflectionResolution === "string") {
      renderer.setScreenSpaceReflectionsSettings({
        reflectionResolution: args.reflectionResolution as ScreenSpaceReflectionResolution
      });
    }
    if (typeof args.gi === "boolean") {
      renderer.setGlobalIlluminationSettings({ enabled: args.gi });
    }
    if (typeof args.shadows === "boolean") {
      renderer.shadowVisibilityEnabled = args.shadows;
    }
    if (typeof args.bloom === "boolean") {
      renderer.bloom_enabled = args.bloom;
    }
    if (typeof args.clouds === "boolean" && this.scene) {
      this.scene.physical_environment.weather.configure({ enabled: args.clouds });
      if (this.scene.weather.enabled) {
        this.scene.weather.configure({ cloudsEnabled: args.clouds });
      }
    }
    if (typeof args.fog === "boolean" && this.scene) {
      this.scene.volumetrics.configureHeight({
        enabled: args.fog,
        froxelEnabled: args.fog
      });
      if (this.scene.weather.enabled) {
        this.scene.weather.configure({
          fogEnabled: args.fog,
          froxelEnabled: args.fog
        });
      }
    }
    if (typeof args.precipitation === "boolean" && this.scene) {
      if (args.precipitation) {
        if (!this.scene.weather.enabled) {
          this.scene.weather.enable("lightRain");
        }
        this.scene.weather.configure({ precipitationEnabled: true });
      } else if (this.scene.weather.enabled) {
        this.scene.weather.configure({ precipitationEnabled: false, lightningEnabled: false });
      }
    }
    if (typeof args.weather === "boolean" && this.scene) {
      if (args.weather) {
        this.scene.weather.enable("lightRain");
      } else {
        this.scene.weather.disableWeatherEffects();
        this.scene.weather.disable();
        this.scene.wind.configure({ speed: 0, gust: 0 });
      }
    }
    if (typeof args.quality === "string") {
      renderer.setQualityPreset(args.quality as "quality" | "balanced" | "performance");
    }
    const hasExplicitRenderScale =
      typeof args.renderScale === "number" && Number.isFinite(args.renderScale);
    if (hasExplicitRenderScale) {
      renderer.setResolutionScale(args.renderScale as number);
      this.savedRenderScaleBeforeTemporalOff = null;
    }
    if (typeof args.temporal === "boolean") {
      if (!args.temporal) {
        if (!hasExplicitRenderScale && Math.abs(renderer.internal_resolution_scale - 1) > 1e-4) {
          this.savedRenderScaleBeforeTemporalOff = renderer.internal_resolution_scale;
          renderer.setResolutionScale(1);
        }
        renderer.fsr3_enabled = false;
        renderer.temporal_jitter_enabled = false;
      } else {
        renderer.fsr3_enabled = true;
        renderer.temporal_jitter_enabled = true;
        if (!hasExplicitRenderScale && this.savedRenderScaleBeforeTemporalOff !== null) {
          renderer.setResolutionScale(this.savedRenderScaleBeforeTemporalOff);
          this.savedRenderScaleBeforeTemporalOff = null;
        }
      }
    }
    if (typeof args.hzb === "boolean") {
      renderer.packed_visibility_hzb_enabled = args.hzb;
    }
    if (typeof args.lateHzb === "boolean") {
      renderer.packed_visibility_current_hzb_late_recheck_enabled = args.lateHzb;
    }
    if (typeof args.vsmBudget === "number" && Number.isSafeInteger(args.vsmBudget)) {
      renderer.setVsmSettings({ dirtyPageBudget: args.vsmBudget });
    }
    if (typeof args.sseThreshold === "number" && Number.isFinite(args.sseThreshold)) {
      renderer.packed_visibility_sse_threshold = args.sseThreshold;
    }
    if (typeof args.peripherySseBoost === "number" && Number.isFinite(args.peripherySseBoost)) {
      renderer.packed_visibility_periphery_sse_boost = Math.max(0, args.peripherySseBoost);
    }
    const changed =
      before.ao !== renderer.ambientOcclusionSettings.enabled ||
      before.aoMode !== renderer.ambientOcclusionSettings.mode ||
      before.sssr !== renderer.screenSpaceReflectionsSettings.enabled ||
      before.reflectionResolution !== renderer.screenSpaceReflectionsSettings.reflectionResolution ||
      before.gi !== renderer.globalIlluminationSettings.enabled ||
      before.shadows !== renderer.shadowVisibilityEnabled ||
      before.bloom !== renderer.bloom_enabled ||
      before.clouds !== (this.scene ? this.scene.physical_environment.weather.snapshot().enabled : false) ||
      before.fog !==
        (this.scene
          ? this.scene.volumetrics.heightFog.enabled || this.scene.volumetrics.volumes.length > 0
          : false) ||
      before.precipitation !==
        (this.scene ? this.scene.weather.enabled && this.scene.weather.snapshot().controls.precipitationEnabled : false) ||
      before.weather !== (this.scene ? this.scene.weather.enabled : false) ||
      before.quality !== (renderer.quality_preset ?? null) ||
      Math.abs(before.renderScale - renderer.internal_resolution_scale) > 1e-4 ||
      before.temporal !== renderer.fsr3_enabled ||
      before.temporalJitter !== renderer.temporal_jitter_enabled ||
      before.hzb !== renderer.packed_visibility_hzb_enabled ||
      before.lateHzb !== renderer.packed_visibility_current_hzb_late_recheck_enabled ||
      before.vsmBudget !== renderer.vsmSettings.dirtyPageBudget ||
      Math.abs(before.sseThreshold - renderer.packed_visibility_sse_threshold) > 1e-6 ||
      Math.abs(before.peripherySseBoost - renderer.packed_visibility_periphery_sse_boost) > 1e-6;
    if (changed) {
      renderer.invalidateTemporalHistory();
    }
    return {
      ao: renderer.ambientOcclusionSettings.enabled,
      sssr: renderer.screenSpaceReflectionsSettings.enabled,
      gi: renderer.globalIlluminationSettings.enabled,
      shadows: renderer.shadowVisibilityEnabled,
      bloom: renderer.bloom_enabled,
      clouds: this.scene ? this.scene.physical_environment.weather.snapshot().enabled : false,
      fog: this.scene
        ? this.scene.volumetrics.heightFog.enabled || this.scene.volumetrics.volumes.length > 0
        : false,
      precipitation: this.scene
        ? this.scene.weather.enabled && this.scene.weather.snapshot().controls.precipitationEnabled
        : false,
      weather: this.scene ? this.scene.weather.enabled : false,
      temporal: renderer.fsr3_enabled,
      quality: renderer.quality_preset ?? null,
      renderScale: roundNum(renderer.internal_resolution_scale, 4),
      hzb: renderer.packed_visibility_hzb_enabled,
      lateHzb: renderer.packed_visibility_current_hzb_late_recheck_enabled,
      vsmBudget: renderer.vsmSettings.dirtyPageBudget,
      sseThreshold: roundNum(renderer.packed_visibility_sse_threshold, 3),
      peripherySseBoost: roundNum(renderer.packed_visibility_periphery_sse_boost, 3)
    };
  }

  // ── Domain 7: dev (Tier 1 WGSL + Tier 2 Pass hot-swap) ──────────────────

  private async handleDev(action: string, args: Record<string, unknown>): Promise<unknown> {
    const renderer = this.requireRenderer();
    switch (action) {
      case "hot_swap_targets": {
        return {
          targets: [
            "surface-present",
            "bloom",
            "local-exposure",
            "dof",
            "motion-blur",
            "environment-resolve",
            "render-debug-view",
            "bend-sss",
            "contact-ao",
            "fog",
            "light-shafts",
            "clouds",
            "atmosphere-view",
            "opaque-deferred",
            "native-surface-shaders",
            "native-transparency-shaders"
          ]
        };
      }
      case "hot_swap": {
        const rawTargets = args.targets;
        if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
          throw new Error("dev.hot_swap requires a non-empty targets array");
        }
        const tImport = performance.now();
        const loaded: Array<{
          id: string;
          module: Record<string, unknown>;
          exportName?: string;
        }> = [];
        for (const raw of rawTargets) {
          if (!raw || typeof raw !== "object") {
            throw new Error("Invalid hot_swap target descriptor");
          }
          const entry = raw as Record<string, unknown>;
          const id = typeof entry.id === "string" ? entry.id : "";
          const moduleUrl = typeof entry.moduleUrl === "string" ? entry.moduleUrl : "";
          const exportName = typeof entry.exportName === "string" ? entry.exportName : undefined;
          if (!id || !moduleUrl) {
            throw new Error("Each hot_swap target requires non-empty id and moduleUrl");
          }
          const mod = (await import(/* @vite-ignore */ moduleUrl)) as Record<string, unknown>;
          loaded.push({ id, module: mod, exportName });
        }
        const importMs = Math.round((performance.now() - tImport) * 100) / 100;

        const tSwap = performance.now();
        const report = await renderer.hotSwapPasses(loaded);
        const swapMs = Math.round((performance.now() - tSwap) * 100) / 100;

        const settleFrames =
          typeof args.settleFrames === "number" && Number.isFinite(args.settleFrames)
            ? Math.max(0, Math.min(30, Math.floor(args.settleFrames)))
            : 2;
        const tSettle = performance.now();
        if (report.ok && settleFrames > 0) {
          const startFrame = renderer.frame_count;
          const deadline = performance.now() + 8000;
          while (renderer.frame_count < startFrame + settleFrames && performance.now() < deadline) {
            await nextAnimationFrame();
          }
          await renderer.device.queue.onSubmittedWorkDone();
        }
        const settleMs = Math.round((performance.now() - tSettle) * 100) / 100;

        return {
          ok: report.ok,
          rolledBack: report.rolledBack,
          results: report.results,
          timings: {
            importMs,
            swapMs,
            settleMs
          },
          status: this.sessionStatus(),
          health: this.sessionHealth()
        };
      }
      default:
        throw new Error(`Unknown dev action '${action}'`);
    }
  }
}

let singletonBridge: EngineAgentBridge | null = null;

function installGlobalBridge(bridge: EngineAgentBridge): EngineAgentBridge {
  const g = globalThis as Record<string, unknown>;
  g.__EENGINE_ECP__ = bridge;
  return bridge;
}

/** Obtain (or lazily create) the singleton AgentBridge when ECP is active. */
export function getAgentBridge(create = false): EngineAgentBridge | null {
  if (!singletonBridge && create) {
    singletonBridge = installGlobalBridge(new EngineAgentBridge());
  }
  return singletonBridge;
}

/** Explicitly attach an EngineAgentBridge (usable in custom apps even without `?ecp=1`). */
export function attachAgentBridge(
  renderer: Renderer,
  scene?: Scene,
  camera?: PerspectiveCamera,
  enrichment?: AgentBridgeEnrichment
): EngineAgentBridge {
  const bridge = getAgentBridge(true)!;
  if (scene && camera) {
    bridge.bindFrame(renderer, scene, camera);
  }
  if (enrichment) {
    bridge.enrich(enrichment);
  }
  return bridge;
}

/** Called from Renderer.render() ONLY when cached `_ecpAutoAttach` is true (`?ecp=1`). */
export function notifyAgentBridgeFrame(
  renderer: Renderer,
  scene: Scene,
  camera: PerspectiveCamera
): void {
  const bridge = getAgentBridge(true)!;
  bridge.bindFrame(renderer, scene, camera);
}

/** Optional enrichment call from shared example panels/shells (no-op unless `?ecp=1` or already attached). */
export function enrichAgentBridgeIfActive(enrichment: AgentBridgeEnrichment): () => void {
  if (!singletonBridge && !shouldAutoAttachAgentBridge()) {
    return () => {};
  }
  return getAgentBridge(true)!.enrich(enrichment);
}

/** IEEE 754 binary16 of a finite f32 (round to nearest even; capture negative controls only). */
function float32ToHalf(value: number): number {
  const u = new Uint32Array(new Float32Array([value]).buffer)[0]!;
  const sign = (u >>> 16) & 0x8000;
  const exp = ((u >>> 23) & 0xff) - 127 + 15;
  let mant = u & 0x7fffff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  const round = mant & 0x1fff;
  mant >>>= 13;
  let h = sign | (exp << 10) | mant;
  if (round > 0x1000 || (round === 0x1000 && (mant & 1) !== 0)) h++;
  return h;
}
