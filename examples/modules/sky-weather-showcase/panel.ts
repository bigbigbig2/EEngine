import type { ControlSection } from "../../shared/example-controls.ts";

/**
 * Scene-only controls for Dynamic Sky & Weather Showcase.
 * Camera presets, full weather/atmosphere, lighting (VSM/BendSSS/XeGTAO/SSSR/GI),
 * L0–L3 post-processing, geometry, performance telemetry, and diagnostics are
 * mounted uniformly by `mountLibraryPanel`.
 */
export const PANEL: { title: string; sections: ControlSection[] } = {
  title: "Dynamic Sky & Weather",
  sections: [
    {
      title: "场景 / 广场与局地雾体",
      expanded: true,
      controls: [
        {
          key: "groundGridSpacing",
          label: "地面网格间距",
          kind: "select",
          value: "1",
          choices: [
            { value: "1", label: "1 m 网格" },
            { value: "10", label: "10 m 网格" }
          ]
        },
        { key: "localMistEnabled", label: "柱廊局地体积雾", kind: "boolean", value: false },
        { key: "localMistDensity", label: "局地雾体密度", kind: "number", value: 0.75, min: 0.0, max: 3.0, step: 0.05 }
      ]
    }
  ]
};
