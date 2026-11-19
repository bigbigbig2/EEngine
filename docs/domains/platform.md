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
| **Tier-2 真实 GPU Oracle** | `tools/gpu-oracle.mjs` + `tools/gpu-oracle/registry.mjs` | 通过 Playwright/Chrome 在真实 WebGPU 设备上串行运行具名数值与生命周期 Oracle，校验构建新鲜度与 GPU Error Scope。 |
| **浏览器场景验证宿主** | `validation/src/runner/run-case.mjs` + `validation/tools/generate-registry.mjs` | 独立 Document + 独立浏览器 Profile 执行注册 Case，聚合身份、错误、断言与 dispose；原始产物写 `.local/validation/`。 |
| **格式与风格守护** | `tools/format.mjs`、`tools/style-guard.mjs` | `npm run format:check` / `npm run style`。 |

详细操作命令与四层验证流程见 [VALIDATION](../VALIDATION.md)。
