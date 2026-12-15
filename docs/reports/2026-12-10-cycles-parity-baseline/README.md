---
id: reports/2026-12-10-cycles-parity-baseline
state: current
verifies:
  files:
    - tools/diagnostics/compare-renderers.mjs
    - tools/diagnostics/compare-metrics.py
    - tools/diagnostics/lib/engine-display.mjs
    - tools/diagnostics/oracles/t1-cycles/index.mjs
    - tools/diagnostics/oracles/t1-cycles/render.py
    - tools/diagnostics/oracles/t1-cycles/render_eevee.py
    - tools/diagnostics/oracles/t1-cycles/calibrate.py
    - engine/src/devtools/SkyEquirectBake.ts
    - examples/modules/lighting-parity/scene.ts
    - validation/labs/proving-ground/pg-lighting-parity/pg.case.json
---

# 引擎 vs Cycles 观感对标 · 基线报告（2026-12-10）

[工作线 P1 卡（历史）](../../history/workstreams/gi-lab-full-test.md#p1-cycles-观感对标) · [日志（历史）](../../history/workstreams/gi-lab-full-test-log.md) · [lighting-parity 示例](../../../examples/modules/lighting-parity/README.md) · [交互 A/B 页](ab.html) · [指标原始数据](metrics.json) · [初判打分卡](scorecard.json)

> 这是一份**日期快照**：数字对应提交 `dd0b4714` + 未提交的 P1 工具改动，GTX 1650 Ti 4 GB / Chrome 无头 / Blender 5.3.0 / 1920×1080。后续复测写新报告，不改本文数字。原始逐像素数据在 `.local/diagnostics/compare-20261209-181157/`（不入库）。

## 1. 结论

1. **整体观感还没到「媲美 Cycles」。** 6 个机位的 ColorVideoVDP 分数为 **7.6–8.3 JOD**（10 = 与 Cycles 无可见差别，9 以上通常只在并排细看时能分辨），FLIP 平均误差 0.17–0.29，FLIP < 0.1 的像素只有 12–33%。
2. **但已经和成熟实时引擎同一档，6 个机位里 5 个比 EEVEE 更接近 Cycles**（JOD 高 0.1–1.0），只有走廊（纯局部光区）EEVEE 更好。
3. **直接光这一层基本到位**：窗格光斑与半影、接触阴影、聚光 / 面光 / 点光照明形态、法线贴图与纹理细节、物理天空颜色，两边一致。
4. **差距集中在间接光与反射**，和 gi-lab 诊断的 S2 / S4 结论一致，这次在新场景、真实天空、统一显示变换下复现：
   - 间接漫反射能量与色溢不足（主厅显示后亮度只有 0.71×，暖色反弹缺失）；
   - 镜面反射马赛克 / 噪点，地面与金属球的环境倒影大面积缺失；
   - 另外新发现 2 个 bug：**alpha 玻璃不可见**、**门洞上沿锯齿撕裂**。
5. 按影响面排序，修复优先级建议：间接漫反射（GI）> 镜面反射链（SSSR / Mirror SDF / 回退）> 透明层 > 撕裂伪影。前两项正是计划中的光照组合层与 GI / SSSR 重构范围。

## 2. 对比是怎么做的

### 2.1 同一场景

- 场景由引擎**刚渲染完的那一帧**导出（导出器 v2，协议 `eengine-t1-scene-v2`）：世界空间三角形 + 法线 + `uv0`；StandardMaterial 全部因子与 10 个贴图槽（含 KHR UV 变换，纹理取原始纹素）；点光 / 聚光 / 面光；太阳；物理天空。
- 物理天空由 Capture-only ECP 动作 `visual.bake_sky_equirect` 用**引擎同一份 Hillaire LUT** 烘成 2048×1024 等距柱状 HDR，交给 Cycles 作环境光。太阳换算为引擎实际用的**地面辐照度**（快照里存的是大气层顶值，直接用会让 Cycles 太阳偏亮）。
- Cycles：128 spp + OIDN 降噪、弹射 8、**焦散关闭**（引擎不做焦散）。EEVEE：同一套场景构建代码，64 TAA 采样、屏幕空间光追、烘焙辐照体，只作参照线，不作真值。

### 2.2 同一显示变换

三张图都经过**引擎自己的显示链**（`tools/diagnostics/lib/engine-display.mjs`）：线性 Rec.709 → 固定曝光 3.2 → Rec.2020 → RCAS → LogC → 32³ 显示 LUT（调色与 GT7 曲线直接调用编译后的引擎 `DisplayColorGrading`，不另写公式）。因此图上的差别来自光照传输，不是调色。

### 2.3 自检（数据可信度）

| 检查 | 结果 |
| --- | --- |
| 光源单位标定（2048 spp 白 Lambert 平面，对照引擎公式） | 点光 / 聚光 / 面光偏差 0.06% / 0.06% / 0.07%，聚光半影剖面逐点一致；偏差 > 1% 时导出器拒绝渲染 |
| 天空单位（相机可见天空像素，引擎 / Cycles 中位比） | 0.982–1.004（走廊无天空像素） |
| 显示变换（CPU 引擎显示链 vs 引擎真实屏幕像素） | 6 个机位平均差 0.37–0.57 / 255，P99 ≤ 4 / 255，FLIP ≤ 0.014，全部通过 |
| 导出警告（距离窗口衰减、贴图缺失、未支持材质） | 0 条 |

## 3. 指标

| 机位 | 引擎 JOD ↑ | EEVEE JOD ↑ | 引擎 FLIP 均值 ↓ | EEVEE FLIP 均值 ↓ | 引擎 FLIP<0.1 像素 ↑ | 引擎线性亮度比 | 引擎显示亮度比 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| hall 主厅全景 | **7.65** | 7.14 | 0.289 | 0.239 | 12.1% | 0.73 | 0.71 |
| floor 低机位地面 | **7.73** | 7.21 | 0.227 | 0.260 | 19.1% | 0.78 | 0.84 |
| shafts 高窗光斑 | **8.28** | 7.24 | 0.175 | 0.253 | 32.4% | 0.87 | 0.91 |
| corridor 走廊局部光 | 7.82 | **8.55** | 0.218 | 0.201 | 32.8% | 0.90 | 0.96 |
| atrium 天井 | **7.92** | 7.62 | 0.189 | 0.200 | 26.6% | 0.87 | 0.87 |
| glass 玻璃与清漆 | **8.01** | 7.81 | 0.204 | 0.269 | 26.3% | 0.99 | 0.86 |

- JOD：ColorVideoVDP 0.5.7，图像模式，`standard_fhd` 显示模型，CUDA。FLIP：NVIDIA FLIP 1.7，LDR 模式，显示后的 sRGB 图像。
- 线性亮度比是全画面平均（偏亮偏暗会互相抵消），只作参考；判断以 JOD / FLIP 与目视为准。

## 4. 逐机位对比（左引擎，右 Cycles）

交互版本见 [ab.html](ab.html)：A/B 互换（空格）、分割滑块（双击 / Alt 拖动）、滚轮放大、FLIP 热图、Cycles 物理玻璃、EEVEE，以及可编辑、可导出的现象打分卡（已预填初判）。

### hall · 主厅全景

![hall](hall/ab_pair.jpg)

- 到位：窗格光斑、远近半影、桌腿与箱体接触阴影、砖墙 / 木纹 / 大理石细节。
- 差距：白墙与天花板缺少阳光经木地板的暖色反弹，整体偏冷偏暗；铬球、金球反射马赛克与斑块；金球缺少红墙等环境反射；alpha 玻璃隔断不可见；东墙门洞上沿与砖墙交界锯齿撕裂。
- FLIP 热图：[引擎](hall/flip_engine.jpg) · [EEVEE](hall/flip_eevee.jpg)

### floor · 低机位地面反射

![floor](floor/ab_pair.jpg)

- 差距：Cycles 中木地板清漆层与大理石上能清楚看到金球、铬球倒影，引擎几乎没有；地面反射呈块状噪声。这是镜面反射链（屏幕外 / 回退路径）能量与质量的问题。
- FLIP 热图：[引擎](floor/flip_engine.jpg)

### shafts · 高窗光斑与半影

![shafts](shafts/ab_pair.jpg)

- 6 个机位中最接近 Cycles（JOD 8.28）：直接光主导，光斑与半影一致；剩余差距是地面暖反弹不足。
- FLIP 热图：[引擎](shafts/flip_engine.jpg)

### corridor · 走廊局部光与多次弹射

![corridor](corridor/ab_pair.jpg)

- 点光衰减、聚光光斑、面光灯箱、灯牌照明形态都在，亮度 0.96×；墙面整体偏青，需按分量核对青色点光的贡献。唯一一个 EEVEE 更接近 Cycles 的机位。
- FLIP 热图：[引擎](corridor/flip_engine.jpg)

### atrium · 天井天光与砖墙

![atrium](atrium/ab_pair.jpg)

- 天光向室内的衰减形态一致，整体偏暗；红墙对相邻白面的染色弱。
- FLIP 热图：[引擎](atrium/flip_engine.jpg)

### glass · 玻璃隔断与清漆球

![glass](glass/ab_pair.jpg)

- 玻璃隔断在引擎中完全不可见（Cycles 中可见反射与透光）；车漆球清漆反射有斑块噪声；门洞上沿撕裂。
- 参照：[Cycles 物理玻璃](glass/cycles_glass.jpg)（引擎当前不支持物理折射，这张只作差距证据）。
- FLIP 热图：[引擎](glass/flip_engine.jpg)

## 5. 缺陷清单

| # | 现象 | 影响机位 | 怀疑 owner | 依据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| P1-1（分量对账细化） | 间接漫反射：主厅四机位 0.66–0.80，几乎全是太阳照亮表面的多次反弹；局部光驱动的 corridor / glass 1.04–1.08 | — | GI 对太阳反弹的能量 | 见[光照与着色架构梳理（历史）](../../history/design/eengine-lighting-shading-architecture-2026-12.md) 附录 A | 2026-12-10 |
| P1-1 | 间接漫反射能量不足、暖色色溢缺失 | hall、shafts、atrium、floor | `gi/diffuse`（多次弹射、SH-L1 方向带宽、Surface Cache 能量） | 显示亮度 0.71–0.91×；与 gi-lab S4（总亮度 0.86–0.90×、色溢 0.51×）一致 | 待分量对账 |
| P1-2 | 镜面反射马赛克 / 斑块噪声 | hall、floor、glass | `reflections/specular`（Mirror SDF → Surface Cache 0.25 m 格子、无空间滤波、alpha = 1 覆盖） | 与 gi-lab S2 同形态，统一显示后仍在 | 已定位到代码段 |
| P1-3 | 地面 / 金属球环境倒影大面积缺失 | floor、hall | `reflections/specular` 屏幕外与粗糙回退能量 | Cycles 中倒影清晰，引擎几乎为零 | 待分量对账 |
| P1-4 | alpha 玻璃隔断不可见 | hall、glass | 透明层（Separate Translucency / OIT 合成） | Cycles alpha 同语义版本可见 | **已修（2026-12-10）**：开 VSM 时，VSM 透明接收者需求先对透明视图几何做了一次只选择、不路由的遍历，缓存命中后 Separate Translucency 的前向绘制没有被路由分箱，绘制数恒为 0（`ViewGeometryExecution.selectBatches`）；回归 oracle `separate-translucency-vsm` |
| P1-5 | 门洞上沿与砖墙交界锯齿撕裂 | hall、glass | 未知（几何 / 深度 / 时域其中之一） | 只在引擎中出现 | **已修（2026-12-10）**：示例场景缺陷，不是引擎缺陷：走廊墙 / 天花板与主厅东墙在 x = 6.0 共面 z-fighting；改为端面埋入墙体 |
| P1-4b | 修复 P1-4 后玻璃偏亮偏蓝、像半不透明蓝板 | hall、glass | 透明层间接光 | Cycles 中几乎透明 | **已修（2026-12-10）**：Separate Translucency 前向着色编译时没有 GI，间接漫反射 / 镜面取的是无遮挡天空 IBL，室内玻璃被天空照亮。改为读取玻璃背后不透明表面的屏幕 GI 探针（含天空可见度与室内反弹），无可用探针时退回天空 IBL。已知局限：探针在背景深度处求值，不是玻璃自身位置；OIT 着色仍用天空 IBL |
| P1-8 | 局部光穿墙：Hall north wall low 局部光直接光是 Cycles 的 7–9 倍 | floor、shafts | 局部光阴影（local VSM / 接触阴影） | Cycles 那里几乎没有局部光 | **新缺陷（2026-12-10 分量对账）**，待定位 |
| P1-9 | GI 收敛极慢：corridor 480 → 2400 帧 GI 辐照度 +12%，atrium 2400 帧后仍漂移 9% | 全部 | `gi/*` | — | **新缺陷（2026-12-10）**，待定位 |
| P1-6 | 走廊墙面偏青 | corridor | `local-lights` 或 GI 局部光反弹 | 目视 | 待分量核对 |
| P1-7 | 绿墙在金属阶梯上的反射偏强 | hall | `reflections/specular` 粗糙度交接 | 目视 | 待核对 |

## 6. 已知局限

- **参考档未跑**：Cycles 用的是 128 spp + 降噪。降噪会抹掉一点细节，也会让 FLIP / JOD 偏低估引擎（参考本身有误差）。1024 spp 不降噪参考档（`--reference`）尚未跑。
- **透明语义**：引擎只支持 alpha 混合，不支持物理折射；对比用的是 Cycles 的 alpha 同语义版本，物理玻璃只作差距证据。
- **显示链未覆盖项**：色差、局部曝光、Bloom、暗角、胶片颗粒（本场景全部关闭）；场景级 Bloom 开关在页面层面关闭，已在每个机位的 `display` 记录。
- **ORM 遮蔽通道**：引擎只作用于间接光，Cycles 没有对应输入，示例中统一为 1。
- **静态画面**：只比静止收敛帧，运动与时域问题由 gi-lab 诊断的 T2 覆盖。
- 本报告只覆盖 lighting-parity 一个场景。

## 7. 建议的下一步

1. **门槛（2026-12-10 用户批准，高于本报告起草时的草案）**：每个机位 JOD ≥ 9.5、FLIP 均值 ≤ 0.05、FLIP < 0.1 像素 ≥ 90%、现象打分卡 14 项全部「到位」，再加用户目视确认。按此门槛，本基线 6 个机位全部未通过。
2. **跑 1024 spp 参考档**，排除参考噪声对分数的影响（约 6 × 12 分钟）。
3. **分量对账**：引擎补齐「太阳漫反射 / 太阳高光 / 局部光 / GI 漫反射 / 间接镜面」直接输出通道，与 Cycles 对应 pass 逐项比较，把 P1-1 / P1-3 / P1-6 落到具体模块。
4. **先修两个独立的新 bug**：P1-4（玻璃不可见）、P1-5（撕裂），它们不依赖重构。
5. 基于分量对账的数据，写光照组合层 + GI / SSSR 重构设计（跨模块架构改动，按 AGENTS.md 需你批准）。

## 8. 复现

一条命令（含环境自检、渲染、打分、门禁），完整说明见 [诊断工具说明](../../../tools/diagnostics/README.md)：`node tools/diagnostics/parity.mjs`。分步命令：

```
# 光源单位标定（一次即可）
D:/blender/blender.exe -b --factory-startup --python tools/diagnostics/oracles/t1-cycles/calibrate.py -- --out .local/diagnostics/t1-calibration.json
# 三方对比（引擎 / EEVEE / Cycles），加 --reference 为 1024 spp 不降噪参考档
node tools/diagnostics/compare-renderers.mjs --case pg-lighting-parity
# FLIP / JOD + A/B 页（Python 用 .local/tools/toolchain-manifest.json 里的 pythonAudit 环境）
python tools/diagnostics/compare-metrics.py .local/diagnostics/compare-<时间> --scorecard docs/reports/2026-12-10-cycles-parity-baseline/scorecard.json
```

耗时（本机）：浏览器抓取 6 机位约 3 分钟；每个机位 Cycles 约 100 s、物理玻璃版约 100 s、EEVEE 约 6–15 s；指标约 1 分钟。
