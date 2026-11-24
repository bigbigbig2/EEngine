---
id: gi-rework-log
state: current
verifies:
  files:
    - docs/workstreams/gi-rework.md
---

# GI 改造施工日志

只追加，每步不超过 10 行。状态和决策在[工作线主页](gi-rework.md)，实测数字在[性能基线](../performance/README.md)。U1 之前的记录在 `docs/history/workstreams/`（W6、W7、世界端 V4）。

## 2026-11-23 P0 + P1a（U1）：屏幕命中改读上一帧表面辐射度

- 提交：`03261efc`（`gi-toggle` / `gi-screen-motion` / `gi-light-change` 的就绪判定从已改名的 `lookup.unknown` 改成 `lookup.pending`），`48ea3af3`（U1 本身，同时修好 P0 的编译错误）。
- 实现：新 pass `GI/radiance capture`（scope 315），在 NativeSurface 之后，读 `NativeSurface/HDR`（SSSR 前的不透明辐射度）、深度和本帧曝光 P，写 `GiScreen` 持有的半分辨率 history：rgb = Rec709 辐射度 / P，曝光后亮度截断到 4；a = 线性视深。`hit_resolve` 用上一帧相机重投影，深度校验（0.1 m + 3%）通过就读 history，否则走 `gi_screen_hit_fallback`（原体素路径）。`resetHistory`、提交失败、Native 调试视图都让下一帧没有 history。
- 测试：屏幕参考 fixture 重新冻结为 `U1`；`gi-screen-equivalence` 要求静止相机下屏幕命中读上一帧 ≥ 80%；GI 成本证据的每帧 dispatch 改为 18（4 + 13 + 1）。
- 检查：check:quick 通过；4 个 WGSL 模块 naga 校验通过；test:node 1104 通过、118 已知、0 新增；GPU oracle（RTX 2060 SUPER）`gi-v3-screen-shaders`、`gi-screen-equivalence`（117.5 万条射线 0 条不同，屏幕命中 99.8% 读上一帧）、`gi-toggle`、`gi-screen-motion`、`gi-light-change` 通过。
- 没跑：完整 Sponza 的 `gi-v3-screen`、`gi-sun-bounce`、`gi-arcade`；画质（太阳项 / 天空项）。

## 2026-11-23 U1 同机前后对比（性能）

- `walk-timing.mjs` 加 `--gi-off`（GI 关时同一路径的 GPU 帧时间），summary 保存全部 scope（`ab9f4bad`）。
- U1 前（`d33cc582`，临时 worktree `.local/wt-u1-before`）和 U1 后用同一份脚本各跑一次，每次约 2 分 20 秒：`hit_resolve` 变快约 0.07 ms，capture 约 0.05 ms，GI 合计持平。数字见性能基线 2.2l。

## 2026-11-23 文档整理

- 用户定稿 [GI 改造方案](../design/eengine-gi-rework-2026-11.md)，作为唯一执行依据；本工作线两页新建。
- W6、W7、世界端 V4 的工作线和日志移到 `docs/history/workstreams/`，V4 设计移到 `docs/history/design/`，标 `state: history`；移动后的文档里的相对链接按新位置改写。U1 的两条日志从 V4 日志移到本页。
- 引用这些文档的地方（文档入口、Shading domain、架构审查、性能基线、Sponza 示例 README、lab 脚本和 `gi_screen.ts` 的注释）改指新位置。Shading domain 的 GI 一节按当前源码更正（pass 数、dispatch 数、射线类别、已删除的 `GiWorldDemand` / `GiBrickPool`）。

## 2026-11-23 P1b：屏幕步进走全屏，被拒命中改走世界，删掉修补逻辑

- 实现：`GI_SCREEN_POLICIES` 的 `screenDistance` 1.5 → 200 m（= 世界追踪距离），`gi_screen_trace` 步数上限 32 → `GI_SCREEN_MARCH_STEPS` 64；`GI_SCREEN_STAGES` 里 `hit_resolve` 移到 `world_resolve` 之前，重投影被拒的命中写成从 probe 原点出发的 pending miss，由 `world_resolve` 追；`gi_screen_hit_fallback` 和射线类别 2 / 3 删除。
- 运动矢量没做：表面像素的运动种子由 NativeSurface 的 `seed_surface` 写，在 GI pass 之后；GI 之前的 `NativeExecutionTiles` 只写天空和空像素。待用户定。
- 测试：屏幕参考 fixture 重新冻结为 `P1`（WGSL 和阶段顺序）；`gi-screen-equivalence` 的覆盖下限改为"读上一帧的屏幕命中 ≥ 5%"；`sky-trace-audit.mjs` 类别表去掉 2 / 3。
- 检查：check:quick 通过；4 个 WGSL 模块 naga 校验通过；test:node 1105 通过、117 已知、0 新增；GPU oracle（RTX 2060 SUPER）`gi-v3-screen-shaders`、`gi-screen-equivalence`（117.5 万条射线 0 条不同；屏幕命中 26.4%，U1 时 8.7%）、`gi-toggle`、`gi-screen-motion`（平移 / 推拉 history 重置 0.0076 / 0.0035，闪烁均值 0.035 / 0.006，与 U1 相当）、`gi-light-change`（21 帧恢复，目标 30；第 30 帧残差 0.100，U1 时 0.064）通过。
- Sponza 同机测量（`walk-timing.mjs --realtime --gi-off`）：`screen march` p50 多 0.11–0.14 ms，`world resolve` 少 0.11 ms，GI 合计少 0.04–0.08 ms，GI 关 / 开 0.63 / 0.62 不变。数字见性能基线 2.2l。
- 没跑：画质（太阳项 / 天空项）、完整 Sponza 的 `gi-v3-screen`、`gi-sun-bounce`、`gi-arcade`。

## 2026-11-23 P1 闭合

- 用户同意 P1 保留"只用相机重投影"。闭合在 RTX 2060 SUPER 上跑两次 `closure.mjs`：U1 之前（`d33cc582`，临时 worktree，同一份脚本）约 414 s，P1 之后（`84ae78f1`）约 404 s；CPU 参考只要 8.6 s（之前以为这一步慢，是我估错了），两次参考逐行相同。
- 画质：总亮度 1.16 / 1.07 / 1.18 → 1.03 / 1.08 / 1.06，太阳项 1.48 / 1.40 / 1.33 → 1.26 / 1.46 / 1.18，天空项 0.65 / 0.88 / 0.79 → 0.60 / 0.87 / 0.74。稳定性：静态 D CV 0.083 → 0.053，同像素闪烁 p95 pan 0.20 → 0.24、dolly 0.072 → 0.082。静态 GI 2.08 ms 不变。
- 新增 lab 诊断 `p1-shots.mjs` + `p1-shots-page.mjs`（最终画面、D、按 probe 的射线来源图）；`closure.mjs` 的 GI 计时补上 305 / 306 / 315。屏幕命中占射线 7–8% → 13–45%。
- 发现：屏幕命中射线的能量远低于体素世界射线；`GI_RADIANCE_CLAMP` 的阈值随曝光变化。两条都记在待验证问题，没改代码。数字见性能基线 2.2m。

## 2026-11-23 P1 收尾：截断阈值改为场景亮度

- 实现：`gi_screen.ts` 的 `GI_RADIANCE_CLAMP`（曝光后亮度 4）换成 `GI_RADIANCE_SUN_CLAMP` = 2 和 `giRadianceClampLuminance(sunIrradiance)` = 2 × 亮度 / π（Sponza 2.01）；`GiScreen` 每帧写进 `frame.reserved.z`，`GiRenderer` 传入光照捕获的太阳辐照度；capture shader 先除以 P，再按这个阈值截断，没有太阳时不截断。
- 测试：新增合同测试 `gi-radiance-capture`（阈值与太阳成正比、没有太阳为 0、capture 先除 P 再截断）；`p1-shots.mjs` 加 `--exposure-sweep`。
- 检查：check:quick 通过；capture 与屏幕模块 naga 校验通过；新合同测试 2 条通过；GPU oracle `gi-v3-screen-shaders`、`gi-screen-equivalence`（与 `P1` 参考逐射线一致）通过。
- 曝光扫描（4 / 16 / 64）：D 的相对极差 arcade / atrium 从 4.7% / 4.8%（单调变暗）降到 1.3% / 0.4%（不单调）；U1 之前是 3.3% / 0.6%。数字见性能基线 2.2n。
- 没跑：闭合（画质会因阈值从 0.8 变为 2.0 而变化，留到下一次闭合一起看）。

## 2026-11-23 P2 设计草案

- 读了 FidelityFX SDK 1.1.4（`c6efa6bf`，MIT）里 Brixelizer / Brixelizer GI 的文档和源码，放在 `.local/ref/FidelityFX-SDK`（稀疏 checkout，只取这两个组件）。要点：8³ brick、r8 无符号距离、静态 / 动态级联分开、按区域失效重建、追踪从细到粗逐级联 sphere tracing；建造在运行时从三角形做（P2 不照搬这一点）；GI 的 radiance cache 只由上一帧画面填充。
- 新增 [GI P2 实施设计](../design/eengine-gi-p2-sdf-2026-11.md)（草案）：原理、两项决定、cook 流程和 SDF 段、运行时资源 / 合成 / 追踪、删除清单、WebGPU 约束、验收、施工步骤、五个待定问题。
- 新增估算工具 `validation/labs/gi-visual/p2-sdf-sizing.mjs`。Sponza：h = 0.1 / 0.2 / 0.4 m 共约 1.6 万个 brick，压缩后约 1.2 MiB，单线程 JS 距离计算约 30 s。数字见性能基线 2.2o。
- 发现：P2 删掉体素链后命中点没有光照来源，方案把命中点光照（VSM）排在 P3，记为设计第 11 节第 1 条，待用户定。

## 2026-11-24 P2 设计评审

- 用户评审 P2 设计并全部同意，设计改为定稿：第 3 节两项决定确认，第 11 节改成评审结论表。逐条决定见工作线决策记录 2026-11-24。
- 设计改动：第 5.2 节合成不用 `atomicMin`（WebGPU 不能对存储纹理做原子），改为每个脏体素一个线程遍历附近实例；第 5.4 节命中点重投影读上一帧 radiance history，不单独做 cache；SDF 常驻按 clipmap 窗口、射线起点偏移、JFA 优先写进第 4.3、5.2、5.3 节；第 9 节补画质口径和基线跑法。
- 同步植被：实现设计 §3.1 写入偏移 272 / 280 的 `sdfSectionOffset` / `sdfSectionBytes`，植被工作线决策记录加一条。
- 没改代码。下一步 P2-1（C++ 网格 SDF 生成、SDF 段写包读包）。

## 2026-11-24 P2-1a：离线网格 SDF 生成与 SDF 段写包读包

- 实现：`MeshSdf.cpp` 从精确叶子 cut 取三角形（BLEND 不计；MASK 暂不计并置标志），三级 mip、8³ brick、r8 floor 量化、丢掉全 255 的 brick，按 brick 并行、输出与线程数无关；h = 0.1 m ÷ 资产最大实例缩放。`WritePack` 把段放在 block 目录之后、页追加在几何块之后；`ValidateOegPackV4File` 与 TS `openOegPackV6` 校验段并覆盖到文件末尾；`readMeshSdfPage` 给运行时。头部 272 / 280 在 V4 / V5 结构里改名。
- 接线：domain 列表加第 3 列最大实例缩放（`compile-offline-geometry.mjs`、`offline-assembled-geometry.mjs`，装配身份 stage v5）；发布记录 `meshSdf` + blob 类别 `mesh-sdf`（编译、校验、组合、加载器身份核对、几何检查器、worker 成员集合）；尺寸统计把段算进目录、页算进几何。
- 测试：新增 `mesh-sdf-format`（C++ oracle 对每个 brick 的每个样本用独立暴力距离对照，含缩放 0.5 的资产；C++ / TS 字节一致与同样的损坏拒绝；真实 cook → 两边校验 → 读全部页）。改 `oegpack-v5` 重打包用例带上 SDF 页，两个手写 domain 列表和一处装配身份调用改成新格式。
- 检查：check:quick 通过；test:node 1110 通过、118 已知、0 新增（已知的 `env:native-cooker-temp` 在两次全量之间 4 / 5 条波动，与本步无关；中途两轮发现 7 个直接消费者未接上，已全部接上）；`build:native-cooker` 无新警告。
- Sponza（性能基线 2.2p）：51,291 个 brick，压缩后 2.14 MiB，SDF 16.6 s / 烘焙 24.2 s，103 个包全量校验通过。
- 没做：MASK alpha（P2-1b）、Web cooker（P2-1c，wasm 产物本来就在已知失败 `stale:web-cooker-abi` 里）、Pine 与 Bistro 的 cook 测量、运行时消费（P2-2）。现有 `examples` 的已发布 Sponza / Bistro 资产没有重新烘焙，仍是不带 SDF 段的旧包（读包器照常接受）。

## 2026-11-24 P2-1b：MASK 三角形按 alpha 覆盖率切开后参与网格 SDF

- 实现：`ExtractMeshSdfLeafTrianglesV1` 把 MASK 叶子三角形连同两套 UV（半精度解码）放进 `soup.mask`；新增 `MeshSdfMask.cpp` 的 `ResolveMeshSdfMaskV1` 用 `CardifyDomainV5` 沿覆盖率轮廓切开（容差 h / 4、不设世界面积下限、`allowEmpty`），覆盖部分追加进 soup，资产标志 `maskExcluded` → `maskCoverage`。JS 新增 `offline-mask-coverage.mjs`：每个 MASK 材质用自己的外观程序求覆盖率图（CAS 动作 `offline-mask-coverage-v1`），`offline-image-canonical.mjs` 拆出 `decodeOfflineImageBase`（同一个解码动作）。domain 列表加覆盖率列，装配身份加覆盖率 id（stage v6），两条装配路径（编译、从检查点恢复）一致。
- 发现并修：离线装配进程的 `--threads` 是页压缩并发（最多 4），P2-1a 的 SDF 跟着只用 4 线程。加 `--sdf-threads`，Sponza 装配 SDF 合计 63.4 s → 23.5 s，输出不变。
- 测试：新增 `MeshSdfMaskTest.cpp` oracle（半覆盖方片：面积、边界、标志、与解析半方片的 SDF 逐样本差 ≤ 1 级、线程数无关、缺 UV 集保持排除、全透明切成空、全覆盖面积不变）；`mesh-sdf-format` 加原生 domain-list 端到端（无 / 半 / 全 / 空四种覆盖率，两边校验包）。`vegetation-cardify` 三条照常通过。两个手写 domain 列表和一处装配身份调用按新格式改。
- 检查：check:quick 通过；test:node 1112 通过、118 已知、0 新增（`env:native-cooker-temp` 已知条目仍在 4 / 5 条间波动）；原生烘焙器构建无新警告。
- Sponza 离线流水线（性能基线 2.2q）：34,940 个 MASK 三角形全部切开（49,995 个覆盖三角形），0 排除，52,154 个 brick，压缩后 2.22 MiB，冷启动几何流水线 40 s。
- 没做：直接导入 glTF 的写包路径没有材质信息，MASK 仍排除；植被卡片未单独验证（随植被 D5）；Web cooker（P2-1c，需要把 Clipper2 / earcut / Cardify 编进 wasm）。

## 2026-11-24 P2-1c：Web cooker 产出网格 SDF（ABI 12）

- 实现：`WebGeometryCookerAbi.cpp` 在装配前保留每个资产的精确叶子 cut；新导出 `set_sdf_coverage` / `build_sdf` 走和 `OegPackWriter.cpp` 相同的 SDF 函数，页目录写成 codec 0 的原样块。CMake 加 `MeshSdf.cpp`、`MeshSdfMask.cpp`、`Cardify.cpp` 与 Clipper2；`Cardify` 新增内存版 `DecodeCoverageImageV5`（文件版改为调用它）。TS：句柄 / 修订对象的 `buildMeshSdf`（校验段并逐页核 SHA-256），新模块 `WebCookMeshSdf.ts`（场景实例最大缩放、MASK 覆盖率、浏览器图像解码），`WebGeometryRuntimeCooker.buildMeshSdf`；覆盖率求值器移到 `material/AlphaCoverage.ts`，`coverage-descriptor.mjs` 改为转出，`WebCookSceneSource` 拆出 `webCookMaterialSnapshotV1` 供材质用量和覆盖率共用。
- 产物：`publish-web-geometry-cooker.mjs` 的源码回执加 `src/vegetation`、Clipper2、earcut、`ParallelFor.h`，两种 wasm 用 Emscripten 6.0.9 重建（portable 583,175 B，pthread 608,774 B）。远程遗留的 `web-cook-wasm-artifact` 源码回执过期随之消失。
- 测试：原生 ABI oracle 加 SDF 阶段（单次 cook 与 plan 句柄、1 / 4 线程逐字节相同；对立方体逐样本与解析距离差 ≤ 1 级；缩放 2 时 h 减半、brick 增多；错误输入不消耗叶子 cut、二次调用拒绝）。新增 `web-cook-mesh-sdf.test.mjs`（实际 wasm：立方体解析距离；MASK 无覆盖率排除、半覆盖与解析半矩形对照、全 / 空覆盖；覆盖率来自材质外观程序，含 uv1 与 baseColorFactor alpha；场景实例取最大缩放）。ABI 测试的版本字、producer version 与两个金样随 ABI 12 更新。
- 检查：引擎类型检查通过；`web-cook-mesh-sdf` 4 条、`web-cook-wasm-artifact` 8 条、`web-geometry-cooker-abi` 4 条通过；原生 ABI oracle 通过（llvm-mingw clang 23）。
- Sponza（性能基线 2.2r）：Web cooker 103 个资产、52,154 个 brick，34,940 个 MASK 三角形切成 49,995 个，和离线流水线（2.2q）逐个相同；几何 8.0 s，单线程 wasm SDF 31.6 s，解码态 25.5 MiB。
- 环境（同日）：本机 MinGW g++ 8.1 不支持 `-std=c++20`，原生测试改用 llvm-mingw（`D:\Devtool\llvm-mingw`，`CXX` 指向它），原生工具按 `stage-native-tools.mjs` 从仓库外运行（仓库目录带低完整性标签）；原生相关测试 39 个文件从约 65 条失败降到 19 条，剩下的是仓库内启动的 oracle 写不了文件、中文路径、两条引用已删模块的过时测试和一条超时，与本步无关。
- 没做：运行时消费（P2-2）；浏览器内 pthread 计时；Pine 测量（冻结源 `D:/data/opensourceModel/forest/...` 不在本机）。

## 2026-11-24 P2-2：网格 SDF 上 GPU（图集、查找表、实例网格）

- 数据来源：`GeometryMeshSdfSourceV1`（包、Release blob、内存页三种）；修订源 `openMeshSdf()` 经 snapshot、`ReusableGeometryProducts`、`VirtualGeometryResidency` 传到 GI。Web：wasm `sdf_begin` / `sdf_step`（ABI 12 内新增导出），协调器在烘焙结束后逐修订跑阶段并发 `MeshSdfReady`（Worker 转移段和页、传输层放行、提供者核对并给出源），内容存储在释放生产者前复制 SDF。
- GI：`GiSdfLayout.ts`（层→mip、常驻需求与准入、槽分配、资产记录与稠密查找表、实例记录、CSR 实例网格、上传打包、场景实例映射，全部纯函数）；`GiSdfWorld.ts`（图集 3D `r8unorm`、5 张存储缓冲，后台 `prepare` + 帧 `encode`，按帧上限上传，mip 完整才发布）。`giSdfWorldProduct()` 把驻留产品转成输入。
- 测试：原生 ABI oracle 加逐步阶段与一次性阶段逐字节相同；合同测试 `gi-sdf-layout`（8 条，基于真实 wasm 段）、单元测试 `web-cook-mesh-sdf-transport`（6 条，内容存储一条在 Node 跳过、改由浏览器 oracle 覆盖）；GPU oracle `gi-sdf-world`（RTX 2060 SUPER）通过：64 brick/帧分 11 帧传完 654 个 brick，部分上传时只发布完整的 mip，图集逐 texel、各表逐字节与 CPU 一致，移窗驱逐 4 个 mip 后槽复用仍一致，32 槽小图集缺 5 个 mip，内容存储复制，退役后统计归零。
- Sponza（性能基线 2.2s）：103 个资产、103 个实例全部常驻（51,291 个 brick），无缺失；沿中殿 9 个相机位置，查找表 17.7–18.8 万项，实例网格 1.4–2.3 万项，每次 CPU 规划（需求 + 准入 + 表 + 网格）约 5–15 ms。
- 没做：P2-3（合成、JFA、sphere tracing、切换并删除体素链）；`GiSdfWorld` 接进帧流程；Bistro 容量测量。
