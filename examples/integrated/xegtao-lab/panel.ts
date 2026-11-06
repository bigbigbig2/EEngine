import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";

export const PANEL = {
  title: "XeGTAO / Dungeon",
  sections: diagnosticChoices([
    {
      title: "Scene",
      expanded: true,
      controls: [
        control("view", {
          choices: [
            { value: "none", label: "完整画面" },
            { value: "ambient-occlusion", label: "AO · 全率 Resolve" },
            { value: "ambient-occlusion-temporal", label: "AO · FSR3 时域重建" },
            { value: "ao-spatial", label: "AO Spatial · 低率过滤后" },
            { value: "ao-temporal", label: "AO Temporal · 独立历史" },
            { value: "ao-raw", label: "原始 AO（降噪前）" },
            { value: "ao-edges", label: "边缘连通性" },
            { value: "ao-normal", label: "AO 重建视空间法线" },
            { value: "ao-view-depth", label: "线性深度 mip 0" },
            { value: "ao-depth-mip1", label: "线性深度 mip 1" },
            { value: "ao-depth-mip2", label: "线性深度 mip 2" },
            { value: "ao-depth-mip3", label: "线性深度 mip 3" },
            { value: "ao-depth-mip4", label: "线性深度 mip 4" }
          ],
          value: "ambient-occlusion"
        }),
        control("enabled"),
        control("ao-mode"),
        control("radius", { label: "半径（米）", value: 1, min: 0.01, max: 10, step: 0.05 }),
        control("scale", { step: 0.1 }),
        control("strength"),
        control("power"),

        control("lighting", {
          label: "照明",
          choices: [
            { value: "all", label: "完整照明" },
            { value: "diffuse-only", label: "仅间接漫反射" }
          ]
        }),
        control("exposure", { label: "固定曝光（完整画面）", value: 5, min: 0.01, max: 64, step: 1 }),
        control("temporal", { label: "FSR3 时域（完整画面 / AO 时域预览）" }),
        control("profile", { label: "GPU 分段计时" }),
        { key: "reset", label: "查看完整地牢", kind: "action" },
        control("capture", { label: "导出诊断 JSON", disabled: false }),
        control("dispose")
      ]
    }
  ])
};
