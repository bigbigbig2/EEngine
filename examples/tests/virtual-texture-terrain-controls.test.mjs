import assert from "node:assert/strict";
import test from "node:test";
import { PANEL } from "../modules/virtual-texture-terrain/panel.ts";
import { control } from "../shared/example-control-definitions.ts";

test("terrain view is a real select with a valid authored startup value", () => {
  const fields = PANEL.sections.flatMap((section) => section.controls);
  const view = fields.find((field) => field.key === "vt-view");
  assert.ok(view);
  assert.equal(view.kind, "select");
  assert.equal(view.label, "显示模式");
  assert.equal(view.value, "vt-fallback-overlay");
  assert.ok(view.choices.some((choice) => choice.value === view.value));
  assert.equal(new Set(fields.map((field) => field.key)).size, fields.length);
  for (const field of fields) {
    assert.equal(typeof field.key, "string");
    assert.ok(field.key.length > 0);
    assert.equal(typeof field.label, "string");
    assert.ok(field.kind);
  }
});

test("the shared factory rejects an unregistered custom control before creating a broken UI", () => {
  assert.throws(() => control("vt-view", { value: "vt-fallback-overlay" }), /Unknown shared example control 'vt-view'/);
  assert.equal(control("debug-view").kind, "select");
});
