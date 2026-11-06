---
id: eengine-user-world-runtime-boundaries-execution-2026-10
state: current
verifies:
  files:
    - docs/design/eengine-user-world-runtime-boundaries-2026-10.md
    - engine/src/scene
    - engine/src/camera
    - engine/src/geometry
    - engine/src/animation
    - engine/src/loaders
    - engine/src/assets/geometry-product
    - engine/src/assets/SourceGeometry.ts
    - engine/src/assets/ModelAsset.ts
    - engine/src/assets/ModelDefinition.ts
    - engine/src/assets/geometry-product/ReusableGeometryProducts.ts
    - engine/src/scene/ModelInstance.ts
    - engine/tests/contract/model-content.test.mjs
    - engine/tests/oracle/model-content-browser.mjs
    - engine/src/assets/web-cook
    - engine/src/gpu
    - engine/src/render
    - engine/src/index.ts
    - engine/src/assets.ts
    - engine/src/integration.ts
    - engine/src/devtools.ts
    - engine/tests/distribution/consumer.ts
    - tools/verify-distribution.mjs
    - engine/tests
    - examples
    - validation
    - engine/package.json
    - engine/vite.config.ts
---

# EEngine 用户世界与运行时边界执行计划

## 1. 状态与执行纪律

日期：2026-10-31（U5及后续测试修复结果更新至2026-11-01）。基线：`7c9d552ae166be97e7f2ee37b134fed92621ce4c`，设计编写前工作区干净。唯一目标设计：[用户世界与运行时边界](../design/eengine-user-world-runtime-boundaries-2026-10.md)。U1、U2 已分别获授权实施、复核并提交，实际结果见第11、12节。U3 已完成统一生产 ownership 切换，实施、复核与实际验证见第13节。U4已完成显式View/同帧事务/生命周期闭包并集中验证，见第14节。U5用户入口与分发闭包及当时未通过项见第15节；后续独立测试修复与最新全库结果见第16节。单元实施完成或测试通过不等于开源发布许可、全部效果或正式性能资格已完成。

这不是按母稿章节拆成几十个任务，也不是先造框架再找消费者。五个工作包按真实依赖组织；U3 工作量最大，U4 次之，不把它们伪装成 API rename。U1/U2 的数据基础可以先完成编译和 CPU 检查，但新加载/批量入口不提前作为正式生产路径发布。U3 形成新闭包后一次切换全部 production consumers，删除旧 owner；U4 再闭合多视图状态；U5 收口用户包与集中验证。

每包内可连续修改，允许阶段性断链；不每 patch 跑全套、不要求每个 helper 一个测试或新文档。单元稳定边界必须类型/构建闭合，或明确仍处于同一未完成切换，不能将半成品标完成。若 U1 的类型修改与 U3 物理切换不可分割，就连续推进该闭包，不为强行独立提交新增临时 adapter/alias。

## 2. 工作量与依赖

| 单元                            | 实际工作量与主要风险                                                                                               | 依赖               | 当前状态                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------ | ------------------------------ |
| U1 用户世界与逻辑几何基础       | 中到大：Node/Scene/Camera/Controls、几何输入及全部字段消费者；风险在变换通知和坐标数学，不只是改继承               | 本设计             | 已实施；实际验证及边界见第11节 |
| U2 可复用模型内容与紧凑实例     | 大：导入定义、source lease、Product 重读、ModelInstance/node attachment、动画 definition/state；不扩展 GPU 蒙皮    | U1 的空间/内容合同 | 已实施 CPU/内容闭包；结果见第12节 |
| U3 统一发布、批量实例与生产切换 | 最大：source delta、任意集合生命周期、GPU active-slot 域、材质/coverage/query/VSM/恢复的原子一致性；集中清旧 owner | U1/U2 输入闭包     | 已实施并集中验证；见第13节       |
| U4 显式 View 与同帧多视图       | 大：GPUCamera、targets、曝光/FSR/反射、shadow/GI 共享策略、动态资源版本及唯一 submit；不是新增 View facade         | U3 统一世界发布    | 已实施并集中验证；见第14节                         |
| U5 用户入口、示例、包与集中验收 | 中：接口收口/仓内迁移、真实 dist/Worker/WASM、生命周期组合及成本核对；不再扩展功能                                 | U1–U4              | 已实施；实际通过与既有未通过项见第15节 |

顺序是依赖关系，不是强制五次审批或五个固定提交。U3 内的 source、storage、消费者接线是同一切换的工作顺序，不产生长期 A/B production。提交按已经闭合的连贯意图组织，中文正文写真实验证及未通过原因，不为了凑提交数量拆 owner。

本计划不编造人日和精确文件数。已确认同时涉及 CPU authoring、Worker/source、设备表、多种 GPU consumer 和多 View effect state，不能承诺“加两个类一天完成”。若涉及新质量/平台最低能力/算法，应停在那个真实决定点说明，不停止其余高置信工作。

## 3. U1：用户世界和逻辑 Geometry

### 实施范围

1. 在现有 Node3D/Transform3D 上收紧公开修改：稳定 position/quaternion/scale、只读 hierarchy/world view、受控矩阵输入。修正 clone/copy/add/remove/reparent 内部直写，统一 dirty 通知；保留 affine、负缩放、父非均匀缩放和既有数学语义。
2. Scene 改 container + root，统一 Node/source membership 接口；迁移 registry/change journal、environment、灯光、计数、scene traversal 和直接消费者，不保留 extends Node3D alias。
3. Camera 进入 Node3D；全部 Controls、GPUCamera、Hierarchy view、Streaming、environment 调用改用正确 world transform。公开 fovDegrees 明确单位，View projection 修改留 U4，不能先留下相机双变换 authority。
4. 复用已有 Geometry/SourceGeometry 表示；Box 等 authoring 不再立即生成 meshlet。Scene canonical input 改为读取 owned source version，Geometry/Material compatibility 只提取真实 cook 输入，不造新 cooker。
5. 同步相关 public spelling 和受影响仓内调用；不要全仓机械改 shader/serialized ABI。对仍需旧 meshlet/package 的工具/oracle 按真实 consumer 隔离，不能新加 Geometry→Meshlet→source forwarding bridge。

### 主要接点

`scene/{Node3D,Scene,SceneChangeSet,Mesh}.ts`，`core/math/{Transform3D,Vec3,Quat}.ts`，`camera/`，`light/`，`geometry/{Geometry,BoxGeometry,SourceGeometryAdapter}.ts`，`assets/SourceGeometry.ts`，`assets/geometry-product/SceneGeometryCanonicalizerV1.ts`，`assets/GeometryAppearanceProfile.ts`，environment/GPUCamera 和对应 examples/validation 调用。

### 验证与闭合

复用现有场景/变换测试和几何数值 fixtures；集中补一组 owner 语义：树环/失败 reparent 不半拆、跨 Scene registry、组件 setter coalescing、raw backing 不外泄、矩阵/负缩放保持、Camera 跟随父节点、shared Geometry version 不被外部数组修改。

运行 typecheck 和新鲜 build:test 后的受影响 CPU/contract；几何 canonical profile 与原 Product 数据保持可核验一致。此包不重复全 Renderer GPU qualification，不为尚未接入的 ModelAsset 宣称生产可用。若世界类型消费者未闭合，继续该工作包，不恢复旧字段 alias 取悦旧测试。

## 4. U2：可复用模型内容、模型节点和动画状态

### 实施范围

1. 建立最少数据 owner：ModelAsset/definition、ModelInstance、source-backed content lease。优先放入现有 assets/scene/loaders 邻域，最终文件按职责确定，不预建 Manager/Registry/空目录。
2. 将 WebCookRuntimeAsset 定位为任务/session；拆开 one-shot revisions 与可重读的固定 Product/page/image 内容。覆盖多个 reader、共享 pending task、独立 cancel、最后 lease release、Worker 退休和 validator 变化。保留当前 ArrayBuffer hand-off/完整性校验及 bounded queue。
3. loadModel 选择一个 glTF scene，生成 compact definition；保留多节点共享 mesh，支持 EXT_mesh_gpu_instancing 的完整 TRS 数组展开、缺省分量、计数/类型校验和正确乘法顺序。复用现有 GLB range/accessor/cook 内核，不回到先全量构建 SceneBundle。
4. ModelInstance 默认共享 defaults；建立 sparse override/必要 pose、按需 handle 和 authored node→普通 Camera/Node 的唯一挂接 edge。处理重名、过期 handle、挂接环、跨 Scene、dispose 前 detach；不默认展开完整代理树。
5. AnimationClip/track 改 target NodeId，核验已有采样与 glTF Appendix C 的 STEP/LINEAR/CUBICSPLINE，尤其 quaternion 球面插值/归一化，不能只沿用旧 per-component curve。播放器与 pose 独立，定义 defaults→animation→manual override 顺序。Skin definition 可设备无关，但本单元不实现生产 skinning/morph；不支持输入明确拒绝，不退化成静态假成功。
6. 引入实际 cook compatibility variant：参数变化不 recook；stream/profile/baked flags 变化正确生成候选。相同 ModelAsset 的 instantiate 不重复解析/cook。

### 主要接点

`loaders/{loadModel,load_gltf}.ts`、`loaders/gltf/{GlbModelDefinition,GltfLoader,gltfAnimations,gltfGeometry}.ts`、`loaders/gltf/streaming/GlbSceneCatalog.ts`；`assets/{ModelAsset,ModelDefinition}.ts`、`scene/ModelInstance.ts`；`assets/web-cook/{WebCookRuntimeAsset,WebCookClient,WebCookSceneSource}.ts`；`assets/geometry-product/{GeometryProductV1,ReusableGeometryProducts,SceneGeometryCanonicalizerV1,WasmGeometryProductV1}.ts`；`animation/{AnimationClip,AnimationChannel}.ts`；材质 definition/inputs。基线 SceneBundle/Skin 已在 U2 删除，不再作为当前源码入口。

### 验证与闭合

用一个小型自包含 GLB fixture 验证两次实例化共享内容，节点变换/动画时间独立，重复名字不能误绑；相机挂 authored 部件不生成整棵对象树。独立数值期望验证 TRS/instance 扩展及曲线采样，不能只比较旧错误结果。

用 host reader/真实 Worker 的现有 harness 验证两 source lease、abort 一方、重复 page hand-off、finish 后 image read、错误 validator 和最后 release。必要时只运行真实 WASM 小输入，不反复重建 provenance 工具；修改生成输入才真实再生成并核 receipt。

这一包可以先验证 CPU/source 闭包，但不把新 ModelAsset facade 导向旧 SceneBundle 或整场 upload 再当正式新入口上线。新公开 loadModel/instantiate 的生产验收属于 U3。新增引用的内容来源必须能恢复，不保留无限完整 decoded 副本。

## 5. U3：统一 source、实例发布与一次生产 ownership 切换

### 这是最大单元，必须按闭包连续做

先在同一未完成工作单元内构建以下候选，再切换全部生产。不要把它拆成“先上线新 Loader、以后再修 GPU 生命周期”。

**输入与准备：**Scene journal、compact model、InstanceSet 和 external source 生成同一 snapshot/delta。捕获 namespace/generation/revision/content references，按真实依赖准备 Product/material/texture/program；多个 reader 独立 cursor，history overrun 明确 snapshot，不 consume 未提交事件。提供 prepare/pending/error 契约，重用现有 Worker/PSO 调度，不建任务系统第二份。

**物理存储：**GpuScene 支持非尾 source 的局部增删和 fenced slot/range reuse；source-local ID→physical slot，Render World active-slot list 紧凑。移除用局部表修补，不只置 inactive 而永久扩大扫描范围；复用/尾收缩及 candidate+retired 峰值有上界。Scene 之间只共享内容，不混用成员列表。

**设备消费者：**主/阴影 hierarchy、fused leaf、LOD anchor、meshlet work、FrameInstanceTransforms、VisibilityKey/Surface、VSM、query snapshots/cut/SCGI、picking/DevTools/recovery 同时改为一致实例域。先核 binding/limit 和原 stride，不顺手重写算法或压缩 ABI。query 使用完整该世界有效成员，不使用主相机可见集。

**发布事务：**字段 patch、结构、material classification、coverage/query/geometry generations 一致提交。内容替换失败保留旧版；source 移除阻止晚到候选复活；提交前 abort 不推进 cursor/motion，submitted-error 不假装可撤销 GPU 工作。结构依赖 revision 与最新 transform 合并，不能每次移动都取消 cook。

**恢复：**Renderer facade 保持身份，替换内部 device epoch；View 在 U4 保留 descriptor 并重建私有资源。外部注入设备的宿主显式供给新设备，不偷偷换 adapter。共享内容 lease 仅在同一个 renderer/device runtime 内去重可变 publication，不为两个独立 Renderer 建全局帧协调器。

**用户操作：**实现 InstanceSet 的 bulk add/set/remove、source attach/detach、ModelInstance membership、普通 Mesh 结构变化；不要求用户 resyncScene、GPU handle、command。最小 external producer 与 InstanceSet 共用提取合同，无 ECS 依赖/代理树。

**原子切换：**完整构建后，普通对象、GLB/runtime cook、offline Product、bulk/external、重试/设备恢复全部改走新 owner，立刻删除旧生产路径。阶段内可断链，稳定边界不能同时保留 sourceKind 分支的两套资产 ownership。

### 全部必须核对的接线

| 区域                                                  | 必需修改及退休                                                                                              |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| RendererCore upload/prepare/resync/release/recovery   | 改为内容引用/source 发布；移除用户 upload/resync/command patch 负担，composition root 不吸收算法            |
| GpuRenderWorld / GpuScene                             | 去 ordinary adapter Mesh index 表、单 Scene 连续 range/尾 append 假设；保持唯一 allocator/transaction owner |
| GeometryProduct/runtime/residency/byte pool/streaming | lease/content cache 跨 source/Scene，共享延迟需求不互 cancel；不把共享物理池误当去重                        |
| NativeMaterialScene/publication、TextureResidency/VT  | 新材质/替换/refs/coverage 原子；保留动态参数、exact alpha、source identity、延迟反馈                        |
| HierarchicalWorkGenerator/ShadowGeometryWork/WGSL     | active ordinal→slot，LOD anchors 身份稳定，工作仍全 GPU 产生                                                |
| FrameInstanceTransforms/Visibility/NativeSurface      | slot 域、容量、generation/epoch 与绑定一致，abort/retry 不读未发布记录                                      |
| GeometryQueryInstanceSnapshot/Query\*/SCGI            | 世界成员隔离、快照一致和所有 query fence，不遗失新遮挡物或读另一 Scene                                      |
| DevTools/integration/oracles                          | 读同一 publication；观察真实 counts/bytes，不为测试保留旧生产 upload                                        |

### 本单元结束直接验证

把新增检查组织为三组，不为每方法新建测试工程：

1. **发布与身份组：**source 多 reader、结构/字段合并、候选过期、shared cancel、局部 prepare 失败、提交前 abort/retry、提交后故障；安全整数 ID、generation 重用、grow/resource epoch、空 Scene、非尾 set 增删。
2. **十万森林组：**一个自包含模型、10×10,000 placement；证明 cook/admit 次数按内容、无逐实例 Node；100 次变换只上传展开后的 dirty records；卸载中间区域减少 active domain，其他区域 IDs/内容不变；重复装卸容量/retired bytes 有界。主机版不能替代下项 GPU 检查。
3. **真实 GPU 一致性组：**最小多 source 输入经主视图、shadow、query/SCGI 消费，校验完整身份、像素/遮挡和 motion；加一次 source remove/slot reuse 与 abort/retry。串行复用现有 oracle host，不每 patch 启动 browser。

编译、focused contract 和上述最小 GPU 完成后，才将 loadModel/InstanceSet 新入口标记生产接通。多 View 的正确性仍归 U4，不因单 View 通过宣称全部完成。

## 6. U4：View 状态隔离与同帧执行

### 实施范围

1. View 有独立身份，不只 Camera+Scene key；显式 View 绑定设备/target，默认便利 View 复用同一机制。Camera authored 参数不被 auto-aspect/jitter 改写；每 View 有有效相机快照和 previous state。
2. 梳理 RendererCore 持有的 mutable state：RenderTargets、GpuRadiometryPass、NativeTemporalSeed/TemporalFabric、Fsr3UpscalerRuntime、SSSR、AO/lighting/Bloom/Present prepared resources。分开共享 programs 与 per-view 状态，不简单 new 整套 Renderer/PSO，也不把动态 uniform 最后一次写入复用给全部 View。
3. 将 `render([views])` 接 FrameCoordinator：编码前捕获所有观察输入并完成 readiness/capacity admission；同世界提取/发布一次，world update/feedback 按明确阶段执行，各 View 编码，一次提交。不能新增每效果/每 source submit，也不能一次 render await 中途混入新 truth。
4. VSM 需求/LOD 按同帧多 View 有界合并，保留真实缺页/overflow；SCGI cache/query 仍世界级，screen gather 独立；不能把全部效果机械 per-view 克隆或最后 View 状态覆盖所有 View。
5. history 只在相应 View 实际提交后推进；同一逻辑帧 world previous 只推进一次。跳帧 View 的世界基线不匹配则显式 reset，不伪造上次观察的 motion。resize/cut/target/profile/dispose/device loss 作用于正确 owner。
6. 本轮兑现现有 Perspective color canvas/offscreen，不新增 depth-only、XR 或新 projection 算法。borrowed target 不随 View 销毁，内部附件跟最后 fence 退休。

### 验证与闭合

一个真实双 View 场景即可覆盖核心组合：同相机不同尺寸/target、不同 jitter/曝光/质量；观察输出与单独参考结果、正常 motion 和 history reset；交换 View 顺序不能改变各自内容。再覆盖只绘制其中一个、dispose 一个、resize 一个、提交中止/重试及共享 VSM/SCGI 的正确作用域。

FrameCoordinator 诊断证明一次数组调用一个 submit，多个 View 不重复更新世界/模拟。host 先验证事务，GPU 再验证实际 buffers/outputs；不能只测两个 JS View 对象不相等。

集中复用 view-frame-transaction、temporal/反射 lifecycle 和原生 Surface 语义检查。此包不做所有效果重新 qualification，但 mutable state ownership 若未覆盖，不能延期为“只欠性能验收”。

## 7. U5：用户入口、示例、包与最终复核

### 收口范围

- root 公开普通用户能力与 InstanceSet；assets/integration/devtools 用同一包 subpath，更新 source exports、Vite build、d.ts 和 public API contract。移除旧 alias，不导出 private mutation helper。
- 迁移 hello-cube 与 hello-hdr-gltf 为正式用户体验；其余仍维护 examples、validation、tools、oracles 全部迁移实际调用，不靠恢复 Renderer.upload\* 兼容。保留观察/资产工具所需内部测试入口。
- 用 built dist 的最小下游 consumer 检查所有公开入口是否共享 class identity/cache，Worker、dynamic import、WASM、图片来源及 notice 是否可解析；source-import examples 通过不能代替这一项。
- 维护一个小型森林场景/确定性数据生成器供展示与 validation 共用，不提交海量随机输出，不新建共享应用框架。真实 100k 输入不为通过能力检查偷偷缩小；设备不足明确报容量边界。
- 按 source consumer 最后审查：已退休 SceneBundle/adapter/session facade 删除；只保护旧表示的测试迁移/删除；当前数值和生命周期断言交给新 owner。更新 README/导航/相关事实 docs，不大规模整理历史文档。

### 集中验证顺序

先新鲜 build/build:test 与 focused host，后正式 full test suite 和 examples/validation build，再串行运行本任务最小 GPU 与完整组合 smoke。避免每单元反复跑所有 workload；已有正确性在本轮未变化的不重复重资格。

```powershell
npm --prefix engine run typecheck
npm --prefix engine run build
npm --prefix engine run build:test

# cwd=engine，选择本单元实际改动所影响的现有/迁移后测试。
# 示范的是当前存在的接点，不是每次必跑的固定清单。
Push-Location engine
node --test tests/contract/packed-render-world-contract.test.mjs tests/contract/view-frame-transaction.test.mjs
Pop-Location

# 最后集成时再跑；不得把下列命令写成已通过。
npm --prefix engine test
npm --prefix examples run build
npm --prefix examples run build:hello-cube
npm --prefix examples run build:hello-hdr-gltf
npm --prefix validation run build
npm --prefix validation test

# 基于新鲜 build:test，GPU 作业串行；新增 oracle 用原 registry。
node tools/gpu-oracle.mjs virtual-geometry-instance-culling
node tools/gpu-oracle.mjs native-surface-production
node tools/gpu-oracle.mjs framegraph-lifecycle
```

没有与本任务无关的重 benchmark 前置。集成时记录 CPU extraction/dirty packing、上传 bytes/calls、cook/admit 次数、active/high-water/retired bytes、同帧 View 数与 submit 数；GPU timing 用既有 DevTools。规模验证是成本上界/正确性，不以一次 100k 可运行宣称任意世界或 FPS 保证。

## 8. 既有验证的保留与迁移

| 当前检查区域                                                                    | 处理原则                                                                                                                 |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| runtime-geometry-instance-residency-v2 / runtime-scene-geometry-product         | 文件名不能决定删除；保留 affine/current-previous/identity/bounds/recovery 数值，将已退休 package 表示迁到 Product/source |
| packed-render-world-contract / native-material-mutation/publication             | 保留原子分类、abort/retry、overflow、shared references；删除要求用户显式 resync 的旧表示断言                             |
| geometry-product-budgeted-lifecycle / multi-runtime / web-cook-product-provider | 迁移 source lease 和重复消费；保留背压、完整性、输出预算、release 语义                                                   |
| geometry-query-instance-snapshot / scgi-query-scene-publication/lifetime        | 保留不可变 snapshot、遮挡物完整性、世界隔离、fence，不改成只查可见物                                                     |
| view-frame-transaction / temporal/reflection tests                              | 保留提交成功才推进、resize/cut/abort；扩展同相机两个 View，不只改 key 测试                                               |
| public-api / dist / Worker/WASM contract                                        | 更新正式接口和下游闭包，不创建旧名称 alias                                                                               |
| shader/normal/LOD/HDR/material oracle                                           | 未改变算法的独立参考保留；寻址或接线变化必须验证新 consumer，不能因旧 ABI 退休删除语义                                   |

失败先分 implementation defect、过期表示/fixture、外部资产/能力缺失。保存原始失败；不删重要断言、不放宽容差、不 swallow error，不为旧 mock 恢复已退休接口。发现真实既有算法错误必须报告并修受影响单元，不泛化成另一次渲染架构重写。

## 9. 最终验收矩阵

| 场景                         | 必须观察到的事实                                                                |
| ---------------------------- | ------------------------------------------------------------------------------- |
| Hello Cube                   | 用户无 cooker/Product/producer/GPUCommandContext；正式链可画出且可移动/增删     |
| 单模型 1,000 普通实例        | 内容共享，改 10 个实例不重复 cook，node handles/动画不串状态                    |
| 100k Forest                  | 无 100k Node，10 区共享内容，100 变换增量、非尾卸载、重复装卸容量有界           |
| ECS-shaped producer          | typed-array/稳定 ID 批输入，不创建代理 Mesh，writer 唯一、reader cursor 正确    |
| Shared across scenes/devices | 卸载 A 不伤 B；同 Renderer/device runtime 内容共享，不同 device 独立 lease/恢复 |
| Async failure/cancel         | 新内容失败或 remove 期间晚到 candidate 不破坏/复活旧发布                        |
| 材质/几何替换                | cheap 参数零 geometry cook；compatible 复用，incompatible 全依赖候选一致切换    |
| Compact articulated model    | 部件挂 Camera、两份独立刚体动画；明确不代替 GPU skinning                        |
| Main + offscreen color View  | 同 pair 可两 View，aspect/jitter/曝光/history 独立；world 一次、submit 一次     |
| Identity consumers           | 主/阴影/query/SCGI/picking 看到同 lineage；slot 重用不命中旧记录                |
| Abort/retry/device loss      | 未提交不推进；逻辑 ID 保持，设备重建，历史 reset，最后 lease/fence 正确释放     |
| Distribution                 | built package 多入口、d.ts、Worker/WASM 资产可被独立 bundler 消费               |

这些是完成条件，不是新增十二个框架/阶段。尽量合并到少量小 fixture 与一个综合场景；host、GPU、browser 各负责不同事实，不重复用三套假设备证明同一接口存在。

## 10. 风险、明确延期与本轮实际记录

### 实施中不能掩盖的风险

U3 改动实例地址域会影响全部 geometry/query/shadow consumer，是最主要回归风险；U4 把 Renderer mutable state 拆到 View 后会增加合理 per-view 内存，必须记录 old+candidate+multi-view 峰值。现有 ABI stride 可以保留，不代表消费者不用迁移。缺独立来源 lease/可恢复来源也不能用永久 pin 全部 decoded 数据替代。

明确延期：GPU skin/morph、通用插件/内置 ECS、world partition/scene spatial hierarchy、XR/depth-only sensor、新图元/变形算法、正式全设备画质/FPS qualification。仍需完成本次实际能力的正确性/生命周期/容量，不把实现缺陷放进延期表。

### 本轮文档工作实际结果

- 已完整读取用户母稿，并核对本计划所列 production/source/consumer、测试入口、package/build 配置。
- 已查固定版本 three.js/Filament/Bevy/Babylon 源码与许可证，并核对固定 glTF 格式/动画规范；为架构/格式参考，无代码移植/新增依赖，不升级 algorithm adoption。
- **没有修改引擎源码，没有运行 typecheck/build/test/GPU；因此没有新的运行通过结论。**本文中的命令和验收矩阵是实施时要求。
- 静态确认当前本机缺 `examples/modules/xegtao-living-room/assets/cooked/scene.materials.json`；最终 examples 全库 build 需先具备真实输入或如实记录阻塞，不删例子/跳过以冒充通过。历史 full suite/style 失败不能自动当成本 HEAD 新运行结果，实施时对受影响项重新分类。
- 文档完成后检查本次新增链接、verifies.files、相对源码引用、目标/事实区分与 git diff whitespace；实际检查结果在交付说明中报告，不为它新建治理 CLI。

以上“本轮文档工作”记录创建计划时的事实，不表示随后 U1 没有实施。后续从下一个获授权的工作包推进，不再为每个类写一份设计/执行计划。

## 11. U1 实施、复核与验证（2026-10-31）

### 真实切换

- Scene 改为 container + 不可被 parent 的 root；保留现有 registry/change journal/environment owner，不引入第二个 World。普通 Node 使用 add/remove/reparent，变更前完整校验；同 Scene reparent 不伪造结构变化，跨 Scene 转移整棵子树和监听。
- Node 的 parent/children/localTransform/position/quaternion/scale 为稳定受控入口，矩阵只读且不泄露 backing buffer；原 transform_local/transform_global、相机独立 transform、addChild/addChildren/removeChild、fov_degrees 等已迁移并删除，没有 alias。Matrix setter 保留 authored affine；shear 不经 TRS 分解后悄悄丢失，无法取得可编辑 TRS 时组件修改明确拒绝。
- 变换使用 lazy world evaluation 和 dirty-child 路径。journal 在一次提取中保存第一次 previous world，避免多 setter/reparent 覆盖；未修改 sibling 不进入更新遍历。hierarchy 数组只在被读取且结构变更时产生冻结视图；只读 numeric view 的索引 getter 由所有实例共享，不逐 Node 创建16个 closure。
- Camera 继承 Node，Controls、GPUCamera、Streaming、Hierarchy、lighting、temporal 读取正确 world pose。view 保持现有 +Z 到 view -Z、X 翻转和 reverse-Z 数学，但用完整 affine inverse 支持缩放父节点；CPU history mirror 捕获 world，而非脱离 parent 后的 local pose。小尺度可逆矩阵不再被固定 determinant epsilon 错拒；非有限 world composition/逆矩阵明确失败。
- Geometry 是 owned immutable version，构造复制输入、snapshot 返回独立字节，替换 Mesh.geometry 表达编辑。原 attribute/normal/tangent 工程算法保留为内部 GeometryBuilder，直接生成 SourceGeometry；Box、USD、普通 glTF 几何、procedural examples 与 Scene canonicalizer 不再先 meshlet 化再反解。真实 UV/normal appearance metric 保留，cheap 数值材质参数不改变 canonical cook input。
- 删除已无消费者的旧 authoring packer 闭包：niMeshlets、MeshletTypes、内嵌 meshoptimizer、DynamicBvh 和旧 packed-attribute codec；剩余 source attribute 名称收敛为 GeometryAttribute。SourceGeometryAdapter 的反向转换已无消费者，正向输入直接归 GeometryBuilder，整个 adapter 删除。当前 GeometryCooker/package oracle、Product/native/WASM 内核、VG/VT、shader 和来源/许可证不删除。
- Renderer/普通 Scene package bridge 只改用新的 Geometry 和 world 数据，本单元没有删除仍被生产调用的 GpuSceneAdapter，也没有伪造 loadModel/InstanceSet/source 的提前接通。非节点 source membership、结构发布/resync 退休、共享模型内容与显式 View 分别仍归 U2/U3/U4。

### Review 后修正

集中复核发现并修正：同帧先移动再 reparent 的 previous 样本、Controls 对 parent 运动的识别、相机 mirror 的 world 捕获、共享 Geometry 外部数组别名、剪切下 CPU 球形包围体的保守上界、浮点组合溢出、小尺度 affine 逆，以及 dirty sibling 仍可能被遍历的问题。最后一轮补齐 lazy Mesh/Scene bounds、脱离父节点 clone 的本地 bounds、包含 Light 的 nodeCount、normalized position 的 source bounds 和 SCGI lab HTML 的直接调用。内置 Light 子类 clone/copy 保留 authored 参数与独立 Color，不复制源 GPU shadow ID；移除普通 glTF 在 Geometry 改为 immutable identity 后已失效的内容 interning，primitive cache 仍共享同一版本。关键变换/逆/重挂接结果以独立 gl-matrix 数值期望核对；没有修改 GPU shading/VG/效果算法。

Hierarchy add/remove/reparent 先完成已校验的结构和 registry 通知，world composition 与其他 setter 一样 lazy；不在已经修改 parent 后先执行可能抛出的 world 更新而使注册半途退出。world 超出有限 float32 时在读取/提取明确拒绝，仍可 detach 或修正合法 local 输入，不吞错发布非法矩阵。

U1 的成本边界：不新增 GPU record、buffer、texture、sample、atomic/barrier、dispatch 或 submit。每 Node 持有 local/world 和 local candidate 三份16×f32矩阵（192B typed storage，另有组件/view/信号的 JS 开销）；dirty 路径为祖先深度与受影响子树，第一次采样另存64B/节点的 previous matrix，连续 setter 不重复采样。未修改帧不全树遍历；hierarchy 只在结构变更后首次读取时复制 children 快照。Geometry 构造/snapshot 的 owned 字节复制属于内容创建/cook 冷路径，不放进稳定帧；移除旧 authoring meshlet/BVH/内嵌 WASM 工作。parented lookAt/world setter 的临时逆矩阵/变换有分配，只用于普通对象/Controls，不宣称支持任意剪切下的 TRS 编辑或作为未来 bulk hot path。未测堆总量/FPS，不据上述结构性变化宣称净性能提升。

最初三项 focused 失败属于旧 fixture/访问形状：外国 geometry mock 现在应在 Mesh setter 拒绝；camera mirror fixture 改为带父节点的真实 Camera；position 的只读数值迭代不再依赖 TypedArray backing。后续新增 Controls fixture 补齐真实 DOM style 语义。保留原失败日志，不恢复旧 API 或放宽断言。

第一轮真实 GPU 发现 oracle 仍调用 scene.add(meshes) 的数组形式；已迁为正式 variadic 调用，并检查相邻 remove/另一个 Scene 的 map 输入。修复的是 fixture 调用，不是新增 runtime 兼容分支。

### 实际验证

- engine production build（含 tsc noEmit、Vite 与 d.ts）和新鲜 build:test 通过；focused 9个文件共 **66 tests 全通过、无 skip/cancel**，含17项 user-world foundation（含普通 glTF/USD 与 normalized source bounds）、Orbit、Scene→真实WASM Product、instance residency/abort/retry、temporal input、camera history 与 public API。
- examples 全库命令通过 typecheck 后，仍因缺 `modules/xegtao-living-room/assets/cooked/scene.materials.json` 在资产打包插件失败；不是 TypeScript/import 断链，不跳过例子伪装通过。hello-cube、hello-hdr-gltf 独立 build 通过；validation build 通过，只有既有 chunk size / browser externalization 提示。
- 串行真实 GPU `native-surface-production` 与 `native-surface-product-production` 分别通过，前者消费普通 Packed 路径，后者实际消费 ordinary Scene→WASM Product；验证真实 Renderer 的 Visibility/Native/HDR/Temporal/FSR、更新、中止/重试及 resize。它们是本单元接线正确性，不是 streamed VG、完整性能或多设备资格。
- 检查新增/修改文档的本地链接、source path、frontmatter，静态核对删除模块的 import/export、dynamic/URL、worker/tool/test 消费，git diff --check；最终 review 不留旧名称 forwarding API。

诊断保留在 ignored `.codex-temp/u1-*`，没有提交输出、截图、benchmark 数据或新治理工具。完整 test suite、全量重 GPU workload、100k forest、shared ModelAsset、external ECS、显式多 View 和设备恢复重构的组合验收没有在 U1 冒称通过；它们按原分工在 U3–U5，既有未受影响算法资格不重复跑。

### 边界与后续

本单元使基础世界/相机/几何及全部直接消费者闭合；普通 Scene 结构改变仍沿现有显式 resync 合同，hello-cube 仍显式准备 Product，这两点必须在 U3 切换时消除，不以本次 CPU API 完成替代生产发布重构。U1 结束停在 U2 边界，不继续新增模型/批量 API。

## 12. U2 实施、复核与验证（2026-10-31）

### 基线与真实切换

本单元基于 U1 提交 `a26f28e9`，开始前工作区干净。先核对全部直接 consumer：原 WebCookRuntimeAsset 是 one-shot session/provider，页面重读仍由 Worker 提供；SceneBundle 的 buildSceneBundle 已无调用者；原 AnimationChannel 绑定 live Node 并把 quaternion 按独立 scalar curve 插值。没有以历史文档替代这些源码事实。

- `ModelDefinition` 保存选中 scene 的 parent-first NodeId/default local/default world、primitive→geometry/material slot、Camera/Light 元数据及不可变动画定义；构造拥有输入，typed matrix 通过无 buffer 的只读 view 暴露。实例共享同一 definition，不重复解析/cook 或复制 authored 节点树。
- `ModelAsset` 是应用 handle，`acquire/release` 显式维护引用；既有 ModelInstance、其他 handle 和内容 reader 独立持引用。`released` 等待最后 owner 的 task/IO/存储清理，不依赖 GC。`ModelAsset.from` 支持已准备的 Product provider/definition/store；现有离线 Product 入口保留，没有为了新 API 再走 SceneBundle。
- `ModelInstance extends Node3D` 只有根为 Node。按需 `getNode/findNode` handle、sparse manual overrides 与必要 animation pose；重名明确拒绝。`forEachPrimitive` 为 CPU 观察，callback 的 world 是可复用 scratch，不是 GPU 发布。visibility 按祖先继承，material slot override 只指向 definition 中真实已有的关联；不复制 texture/graph。
- ModelNodeHandle 不是代理 Node。`part.add(camera)` 由原 Node 层级 owner 维护唯一 parent edge，Node.parent 返回真实 part handle；world、preserve-world reparent、环检查、Scene 注册/跨 Scene 转移和 previous 样本跟随同一 edge。model.children 只枚举根下普通 Node，traverse/Scene 则遍历真实外部挂接。销毁前必须 detach model 和所有外部挂接；失效 handle 及先前取得的组件 view 拒绝再编辑。
- AnimationChannel/Clip 改为不可变 NodeId sampler；AnimationPlayer 的 time/speed/loop/pose 属实例，显式 update，不随 render 推进。固定 defaults→animation→manual-property override 顺序，清除 override 恢复当前动画/default。STEP 键边界、LINEAR shortest-path quaternion、CUBICSPLINE 区间长度/切线/结果归一化均保留；cubic 不做会改变曲线的 hemisphere flip，也不再 simplify/drop 恒定通道。sample candidate 在提交 pose 前校验，原子 setTrs 避免同步多个组件时中间溢出，保留可编辑零缩放。
- `loadModel` 内部入口只接受当前 GLB 子集，默认 glTF.scene，否则第一个，显式索引可选；不合并所有 scenes。`EXT_mesh_gpu_instancing` 使用既有 range/accessor decoder，校验形状/计数/normalized rotation，完整 defaults 和 nodeWorld×instanceLocal×primitiveLocal；不额外画承载节点，不生成每 placement Node。自定义 instance attributes、unsupported required extension、skin/morph、非法层级/动画明确拒绝。Camera/Light 仅保存定义，不接管应用环境。

### 内容、任务与版本

`ReusableGeometryProducts` 消费一次 producer iterator，将完整身份/descriptor 和独占页面存入现有有界 artifact store。descriptor 先可用，activation 优先，readPage 等待对应 artifact，而非等待全模型完成才看见第一版；每 consumer 获得独立 iterator/revision lease/ArrayBuffer，某个 reader abort/release 不取消其他 reader。prepared/offline provider 可用同一合同，未恢复旧 binary ABI。

Producer settlement 后显式完成 worker artifact cleanup/ack 并终止 Worker；模型定义、已存 Product 与 authored image source 不随 session 退休。最后 content 引用才取消共享 pending task，并在全部 IO/任务结束后清理 store。Worker Dispose 可打断信用等待，等待原 command/cook closure 后再清理文件，避免后台 write-after-dispose。cleanup failure 通过 released/settled 报告，不用 no-op release 掩盖生命周期。

图片 SharedRead 的每 waiter 取消独立，返回独占字节，失败后重试；image source 由独立 lifetime 管理。embedded source 校验固定 strong validator，外部图片以首次 SHA256 固定该内容版本，改变后拒绝返回新字节。无 strong validator 的 URL 在有界预算内固定为 Blob，否则拒绝；URL 字符串不是内容身份。Worker 开 cook 前再核对 expected validator；request init 的可序列化字段传给真实 source，不传 AbortSignal/fetch function。

Geometry variant 以固定 content/source/recipe owner 内的真实 baked alpha/two-sided、normal UV 和 UV error weights 作为 key；position/Scene/cheap material numbers 不进入 key。数值变化重用同一任务，改变 compatibility 则实际启动一个固定输入的新 cook，不是名字不同的 placeholder；创建新变体不撤销旧的可读 Product。没有全局 URL cache、全局 AssetRegistry 或跨 Renderer 设备调度。

### 退休与保留

删除无调用者的 buildSceneBundle 及其闭包：SceneBundle、绑定 live joints 的 Skin、旧 AnimationCurve，以及无 consumer 的 gltfLights helper；不是删除仍用的纹理 dedup 或 GltfLoader/packed 工具。旧 AnimationChannel/Clip 构造/target/apply/optimize API 直接替换，不加 alias。root 不再导出尚不支持的 Skin/SkinnedMesh；SkinnedMesh 内部 marker 仍由现有明确拒绝测试使用，不借此宣称生产蒙皮。

继续保留 GpuSceneAdapter、当前 package/Product/native/WASM、geometry/texture/worker 工具及所有来源/许可。Renderer、ordinary canonicalizer 和 adapter 遇到 ModelInstance **明确拒绝**，不把 compact 模型当空 Scene 或偷偷展开普通 Mesh；root 不提前导出 loadModel/ModelAsset/ModelInstance。统一 source 发布、GPU active-slot、内容驻留跨 Scene 去重、ModelInstance 实际像素、InstanceSet 仍归 U3，不在本单元恢复双 production owner。

### 成本与容量

- U2 不增加 GPU buffer/record、shader sample/ALU/atomic/barrier、dispatch 或 submit；真实 GPU publication 尚未开始。
- 默认 ModelInstance 是一个 U1 Node root，加空 sparse maps/player；默认不按 authored node 数分配 transform/Node 表。首次 part handle/编辑/动画才增加对应状态。动画双 candidate/committed pose 按实际通道分配并复用数值数组；不把它称为 GPU skinning 或批量森林 hot path。
- definition 默认元数据字节预算32MiB，包含 JSON、节点、扩展 placement、primitive bindings 和动画输入/自有输出的有界规划；JS object/map 开销另计，不能把 typed-byte 预算冒称精确 heap 上限。Product descriptor 每 variant 默认32MiB，变体最多8个，所有 variant 共用同一个总量受限 store。
- 浏览器默认 OPFS store 上限2GiB，无 OPFS 时显式有界 memory store 默认32MiB，可注入 store/配置预算；不静默创建无限 decoded cache。当前持久 artifact 是原256KiB page 加144B checksum envelope，**没有新增压缩算法**。为了在 Worker 退休后独立重读，后台将该任务页面逐页物化/校验至 store，可能增加 IO/磁盘量；不宣称这是最终 demand-only 流送策略。真实工作集超预算明确失败，不能漏页冒充完成。
- store read 同时最多4个、待排队128个；单 producer 逐页写，保留原 WebCook output credits/Window/WASM预算。所有权隔离有必要 checksum/字节复制，不宣称零复制。external image 同时最多8个共享任务，每个响应按源预算流式限量；image prefetch 最大8MiB。Blob/session source 默认64MiB snapshot 上界，强 validator 大源继续 range。
- 本机浏览器小 fixture 的 OPFS content peak 为262,288B（1页+envelope），最后 currentBytes/ownerCount 为0；这不是大模型内存/FPS或2GiB吞吐资格。

### Review 与实际验证

集中复核修正：同一 authored node 多 placement 在旧 mapper Map 中覆盖的问题、worker settle 与图片 lifetime 耦合、最后引用取消时的 credit-wait/cleanup 顺序、page/descriptor 独占交付、已释放 handle 的组件继续写入、cloned model 播放状态、零缩放与 TRS 同步中间溢出、失效的 source validator 和固定 metadata/IO/variant 容量。没有修改渲染算法、GPU ABI 或生成 WASM。

实际运行结果：

- engine production build（tsc noEmit、Vite、d.ts）、新鲜 build:test 和 verifyTestBuild 通过。
- 12个 focused unit/contract/oracle 文件，共95 tests，通过且无 skip/cancel；含13项 model-content 场景、U1 foundation、旧普通 Scene/Product 接线、Camera history、public contract、range/catalog/client/mapper 和真实 portable/pthread ABI7 artifact/source receipt。
- `model-content-browser` 实际 Chrome Dedicated Worker/WASM + OPFS 通过：2 Worker 创建/2终止，独立 page transfer/reread、cook 后图片、compact instance、最后引用取消及存储归零。它复用既有 oracle host，只验证 CPU/source，不冒充 ModelInstance GPU/画面验收。
- examples 全库通过 typecheck 后仍因缺 `modules/xegtao-living-room/assets/cooked/scene.materials.json` 报 ENOENT；hello-cube、hello-hdr-gltf 独立 build 与 validation build 通过，仅既有 chunk/browser externalization 提示。不删例子、不跳资产伪装通过。
- 文档直接链接/verifies、静态 import/删除闭包、修改的 MJS syntax 和 git diff --check 已核对。诊断/原失败只存 ignored `.codex-temp/u2-*`，不提交输出或重建治理系统。

最初失败中，translation override 是整个 property 而非单 axis，fixture 原期望错当 y 仍跟动画；clone 的播放测试原先忘记 play；catalog hook 原 mock 未等待事件异步 pump。Node24.1 Blob Range 少末字节但宣称 inclusive Content-Range，测试宿主改为规范 Blob fetch，不放宽生产 range 校验；Node Worker 端口与 WASM 浏览器构建的初始化也按真实合同修正。一次 build:test 检测到同时修改源码而拒绝收据，随后稳定源码上重新构建通过。没有吞掉实现数值失败、放宽容差或恢复旧 API。

本单元没有运行全 test suite、全部 Renderer 重 GPU workload/性能 benchmark。没有改 GPU 算法，且 U2 的新内容尚无正式 Renderer consumer，所以集中真实 Worker/OPFS、数学和 source 生命周期检查；GPU实例寻址、主/阴影/query/SCGI 与 ModelInstance 像素、100k forest、设备恢复和多 View 按原依赖留 U3–U5。**U2 停在 U3 边界；不自动进入 GPU ownership 切换。**

## 13. U3 实施结果（2026-10-31）

基线 `a2de61e9`。普通 Mesh、compact ModelInstance、InstanceSet/external source、GLB Worker 内容和 offline Product 全部接到同一生产发布闭包；本单元没有实施 U4 的显式 View、同帧多视图或共享 history 策略。

### 唯一生产 ownership

- `ScenePublication` 只拥有一个 Scene 的成员、逻辑 placement/primitive identity 和独立 committed cursor。捕获发生在 await 前；多个 reader 不 consume 对方事件，history overrun 回到 owned snapshot。普通 Mesh 用 immutable Geometry 内容，ModelInstance 保留 authored primitive ID，外部 producer 直接提供 typed records，不生成代理节点树。
- `GpuModelResidency` 在一个 Renderer/device epoch 内按真实 content identity/烘焙兼容变体共享 admission、页和 streaming，独立 lease 有各自的 raster/query fence。最后 reader 才取消 producer，替换旧版等待全部 reader 确认新 revision；失败 fence 隔离旧资源/CPU 内容到 epoch teardown。不同 Scene 只共享内容，不共享成员或物理实例身份。
- `GpuRenderWorld.stagePublication` 唯一接收正式 Product source；`GpuScene.reconcile/patch` 在同一命令中提交结构、字段、material/coverage 及物理 lineage。删除 `GpuSceneAdapter`、`GpuSceneResidencyManifest`、RenderWorld package-stage/sourceKind/ordinary adapter owner，以及 Renderer 的 upload/resync/command-patch、one-shot prepared token 和 GPU checkpoint recovery 路径。测试中的 packed 数值转换只留在 `tests/helpers/packed-scene-fixture.mjs`，不进入 runtime。
- 用户以 `scene.add/remove`、`renderer.prepare(scene)` 和 `renderer.render` 使用同一条链。`render` 自动开始冷准备；`scenePreparation` 区分 pending/ready/error。已有已提交版本在新内容准备失败时保留；source/Scene 撤回阻止晚到候选复活，release 与正在编码的 publication 串行，而不是重叠 GPU allocator mutation。
- `loadModel` 是 CPU 内容入口；`loadProductModel` 接完整 offline 字典，校验 replacement 不改变 immutable placement/geometry/material dictionary。Renderer 不再接收长期由 Loader 持有的 GPU runtime/streaming；示例与 validation 已迁到内容实例。CPU-only Geometry 弱缓存共享同一 immutable 内容，不跨 Renderer 共享可变 GPU publication。

### 地址、事务与恢复复核

- active ordinal → physical slot → lifetime generation 同时贯穿主/阴影 hierarchy、LOD anchor、meshlet work、帧变换/Surface、VSM 和 query/SCGI；query snapshot 显式传 world handle，捕获完整该世界成员，不用相机可见集或全设备成员。
- 中间区域撤回通过尾部幸存行填洞，幸存 physical slot/lineage 不搬迁；active-list 只上传变更 span，容量不足增长，低于四分之一时收缩。旧 GPU buffer 只在成功 fence 后销毁；失败 epoch 不假装回滚已提交工作。
- 内部 `observeSubmission` 在可抛异常的公共通知前结算。结构/字段 abort 不推进 cursor 或 previous transform；重试保留同一逻辑帧基线。新 lifetime 首样本 motion invalid，成功移动后在后续成功样本收尾一次，稳定帧不持续上传旧速度。
- 真实 GPU 复核发现并修复 VSM cached graph 捕获旧 activeSlots buffer 的断链，改为正式 ResourceId late binding；Native material graph key 加真实 owner identity，避免不同 owner 的 revision=1 撞键。修复独立 reader retirement 与最后 lease 的竞态、capture 抛错后 pending 卡死、旧 epoch 异步 SCGI 回调污染新 epoch 的风险；晚到provider源在teardown后直接释放、不重新创建GPU owner，metadata容量配置在GPU分配前拒绝非有限/非法值。
- 设备恢复保持 Renderer facade 和 wake signal，重建 GPU owner、history 与 device epoch，按当前 CPU 成员重新 prepare；普通内容不重复生成独立 Scene 内容。外部注入设备必须显式提供新的 device 与其 adapter；测试遵守 Chromium adapter 单次创建设备约束，重新获取 adapter。没有新旧 GPU owner bridge。

### 成本与容量

这是 Local integration，直接复用现有 instance affine/motion、hierarchy/LOD、VSM、query/SCGI、GPUCommandContext/staging 与真实 ABI7 cooker；没有新增或简化渲染算法，没有 per-source frame submit 或本帧 GPU→CPU→GPU 工作选择。

- InstanceSet 持有约80B/capacity placement（matrix、flags、dense/slot/generation typed columns），另有 bounded ID journal 和8B/返回ID，无逐 placement Node。history 超限 snapshot，不无限保留慢 reader 事件。
- GPU instance 保持176B/physical slot +16B lineage，active-list 为4B/成员，allocator typed metadata 为13B/capacity slot。CPU record shadow 为176B +4B motion frame +8B physical slot/generation；物理/retiring/allocator/active-list 分别计账。
- 100条 authored transform 只上传100×112B动态记录。首次 admission/运动结束有一次必要的 motion 收尾，不伪称这些帧为稳定无更新帧。中间10,000条移除只修40,000B active-list洞、清零1,760,000B退休记录；列表增长/大比例收缩才全量换buffer。
- 冷结构候选仍按世界行数整理 CPU 字典与分类并做完整容量检查；不宣称端到端所有结构准备已达O(D)，也不据此声称大场景FPS/内存性能已正式合格。稳定字段帧不走冷结构候选；程序几何的canonical临时字节只留在cook activation，不由长期content closure保留。冷 publication 等待完整reader fence后结束，重复区域装卸不堆积无限 candidate/retired owner；各种 GPU 工作/LOD anchor/FrameInstance 存储仍受真实 device/owner上限约束。

### 集中验证

- fresh `build:test`、production build、validation build、examples全库typecheck通过；84项直接相关host/unit/contract全通过，无skip/cancel；examples 22项测试通过。focused覆盖source多reader、safe-integer ID、非尾增删/slot复用/grow、snapshot overrun、compact/external统一发布、motion收尾、shared cancellation、旧revision reader fence、abort/retry、提交后失败隔离与旧epoch异步回调。
- 串行真实GPU：`source-publication` 完整100,000 placement（10×10,000），另一Scene共享10,000成员且只admit一次；100次变换恰好11,200B增量；卸载中间10,000、四次重装卸、幸存identity、GPU记录回读及最后lease退休通过。该fixture使用自包含真实Product，不是森林画质/FPS资格。
- `source-lifecycle` 真实主视图/VSM、world-local query snapshot、publication/frame abort/retry、异步撤回/编码中release、同facade设备恢复、跨Scene一次共享admission通过；另用真实GLB Dedicated Worker→ModelAsset→compact ModelInstance→正式Renderer绘制与卸载，保留EXT_mesh_gpu_instancing的两个primitive，不展开Node。
- `native-surface-multi-product-production` 通过：实际Native HDR/winner/MASK、motion/Temporal、VSM、bank/metadata relocation及abort、原地设备恢复和资源退休。`scgi-query` 保留独立brute-force rays、多层alpha拒绝、closest/occlusion、membership/arena与abort语义；`scgi-production` 保留actual transport/field/Native、submitted故障、恢复、scene切换及query释放。`vsm-local-invalidation` 2,889项断言通过；fixture按当前fine/coarse两级存储与真实page世界宽度更新，不恢复退休的中间mip ABI。
- `hello-cube`、`hello-hdr-gltf`独立build通过。examples全库build仍因本机缺少 `examples/modules/xegtao-living-room/assets/cooked/scene.materials.json` 失败，没有跳过示例或提交伪造资产。
- 完整Dungeon `texture-renderer` 没有通过：在显式提供固定Spark evaluation kernels后，Web图像冷导入在ImageTextureCook的canonical item大小检查失败（要求有效payload且不超过4MiB），错误为 `Cooked image item exceeds the selected encoded/item capacity`。本单元没有缩小场景、跳纹理或放宽图像预算；此图像导入/接纳问题不冒称U3已修复。小型真实GLB/Worker/Renderer及完整offline示例build不被它替代，也不反过来宣称全Dungeon已合格。

初始失败和定位后重跑保存在ignored `.codex-temp/u3-*`。没有运行全test suite、全部重GPU workload、全Renderer画质/FPS或匹配条件P50/P95资格；本单元集中运行真实发布/身份/生命周期闭包，不重复无关算法矩阵。**U3当时结束于U4边界；后续U4只读第14节，U5未启动。**


## 14. U4 实施与集中复核（2026-11-01）

基线：`c29ffeb6`。本节记录实际源码，不将U5包收口或未来XR/depth-only投影视为已实现。

### 实际所有权与用户入口

- `renderer.createView({ scene, camera, target, viewport?, autoAspect?, renderScale?, temporal?, jitter?, fixedExposure? })` 返回独立View身份；`configure`原子校验后修改descriptor，`invalidateHistory`只作用该观察，`dispose`不销毁Scene/Camera/借入target。支持当前Perspective color canvas/context/单采样2D color texture。texture须是当前device的render attachment，支持rgba8unorm/bgra8unorm/rgba16float。
- `renderer.render(scene, camera, dt?)` 是同机制的默认便利观察；旧camera-first调用全部切换，不留overload alias。`render(view, dt?)`、`render([views], dt?)`为显式入口；空数组不提交、重复View拒绝。一次数组调用一个FrameCoordinator command/submit；不同调用仍是不同逻辑帧。
- `ViewRenderState`私有持有有效Camera快照、TemporalFabric/Seed、FSR3、GPU曝光、SSSR、depth/HZB与本观察的Surface/lighting scratch。Camera authored aspect/projection/world不因auto-aspect/jitter改写。每View独立成功sample序号、motion baseline、cut和target/extent失效；跳过发生motion/settle的世界样本则只reset该View。单纯其他View提交不构造假的previous。
- Native/Seed/FSR3/曝光/local-light共享相同program/layout，SSSR按device共享固定program；AO/Bloom/Present等按encoder顺序共享真实scratch与显式上传，不是克隆整个Renderer。SCGI相同物理layout可分享program，screen bookkeeping/history不分享。图cache包含实际View state身份和Native publication身份；替换owner不能拿旧同号revision冒充相同资源。
- `WorldRenderState`持有Scene级VSM atlas/depth/generation、physical environment、SCGI cache/query/estimator。同Scene fields/native publication和内容页发布一次；每View自己的visibility/main LOD/HZB/屏幕field/gather。shadow work按相同物理key复用，不随View来回重建。SCGI一个world sample/command，第一稳定View负责bounded世界cache/transport更新，其余观察复用同一个candidate world，各自完整anchors/field lookup/gather；没有每View复制world cache或query AS。
- VSM family按View身份稳定排序，以摄像机包围中心及far需求生成共同clip window；receiver需求/priority在同帧累积而非被第二View清空，保留原页预算、完整粗级、缺页与overflow。仍受既有clipmap窗口/精度/坐标域约束，不声称能同时覆盖任意分散的全球摄像机。physical IBL以family首观察的稳定探针位置更新一次，屏幕sky/aerial使用各自相机；不新增多探针算法。VT反馈以整个实际消费者family为key，共用wanted/used队列，在最后实际VT消费者后finalize，不互相取消页任务。

### 事务与生命周期

编码前捕获所有View相机、Scene/source revision和输入描述；readiness/profile/capacity先入场。异步边界验证整组输入，变化时abort整帧并重试，不混入后一观察的新truth。所有View的history与world sample仅在真实submit后推进；提交后observer/fence失败poison该epoch，不假装rollback。

默认便利View切换使用未提交candidate，成功提交后才撤回旧观察；失败的empty replacement不提前销毁旧history。dispose/resize/target change只退休受影响资源；depth/HZB/viewport staging及View内附件跟最后成功fence退休，失败fence隔离到epoch teardown。viewport只在子区域输出需要一个该区域color staging和一次Present copy pass，全target直接输出。borrowed texture/canvas不会由View销毁。

Scene.onDisposed让所有引用该Scene的Renderer撤回publication并dispose其View，不销毁共享资产；releaseScene复用正在进行的同一退休Promise，新publication仍有独立退休。设备恢复保留Renderer facade、View descriptor和通知signal，销毁旧epoch资源后重建；canvas重新configure。旧device的借入texture不能自动重建，必须`view.configure({ target: replacementTexture })`，未替换时报明确错误，不悄悄创建用户资源。实际引用的Scene按U3内容链恢复，不恢复旧upload/resync/checkpoint owner。

### Cost Card 与边界

新增成本按实际View数V、每View像素P和world数W计：Camera current/previous+View uniform为固定小额；depth为4P，双槽half-size RG16 HZB约8P/3；Seed/FSR3/SSSR按既有profile实际allocations与fence-retired accounting增长。View独立曝光保留2×32B state，meter histogram仍是原按需transient。lighting scratch按每View与最多3个in-flight真实fence保留，不错误地把“三帧”当“三个View”。VSM/physical/SCGI world缓存按W而非V增长，SCGI screen/gather按V增长。

main visibility/LOD/frame geometry按实际View需求生成，world content admission/slots不复制；shared shadow的物理key相同则复用。顺序scratch依赖encoder有序uploads/copies，而非在编码所有View后才queue.writeBuffer最后一次值。子viewport额外一个区域color附件+一次region copy draw；无viewport不付这项开销。没有新增效果submit或GPU→CPU→GPU当前帧控制。本轮证明正确作用域、完整输出与生命周期，不宣称多View零成本、净性能提升或任意VRAM可承载任意V/W。

### 集中验证记录

- 最终fresh `build:test`、engine production build、validation build、examples全库typecheck通过；106项直接相关host/unit/contract全部通过，无skip/cancel；examples 22项测试通过。包含SCGI双View共用candidate-world、独立screen角色、abort/fence保留；View descriptor原子修改；同帧submit与全部history提交/中止；真实相机mirror、FSR/SSSR/曝光数值、FrameGraph与共享几何生命周期。
- 串行真实GPU `multi-view`通过：同Camera不同尺寸/曝光、GPU曝光buffer真实读回；双View输出与独立单View参考逐字节一致，调用顺序交换不改变各自输出；一个数组调用一个frame submit。覆盖跳帧motion baseline、cut隔离、四轮resize旧depth/HZB按fence销毁、分区viewport共用借入target、两个OffscreenCanvas、不同Scene世界owner、Scene.dispose自动解绑/await退休、target格式切换、显式曝光修改、SCGI世界单sample/独立gather、SSSR、整帧abort/retry、同facade设备恢复及借入target在View.dispose后可再次真实绘制。
- 真实 `source-lifecycle`、`native-surface-multi-product-production`通过；保留主/VSM、world query、GLB Worker、late withdrawal、发布/帧abort、motion、MASK/HDR误差、current-HZB disocclusion和设备恢复/退休断言。这些GPU运行均使用各自当时的新鲜build:test；最后补充的CPU诊断Scene选择与SCGI per-View address epoch修复由106项host和再一轮multi-view真实GPU覆盖，不伪称所有历史记录具有同一source hash。`scgi-production`实际transport/field/Native、submitted故障、恢复、Scene switch/query lease通过；其后修改集中在View格式/固定曝光/Scene释放和退休闭包，未重新跑整套SCGI算法矩阵。
- `hello-cube`、`hello-hdr-gltf`独立build通过。examples全库build仍因本机缺少 `examples/modules/xegtao-living-room/assets/cooked/scene.materials.json` 失败，没有跳过示例、补假资产或称全库build通过。Vite大chunk与codec Node模块externalization为实际构建warning，不是隐去的失败。
- review修复了View替换后同号图cache误复用、释放后重建Scene的旧pipeline-readiness、Camera-keyed GPU状态、子viewport动态uniform、延迟visibility retirement、Scene.dispose解绑、诊断world选择、SCGI per-View address epoch，以及target格式变化的入场准备。测试seam改为实际新owner；没有恢复GPUCameraStateManager、GPUViewKey或camera-first调用兼容层，也没有放宽数值容差。

验证命令、原失败和定位后重跑保存在ignored `.codex-temp/u4-*`。未运行全test suite、全部effect矩阵、完整Dungeon冷图像导入或全Renderer画质/FPS/P50/P95资格；U3记录的canonical image item容量问题不冒称解决。U5继续承担真实dist消费者/包subpath与最终全库集成。**U4单元关闭，停在U5边界。**

## 15. U5 实施、复核与集中验证（2026-11-01）

基线 `49e7b865`，启动时工作区干净。只收口用户入口、分发和直接消费者，不扩展渲染算法或进入后续功能开发。

### 对外边界与消费者

- 一个 `eengine` 包，root / assets / integration / devtools 四入口。源码 package exports 是唯一入口列表，Vite 多入口与 dist package exports 从它推导；同一次 Rollup 构建共享内部 chunks，声明由当前源码产生，不分别打包第二份 class/cache。root 显式导出项由263减至84（含type），保留普通对象、模型/InstanceSet、Renderer/View、常用材质与设置。高级 Product/authoring/Worker 配置移到assets，RenderSource typed合同与flags移到integration，诊断/capture/DOM面板移到devtools。GPU patch/slot/table、worker transport 等不从root导出；没有 advanced 通配入口。
- ModelNodeHandle只作为root类型可命名，实例从ModelInstance.getNode获得，不公开独立构造owner。Renderer.graphics和可变devtools store从SDK声明隐藏，仓内观察/数值工具仍可显式使用源码内部seam；应用走devtoolsPort。修复stripInternal曾删除公开parent类型仍引用的ModelNodeParent、以及内部event漏标导致d.ts引用不存在类型的问题。严格下游skipLibCheck=false实际编译，不把源码typecheck当声明验证。
- 删除无独立消费者的load_gltf_web_product转发函数；load_gltf直接开CPU WebCookRuntimeAsset，保留有用途的高级导入而非恢复upload/resync。仓内examples/validation已同步入口。Hello Cube没有手工cooker，增加普通Mesh移动/共享geometry添加和移除；Hello HDR从手工offline Product/材质字典切为loadModel→instantiate→add→prepare，保留真实纹理、HDR和资源生命周期。
- 新森林页面由用户选择静态GLB，10区×10,000个placements，不创建placement Nodes。共享确定性affine生成器同时供source-publication真实GPU使用；100条移动、中间区卸载/重载均走正式API。不是随机大数据资产或共享应用框架；纹理kernel许可/容量错误明确失败，不减实例数。
- dist包含当前第三方notices、licenses和receipts；原始upstream署名不改写。Spark kernel只由测试调用者显式提供并核对pin/hash/scope，不进入库，也不把local-evaluation复制成公开示例资产。dist仍private；根LICENSE未确定，不宣称可直接npm公开发布。

### 实际发现并修复

1. built consumer在enableVsm=false且已发布世界结构替换时触发未创建的VSM atlas owner；现在只在实际owner存在时退休，不造dummy owner、不启用不需要的VSM。
2. 真实浏览器OPFS的page release与整库dispose并发removeEntry产生InvalidModificationError。每key合并pending retirement，dispose等待已有删除；不同默认Worker spill store使用独立随机namespace，避免两个session对相同content页交叉删除。namespace不参与Product/recipe identity。并发host测试强化为同文件删除重入直接失败，真实portable/pool/pthread重跑覆盖。
3. 表示测试迁移到当前observeSubmission先于公共notification、device-loss直接退休dead-epoch资源、SCGI workingSets/arenas，以及NativeSurface由ViewRenderState持有。保留fence/abort/poison/numeric断言，不为旧mock恢复runtime兼容。
4. 完整源码/引用review补齐来源function-map已退休GeometryAbiV3路径→实际GeometryAbiV4；meshlet源码证据连同它实际插入的hierarchy_lod owner检查。compact meshlet断言由已退休48B改成当前44B；保留所有range/triangle boundary断言。显式提供固定upstream checkout后source hash、Slang独立编译及meshlet reference均实跑。

### Cost Card / 结果边界

本单元不改变GPU布局、shader算法、dispatch或每帧submit。四entry只增加静态入口/共享chunks与来源文件，不复制device cache；声明裁剪不产生runtime开销。OPFS retirement map只保留正在删除的页，最后完成即删除；namespace每store一条字符串。森林fixture为64B/placement矩阵，GPU/CPU驻留成本沿用U3，100k并非FPS保证。下游浏览器真实验证class identity和同一renderer admission链，不以文件名相同冒称cache共享。

### 实际验证与未通过项

- 新鲜engine typecheck、production build、build:test通过；正式`test:distribution`通过。独立目录复制已构建dist为node_modules/eengine，无源码alias、无引擎asset plugin；严格编译所有四入口声明，Vite下游打包后Chrome实际跑portable-single/pool/isolated-pthreads、main-thread动态WASM、真实GLB及PNG导入/codec Worker/GPU BC上传和三帧Native绘制。无page error、失败请求、HTTP错误或GPU错误。静态分发测试另核对portable/pthread/codec/AVIF原始字节hash与所有URL闭包；notices随安装包验证。测试使用显式pinned local-evaluation kernel，不能据此授予分发权。
- tools全测试18/18、examples全测试23/23、validation全测试14/14通过；examples全库typecheck、validation build、hello-cube与hello-hdr-gltf独立build通过。真实Hello浏览器画面检查两例均运行，HDR等待全部content加载和view-settled后检查，不拿最初残缺细化画面当完整结果；无console/page/request错误。Cube普通Mesh修改与跨世界/实例生命周期由GPU source测试共同覆盖。
- 串行真实GPU source-publication、multi-view、source-lifecycle、native-surface-multi-product-production通过，包含100k/跨Scene admission共享、100条精确动态上传、非尾10k卸载和反复装卸、View独立像素/history/一次submit、GLB Worker、事务abort/late withdrawal/设备恢复、MASK/HDR/motion和退休。最后SDK声明隐藏仅有JSDoc/type export变化，无GPU算法变化；正式dist和新鲜build:test后的33项直接host、source-lifecycle及multi-view再次通过，不伪称所有历史报告同hash。
- 全库正式`npm --prefix engine test`实际运行并失败；其中两个同步挂起文件需外部终止才返回，原始记录保留。随后全部173个测试文件在engine cwd逐文件外部60s上限执行，未跳过任何文件；最终显式UPSTREAM_GEOMETRY_SOURCE_DIR配置后157文件通过、14文件完成失败、2文件超时。完成文件共899测试，842通过、57失败、0skip/cancel；不把超时文件未完成测试编造进总数。两个超时为geometry-product-admission和web-cook-activation-reserve。失败主要为旧compact/query fixture、ABI旧mock、VT假graphics缺当前devtools runtime、shader文本表示断言；没有恢复旧ABI或放宽数值阈值。来源工具默认不猜开发者机器路径，显式配置后的完整source/Slang/reference通过。
- 独立从U4 HEAD archive编译并跑同样173文件基线：143文件通过、28完成失败、同2超时；当前无新增失败名称。该基线未重建其本机native生成物，有一部分额外失败只是archive缺本地输出，不能把它们宣称为本轮修复；只将真实迁移的fence/SCGI/entry/SoA4/source-map检查列为修复。本轮仍不是全绿test suite，不隐去剩余57项。
- examples全库build实际仍失败：缺少`examples/modules/xegtao-living-room/assets/cooked/scene.materials.json`。没有排除页面、造假资产或称全库build通过。Vite大chunk、codec Node模块externalization为实际warning。未运行全部effects/完整Dungeon冷图像导入、正式全Renderer画质/FPS/P50/P95资格；此前canonical大image item容量问题不冒称解决，完整Texture能力仍读其执行计划。

日志、失败和重跑保存在ignored `.codex-temp/u5-*`，下游安装产物在`.local/distribution/`。U5实施与本任务分发闭包完成；全库残余测试/资产和发布license资格如实保留，不自动启动另一轮算法或资产重构。

## 16. U5 后续残余测试修复与复核（2026-11-01）

基线 `4cb7ecce`，启动时工作区干净。本批独立处理第15节记录的57项失败和两个超时文件，只修改16份现有测试及本实施记录；不修改生产实现、恢复旧ABI或新增兼容层。第15节是当时的真实结果，不追改为此前已经通过。

### 分类与保留语义

- Geometry 正例仍声明旧interleaved encoding、可选channel offset和旧profile，当前decoder在真正进入admission/Worker分支前即正确拒绝。按 `GeometryAbiV4` / generated layout修为44B meshlet、u8 counts、SoA F32 encoding2、缺省channel255、normal offset12、schema3/query3。WASM mock对齐实际ABI7，不降低生产版本检查。负例明确同时拒绝U16 encoding0和interleaved encoding1。
- 数值fixture的旧interleaved坐标、UV和48B meshlet bounds写址不再对应实际字段。改为组件stream和44B bounds地址；保留原顶点预期、空间影响bounds并集、nonfinite position/UV、hierarchy count/cycle、预算溢出、generation、旧revision退休、abort/retry和失败fence隔离断言，不放宽容差或缩小场景。
- VT假graphics缺正式instrumentation owner，假command缺当前submission observer协议。测试接入真实 `RendererInstrumentation` 并正确销毁；fake按生产合同先通知internal observer并传递fence，再通知公共finished/aborted。保留公平性、NPOT父页闭包、失败编码归还slot和在途IO取消/存活语义，不为mock增加production fallback。
- shader文本断言仍要求退休的shadow投影表达式、main内联winner guard和旧corner cache变量。按实际FrameInstanceTransforms、`native_recover_winner`和broadcast cache迁移检查；保留main/shadow相同coverage、generation/bin guard、derivative/alpha顺序、guard先于geometry完成、cache barrier先于inactive lane退出及A至K诊断分支，不用单纯存在输出替代语义。

### 两个超时的根因与防回归

`geometry-product-admission`的无效正例在启动page read前拒绝，而测试无限等待read-start；`web-cook-activation-reserve`在相同原因下无限轮询RevisionOffered。修正fixture后原14项和6项测试全部正常结束。两处等待同时观察producer终态，拒绝会直接传播，过早完成且缺必需事件会显式失败；新增一项无效descriptor拒绝回归，防止错误再次被等待逻辑藏成超时。未给生产流程加超时fallback。

### 最终验证与review

- 显式配置 `UPSTREAM_GEOMETRY_SOURCE_DIR` 指向已固定的upstream checkout后，正式 `npm --prefix engine test` 通过，包含production build、fresh build:test和正常Node全库runner：**920测试，920通过，0失败、0超时、0skip/cancel/todo**。不是逐文件替代运行；总数为原899项、此前挂起文件的20项及新增1项回归。最终review补强barrier存在检查及producer拒绝传播后再次运行，结果相同。
- `node --test "tools/tests/*.test.mjs"` 18/18、`npm --prefix examples test` 23/23、`npm --prefix validation test` 14/14通过，均无skip/cancel；合计975项Node测试通过。
- 串行真实GPU `native-surface-multi-product-production` 和 `source-lifecycle`通过，scoped/uncaptured GPU错误均为空。覆盖实际Native HDR/MASK、主/阴影、query、motion、结构发布/帧abort与retry、late withdrawal、共享admission和同facade设备恢复/退休。首次Native harness随机分到Chrome禁止的1723端口，导航报ERR_UNSAFE_PORT，尚未进入oracle；保留失败日志后重新启动获得可用端口，未更改或放宽harness/断言。
- 逐份对照实际ABI、shader及submission owner复核最终diff；没有删除测试、改数值预期或生产算法。`git diff --check`通过。构建和诊断记录保存在ignored `.codex-temp/test-repair-*`。

本批仅修测试，没有重新运行dist分发、examples全库build、全部GPU/effect矩阵或正式性能/画质资格；它们不由Node全绿代替。第15节的缺失living-room cooked资产、完整Dungeon图像容量和发布license事项未在本批处理，不冒称已解决。

## 17. Zorah 运行时流式流程修复（2026-11-06）

按用户本轮授权修复 [设计第20节](../design/eengine-user-world-runtime-boundaries-2026-10.md#20-zorah-视角工作集与非阻塞发布2026-11-06) 的现有加载流程；保留原发布包，不重新 cook。`examples/integrated/zorah-virtual-geometry/streaming.ts` 改为完整可见集→附近预取→近期保留，250 ms 重算，每批重新取最新需求；取消已过时的前沿，不再迭代全场景旧 Set。同 cell 最多 32 块批量读取/挂接，前沿描述提示 32 MiB。`loadAssetRelease.ts` 增加已认证目录的有界 LRU，以及离散块批量激活/逐块退休；继续使用既有 readMany、rollback、共享模型引用计数和 stable IDs。

`RendererCore.ts` 在已有 GPU world 时允许其在候选准备期间继续绘制；候选提交前仍检查 Scene/device/source epoch，取消未提交帧编码，再同步 reconcile/submit；退休栅栏继续串行约束候选数量。`ScenePublication.ts` 对未改变的 capture 不再二次遍历，按唯一 Product 填 profile，结构列构建协作让出主线程。`GpuRenderWorld.ts` 在实际提交时采样 motion frame。结构发布仍构建完整 CPU 列，并复用原稀疏 GPU reconcile；没有宣称实现完整增量 CPU 列或将全部解析移入 Worker。

示例使用原 ExampleControls、全窗 canvas、SSE 2 px、DPR 1/输出 100%；几何上限 4 GiB、GPU 元数据单代 512 MiB、CPU 源描述/共享描述/Query 上限 4/1/2 GiB。高级效果继续关闭。面板区分同步 render 调用、异步批次耗时、当前工作集与非需求目录，几何账本报告实际元数据峰值容量。未显式设置元数据容量的调用方保持原 256 MiB 全局预留上限。

来源：Local 工程集成，复用原 AssetRelease 范围合并与认证、InstanceSet、ScenePublication、GPU world 稀疏 reconcile 和 fence；不新增第三方算法或提升旧算法 adoption。已迁移异步 build 的直接 contract consumer，并补充延迟提交 motion、准备期间旧世界 motion settling 不消费新 membership，以及批次逐块撤回/重新激活断言。

验证边界：按用户持续要求不运行测试、不打开模型、不做 browser/GPU/FPS 压测。仅进行示例入口的 TypeScript 静态检查和差异复核；新旧 contract 均未在本轮执行，不能把此前结果当作本轮 GPU 生命周期或性能通过。待后续用户实际运行验证启动、转向、卸载/重载及异常场景；无实测帧率改善结论。

### 17.1 本轮真实验证与未达标结果（2026-11-06）

用户随后明确授权运行测试及近景性能/加载/画面检查。新鲜 build:test 后六个直接 contract 文件 61/61、profile 5/5、cell 选择/逐块退休 1/1、示例工作集 3/3，共70项通过。旧Native unknown --domain-bytes、旧Query夹具失败及GPU初始world缺失的原始日志保留在 `.local/zorah-streaming-validation-20261106/`；改用原cook冻结Native、修复夹具的当前Query/页长度语义后重跑，不放宽校验。初始Product失败可能落到空candidate路径的问题已在Renderer空发布分支补充 whenContentReady，确保传播错误。

硬件GPU source-publication通过100k/100变换/10k卸载与共享producer；source-lifecycle通过abort/retry/late withdrawal/query/recovery/GLB Worker，新增native barrier期间连续两帧且不提前暴露新实例的检查通过。测试浏览器退出后Zorah source/model/GPU几何账本归零。

真实完整Zorah：Chrome156无头硬件GPU、1920×1080/DPR1/SSE2/基础光照，两轮首提交约1.54/0.87秒，不代表几何完整；未清OS缓存，第二轮不算物理冷盘。第二轮约292.69秒细化收敛，工作集3399块/2354模型/16161实例，累计Range返回4,614,632,319B；稳定30秒463提交=15.42FPS，帧间隔P50/P95=64.87/67.44ms。转到另一侧再回近景约15.71秒仅10提交，性能未达标，不能宣称流畅。CPU采样最大有名JS self热点captureFields；结构列仍完整重建，不应通过加预算掩盖。近景浮雕可见但黑线/高频锯齿尚无参考对照定位，画质未资格化。完整报告、截图、CPU profile、原失败与重跑见该目录report.md。未启动另一轮性能架构或自动后台测试。
