#!/usr/bin/env node
/**
 * Stage 0 White Furnace Energy Conservation Oracle (EEngine Layer 1 Physics Gate).
 *
 * Renders 10 PBR spheres (roughness = [0.05, 0.25, 0.50, 0.75, 1.00] x metallic = [0, 1])
 * plus 2 clearcoat spheres inside a uniform unit-radiance (L = 1.0) environment with
 * albedo = [1, 1, 1], exposure = 1.0, AO/GI/SSSR/Bloom OFF.
 *
 * Reads back exact physical Linear Rec.709 float32 values via ECP v2 `inspect_pixel_full`
 * and `capture_aov_float`, asserting |L_out - 1.0| < 0.02 (2% energy conservation gate).
 *
 * Strictly acquires `.local/gpu-lock.json` for serial GTX 1650 Ti execution.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { REPO_ROOT, loadPlaywright } from "./toolchain-paths.mjs";

const DEFAULT_CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";

function parseArgs(argv) {
  const opts = {
    outDir: path.join(REPO_ROOT, ".local", "validation", "audit-white-furnace"),
    viteUrl: null,
    chrome: process.env.EENGINE_CHROME || DEFAULT_CHROME,
    tolerance: 0.02,
    width: 960,
    height: 600
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") opts.outDir = path.resolve(argv[++i]);
    else if (a === "--vite-url") opts.viteUrl = argv[++i];
    else if (a === "--chrome") opts.chrome = argv[++i];
    else if (a === "--tolerance") opts.tolerance = Number(argv[++i]);
  }
  return opts;
}

async function waitForHttp(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok || r.status === 404) return true;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for Vite server at ${url}`);
}

async function startTempVite() {
  const port = 5279;
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(
    process.platform === "win32" ? "cmd.exe" : "npx",
    process.platform === "win32"
      ? ["/c", "npx", "vite", "--config", "vite.config.ts", "--port", String(port), "--host", "127.0.0.1", "--strictPort", "--force"]
      : ["vite", "--config", "vite.config.ts", "--port", String(port), "--host", "127.0.0.1", "--strictPort", "--force"],
    { cwd: path.join(REPO_ROOT, "examples"), stdio: "ignore" }
  );
  await waitForHttp(url, 25000);
  return {
    url,
    stop() {
      try {
        if (process.platform === "win32" && proc.pid) {
          spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
        } else {
          proc.kill("SIGKILL");
        }
      } catch {
        // ignore
      }
    }
  };
}

function buildWhiteFurnaceHtml() {
  const normRoot = REPO_ROOT.replace(/\\/g, "/").replace(/^[a-z]:/, (m) => m.toUpperCase());
  const engineRoot = `/@fs/${normRoot}/engine/src`;
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>EEngine Stage 0 White Furnace</title></head>
<body style="margin:0;overflow:hidden;background:#000">
<canvas id="c" width="960" height="600" style="width:960px;height:600px;display:block"></canvas>
<script type="module">
import {
  Geometry,
  Mesh,
  PerspectiveCamera,
  Renderer,
  Scene,
  StandardMaterial,
  Texture,
  TextureImage
} from "${engineRoot}/index.ts";
import { attachAgentBridge } from "${engineRoot}/devtools/AgentBridge.ts";
import { Attribute } from "${engineRoot}/geometry/Attribute.ts";
import { GeometryAttribute } from "${engineRoot}/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "${engineRoot}/geometry/GeometryBuilder.ts";
import { Sampler2D } from "${engineRoot}/texture/Sampler2D.ts";

function makeSphere() {
  const cols = 48, rows = 24;
  const pos = [], norm = [], uv = [], idx = [];
  for (let r = 0; r <= rows; r++) {
    const phi = (r / rows) * Math.PI;
    for (let c = 0; c <= cols; c++) {
      const th = (c / cols) * Math.PI * 2;
      const x = Math.sin(phi) * Math.cos(th);
      const y = Math.cos(phi);
      const z = Math.sin(phi) * Math.sin(th);
      pos.push(x, y, z);
      norm.push(x, y, z);
      uv.push(c / cols, r / rows);
    }
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c;
      const b = a + cols + 1;
      if (r > 0) idx.push(a, a + 1, b);
      if (r < rows - 1) idx.push(a + 1, b + 1, b);
    }
  }
  const b = new GeometryBuilder();
  b.name = "WF_Sphere";
  b.index = Attribute.from(new Uint32Array(idx), 1, "index");
  b.addAttribute(Attribute.from(new Float32Array(pos), 3, GeometryAttribute.Position));
  b.addAttribute(Attribute.from(new Float32Array(norm), 3, GeometryAttribute.Normal));
  b.addAttribute(Attribute.from(new Float32Array(uv), 2, GeometryAttribute.Uv0));
  b.ensureNormals();
  b.computeTangents();
  return new Geometry(b.toSourceGeometry({ sourceId: "wf-sphere" }));
}

function makeUnitFurnaceEnv() {
  // Exact 1.0 float16 (0x3c00) across entire 16x16 square octahedral dome (L = 1.0 cd/m^2 uniform)
  const sampler = Sampler2D.uint16(4, 16, 16);
  sampler.data.fill(0x3c00);
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 2; // linear
  return Texture.from(image);
}

async function run() {
  const canvas = document.getElementById("c");
  const context = canvas.getContext("webgpu");
  const renderer = new Renderer({ renderScale: 1 });
  await renderer.initialize({
    context,
    config: {
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false }
    }
  });
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;
  renderer.shadowVisibilityEnabled = false;
  renderer.setPresentationExposure(1.0);

  const scene = new Scene();
  scene.lights.environment = makeUnitFurnaceEnv();
  scene.physical_environment.setSource("authored");
  scene.physical_environment.setSolarEnabled(false);

  const geom = makeSphere();
  const roughnessList = [0.05, 0.25, 0.50, 0.75, 1.00];
  const probes = [];

  // Row 0: Dielectrics (metallic = 0), Row 1: Conductors (metallic = 1), Row 2: Clearcoat
  const specs = [];
  for (let i = 0; i < roughnessList.length; i++) {
    specs.push({ name: "Dielectric_r" + roughnessList[i], r: roughnessList[i], m: 0.0, coat: 0.0, coatR: 0.1, x: (i - 2) * 1.45, y: 1.45 });
    specs.push({ name: "Metal_r" + roughnessList[i], r: roughnessList[i], m: 1.0, coat: 0.0, coatR: 0.1, x: (i - 2) * 1.45, y: 0.0 });
  }
  specs.push({ name: "Clearcoat_smooth_base05", r: 0.5, m: 0.0, coat: 1.0, coatR: 0.05, x: -1.45, y: -1.45 });
  specs.push({ name: "Clearcoat_rough_base05", r: 0.5, m: 0.0, coat: 1.0, coatR: 0.50, x: 0.0, y: -1.45 });
  specs.push({ name: "Clearcoat_metal_base05", r: 0.5, m: 1.0, coat: 1.0, coatR: 0.15, x: 1.45, y: -1.45 });

  for (const s of specs) {
    const mat = new StandardMaterial();
    mat.name = s.name;
    mat.diffuse_color.set(1.0, 1.0, 1.0, 1.0);
    mat.roughness_factor = s.r;
    mat.metallic_factor = s.m;
    mat.clearcoat_factor = s.coat;
    mat.clearcoat_roughness_factor = s.coatR;
    const mesh = Mesh.from(geom, mat);
    mesh.name = s.name;
    mesh.position.set(s.x, s.y, 0.0);
    mesh.localTransform.scale.set(0.48, 0.48, 0.48);
    mesh.updateMatrices();
    scene.add(mesh);
    probes.push(s);
  }

  const camera = new PerspectiveCamera({ fovDegrees: 38, near: 0.1, far: 100, aspect: 960 / 600 });
  camera.position.set(0, 0, 8.2);
  camera.lookAt({ x: 0, y: 0, z: 0 });
  camera.update();

  // Disable auto-exposure for exact unit radiometry
  renderer.setAutoExposure(false, 1.0);
  await renderer.prepare(scene);
  const bridge = attachAgentBridge(renderer, scene, camera);

  // Render 8 clean frames so all resources and exposure buffers settle
  for (let f = 0; f < 8; f++) {
    renderer.render(scene, camera);
    bridge.bindFrame(renderer, scene, camera);
    await renderer.device.queue.onSubmittedWorkDone();
    await new Promise((r) => requestAnimationFrame(r));
  }

  // Project each sphere's center & rim into UV and probe via ECP v2 inspect_pixel_full
  camera.update();
  const vp = camera.viewProjectionMatrix;
  const projectUv = (wx, wy, wz) => {
    const cx = vp[0] * wx + vp[4] * wy + vp[8] * wz + vp[12];
    const cy = vp[1] * wx + vp[5] * wy + vp[9] * wz + vp[13];
    const cw = vp[3] * wx + vp[7] * wy + vp[11] * wz + vp[15];
    return [(cx / cw) * 0.5 + 0.5, 0.5 - (cy / cw) * 0.5];
  };

  const bgProbe = await bridge.invoke("visual", "inspect_pixel_full", { u: 0.03, v: 0.03 });
  const sphereResults = [];
  for (const s of probes) {
    const [uc, vc] = projectUv(s.x, s.y, 0.48); // front center (N dot V ~ 1.0)
    const [ug, vg] = projectUv(s.x + 0.36, s.y, 0.31); // grazing angle (N dot V ~ 0.65)
    const center = await bridge.invoke("visual", "inspect_pixel_full", { u: uc, v: vc });
    const grazing = await bridge.invoke("visual", "inspect_pixel_full", { u: ug, v: vg });
    sphereResults.push({ spec: s, center, grazing });
  }

  const hdrStats = await bridge.invoke("visual", "capture_aov_float", {
    channels: ["linear_hdr", "albedo", "roughness_metallic"],
    includeBinary: false
  });
  const health = await bridge.invoke("session", "health", {});
  window.__WF_RESULT__ = { bgProbe, sphereResults, hdrStats, health };
}

run().catch((err) => {
  window.__WF_ERROR__ = String(err?.stack || err);
});
</script>
</body>
</html>`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });

  // Acquire global exclusive GPU lock before touching WebGPU
  const lock = await acquireGpuLock({
    repoRoot: REPO_ROOT,
    owner: "white-furnace-audit",
    waitMs: 120_000
  });

  let tempVite = null;
  let browser = null;
  try {
    let baseUrl = opts.viteUrl;
    if (!baseUrl) {
      tempVite = await startTempVite();
      baseUrl = tempVite.url;
    }

    const { chromium } = await loadPlaywright();
    browser = await chromium.launch({
      headless: true,
      executablePath: fs.existsSync(opts.chrome) ? opts.chrome : undefined,
      args: [
        "--force-device-scale-factor=1",
        "--force-high-performance-gpu",
        "--enable-webgpu-developer-features",
        "--enable-unsafe-webgpu"
      ]
    });
    const page = await browser.newPage({ viewport: { width: opts.width, height: opts.height } });
    const consoleErrors = [];
    page.on("pageerror", (e) => consoleErrors.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text());
    });

    const targetUrl = `${baseUrl}/__audit_white_furnace__.html`;
    await page.route(targetUrl, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: buildWhiteFurnaceHtml()
      });
    });

    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    try {
      await page.waitForFunction(
        () => Boolean(window.__WF_RESULT__ || window.__WF_ERROR__),
        null,
        { timeout: 45_000 }
      );
    } catch (waitErr) {
      throw new Error(`White furnace timed out. Console errors:\n${consoleErrors.join("\n")}\n${waitErr}`);
    }

    const err = await page.evaluate(() => window.__WF_ERROR__ || null);
    if (err) {
      throw new Error(`White furnace page error:\n${err}`);
    }

    const raw = await page.evaluate(() => window.__WF_RESULT__);
    const pngPath = path.join(opts.outDir, "white_furnace.png");
    await page.screenshot({ path: pngPath });

    // Evaluate strict energy conservation gate against exact physical unit dome L = 1.0 cd/m^2
    const bgRgb = raw.bgProbe.hdrPreTaaRec709CdM2.slice(0, 3);
    const bgLuma = 0.2126 * bgRgb[0] + 0.7152 * bgRgb[1] + 0.0722 * bgRgb[2];
    const expectedLuma = 1.0;
    const rows = [];
    let maxAbsError = 0;
    let maxGainError = 0;
    let maxLossError = 0;
    let failCount = 0;

    for (const item of raw.sphereResults) {
      const cRgb = item.center.hdrPreTaaRec709CdM2.slice(0, 3);
      const gRgb = item.grazing.hdrPreTaaRec709CdM2.slice(0, 3);
      const cLuma = 0.2126 * cRgb[0] + 0.7152 * cRgb[1] + 0.0722 * cRgb[2];
      const gLuma = 0.2126 * gRgb[0] + 0.7152 * gRgb[1] + 0.0722 * gRgb[2];
      const cErr = cLuma - expectedLuma;
      const gErr = gLuma - expectedLuma;
      const worst = Math.max(Math.abs(cErr), Math.abs(gErr));
      maxAbsError = Math.max(maxAbsError, worst);
      maxGainError = Math.max(maxGainError, Math.max(0, cErr, gErr));
      maxLossError = Math.max(maxLossError, Math.max(0, -cErr, -gErr));
      const pass = worst <= opts.tolerance;
      if (!pass) failCount++;
      rows.push({
        name: item.spec.name,
        roughness: item.spec.r,
        metallic: item.spec.m,
        clearcoat: item.spec.coat,
        centerRgb: cRgb.map((n) => Number(n.toFixed(5))),
        centerLuma: Number(cLuma.toFixed(5)),
        centerDelta: Number(cErr.toFixed(5)),
        grazingRgb: gRgb.map((n) => Number(n.toFixed(5))),
        grazingLuma: Number(gLuma.toFixed(5)),
        grazingDelta: Number(gErr.toFixed(5)),
        status: pass ? "PASS" : "FAIL"
      });
    }

    const report = {
      stage: "Stage 0: White Furnace Energy Conservation Oracle",
      gateTolerance: opts.tolerance,
      passed: failCount === 0 && consoleErrors.length === 0 && raw.health?.ok === true,
      backgroundRgb: bgRgb.map((n) => Number(n.toFixed(5))),
      backgroundLuma: Number(bgLuma.toFixed(5)),
      maxAbsError: Number(maxAbsError.toFixed(5)),
      maxEnergyGain: Number(maxGainError.toFixed(5)),
      maxEnergyLoss: Number(maxLossError.toFixed(5)),
      failCount,
      totalSpheres: rows.length,
      spheres: rows,
      hdrStats: raw.hdrStats?.channels?.linear_hdr?.stats ?? null,
      health: raw.health,
      consoleErrors,
      screenshotPng: pngPath
    };

    const reportPath = path.join(opts.outDir, "white_furnace_report.json");
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (tempVite) tempVite.stop();
    lock.release();
  }
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
