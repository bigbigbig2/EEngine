import {
  DEFAULT_POST_PROCESS_SETTINGS,
  parseCubeLut,
  type LutApplicationSpace,
  type PostProcessPresetId,
  type Renderer,
  type Scene,
  type ToneMappingMode
} from "../../engine/src/index.ts";
import type { ExampleDebugPanel } from "./debug-panel.ts";

export interface PostProcessPanelOptions {
  panel: ExampleDebugPanel;
  renderer: () => Renderer | undefined;
  scene: () => Scene | undefined;
  onPostProcessChange?: () => void;
  /** Hide redundant sub-preset selector when host panel provides a single top-level Director Preset. */
  hidePresetDropdown?: boolean;
}

export interface PostProcessPanelController {
  setPresetId(id: PostProcessPresetId): void;
  getPresetId(): PostProcessPresetId;
}

/**
 * Shared full-stack L0–L3 Post-Processing & Cinema Camera panel module.
 * Binds directly to `scene.postProcess` + `scene.contactShadows` + `renderer.bloom_enabled/lens_flare_enabled`
 * as the single source of truth under the top-level `"后处理与摄影机"` directory.
 */
export function mountPostProcessControls(options: PostProcessPanelOptions): PostProcessPanelController {
  const { panel, renderer, scene, onPostProcessChange } = options;
  let activePreset: PostProcessPresetId = "default";

  const readPp = () => scene()?.postProcess.snapshot ?? DEFAULT_POST_PROCESS_SETTINGS;
  const notify = () => {
    onPostProcessChange?.();
    panel.invalidate();
  };

  // --- 1. 调色、色调映射与 .cube 3D LUT ---
  const gradeFolder = panel.group("后处理与摄影机", "调色、色调映射与 .cube 3D LUT", false);

  if (!options.hidePresetDropdown) {
    panel.bind(gradeFolder, {
      label: "电影风格预设",
      read: () => activePreset,
      write: (value) => {
        const s = scene();
        if (!s) return;
        const id = value as PostProcessPresetId;
        activePreset = id;
        s.postProcess.applyPreset(id);
        const r = renderer();
        if (r) {
          r.bloom_enabled = s.postProcess.bloom.enabled;
          r.lens_flare_enabled = s.postProcess.lensFlare.enabled;
        }
        notify();
      },
      options: {
        options: {
          "默认标准 (Default)": "default",
          "巴黎夜景 (Parisian Night · AgX)": "parisian-night",
          "电影胶片 (Filmic AgX)": "filmic-agx",
          "黄金电影 (Golden Cinema)": "golden-cinema",
          "黑白胶片 (Noir)": "noir"
        }
      }
    });
  }

  panel.bind(gradeFolder, {
    label: "色调映射 (ToneMap)",
    read: () => readPp().colorGrading.toneMapping,
    write: (value) => {
      const s = scene();
      if (!s) return;
      s.postProcess.set({ colorGrading: { toneMapping: value as ToneMappingMode } });
      notify();
    },
    options: {
      options: {
        "GT7 Filmic (Engine)": "engine",
        "AgX (Blender 4 / UE)": "agx",
        "AgX Punchy": "agx-punchy",
        "ACES Filmic": "aces",
        "Khronos PBR Neutral": "neutral",
        Reinhard: "reinhard"
      }
    }
  });

  panel.bind(gradeFolder, {
    label: "曝光偏移 (EV)",
    read: () => readPp().colorGrading.exposureOffsetEv,
    write: (v) => {
      scene()?.postProcess.set({ colorGrading: { exposureOffsetEv: v } });
      notify();
    },
    options: { min: -3, max: 3, step: 0.05 }
  });

  panel.bind(gradeFolder, {
    label: "色温 (Temp)",
    read: () => readPp().colorGrading.temperature,
    write: (v) => {
      scene()?.postProcess.set({ colorGrading: { temperature: v } });
      notify();
    },
    options: { min: -1, max: 1, step: 0.02 }
  });

  panel.bind(gradeFolder, {
    label: "色调 (Tint)",
    read: () => readPp().colorGrading.tint,
    write: (v) => {
      scene()?.postProcess.set({ colorGrading: { tint: v } });
      notify();
    },
    options: { min: -1, max: 1, step: 0.02 }
  });

  panel.bind(gradeFolder, {
    label: "对比度 (Contrast)",
    read: () => readPp().colorGrading.contrast,
    write: (v) => {
      scene()?.postProcess.set({ colorGrading: { contrast: v } });
      notify();
    },
    options: { min: 0.5, max: 1.8, step: 0.02 }
  });

  panel.bind(gradeFolder, {
    label: "自然饱和度 (Vibrance)",
    read: () => readPp().colorGrading.vibrance,
    write: (v) => {
      scene()?.postProcess.set({ colorGrading: { vibrance: v } });
      notify();
    },
    options: { min: 0, max: 2, step: 0.02 }
  });

  panel.bind(gradeFolder, {
    label: "饱和度 (Saturation)",
    read: () => readPp().colorGrading.saturation,
    write: (v) => {
      scene()?.postProcess.set({ colorGrading: { saturation: v } });
      notify();
    },
    options: { min: 0, max: 2, step: 0.02 }
  });

  const readWheelGain = (rgb: readonly [number, number, number]) =>
    Number(((rgb[0] + rgb[1] + rgb[2]) / 3).toFixed(2));
  const readWheelWarmth = (rgb: readonly [number, number, number]) =>
    Number(((rgb[0] - rgb[2]) * 0.5).toFixed(2));

  panel.bind(gradeFolder, {
    label: "暗部增益 (Shadows)",
    read: () => readWheelGain(readPp().colorGrading.shadows),
    write: (gain) => {
      const warm = readWheelWarmth(readPp().colorGrading.shadows);
      scene()?.postProcess.set({ colorGrading: { shadows: [gain + warm, gain, gain - warm] } });
      notify();
    },
    options: { min: 0.5, max: 1.6, step: 0.02 }
  });

  panel.bind(gradeFolder, {
    label: "暗部冷暖偏移",
    read: () => readWheelWarmth(readPp().colorGrading.shadows),
    write: (warm) => {
      const gain = readWheelGain(readPp().colorGrading.shadows);
      scene()?.postProcess.set({ colorGrading: { shadows: [gain + warm, gain, gain - warm] } });
      notify();
    },
    options: { min: -0.35, max: 0.35, step: 0.01 }
  });

  panel.bind(gradeFolder, {
    label: "中间调增益 (Midtones)",
    read: () => readWheelGain(readPp().colorGrading.midtones),
    write: (gain) => {
      scene()?.postProcess.set({ colorGrading: { midtones: [gain, gain, gain] } });
      notify();
    },
    options: { min: 0.5, max: 1.6, step: 0.02 }
  });

  panel.bind(gradeFolder, {
    label: "高光增益 (Highlights)",
    read: () => readWheelGain(readPp().colorGrading.highlights),
    write: (gain) => {
      const warm = readWheelWarmth(readPp().colorGrading.highlights);
      scene()?.postProcess.set({ colorGrading: { highlights: [gain + warm, gain, gain - warm] } });
      notify();
    },
    options: { min: 0.5, max: 1.6, step: 0.02 }
  });

  panel.bind(gradeFolder, {
    label: "高光冷暖偏移",
    read: () => readWheelWarmth(readPp().colorGrading.highlights),
    write: (warm) => {
      const gain = readWheelGain(readPp().colorGrading.highlights);
      scene()?.postProcess.set({ colorGrading: { highlights: [gain + warm, gain, gain - warm] } });
      notify();
    },
    options: { min: -0.35, max: 0.35, step: 0.01 }
  });

  panel.bind(gradeFolder, {
    label: "ASC CDL 幂次 (Power)",
    read: () => readWheelGain(readPp().colorGrading.power),
    write: (pow) => {
      scene()?.postProcess.set({ colorGrading: { power: [pow, pow, pow] } });
      notify();
    },
    options: { min: 0.6, max: 1.5, step: 0.02 }
  });

  const lutStatus = panel.note(gradeFolder, "未加载外部 .cube 3D LUT");
  panel.onRefresh(
    () => {
      const lut = readPp().colorGrading.cubeLut;
      lutStatus.textContent = lut
        ? `已加载 .cube LUT：${lut.title || "未命名"} (${lut.size}³)`
        : "未加载外部 .cube 3D LUT";
    },
    { folder: gradeFolder }
  );

  panel.action(gradeFolder, "导入 Adobe .cube 3D LUT", () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".cube,text/plain";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      const text = await file.text();
      const lut = parseCubeLut(text);
      const pp = readPp().colorGrading;
      scene()?.postProcess.setCubeLut(lut, pp.lutIntensity, pp.lutSpace);
      notify();
    };
    input.click();
  });

  panel.action(
    gradeFolder,
    "清除 .cube LUT",
    () => {
      scene()?.postProcess.setCubeLut(null);
      notify();
    },
    () => readPp().colorGrading.cubeLut === null
  );

  panel.bind(gradeFolder, {
    label: "LUT 混合强度",
    read: () => readPp().colorGrading.lutIntensity,
    write: (v) => {
      scene()?.postProcess.set({ colorGrading: { lutIntensity: v } });
      notify();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(gradeFolder, {
    label: "LUT 作用空间",
    read: () => readPp().colorGrading.lutSpace,
    write: (v) => {
      scene()?.postProcess.set({ colorGrading: { lutSpace: v as LutApplicationSpace } });
      notify();
    },
    options: {
      options: { "sRGB 显示域": "srgb", "LogC 调色域": "logc" }
    }
  });

  panel.action(gradeFolder, "重置全部后处理为默认", () => {
    const s = scene();
    if (!s) return;
    activePreset = "default";
    s.postProcess.reset();
    s.contactShadows.enabled = "auto";
    const r = renderer();
    if (r) {
      r.bloom_enabled = s.postProcess.bloom.enabled;
      r.lens_flare_enabled = s.postProcess.lensFlare.enabled;
    }
    notify();
  });

  // --- 2. 局部曝光与清晰度 (UE5) ---
  const leFolder = panel.group("后处理与摄影机", "局部曝光与清晰度 (UE5)", false);

  panel.bind(leFolder, {
    label: "启用 UE5 局部曝光",
    read: () => readPp().localExposure.enabled,
    write: (v) => {
      scene()?.postProcess.set({ localExposure: { enabled: v } });
      notify();
    }
  });

  panel.bind(leFolder, {
    label: "高光压缩",
    read: () => readPp().localExposure.highlightContrast,
    write: (v) => {
      scene()?.postProcess.set({ localExposure: { highlightContrast: v } });
      notify();
    },
    options: { min: 0.35, max: 1.0, step: 0.02 }
  });

  panel.bind(leFolder, {
    label: "暗部提亮",
    read: () => readPp().localExposure.shadowContrast,
    write: (v) => {
      scene()?.postProcess.set({ localExposure: { shadowContrast: v } });
      notify();
    },
    options: { min: 0.35, max: 1.0, step: 0.02 }
  });

  panel.bind(leFolder, {
    label: "局部清晰度 (Clarity)",
    read: () => readPp().localExposure.detailStrength,
    write: (v) => {
      scene()?.postProcess.set({ localExposure: { detailStrength: v } });
      notify();
    },
    options: { min: 0.6, max: 1.8, step: 0.02 }
  });

  panel.bind(leFolder, {
    label: "双边空间 Sigma",
    read: () => readPp().localExposure.spatialSigma,
    write: (v) => {
      scene()?.postProcess.set({ localExposure: { spatialSigma: v } });
      notify();
    },
    options: { min: 0.5, max: 4.0, step: 0.1 }
  });

  panel.bind(leFolder, {
    label: "双边保边 Sigma",
    read: () => readPp().localExposure.rangeSigma,
    write: (v) => {
      scene()?.postProcess.set({ localExposure: { rangeSigma: v } });
      notify();
    },
    options: { min: 0.4, max: 3.0, step: 0.05 }
  });

  // --- 3. 泛光、镜头光晕与胶片质感 ---
  const bloomFolder = panel.group("后处理与摄影机", "泛光、镜头光晕与胶片质感", false);

  panel.bind(bloomFolder, {
    label: "Jimenez 13-tap 物理泛光",
    read: () => readPp().bloom.enabled,
    write: (v) => {
      scene()?.postProcess.set({ bloom: { enabled: v } });
      const r = renderer();
      if (r) r.bloom_enabled = v;
      notify();
    }
  });

  panel.bind(bloomFolder, {
    label: "泛光合成模式",
    read: () => readPp().bloom.mode,
    write: (v) => {
      scene()?.postProcess.set({ bloom: { mode: v as "scatter" | "additive" } });
      notify();
    },
    options: {
      options: { "物理散射 (Scatter · 能量守恒)": "scatter", "经典叠加 (Additive)": "additive" }
    }
  });

  panel.bind(bloomFolder, {
    label: "泛光强度",
    read: () => readPp().bloom.intensity,
    write: (v) => {
      scene()?.postProcess.set({ bloom: { intensity: v } });
      notify();
    },
    options: { min: 0, max: 0.6, step: 0.01 }
  });

  panel.bind(bloomFolder, {
    label: "泛光阈值",
    read: () => readPp().bloom.threshold,
    write: (v) => {
      scene()?.postProcess.set({ bloom: { threshold: v } });
      notify();
    },
    options: { min: 0, max: 4, step: 0.05 }
  });

  panel.bind(bloomFolder, {
    label: "泛光软膝 (Knee)",
    read: () => readPp().bloom.knee,
    write: (v) => {
      scene()?.postProcess.set({ bloom: { knee: v } });
      notify();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(bloomFolder, {
    label: "泛光扩散半径",
    read: () => readPp().bloom.radius,
    write: (v) => {
      scene()?.postProcess.set({ bloom: { radius: v } });
      notify();
    },
    options: { min: 0.3, max: 1.4, step: 0.02 }
  });

  panel.bind(bloomFolder, {
    label: "泛光防爆峰上限",
    read: () => readPp().bloom.maxLuminanceCap,
    write: (v) => {
      scene()?.postProcess.set({ bloom: { maxLuminanceCap: v } });
      notify();
    },
    options: { min: 4, max: 64, step: 1 }
  });

  panel.bind(bloomFolder, {
    label: "镜头污渍光斑 (Dirt)",
    read: () => readPp().bloom.lensDirtIntensity,
    write: (v) => {
      scene()?.postProcess.set({ bloom: { lensDirtIntensity: v } });
      notify();
    },
    options: { min: 0, max: 2, step: 0.05 }
  });

  panel.bind(bloomFolder, {
    label: "光学镜头光晕 (Lens Flare)",
    read: () => readPp().lensFlare.enabled,
    write: (v) => {
      scene()?.postProcess.set({ lensFlare: { enabled: v } });
      const r = renderer();
      if (r) r.lens_flare_enabled = v;
      notify();
    }
  });

  panel.bind(bloomFolder, {
    label: "镜片鬼影 (Ghosts)",
    read: () => readPp().lensFlare.ghostIntensity,
    write: (v) => {
      scene()?.postProcess.set({ lensFlare: { ghostIntensity: v } });
      notify();
    },
    options: { min: 0, max: 1.5, step: 0.05 }
  });

  panel.bind(bloomFolder, {
    label: "光学光环 (Halo)",
    read: () => readPp().lensFlare.haloIntensity,
    write: (v) => {
      scene()?.postProcess.set({ lensFlare: { haloIntensity: v } });
      notify();
    },
    options: { min: 0, max: 1.5, step: 0.05 }
  });

  panel.bind(bloomFolder, {
    label: "光环半径",
    read: () => readPp().lensFlare.haloRadius,
    write: (v) => {
      scene()?.postProcess.set({ lensFlare: { haloRadius: v } });
      notify();
    },
    options: { min: 0.15, max: 0.75, step: 0.01 }
  });

  panel.bind(bloomFolder, {
    label: "六芒星芒 (Glare)",
    read: () => readPp().lensFlare.glareIntensity,
    write: (v) => {
      scene()?.postProcess.set({ lensFlare: { glareIntensity: v } });
      notify();
    },
    options: { min: 0, max: 1.5, step: 0.05 }
  });

  panel.bind(bloomFolder, {
    label: "终端 RCAS 锐化",
    read: () => readPp().filmFinish.rcasSharpness,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { rcasSharpness: v } });
      notify();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(bloomFolder, {
    label: "物理暗角 (cos⁴)",
    read: () => readPp().filmFinish.vignetteIntensity,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { vignetteIntensity: v } });
      notify();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(bloomFolder, {
    label: "暗角平滑度",
    read: () => readPp().filmFinish.vignetteSmoothness,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { vignetteSmoothness: v } });
      notify();
    },
    options: { min: 0.1, max: 1, step: 0.02 }
  });

  panel.bind(bloomFolder, {
    label: "暗角圆度",
    read: () => readPp().filmFinish.vignetteRoundness,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { vignetteRoundness: v } });
      notify();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(bloomFolder, {
    label: "径向色差 (CA)",
    read: () => readPp().filmFinish.chromaticAberration,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { chromaticAberration: v } });
      notify();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(bloomFolder, {
    label: "银盐胶片颗粒",
    read: () => readPp().filmFinish.filmGrainIntensity,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { filmGrainIntensity: v } });
      notify();
    },
    options: { min: 0, max: 0.4, step: 0.005 }
  });

  panel.bind(bloomFolder, {
    label: "颗粒高光衰减响应",
    read: () => readPp().filmFinish.filmGrainResponse,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { filmGrainResponse: v } });
      notify();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(bloomFolder, {
    label: "蓝噪声防色带抖动",
    read: () => readPp().filmFinish.dithering,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { dithering: v } });
      notify();
    }
  });

  // --- 4. 物理景深、运动模糊与接触阴影 ---
  const camFolder = panel.group("后处理与摄影机", "物理景深、运动模糊与接触阴影", false);

  panel.bind(camFolder, {
    label: "多光源接触阴影 (BendSSS)",
    read: () => scene()?.contactShadows.enabled === true,
    write: (v) => {
      const s = scene();
      if (!s) return;
      s.contactShadows.enabled = v ? true : "auto";
      notify();
    }
  });

  panel.bind(camFolder, {
    label: "物理光圈景深 (Diaphragm DoF)",
    read: () => readPp().depthOfField.enabled,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { enabled: v } });
      notify();
    }
  });

  panel.bind(camFolder, {
    label: "景深采样质量",
    read: () => readPp().depthOfField.quality,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { quality: v as "balanced" | "high" } });
      notify();
    },
    options: {
      options: { "Balanced (49-tap)": "balanced", "High (81-tap)": "high" }
    }
  });

  panel.bind(camFolder, {
    label: "对焦距离 (m)",
    read: () => readPp().depthOfField.focusDistanceM,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { focusDistanceM: v } });
      notify();
    },
    options: { min: 0.8, max: 35, step: 0.2 }
  });

  panel.bind(camFolder, {
    label: "光圈 (f-stop)",
    read: () => readPp().depthOfField.apertureFStop,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { apertureFStop: v } });
      notify();
    },
    options: { min: 1.2, max: 11.0, step: 0.1 }
  });

  panel.bind(camFolder, {
    label: "焦距 (mm)",
    read: () => readPp().depthOfField.focalLengthMm,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { focalLengthMm: v } });
      notify();
    },
    options: { min: 24, max: 135, step: 2 }
  });

  panel.bind(camFolder, {
    label: "最大散景半径 (px)",
    read: () => readPp().depthOfField.maxBokehRadiusPx,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { maxBokehRadiusPx: v } });
      notify();
    },
    options: { min: 4, max: 36, step: 1 }
  });

  panel.bind(camFolder, {
    label: "光圈叶片数",
    read: () => readPp().depthOfField.bladeCount,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { bladeCount: v } });
      notify();
    },
    options: { min: 0, max: 9, step: 1 }
  });

  panel.bind(camFolder, {
    label: "叶片圆度曲率",
    read: () => readPp().depthOfField.bladeCurvature,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { bladeCurvature: v } });
      notify();
    },
    options: { min: 0, max: 1, step: 0.05 }
  });

  panel.bind(camFolder, {
    label: "速度场运动模糊 (McGuire)",
    read: () => readPp().motionBlur.enabled,
    write: (v) => {
      scene()?.postProcess.set({ motionBlur: { enabled: v } });
      notify();
    }
  });

  panel.bind(camFolder, {
    label: "快门开角比",
    read: () => readPp().motionBlur.shutterAngleRatio,
    write: (v) => {
      scene()?.postProcess.set({ motionBlur: { shutterAngleRatio: v } });
      notify();
    },
    options: { min: 0.1, max: 1.0, step: 0.05 }
  });

  panel.bind(camFolder, {
    label: "最大模糊半径 (px)",
    read: () => readPp().motionBlur.maxBlurRadiusPx,
    write: (v) => {
      scene()?.postProcess.set({ motionBlur: { maxBlurRadiusPx: v } });
      notify();
    },
    options: { min: 4, max: 40, step: 2 }
  });

  panel.bind(camFolder, {
    label: "运动模糊抽头数",
    read: () => String(readPp().motionBlur.sampleCount),
    write: (v) => {
      scene()?.postProcess.set({ motionBlur: { sampleCount: Number(v) === 23 ? 23 : 15 } });
      notify();
    },
    options: {
      options: { "15-tap (实时)": "15", "23-tap (电影级)": "23" }
    }
  });

  return {
    setPresetId(id: PostProcessPresetId) {
      activePreset = id;
      panel.invalidate();
    },
    getPresetId() {
      return activePreset;
    }
  };
}
