import assert from "node:assert/strict";
import test from "node:test";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 };
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };

const { groundCoverMeshShadeWgsl, groundCoverShadeWgsl } = await import(
  "../../.test-dist/shaders/foliage/ground_cover.js"
);
const { octahedralImpostorShadeWgsl } = await import(
  "../../.test-dist/shaders/foliage/octahedral_impostor.js"
);
const { FOLIAGE_WEATHER_UNIFORM_BINDING } = await import(
  "../../.test-dist/shaders/foliage/foliage_weather.js"
);

test("V5 zero-tax: GroundCover and OctahedralImpostor omit surface_weather when disabled", () => {
  const bladeDry = groundCoverShadeWgsl({
    vsmFilter: "point",
    temporal: true,
    physicalSun: true,
    hasLights: true,
    windEnabled: true,
    bendSss: true
  });
  assert.doesNotMatch(bladeDry, /surface_weather|SurfaceWeatherUniform|foliage_apply_ground_cover_weather/);

  const meshDry = groundCoverMeshShadeWgsl({
    vsmFilter: "point",
    physicalSun: true,
    hasLights: true,
    windEnabled: true,
    bendSss: true,
    surfaceWeather: false
  });
  assert.doesNotMatch(meshDry, /surface_weather|SurfaceWeatherUniform|foliage_apply_ground_cover_weather/);

  const impDry = octahedralImpostorShadeWgsl({
    vsmFilter: "stable-pcf",
    temporal: true,
    physicalSun: true,
    hasLights: true,
    surfaceWeather: false
  });
  assert.doesNotMatch(impDry, /surface_weather|SurfaceWeatherUniform|foliage_apply_impostor_weather/);
});

test("W7 foliage weather: GroundCover blades, 3D mesh layers, and OctahedralImpostor bind @group(1) @binding(23) when enabled", () => {
  const expectedBinding = new RegExp(
    `@group\\(1\\)\\s+@binding\\(${FOLIAGE_WEATHER_UNIFORM_BINDING}\\)\\s+var<uniform>\\s+surface_weather:\\s+SurfaceWeatherUniform;`
  );

  const bladeWet = groundCoverShadeWgsl({
    vsmFilter: "point",
    temporal: true,
    physicalSun: true,
    hasLights: true,
    windEnabled: true,
    bendSss: true,
    surfaceWeather: true
  });
  assert.match(bladeWet, expectedBinding);
  assert.match(bladeWet, /foliage_apply_ground_cover_weather\(/);

  const meshWet = groundCoverMeshShadeWgsl({
    vsmFilter: "point",
    physicalSun: true,
    hasLights: true,
    windEnabled: true,
    bendSss: true,
    surfaceWeather: true
  });
  assert.match(meshWet, expectedBinding);
  assert.match(meshWet, /foliage_apply_ground_cover_weather\(/);

  const impWet = octahedralImpostorShadeWgsl({
    vsmFilter: "stable-pcf",
    temporal: true,
    physicalSun: true,
    hasLights: true,
    surfaceWeather: true
  });
  assert.match(impWet, expectedBinding);
  assert.match(impWet, /foliage_apply_impostor_weather\(/);
});
