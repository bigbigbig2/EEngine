---
id: specs/offline-asset-release-v2
state: current
verifies:
  files:
    - engine/tools/compile-asset-release.mjs
    - engine/tools/compose-asset-releases.mjs
    - engine/tools/asset-package-planner.mjs
    - engine/tools/package-access-units.mjs
    - engine/tools/repack-asset-release.mjs
    - engine/tools/asset-release-accounting.mjs
    - engine/tools/verify-offline-scene.mjs
    - engine/src/assets/AssetRelease.ts
    - engine/src/assets/ModelAsset.ts
    - engine/src/assets/geometry-product/ReusableGeometryProducts.ts
    - engine/src/assets/ReleaseLocator.ts
    - engine/tools/exact-mask-transport.mjs
    - engine/src/assets/ImageTextureProduct.ts
    - engine/src/assets/ImageTexturePayload.ts
    - engine/src/assets/MaterialProduct.ts
    - engine/src/assets/InstanceProduct.ts
    - engine/src/loaders/loadAssetRelease.ts
    - engine/src/gpu/GpuModelResidency.ts
---

# Offline Asset Release V2

目标与阶段边界见统一设计（历史归档 `6c526446:docs/design/eengine-offline-asset-compiler-2026-11.md`），实际检查与限制见执行§18（历史归档 `6c526446:docs/implementation/eengine-offline-asset-compiler-execution-2026-11.md`）。本文只冻结当前生产合同；旧产物重新 Cook，不提供旧 Image 或 Scene 发布 reader。

## 身份与发布

`ProductID`标识产品语义；`BlobID = SHA256(exact encoded bytes)`标识不可变字节；`ReleaseID = SHA256(canonical JSON(root without releaseId))`标识本次位置布局。Product不包含CDN地址。多个语义角色可引用相同Blob，locator保留`kind/kinds`；位置不参与产品身份。

唯一可变入口`release.json`采用`eengine-asset-release-v2`与profile `exact-soa4-query4-image5-scene1`，含scene BlobID、最多256个locator页、blobCount与qualityEvaluated。根≤128KiB。locator页由BlobID前2个hex分区，各≤4096项/512KiB。二进制页采用OELC1；解析后保持`id/bytes/decodedBytes/kind/kinds/priority/uri/offset/objectBytes`视图。页长为`32 + 40*shardCount + 64*blobCount`：32B头含magic/version/counts与保留零，40B shard行含完整SHA256与u64 objectBytes；64B blob行含SHA256、u64 offset、u32 shardIndex/encodedBytes/decodedBytes/kindMask、u16 primaryKind、u8 priority与保留零。shard表及blob表严格按hash排序、拒绝重复/越界/未知kind/非法保留位。URI由完整shard hash导出，不在每行重复。Runtime继续使用BigInt，不把u64身份域降为Number。旧V1 JSON locator重新发布或Cook，不提供生产兼容reader。每个shard无重叠、无未归属尾部，完整hash与typed依赖在root切换前验证。

Planner先闭合显式first-use dependencies，再按bootstrap/stream与dependencyGroup（无则spatialKey/affinity）hash前1个hex形成最多32个桶；桶内构造affinity、dependency locality和可选trace三种bounded next-fit候选。trace按真实startedMs/first-use先排序，再以dependencyGroup/firstUseClass/affinity/order/BlobID作确定性fallback，不被dependencyGroup字典序覆盖。cost模式先比较同一需求批次的Range数和overfetch，再比较access runs/locality-shard references；不因trace非空强制选trace。Image成本复用生产imageRanges边界，G/Q先形成完整accessUnit再装箱。显式affinity/locality/trace模式只用于固定条件对照或调用方选择。正常shard目标默认16MiB，可选1KiB～64MiB；超过目标但不超过64MiB硬上限的完整access unit独占一个shard，不拆Blob、不改内容或准入硬上限。超过64MiB则拒绝并报告unit身份、各Blob/kind/extent，归对应producer拆分。G/Q通过accessUnit共同准入shard；重复Blob或不同urgency仍可能分离，reader保留独立读取。桶内插入可能重写本桶多个shard；不承诺严格O(1)更新。`repack-asset-release`只改物理位置，不调用Cook，产品/blob身份不变；composition也从typed graph恢复相同locality hints。

不可变依赖先完成，root最后rename。`publishScenePackage`只复制当前认证闭包；source、QA、commands、receipts、`.compiler-products`、Native `.oegpack`与JSON中间文件不发布。中断保留旧root。本地发布/GC由同一`.release-lock`互斥。GC需caller提供保留/在用roots与宽限期，不自动感知远端Runtime lease，也不自动清理全局构建CAS。

## Typed Products

| 产品 | 当前合同 |
| --- | --- |
| Geometry Release | `eengine-geometry-release-v1`，保持既有ProductID，引用Native OEGPACK6 metadata prefix（版本现状见 [Virtual Assets](../domains/virtual-assets.md)）和每页geometry/query Blob。Native容器是编译中间结果；位置重排不重新LOD Cook。 |
| Image | schemaVersion6（二进制 `OEIM`：16B header + UTF-8 元数据 + 52B/item 表）；content/recipe、logicalSemantic/channelMask/channelMap、完整mip/plane域。item只存SHA、codec、长度与域，不内联位置；source用独立locator绑定。普通 `resident` 保持 `image`(`avif`/`png`) + Spark GPU 编码与 `exact`(`raw`/`zstd`)；`virtual` 统一使用 `bc-page`（`144×144` RDO-BC7/BC5/BC4/R8 + Zstd/raw），R→BC4、RG→BC5、RGB/RGBA→BC7。 |
| Exact Plane | 全域同UNORM8常量时零payload；否则raw或独立Zstd。Native levels9/15/19择实际最小值，windowLog19/checksum，压缩不小于raw则用raw；解码必须逐字节R8相同。单owner≤512²B，复用既有固定4MiB Zstd WASM。 |
| Material | `eengine-material-product-v1`，Definition/参数/texture binding/sampler/transform分别intern。参数与图constant以F32 bit words保存；Standard恢复可变参数和typed slots，custom恢复原AppearanceGraph。Application实例保持独立。 |
| Model | `eengine-model-product-v2`，geometry ref、去重materials字典和最多8项`{asset,slot,source}`domain表。slot索引本Model materials，source为源primitive ordinal；profile从OEGPACK group/vertexFormat推导。独立asset保留Query/裁剪，具体material不制造Geometry Product。旧Model重新Cook，无V1 production reader。 |
| Scene | `eengine-scene-product-v1`，Material引用、Image/Model有限字典、cell目录页、源/展开placement计数、source/bounds/evidence。cell目录每页≤256项；cell含有界instance block refs。按64单位空间桶归属，完整world AABB支撑跨cell需求，大对象只有一个稳定成员。 |
| Instance | magic `EINS0001`，版本1、128B header；ID/T/R/S/flags五列，模式0 default、1 constant、2 dense。ID必须dense；record指定offset/bytes/mode/width。末尾异常块每项68B：row u32+16个F32 bits。≤4096行/512KiB。 |

Instance的TRS只是一种候选表示，按既有`mat4FromTRS`逐F32位复现原world矩阵才接受；非TRS/shear、负/零scale、signed zero等不能精确重建时写matrix exception，禁止epsilon。当前没有独立source carrier/custom列；源custom attributes仍因无真实consumer而显式拒绝。源node/EXT语义已在Catalog完整展开为prototype placement；GPU仍消费原矩阵ABI，Runtime N×P行成本仍存在。

Image interior不绑定sampler/address。`withAddress`恢复binding语义，resident可共享identity；VT view identity包含真实address以隔离border/tail。local payload view仍回原source读取。仅当所有消费mip一致才折叠constant；normal XY的Z重建留在原sample合同，不能把stored B=0当逻辑Z。Material remap与常量折叠发生在冷native图编译，无新稳定帧解码或VM。

物理bootstrap分类包含全部resident planes和`ImageTexturePages.tail()`完整protected level/page owner依赖（含NPOT/gutter），而不是最后四级mip近似；compiler、repack、composition使用同一规则。补齐漏计只改物理分类/布局，不改变Image Product或payload identity。

## Runtime与寿命

`loadAssetRelease`返回CPU source/activation handle；`cells()`按需读取目录，`activateCell`原子构造并加入既有`ModelAsset/InstanceSet`。`placements(key)`映射稳定source ID到当前InstanceSet runtime handle；卸载重载后后者generation允许改变。取消/迟到cell不得重新挂回Scene。全局active ID唯一且≤1,048,576，Model/Image/Material只随需求加载并在末真实content lease后退休。

离线CPU描述容量由`AssetReleaseSceneOptions.geometryMetadataBytes`整体计账，并通过`ModelContentSource.geometryMetadataBytes`传入同一`ReusableGeometryProducts`变体检查；该复用层借用已认证的共享descriptor/analysis，不应再以独立固定32MiB否决整体准入已接受的产品。普通独立模型未配置时仍默认32MiB。容量是检查上限，不预分配；成功、失败及最后reader退休继续使用原生命周期，GPU容量由device owner独立协商。

Loader不创建长期GPU资源。`Renderer.prepare/render/releaseScene`继续使用原ScenePublication、GpuModelResidency、VG、VT与query。`GpuModelResidency`按ProductID/revision与逐字节descriptor一致性共享一次物理geometry admission，材质appearance独立；首个Range provider保留到全部共享消费者与publication/query fences退休。失败fence隔离到device teardown，不伪造退休成功。

Replayable离线source不主动物化所有声明页，不进入全量spill；原Web producer仍使用既有有界artifact store。Range经原Worker/credit/hash验证，G/Q可一次邻近Range或分开读取。metadata读取最多4并发、合计64MiB encoded在途信用；locator cache按8×encoded估算并限制8MiB，Geometry CPU metadata按6×prefix收费、合计64MiB预准入，Image目录/索引/locator引用按12×directory encoded收费、独立合计64MiB并在读取目录前准入，GPU共享descriptor合计32MiB。上述收费是显式容量合同，不等于JS/browser RSS精确峰值。已返回且consumer持有的decoded数据不计入在途信用。

调用方应先撤cell并完成Renderer/query退休，再`close()` source；close等待末Model content退休，不能关闭仍借用它的GPU consumer后让source复活。`.close()`取消source IO；显式lease/fence错误须可观察。

## 计量与资格

`asset-size-accounting`以当前root可达的唯一物理闭包计TOTAL，分类互斥；逐LOD/leaf/parent属性、header、Query graph/maps、Image semantic/mip/mode/exact、Material intern数、Instance与CAS另列嵌套计数。CAS logical/dedup来自匹配ReleaseID的构建receipt；release-only拷贝缺少receipt时为null，不猜测。首屏bootstrap为所有priority0 blobs及根/locator的保守计数，不代表真实相机网络trace。Runtime RAM/VRAM与cold Range另用真实证据。

fixed保持`qualityEvaluated=false`；High搜索必须保留全部resident20/VT60候选及现有GPU material/normal/alpha/边界评价合同。P1不新增direct BC/UASTC/XUBC7网络codec，不取得Spark shader公开再分发许可，不授予Compact或整场性能资格。

P2 transport与布局选择、Cost Cards、候选拒绝与测试记录统一见执行§19（历史归档 `6c526446:docs/implementation/eengine-offline-asset-compiler-execution-2026-11.md`）。二进制locator不改变BlobID与ProductID；repack只改变位置/ReleaseID。

Whole-Asset的Prototype/Model V2、cook-domain liveness、完整transport资格和access-aware实际结果见执行§20（历史归档 `6c526446:docs/implementation/eengine-offline-asset-compiler-execution-2026-11.md`）。低mip逐级质量失败不能被全图aggregate High通过掩盖；当前没有新的生产texture transport codec。


## Semantic Cache 与冷访问 Trace（2026-11-02 收尾）

完整source snapshot与semantic cook key严格分离。Catalog完整哈希GLB/外部buffer闭包；元数据与Native catalog必须属于该快照。阶段前后stat(size/mtimeNs/ctimeNs)作快速拒绝，阶段闭合和root最终rename前重新完整哈希；缓存命中也不跳过源验证。Canonical Action只包含live accessor有效元素、拓扑、mode、兼容alpha/culling、normal UV/LOD weights、Exact profile及工具hash。padding/stride内dead字段、buffer offset、concrete material/placement不进入该key；等价源编码继续在Canonical Blob/LOD层汇合。accessor digest与最多32MiB view cache只活在本Catalog，单view最多512MiB，压缩view复用固定安装的meshoptimizer decoder，不引入全局缓存。

Whole-scene编译只产出`packs/assets/prototypes/modelPlacements`；`prototype.json`无placement矩阵，Prototype Domains拥有`materialSlot/material/sourcePrimitive`。Model V2一次建立binding字典与local bounds，Instance/Cell直接消费logical placements。`geometry-cook.json`与model级`source-map.json`保留诊断来源；`cook-receipt.json`只存source、image checkpoint refs与evidence。Whole-scene不再生成`scene.oescene`、`scene.materials.json`或primitive级映射数组。独立Native低级pack writer/inspector仍可输出geometry诊断manifest，但Runtime parser/scene mapper及公开manifest入口已删除，纯OegPackProductAsset只提供Geometry Provider/Range。该诊断输出不是Scene发布路径，也不被Whole-scene编译依赖。

`loadAssetRelease(url, signal?, observeAccess?)`可选观察完成的冷IO；不存全局log，不在render loop回调。事件包含Blob IDs、started/completedMs、kind、priority、cacheHit、actual bytes/usefulBytes/ranges；G/Q含accessUnit/page，Image page含plane/mip/x/y，cell/instance批次含cell key。logical batch先于物理coalescing记录，失败/未认证批次不冒充成功访问；decoded cache hit记录0字节/0 Range。关闭诊断无逐帧遍历/分配；调用方负责有界存储且observer不得抛异常。

Trace文件`{schema:"eengine-asset-access-trace-v1", scene, events}`可由正常编译的`trace`参数、scene CLI的`EENGINE_ASSET_TRACE`、range CLI的`--trace`及repack CLI消费。trace scene必须匹配当前Scene BlobID；原始event数组仍可供程序内调用。`repack-asset-release.mjs <input> <output> --trace <file> --layout cost|affinity|locality|trace --shard-bytes N`只输入已认证typed graph，绝不启动Geometry/Texture producer。trace不是Product、Blob或Scene identity的一部分。raw trace最多100万events、每批64 Blob；未覆盖资源仍稳定fallback。真实收益与未测指标见执行§21，不能从排序可变推导任何场景必然提速。
