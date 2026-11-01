#include <algorithm>
#include <array>
#include <cmath>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <limits>
#include <vector>

// Independent f64 analysis of the original Cornell GLB, not runtime code or
// a translated integrator. Input contains world triangles followed by points.
struct Vector {
    double x, y, z;
    Vector operator+(Vector b) const { return {x + b.x, y + b.y, z + b.z}; }
    Vector operator-(Vector b) const { return {x - b.x, y - b.y, z - b.z}; }
    Vector operator*(double s) const { return {x * s, y * s, z * s}; }
};
double dot(Vector a, Vector b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
Vector cross(Vector a, Vector b) {
    return {a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x};
}
Vector unit(Vector a) { return a * (1 / std::sqrt(dot(a, a))); }
std::istream& operator>>(std::istream& input, Vector& v) { return input >> v.x >> v.y >> v.z; }
struct Triangle {
    int instance, unlit, casts;
    Vector color, p, edge1, edge2, normal;
};
struct Bounds { int begin, end; Vector low, high; };
std::vector<Triangle> triangles;
std::vector<Bounds> bounds;

bool intersectsBounds(Vector origin, Vector direction, const Bounds& b, double maximum) {
    double near = 0, far = maximum;
    const std::array<double, 3> o{origin.x, origin.y, origin.z}, d{direction.x, direction.y, direction.z};
    const std::array<double, 3> low{b.low.x, b.low.y, b.low.z}, high{b.high.x, b.high.y, b.high.z};
    for (int axis = 0; axis < 3; axis++) {
        if (std::abs(d[axis]) < 1e-20) {
            if (o[axis] < low[axis] || o[axis] > high[axis]) return false;
        } else {
            double first = (low[axis] - o[axis]) / d[axis], last = (high[axis] - o[axis]) / d[axis];
            if (first > last) std::swap(first, last);
            near = std::max(near, first);
            far = std::min(far, last);
            if (near > far) return false;
        }
    }
    return true;
}
int trace(Vector origin, Vector direction, double maximum, double& distance, bool shadow = false) {
    int winner = -1;
    distance = maximum;
    for (const auto& group : bounds) {
        if (!intersectsBounds(origin, direction, group, distance)) continue;
        for (int index = group.begin; index < group.end; index++) {
            const auto& triangle = triangles[index];
            if (shadow && !triangle.casts) continue;
            Vector p = cross(direction, triangle.edge2);
            double determinant = dot(triangle.edge1, p);
            if (std::abs(determinant) < 1e-12) continue;
            Vector offset = origin - triangle.p;
            double u = dot(offset, p) / determinant;
            if (u < 0 || u > 1) continue;
            Vector q = cross(offset, triangle.edge1);
            double v = dot(direction, q) / determinant;
            if (v < 0 || u + v > 1) continue;
            double hit = dot(triangle.edge2, q) / determinant;
            if (hit > 1e-7 && hit < distance) { distance = hit; winner = index; }
        }
    }
    return winner;
}

int main(int argc, char** argv) {
    if (argc < 3) { std::cerr << "input.txt output.csv [directions]\n"; return 1; }
    std::ifstream input(argv[1]);
    std::ofstream output(argv[2]);
    if (!input || !output) return 1;
    const int samples = argc > 3 ? std::stoi(argv[3]) : 262144;
    if (samples <= 0) return 1;
    const double pi = std::acos(-1.0);
    int count;
    input >> count;
    for (int i = 0; i < count; i++) {
        Triangle triangle;
        Vector b, c;
        input >> triangle.instance >> triangle.unlit >> triangle.casts >> triangle.color >> triangle.p >> b >> c;
        triangle.edge1 = b - triangle.p;
        triangle.edge2 = c - triangle.p;
        triangle.normal = unit(cross(triangle.edge1, triangle.edge2));
        triangles.push_back(triangle);
    }
    for (int instance = 0; instance < 8; instance++) {
        Bounds group{count, 0, {1e20, 1e20, 1e20}, {-1e20, -1e20, -1e20}};
        for (int i = 0; i < count; i++) {
            const auto& triangle = triangles[i];
            if (triangle.instance != instance) continue;
            group.begin = std::min(group.begin, i);
            group.end = i + 1;
            for (Vector p : {triangle.p, triangle.p + triangle.edge1, triangle.p + triangle.edge2}) {
                group.low = {std::min(group.low.x, p.x) - 1e-10, std::min(group.low.y, p.y) - 1e-10, std::min(group.low.z, p.z) - 1e-10};
                group.high = {std::max(group.high.x, p.x) + 1e-10, std::max(group.high.y, p.y) + 1e-10, std::max(group.high.z, p.z) + 1e-10};
            }
        }
        bounds.push_back(group);
    }
    int points;
    input >> points;
    output << std::setprecision(12) << "slot,instance,l1_r,l1_g,l1_b,backface_fraction\n";
    for (int point = 0; point < points; point++) {
        int slot, instance;
        Vector position, normal;
        std::array<double, 12> ignoredCoefficients;
        input >> slot >> instance >> position >> normal;
        for (auto& value : ignoredCoefficients) input >> value;
        Vector tangent = unit(cross(std::abs(normal.z) > .9 ? Vector{0, 1, 0} : Vector{0, 0, 1}, normal));
        Vector bitangent = cross(normal, tangent), sum{};
        int backfaces = 0;
        for (int sample = 0; sample < samples; sample++) {
            double z = (sample + .5) / samples;
            double phi = 2 * pi * std::fmod((sample + .5) * .6180339887498949 + .371, 1.0);
            double radius = std::sqrt(1 - z * z);
            Vector direction = tangent * (radius * std::cos(phi)) + bitangent * (radius * std::sin(phi)) + normal * z;
            Vector origin = position + normal * .0001, radiance{};
            double distance;
            int hit = trace(origin, direction, 1e30, distance);
            if (hit >= 0) {
                const auto& triangle = triangles[hit];
                if (dot(triangle.normal, direction) >= 0) backfaces++;
                else if (triangle.unlit) radiance = triangle.color;
                else {
                    Vector surface = origin + direction * distance, delta = Vector{0, 13, 0} - surface;
                    double length = std::sqrt(dot(delta, delta)), ignored;
                    Vector toLight = delta * (1 / length);
                    double cosine = std::max(0.0, dot(triangle.normal, toLight));
                    if (cosine > 0 && trace(surface + triangle.normal * .0001, toLight, length - .0003, ignored, true) < 0) {
                        double window = std::max(0.0, 1 - std::pow(length / 100, 4));
                        radiance = triangle.color * (100 / (length * length) * window * window * cosine / pi);
                    }
                }
            }
            // Analytic L1 cosine convolution evaluated along the actual normal.
            sum = sum + radiance * (pi * (.5 + z) / samples);
        }
        output << slot << ',' << instance << ',' << sum.x << ',' << sum.y << ',' << sum.z << ',' << double(backfaces) / samples << '\n';
    }
    if (!input) return 1;
    std::cout << "Independent points " << points << ", directions " << samples << '\n';
}
