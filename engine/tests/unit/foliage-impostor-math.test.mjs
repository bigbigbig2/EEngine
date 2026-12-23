import test from "node:test";
import assert from "node:assert/strict";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 };
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };

const {
  octaHemiEncodeCpu,
  octaHemiDecodeCpu,
  computeImpostorFrameBasisCpu,
  computeImpostorTriangleCpu,
  decideImpostorTrackCpu,
  effectiveImpostorCutoffCpu,
  measureImpostorCellCoverageCpu,
  downsampleImpostorCellAlphaCpu,
  calibrateImpostorCellMipCpu,
  evaluateImpostorCanopyTransmissionCpu,
  IMPOSTOR_MIP_WGSL,
  IMPOSTOR_VISIBILITY_RASTER_WGSL,
  IMPOSTOR_VSM_SHADOW_RASTER_WGSL,
  IMPOSTOR_CELL_COVERAGE_TARGET_WGSL,
  IMPOSTOR_CELL_COVERAGE_CALIBRATE_WGSL,
  octahedralImpostorShadeWgsl,
  IMPOSTOR_VIEW_UNIFORM_BYTES,
  IMPOSTOR_META_STRIDE
} = await import("../../.test-dist/shaders/foliage/octahedral_impostor.js");
const { Scene } = await import("../../.test-dist/scene/Scene.js");
const { Mesh } = await import("../../.test-dist/scene/Mesh.js");
const { BoxGeometry } = await import("../../.test-dist/geometry/BoxGeometry.js");
const { OctahedralImpostorAtlas } = await import("../../.test-dist/render/foliage/OctahedralImpostorAtlas.js");
const { ResourceAccounting } = await import("../../.test-dist/gpu/ResourceAccounting.js");

test("M2 hemi-octahedral encode <-> decode round-trip accuracy <= 1e-5 across upper hemisphere", () => {
  let maxErr = 0;
  for (let iy = 1; iy <= 20; iy++) {
    const elev = (iy / 20) * (Math.PI * 0.499);
    const y = Math.sin(elev);
    const r = Math.cos(elev);
    for (let ix = 0; ix < 32; ix++) {
      const az = (ix / 32) * Math.PI * 2;
      const dx = Math.cos(az) * r;
      const dz = Math.sin(az) * r;
      const [u, v] = octaHemiEncodeCpu(dx, y, dz);
      assert.ok(u >= 0 && u <= 1 && v >= 0 && v <= 1, "encoded UV must stay in [0, 1]^2");
      const [rx, ry, rz] = octaHemiDecodeCpu(u, v);
      const err = Math.hypot(rx - dx, ry - y, rz - dz);
      if (err > maxErr) maxErr = err;
    }
  }
  assert.ok(maxErr <= 1e-5, `round-trip error ${maxErr} exceeded 1e-5`);

  // Exact zenith pole
  const [uz, vz] = octaHemiEncodeCpu(0, 1, 0);
  const [zx, zy, zz] = octaHemiDecodeCpu(uz, vz);
  assert.ok(Math.hypot(zx, zy - 1, zz) <= 1e-5);
});

test("M2 impostor frame basis is orthonormal and right-handed including zenith pole", () => {
  const dirs = [
    [0, 1, 0],
    [0, 0.9999, 0.014],
    [1, 0.2, 0],
    [-0.5, 0.5, 0.707],
    [0, 0.01, -1]
  ];
  for (const [dx, dy, dz] of dirs) {
    const b = computeImpostorFrameBasisCpu(dx, dy, dz);
    const lenR = Math.hypot(...b.right);
    const lenU = Math.hypot(...b.up);
    const lenD = Math.hypot(...b.dir);
    assert.ok(Math.abs(lenR - 1) < 1e-6);
    assert.ok(Math.abs(lenU - 1) < 1e-6);
    assert.ok(Math.abs(lenD - 1) < 1e-6);
    const dotRU = b.right[0] * b.up[0] + b.right[1] * b.up[1] + b.right[2] * b.up[2];
    const dotRD = b.right[0] * b.dir[0] + b.right[1] * b.dir[1] + b.right[2] * b.dir[2];
    const dotUD = b.up[0] * b.dir[0] + b.up[1] * b.dir[1] + b.up[2] * b.dir[2];
    assert.ok(Math.abs(dotRU) < 1e-6 && Math.abs(dotRD) < 1e-6 && Math.abs(dotUD) < 1e-6);
    // cross(right, up) == dir (right-handed)
    const cx = b.right[1] * b.up[2] - b.right[2] * b.up[1];
    const cy = b.right[2] * b.up[0] - b.right[0] * b.up[2];
    const cz = b.right[0] * b.up[1] - b.right[1] * b.up[0];
    assert.ok(Math.hypot(cx - b.dir[0], cy - b.dir[1], cz - b.dir[2]) < 1e-5);
  }
});

test("M2 3-frame barycentric triangle weights are non-negative, sum to 1.0, and stay in grid bounds", () => {
  for (const gridSize of [4, 8, 12]) {
    for (let i = 0; i < 64; i++) {
      const az = i * 0.37;
      const el = ((i % 9) / 8) * (Math.PI * 0.49);
      const tri = computeImpostorTriangleCpu(
        Math.cos(az) * Math.cos(el),
        Math.sin(el),
        Math.sin(az) * Math.cos(el),
        gridSize
      );
      const sum = tri.weights[0] + tri.weights[1] + tri.weights[2];
      assert.ok(Math.abs(sum - 1.0) < 1e-6, `weights sum ${sum} != 1.0`);
      for (const w of tri.weights) {
        assert.ok(w >= -1e-7 && w <= 1 + 1e-7);
      }
      for (const f of [tri.f0, tri.f1, tri.f2]) {
        assert.ok(Number.isInteger(f[0]) && f[0] >= 0 && f[0] < gridSize);
        assert.ok(Number.isInteger(f[1]) && f[1] >= 0 && f[1] < gridSize);
      }
    }
  }
  assert.throws(() => computeImpostorTriangleCpu(0, 1, 0, 1), RangeError);
});

test("M2 stateful hysteresis decision eliminates oscillation across +/-15% jitter band", () => {
  const threshold = 48;
  const hyst = 0.15; // low = 40.8, high = 55.2

  // Disabled threshold -> never impostor
  assert.equal(decideImpostorTrackCpu(10, 0, hyst, false), false);
  assert.equal(decideImpostorTrackCpu(10, 0, hyst, true), false);

  // Start on VG track: stays VG inside deadband [40.8, 55.2]
  assert.equal(decideImpostorTrackCpu(60, threshold, hyst, false), false);
  assert.equal(decideImpostorTrackCpu(48, threshold, hyst, false), false);
  assert.equal(decideImpostorTrackCpu(42, threshold, hyst, false), false);
  // Crosses below low -> enters impostor track
  assert.equal(decideImpostorTrackCpu(40, threshold, hyst, false), true);

  // Now on Impostor track: jitters around 48 px (+/-10%) -> 0 oscillation!
  let state = true;
  let flips = 0;
  for (let i = 0; i < 40; i++) {
    const px = 48 + Math.sin(i * 0.9) * 4.8; // [43.2, 52.8] strictly inside [40.8, 55.2]
    const next = decideImpostorTrackCpu(px, threshold, hyst, state);
    if (next !== state) flips++;
    state = next;
  }
  assert.equal(flips, 0);
  assert.equal(state, true);

  // Crosses above high -> returns to VG track
  assert.equal(decideImpostorTrackCpu(56, threshold, hyst, true), false);
});

test("M2 Scene & Mesh impostor API validation and ABI constants", () => {
  assert.equal(IMPOSTOR_VIEW_UNIFORM_BYTES, 432);
  assert.equal(IMPOSTOR_META_STRIDE, 64);

  const scene = new Scene();
  assert.equal(scene.impostorSwitchPixels, 48);
  assert.equal(scene.impostorHysteresis, 0.15);
  scene.impostorSwitchPixels = 64;
  assert.equal(scene.impostorSwitchPixels, 64);
  scene.impostorSwitchPixels = 0;
  assert.equal(scene.impostorSwitchPixels, 0);
  assert.throws(() => {
    scene.impostorSwitchPixels = -1;
  }, RangeError);
  assert.throws(() => {
    scene.impostorHysteresis = 0.5;
  }, RangeError);
  assert.throws(() => {
    scene.impostorHysteresis = -0.1;
  }, RangeError);

  const geo = new BoxGeometry(1, 1, 1);
  const mesh = new Mesh(geo);
  let notified = 0;
  mesh.onShadowSemanticsChanged.add(() => notified++);
  const dummyHandle = Object.freeze({
    layerIndex: 0,
    gridSize: 8,
    cellSize: 128,
    mipCount: 7,
    center: [0, 0, 0],
    radius: 1,
    alphaCutoff: 0.45,
    subsurfaceColor: [1, 1, 1],
    subsurfaceWeight: 0.5,
    subsurfacePower: 12,
    subsurfaceThickness: 0.35,
    depthScale: 1
  });
  mesh.impostor = dummyHandle;
  assert.equal(notified, 1);
  mesh.impostor = dummyHandle;
  assert.equal(notified, 1); // idempotent
  mesh.impostor = undefined;
  assert.equal(notified, 2);

  // Atlas lazy allocation = 0 bytes before first layer & rejects invalid grid/cell
  const fakeDevice = {
    limits: { maxTextureDimension2D: 8192, maxTextureArrayLayers: 256 }
  };
  const atlas = new OctahedralImpostorAtlas(fakeDevice, new ResourceAccounting());
  assert.equal(atlas.hasLayers, false);
  assert.equal(atlas.allocatedBytes, 0);
  assert.equal(atlas.bindings, null);
  assert.throws(() => atlas.ensureLayerCapacity(1, 1, 128), RangeError);
  assert.throws(() => atlas.ensureLayerCapacity(1, 8, 96), RangeError); // non-POT cellSize
  atlas.destroy();
});

test("R1.08 single-leaf 1/0/0/0 survives mip 1..2 without vanishing or bloating", () => {
  const cell0 = 32;
  const mip0 = new Float32Array(cell0 * cell0);
  // Isolated 1/0/0/0 single leaf pixels placed inside distinct 2x2 parent blocks
  const coords = [
    [6, 6],
    [14, 10],
    [22, 18],
    [10, 24]
  ];
  for (const [x, y] of coords) {
    mip0[y * cell0 + x] = 1.0;
  }
  const cutoff = 0.45;
  const target = measureImpostorCellCoverageCpu(mip0, cell0, cutoff);
  assert.ok(target > 0, `mip0 single-leaf target coverage must be > 0, got ${target}`);

  // Confirm the retired local boost (0.263125 < 0.44) vanished all 4 isolated 1/0/0/0 leaves on mip 1
  const mip1Raw = downsampleImpostorCellAlphaCpu(mip0, cell0);
  assert.equal(mip1Raw[3 * 16 + 3], 0.25);
  const uncalibratedCov1 = measureImpostorCellCoverageCpu(mip1Raw, 16, cutoff);
  assert.equal(uncalibratedCov1, 0, "Uncalibrated 0.25 parent texel vanishes at cutoff 0.45");

  // R1.08 per-cell calibration restores target coverage on mip 1 AND mip 2 while keeping empty pixels strictly 0
  const cal1 = calibrateImpostorCellMipCpu(mip1Raw, 16, target, cutoff);
  assert.ok(cal1.afterCoverage > 0, "Calibrated mip 1 single-leaf 1/0/0/0 must survive");
  assert.ok(
    Math.abs(cal1.afterCoverage - target) <= 0.005,
    `Calibrated mip 1 coverage ${cal1.afterCoverage} drifted from target ${target}`
  );
  for (let i = 0; i < mip1Raw.length; i++) {
    if (mip1Raw[i] === 0) assert.equal(cal1.alpha[i], 0, "Empty background must stay strictly 0");
  }

  // Advance from UNCALIBRATED physical mip 1 -> mip 2 (no compounding bias).
  // At 8x8 a 1/16-texel speck cannot be lit without 6.5x area bloat, so honest L1
  // calibration keeps error minimal (<= 0.004) instead of inflating background.
  const mip2Raw = downsampleImpostorCellAlphaCpu(mip1Raw, 16);
  assert.equal(mip2Raw[1 * 8 + 1], 0.0625);
  const cal2 = calibrateImpostorCellMipCpu(mip2Raw, 8, target, cutoff);
  assert.ok(
    Math.abs(cal2.afterCoverage - target) <= 0.005,
    `Calibrated mip 2 isolated 1/16-texel speck bloated error: after=${cal2.afterCoverage} vs target=${target}`
  );

  // Realistic 64x64 foliage cell with sparse 1/0/0/0 twig leaves (2x2 spaced sprigs):
  // retired local boost (0.263125 < 0.44) wiped mip 1 to 0, while R1.08 calibration
  // preserves mip-0 integral coverage across mip 1 AND mip 2 without bloating background.
  const cell64 = 64;
  const twig0 = new Float32Array(cell64 * cell64);
  for (let by = 4; by < 28; by += 2) {
    for (let bx = 4; bx < 28; bx += 2) {
      const dx = bx - 16;
      const dy = by - 16;
      if (dx * dx + dy * dy <= 11 * 11) {
        // Strict 1/0/0/0 in each 2x2 block + sparse 2x1 stem bridge every 3rd twig
        twig0[(by * 2) * cell64 + (bx * 2)] = 1.0;
        if (((bx + by) % 6) === 0) {
          twig0[(by * 2) * cell64 + (bx * 2 + 1)] = 1.0;
        }
      }
    }
  }
  const twigTarget = measureImpostorCellCoverageCpu(twig0, cell64, cutoff);
  assert.ok(twigTarget > 0.02 && twigTarget < 0.2, `Expected sparse twig target, got ${twigTarget}`);
  const twig1Raw = downsampleImpostorCellAlphaCpu(twig0, cell64);
  const twig2Raw = downsampleImpostorCellAlphaCpu(twig1Raw, 32);
  const twigCal1 = calibrateImpostorCellMipCpu(twig1Raw, 32, twigTarget, cutoff);
  const twigCal2 = calibrateImpostorCellMipCpu(twig2Raw, 16, twigTarget, cutoff);
  assert.ok(twigCal1.afterCoverage > 0 && Math.abs(twigCal1.afterCoverage - twigTarget) <= 0.015,
    `Twig mip 1 failed: after=${twigCal1.afterCoverage} target=${twigTarget}`);
  assert.ok(twigCal2.afterCoverage > 0 && Math.abs(twigCal2.afterCoverage - twigTarget) <= 0.02,
    `Twig mip 2 failed: after=${twigCal2.afterCoverage} target=${twigTarget}`);
  for (let i = 0; i < twig1Raw.length; i++) {
    if (twig1Raw[i] === 0) assert.equal(twigCal1.alpha[i], 0, "Twig mip 1 empty pixel must stay 0");
  }
});

test("R1.08 species-view mip calibration conserves lacy and dense crown coverage across mip 0..4", () => {
  const makeCrownCell = (dim, density, seed) => {
    const out = new Float32Array(dim * dim);
    const half = dim * 0.5;
    const rad = dim * 0.42;
    for (let y = 0; y < dim; y++) {
      for (let x = 0; x < dim; x++) {
        const dx = x + 0.5 - half;
        const dy = y + 0.5 - half;
        const r = Math.hypot(dx, dy) / rad;
        if (r > 1.0) continue;
        // Deterministic multi-frequency twig/leaf hash
        const h = Math.sin((x * 12.9898 + y * 78.233 + seed * 37.719) * 1.0) * 43758.5453;
        const n = h - Math.floor(h);
        const edge = 1.0 - Math.max(0, (r - 0.65) / 0.35);
        out[y * dim + x] = n < density * (0.45 + 0.55 * edge) ? 1.0 : 0.0;
      }
    }
    return out;
  };

  const cases = [
    { name: "lacy-birch-cutoff-0.30", density: 0.48, cutoff: 0.3, seed: 1 },
    { name: "mid-oak-cutoff-0.45", density: 0.68, cutoff: 0.45, seed: 2 },
    { name: "dense-pine-cutoff-0.65", density: 0.88, cutoff: 0.65, seed: 3 }
  ];
  for (const c of cases) {
    let raw = makeCrownCell(64, c.density, c.seed);
    let dim = 64;
    const target = measureImpostorCellCoverageCpu(raw, dim, c.cutoff);
    assert.ok(target > 0.12 && target < 0.75, `${c.name}: unexpected mip0 target ${target}`);
    for (let mip = 1; mip <= 4; mip++) {
      raw = downsampleImpostorCellAlphaCpu(raw, dim);
      dim >>= 1;
      const cal = calibrateImpostorCellMipCpu(raw, dim, target, c.cutoff);
      const tol = mip <= 3 ? 0.025 : 0.06;
      assert.ok(
        Math.abs(cal.afterCoverage - target) <= tol,
        `${c.name} mip ${mip}: after=${cal.afterCoverage.toFixed(4)} vs target=${target.toFixed(4)} (before=${cal.beforeCoverage.toFixed(4)}, scale=${cal.scale.toFixed(3)})`
      );
    }
  }
});

test("R1.08 unified cutoff & calibrated canopy transmission invariants across main view, VSM, and bake", () => {
  assert.equal(effectiveImpostorCutoffCpu(0.3), 0.3);
  assert.equal(effectiveImpostorCutoffCpu(0.01), 0.05);
  assert.equal(effectiveImpostorCutoffCpu(0.99), 0.95);

  // Source-of-truth contract: no uncalibrated local boost or mismatched hardcoded cutoff floors remain
  assert.doesNotMatch(IMPOSTOR_MIP_WGSL, /pass_count\s*\*\s*0\.25|avg_alpha\s*\*\s*1\.15/);
  assert.doesNotMatch(IMPOSTOR_VISIBILITY_RASTER_WGSL, /max\(imp_meta\.grid\.w,\s*0\.44\)/);
  assert.doesNotMatch(IMPOSTOR_VSM_SHADOW_RASTER_WGSL, /max\(imp_meta\.grid\.w,\s*0\.42\)/);
  assert.match(IMPOSTOR_VISIBILITY_RASTER_WGSL, /impostor_effective_cutoff/);
  assert.match(IMPOSTOR_VISIBILITY_RASTER_WGSL, /impostor_sharpen_weights/);
  assert.match(IMPOSTOR_VSM_SHADOW_RASTER_WGSL, /impostor_effective_cutoff/);
  assert.match(IMPOSTOR_CELL_COVERAGE_TARGET_WGSL, /impostor_effective_cutoff/);
  assert.match(IMPOSTOR_CELL_COVERAGE_CALIBRATE_WGSL, /impostor_effective_cutoff/);
  const shadeWgsl = octahedralImpostorShadeWgsl({
    vsmFilter: "stable-pcf",
    temporal: true,
    physicalSun: true,
    hasLights: false
  });
  assert.match(shadeWgsl, /impostor_effective_cutoff/);
  assert.match(shadeWgsl, /impostor_sharpen_weights/);
  assert.match(shadeWgsl, /impostor_canopy_transmission/);
  assert.doesNotMatch(shadeWgsl, /occ_a\s*>\s*0\.22/);

  // Physical Beer-Lambert backlit transmission bounds & monotonicity
  assert.equal(evaluateImpostorCanopyTransmissionCpu(0, 1, 0.4, 0.5), 1.0);
  const thin = evaluateImpostorCanopyTransmissionCpu(0.2, 0.8, 0.25, 0.6);
  const thick = evaluateImpostorCanopyTransmissionCpu(0.2, 0.8, 0.85, 0.6);
  const deep = evaluateImpostorCanopyTransmissionCpu(0.6, 0.8, 0.25, 0.6);
  assert.ok(thin > thick && thick > 0 && thin < 1, `Expected 0 < thick(${thick}) < thin(${thin}) < 1`);
  assert.ok(deep < thin && deep > 0, `Expected deeper path (${deep}) < shallow (${thin})`);
});
