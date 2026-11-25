// In-page sky-unit audit for W6 R1 (imported after page.mjs install()).
// Evaluates the GI world-lighting environment (the exact WGSL and captured
// bindings the GI passes use) over a cosine-weighted upper hemisphere at a
// point, giving unoccluded E_up / pi, and reads the screen probe grid for
// probe sky visibility and probe irradiance along each probe normal.
import { giWorldEnvironmentWgsl, GI_WORLD_LIGHTING_BINDINGS as W } from "../../../engine/src/shaders/gi/gi_world_lighting.ts";
import { GI_WORLD_STORE_ABI as STORE } from "../../../engine/src/render/gi/GiWorldAbi.ts";
import { GI_SCREEN_ABI } from "../../../engine/src/shaders/gi/gi_screen.ts";
const RAYS = GI_SCREEN_ABI.raysPerProbe;

async function readBuffer(device, buffer, size = buffer.size) {
  const staging = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder();
  encoder.copyBufferToBuffer(buffer, 0, staging, 0, size);
  device.queue.submit([encoder.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const copy = staging.getMappedRange().slice(0);
  staging.unmap();
  staging.destroy();
  return copy;
}

const SAMPLES = 4096;

export function installSkyAudit() {
  const host = window.rendererDevTools;
  const renderer = host.inspectRenderer();
  const device = renderer.device;
  const owner = () => {
    for (const state of renderer.worldStates.values()) if (state?.gi) return state.gi;
    return null;
  };
  /** Unoccluded cosine-weighted mean environment radiance (= E/pi) for the
   * normal `n` at world point `p`, through the GI lighting capture group. */
  async function environment(p, n = [0, 1, 0]) {
    const lighting = owner()?.world?.lighting;
    if (!lighting) throw new Error("GI lighting owner not live");
    const variant = lighting.environmentVariant;
    const code = /* wgsl */ `
${giWorldEnvironmentWgsl(variant.physical, variant.clouds)}
@group(0) @binding(0) var<storage, read_write> audit_out: array<vec4f>;
@group(0) @binding(1) var<uniform> audit_in: array<vec4f, 2>;
@compute @workgroup_size(64)
fn audit(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= ${SAMPLES}u) { return; }
  let u = (f32(id.x) + 0.5) / ${SAMPLES}.0;
  let r = sqrt(u);
  let phi = f32(id.x) * 2.399963229728653;
  let n = normalize(audit_in[1].xyz);
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bt = vec3f(b, s + n.y * n.y * a, -n.y);
  let d = normalize(t * (r * cos(phi)) + bt * (r * sin(phi)) + n * sqrt(max(0.0, 1.0 - u)));
  audit_out[id.x] = vec4f(gi_environment(audit_in[0].xyz, d), d.y);
}`;
    const module = device.createShaderModule({ label: "W6 sky audit", code });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === "error");
    if (errors.length) throw new Error(errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join("\n"));
    const own = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } }
    ] });
    const empty = device.createBindGroupLayout({ entries: [] });
    const layouts = [own, empty, lighting.screenLayouts.capture];
    if (W.lighting.group !== 2) throw new Error(`capture group is ${W.lighting.group}, expected 2`);
    const pipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
      compute: { module, entryPoint: "audit" }
    });
    const out = device.createBuffer({ size: SAMPLES * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const input = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(input, 0, new Float32Array([...p, 0, ...n, 0]));
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: own, entries: [
      { binding: 0, resource: { buffer: out } }, { binding: 1, resource: { buffer: input } }] }));
    pass.setBindGroup(1, device.createBindGroup({ layout: empty, entries: [] }));
    pass.setBindGroup(2, lighting.captureBindGroup);
    pass.dispatchWorkgroups(SAMPLES / 64);
    pass.end();
    device.queue.submit([encoder.finish()]);
    const f = new Float32Array(await readBuffer(device, out));
    out.destroy();
    input.destroy();
    const mean = [0, 0, 0];
    for (let i = 0; i < SAMPLES; i++) for (let c = 0; c < 3; c++) mean[c] += f[i * 4 + c] / SAMPLES;
    return { point: p, normal: n, ePi: mean, luminance: 0.2126 * mean[0] + 0.7152 * mean[1] + 0.0722 * mean[2] };
  }
  /** Probe grid (raw region): count, sky visibility, E/pi along the probe normal. */
  async function probes() {
    const gi = owner();
    const screen = gi ? [...gi.views.values()][0]?.screen : null;
    if (!screen) throw new Error("GI screen owner not live");
    const { probeColumns, probeRows } = screen.capacity;
    // W8: two raw grids written in turn; the latest is screen.rawGridRegion.
    const f = new Float32Array(await readBuffer(device, screen.diagnosticResources.probes, 2 * probeColumns * probeRows * 176));
    const rawBase = screen.rawGridRegion * probeColumns * probeRows * 44;
    const rows = [];
    for (let k = 0; k < probeColumns * probeRows; k++) {
      const o = rawBase + k * 44;
      if (!(f[o + 39] > 0)) continue;
      const n = [f[o + 40], f[o + 41], f[o + 42]];
      const [x, y, z] = n;
      const basis = [0.282095, 0.488603 * y, 0.488603 * z, 0.488603 * x, 1.092548 * x * y, 1.092548 * y * z,
        0.315392 * (3 * z * z - 1), 1.092548 * x * z, 0.546274 * (x * x - y * y)];
      const e = [0, 0, 0];
      for (let i = 0; i < 9; i++) {
        const k2 = i === 0 ? 1 : i < 4 ? 2 / 3 : 0.25;
        for (let c = 0; c < 3; c++) e[c] += f[o + i * 4 + c] * basis[i] * k2;
      }
      rows.push({ n, position: [f[o + 36], f[o + 37], f[o + 38]], count: f[o + 3], visibility: f[o + 7],
        ePi: e.map((v) => Math.max(0, v)), luminance: Math.max(0, 0.2126 * e[0] + 0.7152 * e[1] + 0.0722 * e[2]) });
    }
    return rows;
  }

  /** CPU march through the GI store occupancy from each point along each
   * direction: first blocking cell (position, level) or "sky". */
  async function occlusion(points, directions, maxDistance = 120, pairs = null) {
    const store = owner()?.world?.world;
    if (!store) throw new Error("GI world not live");
    const capacity = store.capacity;
    const settings = capacity.settings;
    const D = settings.logicalBricksPerAxis;
    const bricks = new Uint32Array(await readBuffer(device, store.bricks, capacity.bricksBytes));
    const voxels = new Uint32Array(await readBuffer(device, store.voxels, capacity.voxelsBytes));
    const signed = new Int32Array(bricks.buffer);
    const wrap = (c) => ((c % D) + D) % D;
    const lookup = (level, key) => {
      const ring = level * D ** 3 + wrap(key[0]) + D * (wrap(key[1]) + D * wrap(key[2]));
      const at = capacity.lookupWordBase + ring * 4;
      if (signed[at] !== key[0] || signed[at + 1] !== key[1] || signed[at + 2] !== key[2]) return null;
      return bricks[at + 3];
    };
    const probe = (q) => {
      for (let level = 0; level < settings.levels; level++) {
        const h = settings.baseVoxelSize * 2 ** level, edge = 8 * h;
        const key = q.map((v) => Math.floor(v / edge));
        const status = lookup(level, key);
        if (status === null) continue;
        const kind = status & 255;
        if (kind === STORE.lookupStatus.empty) return { state: "empty", h, level };
        // GI world V4: a pending brick is answered one level coarser (empty on the last).
        if (kind === STORE.lookupStatus.pending) { if (level + 1 < settings.levels) continue; return { state: "empty", h, level }; }
        if (kind !== STORE.lookupStatus.surface) continue;
        const c = q.map((v, a) => Math.min(7, Math.max(0, Math.floor(v / h - key[a] * 8))));
        const cell = c[0] + 8 * c[1] + 64 * c[2];
        const slot = status >>> 8;
        const base = capacity.slotWordBase + slot * STORE.slotWords;
        const occ = bricks[base + STORE.slot.occupancy + (cell >> 5)];
        if (!((occ >>> (cell & 31)) & 1)) return { state: "empty", h, level };
        let rank = 0;
        for (let i = 0; i < (cell >> 5); i++) { let x = bricks[base + STORE.slot.occupancy + i]; while (x) { x &= x - 1; rank++; } }
        let x = (cell & 31) === 0 ? 0 : (occ & ((1 << (cell & 31)) - 1)) >>> 0;
        while (x) { x &= x - 1; rank++; }
        const chunk = bricks[base + STORE.slot.chunks + (rank >> 6)];
        const voxel = chunk * STORE.chunkVoxels + (rank & 63);
        const at = voxel * capacity.voxelWords;
        const coverage = (voxels[at + STORE.voxel.material] >>> 24) / 255;
        // GI world V4 stage 2: a planar voxel blocks only where the ray crosses its plane.
        const shape = voxels[at + STORE.voxel.shape];
        let plane = null;
        if (shape & STORE.shape.planar) {
          const word = voxels[at + STORE.voxel.normal];
          const px = ((word & 32767) / 32767) * 2 - 1, py = (((word >>> 15) & 32767) / 32767) * 2 - 1;
          let nrm = [px, py, 1 - Math.abs(px) - Math.abs(py)];
          if (nrm[2] < 0) nrm = [(1 - Math.abs(py)) * (px >= 0 ? 1 : -1), (1 - Math.abs(px)) * (py >= 0 ? 1 : -1), nrm[2]];
          const length = Math.hypot(...nrm);
          const centre = key.map((k, a) => (k * 8 + c[a] + 0.5) * h);
          plane = { normal: nrm.map((v) => v / length), centre, offset: (shape & 255) / 127.5 - 1 };
        }
        return { state: "blocked", h, level, coverage, voxel, plane };
      }
      return { state: "outside", h: settings.baseVoxelSize * 2 ** (settings.levels - 1), level: settings.levels };
    };
    const out = [];
    const list = pairs ?? points.flatMap((p) => directions.map((d) => [p, d]));
    for (const [p, d] of list) {
      {
        // Same blocking rule as gi_world_trace (V4 stage 2): planar voxels block where the
        // sampled path crosses their plane (sign change, or within the plane thickness on
        // entry); every candidate blocks with its coverage probability (hash per ray and
        // voxel, the CPU stepper's own random stream).
        let t = 0, result = { state: "sky", t: maxDistance };
        let previous = null;
        const ray = out.length;
        while (t < maxDistance) {
          const q = p.map((v, a) => v + d[a] * t);
          const r = probe(q);
          let candidate = false;
          if (r.state === "blocked") {
            if (!r.plane) {
              candidate = true;
            } else {
              const side = (r.plane.normal[0] * (q[0] - r.plane.centre[0]) + r.plane.normal[1] * (q[1] - r.plane.centre[1]) +
                r.plane.normal[2] * (q[2] - r.plane.centre[2])) / r.h - r.plane.offset;
              candidate = previous?.voxel === r.voxel ? Math.sign(side) !== Math.sign(previous.side) : Math.abs(side) <= 0.13;
              previous = { voxel: r.voxel, side };
            }
            if (candidate) {
              const hash = Math.imul((ray + 1) * 2654435761 ^ (r.voxel + 1) * 40503, 2246822519) >>> 0;
              candidate = r.coverage >= 0.999 || (hash / 4294967296) < r.coverage;
            }
          } else {
            previous = null;
          }
          if (candidate) { result = { state: "blocked", t: +t.toFixed(2), at: q.map((v) => +v.toFixed(2)), level: r.level, coverage: r.coverage }; break; }
          if (r.state === "outside") { result = { state: "outside", t: +t.toFixed(2), level: r.level }; break; }
          t += r.h * 0.25;
        }
        out.push({ p, d, ...result });
      }
    }
    return out;
  }

  /** Real-mesh vs voxel visibility from the current camera: the final depth
   * buffer (reverse-Z, 0 = sky) gives the rasterised mesh answer per pixel; the
   * same view rays are marched through the GI store occupancy. */
  async function meshCompare({ stride = 24, maxDistance = 60 } = {}) {
    const gi = owner();
    const view = gi ? [...gi.views.keys()][0] : null;
    if (!view) throw new Error("GI view not live");
    const inverse = Float32Array.from(view.gpu_camera_state.view_projection_matrix_inverse);
    const depth = renderer.texture_depth_current;
    const candidates = [depth, depth?.gpu_texture, depth?.texture, depth?.texture?.gpu_texture, depth?.resource];
    const texture = candidates.find((c) => c instanceof GPUTexture);
    if (!texture) throw new Error(`depth target unresolved: ${Object.keys(depth ?? {}).join(",")}`);
    if (!(texture.usage & GPUTextureUsage.COPY_SRC)) throw new Error(`depth target is not copyable (usage ${texture.usage}, ${texture.format})`);
    const bytesPerRow = Math.ceil((texture.width * 4) / 256) * 256;
    const buffer = device.createBuffer({ size: bytesPerRow * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture, aspect: "depth-only" }, { buffer, bytesPerRow }, [texture.width, texture.height]);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const z = new Float32Array(buffer.getMappedRange().slice(0));
    buffer.unmap();
    buffer.destroy();
    const row = bytesPerRow / 4;
    const unproject = (u, v, d) => {
      const x = u * 2 - 1, y = 1 - v * 2, m = inverse;
      const w = m[3] * x + m[7] * y + m[11] * d + m[15];
      return [0, 1, 2].map((i) => (m[i] * x + m[4 + i] * y + m[8 + i] * d + m[12 + i]) / w);
    };
    const rays = [];
    for (let py = stride / 2; py < texture.height; py += stride) {
      for (let px = stride / 2; px < texture.width; px += stride) {
        const u = (px + 0.5) / texture.width, v = (py + 0.5) / texture.height;
        const near = unproject(u, v, 1), far = unproject(u, v, 0.001);
        const dir = far.map((c, i) => c - near[i]);
        const l = Math.hypot(...dir);
        const d = z[Math.floor(py) * row + Math.floor(px)];
        const meshT = d > 0 ? Math.hypot(...unproject(u, v, d).map((c, i) => c - near[i])) : Infinity;
        rays.push({ origin: near, dir: dir.map((c) => c / l), meshT });
      }
    }
    // Group by origin is the camera; occlusion() takes points x dirs, so march per ray.
    const marched = await occlusion(null, null, maxDistance, rays.map((r) => [r.origin, r.dir]));
    const results = marched.map((o, i) => ({ ...o, meshT: rays[i].meshT, dir: rays[i].dir }));
    const meshSky = results.filter((r) => r.meshT === Infinity);
    const falseBlock = meshSky.filter((r) => r.state === "blocked");
    const meshHit = results.filter((r) => r.meshT !== Infinity && r.meshT < maxDistance);
    const early = meshHit.filter((r) => r.state === "blocked" && r.t < r.meshT - 1.0);
    const missed = meshHit.filter((r) => r.state !== "blocked");
    const histogram = (xs, key, bin) => {
      const h = {};
      for (const x of xs) { const k = key(x); if (k === undefined) continue; const b = Math.floor(k / bin) * bin; h[b] = (h[b] ?? 0) + 1; }
      return h;
    };
    return {
      count: results.length, meshSkyRays: meshSky.length,
      falseBlockFraction: meshSky.length ? falseBlock.length / meshSky.length : null,
      falseBlockByLevel: histogram(falseBlock, (r) => r.level, 1),
      falseBlockByHeight: histogram(falseBlock, (r) => r.at?.[1], 1),
      falseBlockByDistance: histogram(falseBlock, (r) => r.t, 2),
      meshHitRays: meshHit.length,
      earlyBlockFraction: meshHit.length ? early.length / meshHit.length : null,
      missedFraction: meshHit.length ? missed.length / meshHit.length : null,
      outside: results.filter((r) => r.state === "outside").length,
      falseBlockCoverage: histogram(falseBlock, (r) => r.coverage, 0.25),
      examples: falseBlock.filter((_, i) => i % Math.max(1, Math.floor(falseBlock.length / 16)) === 0).slice(0, 16)
        .map((r) => ({ t: r.t, level: r.level, at: r.at, coverage: r.coverage, dir: r.dir.map((x) => +x.toFixed(2)) })),
      rays: results.map((r) => [+r.dir[0].toFixed(4), +r.dir[1].toFixed(4), +r.dir[2].toFixed(4), r.meshT === Infinity ? 1 : 0,
        r.state === "blocked" ? 0 : 1, r.state === "blocked" ? +(r.coverage ?? 1).toFixed(2) : 0])
    };
  }

  /** Probes traced in the latest frame: GPU ray classes vs a CPU voxel march
   * from the same probe (uniform hemisphere, same measure as the GPU rays). */
  async function probeAudit({ maxProbes = 60, dirs = 64, minUp = 0.9 } = {}) {
    const gi = owner();
    const screen = gi ? [...gi.views.values()][0]?.screen : null;
    if (!screen) throw new Error("GI screen owner not live");
    const cap = screen.capacity;
    const P = cap.probeColumns * cap.probeRows;
    // W8: two raw grids written in turn; the latest is screen.rawGridRegion.
    const f = new Float32Array(await readBuffer(device, screen.diagnosticResources.probes, 2 * P * 176)).subarray(screen.rawGridRegion * P * 44);
    const rays = new Float32Array(await readBuffer(device, screen.diagnosticResources.rays));
    let latest = -1;
    for (let k = 0; k < P; k++) if (f[k * 44 + 39] > 0) latest = Math.max(latest, f[k * 44 + 43]);
    const phase = [latest & 1, (latest >> 1) & 1];
    // Drawn rays (direction, -weight) of the traced probes follow their per-ray results.
    const drawnOffset = screen.tracedRays;
    const h = owner().world.world.capacity.settings.baseVoxelSize;
    const picked = [];
    for (let k = 0; k < P && picked.length < 100000; k++) {
      const o = k * 44;
      if (!(f[o + 39] > 0) || f[o + 43] !== latest || f[o + 41] < minUp) continue;
      const tx = k % cap.probeColumns, ty = Math.floor(k / cap.probeColumns);
      // W7: interleave order and batches follow GiScreen (tracedSlot mirrors the shader).
      const slot = screen.tracedSlot(tx, ty, latest);
      if (slot < 0) continue;
      // Since W6 S4b the rays are importance sampled: rays[count + i].w holds -1/(36 pdf)
      // (1 for the uniform strata). Classes are summed with that weight so the fractions
      // keep the uniform hemisphere measure of the CPU march.
      const classes = {};
      for (let r = 0; r < RAYS; r++) {
        const c = Math.round(rays[(slot * RAYS + r) * 4 + 3]);
        const weight = c === 0 ? 1 : -rays[(drawnOffset + slot * RAYS + r) * 4 + 3];
        classes[c] = (classes[c] ?? 0) + (Number.isFinite(weight) && weight > 0 ? weight : 0);
      }
      picked.push({ position: [f[o + 36], f[o + 37], f[o + 38]], depth: f[o + 39], n: [f[o + 40], f[o + 41], f[o + 42]],
        accumulatedV: f[o + 7], classes });
    }
    const step = Math.max(1, Math.floor(picked.length / maxProbes));
    const sample = picked.filter((_, i) => i % step === 0).slice(0, maxProbes);
    // Uniform hemisphere directions about +Y (probes are up-facing within ~25 deg).
    const directions = [];
    for (let i = 0; i < dirs; i++) {
      const z = 1 - (i + 0.5) / dirs, r = Math.sqrt(1 - z * z), phi = i * 2.399963229728653;
      directions.push([r * Math.cos(phi), z, r * Math.sin(phi)]);
    }
    const origins = (p, lift) => p.position.map((c, a) => c + p.n[a] * lift);
    const pairs = [];
    for (const p of sample) for (const d of directions) pairs.push([origins(p, 0.01 + p.depth * 0.002), d]);
    for (const p of sample) for (const d of directions) pairs.push([origins(p, 1.5 * h), d]);
    const marched = await occlusion(null, null, 60, pairs);
    const sky = (r) => r.state !== "blocked";
    const half = sample.length * dirs;
    const total = { gpuSky: 0, screenHit: 0, worldHit: 0, n: 0, cpuNear: 0, cpuLift: 0, accumulatedV: 0, nearSelfHits: 0 };
    sample.forEach((p, i) => {
      const c = p.classes;
      const n = Object.entries(c).reduce((sum, [k, v]) => sum + (k === "0" ? 0 : v), 0);
      total.n += n;
      total.gpuSky += (c[5] ?? 0) + (c[6] ?? 0);
      total.screenHit += (c[1] ?? 0) + (c[2] ?? 0) + (c[3] ?? 0);
      total.worldHit += c[4] ?? 0;
      for (let d = 0; d < dirs; d++) {
        const near = marched[i * dirs + d], lift = marched[half + i * dirs + d];
        total.cpuNear += sky(near) ? 1 : 0;
        total.cpuLift += sky(lift) ? 1 : 0;
        if (!sky(near) && near.t < 2 * h) total.nearSelfHits++;
      }
      total.accumulatedV += p.accumulatedV;
    });
    const m = sample.length;
    return {
      latest, upProbesTraced: picked.length, sampled: m,
      gpuSkyFraction: total.gpuSky / total.n, gpuScreenHitFraction: total.screenHit / total.n, gpuWorldVoxelFraction: total.worldHit / total.n,
      cpuVoxelSkyNearOrigin: total.cpuNear / (m * dirs), cpuVoxelSkyLifted: total.cpuLift / (m * dirs),
      cpuSelfHitWithin2h: total.nearSelfHits / (m * dirs),
      accumulatedVMean: total.accumulatedV / m,
      examples: sample.slice(0, 6).map((p) => ({ p: p.position.map((x) => +x.toFixed(2)), n: p.n.map((x) => +x.toFixed(2)), classes: p.classes }))
    };
  }
  return { environment, probes, occlusion, meshCompare, probeAudit };
}
