# 零付费 Blender / CC0 / CAD → EEngine 资产管线

本手册用于在**零付费 3D 生成服务**的前提下，把 Blender 搭建或开源资产库（Poly Haven / AmbientCG / SimReady / ORCA / 开源 CAD）稳定导入 EEngine 的离线烹饪与流式渲染管线。

## 1. 免费高质资产源推荐

| 用途 | 推荐零付费源 | 许可与注意事项 |
| --- | --- | --- |
| PBR 贴图（Albedo/Normal/Roughness/AO）& HDRI | Poly Haven、AmbientCG | CC0，优先下 2K/4K PNG 或 EXR，导出 `.glb` 时嵌入贴图 |
| 建筑/室内/工业硬表面套件 | BlenderKit 免费区、NVIDIA SimReady 开源包、OpenUSD / ORCA 示例、FreeCAD 开源模型 | 导出前统一单位为米（`1 unit = 1 m`），清理多余相机与隐藏参考物体 |
| 植被/岩石/道具 | Poly Haven Models、Blender Geometry Nodes 实例化后 Realize | 树叶/铁丝网用 Alpha Mask（`MASK` + 合理 `alphaCutoff`），避免整片用 `BLEND` 导致排序与阴影问题 |

## 2. Blender 导出 `.glb` 前的 8 项硬性检查清单

任何一项没做都会在 EEngine 实时渲染里表现为白模、黑面、比例失调或无法精准点选材质：

1. **单位与朝向**：Scene Unit Scale = `1.0`（Meters）；glTF 导出开启 `+Y Up`，正面朝向 glTF `+Z`（或与你的目标机位一致）。
2. **Apply Transform**：对所有网格执行 `Ctrl+A → All Transforms`（避免负缩放导致法线翻转与背面剔除全黑）。
3. **法线与单/双面**：在 Blender 视图打开 *Face Orientation*，确保外表面全是蓝色（法线朝外）；薄片（纸张、树叶、窗帘、单面建筑装饰）在材质上勾选 `Backface Culling = Off`（导出为 glTF `doubleSided: true`）。
4. **必须使用标准 Principled BSDF + 图像贴图**：
   - glTF 导出器**不会**导出 Blender 专属程序化节点（Noise/Musgrave/ColorRamp/Bump-only 复杂节点树），必须先 Bake 为标准 BaseColor / Normal / ORM（Occlusion-Roughness-Metallic）图像再连到 Principled BSDF。
   - 法线贴图色彩空间设为 `Non-Color`，Roughness/Metallic/AO 设为 `Non-Color`，BaseColor/Emissive 设为 `sRGB`。
5. **材质必须具名**：给每个主要材质起语义化名字（如 `BrickWall_Main`、`WetCobble_Road`、`Brass_Lamp`），避免全部留空被编号成 `Material#0..N`，否则 `patch_material` 与 `export-code` 可读性大打折扣。
6. **反照率物理范围**：非金属 BaseColor 保持在 sRGB 线性等效 `[0.03, 0.85]`（黑炭/沥青不低于 `0.03`，白墙/积雪不高于 `0.85`）；否则 GI 反弹和自动曝光会严重失真。
7. **合理拆分子网格与实例**：不要把整个街区合并成 1 个超大静态 Mesh（会削弱 EEngine Virtual Geometry 视锥/HZB 剔除与 VSM 脏页局部更新），保留建筑构件/道具的自然实例粒度。
8. **同步输出 Cycles 参考图（强烈建议）**：在 Blender 同机位（同 `position / target / fov`）用 Cycles 渲一张 1280×720 PNG 参考图，进 EEngine 后直接 `ecp diff cycles-ref.png` 对齐曝光、反差和色调。

## 3. Blender Python（`bpy`）一键检查、导出 `.glb` 与 Cycles 参考图模板

在 Blender 脚本区或通过 `blender --background scene.blend --python export_eengine.py` 执行：

```python
import bpy
import os

OUT_GLB = os.path.abspath("scene_eengine.glb")
OUT_REF = os.path.abspath("cycles_ref.png")

# 1. 对所有网格应用缩放/旋转，并检查未命名材质
bpy.ops.object.select_all(action="DESELECT")
for obj in bpy.data.objects:
    if obj.type == "MESH":
        obj.select_set(True)
bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)

for idx, mat in enumerate(bpy.data.materials):
    if not mat.name or mat.name.startswith("Material"):
        print(f"[WARN] Generic material name: {mat.name} (#{idx})")

# 2. 导出符合 EEngine cookOfflineScene 规范的二进制 .glb
bpy.ops.export_scene.gltf(
    filepath=OUT_GLB,
    export_format="GLB",
    use_selection=False,
    export_yup=True,
    export_apply=True,
    export_texcoords=True,
    export_normals=True,
    export_tangents=True,
    export_materials="EXPORT",
    export_image_format="AUTO",
    export_cameras=False,
    export_lights=False,
)
print("Exported GLB:", OUT_GLB)

# 3. 可选：同分辨率输出 Cycles 参考图用于 ecp diff 对照
scene = bpy.context.scene
if scene.camera is not None:
    scene.render.engine = "CYCLES"
    scene.render.resolution_x = 1280
    scene.render.resolution_y = 720
    scene.render.resolution_percentage = 100
    scene.cycles.samples = 64
    scene.cycles.use_denoising = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.filepath = OUT_REF
    bpy.ops.render.render(write_still=True)
    print("Rendered Cycles reference:", OUT_REF)
```

## 4. 烹饪（Cook）与挂载到 EEngine

### 标准离线流式路径（推荐，支持 Virtual Geometry + Virtual Texture + BC7/BC5）

```powershell
# 1. 打开一个带完整物理天空 / GI / VSM 的舞台（或 hello-cube 最小舞台）
node tools/ecp.mjs open sponza

# 2. 离线烹饪并直接以不可变 AssetRelease（release.json）挂载、自动取景
node tools/ecp.mjs cook path/to/scene_eengine.glb --out .local/ecp/cooked/my-scene --workers 4 --mount --auto-frame

# 3. 下次直接秒挂已烹饪产物（无需重新烹饪）
node tools/ecp.mjs mount-cooked .local/ecp/cooked/my-scene/
```

### 原始 `.glb` 快速预览挂载（不经过离线烹饪，适合单个小道具快速摆位）

```powershell
node tools/ecp.mjs call scene mount_glb '{"url":"path/to/prop.glb","name":"HeroChair","position":[1.2,0.0,-2.4],"scale":1.0}'
```

## 5. 常见导入排坑

- **Windows 下 `cook` 报 `0xC0000142` 或 `lease: 5`**：`tools/ecp/daemon.mjs` 已自动探测/stage `%LOCALAPPDATA%\EEngine\native-tools`。若手动运行 `cook-offline-scene.mjs`，需先执行 `node engine/tools/stage-native-tools.mjs` 并设置 `EENGINE_NATIVE_TOOL_DIR=%LOCALAPPDATA%\EEngine\native-tools`。
- **挂载后 `capture` 全黑但 `pick 0.5 0.5` 显示 `hit: true`**：模型在画面中但未受光（例如挂载在 `hello-cube` 无物理天空舞台且方向光在模型背面）。立即执行 `upsert_light` 添加正面主光，或改用带物理天空的舞台（如 `sponza` / `bistro-texture-compression`）。
- **挂载后 `pick 0.5 0.5` 显示 `hit: false`**：检查模型原点是否偏离或背面剔除，执行 `call camera frame_bounds` 或传入 `yawDeg: 215` 从反面验证是否法线翻转。
