# EEngine 实现约束

## 职责

`EEngine` 拥有引擎运行时库、WebGPU 后端、GPU Render World、渲染管线与运行时资产加载。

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

- CPU 领域模块不得依赖 `render/passes`。
- Loader 不得创建长期 GPU owner。
- Pass 不得直接修改 Application World。
- `Renderer` 是 composition root，不继续吸收算法实现。

## Public interface

- 普通用户能力由 `src/index.ts` 导出；高级资产、外部 source 与诊断分别由同包 `src/assets.ts`、`src/integration.ts`、`src/devtools.ts` 导出。不提供通配 internal/advanced 出口。
- 新公开类型必须说明生命周期、错误模式和性能特征。
- GPU 表布局、内部 Buffer、Pass 和 Shader 变体默认保持内部。

## 性能纪律

- 稳定帧不得无条件 readback、创建临时 command encoder 或提交空命令。
- 相同 feature set 和尺寸应复用已编译 FrameGraph/Pipeline/BindGroup。
- 全屏 Pass、每材质循环与逐 mip Pass 应记录预期成本和替代方案；真实 GPU 时间与正式对比在整链性能验收时集中测量，不阻止模块编码。
- 性能结论使用能归因到改动的计数或时间证据。按实际诊断需要增加计数器或 debug view。

## 开源实现与基础库复用

- 上游复用与采用证据遵循 [根协作规则](../AGENTS.md) 和[来源账本](../docs/porting/README.md)。C++/Rust/native 上游可作为 cooker、WASM/native tool 或 CPU reference，GPU 路径应按 WebGPU 的能力、布局和生命周期适配。
- 数学和材质实现也必须对齐坐标系、矩阵布局、深度范围、切线空间、颜色空间、BRDF 和数值容差；短函数不能成为无验证重写的理由。
- 上游实现如果导致额外的 JS allocation、全量复制、固定全屏扫描、每材质 draw、CPU readback 或不可解释的 GPU 长尾，必须保留算法参考但拒绝其 runtime 结构。
- 按 [生产切换原则](../docs/adr/0020-clean-cut-renderer.md) 和所属模块的执行记录退休旧 owner。迁移对应表示测试，存活语义由新 owner 验证。

## 验证

- 复用已安装依赖。依赖、lockfile、CI 或干净复现确有要求时安装。
- `tests/unit|contract|oracle|guard/` 覆盖局部合同，`validation/` 承担独立浏览器场景。按 [验证入口](../docs/VALIDATION.md) 选择范围。高风险 ABI、数学、资产解析或 GPU 消费补必要的独立检查，完整浏览器场景和正式性能按集成阶段安排。
