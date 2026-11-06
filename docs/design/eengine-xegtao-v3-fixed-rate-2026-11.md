---
id: eengine-xegtao-v3-fixed-rate-2026-11
state: current
verifies:
  files:
    - engine/src/render/ao
    - engine/src/shaders/xegtao_main.ts
    - engine/src/shaders/xegtao_filter.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/render/program
---
# XeGTAO V3 Fixed-Rate Fast AO

本轮授权替换基线 `588beb52f07a1398cff18a91b0447fcd600e3330` 的全率 Ultra/多遍 Denoise。设计依据用户提供的 `EEngine_XeGTAO_V3_FixedRate_Design_and_Execution.md`，实现事实以本地源码为准；实际结果只读[执行记录](../implementation/eengine-xegtao-v3-fixed-rate-execution-2026-11.md)。

## 固定产品与执行

| 手动 mode | 工作宽高 | slices × steps × 双侧 | Bent Algorithm 2 | 独立 Filter | 最终产品 / Native |
| --- | --- | --- | --- | --- | --- |
| performance | ceil(W/2), ceil(H/2) | 2×2×2 = 8 | 无 | 0 | r8unorm / scalar Lagarde |
| **fast（默认）** | ceil(W/2), ceil(H/2) | 3×2×2 = 12 | 无 | 1 | r8unorm / scalar Lagarde |
| directional | ceil(W/2), ceil(H/2) | 3×3×2 = 18 | 完整 | 1 | r32uint / GTSO |
| reference | W,H | 9×3×2 = 54 | 完整 | 3 | r32uint / GTSO |

W,H 是当前 internal render extent。四档共用 Preparation→Main→固定 Filter→全率 Resolve 的唯一生产链。只有用户显式 mode 决定静态算法、工作率、类型与次数；没有 Adaptive、局部升档、例外队列、AO 自有 history 或本帧 CPU 控制。背景/无效深度退出、几何权重拒绝和无消费者裁剪不改变固定预算。

Preparation 保留 Intel Weighted View Depth mip0–4、完整 padded16 reduction 与 2/4 storage 实现；不使用 SSSR 最近值 Hi-Z 替代。Main 的 preferred representative 为 2×2 左上，若为背景则固定候选中第一个有效实际全率像素。Source UV、radius、NDC/view position 与逻辑 floor-halved mip footprint 均用原全率坐标。`textureLoad(floor(uv*logicalMipSize))` 后 clamp 与旧 point-clamp 等效，物理 padded gutters 不扩大采样域。

不创建全率 normal pass/texture。Main 在实际 representative 的四邻深度上复用 donor edge/normal 数学。WorkGuide 是 rgba32uint（16B/work pixel）：x=完整线性源像素，y=positive view depth 的 f32 bits，z=11/11/10 几何 normal，w=2bit×4 edges + bit8 valid。Guide 供固定 Filter、Resolve 和 debug 使用，不是 SurfaceRecord 或 Receiver 的副本。

Main Raw 是归一化 Visibility（Scalar R8；Directional RGB8 Bent/A8 Visibility）。无旧 `/1.5` working 编码；power 只在 Main，strength 只在最终 Resolve：`clamp(1-strength*(1-AO),0,1)`。Scalar Main 静态删除 Algorithm2 t0/t1 和 Bent 旋转/归一化，固定 distribution²、thin compensation0。Directional 保留完整同 horizon 的方向积分及坐标/codec。

固定 Filter 为工作域 3×3，8×8 group 以 10×10 signal+guide shared tile 运行，3200B/group，所有 lane 在越界退出前通过唯一 barrier。几何权重用代表表面的 depth-plane error、normal dot；Fast固定九个空间权重均为1，完整覆盖每个3×3邻域的正交Latin角度/距离分层，避免随机低频聚团；Directional 在解码向量空间过滤，归一化后重新打包。多轮普通 dispatch，不引入更大 halo/高 LDS megakernel。性能档完全无独立 Filter。

低率 Resolve 的坐标是full_pixel/rate（代表像素中心为rate*work+.5，不能误用cell中心），每个全率像素固定考察四个工作邻居，以真实全率 depth/view position、guide plane、固定双线性空间权重重建。Directional 同时重建目标全率几何 normal 并做一致性权重；无可信邻居为 Visibility1、Bent回到目标几何 normal。不同几何层不借 AO，不追加全率 Main。Reference 的 1:1 Resolve 直接载入/归一化/strength/store，无四邻上采样；其三次 Filter 仍需要完整全率 guide，故本实现明确保留该资源成本。

## Native / SSSR / temporal 合同

Native material publication 中的 consumer 是 `off|scalar|directional`，进入 descriptor/layout/source key，通过现有 candidate/commit/fence 发布，不创建第二套 Renderer。Scalar binding11 是 float texture，最终产品始终全率 R8，无 R32 bridge；Directional binding11 是 uint，保持 Bent camera/world transform、Diffuse IBL steering、Filament GTSO。Off 静态删除 binding11，不创建中性全屏 AO 图。

Scalar 用 material/shading normal 和既有 Lagarde specular AO，无 Bent steering 与 cone/cap 库；Base/Coat 分别使用各自 roughness/NoV。`min(materialAO, screenAO)`、diffuse multi-bounce、direct micro-shadow/VSM min、SurfelGI 的材质 AO 作用域保留。SSSR receiver 的 response/baseline 由同一个 Native 公式写出，Finish 不能二次遮蔽。AO mode/content 改变使既有反射/颜色 history 正确失效；AO 无独立 history。

Scalar performance/fast 使用真实work坐标的固定3×3正交Latin分层：u=(x+y)%3、v=(x+2y)%3，noise=(vec2(u,v)+.5)/3，每个3×3邻域覆盖全部九组角度/距离组合；不以全率偶数坐标子采样Hilbert。FSR3 raster jitter仍提供亚像素变化；不再叠加独立64帧随机跳换。Directional/reference 只有真实颜色 temporal consumer 启用时使用 submitted frame%64，否则固定0。中止/重试复用同一 submitted identity。FSR3/RenderScale 改变 internal extent 后按当前固定 mode 重建，不能自动升降 AO 档位。

## 生命周期与成本卡

GPU extent/dispatch/storage/feature 在创建/执行前验证，R8 storage 要求 texture-formats-tier1。所有工作 texel 全写（背景写 neutral+invalid guide），全率最终像素全写；odd尺寸裁剪到实际 source。Scratch 由既有 FrameGraph transient pool/alias/retirement 管理，Hilbert LUT 与有限 PSO 属设备期。Mode/enable/strength0/空场景/unlit/resize/retry/device loss 均由原事务与资源生命期闭合，不新增 submit。

1080p Fast 逻辑资源（未扣 alias，不等同整卡显存）：padded 1920×1088 mip0–4 R32 = 11,130,240B；WorkGuide 8,294,400B；Raw/Filter 各518,400B；Final2,073,600B，合计22,535,040B，另有16,384B Hilbert与96B uniform。池保留与退休资源单列，不用最终图的75%缩小冒称整个 AO/Renderer 内存缩小75%。

Main horizon 深度 tap 上界 Performance4.15M、Fast6.22M、Directional9.33M、Reference111.97M/1080p；不含 weighted mip、法线与重建查询。有效背景0/50/100%时该项约0/3.11/6.22M（Fast），Prep/全率Resolve固定税仍存在。Fast删 Bent与全率 normal/write，但增加 guide与四邻 full resolve；Main无 atomics/barriers，Filter3200B与一次barrier，Resolve无group共享。Pipeline/dispatch分别为 prep(设备2/4 storage固定数量)+Main+profile.filters+Resolve。带宽包含 R8/R32 signal、16B guide与全率depth，不能由 tap 比例推断耗时收益。

质量取舍是授权的一部分：Fast/Performance 缺失真实 Bent 方向、较少 slice/taps、薄/亚像素接触与边界中性缺口，单帧噪声更明显；不宣称 Ultra 等质量。Directional/Reference 为显式高质量选项。完整场景图像、Owner/Native/GPU Span/FPS/实际资源账分别验收，不通过关闭 SSSR/VSM/FSR3 等换取收益。
