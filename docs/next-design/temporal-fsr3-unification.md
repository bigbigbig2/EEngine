---
id: temporal-fsr3-unification
state: current
verifies:
  files:
    - OEngine/src/render/passes/fsr3
    - OEngine/src/render/temporal/NativeTemporalSeed.ts
    - OEngine/src/render/program
    - OEngine/src/render/pipeline/RendererCore.ts
    - OEngine/src/shaders/ambient_occlusion_composition.ts
    - OEngine/src/shaders/native_surface.ts
    - OEngine/src/debug/RenderDebugView.ts
---

# 统一 FSR3 Native AA 与 XeGTAO 消费

2026-10-29 用户明确批准以统一源算法替代 Native V2，本模块只处理重建、AO 合成和观察控制，不启动 directional AO、SCGI 输运重写或新 AO history。

## 生产闭包

Visibility/Depth → 原 XeGTAO Main/空间降噪 → Surface 间接漫反射合成及原位 Seed → SSR/环境 → 唯一 FSR3 → 曝光/Bloom/Present。1:1 为 Native AA，低内部尺寸为 Upscaling；模式只表述尺寸，不再选择第二套颜色算法。旁路要求内部/输出等大。

复用 FidelityFX SDK 1.1.4 `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`（MIT）已有完整移植：PrepareInputs 的前景 motion、reverse-depth scatter/clear，luma/SPD、Shading Change、PrepareReactivity、Instability、Accumulate（history/current filtering、locks、rectification）与 RCAS。保留本地 motion-valid/hard-identity 输入扩展及 GPU pre-exposure ratio，不把这些本地事实声称为上游算法。没有采用新的 AMD 版本、三方框架或 frame generation。

NativeTemporalSeed 保持 Surface 里的 position/material 复用、完整四字段 identity、唯一 command 与提交后 role；所有颜色尺寸都消费 classification。FrameProgram、缓存绑定、异步预热、reset/abort/retry、resize/epoch、空场景、三在途及 fence 退休切换到唯一 FSR3 owner。完整替代后删除 NativeTemporalV2 和 native_temporal_amd 的生产文件；原数值仅放 test reference。

## AO 与观察

GameTechDev/XeGTAO `a5b1686c7ea37788eeb3576b5be47f7c03db532c`（MIT）的 Main、Denoise 和 Hilbert/R2/NoiseIndex 保持。其 README/vaGTAO.cpp/vaTAA.cpp/IntelTAA.hlsli 明确为空间降噪加外部颜色 TAA，本轮不移植 Intel TAA 或建立 AO 独立 history。

`ambient_occlusion.va.fs::gtaoMultiBounce` 多项式 → ambient_occlusion_composition.ts → native_surface 环境 diffuse，单次施加；`vaMaterialInteraction.hlsl` 的 min(screen, material) 策略采用。已有 SCGI blend 中仅环境 fallback 改用补偿后颜色，已覆盖 GI 支路保持原处理，直接光/镜面不顺带乘屏幕 AO。

单帧 AO debug 在重建后显示当前空间输出，固定 phase。新增 ambient-occlusion-temporal 在重建前将 AO 灰度作为颜色输入，按统一 jitter/phase 重建后直接显示；unit exposure 明确传给重建器，真实 scene HDR 独立供原测光输入，Bloom 在此诊断不执行。没有第二颜色历史，视图切换使原颜色历史失效。正常场景不会执行这些诊断 pass。

FSR3 enable 后恢复 jitter，jitter 显式诊断切换使历史失效；AO 纯时域预览允许抖动，原输入/中间图仍无抖动。正常帧的 AO phase 不属于内容失效 key；改变物理半径等参数才重置对应颜色累计。

## Cost Card

设内部像素 I、输出像素 O。FSR3 persistent 为 16O+22I+32B；1:1 为 38N+32B，替代 Native V2 的 46N+32B（不含两边相同 Seed 52I）。1080p history 逻辑容量减少 8N=16,588,800B；不是 VRAM 峰值或性能收益承诺。

ADD：原生域回到 SDK depth scatter（每像素最多4次 atomicMax）、4I reconstructed buffer 的 clear/consumer 依赖；motion/depth/locks/instability 等源阶段临时产品按真实图分配。DELETE：Native raw-depth 双历史、receiver-index、Measure/Exposure/pull 专属链及其绑定；保留源阶段所需同义统计，不虚报删除。理想场景 scatter contention 低，预期需要工作集/缓存共同评估，最坏为大范围投影重叠和高 contention；本轮没有净提速目标或删算法阶段换预算。

AO multi-bounce 为每个环境 diffuse consumer 的 RGB 多项式 ALU，无新 texture/sample/dispatch/history。时域预览 ADD 一个 internal RGBA16F 灰度 pass 及4B unit-exposure upload，复用输出重建纹理；正常路径零诊断税。所有 GPU 工作仍在同一帧 command 内，无本帧读回控制、额外 submit 或全屏几何恢复。

## 集中验证

全部实现完成后再跑 typecheck/build:test、直接合同、独立 AO WGSL 数值、生产 FSR3 Native AA 动态 oracle 和实际 Renderer 生命周期；然后完整 Dungeon/客厅观察与开关/resize/模式往返。保留原失败，按实际代码根因修复，不缩场景或放宽数值门。正式 FPS/P95 提速声明不属于本次功能修复。
