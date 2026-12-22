---
id: modules/m7-full-stack-dual-gpu
state: history
verifies:
  files:
    - docs/MASTER.md
    - docs/performance/README.md
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/video-parity.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - validation/labs/architecture-reconstruction/run.mjs
---

> 冻结快照，不代表现行口径或进度。请从 docs/MASTER.md 恢复。

# M7 · 全栈总装、复杂实景与双卡终局验收

> **前置依赖**：**M0–M6 全部 `DONE`**。任何前置模块未清零，严禁进入 M7 掩盖单项欠账。

## 1. 唯一职责与边界

- **管什么**：① 在全功能开启（VG + VT + OpenPBR + VSM/SunShadow + MegaLightsV2 + VBAO + GI + HybridReflections + USGRF 大气云雾天气 + 实心玻璃焦散 + 统一 TAA/TSR + R5 透明）状态下完成复杂实景端到端联调与跨模块干扰清零；② **双卡硬核收官**：在 **RTX 2060 SUPER（8 GB）** 与 **GTX 1650 Ti（4 GB）** 两张基准卡上补齐完整五维账本（P1 Roofline、P2 300 帧动态与流送长尾、P3 Bistro 冷 PSO 与 2.07M 密林收敛、P4 10 分钟 4 GB VRAM 浸泡与全特性零税、P5 静+动 Cycles 终审）；③ 将正式终局证据写入 `docs/performance/README.md` 与 `docs/reports/`。
- **不管什么**：不承担本应在 M1–M6 内部修完的单项根因开发；若联调发现跨模块退化，必须定位归属到对应模块源码根治并反哺该模块靶场回归用例。

## 2. 全栈架构协同与双卡 Roofline 物理目标

### 2.1 跨模块联调关键协同点

- **零相互压暗 / 零二次叠加验证**：全栈开启 `VBAO + GI + HybridReflections + USGRF Fog + SolidGlass + TSR` 下，五主项物理分项闭合误差 `<= 0.1%`，无 AO×GI 双压暗、无玻璃二次叠雾、无反射/GI 能量重复计算、无 TSR 放大上游噪点。
- **真实诚实的全栈 Roofline 预期**：基于 M0 `K-CAL0` 实测有效带宽与 M1–M6 分项 Roofline 下限累加，以**实测硬件极限效率 $\eta$** 为唯一衡量尺（彻底废除早年 V2 不切实际的 `4.85 / 3.15 ms` 虚幻承诺，也绝不拿“低于 16.67 ms 就行”当借口——任何 `η` 偏离合理物理下限的整帧聚合瓶颈均须解释或消除）。

### 2.2 双卡全栈终局目标

| 维度 | RTX 2060 SUPER（8 GB，1080p） | GTX 1650 Ti（4 GB，1080p） |
| :--- | :--- | :--- |
| **P1 · 全栈稳态 Roofline** | 全栈 `unmodeledScopeCount = 0`；重点 Pass 全部达 M1–M6 分项 Roofline 效率；整帧无未解释瓶颈；`0.67× TSR` 较 `1.0×` 净省 `>= 30%` | 同口径全栈完整串行采集，`η` 达标，无降级黑盒 |
| **P2 · 动态/流送/失效长尾** | 300 帧连续甩镜 + 动灯 + 动刚体 + VG/VSM 失效：`P99/P50 <= 1.50`、`Max/P50 <= 2.00`、`historyStormCount = 0` | `P99/P50 <= 1.65`、`Max/P50 <= 2.20`、`historyStormCount = 0` |
| **P3 · 冷启动与大场景收敛** | **Bistro Fresh-Profile 冷 PSO 编译窗 `<= 4.0 s`**；2.07M 密林流送正常达 `view-settled`（`?rangeCache=opfs` 正常，无 5.42 s 单帧卡死） | Bistro 冷 PSO `<= 7.0 s`；2.07M 密林 4 GB 档位正常收敛无 OOM |
| **P4 · 显存工作集与零税** | 10 分钟连续漫游浸泡零泄露（`vram-soak PASS`）；全栈精确 VRAM 记账（0 未归属裸分配）；全特性 `zero-tax 0 Pass / 0 B` | 10 分钟 4 GB 漫游浸泡严格 `<= 3.5 GiB` 稳态驻留、`GpuVramGovernor` 压测零 OOM、`zero-tax 0 Pass / 0 B` |
| **P5 · 静 + 动 Cycles 真值** | 全部实景机位（静态）+ 60 FPS 综合动态序列：**JOD `>= 9.50`**、**FLIP 均值 & 中位数 `<= 0.05`**、**FLIP `< 0.1` `>= 90%`**、**14 项物理现象自动化子检测全绿** | 交叉复核核心机位与 2060S 光学一致（排除硬件精度差异 `<= 0.005 FLIP`） |

## 3. 全栈验收场景矩阵与专属总装靶场

- **专属全栈总装靶场**：`examples/modules/range-full-stack/`（综合融合 M1–M6 全部物理元素的一镜全测场景，保留交互检视供用户随时体验）。
- **五大真实复杂综合场景**：
  1. **`pg-lighting-parity`（6 机位全材质+室内外光追对标）**：检验 6/6 机位从当前 `JOD 8.295 / FLIP 0.1350 / <0.1 44.6%` 跃升至全绿硬门槛。
  2. **Sponza（经典复杂拱廊多跳色溢 + 细柱 + 动态灯/太阳）**：检验室内多跳色溢、薄柱接触阴影、动态 60 FPS 漫游与 `G-SR1`。
  3. **Bistro（60+ 混合 VT/常驻材质 + 复杂街景 + 玻璃 + 夜间局光）**：检验 Fresh-Profile 冷 PSO `<= 4.0 s`、`Uber-VT` 全覆盖、`MegaLightsV2` 真实多灯夜景与漫游长尾。
  4. **2.07M Dense Forest（高密松针林 + 风动 + 200 m 远景）**：检验 `SW-OMM` 生产命中、G2 远景覆盖保持 `0.95–1.05×`、流送收敛与 `VSM 2.0` 零尖刺。
  5. **Winter Storm / Weather Showcase（动态云 + 暴雨暴雪 + 闪电 + 空间水洼/积雪 + 雾中玻璃）**：检验全天候动态无缝衔接、0 鬼影与 `0 Pass / 0 B` 关态。

## 4. 自动化通关硬门禁（唯一过关口径）

| 门禁项 | 自动化硬标准 |
| :--- | :--- |
| **Cycles 静 + 动全场景终审** | `pg-lighting-parity`（6/6 机位）+ `range-full-stack`（静态 + 60 FPS 综合动态序列）：**逐机位 JOD `>= 9.50`、FLIP 均值 & 中位数 `<= 0.05`、FLIP `< 0.1` `>= 90%`**；T3 单跳 + 封闭腔体多跳白炉 `1.000 ± 3%`；五主项同帧闭合 `<= 0.1%`、`component-ledger` 全分项 `E/C ∈ [0.95, 1.05]` |
| **双卡五维账本全绿（2060S + 1650Ti）** | 两张卡均落盘完整 `P1 / P2 / P3 / P4 / P5` 自动化收据（无单卡盲区、无过时历史数据凑数）；`G-SR1 ΔvideoJod <= 0.15` 且省时 `>= 30%`；4 GB 10 分钟 `vram-soak PASS`；全特性 `zero-tax PASS` |
| **跨模块零回归** | M0–M6 全部专属靶场回归套件全绿；零 WebGPU 验证错误、零 `NaN/Inf/负值`、零未归属 GPU 资源泄露 |
| **Agent 终局视觉全检** | 逐场景审阅 1:1 关键细节图、FLIP 热图、动态连续帧与双卡一致性差分，生成最终落盘报告至 `docs/reports/<日期>-full-stack-parity/` |

## 5. 当前全栈真实差距汇总（基线快照 `cd9def61`）

1. **画质总缺口**：`pg-lighting-parity` 6 机位 Cycles 均值仅 **`JOD 8.295`（0/6 达 `9.5`）**、**`FLIP 0.1350`（超限 2.7×）**、**`<0.1` 仅 `44.6%`**；封闭腔体多跳白炉 **`0.872`**；60 FPS 动态视频 `live/Cycles = 6.994 (1.0×) / 6.828 (0.67×)`；`G-SR1 ΔvideoJod = +0.684` FAIL。
2. **性能与 Roofline 总缺口**：RTX 2060 SUPER `pg-lighting-parity @ 1.0×` 实测 `17.82–18.29 ms`（`η = 11.9–12.3%`），`gi-lab` `16.46 ms`（`η = 9.4%`），且 Bistro 冷 PSO 停留在 `20.15 s` 未复测、VRAM 总账滞后 5 卡。
3. **4 GB 双卡盲区**：GTX 1650 Ti 自 Card C/D 后连续 10+ 卡零实测（帧时、VRAM 峰、冷启动、画质交叉全空缺）。
4. **大场景与流送挂起**：2.07M 密林流送收敛与 G2 远景 MASK 覆盖保持自 2026-11 暂停至今尚未闭环。
