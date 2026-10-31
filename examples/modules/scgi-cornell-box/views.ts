export const GI_VIEWS = new Set([
  "irradiance",
  "confidence",
  "world-only",
  "appearance-world-only",
  "residual",
  "gather-confidence",
  "gather-source",
  "availability"
]);
export const GATHER_VIEWS = new Set(["residual", "gather-confidence", "gather-source"]);
export const COLOR_VIEWS = new Set(["combined", "direct", "appearance-world-only"]);

export interface ViewSelection {
  view: string;
  gi: boolean;
  gather: boolean;
  ao: boolean;
}

/** A selected product brings its producer; disabling a producer leaves its
 * dependent view instead of keeping a selector that cannot display anything. */
export function resolveViewSelection(selection: ViewSelection, changed: string): ViewSelection {
  const next = { ...selection };
  if (changed === "view") {
    if (next.view === "direct") next.gi = false;
    else if (next.view === "combined" || GI_VIEWS.has(next.view)) next.gi = true;
    if (GATHER_VIEWS.has(next.view)) next.gather = true;
    if (next.view === "ao") next.ao = true;
  } else if (changed === "enabled") {
    if (!next.gi) next.gather = false;
    if (!next.gi && GI_VIEWS.has(next.view)) next.view = "combined";
    if (next.gi && next.view === "direct") next.view = "combined";
  } else if (changed === "gather") {
    if (next.gather) {
      next.gi = true;
      if (next.view === "direct") next.view = "combined";
    } else if (GATHER_VIEWS.has(next.view)) next.view = "combined";
  } else if (changed === "ao" && !next.ao && next.view === "ao") next.view = "combined";
  return next;
}

export function viewDescription(view: string, gather: boolean): string {
  switch (view) {
    case "direct":
      return "GI 已关闭，只看点光与材质。若弱环境开启仍含 IBL；当前没有点光投影阴影。";
    case "irradiance":
      return gather
        ? "世界 SH + Gather 修正后的总辐照度，不乘表面底色；颜色说明光照方向与传色。"
        : "世界辐照度，不乘表面底色。Gather 关闭时，它与“仅世界辐照度”相同。";
    case "world-only":
      return "仅世界缓存的 SH 辐照度，不含 Gather。若 Gather 未开启，与总辐照度一致是正常的。";
    case "confidence":
      return "世界场置信度：亮=更高、暗=缺覆盖或低置信度。它不是 AO，也不证明光照物理准确。";
    case "availability":
      return "Native 实际重建覆盖：绿=获得合法 GI，红=无合法支持。与统计置信度分开；红色不是正常阴影。";
    case "appearance-world-only":
      return gather
        ? "完整材质着色，但不消费 Gather 残差；与最终组合对照近场修正。"
        : "完整材质 + 世界 GI。Gather 关闭时，它与最终组合相同。";
    case "residual":
      return "Gather 有符号修正：红=增加能量、蓝=减少能量、黑=接近零。不是完整间接光。";
    case "gather-confidence":
      return "Gather 历史/重投影置信度。已自动开启 Gather，显示真实已提交残差的有效程度。";
    case "gather-source":
      return "实际请求的 Native 源辐射度；紫色=未请求或无效源，不代表紫色照明。";
    case "ao":
      return "XeGTAO 可见度：白=无遮挡、暗=遮挡。直接看 AO 产物，不通过最终颜色 AA。";
    case "depth":
      return "反向 Z 深度，经四次方根增强显示。远处仍偏黑；不是线性深度或表面颜色。";
    case "velocity":
      return "屏幕运动矢量：静止为暗灰，运动以色相/亮度显示，红色为 motion 无效。暂停时拖动相机也会更新。";
    default:
      return "点光直接光 + 世界 GI + 可选 Gather，再经过颜色重建和显示。修改参数自动应用。";
  }
}
