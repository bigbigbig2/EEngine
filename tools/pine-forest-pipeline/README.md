# Pine Forest 离线工具

当前生产入口是[示例说明](../../examples/integrated/pine-forest/README.md)中的 `cook:pine-forest`、`prepare:pine-forest` 和 `demo:pine-forest`。最终资产路径与统计见 [delivery-summary.json](results-2026-11-15/delivery-summary.json)，设计与执行状态见两份正式文档。本目录不保存模型、纹理、Cook 包、截图或浏览器原始日志。

## 保留范围

| 用途 | 入口或工具 |
|---|---|
| 冻结源成员、材质图和相机 | `source-look.py`、`manifest.mjs`、`verify-manifest.mjs` |
| 提取 Render 原型与共享组件 | `extract-forest-library.py`、`extract.py` |
| 导出几何与保留属性 | `export-forest-geometry.py`；其 UV helper 来自 `geometry_candidates.py` |
| 烘焙和转换材质 | `bake-forest-material-aux.py`、`bake-forest-terrain.py`、`convert-forest-materials.mjs` |
| 组装、校验和封存完整无水源 | `assemble-forest-source.mjs`、`verify-forest-source.mjs`、`finalize-forest-source.mjs` |
| 执行 Blender 与参考渲染 | `run-blender.ps1`、`render-reference.py`、`screen-forest-materials.py` |
| 验证已选岩石与局部产品 | `build-meshopt.mjs`、`meshopt-pilot.cpp`、`meshopt_candidates.py`、`screen-selected-rock.py`、`prepare-forest-cook-pilot.mjs`、`verify-forest-cook-pilot.mjs` |
| 树皮、松针、蕨类的复现基线 | `bark-normal-pilot.py`、`material-prototype-pilot.py`、`finalize-bark-normal.py`、`needle-material.mjs`、`prepare-needle-native-pilot.mjs`、蕨类与材质验证脚本；实际依赖仍保留 |
| 当前植被问题的独立最小复现 | `prepare-foliage-diagnostic.mjs`、`foliage-diagnostic.ts`、`run-foliage-diagnostic.mjs`、`summarize-foliage-diagnostic.mjs` |
| 完整基础光照截图验收 | `validate-showcase.mjs <新的输出目录>`：原相机、完整实例、等待细化稳定、截图和退出 |

`results-2026-11-14/` 保留审计与已选规格所依赖的历史小报告；其中路径、hash、未执行声明属于当时记录，不能覆盖当前状态。`results-2026-11-15/delivery-summary.json`汇总当前冻结源、成功 Cook 和已执行画面检查。历史报告不是新的运行入口。

`python-startup/sitecustomize.py` 是 Blender 子进程的局部 WMI 查询绕行，由运行脚本显式使用，不安装到系统 Python。

## 本地归档

2026-11-15 提交前，将未采用的树冠 thinning/Rust 内核、通用候选矩阵、旧纹理候选、单次 VSM 管线隔离工具及旧多模式浏览器诊断脚本移至：

```text
.local/pine-forest/precommit-archive-2026-11-15/
```

`archive-index.json` 记录原相对路径、SHA-256 和归档动作；原失败日志、候选产物及许可证保留在本地，不进入本次提交。已有报告对这些历史脚本的引用只作追溯；正式源提取/组装/Cook 不依赖归档内核。VSM 临时工作区扩容改动已撤回。

完整源、已 Cook 的 Release 与截图均未删除。重新 Cook 可直接使用冻结源，不必先重跑本目录的 Blender 实验。
