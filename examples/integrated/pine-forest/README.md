# Pine Forest

Poly Haven Pine Forest 的完整无水版本。保留原森林根放置与枝叶组件，使用既有 Scene Release V2、Native Material、Virtual Geometry、VT 与物理天空。默认日光视图关闭阴影、AO、SSR 和 GI。原项目来源：[Poly Haven Pine Forest](https://polyhaven.com/collections/pine_forest)，CC0。

在仓库根运行：

```powershell
npm --prefix examples run demo:pine-forest
```

打开 `http://127.0.0.1:5188/integrated/pine-forest/index.html`。固定输出1920×1080、DPR1；屏幕显示按窗口适配。相机菜单提供8个源参考视角。自由行走：点击画面捕获鼠标，WASD移动、Q/E升降、Shift加速、Esc释放；这是自由相机，不包含角色碰撞。

默认使用 `.local/assets/pine-forest/` 中已经发布的完整资产。可用 `PINE_FOREST_RELEASE_DIR` 指定其它已验证的同版本发布目录；运行页面不会启动Cook，也不会修改源资产。

需要重新生成时：

```powershell
npm --prefix examples run cook:pine-forest
npm --prefix examples run prepare:pine-forest
npm --prefix examples run build:pine-forest
```

Cook入口校验冻结依赖SHA，再使用现有Compiler的检查点；默认输入为 `D:/data/opensourceModel/forest/pipeline-2026-11-14/forest-cook-source-v2/forest.gltf`，输出为同根 `forest-full-cook-v1/`。`PINE_FOREST_PIPELINE_DIR` 可替换数据根，`PINE_FOREST_COOK_DIR` 可替换Cook输出。prepare只验证并原子发布既有产品，不Cook。静态构建按文件复制Release，避免Rollup持有整个包；所用图像kernel仍须遵循现有显式evaluation/production配置。

场景使用有界1GiB几何页预算、256MiB GPU几何元数据预算和128MiB描述符预算，按需分配；这些不是总显存承诺。Loader配置2,097,152个活动放置容量，保留全部2,069,874条运行时放置。没有修改SSE来补偿成本，也没有减少树木/草地密度。

状态菜单可导出实际Release、实例完整性、Loader读取、Geometry/VT驻留、publication和错误信息。`window.__pineForest` 提供相机切换、完整诊断、性能捕获及关闭操作，供本仓库的真实浏览器验证使用。加载时需等待模型/材质准备，单独天空帧不作为森林就绪。

树皮温和法线、单PBR混合、冷杉世界染色切片等是明确的离线近似；本示例不承诺与Cycles逐像素一致。源规格、旧失败和实际测量以 设计（原文已精简删除，见 Git `7241c20a^:docs/design/pine-forest-eengine-asset-pipeline-2026-11.md`） 与 执行记录（原文已精简删除，见 Git `7241c20a^:docs/implementation/pine-forest-eengine-execution-2026-11.md`） 为准。

冻结源位于 `D:/data/opensourceModel/forest/pipeline-2026-11-14/forest-cook-source-v2/`。`forest.gltf` 加其相对依赖 `geometry.bin`、`placements.bin` 与 `images/` 共90个文件、966,637,136B，可直接进入现有Cook；整个目录还含审计矩阵等旁文件，总1,182,028,557B。不能只复制734,662B的 `forest.gltf`。不需要用Blender重导出，也不需要生成巨大GLB。

既有Cook在 `forest-full-cook-v1/`，Compiler wall725.20秒；完整网络Release786,781,009B。日常启动直接使用 `.local/assets/pine-forest/`。需要隔离重Cook时，在仓库根设置新输出再运行：

```powershell
$env:PINE_FOREST_COOK_DIR = 'D:/data/opensourceModel/forest/pipeline-2026-11-14/forest-full-cook-next'
npm --prefix examples run cook:pine-forest
# 需要发布新结果时再运行；它会验证并替换本地示例使用的Release。
npm --prefix examples run prepare:pine-forest
```

基础光照固定机位截图：`node tools/pine-forest-pipeline/validate-showcase.mjs .local/pine-forest/new-capture`，需从仓库根执行，输出目录必须为新目录。该入口不拦截shader、不修改材质或SSE、不重Cook。现有0.5阈值植被画质仍待修正；0.25是局部诊断候选，未写入正式Release。

2026-11-16 跟随远程 `ab8350a9` 恢复稳定 NativeSurface／SSSR 生产链，移除已退休的 `materialQuality` 配置；首次进入和释放后重挂均等待完整 `prepare(scene)`，保留全部布局。诊断同时报告 Bootstrap 与 Bloom/FSR/jitter 关闭状态。截图入口加 `--lifecycle` 可验证释放、完整重挂、重新收敛及几何资源最终归零；若初次收敛画面已有独立通过记录，加 `--lifecycle-only` 只等待首张场景帧作为释放前置，再测重挂，不重复初次收敛。它不跳过重挂后的完整实例与画面检查。
