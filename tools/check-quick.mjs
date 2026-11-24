// Edit check (docs/VALIDATION.md): engine / validation / examples typecheck plus the
// documentation check (tools/check-docs.mjs) and the build-artifact freshness check
// (tools/check-artifacts.mjs), which run after the parallel typechecks.
//
//   npm run check:quick        (node tools/check-quick.mjs)
//
// The three tsc runs are parallel and incremental; each package keeps its
// .tsbuildinfo under <package>/node_modules/.cache/, so an unchanged package
// re-checks quickly. Errors are printed per package after all three finish.
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packages = ["engine", "validation", "examples"];
const t0 = Date.now();
const seconds = (t) => ((Date.now() - t) / 1000).toFixed(1);

const results = await Promise.all(
  packages.map(
    (name) =>
      new Promise((done) => {
        const cwd = resolve(root, name);
        const started = Date.now();
        const tsc = resolve(cwd, "node_modules/typescript/lib/tsc.js");
        const buildInfo = resolve(cwd, "node_modules/.cache/typecheck.tsbuildinfo");
        const child = spawn(
          process.execPath,
          [tsc, "--noEmit", "--incremental", "--tsBuildInfoFile", buildInfo, "--pretty", "false"],
          { cwd, windowsHide: true }
        );
        let output = "";
        child.stdout.on("data", (d) => (output += d));
        child.stderr.on("data", (d) => (output += d));
        child.on("close", (code) => {
          console.log(`${code === 0 ? "PASS" : "FAIL"}  ${name.padEnd(11)} ${seconds(started)} s`);
          done({ name, code, output });
        });
      })
  )
);
const script = (name, file) =>
  new Promise((done) => {
    const child = spawn(process.execPath, [resolve(root, file)], { cwd: root, windowsHide: true });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("close", (code) => done({ name, code, output }));
  });
for (const r of await Promise.all([script("docs", "tools/check-docs.mjs"), script("artifacts", "tools/check-artifacts.mjs")])) {
  console.log(r.output.trim().split(/\r?\n/).at(-1));
  results.push(r);
}
for (const r of results) if (r.code !== 0) console.log(`\n--- ${r.name} ---\n${r.output.trim()}`);
console.log(`check:quick ${seconds(t0)} s`);
process.exitCode = results.some((r) => r.code !== 0) ? 1 : 0;
