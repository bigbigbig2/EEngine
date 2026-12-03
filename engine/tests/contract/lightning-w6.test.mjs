import assert from "node:assert/strict";
import test from "node:test";
import { Scene } from "../../.test-dist/scene/Scene.js";
import {
  LightningDirector,
  evaluateLightningEnvelope,
  generateLightningBoltGeometry,
  LIGHTNING_SPEED_OF_SOUND_MPS,
  LIGHTNING_EXPOSURE_HOLD_TAIL_SECONDS,
  LIGHTNING_MAX_BOLT_SEGMENTS,
  LIGHTNING_BOLT_MAX_BUFFER_BYTES,
} from "../../.test-dist/render/environment/LightningDirector.js";
import { LIGHTNING_BOLT_UNIFORM_BYTES } from "../../.test-dist/shaders/atmosphere/lightning_bolt.js";
import { GPU_RADIOMETRY_WGSL } from "../../.test-dist/render/temporal/GpuRadiometryPass.js";
import { buildFrameProgram } from "../../.test-dist/render/program/FrameProgram.js";
import { NATIVE_SCOPE_CATALOG } from "../../.test-dist/devtools/NativeScopeCatalog.js";

test("W6 LightningDirector deterministic seeded Poisson sequence and bolt geometry reproducibility", () => {
  const runSequence = (seed) => {
    const dir = new LightningDirector(seed);
    dir.setCameraContext([0, 2, 0], [0, 0, -1]);
    const events = [];
    dir.onLightning((ev) => events.push(ev));
    for (let i = 0; i < 600; i++) {
      dir.update(0.05, {
        enabled: true,
        frequency: 1.8,
        activity: 1.0,
        cloudBaseAltitudeM: 1400,
        cloudThicknessM: 3200,
      });
    }
    const boltEvent = dir.trigger({ type: "cloud-to-ground" });
    const bolt = dir.state().activeBolt;
    assert.ok(bolt !== null);
    return { events, boltEvent, segmentData: Array.from(bolt.segmentData) };
  };

  const a = runSequence(133742);
  const b = runSequence(133742);
  const c = runSequence(999999);

  assert.ok(a.events.length >= 2, `Expected >=2 Poisson strikes in 30s, got ${a.events.length}`);
  assert.deepEqual(a.events, b.events);
  assert.deepEqual(a.segmentData, b.segmentData);
  assert.notDeepEqual(a.segmentData, c.segmentData);

  // Verify pure-data thunderDelaySeconds === distanceMeters / 343.0 for every emitted event
  for (const ev of a.events) {
    assert.ok(Number.isFinite(ev.thunderDelaySeconds) && ev.thunderDelaySeconds >= 0);
    assert.ok(
      Math.abs(ev.thunderDelaySeconds - ev.distanceMeters / LIGHTNING_SPEED_OF_SOUND_MPS) < 1e-6
    );
    assert.ok(ev.durationSeconds >= 0.15 && ev.durationSeconds <= 0.40);
    assert.ok(ev.type === "sheet" || ev.type === "cloud-to-ground");
  }
});

test("W6 multi-peak flicker envelope stays finite, peaks multiple times, and returns strictly to 0", () => {
  const duration = 0.32;
  const peaks = [
    { timeNormalized: 0.035, amplitude: 1.0, decaySeconds: 0.05 },
    { timeNormalized: 0.44, amplitude: 0.85, decaySeconds: 0.045 },
    { timeNormalized: 0.74, amplitude: 0.55, decaySeconds: 0.038 },
  ];

  const v0 = evaluateLightningEnvelope(0, duration, peaks);
  const vPeak1 = evaluateLightningEnvelope(0.012, duration, peaks);
  const vDip = evaluateLightningEnvelope(0.11, duration, peaks);
  const vPeak2 = evaluateLightningEnvelope(0.44 * duration, duration, peaks);
  const vEnd = evaluateLightningEnvelope(duration, duration, peaks);
  const vAfter = evaluateLightningEnvelope(duration + 0.05, duration, peaks);

  assert.ok(v0 > 0.4 && v0 <= 1.0, `Expected immediate onset visibility at t=0, got ${v0}`);
  assert.ok(vPeak1 > 0.9, `Expected primary stroke peak > 0.9, got ${vPeak1}`);
  assert.ok(vPeak2 > vDip + 0.15, `Expected multi-peak secondary restrike (${vPeak2} > ${vDip})`);
  assert.equal(vEnd, 0);
  assert.equal(vAfter, 0);
  assert.equal(evaluateLightningEnvelope(-0.01, duration, peaks), 0);

  for (let i = 0; i <= 100; i++) {
    const val = evaluateLightningEnvelope((i / 100) * (duration + 0.1), duration, peaks);
    assert.ok(Number.isFinite(val) && val >= 0 && val <= 1.05);
  }
});

test("W6 forked bolt geometry stays under 64 KiB budget with 64-segment trunk and 3-level forks", () => {
  const top = [40, 1500, -900];
  const ground = [0, 0, -900];
  const bolt = generateLightningBoltGeometry(7, top, ground, 202612);

  assert.ok(bolt.segmentCount >= 120, `Expected trunk + multi-level forks (>=120 segs), got ${bolt.segmentCount}`);
  assert.ok(bolt.segmentCount <= LIGHTNING_MAX_BOLT_SEGMENTS);
  assert.ok(
    LIGHTNING_BOLT_MAX_BUFFER_BYTES + LIGHTNING_BOLT_UNIFORM_BYTES < 64 * 1024,
    `Bolt GPU memory must stay strictly < 64 KiB`
  );
  assert.equal(bolt.segmentData.length, bolt.segmentCount * 8);
  for (let i = 0; i < bolt.segmentData.length; i++) {
    assert.ok(Number.isFinite(bolt.segmentData[i]), `Non-finite float at index ${i}`);
  }
  // Trunk starts at exact cloud anchor and finishes at exact ground anchor (first 64 segments)
  assert.equal(bolt.segmentData[0], top[0]);
  assert.equal(bolt.segmentData[1], top[1]);
  assert.equal(bolt.segmentData[2], top[2]);
  const lastTrunkBase = 63 * 8;
  assert.equal(bolt.segmentData[lastTrunkBase + 4], ground[0]);
  assert.equal(bolt.segmentData[lastTrunkBase + 5], ground[1]);
  assert.equal(bolt.segmentData[lastTrunkBase + 6], ground[2]);
});

test("W6 Anchor A7 exposure-hold tail window (250 ms) and GpuRadiometryPass metering.z guard", () => {
  const dir = new LightningDirector(42);
  dir.trigger({ type: "cloud-to-ground", durationSeconds: 0.30, peakIntensity: 1.2 });

  const cfg = {
    enabled: true,
    frequency: 0,
    activity: 0,
    cloudBaseAltitudeM: 1400,
    cloudThicknessM: 3200,
  };

  // During active pulse (0..0.30s)
  let st = dir.update(0.15, cfg);
  assert.equal(st.active, true);
  assert.equal(st.exposureHold, true);
  assert.ok(st.activeBolt !== null);

  // Inside 250 ms post-pulse tail (0.30..0.55s): flash is 0 & bolt is null (0 B!), exposureHold STILL true!
  st = dir.update(0.20, cfg); // elapsed = 0.35s
  assert.equal(st.active, false);
  assert.equal(st.envelope, 0);
  assert.equal(st.activeBolt, null);
  assert.equal(st.exposureHold, true);

  st = dir.update(0.15, cfg); // elapsed = 0.50s (< 0.55s)
  assert.equal(st.active, false);
  assert.equal(st.exposureHold, true);

  // After duration + 0.25s tail expires (elapsed >= 0.55s)
  st = dir.update(0.06, cfg); // elapsed = 0.56s
  assert.equal(st.active, false);
  assert.equal(st.exposureHold, false);
  assert.equal(st.strikeId, 0);
  assert.equal(LIGHTNING_EXPOSURE_HOLD_TAIL_SECONDS, 0.25);

  // Verify GpuRadiometryPass WGSL reuses metering.z (zero ABI growth) to freeze upward adaptation
  assert.ok(GPU_RADIOMETRY_WGSL.includes("reduce_settings.metering.z > 0.5"));
  assert.ok(GPU_RADIOMETRY_WGSL.includes("target_log > previous.adapted_log"));
});

test("W6 WeatherController publishes 4-way slots without bumping opticalRevision (A1) and clears on A5 disable", () => {
  const scene = new Scene();
  scene.weather.setPreset("storm", { syncTimeOfDay: true, syncSurface: true });
  scene.weather.configure({ lightningFrequency: 0 });
  const optRevBefore = scene.physical_environment.snapshot().opticalRevision;

  const received = [];
  const off = scene.weather.onLightning((ev) => received.push(ev));

  const ev = scene.weather.triggerLightning({
    type: "cloud-to-ground",
    strikeGroundPosition: [120, 0, -686],
    worldPosition: [120, 1400, -686],
    peakIntensity: 1.4,
    durationSeconds: 0.30,
  });
  off();

  assert.equal(received.length, 1);
  assert.equal(received[0].id, ev.id);

  const envSnap = scene.physical_environment.snapshot();
  const weatherSnap = scene.weather.snapshot();

  // Anchor A1: zero optical LUT rebuild!
  assert.equal(envSnap.opticalRevision, optRevBefore);
  // 4-way photometric slots populated
  assert.ok((envSnap.weather.lightningIntensity ?? 0) > 100, "Cloud lightning slot must be populated");
  assert.ok((envSnap.weather.lightningRadius ?? 0) > 2000, "Cloud lightning radius must be populated");
  assert.ok((envSnap.celestial?.lightningSkyFlash ?? 0) > 0.1, "Sky/IBL flash slot must be populated");
  assert.ok(weatherSnap.lightning.fogFlashRgb[2] > 1.0, "Fog flash slot must be populated");
  assert.ok(weatherSnap.lightning.activeBolt !== null, "Active bolt geometry must be populated");
  assert.equal(weatherSnap.lightning.exposureHold, true);

  // Anchor A5 one-click disable clears everything immediately
  scene.weather.disableWeatherEffects();
  const envOff = scene.physical_environment.snapshot();
  const weatherOff = scene.weather.snapshot();
  assert.equal(weatherOff.controls.lightningEnabled, false);
  assert.equal(weatherOff.lightning.active, false);
  assert.equal(weatherOff.lightning.exposureHold, false);
  assert.equal(weatherOff.lightning.activeBolt, null);
  assert.deepEqual(weatherOff.lightning.fogFlashRgb, [0, 0, 0]);
  assert.equal(envOff.weather.lightningIntensity, 0);
  assert.equal(envOff.celestial?.lightningSkyFlash, 0);
});

test("W6 FrameProgram places lightning-bolt after precipitation and before radiometry/bloom, omitted when silent", () => {
  const baseRequest = {
    kind: "scene",
    intent: "present",
    viewFamily: "main",
    internalWidth: 1344,
    internalHeight: 756,
    outputWidth: 1920,
    outputHeight: 1080,
    outputFormat: "bgra8unorm",
    capabilityProfile: "desktop",
    virtualGeometry: false,
    virtualBankCount: 0,
    previousHzb: false,
    currentHzbLateRecheck: false,
    activeSets: [0],
    hasLit: true,
    physicalEnvironment: true,
    clouds: true,
    fog: true,
    precipitationOcclusion: true,
    precipitation: true,
    environmentSource: "physical",
    fsr3Enabled: true,
    bloomEnabled: true,
  };

  const silent = buildFrameProgram({ ...baseRequest, lightningBolt: false });
  assert.equal(silent.stages.includes("lightning-bolt"), false);

  const active = buildFrameProgram({ ...baseRequest, lightningBolt: true });
  const iPrecip = active.stages.indexOf("precipitation");
  const iBolt = active.stages.indexOf("lightning-bolt");
  const iRadio = active.stages.indexOf("radiometry");
  const iBloom = active.stages.indexOf("bloom");

  assert.ok(iPrecip >= 0 && iBolt === iPrecip + 1, "lightning-bolt must run right after precipitation");
  assert.ok(iRadio === iBolt + 1, "radiometry must run immediately after lightning-bolt");
  assert.ok(iBloom > iRadio, "bloom must run after lightning-bolt so HDR bolt drives bloom glow");

  // Native scope 331 registered
  const scope331 = NATIVE_SCOPE_CATALOG.find((s) => s.id === 331);
  assert.ok(scope331 && scope331.owner === "LightningBoltPass");
});
