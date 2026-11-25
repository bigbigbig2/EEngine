#include "eengine_web_geometry_cooker/WebGeometryCookerAbi.h"

#include "eengine_asset/CanonicalGeometry.h"
#include "eengine_asset/Cardify.h"
#include "eengine_asset/DecodedGeometryProduct.h"
#include "eengine_asset/GeometryCookRecipe.h"
#include "eengine_asset/Hash.h"
#include "eengine_asset/MeshSdf.h"
#include "eengine_asset/MeshSdfMask.h"
#include "eengine_asset/OegPackBuilderV7.h"
#include "eengine_asset/OegPackCodec.h"
#include "eengine_asset/OegPackWriter.h"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <future>
#include <limits>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

using namespace eengine::asset;

constexpr std::uint32_t kAbiVersion = 14u;
/** Upper bound on per-cook worker threads; the pthread pool is sized the same. */
constexpr std::uint32_t kMaxCookThreads = 8u;
constexpr std::uint32_t kCanonicalHeaderBytes = 128u;
constexpr std::uint32_t kCanonicalDomainBytes = 48u;
constexpr std::uint32_t kCanonicalVertexBytes = 72u;
constexpr std::uint32_t kRecipeBytes = 96u;
constexpr std::array<std::uint8_t, 8> kCanonicalMagic = {'O','E','W','G','C','A','N',0};
constexpr std::array<std::uint8_t, 8> kRecipeMagic = {'O','E','W','G','R','C','P',0};
constexpr std::uint16_t kDomainGenerateNormals = 1u << 0u;

thread_local std::string gLastError;

struct CookResult {
    /** Descriptor-stage skeleton: final IDs and layout, no page payloads. */
    DecodedGeometryProductPlanV5 plan;
    /** Group payloads retained for on-demand page materialisation. */
    std::vector<SerializedGroupV4> retainedGroups;
    /**
     * Per-PageID materialised payload. A null entry means "declared but not yet
     * produced"; pageCount is always plan.pages.size(), so a page is PENDING
     * rather than out of range until it is produced.
     */
    std::vector<std::shared_ptr<const DecodedGeometryPageV1>> pages;
    CookEvidenceV4 evidence;
    Hash256 recipeHash{};
    Hash256 contentManifestHash{};
    std::vector<std::uint8_t> assetRecords;
    std::vector<std::uint8_t> rootNodeIds;
    std::vector<std::uint8_t> hierarchyNodes;
    std::vector<std::uint8_t> groupDirectory;
    std::vector<std::uint8_t> pageRecords;
    std::vector<std::uint8_t> bootstrapPageIds;
    std::vector<std::uint8_t> vertexFormats;
    /**
     * GI P2-1c: exact leaf cut of every Product asset (asset order), kept until the mesh SDF
     * stage consumes it, plus the optional MASK coverage of each asset.
     */
    std::vector<MeshSdfTriangleSoupV1> sdfSoups;
    std::vector<std::optional<CoverageImageV5>> sdfCoverages;
    /** Set once the stage starts consuming the leaf cuts: it never runs twice, even after a failure. */
    bool sdfConsumed = false;
    bool sdfBuilt = false;
    /** Incremental stage state (sdf_begin / sdf_step): one asset per step unit. */
    std::vector<double> sdfScales;
    std::uint32_t sdfThreads = 1u;
    std::size_t sdfNext = 0u;
    std::vector<MeshSdfAssetV1> sdfAssets;
    std::uint64_t sdfMaskResolved = 0u, sdfMaskOutput = 0u, sdfMaskUnresolved = 0u;
    std::uint64_t sdfMaskExcluded = 0u, sdfBlendExcluded = 0u;
    double sdfWallMilliseconds = 0.0;
    std::vector<std::uint8_t> sdfSection;
    std::vector<std::vector<std::uint8_t>> sdfPages;
    std::vector<std::uint8_t> sdfEvidence;

    std::uint32_t pageCount() const {
        return std::uint32_t(plan.pages.size());
    }
};

/** ABI 14 recipe word 76: kAutoPositionStepWeb picks the step per domain like the native canonical path. */
constexpr std::int32_t kAutoPositionStepWeb = std::numeric_limits<std::int32_t>::min();

struct CookBuilder {
    GeometryCookRecipeV4 recipe;
    std::uint64_t maxDecodedProductBytes = 0u;
    std::vector<CookedAssetV5> cooked;
    CookEvidenceV4 evidence;
    std::int32_t positionStepLog2 = kAutoPositionStepWeb;
    /** Decision (28) option 1: SDF leaf cut from the unquantized V4 cook of the same domain. */
    std::vector<MeshSdfTriangleSoupV1> sdfSoups;
};

void AddU32(Sha256Builder& hash, std::uint32_t value) {
    const std::uint8_t bytes[4] = {
        std::uint8_t(value), std::uint8_t(value >> 8u),
        std::uint8_t(value >> 16u), std::uint8_t(value >> 24u)};
    hash.Add(bytes, sizeof(bytes));
}

void AddU64(Sha256Builder& hash, std::uint64_t value) {
    const std::uint8_t bytes[8] = {
        std::uint8_t(value), std::uint8_t(value >> 8u),
        std::uint8_t(value >> 16u), std::uint8_t(value >> 24u),
        std::uint8_t(value >> 32u), std::uint8_t(value >> 40u),
        std::uint8_t(value >> 48u), std::uint8_t(value >> 56u)};
    hash.Add(bytes, sizeof(bytes));
}

void AddManifestPart(
    Sha256Builder& manifest, std::uint32_t tag,
    const std::vector<std::uint8_t>& bytes) {
    const Hash256 digest = Sha256(bytes);
    AddU32(manifest, tag);
    AddU64(manifest, bytes.size());
    manifest.Add(digest.data(), digest.size());
}

std::uint16_t ReadU16(const std::uint8_t* bytes, std::size_t at) {
    return std::uint16_t(bytes[at]) | (std::uint16_t(bytes[at + 1u]) << 8u);
}

std::uint32_t ReadU32(const std::uint8_t* bytes, std::size_t at) {
    std::uint32_t value = 0u;
    for (std::uint32_t i = 0u; i < 4u; ++i) {
        value |= std::uint32_t(bytes[at + i]) << (i * 8u);
    }
    return value;
}

float ReadF32(const std::uint8_t* bytes, std::size_t at) {
    const std::uint32_t bits = ReadU32(bytes, at);
    float value = 0.0f;
    std::memcpy(&value, &bits, sizeof(value));
    return value;
}

void WriteU32(std::uint8_t* bytes, std::size_t at, std::uint32_t value) {
    for (std::uint32_t i = 0u; i < 4u; ++i) {
        bytes[at + i] = std::uint8_t(value >> (i * 8u));
    }
}

std::size_t AlignUp(std::size_t value, std::size_t alignment) {
    if (value > std::numeric_limits<std::size_t>::max() - (alignment - 1u)) {
        throw std::runtime_error("canonical input size overflows address space");
    }
    return (value + alignment - 1u) & ~(alignment - 1u);
}

/** Bounded per-cook concurrency. Threads only exist in the pthread build. */
std::uint32_t CookConcurrency(std::size_t domainCount) {
#if defined(__EMSCRIPTEN_PTHREADS__)
    const std::uint32_t hardware = std::max(1u, std::thread::hardware_concurrency());
    return std::max(1u, std::min<std::uint32_t>(std::min(hardware, kMaxCookThreads), std::max<std::size_t>(1u, domainCount)));
#else
    (void)domainCount;
    return 1u;
#endif
}

std::size_t CheckedTableBytes(
    std::uint32_t count, std::uint32_t stride, const char* name) {
    const std::uint64_t bytes = std::uint64_t(count) * stride;
    if (bytes > std::numeric_limits<std::size_t>::max()) {
        throw std::runtime_error(std::string(name) + " table exceeds address space");
    }
    return std::size_t(bytes);
}

void RequireZero(
    const std::uint8_t* bytes, std::size_t begin, std::size_t end,
    const char* name) {
    if (std::find_if(bytes + begin, bytes + end, [](std::uint8_t value) {
            return value != 0u;
        }) != bytes + end) {
        throw std::runtime_error(std::string(name) + " reserved/padding bytes must be zero");
    }
}

GeometryCookRecipeV4 DecodeRecipe(
    const std::uint8_t* bytes, std::size_t byteLength, std::int32_t* positionStepLog2 = nullptr) {
    if (!bytes || byteLength != kRecipeBytes ||
        !std::equal(kRecipeMagic.begin(), kRecipeMagic.end(), bytes)) {
        throw std::runtime_error("invalid Web geometry recipe header");
    }
    if (ReadU32(bytes, 8u) != kAbiVersion || ReadU32(bytes, 12u) != kRecipeBytes) {
        throw std::runtime_error("unsupported Web geometry recipe ABI");
    }
    GeometryCookRecipeV4 recipe;
    recipe.meshletMaxVertices = ReadU32(bytes, 16u);
    recipe.meshletMinTriangles = ReadU32(bytes, 20u);
    recipe.meshletMaxTriangles = ReadU32(bytes, 24u);
    recipe.groupTargetMeshlets = ReadU32(bytes, 28u);
    recipe.clusterSplitFactor = ReadF32(bytes, 36u);
    recipe.simplifyTargetRatio = ReadF32(bytes, 40u);
    recipe.simplifyFailureRatio = ReadF32(bytes, 44u);
    const std::uint32_t flags = ReadU32(bytes, 52u);
    if (ReadU32(bytes, 32u) || ReadU32(bytes, 48u) || ReadU32(bytes, 56u) || ReadU32(bytes, 60u) || ReadU32(bytes, 64u))
        throw std::runtime_error("retired Web geometry recipe words must be zero");
    if ((flags & ~1u) != 0u) throw std::runtime_error("Web geometry recipe flags are invalid");
    recipe.simplifyPermissive = (flags & 1u) != 0u;
    recipe.hierarchyFanout = ReadU32(bytes, 68u);
    recipe.pageShift = ReadU32(bytes, 72u);
    // ABI 14: word 76 is the V5 position step (i32). 0 = automatic (native canonical rule), else [-40, -1].
    {
        const std::int32_t step = std::int32_t(ReadU32(bytes, 76u));
        if (step != 0 && (step < -40 || step > -1)) throw std::runtime_error("recipe positionStepLog2 must be 0 (auto) or in [-40, -1]");
        if (positionStepLog2) *positionStepLog2 = step == 0 ? kAutoPositionStepWeb : step;
    }
    recipe.bootstrapGeometryBudgetBytes =
        std::uint64_t(ReadU32(bytes, 80u)) |
        (std::uint64_t(ReadU32(bytes, 84u)) << 32u);
    recipe.deterministicSeed = ReadU32(bytes, 88u);
    if (ReadU32(bytes, 92u) != 0u) {
        throw std::runtime_error("Web geometry recipe reserved bytes must be zero");
    }
    ValidateRecipe(recipe);
    return recipe;
}

CanonicalGeometryAsset DecodeCanonicalInput(
    const std::uint8_t* bytes, std::size_t byteLength) {
    if (!bytes || byteLength < kCanonicalHeaderBytes ||
        !std::equal(kCanonicalMagic.begin(), kCanonicalMagic.end(), bytes)) {
        throw std::runtime_error("invalid canonical geometry header");
    }
    const std::uint32_t version = ReadU32(bytes, 8u);
    const std::uint32_t headerBytes = ReadU32(bytes, 12u);
    const std::uint32_t declaredBytes = ReadU32(bytes, 16u);
    const std::uint32_t domainCount = ReadU32(bytes, 20u);
    const std::uint32_t vertexCount = ReadU32(bytes, 24u);
    const std::uint32_t indexCount = ReadU32(bytes, 28u);
    const std::uint32_t domainOffset = ReadU32(bytes, 32u);
    const std::uint32_t vertexOffset = ReadU32(bytes, 36u);
    const std::uint32_t indexOffset = ReadU32(bytes, 40u);
    if (version != kAbiVersion || headerBytes != kCanonicalHeaderBytes ||
        declaredBytes != byteLength || domainCount == 0u || vertexCount < 3u ||
        indexCount == 0u || indexCount % 3u != 0u ||
        ReadU32(bytes, 44u) != kCanonicalVertexBytes ||
        ReadU32(bytes, 48u) != kCanonicalDomainBytes) {
        throw std::runtime_error("canonical geometry header fields are invalid");
    }
    RequireZero(bytes, 56u, kCanonicalHeaderBytes, "canonical header");
    const std::size_t domainsBytes =
        CheckedTableBytes(domainCount, kCanonicalDomainBytes, "domain");
    const std::size_t verticesBytes =
        CheckedTableBytes(vertexCount, kCanonicalVertexBytes, "vertex");
    const std::size_t indicesBytes = CheckedTableBytes(indexCount, 4u, "index");
    const std::size_t expectedDomainOffset = kCanonicalHeaderBytes;
    const std::size_t expectedVertexOffset = AlignUp(expectedDomainOffset + domainsBytes, 16u);
    const std::size_t expectedIndexOffset = AlignUp(expectedVertexOffset + verticesBytes, 16u);
    const std::size_t contactOffset = AlignUp(expectedIndexOffset + indicesBytes, 16u);
    const std::size_t expectedTotalBytes = AlignUp(contactOffset + vertexCount, 16u);
    if (domainOffset != expectedDomainOffset || vertexOffset != expectedVertexOffset ||
        indexOffset != expectedIndexOffset || ReadU32(bytes, 52u) != contactOffset || byteLength != expectedTotalBytes) {
        throw std::runtime_error("canonical geometry sections are not in canonical order");
    }
    RequireZero(bytes, expectedDomainOffset + domainsBytes, expectedVertexOffset, "domain");
    RequireZero(bytes, expectedVertexOffset + verticesBytes, expectedIndexOffset, "vertex");
    RequireZero(bytes, expectedIndexOffset + indicesBytes, contactOffset, "index");
    RequireZero(bytes, contactOffset + vertexCount, expectedTotalBytes, "contact");

    CanonicalGeometryAsset asset;
    asset.sourceName = "web-canonical-v1";
    asset.domains.reserve(domainCount);
    std::uint32_t expectedVertexBegin = 0u;
    std::uint32_t expectedIndexBegin = 0u;
    for (std::uint32_t domainIndex = 0u; domainIndex < domainCount; ++domainIndex) {
        const std::size_t at = domainOffset + std::size_t(domainIndex) * kCanonicalDomainBytes;
        MaterialDomain domain;
        domain.materialId = std::uint32_t(domainIndex);
        domain.emissionMask = std::uint16_t(ReadU32(bytes, at));
        if ((ReadU32(bytes, at) & ~63u) || (domain.emissionMask & 3u) != 3u) throw std::runtime_error("Invalid material usage emission mask");
        domain.meshletFlags = ReadU32(bytes, at + 4u);
        domain.attributeMask = ReadU16(bytes, at + 8u);
        const auto normalUv = ReadU32(bytes, at + 28u);
        if (normalUv != 0xffffffffu && normalUv > 1u) throw std::runtime_error("invalid normal UV set");
        domain.normalUvSet = normalUv == 0xffffffffu ? -1 : std::int32_t(normalUv);
        for (unsigned axis=0;axis<4;++axis) domain.uvWeights[axis] = ReadF32(bytes, at + 32u + axis*4u);
        const std::uint16_t flags = ReadU16(bytes, at + 10u);
        const std::uint32_t vertexBegin = ReadU32(bytes, at + 12u);
        const std::uint32_t domainVertexCount = ReadU32(bytes, at + 16u);
        const std::uint32_t indexBegin = ReadU32(bytes, at + 20u);
        const std::uint32_t domainIndexCount = ReadU32(bytes, at + 24u);
        if ((flags & ~(kDomainGenerateNormals | 2u)) != 0u ||
            vertexBegin != expectedVertexBegin || indexBegin != expectedIndexBegin ||
            domainVertexCount < 3u || domainIndexCount == 0u || domainIndexCount % 3u != 0u ||
            std::uint64_t(vertexBegin) + domainVertexCount > vertexCount ||
            std::uint64_t(indexBegin) + domainIndexCount > indexCount) {
            throw std::runtime_error("canonical geometry domain range is invalid");
        }
        const bool generateNormals = (flags & kDomainGenerateNormals) != 0u;
        domain.preserveOpenBoundary = (flags & 2u) != 0u;
        domain.boundaryLocks.resize(domainVertexCount);
        for (std::size_t i = 0u; i < domainVertexCount; ++i) {
            const auto lock = bytes[contactOffset + vertexBegin + i];
            if (lock > 1u) throw std::runtime_error("Invalid canonical contact lock");
            domain.boundaryLocks[i] = lock;
        }
        if (generateNormals == ((domain.attributeMask & kAttributeNormal) != 0u) ||
            (domain.attributeMask & kAttributePosition) == 0u) {
            throw std::runtime_error("canonical geometry normal declaration is invalid");
        }
        domain.vertices.resize(domainVertexCount);
        for (std::uint32_t vertex = 0u; vertex < domainVertexCount; ++vertex) {
            const std::size_t source = vertexOffset +
                std::size_t(vertexBegin + vertex) * kCanonicalVertexBytes;
            CanonicalVertex& target = domain.vertices[vertex];
            std::size_t cursor = source;
            for (float& value : target.position) { value = ReadF32(bytes, cursor); cursor += 4u; }
            for (float& value : target.normal) { value = ReadF32(bytes, cursor); cursor += 4u; }
            for (float& value : target.tangent) { value = ReadF32(bytes, cursor); cursor += 4u; }
            for (float& value : target.uv0) { value = ReadF32(bytes, cursor); cursor += 4u; }
            for (float& value : target.uv1) { value = ReadF32(bytes, cursor); cursor += 4u; }
            for (float& value : target.color) { value = ReadF32(bytes, cursor); cursor += 4u; }
        }
        domain.indices.resize(domainIndexCount);
        for (std::uint32_t index = 0u; index < domainIndexCount; ++index) {
            domain.indices[index] = ReadU32(
                bytes, indexOffset + std::size_t(indexBegin + index) * 4u);
        }
        if (generateNormals) GenerateCanonicalNormalsV4(domain);
        asset.domains.push_back(std::move(domain));
        expectedVertexBegin += domainVertexCount;
        expectedIndexBegin += domainIndexCount;
    }
    if (expectedVertexBegin != vertexCount || expectedIndexBegin != indexCount) {
        throw std::runtime_error("canonical geometry contains unowned vertices or indices");
    }
    FinalizeCanonicalGeometryAssetV4(asset);
    return asset;
}

template <typename T>
std::vector<std::uint8_t> EncodeRecords(const std::vector<T>& records) {
    std::vector<std::uint8_t> output(records.size() * sizeof(T));
    for (std::size_t index = 0u; index < records.size(); ++index) {
        EncodeRecordV4(output.data() + index * sizeof(T), records[index]);
    }
    return output;
}

void AppendCanonicalWindow(
    CookBuilder& builder,
    const std::uint8_t* canonicalInput,
    std::size_t canonicalInputBytes) {
    CanonicalGeometryAsset asset = DecodeCanonicalInput(canonicalInput, canonicalInputBytes);
    const std::size_t domainCount = asset.domains.size();
    if (domainCount > std::numeric_limits<std::uint32_t>::max() - builder.cooked.size()) {
        throw std::runtime_error("canonical window asset count exceeds u32");
    }
    std::vector<CanonicalGeometryAsset> singles(domainCount);
    for (std::size_t domainIndex = 0u; domainIndex < domainCount; ++domainIndex) {
        singles[domainIndex].sourceName = asset.sourceName + "#" +
            std::to_string(builder.cooked.size() + domainIndex);
        // Each Product asset below has one material domain. Concrete Model
        // slots are mapped by sceneAssetIndices, never by canonical-window
        // ordinal; window boundaries must not change payload or Product IDs.
        asset.domains[domainIndex].materialId = 0u;
        singles[domainIndex].domains.push_back(std::move(asset.domains[domainIndex]));
        FinalizeCanonicalGeometryAssetV4(singles[domainIndex]);
    }
    std::vector<CookedAssetV5> cooked(domainCount);
    std::vector<MeshSdfTriangleSoupV1> soups(domainCount);
    std::vector<CookEvidenceV4> domainEvidence(domainCount);
    // ABI 14: every domain cooks as V5 (the runtime Product is V5-only). The step is the recipe's
    // explicit one, or the native canonical rule (identity instance, scale 1) per domain. The mesh
    // SDF leaf cut comes from the unquantized V4 cook of the same domain (decision (28) option 1),
    // exactly like eengine_web_geometry_cook_v5_pack and the native canonical V7 path.
    const auto cookOne = [&](std::size_t index) {
        const CanonicalGeometryAsset& single = singles[index];
        GeometryCookRecipeV4 v5 = builder.recipe;
        v5.positionQuantization = kPositionQuantizedV5;
        if (builder.positionStepLog2 != kAutoPositionStepWeb) {
            v5.positionStepLog2 = builder.positionStepLog2;
        } else {
            double extent = 0.0;
            for (int k = 0; k < 3; ++k) extent = std::max({extent, std::abs(double(single.boundsMin[k])), std::abs(double(single.boundsMax[k]))});
            v5.positionStepLog2 = ChoosePositionStepLog2V5(1.25e-4, extent * 1.01 + 1e-3);
        }
        cooked[index] = CookGeometryAssetV5(single, v5, domainEvidence[index]);
        CookEvidenceV4 sdfEvidence;
        soups[index] = ExtractMeshSdfLeafTrianglesV1(CookGeometryAssetV4(single, builder.recipe, sdfEvidence));
    };
    const std::uint32_t concurrency = CookConcurrency(domainCount);
    if (concurrency <= 1u) {
        for (std::size_t index = 0u; index < domainCount; ++index) cookOne(index);
    } else {
        for (std::size_t begin = 0u; begin < domainCount; begin += concurrency) {
            const std::size_t end = std::min(domainCount, begin + std::size_t(concurrency));
            std::vector<std::future<void>> tasks;
            tasks.reserve(end - begin);
            for (std::size_t index = begin; index < end; ++index) {
                tasks.push_back(std::async(std::launch::async, [&, index]() { cookOne(index); }));
            }
            for (auto& task : tasks) task.get();
        }
    }
    for (const CookEvidenceV4& item : domainEvidence) AddEvidence(builder.evidence, item);
    for (CookedAssetV5& item : cooked) builder.cooked.push_back(std::move(item));
    for (MeshSdfTriangleSoupV1& soup : soups) builder.sdfSoups.push_back(std::move(soup));
}

Hash256 ProductRecipeHashV5(const GeometryCookRecipeV4& recipe) {
    GeometryCookRecipeV4 productRecipe = recipe;
    productRecipe.positionQuantization = kPositionQuantizedV5;
    productRecipe.positionStepLog2 = 0;
    return Sha256(CanonicalRecipeJson(productRecipe));
}

std::unique_ptr<CookResult> FinishBuilder(CookBuilder&& builder) {
    if (builder.cooked.empty()) throw std::runtime_error("canonical window builder contains no assets");
    auto result = std::make_unique<CookResult>();
    result->evidence = builder.evidence;
    result->sdfSoups = std::move(builder.sdfSoups);
    result->sdfCoverages.resize(builder.cooked.size());
    result->recipeHash = ProductRecipeHashV5(builder.recipe);
    result->plan = PlanDecodedGeometryProductV5(std::move(builder.cooked), result->recipeHash, result->retainedGroups);
    if (result->plan.assets.size() != result->sdfSoups.size()) {
        throw std::runtime_error("Product asset count differs from the cooked assets");
    }
    result->pages.assign(result->plan.pages.size(), nullptr);
    const std::uint64_t decodedBytes = std::uint64_t(result->plan.pages.size()) * kGeometryPageBytesV4;
    std::uint64_t bootstrapPayloadBytes = 0u;
    for (const GeometryGroupDirectoryV4& group : result->plan.groups) if ((group.flags & kGroupBootstrap) != 0u) bootstrapPayloadBytes += group.payloadBytes;
    if (decodedBytes > builder.maxDecodedProductBytes || bootstrapPayloadBytes > builder.recipe.bootstrapGeometryBudgetBytes) {
        throw std::runtime_error("decoded Geometry Product exceeds admitted budget");
    }
    result->assetRecords = EncodeRecords(result->plan.assets);
    result->rootNodeIds = EncodeRecords(result->plan.roots);
    result->hierarchyNodes = EncodeRecords(result->plan.hierarchy);
    result->groupDirectory = EncodeRecords(result->plan.groups);
    result->bootstrapPageIds = EncodeRecords(result->plan.bootstrapPages);
    result->vertexFormats.assign(result->plan.formats.size() * sizeof(VertexFormatRecordV5), 0u);
    for (std::size_t i = 0u; i < result->plan.formats.size(); ++i)
        EncodeRecordV5(result->vertexFormats.data() + i * sizeof(VertexFormatRecordV5), result->plan.formats[i]);
    result->pageRecords.resize(result->plan.pages.size() * 32u, 0u);
    for (std::size_t pageIndex = 0u; pageIndex < result->plan.pages.size(); ++pageIndex) {
        const DecodedGeometryPagePlanV1& page = result->plan.pages[pageIndex];
        std::uint8_t* record = result->pageRecords.data() + pageIndex * 32u;
        std::copy(page.decodedHash128.begin(), page.decodedHash128.end(), record);
        WriteU32(record, 16u, page.firstGroup);
        WriteU32(record, 20u, page.groupCount);
        WriteU32(record, 24u, page.usedBytes);
        WriteU32(record, 28u, page.bootstrap ? kGroupBootstrap : 0u);
    }
    return result;
}

/** Descriptor stage: freeze the ID graph without materialising any page payload. */
std::unique_ptr<CookResult> Cook(
    const std::uint8_t* canonicalInput, std::size_t canonicalInputBytes,
    const std::uint8_t* recipeInput, std::size_t recipeInputBytes,
    std::uint64_t maxDecodedProductBytes) {
    if (maxDecodedProductBytes < kGeometryPageBytesV4) {
        throw std::runtime_error("decoded Product budget cannot hold one page");
    }
    CookBuilder builder;
    builder.recipe = DecodeRecipe(recipeInput, recipeInputBytes, &builder.positionStepLog2);
    builder.maxDecodedProductBytes = maxDecodedProductBytes;
    AppendCanonicalWindow(builder, canonicalInput, canonicalInputBytes);
    return FinishBuilder(std::move(builder));
}

/**
 * Payload stage for one PageID.
 *
 * The content manifest covers whole-page digests, so it can only be final once
 * every declared page exists. Sealing materialises all still-pending pages and
 * then computes the manifest; this is the same value the monolithic path
 * reports, because page layout and identity are decided by the plan.
 */
void SealContentManifest(CookResult& result) {
    std::vector<Hash256> pageDigests(result.plan.pages.size());
    for (std::uint32_t pageId = 0u; pageId < result.plan.pages.size(); ++pageId) {
        result.pages[pageId] = std::make_shared<const DecodedGeometryPageV1>(
            MaterializeDecodedGeometryPageV5(result.plan, result.retainedGroups, pageId));
        pageDigests[pageId] = Sha256(result.pages[pageId]->bytes);
    }
    Sha256Builder contentManifest;
    contentManifest.Add("EENGINE-WEB-GEOMETRY-CONTENT-MANIFEST-V1");
    AddManifestPart(contentManifest, 1u, result.assetRecords);
    AddManifestPart(contentManifest, 2u, result.rootNodeIds);
    AddManifestPart(contentManifest, 3u, result.hierarchyNodes);
    AddManifestPart(contentManifest, 4u, result.groupDirectory);
    AddManifestPart(contentManifest, 5u, result.pageRecords);
    AddManifestPart(contentManifest, 6u, result.bootstrapPageIds);
    AddManifestPart(contentManifest, 7u, result.vertexFormats);
    AddManifestPart(contentManifest, 11u, result.plan.queryIndex);
    AddManifestPart(contentManifest, 13u, result.plan.controlIndex);
    for (const auto& page:result.plan.queryPages) AddManifestPart(contentManifest,12u,page);
    AddU32(contentManifest, 8u);
    AddU64(contentManifest, result.plan.pages.size());
    for (std::size_t pageIndex = 0u; pageIndex < pageDigests.size(); ++pageIndex) {
        AddU32(contentManifest, std::uint32_t(pageIndex));
        contentManifest.Add(pageDigests[pageIndex].data(), pageDigests[pageIndex].size());
    }
    result.contentManifestHash = contentManifest.Finish();
}

/** Ensures one declared page exists. Returns false for an out-of-range PageID. */
bool EnsurePageMaterialized(CookResult& result, std::uint32_t pageId) {
    if (pageId >= result.plan.pages.size()) return false;
    if (!result.pages[pageId]) {
        result.pages[pageId] = std::make_shared<const DecodedGeometryPageV1>(
            MaterializeDecodedGeometryPageV5(result.plan, result.retainedGroups, pageId));
    }
    return true;
}

const std::vector<std::uint8_t>* Section(
    const CookResult& result, std::uint32_t section, std::uint32_t index) {
    if (section == EENGINE_WEB_COOK_SECTION_QUERY_PAGE) return index < result.plan.queryPages.size() ? &result.plan.queryPages[index] : nullptr;
    if (section == EENGINE_WEB_COOK_SECTION_MESH_SDF_PAGE) {
        if (!result.sdfBuilt) throw std::runtime_error("mesh SDF stage has not run");
        return index < result.sdfPages.size() ? &result.sdfPages[index] : nullptr;
    }
    if (section == EENGINE_WEB_COOK_SECTION_MESH_SDF || section == EENGINE_WEB_COOK_SECTION_MESH_SDF_EVIDENCE) {
        if (!result.sdfBuilt) throw std::runtime_error("mesh SDF stage has not run");
        if (index != 0u) return nullptr;
        return section == EENGINE_WEB_COOK_SECTION_MESH_SDF ? &result.sdfSection : &result.sdfEvidence;
    }
    if (index != 0u && section != EENGINE_WEB_COOK_SECTION_PAGE_BYTES) return nullptr;
    switch (section) {
        case EENGINE_WEB_COOK_SECTION_ASSET_RECORDS: return &result.assetRecords;
        case EENGINE_WEB_COOK_SECTION_ROOT_NODE_IDS: return &result.rootNodeIds;
        case EENGINE_WEB_COOK_SECTION_HIERARCHY_NODES: return &result.hierarchyNodes;
        case EENGINE_WEB_COOK_SECTION_GROUP_DIRECTORY: return &result.groupDirectory;
        case EENGINE_WEB_COOK_SECTION_PAGE_RECORDS: return &result.pageRecords;
        case EENGINE_WEB_COOK_SECTION_BOOTSTRAP_PAGE_IDS: return &result.bootstrapPageIds;
        case EENGINE_WEB_COOK_SECTION_VERTEX_FORMATS: return &result.vertexFormats;
        case EENGINE_WEB_COOK_SECTION_QUERY: return &result.plan.queryIndex;
        case EENGINE_WEB_COOK_SECTION_CONTROL: return &result.plan.controlIndex;
        default: return nullptr;
    }
}

/**
 * Mesh SDF of every Product asset, exactly as the offline pack writer builds it
 * (OegPackWriter.cpp BuildMeshSdfSection): MASK cut by coverage, then BuildMeshSdfAssetV1.
 * Pages stay decoded; each page record is a raw asset block (codec 0) whose offset is its
 * position in the concatenation of all SDF pages, so the TS section reader authenticates
 * every page by SHA-256 exactly as for a pack.
 */
void BeginSdf(CookResult& result, const double* maxInstanceScales, std::size_t assetCount, std::uint32_t threads) {
    if (result.sdfConsumed) throw std::runtime_error("mesh SDF stage already ran for this handle");
    if (maxInstanceScales == nullptr || assetCount != result.sdfSoups.size()) {
        throw std::runtime_error("mesh SDF needs one instance scale per Product asset");
    }
    // Validate every input before the leaf cuts are consumed, so a rejected call can be retried.
    for (std::size_t index = 0u; index < assetCount; ++index) (void)MeshSdfAssetBrixelSizeV1(maxInstanceScales[index]);
    result.sdfConsumed = true;
    result.sdfScales.assign(maxInstanceScales, maxInstanceScales + assetCount);
    result.sdfThreads = std::max(1u, std::min(threads, kMaxCookThreads));
    result.sdfAssets.resize(assetCount);
    result.sdfNext = 0u;
}

/** Serializes the finished assets into the section and releases the stage state. */
void FinishSdf(CookResult& result) {
    const std::size_t assetCount = result.sdfAssets.size();
    const std::uint32_t workers = result.sdfThreads;
    MeshSdfSectionV1 section = SerializeMeshSdfSectionV1(result.sdfAssets);
    std::uint64_t offset = 0u;
    for (std::size_t page = 0u; page < section.pages.size(); ++page) {
        const std::vector<std::uint8_t>& bytes = section.pages[page];
        std::uint8_t* record = section.section.data() + section.layout.pageDirectoryOffset + page * kAssetBlockRecordBytes;
        const Hash256 digest = Sha256(bytes);
        const std::uint32_t words[8] = {std::uint32_t(offset), std::uint32_t(offset >> 32u), std::uint32_t(bytes.size()),
                                        std::uint32_t(bytes.size()), 0u, Crc32(bytes.data(), bytes.size()),
                                        kAssetBlockKindMeshSdf, std::uint32_t(page)};
        std::memcpy(record, digest.data(), digest.size());
        for (std::uint32_t word = 0u; word < 8u; ++word) EncodeRecordV4(record + 32u + word * 4u, words[word]);
        offset += bytes.size();
    }
    ValidateMeshSdfSectionV1(section.section.data(), section.section.size(), std::uint32_t(assetCount));
    const double wallMilliseconds = result.sdfWallMilliseconds;
    char evidence[512];
    const int written = std::snprintf(
        evidence, sizeof evidence,
        "{\"assets\":%zu,\"bricks\":%u,\"pages\":%zu,\"decodedBytes\":%llu,\"threads\":%u,"
        "\"maskTrianglesResolved\":%llu,\"maskOutputTriangles\":%llu,\"maskTrianglesUnresolved\":%llu,"
        "\"maskTrianglesExcluded\":%llu,\"blendTrianglesExcluded\":%llu,\"wallMilliseconds\":%.3f}",
        assetCount, section.brickCount, section.pages.size(),
        static_cast<unsigned long long>(std::uint64_t(section.brickCount) * kMeshSdfBrickBytesV1), workers,
        static_cast<unsigned long long>(result.sdfMaskResolved), static_cast<unsigned long long>(result.sdfMaskOutput),
        static_cast<unsigned long long>(result.sdfMaskUnresolved), static_cast<unsigned long long>(result.sdfMaskExcluded),
        static_cast<unsigned long long>(result.sdfBlendExcluded), wallMilliseconds);
    if (written <= 0 || std::size_t(written) >= sizeof evidence) throw std::runtime_error("mesh SDF evidence overflow");
    result.sdfEvidence.assign(evidence, evidence + written);
    result.sdfSection = std::move(section.section);
    result.sdfPages = std::move(section.pages);
    std::vector<MeshSdfTriangleSoupV1>().swap(result.sdfSoups);
    std::vector<std::optional<CoverageImageV5>>().swap(result.sdfCoverages);
    std::vector<MeshSdfAssetV1>().swap(result.sdfAssets);
    std::vector<double>().swap(result.sdfScales);
    result.sdfBuilt = true;
}

/**
 * Builds the SDF of at most `maxAssets` further assets (asset order) and returns how many
 * remain; the section is serialized when the last one is done. Lets a Worker interleave the
 * stage with page requests instead of blocking for the whole Product.
 */
std::size_t StepSdf(CookResult& result, std::size_t maxAssets) {
    if (!result.sdfConsumed) throw std::runtime_error("mesh SDF stage has not begun");
    if (result.sdfBuilt) return 0u;
    if (maxAssets == 0u) throw std::runtime_error("mesh SDF step must build at least one asset");
    const auto started = std::chrono::steady_clock::now();
    const std::size_t end = std::min(result.sdfAssets.size(), result.sdfNext + maxAssets);
    for (std::size_t index = result.sdfNext; index < end; ++index) {
        // Taking the soup by value releases its leaf cut once the asset is built.
        MeshSdfTriangleSoupV1 soup = std::exchange(result.sdfSoups[index], MeshSdfTriangleSoupV1{});
        if (result.sdfCoverages[index].has_value()) {
            MeshSdfMaskReportV1 mask;
            ResolveMeshSdfMaskV1(soup, *result.sdfCoverages[index], result.sdfScales[index], result.sdfThreads, mask);
            result.sdfMaskResolved += mask.sourceTriangles;
            result.sdfMaskOutput += mask.outputTriangles;
            result.sdfMaskUnresolved += mask.unresolvedTriangles;
            result.sdfCoverages[index].reset();
        }
        result.sdfAssets[index] =
            BuildMeshSdfAssetV1(soup, MeshSdfAssetBrixelSizeV1(result.sdfScales[index]), result.sdfThreads);
        result.sdfMaskExcluded += soup.maskTrianglesExcluded;
        result.sdfBlendExcluded += soup.blendTrianglesExcluded;
    }
    result.sdfNext = end;
    result.sdfWallMilliseconds +=
        std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
    const std::size_t remaining = result.sdfAssets.size() - result.sdfNext;
    if (remaining == 0u) FinishSdf(result);
    return remaining;
}

void BuildSdf(CookResult& result, const double* maxInstanceScales, std::size_t assetCount, std::uint32_t threads) {
    BeginSdf(result, maxInstanceScales, assetCount, threads);
    StepSdf(result, std::max<std::size_t>(1u, assetCount));
}

CookResult* Result(std::uintptr_t handle) {
    if (handle == 0u) throw std::runtime_error("Web geometry cook handle is null");
    return reinterpret_cast<CookResult*>(handle);
}

void SetError(const std::exception& error) {
    gLastError = error.what();
}

}  // namespace

std::uint32_t eengine_web_geometry_cook_abi_version() {
    return kAbiVersion;
}

std::uintptr_t eengine_web_geometry_cook(
    const std::uint8_t* canonicalInput, std::size_t canonicalInputBytes,
    const std::uint8_t* recipeInput, std::size_t recipeInputBytes,
    std::uint64_t maxDecodedProductBytes) {
    try {
        gLastError.clear();
        // The monolithic entry point stays a complete, self-contained cook: it
        // plans the Product and then materialises every page, so it reports the
        // same recipe hash, content manifest and page bytes it always did.
        std::unique_ptr<CookResult> result = Cook(
            canonicalInput, canonicalInputBytes, recipeInput, recipeInputBytes,
            maxDecodedProductBytes);
        SealContentManifest(*result);
        return reinterpret_cast<std::uintptr_t>(result.release());
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

std::uintptr_t eengine_web_geometry_cook_plan(
    const std::uint8_t* canonicalInput, std::size_t canonicalInputBytes,
    const std::uint8_t* recipeInput, std::size_t recipeInputBytes,
    std::uint64_t maxDecodedProductBytes) {
    try {
        gLastError.clear();
        // Descriptor stage: freeze the ID graph and leave every page PENDING.
        // No payload buffer is materialised here, which is the whole point of
        // the two-phase ABI (ADR-0017).
        return reinterpret_cast<std::uintptr_t>(Cook(
            canonicalInput, canonicalInputBytes, recipeInput, recipeInputBytes,
            maxDecodedProductBytes).release());
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

/**
 * Drops the producer-side copies once a page artifact owns the immutable bytes.
 * Descriptor tables retain page/group ranges and identities, so a released page
 * is still a valid declared PageID; its next producer-side request reports
 * PENDING and the TypeScript spill source serves the external copy instead.
 */
bool ReleasePagePayload(CookResult& result, std::uint32_t pageId) {
    if (pageId >= result.plan.pages.size() || !result.pages[pageId]) return false;
    const DecodedGeometryPagePlanV1& page = result.plan.pages[pageId];
    if (page.groupCount == 0u || std::uint64_t(page.firstGroup) + page.groupCount > result.retainedGroups.size()) return false;
    result.pages[pageId].reset();
    for (std::uint32_t groupId = page.firstGroup; groupId < page.firstGroup + page.groupCount; ++groupId) {
        std::vector<std::uint8_t>& bytes = result.retainedGroups[groupId].bytes;
        std::vector<std::uint8_t>().swap(bytes);
    }
    return true;
}

std::uintptr_t eengine_web_geometry_cook_builder_begin(
    const std::uint8_t* recipeInput, std::size_t recipeInputBytes,
    std::uint64_t maxDecodedProductBytes) {
    try {
        gLastError.clear();
        if (maxDecodedProductBytes < kGeometryPageBytesV4) throw std::runtime_error("decoded Product budget cannot hold one page");
        auto builder = std::make_unique<CookBuilder>();
        builder->recipe = DecodeRecipe(recipeInput, recipeInputBytes, &builder->positionStepLog2);
        builder->maxDecodedProductBytes = maxDecodedProductBytes;
        return reinterpret_cast<std::uintptr_t>(builder.release());
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

std::uint32_t eengine_web_geometry_cook_builder_append(
    std::uintptr_t builder, const std::uint8_t* canonicalInput,
    std::size_t canonicalInputBytes) {
    try {
        gLastError.clear();
        if (builder == 0u) throw std::runtime_error("Web geometry cook builder is null");
        AppendCanonicalWindow(*reinterpret_cast<CookBuilder*>(builder), canonicalInput, canonicalInputBytes);
        return 1u;
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

std::uintptr_t eengine_web_geometry_cook_builder_finish(std::uintptr_t builder) {
    try {
        gLastError.clear();
        if (builder == 0u) throw std::runtime_error("Web geometry cook builder is null");
        std::unique_ptr<CookBuilder> owned(reinterpret_cast<CookBuilder*>(builder));
        return reinterpret_cast<std::uintptr_t>(FinishBuilder(std::move(*owned)).release());
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

void eengine_web_geometry_cook_builder_destroy(std::uintptr_t builder) {
    delete reinterpret_cast<CookBuilder*>(builder);
}

std::uint32_t eengine_web_geometry_cook_produce_page(
    std::uintptr_t handle, std::uint32_t pageId,
    std::uint8_t* output, std::size_t outputBytes) {
    try {
        gLastError.clear();
        CookResult& result = *Result(handle);
        if (pageId >= result.plan.pages.size()) {
            // Never extend the ID graph for an undeclared PageID.
            return EENGINE_WEB_COOK_PAGE_UNDECLARED;
        }
        if (!result.pages[pageId]) {
            if (!output || outputBytes != result.plan.pages[pageId].usedBytes) {
                // A pending page reports PENDING; the caller may retry with a
                // correctly sized destination.
                return EENGINE_WEB_COOK_PAGE_PENDING;
            }
            EnsurePageMaterialized(result, pageId);
        }
        if (!output || outputBytes != result.plan.pages[pageId].usedBytes) {
            throw std::runtime_error(
                "Web geometry cook page destination must be exactly one decoded page");
        }
        std::copy(
            result.pages[pageId]->bytes.begin(),
            result.pages[pageId]->bytes.end(), output);
        return EENGINE_WEB_COOK_PAGE_READY;
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

std::uint32_t eengine_web_geometry_cook_page_status(
    std::uintptr_t handle, std::uint32_t pageId) {
    try {
        gLastError.clear();
        const CookResult& result = *Result(handle);
        if (pageId >= result.plan.pages.size()) {
            return EENGINE_WEB_COOK_PAGE_UNDECLARED;
        }
        return result.pages[pageId]
            ? EENGINE_WEB_COOK_PAGE_READY
            : EENGINE_WEB_COOK_PAGE_PENDING;
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

std::uint32_t eengine_web_geometry_cook_release_page(
    std::uintptr_t handle, std::uint32_t pageId) {
    try {
        gLastError.clear();
        CookResult& result = *Result(handle);
        return ReleasePagePayload(result, pageId) ? 1u : 0u;
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

void eengine_web_geometry_cook_destroy(std::uintptr_t handle) {
    delete reinterpret_cast<CookResult*>(handle);
}

std::size_t eengine_web_geometry_cook_section_size(
    std::uintptr_t handle, std::uint32_t section, std::uint32_t index) {
    try {
        gLastError.clear();
        const CookResult& result = *Result(handle);
        if (section == EENGINE_WEB_COOK_SECTION_RECIPE_HASH) {
            if (index != 0u) throw std::runtime_error("recipe hash index must be zero");
            return result.recipeHash.size();
        }
        if (section == EENGINE_WEB_COOK_SECTION_CONTENT_MANIFEST_HASH) {
            if (index != 0u) throw std::runtime_error("content manifest hash index must be zero");
            return result.contentManifestHash.size();
        }
        if (section == EENGINE_WEB_COOK_SECTION_PAGE_BYTES) {
            if (index >= result.plan.pages.size()) {
                throw std::runtime_error("decoded page index is out of range");
            }
            return result.plan.pages[index].usedBytes;
        }
        const std::vector<std::uint8_t>* bytes = Section(result, section, index);
        if (!bytes) throw std::runtime_error("unknown Web geometry cook section");
        return bytes->size();
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

std::uint32_t eengine_web_geometry_cook_copy_section(
    std::uintptr_t handle, std::uint32_t section, std::uint32_t index,
    std::uint8_t* output, std::size_t outputBytes) {
    try {
        gLastError.clear();
        const CookResult& result = *Result(handle);
        const std::uint8_t* begin = nullptr;
        std::size_t required = 0u;
        if (section == EENGINE_WEB_COOK_SECTION_RECIPE_HASH) {
            if (index != 0u) throw std::runtime_error("recipe hash index must be zero");
            begin = result.recipeHash.data();
            required = result.recipeHash.size();
        } else if (section == EENGINE_WEB_COOK_SECTION_CONTENT_MANIFEST_HASH) {
            if (index != 0u) throw std::runtime_error("content manifest hash index must be zero");
            begin = result.contentManifestHash.data();
            required = result.contentManifestHash.size();
        } else if (section == EENGINE_WEB_COOK_SECTION_PAGE_BYTES) {
            if (index >= result.plan.pages.size()) {
                throw std::runtime_error("decoded page index is out of range");
            }
            if (!result.pages[index]) {
                throw std::runtime_error(
                    "decoded page payload is not produced yet; use the payload stage");
            }
            begin = result.pages[index]->bytes.data();
            required = result.pages[index]->bytes.size();
        } else {
            const std::vector<std::uint8_t>* bytes = Section(result, section, index);
            if (!bytes) throw std::runtime_error("unknown Web geometry cook section");
            begin = bytes->data();
            required = bytes->size();
        }
        if (!output || outputBytes != required) {
            throw std::runtime_error("Web geometry cook section destination size is not exact");
        }
        std::copy(begin, begin + required, output);
        return 1u;
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

std::uint32_t eengine_web_geometry_cook_page_count(std::uintptr_t handle) {
    try {
        gLastError.clear();
        const std::size_t count = Result(handle)->plan.pages.size();
        if (count > std::numeric_limits<std::uint32_t>::max()) {
            throw std::runtime_error("decoded page count exceeds u32");
        }
        return std::uint32_t(count);
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

std::size_t eengine_web_geometry_cook_last_error_size() {
    return gLastError.size();
}

std::uint32_t eengine_web_geometry_cook_set_sdf_coverage(
    std::uintptr_t handle, std::uint32_t asset,
    const std::uint8_t* coverage, std::size_t coverageBytes) {
    try {
        gLastError.clear();
        CookResult& result = *Result(handle);
        if (result.sdfConsumed) throw std::runtime_error("mesh SDF stage already ran for this handle");
        if (asset >= result.sdfCoverages.size()) throw std::runtime_error("mesh SDF coverage asset is out of range");
        result.sdfCoverages[asset] = DecodeCoverageImageV5(coverage, coverageBytes);
        return 1u;
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

std::uint32_t eengine_web_geometry_cook_build_sdf(
    std::uintptr_t handle, const double* maxInstanceScales,
    std::size_t assetCount, std::uint32_t threads) {
    try {
        gLastError.clear();
        BuildSdf(*Result(handle), maxInstanceScales, assetCount, threads);
        return 1u;
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

std::uint32_t eengine_web_geometry_cook_sdf_begin(
    std::uintptr_t handle, const double* maxInstanceScales,
    std::size_t assetCount, std::uint32_t threads) {
    try {
        gLastError.clear();
        BeginSdf(*Result(handle), maxInstanceScales, assetCount, threads);
        return 1u;
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

std::uint32_t eengine_web_geometry_cook_sdf_step(std::uintptr_t handle, std::uint32_t maxAssets) {
    try {
        gLastError.clear();
        const std::size_t remaining = StepSdf(*Result(handle), maxAssets);
        if (remaining >= 0xffffffffu) throw std::runtime_error("mesh SDF asset count exceeds u32");
        return std::uint32_t(remaining);
    } catch (const std::exception& error) {
        SetError(error);
        return 0xffffffffu;
    }
}

// M2-1c-ii (ABI 13): one canonical input cooked as V5 and packed as a complete OEGPACK 7 file
// (no vegetation section, no mesh SDF) through the same BuildOegPackV7Bytes core the native
// `--pack-format 7 --canonical-input 1 --position-step-log2 k` path writes, so identical inputs
// give identical bytes. All domains of the canonical input form one asset, like the native
// canonical prototype. `maxPackBytes` caps the returned file size.
std::uintptr_t eengine_web_geometry_cook_v5_pack(
    const std::uint8_t* canonicalInput, std::size_t canonicalInputBytes,
    const std::uint8_t* recipeInput, std::size_t recipeInputBytes,
    std::int32_t positionStepLog2, std::uint64_t maxPackBytes) {
    try {
        gLastError.clear();
        if (positionStepLog2 < -40 || positionStepLog2 > 0)
            throw std::runtime_error("positionStepLog2 must be in [-40, 0]");
        const GeometryCookRecipeV4 recipe = DecodeRecipe(recipeInput, recipeInputBytes);
        const CanonicalGeometryAsset canonical = DecodeCanonicalInput(canonicalInput, canonicalInputBytes);
        GeometryCookRecipeV4 productRecipe = recipe;
        productRecipe.positionQuantization = kPositionQuantizedV5;
        productRecipe.positionStepLog2 = 0;
        const Hash256 productRecipeHash = Sha256(CanonicalRecipeJson(productRecipe));
        GeometryCookRecipeV4 v5 = recipe;
        v5.positionQuantization = kPositionQuantizedV5;
        v5.positionStepLog2 = positionStepLog2;
        const std::uint32_t threads = std::max(1u, std::min(std::thread::hardware_concurrency(), kMaxCookThreads));
        CookEvidenceV4 evidence;
        GeometryCookExecutionV4 execution;
        execution.threads = threads;
        std::vector<CookedAssetV5> assets;
        assets.push_back(CookGeometryAssetV5(canonical, v5, evidence, execution));
        // Decision (28) option 1: mesh SDF from the unquantized exact leaf cut, exactly as the native
        // canonical V7 path (identity placement → instance scale 1, no MASK coverage).
        CookEvidenceV4 sdfEvidence;
        const CookedAssetV4 sdfLeaves = CookGeometryAssetV4(canonical, recipe, sdfEvidence, execution);
        std::vector<MeshSdfAssetV1> sdfAssets;
        sdfAssets.push_back(BuildMeshSdfAssetV1(ExtractMeshSdfLeafTrianglesV1(sdfLeaves), MeshSdfAssetBrixelSizeV1(1.0), threads));
        const MeshSdfSectionV1 meshSdf = SerializeMeshSdfSectionV1(sdfAssets);
        auto built = std::make_unique<BuiltOegPackV7>(
            BuildOegPackV7Bytes(std::move(assets), productRecipeHash, VegetationPackInputV7{}, threads, &meshSdf));
        if (built->bytes.size() > maxPackBytes) throw std::runtime_error("OEGPACK 7 exceeds admitted pack budget");
        return reinterpret_cast<std::uintptr_t>(built.release());
    } catch (const std::exception& error) {
        SetError(error);
        return 0u;
    }
}

std::size_t eengine_web_geometry_cook_v5_pack_size(std::uintptr_t pack) {
    return pack ? reinterpret_cast<const BuiltOegPackV7*>(pack)->bytes.size() : 0u;
}

std::uint32_t eengine_web_geometry_cook_v5_pack_copy(
    std::uintptr_t pack, std::uint8_t* output, std::size_t outputBytes) {
    if (!pack || !output) return 0u;
    const auto& bytes = reinterpret_cast<const BuiltOegPackV7*>(pack)->bytes;
    if (outputBytes != bytes.size()) return 0u;
    std::copy(bytes.begin(), bytes.end(), output);
    return 1u;
}

void eengine_web_geometry_cook_v5_pack_destroy(std::uintptr_t pack) {
    delete reinterpret_cast<BuiltOegPackV7*>(pack);
}

std::uint32_t eengine_web_geometry_cook_copy_last_error(
    char* output, std::size_t outputBytes) {
    if (!output || outputBytes != gLastError.size()) return 0u;
    std::copy(gLastError.begin(), gLastError.end(), output);
    return 1u;
}
