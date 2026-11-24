---
id: design/eengine-gi-rework-2026-11
state: current
verifies:
  files:
    - engine/src/render/gi/v3/GiRenderer.ts
    - engine/src/render/gi/v3/GiScreen.ts
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiSdfClipmap.ts
    - engine/src/render/gi/v3/GiSdfClipmapPlan.ts
    - engine/src/render/gi/v3/GiWorldLighting.ts
    - engine/src/shaders/gi_screen.ts
    - engine/src/shaders/gi_trace.ts
    - engine/src/shaders/gi_sdf_compose.ts
    - engine/src/shaders/gi_world_lighting.ts
---

# GI 改造方案（2026-11-23）

> **这是 GI 改造唯一的执行依据。** 执行进度、偏离和决策在[工作线](../workstreams/gi-rework.md)。下面的正文是定稿原文，实施中不改写；方案要变，先经用户确认，再改正文，并在工作线的决策记录里加一行。对照源码发现的事实出入记在文末「勘误」，正文保持原样。旧的 W6、W7、世界端 V4 工作线和 V4 设计已移到 `docs/history/`，只作背景资料，不再作为执行依据。

先说结论：GI 又慢又不好看，不是哪个参数没调好。根源在于它让一个**运行时从三角形现建的 0.2 m 二值体素世界**同时干三件事：射线求交、存辐射度、算太阳阴影。这三件事它都只能做个大概，W1–W8 和 V4 A/B 一路下来的补丁大多是在补这个误差。另外，工作区里现在有个半成品改动会让 GI 着色器编译失败，要先处理（见第 3 节 P0）。

## 1. 工程概况与 GI 结构

EEngine 是一个 WebGPU 原生、GPU-Driven 的渲染器。主链是：虚拟几何（cluster + HZB）→ VSM 阴影 → Material Graph 生成原生 compute 着色（NativeSurface）→ SSSR / XeGTAO / WBOIT 透明 → TAA / FSR3。主链本身比较完整，GI 是目前最弱的一环。

GI（方案 S + 世界端 V4）的实际执行路径：

```text
世界端（GiWorld / GiVoxelWorld / GiWorldLighting）
  5 层 clipmap，基础体素 0.2 m，8³ brick，共享 4096 个物理槽
  ├ 建造：build_begin → clear → coverage → allocate → resolve → publish → lookup
  │   在 GPU 上把 cluster 三角形逐个体素化（每帧有引用预算，跨帧续建）
  ├ 光照：schedule → direct（太阳 + 4 盏局部光；太阳阴影靠体素追踪）
  │   → gather（每体素 2 条余弦射线）→ publish
  │   每帧更新 8192 个体素，120 帧后算过期
  └ brick 辐射度缓存（每个 ring 行一项 SH）

屏幕端（GiScreen，11 个 pass）
  每 16 px 一个 probe，每 probe 36 条射线，每帧交错追踪约一半 probe
  probe_reproject → probe_setup → screen_march（1.5 m 屏幕步进）
  → world_resolve（体素 DDA，48 步，最远 200 m）/ hit_resolve
  → project（SH9）→ cache_store → filter near/far
  → reconstruct（半分辨率）→ denoise near/far → temporal
  → 输出 indirect-diffuse D，NativeSurface 读取
```

## 2. 问题出在哪

### 性能

| 现象（实测） | 代码里的原因 |
| --- | --- |
| Sponza 走动时开 GI 的 FPS 只有关 GI 的 0.70，GI 合计约 7 ms | 世界端每帧建造约 2.5–3 ms，屏幕端约 4.5 ms |
| 世界建造每帧 2.5–3 ms | 运行时在 GPU 上逐三角形做体素化：`build_coverage` 在每个 brick 里串行遍历 reference，`scan_triangle` 做三重循环加 8 个八分子格。单元 A 已经证明，减少 cluster 只会让批次早点建完，每帧耗时不变 |
| `world_resolve` 1.4–1.6 ms（单 pass 最贵） | `gi_world_trace_level` 是二值体素 DDA。每碰到一个占据格，`gi_world_voxel_index` 都要用循环做最多 16 个字的前缀 popcount，再查一次 chunk 表。射线按一维 64 线程分发，方向完全不相干，分支发散很严重 |
| Bistro 走动只有 11–13 FPS，单帧卡顿 160–180 ms | 换源或换视角时会整份重建世界快照（V4 已经改善了 Sponza，Bistro 的规模还是扛不住） |
| 屏幕端 pass 多 | 11 个 pass，每个都单独读写 probe / ray 缓冲，带宽和启动开销都在累加 |

### 效果

1. **能量不平衡**：最新闭合里太阳项是参考的 1.31–1.46 倍（偏亮），天空项只有 0.63–0.87（偏暗）。两个都是表示精度的问题：
   - 盒体素挡住天空（B2 加了子格占据，挡住的比例从 42–58% 降到 22–40%，但还是太多）；
   - 保守外壳加 0.2 m 分辨率又造成漏光（4–7%），太阳反弹偏亮；
   - 体素的太阳阴影用的是体素追踪，不是 VSM，阳光会从柱子之间漏进阴影体素。
2. **屏幕命中没用上最好的数据**：`gi_screen_hit_radiance` 在屏幕上已经命中真实表面后，还要在命中点附近重新追一次世界体素，拿体素的反照率和辐射度。也就是说，上一帧已经算好的、带 VSM 阴影的 HDR 画面根本没被用到。Lumen、AMD GI-1.0 这些成熟实现里，屏幕命中都是直接读上一帧重投影的画面颜色。代码里那些"跳过朝向不对的体素"、"1.5 体素抬升"、"退回 `sample_outgoing`"的逻辑，都是这条路径带出来的补丁。
3. **补丁越来越多**：W1 的连续两次越界才算变化、R3 的 1/3 射线标记可见、W8 的细几何侧缓存、V1/V2 的植被借邻域 probe……每一条单独看都有理由，合在一起说明底层表示不对，只能一直在后面兜底。

## 3. 改进方案（按优先级）

### P0：先修好工作区（今天就做）

- `gi_screen.ts` 有一处未提交的改动（GI U1），删掉了 `screenVoxel` / `screenSampled` / `screenBlack` 这三个射线类别。但源码第 869、879、881、1159 行还在用它们，模板会生成 `undefined.0`，**GI 着色器现在编译不过**。
- `ref-page.mjs`、`sky-trace-audit.mjs` 和 `gi-screen-equivalence-gpu.mjs` 也还在用这几个旧类别。
- 处理办法有两个：一是把 U1 做完，也就是下面的 P1；二是先回退这一处改动。

### P1：屏幕命中改读上一帧画面颜色（效果提升最大，改动小）

- 命中后用上一帧的运动矢量重投影，读上一帧 HDR（曝光前），能量和遮挡都直接来自真实着色和 VSM。
- 屏幕步进从 1.5 m 改成按 HZB 走全屏距离。只有离开屏幕或落在不可信的边缘时，才交给世界端。
- 有了这一步，`gi_screen_hit_radiance` 里那一串修补逻辑就可以整段删掉。
- 参考：Lumen 的 Screen Probe Gather（屏幕追踪读上一帧场景颜色）、AMD Capsaicin GI-1.0（MIT）。

### P2：几何表示改成离线 cook 的稀疏 SDF brick（解决性能根因）

- 静态网格在资产 cook 阶段生成每个 mesh 或 cluster group 的稀疏 SDF brick，放进 OEGPACK。工程里已经有 wasm cooker 和 Release 管线，这一步刚好接得上。
- 运行时只把实例变换后的 SDF 合成进 clipmap，或者在全局 SDF 里做 min 合并，不再逐三角形体素化。这样能去掉每帧 2.5–3 ms 的建造开销，也能解决 Bistro 的整份重建卡顿。
- 追踪从二值 DDA 加前缀 popcount，改成球面追踪（sphere tracing），步数少、没有间接寻址；漏光和过度遮挡由距离场的厚度来控制，不再靠盒体素的覆盖率去猜。
- 参考：
  - **AMD FidelityFX Brixelizer / Brixelizer GI**（MIT，FidelityFX SDK）：就是"GPU 常驻的稀疏 brick 世界 + 级联 + 增量更新"，只是存的是 SDF。这是**最值得照着移植的对象**，和你们 V4 的目标几乎一样；
  - Godot SDFGI（MIT）：级联 SDF + probe；
  - Lumen 的 Mesh SDF 和 Global SDF。

### P3：辐射度和几何分开存，太阳阴影改用 VSM

- 把现在的 brick 辐射度缓存改成**世界空间哈希网格辐射度缓存**：用位置加法线做 key，网格尺寸按距离分档。
- 缓存由屏幕 probe 的射线顺带写入，再加少量专门的世界射线维持。命中点的直接光照**采样 VSM**，不再自己追太阳阴影。
- 参考：NVIDIA SHaRC（GitHub 上公开）、Capsaicin 的 hash grid cache、Lumen 的 World Radiance Cache。
- 说明：WebGPU 在浏览器里没有硬件光追，Bevy Solari、kajiya 这类依赖 RT 的方案只能借鉴它们的缓存和降噪思路，不能整套照搬。

### P4：收拢屏幕端

- probe 改成 8×8 八面体辐射度，用 BRDF 加上一帧光照做重要性采样（Lumen 的做法），再转成 SH 或 irradiance。距离权重可以参考 DDGI 的 Chebyshev 可见性，用来抑制漏光（NVIDIA RTXGI，MIT）。
- 合并 pass：filter near/far 合成一个，denoise near/far 加 temporal 合成一到两个。目标是从 11 个 pass 降到 6–7 个。
- 表示换掉以后，W1、R3、W8 侧缓存、V1/V2 这些补丁逐条检查，能删的删掉。

### 预算目标（目标值，不是实测）

1650 Ti、1080p、0.75 + FSR3 下，GI 合计 ≤ 3.5 ms，大致分配：

| 部分 | 目标 |
| --- | --- |
| 屏幕 probe 追踪 | 约 1.2 ms |
| 世界续追（SDF） | 约 0.8 ms |
| 缓存更新 | 约 0.5 ms |
| 降噪与时域 | 约 0.7 ms |
| 世界建造 | 接近 0（离线 cook） |

开 / 关 FPS 比以 0.85 为验收线。

### 执行顺序

P0 → P1，然后跑一次 Sponza 闭合，单独看清 P1 带来的变化 → P2（最大的架构单元：cook 产物、运行时合成、追踪要一次切换完，旧体素建造链整条删掉，不留桥）→ P3 → P4。

还有一点建议：在 P2 完成之前，先不要再给现有体素路径做新的返工单元（比如 B1/B3）。这些改动在新表示上大多用不上。

## 勘误（对照源码，2026-11-23）

只记事实出入，不改方案本身：

- **屏幕端 pass 数**：是 **13 个**，不是 11 个。第 1 节列出的阶段本身就是 13 个（filter、denoise 各有 near / far 两个 pass），与源码的 `GI_SCREEN_STAGES` 一致。U1 之后另加 1 个 radiance capture（在 NativeSurface 之后）。P4"从 11 个降到 6–7 个"按 13 + 1 个理解。
- **第 2 节性能数字的机器**：0.70、约 7 ms、`world_resolve` 1.4–1.6 ms、Bistro 那组都来自 GTX 1650 Ti 的闭合记录（性能基线 2.2）。2026-11-23 起的同机对比在 RTX 2060 SUPER 上，两台机器的数字不能直接比较，见[性能基线](../performance/README.md)。
- **世界体素的太阳阴影**：第 1 节"太阳阴影靠体素追踪"和第 2 节"体素的太阳阴影用的是体素追踪，不是 VSM"与源码不符。`gi_world_lighting.ts` 的 `direct` 已经采样 VSM：W8 起先读覆盖该体素的最细 clip 级的粗页（mip 5，`gi_sun_shadow`，与视角无关），没有常驻粗页时退到 View 的 VSM 查找（`vsm_sample_directional`），没有体素追踪。阳光漏进阴影体素的原因是粗页分辨率：V4 的 M3 实验改用 View 的精细页后，天花板的太阳项从 1.57 降到 1.21。所以 P3 的"命中点直接光照采样 VSM"对世界体素已经成立，剩下的是粗页精度问题。
