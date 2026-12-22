export type CatalogSection = "showcases" | "blender" | "quickstart" | "ranges";

export interface CatalogLinkChip {
  readonly label: string;
  readonly href: string;
}

export interface CatalogItem {
  readonly id: string;
  readonly section: CatalogSection;
  readonly subCategory: string;
  readonly badge: string;
  readonly badgeTone: "standard" | "minimal" | "range" | "oracle";
  readonly routeLabel: string;
  readonly href: string;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly presetChips?: readonly CatalogLinkChip[];
  readonly command?: string;
  readonly commandLabel?: string;
  readonly searchText?: string;
}

/**
 * Single source of truth for the EEngine Examples Library (`examples/index.html`).
 * Strictly partitioned into 3 non-overlapping views:
 *   - `showcases`  (7): Flagship real-world scenes built on `preset: "standard"` (0.67× Native TSR v2)
 *   - `quickstart` (3): Textbook API examples (`hello-standard`, `hello-cube`, `hello-hdr-gltf`)
 *   - `ranges`    (12): Automated Proving Grounds & T0–T3 physical oracles (M0–M6 + core labs)
 */
export const EXAMPLE_CATALOG: readonly CatalogItem[] = [
  // ==================== 1. 旗舰实景 (Showcases · 7) ====================
  {
    id: "sponza",
    section: "showcases",
    subCategory: "indoor",
    badge: "标准全栈 · 0.67× TSR",
    badgeTone: "standard",
    routeLabel: "integrated/sponza",
    href: "/integrated/sponza/index.html",
    title: "Sponza · 室内多跳全局光照与全栈管线",
    description:
      "经典宫殿室内外标杆场景，统一采用引擎标准预设（Balanced 0.67× Native TSR v2），贯通 OpenPBR 1.1、Virtual Texture、VSM、32-bit VBAO、多跳漫反射 GI 与混合镜面反射。",
    tags: ["preset: standard", "0.67× Native TSR v2", "Multi-Bounce GI", "VT", "32-bit VBAO"],
    presetChips: [
      { label: "Balanced 0.67×", href: "/integrated/sponza/index.html?quality=balanced" },
      { label: "Quality 1.0×", href: "/integrated/sponza/index.html?quality=quality" }
    ],
    command: "npm --prefix examples run cook:sponza",
    commandLabel: "cook:sponza"
  },
  {
    id: "bistro",
    section: "showcases",
    subCategory: "outdoor",
    badge: "标准全栈 · 0.67× TSR",
    badgeTone: "standard",
    routeLabel: "integrated/bistro-texture-compression",
    href: "/integrated/bistro-texture-compression/index.html",
    title: "Bistro Exterior · 复杂街景、BC/VT 与 OEG-PROC 极压",
    description:
      "Amazon Bistro 完整街景（合并原 OEG-PROC 8.48 MiB 极压流式示例），支持 Cooked / OEG-PROC / Raw 三模切换，整合局部光 VSM、MegaLightsV2、多跳 GI、32-bit VBAO、混合反射与统一 Native TSR v2。",
    tags: ["preset: standard", "BC7/BC5 VT", "OEG-PROC 8.48 MiB", "Local VSM", "Native TSR v2"],
    presetChips: [
      { label: "Cooked (默认)", href: "/integrated/bistro-texture-compression/index.html" },
      { label: "OEG-PROC 8.48 MiB", href: "/integrated/bistro-texture-compression/index.html?mode=oprc" },
      { label: "Raw GLB", href: "/integrated/bistro-texture-compression/index.html?mode=raw" },
      { label: "Quality 1.0×", href: "/integrated/bistro-texture-compression/index.html?quality=quality" }
    ],
    command: "npm --prefix examples run cook:bistro",
    commandLabel: "cook:bistro"
  },
  {
    id: "simready-warehouse",
    section: "showcases",
    subCategory: "indoor",
    badge: "标准全栈 · 0.67× TSR",
    badgeTone: "standard",
    routeLabel: "integrated/simready-warehouse",
    href: "/integrated/simready-warehouse/index.html",
    title: "SimReady Warehouse · 156.9M 三角面工业仓储",
    description:
      "NVIDIA Physical AI SimReady Warehouse 完整 7 分区（96×63×12 m，30,077 实例，156.9M 三角面）：多跳 GI、12 路高棚灯 Local VSM 软阴影、双瓣清漆混合反射与 0.67× Native TSR v2。",
    tags: ["156.9M 三角面", "Local VSM", "Multi-Bounce GI", "混合反射", "Native TSR v2"],
    presetChips: [
      { label: "Balanced 0.67×", href: "/integrated/simready-warehouse/index.html?quality=balanced" },
      { label: "Quality 1.0×", href: "/integrated/simready-warehouse/index.html?quality=quality" }
    ]
  },
  {
    id: "emerald-metropolis",
    section: "showcases",
    subCategory: "open-world",
    badge: "标准全栈 · 0.67× TSR",
    badgeTone: "standard",
    routeLabel: "integrated/emerald-metropolis",
    href: "/integrated/emerald-metropolis/index.html",
    title: "Grand Coastal Metropolis · 12 km 写实滨海大都会",
    description:
      "50×50 大尺度写实滨海开放世界（12 km 山脉/河谷/海湾 + 256 块 2049² 水力侵蚀地形）：OEGPACK V7 + AVIF→GPU BC7/BC5/BC4 转码、8K VT、三平面悬崖、屋顶生态与 VSM 阴影。",
    tags: ["12 km 开放世界", "2049² 地形", "8K VT", "OEGPACK V7", "Native TSR v2"],
    presetChips: [
      { label: "Balanced 0.67×", href: "/integrated/emerald-metropolis/index.html?quality=balanced" },
      { label: "Quality 1.0×", href: "/integrated/emerald-metropolis/index.html?quality=quality" }
    ],
    command: "npm --prefix examples run prepare:emerald-metropolis",
    commandLabel: "prepare:emerald-metropolis"
  },
  {
    id: "procedural-frontier",
    section: "showcases",
    subCategory: "open-world",
    badge: "标准全栈 · 0.67× TSR",
    badgeTone: "standard",
    routeLabel: "integrated/procedural-frontier",
    href: "/integrated/procedural-frontier/index.html",
    title: "Procedural Frontier · 摄影测量前哨站与高山森林",
    description:
      "Poly Haven CC0 摄影测量模块（15.1× 离线烹饪压缩至 161.8 MiB）：5,056 实例、1,333 棵 8×8 八面体 Impostor 冷杉、10 层 GPU 实时草海地被与全气象湿润反射。",
    tags: ["OEGPACK V5", "8×8 Impostor", "10 层 GPU 草海", "全气象", "Native TSR v2"],
    presetChips: [
      { label: "Balanced 0.67×", href: "/integrated/procedural-frontier/index.html?quality=balanced" },
      { label: "Quality 1.0×", href: "/integrated/procedural-frontier/index.html?quality=quality" }
    ],
    command: "npm --prefix examples run prepare:procedural-frontier",
    commandLabel: "prepare:procedural-frontier"
  },
  {
    id: "sky-weather-showcase",
    section: "showcases",
    subCategory: "atmosphere",
    badge: "标准全栈 · 0.67× TSR",
    badgeTone: "standard",
    routeLabel: "modules/sky-weather-showcase",
    href: "/modules/sky-weather-showcase/index.html",
    title: "Dynamic Sky & Weather · 物理大气与云海展厅",
    description:
      "30 km Mesa 网格地面与 PBR 校准广场，统一接入 Scene.weather 状态机、Hillaire 大气、WickedEngine 体积云与 BSM 云影、3D Froxel 体积雾、降水闪电与 24h 自动曝光。",
    tags: ["Scene.weather", "Hillaire 大气", "WickedEngine 云", "3D Froxel 雾", "24h 自动曝光"],
    presetChips: [
      { label: "Balanced 0.67×", href: "/modules/sky-weather-showcase/index.html?quality=balanced" },
      { label: "Quality 1.0×", href: "/modules/sky-weather-showcase/index.html?quality=quality" }
    ]
  },
  {
    id: "zorah-virtual-geometry",
    section: "showcases",
    subCategory: "open-world",
    badge: "纯 VG 极简基线",
    badgeTone: "minimal",
    routeLabel: "integrated/zorah-virtual-geometry",
    href: "/integrated/zorah-virtual-geometry/index.html",
    title: "Zorah · 16.27 亿面虚拟几何流送极限",
    description:
      "约 10 GB 公开源模型完整离线烹饪（16.27 亿唯一源面、16,988 原始节点），基于 `preset: \"minimal\"` 纯测原生 Virtual Geometry 按需页面流送与 WASD 自由漫游。",
    tags: ["16.27 亿面", "Virtual Geometry", "按需页面流送", "preset: minimal"],
    command: "npm --prefix examples run prepare:zorah",
    commandLabel: "prepare:zorah"
  },

  // ==================== 2. Blender 官方场景 (Blender · 3) ====================
  {
    id: "blender-classroom",
    section: "blender",
    subCategory: "indoor-gi",
    badge: "Blender CC0 · Standard",
    badgeTone: "standard",
    routeLabel: "blender-scenes?scene=classroom",
    href: "/blender-scenes/index.html?scene=classroom",
    title: "Classroom · 单侧窗室内多跳 GI 标杆",
    description:
      "Blender 官方 CC0 教室场景（169 唯一网格 / 838 实例 / 60.6 万面）：单侧窗强阳光 + 多跳间接漫反射与色溢，纯引擎 preset: \"standard\" 默认开箱直出。",
    tags: ["Blender Official", "CC0", "preset: standard", "室内多跳 GI", "0.67× TSR v2"],
    presetChips: [
      { label: "Balanced 0.67× (默认)", href: "/blender-scenes/index.html?scene=classroom" },
      { label: "Quality 1.0×", href: "/blender-scenes/index.html?scene=classroom&quality=quality" }
    ],
    command: "npm --prefix examples run cook:blender -- classroom",
    commandLabel: "cook:blender classroom"
  },
  {
    id: "blender-barcelona",
    section: "blender",
    subCategory: "glass-refl",
    badge: "Blender CC-BY · Standard",
    badgeTone: "standard",
    routeLabel: "blender-scenes?scene=barcelona",
    href: "/blender-scenes/index.html?scene=barcelona",
    title: "Pabellón Barcelona · 玻璃、水池与大理石建筑",
    description:
      "Blender 官方巴塞罗那馆场景（92 唯一网格 / 7 预设机位）：落地玻璃幕墙折射、平静水池与铬金属/大理石混合反射、室外阳光到室内深阴影强反差。",
    tags: ["Blender Official", "CC-BY", "preset: standard", "实体玻璃", "混合反射"],
    presetChips: [
      { label: "Balanced 0.67× (默认)", href: "/blender-scenes/index.html?scene=barcelona" },
      { label: "Quality 1.0×", href: "/blender-scenes/index.html?scene=barcelona&quality=quality" }
    ],
    command: "npm --prefix examples run cook:blender -- barcelona",
    commandLabel: "cook:blender barcelona"
  },
  {
    id: "blender-lone-monk",
    section: "blender",
    subCategory: "indoor-gi",
    badge: "Blender CC-BY · Standard",
    badgeTone: "standard",
    routeLabel: "blender-scenes?scene=lone-monk",
    href: "/blender-scenes/index.html?scene=lone-monk",
    title: "Lone Monk · 修道院庭院与 Nishita 天光标杆",
    description:
      "Blender 官方 Cycles 与曝光展示场景（125 唯一网格 / 7,533 实例 / 560 万面 / 47 张打包贴图）：石材拱廊与庭院植被，纯引擎标准物理天空与默认管线呈现。",
    tags: ["Blender Official", "CC-BY", "preset: standard", "560 万面", "多跳 GI"],
    presetChips: [
      { label: "Balanced 0.67× (默认)", href: "/blender-scenes/index.html?scene=lone-monk" },
      { label: "Quality 1.0×", href: "/blender-scenes/index.html?scene=lone-monk&quality=quality" }
    ],
    command: "npm --prefix examples run cook:blender -- lone-monk",
    commandLabel: "cook:blender lone-monk"
  },

  // ==================== 3. 入门范例 (Quickstart · 3) ====================
  {
    id: "hello-standard",
    section: "quickstart",
    subCategory: "basics",
    badge: "标准管线示范 · 零下载",
    badgeTone: "standard",
    routeLabel: "modules/hello-standard",
    href: "/modules/hello-standard/index.html",
    title: "Hello Standard · 现代清水石材艺术中庭标准全栈范例",
    description:
      "零外部资产下载的 360° 全围合现代美术馆中庭（清水板纹混凝土、Vals 暖灰石材、烟熏胡桃木吸音格栅、安藤式悬浮光之墙、18 叶天窗百叶、二层悬挑回廊与悬浮石阶、黑岩镜面水渠、动态青铜雕塑、光学水晶棱柱与建筑洗墙面光/聚光），零覆写演示 `{ preset: \"standard\" }` 开箱 AAA 全栈效果。",
    tags: ["runExampleApp", "preset: standard", "0.67× Native TSR v2", "LTC 面光 + 局部 PCSS", "零下载", "OpenPBR 1.1"],
    presetChips: [
      { label: "Balanced 0.67× (默认)", href: "/modules/hello-standard/index.html" },
      { label: "Quality 1.0×", href: "/modules/hello-standard/index.html?quality=quality" },
      { label: "光之墙与水镜雕塑", href: "/modules/hello-standard/index.html?view=sculpture" },
      { label: "二层回廊俯瞰", href: "/modules/hello-standard/index.html?view=mezzanine" },
      { label: "水晶与胡桃木近景", href: "/modules/hello-standard/index.html?view=crystal" },
      { label: "蓝调暮色美术馆", href: "/modules/hello-standard/index.html?view=dusk" }
    ]
  },
  {
    id: "hello-cube",
    section: "quickstart",
    subCategory: "basics",
    badge: "教科书范例 · ~55 行",
    badgeTone: "minimal",
    routeLabel: "modules/hello-cube",
    href: "/modules/hello-cube/index.html",
    title: "Hello Cube · 最小管线标准写法",
    description:
      "演示 EEngine 最简推荐写法：通过 `runExampleApp` + `{ preset: \"minimal\" }` 零样板启动 WebGPU，创建地面、共享几何立方体、定向光与轨道相机。",
    tags: ["runExampleApp", "preset: minimal", "OpenPBR 1.1", "OrbitControls"]
  },
  {
    id: "hello-hdr-gltf",
    section: "quickstart",
    subCategory: "basics",
    badge: "教科书范例",
    badgeTone: "minimal",
    routeLabel: "modules/hello-hdr-gltf",
    href: "/modules/hello-hdr-gltf/index.html",
    title: "Hello HDR + glTF · 离线资产与 IBL 环境光",
    description:
      "加载 Cooked 威尼斯面具资产与 Venice Sunset HDR 环境贴图，演示基于图像的光照（IBL）、色调映射切换、设备丢失恢复与确定性资源释放。",
    tags: ["Cooked glTF", "HDR IBL", "GT7 Tone Mapping", "preset: minimal"],
    command: "npm --prefix examples run cook:hello-hdr-gltf",
    commandLabel: "cook:hello-hdr-gltf"
  },

  // ==================== 3. 验收靶场 (Proving Grounds · 12) ====================
  {
    id: "range-m0-calibration",
    section: "ranges",
    subCategory: "milestone",
    badge: "M0 靶场",
    badgeTone: "range",
    routeLabel: "modules/range-m0-calibration",
    href: "/modules/range-m0-calibration/index.html",
    title: "M0 · 真值标尺与并发动态校准靶场",
    description:
      "纯原生 Blender Cycles（点/聚/面光）校准、G-6 玻璃全像素自检、HDR 信标与 60 FPS 并发运镜 + 刚体 + 动灯动态真值标定。",
    tags: ["M0 DONE", "Cycles T1", "60 FPS 动态标尺"],
    presetChips: [
      { label: "hero", href: "/modules/range-m0-calibration/index.html?view=hero" },
      { label: "area-lights", href: "/modules/range-m0-calibration/index.html?view=area-lights" },
      { label: "glass-beacon", href: "/modules/range-m0-calibration/index.html?view=glass-beacon" }
    ],
    command: "node tools/diagnostics/parity.mjs --lab pg-m0-calibration",
    commandLabel: "pg-m0-calibration"
  },
  {
    id: "range-surface-vt",
    section: "ranges",
    subCategory: "milestone",
    badge: "M1 靶场",
    badgeTone: "range",
    routeLabel: "modules/range-surface-vt",
    href: "/modules/range-surface-vt/index.html",
    title: "M1 · 表面着色、SW-OMM 与虚拟纹理靶场",
    description:
      "OpenPBR 1.1 全闭包材质球阵、高光 AA、sRGB Mip、MicroNTC 转码、Uber-VT 页表与 SW-OMM 镂空格栅压测。",
    tags: ["M1 DONE", "OpenPBR 1.1", "Uber-VT", "SW-OMM"],
    presetChips: [
      { label: "openpbr-grid", href: "/modules/range-surface-vt/index.html?view=openpbr-grid" },
      { label: "micro-mips", href: "/modules/range-surface-vt/index.html?view=micro-mips" },
      { label: "vt-uber", href: "/modules/range-surface-vt/index.html?view=vt-uber" }
    ],
    command: "node tools/diagnostics/parity.mjs --lab pg-range-surface-vt",
    commandLabel: "pg-range-surface-vt"
  },
  {
    id: "range-direct-shadows",
    section: "ranges",
    subCategory: "milestone",
    badge: "M2 靶场",
    badgeTone: "range",
    routeLabel: "modules/range-direct-shadows",
    href: "/modules/range-direct-shadows/index.html",
    title: "M2 · 直接光照、VSM 与 MegaLightsV2 靶场",
    description:
      "太阳 VSM + CWBVH-8、纯白平面大半径软影/动态斜边照妖镜、Local VSM 接缝校验与 64 盏动态局光 MegaLightsV2 压测。",
    tags: ["M2 DONE", "Sun VSM + CWBVH-8", "Local VSM", "MegaLightsV2"],
    presetChips: [
      { label: "sun-contact", href: "/modules/range-direct-shadows/index.html?view=sun-contact" },
      { label: "white-local-soft", href: "/modules/range-direct-shadows/index.html?view=white-local-soft" },
      { label: "local-vsm-seam", href: "/modules/range-direct-shadows/index.html?view=local-vsm-seam" },
      { label: "area-lights", href: "/modules/range-direct-shadows/index.html?view=area-lights" },
      { label: "stress-64", href: "/modules/range-direct-shadows/index.html?view=stress-64" }
    ],
    command: "node tools/diagnostics/parity.mjs --lab pg-range-direct-shadows",
    commandLabel: "pg-range-direct-shadows"
  },
  {
    id: "range-gi-ao",
    section: "ranges",
    subCategory: "milestone",
    badge: "M3 靶场",
    badgeTone: "range",
    routeLabel: "modules/range-gi-ao",
    href: "/modules/range-gi-ao/index.html",
    title: "M3 · 32-bit VBAO 与多跳漫反射 GI 靶场",
    description:
      "Cornell 高色溢与 5 cm 薄墙窄缝、90° 内角/微阶梯/百叶 VBAO、离屏强阳光红墙色溢、全封闭腔体多跳白炉及 60 FPS 动态推拉门开关灯。",
    tags: ["32-bit VBAO", "Multi-Bounce GI", "SHaRC + ScreenProbes", "封闭白炉"],
    presetChips: [
      { label: "cornell-slit", href: "/modules/range-gi-ao/index.html?view=cornell-slit" },
      { label: "vbao-crevices", href: "/modules/range-gi-ao/index.html?view=vbao-crevices" },
      { label: "offscreen-bleed", href: "/modules/range-gi-ao/index.html?view=offscreen-bleed" },
      { label: "closed-furnace", href: "/modules/range-gi-ao/index.html?view=closed-furnace" },
      { label: "dynamic-gi", href: "/modules/range-gi-ao/index.html?view=dynamic-gi" }
    ],
    command: "node tools/diagnostics/parity.mjs --lab pg-range-gi-ao",
    commandLabel: "pg-range-gi-ao"
  },
  {
    id: "range-reflections",
    section: "ranges",
    subCategory: "milestone",
    badge: "M4 靶场",
    badgeTone: "range",
    routeLabel: "modules/range-reflections",
    href: "/modules/range-reflections/index.html",
    title: "M4 · 混合镜面反射与全粗糙度连续性靶场",
    description:
      "r=0.002..0.90 金属/电介质双阶梯、100% 屏外 CWBVH-8 HitLight 镜面、双瓣清漆与曲面铬球、溢出湿地走廊及动态横穿无残影验证。",
    tags: ["Hi-Z + CWBVH-8", "HitLight", "双瓣清漆", "À-Trous 降噪"],
    presetChips: [
      { label: "roughness-ramp", href: "/modules/range-reflections/index.html?view=roughness-ramp" },
      { label: "offscreen-hitlight", href: "/modules/range-reflections/index.html?view=offscreen-hitlight" },
      { label: "clearcoat", href: "/modules/range-reflections/index.html?view=clearcoat-curved-extreme" },
      { label: "overflow-hall", href: "/modules/range-reflections/index.html?view=overflow-hall" },
      { label: "dynamic-cross", href: "/modules/range-reflections/index.html?view=dynamic-mirror-cross" }
    ],
    command: "node tools/diagnostics/parity.mjs --lab pg-range-reflections",
    commandLabel: "pg-range-reflections"
  },
  {
    id: "range-m1-m4-showcase",
    section: "ranges",
    subCategory: "milestone",
    badge: "M1–M4 联调",
    badgeTone: "range",
    routeLabel: "modules/range-m1-m4-showcase",
    href: "/modules/range-m1-m4-showcase/index.html",
    title: "M1–M4 Showcase · 多系统联调阳光艺术馆",
    description:
      "同时压测 OpenPBR 1.1 + 2K VT + SW-OMM 青铜镂空格栅、斜射太阳 + 18 盏动态局部光、深红/钴蓝壁龛多跳 GI + VBAO 及大理石纹理 HitLight 反射。",
    tags: ["M1–M4 联调", "18 局部光", "2K VT + SW-OMM", "纹理 HitLight"],
    presetChips: [
      { label: "atrium-overview", href: "/modules/range-m1-m4-showcase/index.html?view=atrium-overview" },
      { label: "alcove-gi-mirror", href: "/modules/range-m1-m4-showcase/index.html?view=alcove-gi-mirror" },
      { label: "openpbr-closeup", href: "/modules/range-m1-m4-showcase/index.html?view=openpbr-kinetic-closeup" },
      { label: "gallery-corridor", href: "/modules/range-m1-m4-showcase/index.html?view=gallery-corridor" }
    ],
    command: "node tools/diagnostics/parity.mjs --lab pg-range-m1-m4-showcase",
    commandLabel: "pg-range-m1-m4-showcase"
  },
  {
    id: "range-weather-glass",
    section: "ranges",
    subCategory: "milestone",
    badge: "M5 靶场",
    badgeTone: "range",
    routeLabel: "modules/range-weather-glass",
    href: "/modules/range-weather-glass/index.html",
    title: "M5 · 大气、云雾、表面天气与折射焦散靶场",
    description:
      "双凸透镜/60°棱镜/有色高脚杯太阳+聚光焦散、薄窗与前后嵌套玻璃、512² WorldWeatherClipmap 屋檐干湿零渗透、3D Froxel 云隙光束密室零漏雾及 24h 雷暴闪电。",
    tags: ["实体玻璃折射+焦散", "WorldWeatherClipmap", "3D Froxel 雾", "Hillaire 大气+云"],
    presetChips: [
      { label: "glass-caustics", href: "/modules/range-weather-glass/index.html?view=glass-caustics-optical" },
      { label: "thin-nested", href: "/modules/range-weather-glass/index.html?view=glass-thin-nested-interior" },
      { label: "eave-puddle", href: "/modules/range-weather-glass/index.html?view=weather-eave-puddle" },
      { label: "fog-indoor", href: "/modules/range-weather-glass/index.html?view=fog-crepuscular-indoor" },
      { label: "24h-storm", href: "/modules/range-weather-glass/index.html?view=weather-eave-puddle&preset=storm-cycle-start&exposure=auto" }
    ],
    command: "node tools/diagnostics/parity.mjs --lab pg-range-weather-glass",
    commandLabel: "pg-range-weather-glass"
  },
  {
    id: "range-temporal-tsr",
    section: "ranges",
    subCategory: "milestone",
    badge: "M6 靶场",
    badgeTone: "range",
    routeLabel: "modules/range-temporal-tsr",
    href: "/modules/range-temporal-tsr/index.html",
    title: "M6 · 统一时域超分、光学视差与 R5 独立透明靶场",
    description:
      "Z1 5°/15°/30° 斜边卡/西门子星/1px 细线/HDR 阵列、Z2 0.25 px/f 慢推与 15 px/f 去遮挡复活、Z3 折射/湿地面清漆视差走廊、Z4 R5 双层异速半透重叠与 Z5 零 MV 动态光照突变。",
    tags: ["M6 DONE", "统一 Native TSR v2", "History Resurrection", "光学虚拟 MV", "R5 独立透明"],
    presetChips: [
      { label: "m6-sweep", href: "/modules/range-temporal-tsr/index.html?view=m6-sweep-start" },
      { label: "z1-static-fine", href: "/modules/range-temporal-tsr/index.html?view=z1-static-fine" },
      { label: "z2-motion-disocc", href: "/modules/range-temporal-tsr/index.html?view=z2-motion-disocc" },
      { label: "z3-optical", href: "/modules/range-temporal-tsr/index.html?view=z3-optical-parallax" },
      { label: "z4-r5", href: "/modules/range-temporal-tsr/index.html?view=z4-r5-translucency" },
      { label: "z5-lighting", href: "/modules/range-temporal-tsr/index.html?view=z5-dynamic-lighting" }
    ],
    command: "node tools/diagnostics/video-parity.mjs --case pg-range-temporal-tsr --render-scale 0.67",
    commandLabel: "pg-range-temporal-tsr"
  },
  {
    id: "lighting-parity",
    section: "ranges",
    subCategory: "oracle",
    badge: "T1 对标厅",
    badgeTone: "oracle",
    routeLabel: "modules/lighting-parity",
    href: "/modules/lighting-parity/index.html",
    title: "Lighting Parity · 6 机位 Cycles 观感对标厅",
    description:
      "程序化纹理主厅与走廊室内外光照对标环境，1:1 导出 Blender Cycles（T1 离线真值），作为 M7 全栈总装 6 机位硬门禁基线。",
    tags: ["Cycles T1", "6 机位全材质", "JOD / FLIP"],
    presetChips: [
      { label: "hall", href: "/modules/lighting-parity/index.html?view=hall" },
      { label: "floor", href: "/modules/lighting-parity/index.html?view=floor" },
      { label: "shafts", href: "/modules/lighting-parity/index.html?view=shafts" },
      { label: "corridor", href: "/modules/lighting-parity/index.html?view=corridor" },
      { label: "atrium", href: "/modules/lighting-parity/index.html?view=atrium" },
      { label: "glass", href: "/modules/lighting-parity/index.html?view=glass" }
    ],
    command: "node tools/diagnostics/parity.mjs --lab pg-lighting-parity",
    commandLabel: "pg-lighting-parity"
  },
  {
    id: "white-furnace",
    section: "ranges",
    subCategory: "oracle",
    badge: "T3 白炉",
    badgeTone: "oracle",
    routeLabel: "proving-ground/white-furnace",
    href: "/modules/proving-ground/white-furnace/index.html",
    title: "Proving Ground · T3 白炉能量守恒靶场",
    description:
      "13 颗白色材质球（电介质、金属、清漆）置于 L=1.000 均匀白炉中，严格验证全粗糙度下 OpenPBR 多重散射能量守恒不变量（0 增益）。",
    tags: ["T3 White Furnace", "能量守恒", "OpenPBR BRDF"],
    command: "node tools/diagnostics/parity.mjs --lab pg-t3-white-furnace",
    commandLabel: "pg-t3-white-furnace"
  },
  {
    id: "sun-shadow",
    section: "ranges",
    subCategory: "oracle",
    badge: "L3 阴影边界",
    badgeTone: "oracle",
    routeLabel: "proving-ground/sun-shadow",
    href: "/modules/proving-ground/sun-shadow/index.html",
    title: "Proving Ground · 太阳 VSM 阴影边缘靶场",
    description:
      "极简立方体、斜墙、细柱与桌面几何，专用于对标 T0 解析光线真值，隔离验证太阳 VSM / CWBVH-8 阴影边缘精度。",
    tags: ["T0 解析真值", "Sun VSM", "边缘精度"],
    presetChips: [
      { label: "overview", href: "/modules/proving-ground/sun-shadow/index.html?view=overview" },
      { label: "pillars", href: "/modules/proving-ground/sun-shadow/index.html?view=pillars" },
      { label: "slant", href: "/modules/proving-ground/sun-shadow/index.html?view=slant" },
      { label: "grazing", href: "/modules/proving-ground/sun-shadow/index.html?view=grazing" }
    ],
    command: "node tools/diagnostics/parity.mjs --lab pg-l3-sun-shadow-edge",
    commandLabel: "pg-l3-sun-shadow-edge"
  },
  {
    id: "gi-lab",
    section: "ranges",
    subCategory: "oracle",
    badge: "L0 / L3 运行时",
    badgeTone: "oracle",
    routeLabel: "modules/gi-lab",
    href: "/modules/gi-lab/index.html",
    title: "GI Lab · L0 冷启动/显存浸泡与 L3 动态种子靶场",
    description:
      "承载 L0 首帧冷启动与显存浸泡（pg-l0-runtime）及 L3 动态天窗/运动盒/环绕局光 T0 阳光可见性种子回归（pg-seed-gi-lab）。",
    tags: ["L0 Cold-Start / Soak", "L3 Seed", "T0 Sun Oracle"],
    presetChips: [
      { label: "cornell", href: "/modules/gi-lab/index.html?view=cornell" },
      { label: "alcove", href: "/modules/gi-lab/index.html?view=alcove" },
      { label: "specular", href: "/modules/gi-lab/index.html?view=specular" },
      { label: "thinwall", href: "/modules/gi-lab/index.html?view=thinwall" },
      { label: "shutter", href: "/modules/gi-lab/index.html?view=shutter" }
    ],
    command: "node tools/diagnostics/run.mjs --case pg-seed-gi-lab",
    commandLabel: "pg-seed-gi-lab"
  }
];
