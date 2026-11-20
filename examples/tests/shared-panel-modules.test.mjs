import assert from "node:assert/strict";
import test from "node:test";
import "./helpers/engine-source-resolution.mjs";
import { mountEffectModules } from "../shared/panel-modules.ts";
import { PANEL_DIRECTORIES, controlLocation } from "../shared/panel-layout.ts";
import { VSM_DEFAULT_SETTINGS, resolveVsmSettings } from "../../engine/src/render/vsm/VsmSettings.ts";
import {
  AMBIENT_OCCLUSION_DEFAULT_SETTINGS,
  resolveAmbientOcclusionSettings
} from "../../engine/src/render/ao/AmbientOcclusionSettings.ts";
import {
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
  resolveScreenSpaceReflectionsSettings
} from "../../engine/src/render/reflections/ScreenSpaceReflectionsSettings.ts";
import {
  GLOBAL_ILLUMINATION_DEFAULTS,
  globalIlluminationSettings
} from "../../engine/src/render/gi/GlobalIlluminationSettings.ts";
import { panelFrameControl, allowPanelFrame } from "../shared/panel-frame-control.ts";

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
  assert.equal(PANEL_DIRECTORIES.length, 7);
  assert.equal(controlLocation("reset-camera", "Scene").directory, "相机");
  assert.equal(controlLocation("exposure", "Scene").directory, "画面输出");
  assert.equal(controlLocation("vt-view", "虚拟纹理").directory, "诊断与资源");
  assert.equal(controlLocation("foliage-hash-scale", "Geometry").directory, "场景");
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
