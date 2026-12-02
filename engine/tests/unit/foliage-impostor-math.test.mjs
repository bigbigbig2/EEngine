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
