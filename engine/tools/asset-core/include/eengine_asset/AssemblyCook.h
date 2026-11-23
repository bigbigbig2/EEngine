#pragma once

// Vegetation assemblies: part split (§5.5), assembly coarse-layer DAG and PART_PROXY (§5.6).
// Contract: docs/design/eengine-vegetation-implementation-2026-11.md.
//
// A plant is an assembly; an assembly has one material domain per material. Each domain
// owns part instances (a part asset + a part -> assembly affine). The coarse layer of a
// domain is a cluster DAG built from every part instance's terminal (root) clusters,
// transformed to assembly space. That level 0 only feeds the simplification and is never
// stored (M1-4b): it is grouped by part instance, and each level-0 group is a PART_PROXY
// group with error G0 = max(member E_proxy, simplification error) and no clusters. Every
// PART_REF of the group switches at G0 (its maxParentError):
//   PART_REF expanded           <=>  G0 >  t   (the part's own terminal clusters cover [E_proxy, G0))
//   level-1 cluster drawn       <=>  G0 <= t < error(level-1 group)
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
    /** Simplification ratio of the level-0 (PART_PROXY) groups; 0 = recipe ratio. Patches use 1/8. */
    float firstSimplifyRatio = 0.0f;
};

struct CoarseLodOutputV5 {
    struct Group {
        std::int32_t depth = 0;
        float error = 0.0f;                 // FLT_MAX for terminal groups
        float sphere[4]{};
        std::vector<std::uint32_t> clusters;      // empty for PART_PROXY groups
        std::vector<std::uint32_t> partInstances; // depth 0 only: the PART_PROXY group's instances
        bool partProxy = false;                   // depth 0 <=> partProxy
    };
    struct Cluster {
        std::vector<std::uint32_t> indices; // into mesh->vertices
        std::int32_t refinedGroup = -1;     // coarse group this cluster was simplified from
        float ownError = 0.0f;              // refined group's error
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
    /** Level-0 simplification ratio (0 = recipe). Scatter patches use 1/8 (decision M1-6). */
    float firstSimplifyRatio = 0.0f;
    /**
     * Coarse-layer materials in scatter patches: no coarse layer at all; every PART_REF switches
     * at E_h = max(E_proxy, instance radius) and the ground layer takes over beyond (decision M1-6).
     */
    bool groundHandoff = false;
    std::uint32_t threads = 1u;
};

inline constexpr std::int32_t kNoProxyGroupV5 = -1;

struct PartRefRecordV5 {
    float boundsSphere[4]{};                // assembly space
    float bboxMin[3]{};
    float bboxMax[3]{};
    float eProxy = 0.0f;                    // part terminal error × scale (the part's own DAG answers t >= eProxy)
    float switchError = 0.0f;               // == maxParentError of the PART_REF node (G0, FLT_MAX or E_h)
    std::int32_t proxyGroup = kNoProxyGroupV5; // lod group index of its PART_PROXY group
    std::uint32_t partInstance = 0u;
};

enum class AssemblyDomainKindV5 : std::uint8_t {
    kCoarseLayer = 0u,   // PART_PROXY groups + stored coarse clusters (or one terminal PART_PROXY group)
    kGroundHandoff = 1u, // no groups; PART_REFs switch at E_h, the ground layer answers beyond
};

struct AssemblyDomainResultV5 {
    AssemblyDomainKindV5 kind = AssemblyDomainKindV5::kCoarseLayer;
    MaterialDomain coarseMesh;              // assembly-space vertex buffer of the coarse layer
    CoarseLodOutputV5 lod;
    std::vector<PartRefRecordV5> partRefs;  // one per part instance, also the PART_PROXY records
    std::uint64_t level0Triangles = 0u;     // simplification input only, not stored
    std::uint64_t coarseTriangles = 0u;     // stored: all levels above 0
    std::uint32_t rootClusters = 0u;        // root clusters + PART_REFs of terminal PART_PROXY groups
    CardifyReportV5 cardify;                // coarse-layer mode only
    double wallMilliseconds = 0.0;
};

AssemblyDomainResultV5 BuildAssemblyDomainV5(const AssemblyDomainInputV5& input, const GeometryCookRecipeV4& recipe);

/**
 * Checks the coarse-layer invariants (§5.6) and throws on the first violation: depth-0 groups
 * are exactly the PART_PROXY groups and partition the part instances, every PART_REF switches
 * at its group's error (bit-equal, >= E_proxy), errors are monotonic along the DAG, exactly one
 * root, and for every cluster and a sweep of thresholds exactly one of {finer answers (for a
 * cluster simplified from a PART_PROXY group: every PART_REF of it expanded), cluster drawn,
 * replaced} holds. Ground-handoff domains have no groups and finite switch errors >= E_proxy.
 * Returns the number of threshold checks performed.
 */
std::uint64_t ValidateAssemblyDomainV5(const AssemblyDomainResultV5& result);

std::string AssemblyDomainReportJsonV5(const AssemblyDomainResultV5& result);

/**
 * Writes one assembly material domain as a V5 asset (M1-8, GeometryCooker.cpp): payload groups
 * for depth >= 1 (quantized, step 2^positionStepLog2), PART_PROXY groups as 64-byte headers with
 * meshletCount 0 (never paged), and a hierarchy whose PART_PROXY leaves become PART_REF nodes
 * (domain-local ordinal, maxParentError = switch error after quantization). Groups in the coarsest
 * `bootstrapLevels` payload levels carry kGroupBootstrap (§3.9). Updates result.partRefs[i]
 * .switchError to the serialized value; proxyGroupOf[i] receives the asset-local serialized group
 * id of part instance i's PART_PROXY group (kInvalidId without one).
 */
CookedAssetV5 SerializeAssemblyDomainV5(AssemblyDomainResultV5& result, std::uint32_t materialId,
                                        int positionStepLog2, std::uint32_t bootstrapLevels, CookEvidenceV4& evidence,
                                        std::vector<std::uint32_t>& proxyGroupOf);

}  // namespace eengine::asset
