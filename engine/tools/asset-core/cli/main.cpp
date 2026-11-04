#include "eengine_asset/OegPackWriter.h"
#include "eengine_asset/CanonicalGeometry.h"
#include "eengine_asset/CookedGeometryDomain.h"
#include <chrono>

#include <algorithm>
#include <cstdlib>
#include <iostream>
#include <stdexcept>
#include <string>
#include <thread>
#include <limits>
#include <windows.h>
#include <psapi.h>

namespace {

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
        << "eengine-asset-cooker validate <pack.oegpack> [--metadata-only]\n"
        << "Options:\n"
        << "  --threads N                 bounded geometry build concurrency\n"
        << "  --memory-limit N            hard process commit limit in bytes (Windows)\n"
        << "  --domain-bytes N            maximum LOD intermediate / assembly input bytes\n"
        << "  --shard-bytes N             target compressed pack shard size\n"
        << "  --meshlet-vertices N        cook profile, maximum 128\n"
        << "  --meshlet-triangles N       cook profile, maximum 128\n"
        << "  --group-meshlets N          target geometry partition size\n"
        << "  --simplify-ratio X          attribute-aware simplification target\n"
        << "  --bootstrap-budget N        maximum decoded bootstrap bytes\n";
}

}  // namespace

int main(int argc, char** argv) {
    try {
        if (argc < 2) { PrintUsage(); return 2; }
        if (std::string(argv[1]) == "catalog") {
            if (argc != 3) throw std::runtime_error("catalog requires one source path");
            std::cout << eengine::asset::InspectGltfCatalog(argv[2]) << "\n";
            return 0;
        }
        if (std::string(argv[1]) == "validate") {
            if (argc < 3) { PrintUsage(); return 2; }
            const bool metadataOnly = argc >= 4 && std::string(argv[3]) == "--metadata-only";
            eengine::asset::ValidateOegPackV4File(argv[2], !metadataOnly);
            std::cout << "{\"valid\":true,\"path\":\"" << argv[2] << "\"}\n";
            return 0;
        }
        const std::string input = argv[1];
        std::string output;
        std::string canonicalOutput;
        std::string domainOutput;
        std::uint32_t threads = std::max(1u, std::thread::hardware_concurrency());
        std::uint64_t shardBytes = 256ull * 1024ull * 1024ull;
        std::uint64_t memoryLimit = 2ull * 1024ull * 1024ull * 1024ull;
        eengine::asset::GeometryCookRecipeV4 recipe;
        eengine::asset::GltfImportSelection selection;
        for (int i = 2; i < argc; ++i) {
            const std::string option = argv[i];
            if (i + 1 >= argc) throw std::runtime_error("missing value for " + option);
            const std::string value = argv[++i];
            if (option == "--out") output = value;
            else if (option == "--canonical-output") canonicalOutput = value;
            else if (option == "--canonical-input") selection.canonicalInput = ParseU64(value, "canonical-input") == 1u;
            else if (option == "--domain-list") selection.domainList = ParseU64(value, "domain-list") == 1u;
            else if (option == "--domain-output") domainOutput = value;
            else if (option == "--threads") threads = ParseU32(value, "threads");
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
            else if (option == "--shard-bytes") shardBytes = ParseU64(value, "shard-bytes");
            else if (option == "--meshlet-vertices") recipe.meshletMaxVertices = ParseU32(value, "meshlet-vertices");
            else if (option == "--meshlet-triangles") recipe.meshletMaxTriangles = ParseU32(value, "meshlet-triangles");
            else if (option == "--group-meshlets") recipe.groupTargetMeshlets = ParseU32(value, "group-meshlets");
            else if (option == "--simplify-ratio") recipe.simplifyTargetRatio = ParseFloat(value, "simplify-ratio");
            else if (option == "--bootstrap-budget") recipe.bootstrapGeometryBudgetBytes = ParseU64(value, "bootstrap-budget");
            else throw std::runtime_error("unknown option: " + option);
        }
        if (output.empty() && canonicalOutput.empty() && domainOutput.empty()) throw std::runtime_error("--out, --domain-output or --canonical-output is required");
        if (threads == 0u) throw std::runtime_error("--threads must be positive");
        if (selection.cookedDomainCapacityBytes == 0u || selection.cookedDomainCapacityBytes > SIZE_MAX ||
            (memoryLimit != 0u && selection.cookedDomainCapacityBytes > memoryLimit))
            throw std::runtime_error("Cooked domain capacity must fit the host and process memory limit");
        struct JobHandle {
            HANDLE value = nullptr;
            ~JobHandle() { if (value) CloseHandle(value); }
        } job;
        if (memoryLimit != 0u) {
            if (memoryLimit > SIZE_MAX) throw std::runtime_error("memory limit exceeds host capacity");
            job.value = CreateJobObjectA(nullptr, nullptr);
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_PROCESS_MEMORY;
            limits.ProcessMemoryLimit = SIZE_T(memoryLimit);
            if (!job.value || !SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) ||
                !AssignProcessToJobObject(job.value, GetCurrentProcess())) {
                throw std::runtime_error("cannot install process memory limit: " + std::to_string(GetLastError()));
            }
        }
        eengine::asset::CookEvidenceV4 domainEvidence;
        if (!domainOutput.empty()) {
            const auto canonical = eengine::asset::ReadCanonicalPrototype(input);
            const auto domain = eengine::asset::CookGeometryAssetV4(canonical, recipe, domainEvidence);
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
        const auto result = domainOutput.empty() ? eengine::asset::CookAndWriteSceneV4(input, output, recipe, shardBytes, threads, selection)
            : eengine::asset::WriteSceneResultV4{};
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
                  << ",\"cookWallMilliseconds\":" << e.cookWallMilliseconds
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
