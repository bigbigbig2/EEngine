---
id: gi-rework
state: current
verifies:
  files:
    - docs/design/eengine-gi-rework-2026-11.md
    - docs/design/eengine-gi-p2-sdf-2026-11.md
    - engine/tools/asset-core/src/geometry/MeshSdf.cpp
    - engine/src/assets/MeshSdfFormatV1.ts
    - engine/src/assets/web-cook/WebCookMeshSdf.ts
    - engine/src/render/gi/v3/GiSdfLayout.ts
    - engine/src/render/gi/v3/GiSdfWorld.ts
    - engine/tools/web-geometry-cooker/src/WebGeometryCookerAbi.cpp
    - engine/src/render/gi/v3/GiRenderer.ts
    - engine/src/render/gi/v3/GiScreen.ts
    - engine/src/render/program/FrameProgramLowering.ts
    - engine/src/shaders/gi_screen.ts
    - engine/tests/oracle/gi-screen-equivalence-gpu.mjs
    - engine/tests/oracle/fixtures/gi-screen-reference.mjs
    - validation/labs/gi-visual/walk-timing.mjs
---

# GI 改造工作线（P0–P4）

**唯一的执行依据是 [GI 改造方案](../design/eengine-gi-rework-2026-11.md)。** 本页只记进度、和方案的偏离、决策。逐步过程记在[施工日志](gi-rework-log.md)，实测数字只记在[性能基线](../performance/README.md)，测试规则以 [VALIDATION](../VALIDATION.md) 为准。旧的 GI W6、W7、世界端 V4 工作线和 V4 设计已经在 `docs/history/` 冻结，只作背景资料，**不再作为执行依据**，也不再继续其中的步骤（V4 的 B1 / B3 / C 等）。

## 状态（2026-11-24）

- **进度**：P0 ✅ → **P1 ✅（闭合已跑，见下）** → P2：设计已评审，**P2-1a ✅、P2-1b ✅、P2-1c ✅、P2-2 ✅（2026-11-24）**，下一步 P2-3（合成、距离传播、sphere tracing，一次切换并删除旧体素链）；P3、P4 未开始。
- **P2-2 已完成**：所有几何产品都能给出自己的网格 SDF（离线包、Release、Web Worker 三条路径，Web 的 SDF 阶段每个宏任务一个资产、通过 `MeshSdfReady` 送到主线程，Model 内容存储会复制一份）；`GiSdfWorld` 把需要的 brick 按 clipmap 窗口装进 32 MiB 的图集，发布资产记录、稠密查找表、实例记录和按 clipmap brick 的实例网格。真 GPU oracle `gi-sdf-world` 逐 texel 回读图集并逐字节核对各表。Sponza：103 个资产全部常驻（51,291 个 brick，图集 65,536），查找表约 18.7 万项，实例网格约 2.3 万项，窗口移动一次的 CPU 规划合计约 5–15 ms（性能基线 2.2s）。**还没有**：渲染端消费者（P2-3），`GiSdfWorld` 未接进帧流程。
- **P2-1c 已完成**：Web cooker（wasm，ABI 12）用和离线写包器相同的 C++ 产出 SDF 段，作为描述符之后的单独阶段；MASK 用同一个覆盖率求值器（已移到引擎 `material/AlphaCoverage.ts`）切开。Sponza 走 Web cooker：52,154 个 brick、34,940 个 MASK 三角形切成 49,995 个，和离线流水线逐个相同；单线程 wasm 的 SDF 阶段 31.6 s（性能基线 2.2r）。**还没有**：运行时消费者（P2-2）、浏览器里的 pthread 计时、Pine 的 cook 测量（冻结源不在本机）。
- **P2-1a / P2-1b 已完成**：离线 cook 为每个资产生成三级网格 SDF（来自精确叶子 cut，h 按资产最大实例缩放换算），写进包头 272 / 280 指向的 SDF 段，C++ / TS 读包器、发布流程、尺寸统计都已接上；MASK 三角形沿材质自己的 alpha 覆盖率轮廓切开后才参与距离（详见日志）。Sponza 离线流水线：34,940 个 MASK 三角形全部切开，52,154 个 brick，压缩后 2.22 MiB，装配 25 s（性能基线 2.2q）。**还没有**：Web cooker 不产出 SDF、直接导入 glTF 的写包路径 MASK 仍排除、运行时没有消费者。
- **P1 已完成**（详见日志）：
  - U1：屏幕命中读上一帧表面辐射度（`48ea3af3`，`03261efc` 修 oracle，`ab9f4bad` 测量）。
  - P1b：屏幕步进按 HZB 走全屏（`screenDistance` 1.5 → 200 m，步数上限 32 → 64）；`hit_resolve` 移到 `world_resolve` 之前，重投影被拒的命中改成从 probe 原点出发的世界射线；`gi_screen_hit_fallback`（原 `gi_screen_hit_radiance` 的修补逻辑）和射线类别 2 / 3 整段删掉。
  - 检查：模块级检查、5 个 GPU oracle 通过；合成房间静止时屏幕命中 8.7% → 26.4%；Sponza 同机 GI 合计持平（性能基线 2.2l）。
- **和方案不一致的一处（用户 2026-11-23 同意保留）**：重投影只用上一帧相机，不用运动矢量。表面像素的运动种子由 NativeSurface 的 `seed_surface` 写，GI pass 在它之前；运动物体按深度被拒后走世界追踪。
- **P1 闭合**（2026-11-23，RTX 2060 SUPER，U1 之前与 P1 之后同机、同一份 CPU 参考，数字见性能基线 2.2m）：
  - 总亮度 1.16 / 1.07 / 1.18 → 1.03 / 1.08 / 1.06（arcade / atrium / gallery），太阳项 1.48 / 1.40 / 1.33 → 1.26 / 1.46 / 1.18：arcade、gallery 明显更接近参考，atrium 基本不变。
  - 天空项 0.65 / 0.88 / 0.79 → 0.60 / 0.87 / 0.74，三个机位都略降，原因未查。
  - 静态 D CV 0.083 → 0.053（更稳）；同像素闪烁 p95 pan 0.20 → 0.24、dolly 0.072 → 0.082（变差）；静态 GI 2.08 ms 不变。
  - 屏幕命中占 probe 射线 7–8% → 13–45%，但 arcade 的屏幕命中只占 9–15% 的射线能量。
- **P2 设计**：[GI P2 实施设计](../design/eengine-gi-p2-sdf-2026-11.md) 2026-11-24 评审定稿，第 3 节两项决定和第 11 节全部问题已定（见决策记录 2026-11-24 各条）。要点：命中点光照按方案顺序（甲，不单独做 cache，世界命中点重投影读上一帧画面）；clipmap 密集存储、合成不用原子；h = 0.1 m 三级 mip；MASK 按 alpha 判定；Web cooker 同步产出 SDF。
- **工作区**：`.agents/skills/` 两处改动和 `validation/labs/pine-forest/` 不属于本工作线。

## 目标与验收

以方案的「预算目标」为准：1650 Ti、1080p、0.75 + FSR3 下 GI 合计 ≤ 3.5 ms，开 / 关 FPS 比 ≥ 0.85。每一步的验收：

| 步骤 | 验收 |
| --- | --- |
| P0 | GI 着色器能编译，模块级检查通过 |
| P1 | 跑一次 Sponza 闭合，单独看清 P1 带来的变化（性能 + 太阳项 / 天空项） |
| P2 | 世界建造接近 0、Bistro 走动无整份重建卡顿、天空项不比 P1 差、旧体素链删净；太阳项下降不算回归（[P2 实施设计](../design/eengine-gi-p2-sdf-2026-11.md)第 9 节） |
| P3 | 命中点直接光照采样 VSM；辐射度缓存与几何分开 |
| P4 | 屏幕端 pass 从 13 + 1 个降到 6–7 个；W1、R3、W8 侧缓存、V1 / V2 这些补丁逐条检查 |

## 当前设计

只放链接，不在这里重复：[GI 改造方案](../design/eengine-gi-rework-2026-11.md)。

## 施工步骤

| 步骤 | 内容（详见方案） | 状态 |
| --- | --- | --- |
| P0 | 修好工作区：U1 半成品让 GI 着色器编译不过 | ✅ 随 U1 修好（`48ea3af3`） |
| P1a（U1） | 屏幕命中读上一帧 HDR | ✅ 已提交（只用相机重投影，用户同意） |
| P1b | 屏幕步进按 HZB 走全屏距离；被拒或离开屏幕的命中交给世界端，删掉修补逻辑 | ✅ 已提交 |
| P1 闭合 | Sponza 一次加载：性能 + 太阳项 / 天空项 | ✅ 2026-11-23（性能基线 2.2m） |
| P2 | 离线 cook 的稀疏 SDF brick，运行时 min 合并进 clipmap，sphere tracing | P2-1a ✅（离线生成与写包读包）、P2-1b ✅（MASK）、P2-1c ✅（Web cooker）、P2-2 ✅（SDF 上 GPU）；P2-3 未做 |
| P3 | 世界空间哈希网格辐射度缓存；命中点太阳采样 VSM | 未开始 |
| P4 | 8×8 八面体 probe + 重要性采样；合并 pass；清理补丁 | 未开始 |

每步完成：跑模块检查（`npm run check:quick`、`npm run test:node`、本步涉及的 GPU oracle），改本页「状态」，日志追加一条。

## 决策记录

- 2026-11-23：采用 [GI 改造方案](../design/eengine-gi-rework-2026-11.md) 为唯一执行依据；W6、W7、世界端 V4 两页和 V4 设计移到 `docs/history/`。按方案，P2 完成前不再给体素路径做新的返工单元（B1 / B3 / C 都停止）。
- 2026-11-23（U1）：radiance history 取内部分辨率的一半（rgba16float，每个 texel 取 2×2 里最近的像素）；高光不让 NativeSurface 另出一份漫反射，而是读取时按亮度截断（用户选定）。
- 2026-11-23（U1）：重投影深度容差 0.1 m + 3%；射线类别 1–3 为屏幕命中（radiance / fallback / unresolved），4–6 不变，原来误记成屏幕命中的"步数用完取附近表面"单独成类 `worldNearest` = 7。
- 2026-11-23（U1，与方案不一致，**用户同意保留**）：只用上一帧相机重投影，没用运动矢量（GI pass 读不到本帧表面像素的运动种子）。修补逻辑在 P1b 按方案删除。
- 2026-11-23：快速性能测量改用 `walk-timing.mjs --realtime --gi-off`（一次加载约 2 分 20 秒）。实时 FPS 比在 GI 关跑满 60 Hz 时被刷新上限截住，按 GPU 帧时间算的 GI 关 / 开才是真实差距。
- 2026-11-23（P1b）：全屏步进保留 `screenDistance` 字段（lab 的 A/B 实验还在覆盖它），值改成和世界追踪距离相同的 200 m；步数上限取 64（实测 `screen march` p50 多 0.11–0.14 ms）。被拒的命中从 probe 原点开始世界追踪（free 距离 0），不从命中点附近开始，避免重新依赖找对体素的修补逻辑。
- 2026-11-23（P1 闭合）：画质分析新增 lab 诊断 `p1-shots.mjs` / `p1-shots-page.mjs`：每个机位拍最终画面、D、按 probe 统计的射线来源图（屏幕 / 体素世界 / 天空），两版用同一曝光和 D 缩放；不拍 GI 关的画面（GI 关时 NativeSurface 用不遮挡的漫反射 IBL，比 GI 开还亮，不是"无间接光"参考）。`closure.mjs` 的 GI 计时加 305 / 306 / 315。
- 2026-11-23（P1 收尾，用户同意）：截断阈值从"曝光后亮度 4"改为场景亮度 `giRadianceClampLuminance` = `GI_RADIANCE_SUN_CLAMP`（2）× 太阳辐照度亮度 / π，即全日照下白色 Lambertian 表面亮度的 2 倍；capture 先除以 P 再截断，阈值每帧由 CPU 按太阳写进 `frame.reserved.z`，没有太阳时为 0（不截断）。原来的阈值在场景亮度上是 4 / P，相机曝光一变 GI 就跟着变（自动曝光下会随走动漂移）。曝光扫描见性能基线 2.2n。
- 2026-11-23（P2 设计，用户要求按推荐方案记录，待最终确认）：动态物体只处理刚体（实例移动时按新变换重新合成受影响的 clipmap 区域，不在运行时从三角形建）；蒙皮不在 P2 范围（几何产品本身不支持 SkinnedMesh）。SDF 段放进 OEGPACK 7，用头部 `reserved1[2]`（偏移 272、280），要在植被 M1-8 写包之前定下，并在植被实现设计和植被工作线各记一笔（还没改，等用户确认）。
- 2026-11-24（P2 设计第 11 节第 1 条，用户选甲）：严格按方案顺序，P2 只换几何表示，不把"命中点直接光照采样 VSM"提前到 P2；世界命中点的光照只来自上一帧画面，屏幕外没见过的表面暂时没有间接光，到 P3（哈希网格辐射度缓存 + VSM）补上。影响：P2 闭合的画质预期比 P1 倒退，太阳项下降不按生产回归处理。
- 2026-11-24（P2 设计评审，用户审阅后全部同意）：
  - 命中点不单独做 cache：世界命中点用上一帧相机投影回上一帧 radiance history，深度校验（沿用 0.1 m + 3%）通过就读，否则为 0。P3 的哈希网格缓存接上后直接替换，不留要删的中间产物。
  - 第 3 节两项决定确认：只支持刚体（前后包围盒区域重新合成），蒙皮不在 P2；SDF 段用 OEGPACK 7 头部偏移 272 / 280（`sdfSectionOffset` / `sdfSectionBytes`），已同步植被实现设计 §3.1 和植被工作线决策记录。
  - 世界 clipmap 密集存储（5 × 96³ `r32float`，约 18 MB）；合成时每个脏体素一个线程遍历附近实例取 min，一个体素一个写者，不用原子（WebGPU 不能对存储纹理做原子操作）。
  - h = 0.1 m，三级 mip（0.1 / 0.2 / 0.4 m）；无符号距离 r8。
  - MASK：cook 时按 alpha 判定，alpha < 0.5 不贡献距离；离线 cook 把 exact-alpha 交给 C++。植被卡片先按同一规则，植被线 D5（M1-9）定后再回看，P2 不等植被线。
  - Web cooker（同一份 C++ 的 wasm）在 P2 同步产出 SDF，不留"运行时导入没有世界几何"的第二条路径。
  - 实现细节：SDF 常驻按 GI clipmap 窗口决定，不跟几何可见性流式；射线起点沿法线偏移 ε + 1 体素；不均匀缩放按最小轴；空旷处距离传播先用 JFA，不够再换 eikonal。
  - 测量：P1 遗留的天空项、闪烁、屏幕命中能量、截断系数和深度容差都不单独查，P2 闭合时复查；不单独为新截断阈值重跑 P1 闭合，P2 闭合同机、同会话先跑 `cc0186c4` 再跑 P2 作基线。开发期同机对比用 RTX 2060 SUPER，最终验收用 GTX 1650 Ti。
  - `03261efc`、`48ea3af3` 提交说明里的显卡错误不改写历史（文档大量引用提交哈希），以本页为准：实际是 RTX 2060 SUPER。
  - `.local/wt-u1-before` 不再需要：先拆 junction，再删 worktree；其中 U1 之前的原始测量数据（`.local/audit/`）原样移到 `.local/audit/u1-before-d33cc582/`，性能基线 2.2l / 2.2m 的数据路径已改。
- 2026-11-24（P2-1a 实施，与设计原文的出入，已写回设计 §3.2 / §4.1–§4.3）：
  - **h 按实例缩放换算**：每个资产存自己的 h（资产单位）= 0.1 m ÷ 最大放置缩放。原文"h 是资产局部单位下的世界尺寸"在 Sponza 上不成立（节点缩放 0.008，按资产单位取 0.1 时 cook 超过 2 GiB 失败）。离线流水线按网格统计 Catalog 放置的最大缩放，进 domain 列表和装配动作身份（装配 stage 升到 v5，已有装配缓存会重做）；直接导入 glTF 的路径对整个选择取同一个最大值。
  - **SDF 来自精确叶子 cut**，在写包时算，所以离线和 Web 用同一段 C++（Web 端接线留给 P2-1c）。
  - **SDF 段写进现役 OEGPACK 6.0**：7.0 的写包器要等植被 M1-8，字段偏移相同，M1-8 直接沿用；旧包两个字段为 0。
  - **`productId` 不含 SDF**：它是几何产品身份；SDF 段由 `packContentHash` 和逐页 SHA-256 认证。
  - **拆分 P2-1**：MASK 的 alpha 接线（P2-1b）与 Web cooker（P2-1c）单独做；P2-1a 期间 MASK 三角形不贡献距离并在资产记录里标出，不静默当实心。
- 2026-11-24（P2-1b 实施，与设计原文的出入，已写回设计 §4.2）：
  - **方法**：不是"在 brixel 分辨率上逐点判 alpha"，而是先把 MASK 三角形沿覆盖率等值线切开（复用植被 M1-3 的覆盖率求值 `evaluateCoverage` 与 `CardifyDomainV5`），再按普通三角形算距离。理由：两段代码都已有合同测试，覆盖率来自材质自己的外观程序（不止单张贴图的 alpha 通道），而且得到的是精确几何，量化规则不用改。
  - **阈值**：用材质的 `alphaCutoff`（glTF 默认 0.5），不是固定 0.5，和运行时 alpha test 一致。
  - **简化**：轮廓容差为世界空间 h / 4，不设世界面积下限（成片小叶子要保留遮挡）。Cardify 新增 `allowEmpty`，只有 SDF 打开，植被默认行为不变。
  - **身份**：装配动作身份加每个 domain 的覆盖率图 id（stage 升到 v6），domain 列表加第 4 列覆盖率路径。
  - **装配线程**：P2-1a 让 SDF 沿用装配进程的页压缩线程数（离线最多 4），Sponza 装配 SDF 合计 63 s；新增 `--sdf-threads`，离线流水线给可用并行度 ÷ 装配并发，同样输出下降到 23.5 s。线程数不进身份。
- 2026-11-24（P2-1c 实施，设计没写到的三处由我按推荐方案定，用户要求文档没有的直接做、不再拆步；已写回设计 §4.1）：
  - **SDF 是单独阶段**：wasm 句柄保留每个资产的精确叶子 cut，描述符和激活页照常先发布，SDF 由调用方之后触发（`buildMeshSdf`）。理由：单线程 wasm 下 Sponza 的 SDF 要 31.6 s，是几何 8 s 的 4 倍，放进描述符阶段会拖住首帧。代价是叶子 cut 在句柄里多留一段时间（SDF 跑完即释放）。
  - **最大实例缩放作为 SDF 阶段的参数**，由 TS 从 GLB 场景实例按资产算出，不放进 canonical 输入。这样不改 canonical 布局，空间分片、多窗口也天然一致（按修订对象的 `sceneAssetIndices` 找图元）。
  - **MASK 不拆步，在 P2-1c 里一起做**：覆盖率求值器移进引擎（离线工具改为复用，`offline-mask-coverage-v1` 动作身份因求值器源码列表多一项而变化，第一次会重算），Clipper2 / earcut / Cardify 编进 wasm（portable 443 → 583 KB，pthread 462 → 609 KB）。
  - **ABI 12**：新增 `eengine_web_geometry_cook_set_sdf_coverage`、`eengine_web_geometry_cook_build_sdf` 和段 14 / 15 / 16（SDF 段、SDF 页、证据 JSON）；canonical / recipe 的版本字随之变为 12，两个 Web producer version 改为 `abi12`，已有运行时产品身份随之变化。
  - **Clipper2 与 libc++**：固定哈希的 Clipper2 头文件缺 `#include <iterator>`，libc++（llvm-mingw、Emscripten）下编译不过；不改 vendor，所有编译它的地方统一强制包含（`native-compiler.mjs` 的 `CLIPPER2_COMPAT_FLAGS`、CMake 的 `-include iterator`）。
- 2026-11-24（P2-2 实施，设计没写到的几处按推荐方案定，已写回设计 §5.1）：
  - **Web SDF 怎么到主线程**：Worker 在烘焙结束后跑 SDF 阶段，新事件 `MeshSdfReady` 每个修订恰好一次（被替换的修订、没有该阶段或失败时 section 为 null，会话不失败）；不计输出信用（每个产品一次，Sponza 约 25 MiB 解码态）。Model 内容存储（`ReusableGeometryProducts`）在 `onSettled` 之前等所有 SDF 复制完，再释放生产者，所以 Worker 被释放时 SDF 已在主线程。
  - **Web 阶段不挡页请求**：wasm 新增 `sdf_begin` / `sdf_step`（输出与一次性调用逐字节相同），运行时烘焙器默认每个宏任务一个资产（`meshSdfAssetsPerStep`）。
  - **常驻粒度是整个 (资产, mip)**：容量不够时整个 mip 缺失、不留半个，合成退到粗 mip；准入顺序粗 mip 优先再按距离，所以近处的粗 mip 会挤掉远处的细 mip。
  - **查找表用稠密网格**（每个 mip 一张，u32），总量设上限，超出的 mip 整个不发布并计数；Sponza 只用到约 18.7 万项（0.7 MiB）。
  - **实例网格在 CPU 建**：按 clipmap 环形行存 CSR，窗口移动或实例变化时整份重建（Sponza 4–10 ms），与常驻无关。实例来自 GpuScene 的 CPU 实例记录。
  - **距离缩放用最小奇异值**，不是最小列长（剪切时列长不保守）。
  - **可见性时序**：一个 mip 的 brick 全部上传后才进表；被驱逐的 mip 在槽被复用的同一帧离开表；规划基于的图集状态在应用前变了就丢弃重来。
- 2026-11-24（P2-3 实施，设计没写到的几处按推荐方案定）：
  - **实例网格不用 clearance，改为盒体外扩一个 brick**：合成时资产网格盒外的点用 `sqrt(|p−q|² + d(q)²)`（q 为盒上最近点），盒外一个 brick 以内都由实例本身给出距离，其余取 `8v + 到 brick 面的距离` 作为上界。
  - **步长**：sphere tracing 每步走 `d − 0.5v`，`< 0.5v` 判命中，`> 8v` 升到粗一层；采样点任一角所在 brick 不在窗口按出界处理，key 不符（待合成）退到粗层并记 fallback。
  - **世界命中读上一帧画面**（按设计 §5.4 已定），读不到时为 0（新类 `worldUnlit`），等 P3 缓存接上后替换。试过两种回退，都放弃了：用砖缓存沿射线的入射辐射度，读到的是表面背后的光（树冠会透出天空）；用砖缓存的辐照度当白色漫反射，距离场没有反照率，深色遮挡物会被打亮（反照率 0.3 的屏幕外树冠漏光 0.67，参考值 0.35）。命中点先沿场梯度移到表面上再做深度校验。equivalence oracle 的覆盖率门槛改为“世界端射线合计 ≥ 0.1、其中重投影命中 ≥ 0.02”。
  - **非均匀缩放的实例**（过程化场景里拉伸单位盒做地板、墙）：资产 SDF × 最小奇异值在长轴方向严重低估（地板旁 3 m 处读成 5 cm，射线大量误命中）。合成时距离取 max(原下界, 到实例几何包围盒的世界距离)：实例记录扩到 96 B，带上 GpuScene 的物体空间 bounds；列正交（旋转 × 轴缩放）时到盒的距离按轴精确换算，否则仍乘最小奇异值。两项都是下界，新 oracle 段（gi-v3-world 的各向异性摆放）验证无高估、空旷处至少读到一半距离。试过的梯度支撑平面法在实体内部会高估（最近的局部面不是最近的世界面），已放弃。
  - **删除原生 GI 材质投影**：`GpuNativeMaterialScene` 不再为 GI 维护材质目录和事务，`GiRenderer` 不再做 admit / streaming / feedback；世界光照只剩一个缓存解析 pass（scope 228），合成是 scope 309。
  - **过程化模型（BoxGeometry 等）也给 SDF**：同一份内容服务所有摆放，所以按缩放 1（资产局部 0.1 m）构建，合成时按实例缩放换算距离；MASK 在这条路径仍排除（没有覆盖率解码器）。Model 内容存储在修订发布之前就挂好 SDF 句柄（之前先发布再挂，消费者看不到）。

## 待验证问题

- P2-2：`GiSdfWorld` 的帧接线（何时 prepare、和 `GiWorld` 的源代次怎样配合）留到 P2-3 一起做；那时用 Bistro 看图集容量和上传预算是否够（Sponza 51,291 个 brick 全部装得下）。
- P2-2：Web SDF 在主线程按解码态常驻（Sponza 约 25 MiB），还没有单独的预算；大场景走 Web 导入时可能需要按窗口只保留部分页。
- P2-1c：pthread wasm 的 SDF 计时和与 portable 的逐字节一致只能在浏览器里测（Node 不加载 `ENVIRONMENT=worker` 的 pthread 产物），P2-2 接上运行时后补；Pine 的 Web / 离线 cook 时间与段大小待冻结源可用时测。
- P2-1c：Web 端覆盖率图像经 canvas 解码，alpha 精确，但 alpha 为 0 处的 RGB 不可观测；只有 alpha 程序依赖 RGB 的材质会和离线（sharp）不同。
- 方案 P3 写的"命中点直接光照改采样 VSM"对世界体素已经成立：`direct` 已经读 VSM 粗页（见方案「勘误」）。P3 这一条到底改什么（粗页精度，还是只针对新的辐射度缓存），到 P3 时请用户确认。
- 留到 P2 闭合复查（2026-11-24 决定不单独查）：P1 后天空项三个机位都略降（−0.01 到 −0.05）、pan 同像素闪烁 p95 升了 18%；屏幕命中的射线能量明显低于体素世界的射线（arcade：45% 的射线只占 9–15% 的能量）；截断系数 2 只在 Sponza 上看过（没有太阳时不截断，局部光和自发光的亮斑在有太阳时可能被截掉）；深度容差（0.1 m + 3%）还没在真实场景标定。
