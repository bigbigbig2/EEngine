---
id: audits/baseline-2026-12/m03
state: history
---
# M03（L1）：虚拟几何（VG）、VisBuffer、SW/HW 混合光栅与 HZB 剔除深度体检报告

> **体检模块**：`M03`（L1 几何可见性与光栅化层） · **基线提交**：`42ed4b4d` · **综合评级**：**`FAIL`**（几何管线占仓库整帧 GPU **60.9%**，超 30% 红线一倍以上；**Sponza 开启 HZB 反慢 `+9.2% ~ +13.8%`**；Nsight 真机实锤 GPU 严重 Dispatch 屏障空泡与低 SM 占用率 `8.9%–34.6%`、`CS 寄存器分配停顿高达 9.39%`；`l1_vg_cull_instances` 吃满 `SGPR = 106/106`；Spec B 软光栅缺核心优化且 SW 合并关闭 Early-Z）
> **原始数据档案**：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/{nsight-traces*,sponza-hzb-ab,shader-isa-49,scene-*}/`

---

## 1. 模块职责与源码 Owner 清单

| 子职责 | 源码 Owner | 关键职责 |
| :--- | :--- | :--- |
| **虚拟几何执行与混合光栅编排** | [ViewGeometryExecution.ts](file:///d:/code/EEngine%20-%20副本/engine/src/render/ViewGeometryExecution.ts)、[PackedVisibilityPass.ts](file:///d:/code/EEngine%20-%20副本/engine/src/render/passes/PackedVisibilityPass.ts)、[GeometryProductResidencyProfile.ts](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/GeometryProductResidencyProfile.ts) | 5 阶段执行：预剔除快照 → 2 级 BVH 遍历与选簇 → SW/HW 路由与光栅 → HZB 构建 → Phase 3 遮挡恢复与 Phase 4 重建 |
| **GPU 剔除/选簇/路由/软光栅着色器** | [view_geometry_cull.ts](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/view_geometry_cull.ts)、[view_geometry_selection.ts](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/view_geometry_selection.ts)、[view_geometry_route.ts](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/view_geometry_route.ts)、[view_geometry_sw_raster.ts](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/view_geometry_sw_raster.ts) | 组/实例视锥剔除、BVH8 遍历、16 px / 256 px² SW/HW 分流、HW MRT 逐三角形剔除、Spec A/B 软光栅 |
| **HZB 深度金字塔与保守足迹** | [HierarchicalZBuffer.ts](file:///d:/code/EEngine%20-%20副本/engine/src/render/HierarchicalZBuffer.ts)、[hzb_reduce.ts](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/hzb_reduce.ts)、[hzb_footprint.ts](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/hzb_footprint.ts) | FidelityFX-SPD `rg32float` 半分辨率 min/max Reverse-Z 金字塔与 4×4 保守遮挡查询 |
| **几何调试视图契约** | [RenderDebugView.ts](file:///d:/code/EEngine%20-%20副本/engine/src/debug/RenderDebugView.ts) | `meshlet-id`、`visibility-key`、`raster-classification`、`lod-cluster-level`、`hzb-mip` |

---

## 2. 检测配置与对照实验

| 检测项 | 测试场景与条件 | 工具手段 |
| :--- | :--- | :--- |
| `M03-1` GTX 1650 Ti 真机硬件剖析 | `simready-warehouse`（52s 稳态）、`sponza`（26s 稳态）、`bistro`（16s 稳态），`960×540` | NVIDIA Nsight Graphics 2026.4.1 `ngfx.exe` `.ngfx-gputrace` + `ngfx-mcp` 全部 93 项硬件 PMU 计数器 |
| `M03-2` 全量 L1 着色器离线 ISA | 全部 8 个 L1 几何/HZB 核心计算着色器 | `naga-wasm 30.0.1` + `AMD RGA 2.15.0.30 (gfx1100)` |
| `M03-3` 三景分阶段 GPU Timestamp 拆解 | 三大综合实景 | ECP v2 `perf.capture(frames=24, warmup=8, profile="work")` |
| `M03-4` HZB 遮挡剔除 A/B 对照 | `sponza`（`atrium`、`arcade`，固定曝光 `5.0`，`renderScale=1`），`?hzb=1` vs `?hzb=0` | ECP v2 GPU 耗时对比 + Linear HDR EXR 逐像素差值（`visual-audit.py diff-ablation`） |
| `M03-5` 几何可观测性与网格簇检查 | 三大综合实景 | `visual.list_debug_views` + `meshlet-id` 截图 + 源码核查 |

---

## 3. 架构规格体检结果（支柱 A）

1. **全 GPU-Driven 选簇与 Indirect 绘制纯度（PASS）**：CPU 命令数不随 22,067 个仓库实例线性增长，全部由 GPU 组/实例剔除 + Indirect Draw/Dispatch 驱动。
2. **Phase 3 恢复通道无条件空跑 + 4× 顶点重复解码架构债（FAIL）**：
   - **30+ 次 Compute Dispatch + 10+ 个 Render Pass / 帧**：仅 Phase 1 计算通道内就有 **6 个串行 1-WG 同步准备屏障**（`prepare_level1`, `prepare_level2 ×2`, `prepare_select_groups`, `finish_groups`, `prepare_route`, `prefix_and_finalize`, `finalize_hw_cull`），且 `traverse_level2_bvh` 无条件执行 2 遍（[ViewGeometryExecution.ts:3268-3271](file:///d:/code/EEngine%20-%20副本/engine/src/render/ViewGeometryExecution.ts#L3268-L3271)）。
   - **Phase 3 HZB 恢复即使 `recovered == 0` 仍无条件跑完所有 14+ 次计算调度与 4–5 个 `loadOp: "load"` Render Pass**（`Depth+ID`、`Fast MRT`、`Ext MRT`、`1/8 VT Feedback`，[ViewGeometryExecution.ts:2996-3109](file:///d:/code/EEngine%20-%20副本/engine/src/render/ViewGeometryExecution.ts#L2996-L3109)）。
   - **HW MRT 簇高达 4× 重复顶点解码与投影**：同一个存活 MRT 簇在 (1) `cull_hw_mrt_triangles` → (2) `Depth+ID` → (3) `Fast/Ext HW MRT` → (4) `1/8 HW VT Feedback` 重复解码 V5 顶点并矩阵变换 4 次，且 `Fast MRT` 与 `Ext MRT` 拆成两个独立 Render Pass 反复 load/store `RT0..RT2`。
   - **Phase 3 强制禁 SW 光栅（`allowSw = false`，[ViewGeometryExecution.ts:2637-2638](file:///d:/code/EEngine%20-%20副本/engine/src/render/ViewGeometryExecution.ts#L2637-L2638)）**：遮挡恢复出来的密集货架微三角形全走 HW 2×2 Quad 承受严重 Helper-Lane 过绘。
3. **4-Bank 强拆配置回退（WARN/FAIL）**：[simready-warehouse/main.ts:1116-1118](file:///d:/code/EEngine%20-%20副本/examples/integrated/simready-warehouse/main.ts#L1116-L1118) 显式传入 `configuredBankBytes`，意外关闭了桌面单 Bank 合并优化（[GeometryProductResidencyProfile.ts:155](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/GeometryProductResidencyProfile.ts#L155)），迫使仓库在每次顶点/三角形读取时都执行 4 路 `switch` 并多占 3 个 Storage Buffer 槽位。
4. **调试视图契约过时（FAIL）**：[RenderDebugView.ts](file:///d:/code/EEngine%20-%20副本/engine/src/debug/RenderDebugView.ts) 将 `raster-classification` 仍硬编码标为 `unsupported（"当前只有硬件光栅，尚无统一分类输出"）`，且 `lod-cluster-level` 同样不可用，与真实运行的 SW+HW 混合管线严重脱节。

---

## 4. 极致性能体检结果（支柱 B — 硬件实测 + RGA ISA + HZB A/B）

### 4.1 三大综合实景 GTX 1650 Ti 稳态真机 Nsight `.ngfx-gputrace` 硬件剖析（`M03-1`）

| GTX 1650 Ti 真实硬件计数器（~100 ms 稳态窗口） | `simready-warehouse`（52s 稳态） | `sponza`（26s 稳态） | `bistro`（16s 稳态） | AAA 门禁 | 评级 |
| :--- | ---: | ---: | ---: | :---: | :---: |
| 窗口时长 / GPU Actions / Timeline Events | `110.5 ms` / `2,463` / `6,750` | `97.6 ms` / `2,379` / `7,401` | `112.5 ms` / `1,760` / `5,758` | — | — |
| **Draws / Compute Dispatches（窗口合计）** | **`983` / `3,275`** | **`364` / `3,370`** | **`323` / `3,720`** | 控制细碎 Dispatch | **`FAIL`** |
| **GR 引擎忙碌率 `gr__cycles_active`** | `74.19%`（空泡 `25.8%`） | `78.04%`（空泡 `22.0%`） | **`38.48%`（空泡 `61.5%`!!）** | 空泡 `< 5%`（忙碌 `≥ 95%`） | **`FAIL`** |
| **SM 真实算力吞吐 `sm__throughput`** | `34.58%` | **`11.62%`** | **`8.91%`** | 核心全屏 `≥ 50%` | **`FAIL`** |
| **Compute Active Warps 占用率** | **`32.90%`** | **`12.70%`** | **`13.04%`** | **`≥ 50%`** | **`FAIL`** |
| **Pixel / VTG Active Warps 占用率** | `2.96%` / `0.72%` | `2.71%` / `0.13%` | `1.95%` / `1.54%` | — | — |
| **Compute Warp 寄存器分配停顿 `cs_reg_stall`** | **`9.39%`!!** | **`3.84%`** | **`3.91%`** | **`< 1.0%`** | **`FAIL`** |
| L1TEX / L2 / DRAM 带宽吞吐 | `7.15% / 5.02% / 4.92%` | `3.46% / 4.16% / 5.42%` | `4.88% / 4.04% / 4.42%` | — | 非带宽受限 |
| **L2 纹理读命中率 `l2_tex_hit_rate`** | **`49.10%`** | **`47.25%`** | **`49.61%`** | `≥ 75%` | **`FAIL`** |
| **Z-Cull Early-Z 剔除率 (`zcullRej/In`)** | **`10.65%`**（31.4M / 294.4M） | `23.01%`（30.0M / 130.3M） | `18.43%`（52.3M / 283.9M） | — | `WARN` |
| **PCIe 稳态持续写入流量 (`pcieWrite`)** | **`92.23 MiB` (~835 MiB/s)** | **`81.18 MiB` (~832 MiB/s)** | **`94.20 MiB` (~837 MiB/s)** | 静帧极低拷贝 | **`FAIL`** |

> **硬件级核心诊断结论**：三景实机数据一致证明 EEngine **既非 ALU 算力受限、也非显存带宽受限（DRAM 仅 `4.4–5.4%`）**，而是严重受困于：
> 1. **超细碎 Dispatch + 同步屏障空泡**（~100 ms 内高达 `3,275–3,720` 次 Compute Dispatch，致使 `bistro` 61.5% GPU 时钟空转、`sponza` SM 吞吐仅 `11.6%`）；
> 2. **寄存器分配阻塞 Warp 发射**（仓库 `cs_reg_stall = 9.39%`，与 RGA 实测的高 VGPR / 106 满额 SGPR / 4 核 Scratch 溢出形成 100% 硅片级互证）；
> 3. **稳态每 100 ms 仍向 GPU 通过 PCIe 写入 81–94 MiB（~835 MiB/s）**，叠加每帧大量 `writeBuffer` Staging 拷贝与 VT 反馈读回。

### 4.2 三大综合实景几何管线 GPU Timestamp 占比拆解（`M03-3`，960×540）

| 几何阶段 / Scope | `simready-warehouse` (`6.90 ms` 整帧) | `sponza` (`4.72 ms` 整帧) | `bistro` (`8.87 ms` 整帧) | 预算门禁（`≤ 2.2 ms / ≤ 30%`） |
| :--- | ---: | ---: | ---: | :---: |
| **`visibility` 阶段合计** | **`4.126 ms` (59.8%!!)** | **`1.593 ms` (33.7%)** | **`2.368 ms` (26.7%)** | `≤ 2.2 ms` |
| **`hzb` 阶段合计** | `0.078 ms` (1.1%) | `0.088 ms` (1.9%) | `0.081 ms` (0.9%) | — |
| **L1 几何总计 (`visibility + hzb`)** | **`4.204 ms` (60.9%!! FAIL)** | **`1.681 ms` (35.6% FAIL 占比)** | **`2.449 ms` (27.6% FAIL 绝对值)** | **`≤ 2.2 ms` 且 `≤ 30%`** |
| └ `Geometry/first traversal` | **`1.140 ms`** | `0.450 ms` | `0.597 ms` | 含 6 次串行 1-WG 准备与双遍 L2 BVH |
| └ `Geometry/SW micro-tri raster` | **`0.863 ms`** | 微量 | 微量 | Spec B 2-Pass 16 MiB 往返 + 原子竞争 |
| └ `Geometry/HZB recovery traversal` | **`0.434 ms`** | `0.246 ms` | `0.225 ms` | 无条件全通道重跑 |
| └ `Geometry/2B Fast HW MRT` | `0.392 ms` | `0.510 ms` | `0.696 ms` | 与 Ext MRT 分离 + 重复顶点解码 |
| └ `Geometry/2B Depth+ID prepass` | `0.211 ms` | `~0.18 ms` | `0.379 ms` | — |

### 4.3 L1 几何/HZB 全量 8 个计算着色器离线 RGA `gfx1100` ISA 体检（`M03-2`）

| 着色器名 | 状态 | VGPR | SGPR | LDS | Scratch | ISA 大小 | 便携/瓶颈备注 |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | :--- |
| **`l1_vg_cull_instances`** | **`WARN`** | `47` | **`106/106` (满额!)** | `512 B` | `0 B` | `7,400 B` | 主/阴影/公告牌巨型单体核：10 缓冲 SRD (40 SGPR) + **主视图内联 16-clip VSM 阴影循环** + 6 层分支 + 2 套 Core 压实 |
| `l1_vg_sw_raster_specB` | `PASS` | `51` | `75` | `2,560 B` | `0 B` | `7,284 B` | 缺 Spec A 的 64-lane / scoped transform / `1×1` 快路径；密集托盘存在 `atomicMax` L2 缓存行争用与 `span_x > 4` 双模态分支分化；SW 合并因 `fragmentDepth=false`（[subgroup_primitives.ts:38-42](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/subgroup_primitives.ts#L38-L42)）**禁用了硬件 Early-Z** |
| `l1_vg_hw_cull` | `PASS` | `39` | `74` | `2,048 B` | `0 B` | `4,772 B` | `unrestricted_pointer_parameters` |
| `l1_hzb_from_depth` | `PASS` | `35` | `76` | `5,632 B` | `0 B` | `8,740 B` | SPD 4-mip 单遍归约，寄存器健康 |
| `l1_hzb_reduce` | `PASS` | `35` | `74` | `5,632 B` | `0 B` | `8,740 B` | 寄存器健康 |
| `l1_vg_cull_groups` | `PASS` | `30` | `86` | `512 B` | `0 B` | `5,844 B` | `unrestricted_pointer_parameters` |
| `l1_vg_selection` | `PASS` | `8` | `24` | `0 B` | `0 B` | `468 B` | 轻量，但入口点为 `prepare_*`，热遍历核内含 75% 空闲 lane 与屏边 fail-open |
| `l1_vg_route` | `PASS` | `8` | `30` | `512 B` | `0 B` | `788 B` | `bin >= 64` 绕过 LDS 直打全局原子 |

### 4.4 Sponza HZB 两阶段遮挡剔除 A/B 实测（`M03-4` — **重大负优化实锤!**）

| Sponza 机位 | `HZB ON` 整帧 GPU p50 | `HZB OFF` 整帧 GPU p50 | 整帧差值（ON − OFF） | `visibility + hzb`（ON vs OFF） | Linear HDR 像素差 (`absMean / p99`) | 判定 |
| :--- | ---: | ---: | :---: | :---: | :---: | :---: |
| **`atrium`** | **`2.804 ms`** | **`2.465 ms`** | **`+0.340 ms (+13.8% 反慢!!)`** | `1.238 ms` vs `0.915 ms` (**`+0.323 ms`**) | `0.00032` / `0.00456`（无明显漏洞） | **`FAIL`（净负收益）** |
| **`arcade`** | **`3.306 ms`** | **`3.027 ms`** | **`+0.279 ms (+9.2% 反慢!!)`** | `1.391 ms` vs `1.146 ms` (**`+0.245 ms`**) | `0.00007` / `0.00111`（无明显漏洞） | **`FAIL`（净负收益）** |

> **负优化根因锁定**：
> 1. [view_geometry_selection.ts:276-278](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/view_geometry_selection.ts#L276-L278) 遇到任意触及视口边界的 AABB 直接跳过 HZB（`any(uv_min < 0) || any(uv_max > 1)` 未裁剪到 `[0, 1]²`），导致室内大墙/拱廊/货架大量绕过剔除；
> 2. Phase 3 无条件重跑整套遍历/路由与 4–5 个 Render Pass（`loadOp: "load"`），且 [HierarchicalZBuffer.ts:143](file:///d:/code/EEngine%20-%20副本/engine/src/render/HierarchicalZBuffer.ts#L143) 只要恢复了 **1 个节点** 就重算整棵 Phase 4 HZB 金字塔，固定开销远超 Sponza 实际剔除收益！

---

## 5. 顶级 AAA 画质体检结果（几何精度与闪烁隐患）

- **Sponza HZB 正确性（PASS）**：ON/OFF Linear HDR 均值一致（`0.045148 vs 0.045145`），未观测到大面积误遮挡闪洞；但源码审查发现 [hzb_footprint.ts:3-23](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/hzb_footprint.ts#L3-L23) 缺乏 UV 保护带 padding，在 Phase 3 仍存 1-ULP 剪影误杀的潜在边界风险。
- **仓库细密货架/托盘微三角形锯齿与沸腾（WARN/FAIL）**：仓库强行锁死 `SSE = 2.0, motion_sse_scale = 1.0`（[simready-warehouse/main.ts:1178-1189](file:///d:/code/EEngine%20-%20副本/examples/integrated/simready-warehouse/main.ts#L1178-L1189)），同时 `bistro` 铁艺栏杆与藤蔓存在海量 1–3 px 微网格簇（见 `meshlet-id.png`），为 M12 运动期高频沸腾埋下几何层输入方差。

---

## 6. 视觉与抓帧取证

- 三景真机 Nsight `.ngfx-gputrace` 原始抓帧与 93 项指标 JSON：
  - `simready-warehouse` (52s 稳态)：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/nsight-traces-steady/simready-warehouse/`
  - `sponza` (26s 稳态)：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/nsight-traces-steady/sponza/`
  - `bistro` (16s 稳态)：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/nsight-traces/bistro-texture-compression/`
- 三景 `meshlet-id` 网格簇划分视图：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/scene-{simready-warehouse,sponza,bistro-texture-compression}/debug-views/meshlet-id.png`
- Sponza HZB A/B 差值热力图与 1:1 显微镜：`.local/validation/deep-audit-2026-12/raw/batch1-m01-m04/sponza-hzb-ab/diff_{atrium,arcade}/`

---

## 7. 问题根因台账与重构退出门禁

| 缺陷 ID | 级别 | 现象与量化证据 | 精确源码根因 | 级联影响 | 重构退出门禁 |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **`M03-BUG-01`** | **P0** | 仓库 L1 几何占整帧 GPU **`60.9%` (`4.20 ms / 6.90 ms`)**；三景 Nsight 实测 **3,275–3,720 Dispatch/100ms**、`gr_active = 38.5–78.0%`、`SM 吞吐仅 8.9–34.6%` | Phase 1 含 6 个 1-WG 串行屏障 + 双遍 L2 BVH + Phase 3 无条件重跑 14 Dispatch 与 4–5 Render Pass + HW MRT 4× 重复顶点解码 + 仓库强制 4-Bank（[simready-warehouse/main.ts:1116](file:///d:/code/EEngine%20-%20副本/examples/integrated/simready-warehouse/main.ts#L1116)） | 直接吃爆 60 FPS 预算并制造严重 GPU 管线空泡 | 合并遍历/路由屏障、跳过空 Phase 3 RenderPass、消除重复顶点解码、启用单 Bank；960×540 仓库 L1 **`≤ 2.2 ms (≤ 30%)`**，Nsight `gr_active ≥ 90%`、`SM ≥ 50%` |
| **`M03-BUG-02`** | **P0** | **Sponza 开启 HZB 反慢 `+13.8%` (`atrium`) / `+9.2%` (`arcade`)** | [view_geometry_selection.ts:276-278](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/view_geometry_selection.ts#L276-L278) 屏边 AABB 直接 fail-open + Phase 3 无条件执行 Render Pass + 1 个恢复节点即触发全金字塔 Phase 4 重建（[HierarchicalZBuffer.ts:143](file:///d:/code/EEngine%20-%20副本/engine/src/render/HierarchicalZBuffer.ts#L143)） | HZB 两阶段剔除在中大型场景成为净负资产 | 裁剪屏边 UV 到 `[0,1]²`、加 0.5-texel 保守 guard-band、`recovered==0` 零 RenderPass/零重建；Sponza `atrium`/`arcade` 开启 HZB 必须严格**快于**关闭 |
| **`M03-BUG-03`** | **P1** | `l1_vg_cull_instances` 饱和 **`SGPR = 106/106`**；Nsight 实测仓库 **`CS 寄存器分配停顿 = 9.39%`** | [view_geometry_cull.ts:199-369](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/view_geometry_cull.ts#L199-L369) 将主视角/16-clip VSM 阴影/公告牌合并进单核并绑定 10 个 SRD | 直接限制 Compute Wave 发射占用率 | 拆分主视角与 VSM 阴影剔除核，移除主视角 16-clip 阴影循环；`SGPR ≤ 72`、仓库 `cs_reg_stall < 1.5%` |
| **`M03-BUG-04`** | **P1** | Spec B 软光栅耗时 **`0.863 ms`**（仓库第 3 大热点），且 SW 合并无 Early-Z（仓库 Z-Cull 仅 `10.65%`） | [view_geometry_sw_raster.ts:460-1053](file:///d:/code/EEngine%20-%20副本/engine/src/shaders/view_geometry_sw_raster.ts#L460-L1053) 滞后于 Spec A（128-lane、`span_x>4` 分化、无 `1×1` 快路径、高 VGPR 驻留与原子争用）+ [subgroup_primitives.ts:38-42](file:///d:/code/EEngine%20-%20副本/engine/src/gpu/subgroup_primitives.ts#L38-L42) 禁 `fragment_depth` | 密集微三角形场景软光栅与合成效率偏低 | 将 Spec A 64-lane/scoped transform/`1×1` 快路径移植回 Spec B，仅对脏 Tile 执行 SW 合并；仓库 SW 耗时 **`≤ 0.45 ms`** |
| **`M03-BUG-05`** | **P2** | `raster-classification` 与 `lod-cluster-level` 调试视图在三景全报 `unsupported` | [RenderDebugView.ts](file:///d:/code/EEngine%20-%20副本/engine/src/debug/RenderDebugView.ts) 仍保留过时硬编码状态 | 无法实时审计 SW/HW 像素分流比与 LOD 跳变 | 补齐 `raster-classification` 与 `lod-cluster-level` 实时可视化输出 |
