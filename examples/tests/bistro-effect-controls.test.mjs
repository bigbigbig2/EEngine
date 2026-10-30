import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";

// Engine sources use emitted .js specifiers; this source-only Node test resolves
// those to TypeScript without changing browser/production module resolution.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith(".js") && context.parentURL?.includes("/OEngine/src/")) {
      const source = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
      if (existsSync(source)) return nextResolve(source.href, context);
    }
    return nextResolve(specifier, context);
  }
});
const { setupAoControls } = await import("../integrated/bistro-texture-compression/ao-controls.ts");
const { AO_DEMO_PRESET } = await import("../shared/ao-preset.ts");
const { resolveAmbientOcclusionSettings } = await import("../../OEngine/src/render/ao/AmbientOcclusionSettings.ts");
const { setupVsmControls, VSM_DEMO_PRESET } = await import("../shared/vsm-controls.ts");
const { VSM_DEFAULT_SETTINGS, resolveVsmSettings } = await import("../../OEngine/src/render/vsm/VsmSettings.ts");
hooks.deregister();

const read = (scene, file) => readFileSync(new URL(`../integrated/${scene}-texture-compression/${file}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");

test("Both examples use the requested VSM defaults before initialization and after reset", () => {
  assert.deepEqual(VSM_DEMO_PRESET, {
    filterMode: "stable-pcf", debugView: "none", clipExtentScale: 0.25,
    clipTransitionRatio: 0.11, filterRadiusTexels: 1.5,
    depthBiasTexels: 8, angularBiasTexels: 0.45, dirtyPageBudget: 1287
  });
  const expected = resolveVsmSettings(VSM_DEFAULT_SETTINGS, VSM_DEMO_PRESET);
  const values = {
    "vsm-depth-bias": "8", "vsm-angular-bias": "0.45", "vsm-coverage": "0.25",
    "vsm-transition": "0.11", "vsm-dirty-budget": "1287"
  };
  for (const scene of ["bistro", "dungeon-warkarma"]) {
    const html = read(scene, "index.html");
    for (const [id, value] of Object.entries(values)) {
      assert.equal(html.match(new RegExp(`<input id="${id}"[^>]*value="([^"]+)"`))?.[1], value);
    }
  }
  const oldDocument = globalThis.document;
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, {
      value: "", textContent: "", disabled: false, listeners: new Map(),
      addEventListener(name, fn) { this.listeners.set(name, fn); },
      emit(name) { this.listeners.get(name)?.(); }
    });
    return elements.get(id);
  };
  globalThis.document = { getElementById: get };
  let renderer;
  let changes = 0;
  try {
    const panel = setupVsmControls(() => renderer, () => changes++);
    for (const [id, value] of Object.entries(values)) assert.equal(get(id).value, value);
    assert.equal(get("vsm-radius-value").textContent, "Castano 9-tap");
    assert.equal(get("vsm-radius").disabled, true);
    renderer = {
      vsmSettings: expected,
      setVsmSettings(patch) { this.vsmSettings = resolveVsmSettings(this.vsmSettings, patch); }
    };
    panel.sync();
    get("vsm-depth-bias").value = "2";
    get("vsm-depth-bias").emit("input");
    assert.equal(renderer.vsmSettings.depthBiasTexels, 8, "Only apply on release");
    get("vsm-depth-bias").emit("change");
    assert.equal(renderer.vsmSettings.depthBiasTexels, 2);
    renderer.setVsmSettings({ filterMode: "point", debugView: "visibility", dirtyPageBudget: 1 });
    get("vsm-reset").emit("click");
    assert.deepEqual(renderer.vsmSettings, expected);
    assert.equal(get("vsm-filter").value, "stable-pcf");
    assert.equal(get("vsm-debug-view").value, "none");
    assert.equal(get("vsm-dirty-budget-value").textContent, "1287");
    assert.equal(changes, 2);
  } finally {
    globalThis.document = oldDocument;
  }
});

test("Bistro rendering panel matches Dungeon, excluding the intentionally absent material override", () => {
  const dungeon = read("dungeon-warkarma", "index.html");
  const bistro = read("bistro", "index.html");
  const panel = (html) => html.slice(html.indexOf('<div class="diagnostic-controls">'), html.indexOf('<summary>Camera / controls</summary>'));
  const controls = (html) => [...panel(html).matchAll(/<(input|select|button)\b[^>]*\bid="([^"]+)"[^>]*>/g)]
    .filter(([, , id]) => !id.startsWith("reflection-"))
    .map(([, type, id]) => {
      const tag = html.match(new RegExp(`<${type}\\b(?=[^>]*id="${id}")[^>]*>`))[0];
      const options = type === "select" ? html.slice(html.indexOf(tag) + tag.length).split("</select>")[0] : "";
      return { id, type, value: tag.match(/\bvalue="([^"]*)"/)?.[1], checked: /\bchecked\b/.test(tag), options };
    });
  assert.deepEqual(controls(bistro), controls(dungeon));
  assert.ok(controls(bistro).length > 55, "Compare the complete effect panel, not a small subset");
  assert.doesNotMatch(bistro, /id="reflection-material|id="gtao"|id="sssr"/);
  const main = read("bistro", "main.ts");
  assert.match(main, /screenSpaceReflections: SSSR_KITCHEN_PRESET/);
  assert.match(main, /ambientOcclusion: AO_DEMO_PRESET/);
  assert.match(main, /renderer\.setVsmSettings\(VSM_DEMO_PRESET\)/);
  assert.doesNotMatch(main, /setupReflectionMaterials|roughness_factor\s*=|normal_scale\s*=|texture_normal\s*=/);
  for (const scene of ["bistro", "dungeon-warkarma"]) {
    assert.match(read(scene, "main.ts"), /"\.\.\/\.\.\/shared\/sssr-controls\.ts"/);
    assert.match(read(scene, "main.ts"), /"\.\.\/\.\.\/shared\/vsm-controls\.ts"/);
  }
});

test("Bistro XeGTAO closes all tuning controls, debug selection and preset reset without redundant history reset", () => {
  class Control {
    value = ""; checked = true; hidden = false; disabled = false; valid = true;
    listeners = new Map();
    reportValidity() { return this.valid; }
    addEventListener(name, fn) { this.listeners.set(name, fn); }
    emit(name = "change") { this.listeners.get(name)?.(); }
  }
  const oldDocument = globalThis.document;
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, new Control());
    return elements.get(id);
  };
  globalThis.document = { getElementById: get };
  let changes = 0;
  let settingsCalls = 0;
  const renderer = {
    ambientOcclusionSettings: AO_DEMO_PRESET,
    fsr3_enabled: true,
    render_debug_view: "none",
    setAmbientOcclusionSettings(patch) {
      settingsCalls++;
      this.ambientOcclusionSettings = resolveAmbientOcclusionSettings(this.ambientOcclusionSettings, patch);
    },
    invalidateTemporalHistory() { assert.fail("Use the production effect owner's invalidation"); }
  };
  try {
    const panel = setupAoControls(() => renderer, () => changes++, (view) => get("debug-view").value = view);
    panel.apply();
    assert.deepEqual(renderer.ambientOcclusionSettings, AO_DEMO_PRESET);
    assert.equal(renderer.ambientOcclusionSettings.quality, "ultra");
    assert.equal(renderer.ambientOcclusionSettings.denoisePasses, 3);
    for (const [id, value] of [
      ["ao-radius", "2"], ["ao-world-scale", "2"], ["ao-strength", "0.8"],
      ["ao-power", "3"], ["ao-quality", "high"], ["ao-denoise", "2"],
      ["ao-radius-multiplier", "1.5"], ["ao-falloff", "0.7"],
      ["ao-distribution", "2.5"], ["ao-thin-occluder", "0.2"], ["ao-mip-offset", "4"]
    ]) get(id).value = value;
    get("ao-radius").emit();
    assert.deepEqual(renderer.ambientOcclusionSettings, {
      ...AO_DEMO_PRESET, radiusMeters: 2, metersPerWorldUnit: 2, strength: 0.8,
      finalValuePower: 3, quality: "high", denoisePasses: 2, radiusMultiplier: 1.5,
      falloffRange: 0.7, sampleDistributionPower: 2.5, thinOccluderCompensation: 0.2,
      depthMipSamplingOffset: 4
    });
    const before = settingsCalls;
    get("ao-falloff").valid = false;
    get("ao-falloff").emit();
    assert.equal(settingsCalls, before);
    get("ao-view-spatial").emit("click");
    assert.equal(renderer.render_debug_view, "ambient-occlusion");
    assert.equal(get("debug-view").value, renderer.render_debug_view);
    renderer.fsr3_enabled = false;
    panel.refresh();
    assert.equal(get("ao-view-temporal").disabled, true);
    get("ao-view-temporal").emit("click");
    assert.equal(renderer.render_debug_view, "ambient-occlusion");
    assert.match(get("ao-runtime").textContent, /spatial AO only/);
    get("ao-view-final").emit("click");
    assert.equal(renderer.render_debug_view, "none");
    get("xegtao").checked = false;
    get("xegtao-parameters").hidden = true;
    get("ao-reset").emit("click");
    assert.deepEqual(renderer.ambientOcclusionSettings, AO_DEMO_PRESET);
    assert.equal(get("xegtao").checked, true);
    assert.equal(get("xegtao-parameters").hidden, false);
    assert.equal(renderer.fsr3_enabled, false);
    assert.ok(changes > 0);
  } finally {
    globalThis.document = oldDocument;
  }
});
