# EEngine 移植与来源账本

按领域查当前有效第三方来源、固定 Revision、许可证与核心适配边界。第三方随包 `LICENSE` / `NOTICE` / `source.json` 保留在 `engine/src/` 与 `engine/tools/` 对应实现目录。

| 领域 | 账本 |
| :--- | :--- |
| Renderer 历史移植与许可来源 | [Renderer（历史）](renderer.md)，现役消费见 Shading（历史见 Git） 与 Visibility（历史见 Git） |
| PBR / IBL / Specular AO / Visibility 基础数学 | [Shading](shading.md) |
| Cooker、Meshlet、Nyx 层次与函数映射 | [Geometry](geometry.md) · [函数映射 JSON](geometry-function-map.json) |
| GPU Work、VisibilityKey 与剔除参考 | [Visibility](visibility.md) |
| WebGPU 能力、资源与 FrameGraph | [Platform](platform.md) |

## 基本原则

- **AAA 画质与前沿架构优先（开放合法开源许可，禁止退化为低质玩具仓库）**：
  1. 若某领域存在真正达到高画质与工程水准的公开开源实现（涵盖 MIT、Apache-2.0、BSD、MPL、GPLv3 等合法公开开源许可证；本项目非闭源商业分发引擎，不人为设限排斥 GPLv3 等开源协议，仅禁止无许可闭源泄露代码），优先固定 commit revision 直接复用或逐阶段忠实核移植，并在本账本登记随包 `LICENSE` / `NOTICE` / `source.json`；
  2. 若某领域开源仓库仅为简化教学原型（如早期 WebGPU GI demo），只可抽取其经过验证的局部数学/数据结构，**严禁为了形式上满足“单一开源移植”而将粗糙玩具架构照搬进生产主链**；应结合顶尖 AAA 引擎公开技术方案（UE5、Frostbite GIBS、Embark Kajiya、AMD FidelityFX、NVIDIA SHaRC/NRD 等）与 SIGGRAPH / GDC / HPG 前沿论文（如 Two-Level Monte Carlo、Split Radiance Cascades、World-Space Persistent Reservoirs、Specular Manifold Sampling 等），以原生 WebGPU WGSL / TypeScript 实现或融合攻坚，并在账本中如实记录算法来源与本地适配边界。
- 源核对、独立语义验证和真实生产 GPU 消费齐备后，才提高采用声明；历史未采用或已退休研究不长期堆积在账本正文，可从 Git 追溯（如 `6c526446`）。
