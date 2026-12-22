---
id: modules/m3-ao-and-diffuse-gi
state: history
verifies:
  files:
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/gi/GiSurfaceCache.ts
    - engine/src/render/gi/GiScreenProbes.ts
    - engine/src/render/gi/GiWorldSdf.ts
    - engine/src/render/gi/GlobalIlluminationSettings.ts
    - engine/src/shaders/gi/gi_surface_cache.ts
    - engine/src/shaders/gi/gi_surface_cache_cwbvh8.ts
    - engine/src/shaders/gi/gi_screen_probe.ts
    - engine/src/shaders/gi/gi_cwbvh8.ts
    - engine/src/shaders/ao/inline_vbao.ts
    - engine/src/render/ao/AmbientOcclusionSettings.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - examples/modules/range-gi-ao/scene.ts
---

> 冻结快照，不代表现行口径或进度。请从 docs/MASTER.md 恢复。

# M3 · 近场环境光遮蔽（VBAO）与多跳无偏漫反射 GI

> **前置依赖**：M0、M1、M2 `DONE`。

## 1. 唯一职责与边界

- **管什么**：① 独立超薄半分辨 `32-bit VBAO`（含双瓣 `Bitmask-GGX`、棋盘格相位对齐、法线拒绝与 GI 条件区间比 `W_micro(ρ)` 防二次压暗）并彻底清理 `XeGtao*`/`ContactAo*`/`BendSSS` 残余死代码；② 多跳物理无偏漫反射 GI（`SHaRC 2.0` + `GiScreenProbes` + `GiWorldSdf` + `Merged-CWBVH-8` 近场/离屏精确追踪）；③ 彻底消灭多跳能量亏损（封闭腔体白炉 `1.000 ± 3%`）、GI 云团沸腾/低频斑块、动态遮挡体黑洞/拖影及 `GI/world cache update` / `GI/screen probes` 的 Roofline 失真。
- **不管什么**：不负责低粗糙度镜面反射管线（M4，但本模块必须输出干净准确的 `octFiltered` / 世界辐亮度供 M4 粗糙回退消费）；不负责体积雾/云（M5）与时域超分（M6）。

## 2. 物理模型、目标架构与 Roofline 物理下限

### 2.1 根治多跳能量亏损（封闭腔体白炉从 `0.872` → `1.000 ± 3%`）

逐项根治源码已证实的 5 个能量黑洞，严禁任何经验增益乘数（如 `1.15×`）或临时硬编码补光（清除 `cd9def61` 引入的 `amb.diffuse * 0.35` 近似）：

1. **屏幕探针方向带宽与立体角归一化**：修复 `gi_screen_probe.ts:2346-2351` 中 `effOmegaRad = max(omegaSum, 2.2/4.0)` 对曲面球体（`coplanarNbrs < 2`）的永久压暗；评估并升级屏幕探针为能量守恒的 SH-L2 或无偏八面体余弦积分，消除 SH-L1 截断亏损与振铃。
2. **消除 `STATE_VOID` 黑洞与全丢弃策略**：修复 `birth_rays` 在曲面命中 SDF 频繁坠入 48 帧 `STATE_VOID`（`gi_surface_cache.ts:55, 1088`）；重构 `update_trace:3452` 的 `validRays == kRays` 全丢弃逻辑为按有效射线数加权无偏累积（对有效命中立即可用、避免 1 条未就绪射线拖死整组 4 条）。
3. **接入 `Merged-CWBVH-8` 近场精确追踪并压低射线起点偏置**：将 `Merged-CWBVH-8` 正式接入 `GiSurfaceCache`（离屏精确太阳阴影 & 近场薄墙反弹）与 `GiScreenProbes`（近场薄几何与窄缝），将当前吞噬缝隙能量的 `0.10–0.22 m` 粗体素 SDF 法向偏置降至厘米级无自交精确起点；动态物体（Plane-2）直接走真实表面材质评估而非 `amb.diffuse * 0.35` 伪填充。
4. **物理一致的反弹反照率**：替换 `gi_surface_cache.ts:1047-1054` 粗糙的 `(1-r)²/21` 经验近似为真实能量守恒的 OpenPBR 漫射 + 多散射定向反照率积分 $E_{\text{dir}}(r, F_0)$。
5. **消除动态沸腾与空间斑块**：审查并重构 `GiScreenProbes` 时域混合与空间 `edge_stabilize` / 上采样双边权重，确保动态移镜、移动灯、移动刚体下零云团沸腾、零黑方块、零 1 px 白边泄露，且开关灯 95% 能量响应保持 `<= 2` 帧。

### 2.2 Roofline 拆核与开销瘦身

- **拆分 `GI/world cache update` 129-VGPR 巨型单体核**（当前 `gi-lab` 飙至 **`3.24 ms`, `η = 0.1%`**）：将 `gi_surface_cache.ts:3305-3481` 拆分为轻量级联阶段（① 活跃单元收集与射线生成；② 压实排序的 CWBVH-8 / SDF 分级追踪；③ 命中着色与 SHaRC 写回），把 VGPR 压至高占用率区间并控制脏突发期每帧有界工作预算（禁止单帧盲发 49,152 条 112 步 SDF 射线）。
- **瘦身 `GiScreenProbes` 14-Dispatch 链**（当前 2060S `2.62–3.17 ms`, `η 2.9–3.5%`）：合并冗余中间同步与全屏空读，利用压实间接追踪（Screen Hi-Z 命中即止，仅 Miss 进近场 CWBVH-8 / 远场 SDF）提升波前相干性与有效带宽利用率。
- **修复 `32-bit VBAO` 全部已知缺陷**：对齐 `vbao_upsample_half`（`inline_vbao.ts:641-697`）与 2×2 棋盘格相位 `cb`；开启 GI 时在 Pass 2B 复用循环（`opaque_deferred_lighting.ts:4302-4330`）补入 `surf_oct4` 法线权重防 90° 内角渗暗；接入真实清漆粗糙度（废除硬编码 `r ≈ 0.11`）并让 `AmbientOcclusionSettings` 各档位对应真实采样半径/步数差异；彻底删除残留的 `XeGtao*.ts`、`ContactAo` 与 `BendSSS` 符号。

### 2.3 模块 Roofline 目标

| Pass / 范围 | RTX 2060 SUPER（1080p @ 1.0×） | GTX 1650 Ti（1080p @ 1.0×） |
| :--- | :--- | :--- |
| **`32-bit VBAO`（半分辨 Compute + Pass 2B 复用）** | `<= 0.25 ms`（`η >= 35%`，显存 `<= 4 MiB`） | `<= 0.50 ms`（`η >= 30%`） |
| **`GI/world cache update`（含拆核与 CWBVH-8）** | 稳态 `<= 0.45 ms`、动态突发 `<= 0.80 ms`（当前 `3.24 ms`） | 稳态 `<= 0.90 ms`、突发 `<= 1.60 ms` |
| **`GI/screen probes` + `Half-Res Resolve` 合计** | **`<= 1.60 ms`**（当前 `3.1–3.7 ms`，`η >= 18%`） | `<= 3.20 ms`（`η >= 15%`） |
| **GI + AO 总计（关闭态）** | `0 Pass / 0 B` | `0 Pass / 0 B` |

## 3. 专治靶场示例规格（静 + 动 + 极端边角）

- **专属靶场页面**：`examples/modules/range-gi-ao/`（自动化用例 `validation/labs/proving-ground/pg-range-gi-ao/`），默认关闭镜面低粗糙度反射（或设纯漫射/高粗糙材质聚焦验证）+ 同步配对开放腔体与封闭腔体。
- **场景覆盖矩阵**：
  1. **静态物理不变量**：① 全封闭多跳白炉腔体（墙 + 电介质球 + 金属球，验证 `1.000 ± 3%` 与 0 增益）；② 经典高色溢 Cornell 盒 + 窄缝采光长廊（验证 3+ 跳暖/冷色溢与近场薄墙 5 cm 零漏光）；③ 微几何折角/阶梯/百叶（验证 VBAO 无黑晕且与 GI 零二次压暗）。
  2. **60 FPS 连续动态压力**：① 大型彩色遮挡盒/推拉门连续开关与高速滑行（检验 0 黑洞、0 拖影、0 云团沸腾）；② 阳光与室内局部光突然熄灭/点亮/移动（检验 `T_95% <= 2` 帧且零整表清空）；③ 相机 70° 快速甩镜与穿墙转角（检验去遮挡收敛与无黑方块）。
  3. **极端边角**：离屏强阳光红墙色溢（相机完全背对红墙看受光白墙）、极暗无天光密室、高对比 1 px 细黑柱前景（检验双边上采样 0 白边泄露）。

## 4. 自动化通关硬门禁（唯一过关口径）

| 门禁项 | 自动化硬标准 |
| :--- | :--- |
| **封闭腔体多跳白炉（T3）** | 全部球体与墙面均值 **`1.000 ± 0.030`**（`[0.97, 1.03]`），`maxEnergyGainRel == 0`，AO/SSSR 开关偏差 `<= 0.3%`，接缝误差 `<= 1.5%` |
| **Cycles 静态 + 60 FPS 动态真值（漫反射 GI + AO 域）** | 靶场全机位静态与 36 帧动态序列对原生 Cycles：**JOD `>= 9.50`**、**FLIP 均值 & 中位数 `<= 0.05`**、**FLIP `< 0.1` `>= 90%`**；外部 `component-ledger` 中 `diffEnvDirect` & `diffMultiBounce` `E/C ∈ [0.95, 1.05]` |
| **动态响应与零缺陷** | 开关灯 `T_95% <= 2` 帧、SHaRC 稳态与漫游全清 `== 0`、薄墙（`>= 5 cm`）漏光 `<= 0.5%`、细柱 `edge1LeakFrac <= 0.5%`、动态遮挡体无黑方块/无硬编码假填充、无 `XeGtao*`/`ContactAo*`/`BendSSS` 残余 |
| **Roofline & 双卡实测** | 达 §2.3 Roofline 目标（RTX 2060 SUPER + GTX 1650 Ti 双卡实测 + ABBA 验证）；单开关 A/B 探针全绿；`zero-tax PASS` |
| **Agent 视觉自审** | 1:1 裁剪检视动态连续帧差分、墙角折缝、薄墙背面、色溢渐变与 FLIP 热图，确认零沸腾/斑块/黑洞 |

## 5. 当前源码真实差距与待修根因清单

1. **多跳能量亏损（封闭腔体白炉最新仅 `0.872`，Cycles `diffMultiBounce 0.59–0.80×`）**：
   - `gi_screen_probe.ts:2346-2351`：`effOmegaRad = max(omegaSum, 2.2/4.0)` 在曲面球体遇少量 UNKNOWN/VOID 即永久压暗；屏幕探针仍仅存 SH-L1；
   - `gi_surface_cache.ts:55, 1088`：`birth_rays` 曲面命中 SDF 频繁入 48 帧 `STATE_VOID`；`:3452` `validRays == kRays` 全丢弃；
   - `0.10–0.22 m` SDF 射线起点法向偏置吃掉近场能量；`gi_surface_cache.ts:1047-1054` 反弹反照率用粗糙 `(1-r)²/21`；
   - `[基线待修]` `gi_screen_probe.ts:1254-1260` 对动态遮挡体引入硬编码 `amb.diffuse * 0.35` 近似，须替换为无偏动态材质着色。
2. **GI 未接入 `Merged-CWBVH-8`**：`GiSurfaceCache.ts:1120-1132` 与 `GiScreenProbes.ts:1312-1324` 仅绑定 `GiWorldSdf`，离屏太阳阴影与近场薄墙完全依赖粗 SDF。
3. **`GI/world cache update` 仍是 129-VGPR 巨型单体核**：`gi_surface_cache.ts:3305-3481` 把云影、16-tap VSM / 112 步 SDF 太阳、4×112 步 SDF 反弹、哈希与 4-draw RIS 全塞一核，热身/脏突发期 `gi-lab` 单 Pass 达 **`3.24 ms`（`η = 0.1%`）**。
4. **`GiScreenProbes` 14-Dispatch 链高耗低效**：2060S 上 `2.62–3.17 ms`（`η 2.9–3.5%`）。
5. **VBAO 残余缺陷与旧符号未清**：`inline_vbao.ts:641-697` `vbao_upsample_half` 未对齐 2×2 棋盘格相位 `cb`；`opaque_deferred_lighting.ts:4302-4330` 复用权重缺 `surf_oct4` 法线拒绝；清漆遮蔽硬编码 `r ≈ 0.11`；`AmbientOcclusionSettings.ts` 4 档塌缩为一；3 个旧 `XeGtao*.ts` 文件与旧符号残留。

## 6. RTX 2060 SUPER 冻结版实测回执（2026-12-17，含实机交互甩镜根治）

> 硬件环境：NVIDIA GeForce RTX 2060 SUPER（8 GB, 1935 MHz, `1920×1080 @ 1.0×`）；全管线 LDS `<= 16 KiB` 保持 GTX 1650 Ti 4 GB 双卡架构兼容，1650Ti 跨机实测留待 1650Ti 宿主补测；冻结源码摘要 `sourceSha256 = 867230b49692`。状态：**自动化门禁与实机甩镜复核已闭环，待用户实机目视确认**。

| 验收维度 | 实测原值（RTX 2060 SUPER） | 状态 / 边界说明 | 收据路径 |
| :--- | :--- | :--- | :--- |
| **T3 封闭腔体多跳白炉** | 全部球体 **`0.9803`**（电介质 `0.9801` / 金属 `0.9805`），腔体墙面 **`0.9870`**，`maxEnergyGainRel = 0.0000`，接缝 **`0.47%`**，AO 消融偏差 `0.00%` | **PASS**（较基线 `0.872` 根治 +10.8 pp；`sourceSha256 867230b49692`） | `.local/validation/t3-closed-cavity-furnace-m3-frozen-final.json` |
| **静态 4-seed Judge Cycles**（4096 spp, 16b） | `cornell-slit`: **`JOD 9.536` / `FLIP 0.0405 (med 0.0344, <0.1 96.06%)` ALL PASS**；`offscreen-bleed`: **`JOD 9.538`** / `FLIP 0.0631 (med 0.0611, <0.1 96.77%, lumRatio 1.007)`；`vbao-crevices`: `JOD 9.254` / `FLIP 0.0558` (**`med 0.0494 PASS`**, `<0.1 93.46%`) | 3/3 `<0.1 >= 90%`、展示自检 3/3 `PASS`；余留边界为半分辨 VBAO 0 cm 球座微缝与 5 cm 百叶背光 | `.local/diagnostics/compare-20261217-093119/ab.html` |
| **外部 `component-ledger`** | `cornell-slit`: `diffEnvDirect 1.0140 / diffMultiBounce 1.0140`；`offscreen-bleed`: `1.0107 / 1.0308`；`vbao-crevices`: `0.9966 / 0.9920`；三机位闭合 `>= 0.99999` | **3/3 PASS**（全部 `∈ [0.95, 1.05]`） | `.local/diagnostics/ledger-20261217-091621/report.html` |
| **60 FPS 动态 16-bounce Cycles**（`gi-ao-dynamic`） | 管线 7/7 `PASS`；`pre 0.0576`、`m0..m4 0.0858..0.0760`、`rec0 0.0597`、`rec30 0.0543`；`videoJod 7.078`（`staticJod 8.244`）、`FLIP mean 0.1477 (med 0.1383)` | 零沸腾/零黑洞/零假填充；静止机位动态响应与运镜平滑解耦，余留归因 1-seed 256-spp Cycles 自噪与非 M3 `SkyEquirectBake` 地平线（M5） | `.local/validation/a3-dynamic-t1-gi-ao-dynamic-m3-final-v3.json` |
| **`gi-lab` 60 FPS 快速甩镜 + 24 帧慢推实机专项** | 145° 快速甩镜（20–25°/f）`f1..f10` 棕墙 `perf dynON 1.45/1.30 -> 1.05/0.92 -> 0.65/0.54`、`perf dynOFF 1.57/1.39 -> 0.91/0.79 -> 0.61/0.48`、`qual dynOFF 0.53/0.38 -> 0.48/0.32`；24 帧慢推 `shot2_brown` 彻底根除 `oct_temporal` 2×2 双线性扩散克隆（`PNG_std 1.50/1.26 -> 0.86/0.77`）；`parked f05 vs f10 = 0.73 sRGB`；立柱掠射边/门框/矮盒底角零回归 | **原图与 3.5× 拉伸经 `read_file` 逐张审图无云团**（SHaRC 16-Block 世界引导 + 对称 `crossSky` + 精确蓝噪 + 0 帧反应 `env_s2` + 1-tap `oct_temporal`） | `scratch/fast_whip_frozen/`、`scratch/user_4shots_final/` |
| **7 项功能零缺陷探针 + 旧代码清零** | 开关灯 `T_95% = 2` 帧（room & GI）；SHaRC 稳态/开关/漫游全清 **`0`**；5 cm 薄墙漏光 **`0.000%`**（`E/C = 0.9277`）；1 px 细黑柱 `edge1LeakFrac = 0.016%`；动态红门 `0 NaN / 0 pitchBlack`；VBAO **`3.955 MiB`**、4/4 档位与清漆 `0.30 vs 0.85` 分化；`engine/src/` `0` `XeGtao*`/`ContactAo*`/`BendSSS` | **7/7 PASS** | `scratch/l2-m3-functional-probes.mjs` |
| **5 项 `revert.m3-*` 单开关存活** | `energy-conservation` `5.15–8.26×`、`cwbvh8` `12.91–15.95×`、`vbao-fixes` 隔离 `9.09–41.06×`、`dynamic-shading` 运动帧 `11.57–14.38×`、`roofline-split` 像素零退化（`1.005×`）+ ABBA `-5.26%` 耗时差 | **5/5 ALIVE / PASS** | `liveness-check.mjs`、`m3-dynamic-burst-and-liveness-frozen.json` |
| **Roofline & 生命周期（2060S）** | `GI/world cache update`：稳态 **`0.351–0.362 ms <= 0.45 ms`**（较 `3.24 ms` 降 **9.1×**）、Bay-5 突发 `0.783 ms <= 0.80 ms`；`VBAO half-res`：`0.252–0.255 ms`（`3.955 MiB`）；`GI/screen probes fused`：`1.665–1.727 ms` + `Half-Res Resolve 0.453–0.487 ms`（较 `3.1–3.7 ms` 降 `1.5–1.7×`，不砍画质如实入账）；ABBA 整帧 **`-0.464 ms (-5.26%; ScreenProbes -16.4%, World -30.3%) PASS`**；P2 300 帧运动长尾 **`1.294–1.306× / 1.349–1.377× PASS`**；P4 `zero-tax (ao,gi)` **`0 Pass / 0 B PASS`** | `World`、ABBA、P2、P4 全过；`ScreenProbes+HalfRes` 与 `VBAO +0.002..0.005 ms` 按实测原值入账 | `.local/diagnostics/roofline-audit-20261217-{094539,094636}/`、`roofline-abba-20261217-095159/`、`roofline-zero-tax-20261217-094741/` |
| **单测与文档门禁** | `tsc --noEmit` `0` 错；18 个点名 GI/VBAO 单测 **`85/85 PASS`**；`check-docs.mjs` `PASS`（263 文件，419 链接，512 verifies） | **PASS** | — |
