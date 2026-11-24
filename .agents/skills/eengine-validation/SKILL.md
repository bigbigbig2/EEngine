---
name: eengine-validation
description: Use when choosing, running, or interpreting EEngine checks — after any edit, before a commit, when a test fails, when a build artifact (Web cooker WASM) may be stale, or when recording measured numbers. Covers check:quick, check:unit, test:node and its known-failure ledger, artifact receipts, and where results go.
---

# EEngine 验证

规则的唯一出处是 [docs/VALIDATION.md](../../../docs/VALIDATION.md)；本 skill 只给执行顺序。

## 节奏

| 时机 | 命令 | 耗时 |
| --- | --- | --- |
| 每次编辑 | `npm run check:quick`（三处 typecheck + 文档检查 + 产物新鲜度） | ~5 s |
| 改了纯逻辑模块 | `npm run check:unit`（`engine/tests/unit`） | ~5 s |
| 架构单元完成 | `npm run test:node`（全部 Node 合同/单元） | 分钟级，放后台 |
| 里程碑 | VALIDATION 里的闭合流程（GPU，严格串行） | 长，先报预计耗时 |

## 判读

- `test:node` / `check:unit` 对照 `tools/test-node-known-failures.json`：退出码 0 = 没有清单外失败。修好一项就删条目；新失败先分类（生产回归 / 测试过时 / 环境），不要加进清单掩盖。
- `artifacts` 失败 = 某个 `source.json` 的 `inputs` 与源码不符：先 `git diff <receipt 提交>..HEAD` 看是否逻辑改动，再按 receipt 的构建脚本重建（Web cooker：`EMSDK=<emsdk> node engine/tools/publish-web-geometry-cooker.mjs`），产物与源码改动同一提交。
- `docs` 失败：`verifies.files` 只列具体文件，链接相对文档自身目录。

## 记录

- 实测数字只写 `docs/performance/` 对应主题页，带日期、设备、代码版本或着色器哈希、工具与口径。
- 提交正文写实际跑了哪些检查、哪些没跑及原因。
