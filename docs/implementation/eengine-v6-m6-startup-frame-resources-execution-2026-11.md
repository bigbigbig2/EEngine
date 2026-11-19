---
state: current
verifies:
  files:
    - engine/src/gpu/GPUTextureAllocator.ts
    - engine/src/gpu/PipelineCompilationQueue.ts
    - engine/src/gpu/AppearanceProgramRegistry.ts
    - engine/src/gpu/ScenePublication.ts
    - engine/src/render/pipeline/RendererCore.ts
    - engine/src/loaders/loadAssetRelease.ts
    - engine/tests/unit/frame-scratch-retirement.test.mjs
    - engine/tests/oracle/framegraph-lifecycle-gpu.mjs
---

# V6 M6 执行记录

[设计与 Cost Card](../design/eengine-v6-m6-startup-frame-resources-2026-11.md) · [来源](../porting/renderer.md#v6-m6-startup-frame-resources-20261119)。从 `e51a9113` 开始，不改变 M4 未达标判定、`master` 或 Cooked 资产。

## U1 · 瞬态纹理水位

- 已接生产：`GPUTextureAllocator` 缓存字节跨借出、归还、过期、fence 拒绝和 epoch reset 一致；使用已有的 block-aware estimator。超过 `128 MiB` 后有界扫描至不高于 `96 MiB`，只主动释放完成且非近期租借的缓存。原精确描述符匹配、同队列 reuse、active/retired 状态和 pending 拒绝路径不变；水位不是物理内存或工作集上限。
- `build:test`、生产 `build`、24 项定向 Node 测试通过。真实 GTX 1650 Ti 的 `queue-ordered-scratch`、`framegraph-lifecycle`、`multi-view` 通过。压力夹具提交后复用并验证像素，缓存 `163,578,880 → 54,525,952 B`（约 `156 → 52 MiB`），回收 `109,052,928 B`，热纹理保留身份、像素正确、退出账本归零。首两次夹具失败保留：原构造 `3 × 48 MiB`，逐出一个即到 `96 MiB`，断言却要求回收两个。改为 `3 × 52 MiB` 以真正需要两次回收，不更改生产阈值。原件 `.local/validation/v6-m6/u1-*-verified.json` 和诊断 JSON。
- Dungeon 原 Cooked、1080p、默认效果，实景 96 帧时间戳 smoke `11.862 / 12.452 ms`（GPU P50/P95），池保持 8 个对象 `88,890,240 B`、水位逐出零、无页面错误、释放归零。它没有触发压力，不把夹具回收量外推成这条场景的显存收益，也不是新配对。

## U2 / U3 · 基线与下一接线

当前源码已有固定 PSO、几何与材质准备重叠、可用粗层发布及完整材质升级。新 Document、原 Cooked、GTX 1650 Ti、1080p 未改画质；从导航计时（不是示例内部从开始绘制计时）。OS/驱动缓存未清，以下是起点而非性能配对。

| 场景 | 首 GPU 完成 | 首完整材质完成 | 首视角就绪 | 首景 pipeline gate | Native 材质准备 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bistro | 19.736 s | 37.185 s | 52.479 s | 165 ms | 9.515 s |
| Dungeon | 6.998 s | 10.381 s | 10.578 s | 160 ms | 1.349 s |

Bistro 原件 `u2-bistro-baseline/raw.json`，Dungeon `u1-dungeon/raw.json`。首景 gate 晚到的实际变体是物理 `Environment/Resolve true/false/false/false/false`，但即使把这个 gate 全部隐藏只省约 0.16 s，无法解释十几秒的首帧和材质间隔。Bistro 当次还观察到 `4.900 s` admission（与其它工作可能重叠）；原四个完整 Appearance compute 在首帧提交后 `19.57 s` 左右开始，单个至 `26.33 s` 完成。证据支持先做依赖归因，不支持加大编译并行度或删除现有准备门槛。

### 否决两种预热顺序

- `u2-*-B1/B2`：首粗层提交后提前创建真实 SSSR owner，Bistro 编译事实显示均在完整材质完成前结束。但 Bistro 首视角收敛 `54.84/57.09 s`，基线 `54.94/53.40 s`；以首 GPU 完成为起点到首完整材质 `17.51/18.17 s`，基线 `17.97/17.42 s`。未复现净收益，移除候选及临时编译标签；Dungeon 的较小单机差异不抵销 Bistro。
- `u2-*-C1/C2`：改为在粗层成功提交后发起真实固定 VSM PSO，复用同一 owner、四 credit 与完整 MASK gate。Bistro 固定 `VSM/allocate` 确实从约第 36 s 排队前移到第 21 s 左右，却未缩短完整升级：首 GPU→完整材质 `19.71/19.33 s`，高于基线两腿。首视角 `58.30/57.09 s` 同样较慢。保留原件，撤除重排；不能由排队时间下降得出 cold-start 变快，也不继续盲目扩大并发。

### 保留实际减少的 CPU 工作

- `GpuNativeMaterialScene` 缓存该发布快照的 `usesVirtualTextures`；Renderer 从同一 prepared/candidate/active identity 判断是否使用 VT，按原 View 顺序和最后消费者完成 GPU feedback，删除逐帧 `.some` 材质扫描及 `.slice` 副本。无变体、分辨率或实际消费改动。
- `ScenePublication.pendingModels` 在可证明 committed membership 匹配时使用精确差值，目录和已提交集合不同代时只在失效后扫描交集。等数量身份替换测试确认候选、abort、重试之后计数不串代。原完整粗层、容量、字段事务与发布顺序不变；没有扩大每批页数。
- Native Surface 描述 canonical key 复用只对 producer 生成的深不可变 compute 描述生效。每设备/registry 独立校验；新对象同值仍合并，外部可变描述仍复制校验，修改内容不能命中旧 key。Node 隔离对照：4 个约 105 KiB 描述、1000 批重复 `preflight/acquire/release`、各 5 腿，中位 `2445.34 → 33.68 ms`，两版各只创建 4 个 mock PSO；仅测描述处理，不是 shader driver 编译或真实大场景的秒数。原件 `m6-native-descriptor-repeat.json`。

### 端到端对照（不含 compute 诊断等待候选）

`m6-final-*-{D1,A4,A5,D2}`：对照仅含 U1 `3b5d38dde351`，候选 `512104aa3a1d` 含 U3，GTX 1650 Ti、原 Cooked Bistro/Dungeon、1080p 同效果；新 Document、OS/驱动缓存未清。每侧每场 128 个完整 GPU 样本；CPU 取普通窗口实际提交帧，边界偶有多 1 帧。所有运行真实就绪、无页面错误且释放后 live bytes 归零。

| 指标 | Bistro：对照 → 当前 | Dungeon：对照 → 当前 |
| --- | ---: | ---: |
| 从导航到首 GPU 完成，两腿 | 21.49/21.58 → 20.53/21.14 s | 8.26/7.84 → 10.15/7.68 s |
| 到首完整材质，两腿 | 39.88/40.57 → 38.76/40.35 s | 12.06/12.08 → 15.53/11.54 s |
| 到完整视角就绪，两腿 | 56.65/56.20 → 55.25/55.83 s | 12.12/12.13 → 15.69/11.63 s |
| 普通提交帧 CPU P50 / P95 | 2.135/3.600 → 1.990/3.330 ms | 2.145/3.610 → 2.330/3.660 ms |
| Warm GPU union P50 / P95 | 14.615/15.139 → 14.549/14.942 ms | 10.748/11.469 → 10.682/11.076 ms |

Bistro 暖帧 CPU 改善约 0.15 ms，但已对齐的实际 graph encode `scope 14` P50 只从 `1.495` 至 `1.475 ms`；不将整帧收益都归到三处小优化。Dungeon D1 从初始化至 asset attach 本身较慢，且 `initializeReady → firstGPU` 也较差，不删掉该腿。PSO 完成计数每腿 Bistro `154`、Dungeon `99`，账本峰值 Bistro 在 `793–795 MB`、Dungeon `387,642,681 B` 不变量级，未测驱动物理 VRAM。两个输入 release 都无可选 startup index；未重 Cook，不给这个路径套用启动索引加速结论。

完整 Dungeon（798 placements）额外 oracle 首次为旧路径缺 fixture（HTTP 404，保留 `final-asset-release-dungeon.json`）。用现有基础 Dungeon 发布 `eb5447d4ea16…` 建本地 junction 后 `final-asset-release-dungeon-mounted.json` 通过，无页面错误，原件仍列出 15 条网络取消；不把它并入上面 1080p 性能。其余 `queue-ordered-scratch`、`framegraph-lifecycle`、`multi-view`、`native-surface-frontend-production`、`streaming-vt-feedback`、`sssr-phase12-production` 全通过。

### 复审后再试的冷编译候选

`m6-final-*-E1/E2` 让 Native compute PSO 直接开始，只有失败后取 WGSL diagnostics；设备布局 error scope 与管线都成功才发布。新鲜构建、74 项合同（含成功不等诊断、scope 仍能阻止发布、真实 driver failure 诊断的 fake device 分支）与两组 GPU oracle 通过，但不保留生产变更：Bistro 首完整材质 `38.19/41.91 s`、完整视角 `56.94/60.97 s`，相对 D1/D2 没有重复改善，后者出现明显回退。没有删坏结果，也没有把 Dungeon 的单场改善拿来抵销。恢复原诊断顺序，只保留已验证的 U1 和 U3 小项。

## 收尾裁决：未达标

1. **设计与架构**：范围符合 M6，保持原 PSO / Renderer / FrameGraph / ScenePublication 唯一 owner、现有 submit/abort、Cooked ABI 与画质。软水位已交付；CPU/发布只完成局部去重；首屏没有留下可复现端到端提速的实现，不能说原设计完整交付。
2. **正确性与生命周期**：保留版本新鲜 `build:test`、生产 `build`、73 项定向合同。结合上面的 GPU 真机压力、完整 Dungeon、两场实景到达所有就绪门槛与释放账本，已改范围通过；不是跨硬件、驱动物理内存或完整森林资格。
3. **性能**：压力纹理回收和同描述 CPU 工作减少成立。Bistro 有小幅首屏及普通提交 CPU 改善，但 Dungeon 未重复通过，graph encode 只小幅波动，真实完整材质/首次就绪尚无跨两场可复现收益，不宣布 M6 完成。

下一切片不再试无因果的 PSO 调度重排：以当前两个原包固定发布输入，记录同一粗层集合的 source op、read/codec、admission、真实 Native program identity/compile 和完整提交时间。优先攻实际串行临界段，直到两场同场景对照的首 GPU、完整材质、完整视角和稳定 CPU 没有未解释回退。大场景/多 View 发布仍按相同工作量补性能资格，而不拿 798 placement 正确性通过当收益。

## U4 · Cooked 依赖准备重叠

实现 [U4](../design/eengine-v6-m6-startup-frame-resources-2026-11.md#u4先移除-cooked-准备的真实串行依赖)：同一 Model task 同时开始 shared geometry descriptor 与原有序材质准备；任何一边失败都中止当前 task，先释放本 task 的 geometry 引用（不能取消其他读者），再等本 task 的 material 链停止。所有 material leases 仍由原 `release` 归还。原 `readPages` 同批一次通过 locator resolver 解析索引，按页序和原用途交给 `CookedAssetPreparation::readGeometry`。不缩粗层可见集合、区分 render 与 query、保留原完整 Model 粗层和 Renderer 上屏门槛。没有引入后备 renderer、额外 submit 或修改 Cooked ABI。

GTX 1650 Ti、1080p 默认效果 A/B/B/A，对照 `512104aa3a1d`，候选 `8897058595e4`，新 Document，OS/driver cache 未清。原件 `closure-{bistro,dungeon}-{A1,B1,B2,A2}`，以下各侧两腿平均 wall time（非 GPU scope 累计）：

| 导航或阶段用时 | Bistro 对照 → 候选 | Dungeon 对照 → 候选 |
| --- | ---: | ---: |
| Publication admission 单阶段 | 5.266 → 4.876 s | 1.125 → 1.086 s |
| 首个 GPU 完成 | 20.748 → 20.372 s | 8.231 → 7.738 s |
| 首完整材质 GPU 完成 | 39.336 → 38.524 s | 11.873 → 11.520 s |
| 首视角完整就绪 | 55.093 → 53.921 s | 11.995 → 11.596 s |

两场各自首机位的 admitted Models 数、最终实例行数、管线完成数相等（Bistro 839／1591／154，Dungeon 807／842／99）；不是逐页序列重放。无页面错误、Wanted 缺页归零、释放后 live bytes 为零。Bistro Native 材质准备阶段并未同比提速，整链差值不独占归因于哪一个新重叠点。Bistro 暖帧 CPU P50/P95 `1.850/2.725 → 1.805/2.600 ms`。Dungeon 首轮 64 帧 `1.905/3.275 → 2.415/3.910 ms`，失败信号保留；再用同一版本/资产每腿 192 完整 GPU 样本 ABBA（`closure-long-dungeon-*`），CPU `1.955/3.455 → 1.985/3.560 ms`，GPU `10.617/11.141 → 10.682/11.141 ms`，两组单腿 CPU 分位区间重叠，早期大回退未稳定复现。长窗口补测也同向确认首 GPU、完整材质与就绪更早，不能据此声称 Dungeon 稳定帧提速。

**正确性**：新鲜 `build:test`、生产 `build`、31 个资产 range / startup / 场景发布合同及真机 `asset-release-dungeon`（基础包 798 placements）、`native-surface-frontend-production`、`multi-view`、`streaming-vt-feedback` 通过。资产原件复用上节 junction，未重新 Cook；压测和失败历史保留。该切片可保留；没有证明大规模多 View 发布 CPU 或 driver 冷编译本身有稳定收益，不把整 M6 标为已收尾。下一步若继续追大幅首屏压缩，先拿到同一组实际 Native program 身份、每批 G/Q/材质等待与 driver 编译时间；只有能删掉重复真实编译或跨入场关键链时再切生产。

## V6 整合：Release 定向准入

`AssetRelease` 复用 `CookedAssetCredit` 替换广播唤醒；相同四槽/64 MiB、30 s deadline，槽位覆盖获取至认证。`location`、`locations` 共用前缀认证和 LRU，`readMany` 批量定位后仍逐 blob 验证，并保持原逻辑顺序和 gap/overfetch 上界。取消单一 locator waiter 不使共享读取失效；关闭 Release 会取消整条前沿，已准入工作在 finally 归还，排队不占内存 credit。没有新缓存、GPU owner 或提交。定向合同 12/12，包括四槽饱和、关闭后零等待/零在途字节、取消重试、同页认证和裁剪容量。首次 3 个 activation 失败为缺本地测试 cooker，可用既有同 ABI 工具，配置后通过，未重 Cook 场景资产。

同时含已提交 M4 投影优化的候选，相对整体 `8d267cfd`，原包 1080p ABBA，各腿 128 个完整 timestamp：Bistro 完整视角 `63.37/62.04 → 61.04/59.25 s`；Dungeon `11.11/17.79 → 11.10/10.50 s`，后侧基线从导航到首 GPU 偏慢，不用均值放大收益。Bistro 首 GPU `23.67/22.41 → 24.87/21.03 s`，并非每腿更快；完整材质 `45.63/44.23 → 45.71/42.70 s`。Dungeon 首 GPU `7.51/13.97 → 7.40/6.89 s`，完整材质 `11.05/17.59 → 10.98/10.37 s`。PSO 数未减（154/99），完整材质冷编译和多 View CPU 资格仍未取得。此对照不能单独归因给 Release 调度；只保留可证的队列减负与相同资源上界，不把 M6 判为整体达标。原件 `.local/validation/v6-convergence/range-*`。
