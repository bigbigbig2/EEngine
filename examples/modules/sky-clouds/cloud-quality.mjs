// Cloud image-quality test for Sky & Clouds in real Chrome/WebGPU.
//
// Measures, on a zoomed sky view, how blurry / flickery / jittery the clouds
// are and how much GPU time they cost, then writes a JSON report plus PNGs
// (frame, flicker heat map, 4× zoom) per scenario.
//
// Usage (from examples/, dev server running on 5173 or 5193):
//   node modules/sky-clouds/cloud-quality.mjs --label baseline
//   node modules/sky-clouds/cloud-quality.mjs --label after-fix --compare baseline
// Env: EENGINE_EXAMPLES_URL (default http://127.0.0.1:5173), EENGINE_CHROME_PATH,
//      EENGINE_HEADLESS=0 to watch the browser.
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const { values: args } = parseArgs({
  options: {
    label: { type: "string", default: "current" },
    compare: { type: "string" },
    fov: { type: "string", default: "25" },
    frames: { type: "string", default: "48" },
    settle: { type: "string", default: "90" },
    "no-ablations": { type: "boolean", default: false },
    // JSON merged into the weather input before measuring, e.g. '{"marchJitter":false}'.
    weather: { type: "string" },
    "wind-ablations": { type: "boolean", default: false },
    motion: { type: "boolean", default: false },
    only: { type: "string" },
    view: { type: "string", default: "sky" }
  }
});

const root = fileURLToPath(new URL("../../../", import.meta.url));
const require = createRequire(new URL("../../../validation/package.json", import.meta.url));
const { chromium } = require("playwright-core");
const output = resolve(root, ".local/showcase/sky-clouds/quality", args.label);
await mkdir(output, { recursive: true });
const base = process.env.EENGINE_EXAMPLES_URL ?? "http://127.0.0.1:5173";
const session = await launchChrome({
  chromium,
  executablePath: process.env.EENGINE_CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: process.env.EENGINE_HEADLESS !== "0"
});
const page = await session.context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
let report = null;
try {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(`${base}/modules/sky-clouds/index.html?devtools=0`);
  await page.waitForFunction(() => document.querySelector("#loading.complete") && window.skyCloudsDemo, undefined, {
    timeout: 240000
  });
  await page.evaluate(() => window.skyCloudsDemo.hidePanel(true));
  if (args.weather) {
    await page.evaluate((input) => window.skyCloudsDemo.environment().weather.configure(JSON.parse(input)), args.weather);
  }
  const adapter = await page.evaluate(async () => {
    const a = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    return a ? { vendor: a.info.vendor, architecture: a.info.architecture } : null;
  });
  report = await page.evaluate(
    (options) => window.skyCloudsDemo.measureClouds(options),
    {
      fovDegrees: Number(args.fov),
      frames: Number(args.frames),
      settleFrames: Number(args.settle),
      ablations: !args["no-ablations"],
      windAblations: args["wind-ablations"],
      motion: args.motion,
      only: args.only ? args.only.split(",") : undefined,
      view: args.view,
      gpu: true,
      images: true
    }
  );
  report.adapter = adapter;
  report.label = args.label;
  report.weatherOverride = args.weather ? JSON.parse(args.weather) : null;
  for (const scenario of report.scenarios) {
    for (const [kind, url] of Object.entries(scenario.images ?? {})) {
      const file = resolve(output, `${scenario.name}-${kind}.png`);
      await writeFile(file, Buffer.from(url.split(",")[1], "base64"));
      scenario.images[kind] = file;
    }
  }
  await writeFile(resolve(output, "report.json"), JSON.stringify({ ...report, errors }, null, 2));
  printTable(report);
  if (args.compare) await compare(args.compare, report);
  console.log(`\n报告与图片: ${output}`);
} catch (error) {
  await page.screenshot({ path: resolve(output, "failure.png") }).catch(() => {});
  console.error(error);
  process.exitCode = 1;
} finally {
  if (errors.length) console.error("page errors:", errors);
  await session.close?.();
  await session.browser?.close?.();
}

function printTable(value) {
  console.log(`\n云质量测试 · ${value.label} · ${value.adapter?.vendor ?? "?"} ${value.adapter?.architecture ?? ""}`);
  console.log(
    `输出 ${value.output?.output?.join("×")} · 内部 ${value.output?.internal?.join("×")} · FOV ${value.fovDegrees}° · 裁剪 ${value.crop.width}×${value.crop.height}`
  );
  console.table(
    Object.fromEntries(
      value.scenarios.map((s) => [
        s.label,
        {
          "闪烁 mean": s.flicker.mean,
          "闪烁 p95": s.flicker.p95,
          "帧间差": s.frameDelta.mean,
          "抖动 mean": s.jitter.mean,
          "抖动 p95": s.jitter.p95,
          "梯度": s.sharpness.gradient,
          "1px 细节": s.sharpness.band1px,
          "4px 细节": s.sharpness.band4px,
          "细节比": s.sharpness.fineToCoarse,
          "条纹 天空": s.stripes?.sky,
          "条纹 云": s.stripes?.cloud,
          "云像素": s.cloudCoverage,
          FPS: s.fps
        }
      ])
    )
  );
  if (value.gpu) {
    console.log(`GPU 命令 mean ${value.gpu.commandMs?.mean?.toFixed?.(2) ?? "--"} ms · p95 ${value.gpu.commandMs?.p95?.toFixed?.(2) ?? "--"} ms`);
    console.table(value.gpu.passes);
  }
}

async function compare(label, current) {
  let previous;
  try {
    previous = JSON.parse(await readFile(resolve(root, ".local/showcase/sky-clouds/quality", label, "report.json"), "utf8"));
  } catch {
    console.warn(`没有找到对比基线 ${label}`);
    return;
  }
  const rows = {};
  for (const s of current.scenarios) {
    const p = previous.scenarios.find((x) => x.name === s.name);
    if (!p) continue;
    const change = (a, b) => (b === 0 ? "--" : `${(((a - b) / b) * 100).toFixed(0)}%`);
    rows[s.label] = {
      "闪烁": `${p.flicker.mean} → ${s.flicker.mean} (${change(s.flicker.mean, p.flicker.mean)})`,
      "抖动": `${p.jitter.mean} → ${s.jitter.mean} (${change(s.jitter.mean, p.jitter.mean)})`,
      "细节比": `${p.sharpness.fineToCoarse} → ${s.sharpness.fineToCoarse}`,
      FPS: `${p.fps} → ${s.fps}`
    };
  }
  console.log(`\n对比 ${label} → ${current.label}`);
  console.table(rows);
}
