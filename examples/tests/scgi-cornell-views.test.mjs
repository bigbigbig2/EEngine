import assert from "node:assert/strict";
import test from "node:test";
import { resolveViewSelection, viewDescription } from "../modules/scgi-cornell-box/views.ts";

const initial = { view: "combined", gi: true, gather: false, ao: false };

test("GI and Gather views automatically enable their real producers", () => {
  for (const view of ["irradiance", "confidence", "world-only", "appearance-world-only", "availability"]) {
    assert.equal(resolveViewSelection({ ...initial, view, gi: false }, "view").gi, true);
  }
  for (const view of ["residual", "gather-confidence", "gather-source"]) {
    const selected = resolveViewSelection({ ...initial, view, gi: false }, "view");
    assert.equal(selected.gi, true);
    assert.equal(selected.gather, true);
  }
  assert.equal(resolveViewSelection({ ...initial, view: "ao" }, "view").ao, true);
});

test("disabling producers leaves dependent debug outputs without re-enabling them", () => {
  assert.deepEqual(
    resolveViewSelection({ ...initial, view: "residual", gi: false, gather: true }, "enabled"),
    { ...initial, gi: false }
  );
  assert.equal(resolveViewSelection({ ...initial, view: "residual" }, "gather").view, "combined");
  assert.equal(resolveViewSelection({ ...initial, view: "ao" }, "ao").view, "combined");
  assert.equal(resolveViewSelection({ ...initial, view: "direct" }, "view").gi, false);
  assert.equal(resolveViewSelection({ ...initial, view: "direct" }, "enabled").view, "combined");
});

test("inspection copy distinguishes legitimate equal/zero products", () => {
  assert.match(viewDescription("irradiance", false), /相同/u);
  assert.match(viewDescription("appearance-world-only", false), /相同/u);
  assert.match(viewDescription("velocity", false), /静止/u);
  assert.match(viewDescription("depth", false), /偏黑/u);
  assert.match(viewDescription("availability", false), /红色不是正常阴影/u);
});
