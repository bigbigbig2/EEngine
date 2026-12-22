---
id: modules/m5-atmosphere-media-glass-weather
state: history
verifies:
  files:
    - engine/src/render/environment/AtmosphereLutResources.ts
    - engine/src/render/environment/AtmosphereView.ts
    - engine/src/render/environment/CloudResources.ts
    - engine/src/render/environment/CloudView.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/environment/PhysicalSkyIblResources.ts
    - engine/src/render/environment/PrecipitationOcclusionPass.ts
    - engine/src/render/lighting/SolidGlassRefractionPass.ts
    - engine/src/render/lighting/RefractiveCausticsPass.ts
    - engine/src/shaders/clouds.ts
    - engine/src/shaders/lighting/solid_glass_refraction.ts
    - engine/src/shaders/lighting/refractive_caustics.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/program/FrameProgramLowering.ts
---

> 冻结快照，不代表现行口径或进度。请从 docs/MASTER.md 恢复。

# M5 · 物理大气、体积云雾、表面天气与折射焦散

> **前置依赖**：M0–M4 `DONE`。

## 1. 唯一职责与边界

- **管什么**：① 实心玻璃物理折射与焦散全链路修复（根治雾效二次叠加 Bug、补齐薄/厚/嵌套/屏外折射与色散、按物体独立焦散及局部光支持、WebGPU Core 8 Storage Buffer 兼容特化）；② 彻底清除体积云与环境解析的 W4 魔法常数与 `CloudResources.ts:683` 私有 `queue.submit`，并将无云晴空 IBL 升为 0 帧更新；③ 统一体积雾（Froxel 室内防漏、GI 关闭态局部光/天空遮蔽正确性、彻底退役 `LightShaftsPass` 假光束回退）；④ 真正空间化的持久 `512² WorldWeatherClipmap` 与延迟 `IOR=1.333` 水膜清漆及雨雾光学耦合。
- **不管什么**：不负责基础不透明 PBR 闭包池（M1）、不负责不透明 GI/反射（M3/M4）、不负责 Post-TSR 半透明重投影（M6）。

## 2. 物理模型、目标架构与 Roofline 物理下限

### 2.1 实心玻璃折射与焦散（`SolidGlassRefractionPass` + `RefractiveCausticsPass`）

1. **立刻修复雾效二次叠加 Bug**：
   - `FrameProgramLowering.ts:3102-3145` 不得再将已经加过雾/大气透视的 `finalHdr` 作为 `opaqueHdr` 喂给 `SolidGlassRefractionPass`；改为输入**雾前 HDR（pre-fog HDR）**，由折射着色器对透射段精确施加**一次**离轴雾 `fog_evaluate_off_axis_segment`，并对玻璃前表面镜面反射 `f1 * refl_rad` 施加**相机 → 玻璃入口**的雾与大气透视，实现严格单次光学积分（与 Cycles 体积+玻璃物理一致）。
2. **完整双界面、薄壁、嵌套、屏外与色散折射**：
   - 区分薄壁玻璃（`thickness == 0`：精确双向菲涅尔 + 透射衰减，无错误折射位移）与实心折射体（Beer-Lambert 体积吸收 + 双界面 TIR/菲涅尔）；
   - 解除 `filterOrdinal = inst_ord` 限制支持多玻璃物体前后嵌套折射；
   - 屏外折射命中接入 `CWBVH-8 + HitLight / SHaRC` 室内世界着色（消除室内透过厚玻璃看到室外蓝天的严重穿帮）；
   - 支持物理 Abbe 系数/RGB 三波长色散与部分透射（`0 < transmission < 1` 与漫射/粗糙基底能量守恒混合）。
3. **通用弯曲焦散与 Core 8 Storage Buffer 兼容**：
   - `RefractiveCausticsPass` 按投射体独立建紧凑 AABB 与分配光子图（消除多物体共用单张 `128×128` 联合 AABB 导致的极度低分辨糊斑），扩展支持主聚光/点光焦散，为 `3×3` 重建滤波补入深度-法线双边权重防跨角渗亮；
   - 提供 `<= 8` Storage Buffers 的 WebGPU Core 特化布局（合并只读元数据缓冲），消除超出 Core 下限的隐性门槛。

### 2.2 纯物理大气、体积云、统一雾与空间表面天气

- **清除所有 W4 魔法常数与私有 `queue.submit`**：
  - 逐项剥离 `clouds.ts:748, 970, 990, 1049, 1109` 与 `EnvironmentResolvePass.ts:430, 514` 中的非物理经验常数（卷云 `0.65/0.55/0.85/1.15/0.98`、硬编码固定毫秒步长下限、`rain_darken/virga` 假系数、52–92 km 硬淡零、雾云影 `0.72` 地板），替换为 Hillaire 大气透射 + 能量守恒多散射（HG-Draine 相函数 + 真实光学厚度）；
  - 消除 `CloudResources.ts:683` 私有 `queue.submit`，全部噪声烘焙与 BSM 更新纳入 FrameGraph 单次提交合同；
  - 将无云晴空下的 `PhysicalSkyIblResources` 同步升级为与有云一致的 **0 帧更新**（彻底退役旧 6 阶段 0.1 s 滞后构建）。
- **Froxel 体积雾室内零漏光 & 退役 `LightShaftsPass`**：
  - 修复 GI 关闭时 `v_sky` 与局部光遮挡退回 `1.0` 导致的室内漏雾（独立于 GI 开关直接采样 `SharedShadowVolume` + VSM/Local VSM 遮蔽）；
  - 彻底删除后处理屏幕空间 `LightShaftsPass` 回退（体积丁达尔光束 100% 由 3D Froxel + 3 级云 BSM + `SharedShadowVolume` 物理产出）。
- **空间化持久 `512² WorldWeatherClipmap` 与延迟水膜**：
  - 落地相机跟随持久 `512² WorldWeatherClipmap`（记录真实空间累积湿度、水洼深度、积雪厚度与屋檐遮蔽，替代当前全局标量 + 2D 过程噪声）；
  - 表面湿润采用物理延迟 `IOR = 1.333` 水膜清漆（保留底层材质特性 + Lagarde 孔隙暗化）并与降水强度及 Froxel 雨雾消光系数物理耦合。

### 2.3 模块 Roofline 目标

| Pass / 范围 | RTX 2060 SUPER（1080p @ 1.0×） | GTX 1650 Ti（1080p @ 1.0×） |
| :--- | :--- | :--- |
| **大气 4-LUT + `SkyView` + `AerialPerspective` + 0 帧 IBL** | `<= 0.15 ms` | `<= 0.30 ms` |
| **体积云（`balanced` 1/2 2×2 + 3 级 BSM + `CloudLightGrid`）** | `<= 0.85 ms`（`η >= 25%`） | `<= 1.70 ms` |
| **统一 Froxel 体积雾（含 BSM + `SharedShadowVolume`）** | `<= 0.40 ms`（`η >= 30%`） | `<= 0.80 ms` |
| **空间天气 Clipmap + 3D 降水 + 闪电** | 活跃 `<= 0.25 ms`、干态 `0.00 ms` | 活跃 `<= 0.50 ms` |
| **实心玻璃折射 + 焦散（仅存在折射物体时激活）** | 合计 `<= 0.60 ms`（无玻璃时严格 **`0 Pass / 0 B`**） | 合计 `<= 1.20 ms` |
| **全特性关闭态（`zero-tax`）** | `0 Pass / 0 B` | `0 Pass / 0 B` |

## 3. 专治靶场示例规格（静 + 动 + 极端边角）

- **专属靶场页面**：`examples/modules/range-weather-glass/`（自动化用例 `validation/labs/proving-ground/pg-range-weather-glass/`）。
- **场景覆盖矩阵**：
  1. **玻璃与焦散静态阵**：厚光学透镜/棱镜/有色酒杯（测试 Beer-Lambert、色散、TIR 与弯曲焦散）、薄玻璃窗（`thickness=0`）、两层前后嵌套玻璃瓶、室内雾境中的玻璃（专测零二次叠雾 + 屏外室内折射不漏蓝天）、`transmission = 0.25 / 0.5 / 0.85` 磨砂玻璃阶梯。
  2. **大气云雾与天气 60 FPS 动态演进**：① 24h 日出→正午→黄昏→月夜快速扫过（查 0 帧晴空/有云 IBL、大气与云无魔法跳变）；② 晴→暴雨雷暴→大雪动态过渡（查 `WorldWeatherClipmap` 屋檐内外空间分界、水洼渐生、`IOR=1.333` 水膜镜面、闪电 3 帧起灭 0 残影）；③ 相机穿梭雾区与室内走廊（查 GI-OFF 室内零漏雾、丁达尔云隙光束）。
  3. **极端边角**：无玻璃/无雾/无云/无降水逐项关闭验证严格 `0 Pass / 0 B`；强闪电后自动曝光防黑屏；Core 8 Storage Buffers 限额模式启动验证。

## 4. 自动化通关硬门禁（唯一过关口径）

| 门禁项 | 自动化硬标准 |
| :--- | :--- |
| **Cycles + T0 解析真值（静 + 动）** | 玻璃/焦散机位对原生 Cycles（含焦散开、物理玻璃）：**JOD `>= 9.50`**、**FLIP 均值 & 中位数 `<= 0.05`**、**FLIP `< 0.1` `>= 90%`**；大气/体积雾光束对 T0 解析积分解（`t0-analytic-volume.mjs`）及 Cycles VDB 介质对照误差 `<= 1.5%` |
| **雾效与物理铁律零缺陷** | 雾中玻璃折射/反射单次雾积分误差 `<= 1%`（彻底消灭二次叠雾）；GI-OFF 室内密室雾透射零漏光；0 处 `CloudResources` 私有 `queue.submit`；`LightShaftsPass` 彻底移除；`clouds.ts` 零 W4 遗留魔法常数；闪电 `ghostDeltaF3/F15 == 0` |
| **Roofline & 双卡实测** | 达 §2.3 Roofline 目标（2060S + 1650Ti 双卡实测 + ABBA）；`WorldWeatherClipmap` 屋檐内外 0 渗透；Core 8 Storage Buffer 模式 `PASS`；全特性 `zero-tax PASS` |
| **Agent 视觉自审** | 1:1 裁剪检视厚玻璃边缘折射/色散/焦散、雾中玻璃透明度、云隙光束、屋檐干湿边界与动态暴风雨帧序列 |

## 5. 当前源码真实差距与待修根因清单

1. **`SolidGlassRefractionPass` 雾效二次叠加 Bug**：`FrameProgramLowering.ts:3102-3145` 喂入已加雾 `finalHdr`；`solid_glass_refraction.ts:512-533` 又叠一次 `fog_evaluate_off_axis_segment`，且前表面反射漏算相机→入口雾。
2. **玻璃与焦散功能受限与 Core 越限**：无嵌套折射（`filterOrdinal = inst_ord`）；薄玻璃回退未正确处理双界面菲涅尔；屏外折射仅 4 步屏空间后退回天空 IBL（室内穿帮）；无色散与部分透射；`RefractiveCausticsPass` 仅支持太阳光、多物体共用单 `128×128` 联合 AABB、`3×3` 滤波缺法线权重；需要 `10–11` Storage Buffers 超出 Core `8` 下限。
3. **W4 体积云魔法常数未清 & 私有提交未删**：`clouds.ts:748, 970, 990, 1049, 1109` 与 `EnvironmentResolvePass.ts:430, 514` 保留全部 W4 经验常数；`CloudResources.ts:683` 存在私有 `queue.submit`；晴空无云时 `PhysicalSkyIblResources` 仍走旧 6 阶段更新。
4. **体积雾与表面天气半成品**：`LightShaftsPass` 后处理回退未彻底退役；GI 关闭时 Froxel 雾 `v_sky` 与局部光遮挡退回 `1.0` 室内漏雾；无持久 `512² WorldWeatherClipmap`（仍是全局标量+2D 噪声），湿润直接改单瓣 `RT0/RT1` 而非 `IOR=1.333` 延迟水膜清漆。
