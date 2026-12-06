# EEngine 影视级布光与 Lookdev 导演手册

本手册面向 EEngine 的真实物理渲染管线（Hillaire 物理大气、VSM 阴影、Scheme S GI、XeGTAO、SSSR、高度/体积雾、Filament GT7 显示 LUT、Bloom/LocalExposure/ColorGrading/FilmFinish），提供可复现的导演级调优流程与参数配方。

## 1. 六步标准 Lookdev 顺序（不要跳步）

按从底层物理正确性到艺术精修的顺序推进，避免“拿后期掩盖材质/布光错误”：

1. **定构图与焦段**：
   - 先用 `camera.set` / `camera.orbit` / `camera.frame_bounds` 定构图，再调光（不同视角下高光与阴影结构完全不同）。
   - 推荐焦段对应垂直 `fovDegrees`（16:9 画幅）：
     - 建筑/大场景宏阔感：`45°–55°`（等效 24–28 mm）
     - 电影叙事中景/街景：`35°–42°`（等效 35–50 mm）
     - 道具/静物/肖像特写：`24°–32°`（等效 65–85 mm，压透视、突出质感）
2. **PBR 表面体检（四宫格）**：
   ```powershell
   node tools/ecp.mjs contact-sheet --views none,base-color,shading-normal,roughness
   ```
   - `base-color`：非金属避免过白（线性 `> 0.85` 会让高光贴墙、GI 溢出）与死黑（`< 0.03` 会吞掉全部暗部细节）。
   - `shading-normal`：平滑过渡、无紫黑反面块或接缝硬断层。
   - `roughness`：拉开材质对比（粗糙砖墙 `0.75–0.92`、木器/石材 `0.40–0.65`、潮湿/清漆/金属高光 `0.10–0.32`），避免全场景一片均匀的 `0.5` 塑料感。
   - 发现问题材质直接 `pick u v` 拿到 `material.name`，用 `patch_material` 原地修正。
3. **定主光（太阳方位 / 主方向光）与曝光基线**：
   - **优先用侧逆光或 3/4 侧光**（太阳仰角 `12°–35°`），让建筑立面与地面拉出明暗交界线和长投影，切忌正顶光（`Y > 0.9`）或与相机完全同向的平光。
   - 先把 `toneMapping` 保持 `"engine"`（Filament GT7 LUT）、`presentationExposure` 保持 `1.0`，用 `pixel u v` 检查受光亮面线性 HDR 亮度（`0.5–4.0` 为健康区间，天空/太阳高光可到 `5–20+`），再微调 `exposure.keyValue`（通常 `0.18–0.35`）。
4. **按真实空间坐标布动机局部光**：
   - 用 `pick u v` 拾取窗户、路灯、桌面、墙面等处的 `worldPos` 与 `geometricNormal`。
   - 沿着法线偏移放置光源（如 `pos = worldPos + normal * 2.0`），确保光源有明确物理动机：
     - **窗户/天光补光**：`rectArea`（大面积柔光，`width: 2–4, height: 1.5–3`），色温偏冷天光 `[0.78, 0.88, 1.0]`。
     - **室内实用灯 / 街灯**：`point` 或 `spot`，色温偏暖 `[1.0, 0.76, 0.48]`，合理设置 `distance` 衰减半径避免照穿整条街。
     - **轮廓分离光（Rim Light）**：从主体后侧上方打低强度冷/暖反色 `spot` 或 `rectArea`，把主体从暗背景里抠出来。
5. **加空间层次（高度雾 / 光束 / 天气）与电影质感（Post-Process）**：
   - 高度雾与丁达尔光束（`volumetrics.heightFog` / `volumetrics.lightShafts`）遵循“能感到空气透视但绝不发灰”原则；
   - `bloom` 克制使用（避免把普通白墙晕成雾），`colorGrading` 做冷暗暖亮（Split Toning：阴影略偏青蓝、高光略偏暖金），`filmFinish` 适度加 RCAS 锐化（`0.15–0.30`）、轻微暗角（`0.15–0.30`）与极轻胶片颗粒（`0.01–0.025`）。
6. **四宫格复查 + 性能门禁 + 写回代码**：
   - 查 `contact-sheet --views none,gi-diffuse,ambient-occlusion,depth` 确认间接反弹与角落接触阴影自然；
   - 查 `scan-hdr` 确认 `clean: true`（`0 NaN / 0 Inf / 0 负值`）；
   - 查 `perf` 与 `memory` 确认在目标硬件（如 GTX 1650 4 GB）帧时与显存可控；
   - 执行 `preset-export` 与 `export-code` 固化成果。

## 2. 可直接复用的 `ScenePresetV2` 氛围配方

全部键名均与 [ScenePresetV2.ts](../../../../engine/src/devtools/ScenePresetV2.ts) 严格对齐，可直接传给 `call scene patch_lookdev '<json>'`：

### 配方 A：黄金时刻暖调街景 / 庭院（强侧逆光 + 暖金空气透视）

```json
{
  "output": { "toneMapping": "engine", "presentationExposure": 1.0, "bloomEnabled": true },
  "exposure": { "keyValue": 0.28, "highlightHeadroom": 2.5 },
  "environment": {
    "physicalEnvironment": {
      "source": "physical",
      "solarEnabled": true,
      "sunDirectionWorld": [0.76, 0.26, -0.59],
      "sunIrradiance": [2.2, 1.45, 0.85],
      "skyLuminanceScale": 0.9,
      "skyIblScale": 0.85,
      "aerialPerspectiveEnabled": true
    },
    "volumetrics": {
      "heightFog": { "enabled": true, "density": 0.008, "heightFalloff": 0.14 },
      "lightShafts": { "enabled": true, "intensity": 0.45 }
    }
  },
  "postProcess": {
    "colorGrading": { "contrast": 1.06, "saturation": 1.04, "temperature": 0.08 },
    "filmFinish": { "rcasSharpness": 0.22, "vignetteIntensity": 0.22, "filmGrainIntensity": 0.015 }
  }
}
```

### 配方 B：阴雨电影感（低太阳漫射 + 潮湿路面反射 + 冷调微雾）

> 可用物理天气预设（`WeatherPresetId`）：`clear`、`fairCumulus`、`partlyCloudy`、`overcast`、`morningMist`、`goldenDusk`、`moonlitNight`、`lightRain`、`storm`、`snowfall`、`blizzard`。

```json
{
  "output": { "toneMapping": "engine", "presentationExposure": 1.05, "bloomEnabled": true },
  "lighting": {
    "sssr": { "enabled": true, "strength": 1.0, "reflectionResolution": "low-rate", "maxRoughness": 0.45 }
  },
  "environment": {
    "weather": {
      "enabled": true,
      "preset": "lightRain",
      "surface": { "wetness": 0.82, "puddleLevel": 0.55 }
    },
    "volumetrics": {
      "heightFog": { "enabled": true, "density": 0.012, "heightFalloff": 0.12 }
    }
  },
  "postProcess": {
    "colorGrading": { "contrast": 1.08, "saturation": 0.94, "temperature": -0.09 },
    "filmFinish": { "rcasSharpness": 0.2, "vignetteIntensity": 0.28, "filmGrainIntensity": 0.02 }
  }
}
```

### 配方 C：夜间实景灯光（冷月光底色 + 暖色局部灯 + 关闭高开销日间 GI 省帧时）

```json
{
  "output": { "toneMapping": "engine", "presentationExposure": 1.0, "bloomEnabled": true },
  "lighting": {
    "gi": { "enabled": false },
    "ao": { "enabled": true, "mode": "fast", "strength": 1.1 }
  },
  "exposure": { "keyValue": 0.22 },
  "environment": {
    "physicalEnvironment": {
      "source": "physical",
      "solarEnabled": true,
      "sunDirectionWorld": [-0.35, 0.22, 0.91],
      "sunIrradiance": [0.18, 0.26, 0.48],
      "skyLuminanceScale": 0.3,
      "skyIblScale": 0.35
    },
    "volumetrics": {
      "heightFog": { "enabled": true, "density": 0.015, "localLighting": true }
    }
  },
  "postProcess": {
    "colorGrading": { "contrast": 1.1, "saturation": 1.05, "temperature": -0.05 },
    "filmFinish": { "rcasSharpness": 0.2, "vignetteIntensity": 0.3, "filmGrainIntensity": 0.022 }
  }
}
```

## 3. 影视审美自检清单（出图前核对）

- **直方图健康**：`capture` 返回的 `lumaPercentiles` 中，`p05` 不全压死在 `0`、`p95` 不大面积削顶在 `1.0`、`isFlatOrBlank === false`。
- **主体有明暗对比与空气层次**：画面存在清晰的主亮区、过渡灰面、暗部阴影和轮廓分离，远景对比度自然衰减。
- **材质有差异**：金属/潮湿面有清晰镜面反射，石材/砖墙/织物呈漫反射，无明显重复平铺感或塑料油光。
- **零数值瑕疵**：`scan-hdr` 返回 `clean: true`（`nanCount: 0`, `infCount: 0`, `negativeCount: 0`）。
- **无时域撕裂**：`sweep` 运动三联图无明显重影、闪烁或过激曝光跳变。
