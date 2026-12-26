import { RAY_MATERIAL_INPUT } from "../../.test-dist/shaders/native/native_ray_material_context.js";
import assert from "node:assert/strict";
import test from "node:test";
import { GiSceneMaterials } from "../../.test-dist/render/gi/GiSceneMaterials.js";
import {
  giResolveHitMaterialBindings,
  giUnsupportedHitInputs,
} from "../../.test-dist/render/gi/GiHitMaterial.js";
import {
  GI_MATERIAL_QUEUE_WGSL,
  GI_MATERIAL_UNRESOLVED_REASON,
  GI_MATERIAL_UNRESOLVED_TAG,
  GI_SCENE_MATERIAL_BYTES,
} from "../../.test-dist/shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";

function installWebGpuGlobals() {
  globalThis.GPUBufferUsage ??= {
    MAP_READ: 0x0001,
    MAP_WRITE: 0x0002,
    COPY_SRC: 0x0004,
    COPY_DST: 0x0008,
    INDEX: 0x0010,
    VERTEX: 0x0020,
    UNIFORM: 0x0040,
    STORAGE: 0x0080,
    INDIRECT: 0x0100,
  };
  globalThis.GPUShaderStage ??= {
    VERTEX: 0x1,
    FRAGMENT: 0x2,
    COMPUTE: 0x4,
  };
}

function createMockDevice() {
  installWebGpuGlobals();
  const writes = [];
  const buffers = [];
  const compiledModules = [];
  const device = {
    lost: new Promise(() => {}),
    limits: {
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBufferBindingSize: 256 * 1024 * 1024,
    },
    queue: {
      writeBuffer: (buffer, offset, data) => {
        const u8 = new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength ?? data.length);
        writes.push({ label: buffer.label, size: buffer.size, offset, bytes: u8.slice() });
      },
      onSubmittedWorkDone: () => Promise.resolve(),
    },
    createBuffer: (desc) => {
      const b = {
        label: desc.label ?? "",
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      buffers.push(b);
      return b;
    },
    createShaderModule: (desc) => {
      compiledModules.push(desc.code);
      return { code: desc.code };
    },
    createBindGroupLayout: (desc) => ({ entries: desc.entries }),
    createPipelineLayout: (desc) => ({ bindGroupLayouts: desc.bindGroupLayouts }),
    createBindGroup: (desc) => ({ layout: desc.layout, entries: desc.entries }),
    createComputePipelineAsync: async (desc) => ({
      label: desc.label,
      layout: desc.layout,
      getBindGroupLayout: (idx) =>
        typeof desc.layout === "object" && desc.layout.bindGroupLayouts
          ? desc.layout.bindGroupLayouts[idx]
          : { autoGroup: idx },
    }),
  };
  return { device, writes, buffers, compiledModules };
}

function makeMockRouteBindings(routeId, { virtualTextures = false, coverage = false, extraBinding = 0 } = {}) {
  const texResource = { texId: `${coverage ? "cov" : "mat"}_${routeId}` };
  return {
    program: {
      key: `prog_${coverage ? "cov" : "mat"}_${routeId}`,
      virtualTextures,
      constants: [1, 0.5, 0.25, 1],
      inputs: [{ name: "uv0", domain: "geometry" }],
      inputCount: 1,
      source: coverage
        ? "fn native_material_evaluate(base: u32, inputs: NativeMaterialInputs) -> array<f32, 1> { return array<f32, 1>(1.0); }"
        : "fn native_material_evaluate(base: u32, inputs: NativeMaterialInputs) -> array<f32, 14> { var v: array<f32, 14>; return v; }",
      outputs: coverage
        ? { alpha: [0] }
        : {
            baseColor: [0, 1, 2],
            metallic: [3],
            emissive: [4, 5, 6],
            normalTS: [7, 8, 9],
            normalTSValidity: [10],
            roughness: [11],
            coatWeight: [12],
            coatRoughness: [13],
          },
      textures: [],
      samplers: [],
      virtualSamples: [],
      parameterSlots: {},
    },
    entries: [{ binding: extraBinding, resource: texResource }],
    layoutEntries: [{ binding: extraBinding, visibility: 4, texture: { sampleType: "float", viewDimension: "2d" } }],
  };
}

function createMockCommand(device) {
  const dispatchedRoutes = [];
  const observers=[];
  return {
    device,
    closed: false,
    dispatchedRoutes,
    observeSubmission(obs) {
      observers.push(obs);
    },
    clearBuffer() {},
    beginComputePass(desc) {
      return {
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {},
        dispatchWorkgroupsIndirect(buf, offset) {
          if (desc?.label === "GI native hit evaluation") {
            dispatchedRoutes.push({ buf, offset });
          }
        },
        end() {},
      };
    },
    abort() {
      this.closed=true;
      for(const observer of observers)observer.aborted(new Error('fixture abort'));
    },
    complete() {
      this.closed=true;
      for(const observer of observers)observer.submitted(Promise.resolve());
    },
  };
}

test("C6 counterexample 1: 127, 128, and 129 distinct routes (with VT & alpha coverage) compile and dispatch with 0 dropped routes, O(C) queue memory, and 0 retire residue", async () => {
  for (const routeCount of [127, 128, 129]) {
    const { device, writes, buffers } = createMockDevice();
    const accounting = new ResourceAccounting();
    let leaseReleases = 0;
    const lease = {
      publication: { materialSlotCount: routeCount + 2 },
      release() {
        leaseReleases++;
      },
    };
    const capacity = 512;
    const sources = Array.from({ length: routeCount }, (_, i) => {
      const useVt = i % 3 === 0;
      const useMask = i % 2 === 0;
      return {
        slot: i,
        bindingSet: i,
        material: makeMockRouteBindings(i, { virtualTextures: useVt, coverage: false }),
        materialConstants: new Float32Array(10).fill(i + 1),
        coverage: useMask ? makeMockRouteBindings(i, { virtualTextures: false, coverage: true }) : null,
        coverageConstants: useMask ? new Float32Array(10).fill(0.5) : null,
        emissionBound: 0,
      };
    });
    // Also add an explicit unsupported-input slot at `routeCount` and leave `routeCount + 1` unpopulated (`missingSlot`)!
    sources.push({
      slot: routeCount,
      bindingSet: 0,
      material: null,
      materialConstants: null,
      coverage: null,
      coverageConstants: null,
      emissionBound: 0,
      unresolvedReason: GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput,
      unsupportedInputs: ["view:viewDirection"],
    });

    const materials = await GiSceneMaterials.create(device, lease, sources, capacity, 16 * 1024 * 1024, accounting);
    assert.equal(materials.routeCounts[0], routeCount, `${routeCount} shading routes must all survive without MAX_ROUTES=128 drop`);
    assert.equal(materials.routeCounts[1], Math.ceil(routeCount / 2), `${routeCount} coverage routes must all survive`);
    assert.equal(materials.virtual, true);
    assert.equal(materials.hasCoverage, true);

    // Verify O(C) queue sizing: compacted hit IDs buffer is capacity * 4 (2,048 B), NOT routeCount * capacity * 4!
    const queueBuf = buffers.find((b) => b.label === "GI/native hit/compacted hit IDs");
    assert.ok(queueBuf !== undefined);
    assert.equal(queueBuf.size, capacity * 4);
    const ticketBuf = buffers.find((b) => b.label === "GI/native hit/hit route tickets");
    assert.ok(ticketBuf !== undefined);
    assert.equal(ticketBuf.size, capacity * 8);

    // Verify route directory encodes 1..routeCount for valid routes, explicit unsupportedInput tag for slot `routeCount`,
    // and explicit missingSlot tag for unpopulated slot `routeCount + 1`!
    const dirWrite = writes.find((w) => w.label === "GI/native hit/route directory");
    const dirWords = new Uint32Array(dirWrite.bytes.buffer);
    for (let i = 0; i < routeCount; i++) {
      assert.equal(dirWords[i * 2], i + 1);
    }
    assert.equal(
      dirWords[routeCount * 2],
      (GI_MATERIAL_UNRESOLVED_TAG | GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput) >>> 0
    );
    assert.equal(
      dirWords[(routeCount + 1) * 2],
      (GI_MATERIAL_UNRESOLVED_TAG | GI_MATERIAL_UNRESOLVED_REASON.missingSlot) >>> 0
    );
    assert.deepEqual(materials.unresolvedSlots.get(routeCount), {
      reason: GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput,
      unsupportedInputs: ["view:viewDirection"],
    });

    // Encode both shading (with VT feedback) and coverage batches: every single route dispatches!
    const hitsBuf = { size: capacity * GI_SCENE_HIT_BYTES };
    const outBuf = { size: capacity * GI_SCENE_MATERIAL_BYTES };
    const feedbackBuf = { size: 4096 };
    const cmdShade = createMockCommand(device);
    materials.encode(cmdShade, hitsBuf, outBuf, false, feedbackBuf, capacity);
    assert.equal(cmdShade.dispatchedRoutes.length, routeCount);
    cmdShade.complete();

    const cmdCov = createMockCommand(device);
    materials.encode(cmdCov, hitsBuf, outBuf, true, undefined, capacity);
    assert.equal(cmdCov.dispatchedRoutes.length, Math.ceil(routeCount / 2));
    cmdCov.complete();

    // Retire -> 0 live bytes, 0 live resources, every GPUBuffer destroyed, lease released once!
    await materials.retire();
    assert.equal(leaseReleases, 1);
    assert.equal(buffers.every((b) => b.destroyed), true, `${routeCount}: every GPUBuffer must be destroyed on retire`);
    const snapAfter = accounting.snapshot(true);
    assert.equal(snapAfter.resources.length, 0, `${routeCount}: retired GiSceneMaterials must leave 0 live resources`);
  }
});

test("C6 counterexample 2: unsupported appearance-graph inputs report explicit reason instead of silent null/zero, and failed budget retry has 0 leak or cross-generation pipeline aliasing", async () => {
  const badGraph = {
    instructions: [
      {
        kind: "input",
        args: [],
        input: "cameraViewDir",
        channel: 0,
        dependency: 16,
        coordinateDomains: [],
        filter: "affine",
      },
    ],
    outputs: { baseColor: [0, 0, 0] },
    outputMasks: { baseColor: 16 },
    inputs: [{ name: "cameraViewDir", width: 3, domain: "view", range: { low: -1, high: 1 } }],
    samples: [],
    products: [],
  };
  assert.deepEqual(giUnsupportedHitInputs(badGraph), ["view:cameraViewDir"]);
  const resolved = giResolveHitMaterialBindings(
    {
      graph: badGraph,
      bindingSet: { id: 1 },
      textureRoutingRefs: [],
      textureMipRanges: new Map(),
      texturePublications: new Map(),
      obtainSampler: () => ({}),
      group: 1,
    },
    false
  );
  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, "unsupportedInput");
  assert.deepEqual(resolved.unsupportedInputs, ["view:cameraViewDir"]);

  // Verify WGSL classifier stamps negative unresolved codes rather than leaving silent 0!
  assert.match(GI_MATERIAL_QUEUE_WGSL, /fn gi_stamp_unresolved/);
  assert.match(GI_MATERIAL_QUEUE_WGSL, /gi_materials\[index\]\.diffuse\.w = code/);
  assert.match(GI_MATERIAL_QUEUE_WGSL, /gi_materials\[index\]\.emission\.w = code/);

  // Failed create() (budget exceeded) must leave 0 resources in accounting, must NOT double-release lease,
  // and retry with same `program.key` but different group-1 binding layout must compile a distinct pipeline!
  const { device } = createMockDevice();
  const accounting = new ResourceAccounting();
  let failedLeaseReleases = 0;
  const lease1 = {
    publication: { materialSlotCount: 2 },
    release() {
      failedLeaseReleases++;
    },
  };
  const srcGen1 = [{
    slot: 0,
    bindingSet: 0,
    material: makeMockRouteBindings(0, { extraBinding: 0 }),
    materialConstants: new Float32Array(10),
    coverage: null,
    coverageConstants: null,
    emissionBound: 0,
  }];
  await assert.rejects(
    () => GiSceneMaterials.create(device, lease1, srcGen1, 256, 64, accounting),
    RangeError
  );
  assert.equal(accounting.snapshot(true).resources.length, 0, "failed create() must leave 0 allocated GPU buffers");
  assert.equal(failedLeaseReleases, 0, "failed create() leaves caller in sole control of lease cleanup");

  // Gen 1 succeeds with larger budget at binding=0; Gen 2 reuses the SAME program.key (`prog_mat_0`) but binds at binding=3!
  const matGen1 = await GiSceneMaterials.create(device, lease1, srcGen1, 256, 1024 * 1024, accounting);
  const lease2 = { publication: { materialSlotCount: 2 }, release() {} };
  const srcGen2 = [{
    slot: 0,
    bindingSet: 0,
    material: makeMockRouteBindings(0, { extraBinding: 3 }),
    materialConstants: new Float32Array(10),
    coverage: null,
    coverageConstants: null,
    emissionBound: 0,
  }];
  const matGen2 = await GiSceneMaterials.create(device, lease2, srcGen2, 256, 1024 * 1024, accounting);
  assert.notEqual(
    matGen1.passes[0][0].pipeline,
    matGen2.passes[0][0].pipeline,
    "distinct binding layouts with identical program.key must never alias cached pipelines across generations"
  );

  await matGen1.retire();
  await matGen2.retire();
  assert.equal(accounting.snapshot(true).resources.length, 0);
});

test("R0 private current-ray geometry inputs are accepted without admitting arbitrary camera-view semantics", () => {
  const inputs=Object.values(RAY_MATERIAL_INPUT).map(name=>({domain:"geometry",name}));
  assert.deepEqual(giUnsupportedHitInputs({inputs}),[]);
  assert.deepEqual(giUnsupportedHitInputs({inputs:[{domain:"view",name:"viewDirection"},{domain:"view",name:RAY_MATERIAL_INPUT.outgoing}]}),["view:viewDirection", "view:"+RAY_MATERIAL_INPUT.outgoing]);
});

test("material command tuple reuse: exact main/continuation, ranges, phase, feedback and lifecycle",async()=>{
  const {device}=createMockDevice();
  const accounting=new ResourceAccounting();
  const lease={publication:{materialSlotCount:2},release(){}};
  const capacity=128;
  const mk=(slot)=>({slot,bindingSet:slot,material:makeMockRouteBindings(slot,{virtualTextures:slot===1}),materialConstants:new Float32Array(10),coverage:makeMockRouteBindings(slot,{coverage:true}),coverageConstants:new Float32Array(10),emissionBound:0});
  const owner=await GiSceneMaterials.create(device,lease,[mk(0),mk(1)],capacity,1024*1024,accounting);
  const buffer=(size)=>({size});
  const hits=buffer(capacity*GI_SCENE_HIT_BYTES*2),other=buffer(hits.size),out=buffer(capacity*GI_SCENE_MATERIAL_BYTES*2),out2=buffer(out.size),feedback=buffer(4096),feedback2=buffer(4096);
  const cmd=createMockCommand(device);
  let creates=0;const actual=device.createBindGroup;device.createBindGroup=(...args)=>{creates++;return actual(...args);};
  function shade(h=hits,o=out,f=feedback,count=capacity,hitOffset=0,outOffset=0,shared=undefined){
    owner.encode(cmd,h,o,false,f,count,undefined,undefined,0,324,"GI",shared,hitOffset,outOffset);
  }
  shade();shade(other,out2);
  const first=creates;
  for(let n=0;n<16;n++){shade();shade(other,out2);}
  assert.equal(creates,first,"alternating actual tuples must not thrash");
  const shared=cmd.beginComputePass({label:"GI shared"});
  shade(hits,out,feedback,capacity,0,0,shared);
  // Same evaluator/classify tuples; only shared-mode clear group is newly used.
  assert.equal(creates,first+1);
  shade(hits,out,feedback2);
  const changedFeedback=creates;
  assert.equal(changedFeedback,first+2,"only actual VT group changes");
  shade(hits,out,feedback2,capacity,capacity*GI_SCENE_HIT_BYTES,capacity*GI_SCENE_MATERIAL_BYTES);
  assert.ok(creates>changedFeedback,"actual new binding offsets may not alias");
  shade(hits,out,feedback2,capacity/2);
  owner.encode(cmd,hits,out,true,undefined,capacity);
  const receipt=owner.lastBindGroupReceipt.primary;
  assert.equal(receipt.creationCount,creates);
  assert.ok(receipt.requestCount>receipt.creationCount*4);
  assert.equal(receipt.coverageCalls,1);
  assert.equal(receipt.sharedPassCalls,1);
  assert.equal(receipt.evictionCount,0);
  cmd.complete();
  assert.equal(owner.lastBindGroupReceipt.primary.status,"submitted");
  assert.equal(owner.lastBindGroupReceipt.primary.retainedEntries,0);
  const next=createMockCommand(device);const before=creates;
  owner.encode(next,hits,out,false,feedback,capacity);
  assert.ok(creates>before,"next command must not retain previous command groups");
  next.abort();
  assert.equal(owner.lastBindGroupReceipt.primary.status,"aborted");
  assert.equal(owner.lastBindGroupReceipt.primary.retainedEntries,0);
  await owner.retire();
});
