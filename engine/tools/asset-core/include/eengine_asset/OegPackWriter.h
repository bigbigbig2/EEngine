#pragma once

#include "GeometryCooker.h"
#include "MeshSdf.h"
#include "OegPackFormat.h"
#include "VegetationFormat.h"

#include <climits>
#include <cstdint>
#include <string>
#include <vector>

namespace eengine::asset {

struct WrittenPackV4 {
    std::string path;
    Hash256 packId{};
    std::vector<std::uint32_t> sourceAssetIndices;
};

struct WriteSceneResultV4 {
    std::string scenePath;
    std::vector<WrittenPackV4> packs;
    CookEvidenceV4 evidence;
};

WriteSceneResultV4 CookAndWriteSceneV4(
    const std::string& inputPath,
    const std::string& outputDirectory,
    const GeometryCookRecipeV4& recipe,
    std::uint64_t targetShardBytes,
    std::uint32_t workerCount,
    GltfImportSelection selection = {},
    // Threads for the mesh SDF (0 = workerCount). Output never depends on it.
    std::uint32_t sdfThreads = 0u);

void ValidateOegPackV4File(const std::string& path, bool verifyPagePayloads);

// ---------------------------------------------------------------------------
// OEGPACK 7 (vegetation M1-7 + M1-8, implementation design §3.9 / §5.11).
// ---------------------------------------------------------------------------

/**
 * M2-1b: plain glTF cook written as OEGPACK 7 / ABI V5 (no vegetation section, no mesh SDF), one pack
 * per unique asset. Direct glTF or canonical (OECAN003) input; `--pack-format 7` on the CLI. OEGPACK 6 stays the default
 * until M2-1d removes it.
 */
inline constexpr std::int32_t kAutoPositionStepV7 = INT32_MIN;

WriteSceneResultV4 CookAndWriteSceneV7(
    const std::string& inputPath,
    const std::string& outputDirectory,
    const GeometryCookRecipeV4& recipe,
    std::uint32_t workerCount,
    GltfImportSelection selection = {},
    // M2-1c-i: explicit position step exponent (step = 2^k m) for every asset; kAutoPositionStepV7 keeps
    // the default rule 0.125 mm / largest placement scale.
    std::int32_t positionStepLog2 = kAutoPositionStepV7,
    // P1-2: threads for the mesh SDF of a domain list (0 = workerCount). Output never depends on it.
    std::uint32_t sdfThreads = 0u);

struct WrittenPackV7 {
    std::string path;
    Hash256 packId{};
    std::vector<std::uint32_t> sourceAssetIndices;
    std::uint64_t fileBytes = 0u;
    std::uint64_t pageBlobOffset = 0u;
    /** End of the first-frame range [0, firstFrameEnd) (§3.9). */
    std::uint64_t firstFrameEnd = 0u;
    std::uint32_t bootstrapPageCount = 0u;
};

/**
 * Vegetation input of one OEGPACK 7 pack (§3.11, decision (18)). `section` is the directory plus the
 * caller's tables (may be empty when there are no instances / imports); its PartInstance (3),
 * PartInstancePage (11) and PackImport (12) entries must be {0, 0, stride}. The writer appends the
 * PartInstancePage and PackImport tables to the section end, writes `partInstances` as the 64 KiB
 * aligned blob after the bootstrap pages and back-fills the absolute offset of table 3.
 */
struct VegetationPackInputV7 {
    std::vector<std::uint8_t> section;
    std::vector<PartInstanceV5> partInstances;
    std::vector<PackImportV5> imports;
};

/**
 * Writes one OEGPACK 7 pack: V5 assets packed by PackDecodedGeometryProductV5, the vegetation
 * section inside metadata 16-byte aligned after the block directory, no mesh SDF, page data order
 * bootstrap pages → PartInstance blob → other pages. Throws when the first frame exceeds 64 MiB.
 * `importPaths` (optional, same order as `vegetation.imports`) are checked by the final validation.
 */
WrittenPackV7 WritePackV7(const std::string& outputDirectory, std::vector<CookedAssetV5> assets,
                          const std::vector<std::uint32_t>& sourceIndices, const Hash256& productRecipeHash,
                          const VegetationPackInputV7& vegetation, std::uint32_t workerCount,
                          const std::vector<std::string>& importPaths = {},
                          const MeshSdfSectionV1* meshSdf = nullptr);

struct OegPackV7Summary {
    std::uint64_t fileBytes = 0u;
    std::uint64_t pageBlobOffset = 0u;
    std::uint64_t firstFrameEnd = 0u;
    std::uint32_t bootstrapPageCount = 0u;
    Hash256 packContentHash{};
    std::uint32_t assetCount = 0u;
    std::uint32_t importCount = 0u;
    std::uint64_t partInstanceBlobOffset = 0u;  // 0 when the pack has no PartInstance
    std::uint32_t partInstanceCount = 0u;
    /** Per own asset: 1 when it is an assembly / scatter-patch domain (for importer checks). */
    std::vector<std::uint8_t> assetIsDomain;
};

/**
 * Validates an OEGPACK 7 file (§3.9 / §3.11 rules) and returns its first-frame range. When
 * `importPaths` is non-empty it must list every imported pack in PackImport order; each is validated
 * (metadata only), must match packContentHash / assetCount and must itself import nothing.
 */
OegPackV7Summary ValidateOegPackV7File(const std::string& path, bool verifyPagePayloads,
                                       const std::vector<std::string>& importPaths = {});

/** Reads formatMajor of an OEGPACK file (6 or 7) for CLI dispatch. */
std::uint32_t ReadOegPackFormatMajor(const std::string& path);

}  // namespace eengine::asset
