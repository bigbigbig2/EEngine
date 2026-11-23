// Vegetation part split (§5.5) and assembly coarse layer (§5.6).
// Contract: docs/design/eengine-vegetation-implementation-2026-11.md; header AssemblyCook.h.
#include "eengine_asset/AssemblyCook.h"
#include "eengine_asset/CanonicalGeometry.h"

#include "meshoptimizer.h"

#include <algorithm>
#include <cfloat>
#include <chrono>
#include <cmath>
#include <cstring>
#include <map>
#include <sstream>
#include <stdexcept>
#include <unordered_map>

namespace eengine::asset {
namespace {

using Affine = std::array<float, 12>;  // column-major 3x4: element (row r, column c) at c * 3 + r

/** Errors and radii must stay conservative when narrowed to f32. */
float RoundUpToFloat(double value) {
    float f = float(value);
    if (double(f) < value) f = std::nextafter(f, FLT_MAX);
    return f;
}

double MaxScale(const Affine& m) {
    double s = 0.0;
    for (int c = 0; c < 3; ++c) s = std::max(s, std::sqrt(double(m[c * 3]) * m[c * 3] + double(m[c * 3 + 1]) * m[c * 3 + 1] + double(m[c * 3 + 2]) * m[c * 3 + 2]));
    return s;
}

void TransformPoint(const Affine& m, const float* p, float* out) {
    for (int r = 0; r < 3; ++r)
        out[r] = float(double(m[r]) * p[0] + double(m[3 + r]) * p[1] + double(m[6 + r]) * p[2] + double(m[9 + r]));
}

/** Inverse-transpose of the linear part, for normals. */
std::array<double, 9> NormalMatrix(const Affine& m) {
    const double a = m[0], b = m[3], c = m[6], d = m[1], e = m[4], f = m[7], g = m[2], h = m[5], i = m[8];
    const double det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    if (!std::isfinite(det) || std::abs(det) < 1e-30) throw std::runtime_error("Part transform is singular");
    // cofactor matrix / det == inverse transpose, row-major
    return {(e * i - f * h) / det, (f * g - d * i) / det, (d * h - e * g) / det,
            (c * h - b * i) / det, (a * i - c * g) / det, (b * g - a * h) / det,
            (b * f - c * e) / det, (c * d - a * f) / det, (a * e - b * d) / det};
}

CanonicalVertex TransformVertex(const Affine& m, const std::array<double, 9>& n, const CanonicalVertex& v) {
    CanonicalVertex out = v;
    TransformPoint(m, v.position, out.position);
    const auto normalize = [](double* x, float* dst, const float* fallback) {
        const double len = std::sqrt(x[0] * x[0] + x[1] * x[1] + x[2] * x[2]);
        if (len > 1e-30) for (int k = 0; k < 3; ++k) dst[k] = float(x[k] / len);
        else std::copy_n(fallback, 3, dst);
    };
    double nn[3], tt[3];
    for (int r = 0; r < 3; ++r) {
        nn[r] = n[r * 3] * v.normal[0] + n[r * 3 + 1] * v.normal[1] + n[r * 3 + 2] * v.normal[2];
        tt[r] = double(m[r]) * v.tangent[0] + double(m[3 + r]) * v.tangent[1] + double(m[6 + r]) * v.tangent[2];
    }
    normalize(nn, out.normal, v.normal);
    normalize(tt, out.tangent, v.tangent);
    // Mirroring flips the bitangent handedness.
    const double det = double(m[0]) * (double(m[4]) * m[8] - double(m[7]) * m[5]) - double(m[3]) * (double(m[1]) * m[8] - double(m[7]) * m[2]) +
                       double(m[6]) * (double(m[1]) * m[5] - double(m[4]) * m[2]);
    if (det < 0.0) out.tangent[3] = -v.tangent[3];
    return out;
}

std::uint64_t Triangles(const CanonicalGeometryAsset& asset) {
    std::uint64_t n = 0u;
    for (const auto& d : asset.domains) n += d.indices.size() / 3u;
    return n;
}

std::uint64_t Morton3(std::uint32_t x, std::uint32_t y, std::uint32_t z) {
    const auto spread = [](std::uint64_t v) {
        v &= 0x1fffffu;
        v = (v | v << 32u) & 0x1f00000000ffffull;
        v = (v | v << 16u) & 0x1f0000ff0000ffull;
        v = (v | v << 8u) & 0x100f00f00f00f00full;
        v = (v | v << 4u) & 0x10c30c30c30c30c3ull;
        v = (v | v << 2u) & 0x1249249249249249ull;
        return v;
    };
    return spread(x) | spread(y) << 1u | spread(z) << 2u;
}

struct Box {
    float min[3]{FLT_MAX, FLT_MAX, FLT_MAX};
    float max[3]{-FLT_MAX, -FLT_MAX, -FLT_MAX};
    void Add(const float* p) { for (int k = 0; k < 3; ++k) { min[k] = std::min(min[k], p[k]); max[k] = std::max(max[k], p[k]); } }
    void Add(const Box& b) { Add(b.min); Add(b.max); }
    double Diameter() const {
        double s = 0.0;
        for (int k = 0; k < 3; ++k) s += double(max[k] - min[k]) * (max[k] - min[k]);
        return std::sqrt(s);
    }
};

Box TransformedBox(const Affine& m, const float* bmin, const float* bmax) {
    Box box;
    for (int corner = 0; corner < 8; ++corner) {
        const float p[3] = {corner & 1 ? bmax[0] : bmin[0], corner & 2 ? bmax[1] : bmin[1], corner & 4 ? bmax[2] : bmin[2]};
        float q[3];
        TransformPoint(m, p, q);
        box.Add(q);
    }
    return box;
}

/** Welds the terminal clusters of one part into one vertex list (exact bytes), keeping cluster lists. */
struct WeldedPart {
    std::vector<CanonicalVertex> vertices;
    std::vector<std::vector<std::uint32_t>> clusters;
    float error = 0.0f;
    std::uint32_t meshletFlags = 0u;
    std::uint16_t attributeMask = 0u;
};

WeldedPart Weld(const TerminalDomainCaptureV5& terminal) {
    WeldedPart part;
    part.error = terminal.maxOwnError;
    part.meshletFlags = terminal.meshletFlags;
    part.attributeMask = terminal.attributeMask;
    std::map<std::array<std::uint32_t, sizeof(CanonicalVertex) / 4>, std::uint32_t> lookup;
    for (const auto& cluster : terminal.clusters) {
        std::vector<std::uint32_t> indices;
        indices.reserve(cluster.indices.size());
        for (const auto index : cluster.indices) {
            std::array<std::uint32_t, sizeof(CanonicalVertex) / 4> key{};
            std::memcpy(key.data(), &cluster.vertices.at(index), sizeof(CanonicalVertex));
            auto [it, inserted] = lookup.try_emplace(key, std::uint32_t(part.vertices.size()));
            if (inserted) part.vertices.push_back(cluster.vertices[index]);
            indices.push_back(it->second);
        }
        part.clusters.push_back(std::move(indices));
    }
    return part;
}

/** Coarse-layer mode: cardify the terminal geometry at the part's own error, then re-cluster. */
WeldedPart CardifyTerminal(const WeldedPart& source, const CoverageImageV5& image, const GeometryCookRecipeV4& recipe,
                           std::uint32_t threads, CardifyReportV5& report) {
    MaterialDomain domain;
    domain.meshletFlags = source.meshletFlags;
    domain.attributeMask = source.attributeMask;
    domain.vertices = source.vertices;
    for (const auto& c : source.clusters) domain.indices.insert(domain.indices.end(), c.begin(), c.end());
    CardifySettingsV5 settings;
    settings.threads = threads;
    settings.iouSampleTriangles = 512u;
    settings.worldToleranceMetres = source.error;           // contour error never exceeds the part's own error
    settings.worldMinAreaMetres2 = double(source.error) * source.error * 4.0;
    // A sparse card (low coverage, small components) can lose every component at the part's
    // error; every part instance still needs a level-0 cluster, so halve the tolerance and the
    // minimum area until something survives (decision log M1-6).
    CardifyReportV5 local;
    const MaterialDomain original = domain;
    for (std::uint32_t attempt = 0u;; ++attempt) {
        try {
            local = {};
            CardifyDomainV5(domain, image, settings, local);
            break;
        } catch (const std::runtime_error& error) {
            if (std::string(error.what()).find("removed every triangle") == std::string::npos || attempt >= 12u) throw;
            domain = original;
            settings.worldToleranceMetres *= 0.5;
            settings.worldMinAreaMetres2 *= 0.25;
            if (attempt >= 8u) { settings.worldToleranceMetres = 0.0; settings.worldMinAreaMetres2 = 0.0; settings.minAreaTexels *= 0.25; }
        }
    }
    WeldedPart out;
    out.meshletFlags = domain.meshletFlags;
    out.attributeMask = domain.attributeMask;
    out.vertices = std::move(domain.vertices);
    out.error = RoundUpToFloat(double(source.error) + local.effectiveToleranceTexels * local.texelWorldMetres);
    // Re-cluster into meshlets of the recipe size.
    const std::size_t maxMeshlets = meshopt_buildMeshletsBound(domain.indices.size(), recipe.meshletMaxVertices, recipe.meshletMaxTriangles);
    std::vector<meshopt_Meshlet> meshlets(maxMeshlets);
    std::vector<unsigned int> meshletVertices(domain.indices.size());
    std::vector<unsigned char> meshletTriangles(domain.indices.size());
    const std::size_t count = meshopt_buildMeshlets(meshlets.data(), meshletVertices.data(), meshletTriangles.data(), domain.indices.data(),
        domain.indices.size(), out.vertices.front().position, out.vertices.size(), sizeof(CanonicalVertex),
        recipe.meshletMaxVertices, recipe.meshletMaxTriangles, 0.0f);
    for (std::size_t i = 0u; i < count; ++i) {
        const auto& m = meshlets[i];
        std::vector<std::uint32_t> indices;
        for (std::uint32_t t = 0u; t < m.triangle_count * 3u; ++t)
            indices.push_back(meshletVertices[m.vertex_offset + meshletTriangles[m.triangle_offset + t]]);
        out.clusters.push_back(std::move(indices));
    }
    report.iou = report.sourceTriangles == 0u ? local.iou : std::min(report.iou, local.iou);
    report.sourceTriangles += local.sourceTriangles;
    report.outputTriangles += local.outputTriangles;
    report.uniqueUvTriangles += local.uniqueUvTriangles;
    report.wallMilliseconds += local.wallMilliseconds;
    return out;
}

}  // namespace

AssemblyPartSplitV5 SplitAssemblyPartsV5(const std::vector<const CanonicalGeometryAsset*>& assets,
                                         const std::vector<AssemblyComponentV5>& components,
                                         double plantSizeMetres, const AssemblyPartSplitSettingsV5& settings) {
    AssemblyPartSplitV5 split;
    std::unordered_map<std::uint32_t, std::uint32_t> passthrough;
    struct Small { std::size_t component; Box box; std::uint64_t triangles; std::uint64_t code = 0u; };
    std::vector<Small> small;
    Box all;
    for (std::size_t i = 0u; i < components.size(); ++i) {
        const auto& c = components[i];
        const auto* asset = assets.at(c.asset);
        if (asset->domains.size() != 1u) throw std::runtime_error("Assembly part asset must have one material domain");
        const auto triangles = Triangles(*asset);
        if (triangles >= settings.minPartTriangles) {
            auto [it, inserted] = passthrough.try_emplace(c.asset, std::uint32_t(split.parts.size()));
            if (inserted) split.parts.push_back({c.asset, {}});
            split.instances.push_back({it->second, c.transform});
            continue;
        }
        const Box box = TransformedBox(c.transform, asset->boundsMin, asset->boundsMax);
        all.Add(box);
        small.push_back({i, box, triangles});
    }
    if (!small.empty()) {
        for (auto& s : small) {
            std::uint32_t q[3];
            for (int k = 0; k < 3; ++k) {
                const double extent = std::max(1e-9, double(all.max[k] - all.min[k]));
                const double centre = 0.5 * (double(s.box.min[k]) + s.box.max[k]);
                q[k] = std::uint32_t(std::clamp((centre - all.min[k]) / extent, 0.0, 1.0) * double(0x1fffff));
            }
            s.code = Morton3(q[0], q[1], q[2]);
        }
        std::stable_sort(small.begin(), small.end(), [](const Small& a, const Small& b) { return a.code < b.code; });
        const double maxDiameter = settings.maxMergeDiameterFraction * plantSizeMetres;
        std::vector<std::vector<std::size_t>> buckets;
        std::vector<std::size_t> current;
        Box currentBox;
        std::uint64_t currentTriangles = 0u;
        for (const auto& s : small) {
            Box grown = currentBox;
            grown.Add(s.box);
            if (!current.empty() && (currentTriangles >= settings.minPartTriangles || grown.Diameter() > maxDiameter)) {
                buckets.push_back(std::move(current));
                current.clear();
                currentBox = Box{};
                currentTriangles = 0u;
                grown = s.box;
            }
            current.push_back(s.component);
            currentBox = grown;
            currentTriangles += s.triangles;
        }
        if (!current.empty()) buckets.push_back(std::move(current));
        const Affine identity{1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0};
        for (const auto& bucket : buckets) {
            if (bucket.size() == 1u) {  // nothing to merge with: stays an instance of its own asset
                const auto& c = components[bucket[0]];
                auto [it, inserted] = passthrough.try_emplace(c.asset, std::uint32_t(split.parts.size()));
                if (inserted) split.parts.push_back({c.asset, {}});
                split.instances.push_back({it->second, c.transform});
                continue;
            }
            AssemblyPartSplitV5::Part part;
            MaterialDomain merged;
            bool first = true;
            for (const auto index : bucket) {
                const auto& c = components[index];
                const auto& domain = assets[c.asset]->domains[0];
                if (first) {
                    merged.materialId = domain.materialId;
                    merged.meshletFlags = domain.meshletFlags;
                    merged.attributeMask = domain.attributeMask;
                    merged.generatedAttributeMask = domain.generatedAttributeMask;
                    merged.emissionMask = domain.emissionMask;
                    merged.normalUvSet = domain.normalUvSet;
                    std::copy_n(domain.uvWeights, 4, merged.uvWeights);
                    first = false;
                } else if (domain.meshletFlags != merged.meshletFlags || domain.attributeMask != merged.attributeMask) {
                    throw std::runtime_error("Merged assembly components disagree on material flags or attributes");
                }
                const auto normal = NormalMatrix(c.transform);
                const auto base = std::uint32_t(merged.vertices.size());
                for (const auto& v : domain.vertices) merged.vertices.push_back(TransformVertex(c.transform, normal, v));
                for (const auto i : domain.indices) merged.indices.push_back(base + i);
                if (!domain.boundaryLocks.empty() || !merged.boundaryLocks.empty()) {
                    merged.boundaryLocks.resize(base, 0u);
                    if (domain.boundaryLocks.empty()) merged.boundaryLocks.resize(merged.vertices.size(), 0u);
                    else merged.boundaryLocks.insert(merged.boundaryLocks.end(), domain.boundaryLocks.begin(), domain.boundaryLocks.end());
                }
                split.mergedComponents++;
            }
            part.merged.sourceName = "assembly-merged-part";
            part.merged.domains.push_back(std::move(merged));
            FinalizeCanonicalGeometryAssetV4(part.merged);
            const auto id = std::uint32_t(split.parts.size());
            split.parts.push_back(std::move(part));
            split.instances.push_back({id, identity});
        }
    }
    if (split.instances.size() > settings.maxPartInstances)
        throw std::runtime_error("Assembly domain exceeds the part-instance limit; raise minPartTriangles");
    return split;
}

AssemblyDomainResultV5 BuildAssemblyDomainV5(const AssemblyDomainInputV5& input, const GeometryCookRecipeV4& recipe) {
    const auto started = std::chrono::steady_clock::now();
    if (input.instances.empty()) throw std::runtime_error("Assembly domain has no part instances");
    if (input.instances.size() > kMaxPartInstancesPerDomainV5) throw std::runtime_error("Assembly domain exceeds the PART_REF ordinal limit");
    const std::size_t partCount = input.partTerminals.size();
    if (input.partBoundsSphere.size() != partCount * 4u || input.partBoundsBox.size() != partCount * 6u)
        throw std::runtime_error("Assembly domain part bounds are incomplete");
    AssemblyDomainResultV5 result;
    result.kind = input.groundHandoff ? AssemblyDomainKindV5::kGroundHandoff : AssemblyDomainKindV5::kCoarseLayer;
    std::vector<WeldedPart> parts(partCount);
    std::uint16_t attributeMask = 0u;
    std::uint32_t meshletFlags = 0u;
    for (std::size_t p = 0u; p < partCount; ++p) {
        parts[p] = Weld(*input.partTerminals[p]);
        // Ground-handoff domains have no coarse layer, so nothing is cardified (decision M1-6).
        if (!input.groundHandoff && input.coverage && (parts[p].meshletFlags & kMeshletMask))
            parts[p] = CardifyTerminal(parts[p], *input.coverage, recipe, input.threads, result.cardify);
        attributeMask |= parts[p].attributeMask;
        const auto flags = parts[p].meshletFlags;
        if (p == 0u) meshletFlags = flags;
        else if (flags != meshletFlags) throw std::runtime_error("Assembly domain parts disagree on material flags");
    }
    auto& mesh = result.coarseMesh;
    mesh.meshletFlags = meshletFlags;
    mesh.attributeMask = attributeMask;
    CoarseLodInputV5 lodInput;
    lodInput.mesh = &mesh;
    lodInput.firstSimplifyRatio = input.firstSimplifyRatio;
    result.partRefs.resize(input.instances.size());
    for (std::size_t i = 0u; i < input.instances.size(); ++i) {
        const auto& instance = input.instances[i];
        const auto& part = parts.at(instance.part);
        const Affine& m = instance.transform;
        const double scale = MaxScale(m);
        const float eProxy = RoundUpToFloat(double(part.error) * scale);
        auto& ref = result.partRefs[i];
        ref.partInstance = std::uint32_t(i);
        ref.eProxy = eProxy;
        const float* sphere = &input.partBoundsSphere[instance.part * 4u];
        TransformPoint(m, sphere, ref.boundsSphere);
        ref.boundsSphere[3] = RoundUpToFloat(double(sphere[3]) * scale);
        const Box box = TransformedBox(m, &input.partBoundsBox[instance.part * 6u], &input.partBoundsBox[instance.part * 6u + 3u]);
        std::copy_n(box.min, 3, ref.bboxMin);
        std::copy_n(box.max, 3, ref.bboxMax);
        for (const auto& c : part.clusters) result.level0Triangles += c.size() / 3u;
        if (input.groundHandoff) {
            // E_h: never below the instance's own terminal error, and at least its size, so a
            // part whose DAG is a single level does not vanish at once (decision M1-4b).
            ref.switchError = std::max(eProxy, ref.boundsSphere[3]);
            continue;
        }
        const auto normal = NormalMatrix(m);
        const auto base = std::uint32_t(mesh.vertices.size());
        for (const auto& v : part.vertices) mesh.vertices.push_back(TransformVertex(m, normal, v));
        for (const auto& c : part.clusters) {
            CoarseLodInputV5::Cluster seed;
            seed.proxy = std::uint32_t(i);
            seed.error = eProxy;
            for (const auto index : c) seed.indices.push_back(base + index);
            lodInput.clusters.push_back(std::move(seed));
        }
    }
    if (!input.groundHandoff) {
        BuildCoarseClusterLodV5(lodInput, recipe, result.lod);
        for (std::size_t g = 0u; g < result.lod.groups.size(); ++g) {
            const auto& group = result.lod.groups[g];
            if (group.partProxy) {
                for (const auto i : group.partInstances) {
                    auto& ref = result.partRefs.at(i);
                    ref.proxyGroup = std::int32_t(g);
                    ref.switchError = group.error;
                }
                if (group.error == FLT_MAX) result.rootClusters += std::uint32_t(group.partInstances.size());
            } else if (group.error == FLT_MAX) {
                result.rootClusters += std::uint32_t(group.clusters.size());
            }
        }
        for (const auto& c : result.lod.clusters) result.coarseTriangles += c.indices.size() / 3u;
    }
    result.wallMilliseconds = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
    return result;
}

std::uint64_t ValidateAssemblyDomainV5(const AssemblyDomainResultV5& r) {
    const auto fail = [](const std::string& what) { throw std::runtime_error("Assembly coarse layer: " + what); };
    const auto& groups = r.lod.groups;
    const auto& clusters = r.lod.clusters;
    if (r.partRefs.empty()) fail("domain has no PART_REF");
    for (std::size_t p = 0u; p < r.partRefs.size(); ++p) {
        const auto& ref = r.partRefs[p];
        if (ref.partInstance != p) fail("PART_REF ordinal is not its index");
        if (!(ref.eProxy >= 0.0f) || !std::isfinite(ref.eProxy)) fail("E_proxy is NaN, negative or infinite");
        if (!(ref.switchError >= ref.eProxy)) fail("PART_REF switches below its part's own terminal error");
    }
    if (r.kind == AssemblyDomainKindV5::kGroundHandoff) {
        if (!groups.empty() || !clusters.empty()) fail("ground-handoff domain has a coarse layer");
        std::uint64_t checks = 0u;
        for (const auto& ref : r.partRefs) {
            if (ref.proxyGroup != kNoProxyGroupV5) fail("ground-handoff PART_REF has a proxy group");
            if (!std::isfinite(ref.switchError) || ref.switchError == FLT_MAX || !(ref.switchError > 0.0f)) fail("ground-handoff switch error must be finite and positive");
            ++checks;
        }
        return checks;
    }
    std::vector<std::uint32_t> seenInGroup(clusters.size(), 0u), refinedBy(groups.size(), 0u), proxyOf(r.partRefs.size(), 0u);
    std::uint32_t roots = 0u;
    for (std::size_t g = 0u; g < groups.size(); ++g) {
        const auto& group = groups[g];
        if (!(group.error >= 0.0f)) fail("group error is NaN or negative");
        if (group.partProxy != (group.depth == 0)) fail("depth-0 groups must be exactly the PART_PROXY groups");
        if (group.partProxy) {
            if (!group.clusters.empty() || group.partInstances.empty()) fail("PART_PROXY group stores clusters or has no part instance");
            for (const auto i : group.partInstances) {
                if (i >= r.partRefs.size()) fail("PART_PROXY group lists a missing part instance");
                proxyOf[i]++;
                const auto& ref = r.partRefs[i];
                if (ref.proxyGroup != std::int32_t(g)) fail("PART_REF and its PART_PROXY group disagree");
                if (std::memcmp(&ref.switchError, &group.error, 4) != 0) fail("PART_REF switch error differs from its PART_PROXY group error");
            }
            if (group.error == FLT_MAX) roots += std::uint32_t(group.partInstances.size());
            continue;
        }
        if (group.clusters.empty() || !group.partInstances.empty()) fail("coarse group is empty or lists part instances");
        for (const auto c : group.clusters) {
            if (c >= clusters.size() || clusters[c].group != g) fail("group lists a foreign cluster");
            seenInGroup[c]++;
        }
        if (group.error == FLT_MAX) roots += std::uint32_t(group.clusters.size());
    }
    for (std::size_t p = 0u; p < r.partRefs.size(); ++p)
        if (proxyOf[p] != 1u) fail("part instance belongs to no PART_PROXY group or to several");
    for (std::size_t c = 0u; c < clusters.size(); ++c) {
        const auto& cluster = clusters[c];
        if (seenInGroup[c] != 1u) fail("cluster belongs to no group or to several");
        const auto& group = groups[cluster.group];
        if (!(cluster.ownError <= group.error)) fail("cluster error exceeds its group error");
        if (cluster.refinedGroup < 0 || std::size_t(cluster.refinedGroup) >= groups.size()) fail("coarse cluster has no refined group");
        const auto& fine = groups[std::size_t(cluster.refinedGroup)];
        if (fine.error == FLT_MAX) fail("a terminal group is refined");
        if (std::memcmp(&fine.error, &cluster.ownError, 4) != 0) fail("coarse cluster error differs from its refined group error");
        if (!(fine.depth < group.depth)) fail("refined group is not at a finer depth");
        refinedBy[std::size_t(cluster.refinedGroup)]++;
    }
    for (std::size_t g = 0u; g < groups.size(); ++g) {
        const bool terminal = groups[g].error == FLT_MAX;
        if (terminal && refinedBy[g] != 0u) fail("terminal group has coarser clusters");
        if (!terminal && refinedBy[g] == 0u) fail("non-terminal group has no coarser representation");
    }
    if (roots != 1u) fail("expected exactly one root, found " + std::to_string(roots));

    // Threshold sweep. A cluster with own error e in a group with error G answers for t in [e, G);
    // a group with error G is replaced for t >= G; a PART_REF is expanded for t < switch error.
    std::uint64_t checks = 0u;
    for (const auto& cluster : clusters) {
        const float own = cluster.ownError, upper = groups[cluster.group].error;
        const float probes[] = {0.0f, own, std::nextafter(own, 0.0f), std::nextafter(own, FLT_MAX),
                                upper, std::nextafter(upper, 0.0f), std::nextafter(upper, FLT_MAX), own * 0.5f + upper * 0.5f};
        const auto& fine = groups[std::size_t(cluster.refinedGroup)];
        for (const float t : probes) {
            if (!(t >= 0.0f) || t == FLT_MAX) continue;
            const bool below = t < own;                // a finer representation answers
            const bool drawn = own <= t && t < upper;  // this cluster answers
            const bool replaced = t >= upper;          // a coarser representation answers
            if (int(below) + int(drawn) + int(replaced) != 1) fail("threshold is answered by no or several states");
            if ((t >= fine.error) != !below) fail("coarse cluster and its refined group disagree");
            if (fine.partProxy)
                for (const auto i : fine.partInstances)
                    if ((r.partRefs[i].switchError > t) != below) fail("PART_REF expansion and the coarse layer disagree");
            ++checks;
        }
    }
    // Terminal PART_PROXY groups: their PART_REFs answer every threshold.
    for (const auto& group : groups)
        if (group.partProxy && group.error == FLT_MAX)
            for (const auto i : group.partInstances) {
                if (!(r.partRefs[i].switchError > 0.0f)) fail("terminal PART_REF does not answer");
                ++checks;
            }
    return checks;
}

std::string AssemblyDomainReportJsonV5(const AssemblyDomainResultV5& r) {
    float minE = FLT_MAX, maxE = 0.0f, maxSwitch = 0.0f;
    for (const auto& ref : r.partRefs) {
        minE = std::min(minE, ref.eProxy); maxE = std::max(maxE, ref.eProxy);
        if (ref.switchError != FLT_MAX) maxSwitch = std::max(maxSwitch, ref.switchError);
    }
    std::vector<std::uint64_t> perLevel(r.lod.levels + 1u, 0u);
    std::uint32_t proxyGroups = 0u;
    for (const auto& g : r.lod.groups) proxyGroups += g.partProxy ? 1u : 0u;
    for (const auto& c : r.lod.clusters) perLevel[std::size_t(r.lod.groups[c.group].depth)] += c.indices.size() / 3u;
    std::ostringstream s;
    s.precision(9);
    s << "{\"kind\":\"" << (r.kind == AssemblyDomainKindV5::kGroundHandoff ? "ground-handoff" : "coarse-layer") << "\""
      << ",\"partInstances\":" << r.partRefs.size() << ",\"vertices\":" << r.coarseMesh.vertices.size()
      << ",\"level0Triangles\":" << r.level0Triangles << ",\"coarseTriangles\":" << r.coarseTriangles
      << ",\"groups\":" << r.lod.groups.size() << ",\"proxyGroups\":" << proxyGroups << ",\"clusters\":" << r.lod.clusters.size() << ",\"levels\":" << r.lod.levels
      << ",\"rootClusters\":" << r.rootClusters << ",\"eProxyMin\":" << minE << ",\"eProxyMax\":" << maxE << ",\"switchErrorMax\":" << maxSwitch << ",\"trianglesPerDepth\":[";
    for (std::size_t i = 0u; i < perLevel.size(); ++i) s << (i ? "," : "") << perLevel[i];
    s << "],\"cardifiedTriangles\":" << r.cardify.outputTriangles << ",\"wallMilliseconds\":" << r.wallMilliseconds << "}";
    return s.str();
}

}  // namespace eengine::asset

