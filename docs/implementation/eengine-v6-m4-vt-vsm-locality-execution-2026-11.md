---
state: current
verifies:
  files:
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/render/vsm/VsmGeneration.ts
    - engine/src/render/vsm/VsmInvalidationPass.ts
    - engine/src/render/vsm/VsmDepthBoundsPass.ts
    - engine/src/shaders/vsm_depth_bounds.ts
    - engine/src/shaders/vsm_caster_invalidation.ts
    - engine/src/shaders/vsm_spatial_coverage.ts
    - engine/src/shaders/vsm_page_commit.ts
    - engine/src/shaders/vsm_prepared_raster.ts
    - engine/src/shaders/vsm_geometry.ts
    - engine/src/gpu/GpuVsmGeometryAbi.ts
    - engine/src/render/vsm/VsmGeometryRaster.ts
    - engine/src/render/program/FrameProgramLowering.ts
---

# V6 M4 执行入口

[设计与 Cost Cards](../design/eengine-v6-m4-vt-vsm-locality-2026-11.md) · [复用与来源](../porting/renderer.md#v6-m4-vt-vsm-20261119)。生产边界与实测裁决见[本轮 Bistro 往返与光栅复测](#bistro-往返与光栅复测)，不进入 M6。

1. **VT U1**：`bootstrap` 和 `encodeUploads` 共用 `encodeAtlasUploads`。只合并同发布批、同 atlas/layer/行的连续物理槽。保留逐页接纳、优先级、独占 lease、先 texel 后页表、旧槽隔离与 abort/refetch；staging 仍受帧、live bytes 和设备单 buffer 限制。没有资产改动、额外 submit 或独立 copy queue。
2. **VSM U2**：`RendererCore` 将当前 `GpuScene` active slot 域交给 `VsmDepthBoundsPass`；按物理 slot 映射旧 ordinal，旧域被移除的 caster 仍产生 old damage。同槽 lifetime 变化仍由原 `caster_changed` 比对。候选快照随帧提交，abort 恢复，旧快照经 fence 退休；同 Scene 仅首 View 生产损伤与 coverage。保留原 caster 与 VG influence 域、MASK、gutter、深度扩展以及 allocation/raster/commit。未改画质档、未新增 GPU pass 或生产读回。
3. **U3**：原 Cooked 的 Bistro 和 Dungeon 已在真实 Renderer 上跑完对照。稳态无明显回退；Bistro 新几何发布时存在阴影重画长尾，和稳态分开记账。

## 开工基线

- **VT**：GTX 1650 Ti，Bistro 原 Cooked、原生 1080p，生产源码 `41af27ba6987`，冷 Document 至默认机位收敛。仅诊断 `--trace-vt-copies` 观测到 `1,957` 个 144×144 atlas copy；按同一已完成 encoder、同 atlas/layer/行计算紧邻段，几何上可收成 `458` 段（最多少 `76.6%` copy）。累计 padded staging 求和 `51.60 → 40.46 MiB` 是布局上界推算，不是峰值或实测提速；实现还须遵守每次实际发布边界。原件 `.local/validation/v6-m4/bistro-vt-cold/raw.json`，无页面错误，退出 live bytes 为零。M5 暖视图只有已驻留工作，不能代作流送对照。
- **VSM**：`vsm-local-invalidation` 在真实 GPU 通过 2,889 项断言，覆盖旧/新包围盒、gutter、MASK、稳定/扩展深度域、VG influence 和中止/扩容重试。源码显示 active count 变化仍触发整体深度范围 reset，变化帧全量 caster/coverage 工作及每驻留 slot 的 damage 线性查找则需要定位各自成本。原件 `.local/validation/v6-m4/vsm-local-invalidation.json`；未拿小夹具的正确性宣称场景提速。

## 已验证的工作量

- `build:test`、生产 `build`、VT residency 单测 11 项通过；当前源码 `500e4eb1ca6d` 的 `virtual-texture-atlas-upload`、`vsm-local-invalidation`、`vsm-resident-raster` 通过。VT 固定 24 页 `24 → 15` copies，BC7/BC4/R8 逐字节一致，隔离槽、行层边界与 abort/retry 不污染。首轮失败是浏览器断言 shim 无 `assert.rejects`，改成显式判断 rejection 后复测，保留原 JSON。
- VSM GPU oracle 4,089 项页断言：真实 active-slot 域增删、同数换序、跨 workgroup 移除及中止；已编码深度不变时，单 caster 增、删分别撤销 `38 / 80` 处原 ready 页（旧 count reset 撤销 80），实际覆盖与 dirty membership 由 CPU 几何 oracle 对照。新增 caster 超旧深度域时仍全部撤销。验证原 MASK、VG influence 与 resize/reset，原件 `final-vsm-local-invalidation-topology.json`。`vsm-n3`、`streaming-vt-feedback`、`m2-surface-directional-vt` 也在 `500e4eb1ca6d` 通过；不是整链多 View、设备切换或长程返回机位的正式验收。
- Bistro 冷启动 copy 诊断：M5 `1,957` 页/`1,957` copies/`51.60 MiB` 累计 padded staging，M4 `1,955` 页/`652` copies/`41.70 MiB`（`final-bistro-vt-cold`），约少 `66.7%` copies 和 `19.2%` 累计 padded staging。请求数差 2；记录的 staging 峰值仍均为 `5.22 MiB`。首次机位两版 Wanted 缺页均为零、目标和实际 mip 范围均为 `0…5`；预热小范围运动组前后采样点也无缺页，但没有覆盖淘汰压力下的长程返回。未验证粗路线的 `8–16×` 收敛吞吐；这轮收益是更少上传命令，不是等请求集提速。
- 额外运行的 `vsm-quality-contract` 未通过：当前 `HEAD` 的 fixture 已引用三份退休 shader（`hierarchical_work_generation`、`virtual_geometry_work`、`native_visibility`），浏览器模块加载 404、尚未进入断言。保留 `final-vsm-quality-contract-verified.json` 失败原件，不为运行旧 fixture 恢复生产 owner；本轮局部语义由上面的现役 GPU oracle 验证。

## 整链对照与未闭项

GTX 1650 Ti，原生 1080p，原 Cooked release 与默认效果、同一镜头路径；A 为 M5 源码 `41af27ba6987`，B 为 M4 `500e4eb1ca6d`。每组 ABBA、每腿 96 个完整 GPU 样本。GPU 帧时取 production union，不相加各 scope 的分位数。

| 场景 / 窗口 | GPU P50，A → B | GPU P95，A → B |
| --- | ---: | ---: |
| Dungeon，首次就绪后运动 | 11.928 → 11.928 ms | 13.566 → 13.435 ms |
| Bistro，同路径两圈预热，计时无新几何页发布 | 15.598 → 15.598 ms | 17.564 → 17.302 ms |
| Bistro，首次就绪后运动 | 15.532 → 15.729 ms | 16.843 → 109.773 ms |

Bistro 未预热组只有 B1 计时内还有几何流送：发布 511 页，39/96 帧超过 30 ms；同窗 B1 P95 为 112.787 ms，主要是 `VsmAtlasRasterPass` 与 `VsmGeometryRaster`，不是 bounds 时间。预热组各腿发布 0 几何页，不覆盖这条路径，也不证明 refinement 状态标志完全收敛。

单独打开 `--vsm-headers` 复测，M5 与 M4 都重现长尾：各自发布 292/470 几何页，20/34 个发布帧，VSM 实际选中分别为 41–327 / 30–497 页，等于该帧 caster damage 撤销的页数，无 pending 或 CPU `fullInvalidation`。只看两版都有的近似工作量区段（14–16 几何页发布、47–107 影页选中；16/18 个样本），GPU Union P50 为 `106.037 → 106.234 ms`，atlas raster P50 为 `74.121 → 73.204 ms`。这是既有 VG 发布引起的阴影重画成本，不是 M4 才出现，也不是 M4 的拓扑 remap 正在运行。抽样区段并非同页身份、同三角形数量的配对，不能借此排除 M4 影响发布时序，也不拿带计数读回的帧时替换正式配对。

原件在 `.local/validation/v6-m4/`，含 `final-*`、`stable-bistro-*`、`diagnostic-bistro-*`、GPU oracle 与截图。本次场景无页面错误、退出账本 live bytes 为零；Bistro A/B 预热组和 Dungeon 候选截图做了目视抽查，不是逐像素/时序画质对照。余项：按相同 VG 发布序列分离重画范围与 triangle/page raster 成本，验证冷/运动流送窗口；量化有淘汰时的 VT 完整细 mip 收敛及返回代价。不能以暖帧通过抵销长尾，也不应在没有等价证明时用新缓存或减少应画页。正式跨设备、跨 View 与全套集成资格仍未完成。

## 复审与继续重构

- **架构裁决**：保留 VT 多页发布、VSM Scene 唯一 writer、GPU 闭合调度和两条裁剪能力路径；不新增页级历史、同帧读回、第二次 frame submit 或更低质量档。粗计划的按 receiver Z 跳过跨帧页失效未完成；当前 ready 页会跨帧、多 View 复用，不能直接以本帧接收面不相交证明旧页在后续仍正确。
- **修复 correctness**：`LightBounds` 按 `GeometryPending` 判定 caster 是否有效，但旧 `caster_changed` 漏比较该位。当同槽、同资源 stamp 仅切换 pending 时，旧影页不脏。新真实 GPU 断言在 `500e4eb1ca6d` 复现 stale ready (`review-vsm-pending-negative.json`)；加位后 pending/ready 双向变化、原增删/MASK/gutter/abort 通过，共 4,569 项页断言 (`review-final-vsm-local-invalidation.json`)。
- **保留的性能改动**：硬件 clip profile 仅拉当前角点，不在每个 vertex invocation 重算三点及 SAT。原 compute SAT、页/gutter、MASK 梯度、夹具工作计数及软件 clip 均保留。`review-final-vsm-resident-raster.json` 在真实硬件及软件 profile 对照独立 CPU 深度/覆盖，含 false candidates、镜像、MASK/梯度和失败重试；现役方向光/VT oracle、VT 合同 11 项、`build:test` 和生产 `build` 通过。`multi-view` 生产 Renderer oracle 同样通过单次提交、View 顺序、abort/retry、资源退休和设备恢复；不是 Bistro 大场景多 View 流送资格。
- **固定工作对照**：A 为 `500e4eb1ca6d`，B 为 `9af8de83ca78`。`review-fixed-{A1,B1,B2,A2}.json` 同 131 sources、同两页、同六 bins；每版每类 48 个真实 raster 样本。524 candidates / 524 hits 的 P50 `0.553 → 0.551 ms`；524 candidates / 262 hits 为 `0.282 → 0.279 ms`。输出页逐 texel 检查通过。该小夹具说明同工作不退化，但不支持大场景收益外推。
- **Bistro 重画诊断**：固定相机强制完整重画 `review-repaint-*`，每腿 48 帧，观察到同为 1,119–1,127 个选中页；A 各腿 raster P50 `82.90 / 63.37 ms`，B `56.75 / 55.71 ms`。但 VG resident set 不同，期间仍发布 5/309 和 302/321 页，不能当严格等工作对照。首次运动 `review-clip-*` 的 A/B 只有 2/39 个 VG 发布帧，也不能直接比整体 P95；以往近似窗口的 atlas 约 73 ms，本候选近似窗口约 61 ms，只作为方向信号。各腿运行无页面错误、退出 live bytes 为零。

**收尾裁决：未达标，不进 M6。** VT copy 和 VSM 拓扑页工作量收益成立；已修 correctness 并减少阴影光栅重复工作，但没有证明 `8–16×` VT 收敛，也还不能证明同一 VG 发布序列下 Bistro 运动长尾达标。下一个同模块切片应在离线验证宿主冻结/重放相同发布序列，按支持页/候选/真实交集拆开 compute 和 raster，再决定是否值得改页支持生成；不通过减少实验工作、限帧或预热来掩盖尾部。VT 淘汰/重载合同通过，实景高压往返仍未闭合。

## 固定工作复测

- **Bistro VG 重放**：原 Cooked release、1080p、默认效果、按相对提交序号移动相机。宿主通过现有 residency 事务把起始 VG 域重置到同一 1,241 个固定页，16 帧内依序发布同一 96 页、淘汰同一 12 页；核对最终驻留身份、实际发布/退休和逐帧 raster 完成。没有生产 A/B 开关。首腿旧尝试在 provider 单读批容量处中止（`closeout-replay-A1`），修改验证宿主为逐页读取、仍同帧批发布；保留失败原件。
- **实测**：各版本两腿，前 9 帧确有发布或退休，每版 18 帧。A `500e4eb1ca6d`（未改硬件顶点路径），B `9af8de83ca78`（硬件单角点），C `48b50364ee34`（增加 meshlet 页位图 broad phase）。候选 P50 `8.407 / 8.408 / 8.408 M`，真实 SAT 交集 P50 `7.888 / 7.888 / 7.889 M`，说明长尾主体是实打实的工作，不是候选被放大数倍；主要降低了无关页的**搜索成本**。B1/C1 的 16 帧 selected、source、triangle、incidence、candidate 计数逐项相同；其余腿由于影页历史/相位并非逐项一致，勿把所有腿视为逐像素配对。生产 raster 两能力 profile 的独立覆盖、MASK、梯度、分块和生命周期 oracle 通过。

| 发布/退休帧 GPU 时间 | A P50 / P95 | B P50 / P95 | C P50 / P95 |
| --- | ---: | ---: | ---: |
| GPU production union | 35.979 / 45.875 ms | 34.996 / 43.581 ms | 31.523 / 34.472 ms |
| VSM atlas raster | 15.335 / 16.384 ms | 13.435 / 15.335 ms | 13.631 / 16.253 ms |
| VSM prepare/triangle stream | 5.308 / 14.680 ms | 5.374 / 13.566 ms | 2.228 / 2.621 ms |

原件 `closeout-fixed-{A1,B1,B2,A2,C1,C2}/`。B1/C1 连失效页计数都逐帧相同，发布/退休帧 GPU union P95 `43.581 → 34.472 ms`，prepare/triangle stream P95 `13.566 → 2.556 ms`。严格检查各帧时间轴后的最终重放 `closeout-final-replay` 亦通过。同源码 Dungeon 自由运动 smoke 96 帧 `11.928 / 13.631 ms`，不是新 ABBA。固定发布诊断不是长程自由运动 FPS；计数读回仅在诊断宿主完成，未接进生产控制。各腿无页面错误且 live bytes 归零。自主流送的曾发 100 ms 级窗口未被该短重放取代。

- **VT 同请求容量压力验证**：`virtual-texture-pressure` 用真 GPU BC atlas、同 256 槽、两个各 160 个 mip0 页的固定请求域；保护尾页冷启动→首次域→换域触发 204 次淘汰→返回产生 204 次重载（含父链），最终 Wanted/Used 均到 mip0，缺页归零。ABBA 的三个阶段均约 14–15 帧，wall time 范围重叠，未达 `8–16×`；每腿含尾页总 copy `664 → 137/146`，逐帧 staging 峰值观测 A `0.90–0.93 MiB`、B `0.68–0.71 MiB`。原件 `closeout-vt-{A1,B1,B2,A2}.json`；首轮单腿 `28/20/20` 帧也保留，不把它剔除后宣称收敛提速。固定域诊断不冒充 Bistro 长程压力。
- **接收面深度未切生产**：本地 `vsm-filter-loop` 在当前 `vsm_bilinear_depth` 实测反例：单一角点 `0 → 0.5` 均低于 `0.6` reference，其余三角点保持 `0.75`，插值结果 `0.5625 → 0.6875` 使 blocker 判定翻转。只配 caster Z 上界和 receiver Z 区间的方案对 PCSS 不成立；Point/PCF 的实际采样下界、跨帧 debt 和所有消费者的资格链仍未实现。继续保守失效，不捏造等价替代。

**固定工作复测阶段裁决**：保留 VT/VSM 工作量优化和 VSM broad phase。该阶段尚欠接收面深度资格与持久损伤，接线见下节；原 VT 收敛目标与实景高压往返仍未获资格。

## 接收面深度生产闭包

- **接线**：沿首 View 的 `spatial coverage → caster invalidation → allocation/atlas → commit`，单 View opaque 的 point/stable-PCF 使用 GPU 场景接收包络、每级最坏采样坡度和 caster 旧/新深度界；未处理深度存原页表 word，不进入 sampling descriptor。新损伤合并最近界；失去资格、接收范围变化、深度域扩大或异常则在采样前按原路径标 dirty。coarse/PCSS/透明/雾/多 View 不沿用该证明。复用原 pass/容量、无额外 submit，未改缓存深度量化或任何采样档。
- **正确性**：`vsm-local-invalidation` 4,580 项断言，包括 point/stable-PCF 保留、靠近损伤的累积、接收物变动前后、双次 abort/retry、无 source 变化切 PCSS/退出资格、投影 epoch 撤销和清债。既有过滤、PCSS 插值反例、方向光、VSM demand、multi-view/恢复及 VT 真实压力 oracle、两个构建通过。设备恢复的现役宿主 contract 通过，不等于单独在 Bistro 复刻 GPU loss。最终复查原件 `debt-qualified-*`；不同源码的早期试验保留。
- **收益边界**：现有 Bistro 同 96/12 发布序列，最终 `debt-final-replay` 的变化帧 P50/P95 `31.588 / 33.227 ms`，上轮无深度延迟的两个对应窗口 `31.850 / 34.472` 和 `31.523 / 33.686 ms`。失效合计 `2,123`，对照 `2,122 / 2,120`；没有证据该场景少画页或新增稳定提速。保留先前经等工作量证明的 2.6 ms 级 triangle stream 优化，不归功于本延迟机制。单独 GPU 夹具有实际延迟页，不能外推全场景。

**新裁决**：原设计现在有安全的 point/stable-PCF 生产实现，但不是全 profile 的精确可见接收范围。原 VT `8–16×` 收敛仍未达、实景长程淘汰矩阵未闭合；不把略有波动的 Bistro 结果视为新增收益，不进入 M6。

## Bistro 往返与光栅复测

复现：`node validation/labs/architecture-reconstruction/run.mjs --scene=bistro --target="GTX 1650 Ti" --motion=round-trip --frames=768`。默认预算不变；压力两腿追加 `--vt-pool-mib=50,32,16 --trace-vt-copies`。单独归因加 `--vsm-headers` 或 `--trace-shadow-pages`，两腿探针须一致。六块各 128 帧，块间停渲染不丢相机帧，后台传输仍运行；`returnWallMs` 和扣块间停顿的 `returnMs` 均保留，不能当连续游戏 FPS。容量由验证宿主传给示例正常构造器，不在引擎加开关；压力运行要求真实淘汰、返回后重载、零缺页且确认原目标 mip、释放归零。

- **工作归因**：原 Cooked、GTX 1650 Ti、原生 1080p，围绕默认目标走约 29 m 直径的 512 帧路径，原位再停留 256 帧。默认容量往返未触发 VT 淘汰，返回后仍慢的是 VG 发布引起的 VSM raster。另以合法构造预算 `50/32/16 MiB` 触发真实 VT 淘汰。影页追踪抓到 756/768 帧及 21,057 条选中页，其中 2,428 条在已捕获的紧邻上一帧也被选中；超过 50 ms 的帧中，可与上一帧核对的 16,980 条里有 2,428 条重复（14.3%）。不据此推迟 VG 发布、扩大队列或增加跨帧缓存。追踪首轮错误原件 `round-trip-shadow-trace` 保留：读取 FrameGraph 临时 binding 时机错误，修到执行期取已解析资源后 `round-trip-pressure-baseline` 无追踪错误，忙槽掉 12 帧，不跨缺样推断重复。
- **VSM 实现与等工作量收益**：`emit_triangles` 复用原 4 B 计数字发布非空位图组；双裁剪路径按相同顺序定位原页。`round-trip-rank-fixed-{A2,B2}` 用同一宿主、同一序列 96/12 页发布/退休，起止 VG 页身份相同，16 帧的 selected、source、triangles、incidences、candidates 逐项相同。取前 9 个变动帧，Raster P50/P95 `12.976/15.335 → 12.190/14.352 ms`，GPU production union `30.409/32.244 → 29.753/31.523 ms`，compute P95 都是 `2.621 ms`。A1/B1 同向仅作辅助：影页历史有小差异，A1 期间宿主文件更新，不纳入主配对。没有少画候选、减少精度或改变片元覆盖。
- **自然流送**：相同条件的 `round-trip-rank-native-A2/B1` 各 768 个时间轴完整样本，VG 发布分别 `1,892/1,884` 页；GPU union P50/P95 `16.384/90.833 → 16.450/83.821 ms`，超过 30/50/100 ms 的帧 `196/196/13 → 191/187/1`，最慢 `115.081 → 108.855 ms`。最慢候选帧仍用 `75.891 ms` atlas raster、`15.270 ms` prepare；不是默认容量的 VT 抖动。自然发布序列不逐帧等价，不能将整场改善都归因于查页；仍有 100 ms 级峰值，不用最后稳定窗口抵销。返回截图完成目检，并非整条路径逐像素对照。无页面错误，释放后 live bytes 为零。
- **复跑与回归**：`round-trip-rank-native-A3/B3` 的 P95 `88.408 → 77.922 ms`，超过 100 ms `12 → 0` 帧，但 VG 发布量 `1,915 → 1,005`，不能算等工作性能复现或把两腿与上一组混算。它只证明自然峰值受实际发布工作量强烈影响。`round-trip-closed-dungeon` 96 个完整 timestamp 样本 P50/P95 `11.796/12.452 ms`，无错误、释放后 live bytes 为零；本腿为 smoke，不是新性能配对。
- **VT 归因**：默认容量已有 `315` 帧报告有未启动需求，其中 `310` 帧已占满八个仍在收取的批；受限池基线相应 `371/363`。ready 页数 P95 为零，provider 采样显示共享 range slots 用满，编码/ready byte credit 未见等待。分离已读完但未发布的 batch 最多影响观测中少数帧；现有 provider 已合并同源同 mip ranges，不能靠重复加批或放宽现有上限交付 `8–16×`。本轮不更改生产队列、保留独立页交付、原 staging 和发布合同。
- **闭环正确性**：新鲜 `build:test` 和 `build`、VT 定向 Node 合同 `11/11`；真 GPU `vsm-resident-raster`、`vsm-local-invalidation`、`vsm-filter-loop`、`m2-surface-directional-vt`、`virtual-texture-pressure`、`streaming-vt-feedback`、`virtual-texture-atlas-upload`、`multi-view` 通过。新的稀疏用例跨到第 2048 个影页（bit 31 / 末 word），两条裁剪路径按独立 CPU 深度/覆盖预期检查，并含 MASK 梯度。用例初次失败是宽 profile 未预编译，随后是 fixture 的清页上界仍为 16；原件 `round-trip-vsm-oracle-{initial,final}.json` 中 `initial` 和 `round-trip-vsm-oracle.json` 保留两次失败，`final` 通过。现役多 View 验证覆盖设备恢复/退休，不代表 Bistro 的跨设备资格。

### VT 实景压力验收：通过回收，未达提速目标

`round-trip-closed-pressure-{v5,m4}` 同一真实 Cooked release、`50/32/16 MiB` 物理容量设置、首机位及镜头提交序号、1080p 和默认效果。按冷启动、出现新需求、实际淘汰、回机位分段记录；自然流送下 feedback 的像素/页集略有漂移，不代替固定请求 oracle。

| 指标 | 开工前多页基线 | 当前 M4 |
| --- | ---: | ---: |
| 冷机位完成 wall time / atlas copies（物理页） | 36.17 s / 1,946（1,946） | 37.08 s / 655（1,967） |
| 首次新区域缺页 / 首次实际淘汰（路径序号） | 3 / 76 | 3 / 68 |
| 运动峰值缺页 / 全程淘汰、重载 | 1,147 / 3,679、1,456 | 1,162 / 3,668、1,477 |
| 回机位后首次真实 feedback（路径序号）/ 当时缺页 | 514 / 526 | 514 / 504 |
| 回机位后重载 / 到 `0…5` 同目标 mip 无缺页 | 575 / 81 帧、4.26 s | 552 / 72 帧、4.87 s |
| 冷启动加路径的 atlas copies（物理页） | 6,751（6,751） | 4,107（6,740） |
| 累计 padded staging / live staging 峰值 | 178.00 / 5.22 MiB | 157.62 / 5.22 MiB |

回机位前仍在移动，不能给「新区域收敛帧数」赋一个固定目标；原样保留每帧 Wanted/Used、mip 范围与缺页。冷启动帧数仅有全就绪采样点 `1,746 → 1,874`，其中包括 VT 达到画质后继续处理 VG，不能当成冷 VT exact 帧数。返回耗时在单一 128 帧块内，无需扣诊断停顿；没有错误或残留 live bytes。copy 减少 `39.2%`，回机位提交帧数约少 `11%`，但实际耗时不降；此前带影页诊断的两腿 `88 → 79` 帧、`2.32 → 4.10 s` 同样不支持 wall-time 提速。固定相同请求的压力 oracle 仍是约 `14–15` 帧并重载 `204/204`，不能把原单页基准的估计套给已多页基线。建议验收口径：等请求/容量的无缺页正确性、copy 与 staging 成本、回机位的提交帧数和实际耗时分别验收；原 `8–16×` 仍记未达，未替换指标。

**本轮三项裁决（停在 M4）：**

1. **设计交付：有界实现已接生产，原目标未全部交付。** VT 连续 atlas copy 与逐页发布、VSM 本地失效和安全 point/stable-PCF 延迟、等工作查页均交付。不是对 PCSS/透明/雾/多 View 通用的接收深度证明；这些路径按授权保守重画。Bistro 尚无该深度证明在实景少画页的证据。
2. **正确性和生命周期：现役范围通过。** 有独立深度/MASK、深度债务 `4,580` 项断言、固定压力 GPU、Cooked Bistro 实景回收和 multi-view 生命周期证据；未外推到其它硬件或所有场景。
3. **同条件性能：部分通过。** 查页、此前同工作 compute 和 VT copy 的实测收益保留；默认场景自然流送仍可超过 100 ms，不能声称长尾消除。对已能多页发布的基线，VT 8–16× 没有实测支持；冷/新区域的固定目标实景提交帧数也未取得，现有固定请求 oracle 与自然路径不能互相代替。若继续追原收敛指标，先用固定请求和 range service 时间区分共享传输、解码和反馈，避免继续从 atlas copy 推断吞吐。原始成功、失败与截图都在 `.local/validation/v6-m4/`，未进入 M6。

## V6 整合：选中页投影生产闭包

- `publish_dirty` 填一次原 32 B 选中页记录的 cell 和物理 texel 原点。Geometry broad phase、SAT、顶点和 MASK 直接读取该记录；仍由原 clear、选中域、raster、commit 和 sampling 产品消费，未改变 Atlas、覆盖、深度、分区、提交或容量。页身份、预算、无页/溢出行为不变。记录只活在原 GPU 选中页 epoch，随同一 encoder/设备生命周期清理，无跨帧投影缓存。Q0，不改 Cooked。
- GTX 1650 Ti、Bistro Tavern-Front、原包 1080p。固定发布/退休 `96/12`，`baseline-bistro-fixed → projection-fixed-B2` 前 9 个变动帧逐帧 selected、source、triangle、candidate、SAT incidence 完全一致（累计 75,977,682 candidates、71,316,377 incidences）。Prepare P50/P95 `2.294/2.687 → 1.835/2.425 ms`；raster `12.517/14.483 → 11.731/13.828 ms`，降 `6.3%/4.5%`。另两腿选中页历史轻微漂移，保留原件，不并入等工作对照。
- 自然往返 ABBA 各 768 个完整样本：GPU production union P95/P99 `83.82/93.85、81.40/95.16 → 77.53/88.41、70.06/77.07 ms`。候选第一腿与基线 VG upload 相近（103.55 MB vs 102.67/105.80 MB），第二腿只有 25.15 MB，不把第二腿低尾部当作等工作收益。候选第一腿超 50 ms 帧甚至 `185 → 190`；最高仍约 100 ms。两侧回机位截图检查薄栏杆和植被，未见明显差异；不是全路径像素比较。
- 新鲜 `build:test`、生产构建、`vsm-resident-raster` 双裁剪/MASK/abort/retry、`vsm-local-invalidation` 和 `multi-view` 通过。`vsm-v4-r1` 原夹具缺 M4 bindings、仍断言旧未量化 depth；按现行 owner 迁移后以独立角点/量化验证和 fine/coarse 实际 `publish_dirty` 数据验证通过。原失败与中间 limit 失败保留。原始材料在 `.local/validation/v6-convergence/`；本切片不改 VT 收敛或通用接收深度的原裁决。
