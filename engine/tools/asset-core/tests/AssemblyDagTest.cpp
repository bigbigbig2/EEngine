// Assembly coarse-layer oracle (vegetation M1-4).
//   assembly-oracle
// Synthetic parts: a "twig" of 60 disconnected cards and a closed UV sphere. 300 twig
// instances (random rotation, scale 0.5–1.5) form one domain. Checks: single root, the
// PART_REF / PART_PROXY invariant holds, every corruption is rejected, and the part split
// merges small components without losing triangles. Prints one JSON line.
#include "eengine_asset/AssemblyCook.h"
#include "eengine_asset/CanonicalGeometry.h"

#include <cfloat>
#include <cmath>
#include <cstdio>
#include <iostream>
#include <random>

using namespace eengine::asset;

namespace {

int failures = 0;
void Check(bool ok, const char* what) {
    if (!ok) { std::fprintf(stderr, "FAIL: %s\n", what); ++failures; }
}

CanonicalVertex Vertex(float x, float y, float z, float nx, float ny, float nz, float u, float v) {
    CanonicalVertex c;
    c.position[0] = x; c.position[1] = y; c.position[2] = z;
    c.normal[0] = nx; c.normal[1] = ny; c.normal[2] = nz;
    c.uv0[0] = u; c.uv0[1] = v;
    return c;
}

CanonicalGeometryAsset Twig(std::uint32_t cards, std::uint32_t seed) {
    std::mt19937 rng(seed);
    std::uniform_real_distribution<float> unit(0.0f, 1.0f);
    MaterialDomain d;
    d.meshletFlags = kMeshletOpaque | kMeshletTwoSided | kMeshletCastsShadow;
    d.attributeMask = kAttributePosition | kAttributeNormal | kAttributeUv0;
    for (std::uint32_t i = 0; i < cards; ++i) {
        const float x = unit(rng), y = unit(rng) * 2.0f, z = unit(rng), s = 0.05f + 0.05f * unit(rng);
        const auto base = std::uint32_t(d.vertices.size());
        d.vertices.push_back(Vertex(x, y, z, 0, 0, 1, 0, 0));
        d.vertices.push_back(Vertex(x + s, y, z, 0, 0, 1, 1, 0));
        d.vertices.push_back(Vertex(x + s, y + s, z, 0, 0, 1, 1, 1));
        d.vertices.push_back(Vertex(x, y + s, z, 0, 0, 1, 0, 1));
        d.indices.insert(d.indices.end(), {base, base + 1, base + 2, base, base + 2, base + 3});
    }
    CanonicalGeometryAsset a;
    a.sourceName = "twig";
    a.domains.push_back(std::move(d));
    FinalizeCanonicalGeometryAssetV4(a);
    return a;
}

CanonicalGeometryAsset Sphere(int rings, int sectors, float radius) {
    MaterialDomain d;
    d.meshletFlags = kMeshletOpaque | kMeshletCastsShadow;
    d.attributeMask = kAttributePosition | kAttributeNormal | kAttributeUv0;
    for (int r = 0; r <= rings; ++r)
        for (int s = 0; s <= sectors; ++s) {
            const float th = 3.14159265f * float(r) / float(rings), ph = 6.2831853f * float(s) / float(sectors);
            const float x = std::sin(th) * std::cos(ph), y = std::cos(th), z = std::sin(th) * std::sin(ph);
            d.vertices.push_back(Vertex(x * radius, y * radius, z * radius, x, y, z, float(s) / float(sectors), float(r) / float(rings)));
        }
    const auto at = [&](int r, int s) { return std::uint32_t(r * (sectors + 1) + s); };
    for (int r = 0; r < rings; ++r)
        for (int s = 0; s < sectors; ++s) {
            d.indices.insert(d.indices.end(), {at(r, s), at(r + 1, s), at(r + 1, s + 1)});
            d.indices.insert(d.indices.end(), {at(r, s), at(r + 1, s + 1), at(r, s + 1)});
        }
    CanonicalGeometryAsset a;
    a.sourceName = "sphere";
    a.domains.push_back(std::move(d));
    FinalizeCanonicalGeometryAssetV4(a);
    return a;
}

struct Cooked { TerminalDomainCaptureV5 terminal; float sphere[4]; float box[6]; };

Cooked Cook(const CanonicalGeometryAsset& asset, const GeometryCookRecipeV4& recipe) {
    std::vector<TerminalDomainCaptureV5> capture;
    CookEvidenceV4 evidence;
    GeometryCookExecutionV4 execution;
    execution.terminalCapture = &capture;
    const auto cooked = CookGeometryAssetV4(asset, recipe, evidence, execution);
    Cooked out{std::move(capture.at(0)), {}, {}};
    std::copy_n(cooked.boundsSphere, 4, out.sphere);
    std::copy_n(cooked.boundsMin, 3, out.box);
    std::copy_n(cooked.boundsMax, 3, out.box + 3);
    return out;
}

std::array<float, 12> RandomTransform(std::mt19937& rng) {
    std::uniform_real_distribution<float> unit(0.0f, 1.0f);
    const float yaw = 6.2831853f * unit(rng), pitch = 0.6f * (unit(rng) - 0.5f), s = 0.5f + unit(rng);
    const float cy = std::cos(yaw), sy = std::sin(yaw), cp = std::cos(pitch), sp = std::sin(pitch);
    // R = Ry(yaw) * Rx(pitch), columns scaled by s.
    return {s * cy, 0.0f, -s * sy, s * sy * sp, s * cp, s * cy * sp, s * sy * cp, -s * sp, s * cy * cp,
            10.0f * unit(rng), 4.0f * unit(rng), 10.0f * unit(rng)};
}

bool Rejects(const AssemblyDomainResultV5& r) {
    try { ValidateAssemblyDomainV5(r); return false; } catch (const std::exception&) { return true; }
}

}  // namespace

int main() {
    try {
        GeometryCookRecipeV4 recipe;
        const auto twig = Twig(60, 7), sphere = Sphere(24, 48, 0.4f);
        const auto twigCooked = Cook(twig, recipe), sphereCooked = Cook(sphere, recipe);
        Check(!twigCooked.terminal.clusters.empty() && !sphereCooked.terminal.clusters.empty(), "terminal capture is empty");

        std::mt19937 rng(42);
        AssemblyDomainInputV5 input;
        input.partTerminals = {&twigCooked.terminal};
        input.partBoundsSphere.assign(twigCooked.sphere, twigCooked.sphere + 4);
        input.partBoundsBox.assign(twigCooked.box, twigCooked.box + 6);
        for (int i = 0; i < 300; ++i) input.instances.push_back({0u, RandomTransform(rng)});
        input.threads = 4u;
        const auto result = BuildAssemblyDomainV5(input, recipe);
        const auto checks = ValidateAssemblyDomainV5(result);
        Check(result.rootClusters == 1u, "disconnected cards must still reach one root cluster");
        Check(result.partRefs.size() == 300u, "one PART_REF per instance");
        Check(result.lod.levels >= 3u, "coarse layer has several levels");
        for (const auto& ref : result.partRefs) {
            const auto& m = input.instances[ref.partInstance].transform;
            const auto len = [&](int c) { return std::sqrt(double(m[c * 3]) * m[c * 3] + double(m[c * 3 + 1]) * m[c * 3 + 1] + double(m[c * 3 + 2]) * m[c * 3 + 2]); };
            const double scale = std::max({len(0), len(1), len(2)});
            Check(double(ref.eProxy) >= double(twigCooked.terminal.maxOwnError) * scale, "E_proxy is not conservative");
        }

        // A second domain with one sphere instance and the twig domain must both validate.
        AssemblyDomainInputV5 solid;
        solid.partTerminals = {&sphereCooked.terminal};
        solid.partBoundsSphere.assign(sphereCooked.sphere, sphereCooked.sphere + 4);
        solid.partBoundsBox.assign(sphereCooked.box, sphereCooked.box + 6);
        solid.instances.push_back({0u, {1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 2, 0}});
        const auto solidResult = BuildAssemblyDomainV5(solid, recipe);
        ValidateAssemblyDomainV5(solidResult);
        Check(solidResult.rootClusters == 1u, "single-instance domain has one root");

        // Corruptions.
        int rejected = 0, attempted = 0;
        const auto expectReject = [&](auto mutate, const char* what) {
            auto copy = result;
            mutate(copy);
            ++attempted;
            if (Rejects(copy)) ++rejected; else std::fprintf(stderr, "FAIL: corruption accepted: %s\n", what);
        };
        expectReject([](AssemblyDomainResultV5& r) { r.partRefs[5].eProxy = std::nextafter(r.partRefs[5].eProxy, FLT_MAX); }, "E_proxy + 1 ulp");
        expectReject([](AssemblyDomainResultV5& r) {
            for (auto& c : r.lod.clusters) if (c.proxy >= 0) { c.ownError = std::nextafter(c.ownError, 0.0f); break; }
        }, "level-0 error - 1 ulp");
        expectReject([](AssemblyDomainResultV5& r) {
            for (auto& c : r.lod.clusters) if (c.proxy < 0) { c.ownError = std::nextafter(c.ownError, FLT_MAX); break; }
        }, "coarse own error differs from refined group");
        expectReject([](AssemblyDomainResultV5& r) {
            for (auto& g : r.lod.groups) if (g.error != FLT_MAX && g.depth > 0) { g.error = FLT_MAX; break; }
        }, "second root");
        expectReject([](AssemblyDomainResultV5& r) {
            for (auto& c : r.lod.clusters) if (c.proxy >= 0) { c.proxy = 299 - c.proxy == c.proxy ? 0 : 299; break; }
        }, "level-0 cluster points at a different PART_REF");
        expectReject([](AssemblyDomainResultV5& r) {
            for (auto& g : r.lod.groups) if (g.depth == 1) { g.error = std::nextafter(g.error, 0.0f); for (auto& c : r.lod.clusters) if (c.refinedGroup >= 0 && &r.lod.groups[std::size_t(c.refinedGroup)] == &g) c.ownError = g.error; break; }
        }, "group error below its clusters");
        expectReject([](AssemblyDomainResultV5& r) { r.lod.groups[0].clusters.pop_back(); }, "cluster dropped from its group");
        Check(rejected == attempted, "every corruption is rejected");

        // Part split: 50 tiny components (12 triangles) inside 1 m merge; big ones pass through.
        const auto tiny = Twig(6, 3);
        std::vector<const CanonicalGeometryAsset*> assets{&tiny, &sphere};
        std::vector<AssemblyComponentV5> components;
        std::uniform_real_distribution<float> unit(0.0f, 1.0f);
        for (int i = 0; i < 50; ++i) components.push_back({0u, {0.2f, 0, 0, 0, 0.2f, 0, 0, 0, 0.2f, unit(rng), unit(rng), unit(rng)}});
        components.push_back({1u, {1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0}});
        AssemblyPartSplitSettingsV5 split;
        split.minPartTriangles = 96u;
        const auto parts = SplitAssemblyPartsV5(assets, components, 4.0, split);
        std::uint64_t triangles = 0u;
        for (const auto& instance : parts.instances) {
            const auto& part = parts.parts[instance.part];
            triangles += (part.sourceAsset == kInvalidId ? part.merged : *assets[part.sourceAsset]).domains[0].indices.size() / 3u;
        }
        Check(triangles == 50u * 12u + 24u * 48u * 2u, "part split must keep every triangle");
        Check(parts.instances.size() <= 30u && parts.mergedComponents >= 30u, "small components are merged");

        std::cout << "{\"failures\":" << failures << ",\"checks\":" << checks << ",\"levels\":" << result.lod.levels
                  << ",\"groups\":" << result.lod.groups.size() << ",\"level0Triangles\":" << result.level0Triangles
                  << ",\"rejected\":" << rejected << ",\"attempted\":" << attempted << ",\"splitInstances\":" << parts.instances.size()
                  << ",\"merged\":" << parts.mergedComponents << "}\n";
        return failures == 0 ? 0 : 1;
    } catch (const std::exception& error) {
        std::fprintf(stderr, "assembly-oracle: %s\n", error.what());
        return 3;
    }
}
