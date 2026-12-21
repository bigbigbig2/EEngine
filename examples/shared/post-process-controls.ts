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
 * Binds directly to `scene.postProcess` + `renderer.bloom_enabled/lens_flare_enabled`
 * under `"后处理"` (BendSSS Contact Shadows live under `"光照"`).
 */
export function mountPostProcessControls(options: PostProcessPanelOptions): PostProcessPanelController {
  const { panel, renderer, scene, onPostProcessChange } = options;
  let activePreset: PostProcessPresetId = "default";
  const postDir = panel.directory("后处理");

  const readPp = () => scene()?.postProcess.snapshot ?? DEFAULT_POST_PROCESS_SETTINGS;
  const syncRendererFlags = () => {
    const s = scene();
    const r = renderer();
    if (!s || !r) return;
    r.bloom_enabled = s.postProcess.bloom.enabled;
    r.setLensFlare(s.postProcess.lensFlare);
  };
  const notify = () => {
    onPostProcessChange?.();
    panel.invalidate();
  };

  // --- 1. 色调映射、调色与 3D LUT ---
  const gradeFolder = panel.group("后处理", "色调映射、调色与 3D LUT", false);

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
        syncRendererFlags();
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
    label: "曝光补偿 (EV)",
    read: () => readPp().colorGrading.exposureOffsetEv,
    write: (v) => {
      scene()?.postProcess.set({ colorGrading: { exposureOffsetEv: v } });
      notify();
    },
    options: { min: -4, max: 4, step: 0.05 }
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

  const wheelsSub = panel.folder("三色轮与 ASC CDL", false, gradeFolder);
  const readWheelGain = (rgb: readonly [number, number, number]) =>
    Number(((rgb[0] + rgb[1] + rgb[2]) / 3).toFixed(2));
  const readWheelWarmth = (rgb: readonly [number, number, number]) =>
    Number(((rgb[0] - rgb[2]) * 0.5).toFixed(2));

  panel.bind(wheelsSub, {
    label: "暗部增益 (Shadows)",
    read: () => readWheelGain(readPp().colorGrading.shadows),
    write: (gain) => {
      const warm = readWheelWarmth(readPp().colorGrading.shadows);
      scene()?.postProcess.set({ colorGrading: { shadows: [gain + warm, gain, gain - warm] } });
      notify();
    },
    options: { min: 0.5, max: 1.6, step: 0.02 }
  });

  panel.bind(wheelsSub, {
    label: "暗部冷暖偏移",
    read: () => readWheelWarmth(readPp().colorGrading.shadows),
    write: (warm) => {
      const gain = readWheelGain(readPp().colorGrading.shadows);
      scene()?.postProcess.set({ colorGrading: { shadows: [gain + warm, gain, gain - warm] } });
      notify();
    },
    options: { min: -0.35, max: 0.35, step: 0.01 }
  });

  panel.bind(wheelsSub, {
    label: "中间调增益 (Midtones)",
    read: () => readWheelGain(readPp().colorGrading.midtones),
    write: (gain) => {
      scene()?.postProcess.set({ colorGrading: { midtones: [gain, gain, gain] } });
      notify();
    },
    options: { min: 0.5, max: 1.6, step: 0.02 }
  });

  panel.bind(wheelsSub, {
    label: "高光增益 (Highlights)",
    read: () => readWheelGain(readPp().colorGrading.highlights),
    write: (gain) => {
      const warm = readWheelWarmth(readPp().colorGrading.highlights);
      scene()?.postProcess.set({ colorGrading: { highlights: [gain + warm, gain, gain - warm] } });
      notify();
    },
    options: { min: 0.5, max: 1.6, step: 0.02 }
  });

  panel.bind(wheelsSub, {
    label: "高光冷暖偏移",
    read: () => readWheelWarmth(readPp().colorGrading.highlights),
    write: (warm) => {
      const gain = readWheelGain(readPp().colorGrading.highlights);
      scene()?.postProcess.set({ colorGrading: { highlights: [gain + warm, gain, gain - warm] } });
      notify();
    },
    options: { min: -0.35, max: 0.35, step: 0.01 }
  });

  panel.bind(wheelsSub, {
    label: "ASC CDL 幂次 (Power)",
    read: () => readWheelGain(readPp().colorGrading.power),
    write: (pow) => {
      scene()?.postProcess.set({ colorGrading: { power: [pow, pow, pow] } });
      notify();
    },
    options: { min: 0.6, max: 1.5, step: 0.02 }
  });

  const lutSub = panel.folder("外部 .cube 3D LUT", false, gradeFolder);
  const lutStatus = panel.note(lutSub, "未加载外部 .cube 3D LUT");
  panel.onRefresh(
    () => {
      const lut = readPp().colorGrading.cubeLut;
      lutStatus.textContent = lut
        ? `已加载 .cube LUT：${lut.title || "未命名"} (${lut.size}³)`
        : "未加载外部 .cube 3D LUT";
    },
    { folder: lutSub }
  );

  panel.action(lutSub, "导入 Adobe .cube 3D LUT", () => {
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
    lutSub,
    "清除 .cube LUT",
    () => {
      scene()?.postProcess.setCubeLut(null);
      notify();
    },
    () => readPp().colorGrading.cubeLut === null
  );

  panel.bind(lutSub, {
    label: "LUT 混合强度",
    read: () => readPp().colorGrading.lutIntensity,
    write: (v) => {
      scene()?.postProcess.set({ colorGrading: { lutIntensity: v } });
      notify();
    },
    disabled: () => readPp().colorGrading.cubeLut === null,
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(lutSub, {
    label: "LUT 作用空间",
    read: () => readPp().colorGrading.lutSpace,
    write: (v) => {
      scene()?.postProcess.set({ colorGrading: { lutSpace: v as LutApplicationSpace } });
      notify();
    },
    disabled: () => readPp().colorGrading.cubeLut === null,
    options: {
      options: { "sRGB 显示域": "srgb", "LogC 调色域": "logc" }
    }
  });

  panel.action(gradeFolder, "重置全部后处理为默认", () => {
    const s = scene();
    if (!s) return;
    activePreset = "default";
    s.postProcess.reset();
    syncRendererFlags();
    notify();
  });

  // --- 2. 局部曝光与清晰度 (UE5) ---
  const leFolder = panel.group("后处理", "局部曝光与清晰度 (UE5)", false);
  const syncLeBadge = () => {
    const on = readPp().localExposure.enabled;
    leFolder.setBadge?.(on ? "开" : "关", on ? "on" : "off");
  };
  syncLeBadge();
  panel.onRefresh(syncLeBadge, { folder: postDir });
  const leDisabled = () => !readPp().localExposure.enabled;

  panel.bind(leFolder, {
    label: "启用 UE5 局部曝光",
    read: () => readPp().localExposure.enabled,
    write: (v) => {
      scene()?.postProcess.set({ localExposure: { enabled: v } });
      syncLeBadge();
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
    disabled: leDisabled,
    options: { min: 0.35, max: 1.0, step: 0.02 }
  });

  panel.bind(leFolder, {
    label: "暗部提亮",
    read: () => readPp().localExposure.shadowContrast,
    write: (v) => {
      scene()?.postProcess.set({ localExposure: { shadowContrast: v } });
      notify();
    },
    disabled: leDisabled,
    options: { min: 0.35, max: 1.0, step: 0.02 }
  });

  panel.bind(leFolder, {
    label: "局部清晰度 (Clarity)",
    read: () => readPp().localExposure.detailStrength,
    write: (v) => {
      scene()?.postProcess.set({ localExposure: { detailStrength: v } });
      notify();
    },
    disabled: leDisabled,
    options: { min: 0.6, max: 1.8, step: 0.02 }
  });

  const leAdv = panel.folder("双边滤波参数", false, leFolder);
  panel.bind(leAdv, {
    label: "双边空间 Sigma",
    read: () => readPp().localExposure.spatialSigma,
    write: (v) => {
      scene()?.postProcess.set({ localExposure: { spatialSigma: v } });
      notify();
    },
    disabled: leDisabled,
    options: { min: 0.5, max: 4.0, step: 0.1 }
  });

  panel.bind(leAdv, {
    label: "双边保边 Sigma",
    read: () => readPp().localExposure.rangeSigma,
    write: (v) => {
      scene()?.postProcess.set({ localExposure: { rangeSigma: v } });
      notify();
    },
    disabled: leDisabled,
    options: { min: 0.4, max: 3.0, step: 0.05 }
  });

  // --- 3. Bloom 泛光与镜头光晕 ---
  const bloomFolder = panel.group("后处理", "Bloom 泛光与镜头光晕", false);
  const isBloomEffective = () => Boolean((renderer()?.bloom_enabled ?? true) && readPp().bloom.enabled);
  const isFlareEffective = () =>
    isBloomEffective() && Boolean(readPp().lensFlare.enabled || renderer()?.lens_flare_enabled);

  const syncBloomBadge = () => {
    const bOn = isBloomEffective();
    const fOn = isFlareEffective();
    bloomFolder.setBadge?.(bOn ? (fOn ? "泛光+光晕" : "开") : "关", bOn ? "on" : "off");
  };
  syncBloomBadge();
  panel.onRefresh(syncBloomBadge, { folder: postDir });

  panel.bind(bloomFolder, {
    label: "启用 Bloom 泛光 (Jimenez 13-tap)",
    read: () => isBloomEffective(),
    write: (v) => {
      scene()?.postProcess.set({ bloom: { enabled: v } });
      const r = renderer();
      if (r) r.bloom_enabled = v;
      syncBloomBadge();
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
    disabled: () => !isBloomEffective(),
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
    disabled: () => !isBloomEffective(),
    options: { min: 0, max: 0.6, step: 0.01 }
  });

  panel.bind(bloomFolder, {
    label: "泛光阈值",
    read: () => readPp().bloom.threshold,
    write: (v) => {
      scene()?.postProcess.set({ bloom: { threshold: v } });
      notify();
    },
    disabled: () => !isBloomEffective(),
    options: { min: 0, max: 4, step: 0.05 }
  });

  panel.bind(bloomFolder, {
    label: "泛光扩散半径",
    read: () => readPp().bloom.radius,
    write: (v) => {
      scene()?.postProcess.set({ bloom: { radius: v } });
      notify();
    },
    disabled: () => !isBloomEffective(),
    options: { min: 0.3, max: 1.4, step: 0.02 }
  });

  const bloomAdv = panel.folder("泛光高级参数", false, bloomFolder);
  panel.bind(bloomAdv, {
    label: "泛光软膝 (Knee)",
    read: () => readPp().bloom.knee,
    write: (v) => {
      scene()?.postProcess.set({ bloom: { knee: v } });
      notify();
    },
    disabled: () => !isBloomEffective(),
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(bloomAdv, {
    label: "泛光防爆峰上限",
    read: () => readPp().bloom.maxLuminanceCap,
    write: (v) => {
      scene()?.postProcess.set({ bloom: { maxLuminanceCap: v } });
      notify();
    },
    disabled: () => !isBloomEffective(),
    options: { min: 4, max: 64, step: 1 }
  });

  panel.bind(bloomAdv, {
    label: "镜头污渍光斑 (Dirt)",
    read: () => readPp().bloom.lensDirtIntensity,
    write: (v) => {
      scene()?.postProcess.set({ bloom: { lensDirtIntensity: v } });
      notify();
    },
    disabled: () => !isBloomEffective(),
    options: { min: 0, max: 2, step: 0.05 }
  });

  const writeLensFlare = (patch: Partial<ReturnType<typeof readPp>["lensFlare"]>) => {
    scene()?.postProcess.set({ lensFlare: patch });
    renderer()?.setLensFlare(patch);
    syncBloomBadge();
    notify();
  };

  panel.bind(bloomFolder, {
    label: "光学镜头光晕 (Lens Flare)",
    read: () => isFlareEffective(),
    write: (v) => writeLensFlare({ enabled: v }),
    disabled: () => !isBloomEffective()
  });

  panel.bind(bloomFolder, {
    label: "光学光环 (Halo)",
    read: () => readPp().lensFlare.haloIntensity,
    write: (v) => writeLensFlare({ haloIntensity: v }),
    disabled: () => !isFlareEffective(),
    options: { min: 0, max: 2.0, step: 0.02 }
  });

  panel.bind(bloomFolder, {
    label: "六芒星芒 (Glare)",
    read: () => readPp().lensFlare.glareIntensity,
    write: (v) => writeLensFlare({ glareIntensity: v }),
    disabled: () => !isFlareEffective(),
    options: { min: 0, max: 2.0, step: 0.02 }
  });

  panel.bind(bloomFolder, {
    label: "镜片鬼影 (Ghosts)",
    read: () => readPp().lensFlare.ghostIntensity,
    write: (v) => writeLensFlare({ ghostIntensity: v }),
    disabled: () => !isFlareEffective(),
    options: { min: 0, max: 2.0, step: 0.02 }
  });

  panel.bind(bloomFolder, {
    label: "光环半径",
    read: () => readPp().lensFlare.haloRadius,
    write: (v) => writeLensFlare({ haloRadius: v }),
    disabled: () => !isFlareEffective(),
    options: { min: 0.15, max: 0.75, step: 0.01 }
  });

  const flareAdv = panel.folder("光晕高级参数", false, bloomFolder);
  panel.bind(flareAdv, {
    label: "光环厚度",
    read: () => readPp().lensFlare.haloThickness,
    write: (v) => writeLensFlare({ haloThickness: v }),
    disabled: () => !isFlareEffective(),
    options: { min: 0.04, max: 0.4, step: 0.01 }
  });

  panel.bind(flareAdv, {
    label: "光学色散 (CA)",
    read: () => readPp().lensFlare.chromaticAberration,
    write: (v) => writeLensFlare({ chromaticAberration: v }),
    disabled: () => !isFlareEffective(),
    options: { min: 0, max: 0.03, step: 0.001 }
  });

  // --- 4. 景深、运动模糊与胶片质感 ---
  const camFolder = panel.group("后处理", "景深、运动模糊与胶片质感", false);
  const syncCamBadge = () => {
    const dofOn = readPp().depthOfField.enabled;
    const mbOn = readPp().motionBlur.enabled;
    if (dofOn && mbOn) camFolder.setBadge?.("景深+模糊", "on");
    else if (dofOn) camFolder.setBadge?.("景深开", "on");
    else if (mbOn) camFolder.setBadge?.("模糊开", "on");
    else camFolder.setBadge?.("关", "off");
  };
  syncCamBadge();
  panel.onRefresh(syncCamBadge, { folder: postDir });
  const dofDisabled = () => !readPp().depthOfField.enabled;
  const mbDisabled = () => !readPp().motionBlur.enabled;

  panel.bind(camFolder, {
    label: "物理光圈景深 (Diaphragm DoF)",
    read: () => readPp().depthOfField.enabled,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { enabled: v } });
      syncCamBadge();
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
    disabled: dofDisabled,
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
    disabled: dofDisabled,
    options: { min: 0.8, max: 35, step: 0.2 }
  });

  panel.bind(camFolder, {
    label: "光圈 (f-stop)",
    read: () => readPp().depthOfField.apertureFStop,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { apertureFStop: v } });
      notify();
    },
    disabled: dofDisabled,
    options: { min: 1.2, max: 11.0, step: 0.1 }
  });

  panel.bind(camFolder, {
    label: "焦距 (mm)",
    read: () => readPp().depthOfField.focalLengthMm,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { focalLengthMm: v } });
      notify();
    },
    disabled: dofDisabled,
    options: { min: 24, max: 135, step: 2 }
  });

  const bokehSub = panel.folder("散景与光圈叶片", false, camFolder);
  panel.bind(bokehSub, {
    label: "最大散景半径 (px)",
    read: () => readPp().depthOfField.maxBokehRadiusPx,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { maxBokehRadiusPx: v } });
      notify();
    },
    disabled: dofDisabled,
    options: { min: 4, max: 36, step: 1 }
  });

  panel.bind(bokehSub, {
    label: "光圈叶片数",
    read: () => readPp().depthOfField.bladeCount,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { bladeCount: v } });
      notify();
    },
    disabled: dofDisabled,
    options: { min: 0, max: 9, step: 1 }
  });

  panel.bind(bokehSub, {
    label: "叶片圆度曲率",
    read: () => readPp().depthOfField.bladeCurvature,
    write: (v) => {
      scene()?.postProcess.set({ depthOfField: { bladeCurvature: v } });
      notify();
    },
    disabled: dofDisabled,
    options: { min: 0, max: 1, step: 0.05 }
  });

  panel.bind(camFolder, {
    label: "速度场运动模糊 (McGuire)",
    read: () => readPp().motionBlur.enabled,
    write: (v) => {
      scene()?.postProcess.set({ motionBlur: { enabled: v } });
      syncCamBadge();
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
    disabled: mbDisabled,
    options: { min: 0.1, max: 1.0, step: 0.05 }
  });

  panel.bind(camFolder, {
    label: "最大模糊半径 (px)",
    read: () => readPp().motionBlur.maxBlurRadiusPx,
    write: (v) => {
      scene()?.postProcess.set({ motionBlur: { maxBlurRadiusPx: v } });
      notify();
    },
    disabled: mbDisabled,
    options: { min: 4, max: 40, step: 2 }
  });

  panel.bind(camFolder, {
    label: "运动模糊抽头数",
    read: () => String(readPp().motionBlur.sampleCount),
    write: (v) => {
      scene()?.postProcess.set({ motionBlur: { sampleCount: Number(v) === 23 ? 23 : 15 } });
      notify();
    },
    disabled: mbDisabled,
    options: {
      options: { "15-tap (实时)": "15", "23-tap (电影级)": "23" }
    }
  });

  const filmSub = panel.folder("胶片质感与终端锐化", false, camFolder);
  panel.bind(filmSub, {
    label: "终端 RCAS 锐化",
    read: () => readPp().filmFinish.rcasSharpness,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { rcasSharpness: v } });
      notify();
    },
    disabled: () => Boolean(renderer()?.fsr3_enabled),
    options: { min: 0, max: 1, step: 0.02 }
  });
  panel.note(filmSub, "开启 Native TSR v2 时由 Post-R5/Pre-DoF 双门控 RCAS 融合锐化；关闭时域重建后独立终端 RCAS 生效，避免双重锐化。");

  panel.bind(filmSub, {
    label: "物理暗角 (cos⁴)",
    read: () => readPp().filmFinish.vignetteIntensity,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { vignetteIntensity: v } });
      notify();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(filmSub, {
    label: "暗角平滑度",
    read: () => readPp().filmFinish.vignetteSmoothness,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { vignetteSmoothness: v } });
      notify();
    },
    options: { min: 0.1, max: 1, step: 0.02 }
  });

  panel.bind(filmSub, {
    label: "暗角圆度",
    read: () => readPp().filmFinish.vignetteRoundness,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { vignetteRoundness: v } });
      notify();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(filmSub, {
    label: "径向色差 (CA)",
    read: () => readPp().filmFinish.chromaticAberration,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { chromaticAberration: v } });
      notify();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(filmSub, {
    label: "银盐胶片颗粒",
    read: () => readPp().filmFinish.filmGrainIntensity,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { filmGrainIntensity: v } });
      notify();
    },
    options: { min: 0, max: 0.4, step: 0.005 }
  });

  panel.bind(filmSub, {
    label: "颗粒高光衰减响应",
    read: () => readPp().filmFinish.filmGrainResponse,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { filmGrainResponse: v } });
      notify();
    },
    options: { min: 0, max: 1, step: 0.02 }
  });

  panel.bind(filmSub, {
    label: "蓝噪声防色带抖动",
    read: () => readPp().filmFinish.dithering,
    write: (v) => {
      scene()?.postProcess.set({ filmFinish: { dithering: v } });
      notify();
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
