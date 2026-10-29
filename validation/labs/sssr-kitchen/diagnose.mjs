import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from '../../node_modules/playwright-core/index.mjs';
import { launchChrome } from '../../../tools/gpu-oracle/browser.mjs';
import { summarizeCosts } from '../ao-lighting/costs.mjs';

const reasonsOnly = process.argv.includes('--reasons-only');
const output = '.local/validation/sssr-review-2026-10-30';
await mkdir(output, { recursive: true });
const report = { passed: false, errors: [], shots: [], captures: [] };
let chrome;
try {
  chrome = await launchChrome({ chromium, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true, extraArgs: ['--enable-unsafe-webgpu', '--disable-backgrounding-occluded-windows', '--force-device-scale-factor=1'] });
  const page = chrome.page;
  page.on('pageerror', e => report.errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') report.errors.push(m.text()); });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto('http://127.0.0.1:5182/modules/sssr-kitchen/index.html?devtools=1');
  await page.addStyleTag({ content: '#panel, #toggle-panel, button { visibility:hidden !important }' });
  const state = () => page.evaluate(() => window.__sssrKitchen.report());
  const frames = async count => {
    const target = (await state()).frame + count;
    await page.waitForFunction(n => {
      const s = window.__sssrKitchen?.report();
      if (s?.failure) throw Error(s.failure);
      return s?.frame >= n;
    }, target, { timeout: 90000 });
  };
  const shot = async name => {
    await page.screenshot({ path: `${output}/${name}.png` });
    report.shots.push({ name, ...await state() });
  };
  const view = async (value, lobe = '0') => {
    // Programmatic DOM change avoids interacting with a hidden panel.
    await page.evaluate(([value, lobe]) => {
      for (const [id, setting] of [['view', value], ['lobe', lobe]]) {
        const select = document.getElementById(id);
        select.value = setting;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }, [value, lobe]);
    await frames(36);
  };
  await page.waitForFunction(() => {
    const s = window.__sssrKitchen?.report();
    if (s?.failure) throw Error(s.failure);
    return s?.ready;
  }, null, { timeout: 240000 });
  const initial = await state();
  assert.equal(initial.fsr3Enabled, true);
  assert.equal(initial.temporal.reconstruction, 'fsr3');
  assert.equal(initial.temporal.temporalPolicy, 'native');
  report.initial = initial;
  if (reasonsOnly) {
    await view('screen-space-reflection-reprojection-reason');
    await shot('20-reprojection-reasons');
    await page.evaluate(() => window.rendererDevTools.setCamera([5.8, 2.8, 7.3], [-0.4, 1.2, -1.6], false));
    await frames(36);
    await page.locator('#viewport').click({ position: { x: 700, y: 450 } });
    await page.keyboard.down('Control');
    await page.keyboard.down('KeyW');
    try { await frames(16); await shot('21-reprojection-reasons-moving'); }
    finally { await page.keyboard.up('KeyW'); await page.keyboard.up('Control'); }
    await frames(40);
    await shot('22-reprojection-reasons-settled');
  } else {
  await frames(40);
  await shot('01-final-native-aa');
  for (const [name, value] of [
    ['02-receiver-normal', 'normal'], ['03-receiver-roughness', 'roughness'],
    ['04-ray-classification', 'sampling'], ['05-hit-confidence', 'hit-miss'],
    ['06-prefilter', 'resolve'], ['07-reflection-temporal', 'temporal'],
    ['08-reflection-samples', 'samples'], ['09-reflection-variance', 'variance'],
    ['10-history-acceptance', 'history-confidence']
  ]) {
    await view(`screen-space-reflection-${value}`);
    await shot(name);
  }
  await view('screen-space-reflection-samples', '1');
  await shot('11-coat-samples');
  await view('screen-space-reflection-temporal', '1');
  await shot('12-coat-temporal');
  await view('none');

  async function capture(name, move = false) {
    const before = await state();
    await page.evaluate(() => window.rendererDevTools.beginCapture({ frames: 24, warmup: 4, timestampEveryAttempts: 1 }));
    if (move) {
      await page.locator('#viewport').click({ position: { x: 700, y: 450 } });
      await page.keyboard.down('Control');
      await page.keyboard.down('KeyW');
    }
    try {
      await page.waitForFunction(() => ['finalized', 'partial'].includes(window.rendererDevTools.status().capture?.state), null, { timeout: 90000 });
    } finally {
      if (move) { await page.keyboard.up('KeyW'); await page.keyboard.up('Control'); }
    }
    const document = await page.evaluate(() => window.rendererDevTools.capture());
    await page.evaluate(() => window.rendererDevTools.releaseCapture());
    assert.equal(document.capture.state, 'finalized');
    const after = await state();
    const distance = Math.hypot(...after.camera.position.map((x, i) => x - before.camera.position[i]));
    if (move) assert.ok(distance > 0.15, 'continuous movement must actually change the camera');
    await writeFile(`${output}/${name}-gpu.json`, JSON.stringify(document, null, 2));
    report.captures.push({ name, distance, before, after, environment: document.environment, costs: summarizeCosts(document, true) });
  }
  await capture('native-aa-static');
  await page.evaluate(() => window.rendererDevTools.setCamera([5.8, 2.8, 7.3], [-0.4, 1.2, -1.6], false));
  await frames(40);
  await capture('native-aa-moving', true);
  await shot('13-after-real-motion');
  await view('screen-space-reflection-history-confidence');
  await page.locator('#viewport').click({ position: { x: 700, y: 450 } });
  await page.keyboard.down('Control');
  await page.keyboard.down('KeyA');
  try { await frames(16); await shot('14-history-during-motion'); }
  finally { await page.keyboard.up('KeyA'); await page.keyboard.up('Control'); }
  await frames(40);
  await shot('15-history-settled');
  await view('screen-space-reflection-samples');
  await shot('16-near-samples');
  await view('screen-space-reflection-sampling');
  await shot('17-near-ray-classification');
  await view('none');
  await page.evaluate(() => {
    const input = document.getElementById('fsr3'); input.checked = false; input.dispatchEvent(new Event('change', { bubbles:true }));
  });
  await frames(40);
  await shot('18-final-no-aa');
  await page.evaluate(() => {
    const input = document.getElementById('fsr3'); input.checked = true; input.dispatchEvent(new Event('change', { bubbles:true }));
  });
  await frames(40);
  await shot('19-final-native-aa-settled');
  }
  assert.deepEqual(report.errors, []);
  assert.deepEqual((await state()).gpuErrors, []);
  report.passed = true;
} catch (e) {
  report.failure = e.stack;
  process.exitCode = 1;
} finally {
  await writeFile(`${output}/${reasonsOnly ? 'reasons-report' : 'report'}.json`, JSON.stringify(report, null, 2));
  await chrome?.close();
  console.log(JSON.stringify({ passed: report.passed, failure: report.failure, errors: report.errors,
    shots: report.shots.map(s => s.name), captures: report.captures.map(c => ({ name:c.name, distance:c.distance })) }));
}
