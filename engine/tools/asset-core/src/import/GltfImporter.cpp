#include "eengine_asset/GeometryCooker.h"
#include "eengine_asset/NativePath.h"

#define CGLTF_IMPLEMENTATION
#include "cgltf.h"

#include "eengine_asset/CanonicalGeometry.h"
#include "meshoptimizer.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <limits>
#include <map>
#include <memory>
#include <stdexcept>
#include <sstream>
#include <iomanip>
#include <set>
#include <unordered_map>

namespace eengine::asset {
namespace {

struct CgltfDeleter {
    void operator()(cgltf_data* data) const { if (data) cgltf_free(data); }
};

// Reuse the pinned cgltf JSON tokenizer/decoder; inspect only root node extras.
// No substring search: nested or string-valued keys must not change semantics.
std::uint32_t InstanceShadowFlags(const cgltf_extras& extras) {
    std::uint32_t flags = (1u << 1u) | (1u << 2u);
    if (!extras.data) return flags;
    const std::size_t bytes = std::strlen(extras.data);
    jsmn_parser parser;
    jsmn_init(&parser);
    const int count = jsmn_parse(&parser, extras.data, bytes, nullptr, 0u);
    if (count <= 0) throw std::runtime_error("invalid node extras JSON");
    std::vector<jsmntok_t> tokens(static_cast<std::size_t>(count));
    jsmn_init(&parser);
    if (jsmn_parse(&parser, extras.data, bytes, tokens.data(), tokens.size()) != count)
        throw std::runtime_error("invalid node extras JSON tokens");
    if (tokens[0].type != JSMN_OBJECT) return flags;
    for (int index = 1; index < count;) {
        const auto& token = tokens[index];
        std::string key(extras.data + token.start, extras.data + token.end);
        cgltf_decode_string(key.data());
        key.resize(std::strlen(key.c_str()));
        const auto& value = tokens[index + 1];
        const std::uint32_t bit = key == "castShadow" ? (1u << 1u) : key == "receiveShadow" ? (1u << 2u) : 0u;
        if (bit != 0u) {
            const std::string text(extras.data + value.start, extras.data + value.end);
            if (value.type != JSMN_PRIMITIVE || (text != "true" && text != "false"))
                throw std::runtime_error(key + " must be boolean when declared");
            flags = text == "true" ? flags | bit : flags & ~bit;
        }
        index = cgltf_skip_json(tokens.data(), index + 1);
    }
    return flags;
}

// cgltf parses EXT_meshopt_compression but leaves decoding to its caller.
// Read only referenced views; the virtual decoded buffer need not exist on disk.
std::vector<unsigned char> ReadBufferRange(
    const cgltf_data& data, const cgltf_buffer& buffer, const std::string& path,
    std::size_t offset, std::size_t size) {
    if (offset > buffer.size || size > buffer.size - offset) {
        throw std::runtime_error("glTF buffer range exceeds declared size");
    }
    if (buffer.data) {
        const auto* bytes = static_cast<const unsigned char*>(buffer.data);
        return {bytes + offset, bytes + offset + size};
    }
    if (!buffer.uri) {
        if (&buffer != data.buffers) throw std::runtime_error("glTF has no embedded buffer");
        std::ifstream input(NativePath(path), std::ios::binary);
        std::uint32_t header[5]{};
        input.read(reinterpret_cast<char*>(header), sizeof(header));
        if (!input || header[0] != 0x46546c67u || header[1] != 2u || header[4] != 0x4e4f534au)
            throw std::runtime_error("glTF buffer has no readable GLB payload");
        const std::uint64_t begin = 28ull + header[3];
        std::uint32_t chunk[2]{};
        input.seekg(std::streamoff(begin - 8u));
        input.read(reinterpret_cast<char*>(chunk), sizeof(chunk));
        if (!input || chunk[1] != 0x004e4942u || offset > chunk[0] || size > chunk[0] - offset)
            throw std::runtime_error("GLB BIN extent is invalid");
        std::vector<unsigned char> bytes(size);
        input.seekg(std::streamoff(begin + offset));
        input.read(reinterpret_cast<char*>(bytes.data()), std::streamsize(size));
        if (!input) throw std::runtime_error("short GLB BIN read");
        return bytes;
    }
    std::string uri(buffer.uri);
    if (uri.rfind("data:", 0u) == 0u || uri.find(":") != std::string::npos || uri.find("%00") != std::string::npos) {
        throw std::runtime_error("range importer requires a local external buffer");
    }
    cgltf_decode_uri(uri.data());
    uri.resize(std::strlen(uri.c_str()));
    const auto uriPath = NativePath(uri);
    if (uriPath.is_absolute() || uri.find(':') != std::string::npos)
        throw std::runtime_error("Offline buffer URI must be a local relative path");
    const auto source = NativePath(path).parent_path() / uriPath;
    std::ifstream input(source, std::ios::binary | std::ios::ate);
    if (!input) throw std::runtime_error("cannot open glTF buffer: " + uri);
    const auto length = input.tellg();
    if (length < 0 || std::uint64_t(length) != buffer.size) {
        throw std::runtime_error("glTF external buffer size differs from descriptor");
    }
    if (offset > std::size_t(std::numeric_limits<std::streamoff>::max()) ||
        size > std::size_t(std::numeric_limits<std::streamsize>::max())) {
        throw std::runtime_error("glTF range exceeds host file limits");
    }
    std::vector<unsigned char> bytes(size);
    input.seekg(std::streamoff(offset));
    input.read(reinterpret_cast<char*>(bytes.data()), std::streamsize(size));
    if (!input) throw std::runtime_error("short read of glTF buffer range");
    return bytes;
}

void LoadView(cgltf_data& data, cgltf_buffer_view* view, const std::string& path) {
    if (!view || view->data) return;
    std::vector<unsigned char> decoded;
    if (view->has_meshopt_compression) {
        const auto& compression = view->meshopt_compression;
        if (!compression.buffer || compression.count == 0u || compression.stride == 0u ||
            compression.count > std::numeric_limits<std::size_t>::max() / compression.stride ||
            compression.count * compression.stride != view->size) {
            throw std::runtime_error("invalid meshopt decoded extent");
        }
        const auto encoded = ReadBufferRange(data, *compression.buffer, path, compression.offset, compression.size);
        decoded.resize(view->size);
        int result = -1;
        switch (compression.mode) {
        case cgltf_meshopt_compression_mode_attributes:
            if (compression.stride > 256u || compression.stride % 4u != 0u) {
                throw std::runtime_error("invalid meshopt attribute stride");
            }
            result = meshopt_decodeVertexBuffer(decoded.data(), compression.count, compression.stride, encoded.data(), encoded.size());
            break;
        case cgltf_meshopt_compression_mode_triangles:
        case cgltf_meshopt_compression_mode_indices:
            if ((compression.stride != 2u && compression.stride != 4u) ||
                (compression.mode == cgltf_meshopt_compression_mode_triangles && compression.count % 3u != 0u) ||
                compression.filter != cgltf_meshopt_compression_filter_none) {
                throw std::runtime_error("invalid meshopt index layout");
            }
            result = compression.mode == cgltf_meshopt_compression_mode_triangles
                ? meshopt_decodeIndexBuffer(decoded.data(), compression.count, compression.stride, encoded.data(), encoded.size())
                : meshopt_decodeIndexSequence(decoded.data(), compression.count, compression.stride, encoded.data(), encoded.size());
            break;
        default:
            throw std::runtime_error("unsupported meshopt compression mode");
        }
        if (result != 0) throw std::runtime_error("meshopt buffer decode failed: " + std::to_string(result));
        switch (compression.filter) {
        case cgltf_meshopt_compression_filter_none: break;
        case cgltf_meshopt_compression_filter_octahedral:
            if (compression.stride != 4u && compression.stride != 8u) throw std::runtime_error("invalid meshopt oct stride");
            meshopt_decodeFilterOct(decoded.data(), compression.count, compression.stride); break;
        case cgltf_meshopt_compression_filter_quaternion:
            if (compression.stride != 8u) throw std::runtime_error("invalid meshopt quaternion stride");
            meshopt_decodeFilterQuat(decoded.data(), compression.count, compression.stride); break;
        case cgltf_meshopt_compression_filter_exponential:
            meshopt_decodeFilterExp(decoded.data(), compression.count, compression.stride); break;
        default: throw std::runtime_error("unsupported meshopt filter");
        }
    } else {
        if (!view->buffer) throw std::runtime_error("glTF view has no buffer");
        decoded = ReadBufferRange(data, *view->buffer, path, view->offset, view->size);
    }
    // cgltf_free owns view.data through this same allocator.
    void* memory = data.memory.alloc_func(data.memory.user_data, decoded.size());
    if (!memory) throw std::bad_alloc();
    std::memcpy(memory, decoded.data(), decoded.size());
    view->data = memory;
}

void LoadAccessor(cgltf_data& data, const cgltf_accessor* accessor, const std::string& path) {
    if (!accessor) return;
    LoadView(data, accessor->buffer_view, path);
    if (accessor->is_sparse) {
        LoadView(data, accessor->sparse.indices_buffer_view, path);
        LoadView(data, accessor->sparse.values_buffer_view, path);
        const auto& sparse=accessor->sparse;
        const auto* bytes=cgltf_buffer_view_data(sparse.indices_buffer_view)+sparse.indices_byte_offset;
        const auto width=cgltf_component_size(sparse.indices_component_type);
        std::uint32_t previous=0u;
        for(std::size_t i=0u;i<sparse.count;++i) {
            std::uint32_t value=0u;std::memcpy(&value,bytes+i*width,width);
            if(value>=accessor->count || (i && value<=previous))throw std::runtime_error("Sparse indices are not strictly ascending in the accessor domain");
            previous=value;
        }
    }
}

const cgltf_accessor* FindAttribute(
    const cgltf_primitive& primitive, cgltf_attribute_type type, int index = 0) {
    for (cgltf_size i = 0; i < primitive.attributes_count; ++i) {
        const cgltf_attribute& attribute = primitive.attributes[i];
        if (attribute.type == type && attribute.index == index) return attribute.data;
    }
    return nullptr;
}

cgltf_accessor ResolveAccessorElement(const cgltf_accessor* accessor, cgltf_size& index) {
    cgltf_accessor element = *accessor;
    if (accessor->is_sparse) {
        const auto& sparse = accessor->sparse;
        const auto* bytes = cgltf_buffer_view_data(sparse.indices_buffer_view) + sparse.indices_byte_offset;
        const auto width = cgltf_component_size(sparse.indices_component_type);
        const auto sparseIndex = [&](std::size_t i) {
            std::uint32_t value = 0u;
            std::memcpy(&value, bytes + i * width, width);
            return value;
        };
        std::size_t low = 0u, high = sparse.count;
        while (low < high) {
            const auto middle = low + (high - low) / 2u;
            if (sparseIndex(middle) < index) low = middle + 1u; else high = middle;
        }
        element.is_sparse = false;
        if (low < sparse.count && sparseIndex(low) == index) {
            element.buffer_view = sparse.values_buffer_view;
            element.stride = cgltf_calc_size(accessor->type, accessor->component_type);
            element.offset = sparse.values_byte_offset + low * element.stride;
            index = 0u;
        }
    }
    return element;
}

void ReadFloat(const cgltf_accessor* accessor, cgltf_size index, float* values, cgltf_size count) {
    const auto element = ResolveAccessorElement(accessor, index);
    if (!cgltf_accessor_read_float(&element, index, values, count)) {
        throw std::runtime_error("cgltf failed to decode a vertex accessor");
    }
    for (cgltf_size component = 0; component < count; ++component) {
        if (!std::isfinite(values[component])) throw std::runtime_error("glTF contains non-finite vertex data");
    }
}

std::uint32_t MaterialFlags(const cgltf_material* material) {
    std::uint32_t flags = kMeshletCastsShadow;
    if (!material || material->alpha_mode == cgltf_alpha_mode_opaque) flags |= kMeshletOpaque;
    else if (material->alpha_mode == cgltf_alpha_mode_mask) flags |= kMeshletMask;
    else flags |= kMeshletBlend;
    if (material && material->double_sided) flags |= kMeshletTwoSided;
    return flags;
}

MaterialDomain DecodePrimitive(const cgltf_data& data, const cgltf_primitive& primitive, const GltfImportSelection& selection) {
    if (primitive.type != cgltf_primitive_type_triangles) throw std::runtime_error("OEG V3 accepts triangle primitives only");
    const cgltf_accessor* position = FindAttribute(primitive, cgltf_attribute_type_position);
    if (!position || position->count < 3u || position->count >= kInvalidId) throw std::runtime_error("glTF primitive POSITION count is invalid");
    const cgltf_accessor* normal = FindAttribute(primitive, cgltf_attribute_type_normal);
    const auto live = [&](std::uint32_t bit) { return selection.cookMask == kInvalidId || (selection.cookMask & bit); };
    const cgltf_accessor* tangent = live(kAttributeTangent) ? FindAttribute(primitive, cgltf_attribute_type_tangent) : nullptr;
    const cgltf_accessor* uv0 = live(kAttributeUv0) ? FindAttribute(primitive, cgltf_attribute_type_texcoord, 0) : nullptr;
    const cgltf_accessor* uv1 = live(kAttributeUv1) ? FindAttribute(primitive, cgltf_attribute_type_texcoord, 1) : nullptr;
    const cgltf_accessor* color = live(kAttributeColor) ? FindAttribute(primitive, cgltf_attribute_type_color, 0) : nullptr;

    MaterialDomain domain;
    domain.materialId = 0u;
    domain.meshletFlags = MaterialFlags(primitive.material);
    if (selection.cookMask != kInvalidId) {
        if ((selection.cookMask & 3u) != 3u || (selection.cookMask & ~63u)) throw std::runtime_error("Invalid cook-live attribute mask");
        domain.normalUvSet = selection.normalUvSet;
        std::copy(selection.uvWeights.begin(), selection.uvWeights.end(), domain.uvWeights);
    } else if (const auto* m = primitive.material) {
        const auto uvSet = [](const cgltf_texture_view& slot) {
            return slot.has_transform && slot.transform.has_texcoord ? slot.transform.texcoord : slot.texcoord;
        };
        const cgltf_texture_view* slots[] = {&m->pbr_metallic_roughness.base_color_texture,
            &m->pbr_metallic_roughness.metallic_roughness_texture, &m->normal_texture,
            &m->occlusion_texture, &m->emissive_texture, &m->specular.specular_texture,
            &m->specular.specular_color_texture, &m->clearcoat.clearcoat_texture,
            &m->clearcoat.clearcoat_roughness_texture, &m->clearcoat.clearcoat_normal_texture};
        for (const auto* slot : slots) if (slot->texture) {
            const auto uv = uvSet(*slot);
            if (uv < 0 || uv > 1) throw std::runtime_error("Geometry cooking supports UV0/UV1 only");
            for (unsigned axis=0;axis<2;++axis) {
                const float scale = slot->has_transform ? slot->transform.scale[axis] : 1.0f;
                if (!std::isfinite(scale)) throw std::runtime_error("invalid texture scale");
                domain.uvWeights[uv*2+axis] = std::max(domain.uvWeights[uv*2+axis], 0.1f*std::abs(scale));
            }
        }
        if (m->normal_texture.texture) domain.normalUvSet = uvSet(m->normal_texture);
    }
    domain.attributeMask = kAttributePosition | kAttributeNormal;
    if (tangent) domain.attributeMask |= kAttributeTangent;
    if (uv0) domain.attributeMask |= kAttributeUv0;
    if (uv1) domain.attributeMask |= kAttributeUv1;
    if (color) domain.attributeMask |= kAttributeColor;
    domain.vertices.resize(position->count);
    for (cgltf_size i = 0; i < position->count; ++i) {
        CanonicalVertex& vertex = domain.vertices[i];
        ReadFloat(position, i, vertex.position, 3u);
        if (normal) ReadFloat(normal, i, vertex.normal, 3u);
        if (tangent) ReadFloat(tangent, i, vertex.tangent, 4u);
        if (uv0) ReadFloat(uv0, i, vertex.uv0, 2u);
        if (uv1) ReadFloat(uv1, i, vertex.uv1, 2u);
        if (color) ReadFloat(color, i, vertex.color, 4u);
    }
    const std::size_t indexCount = primitive.indices ? primitive.indices->count : position->count;
    if (indexCount == 0u || indexCount % 3u != 0u) throw std::runtime_error("glTF primitive indices are not a triangle list");
    domain.indices.resize(indexCount);
    for (std::size_t i = 0; i < indexCount; ++i) {
        std::size_t index=i;
        if(primitive.indices) {
            cgltf_size elementIndex=i;
            const auto element=ResolveAccessorElement(primitive.indices,elementIndex);
            index=cgltf_accessor_read_index(&element,elementIndex);
        }
        if (index >= domain.vertices.size()) throw std::runtime_error("glTF index exceeds primitive vertex count");
        domain.indices[i] = std::uint32_t(index);
    }
    if (!normal) GenerateCanonicalNormalsV4(domain);
    return domain;
}

void ProtectSiblingContacts(cgltf_data& data, const cgltf_mesh& mesh, std::uint32_t primitive,
    const std::string& path, MaterialDomain& domain) {
    std::vector<std::array<float, 3>> contacts;
    for (std::size_t p = 0u; p < mesh.primitives_count; ++p) {
        if (p == primitive) continue;
        const auto& sibling = mesh.primitives[p];
        const auto* positions = FindAttribute(sibling, cgltf_attribute_type_position);
        if (!positions) throw std::runtime_error("Sibling primitive has no positions");
        LoadAccessor(data, positions, path);
        LoadAccessor(data, sibling.indices, path);
        std::vector<std::uint8_t> seen(positions->count, 0u);
        const auto count = sibling.indices ? sibling.indices->count : positions->count;
        for (std::size_t i = 0u; i < count; ++i) {
            std::size_t index = i;
            if (sibling.indices) {
                cgltf_size at = i;
                const auto element = ResolveAccessorElement(sibling.indices, at);
                index = cgltf_accessor_read_index(&element, at);
            }
            if (index >= positions->count) throw std::runtime_error("Sibling contact index exceeds source");
            if (seen[index]) continue;
            seen[index] = 1u;
            std::array<float, 3> position;
            ReadFloat(positions, index, position.data(), 3u);
            contacts.push_back(position);
        }
    }
    ProtectCanonicalContactsV4(domain, std::move(contacts));
}


struct ParsedSource {
    // JSON storage outlives cgltf's metadata and embedded extras references.
    std::vector<char> json;
    std::unique_ptr<cgltf_data, CgltfDeleter> data;
    std::vector<std::uint8_t> reachable;
    std::uint32_t sceneIndex = 0u;
};

ParsedSource ParseSource(const std::string& path) {
    std::ifstream input(NativePath(path), std::ios::binary | std::ios::ate);
    if (!input) throw std::runtime_error("cannot open glTF source");
    const auto bytes = input.tellg();
    input.seekg(0);
    std::uint32_t header[5]{};
    input.read(reinterpret_cast<char*>(header), sizeof(header));
    const bool glb = header[0] == 0x46546c67u;
    const auto jsonBytes = glb ? std::uint64_t(header[3]) : std::uint64_t(bytes);
    if (jsonBytes == 0u || jsonBytes > 64ull * 1024u * 1024u ||
        (glb && (header[1] != 2u || header[4] != 0x4e4f534au || header[2] != std::uint64_t(bytes) || 20u + jsonBytes > std::uint64_t(bytes))))
        throw std::runtime_error("glTF metadata exceeds capacity or has invalid extent");
    input.clear(); input.seekg(glb ? 20 : 0);
    ParsedSource source;
    source.json.resize(std::size_t(jsonBytes));
    input.read(source.json.data(), std::streamsize(jsonBytes));
    if (!input) throw std::runtime_error("short glTF metadata read");
    cgltf_options options{};
    cgltf_data* raw = nullptr;
    const auto parsed = cgltf_parse(&options, source.json.data(), source.json.size(), &raw);
    if (parsed != cgltf_result_success) throw std::runtime_error("cgltf metadata parse failed: " + std::to_string(parsed));
    source.data.reset(raw);
    if (cgltf_validate(raw) != cgltf_result_success) throw std::runtime_error("cgltf_validate failed");
    const auto* scene = raw->scene ? raw->scene : (raw->scenes_count ? raw->scenes : nullptr);
    if (!scene) throw std::runtime_error("Static offline import requires a selected scene");
    source.sceneIndex = std::uint32_t(scene - raw->scenes);
    source.reachable.resize(raw->nodes_count, 0u);
    std::vector<const cgltf_node*> pending;
    for (cgltf_size root = 0u; root < scene->nodes_count; ++root) {
        if (scene->nodes[root]->parent) throw std::runtime_error("Scene root has a parent");
        pending.push_back(scene->nodes[root]);
    }
    while (!pending.empty()) {
        const auto* node = pending.back(); pending.pop_back();
        const auto index = std::size_t(node - raw->nodes);
        if (index >= source.reachable.size() || source.reachable[index]) throw std::runtime_error("Selected scene repeats/cycles a node");
        source.reachable[index] = 1u;
        if (node->skin) throw std::runtime_error("Static offline import does not support skinning");
        if (node->has_matrix) {
            for (float value : node->matrix) if (!std::isfinite(value)) throw std::runtime_error("Nonfinite node matrix");
            if (node->has_translation || node->has_rotation || node->has_scale) throw std::runtime_error("Node cannot combine matrix and TRS");
        } else {
            for (float value : node->translation) if (!std::isfinite(value)) throw std::runtime_error("Nonfinite node translation");
            for (float value : node->scale) if (!std::isfinite(value)) throw std::runtime_error("Nonfinite node scale");
            if (node->has_rotation) {
                const auto* q = node->rotation;
                const float length = std::sqrt(q[0]*q[0]+q[1]*q[1]+q[2]*q[2]+q[3]*q[3]);
                if (!std::isfinite(length) || std::abs(length-1.0f) > 1e-4f) throw std::runtime_error("Node quaternion is not unit length");
            }
        }
        if (node->has_mesh_gpu_instancing && !node->mesh) throw std::runtime_error("Instancing carrier requires a mesh");
        for (cgltf_size child = 0u; child < node->children_count; ++child) pending.push_back(node->children[child]);
    }
    // Decode only the bounded inline domain. cgltf_load_buffers would also
    // eagerly read every unrelated external buffer if any one data URI exists.
    std::uint64_t inlineBytes = 0u;
    for (cgltf_size i = 0u; i < raw->buffers_count; ++i) {
        auto& buffer = raw->buffers[i];
        if (!buffer.uri || std::strncmp(buffer.uri, "data:", 5u) != 0) continue;
        const char* comma = std::strchr(buffer.uri, ',');
        if (!comma || comma - buffer.uri < 7 || std::strncmp(comma - 7, ";base64", 7u) != 0 ||
            buffer.size > 64u * 1024u * 1024u - inlineBytes)
            throw std::runtime_error("Inline glTF buffer exceeds metadata capacity/encoding");
        inlineBytes += buffer.size;
        if (cgltf_load_buffer_base64(&options, buffer.size, comma + 1, &buffer.data) != cgltf_result_success)
            throw std::runtime_error("embedded glTF buffer decode failed");
        buffer.data_free_method = cgltf_data_free_method_memory_free;
    }
    return source;
}

// A worker admits one immutable source session at a time. Commands are serial
// within the worker, so cgltf view.data has exactly one writer. The cache is
// trimmed only between commands, never while an accessor holds its bytes.
ParsedSource& SourceSession(const std::string& path) {
    static thread_local std::string currentPath;
    static thread_local std::unique_ptr<ParsedSource> current;
    if (!current || currentPath != path) {
        current = std::make_unique<ParsedSource>(ParseSource(path));
        currentPath = path;
    }
    std::uint64_t retained = 0u;
    for (std::size_t i = current->data->buffer_views_count; i-- > 0u;) {
        auto& view = current->data->buffer_views[i];
        if (!view.data) continue;
        if (view.size > 64ull * 1024u * 1024u - retained) {
            current->data->memory.free_func(current->data->memory.user_data, view.data);
            view.data = nullptr;
        } else retained += view.size;
    }
    return *current;
}

template<class Visitor>
void VisitInstanceMatrices(cgltf_data& data, const cgltf_node& node, const std::string& path, Visitor&& visit) {
    const auto emit = [&](std::size_t index, const std::array<float, 16>& matrix) {
        for (float value : matrix) if (!std::isfinite(value))
            throw std::runtime_error("Nonfinite instance world transform");
        visit(index, matrix);
    };
    if (!node.has_mesh_gpu_instancing) {
        std::array<float, 16> matrix{};
        cgltf_node_transform_world(&node, matrix.data());
        emit(0u, matrix);
    } else {
        const auto& extension = node.mesh_gpu_instancing;
        if (extension.attributes_count == 0u) throw std::runtime_error("Instancing requires attributes");
        const cgltf_accessor *translation = nullptr, *rotation = nullptr, *scale = nullptr;
        std::size_t count = 0u;
        for (cgltf_size i = 0u; i < extension.attributes_count; ++i) {
            const auto& attribute = extension.attributes[i];
            const std::string name(attribute.name ? attribute.name : "");
            const auto* accessor = attribute.data;
            if (!accessor || accessor->count == 0u || (count && count != accessor->count)) throw std::runtime_error("Instancing count mismatch");
            if (accessor->count >= kInvalidId) throw std::runtime_error("Instance ordinal exceeds u32");
            const bool quaternion = name == "ROTATION";
            if (name != "TRANSLATION" && name != "ROTATION" && name != "SCALE")
                throw std::runtime_error("Unsupported instance custom attribute: " + name);
            if (accessor->type != (quaternion ? cgltf_type_vec4 : cgltf_type_vec3) ||
                (quaternion ? !((accessor->component_type == cgltf_component_type_r_32f && !accessor->normalized) ||
                    ((accessor->component_type == cgltf_component_type_r_8 || accessor->component_type == cgltf_component_type_r_16) && accessor->normalized)) :
                    accessor->component_type != cgltf_component_type_r_32f || accessor->normalized))
                throw std::runtime_error("Instancing accessor type/normalization is invalid");
            auto& destination = name == "TRANSLATION" ? translation : name == "ROTATION" ? rotation : scale;
            if (destination) throw std::runtime_error("Repeated instancing attribute");
            destination = accessor;
            count = accessor->count;
            std::uint64_t retained = 0u;
            for (cgltf_size v = 0u; v < data.buffer_views_count; ++v)
                if (data.buffer_views[v].data) retained += data.buffer_views[v].size;
            const cgltf_buffer_view* required[] = {accessor->buffer_view,
                accessor->is_sparse ? accessor->sparse.indices_buffer_view : nullptr,
                accessor->is_sparse ? accessor->sparse.values_buffer_view : nullptr};
            for (const auto* view : required) if (view && !view->data) retained += view->size;
            if (retained > 64u * 1024u * 1024u) throw std::runtime_error("Instance view working set exceeds metadata capacity");
            LoadAccessor(data, accessor, path);
        }
        // Accessor views are admitted above; emit without a count-sized matrix array.
        for (std::size_t index = 0u; index < count; ++index) {
            cgltf_node local{};
            local.parent = const_cast<cgltf_node*>(&node);
            local.has_translation = local.has_rotation = local.has_scale = 1;
            local.rotation[3] = 1.0f;
            local.scale[0] = local.scale[1] = local.scale[2] = 1.0f;
            if (translation) ReadFloat(translation, index, local.translation, 3u);
            if (rotation) ReadFloat(rotation, index, local.rotation, 4u);
            if (scale) ReadFloat(scale, index, local.scale, 3u);
            const float* q = local.rotation;
            if (std::abs(std::sqrt(q[0]*q[0]+q[1]*q[1]+q[2]*q[2]+q[3]*q[3])-1.0f) > 1e-4f)
                throw std::runtime_error("Instance rotation is not a unit quaternion");
            std::array<float, 16> matrix{};
            cgltf_node_transform_world(&local, matrix.data());
            emit(index, matrix);
        }
    }
}

std::vector<std::array<float, 16>> InstanceMatrices(cgltf_data& data, const cgltf_node& node, const std::string& path) {
    std::vector<std::array<float, 16>> matrices;
    VisitInstanceMatrices(data, node, path, [&](std::size_t, const std::array<float, 16>& matrix) {
        if (matrices.size() >= (64u * 1024u * 1024u) / sizeof(matrix))
            throw std::runtime_error("Canonical instance metadata exceeds capacity");
        matrices.push_back(matrix);
    });
    return matrices;
}

std::string JsonString(const std::string& value) {
    std::ostringstream output;
    output << '"';
    for (unsigned char c : value) {
        if (c == '"' || c == '\\') output << '\\' << char(c);
        else if (c < 32u) output << "\\u" << std::hex << std::setw(4) << std::setfill('0') << unsigned(c) << std::dec;
        else output << char(c);
    }
    output << '"';
    return output.str();
}

void CollectAccessorViews(const cgltf_accessor* accessor, std::set<const cgltf_buffer_view*>& views) {
    if (!accessor) return;
    if (accessor->buffer_view) views.insert(accessor->buffer_view);
    if (accessor->is_sparse) {
        views.insert(accessor->sparse.indices_buffer_view);
        views.insert(accessor->sparse.values_buffer_view);
    }
}

}  // namespace

void TrimGltfSourceSession(const std::string& path) {
    // SourceSession's bounded trim retains useful decoded views and the parsed
    // source dictionary, while releasing oversized views before idle admission.
    (void)SourceSession(path);
}

std::string InspectGltfCatalog(const std::string& path, const std::string& placementPath) {
    auto& source = SourceSession(path);
    auto& data = *source.data;
    std::vector<std::uint8_t> used(data.meshes_count, 0u);
    for (std::size_t i = 0u; i < data.nodes_count; ++i)
        if (source.reachable[i] && data.nodes[i].mesh) used[data.nodes[i].mesh - data.meshes] = 1u;
    std::ostringstream out;
    out << std::setprecision(9) << "{\"schema\":\"eengine-offline-catalog-v2\",\"scene\":" << source.sceneIndex << ",\"tasks\":[";
    bool comma = false;
    for (std::uint32_t m = 0u; m < data.meshes_count; ++m) if (used[m]) {
        const auto& mesh = data.meshes[m];
        for (std::uint32_t p = 0u; p < mesh.primitives_count; ++p) {
            const auto& primitive = mesh.primitives[p];
            if (primitive.type != cgltf_primitive_type_triangles || primitive.targets_count || primitive.has_draco_mesh_compression)
                throw std::runtime_error("Offline static profile requires triangle geometry without morph/Draco");
            const auto* position = FindAttribute(primitive, cgltf_attribute_type_position);
            if (!position) throw std::runtime_error("Primitive is missing POSITION");
            const auto indices = primitive.indices ? primitive.indices->count : position->count;
            if (!indices || indices % 3u) throw std::runtime_error("Invalid triangle count");
            if (comma) out << ',';
            comma = true;
            out << "{\"mesh\":" << m << ",\"primitive\":" << p << ",\"material\":"
                << (primitive.material ? std::uint32_t(primitive.material - data.materials) : kInvalidId)
                << ",\"vertices\":" << position->count << ",\"triangles\":" << indices / 3u << ",\"attributes\":[";
            std::set<const cgltf_buffer_view*> views;
            CollectAccessorViews(primitive.indices, views);
            for (std::size_t a = 0u; a < primitive.attributes_count; ++a) CollectAccessorViews(primitive.attributes[a].data, views);
            std::uint64_t boundaryWorkingBytes = 0u;
            {
                for (std::size_t sibling = 0u; sibling < mesh.primitives_count; ++sibling) if (sibling != p) {
                    const auto& other = mesh.primitives[sibling];
                    const auto* positions = FindAttribute(other, cgltf_attribute_type_position);
                    if (!positions) throw std::runtime_error("Sibling primitive has no positions");
                    CollectAccessorViews(positions, views);
                    CollectAccessorViews(other.indices, views);
                    boundaryWorkingBytes += positions->count * 17ull;
                }
            }
            const auto localView = [&](const cgltf_buffer_view* view) -> std::int64_t {
                return view ? std::distance(views.begin(), views.find(view)) : -1;
            };
            Sha256Builder metadata;
            const auto accessorKey = [&](const cgltf_accessor* a) {
                if (!a) { metadata.Add("none;"); return; }
                metadata.Add(std::to_string(a->type)+":"+std::to_string(a->component_type)+":"+std::to_string(a->normalized)+":"+
                    std::to_string(a->offset)+":"+std::to_string(a->count)+":"+std::to_string(a->stride)+":"+
                    std::to_string(a->is_sparse)+":"+std::to_string(a->sparse.count)+":"+
                    std::to_string(a->sparse.indices_byte_offset)+":"+std::to_string(a->sparse.values_byte_offset)+":"+
                    std::to_string(a->sparse.indices_component_type)+":"+
                    std::to_string(localView(a->buffer_view))+":"+
                    std::to_string(a->is_sparse ? localView(a->sparse.indices_buffer_view) : -1)+":"+
                    std::to_string(a->is_sparse ? localView(a->sparse.values_buffer_view) : -1)+";");
            };
            accessorKey(primitive.indices);
            for (std::size_t a = 0u; a < primitive.attributes_count; ++a) {
                const auto& attribute = primitive.attributes[a];
                if (a) out << ',';
                out << JsonString(attribute.name);
                metadata.Add(attribute.name); accessorKey(attribute.data);
                CollectAccessorViews(attribute.data, views);
            }
            out << "],\"boundaryWorkingBytes\":" << boundaryWorkingBytes
                << ",\"metadataHash\":" << JsonString(Hex(metadata.Finish())) << ",\"views\":[";
            bool viewComma = false;
            for (const auto* view : views) {
                if (viewComma) out << ',';
                viewComma = true;
                const auto& c = view->meshopt_compression;
                const auto* buffer = view->has_meshopt_compression ? c.buffer : view->buffer;
                const auto offset = view->has_meshopt_compression ? c.offset : view->offset;
                const auto size = view->has_meshopt_compression ? c.size : view->size;
                out << "{\"index\":" << (view-data.buffer_views) << ",\"buffer\":" << (buffer-data.buffers)
                    << ",\"offset\":" << JsonString(std::to_string(offset)) << ",\"bytes\":" << JsonString(std::to_string(size))
                    << ",\"decodedBytes\":" << view->size << ",\"stride\":" << view->stride
                    << ",\"compression\":[" << view->has_meshopt_compression << ',' << c.mode << ',' << c.filter << ',' << c.stride << ',' << c.count << "]}";
            }
            out << "]}";
        }
    }
    if (std::filesystem::exists(NativePath(placementPath))) throw std::runtime_error("Catalog placement spool must be new");
    std::ofstream placementFile(NativePath(placementPath), std::ios::binary);
    if (!placementFile) throw std::runtime_error("Cannot create Catalog placement spool");
    Sha256Builder placementHash;
    std::uint64_t placementCount = 0u;
    std::map<std::uint32_t, std::uint64_t> meshCounts;
    for (std::uint32_t n = 0u; n < data.nodes_count; ++n) {
        const auto& node = data.nodes[n];
        if (!source.reachable[n] || !node.mesh) continue;
        VisitInstanceMatrices(data, node, path, [&](std::size_t i, const std::array<float, 16>& matrix) {
            if (placementCount >= kInvalidId)
                throw std::runtime_error("Catalog placement source identity exceeds u32");
            std::array<std::uint8_t, 80> row{};
            const auto word = [&](std::size_t offset, std::uint32_t value) {
                for (std::size_t byte = 0u; byte < 4u; ++byte) row[offset + byte] = std::uint8_t(value >> (byte * 8u));
            };
            word(0u, n); word(4u, std::uint32_t(node.mesh-data.meshes));
            word(8u, node.has_mesh_gpu_instancing ? i : kInvalidId);
            word(12u, InstanceShadowFlags(node.extras));
            for (std::size_t axis = 0u; axis < 16u; ++axis) {
                std::uint32_t bits{};
                std::memcpy(&bits, &matrix[axis], sizeof(bits));
                word(16u + axis * 4u, bits);
            }
            placementFile.write(reinterpret_cast<const char*>(row.data()), std::streamsize(row.size()));
            if (!placementFile) throw std::runtime_error("Cannot write Catalog placement spool");
            placementHash.Add(row.data(), row.size());
            ++placementCount;
            ++meshCounts[std::uint32_t(node.mesh-data.meshes)];
        });
        // Catalog holds no live accessor readers across nodes. Retire decoded
        // views so total scene count cannot inflate the next node's admission.
        for (cgltf_size v = 0u; v < data.buffer_views_count; ++v) {
            auto& view = data.buffer_views[v];
            if (view.data) {
                data.memory.free_func(data.memory.user_data, view.data);
                view.data = nullptr;
            }
        }
    }
    placementFile.flush();
    if (!placementFile) throw std::runtime_error("Cannot flush Catalog placement spool");
    placementFile.close();
    if (!placementFile) throw std::runtime_error("Cannot close Catalog placement spool");
    out << "],\"placements\":{\"schema\":\"eengine-placement-spool-v1\",\"count\":" << placementCount
        << ",\"stride\":80,\"bytes\":" << JsonString(std::to_string(placementCount * 80u))
        << ",\"sha256\":" << JsonString(Hex(placementHash.Finish())) << ",\"meshCounts\":[";
    comma = false;
    for (const auto& pair : meshCounts) {
        if (comma) out << ',';
        comma = true;
        out << '[' << pair.first << ',' << pair.second << ']';
    }
    out << "]}}";
    return out.str();
}

ImportedSceneV4 ImportGltfPlacements(const std::string& path) {
    auto& source = SourceSession(path);
    auto& data = *source.data;
    ImportedSceneV4 output;
    for (std::uint32_t n = 0u; n < data.nodes_count; ++n) {
        const auto& node = data.nodes[n];
        if (!source.reachable[n] || !node.mesh) continue;
        const auto matrices = InstanceMatrices(data, node, path);
        const auto m = std::uint32_t(node.mesh - data.meshes);
        for (std::uint32_t i = 0u; i < matrices.size(); ++i) {
            for (std::uint32_t p = 0u; p < node.mesh->primitives_count; ++p) {
                SceneInstanceV4 instance;
                instance.worldTransform = matrices[i]; instance.flags = InstanceShadowFlags(node.extras);
                instance.sourceNode = n; instance.sourceMesh = m; instance.sourcePrimitive = p;
                instance.sourceInstance = node.has_mesh_gpu_instancing ? i : kInvalidId;
                const auto* material = node.mesh->primitives[p].material;
                instance.material = material ? std::uint32_t(material - data.materials) : kInvalidId;
                if ((output.instances.size() + 1u) * sizeof(SceneInstanceV4) > 64ull * 1024u * 1024u)
                    throw std::runtime_error("Scene placement metadata exceeds capacity");
                output.instances.push_back(instance);
            }
        }
    }
    return output;
}

ImportedSceneV4 ImportGltfCanonical(const std::string& path, GltfImportSelection selection) {
    auto& source = SourceSession(path);
    auto& data = *source.data;
    std::set<std::uint32_t> used;
    for (std::size_t n = 0u; n < data.nodes_count; ++n)
        if (source.reachable[n] && data.nodes[n].mesh) used.insert(std::uint32_t(data.nodes[n].mesh - data.meshes));
    if (selection.mesh != kInvalidId && !used.count(selection.mesh)) throw std::runtime_error("Selected mesh is not reachable");
    ImportedSceneV4 output;
    std::map<std::pair<std::uint32_t,std::uint32_t>,std::uint32_t> mapping;
    std::unordered_map<std::string,std::uint32_t> dedup;
    for (auto m : used) {
        if (selection.mesh != kInvalidId && m != selection.mesh) continue;
        const auto& mesh = data.meshes[m];
        for (std::uint32_t p = 0u; p < mesh.primitives_count; ++p) {
            if (selection.primitive != kInvalidId && p != selection.primitive) continue;
            const auto& primitive = mesh.primitives[p];
            if (primitive.targets_count || primitive.has_draco_mesh_compression) throw std::runtime_error("Unsupported static primitive deformation/compression");
            LoadAccessor(data, primitive.indices, path);
            for (std::size_t a = 0u; a < primitive.attributes_count; ++a) {
                const auto& attribute = primitive.attributes[a];
                std::uint32_t bit = 0u;
                if (attribute.type == cgltf_attribute_type_position) bit = kAttributePosition;
                if (attribute.type == cgltf_attribute_type_normal) bit = kAttributeNormal;
                if (attribute.type == cgltf_attribute_type_tangent) bit = kAttributeTangent;
                if (attribute.type == cgltf_attribute_type_texcoord && attribute.index <= 1) bit = attribute.index ? kAttributeUv1 : kAttributeUv0;
                if (attribute.type == cgltf_attribute_type_color && attribute.index == 0) bit = kAttributeColor;
                if (selection.cookMask == kInvalidId || (selection.cookMask & bit)) LoadAccessor(data, attribute.data, path);
            }
            CanonicalGeometryAsset asset;
            asset.sourceName = (mesh.name ? mesh.name : "mesh") + std::string(":") + std::to_string(p);
            asset.domains.push_back(DecodePrimitive(data, primitive, selection));
            ProtectSiblingContacts(data, mesh, p, path, asset.domains.back());
            if (selection.emissionMask != kInvalidId) {
                if ((selection.emissionMask & 3u) != 3u || (selection.emissionMask & ~63u)) throw std::runtime_error("Invalid geometry emission mask");
                asset.domains.back().emissionMask = std::uint16_t(selection.emissionMask);
            }
            FinalizeCanonicalGeometryAssetV4(asset);
            const auto key = Hex(asset.sourceHash);
            const auto found = dedup.find(key);
            const auto id = found == dedup.end() ? std::uint32_t(output.assets.size()) : found->second;
            mapping[{m,p}] = id;
            if (found == dedup.end()) { dedup.emplace(key,id); output.assets.push_back(std::move(asset)); }
        }
    }
    if (selection.prototypeOnly) {
        if (output.assets.size() != 1u) throw std::runtime_error("Prototype task requires one selected primitive");
        SceneInstanceV4 instance;
        instance.worldTransform = {1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1};
        instance.sourceMesh = selection.mesh;
        instance.sourcePrimitive = selection.primitive;
        output.instances.push_back(instance);
        return output;
    }
    for (std::uint32_t n = 0u; n < data.nodes_count; ++n) {
        const auto& node = data.nodes[n];
        if (!source.reachable[n] || !node.mesh) continue;
        const auto m = std::uint32_t(node.mesh - data.meshes);
        if (selection.mesh != kInvalidId && m != selection.mesh) continue;
        const auto matrices = InstanceMatrices(data, node, path);
        for (std::uint32_t i = 0u; i < matrices.size(); ++i) for (std::uint32_t p = 0u; p < node.mesh->primitives_count; ++p) {
            const auto found = mapping.find({m,p});
            if (found == mapping.end()) continue;
            SceneInstanceV4 instance;
            instance.assetIndex = found->second; instance.worldTransform = matrices[i];
            instance.flags = InstanceShadowFlags(node.extras); instance.sourceNode = n; instance.sourceMesh = m;
            instance.sourcePrimitive = p; instance.sourceInstance = node.has_mesh_gpu_instancing ? i : kInvalidId;
            const auto* material = node.mesh->primitives[p].material;
            instance.material = material ? std::uint32_t(material-data.materials) : kInvalidId;
            output.instances.push_back(instance);
        }
    }
    if (output.assets.empty() || output.instances.empty()) throw std::runtime_error("Selected scene has no triangle geometry");
    return output;
}

}  // namespace eengine::asset
