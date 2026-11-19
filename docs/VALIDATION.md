---
id: validation
state: current
verifies:
  files:
    - engine/package.json
    - engine/tests
    - tools/gpu-oracle.mjs
    - validation/package.json
    - validation/src/runner
---
# 验证入口

按改动选能判定问题的最小检查。日常开发按需编译或诊断。单元收口检查该闭包的正确性、容量和生命周期。完整场景及正式性能在模块接通后的集成阶段集中检查。已覆盖且未受影响的测试可沿用其适用证据。

| 要确认的事 | 从仓库根目录运行 |
| --- | --- |
| TypeScript 编译 | `npm --prefix engine run typecheck` |
| 特定 CPU / 合同 | `node --test engine/tests/<具体文件>.test.mjs`。读取 `.test-dist` 的用例使用当前构建，缺失或过期时运行 `npm --prefix engine run build:test`。 |
| GPU 数值、绑定和局部真实消费 | `node tools/gpu-oracle.mjs --list` 查名，`node tools/gpu-oracle.mjs <name>` 跑单个。需要新鲜 `build:test`，只协商对应 oracle 声明的能力。 |
| 浏览器场景和真实 Renderer 接线 | `node validation/src/runner/run-case.mjs <case-id>`。已登记项见 [浏览器 registry](../validation/registry.generated.json)。 |
| 浏览器协议或 registry | 修改协议按需跑 `node --test validation/tests/<具体文件>.test.mjs`。修改 case 配置后用 `npm --prefix validation run generate:registry` 更新，再用 `npm --prefix validation run validate:registry` 核对。 |
| 分发产物 | `npm --prefix engine run build` 生成发布包。独立消费者安装及浏览器检查见 [分发验证](../README.md#user-api)。 |

普通开发无需 clean revision、全套构建、GPU 矩阵或证明账。常规工具不隐式重建过期测试产物，GPU 作业串行。旧 Project OS、vibe、changed coverage、claim/check registry 和文档 CLI 已退休。现行浏览器 case registry 只服务显式浏览器验证。

<a id="validation-failure-contract"></a>

## 失败与有效证据

- 先确认真实入口、目标分支和独立预期。验证正常成功、边界和拒绝；真实消费要看到有效的生产数据。源码形状、mock 或出图本身给不出 GPU 数值或性能结论。
- 保留原输入、结果、日志和构建身份。先区分实现、架构、旧 ABI、fixture、生命周期、GPU 数值、工具环境和性能；修正根因后再重跑原例和受影响的检查。超时、中断、空产物、跳过和不可用设备都按实际状态记录。
- 旧 ABI 表示断言随 owner 替换迁移或删除。材质、导数/LOD、normal、coverage、HDR/preExposure、motion、publication atomicity、abort/retry、loss、唯一 writer、完整 tail 和 fence 退休仍由新 owner 验证。禁止吞异常、跳必要断言、放宽容差、缩场景或加测试专用生产 fallback。设计变更按数值和授权更新预期。
- 结果写入所属模块执行记录。分别交代实现、局部真实验证、整机集成和尚欠证据。组件通过、容量有界和场景净收益分别需要对应证据。正式性能固定构建、设备、相机、质量档、预热和统计窗口，记录真实样本和相关 owner/整帧指标。

浏览器结果按 [宿主协议](contracts/browser-harness.md) 和 [Case 合同](contracts/validation-case.md) 聚合身份、错误、断言与 dispose。浏览器原始产物默认放 `.local/validation/`。保留有引用的原失败、最终证据及输入身份。可再生成且无当前消费者的 staging、缓存和临时诊断可以从工作区移出。
