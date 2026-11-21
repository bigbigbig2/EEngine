// Zorah 回到同一机位的 GPU 回归复现：概览收敛 → 全 scope capture → 近景 → 回概览收敛 → 全 scope capture。
// 用法：node validation/labs/zorah-interaction/return-check.mjs <新输出目录> [origin]   （ZORAH_HEADED=1 有头）

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const ts = createRequire(new URL("../../../engine/package.json", import.meta.url))("typescript");
const output = resolve(process.argv[2] ?? "");
const origin = process.argv[3] ?? "http://127.0.0.1:5173";
assert.ok(process.argv[2] && !existsSync(output), "new output directory required");
await fs.mkdir(output, { recursive: true });
const engineFs = "/@fs/" + resolve("engine").replaceAll("\\", "/") + "/";

let browser;
try {
  browser = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: process.env.ZORAH_HEADED !== "1",
    transport: "auto",
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1", ...(origin.startsWith("https:") || (process.env.ZORAH_QUERY ?? "").includes("https") ? ["--ignore-certificate-errors"] : [])]
  });
  const page = browser.page;
  page.setDefaultTimeout(120000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const source = (await fs.readFile(new URL("./performance.ts", import.meta.url), "utf8")).replaceAll("../../../engine/", engineFs);
  await page.route("**/__lab_performance.js", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
    })
  );
  await page.route("**/integrated/zorah-virtual-geometry/main.ts*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body:
        'import { installZorahPerformanceObserver } from "/__lab_performance.js";\n' +
        (await response.text()) +
        "\nwindow.testReturn = { install() { if (renderer) installZorahPerformanceObserver(renderer); return !!renderer; } };\n"
    });
  });
  await page.goto(origin + "/integrated/zorah-virtual-geometry/index.html" + (process.env.ZORAH_QUERY ?? ""));
  await page.waitForFunction(() => window.__zorah?.report().frame > 2 && window.testReturn?.install(), undefined, { timeout: 180000 });

  async function clickAction(name) {
    const button = page.getByRole("button", { name, exact: true });
    for (let attempt = 0; attempt < 6 && !(await button.isVisible().catch(() => false)); attempt++) {
      const marked = await page.evaluate((label) => {
        for (const node of document.querySelectorAll("[data-lab-expand]")) node.removeAttribute("data-lab-expand");
        const target = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
        if (!target) return false;
        const folders = [];
        for (let node = target.parentElement; node; node = node.parentElement) {
          if (node.classList?.contains("tp-fldv") && !node.classList.contains("tp-fldv-expanded")) folders.push(node);
        }
        const title = folders.at(-1)?.querySelector(":scope > .tp-fldv_b");
        if (!title) return false;
        title.setAttribute("data-lab-expand", "1");
        return true;
      }, name);
      if (!marked) break;
      await page.locator("[data-lab-expand]").first().click();
      await page.waitForTimeout(300);
    }
    await button.click();
  }
  const state = () =>
    page.evaluate(() => {
      const r = window.__zorah.report();
      const s = r.streaming;
      const products = s?.products ?? [];
      const sum = (key) => products.reduce((total, p) => total + (p[key] ?? 0), 0);
      return {
        refinement: r.refinement?.phase,
        pendingModels: r.publication?.worlds?.[0]?.pendingModels,
        pending: s?.scheduler?.pending ?? 0,
        staged: s?.scheduler?.staged ?? 0,
        work: s?.workStatus?.header ?? null,
        residentPages: sum("residentPages"),
        residentBytes: sum("residentBytes"),
        heap: s?.residency?.residentClusters ?? null,
        camera: r.camera.position
      };
    });
  async function settle() {
    let consecutive = 0;
    for (const started = Date.now(); Date.now() - started < 600000; ) {
      const s = await state();
      const ok = s.refinement === "view-settled" && s.pending === 0 && s.staged === 0 && s.pendingModels === 0;
      consecutive = ok ? consecutive + 1 : 0;
      if (consecutive >= 5) return s;
      await page.waitForTimeout(1000);
    }
    throw new Error("settle timeout");
  }
  async function capture(label) {
    const settled = await settle();
    await page.waitForTimeout(3000);
    const doc = await page.evaluate((name) => window.testGpuCaptureFull(name), label);
    await fs.writeFile(resolve(output, label + "-gpu-all.json"), JSON.stringify(doc));
    const names = new Map(doc.scopeNames.map((scope) => [scope.id, scope.name]));
    const middle = doc.frames[Math.floor(doc.frames.length / 2)];
    const by = new Map();
    for (const timing of middle.timings) {
      if (!names.has(timing.scopeId) || timing.status !== "available") continue;
      const entry = by.get(timing.scopeId) ?? { n: 0, ms: 0, busy: 0 };
      entry.n++;
      entry.ms += timing.durationMs;
      entry.busy += timing.durationMs > 0.2 ? 1 : 0;
      by.set(timing.scopeId, entry);
    }
    const row = { label, settled, scopes: Object.fromEntries([...by].sort((a, b) => b[1].ms - a[1].ms).slice(0, 8).map(([id, v]) => [`${id} ${names.get(id)}`, { n: v.n, busy: v.busy, ms: Number(v.ms.toFixed(2)) }])) };
    await fs.writeFile(resolve(output, label + ".json"), JSON.stringify(row, null, 2));
    console.log(JSON.stringify({ label, residentPages: settled.residentPages, heap: settled.heap?.usedDescriptors, clusters: settled.work?.selectedClusters, scopes: row.scopes }));
  }
  await capture("overview-first");
  await clickAction("近景细节");
  await settle();
  await clickAction("主体概览");
  await capture("overview-return");
} finally {
  await browser?.close();
}
