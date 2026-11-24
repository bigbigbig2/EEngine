// Round 3 (2026-11-24): designed against the current cumulus source.
// q* = performance tiers of the same look; a* = appearance variants at the
// balanced tier. All merge over the "day" preset (cumulus layer 1 + cirrus).
const balanced = {
  marchStepScale: 0.65,
  marchLightScale: 1.3,
  selfShadowSteps: 4,
  selfShadowDistance: 700,
  // Smooth B-spline upsample: tests whether the dotted texture comes from
  // the sharp (Catmull-Rom) reconstruction.
  cloudUpsample: "smooth"
};
const cu = (o = {}) => [{ type: "cumulus", ...o }];

export const LOOKS = [
  {
    id: "q1",
    name: "省：粗步长 3 步阴影",
    look: {
      marchStepScale: 0.85,
      marchLightScale: 1.7,
      selfShadowSteps: 3,
      selfShadowDistance: 500,
      cloudUpsample: "smooth",
      coverage: 0.48,
      layers: cu({ thickness: 1100, density: 0.14 })
    }
  },
  { id: "q2", name: "均衡：4 步阴影", look: { ...balanced, layers: cu({ thickness: 1300, density: 0.12 }) } },
  { id: "q3", name: "画质：当前默认 + 平滑上采样", look: { cloudUpsample: "smooth" } },
  {
    id: "a1",
    name: "顺光白云（太阳在身后）",
    look: { ...balanced, azimuth: 35, elevation: 50, strength: 1.4, layers: cu({ thickness: 1300, density: 0.12 }) }
  },
  {
    id: "a2",
    name: "侧光立体（明暗对比强）",
    look: {
      ...balanced,
      azimuth: 160,
      elevation: 30,
      strength: 1.4,
      skyOcclusion: 0.06,
      layers: cu({ thickness: 1300, density: 0.16 })
    }
  },
  {
    id: "a3",
    name: "晴天碎积云（小云多）",
    look: {
      ...balanced,
      elevation: 55,
      coverage: 0.45,
      puffCells: 52,
      bigClouds: 0.3,
      layers: cu({ thickness: 1000, density: 0.12, heightVariation: 0.5 })
    }
  },
  {
    id: "a4",
    name: "浓积云（高大、菜花顶）",
    look: {
      ...balanced,
      elevation: 35,
      coverage: 0.5,
      puffCells: 28,
      bigClouds: 0.85,
      layers: cu({ thickness: 2600, density: 0.14, heightVariation: 0.75, topRoundness: 3 })
    }
  },
  {
    id: "a5",
    name: "逆光银边（太阳在前方）",
    look: { ...balanced, azimuth: 240, elevation: 22, strength: 1.3, layers: cu({ thickness: 1300, density: 0.12 }) }
  }
];
