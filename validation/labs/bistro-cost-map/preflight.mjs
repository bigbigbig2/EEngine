import {requireScopedAuthorization} from "../../../tools/execution-authorization.mjs";
import {fileURLToPath as authorizationFileURL} from "node:url";
requireScopedAuthorization(authorizationFileURL(new URL("../../../",import.meta.url)));
// Full default scene preflight. No camera/effect/admission overrides.
import { createServer } from "../../node_modules/vite/dist/node/index.js";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const out = resolve(process.argv[2] ?? ".local/validation/bistro-audit-preflight");
await mkdir(out, { recursive: true });
const server = await createServer({
  configFile: resolve("examples/vite.config.ts"),
  clearScreen: false,
  server: { host: "127.0.0.1", port: 4183, strictPort: true, fs: { allow: [resolve(".")] } },
});
let browser, page;
const result = { started: new Date().toISOString(), errors: [], snapshots: [] };
try {
  await server.listen();
  browser = await chromium.launch({
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: false,
    args: ["--force-device-scale-factor=1"],
    ignoreDefaultArgs: ["--enable-unsafe-swiftshader"],
  });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  page = await context.newPage();
  page.on("pageerror", (e) => result.errors.push(String(e)));
  page.on("console", (e) => {
    if (e.type() === "error") result.errors.push(e.text());
  });
  result.chrome = browser.version();
  const cdp = await browser.newBrowserCDPSession();
  result.system = await cdp.send("SystemInfo.getInfo");
  result.commandLine = await cdp
    .send("Browser.getBrowserCommandLine")
    .catch((e) => ({ unavailable: String(e) }));
  await page.goto("http://127.0.0.1:4183/integrated/bistro-texture-compression/?performanceCapture=1&gi=0&renderScale=1", {
    waitUntil: "domcontentloaded",
  });
  for (let i = 0; i < 120; i++) {
    await page.waitForTimeout(2000);
    const s = await page.evaluate(() => window.bistroDemo?.report() ?? null);
    result.snapshots.push(s);
    await writeFile(resolve(out, "preflight.json"), JSON.stringify(result));
    console.log(
      JSON.stringify({
        seconds: i * 2,
        phase: s?.phase,
        load: s?.load?.fullGeometrySettled,
        frame: s?.renderState?.frame,
        failure: s?.failure,
        resolution: s?.renderState?.resolution,
      }),
    );
    if (s?.failure) throw Error(JSON.stringify(s.failure));
    if (s?.load.fullGeometrySettled && s?.load.fullQualityMs !== null && s.renderState.frame > 150) break;
  }
  result.report = await page.evaluate(() => window.bistroDemo.report());
  result.status = await page.evaluate(() => window.rendererDevTools.status());
  await page.screenshot({ path: resolve(out, "preflight.png") });
  await page.evaluate(() => window.bistroDemo.release());
  result.release = await page.evaluate(() => window.bistroDemo.report().teardown);
} catch (e) {
  result.failure = String(e.stack ?? e);
  process.exitCode = 1;
  console.error(result.failure);
} finally {
  if (page && !page.isClosed()) {
    try {
      await page.evaluate(() => window.bistroDemo?.release());
    } catch (e) {
      result.releaseError = String(e);
    }
  }
  await browser?.close();
  await server.close();
  result.finished = new Date().toISOString();
  await writeFile(resolve(out, "preflight.json"), JSON.stringify(result));
}
