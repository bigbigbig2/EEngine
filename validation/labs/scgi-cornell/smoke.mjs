import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const output = ".local/validation/scgi-cornell-ui" + (process.env.SCGI_TAG ? "-" + process.env.SCGI_TAG : "");
const sharp = createRequire(new URL("../../../.local/offline-cook-deps/package.json", import.meta.url))(
  "sharp"
);
await mkdir(output, { recursive: true });
const result = {
  passed: false,
  scope: "Example wiring/lifecycle smoke, not SCGI qualification",
  errors: [],
  captures: []
};
let chrome;
try {
  chrome = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1"]
  });
  const page = chrome.page;
  page.on("pageerror", (error) => result.errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") result.errors.push(message.text());
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`${process.env.SCGI_ORIGIN ?? "http://127.0.0.1:5183"}/modules/scgi-cornell-box/index.html?paused`, {
    waitUntil: "domcontentloaded"
  });
  await page.waitForFunction(
    () => {
      const state = window.__scgiCornell?.report();
      if (state?.failure) throw new Error(state.failure);
      return state?.ready;
    },
    null,
    { timeout: 180000 }
  );
  result.initial = await page.evaluate(() => window.__scgiCornell.report());
  assert.equal(result.initial.gi.enabled, true);
  assert.equal(result.initial.actual.pointCandela, 100);
  assert.equal(result.initial.viewport.width, 1280);
  // Orbit reconstructs the pose with acos/sin/cos. The round trip is not
  // bit-identical to authored integers; bound IEEE-754 error, not scene error.
  for (const [axis, expected] of [0, 10, 30].entries()) {
    assert(
      Math.abs(result.initial.camera.position[axis] - expected) <=
        32 * Number.EPSILON * Math.max(1, Math.abs(expected))
    );
  }
  assert.deepEqual(result.initial.camera.target, [0, 7, 0]);
  assert.deepEqual(result.initial.gpuErrors, []);
  const frames = (count) => page.evaluate((value) => window.__scgiCornell.frames(value), count);
  const settled = async () => {
    await page.waitForFunction(() => !window.__scgiCornell.report().busy);
    const state = await page.evaluate(() => window.__scgiCornell.report());
    assert.equal(state.failure, null);
  };
  const capture = async (name) => {
    const state = await page.evaluate(() => window.__scgiCornell.report());
    await page
      .locator("#panel, #pipeline-panel")
      .evaluateAll((panels) => panels.forEach((panel) => panel.classList.add("hidden")));
    await page.screenshot({ path: `${output}/${name}.png` });
    await page
      .locator("#panel, #pipeline-panel")
      .evaluateAll((panels) => panels.forEach((panel) => panel.classList.remove("hidden")));
    await writeFile(`${output}/${name}.json`, JSON.stringify(state, null, 2));
    result.captures.push({ name, frame: state.frame });
  };
  await frames(64);
  await page.screenshot({ path: `${output}/desktop-panel.png` });
  assert.equal(await page.getByText("参考与差异", { exact: true }).count(), 0);
  assert.equal(
    await page
      .locator("#pipeline-panel")
      .evaluate((panel) => Math.round(panel.getBoundingClientRect().width)),
    266
  );
  assert.equal(
    await page.locator("body").evaluate(() => getComputedStyle(document.documentElement).colorScheme),
    "light"
  );
  await capture("combined");
  const view = async (value) => {
    await page.locator("#view").selectOption(value);
    await page.waitForFunction((selected) => {
      const state = window.__scgiCornell.report();
      if (state.failure) throw new Error(state.failure);
      return state.view === selected && !state.busy;
    }, value);
  };
  for (const selected of [
    "irradiance",
    "world-only",
    "appearance-world-only",
    "confidence",
    "direct",
    "ao",
    "depth",
    "velocity",
    "combined"
  ]) {
    await view(selected);
    await frames(selected === "combined" ? 16 : 2);
    if (selected !== "combined") await capture(selected);
    const state = await page.evaluate(() => window.__scgiCornell.report());
    if (["ao", "depth", "velocity", "confidence"].includes(selected)) {
      assert.equal(await page.locator("#temporal").isDisabled(), true);
      assert.equal(await page.locator("#temporal").isChecked(), false);
      assert.equal(state.temporal.reconstruction, "off");
    }
  }
  assert.equal(await page.locator("#temporal").isChecked(), true);
  await page.locator("#temporal").uncheck();
  await settled();
  assert.equal((await page.evaluate(() => window.__scgiCornell.report())).temporal.reconstruction, "off");
  assert.equal(await page.locator("#stage-temporal").textContent(), "OFF");
  await page.locator("#temporal").check();
  await settled();
  assert.equal((await page.evaluate(() => window.__scgiCornell.report())).temporal.reconstruction, "fsr3");
  await page.locator("#ao").uncheck();
  await settled();
  await page.locator("#ambient").check();
  await settled();
  assert.equal(
    (await page.evaluate(() => window.__scgiCornell.report())).actual.ambient,
    "constant-IBL-approximation"
  );
  await frames(4);
  await page.locator("#ambient").uncheck();
  await settled();
  await page.locator("#ao").check();
  await settled();
  assert.equal((await page.evaluate(() => window.__scgiCornell.report())).ao.enabled, true);
  await frames(4);
  await page.locator("#ao").uncheck();
  await settled();
  for (const selected of ["residual", "gather-confidence", "gather-source"]) {
    await view(selected);
    const state = await page.evaluate(() => window.__scgiCornell.report());
    assert.equal(state.gi.enabled, true);
    assert.equal(state.gi.gather, true);
    assert.equal(await page.locator("#stage-gather").textContent(), "ON");
    await frames(4);
    await capture(selected);
  }
  // No manual apply click: changing a producer exits its dependent view.
  await page.locator("#gather").uncheck();
  await settled();
  assert.equal((await page.evaluate(() => window.__scgiCornell.report())).view, "combined");
  await page.locator("#point").fill("400");
  await page.waitForFunction(
    () => window.__scgiCornell.report().actual.pointCandela === 400 && !window.__scgiCornell.report().busy
  );
  await page.locator("#exposure").fill("0.25");
  await page.waitForFunction(
    () => window.__scgiCornell.report().actual.fixedExposure === 0.25 && !window.__scgiCornell.report().busy
  );
  const beforeDrag = await page.evaluate(() => window.__scgiCornell.report());
  await page.mouse.move(640, 330);
  await page.mouse.down();
  await page.mouse.move(690, 350, { steps: 4 });
  await page.mouse.up();
  await page.waitForFunction((frame) => window.__scgiCornell.report().frame > frame, beforeDrag.frame);
  assert.notDeepEqual(
    (await page.evaluate(() => window.__scgiCornell.report())).camera.position,
    beforeDrag.camera.position
  );
  await page.locator("#reset-camera").click();
  await settled();
  const beforeReset = await page.evaluate(() => window.__scgiCornell.report().baselineFrame);
  await page.locator("#reset-gi").click();
  await page.waitForFunction(() => !window.__scgiCornell.report().busy);
  assert((await page.evaluate(() => window.__scgiCornell.report())).baselineFrame > beforeReset);
  await page.locator("#samples").evaluate((input) => {
    input.closest("details").open = true;
  });
  await page.locator("#samples").fill("8");
  await page.waitForFunction(
    () => window.__scgiCornell.report().gi.hemisphereSamples === 8 && !window.__scgiCornell.report().busy
  );
  for (const [id, property] of [
    ["multi", "multiBounce"],
    ["spatial", "spatial"],
    ["post", "post"]
  ]) {
    await page.locator(`#${id}`).uncheck();
    await settled();
    assert.equal((await page.evaluate(() => window.__scgiCornell.report())).gi[property], false);
  }
  await page.locator("#update-profile").selectOption("bounded");
  await settled();
  await page.locator("#updates").fill("64");
  await page.waitForFunction(
    () => window.__scgiCornell.report().gi.updates === 64 && !window.__scgiCornell.report().busy
  );
  await page.locator("#voxel").fill("0.5");
  await page.waitForFunction(
    () => window.__scgiCornell.report().gi.voxelSize === 0.5 && !window.__scgiCornell.report().busy
  );
  await page.locator("#defaults").click();
  await settled();
  await page.locator("#enabled").uncheck();
  await settled();
  assert.equal((await page.evaluate(() => window.__scgiCornell.report())).gi.enabled, false);
  assert.equal(await page.locator("#stage-cache").textContent(), "OFF");
  assert.equal(await page.locator("#multi").isDisabled(), true);
  await page.locator("#enabled").check();
  await settled();
  await frames(2);
  await page.setViewportSize({ width: 720, height: 480 });
  await page.waitForFunction(
    () => window.__scgiCornell.report().viewport.width === 720 && !window.__scgiCornell.report().busy
  );
  await frames(2);
  result.resized = await page.evaluate(() => window.__scgiCornell.report());
  await page.locator("#toggle-pipeline").click();
  assert.equal(await page.locator("#pipeline-body").isVisible(), false);
  await page.locator("#toggle-pipeline").click();
  await page.locator("#toggle-panel").click();
  assert.equal(await page.locator("#panel").isVisible(), false);
  assert.equal(await page.locator("#pipeline-panel").isVisible(), false);
  await page.locator("#toggle-panel").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(
    () => window.__scgiCornell.report().viewport.width === 390 && !window.__scgiCornell.report().busy
  );
  await frames(2);
  await page.screenshot({ path: `${output}/mobile-panel.png` });
  const image = async (name) =>
    sharp(`${output}/${name}.png`)
      .extract({ left: 300, top: 180, width: 600, height: 420 })
      .removeAlpha()
      .raw()
      .toBuffer();
  const combined = await image("combined"),
    direct = await image("direct");
  let delta = 0;
  for (let index = 0; index < combined.length; index++) delta += Math.abs(combined[index] - direct[index]);
  result.combinedDirectMeanByteDifference = delta / combined.length;
  assert(
    result.combinedDirectMeanByteDifference > 1,
    "GI must change actual canvas pixels, not only settings"
  );
  await page.evaluate(() => window.__scgiCornell.dispose());
  result.released = await page.evaluate(() => window.__scgiCornell.report());
  assert.equal(result.released.disposed, true);
  assert.equal(result.released.failure, null);
  assert.deepEqual(result.released.gpuErrors, []);
  assert.deepEqual(result.errors, []);
  result.passed = true;
} catch (error) {
  result.failure = error.stack ?? String(error);
  throw error;
} finally {
  await writeFile(`${output}/result.json`, JSON.stringify(result, null, 2));
  await chrome?.close();
}
console.log(
  JSON.stringify(
    { passed: result.passed, captures: result.captures, adapter: result.initial.adapter },
    null,
    2
  )
);
