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

**R0 阶段与 R1.01–R1.06（记录真正首用 DAG、按实际消费编译、削掉遍历入口的无关展开、压缩 SHaRC 调用树、玻璃共用段积分入口、示例离线首屏包）已全部实测收口并独立提交，现推进至 R1.07（交付可验证 OMM）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R1.07](design/eengine-universal-runbook.md#r107) | READY | R1.06（含 R0、R1.01–R1.06） | `C:native-material-publication` + `procedural-hybrid-world` + `material-release-startup`（21/21 PASS）；离线首屏包 `abf4c0426d31...`（`bc7-page-zstd`，`416` blobs / `11` shards / `3.70 MiB` / `225` 文件验签全过）；中庭 `1920×1080` 串行 ABBA（`A1->B1->B2->A2`，`errors=[]`）：`setupGap 11,716 -> 8,579 ms (-26.8%)`、`textureProductsMs 3,233.6 -> 6.8 ms (-99.8%)`、`firstPrepStart 16,871 -> 13,334 ms (-21.0%)`、`firstFullMat 23,246 -> 22,720 ms (-526 ms，噪声界 1,213 ms)`、`firstFullOpt 24,694 -> 24,115 ms (-579 ms)`、`navWallHostMs 25,878 -> 25,225 ms (-653 ms)`；真机 `bakerPsoCount=0 / transcoderPsoCount=0`（总 PSO `284 -> 276`）、`35` 请求（`31` Range 206，`3.67 MiB`）、3 项浏览器负控（坏 shard 1 字节 / 坏 startup 1 字节 / 缺包 404）全拒且零降级；原图/8× 热图/4× 混凝土·石材·胡桃木·玄武岩裁片自审通过、`consoleErrors=[]` | 按 Runbook R1.07 & §11.3 打通 `offline-mask-coverage.mjs` → `compile-asset-release.mjs` → `offline-release-verifier.mjs` → `loadAssetRelease.ts` → `ScenePublication.ts:1832` 真实可验证 OMM 旁载与原三角映射，删只验 blob 即认定消费，并以 `C:foliage-coverage` 与 K06 有/无旁载及错 generation 负控收口 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权按计划收口 R0 并重做 R1.01 本地提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R1.06（示例离线首屏包）已按 Runbook 与 §11.1–2 完成实现、实测并收口**：
  - **核心实现（删除普通启动在线 GPU bake / 同步回读 / 在线 BC7 转码，保留显式创作工具，零静默降级）**：
    1. **材质与发布管线**：`MaterialProduct.ts` 增向后兼容可选 `diffuseRoughness`（0 时省略）以精确往返 EON 漫反射粗糙度；`compile-asset-release.mjs` 支持无几何 cell 的独立材质/图像发布并按 `"scene-root"` 聚合独立材质包的 bootstrap 与 `<=1024px` 推广 `bc-page`；`release-startup-index.mjs` 为独立材质包索引全部图像目录与推广 `bc-page` 位置；`loadAssetRelease.ts` 新增 `AssetReleaseScene.loadMaterials()` 与轻量 `#prepareStandaloneStartup()`（验签并直解析 standalone startup JSON，不阻塞 `initialize` 启 Worker）；`ImageTextureCook.ts` 导出 `extractVirtualRegionRgba`；`ImageTextureTranscoder.ts` 增显式离线批编码辅助 `encodeRgbaPagesToBc`；`TextureResidency.ts` 将每 16 页推广 `bc-page` 合并为单 staging buffer + 单 `recordImageBatch`（减少 91% 临时缓冲与 GPU fence 次数）；`ProceduralMaterialBaker.ts` 标明显式创作/离线归属并移出 `"initialize"` 阶段。
    2. **`hello-standard` 离线创作与启动切换**：抽取配方单一真源 `examples/modules/hello-standard/atrium-material-recipes.{mjs,d.mts}`，新增显式离线构建 CLI `examples/tools/cook-hello-standard.mjs`（`npm --prefix examples run cook:hello-standard`）并登记至 `examples/lib/local-asset-paths.mjs` 与 `examples/shared/hello-image-assets-plugin.ts`。离线一次烘焙 18×`512×512` 贴图 → 固定 Basis WASM 重采样 10 级 canonical mip（含线性 Toksvig `moment-xyz` 法线）→ 离线满质量 MIT BC7 页编码 + 规范 Zstd 压缩 → `compileAssetRelease` + `verifyAssetRelease` 发布至 `.local/assets/hello-standard/`（`releaseId=abf4c0426d31...`，`416` blobs / `11` shards / `3.70 MiB`）。`scene.ts` 与 `main.ts` 改为 `loadAtriumMaterialsFromRelease()`，普通启动零在线 bake、零 `mapAsync`、缺包或坏块直接报错失败不静默降级；保留 `bakeAtriumMaterials(device)` 仅作显式创作/诊断入口。
  - **实测证据（GTX 1650 Ti）**：
    - **L0 单测/契约**：`engine tsc --noEmit` + `examples typecheck` 0 错；`node tools/test-node.mjs --strict engine/tests/contract/native-material-publication.test.mjs engine/tests/unit/procedural-hybrid-world.test.mjs engine/tests/unit/material-release-startup.test.mjs` **21/21 PASS（2 s）**，覆盖 `diffuseRoughness` 往返、独立材质包编译/验签/startup 索引/`loadMaterials` Range 读取、单字节篡改与 404 拒载、`hello-standard` 启动零在线 bake 静态契约。
    - **Lab 空缓存中庭串行 ABBA（`.local/validation/R1.06/r106-abba-cold.json`，`A1 -> B1 -> B2 -> A2`，`1920×1080`，`errors: []`）**：对比 `f7822aba2` 在线 bake（A）与本卡 `bc7-page-zstd` 离线包（B）：`setupGap` **`11,716.0 -> 8,579.0 ms`（`-3,137.0 ms / -26.8%`，`noiseAA=543.2 ms`）**、`textureProductsMs` **`3,233.6 -> 6.8 ms`（`-3,226.8 ms / -99.8%`，`noiseAA=345.2 ms`）**、`firstPrepStart` **`16,871.2 -> 13,333.9 ms`（`-3,537.3 ms / -21.0%`，`noiseAA=591.0 ms`）**；端到端全指标净胜：`firstFullMat` `23,245.7 -> 22,719.6 ms`（`-526.1 ms / -2.3%`，`noiseAA=1,212.9 ms`）、`firstFullOpt` `24,694.3 -> 24,115.3 ms`（`-579.0 ms / -2.3%`，`noiseAA=1,502.5 ms`）、`bgDrain` `25,122.4 -> 24,562.9 ms`（`-559.5 ms / -2.2%`）、`navWallHostMs` `25,878.2 -> 25,225.3 ms`（`-652.9 ms / -2.5%`）。如实归因：`firstFullMat` 净幅受限于中庭剩余 `276` 支全栈着色器 DXC 编译墙（`activeWallUnionMs 19,837.5 -> 19,750.7 ms`，`serviceTimeSumMs 99.66 -> 98.97 s`）及 80 个程序化网格在线 VG admission（~3.3 s）；`nativeMaterialsMs` `3,427.9 -> 4,582.9 ms` 系因 `GpuNativeMaterialScene.initial` 提前 ~3.5 s 入队与 `prewarm`/`gi-world` 并发争抢 DXC。
    - **实机完整 `profile-s0.mjs`（`.local/validation/R1.06/atrium-r106-full.json`，`consoleErrors: {scale067:[], scale100:[]}`）**：总入队 PSO `284 -> 276`（`-8`，`ProceduralMaterialBaker=0`、`ImageTextureTranscoder=0`），`steadyStateWrapDelta=0`，8 项热切换全通（`pacingP50=13.88 ms`），运行时单腿 `gpuSumP50Ms` `49.35 ms`（`0.67×`）/ `92.09 ms`（`1.0×`，未做串行 ABBA，单腿未见回退）。
    - **浏览器发布包验签与 3 项负控（`.local/validation/R1.06/r106-release-audit.json`）**：正控验证 `releaseId=abf4c0426d31...`、`35` 次请求（`31` 次 HTTP 206 Range，`3,847,803 B`）、`bakerPsoCount=0`、`transcoderPsoCount=0`、`textureProductsMs=5.41 ms`、`consoleErrors=[]`、`requestFailures=[]`；3 项负控（篡改 `.oepack` 首字节 → `Release blob hash mismatch`；篡改 `startup/*.json` 1 字节 → `Release startup index hash mismatch`；`release.json` 返回 `404`）均以 `#phase="初始化失败"` 且 `firstFullMaterialCompletedAtMs=null` 严格拒绝，零静默降级。
    - **视觉自审（`.local/validation/R1.06/atrium-r106{,.png,-locked.png,-locked-diff-heat.png,-concrete-crop4x.png,-floor-walnut-crop4x.png,-basalt-crop4x.png,-visual-diff.json}` & `atrium-r105-locked.png`）**：1920×1080 原图与 4× 混凝土壁洞/模板缝（`meanAbs=1.691/255`）、Vals 石材地砖/胡桃木（`meanAbs=2.470/255`）、玄武岩台座/水晶棱柱（`meanAbs=3.446/255`）裁片确认首屏法线、粗糙度、清漆与反照率一致；8× 差值热图（`1280×720`，全图 `meanAbsRgb=4.269/255, p50=3, p95=20, p99=39, maxAbs=232, gt5=26.55%, gt15=7.53%`）在未锁帧旋转浑天仪及右侧二层吊顶/墙面 24 帧 GI 探针收敛相区可见亮黄/橙差值，如实记录，不宣称静态零差。
- **下一步（R1.07）**：按 Runbook R1.07 & §11.3 推进交付可验证 OMM（`offline-mask-coverage.mjs`、`compile-asset-release.mjs`、`offline-release-verifier.mjs`、`loadAssetRelease.ts`、`ScenePublication.ts:1832`），打通 cooker → 旁载 → 原三角映射，删只验 blob 即认定消费，并以 `C:foliage-coverage` 及 K06 有/无旁载、错 generation 负控收口。
- 近期已闭环提交：R0.20 旗舰收口（`3544521e7`）、R1.01 记录真正首用 DAG（`9919cd8e5`）、R1.02 按实际消费编译（`6636e72eb`）、R1.03 削掉遍历入口无关展开（`a17784314`）及 R1.03 补充（`691c55776`）、R1.04 压缩 SHaRC 调用树（`cbe3bab70`）、R1.05 玻璃共用段积分入口（`f7822aba2`），本提交为 R1.06。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts` 的 5 处并行 hunk、`RendererCore.ts` 的 2 处并行 hunk、`FrameProgramLowering.ts`）与全部用户文件均保持原样未暂存。
