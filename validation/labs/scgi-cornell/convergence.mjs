import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { sourceIdentity } from "../../../tools/test-build.mjs";
import { createServer, loadConfigFromFile } from "../../../examples/node_modules/vite/dist/node/index.js";

const output = resolve(".local/validation/scgi-convergence-" + (process.env.SCGI_RUN ?? "baseline"));
await mkdir(output, { recursive: true });
const report = {
  sourceSha256: await sourceIdentity(),
  revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).trim(),
  workingDiffSha256: createHash("sha256")
    .update(execFileSync("git", ["diff", "--", "engine/src"], { windowsHide: true }))
    .digest("hex"),
  scope:
    "Original 8-instance/290-triangle scene; diagnostic readbacks/timestamps; quality profiles explicitly change receiver/update budgets",
  errors: [],
  runs: []
};
assert.ok(!process.env.SCGI_BASELINE,
  "Partial old-owner module replay retired with R14; use a complete historical checkout for the original baseline");
let server, chrome;
try {
  const config = await loadConfigFromFile(
    { command: "serve", mode: "development" },
    resolve("examples/modules/scgi-cornell-box/vite.config.ts")
  );
  server = await createServer({
    ...config.config,
    plugins: config.config.plugins,
    configFile: false,
    server: {
      ...config.config.server,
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
  page.on("pageerror", (e) => report.errors.push(e.stack ?? e.message));
  page.on("console", (m) => {
    if (m.type() === "error") report.errors.push(m.text());
  });
  let instrument = (
    await readFile(new URL("./convergence-instrument.mjs", import.meta.url), "utf8")
  ).replaceAll("__ROOT__", resolve(".").replaceAll("\\", "/"));
  assert.ok(
    !process.env.SCGI_INFLUENCE,
    "The retired map/bin candidate replay belongs to the pre-cutover R14 snapshot, not the current representation"
  );
  if (process.env.SCGI_SEARCH)
    instrument += (await readFile(new URL("./search-replay.mjs", import.meta.url), "utf8")).replaceAll(
      "__ROOT__",
      resolve(".").replaceAll("\\", "/")
    );
  if (process.env.SCGI_CLOSURE) {
    instrument += (await readFile(new URL("./closure-replay.mjs", import.meta.url), "utf8")).replaceAll(
      "__ROOT__",
      resolve(".").replaceAll("\\", "/")
    );
  }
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
  await page.evaluate(() => window.__convergence.stop());
  await page
    .locator("#panel,#pipeline-panel")
    .evaluateAll((xs) => xs.forEach((x) => (x.style.visibility = "hidden")));
  const capture = async (name, frames, images = true) => {
    const result = await page.evaluate(({ frames, images }) => window.__convergence.run(frames, images), {
      frames,
      images
    });
    for (const [key, bytes] of Object.entries(result.images ?? {}))
      await writeFile(resolve(output, `${name}-${key}.png`), Buffer.from(bytes, "base64"));
    delete result.images;
    await writeFile(resolve(output, `${name}.json`), JSON.stringify(result));
    assert.equal(result.worldFault, 0, `${name}: no poisoned cache/filter publication`);
    if (result.hdr) assert.equal(result.hdr.nonfinite, 0, `${name}: finite Native HDR`);
    if (name === "multi-warm512") {
      const hidden = result.patches.filter((patch) => patch.rank === 1);
      assert.ok(hidden.length > 0, "exercise real bounce-demand patches");
      assert.ok(
        hidden.every((patch) => patch.real > 32),
        "hidden representatives survive validation and accumulate real cohorts"
      );
      assert.ok(
        hidden.every((patch) => patch.sourcePhysical === patch.identity[2] + 1),
        "Cornell physical slot matches full local identity, not compact ordinal"
      );
      assert.ok(
        hidden.every((patch) => patch.fault === 0),
        "hidden representatives have complete transport"
      );
    }
    await writeFile(resolve(output, `${name}.json`), JSON.stringify(result));
    if (images) await page.screenshot({ path: resolve(output, `${name}-display.png`) });
    const misses = result.patches.reduce((sum, p) => sum + p.continuationMisses, 0);
    report.runs.push({
      name,
      frame: result.frame,
      coverage: result.valid / result.receivers,
      zero: result.zero,
      live: result.patches.length,
      misses,
      estimator: result.estimator
    });
    console.log(JSON.stringify(report.runs.at(-1)));
  };
  for (const single of process.env.SCGI_SINGLE_ONLY
    ? [true]
    : process.env.SCGI_MULTI_ONLY || process.env.SCGI_COST_ONLY
      ? [false]
      : [false, true]) {
    const prefix = single ? "single" : "multi";
    await page.evaluate(() => window.__convergence.pose(0, 10, 30));
    await page.evaluate((single) => window.__convergence.configure(single), single);
    if (process.env.SCGI_CLOSURE) {
      await page.evaluate(() => window.__convergence.run(128, false));
      await page.evaluate(() => window.__convergence.pose(1, 10, 28));
      const frozen = await page.evaluate(() => window.__scgiClosureReplay());
      await writeFile(resolve(output, "closure.json"), JSON.stringify(frozen, null, 2));
      break;
    }
    if (process.env.SCGI_PROFILES) {
      for (const [name, divisor, updates, samples] of [
        ["balanced", 4, 2048, 2],
        ["quality", 2, 4096, 4]
      ]) {
        await page.evaluate(({ divisor, updates, samples }) => window.__convergence.quality(divisor, updates, samples), {
          divisor,
          updates,
          samples
        });
        await capture(`${name}-warm`, 128, true);
        const timing = await page.evaluate(() => window.__convergence.measure(32));
        await writeFile(resolve(output, `${name}-timing.json`), JSON.stringify(timing, null, 2));
        await page.evaluate(() => window.__convergence.view("appearance-world-only"));
        await page.screenshot({ path: resolve(output, `${name}-appearance.png`) });
        await page.evaluate(() => window.__convergence.view("world-only"));
        for (const [label, candela] of [
          ["off", 0],
          ["on", 100]
        ]) {
          await page.evaluate((candela) => window.__convergence.light(candela), candela);
          for (const [countLabel, count] of [
            ["1", 1],
            ["8", 7],
            ["32", 24]
          ])
            await capture(`${name}-${label}${countLabel}`, count, false);
        }
        for (const [label, candela] of [
          ["off", 0],
          ["on", 100]
        ]) {
          const response = await page.evaluate(
            (candela) => window.__convergence.response(candela, 128),
            candela
          );
          await writeFile(
            resolve(output, `${name}-continuous-${label}.json`),
            JSON.stringify(response, null, 2)
          );
        }
      }
      break;
    }
    if (process.env.SCGI_QUICK) {
      if (process.env.SCGI_AUDIT_EACH) {
        for (let i = 0; i < Number(process.env.SCGI_QUICK); i++) await capture(`frame${i}`, 1, false);
        break;
      }
      await capture("wiring8", Number(process.env.SCGI_QUICK));
      break;
    }
    if (process.env.SCGI_SEARCH) {
      await page.evaluate(() => window.__convergence.run(128, false));
      const input = await page.evaluate(() => window.__convergence.captureSearch());
      const replay = await page.evaluate(() => window.__replaySearch());
      await writeFile(resolve(output, "search.json"), JSON.stringify({ input, replay }));
      break;
    }
    if (process.env.SCGI_FIXED) {
      await capture(`${prefix}-fixed-start`, 128, false);
      const fixed = await page.evaluate(
        (move) => window.__convergence.fixed(256, move),
        Boolean(process.env.SCGI_FIXED_MOVE)
      );
      await writeFile(resolve(output, `${prefix}-fixed.json`), JSON.stringify(fixed));
      await capture(`${prefix}-fixed-end`, 1, true);
      continue;
    }
    for (const [name, count] of [
      ["cold1", 1],
      ["cold8", 7],
      ["warm128", 120],
      ["warm512", 384]
    ])
      await capture(`${prefix}-${name}`, count, !process.env.SCGI_COST_ONLY);
    if (process.env.SCGI_COST_ONLY) continue;
    for (let i = 0; i < 16; i++) await capture(`${prefix}-static-${i}`, 1, false);
    for (let i = 0; i < 30; i++) {
      const t = (i + 1) / 30;
      await page.evaluate((t) => window.__convergence.pose(8 * t, 10, 30 - 20 * t), t);
      await capture(`${prefix}-move-${i}`, 1, [0, 14, 29].includes(i));
    }
    for (const [name, count] of [
      ["stop1", 1],
      ["stop8", 7],
      ["stop32", 24],
      ["stop128", 96]
    ])
      await capture(`${prefix}-${name}`, count);
  }
  report.final = await page.evaluate(() => window.__convergence.report());
  assert.equal(
    await sourceIdentity(),
    report.sourceSha256,
    "production sources remain frozen through the run"
  );
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.final.gpuErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  process.exitCode = 1;
  console.error(error);
} finally {
  if (chrome)
    await chrome.page
      .evaluate(() => window.__scgiCornell?.dispose())
      .catch((e) => {
        report.errors.push(e.message);
        report.passed = false;
        process.exitCode = 1;
      });
  await writeFile(resolve(output, "report.json"), JSON.stringify(report, null, 2));
  await chrome?.close();
  await server?.close();
}
