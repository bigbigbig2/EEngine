---
id: master
state: current
verifies:
  files:
    - docs/ARCHITECTURE.md
    - docs/PRODUCT.md
    - docs/VALIDATION.md
    - docs/core-reset/plan.json
    - docs/core-reset/stage1-observation-2027-01-01.json
    - tools/core-reset.mjs
---

# EEngine · 当前生产、阶段与证据

**目标**：通用 WebGPU、现代实时 AAA 画质、极致有效吞吐；复杂真实场景的物理及动态品质接近独立原生参考。源码为事实，完整生产验证才是产品成果。

**2027-01-01 第一阶段：FIRST_STAGE_REVIEW_HANDOFF_WITH_PRODUCT_BLOCKERS。** 已完成本轮架构审查、确认缺陷的生产整改、工程治理和源绑定的实际产品观察；本地提交后停止，待用户独立复审。原 T/E/I 依赖和 C/P/X 合同不变；不宣称正式产品准出、全局品质等价或同品质净胜。状态入口为本页、[ARCHITECTURE](ARCHITECTURE.md)、[VALIDATION](VALIDATION.md) 和 [实际证据索引](core-reset/stage1-observation-2027-01-01.json)。

| 正式合同 | 状态 | 解释 |
|---|---|---|
| BASELINE | 历史 COMPLETE；B-C1 RED/UNCOVERED 保留 | 原冻结非新源码成绩 |
| GEOMETRY_VISIBILITY | 历史 COMPLETE | 仅原支持域、原收据 |
| TRANSPORT | ACTIVE；T-C/P/X 尚未准出 | 现役 WRF、探针、直接光、反射、玻璃需真实质量闭环 |
| EXECUTION_TEMPORAL | AWAITING_APPROVAL | T→E 依赖保留；本轮有动态观察，不是 E 准出 |
| INTEGRATION | AWAITING_APPROVAL | 真正完整产品与设备范围未经证明 |

## 真实现役链、整改与成本

- 统一几何/表面事实、直接光和 CSM/LocalVSM、WRF（三体素级联）+ ScreenProbeGi、HybridReflectionsRuntime、SolidGlassRefractionPass、NativeTaaRuntime。旧 SRC-GI/SHaRC、多波次 SecondaryTransport、GiSurfaceCache 不再主导普通路径。[旧联合迁移](core-reset/transport-replan-v2.md)、[v1.3](EEngine_Core_Architecture_Redesign_v1.3_zh-CN.md) 均为历史，不作现役实现。
- 初始源 a79ad470a。dbefff75c 修 WRF 活跃面、全灯支持、有限查询、跨轮传播；6b1d3bb73 退役无消费者 Alpha/noise/caustic 候选工作；7d0169209 更新现役文档、原件绑定及历史 oracle 分类；a559565ea 改为旧新扫掠的局部级联刷新；e98b2a45e 区分未配对诊断；2e178a4f9 撤假光学资格及无消费者 SDF 区域流。生产源码共 13 文件、+395/-623 行；不是删行指标或性能证据。
- 当前具名 CPU 24/24、typecheck、实际测试构建和文档检查通过；218 个 oracle 仍列现役，60 个缺失/已退役依赖的脚本归历史，不删除或重新判定旧原件，也不宣称其余全过。保留实测 GPU 活跃面、灯能量、长距离几何及区域清除验证。

## 普通 GPU 帧时间（GTX 1650 Ti；原生网格，无缩放冒充性能）

| 场景 | 初始静态/动态 P50 ms | 区域候选静态/动态 P50 ms | 候选动态 P95 ms |
|---|---:|---:|---:|
| 中庭 1920×1080 | 13.46 / 13.67 | 16.95 / 19.16 | 19.83 |
| Classroom 1920×1080 | 22.68 / 23.50 | 21.49 / 23.29 | 24.03 |
| Barcelona 1280×720 | 15.15 / 16.03 | 14.56 / 15.28 | 18.38 |
| Lone Monk 1440×1080 | 11.86 / 13.00 | 12.05 / 12.86 | 15.67 |

各四场176帧。a559 后的 2e178a4f9 最新只复测中庭44帧：静态18.83，动态19.40/P95 19.93，warm reset P50 17.41ms；VSM/曝光保留，不是冷 F0。实际恢复必要动态几何支持增加成本；对完整级联修正的中庭动态25.44ms，局部区域减少到19.16ms、几何刷新8.21→2.24ms（最后真命令822列而非32768列）。这不是初始缺陷版本的同品质净胜。12.4ms 未达成，GPU command 不等于整机 FPS。

中庭最新首完整材质帧约21.0s（导航时钟），首完整光学帧 unknown/null；真实光学回执 complete=false。239 PSO完成，136仅在本观察窗口未使用；编译活动24.34s。没有 GPU PMU 占用率/带宽计数，不做虚构归因。

## 真正画质（独立源 A、当前 canonical B、当前现役 C）

| 场景 | A→B FLIP / JOD | B→C FLIP / JOD | A→C FLIP / JOD | C/B 平均线性亮度 |
|---|---:|---:|---:|---:|
| Classroom | .261 / 6.34 | .379 / 5.67 | .367 / 5.83 | 1.42× |
| Barcelona | .156 / 7.01 | .248 / 5.88 | .280 / 5.70 | 1.09× |
| Lone Monk | .172 / 7.55 | .755 / 3.95 | .756 / 3.83 | 4.81× |

三旗舰都用实际源的固定相机、源与 canonical 两独立 seed（各128 spp、8跳）、同身份且严格生产 C 帧（2e178a4f9）、固定曝光；FLIP/JOD 均成功测量不等于通过。参考稀有亮事件噪声很大（A/B 双 seed 相对亮度 RMSE 23–549%），仅支持诚实的观察、重大错差和问题归因，不能正式声明质量等价。A→B 是源转换差异，B→C 是引擎差异，二者都必须解决。

独立中性靶场（512 spp）生产复合线性亮度/真值比：T1 1.003、T4 1.150、T5 .964、T6 1.052，RGB RMSE分别 .025/.451/.027/.121。镜面形状及玻璃边/阴影失真明确；未配对诊断分项不是同一生产帧，不作为物理计能闭合。58个动态事件快照中 Classroom 原生运动显示 RMSE .040、.67重建 .052；正常运动亮错像素18.09%、急转 F+8暗错16.89%。动态对照为同引擎稳定原生，不替代 Cycles。

## 复审后优先方向

WRF 粗几何/材质/辐射不可证明完整真实表面、Alpha、透明、镜面及方向支持；未命中不等于逃逸天空，场内表面竞争写不等于唯一物理事实。玻璃不具真实退出界面，聚焦焦散无生产者；Fog 的旧 SDF 兼容分支无现役 GI 耦合，不能冒称完整介质。优先从真实源/表面/方向信息和明确的未知状态重建普通共享求解支持；高频和不确定域采用必要精确余项，证明同质量成本后整体退役无价值旧路径。具体文件与职责见 [ARCHITECTURE §6](ARCHITECTURE.md#6-重构依据已证价值与必须反证的假设)。本阶段不进入该算法施工。

## 原始证据

[实际证据索引](core-reset/stage1-observation-2027-01-01.json) 逐项记录源身份、样本、原始路径与 SHA-256，普通、诊断、独立参考分离。本机 `.local/validation/truth-lab/` 内的原始 JSON、线性帧、A/B/C 三联图、动态图及失败原件均保留；原 [issues](core-reset/issues.json)、[prior evidence](core-reset/prior-evidence.json)、[历史归档](history/core-reset-2026-12-25/README.md) 未改判、未覆盖。当前不继续测试/施工，等待独立复审。
