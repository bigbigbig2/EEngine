---
id: history/workstreams/gi-b0-b1-log
state: history
verifies:
  files:
    - docs/workstreams/gi.md
---

# GI 施工日志

仅追加；状态与下一张卡在[工作线](gi.md)，实测在[性能页](../performance/gi.md)。旧方案日志[已封存](../history/workstreams/gi-m0-m4-log.md)。

## 2026-11-25 · 新工作线建立

- 以现役源码及其直接消费者重新选型。先证世界辐照场能独立着色、可见性可靠且工作有界；不把未消费的卡片捕获当成下一模块起点。
- B0 是验证闭环，不接生产开关；未运行渲染、性能或测试，未修改运行时代码。历史 M0–M4 仅保留追溯，不承接其门槛。

## 2026-11-25 · 开工前复审

- 补齐稀疏距离安全步长、有限区间与天空的判定、未知照明和事务发布；先固定薄墙/离屏红墙与独立参考，再接第一条 GPU 查询。
- Sponza 现役数据只用于重新校准；不沿用历史 gate，不把验证侧阶段计时当成候选整帧。B0 不提前实现生产材质、时域和 streaming。

## 2026-11-26 · B0 端到端验证与路线取舍

- 用真实 GPU 闭合几何、照明、World 发布、低率 View 与合成；保留离屏反弹/薄墙、照明状态、MASK、同格变更、同帧多 View、abort 和恢复断言。
- 小窗存在距离矩漏掉通路和误接受遮挡两种反例；最小距离过度拒绝，有预算的短段可见性通过窄窗与窗外对照。不批准全 View 追踪或生产替换。
- 重烘焙 OEGPACK 7 后原样 GI-off 有基线，原样 GI-on 卡片路径失败。隔离诊断只用于归因，不代替生产。门槛和 B1 资格未授予，详见[实测](../performance/gi.md#b0-端到端与实景校准)。

## 2026-11-26 · B1 设计交接

- 以 GTX 1650 Ti 为低配开发/回归基线，首版建议闸门与主画质及后续优化分开。世界场保留；真实叶命中、PBR/VT 与少量未决连接消歧进入同一生产闭环。
- Brixelizer 与 `pmndrs/gi` 优先择核；宽 BVH 只在验证侧挑战。文档已写系统接口、预算与一次切换；本轮未实现或新增运行证据。

## 2026-11-26 · B0 归档提交

- 验证实现与校准证据见 `6baaf50a`。提交前复跑定向 CPU 和两项 NVIDIA 实卡 oracle，无生产切换；B1 仍未开工。

## 2026-11-26 · B1 候选实施

- 复用原始 retained Product banks、共享 V5 解码、原生覆盖图与现有 VT 查询反馈。Cook 的 MASK 距离既可能省略面，也可能采用离线覆盖；两者均不得证明运行时透过，先交精确覆盖处理。宽 BVH 仍未比较，部件证据没有作最终选型。
- 候选已证真实 Cook 页首交、原生 MASK 与低/高 mip 出射材质变化、真实 renderer 2×2 winner 恢复。World 双槽事务有独立测试。Sponza 核对了未驻留的 exact 工作量与 SDF 存储，不将其当 GPU 同时峰值。见[部件证据](../performance/gi.md#b1-候选部件证据)。
- 未闭合场景级跨段 GPU 追踪、成组材质与遮挡、生产 World 场和 View 合成、SSSR/TemporalSeed 及正式同构建 A/B；旧生产链未切换或删除，B1 不结项。
- 共享回归现有 `sssr-production` 的 HDR replacement 数值断言及 `native-temporal-identity` 的 `RGBA32Float`/`RG32Uint` 绑定均未通过；候选未接这些生产路径，不归因为 B1，未改写断言或扩大范围。

## 2026-11-26 · B1 隔离闭环及实景否决

- 真实 NativeSurface 能读 World 快照经 View 获取的 D；Sponza 固定输入下，增加实例索引、按已驻留叶边界收紧及 opaque any-hit 后，仍未达到更新成本与有效覆盖门槛。只肯定当前 SDF 的未决减少，不把低覆盖当性能通过，也不把二叉索引冒称宽 BVH 对照。
- 保留候选与可复现实测；生产 owner 不切换。继续工作的有效入口是降低精确查询总成本（宽 BVH 对照）和测量可靠快速可见性证明的命中率，二者须进同一闭环验收，不能放宽 unknown 或短段额度伪造覆盖。

## 2026-11-26 · 代码/文档核对与复测

- 工作树的 `GiRenderer` 已改接候选（概率可见性 + 32 probe/帧 + clipmap 域几何租约），旧 owner 未删、未提交。此前状态写「未切换」，与源码不符，已更正。
- 设计修订中的「已批准」「方案 2」及叶缓存、BVH4、18.9 万 tile 等数字，工作树和会话里都没有对应的批准记录或原始报告。复测表明 D 覆盖确有改善（96.3%），但单帧 World 成本（P50 28.6 ms）远超 6 ms 上限。查询每射线峰值 768 个三角形、69 个节点，热点在叶内线性求交和每批重复的重定位追踪。
- World 成本已试过区间扫描、实例索引、紧界/any-hit、叶缓存、BVH4 五种方案，仍未达标，按根规则停下来请用户确认合同修订与后续方向。未提交、未删旧链。
- 同日去掉每批重复的重定位追踪：只追踪一次，积分后用同批命中重定位，作用于下一周期。World 批次 P50 / P95 从 28.6 / 53.8 ms 降到 9.1 / 20.5 ms，覆盖不变（96.3%），见[实测](../performance/gi.md#工作树复测概率可见性--32-probe-预算2026-11-26)。仍超 6 ms 上限；下一步是按需求/年龄排 probe 优先级，而不是轮询整格。
- 试过按奇数步长跨层交错更新顺序（`sponza-strided-20261126.json`）：P95 降到 17.2 ms，但 P50 从 9.1 升到 15.0 ms、均值 9.6 → 14.8 ms，主查询命中 380 → 2,828、峰值节点 69 → 121。打散空间相干性后遍历发散，总成本上升，已回退。成本差异来自 probe 本身（贴墙、几何内、粗层长射线），而不是批次排布。
- 试过 DDGI 式停用重定位后仍在几何内的 probe（`sponza-inactive-20261126.json`）：P50 / P95 9.0 / 20.7 ms，覆盖与命中统计逐项相同，说明 Sponza 此机位几乎没有卡在几何内的 probe，已回退。贵批次的主因不是几何内 probe。
- 诊断（不改合同、已回退）：把主射线截到各层距矩量程 8 × 格距（`sponza-capped-diagnostic-20261126.json`），P50 9.1 → 7.9 ms，P95 20.5 → 20.6 ms，覆盖不变。长射线也不是贵批次的主因；截断射线不作为下一步方案。现有计时只记录每段末批的分阶段时间（末批便宜，主查询 1.76 ms），贵批次的阶段分布还没有测到，下一步先按批记录分阶段计时再定杠杆。
- 按批分阶段计时定位到热点：贵批次的空区证书占 11–17 ms。证书只依赖 placement 与查询代，改为每 epoch 只在前 2 个周期重定位并重算证书，之后沿用快照。第 3 周期均值 9.7 → 6.4 ms、P95 20.9 → 11.2 ms，覆盖不变（96.3%），见[实测](../performance/gi.md#工作树复测概率可见性--32-probe-预算2026-11-26)。冷启前两个周期仍 P95 约 21 ms，稳态仍略超 6 ms。
- 诊断（已回退）：粗层（2、3）不算证书、全靠切比雪夫（`sponza-coarse-nocert-diagnostic-20261126.json`），冷启周期 P95 20.9 → 14.3 ms，稳态不变（6.4 / 11.0 ms），覆盖计数不变；但证书是贴墙处的满可见度确证，去掉后漏光未测，不在没有漏光 ROI 证据时采用。

## 2026-11-26 · 用户批准概率可见性修订

- 用户 21:40（HKT）批准设计中的「B1 修订：概率可见性 + 误差闸门」，并选择继续压到 GI 增量 ≤ 6 ms 上限，不放宽 World 预算。修订此前标「已批准」但无记录，自此起生效；漏光、离屏、小窗、覆盖四项画质闸门不变，换光分级按修订登记。粗层证书取舍须先有漏光 ROI 证据。
- `gi_resolve_lighting` 在命中点场有支持时用场辐照度并丢弃天空射线；改为生成时先读场，有支持就不发天空射线（`sponza-sky-skip-20261126.json`）。稳态周期照明查询 1.68 → 0.85 ms，均值 6.42 → 5.58 ms，P95 11.23 → 9.46 ms；覆盖与平均支持度逐项相同。剩余热点是主查询（level 0 约 4.7 ms/批）。
- `gi-b1-leak`（`leak-20261126.json`）：封闭房间内部 D 为外部的 0.27%（门槛 2%，通过，3,072/3,072 tile 有效）；0.75 m 小窗房间内部 0.01635，是封闭的约 12 倍，未达 oracle 自设的「≥ 20 倍」断言而失败。关闭本轮两项优化后数值逐位相同，失败早于本轮。该 20 倍是夹具自定比例，不是工作线登记的门槛（小窗开闭增量对独立单反弹参考误差 ≤ 20%）；接收面主要是窗所在墙，只收反弹光，3% 量级并非明显错误。未改断言阈值；待补独立单反弹参考后按登记门槛判定。
- 空区证书改为每 epoch 只在最后一个重定位周期（第 2 周期）计算一次，第 1 周期 View 只用切比雪夫（`sponza-cert-once-20261126.json`）：第 1 周期均值 9.48 → 6.29 ms、P95 20.0 → 12.5 ms；第 2 周期仍 P95 19.7 ms（证书所在），稳态 5.57 / 9.42 ms；覆盖不变，`gi-b1-leak` 数值逐位相同。剩余超限集中在证书周期与稳态主查询的 P95。
- 试过把证书每卦限节点访问上限 1024 → 256（`sponza-cert-budget-20261126.json`）：各周期均值/P95 均在噪声内（证书周期 P95 19.7 → 19.9 ms），说明上限从未触发，证书成本在叶内三角形裁剪，不在节点遍历；已回退。下一步候选：把证书从 World 批次拆出、按固定 probe 数分摊到多帧（未完成前 View 用切比雪夫，合同内）；稳态 P95 的主查询需另行压缩。
- 证书盒上限改为 1 级尺寸（1.75 × 1 m），粗层不再裁剪 7 m 盒内全部三角形（`sponza-cert-cap-20261126.json`）：证书周期均值 8.87 → 7.66 ms、P95 19.7 → 15.4 ms、最大 26.1 → 17.0 ms；整体 P50 / P95 6.74 / 14.0 ms，稳态 5.55 / 9.49 ms。覆盖 498,959（不变量级），`gi-b1-leak` 数值逐位相同。保留。
- 同一诊断的 View gather（1080p 半分辨率 518,400 tile，含 4,096 条短段）单帧 4.58 ms。GI 每帧增量约为 World 稳态 5.5 ms + View 4.6 ms ≈ 10 ms，对 6 ms 上限来说 View 也必须压缩，不能只压 World。整帧 on/off 配对尚未测，这只是两段 command span 之和。
- View 分阶段计时（`sponza-view-stages-20261126.json`）：总 4.91 ms，其中全屏 gather 2.79 ms（518,400 tile，每 tile 重建 winner 并读 8 角 probe/距矩/证书）、短段查询 1.42 ms、短段 MASK 续追 0.56 ms、选链与发布 < 0.1 ms。4,096 个短段槽里约 2,950 个为空，但查询与续追仍按 4,096 派发；下一步把短段压缩成实际数量并间接派发，再看 gather 的 winner 重建能否与 NativeSurface 共用。
- 试过用原子计数把选中的短段压缩到连续槽（`sponza-link-compact-20261126.json`）：短段查询 1.42 → 3.32 ms、续追 0.56 → 0.92 ms，View 总计 4.91 → 6.97 ms，覆盖不变；与跨层交错同理，打乱屏幕空间顺序使遍历发散，代价大于省掉的空 warp，已回退。首次运行漏了 `COPY_DST` 导致整帧命令无效，已随回退一并去掉。

## 2026-11-26 · 生产路径首次实景运行（未完成，交接）

- 为跑整帧 GI on/off 配对，`validation/labs/gi-visual/page.mjs` 改接 B1 owner：`screen()` 先取 View 的 `gather`，`world()` 在 `cost.epochCycles ≥ 1` 时视为完成（旧 owner 的 `buildBacklog` 在新 owner 恒为 null，settle 会永不结束）。入口：`node validation/labs/gi-visual/walk-timing.mjs --b0-calibration --gi-off`，日志 `.local/validation/gi-b1/walk-timing-20261126.log`。
- 真实 Sponza 帧连续暴露三个接线缺陷（隔离夹具手工备好几何与材质，从未覆盖）：
  1. 帧尾发布事务在 GI 编码之后、`finish` 之前变更 GpuScene，`GeometryQueryWorkingSet` 的 `onBeforeFinish` 断言抛错使整帧失败。已改（`engine/src/gpu/GeometryQueryWorkingSet.ts`）：过期帧记入 `staleFrames`，其需求回读丢弃、不生成 cut，lease 经 `isCurrent()` 下一帧重建；快照自身的严格断言未动。其唯一使用方是 `GiSceneLease`。
  2. 本帧字段补丁（RendererCore ~3765，先于 GI prepare）持有 GpuScene 未提交变更时，`GiSceneLease.begin()` 建快照抛「requires its mutation command」。已改（`GiSceneLease.ts`）：他人命令持有变更时本帧跳过；本命令持有时把 command 作为 mutationCommand 传入快照。
  3. `GiRenderer` 未接 VT 查询反馈，Sponza 材质为 VT，`field.update` 报「GI VT material evaluation requires its query feedback buffer」。**未修**：照隔离夹具在 owner 中接 `VirtualTextureResidency.enableQueryFeedback()`（一次，异步）→ `retainQueryDemand()`（持有，retire 时释放）→ 每帧 `beginQueryFeedback(command)`（`VirtualTextureResidency.ts:706/722/752`）。
- 修完第 3 项后才有第一份整帧 on/off 数据；在那之前 GI 总增量只有隔离 span 之和（World 稳态 5.6 + View 4.9 ≈ 10 ms，上限 6 ms）。第 1、2 项未跑单测；`engine/tests/contract/geometry-query-instance-snapshot.test.mjs:125` 断言快照抛错，行为未变，应仍通过，需复跑确认。
- 仍待：整帧 A/B → 按实测决定压 View（全屏 gather 2.8 ms 为最大单项）或 World → 小窗单反弹参考、离屏、换光、冷启 ROI → SSSR / TemporalSeed 等回归 → 删旧链与迁移断言 → 提交。工作树未提交（约 49 项变更）。

## 2026-11-26 · 代码与文档核对

- 工作树与文档不一致：`GiRenderer` 已内部换接 B1 候选 owner 并接入 `NativeSurface` binding 19，`tsc` 通过，但旧 owner、`GI/radiance capture` 节点和旧测试未删，切换后路径无 GPU 验证；文档原写「未切换」。已改状态与 shading 域说明。
- 设计中「B1 修订（已批准）」所引 36% 覆盖、13–22 ms 等数字在 `.local/validation/gi-b1/` 无对应原始报告（最新有效 D tile 172），且修订改了换光闸门；在用户确认前不据此推进或验收。

## 2026-11-27 · 首份整帧 on/off 配对（未过闸）

- `GiRenderer` 接入 VT 查询反馈：材质含 VT 时一次性 `enableQueryFeedback` → `retainQueryDemand`（retire 释放），每帧 `field.update` 前 `beginQueryFeedback`；通道未就绪时本帧不更新 World，D 保持上一代。`tsc` 通过，`geometry-query-instance-snapshot` 6/6。
- 15:00Z 运行失败：lattice 每 0.5 m 吸附但 epoch 不变，触发 `GI transport input changes require a new World epoch`。15:15Z 版把 lattice 放进 epoch key，走动中每 0.5 m 冷启一次，数据作废。现改为 epoch 开始时固定 lattice，下个 epoch 才重新居中。
- 原先 B1 owner 的 pass 没有接 timestampWrites，GI 耗时全落进 unscoped。已新增 `nativeComputeScopeWrites` 和 scope 316–331（World 11 项、View 5 项），属于卡内允许的 DevTools 范围。
- 配对口径：按 walk 步号（同一位姿）配对，off/on/on/off 串行，每段 128 帧。结果（P50/P95，ms）：
  - Δ(on−off)：arcade 12.87/16.49，atrium 14.47/17.72（剔除掉覆盖帧）。
  - atrium P95(GPU_on)：38.1。
  - World：arcade 6.4/9.6，atrium 7.6/13.6，其中 primary query 最大（4.4–5.2）。
  - View：arcade 5.8/7.5，atrium 6.7/8.4，其中 gather 3.2–3.5，link query 2.0–2.4。
  - World+View 与 Δ 只差约 0.8 ms。
  - 数据：`.local/validation/gi-b1/b1-pairs-summary-20261126T161757Z.json`。
- 发现两个缺陷：
  1. World 每帧都更新，没有累积上限（窗口内 epochCycles 从 2.5 涨到 4.5），违反「累积上限 4 轮」和「静止无脏工作不更新」。
  2. lease 换代时新 epoch 清零冷启（atrium 第 86 步覆盖从 0.67 掉到 0，每次 42 帧），违反设计「换代保留 placement、以旧场为历史种子」。
- 决定：先压 World（停掉超额更新 → 修跨代种子 → 按实测调 U），View 同步压。即使 World 降到 0，Δ P50 仍约 6.5–7 ms，所以 View 必须降本，但不靠静默降分辨率或削弱其他效果。

## 2026-11-27 · World 累积上限与跨代种子（未过闸）

- A1：每 epoch 累积上限 `GI_WORLD_HISTORY_CYCLES × GI_WORLD_PROBES`，到顶后 `GiWorldField.update` 返回 false，`GiRenderer` 收敛时不开 VT 查询反馈、不编码 World。
- A2：粗级 `gi_level_origin` 改为按自身格距世界稳定吸附，换代只做整格平移；`gi_seed_world` 继承旧场，继承 bin 标 `moments.w = 1`，新 epoch 首次追踪整体替换、追踪不到的距离矩清零，旧值最多存活一轮；clearance 不继承；光照/环境换 epoch 仍冷启。
- 测试：build:test、快照契约、`gi-probe-publication`、`gi-b0-reference` 共 11 项通过；`gi-b1-world-candidate` 通过；`gi-b1-sponza-budgeted` 原 timestamp QuerySet 只有 32 个查询，Sponza 带 coverage 一批需 40 个，测试改为 64 个后通过（World P50/P95 7.07/14.69，View 5.04，tileValid 505,002/518,400）。两个 oracle 都不覆盖上限与种子，只靠实景配对验证。
- 配对（`.local/validation/gi-b1/b1-pairs-summary-20261126T174118Z.json`，P50/P95 ms）：
  - Δ：arcade 12.87/16.49 → 10.66/16.81，atrium 14.47/17.72 → 9.11/18.82；atrium P95(GPU_on) 38.9。
  - World 停更帧 Δ：arcade 7.53/8.94，atrium 8.73/10.14；更新帧 Δ：13.09/17.00、17.74/20.24。P95 由新 epoch 早期周期（重定位 + 证书）决定。
  - 换代覆盖：atrium 第 86 步从 0.83 掉到 0.37（旧版 0），丢覆盖帧每次 42 → 10 帧。
- 仍待：换代帧 View 有 1 帧读不到上一 epoch 快照；种子后覆盖只有约 0.37，原因未查；更新帧尖峰；即使 World 全停 Δ P95 仍 8.9–10.1，View 必须降本。

## 2026-11-27 · 用户调整施工顺序：先正确性，后性能

- 用户决定：性能不再阻塞前面的工序。先把架构和实现正确性做完（几何 → 光照、场与 View → 图像、生命周期与跨效果），全部实现完成后再集中排查和优化性能。门槛数值不变（Δ P95 ≤ 6、atrium P95(GPU_on) ≤ 28），仍是最终切换前的必要条件，只是不再作为前置闸门。
- 换代帧快照借出已修（`GiProbePublication.inherit`，单测和 `gi-b1-world-candidate` 通过）。种子后覆盖偏低的问题改按正确性判定：先查清是缺陷还是安全约束下的预期行为。
- 暂停：World 更新尖峰摊平、View A 类降本（已完成的部分保留在工作树，之后做 bit-exact 验证）、B 类画质/配额取舍、整帧配对重测。
- 下一步按正确性推进：link query「任一不透明命中」可能漏掉更近遮挡的 oracle；画质 ROI 与单反弹参考；SSSR base/coat、TemporalSeed 回归；单/双 View、resize、开关、abort、设备丢失；随后删除旧链并迁移断言。

## 2026-11-27 · 换代快照借出与种子覆盖判定

- 换代帧 View 读不到快照：`GiProbePublication.select` 只冻结当前 epoch 的已提交快照，lease 换代后新 epoch 首次提交前 `read` 返回 null。新增 `inherit(epoch)`，仅 lease 换代时由 `GiRenderer` 调用，新 epoch 提交前继续借出上一 epoch 快照（自带旧 lattice）；光照/环境换 epoch 不继承。单测新增 1 项；快照契约 + `gi-probe-publication` + `gi-b0-reference` 12/12，`gi-b1-world-candidate` 通过。atrium 换代帧 snapshot=1、覆盖 0.698。
- 种子后覆盖 0.15–0.28 判定为**预期行为，不是缺陷**。GPU 逐 probe 读回核对（`seed-coverage-step2-check-20261126T183646Z.json`）：各级整格平移（L0–L3 为 15/7/4/2 格），可继承 probe 的 field/moments/placement 逐位一致，边缘 probe 全零。逐 tile 归因（`seed-coverage-step2-attr-20261126T182557Z.json`）：0.70–0.79 的像素因 8 角都落在旧同级 lattice 外而 `unknownTransport`；可继承无支撑 0.000、clearance 与 `moments.w` 贡献 0、重定位 wrongSide 仅前 4 帧且 ≤ 0.13。
- 原因：lease 只在相机离开内区时换代（距旧中心约 7.6 m），接收点落在新 L1/L2 与旧同级不重叠的半边；粗级距离矩不能搬给细 probe。覆盖降幅由「View 只读最细层」决定，其中 0.55–0.65 的像素在更粗一级有已继承且有支撑的角。
- 待定：View 在最细层 8 角无支撑时回退到粗级，属于 `gi_view_gather` 的降级合同（设计「按可用覆盖降级」），留作 View 正确性项，与 A 类降本改动串行处理。

## 2026-11-27 · View link 漏掉更近遮挡（已修）

- 缺陷：link 段从同侧角点 probe 到 receiver 抬起 offset（clamp(0.002·depth, 0.0005, 0.02)）的位置，查询用「任一不透明命中即返回」且无身份排除，返回的是遍历顺序上的第一个命中；`gi_publish_view` 把距离 ≥ far − 2·offset 的命中当作自身表面判 clear。若遍历先碰到带内的自身面，更近的真实遮挡被漏掉。GPU（Turing）修复前复现：段 A 判 clear，命中实例 0 t=0.99，t=0.5 的遮挡被漏。
- 修复：建段时把 far 截到 distance − 2·offset，查到的任何命中都是真实遮挡，结论直接取命中状态；带内（≤ 2·offset，最大 4 cm）遮挡仍不可见，与旧版一致。射线构造与判定抽成 `GI_VIEW_LINK_WGSL`（`gi_view_link_ray` / `gi_view_link_status`），choose 与 publish 共用；publish 不再读 links，`GiViewGather` 去掉 publish binding 3。World 查询语义未改。
- 回归：新增 oracle `gi-b1-view-link-nearest`（A 遮挡在前必须 blocked/unknown；B 仅自身面必须 clear；C 仅遮挡必须 blocked），在 `tools/gpu-oracle/registry.mjs` 登记（验证基础设施，属卡内范围）。typecheck、build:test、12 项单测/契约、`gi-b1-view-link-nearest`、`gi-b1-world-candidate` 通过；sponza 系列、scene-query、view-receiver 未跑。记录 `.local/validation/gi-b1/progress-b1-link.md`，untracked View 文件基线在 `.local/validation/gi-b1/baseline/`。

## 2026-11-27 · View 按可用覆盖逐级回退（已实现）

- 规则（设计 §3「8 邻居按覆盖、同侧和距离矩过滤，全不合格返回 unsupported」逐级沿用）：从接收点最细层起，只有某级 8 角支撑全部不足（w < 0.5）才退下一级；某级只要有一个角有支撑就在该级定案，取不到值按该级原因拒绝，不让粗级覆盖细级遮挡证据；每级只用自身 field/placement/clearance/矩，偏置与方差下限按该级格距；置信度公式不变；全级无支撑才 `unknownTransport`，NativeSurface 回落遮挡后的 IBL；link 选择与发布同级。阈值、配额、NativeSurface 接口未改；World 多次反弹仍只读最细层。
- 实现：`gi_view_gather.ts` 抽出 `GI_VIEW_LEVEL_GATHER_WGSL`，新增层级诊断（binding 10，r32uint，`GI_VIEW_LEVEL_SHIFT`）；`GiViewGather` 新增半分辨率 `levels` 诊断纹理；lab `viewLevels()`、`seed-coverage.mjs` 拆分记录。基线 `.local/validation/gi-b1/baseline-pre-fallback/`。
- atrium 换代后 1–40 步覆盖 0.229 → 0.830（最细层 0.229 不变、回退 1/2/3 级 0.527/0.073/0.001、unknown 0.162，剩余 unknown 均为最细层已是 L3）；第 117 步起回退归零。数据 `seed-coverage-fallback-20261126T201126Z.json`。
- 测试：typecheck、build:test、12 项单测/契约；新 oracle `gi-b1-view-level-fallback`（6 例，回退值与粗级 CPU 三线性相对误差 ≤ 1e-4）；`gi-b1-world-candidate`、`gi-b1-view-link-nearest`、view-receiver、scene-query(-wide)、sponza 4 项通过。
- `gi-b1-leak` 夹具自设断言「小窗内部 ≥ 20 × 封闭内部」失败；封闭泄漏 0.75%（门槛 2%，11-26 记录 0.27%），小窗倍数约 5（原约 12）。View 两文件 A/B 逐位相同。

## 2026-11-27 · 封闭漏光随网格对齐变化（门槛单点抽样失效）

- 归因（`.local/validation/gi-b1/progress-b1-leak.md`）：夹具单 epoch、3 周期、不走 seed/换代/inherit，四个候选里只有 A2 粗级吸附走得到。还原同心 origin 即复现 0.27% / 12 倍；吸附版在 S=(0,0.5,0.5) 平移下同样是 0.27% / 12 倍。结论：吸附不是缺陷，只改变了 probe 与墙的相对位置。
- 真问题：封闭泄漏随 probe 网格与墙面对齐变化，新旧两版都有超门槛的对齐（吸附版 S=(0.5,0,0) 2.36%，同心版 L=(0,0.5,0.5) 2.01%）。单一对齐的 leak oracle 只是抽样，不能作门槛证据。小窗开减闭增量在各对齐下稳定（0.0126–0.0152），20 倍断言由分母噪声决定，是夹具假设。
- 决定（卡内，门槛数值不变）：leak oracle 改为两个格距内的多对齐扫描，以最大封闭泄漏 ≤ 2% 为断言，小窗改为开减闭增量下限；接受它暴露现有超门槛对齐。另开 World/View 正确性项归因贴墙 probe 漏光（重定位、背面判定、Chebyshev/clearance 过滤）；若修复需改设计取舍或共享契约再停问。

## 2026-11-27 · 漏光归因到 World 粗级反弹（决定只读 level 0–1）

- 扫描版 `gi-b1-leak`：28 个对齐（两格距内单轴、混合、体对角），9 个超 2%，最坏 (0.5,0,0.5) 格 4.58%；y/z 单轴均 ≤ 1.73%；小窗开减闭增量 ≥ 外部 2.12%，有效 tile ≥ 96.6%。断言：每对齐封闭泄漏 ≤ 2%（全 tile 与有效 tile 归一都查）、有效 tile ≥ 95%、小窗增量 ≥ 1.5%；删除 20 倍断言。
- 归因（CPU 复刻 4.65% 对 GPU 4.42%）：关掉 World 多次反弹后泄漏 0.00%，即 100% 来自 World 反弹。注入源 61% 是室外侧 probe，其中 level 2（格距 2 m，墙外约 0.5 m，不在几何内，不重定位、同侧通过）占 64.5%；6×6 方向 bin 的距离均值被掠射逃逸射线拉长到 1.3–3.7 m（解析撞墙 0.8–1.6 m），Chebyshev 可见度为 1。室内墙落不进 level 1 时反弹改由 level 2 提供，泄漏随对齐跳到 2–4.6%。View 侧只是读出被污染的 level-0 值。
- 否决：重定位后清空旧原点历史（4.58% → 7.99%）；反弹可见度门控（4.42% → 4.16%）。
- 决定（模块内方案选择，门槛不变）：World 反弹只读 level 0–1，level ≥ 2 命中点改追天空射线。卡的范围本就是「首反弹、不做全局多反弹」，远场多次反弹不在本卡承诺内。临时 A/B 28/28 通过，最坏 1.80%，小窗增量最低 1.86%。需确认天空射线增量不突破 `Q=16,384`，记录远场亮度变化。
- 后续评估（不进本卡）：粗级角对 World 反弹也走 clearance/短段证明；距离矩单独提高到 16×16（moments 约 2.4 → 16 MiB，改 field ABI）。

## 2026-11-27 · World 反弹层级上限（已实现）

- 实现：`gi_world_field.ts` ABI 单一事实源新增 `GI_WORLD_BOUNCE_MAX_LEVEL = 1` 与 `GI_WORLD_LIGHTING_QUEUE = 16384`（设计 Q）；World 反弹唯一取值点 `gi_field_irradiance` 对 `level > GI_FIELD_BOUNCE_MAX_LEVEL` 返回 w=0，与 clipmap 外命中同路径，改追余弦天空射线；生成与解析共用该函数，口径一致。`GiWorldField.create()` 准入检查 `probesPerUpdate × R × 2 ≤ Q`，超出抛错；天空射线 Unknown 记 partial，不写有效零。field ABI 与共享契约未改。
- 天空射线：sun+sky 峰值 budgeted 5,146、candidate 10,246，距 Q 余量 11,238 / 6,138，构造上不会溢出；天空 Unknown 597 → 1,497（partial）。
- 亮度：主命中中仅 level ≥ 2 能覆盖的约 61–62% 改为单条天空射线照明；D 平均亮度 −13.3% ~ −14.1%，有效 tile 不变（505,000）。是否在误差带内由下一项单反弹参考判定。
- 测试：typecheck、build:test、12 项单测/契约；oracle 11/11 通过，其中扫描版 `gi-b1-leak` 28/28（最坏 1.798%，小窗增量最低 1.856%）。未跑 `gi-b1-product-budget`、`gi-b1-exact-leaf`（不走反弹路径）与整帧计时。记录 `.local/validation/gi-b1/progress-b1-bounce-levels.md`，基线 `baseline-pre-bounce/`。

## 2026-11-27 · 单反弹参考首测（1 项不合格）

- 参考：新增独立 CPU 参考 `gi-b1-bounce-reference.mjs`（不调用生产 WGSL），同时给出严格单反弹 `single` 与续追 `multi`；生产 World 读 level 0–1 等于有限多反弹，GPU 落在 [single, multi] 内视为符合设计，误差取到区间的距离（max RGB）。3 个解析锚点单测通过。夹具 sun-gallery / emissive-panel / window-room，明侧量程由 CPU 预扫描登记为 0.17 / 0.14 / 0.50；小窗参考增量 < 0.01 时改用绝对量程 0.002。
- 结果（oracle `gi-b1-bounce-reference`）：13 个 ROI 中 12 个合格，unknown 全为 0；直接光未重算（向阳红墙 D 0.1157 在区间 0.1105–0.1190 内）；小窗增量 GPU 0.00668 对参考 0.00502–0.00556，绝对误差 0.00112 ≤ 0.002 合格。不合格：emissive lit-wall 88.2%（门槛 95%）。窗房室内颜色容差远大于室内亮度，那几行合格本身不构成证据，开闭结论靠增量。
- 归因（诊断项 `gi-b1-bounce-emissive-seeds`，3 组采样序列）：合格率 87.1% / 83.5% / 93.3%，三次都失败的 tile 为 0，均值无系统偏差，是采样噪声。lit-wall 全部从 level 1 取值，128 射线 × 至多 4 周期下小发光面立体角小，单 tile 散布约 ±0.015。View 回退、层级上限、材质/VT 已排除。
- 候选：① 命中点对发光面做 NEE（需发光面列表 ABI，改共享契约）；② 提高 level 1 样本量（R 受 `probesPerUpdate × R × 2 ≤ Q` 约束，candidate 配置已顶到 Q，只能提 `GI_WORLD_HISTORY_CYCLES`，代价是换光恢复变慢，需与 ≤ 0.5 s 一起评估）；③ View 空间滤波或改判定尺度（新设计或重解门槛）。决定先在卡内对 ② 做 A/B 定量，① 需改共享契约另行确认，③ 不采用（会重新解释门槛）。
- 另：已有单测 `gi-renderer-capacity`（mock 缺 `createShaderModule`）2 项与 `gi-card-capture`（合并运行时失败）1 项失败，未归因；前者疑因 `GiRenderer` 换接新 owner，两者都属旧 owner 断言，在退役与迁移断言阶段处理。

## 2026-11-27 · History 周期 A/B（否决）与换光恢复缺口

- `GI_WORLD_HISTORY_CYCLES`（H）同时决定 D/moments 权重钳制和 `GI_WORLD_UPDATE_CAP`（静止停工时刻）。A/B（引擎文件已恢复，SHA 与 `baseline-pre-history/` 一致）：lit-wall 三组序列合格率 H=4 87.1/83.5/93.3%，H=6 89.4/89.0/98.4%，H=8 78.0/82.4/100%；默认序列 H=6/8 反而降到 80.8/81.6%，sunlit-red-wall 余量缩小。单 tile 散布下降（p95 0.0159 → 0.0091），但失败主要是整面墙均值随序列漂移约 0.008：lit-wall 的 tile 共用少数 level-1 probe，误差空间相关，均值贴近区间上沿时成片越界。否决提高 H。
- 换光恢复（`gi-light-change`，真实 Renderer + B1 View gather）：H=4 为 135/148 帧（4.5–4.9 s @30 fps），H 不影响（测量窗口在冷启第 4 周期内）。门槛 ≤ 0.5 s（15 帧）在现行固定预算 U=32 下差约 10 倍，属于重照明预算/优先级问题，不是 H 的问题。光照换 epoch 冷启不读上一 epoch。
- 待决：lit-wall 需发光面 NEE/重要性采样（需发光面列表，涉及材质 publication 契约）；换光恢复需评估重照明预算与优先级（与性能预算耦合）。记录 `.local/validation/gi-b1/progress-b1-history-ab.md`。

## 2026-11-27 · 发光面采样方案（只读分析，待确认预算项）

- 修正上一节判断：命中点 NEE 不解决 lit-wall。lit-wall 只从 level 1 取值，误差来自 probe 128 条均匀主射线偶然打中发光板取到的 Le（夹具约 0.25–0.28 sr，4 周期约 11.5 条命中，相对噪声约 29%）；命中点 NEE 还会与 level 0–1 field 辐照度双计，candidate 配置下 10,246 + 8,192 超过 Q。
- 推荐方案：probe 原点包围锥采样 + balance MIS（只对 Le 项）。`buildGiMaterialSources` 增 GI 专用 `emissionBound`（Standard 由 `emissive_factor` 推出，custom graph 取 1，仍无偏）；GI owner 每 lease 建有界发光列表 N_E=64（ordinal、上界、包围球，记录溢出）；每 probe 按「上界 × 锥立体角」选源打 K=16 条锥内射线；溢出或 Unknown 退回均匀权重，不写有效零；透明与动态实例不进列表，MASK/VT 走现有续追。纸面估计发光项方差降 6–9 倍。
- 范围：改动在 GI owner、GI shaders 与 Native 材质 publication 的 GI 专用路由，属卡内；不动 OEGPACK/WASM、材质语义、公开 GI API、通用驻留契约。越界做法（custom graph 精确上界、面积/三角形采样）不采用。
- 待确认：预算表新增发光队列上限 E（budgeted 512、candidate 1,024），属预算口径变化，按根规则需用户确认一次。分析 `.local/validation/gi-b1/emissive-nee-plan.md`。
- 2026-11-27 用户确认新增 E（budgeted 512、candidate 1,024），已写入 gi.md 预算表；按推荐方案实施。

## 2026-11-27 · 发光源锥采样（已实现）与旧链退役

- 锥采样：直射发光占 lit-wall 单反弹 87.5%、多反弹 81.4%，目标项正确。`gi-b1-bounce-reference` 13/13（lit-wall 88.2% → 98.0%，均值 0.12095 对参考 0.12099）；`gi-b1-bounce-emissive-seeds` 三组 95.3/99.2/97.6%；`gi-b1-leak` 28/28、`gi-b1-world-candidate` 通过。E 每批固定 probesPerUpdate × 16（budgeted 512 / candidate 1,024，创建时校验），Q 不变。改动：`GpuNativeMaterialScene` 的 GI 路由 `emissionBound`、`GiSceneMaterials`、`GiSceneQuery`（只读 instanceSource）、`GiWorldField`、`gi_world_field`。待补：锥 pdf/MIS/溢出单测，遮挡/MASK/VT/强制 Unknown/溢出 oracle；发光列表改为每 lease 建一次（现每次 World 更新重建）。
- 退役：删除旧 owner（`GiWorld`、`GiScreen`、`GiCardCapture`、`GiWorldLighting` 类、`GiSurfaceCache*`、`GiSdf*`、`GiClipmap*`、`GiWorldSettings`、`gi_sdf_compose`、`gi_screen`、`native_card_capture`）、`ViewGeometryExecution` capture role、`NativePacketPipelines` capture 描述、FrameProgram `GI/radiance capture` 节点与 `GI/radiance history` 导入、`GiRenderer.encodeCapture`/`radiance`；删 6 个旧契约、6 个旧 oracle、`gi-world-synthetic`、`gi-screen-reference` 夹具、`p2-sdf-world-plan` lab 与 7 个 registry 条目。`gi-arcade` 断言意图记于 `progress-b1-retire.md`。
- 迁移：B1 证据拆到 `reference/gi-b1-evidence.mjs`；`gi-toggle`、`gi-light-change` 改导入；`gi-quality` 用 `leaseGeneration`/`worldUpdates` 差值；`gi-screen-motion` 改 B1 断言（移动/snap 不换 epoch，cut 只 reset 一次，±15%/48 帧待首跑校准）；`gi-sun-bounce` 去旧诊断、断言不变；`gi-renderer-capacity` 改写为 3 例。
- 延后退役：`gi_world_lighting.ts`（`giWorldEnvironmentWgsl` 被新 owner 引用）、`gi_trace.ts`、`GiWorldAbi.ts`，材质 publication 的 `captureRoutes`/`captureDirectory`。
- 验证：typecheck、build:test 通过；GI 与 geometry-query 单测/契约 27/27（含改写后的 `gi-renderer-capacity`，原 2 项失败已消除）。全量 unit+contract 中 7 项失败、并在第 80 项后挂起，失败均在 asset-release-activation/products、asset-size-accounting、canonical-png（Worker 不可用、缺 OEGPACK7、缺预期拒绝），这些文件不导入任何改动模块，判断与 B1 无关，尚未在检查点前代码上对照确认。

## 2026-11-27 · 退役后 GPU 回归首轮（7/15 通过）

- 通过：`gi-b1-view-receiver`、`gi-b1-product-budget`、`gi-toggle`（切换只编译 1 个 GI 程序，`offEvidence` 仍为 null，关闭断言待补）、`gi-screen-motion`（移动/snap 不换 epoch，cut 仅第 0 帧 reset，恢复误差 0.0004）、`multi-view`（19 项）、`vsm-resident-raster`、`m2-surface-directional-vt`。记录 `.local/validation/gi-b1/progress-b1-regress.md`，日志 `regress/<id>.log`。
- B1 缺陷：
  - `gi-light-change`：恢复 149 帧（门 120）；第 4–16 帧误差 0.11–0.12 大于跳变量 0.093，疑重照过冲；`firstResponseFrames=1` 因首帧无有效块误差记 0，该门实际未生效。
  - `gi-sun-bounce`：太阳一次反弹偏暗（贴墙地板 0.587×、阳光地板 0.405×参考），屋顶下天空偏亮（1.29×/1.58×，门 ±0.15），sun+sky R/B 0.63 对 0.96。World 已就绪，阈值未动。
  - `gi-quality`：`GeometryQueryInstanceSnapshot.assertCurrent` 在 finish 时抛「GpuScene changed after query capture」，持有者 `GiSceneLease`，疑 motion 段瞬移后旧快照未重建。
- 未确认：`sssr-production`、`sssr-phase12-production` 同在 mixed-native-base-coat-unlit 段 HDR 替换误差 0.2771（门 1.17e-4），需 GI 关闭复跑区分 B1 波及与退役改动（ViewGeometryExecution / FrameProgramLowering / NativePacketPipelines）。
- 与 GI 无关：`native-temporal-identity`、`devtools-visibility` 夹具纹理格式落后于已提交引擎（rgba32float/r32uint 对 rg32uint）；`offline-material-alpha` 本地缺 `.local/extreme-web-asset/p0-2-linear-alpha/`。

## 2026-11-27 · GiRenderer 生命周期修复（待 GPU 验证）

- 修复（`GiRenderer`、`GiSceneLease`、`RendererCore`，记录 `.local/validation/gi-b1/progress-b1-lifecycle-fix.md`）：profile 变化时 fence 后重建 field（field/gather 创建尚不读 profile，数值不变）；旧 materials/gather 改入「下次提交后释放」队列，用实际使用帧的 fence；abort 回滚 World CPU 状态（epoch 不回退，开过新 epoch 时清空 epochKey 重开）；VT query 退役后不再 retain；World 改由本帧第一个 prepareFrame 的 View 驱动；`giConsumed` 变 false 时 retire 并置空；device.lost 后 `retired` 的 owner 置空重建。`gi-quality` 抛错根因：GI 编码时 lease 判过期并 begin 新快照，随后 submitFrame 的 publication trailer 在 finish 前 reconcile GpuScene；改为有挂起 trailer（`trailingTransactions`）时本帧不捕获、下一帧重建，快照断言不放宽。
- 延后退役完成：`giWorldEnvironmentWgsl` 迁到 `gi_world_environment.ts`（去掉 B1 恒 false 的云分支）；删除 `gi_world_lighting.ts`、`gi_trace.ts`、`GiWorldAbi.ts`；删除材质 publication 的 capture 路由/目录与对应契约用例。GI 专用路由未动。
- 验证：typecheck、build:test 通过；GI / geometry-query / native-material-publication 单测与契约 38/38。GPU 验证待跑。
- SSSR 两项失败经 worktree 对照：退役前检查点 `64b908cd` 与 master 同值 0.27710，失败段 GI 默认关闭，与 B1 无关；疑由 2026-11-22 `24fa06bc`（SSSR 按命中置信度只替换基线反射）改了 composite 而 oracle 期望未同步，A/B 中。

## 2026-11-27 · SSSR 回归定位与 sun-bounce 归因

- SSSR：引入提交确认为 `24fa06bc`（去掩蔽 A/B：`e1049b17` + unlit-GI 编译修复通过，`24fa06bc` + 修复失败 0.277099609375，与 master/检查点/工作树逐位同）。`sssr_composite` 已改为 `color += s·(replacement − replaced·W)`，`sssr-production` 的 `inspectEnergy` 仍按旧式 `H + s·(replacement − W)`；另有 L842 scalar AO 检查自 `4cb6d33a` 起失败。均为 master 既有问题，不在 B1 范围，交 SSSR owner。记录 `.local/validation/gi-b1/progress-b1-sssr-sunbounce.md`，数据 `sssr/`。
- `gi-sun-bounce`（新构建仍 10 项失败）：参考是 16 次反弹路径追踪，按 [single, multi] 区间（`sunbounce/bracket.json`）拆分：
  - gallery 太阳偏暗（屋顶下地板 0.79×multi、阳光地板 0.40×）落在区间内，属参考口径与层级上限，B1 范围内允许。
  - red-wall 太阳低于严格单反弹下界（贴墙地板 0.68×single、红墙 0.83×）：缺陷。墙脚在 level 0 外只能取 1 m 格距 level 1，而 level 1 的 y=0 行、x=0 列格点正落在地板/墙面上被同侧规则拒掉，同区域层级越粗越暗。
  - gallery 屋顶下天空高于多反弹上界（1.29×/1.59×）：缺陷。区域 100% 取自 level 2，贴面格点被同侧拒掉后剩屋顶外缘 probe，朝外看到开阔天空（视差），不是穿透屋顶。
  - 共因：贴面 probe 的同侧拒绝/重定位与粗级视差。未读回 placement，置信度中高。
- 下一步（卡内正确性）：读回贴面 probe 的 placement，确认是否已离面重定位；若未重定位，按 DDGI 补离面偏移，或对贴面 probe 只偏移不拒绝；修后复跑 sun-bounce、bounce-reference、leak 扫描。lattice 范围/朝向调整与 sun-bounce 改区间判定属覆盖口径或门槛语义变化，需用户确认，暂不做。

## 2026-11-27 · 生命周期修复后 GPU 回归（6/8 通过）

- 通过：`gi-toggle`、`multi-view`、`gi-screen-motion`、`gi-b1-world-candidate`、`gi-b1-bounce-reference`、`gi-b1-leak`。
- `gi-quality`：motion 段已不再抛错（leaseGenerations=1、worldUpdates=158、恢复 0 帧），快照修复生效；mask 段失败，屏外冠层不遮天（实测约 1.001，参考 0.35–0.84），疑为 World/View 对屏外 MASK 遮挡的实现缺口，与生命周期修复无关，待归因。
- `gi-b1-lifecycle`（新 oracle）：L1/L2/L5/L7 通过；L10 失败系测试追踪器启动过晚（lastBoundFrame=null），实现侧 retire 1 次、在下一次提交后、字节不累积、无非 GI 编译；L3/L4/L6/L11/L12 本轮 skipped，待补。记录 `.local/validation/gi-b1/progress-b1-lifecycle-oracle.md`，日志 `lifecycle/`。
- 补齐后复跑（`lifecycle/gi-b1-lifecycle-r3.log`）：L1/L2/L3/L5/L6/L7/L10/L11/L12 通过；L4 失败：换 `mesh.material` 后 GI materials owner 未替换、revision 停在 1，但墙前地面 b/r 色调 1.84 → 3.20、字节不变，疑测试假设错误（原生材质快照只在结构变化时 `nextRevision++`），交 `progress-b1-l4.md` 判定。
- `gi-quality` mask 段归因（只读，`progress-b1-mask-canopy.md`）：失败分界是 `DrawSide.Double` 而非 alpha。单面不透明冠层 0.231 能遮天，双面不透明 1.0009、单帧 CV≈0.0002，World 完全看不到冠层；屏内 View 能遮挡，lease 域覆盖冠层。GI 查询与材质路径均不读双面标志，已排除。候选：双面在几何产物编成 `MESHLET_TWO_SIDED`，cooker 对 two-sided 开 border dilation，终端簇位置被搬动而 query 结构不一致；或双面 asset 未进 GI query index（命中为 unknown 后重新归一）。待一次 mask-only GPU 读回区分。测试不改单面绕开。
- L4 判定为**实现缺陷**（`progress-b1-l4.md`）：换 `mesh.material` 为新对象时 `GpuRenderWorld` 新建 `GpuNativeMaterialScene`，其 `nextRevision` 从 1 重开，`GiRenderer` 只比 revision 故从不重建；`GiSceneMaterials` 常量是创建时私有拷贝，World 命中一直读旧 albedo，并持有旧 owner 的 query lease。r3 的色调变化来自非 World 路径，不能作证据。修复：`GiRenderer` 以 `(identity, revision)` 判定重建，旧 owner/lease 仍走提交后 fence 释放；`(identity, revision)` 并入 epoch 的 lightingKey，换材质开新 epoch、不沿用旧场。oracle L4 断言改为 `(identity, revision)` 必须变化，其余断言不变。复跑 `gi-b1-lifecycle` 10/10（L4：identity 1→2，b/r 1.844→2.582，字节不变，旧 materials 在最后绑定帧 1549 的 fence 后于 1550 帧释放 1 次）；`gi-b1-world-candidate`、`gi-toggle` 通过。
- `gi-quality` mask 段复核（`progress-b1-mask-canopy.md` 步骤 3）：在 L4 修复后的构建上，双面不透明冠层 0.2304 与单面 0.231 一致，指向冠层的 primary 全部 identity.x=1、lighting 全部被挡，无 unknown；双面 asset 已进 lease cut 与 query index。dilation 与 asset 缺失两条假设均否决。旧日志约 1.0009、CV≈0.0002 是样本整体被丢弃后重新归一的特征，推断为 L4 同一缺陷（换场景后沿用旧 GiSceneMaterials，材质无效，`gi_resolve_lighting` 丢样本），旧构建已覆盖，未做对照。完整 `gi-quality` 复跑通过（`lifecycle/gi-quality-after-l4.log`）。待补：mask 段记录 World 命中材质 valid 比例，防止材质无效被静默归一成开天。

## 2026-11-27 · 贴面 probe 重定位修复（sun-bounce 10 → 4 项失败）

- placement 读回：贴面 probe 均已重定位（w=1），但被推到实体另一侧（red-wall level 1 地板格点 y −0.40、墙面格点 x −0.45，墙脚格点留在体内；gallery level 2 同型）。View 同侧判定用的是重定位后位置，wrongSide 判定本身正确，错在 placement。
- 根因：格点落在厚实体正面上，最小距离跳过该面，朝内射线打到对侧背面，背面约 50% > 25%，`gi_relocate_probes` 按「在体内」沿最近背面推 closestBack + 0.1 格距，穿过整个实体。
- 修复（仅 `gi_relocate_probes`，约 30 行）：统计外侧射线（已证实 miss 与正面命中）及其平均方向；背面 > 25% 且有外侧射线时判为贴面，沿外侧平均方向离面 0.2 格距（同原正面退让），仍受 ±0.45 格距限制；无外侧射线时行为与原逐位相同。只移向 probe 本就可见的自由侧，误判时下一周期仍判在体内并停发 support，不会把能量带过遮挡。
- 否决：对贴面 probe 只偏移不拒绝——这些 probe 确在面背后，放行会漏光，且改同侧规则语义。
- 结果：red-wall 太阳三项进入 [single, multi]（measured/ref 0.94/0.94/1.00）；red-wall 天空、gallery 天空（屋顶下 0.87×multi、后墙 0.90×multi）进入区间。剩余 4 项均为 gallery 太阳（屋顶下地板 0.29×ref、阳光地板 0.445×ref，在区间内；两项色比由其派生），屋顶下变暗是不再借屋顶外缘 probe 的屋外阳光，屋顶底面只能靠 ≥2 次反弹照亮、被层级上限截掉。转合格需改为区间判定，属门槛语义变更，待用户确认。
- 回归：`gi-b1-leak` 28/28（最坏 0.017977，同修前）；bounce-reference、world-candidate、view-level-fallback、view-link-nearest、gi-quality、gi-b1-lifecycle 通过；typecheck、build:test、GI 单测与契约 12/12。记录 `.local/validation/gi-b1/progress-b1-surface-probe.md`，日志 `surface-probe/`。
