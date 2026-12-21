/** Canonical 8-category library navigation. Each module owns its child section, never a root. */
export const PANEL_DIRECTORIES = [
  "场景",
  "相机",
  "环境",
  "光照",
  "后处理",
  "几何",
  "性能",
  "诊断"
] as const;

export type PanelDirectory = (typeof PANEL_DIRECTORIES)[number];

export const PANEL_DIRECTORY_META: Record<PanelDirectory, { subtitle: string }> = {
  场景: { subtitle: "场景专属内容、导演预设与材质切换" },
  相机: { subtitle: "精选观景机位、视野角与导航控制" },
  环境: { subtitle: "昼夜天文、大气光学、云雾降水与全局风场" },
  光照: { subtitle: "VSM 阴影、接触阴影、32-bit VBAO、混合反射与 GI" },
  后处理: { subtitle: "输出重建、曝光测光、调色 LUT 与物理镜头" },
  几何: { subtitle: "虚拟几何 LOD、两阶段 HZB 剔除与远景替身" },
  性能: { subtitle: "实时帧率曲线、显存分布与状态遥测（2 Hz 低开销）" },
  诊断: { subtitle: "调试视图、EEngine DevTools 与帧控生命周期" }
};

export function sectionLocation(title: string): { directory: PanelDirectory; title: string } {
  if (PANEL_DIRECTORIES.includes(title as PanelDirectory)) {
    return { directory: title as PanelDirectory, title };
  }
  if (/^(Ground|Reflection materials|Material & Alpha)/.test(title)) {
    return {
      directory: "场景",
      title: title === "Ground" ? "地面" : title === "Reflection materials" ? "反射材质" : "透明材质与层叠"
    };
  }
  if (/^(Camera|视角|场景 \/ 视角)/.test(title)) {
    return { directory: "相机", title: "导航与机位" };
  }
  if (/^(Exposure|FSR3|Bloom|基础画面|画面输出)/.test(title)) {
    return { directory: "后处理", title };
  }
  if (/^(Sun|Atmosphere|太阳|Volumetric Clouds|Fog)/.test(title)) {
    return {
      directory: "环境",
      title:
        title === "Volumetric Clouds" ? "体积云" : title.startsWith("Fog") ? "雾与参与介质" : "太阳与天空"
    };
  }
  if (/^(GI|VSM|Advanced · XeGTAO|Tracing|Temporal ·)/.test(title)) {
    return { directory: "光照", title };
  }
  if (/^Geometry/.test(title)) {
    return { directory: "几何", title: "几何设置" };
  }
  if (/^(Diagnostics|GPU|Frame|加载|采集|虚拟纹理|场景与渲染状态|场景 \/ GPU)/.test(title)) {
    return { directory: "诊断", title: title === "Diagnostics" ? "运行报告" : title };
  }
  if (title === "Display") {
    return { directory: "诊断", title: "画面诊断" };
  }
  // Explicit nested directory: "环境 / 体积云" places a child section under a root.
  const nested = /^(.+?) \/ (.+)$/.exec(title);
  if (nested && PANEL_DIRECTORIES.includes(nested[1] as PanelDirectory)) {
    return { directory: nested[1] as PanelDirectory, title: nested[2]! };
  }
  return { directory: "场景", title: title === "Scene" ? "示例操作" : title };
}

/** Existing scene controls retain their semantic keys while gaining a stable home. */
export function controlLocation(key: string, section: string): { directory: PanelDirectory; title: string } {
  if (/^(view-none|view-|ao-view-)/.test(key)) {
    return { directory: "诊断", title: "画面诊断" };
  }
  if (
    /^(camera|reset-camera|frame-scene|viewpoint|navigation|move-speed|look-speed|damping|damping-factor|fov|auto-forward|orbit-speed|overview|close-view|detail|travel)$/.test(
      key
    )
  ) {
    return { directory: "相机", title: "导航与机位" };
  }
  if (/^(fullscreen|capture|export)$/.test(key)) {
    if (key === "fullscreen" || (key === "export" && /^(Scene|视角与截图)$/.test(section))) {
      return { directory: "后处理", title: "显示与截图" };
    }
  }
  if (
    /^(tone-mapping|exposure|display-exposure|exposure-|fixed-exposure|apply-exposure|read-exposure|reset-exposure|fsr3|temporal|render-scale|output-scale|native-resolution|jitter|bloom)/.test(
      key
    )
  ) {
    return { directory: "后处理", title: /exposure/.test(key) ? "曝光" : "输出设置" };
  }
  if (/^(background-intensity|background-blur|sun|sky|sun-|aerial-perspective|ibl-)/.test(key)) {
    return {
      directory: "环境",
      title: key.startsWith("background") ? "HDR 背景" : "太阳与天空"
    };
  }
  if (
    /^(lighting|lighting-contribution|view|debug-view|vt-view|ssr-debug-view|ssr-lobe|lobe|vsm-debug-view)$/.test(
      key
    )
  ) {
    return { directory: "诊断", title: "画面诊断" };
  }
  if (key.startsWith("vt-")) {
    return { directory: "诊断", title: "虚拟纹理" };
  }
  if (key === "foliage-hash-scale") {
    return { directory: "场景", title: "叶片材质" };
  }
  if (/^(hzb|sse|foliage-)/.test(key)) {
    return { directory: "几何", title: "几何设置" };
  }
  if (/^(dispose|release|reload|profile|pause|step|export|capture)$/.test(key)) {
    return { directory: "诊断", title: "运行与资源" };
  }
  return sectionLocation(section);
}
