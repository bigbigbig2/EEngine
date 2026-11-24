# Sea Island

程序化海岛示例。目标画面：海上竹岛与白灰色悬崖、浅滩青绿到深海蓝的海水、蓝天积云，以及月夜海岸。全部内容程序生成，不依赖外部模型。

在 `examples/` 运行：

```sh
npm run prepare:sea-island   # 离线生成 + cook，产物在 .local/assets/sea-island/
npm run demo:sea-island
npm run typecheck:sea-island
npm run build:sea-island
```

开发地址：`http://127.0.0.1:5192/modules/sea-island/index.html`。全库 `yarn dev` 下同一相对路径可用。

cook 依赖本机 native cooker。仓库内运行受源租约限制时，先 `node engine/tools/stage-native-tools.mjs`，再设置 `EENGINE_NATIVE_TOOL_DIR` 为它输出的目录。cooker 过期（报 `unknown option`）时用 `npm --prefix engine run build:native-cooker` 重编，需要 `UPSTREAM_GEOMETRY_SOURCE_DIR`（Nyx 检出）和 `CXX`（llvm-mingw clang++）。

## 当前状态：第 3 步完成（几何搭建完毕，效果未调）

- 环境：物理天空、太阳、空气透视、三层体积云、高度雾与太阳体积散射、VSM、FSR3（scale 1.0）、Bloom，全部使用现有生产实现。三个光照预设 Golden Hour / Sunset / Moonlight（占位），三个机位：俯瞰海岛、草地低机位、海岸。
- 第 2 步 岛体（`island.mjs`）：极坐标海岸线（东西约 400 m、南北约 300 m，西南小海湾），缓丘顶面 23–38 m；石灰岩崖壁按 1.7 m 岩层分层，软层内凹、层理暗线、赭色夹层、雨痕与竖向冲沟，底部有浪蚀凹槽、潮间带湿痕/海藻和倒石堆；海床由近岸沙色过渡到 −68 m 深水；22 块礁石、4 根分层海蚀柱（带凹槽、倒石堆和草顶）。
- 第 3 步 植被（`vegetation.mjs`）：3 种竹丛（每丛 11–16 根分节竹竿，节环、粉白节下带、二级枝、下垂披针形叶），2 种 10 m × 10 m 预烘草地块（各约 1700 株双面草叶）。叶片和草叶是真实双面几何，不用 alpha 贴图。695 个草地块按坡度倾斜铺满崖顶以内，209 个竹丛分布在 8 片竹林，避开地面机位。
- 全部内容是一个 GLB（地形 1 个 mesh + 植被 5 个 mesh 被 904 个节点复用），走 Weather 同一条离线 cook 链；节点复用在 release 中成为实例摆放，不是逐叶实例。
- 海面仍是不透明占位平板，海床在水面以下看不到。
- `H` 隐藏 UI，`Capture` 导出画面，Settings 面板含预设、机位、太阳、云、雾和 GPU 采样导出。`node modules/sea-island/capture.mjs` 批量截图到 `.local/showcase/sea-island/`。

已知效果问题（后续统一调）：整体偏暗、草地接近黑色；Golden Hour 太阳过低；月夜预设被曝光拉成白天；云边缘偏糊；竹叶在逆光下偏稀，翠绿感不足。

## 阶段计划

| 步 | 内容 | 改引擎 | 完成标准 |
| --- | --- | --- | --- |
| 1 ✅ | 空示例：天空、云、雾、VSM 与占位海面/岛台，接入示例库 | 否 | 三个预设都能出图 |
| 2 ✅ | 岛体：顶面高度场、沿岸线挤出的崖壁、海床与礁石，复用 Weather 的离线 cook 链，产物放 `.local/assets/sea-island/` | 否 | 海岸机位轮廓接近参考 |
| 3 ✅ | 竹子（分节竹竿 + 双面几何叶片）与预烘草地网格，GLB 节点复用成实例摆放 | 否 | 俯瞰机位的竹丛布局与竹影 |
| 4 | 低配水面：大平面 + SSSR + 天空反射 | 否 | 深海色与反射 |
| 5 | 月亮圆盘、星空与夜景曝光（先写设计） | 是 | 月夜构图 |
| 6 | 水面模块：FFT 海浪、菲涅尔、折射、深度吸收、焦散、岸线泡沫（先写设计与来源调研） | 是 | 浅滩、礁石、焦散、岸边浪 |
| 7 | 植被风动 | 是，单独工作线 | — |

## 已定决策

- 草不做逐叶顶层实例：先烘成 10 m × 10 m 草地网格，再以几百个实例铺满岛面（Pine Forest 已证明逐个散布物做顶层实例会拖垮可见性遍历）。
- 竹子和草暂不依赖植被工作线的新 cook 格式，该工作线完成后再迁移。
- 月夜由月亮占用太阳光源位：方向取月亮方向，强度约为太阳的 2.5×10⁻⁶，大气、云、雾、VSM 不改；偏蓝观感靠曝光与色调处理，不把主光调成蓝色。只新增月亮圆盘和星空层。

月夜预设在第 5 步之前只是低亮度冷色主光，不代表夜景画质。
