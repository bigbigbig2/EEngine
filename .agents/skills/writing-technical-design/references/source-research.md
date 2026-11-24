# 来源研究与映射

## 找来源

1. 先找许可兼容（MIT / BSD / Apache / Zlib）的**完整实现**：FidelityFX SDK、XeGTAO、Godot、Takram、WickedEngine、Solstice、Bevy 等。读源码，不只读 README。
2. 再读论文和厂商技术文章（GDC / SIGGRAPH / 官方文档）补语义。
3. 本地参考副本放 `.local/ref/<repo>`（稀疏 checkout，不提交）。
4. 每条结论标版本：`<repo>@<40 位 revision>`，日期。博客 / 演讲只作"观察到的行为"。

## 映射到本地

在设计「来源」一节，每个来源一行，逐阶段写：

| 源阶段（文件::函数） | 输入 → 输出 | 分支 / 回退 | 本地阶段（owner / shader / 函数） | 差异 |

差异必须写全：运行时 vs 离线、稀疏 vs 密集、被省掉的 pass、改过的阈值。不静默简化所选档位。

## 性质（选一个，如实）

| 性质 | 条件 |
| --- | --- |
| 直接依赖 | 固定版本的上游代码原样编进来（vendor 目录带 LICENSE / NOTICE / source.json） |
| 忠实移植 | 逐函数改写成 WGSL / TS，语义一致；有 CPU 或 WGSL oracle 对照 |
| 参考架构 | 借用数据组织或阶段划分，代码本地写 |
| 本地集成 | 本地机制，只在接口上对齐某个来源 |

"已采用"需要三项证据：源码核读、WGSL / CPU oracle、真实生产 GPU 生产者到消费者。缺一项就不写已采用。

## 账本

`docs/porting/renderer.md` 每个来源一行：链接 + revision + license | 源参考文件与函数 | 本地 owner → 产品 → 消费者 | 采用状态与边界。随包许可文件写在该节开头。退休的来源：划线并写退役提交，或按账本规则从正文删掉（Git 可追溯）。重写设计时必须同步检查该节每一行是否还和源码一致。
