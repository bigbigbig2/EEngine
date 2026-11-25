import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packages = ["engine", "validation", "examples"];
const t0 = Date.now();
const seconds = (t) => ((Date.now() - t) / 1000).toFixed(1);

function check(name, args, cwd = root) {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(process.execPath, args, { cwd, windowsHide: true });
    let output = "";
    let startupError;
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.once("error", (error) => { startupError = error; });
    child.once("close", (code, signal) => {
      if (startupError) output += `\n${startupError.message}`;
      if (signal) output += `\nTerminated by ${signal}`;
      const summary = output.trim().split(/\r?\n/).at(-1);
      console.log(code === 0 && summary?.startsWith("PASS  ")
        ? summary
        : `${code === 0 ? "PASS" : "FAIL"}  ${name.padEnd(11)} ${seconds(started)} s`);
      done({ name, code, output });
    });
  });
}

const results = await Promise.all([
  ...packages.map((name) => {
    const cwd = resolve(root, name);
    return check(name, [
      resolve(cwd, "node_modules/typescript/lib/tsc.js"),
      "--noEmit", "--incremental", "--tsBuildInfoFile",
      resolve(cwd, "node_modules/.cache/typecheck.tsbuildinfo"), "--pretty", "false"
    ], cwd);
  }),
  check("docs", [resolve(root, "tools/check-docs.mjs")]),
  check("artifacts", [resolve(root, "tools/check-artifacts.mjs")])
]);
for (const result of results) {
  if (result.code !== 0) console.log(`\n--- ${result.name} ---\n${result.output.trim()}`);
}
console.log(`check:quick ${seconds(t0)} s`);
process.exitCode = results.some((result) => result.code !== 0) ? 1 : 0;
