import type { StandardShadeMaterial } from "../../../OEngine/src/material/StandardShadeMaterial.ts";

export const REFLECTION_MATERIAL_PRESET = Object.freeze({
  dungeonRoughness: 0.3,
  groundRoughness: 0.3,
  normalMaps: false
});

// Names authored by build-playground.mjs; these are not part of Dungeon.
const playgroundNames = new Set([
  "Matte slate ground", "Warm concrete", "Terracotta", "Blue lacquer",
  "Brushed steel", "Gold metal", "Teal rubber", "White ceramic"
]);

type MaterialRole = "dungeon" | "ground" | "playground";
interface AuthoredMaterial {
  material: StandardShadeMaterial;
  role: MaterialRole;
  roughness: number;
  normalScale: number;
}

export function setupReflectionMaterials(onChange: () => void) {
  const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const mode = element<HTMLSelectElement>("reflection-material-mode");
  const dungeonRoughness = element<HTMLInputElement>("reflection-dungeon-roughness");
  const normals = element<HTMLInputElement>("reflection-normal-maps");
  const groundMode = element<HTMLSelectElement>("reflection-ground-mode");
  const groundRoughness = element<HTMLInputElement>("reflection-ground-roughness");
  const originals = new Map<StandardShadeMaterial, AuthoredMaterial>();
  let demoNormalMaps: boolean = REFLECTION_MATERIAL_PRESET.normalMaps;
  let ready = false;

  function refresh(): void {
    const demo = mode.value === "demo";
    mode.disabled = !ready;
    dungeonRoughness.disabled = !ready || !demo;
    normals.disabled = !ready || !demo;
    normals.checked = demo ? demoNormalMaps : true;
    let dungeonCount = 0;
    let groundCount = 0;
    for (const entry of originals.values()) {
      if (entry.role === "dungeon") dungeonCount++;
      if (entry.role === "ground") groundCount++;
    }
    groundMode.disabled = !ready || groundCount === 0;
    groundRoughness.disabled = !ready || groundCount === 0 || groundMode.value !== "polished";
    element<HTMLButtonElement>("reflection-material-reset").disabled = !ready;
    element<HTMLButtonElement>("reflection-material-original").disabled = !ready;
    element("reflection-material-state").textContent =
      `${demo ? `Dungeon demo · roughness factor ${dungeonRoughness.value}` : "Dungeon original materials"}` +
      ` · ${dungeonCount} lit materials · normal maps ${!demo || demoNormalMaps ? "authored" : "flattened"}. ` +
      (groundCount === 0 ? "No playground ground in this asset." :
        groundMode.value === "polished" ? `Ground polished · roughness ${groundRoughness.value}.` :
          "Ground original material.");
  }

  function apply(): boolean {
    const demo = mode.value === "demo";
    const polished = groundMode.value === "polished";
    if (demo && !dungeonRoughness.reportValidity()) return false;
    if (polished && !groundMode.disabled && !groundRoughness.reportValidity()) return false;
    const dungeonValue = Number(dungeonRoughness.value);
    const groundValue = Number(groundRoughness.value);
    if (demo && (!Number.isFinite(dungeonValue) || dungeonValue < 0 || dungeonValue > 1)) return false;
    if (polished && (!Number.isFinite(groundValue) || groundValue < 0 || groundValue > 1)) return false;
    let changed = false;
    for (const entry of originals.values()) {
      const { material, role } = entry;
      const roughness = role === "dungeon" && demo ? dungeonValue :
        role === "ground" && polished ? groundValue : entry.roughness;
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
    mode.value = "demo";
    dungeonRoughness.value = String(REFLECTION_MATERIAL_PRESET.dungeonRoughness);
    demoNormalMaps = REFLECTION_MATERIAL_PRESET.normalMaps;
    groundMode.value = "polished";
    groundRoughness.value = String(REFLECTION_MATERIAL_PRESET.groundRoughness);
  }
  restoreDemoInputs();
  for (const control of [mode, dungeonRoughness, groundMode, groundRoughness]) {
    control.addEventListener("change", apply);
  }
  normals.addEventListener("change", () => {
    demoNormalMaps = normals.checked;
    apply();
  });
  element("reflection-material-reset").addEventListener("click", () => {
    restoreDemoInputs();
    apply();
  });
  element("reflection-material-original").addEventListener("click", () => {
    mode.value = "original";
    groundMode.value = "original";
    apply();
  });
  refresh();
  return {
    register(materials: readonly StandardShadeMaterial[], hasPlayground = false): void {
      for (const material of materials) {
        if (material.is_unlit || originals.has(material)) continue;
        const role = !hasPlayground || !playgroundNames.has(material.name) ? "dungeon" :
          material.name === "Matte slate ground" ? "ground" : "playground";
        originals.set(material, {
          material, role, roughness: material.roughness_factor, normalScale: material.normal_scale
        });
      }
      refresh();
      apply();
    },
    refresh,
    setReady(value: boolean): void { ready = value; refresh(); },
    clear(): void { ready = false; originals.clear(); refresh(); }
  };
}
