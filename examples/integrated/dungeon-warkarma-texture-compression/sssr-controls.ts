import type {
  Renderer,
  RenderDebugViewName,
  ScreenSpaceReflectionsSettings
} from "../../../OEngine/src/index.ts";
import { RENDER_DEBUG_VIEW_OPTIONS } from "../../../OEngine/src/debug/RenderDebugView.ts";
import { SSSR_KITCHEN_PRESET } from "../../shared/sssr-preset.ts";

const numericControls = [
  ["ssr-variance", "varianceThreshold"],
  ["ssr-roughness", "maxRoughness"],
  ["ssr-thickness", "thicknessMeters"],
  ["ssr-world-scale", "metersPerWorldUnit"],
  ["ssr-stability", "temporalStability"],
  ["ssr-strength", "strength"]
] as const;

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing SSSR control #${id}`);
  return value as T;
}

export function setupSssrControls(getRenderer: () => Renderer | undefined, onChange: () => void) {
  const input = (id: string) => element<HTMLInputElement>(id);
  const quality = element<HTMLSelectElement>("ssr-quality");
  const lobe = element<HTMLSelectElement>("ssr-lobe");
  const view = element<HTMLSelectElement>("ssr-debug-view");
  const display = element<HTMLSelectElement>("debug-view");
  const enabled = input("ssr");
  const options = RENDER_DEBUG_VIEW_OPTIONS.filter(
    (option) => option.status === "supported" && option.view.startsWith("screen-space-reflection-")
  );
  const group = document.createElement("optgroup");
  group.label = "SSSR · Reflection diagnostics";
  for (const option of options) {
    view.add(new Option(option.label, option.view));
    group.append(new Option(option.label, option.view));
  }
  display.append(group);
  const shortcuts = [...document.querySelectorAll<HTMLButtonElement>("[data-sssr-view]")];

  function refresh(): void {
    const renderer = getRenderer();
    if (!renderer) return;
    const activeView = renderer.render_debug_view;
    const reflectionView = options.find((option) => option.view === activeView);
    view.value = reflectionView ? activeView : activeView === "none" ? "none" : "other";
    element("ssr-debug-note").textContent = reflectionView?.reason ??
      (activeView === "none"
        ? "最终着色。切换下面的诊断视图不会额外重置 SSSR 历史；Debug lobe 不改变最终材质。"
        : "当前显示其它模块的调试视图；可在此切回最终着色或 SSSR 诊断。");
    for (const button of shortcuts) {
      button.setAttribute("aria-pressed", String(button.dataset.sssrView === activeView));
    }
    const settings = renderer.screenSpaceReflectionsSettings;
    const active = settings.enabled && settings.strength > 0;
    element("ssr-runtime").textContent =
      `${active ? "SSSR on" : "SSSR off / zero strength"} · ${settings.quality} · ` +
      `roughness < ${settings.maxRoughness.toFixed(2)} · strength ${settings.strength.toFixed(2)}`;
    element("ssr-world-thickness").textContent =
      `${(settings.thicknessMeters / settings.metersPerWorldUnit).toPrecision(4)} world units`;
    element("ssr-color-temporal").textContent = renderer.fsr3_enabled
      ? "FSR3 on · separate color history"
      : "FSR3 off · SSSR history still active when enabled";
    element("ssr-signal-state").textContent = active
      ? "按实际材质 / 射线需求执行；不代表所有像素均命中或接受历史。"
      : "无反射修正；SSSR 调试视图无有效信号。";
  }

  function apply(): void {
    const renderer = getRenderer();
    if (!renderer) return;
    for (const [id] of numericControls) {
      if (!input(id).reportValidity()) return;
    }
    const patch: Partial<ScreenSpaceReflectionsSettings> = Object.fromEntries(
      numericControls.map(([id, key]) => [key, Number(input(id).value)])
    );
    renderer.setScreenSpaceReflectionsSettings({
      ...patch,
      quality: quality.value as ScreenSpaceReflectionsSettings["quality"]
    });
    renderer.screenSpaceReflectionDebugLobe = Number(lobe.value) as 0 | 1;
    refresh();
  }

  function restoreInputs(): void {
    quality.value = SSSR_KITCHEN_PRESET.quality;
    for (const [id, key] of numericControls) input(id).value = String(SSSR_KITCHEN_PRESET[key]);
    lobe.value = "0";
  }
  restoreInputs();
  for (const id of [...numericControls.map(([id]) => id), "ssr-quality", "ssr-lobe"]) {
    element(id).addEventListener("change", () => {
      apply();
      onChange();
    });
  }
  function selectView(value: string): void {
    const renderer = getRenderer();
    if (!renderer || value === "other") return;
    renderer.render_debug_view = value as RenderDebugViewName;
    display.value = value;
    refresh();
    onChange();
  }
  view.addEventListener("change", () => selectView(view.value));
  for (const button of shortcuts) {
    button.addEventListener("click", () => selectView(button.dataset.sssrView!));
  }
  element("ssr-reset").addEventListener("click", () => {
    restoreInputs();
    enabled.checked = true;
    element("ssr-parameters").hidden = false;
    getRenderer()?.setScreenSpaceReflectionsSettings(SSSR_KITCHEN_PRESET);
    apply();
    onChange();
  });
  return { apply, refresh };
}
