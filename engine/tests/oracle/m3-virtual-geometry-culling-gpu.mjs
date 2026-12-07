import { quantizeSourcePositionsV5 } from "../helpers/v5-position-quantize.mjs";
import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { DrawSide, TransparencyMode } from "../../.test-dist/material/enums.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { DirectionalLight } from "../../.test-dist/light/DirectionalLight.js";
import { viewGeometryControlSnapshot, VIEW_GEOMETRY_CONTROL_BYTES } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";

function createUvSphereGeometry(id, rings = 20, segments = 28, radius = 0.65) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  for (let y = 0; y <= rings; y++) {
    const v = y / rings;
    const phi = v * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let x = 0; x <= segments; x++) {
      const u = x / segments;
      const theta = u * Math.PI * 2;
      const nx = -Math.cos(theta) * sinPhi;
      const ny = cosPhi;
      const nz = Math.sin(theta) * sinPhi;
      positions.push(nx * radius, ny * radius, nz * radius);
      normals.push(nx, ny, nz);
      uvs.push(u, v);
    }
  }
  const stride = segments + 1;
  for (let y = 0; y < rings; y++) {
    for (let x = 0; x < segments; x++) {
      const a = y * stride + x;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  return {
    positions: new Float32Array(positions),
    indices: new Uint32Array(indices),
    geometry: new Geometry({
      sourceId: id,
      indices: new Uint32Array(indices),
      attributes: [
        { semantic: "position", componentCount: 3, data: new Float32Array(positions) },
        { semantic: "normal", componentCount: 3, data: new Float32Array(normals) },
        { semantic: "uv", componentCount: 2, data: new Float32Array(uvs) }
      ]
    })
  };
}

export async function runM3VirtualGeometryCullingGpu() {
  const errors = [];
  const resources = [];

  const sphere = createUvSphereGeometry("m3-culling-sphere", 22, 32, 0.7);
  const opaqueMat = new StandardMaterial();
  opaqueMat.albedo_color = [0.78, 0.74, 0.68];
  opaqueMat.roughness = 0.45;

  const doubleMat = new StandardMaterial();
  doubleMat.albedo_color = [0.45, 0.72, 0.85];
  doubleMat.roughness = 0.35;
  doubleMat.draw_side = DrawSide.Double;

  const glassMat = new StandardMaterial();
  glassMat.diffuse_color.set(0.85, 0.35, 0.25, 0.45);
  glassMat.transparency_mode = TransparencyMode.Transparent;

  const scene = new Scene();
  const sun = new DirectionalLight();
  sun.position.set(5, 8, 5);
  sun.lookAt({ x: 0, y: 0, z: -3 });
  sun.casts_shadow = true;
  scene.add(sun);

  const opaqueSingleMatrices = [];
  const opaqueDoubleMatrices = [];
  // Near spheres (cluster cone culling + backface micro-culling), mirrored spheres (det < 0),
  // frustum-edge spheres, and distant tiny spheres (between-pixel-centers subpixel culling).
  for (let i = 0; i < 28; i++) {
    const row = Math.floor(i / 7);
    const col = i % 7;
    const distant = row === 3;
    const scale = distant ? 0.015 : 0.85 + (i % 3) * 0.2;
    const mirror = i % 2 === 1 ? -1 : 1;
    const sx = scale * mirror;
    const sy = scale * (i % 3 === 0 ? 1.25 : 0.9);
    const sz = scale * 1.1;
    const tx = (col - 3) * (distant ? 0.35 : 1.55);
    const ty = (row - 1.2) * (distant ? 0.35 : 1.35);
    const tz = distant ? -24.0 : -2.5 - row * 2.2;
    const matrix = [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, tx, ty, tz, 1];
    const isDouble = i % 6 === 5;
    scene.add(Mesh.from(sphere.geometry, isDouble ? doubleMat : opaqueMat, matrix));
    if (isDouble) opaqueDoubleMatrices.push(matrix);
    else opaqueSingleMatrices.push(matrix);
  }
  // Add transparent instances to verify shared FrameInstances + single-traversal memoization.
  for (let i = 0; i < 4; i++) {
    const matrix = [0.55, 0, 0, 0, 0, 0.55, 0, 0, 0, 0, 0.55, 0, (i - 1.5) * 1.4, 0.1, -1.8, 1];
    scene.add(Mesh.from(sphere.geometry, glassMat, matrix));
  }

  const camera = new PerspectiveCamera(55, 512 / 288, 0.1, 120);
  camera.position.set(0, 0.3, 4.2);
  camera.lookAt({ x: 0, y: -0.1, z: -3.5 });
  camera.update();

  const renderer = new Renderer({
    imageTextureKernels: await evaluationImageKernels(),
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    autoExposure: false,
    fixedExposure: 1
  });

  let device = null;
  try {
    await renderer.initialize();
    device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    const makeBuffer = (size, usage) => {
      const buf = device.createBuffer({ size, usage });
      resources.push(buf);
      return buf;
    };
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.packed_visibility_sse_threshold = 0.0001;

    // Independent raw source hardware rasterizer reference for exact Q0 pixel coverage check.
    const refVb = makeBuffer(sphere.positions.byteLength, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
    // Decision (a): reference rasterizes the source snapped to the cooker's V5 lattice.
    device.queue.writeBuffer(refVb, 0, quantizeSourcePositionsV5(sphere.positions));
    const refIb = makeBuffer(sphere.indices.byteLength, GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(refIb, 0, sphere.indices);
    const makeInstanceVb = (list) => {
      // Flip winding via index buffer for negative determinant instances, or draw per-sign.
      const data = new Float32Array(Math.max(1, list.length) * 16);
      list.forEach((m, idx) => data.set(m, idx * 16));
      const buf = makeBuffer(data.byteLength, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
      device.queue.writeBuffer(buf, 0, data);
      return buf;
    };
    const posSingle = opaqueSingleMatrices.filter((m) => m[0] * m[5] * m[10] > 0);
    const negSingle = opaqueSingleMatrices.filter((m) => m[0] * m[5] * m[10] < 0);
    const posSingleVb = makeInstanceVb(posSingle);
    const negSingleVb = makeInstanceVb(negSingle);
    const doubleVb = makeInstanceVb(opaqueDoubleMatrices);
    const vpUniform = makeBuffer(64, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);

    const refModule = device.createShaderModule({
      code: `
@group(0) @binding(0) var<uniform> vp: mat4x4f;
@vertex fn vs(@location(0) p: vec3f, @location(1) c0: vec4f, @location(2) c1: vec4f,
  @location(3) c2: vec4f, @location(4) c3: vec4f) -> @builtin(position) vec4f {
  return vp * (mat4x4f(c0, c1, c2, c3) * vec4f(p, 1.0));
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) f32 { return p.z; }`
    });
    const makeRefPipeline = (cullMode, frontFace = "ccw") =>
      device.createRenderPipelineAsync({
        layout: "auto",
        vertex: {
          module: refModule,
          entryPoint: "vs",
          buffers: [
            { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] },
            {
              arrayStride: 64,
              stepMode: "instance",
              attributes: [0, 1, 2, 3].map((i) => ({ shaderLocation: 1 + i, offset: i * 16, format: "float32x4" }))
            }
          ]
        },
        fragment: { module: refModule, entryPoint: "fs", targets: [{ format: "r32float" }] },
        primitive: { topology: "triangle-list", cullMode, frontFace },
        depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" }
      });
    const refBackCcw = await makeRefPipeline("back", "ccw");
    const refBackCw = await makeRefPipeline("back", "cw");
    const refNone = await makeRefPipeline("none", "ccw");
    const refGroupCcw = device.createBindGroup({
      layout: refBackCcw.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: vpUniform } }]
    });
    const refGroupCw = device.createBindGroup({
      layout: refBackCw.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: vpUniform } }]
    });
    const refGroupNone = device.createBindGroup({
      layout: refNone.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: vpUniform } }]
    });

    let preparedVisibility = null;
    const origPrepare = renderer._visibilityFeature.prepare.bind(renderer._visibilityFeature);
    renderer._visibilityFeature.prepare = (...args) => {
      preparedVisibility = origPrepare(...args);
      return preparedVisibility;
    };

    const surface = renderer._defaultViewState.surface;
    let lastSurfaceFrame = null;
    const origPrepareSurface = surface.prepareFrameNow.bind(surface);
    surface.prepareFrameNow = (frame, ...rest) => {
      lastSurfaceFrame = frame;
      return origPrepareSurface(frame, ...rest);
    };

    await renderer.prepare(scene);

    const runResolution = async (width, height) => {
      renderer.resize(width, height);
      camera.aspect = width / height;
      camera.update();
      device.queue.writeBuffer(vpUniform, 0, new Float32Array(camera.viewProjectionMatrix));

      // Settle streaming to LOD0 so source reference and VG cut match identically.
      const start = performance.now();
      let settled = 0;
      while (settled < 3 && performance.now() - start < 25000) {
        renderer.render(scene, camera);
        await new Promise((resolve) => setTimeout(resolve, 10));
        settled = renderer.sceneRefinementEvidence(scene).phase === "view-settled" ? settled + 1 : 0;
      }
      assert.equal(settled, 3, `LOD0 streaming must settle at ${width}x${height}`);
      const keyStride = Math.ceil((width * 8) / 256) * 256;
      const depthStride = Math.ceil((width * 4) / 256) * 256;

      const captureMode = async (coneOverride) => {
        const execution = preparedVisibility.execution;
        const origBegin = execution.begin.bind(execution);
        execution.begin = (cmd, frame) =>
          origBegin(cmd, coneOverride === undefined ? frame : { ...frame, coneEnabled: coneOverride });

        const passLabels = [];
        const origCreateEncoder = device.createCommandEncoder.bind(device);
        let capturedReads = null;
        const refTex = device.createTexture({
          size: [width, height],
          format: "r32float",
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
        });
        const refDepth = device.createTexture({
          size: [width, height],
          format: "depth32float",
          usage: GPUTextureUsage.RENDER_ATTACHMENT
        });
        const keyRead = makeBuffer(keyStride * height, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
        const depthRead = makeBuffer(depthStride * height, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
        const refRead = makeBuffer(depthStride * height, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
        const controlRead = makeBuffer(VIEW_GEOMETRY_CONTROL_BYTES, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);

        const origEncodeSurface = surface.encode.bind(surface);
        const origEncodeGBuffer = surface.encodeGBuffer.bind(surface);
        const captureAfterSurface = (encoder) => {
          if (capturedReads) return;
          const rp = encoder.beginRenderPass({
            colorAttachments: [{ view: refTex.createView(), loadOp: "clear", storeOp: "store" }],
            depthStencilAttachment: {
              view: refDepth.createView(),
              depthLoadOp: "clear",
              depthStoreOp: "store",
              depthClearValue: 0
            }
          });
          rp.setVertexBuffer(0, refVb);
          rp.setIndexBuffer(refIb, "uint32");
          if (posSingle.length) {
            rp.setPipeline(refBackCcw);
            rp.setBindGroup(0, refGroupCcw);
            rp.setVertexBuffer(1, posSingleVb);
            rp.drawIndexed(sphere.indices.length, posSingle.length);
          }
          if (negSingle.length) {
            rp.setPipeline(refBackCw);
            rp.setBindGroup(0, refGroupCw);
            rp.setVertexBuffer(1, negSingleVb);
            rp.drawIndexed(sphere.indices.length, negSingle.length);
          }
          if (opaqueDoubleMatrices.length) {
            rp.setPipeline(refNone);
            rp.setBindGroup(0, refGroupNone);
            rp.setVertexBuffer(1, doubleVb);
            rp.drawIndexed(sphere.indices.length, opaqueDoubleMatrices.length);
          }
          rp.end();
          encoder.copyTextureToBuffer(
            { texture: lastSurfaceFrame.visibility },
            { buffer: keyRead, bytesPerRow: keyStride },
            [width, height]
          );
          encoder.copyTextureToBuffer(
            { texture: lastSurfaceFrame.depth, aspect: "depth-only" },
            { buffer: depthRead, bytesPerRow: depthStride },
            [width, height]
          );
          encoder.copyTextureToBuffer(
            { texture: refTex },
            { buffer: refRead, bytesPerRow: depthStride },
            [width, height]
          );
          encoder.copyBufferToBuffer(execution.refs, 0, controlRead, 0, VIEW_GEOMETRY_CONTROL_BYTES);
          capturedReads = { keyRead, depthRead, refRead, controlRead };
        };
        surface.encode = (encoder) => {
          origEncodeSurface(encoder);
          captureAfterSurface(encoder);
        };
        surface.encodeGBuffer = (encoder) => {
          origEncodeGBuffer(encoder);
          captureAfterSurface(encoder);
        };

        device.createCommandEncoder = (...encArgs) => {
          const enc = origCreateEncoder(...encArgs);
          const origBeginCompute = enc.beginComputePass.bind(enc);
          enc.beginComputePass = (desc) => {
            if (desc?.label) passLabels.push(desc.label);
            return origBeginCompute(desc);
          };
          return enc;
        };

        try {
          renderer.render(scene, camera);
          await device.queue.onSubmittedWorkDone();
        } finally {
          device.createCommandEncoder = origCreateEncoder;
          surface.encode = origEncodeSurface;
          surface.encodeGBuffer = origEncodeGBuffer;
          execution.begin = origBegin;
        }
        assert.ok(capturedReads, "frame must capture visibility/depth/control buffers");
        await Promise.all(Object.values(capturedReads).map((b) => b.mapAsync(GPUMapMode.READ)));
        const keys = new Uint32Array(keyRead.getMappedRange().slice(0));
        const depth = new Float32Array(depthRead.getMappedRange().slice(0));
        const ref = new Float32Array(refRead.getMappedRange().slice(0));
        const control = viewGeometryControlSnapshot(controlRead.getMappedRange().slice(0));
        Object.values(capturedReads).forEach((b) => b.unmap());
        refTex.destroy();
        refDepth.destroy();
        return { keys, depth, ref, control, passLabels };
      };

      const withoutCone = await captureMode(false);
      const withCone = await captureMode(true);

      // 1. Q0 pixel-exact coverage parity against independent source rasterizer AND between cone off/on.
      let missingVsSource = 0;
      let extraVsSource = 0;
      let keyMismatches = 0;
      let maxDepthDiff = 0;
      let coveredPixels = 0;
      const keyWordsPerRow = keyStride / 4;
      const depthFloatsPerRow = depthStride / 4;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const dCone = withCone.depth[y * depthFloatsPerRow + x];
          const dNoCone = withoutCone.depth[y * depthFloatsPerRow + x];
          const dRef = withCone.ref[y * depthFloatsPerRow + x];
          const hitCone = dCone > 0;
          const hitRef = dRef > 0;
          if (hitRef) coveredPixels++;
          if (hitRef && !hitCone) missingVsSource++;
          if (!hitRef && hitCone) extraVsSource++;
          if (hitRef && hitCone) {
            maxDepthDiff = Math.max(maxDepthDiff, Math.abs(dCone - dRef));
          }
          const kCone0 = withCone.keys[y * keyWordsPerRow + x * 2];
          const kCone1 = withCone.keys[y * keyWordsPerRow + x * 2 + 1];
          const kNo0 = withoutCone.keys[y * keyWordsPerRow + x * 2];
          const kNo1 = withoutCone.keys[y * keyWordsPerRow + x * 2 + 1];
          if (kCone0 !== kNo0 || kCone1 !== kNo1 || dCone !== dNoCone) {
            keyMismatches++;
          }
        }
      }
      assert.ok(coveredPixels > 2000, "scene must cover thousands of pixels");
      assert.equal(missingVsSource, 0, `zero missing pixels vs source raster at ${width}x${height}`);
      assert.equal(extraVsSource, 0, `zero extra pixels vs source raster at ${width}x${height}`);
      assert.ok(maxDepthDiff < 2e-5, `depth matches source raster within f32 precision (${maxDepthDiff})`);
      assert.equal(keyMismatches, 0, `cone culling preserves 100% identical VisibilityKey & depth at ${width}x${height}`);

      // 2. Verify cluster cone culling actually culled geometry and Wave 4 retired packet emission!
      assert.equal(withCone.control.status, 0);
      assert.equal(withCone.control.transformedVertices, 0);
      assert.equal(withCone.control.emittedVertices, 0);
      assert.ok(
        withCone.control.selectedClusters > 0 &&
          withCone.control.selectedClusters < withoutCone.control.selectedClusters,
        `cluster cone culling must reduce selectedClusters (${withCone.control.selectedClusters} < ${withoutCone.control.selectedClusters})`
      );

      // 3. Verify M3 multi-domain execution convergence invariants!
      const execution = preparedVisibility.execution;
      assert.ok(execution.transparent, "transparent ViewGeometryExecution must exist");
      assert.ok(preparedVisibility.shadowGeometry, "shadowGeometry must exist");
      assert.equal(
        execution.transparent.instances,
        execution.instances,
        "transparent ViewGeometryExecution must share main FrameInstances buffer"
      );
      assert.equal(
        preparedVisibility.shadowGeometry.execution.instances,
        execution.instances,
        "shadow ViewGeometryExecution must share main FrameInstances buffer"
      );
      const countLabel = (label) => withCone.passLabels.filter((l) => l === label).length;
      assert.equal(
        countLabel("Geometry/frozen instance transforms"),
        1,
        "frozen instance transforms must execute exactly once per frame across main + transparent + shadow"
      );
      assert.equal(
        countLabel("Geometry/publish compact ref window"),
        0,
        "single-window direct refs must emit zero 246 publish_window passes"
      );
      assert.equal(
        countLabel("HZB/recovered-depth work"),
        0,
        "HZB conditional recovery dispatch must be fused into HZB/compute-pyramid (zero 253 passes)"
      );
      return {
        width,
        height,
        coveredPixels,
        selectedClustersNoCone: withoutCone.control.selectedClusters,
        selectedClustersWithCone: withCone.control.selectedClusters,
        emittedTriangles: withCone.control.emittedTriangles,
        culledTriangles: withCone.control.culledTriangles,
        computePasses: withCone.passLabels.length
      };
    };

    const res512 = await runResolution(512, 288);
    const resNpot = await runResolution(479, 271);
    assert.deepEqual(errors, []);

    const accountingBefore = renderer.graphics.resource_accounting.snapshot();
    assert.ok(
      (accountingBefore.owners.ViewGeometryExecution?.buffer ?? 0) > 0,
      "ViewGeometryExecution must report live buffer bytes before destroy"
    );
    renderer.destroy();
    const accountingAfter = renderer.graphics.resource_accounting.snapshot();
    assert.equal(
      accountingAfter.owners.ViewGeometryExecution?.buffer ?? 0,
      0,
      "all ViewGeometryExecution buffers released on destroy"
    );
    assert.equal(
      accountingAfter.owners.HierarchicalZBuffer?.buffer ?? 0,
      0,
      "all HZB buffers released on destroy"
    );

    return { passed: true, res512, resNpot };
  } finally {
    for (const r of resources) r.destroy();
    if (device) await device.queue.onSubmittedWorkDone();
    renderer.destroy();
  }
}
