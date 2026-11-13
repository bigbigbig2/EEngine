---
id: eengine-v5-vt-rdo-bc-streaming-execution-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-v5-vt-rdo-bc-streaming-2026-11.md
    - docs/porting/renderer.md
    - docs/specs/offline-asset-release-v2.md
    - engine/src/assets/ImageTextureProduct.ts
    - engine/src/assets/ImageTextureSource.ts
    - engine/src/assets/codec/CookedAssetPreparation.ts
    - engine/src/assets/codec/ImageTextureDelivery.ts
    - engine/src/assets/codec/ImageTexturePreparation.ts
    - engine/tools/compile-asset-release.mjs
    - engine/tools/repack-asset-release.mjs
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/VirtualTextureFeedback.ts
    - engine/src/gpu/VirtualTextureAbi.ts
    - engine/src/gpu/VirtualTexturePrediction.ts
    - engine/src/shaders/native_material.ts
    - engine/src/shaders/native_surface.ts
    - engine/src/shaders/native_transparency.ts
    - engine/src/gpu/NativeMaterialBindings.ts
    - engine/src/shaders/virtual_texture.ts
    - engine/tools/texture-codec/BcPageEncoder.cpp
    - engine/tools/build-native-bc-encoder.mjs
---

# EEngine V5 流式虚拟纹理 RDO-BCn / OEIM 执行记录

对应设计：[eengine-v5-vt-rdo-bc-streaming-2026-11](../design/eengine-v5-vt-rdo-bc-streaming-2026-11.md)。

## 1. 基线实测（改造前，`2026-11-12`）

测试条件：本机 Chrome WebGPU，`1280×720`，`http://localhost:5173/modules/virtual-texture/index.html`，`vsm: false`，`dynamicClearSkyIblUpdates: false`，Island Tree 8K（9 张 8K VT + 1 张 1280×1280 resident 地面网格，1,599,405 三角形，4 实例）：

| 指标 | 远景 `[25, 10, 28]` | 默认 `[7, 4.5, 8]` | 近景静止 `[1.8, 2.6, 1.8]` | 近景旋转 30 帧 |
| --- | ---: | ---: | ---: | ---: |
| 实测帧率 / 帧时间 | 69.68 FPS (14.35 ms) | ~48.2 FPS | 46.84 FPS (21.35 ms) | — |
| 整帧 GPU (`scope 227`) | 4.158 ms | — | 7.629 ms | — |
| `NativeSurface` GPU (`scope 193`) | 0.935 ms | — | 3.913 ms | — |
| CPU 编码/准备 (`scope 14+11`) | 3.336 ms | — | 4.801 ms | — |
| VT `resident` / `pending` | 69 / 0 (complete) | 106 / 0 | 162 / 366 (未收敛) | 166 / 660 (冻结) |
| VT `wanted` / `used` | 12 / 12 | 60 / 60 | 519 / 153 (actualMip [3,7]) | 822 / 165 |
| GPU RGBA `uploadBytes` / 物理复制 | 33.03 MB / — | 85.20 MB / 2.11 MB | 128.71 MB (切镜头收敛 984.35 MB) | 138.15 MB / 3.36 MB |
| 初始+缩放 HTTP 统计 | — | — | 2,284 请求 / 110.27 MB 资产 / 141.01 MB 总计 | — |
| 资产发布总大小 (`.local/assets/virtual-texture`) | 164.74 MB（3 张法线错烤为 `moment-xyz` `bc7-rgb`，其中树皮法线 40.70 MB） | — | — | — |

## 2. 单元执行清单

- [x] **U0 基线采集与方案建档**：完成实时 GPU/CPU/HTTP 基线采集；写入设计、执行计划与规范文档。
- [x] **U1 原生离线编码器 (`eengine-bc-encoder.exe`)**：编译集成 `bc7enc_rdo` (`bc7e.ispc` + `rgbcx` + `ert`) 与 `zstd 1.5.7`，在 Island Tree 8K 确定 `high` (`uber: 4, lambda: 0.75, lookbackBytes: 64`) / `extreme` (`uber: 4, lambda: 0.5, lookbackBytes: 128`) 锚点；支持 Windows UTF-8 宽路径。
- [x] **U2 产品格式 `OEIM` v6、Worker、Loader 与 Cooker 迁移**：切换 `schemaVersion: 6` 紧凑二进制目录、`bc-page` Worker Zstd 解码、并发 locator/range 定位、修复 `normal-xy`（`bc5-rg`）误判与 `exactAlpha` 原位 alpha 篡改、传播 `addressU/V`、更新离线发布与验证工具链，并修复 `asset-core` (`eengine-asset-cooker.exe`) Windows UTF-8 路径支持。
- [x] **U3 运行时 VT 驻留与着色重构**：修复 `viewKey`、池化 `VirtualTextureFeedback` 64B header、实现 Baked Fallback Page Table（含 NPOT `straddle` 保护与 `tableShadow` 脏区合并拷贝）及 `bc-page` 聚合直传、优化 `virtual_texture.ts` + `NativeMaterialBindings.ts` + `2×2` 稀疏反馈（实测 A/B 剔除 `var<private> native_vt_coord_cache` 零收益高税寄存开销）、裁剪 `TextureResidency` 并删除 `ImageTexturePageAssembly.ts`。
- [x] **U4 测试、GPU Oracle、重烘焙与端到端复测**：迁移 7 组单测与 6 组 GPU Oracles、重生成 `e1/e2` fixtures 与 `sky-atmosphere` / Island Tree 8K（`OEIM` v6）、通过全套构建/审计/8 项 VT/图像 GPU Oracles，并完成同条件前后实机对照测量。

## 3. 实测验证结果（实施后补全）

### 3.1 编译、审计与离线重烘焙（`2026-11-12`）

- **构建与类型检查**：`npm --prefix engine run build`、`npm --prefix engine run build:test`、`npm --prefix engine run audit:shaders`（100 shaders）、`npm --prefix examples run typecheck:vt`、`npm --prefix examples run typecheck`、`npm --prefix examples run build:vt` 全部通过（本机沙盒 `AppData\Local\Temp` 限制下通过 `.local/tmp` 临时目录执行）。
- **Native 工具链与 UTF-8 路径修复**：`engine/tools/asset-core` 补充 `NativePath.h` / `GetCommandLineW` 宽路径转换并重编 `.local/bin/eengine-asset-cooker.exe`，移除 `examples/modules/sky-atmosphere/cook-assets.mjs` 的过时 ASCII 临时目录限制。
- **重烘焙与离线发布校验**：
  - `npm --prefix examples run cook:sky -- --force`（含清理 `locators/` 与 `shards/` 中 60 个已退休 v5 孤儿文件）生成 `OEIM` v6 天空地面发布（`releaseId: 0d9c572d1c285a851fc0126e07fe898bd576c36fbe3ba1794ecbc14282a6f2a1`，`76` 活跃文件、`0` 孤儿文件）。
  - `cook-offline-scene.mjs`（`--vt --fixed --geometry-concurrency 1 --system-reserve-mib 1024`）生成 Island Tree 8K `mask-cook`（`releaseId: 7529d1e5e52102cc816981a21398ae24c970dff06156dfbc630b278cffb41adb`，9 张 8K VT 全部正确识别为 `bc7-rgb` / `bc7-rgba` / 3×`normal-xy` `bc5-rg` 且 `addressU/V: "repeat"`）。
  - `examples/modules/virtual-texture/cook-assets.mjs --tree-release .local/island-tree/mask-cook --force` 合成发布 `.local/assets/virtual-texture`（`releaseId: cbba15fffaed156f23437e108b0396c2f58df33f27f827008394efed4494dc9b`，`45,315` 产物 / `305` 文件 / `497.77 MiB` = `521,992,630 B`），经 `node engine/tools/verify-offline-scene.mjs .local/assets/virtual-texture` 全量校验通过（`1,599,405` 叶子三角形、`4` 实例、`329` 几何/查询页、`49,159` 图像项）。
  - **审计补修**：修复 `VirtualTextureResidency.ts` `stage()` 多平面常量虚拟页空指针、`engine/tools/extreme-web-asset/semantic-fixtures.mjs` `OEIM` v6 `.sha256.blob` 定位、`examples/modules/virtual-texture/cook-assets.mjs` `nativeCookInvocations` 与内存参数透传，以及 `examples/tools/cook-scene.mjs` 内存/并发参数透传并完成 `hello-hdr-gltf`（`releaseId: 1597f0216f38ec95f742dd813b80730c00710dc55c1f6c092bba19e1511af8c3`）重烘焙与校验。

### 3.2 单元测试与真实 GPU Oracle（NVIDIA GeForce GTX 1650 Ti）

- **已迁移契约单测（`70 / 70` PASS + `asset-release-products` `6 / 7`）**：最终代码后全量重跑 `image-texture-product` (8/8)、`image-texture-pages` (3/3)、`image-texture-preparation` (2/2)、`image-bootstrap-overlap` (3/3)、`virtual-texture-residency` (5/5，含新增 `r8unorm` 常量跳过与淘汰重载用例)、`texture-residency` (5/5)、`foliage-coverage` (7/7)、`material-image-preparation` (3/3)、`offline-image-actions` (2/2)、`image-texture-layout` (2/2)、`image-search` (5/5)、`native-surface` (11/11)、`foliage-temporal` (2/2)、`examples/tests/dungeon-frame-pacing.test.mjs` (8/8)、`examples/tests/local-assets.test.mjs` (4/4) 全部通过；`asset-release-products` `6 / 7` 通过（第 1 项 `replayable geometry` 为无 Worker polyfill 的原 `HEAD` 既有失败）。
- **其他契约状态**：`offline-cook-semantics.test.mjs` 单独运行 `3 / 5` 通过；第 4/5 项因本机 16 GiB RAM 空闲仅 `~3.26 GiB` 触发默认 `18%`（`2.86 GiB`）系统预留准入下限而失败，显式 `--system-reserve-mib 1024` 运行同 KTX2 + 几何 cook 夹具可 `exit 0` 完成。`HEAD` 既有无关失败未改动：`native-material-bindings.test.mjs`、`canonical-png.test.mjs:107`、`native-visibility.test.mjs`、`asset-size-accounting.test.mjs`（`OEGPACK6`）。
- **真实 GPU Oracles（VT / 图像全量 `8 / 8` PASS，最终代码后串行重跑）**：
  - `image-texture-page` & `image-texture-page-f16`：通过（`pagesChecked: 18`, `maxDependencies: 1`, `maxChannelError: 31`, `overlapBlocks: 1728`, `exactCoverageBytes: 63075`）。
  - `image-texture-residency`：通过（`logicalSampling: 360 cases`, `maxError: 7.9e-8`, `fineDemand: primary 6 / query 2 frames`, `uploadBytes: 165888 == physicalCopyBytes: 165888`, `formats: ["bc7", "bc5", "r8"]`）。
  - `image-texture-transcode`、`image-data-decode`（`maxError: 0`）、`devtools-resources`、`streaming-vt-feedback`（`65537` 页溢出与 bitset 恢复）、`transparency-fragment-feedback`：全部通过。
  - 补修后于 `http://localhost:5173/modules/virtual-texture/index.html`（`releaseId: cbba15ff...`，`vsm: false`，`dynamicClearSkyIblUpdates: false`）再次实机复核：远景 `NativeSurface` `1.204 ms` / 近景 `4.720 ms`（`1.03s` 收敛至 8K mip 0，`344/344`、`missing: 0`、`uploadBytes == physicalCopyBytes == 7.95 MiB`、`receiptBytes: 6.01 MiB`），30 帧近景旋转持续流送 `+194` 页（`402 -> 596`），`0` 报错。
  - 说明：`native-material` oracle 因导入 `HEAD` 已删除的 `shaders/native_diffuse_hit.js` 报 HTTP 404（与 `native-material-bindings.test.mjs` 同源）；`asset-release-gpu.mjs` 仍使用 `Image5` 夹具，不在本次 VT 迁移列表内。

### 3.3 同条件实机对照基准（改造前 vs 改造后）

同机同条件（Chrome 156 WebGPU，NVIDIA GeForce GTX 1650 Ti，`1280×720`，`vsm: false`，`dynamicClearSkyIblUpdates: false`，`sse: 0.5`，Island Tree 8K）：

| 指标 | 远景 `[25, 10, 28]`（前 -> 后） | 默认 `[7, 4.5, 8]`（前 -> 后） | 近景静止 `[1.8, 2.6, 1.8]`（前 -> 后） | 近景旋转 30 帧（前 -> 后） |
| --- | ---: | ---: | ---: | ---: |
| 实测帧率 / 帧时间 | 69.68 -> **72.02 FPS** (14.35 -> 13.88 ms) | ~48.2 -> **72.37 FPS** (13.82 ms) | 46.84 -> **71.23 FPS** (21.35 -> 14.04 ms) | 冻结卡顿 -> **65.42 FPS** (15.29 ms) |
| 整帧 GPU (`scope 227` P50) | 4.158 -> 5.571 ms | — -> 5.964 ms | 7.629 -> 10.945 ms（含全 mip0 采样与几何） | — -> 10.748 ms |
| `NativeSurface` GPU (`scope 193` P50) | 0.935 -> 0.983 ms | — -> 1.180 ms | 3.913 -> 4.719 ms（见 §3.4 说明） | — -> 4.588 ms |
| CPU 准备 (`scope 14+11` P50) | 3.336 -> **2.240 ms** | — -> 2.675 ms | 4.801 -> **1.950 ms** | — -> 3.880 ms |
| VT `resident` / `pending` | 69 / 0 -> 88 / 0 (`complete`) | 106 / 0 -> 88 / 0 (`complete`) | 162 / 366 (未收敛) -> **397 / 0 (`complete`)** | 166 / 660 (冻结) -> **397 -> 530 (+133)** / 15 |
| VT `wanted` / `used` / `actualMip` | 12 / 12 -> 10 / 10 (`[6,7]`) | 60 / 60 -> 36 / 36 (`[3,7]`) | 519 / 153 (`[3,7]`) -> **348 / 348 (`[0,7]`, `missing: 0`)** | 822 / 165 -> **329 / 302 (`[1,7]`, `missing: 21`)** |
| 近景收敛耗时 | — | — | ~1.82 s（仍未收敛） -> **1.18 s**（全收敛） | 持续实时流送，无冻结 |
| GPU `uploadBytes` / 物理复制 | 33.03 MB -> **1.74 MiB == 1.74 MiB** | 85.20 / 2.11 MB -> **1.74 == 1.74 MiB** | 984.35 MB RGBA / 8.67 MB -> **7.85 == 7.85 MiB** (`+6.11 MiB` 增量) | 138.15 / 3.36 MB -> **10.48 == 10.48 MiB** (`+2.63 MiB` 增量) |
| HTTP 传输统计（资产累计 / 阶段增量） | — | — | 2,284 请求 / 110.27 MB 资产 -> **1,068 请求 / 65.00 MiB**（含 ~49 MiB CLOD 几何，实际 VT 仅 ~6–8 MiB） | 旋转 30 帧增量 **162 请求 / 2.47 MiB** |
| 浏览器控制台 / 回调错误 | — | — | 0 `pageerror` / 0 `console.error` / 0 `rejectedCallbacks` | 0 错误 / 无黑块或错页 |

### 3.4 关键取舍、Shader Cost Card 实证与剩余未覆盖项

1. **离线包体与按需网络传输取舍**：`.local/assets/virtual-texture` 总发布体积为 `497.77 MiB`（`bc-page` 图像负载 `428.65 MiB`、`OEIM` v6 目录 `2.46 MiB`、几何/查询 `61.57 MiB`、exact R8 `0.57 MiB`），高于改造前 `164.74 MB` AVIF。主要源自 `144×144` 页四周 8px gutter 的 `1.266×` 块面积冗余，以及高频树皮法线 `bc5-rg` 保守 `0.5× lambda`（`86.61 MB`）。但 VT 按需范围下载生效：从启动到近景 8K mip 0 全收敛仅拉取约 `6–8 MiB` VT 页（其余为 `~49 MiB` CLOD 几何），30 帧旋转增量仅 `2.47 MiB`，GPU 上传流量由 `984.35 MB` RGBA 骤降至 `7.85 MiB` `1:1` BC 直传且运行时 VT Spark 计算为零。
2. **近景 `NativeSurface` (`scope 193`) `4.719 ms` 实证定位**：
   - 改造前近景因未收敛（`366/519` 页缺页，仅 `actualMip [3,7]`），大量像素退化采样极小保护尾贴图且帧时间高达 `21.35 ms`（`46.84 FPS`，受 Spark/staging 阻塞）；改造后全量 `348/348` 页收敛至完整 8K mip 0/1（`maxAniso: 8` 彩色 + `1` 法线/ORM），帧率提升至 `71.23 FPS`（`14.04 ms`），近景与远景 FPS 几乎拉平（`72.02` vs `71.23 FPS`）。
   - 同台 GPU A/B 实测否定 `var<private> native_vt_coord_cache`：有私有缓存时 `s193` 均值 `4.819 ms`（P50 `4.784 ms`），移除后降为 **`4.736 ms`**（P50 `4.719 ms`），单层紧凑循环 `compact_lookup` 反增至 `5.126 ms`。最终保留无私有寄存器的显式快路径 `native_vt_lookup` + 局部 `native_vt_coord`。
3. **剩余未覆盖项**：普通 `resident` 纹理继续沿用 `AVIF + Spark` 路径；本轮仅在 Windows Chrome 156 + NVIDIA GTX 1650 Ti（`1280×720`）验证，未覆盖 Apple Silicon / AMD / Intel 核显及 `vsm: true` 长时高压混合负载。

## 4. 2026-11-13 · Aerial Rocks 地形流送调度优化

本单元按用户授权的优化顺序落实可独立闭合的流送、需求差分和反馈回读机制，保持原 BC 页、LOD/各向异性、材质/光照、几何及帧提交路径。

- `ImageTextureSource` 注册时生成物理 locator 顺序索引；`VirtualTextureResidency.pump` 在同 mip/源内按该顺序选页，避免先挑离散页再期待 Range 合并。发布和 repack 的 affinity 改为 mip/y/x。
- `readPages` 使用逐页 ready/failed 独占 lease；`readImageItems` 的原子数组合同保留给普通邻域消费者。慢页和单页完整性失败不再撤销其它已交付 BC 页。共享范围的字节/credit 保留到实际收尾，取消、重试、源退休与晚到回执继续检查真实身份。
- HTTP 只占网络 credit；进入原四 Worker 池前取得已计费的 encoded input，Worker 删除原 image-item HTTP 路径。已取数的解码不再占网络 credit，没有新增 Worker 池。
- wanted 增删差分更新完整祖先引用；primary 保留与现有 2×2 稀疏反馈一致的四帧观察窗口，query 保持原即时集合与公平轮换。稳定反馈复用 admission，仍维护 used/淘汰年龄与尚未开始 IO 的推进；view/reset/退休清理两通道集合和 stamp。增加两个诊断计数 `demandReconciliations` / `unchangedFeedbacks`。
- submit 后直接发起 readback `mapAsync`，不再先串联 queue-wide completion promise。三槽寿命、overflow bitset recovery 和失败处理保留；真实 GPU 满环测试改为延迟实际 map 交付，不再借假 queue fence 表示该延迟。

实际 Aerial Rocks 包已只做物理重排并发布：`3146b223…4e9f457` → `b549919d…e432491`；场景 ID 和全部 16464 个 blob 的身份/字节数一致，没有重新烘焙几何或 BC。旧 immutable 文件继续供在途客户端访问，新 root 最后发布；同步 immutable release 记录和 cook receipt 的 repack 字段，原 source 验证保留原 release 身份。cook 复用日志读取实际已验证 root，避免重排后仍打印旧 receipt 的 release ID。

### 实测与限制

条件：1600×900、100% 内部分辨率、完整 131074 三角形/两个实例/三张 8K VT，半径 18 m、角速度 1.7 rad/s 快速绕行，隔离 Chrome，桌面共享 NVIDIA/Turing GPU。下列为定位短测，不是正式性能资格。

| 指标 | 原基线 | 优化后 | 解释 |
| --- | --- | --- | --- |
| Worker 回执→逐页交付 P95 | 169.18 ms | 0.195 ms | 优化第一批、仍使用旧包时独立追踪；不等于整个加载只需 0.2 ms |
| 整批完成 P95 | 310.72 ms | 167.79 ms | 两轮实际批次大小不同；消除了交付屏障，仍有网络/任务尾延迟 |
| 8 秒首次绕行范围请求 | 1887 | 1603 | 最终重排包 + 差分/回读版本；同路径短测约减少 15%，不是离线范围机会的 8 倍收益 |
| 反馈年龄 P95 | 4 Renderer frame | 3 Renderer frame | 保留完整 wanted/used 与 overflow 语义 |
| 静止阶段 admission 复用 | 每次完整重建 | 264 次复用 / 353 次渲染提交 | 约 75%；运动期仍会频繁改变需求，不声称该比例覆盖所有镜头 |
| 快移整帧 FPS | 53.4 | 50.0 | 共享 GPU 的短测未证明整帧 FPS 提升，不将流送延迟改善冒称净提速 |

已加全驻留 BC 页图集诊断对照（仅隔离浏览器，不进入生产）：完整相同 BC 页装入规范页槽，保留原 material、双 mip、梯度、过滤与光照，替换页表 lookup/feedback。额外诊断图集约 334 MiB；这不是普通纹理硬件 mip-chain 基线，也不是生产内存预算。VT / 全驻留 / 再次 VT 的 NativeSurface GPU P50 分别约 5.37 / 5.05 / 6.82 ms，重复 VT 的波动大于部分差异，且包含规范页槽的局部性差别，不能直接宣称精确 VT 独占税或新的 GPU 净收益。人工查看相同镜头截图，两条诊断画面正常。

本节最初收口时，条件式共享采样和运动预测预取尚未启用；后续实现、对照、默认采用与否见下一节。跨图 residency stack 仍不满足 Color 与 Normal/ORM 不同过滤 profile 的等价条件。

### 验证

新鲜 `build:test`、engine/地形示例 typecheck、地形生产 build；两个直接合同文件共 10 项检查通过，覆盖真实 HTTP+Worker 的逐页早交付、单页 SHA 失败隔离、完整祖先 oracle、稳定 admission 复用、晚到回执、view reset、取消/重试、NPOT 页表中止回滚、query 公平性、R8 staging 与 lease 回收。真实 GPU `streaming-vt-feedback` 检查 65537 页溢出、无损恢复、满环与 mailbox 冲突通过。真实页面九种显示模式、额外分页叠加、源/Mip/镜头切换及窗口关闭重开通过，错误为零。

原失败保留：新增测试夹具一度缺少 `source.evidence()`，补齐真实 source 接口后通过；首次同时运行 engine `build:test` 与示例 build，后者在 `.test-dist` 重建期间找不到依赖，改为按实际依赖串行构建后通过，没有改产品绕过错误。报告和脚本位于 `.local/aerial-rocks-terrain/perf/`：`baseline/`、`phase1-oldpack/`、`optimized/`、`resident-compare/`、`contracts-final.log`、`streaming-gpu-final.json` 和 `page-final.log`。未经新的改动/失败，不重复运行既有未受影响的全 Renderer 性能资格。

## 5. 2026-11-13 · 后续三批闭合与候选取舍

本节取代上一节末尾的候选状态。第一批流送机制保留；第二批完成完整增量引用、宽裕容量免排序、同材质全驻留对照和可选中心调度；第三批完成条件式局部 footprint 共享及可选有界 UV 预取。实现与收益分别验收，未证明净收益的策略不默认启用，不称三批均取得整帧净提速。

### 5.1 默认生产路径

`updateWanted` 的增删直接维护两通道合并 refs/desired，删除每次需求变化时的完整 ref Map 重建。实际全部需求与已派发页可容纳时直接 admission，无需排序；超容量仍保留原 primary/query 配额、公平轮换、祖先闭包、已派发页保留与年龄保护。候选 IO 先按物理 locator 合批，最多 16 页，不等待凑批。

反馈资源仍为同一组三槽；只 clear 身份域前缀中的 wanted/used/union，按 min(domain,65536) copy queue，不清无消费者的旧 queue 尾部。开启重要性才分配/clear/recover 相应 bitset。16,386 页密集域的默认 clear + queue copy 从 917568 B 降到 71700 B（均另加原 64 B header copy），减少约 92%；默认分配仍为 2753188 B，启用重要性为 3539428 B。snapshot 高水位及中间空洞仍计入 domain，不宣称 GPU buffer 动态缩容。

`NativeMaterialBindings` 按 UV ref、变换、地址模式、尺寸与 C/X/Y 查询数分组，生成 evaluator 局部 footprint。分组拓扑进入 program key，保证不同材质实例可以共享程序但不能共用错误的相等性假设。Color/Normal/ORM 仍各自计算过滤所需的 lambda，独立查表、采样和反馈。未引入长寿命 private 坐标缓存、跨图共用 residency 或省略 used 页。不同 UV/尺寸/变换的查询自动分组；不同 aniso 不影响共享基础 coord，但不共享其 LOD/采样结果。

### 5.2 诊断对照与 FPS 归因限制

此前 53.4→50.0 FPS 不能据此判定真实净退化，也不能倒推全部来自环境：旧两轮起跑的已渲染帧数不同；新增图像采集还发现首次 pipeline 编译期间存在约四秒空画面，必须排除后才能比较运行期清晰度。新 GPU 状态采集明确观察到 NVIDIA GTX 1650 Ti 90–91°C、软件热降频 Active，核心频率约 300–1320 MHz；同一版本随运行顺序也会变慢。保留原数值，撤回其整帧因果归因。

固定 1600×900、完整 131074 三角形、三张 8K、相同半径18m/角速度1.7rad/s，按 current→previous CPU→previous CPU→current 交替，四轮均从3个保护尾页起跑、8秒末当前缺页为零。两条路径使用相同新 shader、素材与其余机制；旧 CPU owner 仅在隔离浏览器按冻结源码替换，不进入生产。

| CPU 测量 | 旧调度 | 完整增量/宽裕 admission | 解释 |
| --- | ---: | ---: | --- |
| reconcileDemand 平均/调用 | 0.52048 ms | 0.16588 ms | 合计1429/1492次调用，约减少68% |
| 整个 observe 平均/调用 | 0.84618 ms | 0.51255 ms | 约减少39%，包含其内的 reconcile，不能相加 |

这是局部 CPU 计时，非整体 FPS 提速资格。四轮中首尾 current 的冷移 FPS 为56.2/45.3，previous CPU为52.1/44.9；热降频状态及频率已写入原报告，不能用均值掩盖顺序漂移。

全驻留诊断已改为同一浏览器/设备、同一规范 BC 页槽布局、同一材质与双 mip/梯度过滤，完整16386页常驻，仅切换已编译的 VT lookup+feedback 与直接槽寻址 pipeline。诊断额外图集334 MiB，非生产内存预算或普通硬件 mip-chain 基线。VT四段 NativeSurface GPU P50约6.42/6.62/6.49/6.88ms，直接寻址约4.13/4.00/3.93/4.46ms；支持该路径确有成本，热降频仍阻止精确税额与 FPS 外推。已人工查看两个固定镜头截图，画面一致。

同一设备另对共享/独立重算 footprint 做四组交替，四段 P50 的中位数约6.29/6.59ms。基础 coord 复用有局部 ALU 与 GPU 计时依据，但没有据此宣称跨硬件/全 Renderer 净收益。实验均只影响隔离测试浏览器，不提供生产 A/B owner。

### 5.3 可选策略与明确否决边界

`RendererOptions.virtualTextures.screenPriority` 默认 false。实现 coarse→中心重要性，保持物理合批，再在同 mip 的完整批次间按中心页数排序；上传按页优先中心。compute 重要性经过 mailbox 去重，fragment 保留同一完整位域；中心晚命中可以提升先前周边命中，overflow 保留其完整位图。所有 wanted/used 页仍独立保留。

严格先按中心拆批的原候选破坏合批，已删除。原图像试验还错误把启动空画面的 null 当零计入均值，该组不能证明清晰度收益，日志保留，不引用其均值。修正为先在远景编译、驻留收敛后再开始近景绕行；四轮均20份有效图像，far初始驻留130–137页。中心缺页像素样本均值：开启4.90%/6.22%，关闭8.27%/4.60%；中心结果小幅但不稳定，整幅亦无一致优势，默认不采用。这里统计第一张被诊断捕获的颜色源，并非所有材质图的精确覆盖指标；截图采集本身影响时序，不用于 FPS。

`RendererOptions.virtualTextures.prefetch` 默认 false。本地预测只对连续、同向 UV 区域移动生效，跳变、反向、静止或长间隔失效；最多一个邻页、32候选、一批8页、未用驻留32页，只用空闲物理槽，不为预取驱逐。priority=2；真实需求为1，已完成命中保留，未交付的晚预取取消旧 owner 后按实际优先级排队，防止长期停在低优先级队列。预取取消也扣 token：256KiB/32页 burst，256KiB/s/32页/s 补充，原网络/解码 credit 继续计费，不新增提交。

首轮绕行未限速候选发出222–245页，仅9–13页在实际需求前完成；后续排除首次编译、用匀速平移试验时，未限速候选发出845–1055页、提前命中138–167页，并显著增加请求。只限制同时在途不足以限制取消重发的长期成本，因此补上 byte/page token，不能把这些原候选记录成最终限速版本。限速版本以 `prefetch-budget.log` 及对应报告为准；没有证明稳定净收益，保持显式实验选项。

### 5.4 验证与产物

engine typecheck、新鲜 build:test、地形 typecheck/生产 build 通过。三个直接合同文件14项通过，新增覆盖 program 相等性分组/实例数据/priority 程序键、中心上传优先但完整保留祖先/周边、UV连续/反向/跳变、预取配额/流量预算/低优先级抢占/晚回执与 reset。

GPU streaming-vt-feedback、transparency-fragment-feedback、image-texture-residency、virtual-texture-debug 均通过：包括65537页 overflow/recovery、中心后命中提升、最高页1048575、身份域缩小再增长、360个独立逻辑采样例、实际 primary/query 细页收敛、BC7/BC5/R8、双 mip诊断及 preview abort/retry。真实默认页面九种模式、分页、源/mip、镜头和预览生命周期通过；开启两个可选策略的真实页面产生重要性反馈且正常提交，无页面/控制台/GPU错误及 device loss。最终流量限额只改变 CPU 预取预算，单独重跑直接合同和开启策略的浏览器链，不重新扩展无关全套验证。

原始数据/脚本位于 `.local/aerial-rocks-terrain/perf/round2/`：`map.json`、`cpu-final.json`、`resident-paired/`、`footprint-paired/`、`priority-clarity-steady/`、`prefetch-clarity-steady/`、`contracts-budget.log`、四个 `*-close.json`、`page-close.log`、`options.json`。未限速预取数值日志另存 `prefetch-clarity-steady.log`；限速日志为 `prefetch-budget.log`。早期原始图像报告被后续修正实验覆盖，早期数值日志保留，不能冒称早期逐图原始记录仍完整。

过程失败保留：`feedback-first.json` 为源码变更后忘记重建触发的 stale-build harness 拒绝，重新新鲜构建后通过；全驻留诊断脚本初次有括号语法错误，修正后 `node --check` 与真实对照通过。没有吞异常、放宽断言或改变材质/几何/分辨率来通过验证。本单元没有承诺正式 FPS 资格；热降频环境下尚无可靠整帧净提升数字。
