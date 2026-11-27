---
id: workstreams/vegetation-log
state: current
verifies:
  files:
    - docs/workstreams/vegetation.md
---

# 多尺度植被执行日志

只追加已完成模块的决策、变更和验证证据；当前计划在[执行工作线](vegetation.md)，实测在[性能页](../performance/vegetation.md)。

## 2026-11-25：架构重新选型

- 从 `fc80ce20` 的生产路径重新审查，独立写设计和执行页，旧装配路线封存。
- 选定按空间准入与视觉尺度选择，首测共享整株几何与保覆盖树冠；不继续旧部件展开或两遍代理深度方案。
- 原生几何/V7 与共享卡片切割继续保留；旧专属 ABI、Cook 和绑定按新闭包的切换线删除。
- 现有样本是历史证据；本次只做文档与源码追踪，未构建、未重烘、未跑 Node/GPU 或生产验收。

## 2026-11-25：V0.1 冻结输入，参考包阻塞

- [冻结入口](../../validation/labs/pine-forest/v0-freeze.mjs)从 `cook-input.json` 流式复核 90 个文件和原始 Blend 的尺寸与 SHA-256；封条 SHA-256 为 `747023bc1b37d20e676a9a0c2d8f1e1d82d81a4e4d9987cc2eb416561431bc7f`。`node validation/labs/pine-forest/v0-freeze.mjs <cook-input.json> <cameras.json> <new-protocol.json>` 在本机生成 `.local/validation/vegetation-v0-v7-20261125-230812/protocol-verified.json`，固定 72 个提交步/序列、8 个原机位以及贴地仰视、横摇、急转、远坡和三种光向的树冠距离序列；离线核对 8 个原机位与旧 `scene-info.json` 完全一致。
- RTX 2060 SUPER 主机的 Chrome `158.0.8127.37` 用旧示例加载参考 Release `862b92c3189db3fcddf17945fa5872fd509352d2860709e06ccdcec6755fcd30`，在 `CookedAssetPreparation.openGeometryMetadata` 报 `not an OEGPACK 7.0 pack`，帧号为 0。证据 `.local/validation/vegetation-v0-reference-20261125-230601/result.json`。这不是有效画面或性能基线。
- `npm --prefix engine run build:test` 后，用新 `PINE_FOREST_COOK_DIR` 调冻结输入的普通 `cook.mjs`。已读源目录，几何阶段未到 `ready`，原生 worker 报 `bad allocation`，本次未完成烘焙或发布。保留 `.local/validation/vegetation-v0-v7-20261125-230812/cook.log`；不覆盖旧资产，不把错误归为整机内存不足，也不自动重试或修改共享 Cook。
- [验证宿主](../../validation/labs/pine-forest/v0-run.mjs)用 `node validation/labs/pine-forest/v0-run.mjs <release-dir> <protocol.json> <new-output-dir> dense-forest smoke`；单一 `loadAssetRelease → attach → prepare → Renderer`，不加生产 A/B。Vite 入口、图像 kernel 身份和 Release Range 挂载做离线 HTTP 检查；真实 V7 加载仍待证。`timing` 是保留逐提交矩阵、jitter 与硬件时间戳的基础入口，不是已完成的 ROI/HDR、候选画质或净收益验收；本次未运行 timing。

## 2026-11-25：V0 首轮 A/B/C 筛选，未准入性能

- [候选工具](../../validation/labs/pine-forest/v0-fixtures.py)从冻结 `pine_sapling_small_b` 恢复源株、主干和 MASK 材质域；验证每个作者根矩阵与组件期望矩阵，不按总数判对。使用仓库已置顶的 `meshopt-pilot` 收据、同材质和独立路径产出全细节 A、整株 B50/B25、保主干分冠 C50/C25，以及四份保留全部根的半接管对照。双面阔叶是合成几何，只证明此模型。
- [普通 V7 烘焙入口](../../validation/labs/pine-forest/v0-cook.mjs)使用同一 compiler 与 `publishScenePackage`；本机产物在 `.local/validation/vegetation-v0-recovery-20261125/`。九份 Release 通过发布身份/块认证。默认离线 `verify-offline-scene` 对 A 报旧解码器 meshlet 计数错误；直接消费者在 `offline-geometry-verifier.mjs` 打开 V7 却调用 `decodeOegPackPageV5`。进程内只切到真实 `decodeOegPackV7Page`，其余页、Query、驻留和叶覆盖断言不变，九份几何均通过，证据 `runtime-v7-all-pages.json`。未改共享 verifier，也未将替换诊断算作默认入口通过。
- 全森林用当前源码隔离重建 native cooker。原限额和减少线程均复现 terrain `mesh 176` 所在 V7 `--domain-list` 组包装分配错误，并记录实际请求与峰值。只在验证进程显式预留诊断 headroom，仍按公共预算记账，保留 `full-reference-headroom.log`；不能用诊断当默认生产配方通过。
- [配方绑定相机](../../validation/labs/pine-forest/v0-specimen-protocol.mjs)从参考植物边界固定尺寸/光向；[采集](../../validation/labs/pine-forest/v0-capture.mjs)走生产 Surface 的 HDR/VisibilityKey/depth，保留完整八相位、VSM 就绪证据和 Release/协议/验证脚本身份。[矩阵入口](../../validation/labs/pine-forest/v0-matrix.mjs)串行调度；[比较](../../validation/labs/pine-forest/v0-compare.mjs)保留独立 2× A 与同分辨率诊断，[汇总](../../validation/labs/pine-forest/v0-decision.mjs)要求 A/A 先通过，同分辨率结果不冒充独立参考。原始样本 `quality-matrix/`，综合 `quality-decision.json`，更细 SSE 的 A/A 复核 `calibration-fine-sse.json`。数据与结论见[性能页](../performance/vegetation.md#v0-首轮筛选2026-11-25)。遮挡、投影阴影及时间判例未闭合，因此不运行候选性能排名。

## 2026-11-26：全量参考 V7 独立发布

- 已发布参考 `76df44cde029b55ffbf7211f4c322f00542bd975cefafa14f9bd8a6de755da54`。隔离内存预留阶段完成先前失败的 terrain 包，恢复默认线程后复用已认证行动；产出全部几何、纹理和 Release 后，`asset-size-geometry.mjs` 的统计读取报 `Pack accounting read exceeds its bounded extent`。`full-reference-accounting-extents.json` 核对到一个 2,097,952 字节的 SDF 目录被当作单次读，超出该工具的 524,288 字节读上限。未篡改此失败状态或收据；用 `scene-package.mjs` 独立认证发布到 `full-reference-published/`。
- `full-reference-published-v7-pages.json` 逐页验证生产 V7 解码、Query、驻留属性和全源叶覆盖；发布侧身份/数据和全源放置数量相符。验证用的进程内 decoder 选择不作为共享 verifier 修复。原始日志是 `full-reference-resumed.log` 和 `full-reference-resumed/result.json`。
- `full-reference-published-gpu/result.json` 实际经过当前生产 Loader 与 Renderer，附着全部运行时放置、完成非 bootstrap 首帧，原生 TAA 与设备 VSM 档已准入；没有运行时错误。首帧仍在 refinement，不能宣称 VSM 和流送达到稳态。候选复跑的配方与九份源哈希一致，九份均保留相同作者变换、材质和八份编码图像产品身份。
- `full-reference-settled-gpu/result.json` 对固定 `dense-forest` 另做稳态验证，首帧通过但超过稳态窗口；仍有帧提交，最后进度是 `refining`，`vsmValid`、`texturesFull` 与 `geometryTarget` 均未就绪。没有设备异常或截图/计时资格。保留失败证据，不放宽窗口、不改生产效果和资源门。

## 2026-11-26：V0 退出门复核，未选定

- 同一 Release 和固定协议用 `v0-run.mjs … dense-forest diagnose` 重跑原稳态窗口。`full-reference-diagnose-gpu/result.json` 逐步区分队列完成、需求回读和收敛样本接纳：几何持续发布使尚在途的样本落后于收敛下限；此外实际工作头记录主/光视图截断，阴影仍有待完成页，纹理未齐。未变更生产容量、调度或准入判定。
- 针叶新增 `aligned-reference` 诊断，把 2× 奇数采样像素和 1× 八相位射线对齐，保留各自分辨率下的生产管线。`alignment-pine.json` 仍未通过 A/A 自校准。1× A/A 重跑为正控制，B25 真实简化为同分辨率负例；两者都不是独立真值。C50 不准入，但不据此否决所有几何方案。
- [组装夹具](../../validation/labs/pine-forest/v0-composite.mjs)保留冻结候选与材质，给三份普通 V7 Release 加两树、墙、贴地接收面与独立画外投射者。[对照](../../validation/labs/pine-forest/v0-composite-compare.mjs)读最终键、反向深度、生产直射光中的 VSM 可见度和已提交 TAA 历史。首版投射者只在 ROI 外，不算画外证据；第二版用参考 AABB 验证完整视口切除再比较投影。运动只验证同档路径，不能代替换档或溶解门。
- **决定**：保留原架构方向和现役代码，不给 Pine C50 或合成阔叶 B50 生产权限。按[实测](../performance/vegetation.md#v0-退出门复核2026-11-26)保留针叶投影、合成阔叶背光反例；未跑接管性能和 V1 生产切换。独立校准与共享密林基线是继续选型所需证据，而不是未提交的实现进度。

## 2026-11-26：V0 整卡收口，可证否决

- 在同一 V0 卡内补做覆盖足迹、独立采样相位、SSE 和容量归因；冻结源与相机协议哈希再次一致，定向 `SceneRefinement`、几何遍历计划页和流送合同检查通过。前光 A/A 在匹配 MASK 覆盖足迹的诊断下可复现，独立 supersample 仍显示相位/分辨率差异，未把诊断门改成验收门。
- 组合判例最终否决当前候选：Pine C50 镜头外投影 IoU `0.858`，合成阔叶 B50 背光整株 luma `0.850–0.872` 且同分辨率复现；运动揭露无结构性空洞，但不能挽救投影/背光反例。证据目录为 `.local/validation/vegetation-v0-recovery-20261125/`，本轮补充在 `closure-20261126-015349/`。
- `64 MiB → 128 MiB` 容量诊断仍未在原 `180 s` 窗口达成 view-settled，不能从中推导净收益；这只保留为共享密林性能缺证。V0 画质候选已可证否决，正式状态收口为“未选定”，不进入 V1、不跑 `0/50/100%` 排名。
- 已跑 `npm run check:quick`、`git diff --check`、V0 脚本语法检查和三项定向 Node 合同检查（32 pass）；未跑正式候选 GPU timing、全量 V0 registry 闭合或生产切换，原因是候选先被画质硬门否决。

## 2026-11-26：纠正退出状态，缩小参考与基线缺口

- 上一条“已闭合”超出了证据：合成阔叶 B50 只否决已测背光域；针叶阴影偏差没有冻结的淘汰阈值，且独立参考尚未达到全域自校准。状态恢复为 V0 未闭合，方向代理仍是本卡的条件分支。
- 在同一生产 Renderer 验证宿主增加相位积分诊断，独立 2× 样本匹配目标覆盖足迹；正控制识别到可用的诊断点，B25 负例能复现真实覆盖损失。小尺寸和背光仍不齐，C50 不准入。判定器实证拒绝以诊断替代正式 `2x` 参考。[实测与复现](../performance/vegetation.md#v0-多相位参考与密林归因2026-11-26)。
- 用[密林证据汇总](../../validation/labs/pine-forest/v0-baseline-evidence.mjs)复核相同 Release/固定协议下的两档 packet；几何节点截断与 VSM/流送未稳态不能靠扩大 packet 解除。共享生产路径为真实前置，不越界改 owner，不跑接管计时，不进入 V1。
- 复测原八相位和画外投影采集、`view-geometry-coverage`、`vsm-resident-raster`、三组定向 Node 合同及 `check:quick` 均通过；不把这些局部通过写成全量验收。

## 2026-11-26：重构 V0 执行合同，不改变验收状态

- [V0 执行卡](vegetation.md#v0树冠表示端到端选型)明确卡内可补的参考、组合与判定缺口，单列共享密林前置及解阻证据；保留原失败记录，按产物身份续跑。
- 隔离屏幕筛选、诊断比较和单次计时不再与正式验收混用。冻结目标、生产边界及条件分支不变。本次只更新文档和仓库设计 skill，未实施或验收 V0，不放行 V1。

## 2026-11-26：V0 R 线出口

- 原批准候选集（B50/C50/B25/C25/BA50/CA50）对 Pine 与合成阔叶均在 Q 适用档内可重复失败，可证否决。
- 超集 CA50g（`--area-gain 0.97`）、C75、CA75 未经批准扩集，只作线索：Pine C75 `80–320 px` 三光向合格、`48 px` 前/顶光稳定失败；组合判例（交叠/墙、视口外投射者、`160 px` 横摇）硬失败 0，画外阴影 IoU `0.698`（C50 `0.858`），诊断风险。阔叶 C75/CA75 失败，误差来自轮廓。
- 代码：`v0-fixtures.py` 加 `--area-gain` 与 C75/CA75；`v0-composite.mjs` 接受 C75。记录 `r-line-exit-20261126.md`。无生产权限，下一步 S 线，参数不扫描。

## 2026-11-26：V0 S 线出口，V0 闭合（可证否决）

- 按修订参数冻结 4 档（15k/30k 用现行夹具代码重生成，60k/120k 沿用 split 版；weld 版只作历史诊断，未烘焙），全部经普通 V7 发布。`v0-page.mjs` 新增 `traceWork`：只读包装各 View/光视图已有的工作状态回读环，timing 与积分采集附生产控制头（访问节点、峰值波、遍历/packet 截断），不新增回读或提交。
- 工作资格：逐株 15k 无截断；30k packet 三角截断；60k/120k 节点波 `254,631/524,596` 超 `131,072`。tile 四档全部无截断，访问节点 `849→6,775` 随 tile 数增长；无截断区间斜率约为逐株的 1%，结构上打破实例下限。
- Q（整帧 1080 px ROI）：`v0-q-metric.mjs` 改为采集带截断即参考/候选不合格，因此只有 15k 适用。tile 两种子 `E/N 15.25/15.27` 失败；新增已知负例 D25（`v0-tile-fixtures.py --negative-only`，去掉每第 4 个实例）`E/N 7.35` 失败，判定器有区分力。冻结 tile 配方可证否决；正式计时记“不适用”，单次诊断 p95 只入性能页。
- **决定**：V0 按三线出口闭合为可证否决，不进 V1、不动旧生产链。否决方案：靠截断参考判 60k/120k tile（参考缺几何）、为让 tile 过门而调简化参数或新增候选（须用户确认）。能改变结论的证据与待决事项见工作线状态。
- 过程中 15k tile 烘焙两次报 `Source dependency changed during compile`（与并行重写夹具目录有关），第三次在无并发写入时通过；未改共享 Cook。

## 2026-11-27：V0 结论降级为诊断，开 V0b 与 G1

- 三个小验证（证据 `.local/validation/vegetation-v0b-s1-20261127/`）：S1a 同一 A Release 只改 SSE（1/4，256 相位，前光），现行 `E ≤ 3N` 把引擎自己的 LOD 切换判失败（Pine 5/6、阔叶 4/4 个几何有差异的档）；Pine SSE4 在 `112/80/48 px` 能量 `0.953/0.928/0.825`，现役 LOD 小尺寸已丢覆盖。S1b 同一 C50 仅因参考相位从 64 换到 256，`48 px` 的 `E/N` 从 1.53 变 3.58。S1c 15k 逐株调用 `invalidateVsmPages()` 后光视图选中约 26.6 万簇、峰值波 65,257、单帧 246–264 ms，4 帧后回到缓存；此前计时只覆盖缓存稳态。
- 15k 档 S 线裁剪边长 12.9 m、1 个 tile，基本是地被；σ 放宽到 8 px 时 tile 与 D25 的 `E/N` 持平（50.4/50.2），16 px 时 tile 更好。原 S 线“比去掉 1/4 植株还差”只在 σ=1 成立。
- **决定**（用户批准）：V0 三线出口保留为“旧尺子下的诊断”，不改写；结构结论“访问节点随 tile 增长”保留。开 [V0b](vegetation.md#v0b同画质判定重标定与远景树冠聚合复判)：判定器锚定生产 LOD、按 σ=1/2/4 多尺度判，能量/亮度 `0.95–1.05` 冻结不动；远景只判树冠，地被留 V3；C1（卡片簇）为唯一新增候选；C3 方向代理不批。共享遍历容量另立 [G1](view-geometry-capacity.md)，是 V1 前置之一，VSM/流送前置归各自 owner。
- 否决：继续用 `E ≤ 3N` 作画质门（拒绝生产 LOD）；用 σ=1 整帧 ROI 判远景聚合；只以缓存稳态帧计阴影成本。
- 验证侧改动：`v0-page.mjs` 增 `traceWork.rows`、按尺寸工作窗口 `workBySize`、协议 `diagnostic.vsmInvalidatePose`；未改生产源码。

## 2026-11-27：V0b 判定器 v2 冻结，R 线重判

- `v0-q-metric.mjs` 升到 v2：能量/亮度 `0.95–1.05` 冻结；形状门 `E_σ ≤ max(3N_σ, E_lod,σ)`，σ=1/2/4 全部满足。判定器适用 = A/A 过、生产 LOD 锚点（A@SSE4 对 A@SSE1，256 相位）能量/亮度在带内、所有负例（B25、T1 平移 1 px、R15 绕竖轴 15°）判失败。冻结后未再按候选调参。
- 首版重判误用细 SSE1 A 作参考，候选（SSE4 采集）天然多一档 LOD 误差，结果几乎全判失败，已作废；改用与候选同条件的生产 A 参考。
- 结果（[实测](../performance/vegetation.md#v0b-判定器-v2-校准与-r-线重判2026-11-27cpu)）：Pine C50 在前光 112–320 px、背/顶光 160–320 px 合格，R 线 Pine 出口由“可证否决”改为**缩小范围**；Pine 更小尺寸判定器不适用（现役簇 LOD 自身能量 0.825–0.953）。合成阔叶全部候选可重复失败，维持可证否决。C75 320 px 处于边界，维持线索。
- 下一步：树冠远景判例（只取树、48 m 见方三档，61–199 m）逐株/冻结 tile 夹具 Cook 中；C1 烘焙方案待定（不在 CPU 重写材质节点图）。

## 2026-11-27：V0b 闭合（树冠远景与 C1）

- **树冠远景判例**：只取树，林外固定机位 `(0, 14.76, -160)`，分 near、mid、far 三档。锚点规则为“无截断的最细 SSE 对生产 SSE4”。near（A 裁剪 26 m，73–97 m）锚点用 SSE3，判定器适用，冻结 tile 正式判 **failed**：能量 0.891、亮度 0.879 出带，E/门限 3.8/5.7/5.6。mid（SSE2 锚点）与 far（SSE1 锚点）的生产 SSE4 自身丢失覆盖，能量 0.880/0.747、亮度 0.814/0.646，判定器**不适用**；诊断口径下 tile 比逐株 SSE4 更差。
- **C1 卡片簇**（只做 near-cropA）：平面选择用 Décoret 贪心，1 px、64 张/tile，共 370 张卡，按源面积只承接 69.6%。烘焙依次尝试了三条路：GI capture 路径因生产缺陷不可用（缺 alpha 的 MASK capture 编译失败，归 GI owner）；方案 D（生产 Renderer 加调试视图）可行，但诊断显示针叶不透明面积只占投影并集的 8–13%，按源一致的阈值 MASK cutoff 0.5 二值化后卡片几乎全空；改用 alpha hash 的设想经源码核对不成立，源针叶并不走 hash，只给卡片开 hash 等于另造开关。C1 **可证否决（结构性）**，不出 Release。记录 `.local/validation/vegetation-v0b-canopy-20261127/c1-canopy-near-cropA/c1-exit.md`。
- **V0b 出口**：判定器 v2 冻结。Pine C50 单株**缩小范围**（前光 112–320 px、背/顶光 160–320 px）。合成阔叶可证否决。远景树冠聚合（冻结 tile、C1）在 near **可证否决**，在 mid/far 因生产 LOD 覆盖缺失**不适用**。
- **需另立 owner 卡的发现**：(1) 现役簇 LOD 在远景树冠上大面积丢失覆盖，随距离加重（几何 owner），这是远景同画质判定的硬前置；(2) 细 SSE 下主视图 packet 三角载荷预算在约 2.4M 三角/帧开始截断（G1 开放项）；(3) GI P3-S1 capture 对 coverage 拆分的 MASK 材质不可用（GI / Native Shading owner）。
- **验证侧新增**：`v0-canopy-fixtures.py`、`v0-c1-bake*.mjs/html`、`v0-c1-diag.py`、`v0-c1-smoke-check.py`。没有改生产源码。

## 2026-11-27：V0 闭合（C50 接管净收益）——可证否决

- **夹具**：现有 S 线 15k/30k 裁剪里 C50 的原型 `pine_sapling_small_b` 为 0 株 / 2 株（约 30 px），合法接管域为空，所以新建 `v0-takeover-fixtures.py`，以 small_b 群落为中心逐株裁剪。遍历 7,128 个候选机位，最多 4 株同时落在 160–320 px。替换身份逐株核对（世界包围盒误差 6.7e-8 m，其余实例逐字节等于源）。初版机位在地面下 1.73 m，抬到地面 +1.6 m；15k 主视图 packet 三角截断 2.8–7.1 万，按卡规则缩到 12k，截断归零。Cook 前后输入哈希一致。
- **结果**（[实测](../performance/vegetation.md#v0-c50-接管净收益与画外阴影复核2026-11-27rtx-2060-super)）：3 轮交错，0/50/100% 稳态 GPU 中位 7.77/7.75/7.77 ms，p95 净差 0.36 ms < 轮间波动 0.91 ms；100% 只少 0.6% 三角，因为生产簇 LOD 在该尺寸已给 A 选了粗切割。画外阴影 A/A 噪声底 0，A/C50 投影少 20%、IoU 0.664，无硬失败。
- **出口**：同画质不净赚，V0 **可证否决**，C50 不作为 V1 中景单株档，V1 不开工。
- **否决的做法**：在现有 S 线机位上跑 0/50/100%（接管域为空，测的只是噪声）；15k 规模硬跑（packet 截断会让对照失效）。
- **分工纠偏**：一开始把夹具、Cook、身份证明和汇总整包交给子 agent，违背“子 agent 只做长 GPU 实验”的本意，已收回由 lead 做。
- 证据 `.local/validation/vegetation-v0-c50-takeover-20261127/summary.md`。没有改生产源码。

## 2026-11-27：路线重选——实例层级 + 树分档 + 地被交接

- **决定**（用户确认）：瓶颈是作者实例数（树零件 1,190,538 + 地被 877,652），不是单株三角数。新设计 [实例层级植被设计](../design/eengine-vegetation-instance-hierarchy-2026-11.md)，工作线重写为 A–E 五个大模块；旧多尺度设计与 V0 工作线归档到 `docs/history/`。
- **否决依据（均为推算，未新跑 GPU）**：每原型整网格合并存储约 24 倍（6,134 万 vs 259 万三角）；单株减面、tile 合并、卡片簇沿用 V0/V0b 证据；体素作 impostor 的后备。
- **推算**：组 256 视锥剔除后 dense-forest 快照实例约 70.6 万（逐个视锥内 54.7 万，组粒度保守）；树分档 B1 每帧零件根约 4.2 万、退路 B2 约 34 万；地被 30 m 接管后近处约 4.6 万。脚本 `.local/tmp/{group-cull-estimate,band-estimate,tree-size-estimate}.py`（只读）。
- **推进纪律**：每模块先按源码出成本卡与上限，实测偏差 > 15% 先查推算；不以实验探索方向。
- 检查：`check:docs` 通过。未改源码，未跑 GPU。
