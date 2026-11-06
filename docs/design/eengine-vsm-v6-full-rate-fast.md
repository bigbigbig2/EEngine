---
id: eengine-vsm-v6-full-rate-fast
state: current
verifies:
  files:
    - engine/src/shaders/vsm_receiver_demand.ts
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/render/vsm
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/gpu/GpuVsmProjectionAbi.ts
    - engine/tests/oracle/vsm-v6-coverage.mjs
---
# VSM V6：全率低成本直接阴影

基线 `a46c562e22f39b0e3391d36f6ee24aebd8809d9e`，开工工作区干净。V5失败与历史数据见[历史执行](../implementation/eengine-vsm-v5-execution.md)；本轮真实结果、未达标项见[V6执行](../implementation/eengine-vsm-v6-execution.md)。

## 选择与生产所有权

V5用32B低率Guide、R8 Resolve和Native四邻几何重建换取查询数减少。单代表不能恢复其余表面的直接阴影，全部邻居拒绝后返回1会结构性漏光；Guide及全率重建的固定成本也不能用理论比较数解释掉。V6删除这条消费者链。

```text
当前帧 Visibility / Depth / MeshletWork / Instance Flags
  → 全率 Depth Demand（8×8，逐接收点覆盖）
  → Workgroup聚合 / requested bitset / active word summary / priority
  → Stable Admission / GPU Residency / Bounded Dirty Selection
  → Meshlet Geometry / 完整64+4+4 Gutter Raster
  → Content Commit / Content Version / Sampling Descriptor Publication
  → NativeSurface当前像素准确位置与Face Normal
  → Fast PCF1 或 Quality PCF4
  → Direct Physical Sun / micro-shadowing / HDR
```

只有手动fast/quality，默认fast。两档都不产生Guide、Mask、独立Resolve或Shadow History，也没有额外生产Submit、CPU读回控制、逐页CPU调度、Adaptive。Native保留`direct_physical_can_contribute`、接收标志、Unlit和背景跳过。阴影不乘进IBL、GI、SSSR或材质AO。

## Depth Demand与保守请求

读取Depth、VisibilityKey，验证Work Queue generation/capacity与实例Active/ReceivesShadow、非Transparent和lit shading bin。每个有效全率像素用当前jittered inverse VP进行齐次反投影；不调用`geometry_complete_resolved`，不绑定Source Triangle、FrameInstance、顶点、材质或Product Bank。

保留距离Clip数学、selected与adjacent Fine请求、完整Coarse窗口。中心投影、距离和Clip只算一次，并复用于边界覆盖。使用分量绝对值构造数值区间：令`h = M * (ndc, depth, 1)`，`gamma = 32 * 2^-23`，`he = gamma * sum(abs(Mcol) * abs(input))`，世界分量误差包络为`(he.xyz + abs(world)*he.w)/(abs(h.w)-he.w) + gamma*abs(world)`，分母下限防止除零。通过绝对Light basis传播到XY；通过误差向量长度扩展距离。

普通页内像素不进入邻页循环；只有区间触及离散页边界时请求相交页，限于当前完整window。跨距离shell才额外计算Clip上下界，覆盖其selected及adjacent。固定PCF实际足迹由已Raster的Gutter承担，不为PCF无条件请求九页。

这个包络是本地保守数值工程实现，**不是所有病态矩阵、退化三角形和任意坐标范围的形式化证明**。gamma(32)覆盖当前反投影算术的裕量，但尚未给出硬件光栅插值与Native三角平面求交在任意条件数下的全局误差定理。已完成同帧真实GPU输入→精确Native页面→Demand位集核对，测试范围与零遗漏结果见执行记录；不能把有限测试升级为无限域证明。超出既有f32页网格范围仍由`VsmProjection`拒绝并要求floating origin。

8×8组先在共享数组保存64个页面对，每个8-lane行的同键连续段由根Lane发布加权计数，再进入既有128-slot hash。所有Lane参加两个barrier；无效尾像素不提前退出main。CAS重试耗尽仍直接发布bit与priority，不丢请求。复用active summary/reset/compact、stable admission和indirect allocation。边界补页也进入hash；共享空间由1024B增加到1536B，增加一个512B页面对数组和一个barrier，以减少密集平面的原子冲突。

## 编译期PCF1 / PCF4

两档共享投影、唯一clip选择、descriptor状态、fine/adjacent/coarse fallback和bias。Fast生成源码不含PCF4 tap循环、Gaussian offsets或重建。一个过滤端点恰好一次`textureSampleCompareLevel`；比较采样器为linear、`greater-equal`，depth32float、Reverse-Z、clear0。reference下限0确保负reference不把空texel当遮挡。一次采样由硬件提供双线性2×2 PCF。

Quality保留Filament Low Gaussian两轴权重与offset、四次Compare及1/16归一化。每tap中心使用`dot(offset, plane_gradient)`修正；Fast在接收中心采样，无偏移核中心修正。两者都有`min(.5*(abs(gx)+abs(gy)), depth_per_texel)`的有限双线性斜率补偿，保留depth/angular texel bias；没有恢复无界half-texel bias。掠射角、有限cap不能精确等价手动逐texel plane compare，仍存在acne/panning取舍。

PCF1读到的实际texel相对Page Interior范围为[-1,64]；PCF4为[-2,65]，完整4texel Gutter足够。`vsm_page_rect`扩展caster/page交集，`vsm_atlas_position`写完整slot，clear覆盖72×72，Prepared Raster使用相同页边界；没有把tap clamp到interior，没有每tap跨页descriptor查询。

Clip Transition仍只在选中的Ready Fine且临近真正shell、相邻Fine Ready时过滤第二端点；Fallback不成为普通transition端点。因此PCF1是每端点一次，过渡像素最多两次；PCF4最多八次。没有把这一点隐藏为“所有像素恒一次”。

## FrameGraph与生命周期

Demand显式读取当前帧Depth/Key、Camera、Work、Instance和DepthRange更新的constants。Allocation读Demand，Raster读dirty allocation，Commit依赖完整Raster status与atlas写版本，Content Version与Sampling Publication依次发布，Native读取最终lighting directory、sampling constants、atlas和content version。

删除低率Pass owner/preparation/destruction、scope211和图边。Profile仍进入Native material snapshot和FrameProgram key，通过现有publication事务切换；两档绑定同一atlas与comparison sampler，不复用上一档Mask。场景VSM持久owner、FrameGraph池和提交Fence规则保持；没有新增在途帧资源。Abort不提交epoch，Descriptor初始化记账仍只在成功提交后推进。

## GPU布局与Cost Card

删除每Fast工作cell两份16B Guide与1B R8输出，共`33*ceil(W/2)*ceil(H/2)`：1080p单份逻辑工作集17,107,200B，约16.315MiB。去掉Native每像素四Spatial+四R8读取（原理论68B/像素，满覆盖约134.5MiB/frame，不等于实际DRAM流量）。不再写Guide和Mask；删除48B receiver geometry uniform及Resolve constants/descriptor绑定开销。

保留持久页表、16B sampling descriptors、depth32float atlas、requested/priority/summary、raster scratch。投影ABI删除未用footprint尾部16B，统一为416B，不保留退休ABI Adapter。Demand由V5 Fast四分之一像素恢复到全率，两个纹理和必要Work/Instance读取、反投影/边界ALU增加；Native由低率重建变为全率页面查询。满覆盖PCF1为2,073,600次比较/端点，PCF4为8,294,400；V5 Fast PCF4也是2,073,600次，**V6相对V5 Fast没有理论基础比较调用数下降**。收益必须来自删Guide/Resolve/Reconstruction、轻量Demand及更小内核；全率Page Lookup可能抵消它们。

0%受光/空背景：Demand仍有固定全屏Depth扫描与组调度，Native阴影跳过；50%覆盖按实际predicate减少后续查询，固定扫描仍在；100%为上述上界。Clip transition最多使采样端点翻倍；恶劣数值区间可增加页面请求，受完整虚拟window和GPU admission容量约束，不能用截断省工作。真实成本尚未达到比旧Fast降低15%–20%的目标。

## 来源与质量边界

- Reference：Graphics Programming文章[Mark Visible Pages](https://graphics-programming.org/blog/virtual-shadow-maps#212-mark-visible-pages)，固定博客revision `b6c8eef5f75095e2886976a76cf1faa1431ee344`、`blog/2026/2026-10-12-virtual-shadow-maps/index.md`，读Depth逐像素标页和cache思路；本轮未复制文章代码，未移植其128页面或allocator，不对未核定文章许可做可分发代码声明。
- Retained Adapt：Filament `f840f1e6aa65ec915f6bc8a2c67869f5ad631e35` Apache-2.0，`surface_shadowing.fs::ShadowSample_PCF_Low`→Quality内核；四tap/权重/偏移均保留。Fast单硬件比较为本地固定profile。
- Retained Adapt：Timberdoodle `1987cf3b8ddda42585d2470bb5806efbc96c6cae` Apache-2.0距离selector与既有page机制、Sundial `c262b6f16bc1cf9ee41ac9c796d29fa5053e0d3d` MIT页裁剪适配；本轮不改page/raster算法。既有license/NOTICE在`engine/src/render/assets/vsm/`。
- Local：从`04e32ee`实际Depth反投影恢复轻量扫描，新增数值包络、行run聚合、Native诊断；没有恢复旧完整生产链。

Fast边缘更硬、更易阶梯，Quality更平滑；全率receiver纠正的是遮挡信息完整性，不保证Bias、LOD、合法缺页从此消失。室内低粗糙度泛蓝仍是global Sky IBL缺少Local Reflection Visibility，独立后续任务。
