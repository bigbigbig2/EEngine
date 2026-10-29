# SSSR / Reflection Gallery

程序几何反射展厅，不下载 GLB 或纹理。盒体和球体共用两份源几何，启动时通过正常的 `cookSceneGeometryProductV1 → uploadCookedSceneProduct` 路径发布；不接旧 Scene adapter。

```powershell
cd examples
npm run demo:sssr-kitchen
```

地址：`http://127.0.0.1:5182/modules/sssr-kitchen/index.html`。只有一个自由相机：鼠标拖动环顾，WASD 移动，Q/E 升降，Shift 加速，Ctrl 慢行，H 隐藏面板。

## 观察内容

- 三条相同底色/金属度的地面，世界 X 从左到右粗糙度为 0.07 / 0.20 / 0.40，观察倒影清晰度、噪点和掠射角变化。
- 后排铬、拉丝银、金球体提供曲面法线、不同粗糙度和金属反射；桌面是另一张反射接收面，红球使用独立的 clearcoat（factor 1 / roughness 0.10）。
- 彩色竖灯条、镜墙边界标记、桌腿和细杆让断裂、漏反射、揭露与拖影更容易辨认。发光几何只提供可见/可反射辐射，不冒充照亮房间的局部灯或 GI。
- 勾选“移动青色目标”后沿地面左右移动发光小球，检查反射历史是否跟随、旧倒影是否消失。默认静止。
- 关闭 SSSR 时保留同一场景、材质、光照与相机，仅观察屏幕反射对最终颜色的影响。Debug lobe 选择只影响调试信号，最终画面始终消费有效的 base 和 coat。

默认 Balanced、全分辨率、固定曝光；一个无阴影方向光，常量线性 0.25 环境。AO、VSM、GI、Bloom、自动曝光关闭，FSR3 Native AA 默认开启；FSR3 可独立关闭，SSSR 本身有反射历史。面板显示实际提交 FPS 与画布尺寸，展开 GPU 状态可以看到 admission/deferred 计数。帧空位通知只重试渲染，控制器和目标动画仅在 RAF 更新。

屏幕外和被遮挡内容不能通过 SSSR 完整恢复，使用全局环境补缺；镜面球和镜墙也不是离屏反射探针。Hit/Miss 是当帧置信度，Temporal 是去噪后的入射辐射，不等于带材质响应的最终反射亮度。切换 SSSR 调试模式不再调用全局 camera-cut reset；颜色重建仍按自己的视图切换合同失效。观察面板等待 32 个提交帧，只表示观察预热，不宣称每像素反射历史已收敛。

## 验证

```powershell
npm run typecheck:sssr-kitchen
npm run build:sssr-kitchen
```

`node validation/labs/sssr-kitchen/gallery.mjs`（仓库根目录）检查开/关画面、近距离移动、移动目标、base history 和 coat temporal、释放生命周期，并在总览静止/近距离移动各采 24 帧 GPU timestamp。报告和 PNG 位于 `.local/validation/sssr-gallery/`。它不构成跨设备性能或完整动态画质验收；不能把旧 11 盒体场景的数据当成本展厅结果。

`capture.mjs` 保留更长的 Balanced/High 48 帧阶段计时，用于需要时专门采样。浏览器自动化入口为 `window.__sssrKitchen.report()`；加 `?devtools=1` 启用采样宿主。


## 机器诊断

新增 Samples、Variance、Receiver normal/roughness、Sampling、Reprojection reason。它们读取生产纹理/packed receiver 或由原分类/重投影阶段写入按需的 4P 诊断 buffer；没有独立反射算法。Samples 显示真实反射 sample count（不包含 FSR3 的颜色历史），源公式的上限随 alpha 在 8..32 间变化。Sampling 显示基础射线、方差增发、边界补发、quad 复制和 mirror 射线。Reprojection reason 区分全局 reset、motion invalid、hard replacement、surface 辐射/出屏拒绝、几何拒绝及两种接受分支。

Prefilter/Temporal 的入射辐射调试现在先反曝光并从 Rec2020 转为 Rec709，再以 c/(1+c) 显示；它是诊断亮度映射，不冒充最终 PBR 着色或源数据的无损编码。所有这些调试输出直接显示生产中间产品，不再经过最终颜色 FSR3。因此最终画面开启 Native AA，并不意味着 Sampling/History 调试也被颜色 AA 平滑。

Raw 是实际追踪及quad copy之后、空间降噪之前的辐射；Reprojected 是本帧选中的真实历史候选。二者只显示当前有效receiver域，按当前所选lobe在scratch覆盖前复制到8P临时纹理，退出视图后不再创建或复制。Endpoint使用按需4P buffer：黑色未追踪、紫色无效、橙色有效零长度、绿色亮度为`log2(1+世界长度)/8`。有效endpoint不等于有效屏幕命中。无需求的coat视图保持inactive。

新Balanced默认方差增发阈值`.0016`，是本地明确的质量/成本配置；源sample默认0。High仍为每quad4条、完整相同trace和denoiser。三条地面、真实coat和maxRoughness=.60不因性能采样缩减。

`node validation/labs/sssr-kitchen/reconstruction.mjs --fixed-path --label=final`集中保存新闭包的总览/移动、High/Balanced、三个新增视图及开关/移动目标截图，并保存静止48帧/移动24帧GPU原始采样和温度/频率快照。`--baseline --cost-only --fixed-path --label=before-final`仅访问5183的历史验证checkout；两版使用同一按提交帧推进的真实相机路径，不是生产A/B后端。原控制器按键移动证据仍由`gallery/diagnose`及reconstruction默认模式提供。输出在`.local/validation/sssr-reconstruction-2026-10-30/`；不覆盖旧评审。`analyze-diagnostics.mjs <输出目录>`统计实际诊断PNG。温控/时钟没有锁定，详见模块执行记录，不能把任意两组FPS当严格收益。

`node validation/labs/sssr-kitchen/diagnose.mjs` 保存 19 张诊断图和两段 24 帧采样，确认真实按键移动改变相机位置；`--reasons-only` 补充三张接受/拒绝原因图。`analyze-diagnostics.mjs` 在捕获后无损解码 PNG 并统计诊断颜色，不使用本帧 GPU→CPU 工作控制。输出位于 `.local/validation/sssr-review-2026-10-30/`。不同视图的 jitter phase 不同，跨图百分比是近似比较，不是同帧 MRT dump。`capture.mjs` 会显式关闭默认 Native AA，继续用于单独观察 SSSR 成本。
