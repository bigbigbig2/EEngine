import { diagnosticChoices } from "../../shared/example-control-choices.ts";
import { control } from "../../shared/example-control-definitions.ts";
import type { ControlDefinition, ControlSection } from "../../shared/example-controls.ts";
import { SKY_PRESETS } from "./presets.ts";

const DAY = SKY_PRESETS.day;

/** Sections titled "<目录> / <子目录>" become child folders of that root. */
const ENV = "光照与环境";

const number = (
  key: string,
  label: string,
  value: number,
  min: number,
  max: number,
  step: number
): ControlDefinition => ({ key, label, kind: "number", value, min, max, step });

export const CLOUD_LAYER_FIELDS = [
  ["altitude", "底部高度 (m)", 0, 15_000, 50],
  ["thickness", "厚度 (m)", 50, 6_000, 50],
  ["density", "密度", 0, 0.6, 0.001],
  ["shape", "形状噪声强度", 0, 1, 0.01],
  ["detail", "细节侵蚀", 0, 1, 0.01],
  ["weatherExponent", "天气图对比度", 0.1, 4, 0.05],
  ["heightBias", "高度偏置", 0.05, 2, 0.01],
  ["filterWidth", "边缘过渡宽度", 0.02, 1, 0.01]
] as const;

/** Cumulus-only fields: [key, label, min, max, step, engine default]. */
export const CLOUD_CUMULUS_FIELDS = [
  ["baseSharpness", "积云·云底锐利度（越小底越平）", 0.005, 0.5, 0.005, 0.08],
  ["heightVariation", "积云·高度起伏（小云更矮）", 0, 0.95, 0.01, 0.5],
  ["topRoundness", "积云·顶部饱满度", 0.5, 8, 0.1, 2]
] as const;

/** Vertical density profile: a·exp(b·h) + c·h + d, h = 0 bottom → 1 top. */
export const CLOUD_PROFILE_FIELDS = [
  [0, "剖面指数项 a", -4, 4, 0.01],
  [1, "剖面指数 b", -8, 8, 0.05],
  [2, "剖面线性项 c", -4, 4, 0.01],
  [3, "剖面常数项 d", -2, 2, 0.01]
] as const;

export const CLOUD_LAYER_TITLES = ["低层积云", "中层高积云", "高层卷云"] as const;

function cloudLayerSection(index: number): ControlSection {
  const layer = DAY.layers[index]!;
  return {
    title: `${ENV} / 云层 ${index + 1} · ${CLOUD_LAYER_TITLES[index]}`,
    expanded: false,
    controls: [
      { key: `cloud-${index}-enabled`, label: "启用此层", kind: "boolean", value: DAY.layerEnabled[index] },
      {
        key: `cloud-${index}-type`,
        label: "云类型",
        kind: "select",
        value: layer.type ?? "classic",
        choices: [
          { value: "classic", label: "经典（层状）" },
          { value: "cumulus", label: "积云（平底、圆顶、大小不一）" }
        ]
      },
      ...CLOUD_CUMULUS_FIELDS.map(([field, label, min, max, step, fallback]) =>
        number(`cloud-${index}-${field}`, label, layer[field] ?? fallback, min, max, step)
      ),
      ...CLOUD_LAYER_FIELDS.map(([field, label, min, max, step]) =>
        number(`cloud-${index}-${field}`, label, layer[field], min, max, step)
      ),
      ...CLOUD_PROFILE_FIELDS.map(([channel, label, min, max, step]) =>
        number(`cloud-${index}-profile-${channel}`, label, layer.profile[channel], min, max, step)
      )
    ]
  };
}

export const PANEL = {
  title: "Sky & Clouds",
  sections: diagnosticChoices([
    {
      title: "Scene",
      expanded: false,
      controls: [control("frame-scene", { label: "重置相机" }), { key: "fullscreen", label: "全屏", kind: "action" }]
    },
    {
      title: "Camera",
      expanded: false,
      controls: [
        {
          key: "camera-view",
          label: "观察机位",
          kind: "select",
          value: "template",
          choices: [
            { value: "template", label: "模板机位" },
            { value: "sky", label: "仰望天空" }
          ]
        }
      ]
    },
    {
      title: `${ENV} / 天空预设`,
      expanded: true,
      controls: [
        {
          key: "preset",
          label: "天空预设",
          kind: "select",
          value: "day",
          choices: Object.entries(SKY_PRESETS).map(([value, preset]) => ({ value, label: preset.label }))
        },
        { key: "cloud-reset-preset", label: "恢复当前预设", kind: "action" }
      ]
    },
    {
      // The shared 光照与环境 / 太阳与天空 folder renders sun-azimuth, sun-elevation,
      // sun (辐照倍率), sky (天空亮度), aerial-perspective and ibl-updates and edits
      // them through these keys; 天空 IBL 强度 writes the environment directly.
      // Only 太阳颜色 is drawn by this example.
      title: `${ENV} / 太阳与天空`,
      expanded: true,
      controls: [
        number("sun-azimuth", "太阳方位（°）", DAY.azimuth, 0, 360, 1),
        number("sun-elevation", "太阳高度（°）", DAY.elevation, -8, 89, 0.1),
        number("sun", "太阳辐照倍率", DAY.strength, 0, 3, 0.01),
        { key: "sun-tint", label: "太阳颜色", kind: "color", value: DAY.tint },
        number("sky", "天空亮度", DAY.skyScale, 0, 8, 0.01),
        // Shared keys: 画面输出 renders 曝光 / Bloom; these hold the preset values.
        number("exposure", "曝光", DAY.exposure, 0.5, 120, 0.1),
        { key: "bloom", label: "Bloom", kind: "boolean", value: DAY.bloom },
        control("aerial-perspective", { label: "空气透视" }),
        { key: "ibl-updates", label: "动态晴空 IBL", kind: "boolean", value: false },
        control("lighting-contribution", {
          label: "光照分量",
          choices: [
            { value: "all", label: "全部光照" },
            { value: "background-only", label: "仅天空背景" },
            { value: "diffuse-only", label: "仅天空漫反射 IBL" },
            { value: "specular-only", label: "仅天空镜面 IBL" },
            { value: "direct-only", label: "仅直接光" },
            { value: "aerial-only", label: "仅空气散射" }
          ]
        })
      ]
    },
    {
      title: `${ENV} / 体积云`,
      expanded: true,
      controls: [
        { key: "clouds", label: "启用体积云", kind: "boolean", value: true },
        number("cloud-coverage", "云覆盖率", DAY.coverage, 0, 1, 0.01),
        number("cloud-scattering", "散射系数", DAY.scattering, 0, 4, 0.01),
        number("cloud-absorption", "吸收系数", DAY.absorption, 0, 2, 0.01),
        number("wind-x", "风速 X (m/s)", DAY.wind[0], -80, 80, 0.5),
        number("wind-z", "风速 Z (m/s)", DAY.wind[1], -80, 80, 0.5),
        { key: "wind-play", label: "风动画", kind: "boolean", value: false },
        // Cloud history is dropped when one frame advances more than 0.5 s of
        // simulation time, so the time scale is capped well below that.
        number("wind-speed", "时间倍率", 1, 0, 8, 0.1)
      ]
    },
    {
      title: `${ENV} / 云形态与天气图`,
      expanded: true,
      controls: [
        {
          key: "weather-map",
          label: "天气图",
          kind: "select",
          value: DAY.weatherMap,
          choices: [
            { value: "procedural", label: "程序化（成簇 + 卷云丝）" },
            { value: "default", label: "引擎默认" }
          ]
        },
        number("weather-seed", "天气图种子", 7, 0, 999, 1),
        number("weather-clusters", "积云簇覆盖", DAY.clusterCoverage, 0, 1, 0.01),
        number("weather-cirrus", "卷云丝强度", DAY.cirrusAmount, 0, 1, 0.01),
        // Cells per 100 km: more cells = smaller clouds / closer groups.
        number("weather-puffs", "积云块密度（越大云越小）", DAY.puffCells, 8, 160, 1),
        number("weather-cluster-cells", "云簇密度（越大簇越密）", DAY.clusterCells, 1, 32, 1),
        number("weather-big", "大云比例（大小不一）", DAY.bigClouds, 0, 1, 0.01),
        number("cloud-stretch", "沿风拉伸", DAY.shapeStretch, 1, 8, 0.1),
        number("cloud-shear", "高度切变 (m/km)", DAY.shapeShear, -3000, 3000, 50),
        number("cloud-warp", "边缘扭曲 (m)", DAY.warpAmount, 0, 5000, 50),
        number("cloud-warp-scale", "扭曲尺度 (m)", DAY.warpScale, 500, 40_000, 100)
      ]
    },
    {
      title: `${ENV} / 云光照`,
      expanded: false,
      controls: [
        // More steps = stronger self-shadowing (cauliflower shading), costlier.
        number("cloud-shadow-steps", "自身阴影步数（2=原始）", DAY.selfShadowSteps, 2, 8, 1),
        number("cloud-shadow-distance", "自身阴影距离 (m)", DAY.selfShadowDistance, 100, 5000, 50),
        number("cloud-sky-occlusion", "天空光遮蔽（云底变暗）", DAY.skyOcclusion, 0, 0.5, 0.005),
        // Noise texels at least N cloud pixels wide: removes sub-pixel shimmer.
        number("cloud-noise-filter", "细节随分辨率自适应（0=关，越大越稳越软）", DAY.noiseFilter, 0, 4, 0.05)
      ]
    },
    {
      title: `${ENV} / 云噪声与调试`,
      expanded: false,
      controls: [
        number("cloud-shape-scale", "形状噪声尺度 (m)", DAY.shapeScale, 500, 60_000, 100),
        number("cloud-detail-scale", "细节噪声尺度 (m)", DAY.detailScale, 50, 10_000, 10),
        // View-ray march: density step (removes slice banding) and the step over
        // which one in-scattering light evaluation is reused (the costly part).
        number("cloud-march-step", "密度步长倍率（越小越细）", DAY.marchStepScale, 0.25, 2, 0.05),
        number("cloud-light-step", "光照步长倍率", DAY.marchLightScale, 0.25, 2, 0.05),
        {
          key: "cloud-resolution",
          label: "云分辨率",
          kind: "select",
          value:
            DAY.viewPhaseStride === 8
              ? `${DAY.viewDivisor}x`
              : DAY.viewPhaseStride === 4
                ? `${DAY.viewDivisor}s`
                : String(DAY.viewDivisor),
          choices: [
            { value: "4", label: "1/4（最快）" },
            { value: "3", label: "1/3（折中）" },
            { value: "2", label: "1/2（最清晰，最慢）" },
            { value: "2s", label: "1/2 分帧 4×4（清晰，耗时接近 1/4）" },
            { value: "1x", label: "全分辨率 分帧 8×8（时域超分，最清晰）" }
          ]
        },
        {
          key: "cloud-upsample",
          label: "云上采样",
          kind: "select",
          value: DAY.cloudUpsample,
          choices: [
            { value: "smooth", label: "柔和（B 样条）" },
            { value: "cubic", label: "可调（按下方锐度）" },
            { value: "sharp", label: "锐利（Catmull-Rom）" }
          ]
        },
        number("cloud-sharpness", "上采样锐度（可调模式）", DAY.cloudSharpness, 0, 1, 0.05),
        {
          key: "cloud-march-jitter",
          label: "步进抖动（去木纹）",
          kind: "select",
          value: DAY.marchJitter === "spatial" ? "spatial" : DAY.marchJitter ? "temporal" : "off",
          choices: [
            { value: "off", label: "关" },
            { value: "temporal", label: "随时间变化 + 累积（推荐，最干净）" },
            { value: "spatial", label: "按像素固定（不需累积，但有细网纹）" }
          ]
        },
        // More = smoother march-jitter convergence; fewer = faster response.
        number("cloud-history", "云时域累积帧数（配合步进抖动）", DAY.historySamples, 1, 63, 1),
        // Lower = FSR3 accumulates clouds (steadier, sharper); 1 = original.
        number("cloud-reactive", "云的 FSR3 反应度（0=累积最稳）", DAY.cloudReactive, 0, 1, 0.05),
        {
          key: "cloud-solo",
          label: "单层查看",
          kind: "select",
          value: "all",
          choices: [
            { value: "all", label: "全部云层" },
            { value: "0", label: "仅第 1 层" },
            { value: "1", label: "仅第 2 层" },
            { value: "2", label: "仅第 3 层" }
          ]
        },
        { key: "cloud-freeze", label: "冻结云时间", kind: "boolean", value: false },
        { key: "cloud-reset-time", label: "重置云时间", kind: "action" },
        { key: "cloud-reset-history", label: "重置云时域历史", kind: "action" },
        // Measures blur / flicker / jitter on a zoomed sky view; see cloud-quality.ts.
        { key: "cloud-quality", label: "运行云质量测试（约 30 秒）", kind: "action" }
      ]
    },
    cloudLayerSection(0),
    cloudLayerSection(1),
    cloudLayerSection(2),
    {
      title: `${ENV} / 高度雾`,
      expanded: false,
      controls: [
        { key: "fog", label: "启用高度雾", kind: "boolean", value: DAY.fog.enabled },
        number("fog-visibility", "能见度 (km)", DAY.fog.visibilityKm, 1, 200, 0.5),
        number("fog-base", "雾底高度 (m)", DAY.fog.baseHeight, -500, 3000, 10),
        number("fog-falloff", "高度衰减", DAY.fog.falloff, 0, 0.05, 0.0005),
        number("fog-g", "散射各向异性 g", DAY.fog.g, -0.9, 0.95, 0.01)
      ]
    },
    {
      title: "Ground",
      expanded: false,
      controls: [
        { key: "ground-base-color", label: "基础颜色", kind: "color", value: "#d8d8ce" },
        number("ground-roughness", "粗糙度", 0.87, 0, 1, 0.01),
        number("ground-metallic", "金属度", 0.07, 0, 1, 0.01),
        {
          key: "ground-grid-spacing",
          label: "网格间距",
          kind: "select",
          value: "1",
          choices: [
            { value: "10", label: "10 m" },
            { value: "1", label: "1 m" }
          ]
        }
      ]
    },
    {
      title: "Geometry / visibility",
      expanded: false,
      controls: [
        control("debug-view", { choices: [] }),
        control("hzb"),
        control("sse", { value: 0.5, min: 0.1, max: 8, step: 0.1 })
      ]
    },
    {
      title: "VSM",
      expanded: false,
      controls: [control("vsm"), control("vsm-filter"), control("vsm-rebuild")]
    },
    {
      title: "FSR3",
      expanded: false,
      controls: [
        control("fsr3"),
        control("render-scale", { value: 0.7, step: 0.05 }),
        control("jitter", { label: "相机抖动" })
      ]
    }
  ])
};
