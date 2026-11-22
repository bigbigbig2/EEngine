// In-page export for the Sponza GI reference (W6 experiment 1). Imported after
// page.mjs install(). Everything returned here is engine *input* (geometry
// samples, lighting the GI passes use, engine D at the samples), so the CPU
// reference can test transport only: occlusion, bounces and albedo.
import { giWorldEnvironmentWgsl, GI_WORLD_LIGHTING_BINDINGS as W } from "../../../engine/src/shaders/gi_world_lighting.ts";
import { GI_WORLD_STORE_ABI as STORE } from "../../../engine/src/render/gi/v3/GiV3Abi.ts";
import { GI_SCREEN_ABI } from "../../../engine/src/shaders/gi_screen.ts";
const RAYS = GI_SCREEN_ABI.raysPerProbe, AXIS = GI_SCREEN_ABI.raysPerAxis;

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

async function readTexture(device, texture, bytesPerTexel) {
  const bytesPerRow = Math.ceil((texture.width * bytesPerTexel) / 256) * 256;
  const buffer = device.createBuffer({ size: bytesPerRow * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder();
  const source = texture.format === "depth32float" ? { texture, aspect: "depth-only" } : { texture };
  encoder.copyTextureToBuffer(source, { buffer, bytesPerRow }, [texture.width, texture.height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const data = buffer.getMappedRange().slice(0);
  buffer.unmap();
  buffer.destroy();
  return { data, bytesPerRow, width: texture.width, height: texture.height };
}

function half(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  return e === 0 ? s * 2 ** -14 * (m / 1024) : e === 31 ? (m ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + m / 1024);
}

const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

export function installReference() {
  const host = window.rendererDevTools;
  const renderer = host.inspectRenderer();
  const device = renderer.device;
  const owner = () => {
    for (const state of renderer.worldStates.values()) if (state?.gi) return state.gi;
    return null;
  };

  /** Per material: linear base colour (factor x texture) and MASK coverage at
   * 64x64, averaged in linear space from a 256x256 resample. */
  async function materials(gltfUrl, size = 64) {
    const base = gltfUrl.slice(0, gltfUrl.lastIndexOf("/") + 1);
    let gltf, bin = null;
    if (gltfUrl.toLowerCase().endsWith(".glb")) {
      const buffer = await (await fetch(gltfUrl)).arrayBuffer();
      const view = new DataView(buffer);
      const jsonLength = view.getUint32(12, true);
      gltf = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLength)));
      const binStart = 20 + jsonLength;
      if (binStart + 8 <= buffer.byteLength) bin = new Uint8Array(buffer, binStart + 8, view.getUint32(binStart, true));
    } else {
      gltf = await (await fetch(gltfUrl)).json();
    }
    const imageBlob = async (image) => {
      if (image.bufferView !== undefined) {
        const v = gltf.bufferViews[image.bufferView];
        return new Blob([bin.slice(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength)], { type: image.mimeType });
      }
      return (await fetch(base + image.uri)).blob();
    };
    const out = [];
    for (const material of gltf.materials) {
      const pbr = material.pbrMetallicRoughness ?? {};
      const factor = pbr.baseColorFactor ?? [1, 1, 1, 1];
      const entry = { name: material.name ?? null, factor, alphaMode: material.alphaMode ?? "OPAQUE",
        cutoff: material.alphaCutoff ?? 0.5, size, texture: null };
      const index = pbr.baseColorTexture?.index;
      if (index !== undefined) {
        const texture0 = gltf.textures[index];
        const source = texture0.source ?? texture0.extensions?.EXT_texture_webp?.source;
        const bitmap = await createImageBitmap(await imageBlob(gltf.images[source]));
        const big = size * 4;
        const canvas = new OffscreenCanvas(big, big);
        const context = canvas.getContext("2d", { willReadFrequently: true });
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = "high";
        context.drawImage(bitmap, 0, 0, big, big);
        const pixels = context.getImageData(0, 0, big, big).data;
        const texture = new Array(size * size * 4);
        for (let y = 0; y < size; y++) {
          for (let x = 0; x < size; x++) {
            let r = 0, g = 0, b = 0, covered = 0;
            for (let dy = 0; dy < 4; dy++) {
              for (let dx = 0; dx < 4; dx++) {
                const k = ((y * 4 + dy) * big + x * 4 + dx) * 4;
                r += srgbToLinear(pixels[k] / 255);
                g += srgbToLinear(pixels[k + 1] / 255);
                b += srgbToLinear(pixels[k + 2] / 255);
                covered += pixels[k + 3] / 255 >= entry.cutoff ? 1 : 0;
              }
            }
            const o = (y * size + x) * 4;
            texture[o] = +(r / 16).toFixed(4);
            texture[o + 1] = +(g / 16).toFixed(4);
            texture[o + 2] = +(b / 16).toFixed(4);
            texture[o + 3] = entry.alphaMode === "MASK" ? covered / 16 : 1;
          }
        }
        entry.texture = texture;
        bitmap.close?.();
      }
      out.push(entry);
    }
    return out;
  }

  /** GI environment radiance (the exact WGSL and captured bindings of the GI
   * passes) on an equal-area grid (cos theta uniform), plus the sun irradiance
   * at normal incidence at `point` (atmosphere transmittance applied). */
  async function lighting(point, thetaBins = 32, phiBins = 64) {
    const gi = owner();
    const lightingOwner = gi?.world?.lighting;
    if (!lightingOwner) throw new Error("GI lighting owner not live");
    const variant = lightingOwner.environmentVariant;
    if (!variant.physical) throw new Error("expected the physical environment");
    if (W.lighting.group !== 2) throw new Error(`capture group is ${W.lighting.group}, expected 2`);
    const count = thetaBins * phiBins;
    const code = /* wgsl */ `
${giWorldEnvironmentWgsl(variant.physical, variant.clouds)}
@group(0) @binding(0) var<storage, read_write> out_radiance: array<vec4f>;
@group(0) @binding(1) var<uniform> audit_in: vec4f;
@compute @workgroup_size(64)
fn sky(@builtin(global_invocation_id) id: vec3u) {
  if (id.x > ${count}u) { return; }
  if (id.x == ${count}u) {
    out_radiance[id.x] = vec4f(atmosphere_sun_irradiance(audit_in.xyz, atmosphere, transmittance, atmosphere_sampler), 0.0);
    return;
  }
  let t = id.x / ${phiBins}u;
  let p = id.x % ${phiBins}u;
  let z = 1.0 - 2.0 * (f32(t) + 0.5) / ${thetaBins}.0;
  let phi = 6.283185307179586 * (f32(p) + 0.5) / ${phiBins}.0;
  let r = sqrt(max(0.0, 1.0 - z * z));
  // +y up: z here is the vertical cosine.
  let d = vec3f(r * cos(phi), z, r * sin(phi));
  out_radiance[id.x] = vec4f(gi_environment(audit_in.xyz, d), 0.0);
}`;
    const module = device.createShaderModule({ label: "W6 reference lighting", code });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === "error");
    if (errors.length) throw new Error(errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join("\n"));
    const own = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } }
    ] });
    const empty = device.createBindGroupLayout({ entries: [] });
    const pipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [own, empty, lightingOwner.screenLayouts.capture] }),
      compute: { module, entryPoint: "sky" }
    });
    const output = device.createBuffer({ size: (count + 1) * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const input = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(input, 0, new Float32Array([...point, 0]));
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: own, entries: [
      { binding: 0, resource: { buffer: output } }, { binding: 1, resource: { buffer: input } }] }));
    pass.setBindGroup(1, device.createBindGroup({ layout: empty, entries: [] }));
    pass.setBindGroup(2, lightingOwner.captureBindGroup);
    pass.dispatchWorkgroups(Math.ceil((count + 1) / 64));
    pass.end();
    device.queue.submit([encoder.finish()]);
    const f = new Float32Array(await readBuffer(device, output));
    output.destroy();
    input.destroy();
    const sky = [];
    for (let i = 0; i < count; i++) sky.push(+f[i * 4].toPrecision(6), +f[i * 4 + 1].toPrecision(6), +f[i * 4 + 2].toPrecision(6));
    const scene = [...renderer.worldStates.keys()][0];
    const sd = scene.physical_environment.sunDirectionWorld;
    const sl = Math.hypot(sd[0], sd[1], sd[2]);
    return { thetaBins, phiBins, sky, sunIrradiance: [f[count * 4], f[count * 4 + 1], f[count * 4 + 2]],
      sunDirection: [sd[0] / sl, sd[1] / sl, sd[2] / sl], skyLuminanceScale: scene.physical_environment.skyLuminanceScale };
  }

  function view() {
    const gi = owner();
    const v = gi ? [...gi.views.keys()][0] : null;
    if (!v) throw new Error("GI view not live");
    return v;
  }

  /** Sample pixels of the current frame: world position, geometric normal
   * (from depth, like gi_surface), camera position, and engine D at the texel. */
  async function samples({ stride = 48, pixels = null } = {}) {
    const gi = owner();
    const screen = gi ? [...gi.views.values()][0]?.screen : null;
    if (!screen) throw new Error("GI screen not live");
    const inverse = Float32Array.from(view().gpu_camera_state.view_projection_matrix_inverse);
    const depthOwner = renderer.texture_depth_current;
    const depthTexture = [depthOwner, depthOwner?.gpu_texture, depthOwner?.texture, depthOwner?.texture?.gpu_texture]
      .find((c) => c instanceof GPUTexture);
    if (!depthTexture) throw new Error("depth target unresolved");
    const depth = await readTexture(device, depthTexture, 4);
    const z = new Float32Array(depth.data);
    const zRow = depth.bytesPerRow / 4;
    const W = depth.width, H = depth.height;
    const dTex = await readTexture(device, screen.diffuse, 8);
    const halves = new Uint16Array(dTex.data);
    const dRow = dTex.bytesPerRow / 2;
    const shift = screen.capacity.outputShift;
    const unproject = (u, v, d) => {
      const x = u * 2 - 1, y = 1 - v * 2, m = inverse;
      const w = m[3] * x + m[7] * y + m[11] * d + m[15];
      return [0, 1, 2].map((i) => (m[i] * x + m[4 + i] * y + m[8 + i] * d + m[12 + i]) / w);
    };
    const at = (px, py) => {
      const cx = Math.min(W - 1, Math.max(0, px)), cy = Math.min(H - 1, Math.max(0, py));
      const d = z[cy * zRow + cx];
      return d > 0 ? unproject((cx + 0.5) / W, (cy + 0.5) / H, d) : null;
    };
    const camera = unproject(0.5, 0.5, 1);
    const forward = (() => {
      const far = unproject(0.5, 0.5, 0.001);
      const v = far.map((c, i) => c - camera[i]);
      const l = Math.hypot(...v);
      return v.map((c) => c / l);
    })();
    const linear = (p) => p.reduce((s, c, i) => s + (c - camera[i]) * forward[i], 0);
    const list = pixels ?? [];
    if (!pixels) for (let py = stride / 2; py < H; py += stride) for (let px = stride / 2; px < W; px += stride) list.push([Math.floor(px), Math.floor(py)]);
    const out = [];
    for (const [px, py] of list) {
      const center = at(px, py);
      if (!center) { out.push({ px, py, valid: false }); continue; }
      const depthC = linear(center);
      const axes = [];
      for (const [ax, ay] of [[1, 0], [0, 1]]) {
        const a = at(px + ax, py + ay), b = at(px - ax, py - ay);
        const sa = a ? Math.abs(linear(a) - depthC) : Infinity, sb = b ? Math.abs(linear(b) - depthC) : Infinity;
        axes.push(sa <= sb ? (a ? a.map((c, i) => c - center[i]) : [0, 0, 0]) : (b ? center.map((c, i) => c - b[i]) : [0, 0, 0]));
      }
      const [u, v] = [axes[1], axes[0]];
      let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const toward = camera.map((c, i) => c - center[i]);
      let l = Math.hypot(...n);
      if (!(l > 1e-12)) { n = toward; l = Math.hypot(...n); }
      n = n.map((c) => c / l);
      if (n[0] * toward[0] + n[1] * toward[1] + n[2] * toward[2] < 0) n = n.map((c) => -c);
      const tx = Math.min(dTex.width - 1, px >> shift), ty = Math.min(dTex.height - 1, py >> shift);
      const k = ty * dRow + tx * 4;
      const D = [half(halves[k]), half(halves[k + 1]), half(halves[k + 2])];
      const dA = half(halves[k + 3]);
      out.push({ px, py, valid: true, p: center.map((c) => +c.toFixed(4)), n: n.map((c) => +c.toFixed(4)),
        D: D.map((c) => +c.toPrecision(5)), dSupported: dA > 0 });
    }
    return { camera, width: W, height: H, samples: out };
  }


  // ---- leak audit: which rays carry sky into a region that cannot see it ----
  const u32 = (x) => x >>> 0;
  const pcg = (v) => {
    const state = u32(Math.imul(u32(v), 747796405) + 2891336453);
    const word = u32(Math.imul(u32((state >>> ((state >>> 28) + 4)) ^ state), 277803737));
    return u32((word >>> 22) ^ word);
  };
  const hashUnit = (v) => (pcg(v) >>> 8) / 16777216;
  const probeDirection = (tx, ty, ray, n, serial) => {
    const cx = ray % AXIS, cy = Math.floor(ray / AXIS);
    const seed = u32(Math.imul(tx, 2957) + Math.imul(ty, 6113));
    const index = (serial >>> 2) & 0xffff;
    const fract = (x) => x - Math.floor(x);
    const ox = fract(hashUnit(seed) + index * 0.7548776662466927), oy = fract(hashUnit(u32(seed + 1)) + index * 0.5698402909980532);
    const ux = (cx + ox) / AXIS, uy = (cy + oy) / AXIS;
    const z = 1 - ux, r = Math.sqrt(Math.max(0, 1 - z * z));
    const lx = r * Math.cos(2 * Math.PI * uy), ly = r * Math.sin(2 * Math.PI * uy), lz = z;
    const s = n[2] >= 0 ? 1 : -1, a = -1 / (s + n[2]), b = n[0] * n[1] * a;
    const c0 = [1 + s * n[0] * n[0] * a, s * b, -s * n[0]], c1 = [b, s + n[1] * n[1] * a, -n[1]];
    return [0, 1, 2].map((i) => c0[i] * lx + c1[i] * ly + n[i] * lz);
  };
  const lum3 = (x, y, z) => 0.2126 * x + 0.7152 * y + 0.0722 * z;
  const CLASS = { 1: "screenVoxel", 2: "screenSampled", 3: "screenBlack", 4: "worldVoxel", 5: "environmentMiss", 6: "environmentUnknown", 7: "worldUnknown", 8: "worldCoarse" };

  /** Probes traced last frame whose normal passes `normalTest` and whose
   * position is inside `box`: per ray class count, energy and, for environment
   * rays, how many point downward (a downward ray cannot reach the sky). */
  async function probeLeak({ box, minDownNormal = 0.9 }) {
    const gi = owner();
    const screen = gi ? [...gi.views.values()][0]?.screen : null;
    const cap = screen.capacity;
    const P = cap.probeColumns * cap.probeRows;
    // W8: two raw grids written in turn; the latest is screen.rawGridRegion.
    const f = new Float32Array(await readBuffer(device, screen.diagnosticResources.probes, 2 * P * 176)).subarray(screen.rawGridRegion * P * 44);
    const rays = new Float32Array(await readBuffer(device, screen.diagnosticResources.rays));
    let latest = -1;
    for (let k = 0; k < P; k++) if (f[k * 44 + 39] > 0) latest = Math.max(latest, f[k * 44 + 43]);
    const phase = [latest & 1, (latest >> 1) & 1];
    const inside = (p) => p.every((c, i) => c >= box[0][i] && c <= box[1][i]);
    const groups = { down: { probes: 0, rays: 0, classes: {} }, any: { probes: 0, rays: 0, classes: {} } };
    for (let k = 0; k < P; k++) {
      const o = k * 44;
      if (!(f[o + 39] > 0) || f[o + 43] !== latest) continue;
      const tx = k % cap.probeColumns, ty = Math.floor(k / cap.probeColumns);
      // W7: interleave order and batches follow GiScreen (tracedSlot mirrors the shader).
      const slot = screen.tracedSlot(tx, ty, latest);
      if (slot < 0) continue;
      const p = [f[o + 36], f[o + 37], f[o + 38]], n = [f[o + 40], f[o + 41], f[o + 42]];
      if (!inside(p)) continue;
      const keys = ["any", ...(n[1] < -minDownNormal ? ["down"] : [])];
      for (const key of keys) groups[key].probes++;
      for (let r = 0; r < RAYS; r++) {
        const i = (slot * RAYS + r) * 4;
        const c = Math.round(rays[i + 3]);
        if (c <= 0) continue;
        const e = lum3(rays[i], rays[i + 1], rays[i + 2]);
        const d = probeDirection(tx, ty, r, n, latest);
        for (const key of keys) {
          const g = groups[key];
          g.rays++;
          const entry = (g.classes[CLASS[c] ?? c] ??= { count: 0, energy: 0, downward: 0, downwardEnergy: 0 });
          entry.count++;
          entry.energy += e;
          if (d[1] < -0.05) { entry.downward++; entry.downwardEnergy += e; }
        }
      }
    }
    for (const g of Object.values(groups)) {
      const total = Object.values(g.classes).reduce((s, x) => s + x.energy, 0);
      for (const x of Object.values(g.classes)) {
        x.fraction = +(x.count / Math.max(1, g.rays)).toFixed(4);
        x.energyShare = +(x.energy / Math.max(1e-12, total)).toFixed(4);
        x.meanRadiance = +(x.energy / Math.max(1, x.count)).toPrecision(4);
        delete x.energy;
        x.downwardEnergy = +x.downwardEnergy.toPrecision(4);
      }
      g.meanRayRadiance = +(total / Math.max(1, g.rays)).toPrecision(4);
    }
    return { latest, ...groups };
  }

  /** World gather of this frame, restricted to scheduled voxels inside `box`:
   * ray status counts, energy, and miss/unknown rays pointing downward. */
  async function gatherLeak({ box }) {
    const world = owner()?.world;
    const lightingOwner = world?.lighting;
    const store = world?.world;
    const cap = store.capacity;
    const faces = cap.profile.faces, raysPer = cap.profile.gatherRays, stride = 1 + faces + raysPer * 2;
    const work = new Uint32Array(await readBuffer(device, lightingOwner.work));
    const wf = new Float32Array(work.buffer);
    const bricks = new Uint32Array(await readBuffer(device, store.bricks, cap.bricksBytes));
    const signed = new Int32Array(bricks.buffer);
    const T = STORE.traceStatus;
    const names = { [T.hit]: "hit", [T.miss]: "miss", [T.unknown]: "unknown" };
    const out = { voxels: 0, rays: 0, status: {}, incidentMean: 0 };
    const items = Math.floor(work.length / (stride * 4));
    let incident = 0;
    for (let i = 0; i < items; i++) {
      const b = i * stride * 4;
      if (!work[b + 3]) continue;
      const sb = cap.slotWordBase + work[b + 1] * STORE.slotWords;
      const level = bricks[sb + 3], h = cap.settings.baseVoxelSize * 2 ** level, cell = work[b + 2];
      const p = [0, 1, 2].map((a) => (signed[sb + a] * 8 + [cell & 7, (cell >> 3) & 7, cell >> 6][a] + 0.5) * h);
      if (!p.every((c, a) => c >= box[0][a] && c <= box[1][a])) continue;
      out.voxels++;
      for (let r = 0; r < raysPer; r++) {
        const o = b + (1 + faces + r * 2) * 4;
        const name = names[work[o + 3]] ?? "other";
        const e = lum3(wf[o], wf[o + 1], wf[o + 2]);
        const dy = wf[o + 5];
        const s = (out.status[name] ??= { count: 0, energy: 0, downward: 0, downwardEnergy: 0, level: {} });
        s.count++; s.energy += e;
        s.level[level] = (s.level[level] ?? 0) + 1;
        if (dy < -0.05) { s.downward++; s.downwardEnergy += e; }
        out.rays++;
      }
      for (let s = 0; s < faces; s++) { const o = b + (1 + s) * 4; incident += lum3(wf[o], wf[o + 1], wf[o + 2]); }
    }
    const total = Object.values(out.status).reduce((s, x) => s + x.energy, 0);
    for (const x of Object.values(out.status)) {
      x.fraction = +(x.count / Math.max(1, out.rays)).toFixed(4);
      x.energyShare = +(x.energy / Math.max(1e-12, total)).toFixed(4);
      x.meanRadiance = +(x.energy / Math.max(1, x.count)).toPrecision(4);
      x.downwardEnergyShare = +(x.downwardEnergy / Math.max(1e-12, total)).toFixed(4);
      delete x.energy; delete x.downwardEnergy;
    }
    out.meanGather = +(total / Math.max(1, out.rays)).toPrecision(4);
    out.directMean = +(incident / Math.max(1, out.voxels)).toPrecision(4);
    return out;
  }

  return { materials, lighting, samples, probeLeak, gatherLeak };
}
