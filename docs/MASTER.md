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

**R0 阶段与 R1.01–R1.07（记录真正首用 DAG、按实际消费编译、削掉遍历入口的无关展开、压缩 SHaRC 调用树、玻璃共用段积分入口、示例离线首屏包、交付可验证 OMM）已全部实测收口并独立提交，现推进至 R1.08（远景覆盖与遮挡同源）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R1.08](design/eengine-universal-runbook.md#r108) | READY | R1.07（含 R0、R1.01–R1.07） | `engine typecheck` 0 错；L0 契约与单测全绿：`C:foliage-coverage` + `C:offline-omm-sidecar`（11/11 PASS，含 `cookOfflineScene` 真实烘焙 `288-tri` 多 meshlet CLOD + `32-tri` UV1 `sw-omm-n3` 旁载、20,480 子三角 `0` 假跳过、7 项篡改 `verifyAssetRelease` 拒绝、glTF 运行时与离线位级一致）+ `asset-release-activation` / `offline-geometry-checkpoint` / `offline-publication-concurrency` / `offline-source-session`（23/23 PASS）+ `m1-surface-geometry-vt` / `card-h2-v2-ultra-shadows` / `card-g-surface-closure-vt` 全绿；真机 GPU（GTX 1650 Ti）：`r107-omm-sidecar` PASS（1,152 射线 `rayMismatches=0 / maxDistErr=0`，288-tri RH/镜像反手 LH 均 `98.7%` Wave-0 快结、32-tri UV1 `82.0%` Wave-0 快结，错代 `wrongGenFastResolved=0`，`ScenePublication` 门控 1 过 3 拒，浏览器 Range-206 5/5 拒绝含 V7 冒充）、`glass-hit-identity` / `core8-alpha-trace` / `glass-main-frame-alpha` / `caustics-fog-alpha` 全 PASS（`gpuErrors=0 / pageErrors=0`，含 1 条 harness `/favicon.ico` 403；另如实记录两项无关预存旧 oracle 失败）；原图/16× 热图/4× 裁片自审通过 | 按 Runbook R1.08 & §11.3 核查 `cook-offline-scene.mjs:61`、`octahedral_impostor.ts:748/1160/2128` 与 VSM 采样，以物种视角覆盖和透射标定替代未经证明的局部 boost，并以 `U:foliage-impostor-math`、`G:foliage-impostor` 及视觉自审收口 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权按计划收口 R0 并重做 R1.01 本地提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R1.07（交付可验证 OMM）已按 Runbook 与 §11.3 完成实现、实测并收口**：
  - **核心实现（打通 `cookOfflineScene -> sw-omm-n3 旁载 -> OQP5 原三角映射 -> 严格验签与运行时代门控`，修复 5 处现存隐性缺陷，删只验 blob 即认定消费）**：
    1. **严格旁载契约与定位器（`SparseOpacityMicromap.ts`、`ReleaseLocator.ts`）**：新增 `SparseOpacityMicromapBinding`、`textureWrapToAddressMode`、`materialBaseColorUvAffine`、`validateReleaseOpacityMicromapBinding` 与 `decodeSparseOpacityMicromapN3Strict`（显式拒绝 `OEGPACK\0` / `OQP5` V7 页魔数、校验精确字节长、逐块 `mixedBase`、尾位清零与 `expectedTriangleCount`）；修复 `buildSparseOpacityMicromapN3` 退化 UV 三角保守扫描与 NPOT wrap 跨粗格保守回退 `Unknown`；在 `ReleaseLocator.releaseKinds` 追加 `"sw-omm-n3"`（bit 14，此前发布真实 `sw-omm-n3` 直接抛 `Unknown release blob kind`）。
    2. **离线原三角烘焙与发布编排（`offline-mask-coverage.mjs`、`compile-asset-release.mjs`、`cook-offline-scene.mjs`、`asset-release-accounting.mjs`、`compose-asset-releases.mjs`）**：修复 `bakeOfflineMaskOmmN3` 中 ECOV 仿射解包错位（`[a,b,tx,c,d,ty]` → 规范 `[a,b,c,d,tx,ty]`，此前连单位矩阵都把 `v'` 折叠为 `u`）；新增 Node 侧 SHA-256 校验 `geometry_zstd.wasm` 解码器与 `bakePackOpacityMicromapsN3`（按 OEGPACK 7 精确叶簇 `refineGroupId === 0xffffffff` + `OQP5` `geometryQueryPrimitiveIdentity` 双射 `[0..sourceTriangleCount-1]`、V5 f16 `uv0`/`uv1` 与未旋转 `(v0,v1,v2)` 角序逐三角烘焙）；在 `compile-asset-release.mjs` 为唯一可确认的 MASK 资产发出同组 `"sw-omm-n3"` blob 与配对 `opacityMicromaps`/`opacityMicromapBindings`（不透明资产严格 `0 B`）。
    3. **验签器、浏览器加载器、glTF 导入与运行时代/反手修复（`offline-release-verifier.mjs`、`loadAssetRelease.ts`、`load_gltf.ts`、`ScenePublication.ts`、`GpuRenderWorld.ts`、`GiRenderer.ts`、`ShadowAccelerationOwner.ts`、`gi_cwbvh8.ts`、`vsm_geometry.ts`、`ResidentClusterPage.ts`、`GeometryProductResidentAttributes.ts`、`cooked-asset-worker.ts`、`VirtualGeometryResidency.ts`）**：删 `offline-release-verifier.mjs`「仅检查 blob 存在即放行」与 `loadAssetRelease.ts` 静默吞坏 OMM，双端均强制校验 V7 魔数/kind 隔离、`productId`/`assetId`/`assetIndex`/`sourceTriangleCount`/`alphaCutoff`/`uvSet`/`addressU`/`addressV`/`uvAffine` 与 `decodeSparseOpacityMicromapN3Strict`；修复 `load_gltf.ts` 读取 `tex.image.source` 并尊重 `uv1`、`KHR_texture_transform` 与 wrap 模式；在 `ScenePublication.ts` 新增 `resolveVerifiedInstanceOmm` 核对实例材质/三角/资产身份并签发 `productTableSlot`/`productGeneration`/`geometryIndex`，`GpuRenderWorld` 遵守 `validatedInstanceOmms` 不再从 `mat.opacity_micromap` 复活拒用项；`GiRenderer`/`ShadowAccelerationOwner` 按 `generation.source.geometryKeys` 校验运行时代，错代自动剥离回退 Native coverage；修复 `gi_cwbvh8.ts:1908` 阴影默认 `SW_OMM_STATE_UNKNOWN_OPAQUE`（`3u`）、`vsm_geometry.ts` 镜像反手 `wg_mirror != 0u` 重心 `(bu,bv)` 交换 `swapped_12` 与 `ColdClusterMeta.reserved != 0xffffffffu` 守卫（`ResidentClusterPage.ts` 仅对已验证精确叶簇连续 `primitiveMode === 0` 写入原三角基址，LOD>0 或非连续簇写 `0xffffffff`）。
  - **实测证据（GTX 1650 Ti）**：
    - **L0 类型与点名契约/单测**：`npm --prefix engine run typecheck` 0 错；`C:foliage-coverage` + 新增 `C:offline-omm-sidecar` **11/11 PASS**（验证规范 ECOV 仿射、glTF 与离线位级一致、严格解码器拒绝、`cookOfflineScene` 产出 `288-tri` 多 meshlet CLOD `684 B` + `32-tri` UV1 `476 B` 旁载与不透明 `0 B`、20,480 子三角 `0` 假跳过、7 项篡改 `verifyAssetRelease` 拒绝）；`asset-release-activation` / `offline-geometry-checkpoint` / `offline-publication-concurrency` / `offline-source-session` **23/23 PASS**；`m1-surface-geometry-vt` / `card-h2-v2-ultra-shadows` / `card-g-surface-closure-vt` 全绿。
    - **真机 GPU K06 与 Cooked Release Lab（`.local/validation/R1.07/r107-omm-sidecar-gpu.json`，`16.7 s`，`gpuErrors=[] / pageErrors=[] / failedRequests=[]`，`console` 含 1 条 harness `/favicon.ico` 403 与 2 条 Windows `powerPreference` 告警）**：真实 Range-206 载入 `release-valid`（`releaseId=b3b1072fa3ec...`）与 `release-no-omm`，1,152 条射线覆盖 3 面板：`rh_288_rot_clamp` Wave-0 **250 透明跳过 / 129 实心快击 / 5 Unknown（98.7% Wave-0 结算）**、`lh_mirrored_288_rot_clamp`（反手）同样 **250 / 129 / 5（98.7%）**、`uv1_32_mirror_repeat` **161 跳过 / 154 快击 / 69 Unknown（82.0%）**，全部 `finalHitPanel / finalHitBackwall` 与无旁载精确 Native coverage 参考 **`rayMismatches=0 / maxDistErr=0`**（另实测观测到 Gen 1 `coarse` 粗简根簇因 `srcTri=0xffffffff` 安全回退 100% Native coverage 零误判）；错代（`productGeneration+777`）被 `GiRenderer` 拒用（`wrongGenFastResolved=0 / wrongGenMismatches=0`）；`ScenePublication` 门控拒 3 放 1；浏览器 Range-206 5/5 拒绝篡改发布包（V7 冒充、坏字节、错三角数、错 `productId`、缺 bindings）。
    - **真机回归（`.local/validation/R1.07/{glass-hit-identity,core8-alpha-trace,glass-main-frame-alpha,caustics-fog-alpha}.json`）**：4 项全 PASS（`gpuErrors=0 / pageErrors=0`）；另如实记录 `card-h2-v2-ultra-shadows.json`（全不透明 `microCube` 接触阴影 `minContactVis=0.998 >= 0.35`，不经 `sw_omm_buf`）与 `card-h-m5-cwbvh8-vbao.json`（旧合成缓冲上限报 `GiSceneQuery.encodeShadow requires the compact 36 B/tri CWBVH-8 triangle cache`）两项预存无关失败。
    - **视觉自审（`.local/validation/R1.07/r107-{with-sidecar,without-sidecar,diff-heat,crop4x}.png`）**：3 块红面板主可见轮廓零差；`r107-with-sidecar.png` 阴影锐利精确（含镜像反手与 UV1 框），而 `r107-without-sidecar.png` 在 VSM 混合边缘 tile 中因 `SunShadow/Cwbvh8ActiveTiles` `hasAlphaOmm=false` 跳写 MASK 阴影呈现可见浅绿晕边与右下两块亮斑（全图 `meanAbsRgb=1.0812 / maxAbsRgb=193 / diffPixelsOver4=4883`），如实记录，不宣称像素零差。
- **下一步（R1.08）**：按 Runbook R1.08 & §11.3 推进远景覆盖与遮挡同源（`cook-offline-scene.mjs:61`、`octahedral_impostor.ts:748/1160/2128` 与 VSM 采样），以物种视角覆盖和透射标定替代未经证明的局部 boost，并以 `U:foliage-impostor-math`、`G:foliage-impostor` 与视觉自审收口。
- 近期已闭环提交：R0.20 旗舰收口（`3544521e7`）、R1.01（`9919cd8e5`）、R1.02（`6636e72eb`）、R1.03（`a17784314` + `691c55776`）、R1.04（`cbe3bab70`）、R1.05（`f7822aba2`）、R1.06（`f4ea50f63`），本提交为 R1.07。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts`、`RendererCore.ts`、`FrameProgramLowering.ts`）与全部用户文件均保持原样未暂存。
