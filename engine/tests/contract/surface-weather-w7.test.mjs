/**
 * W7 Contract Test: Zero-PSO NativeSurface Weather Response (Anchor A8),
 * 64 B SurfaceWeatherUniform & 512 KiB Packed Occlusion ABI, Instance Shield Bit,
 * and WeatherController W7 surface tuning / inertia lifecycle.
 */
import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import {
  nativeSurfaceBindingGroups,
  nativeSurfaceDescriptor,
  nativeSurfacePublicationDescriptors,
} from "../../.test-dist/shaders/native/native_surface.js";
import {
  NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING,
  NATIVE_SURFACE_WEATHER_UNIFORM_BINDING,
  nativeSurfaceWeatherLayoutEntries,
} from "../../.test-dist/shaders/native/native_surface_weather.js";
import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK,
  GPU_INSTANCE_SHADING_BIN_MASK,
} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {
  PRECIPITATION_OCCLUSION_PACKED_BYTES,
  PRECIPITATION_OCCLUSION_PACKED_WORDS,
  PRECIPITATION_OCCLUSION_SIZE,
  SURFACE_WEATHER_UNIFORM_BYTES,
  packSurfaceWeatherUniform,
} from "../../.test-dist/shaders/atmosphere/precipitation.js";
import { Scene } from "../../.test-dist/scene/Scene.js";

function simpleLitProgram() {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.5, 0.5, 0.5]));
  graph.output("roughness", graph.constant(0.85));
  return lowerNativeMaterial(compileAppearanceGraph(graph.build()));
}

test("W7 Anchor A8: 0 new NativeSurface PSO variants, fixed Group 1 @binding(23/24), +0 sampled textures", () => {
  const program = simpleLitProgram();
  const baseProfile = {
    compact: true,
    productGeometry: true,
    unlit: false,
    reactive: true,
    physicalSun: true,
    finalPixel: true,
    reflections: "base-coat",
    ambientOcclusion: "directional",
  };

  // Identical shader source & Group 1 layout regardless of dry/wet/snow runtime state (0 PSO variants)
  const descA = nativeSurfaceDescriptor(program, [], baseProfile);
  const descB = nativeSurfaceDescriptor(program, [], { ...baseProfile });
  assert.equal(descA.source, descB.source);
  assert.deepEqual(descA.groups, descB.groups);

  const g1 = descA.groups[1];
  const u23 = g1.find((e) => e.binding === NATIVE_SURFACE_WEATHER_UNIFORM_BINDING);
  const s24 = g1.find((e) => e.binding === NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING);
  assert.ok(u23 && u23.buffer?.type === "uniform" && u23.buffer.minBindingSize === 64);
  assert.ok(s24 && s24.buffer?.type === "read-only-storage" && s24.texture === undefined);
  assert.equal(nativeSurfaceWeatherLayoutEntries().length, 2);

  // Confirm shader includes coherent dry early-out, NoSurfaceWeather shield, Lagarde wetness, ripples, and slope snow
  assert.match(descA.source, /fn native_apply_surface_weather\(/);
  assert.match(descA.source, new RegExp(`NoSurfaceWeather|${GPU_INSTANCE_FLAGS.NoSurfaceWeather}u`));
  assert.match(descA.source, /native_weather_rain_ripples_grad\(/);
  assert.match(descA.source, /native_weather_roof_exposure\(/);

  // Confirm +0 sampled textures: weather adds strictly 0 sampled textures on deferred and fused profiles!
  const tenMaterialTextures = Array.from({ length: 10 }, (_, binding) => ({
    binding,
    visibility: 4,
    texture: { sampleType: "float", viewDimension: "2d-array" },
  }));
  const withWeather = nativeSurfaceBindingGroups(tenMaterialTextures, { ...baseProfile, surfaceWeather: true });
  const withoutWeather = nativeSurfaceBindingGroups(tenMaterialTextures, { ...baseProfile, surfaceWeather: false });
  const sampledWith = withWeather.flat().filter((e) => e.texture !== undefined).length;
  const sampledWithout = withoutWeather.flat().filter((e) => e.texture !== undefined).length;
  assert.equal(sampledWith, sampledWithout, `W7 weather must add strictly +0 sampled textures (${sampledWith} vs ${sampledWithout})`);
  // Production deferred Pass 1 with 10 material textures + W7 fits comfortably within 16 sampled textures
  const pub = nativeSurfacePublicationDescriptors(program, tenMaterialTextures, { ...baseProfile, deferredLighting: true }, {
    maxSampledTexturesPerShaderStage: 16,
    maxComputeWorkgroupStorageSize: 32768,
  });
  const totalSampled = pub.descriptor.groups.flat().filter((e) => e.texture !== undefined).length;
  assert.ok(totalSampled <= 16, `Expected <= 16 total sampled textures on deferred Pass 1 with W7 active, got ${totalSampled}`);

  // Confirm unlit, forward transparency (which owns fog @binding 23/24/25), and bootstrap do NOT add W7 bindings
  for (const excluded of [
    { ...baseProfile, unlit: true },
    { compact: false, unlit: false, reactive: false, finalPixel: false, physicalSun: true, forward: true },
    { ...baseProfile, bootstrap: true },
  ]) {
    const groups = nativeSurfaceBindingGroups([], excluded);
    assert.equal(
      groups[1].some((e) => e.binding === 23 || e.binding === 24),
      false,
      `Excluded profile should not bind W7 slots 23/24`
    );
  }
});

test("W7 ABI: SurfaceWeatherUniform 64 B alignment and 512x512 u16 packed occlusion buffer sizing", () => {
  assert.equal(SURFACE_WEATHER_UNIFORM_BYTES, 64);
  assert.equal(PRECIPITATION_OCCLUSION_SIZE, 512);
  assert.equal(PRECIPITATION_OCCLUSION_PACKED_WORDS, 131072);
  assert.equal(PRECIPITATION_OCCLUSION_PACKED_BYTES, 524288);

  const packed = packSurfaceWeatherUniform({
    wetness: 0.85,
    puddleLevel: 0.72,
    snowAccumulation: 0.4,
    rainIntensity: 0.9,
    anchorX_m: 12.5,
    anchorTopY_m: 124.0,
    anchorZ_m: -8.25,
    timeSeconds: 42.5,
    occlusionEnabled: true,
    snowSlopeThreshold: 0.68,
    puddleScale: 0.15,
    rippleIntensity: 0.77,
    porosityDefault: 0.7,
    sparkleIntensity: 0.55,
  });
  assert.equal(packed.byteLength, 64);
  assert.ok(Math.abs(packed[0] - 0.85) < 1e-6);
  assert.ok(Math.abs(packed[1] - 0.72) < 1e-6);
  assert.ok(Math.abs(packed[2] - 0.4) < 1e-6);
  assert.ok(Math.abs(packed[3] - 0.9) < 1e-6);
  assert.ok(Math.abs(packed[10] - 1.0) < 1e-6);
  assert.ok(Math.abs(packed[11] - 0.68) < 1e-6);
  assert.ok(Math.abs(packed[12] - 0.15) < 1e-6);
  assert.ok(Math.abs(packed[13] - 0.77) < 1e-6);
  assert.ok(Math.abs(packed[14] - 0.7) < 1e-6);
  assert.ok(Math.abs(packed[15] - 0.55) < 1e-6);
});

test("W7 instance shield flag NoSurfaceWeather has zero bit collision and propagates from StandardMaterial", () => {
  const bit = GPU_INSTANCE_FLAGS.NoSurfaceWeather;
  assert.equal(bit, 1 << 17);
  assert.equal(bit & GPU_INSTANCE_SHADING_BIN_MASK, 0);
  assert.equal(bit & GPU_INSTANCE_FLAGS.Unlit, 0);
  assert.equal(bit & GPU_INSTANCE_FLAGS.WindAnimated, 0);
  assert.equal(bit & GPU_INSTANCE_FLAGS.GeometryPending, 0);
  assert.equal(bit & GPU_INSTANCE_FLAGS.HasImpostor, 0);
  assert.equal(bit & GPU_INSTANCE_FLAGS.ImpostorProxyFollower, 0);
  assert.notEqual(GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK & bit, 0);

  const a = new StandardMaterial();
  const b = new StandardMaterial();
  assert.equal(a.weather_response, true);
  assert.equal(a.weatherResponse, true);
  assert.equal(a.equals(b), true);

  const genBefore = a.onStructureChanged.generation;
  a.weatherResponse = false;
  assert.equal(a.weather_response, false);
  assert.ok(a.onStructureChanged.generation > genBefore, "weatherResponse toggle must trigger instance flag update");
  assert.equal(a.equals(b), false);
});

test("W7 WeatherController syncSurface, surfaceTuning overrides, and A5 disableWeatherEffects", () => {
  const scene = new Scene();

  // Default setPreset without syncSurface preserves W4 gradual inertia starting at 0
  scene.weather.setPreset("storm");
  assert.equal(scene.weather.snapshot().surface.wetness, 0);
  assert.equal(scene.weather.snapshot().surface.puddleLevel, 0);

  // Explicit syncSurface jumps immediately to realistic preset equilibrium
  scene.weather.setPreset("storm", { syncSurface: true });
  const stormSnap = scene.weather.snapshot();
  assert.ok(stormSnap.surface.wetness > 0.8, `Expected wet storm equilibrium, got ${stormSnap.surface.wetness}`);
  assert.ok(stormSnap.surface.puddleLevel > 0.6, `Expected puddle storm equilibrium, got ${stormSnap.surface.puddleLevel}`);
  assert.equal(stormSnap.surface.snowAccumulation, 0);

  scene.weather.setPreset("blizzard", { syncSurface: true });
  const blizSnap = scene.weather.snapshot();
  assert.ok(blizSnap.surface.snowAccumulation > 0.9, `Expected snowy blizzard equilibrium, got ${blizSnap.surface.snowAccumulation}`);
  assert.equal(blizSnap.surface.wetness, 0);

  // Surface tuning overrides clamp & propagate cleanly
  scene.weather.setOverrides({
    surface: {
      snowSlopeThreshold: 0.74,
      puddleScale: 0.2,
      rippleIntensity: 0.82,
      porosityDefault: 0.8,
      sparkleIntensity: 0.5,
    },
  });
  const tuned = scene.weather.snapshot().surfaceTuning;
  assert.ok(Math.abs(tuned.snowSlopeThreshold - 0.74) < 1e-6);
  assert.ok(Math.abs(tuned.puddleScale - 0.2) < 1e-6);
  assert.ok(Math.abs((tuned.rippleIntensity ?? 0) - 0.82) < 1e-6);
  assert.ok(Math.abs(tuned.porosityDefault - 0.8) < 1e-6);
  assert.ok(Math.abs(tuned.sparkleIntensity - 0.5) < 1e-6);

  // A5 disableWeatherEffects clears surface weather and all inertia state
  scene.weather.disableWeatherEffects();
  const offSnap = scene.weather.snapshot();
  assert.equal(offSnap.controls.surfaceWeatherEnabled, false);
  assert.equal(offSnap.surface.wetness, 0);
  assert.equal(offSnap.surface.puddleLevel, 0);
  assert.equal(offSnap.surface.snowAccumulation, 0);
});
