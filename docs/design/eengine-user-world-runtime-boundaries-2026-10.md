---
id: eengine-user-world-runtime-boundaries-2026-10
state: current
verifies:
  files:
    - engine/src/scene
    - engine/src/camera
    - engine/src/geometry
    - engine/src/animation
    - engine/src/loaders
    - engine/src/assets/geometry-product
    - engine/src/assets/SourceGeometry.ts
    - engine/src/assets/ModelAsset.ts
    - engine/src/assets/ModelDefinition.ts
    - engine/src/scene/ModelInstance.ts
    - engine/src/assets/web-cook
    - engine/src/gpu/GpuScene.ts
    - engine/src/gpu/GpuRenderWorld.ts
    - engine/src/render/View.ts
    - engine/src/render/ViewRenderState.ts
    - engine/src/render/WorldRenderState.ts
    - engine/src/render/ViewManager.ts
    - engine/src/render/ViewContext.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/index.ts
    - engine/vite.config.ts
---

# EEngine 用户世界、可复用内容与运行时边界设计

2026-11-07 范围更新：Geometry 按 asset/frontier 准备、持久 GPU 驻留、增量列发布、View 几何执行与全部直接消费者的未来目标统一由[虚拟几何新设计](eengine-virtual-geometry-reconstruction-2026-11.md)及[执行计划](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md)定义。新设计尚未实施，上一版 Geometry 的真实实施/实测保留为历史。本文 Scene/Model/Instance/View 的外部语义与其他模块职责继续有效，不因重构 VG 重新定义用户世界。

## 1. 状态与范围

日期：2026-10-31。源码基线：`7c9d552ae166be97e7f2ee37b134fed92621ce4c`。

本文吸收用户提供的《EEngine 用户世界模型与运行时边界设计母稿》，将讨论倾向收敛为可施工的目标。**这是目标设计，不是当前完整 API 文档；U1–U3 已实施，U4 的真实切换和验证只读配套执行计划；其余目标不能据本文视为已接通。**施工顺序、实际结果和未完成项只维护在[配套执行计划](../implementation/eengine-user-world-runtime-boundaries-execution-2026-10.md)。不另建母稿副本、Decision Gate 工作流或状态台账。

最初交付设计和执行文档，随后 U1、U2 分别获授权实施，不因写出目标接口就自动执行全部源码重构。本文确定用户世界/内容/实例/发布/View 的目标边界，不替换 [Native Shading 母稿](../architecture/native-shading.md)的算法与执行不变量。

核心定位：**可嵌入的 GPU-driven 渲染基础设施；Scene Graph 是方便的前端，批量数据和外部 ECS 是并列前端。**

### 1.1 必须兑现

- 普通 `Mesh(geometry, material)` 和层级操作自然可用，公开 Geometry 不要求用户构建 meshlet。
- 一个模型被多个 ModelInstance、InstanceSet、Scene 和设备使用；加载任务、内容版本、放置与 GPU 驻留分离。
- 一种树加载一次、十万次放置、只改一百条、卸载任意区域；不创建十万个 Node，不重合并整场景数组。
- 增删与几何/材质替换有准备、发布、失败隔离、退休合同，不再要求用户 `resyncScene()`。
- 一个 Render World 接受对象、紧凑模型、批量和外部数据；稳定 ID 不暴露 GPU slot。
- 显式 View 隔离观察、输出和历史；多 View 在一次逻辑帧中共享世界发布及提交 owner。
- 保留 DevTools、验证、Product、VG/VT 和来源记录；收紧内部 mutation 权限。

### 1.2 不做

不新增内置 ECS、Application/Engine host、万能插件、物理、网络、编辑器框架；不重写 Visibility、Surface、FrameGraph、FrameProgram、VSM、SCGI、SSSR、XeGTAO、FSR3、Atmosphere。允许调整这些模块的实例寻址、绑定、身份与生命周期，算法 profile 不变。

不把本次重构冒称为 world partition、大世界坐标精度、全实例 GPU 动画、透明排序、XR 或任意传感器输出已经完成。尤其 **CPU Skeleton 数据存在不等于生产蒙皮支持**。这些能力保留边界，不预建空框架。

## 2. 对用户母稿的采纳与调整

| 母稿方向 | 决定及原因 |
| --- | --- |
| Asset/Instance、任务/内容/驻留分离 | 采纳；补充 source lease 和设备缓存键，不能把一次性 provider 改名成 Asset |
| Scene 倾向 container + root | 本次选择 container + root，一次迁移直接消费者，不长期留两种 Scene |
| Camera 进入 Node3D | 采纳；同步拆开 authored projection 与 View jitter/aspect，不只改继承 |
| ModelInstance 默认 compact | 采纳；补子节点 handle、普通节点挂接和动画/override 规则，不建第二棵代理树 |
| 多前端汇合 | 采纳；沿现有 GpuRenderWorld 演进，不再造一份全量 CPU World |
| Mutation/Publication 与 Extraction 分阶段 | 合并为一个生产切换单元，避免新加载外观长期依赖旧整场 resync |
| View 一等边界 | 采纳；迁移真实历史和动态缓冲，不以新增 View 类冒充多视图闭合 |
| InstanceSet 放 integration | 调整：它是常用大场景能力，可从根导出；external producer 合同才放 integration |
| Geometry/Material compatibility key | 采纳职责，不建 KeyManager；只包含真实 cook 输入，不把所有参数/贴图内容都计入 |
| Animation/Skin 资产化 | 分 definition/state；本次支持静态和刚体节点动画，未支持 skin/morph 仍明确拒绝 |
| 八个 Gate、八个 Phase | 收敛为本文决定与五个实际工程单元，不增加审批层、空包或兼容层 |

“生命周期独立”不是没有引用关系。Scene 销毁撤回设备发布，Renderer 销毁释放其设备状态，但不能销毁应用或其他实例仍持有的内容。

## 3. 设计基线源码事实

以下是设计时基线事实，不是最新实现状态。U1/U2/U3的真实切换与验证只读[执行计划](../implementation/eengine-user-world-runtime-boundaries-execution-2026-10.md)第11–13节；实现时以当前符号和实际消费者为准。

| 当前 owner / 源码 | 已有能力与实际缺口 |
| --- | --- |
| [Node3D](../../engine/src/scene/Node3D.ts)、[Transform3D](../../engine/src/core/math/Transform3D.ts) | 父子/reparent/变换通知已有；children、parent、transform 可替换，原始数组写能绕通知 |
| [Scene](../../engine/src/scene/Scene.ts)、[SceneChangeSet](../../engine/src/scene/SceneChangeSet.ts) | Scene extends Node3D；多 reader revision/history 已有，不应扩为业务事件总线 |
| [Mesh](../../engine/src/scene/Mesh.ts)、[BoxGeometry](../../engine/src/geometry/BoxGeometry.ts) | Mesh 指向 MeshletGeometryBase；Box 先 meshlet 化，Scene canonicalizer 又读回源流 |
| [Geometry](../../engine/src/geometry/Geometry.ts)、[SourceGeometry](../../engine/src/assets/SourceGeometry.ts) | authoring attributes/indices 和 owned cooker 输入已有，应复用而非新建平行 Geometry |
| [Scene canonicalizer](../../engine/src/assets/geometry-product/SceneGeometryCanonicalizerV1.ts) | geometry/material pair domain；singleRevisionProvider 消费一次，不是共享内容仓库 |
| [GeometryAppearanceProfile](../../engine/src/assets/GeometryAppearanceProfile.ts) | normal UV、UV scale metric 确实影响 cook，不能承诺任意换材质零 cook |
| [load_gltf](../../engine/src/loaders/load_gltf.ts)、[WebCookRuntimeAsset](../../engine/src/assets/web-cook/WebCookRuntimeAsset.ts) | Product facade 返回 session/provider；不拥有 GPU 正确，但还不是可复用 ModelAsset |
| [GlbSceneCatalog](../../engine/src/loaders/gltf/streaming/GlbSceneCatalog.ts) | mesh/primitive 共享与放置已有；未展开 EXT_mesh_gpu_instancing，scene roots 选择需明确 |
| [AnimationChannel](../../engine/src/animation/AnimationChannel.ts)、[ModelDefinition](../../engine/src/assets/ModelDefinition.ts) | 基线 track/joints 绑定具体 Node；U2 已改 NodeId sampler，删除无 consumer 的 Skin/SceneBundle 旧表示；静态 Product 入口仍拒绝 skin/morph |
| [GpuScene](../../engine/src/gpu/GpuScene.ts) | bulk、patch、提交/中止、代际已有；append 只允许尾集合，release 不自动压缩全局高水位 |
| [GpuRenderWorld](../../engine/src/gpu/GpuRenderWorld.ts) | 每 Scene 一个 runtime/连续 range；ordinary 结构变化和新材质仍要求 resync |
| [RendererCore](../../engine/src/render/pipeline/RendererCore.ts)、[source merge](../../engine/src/assets/geometry-product/VirtualGeometrySceneSourceV1.ts) | MultiProduct 每次接纳重合并 parts，材质索引 catalog-global，不是任意资产集合合同 |
| 当时的 `FrameInstanceTransforms`、`HierarchicalWorkGenerator` | 变换工作去重但缓冲按容量；root 工作仍按 published instance count 启动。当前结构见[虚拟几何执行记录](../implementation/eengine-virtual-geometry-reconstruction-execution-2026-11.md) |
| [ViewManager](../../engine/src/render/ViewManager.ts)、[ViewContext](../../engine/src/render/ViewContext.ts) | 显式View身份、有效Camera/previous/HZB和target/曝光/FSR/反射状态独立；Scene级VSM/GI cache/query共享，实际验证见执行第14节 |
| [Query snapshot](../../engine/src/gpu/GeometryQueryInstanceSnapshot.ts) | 捕获全局高水位/身份；改实例域必须同步 query/SCGI，不能只改主视图 |
| [hello-cube](../../examples/modules/hello-cube/main.ts)、[index](../../engine/src/index.ts)、[build](../../engine/vite.config.ts) | hello-cube 仍手动 cooker/Product；导出收口要同步声明产物和下游 Worker/WASM |

## 4. 总体结构：分职责，不制造六层包装

```text
Node graph / compact ModelInstance / InstanceSet / optional external ECS
                              |
Scene = root + source membership + environment authority
                              | extract desired revisions
Render source delta/snapshot + shared content references
                              | prepare / stage / publish
现有 GpuRenderWorld 演进后的设备渲染投影
     +-- GpuScene / material publication
     +-- shared Product / VG / VT residency
     +-- scene query / world effect state
                              |
     +-- View A: camera / target / history --+
     +-- View B: camera / target / history --+--> FrameProgram / FrameGraph
                                                        |
                                                one frame submit
```

View 提供观察需求，不是 GPU 世界完成之后才创建的串行阶段。Renderer 是 composition/frame owner；资源仍由 GpuScene、Residency、各效果等真实 owner 管理。

Render World 只保留稳定映射、渲染关联、已提交 revision 和必要恢复数据。不复制 Scene 树、ECS component store 或逐实例 CPU 对象世界。truth、staging、设备表之间的必要投影须有明确消费者、预算和寿命。

## 5. Scene、Node、Camera

### 5.1 Scene container + root

目标为 `Scene { readonly root: Node3D }`，不继承 Node3D。`scene.add(...entries)` / `remove(...entries)` 是统一入口：Node 进 root，InstanceSet/ExternalRenderSource 进非节点 source membership。Node.add 只接 Node，不接任意 producer。

Scene 无 position/parent，不可 reparent；整体移动对象集合使用普通 Node。Node 只有一个 parent，不能同时在两棵树。共享模型使用多个实例；同一 bulk/external source 可被多个 Scene 引用，各有发布和 reader cursor。

`scene.root.children` 只枚举普通节点，不假装包含 compact authored nodes 或全部 bulk 记录。完整模型枚举走 definition/handle，批量枚举走 ID。Scene environment 是唯一环境权威；导入不抢 active camera，不暗改 sun/sky。

### 5.2 修改与变换

Node 提供稳定的 position、quaternion、scale 访问对象，不允许整体替换 backing arrays。Quaternion 四分量语义明确，不把原有 quaternion 同名改成 Euler。localTransform 受控修改，worldMatrix 只读，parent/children 不能直接赋值、push 或成环。

底层数学数组可继续存在，但公开可观察视图不能泄露可写 matrix/backing typed array 再声称 immutable。只读快照按需生成，不每帧全树深拷贝。add/remove/reparent 修改前完成校验；reparent 的 preserveWorldTransform 选项区分保留 local/world，跨 Scene 同时记录旧 remove 与新 add。

保留列主序、坐标系和 reverse-Z。`setLocalMatrix()` 保留 authored affine；一般 shear/负缩放不能经 TRS 分解后悄悄变化。矩阵模式转 TRS 必须可精确表达，否则拒绝该编辑；逆矩阵/退化输入按生产数值合同诊断，不用 clamp 隐藏。复用核验现有数学，不另造变换算法。

dirty 按修改子树与按需求值组织；一帧多次 setter 合并。移动一百个对象不能触发对无关十万放置的全量提取。

### 5.3 Camera 是 Node，View 不修改 Camera truth

Camera extends Node3D；位姿来自 worldMatrix，可挂普通节点/机器人，也可独立存在，不要求加入 renderable membership。Controls、frustum、Streaming、光照的直接读取一并迁移。

投影 authored 参数属于 Camera；公开 `fovDegrees` 明示角度，不把旧 radians 同名改义。View auto-aspect 计算有效投影快照，不回写共享 Camera.aspect；jitter、viewport offset、previous camera 属于 View。不同尺寸 View 共享 Camera 不能互相污染。

## 6. Geometry 与 Material

### 6.1 一个逻辑 Geometry，版本化输入

利用现有 Geometry/SourceGeometry 能力收敛为一个公开 Geometry；BoxGeometry 生成源数据，不先 meshlet 化再反解。Mesh.geometry 指向逻辑 Geometry。MeshletGeometryBase 仅在有真实内部消费者时保留；删除旧 authoring 转换不等于删除仍被工具/oracle 使用的算法。

已发布 Geometry version 是 owned 快照；异步 cook 期间不能被外部数组改写。构造/替换拷贝一次，内部只读借用声明 lifetime；TypeScript readonly/Object.freeze 不能代替 typed array 所有权。编辑通过显式替换或受控 edit/commit 产生版本，不为每顶点 setter 启动 cook。

authoring → canonical source → 当前 Product → residency 一条链。导入几何可 source-backed，不要求所有完整 CPU 数据永久驻留；procedural 输入保留快照或可重建来源。

### 6.2 变化分类

沿用 AppearanceMaterialDefinition/AppearanceRuntimeInputs，不建第二套 Material VM 或万能 MaterialInstance 层。

| 修改 | 处理 |
| --- | --- |
| 既有 base color/roughness/emissive 动态参数 | 参数 publication，不改 source hash、不 recook geometry |
| 已准备且 cook-compatible 材质关联 | 关联/分类 patch，coverage/raster/query 同步 |
| Graph topology/image source | 准备程序、资源和绑定，不默认认为 geometry 变化 |
| normal UV、UV metric、实际 baked flags/stream requirement | 新 compatible Product variant；依赖齐全前旧版继续渲染 |

variant key = geometry content version + 实际 cook compatibility inputs + recipe/runtime profile。placement、Scene ID、cheap numeric 参数不进入 cook key。当前 baked alpha/two-sided 确有输入时计入，未来迁出 cook 时同步去掉冗余键。

共享 Material 修改影响所有使用者；local override 只保存参数/关联差异，不深拷贝纹理/graph。初版不承诺任意 per-instance 自定义 shader 属性，字段由真实 consumer 决定。

## 7. ModelAsset：不是 CookSession 别名

`await loadModel(source, options)` 返回 device-independent ModelAsset。Promise 完成表示选定模型 definition、边界和资源引用可用，不表示 GPU 发布或全细节驻留。默认选 glTF.scene，无默认则选第一个；可显式选索引，不静默合并所有 scenes。

definition 包含节点 ID/父关系/default local、primitive→geometry/material slot、相机/灯光定义、动画/skin definition、Product revision/source 引用和元数据。使用表或普通数据即可，不为每项建 class。名字不是唯一键，持久引用使用 NodeId。

### 7.1 四种生命周期

| 内容 | 所有权 |
| --- | --- |
| 应用的 ModelAsset handle | release 放弃调用者使用权，该 handle 不再创建实例；既有实例保留独立引用 |
| 内容版本/定义 | live instance、其他 handle 或有界缓存仍引用时保留，不随某个 Scene 销毁 |
| Load/Cook session | Worker、临时内存、进度和取消；结束可退休，不撤销有效 Product |
| Device residency | 设备 owner 持内容 lease；无需求逐页淘汰，最后引用/fence 后完整退休 |

不依赖 GC 及时释放，不建强制全局 AssetRegistry。同一内容引用复用不重复生产；独立调用同 URL 不保证全局 dedup。缓存基于真实内容身份，不能只信 URL 字符串不变。

### 7.2 可重读来源与共享

one-shot revision iterator 与内容存储分离。内容持有固定 revision/page/image source；每个 admission/streaming consumer 取得独立 lease。release/cancel 只撤销自己的 lease，最后使用者才取消共享 pending task。

当前 GeometryPageProductV1.bytes 有独占 hand-off 合同。重复消费必须产生独占输出，或用内部只读 backing + consumer copy；不能把一个可转移 ArrayBuffer 发给两个设备，不能用 no-op release 隐藏 owner 错误。

长期来源可以是有界 compressed Product store、固定 validator 的源、Blob 或重建函数；须列 CPU/磁盘/IO 上界。无可靠内容身份时保持 session-scoped。网络内容变化形成新版本，不能旧 Product ID 返回新字节。

同一 Renderer/device runtime 内，以 Product ID/revision/runtime profile/兼容变体等依赖共享 residency，跨 Scene 不重复 admit。不同 device 独立。两个独立 Renderer 即使借用同一个 GPUDevice，也不默认共享可变实例表、page publication 或 FrameCoordinator；本轮不新增全局跨 Renderer 调度器。现有物理池/不可变内容可在有完整 lease/fence 合同的范围共享。GeometryProductBytePool 仅证明物理池共享，不替代内容缓存。

### 7.3 导入范围

保留静态 GLB Product/离线 Product。保留普通多 Node 引用 mesh 的共享；补齐 EXT_mesh_gpu_instancing 的 TRS 展开及 `nodeWorld * instanceLocal * primitiveLocal` 顺序，不生成代理 Node。required extension、skin/morph/材质能力在 admission 前诊断，不静默丢内容或只画承载节点。

第一版 loadModel 正式支持当前有闭环的 GLB 和已准备的离线模型内容；不因统一函数名宣称完整支持外部多文件 .gltf/USD。其他现有工具入口保留其实际子集并进入 assets，未来格式实现输出同一 definition/source 合同。

Camera/Light 保存定义，实例化显式选用，加载不接管环境。正式 loadModel 不得 catch 后跳 primitive 或替换坏材质而“成功”；确有消费者的容错工具可保留显式工具模式。

## 8. ModelInstance：compact 默认，按需访问部件

`asset.instantiate()` 返回可加入 root 的 ModelInstance，根具有 Node3D 变换。默认姿态共享 definition/default hierarchy；只为实际 override、动画或挂接建立实例状态。不为每实例复制完整 immutable node 表，不默认构造全部 authored Node3D。

`getNode(nodeId)` 返回轻量 ModelNodeHandle；`findNode(name)` 重名时报告歧义。handle 按需创建，可编辑 supported local transform/visibility/material slot override，不是拥有独立真值的代理 Node。初版不支持任意重写 authored hierarchy。

普通 Camera/Light/Node 可用 `model.getNode(id).add(camera)` 挂到 authored 节点。它是一条唯一 parent edge；Node.parent 查询能区分普通 Node 和 model-node parent。cycle/跨 Scene 注册、world transform、拆除和 dispose 都沿此 edge 工作，不复制空 Node 树挂 Camera。内部使用局部 transform-parent 合同，不扩为通用 ECS/Renderable 框架。

`model.children` 只枚举根下直接挂接的普通 Node；部件 handle.children 枚举该部件的直接挂接，完整 authored 内容走 definition/handle。模型实例 dispose 前须解除外部挂接；有挂接时明确拒绝 dispose，调用者先 detach/reparent。不能静默销毁外部 Camera，或留失效 parent。handle 随实例销毁失效。

### 8.1 动画、pose 与 skin 能力

AnimationClip/track 定义引用 ModelNodeId，不引用某次 Node3D；STEP/LINEAR/CUBICSPLINE、quaternion 与关键帧数值语义须独立核验。time/speed/loop/pose 属于实例，应用显式 `model.animations.update(dt)`，不能因为渲染两个 View 而推进两遍模拟。

写入次序固定：definition defaults → animation pose → 显式手工 override。清除 override 恢复动画/默认值；未来 Editor/IK writer 进入显式 pose 阶段，不靠最后 setter 随机获胜。本次不新增 blending/IK 算法。

SkinDefinition 可保存 joint NodeId/逆绑定；独立 pose/joint state 的边界保留。**生产 skin/morph 未支持时，load/prepare 拒绝相应 renderable；根入口不导出看似可用的 SkinnedMesh。**两机器人本轮用刚体 articulated 模型验证独立节点动画，不能替代 GPU skinning 验收。

## 9. InstanceSet：放置集合，不是固定 Draw Batch

公开名采用 InstanceSet，不同时保留 Instances/InstancedMesh/BatchedMesh 别名。初版一个 set 引用一个静态 ModelAsset，可展开多个 primitive。不同模型用多个 set，后端仍合批；混合模型的外部数据沿同一 source 合同，不强迫第一版 set 包办全部编辑器需求。

```ts
const tree = await loadModel("/assets/tree.glb");
const regions = new Map();

for (const cell of tenCells) {
  const trees = new InstanceSet(tree);
  const ids = trees.addMany(cell.treeMatrices); // 每区 10,000 次放置
  scene.add(trees);
  regions.set(cell.id, { trees, ids });
}

await renderer.prepare(scene);
renderer.render(scene, camera);

const north = regions.get("north");
north.trees.setTransforms(north.ids.slice(0, 100), movedMatrices);
renderer.render(scene, camera);

scene.remove(north.trees);
north.trees.dispose();
regions.delete("north");
```

以上为目标 API。输入为连续列主序 mat4；本版 set 使用 Scene 空间，不伪装成可 reparent Node。model default local 再与每条放置相乘。批量部件编辑/独立动画不在本版 set 合同内，需要时使用 ModelInstance，不能悄悄创建完整树。

### 9.1 修改与身份

- addMany、setTransforms、removeMany 验证完整输入后修改；同批重复更新同 ID 采用最后值，非法/已删除 ID 不静默忽略。
- ID 是 set-local、可检测过期的紧凑 safe integer，可用 Float64Array 批量传递；内部 slot/generation 不成为 serialized ABI。不分配 UUID/逐实例 wrapper，不用 bitwise 截成 u32；代际耗尽退休槽位，不回绕。
- ID 仅在所属 source 命名空间有意义，对外引用带 source/set。一次模型放置与其多个 primitive record 的身份分开。
- 默认 mutator 返回前复制必要输入到自身 truth/dirty storage，调用者可复用数组。不承诺 zero-copy；高级 borrowed producer 须保证提取期间数据稳定。
- remove 撤回 Scene membership，不销毁 source；dispose 终止集合、撤回全部 membership、使 ID 失效。visible=false 不等于卸载。

### 9.2 区域不是 Product，也不是 GPU bin

区域是应用生命周期分组。同种树可被很多区域引用，GPU bins 可含多个区域；不把每 cell cook 成一份重复模型。移动跨区域不自动迁移归属，上层明确决定。世界空间层次/自动 cell streaming 后续按真实需求建立，本次不冒称已有。

本例使用一个几何/材质兼容变体，内容生产次数不随 100,000 次放置增加。若模型三个 primitive，底层记录约 300,000 条；不能用“十万模型实例”掩盖实际记录/容量。

## 10. 一个 source 合同，多种前端

内部 source 输入分为不可变 snapshot 和按 revision 的 delta，至少包含：

| 字段组 | 语义 |
| --- | --- |
| source identity / generation / revision | 本地使用次数不等于 GPU slot；多个 Scene/设备分别维护提交 cursor |
| content references | geometry/model content version、material association；稳定帧不重复打包 definition |
| placement create/remove | source-local 稳定 ID 与完整初始状态；支持一个模型展开多个 primitive |
| field patches | transform、visibility、shadow semantics、compatible material/parameter changes |
| full snapshot | journal 超出保留窗口、首次绑定和恢复时的 bounded 重建输入 |
| source lifecycle | detach/dispose/取消；不能夹带 GPUCommandContext 或私有 queue.submit |

Scene graph journal、compact model、InstanceSet、external producer 只在这里表达不同的 truth 来源。GpuRenderWorld 不再主动遍历 Node 或把 Mesh 对象作为字段 patch 的索引表。允许 CPU Scene facade 在 composition 层提供环境信息，不为清除所有 Scene 类型名机械增加 wrapper。

External source 的最小读合同为 `revision`、`snapshot()`、`changesSince(lastRevision)`；history 不足返回需要 snapshot 的明确结果。数据在提取时捕获；writer 不能异步改写已捕获字节。reader cursor 只在该 revision 真正发布后推进，中止保留待处理变化。journal 有界，慢 consumer 用 snapshot 恢复，不永久保留全部事件。

ECS 不需要实现 Scene 树。最简单集成先调用 InstanceSet；需要混合模型或避免额外打包时，实现同一 external source seam。source/source-local IDs 为 ECS entity 映射，含 generation 防重用；不导入某个 ECS 包，不新增 Application World 类。

**同一字段一个权威 writer。**ECS Transform 是权威时，Editor 经 ECS 改它；不得再让 Node.position 与 external patch 争同一实例。渲染恢复副本不成为第二个业务 owner。

## 11. 实例存储与所有直接 GPU consumer

### 11.1 选择：可复用物理槽 + 每世界紧凑 active-slot 列表

不继续把一个 Scene 固定为只能增长的一段实例区间，也不为每个 source 建独立 Renderer。

| 方案 | 收益 | 不选作默认的原因 / 决策 |
| --- | --- | --- |
| 保留连续 Scene range，结构改变全量重打包 | root 读取直接，沿用原输入 | 无法兑现独立区域低成本增删，重复合并/搬迁随 Scene 增长；不选 |
| 每 source 独立 GPU 表/可见性调度 | source 生命周期直接 | 容易让 dispatch/绑定/提交随区域数增长，也破坏统一 query/材质 publication；不选 |
| 始终紧凑物理记录，删除以尾记录搬洞 | root 无额外 gather，增删可局部完成 | 移动的记录可能被旧 work、LOD、query/temporal snapshot 引用；需全 consumer relocation/fence，跨 Scene 容量增长也复杂。保留为有成本依据的后续存储优化，不先同时实现 |
| 稳定物理槽 + 世界 active-slot list | membership 局部变更，不搬 live 记录，跨 source 不要求连续 | 本次选择；承担每 root 一次索引读及 4 B/A 列表税，必须测量，容量保留/退休仍有上界 |

此处决定逻辑身份与物理存储解耦，非冻结一个永久最优 allocator。将来若改为 dense relocation，可以保留用户合同，但必须依据实际成本并完整切换全部 consumer；本次不提供可切换的两套实现。

GpuScene 继续唯一拥有物理记录表、身份表、分配/退休；扩展可回收的物理范围。每个 Render World 持有紧凑 active physical slot 列表，source-local logical ID 经映射找到物理 slot。增删以 slot/range 和 active-list 的局部变化处理；删除可用尾项交换维护 active list，不改变逻辑身份。slot 只有在所有历史/query lease 允许后才能复用，generation 完整更新。

Hierarchy root/fused leaf 使用 invocation ordinal 查 active slot，再读原 instance record；后续 work 携带实际物理 slot。主视图、shadow、recovery 使用同一寻址。active list 是 CPU 已知的世界成员，不是 CPU 计算的可见列表，逐实例可见性和 LOD 仍由 GPU 决定。

本设计新增的 gather 不新增 visibility/LOD 算法；沿现有 work descriptor/存储布局集成寻址数据。布局冻结前逐 pipeline 核对 binding/storage limits，优先复用控制表空间，不以简单多加 binding 为理由悄悄提高最低设备能力。

### 11.2 必须一起切换

| consumer | 必须保持的合同 |
| --- | --- |
| HierarchicalWorkGenerator、相关 WGSL、ShadowGeometryWork | count 是该世界 active domain；LOD anchor 不能继续错误按旧 ordinal 关联实例 |
| Meshlet work / VisibilityKey / Native raster / Surface | work slot、primitive、geometry/product generation 一致，重用不命中旧内容 |
| FrameInstanceTransforms | marker/compact/frame records 的索引域与 slot 容量一致，不能混用 active ordinal |
| GeometryQueryInstanceSnapshot / query cut / SCGI | 使用该世界完整有效成员，不用主相机可见子集；隔离其他 Scene，保留 snapshot/fence |
| VSM / material publication / coverage | caster/coverage/association revision 与结构更新原子一致 |
| DevTools / picking / recovery | 诊断区分 logical count、primitive records、active count、physical capacity、retired bytes |

跨原 GPU binding 的 grow 可有一次 O(capacity) copy，必须有 resource epoch、全部重绑定与峰值预算；这不是每个 add 的常规路径。active-list 局部 patch 也不能通过每次新建整 Scene CPU 数组实现。

物理容量可保留 bounded slack，但反复 attach/detach 不能无限增加 high-water。空范围复用，尾空范围可收缩；非尾空洞若超出预算，冷路径整体搬迁必须覆盖全部 slot consumer/lease。初版不要求每帧缩容或直接把 frame records 改成 visible-only 新 ABI。

query snapshot 可以继续保留物理索引域，但必须同时捕获该世界的有效成员列表，query 构建只读取这些成员。若快照仍按 C 分配/复制，就在预算中如实记录 O(C)，不能说有 active list 后一切自动变成 O(A)。源字段上传 O(D) 不代表 query/加速结构失效后的派生工作也是 O(D)；本轮保留正确快照，不为追求口号新增增量 query 算法。

## 12. Mutation、异步准备与发布

### 12.1 状态不是一个 ready 布尔值

```text
Desired CPU revision
       | prepare shared content/program/resource dependencies
Prepared candidate (captured content + source generations)
       | one frame owner stages commands and matching bindings
Published revision (submission accepted)
       | existing fence
GPU completed / old resources retire
```

CPU setter 立即生效；GPU 只消费已发布状态。metadataReady、renderable、refining、sourceSettled 是不同维度：sourceSettled 不保证 residency 齐全，refining 也不是永久失败。必须暴露 source/candidate 级错误和进度，不只一个 Scene.ready。

保留逐 Product/shard 生产与首像素能力，不强制先把全模型 cook 成一个巨大 Product。完整模型的 renderable 必须覆盖所需 primitive 的有效初始表示；只发布部分 primitive 时报告明确 partial/progress，不能把 firstPixels 冒称模型已完整可渲染。独立部分可作为局部原子单元发布，但尚无任何有效表示的部分不能靠遗漏掩盖。已有粗表示仍可在后台细化，prepare 不等待所有高细节页。

### 12.2 局部原子单元

单元是一次放置/关联更新所依赖的 geometry、material/texture、Product table、instance records 和相关 query/coverage publication 的一致闭包，不固定为整个 Scene。

新增内容未准备好时，其他已发布内容继续渲染；替换失败保留旧版；remove/dispose 增加 source generation，晚到候选不得复活已卸载区域。shared task 失败影响真实依赖者，不把无关 Scene 变成 failed。默认失败可查询且 prepare Promise reject，不吞错误/自动无限重试。

prepare 捕获结构/内容 revision；期间数值 transform 修改不反复取消昂贵 cook，可在 commit 前吸收最新合法 field delta。结构/内容依赖变化则重算或放弃过期 candidate。候选并发、待上传量和老新资源共存峰值均有预算及背压。

### 12.3 提交与中止

全部 live-buffer 修改通过现有 frame command/staging 编码，不能 prepare 时 queue.writeBuffer 覆盖已发布记录、再声称可 rollback。提交前失败只释放 candidate、保留 dirty/cursor/previous truth；提交被接受后不承诺 GPU 故障下“回滚已执行工作”，应 poison/invalidate 对应设备状态并进入恢复。保留 GPUCommandContext 的 submitted-error/fence 处理。

稳定帧不额外 submit/readback；昂贵 CPU/Worker/PSO 在异步准备阶段。必需的冷上传可沿既有受控 owner 调度，但不能每个 source 自建 frame submit。Runtime patch、active list、feedback 和本帧所有 View 工作进入同一 FrameCoordinator。

### 12.4 Motion 与多个 reader

previous transform 对应上一次成功提交的世界样本，不是上一个 JS setter，也不是 candidate 创建时状态。一次逻辑帧只推进一次；abort/defer 不推进。新增/teleport/拓扑变形不连续明确标 motion invalid。

View 若跳过若干世界样本，不能拿世界最近一帧 previous 冒充该 View 的历史。初版对不匹配的 temporal baseline 做该 View history invalid/reset；不为所有低频 View 永久保存一套全实例 previous 表。以后若需要低频连续重投影再设计有界快照，不返回错误 motion。

比较的是实际运动/几何历史基线，不是任意 material parameter 或 source progress revision；不因无关 metadata 更新重置所有 View。

## 13. 准备与普通渲染 API

确定两个必要边界，不新增永久 SceneRuntime wrapper：

- `renderer.prepare(scene, { signal })`：等待调用时目标 revision 的必要资产/材质和通用管线可准备发布，不等待 render() 才 resolve，不等待所有 VG/VT 页面，不等同 published 或 gpuDone。
- `renderer.prepare(view, { signal })`：再覆盖该 target/尺寸/feature profile 的准备。复用相同内容任务，不重复 cook。

prepare 等待调用时捕获的目标成员/内容闭包，不无限追逐后续新增成员；源被移除或目标内容被取代时以明确取消/过期结果结束，不能等永远不会发布的 revision。后续 transform 合并不令昂贵内容准备作废。prepare(scene) 的完成范围包含目标成员完整初始 coverage，部分首像素进度另行报告；prepare 不改变公开的 published truth。

`render(scene, camera)` 保留默认 View 便利入口；`render(view)` 和 `render([views])` 为显式观察。render 是同步驱动，不在稳定 hot path 重新解析/重 cook；发现新的未准备成员可以调度有界冷任务并返回 pending，继续使用已有有效发布。首次画面需要可预测启动时显式 await prepare。源失败由 prepare/诊断返回，不默认为“正常 pending”。

返回轻量状态而非原有难解释的 bool：submitted / pending / deferred / unavailable。已提交旧有效内容时返回 submitted，尚待准备的 source 通过独立诊断查询；pending 只表示尚无可提交结果且在准备，deferred 表示帧 admission 暂不可用。非法参数或已销毁对象同步报错。状态不分配每帧大对象。render 不隐式推进应用/动画时间，dt 只用于本次渲染效果采样。

### 13.1 Hello Cube 目标

```ts
const renderer = await Renderer.create({ canvas });
const scene = new Scene();
const camera = new PerspectiveCamera({ fovDegrees: 50, near: 0.1 });
const cube = new Mesh(new BoxGeometry(1, 1, 1), new StandardMaterial());
scene.add(cube);
await renderer.prepare(scene);
renderer.render(scene, camera);
```

没有 producerId、WASM module、GPUCommandContext 或手动 Product admission。内部仍调用正式 Product/cooker，不新增测试专用或 primitive 专用绕过路径。

## 14. View、Frame 与共享状态

```ts
const main = renderer.createView({ scene, camera, target: canvas });
const inspection = renderer.createView({ scene, camera: otherCamera, target: colorTarget });
await Promise.all([renderer.prepare(main), renderer.prepare(inspection)]);
renderer.render([main, inspection]);
```

一次数组调用是一个逻辑帧：同一世界只提取/发布一次，各 View 编码到同一 frame command，提交一次。同一个 View 不得重复加入一帧。分别调用两次 render 是两帧，不宣称天然共享模拟采样。多 View 的入场准备和容量检查在编码前完成，不能编码半帧后异步重入或混入新 CPU truth。

View 不以 Camera+Scene pair 作为唯一身份；同 pair 可有两个 View。默认便利 View 由 Renderer 内部保留，缓存身份/设置变化有明确失效，不每帧创建。显式 View 设备绑定，Scene/Camera 是引用；移除 View 不销毁它们。

| 状态 | owner / 共享规则 |
| --- | --- |
| Scene membership、环境、世界源 revision | Scene / Render World；同帧共享 |
| Program/PSO、不可变布局、Product、纹理内容 | 设备内容 owner；以真实依赖复用 |
| Camera effective projection、jitter、previous、HZB、LOD anchors | View；共享 Camera 也不共享动态相机缓冲 |
| Target/viewport/render scale、color/depth attachments | View 及其 frame resources；target 引用 ownership 明确 |
| Exposure/radiometry、NativeTemporalSeed、FSR3、SSSR histories | View-local effect state；共享程序但不共享可变历史 |
| AO、lighting、Bloom、Present 的可变 prepared state/scratch | 同帧按 View 顺序或独立范围使用；不能后一次 prepare 覆盖前一次待执行数据 |
| VSM、世界 GI/query/cache | 保留真实 world/effect owner，不机械复制为每 View 一份；按下面的需求规则调度 |
| GPU queue、帧 admission、retirement、device epoch | 设备/frame owner |

VSM 按同帧各 View 的 receiver/caster 需求和 LOD policy 形成有界合集，保留既有缺页/溢出语义；不把最后一个 View 的页表当全部 View 正确。SCGI 世界 cache/query 继续场景级，screen-space gather/投影结果按 View。跨 View 共享状态需要按阶段编码，先统一 world 更新、再消费或提供稳定版本；不能临时改 shader 算法减工作。

VG/VT page demand 也合并全部实际消费者，保留 main/shadow/query 的既有优先级与延迟反馈。一个 View 移除只撤销自己的需求；不能取消其他 View/Scene 的共用读取或重复消耗一页的输出信用。

FrameGraph topology 可按 profile 共享，物理资源、动态 uniform 和 history 不能仅因尺寸相同而误共用。尺寸/target/projection/cut/profile/device 变化使受影响 View history 失效；不随便清全 Scene 内容驻留。

本轮显式 View 首先保证当前受支持 Perspective color 输出的 canvas/offscreen 和所有已启用效果。`output: depth`、XR、多种新 camera projection 是后续能力，不以接口示例冒充已实现。外部 target 默认 borrowed，View 销毁不销毁用户 texture；内部创建的附件随 View/fence 退休。

## 15. 释放、取消与设备丢失

| 操作 | 明确后果 |
| --- | --- |
| scene.remove(entry) | 撤回该 Scene membership；对象/source 可复用，不销毁共享资产 |
| scene.dispose() | 终止该 Scene，撤回全部 membership/设备发布并解绑其 View；不递归 dispose 用户对象或共享资产 |
| instance/set.dispose() | 终止该使用、使 handle/ID 失效；取消属于它的候选，不影响其他使用者 |
| modelAsset.release() | 放弃调用者引用；活跃实例、其他设备 lease 不受破坏 |
| view.dispose() | 停止观察并退休私有历史/内部 target，不 dispose Scene/Camera/外部 target |
| renderer.destroy() | 停止调度并退休设备侧资源/lease，应用 Scene/Asset 仍存在 |
| device lost | 设备 publication/slot/PSO 无效；逻辑 IDs/desired state 保留，恢复重建设备投影并 reset histories |

logical remove/dispose 不阻塞 GPU；需要严格资源完成边界时提供 Renderer 的 retirement await/query，复用真实 fence，不创建私有 submit。多次 dispose/release 幂等，销毁后 mutation 拒绝；异步回调检查 source/candidate/device generation。

Scene dispose 解除它的监听和挂接，普通对象仍由应用持有并可显式放到另一个 Scene；引用已销毁 Scene 的 View 失效，不能静默替换 Scene 继续显示。某个 source 被一个 Scene remove，不会自动 dispose 这个 source。

恢复从 source truth/content lease 重建，不要求 GPU readback。某个 source 无法再读时单独报可恢复性错误，其他有效源不被静默销毁。恢复 owner 不再从普通 Scene adapter checkpoint 和 Product checkpoint 两套生产逻辑拼接。

目标恢复保持 Renderer facade 和 View descriptor 身份，重建内部 device epoch/context，不要求应用接收一个新 Renderer 再重绑全部 Scene/View。设备不可用期间 render 返回 unavailable。Renderer 自行申请设备时可显式 await 恢复；外部注入 GPUDevice 时由宿主提供新 device，并重新协商能力/预算，不偷偷改为另一设备。destroy 是终态，不走自动恢复。

## 16. Public surface 与退休边界

一个 npm 包，不制造 monorepo。root 保留 Scene/Node/Mesh/Geometry/Camera/Light/Material/Texture、loadModel/ModelAsset/ModelInstance/InstanceSet、Renderer/View 和常用 settings。三个 subpath 足够：assets（高级导入/authoring/Product 工具）、integration（external source 合同）、devtools（只读诊断/受控 capture）。不承诺一个随意访问内部的 advanced 全量出口。

GpuScene、物理 slot、GPUCommandContext、allocator、page scheduler、execution bins、frame lowering 不成为普通用户合同。测试可直接导入内部源码验证，不因此公开 runtime mutation。删除旧 snake_case/user aliases 时同步全部仓内 consumer，不机械改 serialized/WGSL/upstream ABI。

产品包必须具备多入口共享模块、正确 d.ts、Worker/动态 import/WASM 资产闭包；不能只验证 source-import examples。子入口不得打包出第二份 class identity 或重复 device cache。

当新闭包切换后删除 GpuSceneAdapter 的普通 Scene package owner、用户 resync/upload/command-patch 路径、旧 SceneBundle 的具体节点装载路径及 one-shot session 冒充 Asset 的 facade。仍被离线工具、独立 oracle、真实算法消费的 GeometryAssetPackage/GeometryCooker 按 consumer 保留，不为“全删旧类”重写工具链。

## 17. Cost Card 与容量边界

设 P 为模型放置数，R 为展开后的 primitive records，A 为当前世界 active records，C 为设备物理容量，D 为本次 dirty records，V 为同帧 View 数。以下是基线布局推导，不是测得的总内存或性能承诺。

| 项目 | 基线 / 目标成本 |
| --- | --- |
| persistent GPU instance + identity | 基线 176 + 16 = 192 B/R，初期不因 API 重构扩大记录 |
| GPU Scene CPU shadow | 基线约 180 B/R，另有 source arrays；不能再加逐记录 JS 镜像 |
| frame transform records/marker/compact | 基线 288 + 4 + 4 = 296 B/容量；仍须预算，不宣称 visible-only |
| bulk root transforms | 64 B/P 的 mat4，加 flags、dirty 和 ID；不可免除的输入成本 |
| logical ID mapping | slot→dense/generation 与 reverse table 约 12 B/P 的候选预算，批量输出 ID 8 B/P；实现据实际表计数，不按 Map 对象低估 |
| active-slot indirection | 4 B/A 存储，每 root 一次 u32 gather；无新纹理 sample/atomic/barrier |
| transform patch | CPU/上传 O(D)，不重新 cook；每模型部件展开的 D 必须计入 |
| structural delta | O(新增/移除及 active-list 修补)，正常不 O(整个 Scene)；罕见 grow/move 单列 |
| shared content | 同兼容 revision 按内容计，不按 P、source/Scene 数重复 |
| per-view history/scratch | 按实际分辨率/profile 和 V 计；多 View 不是零成本，scratch 复用保留写后读顺序 |
| query source snapshot / retired candidate | 按实际索引域 A 或 C 及并存代数计算；独立列出复制、query rebuild 与 fence 峰值，不能混在 O(D) 上传内 |

100,000 棵、3 primitives 约 300,000 records：仅基线 persistent GPU 约 54.9 MiB，帧变换/marker/compact 按同等容量约 84.7 MiB，尚未包含 query snapshots、队列、VG/VT、效果或 old+candidate 峰值。不能因模型只加载一次就称实例几乎免费。

active-list 在 0% 卸载时增加索引读，是生命周期/多 source 支持的有界成本；50% 卸载时只启动剩余 active root，而非扫描历史全部槽；100% 卸载后该世界无 root dispatch。具体 break-even 由 root/queue 成本测量，不能先承诺净提速。它不解决仍挂接的百万实例空间剔除，应明确保留 O(A) 初始工作上界。

准备限制同时覆盖 live+candidate+retired、共享 source 缓存、CPU/Worker 任务和 GPU 表容量。容量不够在分配前背压/拒绝并保留旧发布，不能截断实例、漏 primitive、永久缺页或随意降质。bound 与诊断在 DevTools 可见，零效果净提速不是本次功能切换前置，但失控内存必须修复。

## 18. 参考实现与本地采用边界

2026-10-31 查阅以下固定源码。只参考架构边界，不移植整个引擎/框架、不引入依赖；本次发布协议、lease 和 WebGPU 接线为 Local integration。来源账本见 [renderer](../porting/renderer.md)。

| 来源 / 固定 revision | 具体入口 | 采用与不采用 |
| --- | --- | --- |
| three.js `cb0a902b668f848b2a0b6e1fb8f928f5a8ef1168`，MIT | [Object3D](https://github.com/mrdoob/three.js/blob/cb0a902b668f848b2a0b6e1fb8f928f5a8ef1168/src/core/Object3D.js)、[InstancedMesh](https://github.com/mrdoob/three.js/blob/cb0a902b668f848b2a0b6e1fb8f928f5a8ef1168/src/objects/InstancedMesh.js)、[BatchedMesh](https://github.com/mrdoob/three.js/blob/cb0a902b668f848b2a0b6e1fb8f928f5a8ef1168/src/objects/BatchedMesh.js) | 学层级/直接编辑和批量体验；BatchedMesh 有逐对象剔除，不错误描述为只能整批剔除。不复制 draw ownership |
| Filament `fd9ec7ff9510df148011c5326bcb50d4bfb811ca`，Apache-2.0 | [View.h](https://github.com/google/filament/blob/fd9ec7ff9510df148011c5326bcb50d4bfb811ca/filament/include/filament/View.h) 的 setScene/setCamera/setRenderTarget/setViewport/TAA settings | 参考观察边界，不宣称仅有 View class 就已隔离所有内部状态 |
| Bevy `ae6152152d6fb8308ad6038314b48ef295e80fbc`，MIT OR Apache-2.0 | [extract_param](https://github.com/bevyengine/bevy/blob/ae6152152d6fb8308ad6038314b48ef295e80fbc/crates/bevy_extract/src/extract_param.rs)、[sync_world](https://github.com/bevyengine/bevy/blob/ae6152152d6fb8308ad6038314b48ef295e80fbc/crates/bevy_extract/src/sync_world.rs) | 参考只读提取、身份映射，不搬 ECS/sub-app/schedule 或要求用户两套 World |
| Babylon.js `1b26881f8120797f5726b4aa23eaa16e62c479fe`，Apache-2.0 | [assetContainer](https://github.com/BabylonJS/Babylon.js/blob/1b26881f8120797f5726b4aa23eaa16e62c479fe/packages/dev/core/src/assetContainer.ts) 的 instantiateModelsToScene | 参考内容与多次使用分开；不照搬默认对象 clone、Scene 绑定和资源寿命 |

格式/动画语义另外依据 Khronos glTF 固定规范 `59ecbdba704206bb656965ab4e202881806066f1` 的 [EXT_mesh_gpu_instancing](https://github.com/KhronosGroup/glTF/blob/59ecbdba704206bb656965ab4e202881806066f1/extensions/2.0/Vendor/EXT_mesh_gpu_instancing/README.md) 与 [Specification / Appendix C](https://github.com/KhronosGroup/glTF/blob/59ecbdba704206bb656965ab4e202881806066f1/specification/2.0/Specification.adoc)。accessor 同 count、TRS 默认值/乘法、rotation LINEAR 的球面插值与 CUBICSPLINE 的切线/归一化按规范独立核验，不把当前 per-component curve 的结果自动视作 glTF 正确性。这里只引用规范，不复制规范文本或引入新依赖。

没有新 GPU 算法 port；现有 geometry、FSR3、XeGTAO、VSM 等来源与许可继续有效。未来若引入表达性代码或复杂 allocator/compaction 算法，实施前另核固定源码、保留语义和许可，不能用此概念参考表冒充已完成移植/性能证据。

## 19. 验收口径与尚未承诺的能力

施工结束须用真实链验证：Hello Cube 无内部操作；共享模型跨普通/批量/Scene 不重复生产；十万实例/一百增量/任意区域卸载；external 批输入无代理树；刚体模型子节点/挂接/独立动画；局部 prepare 失败/取消不伤旧发布；两个显式 View 同相机不同 target/history；主视图/阴影/query 的实例身份一致；device loss 后逻辑 ID 保持且资源不泄漏。

不把 host mock 通过当真实 GPU 验证，不删除 motion/normal/LOD/coverage/publication/fence 数值语义。表示性旧测试可迁移，未支持的 skinning、XR/depth-only、world partition 等不生成占位通过项。详细测试分组、集中运行时点、已知环境缺口与完成记录只在执行计划。

本设计选择的是明确的 owner 与第一版 API 语义，不冻结每个私有字段、ID 位布局或未来高级材质/变形系统。若实施发现必须改变质量、最低能力或主算法，先说明依据并调整设计；不得以实现方便默改这些边界。

## 20. Zorah 视角工作集与非阻塞发布（2026-11-06）

默认启动读取完整空间目录；目录可访问性、实例/模型描述激活、GPU 几何页驻留分别管理。Zorah 示例以视锥内块为必需项，优先当前画面，再在 32 场景单位内预取；近期工作集在 128 单位内保留至多 10 秒，预取与保留受去重 Geometry 描述的 3 GiB 保守记账目标约束。可见内容不按固定模型数截断，超过实际能力时明确报容量错误。几何页需求仍由现有 GPU 可见性/LOD 与页调度 owner 生成，不引入本帧 GPU→CPU→GPU 控制。

同 cell 的可见请求合为最多 32 块/32 MiB 原始描述提示的有界前沿，大单模型独占一批；视角改变后重新选取下一前沿。Loader 复用既有认证、readMany 范围合并、模型引用计数与 stable-ID 校验；一个批次原子挂接，但每块可独立撤回。批次挂接后等待既有 prepare/publication/retirement 闭包结束，不在准备期间持续改变同一 Scene 结构。

Renderer 有已提交世界时，异步 CPU/内容/管线准备期间继续绘制该世界。候选材质槽、列数据、实例绑定在原发布命令中保持私有；实例 reconcile、身份切换和提交之间没有 await。实际切换前取消未完成的帧编码；资源仍由原提交栅栏退休。新生实例的 motion frame 使用实际提交时的帧号。没有已提交世界的首次加载仍须等待首批就绪。

Cost Card：GPU 几何/Query 算法、页上传限额、绘制 dispatch 与 steady-state submit 数不变。新增 cell 目录缓存按展开估算限额 8 MiB；工作集仅遍历现有空间索引。结构发布仍需 O(当前实例行数) 的完整 CPU 列快照，约 124 B/行及 4 B/行 retained 映射，另有既有 JS 行/材质字典；不是完整增量列架构。CPU 行构建按约 2 ms 检查点让出线程，每 128 项检查一次，单项/同步 stage 不承诺 2 ms 硬上界。删除无变化时第二次全场景 capture、按实例重复写相同 Product profile，以及每块读取/发布。0% 工作集变化不做结构发布；50%/100% 可见需求变化的收益取决于重叠率、机械盘布局和原主线程成本，不声明实测提速。

这是现有 Loader/Publication/Residency 的本地工程调整，不替换或移植新的 LOD、压缩、可见性、驻留算法；没有外部依赖或新的来源 adoption。默认 SSE 2 px、输出 DPR 1/100%，已有基础光照且高级效果关闭。GPU 几何池保持 4 GiB 配置上限，512 MiB 元数据为单代上限；显式容量下的元数据账本还包括候选/退休代峰值，不能把单代配置当显存总占用。
