---
id: master
state: current
verifies:
  files:
    - AGENTS.md
    - docs/README.md
    - docs/performance/README.md
    - docs/modules/README.md
    - tools/check-docs.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - docs/design/eengine-universal-rendering-2026-12-22.md
    - docs/design/eengine-universal-runbook.md
---

# EEngine 总控

从当前工作恢复，整张大卡由 [Runbook](design/eengine-universal-runbook.md) 编排。产品方向与跨模块语义见[架构书](design/eengine-universal-rendering-2026-12-22.md)，裁决按[测量规约](performance/README.md)。

## 当前工作

| 大卡 | 当前任务与状态 | 恢复点 |
|---|---|---|
| [第一张 · 引擎基础架构与正确性](design/eengine-universal-runbook.md#card1) | [R0.30 旗舰与无捷径基线重签](design/eengine-universal-runbook.md#r030)，**BLOCKED**：原尺寸三座已采，源灯衰减未等价与集中证据未齐 | 核 Classroom 原光源语义并完成余下实测，保留 Lone Monk 环境项及轨迹未决；中庭 A 不签发 |

恢复时核对 HEAD、工作树与作用域内 AGENTS。当前保留四个并行源改动 `GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，禁止覆盖、编辑或暂存。回归基点为 `96cc09a4a`，独立审计见 `.local/validation/R0-R2-independent-audit.md`。

R0、R1、R2 保留各自的集中复核，R2.19 齐备后才进第二张大卡。按明确授权完成卡内独立修复与提交，全量验证及推送按用户授权范围执行。后续只更新本表和当前交接。

## 当前交接

- **R2.15 独立真实 VSM tap 资格与全真实消费（R0.30 指针不动）**。新增 typed qualified visibility/SMRT 内部结果，未决值-1、状态与真实跨页替代 receipt；producer 分开同代/dirty/stale/未写/缺页，修正审计错拿 EMPTY_DEPTH 代 EMPTY_FILTER（实际 filter footprint 必须已证空）。Lean SMRT 过去跨页未找到页默认为深度0、且无合法 coarse/clip 地址复算；现在两版共享查找、真实 tap qualification。实际 publication+真实 raster 单 texel `tap-qualification-finite.json`：lean/full 同样跨页细遮挡距离2.23999977m；dirty/stale/未写/缺页及 invalid range 明确未决；合法 coarse/相邻 clip 同一距离，已证空正确1，depth-only 空不代 filter，实际债1/1。真实 renderer `real-taps-forced-invalid.json`：64页轴/64texel页、0.25m页宽/3.90625mm texel，独立几何真值跨页薄遮挡30 point样本18遮挡/12清亮，稳定PCF有22 cross和10合法替代；自然 dirty budget1 190待页/21 sampled unresolved，30实际诊断 tap全有真实有效或替代、0伪资格；真实 Sun point consumer 单帧固定 invalid depth 控制49152 raw pending=49152 VSM invalid=49152最终mask pending，普通下一帧恢复0。真实移除最后 caster 30/30已证空；WPO 24真实动态页49三角，固定1369真实位置51个实际 shadow变化，0伪资格、GPU errors=[]。Sun 现有 raw f16未用 sign bit 传 VSM 未决，禁止 handoff 擦掉；WPO 不允许 rest-pose 代缺页，history仍拒绝 pending；SHV、前向、地被、impostor、GI、Fog及 Native 所有调用 typed，Fog 现有 scatter alpha sign 保留已证 extinction/非太阳光，未决不入真实8-tap历史/邻域，不新建全屏标记。原 PCSS 失败在 ac828 历史 shader 原样复现0.21855998≠0.20274814，根因错误6点搜索/滤波及未遇 blocker 即1、中心暗即0；恢复8个真实双线性 blocker与8实际旋转 gather，不保留伪早停，保留 in-page 快路径/声明的合法支持上界；原独立标量 `filter-loop-support-fixed.json` 315样本13230比较 maxErr1.472e-7，24个 noBlocker 仍有滤波阴影、9支持页、真实双线性混合深度对照均过；旧孤立 support fixture 补当前真实 compact seed word 输入，不改原预期。实际 H2/完整 Caustics-Fog/独立 forward/原完整 WPO/static-dynamic GPU 点回归全部通过，两个CPU点名16/16（旧 fail-open 和缺图跳过正则由强物理资格验收取代）。所有失败、实际来源与 hash 在 `.local/validation/R2.15/tap-qualification-evidence-index.json`；R2.16 独立逐像素证书、R2.18/19及最终准出仍未签。

- **R2.14 独立真实多阶段光路 Native replay（R0.30 不动，不拔准出门）**。同一 WorldSceneQuery owner 添加按实际未知请求压紧的共享 phase journal（现有 hitWork 备用 word 传镜面像素+GGX cone）；不复制全屏/缓存几何、不跨 submit、已完成解析阶段保存真实 compact；GPU 每轮按仍未解析 slot 的实际高水位收缩 indirect，完成即0，不重发有效光线。实际 GI ON 穿孔顶棚 `gi-alpha-replay-drained.json`：World371（251hit/120miss），Screen206（83hit/123miss），实际请求=解析，remaining/high/overflow/unresolved/unfinished=0。实际 GI OFF 双镜/双层 MASK `secondary-alpha-drained.json`：9664 请求、14712实际查询阶段、5047路≥2未知阶段，9662命中/5050穿透，9665 mirror results、0 pending/overflow/unresolved/remaining，GPU errors=[]。实际 Core8/玻璃光学原验收 `core8-alpha-epoch-fixed.json` 通过：五层穿孔到3.5m、首层1m、七层耗尽保留明确UNKNOWN、镜像/旋转[1,3.5,1,3.5]，7 admitted/1 尾项拒绝，玻璃5波精确距离2.989600、剩余0、2独立slice；旧漏 opticsEpoch 合约负控保留。完整真实 `caustics-fog-regression.json` 通过：无挡/1–2层孔洞/实心/后置、GI开关、Fog局部/天空/共享体积以及原ABBA；Fog局部孔洞luma1.3332、实心0、负控8层预算耗尽.0006，420574 pending rays/5359 overflow bricks剩余0，非将未知计作可见。四 CPU 点名25/25。完整原 Glass Main Frame 180s 外围 timeout 原件保留（非成功、未改门）；既定7/8层有限负控保持未决，R2.19须据实际多层和低能力统计未决、全帧性能。证据清单 `.local/validation/R2.14/replay-evidence-index.json`。接着独立 R2.15 真实tap与消费者 qualification，R0/R1/R2未签。

- **R2.14 独立生产精确覆盖前半段（R0.30 指针不动，不签 R2.14）**。真实 inline `sh_trace_shadow_ray` 1152 射线负控：带 OMM 有 79 固定透射比例、42 错最近距，缺图/无 OMM variant/错代均有 449 假全透。现在 OMM 仅 0/1 可证早停，未知标记独立于结构失效；使用共享 bounded Native Core8 精确覆盖、实际 GPU 压紧和同 command 续算；不新增全屏 shadow/反射/共享体积 scratch。最终 `.local/validation/R2.14/r107-exact-current.json`：四组实际 1152 射线、参考 449 遮挡/703 穿透全部 0 错误/假透/假遮/固定分数/未决；带图 79 精确，缺图/错代各1152。真实 Sun 两组各63712 射线，705/10807 请求均真实解析，0 pending/overflow；Mega 真实 compact 带图/缺图 15928，384/6391 精确，dense 31856 中12838 精确，均0 pending；共享体积真实曾 pending 且最终0，原 1179904 B 分配不变。真实离屏镜面无图、GI OFF，12288 primary 全部获正确 Native identity/attrs、5867 次精确直射，0 pending，两个 ROI 红/绿主色互换（r/g=.99983），GPU errors=[]，原件 `reflection-alpha-current.json`。真实 H2 回归与三 CPU 点名19/19 通过；旧 P1 fixture Expected rgba16float HDR texture 红灯保留，不降门。GI SurfaceCache/ScreenProbe 与次级 mirror 先确保未决不伪装有效（局部遮挡/动态 bounce 的旧伪 valid 修复），尚需同帧精确续算和多层、低 binding、玻璃/焦散/体积等全路径硬件控制；后续 R2.15 VSM 资格、R2.19 集中性能未签。所有原始证据和哈希/身份 `.local/validation/R2.14/inline-exact-evidence-index.json`。

- **R1.13 同 Product 普通流送驱逐/重装控制（独立根因，R0.30 指针不动）**。实际 runtime-authored MASK 网格 73728 triangles、18 个真实页；通过正常 GI/shadow demand 控件释放旧查询，再从现有流送 owner retire 真页 13，经真实 frame/fence 观测撤销映射及 evictedDelta=1；恢复相同需求后自然重装，Product/geometry key 始终 [7,8,7]、physical slot 12，真实 query descriptor generation 14→25、bank0 offset 34672→2006224；旧查询 lease 退役、新 owner serial 2（旧 4）。before/after/旧合法实例 stamp 各实际 384 fast，1152 条 0 hit identity 错误；无图 fast=0，原 r107 全部控制通过。原件 .local/validation/R1.13/same-product-stream-reload.json 与 identity，补充证据索引 ordinary-reload-evidence-index.json。离线 CPU 环境非全绿：补取固定 Basis 99f52d63aa6799cbdaecfe977111dc5ec3b31d47 并构建当前 Native resampler（manifest/hash 已保留）；原仓库低完整性执行 cooker 的 spool 红灯实证（同二进制从独立 ASCII 目录启动成功，仓库现有 stage-native-tools 契约）。官方 staging 后 23/25，两个离线本体合同缺 avifenc.exe（并缺 avifdec 与 BC encoder），不免除门槛、不把缺工具计作通过。后续继续 R2.14，工具链依赖可由不冲突 owner 并行补齐，R1/R2 准出仍待集中证据。

- **R2.17 独立太阳压紧间接派发完整（R0.30 指针不动）**。真实 H2 生产低限负控 `.local/validation/R2.17/sun-indirect-before-limit10.json` 中 768 opaque 请求输出非法 [768,1,1]、11 SIGMA [11,1,1]。现在共享 active-tile buffer 的 16 B header 分别保存 opaque/transmissive/SIGMA 实际计数（SIGMA 待 Stage2 消费结束才复用 opaque payload），单调构造实际设备限制内三维 indirect args，所有消费者按真实 extent 展平/计数拒绝尾项；每帧 reset 数量和维度，不 clamp 合法请求，不新增 GPU binding/pass/submit，内部 uniform +16 B。最终 `sun-indirect-after-retry.json`：实际设备上限65535；低限10的真生产 opaque768→[10,10,8]、SIGMA11→[10,2,1]，恢复真实玻璃后 opaque493、trans147、SIGMA67，真实未消费 pending lane 0，实际证书请求总数对账。共用真实 WGSL append/index 的 GPU 控制验证 588502 个实际请求 ID（limit−1/limit/limit+1、三类各129600的4K数量、低限平面/三维/尾、满→空），缺失/重复/额外/非法ID全部0。只证4K实际数量派发，不冒充4K实际像素/整帧性能；原 H2 GPU oracle 通过、3 CPU 点名18/18（旧静态直接 args[4] 正则失败原件保留，改为验证两个实际计数头和消费者展平）。原测试移除玻璃以验证释放、诊断必须恢复实际 caster 的中间失败保留。按批准施工顺序下一 R1.13 普通同 Product 页流送重装；R2.13 未决/Alpha/VSM 消费及 R2.19 集中性能仍未签。

- **R2.13 独立核心几何有限遍历（R0.30 指针不变）**。真实 `sh_trace_shadow_ray` 在同一 cooked 多页 adversarial mesh 的 88 有效射线原负控 `.local/validation/R2.13/inline-shadow-before.json`：生产默认栈 6 层已有 27 条最近 blocker 错误（7.25m→11.80005m），窄栈1假全亮34（其中唯一遮挡物48射线有20假亮）及错最近18。保持默认短栈和原 80 B 节点/绑定/同次 submit；工作耗尽或不能保留兄弟时，只回滚当前实例的暂态贡献，沿16 B路径游标重放有限树，不丢项、不重复乘透射；TLAS 用实际完整堆的节点守恒，需最近距离时不以任意首个遮挡命中提前结束。CPU 发布检查现有 packed 24 位索引及路径深度可表达。最终 `r202-finite-stack-closest-hit-colored.json`：92 射线（88 valid +4 invalid），默认/窄栈1/任意遮挡/fast预算1全部 0 假全亮、0 假遮挡、0 错最近、0 合法未决、0 无效伪完成，真实重放 1/66/66/80；同一 BLAS 彩色 Beer/Fresnel 独立 CPU 对照最大 RGB 误差 3.494e-6、最近距 4.883e-5 m；1300 实际实例唯一遮挡物（ordinal1299），真实访问 2605 TLAS 节点，命中 1.650024m（参考1.65），0 伪清亮。初次 WGSL reserved keyword 红灯原样保留；R202 原 closest-hit/Core8/standalone 验收仍过，真实 H2 oracle `card-h2-v2-ultra-shadows-colored.json` 通过，4 CPU 点名 30/30。只签核心几何根因，不签所有消费者/相同输出整帧性能：内联 unresolved 明确负距离，后续 R2.14/15 必须把未决和 Native 精确覆盖/VSM qualification 传播至真实消费与历史，不读成数值；保留 R2.19 集中性能门。按用户确认顺序下一独立根因为 R2.17，随后 R1.13 剩余控制、R2.14/15/16/18/19；R0/R1 仍独立由互不冲突 owner 推进。

- **R0.30 阻断下的独立 R1.13 实例 OMM 根因（不推进任务指针）**。真实 ScenePublication→GpuRenderWorld→WorldSceneQuery→Core8 alpha trace 负控 `instance-omm-before.json`：同材质镜像 UV/错 product 共 304/1152 hit identity 错误，合法实例图拒绝后仍 912 次 material fallback 假快速判定。修复后只接受几何/asset 图、实例 stamp 完整匹配当前 product slot/generation/geometry 且映射至真实 ordinal；删除 native material OMM payload 与所有相关 WGSL material fallback，显式缺图，保留透射/optics 布局。最终 `.local/validation/R1.13/r107-omm-sidecar-layout.json` 原三 panel 有/无 sidecar 1152 射线 0 错误、最大距离差 0，部分缺/全缺/错代 fast 错误 0；同材质 slots 2→1、两次 304→0、拒绝 fast 912→0。实际同世界 mesh 换几何得到 slot 12→15、query serial 2→3、product/geometry key [3,4,3]→[6,7,6]、新页 descriptor generation 6→9，旧图注入新物理 slot 后 1152 Unknown、0 fast、0 hit error；只证新 Product 页安装，不冒充同 Product 普通流送驱逐/重装。H2 实际 Sun/MegaLights/玻璃/共享体积 oracle `card-h2-v2-ultra-shadows-layout.json` 通过（OMM skip 0.9414，遮挡 0、透光 1，GPU errors=[]）。旧 H5 正确性 fixture 只给含 4096 B 基础开销的查询 4096 B，首次 cache 不可用红灯原样留存；补必需正确性 fixture 内存而不改性能门，暴露 opaque-OMM auto-layout 无 optics binding 10 的真实回归，修复后 H5 通过前置 shadow 路径仍因 VBAO transient 36236908 vs 36235884（+1024 B）失败（`card-h-m5-cwbvh8-vbao-layout.json`），不降门。四 CPU 点名 23 通过/2 未过：最初缺 cooker；GCC8 不兼容、GCC16 中文输出路径链接失败后由官方 ASCII 临时路径构建成功，二进制哈希进入原件且补回本工作区；当前两项离线合同仍 `Canonical resampler failed`（原 resampler manifest 中 Native.cpp 哈希非当前版本，固定 Basis 源缺失），不复用旧二进制作为当前签发。全部原件和精确身份见 `.local/validation/R1.13/evidence-index.json`。尚缺同 Product 页流送驱逐重装、R1 集中性能与 R2.14 内联 Unknown 的精确同义；只签本独立根因，不签 R1.13 全部或 R1。


- **R1.11 实际首非空工作与 fence（当前 R0 指针不动）**。旧绑定观测不区分 0 work、indirect 未知、abort 与完成；`first-work-before.log` 负控失败，`first-work-after.json` 三点名 23/23。现只在原启动观察窗记录首绑定、正数 direct encode、真实 context submit 及既有 fence 完成；GPU 产生的间接参数无实际数量证据仍未决，不新增回读、submit 或稳态观察。`current-bistro-dag/capture.json` 在 `f6ead70a` + 捕获差异哈希原样留存，本代 274/274 编译完成，154 绑定、105 个正数 direct 已提交并 fence 完成、49 仅间接未证非空、120 未观察绑定；243→258 真实等待约 437.885 ms（caller await 438.690 ms）；稳态 15 帧 wrap 增量 0。300s 窗口超时，首完整材质 20.555s/排空 34.004s、首完整光学仍 null；provider/几何收敛和 3659 个已渲染帧不能替代光学消费。20 个 HTTP ERR_ABORTED 保留。旧 CLI 超时也返回 0，现保存部分证据后标 UNCOVERED 退出；本轮实际未全绿，不签 R1.11/R1.12，间接非空与完整实际消费待补。

- **R0.30 阻断下的独立 R1.11 证据根因（不推进当前任务指针）**。旧 `computeDagSummary()` 将逻辑资源边的重叠 driver 服务窗相加，不是实际等待。`.local/validation/R1.11/logical-overlap-before.log` 旧并发逆序最小负控失败；现由实际同队列 `awaitTracked` promise 产生等待收据，逻辑拓扑、逆序、服务窗口重叠、slot 队列等待、驱动完成与 continuation 恢复区间分账。GeometryQueryWorkingSet 与 LocalLightWork 已有串行 await 接入，GI/后续 PSO 仍并行。三个点名合同 `compile-wait-final-cpu.json` 28/28；旧 Bistro 重算 `bistro-dag-legacy-replay-v2.json`：255 job、6141 逻辑边中 45 服务重叠/29 逆序，150→151 重叠 367.345 ms、逆序 1084.625 ms；原先 12.082 s 逻辑路径不是墙时；旧真实 await 无证保持 null，新已证 job span 下界不作实际首屏等待。尚缺首非空执行、实际提交完成与新冷启动收据，不签 R1.11 或 R1。

- **R0.30 当前原件及集中复核**。`.local/validation/R0.30/original-29-recheck-4569f17e.json` 为 29 个原条款逐项证据索引（重算 13、复用 5、补采 7、阻断 4，行动分类非准出）。三座静态 C 在 `4569f17e` 同 dirtyHash 真机原尺寸采集与 A/B 比较均 MEASURED（`parity-4569f17e`，保留原捕获身份，不签视觉通过）。K01 扩展既有实机 oracle，原十处请求断点及最大 flat-copy 对照共核 19,914,756 requestId，2^22±1 实际 65535×2 派发，32/64 分批、SDF 尾和 gap 均守恒；`k01-k02-current/reflection-queue-addresses-retry.json` 通过，初次 map 范围错误原件保留；同目录 K02 通过。8 个点名 CPU 合同 69/69（`consolidated-cpu-evidence-4569f17e.json`）；`current-gpu-4569f17e` 的玻璃有源/无源、sky-radiometry、k-cal0 通过，额外 PP1 GPU oracle 的 LUT 误差和旧性能门失败原样保留。

- **R0.30 仍未准出**。真实 Classroom 吸顶点灯 Smooth=1.0、黑板 AREA Smooth≈0.005 的 Quadratic Falloff（`classroom-light-node-inspection.log`），Blender 安装版 OSL 明确乘 d²/(Smooth+d²)，现 exporter 只读 Strength，标准及镜面/GI/玻璃消费者未发布此语义。不得用半径或补光冒充等价，需统一受支持的光源表示，或明确裁决保留转换差异。A 自噪种子差异异常小，原网格 ROI 0/1/17、view-layer 降噪关闭与 AUTOMATIC sampler 对照均未定位，原件保留不宣称已证独立统计。Lone Monk 拱廊在 `lone-monk-first-bounce-4569f17e/roi-decomposition.json`：固定同完帧原生 ROI 的环境项约 82.76%，有限距离 GI 项为零；环境项含 GI 逃逸路由，不能直接断言根因，待 R5/R6 和灯/阴影身份判例。保留四个并行源文件与已修改的测量账本，未覆盖或暂存；不得将中庭 A 或 R0 阶段签发。

- **R0.30 原件捕获与评分事务**。此前 C 的 canvas/display state 未进入绑定，离线 CLI 即使遇到已签名辅助文件同长度改写仍报 VALID。现捕获先写完四份原件再签、比较入口核全部已绑定文件；保留旧两文件身份而不重签、不改 Cycles 生成器。`.local/validation/R0.30/live-artifacts-before.log` 负控失败、`live-artifacts-after.json` 点名 CPU 23/23。JOD 可走 CUDA，capture 外层 GPU 锁现持有至评分完成。Lone Monk 原尺寸 1440×1080 / 32 帧短轨迹已于 `f597de32` 实机记录：`.local/validation/short-bench/quick-1798120149057.json`，实际工作树差异哈希相符、32 帧逐帧机位匹配、临时文件释放；末帧代理仅 TRACKED_BASELINE，归因 unmatched。待三座静态 C 当前实现采集及集中复核，不签 R0。

- **R0.30 相机像素身份反例及修复**。原方向点积阈值可使完整 32 帧微移/停止轨迹冻结在首帧仍被验收，且不检滚转或 view 平移。以 0.25 px 步进的四分之一（0.0625 px）核实际完帧相机中心及四角投影，静态 C 与运动段共用身份谓词，此为机位校验、非画质阈值。`.local/validation/R0.30/pose-pixel-negative-before-dot.json` 原负控 21 通过/1 失败，`pose-pixel-after.json` 两个点名测试 42/42 通过；`pose-pixel-replay.json` 三座静态 manifest/已绑定 C 原件哈希及机位复核通过，Classroom、Barcelona 两份既有 32 帧实录均逐帧匹配，冻结反例各仅帧 0 通过。保留原捕获 HEAD/dirtyHash；辅助 canvas/display state 仅于复核时记录哈希，未冒充原捕获绑定；没有重新采集 GPU 数据或签发阶段。

- **R0.30 Barcelona 原包核对**。官网 ZIP 与本地原包 SHA-256 相同（`0a85bf512329f1780563069512b934d679a6c543eeb1a4ec4f60cddeab706697`）。`barcelona-image-users.json` 证明缺失的 `water bump.jpg` 只被零使用者的旧 `ImageTexture` 引用，实际水材质使用原包已有的 `water-raindrop.jpg`。`barcelona-dependency-controls.log` 核实原水图进入依赖，故意使原水图缺失仍失败。保留源 .blend，未替换贴图。参考生成脚本变更后，先重跑 Barcelona、Lone Monk，再重签 Classroom 的生成器身份。

- **R0.30 原尺寸回放与 A/B 重建**。三个 release 和转换身份均匹配；旧 A/B manifest 缺依赖绑定，旧 C 缺当前实现身份，均保留为历史定位。`.local/validation/R0.30/cycles-ab.log` 的独立 128 spp 两种子重建写入 `R0.30/references`，旧目录未改。32 帧停止段按帧暂存，最坏像素、追踪与裁片保持原尺寸；Classroom 临时峰值 1,244,160,000 B，完成或异常时清理。新旧回放逐字对照通过，点名 gate/temporal/reference 共 58 项、文档检查通过。重建期间不启动其他 GPU 任务。

- **R0.29 Core8 换代与释放**。已登记的 optics/OMM 从生产者继承 epoch，独立覆盖必须明示版本。同一 encoder 不会覆写已交付的旧 arena，退役以实际 fence 为准。`.local/validation/R0.29/core8-generation-before.log` 两个负控失败，修复后 11/11（含 fence）；`core8-same-encoder.json` 中 D3D12 GPU 交错派发实际读到新旧版本 401/501，正反顺序、异长表均吻合。能力、f16 与材质路由三个点名文件另有 10/10；这些 CPU 合同不替代无 BC 资产或低绑定实机。
- **R0.29 已实测的能力范围**。`no-first-instance.json`、`no-bc-untextured.json`、`core-bindings-no-subgroup.json` 的独立原几何参考各四组。最后一组设备实际只有 8 个 storage bindings，无 subgroup、BC 和 indirect-first-instance。`micro-ntc-tail.json` 在有、无 subgroup 两个真实设备配置上对同 payload 的 CPU 参考，法线误差均 0.4784°；未知宽度的 fallback 仍单列为 CPU 合同。
- **R0.29 无 BC 普通纹理**。`resident-texture-no-bc-compare3.json` 用同一 7×5 图像资产，在实际有 BC / 无 BC 设备发布、读回全部 mip。sRGB 各 42 texel 逐值一致；BC5/BC4 对应最大通道差 0.00850/0.01054，格式分别为 `rg16unorm` 与 `r16unorm`。普通纹理驻留合同 9 项、布局合同 2 项通过。
- **R0.29 准出（提交前 VERIFIED_UNCOMMITTED，随本次提交签发）**。`virtual-texture-no-bc.json` 核预编码 BC 页与由图像编码的页；两个实际设备对尾页及主渲染、查询反馈的首次细页逐值一致。四个驻留页为 82,944 B / 331,776 B，预算按实际物理块计。`micro-ntc-no-bc.json` 无 BC 配置对同 payload 的 CPU 参考，法线 0.4562°；`oprc-no-bc.json` 的三个平面最大通道差 0.0002594（BC5 法线），其他通道逐值一致。VT 驻留合同 12 项通过；本组签能力正确性，不签流送长尾吞吐。
- **R0.29 便携块解码**。`portable-bc-decode-spec.json` 对每格式 64 块、1024 texel。BC7 八模式与硬件相差至多 5.96e-8；BC4/5 对独立插值小于 7.5e-8，硬件对规范的端点相关界零违例。首份 `portable-bc-decode.json` 错以 UNORM8 一档当作 BC4/5 硬件误差界，保留失败原件。后续将块结果接到物理 mip/页写入及预算；本条不证明资产已能加载。

- **原故障与已有候选**。R0.28 的原始 901 项负控显示目标副瓣可因抢槽顺序消失，见 `.local/validation/R0.28/distant-placement-sssr-secondary-cliff.json`。提交 `c62e6d51e` 保留 900 槽并引入同帧批次。它是本轮继续复核的候选。
- **旧收据的覆盖范围**。`.local/validation/R0.28/sssr-secondary-cliff.json` 保存 899、900 和两组 901 的申请统计与目标方向，四组均为相位 0。探针将首末采样的 `raw_and_aux` 第 9 位做并集，末次采样已可能取到着色后的距离位。收据只能用于定位，无法签实际射线数、逐批守恒、命中、写回与合成。见 [cliff 探针](../engine/tests/oracle/sssr-algorithm-gpu.mjs)和[着色后的 aux 布局](../engine/src/shaders/sssr/sssr_common.ts)。
- **队列反例与修复证据**（`e0df3f76`）。按每批 Scatter 后的有效长度直接读射线。`queue-before-fix.json` 的两组 901 各有 67 次 bin 或位址检查失败。Prepare 和 Scatter 改用持久候选的 bin、sub，且续批不写主瓣；`queue-after-fix.json` 的四组均无遗漏、重复、sub/bin 漂移或主瓣混入，两组 901 尾批各有 64 条独立射线。两份原件在 `.local/validation/R0.28/`，均为相位 0；不签最终写回或整卡。
- **主瓣写域反例与修复证据**。`primary-write-domain-before.json` 在续批入口预填并核对非零标记，两组 901 各改写 32 个主瓣统计字及 16 个天空占比字，899/900 对照均为零。`primary-write-domain-after.json` 在首批独占上述写回后，四组改写均为零，尾批射线仍各 64 条。第一次未预填的 `primary-products-before.json` 不能区分零覆盖零。
- **副瓣空间滤波反例与修复证据**。`secondary-spatial-before.json` 的两组 901 都显示实际续批 tile 与滤波读取的 tile 不同。改为全列表在续批结束后统一滤波；`secondary-spatial-after.json` 的固定灰阶输入覆盖完整申请集合、边缘读到邻 tile、四组结果逐字一致，且 temporal bank 没有一字被改。原夹具目标副瓣真实命中数为零，当前证据只签滤波域与历史分离，不签真实窄亮带及生产合成。
- **真实窄亮带及尾批对照**（`7feba101` 的生产路径）。`secondary-real-forced-tail.json` 用非共面两瓣和带深度的亮带作正控。两个已提交相位各核 899/900/901，强制尾批由测试专用分类派发排序，原始射线队列证明目标确实在批 1。相位 0/1 分别有 63/64 个有效目标写回，同相位下方向、时间写回与空间结果逐字相同。相位 1 空间滤波使用真实追踪输入；两相位均未复用上一帧时间历史。尚未覆盖实际 Env/GI 合成。
- **热历史独立于主瓣辅助数据**。`secondary-history-before.json` 中同一热历史、同一尾批目标只改变主瓣 aux，副瓣峰值从 5.09375 变为 5.59375。副瓣着色改用已有候选字写入自己的命中距离，Temporal 只取该副瓣子样本和距离。`secondary-history-after.json` 中暖帧仍与同相位冷帧不同，正常与污染两组的目标时间与空间产品逐字相同，峰值均 5.09375。
- **无产品与恢复**。`secondary-empty-pending-reopen.json` 在同一 owner 保留帧事务，空深度与清漆未发布两帧均为零申请、零时间输出、零空间输出；恢复当帧 901 项，两个产品各有 3,345 个有效像素。清漆未发布是 SSSR 的 VT 未就绪输入反例，不是完整 VT 流送验收。
- **R0.28 准出（提交前 VERIFIED_UNCOMMITTED，随本次提交签发）**。`secondary-composite-cost.json` 对同一非共面亮带执行 Pass 2B 共用的生产副瓣消费与混合代码，256 个目标像素在同相位下逐值一致。空帧和未发布清漆保持背景，恢复当帧 244/256 像素消费新产品。`production-composite-after.json` 复核实际主帧接线、双瓣、离屏世界查询与关闭态。SSSR 合同 10 项、HitLight 6 项均通过。
- **生产关闭态**。`production-off-after-fence.json` 的 H/M7 中，实际 owner 由 8,866,692 B 降为 0，切换窗口后的四帧没有反射 encode。只签稳定关闭态，未精确定位首次关闭帧。
- **容量与开销**。当前 1080p rate 1 / 2×2 trace 计划 `ownedBytes` 为 47,728,260 B（返工前 39,403,524 B）。`secondary-composite-cost.json` 中 720p 899 项的三波空续批 GPU 窗口为 0.702–0.985 ms（8 样本），同一 owner 换到 1080p 后旧版工作集跨 fence 的同时驻留为 54,853,540 B，稳定 35,186,672 B（rate 2）。这是短窗分段计时与分配账，非整帧 ABBA 或驱动显存实测；空批净胜按 R4.05 裁决。 [容量合同](../engine/tests/contract/sssr.test.mjs)

## 可复用证据入口

| 条款 | 提交与原件 | 复用边界 |
|---|---|---|
| R0.21–24 | `663f6aacc`、`0f450d5c2`、`d27128e40`、`e0cc71667`、`3fe77c10a`。`.local/validation/R0.21/controls/summary.json`、`.local/validation/R0.23/cpu-summary.json` | 收据与参考身份、帧计量、ABBA 的 CPU 合同。R0.24 已提交。真实旗舰采集及性能净胜按对应阶段判 |
| R0.25–26 | `ef8c4b2bb`、`03116c882`。`.local/validation/R0.25/card-i-m6-media-glass-gpu.json`、`.local/validation/R0.26/glass-main-frame-alpha-gpu-retry2.json` | 分类边界、同帧续批及玻璃、焦散、雾实际读者的定点证据。后续改路由或写域时回到对应原件 |
| R0.27 | `bb100deee`。`.local/validation/R0.27/` 的 `acceptance-*`、`aniso-routes-*`、`mixed-coat-*`、`fixed-weather-water-*`、`local-vsm-restored-*` | Scheme 2B、Compute 与早期消费者取得完整属性。有 MegaLights 同帧稀疏与 dense 对账。Half-GI 证明实际写入，独立 GI 历史与重建成本仍按相关判据取证 |

量化结果、阶段签发及原件约束统一查[测量账本](performance/README.md#recheck-evidence)。
