// In-page capture for the GI world V4 M5 / M6 root-cause audit (sky-trace-audit.mjs).
// Probe rays of the frame just rendered (setup position / normal, drawn direction and
// importance weight, class, radiance) and the probe SH irradiance of the raw and the
// far-filtered grid, returned as base64 Float32 records.
import { GI_SCREEN_ABI, GI_SCREEN_PROBE_REGIONS as REGION } from "../../../engine/src/shaders/gi_screen.ts";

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
      return base64(Float32Array.from(out));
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
