import { chromium } from "../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";
const run = await launchChrome({
  chromium,
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true
});
try {
  const p = run.page;
  await p.setViewportSize({ width: 1920, height: 1080 });
  await p.goto("http://localhost:5173/modules/xegtao-living-room/index.html?devtools=1");
  await p.waitForFunction(() => window.__aoRoom?.report().ready, null, { timeout: 180000 });
  await p.evaluate(() => {
    const r = window.rendererDevTools.inspectRenderer();
    r.setAmbientOcclusionSettings({ radiusMeters: 2, finalValuePower: 2 });
    r.fsr3_enabled = true;
    r.temporal_jitter_enabled = true;
  });
  let f = await p.evaluate(() => window.rendererDevTools.status().frame);
  await p.waitForFunction((f) => window.rendererDevTools.status().frame > f + 160, f, { timeout: 120000 });
  console.log(
    await p.evaluate(async () => {
      const r = window.rendererDevTools.inspectRenderer(),
        owner = r._defaultViewState.ao,
        d = r.device,
        t = owner.active.signal[owner.readIndex];
      const row = Math.ceil((t.width * 8) / 256) * 256,
        b = d.createBuffer({
          size: row * t.height,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        }),
        e = d.createCommandEncoder();
      e.copyTextureToBuffer({ texture: t }, { buffer: b, bytesPerRow: row }, [t.width, t.height]);
      d.queue.submit([e.finish()]);
      await b.mapAsync(GPUMapMode.READ);
      const a = new Uint16Array(b.getMappedRange());
      const decode = (v) => {
        const sign = v >> 15 ? -1 : 1,
          exp = (v >> 10) & 31,
          m = v & 1023;
        return exp === 0 ? (sign * 2 ** -14 * m) / 1024 : sign * 2 ** (exp - 15) * (1 + m / 1024);
      };
      let count = 0,
        sum = 0,
        accepted = 0;
      const histogram = {};
      for (let y = 0; y < t.height; y++)
        for (let x = 0; x < t.width; x++) {
          const i = (y * row) / 2 + x * 4;
          const c = decode(a[i + 2]);
          if (c > 0) {
            count++;
            sum += c;
            accepted += decode(a[i + 3]);
            histogram[Math.floor(c)] = (histogram[Math.floor(c)] ?? 0) + 1;
          }
        }
      b.unmap();
      b.destroy();
      return { count, averageCount: sum / count, averageHistoryWeight: accepted / count, histogram };
    })
  );
  await p.evaluate(() => window.rendererDevTools.release());
} finally {
  await run.close();
}
