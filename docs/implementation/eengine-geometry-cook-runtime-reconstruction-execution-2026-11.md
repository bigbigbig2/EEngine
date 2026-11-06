---
id: eengine-geometry-cook-runtime-reconstruction-execution-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-geometry-cook-runtime-reconstruction-2026-11.md
    - engine/tools/asset-core/src/geometry/GeometryCooker.cpp
    - engine/tools/compile-offline-geometry.mjs
    - engine/tools/compile-asset-release.mjs
    - engine/src/assets/geometry-product
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/gpu
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/render/passes/PackedVisibilityPass.ts
    - engine/src/shaders
    - engine/tests
    - validation
    - examples/integrated/zorah-virtual-geometry
---

# Geometry：离线 cook 与运行时虚拟几何统一重构执行计划

## 1. 当前状态与工作授权

2026-11-06：仅完成只读调查与设计整理。[唯一重构设计](../design/eengine-geometry-cook-runtime-reconstruction-2026-11.md)定义目标、源映射、合同和风险；本文只定义实施依赖、退出标准与实际执行记录。

**U0–U6 全部未实施。本轮没有修改生产实现、运行 cook、浏览器、截图、测试、benchmark 或删除数据。** 用户要求先整理方案，后续实施另按实际授权推进；不因本计划存在自动启动。旧近景测量/小用例不是新架构证据。本文不提供没有依据的总工期/结束时间。

## 2. 顺序与稳定边界

```text
U0 资产保全/源与消费者合同
  → U1 固定 donor 构建+完整 Geometry/Query 产品
  → U2 持久 Worker/检查点/顺序发布与独立验证
  → U3 新持久场景/几何/调度完整内部闭包
  → U4 全生产消费者原子切换及旧路径退休
  → U5 集中正确性、完整 Zorah、成本/画质比较
  → U6 交付和停止；清理需另有明确授权
```

U1–U3 可用独立参考/最小宿主构建新闭包，生产切换只有 U4 一次。施工期允许临时断链；不可在稳定边界混用新 GPU store 与旧 residency/旧 Query writer。每个单元连续实施，在结束时集中做相关编译和少量独立检查，不每 patch 跑全库/浏览器，不以测试数量代替进展。

## 3. U0：保全、合同与实施输入冻结

状态：未开始。

### 产物

- 保存当前 HEAD、dirty 文件列表、用户现有补丁、固定工具与运行入口身份；不自动提交、reset 或清理。建立独立新输出目录规划，旧 final release 不变。
- 确认旧 release 的 root/文件清单、ID、字节总量、cook report/receipt、源输入和现存工具；只做必要的读操作，不重复全包解码。已经清理的 checkpoint/CAS 记录缺失状态。
- 列出所有 metadata/Query/Surface 字段的 producer、直接 consumers、是否必需、生成方法、精度、身份域和生命周期。尤其 `stablePrimitiveIds`、sourceVertexIds、UV seam、refine graph 与现有 exact Query4。
- 固定上游文件与许可/hash，清楚区分原版 clusterlod 与 NVIDIA 增补版。选择的 profile 写入 recipe identity。
- 制作原包→新 reader→GPU/Query 消费格式矩阵，核对 roots、group/page 大小、u32 ID/slot/generation、G/Q 编码和 native surface 输入。
- 代表输入从真实源中按已知 mesh/primitive 选择：普通建筑、雕刻浮雕、材质/UV 接缝、双面薄片/植被、重复有向三角形、最大约3205万三角形模型。必须记录原输入与取样范围；局部样本不是替代最终完整场景。

### 退出条件

每项存活语义有新 producer 与 consumer；无消费者的字段才允许退休；不可证明 donor 回调可表达的语义明确为 U1 首个关闭点。确定磁盘/内存峰值计划，足够容纳旧包、新包与 scratch；不足不删除旧包。确认 U1 输入和独立参考，不启动完整 Zorah 重建。

## 4. U1：固定 clusterlod 与完整项目产品

状态：未开始；依赖 U0。

### 实现闭包

1. 以原版固定 clusterlod 替换本地 DAG 核心；使用设计中的显式光栅 profile、全部 terminal roots、属性保护和保守边界。
2. 项目输入规范化、材质域、triangle 重复序号/源身份接入；删除原默认双候选和无依据法线强改的依赖前，建立新语义等价或明确新行为证据。
3. 输出完整 Geometry、Query、page/group/refine/root、source coverage 与材质/属性数据；上游不提供的 Surface 元数据在此解决，不延期到 runtime。
4. 连接现有 page encoder、无损 codec、pack writer 与独立 reader；单页最大 group、全部 root bootstrap、实际工作/元数据上界在写入前检查。必要格式改版连同所有 reader 一次闭合。
5. 更新算法/recipe/action identity，拒绝冒用旧 LOD 缓存。先建立隔离构建路径，不接入第二套生产运行时。

### 集中验证与证据

- Native 编译和少量数学/生命周期检查；同 pin 上游参考对分组、refine、error、bounds 的全必要阶段比较，差异必须能由所选 profile 解释。
- 验证 boundary lock、UV/材质域、原始三角形数量及重复身份、终止根、空/退化输出、非有限输入、页上界。
- 独立检查 source leaves 和 exact Query，coarse ID 不冒充 leaf；同样本两次确定性结果；损坏与不匹配输入必须拒绝。
- 对最大模型分阶段记录 decode/clusterlod/项目接入/编码 wall 与 CPU、内存/分配与磁盘 bytes。每任务时长之和不当总 wall。

### 退出条件与停止项

Geometry/Query/Surface 所有必需消费者数据齐全，代表性画质没有未解释的法线/轮廓/接缝变化，terminal roots/页容量可表示。单模型长尾若不合理，在此定位：若必须扩展 donor 并行，先给固定层屏障、局部结果和确定合并的源码映射与完整语义验证，不把“换库后自然多线程”当完成。

没有达到这些条件，不进入完整场景 cook。新 profile 的实际质量差异不得通过放宽旧容差或去掉断言隐藏。

## 5. U2：离线执行、恢复、发布与验证流水线

状态：未开始；依赖 U1 完整产品，不重写通用图片/材质系统。

### 实现闭包

- 持久 Native workers、任务 DAG、内存/磁盘信用、最大任务优先；减少每 primitive 进程/源重新初始化。任务失败取消并排空，不继续发布半产品。
- 同任务内解码→构建→页面输出，重用 scratch；必要 spill 为顺序有界 segment。checkpoint 绑定输入、donor/tool/recipe、完整产物引用与已提交阶段。
- 单一 resume consumer 跳过已提交 producer；range/extent 认证有明确唯一边界，源变更/篡改/缺文件严格拒绝。
- page slices/批量小产品→顺序 shard；hash 随写计算、root 最后原子发布。物理布局变更单独 repack，不能重新算不变 LOD。
- 独立 verifier 有界顺序读、Worker decode、Query/resident/source coverage/placement 完整核对；独立计时，不删必要检查。

### 集中验证

fresh/resume、kill/abort/retry、损坏 parent/slice、源编辑、部分 shard 写入、低磁盘/内存额度拒绝；串并行结果在确定字段逐字节一致；跨大文件 offset、尾页和边界；已有 source 再认证保留。

输出每阶段 useful/actual bytes、CPU/wall、峰值 scratch、读写次数、缓存命中、任务等待理由、有效 worker busy。导入/LOD/组装/压缩/发布/统计/独立验证分别报告，准备100%不当发布完成。

### 退出条件

代表规模具备完整新 release 和独立验证；恢复不重新执行已提交重阶段、不回落完整旧 supervisor；不再默认逐页文件往返。对预计全场耗时按样本构成和最大任务给区间及不确定性，不能用首批小模型吞吐推整场固定 ETA。完整 Zorah 新 cook 留 U5，避免在新 runtime 前耗费全场重建。

## 6. U3：新持久运行时内部闭包

状态：未开始；依赖 U0 合同和 U1/U2 产品；单元内完整实现，尚不混接旧生产 owner。

### 必须连续完成

1. 轻量场景目录、稳定模型/实例 handle、按 journal 更新；普通 Mesh/ModelInstance/InstanceSet/GLB/web-cook 同一合同。
2. 不可变模型元数据与共享 lease，完整 readPages/priority/取消透传；紧凑 locator/页目录，真实 bytes 计费。
3. GPU geometry tables/banks/map transaction、多个 root pins、bootstrap admission、固定容量 profile 和 device 生命周期。
4. GPU instance/node/group/meshlet 工作、SSE 一致性、缺页保 coarse、完整候选/容量溢出路径、native visibility 输入。
5. consumer epoch/需求合并、缺页去重/usage、反馈 overflow 重试、活跃队列、公平/优先级、IO/解码/上传背压与 dirty 更新。
6. submit/abort/retry、unmap/last-use fence、late IO、共享 Scene/View/device 隔离、引用归零；不在 render loop await 当前 readback。

### 集中验证

编译、关键 WGSL 和最小真实 GPU producer→consumer；独立 coarse/fine cut oracle；0/部分/全部页可用；溢出不能半实例、quality-target-unmet 状态；map abort/retry、withdraw while in flight、generation 替换、device loss；共享读取取消不伤其他 lease。

稳定帧和容量内增量必须以计数证明：没有全场 snapshot/pack、material association rebuild、GPU work reallocation；实际新增/删除/字段变更写量按 Δ。readPages 必须观察到批量调用，不能仅接口测试存在。

### 退出条件

新 store/controller/work 的完整链可独立使用，reset/capacity/teardown 通过；没有缺少语义的临时 fallback。此时才具备 U4 切换资格，不拿 toy GPU 成功宣称 Zorah 性能通过。

## 7. U4：全部直接消费者原子切换与退休

状态：未开始；依赖 U1–U3 全部退出。

| 消费者/入口 | 切换必须核对 |
|---|---|
| Scene / ModelInstance / InstanceSet / 外部 source | 稳定身份、增删/替换/transform、journal、多个 Scene 共享 |
| Loader / ModelAsset / ReusableGeometryProducts | shared model/content lease、readPages/priority、元数据一次准备、取消/关闭 |
| GpuScene / GpuRenderWorld / native material | delta publish、新组合 PSO readiness、material numeric/resource 更新、唯一 writer |
| PackedVisibility / FrameGeometryArena / NativeVisibility | persistent work capacity、完整 cut、bank binding、VisibilityKey/depth 与 geometry recovery |
| motion / temporal / resize | 上一提交 transform、camera cut、真实 invalidation；页到达不全场 reset |
| VSM / Shadow geometry | 独立 view/cut/demand、离开主视锥仍可投影；alpha 与双面一致 |
| GeometryQueryCut/Directory/WorkingSet | exact source 语义、page pins、Query4、GPU current plan 校验 |
| WorldRayScene / Surfel GI | Query 生命周期/实例快照、晚到反馈、scene/device 更换 |
| GraphicsContext / FrameGraph / RendererCore | 一个提交 owner，prepare/commit/discard/retire 顺序，无私有 submit |
| 示例 / DevTools / exports | 全窗/共享UI、准确阶段与预算、资源零回收、错误可观测、公共 API 不暴露内部 Buffer |

删除/改写旧 VG activate/deactivate 场景成员循环、全量结构重建依赖、materialShape 常态扫描、runtime identity 失效 workset、历史 operation 全扫描和旧 supervisor/resume 路径。只有已迁移语义的旧表示测试才删除；完整语义验证保留。

能力/容量前置、原包 reader、新产品 reader、所有旧资产生产入口同步闭合。原子切换允许开发中暂时不能运行，但结束只有一套 production ownership；不加新旧 runtime selector/adapter。现有普通几何与非 Zorah 场景不能失去支持。

集中 typecheck、Native/WASM/production build 和直接语义/生命周期 GPU 验证。shader/pipeline/profile 没改的结果不重复全跑，真实接线变化的消费者必须重验。切换完成不等于最终性能合格。

## 8. U5：集中集成、画质、加载与性能资格

状态：未开始；依赖 U4。以下是将来实施后的检查，**本轮不执行**。

### 顺序

1. 先用代表产品与旧完整 release 接新运行时，验证格式、首次覆盖与转向，不启动新完整 cook。
2. 把旧包同一数据/同一相机在新运行时的结果与已有证据比较；若要精确回归倍数，旧代码只能使用独立冻结构建/进程作对照，禁止把旧 owner 重新接入新生产路径。
3. 代表新产品画质/Query/容量通过且预算计划成立后，再生成完整新 Zorah release 到独立目录；旧包和失败原件不覆盖。
4. 新包独立全页验证后进行固定相机、转向、重复往返、多视角、释放与恢复集中运行。GPU 作业串行，浏览器 teardown，结束不留自动循环。

### 画质资格

- 对真实可管理区域用 exact leaf reference，对同一相机比较轮廓/深度/primitive ID/normal；不是用最终截图“看着差不多”。
- LOD 正确性对照关闭 occlusion/cone，分离切换错误与剔除错误；之后核对完整 HZB/recovery 的 disocclusion、cut/resize/history reset。
- 页面0/25/50/100%就绪：无缺口、无重叠替换、终止 root 全保留；容量不足的 quality-target-unmet 必须显示，不能报 settled。
- 建筑/浮雕/UV/法线/薄片/植被单列；dilation 只对选定资产评价覆盖与外凸，不无条件全开。
- Query/ray 消费与 exact source 独立检查；保 HDR、motion、material、alpha/draw-side，不以复杂光照掩盖几何缺陷。

### 性能/加载资格

记录相同资源 ID、代码/工具身份、相机、分辨率、SSE、effects、硬件、浏览器、缓存条件。固定1080p/SSE2为比较基线，SSE1为另一个质量档，不能混比。

分别记录导航/初始化、首个提交、首个有意义几何、当前视角粗覆盖、画质目标收敛、steady P50/P95、输入响应/long task、转向当前覆盖、返回复用。稳定15FPS与加载时0.6FPS必须分别解释。GPU timestamp 支持时分解实例/node/group/raster/shading/upload；不支持时标记 queue wall，不能伪称 GPU duration。

区分编码唯一 bytes、实际 Range bytes、重复读取/过读、locator/metadata/Geometry/Query、OS cache 与真实磁盘 I/O；暖缓存与物理冷缓存分开，不做无依据“冷盘”声明。HDD 是必测部署；SSD 对照可解释存储下限，不作为掩盖 CPU 缺陷的要求。

记录 CPU、Worker、GPU allocated/resident/peak/retired/staging、bootstrap 与 dynamic、requests和usage overflow、miss取消/过期、实际批量大小/IO吞吐。task总耗时不当总墙钟。

### 硬性退出条件

- source leaves/placements/Query 无漏，缺页与溢出有完整覆盖与真实状态，画面异常已定位；没有 GPU validation/uncaptured/lifecycle 错误。
- 稳定帧无全量发布与资源重建，容量内 Δ 更新成本符合设计；转向无秒级主线程阻塞，队列不会被过期工作长期占据。
- 所有配置保持硬上界，长时间往返不泄漏/无限膨胀，销毁和 device reset 回收正确。
- 加载、稳态、转向、离线计算和发布各有新鲜报告及限制。性能未达到预先约定目标就报告未通过，不以正确性过关声称完成；不承诺未实测60FPS/3m45s。

若 GPU raster 成为新主瓶颈，先报告其独立时间与输入规模；软件光栅/有损格式属于下一设计单元，不能无限扩大本轮范围或悄悄降精度。

## 9. U6：交付与停止边界

状态：未开始。

更新唯一设计/执行与来源账本：准确标记直接复用、忠实移植、本地适配、未覆盖项和实际证据；生产事实真实切换后再更新 domains/稳定 contracts，避免先写宣称完成的文档。

交付新旧包位置/身份/大小、实际工具与配置、读取/运行方法、限制和恢复方法、性能/质量报告、未解问题。按用户要求提交时使用中文单一意图提交，未获提交授权不自动提交。

旧包、原始失败、源输入不自动清理。明确的可删中间产物清单和预计回收空间另行提供；只有获得清理授权后才执行，且不扩大到未列路径。大模块结束停在边界，不自动开始下一渲染效果或软件光栅工程。

## 10. 实际执行记录

- 2026-11-06：完成设计与计划文档整理，未实施 U0–U6。只做文档链接/路径/格式检查，未运行代码测试或 cook。后续每单元在此记录真实结果、原失败、局部修复及未运行项，不另建重复 progress/status 文档。
