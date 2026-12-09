import assert from "node:assert/strict";
import test from "node:test";
import {
  referenceRadiometryHistogram,
  referenceRadiometryAdaptation,
} from "../../.test-dist/render/temporal/GpuRadiometryOracle.js";
import {
  buildHdrDisplayLut,
  buildSdrDisplayLut,
  gradeHdrP3,
  gradeSdrRec2020,
  gt7SdrRec2020,
  linearToLogC,
  logCToLinear,
} from "../../.test-dist/render/surface/DisplayColorGrading.js";

test("HDR meter sees the same scene luminance under different GPU P values", () => {
  const pixels = new Float32Array(4 * 4 * 4);
  for (let p = 0; p < pixels.length; p += 4) {
    pixels[p] = 0.8;
    pixels[p + 1] = 0.4;
    pixels[p + 2] = 0.2;
    pixels[p + 3] = 1;
  }
  const first = referenceRadiometryHistogram(pixels, 4, 4, 1);
  const scaled = pixels.map((x, i) => (i % 4 === 3 ? x : x * 2));
  const second = referenceRadiometryHistogram(scaled, 4, 4, 2);
  assert.deepEqual(first.bins, second.bins);
  assert.equal(first.nonBlackPixels, 4);
  assert.equal(
    first.bins.reduce((a, b) => a + b, 0),
    4,
  );
});

test("HDR black bin is ignored and adaptation remains finite", () => {
  const black = referenceRadiometryHistogram(new Float32Array(16), 2, 2, 1);
  assert.equal(black.bins[0], 1);
  assert.equal(black.nonBlackPixels, 0);
  const bootstrap = referenceRadiometryAdaptation(black, 0, 1 / 60, false);
  assert.ok(Math.abs(bootstrap.luminance - 0.18) < 1e-6);
  assert.ok(Math.abs(bootstrap.exposure - 1) < 1e-6);
  const lit = new Float32Array([1, 1, 1, 1]);
  const histogram = referenceRadiometryHistogram(lit, 1, 1, 1);
  const short = referenceRadiometryAdaptation(histogram, 0.18, 1 / 120, true);
  const long = referenceRadiometryAdaptation(histogram, 0.18, 1 / 15, true);
  assert.ok(long.luminance > short.luminance);
  assert.ok(short.exposure > 0 && Number.isFinite(short.exposure));
});

test("Filament LogC grid, neutral grade and GT7 SDR target stay ordered", () => {
  for (const value of [0, 0.18, 1, 4, 16]) {
    assert.ok(Math.abs(logCToLinear(linearToLogC(value)) - value) < 1e-5);
  }
  const midGray = gt7SdrRec2020([0.18, 0.18, 0.18]);
  const srgbMid = (1.055 * midGray[0] ** (1 / 2.4) - 0.055) * 255;
  assert.ok(srgbMid >= 115 && srgbMid <= 120, `expected GT7 middle gray 0.18 in [115,120]/255, got ${srgbMid.toFixed(2)}`);
  const gray = gt7SdrRec2020([1, 1, 1]);
  assert.ok(gray[0] > 0.65 && gray[0] < 0.78, `expected GT7 diffuse white 1.0 near 0.70, got ${gray[0]}`);
  assert.ok(gray.every((channel) => channel > 0 && channel < 1));
  const bright = gt7SdrRec2020([2, 2, 2]);
  const white = gt7SdrRec2020([4, 4, 4]);
  assert.ok(bright[0] > gray[0] && bright[0] < 0.94, `expected GT7 2.0 to retain highlight headroom, got ${bright[0]}`);
  assert.ok(white[0] > bright[0] && white[0] < 0.99, `expected GT7 4.0 to roll off smoothly without flat clipping, got ${white[0]}`);
  assert.ok(white.every((channel) => channel <= 1));
  const warm = gradeSdrRec2020([0.4, 0.3, 0.2], { temperature: 0.15 });
  const neutral = gradeSdrRec2020([0.4, 0.3, 0.2]);
  assert.notDeepEqual(warm, neutral);
  const lut = buildSdrDisplayLut(32);
  assert.equal(lut.byteLength, 32 ** 3 * 4);
  assert.equal(lut[3], 255);
});

test("GT7 grade covers skin, clipping and extended HDR paper white", () => {
  const skin = gradeSdrRec2020([0.7, 0.36, 0.2]);
  assert.ok(skin[0] > skin[1] && skin[1] > skin[2]);
  assert.ok(skin.every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 1));
  assert.deepEqual(gradeSdrRec2020([-2, 0, 0]), [0, 0, 0]);
  const clipped = gradeSdrRec2020([32, 16, 8]);
  assert.ok(clipped.every((channel) => channel <= 1));
  const hdrGray = gradeHdrP3([1, 1, 1]);
  assert.ok(hdrGray.every((channel) => Math.abs(channel - 1.0) < 0.05));
  const hdrMidHi = gradeHdrP3([8, 8, 8]);
  const hdrWhite = gradeHdrP3([16, 16, 16]);
  assert.ok(hdrWhite.every((channel) => channel > 3.5 && channel <= 4.002));
  assert.ok(hdrWhite[0] > hdrMidHi[0], "expected HDR highlights to roll off monotonically without hard clipping");
  const hdrLut = buildHdrDisplayLut(32);
  assert.equal(hdrLut.byteLength, 32 ** 3 * 8);
  assert.equal(hdrLut[3], 0x3c00);
  assert.ok(hdrLut[hdrLut.length - 4] > 0x3c00); // Extended output is not clipped to SDR white.
  assert.notDeepEqual(buildHdrDisplayLut(2, { temperature: 0.15 }), buildHdrDisplayLut(2));
});

test("Exposure policy rejects malformed ranges before GPU allocation", async () => {
  const { resolveExposureSettings } = await import("../../.test-dist/render/temporal/ExposureSettings.js");
  for (const values of [
    { minLogLuminance: 16 },
    { lowPercentile: 0.98 },
    { speedUp: NaN },
    { highlightHeadroom: -1 },
    { highPercentile: 1 },
    { maxLogLuminance: 24 },
    { keyValue: 1e-8 },
  ]) {
    assert.throws(() => resolveExposureSettings(values), /invalid/);
  }
  assert.equal(Object.isFrozen(resolveExposureSettings()), true);
  const { validateRendererConfig } = await import("../../.test-dist/render/RendererConfig.js");
  assert.throws(() => validateRendererConfig({ fixedExposure: 1e-8 }), /fixedExposure/);
});

test("Exposure owner publishes roles on submit, preserves abort and resets explicitly", async () => {
  await import("../webgpu-test-globals.mjs");
  globalThis.GPUBufferUsage = { STORAGE: 128, UNIFORM: 64, COPY_DST: 8, COPY_SRC: 4 };
  const { GpuRadiometryPass } = await import("../../.test-dist/render/temporal/GpuRadiometryPass.js");
  const writes = [];
  const device = {
    limits: {
      maxStorageBuffersPerShaderStage: 3,
      maxComputeInvocationsPerWorkgroup: 256,
      maxComputeWorkgroupSizeX: 256,
      maxComputeWorkgroupSizeY: 256,
      maxComputeWorkgroupStorageSize: 16384,
    },
    queue: { writeBuffer: (buffer) => writes.push(buffer) },
    createBindGroupLayout: () => ({}),
    createShaderModule: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipeline: () => ({}),
    createBuffer: (d) => ({ getMappedRange: () => new ArrayBuffer(d.size), unmap() {}, destroy() {} }),
  };
  const owner = new GpuRadiometryPass(device);
  const first = owner.readBuffer(),
    second = owner.writeBuffer();
  owner.prepareFrame();
  owner.abort();
  assert.equal(owner.readBuffer(), first);
  owner.prepareFrame();
  owner.commit(Promise.resolve());
  assert.equal(owner.readBuffer(), second);
  const count = writes.length;
  owner.prepareFrame();
  owner.abort();
  assert.equal(writes.length, count, "ordinary frame/abort must not seed exposure");
  assert.equal(owner.readBuffer(), second);
  owner.prepareFrame();
  assert.throws(() => owner.resetExposure(), /prepared/);
  owner.abort();
  owner.resetExposure();
  owner.prepareFrame();
  assert.equal(writes.length, count + 1);
  owner.abort();
  owner.destroy();
  owner.destroy();
  assert.throws(() => owner.prepareFrame(), /unavailable/);
  const fixed = new GpuRadiometryPass(device, false, 2);
  const fixedRead = fixed.readBuffer();
  fixed.prepareFrame();
  fixed.commit(Promise.resolve());
  assert.equal(fixed.readBuffer(), fixedRead);
  fixed.destroy();

  // Runtime policy: validated patch, frame snapshot, 96-byte uniform layout.
  const live = new GpuRadiometryPass(device);
  live.prepareFrame();
  const before = new Float32Array(live.frameSettings(8, 8));
  live.setSettings({ minAdaptedLogLuminance: -9, compensationCurve: [[-10, -1], [-5, 0]] });
  assert.equal(new Float32Array(live.frameSettings(8, 8))[13], before[13], "frame in flight keeps its snapshot");
  live.abort();
  live.prepareFrame();
  const settings = new Float32Array(live.frameSettings(8, 8));
  assert.equal(settings.byteLength, 112);
  assert.deepEqual([settings[13], settings[14]], [-9, 16], "limits after the histogram words");
  assert.equal(new Uint32Array(settings.buffer)[15], 2);
  assert.deepEqual([...settings.subarray(16, 20)], [-10, -1, -5, 0]);
  live.abort();
  assert.throws(() => live.setSettings({ compensationCurve: [[0, 0], [0, 1]] }), /invalid/);
  assert.equal(live.settings.minAdaptedLogLuminance, -9, "rejected patch leaves the policy unchanged");

  // Runtime auto <-> fixed exposure hot-switching without buffer reallocation.
  const writesBeforeSwitch = writes.length;
  assert.equal(live.autoExposure, true);
  live.setAutoExposure(false, 2.5);
  assert.equal(live.autoExposure, false);
  assert.equal(live.fixedExposure, 2.5);
  assert.equal(writes.length, writesBeforeSwitch + 2, "switching to fixed seeds both ping-pong slots");
  const fixedSlot = live.readBuffer();
  live.prepareFrame();
  live.commit(Promise.resolve());
  assert.equal(live.readBuffer(), fixedSlot, "fixed mode keeps read slot constant");
  live.setFixedExposure(4.0);
  assert.equal(live.fixedExposure, 4.0);
  live.setAutoExposure(true);
  assert.equal(live.autoExposure, true);
  live.prepareFrame();
  assert.throws(() => live.setAutoExposure(false), /prepared/);
  live.commit(Promise.resolve());
  assert.notEqual(live.readBuffer(), fixedSlot, "re-enabling auto exposure resumes ping-pong swap");
  live.destroy();
});

test("Exposure limits are independent of the histogram and the curve is continuous", async () => {
  const { resolveExposureSettings, exposureCompensationEv } = await import(
    "../../.test-dist/render/temporal/ExposureSettings.js"
  );
  const { referenceRadiometryAdaptation } = await import("../../.test-dist/render/temporal/GpuRadiometryOracle.js");
  const defaults = resolveExposureSettings();
  assert.deepEqual([defaults.minAdaptedLogLuminance, defaults.maxAdaptedLogLuminance], [-12, 16]);
  assert.equal(resolveExposureSettings({ minLogLuminance: -10 }).minAdaptedLogLuminance, -10, "limits follow a narrower histogram");
  const patched = resolveExposureSettings({ keyValue: 0.2 }, resolveExposureSettings({ minAdaptedLogLuminance: -8 }));
  assert.equal(patched.minAdaptedLogLuminance, -8, "runtime patch keeps the base policy");
  for (const values of [
    { minAdaptedLogLuminance: 0, maxAdaptedLogLuminance: -1 },
    { compensationCurve: [[0, 9]] },
    { compensationCurve: [[1, 0], [0, 0]] },
    { compensationCurve: [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0]] },
    { compensationCurve: [[0, NaN]] },
  ]) {
    assert.throws(() => resolveExposureSettings(values), /invalid/);
  }
  const curve = [[-10, -1], [-5, 0]];
  assert.equal(exposureCompensationEv([], 3), 0);
  assert.equal(exposureCompensationEv(curve, -12), -1, "flat below the first point");
  assert.equal(exposureCompensationEv(curve, -7.5), -0.5);
  assert.equal(exposureCompensationEv(curve, 0), 0, "flat above the last point");
  // Dark scene: the meter sees log -11 (inside the histogram) but the target stops at the limit.
  const bins = new Uint32Array(1024);
  const bin = 1 + Math.floor(((-11 + 12) / 28) * 1023);
  bins[bin] = 100;
  const histogram = { bins, nonBlackPixels: 100 };
  const limited = referenceRadiometryAdaptation(histogram, 0, 1 / 60, false, { minAdaptedLogLuminance: -9 });
  assert.equal(limited.targetLogLuminance, -9);
  assert.ok(Math.log2(limited.meteredLuminance) < -10.9, "meter keeps the full range");
  const compensated = referenceRadiometryAdaptation(histogram, 0, 1 / 60, false, {
    minAdaptedLogLuminance: -9,
    compensationCurve: curve,
  });
  assert.ok(Math.abs(Math.log2(compensated.exposure / limited.exposure) - exposureCompensationEv(curve, -9)) < 1e-9);
});

test("Highlight band follows the sunlit area continuously; centre weight favours the centre", async () => {
  const { resolveExposureSettings, exposureSampleWeight } = await import(
    "../../.test-dist/render/temporal/ExposureSettings.js"
  );
  const { referenceRadiometryAdaptation, referenceRadiometryHistogram } = await import(
    "../../.test-dist/render/temporal/GpuRadiometryOracle.js"
  );
  for (const values of [{ meteringCenterWeight: -0.1 }, { meteringCenterWeight: 1.5 }, { highlightBand: 0.3 }]) {
    assert.throws(() => resolveExposureSettings(values), /invalid/);
  }
  // Bimodal shade (log -11) / sun (log -3) image; the sunlit share sweeps 0.5%..5%.
  const binOf = (log) => 1 + Math.floor(((log + 12) / 28) * 1023);
  const target = (sun, options) => {
    const bins = new Uint32Array(1024);
    bins[binOf(-11)] = 10000 - sun;
    bins[binOf(-3)] = sun;
    return referenceRadiometryAdaptation({ bins, nonBlackPixels: 10000 }, 0, 1 / 60, false, options)
      .targetLogLuminance;
  };
  const maxStep = (options) => {
    let step = 0;
    for (let sun = 50; sun < 500; sun += 10) step = Math.max(step, Math.abs(target(sun + 10, options) - target(sun, options)));
    return step;
  };
  assert.ok(maxStep({ highlightBand: 0 }) > 3, "single highlight sample jumps when the sunlit area crosses 2%");
  assert.ok(maxStep({ highlightBand: 0.03 }) < 0.5, "band mean moves with the sunlit area");
  assert.equal(target(600, { highlightBand: 0.03 }), target(600, { highlightBand: 0 }), "a fully sunlit band equals the single sample");
  // Centre weight: 1 everywhere when off; the centre outweighs the corner when on.
  assert.equal(exposureSampleWeight(0, 0, 1920, 1080, 0), 1);
  assert.equal(exposureSampleWeight(960, 540, 1920, 1080, 0.5), 16);
  assert.ok(exposureSampleWeight(0, 0, 1920, 1080, 0.5) <= 9);
  // A bright border column moves a centre-weighted meter less than a uniform one.
  const width = 32, height = 18, rgba = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const v = x < 3 ? 8 : 0.01;
      rgba.set([v, v, v, 1], (y * width + x) * 4);
    }
  const meter = (meteringCenterWeight) =>
    Math.log2(
      referenceRadiometryAdaptation(
        referenceRadiometryHistogram(rgba, width, height, 1, { meteringCenterWeight }),
        0, 1 / 60, false, { meteringCenterWeight }
      ).meteredLuminance
    );
  assert.ok(meter(1) < meter(0) - 1, "a bright border weighs less in a centre-weighted meter");
});
