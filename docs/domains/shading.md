---
id: domains/shading
state: current
verifies:
  files:
    - engine/src/render/lighting/OpaqueDeferredLightingPass.ts
    - engine/src/shaders/opaque_deferred_lighting.ts
    - engine/src/shaders/deferred_surface_read.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/surface/NativeExecutionTiles.ts
    - engine/src/shaders/native/native_surface.ts
    - engine/src/render/lighting/LocalLightWorkGenerator.ts
    - engine/src/shaders/ao/inline_vbao.ts
    - engine/src/shaders/gi/gi_cwbvh8.ts
    - engine/src/render/reflections/SssrRuntime.ts
    - engine/src/render/surface/NativeTransparency.ts
    - engine/src/render/passes/EnvironmentResolvePass.ts
    - engine/src/render/environment/FogView.ts
    - engine/src/render/environment/LightShaftsPass.ts
    - engine/src/render/gi/GiRenderer.ts
    - engine/src/render/gi/GiWorldSdf.ts
    - engine/src/render/gi/GiSurfaceCache.ts
    - engine/src/render/HierarchicalZBuffer.ts
    - engine/src/render/gi/GlobalIlluminationSettings.ts
    - engine/src/render/gi/GiScreenProbes.ts
    - engine/src/shaders/sssr/sssr_intersect.ts
---

# Shading, Lighting, Effects & GI

## 当前生产主链（按执行顺序）

按 `FrameProgramLowering` 的生产消费者定位。全引擎 V2 重构与七大跨系统合同见[终局架构 V2](../design/eengine-endgame-architecture-v2.md)与[重构计划 V2](../design/eengine-endgame-refactoring-plan-v2.md)。

| 阶段 / Owner | 核心源码入口 | 当前实现事实 |
| :--- | :--- | :--- |
| **G-Buffer** | `NativeSurface.ts`、`native_packet_visibility.ts`、`native_execution_bins.ts` | 2B 硬件路径和剩余 winner 的 Compute 求值共享 Split MRT。基础 RT0/1/2 共 16 B/px，扩展 RT3 开启时整图另分配 16 B/px。uniform tile 保留 8×8 局部性，mixed tile 再压实。 |
| **太阳** | VSM（`render/vsm/*`）、`OpaqueDeferredLightingPass` 的 `sun shadow mask` | VSM 页采样（PCF / PCSS）+ 云影，在 DeferredResolve 中计算。 |
| **局部光** | `LocalLightWorkGenerator.ts`、`OpaqueDeferredLightingPass.ts`、`restir_di.ts` | 工作生成的 DIRECT/SPARSE 与着色选路分开。正常时域输入下，按 `activeLocalLightIds.length` 选路，≤8 直算，9–16 有活动局部阴影走 B、否则 A，>16 走 B。矩形光 LTC、局部 VSM、Bend 与额外 ambient fill 各自核账。 |
| **AO** | `shaders/ao/inline_vbao.ts`、`OpaqueDeferredLightingPass.ts`、`GlobalIlluminationSettings.ts` | Card H/M5 退役 `ContactAoPass` 与 `XeGtao*`：开启时执行 1 个超薄半分辨率 `32-bit VBAO` Compute Pass（`16-tap + HZB < 0.35 m`、`2×2` Checkerboard 帧间抖动、双瓣 `Bitmask-GGX`），Pass 2B 复用 GI 6×6 LDS 双边权重与条件区间比 `W_micro(ρ)`；关闭态严格 `0 Pass / 0 B`。 |
| **GI** | `GiSceneLease.ts`、`GiWorldSdf.ts`、`GiSurfaceCache.ts`、`GiScreenProbes.ts`、`GiSceneMaterials.ts`、`GiDynamicClassifier.ts` | 三级稀疏 World SDF（`0.1 / 0.5 / 2.0 m`，L2 远场覆盖 `±161 m XZ / ±63 m Y`）+ 每页 4 B 覆盖原因标志；`2¹⁸` 个 `72 B/cell`（`18.00 MiB` + `32 KiB` 活跃位图）墓碑安全开放寻址 `SHaRC 2.0` 表面缓存（128-WG 活跃位图 `decay` + 间接派发 + `SH-L2` 屏幕探针就地回灌）；空间页脏位图与 `4C` 计数-扫描-散射命中材质队列；每 16 px 一探针，`performance/quality` 各 8/32 射线、4×4/8×8 八面体。 |
| **反射** | `SssrRuntime.ts`、`sssr_intersect.ts`、`GlobalIlluminationSettings.ts` | 屏幕 Hi-Z、上一提交雾前辐亮度、GI 方向探针与有界世界查询（L2 远场扩至 `144/512 m`）。GI 实际激活时 `giEffectiveSssrSettings` 默认收窄上限到 `0.35`；V2 `H/M7` 将重构为 `HybridReflectionsRuntime`（`64-Bin` 解耦与 `r < 0.25` 精确三角补查）。 |
| **光照合成** | `OpaqueDeferredLightingPass.ts`、`opaque_deferred_lighting.ts` | `NativeSurface/DeferredResolve` 按有效 GI、IBL、反射来源与置信度合成。Capture 可写五主项。Mode A/B 的局部漫射、环境与多跳等测量限制见[验证入口](../VALIDATION.md)。 |
| **透明、统一雾与环境合成** | `NativeTransparency.ts`、`FogView.ts`、`LightShaftsPass.ts`、`EnvironmentResolvePass.ts` | 默认 Post-TSR Separate Translucency（间接光读背后不透明表面的 GI 探针，2026-12-10）；按需四近层 + 加权尾 WBOIT（间接光为天空 IBL）。W2 三段统一雾（`0.5–300 m` 时域 3D Froxel + `> 300 m` 双层解析高度雾 + 可选 `1/4` Res 远景太阳光束）；`EnvironmentResolvePass` 统一输出 FinalHDR 与时域遮罩。 |
| **体积云视图（`CloudView`）** | `CloudView.ts`、`CloudTemporal.ts`、`PhysicalWeather.ts`、`shaders/clouds.ts` | 引擎默认（2026-11-24）1/2 内部分辨率网格 + 4×4 交错、march jitter 开、Catmull-Rom 合成；1/4 网格只允许 smooth（sharp 被夹到 2×2 texel 会出 4×4 像素阶梯）。全分辨率网格必须配 8×8 交错（2×2 时积分约 15.7 ms）。已知缺口：相机运动时细节约减半。实测见[体积云分账](../performance/clouds.md)（总纲见[统一性能与画质度量账本](../performance/README.md)）。 |

## GI 设置与内容约束

- **公开设置**：`globalIllumination: { enabled, profile: "performance" | "quality", contactOcclusion, shortRangeAoRadiusMeters, sssrMaxRoughness }`（`GlobalIlluminationSettings.ts`，默认关闭）。
- **Owner 链**：`RendererCore` → `GiRenderer`（每个 World 一个；本帧第一个 View 驱动 World）→ `GiSceneLease` + `GiWorldSdf` + `GiSurfaceCache` + `GiLightGrid`（每 serial 一次）→ 每个 View 的 `GiScreenProbes` → NativeSurface / DeferredResolve 绑定 17/18/19、反射绑定 27（八面体方向辐亮度）。
- **覆盖边界**：既有内容约束要求墙厚 ≥ 10 cm。体素尺寸本身无法保证遮挡；需核对资产实际 mip、MASK 标志、动态排除和候选完整性。更薄几何的真实遮挡由 M3b 单独验证。

### 已知陷阱（不要重复）

- 多次失败来自 **fixture 自身**（stride 没随 ABI 迁移、assert shim 缺 `rejects`、共享 Scene 导致正确的 stale 拒绝、跨 device readback）。修 fixture，不放宽生产断言。
- WGSL 保留字（`self`、`meta`、`target`、`filter`、`layout`、`active`）只在真实编译时暴露，必须真实编译，不能只做字符串检查。
- **判断 GI 是否生效，看是否消费了非中性的产品，不看 `enabled`。**
- **未提交命令里新建的 GPU 资源**：命令被中止时，必须由回调释放（`GiGpuOwner.releaseUnsubmitted`），否则会累积到超过准入字节数。
- **换材质对象会重建 `GpuNativeMaterialScene`，revision 从 1 重新开始**：重建判定必须用 `(identity, revision)`，不能只比 revision（B1 L4 缺陷）。
- **追踪 kernel 的计时对 WGSL 写法敏感**：比较计时必须用同一个着色器哈希。
- 端口 1723 会触发 `ERR_UNSAFE_PORT`，属于环境失败，重跑即可。

## 已退役

- **Surfel GI V2 与 WorldRay BVH/BLAS**（W5 删除）；**GI V3 M2–M5 的 exact/fragment 表示、多轮查询、逐光源阴影、`GiView`/`GiScreenGuide` 与 `giGuide` profile 轴**（W4a/W5 删除）。退役过程见[最终收敛执行记录](../history/implementation/eengine-final-convergence-execution-2026-11.md)（W4a–W5）。

## 已知缺口与待处理项

- **单帧热点与冷编译耦合**：Bistro `NativeSurface` 受遗留 `!usesVt` 门控与 `24` 类上限溢出影响约 `4.51–6.42 ms`，冷启动 50 材质 PSO 编译窗 `28–47.6 s`（详见 [PSO 分账](../performance/pso.md) 与 [终局架构 V2 §3.1 / §8.2](../design/eengine-endgame-architecture-v2.md)）。现已按 V2 排入 **D**（已闭合：清零同步 PSO + 单 `GPUShaderModule` WGSL `override` 特化 + 通用 2-PSO `1/8 VT Feedback`）与 **G**（解除 `!usesVt` 落地 `Hybrid 2B-Uber` + `MicroVisAttrInterpolate` + `8×8` 变长闭包池退役全屏 `RT3`）。
- **阴影与多光源/透明终局闭环（校准版 `V2-H2-Ultra`）**：现役 VSM 仍为 `72×72` 含边距双池（`4/8 GiB` 连同 `48 B/px` ReSTIR Mode B 占 `179.12 / 615.42 MiB`）、松林 `needle-backlight` VSM 耗 `8.454 ms`、太阳默认非接触硬化/PCSS `<= 6` 纹素、双面 `RectAreaLight` 无阴影/单面 `158°` 针孔近似、`> 8` 阴影局部光触发 `15–17 ms` ReSTIR Mode B 断崖且跳过 `Transparent` 几何。已排入 **G.5（稀疏 `N=3 SW-OMM`）→ H/M5（`Merged-CWBVH-8` 双模阴影入口）→ H2（校准版 `V2-H2-Ultra`：`VSM 2.0` `4096²` 无边距单池 + `SMRT` 膨胀 `8×4 ReceiverMask` + `0–25 cm groundCoverDepth` 预步进 + 后验方差椭圆 `SIGMA-Pyramid` + Heitz `VNDF` 分瓣多光解调 + `64×36×32` 共享体素阴影体）→ I/M6（体积雾消费阴影体与通用弯曲玻璃焦散）**，详见 [终局架构 V2 §6.4](../design/eengine-endgame-architecture-v2.md#64-vsm-20-底层光栅混合半影光追阴影与自适应-megalightsh2-阴影终局设计) 与 [重构计划 V2 §5 H2](../design/eengine-endgame-refactoring-plan-v2.md#h2--v2-h2-ultra-阴影终局vsm-20-单池--25cm-深度预步进椭圆-sigma--heitz-vndf-分瓣多光)。
