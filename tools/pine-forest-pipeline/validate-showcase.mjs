/** Full no-water forest: fixed camera, completed refinement, ordinary screenshot.
 * Diagnostic overrides and shader interception belong in the local archive.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { launchChrome } from '../gpu-oracle/browser.mjs';

const output = resolve(process.argv[2] ?? '.local/pine-forest/showcase-capture');
const verifyLifecycle = process.argv.includes('--lifecycle');
const lifecycleOnly = process.argv.includes('--lifecycle-only');
assert(!lifecycleOnly || verifyLifecycle, '--lifecycle-only requires --lifecycle');
await mkdir(output); // New output directory keeps prior failure evidence intact.
const { createServer } = createRequire(resolve('examples/package.json'))('vite');
const { chromium } = createRequire(resolve('validation/package.json'))('playwright-core');
const consoleMessages = [], pageErrors = [], failedRequests = [];
const result = { scope: 'Complete no-water forest; basic daylight; fixed dense-forest camera; SSE and membership unchanged', status: 'running' };
let server, browser, page, timer;
async function observe(label) {
  const report = await page.evaluate(() => window.__pineForest.report());
  await writeFile(join(output, label + '.json'), JSON.stringify(report, null, 2));
  assert.equal(report.failure, null);
  assert.equal(report.authoredRoots, 881649);
  assert.equal(report.placements, 2069874);
  assert.equal(report.attachedPlacements, report.placements);
  assert.deepEqual(report.effects, { vsm: false, ao: false, gi: false, ssr: false });
  assert.deepEqual(report.postEffects, { bloom: false, fsr: false, jitter: false });
  assert.equal(report.materialQuality, 'Reference');
  assert.equal(report.bootstrapShading, false);
  assert.equal(report.releaseId, '862b92c3189db3fcddf17945fa5872fd509352d2860709e06ccdcec6755fcd30');
  assert.deepEqual(report.errors, []);
  assert.equal(report.camera, 'dense-forest');
  assert.equal(report.weather, 'daylight');
  assert.equal(report.sse, 4);
  assert.deepEqual(report.resolution.output, [1920, 1080]);
  assert(report.publication.worlds.length > 0);
  for (const world of report.publication.worlds) {
    assert.equal(world.pendingModels, 0);
    assert.equal(world.error, null);
  }
  return report;
}
try {
  server = await createServer({ configFile: resolve('examples/integrated/pine-forest/vite.config.ts'),
    server: { open: false, port: 0, strictPort: false, hmr: false } });
  await server.listen();
  browser = await launchChrome({ chromium, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true, extraArgs: ['--enable-unsafe-webgpu'] });
  page = browser.page;
  await page.setViewportSize({ width: 1920, height: 1080 });
  page.on('console', message => consoleMessages.push({ type: message.type(), text: message.text() }));
  page.on('pageerror', error => pageErrors.push(String(error)));
  page.on('requestfailed', request => failedRequests.push({ url: request.url(), error: request.failure()?.errorText }));
  result.chrome = browser.chromeVersion;
  result.url = `http://127.0.0.1:${server.httpServer.address().port}/integrated/pine-forest/index.html`;
  const started = performance.now();
  await page.goto(result.url, { waitUntil: 'domcontentloaded' });
  let reading = false;
  timer = setInterval(async () => {
    if (reading) return;
    reading = true;
    try {
      const report = await page.evaluate(() => window.__pineForest?.report());
      if (report) {
        await writeFile(join(output, 'latest.json'), JSON.stringify(report, null, 2));
        console.log('PINE_PROGRESS', JSON.stringify({ phase: report.phase, frame: report.frame,
          refinement: report.refinement, pending: report.streaming?.scheduler?.pending }));
      }
    } catch (error) {
      consoleMessages.push({ type: 'progress-read', text: String(error) });
    } finally { reading = false; }
  }, 15000);
  await page.waitForFunction(() => {
    const report = window.__pineForest?.report();
    return report?.ready || report?.failure;
  }, null, { timeout: 300000 });
  result.firstFrame = await observe('first-frame');
  result.readyWallMs = performance.now() - started;
  assert(result.firstFrame.refinement.firstCompletedAtMs !== null);
  if (!lifecycleOnly) {
    const earliest = await page.evaluate(() => performance.now() + 30000);
    await page.waitForFunction(earliest => {
      const report = window.__pineForest.report();
      return report.failure || (performance.now() >= earliest && report.refinement?.phase === 'view-settled');
    }, earliest, { polling: 1000, timeout: 300000 });
    result.settled = await observe('dense-forest-settled');
    assert.equal(result.settled.refinement.phase, 'view-settled');
    assert.deepEqual(result.settled.eye, result.firstFrame.eye);
    await page.addStyleTag({ content: '#viewport ~ * { visibility: hidden !important; }' });
    await page.screenshot({ path: join(output, 'dense-forest-basic-lighting.png'), timeout: 30000 });
  }
  if (verifyLifecycle) {
    await page.evaluate(() => window.__pineForest.detach());
    result.detached = await page.evaluate(() => window.__pineForest.report());
    assert.equal(result.detached.attachedPlacements, 0);
    assert.equal(result.detached.publication.worlds.length, 0);
    await writeFile(join(output, 'detached.json'), JSON.stringify(result.detached, null, 2));
    await page.evaluate(() => window.__pineForest.resume());
    await page.waitForFunction(previousFrame => {
      const report = window.__pineForest.report();
      return report.failure || (report.frame > previousFrame + 8 &&
        report.refinement?.phase === 'view-settled' && report.bootstrapShading === false);
    }, (result.settled ?? result.firstFrame).frame, { polling: 1000, timeout: 300000 });
    result.reloaded = await observe('dense-forest-reloaded');
    assert.equal(result.reloaded.refinement.phase, 'view-settled');
    assert.deepEqual(result.reloaded.eye, result.firstFrame.eye);
    await page.addStyleTag({ content: '#viewport ~ * { visibility: hidden !important; }' });
    await page.screenshot({ path: join(output, 'dense-forest-reloaded.png'), timeout: 30000 });
  }
  await page.evaluate(() => window.__pineForest.close());
  result.teardown = await page.evaluate(() => window.__pineForest.report().teardown);
  assert.equal(result.teardown.totalBytes, 0);
  assert.equal(result.teardown.allocations, 0);
  assert.deepEqual(pageErrors, []);
  result.status = 'passed';
  result.lifecycleOnly = lifecycleOnly;
} catch (error) {
  result.status = 'failed'; result.error = error.stack ?? String(error);
  if (page && !page.isClosed()) {
    result.lastReport = await page.evaluate(() => window.__pineForest?.report()).catch(() => null);
    await page.screenshot({ path: join(output, 'failure.png'), timeout: 10000 }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  clearInterval(timer);
  await writeFile(join(output, 'result.json'), JSON.stringify({ ...result, consoleMessages, pageErrors, failedRequests }, null, 2));
  await browser?.close();
  if (server) { const closing = server.close(); server.httpServer.closeAllConnections(); await closing; }
}
console.log(JSON.stringify({ status: result.status, output, error: result.error }));
