import { decodeDirectional, encodeDirectional, sourceSpecularCone } from "./xegtao-reference.mjs";
import { referenceSssrReceiver } from "./sssr-reference.mjs";
import { SssrRuntime } from "../../.test-dist/render/reflections/SssrRuntime.js";
import { screenSpaceReflectionsMaxAlpha } from "../../.test-dist/render/reflections/ScreenSpaceReflectionsSettings.js";
import { NativeSurface } from "../../.test-dist/render/surface/NativeSurface.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";

import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { TextureImage, Texture } from "../../.test-dist/texture/Texture.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { RenderDebugView } from "../../.test-dist/debug/RenderDebugView.js";
import { encodeFloat16, decodeFloat16 } from "../../.test-dist/core/Float16.js";

import { lowerStandardAppearanceGraph } from "../../.test-dist/material/StandardAppearanceGraph.js";
import { TransparencyMode } from "../../.test-dist/material/enums.js";
import { DirectionalLight } from "../../.test-dist/light/DirectionalLight.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { SpotLight } from "../../.test-dist/light/SpotLight.js";
const to709 = (c) => [
  1.660490394 * c[0] - 0.587639093 * c[1] - 0.072851598 * c[2],
  -0.12454997 * c[0] + 1.13289988 * c[1] - 0.008347965 * c[2],
  -0.018151119 * c[0] - 0.100578725 * c[1] + 1.11872983 * c[2]
];
const to2020 = (c) => [
  0.627404 * c[0] + 0.329282 * c[1] + 0.0433136 * c[2],
  0.069097 * c[0] + 0.91954 * c[1] + 0.0113612 * c[2],
  0.0163916 * c[0] + 0.0880132 * c[1] + 0.895595 * c[2]
];
const check = (v, m) => {
  if (!v) throw new Error(m);
};
const normalize3 = (v) => v.map((x) => x / Math.hypot(...v));
const microVisibility = (bent, light, visibility) =>
  visibility === 1
    ? 1
    : Math.min(
        1,
        (Math.max(
          0,
          Math.min(
            1,
            bent.reduce((sum, v, c) => sum + v * light[c], 0)
          )
        ) +
          0.1) /
          Math.sqrt(1.0000001 - visibility)
      );
export async function runSssrPhase12ProductionGpuOracle() {
  return runSssrProductionGpuOracle({ phase12: true, indexedLow: true });
}

export async function runSssrProductionGpuOracle(options = {}) {
  const adapter = await navigator.gpu.requestAdapter({
    powerPreference: "high-performance",
    featureLevel: "core"
  });
  check(adapter, "hardware adapter");
  const features = [
    "core-features-and-limits",
    "indirect-first-instance",
    "texture-formats-tier1",
    "texture-compression-bc"
  ];
  for (const feature of ["primitive-index", "subgroups", "timestamp-query"])
    if (adapter.features.has(feature)) features.push(feature);
  let device = await adapter.requestDevice({
    requiredFeatures: features,
    requiredLimits: {
      maxStorageBuffersPerShaderStage: 16,
      maxSampledTexturesPerShaderStage: Math.min(19, adapter.limits.maxSampledTexturesPerShaderStage)
    }
  });
  let renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    enablePhysicalEnvironment: false,
    enableVsm: false,
    materialQuality: options.indexedLow ? "Balanced" : "Reference"
  });
  const context = new OffscreenCanvas(65, 49).getContext("webgpu"),
    errors = [],
    results = [];
  device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
  const geometry = new BoxGeometry(),
    ground = new StandardMaterial(),
    target = new StandardMaterial();
  ground.roughness_factor = 0.13;
  ground.metallic_factor = 0.8;
  ground.clearcoat_factor = 0.7;
  ground.clearcoat_roughness_factor = 0.22;
  const standard = lowerStandardAppearanceGraph(ground, []);
  const coatNormal = standard.nodes.length;
  let materialAo = 1;
  ground.appearance_definition = {
    schemaVersion: 1,
    graph: {
      nodes: [
        ...standard.nodes,
        { kind: "constant", width: 3, value: [0.3, 0, 0.9539392014] },
        { kind: "input", name: "test occlusion", width: 1, domain: "dynamic", range: { low: 0, high: 1 } }
      ],
      outputs: { ...standard.outputs, coatNormalTS: coatNormal, occlusion: coatNormal + 1 }
    }
  };
  ground.appearance_inputs.set("test occlusion", [materialAo]);
  target.is_unlit = true;
  target.diffuse_color.set(8, 2, 0.5, 1);
  if (options.indexedLow) {
    const graph = new AppearanceGraphBuilder();
    graph.output("baseColor", graph.constant([8, 2, 0.5]));
    graph.output("alpha", graph.constant(1));
    target.appearance_definition = { schemaVersion: 1, graph: graph.build() };
  }
  const scene = new Scene();
  scene.add(Mesh.from(geometry, ground, [8, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 8, 0, 0, -0.7, 0, 1]));
  const bright = Mesh.from(geometry, target, [1, 0, 0, 0, 0, 1.5, 0, 0, 0, 0, 1, 0, 0, 0, -1, 1]);
  scene.add(bright);
  const image = new TextureImage();
  image.width = image.height = 7;
  image.depth = 1;
  image.data_type = "float32";
  image.color_space = 2;
  const env = new Float32Array(7 * 7 * 4);
  for (let i = 0; i < 49; i++) env.set([0.4, 0.2, 0.1, 1], i * 4);
  image.source = env.buffer;
  scene.lights.environment = Texture.from(image);
  scene.physical_environment.setSource("authored");
  const camera = new PerspectiveCamera();
  let currentScene = scene,
    captured,
    colorReset = false;
  const observations = new Map();
  let directionalFixture = null;
  const texturesByView = new WeakMap();
  const observeTextures = () => {
    const createTexture = device.createTexture.bind(device);
    device.createTexture = (descriptor) => {
      // Readback capability only; no production input, algorithm or work changes.
      const texture = createTexture({ ...descriptor, usage: descriptor.usage | GPUTextureUsage.COPY_SRC });
      const createView = texture.createView.bind(texture);
      texture.createView = (...args) => {
        const view = createView(...args);
        texturesByView.set(view, texture);
        return view;
      };
      return texture;
    };
  };
  const nativePrepare = NativeSurface.prototype.prepareFrameNow;
  NativeSurface.prototype.prepareFrameNow = function (input, ...rest) {
    captured = input;
    return nativePrepare.call(this, input, ...rest);
  };
  observeTextures();
  let reflectionInput;
  let observeEnabled = true,
    abortAfter = false,
    lastHistory = false,
    baselineCheck = true;
  const work = [];
  const instrumented = new WeakSet();
  const observe = (encoder, name, texture) => {
    if (!observeEnabled || !texture) return;
    texture = texture.gpu_texture ?? texture;
    const width = texture.width,
      height = texture.height,
      bytesPerPixel =
        texture.format === "r8unorm"
          ? 1
          : ["depth32float", "r32float", "r32uint", "rg16float"].includes(texture.format)
            ? 4
            : 8,
      row = Math.ceil((width * bytesPerPixel) / 256) * 256,
      size = row * height;
    let pair = observations.get(name);
    if (!pair || pair.size !== size) {
      pair?.buffer.destroy();
      pair = {
        size,
        width,
        height,
        row,
        bytesPerPixel,
        format: texture.format,
        buffer: device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      };
      observations.set(name, pair);
    }
    encoder.copyTextureToBuffer(
      { texture, aspect: texture.format === "depth32float" ? "depth-only" : "all" },
      { buffer: pair.buffer, bytesPerRow: row },
      [width, height]
    );
  };
  const read = async (name) => {
    const pair = observations.get(name);
    check(pair, "missing " + name);
    await pair.buffer.mapAsync(GPUMapMode.READ);
    const range = pair.buffer.getMappedRange();
    const words =
      pair.format === "r32uint"
        ? new Uint32Array(range)
        : pair.format === "rgba8unorm" || pair.bytesPerPixel === 1
          ? new Uint8Array(range)
          : pair.format.endsWith("16float")
            ? new Uint16Array(range)
            : new Float32Array(range);
    const values = [];
    const channels =
      pair.format === "rg16float" ? 2 : pair.format === "rgba8unorm" || pair.bytesPerPixel === 8 ? 4 : 1;
    for (let y = 0; y < pair.height; y++)
      for (let x = 0; x < pair.width * channels; x++) {
        const value = words[(y * pair.row) / words.BYTES_PER_ELEMENT + x];
        values.push(
          pair.format === "rgba8unorm" || pair.bytesPerPixel === 1
            ? value / 255
            : pair.format.endsWith("16float")
              ? decodeFloat16(value)
              : value
        );
      }
    pair.buffer.unmap();
    return values;
  };
  let departureOracle = false;
  let kernelTiming = null;
  let captureQueues = false;
  const queueReads = [];
  const originalSssrEncode = SssrRuntime.prototype.encode;
  const instrumentOwner = (owner = renderer._defaultViewState.reflection) => {
    if (!owner || instrumented.has(owner)) return;
    instrumented.add(owner);
    const encode = originalSssrEncode.bind(owner);
    owner.encode = (encoder) => {
      const input = owner.pending.input;
      reflectionInput = input;
      lastHistory = owner.frame.historyValid;
      const original = encoder.beginComputePass.bind(encoder);
      const originalCommon = owner.dispatchCommon;
      let lobe = 0;
      owner.dispatchCommon = function (...args) {
        originalCommon.apply(owner, args);
        if (captureQueues && ["intersect", "intersectAir", "intersectCloud"].includes(args[1])) {
          const set = owner.pending.set;
          const rays = device.createBuffer({
            size: set.capacity.rayBytes,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
          });
          const counts = device.createBuffer({
            size: 8,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
          });
          encoder.copyBufferToBuffer(set.rays, 0, rays, 0, rays.size);
          encoder.copyBufferToBuffer(set.counts, 0, counts, 0, 8);
          queueReads.push({ lobe, rays, counts });
        }
        if (
          args[1] === "intersect" &&
          input.diagnostic?.mode === "endpoint-length" &&
          input.diagnostic.lobe === lobe
        ) {
          observe(encoder, "selectedEndpoint", owner.pending.set.rayLength);
        }
        if (args[1] === "spatial") lobe++;
      };
      let dispatches = 0;
      encoder.beginComputePass = (...args) => {
        dispatches++;
        if (kernelTiming) {
          const index = kernelTiming.labels.length * 2;
          check(
            index + 1 < kernelTiming.query.count && !args[0]?.timestampWrites,
            "focused kernel timing capacity/exclusive timestamp writer"
          );
          kernelTiming.labels.push(args[0]?.label ?? "SSSR");
          return original({
            ...args[0],
            timestampWrites: {
              querySet: kernelTiming.query,
              beginningOfPassWriteIndex: index,
              endOfPassWriteIndex: index + 1
            }
          });
        }
        return original(...args);
      };
      let result;
      try {
        result = encode(encoder);
      } finally {
        encoder.beginComputePass = original;
        owner.dispatchCommon = originalCommon;
      }
      if (kernelTiming) {
        encoder.resolveQuerySet(
          kernelTiming.query,
          0,
          kernelTiming.labels.length * 2,
          kernelTiming.resolve,
          0
        );
        encoder.copyBufferToBuffer(kernelTiming.resolve, 0, kernelTiming.read, 0, 512);
      }
      const counts = owner.frame.counts,
        staging = device.createBuffer({ size: 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      encoder.copyBufferToBuffer(counts, 0, staging, 0, 8);
      work.push({
        staging,
        dispatches,
        capacity: owner.frame.capacity,
        allocated: owner.allocatedBytes,
        reserved: owner.reservedBytes
      });
      for (const [name, texture] of Object.entries({
        filteredBase: owner.frame.base,
        filteredCoat: owner.frame.coat,
        H: input.opaqueRadiance,
        Qbase: owner.frame.base,
        Qcoat: owner.frame.coat,
        capturedSignal: input.capture?.texture,
        corrected: result,
        depth: input.depth,
        ao: texturesByView.get(captured.lightingEntries.find((entry) => entry.binding === 11)?.resource)
      }))
        observe(encoder, name, texture);
      if (abortAfter) {
        abortAfter = false;
        throw new Error("SSSR after-encode abort");
      }
      return result;
    };
  };
  SssrRuntime.prototype.encode = function (encoder) {
    instrumentOwner(this);
    return this.encode(encoder);
  };
  const inspectEnergy = async () => {
    const records = await receiver(),
      H = await read("H"),
      base = await read("Qbase"),
      coat = reflectionInput.lobeCount === 2 ? await read("Qcoat") : base.map(() => 0),
      out = await read("corrected");
    let maxError = 0,
      maxBaselineError = 0,
      selected = 0;
    for (let p = 0; p < H.length / 4; p++) {
      const r = records.slice(p * 16, p * 16 + 16),
        qb = to709(base.slice(p * 4, p * 4 + 3)),
        qc = to709(coat.slice(p * 4, p * 4 + 3));
      const replacement = to2020(qb.map((v, c) => r[8 + c] * v + r[11] * qc[c]));
      for (let c = 0; c < 3; c++) {
        const expected =
          H[p * 4 + c] + renderer.screenSpaceReflectionsSettings.strength * (replacement[c] - r[12 + c]);
        const bound = Math.max(2 ** -22, Math.abs(expected) * 2 ** -9) + 2e-6;
        const error = Math.abs(out[p * 4 + c] - expected);
        check(
          Number.isFinite(out[p * 4 + c]) && error <= bound,
          "production HDR replacement " + p + "/" + c + ": " + error + " > " + bound
        );
        maxError = Math.max(maxError, error);
      }
      if (r[15] & 6) {
        selected++;
        if (!baselineCheck) continue;
        const expected = to2020([0.4, 0.2, 0.1].map((v, c) => v * (r[8 + c] + r[11])));
        for (let c = 0; c < 3; c++) {
          const error = Math.abs(r[12 + c] - expected[c]);
          check(
            error < Math.max(2 ** -14, Math.abs(expected[c]) * 0.004),
            `authored baseline differs from selected W at ${p}/${c}: ${r[12 + c]} expected ${expected[c]}`
          );
          maxBaselineError = Math.max(maxBaselineError, error);
        }
      }
    }
    check(selected > 0, "energy receivers");
    return { maxError, maxBaselineError, selected };
  };
  const instrument = () => {
    const prepare = renderer._defaultViewState.surface.prepareFrameNow.bind(
      renderer._defaultViewState.surface
    );
    renderer._defaultViewState.surface.prepareFrameNow = (input) => {
      if (directionalFixture) {
        const view = input.viewMatrix,
          world = directionalFixture.world;
        const camera = [0, 1, 2].map((row) =>
          world.reduce((sum, v, col) => sum + view[col * 4 + row] * v, 0)
        );
        camera[2] = -camera[2];
        device.queue.writeTexture(
          { texture: directionalFixture.texture },
          new Uint32Array([encodeDirectional(directionalFixture.visibility, camera)]),
          { bytesPerRow: 4 },
          [1, 1]
        );
        input = {
          ...input,
          lightingEntries: input.lightingEntries.map((entry) =>
            entry.binding === 11
              ? { binding: 11, resource: directionalFixture.texture.createView() }
              : entry.binding === 5
                ? { binding: 5, resource: directionalFixture.irradiance.createView() }
                : entry
          )
        };
      }
      captured = input;
      return prepare(input);
    };
    const debug = renderer._sssrDebug.encode.bind(renderer._sssrDebug);
    renderer._sssrDebug.encode = (command, output, ...rest) => {
      debug(command, output, ...rest);
      observe(command.gpu_encoder, "debug", output);
    };
    const prepareTemporal = renderer._defaultViewState.fsr3.prepareFrame.bind(
      renderer._defaultViewState.fsr3
    );
    renderer._defaultViewState.fsr3.prepareFrame = (command, input) => {
      colorReset = input.reset;
      return prepareTemporal(command, input);
    };
  };
  const tick = async () => {
    const start = renderer.frame_count,
      end = performance.now() + 45000;
    while (renderer.frame_count === start && performance.now() < end) {
      instrumentOwner();
      renderer.render(currentScene, camera);
      await device.queue.onSubmittedWorkDone();
      if (renderer.frame_count === start) await new Promise((r) => setTimeout(r, 5));
    }
    check(renderer.frame_count === start + 1, `deferred ${renderer._lastFrameDeferral}`);
    check(errors.length === 0, errors.join("\n"));
  };
  const receiver = async () => {
    const source = captured.reflections.receivers,
      bytes = reflectionInput.width * reflectionInput.height * (20 + 8 * reflectionInput.lobeCount),
      staging = device.createBuffer({
        size: bytes,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
    const enc = device.createCommandEncoder();
    enc.copyBufferToBuffer(source, 0, staging, 0, bytes);
    device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(staging.getMappedRange()),
      out = [];
    const lobes = reflectionInput.lobeCount;
    const pixels = words.length / (5 + lobes * 2);
    if (options.indexedLow && baselineCheck && pixels === 65 * 49) {
      let shared = 0;
      for (let pixel = 0; pixel < pixels; pixel++) {
        if (words[pixel] !== 0 && words[pixel] !== pixel + 1) shared++;
      }
      check(shared > 0, "Actual SSSR consumer must read shared representative mappings");
    }
    for (let pixel = 0; pixel < pixels; pixel++) {
      out.push(...referenceSssrReceiver(words, pixel, lobes));
    }
    staging.unmap();
    staging.destroy();
    return out;
  };
  try {
    await renderer.initialize({ adapter, device, context });
    renderer.pixel_ratio = 1;
    renderer.resize(65, 49);
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    renderer.setAmbientOcclusionSettings({ enabled: false });
    camera.aspect = renderer.aspect_ratio;
    camera.near = 0.1;
    camera.far = 100;
    camera.position.set(2, 2, 5);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();

    await renderer.prepare(scene);
    instrument();
    await tick();
    check(renderer._defaultViewState.reflection === null, "off owner absent");
    renderer.setScreenSpaceReflectionsSettings({ enabled: true, reflectionResolution: "full-rate" });
    captureQueues = true;
    await tick();
    captureQueues = false;
    const queueReceivers = await receiver(),
      queueDepth = await read("depth");
    let checkedQueuePixels = 0;
    for (const queue of queueReads) {
      await queue.counts.mapAsync(GPUMapMode.READ);
      const counts = new Uint32Array(queue.counts.getMappedRange()).slice();
      queue.counts.unmap();
      await queue.rays.mapAsync(GPUMapMode.READ);
      const rays = new Uint32Array(queue.rays.getMappedRange());
      const width = reflectionInput.width,
        height = reflectionInput.height;
      check(
        counts[0] <= width * height && counts[1] <= Math.ceil(width / 8) * Math.ceil(height / 8),
        "bounded actual ray and tile counts"
      );
      const coverage = new Uint32Array(width * height);
      const expectedTiles = new Set();
      for (let ray = 0; ray < counts[0]; ray++) {
        const pixel = rays[ray * 2],
          flags = rays[ray * 2 + 1];
        check(pixel < coverage.length && flags <= 7, "bounded subgroup ray/copy record");
        coverage[pixel]++;
        const x = pixel % width,
          y = Math.floor(pixel / width);
        for (const [flag, dx, dy] of [
          [1, 1, 0],
          [2, 0, 1],
          [4, 1, 1]
        ]) {
          if ((flags & flag) === 0) continue;
          const cx = x ^ dx,
            cy = y ^ dy;
          check(cx < width && cy < height, "subgroup quad copy preserves NPOT tails");
          coverage[cy * width + cx]++;
        }
      }
      queue.rays.unmap();
      for (let pixel = 0; pixel < coverage.length; pixel++) {
        const flags = queueReceivers[pixel * 16 + 15];
        const alpha = queueReceivers[pixel * 16 + queue.lobe * 4 + 3];
        const eligible =
          flags & 1 &&
          flags & (2 << queue.lobe) &&
          alpha < screenSpaceReflectionsMaxAlpha(renderer.screenSpaceReflectionsSettings) &&
          queueDepth[pixel] > 0;
        check(
          coverage[pixel] === Number(Boolean(eligible)),
          "Native subgroup queue covers each eligible pixel exactly once"
        );
        if (eligible)
          expectedTiles.add(
            Math.floor(Math.floor(pixel / width) / 8) * Math.ceil(width / 8) + Math.floor((pixel % width) / 8)
          );
        checkedQueuePixels++;
      }
      check(counts[1] === expectedTiles.size, "active nonempty tiles counted exactly once");
      queue.counts.destroy();
      queue.rays.destroy();
    }
    queueReads.length = 0;
    results.push({
      name: "native-subgroup-or-portable-exact-quad-coverage",
      subgroups: device.features.has("subgroups"),
      checkedQueuePixels
    });
    const records = await receiver();
    let base = 0,
      coat = 0,
      unlit = 0,
      background = 0;
    for (let p = 0; p < 65 * 49; p++) {
      const flags = records[p * 16 + 15];
      if (flags & 2) base++;
      if (flags & 4) coat++;
      if (flags === 1) unlit++;
      if (flags === 0) background++;
      check(records.slice(p * 16, p * 16 + 16).every(Number.isFinite), "finite record");
      if (!flags)
        check(
          records.slice(p * 16, p * 16 + 16).every((v) => v === 0),
          "background clear"
        );
      if (flags === 1)
        check(
          records.slice(p * 16 + 8, p * 16 + 15).every((v) => v === 0),
          "unlit zero response"
        );
    }
    check(
      records.some((v, i) => i % 16 < 3 && Math.abs(v - records[i + 4]) > 0.05),
      "independent coat normal survives"
    );
    check(
      base > 0 && coat > 0 && unlit > 0 && background > 0,
      `mixed receiver domain ${base}/${coat}/${unlit}/${background}`
    );
    check(renderer._lastFrameGraph.program.stages.includes("sssr"), "production SSSR topology");
    results.push({
      name: "mixed-native-base-coat-unlit",
      base,
      coat,
      unlit,
      background,
      energy: await inspectEnergy()
    });
    if (options.phase12) {
      ground.roughness_factor = 0.5;
      renderer.setScreenSpaceReflectionsSettings({ maxRoughness: 0.6, roughnessFadeEnd: 1 });
      await tick();
      const referenceRouting = await receiver();
      renderer.setScreenSpaceReflectionsSettings({ roughnessFadeEnd: 0.55 });
      await tick();
      const fadedRouting = await receiver();
      const routeWeight = (alpha, maximum) => {
        const first = maximum * maximum * 81 / 121;
        const fraction = Math.max(0, Math.min(1, (alpha - first) / (maximum * maximum - first)));
        return 1 - fraction * fraction * (3 - 2 * fraction);
      };
      let fadeChecks = 0;
      for (let pixel = 0; pixel < fadedRouting.length / 16; pixel++) {
        const offset = pixel * 16;
        if ((fadedRouting[offset + 15] & 6) !== 6) continue;
        for (let lobe = 0; lobe < 2; lobe++) {
          const alpha = fadedRouting[offset + lobe * 4 + 3];
          const ratio = routeWeight(alpha, 0.55) / routeWeight(alpha, 0.6);
          for (let channel = 0; channel < (lobe === 0 ? 3 : 1); channel++) {
            const at = offset + 8 + (lobe === 0 ? channel : 3);
            const expected = referenceRouting[at] * ratio;
            check(Math.abs(fadedRouting[at] - expected) <= Math.max(2 ** -20, Math.abs(expected) * 0.004),
              "independent per-lobe roughness fade response");
            fadeChecks++;
          }
        }
      }
      check(fadeChecks > 100, "roughness fade has real material consumers");
      await inspectEnergy();
      ground.roughness_factor = 0.58;
      captureQueues = true;
      await tick();
      captureQueues = false;
      for (const queue of queueReads) {
        await queue.counts.mapAsync(GPUMapMode.READ);
        const count = new Uint32Array(queue.counts.getMappedRange())[0];
        queue.counts.unmap();
        check(queue.lobe === 0 ? count === 0 : count > 0, "Base emits zero rays while smooth Coat continues");
        queue.counts.destroy();
        queue.rays.destroy();
      }
      check(queueReads.length === 2, "both lobe queues observed on Base exit");
      queueReads.length = 0;
      const coatOnly = await receiver();
      const exitedBase = await read("filteredBase");
      let exitChecks = 0;
      for (let pixel = 0; pixel < coatOnly.length / 16; pixel++) {
        if ((coatOnly[pixel * 16 + 15] & 6) !== 4) continue;
        check(exitedBase.slice(pixel * 4, pixel * 4 + 4).every(value => value === 0),
          "exited Base history is zero while Coat remains active");
        exitChecks++;
      }
      check(exitChecks > 100, "independent Base exit with live Coat");
      await inspectEnergy();
      ground.clearcoat_roughness_factor = 0.7;
      captureQueues = true;
      await tick();
      captureQueues = false;
      for (const queue of queueReads) {
        await queue.counts.mapAsync(GPUMapMode.READ);
        const counts = new Uint32Array(queue.counts.getMappedRange());
        check(counts[0] === 0 && counts[1] === 0, "IBL-only lobes emit no rays or active tiles");
        queue.counts.unmap();
        queue.counts.destroy();
        queue.rays.destroy();
      }
      check(queueReads.length === 2, "both lobe queues observed on full exit");
      queueReads.length = 0;
      const zeroRouting = await receiver();
      const zeroHdr = await read("H");
      const zeroCorrected = await read("corrected");
      const zeroBase = await read("filteredBase");
      const zeroCoat = await read("filteredCoat");
      let baselineChecks = 0;
      for (let pixel = 0; pixel < zeroRouting.length / 16; pixel++) {
        if (zeroRouting[pixel * 16 + 15] !== 1) continue;
        check(zeroRouting.slice(pixel * 16 + 8, pixel * 16 + 15).every(value => value === 0),
          "fully routed IBL publishes no SSR response or subtractable baseline");
        for (let channel = 0; channel < 4; channel++) {
          const at = pixel * 4 + channel;
          check(zeroHdr[at] === zeroCorrected[at], "IBL-only HDR remains exact");
          check(zeroBase[at] === 0 && zeroCoat[at] === 0, "exited Base and Coat histories are zero");
        }
        baselineChecks++;
      }
      check(baselineChecks > 100, "fully routed IBL domain is nonempty");
      ground.roughness_factor = 0.13;
      ground.clearcoat_roughness_factor = 0.22;
      await tick();
      await inspectEnergy();
      renderer.setScreenSpaceReflectionsSettings({ reflectionResolution: "low-rate" });
      await tick();
      check((await read("corrected")).every(Number.isFinite), "low-rate routing is finite");
      renderer.setScreenSpaceReflectionsSettings({ reflectionResolution: "full-rate" });
      await tick();
      results.push({ name: "roughness-fade-base-coat-exit-reentry-IBL-energy", fadeChecks, exitChecks, baselineChecks });
      ground.clearcoat_factor = 0;
      await tick();
      check(
        reflectionInput.lobeCount === 1 && captured.reflections.lobeCount === 1,
        "zero publication removes the Coat resource domain"
      );
      await inspectEnergy();
      ground.clearcoat_factor = 0.7;
      abortAfter = true;
      let rejected = false;
      try {
        await tick();
      } catch (error) {
        rejected = String(error).includes("SSSR after-encode abort");
      }
      check(
        rejected && renderer._defaultViewState.reflection.active.capacity.lobeCount === 1,
        "aborted Coat expansion retains the submitted base-only owner"
      );
      await tick();
      check(
        reflectionInput.lobeCount === 2 && captured.reflections.lobeCount === 2,
        "retry publishes the complete Coat owner"
      );
      await inspectEnergy();
      renderer.resize(67, 51);
      await tick();
      check((await read("corrected")).every(Number.isFinite), "resized complete HDR is finite");
      results.push({ name: "publication-zero-coat-expand-abort-retry-resize", passed: true });
      return { ok: true, results, errors };
    }
    const previewH = await read("H"),
      previewFinal = await read("corrected");
    const preview = new OffscreenCanvas(130, 49),
      paint = preview.getContext("2d"),
      pixels = paint.createImageData(130, 49);
    for (let y = 0; y < 49; y++)
      for (let x = 0; x < 130; x++) {
        const source = x < 65 ? previewH : previewFinal,
          at = (y * 65 + (x % 65)) * 4,
          out = (y * 130 + x) * 4;
        for (let c = 0; c < 3; c++) {
          const linear = Math.max(0, source[at + c]),
            mapped = linear / (1 + linear);
          pixels.data[out + c] = Math.round(255 * mapped ** (1 / 2.2));
        }
        pixels.data[out + 3] = 255;
      }
    paint.putImageData(pixels, 0, 0);
    const previewBytes = new Uint8Array(
      await (await preview.convertToBlob({ type: "image/png" })).arrayBuffer()
    );
    results.push({
      name: "HDR-preview-left-baseline-right-corrected",
      pngBase64: btoa(String.fromCharCode(...previewBytes)),
      note: "Working RGB tone mapped for diagnosis; not final display colorimetry."
    });
    let graph = renderer._lastFrameGraph.compiled;
    const owner = renderer._defaultViewState.reflection;
    await tick();
    check(lastHistory, "warm SSR history");
    check(colorReset === false, "warm color");
    let neutralRecords = await receiver();
    const checkAoReceivers = async (name) => {
      const actual = await receiver(),
        ao = await read("ao"),
        depth = await read("depth");
      const inv = reflectionInput.camera.inverseViewProjection;
      let checked = 0,
        darkenedBase = 0,
        darkenedCoat = 0,
        maxError = 0;
      for (let p = 0; p < depth.length; p++) {
        const at = p * 16;
        if ((actual[at + 15] & 6) !== 6 || neutralRecords[at + 15] !== actual[at + 15]) continue;
        const clip = [
          (2 * ((p % 65) + 0.5)) / 65 - 1,
          1 - (2 * (Math.floor(p / 65) + 0.5)) / 49,
          depth[p],
          1
        ];
        const world = Array.from({ length: 4 }, (_, row) =>
          clip.reduce((sum, v, col) => sum + inv[col * 4 + row] * v, 0)
        );
        const delta = captured.cameraPosition.map((v, c) => v - world[c] / world[3]);
        const length = Math.hypot(...delta),
          direction = delta.map((v) => v / length);
        const aoConsumer =
          renderer.graphics.render_world.runtime(currentScene).nativeMaterials.ambientOcclusionProfile;
        const sample = ao.length === 1 ? ao[0] : ao[p];
        const decoded =
          aoConsumer === "off"
            ? [0, 0, -1, 1]
            : aoConsumer === "scalar"
              ? [0, 0, -1, sample]
              : decodeDirectional(sample);
        const visibility = Math.min(decoded[3], materialAo);
        const view = captured.viewMatrix;
        const cameraBent = [decoded[0], decoded[1], -decoded[2]];
        const worldBent = [0, 1, 2].map((c) =>
          cameraBent.reduce((sum, v, j) => sum + v * view[c * 4 + j], 0)
        );
        const factors = [0, 4].map((offset, lobe) => {
          // The only lit fixture is an axis-aligned box with coat TS=(.3,0,sqrt(.91)).
          // Recover its analytic normal, not its half-packed receiver approximation:
          // cone overlap is more sensitive than the retired scalar NoV heuristic.
          const normal = actual
            .slice(at + offset, at + offset + 3)
            .map((v) =>
              lobe === 0
                ? Math.round(v)
                : Math.abs(v) > 0.9
                  ? Math.sign(v) * Math.sqrt(0.91)
                  : Math.abs(v) > 0.2
                    ? Math.sign(v) * 0.3
                    : 0
            );
          const nv = direction.reduce((sum, v, c) => sum + v * normal[c], 0);
          const reflection = normal.map((v, c) => 2 * nv * v - direction[c]);
          if (aoConsumer !== "directional") {
            const roughness = lobe === 0 ? 0.13 : 0.22;
            return Math.min(
              1,
              Math.max(
                0,
                Math.pow(Math.max(0, Math.min(1, nv)) + visibility, 2 ** (-16 * roughness * roughness - 1)) -
                  1 +
                  visibility
              )
            );
          }
          return sourceSpecularCone(
            reflection,
            decoded[3] < 1 ? worldBent : actual.slice(at, at + 3),
            visibility,
            lobe === 0 ? 0.13 : 0.22
          );
        });
        for (let c = 0; c < 4; c++) {
          const expected = neutralRecords[at + 8 + c] * factors[c === 3 ? 1 : 0];
          const error = Math.abs(actual[at + 8 + c] - expected);
          // Both records and normals are half-packed. Two roundings plus the
          // normal dot perturbation bound are independent of AO magnitude.
          const bound = Math.max(
            2 ** -20,
            Math.abs(expected) * 0.002 + Math.abs(neutralRecords[at + 8 + c]) * 0.001
          );
          check(
            error <= bound,
            `${name} lobe response ${p}/${c}: ${error} > ${bound}; ${JSON.stringify({ actual: actual[at + 8 + c], neutral: neutralRecords[at + 8 + c], factors, visibility, decoded, worldBent, normal: actual.slice(at, at + 8), direction })}`
          );
          maxError = Math.max(maxError, error);
        }
        if (factors[0] < 0.99) darkenedBase++;
        if (factors[1] < 0.99) darkenedCoat++;
        checked++;
      }
      check(checked > 0 && darkenedBase > 0 && darkenedCoat > 0, `${name}: actual base/coat AO consumption`);
      const energy = await inspectEnergy();
      results.push({ name, checked, darkenedBase, darkenedCoat, maxError, energy });
    };
    renderer.setAmbientOcclusionSettings({ enabled: true, mode: "fast" });
    await tick();
    check(!lastHistory && colorReset, "scalar AO enable rejects reflection/color history");
    await checkAoReceivers("scalar-screen-AO-base-coat-response-baseline");
    materialAo = 0.35;
    ground.appearance_inputs.set("test occlusion", [materialAo]);
    await tick();
    await checkAoReceivers("scalar-screen-and-material-AO-min");
    materialAo = 1;
    ground.appearance_inputs.set("test occlusion", [materialAo]);
    renderer.setAmbientOcclusionSettings({ enabled: true, mode: "directional" });
    await tick();
    check(!lastHistory && colorReset, "AO enable rejects reflection/color history");
    await checkAoReceivers("screen-AO-base-coat-response-baseline");
    await tick();
    check(lastHistory, "AO reset commits once");
    materialAo = 0.35;
    ground.appearance_inputs.set("test occlusion", [materialAo]);
    await tick();
    await checkAoReceivers("screen-and-material-AO-min");
    renderer.setAmbientOcclusionSettings({ enabled: false });
    await tick();
    await checkAoReceivers("material-only-AO");
    materialAo = 1;
    ground.appearance_inputs.set("test occlusion", [materialAo]);
    await tick();
    const neutralAgain = await receiver();
    check(
      neutralAgain.every((v, i) => v === neutralRecords[i]),
      "AO neutral receiver exact equivalence"
    );
    await tick();
    const aoCommitted = renderer._defaultViewState.aoKey,
      aoPhase = owner.phase;
    renderer.setAmbientOcclusionSettings({ enabled: true, mode: "directional", radiusMeters: 1.25 });
    abortAfter = true;
    try {
      const deadline = performance.now() + 45000;
      while (abortAfter && performance.now() < deadline) {
        instrumentOwner();
        renderer.render(currentScene, camera);
        await device.queue.onSubmittedWorkDone();
        if (abortAfter) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("AO abort not raised");
    } catch (error) {
      check(error.message.includes("SSSR after-encode abort"), error.message);
    }
    check(
      owner.phase === aoPhase && renderer._defaultViewState.aoKey === aoCommitted,
      "AO abort retains committed state"
    );
    await tick();
    check(!lastHistory && colorReset, "AO retry rejects old histories");
    check(renderer._defaultViewState.aoKey !== aoCommitted, "AO retry commits new key");
    await tick();
    check(lastHistory, "AO retry history recovers");
    await checkAoReceivers("AO-abort-retry-production");
    renderer.setAmbientOcclusionSettings({ enabled: false });
    await tick();
    await tick();
    graph = renderer._lastFrameGraph.compiled;
    renderer.setScreenSpaceReflectionsSettings({ strength: 0.5 });
    const phase = owner.phase;
    await tick();
    check(owner.phase === phase + 1 && lastHistory, "strength history phase");
    await inspectEnergy();
    check(
      colorReset === true && renderer._lastFrameGraph.compiled === graph,
      "strength late-bound/color only reset"
    );
    renderer.setScreenSpaceReflectionsSettings({
      maxRoughness: 0.7,
      thicknessMeters: 0.03,
      metersPerWorldUnit: 2,
      temporalStability: 0.6
    });
    await tick();
    check(
      renderer._lastFrameGraph.compiled === graph && !lastHistory,
      "numeric topology stable and history reset"
    );
    await tick();
    check(lastHistory, "numeric reset commits once");
    camera.position.x += 0.05;
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
    await tick();
    check(lastHistory, "ordinary motion retains SSR");
    const beforeMovement = await read("Qbase");
    bright.localTransform.position.x += 0.5;
    await tick();
    await inspectEnergy();
    const afterMovement = await read("Qbase");
    check(
      afterMovement.some((v, i) => i % 4 !== 3 && Math.abs(v - beforeMovement[i]) > 0.01),
      "moving bright target changes actual reflected radiance"
    );
    bright.localTransform.position.x = 20;
    departureOracle = true;
    for (let frame = 0; frame < 6; frame++) {
      await tick();
      await inspectEnergy();
    }
    const departed = await read("Qbase"),
      departedRecords = await receiver();
    let maxDeparted = 0;
    for (let p = 0; p < departed.length / 4; p++)
      if (departedRecords[p * 16 + 15] & 2)
        maxDeparted = Math.max(maxDeparted, ...to709(departed.slice(p * 4, p * 4 + 3)));
    const sixFrameMaximum = maxDeparted;
    // The restored source virtual candidate retains miss history. The source
    // feeds 30% history into its tile average, so exact environment recovery in
    // six frames is not a source invariant. Keep the SAME four-half-ULP final
    // bound and require convergence within its maximum 32-sample horizon.
    const baselineBound = 0.4 + 4 * 2 ** -10 * 0.4 + 2e-6;
    let settledFrames = 6;
    while (maxDeparted > baselineBound && settledFrames < 32) {
      await tick();
      await inspectEnergy();
      const signal = await read("Qbase"),
        records = await receiver();
      maxDeparted = 0;
      for (let pixel = 0; pixel < signal.length / 4; pixel++) {
        if (records[pixel * 16 + 15] & 2) {
          maxDeparted = Math.max(maxDeparted, ...to709(signal.slice(pixel * 4, pixel * 4 + 3)));
        }
      }
      settledFrames++;
    }
    departureOracle = false;
    check(
      maxDeparted <= baselineBound,
      `departed bright target cannot leave persistent reflection energy: ${maxDeparted}`
    );
    results.push({
      name: "moving-target-source-temporal-and-bounded-departure",
      sixFrameMaximum,
      settledFrames,
      maxDeparted709: maxDeparted
    });
    bright.localTransform.position.x = 0.5;
    await tick();
    const before = owner.phase;
    const committedKey = renderer._defaultViewState.reflectionColorKey;
    renderer.setScreenSpaceReflectionsSettings({ strength: 0.625 });
    const nativeScene = renderer.graphics.render_world.runtime(scene).nativeMaterials,
      ready = nativeScene.canPrepareFrame;
    nativeScene.canPrepareFrame = () => false;
    const deferred = renderer.frame_count;
    try {
      renderer.render(currentScene, camera);
    } finally {
      nativeScene.canPrepareFrame = ready;
    }
    check(
      renderer.frame_count === deferred && renderer._defaultViewState.reflectionColorKey === committedKey,
      "defer keeps desired changes pending"
    );
    abortAfter = true;
    try {
      renderer.render(currentScene, camera);
      throw new Error("abort not raised");
    } catch (e) {
      check(e.message.includes("SSSR after-encode abort"), e.message);
    }
    check(
      owner.phase === before && renderer._defaultViewState.reflectionColorKey === committedKey,
      "abort no SSR publication"
    );
    await tick();
    check(colorReset === true && lastHistory, "retry commits color-only strength reset");
    renderer.setScreenSpaceReflectionsSettings({ maxRoughness: 0.18 });
    await tick();
    const onlyBase = await receiver();
    check(
      onlyBase.some((v, i) => i % 16 === 15 && v === 3),
      "base selected alone"
    );
    await inspectEnergy();
    renderer.setScreenSpaceReflectionsSettings({ maxRoughness: 0.7 });
    await tick();
    for (const mode of [
      RenderDebugView.ScreenSpaceReflectionHitMiss,
      RenderDebugView.ScreenSpaceReflectionResolve,
      RenderDebugView.ScreenSpaceReflectionTemporal,
      RenderDebugView.ScreenSpaceReflectionHistoryConfidence,
      RenderDebugView.ScreenSpaceReflectionSamples,
      RenderDebugView.ScreenSpaceReflectionVariance,
      RenderDebugView.ScreenSpaceReflectionNormal,
      RenderDebugView.ScreenSpaceReflectionRoughness,
      RenderDebugView.ScreenSpaceReflectionSampling,
      RenderDebugView.ScreenSpaceReflectionReprojectionReason,
      RenderDebugView.ScreenSpaceReflectionRaw,
      RenderDebugView.ScreenSpaceReflectionReprojected,
      RenderDebugView.ScreenSpaceReflectionEndpoint
    ]) {
      renderer.render_debug_view = mode;
      renderer.screenSpaceReflectionDebugLobe = 1;
      await tick();
      renderer.screenSpaceReflectionDebugLobe = 0;
      await tick();
      const debugValues = await read("debug");
      check(debugValues.every(Number.isFinite), "finite debug " + mode);
      if (
        mode === RenderDebugView.ScreenSpaceReflectionResolve ||
        mode === RenderDebugView.ScreenSpaceReflectionTemporal ||
        mode === RenderDebugView.ScreenSpaceReflectionRaw ||
        mode === RenderDebugView.ScreenSpaceReflectionReprojected
      ) {
        const expected = await read(
          mode === RenderDebugView.ScreenSpaceReflectionResolve
            ? "filteredBase"
            : mode === RenderDebugView.ScreenSpaceReflectionTemporal
              ? "Qbase"
              : "capturedSignal"
        );
        // The diagnostic now decodes working Rec2020 and compresses scene-linear
        // Rec709 as c/(1+c), rather than letting debug Present clip raw HDR.
        // This fixture has fixed GPU pre-exposure 1. Allow one half storage ULP
        // plus F32 matrix arithmetic, not a relaxed production energy bound.
        const qualified =
          mode === RenderDebugView.ScreenSpaceReflectionRaw ||
          mode === RenderDebugView.ScreenSpaceReflectionReprojected;
        const guides = qualified ? await receiver() : null;
        const depths = qualified ? await read("depth") : null;
        for (let p = 0; p < expected.length; p += 4) {
          const rgb = to709(expected.slice(p, p + 3));
          const valid =
            !qualified ||
            ((guides[p * 4 + 15] & 3) === 3 &&
              guides[p * 4 + 3] < Math.fround(renderer.screenSpaceReflectionsSettings.maxRoughness ** 2) &&
              depths[p / 4] > 0);
          for (let c = 0; c < 3; c++) {
            const value = Math.max(rgb[c], 0);
            const target = valid ? value / (1 + value) : 0;
            check(
              Math.abs(debugValues[p + c] - target) <= Math.max(2 ** -24, target * 2 ** -10) + 2e-6,
              "debug decoded/compressed selected stage"
            );
          }
        }
      } else if (mode === RenderDebugView.ScreenSpaceReflectionEndpoint) {
        const lengths = await read("selectedEndpoint"),
          guides = await receiver(),
          depths = await read("depth");
        for (let pixel = 0; pixel < lengths.length; pixel++) {
          const valid =
            (guides[pixel * 16 + 15] & 3) === 3 &&
            guides[pixel * 16 + 3] < Math.fround(renderer.screenSpaceReflectionsSettings.maxRoughness ** 2) &&
            depths[pixel] > 0;
          const length = lengths[pixel];
          const expected = !valid
            ? [0, 0, 0]
            : length < 0
              ? [1, 0, 1]
              : length === 0
                ? [1, 0.4, 0]
                : [0.05, 0.2 + 0.8 * Math.min(1, Math.max(0, Math.log2(1 + length) / 8)), 0.1];
          expected.forEach((value, channel) =>
            check(
              Math.abs(debugValues[pixel * 4 + channel] - value) <=
                Math.max(2 ** -24, value * 2 ** -10) + 2e-6,
              "endpoint debug reads actual selected-lobe finite length"
            )
          );
        }
      } else {
        check(
          debugValues.every((v, i) => i % 4 === 3 || (v >= 0 && v <= 1)),
          "actual diagnostic [0,1]"
        );
      }
    }
    renderer.setScreenSpaceReflectionsSettings({ enabled: false });
    await tick();
    check(
      (await read("debug")).every((v, i) => v === (i % 4 === 3 ? 1 : 0)),
      "disabled SSR debug is inactive"
    );
    renderer.setScreenSpaceReflectionsSettings({ enabled: true, reflectionResolution: "full-rate" });
    await tick();
    renderer.render_debug_view = RenderDebugView.None;
    renderer.resize(67, 51);
    camera.aspect = renderer.aspect_ratio;
    camera.update();
    await tick();
    renderer.fsr3_enabled = false;
    await tick();
    renderer.fsr3_enabled = true;
    renderer.setResolutionScale(0.75);
    await tick();
    renderer.setResolutionScale(1);
    await tick();
    let releaseRetirement;
    const retirementGate = new Promise((resolve) => {
      releaseRetirement = resolve;
    });
    const retireReflections = renderer.retireReflections.bind(renderer);
    renderer.retireReflections = (fence, state) =>
      retireReflections(Promise.all([fence, retirementGate]), state);
    renderer.setScreenSpaceReflectionsSettings({ strength: 0 });
    await tick();
    check(renderer._defaultViewState.reflection === null && !captured.reflections, "strength0 releases");
    renderer.setScreenSpaceReflectionsSettings({ strength: 1 });
    const beforeRetirement = renderer.frame_count;
    // Renderer composition can report publication-ready while an observation
    // waits on the GPU gate. Assert the actual gate and publication, not that
    // diagnostic precedence between two simultaneous deferrals is stable.
    for (let attempt = 0; attempt < 3; attempt++) {
      renderer.render(currentScene, camera);
      check(
        renderer.frame_count === beforeRetirement &&
          renderer._defaultViewState.reflection === null &&
          renderer._defaultViewState.reflectionRetirement !== null,
        "re-enable waits for the unresolved prior-owner fence"
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    releaseRetirement();
    renderer.retireReflections = retireReflections;
    await tick();
    currentScene = new Scene();
    await tick();
    check(renderer._defaultViewState.reflection === null, "empty releases");
    currentScene = scene;
    await tick();
    results.push({
      name: "settings-debug-abort-resize-native-fsr-empty",
      phase: renderer._defaultViewState.reflection.phase
    });
    const litCoat = ground.clearcoat_factor;
    ground.clearcoat_factor = 0;
    ground.is_unlit = true;
    // Structural edits may render the last complete publication while the new
    // one prepares. Assert the submitted replacement after explicit readiness.
    await renderer.prepare(scene);
    await tick();
    check(
      renderer._defaultViewState.reflection === null &&
        !renderer._lastFrameGraph.program.stages.includes("sssr"),
      `all-unlit releases: owner=${renderer._defaultViewState.reflection !== null}, profile=${renderer.graphics.render_world.runtime(scene).nativeMaterials.reflectionProfile}, lit=${renderer.graphics.render_world.runtime(scene).nativeMaterials.hasLit}, stages=${renderer._lastFrameGraph.program.stages}`
    );
    ground.is_unlit = false;
    ground.clearcoat_factor = litCoat;
    await renderer.prepare(scene);
    await tick();
    // A single material forces the dense ordinary route, without a second fixture.
    const baseMaterial = new StandardMaterial();
    baseMaterial.roughness_factor = 0.13;
    baseMaterial.metallic_factor = 0.8;
    const baseGraph = lowerStandardAppearanceGraph(baseMaterial, []);
    baseMaterial.appearance_definition = {
      schemaVersion: 1,
      graph: {
        nodes: [...baseGraph.nodes, { kind: "constant", width: 1, value: [0] }],
        outputs: { ...baseGraph.outputs, coatWeight: baseGraph.nodes.length }
      }
    };
    const baseScene = new Scene();
    baseScene.lights.environment = scene.lights.environment;
    baseScene.physical_environment.setSource("authored");
    baseScene.add(Mesh.from(geometry, baseMaterial, [8, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 8, 0, 0, -0.7, 0, 1]));
    await renderer.prepare(baseScene);
    currentScene = baseScene;
    await tick();
    check(
      reflectionInput.lobeCount === 1 && renderer._defaultViewState.reflection.active.lobes.length === 1,
      "immutable zero coat publication has exactly one real reflection lobe"
    );
    check(
      captured.reflections.lobeCount === 1 &&
        captured.reflections.receivers.size >= reflectionInput.width * reflectionInput.height * 28 &&
        renderer._defaultViewState.reflection.active.capacity.receiverBytes ===
          reflectionInput.width * reflectionInput.height * 28,
      "base-only Native producer publishes the full-capacity 28P indexed receiver"
    );
    check(
      renderer._defaultViewState.reflection.active.lobes.length === 1 &&
        renderer._defaultViewState.reflection.active.uniforms.length === 1,
      "absent coat has no history/uniform allocation"
    );
    await inspectEnergy();
    const baseProductScene = new Scene();
    baseProductScene.lights.environment = scene.lights.environment;
    baseProductScene.physical_environment.setSource("authored");
    for (const mesh of baseScene.instances.instances) baseProductScene.add(mesh.clone());

    await renderer.prepare(baseProductScene);
    currentScene = baseProductScene;
    await tick();
    check(
      (captured.geometry.residentClusters && captured.geometry.banks.length === 4) &&
        reflectionInput.lobeCount === 1 &&
        captured.reflections.lobeCount === 1,
      "Product geometry preserves immutable base-only Native publication and indexed sample ABI"
    );
    await inspectEnergy();
    renderer.render_debug_view = RenderDebugView.ScreenSpaceReflectionNormal;
    renderer.screenSpaceReflectionDebugLobe = 1;
    await tick();
    check(
      (await read("debug")).every((value, index) => value === (index % 4 === 3 ? 1 : 0)),
      "absent coat debug is explicitly inactive"
    );
    renderer.render_debug_view = RenderDebugView.None;
    renderer.screenSpaceReflectionDebugLobe = 0;
    const basePhase = renderer._defaultViewState.reflection.phase;
    currentScene = scene;
    abortAfter = true;
    try {
      await tick();
      throw new Error("lobe transition abort not raised");
    } catch (error) {
      check(error.message.includes("SSSR after-encode abort"), error.message);
    }
    check(
      renderer._defaultViewState.reflection.phase === basePhase &&
        renderer._defaultViewState.reflection.active.capacity.lobeCount === 1,
      "aborted lobe expansion preserves committed base-only history and phase"
    );
    await tick();
    check(
      reflectionInput.lobeCount === 2 &&
        renderer._defaultViewState.reflection.active.lobes.length === 2 &&
        !lastHistory,
      "retry atomically publishes the complete two-lobe workset and rejects old history"
    );
    results.push({ name: "base-only-indexed-native-and-lobe-expansion-abort-retry" });
    const denseScene = new Scene();
    denseScene.lights.environment = scene.lights.environment;
    denseScene.physical_environment.setSource("authored");
    denseScene.add(Mesh.from(geometry, ground, [8, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 8, 0, 0, -0.7, 0, 1]));
    await renderer.prepare(denseScene);
    currentScene = denseScene;
    await tick();
    check(captured.publication.bins.length === 1, "dense ordinary route");
    await inspectEnergy();
    currentScene = scene;
    await tick();
    // Same real Material/Geometry producers, now the normal Product path and MASK.
    ground.metallic_factor = 0;
    ground.transparency_mode = TransparencyMode.AlphaTested;
    const productScene = new Scene();
    productScene.lights.environment = scene.lights.environment;
    productScene.physical_environment.setSource("authored");
    for (const mesh of scene.instances.instances) productScene.add(mesh.clone());

    await renderer.prepare(productScene);
    check(
      renderer.graphics.render_world.runtime(productScene).nativeMaterials.reflectionProfile === "base-coat",
      "Enabled SSSR must prepare the actual initial Product material output"
    );
    currentScene = productScene;
    await tick();
    check((captured.geometry.residentClusters && captured.geometry.banks.length === 4), "Product route consumes compact Pages");
    const entries = captured.publication.entries;
    let widest = 0;
    for (const entry of entries) {
      const descriptor = captured.publication.descriptor(entry.programIndex);
      widest = Math.max(
        widest,
        descriptor.groups.flat().filter((e) => e.buffer && e.buffer.type !== "uniform").length
      );
      check(
        descriptor.groups.flat().filter((e) => e.storageTexture).length === 1,
        "Material Surface only writes HDR; full Seed has its own production stage"
      );
      check(
        descriptor.groups[0].find((e) => e.binding === 15)?.buffer.type === "storage",
        "all routes share receiver profile"
      );
    }
    check(widest === 11, `Current no-local-light Native storage footprint: ${widest}`);
    await inspectEnergy();
    check(captured.publication.rasterClasses.length > 0, "real MASK raster class");
    const maskedCount = (await receiver()).filter((v, i) => i % 16 === 15 && v & 2).length;
    ground.diffuse_color.a = 0;
    await tick();
    const clippedCount = (await receiver()).filter((v, i) => i % 16 === 15 && v & 2).length;
    check(maskedCount > 0 && clippedCount === 0, "MASK visibility controls receiver writes");
    ground.diffuse_color.a = 1;
    await tick();
    const denseProductScene = new Scene();
    denseProductScene.lights.environment = scene.lights.environment;
    denseProductScene.physical_environment.setSource("authored");
    denseProductScene.add(Mesh.from(geometry, ground, [8, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 8, 0, 0, -0.7, 0, 1]));

    await renderer.prepare(denseProductScene);
    currentScene = denseProductScene;
    await tick();
    check((captured.geometry.residentClusters && captured.geometry.banks.length === 4) && captured.publication.bins.length === 1, "dense Product route");
    await inspectEnergy();
    currentScene = productScene;
    await tick();
    results.push({ name: "Product-MASK-profile", widest });
    observeEnabled = false;
    if (device.features.has("timestamp-query")) {
      kernelTiming = {
        query: device.createQuerySet({ type: "timestamp", count: 64 }),
        resolve: device.createBuffer({
          size: 512,
          usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
        }),
        read: device.createBuffer({ size: 512, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }),
        labels: []
      };
    }
    renderer.resize(1920, 1080);
    camera.aspect = renderer.aspect_ratio;
    camera.update();
    const start = performance.now();
    await tick();
    const costMs = performance.now() - start;
    const kernelCosts = [];
    if (kernelTiming) {
      await kernelTiming.read.mapAsync(GPUMapMode.READ);
      const timestamps = new BigUint64Array(kernelTiming.read.getMappedRange());
      for (let index = 0; index < kernelTiming.labels.length; index++) {
        kernelCosts.push({
          stage: kernelTiming.labels[index],
          gpuMs: Number(timestamps[index * 2 + 1] - timestamps[index * 2]) / 1e6
        });
      }
      kernelTiming.read.unmap();
      kernelTiming.query.destroy();
      kernelTiming.resolve.destroy();
      kernelTiming.read.destroy();
      kernelTiming = null;
    }
    const reflectionOwner = renderer._defaultViewState.reflection;
    const observation = work.at(-1);
    await observation.staging.mapAsync(GPUMapMode.READ);
    const counters = Array.from(new Uint32Array(observation.staging.getMappedRange()));
    observation.staging.unmap();
    check(counters[0] <= 1920 * 1080 && counters[1] <= 240 * 135, "1080p full work capacity");
    check(
      observation.dispatches === observation.capacity.mipCount + 11,
      "two fixed-rate lobe chains; logical mip0 is borrowed and Base classify is fused"
    );
    check(
      reflectionOwner.allocatedBytes < reflectionOwner.reservedBytes,
      "actual owner excludes borrowed receiver/output"
    );
    results.push({
      name: "1080p-real-resources",
      ownedBytes: reflectionOwner.allocatedBytes,
      reservedBytes: reflectionOwner.reservedBytes,
      receiverBytes: captured.reflections.receivers.size,
      coatRays: counters[0],
      coatTiles: counters[1],
      computePasses: observation.dispatches,
      transitionOwnerBytes: observation.allocated,
      transitionReservedBytes: observation.reserved,
      singleColdFrameCpuAndQueueMs: costMs,
      singleColdFrameKernelGpu: kernelCosts,
      note: "Includes CPU preparation and queue wait; not GPU frame time or speedup."
    });
    renderer.resize(65, 49);
    camera.aspect = renderer.aspect_ratio;
    camera.update();
    await tick();
    for (const pair of observations.values()) pair.buffer.destroy();
    observations.clear();
    for (const item of work) item.staging.destroy();
    work.length = 0;
    const desired = renderer.screenSpaceReflectionsSettings;
    renderer.screenSpaceReflectionDebugLobe = 1;
    device.destroy();
    await device.lost;
    const replacementAdapter = await navigator.gpu.requestAdapter({ featureLevel: "core" });
    if (!replacementAdapter) throw new Error("Missing replacement adapter");
    const replacementDevice = await replacementAdapter.requestDevice({
      requiredFeatures: features,
      requiredLimits: {
        maxStorageBuffersPerShaderStage: 16,
        maxSampledTexturesPerShaderStage: Math.min(19, adapter.limits.maxSampledTexturesPerShaderStage)
      }
    });
    renderer = await renderer.recoverAfterDeviceLoss({
      adapter: replacementAdapter,
      device: replacementDevice
    });
    device = renderer.device;
    observeTextures();
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    check(
      JSON.stringify(renderer.screenSpaceReflectionsSettings) === JSON.stringify(desired) &&
        renderer.screenSpaceReflectionDebugLobe === 1,
      "recovery preserves desired settings"
    );
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    renderer.setAmbientOcclusionSettings({ enabled: false });
    instrument();
    await tick();
    results.push({
      name: "controlled-device-loss-recovery",
      phase: renderer._defaultViewState.reflection.phase
    });
    // Short wiring check against the real physical IBL/Sky/Aerial producers.
    renderer.destroy();
    renderer = new Renderer({
      autoExposure: false,
      fixedExposure: 1,
      enablePhysicalEnvironment: true,
      enableVsm: false,
      screenSpaceReflections: { enabled: true, reflectionResolution: "full-rate" }
    });
    await renderer.initialize({ context });
    device = renderer.device;
    observeTextures();
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.pixel_ratio = 1;
    renderer.resize(65, 49);
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    const physicalScene = new Scene();
    renderer.setAmbientOcclusionSettings({ enabled: false });
    for (const mesh of scene.instances.instances) physicalScene.add(mesh.clone());
    await renderer.prepare(physicalScene);
    currentScene = physicalScene;
    baselineCheck = false;
    observeEnabled = true;
    instrument();
    await tick();
    await inspectEnergy();
    neutralRecords = await receiver();
    renderer.setAmbientOcclusionSettings({ enabled: true, mode: "directional" });
    await tick();
    await checkAoReceivers("physical-IBL-base-coat-AO");
    const directDomain = await receiver();
    // Exercise the donor aperture below saturation; a near-normal Sun can be
    // correctly neutral even when scalar AO is dark.
    physicalScene.physical_environment.setSun(normalize3([1, 0.2, 0.1]), [1.474, 1.8504, 1.91198]);
    physicalScene.physical_environment.setLightingDiagnostic("direct-only", false);
    await tick();
    const directAoOn = await read("H");
    const directAo = await read("ao"),
      directRecords = await receiver();
    const directView = Array.from(captured.viewMatrix);
    renderer.setAmbientOcclusionSettings({ enabled: false });
    await tick();
    const directAoOff = await read("H");
    let directChecked = 0,
      directDarkened = 0,
      directError = 0;
    for (let p = 0; p < 65 * 49; p++) {
      if ((directDomain[p * 16 + 15] & 6) !== 6) continue;
      const decoded = decodeDirectional(directAo[p]);
      const cameraBent = [decoded[0], decoded[1], -decoded[2]];
      const bent =
        decoded[3] === 1
          ? directRecords.slice(p * 16, p * 16 + 3)
          : normalize3(
              [0, 1, 2].map((c) => cameraBent.reduce((sum, v, j) => sum + v * directView[c * 4 + j], 0))
            );
      const micro = microVisibility(bent, physicalScene.physical_environment.sunDirectionWorld, decoded[3]);
      for (let c = 0; c < 3; c++) {
        const at = p * 4 + c,
          expected = directAoOff[at] * micro;
        const error = Math.abs(directAoOn[at] - expected);
        check(
          error <= Math.max(2 ** -20, Math.abs(expected) * 0.0025),
          `Sun micro visibility ${p}/${c}: ${error}`
        );
        directError = Math.max(directError, error);
        if (directAoOff[at] > 0.001 && micro < 0.9) directDarkened++;
        directChecked++;
      }
    }
    check(directChecked > 0, "Sun micro receiver domain missing");
    results.push({
      name: "physical-Sun-per-light-micro-visibility",
      checked: directChecked,
      darkened: directDarkened,
      maxError: directError
    });
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.setAmbientOcclusionSettings({ enabled: true, mode: "directional" });
    physicalScene.physical_environment.setLightingDiagnostic("all", false);
    await tick();
    const allLobes = await read("H"),
      allLobeRecords = await receiver();
    const separated = [];
    for (const mode of ["diffuse-only", "base-specular-only", "coat-only", "direct-only", "emissive-only"]) {
      physicalScene.physical_environment.setLightingDiagnostic(mode, false);
      await tick();
      separated.push(await read("H"));
      const selected = await receiver();
      let active = 0;
      for (let p = 0; p < 65 * 49; p++) {
        const at = p * 16,
          flags = selected[at + 15];
        const mask = mode === "base-specular-only" ? 2 : mode === "coat-only" ? 4 : 0;
        check((flags & 6) === (allLobeRecords[at + 15] & mask), `${mode} selects exactly its receiver lobe`);
        if ((flags & mask) !== 0) {
          active++;
          const start = mode === "coat-only" ? 11 : 8;
          const end = mode === "coat-only" ? 12 : 11;
          for (let c = start; c < end; c++) {
            check(selected[at + c] === allLobeRecords[at + c], `${mode} preserves actual AO response`);
          }
        }
      }
      if (mode === "base-specular-only" || mode === "coat-only")
        check(active > 0, `${mode} actual receivers`);
    }
    let maximumLobeSumError = 0,
      lobePixels = 0;
    for (let p = 0; p < 65 * 49; p++) {
      if ((allLobeRecords[p * 16 + 15] & 6) === 0) continue;
      lobePixels++;
      for (let c = 0; c < 3; c++) {
        const at = p * 4 + c;
        const sum = separated.reduce((value, lobe) => value + lobe[at], 0);
        const error = Math.abs(allLobes[at] - sum);
        check(
          error <= Math.max(2 ** -20, Math.abs(allLobes[at]) * 0.0025),
          `actual diagnostic HDR lobe sum ${p}/${c}`
        );
        maximumLobeSumError = Math.max(maximumLobeSumError, error);
      }
    }
    check(lobePixels > 0, "actual lit diagnostic domain");
    results.push({
      name: "physical-diagnostic-lobe-sum-and-selected-AO-receivers",
      lobePixels,
      maximumLobeSumError
    });
    check(
      renderer._lastFrameGraph.program.stages.indexOf("environment-resolve") >
        renderer._lastFrameGraph.program.stages.indexOf("sssr"),
      "physical chain follows correction"
    );
    results.push({ name: "physical-IBL-Sky-Aerial-wiring" });
    // Controlled inputs to the unchanged production Surface: identical scalar,
    // distinct real directions, and a known grayscale oct irradiance gradient.
    const fixtureAo = device.createTexture({
      label: "Oracle directional input",
      size: [1, 1],
      format: "r32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
    });
    const gradient = device.createTexture({
      label: "Oracle oct irradiance",
      size: [16, 16],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const gradientData = new Float32Array(16 * 16 * 4);
    for (let y = 0; y < 16; y++)
      for (let x = 0; x < 16; x++)
        gradientData.set(
          [0.5 + (2 * (x + 0.5)) / 16, 0.5 + (2 * (x + 0.5)) / 16, 0.5 + (2 * (x + 0.5)) / 16, 1],
          (y * 16 + x) * 4
        );
    device.queue.writeTexture({ texture: gradient }, Uint16Array.from(gradientData, encodeFloat16),
      { bytesPerRow: 16 * 8 }, [16, 16]);
    try {
      const directions = [
        [0.8, 0.5, 0.3],
        [-0.8, 0.5, 0.3]
      ].map((n) => n.map((v) => v / Math.hypot(...n)));
      for (const cameraPosition of [
        [2, 2, 5],
        [-3, 2, 4]
      ]) {
        camera.position.set(...cameraPosition);
        camera.lookAt({ x: 0, y: 0, z: 0 });
        camera.update();
        directionalFixture = { texture: fixtureAo, irradiance: gradient, world: [0, 1, 0], visibility: 1 };
        physicalScene.physical_environment.setLightingDiagnostic("all", false);
        await tick();
        neutralRecords = await receiver();
        const captures = [];
        for (const world of directions) {
          directionalFixture.world = world;
          directionalFixture.visibility = 0.35;
          physicalScene.physical_environment.setLightingDiagnostic("all", false);
          await tick();
          await checkAoReceivers("controlled-direction-" + cameraPosition.join(",") + "/" + world[0]);
          physicalScene.physical_environment.setLightingDiagnostic("diffuse-only", false);
          await tick();
          captures.push({
            hdr: await read("H"),
            ao: decodeDirectional((await read("ao"))[0]),
            view: Array.from(captured.viewMatrix),
            records: await receiver()
          });
        }
        const expected = captures.map((state) => {
          const view = state.view,
            n = [state.ao[0], state.ao[1], -state.ao[2]];
          const world = [0, 1, 2].map((c) => n.reduce((sum, v, j) => sum + v * view[c * 4 + j], 0));
          const length = Math.hypot(...world);
          const direction = world.map((v, c) => v / length + (c === 1 ? 1 : 0));
          const u = 0.5 + (0.5 * direction[0]) / direction.reduce((sum, v) => sum + Math.abs(v), 0);
          return 0.5 + 2 * u;
        });
        const ratio = expected[1] / expected[0];
        let checked = 0,
          maxError = 0;
        for (let p = 0; p < 65 * 49; p++) {
          const at = p * 16;
          if ((neutralRecords[at + 15] & 6) !== 6) continue;
          if (
            captures.some(
              (state) => state.records[at + 1] !== 1 || state.records[at] !== 0 || state.records[at + 2] !== 0
            )
          )
            continue;
          for (let c = 0; c < 3; c++) {
            const a = captures[0].hdr[p * 4 + c],
              b = captures[1].hdr[p * 4 + c];
            if (a <= 1e-5) continue;
            const error = Math.abs(b - a * ratio);
            check(
              error <= Math.max(2 ** -20, Math.abs(b) * 0.0025),
              "directional diffuse GPU/independent oct ratio " + p + "/" + c + ": " + error
            );
            maxError = Math.max(maxError, error);
            checked++;
          }
        }
        check(checked > 100 && Math.abs(ratio - 1) > 0.1, "directional diffuse test is not vacuous");
        results.push({
          name: "controlled-directional-diffuse-camera-transform",
          cameraPosition,
          checked,
          maxError,
          expectedRatio: ratio
        });
      }
      // Each ordinary light runs through its real finalized local-light list.
      // Compare the full Base/Coat direct BRDF against a neutral-AO frame;
      // independent per-pixel light directions determine the expected ratio.
      camera.position.set(2, 2, 5);
      camera.lookAt({ x: 0, y: 0, z: 0 });
      camera.update();
      physicalScene.physical_environment.setSun([0, 1, 0], [0, 0, 0]);
      physicalScene.physical_environment.setLightingDiagnostic("direct-only", false);
      for (const [kind, Type] of [
        ["sun", null],
        ["directional", DirectionalLight],
        ["point", PointLight],
        ["spot", SpotLight]
      ]) {
        const light = Type ? new Type() : null;
        if (light) {
          light.intensity = 3;
          light.position.set(2, 3, 1);
          light.setDirection(normalize3([-2, -3, -1]));
          if (kind !== "directional") {
            light.distance = 100;
            light.radius = 0.1;
          }
          if (kind === "spot") {
            light.angle = Math.PI / 2;
            light.penumbra = 0.2;
          }
          physicalScene.add(light);
        } else {
          physicalScene.physical_environment.setSun(normalize3([2, 3, 1]), [1.474, 1.8504, 1.91198]);
        }
        directionalFixture = { texture: fixtureAo, irradiance: gradient, world: [-1, 0.1, 0], visibility: 1 };
        physicalScene.physical_environment.setLightingDiagnostic("all", false);
        await tick();
        const localDomain = await receiver();
        physicalScene.physical_environment.setLightingDiagnostic("direct-only", false);
        await tick();
        const neutral = await read("H");
        directionalFixture.world = normalize3([-1, 0.1, 0]);
        directionalFixture.visibility = 0.35;
        await tick();
        const shaded = await read("H"),
          depth = await read("depth"),
          ao = decodeDirectional((await read("ao"))[0]);
        const records = await receiver(),
          view = captured.viewMatrix;
        const cameraBent = [ao[0], ao[1], -ao[2]];
        const bent = normalize3(
          [0, 1, 2].map((c) => cameraBent.reduce((sum, v, j) => sum + v * view[c * 4 + j], 0))
        );
        const inverse = reflectionInput.camera.inverseViewProjection;
        let checked = 0,
          maxError = 0,
          darkened = 0;
        for (let p = 0; p < 65 * 49; p++) {
          if ((localDomain[p * 16 + 15] & 6) !== 6) continue;
          const clip = [
            (2 * ((p % 65) + 0.5)) / 65 - 1,
            1 - (2 * (Math.floor(p / 65) + 0.5)) / 49,
            depth[p],
            1
          ];
          const h = [0, 1, 2, 3].map((row) =>
            clip.reduce((sum, v, col) => sum + v * inverse[col * 4 + row], 0)
          );
          const position = h.slice(0, 3).map((v) => v / h[3]);
          const direction =
            kind === "directional" || kind === "sun"
              ? normalize3([2, 3, 1])
              : normalize3(position.map((v, c) => [2, 3, 1][c] - v));
          const micro = microVisibility(bent, direction, ao[3]);
          for (let c = 0; c < 3; c++) {
            const index = p * 4 + c,
              expected = neutral[index] * micro;
            if (neutral[index] < 1e-4) continue;
            const error = Math.abs(shaded[index] - expected);
            check(
              error <= Math.max(2 ** -20, Math.abs(expected) * 0.0025),
              `${kind} micro ${p}/${c}: ${error}`
            );
            maxError = Math.max(maxError, error);
            checked++;
            if (micro < 0.8) darkened++;
          }
        }
        check(checked > 100 && darkened > 100, `${kind} actual micro consumers missing/vacuous`);
        results.push({ name: `local-${kind}-micro-full-BRDF`, checked, darkened, maxError });
        if (light) physicalScene.remove(light);
        else physicalScene.physical_environment.setSun([0, 1, 0], [0, 0, 0]);
        await tick();
      }
    } finally {
      directionalFixture = null;
      fixtureAo.destroy();
      gradient.destroy();
    }
    // Focus the changed ABI/finish boundary on actual Product + SurfelGI + AO +
    // FSR3. The broad SurfelGI oracle has unrelated texture/stripe/recovery work;
    // this fixture must consume real new owners without replacing a producer.
    renderer.destroy();
    // Readback staging belongs to the validation device epoch too. Texture
    // extent/format equality cannot permit reuse on the next real device.
    for (const pair of observations.values()) pair.buffer.destroy();
    observations.clear();
    renderer = new Renderer({
      autoExposure: false,
      fixedExposure: 1,
      enablePhysicalEnvironment: true,
      enableVsm: true,
      screenSpaceReflections: { enabled: true, reflectionResolution: "full-rate" }
    });
    await renderer.initialize({ context });
    device = renderer.device;
    observeTextures();
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.pixel_ratio = 1;
    renderer.resize(65, 49);
    renderer.bloom_enabled = false;
    instrument();
    const combinedScene = new Scene();
    combinedScene.physical_environment.setSun(normalize3([1, 2, 1]), [1, 1, 1]);
    for (const mesh of scene.instances.instances) combinedScene.add(mesh.clone());

    await renderer.prepare(combinedScene);
    currentScene = combinedScene;
    renderer.fsr3_enabled = true;
    renderer.temporal_jitter_enabled = true;
    renderer.setAmbientOcclusionSettings({ enabled: true, mode: "directional" });
    renderer.setSurfelGiSettings({ enabled: true, capacity: 128 });
    await tick();
    await tick();
    const combinedStages = renderer.mainFrameGraphEvidence().program.stages;
    check(
      renderer.surfelGiEvidence(combinedScene)?.frames.some((frame) => frame > 0),
      "real SurfelGI world history committed alongside SSR"
    );
    check(
      combinedStages.includes("sssr") && combinedStages.includes("fsr3") && (captured.geometry.residentClusters && captured.geometry.banks.length === 4),
      "combined Product Native/SSSR/FSR3 production stages"
    );
    check(
      renderer._vsm !== null && combinedStages.includes("xe-gtao") && combinedStages.includes("vsm"),
      "real VSM and AO producers are enabled in the combined frame"
    );
    const combinedHdr = await read("corrected");
    check(combinedHdr.every(Number.isFinite), "combined pre-FSR HDR is finite");
    const combinedEnergy = await inspectEnergy();
    renderer.setSurfelGiSettings({ enabled: false });
    await tick();
    check(
      renderer.surfelGiEvidence(combinedScene) === null && (await read("corrected")).every(Number.isFinite),
      "GI retirement retains finite corrected HDR and the SSR owner"
    );
    results.push({ name: "Product-SurfelGI-VSM-AO-SSSR-native-AA-composition", combinedEnergy });
    check(errors.length === 0, errors.join("\n"));
    return { ok: true, results, errors };
  } finally {
    for (const queue of queueReads) {
      queue.rays.destroy();
      queue.counts.destroy();
    }
    for (const item of work) item.staging.destroy();
    for (const pair of observations.values()) pair.buffer.destroy();
    SssrRuntime.prototype.encode = originalSssrEncode;
    NativeSurface.prototype.prepareFrameNow = nativePrepare;
    renderer.destroy();
    await device.queue.onSubmittedWorkDone();
    device.destroy();
  }
}
