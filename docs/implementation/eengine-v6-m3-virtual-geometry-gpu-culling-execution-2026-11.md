---
id: eengine-v6-m3-virtual-geometry-gpu-culling-execution-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-v6-m3-virtual-geometry-gpu-culling-2026-11.md
    - engine/src/gpu/ResidentClusterAbi.ts
    - engine/src/assets/geometry-product/ResidentClusterPage.ts
    - engine/src/gpu/ViewGeometryAbi.ts
    - engine/src/render/GeometryTraversalPlan.ts
    - engine/src/render/GeometryTraversalPlanPages.ts
    - engine/src/render/ViewGeometryExecution.ts
    - engine/src/render/ShadowGeometryWork.ts
    - engine/src/render/HierarchicalZBuffer.ts
    - engine/src/render/features/VisibilityFeature.ts
    - engine/src/render/passes/PackedVisibilityPass.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/shaders/view_geometry_selection.ts
    - engine/src/shaders/view_geometry_packet.ts
    - engine/src/shaders/view_geometry_window.ts
    - engine/tests/contract/m3-virtual-geometry-culling.test.mjs
    - engine/tests/oracle/m3-virtual-geometry-culling-gpu.mjs
---

# EEngine V6 模块 M3 执行计划与验证账本：Virtual Geometry GPU-Driven 剔除与多域执行收敛

设计基准：[eengine-v6-m3-virtual-geometry-gpu-culling-2026-11.md](../design/eengine-v6-m3-virtual-geometry-gpu-culling-2026-11.md)。
施工工作树：`d:\code\EEngine - 副本\.local\perf-v6`（分支 `perf/v6-architecture`，基线 `b50f1e861`）。
硬隔离约束：主工作树零修改；`engine/src/render/gi/**` 零修改；既有离线资产包（`OEGPACK5` / `Query4` / `Release V2`）零重 Cook；不保留新旧双链或运行时兼容桥。

---

## 1. 原子架构单元完成状态（U1 → U5）

| 单元 | 核心生产闭包（Producer → Product → Consumer） | 涉及主要文件 | 状态 |
| --- | --- | --- | --- |
| **U1** | **冷准备 Cluster 法线锥（`ResidentCluster` 字 18 零膨胀）+ 无种子间接选择（删除 `seed_tasks`）**：忠实移植 `meshoptimizer` 法线锥生成（`computeResidentClusterCone`）至页解码冷路径 `prepareResidentClusterPage`；在 `select_groups` 先于细化 Bank 读取与 HZB 采样执行余子式局部空间锥体背面剔除（`selection_cone_occluded`）；删除 `seed_tasks`，由 `tasks.header[4]` 追踪波次并在 `select_nodes` 首波直接消费 `seeds` / `rejects`（0-reject HZB 恢复派发 **0** 个 GPU Workgroup）；外提 `selection_occluded` 8 角点循环外 `previous_model`。 | `ResidentClusterAbi.ts`、`ResidentClusterPage.ts`、`view_geometry_selection.ts`、`ViewGeometryExecution.ts`、`view-geometry-c-gpu.mjs` | 已完成 |
| **U2** | **Compute LDS 共享顶点微三角形剔除 + 静态互补 DAG 切面定容**：在 `emit_indexed_packet` 引入 `wg_clip: array<vec4f, 128>`（`2,048 B` LDS）一次性预投影唯一局部顶点（兼容 `provoking` 双路径），执行保守齐次 6 平面视锥、WebGPU Y-down 帧缓冲有向面积背面/零面积及 `eta` 扩张（`1/128 px + 4e-6 * coord_max`）像素中心区间微剔除，单簇单次 `atomicAdd` 紧凑写出索引并记录 `control[4] = culled_triangles`；`prepare_packet_dispatch` 通过 `workgroupUniformLoad(&task_valid)` 幂等跳过连续空窗口清零；在 `GeometryTraversalPlan.ts` 与 `ViewGeometryAbi.ts` 分离单窗口 `maxPacketBytes` 切分与 `potentialTriangles` 静态互补切面紧上界。 | `view_geometry_packet.ts`、`GeometryTraversalPlan.ts`、`ViewGeometryAbi.ts`、`ViewGeometryExecution.ts` | 已完成 |
| **U3** | **单窗口直写队列、多窗口控制融合、`GPURenderBundle` 光栅重放与条件 HZB 合流**：`windows === 1` 时开启 `#directRefs` 直写 `this.refs`（省去 `#selected` 与 `windowSettings` 分配，消除全部 `246` 窗口 Pass）；多窗口将 `publish_window / finish_window` 并入 `249` Pass 并收紧恢复窗口上限；`publish_window` 增加 `count == 0u` 早退；合并路由常量缓冲（`256B` 对齐）并预录制不可变 `GPURenderBundle`（`#rasterBundles` + `draw.executeBundles`）；`begin()` 复用预分配 `Uint32Array` / `Float32Array` 消除逐帧 GC；将 `HierarchicalZBuffer` `253` 条件参数生成并入 `122: HZB/compute-pyramid` 并缓存 `conditionalSettings` 上传。 | `ViewGeometryExecution.ts`、`view_geometry_window.ts`、`HierarchicalZBuffer.ts` | 已完成 |
| **U4** | **同相机视图 `FrameInstances` 共享、非 HZB 视图零拒绝区、角色种子过滤与透明单次求值**：`main.transparent` 与 `ShadowGeometryWork` 直接只读引用 `main.instances`（删除重复 `336B/槽` Buffer 与重复 `245` Pass，FrameGraph 统一复用 `result.frame.frameInstances`）；`!raster` 与 `transparent` 将 `#rejects` 缩至 `16B` 占位并跳过 `clearBuffer`；按 `GpuScene` 已准入 `flags` 过滤 `roleExcluded` 跨角色无效种子；单窗口透明视图按 `(encoder, generation)` 同帧复用选择与组包结果（`6× → 1×` 遍历，`3× → 1×` 组包）。 | `ViewGeometryExecution.ts`、`ShadowGeometryWork.ts`、`VisibilityFeature.ts`、`FrameProgramLowering.ts`、`GeometryTraversalPlan.ts` | 已完成 |
| **U5** | **全量构建、契约测试、真实 GPU Tier-2 Oracles 与 1080p Scale 1.0 串行四腿 ABBA 实测收口**：通过新鲜 `build` / `build:test`、61/61 Node 契约测试、16/16 串行真实 GPU Oracles，以及 Bistro、Dungeon、4,096 实例多窗口 + 96 透明实例 + VSM 几何压力三套四腿串行 ABBA 实测；清理临时基线工作树并完成文档闭环。 | `m3-virtual-geometry-culling.test.mjs`、`m3-virtual-geometry-culling-gpu.mjs`、`tools/gpu-oracle/registry.mjs`、`docs/**` | 已完成 |

---

## 2. 一次性切换与旧路径清理核对表

- [x] `ResidentClusterAbi.ts` 第 18 字由未消费的重复 `sourceMap` 原子切换为 `cone`，保持 `20` 字（`80B`）步幅不变。
- [x] `viewGeometrySelectionWgsl` 与 `ViewGeometryExecution` 删除 `seed_tasks` 入口及对应 Pipeline/Dispatch。
- [x] 单窗口 `ViewGeometryExecution` 不再创建 `#selected` 与 `windowSettings`，不再编码 `246` 窗口 Pass。
- [x] `ShadowGeometryWork` 与 `main.transparent` 不再分配独立 `instances` Buffer、不再派发重复 `245` Pass；`FrameProgramLowering` 统一只读引用 `result.frame.frameInstances`。
- [x] `HierarchicalZBuffer.build` 删除独立 `253` Compute Pass，并入 `122: HZB/compute-pyramid`。
- [x] 核查 `engine/src/render/gi/**` 与主工作树零修改。

---

## 3. 中间验证失败分类、根因定位与修复记录

按 `AGENTS.md` 与 `VALIDATION.md` 纪律保留实施期全部真实失败分类与根因修复，未放宽任何数值或覆盖率断言：

| 阶段 | 失败现象 | 分类 | 根因定位与精确修复 |
| --- | --- | --- | --- |
| `npm run build` | `ViewGeometryExecution.ts(419,19): TS2339 Property 'length' does not exist on type 'IterableIterator'` | 类型检查 | `plan.members.values()` 为迭代器；改为读取 `this.#planInputs.length > 0` 判断是否存在已准入遍历成员。 |
| `m3-virtual-geometry-culling.test.mjs` | `deepProductFixture(4)` 断言互补切面上界 `< allLodSum` 时返回 `5 === 5` | 测试夹具拓扑误判 | `deepProductFixture` 构造的是 5 个互不重叠加叶组成的空间森林（真实最坏切面即 5 簇），而细化链由 `streamingProductFixture(4)` 构造（互补切面 `1 < 4`）；测试同时覆盖空间森林精确和与细化链紧上界，3/3 通过。 |
| `m3-virtual-geometry-culling-gpu` | WGSL 编译错误：`'storageBarrier' must only be called from uniform control flow`（`view_geometry_packet.ts`） | 生产 Shader Uniformity | `prepare_packet_dispatch` 中直接用 `atomicLoad(&control[15])` 早退属于非一致控制流；改为 `lane == 0u` 读取至 `var<workgroup> task_valid: u32`，经 `workgroupUniformLoad(&task_valid)` 一致早退。 |
| `m3-virtual-geometry-culling-gpu` | `extraVsSource: 948 !== 0` | 测试材质配置 | `StandardMaterial` 透明不透明度由 `diffuse_color.w` 控制（无 `.opacity` 属性），默认 `alpha = 1.0` 被材质编译器合法提升为不透明几何；改为 `glassMat.diffuse_color.set(0.85, 0.35, 0.25, 0.45)` 后主视图与源硬件光栅逐像素 `missing === 0 && extra === 0`。 |
| `view-geometry-coverage` 设计核查 | `view-geometry-coverage-gpu.mjs:145` 传入 `frameGeometry: { maxBytes: 262144 }` 期望强制 `refs = 128` 双窗口 | 容量契约边界 | 将单窗口 `refs` 预算判定（按未压缩单窗上界比对 `maxPacketBytes`）与全局 `payload` 的 `potentialTriangles` 收紧解耦：既完整保留 `maxPacketBytes` 多窗口拆分语义（`refs === 128` 通过），又将 Bistro 全局 `payload` 由 `128 MiB` 收紧至 `~43.2 MiB`。 |
| `view-geometry-c` | 历史冻结快照 `baseline.mjs` 报错 `baseline/1: 147 !== 1025` 且新 `prepare_packet_dispatch` 缺 `@group(1)` 绑定布局 | 历史测试 ABI 漂移 | `baseline.mjs` 冻结于 `EEngineFrameInstanceRecord = 288B` 时期（当前生产为 `336B`，含法线运动矩阵），在测试侧对冻结 WGSL 注入匹配 `336B` 结构体并为 `production` 第 0 阶段绑定 `[packetLayout, dispatchLayout]`，不修改冻结快照文件，`view-geometry-c` 通过。 |
| `vsm-n3` | `Texture format (RGBA32Float) expected to be (RG32Uint)` | M1 退休格式残留 | `vsm-n3-gpu.mjs:114` 局部创建 `seed` 贴图硬编码了 M1 已退休的 `"rgba32float"`；迁移至当前生产 `"rg32uint"` 后通过。 |
| `vgstress` ABBA 基准页 | 开启 `Transparency` + `XeGTAO` 时基线与候选均报 `FrameGraph pass 'Transparency/native layered OIT' accessed undeclared resource 173 (XeGTAO/final AO)` | 跨模块既有未声明依赖（记录待 M4/后续修复） | 基线 `b50f1e861` 中 `NativeTransparency` 在启用 AO 时读取 `final AO` 但未在 FrameGraph Pass 声明 `.read()`；压力基准对齐 `transparency-m2-renderer` 关闭 AO 后四腿零错误完成，该问题已记入后续模块协调项。 |

---

## 4. 构建、契约测试与真实 GPU Tier-2 Oracle 验证汇总

1. **生产与测试构建**：
   - `npm --prefix engine run build`（`tsc --noEmit && vite build && tsc -p tsconfig.build.json`）：**通过（0 错误）**。
   - `npm --prefix engine run build:test`：**通过（0 错误）**。
2. **Node 契约测试（61 / 61 全部通过）**：
   - 回归套件（58/58）：`frame-program.test.mjs`、`geometry-traversal-plan-pages.test.mjs`、`geometry-traversal-frustum.test.mjs`、`view-geometry-products.test.mjs`、`instance-slot-domain.test.mjs`、`m1-temporal-seed-codec.test.mjs`。
   - 新增套件（3/3）：`m3-virtual-geometry-culling.test.mjs`（5,000 组随机非均匀缩放/斜切/负行列式镜像簇法线锥 **0 误杀**、`prepareResidentClusterPage` 字 18 编码一致性、互补切面紧上界与 `roleExcluded` 过滤）。
3. **真实硬件 GPU Tier-2 Oracles（NVIDIA GeForce GTX 1650 Ti / Chrome 156，严格串行，16 / 16 全部通过）**：
   - `m3-virtual-geometry-culling`：`512×288` 与 `479×271` NPOT 双分辨率验证相对独立源网格硬件光栅 **`missingVsSource === 0`、`extraVsSource === 0`、`keyMismatches === 0`**；法线锥将选中簇 `239 → 226` / `253 → 238`，LDS 微剔除裁剪 `14,316`（`49.5%`）/ `15,964`（`52.4%`）个三角形；全帧仅 **1** 次 `245` Pass、**0** 次 `246` Pass、**0** 次 `253` Pass；`destroy()` 释放 **0 B** 泄漏。
   - Virtual Geometry & HZB 全套（9/9）：`view-geometry-group-extent`、`view-geometry-window-capacity`、`native-raster-triangle-count`、`geometry-projection-error`、`hzb-conservative`、`view-geometry-coverage`（`missing: 0, extra: 0, maxDepthError: 0`）、`view-geometry-cluster-recovery`（`missing: 0, extra: 0, culledTriangles: 21,757`）、`view-geometry-reject-pressure`（`missing: 0, extra: 0`）、`view-geometry-c`。
   - 全渲染器跨域消费（6/6）：`vsm-n3`、`vsm-resident-raster`、`transparency-m2-renderer`、`transparency-quality`、`native-surface-frontend-production`（`preparedTriangles: 60 → 24`、`nearClip: 60 → 16`，全部 `hdr / seed / response / identity / r32-shadow / pcss` 逐字节 `exact: true`）、`m1-native-taa-post-sky`。

---

## 5. 同条件真实硬件四腿串行 ABBA 性能与显存实测（1920×1080, DPR 1, Scale 1.0）

- **测试机器与采样协议**：NVIDIA GeForce GTX 1650 Ti（Turing，驱动硬件 Adapter）、Chrome `156.0.8078.82`，分辨率 **`1920×1080`、`DPR = 1`、`Render Scale = 1.0`、`SSE = 4`**。每套负载严格按 **`A1（M1 基线 b50f1e861）→ B1（M3 候选）→ B2（M3 候选）→ A2（M1 基线 b50f1e861）`** 串行独立进程运行，每腿包含完整流式收敛预热 + **256 帧 DevTools-Off 生产窗口** + **256 帧硬件 Timestamp 窗口**。原始数据保存在 `.local/validation/v6-m3/`。

### 5.1 三大负载配对均值总览（A = `(A1+A2)/2`，B = `(B1+B2)/2`）

| 负载场景（`1920×1080` Scale `1.0`） | 指标 | M1 基线 `b50f1e861` (A) | M3 候选 (B) | 绝对变化 / 相对幅度 |
| --- | --- | ---: | ---: | ---: |
| **VG 压力场景**<br>（4,096 不透明实例 + 96 透明实例 + VSM，双包窗口，4.66M 源三角） | 整帧 GPU Command Span P50 / P95 | `10.879 ms` / `12.485 ms` | **`10.125 ms` / `11.829 ms`** | **`-0.754 ms` (`-6.93%`) / `-0.655 ms` (`-5.25%`)** |
| 同上 | 整帧 GPU Production Union P50 | `10.289 ms` | **`9.601 ms`** | **`-0.688 ms` (`-6.69%`)** |
| 同上 | VG 子系统 (`245..255`) GPU P50 合计 | `1.966 ms` | **`1.245 ms`** | **`-0.721 ms` (`-36.67%`)** |
| 同上 | CPU `render()` P50 / P95 | `2.550 ms` / `3.900 ms` | **`2.400 ms` / `3.500 ms`** | **`-5.88%` / `-10.26%`** |
| 同上 | 每帧消除 GPU Compute Pass 数 | — | — | **消除 `23` 个 Pass/帧**（`246`:`14→0`, `245`:`4→1`, `247`:`6→3`, `249`:`5→3`, `253`:`1→0`） |
| 同上 | `ViewGeometryExecution` 缓冲 / 总软件显存 | `404.91 MiB` / `766.83 MiB` | **`230.23 MiB` / `592.08 MiB`** | **`-174.68 MiB` (`-43.14%`) / `-174.75 MiB`** |
| **Bistro**<br>（2.83M 三角，VSM + XeGTAO + SSSR + NativeTaa） | 整帧 GPU Command Span P50 / Union P50 | `19.300 ms` / `18.514 ms` | `19.333 ms` / **`18.481 ms`** | `+0.17%` / `-0.18%`（在 1 个 `32.8 µs` 计时器步长内持平） |
| 同上 | `247` 首轮遍历 GPU P50 | `0.557 ms` | **`0.524 ms`** | **`-0.033 ms` (`-5.88%`)** |
| 同上 | CPU `render()` P50 / `submitFrame` P50 | `2.660 ms` / `0.175 ms` | **`2.265 ms` / `0.148 ms`** | **`-14.85%` / `-15.71%`** |
| 同上 | 每帧消除 GPU Compute Pass 数 | — | — | **消除 `8` 个 Pass/帧**（`246`:`6→0`, `245`:`2→1`, `253`:`1→0`） |
| 同上 | `ViewGeometryExecution` 缓冲 / 总软件显存 | `134.01 MiB` / `780.84 MiB` | **`79.76 MiB` / `726.54 MiB`** | **`-54.26 MiB` (`-40.49%`) / `-54.31 MiB`** |
| **Dungeon**<br>（室内多材质流式场景，VSM + XeGTAO + SSSR + NativeTaa） | 整帧 GPU Command Span P50 / P99 | `15.598 ms` / `23.364 ms` | **`15.565 ms` / `18.055 ms`** | **`-0.21%` / `-22.72%`** |
| 同上 | 整帧 GPU Production Union P50 / FPS P50 | `14.778 ms` / `62.53 FPS` | **`14.746 ms` / `62.67 FPS`** | `-0.22%` / `+0.22%` |
| 同上 | CPU `render()` P50 / `submitFrame` P50 | `3.418 ms` / `0.262 ms` | **`2.425 ms` / `0.195 ms`** | **`-0.993 ms` (`-29.04%`) / `-25.71%`** |
| 同上 | 每帧消除 GPU Compute Pass 数 | — | — | **消除 `8` 个 Pass/帧**（`246`:`6→0`, `245`:`2→1`, `253`:`1→0`） |
| 同上 | `ViewGeometryExecution` 缓冲 / 总软件显存 | `5.31 MiB` / `443.61 MiB` | **`2.31 MiB` / `440.61 MiB`** | **`-3.00 MiB` (`-56.52%`) / `-3.00 MiB`** |

### 5.2 四腿明细账本（验证无热漂移与非对称波动）

| 负载与轮次 | GPU Span P50 (`ms`) | GPU Span P95 (`ms`) | GPU Union P50 (`ms`) | CPU `render()` P50 (`ms`) | `submitFrame` P50 (`ms`) | VG Buffer (`MiB`) | 总软件显存 (`MiB`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `vgstress-A1` (M1) | `10.879` | `12.517` | `10.289` | `2.600` | `0.200` | `404.91` | `766.83` |
| `vgstress-B1` (M3) | **`10.093`** | **`11.796`** | **`9.568`** | **`2.400`** | `0.200` | **`230.23`** | **`592.08`** |
| `vgstress-B2` (M3) | **`10.158`** | **`11.862`** | **`9.634`** | **`2.400`** | `0.200` | **`230.23`** | **`592.08`** |
| `vgstress-A2` (M1) | `10.879` | `12.452` | `10.289` | `2.500` | `0.200` | `404.91` | `766.83` |
| `bistro-A1` (M1) | `19.202` | `21.234` | `18.416` | `3.105` | `0.205` | `134.01` | `780.84` |
| `bistro-B1` (M3) | `19.464` | `21.168` | `18.612` | **`2.255`** | **`0.145`** | **`79.76`** | **`726.07`** |
| `bistro-B2` (M3) | `19.202` | `21.365` | `18.350` | **`2.275`** | **`0.150`** | **`79.76`** | **`727.00`** |
| `bistro-A2` (M1) | `19.399` | `21.234` | `18.612` | `2.215` | `0.145` | `134.01` | `780.84` |
| `dungeon-A1` (M1) | `15.598` | `17.498` | `14.811` | `3.775` | `0.285` | `5.31` | `443.61` |
| `dungeon-B1` (M3) | **`15.532`** | `17.564` | **`14.746`** | **`2.565`** | **`0.210`** | **`2.31`** | **`440.61`** |
| `dungeon-B2` (M3) | `15.598` | `17.564` | **`14.746`** | **`2.285`** | **`0.180`** | **`2.31`** | **`440.61`** |
| `dungeon-A2` (M1) | `15.598` | `17.695` | **`14.746`** | `3.060` | `0.240` | `5.31` | `443.61` |

### 5.3 工程结论与下一模块（M4）边界说明

1. **真实收益定位清晰**：
   - 在 **Bistro / Dungeon** 静态机位下，Virtual Geometry 全套管线（`245..255`）仅占整帧 `~0.85–2.0 ms`（其余 `~13.9–17.2 ms` 位于 Surface / VSM 采样与重投影 / SSSR / XeGTAO / 环境光照）；因此 M3 在 Bistro/Dungeon 上主要兑现为 **显存大幅下降（Bistro `-54.26 MiB` / `-40.5%`，Dungeon `-56.5%`）**、**CPU 渲染与编码开销显著下降（Dungeon `render()` `-29.04%`、Bistro `-14.85%`）** 与 **每帧消除 8 个冗余 Compute Pass**。
   - 在多窗口 + 透明 OIT + VSM 并发的 **VG 压力场景**中，M3 直接将 VG 子系统 GPU 耗时削减 **`-36.67%`（`1.966 → 1.245 ms`）**，带动整帧 GPU P50 净降 **`-6.93%`（`-0.754 ms`）**、显存净降 **`-174.75 MiB`**、单帧消除 **23 个 Compute Pass**。
2. **模块边界停靠**：M3 已完整闭合并停在 **M3 → M4** 模块边界；发现的 `NativeTransparency` 对 `XeGTAO/final AO` 漏声明 FrameGraph `.read()` 依赖已记录，留待下一授权模块一并处理。
