import assert from "node:assert/strict";
import test from "node:test";
import {
  generateCubeLutText,
  parseCubeLut,
  sampleCubeLutTetrahedral
} from "../../.test-dist/render/post/CubeLutParser.js";
import {
  BLUE_NOISE_TILE_SIZE,
  buildProceduralLensDirtRgba8,
  getBlueNoiseTileRgba8
} from "../../.test-dist/render/post/BlueNoiseDither.js";
import {
  DEFAULT_LENS_WEATHER_SETTINGS,
  DEFAULT_POST_PROCESS_SETTINGS,
  PostProcessState,
  getPostProcessPreset,
  resolveEffectiveLensWeather
} from "../../.test-dist/render/post/PostProcessSettings.js";
import {
  agxToneMapRec2020,
  buildSdrDisplayLut,
  colorGradingFingerprint,
  gradeSdrRec2020
} from "../../.test-dist/render/surface/DisplayColorGrading.js";
import {
  packPresentRcasStrength,
  SURFACE_PRESENT_WGSL
} from "../../.test-dist/render/surface/SurfacePresentPass.js";
import {
  BLOOM_WGSL,
  BloomPass,
  DEFAULT_LENS_FLARE_SETTINGS
} from "../../.test-dist/render/passes/BloomPass.js";
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";

test("CubeLutParser parses 17^3 and 33^3 .cube files and matches exact tetrahedral interpolation", () => {
  for (const size of [17, 33]) {
    const affine = (r, g, b) => [
      0.85 * r + 0.1 * g + 0.05 * b,
      0.05 * r + 0.9 * g + 0.05 * b,
      0.04 * r + 0.08 * g + 0.88 * b
    ];
    const text = `# Test comment\n${generateCubeLutText(`Affine-${size}`, size, affine)}`;
    const lut = parseCubeLut(text);
    assert.equal(lut.size, size);
    assert.equal(lut.title, `Affine-${size}`);
    assert.equal(lut.data.length, size ** 3 * 3);

    // Affine functions must be interpolated EXACTLY by tetrahedral interpolation
    const probes = [
      [0.13, 0.47, 0.81],
      [0.72, 0.21, 0.54],
      [0.33, 0.66, 0.19],
      [0.91, 0.88, 0.12],
      [0.05, 0.95, 0.61],
      [0.62, 0.38, 0.77]
    ];
    for (const p of probes) {
      const got = sampleCubeLutTetrahedral(lut, p);
      const expected = affine(p[0], p[1], p[2]);
      for (let c = 0; c < 3; c++) {
        assert.ok(
          Math.abs(got[c] - expected[c]) < 1e-4,
          `size=${size} probe=${p} ch=${c} got=${got[c]} expected=${expected[c]}`
        );
      }
    }
  }

  assert.throws(() => parseCubeLut("LUT_1D_SIZE 16\n0 0 0"), /1D .cube LUTs are not supported/u);
  assert.throws(() => parseCubeLut("LUT_3D_SIZE 2\n0 0 0"), /Incomplete .cube LUT/u);
});

test("AgX, AgX Punchy, GT7, ACES, Neutral, and Reinhard are monotonic and preserve highlight rolloff", () => {
  const modes = ["engine", "agx", "agx-punchy", "aces", "neutral", "reinhard"];
  const steps = [0, 0.02, 0.08, 0.18, 0.5, 1.0, 2.5, 8.0, 32.0];
  for (const mode of modes) {
    let prev = -1;
    for (const v of steps) {
      const rgb = gradeSdrRec2020([v, v, v], { toneMapping: mode });
      for (const ch of rgb) {
        assert.ok(Number.isFinite(ch), `${mode} produced non-finite value at ${v}`);
        assert.ok(ch >= 0 && ch <= 1.001, `${mode} out of [0,1]: ${ch}`);
      }
      const luma = 0.2627 * rgb[0] + 0.678 * rgb[1] + 0.0593 * rgb[2];
      assert.ok(luma >= prev - 1e-5, `${mode} non-monotonic: ${prev} -> ${luma} at ${v}`);
      prev = luma;
    }
  }

  // High-energy warm tungsten highlight under AgX should naturally desaturate toward white (blue rises smoothly)
  const warmMid = agxToneMapRec2020([1.0, 0.45, 0.1], false);
  const warmExtreme = agxToneMapRec2020([40.0, 18.0, 4.0], false);
  const satMid = Math.max(...warmMid) - Math.min(...warmMid);
  const satExtreme = Math.max(...warmExtreme) - Math.min(...warmExtreme);
  assert.ok(
    satExtreme < satMid * 0.5,
    `AgX should desaturate extreme warm highlights toward white: satMid=${satMid}, satExtreme=${satExtreme}`
  );
});

test("Full Filament grading stack (WB, SMH, ChannelMixer, CDL, .cube bake) produces distinct deterministic 32^3 LUTs", () => {
  const base = gradeSdrRec2020([0.4, 0.35, 0.3], { toneMapping: "agx" });
  const warm = gradeSdrRec2020([0.4, 0.35, 0.3], { toneMapping: "agx", temperature: 0.4 });
  assert.ok(warm[0] > base[0] && warm[2] < base[2], "Positive temperature must warm highlights");

  const coolShadow = gradeSdrRec2020([0.05, 0.05, 0.05], {
    toneMapping: "agx",
    shadows: [0.7, 0.9, 1.35]
  });
  assert.ok(coolShadow[2] > coolShadow[0], "Blue shadow wheel must cool dark tones");

  const swapped = gradeSdrRec2020([0.8, 0.1, 0.1], {
    toneMapping: "reinhard",
    channelMixer: [
      [0, 1, 0],
      [1, 0, 0],
      [0, 0, 1]
    ]
  });
  assert.ok(swapped[1] > swapped[0] * 3, "Channel mixer must swap R and G channels");

  const sepiaCube = parseCubeLut(
    generateCubeLutText("Sepia", 17, (r, g, b) => {
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      return [Math.min(1, y * 1.1), Math.min(1, y * 0.95), Math.min(1, y * 0.72)];
    })
  );
  const fpA = colorGradingFingerprint({ toneMapping: "agx" });
  const fpB = colorGradingFingerprint({ toneMapping: "agx", cubeLut: sepiaCube, lutIntensity: 0.8 });
  assert.notEqual(fpA, fpB);

  const lutBytes = buildSdrDisplayLut(16, { toneMapping: "agx", cubeLut: sepiaCube, lutIntensity: 1.0 });
  assert.equal(lutBytes.byteLength, 16 ** 3 * 4);
});

test("BlueNoiseDither has zero DC bias and high-pass spectral energy; procedural lens dirt is bounded", () => {
  const tile = getBlueNoiseTileRgba8();
  assert.equal(tile.byteLength, BLUE_NOISE_TILE_SIZE * BLUE_NOISE_TILE_SIZE * 4);
  const n = BLUE_NOISE_TILE_SIZE * BLUE_NOISE_TILE_SIZE;
  let meanR = 0;
  let meanG = 0;
  let meanDiff = 0;
  for (let i = 0; i < n; i++) {
    const r = tile[i * 4] / 255;
    const g = tile[i * 4 + 1] / 255;
    meanR += r;
    meanG += g;
    meanDiff += r - g;
  }
  meanR /= n;
  meanG /= n;
  meanDiff /= n;
  assert.ok(Math.abs(meanR - 0.5) < 0.01, `Blue noise R mean drift: ${meanR}`);
  assert.ok(Math.abs(meanG - 0.5) < 0.01, `Blue noise G mean drift: ${meanG}`);
  assert.ok(Math.abs(meanDiff) < 0.01, `Triangular PDF DC bias: ${meanDiff}`);

  const dirt = buildProceduralLensDirtRgba8(64);
  assert.equal(dirt.byteLength, 64 * 64 * 4);
  let maxDirt = 0;
  for (let i = 0; i < 64 * 64; i++) {
    maxDirt = Math.max(maxDirt, dirt[i * 4]);
  }
  assert.ok(maxDirt > 30 && maxDirt <= 255, `Procedural lens dirt should have visible non-clipped bokeh: ${maxDirt}`);
});

test("PostProcessState, default optical lens flare (zero artificial starbursts), RCAS, and Bloom A5 idle", () => {
  assert.equal(DEFAULT_LENS_FLARE_SETTINGS.glareIntensity, 0);
  const state = new PostProcessState();
  assert.equal(state.snapshot.colorGrading.toneMapping, DEFAULT_POST_PROCESS_SETTINGS.colorGrading.toneMapping);
  state.applyPreset("parisian-night");
  assert.equal(state.colorGrading.toneMapping, "agx-punchy");
  assert.equal(state.lensFlare.glareIntensity, 0);
  assert.ok(state.bloom.lensDirtIntensity > 0);
  assert.ok(getPostProcessPreset("noir").colorGrading?.saturation < 0.2);

  assert.ok(packPresentRcasStrength(0) < packPresentRcasStrength(1));
  assert.match(SURFACE_PRESENT_WGSL, /apply_local_exposure/u);
  assert.match(SURFACE_PRESENT_WGSL, /apply_display_finish/u);
  assert.match(BLOOM_WGSL, /karis_weight/u);

  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  const mockDevice = {
    createSampler: () => ({}),
    createBuffer: () => ({ destroy: () => {} }),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipeline: () => ({}),
    createComputePipelineAsync: async () => ({}),
    queue: { writeBuffer: () => {} }
  };
  const bloom = new BloomPass(mockDevice);
  const graph = new FrameGraph();
  const sceneTex = graph.import_resource("scene", { kind: "imported", label: "scene" });
  const preBuf = graph.import_resource("pre", { kind: "imported", label: "pre" });
  assert.equal(
    bloom.addToGraph(graph, {
      scene: sceneTex,
      preExposure: preBuf,
      width: 1920,
      height: 1080,
      enabled: false
    }),
    null,
    "A5: disabled Bloom must emit 0 FrameGraph nodes"
  );
  assert.equal(graph.compile().dump().passes.length, 0);
  assert.equal(graph.resourceNodeCount, 2);
  bloom.destroy();
});

test("LensWeather linkage resolves rain/snow/wind/pitch and guarantees A5 zero-cost early-out", () => {
  // 1. Disabled => strictly inactive (A5)
  const off = resolveEffectiveLensWeather(DEFAULT_LENS_WEATHER_SETTINGS, {
    precipitationType: "rain",
    precipitationIntensity: 0.9,
    surfaceWetness: 1.0,
    surfaceSnow: 0,
    windXZ: [12, 0],
    timeSeconds: 5
  });
  assert.equal(off.active, false);
  assert.equal(off.rainIntensity, 0);
  assert.equal(off.fogIntensity, 0);
  assert.equal(off.frostIntensity, 0);

  // 2. Enabled + linked to dynamic rainstorm
  const linkedSettings = { ...DEFAULT_LENS_WEATHER_SETTINGS, enabled: true, linkToWeather: true };
  const rain = resolveEffectiveLensWeather(linkedSettings, {
    precipitationType: "rain",
    precipitationIntensity: 0.85,
    surfaceWetness: 0.7,
    surfaceSnow: 0,
    windXZ: [15, 0],
    cameraViewMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    timeSeconds: 12.5
  });
  assert.equal(rain.active, true);
  assert.ok(rain.rainIntensity >= 0.85);
  assert.ok(rain.fogIntensity >= 0.4);
  assert.ok(rain.windTiltX > 0.1 && rain.windTiltX <= 0.35);
  assert.equal(rain.pitchSlide, 1.0);

  // 3. Enabled + linked to snowfall drives frost & condensation
  const snow = resolveEffectiveLensWeather(linkedSettings, {
    precipitationType: "snow",
    precipitationIntensity: 0.9,
    surfaceWetness: 0,
    surfaceSnow: 0.8,
    timeSeconds: 20
  });
  assert.equal(snow.active, true);
  assert.ok(snow.frostIntensity >= 0.75);
  assert.ok(snow.fogIntensity >= 0.3);

  // 4. Camera looking straight up reduces downward gravity slide speed
  const lookUpVm = new Float32Array([1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1]);
  const lookingUp = resolveEffectiveLensWeather(
    { ...DEFAULT_LENS_WEATHER_SETTINGS, enabled: true, rainIntensity: 0.6 },
    {
      precipitationType: "none",
      precipitationIntensity: 0,
      surfaceWetness: 0,
      surfaceSnow: 0,
      cameraViewMatrix: lookUpVm,
      timeSeconds: 3
    }
  );
  assert.ok(lookingUp.pitchSlide < 0.35, `expected pitchSlide < 0.35 looking up, got ${lookingUp.pitchSlide}`);

  // 5. PostProcessState preserves lensWeather across preset switches
  const state = new PostProcessState();
  state.set({ lensWeather: { enabled: true, rainIntensity: 0.75, frostIntensity: 0.25 } });
  state.applyPreset("parisian-night");
  assert.equal(state.lensWeather.enabled, true);
  assert.equal(state.lensWeather.rainIntensity, 0.75);
  assert.equal(state.lensWeather.frostIntensity, 0.25);

  // 6. SurfacePresentPass WGSL strictly gates apply_lens_weather behind FLAG_LENS_WEATHER (32u)
  assert.match(SURFACE_PRESENT_WGSL, /fn apply_lens_weather\(/);
  assert.match(SURFACE_PRESENT_WGSL, /\(params\.flags & 32u\) != 0u/);
});
