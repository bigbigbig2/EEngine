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

test("named CPU checks reject a missing or broad selection and propagate failure", async (t) => {
  const { root, write } = await fixture(t, "test-node.mjs");
  await write("suite/ok.test.mjs", "import test from 'node:test'; test('ok',()=>{});");
  await write("suite/bad.test.mjs", "import test from 'node:test'; test('bad',()=>{throw Error('bad')});");
  const node = (...args) => run(root, process.execPath, "tools/test-node.mjs", ...args);
  expectStatus(node(), 1, /Specify at least one concrete test file/);
  expectStatus(node("suite/*.test.mjs"), 1, /Specify a concrete/);
  expectStatus(node("suite/ok.test.mjs"), 0);
  expectStatus(node("suite/bad.test.mjs"), 1);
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

test("optional documentation checker reports broken local links only", async (t) => {
  const { root, write } = await fixture(t, "check-docs.mjs");
  expectStatus(run(root, "git", "init", "-q"), 0);
  await write("docs/design.md", "# Design\n");
  await write("README.md", "[design](docs/design.md)\n");
  const check = () => run(root, process.execPath, "tools/check-docs.mjs");
  expectStatus(check(), 0, /2 files, 1 local links/);
  await write("README.md", "[missing](missing.md)\n");
  expectStatus(check(), 1, /broken link: missing.md/);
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
