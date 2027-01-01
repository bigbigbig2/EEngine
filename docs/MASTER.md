---
id: master
state: current
verifies:
  files:
    - docs/ARCHITECTURE.md
    - docs/PRODUCT.md
    - docs/VALIDATION.md
    - docs/core-reset/plan.json
    - tools/core-reset.mjs
---

# EEngine · 当前生产、阶段与证据

**目标**：通用 WebGPU、现代实时 AAA 画质、极致有效吞吐；复杂真实场景的物理及动态品质接近独立原生参考。源码为事实，完整生产验证才是产品成果。

**当前工作：2027-01-01 第一阶段（核心架构清算、工程治理、真实产品基线重建）**。本阶段完成后本地提交并停止，待独立复审。原 T/E/I 正式产品依赖与 C/P/X 合同不变；本阶段不能自动签发产品。唯一真实执行与状态入口为本页、[ARCHITECTURE](ARCHITECTURE.md)、[VALIDATION](VALIDATION.md)、[机器计划](core-reset/plan.json)。

| 正式合同 | 状态 | 解释 |
|---|---|---|
| BASELINE | 历史 COMPLETE；B-C1 RED/UNCOVERED 保留 | 原冻结非新源码成绩 |
| GEOMETRY_VISIBILITY | 历史 COMPLETE | 仅原支持域、原收据 |
| TRANSPORT | ACTIVE；T-C/P/X 尚未准出 | 现役 WRF、屏幕探针、直接光、反射、玻璃需真实质量闭环 |
| EXECUTION_TEMPORAL | AWAITING_APPROVAL | 原 T→E 依赖保留 |
| INTEGRATION | AWAITING_APPROVAL | 真正完整产品与设备范围未经证明 |

## 真实现役链与产品缺口

- 原 SRC-GI/SHaRC、多波次 SecondaryTransport、GiSurfaceCache 等设计已被替代；[旧联合迁移](core-reset/transport-replan-v2.md) 和 [v1.3](EEngine_Core_Architecture_Redesign_v1.3_zh-CN.md) 归历史。实际采用统一几何/表面事实、直接光和 CSM / LocalVSM、WRF（三体素级联）+ ScreenProbeGi、HybridReflectionsRuntime、SolidGlassRefractionPass 与 NativeTaaRuntime。统一数据不等于全部光学贡献已经统一或正确。
- WRF 为粗几何近似，无法证明任意薄遮挡、纹理 Alpha、透明/透射几何、方向材质、离屏高频反射与超出级联域的输运完整。现役缺聚焦焦散。必须用独立原生参考与生产实际输出证明，而非主观截图或旧 C 门。
- 第一阶段实际整改与当前证据将于最终集中验证后结算；初始源 a79ad470a，原工作树干净。已建立当前基线；普通帧与诊断采集独立，不将 warm reset 当真实 F0。

## 历史原件

原 [issues](core-reset/issues.json)、[prior evidence](core-reset/prior-evidence.json)、全部本机原始收据和 [历史归档](history/core-reset-2026-12-25/README.md) 不改判、不覆盖。计划和源路径反映当前 owner，不重签冻结证据。旧数百 ms 性能不作当前数值；正式产品必须依据同一当前源、独立物理参考与真实同品质净成本。
