import { RENDER_DEBUG_VIEW_OPTIONS } from "../../engine/src/debug/RenderDebugView.ts";
import { SURFEL_GI_DEBUG_VIEWS } from "../../engine/src/render/gi/surfel/SurfelGiSettings.ts";
import type { ControlSection } from "./example-controls.ts";

/** Populate supported diagnostic choices once, before creating the pane. */
export function diagnosticChoices(sections: ControlSection[]): ControlSection[] {
  for (const section of sections)
    for (const field of section.controls) {
      if (field.kind !== "select") continue;
      let choices = field.choices ?? [];
      if (
        ["view", "debug-view", "ssr-debug-view"].includes(field.key) &&
        (field.key !== "view" || !choices.length)
      ) {
        const available = RENDER_DEBUG_VIEW_OPTIONS.filter(
          (option) =>
            option.status === "supported" &&
            ((field.key !== "ssr-debug-view" && (field.key !== "debug-view" || !choices.length)) ||
              option.view.startsWith("screen-space-reflection-"))
        );
        choices = [
          ...choices,
          { value: "none", label: "Final shaded" },
          ...available.map((option) => ({ value: option.view, label: option.label }))
        ];
      } else if (field.key === "gi-debug") {
        choices = SURFEL_GI_DEBUG_VIEWS.map((view) => ({
          value: view,
          label: view === "off" ? "Final shaded" : view.replaceAll("-", " ")
        }));
      } else if (field.key === "lighting-contribution" && !choices.length) {
        choices = [
          "all",
          "background-only",
          "diffuse-only",
          "specular-only",
          "direct-only",
          "aerial-only"
        ].map((value) => ({ value, label: value.replaceAll("-", " ") }));
      }
      field.choices = [...new Map(choices.map((choice) => [choice.value, choice])).values()];
    }
  return sections;
}
