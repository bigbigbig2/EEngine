import "./helpers/engine-source-resolution.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const read = (file) => readFile(new URL(`../integrated/sponza/${file}`, import.meta.url), "utf8");

test("Sponza uses official preset: standard with production GI enabled by default", async () => {
  const { SPONZA_GI } = await import("../integrated/sponza/preset.ts");
  assert.equal(SPONZA_GI.enabled, true);
  assert.equal(SPONZA_GI.profile, "performance");
  const main = await read("main.ts");
  assert.doesNotMatch(main, /forceFixedCapture|performanceCapture/);
  assert.match(main, /preset:\s*"standard"/);
  assert.match(main, /mountLibraryPanel\(/);
  assert.doesNotMatch(
    main,
    /ExampleControls|ao-controls|sssr-controls|vsm-controls|SPONZA_EXPOSURE|setSkyLuminanceScale|setSun\(|sunState/
  );
});

test("Sponza GI controls stay on the production GI settings API", async () => {
  const main = await read("main.ts");
  assert.doesNotMatch(main, /surfel|Surfel|setSurfaceCacheGiSettings|surfaceCacheGi:|gi-multi-bounce|gi-debug/);
});
