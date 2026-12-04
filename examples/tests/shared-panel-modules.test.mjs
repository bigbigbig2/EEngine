import assert from "node:assert/strict";
import test from "node:test";
import "./helpers/engine-source-resolution.mjs";
const { mountEffectModules, mountContactShadowModule } = await import("../shared/panel-modules.ts");
const { PANEL_DIRECTORIES, controlLocation } = await import("../shared/panel-layout.ts");
const { VSM_DEFAULT_SETTINGS, resolveVsmSettings } = await import(
  "../../engine/src/render/vsm/VsmSettings.ts"
);
const { AMBIENT_OCCLUSION_DEFAULT_SETTINGS, resolveAmbientOcclusionSettings } = await import(
  "../../engine/src/render/ao/AmbientOcclusionSettings.ts"
);
const { SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS, resolveScreenSpaceReflectionsSettings } = await import(
  "../../engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts"
);
const { GLOBAL_ILLUMINATION_DEFAULTS, globalIlluminationSettings } = await import(
  "../../engine/src/render/gi/GlobalIlluminationSettings.ts"
);
const { panelFrameControl, allowPanelFrame } = await import("../shared/panel-frame-control.ts");

function fixture() {
  const bindings = new Map(),
    actions = new Map(),
    refresh = [];
  const panel = {
    group: (_directory, title) => title,
    folder: (title) => title,
    bind: (folder, setting) => bindings.set(`${folder}/${setting.label}`, setting),
    action: (folder, label, run) => actions.set(`${folder}/${label}`, run),
    note: () => ({ textContent: "" }),
    onRefresh: (run) => refresh.push(run),
    directory: (title) => title
  };
  const writes = [];
  const renderer = {
    shadowVisibilityEnabled: false,
    vsmSettings: { ...VSM_DEFAULT_SETTINGS, depthBiasTexels: 3 },
    ambientOcclusionSettings: { ...AMBIENT_OCCLUSION_DEFAULT_SETTINGS, radiusMeters: 0.5 },
    screenSpaceReflectionsSettings: SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
    globalIlluminationSettings: GLOBAL_ILLUMINATION_DEFAULTS,
    setVsmSettings(patch) {
      writes.push(["vsm", patch]);
      this.vsmSettings = resolveVsmSettings(this.vsmSettings, patch);
    },
    setAmbientOcclusionSettings(patch) {
      writes.push(["ao", patch]);
      this.ambientOcclusionSettings = resolveAmbientOcclusionSettings(this.ambientOcclusionSettings, patch);
    },
    setScreenSpaceReflectionsSettings(patch) {
      writes.push(["sssr", patch]);
      this.screenSpaceReflectionsSettings = resolveScreenSpaceReflectionsSettings(
        this.screenSpaceReflectionsSettings,
        patch
      );
    },
    setGlobalIlluminationSettings(patch) {
      writes.push(["gi", patch]);
      this.globalIlluminationSettings = globalIlluminationSettings(patch, this.globalIlluminationSettings);
    }
  };
  mountEffectModules(panel, () => renderer, ["vsm", "ao", "sssr", "gi"]);
  return { bindings, actions, renderer, writes, refresh };
}

test("mount and readback preserve authored settings without writes", () => {
  const { bindings, renderer, writes, refresh } = fixture();
  for (const setting of bindings.values()) setting.read();
  for (const run of refresh) run();
  assert.deepEqual(writes, []);
  assert.equal(renderer.shadowVisibilityEnabled, false);
  assert.equal(renderer.vsmSettings.depthBiasTexels, 3);
  assert.equal(renderer.ambientOcclusionSettings.radiusMeters, 0.5);
});

test("one effect field changes only its owner and invalid input changes nothing", () => {
  const { bindings, renderer, writes } = fixture();
  const before = renderer.ambientOcclusionSettings;
  bindings.get("VSM/PCSS 光源大小（世界单位）").write(2);
  assert.deepEqual(writes, [["vsm", { lightSize: 2 }]]);
  assert.equal(renderer.ambientOcclusionSettings, before);
  assert.throws(() => bindings.get("VSM/深度偏移（texel）").write(20), /bias|Bias/);
  assert.equal(renderer.vsmSettings.depthBiasTexels, 3);
  assert.equal(writes.length, 1);
});

test("GI profile writes only the GI owner; restore uses the authored preset", () => {
  const { bindings, actions, renderer, writes } = fixture();
  bindings.get("GI/档位").write("quality");
  assert.deepEqual(writes, [["gi", { profile: "quality" }]]);
  assert.equal(renderer.globalIlluminationSettings.profile, "quality");
  assert.throws(() => bindings.get("GI/档位").write("ultra"), /profile/i);
  actions.get("GI/恢复本示例模块预设")();
  assert.deepEqual(renderer.globalIlluminationSettings, GLOBAL_ILLUMINATION_DEFAULTS);
});

test("navigation and observation have stable separate homes", () => {
  assert.equal(PANEL_DIRECTORIES.length, 8);
  assert.equal(controlLocation("camera", "Scene").directory, "相机");
  assert.equal(controlLocation("reset-camera", "Scene").directory, "相机");
  assert.equal(controlLocation("exposure", "Scene").directory, "后处理");
  assert.equal(controlLocation("vt-view", "虚拟纹理").directory, "诊断");
  assert.equal(controlLocation("foliage-hash-scale", "Geometry").directory, "场景");
});

test("VSM local light & foliage fields and BendSSS 3-state controls write directly to owners", () => {
  const { bindings, renderer } = fixture();
  bindings.get("局部光阴影/启用局部光 VSM").write(false);
  bindings.get("局部光阴影/局部光法线偏移（texel）").write(2.5);
  bindings.get("植被与风场阴影/WPO 阴影停用距离（m）").write(64);
  bindings.get("植被与风场阴影/镂空植被阴影最大距（m）").write(120);
  assert.equal(renderer.vsmSettings.localShadowsEnabled, false);
  assert.equal(renderer.vsmSettings.localShadowNormalBias, 2.5);
  assert.equal(renderer.vsmSettings.wpoDisableDistance, 64);
  assert.equal(renderer.vsmSettings.alphaTestedShadowMaxDistance, 120);

  const csBindings = new Map();
  const csPanel = {
    group: (_dir, title) => title,
    folder: (title) => title,
    bind: (folder, setting) => csBindings.set(`${folder}/${setting.label}`, setting),
    onRefresh: () => {},
    directory: (title) => title,
    invalidate: () => {}
  };
  const scene = {
    contactShadows: {
      enabled: "auto",
      surfaceThickness: 0.005,
      bilinearThreshold: 0.06,
      shadowContrast: 4.0,
      ignoreEdgePixels: false,
      useEarlyOut: true,
      maxLocalLights: 4,
      localMaxDistance: 18,
      debugMode: 0
    }
  };
  mountContactShadowModule(csPanel, () => scene);
  assert.equal(csBindings.get("接触阴影 (BendSSS)/接触阴影模式").read(), "auto");
  csBindings.get("接触阴影 (BendSSS)/接触阴影模式").write("on");
  assert.equal(scene.contactShadows.enabled, true);
  csBindings.get("接触阴影 (BendSSS)/接触阴影模式").write("off");
  assert.equal(scene.contactShadows.enabled, false);
  csBindings.get("接触阴影 (BendSSS)/阴影对比度").write(6.0);
  assert.equal(scene.contactShadows.shadowContrast, 6.0);
});

test("single step retries admission but stops after one actual submitted frame", () => {
  const renderer = { frame_count: 10 };
  const state = panelFrameControl(renderer);
  state.paused = true;
  assert.equal(allowPanelFrame(renderer), false);
  state.stepFrom = renderer.frame_count;
  assert.equal(allowPanelFrame(renderer), true);
  assert.equal(
    allowPanelFrame(renderer),
    false,
    "pending asynchronous preparation cannot start a second render"
  );
  state.awaiting = false; // owner reports another admission opportunity
  assert.equal(allowPanelFrame(renderer), true, "admission deferral does not consume the step");
  renderer.frame_count++;
  assert.equal(allowPanelFrame(renderer), false);
  assert.equal(state.stepFrom, null);
  state.paused = false;
  assert.equal(allowPanelFrame(renderer), true);
});
