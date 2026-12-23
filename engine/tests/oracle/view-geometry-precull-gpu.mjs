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
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {
  buildVirtualGeometrySceneSourceV1,
  mergeVirtualGeometryProductSceneSourcesV1
} from "../../.test-dist/assets/geometry-product/VirtualGeometrySceneSourceV1.js";
import {
  deepProductFixture,
  triangleProductFixture,
  TRIANGLE_PRODUCT_PAYLOAD_BYTES
} from "../helpers/geometry-product-fixture.mjs";
import { attachTriangleQuerySection } from "../helpers/geometry-query-fixture.mjs";
import { productModelFixture } from "../helpers/product-model-fixture.mjs";
import { evaluationImageKernels } from "./texture-fixture.mjs";

// Irregular multi-root forest (rootCount = 3 -> extra_root_count = 2 on step 0):
//   root 0 -> internal node with 2 leaf children [3, 4] (groups 0, 1; depth 2)
//   root 1 -> direct leaf node (group 2; depth 1)
//   root 2 -> direct leaf node (group 3; depth 1)
// Expected exact traversal outcome: visitedNodes=5, groupTasks=4, selectedClusters=4, status=0.
function irregularExtraRootProductFixture() {
  const { descriptor, page: originalPage } = triangleProductFixture();
  const groupCount = 4;
  const nodeCount = 5;
  const page = new Uint8Array(groupCount * TRIANGLE_PRODUCT_PAYLOAD_BYTES);
  const triangle = originalPage.slice(0, TRIANGLE_PRODUCT_PAYLOAD_BYTES);
  new DataView(triangle.buffer).setFloat32(40, 3.4028234663852886e38, true);
  for (let g = 0; g < groupCount; g++) {
    page.set(triangle, g * TRIANGLE_PRODUCT_PAYLOAD_BYTES);
  }
  descriptor.rootNodeIds = new Uint32Array([0, 1, 2]);
  descriptor.hierarchyNodes = new Uint8Array(nodeCount * 48);
  const nodes = new DataView(descriptor.hierarchyNodes.buffer);
  const packed = [
    ((2 << 28) | (3 << 1)) >>> 0, // node 0 (root 0): internal, 2 children at [3, 4]
    1 | (2 << 1),                 // node 1 (extra root 1): leaf group 2
    1 | (3 << 1),                 // node 2 (extra root 2): leaf group 3
    1 | (0 << 1),                 // node 3 (child 0 of root 0): leaf group 0
    1 | (1 << 1)                  // node 4 (child 1 of root 0): leaf group 1
  ];
  for (let i = 0; i < nodeCount; i++) {
    nodes.setFloat32(i * 48 + 12, 1, true);
    nodes.setFloat32(i * 48 + 16, -0.5, true);
    nodes.setFloat32(i * 48 + 20, -0.5, true);
    nodes.setFloat32(i * 48 + 24, -0.5, true);
    nodes.setFloat32(i * 48 + 28, 0.5, true);
    nodes.setFloat32(i * 48 + 32, 0.5, true);
    nodes.setFloat32(i * 48 + 36, 0.5, true);
    nodes.setFloat32(i * 48 + 40, 3.4028234663852886e38, true);
    nodes.setUint32(i * 48 + 44, packed[i], true);
  }
  descriptor.groupDirectory = new Uint8Array(groupCount * 16);
  const groups = new DataView(descriptor.groupDirectory.buffer);
  for (let g = 0; g < groupCount; g++) {
    groups.setUint32(g * 16 + 0, 0, true);
    groups.setUint32(g * 16 + 4, g * TRIANGLE_PRODUCT_PAYLOAD_BYTES, true);
    groups.setUint32(g * 16 + 8, TRIANGLE_PRODUCT_PAYLOAD_BYTES, true);
    groups.setUint32(g * 16 + 12, 1, true);
  }
  const asset = new DataView(descriptor.assetRecords.buffer);
  asset.setUint32(72, 0, true);
  asset.setUint32(76, 3, true);          // rootCount = 3
  asset.setUint32(80, 0, true);
  asset.setUint32(84, nodeCount, true);  // hierarchyCount = 5
  asset.setUint32(88, 0, true);
  asset.setUint32(92, groupCount, true); // groupCount = 4
  asset.setUint32(104, groupCount, true);
  asset.setUint32(108, groupCount, true);
  asset.setUint32(112, groupCount, true);
  const pageRec = new DataView(descriptor.pageRecords.buffer);
  pageRec.setUint32(20, groupCount, true);
  pageRec.setUint32(24, page.length, true);
  attachTriangleQuerySection(descriptor, page);
  return { descriptor, page };
}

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

  // --- Part C: Small tree + Irregular multi-root (extra_root_count = 2) ---
  const rendererC = new Renderer({
    imageTextureKernels: kernels,
    enableVsm: false,
    enablePhysicalEnvironment: false,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    autoExposure: false,
    fixedExposure: 1
  });
  let extraRootStats;
  let multiC;
  try {
    await rendererC.initialize();
    const device = rendererC.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    rendererC.resize(width, height);
    rendererC.fsr3_enabled = false;
    rendererC.bloom_enabled = false;
    rendererC.temporal_jitter_enabled = false;
    rendererC.packed_visibility_hzb_enabled = false;

    let preparedVis = null;
    const origPrepare = rendererC._visibilityFeature.prepare.bind(rendererC._visibilityFeature);
    rendererC._visibilityFeature.prepare = (...args) => {
      preparedVis = origPrepare(...args);
      return preparedVis;
    };

    const { descriptor, page } = irregularExtraRootProductFixture();
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", page)).subarray(0, 16);
    descriptor.pageRecords.set(hash);
    multiC = new GeometryProductMultiRuntimeV1(device, { slotCapacity: 1 });
    const shard = await multiC.load({
      descriptor,
      async readPage(pageId) {
        return {
          productId: descriptor.productId,
          revision: 0,
          pageId,
          decodedHash128: hash,
          decodedPageHash128: hash,
          bytes: page.slice().buffer,
          queryBytes: descriptor.queryPages[pageId].slice().buffer
        };
      },
      release() {}
    });
    const extraMat = new StandardMaterial();
    extraMat.is_unlit = true;
    extraMat.albedo_color = [0.2, 0.9, 0.3];
    const mapped = buildVirtualGeometrySceneSourceV1(
      descriptor,
      [{ hasAuthoredVertexColor: false, hasUv0: false, hasUv1: false, hasUv2: false, hasNormal: false, hasTangent: false }],
      [{
        assetIndex: 0,
        materialIndex: 0,
        flags: GPU_INSTANCE_FLAGS.DoubleSided,
        transform: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
      }],
      [extraMat]
    );
    const merged = mergeVirtualGeometryProductSceneSourcesV1([{
      source: mapped.source,
      productTableSlot: shard.productTableSlot,
      productGeneration: shard.productGeneration,
      assetReferenceBegin: shard.assetReferenceBegin
    }]);
    const modelFixture = await productModelFixture(merged, multiC.activeResidencies(), multiC);
    const extraScene = new Scene();
    extraScene.add(...modelFixture.instances);

    const extraCam = new PerspectiveCamera();
    extraCam.aspect = width / height;
    extraCam.fov = 45;
    extraCam.near = 0.1;
    extraCam.far = 100;
    extraCam.position.set(0, 0, 4);
    extraCam.lookAt({ x: 0, y: 0, z: 0 });
    extraCam.update();

    await rendererC.prepare(extraScene);
    for (let i = 0; i < 3; i++) {
      rendererC.render(extraScene, extraCam);
      await device.queue.onSubmittedWorkDone();
    }
    assert.ok(preparedVis, "Extra-root visibility must prepare");
    const extraWords = await readBufferU32(device, preparedVis.execution.refs, VIEW_GEOMETRY_CONTROL_BYTES);
    const extraControl = viewGeometryControlSnapshot(extraWords.buffer);
    assert.equal(extraControl.status, 0, "Irregular extra-root traversal must finish with status 0");
    assert.equal(extraControl.traversalDropped, 0, "Irregular extra-root traversal must drop 0 nodes");
    assert.equal(extraControl.visitedNodes, 5, `Irregular 3-root tree must visit all 5 nodes (got ${extraControl.visitedNodes})`);
    assert.equal(extraControl.groupTasks, 4, `Irregular 3-root tree must emit all 4 leaf groups (got ${extraControl.groupTasks})`);
    assert.equal(extraControl.selectedClusters, 4, `Irregular 3-root tree must select all 4 clusters (got ${extraControl.selectedClusters})`);
    extraRootStats = {
      visitedNodes: extraControl.visitedNodes,
      groupTasks: extraControl.groupTasks,
      selectedClusters: extraControl.selectedClusters
    };
  } finally {
    rendererC.destroy();
    multiC?.destroy();
  }

  // --- Part D: HZB Occlusion Prediction + Single-Frame HZB Recovery ---
  const rendererD = new Renderer({
    imageTextureKernels: kernels,
    enableVsm: false,
    enablePhysicalEnvironment: false,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    autoExposure: false,
    fixedExposure: 1
  });
  let hzbRecoveryStats;
  try {
    await rendererD.initialize();
    const device = rendererD.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    rendererD.resize(width, height);
    rendererD.fsr3_enabled = false;
    rendererD.bloom_enabled = false;
    rendererD.temporal_jitter_enabled = false;
    rendererD.packed_visibility_hzb_enabled = true;

    let preparedVis = null;
    const origPrepare = rendererD._visibilityFeature.prepare.bind(rendererD._visibilityFeature);
    rendererD._visibilityFeature.prepare = (...args) => {
      preparedVis = origPrepare(...args);
      return preparedVis;
    };
    let lastSurfaceOutput = null;
    const surface = rendererD._defaultViewState.surface;
    const origPrepareSurface = surface.prepareFrameNow.bind(surface);
    surface.prepareFrameNow = (frame, ...rest) => {
      lastSurfaceOutput = frame.output;
      return origPrepareSurface(frame, ...rest);
    };

    const occluderMat = new StandardMaterial();
    occluderMat.is_unlit = true;
    occluderMat.diffuse_color.set(0.15, 0.15, 0.15, 1);
    const targetMat = new StandardMaterial();
    targetMat.is_unlit = true;
    targetMat.diffuse_color.set(0.1, 0.9, 0.1, 1);

    const occluderGeom = makeBoxGeometry("hzb-occluder", 4.0, 4.0, 0.25);
    const targetGeom = makeBoxGeometry("hzb-target", 1.2, 1.2, 1.2);
    const occluderMesh = Mesh.from(occluderGeom, occluderMat, [
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -3, 1
    ]);
    const targetMesh = Mesh.from(targetGeom, targetMat, [
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -8, 1
    ]);

    const hzbScene = new Scene();
    hzbScene.add(occluderMesh, targetMesh);

    const hzbCam = new PerspectiveCamera();
    hzbCam.aspect = width / height;
    hzbCam.fov = 45;
    hzbCam.near = 0.5;
    hzbCam.far = 100;
    hzbCam.position.set(0, 0, 2);
    hzbCam.lookAt({ x: 0, y: 0, z: -8 });
    hzbCam.update();

    await rendererD.prepare(hzbScene);
    let occludedControl = null;
    const hzbStart = performance.now();
    let hzbFrames = 0;
    while (hzbFrames < 4 && performance.now() - hzbStart < 25000) {
      const prevFrame = rendererD.frame_count;
      rendererD.render(hzbScene, hzbCam);
      await device.queue.onSubmittedWorkDone();
      if (preparedVis !== null && rendererD.frame_count > prevFrame) {
        hzbFrames++;
        const words = await readBufferU32(device, preparedVis.execution.refs, VIEW_GEOMETRY_CONTROL_BYTES);
        occludedControl = viewGeometryControlSnapshot(words.buffer);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    assert.ok(occludedControl !== null, "HZB occluded scene must render at least 4 frames");
    assert.equal(occludedControl.status, 0, "HZB occluded frame must finish with status 0");
    assert.ok(
      occludedControl.predictedNodes > 0,
      `Foreground wall must trigger HZB node rejection on hidden target (predictedNodes=${occludedControl.predictedNodes})`
    );

    const occHdr = await readRgba16fTexture(device, lastSurfaceOutput, width, height);
    const cx = Math.floor(width * 0.5);
    const cy = Math.floor(height * 0.5);
    const occIdx = cy * occHdr.rowStrideU16 + cx * 4;
    const occR = decodeFloat16(occHdr.raw[occIdx]);
    const occG = decodeFloat16(occHdr.raw[occIdx + 1]);
    const occB = decodeFloat16(occHdr.raw[occIdx + 2]);
    assert.ok(
      occG < 0.3 && Math.abs(occR - occG) < 0.05,
      `Occluded center pixel must show dark grey occluder (rgb=${occR.toFixed(3)},${occG.toFixed(3)},${occB.toFixed(3)})`
    );

    // Move occluder off-screen on the very next frame; current-HZB recovery must immediately reveal the green target.
    occluderMesh.position.set(40, 0, -3);
    const beforeRec = rendererD.frame_count;
    while (rendererD.frame_count === beforeRec && performance.now() - hzbStart < 25000) {
      rendererD.render(hzbScene, hzbCam);
      await device.queue.onSubmittedWorkDone();
      if (rendererD.frame_count === beforeRec) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const recWords = await readBufferU32(device, preparedVis.execution.refs, VIEW_GEOMETRY_CONTROL_BYTES);
    const recControl = viewGeometryControlSnapshot(recWords.buffer);
    assert.equal(recControl.status, 0, "HZB recovery frame must finish with status 0");
    assert.ok(
      recControl.recoveredNodes > 0,
      `Disoccluded target must be recovered in the same frame via HZB recovery (recoveredNodes=${recControl.recoveredNodes})`
    );

    const recHdr = await readRgba16fTexture(device, lastSurfaceOutput, width, height);
    const idx = cy * recHdr.rowStrideU16 + cx * 4;
    const r = decodeFloat16(recHdr.raw[idx]);
    const g = decodeFloat16(recHdr.raw[idx + 1]);
    const b = decodeFloat16(recHdr.raw[idx + 2]);
    assert.ok(
      g > 0.5 && g > r * 2.0 && g > b * 3.0,
      `Disoccluded green target must be visible immediately with zero 1-frame blanking (rgb=${r.toFixed(3)},${g.toFixed(3)},${b.toFixed(3)})`
    );
    hzbRecoveryStats = {
      occludedPredictedNodes: occludedControl.predictedNodes,
      occludedCenterRgb: [Number(occR.toFixed(3)), Number(occG.toFixed(3)), Number(occB.toFixed(3))],
      recoveryPredictedNodes: recControl.predictedNodes,
      recoveredNodes: recControl.recoveredNodes,
      centerRgb: [Number(r.toFixed(3)), Number(g.toFixed(3)), Number(b.toFixed(3))]
    };
  } finally {
    rendererD.destroy();
  }

  // --- Part E: Deep BVH tree (hierarchyMaxDepth = 14 > 12) lazy deepFallback compile & GPU execution ---
  const rendererE = new Renderer({
    imageTextureKernels: kernels,
    enableVsm: false,
    enablePhysicalEnvironment: false,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    autoExposure: false,
    fixedExposure: 1
  });
  let deepTreeStats;
  let multiE;
  try {
    await rendererE.initialize();
    const device = rendererE.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    rendererE.resize(width, height);
    rendererE.fsr3_enabled = false;
    rendererE.bloom_enabled = false;
    rendererE.temporal_jitter_enabled = false;
    rendererE.packed_visibility_hzb_enabled = false;

    let preparedVis = null;
    const origPrepare = rendererE._visibilityFeature.prepare.bind(rendererE._visibilityFeature);
    rendererE._visibilityFeature.prepare = (...args) => {
      preparedVis = origPrepare(...args);
      return preparedVis;
    };

    const deepDepth = 14;
    const { descriptor, page } = deepProductFixture(deepDepth);
    for (let g = 0; g <= deepDepth; g++) {
      new DataView(page.buffer, page.byteOffset + g * TRIANGLE_PRODUCT_PAYLOAD_BYTES).setFloat32(
        40,
        3.4028234663852886e38,
        true
      );
    }
    attachTriangleQuerySection(descriptor, page);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", page)).subarray(0, 16);
    descriptor.pageRecords.set(hash);
    multiE = new GeometryProductMultiRuntimeV1(device, { slotCapacity: 1 });
    const shard = await multiE.load({
      descriptor,
      async readPage(pageId) {
        return {
          productId: descriptor.productId,
          revision: 0,
          pageId,
          decodedHash128: hash,
          decodedPageHash128: hash,
          bytes: page.slice().buffer,
          queryBytes: descriptor.queryPages[pageId].slice().buffer
        };
      },
      release() {}
    });
    const deepMat = new StandardMaterial();
    deepMat.is_unlit = true;
    deepMat.diffuse_color.set(0.2, 0.5, 0.9, 1);
    const mapped = buildVirtualGeometrySceneSourceV1(
      descriptor,
      [{ hasAuthoredVertexColor: false, hasUv0: false, hasUv1: false, hasUv2: false, hasNormal: false, hasTangent: false }],
      [{
        assetIndex: 0,
        materialIndex: 0,
        flags: GPU_INSTANCE_FLAGS.DoubleSided,
        transform: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
      }],
      [deepMat]
    );
    const merged = mergeVirtualGeometryProductSceneSourcesV1([{
      source: mapped.source,
      productTableSlot: shard.productTableSlot,
      productGeneration: shard.productGeneration,
      assetReferenceBegin: shard.assetReferenceBegin
    }]);
    const modelFixture = await productModelFixture(merged, multiE.activeResidencies(), multiE);
    const deepScene = new Scene();
    deepScene.add(...modelFixture.instances);

    const deepCam = new PerspectiveCamera();
    deepCam.aspect = width / height;
    deepCam.fov = 45;
    deepCam.near = 0.1;
    deepCam.far = 100;
    deepCam.position.set(0, 0, 4);
    deepCam.lookAt({ x: 0, y: 0, z: 0 });
    deepCam.update();

    await rendererE.prepare(deepScene);
    const deepStart = performance.now();
    let deepFrames = 0;
    while (deepFrames < 3 && performance.now() - deepStart < 25000) {
      const prev = rendererE.frame_count;
      rendererE.render(deepScene, deepCam);
      await device.queue.onSubmittedWorkDone();
      if (preparedVis !== null && rendererE.frame_count > prev) {
        deepFrames++;
      } else {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    assert.ok(preparedVis, "Deep-tree visibility must prepare");
    const deepWords = await readBufferU32(device, preparedVis.execution.refs, VIEW_GEOMETRY_CONTROL_BYTES);
    const deepControl = viewGeometryControlSnapshot(deepWords.buffer);
    assert.equal(deepControl.status, 0, "Deep BVH (>12 levels) traversal must finish with status 0");
    assert.equal(deepControl.traversalDropped, 0, "Deep BVH (>12 levels) traversal must drop 0 nodes");
    assert.equal(
      deepControl.visitedNodes,
      2 * deepDepth + 1,
      `Deep BVH (depth=${deepDepth}) must visit all ${2 * deepDepth + 1} nodes via traverse_deep_bvh_fallback (got ${deepControl.visitedNodes})`
    );
    assert.equal(
      deepControl.groupTasks,
      deepDepth + 1,
      `Deep BVH (depth=${deepDepth}) must emit all ${deepDepth + 1} leaf groups (got ${deepControl.groupTasks})`
    );
    assert.equal(
      deepControl.selectedClusters,
      deepDepth + 1,
      `Deep BVH (depth=${deepDepth}) must select all ${deepDepth + 1} clusters (got ${deepControl.selectedClusters})`
    );
    deepTreeStats = {
      depth: deepDepth,
      visitedNodes: deepControl.visitedNodes,
      groupTasks: deepControl.groupTasks,
      selectedClusters: deepControl.selectedClusters
    };
  } finally {
    rendererE.destroy();
    multiE?.destroy();
  }

  assert.deepEqual(errors, [], `Zero GPU validation/uncaptured errors expected: ${errors.join("; ")}`);
  return {
    passed: true,
    offscreenShadowStats,
    scaleStats,
    extraRootStats,
    hzbRecoveryStats,
    deepTreeStats
  };
}
