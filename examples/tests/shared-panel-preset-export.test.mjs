import assert from "node:assert/strict";
import test from "node:test";
import "./helpers/engine-source-resolution.mjs";

const {
  buildScenePresetExport,
  collectPanelSettingsSnapshot,
  extractCameraPreset,
  formatPresetFilename
} = await import("../shared/panel-preset-export.ts");

test("formatPresetFilename produces sanitized timestamped filenames", () => {
  const name = formatPresetFilename("Sky Weather Showcase!", new Date(2026, 11, 5, 9, 4, 7));
  assert.equal(name, "sky-weather-showcase-preset-20261205-090407.json");
});

test("collectPanelSettingsSnapshot groups values and isolates changed entries with float tolerance", () => {
  let sunEl = 32;
  let fogOn = true;
  let mode = "engine";
  const snap = collectPanelSettingsSnapshot([
    {
      directory: "环境",
      groupPath: "环境/大气与光照",
      label: "太阳高度（°）",
      initialValue: 32,
      read: () => sunEl
    },
    {
      directory: "环境",
      groupPath: "环境/体积雾",
      label: "启用高度雾",
      initialValue: true,
      read: () => fogOn
    },
    {
      directory: "后处理",
      groupPath: "后处理/输出与重建",
      label: "色调映射",
      initialValue: "engine",
      read: () => mode
    }
  ]);

  assert.equal(snap.changedCount, 0);
  assert.deepEqual(snap.changed, {});
  assert.equal(snap.panel["环境/大气与光照"]["太阳高度（°）"], 32);

  sunEl = 14.5;
  mode = "agx";
  const after = collectPanelSettingsSnapshot([
    {
      directory: "环境",
      groupPath: "环境/大气与光照",
      label: "太阳高度（°）",
      initialValue: 32,
      read: () => sunEl
    },
    {
      directory: "环境",
      groupPath: "环境/体积雾",
      label: "启用高度雾",
      initialValue: true,
      read: () => fogOn
    },
    {
      directory: "后处理",
      groupPath: "后处理/输出与重建",
      label: "色调映射",
      initialValue: "engine",
      read: () => mode
    }
  ]);

  assert.equal(after.changedCount, 2);
  assert.deepEqual(after.changed["环境/大气与光照/太阳高度（°）"], { value: 14.5, initial: 32 });
  assert.deepEqual(after.changed["后处理/输出与重建/色调映射"], { value: "agx", initial: "engine" });
  assert.equal("环境/体积雾/启用高度雾" in after.changed, false);
});

test("extractCameraPreset captures OrbitControls target and FirstPersonControls +Z forward", () => {
  const worldMatrix = new Float32Array(16);
  worldMatrix[0] = 1;
  worldMatrix[5] = 1;
  worldMatrix[8] = 0;
  worldMatrix[9] = 0;
  worldMatrix[10] = -1;
  worldMatrix[15] = 1;
  const camera = {
    position: { x: 4, y: 2.5, z: 12 },
    worldMatrix,
    fovDegrees: 50,
    near: 0.1,
    far: 2000
  };

  const orbitSnap = extractCameraPreset(camera, {
    target: { x: 0, y: 1.5, z: 0 },
    enableDamping: true,
    dampingFactor: 0.08,
    rotateSpeed: 1
  });
  assert.equal(orbitSnap.controlsType, "orbit");
  assert.deepEqual(orbitSnap.position, [4, 2.5, 12]);
  assert.deepEqual(orbitSnap.target, [0, 1.5, 0]);
  assert.deepEqual(orbitSnap.forward, [0, 0, -1]);
  assert.equal(orbitSnap.fovDegrees, 50);

  const fpsSnap = extractCameraPreset(camera, {
    movementSpeed: 6,
    lookSpeed: 0.18,
    dampingFactor: 0.35,
    autoForward: false
  });
  assert.equal(fpsSnap.controlsType, "first-person");
  assert.deepEqual(fpsSnap.target, [4, 2.5, 2]);
  assert.deepEqual(fpsSnap.controls, {
    movementSpeed: 6,
    lookSpeed: 0.18,
    dampingFactor: 0.35,
    autoForward: false
  });
});

test("buildScenePresetExport produces complete JSON-safe preset payload", () => {
  const worldMatrix = new Float32Array(16);
  worldMatrix[0] = 1;
  worldMatrix[5] = 1;
  worldMatrix[10] = 1;
  worldMatrix[15] = 1;
  const payload = buildScenePresetExport({
    example: "sky-weather-showcase",
    title: "Dynamic Sky & Weather Showcase",
    url: "/modules/sky-weather-showcase/index.html",
    now: new Date("2026-12-05T04:30:00.000Z"),
    camera: {
      position: { x: 1, y: 2, z: 3 },
      worldMatrix,
      fovDegrees: 48,
      near: 0.1,
      far: 5000
    },
    renderer: {
      fsr3_enabled: true,
      internal_resolution_scale: 0.75,
      temporal_jitter_enabled: true,
      bloom_enabled: true,
      autoExposureEnabled: true,
      fixedExposure: 1,
      packed_visibility_sse_threshold: 0.5,
      packed_visibility_hzb_enabled: true,
      packed_visibility_current_hzb_late_recheck_enabled: true,
      packed_visibility_motion_sse_scale: 2,
      shadowVisibilityEnabled: true,
      vsmSettings: { lightSize: 1.2 },
      ambientOcclusionSettings: { enabled: true },
      screenSpaceReflectionsSettings: { enabled: false },
      globalIlluminationSettings: { enabled: true },
      exposureSettings: { keyValue: 0.18 },
      physical_clear_sky_ibl_updates_enabled: true,
      physical_clear_sky_probe_spacing_meters: new Float32Array([250, 25])
    },
    scene: {
      impostorSwitchPixels: 48,
      impostorHysteresis: 0.15,
      minInstancePixels: 4,
      contactShadows: { mode: "auto", enabled: true },
      postProcess: { snapshot: { colorGrading: { toneMapping: "agx", exposureOffsetEv: 0.25 } } },
      physical_environment: {
        solarEnabled: true,
        sunDirectionWorld: [0, 0.7, 0.7],
        sunIrradiance: [1.5, 1.4, 1.3],
        skyLuminanceScale: 1.1,
        skyIblScale: 1.0,
        aerialPerspectiveEnabled: true,
        optical: { mieScale: 1 },
        wind: { speed: 4 }
      },
      volumetrics: {
        enabled: true,
        lightShaftsEnabled: true,
        heightFog: { density: 0.002 },
        lightShafts: { intensity: 0.6 }
      },
      lights: { elements: [] },
      weather: {
        astronomyConfigSnapshot: { latitudeDeg: 35, dayOfYear: 172, northAzimuthDeg: 0, override: null },
        snapshot: () => ({
          enabled: true,
          preset: "partlyCloudy",
          astronomy: { timeOfDay: 15.5, sunElevationDeg: 28 },
          controls: { cloudCoverage: 0.45, windSpeed: 5 },
          surface: { wetness: 0.1 },
          surfaceTuning: { snowSlopeThreshold: 0.62, puddleScale: 0.133, porosityDefault: 0.5, sparkleIntensity: 0.3 },
          precipitation: { type: "none", intensity: 0 }
        })
      }
    },
    toneMapping: "agx",
    presentationExposureEv: 0.25,
    weatherOverrides: {
      dayCycle: false,
      overrides: { atmosphere: {}, clouds: { coverage: 0.55 }, fog: {}, lightShafts: {}, wind: {}, surface: {} },
      fogVisibilityKm: 18
    },
    uiControls: { "director-preset": "golden-hour" },
    panelSnapshot: {
      changedCount: 1,
      changed: { "环境/体积云/云量": { value: 0.55, initial: 0.45 } },
      panel: { "环境/体积云": { 云量: 0.55 } }
    }
  });

  const roundTripped = JSON.parse(JSON.stringify(payload));
  assert.equal(roundTripped.schema, "eengine-scene-preset-v1");
  assert.equal(roundTripped.example, "sky-weather-showcase");
  assert.equal(roundTripped.changedCount, 1);
  assert.equal(roundTripped.engine.output.toneMapping, "agx");
  assert.equal(roundTripped.engine.weather.preset, "partlyCloudy");
  assert.equal(roundTripped.engine.weather.fogVisibilityKm, 18);
  assert.deepEqual(roundTripped.engine.weather.overrides, { clouds: { coverage: 0.55 } });
  assert.deepEqual(roundTripped.engine.environment.clearSkyIbl.probeSpacingMeters, [250, 25]);
  assert.equal(roundTripped.controls["director-preset"], "golden-hour");
});
