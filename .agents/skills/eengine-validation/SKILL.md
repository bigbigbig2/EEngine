---
name: eengine-validation
description: Use when choosing, running, or interpreting EEngine checks, including before a commit, after a test failure, and when verifying artifact freshness or recording performance evidence.
---

# EEngine 验证

以 [验证入口](../../../docs/VALIDATION.md) 的命令和证据口径、根 `AGENTS.md` 的节奏、当前模块卡的验收为准。

1. 先明确本次要证明的是文档路径、编译、数值、真实 GPU 消费、生命周期还是性能；选最小命令。不自动把静态检查升级成全量或 GPU 检查。
2. 用新鲜构建、同条件对照和正确的宿主。收据失效找实际 producer 重建，不手改 hash。GPU 串行、长任务后台；只读评审不自行跑检查。
3. 先分类再处理。已知失败对照不是全绿，跳过与缺环境不是覆盖；不自动刷新失败台账或放宽门槛。实测写性能页，工作线和提交只记证据链接、结论和未验证项。
