---
state: current
verifies:
  files:
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/VirtualTextureFeedback.ts
    - engine/src/assets/codec/CookedAssetPreparation.ts
    - engine/src/gpu/GeometryPageStreamingRuntime.ts
    - engine/src/render/vsm/VsmGeneration.ts
    - engine/src/render/vsm/VsmInvalidationPass.ts
    - engine/src/render/vsm/VsmDepthBoundsPass.ts
    - engine/src/shaders/vsm_caster_invalidation.ts
    - engine/src/shaders/vsm_spatial_coverage.ts
    - engine/src/shaders/vsm_page_commit.ts
    - engine/src/shaders/vsm_prepared_raster.ts
    - engine/src/shaders/vsm_geometry.ts
    - engine/src/gpu/GpuVsmGeometryAbi.ts
    - engine/src/render/vsm/VsmGeometryRaster.ts
    - engine/src/render/program/FrameProgramLowering.ts
---

# V6 M4：VT 多页流式与 VSM 精确失效

从 [M5 收尾](../implementation/eengine-v6-m5-screen-space-weather-execution-2026-11.md#收尾复审)进入。目标是保留 M2 的采样与阴影画质策略，减少流式发布和局部阴影变化的无关工作。不是历史审计里同名的 Sun 重构，不改 Cooked schema、GI、SSR/AO 或全局 CPU 编码器。

[V6 粗路线](eengine-v6-m1-native-temporal-post-sky-2026-11.md#11-全引擎性能审计结论与-v6-六模块粗路线)的 VT 8～16× 预估以每帧单页为前提；M4 接手时 V5 已能多页读与发布。本单元从该真实基线减少 atlas copy 和 padding，不调大读取/发布预算来冒充吞吐收益。VSM 复用不变的缓存深度编码；仅在下述有界 profile 下延迟重画并保留损伤，不按当前相机永久免除失效。同一 ready 页未来可被另一深度或 View 采样，只检查本帧可见接收面没有足够证明。没有引入每页 receiver Z cache。

## 两个生产边界

1. **VT：先收敛物理 atlas copy。** `VirtualTextureResidency` 已做多页读、共享 upload staging 和表行合并；bootstrap 与细页流送仍逐物理页 copy。优先在各自既有的发布边界内合并同图集、同 layer、同行且槽位连续的完整物理页，不搬槽、不等相邻页到齐、不跨页表依赖。单页由同一编码流程处理。先写全部 texel 再发布映射；submit 后更新 slot/代次，abort 恢复逻辑映射并沿现有 lease/重取策略重试；先保原接纳预算和逐页优先级，不因预测节省扩大批量。
2. **VSM：优化已有局部失效，不重新实现。** `VsmDepthBoundsPass` 已记录 caster 快照和旧、新光空间 damage，`vsm_caster_invalidation` 已对 clip/mip/gutter 判交并撤销受影响的 ready 页，支持 coverage、VG influence 和异常全脏。先分别量化全 caster 比较、coverage 重建和 `resident slots × damage records` 扫描；尤其检查 active count 改变触发重建深度域的放大。只有旧、新身份可完整映射且深度编码不变时才减少失效；sun/projection/device epoch、深度范围扩大或缺事实继续走现有完整失效。沿原 dirty 产品到 allocation/raster/commit 保留唯一 writer，不建第二套 atlas。

## 成本与止损

实施选择：VT 每个已有事务只重排 copy，不重排 slot 保留、页优先级或映射提交；每个连续段以总行宽对齐 256 B，天然不超过原逐页对齐总和。VSM 保持已验证的 WGSL damage/publish/dirty 算法。在实例拓扑变化帧用已发布的 CPU active-slot 列表建立紧凑的 `新 ordinal → 旧 ordinal` 和移除列表，在原 bounds dispatch 对齐快照。普通字段变化仍原地比较，不上传索引、不复制快照。不按物理 slot 高水位分配；临时增加 `4 B × (当前实例 + 已移除实例)` 和一组候选快照，前一组经 fence 退休。零局部变化不增加 GPU pass，局部增删仅在深度编码不变时避免全域撤销。旧/new damage 仍交给原页流水线，未移植另一套阴影算法。

- VT 连续段 `n` 页最多省 `n−1` 次 copy，物理覆盖与解码 bytes 不变；0/50/100% 成对连续页约可减少 0/25/50% copy，最坏无连续页，不额外分配 GPU 产品。合并后 padded staging 必须重新核算：若行对齐/重排 CPU 成本抵消 copy 收益，不启用该候选。分别测冷→暖、镜头返回与 slot churn；不拿暖帧无上传结论替代流式成本。
- VSM 拓扑帧的 CPU remap 为 `O(旧实例 + 当前实例)`，GPU bounds 上界是 `当前实例 + 移除实例`，每元素最多一个 48 B damage record；另有两只读 binding 与候选快照 `192 B × max(1, 当前实例)`，其余 pass 数不增加。驻留页最坏仍 `resident slots × damage records`。以旧全脏重画为 100%，新脏页占 0/50/100% 时最多省 100/50/0% 重画（不是帧时），需扣除 CPU remap、上传与扫描；无拓扑变化不分配候选快照或上传 remap。满域时最多承担原全脏工作和上述 remap 成本，保留深度扩展和异常时完整失效，不建双 atlas。

### 复审：硬件裁剪只拉取当前顶点

`VsmGeometryRaster` 的光栅阶段已经有 `clip-distances` profile。`emit_triangles` 继续用当前 SAT 生成 meshlet 页支持并统计真实交集；在硬件 profile 中，页支持产生的额外候选可直接交由四个原 page+gutter clip plane 拒绝，无须每个顶点重拉三个位置再重复 SAT。四个半空间的交集就是原矩形，Z 仍由硬件裁剪；保持同一 winding、透过 MASK 的 flat triangle identity 与原采样梯度。软件多边形 profile 仍用原 SAT 和逐边裁剪，不降级为片元 discard。

Cost Card：每个硬件候选的三次 vertex invocation 各由 3 次位置 pull/transform 减为 1 次，共省 6 次 resident position pull + transform，并去掉 3 次 SAT；不加 storage、带宽、绑定、pass、同步或 PSO 变体。代价是所有候选都进入原硬件 clip stage；假阳性占 0/50/100% 时额外进入裁剪的三角形分别为 0/0.5/1 倍候选数。盈亏取决于省下的 vertex 工作是否大于额外裁剪（和非常窄边界的浮点差异必须实测验证）；候选为零时无收益也无新增调度。用现有两种 profile 的 atlas oracle 和实景重画验证，不通过不保留。

### VG 发布帧：先缩小每个 meshlet 的 SAT 搜索域

复用 `ShadowMeshletBounds` 的保守 light XY。在 `prepare_source` 的现有 128 lanes 里并行生成该 meshlet 的保守页位图，写现有 chunk 的 `VsmSourcePages`；`emit_triangles` 只在 set bits 上运行完全相同的 SAT，再原位发布原精确 support，保持所有 raster consumers 不变。使用原 admission rectangle、同一失败处理；额外宽化 broad phase，不能因 FP32 误差漏掉 SAT 的保守接受域。

Cost Card：容量和 dispatch 数不变；每个已入选 meshlet 一次 `dirty pages` 简单 AABB 比较（不同 lanes 按 32 页一组）、每 32 页一个 mask word 写入，128 lanes 读取这一小段共同存储。`prepare_source` 新增 1 个 storage binding、8 B workgroup 状态、每非空 word 一个 workgroup atomic 和一次显式 barrier；后续 exact support 原位覆盖。不再用串行首次命中查询。遍历 set bits 替代每 triangle 扫全部脏页：若 overlap 密度 0/50/100%，最多省 100/50/0% 的 triangle SAT/页计算，扣除一轮 broad phase、位图读写与工作组同步。预计只在高页数且 meshlet 投影小的场景有收益；最坏宽覆盖或少三角形时无剪枝且多一轮扫描。不另加缓冲或额外 submission，实景重放同等相交数作为保留条件。

### 接收面深度：候选与止损

Point 与 PCF 可以使用 `max(old/new changed depth)` 和 **所有实际比较位置** 的 reference 下界证明 changed samples 不成为 blocker。不能从相机 depth 直接得到 reference：实际 opaque 用 winner 几何重建位置/法线；坡度项 `normal.xy / normal.z` 可达近切平面极值，每个 clip/实际 mip 使用不同 world texel，且硬件内页、跨 gutter、粗 fallback 与 clip blend 均须计入。PCSS 先混合四份 raw depth 再找 blocker；一个变化角点在 reference 以下也能改变插值后的 blocker 与 penumbra，因此不能套用此证明。透明、雾和多 View 必须各有完整证明，否则保守重画。

优先考虑按既有 slot owner 持久保留 4 B 的未处理 reverse-Z 上界、配合当前接收范围；在相同完整身份下合并多次损伤（max），提交后才清该 slot；复用、滚动、深度域/epoch 改变仍沿原 reset。备选一是分配前按实际 receiver 比较下界归约：1920×1080 最坏需要 207 万次额外 receiver 几何/斜率判定、逐端点及 tap support 归约、每虚拟页至少 4 B，加 slot debt 整合和阶段依赖；不能把当前 PCSS `receiverMinimumDepth`（实际存 blur）用作该值。备选二是读取附带 debt 的 descriptor 后逐采样检查：不用预先归约，但要改全部消费者及 query/fallback/transition，有每采样常态税；不能按单个像素通过就保留其他消费者的旧页。若没有安全完整 profile，不切生产，清楚标为原设计未交付。

#### 有界 opaque profile：场景接收物深度包络

不把相机可见性作为证明。复用 spatial coverage producer，在实例/投影变化时归约所有正式 opaque 接收实例在光空间的保守最远 Z（取 AABB 支持值，含浮点误差）；每级 fine page 由实际 texel 尺度和原 point/PCF 坡度阈值推导最坏 reference 位移。只在单 View、无透明/体积雾、非诊断、point 或具备四 texel gutter 的 stable-PCF 时尝试；coarse、PCSS 和未知/无效输入一律保守。`light_view` 的 Z 沿光行进方向，reverse Z 下 blocker 在较小 Z；所有接收物的 `z ≤ farthest`。单位法线的 `|n.z| < 1e-4` 时原采样梯度为零，否则每轴斜率绝对值保守取 `10002`。Point 最近中心 L1 位移不超过 1 texel；原 Castano 4/9 组 tap 的全部比较中心 L1 位移不超过 6 texels，四 texel gutter 承接所有读取。Clip blend 两端各按其 page world 尺度检查；coarse 不记债务。原 bias 非负，只会把比较推向更容易受证明覆盖的一侧。

对既有 fine 页的旧、新 XY/gutter 命中收集最近 Z；只有 `casterMin > receiverFar + maxL1Offset × maxSlope × worldTexel + numericMargin` 才保留旧页，故所有可能因该 damage 改变的深度比较都仍为 lit；其他 tap 的结果不变。用未采样的页表 word 保存累积的最近损伤 Z（单调编码整数，`0` 表示无债务），量化 cache depth 不因证明改动。新损伤取更近界；接收域改变时，同一失效 dispatch 在采样前重测旧债务；退出资格、深度编码改变或无法证明则按原路径转 dirty。淘汰/epoch 换身份时清零，成功 raster commit 同样清零。镜头不是包络的依赖；窗口滚动重新检查仍在域内的债务，离窗页原逻辑退休，任何镜头下都不能仅凭上一帧看见什么跳过重画。

成本：无新 atlas、无逐像素分类与新 dispatch；每个接收物至多一次 workgroup atomic max，组末最多一次全局 max 和一次全局 validity OR，原 48 B caster damage record 与原页表 4 B 空字段继续原尺寸，失效 pass 多读两个已有 buffer。最坏全 scene 包络和最陡斜率导致零跳过，变化帧增加接收包络和损伤合并成本。命中 0/50/100% 时可省 0/50/100% 被证明可延迟的候选页重画，扣除归约及逐损伤扫描；首个不能证明的 damage 即回原 dirty，不继续合并。无 per-consumer 冷热路径或额外提交，不把该范围冒称为 PCSS 或逐可见像素证明。

## 剩余验收与实施顺序

### V6 整合候选：选中页直接发布光栅投影（Q0）

冻结 `8d267cfd` 后，Bistro 原包 Tavern-Front 往返 768 个完整样本中，VSM raster P95 为 55.25 ms，最重一次 raster 74.38 ms、同帧 prepare 15.34 ms。固定发布首帧 870 万候选中有 792 万次保守 SAT 相交，不先改变 damage、几何 cut 或重画预算。原 vertex、MASK fragment 和 SAT 各自用同一选中页解码 clip/mip、计算 cell，光栅还反复从 slot 求 atlas 原点。复用 GPU residency 的 `publish_dirty` 作为一次投影生产者。32 B 选中页记录的两个无生产读者字段改为 FP32 cell 与 16+16 位 atlas texel 原点（含 gutter；8192 上限）；其余身份/世界坐标字段仍在原偏移。光栅保留原浮点运算顺序，commit、clear、几何域仍读取原身份；不改持久页表和 Cooked ABI。

**Cost Card。** 每选中页新增一次 clip/mip 解码、cell 除法和 atlas slot 除/余及两轴整数映射；现有记录写入大小不变。每次页矩形或投影查询少一次 clip/mip 解码与 cell 除法；光栅投影再少一次 slot 除/余和 origin 重建，改为从同一记录读取 cell 和解包 origin。无新采样、原子、barrier、dispatch、CPU 编码或驻留字节。每页平均使用 `N=1/2/大量` 时，计算复用比例约为 `0/50/100%`；无选中页不增加实际计算，极少消费者时新增算术难以摊销。用双裁剪 GPU oracle、固定发布及自然长尾验证；本地执行组织，不是新阴影算法移植。

**U3a · 先建立同一实景工作量。** 在 Bistro 原 Cooked、原生 1080p、相同效果/容量上固定长程机位路径：冷启动原机位 → 进入未覆盖街段 → 驻留压力段 → 返回原机位。帧序号绑定机位，不把每个窗口重置到起点；测量阶段不做改变驻留的预热。分别运行自然流送（看真实收敛和自由运动长尾）和固定发布序列（看因果）；后者复用现有重放接口，按相同 Product/page 事件比较，不把诊断读回间隔算生产帧时。Native 配置下如果路径未发生 VT 真淘汰，不算压力通过；受限容量实验另列，对照两版容量一致，不冒充默认生产结果。每段要记录到相同目标 Mip 的已提交帧数和实际耗时、实际 Wanted/Used 缺页、真实淘汰/重载、copy 与峰值，不能只靠 mip 范围或首个清晰像素。Bistro 为长尾主场景；Dungeon 用于无压力回归。

**U3b · VT 先查延迟在哪一段，再动队列。** 按同一页和视图代次连接 `Wanted accepted → read admitted → 经认证 lease ready → atlas/页表提交 → GPU 确认目标 mip`，把等待分别归给反馈、物理槽/credit、range IO/解码、ready 积压或发布。源码显示每源/mip 每批最多 16 页，最多 8 个 batch；已交付页直到提交/丢弃才释放 `remaining`，所以「已完成读」有可能继续占用 batch 名额，但尚未证明 Bistro 受它限制。若确认读槽被 ready 队列占住，首选分离传输完成与 lease 退休：保持总挂起页数、ready bytes、保留物理槽、取消及优先级上界，由现有 `VirtualTextureResidency`/`CookedAssetPreparation` 负责，不另建预取缓存。若饱和的是发布预算才看 staging/copy 的实际 headroom；若饱和的是 IO/credit，先从已有 range 合并和解码交付入手，不盲目提页上限。成本卡的上界是保持同一页数/字节与 physical 保护，仅重叠实际原本串行的等待；无等待重叠则零收益，若 ready 峰值、无用解码或淘汰抖动扩大则不采用。

**U3c · VSM 先验证剩余的重画放大，不再优先削 SAT。** 已知短重放中 `~8.4M` 候选里 `~7.9M` 为真正相交，准备阶段已有实测收益。延长重放并在自然路径记录同一虚拟影页身份在相邻 VG 发布后的重复失效/重画，另记每页真实交集和 atlas raster 时间。若重复重画主导，评估复用现有 `GeometryPageStreamingRuntime` 的有界同区域发布组织：不得推迟首个可见页或突破已有最大等待/容量，必须同时降低尾部和保持几何/纹理收敛。若损伤包围太宽，优先检查是否由独立 VG 变化区域合并成大 AABB 导致；只有等资产/等发布且能测出脏页减少，才细化损伤表示。若真实绘制占主导，不把“接收深度更精确”当默认解法：先用现有单 View opaque profile 量化保守包络可排除的页；零命中不扩到每像素或 PCSS，现有 PCSS 反例与未覆盖 profile 的保守路径继续成立。新调度/细化的 Cost Card 必须算最坏增量记录、排序/扫描、峰值驻留和额外排队；不以阉割光栅工作或减画质换 P95。

**U3c · 光栅页序号查询。** 自然流送的选中页记录未显示相邻帧重复重画占主导。先不改发布时序或 damage 表示：`emit_triangles` 用 `VsmSourcePages` 原计数字存放两 word 一组的非空索引；实际页数仍在工作组计算，照旧发布到 `prepared.reserved` 和候选计数。光栅按原位图顺序定位第 `rank` 个页，跳过空组；三角形顺序/页身份、SAT、MASK、双裁剪和提交不变。2048 页上限对应 64 words/32 组，不缩容量；奇数 word 数处理末尾单 word。

Cost Card：无新增字节、binding、dispatch、atomics、barriers 或永久状态。已有 128-lane `emit_triangles` 每个有效 source 的最终写入 lane 多做至多 64 次空值判定和位合并；每次 vertex 查询多读 4 B 目录和每个访问组一次低位定位，按需读取组内最多 8 B。若到目标前的空组比例为 0/50/100%，可避开约 0/50/100% 对应空组的位图字加载与 `popcount`（至少仍读目标组）；满覆盖时没有跳过且多目录/循环成本。适用范围由相同页/三角形工作量和 GPU atlas oracle 裁定，不凭计数承诺帧时，也不宣称去掉了真正的重画工作。

**验收裁决。** 预先分开三项：生产实现正确且资源/abort 完整；自然流送与固定发布的 P50/P95、超 30/50/100 ms 帧数及收敛均有同条件证据；原 `8–16×` 指标单独裁决。该倍数属于旧单页起点，当前证据不能证明相对多页基线达成；新的可交付目标应优先用「相同请求/相同精度下达到目标 Mip 的时间和帧数、Bistro 流送 P95/长尾、无稳态和内存回退」描述，具体数字等长路径基线后再提请确认，不擅自改成已达标。只在有可解释净收益且没有新增失效的候选上做生产切换，结果记入现有执行记录，停在 M4→M6 边界。

已有来源起点为 [V5 VT](eengine-v5-vt-rdo-bc-streaming-2026-11.md) 与 [Directional VSM](eengine-vsm-quality-2026-10.md) 的 LibVT、Timberdoodle 与本地实现；既有算法继续复用，新的局部失效内核选型需核对完整固定源码及 LICENSE、能力与接受/拒绝条件后再写入[账本](../porting/renderer.md)。入口设计不声称已经移植或承诺帧时。执行见 [M4 执行](../implementation/eengine-v6-m4-vt-vsm-locality-execution-2026-11.md)。
