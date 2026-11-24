#pragma once

// Card geometrization (vegetation implementation design §5.4, decision D1/I6).
// Replaces an alpha-tested (MASK) material domain by opaque triangles that follow the
// coverage contour, so runtime vegetation never alpha-tests outside the finest part levels.

#include "GeometryCooker.h"

#include <cstdint>
#include <string>
#include <vector>

namespace eengine::asset {

enum CoverageWrapV5 : std::uint32_t { kCoverageWrapRepeat = 0u, kCoverageWrapClamp = 1u, kCoverageWrapMirror = 2u };

/**
 * Coverage image produced by engine/tools/vegetation/coverage-descriptor.mjs from the
 * material's own appearance program (alpha output), one u8 per texel.
 * Image UV = affine(mesh UV): u' = a·u + b·v + e, v' = c·u + d·v + f (affine = a b c d e f).
 * Row 0 holds v' in [0, 1/height): the glTF image convention.
 */
struct CoverageImageV5 {
    std::uint32_t width = 0u;
    std::uint32_t height = 0u;
    std::uint32_t uvSet = 0u;
    std::uint32_t wrapU = kCoverageWrapRepeat;
    std::uint32_t wrapV = kCoverageWrapRepeat;
    float cutoff = 0.5f;
    float affine[6]{1.0f, 0.0f, 0.0f, 1.0f, 0.0f, 0.0f};
    std::vector<std::uint8_t> texels;
};

inline constexpr char kCoverageImageMagicV5[8] = {'E', 'C', 'O', 'V', '0', '0', '0', '1'};
inline constexpr std::uint32_t kCoverageImageHeaderBytesV5 = 56u;

CoverageImageV5 ReadCoverageImageV5(const std::string& path);
/** Same format and checks as ReadCoverageImageV5, from bytes already in memory (Web cooker). */
CoverageImageV5 DecodeCoverageImageV5(const std::uint8_t* bytes, std::size_t size);
void WriteCoverageImageV5(const std::string& path, const CoverageImageV5& image);

struct CardifySettingsV5 {
    double toleranceTexels = 0.5;     // contour simplification (Douglas–Peucker); chosen per material
    double minAreaTexels = 2.0;       // contour components below this are dropped
    // Optional safety cap per source triangle (0 = off). When set, an over-cap triangle is
    // redone with a doubled tolerance at most maxRetries times. The production policy picks
    // the tolerance per material against an IoU target instead (decision log M1-3).
    std::uint32_t triangleCap = 0u;
    std::uint32_t maxRetries = 0u;
    std::uint32_t iouSampleTriangles = 4096u; // unique UV triangles sampled for the IoU spot check
    std::uint32_t threads = 1u;
    // World-space floor (metres): the contour never needs to be finer than this. Effective
    // tolerance = max(toleranceTexels, worldToleranceMetres / texelWorldMetres); components
    // smaller than worldMinAreaMetres2 are dropped likewise. 0 disables (decision log M1-3).
    double worldToleranceMetres = 0.0;
    double worldMinAreaMetres2 = 0.0;
    // Local -> world scale of the prototype's placements (the cook passes a conservative p95).
    double worldScale = 1.0;
    // A fully transparent domain is an error for card geometrization (vegetation keeps the default);
    // the mesh SDF (MeshSdfMask.h) sets this, since such a domain simply contributes no distance.
    bool allowEmpty = false;
};

struct CardifyReportV5 {
    std::uint64_t sourceTriangles = 0u;
    std::uint64_t outputTriangles = 0u;
    std::uint64_t uniqueUvTriangles = 0u;
    std::uint64_t opaqueTriangles = 0u;   // kept unchanged
    std::uint64_t emptyTriangles = 0u;    // removed
    std::uint64_t cutTriangles = 0u;      // replaced by contour triangles
    std::uint64_t degenerateTriangles = 0u;
    std::uint64_t retriedTriangles = 0u;
    std::uint64_t capExceededTriangles = 0u;
    double sourceAreaTexels = 0.0;        // Σ UV-triangle area, weighted by use
    double outputAreaTexels = 0.0;
    double iou = 0.0;                     // spot check against the bilinear coverage contour
    std::uint64_t iouSamples = 0u;
    double texelWorldMetres = 0.0;        // sqrt(Σ world area / Σ texel area) of the domain
    double effectiveToleranceTexels = 0.0;
    double effectiveMinAreaTexels = 0.0;
    double wallMilliseconds = 0.0;
};

/**
 * Cardifies one MASK domain in place: triangles become opaque, attributes are interpolated
 * barycentrically, untouched corners keep their vertex (and contact lock). The domain's
 * MASK flag is replaced by OPAQUE. Call FinalizeCanonicalGeometryAssetV4 afterwards.
 */
void CardifyDomainV5(MaterialDomain& domain, const CoverageImageV5& image,
                     const CardifySettingsV5& settings, CardifyReportV5& report);

std::string CardifyReportJsonV5(const CardifyReportV5& report);

}  // namespace eengine::asset
