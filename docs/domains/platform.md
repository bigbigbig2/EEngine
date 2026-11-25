---
id: domains/platform
state: current
verifies:
  files:
    - engine/src/gpu/GraphicsContext.ts
    - package.json
    - tools/test-build.mjs
    - tools/gpu-oracle.mjs
    - tools/gpu-oracle/registry.mjs
    - validation/tools/generate-registry.mjs
    - validation/src/runner/run-case.mjs
---

# Platform & Validation Infrastructure

## 当前生产 Owner 与入口

| 组件 | 核心入口 | 职责 |
| :--- | :--- | :--- |
| **WebGPU 能力协商** | `engine/src/gpu/GraphicsContext.ts` · [WEBGPU 合同](../WEBGPU.md) | 只按实际启用特性协商 `requiredFeatures`/`requiredLimits`；禁止隐式降级或兼容性猜测。 |
| **测试产物构建** | `tools/test-build.mjs` (`npm --prefix engine run build:test`) | 生成新鲜 `engine/.test-dist` 并记录输入/输出指纹，防止已删除源码以过期构建残留。 |
| **真实 GPU Oracle** | `tools/gpu-oracle.mjs` + `tools/gpu-oracle/registry.mjs` | 通过 Playwright/Chrome 运行具名数值与生命周期 oracle；依用例校验测试构建身份。实际验证范围以该用例的消费者和断言为准。 |
| **浏览器场景验证宿主** | `validation/src/runner/run-case.mjs` + `validation/tools/generate-registry.mjs` | 独立 Document + 独立浏览器 Profile 执行注册 Case，聚合身份、错误、断言与 dispose；原始产物写 `.local/validation/`。 |
| **编辑快检** | `tools/check-quick.mjs`、`tools/check-docs.mjs`、`tools/check-artifacts.mjs` | 类型、文档路径及发布产物身份各有独立检查，不将可解析性当正确性。 |

命令、运行节奏和证据口径见 [VALIDATION](../VALIDATION.md)。
