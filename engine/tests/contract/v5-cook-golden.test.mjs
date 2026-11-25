import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cookAll, diffManifests, manifestPath, missingInputs, readManifest, root } from "../../../tools/v5-cook-golden.mjs";

// M2-1b: plain cook as OEGPACK 7 / ABI V5 (`--pack-format 7`) for 4 scenes must match the committed
// sha256 manifest byte-for-byte, and every pack must pass full `validate`. The test only compares;
// refresh explicitly with `node tools/v5-cook-golden.mjs --twice --update`.
test("M2-1b: V5 cook output matches golden sha256 manifest", { timeout: 900_000 }, async (t) => {
  assert.ok(existsSync(manifestPath), "golden manifest missing");
  const missing = missingInputs();
  if (missing.length) return t.skip(`cook inputs missing: ${missing.join(", ")}`);
  const expected = readManifest();
  const actual = await cookAll(join(root, ".local/v5-cook-golden/test"));
  const diff = diffManifests(expected, actual);
  assert.deepEqual(diff, [], `V5 cook output differs from golden (${diff.length} files):\n${diff.slice(0, 50).join("\n")}\n` +
    "If intended, run: node tools/v5-cook-golden.mjs --twice --update");
});
