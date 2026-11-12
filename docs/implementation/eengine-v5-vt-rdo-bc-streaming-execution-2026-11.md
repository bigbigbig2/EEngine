---
id: eengine-v5-vt-rdo-bc-streaming-execution-2026-11
state: current
verifies:
  files:
    - docs/design/eengine-v5-vt-rdo-bc-streaming-2026-11.md
    - docs/porting/renderer.md
    - docs/specs/offline-asset-release-v2.md
    - engine/src/assets/ImageTextureProduct.ts
    - engine/src/gpu/VirtualTextureResidency.ts
    - engine/src/gpu/VirtualTextureFeedback.ts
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
