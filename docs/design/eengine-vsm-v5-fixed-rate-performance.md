---
id: eengine-vsm-v5-fixed-rate-performance
state: current
verifies:
  files:
    - engine/src/render/vsm
    - engine/src/gpu/GpuVsmReceiverAbi.ts
    - engine/src/gpu/GpuVsmFilterAbi.ts
    - engine/src/shaders/vsm_receiver_demand.ts
    - engine/src/shaders/vsm_sampling.ts
    - engine/src/shaders/vsm_reconstruction.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/render/program
---
# VSM V5：固定低率阴影与硬件 PCF

本轮实施基线 `3abfa913bb1cffb421980a2012cf9325376a74db`。本设计描述当前生产代码；实际验证、原失败和未覆盖项见[执行记录](../implementation/eengine-vsm-v5-execution.md)。替代旧 VSM Quality 设计的接收/采样决策，继续保留既有页面、Meshlet Raster 和提交生命周期。

## 基线与最终架构

基线 `VsmReceiverDemandPass` 对全内部尺寸 dispatch，每个有效 Receiver 以 Depth 反投影产生 selected/adjacent Fine 请求；128-slot workgroup 聚合后发布 requested bitset、priority 和 active word summary。Residency 使用 stable compaction、indirect histogram、missing prefix、dirty bitset、bounded selection、Fine/Coarse fallback。NativeSurface 在材质 Bin 的每个有效全率 Receiver 中执行默认 Castaño 9 Gather，逐分量手动比较；另有 point/PCSS 分支。Raster 后 Content Commit 与 Sampling Publication 是真实可消费边界。

当前只有一套页面生产系统。默认 `renderer.setVsmSettings({ quality: "fast" })`，手动 `quality: "quality"`。质量字段进入 native material snapshot 与 FrameProgram topology key，沿已有 material publication 事务切换。无自动切档、独立 shadow history、CPU readback 控制、逐页 CPU 调度或额外 submit。

```text
VisibilityKey + Depth + FrameGeometry + FrameInstances
  -> 固定 Receiver Guide + Demand（Fast 2×2 / Quality 1×1）
  -> Admission / Residency / Dirty Selection
  -> 独立 Shadow Meshlet Work / 完整 gutter Raster
  -> Content Commit -> Content Version -> Sampling Descriptors
  -> Fast: 低率 R8 Resolve -> NativeSurface 几何重建 -> Direct Physical Sun
  -> Quality: NativeSurface 全率同一硬件 PCF -> Direct Physical Sun
```

## Receiver 与共享 Guide

Fast 尺寸 `ceil(width/2) × ceil(height/2)`。每个 cell 固定读四个候选，核对有效 Reverse-Z Depth、VisibilityKey generation/capacity、Active/ReceivesShadow、opaque/lit flags。最大 same-instance/相近深度 cluster 获胜，平票选择更近的 Reverse-Z 前景，再按固定像素顺序。一个 cell 永远只选一个代表，复杂边界不会增加 query。

对唯一代表复用 `surfaceGeometryCompletionWgsl(... needs=position)` 与 `primary_surface_position`：只恢复三角形位置/几何平面，不求材质/贴图/PBR 属性；现有 FrameGeometry cached clips 和 exact source miss 路径继续有效。这样 Demand 与 Resolve 使用完全相同的 f32 world position，避免 depth 量化在离散页边界改变 lookup。Guide 所需精确几何仅恢复一次，Resolve 不重复解码。Quality 当前仍恢复所选全率 Receiver 的精确平面位置，避免两档页选择不一致。

32 B/cell 分成两份纹理，Native 只读 16 B spatial：

| 产品 | 格式 | 内容 | consumer |
| --- | --- | --- | --- |
| Resolve Guide | rgba32float，16 B | 精确 world xyz，padding | LowRateShadow |
| Spatial Guide | rgba32uint，16 B | selector-relative plane offset f32 bits、oct snorm16 normal、完整 instance slot、representative xy16 | Resolve、Native |
| Visibility | r8unorm，1 B | 标量 visibility | Native |

plane offset 用**解码后尚未归一化的 oct normal**计算，并以相对于 view-family selector 的 position 表达，避免 oct 误差在大坐标产生巨大误差。Consumer 使用同一 selector，而不是各视图 camera；平方距离/normal 条件显式保留 normal 长度尺度。Resolve 仍归一化 normal 后查询 PCF。position、inverse VP 和 jitter 使用当前同帧 GPU camera；Finite/Infinite/透视/正交复用已有 homogeneous ray/plane 数学，不新增另一套相机恢复。当前生产集成验证用透视相机，正交独立 GPU 回归仍未覆盖。

Guide 与 Demand 融合一个 8×8 dispatch，所有 lane 在页面发布 barrier 前不退出。复用原 hash overflow 直接原子发布、priority、requested bits、active summaries、coarse coverage、GPU admission/allocation。固定核完整 footprint 不超过 gutter，不再生成通用跨页 footprint 循环。Demand 请求 selected/adjacent Fine，并保留各层完整 Coarse；邻层 Fine fallback 只能消费已发布 ready 描述符。

## 四次硬件比较

固定来源：Filament `f840f1e6aa65ec915f6bc8a2c67869f5ad631e35`，Apache-2.0，`shaders/src/surface_shadowing.fs::ShadowSample_PCF_Low`。保留 3×3 Gaussian 的两轴权重、偏移、四个乘积权重和 `1/16` 归一化。其余 shadow profiles 没有移植。

生产使用 `textureSampleCompareLevel`，comparison sampler 为 `greater-equal` + linear min/mag。Reverse-Z 关系为 **reference >= stored 则可见**；stored > reference 则遮挡。Reference 下界 `max(0, corrected)` 使 clear=0 在负 Reference 时仍中性可见，保留正常范围外正 Reference 的可见语义。合法 raster depth32float 写域有限；nonfinite 世界位置被拒绝，未把非法 NaN Atlas 当合法存储值。

保留 depth/angular bias texel 参数，每 tap 中心做 `dot(center-receiver, plane_gradient)`，再加 `min(0.5*(abs(gx)+abs(gy)), depth_per_texel)` 的双线性 slope mismatch 补偿。误差补偿有一shadow texel上界，防止掠射角产生任意大的正偏置；每中心plane修正保持。这是用户授权的低成本近似，不能称与旧四分量plane reference完全等价。极端斜面仍需注意hardware共用reference造成的acne与panning取舍。

64 interior + 4×2 border，pitch=72。独立穷举确认全核 texel 局部索引落在 `[-2,65]`，完整四 texel gutter 足够。`vsm_geometry::vsm_page_rect` 将几何 culling bounds 扩至 gutter，`vsm_atlas_position` 和 prepared raster 将完整 page rect 光栅到物理 slot；不存在 interior clamp 或每 tap 跨页 descriptor 查询。Raster 的完整几何覆盖属于已有 owner，代码和数值/生产画面共同检查；没有单独逐 texel gutter raster golden。

Clip selection 每 query 一次，resolved query 保留 Fine/Coarse/target status；沿用原距离 selector 的数学以免改变舍入边界。仅 selected ready Fine 且处于 transition shell、相邻 Fine ready 时取第二端点。Coarse fallback 和已落到相邻 Fine 的应急结果均不作为普通 transition 起点。

## Resolve 与 Native

`VsmLowRateShadowPass` 仅 Fast 存在，固定 8×8，一个 dispatch。输入 Guide、Spatial、当前 sampling constants、发布后的 descriptor segment、depth Atlas；输出 R8。`texture-formats-tier1` 和 WGSL `texture_formats_tier1` 已由现有 Renderer 初始化协商，真实 Chrome/Dawn 编译与执行通过。

Fast Native WGSL 不含 `vsm_sample_directional`、hardware compare 指令，也不绑定 Atlas/sampler。固定四邻居在生成的 WGSL 中常量展开；先比较完整 instance slot，代表像素直接保留查询值；其它像素以 normal agreement≥0.95、selector-relative plane residual 拒绝不兼容表面，再按 bilinear screen-distance 权重归一化。距离判断用平方形式，无四次 oct normalization 和额外 rational proximity 权重。跨 Meshlet/Primitive 连续平面可兼容，无需完整 VisibilityKey 相等。不同实例、墙/地面折角和不同平面会拒绝。没有兼容邻居时返回1；未采样薄表面可能变亮，这是明确的质量限制，无隐藏全率查询或 blur。

只替换 Direct Physical Sun visibility 输入，沿用 BRDF、Receive Flags、material AO、XeGTAO micro-shadow、SSSR response、GI、HDR/FSR3 的既有组合边界。Quality 全率直接 query，使用共同新 PCF，不生成全率 mask。

调试 `visibility` 显示重建后结果，`low-rate-visibility` 在 Fast 直接显示 raw cell；Quality 显示全率 visibility。clip-level/page-state 保留冷调试查询。

## FrameGraph、生命周期与容量

显式依赖：Visibility Depth/Key/FrameGeometry/FrameInstances -> Guide/Demand -> Allocation -> Raster -> Commit -> Content/Descriptor Publication -> LowRate Resolve -> Native。Resolve 绑定 Final Pixel directory 的**完整且精确 descriptor 子段**，不会把 solar/local 数据解释成 descriptor。两个 Guide 和 R8 是 FrameGraph transient，随现有 command resource pool/submission ordering/fence 退休；没有新跨帧 history owner。Quality 无全域 Guide consumer，仅绑定两个 1×1 dummy storage 输出，shader 不写它们。

关闭 VSM 的 constants.depth_range.w=0，Fast 重建显式返回1。resize/profile 改变图/pipeline，旧 Surface binding snapshot 由现有 fence 保留。Abort 不推进 generation/descriptor initialized bookkeeping，重试重新编码；device recovery 重建所有 owner。页面 Dirty 在提交前不会变 ready，不以保留旧错误深度降低 raster 成本。

1080p Fast：每份 Guide 8,294,400 B，两份15.82 MiB；R8 518,400 B（0.494 MiB），总 `17,107,200 B`（16.315 MiB）/工作域。三个完全不复用的在途域上界48.94 MiB，另加 pool 保留及独立 Surface binding references；实际 allocator 可按 queue 顺序复用，不能把16.315 MiB冒称整个设备峰值。此次完整场景 accounting peak 约 Dungeon273.64 MiB、Sponza469.45 MiB，但该现有 accounting 未覆盖所有持久 VSM allocations/driver memory，不能称完整VRAM峰值。

## Cost Card 与取舍

旧满覆盖1080p：2,073,600×9 Gather=18,662,400调用。Fast：518,400×4 Compare=2,073,600，理想调用量11.1%，不含transition。每有效Fast cell最多两个端点，每端点四次compare；无效cell不query。Guide固定写32 B/cell、Resolve读32 B/cell+写1 B/cell；Native最坏四份16 B Spatial+四个R8 load（68 B/receiver），缓存复用不等于零带宽。聚合原子数量依实际page重复度，hash满时保留完整需求。新增一个低率dispatch，无shared blur/history，Material Bin无cross-lane barrier。

0/50/100%有效屏幕覆盖时仍承担Guide完整写域与Resolve输出写域，只有有效代表才读几何/query。0%时新增pass/写域为净税；50%和100%的净收益取决于重复几何恢复与Native重建带宽。已依据首轮成本删除Native四次反投影，改为plane residual；不根据场景/帧时改变执行profile。真实测量见执行记录，不用理论调用量证明40%–60%目标。

删除旧9 Gather/manual bilinear、point/PCSS/noise函数与设置、noise loader和lighting noise segment、退休filter microbenchmark。S3 reference仅留测试目录，不进入生产。固定页面尺寸、预算协商、admission/residency/dirty/content owner保持原实现。

剩余限制：低率无法恢复所有未采样薄表面；无独立Temporal去闪烁；手动Quality保细节但查询更多；动态大场景Dirty收敛与极端斜面接触数值仍需更长压力/画质矩阵。本轮没有旧Renderer同条件ABBA，不宣称相对旧版完整阴影GPU节省40%–60%。
