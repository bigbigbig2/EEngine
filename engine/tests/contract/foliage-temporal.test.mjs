import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { foliageSettings } from "../../.test-dist/render/foliage/FoliageSettings.js";

test("foliage sampling profile is explicit and rejects invalid configuration", () => {
  assert.deepEqual(foliageSettings(), { sampling: "stratified", historyProtection: true });
  for (const sampling of ["stable", "stratified", "fast"]) {
    assert.equal(foliageSettings({ sampling }).sampling, sampling);
  }
  assert.throws(() => foliageSettings({ sampling: "random" }), /Unknown/);
  assert.throws(() => foliageSettings({ historyProtection: 1 }), /Unknown/);
});

test("pinned EA scalar texture retains its authenticated bytes, histogram and full phase extent", async () => {
  const root = new URL("../../src/render/assets/foliage/", import.meta.url);
  const source = JSON.parse(await readFile(new URL("fast-source.json", root), "utf8"));
  const bytes = await readFile(new URL("fast-uniform-r8.bin", root));
  assert.equal(source.revision, "2cf53e4bb510d07511fe63a312556d2a2e108c70");
  assert.equal(bytes.length, 128 * 128 * 32);
  assert.equal(source.sources.length, 32);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), source.sha256);
  // Quantization changes the uniform histogram by at most one 8-bit bin.
  for (let frame = 0; frame < 32; frame++) {
    const values = bytes.subarray(frame * 16384, (frame + 1) * 16384);
    const accepted = values.reduce((count, value) => count + (value < 64), 0) / values.length;
    assert.ok(Math.abs(accepted - 0.25) < 1 / 255, `phase ${frame} ${accepted}`);
  }
});
