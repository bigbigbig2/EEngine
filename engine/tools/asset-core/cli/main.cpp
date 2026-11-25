#include "eengine_asset/OegPackWriter.h"
#include "eengine_asset/AssemblyCook.h"
#include "eengine_asset/CanonicalGeometry.h"
#include "eengine_asset/Cardify.h"
#include "eengine_asset/CookedGeometryDomain.h"
#include "eengine_asset/NativePath.h"
#include "eengine_asset/GeometryZstd.h"
#include "eengine_asset/PositionQuantization.h"
#include "eengine_asset/VegetationFormat.h"
#include "eengine_asset/Hash.h"
#include <cstring>
#include <cmath>
#include <numeric>
#include "../src/ParallelFor.h"
#include <chrono>

#include <algorithm>
#include <cstdlib>
#include <fstream>
#include <iostream>
#include <map>
#include <stdexcept>
#include <string>
#include <thread>
#include <limits>
#include <sstream>
#include <memory>
#include <filesystem>
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#include <psapi.h>

namespace {
struct ProcessCpuTime {
    std::uint64_t user;
    std::uint64_t kernel;
};
ProcessCpuTime ReadProcessCpuTime() {
    FILETIME created{}, exited{}, kernel{}, user{};
    if (!GetProcessTimes(GetCurrentProcess(), &created, &exited, &kernel, &user))
        throw std::runtime_error("Cannot read native task process CPU time");
    const auto ticks = [](const FILETIME& time) {
        return (std::uint64_t(time.dwHighDateTime) << 32u) | time.dwLowDateTime;
    };
    return {ticks(user), ticks(kernel)};
}


std::uint64_t ParseU64(const std::string& value, const char* name) {
    if (value.empty() || value.find_first_not_of("0123456789") != std::string::npos) throw std::runtime_error(std::string(name) + " must be an unsigned integer");
    std::size_t consumed = 0u;
    const std::uint64_t result = std::stoull(value, &consumed, 10);
    if (consumed != value.size()) throw std::runtime_error(std::string(name) + " must be an unsigned integer");
    return result;
}

std::uint32_t ParseU32(const std::string& value, const char* name) {
    const auto parsed = ParseU64(value, name);
    if (parsed > std::numeric_limits<std::uint32_t>::max()) throw std::runtime_error(std::string(name) + " exceeds u32");
    return std::uint32_t(parsed);
}

float ParseFloat(const std::string& value, const char* name) {
    std::size_t consumed = 0u;
    const float result = std::stof(value, &consumed);
    if (consumed != value.size()) throw std::runtime_error(std::string(name) + " must be a number");
    return result;
}

void PrintUsage() {
    std::cerr
        << "eengine-asset-cooker <scene.glb|scene.gltf> --out <directory> [options]\n"
        << "eengine-asset-cooker validate <pack.oegpack> [--metadata-only] [--import <imported.oegpack>]...\n"
        << "eengine-asset-cooker cardify <in.prototype> <coverage.ecov> <out.prototype> [--tolerance X] [--cap N] [--retries N] [--threads N] [--iou-samples N]\n"
        << "eengine-asset-cooker vegetation-assembly <job.txt> <out-dir> [--threads N] [--pack <pack-dir>]\n"
        << "eengine-asset-cooker geometry-v5-report <list.txt> <out-dir> [--threads N]\n"
        << "Options:\n"
        << "  --threads N                 bounded geometry build concurrency\n"
        << "  --memory-limit N            hard process commit limit in bytes (Windows)\n"
        << "  --domain-bytes N            maximum LOD intermediate / assembly input bytes\n"
        << "  --shard-bytes N             target compressed pack shard size\n"
        << "  --meshlet-vertices N        cook profile, maximum 128\n"
        << "  --meshlet-triangles N       cook profile, maximum 128\n"
        << "  --group-meshlets N          target geometry partition size\n"
        << "  --simplify-ratio X          attribute-aware simplification target\n"
        << "  --hierarchy-algorithm V     recipe hierarchy algorithm version (default certified coverage)\n"
        << "  --border-dilation P         two-sided-v1 (default) | foliage-v1\n"
        << "  --bootstrap-budget N        maximum decoded bootstrap bytes\n";
}

}  // namespace

namespace {
std::unique_ptr<eengine::asset::CanonicalGeometryAsset> prepared;
std::string preparedPath;

/** Sequential 256 KiB page fill of serialized groups, then zstd-9-or-raw per page (pack estimate). */
std::uint64_t EstimatePackedBytes(const std::vector<eengine::asset::SerializedGroupV4>& groups) {
    std::uint64_t total = 0u;
    std::vector<unsigned char> page;
    const auto flush = [&]() {
        if (page.empty()) return;
        const auto encoded = eengine::asset::EncodeGeometryZstd(page);
        total += std::min<std::uint64_t>(encoded.size(), page.size());
        page.clear();
    };
    for (const auto& group : groups) {
        if (page.size() + group.bytes.size() > eengine::asset::kGeometryPageBytesV4) flush();
        page.insert(page.end(), group.bytes.begin(), group.bytes.end());
    }
    flush();
    return total;
}

/**
 * M1-5 report. List file, one prototype per line: <id> <canonical prototype> <tolerance metres>.
 * Each prototype is one quantization domain; its step is ChoosePositionStepLog2V5(tolerance,
 * max |bounds|). Cooks V4 and V5 with the default recipe, validates the V5 decode (cracks,
 * error, bounds) and writes <out>/geometry-v5-report.json.
 */
int RunGeometryV5Report(const std::string& listPath, const std::string& outDir, std::uint32_t threads) {
    using namespace eengine::asset;
    struct Item { std::string id, path; double tolerance = 0.0; };
    std::vector<Item> items;
    std::ifstream list(NativePath(listPath));
    if (!list) throw std::runtime_error("Cannot open geometry-v5-report list: " + listPath);
    for (std::string line; std::getline(list, line);) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty() || line[0] == '#') continue;
        std::istringstream in(line);
        Item item;
        in >> item.id >> item.path >> item.tolerance;
        if (!in || !(item.tolerance > 0.0)) throw std::runtime_error("Invalid report line: " + line);
        items.push_back(item);
    }
    struct Row {
        int step = 0;
        std::uint64_t triangles = 0u, v4Bytes = 0u, v5Bytes = 0u, v4Packed = 0u, v5Packed = 0u;
        std::uint64_t v4VertexBytes = 0u, v5VertexBytes = 0u;
        QuantizationCheckV5 check;
        std::string error;
    };
    std::vector<Row> rows(items.size());
    const auto started = std::chrono::steady_clock::now();
    ParallelFor(items.size(), threads, [&](std::size_t i) {
        auto& row = rows[i];
        try {
            const auto asset = ReadCanonicalPrototype(items[i].path);
            double maxAbs = 0.0;
            for (unsigned axis = 0u; axis < 3u; ++axis)
                maxAbs = std::max({maxAbs, std::abs(double(asset.boundsMin[axis])), std::abs(double(asset.boundsMax[axis]))});
            row.step = ChoosePositionStepLog2V5(items[i].tolerance, maxAbs);
            GeometryCookRecipeV4 v4;
            GeometryCookRecipeV4 v5;
            v5.positionQuantization = kPositionQuantizedV5;
            v5.positionStepLog2 = row.step;
            CookEvidenceV4 e4, e5;
            const auto cooked4 = CookGeometryAssetV4(asset, v4, e4);
            const auto cooked5 = CookGeometryAssetV5(asset, v5, e5);
            row.check = ValidateQuantizedAssetV5(cooked5, asset);
            row.triangles = e4.sourceTriangles;
            for (const auto& g : cooked4.groups) row.v4Bytes += g.bytes.size();
            for (const auto& g : cooked5.groups) row.v5Bytes += g.bytes.size();
            row.v4VertexBytes = e4.serializedVertexBytes;
            row.v5VertexBytes = e5.serializedVertexBytes;
            row.v4Packed = EstimatePackedBytes(cooked4.groups);
            row.v5Packed = EstimatePackedBytes(cooked5.groups);
        } catch (const std::exception& error) {
            row.error = error.what();
        }
    });
    std::ostringstream report;
    report.precision(9);
    report << "{\"schema\":\"eengine-geometry-v5-report-v1\",\"items\":[";
    std::uint64_t t4 = 0u, t5 = 0u, p4 = 0u, p5 = 0u, vb4 = 0u, vb5 = 0u, wide = 0u, meshlets = 0u, shared = 0u, failures = 0u;
    double worstRatio = 0.0;
    for (std::size_t i = 0u; i < items.size(); ++i) {
        const auto& r = rows[i];
        report << (i ? "," : "") << "{\"id\":\"" << items[i].id << "\",\"tolerance\":" << items[i].tolerance << ",\"step\":" << r.step;
        if (!r.error.empty()) { report << ",\"error\":\"" << r.error << "\"}"; ++failures; continue; }
        report << ",\"triangles\":" << r.triangles << ",\"v4Bytes\":" << r.v4Bytes << ",\"v5Bytes\":" << r.v5Bytes
               << ",\"v4VertexBytes\":" << r.v4VertexBytes << ",\"v5VertexBytes\":" << r.v5VertexBytes
               << ",\"v4Packed\":" << r.v4Packed << ",\"v5Packed\":" << r.v5Packed << ",\"check\":" << QuantizationCheckJsonV5(r.check) << "}";
        t4 += r.v4Bytes; t5 += r.v5Bytes; p4 += r.v4Packed; p5 += r.v5Packed; vb4 += r.v4VertexBytes; vb5 += r.v5VertexBytes;
        wide += r.check.wideMeshlets; meshlets += r.check.meshlets; shared += r.check.sharedOccurrences;
        worstRatio = std::max(worstRatio, r.check.bound > 0.0 ? r.check.maxError / r.check.bound : 0.0);
    }
    const double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
    std::ostringstream totals;
    totals.precision(6);
    totals << "{\"items\":" << items.size() << ",\"failures\":" << failures << ",\"v4Bytes\":" << t4 << ",\"v5Bytes\":" << t5
           << ",\"decodedReduction\":" << (t4 ? 1.0 - double(t5) / double(t4) : 0.0)
           << ",\"v4Packed\":" << p4 << ",\"v5Packed\":" << p5 << ",\"packedReduction\":" << (p4 ? 1.0 - double(p5) / double(p4) : 0.0)
           << ",\"vertexBytesReduction\":" << (vb4 ? 1.0 - double(vb5) / double(vb4) : 0.0)
           << ",\"meshlets\":" << meshlets << ",\"wideMeshlets\":" << wide << ",\"sharedOccurrences\":" << shared
           << ",\"worstErrorOverBound\":" << worstRatio << ",\"wallMilliseconds\":" << ms << "}";
    report << "],\"totals\":" << totals.str() << "}";
    std::filesystem::create_directories(NativePath(outDir));
    std::ofstream out(NativePath(outDir + "/geometry-v5-report.json"));
    out << report.str() << "\n";
    if (!out) throw std::runtime_error("Cannot write geometry-v5 report");
    std::cout << totals.str() << "\n";
    for (std::size_t i = 0u; i < items.size(); ++i)
        if (!rows[i].error.empty()) std::cerr << items[i].id << ": " << rows[i].error << "\n";
    return failures == 0u ? 0 : 1;
}


/**
 * Vegetation stage A, assembly part (M1-4). Job file, one record per line:
 *   part <id> <material> <canonical prototype> <coverage.ecov | ->
 *   assembly <name> <plant size metres>      (small components are merged, §5.5)
 *   patch <name> <patch size metres>         (scatter patch: every placement stays an instance of its
 *                                             shared prototype, no merging; M1-6)
 *   c <part id> <12 floats: 3x4 column-major component -> assembly>
 *   end
 * Cooks every part with terminal capture, splits each assembly material domain into part
 * instances, builds and validates its coarse layer and writes <out>/assembly-report.json.
 */
int RunVegetationAssembly(const std::string& jobPath, const std::string& outDir, std::uint32_t threads, const std::string& packPath) {
    using namespace eengine::asset;
    struct PartSpec { std::uint32_t material = 0u; std::string path, coverage; };
    // plantScale: largest scale of any plant placement of this assembly (1 for patches; optional 3rd field).
    // cell: CellRecord index of a patch (optional 4th field, §3.11 cell packs); -1 = no cell (species pack).
    struct AssemblySpec { std::string name; double size = 0.0; double plantScale = 1.0; bool patch = false; std::int64_t cell = -1; std::vector<std::pair<std::uint32_t, std::array<float, 12>>> components; };
    struct CellSpec { std::uint32_t index = 0u; std::int32_t cx = 0, cz = 0; std::array<double, 6> bounds{}; };
    std::map<std::uint32_t, PartSpec> specs;
    std::vector<AssemblySpec> assemblies;
    std::map<std::uint32_t, CellSpec> cells;
    std::ifstream job(eengine::asset::NativePath(jobPath));
    if (!job) throw std::runtime_error("Cannot open vegetation job: " + jobPath);
    for (std::string line; std::getline(job, line);) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty() || line[0] == '#') continue;
        std::istringstream in(line);
        std::string kind;
        in >> kind;
        if (kind == "part") {
            std::uint32_t id = 0u; PartSpec spec;
            in >> id >> spec.material >> spec.path >> spec.coverage;
            if (!in || !specs.emplace(id, spec).second) throw std::runtime_error("Invalid or duplicate part record: " + line);
        } else if (kind == "assembly" || kind == "patch") {
            AssemblySpec spec; in >> spec.name >> spec.size;
            spec.patch = kind == "patch";
            if (!in || !(spec.size > 0.0)) throw std::runtime_error("Invalid assembly record: " + line);
            if (double plantScale = 0.0; in >> plantScale) {
                if (!(plantScale > 0.0) || !std::isfinite(plantScale)) throw std::runtime_error("Invalid assembly plant scale: " + line);
                spec.plantScale = plantScale;
                if (std::uint32_t cell = 0u; in >> cell) {
                    if (!spec.patch || !cells.count(cell)) throw std::runtime_error("Invalid patch cell (needs a prior cell record): " + line);
                    spec.cell = cell;
                }
            }
            assemblies.push_back(std::move(spec));
        } else if (kind == "cell") {
            CellSpec cell; in >> cell.index >> cell.cx >> cell.cz;
            for (auto& v : cell.bounds) in >> v;
            if (!in || cell.index != cells.size() || !cells.emplace(cell.index, cell).second)
                throw std::runtime_error("Invalid or out-of-order cell record: " + line);
        } else if (kind == "c") {
            if (assemblies.empty()) throw std::runtime_error("Component outside an assembly");
            std::uint32_t part = 0u; std::array<float, 12> m{};
            in >> part;
            // M2-0-5: each value is either a u32 bit pattern `0x` + 8 hex digits (bit-exact, keeps −0 and
            // subnormals; written by assembly-stage-a.mjs) or a decimal float (hand-written test jobs).
            for (auto& v : m) {
                std::string token;
                if (!(in >> token)) break;
                if (token.size() == 10u && token[0] == '0' && (token[1] == 'x' || token[1] == 'X')) {
                    std::uint32_t bits = 0u;
                    for (std::size_t k = 2u; k < 10u; ++k) {
                        const char ch = token[k];
                        std::uint32_t d;
                        if (ch >= '0' && ch <= '9') d = std::uint32_t(ch - '0');
                        else if (ch >= 'a' && ch <= 'f') d = std::uint32_t(ch - 'a' + 10);
                        else if (ch >= 'A' && ch <= 'F') d = std::uint32_t(ch - 'A' + 10);
                        else throw std::runtime_error("Invalid component bit pattern: " + line);
                        bits = (bits << 4u) | d;
                    }
                    std::memcpy(&v, &bits, sizeof v);
                } else {
                    v = ParseFloat(token, "component value");
                }
                if (!std::isfinite(v)) throw std::runtime_error("Non-finite component value: " + line);
            }
            if (!in || !specs.count(part)) throw std::runtime_error("Invalid component record: " + line);
            assemblies.back().components.push_back({part, m});
        } else if (kind != "end") {
            throw std::runtime_error("Unknown vegetation job record: " + kind);
        }
    }
    const auto started = std::chrono::steady_clock::now();
    GeometryCookRecipeV4 recipe;
    // Decision M1-8 (4): parts cook as V5 (quantized). Step per part asset from §3.5:
    // tolerance 0.125 mm divided by the largest scale any placement applies to it.
    std::map<std::uint32_t, double> partMaxScale;
    const auto columnScale = [](const std::array<float, 12>& m) {
        double s = 0.0;
        for (int c = 0; c < 3; ++c) s = std::max(s, std::sqrt(double(m[c * 3]) * m[c * 3] + double(m[c * 3 + 1]) * m[c * 3 + 1] + double(m[c * 3 + 2]) * m[c * 3 + 2]));
        return s;
    };
    for (const auto& assembly : assemblies)
        for (const auto& [part, m] : assembly.components)
            partMaxScale[part] = std::max(partMaxScale[part], columnScale(m) * assembly.plantScale);
    const auto recipeFor = [&](const CanonicalGeometryAsset& asset, double maxScale) {
        GeometryCookRecipeV4 v5 = recipe;
        v5.positionQuantization = kPositionQuantizedV5;
        double extent = 0.0;
        for (int k = 0; k < 3; ++k) extent = std::max({extent, std::abs(double(asset.boundsMin[k])), std::abs(double(asset.boundsMax[k]))});
        v5.positionStepLog2 = ChoosePositionStepLog2V5(1.25e-4 / std::max(maxScale, 1e-6), extent * 1.01 + 1e-3);
        return v5;
    };
    struct Cooked {
        CanonicalGeometryAsset asset;
        TerminalDomainCaptureV5 terminal;
        std::array<float, 4> sphere{};
        std::array<float, 6> box{};
        std::uint64_t triangles = 0u;
        CookedAssetV5 cooked;
    };
    const auto cook = [&](CanonicalGeometryAsset asset, Cooked& out, double maxScale) {
        std::vector<TerminalDomainCaptureV5> capture;
        CookEvidenceV4 evidence;
        GeometryCookExecutionV4 execution;
        execution.threads = 1u;
        execution.terminalCapture = &capture;
        auto cooked = CookGeometryAssetV5(asset, recipeFor(asset, maxScale), evidence, execution);
        if (capture.size() != 1u) throw std::runtime_error("Vegetation part must have exactly one material domain");
        out.terminal = std::move(capture[0]);
        std::copy_n(cooked.boundsSphere, 4, out.sphere.begin());
        std::copy_n(cooked.boundsMin, 3, out.box.begin());
        std::copy_n(cooked.boundsMax, 3, out.box.begin() + 3);
        out.triangles = evidence.sourceTriangles;
        cooked.assetFlags = kAssetV5Part;
        out.cooked = std::move(cooked);
        out.asset = std::move(asset);
    };
    std::vector<std::uint32_t> ids;
    for (const auto& [id, spec] : specs) ids.push_back(id);
    std::map<std::uint32_t, std::size_t> slot;
    for (std::size_t i = 0u; i < ids.size(); ++i) slot[ids[i]] = i;
    std::vector<Cooked> parts(ids.size());
    ParallelFor(ids.size(), threads, [&](std::size_t i) { cook(ReadCanonicalPrototype(specs.at(ids[i]).path), parts[i], partMaxScale[ids[i]]); });
    const double partMs = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
    struct PackState {
        std::vector<CookedAssetV5> assets;  // parts first (slot order), then merged parts / domains
        std::vector<AssemblyDomainV5> domains;
        std::vector<PartInstanceV5> instances;
        // M2-0-3: one Assembly record per job assembly / patch with domains in this pack (§3.7).
        std::vector<AssemblyRecordV5> assemblies;
        std::vector<std::size_t> assemblySource;
    };
    // §3.11 split (decision 21): `pack` is the species pack (parts, merged parts, tree domains and
    // patches without a cell); cellPacks[c] holds only cell c's patch domains. Cell-pack domain asset
    // indices are local here and shifted by the species asset count before writing.
    std::unique_ptr<PackState> pack;
    std::map<std::uint32_t, PackState> cellPacks;
    if (!packPath.empty()) {
        pack = std::make_unique<PackState>();
        for (const auto& part : parts) pack->assets.push_back(part.cooked);
    }
    std::map<std::string, CoverageImageV5> coverages;
    for (const auto& [id, spec] : specs)
        if (spec.coverage != "-" && !coverages.count(spec.coverage)) coverages.emplace(spec.coverage, ReadCoverageImageV5(spec.coverage));

    std::ostringstream report;
    report.precision(9);
    report << "{\"schema\":\"eengine-vegetation-assembly-report-v1\",\"parts\":" << parts.size() << ",\"partCookMilliseconds\":" << partMs << ",\"assemblies\":[";
    std::uint64_t totalChecks = 0u, failures = 0u;
    for (std::size_t a = 0u; a < assemblies.size(); ++a) {
        const auto& assembly = assemblies[a];
        std::map<std::uint32_t, std::vector<std::pair<std::uint32_t, std::array<float, 12>>>> byMaterial;
        for (const auto& c : assembly.components) byMaterial[specs.at(c.first).material].push_back(c);
        report << (a ? "," : "") << "{\"name\":\"" << assembly.name << "\",\"kind\":\"" << (assembly.patch ? "patch" : "assembly") << "\",\"components\":" << assembly.components.size() << ",\"domains\":[";
        bool firstDomain = true;
        for (const auto& [material, components] : byMaterial) {
            std::vector<const CanonicalGeometryAsset*> assets;
            std::vector<std::uint32_t> assetPart;
            std::map<std::uint32_t, std::uint32_t> assetOf;
            std::vector<AssemblyComponentV5> split;
            std::string coverage = "-";
            for (const auto& [part, m] : components) {
                auto [it, inserted] = assetOf.try_emplace(part, std::uint32_t(assets.size()));
                if (inserted) { assets.push_back(&parts[slot.at(part)].asset); assetPart.push_back(part); }
                split.push_back({it->second, m});
                coverage = specs.at(part).coverage;
            }
            AssemblyPartSplitSettingsV5 splitSettings;
            if (assembly.patch) splitSettings.minPartTriangles = 0u;  // shared prototypes, never merged
            const auto parts2 = SplitAssemblyPartsV5(assets, split, assembly.size, splitSettings);
            std::vector<Cooked> merged(parts2.parts.size());
            AssemblyDomainInputV5 input;
            input.threads = threads;
            input.coverage = coverage == "-" ? nullptr : &coverages.at(coverage);
            for (std::size_t p = 0u; p < parts2.parts.size(); ++p) {
                const Cooked* cooked = nullptr;
                if (parts2.parts[p].sourceAsset != kInvalidId) cooked = &parts[slot.at(assetPart[parts2.parts[p].sourceAsset])];
                else { cook(parts2.parts[p].merged, merged[p], assembly.plantScale); cooked = &merged[p]; }
                input.partTerminals.push_back(&cooked->terminal);
                input.partBoundsSphere.insert(input.partBoundsSphere.end(), cooked->sphere.begin(), cooked->sphere.end());
                input.partBoundsBox.insert(input.partBoundsBox.end(), cooked->box.begin(), cooked->box.end());
            }
            input.instances = parts2.instances;
            if (assembly.patch) {
                // Decision M1-6 / M1-4b: patches simplify their first level to 1/8, and coarse-layer
                // materials (MASK kept on the part) hand off to the ground layer instead of a coarse layer.
                input.firstSimplifyRatio = 0.125f;
                input.groundHandoff = input.coverage != nullptr;
            }
            auto result = BuildAssemblyDomainV5(input, recipe);
            std::uint64_t checks = 0u;
            std::string error;
            try { checks = ValidateAssemblyDomainV5(result); } catch (const std::exception& e) { error = e.what(); ++failures; }
            totalChecks += checks;
            if (pack && error.empty()) {
                // M1-8 pack output: domain V5 asset (bootstrapLevels = 3, §3.9) + its part instances.
                std::vector<std::uint32_t> partAssetOf(parts2.parts.size());
                for (std::size_t p = 0u; p < parts2.parts.size(); ++p) {
                    if (parts2.parts[p].sourceAsset != kInvalidId) partAssetOf[p] = std::uint32_t(slot.at(assetPart[parts2.parts[p].sourceAsset]));
                    else { partAssetOf[p] = std::uint32_t(pack->assets.size()); pack->assets.push_back(std::move(merged[p].cooked)); }
                }
                double extent = 0.0;
                for (const auto& ref : result.partRefs)
                    for (int k = 0; k < 3; ++k) extent = std::max({extent, std::abs(double(ref.bboxMin[k])), std::abs(double(ref.bboxMax[k]))});
                const int step = ChoosePositionStepLog2V5(1.25e-4 / std::max(assembly.plantScale, 1e-6), extent * 1.01 + 1e-3);
                CookEvidenceV4 evidence;
                std::vector<std::uint32_t> proxyGroupOf;
                auto domainAsset = SerializeAssemblyDomainV5(result, material, step, 3u, evidence, proxyGroupOf);
                domainAsset.assetFlags = assembly.patch ? kAssetV5ScatterPatch : kAssetV5AssemblyDomain;
                // Parts (also merged ones) always live in the species pack; a cell patch domain goes to its cell pack.
                PackState& target = assembly.cell >= 0 ? cellPacks[std::uint32_t(assembly.cell)] : *pack;
                AssemblyDomainV5 record{std::uint32_t(target.assets.size()), std::uint32_t(target.instances.size()), std::uint32_t(parts2.instances.size()), material};
                if (target.assemblySource.empty() || target.assemblySource.back() != a) {
                    AssemblyRecordV5 assemblyRecord{};
                    assemblyRecord.firstDomain = std::uint32_t(target.domains.size());
                    assemblyRecord.flags = assembly.patch ? std::uint16_t(kAssemblyScatterPatch) : std::uint16_t(0u);
                    assemblyRecord.impostor = kInvalidId;
                    assemblyRecord.lodScale = 1.0f;
                    target.assemblies.push_back(assemblyRecord);
                    target.assemblySource.push_back(a);
                }
                ++target.assemblies.back().domainCount;
                target.domains.push_back(record);
                target.assets.push_back(std::move(domainAsset));
                for (std::size_t i = 0u; i < parts2.instances.size(); ++i) {
                    PartInstanceV5 instance{};
                    std::copy(parts2.instances[i].transform.begin(), parts2.instances[i].transform.end(), instance.partToAssembly);
                    instance.partAsset = partAssetOf[parts2.instances[i].part];
                    instance.bone = 0xffffu;
                    instance.proxyGroup = proxyGroupOf[i];
                    target.instances.push_back(instance);
                }
            }
            report << (firstDomain ? "" : ",") << "{\"material\":" << material << ",\"parts\":" << parts2.parts.size()
                   << ",\"mergedComponents\":" << parts2.mergedComponents << ",\"invariantChecks\":" << checks
                   << ",\"valid\":" << (error.empty() ? "true" : "false") << ",\"error\":\"" << error << "\",\"result\":"
                   << AssemblyDomainReportJsonV5(result) << "}";
            firstDomain = false;
            std::cerr << assembly.name << " material " << material << ": " << result.partRefs.size() << " instances, level0 "
                      << result.level0Triangles << " tris, " << result.lod.levels << " levels, roots " << result.rootClusters
                      << (error.empty() ? "" : " INVALID: " + error) << "\n";
        }
        report << "]}";
    }
    const double totalMs = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
    report << "],\"invariantChecks\":" << totalChecks << ",\"invalidDomains\":" << failures << ",\"wallMilliseconds\":" << totalMs << "}";
    std::filesystem::create_directories(eengine::asset::NativePath(outDir));
    std::ofstream out(eengine::asset::NativePath(outDir + "/assembly-report.json"));
    out << report.str() << "\n";
    if (!out) throw std::runtime_error("Cannot write assembly report");
    std::string packJson;
    if (pack && failures == 0u) {
        // §3.11 split (decisions 21-23): one species pack + one cell pack per non-empty cell, plus the
        // Release-side manifest vegetation-packs.json. WritePackV7 throws when a first frame exceeds 64 MiB.
        const auto align16 = [](std::uint64_t v) { return (v + 15u) & ~std::uint64_t(15u); };
        const auto escape = [](const std::string& s) { std::string e; for (char c : s) { if (c == '\\' || c == '"') e += '\\'; e += c; } return e; };
        GeometryCookRecipeV4 productRecipe = recipe;
        productRecipe.positionQuantization = kPositionQuantizedV5;
        productRecipe.positionStepLog2 = 0;
        const Hash256 productRecipeHash = Sha256(CanonicalRecipeJson(productRecipe));
        const auto writeOne = [&](const std::string& dir, PackState& state, const std::vector<PackImportV5>& imports,
                                  const std::vector<std::string>& importPaths) {
            // Vegetation section (§3.7): directory + AssemblyDomain table; the writer owns tables 3 / 11 / 12.
            // M2-0-3: + AssetToAssembly (local asset -> Assembly) and Assembly tables. Domain assets are
            // ordinals (imported assets first, §3.11), AssetToAssembly is indexed by local asset.
            std::uint64_t importedAssets = 0u;
            for (const auto& imp : imports) importedAssets += imp.assetCount;
            std::vector<std::uint32_t> assetToAssembly;
            if (!state.assemblies.empty()) {
                assetToAssembly.assign(state.assets.size(), kInvalidId);
                for (std::uint32_t a = 0u; a < state.assemblies.size(); ++a)
                    for (std::uint32_t d = state.assemblies[a].firstDomain; d < state.assemblies[a].firstDomain + state.assemblies[a].domainCount; ++d)
                        assetToAssembly.at(std::size_t(state.domains[d].asset - importedAssets)) = a;
            }
            const std::uint64_t a2aOffset = kVegetationDirectoryBytesV5;
            const std::uint64_t assemblyOffset = align16(a2aOffset + assetToAssembly.size() * sizeof(std::uint32_t));
            const std::uint64_t domainOffset = align16(assemblyOffset + state.assemblies.size() * sizeof(AssemblyRecordV5));
            VegetationPackInputV7 vegetation;
            auto& section = vegetation.section;
            section.assign(std::size_t(align16(domainOffset + state.domains.size() * sizeof(AssemblyDomainV5))), 0u);
            for (std::uint32_t t = 0u; t < kVegetationTableCountV5; ++t) {
                VegetationTableEntryV5 entry{0u, 0u, kVegetationTableStrideV5[t]};
                if (t == kVegetationAssemblyDomain && !state.domains.empty()) { entry.offset = domainOffset; entry.count = std::uint32_t(state.domains.size()); }
                if (t == kVegetationAssetToAssembly && !assetToAssembly.empty()) { entry.offset = a2aOffset; entry.count = std::uint32_t(assetToAssembly.size()); }
                if (t == kVegetationAssembly && !state.assemblies.empty()) { entry.offset = assemblyOffset; entry.count = std::uint32_t(state.assemblies.size()); }
                std::memcpy(section.data() + t * sizeof(entry), &entry, sizeof(entry));
            }
            if (!assetToAssembly.empty()) std::memcpy(section.data() + a2aOffset, assetToAssembly.data(), assetToAssembly.size() * sizeof(std::uint32_t));
            if (!state.assemblies.empty()) std::memcpy(section.data() + assemblyOffset, state.assemblies.data(), state.assemblies.size() * sizeof(AssemblyRecordV5));
            if (!state.domains.empty()) std::memcpy(section.data() + domainOffset, state.domains.data(), state.domains.size() * sizeof(AssemblyDomainV5));
            vegetation.partInstances = state.instances;
            vegetation.imports = imports;
            std::vector<std::uint32_t> sourceIndices(state.assets.size());
            std::iota(sourceIndices.begin(), sourceIndices.end(), 0u);
            std::filesystem::create_directories(eengine::asset::NativePath(dir));
            const std::uint32_t assetCount = std::uint32_t(state.assets.size());
            auto written = WritePackV7(dir, std::move(state.assets), sourceIndices, productRecipeHash, vegetation, threads, importPaths);
            std::cerr << "OEGPACK 7 " << written.path << ": " << written.fileBytes << " bytes, firstFrameEnd " << written.firstFrameEnd << "\n";
            return std::pair{std::move(written), assetCount};
        };
        const auto summaryOf = [&](const std::string& path) { return ValidateOegPackV7File(path, false); };
        const auto relative = [&](const std::string& path) {
            return std::filesystem::path(eengine::asset::NativePath(path)).lexically_relative(std::filesystem::path(eengine::asset::NativePath(packPath))).generic_string();
        };
        // Species pack: own index space, no imports.
        auto [species, speciesAssets] = writeOne(packPath + "/species", *pack, {}, {});
        const auto speciesSummary = summaryOf(species.path);
        PackImportV5 speciesImport{};
        std::memcpy(speciesImport.packContentHash, speciesSummary.packContentHash.data(), 32u);
        speciesImport.assetCount = speciesSummary.assetCount;
        std::ostringstream manifest, pj;
        manifest.precision(9);
        const auto hex = [](const Hash256& h) { static const char* d = "0123456789abcdef"; std::string s; for (auto b : h) { s += d[b >> 4]; s += d[b & 15]; } return s; };
        manifest << "{\"schema\":\"eengine-vegetation-packs-v1\",\"species\":{\"file\":\"" << escape(relative(species.path)) << "\",\"packContentHash\":\""
                 << hex(speciesSummary.packContentHash) << "\",\"fileBytes\":" << species.fileBytes << ",\"firstFrameEnd\":" << species.firstFrameEnd
                 << ",\"assetCount\":" << speciesAssets << "},\"cells\":[";
        pj << ",\"pack\":{\"species\":{\"path\":\"" << escape(species.path) << "\",\"fileBytes\":" << species.fileBytes << ",\"firstFrameEnd\":"
           << species.firstFrameEnd << ",\"bootstrapPages\":" << species.bootstrapPageCount << "},\"cells\":[";
        bool firstCell = true;
        std::uint64_t maxCellFirstFrame = 0u;
        for (auto& [index, state] : cellPacks) {
            // Asset index space: imported species assets first, then this pack's own (§3.11).
            for (auto& d : state.domains) d.asset += speciesAssets;
            const auto& cell = cells.at(index);
            auto [written, own] = writeOne(packPath + "/cell-" + std::to_string(index), state, {speciesImport}, {species.path});
            const auto summary = summaryOf(written.path);
            maxCellFirstFrame = std::max(maxCellFirstFrame, written.firstFrameEnd);
            manifest << (firstCell ? "" : ",") << "{\"cell\":" << index << ",\"coord\":[" << cell.cx << "," << cell.cz << "],\"boundsMin\":["
                     << cell.bounds[0] << "," << cell.bounds[1] << "," << cell.bounds[2] << "],\"boundsMax\":[" << cell.bounds[3] << ","
                     << cell.bounds[4] << "," << cell.bounds[5] << "],\"file\":\"" << escape(relative(written.path)) << "\",\"packContentHash\":\""
                     << hex(summary.packContentHash) << "\",\"fileBytes\":" << written.fileBytes << ",\"firstFrameEnd\":" << written.firstFrameEnd
                     << ",\"assetCount\":" << own << ",\"domains\":" << summary.assetCount << "}";
            pj << (firstCell ? "" : ",") << "{\"cell\":" << index << ",\"fileBytes\":" << written.fileBytes << ",\"firstFrameEnd\":" << written.firstFrameEnd << "}";
            firstCell = false;
        }
        manifest << "]}";
        pj << "],\"cellPacks\":" << cellPacks.size() << ",\"maxCellFirstFrameEnd\":" << maxCellFirstFrame << "}";
        std::ofstream mf(eengine::asset::NativePath(packPath + "/vegetation-packs.json"));
        mf << manifest.str() << "\n";
        if (!mf) throw std::runtime_error("Cannot write vegetation-packs.json");
        packJson = pj.str();
    }
    std::cout << "{\"assemblies\":" << assemblies.size() << ",\"parts\":" << parts.size() << ",\"invariantChecks\":" << totalChecks
              << ",\"invalidDomains\":" << failures << ",\"wallMilliseconds\":" << totalMs << packJson << "}\n";
    return failures == 0u ? 0 : 1;
}
}

int RunCommand(int argc, char** argv) {
    try {
        if (argc < 2) { PrintUsage(); return 2; }
        if (std::string(argv[1]) == "release") {
            prepared.reset();
            if (!preparedPath.empty()) eengine::asset::TrimGltfSourceSession(preparedPath);
            PROCESS_MEMORY_COUNTERS_EX counters{}; counters.cb = sizeof(counters);
            if (!GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&counters), sizeof(counters)))
                throw std::runtime_error("Cannot read idle native process commit");
            std::cout << "{\"retainedBytes\":" << counters.PrivateUsage << "}\n";
            return 0;
        }
        if (std::string(argv[1]) == "catalog") {
            if (argc != 4) throw std::runtime_error("catalog requires source and placement spool paths");
            std::cout << eengine::asset::InspectGltfCatalog(argv[2], argv[3]) << "\n";
            return 0;
        }
        if (std::string(argv[1]) == "validate") {
            if (argc < 3) { PrintUsage(); return 2; }
            bool metadataOnly = false;
            std::vector<std::string> importPaths;
            for (int i = 3; i < argc; ++i) {
                const std::string option = argv[i];
                if (option == "--metadata-only") metadataOnly = true;
                else if (option == "--import" && i + 1 < argc) importPaths.emplace_back(argv[++i]);
                else throw std::runtime_error("unknown validate option: " + option);
            }
            if (eengine::asset::ReadOegPackFormatMajor(argv[2]) == eengine::asset::kOegPackFormatMajorV5) {
                const auto summary = eengine::asset::ValidateOegPackV7File(argv[2], !metadataOnly, importPaths);
                std::cout << "{\"valid\":true,\"formatMajor\":7,\"path\":\"" << argv[2] << "\",\"fileBytes\":" << summary.fileBytes
                          << ",\"pageBlobOffset\":" << summary.pageBlobOffset << ",\"bootstrapPages\":" << summary.bootstrapPageCount
                          << ",\"firstFrameEnd\":" << summary.firstFrameEnd << "}\n";
                return 0;
            }
            eengine::asset::ValidateOegPackV4File(argv[2], !metadataOnly);
            std::cout << "{\"valid\":true,\"path\":\"" << argv[2] << "\"}\n";
            return 0;
        }
        if (std::string(argv[1]) == "geometry-v5-report") {
            if (argc != 4 && argc != 6) throw std::runtime_error("geometry-v5-report requires a list file and an output directory");
            std::uint32_t threads = std::max(1u, std::thread::hardware_concurrency());
            if (argc == 6) {
                if (std::string(argv[4]) != "--threads") throw std::runtime_error("unknown geometry-v5-report option");
                threads = std::max(1u, ParseU32(argv[5], "threads"));
            }
            return RunGeometryV5Report(argv[2], argv[3], threads);
        }
        if (std::string(argv[1]) == "vegetation-assembly") {
            if (argc < 4 || argc % 2 != 0) throw std::runtime_error("vegetation-assembly requires a job file and an output directory");
            std::uint32_t threads = std::max(1u, std::thread::hardware_concurrency());
            std::string packDir;
            for (int i = 4; i + 1 < argc; i += 2) {
                const std::string option = argv[i];
                if (option == "--threads") threads = std::max(1u, ParseU32(argv[i + 1], "threads"));
                else if (option == "--pack") packDir = argv[i + 1];
                else throw std::runtime_error("unknown vegetation-assembly option");
            }
            return RunVegetationAssembly(argv[2], argv[3], threads, packDir);
        }
        if (std::string(argv[1]) == "cardify") {
            if (argc < 5) throw std::runtime_error("cardify requires input prototype, coverage image and output prototype");
            eengine::asset::CardifySettingsV5 settings;
            settings.threads = std::max(1u, std::thread::hardware_concurrency());
            for (int i = 5; i < argc; ++i) {
                const std::string option = argv[i];
                if (i + 1 >= argc) throw std::runtime_error("missing value for " + option);
                const std::string value = argv[++i];
                if (option == "--tolerance") settings.toleranceTexels = ParseFloat(value, "tolerance");
                else if (option == "--min-area") settings.minAreaTexels = ParseFloat(value, "min-area");
                else if (option == "--cap") settings.triangleCap = ParseU32(value, "cap");
                else if (option == "--retries") settings.maxRetries = ParseU32(value, "retries");
                else if (option == "--threads") settings.threads = std::max(1u, ParseU32(value, "threads"));
                else if (option == "--iou-samples") settings.iouSampleTriangles = ParseU32(value, "iou-samples");
                else if (option == "--world-tolerance") settings.worldToleranceMetres = ParseFloat(value, "world-tolerance");
                else if (option == "--world-min-area") settings.worldMinAreaMetres2 = ParseFloat(value, "world-min-area");
                else if (option == "--world-scale") settings.worldScale = ParseFloat(value, "world-scale");
                else throw std::runtime_error("unknown cardify option: " + option);
            }
            auto asset = eengine::asset::ReadCanonicalPrototype(argv[2]);
            const auto image = eengine::asset::ReadCoverageImageV5(argv[3]);
            eengine::asset::CardifyReportV5 report;
            std::uint32_t cardified = 0u;
            for (auto& domain : asset.domains) {
                if (!(domain.meshletFlags & eengine::asset::kMeshletMask)) continue;
                eengine::asset::CardifyDomainV5(domain, image, settings, report);
                ++cardified;
            }
            if (cardified == 0u) throw std::runtime_error("cardify input has no MASK domain");
            eengine::asset::FinalizeCanonicalGeometryAssetV4(asset);
            eengine::asset::WriteCanonicalPrototype(argv[4], asset);
            std::cout << "{\"cardifiedDomains\":" << cardified << ",\"canonicalHash\":\"" << eengine::asset::Hex(asset.sourceHash)
                      << "\",\"report\":" << eengine::asset::CardifyReportJsonV5(report) << "}\n";
            return 0;
        }
        const std::string input = argv[1];
        std::string output;
        std::string canonicalOutput;
        bool prepareOnly = false, consumePrepared = false;
        std::string domainOutput;
        std::string domainOutputV5;          // P1-2, --pack-format 7 --domain-output only
        double maxInstanceScale = 0.0;       // P1-2, selects the V5 domain step (§3.5)
        std::int32_t domainPositionStepLog2 = 0;
        std::uint32_t threads = std::max(1u, std::thread::hardware_concurrency());
        std::uint32_t sdfThreads = 0u;
        std::int32_t positionStepLog2 = eengine::asset::kAutoPositionStepV7;  // M2-1c-i, --pack-format 7 only
        std::uint32_t packFormat = 6u;  // M2-1b: 7 = OEGPACK 7 / ABI V5 plain cook; 6 removed in M2-1d
        std::uint64_t shardBytes = 256ull * 1024ull * 1024ull;
        std::uint64_t memoryLimit = 2ull * 1024ull * 1024ull * 1024ull;
        eengine::asset::GeometryCookRecipeV4 recipe;
        eengine::asset::GltfImportSelection selection;
        for (int i = 2; i < argc; ++i) {
            const std::string option = argv[i];
            if (i + 1 >= argc) throw std::runtime_error("missing value for " + option);
            const std::string value = argv[++i];
            if (option == "--prepare-only") prepareOnly = ParseU64(value, "prepare-only") == 1u;
            else if (option == "--prepared") consumePrepared = ParseU64(value, "prepared") == 1u;
            else if (option == "--out") output = value;
            else if (option == "--canonical-output") canonicalOutput = value;
            else if (option == "--canonical-input") selection.canonicalInput = ParseU64(value, "canonical-input") == 1u;
            else if (option == "--domain-list") selection.domainList = ParseU64(value, "domain-list") == 1u;
            else if (option == "--domain-output") domainOutput = value;
            else if (option == "--domain-output-v5") domainOutputV5 = value;
            else if (option == "--max-instance-scale") {
                if (value.empty() || value.find_first_not_of("0123456789.eE+-") != std::string::npos)
                    throw std::runtime_error("Invalid --max-instance-scale");
                maxInstanceScale = std::stod(value);
                if (!(maxInstanceScale > 0.0) || !std::isfinite(maxInstanceScale)) throw std::runtime_error("Invalid --max-instance-scale");
            }
            else if (option == "--threads") threads = ParseU32(value, "threads");
            else if (option == "--sdf-threads") sdfThreads = ParseU32(value, "sdf-threads");
            else if (option == "--memory-limit") memoryLimit = ParseU64(value, "memory-limit");
            else if (option == "--domain-bytes") selection.cookedDomainCapacityBytes = ParseU64(value, "domain-bytes");
            else if (option == "--mesh") selection.mesh = ParseU32(value, "mesh");
            else if (option == "--primitive") selection.primitive = ParseU32(value, "primitive");
            else if (option == "--prototype") selection.prototypeOnly = ParseU64(value, "prototype") == 1u;
            else if (option == "--emit-mask") selection.emissionMask = ParseU32(value, "emit-mask");
            else if (option == "--cook-mask") selection.cookMask = ParseU32(value, "cook-mask");
            else if (option == "--normal-uv") {
                if (value != "-1" && value != "0" && value != "1") throw std::runtime_error("Invalid normal UV set");
                selection.normalUvSet = std::stoi(value);
            }
            else if (option.starts_with("--uv-weight-") && option.size() == 13u && option.back() >= '0' && option.back() <= '3')
                selection.uvWeights[option.back() - '0'] = ParseFloat(value, "UV weight");
            else if (option == "--pack-format") {
                if (value != "6" && value != "7") throw std::runtime_error("--pack-format must be 6 or 7");
                packFormat = std::uint32_t(value[0] - '0');
            }
            else if (option == "--position-step-log2") {
                std::size_t used = 0u; const int k = std::stoi(value, &used);
                if (used != value.size()) throw std::runtime_error("Invalid --position-step-log2");
                positionStepLog2 = k;
            }
            else if (option == "--shard-bytes") shardBytes = ParseU64(value, "shard-bytes");
            else if (option == "--meshlet-vertices") recipe.meshletMaxVertices = ParseU32(value, "meshlet-vertices");
            else if (option == "--meshlet-triangles") recipe.meshletMaxTriangles = ParseU32(value, "meshlet-triangles");
            else if (option == "--group-meshlets") recipe.groupTargetMeshlets = ParseU32(value, "group-meshlets");
            else if (option == "--simplify-ratio") recipe.simplifyTargetRatio = ParseFloat(value, "simplify-ratio");
            else if (option == "--hierarchy-algorithm") recipe.hierarchyAlgorithmVersion = value;
            else if (option == "--border-dilation") recipe.borderDilation = value;
            else if (option == "--bootstrap-budget") recipe.bootstrapGeometryBudgetBytes = ParseU64(value, "bootstrap-budget");
            else throw std::runtime_error("unknown option: " + option);
        }
        if (output.empty() && canonicalOutput.empty() && domainOutput.empty() && !prepareOnly) throw std::runtime_error("--out, --domain-output or --canonical-output is required");
        if (threads == 0u) throw std::runtime_error("--threads must be positive");
        if (selection.cookedDomainCapacityBytes == 0u || selection.cookedDomainCapacityBytes > SIZE_MAX)
            throw std::runtime_error("Cooked domain capacity must fit the host address space");
        struct JobHandle {
            HANDLE value = nullptr;
            ~JobHandle() { if (value) CloseHandle(value); }
        };
        static JobHandle job;
        if (memoryLimit != 0u) {
            if (memoryLimit > SIZE_MAX) throw std::runtime_error("memory limit exceeds host capacity");
            const bool attach = !job.value;
            if (attach) job.value = CreateJobObjectA(nullptr, nullptr);
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_PROCESS_MEMORY;
            limits.ProcessMemoryLimit = SIZE_T(memoryLimit);
            if (!job.value || !SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) ||
                (attach && !AssignProcessToJobObject(job.value, GetCurrentProcess()))) {
                throw std::runtime_error("cannot install process memory limit: " + std::to_string(GetLastError()));
            }
        }
        if (prepareOnly) {
            prepared.reset();
            const auto started = std::chrono::steady_clock::now();
            selection.prototypeOnly = true;
            auto imported = eengine::asset::ImportGltfCanonical(input, selection);
            prepared = std::make_unique<eengine::asset::CanonicalGeometryAsset>(std::move(imported.assets.at(0)));
            preparedPath = input;
            PROCESS_MEMORY_COUNTERS_EX counters{}; counters.cb = sizeof(counters);
            if (!GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&counters), sizeof(counters)))
                throw std::runtime_error("Cannot read import process peak");
            std::uint64_t bytes = 0u;
            for (const auto& domain : prepared->domains) bytes += domain.vertices.size() * sizeof(eengine::asset::CanonicalVertex) + domain.indices.size() * 4u;
            std::cout << "{\"canonicalHash\":\"" << eengine::asset::Hex(prepared->sourceHash) << "\",\"workingGeometryBytes\":" << bytes << ",\"boundsMin\":[";
            for (unsigned axis = 0u; axis < 3u; ++axis) std::cout << (axis ? "," : "") << prepared->boundsMin[axis];
            std::cout << "],\"boundsMax\":[";
            for (unsigned axis = 0u; axis < 3u; ++axis) std::cout << (axis ? "," : "") << prepared->boundsMax[axis];
            std::cout << "],\"importMs\":" << std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count()
                      << ",\"peakWorkingBytes\":" << counters.PeakWorkingSetSize << "}\n";
            return 0;
        }
        eengine::asset::CookEvidenceV4 domainEvidence;
        if (!domainOutput.empty()) {
            if (consumePrepared && (!prepared || preparedPath != input)) throw std::runtime_error("Prepared geometry session mismatch");
            auto canonical = consumePrepared ? std::move(*prepared) : eengine::asset::ReadCanonicalPrototype(input);
            if (consumePrepared) prepared.reset();
            if (packFormat == 7u) {
                // P1-2: one cook writes the exact V4 leaf domain (mesh SDF source, byte-identical to the
                // OEGPACK 6 path) and the ABI V5 domain that the OEGPACK 7 pack carries.
                if (domainOutputV5.empty() || !(maxInstanceScale > 0.0) || !std::isfinite(maxInstanceScale))
                    throw std::runtime_error("--pack-format 7 --domain-output requires --domain-output-v5 and --max-instance-scale");
                eengine::asset::GeometryCookRecipeV4 v5 = recipe;
                v5.positionQuantization = eengine::asset::kPositionQuantizedV5;
                double extent = 0.0;
                for (int k = 0; k < 3; ++k) extent = std::max({extent, std::abs(double(canonical.boundsMin[k])), std::abs(double(canonical.boundsMax[k]))});
                v5.positionStepLog2 = positionStepLog2 != eengine::asset::kAutoPositionStepV7 ? positionStepLog2
                    : eengine::asset::ChoosePositionStepLog2V5(1.25e-4 / std::max(maxInstanceScale, 1e-6), extent * 1.01 + 1e-3);
                eengine::asset::CookEvidenceV4 v5Evidence;
                const auto domainV5 = eengine::asset::CookGeometryAssetV5(canonical, v5, v5Evidence, {threads});
                eengine::asset::WriteCookedGeometryDomainV5(domainOutputV5, domainV5, selection.cookedDomainCapacityBytes);
                (void)eengine::asset::ReadCookedGeometryDomainV5(domainOutputV5, selection.cookedDomainCapacityBytes);
                domainPositionStepLog2 = v5.positionStepLog2;
            } else if (!domainOutputV5.empty() || maxInstanceScale != 0.0) {
                throw std::runtime_error("--domain-output-v5 and --max-instance-scale require --pack-format 7");
            }
            const auto domain = eengine::asset::CookGeometryAssetV4(canonical, recipe, domainEvidence, {threads});
            eengine::asset::WriteCookedGeometryDomain(domainOutput, domain, selection.cookedDomainCapacityBytes);
            PROCESS_MEMORY_COUNTERS_EX counters{}; counters.cb = sizeof(counters);
            if (!GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&counters), sizeof(counters)))
                throw std::runtime_error("Cannot read domain process peak");
            domainEvidence.peakWorkingBytes = counters.PeakWorkingSetSize;
        } else if (!canonicalOutput.empty()) {
            const auto started = std::chrono::steady_clock::now();
            selection.prototypeOnly = true;
            const auto imported = eengine::asset::ImportGltfCanonical(input, selection);
            eengine::asset::WriteCanonicalPrototype(canonicalOutput, imported.assets.at(0));
            PROCESS_MEMORY_COUNTERS_EX counters{};
            counters.cb = sizeof(counters);
            if (!GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&counters), sizeof(counters))) throw std::runtime_error("Cannot read canonical process peak");
            std::cout << "{\"canonicalHash\":\"" << eengine::asset::Hex(imported.assets.at(0).sourceHash)
                      << "\",\"boundsMin\":[";
            for (unsigned axis = 0u; axis < 3u; ++axis) std::cout << (axis ? "," : "") << imported.assets.at(0).boundsMin[axis];
            std::cout << "],\"boundsMax\":[";
            for (unsigned axis = 0u; axis < 3u; ++axis) std::cout << (axis ? "," : "") << imported.assets.at(0).boundsMax[axis];
            std::cout << "],\"canonicalMs\":" << std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count()
                      << ",\"peakWorkingBytes\":" << counters.PeakWorkingSetSize << "}\n";
            return 0;
        }
        if (packFormat != 7u && positionStepLog2 != eengine::asset::kAutoPositionStepV7) throw std::runtime_error("--position-step-log2 requires --pack-format 7");
        const auto result = !domainOutput.empty() ? eengine::asset::WriteSceneResultV4{}
            : packFormat == 7u ? eengine::asset::CookAndWriteSceneV7(input, output, recipe, threads, selection, positionStepLog2, sdfThreads)
            : eengine::asset::CookAndWriteSceneV4(input, output, recipe, shardBytes, threads, selection, sdfThreads);
        const auto& e = domainOutput.empty() ? result.evidence : domainEvidence;
        std::string scenePath = result.scenePath;
        std::replace(scenePath.begin(), scenePath.end(), '\\', '/');
        std::cout << "{\"scene\":\"" << scenePath << "\",\"packs\":" << result.packs.size()
                  << ",\"sourceBytes\":" << e.sourceBytes << ",\"uniqueGeometryBytes\":" << e.uniqueGeometryBytes
                  << ",\"leafMeshlets\":" << e.leafMeshlets << ",\"parentMeshlets\":" << e.parentMeshlets
                  << ",\"groups\":" << e.groups << ",\"hierarchyNodes\":" << e.hierarchyNodes
                  << ",\"hierarchyBytes\":" << e.hierarchyBytes << ",\"pageCount\":" << e.pageCount
                  << ",\"compressedPageBytes\":" << e.compressedPageBytes << ",\"decodedPageBytes\":" << e.decodedPageBytes
                  << ",\"compressionRatio\":" << (e.decodedPageBytes == 0u ? 0.0 : double(e.compressedPageBytes) / double(e.decodedPageBytes))
                  << ",\"wastedPaddingBytes\":" << e.wastedPaddingBytes << ",\"bootstrapPageCount\":" << e.bootstrapPageCount
                  << ",\"bootstrapGeometryBytes\":" << e.bootstrapGeometryBytes << ",\"meanPageFill\":" << e.meanPageFill
                  << ",\"p50PageFill\":" << e.p50PageFill << ",\"p95PageFill\":" << e.p95PageFill
                  << ",\"pageFillWarning\":" << (e.meanPageFill < 0.70 ? "true" : "false")
                  << ",\"vertexDuplicationRatio\":" << e.vertexDuplicationRatio
                  << ",\"sourceCanonicalVertices\":" << e.sourceCanonicalVertices
                  << ",\"sourceTriangles\":" << e.sourceTriangles
                  << ",\"leafVertices\":" << e.leafVertices << ",\"parentVertices\":" << e.parentVertices
                  << ",\"leafTriangles\":" << e.leafTriangles << ",\"parentTriangles\":" << e.parentTriangles
                  << ",\"simplificationFallbackGroups\":" << e.simplificationFallbackGroups
                  << ",\"sourceLockedVertices\":" << e.sourceLockedVertices
                  << ",\"sourceContactVertices\":" << e.sourceContactVertices
                  << ",\"sourceOpenEdges\":" << e.sourceOpenEdges
                  << ",\"sourceNonManifoldEdges\":" << e.sourceNonManifoldEdges
                  << ",\"sourceConflictingEdges\":" << e.sourceConflictingEdges
                  << ",\"terminalGroups\":" << e.terminalGroups
                  << ",\"terminalPayloadBytes\":" << e.terminalPayloadBytes
                  << ",\"lockWallMilliseconds\":" << e.lockWallMilliseconds
                  << ",\"clodWallMilliseconds\":" << e.clodWallMilliseconds
                  << ",\"coverageWallMilliseconds\":" << e.coverageWallMilliseconds
                  << ",\"identityWallMilliseconds\":" << e.identityWallMilliseconds
                  << ",\"groupSerializationMilliseconds\":" << e.groupSerializationMilliseconds
                  << ",\"cookWallMilliseconds\":" << e.cookWallMilliseconds
                  << ",\"sdfBricks\":" << e.sdfBricks << ",\"sdfPages\":" << e.sdfPages
                  << ",\"sdfDecodedBytes\":" << e.sdfDecodedBytes << ",\"sdfCompressedBytes\":" << e.sdfCompressedBytes
                  << ",\"sdfMaskTrianglesExcluded\":" << e.sdfMaskTrianglesExcluded
                  << ",\"sdfMaskTrianglesResolved\":" << e.sdfMaskTrianglesResolved
                  << ",\"sdfMaskOutputTriangles\":" << e.sdfMaskOutputTriangles
                  << ",\"sdfMaskCoverageConflicts\":" << e.sdfMaskCoverageConflicts
                  << ",\"sdfBlendTrianglesExcluded\":" << e.sdfBlendTrianglesExcluded
                  << ",\"sdfWallMilliseconds\":" << e.sdfWallMilliseconds
                  << ",\"positionStepLog2\":" << domainPositionStepLog2
                  << ",\"peakWorkingBytes\":" << e.peakWorkingBytes << "}\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "eengine-asset-cooker: " << error.what() << "\n";
        PROCESS_MEMORY_COUNTERS_EX counters{};
        counters.cb = sizeof(counters);
        if (GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&counters), sizeof(counters))) {
            std::cerr << "peakWorkingBytes=" << counters.PeakWorkingSetSize
                      << " peakCommitBytes=" << counters.PeakPagefileUsage << "\n";
        }
        return 1;
    }
}

int main(int argc, char** argv) {
    if (argc == 2 && std::string(argv[1]) == "source-session") {
        _setmode(_fileno(stdin), _O_BINARY);
        struct ReadLease {
            std::vector<HANDLE> files;
            ~ReadLease() { for (const auto file : files) CloseHandle(file); }
        } lease;
        try {
            std::uint32_t count = 0u;
            if (!std::cin.read(reinterpret_cast<char*>(&count), 4u) || count == 0u || count > 65536u)
                throw std::runtime_error("Invalid source lease file count");
            for (std::uint32_t i = 0u; i < count; ++i) {
                std::uint32_t length = 0u;
                if (!std::cin.read(reinterpret_cast<char*>(&length), 4u) || length == 0u || length > 1048576u)
                    throw std::runtime_error("Invalid source lease path length");
                std::string path(length, '\0');
                if (!std::cin.read(path.data(), length) || path.find('\0') != std::string::npos)
                    throw std::runtime_error("Invalid source lease path");
                const auto file = CreateFileW(eengine::asset::NativePath(path).c_str(), GENERIC_READ,
                    FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
                if (file == INVALID_HANDLE_VALUE)
                    throw std::runtime_error("Cannot acquire immutable source lease: " + std::to_string(GetLastError()));
                lease.files.push_back(file);
            }
            std::cout << "{\"sourceLease\":1}\n" << std::flush;
            char value;
            if (std::cin.get(value)) throw std::runtime_error("Source lease accepts only pipe closure after admission");
            return std::cin.eof() ? 0 : 1;
        } catch (const std::exception& error) {
            std::cerr << error.what() << '\n';
            return 1;
        }
    }
    if (argc != 2 || std::string(argv[1]) != "--worker") {
#ifdef _WIN32
        int wargc = 0;
        LPWSTR* argvW = CommandLineToArgvW(GetCommandLineW(), &wargc);
        if (!argvW) return 1;
        std::vector<std::string> utf8Args;
        utf8Args.reserve(static_cast<std::size_t>(wargc));
        for (int i = 0; i < wargc; ++i) utf8Args.push_back(eengine::asset::WideToUtf8(argvW[i]));
        LocalFree(argvW);
        std::vector<char*> ptrs;
        ptrs.reserve(utf8Args.size());
        for (auto& value : utf8Args) ptrs.push_back(value.data());
        return RunCommand(int(ptrs.size()), ptrs.data());
#else
        return RunCommand(argc, argv);
#endif
    }
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    // Length-prefixed argv, never shell text. One in-flight command per worker.
    while (true) {
        std::uint32_t count = 0u;
        if (!std::cin.read(reinterpret_cast<char*>(&count), 4u)) return std::cin.eof() ? 0 : 1;
        if (count == 0u || count > 128u) return 2;
        std::vector<std::string> values(count + 1u);
        values[0] = argv[0];
        for (std::uint32_t i = 1u; i <= count; ++i) {
            std::uint32_t length = 0u;
            if (!std::cin.read(reinterpret_cast<char*>(&length), 4u) || length > 1048576u) return 2;
            values[i].resize(length);
            if (!std::cin.read(values[i].data(), length)) return 2;
            if (values[i].find('\0') != std::string::npos) return 2;
        }
        std::vector<char*> args;
        for (auto& value : values) args.push_back(value.data());
        std::ostringstream output;
        const auto cpuBefore = ReadProcessCpuTime();
        auto* previous = std::cout.rdbuf(output.rdbuf());
        const auto status = std::uint32_t(RunCommand(int(args.size()), args.data()));
        std::cout.rdbuf(previous);
        const auto cpuAfter = ReadProcessCpuTime();
        auto text = output.str();
        if (status == 0u) {
            const auto end = text.find_last_not_of("\r\n\t ");
            if (end == std::string::npos || text[end] != '}') return 2;
            std::ostringstream receipt;
            receipt << ",\"taskCpuUserMs\":" << double(cpuAfter.user - cpuBefore.user) / 10000.0
                << ",\"taskCpuKernelMs\":" << double(cpuAfter.kernel - cpuBefore.kernel) / 10000.0 << "}\n";
            text.replace(end, text.size() - end, receipt.str());
        }
        if (text.size() > 64u * 1024u * 1024u) return 2;
        const auto length = std::uint32_t(text.size());
        std::cout.write(reinterpret_cast<const char*>(&status), 4u);
        std::cout.write(reinterpret_cast<const char*>(&length), 4u);
        std::cout.write(text.data(), length);
        std::cout.flush();
        if (!std::cout) return 1;
    }
}
