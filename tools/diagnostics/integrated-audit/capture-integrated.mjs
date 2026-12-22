#!/usr/bin/env node
/**
 * Integrated-Scene Cycles + Dynamic Visual Audit Capture Harness (zero engine code edits).
 *
 * Captures 1920x1080 deterministic Static (S0), Dynamic (D1-D4), and Real-Time Pacing / Hot-Switch (D5)
 * datasets for real integrated examples (`hello-standard`, `sponza`) at BOTH default `0.67x` (standard)
 * and matched `1.0x` (quality), exporting exact live scene geometry, textures, lights, physical sky maps,
 * frame-accurate adapted exposure, AgX 32^3 display LUT, and full intermediate AOVs for Blender Cycles T1
 * ground-truth comparison.
 *
 * Usage:
 *   node tools/diagnostics/integrated-audit/capture-integrated.mjs --scene hello-standard --out .local/validation/integrated-audit/hello-standard
 *   node tools/diagnostics/integrated-audit/capture-integrated.mjs --scene sponza --out .local/validation/integrated-audit/sponza
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireGpuLock } from "../../ecp/gpu-lock.mjs";
import { REPO_ROOT, captureChannels, openSession, pick } from "../browser/session.mjs";
import { compareScaleInputs, frameIdentity, rendererInput, scaleRequest, verifyInput } from "../lib/capture-identity.mjs";
import { captureDisplayState } from "../lib/engine-display.mjs";
import { exportSceneForCycles, writeSceneTextures } from "../oracles/t1-cycles/index.mjs";

const VIEWPORT = [1920, 1080];
const HILLAIRE_SUN_BASE = [1.474, 1.8504, 1.91198];

const log = (stage, info = {}) => console.log(JSON.stringify({ stage, ...info }));

function parseArgs(argv) {
  const o = { scene: "hello-standard", out: null, scales: ["0.67", "1.0"], skipD5: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--scene") o.scene = argv[++i];
    else if (argv[i] === "--out") o.out = argv[++i];
    else if (argv[i] === "--scales") o.scales = argv[++i].split(",").filter(Boolean);
    else if (argv[i] === "--skip-d5") o.skipD5 = true;
    else throw new Error(`Unknown option: ${argv[i]}`);
  }
  o.scales = o.scales.map((value) => String(scaleRequest(value).scale));
  if (!o.scales.length || new Set(o.scales).size !== o.scales.length) throw new Error("missing or duplicate scales");
  o.out ??= resolve(REPO_ROOT, ".local/validation/integrated-audit", o.scene);
  return o;
}

const lerp = (a, b, t) => a + (b - a) * t;
const lerp3 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
const smoothstep = (t) => {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
};

// ============================================================================
// Scene Definitions & Deterministic Trajectories (S0 + D1..D4)
// ============================================================================

function buildScenePlan(sceneId) {
  if (sceneId === "hello-standard") {
    return {
      id: "hello-standard",
      route: "/modules/hello-standard/index.html",
      cyclesSource: "exported",
      staticViews: [
        { id: "s0_atrium", label: "Atrium Overview", position: [-4.15, 2.25, 9.4], target: [0.65, 3.45, -5.4], fov: 46, sun: [44, 32], animT: 0 },
        { id: "s0_sculpture", label: "Sculpture & Mirror Water", position: [3.2, 1.52, 1.0], target: [-0.35, 2.75, -8.2], fov: 40, sun: [44, 32], animT: 0 },
        { id: "s0_mezzanine", label: "Mezzanine Glass & Slats", position: [6.45, 6.25, 0.25], target: [-2.4, 2.45, -5.8], fov: 46, sun: [44, 32], animT: 0 },
        { id: "s0_crystal", label: "Crystal Prisms & Clearcoat", position: [-1.45, 1.55, 2.85], target: [-5.65, 1.32, -1.25], fov: 38, sun: [44, 32], animT: 0 }
      ],
      trajectories: [
        {
          id: "d1_slow_crawl",
          label: "D1 Slow Crawl (~0.35 px/f · Glass, Slats & Louvers)",
          kind: "camera",
          frames: 12,
          aovFrames: [0, 6, 11],
          frameAt(i, n) {
            const k = i / Math.max(1, n - 1);
            return {
              position: lerp3([6.45, 6.25, 0.25], [6.45, 6.23, 0.17], k),
              target: lerp3([-2.4, 2.45, -5.8], [-2.46, 2.44, -5.8], k),
              fov: 46,
              sun: [44, 32],
              animT: 0
            };
          }
        },
        {
          id: "d2_normal_orbit",
          label: "D2 Normal Glide (~5 px/f · Canal Water, Glass & Sculpture)",
          kind: "camera",
          frames: 12,
          aovFrames: [0, 6, 11],
          frameAt(i, n) {
            const s = smoothstep(i / Math.max(1, n - 1));
            return {
              position: lerp3([-3.8, 2.05, 8.2], [-1.5, 1.78, 5.5], s),
              target: lerp3([0.55, 2.95, -5.4], [-0.05, 2.52, -7.0], s),
              fov: 45,
              sun: [44, 32],
              animT: 0
            };
          }
        },
        {
          id: "d3_whip_stop",
          label: "D3 Fast Whip (25 px/f) + Sudden Stop (Disocclusion & Settle)",
          kind: "camera",
          frames: 16,
          whipEndFrame: 6,
          aovFrames: [3, 6, 9, 15],
          frameAt(i) {
            const k = Math.min(1, i / 6);
            const s = smoothstep(k);
            return {
              position: lerp3([-4.85, 2.15, 4.4], [-1.35, 2.15, 3.6], s),
              target: lerp3([-5.8, 2.0, -3.6], [1.4, 2.9, -6.2], s),
              fov: 46,
              sun: [44, 32],
              animT: 0
            };
          }
        },
        {
          id: "d4_dynamic_scene",
          label: "D4 Static Camera + Moving Sculpture & Sweeping Sun",
          kind: "scene",
          frames: 12,
          aovFrames: [0, 6, 11],
          frameAt(i, n) {
            const k = i / Math.max(1, n - 1);
            return {
              position: [2.75, 1.78, 2.25],
              target: [-0.45, 2.55, -7.8],
              fov: 42,
              sun: [lerp(46, 30, k), lerp(28, 52, k)],
              animT: i * 0.32
            };
          }
        }
      ],
      liveOrbitStart: { position: [-4.15, 2.25, 9.4], target: [0.65, 3.45, -5.4], fov: 46 }
    };
  }

  if (sceneId === "sponza") {
    return {
      id: "sponza",
      route: "/integrated/sponza/index.html",
      cyclesSource: "glb",
      glbPath: resolve(REPO_ROOT, "examples/integrated/sponza/assets/source/Sponza.source.glb"),
      staticViews: [
        { id: "s0_atrium", label: "Sponza Atrium", position: [-10.25, 4.99, 0.4], target: [-9.252448742839027, 5.059717150238534, 0.40556850960120605], fov: 45 },
        { id: "s0_arcade", label: "Sponza Shaded Arcade", position: [-9.0, 1.5, 3.5], target: [8.0, 1.8, 3.5], fov: 45 },
        { id: "s0_upper", label: "Sponza Upper Colonnade", position: [-9.0, 5.0, 3.5], target: [5.0, 2.0, 0.0], fov: 45 }
      ],
      trajectories: [
        {
          id: "d1_slow_crawl",
          label: "D1 Slow Crawl (~0.35 px/f · Curtains, Brick & Arches)",
          kind: "camera",
          frames: 12,
          aovFrames: [0, 6, 11],
          frameAt(i, n) {
            const k = i / Math.max(1, n - 1);
            return {
              position: lerp3([-10.25, 4.99, 0.4], [-10.25, 4.975, 0.32], k),
              target: lerp3([2.0, 5.4, 0.45], [2.0, 5.37, 0.35], k),
              fov: 45
            };
          }
        },
        {
          id: "d2_sun_to_shade",
          label: "D2 Normal Glide (~5 px/f · Sunlit Atrium into Shaded Arcade)",
          kind: "camera",
          frames: 12,
          aovFrames: [0, 6, 11],
          frameAt(i, n) {
            const s = smoothstep(i / Math.max(1, n - 1));
            return {
              position: lerp3([-8.8, 3.1, 0.6], [-6.2, 1.9, 3.1], s),
              target: lerp3([3.5, 3.0, 0.2], [7.5, 1.85, 3.4], s),
              fov: 45
            };
          }
        },
        {
          id: "d3_whip_stop",
          label: "D3 Fast Whip Past Arcade Pillars + Sudden Stop",
          kind: "camera",
          frames: 14,
          whipEndFrame: 6,
          aovFrames: [3, 6, 9, 13],
          frameAt(i) {
            const k = Math.min(1, i / 6);
            const s = smoothstep(k);
            return {
              position: lerp3([-7.8, 2.0, 3.6], [-5.2, 2.1, 1.2], s),
              target: lerp3([0.5, 2.1, 4.2], [4.0, 3.2, -1.2], s),
              fov: 45
            };
          }
        }
      ],
      liveOrbitStart: { position: [-10.25, 4.99, 0.4], target: [2.0, 5.4, 0.45], fov: 45 }
    };
  }

  throw new Error(`Unsupported scene: ${sceneId}`);
}

// ============================================================================
// Page Helpers (Zero Engine Code Changes)
// ============================================================================

async function waitPageReady(session, sceneId, timeoutMs = 150_000) {
  const deadline = Date.now() + timeoutMs;
  let ready = false;
  while (Date.now() < deadline) {
    const st = await session.page.evaluate((sid) => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b?.renderer;
      const s = b?.scene;
      if (!b || !r || !s) return { ready: false, phase: "waiting_ecp" };
      if (sid === "sponza") {
        const demo = globalThis.sponzaDemo;
        const rep = demo?.report?.();
        if (!rep?.ready) return { ready: false, phase: rep?.phase ?? "sponza_loading" };
        if (rep.failure) return { ready: false, error: rep.failure };
        const texOk = rep.fullQualityMs != null;
        return {
          ready: texOk && (r.frame_count ?? 0) >= 12,
          phase: rep.phase,
          frameCount: r.frame_count ?? 0,
          fullQualityMs: rep.fullQualityMs
        };
      }
      const loading = document.querySelector(".engine-loading-screen");
      const loadingHidden = !loading || getComputedStyle(loading).display === "none" || loading.getAttribute("aria-hidden") === "true" || loading.dataset.stage === "ready";
      const giEv = r.globalIlluminationSettings?.enabled ? r.globalIlluminationEvidence?.(s) : { worldReady: true };
      const giReady = !r.globalIlluminationSettings?.enabled || giEv?.worldReady === true;
      return {
        ready: loadingHidden && giReady && (r.frame_count ?? 0) >= 15,
        frameCount: r.frame_count ?? 0,
        giReady,
        loadingStage: loading?.dataset?.stage ?? null
      };
    }, sceneId);
    if (st.error) throw new Error(`Scene failed to load: ${st.error}`);
    if (st.ready) { ready = true; break; }
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!ready) throw new Error("scene never became ready: " + sceneId);
  // Hide any HUD / status text so screenshots are pure canvas
  await session.page.evaluate(() => {
    for (const el of document.querySelectorAll("body > *:not(main):not(canvas), #loading, .engine-loading-screen, .example-debug-panel, #hud, #phase, #elapsed")) {
      if (el instanceof HTMLElement && !el.contains(document.querySelector("canvas"))) {
        el.style.visibility = "hidden";
      }
    }
  });
  await session.ecp("session", "pause", {});
  // Freeze example-app's rAF animation loop while paused so animated meshes (e.g. pendulum rings)
  // never drift between 0.67x, 1.0x, and Cycles export!
  await session.page.evaluate(() => {
    globalThis.__AUDIT_FREEZE_EXAMPLE_RAF__ = true;
  });
  await session.page.evaluate(async () => {
    const r = globalThis.__EENGINE_ECP__?.renderer;
    if (r?.waitForPendingPipelines) await r.waitForPendingPipelines();
  });
  // Wait for GI World SDF backlog to quiet
  for (let i = 0; i < 60; i++) {
    const q = await session.page.evaluate(() => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b?.renderer;
      if (!r?.globalIlluminationSettings?.enabled) return true;
      const ev = r.globalIlluminationEvidence?.(b.scene);
      const st = r.globalIlluminationOracleWorldState?.(b.scene);
      return Boolean(ev?.worldReady) && (st?.worldSdf?.pendingBacklog ?? 0) === 0;
    });
    if (q) return;
    await session.ecp("session", "step", { count: 4, dt: 0 });
  }
  throw new Error("world data did not settle");
}

async function applyCameraAndWorld(session, sceneId, spec, cut, prevSun = null) {
  const sunChanged =
    Boolean(spec.sun) &&
    (!prevSun || Math.abs(spec.sun[0] - prevSun[0]) > 1e-4 || Math.abs(spec.sun[1] - prevSun[1]) > 1e-4);
  await session.page.evaluate(({ sid, spec, cut, sunBase, sunChanged }) => {
    const b = globalThis.__EENGINE_ECP__;
    const cam = b.camera;
    const scene = b.scene;
    const renderer = b.renderer;
    if (spec.fov) cam.fovDegrees = spec.fov;
    cam.position.set(spec.position[0], spec.position[1], spec.position[2]);
    cam.lookAt({ x: spec.target[0], y: spec.target[1], z: spec.target[2] });
    cam.update();
    if (cut) renderer.invalidateTemporalHistory?.();

    if (sid === "hello-standard") {
      // Deterministic sculpture ring pose (exact copy of scene.ts:792-794)
      const t = spec.animT ?? 0;
      const setEulerYXZ = (node, rx, ry, rz) => {
        const cx = Math.cos(rx * 0.5), sx = Math.sin(rx * 0.5);
        const cy = Math.cos(ry * 0.5), sy = Math.sin(ry * 0.5);
        const cz = Math.cos(rz * 0.5), sz = Math.sin(rz * 0.5);
        node.quaternion.set(
          sx * cy * cz + cx * sy * sz,
          cx * sy * cz - sx * cy * sz,
          cx * cy * sz - sx * sy * cz,
          cx * cy * cz + sx * sy * sz
        );
      };
      scene.root.traverse((node) => {
        if (node.name === "pendulum-outer-ring-node") setEulerYXZ(node, 0, t * 0.18, 0.04 * Math.sin(t * 0.35));
        else if (node.name === "pendulum-mid-ring-node") setEulerYXZ(node, 0.34, -t * 0.28, 0.14 * Math.cos(t * 0.42));
        else if (node.name === "pendulum-inner-ring-node") setEulerYXZ(node, 0.22 * Math.sin(t * 0.36), t * 0.42, 0.18);
      });
      if (sunChanged && spec.sun) {
        const [elevDeg, azimDeg] = spec.sun;
        const elev = (elevDeg * Math.PI) / 180;
        const azim = (azimDeg * Math.PI) / 180;
        const cosE = Math.cos(elev);
        const dir = [Math.sin(azim) * cosE, Math.sin(elev), Math.cos(azim) * cosE];
        const duskFactor = Math.max(0, Math.min(1, (16 - elevDeg) / 11));
        const sunGain = 1.22 - duskFactor * 0.34;
        if (scene.physical_environment.source !== "physical") scene.physical_environment.setSource("physical");
        scene.physical_environment.setSolarEnabled(true);
        scene.physical_environment.setSkyLuminanceScale(1.22 + duskFactor * 0.22);
        scene.physical_environment.setSun(dir, [sunBase[0] * sunGain, sunBase[1] * sunGain, sunBase[2] * sunGain]);
      }
      scene.root.updateWorldMatrix?.(true);
    }
  }, { sid: sceneId, spec, cut, sunBase: HILLAIRE_SUN_BASE, sunChanged });
  return spec.sun ?? prevSun;
}

/** Populate __EENGINE_T1_TEXTURE_SOURCES__ for procedural scenes whose textures were cooked by loader.prepare. */
async function registerProceduralTextureSources(session, sceneId) {
  if (sceneId !== "hello-standard") return 0;
  return session.page.evaluate(async () => {
    const r = globalThis.__EENGINE_ECP__?.renderer;
    const mod = await import("/modules/hello-standard/procedural-assets.ts");
    const mats = await mod.bakeAtriumMaterials(r?.device);
    const map = new Map();
    const keys = ["texture_albedo", "texture_normal", "texture_orm", "texture_occlusion", "texture_emissive", "texture_specular"];
    for (const val of Object.values(mats)) {
      if (!val || typeof val !== "object") continue;
      for (const k of keys) {
        const tex = val[k];
        if (tex && typeof tex.label === "string" && tex.image) {
          map.set(tex.label, tex);
        }
      }
    }
    globalThis.__EENGINE_T1_TEXTURE_SOURCES__ = map;
    return map.size;
  });
}

async function readExposure(session) {
  return session.page.evaluate(async () => {
    const r = globalThis.__EENGINE_ECP__?.renderer;
    if (!r) return null;
    try {
      const d = await r.readExposureDiagnostics();
      return {
        autoExposure: d.autoExposure,
        historyValid: d.historyValid,
        exposure: d.exposure,
        adaptedLuminance: d.adaptedLuminance,
        meteredLuminance: d.meteredLuminance,
        adaptedLogLuminance: d.adaptedLogLuminance,
        targetLogLuminance: d.targetLogLuminance,
        highlightLuminance: d.highlightLuminance,
        compensationEv: d.compensationEv,
        displayExposure: r.displayExposure ?? 1
      };
    } catch (error) {
      if (r.autoExposureEnabled) throw error;
      return { autoExposure: false, exposure: r.fixedExposure, displayExposure: r.displayExposure };
    }
  });
}

async function readCameraState(session) {
  return session.page.evaluate(() => {
    const cam = globalThis.__EENGINE_ECP__.camera;
    const r = globalThis.__EENGINE_ECP__.renderer;
    const grid = r.resolutionEvidence();
    return {
      position: [cam.position.x, cam.position.y, cam.position.z],
      viewMatrix: Array.from(cam.viewMatrix),
      projectionMatrix: Array.from(cam.projectionMatrix),
      near: cam.near,
      far: cam.far,
      fovDegrees: cam.fovDegrees,
      internalSize: grid.internal,
      outputSize: grid.output,
      renderScale: grid.renderScale
    };
  });
}

async function bakeSky(session, width = 1024, height = 512) {
  const s = await session.ecp("visual", "bake_sky_equirect", { width, height });
  const buf = Buffer.from(s.rgbBase64, "base64");
  const data = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4).slice();
  return {
    width: s.width,
    height: s.height,
    data,
    info: {
      width: s.width,
      height: s.height,
      source: s.source,
      skyLuminanceScale: s.skyLuminanceScale,
      skyIblScale: s.skyIblScale,
      groundSunIrradiance: s.groundSunIrradiance
    }
  };
}

/** Dump compiled AgX 32^3 LUT once so Python applies the EXACT byte-identical display transform. */
async function dumpAgxLut(outDir, displayState) {
  const gradingMod = await import(pathToFileURL(resolve(REPO_ROOT, "engine/.test-dist/render/surface/DisplayColorGrading.js")).href);
  const cg = displayState?.post?.colorGrading ?? {};
  const opts = gradingMod.colorGradingOptionsFromSettings(cg);
  const N = 32;
  const lut = gradingMod.buildSdrDisplayLut(N, opts);
  writeFileSync(join(outDir, "agx_lut_32.u8"), Buffer.from(lut.buffer, lut.byteOffset, lut.byteLength));
  writeFileSync(join(outDir, "display_lut_meta.json"), JSON.stringify({
    lutSize: N,
    toneMapping: displayState?.toneMapping ?? cg.toneMapping ?? "agx",
    colorGrading: cg,
    post: displayState?.post ?? {},
    effective: displayState?.effective ?? {}
  }, null, 2));
}

function writeFloatPlane(path, f32) {
  writeFileSync(path, Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength));
}

function writeU32Plane(path, u32) {
  writeFileSync(path, Buffer.from(u32.buffer, u32.byteOffset, u32.byteLength));
}

/** Extract only the 3 dynamic pendulum ring meshes' world positions+normals for D4 Cycles per-frame updates. */
async function exportDynamicRingMeshes(session) {
  const res = await session.page.evaluate(() => {
    const scene = globalThis.__EENGINE_ECP__.scene;
    const targets = new Set(["pendulum-outer-meridian", "pendulum-mid-ring", "pendulum-inner-steel-ring"]);
    const b64 = (view) => {
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(bin);
    };
    const out = [];
    scene.root.traverse((node) => {
      if (!targets.has(node.name) || !node.geometry?.snapshot) return;
      const snap = node.geometry.snapshot();
      const P0 = snap.attributes.get("position");
      const nor = snap.attributes.get("normal");
      const idx = snap.indices;
      const m = node.worldMatrix;
      const a = [m[0], m[1], m[2]], b = [m[4], m[5], m[6]], c = [m[8], m[9], m[10]];
      const cross = (u, v) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const bc = cross(b, c), ca = cross(c, a), ab = cross(a, b);
      const det = a[0] * bc[0] + a[1] * bc[1] + a[2] * bc[2];
      const tri = idx.length / 3;
      const P = new Float32Array(tri * 9);
      const N = new Float32Array(tri * 9);
      const flip = det < 0;
      for (let t = 0; t < idx.length; t++) {
        const cInTri = t % 3;
        const srcT = flip && cInTri !== 0 ? t - cInTri + (3 - cInTri) : t;
        const v = idx[srcT] * P0.componentCount;
        const x = P0.data[v], y = P0.data[v + 1], z = P0.data[v + 2];
        P[t * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
        P[t * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
        P[t * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
        if (nor) {
          const w = idx[srcT] * nor.componentCount;
          const ox = nor.data[w], oy = nor.data[w + 1], oz = nor.data[w + 2];
          let nx = (ox * bc[0] + oy * ca[0] + oz * ab[0]) / det;
          let ny = (ox * bc[1] + oy * ca[1] + oz * ab[1]) / det;
          let nz = (ox * bc[2] + oy * ca[2] + oz * ab[2]) / det;
          const l = Math.hypot(nx, ny, nz) || 1;
          N[t * 3] = nx / l; N[t * 3 + 1] = ny / l; N[t * 3 + 2] = nz / l;
        }
      }
      out.push({ name: node.name, triangles: tri, posB64: b64(P), nrmB64: b64(N) });
    });
    const env = scene.physical_environment;
    const esnap = env.snapshot();
    return { meshes: out, sunDirection: [...esnap.sunDirectionWorld], sunIrradiance: [...esnap.sunIrradiance] };
  });
  return res;
}

async function captureFrameBundle(session, dir, { fullAovs = false, includeNormal = false, tapPresent = true, includeMotionBuffers = true, float32 = true }) {
  mkdirSync(dir, { recursive: true });
  const want = [];
  if (tapPresent) want.push("post_translucency_hdr");
  else want.push("linear_hdr");
  if (includeMotionBuffers) want.push("depth_linear", "velocity", "instance_id");
  if (includeNormal) want.push("world_normal");
  if (fullAovs) {
    want.push("pre_taa_hdr", "post_taa_hdr", "sun_shadow", "ao", "gi_irradiance", "indirect_diffuse", "sssr_raw");
  }
  const before = await session.page.evaluate(rendererInput);
  const ch = await captureChannels(session, want, { float32 });
  await session.page.screenshot({ path: join(dir, "screen.png") });
  const exp = await readExposure(session);
  const cam = await readCameraState(session);
  const after = await session.page.evaluate(rendererInput);
  if (before.viewFrame !== after.viewFrame || ch.post_translucency_hdr?.probe?.ownerFrame !== after.viewFrame - 1) {
    throw new Error("stale or missing present frame");
  }
  const hdrCh = ch.post_translucency_hdr?.available ? ch.post_translucency_hdr : ch.linear_hdr;
  const hdrChannelName = ch.post_translucency_hdr?.available ? "post_translucency_hdr" : "linear_hdr";
  const chDims = {};
  if (hdrCh?.available) {
    writeFloatPlane(join(dir, "hdr.f32"), pick(hdrCh, [0, 1, 2]));
    chDims.hdr = { width: hdrCh.width, height: hdrCh.height };
  }
  if (ch.depth_linear?.available) {
    writeFloatPlane(join(dir, "depth.f32"), pick(ch.depth_linear, [0]));
    chDims.depth = { width: ch.depth_linear.width, height: ch.depth_linear.height };
  }
  if (ch.velocity?.available) {
    writeFloatPlane(join(dir, "velocity.f32"), pick(ch.velocity, [0, 1]));
    chDims.velocity = { width: ch.velocity.width, height: ch.velocity.height };
  }
  if (ch.instance_id?.available && ch.instance_id.words) {
    writeU32Plane(join(dir, "instance_id.u32"), ch.instance_id.words);
    chDims.instance_id = { width: ch.instance_id.width, height: ch.instance_id.height };
  }
  if (includeNormal && ch.world_normal?.available) {
    writeFloatPlane(join(dir, "normal.f32"), pick(ch.world_normal, [0, 1, 2]));
    chDims.normal = { width: ch.world_normal.width, height: ch.world_normal.height };
  }

  const aovMeta = {};
  if (fullAovs) {
    const specs = [
      ["pre_taa_hdr", [0, 1, 2]],
      ["post_taa_hdr", [0, 1, 2]],
      ["sun_shadow", [0]],
      ["ao", [0]],
      ["gi_irradiance", [0, 1, 2]],
      ["indirect_diffuse", [0, 1, 2]],
      ["sssr_raw", [0, 1, 2]]
    ];
    for (const [name, comps] of specs) {
      const c = ch[name];
      if (c?.available && c.data) {
        writeFloatPlane(join(dir, `aov_${name}.f32`), pick(c, comps));
        aovMeta[name] = { width: c.width, height: c.height, comps: comps.length };
      } else {
        aovMeta[name] = { available: false, reason: c?.reason ?? "missing" };
      }
    }
  }

  let anomalies = null;
  if (fullAovs) {
    try {
      anomalies = await session.ecp("visual", "scan_anomalies", { channel: hdrChannelName });
    } catch {
      anomalies = null;
    }
  }

  const meta = {
    width: hdrCh?.width ?? VIEWPORT[0],
    height: hdrCh?.height ?? VIEWPORT[1],
    hdrChannel: hdrChannelName,
    input: after,
    channels: chDims,
    camera: cam,
    exposure: exp,
    aovs: aovMeta,
    anomalies
  };
  writeFileSync(join(dir, "frame.json"), JSON.stringify(meta, null, 2));
  return meta;
}

// ============================================================================
// D5 Real-Time Pacing + Live Runtime Transitions
// ============================================================================

async function runD5RealtimeAndToggles(session, plan, outDir) {
  const d5Dir = join(outDir, "d5_realtime");
  mkdirSync(d5Dir, { recursive: true });
  await session.page.evaluate(() => {
    globalThis.__AUDIT_FREEZE_EXAMPLE_RAF__ = false;
    const queued = globalThis.__AUDIT_PARKED_RAFS__;
    if (Array.isArray(queued) && queued.length) {
      const list = queued.splice(0, queued.length);
      for (const cb of list) globalThis.__AUDIT_ORIG_RAF__(cb);
    }
  });
  await applyCameraAndWorld(session, plan.id, plan.liveOrbitStart, true);
  await session.ecp("session", "resume", {});
  await new Promise((r) => setTimeout(r, 400));

  // Measure 90 real-time frames during smooth live camera orbit
  const pacing = await session.page.evaluate(async (startPose) => {
    const b = globalThis.__EENGINE_ECP__;
    const cam = b.camera;
    const r = b.renderer;
    const intervals = [];
    let lastTs = performance.now();
    let lastFc = r.frame_count;
    const basePos = startPose.position;
    const baseTgt = startPose.target;
    for (let i = 0; i < 90; i++) {
      const ang = (i / 90) * Math.PI * 0.35;
      cam.position.set(basePos[0] + Math.sin(ang) * 1.8, basePos[1], basePos[2] + (Math.cos(ang) - 1) * 1.2);
      cam.lookAt({ x: baseTgt[0], y: baseTgt[1], z: baseTgt[2] });
      cam.update();
      await new Promise((res) => requestAnimationFrame(res));
      const now = performance.now();
      if (r.frame_count > lastFc) {
        intervals.push(now - lastTs);
        lastFc = r.frame_count;
        lastTs = now;
      }
    }
    const sorted = [...intervals].sort((a, b) => a - b);
    const pct = (p) => sorted.length ? +sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))].toFixed(2) : null;
    return {
      framesMeasured: sorted.length,
      p50Ms: pct(0.5),
      p95Ms: pct(0.95),
      p99Ms: pct(0.99),
      maxMs: sorted.length ? +sorted[sorted.length - 1].toFixed(2) : null,
      hitchesOver33ms: sorted.filter((x) => x > 33.3).length,
      hitchesOver50ms: sorted.filter((x) => x > 50.0).length
    };
  }, plan.liveOrbitStart);

  // Measure live runtime feature toggles (stall ms until next rendered frame + pipeline ready)
  const toggles = [];
  const runToggle = async (label, fn, scale = null) => {
    const before = await session.page.evaluate(rendererInput);
    const res = await session.page.evaluate(async ({ fnBody }) => {
      const b = globalThis.__EENGINE_ECP__;
      const r = b.renderer;
      const s = b.scene;
      const t0 = performance.now();
      const fc0 = r.inspectAuditProducts().frameIndex;
      const fn = new Function("r", "s", fnBody);
      fn(r, s);
      if (r.waitForPendingPipelines) await r.waitForPendingPipelines();
      const deadline = performance.now() + 12_000;
      while ((r.inspectAuditProducts()?.frameIndex ?? 0) <= fc0 + 1 && performance.now() < deadline) {
        await new Promise((res) => requestAnimationFrame(res));
      }
      const advancedFrames = (r.inspectAuditProducts()?.frameIndex ?? 0) - fc0;
      if (advancedFrames < 2) throw new Error("no new view samples after request");
      return { stallMs: +(performance.now() - t0).toFixed(1), advancedFrames };
    }, { fnBody: fn });
    const after = await session.page.evaluate(rendererInput);
    const applied = verifyInput(after, scale ?? before.renderScale, scale === null ? { viewFrame: before.viewFrame } : verifyInput(before, before.renderScale));
    if (label.startsWith("sssr_") && applied.effects.ssr !== label.endsWith("_on")) throw new Error("inactive reflection switch");
    if (label.startsWith("heightFog_")) {
      const enabled = await session.page.evaluate(() => globalThis.__EENGINE_ECP__.scene.volumetrics.heightFog.enabled);
      if (enabled !== label.endsWith("_on")) throw new Error("inactive fog switch");
    }
    toggles.push({ label, ...res, applied });
  };

  await runToggle("renderScale_067_to_100", "r.setResolutionScale(1.0);", 1);
  await runToggle("renderScale_100_to_067", "r.setResolutionScale(0.67);", 0.67);
  await runToggle("heightFog_off", "s.volumetrics.configureHeight({ enabled: false });");
  await runToggle("heightFog_on", "s.volumetrics.configureHeight({ enabled: true });");
  await runToggle("sssr_off", "r.setScreenSpaceReflectionsSettings({ enabled: false });");
  await runToggle("sssr_on", "r.setScreenSpaceReflectionsSettings({ enabled: true });");

  const result = { pacing, toggles };
  writeFileSync(join(d5Dir, "d5_realtime.json"), JSON.stringify(result, null, 2));
  return result;
}

// ============================================================================
// Main Capture Flow
// ============================================================================

async function captureScale(plan, scaleStr, outRoot, exportCyclesBundle) {
  const { scale, tag, query } = scaleRequest(scaleStr);
  const urlPath = plan.route + "?ecp=1&devtools=0" + query;
  const scaleDir = join(outRoot, tag);
  mkdirSync(scaleDir, { recursive: true });

  log("launch-browser", { scene: plan.id, scale: scaleStr, urlPath });
  const session = await openSession({ viewport: VIEWPORT });
  try {
    // Intercept example-app's `frame()` rAF loop cleanly when __AUDIT_FREEZE_EXAMPLE_RAF__ is true
    // while keeping AgentBridge's nextAnimationFrame() working normally.
    await session.page.addInitScript(() => {
      const origRaf = window.requestAnimationFrame.bind(window);
      globalThis.__AUDIT_ORIG_RAF__ = origRaf;
      globalThis.__AUDIT_FREEZE_EXAMPLE_RAF__ = false;
      globalThis.__AUDIT_PARKED_RAFS__ = [];
      window.requestAnimationFrame = (cb) => {
        if (globalThis.__AUDIT_FREEZE_EXAMPLE_RAF__ && typeof cb === "function") {
          const src = Function.prototype.toString.call(cb);
          if (cb.name === "frame" || cb.name === "animate" || src.includes("onFrame") || src.includes("pacing")) {
            globalThis.__AUDIT_PARKED_RAFS__.push(cb);
            return 0;
          }
        }
        return origRaf(cb);
      };
    });
    await session.page.goto(`${session.origin}${urlPath}`, { waitUntil: "domcontentloaded" });
    await waitPageReady(session, plan.id);
    const initialInput = verifyInput(await session.page.evaluate(rendererInput), scale);
    if (initialInput.output.some((dim, axis) => dim !== VIEWPORT[axis])) throw new Error("audit viewport mismatch");
    let lastInput = initialInput;
    function identify(meta, event, sample) {
      lastInput = verifyInput(meta.input, scale, lastInput);
      if (meta.width !== lastInput.output[0] || meta.height !== lastInput.output[1]) throw new Error("capture size mismatch");
      return frameIdentity(meta.camera, meta.exposure, lastInput, event, sample);
    }
    log("ready", { scene: plan.id, scale: scaleStr, consoleErrors: session.consoleErrors.length });

    // Arm taps needed for AOVs
    const armTaps = async (taps) => {
      try { await session.ecp("visual", "set_capture_taps", { taps }); return true; } catch { return false; }
    };

    // 1. Export Cycles scene bundle ONCE on 0.67x pass (default geometry + textures + sky)
    const cyclesInputDir = join(outRoot, "cycles_input");
    let baseSkyBaked = false;
    let lastSun = null;
    if (exportCyclesBundle) {
      mkdirSync(cyclesInputDir, { recursive: true });
      lastSun = await applyCameraAndWorld(session, plan.id, plan.staticViews[0], true, lastSun);
      await session.ecp("session", "step", { count: 4, dt: 0 });
      const displayState = await captureDisplayState(session);
      await dumpAgxLut(outRoot, displayState);

      const sky = await bakeSky(session, 2048, 1024);
      writeFloatPlane(join(cyclesInputDir, "sky_base.f32"), sky.data);
      writeFileSync(join(cyclesInputDir, "sky_base.json"), JSON.stringify(sky.info, null, 2));
      baseSkyBaked = true;

      if (plan.cyclesSource === "exported") {
        const regCount = await registerProceduralTextureSources(session, plan.id);
        const exp = await exportSceneForCycles(session);
        const texIndex = writeSceneTextures(cyclesInputDir, exp.textures);
        if (sky.info.source === "physical" && exp.desc.sun.enabled && sky.info.groundSunIrradiance) {
          exp.desc.sun.irradiance = [...sky.info.groundSunIrradiance];
        }
        writeFileSync(join(cyclesInputDir, "scene.bin"), exp.geom);
        writeFileSync(join(cyclesInputDir, "scene.json"), JSON.stringify({
          ...exp.desc,
          textures: texIndex,
          environmentMap: { file: "sky_base.f32", width: sky.width, height: sky.height, format: "f32-rgb-linear-equirect", strength: 1.0 }
        }));
        log("cycles-scene-exported", {
          registeredSources: regCount,
          meshes: exp.desc.meshes.length,
          textures: texIndex.length,
          unsupportedTextures: exp.textures.filter((t) => t.kind === "unsupported").length,
          warnings: exp.desc.warnings
        });
      } else {
        // GLB source (Sponza): export sun, volumetrics, lights, and sky only
        const lightInfo = await session.page.evaluate(() => {
          const b = globalThis.__EENGINE_ECP__;
          const env = b.scene.physical_environment;
          const snap = env.snapshot();
          const vsmLightSize = Number(b.renderer?.vsmSettings?.lightSize ?? 1.0);
          const sunAngularDiameterDeg = (2 * Math.atan(Math.max(0.0005, vsmLightSize * 0.00465)) * 180) / Math.PI;
          const hf = b.scene.volumetrics?.heightFog;
          const hfMaxExt = hf?.enabled ? Math.max(...(hf.extinction ?? [0, 0, 0]).map(Number)) : 0;
          return {
            sun: { enabled: !!env.solarEnabled, direction: [...snap.sunDirectionWorld], irradiance: [...snap.sunIrradiance], angularDiameterDeg: sunAngularDiameterDeg },
            volumetrics: hf?.enabled && hfMaxExt >= 1e-3 ? {
              scattering: hf.scattering.map(Number),
              extinction: hf.extinction.map(Number),
              baseHeight: Number(hf.baseHeight ?? 0),
              heightFalloff: Number(hf.heightFalloff ?? 0),
              g: Number(hf.g ?? 0),
              maxDistance: Number(hf.maxDistance ?? 120)
            } : null
          };
        });
        if (sky.info.source === "physical" && lightInfo.sun.enabled && sky.info.groundSunIrradiance) {
          lightInfo.sun.irradiance = [...sky.info.groundSunIrradiance];
        }
        writeFileSync(join(cyclesInputDir, "scene_glb.json"), JSON.stringify({
          glbPath: plan.glbPath,
          sun: lightInfo.sun,
          volumetrics: lightInfo.volumetrics,
          environmentMap: { file: "sky_base.f32", width: sky.width, height: sky.height, format: "f32-rgb-linear-equirect", strength: 1.0 }
        }, null, 2));
        log("cycles-glb-exported", { glbPath: plan.glbPath, sun: lightInfo.sun });
      }
    }

    // 2. Capture S0 Static Precision Keyframes
    const s0Manifest = [];
    for (const view of plan.staticViews) {
      lastSun = await applyCameraAndWorld(session, plan.id, view, true, lastSun);
      await session.ecp("visual", "reset_temporal_and_caches", { giCache: false, vsm: true, exposure: false }).catch(() => {});
      await session.ecp("session", "step", { count: 48, dt: 1 / 60 });
      const tapsOk = await armTaps(["present.input", "taa.input", "taa.output"]);
      await session.ecp("session", "step", { count: 2, dt: 1 / 60 });
      const vDir = join(scaleDir, "s0", view.id);
      const meta = await captureFrameBundle(session, vDir, {
        fullAovs: true,
        includeNormal: exportCyclesBundle,
        tapPresent: tapsOk,
        includeMotionBuffers: true,
        float32: exportCyclesBundle
      });
      await session.ecp("visual", "clear_capture_taps", {}).catch(() => {});
      s0Manifest.push({ id: view.id, identity: identify(meta, view.id, 0), label: view.label, camera: meta.camera, exposure: meta.exposure });
      log("s0-captured", { scene: plan.id, scale: scaleStr, view: view.id, exposure: meta.exposure?.exposure, anomalies: meta.anomalies?.totalBad ?? 0 });
    }

    // 3. Capture Dynamic Trajectories (D1..D4)
    const dynManifest = [];
    for (const traj of plan.trajectories) {
      const tDir = join(scaleDir, traj.id);
      mkdirSync(tDir, { recursive: true });
      const aovSet = new Set(traj.aovFrames ?? []);
      // Settle at start frame 0 with hard cut
      const f0 = traj.frameAt(0, traj.frames);
      lastSun = await applyCameraAndWorld(session, plan.id, f0, true, lastSun);
      await session.ecp("session", "step", { count: 48, dt: 1 / 60 });

      const framesMeta = [];
      for (let i = 0; i < traj.frames; i++) {
        const spec = traj.frameAt(i, traj.frames);
        lastSun = await applyCameraAndWorld(session, plan.id, spec, false, lastSun);
        const wantFull = aovSet.has(i);
        const tapsOk = await armTaps(wantFull ? ["present.input", "taa.input", "taa.output"] : ["present.input"]);
        await session.ecp("session", "step", { count: 1, dt: 1 / 60 });
        const fDir = join(tDir, `f${String(i).padStart(3, "0")}`);
        const meta = await captureFrameBundle(session, fDir, {
          fullAovs: wantFull,
          includeNormal: false,
          tapPresent: tapsOk,
          includeMotionBuffers: true,
          float32: wantFull
        });
        await session.ecp("visual", "clear_capture_taps", {}).catch(() => {});
        if (i % 5 === 0 || i === traj.frames - 1) {
          log("traj-progress", { scene: plan.id, scale: scaleStr, traj: traj.id, frame: i, total: traj.frames, exp: meta.exposure?.exposure });
        }

        // Export dynamic world delta for Cycles D4 (moving sculpture + sweeping sun/sky)
        let dynDeltaFile = null;
        if (exportCyclesBundle && traj.kind === "scene") {
          const d4Dir = join(cyclesInputDir, traj.id);
          mkdirSync(d4Dir, { recursive: true });
          const delta = await exportDynamicRingMeshes(session);
          const skyFrame = await bakeSky(session, 512, 256);
          const skyFile = `sky_f${String(i).padStart(3, "0")}.f32`;
          writeFloatPlane(join(d4Dir, skyFile), skyFrame.data);
          const deltaFile = `delta_f${String(i).padStart(3, "0")}.json`;
          writeFileSync(join(d4Dir, deltaFile), JSON.stringify({
            frame: i,
            meshes: delta.meshes,
            sunDirection: delta.sunDirection,
            sunIrradiance: skyFrame.info.groundSunIrradiance ?? delta.sunIrradiance,
            skyFile,
            skyWidth: skyFrame.width,
            skyHeight: skyFrame.height
          }));
          dynDeltaFile = join(traj.id, deltaFile);
        }

        framesMeta.push({
          identity: identify(meta, traj.id, i),
          frame: i,
          camera: meta.camera,
          exposure: meta.exposure,
          fullAovs: wantFull,
          ...(dynDeltaFile ? { dynDeltaFile } : {})
        });
      }
      dynManifest.push({ id: traj.id, label: traj.label, kind: traj.kind, frames: traj.frames, whipEndFrame: traj.whipEndFrame ?? null, entries: framesMeta });
      log("traj-captured", { scene: plan.id, scale: scaleStr, traj: traj.id, frames: traj.frames });
    }

    // 4. D5 Real-time Pacing & Hot-Switches (on 0.67x default only)
    let d5Result = null;
    if (scale === 0.67 && !globalSkipD5) {
      d5Result = await runD5RealtimeAndToggles(session, plan, outRoot);
      log("d5-done", { scene: plan.id, ...d5Result.pacing, toggles: d5Result.toggles });
    }

    const scaleSummary = {
      scene: plan.id,
      scale: scaleStr,
      initialInput,
      viewport: VIEWPORT,
      consoleErrors: session.consoleErrors,
      s0: s0Manifest,
      trajectories: dynManifest
    };
    writeFileSync(join(scaleDir, "capture_manifest.json"), JSON.stringify(scaleSummary, null, 2));

    // Write master Cycles job list on primary pass
    if (exportCyclesBundle && baseSkyBaked) {
      const cyclesJobs = {
        referenceTier: "integrated-fast",
        scene: plan.id,
        cyclesSource: plan.cyclesSource,
        width: VIEWPORT[0],
        height: VIEWPORT[1],
        s0: s0Manifest.map((m) => ({ id: m.id, camera: m.camera, identity: m.identity })),
        trajectories: dynManifest.map((t) => ({
          id: t.id,
          kind: t.kind,
          entries: t.entries.map((e) => ({ frame: e.frame, camera: e.camera, identity: e.identity, dynDeltaFile: e.dynDeltaFile ?? null }))
        }))
      };
      writeFileSync(join(cyclesInputDir, "cycles_jobs.json"), JSON.stringify(cyclesJobs, null, 2));
    }
    return scaleSummary;
  } finally {
    await session.close();
  }
}

let globalSkipD5 = false;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  globalSkipD5 = args.skipD5;
  const plan = buildScenePlan(args.scene);
  mkdirSync(args.out, { recursive: true });
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: `integrated-audit-${plan.id}`, waitMs: 120_000 });
  try {
    let primary;
    for (let i = 0; i < args.scales.length; i++) {
      const sc = args.scales[i];
      const manifest = await captureScale(plan, sc, args.out, i === 0);
      if (primary) compareScaleInputs(primary, manifest);
      else primary = manifest;
    }
  } finally {
    lock.release();
  }
  log("capture-complete", { scene: plan.id, out: args.out });
}

main().catch((err) => {
  console.error(err?.stack ?? err);
  process.exitCode = 1;
});
