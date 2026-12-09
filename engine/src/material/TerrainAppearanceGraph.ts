import {
  AppearanceGraphBuilder,
  snapshotAppearanceTexture,
  type AppearanceGraph,
  type AppearanceRef
} from "./AppearanceGraph.js";
import { AppearanceMaterialDefinition } from "./AppearanceMaterialDefinition.js";
import { DrawSide } from "./enums.js";
import type { StandardMaterial } from "./StandardMaterial.js";
import type { Texture } from "../texture/Texture.js";

export interface TerrainDetailLayer {
  readonly albedo: Texture;
  readonly normal: Texture;
  readonly tileRepeat?: number;
  readonly meanLinearRgb?: readonly [number, number, number];
  readonly normalStrength?: number;
  readonly roughness?: number;
}

export interface TerrainCliffLayer {
  readonly albedo: Texture;
  readonly normal: Texture;
  readonly metersPerTile?: number;
  readonly normalStrength?: number;
  readonly roughness?: number;
  /** World normal Y where steep-slope cliff rock begins blending in (default 0.84 ~ 33 deg). */
  readonly slopeStart?: number;
  /** World normal Y where cliff rock reaches full coverage (default 0.56 ~ 56 deg). */
  readonly slopeEnd?: number;
  /** Subtle linear RGB tint harmonizing scanned cliff rock with local biome lighting. */
  readonly albedoTint?: readonly [number, number, number];
}

export interface TerrainAppearanceGraphOptions {
  readonly macroAlbedo: Texture;
  /** Linear biome splat map: R = trail/gravel, G = forest pine humus, B = rock/macro accent, rest = meadow/moss. */
  readonly splat: Texture;
  readonly meadow: TerrainDetailLayer;
  readonly forest: TerrainDetailLayer;
  readonly trail: TerrainDetailLayer;
  /** Optional 4th layer: world-space bi-planar steep-slope cliff rock (zero UV stretching on hillsides). */
  readonly cliff?: TerrainCliffLayer;
  /** Detail ratio modulation strength over macro albedo (default 0.88). */
  readonly detailStrength?: number;
  /** Multi-frequency world-space macro anti-tiling modulation amplitude (default 0.11). */
  readonly antiTileStrength?: number;
  /**
   * Mark open single-sided heightfield terrain two-sided so VSM never backface-culls
   * mountain ridges and leaks low-angle sunlight through solid earth (default true).
   */
  readonly twoSidedShadows?: boolean;
}

/**
 * Builds a GPU-native 3- or 4-layer AAA terrain PBR AppearanceGraph:
 * - Height-modulated splat blending across Meadow/Moss, Forest Humus, and Gravel Trail;
 * - World-space dual-frequency macro anti-tiling breakup (zero extra textures);
 * - Optional Layer 4 World-Space Bi-Planar Steep-Slope Cliff Rock (`XY` + `ZY` projections
 *   driven by `worldPosition` & `worldNormal`, eliminating hillside UV stretching cleanly).
 */
export function buildTerrainAppearanceGraph(
  options: TerrainAppearanceGraphOptions
): AppearanceGraph {
  const g = new AppearanceGraphBuilder();
  const uv0 = g.input("uv0", 2, "surface", undefined, "uv0");
  const worldPos = g.input("worldPosition", 3, "geometry");
  const zero = g.constant(0);
  const one = g.constant(1);

  const ch = (ref: AppearanceRef, idx: number): AppearanceRef => g.swizzle(ref, [idx]);
  const rgb = (ref: AppearanceRef): AppearanceRef => g.swizzle(ref, [0, 1, 2]);
  const xy = (ref: AppearanceRef): AppearanceRef => g.swizzle(ref, [0, 1]);
  const add = (a: AppearanceRef, b: AppearanceRef): AppearanceRef => g.operation("add", a, b);
  const sub = (a: AppearanceRef, b: AppearanceRef): AppearanceRef => g.operation("subtract", a, b);
  const mul = (a: AppearanceRef, b: AppearanceRef): AppearanceRef => g.operation("multiply", a, b);
  const clamp01 = (a: AppearanceRef): AppearanceRef => g.operation("clamp", a, zero, one);

  const mTile = options.meadow.tileRepeat ?? 58;
  const fTile = options.forest.tileRepeat ?? 52;
  const tTile = options.trail.tileRepeat ?? 64;

  const macroAlb = rgb(
    g.texture(snapshotAppearanceTexture(options.macroAlbedo, "srgb-rgb", [0, 0], [1, 1]), uv0)
  );
  const splat = g.texture(snapshotAppearanceTexture(options.splat, "linear-rgb", [0, 0], [1, 1]), uv0);

  const dMAlb = rgb(
    g.texture(snapshotAppearanceTexture(options.meadow.albedo, "srgb-rgb", [0, 0], [mTile, mTile]), uv0)
  );
  const dFAlb = rgb(
    g.texture(snapshotAppearanceTexture(options.forest.albedo, "srgb-rgb", [0, 0], [fTile, fTile]), uv0)
  );
  const dTAlb = rgb(
    g.texture(snapshotAppearanceTexture(options.trail.albedo, "srgb-rgb", [0, 0], [tTile, tTile]), uv0)
  );

  const dMNorm = rgb(
    g.texture(
      snapshotAppearanceTexture(options.meadow.normal, "linear-rgb", [0, 0], [mTile, mTile], 0, undefined, [0.5, 0.5, 1, 1]),
      uv0
    )
  );
  const dFNorm = rgb(
    g.texture(
      snapshotAppearanceTexture(options.forest.normal, "linear-rgb", [0, 0], [fTile, fTile], 0, undefined, [0.5, 0.5, 1, 1]),
      uv0
    )
  );
  const dTNorm = rgb(
    g.texture(
      snapshotAppearanceTexture(options.trail.normal, "linear-rgb", [0, 0], [tTile, tTile], 0, undefined, [0.5, 0.5, 1, 1]),
      uv0
    )
  );

  const invVec = (m: readonly [number, number, number] | undefined): AppearanceRef => {
    const [r, gr, b] = m ?? [0.16, 0.14, 0.10];
    return g.constant([1 / Math.max(0.02, r), 1 / Math.max(0.02, gr), 1 / Math.max(0.02, b)]);
  };
  const ratioMin = g.constant([0.46, 0.46, 0.46]);
  const ratioMax = g.constant([1.58, 1.58, 1.58]);
  const ratioM = g.operation("clamp", mul(dMAlb, invVec(options.meadow.meanLinearRgb)), ratioMin, ratioMax);
  const ratioF = g.operation("clamp", mul(dFAlb, invVec(options.forest.meanLinearRgb)), ratioMin, ratioMax);
  const ratioT = g.operation("clamp", mul(dTAlb, invVec(options.trail.meanLinearRgb)), ratioMin, ratioMax);

  const heightFromG = (r: AppearanceRef): AppearanceRef =>
    clamp01(mul(sub(ch(r, 1), g.constant(0.46)), g.constant(1 / 1.12)));
  const hM = heightFromG(ratioM);
  const hF = heightFromG(ratioF);
  const hT = heightFromG(ratioT);

  const wT = clamp01(ch(splat, 0));
  const wF = clamp01(ch(splat, 1));
  const rockHint = clamp01(ch(splat, 2));
  const wM = clamp01(sub(sub(one, wT), wF));

  const boost = (w: AppearanceRef, h: AppearanceRef): AppearanceRef =>
    mul(w, add(g.constant(0.38), mul(h, g.constant(1.24))));
  const bM = boost(wM, hM);
  const bF = boost(wF, hF);
  const bT = boost(wT, hT);
  const invSum = g.operation("divide", one, g.operation("max", add(add(bM, bF), bT), g.constant(1e-4)));
  const hwM = mul(bM, invSum);
  const hwF = mul(bF, invSum);
  const hwT = mul(bT, invSum);

  const splat3 = (vM: AppearanceRef, vF: AppearanceRef, vT: AppearanceRef): AppearanceRef =>
    add(
      add(mul(vM, g.combine(hwM, hwM, hwM)), mul(vF, g.combine(hwF, hwF, hwF))),
      mul(vT, g.combine(hwT, hwT, hwT))
    );
  const splat2 = (vM: AppearanceRef, vF: AppearanceRef, vT: AppearanceRef): AppearanceRef =>
    add(add(mul(vM, g.combine(hwM, hwM)), mul(vF, g.combine(hwF, hwF))), mul(vT, g.combine(hwT, hwT)));

  // Dual-frequency world-space macro anti-tiling breakup (eliminates 52x wallpaper repetition on slopes)
  const px = ch(worldPos, 0);
  const py = ch(worldPos, 1);
  const pz = ch(worldPos, 2);
  const waveA = g.operation("sin", add(mul(px, g.constant(0.13)), mul(pz, g.constant(0.09))));
  const waveB = g.operation("cos", sub(mul(px, g.constant(0.07)), mul(pz, g.constant(0.17))));
  const waveC = g.operation("sin", sub(mul(px, g.constant(0.31)), mul(pz, g.constant(0.27))));
  const antiTileAmp = options.antiTileStrength ?? 0.11;
  const antiTileScalar = g.operation(
    "clamp",
    add(one, mul(add(mul(mul(waveA, waveB), g.constant(0.65)), mul(waveC, g.constant(0.35))), g.constant(antiTileAmp))),
    g.constant(0.82),
    g.constant(1.18)
  );
  const antiTile3 = g.combine(antiTileScalar, antiTileScalar, antiTileScalar);

  const detailStrength = options.detailStrength ?? 0.88;
  const detailRatio = splat3(ratioM, ratioF, ratioT);
  const detailMod = g.operation(
    "mix",
    g.constant([1, 1, 1]),
    detailRatio,
    g.constant([detailStrength, detailStrength, detailStrength])
  );
  let finalBaseColor = mul(mul(macroAlb, detailMod), antiTile3);

  const decodeXY = (n: AppearanceRef, strength: number): AppearanceRef =>
    sub(mul(xy(n), g.constant([2 * strength, 2 * strength])), g.constant([strength, strength]));
  let finalNormalXY = splat2(
    decodeXY(dMNorm, options.meadow.normalStrength ?? 1.05),
    decodeXY(dFNorm, options.forest.normalStrength ?? 1.18),
    decodeXY(dTNorm, options.trail.normalStrength ?? 1.35)
  );

  const hBlend = add(add(mul(hM, hwM), mul(hF, hwF)), mul(hT, hwT));
  const macroRough = add(
    add(mul(wM, g.constant(options.meadow.roughness ?? 0.86)), mul(wF, g.constant(options.forest.roughness ?? 0.84))),
    mul(wT, g.constant(options.trail.roughness ?? 0.90))
  );
  const roughDelta = mul(sub(g.constant(0.50), hBlend), g.constant(0.14));
  let finalRoughness = g.operation("clamp", add(macroRough, roughDelta), g.constant(0.68), g.constant(0.98));
  let finalOcclusion = g.operation(
    "clamp",
    add(g.constant(0.70), mul(hBlend, g.constant(0.34))),
    g.constant(0.64),
    one
  );

  // Layer 4: World-Space Bi-Planar Steep-Slope Basalt Cliff Rock (zero UV stretching on cliffs/hillsides)
  if (options.cliff) {
    const cliff = options.cliff;
    const worldNorm = g.input("worldNormal", 3, "geometry");
    const anx = g.operation("abs", ch(worldNorm, 0));
    const any = g.operation("abs", ch(worldNorm, 1));
    const anz = g.operation("abs", ch(worldNorm, 2));

    const slopeStart = cliff.slopeStart ?? 0.84;
    const slopeEnd = cliff.slopeEnd ?? 0.56;
    const invSlopeSpan = 1 / Math.max(0.05, slopeStart - slopeEnd);
    const slopeLin = clamp01(mul(sub(g.constant(slopeStart), any), g.constant(invSlopeSpan)));
    // Smoothstep Hermite curve: t^2 * (3 - 2*t)
    const slopeSmooth = mul(mul(slopeLin, slopeLin), sub(g.constant(3), mul(g.constant(2), slopeLin)));
    const rockMask = clamp01(add(slopeSmooth, mul(mul(rockHint, slopeSmooth), g.constant(0.35))));

    // Sharp pow(abs(n), 4) side weights narrow the 45-degree seam so X-facing (ZY)
    // and Z-facing (XY) cliff planes never cross-hatch into a symmetric diamond waffle.
    const nx2 = mul(anx, anx);
    const nz2 = mul(anz, anz);
    const nx4 = mul(nx2, nx2);
    const nz4 = mul(nz2, nz2);
    const invSide = g.operation("divide", one, g.operation("max", add(nx4, nz4), g.constant(1e-5)));
    const wx = mul(nx4, invSide);
    const wz = mul(nz4, invSide);
    const wx3 = g.combine(wx, wx, wx);
    const wz3 = g.combine(wz, wz, wz);
    const wx2 = g.combine(wx, wx);
    const wz2 = g.combine(wz, wz);

    // Organic geological strata domain warp breaks axis-aligned tiling seams on steep cliffs
    const strataWaveA = g.operation("sin", add(mul(px, g.constant(0.085)), mul(pz, g.constant(0.062))));
    const strataWaveB = g.operation("cos", sub(mul(px, g.constant(0.19)), mul(pz, g.constant(0.14))));
    const warpY = add(mul(strataWaveA, g.constant(1.45)), mul(strataWaveB, g.constant(0.65)));
    const warpH = mul(
      g.operation("cos", add(mul(py, g.constant(0.16)), mul(px, g.constant(0.05)))),
      g.constant(0.85)
    );

    const invTile = 1 / Math.max(0.5, cliff.metersPerTile ?? 7.0);
    const uvXY = g.combine(
      mul(add(px, warpH), g.constant(invTile)),
      mul(add(py, warpY), g.constant(invTile))
    );
    const uvZY = g.combine(
      mul(sub(pz, warpH), g.constant(invTile)),
      mul(add(py, warpY), g.constant(invTile))
    );
    // Oblique macro rock strata plane (~3.7x larger tile) breaks long-range repetition on broad ridges
    const macroInvTile = invTile * 0.27;
    const uvMacro = g.combine(
      mul(sub(mul(px, g.constant(0.80)), mul(pz, g.constant(0.60))), g.constant(macroInvTile)),
      mul(add(add(mul(py, g.constant(0.90)), mul(px, g.constant(0.18))), warpY), g.constant(macroInvTile))
    );

    const cliffAlbBinding = snapshotAppearanceTexture(cliff.albedo, "srgb-rgb", [0, 0], [1, 1]);
    const cliffNormBinding = snapshotAppearanceTexture(
      cliff.normal,
      "linear-rgb",
      [0, 0],
      [1, 1],
      0,
      undefined,
      [0.5, 0.5, 1, 1]
    );
    const cAlbXY = rgb(g.texture(cliffAlbBinding, uvXY));
    const cAlbZY = rgb(g.texture(cliffAlbBinding, uvZY));
    const cAlbDetail = add(mul(cAlbXY, wz3), mul(cAlbZY, wx3));
    const cAlbMacro = rgb(g.texture(cliffAlbBinding, uvMacro));
    const macroStrataLuma = add(
      add(mul(ch(cAlbMacro, 0), g.constant(0.30)), mul(ch(cAlbMacro, 1), g.constant(0.59))),
      mul(ch(cAlbMacro, 2), g.constant(0.11))
    );
    const macroStrataMod = g.operation(
      "clamp",
      add(g.constant(0.58), mul(macroStrataLuma, g.constant(2.1))),
      g.constant(0.54),
      g.constant(1.36)
    );
    const cAlbBi = mul(cAlbDetail, g.combine(macroStrataMod, macroStrataMod, macroStrataMod));

    const cNormXY = rgb(g.texture(cliffNormBinding, uvXY));
    const cNormZY = rgb(g.texture(cliffNormBinding, uvZY));
    const cliffNStr = cliff.normalStrength ?? 1.35;
    const cNormBiXY = add(mul(decodeXY(cNormXY, cliffNStr), wz2), mul(decodeXY(cNormZY, cliffNStr), wx2));

    const tint = cliff.albedoTint ?? [0.78, 0.76, 0.72];
    const rockAlb = mul(mul(cAlbBi, g.constant(tint)), antiTile3);
    // Modulate cliff rock softly by macro luminance so shadowed gullies stay grounded
    const macroLuma = add(
      add(mul(ch(macroAlb, 0), g.constant(0.30)), mul(ch(macroAlb, 1), g.constant(0.59))),
      mul(ch(macroAlb, 2), g.constant(0.11))
    );
    const rockMacroScale = g.operation(
      "clamp",
      add(g.constant(0.62), mul(macroLuma, g.constant(2.4))),
      g.constant(0.58),
      g.constant(1.22)
    );
    const rockStyled = mul(rockAlb, g.combine(rockMacroScale, rockMacroScale, rockMacroScale));

    const rockMask3 = g.combine(rockMask, rockMask, rockMask);
    const rockMask2 = g.combine(rockMask, rockMask);
    finalBaseColor = g.operation("mix", finalBaseColor, rockStyled, rockMask3);
    finalNormalXY = g.operation("mix", finalNormalXY, cNormBiXY, rockMask2);

    const rockLuma = ch(cAlbBi, 1);
    const rockRough = g.operation(
      "clamp",
      sub(g.constant(cliff.roughness ?? 0.82), mul(rockLuma, g.constant(0.18))),
      g.constant(0.58),
      g.constant(0.94)
    );
    finalRoughness = g.operation("mix", finalRoughness, rockRough, rockMask);
    const rockAo = g.operation("clamp", add(g.constant(0.58), mul(rockLuma, g.constant(1.1))), g.constant(0.55), one);
    finalOcclusion = g.operation("mix", finalOcclusion, rockAo, rockMask);
  }

  g.output("baseColor", finalBaseColor);
  g.output("alpha", one);
  g.output("normalTS", g.combine(finalNormalXY, one));
  g.output("roughness", finalRoughness);
  g.output("occlusion", finalOcclusion);

  g.output("metallic", zero);
  g.output("emissive", g.constant([0, 0, 0]));
  g.output("translucencyColor", g.constant([0, 0, 0]));
  g.output("translucencyWeight", zero);
  g.output("subsurfacePower", g.constant(12));
  g.output("subsurfaceThickness", g.constant(0.35));
  g.output("ior", g.constant(1.5));
  g.output("specularWeight", one);
  g.output("specularColor", g.constant([1, 1, 1]));
  g.output("coatWeight", zero);
  g.output("coatRoughness", one);
  g.output("coatNormalTS", g.constant([0, 0, 1]));

  return g.build();
}

export function applyTerrainAppearanceMaterial(
  terrainMat: StandardMaterial,
  options: TerrainAppearanceGraphOptions
): AppearanceMaterialDefinition {
  const definition = new AppearanceMaterialDefinition(buildTerrainAppearanceGraph(options));
  terrainMat.texture_normal = undefined;
  terrainMat.appearance_definition = definition;
  if (options.twoSidedShadows !== false) {
    terrainMat.draw_side = DrawSide.Double;
  }
  return definition;
}
