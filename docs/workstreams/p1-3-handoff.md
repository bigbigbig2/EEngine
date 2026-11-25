# P1-3 接力交接（master，WIP 提交）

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
