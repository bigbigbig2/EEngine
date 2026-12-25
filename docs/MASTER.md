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
| [第一张 · 引擎基础架构与正确性](design/eengine-universal-runbook.md#card1) | **未准出**。R1 实际产品完成、R2 真实容量/质量根因已修；R0 当前 Native 普通 winner 漏产与 Classroom 全需求真实运输、R2 原 P 未判。 | 只解决已证的普通 winner→Native 当前 RT2 漏产及源输入真实消费边界；R2 缺净胜须新设计/正式裁决，不重复同噪声 ABBA。 |

核对 HEAD 与作用域 AGENTS。R1.12/R2.08 已获 RendererCore.ts、FrameProgramLowering.ts 的必需非重叠 hunks 授权，独立提交且原 owner +/- 原样；其余 owner 的 GeometryPageStreamingRuntime.ts、ViewGeometryExecution.ts、GiSurfaceCache.ts、docs/performance/README.md 及两共同文件余差异未覆盖/暂存。新的 R0 普通 winner 资格修复须协调该 owner 边界。

## 三个架构产品

- **A / R0：真实基线**，未通过。90742ce0/b1c731f4/9d12d403/3e77a232：实际 Classroom 原始 Hosek 数据与 RGB curve/HSV，source→B 四方向 bitwise，真机 Native/world 9射线（透明前面、不同背向、反 winding、noncamera）、真实发布 Rect 同一 q/Le/PDF 差 ≤7.2e-7，真实两窗口6三角小 GLB fixed cook 及经认证 release 的实际 material slots/instance flags 真核，两 Native 图与3真实 Rect 绑定；不是整场 C 或完整 direct/world MIS。非零 Smooth 仍 fail-closed：部分 deferred/forward/透明/fog 的实际采样 visibility 路径只有中心投影/无真实 q/GI coupling 排斥 RFR，不能伪等价。Lone Monk 两次同帧原件同覆盖 7669/9216；最终 frame200 的7606 MRT+63普通 winner RT2均当前，1547 非空非MRT普通 winner 有效深度却 RT2未当前、两实际 program 均 deferred RT2 writer、无 background/closure wave；Native pre/post HDR 对该1547逐字节未改，确属普通 winner→execution bins/material/micro producer 当前资格遗漏，非合法 unlit 或后续积分差。下一最窄原件核普通 winner 入队、micro attribute validity、实际 writer，协调共同 owner；不重测已证 A/B。R0.20/R0.30 仅允许完整输入后的算法失败带原件转交，缺当前输入不能转绿；Atelier 16帧无tap当前候选仍非冻结 A。
- **B / R1：真实同帧需求及消费**，本次关键根因完成，正式阶段门待 R0。fad3d135 冻结实际 scene/view/session/frame/product 和同一真实 GPU fence，两处首次标记统一；旧 serial75 fade .04296875 被拒，满 fade 同命令实际产品才完整，首帧零需求、abort、replacement 与旧代迟到 fence 实机通过。自然 Bistro rainy-night 连续 100–180s 不完整的根因为旧世界代 ordinal 数量失效、同候选预算重试被每帧重置；ae4717c5/39abe1a2/d204a313 修复 OMM 代、严格拓扑身份证明和有界阶梯，实际第2世界代发布，frame204 GI/reflection/fog/sun/local/world 同一命令全部需求/生产/消费，46.4s 自然正控，零拒绝。此为光学同消费，纹理/几何精化、后台排空独立记录（仍有 backlog）。M7 实际 ON CWBVH/HitLight/ShadeWorld，OFF transition1，后续0 encode/0B（ON 8,866,692B）；b4999849 只对真实已提交环境族调度热关闭 PSO，原冷 prepare 合同8文件76/76、原实际 M7 oracle 再绿。
- **C / R2：世界查询与阴影净成本**，未通过。2458f64b/3561025f R2.13–18与LocalVSM容量/MASK根因保持，3e3bdb75 exact adaptive local 低复杂度增量 .272→.0246ms、高复杂度局部−.2698ms，raw/consumer≤1LSB；command净胜未判。1311f11b 方向单调有界配对、真实 SW/1024 容量、每work保留 pair或全原槽 exact fallback，c2e998b5 修真实 impostor persistent depth alias FrameGraph环。实际 cap1 legacy 反序9像素差随 debt182→136/全量atlas变化，零debt同请求同phase仅两页反序全真实深度/hash/consumer bitwise，保留原红；actual baked impostor ON/OFF generation3/6、real draw/depth、pairLimit=0、全原槽 commit，split/unified hash同、pending/unknown/mismatch=0，两runner仅 teardown异步device destroyed日志 INVALID，保留真实payload。新 high A0/ABBA 10暖16有效、48同 demand、真实 incidence 33294→1027、A/B raw bitwise；方向 .8213→.7140ms、两对−.1495/−.0649，却 A/A .1058，command 7.8305→7.1164ms、两对+.541/−1.969、A/A1.508，严格区间跨0，不签 P；旧小外部3像素差保留。R2.04 同代一次真实发布/减字节已证，原旧多角色 ABI 不可等价重建，当前整帧净胜未证。R2.04/08/09 原定 P 全未判，必须保留；新性能设计或正式用户裁决主成本/阶段边界，禁止再次机械 ABBA。

R0→R1→R2 原始准出顺序，R2.19 必需 P 未判阻断，X 保留有证否决。独立生产修复与局部证据不等于整卡签发。无 push、无全库测试、不提前整套后续算法。

## 原件入口

完整原83KB历史证据保留 Git bc912fe3:docs/MASTER.md，按原件/source identity 复用，不以新 HEAD 重签。

| 产品 | 当前关键证据（相对 .local/validation 下目录） |
|---|---|
| R0.30 | classroom-authored-evaluator/{profile-export-receipt,restored-B-receipt,fixed-source-cpu-comparison,native-world-authored-input-v3,native-world-and-direct-proposal-v2,actual-cooked-binding-receipt}.json；lone-monk-rt2-native-producer-2026-12-25T03-36-48-657Z/rt2-source-attribution.json、lone-monk-rt2-visibility-final-2026-12-25T03-40-27-940Z/mrt-source-attribution.json；atelier-A-candidate-2026-12-25T01-50-56-729Z/receipt.json（候选）。 |
| R1.12 | r112-integrated-actual-fa86f438.json、r112-late-fence-integrated-39abe1a2.json、bistro-world-qualified-rain-night-2026-12-25T02-33-47-368Z/receipt.json、world-lease-recovery-ladder-unit.json、m7-post-first-submission-sibling.json、r1-concentrated-post-submit-warmup.json。 |
| R2.19 | current-consolidated-evidence-index.json；r209-raster-crossing-2026-12-25T01-52-16-368Z/receipt.json、r209-raster-crossing-2026-12-25T02-06-22-836Z/receipt.json、r209-adaptive-mask-material-identity/r209-five-lights-lab.json；r208-capacity-attribution-2026-12-25T03-26-21-984Z/receipt.json、r208-real-impostor-route-2026-12-25T03-35-46-713Z/receipt.json（两者真实payload过，runner原INVALID）与 r208-exact-high-net-crossing-2026-12-25T03-29-17-237Z/receipt.json（同质量、P未判）。原2458f64b/3561025f按身份复用。 |
