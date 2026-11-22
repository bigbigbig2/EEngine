// X2: two-pass 32-bit atomic voxel brick raster + full-screen merge.
//
// Question (implementation design, platform experiments X2): WebGPU has no 64-bit
// atomics, so voxel clusters are rasterized in compute as 5a (atomicMax of reverse-Z
// depth), 5b (payload of the pixel's depth winner, ties to the smallest id) and 5c (a
// full-screen pass writing frag_depth + the aggregate visibility key). Does 1M bricks
// at 1920x1080 fit in 1.0 ms? Two layouts: "spread" (uniform in the frustum, low
// overlap) and "crowns" (bricks clustered into 8 m tree crowns, heavy overlap).
// Bricks are sized to project to about 2 px, as the design's error switch implies.
window.vegLabX2 = async function (lab, params = {}) {
  const W = 1920;
  const H = 1080;
  const FOV = (50 * Math.PI) / 180;
  const NEAR = 0.1;
  const BRICKS = params.bricks ?? 1_000_000;
  const device = await lab.device(["timestamp-query"]);
  const eye = [0, 1.7, 0];
  const target = [0, 6, 100];
  const basis = lab.basis(eye, target);
  const tanY = Math.tan(FOV / 2);
  const tanX = tanY * (W / H);
  const focal = H / 2 / tanY;
  const view = lab.lookAt(eye, target);
  const viewProj = lab.multiply(lab.perspectiveReverseZ(FOV, W / H, NEAR), view);

  const camera = device.createBuffer({ size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const cam = new Float32Array(36);
  cam.set([...eye, 0], 0);
  cam.set([...basis.forward, 0], 4);
  cam.set([...basis.right.map((v) => v * tanX), 0], 8);
  cam.set([...basis.up.map((v) => v * tanY), 0], 12);
  cam.set([W, H, NEAR, 0], 16);
  cam.set(viewProj, 20);
  device.queue.writeBuffer(camera, 0, cam);

  const raster = /* wgsl */ `
struct Cam { eye: vec4f, fwd: vec4f, right: vec4f, up: vec4f, screen: vec4f, view_proj: mat4x4f }
struct Brick { o: vec4f, occ: vec4u }
@group(0) @binding(0) var<uniform> cam: Cam;
@group(0) @binding(1) var<storage, read> bricks: array<Brick>;
@group(0) @binding(2) var<storage, read_write> depth: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> payload: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> stats: array<atomic<u32>, 8>;
override PASS: u32 = 0u;
override STATS: u32 = 0u;
// Payload-pass mode. 0: atomicMax tie-break on every depth match. 1: before the DDA,
// skip a pixel whose final depth is nearer than the brick's nearest corner, and write
// the payload with a plain atomicStore (equal-depth ties then resolve arbitrarily).
override MODE: u32 = 0u;
fn occupied(b: Brick, cell: vec3i) -> bool {
  let i = u32(cell.x + cell.y * 4 + cell.z * 16);
  return ((select(b.occ.y, b.occ.x, i < 32u) >> (i & 31u)) & 1u) != 0u;
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= arrayLength(&bricks)) { return; }
  let b = bricks[id];
  let lo = b.o.xyz;
  let size = b.o.w;
  let hi = lo + vec3f(size);
  var mn = vec2f(1e9);
  var mx = vec2f(-1e9);
  var nearest = 0.0;
  for (var k = 0u; k < 8u; k++) {
    let c = vec3f(f32(k & 1u), f32((k >> 1u) & 1u), f32((k >> 2u) & 1u));
    let p = cam.view_proj * vec4f(lo + c * size, 1.0);
    if (p.w <= cam.screen.z) {
      if (STATS == 1u && PASS == 0u) { atomicAdd(&stats[0], 1u); }
      return;
    }
    let ndc = p.xy / p.w;
    nearest = max(nearest, p.z / p.w);
    let px = vec2f((ndc.x * 0.5 + 0.5) * cam.screen.x, (0.5 - ndc.y * 0.5) * cam.screen.y);
    mn = min(mn, px);
    mx = max(mx, px);
  }
  let x0 = i32(max(floor(mn.x), 0.0));
  let y0 = i32(max(floor(mn.y), 0.0));
  let x1 = i32(min(ceil(mx.x), cam.screen.x));
  let y1 = i32(min(ceil(mx.y), cam.screen.y));
  if (x1 <= x0 || y1 <= y0) { return; }
  if ((x1 - x0) * (y1 - y0) > 64) {
    if (STATS == 1u && PASS == 0u) { atomicAdd(&stats[1], 1u); }
    return;
  }
  let cell_size = size * 0.25;
  let nearest_bits = bitcast<u32>(nearest);
  let ro = cam.eye.xyz;
  for (var y = y0; y < y1; y++) {
    for (var x = x0; x < x1; x++) {
      let pixel = u32(y) * u32(cam.screen.x) + u32(x);
      if (PASS == 1u && MODE == 1u && atomicLoad(&depth[pixel]) > nearest_bits) {
        continue;
      }
      let ndc = vec2f((f32(x) + 0.5) / cam.screen.x * 2.0 - 1.0, 1.0 - (f32(y) + 0.5) / cam.screen.y * 2.0);
      let rd = normalize(cam.fwd.xyz + ndc.x * cam.right.xyz + ndc.y * cam.up.xyz);
      let inv = 1.0 / rd;
      let ta = (lo - ro) * inv;
      let tb = (hi - ro) * inv;
      let tmn = min(ta, tb);
      let tmx = max(ta, tb);
      let t0 = max(max(max(tmn.x, tmn.y), tmn.z), 0.0);
      let t1 = min(min(tmx.x, tmx.y), tmx.z);
      if (STATS == 1u && PASS == 0u) { atomicAdd(&stats[2], 1u); }
      if (t0 >= t1) { continue; }
      var cell = clamp(vec3i(floor((ro + rd * t0 - lo) / cell_size)), vec3i(0), vec3i(3));
      let stepv = vec3i(sign(rd));
      var t_max = (lo + (vec3f(cell) + max(vec3f(stepv), vec3f(0.0))) * cell_size - ro) * inv;
      let t_delta = abs(vec3f(cell_size) * inv);
      var t = t0;
      var hit = false;
      for (var s = 0; s < 10; s++) {
        if (occupied(b, cell)) {
          hit = true;
          break;
        }
        if (t_max.x < t_max.y && t_max.x < t_max.z) {
          t = t_max.x;
          t_max.x += t_delta.x;
          cell.x += stepv.x;
        } else if (t_max.y < t_max.z) {
          t = t_max.y;
          t_max.y += t_delta.y;
          cell.y += stepv.y;
        } else {
          t = t_max.z;
          t_max.z += t_delta.z;
          cell.z += stepv.z;
        }
        if (any(cell < vec3i(0)) || any(cell > vec3i(3))) { break; }
      }
      if (!hit) { continue; }
      let view_depth = t * dot(rd, cam.fwd.xyz);
      let d = bitcast<u32>(cam.screen.z / max(view_depth, 1e-6));
      if (PASS == 0u) {
        atomicMax(&depth[pixel], d);
        if (STATS == 1u) { atomicAdd(&stats[3], 1u); }
      } else if (d == atomicLoad(&depth[pixel])) {
        let value = 0xffffffffu - (id * 64u + u32(cell.x + cell.y * 4 + cell.z * 16));
        if (MODE == 1u) {
          atomicStore(&payload[pixel], value);
        } else {
          atomicMax(&payload[pixel], value);
        }
      }
    }
  }
}
`;
  const merge = /* wgsl */ `
@group(0) @binding(0) var<storage, read> depth: array<u32>;
@group(0) @binding(1) var<storage, read> payload: array<u32>;
struct O {
  @location(0) key: vec2u,
  @builtin(frag_depth) d: f32,
}
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4f) -> O {
  let pixel = u32(pos.y) * ${W}u + u32(pos.x);
  let d = depth[pixel];
  if (d == 0u) { discard; }
  var o: O;
  o.key = vec2u(0xA0000000u, 0xffffffffu - payload[pixel]);
  o.d = bitcast<f32>(d);
  return o;
}
`;
  const rasterModule = await lab.module(device, raster, "x2-raster");
  const mergeModule = await lab.module(device, merge, "x2-merge");
  const computePipe = (pass, stats, mode = 0) =>
    lab.checked(device, `x2-pass-${pass}-${stats}-${mode}`, () =>
      device.createComputePipelineAsync({
        layout: "auto",
        compute: {
          module: rasterModule,
          entryPoint: "main",
          constants: { PASS: pass, STATS: stats, MODE: mode },
        },
      }),
    );
  const passDepth = await computePipe(0, 0);
  const passPayload = await computePipe(1, 0);
  const passPayloadFast = await computePipe(1, 0, 1);
  const passDepthStats = await computePipe(0, 1);
  const mergePipe = await lab.checked(device, "x2-merge", () =>
    device.createRenderPipelineAsync({
      layout: "auto",
      vertex: { module: mergeModule, entryPoint: "vs" },
      fragment: { module: mergeModule, entryPoint: "fs", targets: [{ format: "rg32uint" }] },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" },
    }),
  );

  const depthBuffer = device.createBuffer({
    size: W * H * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  });
  const payloadBuffer = device.createBuffer({
    size: W * H * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const stats = device.createBuffer({
    size: 32,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  });
  const color = device.createTexture({
    size: [W, H],
    format: "rg32uint",
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const depthTexture = device.createTexture({
    size: [W, H],
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const brickBuffer = device.createBuffer({
    size: BRICKS * 32,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });

  const place = (rand, ndcX, ndcY, z) => [
    eye[0] + basis.forward[0] * z + basis.right[0] * ndcX * z * tanX + basis.up[0] * ndcY * z * tanY,
    eye[1] + basis.forward[1] * z + basis.right[1] * ndcX * z * tanX + basis.up[1] * ndcY * z * tanY,
    eye[2] + basis.forward[2] * z + basis.right[2] * ndcX * z * tanX + basis.up[2] * ndcY * z * tanY,
  ];
  const build = (layout) => {
    const rand = lab.rng(layout === "spread" ? 11 : 23);
    const data = new Float32Array(BRICKS * 8);
    const words = new Uint32Array(data.buffer);
    const zMin = 30;
    const zMax = 250;
    let crown = null;
    let crownZ = 0;
    for (let i = 0; i < BRICKS; i++) {
      let position;
      let z;
      if (layout === "spread") {
        z = Math.cbrt(rand() * (zMax ** 3 - zMin ** 3) + zMin ** 3);
        position = place(rand, rand() * 1.9 - 0.95, rand() * 1.9 - 0.95, z);
      } else {
        if (i % 250 === 0) {
          crownZ = zMin + (zMax - zMin) * rand();
          crown = place(rand, rand() * 1.9 - 0.95, rand() * 1.6 - 0.8, crownZ);
        }
        let ox;
        let oy;
        let oz;
        do {
          ox = rand() * 2 - 1;
          oy = rand() * 2 - 1;
          oz = rand() * 2 - 1;
        } while (ox * ox + oy * oy + oz * oz > 1);
        z = crownZ;
        position = [crown[0] + ox * 4, crown[1] + oy * 4, crown[2] + oz * 4];
      }
      const size = (2 * z) / focal;
      data.set([position[0] - size / 2, position[1] - size / 2, position[2] - size / 2, size], i * 8);
      let occ0 = 0;
      let occ1 = 0;
      for (let bit = 0; bit < 32; bit++) {
        if (rand() < 0.4) {
          occ0 |= 1 << bit;
        }
        if (rand() < 0.4) {
          occ1 |= 1 << bit;
        }
      }
      words[i * 8 + 4] = occ0 >>> 0;
      words[i * 8 + 5] = occ1 >>> 0;
    }
    return data;
  };

  const groups = (pipe) =>
    device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: camera } },
        { binding: 1, resource: { buffer: brickBuffer } },
        { binding: 2, resource: { buffer: depthBuffer } },
        { binding: 3, resource: { buffer: payloadBuffer } },
        { binding: 4, resource: { buffer: stats } },
      ],
    });
  const mergeGroup = device.createBindGroup({
    layout: mergePipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: depthBuffer } },
      { binding: 1, resource: { buffer: payloadBuffer } },
    ],
  });
  const depthGroup = groups(passDepth);
  const payloadGroup = groups(passPayload);
  const payloadFastGroup = groups(passPayloadFast);
  const statsGroup = groups(passDepthStats);
  const workgroups = Math.ceil(BRICKS / 64);
  const encodeFrame = (fast) => (encoder, writes) => {
    encoder.clearBuffer(depthBuffer);
    encoder.clearBuffer(payloadBuffer);
    let pass = encoder.beginComputePass({ timestampWrites: writes?.(0) });
    pass.setPipeline(passDepth);
    pass.setBindGroup(0, depthGroup);
    pass.dispatchWorkgroups(workgroups);
    pass.end();
    pass = encoder.beginComputePass({ timestampWrites: writes?.(1) });
    pass.setPipeline(fast ? passPayloadFast : passPayload);
    pass.setBindGroup(0, fast ? payloadFastGroup : payloadGroup);
    pass.dispatchWorkgroups(workgroups);
    pass.end();
    const draw = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: color.createView(),
          clearValue: { r: 0xffffffff, g: 0xffffffff, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
      depthStencilAttachment: {
        view: depthTexture.createView(),
        depthClearValue: 0,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
      timestampWrites: writes?.(2),
    });
    draw.setPipeline(mergePipe);
    draw.setBindGroup(0, mergeGroup);
    draw.draw(3);
    draw.end();
  };

  const rows = [];
  for (const layout of ["spread", "crowns"]) {
    device.queue.writeBuffer(brickBuffer, 0, build(layout));
    // Statistics run (counters perturb timing, so it is separate).
    device.queue.writeBuffer(stats, 0, new Uint32Array(8));
    const encoder = device.createCommandEncoder();
    encoder.clearBuffer(depthBuffer);
    const pass = encoder.beginComputePass();
    pass.setPipeline(passDepthStats);
    pass.setBindGroup(0, statsGroup);
    pass.dispatchWorkgroups(workgroups);
    pass.end();
    device.queue.submit([encoder.finish()]);
    const counters = new Uint32Array(await lab.readBuffer(device, stats, 32));
    const depthWords = new Uint32Array(await lab.readBuffer(device, depthBuffer, W * H * 4));
    let covered = 0;
    for (const word of depthWords) {
      if (word !== 0) {
        covered++;
      }
    }
    for (const [mode, fast] of [
      ["atomic-tiebreak", false],
      ["occlusion-skip-store", true],
    ]) {
      const [depthPass, payloadPass, mergePass] = await lab.time(device, 3, encodeFrame(fast));
      const total = depthPass.median + payloadPass.median + mergePass.median;
      const row = {
        layout,
        mode,
        bricks: BRICKS,
        depthPass,
        payloadPass,
        mergePass,
        totalMs: total,
        nsPerBrick: (total * 1e6) / BRICKS,
        nearFallback: counters[0],
        largeFallback: counters[1],
        pixelTests: counters[2],
        pixelHits: counters[3],
        coveredPixels: covered,
        overlap: counters[3] / Math.max(1, covered),
      };
      rows.push(row);
      lab.progress(
        `X2 ${layout} ${mode}: 5a ${depthPass.median.toFixed(3)} ms, 5b ${payloadPass.median.toFixed(3)} ms, ` +
          `5c ${mergePass.median.toFixed(3)} ms, total ${total.toFixed(3)} ms, ` +
          `tests ${counters[2]}, hits ${counters[3]}, covered ${covered}`,
      );
    }
  }
  device.destroy();
  return { resolution: [W, H], criterionMs: 1.0, rows };
};
