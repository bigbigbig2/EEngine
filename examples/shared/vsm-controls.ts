import {
  VSM_DEFAULT_SETTINGS,
  type VsmSettings,
  type VsmFilterMode,
  type VsmDebugView
} from "../../OEngine/src/render/vsm/VsmSettings.ts";
import type { Renderer } from "../../OEngine/src/index.ts";

const controls = [
  ["vsm-radius", "filterRadiusTexels"],
  ["vsm-depth-bias", "depthBiasTexels"],
  ["vsm-angular-bias", "angularBiasTexels"],
  ["vsm-coverage", "clipExtentScale"],
  ["vsm-transition", "clipTransitionRatio"]
] as const;

export const VSM_DEMO_PRESET = Object.freeze({
  filterMode: "stable-pcf",
  debugView: "none",
  clipExtentScale: 0.25,
  clipTransitionRatio: 0.11,
  filterRadiusTexels: 1.5,
  depthBiasTexels: 8,
  angularBiasTexels: 0.45,
  dirtyPageBudget: 1287,
} satisfies Partial<VsmSettings>);

export function setupVsmControls(getRenderer: () => Renderer | undefined, onChange: () => void) {
  const input = (id: string) => document.getElementById(id) as HTMLInputElement;
  const filter = document.getElementById("vsm-filter") as HTMLSelectElement;
  const view = document.getElementById("vsm-debug-view") as HTMLSelectElement;
  const dirtyBudget = document.getElementById("vsm-dirty-budget") as HTMLInputElement;
  const dirtyBudgetValue = document.getElementById("vsm-dirty-budget-value")!;
  const note = document.getElementById("vsm-debug-note")!;
  const notes: Record<VsmDebugView, string> = {
    none: "正常画面。参数在松开滑块后应用；调试视图关闭时不执行额外采样。",
    visibility: "白=受光，黑=遮挡，紫=无有效页，青=无 caster / 不接收阴影。",
    "clip-level": "实际采样层级：0 红、1 橙、2 黄、3 绿、4 蓝、5 紫。失效页为亮紫；颜色经过显示映射。",
    "page-state":
      "绿 Fine · 蓝 Coarse · 紫 Missing · 红 Stale · 黄 Dirty · 灰 Outside · 青 无 caster / 不接收阴影。"
  };
  function label(id: string) {
    const value = Number(input(id).value);
    document.getElementById(`${id}-value`)!.textContent =
      `${value.toFixed(2)}${id === "vsm-coverage" || id === "vsm-transition" ? " ×" : ""}`;
  }
  function sync() {
    const renderer = getRenderer();
    const settings = renderer?.vsmSettings ?? { ...VSM_DEFAULT_SETTINGS, ...VSM_DEMO_PRESET };
    for (const [id, key] of controls) {
      input(id).value = String(settings[key]);
      label(id);
    }
    filter.value = settings.filterMode;
    dirtyBudget.value = String(settings.dirtyPageBudget);
    dirtyBudgetValue.textContent = String(settings.dirtyPageBudget);
    input("vsm-radius").disabled = settings.filterMode !== "soft-pcss";
    if (settings.filterMode !== "soft-pcss") {
      document.getElementById("vsm-radius-value")!.textContent =
        settings.filterMode === "stable-pcf" ? "Castano 9-tap" : "Single texel";
    }
    view.value = settings.debugView;
    note.textContent = notes[settings.debugView];
  }
  for (const [id, key] of controls) {
    input(id).addEventListener("input", () => label(id));
    input(id).addEventListener("change", () => {
      const renderer = getRenderer();
      if (!renderer) return;
      const patch: Partial<VsmSettings> = { [key]: Number(input(id).value) };
      renderer.setVsmSettings(patch);
      onChange();
      sync();
    });
  }
  filter.addEventListener("change", () => {
    getRenderer()?.setVsmSettings({ filterMode: filter.value as VsmFilterMode });
    onChange();
    sync();
  });
  view.addEventListener("change", () => {
    getRenderer()?.setVsmSettings({ debugView: view.value as VsmDebugView });
    onChange();
    sync();
  });
  dirtyBudget.addEventListener("input", () => {
    dirtyBudgetValue.textContent = dirtyBudget.value;
  });
  dirtyBudget.addEventListener("change", () => {
    getRenderer()?.setVsmSettings({ dirtyPageBudget: Number(dirtyBudget.value) });
    onChange();
    sync();
  });
  document.getElementById("vsm-rebuild")!.addEventListener("click", () => {
    getRenderer()?.invalidateVsmPages();
    onChange();
  });
  document.getElementById("vsm-reset")!.addEventListener("click", () => {
    getRenderer()?.setVsmSettings({ ...VSM_DEFAULT_SETTINGS, ...VSM_DEMO_PRESET });
    onChange();
    sync();
  });
  sync();
  return { sync };
}
