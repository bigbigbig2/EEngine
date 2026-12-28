import {requireScopedAuthorization} from "../../execution-authorization.mjs";
// Browser session for proving-ground cases: one Vite server rooted at examples/ (COOP/COEP from the gi-lab
// config, which serves every example) and one Chrome with real WebGPU. Frames are advanced explicitly by the
// case adapter; every step awaits GPU completion so async feedback (VSM page demand, streaming) progresses.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const VITE = pathToFileURL(resolve(REPO_ROOT, "examples/node_modules/vite/dist/node/index.js")).href;
const PLAYWRIGHT = pathToFileURL(resolve(REPO_ROOT, "validation/node_modules/playwright-core/index.mjs")).href;
const BROWSER = pathToFileURL(resolve(REPO_ROOT, "tools/gpu-oracle/browser.mjs")).href;
export const DEFAULT_CHROME = process.env.EENGINE_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
// Same flags as validation/labs/host/lab-host.mjs: DPR 1, discrete GPU, unquantised timestamps.
const CHROME_ARGS = ["--force-device-scale-factor=1", "--force-high-performance-gpu", "--enable-webgpu-developer-features"];

export async function openSession({ viewport = [1920, 1080], headed = false, port = 0, chrome = DEFAULT_CHROME } = {}) {
  requireScopedAuthorization(REPO_ROOT);
  const { createServer } = await import(VITE);
  const { chromium } = await import(PLAYWRIGHT);
  const { launchChrome } = await import(BROWSER);
  const t0 = Date.now();
  const server = await createServer({
    configFile: resolve(REPO_ROOT, "examples/vite.config.ts"),
    clearScreen: false,
    logLevel: "warn",
    server: { host: "127.0.0.1", port, strictPort: false, hmr: false, watch: null }
  });
  let launched;
  try {
    await server.listen();
    launched = await launchChrome({ chromium, executablePath: chrome, headless: !headed, transport: "cdp", extraArgs: CHROME_ARGS });
    await launched.page.setViewportSize({ width: viewport[0], height: viewport[1] });
  } catch (error) {
    try { await launched?.close(); } finally {
      server.httpServer?.closeAllConnections?.();
      await Promise.race([server.close(), new Promise((r) => setTimeout(r, 3000))]);
    }
    throw error;
  }
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const page = launched.page;
  const consoleErrors = [];
  page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text().slice(0, 400)); });
  page.on("pageerror", (err) => consoleErrors.push(String(err?.message ?? err).slice(0, 400)));
  return {
    origin,
    page,
    consoleErrors,
    chromeVersion: launched.chromeVersion,
    startupMs: Date.now() - t0,
    async ecp(domain, action, args = {}) {
      return page.evaluate(async ({ d, a, p }) => {
        const bridge = globalThis.__EENGINE_ECP__;
        if (!bridge) throw new Error("__EENGINE_ECP__ is not attached (page needs ?ecp=1 and one rendered frame)");
        return bridge.invoke(d, a, p);
      }, { d: domain, a: action, p: args });
    },
    async close() {
      try { await launched.close(); } finally {
        server.httpServer?.closeAllConnections?.();
        await Promise.race([server.close(), new Promise((r) => setTimeout(r, 3000))]);
      }
    }
  };
}

/**
 * Read several AOV channels in ONE readback call (one queue-idle wait, one pre-exposure read). Float channels
 * decode to { data, stride }; the uint32 probe channel decodes to { words }.
 */
export async function captureChannels(session, names, { float32 = true, includeBinary = true } = {}) {
  const res = await session.ecp("visual", "capture_aov_float", { channels: names, float32, includeBinary });
  const { channels, ...meta } = res;
  const out = {};
  for (const name of names) {
    const c = channels?.[name];
    if (!c || !c.available) { out[name] = { available: false, reason: c?.reason ?? "missing", meta }; continue; }
    if (!includeBinary) {
      out[name] = { available: true, width: c.width, height: c.height, components: c.components ?? 4, colorSpace: c.colorSpace, probe: c.probe ?? null, meta };
      continue;
    }
    const bytes = Buffer.from(c.dataBase64, "base64");
    if (c.dtype === "uint32") {
      const words = new Uint32Array(bytes.byteLength / 4);
      new Uint8Array(words.buffer).set(bytes);
      out[name] = { available: true, width: c.width, height: c.height, components: c.components ?? 1, words, probe: c.probe ?? null, meta };
      continue;
    }
    let data;
    if (c.dtype === "float16") {
      const half = new Uint16Array(bytes.byteLength / 2);
      new Uint8Array(half.buffer).set(bytes);
      data = new Float32Array(half.length);
      for (let i = 0; i < half.length; i++) data[i] = halfToFloat(half[i]);
    } else {
      data = new Float32Array(bytes.byteLength / 4);
      new Uint8Array(data.buffer).set(bytes);
    }
    const stride = data.length / (c.width * c.height);
    if (!Number.isInteger(stride)) throw new Error(`capture ${name}: ${data.length} floats do not tile ${c.width}x${c.height}`);
    out[name] = { available: true, width: c.width, height: c.height, stride, data, colorSpace: c.colorSpace, probe: c.probe ?? null, meta };
  }
  return out;
}

function halfToFloat(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
  if (e === 0) return s * f * 2 ** -24;
  if (e === 31) return f ? NaN : s * Infinity;
  return s * (1 + f / 1024) * 2 ** (e - 15);
}

/** Read one integer AOV channel (e.g. sun_shadow_probe) as raw Uint32 words. */
export async function captureRaw(session, channel) {
  const res = await session.ecp("visual", "capture_aov_float", { channel });
  const c = res.channels?.[channel];
  if (!c || !c.available) return { available: false, reason: c?.reason ?? "missing" };
  const bytes = Buffer.from(c.dataBase64, "base64");
  const words = new Uint32Array(bytes.byteLength / 4);
  new Uint8Array(words.buffer).set(bytes);
  return { available: true, width: c.width, height: c.height, words, probe: c.probe ?? null };
}

/** Read one float AOV channel as Float32Array with its per-pixel stride. */
export async function captureChannel(session, channel) {
  const res = await session.ecp("visual", "capture_aov_float", { channel, float32: true });
  const c = res.channels?.[channel];
  if (!c || !c.available) return { available: false, reason: c?.reason ?? "missing", meta: res };
  const bytes = Buffer.from(c.dataBase64, "base64");
  const data = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const stride = data.length / (c.width * c.height);
  if (!Number.isInteger(stride)) throw new Error(`capture ${channel}: ${data.length} floats do not tile ${c.width}x${c.height}`);
  return { available: true, width: c.width, height: c.height, stride, data: Float32Array.from(data), colorSpace: c.colorSpace, probe: c.probe ?? null, meta: res };
}

export function pick(channel, components) {
  const { data, stride, width, height } = channel;
  const out = new Float32Array(width * height * components.length);
  for (let i = 0; i < width * height; i++) for (let k = 0; k < components.length; k++) out[i * components.length + k] = data[i * stride + components[k]];
  return out;
}

/**
 * Export shadow-casting triangles (world space) and sun state from the live page scene. Runs in the page so
 * the oracle sees exactly the geometry the engine rendered this frame.
 */
export async function exportSceneForOracle(session) {
  const res = await session.page.evaluate(() => {
    const bridge = globalThis.__EENGINE_ECP__;
    const scene = bridge?.scene;
    if (!scene) throw new Error("bridge has no bound scene");
    const parts = [];
    const meshes = [];
    let floats = 0;
    scene.root.traverse((node) => {
      const geometry = node.geometry;
      if (!geometry || typeof geometry.snapshot !== "function") return;
      if (node.castShadow === false || node.visible === false) return;
      const snap = geometry.snapshot();
      const pos = snap.attributes.get("position");
      if (!pos) return;
      const m = node.worldMatrix, idx = snap.indices, p = pos.data, cc = pos.componentCount;
      const out = new Float32Array(idx.length * 3);
      for (let t = 0; t < idx.length; t++) {
        const v = idx[t] * cc, x = p[v], y = p[v + 1], z = p[v + 2];
        out[t * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
        out[t * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
        out[t * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
      }
      parts.push(out);
      floats += out.length;
      meshes.push({ name: node.name ?? "", triangles: idx.length / 3 });
    });
    const all = new Float32Array(floats);
    let o = 0;
    for (const part of parts) { all.set(part, o); o += part.length; }
    const bytes = new Uint8Array(all.buffer);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    const env = scene.physical_environment;
    const snap = env.snapshot();
    return { base64: btoa(bin), meshes, sunDirection: [...snap.sunDirectionWorld], solarEnabled: env.solarEnabled, source: env.source };
  });
  const bytes = Buffer.from(res.base64, "base64");
  return { triangles: Float32Array.from(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)), meshes: res.meshes, sunDirection: res.sunDirection, solarEnabled: res.solarEnabled, source: res.source };
}
