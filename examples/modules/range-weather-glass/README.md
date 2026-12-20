# M5 · 物理大气、体积云雾、表面天气与折射焦散专治靶场（`range-weather-glass`）

对应模块书：[M5-atmosphere-media-glass-weather.md](../../../docs/modules/M5-atmosphere-media-glass-weather.md) · 自动化用例：`validation/labs/proving-ground/pg-range-weather-glass/`。

## 静态照妖镜机位与 60 FPS 动态序列

1. `glass-caustics-optical`：厚双凸光学透镜、60° 棱镜、有色高脚杯与 `transmission = 0.25 / 0.50 / 0.85` 磨砂阶梯 + 局部聚光焦散（专查 Beer-Lambert、色散、TIR、多物体独立 AABB 弯曲焦散、聚/点光焦散与深度法线双边滤波）。
2. `glass-thin-nested-interior`：薄壁玻璃窗（`thickness = 0`）、两层前后嵌套玻璃瓶与室内屏外大折射角水晶球（专查零虚假折射偏移、嵌套双界面、屏外 CWBVH-8 室内着色零漏蓝天，以及 `interior-fog` 单次雾积分误差 `<= 1%`）。
3. `weather-eave-puddle`：半遮蔽屋檐廊道 + 露天玄武岩/拉丝金属广场（专查持久 `512² WorldWeatherClipmap` 屋檐干湿严格 0 渗透、延迟 `IOR = 1.333` 水膜清漆保留基底特性及 `HitLight` 倒影耦合）。
4. `fog-crepuscular-indoor`：左侧露天格栅云隙丁达尔光束 + 右侧无窗密闭暗室走廊同屏对照（同时测 `gi=1` 与 `gi=0`，专查退役 `LightShaftsPass` 后纯 3D Froxel 光束与 GI-OFF 密室零漏雾）。
5. `weather-24h-storm-cycle`（60 FPS `preTaa`）：24h 日出→正午→黄昏→月夜快速扫过 + 晴→雷暴闪电→积雪动态过渡（查 0 帧晴空/有云 IBL、闪电 3 帧起灭 0 残影、强闪电自动曝光防黑屏与空间水洼/积雪渐生）。
6. `glass-fog-corridor-sweep`（60 FPS `preTaa`）：相机连续穿梭雾区、薄窗、前后嵌套玻璃与厚透镜走廊。
