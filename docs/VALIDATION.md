---
id: validation
state: current
verifies:
  files:
    - package.json
    - engine/package.json
    - engine/tests
    - tools/gpu-oracle.mjs
    - validation/package.json
    - validation/src/runner
---

# 验证入口（四层验证工作流）

按改动影响范围选择最小充分层级；不要求每次小改都跑全套构建、GPU 矩阵或正式性能基准。

## 1. 四层验证分级

| 层级 | 适用时机 | 标准命令（仓库根目录执行） | 典型耗时 |
| :--- | :--- | :--- | :--- |
| **L1 · Quick** | 日常编码、类型/局部 CPU 合同修改 | `npm run check:quick`（`engine` / `validation` / `examples` 三处 typecheck），再定向 `node --test engine/tests/<dir>/<file>.test.mjs` | 3–10 s（不含 typecheck 冷启动） |
| **L2 · Module** | 架构单元收口（检查 ABI、构建、相关合同与局部真实 GPU 数值/生命周期） | `npm --prefix engine run build:test` → 定向 `node --test ...` → 对应真实 GPU Oracle：`node tools/gpu-oracle.mjs <name>`（查名用 `--list`） | 10–60 s |
| **L3 · Integration** | 模块接入生产 Renderer、修改 FrameGraph/Residency/Browser 协议后 | `npm --prefix engine run build` → `npm --prefix validation run validate:registry` → `npm --prefix validation test` → 真实浏览器 Case：`node validation/src/runner/run-case.mjs <case-id>` | 1–3 min |
| **L4 · Qualification** | 大模块完整合流、发布前或性能重构收口 | 固定构建、设备、分辨率、质量档与预热窗口，运行 `validation/labs/architecture-reconstruction/run.mjs` 同条件串行 ABBA 与长序列画质检查 | 10+ min |

> **测试产物新鲜度规则**：读取 `engine/.test-dist` 的 Node 测试与 GPU Oracle 均不会隐式重建；修改 `engine/src/` 后需先运行 `npm --prefix engine run build:test`。GPU 作业严格串行。Node 测试一律在**仓库根目录**执行（部分合同按根相对路径定位 `engine/tools/*`，在 `engine/` 内执行会得到 `engine/engine/...` 假失败）。

## 2. 常用精确命令

- **全量 Node 合同与单测**：`npm run test:node`（先 `build:test`，再跑 `engine/tests/**/*.test.mjs`，单测超时 90 s）。其中依赖第 3 节外部环境的用例在缺环境时会失败，按第 4 节分类，不视为回归。
- **构建与校验基础设施自检**：`npm run test:infra`（`validation` registry 校验 + `validation` tests + `tools/tests`）
- **更新并核对浏览器 Case Registry**：`npm --prefix validation run generate:registry` 后运行 `npm --prefix validation run validate:registry`
- **GPU Oracle 清单**：`node tools/gpu-oracle.mjs --list`；条目登记在 `tools/gpu-oracle/registry.mjs`，`url` 默认由 `file` 推导，只有 `/__gpu-oracle/` 自检模块显式填写。
- **GI 画面效果测试**（改 GI、光照、材质后必跑）：`node tools/gpu-oracle.mjs gi-sun-bounce`（解析场景的太阳反弹能量与颜色）与 `node validation/labs/gi-visual/run.mjs --scene=sponza`（Sponza 固定机位截图对照 + 相机运动闪烁，输出 `report.html`）。说明见 [validation/labs/gi-visual/README.md](../validation/labs/gi-visual/README.md)。数值 oracle 通过不代表画面正确。
- **格式与风格检查**：`npm run format:check` · `npm run style`
- **分发包检查**：`npm --prefix engine run test:distribution`

### 当前已知基线（2026-11-20，Windows 本机，`npm run test:node`）

1159 项：通过 994 / 失败 164 / 取消 1（约 110 s）。失败不是新回归，归为两类，修复时按 Owner 迁移或删除，不放宽断言：

| 类别 | 典型表现 | 处理方向 |
| :--- | :--- | :--- |
| 环境缺口 | 原生 cooker 在系统 TEMP 建目录被拒（`Cannot create Catalog placement spool` / `create_directories`）、缺 `sharp` / `ffmpeg`、Node 无 `Worker`、未设 `UPSTREAM_GEOMETRY_SOURCE_DIR` | 按第 3 节补环境；不计入代码回归 |
| 测试过时 | geometry-product 系列 `reading 'has'`、web cooker ABI version mismatch、page reserved 字段、引用已退休模块（`frame_geometry_vertices` 等） | 随现役 Owner 迁移存活断言，删除退休表示测试 |

`tools/tests` 另有 4 项同类环境失败（TEMP 权限、子进程超时、未配置上游源码根）。`validation` tests 15/15 通过。依赖已退休 VG owner 的 L3 Case `virtual-geometry-component` 与 `geometry-product-scale` oracle 已删除，对应语义由 `node tools/gpu-oracle.mjs m3-virtual-geometry-culling` 与 `geometry-publication-batch` / `geometry-residency-replacement` 覆盖。

## 3. 外部环境前置条件（清晰区分环境缺口与代码回归）

部分离线工具与上游对照测试依赖本机可选环境，不纳入默认快速纯 Node 回归：
- **离线原生 Cooker 测试**：需已构建且可加载运行时 DLL 的原生 cooker（`npm --prefix engine run build:native-cooker`；若 Windows 报 `3221225794 / 0xC0000142` 表示运行时 DLL 不在 `PATH`）。
- **上游 Nyx 对照测试**：需设置环境变量 `UPSTREAM_GEOMETRY_SOURCE_DIR` 指向固定上游检出目录。
- **视频/图像感知指标测试**：需本机 `PATH` 中可用 `ffmpeg`。
- **浏览器 Dedicated Worker 流式测试**：Node 无浏览器 `Worker` 实现，相关端到端路径由真实浏览器 GPU Oracle / Validation Case 覆盖。

## 4. 失败处理与有效证据合同

- **分类优先于跳过**：遇到失败先区分「生产回归 / 测试自身过时 / 环境依赖缺失 / 退休 ABI」；严禁通过放宽断言、吞异常、用 Fake GPU 冒充真实 GPU 或跳过失败来制造通过率。
- **随 Owner 迁移断言**：退休旧 ABI 时，同步迁移存活语义断言到新 Owner，删除无生产消费者的旧表示测试。
- **诚实口径**：`validate:registry` 通过只证明清单合法，不代表 GPU 用例执行通过；局部 Oracle 通过不自动外推为整机 60 FPS 或全场景 AAA 资格。
- **浏览器证据目录**：宿主协议见 [browser-harness](contracts/browser-harness.md) 与 [validation-case](contracts/validation-case.md)；原始诊断产物默认写 `.local/validation/`，不纳入 Git。
