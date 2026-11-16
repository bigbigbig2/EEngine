import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { WORLD_INSTANCE_STRIDE, WORLD_INSTANCE_HEADER_BYTES } from "../../.test-dist/gpu/WorldInstanceAbi.js";
import { viewInstanceWorld } from "../../.test-dist/gpu/WorldInstanceArena.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_OFFSETS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { VIEW_GEOMETRY_CONTROL_BYTES } from "../../.test-dist/gpu/ViewGeometryAbi.js";

const W = 256,
  H = 192;
const matrix = (x, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, z, 1];
const rec2020 = (c) =>
  [
    [0.627404, 0.329282, 0.0433136],
    [0.069097, 0.91954, 0.0113612],
    [0.0163916, 0.0880132, 0.895595]
  ].map((row) => row.reduce((s, v, i) => s + v * c[i], 0));

/** Actual publication/work/native material/OIT/FSR. Analytic planar inputs give
 * independent source-over references; no sorted production rendering path. */
export async function runTransparencyQualityGpu() {
  return runQualityGpu();
}

export async function runTransparencyQualityPortableGpu() {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  assert.ok(adapter);
  const requiredFeatures = [
    "core-features-and-limits",
    "indirect-first-instance",
    "texture-formats-tier1",
    "texture-compression-bc",
    "float32-blendable"
  ];
  requiredFeatures.forEach((feature) => assert.ok(adapter.features.has(feature), feature));
  const device = await adapter.requestDevice({
    requiredFeatures,
    requiredLimits: { maxStorageBuffersPerShaderStage: 16 }
  });
  assert.equal(device.features.has("primitive-index"), false);
  try {
    const result = await runQualityGpu({ adapter, device });
    return { ...result, provokingVertices: true };
  } finally {
    device.destroy();
  }
}

async function runQualityGpu(initializeOptions = {}) {
  const renderer = new Renderer({
    enableVsm: false,
    autoExposure: false,
    fixedExposure: 1,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    surfelGi: { enabled: false },
    frameGeometry: { maxBytes: 262144 },
    imageTextureKernels: await evaluationImageKernels()
  });
  const scene = new Scene();
  scene.physical_environment.setSource("none");
  scene.physical_environment.setSolarEnabled(false);
  const geometry = new Geometry({
    sourceId: "transparent-review-panel",
    indices: [0, 1, 2, 0, 2, 3],
    attributes: [
      {
        semantic: "position",
        componentCount: 3,
        data: new Float32Array([-1, -0.8, 0, 1, -0.8, 0, 1, 0.8, 0, -1, 0.8, 0])
      },
      { semantic: "normal", componentCount: 3, data: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]) }
    ]
  });
  const errors = [],
    cases = [],
    images = [];
  const materials = Array.from({ length: 3 }, (_, i) => {
    const m = new StandardMaterial();
    m.is_unlit = true;
    m.draw_side = 1;
    m.transparency_mode = 2;
    m.diffuse_color.set(
      ...[
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1]
      ][i],
      0.9
    );
    return m;
  });
  const panels = materials.map((m, i) => Mesh.from(geometry, m, matrix(0, 0.2 - i * 0.2)));
  scene.add(...panels);
  let target;
  try {
    await renderer.initialize({
      ...initializeOptions,
      context: new OffscreenCanvas(W, H).getContext("webgpu")
    });
    renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    renderer.resize(W, H);
    renderer.bloom_enabled = false;
    renderer.fsr3_enabled = false;
    target = renderer.device.createTexture({
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    const camera = new PerspectiveCamera({ aspect: W / H });
    camera.position.set(0, 0, 3);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
    const view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: true });
    const draw = async (n = 1) => {
      const finish = renderer.frame_count + n,
        deadline = performance.now() + 60000;
      while (renderer.frame_count < finish) {
        assert.ok(performance.now() < deadline, "frame timeout");
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 5));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
    };
    await renderer.prepare(scene);
    await draw(3);
    const copy = (command, texture, format) => {
      const row = W * (format === "rgba32float" ? 16 : format === "rgba16float" ? 8 : 4);
      const buffer = renderer.device.createBuffer({
        size: row * H,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      command.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: row }, [W, H]);
      return { buffer, format, row };
    };
    const unpack = async (read) => {
      await read.buffer.mapAsync(GPUMapMode.READ);
      const bytes = read.buffer.getMappedRange().slice(0);
      read.buffer.unmap();
      read.buffer.destroy();
      return read.format === "rgba8unorm"
        ? new Uint8Array(bytes)
        : read.format === "rgba16float"
          ? Float32Array.from(new Uint16Array(bytes), decodeFloat16)
          : new Float32Array(bytes);
    };
    let finalReads = [],
      captureFinal = false;
    const resolve = renderer._environmentResolve,
      add = resolve.addToGraph;
    resolve.addToGraph = function (graph, input) {
      const output = add.call(this, graph, input);
      const tap = graph.add("quality read FinalHDR", {}, (_, resources, context) => {
        if (captureFinal) {
          const t = resources.get(output);
          finalReads.push(copy(context.encoder.gpu_encoder, t.gpu_texture ?? t, "rgba16float"));
        }
      });
      tap.read(output);
      tap.make_side_effect();
      return output;
    };
    // Rebuild once so the diagnostic graph reads the actual production Resolve.
    view.configure({ fixedExposure: 1 });
    let requireMultiWindow = false;
    const capture = async () => {
      const owner = [...renderer.viewStates.values()].find((s) => !s.stopped);
      const encode = owner.transparency.encode,
        reads = [],
        packetReads = [];
      owner.transparency.encode = function (command, frame) {
        const execution = frame.execution;
        const packets = execution.encodePackets;
        const phases = [];
        const readBuffer = (source) => {
          const buffer = renderer.device.createBuffer({
            size: source.size,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
          });
          command.gpu_encoder.copyBufferToBuffer(source, 0, buffer, 0, source.size);
          return buffer;
        };
        if (requireMultiWindow) {
          execution.encodePackets = function (context, consume) {
            const windows = [];
            phases.push(windows);
            return packets.call(this, context, (first) => {
              consume(first);
              windows.push(readBuffer(this.refs));
            });
          };
        }
        try {
          encode.call(this, command, frame);
          if (requireMultiWindow) packetReads.push({ phases, instances: readBuffer(viewInstanceWorld(execution.instances)) });
        } finally {
          execution.encodePackets = packets;
        }
        reads.push([
          copy(command.gpu_encoder, frame.accumulation, "rgba32float"),
          copy(command.gpu_encoder, frame.reveal, "r32float"),
          ...(frame.nearColor ? [copy(command.gpu_encoder, frame.nearColor, "rgba16float")] : [])
        ]);
      };
      captureFinal = true;
      finalReads = [];
      try {
        await draw();
      } finally {
        owner.transparency.encode = encode;
        captureFinal = false;
      }
      let last;
      for (const pair of reads) last = await Promise.all(pair.map(unpack));
      for (const packet of packetReads) {
        const instances = new DataView(
          (await unpack({ buffer: packet.instances, format: "r32uint" })).buffer
        );
        assert.equal(packet.phases.length, 2, "complete insertion phase precedes complete shading phase");
        const selected = [];
        for (const windows of packet.phases) {
          assert.ok(windows.length > 1, "130 visible clusters must span bounded packets");
          const slots = [];
          for (const buffer of windows) {
            await buffer.mapAsync(GPUMapMode.READ);
            const words = new Uint32Array(buffer.getMappedRange());
            assert.equal(words[1], 0, "no capacity/descriptor failure in any packet window");
            assert.ok(words[2] > 0, "window has a live generation");
            for (let i = 0; i < words[0]; i++) {
              const slot = words[VIEW_GEOMETRY_CONTROL_BYTES / 4 + i * 2];
              const flags = instances.getUint32(
                WORLD_INSTANCE_HEADER_BYTES + slot * WORLD_INSTANCE_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.flags,
                true
              );
              assert.ok(flags & GPU_INSTANCE_FLAGS.Transparent, "only BLEND enters a forward packet");
              slots.push(slot);
            }
            buffer.unmap();
            buffer.destroy();
          }
          assert.equal(slots.length, 130, "all exact transparent clusters survive every window");
          assert.equal(new Set(slots).size, 130, "each transparent instance appears exactly once per phase");
          selected.push(slots.sort((a, b) => a - b));
        }
        assert.deepEqual(selected[0], selected[1], "both global OIT phases use the same exact cut");
      }
      let final;
      for (const read of finalReads) final = await unpack(read);
      const e = renderer.device.createCommandEncoder(),
        out = copy(e, target, "rgba8unorm");
      renderer.device.queue.submit([e.finish()]);
      return {
        accum: last?.[0] ?? new Float32Array(W * H * 4),
        reveal: last?.[1] ?? new Float32Array(W * H).fill(1),
        near: last?.[2],
        final,
        display: await unpack(out)
      };
    };
    const image = async (name, bytes) => {
      const canvas = new OffscreenCanvas(W, H);
      canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(bytes), W, H), 0, 0);
      const png = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
      let binary = "";
      for (let i = 0; i < png.length; i += 8192) binary += String.fromCharCode(...png.subarray(i, i + 8192));
      images.push({ name, png: btoa(binary) });
    };
    for (const alpha of [0.5, 0.9, 0.99, 1]) {
      materials.forEach((m) => (m.diffuse_color.a = alpha));
      await renderer.prepare(scene);
      await draw(2);
      assert.equal(renderer._graphics.render_world.runtime(scene).nativeMaterials.hasTransparency, alpha < 1);
      const result = await capture(),
        p = (H / 2) * W + W / 2,
        a = [...result.accum.slice(p * 4, p * 4 + 4)],
        r = result.reveal[p];
      const actual = result.final
        ? [...result.final.slice(p * 4, p * 4 + 3)]
        : result.near
          ? [...result.near.slice(p * 4, p * 4 + 3)]
          : a.slice(0, 3).map((v) => ((1 - r) * v) / a[3]);
      const source = [alpha, (1 - alpha) * alpha, (1 - alpha) ** 2 * alpha];
      const expected = rec2020(source);
      cases.push({ alpha, actual, expected, error: actual.map((v, i) => v - expected[i]), reveal: r });
      actual.forEach((v, i) =>
        assert.ok(
          Number.isFinite(v) && Math.abs(v - expected[i]) < 0.004,
          `high alpha source-over channel ${i}: ${v} vs ${expected[i]}`
        )
      );
      await image(`layers-alpha-${alpha}`, result.display);
    }
    // Intersecting planes reverse their depth order across the image.
    materials.forEach((m) => (m.diffuse_color.a = 0.95));
    panels[0].setLocalMatrix([0.8, 0, 0.6, 0, 0, 1, 0, 0, -0.6, 0, 0.8, 0, 0, 0, 0, 1]);
    panels[1].setLocalMatrix([0.8, 0, -0.6, 0, 0, 1, 0, 0, 0.6, 0, 0.8, 0, 0, 0, 0, 1]);
    panels[2].setLocalMatrix(matrix(0, -0.4));
    await renderer.prepare(scene);
    await draw(2);
    const crossing = await capture();
    await image("high-alpha-crossing", crossing.display);
    const heat = new Uint8Array(W * H * 4);
    let tested = 0,
      maximum = 0,
      sum = 0;
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const dx = ((((x + 0.5) / W) * 2 - 1) * Math.tan(Math.PI / 8) * W) / H;
        const dy = (1 - ((y + 0.5) / H) * 2) * Math.tan(Math.PI / 8);
        const hits = [0.75, -0.75, null].map((slope, i) => {
          const t = slope === null ? 3.4 : 3 / (1 + slope * dx);
          const localX = (t * dx) / (i < 2 ? 0.8 : 1),
            localY = t * dy;
          return {
            i,
            t,
            inside: Math.abs(localX) < 0.98 && Math.abs(localY) < 0.78,
            edge: Math.abs(Math.abs(localX) - 1) < 0.02 || Math.abs(Math.abs(localY) - 0.8) < 0.02
          };
        });
        // Exclude mathematical silhouette/intersection discontinuities; assess
        // all remaining actual opaque-free pixels against independent ray/planes.
        if (hits.some((h) => h.edge) || Math.abs(x - W / 2) < 3) continue;
        const ordered = hits.filter((h) => h.inside).sort((a, b) => a.t - b.t);
        const expected = rec2020(
          ordered.reduceRight(
            (color, h) => color.map((v, i) => 0.95 * Number(i === h.i) + 0.05 * v),
            [0, 0, 0]
          )
        );
        const at = (y * W + x) * 4;
        const error = Math.max(...expected.map((v, i) => Math.abs(crossing.final[at + i] - v)));
        assert.ok(
          error < 0.004,
          `analytic crossing ${x},${y} error ${error}; actual=${[...crossing.final.slice(at, at + 4)]}; expected=${expected}; hits=${JSON.stringify(hits)}`
        );
        maximum = Math.max(maximum, error);
        sum += error;
        tested++;
        heat.set([Math.min(255, Math.round(error * 25500)), 0, 0, 255], at);
      }
    await image("crossing-linear-error-100x", heat);
    cases.push({
      name: "crossing per-pixel ray-plane reference",
      pixels: tested,
      maxLinearError: maximum,
      meanLinearError: sum / tested,
      excluded: "2% silhouette guard and 6px intersection strip; includes empty background"
    });
    for (const x of [100, 156]) {
      const p = 96 * W + x,
        first = x < 128 ? 1 : 0,
        second = 1 - first;
      const source = [0, 0, 0.95 * 0.05 * 0.05];
      source[first] = 0.95;
      source[second] = 0.95 * 0.05;
      const expected = rec2020(source),
        actual = [...crossing.final.slice(p * 4, p * 4 + 3)];
      actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < 0.004, `crossing ${x} channel ${i}`));
      cases.push({ name: "crossing plane", x, actual, expected });
    }
    // Same-color coverage must survive quantization, overflow and tiny alpha.
    panels.forEach((p, i) => p.setLocalMatrix(matrix(0, 0.2 - i * 0.2)));
    const extra = [];
    for (let i = 3; i < 130; i++) {
      const p = Mesh.from(geometry, materials[0], matrix(0, 0.2 - i * 0.02));
      extra.push(p);
      scene.add(p);
    }
    await renderer.prepare(scene);
    requireMultiWindow = true;
    for (const alpha of [0.0001, 0.001, 0.2]) {
      materials.forEach((m) => m.diffuse_color.set(0.4, 0.7, 0.2, alpha));
      await draw(2);
      const result = await capture(),
        p = (H / 2) * W + W / 2,
        coverage = 1 - (1 - alpha) ** 130;
      const expected = rec2020([0.4, 0.7, 0.2]).map((v) => v * coverage);
      assert.ok(result.final, "FinalHDR tap must run");
      const actual = [...result.final.slice(p * 4, p * 4 + 3)];
      actual.forEach((v, i) =>
        assert.ok(
          Math.abs(v - expected[i]) < Math.max(0.00002, expected[i] * 0.004),
          `overflow homogeneous ${alpha}: ${v} vs ${expected[i]}`
        )
      );
      cases.push({ name: "130-layer multi-window homogeneous overflow", alpha, actual, expected });
    }
    materials.forEach((m, i) =>
      m.diffuse_color.set(
        ...[
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1]
        ][i],
        0.9
      )
    );
    await draw(2);
    const overflow = await capture();
    const p = (H / 2) * W + W / 2;
    const layers = [0, ...Array(127).fill(0), 1, 2];
    const source = layers.reduceRight(
      (background, color) => background.map((v, i) => 0.9 * Number(i === color) + 0.1 * v),
      [0, 0, 0]
    );
    const expectedOverflow = rec2020(source),
      actualOverflow = [...overflow.final.slice(p * 4, p * 4 + 3)];
    actualOverflow.forEach((v, i) =>
      assert.ok(Math.abs(v - expectedOverflow[i]) < 0.004, "opaque near layers suppress strong-color tail")
    );
    cases.push({
      name: "130-layer multi-window strong-color tail",
      actual: actualOverflow,
      expected: expectedOverflow
    });
    requireMultiWindow = false;
    // HDR near-layer accuracy and coincident layers are separate stress cases.
    scene.remove(...extra);
    materials.forEach((m, i) =>
      m.diffuse_color.set(
        ...[
          [8, 0.1, 0.2],
          [0.1, 2, 0.4],
          [0.1, 0.2, 4]
        ][i],
        [0.35, 0.6, 0.2][i]
      )
    );
    await draw(2);
    const hdr = await capture(),
      expectedHdr = rec2020([2.8442, 0.8254, 0.434]),
      actualHdr = [...hdr.final.slice(p * 4, p * 4 + 3)];
    actualHdr.forEach((v, i) => assert.ok(Math.abs(v - expectedHdr[i]) < 0.015, "HDR ordered near layers"));
    cases.push({ name: "HDR near layers", actual: actualHdr, expected: expectedHdr });
    panels.forEach((panel) => panel.setLocalMatrix(matrix(0, 0)));
    materials.forEach((m) => m.diffuse_color.set(0.4, 0.7, 0.2, 0.5));
    await draw(2);
    const coincident = await capture(),
      expectedCoincident = rec2020([0.4, 0.7, 0.2]).map((v) => v * 0.875);
    [...coincident.final.slice(p * 4, p * 4 + 3)].forEach((v, i) =>
      assert.ok(Math.abs(v - expectedCoincident[i]) < 0.002, "coincident same-color normalized coverage")
    );
    cases.push({ name: "coincident same color", expected: expectedCoincident });
    scene.remove(...extra);
    materials.forEach((m, i) =>
      m.diffuse_color.set(
        ...[
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1]
        ][i],
        0.95
      )
    );
    // Warm history over valid static opaque depth, then move only the BLEND.
    scene.remove(panels[1], panels[2]);
    const opaque = new StandardMaterial();
    opaque.is_unlit = true;
    opaque.diffuse_color.set(0.12, 0.12, 0.12, 1);
    const background = Mesh.from(geometry, opaque, [4, 0, 0, 0, 0, 4, 0, 0, 0, 0, 1, 0, 0, 0, -1, 1]);
    scene.add(background);
    panels[0].setLocalMatrix(matrix(-0.5, 0.2));
    await renderer.prepare(scene);
    renderer.fsr3_enabled = true;
    renderer.temporal_jitter_enabled = true;
    let receiverChecks = 0;
    const temporalOwner = [...renderer.viewStates.values()].find((state) => !state.stopped).transparency;
    const originalTemporalEncode = temporalOwner.encode;
    temporalOwner.encode = function (command, frame) {
      assert.ok(frame.temporal, "BLEND temporal reconstruction requires its independent receiver");
      assert.equal(frame.temporal.receiver.format, "rgba32float");
      assert.equal(frame.temporal.depth.format, "depth32float");
      assert.notEqual(frame.temporal.depth, frame.depth, "transparent selection must not overwrite opaque depth");
      receiverChecks++;
      return originalTemporalEncode.call(this, command, frame);
    };
    await draw(32);
    const before = await capture();
    await image("motion-before", before.display);
    const sequence = [];
    for (let step = 0; step < 12; step++) {
      panels[0].setLocalMatrix(matrix(0.7, 0.2));
      const current = await capture();
      let energy = 0,
        count = 0,
        max = 0;
      // Interior of vacated left strip, away from both panel edges (jitter).
      for (let y = 65; y < 125; y++)
        for (let x = 57; x < 75; x++) {
          const i = (y * W + x) * 4,
            difference = current.display[i] - current.display[i + 1];
          energy += Math.max(0, difference);
          max = Math.max(max, difference);
          count++;
        }
      sequence.push({ frame: step + 1, meanRedExcess: energy / count, maxRedExcess: max });
      assert.ok(max <= 2, `vacated region red trail ${max} code values`);
      if ([0, 1, 3, 11].includes(step)) await image(`motion-after-${step + 1}`, current.display);
    }
    cases.push({ motion: sequence });
    // Continuous object motion: compare a point safely behind the moving edge
    // with its settled opaque reference, never consecutive jittered edge pixels.
    panels[0].setLocalMatrix(matrix(-0.6, 0.2));
    await draw(24);
    const continuous = [];
    for (let step = 1; step <= 12; step++) {
      const x = -0.6 + step * 0.1;
      panels[0].setLocalMatrix(matrix(x, 0.2));
      const current = await capture();
      const edge = Math.floor((0.5 + (x - 1) / (2 * 2.8 * Math.tan(Math.PI / 8) * (W / H))) * W) - 6;
      let max = 0;
      for (let y = 70; y < 120; y++) {
        const at = (y * W + edge) * 4;
        max = Math.max(max, current.display[at] - current.display[at + 1]);
      }
      assert.ok(max <= 2, `continuous motion vacated trail ${max}`);
      continuous.push({ frame: step, maxRedExcess: max });
    }
    cases.push({ continuousMotion: continuous });
    // Camera translation with static geometry: opaque motion reprojects its own
    // background while reactive coverage handles the overlaid transparent pane.
    const cameraSequence = [];
    for (let step = 1; step <= 12; step++) {
      const x = step * 0.04;
      camera.position.set(x, 0, 3);
      camera.lookAt({ x, y: 0, z: 0 });
      camera.update();
      const current = await capture();
      const edge = Math.floor((0.5 + (0.6 - x - 1) / (2 * 2.8 * Math.tan(Math.PI / 8) * (W / H))) * W) - 6;
      let max = 0;
      for (let y = 70; y < 120; y++) {
        const at = (y * W + edge) * 4;
        max = Math.max(max, current.display[at] - current.display[at + 1]);
      }
      assert.ok(max <= 2, `camera pan red trail ${max}`);
      cameraSequence.push({ frame: step, maxRedExcess: max });
    }
    cases.push({ cameraPan: cameraSequence });
    assert.ok(receiverChecks >= 36, "moving BLEND/camera must consume the temporal receiver");
    cases.push({ independentTransparentReceiver: receiverChecks, jitterEnabled: renderer.temporal_jitter_enabled });
    temporalOwner.encode = originalTemporalEncode;
    renderer.devtoolsPort.control.mode("live");
    await draw(12);
    const { readDevToolsFrames } = await import("../../.test-dist/devtools/FrameQueries.js");
    cases.push({
      costs: readDevToolsFrames(renderer.devtools, 16).flatMap((f) =>
        f.timings
          .filter((t) => t.status === "available" && [287, 164].includes(t.scopeId))
          .map((t) => ({ scope: t.scopeId, ms: t.durationMs }))
      ),
      note: "256x192 functional input, no speedup claim; scope287 includes OIT and temporal receiver raster"
    });
    const resources = renderer._graphics.resource_accounting.snapshot(true);
    const large = renderer.device.createTexture({
      size: [1920, 1080],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    let actualBytes;
    const largeOwner = [...renderer.viewStates.values()].find((s) => s.transparency.state),
      originalEncode = largeOwner.transparency.encode;
    largeOwner.transparency.encode = function (command, frame) {
      originalEncode.call(this, command, frame);
      actualBytes = {
        width: frame.depth.width,
        height: frame.depth.height,
        layers: frame.layers.size,
        attachments: frame.accumulation.width * frame.accumulation.height * 28,
        receiver: frame.temporal ? frame.temporal.receiver.width * frame.temporal.receiver.height * 20 : 0,
        total: frame.layers.size + frame.accumulation.width * frame.accumulation.height * (frame.temporal ? 48 : 28)
      };
    };
    view.configure({ target: large });
    await draw(3);
    largeOwner.transparency.encode = originalEncode;
    assert.equal(actualBytes.total, 1920 * 1080 * 64, "1080p actual OIT and receiver resources");
    const largeResources = renderer._graphics.resource_accounting.snapshot(true);
    cases.push({
      workingSet1080p: actualBytes,
      accounted: largeResources.totalBytes,
      retired: largeResources.retiredBytes
    });
    large.destroy();
    return {
      cases,
      images,
      resources,
      errors,
      width: W,
      height: H,
      note: "Controlled production Renderer inputs; logical allocations, not OS VRAM residency or AAA asset qualification."
    };
  } finally {
    await renderer.device.queue.onSubmittedWorkDone();
    target?.destroy();
    renderer.destroy();
  }
}
