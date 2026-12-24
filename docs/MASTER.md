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

# EEngine 总控：只在此处推进进度

**先回归 R0–R2，再进入 R3。** 已提交的实现保留，原三次阶段签发待重新核验。R3 尚未施工。工程目标见[通用架构书](design/eengine-universal-rendering-2026-12-22.md)，顺序只看[返工入口](design/eengine-universal-runbook.md#recheck)，裁决用[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| R0.29 | READY | R0.28 已提交 `da51d7c3`，900 槽有界同帧续批与稳定 history 已闭合 | `.local/validation/R0.28/sssr-secondary-cliff.json`、点名 CPU 10/10 + 8/8、`npm run check:docs` | 读取 R0.29 能力包络与同帧绑定反证，先做 CPU/静态负控 |

审计基点 06c355553，R0 施工基点 090ab287b，R2 接手基点 0f13d27b7，仍有 4 个并行引擎改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`，合计 51+/8-）；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。R2 授权施工已全部完成；未经新授权禁止推送、跑全库或进入 R3。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 返工交接

- 复核基点 `96cc09a4a`，R0 起点 `090ab287b`，R0 末 `3544521e7`，R1 末 `0f13d27b7`。旧阶段收据和 R2 详细交接继续保留为归因材料，独立审计见 `.local/validation/R0-R2-independent-audit.md`。
- 2026-12-24 复核时有并行修改 `GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`。每次恢复先核对 `git status --short --branch`、HEAD 和差异，不覆盖、不代提交、不混入证据基线。
- R0.21–R2.19 是对已提交实现的回归合同，不是自动回滚。没有新 GPU 签发，没有生产修改或新增提交、推送授权。R3.01 只能在 R2.19 集中复核通过后置为 IN_PROGRESS。

## 交接槽（原位替换，不累积第二份日志）

- **R0.22 · 已提交（参考身份与单通道评分 CPU 门 E）**：
  - **根因**：seed 复用只看输出长度；B key 不绑定质量/输入；C 文件未绑定 capture receipt、参考键、帧、相机和显示变换；FLIP 默认 applyMagma=true 导致伪彩参与 p95/p99。
  - **修复链**：reference-cache.mjs 引入依赖绑定、逐 seed content hash、实际 Cycles settings、A/B quality/input keys、manifest output/resolution 校验和 live frame contract；Cycles producer 写 request/dependency receipts；live producer 写 eengine-flagship-live-v2；compare Python 先校验 A/B/C 内容和 identity，再用 applyMagma=False 的单通道 FLIP scalar map；display LUT 只改变 display key，不重烤线性输出。
  - **CPU 证据**：diagnostics-reference-cost.test.mjs 21/21；diagnostics-gate.test.mjs 20/20；diagnostics-evidence-set.test.mjs 13/13；npm run check:docs PASS；已知答案同图 FLIP mean/median/p95/p99=0，单像素和分布统计有界且 coverage 正确；完整 A/B/C CPU 闭合残差 0，FLIP 全零，JOD=10。
  - **未验证**：没有启动 Blender、浏览器或 GPU；未签真实三座旗舰重烤/实机画质。缺旧 manifest binding 的参考明确 UNVERIFIED，不能沿用历史 PASS。
  - **工作树**：R0.22 提交只包含 diagnostics 工具、CPU 测试夹具和 MASTER 指针；四个并行 engine 文件未触碰，R0.25 候选不在提交内。

- **R0.24 · VERIFIED_UNCOMMITTED（CPU ABBA/复算合同）**：
  - CPU 证据：short-bench 5/5、roofline 11/11；A0/A1/B1/B2/A2 顺序、ordinary-only、条件 identity、raw samples、thermal drift、null residual 与 scope/frame 分离均有负控。未运行 GPU，未签净胜或尾时延。

- **R0.23 · 已提交（CPU identity/work gate）**：
  - 当前假设：shortFrame/checkSequence 已锁定 session/device/submit/view/occurrence，但仍需沿真实生产归约核对 scope catalog、dispatch grid、实际 work counts 和 command/union/unattributed 三个分母；不能把单测通过当作生产归约通过。
  - 已读链路：tools/diagnostics/lib/short-frame.mjs、tools/diagnostics/lib/signal-identity.mjs、tools/diagnostics/lib/roofline-model.mjs、两份点名测试、NativeScopeCatalog.ts。
  - 当前 CPU 证据：short-bench 5/5、roofline 11/11；`.local/validation/R0.23/cpu-summary.json`；未签 GPU 净胜、未运行 GPU。

- **R0.25 · 已提交 `ef8c4b2bb`**：
  - 根因位置：`solid_glass_refraction.ts:415–445,537–564` 通过 `atomicMin` 静默截断 8×8/16×16 tile ID，`SolidGlassRefractionPass.ts:619–645,1277–1410` 共享固定工作域。
  - 修复链：新增 `planSolidGlassTileSlices`，扩展玻璃参数 ABI 携带 slice origin，分类器按全局 group 坐标写入当前片，8×8/16×16 两个容量分别受控，超额路径写显式 overflow bit。Pass 逐片重置 indirect args，串行编码 classify、trace/alpha continuation 和 shade，记录池只承载当前片。
  - CPU 证据：`card-i-m6-media-glass.test.mjs` 6/6，覆盖 255/256/257、35,840±1、9,984±1、y=75/76 和最小容量拒绝。
  - GPU 证据：`.local/validation/R0.25/card-i-m6-media-glass-gpu.json`，`status=passed`，`gpuErrors=0`，玻璃中心 RGB、焦散、雾、term_media、term_transmission 和 0 B 关闭态均通过。
  - 未修改：四个用户保护文件保持原样。`FrameProgramLowering.ts` 的 pipeline warm-up fallback 仍存在，但当前容量超额不再通过该路径丢失 glass ID。未在本卡运行全库测试，未改阈值。

- **R0.26 · 已提交 `03116c88`**：
  - 根因：默认首帧把 `alphaObservedDeferredSlices` 当成续批开关，异步回读之前为 0，导致 cap+1 和高覆盖玻璃首帧留下 `GLASS_DEFERRED`。
  - 修复链：`SolidGlassRefractionPass` 按当前 slice 的 tile 上界和 continuation `tileCapacity` 预录有界 deferred slices，同帧执行。旧 16B 回读只更新 telemetry 和成本提示，不再决定 `requestedDeferredSlices`。显式 `alphaContinuationMaxDeferredSlices` 负控保持原语义。
  - GPU 证据：`.local/validation/R0.26/glass-main-frame-alpha-gpu-retry2.json`，`status=passed`，`gpuErrors=0`。

- **R0.27 · 已提交**：
  - 已验证的子问题：`deferred_pack_mrt` 和 `deferred_pack_mrt_fast_coat` 显式编码零 Slab 水膜，给共享读取端区分缺 Slab 清漆与真实水膜。生产 packer 的 7 个样本通过，含四级水膜、无 Slab 清漆及错帧拒绝。点名 CPU 合同与单测 22/22。K04 原生产场景关闭反射，首两帧最大 1 LSB，首帧 8 波。
  - 原始负控：`clear_prev_wave_headers` 清掉前一波 tile 头，后续波复用 Slab 地址；旧 `FrameProgramLowering` 在补波前给 `HybridReflectionsRuntime` 绑定该池。全屏清漆只有 65,600 / 524,288 像素、16,400 / 131,072 条清漆射线有记录。保存 indirect 参数的试验已撤回，留存早期失败收据。
  - 反射子链已具备可单独验证的读契约。`sssr_read_coat_lobe` 统一初选、Hi-Z、时域和空间滤波的就绪判断。`sssr_pack_lobes` 保留既有清漆权重、粗糙度、法线和各向异性强度、切线量化。K04 实验室把属性写进 `rg32uint` 并跨 9 波留存，393,216 像素与 dense 逐字比对，差异 0。读契约 9 例含待补、四级水膜、双法线、各向异性和错帧拒绝。
  - 生产修复：硬件 MRT 与 Compute 在回收前发布同帧属性，SSSR、VBAO 和 Half-GI 改读稳定记录。最新 K04 在 `Refl/TraceHiz` 前读取 Scheme 2B、纯 Compute 与真实 GI producer 的生产射线，三种路径清漆像素及射线均全覆盖、属性不匹配 0。GI producer 收据包含 `Opaque deferred/GI half-res resolve`，且位于环境 pass 之前。K04 有 9 个水膜与帧标识已知答案、错帧接受 0。H2 在恢复 LocalVsmStoch 的采样帧索引后重新通过，收据为 `local-vsm-restored-card-h2-v2-ultra-shadows.json`，GPU errors 0。
  - MegaLights 同帧顺序：RayGen 读取生产清漆属性并保持原全视图采样域；DetDirect/ShadeLit 在各自 Slab 波次消费，Temporal/ReBlur 读取全部样本。发生实际 spill 时，用原 tile 掩码按波重建环境所需的 Slab。保留 `ordered-local-waves-*` 与 `before-shade-*` 负控。着色前还有 448 个 request 的灯 ID/PDF 不同，定位到 CDF 总权重读取与原地覆写竞争，补同步后逐字一致。重建材质的额外开销未测。
  - 验证：全屏清漆真实 8 波对单波，131,072 个 MegaLights 着色请求、524,288 像素 FP16 局部光/HDR、清漆字和射线方向全等。8 灯 Direct 首帧和 64 灯各向异性第二帧各写齐 524,288 个 Slab 1/2，全像素对账差异 0。约 1% 清漆在两条路由均为 5,248 像素、1,344 条射线、1 波。天气固定输入后，两条路由的零 Slab 水膜均为 524,288 像素、131,072 条射线，逐字无差异。Half-GI 在 active GI world 的 8 波生产帧实际写满 diffuse、specular 与 meta；该收据只证明生产输出，未比较独立 GI 历史。旧 `sssr-algorithm` 仍引用已移除的 `resolved.workSurface`，本卡使用生产 K04 起射读回。两处已授权接线保留原流送改动。

- **R0.28 · 已提交 `da51d7c3`**：
  - 根因：`reflClassifyBinHistWgsl` 让原子申请名次同时决定副瓣资格和 900 槽，超过容量的 tile 没有任何消费者。主瓣 trace 还会覆盖 `raw_and_aux`，所以 pending 资格不能只放在临时 aux 字段里。
  - 生产修复：保持 900 槽作为当前批次工作区。分类阶段把每像素副瓣方向、bin 和资格写入 `secondaryBase` 稳定尾区，并把超额 tile 写入有界 pending 队列。`prepareSecondaryBatch` 按稳定 tile ID 装载下一批，重新建立副瓣 ray queue，主瓣不重放。所有批次在同一个 command buffer 中依次经过 trace、world/hit 写回、secondary temporal 和 A-Trous。
  - 历史与合成：新增两个完整 trace-pixel history bank。temporal 和 L3 A-Trous 将每批结果按稳定 trace pixel 写入当前 history bank，Pass 2B 从该 bank 读取，跨帧不再依赖 900 槽是否恰好承载上一帧 tile。`NOT_REQUESTED`、`PENDING` 和有效 slot 保持独立。
  - GPU 证据：`sssr-secondary-cliff` 通过，容量 900，899/900/901 以及 early/late 四组均 `missing=[]`、`pending=[]`，目标 tile 每组 64 条射线，稳定方向逐字一致，GPU errors 0。收据写入 `.local/validation/R0.28/sssr-secondary-cliff.json`。
  - CPU 证据：`engine/tests/contract/sssr.test.mjs` 10/10，`engine/tests/unit/card-h-m7-hybrid-reflections.test.mjs` 8/8，`npm run check:docs` PASS。未运行全库测试，未启动额外 GPU 实验。
