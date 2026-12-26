import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { armCaptureTaps, clearCaptureTaps } from "../../.test-dist/devtools/CaptureTaps.js";
import { buildFrameProgram, FrameProgramCache } from "../../.test-dist/render/program/FrameProgram.js";
import { VisibilityFeature } from "../../.test-dist/render/features/VisibilityFeature.js";
import { lowerFrameProgram } from "../../.test-dist/render/program/FrameProgramLowering.js";
import { assertFrameProgramBindings } from "../../.test-dist/render/program/FrameProgramBindings.js";
import { HzbHistoryState } from "../../.test-dist/render/HzbHistory.js";
import {
  FrameGraph,
  FrameGraphBindingLayout,
  FrameGraphContext,
} from "../../.test-dist/framegraph/FrameGraph.js";
import { BloomPass } from "../../.test-dist/render/passes/BloomPass.js";
import { SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS } from "../../.test-dist/render/reflections/ScreenSpaceReflectionsSettings.js";
import { AMBIENT_OCCLUSION_DEFAULT_SETTINGS } from "../../.test-dist/render/ao/AmbientOcclusionSettings.js";

const scene = {
  kind: "scene",
  intent: "present",
  viewFamily: "main",
  outputWidth: 1280,
  outputHeight: 720,
  outputFormat: "bgra8unorm",
  capabilityProfile: "device-1",
  internalWidth: 640,
  internalHeight: 360,
  virtualGeometry: true,
  virtualBankCount: 2,
  previousHzb: true,
  currentHzbLateRecheck: false,
  activeSets: [0],
  hasLit: true,
  physicalEnvironment: true,
  environmentSource: "physical",
};

test("physical composite capture cannot reuse the unarmed graph or tax it after disarming", () => {
  const cache = new FrameProgramCache();
  const regular = cache.getOrCreate(scene);
  try {
    armCaptureTaps(["physical.composite"]);
    const observed = cache.getOrCreate(scene);
    assert.notEqual(observed.key, regular.key);
    assert.equal(observed.request.capturePhysicalComposite, true);
  } finally {
    clearCaptureTaps();
  }
  assert.equal(cache.getOrCreate(scene), regular);
});

test("VT FrameGraph admits the complete image format set and rejects impossible counts", () => {
  for (const virtualTextureBanks of [0, 4, 5, 6]) {
    const program = buildFrameProgram({ ...scene, virtualTextureBanks });
    assert.equal(program.request.virtualTextureBanks, virtualTextureBanks);
  }
  for (const virtualTextureBanks of [-1, 7, 1.5]) {
    assert.throws(() => buildFrameProgram({ ...scene, virtualTextureBanks }), /five format pools/);
  }
});

test("explicit bootstrap omits shadow/AO/reflection products without changing full demand", () => {
  const bootstrap = buildFrameProgram({ ...scene, bootstrapShading: true, aoProfile: "off",
    reflectionProfile: "off", shadowProfile: "shadow-disabled" });
  for (const product of ["shadow-demand", "shadow-sampling"]) {
    assert.equal(bootstrap.products.includes(product), false);
  }
  const full = buildFrameProgram({ ...scene, shadowProfile: "vsm-directional-high" });
  assert.ok(full.products.includes("deferred-gbuf"));
  assert.ok(full.products.includes("shadow-demand"));
  assert.notEqual(bootstrap.key, full.key);
});

test("native material and VT diagnostics consume the actual Surface before reconstruction", () => {
  for (const debugView of ["base-color", "shading-normal", "roughness", "vt-wanted-mip", "vt-actual-mip", "vt-fallback", "vt-fallback-overlay", "vt-pages", "vt-page-overlay"]) {
    const program = buildFrameProgram({ ...scene, debugView });
    const surface = program.facts.find((fact) => fact.product === "surface-radiance");
    assert.ok(surface.consumers.includes("debug-view"), debugView);
    assert.ok(program.stages.indexOf("surface") < program.stages.indexOf("debug-view"));
  }
});

test("GI is the single indirect-diffuse producer after VSM, unified HZB, and G-Buffer, before DeferredResolve", () => {
  const program = buildFrameProgram({ ...scene, globalIllumination: "performance", shadowProfile: "vsm-directional-high" });
  const stages = program.stages;
  assert.ok(stages.indexOf("vsm") < stages.indexOf("global-illumination"));
  assert.ok(stages.indexOf("hzb") < stages.indexOf("global-illumination"));
  assert.ok(stages.indexOf("surface-gbuffer") < stages.indexOf("global-illumination"));
  assert.ok(stages.indexOf("global-illumination") < stages.indexOf("surface"));
  const diffuse = program.facts.find((fact) => fact.product === "indirect-diffuse");
  assert.equal(diffuse.producer, "global-illumination");
  assert.equal(diffuse.version, "history-role");
  assert.equal(diffuse.format, "rgba16float");
  assert.deepEqual(diffuse.consumers, ["surface"]);
  // Performance D is half extent; Native bilaterally upsamples.
  assert.deepEqual(diffuse.extent, [320, 180]);
  const hzb = program.facts.find((fact) => fact.product === "hzb");
  assert.equal(hzb.producer, "hzb");
  assert.equal(hzb.format, "rg32float");
  assert.ok(hzb.consumers.includes("global-illumination"));
  const quality = buildFrameProgram({ ...scene, globalIllumination: "quality" });
  assert.deepEqual(quality.facts.find((fact) => fact.product === "indirect-diffuse").extent, [640, 360]);
  assert.notEqual(quality.key, program.key);
  assert.equal(program.facts.some((fact) => /residual|gi-source|surfel/.test(fact.product)), false);
});

test("unified rg32float HZB pyramid has one producer shared by GI, SSSR, and inline VBAO in surface", () => {
  const program = buildFrameProgram({
    ...scene,
    previousHzb: false,
    currentHzbLateRecheck: false,
    globalIllumination: "performance",
    reflectionProfile: "base-coat",
    aoProfile: "fast",
  });
  const hzb = program.facts.filter((fact) => fact.product === "hzb");
  assert.equal(hzb.length, 1);
  assert.equal(hzb[0].format, "rg32float");
  assert.deepEqual([...hzb[0].consumers].sort(), ["global-illumination", "sssr", "surface"]);
  assert.equal(program.stages.filter((stage) => stage === "hzb").length, 1);
  const off = buildFrameProgram({ ...scene, previousHzb: false, currentHzbLateRecheck: false });
  assert.equal(off.products.includes("hzb"), false);
  assert.equal(off.products.includes("indirect-diffuse"), false);
});

test("Bloom upsamples each mip at its high input extent", () => {
  const previousUsage = globalThis.GPUTextureUsage;
  const previousStage = globalThis.GPUShaderStage;
  globalThis.GPUTextureUsage = { STORAGE_BINDING: 1, TEXTURE_BINDING: 2 };
  globalThis.GPUShaderStage = { COMPUTE: 4 };
  try {
    const device = {
      createSampler: () => ({}),
      createShaderModule: () => ({}),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createComputePipeline: () => ({}),
    };
    const graph = new FrameGraph("Bloom extents");
    const sceneColor = graph.create_resource("test/scene", {
      kind: "transient_texture",
      width: 640,
      height: 360,
      format: "rgba16float",
      domain: "output-full",
      usage: 3,
    });
    const preExposure = graph.import_resource("test/pre-exposure", { kind: "imported" }, {});
    const bloomResult = new BloomPass(device).addToGraph(graph, { scene: sceneColor, preExposure, width: 640, height: 360 });
    assert.ok(bloomResult !== null);
    const pyrNode = Array.from({ length: graph.resourceNodeCount }, (_, id) => graph.getResourceNode(id)).find(
      (node) => node.name === "Bloom/pyramid",
    );
    const upNode = Array.from({ length: graph.resourceNodeCount }, (_, id) => graph.getResourceNode(id)).find(
      (node) => node.name === "Bloom/up0",
    );
    assert.ok(pyrNode && upNode);
    const pyrDesc = graph.getDescriptor(pyrNode.id);
    const upDesc = graph.getDescriptor(upNode.id);
    assert.equal(pyrDesc.width, 640 >> 1);
    assert.equal(pyrDesc.height, 360 >> 1);
    assert.equal(pyrDesc.mipLevelCount, 6);
    assert.equal(upDesc.width, 640 >> 1);
    assert.equal(upDesc.height, 360 >> 1);
    assert.equal(upDesc.mipLevelCount, 5);
    assert.equal(
      Array.from({ length: graph.resourceNodeCount }, (_, id) => graph.getResourceNode(id)).some(
        (node) => node.name === "Bloom/bloom HDR",
      ),
      false,
    );
    assert.equal(new BloomPass(device).addToGraph(graph, { scene: sceneColor, preExposure, width: 640, height: 360, enabled: false }), null);
  } finally {
    globalThis.GPUTextureUsage = previousUsage;
    globalThis.GPUShaderStage = previousStage;
  }
});

test("Frame Program closes the current scene product demand with a structural key", () => {
  const first = buildFrameProgram(scene);
  const sameShape = buildFrameProgram({ ...scene, activeSets: [0] });
  assert.equal(first.key, sameShape.key);
  assert.equal(Object.hasOwn(first.request, "activeExceptionLanes"), false);
  for (const product of [
    "visibility",
    "depth",
    "hzb",
    "meshlet-work",
    "local-light-work",
    "surface-radiance",
    "temporal-seed",
    "environment-resolved-hdr",
    "reconstructed-color",
    "swapchain",
  ])
    assert.ok(first.products.includes(product), product);
  assert.equal(first.directLighting, true);
  assert.deepEqual(first.facts.find((fact) => fact.product === "local-light-work").consumers, ["surface"]);
  assert.deepEqual(first.facts.find((fact) => fact.product === "hzb").consumers, ["visibility"]);
  assert.notEqual(first.key, buildFrameProgram({ ...scene, internalWidth: 800 }).key);
  const noEnvironment = buildFrameProgram({ ...scene, physicalEnvironment: false, environmentSource: "none" });
  assert.ok(!noEnvironment.products.includes("sky-radiance"));
  assert.ok(!noEnvironment.products.includes("environment-resolved-hdr"));
  const unlit = buildFrameProgram({ ...scene, hasLit: false });
  assert.ok(!unlit.products.includes("local-light-work"));
  assert.deepEqual(first.facts.find((fact) => fact.product === "temporal-seed").consumers, [
    "native-taa",
  ]);
  assert.ok(!first.products.includes("shading-work"));
  assert.deepEqual(first.facts.find((fact) => fact.product === "visibility").extent, [640, 360]);
  assert.equal(first.facts.find((fact) => fact.product === "temporal-seed").format, "rg32uint");
});

test("local-light occupancy depends on raw winner/depth and cannot force Geometry HZB", () => {
  const program = buildFrameProgram({ ...scene, previousHzb: false, currentHzbLateRecheck: false });
  assert.equal(program.buildHzb, false);
  assert.ok(!program.products.includes("hzb"));
  assert.ok(program.products.includes("local-light-work"));
  assert.ok(program.bindingRoles.includes("local-light-work"));
});

test("Card H/M5 inline 32-bit VBAO runs inside surface with 0 standalone contact-ao stage while demanding shared HZB", () => {
  const high = buildFrameProgram({ ...scene, previousHzb: false, currentHzbLateRecheck: false, aoProfile: "directional" });
  const off = buildFrameProgram({ ...scene, previousHzb: false, currentHzbLateRecheck: false, aoProfile: "off" });
  assert.ok(!high.stages.includes("contact-ao"));
  assert.ok(!high.products.includes("indirect-visibility"));
  assert.ok(high.products.includes("hzb"));
  assert.ok(high.facts.find((fact) => fact.product === "hzb").consumers.includes("surface"));
  assert.ok(!off.stages.includes("contact-ao"));
  assert.ok(!off.products.includes("hzb"));
  assert.notEqual(high.key, off.key);
  assert.throws(
    () => buildFrameProgram({ ...scene, hasLit: false, aoProfile: "directional" }),
    /lit Surface consumer/u,
  );
  const unlit = buildFrameProgram({ ...scene, hasLit: false, aoProfile: "off" });
  assert.ok(!unlit.stages.includes("contact-ao"));
});

test("manual AO profiles select distinct structural identities and reject adaptive", () => {
  const fast = buildFrameProgram({ ...scene, aoProfile: "fast" });
  const reference = buildFrameProgram({ ...scene, aoProfile: "reference" });
  assert.notEqual(fast.key, reference.key);
  assert.ok(!fast.stages.includes("contact-ao"));
  assert.ok(!reference.stages.includes("contact-ao"));
  assert.throws(() => buildFrameProgram({ ...scene, aoProfile: "adaptive" }), /manual fixed profile/);
});

test("AO debug keeps debug-view stage without standalone indirect-visibility product", () => {
  const enabled = buildFrameProgram({ ...scene, aoProfile: "directional", debugView: "ambient-occlusion" });
  assert.ok(enabled.stages.includes("debug-view"));
  assert.ok(!enabled.products.includes("indirect-visibility"));
  const disabled = buildFrameProgram({ ...scene, aoProfile: "off", debugView: "ambient-occlusion" });
  assert.ok(disabled.stages.includes("debug-view"));
  assert.ok(!disabled.products.includes("indirect-visibility"));
});

test("directional shadows demand independent Geometry only for an enabled lit consumer", () => {
  for (const shadowProfile of ["vsm-directional-high", "vsm-directional-bounded"]) {
    assert.throws(
      () => buildFrameProgram({ ...scene, physicalEnvironment: false, environmentSource: "none", shadowProfile }),
      /Physical Sun consumer/,
    );
    const plan = buildFrameProgram({ ...scene, shadowProfile });
    assert.ok(plan.stages.includes("vsm"));
    assert.deepEqual(plan.facts.find((fact) => fact.product === "shadow-geometry-work").consumers, ["vsm"]);
    assert.ok(plan.products.includes("shadow-allocation"));
  }
  for (const shadowProfile of ["off", "shadow-disabled"]) {
    const plan = buildFrameProgram({ ...scene, shadowProfile });
    assert.ok(!plan.stages.includes("vsm"));
    for (const product of ["shadow-geometry-work", "shadow-sampling", "shadow-demand", "shadow-allocation"]) {
      assert.ok(!plan.products.includes(product), product);
    }
  }
  assert.throws(
    () => buildFrameProgram({ ...scene, hasLit: false, shadowProfile: "vsm-directional-high" }),
    /lit Surface consumer/,
  );
  const unlit = buildFrameProgram({ ...scene, hasLit: false, shadowProfile: "off" });
  assert.ok(!unlit.products.includes("shadow-geometry-work"));
  const noSun = buildFrameProgram({ ...scene, physicalEnvironment: false, environmentSource: "none", shadowProfile: "shadow-disabled" });
  assert.ok(!noSun.stages.includes("vsm"));
  assert.ok(!noSun.products.includes("shadow-sampling"));
});

test("Shadow sampling is a committed work-domain product with a real Physical Sun consumer", () => {
  const plan = buildFrameProgram({ ...scene, internalWidth: 641, shadowProfile: "vsm-directional-high" });
  const mask = plan.facts.find((fact) => fact.product === "shadow-sampling");
  assert.equal(mask.domain, "gpu-work");
  assert.equal(mask.format, "structured-buffer");
  assert.equal(mask.extent, null);
  assert.deepEqual(mask.consumers, ["surface"]);
  const noSun = buildFrameProgram({
    ...scene,
    physicalEnvironment: false, environmentSource: "none",
    shadowProfile: "shadow-disabled",
  });
  assert.ok(!noSun.products.includes("shadow-sampling"));
  assert.throws(
    () => buildFrameProgram({ ...scene, hasLit: false, shadowProfile: "vsm-directional-high" }),
    /VSM requires a lit Surface consumer/,
  );
  assert.ok(!noSun.products.includes("shadow-geometry-work"));
});

test("Program cache reuses the finite set shape and evicts by LRU", () => {
  const cache = new FrameProgramCache(2);
  const first = cache.getOrCreate(scene);
  assert.equal(cache.getOrCreate({ ...scene, activeSets: [0] }), first);
  const second = cache.getOrCreate({ ...scene, outputWidth: 1920 });
  assert.notEqual(second, first);
  cache.getOrCreate(scene); // first becomes most recently used
  cache.getOrCreate({ ...scene, internalWidth: 800 });
  assert.equal(cache.getOrCreate(scene), first);
  assert.notEqual(cache.getOrCreate({ ...scene, outputWidth: 1920 }), second);
  cache.clear();
  assert.notEqual(cache.getOrCreate(scene), first);
});

test("Frame Program lowering wires owner resource contracts through Present", () => {
  globalThis.GPUTextureUsage ??= { RENDER_ATTACHMENT: 1, STORAGE_BINDING: 2, TEXTURE_BINDING: 4 };
  const request = {
    ...scene,
    virtualGeometry: false,
    virtualBankCount: 0,
    previousHzb: false,
    activeSets: [0],
    hasLit: false,
    physicalEnvironment: false, environmentSource: "none",
    capabilityProfile: "7",
  };
  const plan = buildFrameProgram(request);
  const resource = {};
  let surfaceInstances, producedFrameInstances;
  const runtime = {
    virtualGeometry: null,
    activeShadingSummary: {
      binRefCounts: Array(64).fill(0),
      standardSetRefCounts: new Uint32Array([1]),
      coatedSetRefCounts: new Uint32Array([0]),
    },
    nativeMaterials: { reflectionProfile: "off", ambientOcclusionProfile: "off", hasLit: false, publication: { materialSlotCount: 16 } },
    materialResources: {
      materialRecords: resource,
      textureRouteRecords: resource,
      surfaceResidencyVersions: resource,
      localVariation: resource,
      bindingSets: [
        {
          id: 0,
          textureBankMask: 0xffff,
          textureBanks: Array(16).fill(resource),
          bankDescriptors: Array.from({ length: 16 }, (_, bindingSlot) => ({ bindingSlot })),
        },
      ],
    },
    counterSink: resource,
  };
  runtime.activeShadingSummary.binRefCounts[0] = 1;
  const job = {
    runtime,
    width: 640,
    height: 360,
    assets: {
      sparseShading: {
        assetMetadataHeap: resource,
        vertexPayloadHeap: resource,
      },
    },
    scene: { instances: resource },
    prepared: {
      workSet: {
        meshletWorkCandidate: { queue: resource },
        frameInstances: { records: resource },
        frameVertices: { attributes: resource },
        frameGeometry: {
          buffer: resource,
          layout: {
            header: { offset: 0 },
            sourceDirectory: { offset: 256 },
            filteredDirectory: { offset: 512 },
          },
        },
      },
      execution: { refs: resource, resident: resource, instances: resource },
      currentHzbLateRecheck: false,
    },
  };
  const hzb = {
    getCurrentTexture() {
      throw new Error("feature-off HZB was accessed");
    },
  };
  const nativeTaa = {
    assertPreparedFrame() {},
    addEdgeRcasToGraph(graph, input) {
      const pass = graph.add("test/RCAS", {}, () => {});
      pass.read(input.inputHdr);
      pass.read(input.preExposure);
      return pass.create("test/post-rcas", { kind: "transient_texture", width: input.width, height: input.height,
        format: "rgba16float", domain: "output-full", usage: 7 });
    },
    addToGraph(graph, input, bind) {
      const history = graph.import_resource(
        "test/NativeTSR history",
        { kind: "imported" },
        bind("history", (runtime) => runtime.history),
      );
      const pass = graph.add("test/NativeTSR", {}, () => {});
      pass.read(input.color);
      pass.read(input.depth);
      if (input.seed !== undefined) pass.read(input.seed);
      if (input.identity !== undefined) pass.read(input.identity);
      if (input.previousIdentity !== undefined) pass.read(input.previousIdentity);
      if (input.temporalMask !== undefined) pass.read(input.temporalMask);
      pass.read(history);
      pass.read(input.preExposure);
      pass.read(input.priorExposure);
      return pass.create("test/reconstructed", {
        kind: "transient_texture",
        width: 1280,
        height: 720,
        format: "rgba16float",
        domain: "output-full",
        usage: 7,
      });
    },
    history: resource,
  };
  const camera = {};
  const temporalSeed = {
    frame: { seed: resource, response: resource, identity: resource, previousIdentity: resource, viewBuffer: resource },
    assertPreparedFrame() {},
    importProducts(graph, bind) {
      const imported = (name) =>
        graph.import_resource(
          `test/${name}`,
          { kind: "imported", domain: "internal-full" },
          bind(name, (owner) => owner.frame[name]),
        );
      return { seed: imported("seed"), response: imported("response"), identity: imported("identity") };
    },
    addClassification(graph, products, bind) {
      const previous =
        products.previousIdentity ??
        graph.import_resource(
          "test/previous identity",
          { kind: "imported", domain: "internal-full" },
          bind("previous-identity", (owner) => owner.frame.previousIdentity),
        );
      const pass = graph.add("test/Seed classification", {}, () => {});
      for (const id of [...Object.values(products), previous]) pass.read(id);
      pass.make_side_effect();
      return pass.create("test/temporal-mask", {
        kind: "transient_texture",
        width: 640,
        height: 360,
        format: "rgba8unorm",
        domain: "internal-full",
        usage: 7,
      });
    },
  };
  const bindings = {
    kind: "scene",
    authoredBackground: { source: "none", exposure: 1, blur: 0 },
    deviceEpoch: 7,
    job,
    runtime,
    camera,
    hzb,
    depth: { width: 640, height: 360, format: "depth32float" },
    view: {
      camera: { camera },
      hierarchical_z_buffer: hzb,
      width: 640,
      height: 360,
      gpu_camera_state: { buffer: resource },
      gpu_previous_camera_state: { buffer: resource },
      frame_index: 1,
      globalWind: {
        bindings: { uniformBuffer: resource, texture: resource, textureView: resource, sampler: resource },
        encode: () => 0,
      },
      environment: {
        scene: {
          physical_environment: { lightingDiagnostic: "all" },
          wind: { snapshot: () => ({ speed: 0, gust: 0, maxDisplacement: 0 }) },
        },
      },
    },
    swapchain: resource,
    preExposure: { multiplier: 1 },
    ambientOcclusion: { ...AMBIENT_OCCLUSION_DEFAULT_SETTINGS, enabled: false },
    screenSpaceReflections: SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
    reflections: null,
    reflectionReset: false,
    reflectionDebugLobe: 0,
    localLightWork: null,
    finalPixelLighting: null,
    localLightCounters: resource,
    nativeTaa,
    temporalSeed,
    vsm: null,
    vsmFrame: null,
    vsmGeneration: { deviceEpoch: 7, generation: 1 },
    vsmFirstView: true,
    finalizeVirtualTexture: true,
    radiometry: { readBuffer: () => resource, writeBuffer: () => resource },
    environment: null,
  };
  const owners = {
    visibility: {
      addToGraph(graph, _job, input) {
        const pass = graph.add("test/Visibility", {}, () => {});
        assert.notEqual(input.windField, undefined);
        pass.read(input.windField);
        pass.read(input.meshletWorkRecords);
        const depth = pass.write(input.depth);
        const meshletWork = pass.write(input.meshletWorkRecords);
        producedFrameInstances = pass.write(input.frameInstances);
        const frameGeometry = pass.write(input.frameGeometry);
        const visibilityKey = pass.create("test/VisibilityKey", {
          kind: "transient_texture",
          width: 640,
          height: 360,
          format: "rg32uint",
          domain: "internal-full",
          usage: 7,
        });
        return {
          counters: pass.write(input.counters),
          frame: {
            visibilityKey,
            depth,
            frameInstances: producedFrameInstances,
            frameGeometry,
            meshletWork: { records: meshletWork },
            domain: { width: 640, height: 360 },
          },
        };
      },
      addCurrentHzbLateRecheckToGraph(graph, _job, input) {
        const pass = graph.add("test/Late HZB recheck", {}, () => {});
        pass.read(input.currentHzb);
        pass.read(input.sourceMeshletWork);
        const records = pass.write(input.sourceMeshletWork);
        const visibilityKey = pass.write(input.visibilityKey);
        const depth = pass.write(input.depth);
        return {
          counters: input.counters,
          frame: {
            ...input.sourceFrame,
            visibilityKey,
            depth,
            meshletWork: { records },
            domain: input.sourceFrame.domain,
          },
        };
      },
    },
    visibilityCounters: { addToGraph() {} },
    surface: { tiles: { prepareNow() {}, encode() {} }, neutralLightingEntries: [], prepareFrameNow() {}, encode() {} },
    radiometry: {
      importPreviousExposure(_graph, bind) {
        return bind("previous-exposure", (runtime) => runtime.readBuffer());
      },
      importPriorExposure(_graph, bind) {
        return bind("prior-exposure", (runtime) => runtime.writeBuffer());
      },
      addToGraph(graph, input, bind) {
        const pass = graph.add("test/Radiometry", {}, () => {});
        pass.read(input.scene);
        pass.read(input.previousExposure);
        const adaptedExposure = pass.write(input.priorExposure);
        return { previousExposure: input.previousExposure, adaptedExposure };
      },
    },
    bloom: {
      addToGraph(graph, input) {
        if (input.enabled === false) return null;
        const pass = graph.add("test/Bloom", {}, () => {});
        pass.read(input.scene);
        pass.read(input.preExposure);
        return pass.create("test/bloom", {
          kind: "transient_texture",
          width: 640,
          height: 360,
          format: "rgba16float",
          domain: "output-half",
          usage: 7,
        });
      },
    },
    present: {
      addToGraph(graph, color, swapchain, exposure, preExposure, _w, _h, _dbg, _tm, _ov, postOptions) {
        const pass = graph.add("test/Present", {}, () => {});
        pass.read(color);
        if (postOptions?.bloomGlow !== undefined && postOptions.bloomGlow !== null) {
          pass.read(postOptions.bloomGlow);
        }
        pass.read(exposure);
        pass.read(preExposure);
        pass.write(swapchain);
        pass.make_side_effect();
        return swapchain;
      },
    },
    temporalSeed,
    sky: null,
    aerial: null,
    localLightWork: null,
  };
  assertFrameProgramBindings(plan, bindings);
  runtime.activeShadingSummary.binRefCounts[4] = 1;
  assertFrameProgramBindings(plan, bindings); // Retired Scene code class cannot override native demand.
  runtime.nativeMaterials.hasLit = true;
  assert.throws(() => assertFrameProgramBindings(plan, bindings), /lighting shape/);
  runtime.nativeMaterials.hasLit = false;
  assert.throws(() => assertFrameProgramBindings(plan, { ...bindings, deviceEpoch: 8 }), /device epoch/);
  assert.throws(
    () => assertFrameProgramBindings(plan, { ...bindings, depth: { ...bindings.depth, width: 800 } }),
    /depth descriptor/,
  );
  assert.throws(
    () =>
      assertFrameProgramBindings(plan, { ...bindings, view: { ...bindings.view, camera: { camera: {} } } }),
    /View publication/,
  );
  const texturedRuntime = {
    ...runtime,
    activeShadingSummary: {
      binRefCounts: Array(64).fill(0),
      standardSetRefCounts: new Uint32Array([1]),
      coatedSetRefCounts: new Uint32Array([0]),
    },
  };
  texturedRuntime.activeShadingSummary.binRefCounts[2] = 1;
  const texturedPlan = buildFrameProgram(request);
  const texturedBindings = {
    ...bindings,
    runtime: texturedRuntime,
    job: { ...job, runtime: texturedRuntime },
  };
  assertFrameProgramBindings(texturedPlan, texturedBindings);
  const missingBankRuntime = {
    ...texturedRuntime,
    materialResources: {
      ...texturedRuntime.materialResources,
      bindingSets: [
        { id: 0, textureBankMask: 0xffff, textureBanks: [null], bankDescriptors: [{ bindingSlot: 0 }] },
      ],
    },
  };
  assert.throws(
    () =>
      assertFrameProgramBindings(texturedPlan, {
        ...texturedBindings,
        runtime: missingBankRuntime,
        job: { ...texturedBindings.job, runtime: missingBankRuntime },
      }),
    /texture bank 0:0 publication/,
  );
  const currentHzb = { width: 320, height: 180, format: "rg32float" };
  const previousHzb = { width: 320, height: 180, format: "rg32float" };
  const validHzb = {
    width: 320,
    height: 180,
    getCurrentTexture: () => currentHzb,
    getPreviousTexture: () => previousHzb,
  };
  const historyPlan = buildFrameProgram({ ...request, previousHzb: true });
  const historyBindings = {
    ...bindings,
    hzb: validHzb,
    view: { ...bindings.view, hierarchical_z_buffer: validHzb },
  };
  assertFrameProgramBindings(historyPlan, historyBindings);
  const aliasedHzb = { ...validHzb, getPreviousTexture: () => currentHzb };
  assert.throws(
    () =>
      assertFrameProgramBindings(historyPlan, {
        ...historyBindings,
        hzb: aliasedHzb,
        view: { ...historyBindings.view, hierarchical_z_buffer: aliasedHzb },
      }),
    /aliases current/,
  );
  const compiled = lowerFrameProgram(plan, bindings, owners);
  const dump = compiled.dump();
  assert.deepEqual(
    dump.executablePassOrder.map((id) => dump.passes[id].name),
    [
      "Foliage/global wind field update",
      "test/Visibility",
      "NativeExecutionTiles/classify and publish",
      "NativeSurface/native opaque",
      "test/NativeTSR",
      "test/RCAS",
      "test/Radiometry",
      "test/Bloom",
      "test/Present",
    ],
  );
  const pass = (name) => dump.passes.find((entry) => entry.name === name);
  armCaptureTaps(["physical.composite"]);
  try {
    const captured = lowerFrameProgram(buildFrameProgram(request), bindings, owners).dump();
    const order = captured.executablePassOrder.map((index) => captured.passes[index].name);
    const before = order.indexOf("test/NativeTSR");
    assert.ok(before >= 0);
    assert.deepEqual(order.slice(before, before + 3), ["test/NativeTSR", "Capture/physical.composite", "test/RCAS"]);
  } finally {
    clearCaptureTaps();
  }
  assert.ok(pass("NativeSurface/native opaque").reads.includes(producedFrameInstances));
  assert.ok(
    !dump.resources.some((entry) => /material-versions|previous-camera|geometry-metadata/.test(entry.name)),
  );
  for (const [producer, consumer] of [
    ["test/Visibility", "NativeSurface/native opaque"],
    ["NativeSurface/native opaque", "test/NativeTSR"],
    ["test/NativeTSR", "test/RCAS"],
    ["test/RCAS", "test/Radiometry"],
    ["test/Bloom", "test/Present"],
  ]) {
    assert.ok(pass(consumer).dependencies.includes(pass(producer).id), `${producer} -> ${consumer}`);
  }
  assert.ok(
    !dump.resources.some(
      (entry) =>
        entry.name.includes("HZB") ||
        entry.name.startsWith("physical-environment") ||
        entry.name.startsWith("Lighting/"),
    ),
  );
  assert.equal(dump.resources.find((entry) => entry.name === "test/NativeTSR history").binding, "native-taa/history");
  const lut = { transmittance: {}, multiScattering: {}, worldSkyView: {}, irradiance: {} };
  const environment = {
    parameters: { size: 208 },
    luts: { views: lut },
    atmosphereView: { skyView: {}, aerialPerspective: {} },
    ibl: { specularTexture: {}, views: { diffuse: {}, specular: {}, dfg: {} } },
  };
  const environmentPlan = buildFrameProgram({ ...request, physicalEnvironment: true, environmentSource: "physical" });
  const environmentOwners = {
    ...owners,
    environmentResolve: {
      addToGraph(graph, input) {
        const pass = graph.add("test/Environment Resolve", {}, () => {});
        for (const resource of [input.scene, input.depth, input.transmittance, input.skyView, input.aerialPerspective, input.environment]) {
          pass.read(resource);
        }
        return pass.create("test/final hdr", { kind: "transient_texture", width: 640, height: 360,
          format: "rgba16float", domain: "internal-full", usage: 7 });
      }
    }
  };
  const environmentBindings = { ...bindings, environment, authoredBackground: { source: "physical", exposure: 1, blur: 0 } };
  assertFrameProgramBindings(environmentPlan, environmentBindings);
  const withEnvironment = lowerFrameProgram(environmentPlan, environmentBindings, environmentOwners).dump();
  assert.deepEqual(
    withEnvironment.executablePassOrder.map((id) => withEnvironment.passes[id].name),
    [
      "Foliage/global wind field update",
      "test/Visibility",
      "NativeExecutionTiles/classify and publish",
      "NativeSurface/native opaque",
      "test/Environment Resolve",
      "test/NativeTSR",
      "test/RCAS",
      "test/Radiometry",
      "test/Bloom",
      "test/Present",
    ],
  );
  assert.equal(
    withEnvironment.resources.find((entry) => entry.name === "physical-environment-transmittance").binding,
    "physical-environment-transmittance",
  );
  globalThis.GPUBufferUsage ??= { STORAGE:128,COPY_SRC:4,COPY_DST:8,UNIFORM:64 };
  // Actual FrameProgram lowering + real VisibilityFeature shadow version writer.
  // Only unrelated pass bodies are inert: every registered data edge is compiled
  // by production FrameGraph, including physical alias anti-dependencies.
  for (const glass of [false,true]) {
    const identityMatrix=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
    const phaseRuntime={...runtime,instanceCount:1,activeSlots:resource,virtualGeometry:{metadata:resource,banks:[resource]},
      nativeMaterials:{...runtime.nativeMaterials,hasLit:true,hasOpaqueLit:false,hasTransparency:glass,hasRefractiveTransmission:glass,publication:{...runtime.nativeMaterials.publication,rasterClasses:[]}},
      shadingPublication:{revision:1},materialPublicationRevision:1};
    const transparentExecution={refs:resource,resident:resource,instances:resource,scene:{instances:resource},capacity:{refs:128}};
    const shadowGeometry={bounds:{records:resource},execution:{refs:resource,capacity:{refs:128},plan:{batches:[{upperBound:128}]}}};
    const phaseJob={...job,runtime:phaseRuntime,shadowFrame:{},sseThreshold:1,prepared:{...job.prepared,execution:{...job.prepared.execution,scene:{instances:resource},...(glass?{transparent:transparentExecution}:{})},shadowGeometry},assets:{...job.assets,geometryRecords:resource,meshletRecords:resource,meshletVertexIndices:resource,meshletTriangleIndices:resource,vertexStreamData:resource,clusterRecords:resource,clusterChildren:resource}};
    const cameraPhase={...camera,viewMatrix:identityMatrix,projectionMatrix:identityMatrix,viewProjectionMatrix:identityMatrix,worldMatrix:identityMatrix,fovRadians:1,aspect:1.7,near:.1,far:100};
    const phaseBindings={...environmentBindings,runtime:phaseRuntime,job:phaseJob,camera:cameraPhase,view:{...bindings.view,camera:{camera:cameraPhase},gpu_camera_state:{...bindings.view.gpu_camera_state,viewProjectionMatrix:identityMatrix},environment:{...bindings.view.environment,lights:{buffer_data:resource,activeLocalLightIds:[],directionalLights:{count:0}},scene:{...bindings.view.environment.scene,renderSourceRevision:1}}},
      finalPixelLighting:{buffer:resource,ranges:resource,plan:{filterNoiseOffset:0,descriptorOffset:0,descriptorBytes:16,lookupOffset:0,lookupBytes:16}},
      localLightWork:{parameters:resource,lookup:resource,data:resource,lookupBinding:{buffer:resource,offset:0,size:16},request:{frameIndex:1,deviceEpoch:7,publication:{buffer:resource,revision:1},view:{width:640,height:360}}},frameIndex:1,lightingLightRevision:1,
      vsm:{profile:"vsm-directional-high",namespace:1,pageConstants:resource},vsmFrame:{generation:1,projectionEpoch:1,namespace:1,lightView:identityMatrix,clipOriginExtent:[[0,0,1]],settings:{}},vsmGeneration:{deviceEpoch:7,generation:1,projectionEpoch:1,frameSerial:1}};
    const token=(pass,n)=>pass.create(n,{kind:"transient_buffer",size:16,usage:GPUBufferUsage.STORAGE});
    const phaseOwners={...environmentOwners,visibility:{...owners.visibility,addShadowToGraph:VisibilityFeature.prototype.addShadowToGraph},
      vsmInvalidation:{addToGraph(g,_){return token(g.add("test/vsm invalidate",{},()=>{}),"test/vsm invalidation");}},
      vsmDepthBounds:{addToGraph(g,input){const p=g.add("test/vsm bounds",{},()=>{});p.read(input.contentVersion);p.read(input.instances);return {depthRange:token(p,"test/vsm depth range"),contentVersion:input.contentVersion};}},
      vsmReceiverDemand:{addToGraph(g,input){const p=g.add("test/vsm demand",{},()=>{});p.read(input.depth);p.read(input.frameInstances);p.read(input.depthRange);for(const t of input.transparentResources)p.read(t);return {demand:token(p,"test/vsm demand"),priority:token(p,"test/vsm priority"),samplingConstants:token(p,"test/vsm sampling")};}},
      vsmAllocatePages:{addToGraph(g,input){const p=g.add("test/vsm allocate",{},()=>{});p.read(input.demand);p.read(input.priority);p.read(input.contentVersion);const a=token(p,"test/vsm allocation");return {allocation:a,admitted:a,pageTable:token(p,"test/vsm page table"),metaTable:token(p,"test/vsm metadata"),contentVersion:input.contentVersion};}},
      vsmAtlasRaster:{addToGraph(g,input){const p=g.add("test/vsm atlas",{},()=>{});p.read(input.meshletWork);p.read(input.meshletBounds);p.read(input.frameInstances);p.read(input.allocation);p.read(input.samplingConstants);const atlasDepth=p.create("test/vsm atlas texture",{kind:"transient_texture",width:16,height:16,format:"depth32float",usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.TEXTURE_BINDING});return {atlasDepth,contentVersion:input.contentVersion,samplingDescriptors:p.write(input.samplingTarget.resource)};}},
      localLightWork:{addToGraph(g,_job,outputs,input){const p=g.add("test/local work",{},()=>{});p.read(input.depth);p.read(input.database);if(input.transparent){p.read(input.transparent.work);p.read(input.transparent.instances);p.read(input.transparent.metadata);}return {parameters:token(p,"test/local params"),lookup:p.write(input.lookup),data:token(p,"test/local data")};}}
    };
    const phasePlan=buildFrameProgram({...request,hasLit:true,hasOpaqueLit:false,physicalEnvironment:true,environmentSource:"physical",virtualGeometry:true,virtualBankCount:1,shadowProfile:"vsm-directional-high",hasTransparency:glass,hasRefractiveTransmission:glass,hasOit:false,hasSeparateTranslucency:false});
    const phaseDump=lowerFrameProgram(phasePlan,phaseBindings,phaseOwners).dump();
    const names=phaseDump.executablePassOrder.map(id=>phaseDump.passes[id].name),shadow=phaseDump.passes.find(p=>p.name==="Geometry/shadow view work");assert.ok(shadow&&names.includes(shadow.name));
    const front=phaseDump.passes.find(p=>p.name==="Transparency/RefractiveFrontGBuffer"),resolve=phaseDump.passes.find(p=>p.name==="Transparency/SolidGlassRefract");
    if(glass){assert.ok(front&&resolve);assert.ok(names.indexOf(shadow.name)<names.indexOf(front.name)&&names.indexOf(front.name)<names.indexOf(resolve.name));assert.ok(resolve.dependencies.includes(front.id));const current=shadow.writes.find(id=>front.reads.includes(id)&&resolve.reads.includes(id));assert.notEqual(current,undefined,"both glass consumers must read the actual shadow-written instance version");assert.ok(!resolve.reads.includes(producedFrameInstances),"resolve must not retain obsolete aliased primary instance version");}
    else{assert.equal(front,undefined);assert.equal(resolve,undefined);}
  }

  const latePlan = buildFrameProgram({ ...request, currentHzbLateRecheck: true });
  const lateJob = {
    ...job,
    prepared: { ...job.prepared, currentHzbLateRecheck: true },
  };
  const lateBindings = { ...historyBindings, job: lateJob };
  assertFrameProgramBindings(latePlan, lateBindings);
  const lateDump = lowerFrameProgram(latePlan, lateBindings, owners).dump();
  const lateNames = lateDump.executablePassOrder.map((id) => lateDump.passes[id].name);
  assert.ok(lateNames.indexOf("Visibility/build HZB") > lateNames.indexOf("test/Visibility"));
  assert.ok(lateNames.indexOf("test/Late HZB recheck") > lateNames.indexOf("Visibility/build HZB"));
  assert.ok(lateNames.indexOf("NativeSurface/native opaque") > lateNames.indexOf("test/Late HZB recheck"));
  assert.ok(
    lateDump.passes
      .find((entry) => entry.name === "NativeSurface/native opaque")
      .dependencies.includes(lateDump.passes.find((entry) => entry.name === "test/Late HZB recheck").id),
  );
  const empty = lowerFrameProgram(
    buildFrameProgram({
      kind: "empty",
      intent: "present",
      viewFamily: "main",
      outputWidth: 1280,
      outputHeight: 720,
      outputFormat: "bgra8unorm",
      capabilityProfile: "7",
    }),
    { kind: "empty", deviceEpoch: 7, swapchain: resource },
  ).dump();
  assert.deepEqual(
    empty.executablePassOrder.map((id) => empty.passes[id].name),
    ["Renderer/empty present"],
  );
});

test("compiled graph resolves the environment role from each frame binding", () => {
  const initial = { environment: { lut: { generation: 1 } } };
  const layout = new FrameGraphBindingLayout();
  const graph = new FrameGraph("environment-generation-binding");
  const lut = graph.import_resource(
    "environment-lut",
    { kind: "imported", label: "LUT" },
    layout.slot("environment-lut", initial, (bindings) => bindings.environment.lut),
  );
  const seen = [];
  const consumer = graph.add("consume-current-lut", {}, (_data, resources) => {
    seen.push(resources.get(lut).generation);
  });
  consumer.read(lut);
  consumer.make_side_effect();
  const compiled = graph.compile();
  compiled.execute(new FrameGraphContext(), initial);
  compiled.execute(new FrameGraphContext(), { environment: { lut: { generation: 2 } } });
  assert.deepEqual(seen, [1, 2]);
});

test("HZB history publishes only a built submitted frame and invalidates on abort or cut", () => {
  const history = new HzbHistoryState();
  const revision = { width: 320, height: 180, camera: 1, renderScale: 1, feature: 1, format: 2 };
  history.beginFrame(0, revision);
  history.markBuilt();
  assert.equal(history.commit(0), true);
  assert.equal(history.valid, true);
  const submitted = history.committedTextureIndex;
  history.beginFrame(1, revision);
  history.markBuilt();
  history.invalidate("explicit"); // FrameCoordinator abort leaves the old index unpublished.
  assert.equal(history.valid, false);
  assert.equal(history.committedTextureIndex, submitted);
  history.beginFrame(2, revision);
  history.markBuilt();
  history.commit(2);
  assert.equal(history.valid, true);
  history.beginFrame(3, { ...revision, camera: 2 });
  assert.equal(history.valid, false);
  assert.equal(history.lastInvalidationReason, "camera-cut");
  const recovered = new HzbHistoryState();
  assert.equal(recovered.valid, false);
});

test("Temporal policy publishes one demanded Native/upscale/bypass graph", () => {
  const nativeRequest = { ...scene, internalWidth: 1280, internalHeight: 720 };
  const native = buildFrameProgram(nativeRequest);
  assert.ok(!native.stages.includes("native-temporal"));
  assert.ok(!native.stages.includes("fsr3"));
  assert.ok(native.stages.includes("native-taa"));
  assert.ok(!native.stages.includes("temporal-classification"));
  assert.ok(!native.products.includes("temporal-mask"));
  assert.deepEqual(native.facts.find((fact) => fact.product === "temporal-seed").consumers, ["native-taa"]);
  assert.deepEqual(native.facts.find((fact) => fact.product === "bloom-hdr").extent, [640, 360]);

  const nativeHistoryDebug = buildFrameProgram({ ...nativeRequest, debugView: "history-validity" });
  assert.ok(nativeHistoryDebug.stages.includes("temporal-classification"));
  assert.ok(nativeHistoryDebug.products.includes("temporal-mask"));

  const bypass = buildFrameProgram({ ...nativeRequest, fsr3Enabled: false });
  assert.ok(bypass.stages.includes("temporal-bypass"));
  assert.ok(!bypass.products.includes("temporal-mask"));
  assert.ok(!bypass.stages.includes("temporal-classification"));
  assert.ok(bypass.products.includes("temporal-identity"));
  assert.throws(() => buildFrameProgram({ ...scene, fsr3Enabled: false }), /equal internal and output/);
});

test("Wave 3 Unified Reflections run before Pass 2B (Option A) and expose half-res indirect-specular", () => {
  const off = buildFrameProgram(scene);
  const on = buildFrameProgram({ ...scene, reflectionProfile: "base-coat" });
  const base = buildFrameProgram({ ...scene, reflectionProfile: "base" });
  assert.notEqual(base.key, on.key);
  assert.deepEqual(base.products, on.products);
  assert.notEqual(base.key, buildFrameProgram({ ...scene, reflectionProfile: "base", reflectionDebugLobe: 1 }).key);
  assert.notEqual(on.key, off.key);
  for (const product of ["deferred-gbuf", "hzb", "indirect-specular"]) {
    assert.ok(on.products.includes(product));
    if (product === "indirect-specular") {
      assert.ok(!off.products.includes(product));
    }
  }
  assert.ok(!on.products.includes("reflection-surface"), "retired reflection-surface must not exist");
  assert.ok(!on.products.includes("opaque-reflected-radiance"), "retired full-res HDR copy must not exist");
  assert.ok(on.stages.indexOf("surface-gbuffer") < on.stages.indexOf("sssr"));
  assert.ok(on.stages.indexOf("sssr") < on.stages.indexOf("surface"));
  assert.ok(on.facts.find((f) => f.product === "indirect-specular").consumers.includes("surface"));
  const debug = buildFrameProgram({
    ...scene,
    reflectionProfile: "base-coat",
    debugView: "screen-space-reflection-temporal",
  });
  assert.ok(debug.facts.find((f) => f.product === "indirect-specular").consumers.includes("debug-view"));
  const inactive = buildFrameProgram({ ...scene, debugView: "screen-space-reflection-temporal" });
  assert.ok(!inactive.stages.includes("sssr"));
  assert.throws(
    () => buildFrameProgram({ ...scene, hasLit: false, reflectionProfile: "base-coat" }),
    /lit Native/,
  );
});


test("AO temporal preview declares an internal color producer before reconstruction, unlike single-frame debug", () => {
  for (const internalWidth of [1280, 640]) {
    const request = { ...scene, internalWidth, internalHeight: internalWidth * 9 / 16, aoProfile: "directional" };
    const preview = buildFrameProgram({ ...request, debugView: "ambient-occlusion-temporal" });
    assert.ok(preview.products.includes("ao-preview-radiance"));
    assert.deepEqual(preview.facts.find((f) => f.product === "ao-preview-radiance").extent,
      [request.internalWidth, request.internalHeight]);
    assert.deepEqual(preview.facts.find((f) => f.product === "ao-preview-radiance").consumers, ["native-taa"]);
    assert.equal(preview.products.includes("temporal-mask"), false);
    assert.ok(preview.facts.find((f) => f.product === "environment-resolved-hdr").consumers.includes("radiometry"));
    assert.ok(!preview.facts.find((f) => f.product === "reconstructed-color").consumers.includes("radiometry"));
    const raw = buildFrameProgram({ ...request, debugView: "ambient-occlusion" });
    assert.ok(!raw.products.includes("ao-preview-radiance"));
  }
});
