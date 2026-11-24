#pragma once

#include "GeometryCooker.h"
#include "OegPackFormat.h"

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
 * Writes one OEGPACK 7 pack: V5 assets packed by PackDecodedGeometryProductV5, the vegetation
 * section (directory + tables, may be empty) inside metadata 16-byte aligned after the block
 * directory, no mesh SDF, bootstrap pages first. Atlas / ground blobs empty, bake hash zero.
 */
WrittenPackV7 WritePackV7(const std::string& outputDirectory, std::vector<CookedAssetV5> assets,
                          const std::vector<std::uint32_t>& sourceIndices, const Hash256& productRecipeHash,
                          const std::vector<std::uint8_t>& vegetationSection, std::uint32_t workerCount);

struct OegPackV7Summary {
    std::uint64_t fileBytes = 0u;
    std::uint64_t pageBlobOffset = 0u;
    std::uint64_t firstFrameEnd = 0u;
    std::uint32_t bootstrapPageCount = 0u;
};

/** Validates an OEGPACK 7 file (§3.9 rules) and returns its first-frame range. */
OegPackV7Summary ValidateOegPackV7File(const std::string& path, bool verifyPagePayloads);

/** Reads formatMajor of an OEGPACK file (6 or 7) for CLI dispatch. */
std::uint32_t ReadOegPackFormatMajor(const std::string& path);

}  // namespace eengine::asset
