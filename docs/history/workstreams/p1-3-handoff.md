---
id: p1-3-handoff
state: history
---

# P1-3 接力交接（master，WIP 提交）

> 历史证据，不再作为植被施工清单。普通几何迁移的闭合仍以当前源码和实测为准。

> 临时文件；最终验收提交时删除。用户决定（2026-11-25）：不用分支，直接在 master 上分多个 WIP 提交完成；中间提交可能 CPU / 着色器不一致。原分支 veg-p1-3-v7-runtime 已快进合入 master 并删除。

## 已完成（WIP 提交）

- 0cc8b287 着色器：`virtual_geometry_product.ts` meshlet 头改 V5 56 B（新增 `position_origin`）；`geometry_source_decode.ts` 的 `frame_vertex_*` 改用 `geometry_source_decode_v5.ts`，`geometry_v5_word` 经 `source_bank` 读页槽，格式记录按 V5 16 B 原始字节解；删除 V4 顶点解码与 `frame_vertex_u8/u16/u32`；`world_ray_geometry.ts` 顶点块越界检查改用 V5 公式（含宽位置高位流）。
- c532a51a CPU：OegPackProductAsset/Provider/Descriptor/Analysis/CookedAssetProtocol/cooked-asset-worker 换 OegPackV7；`OegPackV7Page` 补 V6 页目录字段（decodedContentHash128、compressed*、codec）；Descriptor 的 asset/format 列直接取 V7 元数据原始字节（布局与 V4 相同）。
- ccacfc43 MeshSdfSource 只收 V7；ResidentAttributes / ResidentClusterPage / GeometryProductV1 的 meshlet 头与顶点格式迁 V5（cone 计算经 `decodeMeshletPositionsV5`）。
- 74641f5a 原生 cooker `packFormat` 默认 7；`compile-offline-geometry.mjs` 默认 7 并始终显式传 `--pack-format`。

## 决策（待写入 vegetation.md 决策记录）

1. `frameGeometrySourceWgsl(product=true, directProduct=false)` 现显式抛错：`EEngineMeshletRasterWork` 在 engine/src 无定义，该路径无生产调用者；V5 位置需要 meshlet 头 origin，工作记录不携带。单测 `dense multi-meshlet…` 已在已知失败清单（按 file+test 匹配，原因文本变化不算新增）。
2. 只依赖页大小 / 层级 / 组头 / asset 步长的约 18 个 GeometryAbiV4 消费方不迁：V5 与 V4 这些字节相同（OegPackV7 自身复用 `decodeGroupHeaderV4`/`decodeHierarchyNodeV4`）。改名属 P1-5 删除 V4 时一并处理。
3. `geometryAssemblyDescriptor` 默认仍为 6：`offline-assembled-geometry.mjs`（resume-publication 路径）不传 packFormat、按 V6 单 blob 域读；改默认会静默改变其语义。

## 已决（原停止点）

`engine/tests/oracle/geometry-differential-corpus.test.mjs` 第 263–278 行：最细 cut 三角形按 f32 位置与源三角形**精确**多重集比对。V5 位置量化（步长 0.125 mm ÷ 最大缩放），迁 V7 后位置不再与源逐位一致；迁移需把源也按同一步长量化后比对，或改为容差比对——属于改变/放宽断言，按授权停下。**已采用 (a)**（用户授权推荐方案，2026-11-25）：源侧按 cooker 同一规则（f32 输入、p·2^-k 就近偶数舍入、再乘 2^k）量化后仍精确多重集比对，断言强度不变。corpus 测试改为 Web `cookWebGeometryV5PackV1`（步长 -13，与原生自动选择一致）+ 原生 `--pack-format 7`，经 `openOegPackV7`/`decodeMeshletHeaderV5`/`decodeMeshletPositionsV5` 解码；Native/Web 等价、不变量两项通过，Nyx harness 一项仍为已知失败（上游 checkout 缺 MiniEngine/Model/MeshletBuilder.cpp）。待写入 vegetation.md 决策记录。

## 剩余

- `offline-assembled-geometry.mjs` resume 路径迁 V7（域按 V4+V5 两个 blob，传 packFormat 7）。
- （已核实无需改）`cook-range-gltf-scene.mjs` 第 71 行以 `...options` 展开传入 `compileOfflineGeometry`，`--pack-format` 已生效；未给时由 compile 默认 7。
- `oegpack_v4_decode.ts` 只被 `validation/cases/oegpack-v4-component` 使用，P1-5 删。
- V6 测试辅助迁 V7：compare-offline-semantics、offline-verifier-oracle、geometry-transport-gpu*（含 tests/helpers/generate-geometry-transport-gpu.mjs）、geometry-differential-corpus。
- 原生 cooker 按最终源码重建；WASM 是否过期检查（source.json 仍列 GeometryLayoutV4.generated.h）。
- 全部验收：check:quick、build:test、test-node（逐条核对新增 0）、test:distribution、GPU oracle（gi-sdf-world、geometry-source-decode-v5、geometry-transport-gpu）。着色器 WGSL 尚未在真实 GPU 上编译验证。

## 当前状态

- check:quick：PASS（74641f5a 前一状态）。
- tsc --noEmit：通过。
- build:test + test-node：在 74641f5a 上运行中，结果未核对。
- GPU oracle：未跑（运行时整体切换前预期不能通过）。

## 下一步具体位置

1. 核对 test-node 新增失败（`node tools/test-node.mjs`，对照 `tools/test-node-known-failures.json`）。
2. `engine/tools/cook-range-gltf-scene.mjs` 第 182–184 行 → 传入 compile 调用。
3. `engine/tools/offline-assembled-geometry.mjs` 第 112 行 `geometryAssemblyDescriptor(...)`。
4. `engine/tests/oracle/geometry-transport-gpu.mjs` 与 helpers 的 `openOegPackV6` → V7。
## 本轮新增（fecdfd6f 之后）

- 原生 cooker 已按 74641f5a 源码重建（旧二进制 16:51 早于源码 17:48，是离线发布测试失败的根因之一）。
- `lodOutputsByName`（offline-geometry-checkpoint.mjs）：CAS 按文件名排序输出，`domain-v5.oelod` 排在 `domain.oelod` 前；compile / checkpoint / resume 全部改按名取 V4、V5，不再按位置。
- `offline-assembled-geometry.mjs` resume 迁 V7：读 `geometry-cook.json` 的 `packFormat`（缺省 6 = 旧报告，保持身份），传 lodFormat/lodFiles 与 V4+V5 两个 blob；`compile-offline-geometry.mjs` 报告写入 `packFormat`。
- 发布 / 校验工具换 `openOegPackV7`：compile-asset-release、repack-asset-release、release-startup-index、asset-release-accounting、offline-geometry-verifier、offline-geometry-inspector。
- `OegPackV7AssetRecord` 补 assetId / boundsSphere / boundsMin / boundsMax（字节布局与 V6 相同）。
- `GeometryProductV1` 资产 flags 校验改为 V5 已知掩码（quantized=16 合法）。

## 当前测试状态（本轮）

- offline-publication-resume / placement-stream / publication-concurrency + differential-corpus：pass 14，fail 3。
  - （a403ee8f 已修，3 个测试文件 11/11 通过）原 2 项：`engine/tools/asset-size-geometry.mjs` 第 76–86 行 `inspectGeometryPack` 只认 OEGPACK 6 头（u32(8)!==6）、V4 layout json 与 V4 meshlet/顶点计数 → **下一步**：按 V7 头（352 B、尾部字段 decodeOegPackHeaderTailV7）与 V5 meshlet 56 B / geometryMeshletVertexBytesV5 重写计数，不改断言。
  - 1 项：Nyx harness，已知失败（env:upstream-geometry；本次运行未设 UPSTREAM_GEOMETRY_SOURCE_DIR，设了也因 checkout 缺 MiniEngine/Model/MeshletBuilder.cpp 失败）。
- build:test：通过（含 OegPackV7.ts / GeometryProductV1.ts 改动）。check:quick、全量 test-node、test:distribution、GPU oracle：本轮未跑。

## 本轮（a403ee8f 之后）GPU 证据与新阻塞

- a403ee8f：asset-size-geometry 迁 V7 头 + V5 meshlet/顶点计数；offline-publication-resume / placement-stream / publication-concurrency **11/11 通过**。
- build:test：up to date。
- **GPU oracle gi-sdf-world（nvidia turing 真实适配器）：FAIL**，GeometryProductValidationError: RangeError: Noncanonical quantized geometry format; recook source（oracle 311 ms 即抛，未进入着色器编译阶段）。
  - 根因（推断，未逐行核实）：oracle 经 cookWasmGeometryProductRevisionV1（WasmGeometryProductV1.ts 第 151 行）→ cookWebGeometryWasmV1 / planWebGeometryWasmV1（WebGeometryCookerAbi.ts 第 657/692 行），即 **ABI V4 分页流式入口**；ABI 13 只新增了整包 cookWebGeometryV5PackV1（第 839 行）。运行时 GeometryProductV1 已切 V5，于是 V4 顶点格式记录被 decodeVertexFormatV5 判为非规范。
  - 所需工作：Web cooker 的分页 plan/producePage（及 builder）路径输出 V5 页（C++ cooker 侧 + ABI 版本），再经 D:\shu\emsdk 用 ngine/tools/publish-web-geometry-cooker.mjs 重建 WASM、刷新 source.json（仍列 GeometryLayoutV4.generated.h，已确认过期）。这是剩余清单第 4 步，且是第 5 步所有基于 Web cook 的 GPU oracle（gi-sdf-world、gi-v3-world 等）的前置。
  - 下一步：读 ngine/tools/asset-core 下 Web cook 的 plan/page 入口（engine_web_geometry_cook_plan 的 C++ 实现）确认其页编码是否已有 V5 分支；若无，需新增 V5 分页输出——这是格式/ABI 变更，体量大。
- 剩余清单 2、3、4、5、6、7 未开始（除上述诊断）。
本轮（e838f02b 之后）Web 分页 cook 切 V5

- 根因已逐行核实（与推断一致）：WebGeometryCookerAbi.cpp 分页路径 AppendCanonicalWindow 用 CookGeometryAssetV4、FinishBuilder 用 PlanDecodedGeometryProductV1，只出 V4 页；只有整包 cook_v5_pack 走 V5。
- 87d402d7：Web cooker 分页 plan/producePage/builder 改为 CookGeometryAssetV5 + 新导出的 PlanDecodedGeometryProductV5 / MaterializeDecodedGeometryPageV5（DecodedGeometryProduct.h/.cpp，与 PackDecodedGeometryProductV5 共用同一打包核心，PackDecodedGeometryProductV5 改为调用 MaterializeDecodedGeometryPageV5，没有第二份编码）。SDF 叶切仍取同一 domain 的未量化 V4 cook（决策 28 方案 1）。recipeHash = V5 产品配方（step 0）。配方字 76 = V5 位置步长 i32（0 = 自动：ChoosePositionStepLog2V5(1.25e-4, extent*1.01+1e-3)，与原生 canonical 规则一致；否则 [-40,-1]）。ABI 13→14（cpp kAbiVersion、TS WEB_GEOMETRY_COOKER_ABI_VERSION、encodeWebGeometryCookRecipeV1 新增 positionStepLog2 参数默认 "auto"、publish 脚本 abiVersion 14 并加入 geometry-layout-v5.json）。用 D:\shu\emsdk 重建两套 WASM 并刷新 source.json。
  - source.json 仍列 GeometryLayoutV4.generated.h：不是过期——GeometryAbi.h 第 3 行仍 include 它，脚本按目录收集，真实输入。未删除。
  - 原生 cooker 未重建（asset-core 共享源 DecodedGeometryProduct.cpp 有改动，但对原生 V7 输出字节不变：PackDecodedGeometryProductV5 只是抽出函数）。原生重建 + 字节对比未做。
- 9ea6d9ea：GeometryControlIndex.ts 第 92 行 G5 cluster 头偏移硬编码 44 → GEOMETRY_V5_MESHLET_HEADER_BYTES。
- 61392df2：shaders/view_geometry_selection.ts 第 381 行细化读取 meshlet 头步长 44 → 56（refineGroupId 偏移 V4/V5 同为 12）。修前 m3 每帧 status=1。
- m3-virtual-geometry-culling-gpu.mjs 第 238 行断言消息附加 sceneRefinementEvidence（只加诊断信息，断言不变）。
- GPU oracle（nvidia turing）：PASS gi-sdf-world（frames 11, publishedBricks 654）、geometry-source-decode-v5（maxError 5.96e-8）、gi-v3-world（checked 47952, maxNearError 0.205）、gi-v3-trace、product-attribute-decode。
- FAIL（待查，均为 Web cook 切 V5 后暴露的 V4 残留消费方，按“会让现有功能回退”属停止点）：
  - m3-virtual-geometry-culling：phase 停在 refining、vsmValid=false，30 s 未 view-settled。
  - view-geometry-coverage / view-geometry-cluster-recovery：view-geometry-coverage-gpu.mjs 第 180 行 assert.ok(pixels > 1000) 失败（几乎无像素）。virtual_geometry_product.ts 已用 V5 布局；下一步查 GeometryTraversalPlan.ts（第 6-13 行仍从 GeometryAbiV4 导入 hierarchy 辅助）、VirtualGeometryResidency.ts 第 24 行、oegpack_v4_decode.ts 的使用者、resident 顶点拉取着色器的顶点格式（V4 float32 位置 vs V5 量化）。
  - geometry-reconstruction-cornell：AssetRelease.ts 第 641 行 Release metadata status/encoding mismatch（加载 .local 资源 404/403，可能是发布产物缺失，未确认是否与本改动相关）。
  - geometry-transport：fixture 404（.local/validation/geometry-transport/ 不存在，需 tests/helpers/generate-geometry-transport-gpu.mjs 迁 V7 后生成，剩余清单第 4 项）。
- 未跑：C++ WebGeometryCookerAbiTest（kTestAbiVersion 仍为 12，配方 fixture digest 会变，需迁）、check:quick、node tools/test-node.mjs、test:distribution。
- 剩余清单 2/3/5/6/7 未开始。
- 追加诊断（8bd9d0df 之后）：view-geometry-coverage 几乎无像素的根因已定位——shaders/resident_geometry.ts 第 17 行 resident_position 仍按 V4 SoA float32（x/y/z 各 count 个 u32）读位置；resident_normal（第 39 行起，偏移 count*12）及其后的 uv/tangent/optional 流同样是 V4 顶点块布局。V5 顶点块为 u16 xy（offset 0）+ 法线（4）+ 可选流（8 起，每流 4）+ u16 z（position_z_offset）+ wide 高位，位置 = (origin + offset) * 2^step（参考实现 geometry_source_decode_v5.ts frame_vertex_position_v5 / geometry_v5_format / geometry_v5_high_offset）。ResidentCluster（gpu/ResidentClusterAbi.ts，20 字）没有 position_origin / step / wide 标志字段。
  - 下一步（体量大，未开始）：ResidentCluster 增加 originXYZ、step、wide 字段（RESIDENT_CLUSTER_WORDS 20→24 或复用 format 位），找到写 resident cluster 堆的生产者（git grep RESIDENT_CLUSTER_OFFSETS）从 V5 meshlet 头（positionOrigin @44、flags）与格式记录（step @12）填入；resident_geometry.ts 的 position/normal/uv/tangent 全部改为 V5 布局并复用 geometry_source_decode_v5.ts 的解码（不写第二份）；然后重跑 view-geometry-coverage、view-geometry-cluster-recovery、m3-virtual-geometry-culling（m3 卡 refining 很可能同源）。

## 本轮（098b4275 之后）驻留顶点读取迁 V5 —— 剩余清单 1、2 完成

- 5a66e2f6：ResidentCluster 20→24 字（positionOrigin 20..22 i32、positionStep 23 i32；wide 用既有 flags bit5），CPU/WGSL 同步；ResidentClusterPage 从 V5 meshlet 头/格式记录填充；resident_geometry.ts 位置/法线/uv/切线/颜色改调 geometry_source_decode_v5.ts（geometry_v5_word 经 private resident_v5_bank 适配），删除 V4 SoA float32 读取。法线锥输入由交错 xyz 转 SoA（ccacfc43 引入的契约测试基线失败，已修）。三角形夹具 geometry-product-fixture.mjs 迁 V5 页。
- 后续提交：ResidentClusterHeap/VirtualGeometryResidency 的 rows.length/20 → RESIDENT_CLUSTER_WORDS；resident-attribute-decode-gpu 夹具迁 V5（含 wide、两种切线符号）；coverage 与 m3 参考光栅按 V5 同规则量化源位置（共享 tests/helpers/v5-position-quantize.mjs，方案 a，断言强度不变）；m3 第 238 行诊断已移除。
- GPU oracle（nvidia turing）全部 PASS：view-geometry-coverage、view-geometry-cluster-recovery、m3-virtual-geometry-culling、gi-sdf-world、gi-v3-world、gi-v3-trace、geometry-source-decode-v5、product-attribute-decode。
- 决策待写入：ResidentCluster 布局 80→96 B（新增 origin/step 字，不复用 format 位：step 为 i8 范围但 origin 需 3×i32，无空位）；参考光栅量化同方案 a。
- 下一步：剩余清单 3（geometry-reconstruction-cornell，AssetRelease.ts:641），然后 4（generate-geometry-transport-gpu.mjs 迁 V7）。

## 剩余清单 3：geometry-reconstruction-cornell —— 非本次改动引起（证据）

- oracle 请求 `/.local/virtual-geometry-rebuild-20261108-01/cornell-01/release/release.json` → HTTP 404；`Test-Path` 为 False，该目录下只有 `zorah-358m-02`（2026-11-08）。AssetRelease.ts 第 636 行 `boundedResponse` 对 `status !== 200` 抛 "Release metadata status/encoding mismatch"，即 404 的直接后果，不涉及几何格式解码。
- 结论：本地缺发布产物（fixture 缺失），与 V5/V7 迁移无关；未修。若需恢复须重新发布 cornell-01（且应按 V7 发布，旧 V6 包运行时已不读）。403 为同页其他可选资源请求，未逐条核实。

## 剩余清单 4：geometry-transport fixture —— 阻塞（证据）

- tests/helpers/generate-geometry-transport-gpu.mjs 已在 e059823f 改为 openOegPackV7（别名 openOegPackV6，待 P1-5 改名）。
- 生成源 `.local/p2-research/venice-current`（含 codec 2 页的当前包）与 `.local/p2-research/venice`（同 productId 的无损基线）本地均不存在（Test-Path False），无法生成 `.local/validation/geometry-transport/`。需要：按 V7 重新发布 venice 的 zstd 版与无损版到上述目录（或改脚本指向现有 V7 产物，但需同 productId 的两种 codec 包），再生成并跑 geometry-transport oracle。
- 下一步：剩余清单 5（C++ WebGeometryCookerAbiTest kTestAbiVersion 12→14、配方 fixture 摘要；原生 cooker 重建与 V7 字节对比），6，7（全量验收），8（最终提交）均未开始。

## 本轮（ce3d1cbd 之后）

- 81d7eb06：WebGeometryCookerAbiTest kTestAbiVersion 12→14，canonical/recipe fixture 摘要更新（两者第 8 字节为 ABI 版本字；配方字 76 = V5 步长 log2，fixture 原为 0 不变）。clang+Ninja 原生构建（-UNDEBUG -DNOMINMAX；MSVC 不认 -Wextra）oracle passed。
- 原生 cooker 按当前源码重建（UPSTREAM_GEOMETRY_SOURCE_DIR=.local/sources/Nyx-bc7e5b1e…）；另以 87d402d7^（e838f02b，DecodedGeometryProduct.cpp 改动前）worktree 构建对照二进制。两者 --pack-format 7 --threads 1 对 glb-web-product-v1.glb（3 文件）与 venice_mask.glb（7 文件，含 5 个 oegpack）输出**逐字节一致**。
- 下一步：剩余清单 3（grep 20 字/80 B/44 B 残留）。

## 本轮续（03808142 之后）

- d3b6e541：view-geometry-c / view-geometry-group-extent oracle 夹具写死 20 字驻留行与 44 B meshlet 头 → RESIDENT_CLUSTER_WORDS / GEOMETRY_V5_MESHLET_HEADER_BYTES；冻结参考着色器 baseline/masks 经 adaptFrameInstanceAbi 按同一 ABI 增长替换（不改冻结文件）。修前 view-geometry-c FAIL（complete refs 0 !== 1025），修后两者 GPU PASS。
- 27ba5ac4：web-cook-wasm-artifact 测试迁 ABI 14 + V5 meshlet/顶点解码；修前 4 项新增失败，修后 8/8。
- 剩余清单 3 grep 结论：其余 `*20` 为 query 段记录步长（GeometryQueryProduct / offline-verifier-oracle / oegpack-v6），`groups*80` 为控制索引组记录步长（GeometryForwardedIndices），均非 ResidentCluster，不改。cooked-cold-start-fastpath 的 44 B 夹具属已知失败清单中的 3 项（V6 夹具，P1-5 随 V6 删除）。
- 剩余清单 4：compare-offline-semantics、offline-verifier-oracle、geometry-transport-gpu、generate-geometry-transport-gpu、corpus 已实际读 V7（仅以别名沿用 V6 名，改名属 P1-5）。
- 第 5 步调查（未完成）：cornell 源 glb 本地存在（examples/modules/scgi-cornell-box/assets/source/three-ssgi-cornell.glb，prepare.mjs 经 cook-offline-scene.mjs --vt --fixed 发布到示例目录）；但 `.local/virtual-geometry-rebuild-20261108-01/cornell-01/release` 的原发布命令/配置在仓库中无记录（只有 86350d9b 的 oracle 引用）。venice 的 `.local/p2-research/venice{,-current}` 与 `.local/build/geometry-reconstruction/venice-20261107-01` 均不存在，生成脚本未入库。
- 未开始：第 5 步重新发布、第 6 步全量验收、第 7 步最终提交。

## 本轮（b962192e 之后）cornell-01 重新发布 —— 剩余清单 3 完成

- 发布命令（与 prepare.mjs 同一路径，cook-offline-scene.mjs --vt --fixed，原生 cooker 默认 packFormat 7；原命令未入库，以此为准）：
  `node engine/tools/cook-offline-scene.mjs examples/modules/scgi-cornell-box/assets/source/three-ssgi-cornell.glb .local/virtual-geometry-rebuild-20261108-01/cornell-01/cook 1 --vt --fixed`
  `node --input-type=module -e "import {publishScenePackage} from './engine/tools/extreme-web-asset/scene-package.mjs'; console.log(JSON.stringify(await publishScenePackage('.local/virtual-geometry-rebuild-20261108-01/cornell-01/cook','.local/virtual-geometry-rebuild-20261108-01/cornell-01/release')))"`
- 源 sha256 5b942148…0074，releaseId eb89e33f…a510f，61 products / 71 files / 122029 B。.local/ 已在 .gitignore。
- GPU oracle geometry-reconstruction-cornell（nvidia turing）：**PASS**，断言未改；4 个阶段 geometryStatus 0，litPixels 52224/40188/52224/52224。

## 本轮（4a67b766 之后）拼接驻留几何的 GPU oracle 补跑

- c64c14ae：vsm-resident-raster（vsm-geometry-fixture.mjs）与 native-raster-triangle-count（view-geometry-packet-gpu.mjs）夹具迁 24 字驻留行 + V5 顶点块（整数 origin/u16 偏移，步长 2^-8，参考位置取同一可精确表示值，断言不变）。修前分别 FAIL（深度 0 != 0.75；4 !== 0），修后 PASS；vsm-resident-raster-timing PASS。
- 本轮 GPU PASS：view-geometry-coverage/cluster-recovery/c/group-extent、m3、gi-sdf-world、gi-v3-world、gi-v3-trace、geometry-source-decode-v5、product-attribute-decode、geometry-reconstruction-cornell/cornellquery、vsm-n3、vsm-v4-r1、vsm-local-invalidation、vsm-receiver-aggregation、vsm-jitter-support、geometry-shadow-view、native-surface-frontend、native-phase12、native-execution-bins、m2-surface-directional-vt。
- 仍 FAIL（待定性）：
  - vsm-bias：WGSL unresolved call target 'vsm_sample_page'。origin/master（3677a868）engine/src 同样无 n vsm_sample_page → 非 P1-3 引起（oracle 引用已删函数）。
  - native-surface-frontend-production：Production Surface did not encode（capture 未被 renderFrame 包装写入）；native-surface-acceptance：S3 publication did not become ready。origin/master 基线 worktree 因缺 .local 资产（"not found" JSON）无法对照，**是否 P1-3 引起未定**，下一步需定位。
  - geometry-reconstruction-dungeon：small-02/dungeon 发布产物本地不存在（同 cornell 的 404 情形）。
  - venice / geometry-transport：源数据缺失，按用户指示跳过（待用户提供）。

## 本轮（b613590a 之后）依赖恢复、基线定性与验收进度

- 依赖：根 / engine / validation / tools/atmosphere-port 
pm ci 成功；examples 无 package-lock，
pm install 成功（生成的 examples/package-lock.json 与被改写的 yarn.lock、examples/yarn.lock 已还原，不入库）。各 package.json 无 postinstall / patch-package / file: 依赖。node_modules 均非 junction。
- .local/extreme-web-asset：按 sources.json 逐文件 sha256 校验 61/61 一致，spark/src/shaders 23 个文件存在，无需恢复。build:test 通过。
- 基线 worktree D:\shu\engine-base-p13（origin/master 3677a868，独立 npm ci，资产以 robocopy 复制，非链接）：
  - native-surface-frontend-production：基线同样 FAIL "Production Surface did not encode" → **非 P1-3 引起**。
  - native-surface-acceptance：基线 FAIL "Independent point-light delta 32: 0.0325927734375 vs 0.034916…@1766,994"。master 上 FAIL "S3 publication did not become ready"（200 次 tick 内 _lastFrameDeferral=publication-ready）；诊断性把等待上限临时放到 4000（未提交）后，master 失败点与基线**完全相同**（同一数值同一像素）。结论：最终失败为既有问题；但 master 上管线/发布就绪变慢、超出 200 次 tick，**是否 P1-3 引起未定**（推断：V5 着色器变体编译耗时增加），下一步需对比两边就绪所需 tick 数。
- geometry-reconstruction-dungeon：源资产 examples/integrated/dungeon-warkarma-texture-compression/assets/dungeon_warkarma.glb（sha256 CAC0FC8C…AAFB1）存在，按 cornell 同方式 V7 重新发布：
  `node engine/tools/cook-offline-scene.mjs examples/integrated/dungeon-warkarma-texture-compression/assets/dungeon_warkarma.glb .local/virtual-geometry-rebuild-20261108-01/small-02/dungeon-cook 1 --vt --fixed`，再 `publishScenePackage(dungeon-cook, small-02/dungeon)`；releaseId a7f1f718…e202，10341 products / 287 files / 38016700 B。GPU oracle **PASS**（4 阶段 geometryStatus 0）。
- 35a99ecd：文档与原生 cooker profile 的 WebABI 13→14，交接文档补 frontmatter；check:quick **通过**。
- e5170d6c：原生默认 7 后，V6 专项测试与 compile-offline-geometry 的 packFormat 6 domain cook 显式传 `--pack-format 6`（断言未改）。
- test-node（e5170d6c 前一次全量）：pass 1114 / fail 141（known 118，**new 23**）/ skipped 3。e5170d6c 之后单独复跑已转绿：mesh-sdf-format 3、oegpack-v6 3/4、oegpack-v7-mesh-sdf 1、offline-semantic-optimization 4、v4-cook-golden 1、v7-canonical-step 1，共 13 项。
- **仍待修的新增失败（10 项）**：oegpack-v6「Native OEGPACK6 is deterministic…」（descriptorFromOegPack 现只接 V7 元数据，需改为 V7 包或 V6 描述符入口）；cooked-asset-worker（80 B 驻留行/44 B 夹具）；geometry-product-binary、geometry-product-residency-profile、virtual-geometry-product（V4 顶点格式夹具被 V5 判为非规范）；resident-cluster-capacity ×2（20 字驻留行 → 24 字）；view-geometry-products（44 B meshlet 头 → 56 B）；web-geometry-cooker-abi（fixture 摘要/ABI 14）；web-cook-activation-reserve（错误文本 Noncanonical compact → quantized，需确认语义）。均为夹具未迁 V5，不需放宽断言。
- vsm-bias：基线 origin/master engine/src 同样无 vsm_sample_page 定义 → 既有问题。
- 未完成：上述 10 项、test:distribution、25 项 GPU oracle 全量复跑、最终提交。

## 本轮续（78d85279 之后）

- b6da87af：resident-cluster-capacity（20 字 → RESIDENT_CLUSTER_WORDS）与 view-geometry-products（meshlet 头 44 → GEOMETRY_V5_MESHLET_HEADER_BYTES）夹具迁移，6/6、8/8。
- a9a8163e：web-geometry-cooker-abi 版本字 13→14 并按版本字刷新 canonical / recipe 两项摘要（30ae3ed8…3067、6cd4d7aa…a256，同 81d7eb06 做法），4/4；web-cook-activation-reserve 期望拒绝文本改为 V5 校验器同一拒绝 Noncanonical quantized geometry format，7/7。
- **剩余新增失败（夹具未迁 V5，下一步具体位置）**：
  1. virtual-geometry-product.test.mjs 第 18–98 行内联 ixture()：页写入已是 V5（writeTriangleProductPage），但 vertexFormats 仍按 V4 16 B 手写（第 65–74 行）、pageRecords 未写第 24/28 字、schemaVersion 3。改为与 helpers/geometry-product-fixture.mjs 	riangleProductFixture 相同的 ncodeVertexFormatV5(..., geometryVertexFormatV5(3, 0, -10)) 与页记录字段。第 100 行「page-cut corruption」与第 109 行「obsolete U16 / interleaved F32」两项需按 V5 页记录/格式字节重新选取篡改位（拒绝语义保持：V5 校验器对非规范编码报 Noncanonical quantized）——**此两项涉及断言篡改位重选，需核对不构成放宽**。
  2. geometry-product-binary.test.mjs、geometry-product-residency-profile.test.mjs：同样的内联 V4 vertexFormats，按上一条迁移。
  3. cooked-asset-worker.test.mjs 第 267–269 行：onePage 期望 1792，实际 1856（+64 = 2 页 × 驻留行 80→96 B 与 meshlet 头 44→56 B 的差额），按 ABI 常量重写公式。
  4. oegpack-v6.test.mjs「Native OEGPACK6 is deterministic…」：descriptorFromOegPack 已只接 V7 元数据（metadataSlice 读 undefined），该用例对 V6 包调用 → 改为对 --pack-format 7 输出与 openOegPackV7 断言，或判为 V6 删除范围（P1-5）。
- 未运行：上述修完后的全量 test-node、test:distribution、25 项 GPU oracle 全量复跑；native-surface-acceptance 就绪 tick 数对比；最终提交。
- 基线 worktree D:\shu\engine-base-p13 保留（独立 npm ci，非 junction），最终收尾时 git worktree remove。
