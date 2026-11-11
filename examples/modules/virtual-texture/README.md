# Virtual Texture · Island Tree

保留 `sky-atmosphere` 的地面、Physical Sky、太阳/VSM、FSR3 和控制面板。Island Tree 使用显式双面 MASK 分类下的 Hashed Alpha Testing（默认 hashScale=0.3，alpha最大LOD=6），RGB/normal/ORM 使用九张 8K VT；独立 resident R8 保存官方连续 alpha 的未缩放平均 mip。叶片颜色在线性空间预乘后过滤，运行时用同一次 VT RGBA 样本的 alpha 还原 RGB。普通 MASK 材质继续固定阈值语义。薄叶透光使用既有材质着色项（weight=0.35），不通过 BLEND 模拟叶肉透光。

在仓库根目录运行：

```powershell
npm run cook:vt --prefix examples
npm run dev --prefix examples
```

打开 `http://localhost:5173/modules/virtual-texture/index.html`。独立启动使用 `npm run demo:vt --prefix examples`，端口 5189。

`cook:vt` 默认从当前 `.local/assets/virtual-texture/` 发布包定向更新叶片图像；复用原树其余 8 张图、地面图及全部 G5/Query 几何。候选产物在 `.local/island-tree/hashed-composed/`；完整核验并复制不可变对象后，最后原子切换 `release.json`。认证源和 recipe 未变时直接复用，不重新编码。

底层入口也可直接运行：

```powershell
node engine/tools/replace-foliage-image.mjs .local/assets/virtual-texture .local/island-tree/foliage-source/island-tree-mask.glb .local/island-tree/hashed-composed 0.3 6
```

`--tree-release <directory>` 会与既有天空地面重新合成再更新叶片 profile。首次 `--source` 会先制作完整基线树，再定向更新叶片；它有完整 CPU cook 成本，不等同于日常单图增量更新。开发服务器挂载本地发布目录；构建只导出认证 release 闭包。

首次从源制作（CPU 8K 编码可能耗时较长）：

```powershell
npm run cook:vt --prefix examples -- --source "D:\data\opensourceModel\island_tree_01_8k.gltf"
```

`--source` 接受 glTF 文件或其目录。准备脚本保留原文件与几何字节，核验 Poly Haven 官方 alpha 后合成无损 PNG，并写出显式 MASK GLB，再调用生产 cooker。树模型及 alpha 来自 Poly Haven 的 `island_tree_01`（CC0）；来源/hash 记录见 `.local/island-tree/foliage-source/source-report.json`。

Hash 内核移植固定 Godot 两尺度/CDF 算法；面板可比较 0.05/0.3/0.5，参数改变不重 cook。主可见性、VSM 和点射线使用同一平均 alpha 与对象域；FSR3 保留现有 motion/depth/identity，hashed轮廓不再无条件写边缘reactive。固定阈值资产的 NVTT 拟合工具仍可独立使用，当前树不对平均 alpha 再做 cutoff 放大。

默认主视图使用16相位时间分层，FSR开启植被cluster覆盖历史保护。面板的Foliage sampling可切换Temporal stratified / EA FAST / Stable object hash；Foliage history protection可独立比较，切换会重载Renderer，无需cook。对应URL参数为`?foliageSampling=stratified&foliageHistory=on`（默认）、`fast`或`stable`，以及`foliageHistory=off`。FAST与时间分层是两种可选采样器，不叠加改变接受分布；本树时间分层实测更稳定，FAST不是默认。VSM和点Query保持静态profile，不随主视图phase逐帧重画阴影。

覆盖历史在896×560时增加约7.66MiB，另有两张R8临时纹理和两个compute pass；只对含hashed植被且开启保护的视图分配。FAST在选择且存在consumer时额外加载512KiB GPU噪声纹理。具体画质、成本、device loss和残余限制见[时域实施记录](../../../docs/implementation/transparency-environment-execution-plan.md#foliage-temporal-noise-20261111)。

此树显式设置`StandardMaterial.alpha_hash_max_lod=6`，限制alpha最粗采到128×128，避免全atlas透明区过度稀释已经由几何裁剪的叶片。颜色仍正常选mip；主可见性、VSM和GI使用同一alpha约束。其它材质默认32/全链。这是资产参数，可通过普通材质publication修改，无需重新编码纹理。

8K R8 完整链逻辑约 85.3 MiB，现有 bank 两层约 170.7 MiB；此方案不声称省显存或净提速，也不保证任意距离树冠不变薄。设计与实际证据见[专项方案 §10/§11](../../../docs/design/eengine-foliage-coverage-2026-11.md#foliage-hash-design)和[执行记录](../../../docs/implementation/transparency-environment-execution-plan.md#foliage-hash-20261111)。固定 High/speed4 cook 未执行候选质量搜索；短时 GPU 采样不代表正式画质或 FPS 资格。
