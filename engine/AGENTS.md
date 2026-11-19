# EEngine 实现约束

## 依赖方向

```text
core
  ↑
scene / camera / light / animation / geometry / material / texture
  ↑
loaders

core + runtime assets
  ↑
gpu
  ↑
framegraph + render + shaders
  ↑
src/index.ts
```

- CPU 领域模块不得依赖 `render/passes`；Loader 不得创建长期 GPU owner；Pass 不得直接修改 Application World；`Renderer` 只作 composition root。
- 公开入口严格分为 `src/index.ts`（用户 API）、`src/assets.ts`、`src/integration.ts`、`src/devtools.ts`；GPU 表布局、内部 Buffer、Pass 和 Shader 变体默认内部。

## 性能与开源复用纪律

- 稳定帧不得无条件 readback、创建临时 command encoder 或提交空命令；相同 feature set 与尺寸应复用已编译 FrameGraph/Pipeline/BindGroup。
- 性能结论必须基于可归因的真实硬件计数或时间戳证据。
- 上游复用遵循 [根协作规则](../AGENTS.md) 与 [来源账本](../docs/porting/README.md)；不得因移植引入额外 JS 分配、全量复制、无界全屏扫描或 CPU readback。
- 按 [ADR-0020](../docs/adr/0020-clean-cut-renderer.md) 一次性切换并立即删除退休 owner，同步迁移存活语义断言。

## 验证

- 复用已安装依赖；按 [VALIDATION](../docs/VALIDATION.md) 选择 L1 Quick / L2 Module / L3 Integration / L4 Qualification 检查范围。
