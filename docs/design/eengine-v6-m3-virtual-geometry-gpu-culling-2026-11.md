---
id: eengine-v6-m3-virtual-geometry-gpu-culling-2026-11
state: history
verifies:
  files:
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
---

# EEngine V6 性能重构：模块 M3（Virtual Geometry GPU-Driven 锥体/微三角剔除、无种子直接选择与多域执行收敛）技术设计

## 1. 背景、问题定义与模块边界

### 1.1 在 V6 路线中的位置与输入基线

在模块 M1（`b50f1e86`，单 Pass `NativeTaaRuntime`、`rg32uint` `TemporalSeed`、终端后处理融合与晴空 IBL 分帧）闭合后，`1920×1080`、`DPR 1`、`Render Scale 1.0` 原生路径在 GTX 1650 Ti 4GiB 上的整帧 GPU Command P50 已由 Bistro `23.069 ms` 降至 `19.333 ms`、Dungeon 由 `19.431 ms` 降至 `15.598 ms`，可执行 Pass 由 `46` 降至 `32`。

对 `b50f1e86` 生产源码、M1 资源账本原件（`.local/validation/v6-m1/abba-report.json`）及大规模森林几何审计原件（`tools/pine-forest-pipeline/results-2026-11-16/gpu-geometry-cost.json`）的联合核查暴露出 **Virtual Geometry（G5）前端选择、索引包生成、多执行域实例复制与窗口调度** 的五大结构性税源：

1. **零 Cluster 法线锥剔除与零微三角形 Compute 剔除（`culledTriangles === 0`）**：
   - `viewGeometrySelectionWgsl::select_groups` 仅测试 Cluster AABB 视锥与 AABB HZB，完全没有 Cluster 法线锥背面剔除；背向相机的单面建筑/地形/器物 Cluster 仍执行 `resident_bank` 细化头读取、8 角点 HZB 投影采样，并进入全局 `ViewClusterQueue` 与 `emit_indexed_packet`。
   - `viewGeometryPacketWgsl::emit_indexed_packet` 对每个选中 Cluster 启动 64 线程组，却将 **100% 原始三角形无差别写入全局索引缓冲**（Pine Forest 单帧写出 `128,986,231` 个三角形，`culledTriangles = 0`），迫使硬件顶点着色器对所有背面、视锥外、零面积及落在像素中心之间的亚像素微三角形重复抓取 `ResidentCluster`（80B）与 `SoA4` 顶点流并进入固定功能装配。
2. **`ViewGeometryExecution` 全 LOD 累加上界导致的巨型 `128 MiB` 索引包显存膨胀**：
   - M1 Bistro 实测账本显示 `ViewGeometryExecution` 独占 **`140,504,992 B`（`134.00 MiB`，48 个 Buffer）**，超越所有纹理/时域/反射单个瞬态 Owner 成为 Bistro 最大 Buffer 占用者，其中仅 `View reusable indexed packet` 一项即占 **`128.000 MiB`（`134,217,728 B`）**。
   - 根因在于 `geometryTraversalClusterUpperBound` 将资产所有 LOD 层级（`LOD0 + LOD1 + ...`）的 Cluster 数简单相加，使 Bistro `potentialRefs` 越过 `32,768` 翻倍至 `65,536`，随后 `viewGeometryCapacity` 又按每 Cluster 满载 `128` 三角形硬算 `8,388,608 × 16B = 128 MiB`——而 Bistro 全部 1,591 个实例源资产总面数仅 `2,829,226` 面，任何合法互补 DAG 切面更不可能超过源面数上界。
3. **`seed_tasks` 冗余全局拷贝与 HZB 恢复阶段按最坏容量空转派发**：
   - `begin_packet_selection` 已把实际输入数（恢复阶段为 `min(rejected_count, rejectionCapacity)`）写入 `dispatch_arguments[0..2]`，但 `ViewGeometryExecution.selectBatches` 随后仍对 `seed_tasks` 从 CPU 直接按固定上限 `Math.ceil((recovery ? batch.rejectionCapacity : batch.count) / 64)` 派发线程组，把不可变种子或 `rejected` 记录拷入队列槽 0，紧接着第 0 波 `select_nodes` 又将其读回。当 `rejected == 0` 时恢复阶段仍按最坏容量启动大批空线程组。
4. **单窗口场景冗余双队列/窗口拷贝 Pass、多窗口场景 `356` 次独立控制 Pass 与光栅逐路由编码税**：
   - 在 Bistro、Dungeon、Sponza 等 `windows === 1` 的常规场景中，`this.#selected` 与 `this.refs` 容量完全相等，却仍双份分配并每批额外开启 `publish_window` 与 `commit final window completion` Compute Pass（每帧主视图初遍、恢复遍与阴影遍共 6 次 `246` Pass）。
   - 在多窗口大规模场景（Pine Forest `136 × 2 = 272` 窗口）中，每个空窗口均独立开启 `246` 控制 Pass 并由 `prepare_packet_dispatch` 反复清零整块 `packetControl`；`Geometry/indexed raster` 则在每个窗口内逐路由循环调用 `setPipeline`、`setBindGroup(0..3)` 与 `drawIndexedIndirect`，未使用不可变 `GPURenderBundle`。此外 `HierarchicalZBuffer.build` 在 `final HZB` 中将条件参数生成拆为独立 Pass `253`。
5. **同相机视图 `Opaque` / `Transparent` / `Shadow` 三份 `FrameInstances`（`336B/实例`）重复分配与透明几何每帧 6× 重复 BVH 遍历**：
   - `main.transparent` 与 `ShadowGeometryWork` 均绑定与 `main` 完全相同的 `camera`、`scene.instances` 与 `runtime.activeSlots`，却各自分配一份 `highWaterCount × 336B` 的 `instances` Buffer（Pine Forest 规模下每份 `663 MiB`）并各自重复执行 `245: Geometry/frozen instance transforms`；同时非 HZB 视图（`!raster` 与 `transparent`）仍分配并每帧清零无消费者的 `#rejects` Buffer。
   - 开启透明路径时，`VsmReceiverDemandPass`、`LocalLightWorkGenerator`、`cloudDemand` 与 `NativeTransparency`（`insert`、`shade`、`temporal` 三阶段）在同一帧内对同一透明视图重复执行 **6 次完整 GPU BVH 遍历** 与 **3 次完整索引包构建**，且未按实例角色标志过滤非透明种子。

本文档定义 **模块 M3** 的唯一生产目标架构、固定开源来源映射、ABI 边界、生命周期与 Cost Cards；施工状态、失败定位与实测配对数据唯一归属执行计划 [eengine-v6-m3-virtual-geometry-gpu-culling-execution-2026-11.md](../implementation/eengine-v6-m3-virtual-geometry-gpu-culling-execution-2026-11.md)。

---

### 1.2 画质分级、约束红线与非目标

- **画质等级：严格 `Q0`（零可观察画质改变、零像素覆盖丢失）**：
  - 本模块所有剔除判据（Cluster 法线锥背面剔除、齐次 6 平面视锥剔除、屏幕空间精确背面/零面积剔除、含 `1/128 px` 子像素保护裕度的像素中心包围盒剔除）均对硬件固定功能光栅化规则（`frontFace: "ccw"`、`cullMode: "back" | "none"`、Reverse-Z `[0, 1]`、像素中心 `(k + 0.5, m + 0.5)`）严格数学保守：相对于未开启微剔除的硬件直接光栅化，保证 `missingPixels === 0`、`extraPixels === 0`。
  - 静态互补 DAG 切面上界仅收紧过度保守的缓冲预留尺寸，不改变 `SSE = 4`（或调用方指定阈值）、不截断队列、不跳过缺页 `GeometryPageDemandV1` 反馈。
- **历史失败护栏与非目标（Non-Goals）**：
  - **严禁恢复已终止的 World/View 逐像素实例间接寻址或 `128B` 热行试验**（见 `cb5cc5a08` 终止记录）：`NativeSurface`、`OpaqueDirectionalLight`、`SSSR` 等所有下游像素/顶点消费者继续直接按下标读取平坦 `EEngineFrameInstanceRecord`（`336B`），零新增逐像素间接层。
  - **严禁重 Cook 既有离线资产包**：不修改磁盘 `OEGPACK5` / `Query4` / `Release V2` 二进制格式，Bistro、Dungeon、Sponza、Pine Forest、Zorah 既有资产包原字节直接运行。
  - **严禁触碰 GI 子系统**（`engine/src/render/gi/**` 零改动，保障并行 GI V3 开发无冲突合流）。
  - **严禁引入同帧 GPU→CPU→GPU 读回控制或独立 `queue.submit`**。

---

## 2. 开源成熟算法核查与来源映射（Pinned Donors）

1. **`zeux/meshoptimizer` Cluster 法线锥构建与球体保守背面测试**（仓库已内置固定 commit `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`，许可证 `MIT`，已核读本地 `engine/tools/asset-core/vendor/meshoptimizer/meshletutils.cpp` 第 22–274 行与 `meshoptimizer.h` 第 781–823 行）：
   - **核实的完整阶段**：
     1. 遍历 Cluster 全部三角形计算面积向量与单位法线 $n_t$（跳过 `area == 0` 退化面；若有效面数为 0 则返回全零退化锥）。
     2. 用 3 轴极值对初始直径 + Ritter 迭代包围球（`computeBoundingSphere(..., axis_count = 3)`）求解单位法线点集的最小包围球心，归一化得到最优法线锥轴 `axis`（$\|a\| = 1$）。
     3. 计算最小点积 $\text{mindp} = \min_t (n_t \cdot a) = \cos(\alpha)$；当 $\text{mindp} \le 0.1$（法线锥张角 $\ge 168^\circ$，接近半球）时判定锥无效（`cone_cutoff_s8 = 127`），避免无收益测试与数值退化。
     4. 计算视角拒绝阈值 $\text{cone\_cutoff} = \sqrt{1 - \text{mindp}^2} = \sin(\alpha)$，将 `axis` 量化为 `8-bit SNORM`（`round(x * 127)`），计算三轴最大量化绝对误差 $|e_0| + |e_1| + |e_2|$ 并向上取整：`cone_cutoff_s8 = min(127, int(127 * (cone_cutoff + e0 + e1 + e2) + 1))`。
     5. 运行时球体无奇点保守透视背面判据（`meshoptimizer.h:810`）：对包含 Cluster 全部顶点的包围球 $(C, R)$ 与视点 $E$，当 $(C - E) \cdot \text{axis} \ge \text{cutoff} \cdot \|C - E\| + R$ 时整簇三角形严格背向视点。
   - **本地定位（忠实算法移植 + 本地仿射/镜像空间适配）**：
     - 将 `computeBoundingSphere`（3 轴法线球）与 `computeClusterBounds` 的法线锥轴/阈值/量化误差补偿完整移植至 `ResidentClusterAbi.ts::computeResidentClusterCone`，由 `ResidentClusterPage.ts::prepareResidentClusterPage` 在页面冷准入/流式解码阶段一次性生成，编码进既有 20 字 `ResidentCluster` 的第 18 字 `cone: u32`（替代此前与第 8 字 `cluster` 完全重复且全库零读取的 `source_map` 字段，**GPU 描述符维持 `80B` 零膨胀，零资产重 Cook**）。无效/退化锥编码为 `0u`（天然兼容全零初始化的合成测试夹具）。
     - **非均匀缩放与镜像实例精确代数适配**：利用 `EEngineFrameInstanceRecord` 已预计算的代数余子式列 `normal_x.xyz, normal_y, normal_z.xyz` 与行列式 $\det(A) = \text{normal\_x.w}$，通过 $E_{\text{obj}} = \frac{1}{\det(A)} \text{cof}(A)^T (E_{\text{world}} - T)$（仅 3 次点积 + 1 次倒数）将相机视点精确变换回模型局部空间。因 `emit_indexed_packet` 在 $\det(A) < 0$ 时交换索引绕序，局部空间与世界空间满足恒等式 $(x - E_{\text{world}}) \cdot N_{\text{world}} = |\det(A)| (p - E_{\text{obj}}) \cdot N_{\text{obj}}$，从而对任意非均匀缩放、剪切和负行列式镜像实例严格保持背面符号不变；并对 `s8` 轴长上界 $\le 1 + \sqrt{3}/127$ 施加 $R \cdot (1.015 + \text{cutoff})$ 保守裕度。

2. **`zeux/niagara` 与 Graham Wihlidal Compute 微三角形剔除**（参考 `zeux/niagara` `MIT` `src/shaders/meshlet.mesh.glsl` 屏幕空间背面/零面积/亚像素剔除组织，及 Graham Wihlidal GDC 2016 *Optimizing the Graphics Pipeline with Compute*；齐次行列式符号不变性复用本地 `winner_interpolation.ts`）：
   - **本地定位（算法参考 + WebGPU 保守数值实现）**：
     - 在 `view_geometry_packet.ts::emit_indexed_packet`（`@workgroup_size(64)`）中利用 `2 KiB` `var<workgroup> wg_clip: array<vec4f, 128>` 协作预取并投影 Cluster 唯一顶点（每线程至多 2 个顶点），消除同簇共享顶点的重复矩阵乘法与 Bank 读取。
     - 对每条三角形（经镜像绕序修正后为 $(c_0, c_1, c_2)$）执行三层严格保守 `Q0` 过滤：
       1. **齐次 6 平面视锥与眼后剔除**：若三顶点同时落在任一裁剪半空间外（$x < -w - g$, $x > w + g$, $y < -w - g$, $y > w + g$, $z < -g$, $z > w + g$，其中相对浮点裕度 $g_i = 1.5 \times 10^{-5}(|x_i| + |y_i| + |z_i| + |w_i|)$，或三顶点均 $w_i \le 0$），由于凸组合保持线性不等式，裁剪后多边形严格为空。
       2. **屏幕空间精确背面与退化面剔除**：当 $w_0, w_1, w_2 > 10^{-6}$ 时投影至 WebGPU Y-down 帧缓冲像素坐标 $p_i$，计算有向面积量 $D = (p_1.x - p_0.x)(p_2.y - p_0.y) - (p_2.x - p_0.x)(p_1.y - p_0.y)$。按 WebGPU 规范 §23.4.3（`frontFace: "ccw"` 正面满足 $D < 0$），单面材质（`!double_sided`）在 $D \ge 10^{-5} S_{\text{edge}}$ 时剔除；双面材质仅在精确零面积退化时剔除。
       3. **无舍入歧义的保守亚像素像素中心剔除**：克服 `niagara` 注释指出的 `round()` 偶舍入边界偏差，改用硬件 8-bit 子像素栅格裕度 $\delta = \frac{1}{128} + 2 \times 10^{-6} \max(|p_{\min}|, |p_{\max}|)$ 扩张像素包围盒 $[b_{\min}, b_{\max}]$：当包围盒完全落在 `[0, viewport]` 外，或满足 $\lceil b_{\min}.x - 0.5 \rceil > \lfloor b_{\max}.x - 0.5 \rfloor \lor \lceil b_{\min}.y - 0.5 \rceil > \lfloor b_{\max}.y - 0.5 \rfloor$ 时，区间内严格不存在任何整数 $k$ 使得像素中心 $k + 0.5 \in [b_{\min}, b_{\max}]$，安全剔除。

3. **仓库既有 Nyx / Solstice / G5 互补 DAG 证明内核复用**（`GeometryTraversalBounds.ts`、`view_geometry_selection.ts`、`HierarchicalZBuffer.ts`）：
   - 保持既有单遍层级间接派发、页需求优先级累加、HZB 失败开放（fail-open）恢复及 NPOT 保守 HZB 归约数学不变，仅消除冗余种子阶段、多余窗口/条件 Pass 与跨执行域重复缓冲。

---

## 3. 详细架构与数据流设计（U1 ～ U4 生产闭包）

```mermaid
flowchart TD
  subgraph ColdPrep["冷路径 / 流式页准入 (0 B/frame)"]
    G5Page["OEGPACK5 解码页\n(SoA4 Position + u8 Tri)"] -->|"U1: computeResidentClusterCone"| ResHeap["ResidentClusterHeap (80B/cluster)\nword 18 = packed s8 cone (0B 膨胀)"]
  end

  subgraph ViewShared["U4: 同相机视图共享实例快照与角色过滤"]
    GpuScene["GpuScene (source 176B)\n+ activeSlots"] -->|"仅 Opaque 主域每帧 1 次\n245: frozen instances"| SharedInst["共享 FrameInstances (336B)\nOpaque Write -> Transparent/Shadow Read"]
    CpuPlan["GeometryTraversalPlanPages\n+ U2 静态互补 DAG 切面上界\n+ U4 角色标志过滤 (Opaque/Trans/Shadow)"] --> Seeds["紧凑角色种子\n(排除跨角色无效实例)"]
  end

  subgraph SelectionStage["U1 + U3: 无种子直接选择与单窗口直写"]
    Seeds -->|"wave 0 直读种子\n删除 seed_tasks"| SelectNodes["247/248: select_nodes (Indirect)\nrecovery 0-reject -> 0 workgroups"]
    SharedInst --> SelectNodes
    SelectNodes --> SelectGroups["select_groups (64-lane)\n+ U1 局部空间法线锥背面剔除\n(先于 Bank 细化读与 8 角点 HZB)"]
    ResHeap --> SelectGroups
    SelectGroups -->|"singleWindow: 直写 refs\n删除 #selected 与 246 Pass"| Refs["ViewClusterQueue (refs)"]
  end

  subgraph PacketRasterStage["U2 + U3: LDS 微三角剔除与 RenderBundle 光栅"]
    Refs --> Packet["249: view_geometry_packet\n- 空窗口 control[15] O(1) 跳过\n- 2KB LDS 唯一顶点投影\n- 视锥 + 背面 + 1/128px 像素中心微剔除"]
    Packet -->|"紧密三角形容量 (-84.5 MiB Bistro)\n存活索引 + drawIndexedIndirect"| Bundle["255: Indexed Packet Raster\n预录制 GPURenderBundle 一键重放"]
    Bundle --> VisDepth["VisibilityKey (rg32uint) + Depth (depth32float)"]
    VisDepth -->|"U3: 融合条件参数进 122 Pass"| HZB["HierarchicalZBuffer"]
  end
```

### 3.1 U1：`ResidentCluster` 零膨胀法线锥与无种子间接遍历（`ResidentClusterAbi.ts`、`ResidentClusterPage.ts`、`view_geometry_selection.ts`）

- **`ResidentCluster` ABI 第 18 字重定义为 `cone: u32`**：
  - 偏移表 `RESIDENT_CLUSTER_OFFSETS.cone = 18`（总长保持 `RESIDENT_CLUSTER_WORDS = 20` / `80B`）。
  - 低 24 位依次存放 `cone_axis_s8[0..2]`（二补码 `i8`），高 8 位存放 `cone_cutoff_s8`（`[0, 126]`）；退化簇、张角 $\ge 168^\circ$（`mindp <= 0.1`）或未初始化簇统一写 `0u`。
  - 在 `select_groups` 中，仅当 `view.orthographic.y <= 0.5 && (instance.source.flags & 16u) == 0u && abs(instance.normal_x.w) > 1e-12` 时计算每组一次的局部视点 `eye_obj`，随后对 `cluster.cone != 0u` 的簇先执行锥体测试；被拒簇不读取 `resident_bank` 细化头、不访问 HZB、不写入 `rejected_mask`（避免在当前帧 HZB 恢复遍中被无意义重测）。
- **删除 `seed_tasks` Pipeline 与全局种子搬运**：
  - 在 `TraversalTasks.header[4]` 记录当前波次 `wave`（`begin_packet_selection` 置 `0u`，`advance_wave` 原子自增 `1u`）。
  - `select_nodes` 在 `wave == 0u` 时直接按 `selection.batch.w` 从不可变种子区 `tasks.records[selection.tasks.y + selection.batch.x + task]` 或恢复拒绝区 `rejected[selection.reject.x + task * 8u]` 读取种子；`wave > 0u` 读取双缓冲队列 `tasks.records[phase * selection.tasks.x + task]`。
  - 所有波次 `0..batch.maxDepth - 1` 统一由 `dispatchWorkgroupsIndirect(this.#dispatchArguments, 0)` 驱动：恢复遍 `rejected == 0` 时第 0 波直接为 `(0, 1, 1)`，彻底消除空恢复遍的固定容量线程组启动。

### 3.2 U2：Compute LDS 微三角形剔除与静态互补切面包定容（`view_geometry_packet.ts`、`GeometryTraversalPlan.ts`、`ViewGeometryAbi.ts`）

- **`PacketSettings` 保留 `32B` 布局零破坏扩展**：
  - 复用 `settings.payload.z` 打包视口宽高 `(viewportWidth & 0xffff) | ((viewportHeight & 0xffff) << 16)`：当 `payload.z == 0u`（独立低层拓扑单测 `native-raster-triangle-count`）时自动旁路几何屏幕微剔除，保持纯拓扑映射断言兼容；生产 `ViewGeometryExecution` 写入真实内部视口尺寸启用完整微剔除。
  - 复用 `settings.payload.w` 传递 `triangleCapacity`（`0u` 回退 `capacity.x * 128u`），由 `prefix_packet_bins` 精确校验三角形总容量上界。
- **`emit_indexed_packet` 协作顶点预取与单次原子存活写出**：
  - 64 线程协作计算 `vertices <= 128` 个局部顶点的 `object_to_clip * pos` 存入 `wg_clip[128]`（`2,048 B` LDS），`workgroupBarrier()` 后每线程测试至多 2 个三角形，通过 `wg_survive` 统计簇内存活数 `surviving`。
  - 线程 0 将被剔除数 `triangles - surviving` 累加至 `control[4]`（最终汇总入 `ViewGeometryControl.culled_triangles`）；仅当 `surviving > 0u` 时对目标材质 Bin 执行单次 `atomicAdd(&control[at + 5u], surviving)` 预留紧凑写出区间。整簇全部剔除时 `surviving == 0u`，零全局原子竞争、零索引缓冲写入。
- **空窗口 `control[15]` 幂等跳过**：
  - `ViewGeometryExecution.begin()` 将 `packetControl` 第 15 字置 `0u`；`prepare_packet_dispatch` 当检测到 `count == 0u && status == 0u && control[15] == 1u` 时直接单线程设置零间接参数并返回，省去多窗口场景中大量空窗口对整块 `packetControl` 的循环清零与屏障。
- **静态全驻留互补 DAG 切面上界（消除 Bistro `84+ MiB` 虚高预留）**：
  - 在 `GeometryTraversalPlan.ts` 的 `forestBounds(descriptor)` 中复用 `GeometryTraversalBounds.ts` 同构的单调误差球完备性判据与自底向上互补切面递推 $\text{cut}(g) = \text{leaf}(g) + \sum_{f} \max(\text{coarse}_{g \to f}, \text{cut}(f))$，分别计算全页就绪条件下的静态簇切面上界 `cutClusters[asset]` 与静态三角形切面上界 `cutTriangles[asset]`（不满足单调包围球见证的外部资产保守回退全 LOD 精确总和）。
  - `viewGeometryCapacity(refs, bins, provoking, maxTriangles)` 按 `min(refs * 128, align128(maxTriangles))` 分配索引与原始图元载荷，使 Bistro `View reusable indexed packet` 从 `128.00 MiB` 精确收敛至真实切面上界（约 `43.5 MiB`），且绝不触发截断或额外分窗。

### 3.3 U3：单窗口直写、多窗口控制融合、`GPURenderBundle` 预录制与条件 HZB 合流（`ViewGeometryExecution.ts`、`HierarchicalZBuffer.ts`）

- **单窗口静态直写快路径（`#directRefs`）**：
  - 当构造期静态满足 `potentialRefs <= this.capacity.refs && potentialNodes <= this.#nodeCapacity` 时，`batches.length` 在该实例全生命周期恒 `<= 1` 且 `windows === 1`。此时不分配 `#selected`、`windowSettings` 与 `#windowGroups`，`selectionGroup` 直接绑定 `this.refs` 作为输出队列，彻底删除单窗口场景每帧全部 `246` 窗口拷贝/收尾 Compute Pass。
- **多窗口控制融合与恢复窗口紧上界**：
  - 当 `!#directRefs` 且 `raster === true` 时，将 `finish_window` 与 `publish_window` 并入 `encodePacket`（Scope `249`）同一 Compute Pass 开头（WebGPU Compute 使用域按每次 Dispatch 独立划分，完全合法），并在 `publish_window` 中当窗口内元素数为 0 时跳过循环；恢复遍窗口数收紧为 `Math.max(1, Math.ceil(Math.min(batch.upperBound, batch.rejectionCapacity * 128) / this.capacity.refs))`。
- **光栅路由常量合并与 `GPURenderBundle` 预录制**：
  - 将 `createRoutes` 中原本每条路由独立分配的 `16B` `"Packet raster route"` Buffer 合并为单块 `256B` 对齐 Uniform Buffer，并在构造期一次性录制 `GPURenderBundle`（包含 `setIndexBuffer` 与全部路由的 `setPipeline`、`setBindGroup`、`drawIndexedIndirect`），帧内 `encode()` 直接执行 `draw.executeBundles(this.#rasterBundles)`。
- **`begin()` 零 GC 复用与 `HierarchicalZBuffer` 单 Pass 合流**：
  - `ViewGeometryExecution.begin()` 复用持久 `Uint32Array` / `Float32Array` 视图，消除每帧 TypedArray 与 JS 数组分配。
  - `HierarchicalZBuffer.build` 在传入 `recoveredGeometry` 时将 `CONDITIONAL_PIPELINE` 并入 `122: HZB/compute-pyramid` 同一 Compute Pass 首条 Dispatch（删除独立 Pass `253`），并对未变化的尺寸参数跳过 `writeBuffer`。

### 3.4 U4：同视图 `FrameInstances` 共享、角色种子过滤与透明单次评估（`ViewGeometryExecution.ts`、`ShadowGeometryWork.ts`、`FrameProgramLowering.ts`、`VisibilityFeature.ts`）

- **同相机视图唯一 `FrameInstances` Writer**：
  - 主视图 `main`（`role === "opaque"`, `raster === true`）唯一持有并写入 `instances`（`highWaterCount × 336B`），记录当帧 `currentGeneration`。
  - `main.transparent` 与 `ShadowGeometryWork.execution` 通过构造参数借用 `main.instances`，不再分配各自的 `instances`、`#instanceSettings`、`#instanceGroup`，也不再编码重复的 `245: Geometry/frozen instance transforms` Pass；`FrameProgramLowering` 中阴影与透明阶段改为只读依赖 `result.frame.frameInstances`。
- **非 HZB 视图零拒绝区浪费**：
  - 当 `!this.raster || this.role === "transparent"` 时，`#rejects` 仅分配最小合法 `16B` 占位（`rejectionCapacity = 0`）并跳过每帧 `encoder.clearBuffer`。
- **CPU 提交快照角色过滤与透明帧内单次求值缓存**：
  - 在 `configureTraversal` 处理 `mutationSerial` 或视锥变更时，核对 `GpuScene.geometryTraversalRecords` 中各实例已准入的 `flags`：对不满足 `Active`、`requiredFlags` 或命中 `excludedFlags` 的实例标记 `roleExcluded = true`，`geometryTraversalPlan` 直接跳过其种子发射；一旦 `GpuScene` 发生材质/可见性/增删变更，`mutationSerial` 递增立即触发重验，命令中止（`onAborted`）回退 `#certificateRevision = -1`。
  - 对 `role === "transparent"` 且 `#directRefs === true` 的透明执行器，按 `frame.generation` 记录 `#selectedGeneration` 与 `#packetGeneration`：同一帧内 `VsmReceiverDemandPass`、`LocalLightWorkGenerator`、`cloudDemand` 与 `NativeTransparency` 多阶段共享首次生成的 `this.refs`、`this.payload` 与 `this.packetControl`，将每帧 **6 次透明 BVH 遍历收敛为 1 次、3 次透明索引包构建收敛为 1 次**。

---

## 4. 被否决的替代方案（Discarded Alternatives）

| 候选方案 | 否决原因与源码/成本依据 |
| --- | --- |
| 恢复 World/View 实例表拆分或 `128B` 热行间接寻址 | 历史 `cb5cc5a08` 已实证：虽然缩小每视图实例快照字节，但使 `NativeSurface`、`OpaqueDirectionalLight`、`SSSR` 等全屏 207 万像素消费者每像素增加间接寻址与分散缓存行读取，导致 Bistro 整帧回退。本轮改为同视图 `Opaque / Transparent / Shadow` 共享同一份平坦 `336B` `main.instances`，零逐像素开销即可消除 2 份重复实例表与 2 次投影 Pass。 |
| 修改 `OEGPACK5` 磁盘格式烘焙离线法线锥 | 需要重 Cook Bistro、Dungeon、Sponza、Pine Forest、Zorah 全部大型离线资产包并破坏既有版本兼容。在 `ResidentClusterPage.ts` 页加载冷路径计算 `meshoptimizer` 法线锥并放入 `ResidentCluster` 既有未用字 18，帧内成本完全相同且零重 Cook、零字节增长。 |
| `HierarchicalZBuffer` 改为 `32×32` SPD 单次跨 4 层 LDS 归约 | 核查 `hzb_reduce.ts` 发现 `960×540 -> 480×270 -> 240×135 -> 120×67` 等奇数 NPOT 层级依赖 `coverage_first / coverage_end` 的重叠 3-tap 区间采样以维持严格反向 Z 下界；非重叠 `2×2` SPD 会跨块漏采样破坏 `hzb-conservative` 保守遮挡不变量，故保留逐层精确核，仅合并条件参数 Pass。 |
| 在 `emit_indexed_packet` 中对前帧 HZB 做无记录逐三角形遮挡剔除 | 若在初遍丢弃三角形却不写入三角形级恢复掩码，运动揭遮挡帧会产生 1 帧漏绘孔洞（违背 `Q0`）；而保存百万三角形恢复掩码又引入高额带宽与第二遍开销。因此三角形级仅执行无状态精确视锥、背面与像素中心微剔除。 |

---

## 5. Cost Cards（成本、盈亏平衡与上下界分析）

### 5.1 U1 + U2：Cluster 法线锥剔除 + Compute LDS 微三角形剔除 + 互补切面定容

| 维度 | DELETE（删除成本） | ADD（新增成本） | NET（净变化） |
| --- | --- | --- | --- |
| **常驻/瞬态显存** | Bistro `payload` `128.00 MiB` → 静态互补切面定容 `~43.5 MiB`（`-84.5 MiB`）；`refs` / `ShadowMeshletBounds` 同步收紧 | `ResidentCluster` 复用第 18 字（`0 B`）；`emit_indexed_packet` 新增 `2,052 B` Workgroup LDS（`0 B` VRAM） | **Bistro `-85 ~ -87 MiB`**；大场景零膨胀 |
| **Dispatch / Pipeline** | 每批初遍与恢复遍各删 1 次 `seed_tasks` Dispatch（共 `-2 × batches` 次）；恢复遍 `rejected == 0` 时第 0 波降为 0 线程组 | `0` 新增 Pass、`0` 新增 Dispatch | **`-2 × batches` Dispatches** |
| **访存与光栅负载** | 1. 锥体剔除簇跳过细化头读取、8 角点 HZB 采样与 `emit_indexed_packet`。<br>2. 微剔除三角形（单面网格背面 ~50% + 视锥外/亚像素 15%~40%）跳过 `packet` 全局写出（`12~16 B/tri`）、硬件索引读取、`native_visibility_vertex` 存储缓冲拉取与光栅建立。 | 1. `select_groups` 每组 3 次点积算 `eye_obj`，每单面簇 1 次 `s8` 解包与球锥点积（~12 ALU）。<br>2. `emit_indexed_packet` 每线程预取 $\le 2$ 唯一顶点做 `mat4×vec4` 写 LDS，每三角形读取 3 个 LDS `vec4f` 做视锥/行列式/像素中心判断 + 每簇 1 次 LDS 原子加。 | 见下方 0%/50%/100% 盈亏分析 |

- **0% / 50% / 100% 剔除率与盈亏平衡（Break-Even）**：
  - **0% 收益最坏情形**（全屏单张正对相机的双面巨型矩形，零背面、零亚像素）：每 128 三角形簇多付约 96 个唯一顶点的局部投影（64 线程每线程 1.5 次 `mat4×vec4` + `2 KiB` LDS 读写），100 簇仅约 `~4–6 µs`；无全局额外内存分配。
  - **盈亏平衡点（Break-Even）**：每剔除 1 个三角形节省 `12~16 B` 全局 Storage 写入 + `12 B` 硬件索引读取 + 平均 `~0.65~1.0` 次硬件 VS（含 `ResidentCluster` 80B 与 3 次 Bank 位置读取及矩阵乘法）+ 固定功能三角形建立；当总剔除率 **$\ge 12\%$** 时即实现整链净正收益。
  - **Expected（50%～75% 预期真实场景）**：Bistro / Dungeon 单面建筑与道具簇级锥体剔除过滤约 `25% ~ 40%` 背面簇，剩余簇经微三角形剔除再过滤约 `40% ~ 60%` 背面/跨视锥/亚像素三角形（综合提交至硬件光栅器的三角形减少 **`55% ~ 75%`**）；Pine Forest 双面针叶/地被虽不做背面剔除，但远景大量亚像素微三角形（原 `128.99M` 三角形 / `2.07M` 像素）被 `1/128 px` 像素中心测试直接拦截。
  - **100% 剔除理想情形**（整簇完全背向或完全落在视口/像素中心外）：锥体命中时 `select_groups` 直接丢弃该簇（后续成本 `0`）；微剔除整簇 `surviving == 0` 时跳过全局 `control` 原子加与全部 `packet` 写出，对应光栅间接绘制计数为 `0`。

### 5.2 U3 + U4：单窗口直写、`GPURenderBundle`、同视图共享 `FrameInstances` 与透明单次求值

| 维度 | DELETE（删除成本） | ADD（新增成本） | NET（净变化） |
| --- | --- | --- | --- |
| **显存占用** | 1. 单窗口删除 `#selected` 与 `windowSettings`（Bistro 主+阴影省 `~1.0 MiB`）。<br>2. 删除 `transparent.instances` 与 `shadow.instances`（Bistro 省 `0.51 MiB`，Dungeon 省 `0.27 MiB`，Pine Forest 省 **`663 ~ 1,326 MiB`**）。<br>3. 删除非 HZB 视图 `#rejects`（Bistro 省 `0.19 MiB`，Pine Forest 省 **`32 ~ 64 MiB`**）。 | 单块合并路由常量 Buffer（`<= 4 KiB`）与 1 个不可变 `GPURenderBundle` 对象 | **Bistro 合计约 `-87 MiB`**；百万实例大场景节省 **`> 700 MiB`** |
| **Pass / CPU 编码** | 1. 单窗口每帧删除 6 个 `246` Compute Pass + 1~2 个重复 `245` 实例投影 Pass + 1 个 `253` HZB 条件 Pass。<br>2. 多窗口每帧删除全部独立 `246` Pass（Pine Forest `-356` Pass）。<br>3. 透明场景删除 5 次重复 BVH 遍历与 2 次重复包构建。<br>4. 光栅逐路由 `setPipeline/setBindGroup/draw` 循环替换为单次 `executeBundles`。 | `configureTraversal` 在 `mutationSerial` 变化帧增加 1 次整数位掩码判断 | **单窗口每帧再减 `7 ~ 8` 个内部 Compute Pass**，CPU 光栅编码 IPC 下降 **`> 90%`** |

---

## 6. WebGPU 能力边界与完整生命周期合同

1. **能力与上限前置协商**：
   - 不引入任何新的可选 WebGPU Feature 强制依赖：无 `primitive-index` 的便携设备（`provoking === true`）与支持 `primitive-index` 的桌面设备（`provoking === false`）共用同一套微剔除与锥体剔除逻辑。
   - `emit_indexed_packet` Workgroup Shared Memory 总量 `2,572 B`（远低于 WebGPU 最低保证 `16,384 B` 与 `ViewGeometryExecution` 既有协商门限 `12,288 B`）；所有 `workgroupBarrier()` 与 `workgroupUniformLoad()` 均位于严格一致控制流（Uniform Control Flow）中。
   - Storage Buffer 绑定数维持 `banks + 9 <= 13`（协商上限 `16`），`PacketSettings` 维持 `32B` Uniform。
2. **提交、中止（Abort）、重试、扩容与围栏退休（Fence Retirement）**：
   - **共享 `FrameInstances` 寿命绑定**：`ShadowGeometryWork.prepare` 已以 `existing?.main === main` 作为复用键；当主视图 `ViewGeometryExecution` 因场景拓扑/材质发布变化重建并在 `command.destroyAfterGpuDone` 后退休时，`ShadowGeometryWork` 与内嵌 `main.transparent` 同步重建并随同一 GPU 完成围栏安全销毁，绝不出现悬垂 `GPUBuffer` 引用。
   - **Abort / Retry 隔离**：若当帧 `GPUCommandContext` 中止（`aborted`），`#certificateRevision` 重置为 `-1`、`#selectedGeneration` 与 `#packetGeneration` 不跨帧污染（每帧 `generation` 单调递增），重试帧完整重算角色过滤与几何选择。
   - **Device Loss 与 Teardown**：`destroy()` 释放全部自有 Buffer、预算配额与纹理，借用的 `sharedInstances` 仅由唯一所有者 `main` 销毁并记账一次，`ResourceAccounting` 保证零重复计费、Teardown `liveBytes === 0`。

---

## 7. 最小充分验证矩阵

1. **编译与类型门禁**：`npm --prefix engine run build`（含 `tsc`）与新鲜 `npm --prefix engine run build:test` 零错误。
2. **CPU 合同测试**：新增 `m3-virtual-geometry-culling.test.mjs`（验证 `computeResidentClusterCone` 法线球/退化锥/量化补偿、非均匀缩放与负行列式镜像局部视点恒等式、静态互补 DAG 切面簇/三角形上界与角色标志过滤失效），并回归 `geometry-traversal-plan-pages`、`geometry-traversal-frustum`、`view-geometry-products`、`instance-slot-domain`、`frame-program`。
3. **真实硬件 GPU Tier-2 Oracles（串行执行）**：
   - 新增 `m3-virtual-geometry-culling`：在 GTX 1650 Ti 上以独立原始源直接硬件 `drawIndexed` 为真值，验证开启法线锥剔除 + Compute 微三角形剔除后，单面、双面、非均匀缩放、负行列式镜像、跨近裁剪面（`w <= 0`）及亚像素网格阵列的 `missing === 0 && extra === 0`、`maxDepthError <= 1e-7`，同时断言 `culledTriangles > 0`、背面簇被拒、零恢复工作 `0` 线程组、同视图 `Opaque + Transparent + VSM` 共享 `FrameInstances`、透明单次求值及销毁归零。
   - 回归既有核心几何与渲染器 Oracles：`view-geometry-group-extent`、`view-geometry-window-capacity`、`view-geometry-coverage`、`view-geometry-cluster-recovery`、`view-geometry-reject-pressure`、`native-raster-triangle-count`、`view-geometry-c`、`geometry-projection-error`、`geometry-scale-production`、`vsm-n3`、`transparency-m2-renderer`、`native-surface-frontend-production`、`m1-native-taa-post-sky`。
4. **同条件串行 ABBA 真实硬件性能与显存实测（`1920×1080`, `DPR 1`, `Scale 1.0`, GTX 1650 Ti）**：
   - 对照基线 `b50f1e86`（M1）与 M3 实现，执行 **Bistro** 与 **Dungeon** 四腿交替 ABBA 实测，外加 **100,000 实例高密几何负载** 同机 ABBA 对比，完整记录 GPU Command P50/P95、几何子阶段耗时、`ViewGeometryExecution` 显存账本、CPU Encode 时间与 Teardown 归零证据。
