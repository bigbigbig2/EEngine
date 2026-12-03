import assert from "node:assert/strict";
import test from "node:test";
import { Scene } from "../../.test-dist/scene/Scene.js";
import {
  WEATHER_PRESET_IDS,
  WEATHER_PRESETS,
  WEATHER_AUTO_EXPOSURE_SETTINGS,
  blendWeatherPresets,
} from "../../.test-dist/render/environment/WeatherPresets.js";
import { evaluateWeatherAstronomy } from "../../.test-dist/render/environment/WeatherController.js";
import { resolveExposureSettings } from "../../.test-dist/render/temporal/ExposureSettings.js";

test("Scene.weather is opt-in by default and never interferes with manual scenes", () => {
  const scene = new Scene();
  assert.equal(scene.weather.enabled, false);
  const envBefore = scene.physical_environment.snapshot();
  const fogBefore = scene.volumetrics.version;

  for (let i = 0; i < 10; i++) {
    scene.weather.update(1 / 60);
  }

  const envAfter = scene.physical_environment.snapshot();
  assert.equal(envAfter.source, envBefore.source);
  assert.equal(envAfter.opticalRevision, envBefore.opticalRevision);
  assert.equal(envAfter.weather.revision, envBefore.weather.revision);
  assert.equal(scene.volumetrics.version, fogBefore);
});

test("0-24h analytic ephemeris is continuous across midnight wrap and produces realistic day/night cycle", () => {
  const cfg = {
    latitudeDeg: 35,
    dayOfYear: 305,
    northAzimuthDeg: 180,
    moonOrbitalOffsetHours: 12.2,
    moonPhase: 0.8,
    override: null,
  };
  const midnight0 = evaluateWeatherAstronomy(0, cfg);
  const midnight24 = evaluateWeatherAstronomy(24, cfg);
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(midnight0.sunDirectionWorld[i] - midnight24.sunDirectionWorld[i]) < 1e-6);
    assert.ok(Math.abs(midnight0.moonDirectionWorld[i] - midnight24.moonDirectionWorld[i]) < 1e-6);
  }

  const noon = evaluateWeatherAstronomy(12, cfg);
  const midnight = evaluateWeatherAstronomy(0, cfg);
  assert.ok(noon.sunElevationDeg > 35, `Expected high midday sun, got ${noon.sunElevationDeg}`);
  assert.ok(noon.daylightFactor > 0.99);
  assert.equal(noon.moonIntensity, 0);
  assert.equal(noon.starIntensity, 0);

  assert.ok(midnight.sunElevationDeg < -30, `Expected deep night sun, got ${midnight.sunElevationDeg}`);
  assert.equal(midnight.daylightFactor, 0);
  assert.ok(midnight.moonElevationDeg > 20, `Expected high moon at midnight, got ${midnight.moonElevationDeg}`);
  assert.ok(midnight.moonIntensity > 0.5);
  assert.ok(midnight.starIntensity > 2.0);

  // Verify continuous step-to-step movement across all 96 quarter-hour samples
  let prev = evaluateWeatherAstronomy(0, cfg);
  for (let i = 1; i <= 96; i++) {
    const cur = evaluateWeatherAstronomy(i * 0.25, cfg);
    const dotSun =
      prev.sunDirectionWorld[0] * cur.sunDirectionWorld[0] +
      prev.sunDirectionWorld[1] * cur.sunDirectionWorld[1] +
      prev.sunDirectionWorld[2] * cur.sunDirectionWorld[2];
    assert.ok(dotSun > 0.995, `Discontinuity in sun direction at ${(i * 0.25).toFixed(2)}h: dot=${dotSun}`);
    prev = cur;
  }
});

test("all 11 weather presets validate cleanly, blend smoothly, and support mid-transition retargeting", () => {
  const scene = new Scene();
  assert.equal(WEATHER_PRESET_IDS.length, 11);

  for (const id of WEATHER_PRESET_IDS) {
    const snap = scene.weather.setPreset(id, { syncTimeOfDay: true });
    assert.equal(snap.enabled, true);
    assert.equal(snap.preset, id);
    const env = scene.physical_environment.snapshot();
    assert.equal(env.source, "physical");
    assert.equal(env.weather.enabled, WEATHER_PRESETS[id].clouds.enabled);
  }

  // Verify pure deterministic preset blending
  const clear = WEATHER_PRESETS.clear;
  const storm = WEATHER_PRESETS.storm;
  const mid = blendWeatherPresets(clear, storm, 0.5);
  assert.ok(mid.clouds.coverage > clear.clouds.coverage && mid.clouds.coverage < storm.clouds.coverage);
  assert.ok(mid.fog.visibilityKm < clear.fog.visibilityKm && mid.fog.visibilityKm > storm.fog.visibilityKm);
  assert.ok(mid.wind.speedMetersPerSecond > clear.wind.speedMetersPerSecond);

  // Verify timed transition + seamless mid-transition retargeting
  scene.weather.setPreset("clear", { syncTimeOfDay: true });
  const cov0 = scene.physical_environment.snapshot().weather.coverage;
  scene.weather.transitionTo("overcast", 4.0);
  scene.weather.update(2.0);
  const covMid = scene.physical_environment.snapshot().weather.coverage;
  assert.ok(covMid > cov0 + 0.1, `Expected mid-transition coverage rise: ${cov0} -> ${covMid}`);

  // Retarget mid-transition to fairCumulus: must start from covMid without jumping back to cov0
  scene.weather.transitionTo("fairCumulus", 2.0);
  const covRetargetStart = scene.physical_environment.snapshot().weather.coverage;
  assert.ok(Math.abs(covRetargetStart - covMid) < 1e-4, "Mid-transition retarget must not jump");
  scene.weather.update(2.0);
  assert.equal(scene.weather.preset, "fairCumulus");
  assert.equal(scene.weather.snapshot().transition.active, false);
});

test("Anchor A1 strict change-key isolation: steady update(dt) causes 0 optical/cloud/fog revision bumps", () => {
  const scene = new Scene();
  scene.weather.setPreset("fairCumulus", { syncTimeOfDay: true });
  scene.weather.configure({ timeSpeed: 0 });
  scene.weather.update(1 / 60);

  const envStart = scene.physical_environment.snapshot();
  const fogStart = scene.volumetrics.version;

  for (let i = 0; i < 120; i++) {
    scene.weather.update(1 / 60);
  }

  const envEnd = scene.physical_environment.snapshot();
  assert.equal(envEnd.opticalRevision, envStart.opticalRevision, "Steady frames must not rebuild 4-LUT");
  assert.equal(envEnd.celestialRevision, envStart.celestialRevision, "Steady frames must not dirty celestial");
  assert.equal(envEnd.windRevision, envStart.windRevision, "Steady frames must not dirty wind");
  assert.equal(envEnd.weather.revision, envStart.weather.revision, "Steady frames must not dirty cloud config");
  assert.equal(scene.volumetrics.version, fogStart, "Steady frames must not dirty volumetrics");
  assert.ok(envEnd.timeSeconds > envStart.timeSeconds + 1.9, "Simulation time must still advance");
});

test("physical inertia evolves wetness/puddles/snow and feeds snowy groundAlbedo into atmosphere", () => {
  const scene = new Scene();
  scene.weather.setPreset("storm", { syncTimeOfDay: true });
  for (let i = 0; i < 60; i++) {
    scene.weather.update(1.0);
  }
  const wetStorm = scene.weather.snapshot().surface;
  assert.ok(wetStorm.wetness > 0.85, `Expected high wetness after 60s storm, got ${wetStorm.wetness}`);
  assert.ok(wetStorm.puddleLevel > 0.3, `Expected puddle accumulation after storm, got ${wetStorm.puddleLevel}`);

  // Switch to dry sunny day -> wetness & puddles evaporate gradually (not instantaneously)
  scene.weather.setPreset("clear", { syncTimeOfDay: true });
  scene.weather.update(5.0);
  const after5s = scene.weather.snapshot().surface;
  assert.ok(after5s.wetness < wetStorm.wetness && after5s.wetness > 0.5, "Wetness should dry gradually");
  for (let i = 0; i < 60; i++) {
    scene.weather.update(10.0);
  }
  assert.ok(scene.weather.snapshot().surface.wetness < 0.05, "Wetness should evaporate over long dry period");

  // Snow accumulation lifts atmosphere groundAlbedo toward snow reflectance
  const dryAlbedo = scene.physical_environment.snapshot().optical.groundAlbedo[0];
  scene.weather.setPreset("blizzard", { syncTimeOfDay: true });
  for (let i = 0; i < 30; i++) {
    scene.weather.update(10.0);
  }
  const snowSnap = scene.weather.snapshot();
  assert.ok(snowSnap.surface.snowAccumulation > 0.8, `Expected snow accumulation, got ${snowSnap.surface.snowAccumulation}`);
  const snowAlbedo = scene.physical_environment.snapshot().optical.groundAlbedo[0];
  assert.ok(snowAlbedo > dryAlbedo + 0.3, `Expected snowy groundAlbedo feedback: ${dryAlbedo} -> ${snowAlbedo}`);
});

test("two-tier controls, overrides, A5 disableWeatherEffects, auto-exposure policy, and legacy cleanup", () => {
  const scene = new Scene();
  scene.weather.setPreset("fairCumulus", { syncTimeOfDay: true });

  // Core slider override + clear
  scene.weather.configure({ cloudCoverage: 0.91, hazeTurbidity: 2.2 });
  assert.equal(scene.physical_environment.snapshot().weather.coverage, 0.91);
  scene.weather.clearSliderOverrides();
  assert.ok(Math.abs(scene.physical_environment.snapshot().weather.coverage - WEATHER_PRESETS.fairCumulus.clouds.coverage) < 1e-5);

  // Low-level override precedence
  scene.weather.setOverrides({ clouds: { cloudBaseAltitude: 2400 }, fog: { maxOpacity: 0.7 } });
  assert.equal(scene.physical_environment.snapshot().weather.cloudBaseAltitude, 2400);
  assert.equal(scene.volumetrics.heightFog.maxOpacity, 0.7);
  scene.weather.setOverrides(null);

  // Invalid inputs reject cleanly without corrupting state
  const prevRev = scene.weather.snapshot().revision;
  assert.throws(() => scene.weather.setTimeOfDay(NaN), RangeError);
  assert.throws(() => scene.weather.configure({ cloudCoverage: 1.5 }), RangeError);
  assert.throws(() => scene.weather.setInertiaState({ wetness: -0.2 }), RangeError);
  assert.equal(scene.weather.snapshot().revision, prevRev);

  // A5 one-click weather effect disable
  scene.weather.disableWeatherEffects();
  assert.equal(scene.physical_environment.snapshot().weather.enabled, false);
  assert.equal(scene.volumetrics.enabled, false);
  assert.equal(scene.volumetrics.lightShaftsEnabled, false);

  // WEATHER_AUTO_EXPOSURE_SETTINGS validates cleanly with ExposureSettings
  const resolvedExp = resolveExposureSettings(WEATHER_AUTO_EXPOSURE_SETTINGS);
  assert.equal(resolvedExp.compensationCurve.length, 4);
  assert.ok(resolvedExp.minAdaptedLogLuminance < resolvedExp.maxAdaptedLogLuminance);

  // Anti-regression: deleted Takram legacy knobs strictly absent from PhysicalWeatherSnapshot
  const wSnap = scene.physical_environment.weather.snapshot();
  for (const deadKey of [
    "layers",
    "prefixBudgetBytes",
    "silverLiningBoost",
    "cloudUpsample",
    "shapeStretch",
    "warpAmount",
    "warpScale",
    "marchStepScale",
    "marchLightScale",
    "skyOcclusion",
    "noiseFilter",
    "cloudSharpness",
    "historySamples",
  ]) {
    assert.equal(deadKey in wSnap, false, `Legacy field ${deadKey} must be deleted`);
  }
});

test("Scene.weather automatically synchronizes wind direction, speed, gust and clock into Scene.wind with opt-out", () => {
  const scene = new Scene();
  // Disabled Scene.weather must leave Scene.wind strictly untouched
  const revInit = scene.wind.revision;
  scene.weather.update(0.5);
  assert.equal(scene.wind.revision, revInit);
  assert.equal(scene.wind.speed, 0);

  // Activating weather bridges preset wind into Scene.wind
  scene.weather.enable("storm");
  assert.ok(scene.wind.speed > 10, `Expected storm wind synced to Scene.wind, got ${scene.wind.speed}`);
  assert.ok(scene.wind.gust > 0.5, `Expected storm gust synced to Scene.wind, got ${scene.wind.gust}`);
  const envDir = scene.physical_environment.snapshot().wind.direction;
  assert.ok(Math.abs(scene.wind.direction[0] - envDir[0]) < 1e-5);
  assert.ok(Math.abs(scene.wind.direction[1] - envDir[1]) < 1e-5);

  // Advancing weather clock advances foliage wind clock; zero-dt steady call keeps revision unchanged (A1)
  scene.weather.update(0.25);
  assert.ok(Math.abs(scene.wind.timeSeconds - 0.25) < 1e-6);
  const revAfterAdvance = scene.wind.revision;
  scene.weather.update(0);
  assert.equal(scene.wind.revision, revAfterAdvance);

  // Explicit opt-out decouples Scene.wind for manual control
  scene.weather.configure({ syncFoliageWind: false, windSpeed: 2.0 });
  scene.wind.configure({ speed: 7.5, gust: 1.2 });
  scene.weather.update(0.5);
  assert.equal(scene.wind.speed, 7.5);
  assert.equal(scene.wind.gust, 1.2);
});
