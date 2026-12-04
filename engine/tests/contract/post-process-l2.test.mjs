import assert from "node:assert/strict";
import { describe, it } from "node:test";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16
};
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512
};

const { FrameGraph } = await import("../../.test-dist/framegraph/FrameGraph.js");
const { buildFrameProgram } = await import("../../.test-dist/render/program/FrameProgram.js");
const {
  DEFAULT_DEPTH_OF_FIELD_SETTINGS,
  DEFAULT_MOTION_BLUR_SETTINGS
} = await import("../../.test-dist/render/post/PostProcessSettings.js");
const {
  DiaphragmDofPass,
  computeSignedCocPx,
  mapDiskToDiaphragmPolygon
} = await import("../../.test-dist/render/post/DiaphragmDofPass.js");
const {
  MOTION_BLUR_SOFT_Z_EXTENT_M,
  MotionBlurPass,
  computeShutterVelocityPx,
  mcGuireCone,
  mcGuireCylinder,
  mcGuireSoftDepthCompare
} = await import("../../.test-dist/render/post/MotionBlurPass.js");

describe("PP3 L2 Post-Process Contracts (Diaphragm DoF + McGuire Motion Blur)", () => {
  it("computes physically exact thin-lens signed CoC (0 at focus, <0 near, >0 far, monotonic)", () => {
    const settings = {
      ...DEFAULT_DEPTH_OF_FIELD_SETTINGS,
      enabled: true,
      focalLengthMm: 50,
      apertureFStop: 2.0,
      focusDistanceM: 5.0,
      sensorHeightMm: 24,
      maxBokehRadiusPx: 24
    };
    const cocFocus = computeSignedCocPx(5.0, settings, 1080);
    assert.equal(cocFocus, 0);

    const cocNearClose = computeSignedCocPx(2.0, settings, 1080);
    const cocNearMid = computeSignedCocPx(3.5, settings, 1080);
    const cocFarMid = computeSignedCocPx(10.0, settings, 1080);
    const cocFarInf = computeSignedCocPx(1000.0, settings, 1080);

    assert.ok(cocNearClose < cocNearMid && cocNearMid < 0, `expected near CoC < 0: ${cocNearClose}, ${cocNearMid}`);
    assert.ok(cocFarMid > 0 && cocFarInf > cocFarMid, `expected far CoC > 0 & monotonic: ${cocFarMid}, ${cocFarInf}`);
    assert.ok(Math.abs(cocNearClose) <= settings.maxBokehRadiusPx);
    assert.ok(Math.abs(cocFarInf) <= settings.maxBokehRadiusPx);

    // Wider aperture (smaller f-stop) yields larger CoC at the same depth
    const cocWide = computeSignedCocPx(10.0, { ...settings, apertureFStop: 1.4 }, 1080);
    const cocNarrow = computeSignedCocPx(10.0, { ...settings, apertureFStop: 5.6 }, 1080);
    assert.ok(cocWide > cocNarrow * 3.5, `expected f/1.4 CoC (${cocWide}) >> f/5.6 CoC (${cocNarrow})`);
  });

  it("maps unit disk onto circular and polygonal diaphragms with exact vertex/edge geometry", () => {
    // Circular (0 blades or curvature=1) preserves unit radius
    const [cx, cy] = mapDiskToDiaphragmPolygon(Math.cos(0.4), Math.sin(0.4), 0, 0);
    assert.ok(Math.abs(Math.hypot(cx, cy) - 1.0) < 1e-6);
    const [rx, ry] = mapDiskToDiaphragmPolygon(Math.cos(0.4), Math.sin(0.4), 6, 1.0);
    assert.ok(Math.abs(Math.hypot(rx, ry) - 1.0) < 1e-6);

    // Regular hexagon (6 blades, curvature=0):
    // Edge midpoints at k * 60 deg -> radius = cos(30 deg) = sqrt(3)/2
    // Vertices at k * 60 + 30 deg -> radius = 1.0
    const expectedMidR = Math.cos(Math.PI / 6);
    for (let k = 0; k < 6; k++) {
      const midAngle = (k * Math.PI) / 3;
      const [mx, my] = mapDiskToDiaphragmPolygon(Math.cos(midAngle), Math.sin(midAngle), 6, 0);
      assert.ok(
        Math.abs(Math.hypot(mx, my) - expectedMidR) < 1e-5,
        `hex edge midpoint ${k} expected ${expectedMidR}, got ${Math.hypot(mx, my)}`
      );

      const vertAngle = midAngle + Math.PI / 6;
      const [vx, vy] = mapDiskToDiaphragmPolygon(Math.cos(vertAngle), Math.sin(vertAngle), 6, 0);
      assert.ok(
        Math.abs(Math.hypot(vx, vy) - 1.0) < 1e-5,
        `hex vertex ${k} expected 1.0, got ${Math.hypot(vx, vy)}`
      );
    }

    // Curved blades sit strictly between straight edge midpoint and unit circle
    const [bx, by] = mapDiskToDiaphragmPolygon(1, 0, 6, 0.5);
    const bR = Math.hypot(bx, by);
    assert.ok(bR > expectedMidR + 0.04 && bR < 0.96, `curved blade midpoint ${bR}`);
  });

  it("scales McGuire shutter velocity and evaluates softDepthCompare/cone/cylinder accurately", () => {
    const settings = {
      ...DEFAULT_MOTION_BLUR_SETTINGS,
      enabled: true,
      shutterAngleRatio: 0.5,
      maxBlurRadiusPx: 24,
      targetFps: 60
    };
    // At 60 fps, motionUv = [0.02, 0] on 1920px => 0.02 * 1920 * 0.5 = 19.2 px
    const [vx, vy] = computeShutterVelocityPx([0.02, 0], 1920, 1080, settings, 60);
    assert.ok(Math.abs(vx - 19.2) < 1e-4 && Math.abs(vy) < 1e-6);

    // Clamping to maxBlurRadiusPx preserves direction
    const [cx, cy] = computeShutterVelocityPx([0.3, 0.4], 1920, 1080, settings, 60);
    assert.ok(Math.abs(Math.hypot(cx, cy) - 24) < 1e-4);
    assert.ok(cx > 0 && cy > 0);

    // Soft depth compare: returns 1 when sample B is in front of A (zB < zA), 0 when strictly behind
    assert.equal(mcGuireSoftDepthCompare(5.0, 4.0), 1.0);
    assert.equal(mcGuireSoftDepthCompare(5.0, 5.0 + MOTION_BLUR_SOFT_Z_EXTENT_M * 2), 0.0);
    const midDepth = mcGuireSoftDepthCompare(5.0, 5.0 + MOTION_BLUR_SOFT_Z_EXTENT_M * 0.5);
    assert.ok(Math.abs(midDepth - 0.5) < 1e-5);

    // Cone & cylinder kernels
    assert.equal(mcGuireCone(0, 10), 1.0);
    assert.equal(mcGuireCone(5, 10), 0.5);
    assert.equal(mcGuireCone(12, 10), 0.0);
    assert.equal(mcGuireCylinder(2, 10), 1.0);
    assert.equal(mcGuireCylinder(12, 10), 0.0);
  });

  it("honors A5 Zero-Cost Idle (0 FrameGraph passes when DoF or Motion Blur is disabled)", () => {
    const dof = new DiaphragmDofPass({});
    const mb = new MotionBlurPass({});
    const graph = new FrameGraph();
    const scene = graph.import_resource("scene", { kind: "imported", label: "scene" }, {});
    const depth = graph.import_resource("depth", { kind: "imported", label: "depth" }, {});
    const seed = graph.import_resource("seed", { kind: "imported", label: "seed" }, {});

    const afterDof = dof.addToGraph(graph, {
      scene,
      depth,
      width: 1920,
      height: 1080,
      depthWidth: 1920,
      depthHeight: 1080,
      enabled: false
    });
    const afterMb = mb.addToGraph(graph, {
      scene: afterDof,
      depth,
      seed,
      width: 1920,
      height: 1080,
      depthWidth: 1920,
      depthHeight: 1080,
      seedWidth: 1920,
      seedHeight: 1080,
      enabled: false
    });
    assert.equal(afterDof, scene);
    assert.equal(afterMb, scene);
    assert.equal(graph.compile().dump().passes.length, 0);
  });

  it("includes depthOfFieldEnabled and motionBlurEnabled in FrameProgram structural key", () => {
    const baseReq = {
      kind: "scene",
      intent: "present",
      viewFamily: "main",
      outputWidth: 1920,
      outputHeight: 1080,
      outputFormat: "bgra8unorm",
      capabilityProfile: "test-1",
      internalWidth: 1920,
      internalHeight: 1080,
      virtualGeometry: false,
      virtualBankCount: 0,
      previousHzb: false,
      currentHzbLateRecheck: false,
      activeSets: [0],
      hasLit: true,
      physicalEnvironment: false,
      environmentSource: "authored"
    };
    const pOff = buildFrameProgram(baseReq);
    const pDof = buildFrameProgram({ ...baseReq, depthOfFieldEnabled: true });
    const pMb = buildFrameProgram({ ...baseReq, motionBlurEnabled: true });
    const pBoth = buildFrameProgram({ ...baseReq, depthOfFieldEnabled: true, motionBlurEnabled: true });

    assert.notEqual(pOff.key, pDof.key);
    assert.notEqual(pOff.key, pMb.key);
    assert.notEqual(pDof.key, pBoth.key);
    assert.notEqual(pMb.key, pBoth.key);
  });
});
