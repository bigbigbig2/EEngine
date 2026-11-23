---
id: gi-world-v4
state: current
verifies:
  files:
    - docs/design/eengine-gi-world-v4-2026-11.md
    - validation/labs/gi-visual/bistro-walk.mjs
    - validation/labs/gi-visual/page.mjs
    - engine/src/render/gi/v3/GiWorld.ts
    - engine/src/render/gi/v3/GiRenderer.ts
    - engine/src/render/gi/v3/GiWorldSource.ts
    - engine/src/render/gi/v3/GiWorldResidency.ts
    - engine/src/render/gi/v3/GiWorldResidencyPlan.ts
    - engine/src/shaders/gi_world_residency.ts
    - engine/tests/contract/gi-v3-world-residency.test.mjs
---

# GI 世界端 V4

## 状态

- 阶段：0 基本完成；1 已提交（`c1290804`，另有 VT 缺页修复 `9715c32a`）；**2 追踪语义、brick 缓存、合成混合、过度遮挡**代码完成（2026-11-23，未提交），模块级检查通过：check:quick、test:node（0 新增失败）、GPU oracle `gi-v3-trace` / `gi-v3-voxel` / `gi-v3-world` / `gi-v3-screen-shaders` / `gi-v3-lighting` / `gi-screen-equivalence`（GTX 1650 Ti）。
- 阶段 2 现状：
  - 追踪结果只剩 hit / miss / exhausted：`pending` brick 退到粗一层继续追（最粗层的 `pending` 当空），project 不再顶替射线，天空可见度按全部射线统计。
  - brick 辐射度缓存：每个 ring 行一项（f32，64 B），世界光照的体素更新和屏幕 probe 每帧按行的相对定点累加（刻度 = 上一采样帧峰值的 2 倍），下一帧 `schedule` 合并；步数用完的射线读终点缓存，带它的天空可见度。空 brick 里没有样本时由粗一层（包含表面的大 brick）回答。
  - 过度遮挡：体素覆盖率 = 几何覆盖率 × alpha；单一朝向的格子是平面体素，只有穿过赢家三角形平面的射线才被挡；其余格子按盒子、覆盖率为 2 × 面积。
  - 合成：GI 与"漫反射 IBL × probe 天空可见度"按 probe 置信度混合（置信度 0 时 GI 占一半）。
  - 屏幕参考 fixture 重新冻结为 `V4-2`。
- 阶段 0 结论（数字见[性能基线](../performance/README.md) 2.2k）：
  - Bistro 静止时需要 2609–2752 个物理槽，没有容量拒绝，4096 够用。
  - 天空光丢失的主因是体素过度遮挡（打中体素的射线 57–90%，看到天空的 0.8–36%，体素自身辐射度偏红），阶段 2 已针对处理。
- 未完成：Bistro 的 CPU 路径追踪参考（本机没有源 GLB）；仰视机位的体素 / 深度缓冲天空可见度对比；同一次运行里的 GI 关基线。
- 验收（2026-11-23，Sponza 闭合，基线 `mipbias`；第三次 `2026-11-23T00-32-21.370Z-v4-feedback`）：
  - **修了一个阶段 1 的 bug**：VT feedback 缓冲每帧轮换（3 个槽 + disabled），GI 的源绑定却按 feedback 缓冲判断是否过期，每次轮换都当成换源，以"initial"重新采集并把所有行标成重建。第一次闭合里记的"走动重建 0–1 次"是我读错了，实际是每 10 s 73–90 次。现在 feedback 组按帧选取，走动时只剩 3–7 次 unseal 重钉页。
  - 走动：长帧 75 → 9 / 8 每 10 s（优于基线 14 / 25）；出帧 37.7 / 36.0 FPS（基线 41 / 38，回归项仍失败）。同页 GI 关时 53.5 / 52.4 FPS，开 / 关 = 0.70 / 0.69，**目标 0.85 未达标**。
  - 走动时 GPU 帧 p50 24.8 / 25.9 ms（静止 20 ms），GI 合计约 7 ms，其中世界端建造约 3 ms/帧（覆盖率 1.7、材质 0.9、residency 0.5）。
  - 静止 D CV 0.074（第一次闭合 0.10，换源导致的反复重建是原因），闪烁不倒退，运行时开关 GI 正常。
  - 画质：参考亮度 1.19 / 0.95 / 1.11（在目标内，arcade 比基线 0.96 亮，回归项失败）；太阳项 1.63 / 1.39 / 1.32，天空项 0.48 / 0.70 / 0.55（目标 ≥ 0.8）；体素 / 网格天空 0.78，probe / 体素 1.27（天空审计改成按阶段 2 的平面与覆盖率判定后）。阶段 2 前太阳项就有 1.18–1.34，阶段 2 让太阳项和天空项一起升了约 20%。
- 下一步：(1) 走动开 / 关比 0.70 → 0.85：世界端建造每帧约 3 ms，需要减少工作量（每个 brick 的 cluster 引用太多、同一 cluster 在各层各 brick 重复解码），属于设计级改动，先出方案；(2) 太阳项偏高、天空项偏低；(3) Bistro 走动和阴影对比。

## 目标与验收

见设计的"目标、预算与非目标"和"分阶段实施与验收"两节，本页不重复。

## 当前设计

以设计文档为准；实施中的偏离直接改设计文档对应一节，并在下面的决策记录加一行。

## 施工步骤

| 阶段 | 状态 |
| --- | --- |
| 0 指标与诊断 | 基本完成（参考图与仰视天空对比待补） |
| 1 GPU 常驻与局部更新 | 已提交（`c1290804`） |
| 2 追踪语义、brick 缓存、合成混合、过度遮挡 | 代码完成；check:quick、test:node、6 个 GPU oracle 通过 |
| 验收 | 阶段 1、2 都完成后做一次（见下） |
| 3 SSSR 退到世界追踪 | 未开始，单独验收 |

### 阶段 1 的内容（2026-11-22，读代码后定，一次做完）

一个改动里完成，同时切换生产 ownership、删除旧路径，不分小步、不保留并存期：

- **来源按 L4 窗口采集**：实例快照、cut、页检查、cluster / 资产覆盖 catalog 只在 L4 窗口原点、场景实例、Product 内容版本、材质版本或就绪页集合变化时重建，细层窗口移动不再触发。
- **常驻目录**：rows 固定为 5 × 12³ 个，按 ring 下标寻址，跨帧保留；各层原点放在 uniform 里；`residency_scroll` 把键变了的行标成 `pending` 并释放槽位，其余行的槽位、内容和光照历史不动；只对 `pending` 行分批跑 count / scan / scatter；lookup 直接从 rows 生成，去掉 `ring_buckets` 和冲突状态。
- **体素存储按来源绑定**：`GiVoxelWorld` 的 bind group 和段参数按来源缓存，窗口移动不再新建；`build_begin` 从常驻目录的 pending 批取数。
- **物理池**：保持 4096；L4、L3 预留槽位，L4 建完才让追踪用世界；池满时把最细层、最远的 `surface` 降回 `pending`。
- **帧内编码**：CPU 每帧只写各层原点和主 View 相机；滚动和建造批并进当帧命令，只有来源重建时才开准备事务。
- **删除**：`GiWorldDemand`、`GiBrickPool`、`gi_world_coverage.ts` 的整表 pass、`GiRenderer.schedule` 的 0.4 m 触发和每次走动的准备事务；对应合同测试和 oracle 一起改。

**阶段 1 只做模块级检查，不跑浏览器**：check:quick、test:node（不新增失败）、新增的合同测试（细层原点变化不重建来源；原点移动一格只有 12² 行变 `pending`；窗口反复移动时绑定缓冲数量不增长；池满淘汰顺序）、改动过的 WGSL 离线校验。GPU oracle 只用来确认着色器能编译，可用内存不够时跳过。

### 验收（阶段 1、2 都完成后做一次）

世界端重构没做完时，走动帧率和阴影亮度都还不是最终形态，中途测没有意义，所以只在阶段 1、2 都落地后测一次：

- **性能**：Bistro、Sponza 走动出帧 ≥ 关 GI 时的 85%，10 s 内主线程间隔超过 50 ms 的次数为 0。
- **画质**：Sponza 天空项 ≥ 参考的 0.8；Bistro 阴影亮度与参考相差 ±30% 以内；Sponza 走廊不漏天空光（闭合的静态 D、闪烁指标不倒退）。
- **方式**：`bistro-walk.mjs` 和 Sponza 闭合各跑一次，由你决定自己跑还是让我跑。

## 决策记录

- 2026-11-22：Bistro 没有源 GLB，阶段 0 的 Bistro 画质指标先用"同一固定曝光下 GI 开 / 关的阴影亮度比"，CPU 参考图后补。
- 2026-11-22：阶段 0 后把过度遮挡的修复（按覆盖率透光、brick 内真距离场）提前到阶段 2；物理池保持 4096。
- 2026-11-22（阶段 1 拆分）：设计第 6.2 节的"每批 brick 在 GPU 上做几何查询、GPU 读页表"阶段 1 不做。读代码发现现在的查询域是所有 brick 包围盒的并集，而 L4 窗口（约 307 m）包含所有细层窗口，所以来源 cut 实际只取决于 L4 窗口和场景内容。阶段 1 改为"来源按 L4 窗口采集、M1 的 count / scatter 只跑 pending 行"，CPU 页检查只在来源重建时做一次。这样同样去掉了走动时的重建，又避开了第 11 节"GPU 读虚拟几何页表"的风险；只有来源 cut 撑不住更大场景时才回到原方案。
- 2026-11-22（阶段 1 实施）：实例内容变化时所有行都标成重建（`build` 位），没有按实例只失效它前后包围盒覆盖的 brick（设计 6.2 的"静态和动态分开"）。Bistro、Sponza 全是静态几何，实例只在加载时变化；动态实例留到需要时再做。
- 2026-11-22（阶段 1 实施）：池满淘汰在 GPU `residency_select` 里做：上一帧有 starved 行且空闲槽为 0 时，按"最细层优先、同层最远优先"把至多一批 `surface` 降回 `pending`（标 starved，只在有空槽时重试），顺序与 `giEvictionOrder` 一致；预留比例 L4 5.2%、L3 18.5%（4 级 12³ 时为 90 / 320）。
- 2026-11-22（阶段 1 实施）：世界状态（每层 pending 行、空闲槽、starved、累计滚动 / 淘汰）每 8 个批次帧做一次延迟回读，只用于"是否还需要编码批次""最粗层是否建完""能否释放源页"，不参与当帧控制。世界就绪改为"最粗层没有 pending 行"。
- 2026-11-22（阶段 1 实施）：源页释放（seal）后再滚动，会用同一个捕获重新钉页生成新 generation（原因记为 unseal），不重新采集。
- 2026-11-23（顺带修复）：GI 体素构建靠文本替换在材质的 VT 缺页返回上挂 `gi_vt_invalid`，原文是 `if hit.generation == 0u`。`cc7a6a02`（VT 采样 helper 单调用点）在 `native_vt_lookup` 里加了局部 `var generation`，WorldRay 材质规划会给所有声明过的标识符加命名空间前缀，结构体字段一起被改成 `hit.world_ray_gi_0_generation`，替换从此不再命中：缺页的 brick 被当成已建好、反照率为 0 发布，也不写 wanted 反馈。改为 `giVtMissHook`：正则接受任意前缀，VT 材质一处都没挂上就直接报错，不再悄悄失效；加了合同测试。`gi-v3-voxel` 由失败转为通过（缺页 8 个 brick 保持 dirty / Unknown，补页后全部建完）。
- 2026-11-22：阶段 1 不再拆成小步，一个改动完成并切换；阶段 1 只做模块级检查，不跑浏览器。浏览器验收（走动性能 + 画质）推迟到阶段 1、2 都完成后做一次：世界端没重构完时测出来的走动帧率和阴影亮度都不是最终结果，中途测是浪费。设计第 9 节同步修改。
- 2026-11-23（阶段 2 实施）：brick 辐射度缓存按 ring 行存，不按物理槽：空 brick 没有物理槽，而步数用完的射线大多停在空 brick 里。写入走每行 16 个原子字的定点累加（每行每帧至多 256 个样本），下一帧在 `schedule` 里合并（复用这个 pass，pass 数和 timestamp 槽不变）；行换了 brick（键哈希不同）时清零并丢掉这一帧的样本。光照事件时合并权重至少 0.5。
- 2026-11-23（阶段 2 实施）：设计 6.6 的"brick 内真距离场"改为平面体素。现有 r8 距离已经是精确的欧氏盒距离，细结构变胖来自命中判定（进入占据格子即命中），不在距离场；所以单一朝向的格子存赢家三角形平面（8 位偏移），射线只在穿过平面时命中，覆盖率 = 格子内三角形面积 / 平面截面积。墙角、曲面、薄的闭合几何仍按盒子，覆盖率 2 × 面积（细线、灯杆在粗层不再整格挡光，闭合实体两面仍挡满）。
- 2026-11-23（阶段 2 实施）：合成按 probe 置信度混合，置信度 0 时 GI 权重 0.5（`NATIVE_GI_FRESH_WEIGHT`），静止收敛后仍是纯 D；没有 GI 支持的像素用"漫反射 IBL × probe 天空可见度"，不再是不遮挡的 IBL。
- 2026-11-23（阶段 2 实施）：诊断视图 `gi-unknown-rays` 改为 `gi-cached-rays`（读 brick 缓存的射线比例）；lab 里 CPU 追踪的 `pending` 也改为退到粗一层，但不做平面判定，只作诊断。
- 2026-11-23（阶段 2 返工）：缓存最初用绝对定点（步长 1/1024）加 f16 存储，合成场景（辐射度约 1）测不出问题；但 Sponza 的 D 只有 1e-4–5e-3（上次 lab 的 metrics），样本会被量化成 0，缓存在真实场景里读出来是黑的。改为按行的相对定点：样本先记峰值（atomicMax 正浮点的位模式），下一帧以 2 倍峰值为刻度、±4 截断、2^20 精度累加；存储改 f32（每行 64 B）。行第一次被采样的那一帧只记峰值，晚一帧开始累加。`gi-v3-lighting` 加了 1e-4 辐射度下的缓存检查（c00 与解析值 0.282095 × 4π × L 一致）。
- 2026-11-23（验收返工）：建造批在走动时集中在一帧，先加每帧引用预算 `buildReferenceBudget`（默认 512 个"brick × cluster"引用；一批的第一个非空 brick 总会放行；超出的 brick 保持 pending 到下一帧）。实测（`walk-timing.mjs`，Sponza 回廊、中庭，每帧 1/30 s 路径时间）：L0 brick 每个 75–300 个引用，一个建造帧约 445 个引用；覆盖率 p95 12.6 → 8.8 ms，resolve 3.3 ms，residency 1.9 ms。试过但更慢、已撤回的：每个引用一个 workgroup（全局原子争用，约 80 ms）、每 8 个引用一个 workgroup（39 ms）、每 brick 8 个 workgroup + workgroup 内累加（21 ms）、resolve 每 brick 4 个 workgroup（3.8 → 8.6 ms）、三角形按行分给 lane（15–17 ms）、三角形包围盒剔除（无变化）、轻量多边形裁剪（无变化）。结论：单个 brick 内的串行和 GPU 吞吐都不是能靠改并行方式解决的；预算之所以帮不够，是因为最密的 brick 本身就有约 300 个引用，必须一帧做完。下一步改成跨帧续建：一批的引用按固定窗口分几帧覆盖，最后一帧再 allocate / resolve / publish。
- 2026-11-23（验收返工）：世界端建造的 pass 加了 devtools 计时 scope（307–314：residency scroll / batch、slot release、build control、coverage、allocate、resolve、lookup），原来它们算在"未计时"里；新增诊断 `validation/labs/gi-visual/walk-timing.mjs`（走动路径上逐帧 GPU 计时和每帧建造批的引用数）。
- 2026-11-23（验收返工）：建造批改为跨帧续建。`build_begin` 成为状态机（scratch 头：phase / count / 下一窗口 / 窗口数 / 本帧窗口），每帧每个 brick 覆盖 `buildWindowReferences`（16）个引用；第一帧清 cell，最后一帧检查行是否还属于这一批（滚出窗口的行标 `BUILD_STALE`，什么都不写），再 release / allocate / resolve / publish。在途期间 store 置 residency 控制字 `buildBusy`，`residency_select` 不选新批并保留上一批的计数（行仍算 pending，所以 CPU 继续编码批次）。源 generation 变化时 CPU 清掉在途状态，行保持 dirty 下次重选。窗口 32 时走动帧 p95 29–30 ms，16 时 27.5–29 ms、几乎没有尖峰，取 16；批引用预算从 512 提到 2048。`gi-v3-voxel` 加了等价测试：窗口 1 跨 70 帧建造，与一帧建造的占用、距离和体素记录逐字相同。
- 2026-11-23（验收返工）：VT feedback 组改为按帧选取（每个材质 bin 一个 WeakMap，feedback 缓冲是固定的 4 个），源绑定不再含 feedback，删掉 `needsRebind`。原来材质集按材质数组缓存、bin 里却嵌着第一次的 feedback 缓冲，所以重新绑定本身也没换到新缓冲。`gi-v3-world` 加了交替 feedback 缓冲不换源的检查。
- 2026-11-23（验收返工）：天空审计（`sky-audit.mjs`）的 CPU 步进改用阶段 2 的判定：平面体素只在穿过平面时挡，按覆盖率概率挡。之前把所有占据格子都当实心，三次闭合的体素 / 网格天空都是同一个 0.7396，量不到阶段 2 的变化。`walk-timing.mjs` 加了 `--realtime`（同页 GI 开 / 关的实时走动出帧）。

## 待验证问题

- L4（最粗层）查找表里静止时仍有 38 个"未知"（现 `pending`）brick（阶段 0 第 2 次运行），原因未查；阶段 1 让最粗层常驻后应为 0（验收时确认）。阶段 2 起最粗层的 `pending` 被当空穿过，若仍存在会漏天空光。
- 平面体素在真实场景里的漏光：只有合同测试和 `gi-v3-trace` 的合成平面覆盖；Sponza 走廊漏光检查放在验收里。
- brick 缓存的时域响应（光照事件 0.5）和定点精度（1/1024，按辐射度缩放后）只在合成场景验证过。
- `gi-v3-sponza`（完整 Sponza）没跑，留到验收。
- 池满淘汰只有合同测试覆盖排序规则，真实场景里没触发过（Bistro 需求 2.7k / 4096）。
- 体素过度遮挡里，粗层实心化、细结构变胖、步数上限各占多少（阶段 2 用仰视机位量）。
