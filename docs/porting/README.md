---
id: porting/readme
state: current
verifies:
  files:
    - engine/src/index.ts
    - engine/src/render/assets/atmosphere/source.json
---

# EEngine 移植与来源账本

按领域查当前有效第三方来源、固定 Revision、许可证与核心适配边界。第三方随包 `LICENSE` / `NOTICE` / `source.json` 保留在 `engine/src/` 与 `engine/tools/` 对应实现目录。

| 领域 | 账本 |
| :--- | :--- |
| Renderer 历史移植与许可来源 | [Renderer（历史）](renderer.md)，现役消费见 [Shading](../domains/shading.md) 与 [Visibility](../domains/visibility.md) |
| PBR / IBL / Specular AO / Visibility 基础数学 | [Shading](shading.md) |
| Cooker、Meshlet、Nyx 层次与函数映射 | [Geometry](geometry.md) · [函数映射 JSON](geometry-function-map.json) |
| GPU Work、VisibilityKey 与剔除参考 | [Visibility](visibility.md) |
| WebGPU 能力、资源与 FrameGraph | [Platform](platform.md) |

## 基本原则

- **AAA 画质与前沿架构优先（禁止退化为低质玩具开源）**：
  1. 若某领域存在真正达到 AAA 画质与工程水准的许可兼容开源实现，优先固定 commit revision 直接复用或逐阶段忠实核移植，并在本账本登记随包 `LICENSE` / `NOTICE` / `source.json`；
  2. 若某领域缺少 AAA 级 MIT/Apache 开源实现，**不得为了形式上满足“单一开源代码移植”而退而采用效果粗糙的玩具/教学仓库**；应主动研读顶尖 AAA 引擎公开技术方案（UE5、Frostbite、RDR2、God of War、Driveclub、The Last of Us 等）与 SIGGRAPH / GDC / HPG 前沿论文，严格遵循合规边界（不复制闭源代码），以原生 WebGPU WGSL / TypeScript 完整重写并复现其全部核心算法、物理方程与工程架构，并在账本或工作线设计中记录算法来源与本地 WebGPU 实现细节。
- 源核对、独立语义验证和真实生产 GPU 消费齐备后，才提高采用声明；历史未采用或已退休研究不长期堆积在账本正文，可从 Git 追溯（如 `6c526446`）。
