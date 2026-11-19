# Layered Transparency Lab

独立 Material & Transparency Pavilion。开放式建筑展厅、石材/陶瓷/金属、对比背景、六块双面透明薄片与透明球，采用现有 GPU-Driven Geometry、Native Surface、K=4 layered OIT 与物理天空 IBL。没有大地形、云或 Fog。默认原生比例 **1**、VSM + SSSR + FSR3 开启，Bloom / AO / Surfel GI 关闭。

在 `examples/` 运行：

```sh
npm run demo:transparency
npm run typecheck:transparency
npm run build:transparency
```

打开 `http://127.0.0.1:5188/modules/transparency/index.html`，全库 server 可用相同相对路径。独立构建输出 `examples/examples-static/transparency/`，用 HTTP 服务该目录。5188 避开既有 Sponza 端口。无外部模型与下载；小型几何仍使用现有 Runtime Geometry Cook。

## 预设与能力

| 预设 | 实际输入 |
| --- | --- |
| Glass Gallery | 默认展厅，六块薄片 + 一个双面透明球；alpha 0.38 |
| Layered Colors | 八层强色面片，展示近层与远层累积 |
| Crossing Surfaces | 八块交叉薄片，改变真实前后关系 |
| High Alpha | alpha 0.96 的交叉表面，可在 0.90–0.99 间调节 |
| Overdraw Stress | 用户手动选择的 32 层大面积重叠；alpha 0.22 |

层数 1–32 控制实际 scene 对象，未使用 alpha=0 来隐藏压力工作。只有 Gallery 中固定六片 + 球；层数控件在 Gallery 禁用。所有预设恢复材质、运动、VSM、SSSR、曝光、Bloom、FSR 与 renderScale。Animate 改变面片真实姿态，停止时恢复布局。

Settings 默认隐藏，支持 alpha、roughness、metallic、层数、运动、VSM、SSSR、曝光、FSR、Bloom、Geometry/SSE、实际 Renderer 调试视图和原有 DevTools。`H` 隐藏全部界面，Capture 导出实际下一次提交的画布；Diagnostics 采集完整 command、阶段与 work 统计并导出 JSON。

这是 **Alpha Blend**，不是物理折射/Transmission。四个最近量化深度层顺序合成，更远层为加权近似；不是任意层数的精确 OIT。薄片双面，球有前后表面，不投透明太阳阴影。实体 VSM 可遮挡透明表面的太阳直射；SSSR 对实体反射路径工作，不声称透明命中或透明专用反射。

现有 `NativeTransparency.ts` / `native_transparency.ts` 是唯一生产 owner；本示例没有新增 OIT 算法或 GPU 提交链。球构造直接复用旧本地示例，仍走 Geometry→Product→Virtual Geometry。成熟算法来源和采用边界保持在 `docs/porting/renderer.md`。

五个预设已真实 WebGPU 出图、采样并释放资源。详细结果、截图和局限见 集中实施记录（原文已精简删除，见 Git `7241c20a^:docs/implementation/weather-transparency-showcases.md`）。原始资料在 `.local/showcase/`。默认展厅与压力模式工作量不同，FPS 差异不能作为渲染算法优化的证据；精确画质/复杂折射不在已支持范围。
