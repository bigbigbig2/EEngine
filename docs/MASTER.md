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

**R0 阶段与 R1.01–R1.05（记录真正首用 DAG、按实际消费编译、削掉遍历入口的无关展开、压缩 SHaRC 调用树、玻璃共用段积分入口）已全部实测收口并独立提交，现推进至 R1.06（示例离线首屏包）。** 设计：[通用架构书](design/eengine-universal-rendering-2026-12-22.md)；依赖、改法与验收：[Runbook](design/eengine-universal-runbook.md)。历史模块号只定位源码/回归域，不是施工阶段。门禁依据[测量规约](performance/README.md)。

## 当前指针

| 当前 Task | 状态 | 已闭合至 | 当前提交/证据 | 下一动作 |
|---|---|---|---|---|
| [R1.06](design/eengine-universal-runbook.md#r106) | READY | R1.05（含 R0、R1.01–R1.05） | `U:card-i-m6-media-glass` + `m6-phase2-unified-kernel`（9/9 PASS）；K14 生产 fresh-DXC ABBA（固定真实雾+SHaRC，漂移 1.5%，0 错）：`SolidGlassRefraction/1/1/0/1 3,831.4 -> 1,462.0 ms (-61.8% / -2.37 s)`，真实雾编译税 `+2,649 -> +280 ms (-89.4%)`，全 6 变体零报错；真机 64 像素×8 分支族真实 Froxel 3D + Hillaire 雾开启位级等价 `bitDiffs=0 / maxAbs=0 / maxUlp=0`（雾开 vs 雾关自检 `192/192 RGB, maxAbs=1.06`）；K05 三项真机 Oracle（`card-i-m6-media-glass` / `glass-interface-sources` / `glass-hit-identity`）全通（0 错）；Atrium `1920×1080`：`SolidGlassRefraction/1/1/0/1 7,255.5 -> 2,848.1 ms (-60.7% / -4.41 s)`、`0/1/0/0 979.0 -> 737.8 ms`、`pipelinePrepareWall 5.18 -> 4.26 s`、`firstFullMaterial 20.80 -> 19.76 s`、`firstFullOptical 22.09 -> 20.86 s`、`activeWallUnion 18.20 -> 17.06 s`、`serviceTimeSum 93.82 -> 87.33 s`、`386` 单腿未见回退（`0.67× 3.946->3.609 ms` / `1.0× 6.867->6.363 ms`，未做串行 ABBA）、原图/8× 热图/4× 双层玻璃与栏杆裁片自审通过、`consoleErrors=[]` | 按 Runbook R1.06 & §11.1–2 将 `hello-standard` 启动在线 bake（`scene.ts:169`、`procedural-assets.ts:1061`、`ProceduralMaterialBaker.ts`）迁至离线首屏包（`compile-asset-release.mjs` / `loadAssetRelease.ts`），删除普通启动在线 bake 与同步回读，保留显式创作工具 |

审计基点 06c355553，R0 施工基点 090ab287b，示例已交接，仍有并行引擎改动；恢复必须重新核对 `git status --short --branch`、HEAD 和作用域内 AGENTS。禁止暂存、覆盖或借用并行改动作为本卡成果。本轮已授权按计划收口 R0 并重做 R1.01 本地提交，不推送、不跑全库；GPU 独占短测，长任务另审。

## 新会话只取本卡

1. 先读根规则与本表，再读 [Runbook 公共协议](design/eengine-universal-runbook.md#protocol)、[快检预算](design/eengine-universal-runbook.md#只测本次决策需要的证据) 和当前一个 ID（含后缀插卡）。按卡所引 § 读设计段，按需查 [M 域](modules/README.md)、[现役源码索引](domains/README.md)。不要先跑全套或通读归档。
2. 精确提取例：`rg -n -A 6 '^### R0[.]01 ' docs/design/eengine-universal-runbook.md`。下一卡只取 Runbook 文件中的直接后继。历史已完成结论不沿用。
3. 同一时刻只允许一个 IN_PROGRESS。READY → IN_PROGRESS → VERIFIED_UNCOMMITTED → 授权提交并核查后推进。工具缺失、验收未通过或依赖中断保持本卡 BLOCKED。卡要求重做或已被否决时，不借下游绕过。
4. 提交身份用本卡提交标题/收据标识；具体 SHA 通过 git log 与收据复核，勿在本提交中预写自身 SHA。仅在获授权且准出齐全时，把该卡提交与下一指针一起交付。阶段边界等 Runbook 的集中验收；R8 另需明确全量授权。

## 交接槽（原位替换，不累积第二份日志）

- **R1.05（玻璃共用段积分入口）已按 Runbook 与 §11.4 完成实现、实测并收口**：
  - **核心实现（`0 B` 新增中间流量/scratch，固定真实雾开启，严格保段次序与散射）**：① **`solid_glass_refraction.ts`**：`glass_try_project_prefog` 改为返回原始预雾 HDR（`vec4f(rad, 1.0)`），删去 0 调用者的死辅助函数 `glass_march_screen_prefog` 与 `glass_tri_world_geom_normal`，并将 `glass_eval_diffuse_lit_709`/`glass_try_project_prefog` 收拢于 `withCwbvh` 门控内；将 `main()` 中全部 14 处 `glass_apply_media_segment` 展开收口为**唯一 1 处**升序 bitmask 循环 `while (seg_mask != 0u)`（`bit 0=refl, 1=refract_g, 2=disp_r, 3=disp_b, 4=extra` 依次积分后，固定由 `bit 5` 装配 `surface_rgb` 并积分 `cam_pos -> p_entry`，非活跃段运行时跳过且数据相关循环界阻止 LLVM LoopUnswitch/Unroll 膨胀）；在 `if ((params.dims_flags.z & 1u) != 0u)` 分支内用单 `wmask` 循环统一反射/折射 2× `glass_shade_world_hit` 为 1 处调用点（留在分支内避免跨分支 live-out PHI 膨胀）。② **`height_fog.ts`**：`fog_evaluate_off_axis_segment` 将 `let steps = 4u;` 改为 `let steps = select(4u, 0u, dist <= 1e-4);`（第 663 行已对 `dist <= 1e-4` 早退，故数学上恒为 4 步、位级零差异，防止 DXC 4× 内联展开 Froxel + 双层解析高度雾）。③ **K14 隔离证伪剔除项**：在 `1media+1world+dynFog` 上叠加 SHaRC 嵌套循环使 DXC 反而变慢 `+694.5 ms`（`1,669.9 -> 2,364.4 ms`），把 `worldShade` 外提至 `if/else` 外增加跨分支 PHI 使收益由 `-62.1%` 缩水至 `-40.9%`，均已实测剔除。
  - **实测证据（GTX 1650 Ti）**：
    - **L0 单测/契约**：`tsc --noEmit` 0 错；`node tools/test-node.mjs --strict engine/tests/unit/card-i-m6-media-glass.test.mjs engine/tests/contract/m6-phase2-unified-kernel.test.mjs` **9/9 PASS（0 s）**，新增断言锁定真实雾开启、`glass_apply_media_segment` / `fog_evaluate_off_axis_segment` / `glass_shade_world_hit` 严格单调用点、死函数已删与动态 4 步界。
    - **K14 生产 fresh-DXC ABBA（`.local/validation/R1.05/k14-prod-and-equiv.json`，`--disable-gpu-shader-disk-cache`，`uncapturedErrors: 0`，基线漂移 `1.5%`）**：`SolidGlassRefraction/1/1/0/1`（真实雾+SHaRC）`A1 3,802.3 -> B1 1,486.7 ms (-60.9%)`、`B2 1,437.2 vs A2 3,860.5 ms (-62.8%)`，ABBA 均值 **`3,831.4 -> 1,462.0 ms (-61.8% / -2.37 s)`**；无雾反证 `1/0/0/1` 仅作归因参考（`1,182.1 ms`，不作 B），可见真实雾编译税由 `+2,649 ms` 压降至 `+280 ms`（`-89.4%`）；全 6 生产变体零编译错（`1/1/1/1` `1,602.3 ms`、`1/1/0/0` `1,059.0 ms`、`0/1/0/0` `318.4 ms`、`0/0/0/0` `147.7 ms`）；`HybridRefl/shadeCwbvhAirFogCache` `934.8 -> 924.1 ms`（持平）。
    - **真机 64 像素位级等价（`.local/validation/R1.05/k14-prod-and-equiv.json`，真实 Froxel 3D + Hillaire 解析雾开启、`uncapturedErrors: 0`）**：对比 `HEAD`（R1.04）与 R1.05 生产核覆盖 8 类分支（逃逸天空、双屏幕投影、双世界命中+`extra_rad`、全 6 段色散同时激活、粗糙玻璃、`GLASS_UNTRACED`+入口 SHaRC 漫反射、阻塞/未决/延迟、非 CWBVH 回退）：`cwbvh_fog_on_hdr`、`cwbvh_fog_on_vm`、`cwbvh_runtime_fallback_hdr`、`nocwbvh_0100_fog_on_hdr` 四组均 **`bitDiffs=0 / maxAbs=0 / maxUlp=0`**（`nonZero=256/256`）；雾开 vs 雾关自检 `bitDiffs=192/192 RGB / maxAbs=1.06`，证明真实雾全像素参与积分。
    - **K05 真机 Oracle（GPU 加锁串行，`.local/validation/R1.05/k05-oracles-summary.json`、`oracle-*.json`）**：`card-i-m6-media-glass`（`29.3 s`、`errors=0`）、`glass-interface-sources`（`4.5 s`、`errors=0`）、`glass-hit-identity`（`7.3 s`、`errors=0`）全部 PASS。
    - **Lab 1（Atrium `1920×1080` + 视觉自审，`.local/validation/R1.05/atrium-r105{,-full.json,.png,-diff-heat.png,-glass-crop4x.png,-balustrade-crop4x.png}`，`consoleErrors: {scale067:[], scale100:[]}`）**：较 R1.04 基线 `SolidGlassRefraction/1/1/0/1` **`7,255.5 -> 2,848.1 ms`（-60.7% / -4.41 s / 2.55×）**、`SolidGlassRefraction/0/1/0/0` `979.0 -> 737.8 ms`、`pipelinePrepareWallMs` `5,180.8 -> 4,263.3 ms`（`-17.7%`）、`firstFullMaterial` `20,797.7 -> 19,764.0 ms`（`-1.03 s`）、`firstFullOptical` `22,094.8 -> 20,858.5 ms`（`-1.24 s`）、`backgroundDrain` `22,437.7 -> 21,193.4 ms`（`-1.24 s`）、`activeWallUnionMs` `18,204.6 -> 17,063.5 ms`（`-1.14 s`）、`serviceTimeSumMs` `93,822.2 -> 87,328.6 ms`（`-6.49 s`）、`steadyStateWrapDelta=0`、8 项热切换全通（`pacingP50=13.89 ms`）；如实记录 `dagCriticalPathMs` 为 `9,014.2 -> 9,457.2 ms`（关键路径 `[20,30,35,52]` 由非玻璃的 `GI/screen probe world shade CWBVH-8` `4,860.9 ms` 主导，玻璃本身位于并行 prewarm 窗口）。**运行时 GPU 单腿对照（未做串行 ABBA，不宣称运行时净降）**：作用域 `386`（`Transparency/SolidGlassRefract`）`0.67× p50 3.946 -> 3.609 ms`（`mean 3.961 -> 3.671 ms`）、`1.0× p50 6.867 -> 6.363 ms`（`mean 6.956 -> 6.447 ms`），`HybridReflectionsRuntime/Refl/ShadeWorld` `0.522 -> 0.524 ms` / `0.533 -> 0.534 ms`，`gpuSumP50Ms` `48.318 -> 48.384 ms` / `89.790 -> 89.407 ms`，单腿未见回退。**视觉自审**：原图与 4× 双层玻璃块/水晶球边裁片、二层玻璃栏杆裁片均保持完整双界面折射、内全反射边、灯带透射与无双倍雾伪影；与 R1.04 独立冷启截帧的 8× 差值热图（全图 `meanAbs=2.969, maxAbs=229, gt4=20.30%, gt12=4.77%`；玻璃区 `meanAbs=3.112, maxAbs=199`；双层玻璃块 `meanAbs=2.659, maxAbs=103`；栏杆 `meanAbs=1.592, maxAbs=83`）在旋转浑天仪、水面倒影、右柱墙/吊顶及水晶球折射水面处可见亮橙/黄差值，源于两次未锁帧实时动画冷启相差 ~1.0 s 导致的动效与 GI 相位差异（确定性同输入已由真机 64 像素位级等价证 `0 bit` 差），不宣称静态零差。
- **下一步（R1.06）**：按 Runbook R1.06 & §11.1–2 处理 `hello-standard` 示例离线首屏包（`scene.ts:169`、`procedural-assets.ts:1061`、`ProceduralMaterialBaker.ts`、`compile-asset-release.mjs`、`loadAssetRelease.ts`），删除普通启动在线 bake 和同步回读，保留显式创作工具，并用 `C:native-material-publication`、空缓存中庭端到端对比及破坏单块拒绝旧包验证收口。
- 近期已闭环提交：R0.20 旗舰收口（`3544521e7`）、R1.01 记录真正首用 DAG（`9919cd8e5`）、R1.02 按实际消费编译（`6636e72eb`）、R1.03 削掉遍历入口无关展开（`a17784314`）及 R1.03 补充（`691c55776`）、R1.04 压缩 SHaRC 调用树（`cbe3bab70`），本提交为 R1.05。
- 4 个并行改动文件（`GeometryPageStreamingRuntime.ts`、`ViewGeometryExecution.ts` 的 5 处并行 hunk、`RendererCore.ts` 的 2 处并行 hunk、`FrameProgramLowering.ts`）与全部用户文件均保持原样未暂存。
