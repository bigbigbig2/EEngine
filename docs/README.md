---
id: docs/readme
state: current
verifies:
  files:
    - tools/check-docs.mjs
---

# EEngine 工程知识入口

从问题找 owner，不从历史版本号找实现。**现役行为以源码及直接消费者为准；设计不是上线证明，验证结果也不是产品承诺。**

## 1. 从哪里开始

| 如果你要…… | 打开 |
| --- | --- |
| 确认产品负载、能力档和长期约束 | [产品边界](PRODUCT.md) · [WebGPU 能力合同](WEBGPU.md) · [Native Shading 不变量](architecture/native-shading.md) |
| 追当前帧、资产或效果的执行路径 | [领域与 Owner 索引](domains/README.md) → 相关源码与直接消费者 |
| 继续模块或准备交接 | 下面的工作线，先看顶部状态与当前模块；设计与日志从工作线进入 |
| 找稳定 ABI、协议或上游出处 | [规范](specs/README.md) · [ADR](adr/README.md) · [来源账本](porting/README.md) |
| 选检查、定位失败、复现结果 | [验证入口](VALIDATION.md) · [性能基线](performance/README.md) |

## 2. 工作线

- [渲染诊断系统 v3](workstreams/render-diagnostics-v3.md) · [设计](design/eengine-render-diagnostics-v3-2026-12.md) · [日志](workstreams/render-diagnostics-v3-log.md)
- [森林与密集场景渲染管线系统性重构](workstreams/foliage-vg-vsm-refactor.md) · [设计](design/eengine-foliage-vg-vsm-refactor-2026-12.md) · [日志](workstreams/foliage-vg-vsm-refactor-log.md)
- [局部光源 VSM 与电影级后处理](workstreams/local-vsm-and-post-process.md) · [设计](design/eengine-local-vsm-and-post-process-2026-12.md) · [日志](workstreams/local-vsm-and-post-process-log.md)
- [动态天空、体积云雾与天气](workstreams/dynamic-sky-weather.md) · [设计](design/eengine-dynamic-sky-weather-2026-12.md) · [日志](workstreams/dynamic-sky-weather-log.md)
- [GI](workstreams/gi.md) · [屏幕 probe + 表面缓存设计](design/eengine-gi-surface-cache-2026-11.md) · [日志](workstreams/gi-log.md)
- [植被执行计划](workstreams/vegetation.md) · [通用实时植被系统设计](design/eengine-vegetation-system-2026-12.md) · [日志](workstreams/vegetation-log.md)
- [材质 PSO 冷编译](workstreams/pso-cold-compile.md) · [日志](workstreams/pso-cold-compile-log.md)
- [虚拟几何流送](workstreams/geometry-streaming-convergence.md) · [设计](design/eengine-geometry-streaming-convergence-2026-11.md)
- [View Geometry 遍历容量](workstreams/view-geometry-capacity.md)
- [簇 LOD 远景覆盖保持](workstreams/geometry-lod-coverage.md)

## 3. 历史与参考

[历史架构摘要](architecture/history-summary.md)是退休路线入口；旧设计和验证记录按需从 `docs/history/` 或 Git 查，不作为开工清单。效果设计从对应 [domain](domains/README.md) 进入。

## 4. 文档规则

| 信息 | 唯一维护处 |
| --- | --- |
| 产品目标、能力、不变量和稳定跨模块契约 | `PRODUCT.md`、`WEBGPU.md`、`architecture/` 与 `specs/`；跨模块决策留 `adr/`，来源留 `porting/` |
| 现役 owner、生产/消费路径与已知缺口 | `domains/`；精确布局、默认值和可执行行为仍以源码为准 |
| 目标结构、取舍和下一模块实现边界 | `design/`；不写日期化进度，不复制现役全链，不把未来方案当事实 |
| 本轮改什么、验收什么、推进到哪 | 对应 `workstreams/` 的主页；顶部状态、当前模块卡与证据链接。日志只追加，不另起长期交接表 |
| 如何验证与怎样解读证据 | `VALIDATION.md`；测试入口与断言以 runner、manifest 和测试代码为准 |
| 实测结果 | `performance/` 对应主题页；原始数据放 `.local/`，链接到测量证据，不把报告复制到设计或日志 |

- 普通修复只更新被改变的事实；不为单次讨论新建文档。模块完成更新状态与日志，设计变化改原节。工作线结束后留有用结论，原记录进 `history/`；不为统一格式批量改历史。
- `docs/` 声明 `state: current | history`。`verifies.files` / `verifies.symbols` 只引用真实存在的关键证据，允许省略；新文档优先用映射形式，旧的平铺文件列表仍可读。
- `npm run check:docs` 只验证状态、相对路径和证据引用。不猜正文的版本或语义，不校验标题锚点，也不把符号文本命中当成定义。精确版本由源码、产物收据和对应合同验证；引用不要写易漂移的章节号。
