import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { setupSssrControls } from "../integrated/dungeon-warkarma-texture-compression/sssr-controls.ts";
import { SSSR_KITCHEN_PRESET } from "../shared/sssr-preset.ts";
import { resolveScreenSpaceReflectionsSettings } from "../../OEngine/src/render/reflections/ScreenSpaceReflectionsSettings.ts";

class Control {
  value = "";
  checked = true;
  hidden = false;
  valid = true;
  dataset = {};
  children = [];
  listeners = new Map();
  attributes = new Map();
  add(value) { this.children.push(value); }
  append(value) { this.children.push(value); }
  reportValidity() { return this.valid; }
  addEventListener(name, fn) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  emit(name = "change") { for (const fn of this.listeners.get(name) ?? []) fn(); }
  setAttribute(key, value) { this.attributes.set(key, value); }
}

test("Dungeon SSSR controls close defaults, editing, reset and diagnostic selection without global reset", () => {
  const oldDocument = globalThis.document;
  const oldOption = globalThis.Option;
  const controls = new Map();
  const get = (id) => {
    if (!controls.has(id)) controls.set(id, new Control());
    return controls.get(id);
  };
  const shortcut = new Control();
  shortcut.dataset.sssrView = "screen-space-reflection-temporal";
  globalThis.document = {
    getElementById: get,
    createElement: () => new Control(),
    querySelectorAll: () => [shortcut]
  };
  globalThis.Option = class { constructor(text, value) { this.text = text; this.value = value; } };
  let changes = 0;
  let setterCalls = 0;
  const renderer = {
    render_debug_view: "none",
    fsr3_enabled: true,
    screenSpaceReflectionsSettings: SSSR_KITCHEN_PRESET,
    screenSpaceReflectionDebugLobe: 0,
    setScreenSpaceReflectionsSettings(patch) {
      setterCalls++;
      this.screenSpaceReflectionsSettings = resolveScreenSpaceReflectionsSettings(
        this.screenSpaceReflectionsSettings, patch
      );
    },
    invalidateTemporalHistory() { assert.fail("Panel must not manually reset global history"); }
  };
  try {
    const panel = setupSssrControls(() => renderer, () => changes++);
    panel.apply();
    assert.equal(Object.isFrozen(SSSR_KITCHEN_PRESET), true);
    assert.deepEqual(renderer.screenSpaceReflectionsSettings, {
      enabled: true, quality: "balanced", varianceThreshold: 0.0016,
      maxRoughness: 0.6, strength: 1, thicknessMeters: 0.02,
      metersPerWorldUnit: 1, temporalStability: 0.7
    });
    assert.equal(get("ssr-debug-view").children.length, 13);
    const edits = {
      "ssr-quality": "high", "ssr-variance": "0.003", "ssr-roughness": "0.8",
      "ssr-thickness": "0.04", "ssr-world-scale": "2", "ssr-stability": "0.9",
      "ssr-strength": "0.5", "ssr-lobe": "1"
    };
    for (const [id, value] of Object.entries(edits)) get(id).value = value;
    get("ssr-variance").emit();
    assert.deepEqual(renderer.screenSpaceReflectionsSettings, {
      enabled: true, quality: "high", varianceThreshold: 0.003,
      maxRoughness: 0.8, strength: 0.5, thicknessMeters: 0.04,
      metersPerWorldUnit: 2, temporalStability: 0.9
    });
    assert.equal(renderer.screenSpaceReflectionDebugLobe, 1);
    assert.equal(get("ssr-world-thickness").textContent, "0.02000 world units");
    const before = setterCalls;
    get("ssr-variance").valid = false;
    get("ssr-variance").value = "";
    get("ssr-variance").emit();
    assert.equal(setterCalls, before);
    get("ssr-variance").valid = true;
    shortcut.emit("click");
    assert.equal(renderer.render_debug_view, shortcut.dataset.sssrView);
    assert.equal(get("debug-view").value, renderer.render_debug_view);
    assert.equal(setterCalls, before, "Debug view does not edit signal settings");
    assert.equal(shortcut.attributes.get("aria-pressed"), "true");
    renderer.render_debug_view = "ambient-occlusion";
    panel.refresh();
    assert.equal(get("ssr-debug-view").value, "other");
    renderer.fsr3_enabled = false;
    panel.refresh();
    assert.match(get("ssr-color-temporal").textContent, /SSSR history still active/);
    get("ssr").checked = false;
    get("ssr-parameters").hidden = true;
    get("ssr-reset").emit("click");
    assert.deepEqual(renderer.screenSpaceReflectionsSettings, SSSR_KITCHEN_PRESET);
    assert.equal(renderer.screenSpaceReflectionDebugLobe, 0);
    assert.equal(get("ssr").checked, true);
    assert.equal(get("ssr-parameters").hidden, false);
    assert.equal(renderer.render_debug_view, "ambient-occlusion");
    assert.equal(renderer.fsr3_enabled, false);
    assert.ok(changes > 0);
  } finally {
    globalThis.document = oldDocument;
    globalThis.Option = oldOption;
  }
});

test("Dungeon default switches and Kitchen HTML agree with the shared SSSR preset", () => {
  const dungeon = readFileSync(new URL("../integrated/dungeon-warkarma-texture-compression/index.html", import.meta.url), "utf8");
  for (const id of ["vsm", "ssr"]) {
    assert.match(dungeon, new RegExp(`<input\\b(?=[^>]*id="${id}")(?=[^>]*\\bchecked)[^>]*>`));
  }
  const kitchen = readFileSync(new URL("../modules/sssr-kitchen/index.html", import.meta.url), "utf8");
  for (const [id, key] of [
    ["variance", "varianceThreshold"], ["roughness", "maxRoughness"],
    ["thickness", "thicknessMeters"], ["stability", "temporalStability"], ["strength", "strength"]
  ]) {
    const value = kitchen.match(new RegExp(`<input\\b(?=[^>]*id="${id}")[^>]*value="([^"]+)"`));
    assert.equal(Number(value?.[1]), SSSR_KITCHEN_PRESET[key], id);
  }
});
