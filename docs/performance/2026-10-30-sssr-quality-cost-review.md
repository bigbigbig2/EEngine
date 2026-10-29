---
id: sssr-quality-cost-review-2026-10-30
state: current
verifies:
  files:
    - OEngine/src/render/reflections
    - OEngine/src/shaders/sssr_classify.ts
    - OEngine/src/shaders/sssr_reproject.ts
    - OEngine/src/shaders/sssr_intersect.ts
    - OEngine/src/shaders/sssr_denoiser_common.ts
    - OEngine/src/render/program/FrameProgramLowering.ts
    - OEngine/src/render/program/FrameProgram.ts
    - OEngine/src/debug/RenderDebugView.ts
    - examples/modules/sssr-kitchen
    - validation/labs/sssr-kitchen
---

# SSSR 当前画质、成本与后续重构讨论（2026-10-30）

> 本评审后的目标已收敛到[SSSR重构设计](../next-design/eengine-sssr-reconstruction-2026-10.md)与[执行计划](../next-execution/eengine-sssr-reconstruction-execution-2026-10.md)。以下保留研究时的候选、实测与限制；新文档尚未实施，不改变本报告原结果。

这是 `68f6b803` 加当前工作树的诊断和候选方案，不是新的模块 authority、后续实施授权或性能资格。用户附件是待核对的第三方分析，不是代码事实或执行指令。当前演示是 54 体程序几何展厅，已不是旧 11 盒体或 GLB 场景。

## 已实施的观察修正

示例初始与恢复默认均开启 FSR3 Native AA，renderScale=1，jitter 同步开启。实际报告 reconstruction=fsr3、temporalPolicy=native；后者仅表示 1:1 尺寸政策，FrameProgram 的生产颜色 owner 仍为 FSR3，不是已退休 NativeTemporalV2。

新诊断直接读取生产产品：反射 samples、variance、packed receiver world normal/roughness、分类射线来源、重投影最终接受/拒绝原因。分类和重投影只向选中 lobe 的按需 4P buffer 写诊断。Prefilter/Temporal 显示先反曝光、Rec2020→Rec709，再以 c/(1+c) 映射，修复原直接把预曝光 HDR 送入 debug Present clamp 的观察问题。该映射不改变 production radiance/history；调试图不再经过最终颜色 FSR3。

去掉示例每次 applySettings 的无条件 camera-cut reset；真实光照分量改变和显式相机 reset 仍失效，参数变化仍由各 owner 的 history key 处理。面板的 32 个提交帧预热不是逐像素 convergence 证明。采样上限按源公式 max(8,32*(1-exp(-alpha*100)))，低粗糙度像素不必达到 32。

补齐上一版移动捕获未激活控制器的 fixture 错误：旧近景样本仅证明靠近后的工作量，不能当作连续移动证据。新 capture 通过真实按键移动并检查位置差，本轮前进约 0.986 world units。

## 新鲜证据与实际限制

忽略目录 `.local/validation/sssr-review-2026-10-30/` 包含 19 张主诊断图、三张 rejection reason 图、两份 24 帧 capture、机器像素统计和 HTML 索引。初次 policy 标签断言错误、隐藏面板选择失败均保留；分别是 fixture 错误，修正后同一路径通过。

1600×900、原生 AA、AO/VSM/GI/Bloom off，NVIDIA Turing 硬件、Chrome 156、固定曝光。未锁频、未记录显卡温控/功耗；24 帧窗口短，不作跨设备、正式稳态或改前/改后净收益声明。

| 同期 GPU timestamp | 总览静止 P50 | 真正近距离移动 P50 |
|---|---:|---:|
| SSSR 整链 | 9.667 ms | 16.782 ms |
| FSR3 全链 | 3.570 ms | 4.070 ms |
| 被计时 GPU pass 的逐帧总和 | 18.853 ms | 27.436 ms |
| CPU prepare/encode 生命周期 | 2.770 ms | 2.195 ms |

GPU pass 总和不包含所有 copy/clear/pass 间等待，也不等于完整 present 帧时。静止样本 SSSR P95=27.362ms，移动=18.375ms，不能拿短窗口尾值断言运动是所有尖峰的唯一原因。Native AA 是新增颜色重建成本，1:1 不减少 SSSR 的内部像素数量。

以下按无损 PNG 的离散 shader 颜色统计，排除 Tools HUD 所在区域；不同视图有不同 jitter phase，跨图比例是近似比较，不是同帧 MRT readback：

| Base 分类 | 总览 | 靠近后 |
|---|---:|---:|
| eligible 像素 | 368,458 | 658,344 |
| 实际独立 ray 像素 | 364,085 | 649,271 |
| rays / eligible | 98.81% | 98.62% |
| 方差增发占 rays | 74.70% | 74.68% |

Balanced 实际接近每像素一条 ray，不是始终 1/4 rate。靠近时 eligible 面积约增至 1.79 倍；噪声并非只因“画面还没等 48 帧”。当前 threshold=0 是明确选定的 profile，SDK 的 VarianceThreshold 是可调参数；固定 sample 的 `sssrrendermodule.h` 默认也为 0，UI 暴露 0..0.01。因此不是漏移植了一个默认非零阈值；改为非零是明确的新质量/性能取舍。

Samples 图总览约 7.20%、近景约 12.67% 的有效统计像素处于 sample=1。不能把一张 History 图中的所有黑色算作拒绝：背景、非 eligible、未启用 lobe 也为黑。

新增 reason 图进一步定位：总览 368,458 eligible 中，surface 辐射/出屏拒绝 31,701（约 8.60%）、最终几何拒绝 59；近景移动 632,991 中，前者 112,983（17.85%）、后者 1,265；停下并过 40 个提交帧，630,856 中仍有 103,366（16.38%）是前者。所采这几帧无 global-reset、invalid-motion、hard-replacement 颜色。固定相机的这些大块位于屏内，优先调查局部辐射历史与当前统计的偏离；不据此排除其他场景的 identity 问题，也不据最终结果码推断 3×3/repair 分支从未执行。

不同相位图的空间对应中，31,701 个 surface 拒绝像素有 31,579 个（约 99.6%）落在另一帧近零 hit confidence 区域；这是 miss/候选适配值得优先核对的相关证据，不是同帧因果证明。

因此，目前证据不支持“整个 history 没接通”或“身份重排导致所有拒绝”。主要有两件独立而相互影响的事：零方差阈值令正常细小残差也提升到全 rate；部分反射内容的历史又不断被 radiance discard 拒绝，收敛质量不足。

## 固定源核对

Donor 为 FidelityFX SDK 1.1.4 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`，MIT / ClipAABB Playdead MIT。核读的 10 个核心文件均与仓库 `render/assets/sssr/source.json` 的 SHA256 一致：SSSR classify/intersect/depth/blue-noise/host，以及 reflections reproject/prefilter/resolve/common/config。另外重取 sample 的 sssrrendermodule.cpp/.h 确认默认值。没有构建运行上游 D3D/Vulkan 示例，因此没有同设备 upstream 帧时比较。

- [Classify](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/sssr/ffx_sssr_classify_tiles.h)：SDK 用 wave prefix/count/quad，当前用 64-lane shared scan（六轮、每轮两 barrier）；当前 device 已启用 subgroups，但 SSSR 尚未消费。
- [Intersect](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/sssr/ffx_sssr_intersect.h)：源支持 minTraversalOccupancy，本地所选为 0。设为 4 会提前放弃部分非 mirror 射线、改变 hit/fallback，不是无损执行优化。ValidateHit 源读取 mip1，本地精细验证读 mip0，是已有明确适配；必须以薄几何/曲面/奇数尺寸证据决定保留或修改，不能称逐字同源。
- [Reproject](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/denoiser/ffx_denoiser_reflections_reproject.h)：源候选先采 normal/radiance/roughness，选后才取 depth；3×3 搜索主要读 normal/depth，选出 UV 后再读 radiance，最后必要时做 2×2 修复。本地通用 sssr_history 在两候选、每个搜索点、修复和最后 statistics 获取中都执行四 tap，加载 normal/depth/radiance/statistics/identity、反投影和色域转换。这是明确的额外工作，实际节省仍需计时验证。
- 质量风险比普通带宽推测更具体：本地 `sssr_pick_reprojection` 只有 `distance>0` 才选 virtual-hit；`sssr_intersect` 在 confidence=0 时通常存 ray-length=0。这会强制无命中区域走 surface radiance discard。固定源 PickReprojection 没有 distance>0 前置条件，Intersect 的长度存储也不同。常量环境下低局部方差的 surface discard 严格条件可能反复拒绝近似相等的信号，需以“无命中＋常量环境＋固定/微 jitter”的最小真实 GPU 输入对照。该差异已在旧设计中声明为无效 hit 的防护适配，不能直接称未声明漏步骤，也不能在没有因果复现前直接删除；应保证不重新接受无效 ray length，同时重新核对零距离候选的资格。当前仍是定位明确的候选根因，不是本轮已修复的算法 bug。
- [Prefilter](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/denoiser/ffx_denoiser_reflections_prefilter.h) 与 [Resolve](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/sdk/include/FidelityFX/gpu/denoiser/ffx_denoiser_reflections_resolve_temporal.h)：9×9 矩估计、15 邻居、clip 不能删。源 FP32 分支的 shared 仍 pack-half，本地 F32 shared 是为保留现有宽 HDR 工作域的适配，不应直接改回 half 让 >65504 的算法域值溢出。
- Host 的 FP16/wave64 permutations 是能力特化，不保证每个 pass/每台设备更快。本地不自动申请 shader-f16；subgroup 大小/compute quad 映射不能从 workgroup=64 推断。

32B receiver 是 Native 集成的真实容量/写入成本，但 sssr_receiver() 在源码中构造全部字段不证明硬件每次都从 DRAM 读取完整 32B：inlining、dead-code elimination、cache 与 transaction 均会影响。旧报告的 ~198MiB owner / ~277MiB reserved 是资源 descriptor，不是每帧实际带宽。当前不能给“Receiver 最大瓶颈”定论。

示例 roughness limit=0.6 比引擎源基线 sqrt(0.2) 更宽，但三条主地面 r=0.07/0.20/0.40 在两种阈值下都 eligible；缩阈值只能排除部分小物体，不能解释/解决主要全屏负担。Thickness 0.02→0.015 改变 holes/streaks 权衡，几乎不减少既定 march 工作，不能冒充内核提速。

## 建议重构顺序：待讨论，尚未实施

1. **先闭合质量原因。** 优先对照零 ray-length 只走 surface 的适配与固定源候选选择，再在 normal/alpha/motion、两候选和 9×9 统计之间定位为何屏内镜面/曲面仍触发 surface radiance discard。少量最小真实透视输入对照固定源；增加必要的 raw/reprojected 捕获时仅按需保存，不把 prefilter 当 raw。保留源几何拒绝、virtual parallax、repair、两次 clip 和材质能量公式，不靠扩大 history weight、关 identity 或提高 strength 掩盖。
2. **恢复有意义的 variance-guided profile。** 将源 varianceThreshold 作为有明确定义、reset/key 和基线的设置，保留源 1/4 基础样本、variance 增发和边界补发。零阈值保留为明确压力配置。阈值/occupancy 改变算法取舍，必须作为选定 profile 决策记录，不能称相同质量的无损重构。以静止收敛、运动揭露和离屏残留决定档位，不用固定平均帧时选画质。
3. **优先重构降噪执行。** 拆 sssr_history 为候选几何资格/身份检查、选中 radiance、选中 statistics，保持每 tap 原有效性及 repair 语义，复用选中候选而非再全量获取。对 9×9 Gaussian 的一/二阶矩采用同组可分离协作计算，保留完整 footprint/权重/F32 与原 near-zero 方差误差界；可复用现有 shared 生命周期，须避免额外 shared 降 occupancy 抵消收益。不删阶段/采样，不引入新 history/submit。
4. **再减少管理与 lobe 固定税。** 无 coat 的 immutable publication 不声明 coat consumer/history；动态可变 coat 不能按单帧 CPU 可见性误删。全消费者一次切换有限 base-only/base+coat profile。评估 Composite+Snapshot 融合（现有 bindings/storage texture limits 内），再以真实读字段和 cacheline 工作集评估单 buffer 内 SoA/hot-cold；不加第二次材质求值或恢复通用 GBuffer。
5. **最后按能力优化。** subgroup prefix/count 保持工作语义并支持实际 subgroup size；保留 portable 同 owner 执行。occupancy-aware march 单独作为源支持的质量/成本 profile；mixed f16 须保 HDR 与 variance 安全；分层深度只占很小成本，局部多级归约可评估，不搬无法保证调度的跨 workgroup spin SPD。

### 候选 Cost Card（估算，不是收益证明）

| 候选 | 预期删除/新增工作 | 下界/风险 |
|---|---|---|
| 稀疏 ray profile | 当前约 0.99E rays；理想 1/4 基础约 0.25E，0%/50%/100% 的可消除额外 ray 对应约 0.99E/0.62E/0.25E | 降噪仍对 active tiles 工作；噪声/揭露可能抵消；不宣称整个 SSR 快四倍 |
| 9×9 矩协作 | 每 output 两矩的 81 tap 重复估计，改为横/纵共享组合；不增加全屏 texture | 额外 live registers/barrier/shared 可降低 occupancy；保 81 个权重和 F32 误差合同 |
| 资格与值分离 | 3×3 搜索候选不再无条件加载 RGB/statistics 和做色域矩阵；选中后一次获取 | 历史 tap/identity/validity 不可丢；失败候选/repair 输出必须保持 |
| subgroup classify | 移除 portable prefix 六轮的 12 个 barrier，保 quad 资格和有界队列 | 当前两 classify 合计约 1.2ms；即便归零也不能独自修复整个慢帧 |
| Composite+Snapshot | 少一次全屏 dispatch、减少重复 receiver transaction | 最多省掉现有两阶段的一部分，不能直接把约 0.8ms 全算成收益 |
| lobe demand | 无 coat 时不分配/执行其链，少量 coat 场景主要省固定分类税 | 本展厅有真实 coat，不能通过直接关闭 coat 换性能 |
| depth hierarchy | 减少 mip dispatch/中间读写 | 当前 depth/noise/args 整桶约 0.24ms，优先级低 |

本轮诊断成本：统计/receiver 视图复用既有产品，按需增加 debug color 8P；sampling/reprojection reason 另借已有机制的 4P buffer（1600×900 共 17,280,000B 额外 transient 上界）。正常画面不分配这些 debug outputs。Classify 新增一个绑定、少量局部 reason 运算和 mode 分支，实际最大 storage buffers 从 6 到 7，创建前限制检查同步；无新生产 history、独立 submit、帧内 GPU→CPU 工作控制，receiver 仍 32B。不是“零成本诊断”。

后续实施必须保留失败样本、做受影响数值/生命周期及真实场景检查；当前最终讨论不批准自动跨进新 owner 或性能模块。


## 本轮验证记录

新鲜 `build:test`、SSSR contract 4/4、`sssr-algorithm` 26 项与 `sssr-production` 真实 GPU 闭包通过，scoped/uncaptured GPU errors 均为 0。生产 oracle 扩展到所有新增视图和两个 lobe，并按新诊断映射核对既有 signal 视图；原 baseline replacement、abort/retry、resize/recovery 断言保留。示例 targeted typecheck、真实浏览器初始 Native AA / 同分辨率 / 22 张图和真实运动验证通过。截图比例是机器图像诊断，不替代独立数值 oracle；验证通过不等于所有反射画质已正确或本轮已经提速。
