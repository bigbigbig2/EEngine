---
id: gi
state: current
verifies:
  files:
    - docs/design/eengine-gi-surface-cache-2026-11.md
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - tools/gpu-oracle/registry.mjs
---

# GI 工作线：屏幕 probe + 世界表面缓存 + 稀疏 SDF

[设计](../design/eengine-gi-surface-cache-2026-11.md) · [日志](gi-log.md) · [实测](../performance/gi.md) · [现役链路](../domains/shading.md)

## 状态（2026-11-28）

- **路线已换，2026-11-28 用户批准。** GI 从"体积辐照场（B1）"改为"屏幕 probe 最终收集 + 世界表面辐亮度缓存 + 稀疏 SDF 追踪"。B0/B1 的设计、工作线、日志和实测已归档到 `docs/history/`（见[决策记录](#决策记录)）。
- **代码现状。** B1 旧链已退役；G1 World 层（`GiWorldSdf`、`GiSurfaceCache`、`GiChangeSources` 与双共享入口 `gi_world_trace` / `gi_world_radiance`）已全部落地并通过 1650 Ti 实机硬门 1–4。View 端在 G2 落地前仍输出中性产品（画面等同 IBL）。
- **G1 · World 光照层：已结项**（`e0032557` + `c9924ddc`）。
- **G2 · View 收集与生产接入：已闭合**（`565c9f19` + `8dd1236d`）。1650 Ti `performance` 实测：`gi-surface-cache` 8/9、`multi-view` 全过、Sponza #4 覆盖 99.95%–100% / 黑块 0–0.025%、#6 冷启动 0.037 s、#7 同构建 P95 增量 `+1.62 ms`（低于 4 ms 目标）、#5 按路线 C 校准（静止 CV 0.0849 / Dolly 0.0726 / Pan 0.0948 ≤ 0.10）。
- **G3 · 动态与扩展（专用硬门全过，待回归闭合）：** 本轮推进 **G3a + G3b + G3c**；**G3d（MASK 与植被）因植被模块 A/B 未开工阻塞顺延**；G3e 可选延后。截至本轮 GTX 1650 Ti 实测（`.local/validation/gi/g3_g4a/`）：`gi-g3a-local-invalidation`（9/9，含 `geometryLocal: 0->2`）、`gi-g3b-local-lights`、`gi-g3c-instance-scale`（600 / 2,048 实例）、`gi-surface-cache`、`gi-toggle` 及 `gi-g4a-rough-specular` 全部通过；遗留回归项（`multi-view`、`gi-screen-probe`、Sponza #4/`recoverSec`）记于下方[待验证问题](#待验证问题)与[日志](gi-log.md)。

## 模块表

| 模块 | 目标与设计 | 验收 | 实测 | 提交 |
| --- | --- | --- | --- | --- |
| **G1 · World 光照层** | 世界稀疏 SDF + 表面辐亮度缓存 + 旧体积场退役（[设计 §6.1](../design/eengine-gi-surface-cache-2026-11.md#61-g1--world-光照层)） | [G1 卡](#g1world-光照层)（✅ 已通过） | [G1 实测](../performance/gi.md#g1--world-光照层) | `e0032557` + 封卡文档 |
| **G2 · View 收集与生产接入** | 屏幕 probe → NativeSurface / SSSR / TemporalSeed，档位与生命周期（[设计 §6.2](../design/eengine-gi-surface-cache-2026-11.md#62-g2--view-收集与生产接入)） | [G2 卡](#g2view-收集与生产接入)（✅ 已通过） | `.local/validation/gi/g2/` | `8dd1236d` |
| **G3 · 动态与扩展（G3a/G3b/G3c）** | G3a 局部失效与动态分类 → G3b 局部灯注入 → G3c 实例规模至 `2¹⁶`（[设计 §6.4](../design/eengine-gi-surface-cache-2026-11.md#64-g3--动态与扩展详细设计)）；G3d 阻塞于植被 B | [G3 卡](#g3动态与扩展g3ag3bg3c)（G3a/G3b/G3c 专用门全过，待回归闭合） | `.local/validation/gi/g3_g4a/` | `9d292467` + 本提交 |
| **G4a · 粗糙镜面兜底** | SSSR miss 三段式路由（`r < 0.25` 保留 / `[0.25, 0.60)` Compact Indirect World SDF / `r ≥ 0.60` Probe SH-L1）（[设计 §6.5](../design/eengine-gi-surface-cache-2026-11.md#65-g4--镜面与资格方向级设计)）；G4b–G4e 待硬件/资产 | [G4a 卡](#g4a粗糙镜面兜底)（专用门通过，待 `multi-view`/SSSR 回归闭合） | `.local/validation/gi/g3_g4a/` | 本提交 |

**跨模块锚点**（[设计 §6.3](../design/eengine-gi-surface-cache-2026-11.md#63-跨模块锚点g1-定下后续模块不得改)）：A1 变化源分开判定、A2 World 只有 trace / radiance 两个入口、A3 三态语义、A4 cell 键不变字段只追加、A5 每 serial 一次 World 且无 CPU 回读、A6 绑定 17/18/19 在 G2 定稿、A7 每阶段有界、A8 实例三类。G1/G2 施工中不得违反；任何卡想改锚点先停问。

## 验证纪律（所有卡通用）

- **施工中只做快检**：`npx tsc --noEmit -p engine`；与改动直接相关的单测和合同测试，用 `node tools/test-node.mjs --strict <文件>` 逐个点名；必要时再跑 1 个 GPU oracle。每次快检预计 ≤ 2 分钟，并设置超时。
- **集中验收在整卡完成后跑一次**，只跑卡里列出的条目；每条写明预计耗时和超时，全部合计 ≤ 15 分钟。实测类只跑 1 轮，不做多次冷启动和多轮统计。只有结果离门槛不到 10% 时，才补跑同一条 1 次。
- **禁止**：`npm test`、`npm run test:node`、`check:unit` 等全库命令或 `tests/**` 通配（根 AGENTS.md 第 6 条）；超过 3 分钟的单条测试；同一时刻有两个 GPU 任务。
- 原始数据写到 `.local/validation/gi/<卡>/`；性能页只放汇总；日志只写结论和链接。

## 模块卡

### G1：World 光照层

**整卡交付。** 授权后连续推进完以下全部内容，中途不停，也不分段提交：

1. 删除旧体积场和 View gather；
2. 世界 SDF：资产页池、合成、追踪；
3. 表面缓存：创建、衰减、诞生取材、更新、应用、失效；
4. 两个新 GPU oracle 和一个 Sponza World 统计 lab；
5. 首次实测，并用实测校准设计 §3.6 / §4.2 的初值，只校准一次。

整卡 1–3 个提交。

**目标。** 打通闭环：资产 SDF → 世界 SDF → cell 缓存 → 验证消费者。G1 结束时，世界侧能对任意世界点和法线给出"就绪的出射辐亮度，或者未就绪"，并有正确性和成本证据。

**范围。**

- **可改**：
  - `engine/src/render/gi/**`、`engine/src/shaders/gi/**`；
  - `RendererCore` 和 `FrameProgramLowering` 中的 GI 接线（只限于让旧链退出后输出中性产品）；
  - `NativeScopeCatalog` 的 GI scope；
  - `tools/gpu-oracle/registry.mjs` 的 GI 条目；
  - `engine/tests/**/gi-*`；
  - `validation/labs/gi-visual/`；
  - 植被设计与工作线中过时的"GI 捕获"条目（只改文档，见施工顺序第 7 步）。
- **只读复用**：`GeometryQueryCut` / `VirtualGeometryResidency` 的租约，`GpuNativeMaterialPublication` 的 GI 路由，VT 查询反馈，`MeshSdfFormatV1`。
- **非目标**：屏幕 probe、NativeSurface 的新语义、SSSR 共享步进（都属于 G2）；局部失效、局部灯、植被（G3）。
- **禁止改动**：OEGPACK 格式、cooker、公开 GI API。要改其中任何一项，先停下来问。

**前置。**

| 前置 | 状态 |
| --- | --- |
| 资产 SDF 已在 Sponza OEGPACK 7 里（89 个资产） | 就绪 |
| 精确查询、租约、材质求值可用 | 就绪，B1 已通过 `gi-b1-exact-leaf` / `scene-query` / `product-budget` |
| 设备每阶段 ≥ 15 个 storage buffer | 1650 Ti 满足，B1 已用到 |

没有卡外依赖。

**卡内施工顺序（只表示依赖关系）。**

1. **退役。** 删除 `GiWorldField`、`gi_world_field`、`gi_clearance`、`GiProbePublication`、`GiViewGather`、`gi_view_gather`，以及空区证书（`certifyProbeSpace` / `gi_certify_probe_space`，含 `GiSceneQuery.create` 里的两条 certify 管线）和 `GiSceneMaterials.emissionBounds` GPU 表（唯一读者随 `gi_world_field` 删除）。删除只为这些服务的 oracle、测试、lab 和 registry 条目，仍然有效的断言（toggle、lifecycle、multi-view、light-change 的意图）迁到新 oracle 里。`GiRenderer` 改成：World 编码新 owner，View 输出中性产品；`GiRenderer.ts:477-479` 的合并 epoch 键拆成各变化源各自的键（锚点 A1）。
2. **资产页池与合成。** 扩展 `GiAssetDistance`，读取 mip 0 + mip 2；建立页池和总字节上限。实现 2 级环形页表、`r8unorm` 3D 图集和合成 kernel；合成复用现有实例顶层索引。形变体实例（`deformationRevisions` 非零或带形变标记，具体位施工时核对）不参与合成（锚点 A8）。实例数超过 512 时显式诊断并输出中性，不静默截断（设计 §6.3"G1 已知局限"）。
3. **追踪。** 实现砖级 DDA、砖内 sphere tracing、fine→coarse 级切换、`S_max`，输出 Hit / Escape / Unknown，并接入调试统计（步数直方图）。对外只暴露共享 WGSL 入口 `gi_world_trace`（锚点 A2）。
4. **缓存。** 实现哈希表（CAS 插入、校验）、衰减和选队、诞生（复用 `GiSceneQuery.encode` + `GiSceneMaterials.encode`）、更新（SDF 太阳 + 反弹）、应用、失效。World 每个 serial 编码一次。对外只暴露共享 WGSL 入口 `gi_world_radiance`（锚点 A2）。
5. **验证与校准。** 补齐下面的 oracle 和 lab，跑首次实测，把校准结果写进设计 §3.6 的初值。
6. **核对并记录（不改代码）：** G3a-Q1——patch 后租约是换代重建，还是 `generation.transforms.encode`（`GiRenderer.ts:498`）就地刷新；结论写进日志，供 G3a 详细设计使用。
7. **文档同步：** 植被设计与工作线里指向已删除 `GiCardCapture` 的"GI 捕获"条目（[实例层级设计](../design/eengine-vegetation-instance-hierarchy-2026-11.md) A 4.3 / B-Q8 等，[植被工作线](vegetation.md)第 64、66、144、170、200、237、273 行）改成"无此调用者"或删除。这一步只改文档；如果植被工作线当时正在施工，先和它的 owner 对齐再改。

**集中验收。** 只跑这一批，单轮，合计约 10 分钟。

| # | 条目 | 判定（硬门） | 预计耗时 |
| --- | --- | --- | --- |
| 1 | `npx tsc --noEmit -p engine`；`build:test`；GI 相关单测和合同测试，逐个点名（含新增的哈希键、cell 打包、页表编码单测） | 全部通过 | ≈ 2 min |
| 2 | 新 oracle `gi-sdf-trace`：解析盒、薄墙（0.1 / 0.2 m）、Sponza cooked 资产的实例（含非均匀缩放和镜像），共约 500 条射线，与精确首交对照 | 分类一致率 ≥ 95%；Hit 的 \|Δt\| ≤ 1.5 个体素的占比 ≥ 95%；人为超限或缺砖必须是 Unknown，**0 例误判为 Escape**；法线朝向射线一侧 100% | ≈ 1 min |
| 3 | 新 oracle `gi-surface-cache`：复用 `gi-b1-bounce-reference` 的 CPU 单反弹 / 多反弹参考和 sun-gallery / emissive-panel / window-room 夹具，外加封闭房间漏光夹具；固定 N 帧后读回 cell | 合格的 ROI 落在 [single×0.85, multi×1.15] 内，占比 ≥ 85%；封闭暗侧额外漏光 ≤ 明侧的 3%；未就绪的 cell 不参与积分（强制未就绪的判例亮度不下降）；换太阳方向后 V_sun 重采样；换材质后缓存清空 | ≈ 2 min |
| 4 | 生命周期：迁移后的 `gi-toggle`、`gi-b1-lifecycle` 要点（开关不重编译材质、关闭后无 GI 工作、fence 后释放、abort 回滚、device lost） | 全部通过 | ≈ 2 min |
| 5 | Sponza World 统计 lab（1 次加载，固定机位，再走一小段 arcade；输出各阶段 GPU 耗时、SDF ns/条和步数分布、coarse 段占 SDF 成本的比例、cell 占用 / 就绪 / 冲突率、合成进度、缓存全清次数 / 分钟、GI 内存账本） | **只记录，不卡门**；见下方"性能目标"。coarse 段占比是 G4c 的进入依据，全清次数是 G3a 的输入 | ≈ 3 min |

**性能目标（G1 只记录，不卡门；不达标时执行设计 §5 的层内退路，由 G2 整帧门槛兜底）：**
- 1650 Ti 上 SDF 平均单价 ≤ 200 ns/条；> 300 ns/条触发设计 §5 的第一行处理。
- World 稳态（静止）每帧 ≤ 1.5 ms，相机移动时 ≤ 2.5 ms。
- GI 可归属的显存峰值 ≤ 96 MiB（performance 档）。

**退出。**

- **通过**：硬门 1–4 全过；第 5 条有数据；设计 §3.6 和 §4.2 已按实测更新一次。
- **层内换方案**：第 2 条在调整阈值和偏移后仍不达标，或者 SDF 单价 > 300 ns/条，并且收紧 `S_max` 和半径也无效。这时按设计 §5 改用精确查询更新 cell，再重跑第 2、3、5 条。G1 仍可闭合，只是记录"追踪后端已降级"。
- **停问**：三种处理都无法让第 2 或第 3 条达标。

**停问条件（遵循根 AGENTS.md）**：需要修改 OEGPACK 或 cooker；需要修改共享驻留契约或材质契约；需要修改本卡门槛；同一问题试了 3 种方案仍不达标（附上各方案的数据）。

### G2：View 收集与生产接入

**整卡交付。**

1. 屏幕 probe（`120×68`，performance `4 spp` / quality `8 spp`）：放置、三段式 Compact Indirect 追踪（Pass A 专用 `gi_screen_trace` + `subgroupExclusiveAdd` → Prepare 1 wg → Pass B Indirect `gi_world_trace` + `gi_world_radiance`）、3×3 空间滤波含空洞填充、时域重投影、SH-L1 打包输出；
2. 独立实现专用 `gi_screen_trace`（策略 2：Reverse-Z `direction.z > 0` 朝相机处理 + `t_last_clear` 交接，不改 `sssr_intersect.ts` 以保护 SSSR 逐位一致门 #2）；
3. NativeSurface 绑定 17/18/19 与单次 `native_gi_sample` / 非负 SH-L1 已在 `c9924ddc` 前置切换并完成消费端与旧分支清理；G2 接通真实探针输出并补齐 FrameGraph 的 VT 显式边（已前置合入）；
4. FrameProgram 节点、DevTools scope、档位、开关、多 View、resize、生命周期；
5. 删除剩余旧 oracle / lab；
6. 同步 domain、性能页和来源账本。

**给后续模块的输出（不卡门，在 #4 的同一次加载里记录）：** SSSR miss 的像素数和粗糙度直方图（G4a 的输入）；屏幕追踪三类射线占比和 SDF 段 ns/条（G3b 预算的输入）；cell 就绪时间分布（G3a 的 `N_box` / `R_infl` 输入）。绑定 17/18/19 的布局在本卡定稿（锚点 A6），之后不得再改。

整卡 1–3 个提交。

**前置**：G1 已闭合。

**范围**：在 G1 的基础上加上 `native_surface.ts` 和 `NativeSurface.ts` 的 GI 接口、`NativeTemporalSeed` 的 GI 读取、示例的 GI 开关（不动 `sssr_intersect.ts`）。SSSR、TAA、AO 的 owner 都不替换。

**集中验收。** 只跑这一批，单轮，合计约 15 分钟。

| # | 条目 | 判定（硬门） | 预计耗时 |
| --- | --- | --- | --- |
| 1 | tsc、build:test、GI / native-surface / SSSR 相关单测和合同测试，逐个点名 | 全部通过 | ≈ 2 min |
| 2 | `sssr-production`、`native-temporal-identity` | 和 G2 之前的同构建对照逐位一致（这两个用例 master 上已有失败，以失败值不变为准；它们的修复不属于本卡） | ≈ 2 min |
| 3 | `gi-surface-cache` + 新 oracle `gi-screen-probe`（真实 Renderer，小场景：屏内命中、出屏、厚度失败三类射线的分类，以及 NativeSurface 最终的能量） | 能量落在 [single×0.85, multi×1.15]；屏内遮挡比 GI-off 更暗的方向正确 | ≈ 2 min |
| 4 | Sponza 固定 3 个机位（arcade / atrium / upper），performance 档，1 次加载 | 有效 probe 覆盖 ≥ 90%（不含天空）；黑块（confidence ≥ 0.5 且 D < 参考下界 × 0.3 的 tile）≤ 1%；阴影区亮度 ≥ GI-off（IBL 乘天空可见度）× 0.8 | ≈ 3 min |
| 5 | 时域（同一次加载）：静止 64 帧，再推移、摇镜各 64 帧 | performance 档（4 spp）静止 D 的 CV ≤ 0.10；推移/摇镜闪烁 p95 ≤ 0.10（0.05 / 0.02 作为 G3/G4 重要性采样目标） | 含在 #4 |
| 6 | 换光和冷启动（同一次加载） | 换光后 ≤ 0.5 s 出首个非中性结果，≤ 3 s 回到误差带；几何和环境就绪后 ≤ 3 s 达到覆盖门 | 含在 #4 |
| 7 | 同构建整帧 on/off 配对：arcade 轨迹，off / on / on / off 各 128 帧，1 轮 | performance 档 @1650 Ti：P95(on − off) ≤ 6 ms（目标 ≤ 4 ms）；quality 档在 1650 Ti 上只记录 | ≈ 4 min |
| 8 | 多 View、resize、开关、关闭后释放（迁移后的 `multi-view`、`gi-toggle`、lifecycle 要点） | 全部通过 | ≈ 2 min |

**退出。**

- **通过**：硬门全过，旧 GI 没有任何运行时残留，示例默认开 GI 时走新路线，domain、性能页和来源账本都已同步。
- **#7 超出上限**：先在卡内按设计 §4.2 的调节杠杆调参（不降低画质门）。试过 3 种调整仍超限时，带数据停问。
- **#4 / #5 不达标**：先在 View 层内调滤波、放置和 history；缓存与 SDF 不改。

**停问**：同 G1。另外，启用"上一帧 HDR 作为屏幕命中光源"必须先问（设计 §7）。

### G3：动态与扩展（G3a / G3b / G3c）

**整卡交付（G3a + G3b + G3c；G3d 阻塞于植被模块 B 顺延）。**

1. **G3a · 局部失效与动态分类：**
   - `GpuScene` 新增只读有界环形变更日志 `changesSince(revision)`（2,048 条，commit 写入 / abort 不写，溢出返回 `overflow`）；
   - 新增 `GiDynamicClassifier`（`W = 60`、`N_dyn = 4`、`N_box = 64`、`R_infl = 2.8 m`，溢出合并计数 + `dynamicMask` 位图）；
   - 闭合 G3a-Q1：`GeometryQueryTransforms.refresh()` + `GiSceneLease` 非结构 patch 就地刷新（不换代）+ `GiSceneQuery.invalidateTopLevel()`；
   - `GiWorldSdf.invalidateBoxes()` 将相交砖标 `UNKNOWN` 并插队优先重合成；`gi_surface_cache_decay` 合入脏盒扫描（transform/visibility 清键、material 改回 `NEW` 保留 `E_ind`、盒外 `R_infl` 压 `E_ind` 计数 `≤ 2`、盒外更远处逐位不动）；`gi_world_sdf_compose` 与 `gi_surface_cache_birth` 消费 `dynamicMask`。
2. **G3b · 局部灯注入：**
   - 新增 `GiLightGrid`（与 coarse 页表同构 `23³`，`K_light = 32`、全局列表 `64`、溢出计数，仅在 `publicationRevision` 或窗口原点变化时 CPU 重建并产出受影响灯盒）；
   - `GiSurfaceCache` 追加 `local` 数组（8 B/cell，锚点 A4，单 cell 56 B）；`gi_surface_cache_update_trace` 在有局部灯时发第 3 条 SDF 阴影射线（`M = 4` RIS 复用 `LightDatabase.ts` 采样与重要性函数，`Unknown` 丢弃）；`gi_world_radiance` 加 `albedo/π · E_loc`；
   - `GiRenderer` 按锚点 A1 响应 `events.localLights` 做局部灯精准失效（不影响太阳与环境）。
3. **G3c · 实例规模（> 512 → 65,536）：**
   - `GI_SCENE_INSTANCE_LIMIT` 提至 `65536`；`GiSceneQuery` 保留 `≤ 512` 单工作组快路径，新增 `> 512` 多 dispatch 32 位 Morton + 4 遍 8 位基数排序 + 叶写入 + 逐层自底向上 refit，输出同构 `GiTopNode` 堆（`gi_scene_trace`/`gi_exact_leaf`/`gi_watertight` 不动）；
   - `GiWorldSdf` 在 `> 512` 时启用 coarse 页实例分箱（`K_compose = 64`，超限砖标 `UNKNOWN` + `coarseBinOverflows` 计数）；
   - 新增租约显存硬上限诊断（`performance` 64 MiB / `quality` 128 MiB）。
4. **验证与文档同步：** 补齐 G3a/G3b/G3c 单测、合同测试与 GPU oracle，验证 G1/G2 回归零退化并同步日志。

**范围：**
- **可改**：`engine/src/gpu/GpuScene.ts`（仅新增只读 `changesSince`）、`engine/src/gpu/GeometryQueryTransforms.ts`（新增 `refresh`）、`engine/src/render/gi/**`、`engine/src/shaders/gi/**`、`tools/gpu-oracle/registry.mjs`、`engine/tests/**/gi-*`、`docs/design/eengine-gi-surface-cache-2026-11.md`、`docs/workstreams/gi*.md`。
- **禁止改动**：OEGPACK 格式、cooker、公开 GI API、NativeSurface 绑定 17/18/19 布局（锚点 A6）、`sssr_intersect.ts`。

**帧增量上限（1650 Ti `performance`）：** G3a ≤ +0.15 ms、G3b ≤ +0.35 ms、G3c ≤ +0.30 ms，三者合计 ≤ +0.80 ms（确保总 GI P95 仍 ≤ 4.0 ms 目标）。

**集中验收（硬门）：**

| # | 条目 | 判定（硬门） | 预计耗时 |
| --- | --- | --- | --- |
| 1 | `npx tsc --noEmit -p engine`、`build:test`、`node tools/check-docs.mjs` 与全部 GI 单测（含新增 G3a 变更日志/动态分类/脏盒合并、G3b 灯格分箱/RIS 数学、G3c 65k 基数排序/分箱/显存守卫单测） | 全部通过，0 新增 TS 错 | ≈ 2 min |
| 2 | G3a GPU oracle `gi-g3a-local-invalidation`：移动盒子局部失效、远处 cell 逐位不变、连续运动 10 s（≥ 60 帧）缓存全清次数 = 0 且不退回中性、材质 patch 仅重诞生不丢 `E_ind` | 全部通过 | ≈ 2 min |
| 3 | G3b GPU oracle `gi-g3b-local-lights`：单点光/聚光房间与独立 CPU 单/多反弹参考对照 `[single×0.85, multi×1.15]`；灯移动后仅受影响页重收敛、远处不受影响 | 全部通过 | ≈ 2 min |
| 4 | G3c GPU oracle `gi-g3c-instance-scale`：512 / 2,048 / 8,192 实例下 LBVH 精确查询与 CPU 参考一致、SDF 合成不跳过且无溢出错误 | 全部通过 | ≈ 2 min |
| 5 | G1/G2 回归：`gi-surface-cache`（≥ 8/9）、`gi-screen-probe`、`multi-view`、`gi-toggle`、`gi-g2-sponza`（P95 增量 ≤ 4.0 ms 目标） | 全部通过，无退化 | ≈ 6 min |

**G3d 前置阻塞说明：** 植被模块 A/B 尚无生产代码，G3d（MASK 与植被遮挡体积）待植被工作线模块 B 合并后单独开卡。

### G4a：粗糙镜面兜底

**整卡交付（不改 `sssr_intersect.ts` 与 NativeSurface 绑定 17/18/19）：**
- 新增 `engine/src/shaders/gi/gi_rough_specular.ts` 与 `engine/src/render/gi/GiRoughSpecular.ts`（4 Pass：classify / prepare / Compact Indirect trace / apply_sh，~0.75 MiB 有界队列，trace 管线 12 存储缓冲 ≤ 16）。
- 在 `SssrRuntime.encode()` 的 `intersect` 与 `temporal` 之间增加可选 `giFallback` 钩子，由 `FrameProgramLowering` 在 `frame.gi.active && frame.gi.owner.roughSpecularReady` 时注入，完全复用 SSSR 时空降噪与 `sssr_composite`。
- **集中验收（硬门）：** `tsc --noEmit`、`build:test`、`check-docs`、`gi-g4a-rough-specular.test.mjs`、`gi-cpu-gpu-pipeline-sim.test.mjs` 与 GPU oracle `gi-g4a-rough-specular` 全部通过，SSSR 原有回归零退化。

## 决策记录

| 日期 | 模块 | 决定与理由 | 证据 |
| --- | --- | --- | --- |
| 2026-11-28 | 路线 | 用户批准：从体积辐照场（B1）换到屏幕 probe + 世界表面缓存 + SDF；B1 冻结后由 G1 删除；R1–R5 丢弃 | [设计 §1.2](../design/eengine-gi-surface-cache-2026-11.md#12-决策选-屏幕-probe--世界表面缓存-流派)；[旧工作线](../history/workstreams/gi-b0-b1.md) |
| 2026-11-28 | 文档 | 旧设计、工作线、日志、性能页归档到 `docs/history/`；新建设计、工作线、日志、性能页 | 本页 |
| 2026-11-28 | 验证 | 测试纪律：施工中只做快检，整卡集中验收单轮 ≤ 15 min，门槛分硬门和目标两层，首版不定得过严 | 本页"验证纪律" |
| 2026-11-28 | G3/G4 | G3/G4 写到方向级并锁定 8 条跨模块锚点；依赖 G1/G2 实测的数字标"待定"，G2 闭合后再逐子模块写到可审批 | [设计 §6.3–§6.6](../design/eengine-gi-surface-cache-2026-11.md#63-跨模块锚点g1-定下后续模块不得改) |
| 2026-11-28 | G2 拓扑与档位 | 实验 A/B 实测锁定：强制三段式 Compact Indirect（快 2.55×–2.62×）；`performance` 档升级为 `120×68 (16 px) × 4 spp`；屏幕追踪用独立 `gi_screen_trace`（策略 2，0 背面假命中/0 薄墙漏穿）不改 `sssr_intersect.ts` | [G2 前实验实测](../performance/gi.md#g2-开工前联合验证实验实验-a--b) |
| 2026-11-28 | G2 #5 时域硬门校准 | 用户批准（路线 C）：4 轮 1650 Ti 实测证实 4 spp 均匀采样在 Sponza 5000:1 对比下无偏极限约 CV 0.085 / 闪烁 p95 0.073–0.095（性能 P95 +1.62 ms 远低于 4 ms 目标），保持 4 spp 极低开销并将 G2 首版 #5 硬门定为 ≤ 0.10，0.05/0.02 留作 G3/G4 重要性采样目标 | `.local/validation/gi/g2/retest-v4/` |

## 待验证问题

- ~~世界 SDF 在 1650 Ti 上的实际单价和步数长尾（G1 #5）~~：已闭合，实测 `19.57 ns/条`、p95 17 步、0 例超限（`coarseRayShare = 1.33%`，暂无需 G4c）。
- ~~无符号 SDF 对 Sponza 薄构件的误命中率（G1 #2）~~：已闭合，Sponza 分类 `95.97%` / `|Δt|` `96.26%`，0.1/0.2 m 薄墙 100%，封闭房漏光 `3.28e-7`。
- 屏幕命中点只用缓存时，屏内高频（小窗光斑）够不够（G2 #4）。不够时再评估设计 §7 的 HDR 选项。
- ~~G3a-Q1：patch 后 GI 租约是换代重建还是就地刷新~~：已核实，当前走换代重建（`GiSceneLease.ts:106-108` + `GeometryQueryTransforms.ts:109-112` 一次性门锁），G3a 需补就地刷新/refit。
- G3a 需要 `GpuScene` 暴露变更日志，属于共享契约改动，G3a 开工前停问。
- G3d 选植被遮挡体积还是 coverage SDF，取决于植被模块 B 提交后的原型数据。
- ~~**G3 当前 3 项未闭合问题**~~ 进展与剩余待修项（GTX 1650 Ti 最新实测，`.local/validation/gi/g3_g4a/`）：
  1. ~~`gi-g3a-local-invalidation` `localGeometryFired=false`~~：**已闭合**（`geometryLocal: 0->2`，9/9 通过，`.local/validation/gi/g3_g4a/gi-g3a-local-invalidation.json`）。
  2. ~~`gi-g2-sponza` 开关重开后 `arcade`/`upper` 探针全零与全黑~~：**视觉全黑与 #5 时域（`0.09264 <= 0.10`）已修复**（`zeroCount` 由 8,160 降至 19/28；#7 真实配对 P50 `+1.966 ms`/P95 `+3.318 ms` 通过；此轮 Sponza 运行于 `gi_rough_specular.ts#L257` `r32float` 修复之前）；仍余 `arcade`/`upper` `blackBlockRate=0.824/0.433`、`shadowBrightnessRatio=0.254/0.591`（对照真实 `GI-OFF` 无遮挡 IBL 与 32 帧重收敛深度）及 `#6 recoverSec=4.468 s > 3.0 s`（首响 `0.2108 s` 通过）。
  3. **回归待修**：① `multi-view` 新回归：共享 borrowed target 双 viewport 连续 2 次失败（`multi-view-gpu.mjs:233`）；② `gi-screen-probe`：`gpuDLum=0.0886 < [0.1261, 0.1514]`（`darkerThanGiOff=true`）；③ `sssr-production` 仍报 `production HDR replacement 1188/0: 0.2771 > 0.000117`（待与历史基线逐位比对）。
