import type { ControlSection } from "../../shared/example-controls.ts";

export const PANEL: { title: string; sections: ControlSection[] } = {
  title: "Dynamic Sky & Weather",
  sections: [
    {
      title: "场景 / 网格与机位",
      expanded: true,
      controls: [
        {
          key: "camera",
          label: "机位",
          kind: "select",
          value: "plaza",
          choices: [
            { value: "plaza", label: "1 · 几何广场" },
            { value: "horizon", label: "2 · 地平线云海" },
            { value: "sunriseMist", label: "3 · 清晨柱廊逆光" },
            { value: "colonnade", label: "4 · 黄昏柱廊体积光" },
            { value: "nightPlaza", label: "5 · 月夜广场" },
            { value: "shelter", label: "6 · 凉亭内防雨视角" }
          ]
        },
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
    },
    {
      title: "光照与环境 / 天气状态机",
      expanded: true,
      controls: [
        {
          key: "preset",
          label: "天气预设",
          kind: "select",
          value: "partlyCloudy",
          choices: [
            { value: "partlyCloudy", label: "银边云海 · 晴间多云" },
            { value: "fairCumulus", label: "午后 · 蓬松积云" },
            { value: "morningMist", label: "清晨 · 晨雾体积光" },
            { value: "goldenDusk", label: "黄昏 · 柱廊体积光" },
            { value: "overcast", label: "厚云阴天" },
            { value: "moonlitNight", label: "月夜 · 繁星流云" },
            { value: "lightRain", label: "细雨蒙蒙" },
            { value: "storm", label: "雷暴大雨" },
            { value: "snowfall", label: "静谧降雪" },
            { value: "blizzard", label: "暴风雪" },
            { value: "clear", label: "晴空万里" }
          ]
        },
        { key: "timeOfDay", label: "时间 (0–24h)", kind: "number", value: 9.05, min: 0, max: 23.95, step: 0.05 },
        { key: "dayCycle", label: "24h 自动昼夜循环", kind: "boolean", value: false },
        { key: "resetPresetOverrides", label: "恢复当前预设默认", kind: "action" },
        { key: "disableAllWeather", label: "A5 关闭全部天气 (0 MiB)", kind: "action" }
      ]
    },
    {
      title: "光照与环境 / 大气光学",
      expanded: false,
      controls: [
        { key: "rayleighScale", label: "Rayleigh 瑞利散射", kind: "number", value: 1.0, min: 0.2, max: 2.5, step: 0.05 },
        { key: "hazeTurbidity", label: "Mie 浑浊度", kind: "number", value: 1.1, min: 0.2, max: 4.0, step: 0.05 },
        { key: "ozoneScale", label: "Ozone 臭氧吸收", kind: "number", value: 1.08, min: 0.0, max: 3.0, step: 0.05 },
        { key: "sunStrength", label: "太阳辐照强度", kind: "number", value: 1.8, min: 0.2, max: 4.0, step: 0.05 },
        { key: "skyLuminanceScale", label: "天空亮度倍率", kind: "number", value: 1.5, min: 0.2, max: 4.0, step: 0.05 }
      ]
    },
    {
      title: "光照与环境 / 指数高度雾",
      expanded: false,
      controls: [
        { key: "fogEnabled", label: "启用指数高度雾", kind: "boolean", value: true },
        { key: "fogColor", label: "雾基础颜色 (Albedo)", kind: "color", value: "#f5f8ff" },
        { key: "fogInscatterColor", label: "太阳前向散射色", kind: "color", value: "#fff8eb" },
        { key: "fogEmissiveColor", label: "雾自发光底色", kind: "color", value: "#000000" },
        { key: "fogVisibilityKm", label: "主雾能见度 (km)", kind: "number", value: 16.0, min: 0.3, max: 60.0, step: 0.2 },
        { key: "fogBaseHeight", label: "主层基准高度 (m)", kind: "number", value: 30.0, min: -50.0, max: 300.0, step: 2.0 },
        { key: "fogHeightFalloff", label: "主层高度衰减", kind: "number", value: 0.015, min: 0.001, max: 0.2, step: 0.002 },
        { key: "fogSecondDensity", label: "次层低空雾倍率", kind: "number", value: 0.75, min: 0.0, max: 8.0, step: 0.1 },
        { key: "fogSecondBaseHeight", label: "次层基准高度 (m)", kind: "number", value: 5.0, min: -20.0, max: 100.0, step: 1.0 },
        { key: "fogSecondHeightFalloff", label: "次层高度衰减", kind: "number", value: 0.05, min: 0.005, max: 0.4, step: 0.005 },
        { key: "fogStartDistance", label: "起雾距离 (m)", kind: "number", value: 0.0, min: 0.0, max: 500.0, step: 5.0 },
        { key: "fogMaxDistance", label: "最远积分距离 (km)", kind: "number", value: 100.0, min: 0.5, max: 100.0, step: 0.5 },
        { key: "fogMaxOpacity", label: "最大不透明度", kind: "number", value: 1.0, min: 0.0, max: 1.0, step: 0.02 },
        { key: "fogPhaseG", label: "散射相函数 g", kind: "number", value: 0.68, min: -0.5, max: 0.92, step: 0.02 },
        { key: "fogInscatterExponent", label: "太阳前向锥指数", kind: "number", value: 6.0, min: 0.0, max: 24.0, step: 0.5 },
        { key: "fogSkyContribution", label: "天空环境光贡献", kind: "number", value: 1.0, min: 0.0, max: 2.0, step: 0.05 }
      ]
    },
    {
      title: "光照与环境 / 3D Froxel 体积雾",
      expanded: false,
      controls: [
        { key: "froxelEnabled", label: "启用 3D Froxel 体积雾", kind: "boolean", value: true },
        {
          key: "fogQuality",
          label: "Froxel 分辨率档位",
          kind: "select",
          value: "balanced",
          choices: [
            { value: "performance", label: "Performance (128×72×64)" },
            { value: "balanced", label: "Balanced (160×90×64)" },
            { value: "quality", label: "Quality (160×90×96)" }
          ]
        },
        { key: "froxelNear", label: "Froxel 近距 (m)", kind: "number", value: 0.5, min: 0.2, max: 10.0, step: 0.1 },
        { key: "froxelMaxDistance", label: "Froxel 最大距离 (m)", kind: "number", value: 240.0, min: 30.0, max: 400.0, step: 10.0 },
        { key: "fogTemporalBlend", label: "时域混合权", kind: "number", value: 0.9, min: 0.0, max: 0.95, step: 0.02 },
        { key: "fogNoiseStrength", label: "3D 晨雾噪声强度", kind: "number", value: 0.18, min: 0.0, max: 1.0, step: 0.02 },
        { key: "fogNoiseScale", label: "3D 晨雾噪声尺度", kind: "number", value: 0.018, min: 0.002, max: 0.1, step: 0.002 },
        { key: "fogSpatialFilter", label: "XY 空间滤波", kind: "boolean", value: true },
        { key: "fogShadows", label: "VSM 体积光阴影", kind: "boolean", value: true },
        { key: "fogLocalLighting", label: "局部灯体积散射", kind: "boolean", value: false }
      ]
    },
    {
      title: "光照与环境 / 太阳光束",
      expanded: false,
      controls: [
        { key: "lightShaftsEnabled", label: "启用屏幕太阳光束", kind: "boolean", value: true },
        { key: "shaftsIntensity", label: "光束强度", kind: "number", value: 0.22, min: 0.0, max: 2.0, step: 0.02 },
        { key: "shaftsDecay", label: "径向衰减 (decay)", kind: "number", value: 0.94, min: 0.75, max: 0.99, step: 0.005 },
        { key: "shaftsDensity", label: "步进密度 (density)", kind: "number", value: 0.82, min: 0.2, max: 1.4, step: 0.04 },
        { key: "shaftsWeight", label: "采样权重 (weight)", kind: "number", value: 0.35, min: 0.05, max: 1.0, step: 0.02 }
      ]
    },
    {
      title: "光照与环境 / 镜头光晕 (Takram)",
      expanded: false,
      controls: [
        { key: "lensFlareEnabled", label: "启用镜头光晕 (Halo & Glare)", kind: "boolean", value: true },
        { key: "lensHaloIntensity", label: "光环强度 (Halo)", kind: "number", value: 0.36, min: 0.0, max: 2.0, step: 0.02 },
        { key: "lensGlareIntensity", label: "六芒星芒 (Glare)", kind: "number", value: 0.48, min: 0.0, max: 2.0, step: 0.02 },
        { key: "lensGhostIntensity", label: "镜片鬼影 (Ghosts)", kind: "number", value: 0.14, min: 0.0, max: 2.0, step: 0.02 },
        { key: "lensHaloRadius", label: "光环半径", kind: "number", value: 0.38, min: 0.15, max: 0.75, step: 0.01 },
        { key: "lensHaloThickness", label: "光环厚度", kind: "number", value: 0.08, min: 0.04, max: 0.4, step: 0.01 },
        { key: "lensChromaticAberration", label: "色散强度", kind: "number", value: 0.0045, min: 0.0, max: 0.03, step: 0.001 }
      ]
    },
    {
      title: "光照与环境 / 体积云与高层薄云",
      expanded: false,
      controls: [
        { key: "cloudsEnabled", label: "启用体积云", kind: "boolean", value: true },
        {
          key: "cloudQuality",
          label: "云质量档位",
          kind: "select",
          value: "balanced",
          choices: [
            { value: "performance", label: "Performance (1/4 2×2)" },
            { value: "balanced", label: "Balanced (1/2 2×2)" },
            { value: "quality", label: "Quality (1/2 全速)" }
          ]
        },
        { key: "cloudCoverage", label: "云覆盖率", kind: "number", value: 0.56, min: 0.0, max: 1.0, step: 0.02 },
        { key: "cloudType", label: "云型 (层云→积云)", kind: "number", value: 0.58, min: 0.0, max: 1.0, step: 0.02 },
        { key: "cloudBaseAltitude", label: "云底高度 (m)", kind: "number", value: 1450, min: 400, max: 4500, step: 50 },
        { key: "cloudThickness", label: "云层厚度 (m)", kind: "number", value: 4800, min: 600, max: 8000, step: 100 },
        { key: "cloudDensityScale", label: "云密度倍率", kind: "number", value: 0.078, min: 0.005, max: 0.14, step: 0.002 },
        { key: "cloudShapeScale", label: "基础形状平铺 (m)", kind: "number", value: 3000, min: 1000, max: 8000, step: 100 },
        { key: "cloudDetailScale", label: "细节侵蚀平铺 (m)", kind: "number", value: 480, min: 250, max: 2000, step: 20 },
        { key: "cloudErosion", label: "边缘侵蚀强度", kind: "number", value: 0.72, min: 0.0, max: 1.2, step: 0.02 },
        { key: "cloudCurl", label: "Curl 涡旋强度", kind: "number", value: 0.54, min: 0.0, max: 1.5, step: 0.02 },
        { key: "cloudPhaseG", label: "银边相函数 g", kind: "number", value: 0.82, min: 0.3, max: 0.92, step: 0.02 },
        { key: "cloudMsBoost", label: "多散射强度 a", kind: "number", value: 0.81, min: 0.1, max: 0.82, step: 0.02 },
        { key: "cloudMsExtinction", label: "多散射消光 b", kind: "number", value: 0.29, min: 0.15, max: 0.85, step: 0.02 },
        { key: "cloudAmbientGround", label: "云底环境光系数", kind: "number", value: 0.42, min: 0.0, max: 0.85, step: 0.02 },
        { key: "cloudGroundBounce", label: "地面反光系数", kind: "number", value: 0.22, min: 0.0, max: 2.0, step: 0.05 },
        { key: "cloudSelfShadowDist", label: "自阴影步进距 (m)", kind: "number", value: 3600, min: 800, max: 8000, step: 100 },
        { key: "cloudWeatherTile", label: "天气图平铺 (m)", kind: "number", value: 56000, min: 15000, max: 100000, step: 1000 },
        { key: "cirrusCoverage", label: "高层薄云覆盖率", kind: "number", value: 0.48, min: 0.0, max: 1.0, step: 0.02 },
        { key: "cirrusAltitude", label: "高层薄云高度 (m)", kind: "number", value: 10200, min: 6000, max: 18000, step: 200 }
      ]
    },
    {
      title: "光照与环境 / 降水与防雨遮挡",
      expanded: false,
      controls: [
        { key: "precipitationEnabled", label: "启用 GPU 环绕降水", kind: "boolean", value: true },
        {
          key: "precipitationQuality",
          label: "降水粒子档位",
          kind: "select",
          value: "balanced",
          choices: [
            { value: "performance", label: "Performance (16k 3D粒子)" },
            { value: "balanced", label: "Balanced (32k 3D粒子)" },
            { value: "quality", label: "Quality (64k 3D粒子)" }
          ]
        },
        {
          key: "precipitationType",
          label: "降水类型",
          kind: "select",
          value: "preset",
          choices: [
            { value: "preset", label: "跟随天气预设" },
            { value: "none", label: "无降水" },
            { value: "rain", label: "降雨 (Rain)" },
            { value: "snow", label: "降雪 (Snow)" }
          ]
        },
        { key: "precipitationIntensity", label: "降水强度", kind: "number", value: 0.0, min: 0.0, max: 1.0, step: 0.02 },
        { key: "dropletSize", label: "雨滴/雪花尺寸", kind: "number", value: 1.0, min: 0.4, max: 2.5, step: 0.05 },
        { key: "streakLength", label: "雨丝拉伸倍率", kind: "number", value: 1.0, min: 0.4, max: 2.5, step: 0.05 }
      ]
    },
    {
      title: "光照与环境 / 地表天气响应 (W7)",
      expanded: false,
      controls: [
        { key: "surfaceWeatherEnabled", label: "启用地表潮湿与积雪", kind: "boolean", value: true },
        { key: "surfaceWetness", label: "潮湿程度 (Wetness)", kind: "number", value: 0.0, min: 0.0, max: 1.0, step: 0.02 },
        { key: "surfacePuddleLevel", label: "水平面积水 (Puddle)", kind: "number", value: 0.0, min: 0.0, max: 1.0, step: 0.02 },
        { key: "surfaceRippleIntensity", label: "雨滴涟漪强度", kind: "number", value: 0.0, min: 0.0, max: 1.0, step: 0.02 },
        { key: "surfaceSnowAccumulation", label: "坡度积雪厚度 (Snow)", kind: "number", value: 0.0, min: 0.0, max: 1.0, step: 0.02 },
        { key: "surfaceSnowSlopeThreshold", label: "积雪坡度阈值 (N.y)", kind: "number", value: 0.62, min: 0.35, max: 0.92, step: 0.02 },
        { key: "surfacePorosity", label: "多孔吸水压暗系数", kind: "number", value: 0.65, min: 0.0, max: 1.0, step: 0.02 },
        { key: "surfaceSparkle", label: "积雪冰晶闪点", kind: "number", value: 0.65, min: 0.0, max: 1.0, step: 0.02 }
      ]
    },
    {
      title: "光照与环境 / 雷暴闪电与曝光保护 (W6)",
      expanded: false,
      controls: [
        { key: "lightningEnabled", label: "启用雷暴闪电系统", kind: "boolean", value: true },
        { key: "lightningFrequency", label: "闪电发生频率", kind: "number", value: 0.0, min: 0.0, max: 3.0, step: 0.05 },
        { key: "lightningAntiBlackout", label: "A7 防黑屏曝光冻结", kind: "boolean", value: true },
        { key: "triggerSheetLightning", label: "触发云内闪 (Sheet)", kind: "action" },
        { key: "triggerBoltLightning", label: "触发云地分叉闪电 (Bolt)", kind: "action" }
      ]
    },
    {
      title: "光照与环境 / 全局风场",
      expanded: false,
      controls: [
        { key: "windSpeed", label: "风速 (m/s)", kind: "number", value: 7.2, min: 0.0, max: 30.0, step: 0.5 },
        { key: "windDirectionDeg", label: "风向 (°)", kind: "number", value: 52, min: 0, max: 360, step: 5 },
        { key: "windGustStrength", label: "阵风强度", kind: "number", value: 0.3, min: 0.0, max: 1.0, step: 0.02 },
        { key: "windGustFreq", label: "阵风频率 (Hz)", kind: "number", value: 0.15, min: 0.02, max: 1.0, step: 0.02 }
      ]
    },
    {
      title: "Diagnostics",
      expanded: false,
      controls: []
    }
  ]
};
