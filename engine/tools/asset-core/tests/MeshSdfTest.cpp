// Mesh SDF oracle (GI P2-1). Built and run by engine/tests/contract/mesh-sdf-format.test.mjs.
//
// 1. Accuracy: every brick of every mip of small meshes is recomputed with an independent
//    brute-force distance (plane projection + edge distances) and compared sample by sample;
//    the stored brick set must equal the set of bricks with any sample inside the band.
// 2. Determinism: 1 and 3 threads give identical records, bricks and samples.
// 3. Section contract: the serialized section validates; corrupted copies are rejected.
// 4. Writes <out>/mesh-sdf-section.bin and <out>/mesh-sdf-payload.bin for the TS reader and
//    prints a JSON summary with probe samples. Pages are recorded raw (codec 0) back to back from offset 0
//    of the payload file, with the same 64-byte block record the pack writer uses.
#include "eengine_asset/Hash.h"
#include "eengine_asset/MeshSdf.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <stdexcept>
#include <string>
#include <vector>

using namespace eengine::asset;

namespace {

int failures = 0;

void Check(bool condition, const char* what) {
    if (!condition) {
        std::fprintf(stderr, "FAIL: %s\n", what);
        ++failures;
    }
}

struct P {
    double x, y, z;
};

P Sub(P a, P b) { return {a.x - b.x, a.y - b.y, a.z - b.z}; }
double Dot(P a, P b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
P Cross(P a, P b) { return {a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x}; }

double SegmentDistance(P p, P a, P b) {
    const P ab = Sub(b, a);
    const double l2 = Dot(ab, ab);
    const double t = l2 > 0.0 ? std::clamp(Dot(Sub(p, a), ab) / l2, 0.0, 1.0) : 0.0;
    const P q{a.x + ab.x * t - p.x, a.y + ab.y * t - p.y, a.z + ab.z * t - p.z};
    return std::sqrt(Dot(q, q));
}

/** Independent of MeshSdf.cpp: plane projection when it falls inside, otherwise the closest edge. */
double TriangleDistance(P p, P a, P b, P c) {
    const double edges = std::min({SegmentDistance(p, a, b), SegmentDistance(p, b, c), SegmentDistance(p, c, a)});
    const P n = Cross(Sub(b, a), Sub(c, a));
    const double n2 = Dot(n, n);
    if (n2 <= 1e-24) {
        return edges;
    }
    const double plane = Dot(Sub(p, a), n) / std::sqrt(n2);
    const P q{p.x - n.x * plane / std::sqrt(n2), p.y - n.y * plane / std::sqrt(n2), p.z - n.z * plane / std::sqrt(n2)};
    const double s0 = Dot(Cross(Sub(b, a), Sub(q, a)), n);
    const double s1 = Dot(Cross(Sub(c, b), Sub(q, b)), n);
    const double s2 = Dot(Cross(Sub(a, c), Sub(q, c)), n);
    if ((s0 >= 0.0 && s1 >= 0.0 && s2 >= 0.0) || (s0 <= 0.0 && s1 <= 0.0 && s2 <= 0.0)) {
        return std::min(edges, std::fabs(plane));
    }
    return edges;
}

double SoupDistance(const MeshSdfTriangleSoupV1& soup, P p) {
    double best = 1e300;
    for (std::size_t t = 0u; t < soup.indices.size(); t += 3u) {
        P corner[3];
        for (int c = 0; c < 3; ++c) {
            const float* v = soup.positions.data() + std::size_t(soup.indices[t + c]) * 3u;
            corner[c] = {v[0], v[1], v[2]};
        }
        best = std::min(best, TriangleDistance(p, corner[0], corner[1], corner[2]));
    }
    return best;
}

MeshSdfTriangleSoupV1 Cube() {
    MeshSdfTriangleSoupV1 soup;
    for (int i = 0; i < 8; ++i) {
        soup.positions.push_back(float(i & 1));
        soup.positions.push_back(float((i >> 1) & 1));
        soup.positions.push_back(float((i >> 2) & 1));
    }
    const std::uint32_t faces[6][4] = {{0, 1, 3, 2}, {4, 6, 7, 5}, {0, 4, 5, 1}, {2, 3, 7, 6}, {0, 2, 6, 4}, {1, 5, 7, 3}};
    for (const auto& f : faces) {
        soup.indices.insert(soup.indices.end(), {f[0], f[1], f[2], f[0], f[2], f[3]});
    }
    // A degenerate sliver on an edge must neither throw nor change any distance.
    soup.indices.insert(soup.indices.end(), {0u, 1u, 1u});
    return soup;
}

MeshSdfTriangleSoupV1 Quad() {
    MeshSdfTriangleSoupV1 soup;
    soup.positions = {2.0f, 0.25f, -1.0f, 3.3f, 0.25f, -1.0f, 3.3f, 0.25f, 0.2f, 2.0f, 0.25f, 0.2f};
    soup.indices = {0u, 1u, 2u, 0u, 2u, 3u};
    soup.flags = kMeshSdfAssetMaskExcluded;
    return soup;
}

/** Brute-force every brick of every mip; returns bricks checked. */
std::size_t CheckAgainstBruteForce(const MeshSdfTriangleSoupV1& soup, const MeshSdfAssetV1& sdf, const char* name) {
    std::size_t checked = 0u;
    for (std::uint32_t mip = 0u; mip < kMeshSdfMipCountV1; ++mip) {
        const double h = MeshSdfMipBrixelMetresV1(sdf.record.brixelSize, mip);
        const double band = h * kMeshSdfBandBrixelsV1;
        const auto* dims = sdf.record.gridBricks[mip];
        std::size_t stored = sdf.record.firstBrick[mip];
        const std::size_t storedEnd = stored + sdf.record.brickCount[mip];
        for (std::uint32_t bz = 0u; bz < dims[2]; ++bz) {
            for (std::uint32_t by = 0u; by < dims[1]; ++by) {
                for (std::uint32_t bx = 0u; bx < dims[0]; ++bx) {
                    std::uint8_t reference[kMeshSdfBrickBytesV1];
                    bool inside = false;
                    for (std::uint32_t k = 0u; k < 8u; ++k) {
                        for (std::uint32_t j = 0u; j < 8u; ++j) {
                            for (std::uint32_t i = 0u; i < 8u; ++i) {
                                const P p{sdf.record.origin[0] + double(bx * 7u + i) * h, sdf.record.origin[1] + double(by * 7u + j) * h,
                                          sdf.record.origin[2] + double(bz * 7u + k) * h};
                                const std::uint8_t q = QuantizeMeshSdfDistanceV1(SoupDistance(soup, p), band);
                                reference[(k * 8u + j) * 8u + i] = q;
                                inside = inside || q < 254u;
                            }
                        }
                    }
                    const bool isStored = stored < storedEnd && sdf.bricks[stored].coord[0] == bx &&
                        sdf.bricks[stored].coord[1] == by && sdf.bricks[stored].coord[2] == bz;
                    if (inside && !isStored) {
                        std::fprintf(stderr, "%s mip %u brick %u %u %u missing\n", name, mip, bx, by, bz);
                        ++failures;
                    }
                    if (isStored) {
                        const std::uint8_t* samples = sdf.brickData.data() + stored * kMeshSdfBrickBytesV1;
                        int worst = 0;
                        for (std::uint32_t s = 0u; s < kMeshSdfBrickBytesV1; ++s) {
                            worst = std::max(worst, std::abs(int(samples[s]) - int(reference[s])));
                        }
                        // Floor quantization of two distance algorithms may straddle one step.
                        if (worst > 1) {
                            std::fprintf(stderr, "%s mip %u brick %u %u %u differs by %d steps\n", name, mip, bx, by, bz, worst);
                            ++failures;
                        }
                        ++stored;
                        ++checked;
                    }
                }
            }
        }
        Check(stored == storedEnd, "stored bricks are all visited in grid order");
    }
    return checked;
}

std::uint8_t Probe(const MeshSdfAssetV1& sdf, std::uint32_t mip, std::uint32_t nx, std::uint32_t ny, std::uint32_t nz) {
    // Global sample index n -> brick n / 7 (border samples belong to the lower brick too; take the upper).
    const std::uint32_t b[3] = {nx / 7u, ny / 7u, nz / 7u};
    const std::uint32_t s[3] = {nx % 7u, ny % 7u, nz % 7u};
    for (std::uint32_t i = 0u; i < sdf.record.brickCount[mip]; ++i) {
        const std::size_t index = sdf.record.firstBrick[mip] + i;
        const MeshSdfBrickV1& brick = sdf.bricks[index];
        if (brick.coord[0] == b[0] && brick.coord[1] == b[1] && brick.coord[2] == b[2]) {
            return sdf.brickData[index * kMeshSdfBrickBytesV1 + (s[2] * 8u + s[1]) * 8u + s[0]];
        }
    }
    return 255u;
}

bool Throws(std::vector<std::uint8_t> bytes, std::uint32_t assets) {
    try {
        ValidateMeshSdfSectionV1(bytes.data(), bytes.size(), assets);
    } catch (const std::exception&) {
        return true;
    }
    return false;
}

void Write(const std::string& path, const std::vector<std::uint8_t>& bytes) {
    std::ofstream file(path, std::ios::binary);
    file.write(reinterpret_cast<const char*>(bytes.data()), std::streamsize(bytes.size()));
    if (!file) {
        throw std::runtime_error("cannot write " + path);
    }
}

}  // namespace

int main(int argc, char** argv) {
    if (argc != 2) {
        std::fprintf(stderr, "usage: mesh-sdf-oracle <out-dir>\n");
        return 2;
    }
    try {
        Check(QuantizeMeshSdfDistanceV1(0.0, 0.4) == 0u, "zero distance quantizes to 0");
        Check(QuantizeMeshSdfDistanceV1(0.4, 0.4) == 255u, "band distance quantizes to 255");
        Check(QuantizeMeshSdfDistanceV1(0.3999999, 0.4) == 254u, "just inside the band stays below 255");
        for (double d = 0.0; d < 0.4; d += 0.0037) {
            const double decoded = DecodeMeshSdfDistanceV1(QuantizeMeshSdfDistanceV1(d, 0.4), 0.4);
            Check(decoded <= d + 1e-12 && d - decoded < 0.4 / 255.0 + 1e-12, "decoded distance is a tight lower bound");
        }

        const MeshSdfTriangleSoupV1 cube = Cube();
        const MeshSdfTriangleSoupV1 quad = Quad();
        const MeshSdfTriangleSoupV1 empty;
        Check(MaxLinearScaleV1({0.008f, 0, 0, 0, 0, 0.008f, 0, 0, 0, 0, 0.008f, 0, 1, 2, 3, 1}) == double(0.008f), "uniform scale");
        Check(MaxLinearScaleV1({0, 2, 0, 0, -3, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}) == 3.0, "largest rotated axis");
        Check(MeshSdfAssetBrixelSizeV1(1.0) == kMeshSdfBrixelMetresV1, "unit scale keeps 0.1 asset units");
        Check(MeshSdfAssetBrixelSizeV1(0.008) == float(0.1 / 0.008), "centimetre-like asset gets 12.5 asset units");
        const float unit = MeshSdfAssetBrixelSizeV1(1.0);
        MeshSdfAssetV1 cubeSdf = BuildMeshSdfAssetV1(cube, unit, 1u);
        MeshSdfAssetV1 quadSdf = BuildMeshSdfAssetV1(quad, unit, 1u);
        MeshSdfAssetV1 emptySdf = BuildMeshSdfAssetV1(empty, unit, 1u);
        const MeshSdfAssetV1 cubeThreaded = BuildMeshSdfAssetV1(cube, unit, 3u);
        // The same cube placed at scale 0.5: h doubles in asset units, so the brick grid is coarser.
        const MeshSdfAssetV1 halfScaleCube = BuildMeshSdfAssetV1(cube, MeshSdfAssetBrixelSizeV1(0.5), 2u);
        Check(std::memcmp(&cubeSdf.record, &cubeThreaded.record, sizeof(cubeSdf.record)) == 0 &&
                  cubeSdf.bricks.size() == cubeThreaded.bricks.size() &&
                  std::memcmp(cubeSdf.bricks.data(), cubeThreaded.bricks.data(), cubeSdf.bricks.size() * sizeof(MeshSdfBrickV1)) == 0 &&
                  cubeSdf.brickData == cubeThreaded.brickData,
              "thread count does not change the result");

        const std::size_t cubeChecked = CheckAgainstBruteForce(cube, cubeSdf, "cube");
        const std::size_t quadChecked = CheckAgainstBruteForce(quad, quadSdf, "quad");
        const std::size_t halfChecked = CheckAgainstBruteForce(cube, halfScaleCube, "half-scale cube");
        Check(halfScaleCube.record.brixelSize == 0.2f && halfScaleCube.record.brickCount[0] < cubeSdf.record.brickCount[0],
              "coarser asset h stores fewer bricks");
        Check(cubeChecked > 0u && quadChecked > 0u, "meshes produce bricks");
        Check(emptySdf.bricks.empty() && emptySdf.record.brickCount[0] == 0u, "empty soup produces no bricks");
        Check(quadSdf.record.flags == kMeshSdfAssetMaskExcluded, "soup flags reach the record");

        // Analytic probes on the cube, mip 0 (h = 0.1, band = 0.4, origin = -1.6):
        // sample n sits at -1.6 + 0.1 n. (0.5, 0.5, 1.2) -> n = (21, 21, 28), d = 0.2 -> 127.
        // (0.5, 0.5, 0.5) -> n = (21, 21, 21), d = 0.5 -> outside the band.
        const std::uint8_t probeAbove = Probe(cubeSdf, 0u, 21u, 21u, 28u);
        const std::uint8_t probeCentre = Probe(cubeSdf, 0u, 21u, 21u, 21u);
        Check(probeAbove >= 126u && probeAbove <= 127u, "probe 0.2 m above the top face");
        Check(probeCentre == 255u, "cube centre is outside the band");

        // Oversized asset (30 km x 30 km ground plane, like sky-atmosphere): must auto-coarsen
        // its per-asset brixelSize by a power of two so bricks fit kMeshSdfTargetAssetBricksV1,
        // stay deterministic across thread counts, and keep valid distances/section layout.
        {
            MeshSdfTriangleSoupV1 horizon;
            const float extent = 15000.0f;
            horizon.positions = {-extent, 0.0f, -extent, extent, 0.0f, -extent, extent, 0.0f, extent, -extent, 0.0f, extent};
            horizon.indices = {0u, 2u, 1u, 0u, 3u, 2u};
            const MeshSdfAssetV1 horizon1 = BuildMeshSdfAssetV1(horizon, unit, 1u);
            const MeshSdfAssetV1 horizon3 = BuildMeshSdfAssetV1(horizon, unit, 3u);
            Check(horizon1.record.brixelSize > unit, "oversized asset coarsens brixelSize");
            const double ratio = double(horizon1.record.brixelSize) / double(unit);
            const double exponent = std::log2(ratio);
            Check(std::fabs(exponent - std::round(exponent)) < 1e-6, "coarsened brixelSize is a power-of-two multiple");
            Check(!horizon1.bricks.empty() && horizon1.bricks.size() <= kMeshSdfTargetAssetBricksV1,
                  "oversized asset fits target brick budget");
            for (std::uint32_t mip = 0u; mip < kMeshSdfMipCountV1; ++mip) {
                const std::uint64_t volume = std::uint64_t(horizon1.record.gridBricks[mip][0]) *
                    horizon1.record.gridBricks[mip][1] * horizon1.record.gridBricks[mip][2];
                Check(volume <= 0xffffffffull, "oversized asset mip grid volume fits u32");
            }
            Check(std::memcmp(&horizon1.record, &horizon3.record, sizeof(horizon1.record)) == 0 &&
                      horizon1.bricks.size() == horizon3.bricks.size() &&
                      std::memcmp(horizon1.bricks.data(), horizon3.bricks.data(), horizon1.bricks.size() * sizeof(MeshSdfBrickV1)) == 0 &&
                      horizon1.brickData == horizon3.brickData,
                  "oversized asset auto-coarsening is deterministic across thread counts");
            // Verify a sample right above the centre of the plane decodes to its true height within band/255.
            const double h0 = double(horizon1.record.brixelSize);
            const double band0 = h0 * kMeshSdfBandBrixelsV1;
            const std::uint32_t nx = std::uint32_t(std::llround((0.0 - double(horizon1.record.origin[0])) / h0));
            const std::uint32_t ny = std::uint32_t(std::llround((2.0 * h0 - double(horizon1.record.origin[1])) / h0));
            const std::uint32_t nz = std::uint32_t(std::llround((0.0 - double(horizon1.record.origin[2])) / h0));
            const double py = double(horizon1.record.origin[1]) + double(ny) * h0;
            const double decoded = DecodeMeshSdfDistanceV1(Probe(horizon1, 0u, nx, ny, nz), band0);
            Check(decoded <= std::fabs(py) + 1e-6 && std::fabs(py) - decoded <= band0 / 255.0 + 1e-6,
                  "oversized asset probe decodes accurate distance");
            std::vector<MeshSdfAssetV1> one{horizon1};
            MeshSdfSectionV1 sec = SerializeMeshSdfSectionV1(one);
            const MeshSdfSectionViewV1 secView = ValidateMeshSdfSectionV1(sec.section.data(), sec.section.size(), 1u);
            Check(secView.brickCount == horizon1.bricks.size(), "oversized asset section validates");
        }

        std::vector<MeshSdfAssetV1> assets;
        assets.push_back(cubeSdf);
        assets.push_back(emptySdf);
        assets.push_back(quadSdf);
        MeshSdfSectionV1 section = SerializeMeshSdfSectionV1(assets);
        const MeshSdfSectionViewV1 view = ValidateMeshSdfSectionV1(section.section.data(), section.section.size(), 3u);
        Check(view.brickCount == cubeSdf.bricks.size() + quadSdf.bricks.size(), "section owns every brick");
        Check(view.pageCount == section.pages.size(), "section page count");
        Check(Throws(section.section, 2u), "asset count mismatch is rejected");
        {
            auto bad = section.section;
            bad[0] ^= 1u;
            Check(Throws(bad, 3u), "bad magic is rejected");
        }
        if (section.layout.brickTableOffset > section.layout.assetRecordOffset + 3u * 64u) {
            auto bad = section.section;
            bad[section.layout.brickTableOffset - 1u] = 1u;
            Check(Throws(bad, 3u), "nonzero padding is rejected");
        }
        if (cubeSdf.record.brickCount[0] >= 2u) {
            auto bad = section.section;
            std::swap_ranges(bad.begin() + section.layout.brickTableOffset, bad.begin() + section.layout.brickTableOffset + 8,
                             bad.begin() + section.layout.brickTableOffset + 8);
            Check(Throws(bad, 3u), "unordered bricks are rejected");
        }
        {
            auto bad = section.section;
            bad[section.layout.assetRecordOffset + 64u + 16u] ^= 1u; // asset 1 firstBrick[0]
            Check(Throws(bad, 3u), "a broken brick range is rejected");
        }

        std::vector<std::uint8_t> payload;
        for (std::size_t page = 0u; page < section.pages.size(); ++page) {
            const auto& bytes = section.pages[page];
            std::uint8_t* record = section.section.data() + section.layout.pageDirectoryOffset + page * kAssetBlockRecordBytes;
            const Hash256 digest = Sha256(bytes);
            const std::uint64_t offset = payload.size();
            const std::uint32_t words[8] = {std::uint32_t(offset), std::uint32_t(offset >> 32u), std::uint32_t(bytes.size()),
                                            std::uint32_t(bytes.size()), 0u, Crc32(bytes.data(), bytes.size()),
                                            kAssetBlockKindMeshSdf, std::uint32_t(page)};
            std::memcpy(record, digest.data(), digest.size());
            std::memcpy(record + 32u, words, sizeof(words));
            payload.insert(payload.end(), bytes.begin(), bytes.end());
        }
        ValidateMeshSdfSectionV1(section.section.data(), section.section.size(), 3u);
        const std::string out = argv[1];
        Write(out + "/mesh-sdf-section.bin", section.section);
        Write(out + "/mesh-sdf-payload.bin", payload);

        std::printf("{\"cubeBricks\":[%u,%u,%u],\"quadBricks\":[%u,%u,%u],\"cubeOrigin\":[%.9g,%.9g,%.9g],\"cubeBrixel\":%.9g,"
                    "\"cubeGrid0\":[%u,%u,%u],\"probeAbove\":%u,\"probeCentre\":%u,\"pages\":%zu,\"checked\":%zu,\"failures\":%d}\n",
                    cubeSdf.record.brickCount[0], cubeSdf.record.brickCount[1], cubeSdf.record.brickCount[2],
                    quadSdf.record.brickCount[0], quadSdf.record.brickCount[1], quadSdf.record.brickCount[2],
                    double(cubeSdf.record.origin[0]), double(cubeSdf.record.origin[1]), double(cubeSdf.record.origin[2]),
                    double(cubeSdf.record.brixelSize),
                    cubeSdf.record.gridBricks[0][0], cubeSdf.record.gridBricks[0][1], cubeSdf.record.gridBricks[0][2],
                    probeAbove, probeCentre, section.pages.size(), cubeChecked + quadChecked + halfChecked, failures);
    } catch (const std::exception& error) {
        std::fprintf(stderr, "error: %s\n", error.what());
        return 3;
    }
    return failures == 0 ? 0 : 1;
}
