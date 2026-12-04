// Card geometrization. Contract: docs/design/eengine-vegetation-2026-11.md
//
// Per source triangle (deduplicated by its UV triple):
//   1. map the UV triangle into the coverage lattice (texel centres at integers);
//   2. trace the cutoff iso-contour with marching squares (saddles resolved by the bilinear
//      centre value), the region outside the triangle's bounding box forced to "empty";
//   3. drop components under minArea, simplify each closed ring (Douglas–Peucker);
//   4. intersect with the exact triangle (Clipper2, integer 1/256-texel coordinates);
//   5. triangulate polygons with holes (earcut), map back barycentrically.
// Fully covered triangles are kept unchanged, fully empty ones removed. With an optional
// cap, an over-cap triangle is redone with a doubled tolerance, at most maxRetries times.
#include "eengine_asset/Cardify.h"
#include "eengine_asset/NativePath.h"

#include "../ParallelFor.h"
#include "clipper2/clipper.h"
#include "mapbox/earcut.hpp"

#include <array>
#include <chrono>
#include <cmath>
#include <cstring>
#include <fstream>
#include <iterator>
#include <limits>
#include <map>
#include <sstream>
#include <stdexcept>
#include <unordered_map>

namespace eengine::asset {
namespace {

constexpr double kScale = 256.0;           // integer clip units per texel
constexpr double kMaxLatticeSpan = 16384.0; // texels per axis of one source triangle

std::int64_t WrapIndex(std::int64_t i, std::int64_t n, std::uint32_t mode) {
    if (mode == kCoverageWrapClamp) return std::clamp<std::int64_t>(i, 0, n - 1);
    if (mode == kCoverageWrapMirror) {
        const std::int64_t period = 2 * n;
        const std::int64_t m = ((i % period) + period) % period;
        return m < n ? m : period - 1 - m;
    }
    return ((i % n) + n) % n;
}

double Texel(const CoverageImageV5& image, std::int64_t x, std::int64_t y) {
    const auto wx = WrapIndex(x, image.width, image.wrapU);
    const auto wy = WrapIndex(y, image.height, image.wrapV);
    return double(image.texels[std::size_t(wy) * image.width + std::size_t(wx)]);
}

/** Bilinear coverage (u8 units) at lattice coordinates. */
double Bilinear(const CoverageImageV5& image, double x, double y) {
    const double fx = std::floor(x), fy = std::floor(y);
    const auto ix = std::int64_t(fx), iy = std::int64_t(fy);
    const double tx = x - fx, ty = y - fy;
    const double a = Texel(image, ix, iy), b = Texel(image, ix + 1, iy);
    const double c = Texel(image, ix, iy + 1), d = Texel(image, ix + 1, iy + 1);
    return (a * (1.0 - tx) + b * tx) * (1.0 - ty) + (c * (1.0 - tx) + d * tx) * ty;
}

struct Vertex2 {
    std::int8_t corner = -1;  // 0..2 = unchanged source corner
    double lambda[3]{};
};

struct UvEntry {
    double lattice[6]{};      // ax ay bx by cx cy
    std::uint64_t uses = 0u;
    enum Kind : std::uint8_t { kCut, kOpaque, kEmpty } kind = kCut;
    bool degenerate = false, retried = false, capExceeded = false;
    double area = 0.0, outputArea = 0.0;
    std::vector<std::array<Vertex2, 3>> triangles;
    // IoU spot check (filled for sampled entries only).
    double intersection = 0.0, unionArea = 0.0;
    std::uint64_t samples = 0u;
};

double Cross(double ax, double ay, double bx, double by, double cx, double cy) {
    return (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
}

bool Barycentric(const double* t, double px, double py, double* l) {
    const double denom = (t[3] - t[5]) * (t[0] - t[4]) + (t[4] - t[2]) * (t[1] - t[5]);
    if (denom == 0.0) return false;
    l[0] = ((t[3] - t[5]) * (px - t[4]) + (t[4] - t[2]) * (py - t[5])) / denom;
    l[1] = ((t[5] - t[1]) * (px - t[4]) + (t[0] - t[4]) * (py - t[5])) / denom;
    l[2] = 1.0 - l[0] - l[1];
    return true;
}

/** Douglas–Peucker on a closed ring: split at the vertex farthest from vertex 0. */
Clipper2Lib::Path64 SimplifyClosed(const Clipper2Lib::Path64& ring, double epsilon) {
    const std::size_t n = ring.size();
    if (n < 4u || epsilon <= 0.0) return ring;
    const auto dist2 = [](const Clipper2Lib::Point64& a, const Clipper2Lib::Point64& b) {
        const double dx = double(a.x - b.x), dy = double(a.y - b.y);
        return dx * dx + dy * dy;
    };
    std::size_t far = 1u;
    for (std::size_t i = 2u; i < n; ++i) if (dist2(ring[0], ring[i]) > dist2(ring[0], ring[far])) far = i;
    std::vector<std::uint8_t> keep(n + 1u, 0u);
    keep[0] = keep[far] = keep[n] = 1u;
    const auto at = [&](std::size_t i) -> const Clipper2Lib::Point64& { return ring[i % n]; };
    const double eps2 = epsilon * epsilon;
    std::vector<std::pair<std::size_t, std::size_t>> stack{{0u, far}, {far, n}};
    while (!stack.empty()) {
        const auto [begin, end] = stack.back();
        stack.pop_back();
        if (end <= begin + 1u) continue;
        const auto& a = at(begin);
        const auto& b = at(end);
        const double dx = double(b.x - a.x), dy = double(b.y - a.y), len2 = dx * dx + dy * dy;
        double best = -1.0;
        std::size_t index = begin;
        for (std::size_t i = begin + 1u; i < end; ++i) {
            const auto& p = at(i);
            double d;
            if (len2 == 0.0) d = dist2(p, a);
            else {
                const double cross = dx * double(p.y - a.y) - dy * double(p.x - a.x);
                d = cross * cross / len2;
            }
            if (d > best) { best = d; index = i; }
        }
        if (best > eps2) {
            keep[index] = 1u;
            stack.push_back({begin, index});
            stack.push_back({index, end});
        }
    }
    Clipper2Lib::Path64 out;
    for (std::size_t i = 0u; i < n; ++i) if (keep[i]) out.push_back(ring[i]);
    return out;
}

/** Closed iso-contour rings of {coverage >= cut} over the lattice box [x0, x1] × [y0, y1]. */
Clipper2Lib::Paths64 TraceContours(const CoverageImageV5& image, double cut,
                                   std::int64_t x0, std::int64_t y0, std::int64_t nx, std::int64_t ny) {
    const auto at = [nx](std::int64_t i, std::int64_t j) { return std::size_t(j * nx + i); };
    std::vector<float> value(std::size_t(nx * ny));
    std::vector<std::uint8_t> inside(value.size());
    for (std::int64_t j = 0; j < ny; ++j)
        for (std::int64_t i = 0; i < nx; ++i) {
            const bool border = i == 0 || j == 0 || i == nx - 1 || j == ny - 1;
            const double v = border ? -1.0 : Texel(image, x0 + i, y0 + j) - cut;
            value[at(i, j)] = float(v);
            inside[at(i, j)] = v >= 0.0 ? 1u : 0u;
        }
    std::vector<std::int32_t> hEdge(value.size(), -1), vEdge(value.size(), -1);
    Clipper2Lib::Path64 points;
    const auto crossing = [&](std::size_t a, std::size_t b, double ax, double ay, double bx, double by) {
        const double va = value[a], vb = value[b];
        const double t = va / (va - vb);
        points.emplace_back(std::int64_t(std::llround((ax + (bx - ax) * t) * kScale)),
                            std::int64_t(std::llround((ay + (by - ay) * t) * kScale)));
        return std::int32_t(points.size() - 1u);
    };
    for (std::int64_t j = 0; j < ny; ++j)
        for (std::int64_t i = 0; i < nx; ++i) {
            const double x = double(x0 + i), y = double(y0 + j);
            if (i + 1 < nx && inside[at(i, j)] != inside[at(i + 1, j)])
                hEdge[at(i, j)] = crossing(at(i, j), at(i + 1, j), x, y, x + 1.0, y);
            if (j + 1 < ny && inside[at(i, j)] != inside[at(i, j + 1)])
                vEdge[at(i, j)] = crossing(at(i, j), at(i, j + 1), x, y, x, y + 1.0);
        }
    std::vector<std::array<std::int32_t, 2>> adjacency(points.size(), {-1, -1});
    const auto link = [&](std::int32_t a, std::int32_t b) {
        for (const auto [p, q] : {std::pair{a, b}, std::pair{b, a}}) {
            auto& slots = adjacency[std::size_t(p)];
            if (slots[0] < 0) slots[0] = q;
            else if (slots[1] < 0) slots[1] = q;
            else throw std::logic_error("Cardify contour vertex has more than two neighbours");
        }
    };
    for (std::int64_t j = 0; j + 1 < ny; ++j)
        for (std::int64_t i = 0; i + 1 < nx; ++i) {
            const std::int32_t top = hEdge[at(i, j)], right = vEdge[at(i + 1, j)];
            const std::int32_t bottom = hEdge[at(i, j + 1)], left = vEdge[at(i, j)];
            std::int32_t list[4];
            int count = 0;
            for (const auto edge : {top, right, bottom, left}) if (edge >= 0) list[count++] = edge;
            if (count == 2) link(list[0], list[1]);
            else if (count == 4) {
                const bool a = inside[at(i, j)] != 0u;
                const double centre = (double(value[at(i, j)]) + value[at(i + 1, j)] +
                                       value[at(i, j + 1)] + value[at(i + 1, j + 1)]) * 0.25;
                // Centre inside: the outside corners are isolated; centre outside: the inside
                // corners are. Corners b (top-right) and d (bottom-left) are cut when
                // (centre inside) == (a inside); otherwise a (top-left) and c (bottom-right).
                if ((centre >= 0.0) == a) { link(top, right); link(bottom, left); }
                else { link(left, top); link(right, bottom); }
            } else if (count != 0) {
                throw std::logic_error("Cardify marching squares produced an odd crossing count");
            }
        }
    Clipper2Lib::Paths64 rings;
    std::vector<std::uint8_t> visited(points.size(), 0u);
    for (std::size_t start = 0u; start < points.size(); ++start) {
        if (visited[start]) continue;
        Clipper2Lib::Path64 ring;
        std::int32_t previous = -1, current = std::int32_t(start);
        while (true) {
            visited[std::size_t(current)] = 1u;
            if (ring.empty() || ring.back() != points[std::size_t(current)]) ring.push_back(points[std::size_t(current)]);
            const auto& slots = adjacency[std::size_t(current)];
            if (slots[0] < 0 || slots[1] < 0) throw std::logic_error("Cardify contour is not closed");
            const std::int32_t next = slots[0] != previous ? slots[0] : slots[1];
            previous = current;
            current = next;
            if (current == std::int32_t(start)) break;
            if (visited[std::size_t(current)]) throw std::logic_error("Cardify contour revisits a vertex");
        }
        while (ring.size() > 1u && ring.front() == ring.back()) ring.pop_back();
        if (ring.size() >= 3u) rings.push_back(std::move(ring));
    }
    return rings;
}

void Triangulate(const Clipper2Lib::PolyPath64& node, std::vector<std::vector<std::array<double, 2>>>& scratch,
                 std::vector<std::array<double, 2>>& outPoints, std::vector<std::uint32_t>& outIndices) {
    for (std::size_t k = 0u; k < node.Count(); ++k) {
        const auto* outer = node.Child(k);
        if (outer->IsHole()) continue;
        scratch.clear();
        const auto ring = [](const Clipper2Lib::Path64& path) {
            std::vector<std::array<double, 2>> r;
            r.reserve(path.size());
            for (const auto& p : path) r.push_back({double(p.x) / kScale, double(p.y) / kScale});
            return r;
        };
        scratch.push_back(ring(outer->Polygon()));
        for (std::size_t h = 0u; h < outer->Count(); ++h) scratch.push_back(ring(outer->Child(h)->Polygon()));
        const auto indices = mapbox::earcut<std::uint32_t>(scratch);
        const auto base = std::uint32_t(outPoints.size());
        for (const auto& r : scratch) outPoints.insert(outPoints.end(), r.begin(), r.end());
        for (const auto index : indices) outIndices.push_back(base + index);
        // Islands inside holes.
        for (std::size_t h = 0u; h < outer->Count(); ++h) Triangulate(*outer->Child(h), scratch, outPoints, outIndices);
    }
}

void ProcessEntry(UvEntry& e, const CoverageImageV5& image, const CardifySettingsV5& settings) {
    const double* t = e.lattice;
    const double cut = double(image.cutoff) * 255.0;
    const double signedArea2 = Cross(t[0], t[1], t[2], t[3], t[4], t[5]);
    e.area = std::abs(signedArea2) * 0.5;
    if (!(e.area > 1e-9)) {
        e.degenerate = true;
        e.kind = Bilinear(image, (t[0] + t[2] + t[4]) / 3.0, (t[1] + t[3] + t[5]) / 3.0) >= cut ? UvEntry::kOpaque : UvEntry::kEmpty;
        return;
    }
    const double minX = std::min({t[0], t[2], t[4]}), maxX = std::max({t[0], t[2], t[4]});
    const double minY = std::min({t[1], t[3], t[5]}), maxY = std::max({t[1], t[3], t[5]});
    if (maxX - minX > kMaxLatticeSpan || maxY - minY > kMaxLatticeSpan)
        throw std::runtime_error("Cardify source triangle spans more than 16384 coverage texels");
    const std::int64_t x0 = std::int64_t(std::floor(minX)) - 1, x1 = std::int64_t(std::ceil(maxX)) + 1;
    const std::int64_t y0 = std::int64_t(std::floor(minY)) - 1, y1 = std::int64_t(std::ceil(maxY)) + 1;
    // Bilinear coverage is a convex combination of lattice values: all interior lattice
    // points on one side of the cutoff decide the whole box.
    bool anyInside = false, anyOutside = false;
    for (std::int64_t y = y0 + 1; y <= y1 - 1 && !(anyInside && anyOutside); ++y)
        for (std::int64_t x = x0 + 1; x <= x1 - 1; ++x) {
            (Texel(image, x, y) >= cut ? anyInside : anyOutside) = true;
            if (anyInside && anyOutside) break;
        }
    if (!anyInside) { e.kind = UvEntry::kEmpty; return; }
    if (!anyOutside) { e.kind = UvEntry::kOpaque; e.outputArea = e.area; return; }

    const auto rings = TraceContours(image, cut, x0, y0, x1 - x0 + 1, y1 - y0 + 1);
    const Clipper2Lib::Path64 triangle{
        {std::llround(t[0] * kScale), std::llround(t[1] * kScale)},
        {std::llround(t[2] * kScale), std::llround(t[3] * kScale)},
        {std::llround(t[4] * kScale), std::llround(t[5] * kScale)}};
    const double triangleArea = std::abs(Clipper2Lib::Area(triangle));
    double tolerance = settings.toleranceTexels;
    std::vector<std::vector<std::array<double, 2>>> scratch;
    std::vector<std::array<double, 2>> points;
    std::vector<std::uint32_t> indices;
    for (std::uint32_t attempt = 0u;; ++attempt) {
        Clipper2Lib::Paths64 simplified;
        for (const auto& ring : rings) {
            auto path = SimplifyClosed(ring, tolerance * kScale);
            if (path.size() >= 3u && std::abs(Clipper2Lib::Area(path)) >= settings.minAreaTexels * kScale * kScale)
                simplified.push_back(std::move(path));
        }
        Clipper2Lib::Clipper64 clipper;
        clipper.AddSubject(simplified);
        clipper.AddClip(Clipper2Lib::Paths64{triangle});
        Clipper2Lib::PolyTree64 tree;
        clipper.Execute(Clipper2Lib::ClipType::Intersection, Clipper2Lib::FillRule::EvenOdd, tree);
        if (tree.Count() == 0u) { e.kind = UvEntry::kEmpty; e.triangles.clear(); return; }
        if (tree.Count() == 1u && tree.Child(0)->Count() == 0u &&
            std::abs(Clipper2Lib::Area(tree.Child(0)->Polygon())) >= triangleArea * (1.0 - 1e-9)) {
            e.kind = UvEntry::kOpaque;
            e.outputArea = e.area;
            e.triangles.clear();
            return;
        }
        points.clear();
        indices.clear();
        Triangulate(tree, scratch, points, indices);
        const bool overCap = settings.triangleCap != 0u && indices.size() / 3u > settings.triangleCap;
        if (overCap && attempt < settings.maxRetries) {
            tolerance *= 2.0;
            e.retried = true;
            continue;
        }
        e.capExceeded = overCap;
        break;
    }
    e.kind = UvEntry::kCut;
    e.triangles.clear();
    e.outputArea = 0.0;
    const auto toVertex = [&](const std::array<double, 2>& p) {
        Vertex2 v;
        for (std::int8_t c = 0; c < 3; ++c)
            if (std::llround(p[0] * kScale) == triangle[std::size_t(c)].x && std::llround(p[1] * kScale) == triangle[std::size_t(c)].y) {
                v.corner = c;
                v.lambda[c] = 1.0;
                return v;
            }
        double l[3];
        Barycentric(t, p[0], p[1], l);
        double sum = 0.0;
        for (double& value : l) sum += (value = std::max(0.0, value));
        for (int k = 0; k < 3; ++k) v.lambda[k] = sum > 0.0 ? l[k] / sum : 1.0 / 3.0;
        return v;
    };
    for (std::size_t k = 0u; k + 2u < indices.size(); k += 3u) {
        const auto& p0 = points[indices[k]];
        auto i1 = indices[k + 1u], i2 = indices[k + 2u];
        double area2 = Cross(p0[0], p0[1], points[i1][0], points[i1][1], points[i2][0], points[i2][1]);
        if (area2 == 0.0) continue;
        if ((area2 > 0.0) != (signedArea2 > 0.0)) { std::swap(i1, i2); area2 = -area2; }
        e.triangles.push_back({toVertex(p0), toVertex(points[i1]), toVertex(points[i2])});
        e.outputArea += std::abs(area2) * 0.5;
    }
    if (e.triangles.empty()) e.kind = UvEntry::kEmpty;
}

void MeasureEntry(UvEntry& e, const CoverageImageV5& image) {
    const double* t = e.lattice;
    const double cut = double(image.cutoff) * 255.0;
    const double minX = std::min({t[0], t[2], t[4]}), maxX = std::max({t[0], t[2], t[4]});
    const double minY = std::min({t[1], t[3], t[5]}), maxY = std::max({t[1], t[3], t[5]});
    const double boxArea = std::max(1e-6, (maxX - minX) * (maxY - minY));
    const double step = std::max(0.25, std::sqrt(boxArea / 4096.0));
    std::vector<std::array<double, 6>> output;
    for (const auto& tri : e.triangles) {
        std::array<double, 6> p{};
        for (int k = 0; k < 3; ++k) {
            const auto& v = tri[std::size_t(k)];
            p[std::size_t(2 * k)] = v.lambda[0] * t[0] + v.lambda[1] * t[2] + v.lambda[2] * t[4];
            p[std::size_t(2 * k + 1)] = v.lambda[0] * t[1] + v.lambda[1] * t[3] + v.lambda[2] * t[5];
        }
        output.push_back(p);
    }
    const double weight = step * step * double(e.uses);
    for (double y = minY + step * 0.5; y < maxY; y += step)
        for (double x = minX + step * 0.5; x < maxX; x += step) {
            double l[3];
            if (!Barycentric(t, x, y, l) || l[0] < 0.0 || l[1] < 0.0 || l[2] < 0.0) continue;
            const bool truth = Bilinear(image, x, y) >= cut;
            bool result = e.kind == UvEntry::kOpaque;
            if (e.kind == UvEntry::kCut)
                for (const auto& p : output) {
                    double m[3];
                    if (Barycentric(p.data(), x, y, m) && m[0] >= -1e-12 && m[1] >= -1e-12 && m[2] >= -1e-12) { result = true; break; }
                }
            ++e.samples;
            if (truth && result) e.intersection += weight;
            if (truth || result) e.unionArea += weight;
        }
}

void Interpolate(const CanonicalVertex& a, const CanonicalVertex& b, const CanonicalVertex& c,
                 const double* l, CanonicalVertex& out) {
    const auto mix = [&](const float* pa, const float* pb, const float* pc, float* dst, int n) {
        for (int k = 0; k < n; ++k) dst[k] = float(l[0] * pa[k] + l[1] * pb[k] + l[2] * pc[k]);
    };
    mix(a.position, b.position, c.position, out.position, 3);
    mix(a.normal, b.normal, c.normal, out.normal, 3);
    mix(a.tangent, b.tangent, c.tangent, out.tangent, 3);
    mix(a.uv0, b.uv0, c.uv0, out.uv0, 2);
    mix(a.uv1, b.uv1, c.uv1, out.uv1, 2);
    mix(a.color, b.color, c.color, out.color, 4);
    const auto normalize = [](float* v, const float* fallback) {
        const float length = std::sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
        if (length > 1e-20f) for (int k = 0; k < 3; ++k) v[k] /= length;
        else std::copy_n(fallback, 3, v);
    };
    normalize(out.normal, a.normal);
    normalize(out.tangent, a.tangent);
    // Bitangent sign is discrete: take the corner with the largest weight.
    const int dominant = l[0] >= l[1] && l[0] >= l[2] ? 0 : l[1] >= l[2] ? 1 : 2;
    out.tangent[3] = (dominant == 0 ? a : dominant == 1 ? b : c).tangent[3];
}

void CheckImage(const CoverageImageV5& image) {
    if (image.width == 0u || image.height == 0u || image.width > 65536u || image.height > 65536u ||
        image.texels.size() != std::size_t(image.width) * image.height)
        throw std::runtime_error("Coverage image extent is invalid");
    if (image.uvSet > 1u || image.wrapU > kCoverageWrapMirror || image.wrapV > kCoverageWrapMirror)
        throw std::runtime_error("Coverage image UV set or wrap mode is invalid");
    if (!(image.cutoff > 0.0f && image.cutoff <= 1.0f) ||
        !std::all_of(image.affine, image.affine + 6, [](float v) { return std::isfinite(v); }))
        throw std::runtime_error("Coverage image cutoff or UV affine is invalid");
}

}  // namespace

CoverageImageV5 ReadCoverageImageV5(const std::string& path) {
    std::ifstream file(NativePath(path), std::ios::binary);
    if (!file) throw std::runtime_error("Cannot open coverage image: " + path);
    std::vector<std::uint8_t> bytes((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
    if (file.bad()) throw std::runtime_error("Cannot read coverage image: " + path);
    try {
        return DecodeCoverageImageV5(bytes.data(), bytes.size());
    } catch (const std::exception& error) {
        throw std::runtime_error(std::string(error.what()) + ": " + path);
    }
}

CoverageImageV5 DecodeCoverageImageV5(const std::uint8_t* bytes, std::size_t size) {
    if (bytes == nullptr || size < kCoverageImageHeaderBytesV5 || std::memcmp(bytes, kCoverageImageMagicV5, 8) != 0)
        throw std::runtime_error("Not a coverage image");
    const std::uint8_t* header = bytes;
    CoverageImageV5 image;
    std::memcpy(&image.width, header + 8, 4);
    std::memcpy(&image.height, header + 12, 4);
    std::memcpy(&image.uvSet, header + 16, 4);
    std::memcpy(&image.wrapU, header + 20, 4);
    std::memcpy(&image.wrapV, header + 24, 4);
    std::memcpy(&image.cutoff, header + 28, 4);
    std::memcpy(image.affine, header + 32, 24);
    if (image.width == 0u || image.height == 0u || image.width > 65536u || image.height > 65536u)
        throw std::runtime_error("Coverage image extent is invalid");
    const std::size_t texels = std::size_t(image.width) * image.height;
    if (size - kCoverageImageHeaderBytesV5 != texels) throw std::runtime_error("Coverage image size mismatch");
    image.texels.assign(bytes + kCoverageImageHeaderBytesV5, bytes + size);
    CheckImage(image);
    return image;
}

void WriteCoverageImageV5(const std::string& path, const CoverageImageV5& image) {
    CheckImage(image);
    char header[kCoverageImageHeaderBytesV5];
    std::memcpy(header, kCoverageImageMagicV5, 8);
    std::memcpy(header + 8, &image.width, 4);
    std::memcpy(header + 12, &image.height, 4);
    std::memcpy(header + 16, &image.uvSet, 4);
    std::memcpy(header + 20, &image.wrapU, 4);
    std::memcpy(header + 24, &image.wrapV, 4);
    std::memcpy(header + 28, &image.cutoff, 4);
    std::memcpy(header + 32, image.affine, 24);
    std::ofstream file(NativePath(path), std::ios::binary);
    file.write(header, sizeof header);
    file.write(reinterpret_cast<const char*>(image.texels.data()), std::streamsize(image.texels.size()));
    if (!file) throw std::runtime_error("Cannot write coverage image: " + path);
}

void CardifyDomainV5(MaterialDomain& domain, const CoverageImageV5& image,
                     const CardifySettingsV5& settings, CardifyReportV5& report) {
    const auto started = std::chrono::steady_clock::now();
    CheckImage(image);
    if (!(domain.meshletFlags & kMeshletMask)) throw std::runtime_error("Cardify requires a MASK domain");
    if (!(domain.attributeMask & (image.uvSet == 0u ? kAttributeUv0 : kAttributeUv1)))
        throw std::runtime_error("Cardify coverage UV set is absent from the domain");
    if (!(settings.toleranceTexels >= 0.0) || !(settings.minAreaTexels >= 0.0) ||
        !(settings.worldToleranceMetres >= 0.0) || !(settings.worldMinAreaMetres2 >= 0.0) || !(settings.worldScale > 0.0))
        throw std::runtime_error("Cardify settings are invalid");

    // 1. Deduplicate source triangles by their UV triple.
    using Key = std::array<std::uint32_t, 6>;
    struct KeyHash {
        std::size_t operator()(const Key& k) const {
            std::uint64_t h = 1469598103934665603ull;
            for (auto w : k) h = (h ^ w) * 1099511628211ull;
            return std::size_t(h);
        }
    };
    std::unordered_map<Key, std::uint32_t, KeyHash> lookup;
    std::vector<UvEntry> entries;
    const std::size_t triangleCount = domain.indices.size() / 3u;
    std::vector<std::uint32_t> entryOf(triangleCount);
    const auto uvOf = [&](std::uint32_t index) { return image.uvSet == 0u ? domain.vertices[index].uv0 : domain.vertices[index].uv1; };
    const float* A = image.affine;
    for (std::size_t tri = 0u; tri < triangleCount; ++tri) {
        Key key{};
        for (int k = 0; k < 3; ++k) {
            const float* uv = uvOf(domain.indices[tri * 3u + std::size_t(k)]);
            std::memcpy(&key[std::size_t(2 * k)], &uv[0], 4);
            std::memcpy(&key[std::size_t(2 * k + 1)], &uv[1], 4);
        }
        auto [it, inserted] = lookup.try_emplace(key, std::uint32_t(entries.size()));
        if (inserted) {
            UvEntry e;
            for (int k = 0; k < 3; ++k) {
                const float* uv = uvOf(domain.indices[tri * 3u + std::size_t(k)]);
                const double u = double(A[0]) * uv[0] + double(A[1]) * uv[1] + A[4];
                const double v = double(A[2]) * uv[0] + double(A[3]) * uv[1] + A[5];
                e.lattice[2 * k] = u * image.width - 0.5;
                e.lattice[2 * k + 1] = v * image.height - 0.5;
            }
            entries.push_back(std::move(e));
        }
        entries[it->second].uses++;
        entryOf[tri] = it->second;
    }

    // 2. World-space floor: texel size from Σ world area / Σ texel area over all triangles.
    double worldArea = 0.0, texelArea = 0.0;
    for (std::size_t tri = 0u; tri < triangleCount; ++tri) {
        const float* p[3];
        for (int k = 0; k < 3; ++k) p[k] = domain.vertices[domain.indices[tri * 3u + std::size_t(k)]].position;
        const double e1[3] = {double(p[1][0]) - p[0][0], double(p[1][1]) - p[0][1], double(p[1][2]) - p[0][2]};
        const double e2[3] = {double(p[2][0]) - p[0][0], double(p[2][1]) - p[0][1], double(p[2][2]) - p[0][2]};
        const double cx = e1[1] * e2[2] - e1[2] * e2[1], cy = e1[2] * e2[0] - e1[0] * e2[2], cz = e1[0] * e2[1] - e1[1] * e2[0];
        worldArea += 0.5 * std::sqrt(cx * cx + cy * cy + cz * cz);
        const double* t = entries[entryOf[tri]].lattice;
        texelArea += 0.5 * std::abs(Cross(t[0], t[1], t[2], t[3], t[4], t[5]));
    }
    const double texelWorld = texelArea > 0.0 ? std::sqrt(worldArea / texelArea) * settings.worldScale : 0.0;
    CardifySettingsV5 effective = settings;
    if (texelWorld > 0.0) {
        effective.toleranceTexels = std::max(settings.toleranceTexels, settings.worldToleranceMetres / texelWorld);
        effective.minAreaTexels = std::max(settings.minAreaTexels, settings.worldMinAreaMetres2 / (texelWorld * texelWorld));
    }

    // 3. Cardify unique UV triangles; spot-check IoU on a deterministic subset.
    ParallelFor(entries.size(), settings.threads, [&](std::size_t i) { ProcessEntry(entries[i], image, effective); });
    const std::size_t stride = std::max<std::size_t>(1u, entries.size() / std::max<std::uint32_t>(1u, settings.iouSampleTriangles));
    const std::size_t sampled = settings.iouSampleTriangles == 0u ? 0u : (entries.size() + stride - 1u) / stride;
    ParallelFor(sampled, settings.threads, [&](std::size_t i) { MeasureEntry(entries[i * stride], image); });

    // 4. Rebuild the triangle list.
    std::vector<CanonicalVertex> vertices = domain.vertices;
    std::vector<std::uint8_t> locks = domain.boundaryLocks;
    const bool hasLocks = !locks.empty();
    std::vector<std::uint32_t> indices;
    indices.reserve(domain.indices.size());
    for (std::size_t tri = 0u; tri < triangleCount; ++tri) {
        const UvEntry& e = entries[entryOf[tri]];
        const std::uint32_t corner[3] = {domain.indices[tri * 3u], domain.indices[tri * 3u + 1u], domain.indices[tri * 3u + 2u]};
        report.degenerateTriangles += e.degenerate ? 1u : 0u;
        report.retriedTriangles += e.retried ? 1u : 0u;
        report.capExceededTriangles += e.capExceeded ? 1u : 0u;
        report.sourceAreaTexels += e.area;
        report.outputAreaTexels += e.outputArea;
        if (e.kind == UvEntry::kEmpty) { report.emptyTriangles++; continue; }
        if (e.kind == UvEntry::kOpaque) {
            report.opaqueTriangles++;
            indices.insert(indices.end(), corner, corner + 3);
            continue;
        }
        report.cutTriangles++;
        std::map<std::array<std::uint64_t, 3>, std::uint32_t> local;
        for (const auto& out : e.triangles)
            for (const auto& v : out) {
                if (v.corner >= 0) { indices.push_back(corner[v.corner]); continue; }
                std::array<std::uint64_t, 3> key{};
                std::memcpy(key.data(), v.lambda, sizeof v.lambda);
                auto [it, inserted] = local.try_emplace(key, std::uint32_t(vertices.size()));
                if (inserted) {
                    CanonicalVertex vertex;
                    Interpolate(domain.vertices[corner[0]], domain.vertices[corner[1]], domain.vertices[corner[2]], v.lambda, vertex);
                    vertices.push_back(vertex);
                    if (hasLocks) locks.push_back(0u);
                }
                indices.push_back(it->second);
            }
    }
    if (indices.empty() && !settings.allowEmpty) throw std::runtime_error("Cardify removed every triangle of the domain");

    // 5. Compact unused vertices (source corners of removed or replaced triangles).
    std::vector<std::uint32_t> remap(vertices.size(), kInvalidId);
    std::vector<CanonicalVertex> compact;
    std::vector<std::uint8_t> compactLocks;
    for (auto& index : indices) {
        if (remap[index] == kInvalidId) {
            remap[index] = std::uint32_t(compact.size());
            compact.push_back(vertices[index]);
            if (hasLocks) compactLocks.push_back(locks[index]);
        }
        index = remap[index];
    }
    domain.vertices = std::move(compact);
    domain.indices = std::move(indices);
    domain.boundaryLocks = std::move(compactLocks);
    domain.meshletFlags = (domain.meshletFlags & ~std::uint32_t(kMeshletMask)) | kMeshletOpaque;

    report.sourceTriangles += triangleCount;
    report.outputTriangles += domain.indices.size() / 3u;
    report.uniqueUvTriangles += entries.size();
    double intersection = 0.0, unionArea = 0.0;
    for (std::size_t i = 0u; i < sampled; ++i) {
        intersection += entries[i * stride].intersection;
        unionArea += entries[i * stride].unionArea;
        report.iouSamples += entries[i * stride].samples;
    }
    report.iou = unionArea > 0.0 ? intersection / unionArea : 1.0;
    report.texelWorldMetres = texelWorld;
    report.effectiveToleranceTexels = effective.toleranceTexels;
    report.effectiveMinAreaTexels = effective.minAreaTexels;
    report.wallMilliseconds += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
}

std::string CardifyReportJsonV5(const CardifyReportV5& r) {
    std::ostringstream s;
    s.precision(9);
    s << "{\"sourceTriangles\":" << r.sourceTriangles << ",\"outputTriangles\":" << r.outputTriangles
      << ",\"growth\":" << (r.sourceTriangles ? double(r.outputTriangles) / double(r.sourceTriangles) : 0.0)
      << ",\"uniqueUvTriangles\":" << r.uniqueUvTriangles << ",\"opaqueTriangles\":" << r.opaqueTriangles
      << ",\"emptyTriangles\":" << r.emptyTriangles << ",\"cutTriangles\":" << r.cutTriangles
      << ",\"degenerateTriangles\":" << r.degenerateTriangles << ",\"retriedTriangles\":" << r.retriedTriangles
      << ",\"capExceededTriangles\":" << r.capExceededTriangles << ",\"sourceAreaTexels\":" << r.sourceAreaTexels
      << ",\"outputAreaTexels\":" << r.outputAreaTexels << ",\"iou\":" << r.iou << ",\"iouSamples\":" << r.iouSamples
      << ",\"texelWorldMetres\":" << r.texelWorldMetres << ",\"effectiveToleranceTexels\":" << r.effectiveToleranceTexels
      << ",\"effectiveMinAreaTexels\":" << r.effectiveMinAreaTexels
      << ",\"wallMilliseconds\":" << r.wallMilliseconds << "}";
    return s.str();
}

}  // namespace eengine::asset
