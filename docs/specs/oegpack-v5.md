---
id: specs/oegpack-v5
state: history
verifies:
  files:
    - engine/tools/asset-core/src/package/OegPackWriter.cpp
    - engine/tools/asset-core/src/product/DecodedGeometryProduct.cpp
    - engine/src/assets/OegPackV5.ts
    - engine/src/assets/AssetBlocks.ts
    - engine/src/assets/codec/GeometryZstd.ts
    - engine/tools/asset-core/include/eengine_asset/GeometryMeshTransport.h
    - engine/tools/asset-core/src/GeometryMeshDecoder.cpp
    - engine/src/assets/geometry-product/GeometryQueryProduct.ts
    - engine/src/assets/geometry-product/OegPackProductProvider.ts
---
# OEGPACK 5 / Query 4

以下描述 P1-3 的旧格式。当前格式入口见 [OEGPACK 6 / G5 / Q5](README.md#索引)。

本规范冻结P1-3当前合同，实施结果与限制见[统一执行§17](../implementation/eengine-offline-asset-compiler-execution-2026-11.md#p1-results)。只支持major/minor 5/0；旧包重新Cook，不保留reader/adapter。SoA4 GPU payload、48B hierarchy、64B GroupHeader、44B MeshletHeader、16B GroupDirectory/VertexFormat及现有residency ABI保留。

## 文件与身份

全部little-endian；offset为u64，count/length为u32。header 256B，magic为`OEGPACK\0`，endian marker为`0x01020304`，logical page shift18、capacity262144。flags/reserved为0、default codec为1；块自己的codec为准。

物理顺序：header → asset128/root4/hierarchy48/group16/page32/bootstrap4/format16表 → Query index → 64B block directory → 256B对齐 → `[G0][Q0][G1][Q1]…`。各表16B对齐；不得有未索引尾字节，block定位域完整、无交叠。Runtime metadata前缀≤64MiB，Query root≤32MiB；超限须分割Product，不能截断。

| Header byte | 内容 |
| --- | --- |
| 40…64 | asset/root/hierarchy/group/page/format/bootstrap counts |
| 72/80/88/96/104/112/120 | 对应asset/root/hierarchy/group/page/format/bootstrap表u64 offsets |
| 128/136 | metadata结束兼payload开始 / fileBytes |
| 144…175 | recipe SHA256 |
| 176…207 | packContentHash |
| 208/216 | Query index offset/bytes，u64 |
| 224…255 | 独立Geometry ProductID |

`packContentHash = SHA256(metadata prefix with bytes176…207 zero)`。它认证locators/codecs/blob IDs，作为scene manifest的packId。ProductID不含package位置、压缩codec、blob directory；构造为SHA256(domain `EENGINE-GEOMETRY-PRODUCT-V4`的UTF8 bytes + recipeHash + 八项section记录)。八项依次asset/root/hierarchy/group/page/bootstrap/format/query；每项为`u32 ordinal + u64 byteLength + SHA256(section bytes)`。重新编码/重新定位相同语义表和decoded Query不改变ProductID；重新划分逻辑页会改变页/图表，不能伪称同Product。

32B page record：identity16B、firstGroup u32、groupCount u32、effectiveDecodedBytes u32、flags u32。flags bit0表示bootstrap。当前Product要求页内GroupID连续、与directory一致，所有group完整落入prefix；logical capacity不是必须传输的长度。page identity仍为domain-separated GroupID/payloadBytes/payload SHA256上卷，截取16B；完整decoded页digest另报，不混同。

## 独立block

每页两个64B记录，顺序geometry(kind0)、query(kind1)：

| byte | 内容 |
| --- | --- |
| 0…31 | SHA256(encoded bytes)，BlobID |
| 32 | file offset u64 |
| 40/44 | encoded/decoded byte lengths u32 |
| 48/52 | codec / CRC32(encoded) |
| 56/60 | kind / logical PageID |

codec0为raw且encoded=decoded；codec1为完整独立Zstd frame。必须checksum、已知content size、无字典、受限window、无尾字节或串联frame。codec2为EMV1包裹的meshoptimizer vertex v1 stride4 + Zstd：12B LE头依次为magic `0x31564d45`、原decoded长度、meshopt intermediate长度，后接与codec1相同的独立checksummed Zstd frame。intermediate≤512KiB，原decoded长度必须与block目录一致且是4的倍数；恢复后调用完整上游vertex decoder，不使用浮点filter、remap或三角codec。Native只有含12B头实际小于raw/Zstd时才选2。G decoded≤256KiB，Q≤512KiB；固定4MiB共享WASM heap内增加512KiB static intermediate，不新增第二module/heap。每块校验长度、CRC和encoded SHA；Query index另认证decoded Query SHA。G/Q可合并一次Range，分别解码/验证，不能把整个Q放入启动prefix。

## Query index

root字节公式：`128 + 64*groups + 8*clusters + 48*pages`。这与旧`80*clusters + expanded maps/children`不同。

128B header：magic `0x3449474f`、version4、headerBytes128、total；16…47 recipeHash；48/52/56/60为group/cluster/page/asset counts；64/68/72为group/cluster/page表offset；76 static revision=0；80…111 content SHA256（计算时此域清零）；112…127 reserved=0。

64B group列：PageID/ownerAsset/firstCluster/count/format/lod/flags/error各4B，32…55为覆盖自身与全部后代的min/max AABB，56…63为0。8B cluster列：refineGroupID（leaf为invalid）与triangleCount低16/vertexCount高16。每种count在1…128内；refinement同asset且LOD严格下降。root恰为无incoming的bootstrap group；CSR incoming是Runtime派生物，不重复序列化children。重复asset alias不替代prototype引用；共享placement引用同一asset。

48B page列：decoded Query SHA25632B、decodedBytes u32、cluster recordCount u32、保留8B。页记录完整覆盖真实group成员，不能以首编号+数量猜测任意页的cluster身份。

## Query page

`64 + 20*clustersOnPage + 4*explicitValues`，最大512KiB。header为magic `0x3450514f`、version4、PageID、recordCount、totalBytes、recordsOffset64、dataOffset；28…63为0。

20B record：clusterID、primitive mode/base、vertex mode/base。mode0为完整u32 `base+local`；mode1为raw u32 exceptions，base是value数组offset；mode2只允许coarse vertex全invalid，base必须`0xffffffff`。coarse非连续primitive与部分非invalid vertex必须保留raw例外；leaf不得invalid，primitive在源域内。Native构建验证所有leaf primitive双射、vertex correspondence与源corner；分页消费继续认证每页，不能为启动验证预取完整maps。

图root digest、page digest、recipe和页关联都须校验。resident validation联合核geometry count、format、LOD/refine、bounds、source identity页和完整写域。QueryDirectory按完整cut重建现有112B GPU cluster ABI；SCGI仍读同一几何banks，不增加第二份精确网格。当前coarse没有coverage proof，因此query cut仍下钻exact leaf；maximumError不能授权丢失源覆盖。

## Runtime与容量

Descriptor为schema4/binary4/profile5，runtime字符串`eengine-vg-v4-soa4-query4`，WebCook ABI8、event protocol2、spill artifact2。Query root+CSR+resident Query页/derived columns共享每device64MiB CPU账本，retire/abort/loss释放；metadata snapshot上限64MiB。Query GPU目录/working-set继续各自容量准入，未知或缺页为pending/unknown，容量失败不得变为ray miss。

读取预算包括G/Q和immutable snapshot；GPU upload只计geometry prefix。Worker prepared ready charge由G/Q decoded lengths、cluster数和group数导出，decoder heap另预留。bootstrap最多16页一批；不隐瞒所有candidate/retained/GPU目录都可能额外占内存。没有新增稳定帧解压、frame dispatch或submit。
