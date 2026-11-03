import type { ExampleControls } from "../../shared/example-controls.ts";
import type { StandardMaterial } from "../../../engine/src/material/StandardMaterial.ts";

export const REFLECTION_MATERIAL_PRESET = Object.freeze({
  dungeonRoughness: 0.3,
  groundRoughness: 0.3,
  normalMaps: false
});

// Names authored by build-playground.mjs; these are not part of Dungeon.
const playgroundNames = new Set([
  "Matte slate ground",
  "Warm concrete",
  "Terracotta",
  "Blue lacquer",
  "Brushed steel",
  "Gold metal",
  "Teal rubber",
  "White ceramic"
]);

type MaterialRole = "dungeon" | "ground" | "playground";
interface AuthoredMaterial {
  material: StandardMaterial;
  role: MaterialRole;
  roughness: number;
  normalScale: number;
}

export function setupReflectionMaterials(ui: ExampleControls, onChange: () => void) {
  const originals = new Map<StandardMaterial, AuthoredMaterial>();
  let demoNormalMaps: boolean = REFLECTION_MATERIAL_PRESET.normalMaps;
  let ready = false;

  function refresh(): void {
    const demo = ui.value("reflection-material-mode") === "demo";
    ui.disable("reflection-material-mode", !ready);
    ui.disable("reflection-dungeon-roughness", !ready || !demo);
    ui.disable("reflection-normal-maps", !ready || !demo);
    ui.set("reflection-normal-maps", demo ? demoNormalMaps : true);
    let dungeonCount = 0;
    let groundCount = 0;
    for (const entry of originals.values()) {
      if (entry.role === "dungeon") dungeonCount++;
      if (entry.role === "ground") groundCount++;
    }
    ui.disable("reflection-ground-mode", !ready || groundCount === 0);
    ui.disable(
      "reflection-ground-roughness",
      !ready || groundCount === 0 || ui.value("reflection-ground-mode") !== "polished"
    );
    ui.disable("reflection-material-reset", !ready);
    ui.disable("reflection-material-original", !ready);
    ui.text(
      "reflection-material-state",
      `${demo ? `Dungeon demo · roughness factor ${ui.value("reflection-dungeon-roughness")}` : "Dungeon original materials"}` +
        ` · ${dungeonCount} lit materials · normal maps ${!demo || demoNormalMaps ? "authored" : "flattened"}. ` +
        (groundCount === 0
          ? "No playground ground in this asset."
          : ui.value("reflection-ground-mode") === "polished"
            ? `Ground polished · roughness ${ui.value("reflection-ground-roughness")}.`
            : "Ground original material.")
    );
  }

  function apply(): boolean {
    const demo = ui.value("reflection-material-mode") === "demo";
    const polished = ui.value("reflection-ground-mode") === "polished";
    if (demo && !ui.validate("reflection-dungeon-roughness")) return false;
    if (polished && !ui.isDisabled("reflection-ground-mode") && !ui.validate("reflection-ground-roughness"))
      return false;
    const dungeonValue = Number(ui.value("reflection-dungeon-roughness"));
    const groundValue = Number(ui.value("reflection-ground-roughness"));
    if (demo && (!Number.isFinite(dungeonValue) || dungeonValue < 0 || dungeonValue > 1)) return false;
    if (polished && (!Number.isFinite(groundValue) || groundValue < 0 || groundValue > 1)) return false;
    let changed = false;
    for (const entry of originals.values()) {
      const { material, role } = entry;
      const roughness =
        role === "dungeon" && demo
          ? dungeonValue
          : role === "ground" && polished
            ? groundValue
            : entry.roughness;
      // Numeric edits preserve the compiled graph, ORM channels and texture ownership.
      const normalScale = role === "dungeon" && demo && !demoNormalMaps ? 0 : entry.normalScale;
      changed ||= material.roughness_factor !== roughness || material.normal_scale !== normalScale;
      material.roughness_factor = roughness;
      material.normal_scale = normalScale;
    }
    refresh();
    if (changed) onChange();
    return true;
  }

  function restoreDemoInputs(): void {
    ui.set("reflection-material-mode", "demo");
    ui.set("reflection-dungeon-roughness", String(REFLECTION_MATERIAL_PRESET.dungeonRoughness));
    demoNormalMaps = REFLECTION_MATERIAL_PRESET.normalMaps;
    ui.set("reflection-ground-mode", "polished");
    ui.set("reflection-ground-roughness", String(REFLECTION_MATERIAL_PRESET.groundRoughness));
  }
  restoreDemoInputs();
  for (const key of [
    "reflection-material-mode",
    "reflection-dungeon-roughness",
    "reflection-ground-mode",
    "reflection-ground-roughness"
  ])
    ui.onChange(key, () => {
      apply();
    });
  ui.onChange("reflection-normal-maps", () => {
    demoNormalMaps = ui.flag("reflection-normal-maps");
    apply();
  });
  ui.onAction("reflection-material-reset", () => {
    restoreDemoInputs();
    apply();
  });
  ui.onAction("reflection-material-original", () => {
    ui.set("reflection-material-mode", "original");
    ui.set("reflection-ground-mode", "original");
    apply();
  });
  refresh();
  return {
    register(materials: readonly StandardMaterial[], hasPlayground = false): void {
      for (const material of materials) {
        if (material.is_unlit || originals.has(material)) continue;
        const role =
          !hasPlayground || !playgroundNames.has(material.name)
            ? "dungeon"
            : material.name === "Matte slate ground"
              ? "ground"
              : "playground";
        originals.set(material, {
          material,
          role,
          roughness: material.roughness_factor,
          normalScale: material.normal_scale
        });
      }
      refresh();
      apply();
    },
    refresh,
    setReady(value: boolean): void {
      ready = value;
      refresh();
    },
    clear(): void {
      ready = false;
      originals.clear();
      refresh();
    }
  };
}
