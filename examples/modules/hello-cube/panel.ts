import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";

export const PANEL = {
  title: "Hello Cube",
  sections: diagnosticChoices([
    {
      title: "Scene",
      expanded: true,
      controls: [
        control("reset-camera"),
        { key: "move-cube", label: "移动", kind: "action" },
        { key: "toggle-cube", label: "添加 / 移除", kind: "action" }
      ]
    }
  ])
};
