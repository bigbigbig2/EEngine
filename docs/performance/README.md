---
id: performance/readme
state: current
verifies:
  files:
    - AGENTS.md
    - docs/MASTER.md
    - docs/PRODUCT.md
    - docs/VALIDATION.md
    - docs/architecture/native-shading.md
    - validation/labs/architecture-reconstruction/run.mjs
    - validation/labs/gi-visual/gate.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/component-ledger.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - tools/diagnostics/lib/roofline-model.mjs
    - tools/diagnostics/quick/run.mjs
---

# 实时画质与性能测量规约

[总控](../MASTER.md) · [Runbook](../design/eengine-universal-runbook.md) · [架构与测量反例](../design/eengine-universal-rendering-2026-12-22.md)。本页定义怎样裁决，不保存任务状态。原逐机位表及全部未决项已冻结在 [迁移前账本](../history/pre-universal-2026-12-22/performance/README.md)，不再用其状态列推导通过。

## 1. 同一证据身份

记录 commit 和 dirty 输入指纹、场景/资产/材质/灯/天气、设备实际启用能力与版本、shader 入口与布局、输出/内部/DPR、轨迹/抖动/随机流、曝光/显示、时间戳可用性与样本集合。冷启动、稳态、受控诊断、自然连续帧分开。缺帧、跳过、重复、陈旧、隐藏降级和无法解释的混合域都不能通过。

原始收据放 `.local/validation/<Task>/<run-id>/` 或工具原目录，保留命令及 hash、失败和负控。阶段收口在下表追加一行；原始 JSON 不放 repo。跨机若只有摘要、无原件且不能重现，相关结论退回缺证，不以先前 PASS 顶替。

## 2. 实际工作与下界

每个 kernel 列最少必需、实际、重复和未知工作量，按活跃像素/射线/页/时间事件统计。归一化需有实际测量或明确假设。对可重叠工作取各资源下界最大值，按真正串联的依赖求关键路径；分别列额定上界、可持续校准和软件经验模型。

~~~text
T_floor = max(Bmin_DRAM/BW, Bmin_L2/BW_L2, Wmin_ALU/rate, Wmin_SFU/rate, Wmin_TEX/rate, ...)
eta = T_floor / T_measured  （同设备、同样本、同定义；未知量只给有依据的部分下界）
~~~

逻辑读写不等于 DRAM；不同 ISA 代理不能证明 spill；空 dispatch、barrier 与翻译层开销要实证，不抬高地板。每帧先以实际 scopeId、occurrence、variant、serial 关联并集和差额，再取分位。CPU encode、GPU command、production union、rAF 分列。无 timestamp 不报 GPU 净胜，未知校准不伪造 η。

## 3. 五个证据维度

| 维度 | 需验证 | 不接受 |
|---|---|---|
| P1 稳态 | 同输入 A/A 建噪声，串行 ABBA 含新增 producer、清理、同步及跨模块影响；实际消费、有效工作与总时间同列 | 截断 Top N、单核速度比、旧回归容差代替净胜 |
| P2 变化 | 甩镜、开灭灯、刚体、WPO、流送、页替换、切换重叠；真实在途帧 P50/P95/P99/Max、事件窗口与 history storm，保留最坏样本 | 等 GPU 的步进录像冒充实时、拖慢 P50 美化比值、删失败帧 |
| P3 加载 | 独立冷 profile；导航、下载、解码、上传、关键 PSO DAG、首完整材质、请求状态真正消费、view-settled 和后台排空分别取证 | 旧画面继续出帧、只量材质子集、承诺未真正消费的 ready |
| P4 工作集 | 唯一 backing 去重，预留/新旧代/上传/在途、实际峰值与 10 分钟漫游；关闭在末次消费者 fence 后 0 额外 Pass/Byte、无专属工作 | 从绑定限值反推 VRAM、把逻辑账当 OS 零换页、把可选资源算成共享常驻 |
| P5 观感与物理 | 真实运动时间、事件响应、局部结构、高光/遮挡/介质、分量和材质账、视觉切片；JOD/FLIP 报各机位/序列与最差 ROI | 只凭全图均分通过或否决；对 T2 的结果冒充 T1 |

## 4. 发布与停止条件

- 物理红线：黑场零源、身份无损、无队列/闭包静默丢失、灯光单位与能量归属正确、无遮挡穿透和显著闪烁鬼影，最终物理输出无非法值。保留单弹/闭合多弹白炉 1±3% 且无系统增益、五主项内部闭合误差 ≤0.1%；按同域同像素集，零项用预声明绝对容差，不代表外部 Cycles 每项同样误差。
- 视觉判据依架构书 §7。保留实际版本的 14 项现象键、每项检测或不适用依据、原图/FLIP 热图、1:1 与 4× 裁片、最坏区域与时间曲线；空卡/缺必需项不得通过。固定曝光查能量，自动曝光另验响应。独立 T1、冻结 T2、T0/T3 分列。分数是警报，若有差异须记录影响、盲审/自噪、适用范围与净收益；可见退化、未校准或无法排除伤害就停止，不降阈值。
- 性能验收绑定声明的能力、场景和工作集包络，应用时延/内存目标事前登记，不从设备名生成。每个维度独立裁决，不能以吞吐抵消正确性。复验声明范围未覆盖、缺关键数据或无法建立噪声界时不签发总通过。工具原 verdict 与产品结论分列；迁移前只作原始诊断，R0 按 Runbook 修门禁聚合。

### 动态缺陷和迭代成本

- 每条事件按[架构书 §14](../design/eengine-universal-rendering-2026-12-22.md)报告轨迹、主域/叠加标签、有效帧对与排除原因、最坏 ROI、持续时间、首次异常信号和复现指令；分列闪变、锐度/噪声、位置残差、拖尾及呈现帧间隔。静态达标或整片均值不能覆盖局部失败。每个已确认问题绑定失败与修复收据；未定位不宣称修复。
- 把测试墙时与产品 GPU 时间分账。每轮记录排队、准备、采集、参考命中/重建、分析与产物字节；只有输入未变且身份匹配的参考可以复用。快检未判定只升级最小缺项，不自动全量。单卡运行预算见 [Runbook](../design/eengine-universal-runbook.md#只测本次决策需要的证据)。

## 5. 阶段收据与分账入口

| Task / 输入身份 | 命令与原始收据 | 影响域、同条件差额、视觉结论、未覆盖 |
|---|---|---|
| 架构现场快照（非施工结果） | [测量条件及收据索引](../design/eengine-universal-rendering-2026-12-22.md) §1、§10–11 | 只作归因和反证；不能结算新实现 |
| R0.18 求交候选与材质短测（未闭合） | `gpu-oracle glass-hit-identity` 与 `gpu-oracle core8-alpha-trace`，收据 `.local/validation/R0.18/core8-alpha-candidate.json`、`.local/validation/R0.18/core8-native-alpha.json`、`.local/validation/R0.18/glass-alpha-optical-passed.json` | 求交记录 56 例通过；原生 Alpha 对照覆盖七条实纹理射线、镜像/旋转、预算耗尽和额外尾项，间接派发与直派一致；薄板后 5 层孔洞光学短测收敛（距离 `2.9896 m`，实例 5）。帧耗时与主帧消费由下条主帧收口实测覆盖 |
| R0.18 主帧收口与返工（雾单 pass 按需溢出 + 玻璃去空片提上限 + 焦散 + K06） | `gpu-oracle glass-hit-identity` / `core8-alpha-trace` / `glass-main-frame-alpha` / `caustics-fog-alpha` / `card-i-m6-media-glass`，收据 `.local/validation/R0.18/{glass-hit-identity,core8-alpha-trace,glass-main-frame-alpha,caustics-fog-alpha,card-i-m6-media-glass}.json` 与视觉裁片 `.local/validation/R0.18/{glass-main-frame,caustics-fog}/`（GTX 1650 Ti，0 WebGPU 报错） | **体积雾 + `GiCore8AlphaTrace`**：取消 64-slab 静态分片与每片 3 MiB `clearBuffer(state)`，融合为单 `InjectAndScatter + Core8AlphaTrace(7 波融合) + ResolveAlphaFroxels` pass + 4×4×4 砖块按需溢出重入，并修复 GI 关 + `withSharedShadowVolume=true` 时 `v_sky` 走精确 Core8+Native coverage（实心 `0.0010` vs 天窗 `0.6018`、`minLuma=0.3888`；注：`SharedShadowVolume` 直射太阳光柱 `shv_val.rgb` 仍按 OMM 多数提示有界近似）。`160×90×64` balanced + 4 局部光（GI 关）同条件 ABBA：`noMask` vs `maskedZeroPending` 均为 **2 compute pass / `0 B` `clearBuffer`**，GPU `6.044` vs `6.228 ms`（ABBA `[+0.265, +0.183, +0.107] ms`）、CPU `0.017` vs `0.083 ms`（`[+0.05, +0.10, +0.05] ms`），`encodedOverflowPasses=0`；全冠层 `560,032` 待决射线（`9,250` 溢出砖块）按需 7 轮溢出仍保持 **2 compute pass / `0 B` `clearBuffer`**、`lastRemainingOverflowBricks=0`（GPU `30.63 ms` / CPU `0.38 ms`），退役 `0 B`。**焦散**：上游单/双层旋转镜像孔洞与无遮挡累加差 `0.002%`，双层/单层及 GI 开/关逐字一致，实心 `0` 泄漏，玻璃后孔洞峰值一致、实心截停，退役 `0 B`；ABBA `unblocked` `1.324 ms` vs `maskedZeroPending` `1.867 ms`（`[+0.519, +0.569, +0.540] ms`）vs `upstreamHole2` `5.374 ms`（`[+3.875, +3.322, +3.299] ms`）。**玻璃主帧**：拆解 3 空片原 `+1.25 ms`（1 路由）/ `+2.43 ms`（2 路由）GPU 与 `+0.30–0.95 ms` CPU 为空波 `ExecuteIndirect` 与每帧 55 次 `createBindGroup`；现缓存 bind group、单 pass 融合 deferred slice、合并 `GiSceneMaterials` counters/indirect 清零、提单切片上限 `256 -> 1024` tiles（65,536 并发像素）并按需扩缩 deferred slice（取消 `DEFAULT_MAX_DEFERRED_SLICES=3` 的 3.2% 1080p 天花板）。微基准 3 空片（1 路由）由 `+1.25 ms / +0.30–0.95 ms` 降至 `+0.80 ms / +0.00–0.05 ms`（2 路由降 `0.50 ms`）；`320×256` 高覆盖 `1,280` tiles（`tileCapacity=256`）自动扩至 5 片（4 deferred），`0` `GLASS_DEFERRED`、`81,920/81,920` 全命中 backing；生产 `Renderer` `640×360`（3,600 tiles）ABBA：`maskedZeroCand` 严格 `deferredSlices=0 / encodedSlices=1`，GI 关 `1.867 -> 2.226 ms`（`[+0.360, +0.481, +0.236] ms` / CPU `[+0.05, 0, +0.20] ms`）、GI 开 `1.470 -> 1.777 ms`（`[+0.299, +0.310, +0.314] ms` / CPU `[+0.10, -0.05, +0.05] ms`），活跃多片（2,270 溢出 tile / 144,062 lane）融合于 **3 compute pass**（GI 关 `8.032 ms` / GI 开 `7.616 ms`）。GI 关/开逐像素一致（`maxAbs=0`），热切材质翻转 6 ROI，退役 `0 B`，原图/4× 裁片/热图自审通过 |
| R0.19 首帧稀疏闭包不丢项与返工（真稀疏纯 POPC + 3 档 Wave-0 优先 + LDS 计数前缀分波 spill + `CONST_EON` 零纹理快路 + 4K `<=128 MiB`） | `node tools/test-node.mjs --strict`（`card-g-surface-closure-vt.test.mjs` + `material-closure-v2.test.mjs` 10/10）、`gpu-oracle sparse-closure-k04` 与 `card-g-surface-closure-vt`、`bench quick --pose atrium --frames 12`，收据 `.local/validation/R0.19/{sparse-closure-k04-final,card-g-surface-closure-vt-final}.json`、`.local/validation/short-bench/quick-1797993040486.json` 与视觉裁片 `.local/validation/R0.19/visual/{atrium-live,atrium-beam-4x,atrium-crop-4x,atrium-wall-eon-4x,k04-frame1,k04-diff-heat}.png`（GTX 1650 Ti，0 WebGPU 报错） | 彻底取消全屏 Direct-64（原 1080p 64.3 MiB / 4K 253 MiB 超 `128 MiB`）及全部 `bit31==0` 旧 POPC 回退，统一为单一纯 POPC 格式 + 同帧分波 spill（无下帧水位扩容、`!hasExtended` 严格 `0 B`、无 Slab 2 时 Slab 2 严格 `0 B`、`2D indirect dx<=256`、服从设备 `min(maxBufferSize, maxStorageBufferBindingSize)`）。**返工二期吞吐与清漆 SSSR 修复**：`pre_alloc_extended_tiles` 3 档 Wave-0 分区（`COAT` 100% / `SLAB2` 75% / 普通 EON 6.25%，`maxWaves <= 9`）保障清漆在 `HybridReflectionsRuntime` 前 100% 驻留 Wave 0（中庭波次 VBAO/Half-GI 降为 0）；`plan_spill_wave` 改工作组 `lane 0` LDS 二分前缀预留与 64-tile 批量追加，拆分紧凑 `full_route_tiles[]` 与 `coat_tiles[]`；新增零纹理零顶点设置 `fill_wave_const_eon_tiles` 位精确写纯常量 EON Slab 1；Wave 0 `env/local` 跳过 `SPILL_PENDING` 像素免除重复光照，`closure_pool_write_fragment` 单加载快退，Wave Spill 免重写 `RT0..RT2`。**中庭 `0.67×` 12 帧实测（vs 基线 `quick-1797966615928.json`）**：`193#1`（`SparseClosureWaveSpill`）**`11.038 -> 4.393 ms`（`-6.645 ms / -60.2%`）**、`345#0` **`2.153 -> 0.748 ms`**、`344#0` **`1.366 -> 1.041 ms`**、`364#0` **`1.707 -> 1.616 ms`**，四项合计 **`16.264 -> 7.797 ms`（净省 `-8.467 ms/帧`）**。**稀疏显存与 4K 绑定上限实测**：1080p `1%` 仅 Slab 1 `4.94 MiB`（省 `84.4%` vs RT3）、`1%/5%` Slab 1+2 `8.90 MiB`（省 `71.9%` vs RT3）；**4K 100% 全扩展 Slab 1+2 仅 `35.60 MiB`（`<< 128 MiB` Core）**，紧缩 `16 MiB` 上限自动降至 `15.998 MiB`（`8,294,400/8,294,400` `0` 错配）；K04 全悬崖用例、`2560×1664`（`>65,535` tiles）、生产首帧与次帧 `maxDiffF1F2 = 0 / diffPixelsF1F2 = 0`、`card-g-surface-closure-vt` 稀疏池 `665,664 B`（省 `68.7%`）、`errors = 0`；稳态 Atrium 原图、青铜横梁/吊环/EON 墙面 4× 裁片与 K04 热图目视自审通过 |
| R0.20 反射 `396 Refl/HitLightOverflow` 返工与干净归因中庭 A（`REFL_HITLIGHT_CHUNK_SIZE=24576` + 多路由 `GiSceneMaterials` GPU 门控） | `node tools/test-node.mjs --strict engine/tests/contract/sssr.test.mjs engine/tests/unit/gi-scene-materials-routes.test.mjs`（12/12）、`gpu-oracle`（`reflection-queue-addresses` / `reflection-hit-rank` / `reflection-hit-material-smoke`）、3 路由实卡门控核对、`bench quick --pose atrium --frames 12`（`scale=0.67` & `scale=1`），收据 `.local/validation/R0.20/refl396-{reflection-queue-addresses,reflection-hit-rank,reflection-hit-material-smoke,multiroute-gated}.json`、`.local/validation/short-bench/quick-{1797997084668,1797997222099}.json` 与视觉裁片 `.local/validation/R0.20/visual-refl396/`（GTX 1650 Ti，0 WebGPU 报错） | 将 `REFL_HITLIGHT_CHUNK_SIZE` 由 `8192` 提至 `24576`（溢出分块数降为 1/3：`0.67×` `36->12`、`1.0×` `72->24`、4K 全率 `262->88 > 72`，1080p 仅 `+1.13 MiB`、4K `hitWorkBuf +0 B`），合并小分块长尾并削减 2/3 空分块 `ExecuteIndirect` 屏障；给 `gi_clear_material_counters`/`gi_clear_material_indirect`/`gi_finalize_material` 增加 workgroup-uniform `wg==(0,0,0)` 守卫并在 `HybridReflectionsRuntime` 传入 `set.args, off64` 门控与 `resetGatedDispatchArgs`，消除多路由空分块 `dispatchWorkgroups(1)` 停顿。**实测（vs 同机 R0.19 返工后基线 `quick-1797993040486.json` / 早期 1.0× 基线 `quick-1797966667500.json`）**：中庭 `0.67×` `396` **`11.975 -> 1.067 ms`（`-91.1%`）**、`390+393+392+396` **`17.492 -> 8.167 ms`（`-9.325 ms / -53.3%`）**、整帧 `commandMs` 中位 **`74.281 -> 64.487 ms`（`-9.794 ms`）**；中庭 `1.0×` `396` **`28.819 -> 9.087 ms`（`-68.5%`）**、`390+393+392+396` **`33.969 -> 16.740 ms`（`-17.229 ms / -50.7%`）**、叠加 R0.19 返工整帧 `commandMs` 中位 **`138.531 -> 104.137 ms`（`-34.394 ms / -24.8%`）**。3 路由（`routeCounts=[3,0]`、`44,144` 射线 = 2 活跃 + 2 空分块）门控 vs 非门控 `rawAndAux` 严格 `0 bit` 差异（`33,041` 像素 `diffPx=0`），稳态原图/热图/4× 反射裁片目视自审通过 |
| R0.20 三座旗舰首机位独立 Cycles A/B/C 交付、导出修复与 §14.2 短轨迹收口（正式闭合 R0） | `prepare.mjs --skip-build`、`build-flagship-references.mjs`（128 spp × 2 seeds 无降噪无 clamp，按 SHA-256 仅重建受影响 `B` 并复用未变 `A`）、`capture-flagship-live-c.mjs` + `compare-flagship-abc.py`、`bench doctor`、`bench quick`（`barcelona 1280×720` 32f、`lone-monk 1440×1080` 32f、`classroom 640×360` 8f）、K01/K03/K05/K07 与 `image-data-decode` GPU 复验、K13/K16 与诊断单测 58/58 + `blender-scenes.test.mjs` 6/6；收据 `.local/validation/references/{classroom,barcelona,lone-monk}/original/manifest.json`、`.local/validation/R0.20/parity/{classroom,barcelona,lone-monk}/report.json`、`.local/validation/short-bench/quick-{1798003075234,1798003223797,1797966729047}.json`、`.local/validation/R0.20/{core8-frozen-meta,reflection-queue-addresses,reflection-hit-rank,reflection-hit-material-smoke,glass-interface-sources,image-data-decode}.json`（GTX 1650 Ti，0 WebGPU 报错） | **三座旗舰全员 `files: READY / conversion: MATCH / reference: READY`**（`omittedInstances = 0`、`unsupported = 0`、`texturesMissing = 0`）。**修复后 §13.3 线性分解 `C-A=(C-B)+(B-A)`（闭合残差 `<5e-5`）与前后对比（均不签产品画质通过，剩余 `B↔C` 渲染缺口带收据路由下游卡）**：① `classroom`（`1920×1080`，修复对象级材质槽 6 盏吸顶发光罩 + 15 张画作、6 盏实例化吸顶点光、`node.extras.castShadow=false` 透传、保留 `hallWindow`、Blender 5 `RGBCurve`、双贴图/顶点属性混灰与黑塑去金属）：`A↔B` `FLIP 0.420 -> 0.323 / JOD 5.07 -> 6.25`（`lumRatio 1.179`）；`B↔C` `FLIP 0.365 -> 0.317 / JOD 5.32 -> 6.18`（`lumRatio 0.917`，黑板光晕与百叶转 **R5.07 / R3**）；`A↔C` `FLIP 0.539 -> 0.382 / JOD 4.83 -> 5.57`（`lumRatio 1.081`）。② `barcelona`（`1280×720`，烘焙混合晚霞天空 `world-env.hdr` 接入 `B` 与 `C`、修复蜡烛/莲花/秋叶 `Mix(RGBA)`）：`A↔B` `lumRatio 0.757 -> 1.029 / FLIP 0.270 -> 0.156 / JOD 6.70 -> 7.01`（天空热图近零误差）；`B↔C` `lumRatio 0.259 -> 0.873 / FLIP 0.551 -> 0.251 / JOD 5.24 -> 5.70`（水面菲涅尔反射与玻璃室内透射转 **R4.06 / R6**）；`A↔C` `lumRatio 0.196 -> 0.898 / FLIP 0.651 -> 0.275 / JOD 4.58 -> 5.41`。③ `lone-monk`（`1440×1080` 4:3，实现 `PerspectiveCamera.shiftX/shiftY` 对齐 `shift_y=+0.071` 并烘焙上游 `HSV(V=0.25)` 与 `ShaderNodeValue`）：`A↔B` `lumRatio 4.483 -> 1.025 / FLIP 0.758 -> 0.172 / JOD 3.32 -> 7.55`（`B` 自噪 `0.184 -> 0.0309` 降 6×）；`B↔C` `lumRatio 0.0118 / FLIP 0.453 / JOD 3.49`（构图亚像素对齐，无独立太阳时 `SINGLE_SCATTERING` 物理天空辐照差转 **R6 / R7.01**）。**§14.2 32 帧原分辨率短轨迹（事件前 8 / 事件 1 / 恢复 23，绑定 `READY` 静态 Cycles 参考）**：`barcelona` `1280×720`（`quick-1798003075234.json`，`115.3 s`，`cmdP50=93.30 ms / P95=97.53 ms`，`shimmerLog2Rms=0.1005`，`stopWorst=8.527@(903,289)`）；`lone-monk` `1440×1080`（`quick-1798003223797.json`，`161.9 s`，`cmdP50=27.98 ms / P95=42.51 ms`，`shimmerLog2Rms=0.0235`，`stopWorst=0.337@(1170,334)`）；已知诊断限制：`classroom` `1920×1080` 32 帧 5 通道回读在 4 GB VRAM GTX 1650 Ti 上因 `EcpAuditReadback` 每帧 `~200 MB` 临时缓冲反复创建在 `frame 9..31` 静默挂起，保留原分辨率静态 `A↔B↔C` 与 `640×360` 8 帧轨迹 `quick-1797966729047.json`。**全部 12 张更新后三联图/热图/4× 裁片已目视自审通过；K01–K07 / K13 / K16 与 E1 AVIF 复核全过；能力包络边界见 `docs/WEBGPU.md`** |
| R1.01 记录真正首用 DAG（全集无截断、零稳态包裹、真实异步阶段归属、统一绕过管线、独立里程碑与 Atrium + 全栈 Bistro 实测） | `tsc -p engine/tsconfig.json --noEmit`、`node tools/test-node.mjs --strict engine/tests/unit/pipeline-compilation-concurrency.test.mjs engine/tests/contract/compute-pipeline-preparation.test.mjs engine/tests/contract/render-pipeline-preparation.test.mjs`（15/15 PASS）、`node tools/diagnostics/integrated-audit/profile-s0.mjs --startup-only --out .local/validation/R1.01/atrium-cold-start-dag.json`、`node validation/labs/pso-compile-attribution/capture.mjs --scene=bistro --geometry-mib=512 --out=.local/validation/R1.01/bistro-fullstack-dag`；收据 `.local/validation/R1.01/atrium-cold-start-dag.json`、`.local/validation/R1.01/bistro-fullstack-dag/{capture,analysis}.json`（GTX 1650 Ti，0 WebGPU / 控制台错误） | **K14 单测**：300 个 4 级依赖乱序完成 job 全集无截断、延迟首次 GPU `pass.setPipeline` 绑定（`obtain()` 零误记）、`activeWallUnionMs <= serviceTimeSumMs`、关键路径与解析解严格匹配、静默 `64` 帧自动卸防后稳态 `encoderWrapCount` 增量严格为 `0`、`PreparedPipeline` 缺失 `getCompilationInfo` 守卫通过。**Lab 1（Atrium `1920×1080`）**：`339/339` 无截断（`nullPhase=0 / unknownCaller=0 / genericLabel=0`），`dag` `8,034 edges / maxDepth=4 / criticalPathMs=17,057.68 ms`，`activeWallUnionMs=39,839.48 ms` vs `serviceTimeSumMs=185,073.31 ms`（`4.65×`），四里程碑独立（`firstCompleted=29,846 ms` / `firstFullMaterial=29,846 ms` / `firstFullOptical=32,614 ms` / `backgroundDrain=44,436 ms`），`firstUseObserved=248 / unused=91`，稳态 20 帧 `steadyStateWrapDelta=0`。**Lab 2（全栈 Bistro `1920×1080` `--geometry-mib=512`，GI 开启，无 `&gi=0`）**：`313/313` 无截断（`nullPhase=0 / unknownCaller=0 / genericLabel=0`），`dag` `8,299 edges / maxDepth=4 / criticalPathMs=19,459.78 ms`，`activeWallUnionMs=43,506.71 ms` vs `serviceTimeSumMs=184,792.02 ms`（`4.25×`），四里程碑独立（`firstCompleted=22,422 ms` / `firstFullMaterial=22,422 ms` / `firstFullOptical=43,798 ms` / `backgroundDrain=52,705 ms`），`firstUseObserved=207 / unused=106`，稳态 15 帧 `steadyStateWrapDelta=0`。两场景均已定位大量 `firstUseAt=null` / 重复编译后台 PSO，直交 **R1.02** 清理（不涉及画面像素变更） |

以下分账保留不同版本测量与否决条件，历史型号和耗时仅为来源，旧计划与阈值不参与当前裁决。

| 主题分账 | 账本页面 | 记录内容 |
| :--- | :--- | :--- |
| **主渲染链与综合实景** | [main-chain.md](main-chain.md) | Bistro / Sponza / Warehouse / Dungeon 基线、历史 Card G/H2/M7 实测与否决台账 |
| **全局光照、AO 与混合反射** | [gi.md](gi.md) | SDF / Compact Indirect / SHaRC / VBAO / CWBVH-8 实测与 Nsight 否决台账（含内联 VBAO、21 槽 LDS 负优化教训） |
| **材质 PSO 冷编译墙** | [pso.md](pso.md) | Bistro 50 材质冷启动编译归因（`r = 0.98`）与阶段性压降数据 |
| **植被与高密生态** | [vegetation.md](vegetation.md) | 八面体 BC7 Impostor、风动林静动分离 VSM 与 `N=3 SW-OMM` 单元实测 |
| **View Geometry 与流送长尾** | [view-geometry.md](view-geometry.md) | 百万实例遍历与 Card D 运动长尾实测 |
| **物理大气、体积云雾与气象** | [clouds.md](clouds.md) | Hillaire 大气、WickedEngine 云、3 级 BSM、Froxel 雾、3D 降水与闪电 0 鬼影真 GPU 时间戳 |

> 早期已彻底退役方案的原始实测保留在 `docs/history/` 及 Git `6c526446`，仅作溯源参照，不作现役达标依据。
