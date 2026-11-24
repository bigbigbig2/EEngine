// Designed sky looks for the Sky & Clouds gallery. Each look is a partial
// override of the "day" preset (see presets.ts mergeLook); cloud layers merge
// per index: [low cumulus, mid, cirrus].
export const LOOKS = [
  {
    id: "default",
    name: "当前默认",
    look: {}
  },
  {
    id: "fair-small",
    name: "晴空碎积云",
    look: {
      elevation: 42,
      coverage: 0.5,
      clusterCoverage: 0.55,
      shapeScale: 12000,
      detailScale: 1400,
      shapeStretch: 1.6,
      shapeShear: 300,
      warpAmount: 600,
      cirrusAmount: 0.25,
      layers: [{ thickness: 700, density: 0.1, heightBias: 0.3 }]
    }
  },
  {
    id: "puffy",
    name: "蓬松大积云",
    look: {
      elevation: 38,
      coverage: 0.5,
      clusterCoverage: 0.4,
      shapeScale: 16000,
      shapeStretch: 1.3,
      shapeShear: 250,
      warpAmount: 500,
      layers: [{ thickness: 1600, density: 0.14, heightBias: 0.35 }]
    }
  },
  {
    id: "horizon-band",
    name: "地平线云带",
    look: {
      elevation: 22,
      coverage: 0.5,
      clusterCoverage: 0.3,
      shapeStretch: 3,
      shapeShear: 500,
      warpAmount: 1100,
      layers: [{ altitude: 1200, thickness: 600, density: 0.09 }]
    }
  },
  {
    id: "backlit",
    name: "低太阳逆光",
    look: {
      elevation: 10,
      exposure: 7.5,
      bloom: true,
      coverage: 0.5,
      layers: [{ thickness: 800, density: 0.09 }]
    }
  },
  {
    id: "golden",
    name: "金色傍晚",
    look: {
      elevation: 6,
      exposure: 10,
      bloom: true,
      coverage: 0.55,
      layers: [{ density: 0.1 }]
    }
  },
  {
    id: "altocumulus",
    name: "高积云鳞片",
    look: {
      elevation: 35,
      coverage: 0.6,
      clusterCoverage: 0.8,
      shapeScale: 6000,
      detailScale: 800,
      shapeStretch: 2.2,
      shapeShear: 0,
      warpAmount: 300,
      layers: [{ altitude: 3500, thickness: 450, density: 0.06, heightBias: 0.5 }]
    }
  },
  {
    id: "cirrus",
    name: "卷云为主",
    look: {
      elevation: 30,
      coverage: 0.35,
      clusterCoverage: 0.25,
      cirrusAmount: 0.7,
      shapeStretch: 4,
      shapeShear: 1200,
      layers: [{ density: 0.05 }, {}, { density: 0.02 }]
    }
  },
  {
    id: "stratocumulus",
    name: "层积云多云",
    look: {
      elevation: 30,
      exposure: 6,
      coverage: 0.7,
      clusterCoverage: 0.75,
      shapeScale: 20000,
      shapeStretch: 3,
      shapeShear: 300,
      warpAmount: 900,
      layers: [{ altitude: 1000, thickness: 600, density: 0.08, heightBias: 0.2 }]
    }
  },
  {
    id: "wispy",
    name: "柔和薄云",
    look: {
      coverage: 0.6,
      shapeStretch: 3,
      warpAmount: 1500,
      layers: [{ thickness: 600, density: 0.05, filterWidth: 0.7, detail: 0.6 }]
    }
  },
  {
    id: "noon",
    name: "正午高光",
    look: {
      azimuth: 200,
      elevation: 62,
      exposure: 5,
      view: { pitch: 12 }
    }
  },
  {
    id: "congestus",
    name: "雨前积云",
    look: {
      elevation: 30,
      coverage: 0.5,
      clusterCoverage: 0.35,
      absorption: 0.03,
      shapeScale: 14000,
      shapeStretch: 1.2,
      shapeShear: 200,
      warpAmount: 400,
      layers: [{ thickness: 2800, density: 0.18, heightBias: 0.45 }]
    }
  },
  {
    id: "haze",
    name: "晨雾海岸",
    look: {
      elevation: 12,
      exposure: 7,
      bloom: true,
      coverage: 0.45,
      layers: [{ density: 0.08 }],
      fog: { enabled: true, visibilityKm: 30, falloff: 0.002, g: 0.6 }
    }
  },
  {
    id: "minimal",
    name: "疏朗蓝天",
    look: {
      elevation: 40,
      coverage: 0.4,
      clusterCoverage: 0.25,
      cirrusAmount: 0.15,
      layers: [{ thickness: 700, density: 0.08 }]
    }
  }
];
