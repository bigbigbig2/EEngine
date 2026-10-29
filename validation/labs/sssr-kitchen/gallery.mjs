import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from '../../node_modules/playwright-core/index.mjs';
import { launchChrome } from '../../../tools/gpu-oracle/browser.mjs';
import { summarizeCosts } from '../ao-lighting/costs.mjs';

const output = '.local/validation/sssr-gallery';
await mkdir(output, { recursive: true });
const report = { passed: false, errors: [], observations: [] };
let chrome;
try {
  chrome = await launchChrome({ chromium, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true, extraArgs: ['--enable-unsafe-webgpu', '--disable-backgrounding-occluded-windows', '--force-device-scale-factor=1'] });
  const page = chrome.page;
  page.on('pageerror', e => report.errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') report.errors.push(m.text()); });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto('http://127.0.0.1:5182/modules/sssr-kitchen/index.html?devtools=1');
  const state = () => page.evaluate(() => window.__sssrKitchen.report());
  await page.waitForFunction(() => {
    const s = window.__sssrKitchen?.report();
    if (s?.failure) throw Error(s.failure);
    return s?.ready;
  }, null, { timeout: 180000 });
  const settle = async (count = 36) => {
    const start = (await state()).frame;
    await page.waitForFunction(n => {
      const s = window.__sssrKitchen.report();
      if (s.failure) throw Error(s.failure);
      return s.ready && s.frame >= n;
    }, start + count, { timeout: 60000 });
  };
  const shot = async name => {
    await page.screenshot({ path: `${output}/${name}.png` });
    report.observations.push({ name, ...await state() });
  };
  assert.ok((await state()).geometry.meshCount > 40);
  await settle();
  await shot('overview-sssr-on');
  await page.locator('#enabled').uncheck();
  await settle(8);
  await shot('overview-sssr-off');
  await page.locator('#enabled').check();
  await settle();

  async function capture(name, move = false) {
    await page.evaluate(() => window.rendererDevTools.beginCapture({ frames: 24, warmup: 4, timestampEveryAttempts: 1 }));
    const initialCamera = (await state()).camera.position;
    if (move) {
      await page.locator('#viewport').click({ position: { x: 700, y: 450 } });
      await page.keyboard.down('KeyW');
    }
    try {
      await page.waitForFunction(() => ['finalized', 'partial'].includes(window.rendererDevTools.status().capture?.state), null, { timeout: 60000 });
    } finally {
      if (move) await page.keyboard.up('KeyW');
    }
    if (move) {
      const finalCamera = (await state()).camera.position;
      assert.ok(Math.hypot(...finalCamera.map((x, i) => x - initialCamera[i])) > 0.2, 'movement capture must actually move the camera');
    }
    const document = await page.evaluate(() => window.rendererDevTools.capture());
    await page.evaluate(() => window.rendererDevTools.releaseCapture());
    assert.equal(document.capture.state, 'finalized');
    await writeFile(`${output}/${name}-gpu.json`, JSON.stringify(document, null, 2));
    report.observations.push({ name, environment: document.environment,
      costs: summarizeCosts(document, true), ...await state() });
  }
  await capture('overview-static');
  // Move closer without a camera cut, then move through the actual controller.
  await page.evaluate(() => window.rendererDevTools.setCamera([5.8, 2.8, 7.3], [-0.4, 1.2, -1.6], false));
  await settle();
  await capture('close-moving', true);
  await settle();
  await shot('close-settled');
  await page.locator('#animate').check();
  await settle(24);
  await shot('moving-target');
  await page.locator('#animate').uncheck();
  await page.locator('#view').selectOption('screen-space-reflection-history-confidence');
  await settle();
  await shot('history-base');
  await page.locator('#view').selectOption('screen-space-reflection-temporal');
  await page.locator('#lobe').selectOption('1');
  await settle();
  await shot('clearcoat-temporal');
  assert.deepEqual(report.errors, []);
  assert.deepEqual((await state()).gpuErrors, []);
  await page.evaluate(() => window.__sssrKitchen.dispose());
  assert.equal((await state()).disposed, true);
  report.passed = true;
} catch (e) {
  report.failure = e.stack;
  process.exitCode = 1;
} finally {
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2));
  await chrome?.close();
  console.log(JSON.stringify({ passed: report.passed, errors: report.errors, failure: report.failure,
    observations: report.observations.map(s => ({ name: s.name, frame: s.frame, fps: s.submittedFps, costs: s.costs })) }));
}
