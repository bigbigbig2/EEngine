import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";

export const PANEL = {
  title: "One Model / 100,000 Placements",
  sections: diagnosticChoices([
    {
      title: "Scene",
      expanded: true,
      controls: [
        { key: "model", label: "Model", kind: "file" },
        { key: "move", label: "移动 100 棵", kind: "action", disabled: true },
        { key: "region", label: "卸载 / 重载中间区域", kind: "action", disabled: true }
      ]
    }
  ])
};
