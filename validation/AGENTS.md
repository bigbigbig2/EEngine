# Validation 宿主约束

- 每个 Case 使用独立 Document、WebGPU 生命周期与唯一 registry ID。Runner 负责执行和结果聚合，渲染算法与示例留在各自 owner。
- 使用独立浏览器 profile。`passed` 同时要求身份新鲜、错误聚合、Case 断言和 dispose。`unsupported` 只用于真实的能力不足。
- 自动 case 位于 `cases/`，观察实验位于 `labs/`，本机诊断默认写仓库根 `.local/validation/`。选择检查与 registry 命令见 [验证入口](../docs/VALIDATION.md)。
