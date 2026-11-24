---
id: porting/readme
state: current
verifies:
  files:
    - engine/src/index.ts
    - tools/atmosphere-port/README.md
---

# EEngine 移植与来源账本

按领域查当前有效第三方来源、固定 Revision、许可证与核心适配边界。第三方随包 `LICENSE` / `NOTICE` / `source.json` 保留在 `engine/src/` 与 `engine/tools/` 对应实现目录。

| 领域 | 账本 |
| :--- | :--- |
| Renderer、V6 管线、效果、资产与 GI | [Renderer](renderer.md) |
| PBR / IBL / Specular AO / Visibility 基础数学 | [Shading](shading.md) |
| Cooker、Meshlet、Nyx 层次与函数映射 | [Geometry](geometry.md) · [函数映射 JSON](geometry-function-map.json) |
| GPU Work、VisibilityKey 与剔除参考 | [Visibility](visibility.md) |
| WebGPU 能力、资源与 FrameGraph | [Platform](platform.md) |

## 基本原则

- 优先固定版本复用或忠实核移植成熟实现；仅当许可、平台、语义或成本明确不匹配时再本地适配，并记录具体差异。
- 源核对、独立语义验证和真实生产 GPU 消费齐备后，才提高采用声明；历史未采用或已退休研究不长期堆积在账本正文，可从 Git 追溯（如 `6c526446`）。
