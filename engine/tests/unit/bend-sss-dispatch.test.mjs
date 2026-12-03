import assert from "node:assert/strict";
import { describe, it } from "node:test";

const {
  BEND_SSS_MAX_DISPATCHES,
  BEND_SSS_WAVE_SIZE,
  bendSssComputeWgsl,
  buildBendSssDispatchList,
  projectLightForBendSss
} = await import("../../.test-dist/shaders/foliage/bend_sss.js");

/**
 * Exact CPU mirror of `compute_wavefront_extents` from `bend_sss_gpu.h` / `bend_sss.ts`
 * verifying that every single pixel in `[0, width) x [0, height)` is covered by the
 * dispatch list produced by `buildBendSssDispatchList`.
 */
function simulateCoverage(list, width, height) {
  const visited = new Uint8Array(width * height);
  const lc = list.lightCoordinate;
  const lightXY0 = Math.floor(lc[0]) + 0.5;
  const lightXY1 = Math.floor(lc[1]) + 0.5;
  const fracX = lc[0] - lightXY0;
  const fracY = lc[1] - lightXY1;
  const reverseDir = lc[3] > 0;

  for (const disp of list.dispatches) {
    const [wx, wy, wz] = disp.waveCount;
    assert.equal(wx, BEND_SSS_WAVE_SIZE);
    assert.ok(wy > 0 && wz > 0);
    for (let gz = 0; gz < wz; gz++) {
      for (let gy = 0; gy < wy; gy++) {
        const baseX = gy * BEND_SSS_WAVE_SIZE + disp.waveOffset[0];
        const baseY = gz * BEND_SSS_WAVE_SIZE + disp.waveOffset[1];
        const sx = Math.sign(baseX);
        const sy = Math.sign(baseY);
        const horizontal = Math.abs(baseX + sy) < Math.abs(baseY - sx);
        const axisX = horizontal ? sy : 0;
        const axisY = horizontal ? 0 : -sx;

        for (let gx = 0; gx < wx; gx++) {
          const xyX = axisX * gx + baseX;
          const xyY = axisY * gx + baseY;
          const xMajor = Math.abs(xyX) > Math.abs(xyY);
          const major = xMajor ? xyX : xyY;
          const majorStart = Math.abs(major);
          const majorEnd = majorStart - BEND_SSS_WAVE_SIZE;
          let maFrac = xMajor ? fracX : fracY;
          if (major > 0) maFrac = -maFrac;

          const startX = xyX + lightXY0;
          const startY = xyY + lightXY1;
          const denom = majorStart + maFrac;
          const ratio = Math.abs(denom) < 1e-6 ? 0 : (majorEnd + maFrac) / denom;
          const endX = lc[0] + (startX - lc[0]) * ratio;
          const endY = lc[1] + (startY - lc[1]) * ratio;

          for (let tid = 0; tid < BEND_SSS_WAVE_SIZE; tid++) {
            const step = tid ^ (reverseDir ? 0 : BEND_SSS_WAVE_SIZE - 1);
            const t = step / BEND_SSS_WAVE_SIZE;
            const px = Math.floor(startX + (endX - startX) * t);
            const py = Math.floor(startY + (endY - startY) * t);
            if (px >= 0 && py >= 0 && px < width && py < height) {
              visited[py * width + px] = 1;
            }
          }
        }
      }
    }
  }
  let count = 0;
  const lcX = Math.floor(lc[0]);
  const lcY = Math.floor(lc[1]);
  if (lcX >= 0 && lcY >= 0 && lcX < width && lcY < height) {
    visited[lcY * width + lcX] = 1; // Explicit 1-pixel light-center init in shader
  }
  for (let i = 0; i < visited.length; i++) count += visited[i];
  return count / visited.length;
}

describe("M3 Bend Studio Screen-Space Shadows Dispatch & WGSL", () => {
  it("achieves 100% viewport pixel coverage for on-screen, off-screen, behind-camera, and grazing lights", () => {
    const W = 256;
    const H = 144;
    const lightProjections = [
      { name: "on-screen center", proj: [0.0, 0.0, 0.2, 1.0] },
      { name: "on-screen upper-left", proj: [-0.45, 0.52, 0.15, 1.0] },
      { name: "off-screen top-right", proj: [2.4, 1.8, 0.1, 1.0] },
      { name: "off-screen bottom-left", proj: [-3.1, -2.2, 0.3, 1.0] },
      { name: "behind camera (w < 0)", proj: [0.35, -0.4, 0.25, -1.0] },
      { name: "extreme grazing (w ~ 0)", proj: [0.8, 0.6, 0.0, 1e-7] }
    ];

    for (const tc of lightProjections) {
      const list = buildBendSssDispatchList(tc.proj, [W, H]);
      assert.ok(list.dispatches.length >= 1 && list.dispatches.length <= BEND_SSS_MAX_DISPATCHES,
        `${tc.name}: expected 1..${BEND_SSS_MAX_DISPATCHES} dispatches, got ${list.dispatches.length}`);
      for (const c of list.lightCoordinate) {
        assert.ok(Number.isFinite(c), `${tc.name}: non-finite lightCoordinate`);
      }
      const coverage = simulateCoverage(list, W, H);
      assert.equal(coverage, 1.0, `${tc.name}: expected 100% pixel coverage, got ${(coverage * 100).toFixed(2)}%`);
    }
  });

  it("projects directional light with w=0 using column-major ViewProjection", () => {
    // Identity VP -> clip = (dir.x, dir.y, dir.z, 0)
    const id = [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1
    ];
    const p = projectLightForBendSss(id, [0.3, 0.8, -0.5], 0);
    assert.deepEqual(p, [0.3, 0.8, -0.5, 0]);
  });

  it("generates valid WGSL for both r8unorm and r32float storage formats", () => {
    const r8 = bendSssComputeWgsl("r8unorm");
    const r32 = bendSssComputeWgsl("r32float");
    assert.ok(r8.includes("texture_storage_2d<r8unorm, write>"));
    assert.ok(r32.includes("texture_storage_2d<r32float, write>"));
    assert.ok(r8.includes("early_out_pixel(sampling_depth0)"));
    assert.ok(r8.includes("workgroupBarrier()"));
    assert.ok(r8.includes("sample_depth_border"));
  });
});
