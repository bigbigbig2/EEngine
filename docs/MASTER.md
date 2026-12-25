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

# EEngine Core Architecture Reset · 唯一现役进度

**目标**：通用 WebGPU、现代实时 AAA 画质、极致有效吞吐。源码优先；不以局部通过或历史成绩冒充整机达标。

当前阶段：`BASELINE`（第零阶段，工程与文档准备；尚无当前工作树的合法普通整帧基线）。

| 下一产品 | 状态 | 完整交付 |
|---|---|---|
| BASELINE | 治理准备完成；真实运行基线未采集 | 冻结事实、合同、受影响证据、实际正确基线与成本瓶颈 |
| GEOMETRY_VISIBILITY | 未开工 | 真实几何资格、变化驱动、精确光空间可见性 |
| TRANSPORT | 未开工 | 统一材质、光源、方向入射、反射、GI、介质真实合同 |
| EXECUTION_TEMPORAL | 未开工 | 实际需求执行、统一资源承诺、真实多信号时域与最终输出 |
| INTEGRATION | 未开工 | 实际同质量全栈、设备能力范围、整帧与生命周期目标 |

## 当前事实与授权

- 冻结源：`cbed51b0d` 加现场未提交源码，`.local/validation/core-reset-preparation-2026-12-25T15-57-52-897Z/snapshot.json`；保留我方待验候选及其他 owner 原差异。准备前 GPU 锁为空、暂存为空。
- 第一、第二大卡仅在原真实支持域及原合同准出；第三卡未准出。原白炉修复后墙 .9610、球 .9103，仍未达原物理容限；真实劣路线与所有原红不重签。
- 新授权为 Core Architecture Reset 工程准备、文档和治理代码；未开启下一渲染产品施工、全栈 GPU 验收或推送。
- 产品依赖、现役准出及冻结风险只维护机器索引 [plan](core-reset/plan.json)、[issues](core-reset/issues.json)、[prior evidence](core-reset/prior-evidence.json)。历史正文见 [归档](history/core-reset-2026-12-25/README.md)。

## 唯一下一步

下一次用户明确授权 BASELINE 阶段后，直接执行真实基线采集与源级必要正确性闭合；用动态中庭、源场景/真实阴影和显存等最小必要证据确定第一生产产品，不机械重跑旧 R。新基线须区分精确可消费与已声明未决，不使用错误快基线证明 P。

入口：`npm run core:status`、`npm run core:plan -- BASELINE`、`npm run core:check`（均只读、不运行 GPU）。
