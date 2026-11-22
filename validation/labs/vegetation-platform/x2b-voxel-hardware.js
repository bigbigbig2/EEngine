// X2b: voxel bricks through the hardware rasterizer (the X2 fallback), early-Z kept.
//
// Same bricks, camera and DDA as X2. Two proxies, both writing the rasterized depth (no
// frag_depth) so the early depth test stays on; the error is at most one brick:
//   "cube": 12 back-face-culled triangles per brick, depth = entered face;
//   "quad": one screen-aligned quad per brick at the brick's nearest corner depth.
// The fragment marches the 4^3 occupancy along the pixel ray and discards on a miss.
window.vegLabX2b = async function (lab, params = {}) {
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
  const viewProj = lab.multiply(lab.perspectiveReverseZ(FOV, W / H, NEAR), lab.lookAt(eye, target));
  const camera = device.createBuffer({ size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const cam = new Float32Array(36);
  cam.set([...eye, 0], 0);
  cam.set([...basis.forward, 0], 4);
  cam.set([...basis.right.map((v) => v * tanX), 0], 8);
  cam.set([...basis.up.map((v) => v * tanY), 0], 12);
  cam.set([W, H, NEAR, 0], 16);
  cam.set(viewProj, 20);
  device.queue.writeBuffer(camera, 0, cam);

  const code = /* wgsl */ `
struct Cam { eye: vec4f, fwd: vec4f, right: vec4f, up: vec4f, screen: vec4f, view_proj: mat4x4f }
struct Brick { o: vec4f, occ: vec4u }
@group(0) @binding(0) var<uniform> cam: Cam;
@group(0) @binding(1) var<storage, read> bricks: array<Brick>;
var<private> CUBE: array<u32, 36> = array<u32, 36>(0u, 4u, 6u, 0u, 6u, 2u, 5u, 1u, 3u, 5u, 3u, 7u,
  0u, 1u, 5u, 0u, 5u, 4u, 3u, 2u, 6u, 3u, 6u, 7u, 1u, 0u, 2u, 1u, 2u, 3u, 4u, 5u, 7u, 4u, 7u, 6u);
var<private> QUAD: array<vec2f, 6> = array<vec2f, 6>(vec2f(0.0, 0.0), vec2f(1.0, 0.0), vec2f(1.0, 1.0),
  vec2f(0.0, 0.0), vec2f(1.0, 1.0), vec2f(0.0, 1.0));
struct V {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) brick: u32,
}
@vertex fn vs_cube(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> V {
  let b = bricks[ii];
  let corner = CUBE[vi];
  let c = vec3f(f32(corner & 1u), f32((corner >> 1u) & 1u), f32((corner >> 2u) & 1u));
  return V(cam.view_proj * vec4f(b.o.xyz + c * b.o.w, 1.0), ii);
}
@vertex fn vs_quad(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> V {
  let b = bricks[ii];
  var mn = vec2f(1e9);
  var mx = vec2f(-1e9);
  var nearest = 0.0;
  for (var k = 0u; k < 8u; k++) {
    let c = vec3f(f32(k & 1u), f32((k >> 1u) & 1u), f32((k >> 2u) & 1u));
    let p = cam.view_proj * vec4f(b.o.xyz + c * b.o.w, 1.0);
    if (p.w <= cam.screen.z) { return V(vec4f(2.0, 2.0, 2.0, 1.0), ii); }
    mn = min(mn, p.xy / p.w);
    mx = max(mx, p.xy / p.w);
    nearest = max(nearest, p.z / p.w);
  }
  return V(vec4f(mix(mn, mx, QUAD[vi]), nearest, 1.0), ii);
}
fn occupied(b: Brick, cell: vec3i) -> bool {
  let i = u32(cell.x + cell.y * 4 + cell.z * 16);
  return ((select(b.occ.y, b.occ.x, i < 32u) >> (i & 31u)) & 1u) != 0u;
}
@fragment fn fs(in: V) -> @location(0) vec2u {
  let b = bricks[in.brick];
  let lo = b.o.xyz;
  let size = b.o.w;
  let hi = lo + vec3f(size);
  let ndc = vec2f(in.pos.x / cam.screen.x * 2.0 - 1.0, 1.0 - in.pos.y / cam.screen.y * 2.0);
  let ro = cam.eye.xyz;
  let rd = normalize(cam.fwd.xyz + ndc.x * cam.right.xyz + ndc.y * cam.up.xyz);
  let inv = 1.0 / rd;
  let ta = (lo - ro) * inv;
  let tb = (hi - ro) * inv;
  let tmn = min(ta, tb);
  let tmx = max(ta, tb);
  let t0 = max(max(max(tmn.x, tmn.y), tmn.z), 0.0);
  let t1 = min(min(tmx.x, tmx.y), tmx.z);
  if (t0 >= t1) { discard; }
  let cell_size = size * 0.25;
  var cell = clamp(vec3i(floor((ro + rd * t0 - lo) / cell_size)), vec3i(0), vec3i(3));
  let stepv = vec3i(sign(rd));
  var t_max = (lo + (vec3f(cell) + max(vec3f(stepv), vec3f(0.0))) * cell_size - ro) * inv;
  let t_delta = abs(vec3f(cell_size) * inv);
  var hit = false;
  for (var s = 0; s < 10; s++) {
    if (occupied(b, cell)) {
      hit = true;
      break;
    }
    if (t_max.x < t_max.y && t_max.x < t_max.z) {
      t_max.x += t_delta.x;
      cell.x += stepv.x;
    } else if (t_max.y < t_max.z) {
      t_max.y += t_delta.y;
      cell.y += stepv.y;
    } else {
      t_max.z += t_delta.z;
      cell.z += stepv.z;
    }
    if (any(cell < vec3i(0)) || any(cell > vec3i(3))) { break; }
  }
  if (!hit) { discard; }
  return vec2u(0xA0000000u | (in.brick >> 6u), (in.brick << 6u) | u32(cell.x + cell.y * 4 + cell.z * 16));
}
`;
  const module = await lab.module(device, code, "x2b");
  const pipe = (vertex, cullMode) =>
    lab.checked(device, `x2b-${vertex}`, () =>
      device.createRenderPipelineAsync({
        layout: "auto",
        vertex: { module, entryPoint: vertex },
        fragment: { module, entryPoint: "fs", targets: [{ format: "rg32uint" }] },
        primitive: { topology: "triangle-list", cullMode, frontFace: "ccw" },
        depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" },
      }),
    );
  const cube = await pipe("vs_cube", "back");
  const quad = await pipe("vs_quad", "none");
  const brickBuffer = device.createBuffer({
    size: BRICKS * 32,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const color = device.createTexture({
    size: [W, H],
    format: "rg32uint",
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const depth = device.createTexture({
    size: [W, H],
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });

  // Same generator and seeds as X2.
  const place = (ndcX, ndcY, z) =>
    [0, 1, 2].map(
      (k) => eye[k] + basis.forward[k] * z + basis.right[k] * ndcX * z * tanX + basis.up[k] * ndcY * z * tanY,
    );
  const build = (layout) => {
    const rand = lab.rng(layout === "spread" ? 11 : 23);
    const data = new Float32Array(BRICKS * 8);
    const words = new Uint32Array(data.buffer);
    let crown = null;
    let crownZ = 0;
    for (let i = 0; i < BRICKS; i++) {
      let position;
      let z;
      if (layout === "spread") {
        z = Math.cbrt(rand() * (250 ** 3 - 30 ** 3) + 30 ** 3);
        position = place(rand() * 1.9 - 0.95, rand() * 1.9 - 0.95, z);
      } else {
        if (i % 250 === 0) {
          crownZ = 30 + 220 * rand();
          crown = place(rand() * 1.9 - 0.95, rand() * 1.6 - 0.8, crownZ);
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
  const encode = (pipeline, vertices) => {
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: camera } },
        { binding: 1, resource: { buffer: brickBuffer } },
      ],
    });
    return (encoder, writes) => {
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: color.createView(),
            clearValue: { r: 0xffffffff, g: 0xffffffff, b: 0, a: 0 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
        depthStencilAttachment: {
          view: depth.createView(),
          depthClearValue: 0,
          depthLoadOp: "clear",
          depthStoreOp: "store",
        },
        timestampWrites: writes(0),
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(vertices, BRICKS);
      pass.end();
    };
  };
  const rows = [];
  for (const layout of ["spread", "crowns"]) {
    device.queue.writeBuffer(brickBuffer, 0, build(layout));
    const [cubeTime] = await lab.time(device, 1, encode(cube, 36));
    const [quadTime] = await lab.time(device, 1, encode(quad, 6));
    rows.push({ layout, bricks: BRICKS, cube: cubeTime, quad: quadTime });
    lab.progress(
      `X2b ${layout}: cube ${cubeTime.median.toFixed(3)} ms, quad ${quadTime.median.toFixed(3)} ms`,
    );
  }
  device.destroy();
  return { resolution: [W, H], criterionMs: 1.0, rows };
};
