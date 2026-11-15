/** Prototype-only authoring recipe, using the existing native appearance graph.
 * The source pine_twig mask is sRGB, unlike its Non-Color alpha. This recipe
 * admits the measured grayscale mask only; RGB masks need source luminance math.
 * Coverage remains the independent Standard alpha output. This coverage-gated
 * realtime candidate is not claimed identical to Cycles' additive closure.
 */
import { compileCanonicalMaterial } from "../../engine/.test-dist/material/CanonicalMaterial.js";
import { lowerStandardAppearanceGraph } from "../../engine/.test-dist/material/StandardAppearanceGraph.js";
import { snapshotAppearanceTexture } from "../../engine/.test-dist/material/AppearanceGraph.js";
import { AppearanceMaterialDefinition } from "../../engine/.test-dist/material/AppearanceMaterialDefinition.js";

export function attachPineNeedleTransmission(material, maskTexture, { compensateCoverage = false } = {}) {
  if (material.appearance_definition || material.is_unlit || !maskTexture) {
    throw new Error("Pine pilot requires a lit Standard source and its independent grayscale mask");
  }
  material.translucency_color.set(1, 1, 1);
  material.translucency_weight = .4;
  const standard = compileCanonicalMaterial(material);
  const graph = lowerStandardAppearanceGraph(material, standard.samples);
  const nodes = [...graph.nodes];
  const uv = nodes.push({ kind: "input", width: 2, name: "uv0", domain: "surface",
    coordinateDomain: "uv0", range: { low: -3.4028234663852886e38, high: 3.4028234663852886e38 } }) - 1;
  const mask = nodes.push({ kind: "texture", width: 4, uv,
    binding: snapshotAppearanceTexture(maskTexture, "srgb-rgb", [0, 0], [1, 1], 0,
      { low: 0, high: 1 }, [0, 0, 0, 1]) }) - 1;
  const red = nodes.push({ kind: "swizzle", width: 1, source: mask, channels: [0] }) - 1;
  let weight = nodes.push({ kind: "operation", width: 1, op: "multiply",
    args: [graph.outputs.translucencyWeight, red] }) - 1;
  if (compensateCoverage) {
    // Prototype candidate: recover the source additive lobe's expected energy
    // where coverage is nonzero. Keep the actual alpha output untouched. The
    // UNORM8 floor bounds division at filtered edges; zero-alpha source texels
    // with nonzero mask remain an explicitly measured, unrepresentable residual.
    const floor = nodes.push({ kind: "constant", width: 1, value: [1 / 255] }) - 1;
    const denominator = nodes.push({ kind: "operation", width: 1, op: "max",
      args: [graph.outputs.alpha, floor] }) - 1;
    weight = nodes.push({ kind: "operation", width: 1, op: "divide", args: [weight, denominator] }) - 1;
  }
  material.appearance_definition = new AppearanceMaterialDefinition({ nodes,
    outputs: { ...graph.outputs, translucencyWeight: weight } });
  return material;
}
