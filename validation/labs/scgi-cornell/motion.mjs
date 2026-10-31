import fs from "node:fs/promises";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { createServer, loadConfigFromFile } from "../../../examples/node_modules/vite/dist/node/index.js";
const output =
  ".local/validation/scgi-cornell-motion-" +
  (process.env.QUALITY_WIDTH ?? "1280") +
  "-" +
  (process.env.MOTION_MODE ?? "combined");
await fs.mkdir(output, { recursive: true });
const result = {
  schemaVersion: 1,
  sourceRevision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).trim(),
  workingDiffSha256: createHash("sha256")
    .update(
      execFileSync("git", ["diff", "--", "engine/src", "examples/modules/scgi-cornell-box"], {
        windowsHide: true
      })
    )
    .digest("hex"),
  scope: "Original Cornell exact-scene multi-product quality diagnosis, not a benchmark",
  errors: [],
  runs: []
};
let server, chrome;
try {
  const loaded = await loadConfigFromFile(
    { command: "serve", mode: "development" },
    resolve("examples/modules/scgi-cornell-box/vite.config.ts")
  );
  server = await createServer({
    ...loaded.config,
    configFile: false,
    server: {
      ...loaded.config.server,
      host: "127.0.0.1",
      port: 5193,
      strictPort: true,
      watch: null,
      hmr: false,
      open: false
    }
  });
  await server.listen();
  chrome = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1"]
  });
  const page = chrome.page;
  const root = resolve(".").replaceAll("\\", "/");
  page.on("pageerror", (e) => result.errors.push(e.stack ?? e.message));
  page.on("console", (m) => {
    if (m.type() === "error") result.errors.push(m.text());
  });
  const instrument = `
import { ScgiRuntime as DiagRuntime } from "/@fs/${root}/engine/src/render/gi/ScgiRuntime.ts";
import { unpackScgiIrradiance as diagUnpack } from "/@fs/${root}/engine/src/render/gi/ScgiAbi.ts";
import { NativeSurface as DiagSurface } from "/@fs/${root}/engine/src/render/surface/NativeSurface.ts";
let diagHdr;
const originalSurface = DiagSurface.prototype.encode;
DiagSurface.prototype.encode = function (e) {
  diagHdr = this.hdr;
  return originalSurface.call(this, e);
};
let diagTx;
const diagEncode = DiagRuntime.prototype.encode;
DiagRuntime.prototype.encode = function (tx) {
  diagTx = tx;
  return diagEncode.call(this, tx);
};
async function diagRead(buffer) {
  const device = renderer.device,
    read = device.createBuffer({
      size: buffer.size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
  const e = device.createCommandEncoder();
  e.copyBufferToBuffer(buffer, 0, read, 0, buffer.size);
  device.queue.submit([e.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const data = read.getMappedRange().slice(0);
  read.unmap();
  read.destroy();
  return data;
}
function diagHalf(x) {
  const s = x >>> 15 ? -1 : 1,
    e = (x >>> 10) & 31,
    m = x & 1023;
  return s * (e === 0 ? (2 ** -14 * m) / 1024 : e === 31 ? Infinity : 2 ** (e - 15) * (1 + m / 1024));
}
async function diagTexture(texture) {
  const width = texture.width,
    height = texture.height,
    bytesPerRow = Math.ceil((width * 8) / 256) * 256;
  const read = renderer.device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const e = renderer.device.createCommandEncoder();
  e.copyTextureToBuffer({ texture }, { buffer: read, bytesPerRow }, [width, height]);
  renderer.device.queue.submit([e.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const u = new Uint16Array(read.getMappedRange()),
    f = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width * 4; x++) f[y * width * 4 + x] = diagHalf(u[(y * bytesPerRow) / 2 + x]);
  read.unmap();
  read.destroy();
  return { width, height, f };
}
function diagImage(width, height, pixel) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d"),
    image = ctx.createImageData(width, height);
  for (let i = 0; i < width * height; i++) {
    const c = pixel(i);
    for (let k = 0; k < 3; k++) image.data[i * 4 + k] = Math.round(Math.max(0, Math.min(1, c[k])) * 255);
    image.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL("image/png").split(",")[1];
}
async function diagSnapshot(images = false) {
  await renderer.device.queue.onSubmittedWorkDone();
  const tx = diagTx,
    p = tx.publication,
    plan = tx.workset.plan;
  const wu = new Uint32Array(await diagRead(p.world.buffer)),
    wf = new Float32Array(wu.buffer),
    su = new Uint32Array(await diagRead(p.privateScratch.buffer));
  if(p.anchors.length!==1||p.candidateWorldField.segments.length!==1)throw Error("Motion lab requires a single screen segment");
  const a = new Uint32Array(await diagRead(p.anchors[0].buffer)),
    af = new Float32Array(a.buffer),
    field = new Uint32Array(await diagRead(p.candidateWorldField.segments[0].buffer));
  const K = plan.profile.patches,
    pb = plan.world.ranges.patches.offset / 4,
    cb = plan.world.ranges.cacheState.offset / 4;
  const patches = [],
    faults = {};
  let aValid = 0,
    fValid = 0,
    fZero = 0,
    sum = 0;
  const slots = {};
  for (let i = 0; i < K; i++) {
    if (!wu[cb + i * 4 + 3]) continue;
    const at = pb + i * 76;
    const record = {
      slot: i,
      position: Array.from(wf.slice(at, at + 3)),
      normal: Array.from(wf.slice(at + 4, at + 7)),
      identity: Array.from(wu.slice(at + 8, at + 20)),
      cascade: wu[at + 21],
      lifetime: wu[at + 23],
      real: wu[at + 24],
      effective: wu[at + 39],
      a0: Array.from(wf.slice(at + 40, at + 52)),
      a2: Array.from(wf.slice(at + 52, at + 64)),
      rank: wu[at + 68],
      fault: wu[at + 70],
      generation: wu[at + 23],
      transport: wu[at + 31],
      dirty: wu[cb + i * 4 + 1],
    };
    patches.push(record);
    faults[record.fault] = (faults[record.fault] ?? 0) + 1;
  }
  const values = new Float32Array(plan.halfPixels * 3);
  for (let i = 0; i < plan.halfPixels; i++) {
    if (af[i * 16 + 3] === 1) aValid++;
    const flags = field[i * 16 + 11],
      slot = a[i * 16 + 12];
    const stats = (slots[slot] ??= { anchors: 0, field: 0, zero: 0, luma: 0 });
    if (af[i * 16 + 3] === 1) stats.anchors++;
    if ((flags & 3) !== 3) continue;
    fValid++;
    stats.field++;
    const scale = 2 ** (((flags >>> 2) & 255) - 126),
      c = diagUnpack(field.subarray(i * 16, i * 16 + 8), scale);
    const n = af.subarray(i * 16 + 4, i * 16 + 7);
    for (let k = 0; k < 3; k++)
      values[i * 3 + k] = Math.max(
        0,
        0.28209479177387814 * c[k] +
          0.4886025119029199 * (n[0] * c[3 + k] + n[1] * c[6 + k] + n[2] * c[9 + k]),
      );
    const luma = 0.2126 * values[i * 3] + 0.7152 * values[i * 3 + 1] + 0.0722 * values[i * 3 + 2];
    if (luma < 1e-6) {
      fZero++;
      stats.zero++;
    }
    sum += luma;
    stats.luma += luma;
  }
  const probes = [];
  for (let y = 16; y < plan.halfHeight - 16; y += 4)
    for (let x = 16; x < plan.halfWidth - 16; x += 4) {
      const i = y * plan.halfWidth + x;
      if (af[i * 16 + 3] === 1)
        probes.push({
          i,
          p: Array.from(af.subarray(i * 16, i * 16 + 3)),
          slot: a[i * 16 + 12],
          v: Array.from(values.subarray(i * 3, i * 3 + 3)),
        });
    }
  const noise = [];
  for (let y = 2; y < plan.halfHeight - 2; y += 2)
    for (let x = 2; x < plan.halfWidth - 2; x += 2) {
      const i = y * plan.halfWidth + x;
      const hood = [i - 1, i + 1, i - plan.halfWidth, i + plan.halfWidth];
      if (
        (field[i * 16 + 11] & 3) !== 3 ||
        hood.some((j) => (field[j * 16 + 11] & 3) !== 3 || a[j * 16 + 12] !== a[i * 16 + 12])
      )
        continue;
      let mean = 0;
      for (const j of hood)
        mean +=
          (0.2126 * values[j * 3] + 0.7152 * values[j * 3 + 1] + 0.0722 * values[j * 3 + 2]) * 0.25;
      const center = 0.2126 * values[i * 3] + 0.7152 * values[i * 3 + 1] + 0.0722 * values[i * 3 + 2];
      if (mean > 0.03) noise.push(Math.abs(center - mean) / mean);
    }
  noise.sort((a, b) => a - b);
  const info = {
    spatialHighFrequency: {
      samples: noise.length,
      p50: noise[Math.floor(noise.length * 0.5)],
      p95: noise[Math.floor(noise.length * 0.95)],
    },
    probes,
    frame: renderer.frame_count,
    queryRevision: renderer.worldStates.get(scene).scgi.queryRevision,
    epochs: Array.from(wu.slice(0, 8)),
    counters: Array.from(
      su.slice(
        plan.scratch.ranges.cacheControl.offset / 4,
        plan.scratch.ranges.cacheControl.offset / 4 + 64,
      ),
    ),
    aValid,
    fValid,
    fZero,
    mean: sum / Math.max(1, fValid),
    support: {
      misses: su[plan.scratch.ranges.filterControl.offset / 4 + 2],
      recovered: su[plan.scratch.ranges.filterControl.offset / 4 + 3],
    },
    slots,
    patches,
  };
  if (images) {
    info.images = {
      field: diagImage(plan.halfWidth, plan.halfHeight, (i) =>
        [values[i * 3], values[i * 3 + 1], values[i * 3 + 2]].map((x) => x / (1 + x)),
      ),
      coverage: diagImage(plan.halfWidth, plan.halfHeight, (i) =>
        af[i * 16 + 3] !== 1 ? [0, 0, 0] : (field[i * 16 + 11] & 3) === 3 ? [0, 1, 0] : [1, 0, 0],
      ),
      fieldZero: diagImage(plan.halfWidth, plan.halfHeight, (i) =>
        (field[i * 16 + 11] & 3) !== 3
          ? [0.5, 0, 0.5]
          : Math.max(...values.subarray(i * 3, i * 3 + 3)) < 1e-6
            ? [1, 0, 0]
            : [0, 1, 0],
      ),
    };
  }
  return info;
}
window.__quality = {
  async stopRaf() {
    cancelAnimationFrame(raf);
    await frameTask;
    cameraDirty = false;
  },
  async run(n, images = false) {
    await window.__scgiCornell.frames(n);
    return diagSnapshot(images);
  },
  async mode(view, diagnostic = 0, aa = false) {
    globalThis.__scgiDiagMode = diagnostic;
    element("view").value = view;
    temporalRequested = aa;
    applySettings();
    await frames(2);
    return diagSnapshot(false);
  },
  async tickPose(x, y, z, images) {
    let answer;
    await enqueue(async () => {
      camera.position.set(x, y, z);
      orbit.target.set(0, 7, 0);
      camera.lookAt({ x: 0, y: 7, z: 0 });
      camera.update();
      orbit.update(0);
      cameraDirty = false;
      await draw();
      const info = await diagSnapshot(images);
      const hdr = await diagTexture(diagHdr);
      if(element("view").value==="availability"){
        let valid=0,invalid=0;for(let i=0;i<hdr.f.length;i+=4){if(hdr.f[i]>.7&&hdr.f[i+1]<.1)invalid++;else if(hdr.f[i+1]>.7&&hdr.f[i]<.1)valid++;}
        info.nativeAvailability={valid,invalid};
      }
      info.raw = diagImage(hdr.width, hdr.height, (i) =>
        Array.from(hdr.f.subarray(i * 4, i * 4 + 3)).map((x) => x / (1 + x)),
      );
      answer = info;
    });
    return answer;
  },
  report: () => report(),
  dispose: () => window.__scgiCornell.dispose(),
};
`;
  await page.route("**/modules/scgi-cornell-box/main.ts", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()) + instrument });
  });
  const width = Number(process.env.QUALITY_WIDTH ?? 1280);
  await page.setViewportSize({ width, height: (width * 9) / 16 });
  await page.goto("http://127.0.0.1:5193/modules/scgi-cornell-box/index.html?paused", {
    waitUntil: "domcontentloaded"
  });
  await page.waitForFunction(
    () => {
      const r = window.__scgiCornell?.report();
      if (r?.failure) throw Error(r.failure);
      return r?.ready;
    },
    null,
    { timeout: 180000 }
  );
  await page
    .locator("#panel,#pipeline-panel")
    .evaluateAll((xs) => xs.forEach((x) => (x.style.visibility = "hidden")));
  await page.evaluate(() => window.__quality.stopRaf());
  const mode = process.env.MOTION_MODE ?? "combined";
  await page.evaluate((mode) => window.__quality.mode(mode, 0, mode === "combined"), mode);
  await page.evaluate(() => window.__quality.run(128));
  result.initial = await page.evaluate(() => window.__quality.report());
  const angles = Array.from({ length: 90 }, (_, i) => (Math.sin((i / 89) * Math.PI * 2) * Math.PI) / 9);
  for (let i = 0; i < angles.length; i++) {
    const angle = angles[i],
      distance = 30 - 18 * Math.sin((i / 89) * Math.PI);
    const data = await page.evaluate(({ x, y, z, images }) => window.__quality.tickPose(x, y, z, images), {
      x: Math.sin(angle) * distance,
      y: 10 + 3 * Math.sin(angle * 2),
      z: Math.cos(angle) * distance,
      images: i % 10 === 0 || i === 89
    });
    if (i % 10 === 0 || i === 89) {
      for (const [key, base64] of Object.entries(data.images))
        await fs.writeFile(output + "/" + i + "-" + key + ".png", Buffer.from(base64, "base64"));
      await fs.writeFile(output + "/" + i + "-raw.png", Buffer.from(data.raw, "base64"));
      await page.screenshot({ path: output + "/" + i + "-display.png" });
    }
    delete data.images;
    delete data.raw;
    if (result.runs.length)
      assert.equal(data.frame, result.runs.at(-1).frame + 1, "exactly one submitted frame per camera pose");
    // Per-frame samples are separate files: 1080p float diagnostics exceed
    // V8's single-string limit when pretty-printed as one aggregate document.
    await fs.writeFile(output + "/" + i + "-data.json", JSON.stringify(data));
    const probes = data.probes;
    delete data.probes;
    result.runs.push({ i, ...data });
    if (i === angles.length - 1) result.returnProbes = probes;
    if (i % 10 === 0)
      console.log(
        JSON.stringify({
          i,
          frame: data.frame,
          coverage: data.fValid / data.aValid,
          mean: data.mean,
          live: data.patches.length,
          replaced: data.counters[30],
          relocated: data.counters[36],
          faults: data.patches.filter((p) => p.fault).length
        })
      );
  }
  result.warmReference = await page.evaluate(() => window.__quality.run(128, true));
  for (const [key, bytes] of Object.entries(result.warmReference.images))
    await fs.writeFile(output + "/reference-" + key + ".png", Buffer.from(bytes, "base64"));
  delete result.warmReference.images;
  await page.screenshot({ path: output + "/reference-display.png" });
  const warm = new Map(result.warmReference.probes.map((p) => [p.i, p]));
  const error = [];
  for (const p of result.returnProbes) {
    const q = warm.get(p.i);
    if (!q || q.slot !== p.slot || Math.hypot(...p.p.map((x, k) => x - q.p[k])) > 0.1) continue;
    const l = (v) => v[0] * 0.2126 + v[1] * 0.7152 + v[2] * 0.0722;
    const reference = l(q.v);
    if (reference > 0.03) error.push(Math.abs(l(p.v) - reference) / reference);
  }
  error.sort((a, b) => a - b);
  result.returnPoseError = {
    samples: error.length,
    p50: error[Math.floor(error.length * 0.5)],
    p95: error[Math.floor(error.length * 0.95)],
    scope: "same pose after motion vs another 128 commits; not path-traced truth"
  };
  delete result.returnProbes;
  await fs.writeFile(output + "/reference-data.json", JSON.stringify(result.warmReference));
  delete result.warmReference.probes;
  result.final = await page.evaluate(() => window.__quality.report());
  assert.equal(result.errors.length, 0, "no page/GPU errors");
  assert.equal(result.runs.length, 90, "complete continuous path");
  assert.ok(
    result.runs.every((r) => r.fValid / r.aValid > 0.98),
    "complete supported motion domain"
  );
  result.passed = true;
} catch (error) {
  result.failure = error.stack ?? String(error);
  console.error(error);
  process.exitCode = 1;
} finally {
  if (chrome) {
    try {
      await chrome.page.evaluate(() => window.__scgiCornell?.dispose());
    } catch (error) {
      result.errors.push(`diagnostic dispose: ${error.message}`);
      result.passed = false;
      process.exitCode = 1;
    }
  }
  await fs.writeFile(output + "/report.json", JSON.stringify(result, null, 2));
  await chrome?.close();
  await server?.close();
}
