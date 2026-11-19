import assert from "node:assert/strict";
import { GI_SCREEN_ABI } from "../../../.test-dist/render/gi/v3/GiScreenAbi.js";
import { giScreenWgsl, GI_SCREEN_DEPTH_WGSL } from "../../../.test-dist/shaders/gi_screen.js";
import { HZB_FROM_DEPTH_COMPUTE_WGSL } from "../../../.test-dist/shaders/hzb_reduce.js";

// Independent closed-input checks of the actual functions and production
// projection/reconstruction entries. Full native/world closure is tested apart.
export async function verifyGiScreenMath(device, screen, read) {
  const resources = [];
  const buffer = (size, data, uniform = false) => {
    const b = device.createBuffer({
      label: "M5 mathematical input",
      size: Math.max(16, size),
      usage:
        (uniform ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE) |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });
    resources.push(b);
    if (data) device.queue.writeBuffer(b, 0, data);
    return b;
  };
  const frameBytes = new ArrayBuffer(352),
    u = new Uint32Array(frameBytes),
    f = new Float32Array(frameBytes);
  u.set([17, 19, 2, 2, 0, 1, 0, 0]);
  f.set([0.1, 1, 1, 1 / 60], 12);
  f.set(screen.vp, 20);
  f.set(screen.camera.inverseViewProjection, 52);
  const frame = buffer(352, frameBytes, true),
    output = buffer(128 * 16);
  const code =
    giScreenWgsl() +
    `
@group(3) @binding(0) var<storage,read_write> result:array<vec4f>;
@compute @workgroup_size(1)
fn oracle() {
  let receiver=guides[18];let identity=identities[18];
  let previous_pixel=18u;
  var other=receiver;other.position.z-=0.1;
  result[0]=vec4f(f32(compatible(receiver,other,identity,identity)),0.0,0.0,0.0);
  var wrong=identity;wrong.geometry.w=1u-wrong.geometry.w;
  result[1]=vec4f(f32(compatible(receiver,receiver,identity,wrong)),0.0,0.0,0.0);
  let n=gi_screen_normal(receiver.normals.x);
  for(var i=0u;i<36u;i++) { result[2u+i]=vec4f(probe_direction(vec2u(0u),vec2u(i%6u,i/6u),n),1.0); }
  let hit=screen_trace(vec3f(0.0,0.0,4.5),normalize(vec3f(0.7,0.0,-1.0)));
  result[38]=vec4f(f32(hit.valid),hit.distance,hit.uv);
  result[39]=previous_sample(18u);
  var probe:GiProbe;
  let basis=sh_basis(vec3f(0.0,0.0,1.0));
  for(var i=0u;i<9u;i++) { result[40u+i]=vec4f(basis[i]); }
  for(var i=0u;i<36u;i++) {
    let direction=probe_direction(vec2u(0u),vec2u(i%6u,i/6u),n);
    let up=sh_basis(direction);let down=sh_basis(direction-2.0*dot(direction,n)*n);
    for(var j=0u;j<9u;j++) { probe.sh[j]+=vec4f(vec3f(up[j]+down[j])*(TAU/36.0),0.0); }
  }
  let backup=previous_sample(18u);
  result[50]=vec4f(f32(same_surface(identity,identity,true)),0.0,0.0,0.0);
  var revised=identity;revised.product.y+=1u;
  result[51]=vec4f(f32(same_surface(identity,revised,true)),0.0,0.0,0.0);
  result[49]=vec4f(irradiance(probe,gi_screen_normal(receiver.normals.y)),1.0);
}`;
  const module = device.createShaderModule({ label: "M5 actual helpers", code });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module, entryPoint: "oracle" },
  });
  const guideWords = await read(screen.guide.guides[screen.guideIndex]),
    identityWords = await read(screen.guide.identities[screen.guideIndex]),
    outgoingWords = await read(screen.historyOutgoing);
  const previousGuide = buffer(guideWords.byteLength, guideWords),
    previousIdentity = buffer(identityWords.byteLength, identityWords),
    previousOutgoing = buffer(outgoingWords.byteLength, outgoingWords);
  const all = [
    [0, frame],
    [1, screen.guide.guides[screen.guideIndex]],
    [2, screen.guide.identities[screen.guideIndex]],
    [3, previousGuide],
    [4, previousIdentity],
    [15, previousOutgoing],
    [16, screen.nearest],
  ];
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(
    0,
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: all.map(([binding, value]) => ({
        binding,
        resource: binding === 16 ? value.createView() : { buffer: value },
      })),
    }),
  );
  pass.setBindGroup(
    3,
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(3),
      entries: [{ binding: 0, resource: { buffer: output } }],
    }),
  );
  pass.dispatchWorkgroups(1);
  pass.end();
  device.queue.submit([encoder.finish()]);
  try {
    const values = new Float32Array((await read(output)).buffer);
    assert.equal(values[0], 0, "parallel wall 10cm behind receiver is hard rejected");
    assert.equal(values[4], 0, "opposite side is hard rejected");
    const pcg = (v) => {
      const state = (Math.imul(v, 747796405) + 2891336453) >>> 0;
      const word = Math.imul(((state >>> ((state >>> 28) + 4)) ^ state) >>> 0, 277803737) >>> 0;
      return ((word >>> 22) ^ word) >>> 0;
    };
    const unit = (v) => (pcg(v) >>> 8) / 16777216;
    for (let ray = 0; ray < 36; ray++) {
      const x = ray % 6,
        y = Math.floor(ray / 6),
        z = 1 - (x + unit(x * 17 + y * 257)) / 6,
        phi = 2 * Math.PI * ((y + unit(x * 131 + y * 7 + 1)) / 6 + unit(3)),
        r = Math.sqrt(1 - z * z);
      const expected = [r * Math.cos(phi), r * Math.sin(phi), z];
      for (let c = 0; c < 3; c++)
        assert.ok(
          Math.abs(values[(ray + 2) * 4 + c] - expected[c]) < 2e-6,
          "equal area stratification matches f64 PCG reference",
        );
    }
    assert.equal(values[38 * 4], 1, "short screen trace accepts front-facing plane");
    assert.ok(
      Math.abs(values[38 * 4 + 1] - 0.5 * Math.sqrt(1 + 0.7 * 0.7)) < 1e-4,
      "screen distance unprojects perspective parameter",
    );
    assert.equal(values[50 * 4], 1);
    assert.equal(values[51 * 4], 0, "full Product generation invalidates history");
    assert.equal(values[39 * 4 + 3], 1, "qualified previous diffuse outgoing is accepted");
    const expected = [0.282095, 0, 0.488603, 0, 0, 0, 0.630784, 0, 0];
    expected.forEach((v, i) => assert.ok(Math.abs(values[(40 + i) * 4] - v) < 2e-6));
    // f64 full sphere projection with the documented mean mirror and cosine/pi.
    const sh = Array(9).fill(0),
      basis = (d) => [
        0.282095,
        0.488603 * d[1],
        0.488603 * d[2],
        0.488603 * d[0],
        1.092548 * d[0] * d[1],
        1.092548 * d[1] * d[2],
        0.315392 * (3 * d[2] * d[2] - 1),
        1.092548 * d[0] * d[2],
        0.546274 * (d[0] * d[0] - d[1] * d[1]),
      ];
    for (let ray = 0; ray < 36; ray++) {
      const d = Array.from(values.subarray((ray + 2) * 4, (ray + 2) * 4 + 3)),
        a = basis(d),
        b = basis([d[0], d[1], -d[2]]);
      for (let i = 0; i < 9; i++) sh[i] += ((a[i] + b[i]) * 2 * Math.PI) / 36;
    }
    const nb = basis([0.6, 0, 0.8]);
    const expectedD = sh.reduce((s, v, i) => s + v * nb[i] * (i === 0 ? 1 : i < 4 ? 2 / 3 : 0.25), 0);
    assert.ok(Math.abs(values[49 * 4] - expectedD) < 3e-5, "SH E/pi matches independent f64 convolution");
    const replay = async () => {
      const e = device.createCommandEncoder(),
        p = e.beginComputePass();
      p.setPipeline(pipeline);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: all.map(([binding, value]) => ({
            binding,
            resource: binding === 16 ? value.createView() : { buffer: value },
          })),
        }),
      );
      p.setBindGroup(
        3,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(3),
          entries: [{ binding: 0, resource: { buffer: output } }],
        }),
      );
      p.dispatchWorkgroups(1);
      p.end();
      device.queue.submit([e.finish()]);
      return new Float32Array((await read(output)).buffer);
    };
    const pixel = 18;
    const wrongIdentities = identityWords.slice();
    for (let i = 0; i < wrongIdentities.length / 16; i++) wrongIdentities[i * 16 + 12] = 999;
    device.queue.writeBuffer(previousIdentity, 0, wrongIdentities);
    assert.equal((await replay())[39 * 4 + 3], 0, "Product revision mismatch rejects previous outgoing");
    device.queue.writeBuffer(previousIdentity, 0, identityWords);
    const wrongDepth = guideWords.slice();
    const wrongFloats = new Float32Array(wrongDepth.buffer);
    const guideStride = GI_SCREEN_ABI.guideBytes / 4;
    for (let i = 0; i < wrongDepth.length / guideStride; i++) wrongFloats[i * guideStride + 3] = 4;
    device.queue.writeBuffer(previousGuide, 0, wrongDepth);
    assert.equal((await replay())[39 * 4 + 3], 0, "disocclusion depth mismatch rejects previous outgoing");
    device.queue.writeBuffer(previousGuide, 0, guideWords);
    const badOutgoing = outgoingWords.slice();
    for (let i = 0; i < badOutgoing.length / 4; i++) badOutgoing[i * 4] = 0x7fc00000;
    device.queue.writeBuffer(previousOutgoing, 0, badOutgoing);
    assert.equal((await replay())[39 * 4 + 3], 0, "NaN previous outgoing rejected as unavailable");
    return {
      revisionReject: true,
      disocclusionReject: true,
      nonFiniteReject: true,
      directions: 36,
      wallReject: true,
      sideReject: true,
      screenHit: true,
      perspectiveDistance: true,
      previousOutgoing: true,
      shReference: true,
    };
  } finally {
    resources.forEach((b) => b.destroy());
  }
}

export async function verifyGiNearestDecision(device, read) {
  const textures = [],
    buffers = [];
  const source = device.createTexture({
    size: [5, 3],
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  textures.push(source);
  const target = device.createTexture({
    size: [2, 1],
    format: "rg16float",
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  textures.push(target);
  const exact = device.createTexture({
    size: [8, 4],
    format: "r32float",
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  textures.push(exact);
  const region = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  buffers.push(region);
  device.queue.writeBuffer(region, 0, new Uint32Array([0, 0, 5, 3]));
  const result = device.createBuffer({
    size: 5 * 3 * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  buffers.push(result);
  const render = await device.createRenderPipelineAsync({
    layout: "auto",
    vertex: {
      module: device.createShaderModule({
        code: `@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {return vec4f(array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i],0.0,1.0);}`,
      }),
      entryPoint: "vs",
    },
    fragment: {
      module: device.createShaderModule({
        code: `@fragment fn fs(@builtin(position) p:vec4f)->@builtin(frag_depth) f32 {return .05+f32(u32(p.x)+u32(p.y)*5u)*.00317;}`,
      }),
      entryPoint: "fs",
      targets: [],
    },
    depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
  });
  const hzb = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module: device.createShaderModule({ code: HZB_FROM_DEPTH_COMPUTE_WGSL }), entryPoint: "main" },
  });
  const nearest = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module: device.createShaderModule({ code: GI_SCREEN_DEPTH_WGSL }), entryPoint: "initial" },
  });
  const compare = await device.createComputePipelineAsync({
    layout: "auto",
    compute: {
      module: device.createShaderModule({
        code: `@group(0) @binding(0) var h:texture_2d<f32>;@group(0) @binding(1) var e:texture_2d<f32>;@group(0) @binding(2) var<storage,read_write> o:array<vec4f>;@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) i:vec3u) {let p=vec2u(i.x%5u,i.x/5u);let t=vec2u(p.x*2u/5u,0u);o[i.x]=vec4f(textureLoad(h,vec2i(t),0).xy,textureLoad(e,vec2i(p),0).r,0.0);}`,
      }),
      entryPoint: "main",
    },
  });
  try {
    const encoder = device.createCommandEncoder();
    const rp = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: source.createView(),
        depthLoadOp: "clear",
        depthStoreOp: "store",
        depthClearValue: 0,
      },
    });
    rp.setPipeline(render);
    rp.draw(3);
    rp.end();
    for (const [pipeline, entries] of [
      [
        hzb,
        [
          { binding: 0, resource: source.createView() },
          { binding: 1, resource: target.createView() },
          { binding: 2, resource: { buffer: region } },
        ],
      ],
      [
        nearest,
        [
          { binding: 0, resource: source.createView() },
          { binding: 1, resource: exact.createView() },
        ],
      ],
      [
        compare,
        [
          { binding: 0, resource: target.createView() },
          { binding: 1, resource: exact.createView() },
          { binding: 2, resource: { buffer: result } },
        ],
      ],
    ]) {
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
      pass.dispatchWorkgroups(pipeline === compare ? 15 : 1);
      pass.end();
    }
    device.queue.submit([encoder.finish()]);
    const actual = new Float32Array((await read(result)).buffer);
    let upward = 0,
      different = 0;
    for (let i = 0; i < 15; i++) {
      const expected = Math.fround(0.05 + Math.fround(i * 0.00317));
      assert.ok(Math.abs(actual[i * 4 + 2] - expected) < 1e-8, "R32 base retains actual source");
      const first = i % 5 < 3 ? 0 : 2,
        last = i % 5 < 3 ? 3 : 5;
      let maximum = 0;
      for (let y = 0; y < 3; y++)
        for (let x = first; x < last; x++)
          maximum = Math.max(maximum, Math.fround(0.05 + Math.fround((y * 5 + x) * 0.00317)));
      assert.ok(actual[i * 4 + 1] >= maximum, "existing HZB .y is conservative nearest");
      upward = Math.max(upward, actual[i * 4 + 1] - maximum);
      if (actual[i * 4 + 1] !== actual[i * 4 + 2]) different++;
    }
    assert.ok(
      upward > 0 && different > 0,
      "FP16/NPOT aggregated depth cannot replace donor full-resolution mip zero",
    );
    return {
      pixels: 15,
      halfUpwardError: upward,
      baseDifferences: different,
      decision: "padded R32 nearest",
    };
  } finally {
    textures.forEach((t) => t.destroy());
    buffers.forEach((b) => b.destroy());
  }
}
