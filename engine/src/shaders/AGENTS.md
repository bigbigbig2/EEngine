# Shader 所有权

- WGSL 与 CPU ABI 必须有单一事实源，禁止在多个调用点重复硬编码 offset/stride/bit layout。
- `oracle`、`generated` 和可读重写版本并存时，必须标明实际运行 source-of-truth。
- Shader 变更必须记录 workgroup size、资源访问模式、原子竞争和目标 WebGPU capability。
- 软光栅需与硬件路径共享 VisibilityKey、深度约定、边规则和材质解析结果。
- 按 [验证入口](../../../docs/VALIDATION.md) 核对单元的数值、覆盖、生命周期和真实 GPU 消费。编译结果只支持构建结论。

- 当前 [联合迁移](../../../docs/core-reset/transport-replan-v2.md) 的普通/复杂光学 Shader 由实际任务域特化，热路径只访问必要状态；异常/缺页/歧义真实补查。不得根据代码体量推定具体寄存器溢出或硬件占用；隔离机制风险点测与完整切换后的 PMU/普通帧证据分开。
