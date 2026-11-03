import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";

export const PANEL = {
  title: "Hello HDR + glTF",
  sections: diagnosticChoices([
    {
      title: "Scene",
      expanded: true,
      controls: [
        {
          key: "tone-mapping",
          label: "Tone mapping",
          kind: "select",
          choices: [
            { value: "engine", label: "EEngine · GT7" },
            { value: "neutral", label: "Neutral" },
            { value: "aces", label: "ACES Filmic" },
            { value: "reinhard", label: "Reinhard" }
          ],
          value: "engine"
        },
        control("exposure", { label: "Exposure", max: 2, step: 0.01 }),
        {
          key: "background-intensity",
          label: "Background intensity",
          kind: "number",
          value: 1,
          min: 0,
          max: 2,
          step: 0.01
        },
        {
          key: "background-blur",
          label: "Background blur",
          kind: "number",
          value: 0,
          min: 0,
          max: 1,
          step: 0.01
        },
        control("reset-camera", { label: "Reset view" })
      ]
    }
  ])
};
