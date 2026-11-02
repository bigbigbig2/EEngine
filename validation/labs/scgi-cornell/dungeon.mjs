import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { sourceIdentity } from "../../../tools/test-build.mjs";
import { createServer, loadConfigFromFile } from "../../../examples/node_modules/vite/dist/node/index.js";

const output = resolve(".local/validation/scgi-dungeon-" + (process.env.SCGI_RUN ?? Date.now()));
await mkdir(output, { recursive: true });
const result = { passed: false, errors: [], requests: [], runs: [] };
result.sourceSha256 = await sourceIdentity();
let server, chrome;
const save = () => writeFile(resolve(output, "result.json"), JSON.stringify(result, null, 2));
try {
  const config = await loadConfigFromFile(
    { command: "serve", mode: "development" },
    resolve("examples/vite.config.ts")
  );
  server = await createServer({
    ...config.config,
    configFile: false,
    server: {
      ...config.config.server,
      host: "127.0.0.1",
      port: 5195,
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
  page.on("pageerror", (error) => result.errors.push(error.stack ?? error.message));
  page.on("console", (message) => {
    if (message.type() === "error") result.errors.push(message.text());
  });
  page.on("requestfailed", (request) =>
    result.requests.push({ url: request.url(), failure: request.failure() })
  );
  page.on("response", (response) => {
    if (response.status() >= 400) result.requests.push({ url: response.url(), status: response.status() });
  });
  const instrument = `
window.__dungeonGi = {
  ready: () => settled && !!renderer && !failure,
  async stop() {
    paused = true; framePacing?.setPaused(true); cancelAnimationFrame(frameId);
    if (resumeFrame) renderer.onFrameAvailable.remove(resumeFrame);
    await renderer.device.queue.onSubmittedWorkDone();
  },
  async frames(count) {
    for(let i=0;i<count;i++) {
      const target=renderer.frame_count+1, deadline=performance.now()+60000;
      do {
        await renderer.prepare(scene);
        renderer.render(scene,camera,16.667);
        if(renderer.frame_count<target) await new Promise(done=>setTimeout(done,1));
        if(performance.now()>deadline) throw Error('Dungeon submit deadline');
      } while(renderer.frame_count<target);
      await renderer.device.queue.onSubmittedWorkDone();
    }
  },
  async profile(settings,count) {
    renderer.setSurfaceCacheGiSettings({...settings,updateMode:'bounded',batchRays:0});
    await this.frames(128);
    const id='dungeon-r14-span';
    if(!renderer.devtools.profile(id)) renderer.devtools.registerProfile({id,mode:'live',groups:['command-span'],timestampScopes:[227],timestampEveryAttempts:1,maxGpuIntervals:2,maxReadbackBytesPerSample:32,experimentId:null},[]);
    renderer.devtools.selectProfile(id);renderer.devtools.setMode('live');
    const timings=[];
    try {
      for(let i=0;i<count;i++) {
        await this.frames(1);
        const deadline=performance.now()+10000;
        let frame;
        do {
          frame=readDevToolsFrames(renderer.devtools,1)[0];
          if(frame?.timings.some(x=>x.scopeId===227&&x.status==='available')) break;
          if(performance.now()>deadline) throw Error('Dungeon complete GPU timing deadline');
          await new Promise(done=>setTimeout(done,1));
        } while(true);
        timings.push(frame.timings.find(x=>x.scopeId===227));
      }
    } finally {renderer.devtools.setMode('off');}
    return {timings,gi:renderer.surfaceCacheGiEvidence(),settings:renderer.surfaceCacheGiSettings,report:report()};
  }
};`;
  await page.route("**/integrated/dungeon-warkarma-texture-compression/main.ts", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()) + instrument });
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  result.url = "http://127.0.0.1:5195/integrated/dungeon-warkarma-texture-compression/?gi=1&devtools=0";
  await page.goto(result.url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => {
      const report = window.dungeonDemo?.report();
      if (report?.failure) throw Error(JSON.stringify(report.failure));
      return window.__dungeonGi?.ready();
    },
    null,
    { timeout: 300000 }
  );
  await page.evaluate(() => window.__dungeonGi.stop());
  result.loaded = await page.evaluate(() => window.dungeonDemo.report());
  await save();
  for (const [name, settings] of [
    ["balanced", {enabled:true,screenDivisor:4,updates:2048,hemisphereSamples:2,patches:16384}],
    ["quality", {enabled:true,screenDivisor:2,updates:4096,hemisphereSamples:4,patches:32768}],
    ["without-gi", {enabled:false}]
  ]) {
    const run = await page.evaluate(
      (settings) => window.__dungeonGi.profile(settings, 32),
      settings
    );
    assert.equal(run.settings.enabled, settings.enabled, "explicit GI selection");
    assert.equal(run.report.load.refinement.phase,"view-settled","full original scene refinement settled");
    result.runs.push({ name, ...run });
    await page.screenshot({ path: resolve(output, name + ".png") });
    await save();
  }
  assert.equal(await sourceIdentity(), result.sourceSha256, "production sources stayed frozen");
  await page.evaluate(() => window.dungeonDemo.release());
  result.released = await page.evaluate(() => window.dungeonDemo.report());
  assert.deepEqual(result.errors, []);
  // Refinement cancels superseded Range work, and release aborts in-flight IO.
  // Keep every cancellation; mandatory source readiness is asserted above.
  result.cancelledRequests = result.requests.filter(
    (request) => request.failure?.errorText === "net::ERR_ABORTED"
  ).length;
  assert.deepEqual(
    result.requests.filter((request) => request.status || request.failure?.errorText !== "net::ERR_ABORTED"),
    []
  );
  result.passed = true;
} catch (error) {
  result.failure = error.stack ?? String(error);
  if (chrome) result.last = await chrome.page.evaluate(() => window.dungeonDemo?.report()).catch(() => null);
  process.exitCode = 1;
} finally {
  await save();
  await chrome?.close();
  await server?.close();
}
