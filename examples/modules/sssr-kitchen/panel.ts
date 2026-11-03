import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";

export const PANEL = {
  title: "反射材质展厅",
  sections: diagnosticChoices([
    {
      title: "观察什么",
      expanded: true,
      controls: [
        control("view"),
        control("enabled", { label: "启用 SSSR" }),
        { key: "animate", label: "移动青色目标", kind: "boolean", value: false },
        control("quality"),
        {
          key: "variance",
          label: "方差增发阈值",
          kind: "number",
          value: 0.0016,
          min: 0,
          max: 0.01,
          step: 0.0001
        },
        {
          key: "lobe",
          label: "Debug lobe",
          kind: "select",
          choices: [
            { value: "0", label: "Base specular" },
            { value: "1", label: "Clearcoat" }
          ],
          value: "0"
        },
        { key: "roughness", label: "Roughness", kind: "number", value: 0.6, min: 0.05, max: 1, step: 0.01 },
        control("strength", { label: "Strength" }),
        {
          key: "thickness",
          label: "命中厚度",
          kind: "number",
          value: 0.02,
          min: 0.001,
          max: 0.2,
          step: 0.001
        },
        { key: "stability", label: "Stability", kind: "number", value: 0.7, min: 0, max: 1, step: 0.05 },
        control("reset-camera", { label: "恢复相机" }),
        control("reset-settings"),
        control("capture"),
        control("export", { label: "导出参数" })
      ]
    },
    {
      title: "高级观察",
      expanded: false,
      controls: [control("lighting"), control("fsr3", { label: "FSR3 Native AA" }), control("exposure")]
    },
    { title: "场景 / GPU 状态", expanded: false, controls: [control("dispose")] }
  ])
};
