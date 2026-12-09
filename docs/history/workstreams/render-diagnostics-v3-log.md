---
id: render-diagnostics-v3-log
state: history
verifies:
  files:
    - docs/workstreams/render-diagnostics-v3.md
---

# 渲染诊断系统 v3 施工日志

规则：每完成一个模块追加一条，不超过 10 行。实测数字放在产物目录和性能页，这里只放链接。

## 2026-12-09 · 设计批准

- 用户审阅批准[设计](../../design/eengine-render-diagnostics-v3-2026-12.md)，要求直接在当前分支施工，随后开工 D1。

## 2026-12-09 · D1 内核与第一组检测器闭合

- 改动：`tools/diagnostics/`，包括 Node 运行器、浏览器会话 / 适配器、T0 点太阳可见度真值（场景三角形 BVH）、numeric / shadow-edge / leak 检测器、判定和报告；`validation/labs/proving-ground/` 下 2 个用例；`examples/modules/proving-ground/sun-shadow/` 靶场页；gi-lab 诊断钩子。
- 修复：ECP `sun_shadow` AOV 之前被除以 pre-exposure，此前消费这个通道的阴影分析一律不可信；新增可见度语义守卫。
- 取舍：Node 代替 Python（无环境依赖）；运动帧实时节奏抓取，再冻结补帧复测，分出 transient / persistent；用例文件命名为 `pg.case.json`，不碰冻结的 Validation Case 协议。
- 否决：拿旧截图当基线（设计 §1.4）；全图均值指标。
- 结论：太阳直接光阴影的缺陷是运动中更新滞后，以及细遮挡物 / 掠射远景的精度不足；S1 经用户确认，S3 不在直接光，移交 D4。
- 已跑：`node --test tools/tests/diagnostics-detectors.test.mjs`（6/6）；两个用例完整运行加 smoke（111 s）；`npm --prefix validation run validate:registry`；`npm run check:docs`（新增文档无问题）；examples `tsc --noEmit`，新页零错误，7 个既有错误未变。
- 未跑：全库测试（AGENTS.md 规则 6）；阈值仍为 draft，未冻结。

## 2026-12-09 · D2 探针与归因闭合（gi-lab 滤波反事实待定）

- 改动：ECP 产品目录（19 个通道，`list_aov_channels` 返回 catalog）；`sun_shadow_probe` 通道及 `opaqueDeferredSunShadowProbeWgsl`（从生产生成器派生）；`OpaqueDeferredLightingPass.lastAuditProducts.sunShadowInputs`（只存引用）；`tools/diagnostics/attribution/sun-shadow.mjs`（重组守卫、owner 链、反事实）；运行器接入归因、静态位姿反事实与冻结补帧反事实；报告中加入 owner 面板。
- 结论：S1 运动缺陷 → `vsm/coarse-fallback`（冻结补帧修好 93.5%）；静止细遮挡物 → `vsm/depth-content`（不是偏置造成的）。
- 取舍：范围收窄到 L3 全链和目录机制，L4–L7 随 D3 / D4；否决分辨率加倍反事实（超出引擎合法范围）。
- 已跑：合同 3/3、单元 10/10、engine typecheck；重组守卫 78/78 个位姿；smoke 106.9 s。
- 待定：gi-lab 上 filter-point 一致率 0.63（合成靶场 0.96），经用户决定先闭合，见工作线待验证问题。
- 未跑：全库测试（AGENTS.md 规则 6）；一致率阈值未冻结。

## 2026-12-09 · D3 时域（实现完成，S5 待用户目视确认）

- 改动：`detectors/temporal.mjs`（temporal-error / sharpness / flicker / convergence / 时域归因）；`temporal-stage.mjs`（f16 抓取光照分解、live 对冻结 settled 比较、零误报基线、闪烁与切镜收敛探针）；运行器接入并在每个位姿结束后释放大数组；报告中加入时域全帧对比与裁切；种子用例新增红墙转身、闪烁、收敛位姿和时域阈值（draft）。
- 结论：S5 主 owner 为 `gi/diffuse-lag`（GI 漫反射跟不上相机，转身时整屋色调从暖色红光反弹跳到冷色天光），不是 TAA 历史拖尾；另报出静止闪烁约 6% 像素、切镜后 48 帧未收敛。
- 取舍：T2 引擎参考模式改为同位姿冻结收敛帧，完整 T2 随 D5（待用户确认）；运动起跑前在 dt = 0 下 warm。
- 已跑：诊断单元测试 18/18；时域子集 7 个运动位姿、零误报 7/7；smoke 107.7 s。
- 未跑：全库测试（AGENTS.md 规则 6）；时域阈值未冻结。

## 2026-12-09 · D4 合并卡检查点 1（未闭合、未提交，交接落盘）

- A 已实现：`oracles/t1-cycles/{index.mjs,render.py}`（场景描述从页面实帧导出，内容哈希缓存，生成器脚本入哈希）；`detectors/physical.mjs`（blockiness / dark-hole / energy-roi）；`attribution/physical.mjs`（sun-direct / diffuse-other / specular-other / emission 分量 owner）；`physical-stage.mjs`；种子用例 8 个 `t1-*` 位姿（authored 光照、关动态）；`tools/tests/diagnostics-physical.test.mjs` 7/7。
- 实现中修正：Blender 5.3 无头渲染多层 EXR 只写 Combined，改为每个 pass 一个单层 EXR 的 File Output 节点；导出法线用了 M^-1 而非 M^-T（偏航箱体法线错，往返 0.92→0.9999）；gi-lab 命名机位 `specular` 在红墙体内，往返判 INVALID，T1 位姿改用墙外机位；场景切换（光照预设 / 动态开关）后约 200 帧不渲染默认视图，`waitForFrames` 等待后再 settle。
- 校准：cornell 受光粗糙表面上 Cycles 太阳直射 / 解析 Lambert = 1.009，引擎 = 0.931；太阳可见度往返 0.955（远处庭院墙与天窗内侧有 4.5% 不一致，草稿门槛暂设 0.95，待查）。
- B 已实现：`knobs/registry.json`（18 项，3 项可经现有 setter 切换，其余为写死在生产代码里）；`knobs/sweep.mjs`（GPU 时间 + 静态 / 运动画质代价 + 判定，未跑）。阻塞：写死的摊销与 T2 参考模式都需要在生产文件里加 Capture-only 覆盖钩子，超出卡片范围，待用户决定。
- C 已实现：`gate.mjs` + `source-map.json`（smoke / layer / full / plan）、`tools/tests/diagnostics-gate.test.mjs` 3/3；`pg-t3-white-furnace`（白炉迁入 T3）与 `pg-l0-runtime`（冷启动、显存浸泡）用例，均未在 GPU 上跑过。`run-audit.mjs` 的大场景模式（sponza / bistro / warehouse）尚无替代。
- 未跑：全库测试（用户决定不跑）；阈值均为 draft。

## 2026-12-09 · D4 合并卡检查点 2（未闭合、未提交）

- 8 个 T1 位姿整批结果（`.local/diagnostics/pg-seed-gi-lab-20261209-140249/`）：5 个往返通过；`t1-pillars` / `t1-thinwall` / `t1-alcove` 几何 1.0 但太阳可见度 0.83 / 0.94 / 0.89，判 INVALID，待查 T0 与 Cycles 的分歧。
- 结论草稿：Cycles 太阳直射 / 解析 = 1.01（4 个位姿），引擎 0.95–0.97、总亮度 0.86–0.90；S4 主 owner `gi/diffuse`（约 208 万 px），其次 `reflections/specular`；S3 亮斑在 cornell / bluebox（归 `gi/diffuse`），柱根近景无漏光；S2 每位姿仅 1–2 块，证据偏弱。
- 用户决定：允许 Capture-only 覆盖开关；补 sponza / bistro / warehouse 大场景用例后再删 `run-audit.mjs`。

## 2026-12-09 · D4 合并卡部分提交（用户叫停，未闭合）

- 修复 T1 往返缺陷：`roundTrip` 把逐像素标量 T0 真值按 `t0Truth[i * 3]` 读，画面上三分之一错位比较；改为 `t0Truth[i]` 后 8 个 T1 位姿全部 VALID，太阳一致率 1.0（`t1-pillars` / `thinwall` / `alcove` 原 0.83 / 0.94 / 0.89），`minSunAgreement` 回到 0.97。否决：T0 遮挡物集合不一致、0.53° 太阳半影（离线用 Cycles 位置重算 T0 一致率 1.0）。
- S2：blockiness 加「直线台阶串」判据（各自中位数 log2、跨 2 px 锐台阶、≥ 6 px 直线、真值无台阶），离线复算 `t1-specular-floor` 1 → 11 块；尚未在 GPU 整批复跑，证据仍偏弱。种子阈值新增 S2 / S3 / S4（draft）。
- 结论草稿（`.local/diagnostics/pg-seed-gi-lab-20261209-142414/`）：S4 主 owner `gi/diffuse`（约 261 万 px），S3 `gi/diffuse`，S2 `reflections/specular`；引擎太阳直射 / 解析 0.95–0.97，总亮度 / Cycles 0.86–0.90。
- 白炉 T3 PASS：13 球 maxAbsError 0.001（门槛 0.02），检测器加球面深度校验。L0：冷启动 ready 11.7 s、首帧 3 帧；浸泡 VRAM 增长 9.21 MiB（> 8 draft），两位姿 verdict 因跨位姿指标判 INVALID，已改为按位姿作用域判定但未复跑。
- B：Capture-only 覆盖开关（`engine/src/devtools/CaptureOverrides.ts` + 9 个 owner，默认未武装，一次布尔判断）、T2 模块与 sweep v2；T2 校准只跑完 1 个位姿（`slant-e60a60` T2 与生产均 PASS，偏移 p99 1 px）即按用户要求停止，旋钮扫描未跑。
- 用户决定：大场景用例不做、`run-audit.mjs` 保留到 L1/L2（22:42）；停止剩余工作并按已完成部分提交（22:48）。
- 已跑：诊断单元测试 30/30、sun-shadow 探针合同 3/3、`npm --prefix engine run typecheck`、`node --check`。未跑：全库测试（用户决定）、smoke 计时、GPU 复跑。
