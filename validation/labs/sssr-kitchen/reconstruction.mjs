import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { chromium } from '../../node_modules/playwright-core/index.mjs';
import { launchChrome } from '../../../tools/gpu-oracle/browser.mjs';
import { summarizeCosts } from '../ao-lighting/costs.mjs';

// Historical checkout is validation only, never a production backend switch.
const baseline = process.argv.includes('--baseline');
const costOnly = process.argv.includes('--cost-only');
const fixedPath = process.argv.includes('--fixed-path');
const label = process.argv.find(x => x.startsWith('--label='))?.slice(8) ?? (baseline ? 'before' : 'after');
assert.match(label, /^[a-z0-9-]+$/);
const root = `.local/validation/sssr-reconstruction-2026-10-30/${label}`;
const port = baseline ? 5183 : 5182;
await mkdir(root, { recursive: true });
const report = { passed: false, baseline, fixedPath, errors: [], shots: [], captures: [],
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: baseline ? '.local/sssr-before' : '.', encoding: 'utf8' }).trim(),
  dirty: baseline ? false : Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()),
  note: 'Serial GPU captures. GPU pass sums exclude copies/clear and idle gaps. Clocks/temperature are not locked. ' +
    (fixedPath ? 'Motion drives the real camera by the same displacement per submitted frame.' :
      'Motion follows the real controller; displacement is reported, not assumed equal.') };
let chrome;
function hardware() {
  try {
    return execFileSync('nvidia-smi', ['--query-gpu=name,temperature.gpu,clocks.current.graphics,clocks.current.memory,utilization.gpu,power.draw,pstate',
      '--format=csv,noheader'], { encoding: 'utf8', windowsHide: true }).trim();
  } catch { return 'nvidia-smi unavailable'; }
}
try {
  chrome = await launchChrome({ chromium, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true, extraArgs: ['--enable-unsafe-webgpu', '--disable-backgrounding-occluded-windows', '--force-device-scale-factor=1'] });
  const page = chrome.page;
  page.on('pageerror', e => report.errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') report.errors.push(m.text()); });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(`http://127.0.0.1:${port}/modules/sssr-kitchen/index.html?devtools=1`);
  const state = () => page.evaluate(() => window.__sssrKitchen.report());
  await page.waitForFunction(() => {
    const s = window.__sssrKitchen?.report();
    if (s?.failure) throw Error(s.failure);
    return s?.ready;
  }, null, { timeout: 240000 });
  await page.addStyleTag({ content: '#panel, #toggle-panel, button { visibility:hidden !important }' });
  const frames = async count => {
    const target = (await state()).frame + count;
    await page.waitForFunction(n => {
      const s = window.__sssrKitchen.report();
      if (s.failure) throw Error(s.failure);
      return s.ready && s.frame >= n;
    }, target, { timeout: 120000 });
  };
  const setting = async (id, value) => {
    await page.evaluate(([id, value]) => {
      const input = document.getElementById(id);
      if (!input) throw Error(`Missing #${id}`);
      if (typeof value === 'boolean') input.checked = value;
      else input.value = value;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, [id, value]);
  };
  const camera = async near => {
    await page.evaluate(near => window.rendererDevTools.setCamera(
      near ? [5.8, 2.8, 7.3] : [8, 4.2, 11.5], near ? [-0.4, 1.2, -1.6] : [-0.4, 1.35, -1.1], false), near);
    await frames(48);
  };
  const shot = async name => {
    await page.screenshot({ path: `${root}/${name}.png` });
    report.shots.push({ name, ...await state() });
  };
  const capture = async (name, move) => {
    const before = await state();
    const hardwareBefore = hardware();
    await page.evaluate(frames => window.rendererDevTools.beginCapture({ frames, warmup: 8, timestampEveryAttempts: 1 }), move ? 24 : 48);
    if (move && fixedPath) {
      // Same physical camera path per submitted frame on both checkouts.
      // This drives the real camera; it does not override motion/Seed/history.
      await page.evaluate(() => {
        const initial = window.__sssrKitchen.report();
        window.__sssrPathStop = false;
        function advance() {
          if (window.__sssrPathStop) return;
          const distance = Math.min(64, window.__sssrKitchen.report().frame - initial.frame) * .035;
          const position = initial.camera.position.map((v, i) => v + initial.camera.forward[i] * distance);
          window.rendererDevTools.setCamera(position, position.map((v, i) => v + initial.camera.forward[i] * 5), false);
          window.__sssrPathRAF = requestAnimationFrame(advance);
        }
        advance();
      });
    } else if (move) {
      await page.locator('#viewport').click({ position: { x: 700, y: 450 } });
      await page.keyboard.down('Control');
      await page.keyboard.down('KeyW');
    }
    try {
      await page.waitForFunction(() => ['finalized', 'partial'].includes(window.rendererDevTools.status().capture?.state), null, { timeout: 120000 });
    } finally {
      if (move && fixedPath) await page.evaluate(() => {
        window.__sssrPathStop = true;
        cancelAnimationFrame(window.__sssrPathRAF);
      });
      else if (move) { await page.keyboard.up('KeyW'); await page.keyboard.up('Control'); }
    }
    const document = await page.evaluate(() => window.rendererDevTools.capture());
    await page.evaluate(() => window.rendererDevTools.releaseCapture());
    assert.equal(document.capture.state, 'finalized');
    const after = await state();
    const distance = Math.hypot(...after.camera.position.map((x, i) => x - before.camera.position[i]));
    if (move) assert.ok(distance > 0.15);
    const scopes = new Map(document.catalogs.scopes.map(s => [s.id, s]));
    const quantiles = values => {
      values.sort((a, b) => a - b);
      return { p50: values[Math.floor((values.length - 1) * .5)], p95: values[Math.floor((values.length - 1) * .95)] };
    };
    const sum = predicate => quantiles(document.frames.map(f => f.timings.reduce((n, t) =>
      n + (t.status === 'available' && predicate(scopes.get(t.scopeId)) ? t.durationMs : 0), 0)));
    await writeFile(`${root}/${name}-gpu.json`, JSON.stringify(document, null, 2));
    report.captures.push({ name, before, after, distance, hardwareBefore, hardwareAfter: hardware(), environment: document.environment,
      costs: summarizeCosts(document, true),
      sssr: sum(s => s?.domain === 'gpu' && s.name.startsWith('SssrRuntime/')),
      fsr3: sum(s => s?.domain === 'gpu' && /Fsr3|FSR3/.test(s.name)),
      gpuPassSum: sum(s => s?.domain === 'gpu'),
      cpuEncode: sum(s => s?.domain === 'cpu' && /encode/.test(s.name)),
      cpuFrame: quantiles(document.frames.map(f => f.cpuEndMs - f.cpuBeginMs)),
      completionLatency: quantiles(document.frames.map(f => f.completionObservedAtHostMs - f.issuedAtHostMs)) });
    await shot(name);
  };
  report.initial = await state();
  assert.equal(report.initial.geometry.meshCount, 54);
  assert.equal(report.initial.temporal.reconstruction, 'fsr3');
  assert.equal(report.initial.temporal.temporalPolicy, 'native');
  for (const quality of process.argv.includes('--high-only') ? ['high'] : ['balanced', 'high']) {
    await setting('quality', quality);
    await camera(false);
    await capture(`${quality}-static`, false);
    if (!process.argv.includes('--static-only')) {
      await camera(true);
      await capture(`${quality}-moving`, true);
    }
  }
  if (!costOnly) {
    await setting('quality', 'balanced');
    await camera(false);
    for (const [name, view] of [
      ['raw', 'raw'], ['reprojected', 'reprojected'], ['endpoint', 'endpoint'],
      ['sampling', 'sampling'], ['reason', 'reprojection-reason'], ['samples', 'samples'],
      ['variance', 'variance'], ['temporal', 'temporal'], ['hit', 'hit-miss']
    ]) {
      if (baseline && ['raw', 'reprojected', 'endpoint'].includes(name)) continue;
      await setting('view', `screen-space-reflection-${view}`);
      await frames(40);
      await shot(name);
    }
    await camera(true);
    for (const [name, view] of [['near-sampling','sampling'], ['near-reason','reprojection-reason'], ['near-samples','samples']]) {
      await setting('view', `screen-space-reflection-${view}`);
      await frames(40);
      await shot(name);
    }
    await setting('lobe', '1');
    await setting('view', 'screen-space-reflection-temporal');
    await frames(40); await shot('coat-temporal');
    await setting('view', 'none');
    await setting('animate', true);
    await frames(40); await shot('moving-target');
    await setting('animate', false);
    await frames(40); await shot('settled-target');
    await setting('enabled', false);
    await frames(40); await shot('sssr-off');
    await setting('enabled', true);
    await frames(40); await shot('sssr-restored');
    await setting('fsr3', false);
    await frames(40); await shot('aa-off');
    await setting('fsr3', true);
    await frames(40); await shot('aa-restored');
  }
  assert.deepEqual(report.errors, []);
  assert.deepEqual((await state()).gpuErrors, []);
  await page.evaluate(() => window.__sssrKitchen.dispose());
  assert.equal((await state()).disposed, true);
  report.passed = true;
} catch (e) { report.failure = e.stack; process.exitCode = 1; }
finally {
  await chrome?.close();
  await writeFile(`${root}/report.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, failure: report.failure, errors: report.errors,
    captures: report.captures.map(c => ({ name: c.name, sssr: c.sssr, fsr3: c.fsr3, distance: c.distance })) }));
}
