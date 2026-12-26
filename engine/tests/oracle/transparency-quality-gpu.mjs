import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { GPU_FRAME_INSTANCE_STRIDE, GPU_FRAME_INSTANCE_OFFSETS } from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import { GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { VIEW_GEOMETRY_CONTROL_BYTES } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import {nativeOitArenaLayout} from "../../.test-dist/shaders/native/native_transparency.js";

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
    globalIllumination: { enabled: false },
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
    m.transparency_order = "oit";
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
    let stage="initial";
    const checkpoint=name=>{stage=name;console.log("T_OIT actual stage "+name+" frame="+renderer.frame_count);};
    const bounded=async(promise,phase,ms=42000)=>{let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("OIT "+stage+" "+phase+" timed out; frame="+renderer.frame_count+" deferral="+renderer._lastFrameDeferral)),ms);})]);}finally{clearTimeout(timer);}};
    // Preparation may require a live frame to publish the new exact material
    // route. Never await an unbounded global queue while that frame is absent.
    const prepareCurrent=async()=>{let done=false,failure;const task=renderer.prepare(scene).then(()=>{done=true;},e=>{failure=e;done=true;});const t=performance.now();while(!done){if(performance.now()-t>38000)throw Error("OIT "+stage+" prepare stuck; frame="+renderer.frame_count+" queue="+JSON.stringify(renderer.pipelinePreparationEvidence()));await Promise.race([task,new Promise(r=>setTimeout(r,50))]);if(!done){const before=renderer.frame_count;renderer.render(view);if(renderer.frame_count>before)await bounded(renderer.device.queue.onSubmittedWorkDone(),"preparation frame fence",15000);}}if(failure)throw failure;await bounded(task,"prepare completion");};
    const draw = async (n = 1) => {
      const finish = renderer.frame_count + n,
        deadline = performance.now() + 60000;
      while (renderer.frame_count < finish) {
        assert.ok(performance.now() < deadline, "frame timeout");
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 5));
      }
      await bounded(renderer.device.queue.onSubmittedWorkDone(),"actual GPU fence");
      assert.deepEqual(errors, []);
    };
    checkpoint("initial publication");await prepareCurrent();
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
    let requireMultiWindow = false,requireExactRecords=false,requireExactHeader=false;
    const capture = async () => {
      const owner = [...renderer.viewStates.values()].find((s) => !s.stopped);
      const encode = owner.transparency.encode,
        reads = [],
        packetReads = [],arenaReads=[],headerReads=[],exposureReads=[];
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
          if(requireExactRecords){
            arenaReads.push(readBuffer(frame.layers));
            exposureReads.push(readBuffer(frame.preExposure));
          }
          if(requireExactHeader){
            const base=nativeOitArenaLayout(W,H,Math.min(renderer.device.limits.maxStorageBufferBindingSize,renderer.device.limits.maxBufferSize));
            assert.ok(frame.layers.size>=base.headerWords*4);
            const buffer=renderer.device.createBuffer({size:12,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
            command.gpu_encoder.copyBufferToBuffer(frame.layers,base.legacyWords*4,buffer,0,12);
            headerReads.push({buffer,capacity:(frame.layers.size/4-base.headerWords)/8});
          }
          if (requireMultiWindow) packetReads.push({ phases, expectedPhases:frame.temporal?3:2, instances: readBuffer(execution.instances) });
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
        assert.equal(packet.phases.length, packet.expectedPhases, "complete insertion, shading and actual temporal packet phases");
        const selected = [];
        for (const windows of packet.phases) {
          // One packet per phase (review 10.19): no CPU windows split the cut.
          assert.equal(windows.length, 1, "130 visible clusters fit one GPU-counted packet");
          const slots = [];
          for (const buffer of windows) {
            await buffer.mapAsync(GPUMapMode.READ);
            const words = new Uint32Array(buffer.getMappedRange());
            assert.equal(words[1], 0, "no capacity/descriptor failure in any packet window");
            assert.ok(words[2] > 0, "window has a live generation");
            for (let i = 0; i < words[0]; i++) {
              const slot = words[VIEW_GEOMETRY_CONTROL_BYTES / 4 + i * 2];
              // execution.instances is the actual 64B HOT instance owner,
              // not the cold EEngineInstanceRecord. Mixing stride64 with
              // cold flags offset8 read affine0.z rather than source flags.
              const base=slot*GPU_FRAME_INSTANCE_STRIDE;
              assert.ok(base+GPU_FRAME_INSTANCE_STRIDE<=instances.byteLength,"actual packet instance bounds "+JSON.stringify({slot,bytes:instances.byteLength}));
              const flags=instances.getUint32(base+GPU_FRAME_INSTANCE_OFFSETS.flags,true);
              const materialAndBin=instances.getUint32(base+GPU_FRAME_INSTANCE_OFFSETS.materialAndBin,true);
              const generation=instances.getUint32(base+GPU_FRAME_INSTANCE_OFFSETS.generation,true);
              assert.ok(flags & GPU_INSTANCE_FLAGS.Transparent, "only BLEND enters a forward packet "+JSON.stringify({slot,flags,materialAndBin,generation,packetGeneration:words[2]}));
              slots.push(slot);
            }
            buffer.unmap();
            buffer.destroy();
          }
          assert.equal(slots.length, 130, "all exact transparent clusters survive every window");
          assert.equal(new Set(slots).size, 130, "each transparent instance appears exactly once per phase");
          selected.push(slots.sort((a, b) => a - b));
        }
        for(const actual of selected.slice(1))assert.deepEqual(selected[0],actual,"all global OIT phases use the same exact cut");
      }
      let arena;for(const buffer of arenaReads)arena=new Uint32Array((await unpack({buffer,format:"r32uint"})).buffer);
      let actualPreExposure;
      for(const b of exposureReads){
        await b.mapAsync(GPUMapMode.READ);actualPreExposure=new Float32Array(b.getMappedRange())[0];b.unmap();b.destroy();
      }
      let exactHeader;
      for(const header of headerReads){
        await header.buffer.mapAsync(GPUMapMode.READ);const words=new Uint32Array(header.buffer.getMappedRange());
        exactHeader={requested:words[0],pending:words[1],fastPath:words[2],capacity:header.capacity};
        header.buffer.unmap();header.buffer.destroy();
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
        arena,exactHeader,actualPreExposure,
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
      checkpoint("alpha source "+alpha);await prepareCurrent();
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
    // Actual full-depth near collision (old 8-bit mantissa drop) and true
    // coplanar distinct native primitive identities, not a synthetic list.
    requireExactRecords=true;
    materials.forEach((m,i)=>m.diffuse_color.set(...[[1,0,0],[0,1,0],[0,0,1]][i],0.5));
    checkpoint("re-enter BLEND and exact depth identity");await prepareCurrent();
    assert.equal(renderer._graphics.render_world.runtime(scene).nativeMaterials.hasTransparency,true, "changed opaque source re-enters real BLEND before exact-list read");
    for(const equal of [false,true]){
      checkpoint("actual depth collision "+equal);panels.forEach((panel,i)=>panel.setLocalMatrix(matrix(0,equal?0:(2-i)*0.00001)));
      await draw(2);
      const result=await capture(),pixel=(H/2)*W+W/2;
      const layout=nativeOitArenaLayout(W,H,Math.min(renderer.device.limits.maxStorageBufferBindingSize,renderer.device.limits.maxBufferSize));
      const raw=result.arena;assert.ok(raw);assert.equal(raw[layout.legacyWords+1],0,"actual list complete");assert.equal(raw[layout.legacyWords+2],1,"actual packet upper bound certifies no-wrap fast count");
      const records=[];let next=raw[layout.legacyWords+4+pixel];
      while(next){
        assert.ok(next<=raw[layout.legacyWords]);const at=layout.headerWords+(next-1)*8;
        const floats=new Float32Array(raw.buffer,(at+4)*4,4);
        records.push({depth:raw[at+1],instance:raw[at+2],primitive:raw[at+3],radiance:[...floats.slice(0,3)],alpha:floats[3]});
        next=raw[at];assert.ok(records.length<=3);
      }
      assert.equal(records.length,3);assert.equal(new Set(records.map(r=>r.instance+":"+r.primitive)).size,3);
      if(equal)assert.equal(new Set(records.map(r=>r.depth)).size,1);
      else {assert.equal(new Set(records.map(r=>r.depth)).size,3);assert.ok(new Set(records.map(r=>r.depth>>>8)).size<3,"old quantized depth actually aliases");}
      assert.ok(Number.isFinite(result.actualPreExposure)&&Math.abs(result.actualPreExposure-1)<1e-6,
        "actual fixed source preExposure "+JSON.stringify({preExposure:result.actualPreExposure,records}));
      const expectedColors=[[1,0,0],[0,1,0],[0,0,1]].map(rec2020).map(c=>c.map(v=>v*result.actualPreExposure));
      for(const expected of expectedColors)assert.ok(records.some(r=>r.radiance.every((v,i)=>Math.abs(v-expected[i])<1e-5)),
        "exact source radiometry "+JSON.stringify({expected,actualPreExposure:result.actualPreExposure,records}));
      records.sort((a,b)=>b.depth-a.depth||a.instance-b.instance||a.primitive-b.primitive);
      let trans=1,expected=[0,0,0];
      for(const r of records){assert.equal(r.alpha,0.5);expected=expected.map((v,i)=>v+trans*r.alpha*r.radiance[i]);trans*=1-r.alpha;}
      const actual=[...result.final.slice(pixel*4,pixel*4+3)];
      actual.forEach((v,i)=>assert.ok(Math.abs(v-expected[i])<0.001,"actual exact source over"));
      cases.push({name:equal?"true coincident stable native identity":"old depth quantization alias, actual exact order",records,actual,expected,actualPreExposure:result.actualPreExposure});
    }
    requireExactRecords=false;
    // Intersecting planes reverse their depth order across the image.
    materials.forEach((m) => (m.diffuse_color.a = 0.95));
    panels[0].setLocalMatrix([0.8, 0, 0.6, 0, 0, 1, 0, 0, -0.6, 0, 0.8, 0, 0, 0, 0, 1]);
    panels[1].setLocalMatrix([0.8, 0, -0.6, 0, 0, 1, 0, 0, 0.6, 0, 0.8, 0, 0, 0, 0, 1]);
    panels[2].setLocalMatrix(matrix(0, -0.4));
    checkpoint("intersecting planes");await prepareCurrent();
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
    checkpoint("130 actual layers publication");await prepareCurrent();
    requireMultiWindow = true;
    for (const alpha of [0.0001, 0.001, 0.2]) {
      checkpoint("130 actual layers alpha "+alpha);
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
    checkpoint("130 exact strong-color actual arena");requireExactHeader=true;
    const overflow = await capture();
    requireExactHeader=false;
    // The true completed-demand count crosses the old fixed 2*pixel pool.
    // Actual same-fence admission must expand, or retain explicit hardware
    // pending. Never claim the provisional weighted tail is exact.
    assert.ok(overflow.exactHeader&&overflow.exactHeader.requested>W*H*2);
    const needed=overflow.exactHeader.requested;
    const maxDevice=nativeOitArenaLayout(W,H,Math.min(renderer.device.limits.maxStorageBufferBindingSize,renderer.device.limits.maxBufferSize),needed);
    if(maxDevice.capacity===needed){
      assert.equal(overflow.exactHeader.pending,0,"actual measured fragment demand must be re-admitted");
      assert.ok(overflow.exactHeader.capacity>=needed);
    }else assert.notEqual(overflow.exactHeader.pending,0,"actual device exhaustion must stay pending");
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
      exactHeader:overflow.exactHeader,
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
    const arenaLayout=nativeOitArenaLayout(1920,1080,Math.min(renderer.device.limits.maxStorageBufferBindingSize,renderer.device.limits.maxBufferSize));
    assert.equal(actualBytes.layers,arenaLayout.bytes,"actual negotiated true fragment arena");
    assert.equal(actualBytes.total,arenaLayout.bytes+1920*1080*48,"1080p actual OIT and receiver resources");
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
