// In-page probe for the GI visual lab. Imported by run.mjs into a running example
// (performanceCapture=1 exposes window.rendererDevTools). It takes over frame
// submission so every frame is stepped explicitly, and reads back the production
// GI products (D, screen rays, world directory) without changing them.
import { GI_WORLD_STORE_ABI as STORE } from "../../../engine/src/render/gi/GiWorldAbi.ts";
import { GI_SCREEN_RAY_CLASS } from "../../../engine/src/shaders/gi/gi_screen.ts";

const RAY_NAMES = Object.fromEntries(Object.entries(GI_SCREEN_RAY_CLASS).map(([k, v]) => [v, k]));
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function decodeHalf(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  return e === 0 ? s * 2 ** -14 * (m / 1024) : e === 31 ? (m ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + m / 1024);
}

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

async function readD(device, texture) {
  const bytesPerRow = Math.ceil((texture.width * 8) / 256) * 256;
  const buffer = device.createBuffer({ size: bytesPerRow * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [texture.width, texture.height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const halves = new Uint16Array(buffer.getMappedRange().slice(0));
  buffer.unmap();
  buffer.destroy();
  const rowHalves = bytesPerRow / 2, n = texture.width * texture.height;
  const color = new Float32Array(n * 3), depth = new Float32Array(n);
  for (let y = 0; y < texture.height; y++) {
    for (let x = 0; x < texture.width; x++) {
      const at = y * rowHalves + x * 4, k = y * texture.width + x;
      depth[k] = decodeHalf(halves[at + 3]);
      for (let c = 0; c < 3; c++) color[k * 3 + c] = decodeHalf(halves[at + c]);
    }
  }
  return { width: texture.width, height: texture.height, color, depth };
}

// Cross-generation seed check (B1 gi_seed_world). JS twin of the world-stable level origin; the
// placement test below is independent of it (a copied placement must sit within the 0.45-spacing
// relocation bound of its new lattice point, so a wrong shift shows up as >= 1 spacing).
const SEED_GRID = 8;
const SEED_LEVELS = 4;
const SEED_BINS = 36;
const F32_ONE_BITS = 0x3f800000;

function seedLevelOrigin(level, lattice) {
  if (level === 0) {
    return [lattice[0], lattice[1], lattice[2]];
  }
  const spacing = lattice[3] * 2 ** level;
  return [0, 1, 2].map((axis) =>
    (Math.floor((lattice[axis] + (SEED_GRID - 1) * 0.5 * lattice[3]) / spacing) - (SEED_GRID / 2 - 1)) * spacing);
}

// Per level, compares the first snapshot of a seeded epoch with the previous epoch's snapshot:
// every inheritable probe (integer shift inside the old grid) must carry the old bins bit-exactly
// (D as is, moments as (xyz, 1)) and the old placement; every other probe must be empty. Probes
// already traced by the new epoch are skipped.
function seedCompare(previous, next) {
  const perLevel = SEED_GRID ** 3;
  const view = (words) => new Float32Array(words.buffer);
  const [pf, pm, nf, nm] = [previous.field, previous.moments, next.field, next.moments].map(view);
  const levels = [];
  for (let level = 0; level < SEED_LEVELS; level++) {
    const spacing = next.lattice[3] * 2 ** level;
    const a = seedLevelOrigin(level, next.lattice);
    const b = seedLevelOrigin(level, previous.lattice);
    const shift = [0, 1, 2].map((axis) => (a[axis] - b[axis]) / spacing);
    const stats = { shift: shift.map((v) => +v.toFixed(4)), probes: perLevel, traced: 0, inheritable: 0,
      previousSupported: 0, seededSupported: 0, edge: 0, binMismatch: 0, placementMismatch: 0,
      edgeNonZero: 0, placed: 0, placementOutOfBound: 0 };
    for (let local = 0; local < perLevel; local++) {
      const probe = level * perLevel + local;
      const oldSupport = (index) => {
        for (let bin = 0; bin < SEED_BINS; bin++) {
          if (pf[(index * SEED_BINS + bin) * 4 + 3] >= 0.5) return true;
        }
        return false;
      };
      if (oldSupport(probe)) stats.previousSupported++;
      if (probe < next.traced) { stats.traced++; continue; }
      const coord = [local % SEED_GRID, Math.floor(local / SEED_GRID) % SEED_GRID, Math.floor(local / SEED_GRID ** 2)];
      const source = coord.map((value, axis) => value + Math.round(shift[axis]));
      const inheritable = source.every((value) => value >= 0 && value < SEED_GRID);
      if (!inheritable) {
        stats.edge++;
        let nonZero = false;
        for (let k = probe * SEED_BINS * 4; k < (probe + 1) * SEED_BINS * 4; k++) {
          if (next.field[k] !== 0 || next.moments[k] !== 0) { nonZero = true; break; }
        }
        for (let k = probe * 4; k < probe * 4 + 4; k++) {
          if (next.placement[k] !== 0) nonZero = true;
        }
        if (nonZero) stats.edgeNonZero++;
        continue;
      }
      stats.inheritable++;
      const src = level * perLevel + (source[2] * SEED_GRID + source[1]) * SEED_GRID + source[0];
      if (oldSupport(src)) stats.seededSupported++;
      let mismatch = false;
      for (let bin = 0; bin < SEED_BINS && !mismatch; bin++) {
        const o = (src * SEED_BINS + bin) * 4;
        const n = (probe * SEED_BINS + bin) * 4;
        const seeded = pf[o + 3] > 0 || pm[o + 2] > 0;
        for (let c = 0; c < 4; c++) {
          const value = seeded ? previous.field[o + c] : 0;
          const moment = seeded ? (c === 3 ? F32_ONE_BITS : previous.moments[o + c]) : 0;
          if (next.field[n + c] !== value || next.moments[n + c] !== moment) { mismatch = true; }
        }
      }
      if (mismatch) stats.binMismatch++;
      const np = next.placement.subarray(probe * 4, probe * 4 + 4);
      const op = previous.placement.subarray(src * 4, src * 4 + 4);
      if (np.some((value, c) => value !== op[c])) stats.placementMismatch++;
      // Raw words above (bit-exact copy); floats for the relocation bound.
      const placed = new Float32Array(next.placement.buffer, probe * 16, 4);
      if (placed[3] === 1) {
        stats.placed++;
        const point = [0, 1, 2].map((axis) => a[axis] + coord[axis] * spacing);
        if ([0, 1, 2].some((axis) => Math.abs(placed[axis] - point[axis]) > 0.45 * spacing + 1e-4)) stats.placementOutOfBound++;
      }
    }
    levels.push(stats);
  }
  return { previousEpoch: previous.epoch, epoch: next.epoch, generations: [previous.generation, next.generation],
    traced: next.traced, lattices: { previous: previous.lattice, next: next.lattice }, levels };
}

function dStats(d) {
  let supported = 0;
  const sum = [0, 0, 0];
  const values = [];
  for (let k = 0; k < d.depth.length; k++) {
    if (!(d.depth[k] > 0)) continue;
    supported++;
    for (let c = 0; c < 3; c++) sum[c] += d.color[k * 3 + c];
    if ((k & 7) === 0) values.push(lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]));
  }
  values.sort((a, b) => a - b);
  const mean = sum.map((v) => v / Math.max(1, supported));
  return {
    supportedFraction: supported / d.depth.length,
    meanRgb: mean,
    meanLuminance: lum(...mean),
    redOverBlue: mean[0] / Math.max(1e-12, mean[2]),
    greenOverBlue: mean[1] / Math.max(1e-12, mean[2]),
    p50: values[Math.floor(values.length * 0.5)] ?? null,
    p99: values[Math.floor(values.length * 0.99)] ?? null
  };
}

async function dPng(d, scale) {
  const canvas = new OffscreenCanvas(d.width, d.height);
  const context = canvas.getContext("2d");
  const image = context.createImageData(d.width, d.height);
  const encode = (v) => {
    const x = Math.max(0, v * scale), t = x / (1 + x);
    return Math.round(Math.min(1, t <= 0.0031308 ? 12.92 * t : 1.055 * t ** (1 / 2.4) - 0.055) * 255);
  };
  for (let k = 0; k < d.depth.length; k++) {
    image.data.set(d.depth[k] > 0
      ? [encode(d.color[k * 3]), encode(d.color[k * 3 + 1]), encode(d.color[k * 3 + 2]), 255]
      : [255, 0, 255, 255], k * 4);
  }
  context.putImageData(image, 0, 0);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function install() {
  const host = window.rendererDevTools;
  if (!host) throw new Error("rendererDevTools missing: open the example with ?performanceCapture=1");
  const renderer = host.inspectRenderer();
  const original = renderer.render;
  let last = null;
  let manual = false;
  renderer.render = function (...args) {
    last = args;
    if (manual) return undefined;
    return original.apply(this, args);
  };
  const scene = () => last[0];
  const gi = () => renderer.worldStates.get(scene())?.gi ?? null;
  // B1 owner: each View holds a `gather` (half-resolution D, a = view depth). The retired
  // screen-probe owner held `screen`; ray/world internals below only exist on that one.
  const screen = () => {
    const owner = gi();
    const view = owner ? [...owner.views.values()][0] : null;
    return view?.gather ?? view?.screen ?? null;
  };
  let previous = null;
  let accumulator = null;
  /** D support over pixels that have geometry (reverse-Z depth > 0), or null
   * when the depth target cannot be copied. */
  const geometrySupport = async (d) => {
    try {
      const depth = renderer.texture_depth_current;
      const texture = depth?.texture ?? depth;
      if (!texture || !(texture.usage & GPUTextureUsage.COPY_SRC) || texture.format !== "depth32float") return null;
      const bytesPerRow = Math.ceil((texture.width * 4) / 256) * 256;
      const buffer = renderer.device.createBuffer({ size: bytesPerRow * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const encoder = renderer.device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture, aspect: "depth-only" }, { buffer, bytesPerRow }, [texture.width, texture.height]);
      renderer.device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const z = new Float32Array(buffer.getMappedRange().slice(0));
      buffer.unmap();
      buffer.destroy();
      const sx = texture.width / d.width, sy = texture.height / d.height, row = bytesPerRow / 4;
      let geometry = 0, supported = 0;
      for (let y = 0; y < d.height; y++) {
        for (let x = 0; x < d.width; x++) {
          if (!(z[Math.floor(y * sy) * row + Math.floor(x * sx)] > 0)) continue;
          geometry++;
          if (d.depth[y * d.width + x] > 0) supported++;
        }
      }
      return geometry ? supported / geometry : null;
    } catch {
      return null;
    }
  };

  const api = {
    async takeOver() {
      for (let i = 0; i < 400 && !last; i++) await sleep(5);
      if (!last) throw new Error("example never called renderer.render");
      manual = true;
      return { frame: renderer.frame_count };
    },
    async step(count = 1) {
      for (let n = 0; n < count; n++) {
        const before = renderer.frame_count;
        for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
          if (renderer.deviceLost) throw new Error("device lost");
          original.apply(renderer, [last[0], last[1], 1 / 60]);
          if (renderer.frame_count === before) await sleep(2);
        }
        if (renderer.frame_count === before) throw new Error("frame was never submitted");
        await renderer.device.queue.onSubmittedWorkDone();
      }
      return renderer.frame_count;
    },
    /** One example frame at the caller's pace (closure walk): true when the
     * renderer produced a frame (false while two frames are still in flight). */
    renderOnce(delta = 1 / 60) {
      if (!last) throw new Error("example never called renderer.render");
      const before = renderer.frame_count;
      original.apply(renderer, [last[0], last[1], delta]);
      if (renderer.deviceLost) throw new Error("device lost");
      return renderer.frame_count > before;
    },
    async present() {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    },
    pose(position, target, cut = true) {
      host.setCamera(position, target, cut);
    },
    setGi(enabled) {
      renderer.setGlobalIlluminationSettings({ enabled });
    },
    giEvidence() {
      return renderer.globalIlluminationEvidence(scene());
    },
    lighting() {
      const s = scene().physical_environment.snapshot();
      return { skyLuminanceScale: s.skyLuminanceScale, solarEnabled: s.solarEnabled, source: s.source };
    },
    setLighting({ sky, solar }) {
      const env = scene().physical_environment;
      if (sky !== undefined) env.setSkyLuminanceScale(sky);
      if (solar !== undefined) env.setSolarEnabled(solar);
    },
    /** Physical lighting contribution diagnostic: all | diffuse-only | specular-only | direct-only ... */
    diagnostic(mode) {
      scene().physical_environment.setLightingDiagnostic(mode, scene().physical_environment.aerialPerspectiveEnabled ?? true);
    },
    debugView(name) {
      renderer.render_debug_view = name;
    },
    async world() {
      // P2-3: the voxel store is gone; the SDF clipmap reports its composition backlog
      // (dirty rows) and the atlas residency through GI evidence. `lookup` keeps the
      // closure's shape: pending = uncomposed clipmap rows, surface = resident bricks.
      const evidence = api.giEvidence();
      // B1 world field: complete once every probe of the current epoch was traced once.
      if (evidence?.worldReady && evidence.epochCycles !== undefined) {
        return evidence.epochCycles >= 1 ? { lookup: { pending: 0, surface: 1 }, field: evidence } : { lookup: { pending: 1, surface: 1 }, field: evidence };
      }
      if (!evidence?.worldReady || evidence.buildBacklog === null) return null;
      const sdf = evidence.sdf ?? null;
      return { lookup: { pending: evidence.buildBacklog, surface: Math.max(1, sdf?.residentBricks ?? sdf?.bricks ?? 1) }, sdf, prepare: evidence.prepare ?? null };
    },
    /** GI world V4: per-level composition of the world (lookup states) and of the
     * persistent residency rows (pending / empty / sources), against the physical
     * brick capacity, plus the last delayed residency status. */
    async worldAudit() {
      const world = gi()?.world;
      const store = world?.world;
      if (!store) return null;
      const capacity = store.capacity;
      const levels = world.settings?.levels ?? 5;
      const dimension = Math.round(Math.cbrt(capacity.ringCount / levels));
      const cube = dimension ** 3;
      const words = new Uint32Array(await readBuffer(renderer.device, store.bricks, capacity.bricksBytes));
      const names = Object.fromEntries(Object.entries(STORE.lookupStatus).map(([k, v]) => [v, k]));
      const perLevel = Array.from({ length: levels }, (_, level) => ({ level, lookup: { outside: 0, empty: 0, surface: 0, pending: 0 },
        rows: { pending: 0, empty: 0, sources: 0, other: 0, total: 0, slots: 0 } }));
      for (let ring = 0; ring < capacity.ringCount; ring++) {
        const state = words[capacity.lookupWordBase + ring * 4 + 3];
        perLevel[Math.floor(ring / cube)].lookup[names[state & 0xff] ?? "outside"]++;
      }
      const residency = world.residency ?? null;
      let rowsRead = false;
      if (residency?.rows && residency?.directory) {
        const rows = new Uint32Array(await readBuffer(renderer.device, residency.rows, residency.ringCount * 32));
        const directory = new Uint32Array(await readBuffer(renderer.device, residency.directory, residency.ringCount * 64));
        for (let ring = 0; ring < residency.ringCount; ring++) {
          if (directory[ring * 16 + 13] === 0) continue;
          const r = perLevel[Math.floor(ring / cube)]?.rows;
          if (!r) continue;
          const state = rows[ring * 8 + 3];
          r.total++;
          if (rows[ring * 8 + 4] !== 0xffffffff) r.slots++;
          if (state === 0) r.pending++;
          else if (state === 1) r.empty++;
          else if (state === 2) r.sources++;
          else r.other++;
        }
        rowsRead = true;
      }
      const sum = (pick) => perLevel.reduce((n, l) => n + pick(l), 0);
      return {
        levels, dimension, physicalCapacity: store.settings?.brickCapacity ?? null, rowsRead,
        // Physical slots held by residency rows (built or being built).
        slotDemand: sum((l) => l.rows.slots), status: residency?.status ?? null, perLevel
      };
    },
    /** GI world V4 unit A: the published source's per-level cuts (clusters each level
     * voxelizes, their primitives) and the delayed per-asset demand error (object space). */
    sourceAudit() {
      const world = gi()?.world;
      const current = world?.current ?? null;
      if (!current) return null;
      const levels = world.settings?.levels ?? 5;
      const perLevel = Array.from({ length: levels }, (_, level) => ({ level, clusters: 0 }));
      const errors = [];
      let union = 0, primitives = 0;
      for (const lease of current.leases) {
        union += lease.cut.clusters.length;
        primitives += lease.cut.primitiveCount;
        (lease.cut.levels ?? []).forEach((clusters, level) => { if (perLevel[level]) perLevel[level].clusters += clusters.length; });
        for (const asset of lease.cut.assets) if (asset.active) errors.push(asset.maximumError);
      }
      errors.sort((a, b) => a - b);
      const q = (f) => errors.length ? +errors[Math.floor(f * (errors.length - 1))].toPrecision(4) : null;
      return { union, primitives, perLevel, activeAssets: errors.length,
        levelErrorFraction: world.settings?.levelErrorFraction ?? null,
        demandError: { min: q(0), p50: q(0.5), max: q(1) } };
    },
    async rays() {
      const current = screen();
      if (!current) return null;
      const f = new Float32Array(await readBuffer(renderer.device, current.diagnosticResources.rays));
      const classes = {};
      let traced = 0, energy = 0;
      for (let i = 0; i < f.length / 4; i++) {
        const w = Math.round(f[i * 4 + 3]);
        if (w <= 0) continue;
        traced++;
        const entry = (classes[RAY_NAMES[w] ?? `class${w}`] ??= { count: 0, energy: 0, rgb: [0, 0, 0] });
        entry.count++;
        const e = lum(f[i * 4], f[i * 4 + 1], f[i * 4 + 2]);
        entry.energy += e;
        energy += e;
        for (let c = 0; c < 3; c++) entry.rgb[c] += f[i * 4 + c];
      }
      for (const entry of Object.values(classes)) {
        entry.fraction = entry.count / Math.max(1, traced);
        entry.energyShare = entry.energy / Math.max(1e-12, energy);
        entry.meanRgb = entry.rgb.map((v) => v / entry.count);
        delete entry.rgb;
        delete entry.energy;
      }
      return { traced, classes };
    },
    /** Current D statistics, optionally a tone-mapped PNG (base64). */
    /**
     * Diagnostics: attribute View tiles after a lease-only epoch switch. Receivers are rebuilt
     * from the full-resolution depth at the tile centre (reverse-Z, camera view-projection), their
     * finest level is evaluated in the new and previous lattice, and every unknownTransport tile
     * is classified by its 8 corners: none inheritable by the integer shift (shift), inheritable
     * but without support in the published field (unsupported), or supported only in other bins
     * (bin). `fallback` counts unknown tiles a coarser level of the published field could serve.
     */
    async seedAttribution(previousLattice) {
      const owner = gi();
      const current = screen();
      const lattice = owner?.lattice ?? null;
      const snapshot = owner?.field?.publication?.frozen ?? owner?.field?.publication?.committed ?? null;
      const depthTarget = renderer.texture_depth_current;
      // RenderTargets hands out a GPUTextureContext; its GPUTexture is gpu_texture.
      const depthTexture = depthTarget?.gpu_texture ?? depthTarget?.texture ?? depthTarget;
      if (!current || !lattice || !snapshot || !previousLattice || !depthTexture) return null;
      // Same guard as geometrySupport: an uncopyable depth target would raise a validation error.
      if (!(depthTexture.usage & GPUTextureUsage.COPY_SRC) || depthTexture.format !== "depth32float") {
        return { error: `depth not copyable (${depthTexture.format}, usage ${depthTexture.usage})` };
      }
      const camera = last[1];
      const grid = 8, levels = 4, bins = 36;
      const readTexture = async (texture, bytesPerTexel, aspect) => {
        const bytesPerRow = Math.ceil((texture.width * bytesPerTexel) / 256) * 256;
        const buffer = renderer.device.createBuffer({ size: bytesPerRow * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const encoder = renderer.device.createCommandEncoder();
        encoder.copyTextureToBuffer(aspect ? { texture, aspect } : { texture }, { buffer, bytesPerRow }, [texture.width, texture.height]);
        renderer.device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const copy = buffer.getMappedRange().slice(0);
        buffer.unmap();
        buffer.destroy();
        return { copy, row: bytesPerRow };
      };
      const depth = await readTexture(depthTexture, 4, "depth-only");
      const z = new Float32Array(depth.copy);
      const identity = await readTexture(current.identity, 8);
      const words = new Uint32Array(identity.copy);
      const field = new Float32Array(await readBuffer(renderer.device, snapshot.product.field));
      // Snapshot settings are UNIFORM | COPY_DST (not copyable): use the lattice of the snapshot's
      // own epoch (the previous one while a seeded epoch still lends it).
      const published = snapshot.epoch === owner.epoch ? [...lattice] : [...previousLattice];
      const supported = new Uint8Array(levels * grid ** 3);
      for (let probe = 0; probe < supported.length; probe++) {
        for (let bin = 0; bin < bins; bin++) {
          if (field[(probe * bins + bin) * 4 + 3] >= 0.5) { supported[probe] = 1; break; }
        }
      }
      const origin = (level, l) => {
        if (level === 0) return [l[0], l[1], l[2]];
        const spacing = l[3] * 2 ** level;
        return [0, 1, 2].map((axis) => (Math.floor((l[axis] + (grid - 1) * 0.5 * l[3]) / spacing) - (grid / 2 - 1)) * spacing);
      };
      const levelOf = (p, l) => {
        for (let level = 0; level < levels; level++) {
          const o = origin(level, l), s = l[3] * 2 ** level;
          if ([0, 1, 2].every((axis) => (p[axis] - o[axis]) / s >= 0 && (p[axis] - o[axis]) / s <= grid - 1)) return level;
        }
        return levels;
      };
      const shift = [0, 1, 2, 3].map((level) => {
        const a = origin(level, published), b = origin(level, previousLattice), s = published[3] * 2 ** level;
        return [0, 1, 2].map((axis) => Math.round((a[axis] - b[axis]) / s));
      });
      const corners = (p, level, l) => {
        const o = origin(level, l), s = l[3] * 2 ** level;
        const cell = [0, 1, 2].map((axis) => Math.min(grid - 2, Math.max(0, Math.floor((p[axis] - o[axis]) / s))));
        const list = [];
        for (let corner = 0; corner < 8; corner++) {
          const c = [cell[0] + (corner & 1), cell[1] + ((corner >> 1) & 1), cell[2] + ((corner >> 2) & 1)];
          list.push({ probe: level * grid ** 3 + (c[2] * grid + c[1]) * grid + c[0],
            inheritable: c.every((value, axis) => value + shift[level][axis] >= 0 && value + shift[level][axis] <= grid - 1) });
        }
        return list;
      };
      // Column-major view-projection inverse (reverse-Z infinite perspective).
      const m = camera.viewProjectionMatrix;
      const inv = new Float64Array(16);
      {
        const a = Array.from(m);
        const r = new Float64Array(16);
        r[0] = a[5] * a[10] * a[15] - a[5] * a[11] * a[14] - a[9] * a[6] * a[15] + a[9] * a[7] * a[14] + a[13] * a[6] * a[11] - a[13] * a[7] * a[10];
        r[4] = -a[4] * a[10] * a[15] + a[4] * a[11] * a[14] + a[8] * a[6] * a[15] - a[8] * a[7] * a[14] - a[12] * a[6] * a[11] + a[12] * a[7] * a[10];
        r[8] = a[4] * a[9] * a[15] - a[4] * a[11] * a[13] - a[8] * a[5] * a[15] + a[8] * a[7] * a[13] + a[12] * a[5] * a[11] - a[12] * a[7] * a[9];
        r[12] = -a[4] * a[9] * a[14] + a[4] * a[10] * a[13] + a[8] * a[5] * a[14] - a[8] * a[6] * a[13] - a[12] * a[5] * a[10] + a[12] * a[6] * a[9];
        r[1] = -a[1] * a[10] * a[15] + a[1] * a[11] * a[14] + a[9] * a[2] * a[15] - a[9] * a[3] * a[14] - a[13] * a[2] * a[11] + a[13] * a[3] * a[10];
        r[5] = a[0] * a[10] * a[15] - a[0] * a[11] * a[14] - a[8] * a[2] * a[15] + a[8] * a[3] * a[14] + a[12] * a[2] * a[11] - a[12] * a[3] * a[10];
        r[9] = -a[0] * a[9] * a[15] + a[0] * a[11] * a[13] + a[8] * a[1] * a[15] - a[8] * a[3] * a[13] - a[12] * a[1] * a[11] + a[12] * a[3] * a[9];
        r[13] = a[0] * a[9] * a[14] - a[0] * a[10] * a[13] - a[8] * a[1] * a[14] + a[8] * a[2] * a[13] + a[12] * a[1] * a[10] - a[12] * a[2] * a[9];
        r[2] = a[1] * a[6] * a[15] - a[1] * a[7] * a[14] - a[5] * a[2] * a[15] + a[5] * a[3] * a[14] + a[13] * a[2] * a[7] - a[13] * a[3] * a[6];
        r[6] = -a[0] * a[6] * a[15] + a[0] * a[7] * a[14] + a[4] * a[2] * a[15] - a[4] * a[3] * a[14] - a[12] * a[2] * a[7] + a[12] * a[3] * a[6];
        r[10] = a[0] * a[5] * a[15] - a[0] * a[7] * a[13] - a[4] * a[1] * a[15] + a[4] * a[3] * a[13] + a[12] * a[1] * a[7] - a[12] * a[3] * a[5];
        r[14] = -a[0] * a[5] * a[14] + a[0] * a[6] * a[13] + a[4] * a[1] * a[14] - a[4] * a[2] * a[13] - a[12] * a[1] * a[6] + a[12] * a[2] * a[5];
        r[3] = -a[1] * a[6] * a[11] + a[1] * a[7] * a[10] + a[5] * a[2] * a[11] - a[5] * a[3] * a[10] - a[9] * a[2] * a[7] + a[9] * a[3] * a[6];
        r[7] = a[0] * a[6] * a[11] - a[0] * a[7] * a[10] - a[4] * a[2] * a[11] + a[4] * a[3] * a[10] + a[8] * a[2] * a[7] - a[8] * a[3] * a[6];
        r[11] = -a[0] * a[5] * a[11] + a[0] * a[7] * a[9] + a[4] * a[1] * a[11] - a[4] * a[3] * a[9] - a[8] * a[1] * a[7] + a[8] * a[3] * a[5];
        r[15] = a[0] * a[5] * a[10] - a[0] * a[6] * a[9] - a[4] * a[1] * a[10] + a[4] * a[2] * a[9] + a[8] * a[1] * a[6] - a[8] * a[2] * a[5];
        const det = a[0] * r[0] + a[1] * r[4] + a[2] * r[8] + a[3] * r[12];
        for (let k = 0; k < 16; k++) inv[k] = r[k] / det;
      }
      const out = { tiles: 0, geometry: 0, unknown: 0, shift: 0, unsupported: 0, bin: 0, fallback: 0,
        unknownByLevel: [0, 0, 0, 0, 0], unknownByOldLevel: [0, 0, 0, 0, 0], geometryByLevel: [0, 0, 0, 0, 0],
        cameraToCentre: null };
      const centre = [0, 1, 2].map((axis) => published[axis] + (grid - 1) * 0.5 * published[3]);
      const eye = camera.worldMatrix ? [camera.worldMatrix[12], camera.worldMatrix[13], camera.worldMatrix[14]] : null;
      if (eye) out.cameraToCentre = +Math.hypot(...[0, 1, 2].map((axis) => eye[axis] - centre[axis])).toFixed(2);
      const tw = current.identity.width, th = current.identity.height;
      const sx = depthTexture.width / tw, sy = depthTexture.height / th;
      for (let y = 0; y < th; y++) {
        for (let x = 0; x < tw; x++) {
          out.tiles++;
          const px = Math.min(depthTexture.width - 1, Math.floor((x + 0.5) * sx));
          const py = Math.min(depthTexture.height - 1, Math.floor((y + 0.5) * sy));
          const d = z[py * (depth.row / 4) + px];
          if (!(d > 0)) continue;
          const nx = ((px + 0.5) / depthTexture.width) * 2 - 1, ny = 1 - ((py + 0.5) / depthTexture.height) * 2;
          const h = [0, 1, 2, 3].map((row) => inv[row] * nx + inv[4 + row] * ny + inv[8 + row] * d + inv[12 + row]);
          const p = [h[0] / h[3], h[1] / h[3], h[2] / h[3]];
          const level = levelOf(p, published);
          out.geometry++;
          out.geometryByLevel[level]++;
          const at = y * (identity.row / 4) + x * 2;
          if (words[at] !== 0xffffffff || words[at + 1] !== 2) continue;
          out.unknown++;
          out.unknownByLevel[level]++;
          out.unknownByOldLevel[levelOf(p, previousLattice)]++;
          if (level === levels) continue;
          const list = corners(p, level, published);
          if (!list.some((c) => c.inheritable)) out.shift++;
          else if (!list.some((c) => supported[c.probe])) out.unsupported++;
          else out.bin++;
          for (let coarse = level + 1; coarse < levels; coarse++) {
            if (corners(p, coarse, published).some((c) => supported[c.probe])) { out.fallback++; break; }
          }
        }
      }
      out.publishedEpochLattice = published;
      return out;
    },
    /**
     * Diagnostics: call once per step. Caches the latest committed World snapshot (raw words and
     * its epoch lattice); when the committed epoch changes, reads the new epoch's first snapshot
     * and returns seedCompare(previous, next). Null otherwise.
     */
    async seedCheck() {
      const owner = gi();
      const committed = owner?.field?.publication?.committed ?? null;
      if (!owner || !committed || !owner.lattice) return null;
      const read = async (buffer) => new Uint32Array(await readBuffer(renderer.device, buffer));
      const capture = async () => ({ epoch: committed.epoch, generation: committed.generation, lattice: [...owner.lattice],
        traced: owner.epochUpdates * owner.field.probesPerUpdate,
        field: await read(committed.product.field), moments: await read(committed.product.moments),
        placement: await read(committed.product.placement) });
      const cached = api.seedCache ?? null;
      if (cached !== null && cached.generation === committed.generation) return null;
      const next = await capture();
      api.seedCache = next;
      if (cached === null || cached.epoch === next.epoch) return null;
      return seedCompare(cached, next);
    },
    /** Diagnostics: the current World epoch lattice (level-0 origin xyz, spacing), or null. */
    worldLattice() {
      const lattice = gi()?.lattice ?? null;
      return lattice === null ? null : [...lattice];
    },
    /** Diagnostics: View tile outcome histogram from the identity target (x = winner or ~0,
     * y = GI_VIEW_REJECTION reason). Tiles are half-resolution receivers. */
    async viewReasons() {
      const current = screen();
      const texture = current?.identity;
      if (!texture) return null;
      const bytesPerRow = Math.ceil((texture.width * 8) / 256) * 256;
      const buffer = renderer.device.createBuffer({ size: bytesPerRow * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const encoder = renderer.device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [texture.width, texture.height]);
      renderer.device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(buffer.getMappedRange().slice(0));
      buffer.unmap();
      buffer.destroy();
      const counts = { gathered: 0 };
      const row = bytesPerRow / 4;
      for (let y = 0; y < texture.height; y++) {
        for (let x = 0; x < texture.width; x++) {
          const at = y * row + x * 2;
          const key = words[at] !== 0xffffffff ? "gathered" : `r${words[at + 1]}`;
          counts[key] = (counts[key] ?? 0) + 1;
        }
      }
      counts.tiles = texture.width * texture.height;
      return counts;
    },
    /** Diagnostics: View coverage fallback split. Joins the identity target (gathered or
     * reason) with the level target (bits 0-7 finest level, bits 8-15 verdict level, 4 =
     * none): finest = gathered on the finest level, fallback[k] = gathered k levels coarser,
     * unknown = unknownTransport, rejected = any other rejection of a geometry tile. */
    async viewLevels() {
      const current = screen();
      const identity = current?.identity;
      const levels = current?.levels;
      if (!identity || !levels) return null;
      const read = async (texture, bytesPerTexel) => {
        const bytesPerRow = Math.ceil((texture.width * bytesPerTexel) / 256) * 256;
        const buffer = renderer.device.createBuffer({ size: bytesPerRow * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const encoder = renderer.device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [texture.width, texture.height]);
        renderer.device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const words = new Uint32Array(buffer.getMappedRange().slice(0));
        buffer.unmap();
        buffer.destroy();
        return { words, row: bytesPerRow / 4 };
      };
      const ids = await read(identity, 8);
      const lv = await read(levels, 4);
      const out = { geometry: 0, finest: 0, fallback: [0, 0, 0, 0], unknown: 0, rejected: 0, unknownFinest: [0, 0, 0, 0] };
      for (let y = 0; y < identity.height; y++) {
        for (let x = 0; x < identity.width; x++) {
          const winner = ids.words[y * ids.row + x * 2];
          const reason = ids.words[y * ids.row + x * 2 + 1];
          const packed = lv.words[y * lv.row + x];
          const finest = packed & 0xff;
          const verdict = (packed >>> 8) & 0xff;
          if (winner === 0xffffffff && (reason === 0 || reason === 7)) continue;
          out.geometry++;
          if (winner !== 0xffffffff) {
            if (verdict === finest) out.finest++;
            else if (verdict < 4 && verdict > finest) out.fallback[verdict - finest]++;
          } else if (reason === 2) {
            out.unknown++;
            if (finest < 4) out.unknownFinest[finest]++;
          } else {
            out.rejected++;
          }
        }
      }
      return out;
    },
    async d({ png = false, scale = null } = {}) {
      const current = screen();
      if (!current) return null;
      const d = await readD(renderer.device, current.diffuse);
      const stats = dStats(d);
      const used = scale ?? 0.8 / Math.max(1e-6, stats.p99 ?? 1);
      return { ...stats, geometrySupportedFraction: await geometrySupport(d), width: d.width, height: d.height, scale: used,
        png: png ? await dPng(d, used) : null };
    },
    /** Waits for a fully known GI world, then `frames` more frames. */
    async settle({ frames = 96, needGi = true, timeoutMs = 180000 } = {}) {
      const started = performance.now();
      let polls = 0;
      if (needGi) {
        for (;;) {
          await api.step(8);
          const evidence = api.giEvidence();
          const world = evidence?.worldReady && evidence.screens > 0 ? await api.world() : null;
          polls++;
          if (world && world.lookup.pending === 0) break;
          if (performance.now() - started > timeoutMs) {
            return { known: false, ms: Math.round(performance.now() - started), polls, evidence, world };
          }
        }
      }
      await api.step(frames);
      return { known: true, ms: Math.round(performance.now() - started), polls };
    },
    resetMotion() {
      previous = null;
    },
    /** One stepped frame with temporal D change against the previous frame. */
    async motionFrame({ detail = false } = {}) {
      const frame = await api.step(1);
      const current = screen();
      const out = { frame };
      if (!current) return out;
      const d = await readD(renderer.device, current.diffuse);
      const stats = dStats(d);
      out.supportedFraction = stats.supportedFraction;
      out.meanLuminance = stats.meanLuminance;
      out.redOverBlue = stats.redOverBlue;
      if (previous && previous.width === d.width) {
        let compared = 0, flicker = 0, change = 0, lost = 0;
        for (let k = 0; k < d.depth.length; k++) {
          const a = d.depth[k], b = previous.depth[k];
          if (b > 0 && !(a > 0)) lost++;
          if (!(a > 0 && b > 0) || Math.abs(a - b) > 0.02 * a + 0.02) continue;
          const la = lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]);
          const lb = lum(previous.color[k * 3], previous.color[k * 3 + 1], previous.color[k * 3 + 2]);
          const relative = Math.abs(la - lb) / Math.max(la, lb, 0.02 * stats.meanLuminance, 1e-6);
          compared++;
          change += relative;
          if (relative > 0.2) flicker++;
        }
        out.compared = compared / d.depth.length;
        out.flickerFraction = flicker / Math.max(1, compared);
        out.meanRelativeChange = change / Math.max(1, compared);
        out.lostSupport = lost / d.depth.length;
      }
      previous = d;
      if (accumulator) {
        if (!accumulator.sum) {
          accumulator.sum = new Float64Array(d.depth.length);
          accumulator.sq = new Float64Array(d.depth.length);
          accumulator.n = new Uint16Array(d.depth.length);
        }
        for (let k = 0; k < d.depth.length; k++) {
          if (!(d.depth[k] > 0)) continue;
          const l = lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]);
          accumulator.sum[k] += l;
          accumulator.sq[k] += l * l;
          accumulator.n[k]++;
        }
        accumulator.frames++;
      }
      if (detail) {
        out.world = await api.world();
        out.rays = await api.rays();
      }
      return out;
    },
    /** Test-only: drop the VSM product from GI world lighting (sun unshadowed). */
    setGiShadow(enabled) {
      const world = gi()?.world;
      if (!world) throw new Error("GI world not created");
      world.__originalEncodeLighting ??= world.encodeLighting;
      const original = world.__originalEncodeLighting;
      world.encodeLighting = enabled ? original : function (command, capture, frame) {
        const { shadow: _dropped, ...rest } = frame;
        return original.call(this, command, capture, rest);
      };
    },
    /** Read this frame's world-lighting work items: per scheduled voxel the
     * direct faces and every gather ray (radiance, status, direction). */
    async gatherAudit() {
      const world = gi()?.world;
      const lighting = world?.lighting;
      if (!lighting) return null;
      const faces = world.world.capacity.profile.faces;
      const rays = world.world.capacity.profile.gatherRays;
      const stride = 1 + faces + rays * 2;
      const u = new Uint32Array(await readBuffer(renderer.device, lighting.work));
      const f = new Float32Array(u.buffer);
      const items = Math.floor(u.length / (stride * 4));
      const T = STORE.traceStatus;
      const names = { [T.hit]: "hit", [T.miss]: "miss", [T.exhausted]: "exhausted" };
      const status = { hit: 0, miss: 0, exhausted: 0, other: 0 };
      const radiance = { hit: 0, miss: 0, exhausted: 0 };
      let valid = 0, zeroHits = 0, shadowed = 0, shadowedGather = 0, shadowedHits = 0, shadowedRays = 0, litGather = 0, lit = 0, upward = 0;
      for (let i = 0; i < items; i++) {
        const base = i * stride * 4;
        if (u[base + 3] === 0) continue;
        valid++;
        let direct = 0;
        for (let s = 0; s < faces; s++) { const o = base + (1 + s) * 4; direct = Math.max(direct, lum(f[o], f[o + 1], f[o + 2])); }
        let gather = 0, hits = 0;
        for (let r = 0; r < rays; r++) {
          const o = base + (1 + faces + r * 2) * 4;
          const name = names[u[o + 3]] ?? "other";
          status[name]++;
          const l = lum(f[o], f[o + 1], f[o + 2]);
          if (name in radiance) radiance[name] += l;
          if (name === "hit") { hits++; if (!(l > 1e-7)) zeroHits++; }
          if (f[o + 4 + 1] > 0) upward++;
          gather += l / rays;
        }
        if (direct < 1e-4) { shadowed++; shadowedGather += gather; shadowedHits += hits; shadowedRays += rays; }
        else { lit++; litGather += gather; }
      }
      const total = status.hit + status.miss + status.exhausted + status.other;
      return {
        items: valid, rays: total, status,
        meanRadiance: Object.fromEntries(Object.entries(radiance).map(([k, v]) => [k, status[k] ? v / status[k] : null])),
        zeroRadianceHitFraction: status.hit ? zeroHits / status.hit : null,
        upwardRayFraction: total ? upward / total : null,
        shadowed: { items: shadowed, meanGather: shadowed ? shadowedGather / shadowed : null, hitFraction: shadowedRays ? shadowedHits / shadowedRays : null },
        lit: { items: lit, meanGather: lit ? litGather / lit : null }
      };
    },
    /** Independent CPU re-trace of this frame's world gather rays through the
     * store's occupancy: hit distance (in voxel sizes), whether the hit voxel is
     * the voxel's own surface neighbourhood, and the CPU-expected radiance
     * (albedo x stored incident, front only) against the GPU radiance. */
    async traceAudit({ samples = 1500 } = {}) {
      const world = gi()?.world;
      const lighting = world?.lighting;
      const store = world?.world;
      if (!lighting || !store) return null;
      const capacity = store.capacity;
      const settings = capacity.settings;
      const D = settings.logicalBricksPerAxis;
      const faces = capacity.profile.faces;
      const rays = capacity.profile.gatherRays;
      const stride = 1 + faces + rays * 2;
      const work = new Uint32Array(await readBuffer(renderer.device, lighting.work));
      const workF = new Float32Array(work.buffer);
      const bricks = new Uint32Array(await readBuffer(renderer.device, store.bricks, capacity.bricksBytes));
      const signed = new Int32Array(bricks.buffer);
      const vw = new Uint32Array(await readBuffer(renderer.device, store.voxels, capacity.voxelsBytes));
      const wrap = (c) => ((c % D) + D) % D;
      const rgb9e5 = (w) => { const sc = 2 ** ((w >>> 27) - 24); return [(w & 511) * sc, ((w >>> 9) & 511) * sc, ((w >>> 18) & 511) * sc]; };
      const octDecode = (w) => {
        const px = (w & 32767) / 32767 * 2 - 1, py = ((w >>> 15) & 32767) / 32767 * 2 - 1;
        let n = [px, py, 1 - Math.abs(px) - Math.abs(py)];
        if (n[2] < 0) n = [(1 - Math.abs(n[1])) * (n[0] >= 0 ? 1 : -1), (1 - Math.abs(n[0])) * (n[1] >= 0 ? 1 : -1), n[2]];
        const l = Math.hypot(...n);
        return n.map((v) => v / l);
      };
      const lookup = (level, key) => {
        const ring = level * D ** 3 + wrap(key[0]) + D * (wrap(key[1]) + D * wrap(key[2]));
        const at = capacity.lookupWordBase + ring * 4;
        if (signed[at] !== key[0] || signed[at + 1] !== key[1] || signed[at + 2] !== key[2]) return null;
        return bricks[at + 3];
      };
      const slotBase = (slot) => capacity.slotWordBase + slot * STORE.slotWords;
      const voxelOf = (slot, cell) => {
        const b = slotBase(slot) + STORE.slot.occupancy;
        let rank = 0;
        for (let i = 0; i < (cell >> 5); i++) { let x = bricks[b + i]; while (x) { x &= x - 1; rank++; } }
        let x = bricks[b + (cell >> 5)] & ((1 << (cell & 31)) - 1 >>> 0);
        if ((cell & 31) === 0) x = 0;
        while (x) { x &= x - 1; rank++; }
        const chunk = bricks[slotBase(slot) + STORE.slot.chunks + (rank >> 6)];
        return chunk * STORE.chunkVoxels + (rank & 63);
      };
      const probe = (p) => {
        for (let level = 0; level < settings.levels; level++) {
          const h = settings.baseVoxelSize * 2 ** level, edge = 8 * h;
          const key = p.map((v) => Math.floor(v / edge));
          const status = lookup(level, key);
          if (status === null) continue;
          const kind = status & 255;
          if (kind === STORE.lookupStatus.empty) return { state: "empty", h };
          // GI world V4: a pending brick is answered one level coarser (empty on the last).
          if (kind === STORE.lookupStatus.pending) { if (level + 1 < settings.levels) continue; return { state: "empty", h }; }
          if (kind !== STORE.lookupStatus.surface) continue;
          const c = p.map((v, a) => Math.min(7, Math.max(0, Math.floor(v / h - key[a] * 8))));
          const cell = c[0] + 8 * c[1] + 64 * c[2];
          const slot = status >>> 8;
          const occ = bricks[slotBase(slot) + STORE.slot.occupancy + (cell >> 5)];
          return (occ >>> (cell & 31)) & 1 ? { state: "blocked", h, voxel: voxelOf(slot, cell), level } : { state: "empty", h };
        }
        return { state: "outside", h: settings.baseVoxelSize * 2 ** (settings.levels - 1) };
      };
      const record = (v) => {
        const at = v * capacity.voxelWords;
        const m = vw[at + STORE.voxel.material];
        const normal = octDecode(vw[at + STORE.voxel.normal]);
        const face = [];
        for (let f = 0; f < faces; f++) face.push(rgb9e5(vw[at + STORE.voxel.faces + f]));
        return { albedo: [m & 255, (m >>> 8) & 255, (m >>> 16) & 255].map((b) => (b / 255) ** 2), normal, face, twoSided: false };
      };
      const incidentAlong = (r, n) => {
        const out = [0, 0, 0]; let w = 0;
        for (let a = 0; a < 3; a++) {
          const fi = faces === 3 ? ((n[a] >= 0) === (r.normal[a] >= 0) ? a : -1) : a * 2 + (n[a] >= 0 ? 0 : 1);
          if (fi < 0 || n[a] === 0) continue;
          for (let c = 0; c < 3; c++) out[c] += n[a] ** 2 * r.face[fi][c];
          w += n[a] ** 2;
        }
        return out.map((x) => x / Math.max(w, 1e-6));
      };
      const scale = settings.radianceScale;
      const items = Math.floor(work.length / (stride * 4));
      const valid = [];
      for (let i = 0; i < items; i++) if (work[i * stride * 4 + 3]) valid.push(i);
      const step = Math.max(1, Math.floor(valid.length / samples));
      const distances = [];
      const rows = [];
      let gpuSum = 0, cpuSum = 0, agree = 0, compared = 0, statusMismatch = 0, selfNeighbour = 0, backHits = 0;
      for (let k = 0; k < valid.length; k += step) {
        const i = valid[k], base = i * stride * 4;
        const slot = work[base + 1], cell = work[base + 2];
        const sb = slotBase(slot);
        const key = [signed[sb], signed[sb + 1], signed[sb + 2]], level = bricks[sb + 3];
        const h = settings.baseVoxelSize * 2 ** level;
        const pos = [0, 1, 2].map((a) => (key[a] * 8 + [cell & 7, (cell >> 3) & 7, cell >> 6][a] + 0.5) * h);
        const self = record(work[base]);
        for (let r = 0; r < rays; r++) {
          const o = base + (1 + faces + r * 2) * 4;
          const gpu = lum(workF[o], workF[o + 1], workF[o + 2]);
          const gpuStatus = work[o + 3];
          const dir = [workF[o + 4], workF[o + 5], workF[o + 6]];
          const origin = pos.map((v, a) => v + self.normal[a] * h * 1.5);
          let t = 0, hit = null, state = "miss";
          while (t < 200) {
            const q = origin.map((v, a) => v + dir[a] * t);
            const pr = probe(q);
            if (pr.state === "blocked") { hit = pr; state = "hit"; break; }
            if (pr.state === "outside") break;
            t += pr.h * 0.25;
          }
          const gpuName = gpuStatus === STORE.traceStatus.hit ? "hit" : gpuStatus === STORE.traceStatus.miss ? "miss" : "exhausted";
          if (gpuName !== state) statusMismatch++;
          if (state !== "hit" || gpuName !== "hit") continue;
          distances.push(t / h);
          if (t < 1.0 * h) selfNeighbour++;
          const hr = record(hit.voxel);
          const front = hr.normal[0] * dir[0] + hr.normal[1] * dir[1] + hr.normal[2] * dir[2] < 0;
          if (!front) backHits++;
          const inc = incidentAlong(hr, hr.normal).map((x) => x * scale);
          const cpu = front || faces === 6 ? lum(...hr.albedo.map((a, c) => a * inc[c])) : 0;
          gpuSum += gpu; cpuSum += cpu; compared++;
          if (Math.abs(gpu - cpu) <= 0.1 * Math.max(cpu, gpu) + 1e-5) agree++;
          if (rows.length < 10 && Math.abs(gpu - cpu) > 0.1 * Math.max(cpu, gpu) + 1e-5) rows.push({ gpu: +gpu.toFixed(5), cpu: +cpu.toFixed(5), tOverH: +(t / h).toFixed(2), front, hitLevel: hit.level, level });
        }
      }
      distances.sort((a, b) => a - b);
      const q = (x) => (distances.length ? +distances[Math.floor(x * (distances.length - 1))].toFixed(2) : null);
      return {
        compared, statusMismatch, gpuMean: compared ? gpuSum / compared : null, cpuMean: compared ? cpuSum / compared : null,
        agreeFraction: compared ? agree / compared : null, hitWithinOneVoxel: compared ? selfNeighbour / compared : null,
        backHitFraction: compared ? backHits / compared : null,
        hitDistanceOverH: { p10: q(0.1), p25: q(0.25), p50: q(0.5), p75: q(0.75), p90: q(0.9) }, mismatches: rows
      };
    },
    /** Decode the GI world store: every built voxel with position, normal,
     * albedo and incident faces; CPU sun visibility through the store's own
     * occupancy (independent of VSM) for level-0 voxels. */
    async sunAudit({ maxDistance = 120, samples = 3000 } = {}) {
      const owner = gi();
      const store = owner?.world?.world;
      if (!store) return null;
      const capacity = store.capacity;
      const settings = capacity.settings;
      const D = settings.logicalBricksPerAxis;
      const faces = capacity.profile.faces;
      const bricks = new Uint32Array(await readBuffer(renderer.device, store.bricks, capacity.bricksBytes));
      const signed = new Int32Array(bricks.buffer);
      const voxelWords = new Uint32Array(await readBuffer(renderer.device, store.voxels, capacity.voxelsBytes));
      const wrap = (c) => ((c % D) + D) % D;
      const rgb9e5 = (w) => { const sc = 2 ** ((w >>> 27) - 24); return [(w & 511) * sc, ((w >>> 9) & 511) * sc, ((w >>> 18) & 511) * sc]; };
      const octDecode = (w) => {
        const px = (w & 32767) / 32767 * 2 - 1, py = ((w >>> 15) & 32767) / 32767 * 2 - 1;
        let n = [px, py, 1 - Math.abs(px) - Math.abs(py)];
        if (n[2] < 0) n = [(1 - Math.abs(n[1])) * (n[0] >= 0 ? 1 : -1), (1 - Math.abs(n[0])) * (n[1] >= 0 ? 1 : -1), n[2]];
        const l = Math.hypot(...n);
        return n.map((v) => v / l);
      };
      const lookup = (level, key) => {
        const ring = level * D ** 3 + wrap(key[0]) + D * (wrap(key[1]) + D * wrap(key[2]));
        const at = capacity.lookupWordBase + ring * 4;
        if (signed[at] !== key[0] || signed[at + 1] !== key[1] || signed[at + 2] !== key[2]) return null;
        return bricks[at + 3];
      };
      const occupancyOf = (slot) => bricks.subarray(capacity.slotWordBase + slot * STORE.slotWords + STORE.slot.occupancy,
        capacity.slotWordBase + slot * STORE.slotWords + STORE.slot.occupancy + 16);
      /** blocked | empty | outside at world point p (finest covering built level; box voxels, no plane test). */
      const probe = (p) => {
        for (let level = 0; level < settings.levels; level++) {
          const h = settings.baseVoxelSize * 2 ** level, edge = 8 * h;
          const key = p.map((v) => Math.floor(v / edge));
          const status = lookup(level, key);
          if (status === null) continue;
          const kind = status & 255;
          if (kind === STORE.lookupStatus.empty) return { state: "empty", h };
          // GI world V4: a pending brick is answered one level coarser (empty on the last).
          if (kind === STORE.lookupStatus.pending) { if (level + 1 < settings.levels) continue; return { state: "empty", h }; }
          if (kind !== STORE.lookupStatus.surface) continue;
          const cellCoord = p.map((v, a) => Math.min(7, Math.max(0, Math.floor(v / h - key[a] * 8))));
          const cell = cellCoord[0] + 8 * cellCoord[1] + 64 * cellCoord[2];
          const occ = occupancyOf(status >>> 8);
          return { state: (occ[cell >> 5] >>> (cell & 31)) & 1 ? "blocked" : "empty", h };
        }
        return { state: "outside", h: settings.baseVoxelSize * 2 ** (settings.levels - 1) };
      };
      const sun = (() => {
        const d = scene().physical_environment.sunDirectionWorld;
        const l = Math.hypot(d[0], d[1], d[2]);
        return [d[0] / l, d[1] / l, d[2] / l];
      })();
      const visible = (p, n, h) => {
        let t = 0;
        const o = p.map((v, a) => v + n[a] * 1.5 * h);
        while (t < maxDistance) {
          const q = o.map((v, a) => v + sun[a] * t);
          const r = probe(q);
          if (r.state === "blocked") return 0;
          if (r.state === "outside") return 1;
          t += r.h * 0.5;
        }
        return 1;
      };
      const list = [];
      const slots = Math.floor((bricks.length - capacity.slotWordBase) / STORE.slotWords);
      for (let slot = 0; slot < slots; slot++) {
        const base = capacity.slotWordBase + slot * STORE.slotWords;
        if (bricks[base + STORE.slot.state] !== STORE.slotState.built) continue;
        const key = [signed[base], signed[base + 1], signed[base + 2]];
        const level = bricks[base + 3];
        const h = settings.baseVoxelSize * 2 ** level;
        let rank = 0;
        for (let cell = 0; cell < 512; cell++) {
          if (!((bricks[base + STORE.slot.occupancy + (cell >> 5)] >>> (cell & 31)) & 1)) continue;
          const chunk = bricks[base + STORE.slot.chunks + (rank >> 6)];
          const voxel = chunk * STORE.chunkVoxels + (rank & 63);
          rank++;
          if (chunk === 0xffffffff) continue;
          const at = voxel * capacity.voxelWords;
          const m = voxelWords[at + STORE.voxel.material];
          const albedo = [m & 255, (m >>> 8) & 255, (m >>> 16) & 255].map((b) => (b / 255) ** 2);
          const normal = octDecode(voxelWords[at + STORE.voxel.normal]);
          const face = [];
          for (let f = 0; f < faces; f++) face.push(rgb9e5(voxelWords[at + STORE.voxel.faces + f]));
          // Irradiance/pi along the normal: sum n_a^2 * face(a, sign n_a) (performance: front octant).
          const along = [0, 0, 0];
          for (let a = 0; a < 3; a++) {
            const fi = faces === 3 ? a : a * 2 + (normal[a] >= 0 ? 0 : 1);
            for (let c = 0; c < 3; c++) along[c] += normal[a] ** 2 * face[fi][c];
          }
          const position = [0, 1, 2].map((a) => (key[a] * 8 + [cell & 7, (cell >> 3) & 7, cell >> 6][a] + 0.5) * h);
          list.push({ level, position, normal, albedo, coverage: (m >>> 24) / 255, incident: along,
            emissive: rgb9e5(voxelWords[at + STORE.voxel.emissive]), samples: voxelWords[at + STORE.voxel.history] & 0x3fff });
        }
      }
      // CPU sun visibility through the store's own occupancy for a deterministic
      // sample of level-0 voxels facing the sun (n.l > 0.3), compared with the
      // GPU incident irradiance along the normal (sun-only lighting expected).
      const facing = list.filter((v) => v.level === 0 && v.normal[0] * sun[0] + v.normal[1] * sun[1] + v.normal[2] * sun[2] > 0.3);
      const stride = Math.max(1, Math.floor(facing.length / samples));
      const audited = facing.filter((_, i) => i % stride === 0);
      const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
      const rows = audited.map((v) => {
        const nl = v.normal[0] * sun[0] + v.normal[1] * sun[1] + v.normal[2] * sun[2];
        return { cpuLit: visible(v.position, v.normal, settings.baseVoxelSize), perCosine: lum(v.incident) / nl, rgb: v.incident, samples: v.samples, position: v.position };
      });
      const lit = rows.filter((r) => r.cpuLit).map((r) => r.perCosine).sort((a, b) => a - b);
      const shadowed = rows.filter((r) => !r.cpuLit).map((r) => r.perCosine).sort((a, b) => a - b);
      const median = (a) => (a.length ? a[Math.floor(a.length / 2)] : null);
      const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
      const reference = median(lit) ?? 0;
      const threshold = 0.3 * reference;
      const gpuLit = (r) => r.perCosine > threshold;
      const confusion = { cpuLitGpuLit: 0, cpuLitGpuDark: 0, cpuDarkGpuLit: 0, cpuDarkGpuDark: 0 };
      for (const r of rows) confusion[`cpu${r.cpuLit ? "Lit" : "Dark"}Gpu${gpuLit(r) ? "Lit" : "Dark"}`]++;
      const levelCounts = {};
      for (const v of list) levelCounts[v.level] = (levelCounts[v.level] ?? 0) + 1;
      const allLum = list.map((v) => lum(v.incident));
      const albedoMean = [0, 1, 2].map((c) => list.reduce((x, v) => x + v.albedo[c], 0) / Math.max(1, list.length));
      const misLit = rows.filter((r) => r.cpuLit && !gpuLit(r)).slice(0, 12).map((r) => ({ p: r.position.map((x) => +x.toFixed(2)), perCosine: +r.perCosine.toFixed(5) }));
      return {
        sun, levels: settings.levels, base: settings.baseVoxelSize, faces, voxels: list.length, levelCounts,
        albedoMean, incidentMean: mean(allLum), incidentZeroFraction: allLum.filter((x) => !(x > 1e-7)).length / Math.max(1, allLum.length),
        audited: rows.length, cpuLitFraction: lit.length / Math.max(1, rows.length),
        perCosine: { litMedian: median(lit), litMean: mean(lit), shadowedMedian: median(shadowed), shadowedMean: mean(shadowed), threshold },
        confusion, sampleCpuLitButGpuDark: misLit
      };
    },
    beginStatic() {
      accumulator = { frames: 0 };
    },
    endStatic() {
      const a = accumulator;
      accumulator = null;
      if (!a?.sum) return null;
      let pixels = 0, cvSum = 0, noisy = 0, stdSum = 0, meanSum = 0;
      const cvs = [];
      let meanAll = 0, counted = 0;
      for (let k = 0; k < a.n.length; k++) if (a.n[k] === a.frames) { meanAll += a.sum[k] / a.frames; counted++; }
      meanAll /= Math.max(1, counted);
      for (let k = 0; k < a.n.length; k++) {
        if (a.n[k] !== a.frames) continue;
        const mean = a.sum[k] / a.frames;
        if (!(mean > 1e-6)) continue;
        const std = Math.sqrt(Math.max(0, a.sq[k] / a.frames - mean * mean));
        const cv = std / mean;
        pixels++;
        cvSum += cv;
        cvs.push(cv);
        stdSum += std;
        meanSum += mean;
        // Pixels darker than 5% of the frame mean are not visible noise.
        if (cv > 0.1 && mean > 0.05 * meanAll) noisy++;
      }
      cvs.sort((x, y) => x - y);
      return { frames: a.frames, pixels, meanTemporalCv: cvSum / Math.max(1, pixels),
        weightedTemporalCv: stdSum / Math.max(1e-12, meanSum), medianTemporalCv: cvs[Math.floor(cvs.length / 2)] ?? null,
        noisyFraction: noisy / Math.max(1, pixels) };
    }
  };
  window.giVisual = api;
  return { frame: renderer.frame_count, gi: renderer.globalIlluminationSettings };
}
