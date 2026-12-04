/** Stable library navigation. A module owns its child folder, never a root. */
export const PANEL_DIRECTORIES = [
  "场景",
  "光照与环境",
  "渲染效果",
  "后处理与摄影机",
  "画面输出",
  "相机",
  "几何与可见性",
  "诊断与资源"
] as const;
export type PanelDirectory = (typeof PANEL_DIRECTORIES)[number];

export function sectionLocation(title: string): { directory: PanelDirectory; title: string } {
  if (PANEL_DIRECTORIES.includes(title as PanelDirectory))
    return { directory: title as PanelDirectory, title };
  if (/^(Ground|Reflection materials|Material & Alpha)/.test(title))
    return {
      directory: "场景",
      title: title === "Ground" ? "地面" : title === "Reflection materials" ? "反射材质" : "透明材质与层叠"
    };
  if (/^(Camera|视角|场景 \/ 视角)/.test(title)) return { directory: "相机", title: "导航与机位" };
  if (/^(Exposure|FSR3|Bloom|基础画面)/.test(title)) return { directory: "画面输出", title };
  if (/^(Sun|Atmosphere|太阳|Volumetric Clouds|Fog)/.test(title))
    return {
      directory: "光照与环境",
      title:
        title === "Volumetric Clouds" ? "体积云" : title.startsWith("Fog") ? "雾与参与介质" : "太阳与天空"
    };
  if (/^(GI|VSM|Advanced · XeGTAO|Tracing|Temporal ·)/.test(title))
    return { directory: "渲染效果", title };
  if (/^Geometry/.test(title)) return { directory: "几何与可见性", title: "几何设置" };
  if (/^(Diagnostics|GPU|Frame|加载|采集|虚拟纹理|场景与渲染状态|场景 \/ GPU)/.test(title))
    return { directory: "诊断与资源", title: title === "Diagnostics" ? "运行报告" : title };
  if (title === "Display") return { directory: "诊断与资源", title: "画面诊断" };
  // Explicit nested directory: "光照与环境 / 体积云" places a child folder under a root.
  const nested = /^(.+?) \/ (.+)$/.exec(title);
  if (nested && PANEL_DIRECTORIES.includes(nested[1] as PanelDirectory))
    return { directory: nested[1] as PanelDirectory, title: nested[2]! };
  return { directory: "场景", title: title === "Scene" ? "示例操作" : title };
}

/** Existing scene controls retain their semantic keys while gaining a stable home. */
export function controlLocation(key: string, section: string) {
  if (/^(view-none|view-|ao-view-)/.test(key)) return { directory: "诊断与资源" as const, title: "画面诊断" };
  if (
    /^(reset-camera|frame-scene|viewpoint|navigation|move-speed|look-speed|damping|damping-factor|fov|auto-forward|orbit-speed|overview|close-view|detail|travel)$/.test(
      key
    )
  )
    return { directory: "相机" as const, title: "导航与机位" };
  if (/^(fullscreen|capture|export)$/.test(key)) {
    if (key === "fullscreen" || (key === "export" && /^(Scene|视角与截图)$/.test(section)))
      return { directory: "画面输出" as const, title: "显示与截图" };
  }
  if (
    /^(tone-mapping|exposure|display-exposure|exposure-|fixed-exposure|apply-exposure|read-exposure|reset-exposure|fsr3|temporal|render-scale|output-scale|native-resolution|jitter|bloom)/.test(
      key
    )
  )
    return { directory: "画面输出" as const, title: /exposure/.test(key) ? "曝光" : "输出设置" };
  if (/^(background-intensity|background-blur|sun|sky|sun-|aerial-perspective|ibl-)/.test(key))
    return {
      directory: "光照与环境" as const,
      title: key.startsWith("background") ? "HDR 背景" : "太阳与天空"
    };
  if (
    /^(lighting|lighting-contribution|view|debug-view|vt-view|ssr-debug-view|ssr-lobe|lobe|vsm-debug-view)$/.test(
      key
    )
  )
    return { directory: "诊断与资源" as const, title: "画面诊断" };
  if (key.startsWith("vt-")) return { directory: "诊断与资源" as const, title: "虚拟纹理" };
  if (key === "foliage-hash-scale") return { directory: "场景" as const, title: "叶片材质" };
  if (/^(hzb|sse|foliage-)/.test(key)) return { directory: "几何与可见性" as const, title: "几何设置" };
  if (/^(dispose|release|reload|profile|pause|step|export|capture)$/.test(key))
    return { directory: "诊断与资源" as const, title: "运行与资源" };
  return sectionLocation(section);
}
