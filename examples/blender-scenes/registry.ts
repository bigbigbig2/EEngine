export interface BlenderSceneSpec {
  readonly id: string;
  readonly localAssetKey: string;
  readonly title: string;
  readonly subtitle: string;
  readonly subCategory: "indoor-gi" | "glass-refl" | "pbr-hero";
  readonly author: string;
  readonly license: string;
  readonly sourceUrl: string;
  readonly archiveFile: string;
  readonly isZip: boolean;
  /** Relative path to the `.blend` inside `.local/blender-sources/<id>/` (or `extracted/`). */
  readonly blendRelativePath?: string;
  readonly description: string;
  readonly tags: readonly string[];
}

export const BLENDER_SCENES: readonly BlenderSceneSpec[] = Object.freeze([
  {
    id: "classroom",
    localAssetKey: "blender-classroom",
    title: "Classroom · 单侧窗室内多跳 GI 标杆",
    subtitle: "Blender Official Demo (Christophe Seux) · CC0",
    subCategory: "indoor-gi",
    author: "Christophe Seux",
    license: "CC0 1.0",
    sourceUrl: "https://download.blender.org/demo/test/classroom.zip",
    archiveFile: "classroom.zip",
    isZip: true,
    description:
      "Cycles 经典单侧窗采光室内标杆：阳光斜射木课桌与黑板，全室依赖窗口漫射与多跳间接光照明，直观检验 GI 能量、色溢、桌椅底遮蔽与自动曝光。",
    tags: ["Blender Official", "CC0", "室内多跳 GI", "preset: standard"]
  },
  {
    id: "barcelona",
    localAssetKey: "blender-barcelona",
    title: "Pabellón Barcelona · 玻璃、水池与大理石建筑光影",
    subtitle: "Blender Official Demo (Claudio Andres / eMirage) · CC-BY",
    subCategory: "glass-refl",
    author: "Claudio Andres & Hamza Cheggour (eMirage)",
    license: "CC-BY",
    sourceUrl: "https://download.blender.org/demo/test/pabellon_barcelona_v1.scene_.zip",
    archiveFile: "pabellon_barcelona_v1.scene_.zip",
    isZip: true,
    description:
      "密斯·凡·德·罗巴塞罗那馆建筑写实场景：大面积水池倒影、落地玻璃幕墙折射、铬金属与洞石大理石材质，并存室外强阳光与室内深阴影反差。",
    tags: ["Blender Official", "CC-BY", "实体玻璃", "混合反射"]
  },
  {
    id: "lone-monk",
    localAssetKey: "blender-lone-monk",
    title: "Lone Monk · 修道院庭院与 Nishita 天光标杆",
    subtitle: "Blender Official Demo (Carlo Bergonzini) · CC-BY",
    subCategory: "indoor-gi",
    author: "Carlo Bergonzini (Monorender)",
    license: "CC-BY",
    sourceUrl: "https://download.blender.org/demo/cycles/lone-monk_cycles_and_exposure-node_demo.blend",
    archiveFile: "lone-monk_cycles_and_exposure-node_demo.blend",
    isZip: false,
    description:
      "Blender 官方 Cycles 与曝光展示场景：窄束强光切入石材拱廊与庭院，纯引擎标准物理天空与默认管线呈现。",
    tags: ["Blender Official", "CC-BY", "HDR 曝光", "多跳 GI"]
  }
]);

export function findBlenderScene(id: string | null | undefined): BlenderSceneSpec {
  const hit = BLENDER_SCENES.find((s) => s.id === id);
  return hit ?? BLENDER_SCENES[0]!;
}
