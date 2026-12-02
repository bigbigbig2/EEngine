import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { DrawSide } from "../../.test-dist/material/enums.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { DirectionalLight } from "../../.test-dist/light/DirectionalLight.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { viewGeometryControlSnapshot, VIEW_GEOMETRY_CONTROL_BYTES } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";

function makeQuadGeometry(sourceId, halfWidth, halfDepth) {
  const positions = new Float32Array([
    -halfWidth, 0, -halfDepth,
    halfWidth, 0, -halfDepth,
    halfWidth, 0, halfDepth,
    -halfWidth, 0, halfDepth
  ]);
  const normals = new Float32Array([
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
    0, 1, 0
  ]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const indices = new Uint32Array([0, 2, 1, 0, 3, 2]);
  return new Geometry({
    sourceId,
    indices,
    attributes: [
      { semantic: "position", componentCount: 3, data: positions },
      { semantic: "normal", componentCount: 3, data: normals },
      { semantic: "uv", componentCount: 2, data: uvs }
    ]
  });
}

function makeBoxGeometry(sourceId, halfX, halfY, halfZ) {
  const positions = new Float32Array([
    // +Z
    -halfX, -halfY, halfZ, halfX, -halfY, halfZ, halfX, halfY, halfZ, -halfX, halfY, halfZ,
    // -Z
    halfX, -halfY, -halfZ, -halfX, -halfY, -halfZ, -halfX, halfY, -halfZ, halfX, halfY, -halfZ,
    // +Y
    -halfX, halfY, halfZ, halfX, halfY, halfZ, halfX, halfY, -halfZ, -halfX, halfY, -halfZ,
    // -Y
    -halfX, -halfY, -halfZ, halfX, -halfY, -halfZ, halfX, -halfY, halfZ, -halfX, -halfY, halfZ,
    // +X
    halfX, -halfY, halfZ, halfX, -halfY, -halfZ, halfX, halfY, -halfZ, halfX, halfY, halfZ,
    // -X
    -halfX, -halfY, -halfZ, -halfX, -halfY, halfZ, -halfX, halfY, halfZ, -halfX, halfY, -halfZ
  ]);
  const normals = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1,
    0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1,
    0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0,
    0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0,
    1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0,
    -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0
  ]);
  const uvs = new Float32Array(24 * 2);
  const indices = new Uint32Array(36);
  for (let f = 0; f < 6; f++) {
    const v = f * 4;
    indices.set([v, v + 1, v + 2, v, v + 2, v + 3], f * 6);
  }
  return new Geometry({
    sourceId,
    indices,
    attributes: [
      { semantic: "position", componentCount: 3, data: positions },
      { semantic: "normal", componentCount: 3, data: normals },
      { semantic: "uv", componentCount: 2, data: uvs }
    ]
  });
}

async function readBufferU32(device, source, byteLength) {
  const staging = device.createBuffer({
    size: byteLength,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(source, 0, staging, 0, byteLength);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

async function readRgba16fTexture(device, texture, width, height) {
  const rowStride = Math.ceil((width * 8) / 256) * 256;
  const staging = device.createBuffer({
    size: rowStride * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer(
      { texture },
      { buffer: staging, bytesPerRow: rowStride, rowsPerImage: height },
      [width, height, 1]
    );
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const raw = new Uint16Array(staging.getMappedRange().slice(0));
    staging.unmap();
    return { raw, rowStrideU16: rowStride / 2 };
  } finally {
    staging.destroy();
  }
}

/**
 * Phase 1 Core Architecture Real-GPU Proof:
 * 1. Off-screen shadow caster behind main camera still gets patch-snapshotted and casts shadow in VSM.
 * 2. Steady-state 0-dirty-page VSM frame does zero shadow node traversal (visited_nodes == 0).
 * 3. Large 16,384-instance world pre-culls >85% of instances before snapshot & Wave 0.
 * 4. Incremental GpuScene.patch() moving an off-screen instance into frustum makes it immediately visible.
 */
export async function runViewGeometryPrecullGpu() {
  const errors = [];
  const kernels = await evaluationImageKernels();

  // --- Part A: Off-screen shadow caster patch + 0-dirty-page VSM bypass ---
  const width = 256;
  const height = 256;
  const groundMat = new StandardMaterial();
  groundMat.albedo_color = [0.8, 0.8, 0.8];
  groundMat.roughness = 0.85;
  groundMat.draw_side = DrawSide.Double;

  const blockerMat = new StandardMaterial();
  blockerMat.albedo_color = [0.2, 0.2, 0.2];
  blockerMat.roughness = 0.8;

  const groundGeom = makeQuadGeometry("precull-ground", 30, 30);
  const blockerGeom = makeBoxGeometry("precull-offscreen-blocker", 4.5, 4.5, 2.0);

  const shadowScene = new Scene();
  const sunLen = Math.hypot(0, 20, 36);
  shadowScene.physical_environment.setSolarEnabled(true);
  shadowScene.physical_environment.setSun([0, 20 / sunLen, 36 / sunLen], [8, 8, 8]);

  const groundMesh = Mesh.from(groundGeom, groundMat);
  shadowScene.add(groundMesh);

  // Placed strictly behind camera (camera at z=16 looking toward z=-4), directly between sun and (0,0,-4).
  const blockerMatrix = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 14.4, 22, 1
  ];
  const offscreenBlocker = Mesh.from(blockerGeom, blockerMat, blockerMatrix);
  shadowScene.add(offscreenBlocker);

  const shadowCamera = new PerspectiveCamera();
  shadowCamera.aspect = width / height;
  shadowCamera.fov = 45;
  shadowCamera.near = 0.5;
  shadowCamera.far = 200;
  shadowCamera.position.set(0, 6, 16);
  shadowCamera.lookAt({ x: 0, y: 0, z: -4 });
  shadowCamera.update();

  const rendererA = new Renderer({
    imageTextureKernels: kernels,
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    autoExposure: false,
    fixedExposure: 1
  });

  let offscreenShadowStats;
  try {
    await rendererA.initialize();
    const device = rendererA.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    rendererA.resize(width, height);
    rendererA.fsr3_enabled = false;
    rendererA.bloom_enabled = false;
    rendererA.temporal_jitter_enabled = false;
    rendererA.packed_visibility_hzb_enabled = false;

    let preparedVis = null;
    const origPrepare = rendererA._visibilityFeature.prepare.bind(rendererA._visibilityFeature);
    rendererA._visibilityFeature.prepare = (...args) => {
      preparedVis = origPrepare(...args);
      return preparedVis;
    };

    let lastSurfaceOutput = null;
    const surface = rendererA._defaultViewState.surface;
    const origPrepareSurface = surface.prepareFrameNow.bind(surface);
    surface.prepareFrameNow = (frame, ...rest) => {
      lastSurfaceOutput = frame.output;
      return origPrepareSurface(frame, ...rest);
    };

    await rendererA.prepare(shadowScene);
    const settleStart = performance.now();
    let settled = 0;
    while (settled < 4 && performance.now() - settleStart < 25000) {
      rendererA.render(shadowScene, shadowCamera);
      await device.queue.onSubmittedWorkDone();
      settled = rendererA.sceneRefinementEvidence(shadowScene).phase === "view-settled" ? settled + 1 : 0;
    }
    assert.ok(preparedVis && preparedVis.shadowGeometry, "VSM shadow geometry must be active");

    // Capture shadow & main traversal stats on a settled 0-dirty-page frame, and verify HDR shadow darkness.
    let shadowSettledControl = null;
    let mainControl = null;
    let capturedHdr = null;
    for (let frameIdx = 0; frameIdx < 6; frameIdx++) {
      rendererA.render(shadowScene, shadowCamera);
      await device.queue.onSubmittedWorkDone();
      const shadowWords = await readBufferU32(
        device,
        preparedVis.shadowGeometry.execution.refs,
        VIEW_GEOMETRY_CONTROL_BYTES
      );
      shadowSettledControl = viewGeometryControlSnapshot(shadowWords.buffer);
      const mainWords = await readBufferU32(
        device,
        preparedVis.execution.refs,
        VIEW_GEOMETRY_CONTROL_BYTES
      );
      mainControl = viewGeometryControlSnapshot(mainWords.buffer);
      if (shadowSettledControl.visitedNodes === 0) {
        capturedHdr = await readRgba16fTexture(device, lastSurfaceOutput, width, height);
        break;
      }
    }

    assert.ok(capturedHdr !== null, "VSM steady-state frame must settle to 0 dirty pages and 0 shadow visitedNodes");
    assert.equal(shadowSettledControl.visitedNodes, 0, "0-dirty-page VSM frame must visit 0 shadow nodes");
    assert.equal(shadowSettledControl.groupTasks, 0, "0-dirty-page VSM frame must emit 0 shadow group tasks");
    assert.equal(shadowSettledControl.selectedClusters, 0, "0-dirty-page VSM frame must select 0 shadow clusters");
    assert.equal(mainControl.visitedNodes, 1, "Main view must cull offscreen blocker before Wave 0 (only ground=1 visited)");

    const sampleLuma = (px, py) => {
      const idx = py * capturedHdr.rowStrideU16 + px * 4;
      const r = decodeFloat16(capturedHdr.raw[idx]);
      const g = decodeFloat16(capturedHdr.raw[idx + 1]);
      const b = decodeFloat16(capturedHdr.raw[idx + 2]);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const shadowedLuma = sampleLuma(Math.floor(width * 0.5), Math.floor(height * 0.5));
    const litLuma = sampleLuma(Math.floor(width * 0.12), Math.floor(height * 0.5));
    assert.ok(
      litLuma > shadowedLuma * 2.0,
      `Off-screen shadow caster behind camera must darken ground center (lit=${litLuma.toFixed(4)}, shadowed=${shadowedLuma.toFixed(4)})`
    );

    offscreenShadowStats = {
      mainVisitedNodes: mainControl.visitedNodes,
      shadowSteadyStateVisitedNodes: shadowSettledControl.visitedNodes,
      shadowSteadyStateSelectedClusters: shadowSettledControl.selectedClusters,
      litLuma: Number(litLuma.toFixed(4)),
      shadowedLuma: Number(shadowedLuma.toFixed(4)),
      litToShadowRatio: Number((litLuma / Math.max(shadowedLuma, 1e-6)).toFixed(2))
    };
  } finally {
    rendererA.destroy();
  }

  // --- Part B: 16,384-instance large-world spatial pre-cull + incremental patch ---
  const gridSide = 128; // 16,384 instances over 1,024m x 1,024m
  const spacing = 8.0;
  const cubeGeom = makeBoxGeometry("precull-scale-cube", 0.75, 0.75, 0.75);
  const scaleMat = new StandardMaterial();
  scaleMat.is_unlit = true;
  scaleMat.albedo_color = [0.6, 0.8, 0.5];

  const scaleScene = new Scene();
  const meshes = [];
  for (let gz = 0; gz < gridSide; gz++) {
    for (let gx = 0; gx < gridSide; gx++) {
      const x = (gx - gridSide / 2) * spacing;
      const z = (gz - gridSide / 2) * spacing;
      const matrix = [
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        x, 0, z, 1
      ];
      const mesh = Mesh.from(cubeGeom, scaleMat, matrix);
      scaleScene.add(mesh);
      meshes.push(mesh);
    }
  }

  // Position camera near corner (-450, 6, -450) looking OUTWARD toward (-512, 0, -512)
  // so ~99% of the 1,024m x 1,024m grid sits behind the camera (infinite-far reverse-Z).
  const scaleCamera = new PerspectiveCamera();
  scaleCamera.aspect = width / height;
  scaleCamera.fov = 45;
  scaleCamera.near = 0.5;
  scaleCamera.far = 200;
  scaleCamera.position.set(-450, 6, -450);
  scaleCamera.lookAt({ x: -512, y: 0, z: -512 });
  scaleCamera.update();

  const rendererB = new Renderer({
    imageTextureKernels: kernels,
    enableVsm: false,
    enablePhysicalEnvironment: false,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    autoExposure: false,
    fixedExposure: 1
  });

  let scaleStats;
  try {
    await rendererB.initialize();
    const device = rendererB.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    rendererB.resize(width, height);
    rendererB.fsr3_enabled = false;
    rendererB.bloom_enabled = false;
    rendererB.temporal_jitter_enabled = false;
    rendererB.packed_visibility_hzb_enabled = false;

    let preparedVis = null;
    const origPrepare = rendererB._visibilityFeature.prepare.bind(rendererB._visibilityFeature);
    rendererB._visibilityFeature.prepare = (...args) => {
      preparedVis = origPrepare(...args);
      return preparedVis;
    };

    await rendererB.prepare(scaleScene);
    for (let i = 0; i < 4; i++) {
      rendererB.render(scaleScene, scaleCamera);
      await device.queue.onSubmittedWorkDone();
    }

    const beforeWords = await readBufferU32(device, preparedVis.execution.refs, VIEW_GEOMETRY_CONTROL_BYTES);
    const beforeControl = viewGeometryControlSnapshot(beforeWords.buffer);
    assert.equal(beforeControl.status, 0, "16,384-instance pre-cull must complete with status 0");
    assert.ok(
      beforeControl.visitedNodes > 0 && beforeControl.visitedNodes < 500,
      `16,384-instance corner view must pre-cull >97% before Wave 0 (visitedNodes=${beforeControl.visitedNodes})`
    );

    // Move an instance from the opposite far corner (+500, +500) directly in front of the camera via GpuScene.patch().
    const movedMesh = meshes[meshes.length - 1];
    movedMesh.position.set(-485, 3.5, -485);
    rendererB.render(scaleScene, scaleCamera);
    await device.queue.onSubmittedWorkDone();

    const afterWords = await readBufferU32(device, preparedVis.execution.refs, VIEW_GEOMETRY_CONTROL_BYTES);
    const afterControl = viewGeometryControlSnapshot(afterWords.buffer);
    assert.equal(afterControl.status, 0, "Post-patch frame must complete with status 0");
    assert.ok(
      afterControl.visitedNodes > beforeControl.visitedNodes,
      `Incremental group patch must expose newly moved instance to frustum (before=${beforeControl.visitedNodes}, after=${afterControl.visitedNodes})`
    );

    scaleStats = {
      totalInstances: meshes.length,
      cornerVisitedNodes: beforeControl.visitedNodes,
      preCulledRatioPct: Number(((1 - beforeControl.visitedNodes / meshes.length) * 100).toFixed(2)),
      afterPatchVisitedNodes: afterControl.visitedNodes
    };
  } finally {
    rendererB.destroy();
  }

  assert.deepEqual(errors, [], `Zero GPU validation/uncaptured errors expected: ${errors.join("; ")}`);
  return {
    passed: true,
    offscreenShadowStats,
    scaleStats
  };
}
