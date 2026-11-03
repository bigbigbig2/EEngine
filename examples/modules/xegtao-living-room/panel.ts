import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";

export const PANEL = {
  title: "XeGTAO / Living Room",
  sections: diagnosticChoices([
    {
      title: "高级参数",
      expanded: true,
      controls: [
        control("view", {
          choices: [
            { value: "clay", label: "白模 + AO" },
            { value: "ambient-occlusion", label: "纯 AO · 单帧空间降噪" },
            { value: "ambient-occlusion-temporal", label: "纯 AO · FSR3 时域重建" },
            { value: "material", label: "原材质 + AO" },
            { value: "ao-normal", label: "AO 重建视空间法线" },
            { value: "ao-view-depth", label: "线性深度 mip 0" },
            { value: "ao-depth-mip1", label: "线性深度 mip 1" },
            { value: "ao-depth-mip2", label: "线性深度 mip 2" },
            { value: "ao-depth-mip3", label: "线性深度 mip 3" },
            { value: "ao-depth-mip4", label: "线性深度 mip 4" },
            { value: "ao-raw", label: "Raw AO · 降噪前" },
            { value: "ao-edges", label: "Edges · 边缘连通性" }
          ],
          value: "clay"
        }),
        control("enabled"),
        control("radius"),
        { key: "radius-preset-0.25", label: "0.25 m", kind: "action" },
        { key: "radius-preset-0.5", label: "0.5 m", kind: "action" },
        { key: "radius-preset-1", label: "1 m", kind: "action" },
        { key: "radius-preset-2", label: "2 m", kind: "action" },
        control("quality", {
          choices: [
            { value: "high", label: "High · 18 样本" },
            { value: "medium", label: "Medium · 8 样本" }
          ],
          value: "high"
        }),
        control("denoise"),
        control("temporal"),
        control("ssr", { value: false }),
        control("lighting-contribution", {
          label: "光照分量",
          choices: [
            { value: "all", label: "全部光照" },
            { value: "diffuse-only", label: "Diffuse IBL" },
            { value: "specular-only", label: "Specular IBL" },
            { value: "base-specular-only", label: "Base specular IBL" },
            { value: "coat-only", label: "Coat IBL" },
            { value: "direct-only", label: "Direct + emissive" },
            { value: "emissive-only", label: "Emissive" }
          ]
        }),
        control("reset-camera", { label: "恢复初始相机" }),
        control("reset-settings"),
        control("capture", { disabled: false }),
        control("export", { label: "导出参数 JSON" }),
        control("scale"),
        control("strength"),
        control("power"),
        control("exposure")
      ]
    },
    { title: "场景与渲染状态", expanded: false, controls: [control("dispose")] }
  ])
};
