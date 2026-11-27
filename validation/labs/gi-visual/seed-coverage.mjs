// B1 cross-generation seed diagnostic: View tile outcomes around a lease-generation epoch switch.
//
//   node validation/labs/gi-visual/seed-coverage.mjs [--walk=atrium] [--steps=128] [--from=78] [--to=112] [--out=<json>]
//
// One cold load of Sponza, settle, then the stepped closure walk (same poses as walk-timing).
// Every step records the World epoch, accumulated cycles and lattice; steps in [from, to] (and
// every 8th step) also read back the View identity target and histogram the GI_VIEW_REJECTION
// reason of each tile (diagnostics readback, outside any timed span). On an epoch switch it
// reports the per-level share of probes whose world-stable key exists in the previous lattice.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { openLab } from "../host/lab-host.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = resolve(import.meta.dirname, "../../..");
const walk = option("walk", "atrium");
const steps = Number(option("steps", "128"));
const from = Number(option("from", "-1"));
const to = Number(option("to", "112"));
const out = resolve(root, option("out", `.local/validation/gi-b1/seed-coverage-${new Date().toISOString().replaceAll(":", "").replace(/\.\d+/, "")}.json`));
const log = (stage, data = {}) => console.log(JSON.stringify({ stage, ...data }));

let lab;
try {
  lab = await openLab({ folder: "sponza", port: Number(option("port", "4197")),
    chrome: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe"), headed: false });
  const page = lab.page;
  await page.setViewportSize({ width: 1920, height: 1080 });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 600)));
  await page.goto(`${lab.origin}/integrated/sponza/?performanceCapture=1&renderScale=1`, { waitUntil: "domcontentloaded", timeout: 180000 });
  const started = Date.now();
  for (;;) {
    const state = await page.evaluate(() => ({ report: window.sponzaDemo?.report?.() ?? null, devtools: !!window.rendererDevTools }));
    if (state.report?.failure) throw new Error(`example failed: ${JSON.stringify(state.report.failure)}`);
    if (state.devtools && state.report?.ready) break;
    if (Date.now() - started > 300000) throw new Error("example never became ready");
    await page.waitForTimeout(1000);
  }
  const fs = (path) => `/@fs/${root.replaceAll("\\", "/")}/${path}`;
  await page.evaluate(async (u) => (await import(u)).install(), fs("validation/labs/gi-visual/page.mjs"));
  await page.evaluate(() => window.giVisual.takeOver());
  const result = await page.evaluate(async ({ closureUrl, walk, steps, from, to }) => {
    const { WALKS, installClosure } = await import(closureUrl);
    installClosure();
    const gv = window.giVisual;
    window.giClosure.walkPose(walk);
    const settle = await gv.settle({ frames: 90, needGi: true });
    const records = [];
    let lattice = null;
    let previousEpochLattice = null;
    let switchStep = -1;
    for (let step = 0; step < steps; step++) {
      const [position, target] = WALKS[walk](step / 30);
      gv.pose(position, target, false);
      await gv.step(1);
      const e = gv.giEvidence();
      const record = { step, epoch: e?.worldEpoch ?? null, cycles: e?.epochCycles ?? null, snapshot: e?.viewSnapshot ?? null };
      // GPU readback check of the seed itself (first committed snapshot of a new epoch vs the previous one).
      const seed = await gv.seedCheck();
      if (seed !== null) {
        record.seed = seed;
      }
      // The switch step depends on the settle history, so every step is histogrammed by default.
      if ((step >= from && step <= to) || from < 0) {
        record.reasons = await gv.viewReasons();
        // Coverage fallback split: finest-level hit, k levels coarser, unknownTransport.
        record.levels = await gv.viewLevels?.() ?? null;
      }
      const current = gv.worldLattice?.() ?? null;
      if (current !== null && lattice !== null && current.join() !== lattice.join()) {
        // Share of probes per level whose world-stable key exists in the previous lattice.
        const grid = 8;
        const levelOrigin = (level, l) => {
          if (level === 0) {
            return [l[0], l[1], l[2]];
          }
          const spacing = l[3] * 2 ** level;
          return [0, 1, 2].map((axis) => (Math.floor((l[axis] + (grid - 1) * 0.5 * l[3]) / spacing) - (grid / 2 - 1)) * spacing);
        };
        record.inherited = [0, 1, 2, 3].map((level) => {
          const spacing = current[3] * 2 ** level;
          const a = levelOrigin(level, current);
          const b = levelOrigin(level, lattice);
          return [0, 1, 2].reduce((share, axis) => share * Math.max(0, grid - Math.abs(Math.round((a[axis] - b[axis]) / spacing))) / grid, 1);
        });
        record.lattices = { previous: lattice, current };
        previousEpochLattice = lattice;
        switchStep = step;
      }
      // Per-tile attribution of the first steps after a switch, then every 8th step.
      if (switchStep >= 0 && (step - switchStep < 16 || (step - switchStep) % 8 === 0)) {
        record.attribution = await gv.seedAttribution(previousEpochLattice);
      }
      lattice = current;
      records.push(record);
    }
    return { settle, records };
  }, { closureUrl: fs("validation/labs/gi-visual/closure-page.mjs"), walk, steps, from, to });
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify({ walk, steps, from, to, pageErrors, ...result }, null, 1));
  log("done", { out, pageErrors: pageErrors.length, epochs: [...new Set(result.records.map((r) => r.epoch))] });
} finally {
  await lab?.close?.();
}
