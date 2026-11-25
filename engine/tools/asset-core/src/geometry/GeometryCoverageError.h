#pragma once

#include <algorithm>
#include <array>
#include <cmath>
#include <limits>
#include <numeric>
#include <stdexcept>
#include <vector>

// Point/triangle Voronoi-region kernel adapted from three.js Triangle.js,
// closestPointToPoint, revision 0af9729d0c143a86a1d725d6e2c3ad83301f3f34.
// The MIT License
// Copyright (c) 2010-2025 three.js authors
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.

namespace eengine::asset::coverage {

using Point = std::array<double, 3>;
using Triangle = std::array<Point, 3>;
inline Point Subtract(const Point& a, const Point& b) {
    return {a[0] - b[0], a[1] - b[1], a[2] - b[2]};
}
inline double Dot(const Point& a, const Point& b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
inline Point Interpolate(const Point& a, const Point& b, double t) {
    return {a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t};
}
inline double SegmentDistanceSquared(const Point& p, const Point& a, const Point& b) {
    const auto ab = Subtract(b, a), ap = Subtract(p, a);
    const double denominator = Dot(ab, ab);
    const auto closest = Interpolate(a, b, denominator > 0.0 ? std::clamp(Dot(ab, ap) / denominator, 0.0, 1.0) : 0.0);
    const auto delta = Subtract(p, closest);
    return Dot(delta, delta);
}
inline double DistanceSquared(const Point& p, const Triangle& triangle) {
    const auto& a = triangle[0]; const auto& b = triangle[1]; const auto& c = triangle[2];
    const auto ab = Subtract(b, a), ac = Subtract(c, a), ap = Subtract(p, a);
    const Point cross{ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]};
    // Degenerate/sliver targets remain convex. Falling back to their edges
    // only overestimates distance, so cannot manufacture a smaller bound.
    if (Dot(cross, cross) <= Dot(ab, ab) * Dot(ac, ac) * 1e-28) {
        return std::min({SegmentDistanceSquared(p, a, b), SegmentDistanceSquared(p, a, c), SegmentDistanceSquared(p, b, c)});
    }
    const double d1 = Dot(ab, ap), d2 = Dot(ac, ap);
    Point closest;
    if (d1 <= 0.0 && d2 <= 0.0) closest = a;
    else {
        const auto bp = Subtract(p, b);
        const double d3 = Dot(ab, bp), d4 = Dot(ac, bp), vc = d1 * d4 - d3 * d2;
        if (d3 >= 0.0 && d4 <= d3) closest = b;
        else if (vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0) closest = Interpolate(a, b, d1 / (d1 - d3));
        else {
            const auto cp = Subtract(p, c);
            const double d5 = Dot(ab, cp), d6 = Dot(ac, cp), vb = d5 * d2 - d1 * d6;
            if (d6 >= 0.0 && d5 <= d6) closest = c;
            else if (vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0) closest = Interpolate(a, c, d2 / (d2 - d6));
            else {
                const double va = d3 * d6 - d5 * d4;
                if (va <= 0.0 && d4 >= d3 && d5 >= d6) closest = Interpolate(b, c, (d4 - d3) / ((d4 - d3) + (d5 - d6)));
                else {
                    const double denominator = va + vb + vc;
                    if (!(denominator > 0.0)) {
                        return std::min({SegmentDistanceSquared(p, a, b), SegmentDistanceSquared(p, a, c), SegmentDistanceSquared(p, b, c)});
                    }
                    const double v = vb / denominator, w = vc / denominator;
                    closest = {a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w};
                }
            }
        }
    }
    const auto delta = Subtract(p, closest);
    return Dot(delta, delta);
}

/** Local cook scratch. Median BVH is only a candidate-search accelerator.
 * Even an imperfect nearest candidate cannot understate TriangleUpperBound:
 * its proof uses distance to one entire convex target triangle. */
class Surface {
    struct Node {
        Point low, high;
        std::size_t first = 0u, count = 0u, left = 0u, right = 0u;
    };
    std::vector<Triangle> triangles;
    std::vector<std::size_t> order;
    std::vector<Node> nodes;

    std::size_t Build(std::size_t first, std::size_t count) {
        Node node;
        node.low.fill(std::numeric_limits<double>::infinity());
        node.high.fill(-std::numeric_limits<double>::infinity());
        for (std::size_t i = first; i < first + count; ++i) for (const auto& point : triangles[order[i]]) {
            for (unsigned axis = 0u; axis < 3u; ++axis) {
                node.low[axis] = std::min(node.low[axis], point[axis]);
                node.high[axis] = std::max(node.high[axis], point[axis]);
            }
        }
        const auto id = nodes.size(); nodes.push_back(node);
        if (count <= 8u) { nodes[id].first = first; nodes[id].count = count; return id; }
        unsigned axis = 0u;
        for (unsigned i = 1u; i < 3u; ++i) if (node.high[i] - node.low[i] > node.high[axis] - node.low[axis]) axis = i;
        const auto middle = first + count / 2u;
        // Total order (key, then index) and a full sort: std::nth_element leaves an
        // implementation-defined order (MSVC STL vs libc++), which changes leaf scan
        // order and thus which nearest candidate wins among equal distances.
        std::sort(order.begin() + first, order.begin() + first + count,
            [&](auto a, auto b) {
                const double ka = triangles[a][0][axis] + triangles[a][1][axis] + triangles[a][2][axis];
                const double kb = triangles[b][0][axis] + triangles[b][1][axis] + triangles[b][2][axis];
                return ka < kb || (ka == kb && a < b);
            });
        const auto left = Build(first, middle - first), right = Build(middle, first + count - middle);
        nodes[id].left = left; nodes[id].right = right;
        return id;
    }
    double BoxDistance(const Point& p, std::size_t id) const {
        const auto& node = nodes[id]; double squared = 0.0;
        for (unsigned axis = 0u; axis < 3u; ++axis) {
            const double delta = std::max({node.low[axis] - p[axis], 0.0, p[axis] - node.high[axis]});
            squared += delta * delta;
        }
        return squared;
    }
    void Nearest(const Point& p, std::size_t id, std::size_t& best, double& squared) const {
        if (BoxDistance(p, id) > squared) return;
        const auto& node = nodes[id];
        if (node.count) {
            for (std::size_t i = node.first; i < node.first + node.count; ++i) {
                const auto candidate = order[i];
                const double distance = DistanceSquared(p, triangles[candidate]);
                if (distance < squared) { squared = distance; best = candidate; }
            }
        } else {
            const bool leftFirst = BoxDistance(p, node.left) <= BoxDistance(p, node.right);
            Nearest(p, leftFirst ? node.left : node.right, best, squared);
            Nearest(p, leftFirst ? node.right : node.left, best, squared);
        }
    }
public:
    void Reset(std::vector<Triangle>& input) {
        if (input.empty()) throw std::runtime_error("Coverage transition has no coarse surface");
        triangles.swap(input); order.resize(triangles.size());
        std::iota(order.begin(), order.end(), 0u); nodes.clear(); nodes.reserve(triangles.size());
        Build(0u, triangles.size());
    }
    double TriangleUpperBound(const Triangle& fine, double tolerance, unsigned depth = 2u) const {
        double upper = std::numeric_limits<double>::infinity();
        const Point center{(fine[0][0] + fine[1][0] + fine[2][0]) / 3.0,
            (fine[0][1] + fine[1][1] + fine[2][1]) / 3.0, (fine[0][2] + fine[1][2] + fine[2][2]) / 3.0};
        for (unsigned witness = 0u; witness < 4u; ++witness) {
            const auto& p = witness == 3u ? center : fine[witness];
            std::size_t nearest = 0u; double squared = std::numeric_limits<double>::infinity();
            Nearest(p, 0u, nearest, squared);
            double candidate = 0.0;
            for (const auto& vertex : fine) candidate = std::max(candidate, DistanceSquared(vertex, triangles[nearest]));
            upper = std::min(upper, std::sqrt(candidate));
        }
        // Distance to a convex target triangle is convex. Its maximum over a
        // fine triangle is bounded by its three corner distances TO THE SAME
        // target. Taking three independent nearest distances would be wrong.
        // Subdivision only tightens the certified bound; depth exhaustion
        // retains the larger finite bound and never accepts untested coverage.
        if (depth && upper > tolerance) {
            const auto ab = Interpolate(fine[0], fine[1], 0.5), bc = Interpolate(fine[1], fine[2], 0.5), ca = Interpolate(fine[2], fine[0], 0.5);
            const double children = std::max({TriangleUpperBound({fine[0], ab, ca}, tolerance, depth - 1u),
                TriangleUpperBound({ab, fine[1], bc}, tolerance, depth - 1u),
                TriangleUpperBound({ca, bc, fine[2]}, tolerance, depth - 1u),
                TriangleUpperBound({ab, bc, ca}, tolerance, depth - 1u)});
            upper = std::min(upper, children);
        }
        return upper;
    }
};

} // namespace eengine::asset::coverage
