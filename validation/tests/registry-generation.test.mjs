import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify } from "yaml";
import { generateRegistry } from "../tools/generate-registry.mjs";
import { canonicalJson } from "../src/shared/registry.mjs";

const checkedIn = JSON.parse(await readFile(new URL("../registry.generated.json", import.meta.url), "utf8"));

test("browser registry is reproducible from validation alone and has no governance fields", async () => {
  const actual = await generateRegistry();
  assert.equal(canonicalJson(actual), canonicalJson(checkedIn));
  assert.equal(canonicalJson(await generateRegistry()), canonicalJson(actual));
  for (const entry of actual.cases) {
    assert.equal("domain" in entry, false);
    assert.equal("changedPaths" in entry, false);
  }
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "eengine-registry-"));
  t.after(async () => {
    assert.ok(resolve(root).startsWith(resolve(tmpdir(), "eengine-registry-")));
    await rm(root, { recursive: true, force: true });
  });
  const write = async (file, content) => {
    const path = join(root, file);
    await mkdir(resolve(path, ".."), { recursive: true });
    await writeFile(path, content);
  };
  const entry = { ...checkedIn.cases.find((item) => !item.lab), route: "/cases/sample/index.html" };
  await mkdir(join(root, "labs"));
  await write("cases/sample/index.html", "<!doctype html>");
  await write("cases/sample/case.yaml", stringify(entry));
  await write("profiles/profile.yaml", stringify(checkedIn.profiles[entry.profile]));
  await write("workloads/workload.yaml", stringify(checkedIn.workloads[entry.workloadId]));
  return { root, entry, write };
}

test("generator rejects duplicate YAML keys, profile IDs and case identities", async (t) => {
  const { root, entry, write } = await fixture(t);
  assert.equal((await generateRegistry(root)).cases.length, 1);
  await write("cases/sample/case.yaml", stringify(entry) + "id: duplicate\n");
  await assert.rejects(generateRegistry(root), /unique|duplicate/i);
  await write("cases/sample/case.yaml", stringify(entry));
  await write("profiles/duplicate.yaml", stringify(checkedIn.profiles[entry.profile]));
  await assert.rejects(generateRegistry(root), /duplicate id/);
  await write("profiles/duplicate.yaml", stringify({ ...checkedIn.profiles[entry.profile], id: "other" }));
  await write("cases/duplicate/case.yaml", stringify({ ...entry, route: "/cases/duplicate/index.html" }));
  await write("cases/duplicate/index.html", "<!doctype html>");
  await assert.rejects(generateRegistry(root), /duplicate case id/);
});

test("generator rejects missing pages, escaping routes and lab-directory mismatches", async (t) => {
  const { root, entry, write } = await fixture(t);
  await write("cases/sample/case.yaml", stringify({ ...entry, route: "/cases/missing/index.html" }));
  await assert.rejects(generateRegistry(root), /ENOENT/);
  await write("cases/sample/case.yaml", stringify({ ...entry, route: "/../outside.html" }));
  await assert.rejects(generateRegistry(root), /invalid case route/);
  await write("cases/sample/case.yaml", stringify({ ...entry, lab: true }));
  await assert.rejects(generateRegistry(root), /lab directory mismatch/);
});
