import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import "./helpers/engine-source-resolution.mjs";
import { ControlProbe } from "./helpers/control-probe.mjs";
const { PANEL } = await import("../integrated/dungeon-warkarma-texture-compression/panel.ts");
import { setupReflectionMaterials } from "../integrated/dungeon-warkarma-texture-compression/reflection-materials.ts";

function harness(run) {
  const ui = new ControlProbe(PANEL.sections);
  let changes = 0;
  const panel = setupReflectionMaterials(ui, () => changes++);
  const controls = new Map();
  const get = (key) => {
    if (!controls.has(key))
      controls.set(key, {
        get value() {
          return ui.value(key);
        },
        set value(value) {
          ui.values.set(key, value);
        },
        get checked() {
          return ui.flag(key);
        },
        set checked(value) {
          ui.values.set(key, value);
        },
        get disabled() {
          return ui.isDisabled(key);
        },
        set disabled(value) {
          ui.disable(key, value);
        },
        get textContent() {
          return ui.text(key);
        },
        valid: true,
        emit(event = "change") {
          if (event === "click") ui.run(key);
          else if (this.valid) ui.edit(key, ui.draft(key));
        }
      });
    return controls.get(key);
  };
  assert.equal(ui.isDisabled("reflection-material-mode"), true);
  panel.setReady(true);
  run(panel, get, () => changes);
}

function material(name, roughness = 1, normalScale = 0.8, unlit = false) {
  return {
    name,
    roughness_factor: roughness,
    normal_scale: normalScale,
    is_unlit: unlit,
    metallic_factor: 0.4,
    texture_orm: {},
    texture_normal: {},
    texture_occlusion: {},
    diffuse_color: {},
    appearance_definition: {}
  };
}

test("Dungeon demo overrides only intended numeric inputs and restores exact originals without drift", () => {
  harness((panel, get, changes) => {
    const dungeon = material("Global_Wood");
    const ground = material("Matte slate ground", 0.92);
    const concrete = material("Warm concrete", 0.85);
    const flame = material("Torch_Flame", 1, 1, true);
    const originals = [dungeon, ground, concrete, flame].map((m) => ({ ...m }));
    const batch = [dungeon, ground, concrete, flame];
    panel.register(batch, true);
    assert.equal(dungeon.roughness_factor, 0.3);
    assert.equal(dungeon.normal_scale, 0);
    assert.equal(ground.roughness_factor, 0.3);
    assert.equal(ground.normal_scale, 0.8);
    assert.deepEqual(concrete, originals[2]);
    assert.deepEqual(flame, originals[3]);
    assert.equal(get("reflection-ground-mode").disabled, false);
    assert.equal(get("reflection-normal-maps").checked, false);
    const firstChanges = changes();
    panel.register(batch, true);
    assert.equal(changes(), firstChanges, "No-op registration does not invalidate history");
    get("reflection-dungeon-roughness").value = "0.25";
    get("reflection-dungeon-roughness").emit();
    get("reflection-ground-roughness").value = "0.4";
    get("reflection-ground-roughness").emit();
    get("reflection-normal-maps").checked = true;
    get("reflection-normal-maps").emit();
    assert.equal(dungeon.roughness_factor, 0.25);
    assert.equal(dungeon.normal_scale, 0.8);
    assert.equal(ground.roughness_factor, 0.4);
    for (const key of [
      "texture_orm",
      "texture_normal",
      "texture_occlusion",
      "metallic_factor",
      "diffuse_color",
      "appearance_definition"
    ]) {
      assert.equal(dungeon[key], originals[0][key], key);
    }
    get("reflection-material-mode").value = "original";
    get("reflection-material-mode").emit();
    assert.deepEqual(dungeon, originals[0]);
    assert.equal(ground.roughness_factor, 0.4, "Ground is independent of Dungeon mode");
    assert.equal(get("reflection-normal-maps").disabled, true);
    get("reflection-material-original").emit("click");
    batch.forEach((m, i) => assert.deepEqual(m, originals[i]));
    get("reflection-material-reset").emit("click");
    assert.equal(dungeon.normal_scale, 0);
    assert.equal(dungeon.roughness_factor, 0.3);
    assert.equal(ground.roughness_factor, 0.3);
    panel.register(batch, true);
    get("reflection-material-original").emit("click");
    batch.forEach((m, i) => assert.deepEqual(m, originals[i]));
    const before = changes();
    get("reflection-material-original").emit("click");
    assert.equal(changes(), before);
  });
});

test("Reflection material controls reject invalid edits atomically and accept later raw batches", () => {
  harness((panel, get, changes) => {
    const first = material("Stone", 0.9, 0.7);
    panel.register([first]);
    assert.equal(get("reflection-ground-mode").disabled, true);
    const before = changes();
    get("reflection-dungeon-roughness").value = "2";
    get("reflection-dungeon-roughness").emit();
    assert.equal(first.roughness_factor, 0.3);
    assert.equal(changes(), before);
    get("reflection-dungeon-roughness").value = "";
    get("reflection-dungeon-roughness").valid = false;
    get("reflection-dungeon-roughness").emit();
    assert.equal(first.roughness_factor, 0.3);
    get("reflection-material-original").emit("click");
    assert.equal(first.roughness_factor, 0.9, "Invalid inactive demo input cannot block original restore");
    const later = material("Wall", 0.73, 1.2);
    panel.register([later]);
    assert.equal(later.roughness_factor, 0.73);
    get("reflection-dungeon-roughness").valid = true;
    get("reflection-material-reset").emit("click");
    assert.equal(later.roughness_factor, 0.3);
    assert.equal(later.normal_scale, 0);
    get("reflection-material-original").emit("click");
    assert.equal(later.roughness_factor, 0.73);
    assert.equal(later.normal_scale, 1.2);
    panel.clear();
    panel.refresh();
    assert.match(get("reflection-material-state").textContent, /0 lit materials/);
  });
});

test("Cooked configuration runs after cell activation and before GPU material preparation", () => {
  const source = readFileSync(new URL("../lib/cooked-scene.ts", import.meta.url), "utf8");
  const register = source.indexOf("configureMaterials?.(source.materials)");
  assert.ok(register > source.indexOf("await source.activateCell(cell, scene, signal)"));
  assert.ok(register < source.indexOf("renderer.prepare(scene)"));
  const keys = new Set(PANEL.sections.flatMap((section) => section.controls).map((field) => field.key));
  for (const id of [
    "reflection-material-mode",
    "reflection-dungeon-roughness",
    "reflection-normal-maps",
    "reflection-ground-mode",
    "reflection-ground-roughness"
  ]) {
    assert.ok(keys.has(id), `Missing ${id} control`);
  }
});
