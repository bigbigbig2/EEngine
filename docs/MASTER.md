---
id: master
state: current
verifies:
  files:
    - AGENTS.md
    - docs/README.md
    - docs/performance/README.md
    - docs/modules/README.md
    - tools/check-docs.mjs
    - tools/diagnostics/parity.mjs
    - tools/diagnostics/roofline-ledger.mjs
    - docs/design/eengine-universal-rendering-2026-12-22.md
    - docs/design/eengine-universal-runbook.md
---

# EEngine 总控

从当前工作恢复，整张大卡由 [Runbook](design/eengine-universal-runbook.md#card1) 编排。产品方向与跨模块语义见[架构书](design/eengine-universal-rendering-2026-12-22.md)，裁决按[测量规约](performance/README.md)。R 编号是验收索引，内部根因按生产依赖施工，整卡连续交付。

## 当前工作

| 大卡 | 状态 | 当前关键路径 |
|---|---|---|
| [第一张 · 引擎基础架构与正确性](design/eengine-universal-runbook.md#card1) | **未准出**。R1 实际产品完成、R2 真实容量/质量根因已修；R0 Native 普通 winner 实际根修，Classroom 全需求真实运输与 R2 集中净成本组门待最终复核。 | 源已接入、全源 B 与 Glass 实机输入已获证；两次原网格当前机器真实 OOM，需真实资源资格。组P一次有效集中窗已完成、物理阴影根工作量/直接输出证实，整帧净胜及最终质量未判。不重复同配置；其他原 P/X 保留。 |

核对 HEAD 与作用域 AGENTS。R1.12/R2.08 已获 RendererCore.ts、FrameProgramLowering.ts 的必需非重叠 hunks 授权，独立提交且原 owner +/- 原样；其余 owner 的 GeometryPageStreamingRuntime.ts、ViewGeometryExecution.ts、GiSurfaceCache.ts、docs/performance/README.md 及两共同文件余差异未覆盖/暂存。R0 普通 winner 必需非重叠接管已获批准；根修实际位于干净 NativeSurface owner，无需修改保护的 ViewGeometryExecution。R0 必需 RendererCore 私有光源实际 route/半径/Smooth 接入、FrameProgramLowering Glass 真实版本别名修复均已获明确批准且只提交非重叠 hunks；各原 owner +/- 原字节复核。

## 三个架构产品

- **A / R0：真实基线**，未通过。90742ce0/b1c731f4/9d12d403/3e77a232：实际 Classroom 原始 Hosek 数据与 RGB curve/HSV，source→B 四方向 bitwise，真机 Native/world 9射线（透明前面、不同背向、反 winding、noncamera）、真实发布 Rect 同一 q/Le/PDF 差 ≤7.2e-7，真实两窗口6三角小 GLB fixed cook 及经认证 release 的实际 material slots/instance flags 真核，两 Native 图与3真实 Rect 绑定；不是整场 C 或完整 direct/world MIS。07f9b8873 已把真实 source profile 从认证的 Cook 槽位 attach 到实际 Native、3 Rect 提议、GPU light/GI grid 与 Glass 私有消费，同光源 true radius/Smooth；普通无 profile 无新增 GPU profile 资源，未经消费资格的 direct/LTC/OIT/fog 保持 fail-closed。全源隔离新 GLB 838实例/606140实例三角形，56纹理固定 Cook 成功，实际发布槽39/75、实例679/827，原正式 release 未覆盖。原1920×1080自然 Classroom 两次实际 first-full (frame130/35.93s、frame128/34.48s) GI/reflection/sun/local/world 完全共消费，但随后独立 MakeResident/CreateHeap OOM，第二次首帧冻结前设备释放；实际账本峰840768415B，现场GPU 3740MiB/余196MiB，退出回550MiB，未归因巨大后端驻留，不能签完整 C/降低质量。真实普通 glass-hit-identity-v2 过；aefe1342a 修复 Sky-Only Early-Z 就地写与真实 Glass 旧 preFog HDR 同时消费的 FrameGraph 环，原 owner 非重叠保存。原相同实机 source fixture v4 严格通过：2500真实隐藏窗口折射命中、三实际方向/真实三角绕序和 material slot，CPU exact Le 对照过；preGlass RGB=0、postGlass 有方向差，1实际 alpha slice、0 deferred/overflow。保留原 v2/v3 红与本次真实回归，不签全积分。全源 B 原机独立两128样本实际 seeds(81.68/80.93s)、完整1920×1080同相机与原A配对；新 B mean .39510/A .33604（+17.6%，仍非等价），相比仅Smooth B meanAbs .15486→.10053、p95 .54486→.35033、跨种残差 .33481→.23130，未调曝光，真实改善。Glass 原积分现有中心 shadow/top3 选择仍是明确后续算法归因，不伪造 q 可见性。Lone Monk 两次同帧原件同覆盖 7669/9216；最终 frame200 的7606 MRT+63普通 winner RT2均当前，1547 非空非MRT普通 winner 有效深度却 RT2未当前、两实际 program 均 deferred RT2 writer、无 background/closure wave；Native pre/post HDR 对该1547逐字节未改，确属普通 winner→execution bins/material/micro producer 当前资格遗漏，非合法 unlit 或后续积分差。e2b481a3 实际入队与 micro attr 全有效的1547均因 normal route.w=2 被 shared material writer 误判为 closure replay；现 normal/replay 明确不同实际 bind。最终相同 ROI 全9216当前 RT2/term（7606 MRT+1610 ordinary），Native/term .2141415/.2141408、B .113472，剩余能量失配不得冒签为输入差。普通 source 点灯 WGSL 新声明遗漏由285cd850修复；sparse wave 实机524288 coat属性、8波/131072 MegaLights shade全实际，严格 SSR classification 当前0 rays仍保留原红，不签完整 oracle。R0.20/R0.30 仅允许完整输入后的算法失败带原件转交，缺当前输入不能转绿；Atelier 16帧无tap当前候选仍非冻结 A。
- **B / R1：真实同帧需求及消费**，本次关键根因完成，正式阶段门待 R0。新全源 Classroom 同帧正控两次实际全需求共消费，随后设备 OOM 与首帧 receipt 分开处理。最终 aefe1342a 仅有 refraction 时禁 HDR 就地别名，不改变普通 Bistro/无glass已证路由；最终源码五文件39/39 真实窄契约（含 startup optical、frame program 与 Native bins）过，保留正式 R0→R1 顺序。fad3d135 冻结实际 scene/view/session/frame/product 和同一真实 GPU fence，两处首次标记统一；旧 serial75 fade .04296875 被拒，满 fade 同命令实际产品才完整，首帧零需求、abort、replacement 与旧代迟到 fence 实机通过。自然 Bistro rainy-night 连续 100–180s 不完整的根因为旧世界代 ordinal 数量失效、同候选预算重试被每帧重置；ae4717c5/39abe1a2/d204a313 修复 OMM 代、严格拓扑身份证明和有界阶梯，实际第2世界代发布，frame204 GI/reflection/fog/sun/local/world 同一命令全部需求/生产/消费，46.4s 自然正控，零拒绝。此为光学同消费，纹理/几何精化、后台排空独立记录（仍有 backlog）。M7 实际 ON CWBVH/HitLight/ShadeWorld，OFF transition1，后续0 encode/0B（ON 8,866,692B）；b4999849 只对真实已提交环境族调度热关闭 PSO，原冷 prepare 合同8文件76/76、原实际 M7 oracle 再绿。
- **C / R2：世界查询与阴影净成本**，未通过。2458f64b/3561025f R2.13–18与LocalVSM容量/MASK根因保持，3e3bdb75 exact adaptive local 低复杂度增量 .272→.0246ms、高复杂度局部−.2698ms，raw/consumer≤1LSB；command净胜未判。1311f11b 方向单调有界配对、真实 SW/1024 容量、每work保留 pair或全原槽 exact fallback，c2e998b5 修真实 impostor persistent depth alias FrameGraph环。实际 cap1 legacy 反序9像素差随 debt182→136/全量atlas变化，零debt同请求同phase仅两页反序全真实深度/hash/consumer bitwise，保留原红；actual baked impostor ON/OFF generation3/6、real draw/depth、pairLimit=0、全原槽 commit，split/unified hash同、pending/unknown/mismatch=0，两runner仅 teardown异步device destroyed日志 INVALID，保留真实payload。新 high A0/ABBA 10暖16有效、48同 demand、真实 incidence 33294→1027、A/B raw bitwise；方向 .8213→.7140ms、两对−.1495/−.0649，却 A/A .1058，command 7.8305→7.1164ms、两对+.541/−1.969、A/A1.508，严格区间跨0，不签 P；旧小外部3像素差保留。R2.04 同代一次真实发布/减字节已证，原旧多角色 ABI 不可等价重建，当前整帧净胜未证。R2.04/08/09 原定独立 P 全未判，必须保留对应原件。2026-12-25 项目负责人明确批准三项改为各自正确性闭合 + 一次同质量集中整帧净成本组门（R2.19）；不能将局部下降、单项未判或错误快基线当净胜，其他原 P/X 不变。禁止据同噪声重复 ABBA。组 P 初次夹具在冷静态32帧之后真实 world GI 尚未就绪，0 有效计时即 INVALID；只修前置后一次有效集中 A0/ABBA（五腿各192真实冷准备、fade=1、10移动暖、16普通 command，共80有效帧）。输入、实际 direction/local activation、需求/设备一致；相位10 incidence49984→1021、local items904→18，Sun 两对 identity/depth/mask 全 bitwise、pending/alpha/producer-consumer mismatch=0，local raw/consumed≤1LSB；普通 command A0/A1/B1/B2/A2=10.089468/10.187860/8.658082/9.094526/9.234116ms，平均−.834684ms，两对−1.529778/−.139590、A/A .953744，配对块95% [−1.620881,−.048487] 仍不超过 A/A，原 abbaNetWin UNCOVERED/upper +1.42194ms；且最终 HDR/显示差异、A/A 本身亦越过冻结质量门，sameQuality=false。仅从原始 raw 作描述性复算：线性 RGB RMSE A/A 三对 .00246–.00458、B/B .00441、A/B 两对 .00393/.00455；显示 RGB RMSE A/A .00283–.00381、A/B .00365/.00375，但 A/B 显示 P95 .00877 高于 A/A 最大 .00679。没有真实同帧分项/路径收据能区分正常随机性和路径实际差，不修改冻结质量门。组 P 真实未签，绝不按局部降本或默认筛查假过；保留全原帧及原质量双方 readback，不再重复同配置。

R0→R1→R2 原始准出顺序不变，R2.19 必需组 P 与其他原门未判仍阻断，X 保留有证否决。独立生产修复与局部证据不等于整卡签发。无 push、无全库测试、不提前整套后续算法。

## 原件入口

完整原83KB历史证据保留 Git bc912fe3:docs/MASTER.md，按原件/source identity 复用，不以新 HEAD 重签。

| 产品 | 当前关键证据（相对 .local/validation 下目录） |
|---|---|
| R0.30 | classroom-authored-evaluator/{profile-export-receipt,restored-B-receipt,fixed-source-cpu-comparison,native-world-authored-input-v3,native-world-and-direct-proposal-v2,actual-cooked-binding-receipt}.json；lone-monk-rt2-native-producer-2026-12-25T03-36-48-657Z/rt2-source-attribution.json、lone-monk-rt2-visibility-final-2026-12-25T03-40-27-940Z/mrt-source-attribution.json；lone-monk-native-bin-admission-2026-12-25T03-51-23-126Z/{receipt,queue-qualification,micro-attr-identity}.json；lone-monk-micro-primary-fixed-2026-12-25T03-55-54-217Z/{receipt,micro-primary-qualification,current-native-energy-qualification}.json；micro-primary-replay-k04-actual-v2.json（实际闭包/光源工作过，SSR strict red）；classroom-authored-final/{scene-info.json,cooked/cook-receipt.json,combined-unit.json,final-source-targeted-unit.json,glass-ordinary-v2.json,glass-authored-v2.json,glass-authored-v3.json,glass-authored-v4-version-fix.json,canonical-B/canonical_meta.json,full-restored-B-vs-original-A.json,classroom-actual-C-*/receipt.json}（真实整源、实际独立B、Glass图环根修/真实方向输入过、全C光学共消费及硬件OOM失败）；atelier-A-candidate-2026-12-25T01-50-56-729Z/receipt.json（候选）。 |
| R1.12 | r112-integrated-actual-fa86f438.json、r112-late-fence-integrated-39abe1a2.json、bistro-world-qualified-rain-night-2026-12-25T02-33-47-368Z/receipt.json、world-lease-recovery-ladder-unit.json、m7-post-first-submission-sibling.json、r1-concentrated-post-submit-warmup.json。 |
| R2.19 | current-consolidated-evidence-index.json；r209-raster-crossing-2026-12-25T01-52-16-368Z/receipt.json、r209-raster-crossing-2026-12-25T02-06-22-836Z/receipt.json、r209-adaptive-mask-material-identity/r209-five-lights-lab.json；r208-capacity-attribution-2026-12-25T03-26-21-984Z/receipt.json、r208-real-impostor-route-2026-12-25T03-35-46-713Z/receipt.json（两者真实payload过，runner原INVALID）与 r208-exact-high-net-crossing-2026-12-25T03-29-17-237Z/receipt.json（同质量、P未判）。原2458f64b/3561025f按身份复用。当前组 P 原 INVALID 及最终80有效帧/raw/全部门见 r204-208-209-group-p-2026-12-25T04-13-00-496Z/receipt.json、r204-208-209-group-p-2026-12-25T04-17-53-374Z/receipt.json；集中新索引 current-group-decision-index.json。 |
