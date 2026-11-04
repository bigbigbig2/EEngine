import "./helpers/engine-source-resolution.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  GI_FIELDS,
  dungeonGiControls,
  dungeonGiStartup,
  connectDungeonGiControls
} from "../integrated/dungeon-warkarma-texture-compression/surfel-gi-controls.ts";
import { PANEL } from "../integrated/dungeon-warkarma-texture-compression/panel.ts";
import {
  SURFEL_GI_DEFAULTS,
  SURFEL_GI_DEBUG_VIEWS,
  surfelGiSettings
} from "../../engine/src/render/gi/surfel/SurfelGiSettings.ts";

test("Dungeon defaults off and exposes every current GI setting and debug view", () => {
  for (const query of ["", "gi=0", "gi=invalid"]) {
    assert.equal(dungeonGiStartup(new URLSearchParams(query)).enabled, false);
  }
  assert.equal(dungeonGiStartup(new URLSearchParams("gi=1")).capacity, 32768);
  assert.equal(dungeonGiStartup(new URLSearchParams("gi=quality")).capacity, 65536);
  assert.equal(dungeonGiStartup(new URLSearchParams("gi=donor")).capacity, 262144);
  assert.deepEqual(Object.values(GI_FIELDS).sort(), Object.keys(SURFEL_GI_DEFAULTS).sort());
  const folder = PANEL.sections.find((section) => section.title === "Surfel GI V2");
  assert.equal(folder.expanded, true);
  const fields = new Map(folder.controls.map((field) => [field.key, field]));
  assert.equal(fields.get("gi").value, false);
  assert.deepEqual(
    fields.get("gi-debug").choices.map((choice) => choice.value),
    [...SURFEL_GI_DEBUG_VIEWS]
  );
  for (const field of dungeonGiControls().filter((field) => field.kind === "number")) {
    assert.ok(field.step > 0);
  }
});

test("Dungeon GI bindings patch only edited settings, retain off and reset without enabling", async () => {
  const oldLocation = globalThis.location,
    oldHistory = globalThis.history;
  globalThis.location = { href: "http://localhost/demo" };
  const urls = [];
  globalThis.history = { replaceState: (_state, _title, url) => urls.push(String(url)) };
  try {
    const bindings = new Map(),
      actions = new Map(),
      statuses = new Map(),
      patches = [];
    const ui = {
      panel: { disposed: false },
      connect: (key, owner) => bindings.set(key, owner),
      disable() {},
      set() {},
      onAction: (key, action) => actions.set(key, action),
      status: (key, _control, read) => statuses.set(key, read)
    };
    let reads = 0,
      cleared = 0;
    const renderer = {
      surfelGiSettings: SURFEL_GI_DEFAULTS,
      setSurfelGiSettings(patch) {
        patches.push(patch);
        this.surfelGiSettings = surfelGiSettings(patch, this.surfelGiSettings);
      },
      async readSurfelGiDiagnostics() {
        reads++;
        return { diagnostics: [{ rays: 12 }] };
      }
    };
    connectDungeonGiControls(
      ui,
      renderer,
      () => {},
      () => cleared++
    );
    assert.equal(patches.length, 0);
    for (const [key, setting] of Object.entries(GI_FIELDS)) {
      const value =
        setting === "debug"
          ? "irradiance"
          : typeof SURFEL_GI_DEFAULTS[setting] === "boolean"
            ? !SURFEL_GI_DEFAULTS[setting]
            : setting === "guidingStrength"
              ? 0.5
              : setting === "cascades"
                ? 4
                : 2;
      bindings.get(key).write(value);
      assert.deepEqual(patches.at(-1), { [setting]: value });
      assert.equal(bindings.get(key).read(), value);
    }
    assert.ok(cleared > 0);
    bindings.get("gi-profile").write("quality");
    assert.equal(renderer.surfelGiSettings.capacity, 65536);
    assert.equal(bindings.get("gi-profile").read(), "quality");
    bindings.get("gi-samples").write(8);
    assert.equal(bindings.get("gi-profile").read(), "custom");
    bindings.get("gi-profile").write("off");
    bindings.get("gi-debug").write("normals");
    assert.equal(renderer.surfelGiSettings.enabled, false);
    assert.equal(renderer.surfelGiSettings.baseSamples, 8);
    await actions.get("gi-read")();
    assert.equal(reads, 0);
    bindings.get("gi").write(true);
    bindings.get("gi-diagnostics").write(true);
    await actions.get("gi-read")();
    assert.equal(reads, 1);
    assert.match(statuses.get("gi-counter-result")(), /"rays":12/);
    actions.get("gi-reset")();
    assert.deepEqual(renderer.surfelGiSettings, SURFEL_GI_DEFAULTS);
    assert.equal(new URL(urls.at(-1)).searchParams.get("gi"), "0");
  } finally {
    globalThis.location = oldLocation;
    globalThis.history = oldHistory;
  }
});
