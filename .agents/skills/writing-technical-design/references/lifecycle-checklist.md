# 生命周期清单

每一项都要能指到源码（函数或回调名）。没有这一项时写"无"和原因，不留空。

| # | 项 | 要回答的问题 | EEngine 里常见的落点 |
| --- | --- | --- | --- |
| 1 | binding | bind group 何时创建、按什么身份缓存、什么时候重建 | owner 内 `#group = { key, group }`；资源身份变才重建 |
| 2 | reset | 哪些事件清历史 / 重建 owner；下一帧看到什么 | `resetHistory`、profile 变化、调试视图 |
| 3 | 容量与溢出 | 每个缓冲 / 图集的上限、超出时的语义（拒绝整项、降级、计数、报错） | 设置默认值；cook 侧硬上限报错，不静默降级 |
| 4 | commit | 什么时候结果对消费者可见 | `observeSubmission({ submitted })`；完整后才进表；行键最后写 |
| 5 | abort / retry | 命令中止或失败时回退什么、谁重试 | `aborted` / `failed` 回退；`GiGpuOwner.releaseUnsubmitted` 释放本命令新建资源 |
| 6 | 异步交错 | 后台 pump / Worker 跨 `await` 时帧继续编码，怎样不违反帧边界断言 | 先用非抛出谓词（`queryBindingsReadable` 等）判断，不满足留给下次 |
| 7 | 设备丢失 | 谁监听 `device.lost`、之后帧绑定什么 | owner `valid` 变 false；绑定中性产品，不重编材质 |
| 8 | 退役 | 资源在哪个 fence 之后释放；槽复用时旧引用何时离开表 | `retire(fence)`；`releaseWorld` 等全部退役 |
| 9 | 一次性切换 | 新闭包验证后，哪一个提交同时切换全部生产 ownership 并删除旧 owner | 删除边界一节列出；无 A/B、无 adapter |

另外写清：

- **就绪条件**：什么状态下产品 `active`，未就绪时消费者拿到什么（中性纹理、alpha 0 等）。
- **多 View**：哪些资源按 World 一份、哪些按 View 一份，谁驱动共享部分（主 View）。
- **禁止项**：没有本帧 GPU→CPU→GPU 控制、没有功能私有 submit、稳定帧不 readback。
