#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

// Independent scene-linear f64 Lambertian path reference. NEE and cosine
// continuation follow pbrt-v4 PathIntegrator (Apache-2.0), not the cache shader.
// This fixture has one delta point light, black environment and no textured
// materials; it is NOT a reference for arbitrary Native graphs or MASK/VT.
namespace {
constexpr double pi = 3.1415926535897932384626433832795;
struct V {
    double x = 0, y = 0, z = 0;
    V operator+(V b) const { return {x + b.x, y + b.y, z + b.z}; }
    V operator-(V b) const { return {x - b.x, y - b.y, z - b.z}; }
    V operator*(double s) const { return {x * s, y * s, z * s}; }
    V operator*(V b) const { return {x * b.x, y * b.y, z * b.z}; }
};
double dot(V a, V b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
V cross(V a, V b) { return {a.y*b.z-a.z*b.y, a.z*b.x-a.x*b.z, a.x*b.y-a.y*b.x}; }
V unit(V a) {
    const double length = std::sqrt(dot(a, a));
    if (!(length > 0)) throw std::runtime_error("degenerate reference vector");
    return a * (1 / length);
}
std::istream& operator>>(std::istream& in, V& v) { return in >> v.x >> v.y >> v.z; }
struct Triangle { int instance, unlit, casts; V albedo, p, e1, e2, n; };
struct Bounds { size_t first, last; V low, high; };
struct Random {
    uint64_t state;
    uint32_t next() {
        const uint64_t old = state;
        state = old * UINT64_C(6364136223846793005) + UINT64_C(1442695040888963407);
        const uint32_t x = static_cast<uint32_t>(((old >> 18) ^ old) >> 27);
        const uint32_t r = static_cast<uint32_t>(old >> 59);
        return (x >> r) | (x << ((-r) & 31));
    }
    double sample() { return (next() + .5) / 4294967296.0; }
};
std::vector<Triangle> triangles;
std::vector<Bounds> groups;
double pointIntensity = 100;
bool box(V o, V d, const Bounds& b, double limit) {
    double near = 0, far = limit;
    const double origin[]{o.x,o.y,o.z}, direction[]{d.x,d.y,d.z};
    const double low[]{b.low.x,b.low.y,b.low.z}, high[]{b.high.x,b.high.y,b.high.z};
    for (int i = 0; i < 3; ++i) {
        if (direction[i] == 0) {
            if (origin[i] < low[i] || origin[i] > high[i]) return false;
        } else {
            double a = (low[i]-origin[i])/direction[i], z = (high[i]-origin[i])/direction[i];
            if (a > z) std::swap(a,z);
            near = std::max(near,a); far = std::min(far,z);
            if (near > far) return false;
        }
    }
    return true;
}
int trace(V o, V d, double& limit, bool shadow = false) {
    int winner = -1;
    for (const auto& b : groups) {
        if (!box(o,d,b,limit)) continue;
        for (size_t i = b.first; i < b.last; ++i) {
            const auto& t = triangles[i];
            if (shadow && !t.casts) continue;
            const V p = cross(d,t.e2), delta = o-t.p;
            const double determinant = dot(t.e1,p);
            if (std::abs(determinant) < 1e-12) continue;
            const double u = dot(delta,p)/determinant;
            if (u < 0 || u > 1) continue;
            const V q = cross(delta,t.e1);
            const double v = dot(d,q)/determinant, distance = dot(t.e2,q)/determinant;
            if (v < 0 || u+v > 1 || distance <= 1e-7 || distance >= limit) continue;
            limit = distance; winner = static_cast<int>(i);
        }
    }
    return winner;
}
V direction(V n, double z, double phi) {
    const V tangent = unit(cross(std::abs(n.z) > .9 ? V{0,1,0} : V{0,0,1},n));
    const double r = std::sqrt(std::max(0.0,1-z*z));
    return tangent*(r*std::cos(phi)) + cross(n,tangent)*(r*std::sin(phi)) + n*z;
}
V direct(V p, V n, V albedo) {
    const V delta = V{0,13,0}-p;
    const double distance = std::sqrt(dot(delta,delta));
    const V wi = delta*(1/distance);
    const double cosine = std::max(0.0,dot(n,wi));
    if (cosine == 0) return {};
    double maximum = distance-.0003;
    if (trace(p+n*.0001,wi,maximum,true) >= 0) return {};
    const double window = std::max(0.0,1-std::pow(distance/100,4));
    return albedo*(pointIntensity/(distance*distance)*window*window*cosine/pi);
}
V outgoing(V origin, V ray, int depth, Random& random, int& backfaces, uint64_t& segments) {
    V result{}, throughput{1,1,1};
    for (int bounce = 0; depth == 0 || bounce < depth; ++bounce) {
        if (bounce >= 4096) throw std::runtime_error("reference path safety bound reached; no truncated result published");
        ++segments;
        double distance = 1e30;
        const int hit = trace(origin,ray,distance);
        if (hit < 0) break;
        const auto& t = triangles[hit];
        if (dot(t.n,ray) >= 0) { if (bounce == 0) ++backfaces; break; }
        if (t.unlit) { result = result+throughput*t.albedo; break; }
        const V p = origin+ray*distance;
        result = result+throughput*direct(p,t.n,t.albedo);
        throughput = throughput*t.albedo;
        if (depth == 0 && bounce >= 3) {
            const double survival = std::min(.95, std::max({throughput.x,throughput.y,throughput.z}));
            if (survival <= 0 || random.sample() >= survival) break;
            throughput = throughput*(1/survival);
        }
        // A cosine draw cancels f*cos/pdf exactly for Lambertian continuation.
        ray = direction(t.n,std::sqrt(random.sample()),2*pi*random.sample());
        origin = p+t.n*.0001;
    }
    return result;
}
}

int main(int argc, char** argv) {
    try {
        if (argc < 3) throw std::runtime_error("input.txt output.csv [samples=65536] [depth=8] [seed=1] [pointCandela=100]");
        const int samples = argc > 3 ? std::stoi(argv[3]) : 65536;
        const int depth = argc > 4 ? std::stoi(argv[4]) : 8;
        const uint64_t seed = argc > 5 ? std::stoull(argv[5]) : 1;
        pointIntensity = argc > 6 ? std::stod(argv[6]) : 100;
        if (!std::isfinite(pointIntensity) || pointIntensity < 0) throw std::runtime_error("invalid point light intensity");
        if (samples < 2 || depth < 0 || depth > 64) throw std::runtime_error("invalid reference budget (depth 0 enables unbiased Russian roulette)");
        std::ifstream in(argv[1]); std::ofstream out(argv[2]);
        if (!in || !out) throw std::runtime_error("reference input/output unavailable");
        size_t count; in >> count;
        for (size_t i = 0; i < count; ++i) {
            Triangle t; V b,c;
            in >> t.instance >> t.unlit >> t.casts >> t.albedo >> t.p >> b >> c;
            t.e1 = b-t.p; t.e2 = c-t.p; t.n = unit(cross(t.e1,t.e2)); triangles.push_back(t);
        }
        std::stable_sort(triangles.begin(),triangles.end(),[](const Triangle& a,const Triangle& b){return a.instance<b.instance;});
        for (size_t first = 0; first < count;) {
            size_t last = first;
            Bounds b{first,first,{1e30,1e30,1e30},{-1e30,-1e30,-1e30}};
            while (last < count && triangles[last].instance == triangles[first].instance) {
                const auto& t = triangles[last++];
                for (V p : {t.p,t.p+t.e1,t.p+t.e2}) {
                    b.low = {std::min(b.low.x,p.x)-1e-10,std::min(b.low.y,p.y)-1e-10,std::min(b.low.z,p.z)-1e-10};
                    b.high = {std::max(b.high.x,p.x)+1e-10,std::max(b.high.y,p.y)+1e-10,std::max(b.high.z,p.z)+1e-10};
                }
            }
            b.last = last; groups.push_back(b); first = last;
        }
        int points; in >> points;
        out << std::setprecision(14) << "slot,instance,cosine_r,cosine_g,cosine_b,l1_r,l1_g,l1_b,se_r,se_g,se_b,backface_fraction,samples,depth,segments,point_candela\n";
        for (int point = 0; point < points; ++point) {
            int slot,instance; V p,n; double unused;
            in >> slot >> instance >> p >> n;
            for (int i = 0; i < 12; ++i) in >> unused;
            if (!in) throw std::runtime_error("incomplete point input");
            n = unit(n);
            Random random{seed ^ (uint64_t(slot+1)*UINT64_C(0x9e3779b97f4a7c15))};
            V sum{},l1{},squared{}; int backfaces = 0; uint64_t segments = 0;
            for (int sample = 0; sample < samples; ++sample) {
                const double z = random.sample();
                const V ray = direction(n,z,2*pi*random.sample());
                const V radiance = outgoing(p+n*.0001,ray,depth,random,backfaces,segments);
                const V value = radiance*(2*pi*z);
                sum = sum+value; squared = squared+value*value;
                l1 = l1+radiance*(pi*(.5+z));
            }
            const V mean = sum*(1.0/samples), approximation = l1*(1.0/samples);
            const V variance = (squared*(1.0/samples)-mean*mean)*(1.0/(samples-1));
            out << slot << ',' << instance;
            for (V v : {mean,approximation,V{std::sqrt(std::max(0.0,variance.x)),std::sqrt(std::max(0.0,variance.y)),std::sqrt(std::max(0.0,variance.z))}})
                out << ',' << v.x << ',' << v.y << ',' << v.z;
            out << ',' << double(backfaces)/samples << ',' << samples << ',' << depth << ',' << segments << ',' << pointIntensity << '\n';
        }
        std::cout << "Independent cosine/L1 reference: " << points << " points, " << samples << " paths, depth " << depth << '\n';
    } catch (const std::exception& e) { std::cerr << e.what() << '\n'; return 1; }
}
