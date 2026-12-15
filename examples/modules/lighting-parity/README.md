# Lighting Parity · Cycles 观感对标

全程序化（含纹理）的室内光照对标场景，用来和 Blender Cycles 做同场景、同相机、同显示变换的 A/B 对比。场景中每种材质与灯光都能被 T1 导出器一比一映射到 Cycles（见 [MASTER.md](../../../docs/MASTER.md) 与 [M0 真值标尺](../../../docs/modules/M0-truth-and-roofline.md)）。

## 区域

1. **主厅**：北墙三扇高窗斜射阳光（窗格光斑、近 / 远半影）；红 / 绿 / 砖墙（色溢、法线贴图）；清漆木地板与抛光大理石（ORM 粗糙度变化）；金属粗糙度阶梯 `0.05–0.8`；镜面铬球、拉丝金、清漆车漆、粗糙非金属、棋盘贴图球；细腿桌与地面箱体（接触阴影）；alpha 玻璃隔断；天花板天井（物理天空天光）。
2. **走廊**：无直射阳光；暖色 / 青色点光、聚光（柔边光斑）、面光灯箱、自发光灯牌；其余只靠主厅多次弹射。

## 运行

在 `examples/` 目录执行 `npx vite --config modules/lighting-parity/vite.config.ts --open /modules/lighting-parity/index.html`。数字键 `1–6` 切换机位，`P` 暂停。

URL 参数：`?view=hall|floor|shafts|corridor|atrium|glass`、`?exposure=auto|fixed`、`?fixedExposure=3.2`、`?profile=quality|performance`、`?paused`、`?ecp=1`。

二分开关（与 gi-lab 同名）：`?gi=0`、`?vsm=0`、`?ao=0`、`?ssr=0`、`?sky=0`（不启用物理环境）。2026-12-10 用 `?vsm=0` 定位了「开 VSM 时玻璃不可见」的缺陷。

## 对比

```
node tools/diagnostics/compare-renderers.mjs --case pg-lighting-parity [--reference]
```

产物在 `.local/diagnostics/compare-<时间>/<机位>/`：引擎、EEVEE、Cycles 三张图、三联图与 `summary.json`。
