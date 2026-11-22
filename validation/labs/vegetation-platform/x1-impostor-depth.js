// X1: cost of writing frag_depth in the impostor proxy pass.
//
// Question (implementation design, platform experiments X1): parallax impostors are
// drawn as proxy boxes whose fragment shader marches a baked heightfield and writes
// frag_depth. Writing depth disables early-Z, so every rasterized box fragment
// marches. How much slower is that than the same pass with rasterized depth (early-Z
// possible), and what does the pass cost in absolute terms at forest-like counts?
// Criterion: frag_depth time / early-Z time <= 2.5.
//
// The fragment shader is a faithful cost model of SmartImposter impostor.rint
// (front-crossing march over a 0.12R shell, 6..40 adaptive steps, single-mip fetches,
// 6-step binary refinement, one stochastic coverage test per crossing).
window.vegLabX1 = async function (lab, params = {}) {
  const W = 1920;
  const H = 1080;
  const FOV = (50 * Math.PI) / 180;
  const NEAR = 0.1;
  const FRAME_RES = 384;
  const counts = params.counts ?? [2000, 6000];
  const device = await lab.device(["timestamp-query"]);

  // Synthetic 12x12-frame atlas: r = height, g = coverage (crown ellipse with holes).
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
  let base = new Uint8Array(SIZE * SIZE * 4);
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

  // Tree-sized proxy boxes in a 40..360 m wedge in front of the origin.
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

  const shader = (writeDepth, count, earlyOut = false) => /* wgsl */ `
struct Cam { view_proj: mat4x4f, eye: vec4f, fwd: vec4f, params: vec4f }
struct Box { lo: vec4f, hi: vec4f }
@group(0) @binding(0) var<uniform> cam: Cam;
@group(0) @binding(1) var<storage, read> boxes: array<Box>;
@group(0) @binding(2) var<storage, read> order: array<u32>;
@group(0) @binding(3) var atlas: texture_2d<f32>;
@group(0) @binding(4) var samp: sampler;
${count ? "@group(0) @binding(5) var<storage, read_write> counter: array<atomic<u32>, 4>;" : ""}
${earlyOut ? "@group(0) @binding(6) var previous: texture_depth_2d;" : ""}
var<private> CUBE: array<u32, 36> = array<u32, 36>(0u, 4u, 6u, 0u, 6u, 2u, 5u, 1u, 3u, 5u, 3u, 7u,
  0u, 1u, 5u, 0u, 5u, 4u, 3u, 2u, 6u, 3u, 6u, 7u, 1u, 0u, 2u, 1u, 2u, 3u, 4u, 5u, 7u, 4u, 7u, 6u);
struct V {
  @builtin(position) pos: vec4f,
  @location(0) world: vec3f,
  @location(1) @interpolate(flat) box: u32,
}
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> V {
  let b = order[ii];
  let box = boxes[b];
  let corner = CUBE[vi];
  let c = vec3f(f32(corner & 1u), f32((corner >> 1u) & 1u), f32((corner >> 2u) & 1u));
  let p = mix(box.lo.xyz, box.hi.xyz, c);
  return V(cam.view_proj * vec4f(p, 1.0), p, b);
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
struct FOut {
  @location(0) key: vec2u,
  ${writeDepth ? "@builtin(frag_depth) depth: f32," : ""}
}
@fragment fn fs(in: V) -> FOut {
  ${count ? "atomicAdd(&counter[0], 1u);" : ""}
  // Software early-Z: the marched hit is never nearer than the proxy face, so a face
  // behind the depth left by earlier buckets cannot contribute (reverse-Z: larger = nearer).
  ${earlyOut ? "if (textureLoad(previous, vec2i(in.pos.xy), 0) > in.pos.z) { discard; }" : ""}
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
  ${count ? "if (abs(distance(in.world, ro) - t0) < 0.002 * t0 + 0.01) { atomicAdd(&counter[1], 1u); }" : ""}
  if (t0 >= t1) { discard; }
  let c = 0.5 * (box.lo.xyz + box.hi.xyz);
  let R = length(box.hi.xyz - c);
  let f = -normalize(vec3f(c.x - ro.x, 0.0, c.z - ro.z));
  let r = normalize(cross(vec3f(0.0, 1.0, 0.0), f));
  let u = cross(f, r);
  let seed = bitcast<u32>(box.lo.w);
  let cell = vec2f(f32(seed % 12u), f32((seed / 12u) % 12u));
  let q0 = ro - c;
  let A = vec3f(dot(q0, r) / (2.0 * R) + 0.5, dot(q0, u) / (2.0 * R) + 0.5, dot(q0, f) / R);
  let B = vec3f(dot(rd, r) / (2.0 * R), dot(rd, u) / (2.0 * R), dot(rd, f) / R);
  let texel = 2.0 * R / cam.params.z;
  let lod = clamp(log2(max(t0 * cam.params.y / texel, 1e-6)) - 0.75, 0.0, 8.0);
  let mlod = floor(lod + 0.5);
  let span = abs(B.z) * (t1 - t0);
  let steps = clamp(i32(ceil(span / (0.8 * 0.12))), 6, 40);
  let dt = (t1 - t0) / f32(steps);
  let thr = mix(0.03, 0.97, f32(hash(seed ^ hash(u32(in.pos.x) + u32(in.pos.y) * 4096u)) & 0xffffu) / 65535.0);
  var t_prev = t0;
  var inside = false;
  var hit_t = -1.0;
  for (var i = 0; i <= steps; i++) {
    let t = t0 + dt * f32(i);
    let S = A + B * t;
    let is_solid = solid(fetch(cell, S.xy, mlod), S);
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
        if (solid(fetch(cell, Sm.xy, mlod), Sm)) { hi = mid; } else { lo = mid; }
      }
      let Sc = A + B * hi;
      if (fetch(cell, Sc.xy, mlod).g > thr) {
        hit_t = hi;
        break;
      }
      inside = true;
    }
    t_prev = t;
  }
  if (hit_t < 0.0) { discard; }
  ${count ? "atomicAdd(&counter[2], 1u);" : ""}
  var o: FOut;
  o.key = vec2u(0x90000000u | in.box, bitcast<u32>(hit_t));
  ${writeDepth ? "let hp = cam.view_proj * vec4f(ro + rd * hit_t, 1.0); o.depth = clamp(hp.z / hp.w, 0.0, 1.0);" : ""}
  return o;
}
`;
  const pipeline = async (writeDepth, count, label, earlyOut = false) => {
    const module = await lab.module(device, shader(writeDepth, count, earlyOut), label);
    return lab.checked(device, label, () =>
      device.createRenderPipelineAsync({
        label,
        layout: "auto",
        vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "fs", targets: [{ format: "rg32uint" }] },
        primitive: { topology: "triangle-list", cullMode: "back", frontFace: "ccw" },
        depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" },
      }),
    );
  };
  const early = await pipeline(false, false, "x1-early-z");
  const fragDepth = await pipeline(true, false, "x1-frag-depth");
  const counting = await pipeline(true, true, "x1-count");
  const bucketed = await pipeline(true, false, "x1-frag-depth-buckets", true);

  const color = device.createTexture({
    size: [W, H],
    format: "rg32uint",
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const depth = device.createTexture({
    size: [W, H],
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const previous = device.createTexture({
    size: [W, H],
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
  });
  const colorView = color.createView();
  const depthView = depth.createView();
  const previousView = previous.createView();
  const camera = device.createBuffer({ size: 112, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const counter = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  });
  const projection = lab.perspectiveReverseZ(FOV, W / H, NEAR);
  const pixelAngle = (2 * Math.tan(FOV / 2)) / H;
  const scenes = {
    eye: { eye: [0, 1.7, 0], target: [0, 1.7, 100] },
    above: { eye: [0, 60, -40], target: [0, 0, 140] },
  };

  const bind = (pipe, order, withCounter, withPrevious = false) =>
    device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: camera } },
        { binding: 1, resource: { buffer: boxes } },
        { binding: 2, resource: { buffer: order } },
        { binding: 3, resource: atlas.createView() },
        { binding: 4, resource: sampler },
        ...(withCounter ? [{ binding: 5, resource: { buffer: counter } }] : []),
        ...(withPrevious ? [{ binding: 6, resource: previousView }] : []),
      ],
    });
  const encodeDraw = (pipe, group, count) => (encoder, writes) => {
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: colorView,
          clearValue: { r: 0xffffffff, g: 0xffffffff, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
      depthStencilAttachment: {
        view: depthView,
        depthClearValue: 0,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
      timestampWrites: writes?.(0),
    });
    pass.setPipeline(pipe);
    pass.setBindGroup(0, group);
    pass.draw(36, count);
    pass.end();
  };
  // Front-to-back buckets; after each bucket the depth is copied, and the next buckets
  // discard a fragment before marching when its proxy face is behind that copy.
  const encodeBuckets = (group, count, buckets) => (encoder, writes) => {
    const clear = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: previousView,
        depthClearValue: 0,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
    });
    clear.end();
    const w = writes(0);
    const per = Math.ceil(count / buckets);
    for (let bucket = 0; bucket < buckets; bucket++) {
      const first = bucket * per;
      const last = bucket === buckets - 1;
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: colorView,
            clearValue: { r: 0xffffffff, g: 0xffffffff, b: 0, a: 0 },
            loadOp: bucket === 0 ? "clear" : "load",
            storeOp: "store",
          },
        ],
        depthStencilAttachment: {
          view: depthView,
          depthClearValue: 0,
          depthLoadOp: bucket === 0 ? "clear" : "load",
          depthStoreOp: "store",
        },
        timestampWrites:
          bucket === 0 || last
            ? {
                querySet: w.querySet,
                ...(bucket === 0 ? { beginningOfPassWriteIndex: w.beginningOfPassWriteIndex } : {}),
                ...(last ? { endOfPassWriteIndex: w.endOfPassWriteIndex } : {}),
              }
            : undefined,
      });
      pass.setPipeline(bucketed);
      pass.setBindGroup(0, group);
      pass.draw(36, Math.max(0, Math.min(per, count - first)), 0, first);
      pass.end();
      if (!last) {
        encoder.copyTextureToTexture({ texture: depth }, { texture: previous }, [W, H]);
      }
    }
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
      // Raster statistics (frag_depth variant shades every rasterized fragment).
      const statsOrder = device.createBuffer({
        size: count * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(statsOrder, 0, frontToBack);
      device.queue.writeBuffer(counter, 0, new Uint32Array(4));
      const countEncoder = device.createCommandEncoder();
      encodeDraw(counting, bind(counting, statsOrder, true), count)(countEncoder, null);
      device.queue.submit([countEncoder.finish()]);
      const stats = new Uint32Array(await lab.readBuffer(device, counter, 16));
      for (const [orderName, indices] of [
        ["front-to-back", frontToBack],
        ["random", shuffled],
      ]) {
        const order = device.createBuffer({
          size: count * 4,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        device.queue.writeBuffer(order, 0, indices);
        const [earlyTime] = await lab.time(device, 1, encodeDraw(early, bind(early, order, false), count));
        const [depthTime] = await lab.time(
          device,
          1,
          encodeDraw(fragDepth, bind(fragDepth, order, false), count),
        );
        const perFragmentNs = (depthTime.median * 1e6) / stats[0];
        const buckets = {};
        if (orderName === "front-to-back") {
          const group = bind(bucketed, order, false, true);
          for (const bucketCount of [4, 8, 16]) {
            const [time] = await lab.time(device, 1, encodeBuckets(group, count, bucketCount));
            buckets[bucketCount] = { ...time, ratio: time.median / earlyTime.median };
          }
        }
        const row = {
          scene: sceneName,
          boxes: count,
          order: orderName,
          earlyZ: earlyTime,
          fragDepth: depthTime,
          ratio: depthTime.median / earlyTime.median,
          buckets,
          rasterFragments: stats[0],
          rasterLayers: stats[0] / (W * H),
          frontFaceFraction: stats[1] / stats[0],
          hitFragments: stats[2],
          nsPerFragment: perFragmentNs,
          earlyZEquivalentLayers: (earlyTime.median * 1e6) / perFragmentNs / (W * H),
        };
        rows.push(row);
        lab.progress(
          `X1 ${sceneName} ${count} ${orderName}: early-Z ${earlyTime.median.toFixed(2)} ms, ` +
            `frag_depth ${depthTime.median.toFixed(2)} ms, ratio ${row.ratio.toFixed(2)}, ` +
            `raster layers ${row.rasterLayers.toFixed(2)}` +
            Object.entries(buckets)
              .map(([n, t]) => `, ${n} buckets ${t.median.toFixed(2)} ms (x${t.ratio.toFixed(2)})`)
              .join(""),
        );
        order.destroy();
      }
      statsOrder.destroy();
    }
  }
  device.destroy();
  return { resolution: [W, H], frameRes: FRAME_RES, criterionRatio: 2.5, rows };
};
