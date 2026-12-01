# GI Lab · Cornell & 动态全局光照实验台

纯程序化 WebGPU Native GI（Scheme S）展示与验证实验台，替代原已退休的离线 `scgi-cornell-box`。无需下载外部模型或离线 cook，直接运行即可验证 G1–G4a 完整链路。

## 场景五大验证区

1. **主厅 · Cornell Sun Hall**：红/绿经典侧墙、灰白顶地、高低双盒与中心白球，直观观察多反弹色溢（Color Bleeding）与 GI 开关对比。
2. **动态遮挡与运动体区（G3a）**：可滑动天窗挡板（手动滑块或自动往复开合）与轨道移动彩色反弹盒，验证局部 SDF/Surface Cache 失效与动态体提权/降权（不触发全量重建）。
3. **深暗隔间与局部光区（G3b）**：右侧连通的封闭暗室，内置可巡游/变色点光源（`GiLightGrid`）与可切换自发光灯牌，以及窄缝暗角用于高曝光萤火虫/天空泄漏检查。
4. **粗糙镜面阶梯区（G4a）**：左侧遮蔽展区包含 5 级粗糙度地砖（`0.05–0.95`）与金属/非金属对比球阵，验证 `GiRoughSpecular`、SSSR 衔接与室内镜面遮挡。
5. **柱列、双面布幔与薄墙漏光区**：北侧露天中庭前的细柱列、90° 柱脚折角、双面挂毯与背靠烈日的 0.22 m 薄墙暗室，专门复现与压测细柱边缘白块、折角抖动、绕柱大面积 disocclusion 与薄墙漏光。

## 运行命令

在 `examples/` 目录执行：

```bash
npm run demo:gi
```

也支持 URL 参数做快速二分与自动化采集：
- `?gi=0|1`、`?vsm=0|1`、`?ao=0|1`、`?ssr=0|1`、`?profile=performance|quality`
- `?exposure=auto|fixed`、`?fixedExposure=2.5`、`?view=cornell|alcove|specular|pillars|thinwall|shutter`
- `?paused`、`?devtools=0`（自动化步进通过 `window.giLab` 驱动）
