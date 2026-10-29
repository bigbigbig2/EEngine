/** Actual Dungeon pixels at the reported close camera. This complements history
 * ownership checks: AO must affect shaded pixels and reconstructed AO must
 * reduce spatial noise. No FPS comparison or renderer fallback is introduced.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { aoOutputNoise } from "./ao-output-metrics.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const contactView = process.argv.includes("--contact");
const output = resolve(root, ".local/validation/temporal-output", contactView ? "contact" : ".");
await mkdir(output, { recursive: true });
const result = { passed: false, captures: [], errors: [] };
const samples = new Map();
let chrome;
try {
  chrome = await launchChrome({ chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true,
    extraArgs: ["--enable-unsafe-webgpu", "--disable-backgrounding-occluded-windows", "--force-device-scale-factor=1"] });
  const page = chrome.page;
  await page.setViewportSize({ width: 1920, height: 842 });
  page.on("pageerror", (error) => result.errors.push({ type: "page", message: error.message }));
  page.on("console", (message) => {
    if (message.type() === "error") result.errors.push({ type: "console", message: message.text() });
  });
  const camera = contactView
    ? [17.04724855710812, 4.370773084056567, -15.335289432684998,
      5.283731592338998, -0.6649391345019048, -10.354894081612958]
    : [16.320284865596022, 26.222053857109735, 13.168229382268638,
      9.613340976429441, -0.3161008291496337, -15.705592581533441];
  await page.goto("http://127.0.0.1:5173/integrated/dungeon-warkarma-texture-compression/" +
    `?devtools=0&performanceCapture=1&performanceCamera=${camera.join(",")}`, { waitUntil: "domcontentloaded" });
  const report = () => page.evaluate(() => window.dungeonDemo.report());
  await page.waitForFunction(() => {
    const r = window.dungeonDemo?.report();
    if (r?.failure) throw new Error(r.failure);
    return r?.load.fullGeometrySettled;
  }, null, { timeout: 360000 });
  console.log("Full close-camera scene ready");
  const settle = async (frames = 48) => {
    const before = (await report()).renderState.frame;
    await page.waitForFunction((target) => {
      const r = window.dungeonDemo.report();
      if (r.failure) throw new Error(r.failure);
      return r.renderState.frame >= target && r.load.fullGeometrySettled;
    }, before + frames, { timeout: 180000 });
  };
  const toggle = async (id, value) => {
    await page.locator(`#${id}`).evaluate((e, checked) => {
      e.checked = checked; e.dispatchEvent(new Event("change", { bubbles: true }));
    }, value);
  };
  const view = async (name) => page.locator("#debug-view").evaluate((e, value) => {
    e.value = value; e.dispatchEvent(new Event("change", { bubbles: true }));
  }, name);
  const capture = async (name, frames = 64) => {
    await settle(frames);
    const bytes = await page.locator("#viewport").screenshot({ path: resolve(output, `${name}.png`) });
    const pixels = await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      const rgba = context.getImageData(0, 0, image.width, image.height).data;
      const values = [];
      // Fixed user camera. Exclude controls, scene attribution and the border.
      for (let y = 24; y < image.height - 48; y += 2) {
        for (let x = 24; x < image.width - 460; x += 2) {
          const i = (y * image.width + x) * 4;
          values.push((rgba[i] + rgba[i + 1] + rgba[i + 2]) / (3 * 255));
        }
      }
      return { width: Math.ceil((image.width - 484) / 2),
        height: Math.ceil((image.height - 72) / 2), values };
    }, bytes.toString("base64"));
    samples.set(name, pixels);
    const r = await report(), s = r.renderState;
    assert.equal(r.failure, null);
    assert.equal(s.temporal.reconstruction, s.fsr3 ? "fsr3" : "off");
    if (s.fsr3 && s.view !== "ambient-occlusion") {
      assert.equal(s.jitter, true, "FSR3 output inspection has no raster jitter");
      assert.ok(s.temporal.fsr3Generation > 0, "FSR3 has no allocated history");
      assert.equal(s.temporal.color.valid, true);
    }
    result.captures.push({ name, camera: s.camera, temporal: s.temporal, ao: s.ambientOcclusionSettings,
      jitter: s.jitter, view: s.view, resolution: s.resolution, environment: s.environment });
    console.log(`${name}: frame=${s.frame} FSR=${s.fsr3} jitter=${s.jitter}`);
  };
  await toggle("vsm", false);
  await toggle("ssr", false);
  await toggle("bloom", false);
  await page.locator("#debug-panel").evaluate((e) => { e.style.visibility = "hidden"; });
  await view("none");
  await toggle("xegtao", true);
  await capture("final-ao-on");
  await toggle("xegtao", false);
  await capture("final-ao-off");
  await page.locator("#lighting-contribution").evaluate((e) => {
    e.value = "diffuse-only"; e.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await capture("diffuse-ao-off");
  await toggle("xegtao", true);
  await capture("diffuse-ao-on");
  await view("ambient-occlusion");
  await capture("ao-spatial");
  await view("ambient-occlusion-temporal");
  await capture("ao-temporal");
  await capture("ao-temporal-later", 32);

  const difference = (onName, offName) => {
    const on = samples.get(onName).values, off = samples.get(offName).values;
    let sum = 0, squared = 0, darkened = 0, brightened = 0;
    for (let i = 0; i < on.length; i++) {
      const d = off[i] - on[i]; sum += d; squared += d * d;
      if (d > 2 / 255) darkened++;
      if (d < -2 / 255) brightened++;
    }
    return { meanOffMinusOn: sum / on.length, rms: Math.sqrt(squared / on.length),
      darkenedRatio: darkened / on.length, brightenedRatio: brightened / on.length };
  };
  result.finalAo = difference("final-ao-on", "final-ao-off");
  result.diffuseAo = difference("diffuse-ao-on", "diffuse-ao-off");
  result.temporalResidual = difference("ao-temporal", "ao-temporal-later");
  result.aoNoise = aoOutputNoise(samples.get("ao-spatial"), samples.get("ao-temporal"));
  // Fixed close scene contains contact surfaces. These gates establish real
  // consumer work above display quantization, not an artistic AO strength.
  assert.ok(result.finalAo.darkenedRatio > 0.01, "AO has no measurable final shaded consumer");
  assert.ok(result.diffuseAo.darkenedRatio > 0.01, "AO has no measurable diffuse consumer");
  assert.ok(result.aoNoise.rmsRatio < 1, "Reconstruction did not reduce flat-region AO high-pass energy");
  assert.deepEqual(result.errors, []);
  await page.evaluate(() => window.dungeonDemo.release());
  result.passed = true;
} catch (error) {
  result.failure = { message: error.message, stack: error.stack };
  process.exitCode = 1;
} finally {
  await writeFile(resolve(output, "report.json"), JSON.stringify(result, null, 2));
  // Lossless samples allow separate filtering/ROI analysis without another GPU job.
  await writeFile(resolve(output, "samples.json"), JSON.stringify(Object.fromEntries(samples)));
  if (chrome) await chrome.close();
  console.log(JSON.stringify(result));
}
