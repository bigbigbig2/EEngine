---
id: design/eengine-gi-v3-surface-radiance-2026-11
state: current
verifies:
  files:
    - engine/src/render/gi/v3/GiScreenAbi.ts
    - engine/src/render/gi/v3/GiScreenGuide.ts
    - engine/src/render/gi/v3/GiView.ts
    - engine/src/shaders/gi_screen.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_material.ts
    - engine/tests/oracle/gi-v3-screen-gpu.mjs
    - engine/tests/oracle/reference/gi-v3-screen-fixture.mjs
    - engine/tests/oracle/reference/gi-v3-screen-math.mjs
    - engine/src/render/gi/v3/GiRadianceSolver.ts
    - engine/src/render/gi/v3/GiRadianceAbi.ts
    - engine/src/shaders/gi_radiance.ts
    - engine/tests/oracle/gi-v3-radiance-gpu.mjs
    - engine/tests/oracle/reference/gi-v3-radiance-math.mjs
    - engine/tests/oracle/reference/gi-v3-radiance-fixture.mjs
    - engine/src/render/gi/v3/GiHybridQuery.ts
    - engine/src/render/gi/v3/GiQueryAbi.ts
    - engine/src/shaders/gi_hybrid_query.ts
    - engine/tests/oracle/gi-v3-query-gpu.mjs
    - engine/tests/oracle/reference/gi-v3-field.mjs
    - engine/tests/oracle/reference/gi-v3-spatial.mjs
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiVoxelStore.ts
    - engine/src/shaders/gi_voxel_build.ts
    - engine/src/shaders/gi_active_surfaces.ts
    - engine/tests/oracle/gi-v3-voxel-gpu.mjs
    - engine/src/render/gi/v3/GiBrickPool.ts
    - engine/src/render/gi/v3/GiWorldDemand.ts
    - engine/src/render/gi/v3/GiSourceCatalog.ts
    - engine/src/shaders/gi_world_coverage.ts
    - engine/src/render/gi/v3/GiV3Abi.ts
    - engine/src/render/gi/v3/GiV3Settings.ts
    - engine/src/render/gi/v3/GiV3Capacity.ts
    - engine/src/render/gi/v3/GiV3Math.ts
    - engine/src/render/gi/surfel/SurfelGiRenderer.ts
    - engine/src/render/gi/surfel/SurfelGiScreen.ts
    - engine/src/render/rayquery/WorldRayScene.ts
    - engine/src/render/rayquery/WorldRayBlas.ts
    - engine/src/render/rayquery/WorldRayMaterial.ts
    - engine/src/gpu/GeometryQueryCut.ts
    - engine/src/gpu/GeometryQueryWorkingSet.ts
    - engine/src/gpu/GeometryQueryCoverage.ts
    - engine/src/gpu/VirtualGeometryResidency.ts
    - engine/src/gpu/NativeGiMaterial.ts
    - engine/src/render/WorldRenderState.ts
    - engine/src/render/program/FrameProgram.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/render/temporal/NativeTemporalSeed.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_surface_frontend.ts
    - engine/src/render/HierarchicalZBuffer.ts
    - examples/integrated/sponza/source-lock.json
---
# EEngine GI V3：Sparse Surface Radiance Clipmap 详细设计

> M6 生产切换冻结。性能重构以[本页第20节](#20-m1m5性能重构)为目标入口，实施与测量读执行文档。前文 M0～M5 的 profile 保留为同条件测量基线。

日期：2026-11-17。分析基线：`f6c0678d286ceecda9b745af6ceb2ea105a3c440`，并核对当时工作区源码。本文定义目标、算法与理由；实施单元、授权、实际结果和欠项只读[执行文档](../implementation/eengine-gi-v3-execution-2026-11.md)。全局约束依据[Native Shading 母稿](../architecture/native-shading.md)。文档和局部规划代码不表示 V3 生产路径已实现。

## 1. 固定范围与架构裁决

保留用户草案的三个约束：世界几何采用 **Hybrid Surface Voxel + Distance Field + Exact Geometry Exception**；持久光照采用 **Surface Radiance**；完整替换 **Surfel GI V2**，稳定生产边界只有一个 GI owner。

**完整画面、接线、容量和粗成本的唯一场景为完整 Sponza。** 不要求 Cornell Box、Dungeon、Bistro、Pine Forest 或 Zorah。最小数学与生命周期输入不是新增场景资格，可用于验证距离下界、MASK、缺页、两面表面和 abort/retry。Sponza 通过不能外推为超大世界、任意植被或动态形变全部通过。

V3 提供不含接收材质反射率的 `D = E_indirect / π`，其中间接入射包括可见环境与其他表面的出射光；替换 NativeSurface 的 diffuse IBL。当前像素的直接光、自发光、镜面 IBL、SSSR、clearcoat、透明和介质仍按现有职责消费。世界缓存存漫反射出射辐亮度，不存整个方向性 BRDF。

| 机制 | 选择 | 边界 |
| --- | --- | --- |
| 空间表示 | 8³ interior brick、逻辑环绕 clipmap、物理稀疏 pool | 16³只作局部对照，不作为完整接线前的性能资格 |
| 几何源 | Product/Query Cut/streaming/lease；首版使用精确源面 | `maximumError` 不是已有粗遮挡证明 |
| 遍历 | 分层 occupancy + brick/cell DDA；局部保守无符号 distance 加速 | distance 加速关闭仍保持查询语义，不使用未证明的 JFA 跳步 |
| 精确例外 | 风险区域的区间 exact query，共享现有 BLAS/材质语义，新增局部 descriptor 索引 | 减少 ray 调用不等于删除完整 WorldRayScene 成本 |
| Radiance | 普通 voxel surface + exception surface attachment，共属一个 owner | 薄墙正反面不能共用无方向 RGB |
| 多反弹 | 读上一版、写候选版的 Jacobi 传输 | 不同 workgroup 不读写同一代 radiance |
| 屏幕参考 profile | 16px probe、6×6 等面积半球 ray、L2 RGB SH、两次空间过滤、全率重建/时域 | 4～8 ray 属另一质量/性能候选，不冒称忠实移植 |
| 屏幕 radiance | 几何命中定位 world radiance；合法历史为上一版漫反射出射 | 不直接采最终 HDR、SSSR 或雾后图 |
| 切换 | 全部直接消费者原子切换并删除 Surfel 专有依赖 | 无 production selector、桥或旧后端兜底 |

## 2. 根据当前代码纠正草案

| 当前源码事实 | 草案风险 | 修正 |
| --- | --- | --- |
| `GeometryQueryCut.ts::geometryQueryCut` 明确说明 static profile 无 coarse coverage proof，强制细化 | `E_geometry / voxelSize` 看似可立即选粗 LOD | 比值仅作候选排序；首版以精确 Query Cut 为源。粗 cut 必须另证开口、薄面、MASK 和遮挡覆盖 |
| `GeometryQueryWorkingSet` 为 GPU reduction → 延迟 readback → CPU cold cut → streaming | 把需求链描述成纯 GPU 同帧页选择 | 保留延迟流送，当前 GPU 消费校验 coverage；缺页为 Unknown，无本帧 GPU→CPU→GPU 工作控制 |
| `WorldRayScene.create` 建 immutable scene、4096 primitive shards、TLAS、directory，必要时 packed tracing view，并保持 lease | “少量 ray 调用 WorldRay”被等同于无场景副本 | 完整 WorldRay 用于独立 oracle/成本对照；生产 exact 新建局部索引、区间查询与共享 BLAS 生命周期 |
| `GeometryQueryCoverage` 将动态形变、透明、缺 material/Product 标 Unknown；`WorldRayScene` 未向 certificate 传局部 domain | 陈旧 brick、刚体和形变都笼统转 exact | 刚体矩阵可迁移；形变必须绑定真实当前 position stream。局部 certificate 和 index 是新增工作 |
| `NativeGiMaterial.ts` 只投影 baseColor、metallic、可选 alpha | emissive 注入没有真实输入 | 扩 native GI projection 的 emissive、UV/LOD/coverage 与 lease；不另写材质解释器 |
| `FrameProgramLowering` 的 GI 在 NativeSurface 前；Surface 才写 temporal seed 和 surface radiance | 读取“本帧 HDR + Motion”形成依赖环 | GI 窄 guide 从 winner/当前及上一矩阵恢复几何和 motion，只读已提交历史 |
| `native_surface.ts` 当前为 `gi * material.diffuse * material_visibility`，GI 关闭才走 diffuse IBL/screen AO | 双加 sky、二次除 π、二次 screen AO | 保留能量边界，不复制 Solstice 的额外 screen AO，material AO 只一次 |
| 当前 HZB 为 `rg16float`、reverse-Z min/max、非 POT coverage reduction | 直接套 Solstice R32 padded nearest pyramid | 适配 `.y` nearest、量化上界及各 mip 真实覆盖；不能照搬 `pixel >> mip` |
| `WorldRenderState` 已是 scene owner；Surfel pool/grid 仍按 View 分配 | 每 View 重建一份“世界缓存” | V3 world pool 按 Scene/device epoch 共享，View 只拥有 probes/guide/history |

三个额外概念必须补齐：保守 occupancy 只能防漏面，不能证明体素膨胀不会封住门缝；exact hit 本身没有正确的命中面 radiance；有限 clipmap 外部不自动等于天空。

## 3. 成熟实现、选型和来源边界

### 3.1 固定来源与候选裁决

主要来源：[Solstice `7f12a9e7e22088c67099092ba39b46b3bca509d1`](https://github.com/SamG-Coder/solstice/tree/7f12a9e7e22088c67099092ba39b46b3bca509d1)，[MIT](https://github.com/SamG-Coder/solstice/blob/7f12a9e7e22088c67099092ba39b46b3bca509d1/LICENSE)。2026-11-17 获取并核对 `src/gi/{volume,screen,depth_pyramid}.rs`、GI WGSL 和所需 common/environment/math/scene 入口。`volume.rs` 确为 5×96³、base voxel 0.2m；`voxel_light.wgsl` 每次刷新半数体素、3 条 cosine ray、blend 0.22；`probe_common.wgsl` 为 16px、6×6 或 8×8 **等面积半球**采样。world gather 与 screen SH 的 PDF 不能混用。

稀疏候选：[FidelityFX SDK v1.1.4，commit `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55)，[MIT](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/c6efa6bf7f2027b3ec94f28578bb5965eabb9e55/LICENSE.txt)。核对 `docs/techniques/brixelizer.md`、`brixelizer-gi.md`、`sdk/include/FidelityFX/gpu/brixelizer/ffx_brixelizer_{cascade,context,trace}_ops.h` 与 `ffx_brixelizer_common.h`。具体入口为 `FfxBrixelizerVoxelize`、`ScanReferences`、`CompactReferences`、`EmitSDF`、`CompressBrick`、`BuildTreeAABB`、`FfxBrixelizerTraverseRaw`。

| 候选 | 可复用 | 不直接采用完整 runtime 的具体缺口 | 决定 |
| --- | --- | --- | --- |
| Solstice dense volume | 已有 WGSL：扫描、radiance 传输、probe trace/project/filter/integrate | dense owner 不符；独立 atomicStore 不保证同一 surface 的属性；codec 上限512；步数/域外采用近似混合；历史最终图混有非漫反射 | 优先移植扫描数学与 SH/过滤内核；空间 store/coverage/publication 作具名适配 |
| Brixelizer/Brixelizer GI | 稀疏 brick、reference compaction、SDF atlas、AABB tree traversal | FFX callbacks/资源数组与 wave 协作需完整改造；raw hit 无 EEngine Unknown/lease/material 合同；压缩 SDF 不是本设计已证明下界；GI 包含本轮不选的 specular | 保留架构/成本参考；不泛称 WebGPU 不支持，也不移植部分阶段后称完整 Brixelizer |
| 当前 WorldRay | triangle/MASK/native material、共享 BLAS acquisition、fence 生命周期 | 完整 TLAS/packed view/全局 coverage 不能自动变成局部例外 | 复用内核/共享对象，新增局部 source index；完整 scene 仅 oracle/对照 |
| 本地 conservative occupancy traversal | 可接 VG lease、稀疏 Unknown、原子发布和 exception radiance | 本次候选未发现完全匹配上述合同的完整 donor | 标为 EEngine 本地数学/集成，必须独立 CPU/GPU 验证，不伪称移植 |

Solstice volume 核心资源按源码为141.75MiB：voxels50.625、seeds16.875、radiance33.75、flood A/B6.75、atlas33.75；不含 screen/宿主/驱动。该算式不能证明 EEngine sparse 更快。

### 3.2 源阶段→本地产品映射

下列本地名字是职责建议，尚非实现事实；拟置于 `engine/src/render/gi/v3/` 与对应 shader generator。固定来源和采用边界同步于[既有来源账本](../porting/renderer.md#gi-v3-source-map-20261117)。

| 源文件/函数 | 拟本地 owner/消费者 | 必须保留 | 明示差异 |
| --- | --- | --- | --- |
| `voxelize.wgsl::voxelize_triangle/clip_span` | `GiVoxelBuilder` coverage→pending brick | 主轴、边扩张、row span、plane spread、越界/退化处理 | 不移植 specks；不随机 MASK occupancy；winner 后独立 resolve 替换多字段 atomicStore |
| `volume.rs::prepare/record_slice/mark_stale` | `GiWorld` rebuild→snapshot | 延迟发布、连续 dirty 不饥饿、旧版与构建分离 | 按 brick 管理，追加 submit/abort/device epoch，不移植完整 Rust runtime |
| `jump_flood.wgsl::seed/flood`、`volume_write.wgsl` | 距离/色带参考 | 原算法对照必须含18次 flood 和 nearest seed 色带 | 不作为 production safety；本地下界不称 JFA |
| `voxel_light.wgsl::main` | `GiRadianceSolver`→surface radiance | Le+ρE/π、sun/local visibility、cosine gather、sky、历史传输 | 双代；无固定 codec clamp；局部灯用 GI visibility；有界年龄调度替代固定棋盘 |
| `common/environment.wgsl::trace_volume_levels/miss_radiance` | `GiHybridQuery` | 层级转换、hit/终止原因区分、跨层伪hit处理 | 本地 DDA/下界；耗尽/域外为Unknown，无 underground/horizon 人造补光 |
| `probe_common.wgsl` | `GiScreenProbes`→ray atlas | 16px jitter、6×6 strata、equal-area PDF | EEngine 坐标/identity；不减为4～8条 |
| `screen_trace.wgsl`、`depth_pyramid.wgsl` | `GiScreenTrace`→candidate | near plane、advance、thickness、朝向、edge fade、step limit | 当前 HZB coverage/FP16 适配；不合适的mip回mip0，不把不确定当miss |
| `screen_history.wgsl::screen_hit_radiance` | `GiDiffuseHistory`→verified radiance | previous UV、范围/finite/valid、无历史转world | 用上一版漫反射出射，加identity/depth/normal/light revision，不采最终彩图 |
| `probe_project.wgsl::project/filter_spatial/filter_wide` | SH→两次ping-pong filter | 9 basis、下半球mean mirror、2π/N、finite处理、step1/2、normal/plane权重 | 有效方向mask、硬边界拒绝，不删wide pass |
| `probe_integrate.wgsl::sh_irradiance/depth_gradient/surface_weight/main` | full-rate/history→D | π/2π÷3/π÷4卷积、近4/外12搜索、斜率深度历史与motion响应 | 除π一次；明确排除额外screen AO；硬拒绝后不走loose跨墙兜底，缺支撑补采样 |

其中部分是**算法/profile 的明确变更**，不仅是 binding 适配。本文提出建议；实施 M0 要固定被确认的完整 profile。无法保留核心质量/能力时报告差异再调整，不悄悄省阶段。所有新移植项当前均 **not adopted**；文档引用不证明 adoption。

## 4. Owner、产品与 GPU 数据流

```mermaid
flowchart TD
  P[GPU Scene + VG Product + Native Material] --> D[World demand / delayed streaming]
  D --> B[Pending brick coverage / winner / attributes]
  B --> O[Occupancy hierarchy / safe distance]
  B --> X[Exception index / surface attachments]
  O --> G[Published geometry snapshot]
  X --> G
  G --> R[Direct injection / previous radiance gather]
  R --> C[Published surface radiance]
  V[Final Visibility / Depth / instance transforms] --> Q[GI narrow guide / probes]
  C --> Q
  G --> Q
  H[Previous submitted diffuse history] --> Q
  Q --> F[SH / spatial filter / full-rate D]
  F --> N[NativeSurface single HDR writer]
  N --> H
```

| Owner | 输入→产品 | 频率/生命周期 |
| --- | --- | --- |
| Geometry/Residency | Product、cut、banks、source lease | 长期几何唯一owner，GI是consumer |
| `GiWorld` | Scene/device身份、合并View demand→geometry/radiance snapshots | Scene/device epoch一份，世界写入按共享command串行 |
| `GiCoverageBuilder` | 实例/page/material revisions→brick demand/完整coverage | 场景变化/新slab；稳定帧不重扫所有源三角形 |
| `GiVoxelBuilder` | source+native material→pending occupancy/attributes/attachments | dirty brick，预算延后工作但不截断 |
| `GiDistanceBuilder` | occupancy/valid boundary→lower bound/hierarchy | geometry/coverage变化，lighting变化不重建 |
| `GiExceptionIndex` | risky brick→相关source descriptors/共享BLAS lease | 几何代际；无另一份原始GLB或全场景triangle array |
| `GiRadianceSolver` | current geometry/lights/previous radiance→candidate | 按surface预算持续刷新，明确最大age |
| `GiView` | guide/probes→D/history/validity | View/device epoch，resize只换View资源 |
| FrameProgram/FrameGraph | snapshots/guide/probes/D/history宏依赖 | 编码、alias、寿命，不管理shader内遍历 |
| NativeSurface | D×diffuse×material AO→HDR；按需写diffuse outgoing history | 唯一opaque HDR writer，不拥有GI缓存 |

六个执行域表示职责和更新频率，不强制六个pass。冷路径按已发布unique program/bin组织native shader与bindings；不逐材质实例dispatch，也不把全部材质并成超限mega shader。

## 5. 空间、几何需求与覆盖

### 5.1 坐标、clipmap和初始配置

`h_l=h_0·2^l`，brick边长`8h_l`。世界key为`(worldEpoch,level,signed xyz)`，physical slot带完整generation；环绕索引只复用地址，每次访问比较完整key。负坐标用数学floor/mod。原点平移带origin revision，brick相对坐标避免大世界f32丢精度；不截断identity成hash。

Sponza研究初值：`h_0=0.2m`、5层、每层12³ logical bricks（96³ voxels）。先从真实模型scale/AABB确认米制单位。最外层约307.2m，必须核对完整Sponza及移动范围是否被包含，不根据场景名推断。原始primitive/instance全部保留，不调大SSE、不使用raster visible list和tiny-object剔除。

小幅camera移动只影响View；跨brick/slab才滚动逻辑需求。多个View作需求union，不按最后一个camera重置共享世界。远离的多个View不能自动无限扩pool：创建/增加需求前做有限覆盖与预算admission，超量状态可见、保留pending demand，必要时明确拒绝配置。

### 5.2 Demand→publication

1. 从完整current instance domain生成空间相交与Product asset demand；CPU可处理不可变cold descriptor，GPU实例/transform必须由当前snapshot校验。
2. 用现有`GeometryQueryWorkingSet`延迟feedback和`GeometryPageStreamingRuntimeV1.requestQueryCut`请求页；当前GPU只消费已发布页。
3. dirty brick source assignment先count→checked scan→capacity admission→scatter，禁止`min(count,capacity)`。长三角形按brick/column拆工作，避免单lane无上界循环。
4. retain geometry/material publication到最后使用fence；普通brick发布后释放短期源lease；exact descriptor仍需的页继续pin并计账。
5. source集合、native material、coverage、occupancy、distance有效域和exact descriptors匹配同一captured revisions后才发布geometry snapshot。

逻辑区域至少有`UNKNOWN/PENDING/KNOWN_EMPTY/SURFACE/EXACT_REQUIRED`。只有完整coverage证明无表面才是`KNOWN_EMPTY`，不分配physical surface brick；未分配、缺页、pool未准入都不是空。

### 5.3 有限域与环境miss

`t_max`不是性能旋钮。接收ray与太阳遮挡必须覆盖可能相交的全部相关几何。clipmap外只允许：完整scene bounds/coverage证明到世界出口无相关几何→`MISS_CONFIRMED`；否则→`UNKNOWN_OUTSIDE_DOMAIN`并请求coverage。步数耗尽是continuation/Unknown，不能读天空。

Sponza要求coarse domain包住完整模型，world AABB外经场景源完整性证明为空；细层滚动不丢远处遮挡。禁止以“volume外天空+edge fade”掩盖漏光。若完整Sponza也不能在预算内形成此coverage，属于本模块未闭合。未来大世界远场产品不在本文预建详案。

## 6. Brick存储、体素化与exact表面

### 6.1 参考布局与HDR

先冻结可计算容量，最终offset/stride在M0确定；TS object不是GPU ABI。SoA按u32 pack/unpack half无需假定`shader-f16`。

| 数据 | B/voxel | 合同 |
| --- | ---: | --- |
| 有效diffuse反射率ρ | 8 | RGB half+保留分量，来自native baseColor/metallic，不除π |
| normal | 4 | oct snorm，复杂双面转exact |
| emissive Le | 8 | RGB half，无RGBM8固定亮度上限 |
| distance lower bound | 4 | f32保守下界，不线性过滤 |
| surface locator | 8 | generation内局部index+side/type，解析完整cold identity |
| coverage/validity/quality | 4 | occupancy、exception、radiance validity独立 |
| radiance previous/next | 16 | 两代各8B，scene-linear，不能原地覆盖 |
| **总计** | **52** | 不含metadata/bitset/sidecar/scratch |

8³ brick计`512×52+128B metadata+64B occupancy=26,816B`；4096个约104.75MiB，2048个约52.38MiB。草案24B/voxel的48MiB只能代表简化单份payload，不能当完整GI预算。

FP16不是任意HDR clamp许可。world声明线性radiance scale，pack前检查finite/range；超范围拒绝candidate并报告，在冷边界协商scale/f32 profile再重编码。不能截到65504/512后称正确。运算用f32，独立oracle覆盖物理太阳、emissive与暗部；scale改变不能混用旧history。

### 6.2 两阶段voxelization

Coverage复用Solstice主轴投影/row span/plane spread数学，在triangle×brick范围工作；独立triangle-box oracle检查边界外扩不漏交。不能照搬世界scale不相关的退化阈值；仍有面积的近退化面应保守处理或标exact。

Pass A原子选择deterministic candidate ID并记录所有候选冲突/risk，ID引用完整triangle/instance/material目录。Pass B由单writer读取不可变winner恢复barycentric、UV、显式footprint/LOD、ρ/normal/Le，避免A的albedo拼B的normal。共面同材质可合并同side；反向、非共面、material/coverage冲突必须exact，不能简单平均。

MASK/hashed coverage沿用当前native profile：voxel占据保守几何envelope，exact query执行真实alpha接受/拒绝。不能使用Solstice voxel hash随机挖空遮挡；alpha reject后继续查询。VT未满足现有合法采样驻留合同为Unknown，并产生真实wanted/used反馈；不私读loader图片。

ρ/Le变化重算attribute+radiance；alpha、coverage、displacement、two-sided变化属于geometry dirty；normal graph改变失效radiance/basis。刚体移动必须dirty旧AABB与新AABB，不能在旧位置留下幽灵遮挡。

### 6.3 精确例外必须闭合radiance

风险brick/cell有完整source descriptor列表。brick DDA进入区间`[t_enter,t_exit]`后只查询相关descriptors，求最近被材质接受的triangle；exact miss继续后续DDA。复用现有triangle/BLAS/material语义与共享BLAS acquisition，不能携带全场景packed view/TLAS作为“局部索引”。保留完整source shard范围、generation及lease。

风险不只来自多winner：单薄板也有正反side，保守体素也会封住开口。需结合two-sided、边缘/开口、厚度未知、近邻间距、MASK、非共面冲突和query歧义。不能证明低风险就exact；不能强行限制exception比例。

**Exact几何hit不能读取另一个面的voxel RGB。** 在同一Surface Radiance owner内增加exception surface attachment pool：key为完整`(instance lifetime,product generation,source primitive,brick key,material revision,side)`；用triangle∩cell/brick fragment的代表点/barycentric恢复位置，保留面积/normal。每个必需fragment/side先count再分配；exact hit按primitive/fragment/side定位radiance。它不是旧Surfel spawn/grid/radial/guiding后端，也不搜索自由漂浮surfel。

参考布局96B/attachment（locator、局部几何/material引用、age/validity、双代radiance），262,144条约24MiB仅为示例，不是Sponza准入上限；字段在第14节M0合同冻结，refs/BLAS/page pins另算。无法分配全部attachment或没有匹配radiance返回Unknown/排队，不能只留一个winner漏第二面。

这是对草案实质性补齐：exact不免费，异常面也需要采样与radiance更新。完整Sponza容量不足需扩到准入上限、暂停发布重试或明确不支持；不丢面满足24MiB。刚体属于本模块；无真实当前/上一形变position stream时不得声称支持skinning/morph/sway。

精确的是几何求交与coverage接受，attachment仍是有限空间采样的漫反射近似。其fragment尺度不得大于当前voxel footprint；面内ρ/Le/照明剧变要细分或显式标低置信度/待细化，不能因为primitive identity正确便宣称radiance精确。代表点必须在真实fragment上，不能取brick中心落到墙后。M2冻结fragment生成/索引，M4验证采样误差；未解决的采样问题是实现缺项。

## 7. Conservative Distance与Hybrid Query

### 7.1 正确路径与下界

JFA得到某个近似seed，距离可能大于真正最近表面；减半voxel也没有一般安全证明。全局sparse JFA还增加halo、邻接更新和跨brick污染。首版以完整occupancy DDA保证正确，局部lower bound减少空cell步进，不强制全局最近距离或signed SDF。

可实现的保守方案：brick内occupied/unknown/exception cell中心为集合S，通过每轴forward/backward sweeps求精确grid Manhattan distance `m(q)=min_s ||q-s||_1`。由`||v||_2≥||v||_1/√3`，cell中心q到occupied立方体union的下界为：

`d_center=max(0,h·m(q)/√3−√3·h/2−ε)`。

任意cell内位置p利用距离的1-Lipschitz性质：`d_local=max(0,d_center−|p−q|)`。由于只计算brick内seed，最终取：

`d_safe=min(d_local,distance(p,brick有效域外部))`。

因此brick外未知几何不能被越过；seed为空也最多走到brick边界。未知边界不得插值得到正距离，quantization/roundoff计入向下ε。层次occupancy只有全部children已知空才能整体跳过。

这是本地保守数学方案，不称Solstice JFA移植；L1÷√3较松，成本/收益需M3实测。六次axis sweeps可在一个brick工作组内以barrier分阶段完成；不假定512 invocations可用，例如128 lanes协作处理线段。必要时多dispatch，不能用跨workgroup同步或spin loop。

安全性**不依赖持久halo**：步长限制到brick内，DDA在边界重新检查完整neighbor/key/generation。以后如增加halo/跨brick传播，必须同时提供邻居版本、失效域、producer/consumer和内存，不能单独取消边界限制。

### 7.2 Query状态和顺序

GPU结果使用有限tag+数值+identity/index，至少包含`VOXEL_HIT/EXACT_HIT/MISS_CONFIRMED/UNKNOWN/STALE/FAULT`；`EXACT_REQUIRED/CONTINUE`是内部状态。geometry hit与radiance valid独立，black不是invalid sentinel。

1. 验证空间key/generation、coverage与source revisions，再读distance/hierarchy。
2. 只跳已知空域；low-risk occupied按声明的voxel近似命中，high-risk区间求exact nearest accepted hit。
3. exact在区间内确认miss后继续DDA；不能用全局AS的远命中盖住前景voxel。
4. 命中按normal/side读取同面radiance，不作穿墙trilinear。色带扩展如确有consumer，必须保留surface identity/可见性，不能无条件nearest-seed扩散。
5. 完整走到终点/world出口才是miss。单dispatch预算耗尽先用同command内的有界indirect批次完成；若仍无法完成，world候选可跨提交续作，但必须保留原始ray、geometry/material/light epoch和源lease，当前输入变化则拒绝旧候选并重新排队。screen ray只属于捕获的View/camera帧，禁止跨帧向新screen D续写；本帧未完成则invalid并在下一帧重新采样。队列满拒绝整个candidate cohort并报告，不丢ray、不采天空。

Self offset来自实际surface位置、数值误差和ray方向；不能照搬`normal*1.5 voxel`跨薄墙。source primitive/side用于排除数值自交，不跳过整个instance。零方向、负方向、角点并列crossing和plane-on-origin必须确定性处理，不能原地循环。

## 8. Surface Radiance Solver

### 8.1 量纲和一次计能

普通voxel surface与exception attachment统一缓存Lambertian出射：

`B(x)=Le(x)+ρ(x)·[E_dir(x)/π+mean_i(L_in(x,ω_i))]`。

world solver用`p(ω)=cosθ/π`。`E_dir`包含sun和已支持local analytic lights的visibility与余弦；gather命中读取上一版B，confirmed miss读**不含已独立注入太阳disc的环境**。mean已经含sky，不能再加unoccluded environment irradiance。Le只在命中面的出射中出现一次，不能再注入一份同源emissive能量。

当前接收像素自己的direct/Le仍由NativeSurface负责；D不含当前像素direct。sky使用现有physical/authored环境的真实单位、revision和cloud传输语义；不能把camera方向的sky颜色当世界通用环境。

Local light注入复用light物理衰减；不能使用camera light cluster漏掉屏外灯，brick灯列表必须完整。VSM只有证明任意世界query coverage时才可复用，否则用GI几何visibility；“页存在”不代表遮挡完整。

材质投影的world transport先使用native diffuse反射率与Le，normal图/clearcoat的能量语义必须显式核对：不能把可视角变化的clearcoat Fresnel衰减硬编码为单个无方向B。首版world cache的Lambertian近似属于声明的diffuse profile，最终像素与screen outgoing仍使用native分层BRDF；不能宣称所有coat/方向性材质的完整光输运等价。

单面Lambertian B与出射方向无关，但读取要求合法面半球。two-sided/thin用正反attachment独立求解。几何normal负责遮挡/offset，shading normal负责漫反射basis，normal图按明确voxel footprint求值；极端倾斜不能向几何背面自照明。SH只描述屏幕接收方向，不冒充镜面缓存。

### 8.2 双代与多反弹

每轮冻结`R_read`，写`R_candidate`；未更新记录必须继承旧值或引用不可变旧页，不能读未写tail。参考实现先计两份完整radiance和必要copy带宽；copy-on-write仅在生命周期完整且实测盈利后考虑。

`B_target=Le+ρ(E_dir/π+G(R_read))`

`R_candidate=(1−α)R_read+αB_target`。

α按sample count、variance、dirty/age定义；先用可审查固定系数/fresh initialization建立oracle，再做动态权重。direct项独立算/验证，不把旧EMA direct每帧重新叠加。不同workgroup不能读到同轮刚写的radiance。一个world round不因多View重复执行，同queue后续consumer按发布顺序读取。

离散传输为`B=Q+KB`：物理ρ<1且transfer不产生额外增益时可收敛；ρ=1封闭空间、插值增益、高emissive必须用独立f32闭环检查。不能为防爆任意clamp能量或缩ρ。非finite/range错误拒绝candidate并诊断，不把NaN清零当修复。

geometry/material/light/environment revisions进入validity。sun/sky变化全域refresh，不重做voxel/distance；local灯的间接影响不止灯range，必须有传播或全域年龄刷新兜底。首版全局light epoch：直接变化立即dirty，间接旧值标stale逐轮刷新，不能冒充当前有效。

冷启动/新light epoch必须有独立的 **direct/emissive seed** 阶段：先对当前几何求`Q=Le+ρE_dir/π`，只有必需visibility已确认的Q才能作为该epoch的零间接初值；间接状态仍标未收敛。后续Jacobi从同epoch已初始化Q/B读取，不要求邻面先有“完整多反弹”才能开始，否则全域cold/关灯后会陷入互相Unknown的死锁。未初始化命中面不是black valid，也不转sky。预算逐批初始化时只更新依赖已就绪的cohort，并保证Q优先队列公平完成；旧epoch不混入新epoch。直接项和间接收敛confidence分别记录。

调度新表面/dirty→低confidence/高variance→接近最大age，防饥饿。每轮上限U、有效surface数A时，全遍历至少`ceil(A/U)`轮；k次可见反弹至少需相应完整更新轮次，不能称一帧免费多反弹。响应帧数需在Sponza开关sun/sky/emissive后冻结，不虚构已达目标。

### 8.3 Unknown和旧值

必需ray任一Unknown，不将其余ray重新归一成完整半球。保留仍匹配geometry/material/lighting有效域的cohort，或发布invalid并排队补齐。camera移动但key未变可保留；geometry移动、alpha变化不能用旧遮挡；light变暗不能永久保留旧亮值为valid。全局sun/sky连续变化时采用已提交的离散lighting snapshot轮次：当前轮Q/B不改epoch，后续变化coalesce到下一轮，保留capture时间/age与当前光照差异；不每帧重置Q导致永不收敛，也不把有延迟的轮次标为当前时刻精确结果。

无有效数据写`D=0,confidence=0,validity=unknown`，明确为未完成估计，不能伪造confirmed miss或补unoccluded sky。可视化stale过渡必须单独标记/计数，不能用于正确性通过。完整Sponza稳定窗口需无非故意注入的Unknown/fault/capacity拒绝。

## 9. Screen Probe、重建与Native消费

### 9.1 解开当前管线依赖环

GI在NativeSurface前生成D。`GiScreenGuide`从最终Visibility winner、Depth、Work/FrameInstance/source恢复position、geometric/interpolated normal、previous position、完整surface identity和validity；只物化真实consumer所需窄guide，不创建通用SurfaceRecord，不迁移NativeTemporalSeed writer。

Motion与Surface共享矩阵、jitter、origin和viewport约定；可读`NativeTemporalSeed.previousCamera`的已提交相机，不能读本帧尚未写的seed纹理。形变无真实previous stream则motion invalid。guide几何normal不等于最终normal map。参考质量profile要求最终D按实际native receiver shading normal重建：guide在需要normal图的unique program中复用native normal projection及C/X/Y/LOD链，计入重复normal求值的采样/带宽；几何normal另用于表面/遮挡拒绝。不能用几何normal替代后声称等价。最小oracle覆盖normal-map、切线手性、负scale与两种normal的用途。

### 9.2 完整参考trace profile

每16px一probe，tile内按donor jitter，36条等面积上半球ray。1920×1080为`120×68=8160 probes`、`293,760 rays/frame`；8×8为522,240。world solver rays另算，screen hit率也不能直接抵扣全部查表/材质工作。

短screen trace保留near-plane clip、HZB advance、thickness/front-face/edge fade。hit先定位world surface radiance/exception attachment；可选历史加速读取上一已提交`GiDiffuseOutgoing`，核对hit→previous UV、depth/normal/identity/material/light epoch。无效继续world，不用black代替sample。不能从最终HDR采specular、SSR、aerial/fog、tone mapping或auto-exposure结果作为漫反射出射。

`GiDiffuseOutgoing`由NativeSurface正常一次材质求值后按需写：`Le+diffuse·(directDiffuseIrradiance/π+D)`，使用与主shader一致的clearcoat/物理diffuse分量，不含镜面/雾。它是下一帧screen consumer的有限产品，不再跑第二次全率native shading；不回注world solver，避免screen反馈重复输运。

共享当前final HZB需适配`.y`nearest、FP16向上误差和非POT实际coverage。M5先验证共享；无法保留接受/拒绝语义时，使用具名R32 nearest pyramid，计入实际尺寸和mip dispatch：未padding的1080p约10.55MiB，若使用donor padding则按padding后尺寸重算，不能仍报10.55MiB。不能为省资源删screen trace。决定记录于执行文档。

### 9.3 SH、过滤和缺支撑

Projection保留9个L2 RGB basis、`2π/N`、下半球mean mirror、finite处理；cosine estimator不能直接替SH权重。Unknown方向有mask，不以black进入有效mean；未完整probe优先补采样/保留合法history，不能伪造完整confidence。

两次filter按step1/2 ping-pong，保留normal/双向plane权重。thin wall、depth和identity lifetime断点先硬拒绝；完整identity用于时域，空间不要求相邻triangle index相同，否则平面碎裂，但必须兼容instance/material/side并通过平面/可见性。

全率重建先近4probe，支撑不足搜外12；SH余弦卷积先得E，再除π得D。硬拒绝后不能用donor loose fallback跨墙。仍无支撑的有效pixel进入有界补充receiver/ray队列，复用hybrid query与history；队列按最坏全屏准入，分批或明确invalid，不漏细杆/小物体，不恢复旧Surfel resolve。

历史依次校验motion、identity、revisions、depth slope/normal、finite；稳定值才blend。统计clamp限制历史离群，不修改物理目标。camera cut/resize/policy变更清history；低confidence不能默认混unoccluded IBL补亮。

### 9.4 Publication和能量边界

Native产品为`indirect-diffuse`：`rgba16float RGB=D,A=confidence`；world/view revision由binding uniform保存，pixel级identity/validity只在history真实消费时分配。black是合法D；background/invalid/tail完整写零validity，不能读旧tail。

NativeSurface乘一次diffuse和material_visibility，clearcoat沿现有base attenuation；不重复XeGTAO screen AO、不二次除π、不叠加diffuse IBL。debug不改变主HDR writer。world B/D固定scene-linear，按现有radiometry边界转工作域；outgoing history若为pre-exposed需保存capture scale、采样前转回scene-linear。曝光变化不应触发world relight。

## 10. 事务、dirty和退休

geometry与radiance正交：`geometry={unknown,pending,valid,stale,fault}`，`radiance={uninitialized,pending,valid,stale}`；携带device/world/product/slot generation、geometry/material/light/environment revisions、age和transaction。热表index有上界且代际匹配，完整identity留cold目录。

| 事件 | 必需处理 | 可复用 |
| --- | --- | --- |
| camera小移动 | View重投影，跨slab才需求更新 | 未变key的world数据 |
| clipmap滚动 | 新key入队，旧slot按最后fence退 | union内key匹配brick |
| 刚体移动/删除 | 旧+新bounds dirty，refs/attachments失效 | 无关brick |
| albedo/emissive变 | attribute/radiance失效 | alpha/geometry未变的distance |
| alpha/displacement/side变 | coverage/voxel/exact/distance/radiance失效 | 不能用旧occupancy伪装当前 |
| sun/sky/local变 | light epoch、有界refresh | geometry/distance |
| encode后abort | 不推进表、parity、age、camera、序号 | 上一提交snapshot |
| submit成功 | 按同queue顺序发布角色，登记所有consumer fence | 后续command有序消费，无CPU wait控制当前frame |
| submit/fence失败 | poison candidate，停止消费/恢复 | 失败版本不能重新valid |
| resize/View retire | 仅View资源最后使用fence后释放 | Scene world缓存 |
| device loss/Scene retire | epoch拒绝迟到IO/map/PSO，幂等清active/pending/retired/pins | 不跨device复用handle |

构建中source再变：捕获版不可变，发布仅限其仍合法适用域；新dirty排下一轮，防无休止重启，也不能把旧revision改名。迟到callback核对epoch、transaction与owner存活。

多View由一个world coordinator安排写入；View读本command已完成encode的新snapshot或上一合法snapshot。不能两个未提交candidate写同pool/parity；一个View释放不提前销毁其他View的shared lease。CPU取消不能替代GPU fence。

## 11. Cost Cards、能力与容量

### 11.1 完整资源账

N=resident bricks，P=pending bricks，X=exception attachments，R=retired集合，W×H=内部尺寸，Q=ceil(W/16)ceil(H/16)。

`GI_peak=26816N+26816P+96X+indirection+exact refs/BLAS增量/page pins+scratch+screen+R`。

共享VG/BLAS/TemporalSeed不能重复算新增，也不能从同时峰值漏掉。GI导致Geometry页无法回收的pin必须列因果账。

| 1080p参考资源 | 算式 | MiB近似 |
| --- | --- | ---: |
| 4096 resident bricks | 26,816B/brick | 104.75 |
| 64 pending bricks | 同上界 | 1.64 |
| indirection | 5×12³×16B | 0.132 |
| 262,144 exception attachments | 96B/条 | 24 |
| ray atlas | Q×36×8B | 2.24 |
| SH ping-pong | Q×176B×2 | 2.74 |
| D history ping-pong | WH×8B×2 | 31.64 |
| diffuse outgoing history ping-pong | WH×8B×2 | 31.64 |
| history depth | WH×4B×2 | 15.82 |
| 窄guide示例上界 | normal4+motion8+identity16+valid4=32B/pixel | 63.28 |
| **小计** | 未含scratch/exact refs/AS/额外normal history/continuation/retired | **约277.9** |

两份normal history再加约15.82MiB；guide示例32B只含一份normal，若几何normal与shading normal都物化，再加4B/pixel（1080p约7.91MiB），或计按需几何恢复的ALU/读取。continuation达O(ray count)，按实际stride准入。guide按需恢复、合法history共享和压缩可删除部分bytes，但需真实consumer与成本对照。多View/resize/retired并存继续放大峰值。2048 bricks只减少约52.38MiB，不能证明覆盖仍足够。

上述277.9MiB不是完整硬上限：world未更新记录的整份radiance copy在4096 bricks时每轮约16MiB read+16MiB write，attachments另算；每轮copy与dispatch必须进成本卡。所有队列、allocator、cold identity目录、history identity/normal及exact引用在M0按字段补齐，动态source/AS开销作为显式准入reservation，不能借“另算”变成不受约束。

这些是保守参考布局和容量算式，不是实测分配、显存总量或4GB性能承诺。准入依据实际device limits、组合资源和完整工作集，不能自动减少几何覆盖满足预算。

### 11.2 机制成本卡

| 机制 | ADD/DEL、访问 | ALU/samples/同步/dispatch | ideal / expected / worst |
| --- | --- | --- | --- |
| Sparse store | ADD key/metadata、随机indirection；DEL未分配payload | allocator/checked scan atomics、publication；稳定帧不清全volume | 空间稀疏节省 / Sponza占用待测 / 密集时比dense更贵 |
| 两阶段voxel | ADD candidate/conflict scratch、二次source读；DEL竞态多字段写 | column coverage、winner/risk atomics、native纹理；coverage/resolve至少两阶段 | 少重叠 / 长面切分 / 重叠大量exact，不截断 |
| Local distance | ADD4B/voxel、dirtyoccupancy读、query随机读 | 6轴sweeps+barriers，O(512)/brick | 大空cell少DDA / 松下界部分收益 / 贴表面零收益仍付税 |
| Exact | ADD refs、attachments、page pins和共享AS增量；DEL全场景packed/TLAS须实际删除 | interval nearest/MASK continuation/material/VT samples、stack | 低风险0% / 实际比例待测 / 100%接近软件triangle成本加管理税 |
| Radiance | ADD双代、direct/age，未更新copy带宽 | U表面×r gather+shadow rays；随机命中、每轮发布 | 静态稳定 / 分预算刷新 / 全场dirty且异常高时全刷新上界 |
| Screen probes | ADD Q×36 atlas、双SH/history/guide/outgoing；DEL Surfel full-rate lookup实际代码 | trace/project/filter1/filter2/reconstruct至少5阶段，加guide/history及必要pyramid | screen合法命中多 / Sponza待测 / 全world与补采样到全屏 |
| 生命周期 | ADD pending+retired与revision读 | 版本校验/提交观察，不新增frame submit | 稳定无replacement / resize短暂双份 / 多View+loss前同时峰值 |

禁止把dispatch数少当性能已好；也不能因world solver每次3ray就忽略direct shadow、exact、screen 293,760ray和补采样。记录node/cell visits、alpha/VT samples、barrier、copy bytes、pipeline数量与CPU编码成本。

### 11.3 优化候选的0/50/100%与break-even

Sparse存储的内存条件：logical brick总数L、占用率f、dense/sparse payload相同P、indirection I、每brick管理M、额外峰值S：`dense=LP`，`sparse=fL(P+M)+I+S`，收益条件`f<(LP−I−S)/(L(P+M))`。f=0/0.5/1分别代入；f=1无payload节省且有管理税。必须同含全部levels/sidecars计算，不能拿48MiB和另一完整141.75MiB比。

时间条件单独量：distance成功跳过比例s、可省DDA成本T、额外field构建摊销+读取C，净收益`sT−C`；s=0/0.5/1为`−C/0.5T−C/T−C`，break-even `s>C/T`。若理想也不赚钱，停止持久field加速，保留完整DDA与设计记录，不以它为常规hot path税。

Hybrid exact比例e、voxel cost Cv、exact Ce、索引税Ci：`C=(1−e)Cv+eCe+Ci`；e=0/0.5/1时分别为`Cv+Ci`、`(Cv+Ce)/2+Ci`、`Ce+Ci`。只有对照完整query的相同ray/material/coverage工作才可称盈利。异常高不能强迫降比例。8³/16³对照保持世界覆盖/voxel尺寸/算法profile相同，区分payload利用率、更新粒度、邻接、scratch和实际GPU时间。

4～8ray、radiance压缩、local dense region、跨brick halo均属独立候选，不作为首版隐含降配。优化不得删除完整profile的必要阶段。

### 11.4 WebGPU能力和上界

创建前协商：`maxBufferSize/maxStorageBufferBindingSize`、storage/textures/samplers每stage数量、bindgroup数量、texture维度/array layers、workgroup storage/invocations/size、dispatch dimensions以及当前使用的format features。沿现有材质projection真实binding union检查，不能假定任意25种材质都能塞一个group；超限时按unique native program分阶段resolve，记录PSO/dispatch，不退VM。

数据缓冲可按已准入固定bank分段；不假定bindless、ray tracing、subgroup、固定wave宽、64bit原子或indirect dispatch count。scan total与bytes乘法溢出均在分配前checked；GPU散写前验证容量与完整写域。队列/stack/attachment满需续作、扩到准入上限或拒绝candidate；禁止clamp丢工作。timestamp不可用明确缺成本计时，不能当0ms。

## 12. 原子替换与删除边界

V3先在独立oracle和完整隔离closure中构建producer→D→同一Native消费数学；不把半成品接旧Surfel。最终一个架构单元一起改：`WorldRenderState`、Renderer配置/prepare/enable/retire、FrameProgram stages/products/bindings/lowering、NativeSurface profile/binding17、GI native material projection、公开exports/devtools、所有直接示例面板/controls与distribution资产。

新API建议`globalIllumination`配置与`setGlobalIlluminationSettings`，语义为唯一V3；不保留`surfelGi`别名/runtime选择器。最终命名在M0核对公共API后固定。其他示例只迁移编译/调用，不增加完整场景验收要求。独立Surfel专属demo如无新产品用途可删除/迁移，不保留旧runtime展示。

立即删除Surfel pool/grid/spawn/find-missing/MSME/guiding/radial-depth/integrate/full-rate-resolve专有生产链与专有noise资产（先核对其他consumer）。WorldRay共享几何/BLAS/material/lease若V3真实消费则保留；仅旧Surfel需要的host/state删除。表示测试退休/迁移；material、normal、coverage、HDR、motion、publication、abort/retry、device loss、唯一writer和fence语义由新owner验证。旧V2实际失败不改写为V3通过。

## 13. Sponza验收与边界

使用[已锁定资产](../../examples/integrated/sponza/source-lock.json)：Khronos glTF-Sample-Assets `8f492390ddc7a2ae221a1369ef560589cf8c70fb`，保留hash、Crytek/CryEngine许可记录及完整geometry/material。不换另一个同名Sponza、不重贴schema；需要recook按当前产品格式生成并保存身份。

视点复用atrium/arcade/upper/overview，覆盖日照庭院、阴影拱廊、上层、完整模型；新增重复camera path须记录精确矩阵/时间。固定曝光与scene-linear D/HDR做算法判断，显示曝光另列，不能用整体提亮称GI修复。

| 维度 | Sponza动作 | 必查 |
| --- | --- | --- |
| 稳态/颜色反弹 | 固定四视点、完整收敛窗口 | 非零有效provider、无自照明/双π/双IBL、遮蔽处能量可解释 |
| 移动/转向 | 缓移、180°转向、camera cut、clipmap来回滚动 | 屏外遮挡保留、无跨墙history、未变brick不重复voxelize |
| 光照/material | sun方向/开关、sky强度、emissive与alpha编辑 | geometry/radiance dirty区分、变暗无永久残留、MASK接受/拒绝正确 |
| 刚体 | 移动一个既有实例并恢复 | 旧+新AABB失效、world/query/reprojection一致 |
| Residency/预算 | 延迟源页、pool接近满/超量、exception100%、continuation满 | Unknown不当天空、无截断、拒绝可恢复、重试无泄漏 |
| 生命周期 | resize/奇数尺寸、两View交替/释放、GI off/on、abort/retry、device destroy/recovery、Scene release | parity/identity未错进、shared world不早退、accounting/pins归零 |
| 组合/成本 | 当前Native/VSM/AO/SSSR/VT/FSR3同开，1080p原生比例 | 单一HDR writer、完整工作量、所有owner峰值、stage时间与CPU编码 |

独立语义oracle包括：lower bound≤CPU几何/occupied-box真距；DDA/exact最近hit及MASK continuation；两个不相交面/薄墙正反radiance；constant environment的SH卷积`D=L`；cosine gather的π；两/三面解析传输收敛与关灯；Unknown cohort原子拒绝；identity wrap/abort/loss。最小输入不替代完整Sponza画面。

Sponza diffuse reference可对锁定primitive和ray做离线高样本exact CPU/GPU积分或可复核的reference capture；高样本也要记录同材质/光照/法线/visibility合同，不把旧Surfel画面当绝对真值。阈值先根据f32误差、MC方差/标准误和voxel footprint冻结，再比较生产结果；不得看失败后放宽容差。完整AAA/热稳P50/P95与组合性能资格留最终集成，本模块仍需真实正确性、容量、生命周期、画面和必要成本闭合。

## 14. M0冻结的实现合同

以下由`render/gi/v3/GiV3{Abi,Settings,Capacity,Math}.ts`定义，当前仅内部规划，不导出公共入口、不接production。

### 14.1 Profile与API

- 算法固定：8³ interior、0.2m起始/5层/12³ logical bricks、exact-source cut、occupancy DDA+局部保守下界、双代radiance、world gather3条cosine ray、16px/6×6等面积probe、SH9、filter step1/2、full-rate D。不能通过设置缩成4～8ray或去掉filter。
- 公共切换目标固定为`RendererConfig.globalIllumination?: Partial<GiV3Settings>`、`Renderer.setGlobalIlluminationSettings(patch)`及同名只读settings。M6一次替换旧surfel API；M0的`giV3Settings`只验证不可变输入，尚不是Renderer setter。容量改变需完整prepare/admit/commit/retire；开关只在frame边界生效，异步失败可见。
- 内部GiWorld职责接口：`prepare(command, capturedSource, viewDemandUnion, lightingSnapshot)`得到不可变candidate；`encodeWorld`只写该candidate；`observeSubmission`推进published roles；`acquireSnapshot(command)`登记consumer fence；`releaseView/retire`撤销需求并延迟释放。GiView独立prepare/encode/history transaction，不能从一次encode立即改变published camera/parity。
- 身份/版本固定为完整u32 lanes：instance四lane、geometry四lane，source目录保持primitive/material/source descriptor等索引；cold locator以slot+generation解析，不hash代替identity。device/world/origin、geometry/material/light/environment epochs独立。u32 generation耗尽在frame边界换epoch并失效整个关联目录，禁止wrap后旧slot复活。
- clipmap原点使用`floor(position/(8h))−floor(logicalBricks/2)`；环绕坐标只作寻址。`giV3BrickOrigin`在i32域外明确要求rebase；CPU double空间选择与GPU f32边界必须外扩并验证。

### 14.2 已冻结与后续owner字段

| 记录 | 字节与偏移 | consumer/约束 |
| --- | --- | --- |
| Exception surface | 96B：instance identity0、geometry identity16、source32、barycentric48、packed normal56、area60、state64、previous radiance80、candidate radiance88 | 两个vec2u radiance各8B；位置由retained exact source+barycentric恢复；instance/geometry identity不截断 |
| Cold source identity | 64B；一条源primitive/side身份可被多个fragment引用，不为每fragment重复建第二份64B身份 | 源primitive身份与fragment radiance记录分别计数，目录不足同样拒绝candidate |
| Source reference | 16B；brick/range→完整source目录索引和generation | M2赋予精确字段，不存另一份原始triangle |
| Brick/voxel | 128B metadata+64B occupancy；52B/voxel SoA | 两份8B radiance；active+pending slots都计；字段写域由M1/M2闭合 |
| Probe | 176B，SH9×vec4+position+normal | 两份SH scratch；来源basis和filter语义保留 |
| Continuation/stack reservation | 每ray128B×两队列，544B traversal stack；world32768、screen65536 batch | 这是有限预留，M3实际continuation字段必须容纳在内，否则重新admit；screen不跨camera帧续写 |

4个exception bank各最多1,048,576条（96MiB/bank），cold identity bank各64MiB；固定binding，无bindless/资源数组。后续按阶段绑定必要bank和geometry/material，不同时无脑绑定所有SoA；M2必须验证真实layout union，M0小布局可行不替代完整layout验证。单binding低于实际limit才准入，记录数超过4bank显式拒绝，不自动丢面。内部bank固定大小用于完整address分解，不截断全局index。

### 14.3 可执行容量账与Sponza证据

`planGiV3Capacity`在分配前checked u32/安全乘法、每buffer/binding、texture、dispatch、workgroup与byte ceilings；`admitGiV3OwnerBytes`合并所有active View/candidate/retired。其返回的是上界计划，不创建GPU资源，也不证明资源一定可分配。未用满的source/控制reservation仍占准入额，实际Geometry/AS/PSO/material若超额必须重新准入，不能把差额移出账本。

默认研究容量为4096 active+64 pending bricks、1,048,576 exceptions、1,048,576 cold source identities、4,194,304 source refs；default并不承诺覆盖Sponza最坏异常。Sponza显式规划将exception提高到4,194,304（4bank），world ceiling1280MiB、view512MiB、owner2560MiB；ceilings不是建议实际使用量或显卡能力承诺。

锁定源75文件hash验证后，完整5层源triangle AABB统计：

| h / m | source AABB cell refs | 8³不同brick | 同h的16³不同brick |
| --- | ---: | ---: | ---: |
| 0.2 | 1,264,924 | 1573 | 300 |
| 0.4 | 584,564 | 300 | 72 |
| 0.8 | 389,613 | 72 | 16 |
| 1.6 | 322,436 | 16 | 8 |
| 3.2 | 279,337 | 8 | 8 |

全层cell refs2,840,874、已声明双面side refs上界3,059,427、triangle-brick refs1,399,960。8³不同brick总数1969、16³总数404：单份52B/voxel payload分别约49.99MiB和82.06MiB；这是AABB候选空间下的存储利用率比较，不是实际voxel SAT/属性/exception占用，也没有GPU速度结论。GPU rounding/coverage expansion和新实例可能提高需求，M2仍需完整计数/admission。不能将本统计当固定100%异常容量已通过。

源AABB为`[-15.367568,-1.011540,-9.462457]→[14.399265,11.435466,8.843409]`，node scale约0.008已应用，world单位米。三固定视点和按framing球构造overview均被最粗层覆盖。完整Geometry source/cook兼容与生产加载仍归M1/M6；已有release root profile匹配当前`exact-soa4-query4-image5-scene1`，但root匹配不代替blob解码/GPU消费。

当前Sponza保守规划：world773.2886MiB，1080p View303.8315MiB，总1077.1201MiB；含384MiB exception、64MiB cold identities、64MiB source refs、128MiB source/AS/build/pins reservation、完整双代radiance、current两normal guide、D/outgoing history、history depth/normal/identity、全屏补充receiver index、batch continuation/stack、R32 nearest pyramid和有限control reservation。多View及resize/retired再经owner总账准入。

此结果取代第11节示例小计作为M0参考完整规划，既不表示已分配1GiB，也不是内存优化完成。最大税项是exception fragments；M2按真实交叠完整紧凑化，后续只有实际需求较少才少分配，不能删必要fragment/side。producer容量/原子拒绝由M1～M3落实，不由M0规划器替代。

## 15. M1产品与事务实现合同

本节描述M1 source/demand闭包，不提升geometry/radiance有效性。实际验证/状态只读执行文档M1结果。

- `WorldRenderState.prepareGiV3`懒创建Scene/device唯一`GiWorld`，尚无production Renderer调用；不同epoch先退旧owner。无V2/V3渲染选择器，M6仍是唯一生产切换点。
- `GiWorldDemand`维护View union，数学floor/mod生成完整signed world key，按toroidal ring bucket排序；`ringBuckets`给出该bucket的完整候选范围。命中仍必须比较level/xyz，ring index不作identity。多View可合并重叠窗口；union超过明确logical容量时拒绝完整配置，不以最后View覆盖先前View。
- `GiWorld`复用真实`GeometryQueryWorkingSet`的延迟CPU cut/streaming，当前GPU消费已发布页；同一Product的可用selected clusters独立retain，缺页group bounds另进入局部certificate。缺Product/material/形变/透明/无效transform/GeometryPending均只污染相交brick，不能当known-empty。
- Cold catalog按Product/asset排序，引用`GeometryQueryGeometryLease`的segment/local cluster；object bounds使用保守group包围盒，因此assignment允许多候选，不漏选。M2再读真实cluster/payload做voxelization；M1没有复制triangle/GLB或构建完整WorldRayScene。
- GPU流水为`count→scan_blocks→scan_totals→allocate_slots→merge→scatter→publish`：128lane、1024B workgroup prefix，pass间宏同步；无subgroup、独立submit或当前readback。count/scatter对每brick依次枚举相关instance与其asset cluster范围，单cluster引用工作覆盖整个brick，不让单triangle扫描无界空间。后续triangle/column切分归M2。
- `GI_V3_WORLD_ABI`定义64B brick记录、32B row、64B cluster、48B asset coverage、16B assignment，row保存flags/count/offset/state/slot/generation/dirty。control的`publishedGeneration`为0则整份candidate不可用，即使部分row看似就绪也不能消费。容量满不写截断prefix。
- GPU保留未变key/source的slot与generation，经used-slot标记、free-list scan为新key分配空位；新generation来自只在submit推进的World序号。目录generation耗尽明确拒绝并要求新world epoch，不能wrap复活。快照隔离其slot域，旧reader持完整snapshot直到最后fence，不允许用裸slot跨snapshot访问。
- Known-empty不占slot；nonempty只到`SOURCES_READY`。dirty目录保留所有未完成工作，pending build queue至多`pendingBrickCapacity`，剩余dirty不丢。M2完成后负责显式消费/清dirty和发布真正geometry，M1目录刷新不会把未消费dirty变成clean。
- source、material、Product coverage捕获代际在encode及submit前核对。GeometryQuery snapshot是真实当前/旧instance输入，GPU比较完整identity和affine，旧+新AABB同时dirty；source/material/page变化使相交域重建，普通小camera位移不重新编码稳定assignment。
- CPU submitted只发布immutable目录角色；GPU `publish`决定该candidate在容量上能否被下游消费。abort不推进generation/View版本/active角色；页pin、material capture、source copy、previous snapshot均有明确引用与consumer fence。工厂只有创建成功才转移外部lease，失败由caller释放；previous构建引用编码后释放，防永久snapshot链。
- 退休时撤销GiWorld自有streaming consumer，已提交源引用等fence；迟到map/cut通过capture身份和owner存活拒绝，并显式withdraw迟到streaming请求。device loss幂等销毁buffer/ledger和capture；失败fence保留资源到device teardown，不把拒绝当可复用。

M1新增持久目录/临时账：每logical brick64B key/bounds+32B row+8B bucket，双快照在更新/退休阶段并存；每selected cluster64B catalog+原Query metadata、每assignment16B，physical free/used各4B/slot，block scan8B/block、previous rows32B/brick、当前/旧identity16B/instance、build queue16B/pending。未复制源geometry payload；Query页pin及其metadata仍明确计入snapshot/source责任。稳定帧不重新count/scatter；需求/源变化时才运行上述7阶段。Query working set、active/pending/retired及预留在创建前以maxWorldBytes检查；真实大场景同时峰值/成本归M6，不将小oracle时间当性能改善。

## 16. M2实际产品与成本修正

本节以实际源码修正第6.1/14节的早期布局算式，阶段状态和验证只读执行文档M2。`GiVoxelStore` 按不超过 pendingBrickCapacity 的连续目录窗口保留不可变geometry；`GiWorld.prepareGeometry`只在提交时替换角色。GPU publication为0的窗口不可消费；source row依然区分Unknown/known-empty/sources-ready，不能把窗口发布误作所有brick已知。

`GI_V3_VOXEL_ABI`定义128B header、32B/cell计数/winner/risk/offset/side、32B/fragment locator+16B/fragment nativeρ/Le、64B/cell attribute。attribute含ρ/Le、shading normal、面积、locator、instance/material/geometry revisions，以及16B真实几何平面。普通cell必须只有一个、非MASK/双面/近退化、完整覆盖投影cell的fragment；查询真实平面与进入区间相交，不命中膨胀box边界。因此单面薄片不需要假定厚度；边缘/开口、多面和双面仍exact。M3必须消费这个平面合同，不能再用occupied box作为普通surface hit。

exception仍为96B，最多4×1,048,576 records；分bank resolve保留完整global attachment index，跨bank side不截断。ordinary locator通过assignment→catalog→完整instance/geometry/source primitive解析；exact通过fragment/side映射，零radiance代表未初始化。保留的cell目录也是未来occupancy/distance的真实输入。

native surface projection由独立 `setSurfaceGiEnabled` demand捕获，旧Surfel关闭或启用都不隐式分配V3 projection。V3包含ρ/Le/alpha与normalTS/validity，真实VG插值UV/color/normal/tangent、C/X/Y和native纹理链；world几何平面与shading basis分离。`coverageRevision`负责geometry dirty bit1，materialRevision负责attribute/radiance bit2；未提供独立coverage版本时保守使用materialRevision。当前material-only更新仍可保守重建window，不丢必要工作，不宣称增量重算已优化。

源pin是分两阶段的生命周期：构建阶段完整Query lease；所有目录窗口GPU发布成功并完成fence后，`sealGeometry`异步读回exact cluster使用标记，只用于释放普通页，不形成当前GPU→CPU→GPU工作控制。相同页含exact与ordinary时仍整页保留并计因果账；seal后拒绝在原capture上重建，源变化要新capture。Exact路径仅访问自己cell的完整fragment/shard列表、共享WorldRay BLAS位置payload与VG属性，没有WorldRayScene/TLAS/packed scene；BLAS当前按所捕获cut保守准入，不能宣称只构建异常triangle或已取得AS成本下降。

成本卡（取代52B/voxel作为当前实现规划）：64B attribute +32B cell directory +4B distance +16B双radiance =116B/voxel；fragment index与材质另48B×完整容量。4096+64 slots增加130MiB，4,194,304 fragments再192MiB；Sponza默认规划world由773.2886增至1095.2886MiB，1080p View303.8315MiB，合计1399.1201MiB。source/AS/build/pins reservation128MiB仍需实际候选重新准入，不保证完整Sponza最坏可用。

构建访问两轮VG source、candidate原子min/count/risk、128lane scan(1024B)、fragment散写、native材质/normal/VT samples；resolve由GPU实际count间接派发，indirect words复制到独立12B使用域。dispatch上界为clear/admit/publish各1，coverage两轮×source segments，resolve×unique bins×segments×attachment banks；无每材质实例dispatch、subgroup或独立submit。AS builder复用既有kernel、4096 primitive batch scratch，按实际range+allocator class+页尾碎片准入4MiB共享页，seal释放ordinary-only shard与构建scratch，实际共享页只由WorldRay owner记一次。理想无异常仍有coverage/scan/index税；50%/100%异常分别增完整side/attachment/native及exact work，无净提速声明。

默认world ceiling随完整实际布局从768改为896MiB；Sponza1280MiB不变。上界允许拒绝，不能漏算新16B/fragment材质后继续引用M0较小数值。M1 dirty队列完成后GPU重填；完全一致的source/cut/material/full-key窗口跨目录代际保留并由GPU旧publication确认，延迟新cut不丢仍在需求内的旧窗口，旧输入不冒作新coverage。

## 17. M3查询合同与成本裁决

本节细化第7节，实际状态与结果只读执行文档第15节。`GiWorld.prepareQuery`捕获完整M1目录与不重叠M2窗口，GPU `classify→build_scene_bounds→build_window→reduce_nodes`生成不可变查询产品；CPU只建立捕获key的平衡threaded空间树和冷映射，不读取当前GPU数量控制工作。每level独立root，parent只有完整矩形覆盖且所有children均known-empty时才能跳；Unknown、未构建、stale和fault均不能被coarse已知值覆盖。ownership按精确clipmap key/domain，M2 outward voxel envelope另存，避免相邻brick ownership重叠。后续更细level的入口裁剪coarse区间，支持从外层返回内层。

常规路径固定occupancy/octant DDA与按需native exact，不分配完整distance场或运行六轴sweep。完整六轴L1与保守point bound保留为 `diagnosticEnableDistance` 显式实验入口；这项调整依据执行文档允许的“不盈利移除常规field税”条款，不是第二套production backend。恢复常规distance前需同输入证明足以覆盖构建、读取与ALU成本，不能只看减少cell数。第7节的distance安全算法仍作为该实验的必要合同。

诊断field使用128lane/brick，16lane初始化512cells和occupied/risk masks，64lane分别处理X/Y/Z disjoint lines的前后扫；轴间barrier。中心下界用向下 `L1/√3` 减occupied box半径与roundoff；M2非立方f32 envelope以最小轴h计算L1，再补减实际box半径差。查询以Lipschitz减点到中心距离，夹到完整有效brick边界并再减坐标误差。Unknown全seed为0；无seed用有限FAR，不能绕过边界证明。常规路径不付这些计算/4B每cell存储，仅保留合法最小dummy binding。

`GiQueryAbi`是唯一内部ABI：80B input含origin/t_min、direction/t_max、完整instance/geometry primitive身份和side/self区间；t按direction参数单位，允许非单位direction。128B state含完整输入、cursor(window/local cell/t_enter/t_exit)、result(status/fragment/attachment/side)、t/barycentric/nearest uncertain t。result status区分voxel/exact hit、confirmed miss、outside Unknown、missing、stale、fault、budget、overflow，cell/exactCell仅内部暂态。locator随捕获窗口解析，ordinary读取真实plane与native attribute，exact读取96B attachment；不能越snapshot消费裸slot。M4/M5将消费此合同，不由M3伪造radiance。

cell DDA按绝对crossing t二分进入坐标，正负/±0、plane origin和全部ties一致，无epsilon越过薄区间。ordinary只相交已证明的真实plane patch；risk cell按当前有序区间执行共享BLAS/native coverage，跨segment/shard/bin串行归约最近accepted hit，并核对完整fragment visited count。alpha拒绝继续；VT不确定项保留最近uncertain t，只有位于已确认hit前或相同t才使结果Unknown。exact miss返回DDA。self只排完整源primitive/side在数值区间内的交点；offset以真实位置/误差/几何normal和出射方向并向外round，不跳整个instance。

covered域外只有GPU对全部active instance的保守transformed AABB给出完整exterior证明时才confirmed miss；pending/形变/非finite使证明无效。未证明的任何空隙返回outside。geometry/source/material在encode及finish前核对；query retain阻止M2 seal改变shard代际，建议先seal再创建长期query。

每batch两个GPU队列，各含16B header、全continuation/cell索引及exact-only索引；GPU数量生成两组indirect args并复制到独立INDIRECT使用域。walk/exact/resolve/continue同command有限轮完成，world budget state可在相同device/origin/geometry/material/light/environment epoch续作；screen camera非零，只能同command有限轮完成，第二次提交拒绝，下一帧新采样。任何queue overflow拒绝整个cohort。encode-abort不推进submitted state；producer abort使field candidate失效。failed fence保持资源到device loss，所有consumer fence与query/source/material leases在退休时闭合；异步PSO返回后再检查device有效性。

M3 Cost Card：每logical brick最多2×112B node+32B mapping+2×4B reduction order；每mapped brick144B masks（64B occupied、64B risk、octant/padding16B）。实验distance另2048B/brick。每ray外部input80B、state128B、双queue16B（容量不同按queueCapacity计算）；每batch固定192B（双queue header32、48B uniform、64B control、两份24B args），再加224B×native-bin/segment/shard组合的两套uniform。input由producer拥有，query reservation不重复记外部buffer；World计完整batch reservation及退休集合，创建前同时检查query总额和World剩余额度。planning保留原两份128B continuation及544B stack的保守预留，实际threaded树不分配per-ray stack，不据此提前宣传省内存。

field builder至少需要128lane与4608B workgroup storage（scene bounds归约），实际bindings按完整union核对，典型exact/VT组合需要协商16 storage bindings；无subgroup或timestamp必需，timestamp仅diagnostics。query cold prepare缓存PSO/bindgroup；每轮2次args dispatch/copy、walk、exact×组合、resolve×window、continue，start/finish各1；队列实际数indirect派发，不分配ray×shard结果。访问以随机node/mask/state/native source为主，field六扫为顺序局部workgroup，queue append和可选counter用atomics，跨pass同步，无独立submit。理想空域树跳过、50%混合按实际区间、100%risk付完整native exact与必要管理税，不截断工作。

distance优化0%跳步仍付完整field构建/读取，50%/100%跳步只有省下的DDA成本超过该税才成立：`rayCount×saved_query_cost > rebuild_cost`。局部计时未稳定满足，故常规关闭。更新后保守完整规划（仍含实验distance和未用stack预留）默认world812.9692MiB、View309.8315MiB，总1122.8007MiB；Sponza world1100.9692MiB、同View，总1410.8007MiB，取代第14/16节早期规划数字。实际source/AS/native组合与retired并存还需实时准入，不能当Sponza已验收。

## 18. M4实际Surface Radiance合同

本节细化第8节，结果/状态只读执行第16节。`GiWorld.prepareRadiance`组合当前M3 query与冻结lighting，`GiRadianceSolver`拥有普通cell与每bank exact attachment的统一双代B、状态和有限scratch。生产Renderer切换仍归M6；M4不接旧Surfel，也不提前实现M5屏幕。

M2的fragment材质记录从16B扩为48B：前16B仍nativeρ/Le；随后16B保存实际fragment代表点xyz和packed几何normal；最后16B保存独立shading normal、reconstruction footprint和保留lane。位置在真实triangle clip fragment上，ordinary释放source页后仍可发ray，不用cell中心冒充面点；exact正反side共代表点、独立basis/B。96B attachment的`state.w`现在定位完整fragment索引；其旧内嵌radiance lane保留未消费，当前B唯一writer是solver独立bank。fragment index/material/代表点共享同一publication，不额外GPU读回定位。

每表面每代32B `GiRadianceRecord`：8B packed RGB half+confidence，u32 lighting epoch/count，f32 luminance mean/M2，u32 last-update serial/direct-initialized。epoch同时由公开capture携带device/origin/geometry/material/light/environment；单record只存捕获light epoch，不能跨owner脱离该capture消费。32B包含直接初始化与间接统计，不能用confidence=0判断Q无效。radianceScale在owner创建时冻结；所有计算f32，pack前检查finite、非负和half范围，超范围置整代publication fault；新capture可显式改scale，不clamp能量或缩ρ。尺度变化不能在旧role上原地混用。

一次完整sweep保持`previous`不变，先copy全部bank到candidate以保留未更新tail，再分有限chunk写candidate；仅完整sweep提交后切parity。每个domain有GPU三bucket优先队列：未初始化/epoch不匹配→高方差或超过refresh bound→其余；每bucket保存全部索引，不截断count。每sweep完整枚举，`S=Σceil(domainCapacity/U)`次提交完成一遍；同bucket原子顺序可变，任一记录两次调度之间严格保守上界为2S−1次成功提交（不含外部abort或必需coverage长期Unknown），每sweep均尝试，不能将调度上界冒称样本必定成功。含保留空slot的容量不能当真实有效surface数量。新geometry/material/query立即新owner，旧locator不复用。same-command重复View调用返回同一prepared solver，不重复world更新。首encode/中间chunk abort均不推进serial/cursor/parity，retry重写同candidate区间；失败fence/loss遵循M3资源事务。

初始sweep仅求`Q=Le+ρE_dir/π`；成功写direct-initialized、indirect samples=0。后续sweep发3条cosine rays并只读完整previous B；一个尚未初始化但本次direct确认的表面允许先写Q，不等待所有邻居多反弹完成。已初始化表面任何必需shadow/gather Unknown都拒绝整个本表面cohort，保留同capture仍合法previous；不对其余方向重新归一，也不把缺数据视为sky。若source/material变化，host的query current guard直接拒绝，不保留旧遮挡伪装当前。

`B_target=Le+ρ(direct_over_pi+mean_3(L_in))`。first seed/刚初始化α=1；后续α=max(0.22,1/n,variance/(mean²+variance),ageWeight×0.22)，variance来自Welford f32状态，0.22为已选donor起点。mean/M2只对完整accepted cohort更新，非finite拒绝publication；confidence为`n/(n+8)`乘fragment footprint/几何与shading basis一致性。有限fragment仍是面内近似：小sliver和倾斜normal显式低confidence，不能称任意hit bary的精确照明。mask/VT与native材质变化必须更新capture，面内高频纹理按M2真实footprint采样；AAA/Sponza采样观感与后续细化需求由M6核对，不能由低confidence伪称高质量。

lighting capture复制真实完整LightDatabase buffer，CPU仅枚举已发布source灯slot的冷列表（kind+完整slot），不消费camera light cluster或当前GPU可见count。所有directional/point/spot复用`LIGHT_DATABASE_READ_WGSL`衰减/锥角/半径，Sun复用physical atmosphere与cloud solar；每灯有完整M3 shadow query，未证明coverage的VSM不参与。所有shadow按捕获列表完整串行处理，不随机删灯；增加灯数增加必要dispatch/cost。单ray最大t由M3全部active scene AABB和实际起点推有限出口；local light再夹emitter距离。不能用巨大t溢出坐标误差把有效exterior变Unknown，也不缩到camera域。

环境只在confirmed miss消费一次。authored读取raw octahedral mip0，无Surfel的亮度压缩；physical直接以实际surface位置调用既有atmosphere sky（无sun disc）及完整cloud transport，而非用camera anchor sky。LightDatabase、physical uniform和cloud uniform复制到冻结资源；外部raw环境/LUT/weather依赖必须由调用者提供有效retain lease，solver持有至所有consumer最后fence。physical/cloud原参数owner增加COPY_SRC合法能力，不新增提交或同帧readback。

连续light/environment变化在seed加首个Jacobi完成前coalesce，不每帧清冷启动；之后在完整sweep边界接最新capture。最低2S提交可完成一个capture的Q与第一轮传输；变化的最大捕获延迟以S/serial公开，consumer核对capture epoch，不能把延迟版B标为当前照明。旧明亮capture不永远current，换epoch后新seed不混旧B。geometry/source变化直接换query，不把geometry变更当lighting延迟。

GPU control计fault/initialized/updated/unknown/gather/shadow/max age；双publication words跨chunk累计fault，M5消费者必须同时核对捕获epoch、record.initialized与publication无fault。`acquirePublished`登记query/solver使用fence，返回不可脱离capture的domain/parity/scale/epoch/sweep/serial。native exact/material/VT消耗可读M3 query counters；可选GPU timestamp为整个chunk、每shadow query、gather query、hit/environment resolve和update分配互不重叠pair，不将整个chunk或含exact/native的query称纯traversal。

M4 Cost Card：fragment新增32B/完整fragment容量；普通与exception B各64B/record双代，priority queues另12B/record+16B/domain，address16B/domain。batch U另112B surface+240B ray input+48B gather+16B direct，共416B/U；M3 gather/shadow batch分别为3U/U的state/queue/params，纳入query reservation（不重复计World）。固定frame64/control64/lighting48/publications32，完整light database副本与16B/真实灯slot，physical64B和cloud参数副本。每sweep全bank copy、1次/domain GPU schedule（每record一次atomic append）；每chunk prepare/update/publish，加每灯shadow生成→M3→resolve，Jacobi另3ray生成→M3→environment/各domain hit resolve。随机B/geometry读取、packed写、3cosine+全部direct/native exact/VT/physical cloud样本均为必要ADD；理想纯sky省hit读、50%mixed按真实hit、100%risk付完整exact/native税，没有净提速声明。

保守完整规划更新为默认world1144.3442MiB、1080p View309.8315MiB、总1454.1757MiB；Sponza world1660.3442MiB、总1970.1757MiB。普通/exception schedule分别按其真实bank分组，不能因合计超过4bank误当一个binding域。默认world ceiling1152MiB/owner1792MiB，Sponza world1792MiB/owner2560MiB；active/candidate/retired还须按实际capture准入，过量完整拒绝。此规划仍保留M0未用stack/continuation/distance保守税，不能当Sponza实测驻留或4GB运行承诺。


## 19. M5实际View产品、采样和成本合同

本节细化第9节；状态与验证只读执行第17节。`GiScreenGuide`借用final winner、frame instances、resident banks、完整GpuScene lineage及native publication，复用NativeSurface C/X/Y/LOD与真实mapped normal，生成64B guide和64B身份；只保留法线scalar依赖，不重排publication常量/input/texture slot，不读Temporal Seed，不执行光照。几何normal负责trace/拒绝，mapped normal负责SH卷积，负scale/tangent sign沿原frontend。VT完全缺页使guide invalid并保留wanted反馈；合法祖先mip保持原native合同。

身份包括Scene set/slot lifetime/local id/set generation，geometry slot/resident cluster/local primitive/side，material slot/value revision/signature/flags，Product slot/geometry generation/dynamic revision/resident generation。空间允许相邻primitive，但必须同instance/material/Product/side且normal、双plane硬条件通过；时域核对全部primitive身份。局部primitive只在保留cluster代际内有效，不伪称Query源primitive。无跨cut source映射时不启用错误self identity排除；world ray沿M3数值offset真实求交，不跳整个instance。

`GiView`retain保护solver B、query/exact pins及guide至最后fence；冷prepare预建双B角色绑定，encode选择`acquirePublished`角色，before-finish再核对serial/lease。screen batch每次从新GPU输入restart，禁止旧camera continuation写新帧；`.self_hit.w=1`只在start表示已解析screen/unused零区间。GPU count生成indirect，没有readback控制或新submit。

固定16px/6×6、PCG jitter/旋转/equal-area、32step/8m screen trace、near×2 clip、0.15+2%depth thickness、front face与0.08 edge fade沿Solstice profile。透视t经inverse VP恢复world距离，修正donor直接`t×distance`的误差。previous diffuse outgoing按bilinear各tap核对depth/双normal/完整身份/finite；完整合法screen hit可结束world ray，边缘/部分support还需完整world sample，无效则原ray查surface B。confirmed miss才采冻结raw环境或实际ray起点的physical sky/cloud，无sun disc/最终HDR回馈。

现有final HZB `.y`是保守nearest，但半分辨率NPOT重叠coverage及f16向上误差不能等同donor全分辨率mip0，选择设计已许可R32 nearest。逻辑viewport坐标配2次幂padding、padding写0、2×2 max；1080p为2048²、12mip、5,592,405 texel、22,369,620B（21.3333MiB），12dispatch，不能报未padding的10.55MiB。

SH9=176B/probe，另64B身份；两次step1/2 ping-pong，9basis/2π/36/下侧mean mirror/余弦卷积除π一次。任何Unknown/nonfinite方向拒绝整个36ray cohort，ray32B保留direction/valid mask；header第3word计rejected cohorts，不用black补mean。near4/outer12无硬支撑的receiver进入完整wh队列并补36ray。header为count/overflow/numericFault/rejectedCohorts；D超过half范围写invalid并置fault，不以inf/clamp冒充照明。

时域保留depth slope/1%深度/四tap、两normal/完整身份/motion/finite、donor frame-rate .08及motion .03 cap .5，兼容3×3仅clamp历史。cut/reset丢previous camera，resize新建owner；submit才推进camera/parity，abort不变。history全scene-linear；View绑定单个冻结world capture，换query/lighting owner需新View/reset，不把旧epoch标当前。

新Native profile仅供隔离闭包，M6才选production。现有一次material/direct BRDF求值同步捕获`ReflectedLight.diffuse`，保留clearcoat/透射；HDR的GI为`D×diffuse×material_visibility×base_attenuation`，不叠diffuse IBL/第二π/额外screen AO。下一outgoing为`Le+directDiffuse+D×diffuse×base_attenuation`，无镜面/曝光/雾，不把material visibility重复当world输运遮挡；配套guide history保存identity/depth/normal/revisions，未写pixel清invalid，不回注B。Native FrameGraph声明outgoing writer，View只读上一版。

M5历史 profile Cost Card：64B current guide+64B identity，双 history guide+identity 256B/pixel；双D16B、双outgoing32B、raw D8B、receiver4B，共444B/pixel。当前重构 profile 的 Guide 为48B，Identity 仍64B，Guide/Identity使用 View 绑定的双代 rotation，不再额外复制一份 history guide+identity。SH双代352B/probe+64B身份。batch每ray input80B+traced32B+screen sample16B，另M3 state128B/queues16B及实际native参数，R32如上；所有buffer/texture/bins/batch/retired纳入真实账。Guide按unique Program/BindingSet分类，normal纹理CXY额外采样与全率写是必要ADD；filter最多8邻居×2×9SH，重建最多16×9SH；temporal四tap+3×3，outgoing一次16B写，无第二次material shading。

设P=ceil(w/16)ceil(h/16)、R≤wh、批容量U，CPU有限批次上界`ceil(P/U)+ceil(wh/U)`；GPU counter控制实际indirect，空receiver batch仍付参数/dispatch编码税。ray上界36(P+R)，0/50/100%缺支撑为36P/36(P+wh/2)/36(P+wh)。完整history hit省world查询，0%命中仍付32step screen税，未做break-even性能声明；全部domain/native/shard/round调度沿M3计入。

1080p历史保守规划为View964.8392MiB。当前 48B Guide rotation 与 64B Identity rotation 删除第三份全屏 Guide/Identity history copy，规划需按实际 `GiScreenGuide`、`GiView`、M3 round arena、candidate/retired 和 R32 pyramid 重新计算。默认View ceiling1024MiB、owner3328MiB；Sponza owner3840MiB，world ceiling不变。当前规划仍含早期stack/continuation预留，不能当当前 resident footprint 或 4GB整Renderer承诺。

## 20. M1～M5性能重构

### 查询队列直接生成下一轮参数

同一 cohort 的 start/resume → walk/exact/resolve → finish 进入一个 compute pass。队列 append 同时生成 indirect 参数。每个队列的独立 header 记录保留计数、溢出、exact count 与两组 indirect 参数。第 0、64、128… 个成功 append 的 lane 递增对应 indirect X。Y/Z 由首个 append 写入。用 `atomicMax` 保持 X 单调，避免依赖 invocation 的执行顺序。WebGPU compute usage scope 按 dispatch 划分，同一 dispatch 的输入队列是只读 storage/indirect，输出队列是 writable storage，两者为不同 GPUBuffer。Exact material/bin/segment 顺序和完整 visited count 保留。

每轮使用新 header，两份 payload 跨轮交替复用。轮号由冷建的 uniform 参数传入，每 batch 连续清零两段 headers，不清 payload。Resolve 结束后，下一轮 walk 跳过已经终止的 ray，删除单独 continuation dispatch。保持提交/abort/重试、world continuation 和 screen restart 边界。固定 round 数继续限制执行，空队列的 walk、exact 和 resolve 为零工作组。

**Cost Card**。设 R 为轮数、E 为 exact 组合数、W 为 geometry window 数。Compute pass 从 `2+R(5+E+W)` 到 1，dispatch 从同数到 `2+R(1+E+W)`。队列 payload 保持 16B/容量元素。新增 `40(R+1)` B 的轮 header 和按 uniform alignment 分配的轮参数。每 64 个有效 queue entry 追加一次 atomicMax，少于 64 个也需要一次。0% 活跃时省掉所有 round args work。50%/100% 活跃时，原子竞争和下一轮对已终止 lane 的短路开销需与删除的固定命令配对比较。保留全部 native exact、VT 与几何访问。

### Exact 使用现有 cell fragment 与源几何

旧 query 已以 `gi_local_exact_cell` 枚举 cell 完整 fragment，并调用 `setup_fragment → query_triangle` 解码同一 source triangle。它随后从 build kernel 额外物化的 48B position 行重取同样三个 f32 顶点。改为在解码结果上使用原 object-to-world 和 intersection。保留 source primitive 校验、MASK/VT、最近 uncertain t、self 和 side，以及跨 segment/bin 的归约。每 segment/bin 一次 dispatch，fragment 独立按 segment 和 native route 分派一次。快照与 exact 源页 lease 仍归 M2，geometry seal 只要求 GPU 完整 source usage 和使用 fence。

**Cost Card**。删除 position 副本 48B/候选三角形及所有 GI 专属层次、构建 scratch、build dispatch、hierarchy copy 和 exact AS binding。每次 exact interval 删除 shard 内筛选、额外 position 读与未匹配 shard 的 fragment 遍历。0% exact 时仍删除冷构建，50%/100% exact 时额外节省对应的重复 fragment 枚举。复用仓库既有 decoder、intersection 和 native coverage。单 dispatch 的最大 fragment 工作由原 cell 准入界限制，异常高密度的 lane 长尾需测量。采用条件为保留相同命中与拒绝语义，并测量分组变大后的 GPU 成本。

### Radiance 候选代完整写域

同一 Solver 的 geometry capture 不变。普通 cell 与 attachment 根据 M2 publication 进入优先队列。两代 B 初始清零，永久无表面的 slot 保持零。每个有效 slot 由 update 写入新 B 或继承旧记录，整 sweep 提交后才切 parity。失败的 cohort 继承旧 B，数值 fault 保持整代拒绝，跨代仍传递 publication fault。

**Cost Card**。删除每 sweep 全域 32B/slot 的显式 copy，等价于删除每 slot 32B 读及 32B 写流量。第一版配对基线按 capacity 扫描有效 surface，并以容量确定 host chunk 数。当前有效表面目录和帧预算见下文。有效 slot 的 previous read 与 candidate write 维持原 ABI。

### Guide 代际轮换

GiScreenGuide 唯一绑定一个 View，GPU 每帧直接写两份 Guide/Identity 中的 candidate。GiView 在提交时同步轮换 Guide、D 与 outgoing，abort 保留 previous。Guide 删除无消费者的 previous world position 字段后为 48B，保留 motion、预期深度、双法线与完整 64B Identity。按布局计算，1080p 的 Guide/Identity payload 从 759.375 MiB 降到 442.969 MiB，每帧删除 253.125 MiB 的复制 payload。GPU clear 保留完整背景写域。每 native route 新增一次冷创建 output bind group。重建复用 receiver SH basis，采样数相同。资源分配和复制减量与重投影命中率无关。

### 有效表面与 Receiver 的帧预算

M2 几何提交时一次性压实普通表面 slot。Exact attachment 由 M2 已准入的连续 span 给出。16B 的冷 readback 随几何命令提交并在 fence 后发布 metadata。M4 复用已提交几何的计数，不在更新帧读回控制。每 sweep 只对有效 slot 分桶，一帧可跨多个银行，消耗最多 `surfaceUpdatesPerFrame` 个 slot。单 cohort 仍受 `batchCapacity` 的 scratch 限制。空银行不编码，尾批的 ray 起始与收尾范围按实际 count。提交成功才推进 cursor，整轮结束才发布 candidate，所有 gather 读固定 previous。

M5 按 8×8 tile 标记完整 Receiver 域。单 workgroup 对 tile count 求前缀和，间接派发从轮转起点提取最多一个 cohort，执行完整的 36-ray 估计。每个有效像素均参与每帧的候选检测。预算外的 Receiver 延至后续帧，并且只在通过身份、法线、预期深度与 motion 核验时使用历史。Camera cut 清除 cursor 与历史资格。已选 cohort 的 Unknown 继续显式无效。稳定 Receiver 集合的服务上界为 `ceil(ReceiverCount / batchProbes)` 个已提交帧，服务完成仍需本轮 ray 有效才能形成画面。动态换入、持续 cut 与反复拒绝的 cohort 不适用这个收敛上界。

**Cost Card**。Receiver 由 4B/pixel 改为 16B/tile、4B/batch slot 与 48B header/cursor。1080p、每批 1,820 个 Receiver 时，分配约从 7.91 MiB 降为 0.50 MiB。每帧增加 tile mask 前缀扫描和入选 rank 的二分查找。0% 缺口仍支付扫描与一次补采样命令序列，ray dispatch 为零组。50% 或 100% 持续缺口会跨约 570 或 1,140 帧才能首次服务完整集合。Scene cut 的可接受延迟由配对测试裁决。Radiance 额外分配普通 slot directory 4B/容量 slot，priority payload 从 12B/容量 slot 变为 12B/有效 slot。仅计二者，普通域约在有效率低于 2/3 时节省显存。Exact 不增加 directory，活跃率低于 100% 即减少 priority payload。两代 B 仍按既有地址容量预留。

### 后续设计约束

| 子系统 | 目标与发布条件 |
| --- | --- |
| Query / Receiver | 探索把 ordinary traversal/plane resolve 合入 bounded ray worker，exact 作为稀疏 side queue。任何窗口归并需先完成绑定与容量证明。明确 Receiver 补采样延迟和完成率的画质上界。内部 round exhaustion 继续保留为 Unknown。 |
| Radiance | 按页 COW 仅在覆盖率及两代峰值证明盈利时采用。保守 radius/cone/反面剔除从完整 world lights 出发。 |
| Screen | 在已轮换的 Guide/Identity 上评估紧凑 locator。locator 必须能解析完整 identity，保留正反面、材质、geometry/streaming revision 和 motion。低率方向循环、时域 SH 和稀疏补采样作为整体 profile 测画质。默认质量变更前比较跨墙、细边、收敛与 cut。 |
| NativeSurface | 共享 final winner、重建 helper 与 GPU work partition。评估把依赖 mapped normal 的末端卷积推迟到唯一 Native shading。预先核对 temporal 依赖和 D 的非 Native 直接消费者。M6 维持生产冻结。 |
| Demand / Exact | 用 Product 已提交代际、cut identity/页差分和 demand slab keys 驱动增量准备。对老/新 bounds、MASK 和 unknown coverage 保留检查。评估直接源几何路径的高异常密度与 Streaming 长尾。 |
