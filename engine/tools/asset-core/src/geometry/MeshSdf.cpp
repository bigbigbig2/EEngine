#include "eengine_asset/MeshSdf.h"

#include "../ParallelFor.h"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstring>
#include <limits>
#include <stdexcept>

namespace eengine::asset {
namespace {

struct Vec3 {
    double x = 0.0;
    double y = 0.0;
    double z = 0.0;
};

Vec3 operator-(const Vec3& a, const Vec3& b) {
    return {a.x - b.x, a.y - b.y, a.z - b.z};
}

Vec3 operator+(const Vec3& a, const Vec3& b) {
    return {a.x + b.x, a.y + b.y, a.z + b.z};
}

Vec3 operator*(const Vec3& a, double s) {
    return {a.x * s, a.y * s, a.z * s};
}

double Dot(const Vec3& a, const Vec3& b) {
    return a.x * b.x + a.y * b.y + a.z * b.z;
}

Vec3 Cross(const Vec3& a, const Vec3& b) {
    return {a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x};
}

double Length2(const Vec3& a) {
    return Dot(a, a);
}

double Axis(const Vec3& value, std::uint32_t axis) {
    return axis == 0u ? value.x : (axis == 1u ? value.y : value.z);
}

/** Precomputed triangle for repeated point queries. */
struct Triangle {
    Vec3 a;
    Vec3 ab;
    Vec3 ac;
    Vec3 boundsMin;
    Vec3 boundsMax;
    bool degenerate = false;
};

double PointSegmentDistance2(const Vec3& p, const Vec3& a, const Vec3& b) {
    const Vec3 ab = b - a;
    const double length2 = Length2(ab);
    if (length2 <= 0.0) {
        return Length2(p - a);
    }
    const double t = std::clamp(Dot(p - a, ab) / length2, 0.0, 1.0);
    return Length2(p - (a + ab * t));
}

/** Squared distance to the closest point of a triangle (Ericson, Real-Time Collision Detection §5.1.5). */
double PointTriangleDistance2(const Vec3& p, const Triangle& triangle) {
    const Vec3& a = triangle.a;
    const Vec3& ab = triangle.ab;
    const Vec3& ac = triangle.ac;
    if (triangle.degenerate) {
        const Vec3 b = a + ab;
        const Vec3 c = a + ac;
        return std::min({PointSegmentDistance2(p, a, b), PointSegmentDistance2(p, b, c), PointSegmentDistance2(p, c, a)});
    }
    const Vec3 ap = p - a;
    const double d1 = Dot(ab, ap);
    const double d2 = Dot(ac, ap);
    if (d1 <= 0.0 && d2 <= 0.0) {
        return Length2(ap);
    }
    const Vec3 bp = ap - ab;
    const double d3 = Dot(ab, bp);
    const double d4 = Dot(ac, bp);
    if (d3 >= 0.0 && d4 <= d3) {
        return Length2(bp);
    }
    const double vc = d1 * d4 - d3 * d2;
    if (vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0) {
        const double v = d1 / (d1 - d3);
        return Length2(ap - ab * v);
    }
    const Vec3 cp = ap - ac;
    const double d5 = Dot(ab, cp);
    const double d6 = Dot(ac, cp);
    if (d6 >= 0.0 && d5 <= d6) {
        return Length2(cp);
    }
    const double vb = d5 * d2 - d1 * d6;
    if (vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0) {
        const double w = d2 / (d2 - d6);
        return Length2(ap - ac * w);
    }
    const double va = d3 * d6 - d5 * d4;
    if (va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0) {
        const double w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return Length2(bp - (ac - ab) * w);
    }
    const double denominator = 1.0 / (va + vb + vc);
    const double v = vb * denominator;
    const double w = vc * denominator;
    return Length2(ap - ab * v - ac * w);
}

/** Squared distance from a point to an axis-aligned box; 0 inside. */
double PointBoxDistance2(const Vec3& p, const Vec3& boxMin, const Vec3& boxMax) {
    const double dx = std::max({boxMin.x - p.x, 0.0, p.x - boxMax.x});
    const double dy = std::max({boxMin.y - p.y, 0.0, p.y - boxMax.y});
    const double dz = std::max({boxMin.z - p.z, 0.0, p.z - boxMax.z});
    return dx * dx + dy * dy + dz * dz;
}

std::vector<Triangle> PrepareTriangles(const MeshSdfTriangleSoupV1& soup) {
    if (soup.positions.size() % 3u != 0u || soup.indices.size() % 3u != 0u) {
        throw std::runtime_error("mesh SDF soup has a partial vertex or triangle");
    }
    const std::size_t vertexCount = soup.positions.size() / 3u;
    std::vector<Triangle> triangles(soup.indices.size() / 3u);
    for (std::size_t t = 0u; t < triangles.size(); ++t) {
        std::array<Vec3, 3> corner;
        for (std::uint32_t c = 0u; c < 3u; ++c) {
            const std::uint32_t index = soup.indices[t * 3u + c];
            if (index >= vertexCount) {
                throw std::runtime_error("mesh SDF soup index is out of range");
            }
            const float* position = soup.positions.data() + std::size_t(index) * 3u;
            if (!std::isfinite(position[0]) || !std::isfinite(position[1]) || !std::isfinite(position[2])) {
                throw std::runtime_error("mesh SDF soup position is non-finite");
            }
            corner[c] = {position[0], position[1], position[2]};
        }
        Triangle& triangle = triangles[t];
        triangle.a = corner[0];
        triangle.ab = corner[1] - corner[0];
        triangle.ac = corner[2] - corner[0];
        triangle.boundsMin = {std::min({corner[0].x, corner[1].x, corner[2].x}),
                              std::min({corner[0].y, corner[1].y, corner[2].y}),
                              std::min({corner[0].z, corner[1].z, corner[2].z})};
        triangle.boundsMax = {std::max({corner[0].x, corner[1].x, corner[2].x}),
                              std::max({corner[0].y, corner[1].y, corner[2].y}),
                              std::max({corner[0].z, corner[1].z, corner[2].z})};
        // Relative test: |ab x ac|^2 against the scale of the edges.
        const double scale = std::max(Length2(triangle.ab), Length2(triangle.ac));
        triangle.degenerate = Length2(Cross(triangle.ab, triangle.ac)) <= 1.0e-12 * scale * scale;
    }
    return triangles;
}

struct BrickTriangle {
    std::uint64_t brick;
    std::uint32_t triangle;
};

/** Candidate bricks evaluated per batch: bounds the sample scratch to 8 MiB for any asset size. */
constexpr std::size_t kCandidateBatch = 16384u;

/** IEEE 754 binary16 -> binary32, exact (the product stores UVs as finite halves). */
float HalfToFloat(std::uint16_t half) {
    const std::uint32_t sign = std::uint32_t(half & 0x8000u) << 16u;
    const std::uint32_t exponent = (half >> 10u) & 0x1fu;
    std::uint32_t mantissa = half & 0x3ffu;
    std::uint32_t bits;
    if (exponent == 0u) {
        if (mantissa == 0u) {
            bits = sign;
        } else {
            // Subnormal: normalize into a binary32 exponent.
            std::int32_t shift = 0;
            while ((mantissa & 0x400u) == 0u) {
                mantissa <<= 1u;
                ++shift;
            }
            mantissa &= 0x3ffu;
            bits = sign | (std::uint32_t(127 - 15 + 1 - shift) << 23u) | (mantissa << 13u);
        }
    } else if (exponent == 31u) {
        throw std::runtime_error("mesh SDF UV half is not finite");
    } else {
        bits = sign | ((exponent + 127u - 15u) << 23u) | (mantissa << 13u);
    }
    float value;
    std::memcpy(&value, &bits, sizeof(value));
    return value;
}

}  // namespace

std::uint8_t QuantizeMeshSdfDistanceV1(double distance, double bandMetres) {
    if (!(distance >= 0.0) || !(bandMetres > 0.0)) {
        throw std::runtime_error("mesh SDF distance or band is invalid");
    }
    if (distance >= bandMetres) {
        return 255u;
    }
    return std::uint8_t(std::min(254.0, std::floor(distance / bandMetres * 255.0)));
}

double DecodeMeshSdfDistanceV1(std::uint8_t value, double bandMetres) {
    return double(value) / 255.0 * bandMetres;
}

double MaxLinearScaleV1(const std::array<float, 16>& transform) {
    double scale = 0.0;
    for (std::uint32_t column = 0u; column < 3u; ++column) {
        const double x = transform[column * 4u];
        const double y = transform[column * 4u + 1u];
        const double z = transform[column * 4u + 2u];
        scale = std::max(scale, std::sqrt(x * x + y * y + z * z));
    }
    if (!(scale > 0.0) || !std::isfinite(scale)) {
        throw std::runtime_error("mesh SDF instance transform has no finite positive scale");
    }
    return scale;
}

float MeshSdfAssetBrixelSizeV1(double maxInstanceScale) {
    if (!(maxInstanceScale > 0.0) || !std::isfinite(maxInstanceScale)) {
        throw std::runtime_error("mesh SDF instance scale is invalid");
    }
    const float size = float(double(kMeshSdfBrixelMetresV1) / maxInstanceScale);
    if (!(size > 0.0f) || !std::isfinite(size)) {
        throw std::runtime_error("mesh SDF asset brixel size is not representable");
    }
    return size;
}

MeshSdfTriangleSoupV1 ExtractMeshSdfLeafTrianglesV1(const CookedAssetV4& asset) {
    MeshSdfTriangleSoupV1 soup;
    soup.mask.meshletFlags = kMeshletMask;
    // Narrowed to the UV sets every MASK meshlet carries.
    soup.mask.attributeMask = kAttributePosition | kAttributeNormal | kAttributeUv0 | kAttributeUv1;
    for (const SerializedGroupV4& group : asset.groups) {
        const std::vector<std::uint8_t>& bytes = group.bytes;
        if (bytes.size() < sizeof(GroupHeaderV4)) {
            throw std::runtime_error("mesh SDF group payload is shorter than its header");
        }
        GroupHeaderV4 header{};
        std::memcpy(&header, bytes.data(), sizeof(header));
        if (header.payloadBytes != bytes.size() || header.vertexFormatId >= asset.vertexFormats.size()) {
            throw std::runtime_error("mesh SDF group header is invalid");
        }
        const VertexFormatRecordV4& format = asset.vertexFormats[header.vertexFormatId];
        if (format.positionEncoding != 2u || format.positionOffset != 0u) {
            throw std::runtime_error("mesh SDF requires SoA float32 positions at stream offset 0");
        }
        for (std::uint32_t index = 0u; index < header.meshletCount; ++index) {
            const std::uint64_t meshletAt = std::uint64_t(header.meshletHeaderOffset) + std::uint64_t(index) * sizeof(MeshletHeaderV4);
            if (meshletAt + sizeof(MeshletHeaderV4) > bytes.size()) {
                throw std::runtime_error("mesh SDF meshlet header escapes its group");
            }
            MeshletHeaderV4 meshlet{};
            std::memcpy(&meshlet, bytes.data() + meshletAt, sizeof(meshlet));
            if (meshlet.refineGroupId != kInvalidId) {
                continue;
            }
            if ((meshlet.flags & kMeshletBlend) != 0u) {
                soup.blendTrianglesExcluded += meshlet.triangleCount;
                soup.flags |= kMeshSdfAssetBlendExcluded;
                continue;
            }
            const bool mask = (meshlet.flags & kMeshletMask) != 0u;
            const std::uint64_t vertexBytes = std::uint64_t(meshlet.vertexCount) * format.streamBytesPerVertex;
            const std::uint64_t triangleBytes = std::uint64_t(meshlet.triangleCount) * 3u;
            if (std::uint64_t(meshlet.vertexByteOffset) + vertexBytes > bytes.size() ||
                std::uint64_t(meshlet.triangleByteOffset) + triangleBytes > bytes.size()) {
                throw std::runtime_error("mesh SDF meshlet data escapes its group");
            }
            const std::uint8_t* vertexData = bytes.data() + meshlet.vertexByteOffset;
            const auto position = [&](std::uint32_t vertex, std::uint32_t axis) {
                float value;
                std::memcpy(&value, vertexData + (std::size_t(axis) * meshlet.vertexCount + vertex) * 4u, sizeof(value));
                return value;
            };
            // UV streams: two halves per vertex at stream offset * vertexCount (GeometryCooker.cpp).
            const auto uv = [&](std::uint8_t stream, std::uint32_t vertex, float* out) {
                const std::uint8_t* at = vertexData + std::size_t(stream) * meshlet.vertexCount + std::size_t(vertex) * 4u;
                std::uint16_t half[2];
                std::memcpy(half, at, sizeof(half));
                out[0] = HalfToFloat(half[0]);
                out[1] = HalfToFloat(half[1]);
            };
            const std::uint8_t* triangles = bytes.data() + meshlet.triangleByteOffset;
            for (std::uint32_t corner = 0u; corner < std::uint32_t(meshlet.triangleCount) * 3u; ++corner) {
                if (triangles[corner] >= meshlet.vertexCount) {
                    throw std::runtime_error("mesh SDF meshlet triangle index is invalid");
                }
            }
            if (mask) {
                soup.maskTrianglesExcluded += meshlet.triangleCount;
                soup.flags |= kMeshSdfAssetMaskExcluded;
                if (format.uv0Offset == 0xffu) {
                    soup.mask.attributeMask &= std::uint16_t(~kAttributeUv0);
                }
                if (format.uv1Offset == 0xffu) {
                    soup.mask.attributeMask &= std::uint16_t(~kAttributeUv1);
                }
                const std::uint32_t base = std::uint32_t(soup.mask.vertices.size());
                for (std::uint32_t vertex = 0u; vertex < meshlet.vertexCount; ++vertex) {
                    CanonicalVertex canonical{};
                    for (std::uint32_t axis = 0u; axis < 3u; ++axis) {
                        canonical.position[axis] = position(vertex, axis);
                    }
                    if (format.uv0Offset != 0xffu) {
                        uv(format.uv0Offset, vertex, canonical.uv0);
                    }
                    if (format.uv1Offset != 0xffu) {
                        uv(format.uv1Offset, vertex, canonical.uv1);
                    }
                    soup.mask.vertices.push_back(canonical);
                }
                for (std::uint32_t corner = 0u; corner < std::uint32_t(meshlet.triangleCount) * 3u; ++corner) {
                    soup.mask.indices.push_back(base + triangles[corner]);
                }
                continue;
            }
            const std::uint32_t base = std::uint32_t(soup.positions.size() / 3u);
            for (std::uint32_t vertex = 0u; vertex < meshlet.vertexCount; ++vertex) {
                for (std::uint32_t axis = 0u; axis < 3u; ++axis) {
                    soup.positions.push_back(position(vertex, axis));
                }
            }
            for (std::uint32_t corner = 0u; corner < std::uint32_t(meshlet.triangleCount) * 3u; ++corner) {
                soup.indices.push_back(base + triangles[corner]);
            }
        }
    }
    if (soup.mask.indices.empty()) {
        soup.mask.attributeMask = kAttributePosition | kAttributeNormal;
    }
    return soup;
}

MeshSdfAssetV1 BuildMeshSdfAssetV1(
    const MeshSdfTriangleSoupV1& soup,
    float brixelSize,
    std::uint32_t threads) {
    const auto started = std::chrono::steady_clock::now();
    if (!(brixelSize > 0.0f) || !std::isfinite(brixelSize)) {
        throw std::runtime_error("mesh SDF brixel size is invalid");
    }
    MeshSdfAssetV1 result;
    result.record.flags = soup.flags;
    result.record.brixelSize = brixelSize;
    const std::vector<Triangle> triangles = PrepareTriangles(soup);
    if (triangles.empty()) {
        result.stats.wallMilliseconds = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
        return result;
    }

    Vec3 boundsMin{std::numeric_limits<double>::max(), std::numeric_limits<double>::max(), std::numeric_limits<double>::max()};
    Vec3 boundsMax{-std::numeric_limits<double>::max(), -std::numeric_limits<double>::max(), -std::numeric_limits<double>::max()};
    double maxTriangleArea = 0.0;
    double totalTriangleArea = 0.0;
    for (const Triangle& triangle : triangles) {
        boundsMin = {std::min(boundsMin.x, triangle.boundsMin.x), std::min(boundsMin.y, triangle.boundsMin.y), std::min(boundsMin.z, triangle.boundsMin.z)};
        boundsMax = {std::max(boundsMax.x, triangle.boundsMax.x), std::max(boundsMax.y, triangle.boundsMax.y), std::max(boundsMax.z, triangle.boundsMax.z)};
        if (!triangle.degenerate) {
            const double area = 0.5 * std::sqrt(Length2(Cross(triangle.ab, triangle.ac)));
            maxTriangleArea = std::max(maxTriangleArea, area);
            totalTriangleArea += area;
        }
    }

    const double maxAssetExtent = std::max({boundsMax.x - boundsMin.x, boundsMax.y - boundsMin.y, boundsMax.z - boundsMin.z});
    const double worldScale = double(kMeshSdfBrixelMetresV1) / double(brixelSize);
    const double maxWorldExtent = maxAssetExtent * worldScale;
    const double totalWorldArea = totalTriangleArea * worldScale * worldScale;
    // Skip tiny props (< 20 cm extent and < 0.02 m^2 total area) that contribute negligible GI occlusion
    // while keeping standard 1 m test fixtures and architectural geometry completely intact.
    if (maxWorldExtent < kMeshSdfMinWorldExtentMetresV1 && totalWorldArea < kMeshSdfMinWorldAreaMetres2V1) {
        result.stats.wallMilliseconds = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
        return result;
    }

    auto computeMipDims = [&](float candidateBrixel, std::uint32_t mip, std::array<float, 3>& originOut,
                              std::array<std::uint32_t, 3>& dimsOut) -> bool {
        const float coarsestH = MeshSdfMipBrixelMetresV1(candidateBrixel, kMeshSdfMipCountV1 - 1u);
        if (!(coarsestH > 0.0f) || !std::isfinite(coarsestH)) {
            return false;
        }
        const double coarsestBand = double(coarsestH) * kMeshSdfBandBrixelsV1;
        originOut = {float(boundsMin.x - coarsestBand), float(boundsMin.y - coarsestBand), float(boundsMin.z - coarsestBand)};
        for (float value : originOut) {
            if (!std::isfinite(value)) {
                return false;
            }
        }
        const double h = double(MeshSdfMipBrixelMetresV1(candidateBrixel, mip));
        const double span = h * kMeshSdfBrickSpanV1;
        std::uint64_t volume = 1u;
        for (std::uint32_t axis = 0u; axis < 3u; ++axis) {
            const double extent = Axis(boundsMax, axis) + coarsestBand - double(originOut[axis]);
            const double bricks = std::ceil(extent / span);
            if (!(bricks >= 1.0) || bricks > double(kMeshSdfMaxGridBricksV1)) {
                return false;
            }
            dimsOut[axis] = std::uint32_t(bricks);
            volume *= dimsOut[axis];
            if (volume > 0xffffffffull) {
                return false;
            }
        }
        return true;
    };

    // Fast O(1) power-of-two jump for large assets (UE5 Lumen adaptive resolution cap <= 48 brixels/axis).
    // Standard 1 m assets stay <= 10 brixels and keep `brixelSize` bit-exact.
    float effectiveBrixel = brixelSize;
    for (;;) {
        std::array<float, 3> probeOrigin{};
        std::array<std::uint32_t, 3> probeDims{};
        const double span0 = double(effectiveBrixel) * kMeshSdfBrickSpanV1;
        const bool dimsOk = computeMipDims(effectiveBrixel, 0u, probeOrigin, probeDims);
        const bool axisCapOk = maxAssetExtent <= double(effectiveBrixel) * kMeshSdfTargetMaxAxisBrixelsV1;
        const bool areaOk = maxTriangleArea <= double(kMeshSdfTargetAssetBricksV1) * 2.0 * span0 * span0;
        if (dimsOk && axisCapOk && areaOk) {
            break;
        }
        const float next = effectiveBrixel * 2.0f;
        if (!(next > effectiveBrixel) || !std::isfinite(next)) {
            throw std::runtime_error("mesh SDF asset exceeds representable brixel size");
        }
        effectiveBrixel = next;
    }

    for (;;) {
        MeshSdfAssetV1 attempt;
        attempt.record.flags = soup.flags;
        attempt.record.brixelSize = effectiveBrixel;

        // One origin for every mip: the coarsest band is the widest padding any mip needs.
        const double coarsestBand = double(MeshSdfMipBrixelMetresV1(effectiveBrixel, kMeshSdfMipCountV1 - 1u)) * kMeshSdfBandBrixelsV1;
        const std::array<float, 3> origin = {float(boundsMin.x - coarsestBand), float(boundsMin.y - coarsestBand), float(boundsMin.z - coarsestBand)};
        const Vec3 originD{origin[0], origin[1], origin[2]};
        for (std::uint32_t axis = 0u; axis < 3u; ++axis) {
            attempt.record.origin[axis] = origin[axis];
        }

        bool exceededBudget = false;
        std::uint32_t assetBrick = 0u;
        for (std::uint32_t mip = 0u; mip < kMeshSdfMipCountV1 && !exceededBudget; ++mip) {
            const double h = double(MeshSdfMipBrixelMetresV1(effectiveBrixel, mip));
            const double band = h * kMeshSdfBandBrixelsV1;
            const double span = h * kMeshSdfBrickSpanV1;
            std::array<float, 3> checkOrigin{};
            std::array<std::uint32_t, 3> dims{};
            if (!computeMipDims(effectiveBrixel, mip, checkOrigin, dims)) {
                exceededBudget = true;
                break;
            }
            for (std::uint32_t axis = 0u; axis < 3u; ++axis) {
                attempt.record.gridBricks[mip][axis] = std::uint16_t(dims[axis]);
            }

            // Bin every triangle into the bricks its band can reach. Every sample of a brick lies
            // within the half-diagonal of the brick centre, so a brick whose centre is farther than
            // band + half-diagonal from the triangle cannot hold a sample inside the band.
            const double halfDiagonal = 0.5 * span * std::sqrt(3.0);
            const double reach2 = (band + halfDiagonal) * (band + halfDiagonal);
            const bool minimalGrid = dims[0] <= 2u && dims[1] <= 2u && dims[2] <= 2u;
            const std::uint64_t pairBudget = minimalGrid ? kMeshSdfMaxBrickPairsV1 : kMeshSdfTargetBrickPairsV1;
            std::vector<BrickTriangle> pairs;
            for (std::uint32_t t = 0u; t < triangles.size() && !exceededBudget; ++t) {
                std::array<std::uint32_t, 3> low{};
                std::array<std::uint32_t, 3> high{};
                for (std::uint32_t axis = 0u; axis < 3u; ++axis) {
                    const double lo = (Axis(triangles[t].boundsMin, axis) - band - Axis(originD, axis)) / span;
                    const double hi = (Axis(triangles[t].boundsMax, axis) + band - Axis(originD, axis)) / span;
                    low[axis] = std::uint32_t(std::clamp(std::floor(lo) - 1.0, 0.0, double(dims[axis] - 1u)));
                    high[axis] = std::uint32_t(std::clamp(std::floor(hi), 0.0, double(dims[axis] - 1u)));
                }
                for (std::uint32_t z = low[2]; z <= high[2] && !exceededBudget; ++z) {
                    for (std::uint32_t y = low[1]; y <= high[1] && !exceededBudget; ++y) {
                        for (std::uint32_t x = low[0]; x <= high[0]; ++x) {
                            const Vec3 centre{originD.x + (double(x) + 0.5) * span,
                                              originD.y + (double(y) + 0.5) * span,
                                              originD.z + (double(z) + 0.5) * span};
                            if (PointTriangleDistance2(centre, triangles[t]) > reach2) {
                                continue;
                            }
                            if (pairs.size() >= pairBudget) {
                                if (minimalGrid) {
                                    throw std::runtime_error("mesh SDF candidate pairs exceed 2^26 for one asset; check the instance scale");
                                }
                                exceededBudget = true;
                                break;
                            }
                            const std::uint64_t key = (std::uint64_t(z) * dims[1] + y) * dims[0] + x;
                            pairs.push_back({key, t});
                        }
                    }
                }
            }
            if (exceededBudget) {
                break;
            }
            std::sort(pairs.begin(), pairs.end(), [](const BrickTriangle& a, const BrickTriangle& b) {
                return a.brick != b.brick ? a.brick < b.brick : a.triangle < b.triangle;
            });
            attempt.stats.triangleBrickPairs += pairs.size();

            std::vector<std::size_t> candidateBegin;
            for (std::size_t i = 0u; i < pairs.size(); ++i) {
                if (i == 0u || pairs[i].brick != pairs[i - 1u].brick) {
                    candidateBegin.push_back(i);
                }
            }
            candidateBegin.push_back(pairs.size());
            const std::size_t candidateCount = candidateBegin.size() - 1u;
            attempt.stats.candidateBricks += candidateCount;

            attempt.record.firstBrick[mip] = assetBrick;
            std::uint32_t stored = 0u;
            std::vector<std::uint8_t> samples(std::min(candidateCount, kCandidateBatch) * kMeshSdfBrickBytesV1);
            std::vector<std::uint8_t> keep(std::min(candidateCount, kCandidateBatch));
            for (std::size_t batchBegin = 0u; batchBegin < candidateCount && !exceededBudget; batchBegin += kCandidateBatch) {
                const std::size_t batchCount = std::min(kCandidateBatch, candidateCount - batchBegin);
                ParallelFor(batchCount, std::max(1u, threads), [&](std::size_t local) {
                    const std::size_t candidate = batchBegin + local;
                    const std::uint64_t key = pairs[candidateBegin[candidate]].brick;
                    const std::uint32_t bx = std::uint32_t(key % dims[0]);
                    const std::uint32_t by = std::uint32_t((key / dims[0]) % dims[1]);
                    const std::uint32_t bz = std::uint32_t(key / (std::uint64_t(dims[0]) * dims[1]));
                    const std::size_t first = candidateBegin[candidate];
                    const std::size_t last = candidateBegin[candidate + 1u];
                    std::uint8_t* out = samples.data() + local * kMeshSdfBrickBytesV1;
                    bool any = false;
                    for (std::uint32_t k = 0u; k < kMeshSdfBrickBrixelsV1; ++k) {
                        for (std::uint32_t j = 0u; j < kMeshSdfBrickBrixelsV1; ++j) {
                            for (std::uint32_t i = 0u; i < kMeshSdfBrickBrixelsV1; ++i) {
                                const Vec3 p{originD.x + double(bx * kMeshSdfBrickSpanV1 + i) * h,
                                             originD.y + double(by * kMeshSdfBrickSpanV1 + j) * h,
                                             originD.z + double(bz * kMeshSdfBrickSpanV1 + k) * h};
                                double best = band * band;
                                for (std::size_t pair = first; pair < last; ++pair) {
                                    const Triangle& triangle = triangles[pairs[pair].triangle];
                                    if (PointBoxDistance2(p, triangle.boundsMin, triangle.boundsMax) >= best) {
                                        continue;
                                    }
                                    best = std::min(best, PointTriangleDistance2(p, triangle));
                                }
                                const std::uint8_t value = QuantizeMeshSdfDistanceV1(std::sqrt(best), band);
                                out[(k * kMeshSdfBrickBrixelsV1 + j) * kMeshSdfBrickBrixelsV1 + i] = value;
                                any = any || value < 255u;
                            }
                        }
                    }
                    keep[local] = any ? 1u : 0u;
                });
                for (std::size_t local = 0u; local < batchCount; ++local) {
                    if (!keep[local]) {
                        continue;
                    }
                    if (!minimalGrid && std::uint64_t(assetBrick) + stored >= kMeshSdfTargetAssetBricksV1) {
                        exceededBudget = true;
                        break;
                    }
                    const std::uint64_t key = pairs[candidateBegin[batchBegin + local]].brick;
                    MeshSdfBrickV1 brick{};
                    brick.coord[0] = std::uint16_t(key % dims[0]);
                    brick.coord[1] = std::uint16_t((key / dims[0]) % dims[1]);
                    brick.coord[2] = std::uint16_t(key / (std::uint64_t(dims[0]) * dims[1]));
                    brick.mip = std::uint8_t(mip);
                    brick.reserved = 0u;
                    attempt.bricks.push_back(brick);
                    const std::uint8_t* source = samples.data() + local * kMeshSdfBrickBytesV1;
                    attempt.brickData.insert(attempt.brickData.end(), source, source + kMeshSdfBrickBytesV1);
                    ++stored;
                }
            }
            if (exceededBudget) {
                break;
            }
            if (std::uint64_t(assetBrick) + stored > kMeshSdfMaxAssetBricksV1) {
                throw std::runtime_error("mesh SDF of one asset exceeds 2^20 bricks; check the instance scale");
            }
            attempt.record.brickCount[mip] = stored;
            assetBrick += stored;
        }
        if (!exceededBudget) {
            attempt.stats.storedBricks = attempt.bricks.size();
            attempt.stats.wallMilliseconds = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
            return attempt;
        }
        const float next = effectiveBrixel * 2.0f;
        if (!(next > effectiveBrixel) || !std::isfinite(next)) {
            throw std::runtime_error("mesh SDF asset exceeds representable brixel size");
        }
        effectiveBrixel = next;
    }
}

MeshSdfSectionV1 SerializeMeshSdfSectionV1(std::vector<MeshSdfAssetV1>& assets) {
    MeshSdfSectionV1 build;
    if (assets.size() >= kInvalidId) {
        throw std::runtime_error("mesh SDF asset count exceeds u32");
    }
    for (const MeshSdfAssetV1& asset : assets) {
        const std::uint64_t total = std::uint64_t(build.brickCount) + asset.bricks.size();
        if (total >= kInvalidId || asset.brickData.size() != asset.bricks.size() * kMeshSdfBrickBytesV1) {
            throw std::runtime_error("mesh SDF asset bricks are inconsistent");
        }
        build.brickCount = std::uint32_t(total);
    }
    build.assetCount = std::uint32_t(assets.size());
    build.layout = MeshSdfSectionLayoutForV1(build.assetCount, build.brickCount);
    build.section.assign(build.layout.sectionBytes, 0u);

    MeshSdfSectionHeaderV1 header{};
    header.magic = kMeshSdfMagicV1;
    header.version = kMeshSdfVersionV1;
    header.headerBytes = kMeshSdfHeaderBytesV1;
    header.sectionBytes = build.layout.sectionBytes;
    header.assetCount = build.assetCount;
    header.brickCount = build.brickCount;
    header.pageCount = MeshSdfPageCountV1(build.brickCount);
    header.bricksPerPage = kMeshSdfBricksPerPageV1;
    header.brixelMetres = kMeshSdfBrixelMetresV1;
    header.mipCount = kMeshSdfMipCountV1;
    header.brickBrixels = kMeshSdfBrickBrixelsV1;
    header.bandBrixels = kMeshSdfBandBrixelsV1;
    header.assetRecordOffset = build.layout.assetRecordOffset;
    header.brickTableOffset = build.layout.brickTableOffset;
    header.pageDirectoryOffset = build.layout.pageDirectoryOffset;
    header.reserved = 0u;
    // Records are persisted in their little-endian host layout; every pack writer requires a little-endian host.
    std::memcpy(build.section.data(), &header, sizeof(header));

    std::vector<std::uint8_t> payload;
    payload.reserve(std::size_t(build.brickCount) * kMeshSdfBrickBytesV1);
    std::uint32_t base = 0u;
    for (std::size_t index = 0u; index < assets.size(); ++index) {
        MeshSdfAssetRecordV1 record = assets[index].record;
        for (std::uint32_t mip = 0u; mip < kMeshSdfMipCountV1; ++mip) {
            record.firstBrick[mip] += base;
        }
        std::memcpy(build.section.data() + build.layout.assetRecordOffset + index * sizeof(record), &record, sizeof(record));
        if (!assets[index].bricks.empty()) {
            std::memcpy(build.section.data() + build.layout.brickTableOffset + std::size_t(base) * sizeof(MeshSdfBrickV1),
                        assets[index].bricks.data(), assets[index].bricks.size() * sizeof(MeshSdfBrickV1));
        }
        payload.insert(payload.end(), assets[index].brickData.begin(), assets[index].brickData.end());
        base += std::uint32_t(assets[index].bricks.size());
        std::vector<std::uint8_t>().swap(assets[index].brickData);
    }
    build.pages.resize(header.pageCount);
    for (std::uint32_t page = 0u; page < header.pageCount; ++page) {
        const std::size_t begin = std::size_t(page) * kMeshSdfPageBytesV1;
        const std::size_t end = std::min(payload.size(), begin + kMeshSdfPageBytesV1);
        build.pages[page].assign(payload.begin() + std::ptrdiff_t(begin), payload.begin() + std::ptrdiff_t(end));
    }
    return build;
}

MeshSdfSectionViewV1 ValidateMeshSdfSectionV1(const std::uint8_t* section, std::uint64_t size, std::uint32_t packAssetCount) {
    if (size < kMeshSdfHeaderBytesV1 || size >= kInvalidId) {
        throw std::runtime_error("mesh SDF section extent is invalid");
    }
    MeshSdfSectionHeaderV1 header{};
    std::memcpy(&header, section, sizeof(header));
    if (header.magic != kMeshSdfMagicV1 || header.version != kMeshSdfVersionV1 || header.headerBytes != kMeshSdfHeaderBytesV1 ||
        header.sectionBytes != size || header.assetCount != packAssetCount || header.bricksPerPage != kMeshSdfBricksPerPageV1 ||
        header.brixelMetres != kMeshSdfBrixelMetresV1 || header.mipCount != kMeshSdfMipCountV1 ||
        header.brickBrixels != kMeshSdfBrickBrixelsV1 || header.bandBrixels != kMeshSdfBandBrixelsV1 || header.reserved != 0u ||
        header.pageCount != MeshSdfPageCountV1(header.brickCount)) {
        throw std::runtime_error("mesh SDF section header is invalid");
    }
    const MeshSdfSectionLayoutV1 layout = MeshSdfSectionLayoutForV1(header.assetCount, header.brickCount);
    if (layout.sectionBytes != size || layout.assetRecordOffset != header.assetRecordOffset ||
        layout.brickTableOffset != header.brickTableOffset || layout.pageDirectoryOffset != header.pageDirectoryOffset) {
        throw std::runtime_error("mesh SDF section layout is noncanonical");
    }
    const std::uint64_t assetsEnd = std::uint64_t(layout.assetRecordOffset) + std::uint64_t(header.assetCount) * sizeof(MeshSdfAssetRecordV1);
    const std::uint64_t bricksEnd = std::uint64_t(layout.brickTableOffset) + std::uint64_t(header.brickCount) * sizeof(MeshSdfBrickV1);
    const auto nonzero = [](std::uint8_t value) { return value != 0u; };
    if (std::any_of(section + assetsEnd, section + layout.brickTableOffset, nonzero) ||
        std::any_of(section + bricksEnd, section + layout.pageDirectoryOffset, nonzero)) {
        throw std::runtime_error("mesh SDF section padding is nonzero");
    }
    std::uint64_t running = 0u;
    for (std::uint32_t asset = 0u; asset < header.assetCount; ++asset) {
        MeshSdfAssetRecordV1 record{};
        std::memcpy(&record, section + layout.assetRecordOffset + std::size_t(asset) * sizeof(record), sizeof(record));
        if ((record.flags & ~std::uint32_t(kMeshSdfAssetKnownFlags)) != 0u || !std::isfinite(record.origin[0]) ||
            !std::isfinite(record.origin[1]) || !std::isfinite(record.origin[2]) || record.reserved != 0u ||
            !(record.brixelSize > 0.0f) || !std::isfinite(record.brixelSize)) {
            throw std::runtime_error("mesh SDF asset record is invalid");
        }
        for (std::uint32_t mip = 0u; mip < kMeshSdfMipCountV1; ++mip) {
            const std::uint16_t* dims = record.gridBricks[mip];
            if (record.firstBrick[mip] != running ||
                (record.brickCount[mip] != 0u && (dims[0] == 0u || dims[1] == 0u || dims[2] == 0u))) {
                throw std::runtime_error("mesh SDF asset brick range is invalid");
            }
            std::uint64_t previousKey = 0u;
            for (std::uint32_t local = 0u; local < record.brickCount[mip]; ++local) {
                const std::uint64_t index = running + local;
                if (index >= header.brickCount) {
                    throw std::runtime_error("mesh SDF asset brick range escapes the brick table");
                }
                MeshSdfBrickV1 brick{};
                std::memcpy(&brick, section + layout.brickTableOffset + std::size_t(index) * sizeof(brick), sizeof(brick));
                if (brick.mip != mip || brick.reserved != 0u || brick.coord[0] >= dims[0] || brick.coord[1] >= dims[1] ||
                    brick.coord[2] >= dims[2]) {
                    throw std::runtime_error("mesh SDF brick record is invalid");
                }
                const std::uint64_t key = (std::uint64_t(brick.coord[2]) * dims[1] + brick.coord[1]) * dims[0] + brick.coord[0];
                if (local != 0u && key <= previousKey) {
                    throw std::runtime_error("mesh SDF bricks are not strictly ordered");
                }
                previousKey = key;
            }
            running += record.brickCount[mip];
        }
    }
    if (running != header.brickCount) {
        throw std::runtime_error("mesh SDF bricks are not owned by exactly one asset");
    }
    return {header.brickCount, header.pageCount, layout.pageDirectoryOffset};
}

}  // namespace eengine::asset

