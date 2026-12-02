import {
  OrbitControls,
  PerspectiveCamera,
  Renderer,
  type CloudQuality
} from "../../../engine/src/index.ts";
import type { FroxelFogQuality } from "../../../engine/src/scene/Scene.ts";
import { mountDemoDevTools } from "../../shared/devtools-host.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { ExampleLoadingScreen } from "../../shared/loading-screen.ts";
import { CAMERA_POSES, MOOD_PRESETS, type CameraPoseId, type MoodPresetId } from "./presets.ts";
import { createHighlandSanctuaryWorld } from "./scene.ts";
import "./style.css";

interface ShowcaseHandle {
  setMood: (id: MoodPresetId) => void;
  setCamera: (id: CameraPoseId, instant?: boolean) => void;
  setFogActive: (active: boolean) => void;
  setCloudsActive: (active: boolean) => void;
  setCloudQuality: (quality: CloudQuality) => void;
  setCinemaMode: (on: boolean) => void;
  setDayCycle: (on: boolean) => void;
  getTelemetry: () => {
    fps: number;
    fogBytes: number;
    fogMiB: number;
    shaftsBytes: number;
    shaftsMiB: number;
    cloudBytes: number;
    cloudMiB: number;
    cloudWorldBytes: number;
    cloudViewBytes: number;
    cloudBakeMs: number;
    quality: string;
    cloudQuality: CloudQuality;
    mood: MoodPresetId;
    camera: CameraPoseId;
    fogEnabled: boolean;
    cloudsEnabled: boolean;
    lightShaftsEnabled: boolean;
    gpuErrors: number;
  };
  waitFrames: (count?: number) => Promise<void>;
}

declare global {
  interface Window {
    skyWeatherShowcase?: ShowcaseHandle;
  }
}

async function main(): Promise<void> {
  const canvas = document.getElementById("canvas") as HTMLCanvasElement;
  const world = createHighlandSanctuaryWorld();
  const { scene, state, applyAll, updateDynamic } = world;

  const loader = new ExampleLoadingScreen({
    name: document.title,
    mode: "procedural",
    scene: () => scene
  });

  const camera = new PerspectiveCamera({
    aspect: Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight),
    near: 0.3,
    far: 25000
  });
  camera.fovDegrees = 48;

  const orbit = new OrbitControls(camera, canvas);
  orbit.enableDamping = true;
  orbit.dampingFactor = 0.08;
  orbit.minDistance = 2.0;
  orbit.maxDistance = 2400;
  orbit.maxPolarAngle = Math.PI * 0.495;
  orbit.stopListenToKeyEvents();

  let renderer: Renderer | undefined;
  let disposeDevTools: (() => void) | undefined;
  let ready = false;
  let disposed = false;

  let activeMood: MoodPresetId = "dawn";
  let activeCamera: CameraPoseId = "pergola";
  let dayCycle = false;
  let cinemaMode = false;
  let renderedFrames = 0;
  let gpuErrorCount = 0;
  let smoothedFps = 60;
  let lastFrameMs = performance.now();
  let lastTelemetryUpdateMs = 0;
  let savedShaftsBeforeToggle = true;

  const camAnim = {
    active: false,
    t: 0,
    duration: 0.75,
    fromPos: [0, 0, 0] as [number, number, number],
    toPos: [0, 0, 0] as [number, number, number],
    fromTarget: [0, 0, 0] as [number, number, number],
    toTarget: [0, 0, 0] as [number, number, number],
    fromFov: 48,
    toFov: 48
  };

  function setCameraPose(id: CameraPoseId, instant = false): void {
    const pose = CAMERA_POSES.find((p) => p.id === id) ?? CAMERA_POSES[0]!;
    activeCamera = pose.id;
    updateDockStates();

    if (instant) {
      camAnim.active = false;
      camera.fovDegrees = pose.fov;
      camera.position.set(pose.position[0], pose.position[1], pose.position[2]);
      orbit.target.set(pose.target[0], pose.target[1], pose.target[2]);
      orbit.update(0);
      camera.update();
      return;
    }

    camAnim.active = true;
    camAnim.t = 0;
    camAnim.fromPos = [camera.position.x, camera.position.y, camera.position.z];
    camAnim.toPos = [pose.position[0], pose.position[1], pose.position[2]];
    camAnim.fromTarget = [orbit.target.x, orbit.target.y, orbit.target.z];
    camAnim.toTarget = [pose.target[0], pose.target[1], pose.target[2]];
    camAnim.fromFov = camera.fovDegrees;
    camAnim.toFov = pose.fov;
  }

  function applyStateToRenderer(): void {
    applyAll();
    if (renderer) {
      renderer.setFixedExposure(state.exposure);
      renderer.bloom_enabled = state.bloom;
    }
    syncInspectorFromState();
  }

  function setFogActive(active: boolean): void {
    if (active) {
      state.fogEnabled = true;
      state.froxelEnabled = true;
      state.lightShaftsEnabled = savedShaftsBeforeToggle;
    } else {
      savedShaftsBeforeToggle = state.lightShaftsEnabled;
      state.fogEnabled = false;
      state.froxelEnabled = false;
      state.lightShaftsEnabled = false;
    }
    applyStateToRenderer();
  }

  function setCloudsActive(active: boolean): void {
    state.cloudsEnabled = active;
    applyStateToRenderer();
  }

  function setCloudQuality(quality: CloudQuality): void {
    state.cloudQuality = quality;
    applyStateToRenderer();
  }

  function applyMood(id: MoodPresetId, moveCamera = true): void {
    const preset = MOOD_PRESETS.find((m) => m.id === id) ?? MOOD_PRESETS[0]!;
    activeMood = preset.id;
    Object.assign(state, preset.patch);
    savedShaftsBeforeToggle = state.lightShaftsEnabled;
    applyStateToRenderer();

    const titleEl = document.getElementById("caption-title");
    const subEl = document.getElementById("caption-sub");
    if (titleEl) titleEl.textContent = preset.title;
    if (subEl) subEl.textContent = preset.subtitle;

    if (moveCamera) {
      setCameraPose(preset.recommendedCamera, renderedFrames === 0);
    }
    updateDockStates();
  }

  const moodDock = document.getElementById("mood-dock")!;
  const cameraDock = document.getElementById("camera-dock")!;
  const moodButtons = new Map<MoodPresetId, HTMLButtonElement>();
  const camButtons = new Map<CameraPoseId, HTMLButtonElement>();

  for (const preset of MOOD_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "dock-btn";
    btn.textContent = preset.title;
    btn.addEventListener("click", () => {
      dayCycle = false;
      updateCycleButton();
      applyMood(preset.id, true);
    });
    moodDock.appendChild(btn);
    moodButtons.set(preset.id, btn);
  }

  for (const pose of CAMERA_POSES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "dock-btn";
    btn.textContent = pose.label;
    btn.addEventListener("click", () => setCameraPose(pose.id, false));
    cameraDock.appendChild(btn);
    camButtons.set(pose.id, btn);
  }

  function updateDockStates(): void {
    for (const [id, btn] of moodButtons) {
      btn.classList.toggle("active", id === activeMood);
    }
    for (const [id, btn] of camButtons) {
      btn.classList.toggle("active", id === activeCamera);
    }
  }

  const btnCloudToggle = document.getElementById("btn-cloud-toggle") as HTMLButtonElement;
  const btnFogToggle = document.getElementById("btn-fog-toggle") as HTMLButtonElement;
  const btnCycle = document.getElementById("btn-cycle") as HTMLButtonElement;
  const btnInspector = document.getElementById("btn-inspector") as HTMLButtonElement;
  const btnCloseInspector = document.getElementById("btn-close-inspector") as HTMLButtonElement;
  const btnShot = document.getElementById("btn-shot") as HTMLButtonElement;
  const btnCinema = document.getElementById("btn-cinema") as HTMLButtonElement;
  const inspector = document.getElementById("inspector") as HTMLElement;
  const hudMasthead = document.getElementById("hud-masthead") as HTMLElement;
  const hudBottom = document.getElementById("hud-bottom") as HTMLElement;
  const cinemaHint = document.getElementById("cinema-hint") as HTMLElement;

  function updateCycleButton(): void {
    btnCycle.classList.toggle("active", dayCycle);
    btnCycle.textContent = dayCycle ? "昼夜循环中" : "昼夜循环";
  }

  function updateFogToggleButton(): void {
    const on = state.fogEnabled || state.lightShaftsEnabled;
    btnFogToggle.classList.toggle("active", on);
    btnFogToggle.textContent = on ? "雾: 开" : "雾: 关";
  }

  function updateCloudToggleButton(): void {
    btnCloudToggle.classList.toggle("active", state.cloudsEnabled);
    btnCloudToggle.textContent = state.cloudsEnabled ? "云: 开" : "云: 关";
  }

  function setCinemaMode(on: boolean): void {
    cinemaMode = on;
    hudMasthead.hidden = on;
    hudBottom.hidden = on;
    if (on) {
      inspector.hidden = true;
      btnInspector.setAttribute("aria-expanded", "false");
    }
    cinemaHint.hidden = !on;
  }

  btnCloudToggle.addEventListener("click", () => {
    setCloudsActive(!state.cloudsEnabled);
  });
  btnFogToggle.addEventListener("click", () => {
    setFogActive(!(state.fogEnabled || state.lightShaftsEnabled));
  });
  btnCycle.addEventListener("click", () => {
    dayCycle = !dayCycle;
    updateCycleButton();
  });
  btnInspector.addEventListener("click", () => {
    const next = inspector.hidden;
    inspector.hidden = !next;
    btnInspector.setAttribute("aria-expanded", String(next));
    btnInspector.classList.toggle("active", next);
  });
  btnCloseInspector.addEventListener("click", () => {
    inspector.hidden = true;
    btnInspector.setAttribute("aria-expanded", "false");
    btnInspector.classList.remove("active");
  });
  btnCinema.addEventListener("click", () => setCinemaMode(!cinemaMode));
  btnShot.addEventListener("click", () => {
    const link = document.createElement("a");
    link.download = `eengine-alpine-${activeMood}-${activeCamera}.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
  });

  window.addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    if (e.key === "h" || e.key === "H") {
      setCinemaMode(!cinemaMode);
      return;
    }
    const pose = CAMERA_POSES.find((p) => p.key === e.key);
    if (pose) {
      setCameraPose(pose.id, false);
    }
  });

  const chkClouds = document.getElementById("chk-clouds") as HTMLInputElement;
  const selCloudQuality = document.getElementById("sel-cloud-quality") as HTMLSelectElement;
  const elCloudCov = document.getElementById("in-cloud-cov") as HTMLInputElement;
  const elCloudType = document.getElementById("in-cloud-type") as HTMLInputElement;
  const elCirrus = document.getElementById("in-cirrus") as HTMLInputElement;
  const elCloudBase = document.getElementById("in-cloud-base") as HTMLInputElement;

  const elSunEl = document.getElementById("in-sun-el") as HTMLInputElement;
  const elSunAz = document.getElementById("in-sun-az") as HTMLInputElement;
  const elHaze = document.getElementById("in-haze") as HTMLInputElement;
  const elOzone = document.getElementById("in-ozone") as HTMLInputElement;
  const elExposure = document.getElementById("in-exposure") as HTMLInputElement;
  const elMoon = document.getElementById("in-moon") as HTMLInputElement;
  const chkFog = document.getElementById("chk-fog") as HTMLInputElement;
  const chkFroxel = document.getElementById("chk-froxel") as HTMLInputElement;
  const selQuality = document.getElementById("sel-quality") as HTMLSelectElement;
  const elVis = document.getElementById("in-vis") as HTMLInputElement;
  const elD2 = document.getElementById("in-d2") as HTMLInputElement;
  const elG = document.getElementById("in-g") as HTMLInputElement;
  const elNoise = document.getElementById("in-noise") as HTMLInputElement;
  const chkFogShadows = document.getElementById("chk-fog-shadows") as HTMLInputElement;
  const chkFogLights = document.getElementById("chk-fog-lights") as HTMLInputElement;
  const chkLocalVols = document.getElementById("chk-local-vols") as HTMLInputElement;
  const chkShafts = document.getElementById("chk-shafts") as HTMLInputElement;
  const elShafts = document.getElementById("in-shafts") as HTMLInputElement;
  const elWind = document.getElementById("in-wind") as HTMLInputElement;

  const setOut = (id: string, text: string): void => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };

  function syncInspectorFromState(): void {
    elSunEl.value = String(state.sunElevationDeg);
    setOut("out-sun-el", `${state.sunElevationDeg.toFixed(1)}°`);
    elSunAz.value = String(state.sunAzimuthDeg);
    setOut("out-sun-az", `${Math.round(state.sunAzimuthDeg)}°`);
    elHaze.value = String(state.hazeScale);
    setOut("out-haze", `${state.hazeScale.toFixed(2)}×`);
    elOzone.value = String(state.ozoneScale);
    setOut("out-ozone", `${state.ozoneScale.toFixed(2)}×`);
    elExposure.value = String(state.exposure);
    setOut("out-exposure", state.exposure.toFixed(2));
    elMoon.value = String(state.moonIntensity);
    setOut("out-moon", state.moonIntensity.toFixed(2));

    chkFog.checked = state.fogEnabled;
    chkFroxel.checked = state.froxelEnabled;
    selQuality.value = state.froxelQuality;
    elVis.value = String(state.visibilityKm);
    setOut("out-vis", `${state.visibilityKm.toFixed(1)} km`);
    elD2.value = String(state.secondDensity);
    setOut("out-d2", `${state.secondDensity.toFixed(1)}×`);
    elG.value = String(state.phaseG);
    setOut("out-g", state.phaseG.toFixed(2));
    elNoise.value = String(state.noiseStrength);
    setOut("out-noise", state.noiseStrength.toFixed(2));
    chkFogShadows.checked = state.fogShadows;
    chkFogLights.checked = state.fogLocalLights;
    chkLocalVols.checked = state.localVolumesEnabled;

    chkShafts.checked = state.lightShaftsEnabled;
    elShafts.value = String(state.lightShaftsIntensity);
    setOut("out-shafts", state.lightShaftsIntensity.toFixed(2));
    elWind.value = String(state.windSpeed);
    setOut("out-wind", `${state.windSpeed.toFixed(1)} m/s`);

    chkClouds.checked = state.cloudsEnabled;
    selCloudQuality.value = state.cloudQuality;
    elCloudCov.value = String(state.cloudCoverage);
    setOut("out-cloud-cov", state.cloudCoverage.toFixed(2));
    elCloudType.value = String(state.cloudType);
    setOut("out-cloud-type", state.cloudType.toFixed(2));
    elCirrus.value = String(state.cirrusCoverage);
    setOut("out-cirrus", state.cirrusCoverage.toFixed(2));
    elCloudBase.value = String(state.cloudBaseAltitude);
    setOut("out-cloud-base", `${Math.round(state.cloudBaseAltitude)} m`);

    updateFogToggleButton();
    updateCloudToggleButton();
  }

  const bindRange = (input: HTMLInputElement, fn: (v: number) => void): void => {
    input.addEventListener("input", () => {
      dayCycle = false;
      updateCycleButton();
      fn(Number(input.value));
      applyStateToRenderer();
    });
  };

  bindRange(elSunEl, (v) => (state.sunElevationDeg = v));
  bindRange(elSunAz, (v) => (state.sunAzimuthDeg = v));
  bindRange(elHaze, (v) => (state.hazeScale = v));
  bindRange(elOzone, (v) => (state.ozoneScale = v));
  bindRange(elExposure, (v) => (state.exposure = v));
  bindRange(elMoon, (v) => (state.moonIntensity = v));
  bindRange(elVis, (v) => (state.visibilityKm = v));
  bindRange(elD2, (v) => (state.secondDensity = v));
  bindRange(elG, (v) => (state.phaseG = v));
  bindRange(elNoise, (v) => (state.noiseStrength = v));
  bindRange(elShafts, (v) => (state.lightShaftsIntensity = v));
  bindRange(elWind, (v) => (state.windSpeed = v));
  bindRange(elCloudCov, (v) => (state.cloudCoverage = v));
  bindRange(elCloudType, (v) => (state.cloudType = v));
  bindRange(elCirrus, (v) => (state.cirrusCoverage = v));
  bindRange(elCloudBase, (v) => (state.cloudBaseAltitude = v));

  chkClouds.addEventListener("change", () => {
    state.cloudsEnabled = chkClouds.checked;
    applyStateToRenderer();
  });
  selCloudQuality.addEventListener("change", () => {
    state.cloudQuality = selCloudQuality.value as CloudQuality;
    applyStateToRenderer();
  });

  chkFog.addEventListener("change", () => {
    state.fogEnabled = chkFog.checked;
    applyStateToRenderer();
  });
  chkFroxel.addEventListener("change", () => {
    state.froxelEnabled = chkFroxel.checked;
    applyStateToRenderer();
  });
  selQuality.addEventListener("change", () => {
    state.froxelQuality = selQuality.value as FroxelFogQuality;
    applyStateToRenderer();
  });
  chkFogShadows.addEventListener("change", () => {
    state.fogShadows = chkFogShadows.checked;
    applyStateToRenderer();
  });
  chkFogLights.addEventListener("change", () => {
    state.fogLocalLights = chkFogLights.checked;
    applyStateToRenderer();
  });
  chkLocalVols.addEventListener("change", () => {
    state.localVolumesEnabled = chkLocalVols.checked;
    applyStateToRenderer();
  });
  chkShafts.addEventListener("change", () => {
    state.lightShaftsEnabled = chkShafts.checked;
    savedShaftsBeforeToggle = chkShafts.checked;
    applyStateToRenderer();
  });

  applyMood("dawn", true);

  function resize(): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(window.innerWidth * dpr));
    const h = Math.max(1, Math.round(window.innerHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      camera.aspect = w / h;
      camera.update();
    }
    renderer?.resize(w, h);
  }
  window.addEventListener("resize", resize);

  const imageTextureKernels = await loader.task("environment", "读取并校验本地图像处理内核", () =>
    exampleImageKernels()
  );

  renderer = new Renderer({
    enableVsm: true,
    enablePhysicalEnvironment: true,
    imageTextureKernels,
    autoExposure: false,
    fixedExposure: state.exposure,
    ambientOcclusion: { enabled: true, mode: "fast", strength: 0.85 },
    screenSpaceReflections: { enabled: true, strength: 0.72, maxRoughness: 0.45 },
    globalIllumination: { enabled: false },
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });

  const context = canvas.getContext("webgpu");
  if (!context) {
    throw new Error("当前浏览器不支持 WebGPU");
  }

  try {
    await loader.initialize(renderer, { context });
    renderer.device.addEventListener("uncapturederror", () => {
      gpuErrorCount++;
    });
    renderer.bloom_enabled = state.bloom;
    renderer.fsr3_enabled = false;
    resize();

    const params = new URLSearchParams(window.location.search);
    if (params.get("devtools") !== "0") {
      disposeDevTools = await mountDemoDevTools(renderer);
    }

    await loader.prepare(renderer, scene);
    ready = true;
  } catch (err) {
    loader.fail(err);
    throw err;
  }

  const telFps = document.getElementById("tel-fps")!;
  const telCloudVram = document.getElementById("tel-cloud-vram")!;
  const telFogVram = document.getElementById("tel-fog-vram")!;
  const telShaftsVram = document.getElementById("tel-shafts-vram")!;

  function readVramTelemetry(): {
    fogBytes: number;
    shaftsBytes: number;
    cloudWorldBytes: number;
    cloudViewBytes: number;
    cloudBytes: number;
    cloudBakeMs: number;
    quality: string;
  } {
    const internal = renderer as unknown as {
      viewStates?: Map<
        unknown,
        {
          fog?: { allocatedFroxelBytes?: number; evidence?: { quality?: string | null } };
          lightShafts?: { allocatedBytes?: number };
          clouds?: { allocatedBytes?: number };
        }
      >;
      worldStates?: Map<
        unknown,
        {
          physical?: {
            clouds?: {
              evidence?: { bytes?: number; bakeMs?: number };
            };
          };
        }
      >;
    };
    const viewState = internal?.viewStates?.values().next().value;
    const worldState = internal?.worldStates?.values().next().value;
    const fogBytes = viewState?.fog?.allocatedFroxelBytes ?? 0;
    const shaftsBytes = viewState?.lightShafts?.allocatedBytes ?? 0;
    const cloudViewBytes = viewState?.clouds?.allocatedBytes ?? 0;
    const cloudWorldBytes = worldState?.physical?.clouds?.evidence?.bytes ?? 0;
    const cloudBakeMs = worldState?.physical?.clouds?.evidence?.bakeMs ?? 0;
    const quality = viewState?.fog?.evidence?.quality ?? (state.fogEnabled ? "analytic" : "off");
    return {
      fogBytes,
      shaftsBytes,
      cloudWorldBytes,
      cloudViewBytes,
      cloudBytes: cloudWorldBytes + cloudViewBytes,
      cloudBakeMs,
      quality
    };
  }

  const frameWaiters: Array<{ target: number; resolve: () => void }> = [];

  window.skyWeatherShowcase = {
    setMood: (id) => {
      dayCycle = false;
      updateCycleButton();
      applyMood(id, true);
    },
    setCamera: (id, instant = true) => setCameraPose(id, instant),
    setFogActive,
    setCloudsActive,
    setCloudQuality,
    setCinemaMode,
    setDayCycle: (on) => {
      dayCycle = on;
      updateCycleButton();
    },
    getTelemetry: () => {
      const {
        fogBytes,
        shaftsBytes,
        cloudWorldBytes,
        cloudViewBytes,
        cloudBytes,
        cloudBakeMs,
        quality
      } = readVramTelemetry();
      return {
        fps: Math.round(smoothedFps),
        fogBytes,
        fogMiB: Number((fogBytes / (1024 * 1024)).toFixed(2)),
        shaftsBytes,
        shaftsMiB: Number((shaftsBytes / (1024 * 1024)).toFixed(2)),
        cloudBytes,
        cloudMiB: Number((cloudBytes / (1024 * 1024)).toFixed(2)),
        cloudWorldBytes,
        cloudViewBytes,
        cloudBakeMs,
        quality,
        cloudQuality: state.cloudQuality,
        mood: activeMood,
        camera: activeCamera,
        fogEnabled: state.fogEnabled,
        cloudsEnabled: state.cloudsEnabled,
        lightShaftsEnabled: state.lightShaftsEnabled,
        gpuErrors: gpuErrorCount
      };
    },
    waitFrames: (count = 20) =>
      new Promise<void>((resolve) => {
        // Wait on actual GPU-submitted renderer.frame_count so async FrameProgram rebuilds
        // (e.g. toggling fog or lightShafts) always finish before resolving!
        const base = renderer?.frame_count ?? renderedFrames;
        frameWaiters.push({ target: base + Math.max(1, count), resolve });
      })
  };

  let simTime = 0;

  function tick(nowMs: number): void {
    if (disposed) return;
    const dt = Math.min(0.1, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;
    simTime += dt;
    smoothedFps = smoothedFps * 0.9 + (1 / dt) * 0.1;

    if (camAnim.active) {
      camAnim.t = Math.min(1, camAnim.t + dt / camAnim.duration);
      const s = camAnim.t * camAnim.t * (3 - 2 * camAnim.t);
      const lerp = (a: number, b: number) => a + (b - a) * s;
      camera.position.set(
        lerp(camAnim.fromPos[0], camAnim.toPos[0]),
        lerp(camAnim.fromPos[1], camAnim.toPos[1]),
        lerp(camAnim.fromPos[2], camAnim.toPos[2])
      );
      orbit.target.set(
        lerp(camAnim.fromTarget[0], camAnim.toTarget[0]),
        lerp(camAnim.fromTarget[1], camAnim.toTarget[1]),
        lerp(camAnim.fromTarget[2], camAnim.toTarget[2])
      );
      camera.fovDegrees = lerp(camAnim.fromFov, camAnim.toFov);
      if (camAnim.t >= 1) camAnim.active = false;
    }

    if (dayCycle) {
      const cyclePhase = (simTime * 0.08) % (Math.PI * 2);
      state.sunElevationDeg = -15 + 54 * (0.5 + 0.5 * Math.sin(cyclePhase));
      state.sunAzimuthDeg = (118 + simTime * 3.0) % 360;
      const nightFactor = Math.max(0, Math.min(1, (-state.sunElevationDeg + 2) / 12));
      state.moonIntensity = nightFactor * 0.36;
      state.starIntensity = nightFactor * 1.8;
      state.lanternIntensity = 2 + nightFactor * 24;
      state.exposure = 3.6 + nightFactor * 2.2;
      applyStateToRenderer();
    }

    updateDynamic(simTime);
    orbit.update(dt);
    camera.update();

    if (ready && renderer) {
      renderer.render(scene, camera);
      renderedFrames = renderer.frame_count;
    }

    for (let i = frameWaiters.length - 1; i >= 0; i--) {
      if (renderedFrames >= frameWaiters[i]!.target) {
        frameWaiters[i]!.resolve();
        frameWaiters.splice(i, 1);
      }
    }

    if (nowMs - lastTelemetryUpdateMs > 250) {
      lastTelemetryUpdateMs = nowMs;
      const { fogBytes, shaftsBytes, cloudBytes } = readVramTelemetry();
      telFps.textContent = String(Math.round(smoothedFps));
      telCloudVram.textContent = `${(cloudBytes / (1024 * 1024)).toFixed(2)} MiB`;
      telFogVram.textContent = `${(fogBytes / (1024 * 1024)).toFixed(2)} MiB`;
      telShaftsVram.textContent = `${(shaftsBytes / (1024 * 1024)).toFixed(2)} MiB`;
    }

    requestAnimationFrame(tick);
  }

  window.addEventListener("pagehide", () => {
    disposed = true;
    disposeDevTools?.();
    renderer?.destroy();
  });

  lastFrameMs = performance.now();
  requestAnimationFrame(tick);
}

main().catch((err) => {
  console.error("[sky-weather-showcase] fatal:", err);
});
