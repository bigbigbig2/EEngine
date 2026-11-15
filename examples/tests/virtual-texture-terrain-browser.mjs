import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";
import { RENDER_DEBUG_VIEW_OPTIONS } from "../../engine/src/debug/RenderDebugView.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(resolve(root, "validation/package.json"));
const { chromium } = require("playwright-core");
const baseline = process.argv.includes("--baseline");
const output = resolve(root, ".local/aerial-rocks-terrain/page-check", baseline ? "before" : "after");
await mkdir(output, { recursive: true });
const session = await launchChrome({
  chromium,
  executablePath: process.env.EENGINE_CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true
});
const page = session.page;
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
});
const report = {
  url: process.env.EENGINE_TERRAIN_URL ?? "http://localhost:5173/modules/virtual-texture-terrain/index.html",
  baseline,
  errors,
  modes: []
};
try {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(report.url, { waitUntil: "domcontentloaded" });
  if (baseline) {
    await page.waitForTimeout(15000);
    report.controls = await page.locator("select").evaluateAll((elements) =>
      elements.map((element) => ({
        label: element.getAttribute("aria-label"),
        value: element.value,
        options: [...element.options].map((option) => option.value)
      }))
    );
    await page.screenshot({ path: resolve(output, "page.png") });
    report.status = "captured";
  } else {
    await page.waitForFunction(() => !!window.virtualTextureTerrainDemo, undefined, { timeout: 180000 });
    const diagnostics = page.locator('[data-directory="诊断与资源"]');
    await diagnostics.locator(":scope > button").click();
    await diagnostics.getByText("画面诊断", { exact: true }).click();
    const view = page.getByRole("combobox", { name: "Renderer 画面", exact: true });
    await view.waitFor();
    const selectView = (mode) =>
      view.selectOption({
        label:
          mode === "none"
            ? "最终着色"
            : RENDER_DEBUG_VIEW_OPTIONS.find((choice) => choice.view === mode).label
      });
    const setCheckbox = async (name, checked) => {
      const input = page.getByRole("checkbox", { name, exact: true });
      // Tweakpane hides the native input and presents its containing label.
      if ((await input.isChecked()) !== checked) await input.locator("..").click();
      assert.equal(await input.isChecked(), checked);
    };
    assert.equal(
      await view.locator("option:checked").textContent(),
      RENDER_DEBUG_VIEW_OPTIONS.find((choice) => choice.view === "vt-fallback-overlay").label
    );
    assert.equal(
      await page.evaluate(() => window.virtualTextureTerrainDemo.report().geometry.debugView),
      "vt-fallback-overlay"
    );
    for (const mode of [
      "none",
      "vt-wanted-mip",
      "vt-actual-mip",
      "vt-fallback",
      "vt-fallback-overlay",
      "vt-pages",
      "base-color",
      "shading-normal",
      "roughness"
    ]) {
      const start = await page.evaluate(
        () => window.virtualTextureTerrainDemo.report().submission.renderedFrameCount
      );
      await selectView(mode);
      await page.waitForFunction(
        ({ mode, start }) => {
          const state = window.virtualTextureTerrainDemo.report();
          return state.geometry.debugView === mode && state.submission.renderedFrameCount > start + 2;
        },
        { mode, start },
        { timeout: 45000 }
      );
      report.modes.push({
        mode,
        renderedFrameCount: await page.evaluate(
          () => window.virtualTextureTerrainDemo.report().submission.renderedFrameCount
        )
      });
      if (["vt-wanted-mip", "vt-pages", "shading-normal"].includes(mode))
        await page.screenshot({ path: resolve(output, `${mode}.png`) });
    }
    await selectView("none");
    await diagnostics.getByText("虚拟纹理", { exact: true }).click();
    await setCheckbox("分页边线", true);
    await page.waitForFunction(
      () => window.virtualTextureTerrainDemo.report().geometry.debugView === "vt-page-overlay"
    );
    await setCheckbox("分页边线", false);
    await setCheckbox("观察窗口", false);
    await page.locator(".vt-inspector").waitFor({ state: "hidden" });
    await setCheckbox("观察窗口", true);
    await page.locator(".vt-inspector").waitFor({ state: "visible" });
    await page.getByRole("button", { name: "隐藏观察窗口", exact: true }).click();
    await page.locator(".vt-inspector").waitFor({ state: "hidden" });
    assert.equal(await page.getByRole("checkbox", { name: "观察窗口", exact: true }).isChecked(), false);
    await setCheckbox("观察窗口", true);
    const source = page.getByRole("combobox", { name: "观察纹理", exact: true });
    const sources = await source
      .locator("option")
      .evaluateAll((options) => options.map((option) => option.value));
    for (const selected of sources) {
      await source.selectOption(selected);
      await page.waitForFunction(
        (selected) => document.querySelector(".vt-atlas-caption")?.getAttribute("data-source") === selected,
        selected,
        { timeout: 15000 }
      );
    }
    await source.selectOption(sources[0]);
    await page.getByRole("spinbutton", { name: "虚拟页 Mip", exact: true }).fill("2");
    await page.getByRole("spinbutton", { name: "虚拟页 Mip", exact: true }).press("Tab");
    await page.waitForFunction(
      () => document.querySelector(".vt-page-caption")?.getAttribute("data-mip") === "2"
    );
    await page.getByRole("spinbutton", { name: "虚拟页 Mip", exact: true }).fill("0");
    await page.getByRole("spinbutton", { name: "虚拟页 Mip", exact: true }).press("Tab");
    await page.getByRole("button", { name: "总览", exact: true }).click();
    await page.waitForTimeout(750);
    await page.getByRole("button", { name: "地形视角", exact: true }).click();
    await selectView("vt-fallback-overlay");
    await page.waitForTimeout(1000);
    const assertLayout = async () => {
      const inspector = await page.locator(".vt-inspector").boundingBox();
      const panel = await page.locator(".example-debug-panel").boundingBox();
      assert.ok(inspector && panel);
      assert.ok(inspector.x + inspector.width <= panel.x, "preview and controls must not overlap");
      assert.ok(
        inspector.y >= 0 && inspector.y + inspector.height <= page.viewportSize().height,
        "preview must fit in the viewport"
      );
    };
    await assertLayout();
    await page.screenshot({ path: resolve(output, "desktop.png") });
    await page.setViewportSize({ width: 900, height: 700 });
    await page.waitForTimeout(750);
    await assertLayout();
    await page.screenshot({ path: resolve(output, "compact.png") });
    report.runtime = await page.evaluate(() => window.virtualTextureTerrainDemo.report());
    assert.equal(report.runtime.devtools.deviceLost, false);
    assert.equal(report.runtime.submission.failedCompletionCount, 0);
    assert.equal(await page.locator(".vt-error").isVisible(), false);
    assert.equal(await page.locator(".example-panel-error").textContent(), "");
    assert.deepEqual(errors, []);
    report.status = "passed";
  }
} catch (error) {
  report.status = "failed";
  report.error = String(error.stack ?? error);
  await page.screenshot({ path: resolve(output, "failure.png") }).catch(() => {});
  process.exitCode = 1;
} finally {
  await writeFile(resolve(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
  await session.close();
  console.log(
    JSON.stringify({ status: report.status, errors: errors.slice(0, 6), error: report.error, output })
  );
}
