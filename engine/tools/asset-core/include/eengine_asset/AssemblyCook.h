#pragma once

// Vegetation assemblies: part split (§5.5), assembly coarse-layer DAG and PART_PROXY (§5.6).
// Contract: docs/design/eengine-vegetation-implementation-2026-11.md.
//
// A plant is an assembly; an assembly has one material domain per material. Each domain
// owns part instances (a part asset + a part -> assembly affine). The coarse layer of a
// domain is a cluster DAG whose level 0 is a copy of every part instance's terminal (root)
// clusters, transformed to assembly space; every level-0 cluster refines to the PART_PROXY
// of its part instance, whose error E_proxy is also the PART_REF node's maxParentError:
//   PART_REF expanded  <=>  E_proxy >  t
//   level-0 copy drawn <=>  E_proxy <= t < error(level-0 group)
// so for every threshold t exactly one representation of each part answers.

#include "Cardify.h"
#include "GeometryCooker.h"

#include <array>
#include <cstdint>
#include <string>
#include <vector>

namespace eengine::asset {

/** Terminal (root) clusters of one cooked material domain, in asset space. */
struct TerminalClusterV5 {
    std::vector<CanonicalVertex> vertices;  // positions include border dilation
    std::vector<std::uint32_t> indices;     // into vertices
    float ownError = 0.0f;                  // error of this cluster itself (0 for source leaves)
};

struct TerminalDomainCaptureV5 {
    std::uint32_t meshletFlags = 0u;
    std::uint16_t attributeMask = 0u;
    std::vector<TerminalClusterV5> clusters;
    float maxOwnError = 0.0f;
};

/** Port of the clod build loop with caller-provided level-0 clusters (GeometryCooker.cpp). */
struct CoarseLodInputV5 {
    const MaterialDomain* mesh = nullptr;   // shared vertex buffer; mesh->indices is unused
    struct Cluster {
        std::vector<std::uint32_t> indices; // into mesh->vertices
        std::uint32_t proxy = 0u;           // part-instance ordinal
        float error = 0.0f;                 // E_proxy of that part instance
    };
    std::vector<Cluster> clusters;
};

struct CoarseLodOutputV5 {
    struct Group {
        std::int32_t depth = 0;
        float error = 0.0f;                 // FLT_MAX for terminal groups
        float sphere[4]{};
        std::vector<std::uint32_t> clusters;
    };
    struct Cluster {
        std::vector<std::uint32_t> indices; // into mesh->vertices
        std::int32_t refinedGroup = -1;     // coarse group this cluster was simplified from
        std::int32_t proxy = -1;            // level 0 only: part-instance ordinal
        float ownError = 0.0f;              // E_proxy (level 0) or refined group's error
        float sphere[4]{};
        std::uint32_t group = 0u;
    };
    std::vector<Group> groups;
    std::vector<Cluster> clusters;
    std::uint32_t levels = 0u;
};

void BuildCoarseClusterLodV5(const CoarseLodInputV5& input, const GeometryCookRecipeV4& recipe, CoarseLodOutputV5& output);

// --- Part split (§5.5) --------------------------------------------------------

struct AssemblyComponentV5 {
    std::uint32_t asset = 0u;               // index into the caller's canonical assets
    std::array<float, 12> transform{};      // 3x4 column-major, component -> assembly
};

struct AssemblyPartSplitSettingsV5 {
    std::uint32_t minPartTriangles = 1024u; // smaller components are merged spatially
    double maxMergeDiameterFraction = 0.15; // merged diameter <= fraction × plant size
    std::uint32_t maxPartInstances = 4096u; // hard limit; exceeding it is an error
};

struct AssemblyPartInstanceV5 {
    std::uint32_t part = 0u;                // index into AssemblyPartSplitV5::parts
    std::array<float, 12> transform{};
};

struct AssemblyPartSplitV5 {
    /** Part assets: either an input asset (passthrough) or a merged asset built here. */
    struct Part {
        std::uint32_t sourceAsset = kInvalidId;   // passthrough
        CanonicalGeometryAsset merged;            // valid when sourceAsset == kInvalidId
    };
    std::vector<Part> parts;
    std::vector<AssemblyPartInstanceV5> instances;
    std::uint32_t mergedComponents = 0u;
};

AssemblyPartSplitV5 SplitAssemblyPartsV5(const std::vector<const CanonicalGeometryAsset*>& assets,
                                         const std::vector<AssemblyComponentV5>& components,
                                         double plantSizeMetres, const AssemblyPartSplitSettingsV5& settings);

// --- Coarse layer (§5.6) -------------------------------------------------------

struct AssemblyDomainInputV5 {
    /** Terminal geometry per part asset (all parts of one material). */
    std::vector<const TerminalDomainCaptureV5*> partTerminals;
    std::vector<float> partBoundsSphere;    // 4 per part asset, part space
    std::vector<float> partBoundsBox;       // 6 per part asset (min xyz, max xyz)
    std::vector<AssemblyPartInstanceV5> instances;
    /** MASK domains whose part keeps MASK (coarse-layer mode, decision M1-3): cardify level 0. */
    const CoverageImageV5* coverage = nullptr;
    std::uint32_t threads = 1u;
};

struct PartRefRecordV5 {
    float boundsSphere[4]{};                // assembly space
    float bboxMin[3]{};
    float bboxMax[3]{};
    float eProxy = 0.0f;                    // == maxParentError of the PART_REF node
    std::uint32_t partInstance = 0u;
};

struct AssemblyDomainResultV5 {
    MaterialDomain coarseMesh;              // assembly-space vertex buffer of the coarse layer
    CoarseLodOutputV5 lod;
    std::vector<PartRefRecordV5> partRefs;  // one per part instance, also the PART_PROXY records
    std::uint64_t level0Triangles = 0u;
    std::uint64_t coarseTriangles = 0u;     // all levels above 0
    std::uint32_t rootClusters = 0u;
    CardifyReportV5 cardify;                // coarse-layer mode only
    double wallMilliseconds = 0.0;
};

AssemblyDomainResultV5 BuildAssemblyDomainV5(const AssemblyDomainInputV5& input, const GeometryCookRecipeV4& recipe);

/**
 * Checks the coarse-layer invariants and throws on the first violation: level-0 clusters
 * carry exactly their PART_REF's E_proxy, errors are monotonic along the DAG, groups never
 * mix depths, exactly one root cluster with terminal error, and for every part and a sweep
 * of thresholds (including every E_proxy and group error and their neighbouring floats)
 * exactly one of {PART_REF expanded, level-0 copy drawn, level-0 group replaced} holds.
 * Returns the number of (part, threshold) checks performed.
 */
std::uint64_t ValidateAssemblyDomainV5(const AssemblyDomainResultV5& result);

std::string AssemblyDomainReportJsonV5(const AssemblyDomainResultV5& result);

}  // namespace eengine::asset
