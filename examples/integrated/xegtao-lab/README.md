# XeGTAO / Dungeon

使用完整 Dungeon Warkarma 场景观察环境遮蔽、降噪、重建法线、边缘连通性和深度金字塔。
完整画面可切换 AO 与时域抗锯齿；左键旋转、右键平移、滚轮缩放。

在 `examples/` 中运行：

```powershell
npm run cook:ao
npm run demo:ao
```

`cook:ao` 使用已有离线 cooker，以固定 High 配置生成几何包、schema4 纹理与材质清单，
完整核验后发布到 `.local/assets/dungeon/`，与 Dungeon 示例共享同一模型产物。需要已构建的原生几何 cooker、
固定版本 AVIF 工具、canonical resampler 与 `EEngine` 的 `build:test` 输出。
重新生成引擎工具输出可在 `engine/` 中运行 `npm run build:test`。

浏览器只加载该离线资源包，不加载原始 GLB，不启动 WebCook。
图像解码与 GPU BC 编码仍由现有材质准备流程完成。固定 High cook 不代表通过完整画质搜索。

原模型位于 Dungeon 示例的 `assets/dungeon_warkarma.glb`；来源和许可见同目录的 `SOURCE.md` 与 `LICENSE.txt`。
