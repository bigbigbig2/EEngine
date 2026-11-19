---
id: virtual-assets
kind: domain
owner: virtual-assets
state: current
verifies:
  files:
    - engine/src/scene/Scene.ts
    - engine/src/scene/Node3D.ts
    - engine/src/geometry/Geometry.ts
    - engine/src/geometry/GeometryBuilder.ts
    - engine/src/assets/SourceGeometry.ts
    - engine/src/assets/ModelAsset.ts
    - engine/src/assets/ModelDefinition.ts
    - engine/src/scene/ModelInstance.ts
    - engine/src/scene/InstanceSet.ts
    - engine/src/scene/RenderSource.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/gpu/GpuModelResidency.ts
    - engine/src/gpu/InstanceSlotTable.ts
    - engine/src/loaders/loadProductModel.ts
    - engine/src/loaders/loadModel.ts
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/assets/AssetRelease.ts
    - engine/src/assets/ReleaseLocator.ts
    - engine/src/assets/InstanceProduct.ts
    - engine/tools/compile-asset-release.mjs
    - engine/tools/asset-package-planner.mjs
    - engine/src/assets.ts
    - engine/src/integration.ts
    - engine/src/assets/geometry-product/ReusableGeometryProducts.ts
    - engine/src/assets/geometry-product/SceneGeometryCanonicalizerV1.ts
    - engine/src/gpu/GeometryProductAdmission.ts
    - engine/src/gpu/GeometryProductMultiRuntime.ts
    - engine/src/gpu/GeometryProductGpuAbiV1.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/gpu/GeometryPageStreamingRuntime.ts
    - engine/src/gpu/GraphicsContext.ts
    - engine/src/render/SceneRefinement.ts
    - engine/src/render/vsm/VsmGeometryRaster.ts
    - engine/src/shaders/vsm_geometry.ts
    - engine/src/shaders/vsm_allocate_pages.ts
    - engine/src/gpu/GeometryPageScheduler.ts
    - engine/src/gpu/GeometryDemandReadbackRing.ts
    - engine/src/gpu/GeometryProductResidencyProfile.ts
    - engine/src/gpu/GeometryProductBytePool.ts
    - engine/src/gpu/VirtualGeometryResidency.ts
    - engine/src/gpu/GeometryQueryCut.ts
    - engine/src/gpu/GeometryQueryWorkingSet.ts
    - engine/src/gpu/GeometryQueryCoverage.ts
    - engine/src/gpu/GeometryQueryDirectory.ts
    - engine/src/render/surface/NativeSurface.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/assets/geometry-product/GeometryProductWorkload.ts
    - engine/src/assets/geometry-product/VirtualGeometrySceneSourceV1.ts
    - engine/src/assets/geometry-product/GeometryProductResidentAttributes.ts
    - engine/src/shaders/geometry_source_decode.ts
    - engine/src/assets/geometry-product/GeometryProductV1.ts
    - engine/src/assets/geometry-product/OegPackProductProvider.ts
    - engine/src/assets/geometry-product/GeometryQueryProduct.ts
    - engine/src/gpu/GeometryQueryDomain.ts
    - engine/tools/asset-core/src/import/GltfImporter.cpp
    - engine/tools/offline-asset-catalog.mjs
    - engine/tools/cook-offline-scene.mjs
    - engine/tools/cook-range-gltf-scene.mjs
    - engine/tests/contract/offline-cook-semantics.test.mjs
    - engine/tests/contract/geometry-query-necessity.test.mjs
---

# Virtual Assets

## 当前 owner 与生产连接

- `loadAssetRelease` 读取 release 和 Range locator，通过 Scene activation 发布 Model/InstanceSet。`ScenePublication` 管场景成员，`GpuModelResidency` 管 Product 的共享准入和租约，`GeometryPageStreamingRuntime` 管页请求和发布。
- 当前包解析入口为 [OegPackV6](../../engine/src/assets/OegPackV6.ts)。G5 Render 与 Q5 Exact Query 共享 Product 的身份和驻留基础，按用途取得页。现行流水线、GPU ABI 与 producer/consumer 切换见 [虚拟几何执行记录](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)。
- Runtime 只在事务提交后发布页位置，旧位置和 Product 租约在最后 consumer fence 后退休。几何、视图和材质的准备边界以 [源码入口](../../engine/src/gpu/VirtualGeometryResidency.ts) 和 [FrameProgram](../../engine/src/render/program/FrameProgramLowering.ts) 为准。

<details>
<summary>历史实现记录（含 OEGPACK 4/5 和旧 SCGI）</summary>

2026-11-02：离线正常发布入口是`release.json`→`loadAssetRelease`；Scene/Model/Material/Image/列式Instance产品共享不可变CAS Blob与同一Range locator。cell activation向现有Scene加入InstanceSet，不新增World/GPU owner；末content lease后释放Model、Image source与Geometry CPU metadata。`GpuModelResidency`对同ProductID/revision且descriptor逐字节相同的不同concrete-material内容共享一次物理几何准入；首个Range provider与content保留到所有共享者及publication/query fences完成。replayable离线source仅按需读页，不主动物化全场spill。格式与容量见[Asset Release V2](../specs/offline-asset-release-v2.md)，实施结果见[执行§18](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#p1-release-results)。

U5 对外入口现为同一个 eengine 包：root 为 loadModel/ModelAsset/ModelInstance/InstanceSet 和普通对象；`assets` 承接 loadProductModel、高级导入/authoring/Worker 配置，`integration` 只公开 CPU RenderSource 合同与 flags。没有从主入口暴露 GPU instance patch/handle、worker transport 或 page scheduler；没有新的 upload/resync facade。库的四入口共享 chunks，d.ts、Worker/动态模块/WASM 和来源 notices 随 dist 交付；实际验证及未通过项只读用户世界执行第15节。

2026-10-31 U3 已将普通Mesh、GLB Worker/ModelAsset、compact ModelInstance、InstanceSet/external及offline Product切换到同一生产链：ScenePublication持有独立world cursor/成员，GpuModelResidency按同一Renderer/device epoch内的真实内容共享admission/streaming与独立reader lease，GpuRenderWorld/GpuScene只发布正式Product与fenced physical实例域。主/阴影/LOD/Surface/VSM和query/SCGI使用一致active-slot/lineage语义；query捕获本世界完整成员。用户使用scene.add/remove和renderer.prepare，render自动开始冷准备；删除普通Scene的GpuSceneAdapter/package binding、SceneResidencyManifest、显式upload/resync/command-patch及GPU checkpoint recovery owner。恢复保持Renderer facade，替换device epoch并重放当前CPU真值。U4的显式View隔离与同帧执行见[用户世界执行第14节](../implementation/eengine-user-world-runtime-boundaries-execution-2026-10.md#14-u4-实施与集中复核2026-11-01)；U3的能力、成本、失败边界与真实GPU验证只读[用户世界执行第13节](../implementation/eengine-user-world-runtime-boundaries-execution-2026-10.md#13-u3-实施结果2026-10-31)。

U1/U2已实现owned immutable Geometry、受控Node/Camera变换、Scene container/root、NodeId动画definition/state及ReusableGeometryProducts。一次性Worker输出进入有界artifact store，多个content reader独立读取，Worker退休不销毁仍被引用的图片/模型内容；primitive instancing不生成代理Node。原Product/native/WASM算法、页格式、来源许可和单GPU writer仍保留，普通Scene canonicalizer只为工具/独立数值fixture服务，不再充当Renderer所有权桥接。

2026-11-01 Offline Compiler：两入口经统一Native Catalog、Canonical Primitive action、LOD/Product action和本地CAS产生同一生产合同。选定scene、普通共享mesh、EXT实例TRS、sparse/stride/meshopt accessor和显式primitive mapping已接通；custom实例列明确拒绝。默认材质与shadow flags保持原语义。Native每primitive有界任务不等于任意巨大primitive的外存构建；列式Instance/Scene Product尚属P1-5。

该阶段的 Geometry 使用 OEGPACK5 / Product schema4 / binary4 / profile5 / WebCook ABI8 / protocol2 / artifact2。Query4 root保存group graph、cluster counts/refinement与页hash目录，correspondence随G/Q页读取；source primitive/vertex默认派生与显式例外同时保留。主视图resident validation、QueryCut、Directory、WorkingSet/SCGI共用该阶段合同；完整cut与GPU目录有容量限制。具体检查与成本见[Offline执行§17](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#p1-results)。

2026-10-16 VT复审后的实际接线：VSM候选脏页经`VsmCasterRecordPass`先计数实际保守pair，再选择总量可容纳的完整页，per-page prefix/cursor生成记录；FrameProgram把同一筛选allocation交给clear/raster/commit。未选页继续dirty，最老页先行；单页超过pair容量仍保留完整implicit。VSM回收在原四类内先冷槽、后近期槽，使用已有last_visited的8帧间隔，不永久pin历史需求；当前帧请求仍全部保护。没有CPU同帧控制、额外submit或改变shadow geometry需求。既有72B延迟publication receipt拆出allocation/coarse misses、evictions、pairMode/failure/pending；caster不再擦掉allocator pending。limited不等于已收敛，`SceneRefinement`进入limited会撤销旧settled时间。Graphics device geometry ledger按共享bank+metadata只计一次，当时固定256KiB单页单槽的slack没有因此消失；后续GRS-1切换见下段。具体检查与剩余边界见当前VT执行§9。

2026-10-15初始化调度切换：HTTP Cooked Product的bootstrap与持续流送共用`CookedAssetPreparation`批读取；`AssetWorkerPool`中的Dedicated Worker执行Range、CRC/LZ4/布局、可选decoded SHA和resident position/UV数值扫描。`GeometryProductResidentAttributes`已迁到CPU assets层；主线程按实际任务receipt重建品牌、检查完整身份/返回域，复用prepared bounds/refine数据，不再次逐顶点扫描。memory/custom provider保留独立的未预验证snapshot/digest边界。完整256KiB逻辑页仍跨线程transfer，GPU只上传已验证payload prefix；没有新的页物理ABI。默认4批×16页候选、全局256MiB临时/32MiB编码/64MiB ready信用，ready直到上传、丢弃或source释放才回收。Worker完成仍不能直接发布位置表，唯一普通帧事务和退休fence继续归residency/runtime。每个revision source独占CPU会话，device loss取消旧runtime读取而保留可重放source；范围计数包含Worker真实IO。

2026-10-14以`2caf5fe2`核对：Product驻留保留原始紧凑Page，每页一个256KiB物理槽，不展开96B/vertex属性。准入扫描布局/索引、层次work bound和position/half-UV有限值；GPU直接解码并恢复完整format状态。未预验证source在异步digest前取得自有字节/身份快照，校验和上传消费同一快照；可信adapter明确区分真实SHA digest和CRC-only策略。几何页ABI/调度不等于未来纹理VT页，不能因两者都有“页”而合并owner。

已核对入口为 [GeometryProductAdmission](../../engine/src/gpu/GeometryProductAdmission.ts)、[GeometryProductMultiRuntime](../../engine/src/gpu/GeometryProductMultiRuntime.ts)、VirtualGeometrySceneSourceV1、FrameProgramLowering 和当前 Product GPU ABI。

Loader/Cooker 提供 Product descriptor/pages；admission 负责验证/激活，multi-runtime 管理 Product/shard slots 与 replacement/release，residency 发布当前页位置。FrameProgramLowering 将 virtual metadata/banks 与选中 frame geometry 传给唯一 NativeSurface；GPU hierarchy/work/raster 消费当前产品，不由 Loader 长期持有 GPU owner。

当前 GeometryProductGpuAbiV1 数值版本为6：16B page-location发布bank/flags、16B对齐byte offset、完整generation与有效payload bytes，header word12为实际bankByteCapacity。GeometryProductBytePool使用完整OffsetAllocator移植按有效前缀分配，不再保留物理256KiB slot owner；四bank与metadata初始容量由Cooked目录规划。普通帧扩容保持活页offset和各section record index，候选epoch使Visibility/Temporal Occlusion/VSM及Surface的绑定重建，abort回旧代，成功fence后退旧buffer。逻辑页、在当时保持hash/LZ4/Worker与原始顶点格式；E4现行传输已切Zstd/raw与SoA4。GRS-3已在真实Renderer检查bank/metadata增长、abort/retry与opaque/MASK/Surface/VSM消费；独立原始Page解码、完整Bistro/Dungeon启动/收敛与卸载也有集中记录。成本、原失败与测量限制只读[GRS执行](../implementation/eengine-geometry-residency-startup-execution-2026-10.md)，不由局部检查推导4GB或整Renderer性能资格。

Web/Offline/procedural Scene mapper 读取完整 immutable descriptor，按真实 asset forest 与 instance multiplicity 发布 depth/队列上界，合并不再 clamp；RenderWorld 在创建 Scene 资源前检查协商 buffer/binding/dispatch 与 Visibility work namespace。Resident decoder 核实实际 group header 的 meshlet count 与 descriptor 一致，防止页内容突破已声明 work 上界。空 instance list 明确拒绝。合法 page fixtures 已覆盖当前 admission/residency/multi-runtime 的 targeted 合同；原失败记录和仍未关闭的缺口保留在执行计划，不能视为完整 streaming 规模验收。

四 bank 按 GPUDevice 共享；auto无显式预算ceiling为128MiB，profile512/768/1024MiB同为ceiling，初始buffer按目录有效前缀及headroom规划；未知catalog每bank最多1MiB起步。MultiRuntime scene metadata按section实际计数规划，默认256MiB上限，是唯一 GPU directory（Product Table嵌入其中）；各 Product只保CPU descriptor/source与页生命周期。六 section 的 bounded CPU free-range lists 在末读 fence 后回收，不移动live range；单 Product standalone 仍拥有自己唯一 metadata。共享banks/metadata的used、reserved、retiring与peak分别计账，不能将每 Product共享bank evidence相加。

Streaming mainring 由命令提交 commit、abort cancel；延迟map/consume后 exact slot/generation 分发IO/upload，不按同revision首个Product路由。2026-10-15初始化调度（INIT-1）：几何流送解压后先进入`submitted`（隐藏槽写入payload，不公开位置表）；主帧在prepare阶段选择有界候选，经`uploadRegions`一次性编码位置表拷贝，并在本帧同一命令提交成功（`onFinished`）时原子推进`resident`与版本，abort则干净回滚候选状态；退休通过本模块发出的提交Fence批次异步回收，不无条件await整设备队列；Residency维护单调refine依赖反向索引，在几何入驻/退休时向VSM传递紧凑局部变化区，消除整实例AABB导致的无效阴影重绘。Scheduler的in-flight reservation与verified raw pages共预算，read/upload按Product服务次数与本地priority/age公平排序；physical pressure实际接入frame间revoke→真实queue fence→release→upload retry。错误留在runtime/Renderer diagnostics；无本帧readback控制或额外submit。超工作集仍会thrash，不保证任意小预算达到完整fine LOD。

Renderer device loss checkpoint/replay全部active/dormant owned sources及slot/generation/asset ranges，重新注册各Product streaming；失败replay保持sources可retry。GPU压力fixture验证coarse coverage、pin保护与多Product进展，真实Renderer消费winner/native HDR/Temporal并恢复全部Product。独立shadow view是实际VSM caster及延迟page demand producer；FrameGeometryArena已按真实需求预留lean产品。完整本地authored大场景及规模压力通过既定正确性/恢复/卸载验收，具体source、artifact、成本和OPEN仅见执行计划G2.4；有限预算仍有thrash，不据此宣称所有IO/fairness策略或性能已最优。

Residency publication事件同步管理streaming source注册：dormant/retiring撤销注册并取消IO/verified队列，active恢复，destroy/device loss解除订阅；CPU取消不替代末读GPU fence。单Product退休不会继续向已释放source/owner上传迟到页。

持续页stage只写隐藏payload槽。普通帧由residency统一编码新增/退休地址、候选版本和保守影响，submit后推进CPU状态，abort保留旧映射及可重试stage；退休槽只由撤映射帧的成功fence释放，失败可观测。影响在发布时按最新coarse反向索引计算，跨页/待消费批次按asset union，共享group覆盖全部引用asset，whole-asset fallback优先；VSM提交才ack。实际published计数与completion staged计数分开。初始化设计的空间/时间合批和阴影层级双工作域尚未完成，状态只读当前执行计划。

Scene卸载区分caller admission与Renderer创建/recovery replay的Product责任：后者由`releaseScene`撤publication、取消streaming，末读GPU fence成功后释放Product/source并移除登记；前者默认保留caller释放责任。失败fence保登记可重试，重复卸载不提交空命令，迟到卸载不删新Product登记。Device loss取消main/shadow mapping与IO，source仍由checkpoint保留供replay/retry。GPU ring在真实loss通知reset；map abort/range失效先于通知时，仅失败冷路径等queue完成或loss并允许通知交付，只有观察到loss/destroy才取消，存活device的真实mapping/fence失败仍可观察。完整authored Runner已验证恢复旧epoch与Scene释放后的Product banks/metadata/allocations归零；实际验收范围与OPEN见执行计划G2.4。

## 边界与验证

当前vertex cook profile仍为`static-pbr-soa-f32-v8`，Query recipe切为`paged-group-graph-source-correspondence-v4`，WASM ABI8。原LOD/seam/attribute保护完整保留，Usage只控制输出attributes；Group flags6/7和旧Product/Query版本明确拒绝。新root/page/身份合同见[OEGPACK5](../specs/oegpack-v5.md)，本轮结果见[统一执行§17](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#p1-results)。

SCGI query使用schema4/profile5、Query4 graph+pages；跨异步metadata只捕获一次，root/pages分别认证。GPU目录仍为按完整cut分段的112B cluster ABI，source primitive remap与raster共享SoA4 geometry。页IO、query unknown/pending、publication/abort/fence与owner均保留，未增加独立精确网格或稳定帧解码。

来源及阶段映射集中在[geometry ledger](../porting/geometry.md)，既有 ABI/容器细节保留在对应 specs。本页不复制旧 Phase 标签、固定 asset 字节数、预算或 claim accepted 状态。

真实 GPU handoff/culling 的检查覆盖所选 producer/consumer 与输入；cook、替换、取消、device recovery、全几何容量和大型场景需要各自生产验证。已存在 virtual 输入绑定不等于未来完整 Virtual Geometry 工作域或完整 VT/Virtual Shadow。

当前目标和退出要求由 [文档导航](../README.md) 导航；已完成 Geometry 单元的结果按日期回看历史执行记录。paused 工作保留其历史/待做范围，不成为活跃 currentSlice 或源码完成证明。

2026-10-21 E4：Offline OEGPACK4.0、scene-v4、Product schema3/binary3/profile4、Web ABI7和geometry Worker协议6已同切。F32 component SoA保留原位置bits，44B meshlet header、optional属性stream与精确±1/SNORM16 sign尾流直读；Surface frame-cache恢复vertexCount。完整Zstd1.5.7独立frame按9/15/19选最小，不省字节raw；Worker固定4MiB堆从temporary预留，图片任务不得虚报已释放。E4只进行必要编译和少量独立往返，真实GPU全路径/完整资产/组合生命周期与成本在E5，不由旧结果追认通过。

2026-11-02 P2：生产Release根切为V2/OELC1二进制locator；shared shard table保留完整SHA/u64，旧JSON发布须重新Cook或repack。Native G/Q transport逐块比较raw/Zstd与完整meshoptimizer vertex v1 stride4+Zstd（codec2），严格还原原SoA/Query字节；沿用同一4MiB Worker codec heap和既有GPU owners，没有每帧压缩表示。当前合同见[Release V2](../specs/offline-asset-release-v2.md)与[OEGPACK5](../specs/oegpack-v5.md)，实测及资格范围见[执行§19](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#p2-results)。

</details>
