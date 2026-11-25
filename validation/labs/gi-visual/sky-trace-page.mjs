// In-page capture for the GI world V4 M5 / M6 root-cause audit (sky-trace-audit.mjs).
// Probe rays of the frame just rendered (setup position / normal, drawn direction and
// importance weight, class, radiance) and the probe SH irradiance of the raw and the
// far-filtered grid, returned as base64 Float32 records. `blockers()` replays the
// world trace of the last captured rays on the CPU (same lookup, DDA, planar test and
// coverage as gi_world_trace_level) and returns, per ray, the expected blocking mass
// by blocker category (BLOCKER_FIELDS), so lost sky energy can be attributed.
import { GI_SCREEN_ABI, GI_SCREEN_PROBE_REGIONS as REGION } from "../../../engine/src/shaders/gi/gi_screen.ts";
import { GI_WORLD_STORE_ABI as STORE } from "../../../engine/src/render/gi/GiWorldAbi.ts";
import { BLOCKER_FIELDS } from "./sky-trace-fields.mjs";

const RAYS = GI_SCREEN_ABI.raysPerProbe;
const PROBE_FLOATS = GI_SCREEN_ABI.probeBytes / 4;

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

function base64(floats) {
  const bytes = new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength);
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

// sh_irradiance (gi_screen.ts) at unit n, full L2 band.
function irradiance(f, o, n) {
  const [x, y, z] = n;
  const basis = [0.282095, 0.488603 * y, 0.488603 * z, 0.488603 * x, 1.092548 * x * y, 1.092548 * y * z,
    0.315392 * (3 * z * z - 1), 1.092548 * x * z, 0.546274 * (x * x - y * y)];
  const out = [0, 0, 0];
  for (let i = 0; i < 9; i++) {
    const k = i === 0 ? 1 : i < 4 ? 2 / 3 : 0.25;
    for (let c = 0; c < 3; c++) out[c] += f[o + i * 4 + c] * basis[i] * k;
  }
  return out.map((v) => Math.max(v, 0));
}


function octahedral(word) {
  let x = (word & 32767) / 32767 * 2 - 1, y = ((word >>> 15) & 32767) / 32767 * 2 - 1;
  let z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) { const ox = x; x = (1 - Math.abs(y)) * (ox >= 0 ? 1 : -1); y = (1 - Math.abs(ox)) * (y >= 0 ? 1 : -1); }
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

/** CPU replay of gi_world_trace_from_surface for one ray, in expectation over the
 * coverage coin flips (no step limit: exhaustion is reported separately by the GPU). */
function replay(world, origin, direction, normal, out, at) {
  const { bricks, signed, voxels, capacity, levels, base, D } = world;
  const wrap = (c) => ((c % D) + D) % D;
  const lookup = (level, key) => {
    const ring = level * D ** 3 + wrap(key[0]) + D * (wrap(key[1]) + D * wrap(key[2]));
    const w = capacity.lookupWordBase + ring * 4;
    if (signed[w] !== key[0] || signed[w + 1] !== key[1] || signed[w + 2] !== key[2]) return null;
    return bricks[w + 3];
  };
  const slotBase = (slot) => capacity.slotWordBase + slot * STORE.slotWords;
  const occupied = (slot, cell) => ((bricks[slotBase(slot) + STORE.slot.occupancy + (cell >> 5)] >>> (cell & 31)) & 1) === 1;
  const voxelOf = (slot, cell) => {
    const b = slotBase(slot) + STORE.slot.occupancy;
    let rank = 0;
    for (let i = 0; i < (cell >> 5); i++) { let x = bricks[b + i]; while (x) { x &= x - 1; rank++; } }
    let x = (cell & 31) === 0 ? 0 : (bricks[b + (cell >> 5)] & (((1 << (cell & 31)) >>> 0) - 1));
    while (x) { x &= x - 1; rank++; }
    return bricks[slotBase(slot) + STORE.slot.chunks + Math.floor(rank / STORE.chunkVoxels)] * STORE.chunkVoxels + (rank % STORE.chunkVoxels);
  };
  const axisTime = (o, d, b) => (d === 0 ? Infinity : (b - o) / d);
  const positive = direction.map((v) => v > 0);
  const stepAxis = direction.map((v) => Math.sign(v));
  let T = 1, t = 0, level = 0, pending = 0, guard = 0;
  const add = (field, mass) => { out[at + BLOCKER_FIELDS.indexOf(field)] += mass; };
  const block = (voxel, enter, lvl, h) => {
    const w = voxel * capacity.voxelWords;
    const coverage = ((voxels[w + STORE.voxel.material] >>> 24) & 255) / 255;
    const normalWord = voxels[w + STORE.voxel.normal];
    const n = octahedral(normalWord);
    const twoSided = (normalWord & (1 << 30)) !== 0;
    const facing = n[0] * normal[0] + n[1] * normal[1] + n[2] * normal[2];
    // gi_world_trace_from_surface: the receiver's own surface within two voxels is skipped.
    if (enter < 2 * base && (facing > 0.5 || (twoSided && facing < -0.5))) return false;
    const c = coverage >= 0.999 ? 1 : coverage;
    const mass = T * c;
    if (mass > 0) {
      const planar = (voxels[w + STORE.voxel.shape] & STORE.shape.planar) !== 0;
      add(`level${Math.min(lvl, 4)}`, mass);
      add(planar ? (c === 1 ? "planarFull" : "planarPartial") : (c === 1 ? "boxFull" : "boxPartial"), mass);
      add(n[1] > 0.5 ? "facingUp" : n[1] < -0.5 ? "facingDown" : "facingSide", mass);
      add(enter < 1 ? "near1m" : enter < 4 ? "mid4m" : enter < 16 ? "far16m" : "beyond16m", mass);
      if (twoSided) add("twoSided", mass);
      if (pending) add("viaPending", mass);
      if (n[0] * direction[0] + n[1] * direction[1] + n[2] * direction[2] > 0) add("backSide", mass);
      T *= 1 - c;
    }
    return T <= 1e-4;
  };
  outer: while (guard++ < 4096) {
    const nudge = base * 2 ** level * 0.001;
    const p = origin.map((v, a) => v + direction[a] * (t + nudge));
    let brick = null, bl = level;
    for (; bl < levels; bl++) {
      const edge = base * 2 ** bl * 8;
      const key = p.map((v) => Math.floor(v / edge));
      const state = lookup(bl, key);
      if (state !== null) { brick = { state, key }; break; }
    }
    if (brick === null) break; // left the coarsest window: sky
    level = bl;
    const kind = brick.state & 0x7f;
    if (kind === STORE.lookupStatus.pending && level + 1 < levels) { level++; pending = 1; continue; }
    const h = base * 2 ** level;
    const low = brick.key.map((k) => k * 8 * h);
    const exit = Math.min(...[0, 1, 2].map((a) => axisTime(origin[a], direction[a], positive[a] ? low[a] + 8 * h : low[a])));
    if (kind !== STORE.lookupStatus.surface) { t = Math.max(exit, t + nudge); continue; }
    const slot = brick.state >>> 8;
    const cell = p.map((v, a) => Math.min(7, Math.max(0, Math.floor((v - low[a]) / h))));
    for (let steps = 0; steps < 64; steps++) {
      const index = cell[0] + 8 * cell[1] + 64 * cell[2];
      const bound = [0, 1, 2].map((a) => low[a] + (cell[a] + (positive[a] ? 1 : 0)) * h);
      const cross = [0, 1, 2].map((a) => axisTime(origin[a], direction[a], bound[a]));
      let axis = 0;
      if (cross[1] < cross[axis]) axis = 1;
      if (cross[2] < cross[axis]) axis = 2;
      const leave = Math.max(cross[axis], t);
      if (occupied(slot, index)) {
        const voxel = voxelOf(slot, index);
        const w = voxel * capacity.voxelWords;
        const shape = voxels[w + STORE.voxel.shape];
        let enter = t;
        const centreOf = () => [0, 1, 2].map((a) => low[a] + (cell[a] + 0.5) * h);
        if ((shape & STORE.shape.planar) === 0 && (shape & STORE.shape.subcellEmpty) !== 0) {
          // Unit B: entry of the first occupied 2x2x2 sub-cell (gi_world_subcell_enter).
          const empty = shape & STORE.shape.subcellEmpty, centre = centreOf();
          enter = -1;
          let tt = t;
          for (let crossing = 0; crossing < 4; crossing++) {
            const q = [0, 1, 2].map((a) => origin[a] + direction[a] * (tt + 1e-4 * h));
            const bit = (q[0] > centre[0] ? 1 : 0) + 2 * (q[1] > centre[1] ? 1 : 0) + 4 * (q[2] > centre[2] ? 1 : 0);
            if (((empty >> bit) & 1) === 0) { enter = tt; break; }
            let next = leave;
            for (let a = 0; a < 3; a++) {
              const at = axisTime(origin[a], direction[a], centre[a]);
              if (at > tt + 1e-4 * h && at < next) next = at;
            }
            if (next >= leave) break;
            tt = next;
          }
        } else if ((shape & STORE.shape.planar) !== 0) {
          const n = octahedral(voxels[w + STORE.voxel.normal]);
          const centre = [0, 1, 2].map((a) => low[a] + (cell[a] + 0.5) * h);
          const offset = (shape & 255) / 127.5 - 1;
          const side = (tt) => [0, 1, 2].reduce((sum, a) => sum + n[a] * (origin[a] + direction[a] * tt - centre[a]), 0) / h - offset;
          const s0 = side(t), s1 = side(leave);
          if (Math.abs(s0) <= 0.02) enter = t;
          else if ((s0 > 0) === (s1 > 0) && Math.abs(s1) > 0.02) enter = -1;
          else enter = t + (leave - t) * Math.min(1, Math.max(0, s0 / (s0 - s1)));
        }
        if (enter >= 0 && block(voxel, enter, level, h)) break outer;
      }
      t = leave;
      cell[axis] += stepAxis[axis];
      if (cell[axis] < 0 || cell[axis] > 7) break;
    }
  }
  out[at] = T;
}

export function installSkyTrace() {
  const renderer = window.rendererDevTools.inspectRenderer();
  const device = renderer.device;
  const screen = () => {
    for (const state of renderer.worldStates.values()) {
      const view = state?.gi ? [...state.gi.views.values()][0] : null;
      if (view?.screen) return view.screen;
    }
    throw new Error("GI screen not live");
  };
  let last = null;
  return {
    /** Rays of every `keep`-th traced slot: p3 n3 d3 w class L3 (14 floats per ray). */
    async rays(keep = 4) {
      const s = screen();
      const cap = s.capacity;
      const P = cap.probeColumns * cap.probeRows;
      const probes = new Float32Array(await readBuffer(device, s.diagnosticResources.probes));
      const rays = new Float32Array(await readBuffer(device, s.diagnosticResources.rays));
      const count = s.tracedRays;
      const slots = count / RAYS;
      const out = [];
      for (let slot = 0; slot < slots; slot += keep) {
        const o = (REGION.setup * P + slot) * PROBE_FLOATS;
        if (!(probes[o + 43] > 0.5)) continue;
        for (let r = 0; r < RAYS; r++) {
          const i = slot * RAYS + r;
          const cls = rays[i * 4 + 3];
          if (!(cls > 0)) continue;
          const j = (count + i) * 4;
          out.push(probes[o + 36], probes[o + 37], probes[o + 38], probes[o + 40], probes[o + 41], probes[o + 42],
            rays[j], rays[j + 1], rays[j + 2], -rays[j + 3], cls, rays[i * 4], rays[i * 4 + 1], rays[i * 4 + 2]);
        }
      }
      last = Float32Array.from(out);
      return base64(last);
    },
    /** BLOCKER_FIELDS per ray of the last rays() capture (same frame: call before stepping). */
    async blockers() {
      let store = null;
      for (const state of renderer.worldStates.values()) if (state?.gi?.world?.world) store = state.gi.world.world;
      if (!store || last === null) throw new Error("GI world store or captured rays missing");
      const capacity = store.capacity;
      const bricks = new Uint32Array(await readBuffer(device, store.bricks, capacity.bricksBytes));
      const world = { bricks, signed: new Int32Array(bricks.buffer), capacity,
        voxels: new Uint32Array(await readBuffer(device, store.voxels, capacity.voxelsBytes)),
        levels: capacity.settings.levels, base: capacity.settings.baseVoxelSize, D: capacity.settings.logicalBricksPerAxis };
      const F = BLOCKER_FIELDS.length, count = last.length / 14;
      const out = new Float32Array(count * F);
      for (let i = 0; i < count; i++) {
        const r = i * 14, n = [last[r + 3], last[r + 4], last[r + 5]];
        // gi_probe_ray origin (0.01 normal offset) and world_resolve's 1.5 voxel lift
        // (screen distance 0: the world part is replayed from the receiver).
        const lift = 0.01 + 1.5 * world.base;
        const origin = [0, 1, 2].map((a) => last[r + a] + n[a] * lift);
        replay(world, origin, [last[r + 6], last[r + 7], last[r + 8]], n, out, i * F);
      }
      return base64(out);
    },
    /** Raw (latest) and far-filtered grid: p3 n3 E3 per valid probe (9 floats). */
    async probes() {
      const s = screen();
      const cap = s.capacity;
      const P = cap.probeColumns * cap.probeRows;
      const f = new Float32Array(await readBuffer(device, s.diagnosticResources.probes));
      const grid = (region) => {
        const out = [];
        for (let k = 0; k < P; k++) {
          const o = (region * P + k) * PROBE_FLOATS;
          if (!(f[o + 39] > 0)) continue;
          const n = [f[o + 40], f[o + 41], f[o + 42]];
          out.push(f[o + 36], f[o + 37], f[o + 38], ...n, ...irradiance(f, o, n));
        }
        return base64(Float32Array.from(out));
      };
      return { raw: grid(s.rawGridRegion), far: grid(REGION.far) };
    }
  };
}
