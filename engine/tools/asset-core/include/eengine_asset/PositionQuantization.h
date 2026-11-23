#pragma once

// Geometry ABI V5 position quantization: decode and validation (vegetation M1-5).
// Contract: docs/design/eengine-vegetation-implementation-2026-11.md §3.5.

#include "GeometryCooker.h"

#include <array>
#include <cstdint>
#include <string>
#include <vector>

namespace eengine::asset {

/** Decoded position of local vertex `local` of a V5 meshlet; exactly the WGSL / TS decode. */
std::array<float, 3> DecodeMeshletPositionV5(const std::uint8_t* groupBytes, const MeshletHeaderV5& meshlet,
                                             const VertexFormatRecordV5& format, std::uint32_t local);

struct QuantizationCheckV5 {
    std::uint64_t meshlets = 0u;
    std::uint64_t wideMeshlets = 0u;
    std::uint64_t vertices = 0u;
    std::uint64_t sharedPositions = 0u;    // source positions referenced by more than one meshlet
    std::uint64_t sharedOccurrences = 0u;  // decoded occurrences compared bit-exactly
    double maxError = 0.0;                 // |decoded − source| over source-identified vertices
    double bound = 0.0;                    // √3/2 · q
    std::uint64_t decodedBytes = 0u;       // Σ group payload bytes
};

/**
 * Decodes every meshlet of a V5 asset from its serialized bytes and throws on the first
 * violation of: headers and streams inside the payload; wide flag set exactly when an offset
 * needs it; decoded positions inside the meshlet and group bounds and inside the group sphere;
 * per axis |decoded − source| ≤ q/2 for source-identified vertices; and no cracks — every
 * occurrence of one source position (across meshlets, LOD levels and material domains)
 * decodes to the same bits. `source` is the canonical asset the cook consumed.
 */
QuantizationCheckV5 ValidateQuantizedAssetV5(const CookedAssetV5& asset, const CanonicalGeometryAsset& source);

std::string QuantizationCheckJsonV5(const QuantizationCheckV5& check);

}  // namespace eengine::asset
