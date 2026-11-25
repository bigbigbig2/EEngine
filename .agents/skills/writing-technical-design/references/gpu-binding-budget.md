# GPU 能力与绑定预算

[EEngine 能力合同](../../../../docs/WEBGPU.md)与当前 `RendererCore` 的协商是入口，规范和目标 device 的能力是判据。不要拿通用默认表替代真实 profile，也不要拿开发机上限当所有目标。确需核对 API/格式时用本仓库 [WebGPU skill](../../webgpu/SKILL.md) 与规范。

1. **锁能力口径。** 记目标 profile、已请求与实际获得的 `device.features` / `device.limits`、相关 WGSL language features。分开产品必需、可选同语义 specialization、不支持时的中性/拒绝语义。不要用编译失败探测能力。
2. **按实际 pipeline 的 shader stage 核算。** 看完整显式 layout、生成变体与共享 include，不以 shader 文字里看得见的引用数替代布局可见性。共用 layout 的额外条目也入账；对照新增 layout 对旧消费者和 cache key 的影响。
3. **核对容量与数据语义。** 绑定数之外，按机制查询绑定字节、动态偏移与对齐、纹理 extent/层数和采样/存储/render 格式、颜色附件字节、shared memory、dispatch/indirect 范围及并发读写。只展开受影响的限制，不发通用规范抄表。

| Pipeline / variant / stage | 计算需求 | 可依赖的设备能力 | 证据 / 缺口 |
| --- | --- | --- | --- |
| `<pass> / <variant> / <stage>` | 按 group 和 stage 列 buffer、storage/sample texture、sampler、uniform、动态项；补最紧的字节/格式/dispatch 限制 | `需求 / 协商上限`；列 feature 与估算来源 | 绑定构造、生成入口、设备记录；未实现标计划 |

超限没有固定改造优先级。比较移除未用绑定、阶段专属 layout、合并表、重算、改变表示、拆 pass、协商能力的**净代价**：访问相干性、上传、带宽、绑定/命令、PSO、设备覆盖和写域。不得为塞进表而截断身份、截断工作或丢失无效语义。功能替换仍只留一个生产 owner，能力 specialization 不得复活旧管线。
