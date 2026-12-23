---
id: master
state: current
verifies:
  files:
    - AGENTS.md
    - docs/README.md
    - docs/performance/README.md
    - docs/modules/README.md
    - tools/check-docs.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - docs/design/eengine-universal-rendering-2026-12-22.md
    - docs/design/eengine-universal-runbook.md
---

# EEngine 总控：只在此处推进进度

**R0 阶段与 R1.01–R1.09（记录真正首用 DAG、按实际消费编译、削掉遍历入口的无关展开、压缩 SHaRC 调用树、玻璃共用段积分入口、示例离线首屏包、交付可验证 OMM、远景覆盖与遮挡同源、减少到页重打包）已全部实测收口并独立提交，现推进至 R1.10（运行时提交归一，含 R1 阶段末 L2 复核）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R1.10](design/eengine-universal-runbook.md#r110) | READY | R1.09（含 R0、R1.01–R1.09） | `engine typecheck` 0 错；L0 6 项点名测试 37/37 PASS（`U:geometry-page-repack`、`C:geometry-page-layout`、`U:geometry-forwarded-indices`、`U:geometry-page-streaming-runtime`、`C:m3-virtual-geometry-culling`、`U:m8-roofline-tail`）；Node 300 页真实 Bistro + 291 页离线 provoking（`flags & 64`）全字段逐字节一致且串行 ABBA `draw` 分别降 `65.9% / 64.8%`（`112.32->38.30 ms`、`57.03->20.08 ms`）；真机 Chrome 160 + GTX 1650 Ti 冷 Range Lab 五腿串行 ABBA（同页序 300 页 Bistro / `5,330` 簇 / `5,723,994 B` 零线缆增量，`gpu-lock`）：`firstVisibleMs` **`457.00 -> 399.95 ms`（`-57.05 ms / -12.5%`，A/A 噪声 `23.1 ms`）**、`workerBusyMs` **`606.10 -> 448.15 ms`（`-157.95 ms / -26.1%`，噪声 `20.0 ms`）**、`stageAndPublishCpuMs` `29.75 -> 23.55 ms`（`-20.8%`，噪声 `1.8 ms`），GPU 计算着色器缓冲校验和 5 腿位级一致，`gpuErrors=0 / pageErrors=0 / failedRequests=0 / consoleErrors=0`（每腿 1 条 Windows `powerPreference` 告警） | 按 Runbook R1.10 & §11.2 核查 `OctahedralImpostorBaker.ts:uploadPrebaked`、`OctahedralImpostorAtlas.ts:growArrays`、`GpuRadiometryPass.ts:readDiagnostics` 与 `GPUCommandContext.ts`，将帧内 copy/扩容迁至独立 staging slice 与 coordinator 单次提交，以 `C:renderer-submission-count`、`U:frame-scratch-retirement` 及同帧扩容/延迟 fence/诊断开关真机 Lab 验收，随后执行 R1 阶段末集中 L2 复核并收口 R1 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权按计划收口 R0 并重做 R1.01 本地提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R1.09（减少到页重打包）已按 Runbook 与 §11.3 #6 完成实现、实测并收口**：
  - **核心实现（保持 256 KiB 紧凑线上格式与公开 ABI 零改动、零线缆字节增量，在转换阶段单遍直出 GPU 上传布局并消除已完成页重复重打包）**：
    1. **零分配验证与顶点格式缓存（`OegPackV7.ts`、`GeometryAbiV5.ts`、`GeometryProductResidentAttributes.ts`）**：`decodeOegPackV7Page` 校验循环去除逐组 `new DataView`/`decodeGroupHeaderV4`/`[...spread]` 及逐簇 `decodeMeshletHeaderV5` 对象分配，改为直接标量 `DataView` 校验；新增 `cachedVertexFormatV5` 按不可变格式表 `WeakMap` 懒缓存规范 `VertexFormatRecordV5`，避免每组重复分配 16 B 验证缓冲；`prepareProductResidentAttributes` 同步内联组头标量读取。
    2. **单遍融合到页转换与零分配直出 Provoking/背面锥（`ResidentClusterPage.ts`、`ProvokingMeshlet8Bit.ts`、`ResidentClusterAbi.ts`、`cooked-asset-worker.ts`）**：将 `prepareResidentClusterPage` 原 3 遍组/簇扫描（Pass 1 测长 + `clusterFirstTri` 扫描 + Pass 2 重打包）合并为单遍同步转换 `prepareResidentClusterPageSync`（异步包装保留 100% API 兼容），复用线程级 scratch 缓冲并精确 `.slice(0, totalRepackedBytes)` 交付可转移 `ArrayBuffer`；对齐 V5 流改用 `Uint32Array`/`Uint16Array`/`Int16Array` 直读写（保留宽位置奇数 `srcHighBase` 字节安全读取）；顶点循环内顺手写入复用 SoA scratch `CONE_POS_SCRATCH` 并为 `computeResidentClusterCone` 增加 `triangleByteOffset`，彻底删除每簇第二次 `decodeMeshletPositionsV5` + `residentSoAPositions` + `new DataView` + `n` 个临时数组分配；新增 `encodeProvokingMeshlet8BitDirect`（复用 128/256 槽位 scratch 直接写 4 B/tri + secondary + reorder 上传字，零堆分配）与 4-三角展开的 `packOfflineProvokingTrianglesU32`（紧凑 3 B/tri + 2-bit rotCodes 一次装入对齐 u32）。
    3. **上传路径去重复装配与主线程零临时拷贝（`VirtualGeometryResidency.ts`、`ResidentClusterHeap.ts`、`GeometryPageStreamingRuntime.ts` 仅 1 处独立 hunk、`CookedAssetPreparation.ts`）**：`VirtualGeometryResidency.preparePageForUpload` 对已驻留且未退役/已暂存的完成页跳过重复 `prepareResidentDrawPage`；`ResidentClusterHeap.allocate` 改用复用 scratch 视图就地 patch `raster/cold` 缓冲后再 `queue.writeBuffer`；`GeometryPageStreamingRuntime` 准入循环改用轻量 `publicationPayloadBytes(page)` 取代重复 `publicationHint`（避免每次多算一遍 `#computePageInfluence`）；`CookedAssetPreparation.evidence()` 汇总 Worker 实测 `geometryPhaseMs`。
  - **实测证据（GTX 1650 Ti + Node 300 页逐字节对照，不涉及画面像素变更）**：
    - **L0 类型与点名测试**：`npm --prefix engine run typecheck` 0 错；6 项点名测试 **37/37 PASS**（新增 `U:geometry-page-repack` 覆盖 `encodeProvokingMeshlet8BitDirect` 12 组拓扑、`packOfflineProvokingTrianglesU32` 14 组展开/尾部长度、宽位置奇数顶点 `srcHighBase` 对齐、离线/运行时 provoking 与背面锥位级一致、以及已完成驻留页跳过重复重打包正负控；`C:geometry-page-layout`、`U:geometry-forwarded-indices`、`U:geometry-page-streaming-runtime`、`C:m3-virtual-geometry-culling`、`U:m8-roofline-tail` 全绿）。
    - **300 页真实 Bistro + 291 页离线 Provoking 逐字节一致性与串行 ABBA（`.local/validation/R1.09/cpu-bitexact-abba.json`）**：所有 `repackedBytes`、`rasterRows`、`cullRows`、`coldRows`、`repackedGroupOffsets/Bytes`、`groupFirstCluster`、`groupBounds`、`refineEdges` 与 baseline `45ecf55ed` 严格 **0 字节差异**；Node 串行 ABBA 300 页真实 Bistro（`490,216` 三角 / `5,330` 簇）：`draw` **`112.32 -> 38.30 ms`（`-65.9%`，A/A 噪声 `2.67 ms`）**、`validate+attr+draw` **`133.62 -> 44.79 ms`（`-66.5%`，A/A 噪声 `1.83 ms`）**；291 页离线 provoking（`flags & 64`）：`draw` **`57.03 -> 20.08 ms`（`-64.8%`，A/A 噪声 `1.57 ms`）**。
    - **真机 Chrome 160 + GTX 1650 Ti 冷 Range Lab 五腿串行 ABBA（`.local/validation/R1.09/cold-range-abba.json`，`A0->A1->B1->B2->A2`，`Cache-Control: no-store`，4 真实 Dedicated Workers，同页序 300 页 Bistro / `5,330` 簇，GPU 串行加锁）**：
      - 传输：`encodedBytes = 5,723,994 B`（`wireDeltaBytes = 0 B`，每腿 `httpRanges = 3`），严格保持紧凑线缆格式；
      - 解码 + 旋转/重打包：`workerBusyMs` **`606.10 -> 448.15 ms`（`-157.95 ms / -26.1%`，A/A 噪声 `20.0 ms`，`7.9×` 噪声界）**，`transferAndDecodeWallMs` **`419.85 -> 368.95 ms`（`-50.90 ms / -12.1%`，A/A 噪声 `21.3 ms`）**；
      - 主线程上传与发布编码：`stageAndPublishCpuMs` **`29.75 -> 23.55 ms`（`-6.20 ms / -20.8%`，A/A 噪声 `1.8 ms`）**，`gpuSubmitToFenceMs` `7.40 -> 7.45 ms`（持平）；
      - 端到端首可见：`firstVisibleMs` **`457.00 -> 399.95 ms`（`-57.05 ms / -12.5%`，A/A 噪声 `23.1 ms`，`2.5×` 噪声界）**；
      - GPU 缓冲位级校验：计算着色器回读前 10 个已发布物理页 bank 载荷 64-bit 校验和 5 腿 100% 一致；`gpuErrors=0 / pageErrors=0 / failedRequests=0 / consoleErrors=0`（如实记录每腿 1 条 Windows `powerPreference` 控制台告警）。
- **下一步（R1.10 + R1 阶段末 L2 复核）**：按 Runbook R1.10 & §11.2 统一 `OctahedralImpostorBaker.ts:uploadPrebaked`、`OctahedralImpostorAtlas.ts:growArrays`、`GpuRadiometryPass.ts:readDiagnostics` 与 `GPUCommandContext.ts` 的帧内提交与 staging slice 生命周期，完成 `C:renderer-submission-count`、`U:frame-scratch-retirement` 及同帧扩容/延迟 fence/诊断开关真机 Lab，随后按阶段交界表完成 R1 阶段末集中 L2 复核并收口 R1（不推进 R2）。
- 近期已闭环提交：R0.20 旗舰收口（`3544521e7`）、R1.01（`9919cd8e5`）、R1.02（`6636e72eb`）、R1.03（`a17784314` + `691c55776`）、R1.04（`cbe3bab70`）、R1.05（`f7822aba2`）、R1.06（`f4ea50f63`）、R1.07（`c86975cde`）、R1.08（`45ecf55ed`），本提交为 R1.09。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts` 的 2 处并行 hunks、R1.09 仅精确暂存第 1079 行 1 处独立 hunk；`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts` 的 4 处并行 hunks）与全部用户文件均完整保留。
