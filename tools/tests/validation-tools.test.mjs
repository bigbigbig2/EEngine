import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));

function run(cwd, executable, ...args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(executable, args, { cwd, env, encoding: "utf8", windowsHide: true, timeout: 20000 });
}

function expectStatus(result, status, pattern) {
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.equal(result.status, status, output);
  if (pattern) assert.match(output, pattern);
}

async function fixture(t, script) {
  const parent = resolve(tmpdir());
  const prefix = "eengine-validation-";
  const root = await mkdtemp(join(parent, prefix));
  t.after(async () => {
    assert.equal(dirname(resolve(root)), parent);
    assert.match(relative(parent, root), /^eengine-validation-[^/\\]+$/);
    await rm(root, { recursive: true, force: true });
  });
  const write = async (path, text) => {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
  };
  if (script) {
    await mkdir(join(root, "tools"));
    await copyFile(join(repo, "tools", script), join(root, "tools", script));
  }
  return { root, write };
}

test("Node selection fails empty, deduplicates files and keeps skip rules isolated", async (t) => {
  const { root, write } = await fixture(t, "test-node.mjs");
  const ledger = {
    failures: [
      { file: "suite/skip.test.mjs", test: "same name", category: "timeout", skip: true },
      { file: "suite/unloaded.test.mjs", test: "<file>", category: "stale:fixture" }
    ]
  };
  await write("tools/test-node-known-failures.json", JSON.stringify(ledger));
  await write("suite/skip.test.mjs", 'import test from "node:test"; test("same name", () => { throw Error("known"); });');
  await write("suite/active.test.mjs", 'import test from "node:test"; test("same name", () => {});');
  await write("suite/unloaded.test.mjs", 'throw Error("known load failure");');
  await write("only-skipped.test.mjs", 'import test from "node:test"; test.skip("unavailable", () => {});');
  await write("no-tests.test.mjs", "export {};");
  const node = (...args) => run(root, process.execPath, "tools/test-node.mjs", ...args);
  expectStatus(node("missing/**/*.test.mjs"), 1, /No Node test files match/);
  expectStatus(node("only-skipped.test.mjs"), 1, /skip\/todo are not evidence/);
  expectStatus(node("no-tests.test.mjs"), 1, /No Node test cases/);
  expectStatus(node("suite/*.test.mjs", "suite/active.test.mjs"), 0, /files 3\s+pass 1\s+fail 1 \(known 1, new 0\)\s+skipped 0\s+ledger exclusions 1/);
  expectStatus(node("--strict", "suite/*.test.mjs"), 1, /Strict failures \(2\)/);
  expectStatus(node("--update-known", "suite/*.test.mjs"), 1, /Unknown option/);
  expectStatus(node("--json=tools/test-node-known-failures.json", "suite/*.test.mjs"), 1, /cannot overwrite/);
  assert.equal(await readFile(join(root, "tools/test-node-known-failures.json"), "utf8"), JSON.stringify(ledger));
});

test("published WASM requires a receipt covering the tracked artifact", async (t) => {
  const { root, write } = await fixture(t, "check-artifacts.mjs");
  expectStatus(run(root, "git", "init", "-q"), 0);
  await write("vendor/example.wasm", "wasm fixture");
  const hash = createHash("sha256").update("wasm fixture").digest("hex");
  await write("vendor/source.json", JSON.stringify({ hashes: { "example.wasm": hash } }));
  expectStatus(run(root, "git", "add", "--", "vendor"), 0);
  const check = () => run(root, process.execPath, "tools/check-artifacts.mjs");
  expectStatus(check(), 0, /1 receipts, 1 hashes/);
  await write("vendor/source.json", JSON.stringify({ hashes: { "example.wasm": "bad" } }));
  expectStatus(check(), 1, /invalid SHA-256/);
  await write("vendor/source.json", JSON.stringify({ hashes: { "source.json": hash } }));
  expectStatus(check(), 1, /example\.wasm has no hash/);
  expectStatus(run(root, "git", "rm", "-f", "--", "vendor/source.json"), 0);
  expectStatus(check(), 1, /unreadable receipt/);
});

test("documentation checks references without treating historical version labels as current facts", async (t) => {
  const { root, write } = await fixture(t);
  const source = await readFile(join(repo, "tools/check-docs.mjs"), "utf8");
  await write("tools/check-docs.mjs", source.replace('from "yaml"', `from ${JSON.stringify(import.meta.resolve("yaml"))}`));
  expectStatus(run(root, "git", "init", "-q"), 0);
  await write("src/index.ts", "export const example = 1;");
  await write("docs/design.md", "---\nstate: current\nverifies: [src/index.ts]\n---\nWebABI13 moved to WebABI14.\n");
  await write("docs/history/old.md", "---\nstate: history\n---\n[old link](removed.md)\n");
  const check = () => run(root, process.execPath, "tools/check-docs.mjs");
  expectStatus(check(), 0, /2 files.*1 verifies/);
  await write("docs/README.md", "---\nstate: current\nresearchSources:\n  report.md: { state: current }\n---\n");
  await write("docs/research/report.md", "[original](<D:/old tree/docs/design.md:3>)\n[local](../design.md)\n");
  expectStatus(check(), 0, /4 files, 2 links, 1 verifies/);
  await write("docs/research/report.md", "[missing](<D:/old tree/engine/src/missing.ts:21>)\n[local](missing.md)\n");
  await write("docs/research/other.md", "missing header");
  const invalid = check();
  expectStatus(invalid, 1, /broken link: .*engine\/src\/missing.ts/);
  assert.match(invalid.stdout, /broken link: missing.md/);
  assert.match(invalid.stdout, /other.md: frontmatter must declare/);
  await write(".agents/skills/eengine-example/SKILL.md", "[broken](missing.md)\n");
  await write("docs/design.md", "---\nstate: current\nverifies: {files: src/index.ts}\n---\n");
  expectStatus(check(), 1, /verifies\.files must be a list/);
  expectStatus(check(), 1, /eengine-example\/SKILL\.md: broken link/);
});

test("WGSL verification does not write without explicit --write", async (t) => {
  const { root, write } = await fixture(t);
  const path = join(root, "example.ts");
  const original = 'const  shader=/* wgsl */ `fn entry() {}`\n';
  await write("example.ts", original);
  const format = (...args) => run(repo, process.execPath, "tools/format.mjs", ...args, path);
  expectStatus(format("--verify-wgsl"), 1, /1 of 1 files differ/);
  assert.equal(await readFile(path, "utf8"), original);
  expectStatus(format("--check", "--write"), 2, /choose exactly one/);
  assert.equal(await readFile(path, "utf8"), original);
  expectStatus(format("--write", "--verify-wgsl"), 0, /WGSL preservation verified/);
  assert.notEqual(await readFile(path, "utf8"), original);
  expectStatus(format("--verify-wgsl"), 0, /0 of 1 files differ/);
});
