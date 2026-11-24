// In-page diagnostics for the GI P1 screenshot lab (p1-shots.mjs). Read-only: it reads
// the production screen-probe buffers back and never changes them.
//
// rayMap(): per 16 px probe tile, the share of the latest trace's rays by source:
//   screen  rays answered on screen (GI U1+: last frame's radiance; before U1: the
//           screen-hit voxel lookup, classes screenVoxel / screenSampled / screenBlack)
//   world   rays answered by the voxel world (worldHit / worldCached / worldNearest)
//   sky     rays that left the world (environmentMiss)
// Count share and energy share (luminance of the stored ray radiance) are both kept.
// Grouping is by class name, so the same module reads code before and after P1.
import { GI_SCREEN_RAY_CLASS } from "../../../engine/src/shaders/gi/gi_screen.ts";

const NAMES = Object.fromEntries(Object.entries(GI_SCREEN_RAY_CLASS).map(([name, value]) => [value, name]));
const RAYS = 36;
const PROBE_FLOATS = 44;
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function sourceGroup(name) {
  if (name === undefined) {
    return -1;
  }
  if (name.startsWith("screen")) {
    return 0;
  }
  if (name === "environmentMiss") {
    return 2;
  }
  return 1;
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

export function installShots() {
  const renderer = window.rendererDevTools.inspectRenderer();
  const device = renderer.device;
  const screen = () => {
    for (const state of renderer.worldStates.values()) {
      const view = state.gi ? [...state.gi.views.values()][0] : null;
      if (view?.screen) {
        return view.screen;
      }
    }
    return null;
  };
  // Accumulated per tile over the traces read since reset (two frames cover every
  // interleave phase): [screen, world, sky, rays] counts and [screen, world, sky] energy.
  let tiles = null;
  const api = {
    resetRayMap() {
      tiles = null;
    },
    /** Adds the latest trace of every traced tile; returns the tiles filled so far. */
    async addRayMap() {
      const current = screen();
      if (!current) {
        return null;
      }
      const capacity = current.capacity;
      const count = capacity.probeColumns * capacity.probeRows;
      tiles ??= { columns: capacity.probeColumns, rows: capacity.probeRows,
        counts: new Float64Array(count * 4), energy: new Float64Array(count * 3), traced: new Uint8Array(count) };
      const grids = new Float32Array(await readBuffer(device, current.diagnosticResources.probes, 2 * count * PROBE_FLOATS * 4));
      const probes = grids.subarray(current.rawGridRegion * count * PROBE_FLOATS);
      const rays = new Float32Array(await readBuffer(device, current.diagnosticResources.rays));
      let latest = -1;
      for (let tile = 0; tile < count; tile++) {
        if (probes[tile * PROBE_FLOATS + 39] > 0) {
          latest = Math.max(latest, probes[tile * PROBE_FLOATS + 43]);
        }
      }
      let added = 0;
      for (let tile = 0; tile < count; tile++) {
        const at = tile * PROBE_FLOATS;
        if (!(probes[at + 39] > 0) || probes[at + 43] !== latest) {
          continue;
        }
        const slot = current.tracedSlot(tile % capacity.probeColumns, Math.floor(tile / capacity.probeColumns), latest);
        if (slot < 0) {
          continue;
        }
        for (let ray = 0; ray < RAYS; ray++) {
          const i = (slot * RAYS + ray) * 4;
          const group = sourceGroup(NAMES[Math.round(rays[i + 3])]);
          if (group < 0) {
            continue;
          }
          tiles.counts[tile * 4 + group]++;
          tiles.counts[tile * 4 + 3]++;
          tiles.energy[tile * 3 + group] += lum(rays[i], rays[i + 1], rays[i + 2]);
        }
        tiles.traced[tile] = 1;
        added++;
      }
      return { latest, added, filled: tiles.traced.reduce((n, v) => n + v, 0), count };
    },
    /** Per tile [screen, world, sky] count shares (null = not traced), and totals. */
    rayMap() {
      if (!tiles) {
        return null;
      }
      const shares = [];
      const total = [0, 0, 0, 0];
      const energy = [0, 0, 0];
      for (let tile = 0; tile < tiles.traced.length; tile++) {
        const n = tiles.counts[tile * 4 + 3];
        if (!tiles.traced[tile] || n === 0) {
          shares.push(null);
          continue;
        }
        shares.push([0, 1, 2].map((g) => +(tiles.counts[tile * 4 + g] / n).toFixed(3)));
        for (let g = 0; g < 4; g++) {
          total[g] += tiles.counts[tile * 4 + g];
        }
        for (let g = 0; g < 3; g++) {
          energy[g] += tiles.energy[tile * 3 + g];
        }
      }
      const energyTotal = energy[0] + energy[1] + energy[2];
      return {
        columns: tiles.columns,
        rows: tiles.rows,
        shares,
        countShare: { screen: total[0] / total[3], world: total[1] / total[3], sky: total[2] / total[3] },
        energyShare: { screen: energy[0] / energyTotal, world: energy[1] / energyTotal, sky: energy[2] / energyTotal }
      };
    }
  };
  window.giShots = api;
  return { installed: true };
}
