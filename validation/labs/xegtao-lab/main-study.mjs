// Installed Chrome + complete Bistro. Diagnostic replay is never a production path.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from '../../node_modules/playwright-core/index.mjs';
import { launchChrome } from '../../../tools/gpu-oracle/browser.mjs';
import { createServer, loadConfigFromFile } from '../../../examples/node_modules/vite/dist/node/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const baselineAt = process.argv.indexOf('--baseline');
const baselinePath = baselineAt >= 0 ? resolve(process.argv[baselineAt + 1]) : null;
const output = resolve(root, '.local/validation/xegtao-main', new Date().toISOString().replaceAll(/[:.]/g, '-'));
await mkdir(output, { recursive: true });
const result = { passed: false, output, baselinePath, errors: [] };
let server, chrome, progress;
try {
  result.hostGpu = execFileSync('nvidia-smi', ['--query-gpu=name,driver_version,memory.total,temperature.gpu,pstate',
    '--format=csv,noheader'], { encoding: 'utf8', windowsHide: true }).trim();
  const loaded = await loadConfigFromFile({ command: 'serve', mode: 'development' },
    resolve(root, 'examples/integrated/xegtao-lab/vite.config.ts'));
  server = await createServer({ ...loaded.config, configFile: false, cacheDir: resolve(output, 'vite-cache'),
    server: { ...loaded.config.server, host: '127.0.0.1', port: 5189, strictPort: false,
      open: false, watch: null, hmr: false } });
  await server.listen();
  chrome = await launchChrome({ chromium,
    executablePath: process.env.CHROME_PATH ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    headless: process.argv.includes('--headless'), extraArgs: ['--enable-unsafe-webgpu',
      '--disable-backgrounding-occluded-windows', '--force-device-scale-factor=1'] });
  result.chrome = { version: chrome.chromeVersion, contextMode: chrome.contextMode };
  const page = chrome.page;
  page.on('pageerror', e => result.errors.push({ type: 'pageerror', message: e.message }));
  page.on('console', m => { if (m.type() === 'error') result.errors.push({ type: 'console', message: m.text() }); });
  page.on('response', r => { if (r.status() >= 400) result.errors.push({ type: 'http', url: r.url(), status: r.status() }); });
  await page.route('**/__ao-main-study.mjs*', async route => route.fulfill({ contentType: 'text/javascript',
    body: await readFile(new URL('./main-study-browser.mjs', import.meta.url), 'utf8') }));
  if (baselinePath) await page.route('**/__ao-main-baseline.wgsl', async route => route.fulfill({
    contentType: 'text/plain', body: await readFile(baselinePath, 'utf8') }));
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/integrated/xegtao-lab/`);
  progress = setInterval(() => {
    void page.evaluate(() => window.__aoLab?.status()).then(async v => {
      console.log('progress', v);
      await writeFile(resolve(output, 'progress.json'), JSON.stringify(v));
    }, e => console.log(e.message));
  }, 20000);
  await page.waitForFunction(() => window.__aoLab?.status().ready || window.__aoLab?.status().failure,
    null, { timeout: 360000 });
  assert.equal(await page.evaluate(() => window.__aoLab.report().failure), null);
  await page.selectOption('#view', 'none');
  await page.selectOption('#quality', 'high');
  await page.locator('#profile').check();
  const frame = await page.evaluate(() => window.__aoLab.status().frame);
  await page.waitForFunction(target => window.__aoLab.status().frame >= target, frame + 180, { timeout: 120000 });
  result.scene = await page.evaluate(() => window.__aoLab.report());
  await page.locator('#viewport').screenshot({ path: resolve(output, 'lit-high.png') });
  await page.locator('#profile').uncheck();
  result.study = await page.evaluate(async ({ root, hasBaseline }) => {
    const study = await import('/__ao-main-study.mjs');
    const main = await import(`${location.origin}/@fs/${root}/engine/src/shaders/xegtao/xegtao_main.ts`);
    const views = await import(`${location.origin}/@fs/${root}/engine/src/render/RenderTargetViews.ts`);
    const baseline = hasBaseline ? await (await fetch('/__ao-main-baseline.wgsl')).text() : null;
    const baselineWgsl = baseline ? () => baseline : main.xeGtaoScalarMainWgsl;
    const result = await window.__aoLab.inspect((renderer, renderOnce) =>
      study.runMainStudy(renderer, renderOnce, baselineWgsl, views.resolveTextureView, 'high',
        hasBaseline ? { code: main.xeGtaoScalarMainWgsl('high'), sampler: true,
          groupSize: main.XE_GTAO_MAIN_WORKGROUP ?? [8,8] } : null));
    result.shaders = study.mainStudyVariants(baselineWgsl('high'), 'high')
      .map(({ name, code }) => ({ name, code }));
    if (hasBaseline) result.shaders.push({ name: 'production', code: main.xeGtaoScalarMainWgsl('high') });
    return result;
  }, { root: root.replaceAll('\\', '/').replace(/\/$/, ''), hasBaseline: !!baselinePath });
  for (const { name, code } of result.study.shaders) await writeFile(resolve(output, `${name}.wgsl`), code);
  delete result.study.shaders;
  if (baselinePath) {
    const production = result.study.results.find(v => v.name === 'production');
    assert(production, 'Production comparison must be present');
    assert.equal(production.rawDifference.max, 0, 'Production raw AO must match the archived baseline on this scene');
    assert.equal(production.edgeDifference.max, 0, 'Production edges must match the archived baseline on this scene');
  }
  result.after = await page.evaluate(() => window.__aoLab.report().diagnostics);
  assert.equal(result.after.validationErrorCount, 0);
  assert.equal(result.after.uncapturedErrorCount, 0);
  assert.equal(result.after.deviceLostCount, 0);
  await page.evaluate(() => window.__aoLab.dispose());
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
  result.passed = true;
} catch (e) {
  result.failure = e.stack ?? String(e);
  process.exitCode = 1;
  if (chrome) {
    result.lastState = await chrome.page.evaluate(() => window.__aoLab?.report()).catch(() => null);
    await chrome.page.screenshot({ path: resolve(output, 'failure.png') }).catch(() => undefined);
  }
} finally {
  clearInterval(progress);
  await writeFile(resolve(output, 'report.json'), JSON.stringify(result, null, 2));
  await chrome?.close();
  if (server) { const close = server.close(); server.httpServer.closeAllConnections(); await close; }
}
console.log(JSON.stringify({ passed: result.passed, output, failure: result.failure,
  study: result.study }, null, 2));
