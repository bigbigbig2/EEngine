// X1c: impostors as a conservative depth mesh + equal-depth march (the X1 fallback).
//
// Pass A rasterizes, per plant, a 16x16 grid on its frame plane displaced to the
// nearest baked surface of each cell (conservative: never behind the marched hit),
// with a coverage discard and no frag_depth, so the hardware early depth test works.
// Pass B draws the same mesh (@invariant position) with depthCompare "equal" and no
// depth write, and runs the full march only for the winning plant of each pixel; the
// march writes the visibility key, the depth stays the conservative mesh depth.
// Same synthetic atlas, boxes, cameras and march as X1, so rows compare directly.
window.vegLabX1c = async function (lab, params = {}) {
  const W = 1920;
  const H = 1080;
  const FOV = (50 * Math.PI) / 180;
  const NEAR = 0.1;
  const FRAME_RES = 384;
  const G = 16;
  const counts = params.counts ?? [2000, 6000];
  const device = await lab.device(["timestamp-query"]);

  const SIZE = 2048;
  const MIPS = 12;
  const lattice = (ix, iy, salt) => {
    let h = (ix * 374761393 + iy * 668265263 + salt * 2147483647) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };
  const noise = (x, y, cell, salt) => {
    const fx = x / cell;
    const fy = y / cell;
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    const a = lattice(ix, iy, salt);
    const b = lattice(ix + 1, iy, salt);
    const c = lattice(ix, iy + 1, salt);
    const d = lattice(ix + 1, iy + 1, salt);
    return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
  };
  const levels = [];
  const base = new Uint8Array(SIZE * SIZE * 4);
  const frame = SIZE / 12;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const fx = (x % frame) / frame;
      const fy = (y % frame) / frame;
      const ex = (fx - 0.5) / 0.36;
      const ey = (fy - 0.55) / 0.44;
      const inside = ex * ex + ey * ey < 1 || (Math.abs(fx - 0.5) < 0.03 && fy < 0.2);
      const holes = noise(x, y, 6, 1);
      const height = noise(x, y, 24, 2);
      const at = (y * SIZE + x) * 4;
      base[at] = Math.round((0.3 + 0.5 * height) * 255);
      base[at + 1] = inside && holes > 0.38 ? 255 : 0;
      base[at + 2] = 128;
      base[at + 3] = 255;
    }
  }
  levels.push(base);
  for (let level = 1, size = SIZE >> 1; level < MIPS; level++, size >>= 1) {
    const previous = levels[level - 1];
    const next = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        for (let c = 0; c < 4; c++) {
          const s = size * 2;
          const p = (y * 2 * s + x * 2) * 4 + c;
          next[(y * size + x) * 4 + c] =
            (previous[p] + previous[p + 4] + previous[p + s * 4] + previous[p + s * 4 + 4] + 2) >> 2;
        }
      }
    }
    levels.push(next);
  }
  const atlas = device.createTexture({
    size: [SIZE, SIZE],
    format: "rgba8unorm",
    mipLevelCount: MIPS,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  levels.forEach((data, level) => {
    const size = SIZE >> level;
    device.queue.writeTexture({ texture: atlas, mipLevel: level }, data, { bytesPerRow: size * 4 }, [
      size,
      size,
    ]);
  });
  const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear" });

  // Conservative per-frame grid: vertex height = nearest covered surface (largest hs)
  // over the adjacent cells plus a small margin; a cell with no coverage is empty.
  const heights = new Float32Array(144 * (G + 1) * (G + 1));
  const empty = new Uint32Array(144 * G * G);
  const cellHeight = new Float32Array(G * G);
  let emptyCells = 0;
  for (let f = 0; f < 144; f++) {
    const ox = (f % 12) * frame;
    const oy = Math.floor(f / 12) * frame;
    cellHeight.fill(-2);
    for (let cy = 0; cy < G; cy++) {
      for (let cx = 0; cx < G; cx++) {
        let best = -2;
        for (let y = Math.floor(oy + (cy * frame) / G); y < Math.ceil(oy + ((cy + 1) * frame) / G); y++) {
          for (let x = Math.floor(ox + (cx * frame) / G); x < Math.ceil(ox + ((cx + 1) * frame) / G); x++) {
            const at = (Math.min(SIZE - 1, y) * SIZE + Math.min(SIZE - 1, x)) * 4;
            if (base[at + 1] > 5) {
              best = Math.max(best, (base[at] / 255) * 2 - 1);
            }
          }
        }
        cellHeight[cy * G + cx] = best;
        if (best < -1.5) {
          empty[f * G * G + cy * G + cx] = 1;
          emptyCells++;
        }
      }
    }
    for (let vy = 0; vy <= G; vy++) {
      for (let vx = 0; vx <= G; vx++) {
        let best = -2;
        for (const [dx, dy] of [
          [-1, -1],
          [0, -1],
          [-1, 0],
          [0, 0],
        ]) {
          const cx = vx + dx;
          const cy = vy + dy;
          if (cx >= 0 && cy >= 0 && cx < G && cy < G) {
            best = Math.max(best, cellHeight[cy * G + cx]);
          }
        }
        heights[f * (G + 1) * (G + 1) + vy * (G + 1) + vx] = best < -1.5 ? 0 : best + 0.02;
      }
    }
  }
  const heightBuffer = device.createBuffer({
    size: heights.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(heightBuffer, 0, heights);
  const emptyBuffer = device.createBuffer({
    size: empty.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(emptyBuffer, 0, empty);

  const MAX = Math.max(...counts);
  const rand = lab.rng(99);
  const boxData = new Float32Array(MAX * 8);
  const boxWords = new Uint32Array(boxData.buffer);
  const centers = [];
  for (let i = 0; i < MAX; i++) {
    const z = 40 + 320 * Math.sqrt(rand());
    const x = (rand() * 2 - 1) * z * 0.75;
    const s = 0.7 + 0.6 * rand();
    const half = [3.5 * s, 9.5 * s, 3.5 * s];
    const center = [x, half[1], z];
    centers.push(center);
    boxData.set([center[0] - half[0], center[1] - half[1], center[2] - half[2], 0], i * 8);
    boxWords[i * 8 + 3] = Math.floor(rand() * 4294967296) >>> 0;
    boxData.set([center[0] + half[0], center[1] + half[1], center[2] + half[2], 0], i * 8 + 4);
  }
  const boxes = device.createBuffer({
    size: boxData.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(boxes, 0, boxData);

  const code = /* wgsl */ `
struct Cam { view_proj: mat4x4f, eye: vec4f, fwd: vec4f, params: vec4f }
struct Box { lo: vec4f, hi: vec4f }
@group(0) @binding(0) var<uniform> cam: Cam;
@group(0) @binding(1) var<storage, read> boxes: array<Box>;
@group(0) @binding(2) var<storage, read> order: array<u32>;
@group(0) @binding(3) var atlas: texture_2d<f32>;
@group(0) @binding(4) var samp: sampler;
@group(0) @binding(5) var<storage, read> heights: array<f32>;
@group(0) @binding(6) var<storage, read> empty: array<u32>;
const G: u32 = ${G}u;
struct Frame { c: vec3f, R: f32, f: vec3f, r: vec3f, u: vec3f, cell: vec2f, seed: u32 }
fn plant_frame(b: u32) -> Frame {
  let box = boxes[b];
  let ro = cam.eye.xyz;
  let c = 0.5 * (box.lo.xyz + box.hi.xyz);
  let R = length(box.hi.xyz - c);
  let f = -normalize(vec3f(c.x - ro.x, 0.0, c.z - ro.z));
  let r = normalize(cross(vec3f(0.0, 1.0, 0.0), f));
  let u = cross(f, r);
  let seed = bitcast<u32>(box.lo.w);
  return Frame(c, R, f, r, u, vec2f(f32(seed % 12u), f32((seed / 12u) % 12u)), seed);
}
struct V {
  @builtin(position) @invariant pos: vec4f,
  @location(0) world: vec3f,
  @location(1) uv: vec2f,
  @location(2) @interpolate(flat) box: u32,
}
var<private> QUAD: array<vec2u, 6> = array<vec2u, 6>(vec2u(0u, 0u), vec2u(1u, 0u), vec2u(1u, 1u),
  vec2u(0u, 0u), vec2u(1u, 1u), vec2u(0u, 1u));
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> V {
  let b = order[ii];
  let fr = plant_frame(b);
  let cell_index = vi / 6u;
  let frame_index = (fr.seed % 12u) + ((fr.seed / 12u) % 12u) * 12u;
  var out: V;
  out.box = b;
  if (empty[frame_index * G * G + cell_index] != 0u) {
    out.pos = vec4f(2.0, 2.0, 2.0, 1.0);
    return out;
  }
  let corner = vec2u(cell_index % G, cell_index / G) + QUAD[vi % 6u];
  let h = heights[frame_index * (G + 1u) * (G + 1u) + corner.y * (G + 1u) + corner.x];
  let uv = vec2f(corner) / f32(G);
  let p = fr.c + fr.r * ((uv.x - 0.5) * 2.0 * fr.R) + fr.u * ((uv.y - 0.5) * 2.0 * fr.R) + fr.f * (h * fr.R);
  out.pos = cam.view_proj * vec4f(p, 1.0);
  out.world = p;
  out.uv = uv;
  return out;
}
fn hash(x: u32) -> u32 {
  var h = x * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  return (h >> 22u) ^ h;
}
fn fetch(cell: vec2f, uv: vec2f, lod: f32) -> vec4f {
  return textureSampleLevel(atlas, samp, (cell + clamp(uv, vec2f(0.0), vec2f(1.0))) / 12.0, lod);
}
fn solid(s: vec4f, S: vec3f) -> bool {
  let hs = s.r * 2.0 - 1.0;
  return all(S.xy >= vec2f(0.0)) && all(S.xy <= vec2f(1.0)) && s.g > 0.02 && S.z <= hs && S.z >= hs - 0.12;
}
fn lod_at(fr: Frame, distance: f32) -> f32 {
  let texel = 2.0 * fr.R / cam.params.z;
  return floor(clamp(log2(max(distance * cam.params.y / texel, 1e-6)) - 0.75, 0.0, 8.0) + 0.5);
}
fn threshold(seed: u32, pos: vec4f) -> f32 {
  return mix(0.03, 0.97, f32(hash(seed ^ hash(u32(pos.x) + u32(pos.y) * 4096u)) & 0xffffu) / 65535.0);
}
// Pass A: coverage of the nearest frame at the mesh point, stochastic as in the march.
@fragment fn fs_depth(in: V) {
  let fr = plant_frame(in.box);
  let lod = lod_at(fr, distance(in.world, cam.eye.xyz));
  if (fetch(fr.cell, in.uv, lod).g <= threshold(fr.seed, in.pos)) { discard; }
}
// Pass B: full march from the mesh point of the winning plant; depth stays the mesh's.
@fragment fn fs_march(in: V) -> @location(0) vec2u {
  let fr = plant_frame(in.box);
  let box = boxes[in.box];
  let ro = cam.eye.xyz;
  let rd = normalize(in.world - ro);
  let inv = 1.0 / rd;
  let ta = (box.lo.xyz - ro) * inv;
  let tb = (box.hi.xyz - ro) * inv;
  let tmn = min(ta, tb);
  let tmx = max(ta, tb);
  let t0 = max(max(max(tmn.x, tmn.y), tmn.z), 0.0);
  let t1 = min(min(tmx.x, tmx.y), tmx.z);
  let q0 = ro - fr.c;
  let A = vec3f(dot(q0, fr.r) / (2.0 * fr.R) + 0.5, dot(q0, fr.u) / (2.0 * fr.R) + 0.5, dot(q0, fr.f) / fr.R);
  let B = vec3f(dot(rd, fr.r) / (2.0 * fr.R), dot(rd, fr.u) / (2.0 * fr.R), dot(rd, fr.f) / fr.R);
  let mlod = lod_at(fr, t0);
  let span = abs(B.z) * (t1 - t0);
  let steps = clamp(i32(ceil(span / (0.8 * 0.12))), 6, 40);
  let dt = (t1 - t0) / f32(steps);
  let thr = threshold(fr.seed, in.pos);
  var t_prev = t0;
  var inside = false;
  var hit_t = -1.0;
  for (var i = 0; i <= steps; i++) {
    let t = t0 + dt * f32(i);
    let S = A + B * t;
    let is_solid = solid(fetch(fr.cell, S.xy, mlod), S);
    if (inside || i == 0) {
      inside = is_solid;
      t_prev = t;
      continue;
    }
    if (is_solid) {
      var lo = t_prev;
      var hi = t;
      for (var k = 0; k < 6; k++) {
        let mid = 0.5 * (lo + hi);
        let Sm = A + B * mid;
        if (solid(fetch(fr.cell, Sm.xy, mlod), Sm)) { hi = mid; } else { lo = mid; }
      }
      let Sc = A + B * hi;
      if (fetch(fr.cell, Sc.xy, mlod).g > thr) {
        hit_t = hi;
        break;
      }
      inside = true;
    }
    t_prev = t;
  }
  // A miss keeps the pass-A surface sample, so a pixel with depth always has a key.
  let uv_bits = pack2x16unorm(select(in.uv, (A + B * hit_t).xy, hit_t >= 0.0));
  return vec2u(0x90000000u | in.box, uv_bits);
}
`;
  const module = await lab.module(device, code, "x1c");
  const depthPipe = await lab.checked(device, "x1c-depth", () =>
    device.createRenderPipelineAsync({
      layout: "auto",
      vertex: { module, entryPoint: "vs" },
      fragment: { module, entryPoint: "fs_depth", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" },
    }),
  );
  const marchPipe = await lab.checked(device, "x1c-march", () =>
    device.createRenderPipelineAsync({
      layout: "auto",
      vertex: { module, entryPoint: "vs" },
      fragment: { module, entryPoint: "fs_march", targets: [{ format: "rg32uint" }] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: false, depthCompare: "equal" },
    }),
  );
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
  const colorView = color.createView();
  const depthView = depth.createView();
  const camera = device.createBuffer({ size: 112, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const projection = lab.perspectiveReverseZ(FOV, W / H, NEAR);
  const pixelAngle = (2 * Math.tan(FOV / 2)) / H;
  const scenes = {
    eye: { eye: [0, 1.7, 0], target: [0, 1.7, 100] },
    above: { eye: [0, 60, -40], target: [0, 0, 140] },
  };
  const bind = (pipe, order) =>
    device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: camera } },
        { binding: 1, resource: { buffer: boxes } },
        { binding: 2, resource: { buffer: order } },
        { binding: 3, resource: atlas.createView() },
        { binding: 4, resource: sampler },
        { binding: 5, resource: { buffer: heightBuffer } },
        { binding: 6, resource: { buffer: emptyBuffer } },
      ],
    });
  const verticesPerPlant = G * G * 6;
  const encode = (depthGroup, marchGroup, count) => (encoder, writes) => {
    const a = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: depthView,
        depthClearValue: 0,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
      timestampWrites: writes(0),
    });
    a.setPipeline(depthPipe);
    a.setBindGroup(0, depthGroup);
    a.draw(verticesPerPlant, count);
    a.end();
    const b = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: colorView,
          clearValue: { r: 0xffffffff, g: 0xffffffff, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
      depthStencilAttachment: { view: depthView, depthReadOnly: true },
      timestampWrites: writes(1),
    });
    b.setPipeline(marchPipe);
    b.setBindGroup(0, marchGroup);
    b.draw(verticesPerPlant, count);
    b.end();
  };

  const rows = [];
  for (const [sceneName, scene] of Object.entries(scenes)) {
    const view = lab.lookAt(scene.eye, scene.target);
    const basis = lab.basis(scene.eye, scene.target);
    const uniform = new Float32Array(28);
    uniform.set(lab.multiply(projection, view), 0);
    uniform.set([...scene.eye, 1], 16);
    uniform.set([...basis.forward, 0], 20);
    uniform.set([NEAR, pixelAngle, FRAME_RES, 12], 24);
    device.queue.writeBuffer(camera, 0, uniform);
    for (const count of counts) {
      const distance = (i) => Math.hypot(...lab.sub(centers[i], scene.eye));
      const frontToBack = Uint32Array.from({ length: count }, (_, i) => i).sort(
        (a, b) => distance(a) - distance(b),
      );
      const shuffled = Uint32Array.from(frontToBack);
      const shuffle = lab.rng(7);
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(shuffle() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      for (const [orderName, indices] of [
        ["front-to-back", frontToBack],
        ["random", shuffled],
      ]) {
        const order = device.createBuffer({
          size: count * 4,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        device.queue.writeBuffer(order, 0, indices);
        const [depthPass, marchPass] = await lab.time(
          device,
          2,
          encode(bind(depthPipe, order), bind(marchPipe, order), count),
        );
        const total = depthPass.median + marchPass.median;
        rows.push({ scene: sceneName, boxes: count, order: orderName, depthPass, marchPass, totalMs: total });
        lab.progress(
          `X1c ${sceneName} ${count} ${orderName}: depth mesh ${depthPass.median.toFixed(2)} ms, ` +
            `equal march ${marchPass.median.toFixed(2)} ms, total ${total.toFixed(2)} ms`,
        );
        order.destroy();
      }
    }
  }
  device.destroy();
  return {
    resolution: [W, H],
    grid: G,
    emptyCellFraction: emptyCells / (144 * G * G),
    criterionMs: 1.5,
    rows,
  };
};
