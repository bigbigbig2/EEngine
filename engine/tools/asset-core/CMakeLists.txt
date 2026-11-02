cmake_minimum_required(VERSION 3.24)
project(eengine_asset_core LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(UPSTREAM_GEOMETRY_SOURCE_DIR "" CACHE PATH "Pinned upstream geometry source root")
if(NOT UPSTREAM_GEOMETRY_SOURCE_DIR)
    message(FATAL_ERROR "Set UPSTREAM_GEOMETRY_SOURCE_DIR to the pinned upstream checkout; see docs/porting/geometry.md")
endif()

function(require_upstream_geometry_sha256 relative expected)
    set(source "${UPSTREAM_GEOMETRY_SOURCE_DIR}/${relative}")
    if(NOT EXISTS "${source}")
        message(FATAL_ERROR "Missing pinned Nyx source: ${source}")
    endif()
    file(SHA256 "${source}" actual)
    string(TOLOWER "${actual}" actual)
    if(NOT actual STREQUAL expected)
        message(FATAL_ERROR "Nyx source identity mismatch for ${relative}: ${actual}")
    endif()
endfunction()

require_upstream_geometry_sha256("MiniEngine/Model/MeshletBuilder.cpp" "b749346382b0f9a1574f0c0566a2860bff2acfbc6521df6f153a42653c81e84a")
require_upstream_geometry_sha256("MiniEngine/Model/ModelConvert.cpp" "8bdf016e0f36e70f0c1aa46d679ab0e1b4f57ea30e0748a6549675620cc8a059")
require_upstream_geometry_sha256("MiniEngine/Model/MeshletStructs.h" "1edfaa25d2e12067b98d93599142b110e2509be96471fa09a00b029484ef9b23")
require_upstream_geometry_sha256("MiniEngine/Model/GeometryStreaming.cpp" "acb3aa4786eb6367e92b99e9e295c83e0aade516d59578f23ff38496f838a072")
require_upstream_geometry_sha256("MiniEngine/Model/GeometryStreaming.h" "4bee73ffc0c29ad7670bb7c5ac1567a281b3f33271adfc534d834dc88897c264")
require_upstream_geometry_sha256("MiniEngine/Model/Shaders/DAGCull.slang" "6534dd8794248d693acd07488653a625df3b4fac11117f96537a43857dcfee7e")
require_upstream_geometry_sha256("MiniEngine/Model/Shaders/VBufferMesh.slang" "9f374a2437d5ab939ae4d98289c150097bdab17305191ff97abf3fd1d13c621d")
require_upstream_geometry_sha256("MiniEngine/ThirdParty/meshoptimizer/simplifier.cpp" "131b2092e1acd5546d46fba5463c2a8027089565826ce75790c3e5bc45acf8b2")
require_upstream_geometry_sha256("MiniEngine/ThirdParty/meshoptimizer/meshoptimizer.h" "a05dfed026d1dbeea6b38751ff22397e48a6706a4138e92a160ad57e33f7c0fd")
require_upstream_geometry_sha256("MiniEngine/ThirdParty/cgltf/cgltf.h" "123d322d3eff8db5dc34a690131037a89972dff91793050caa48353a5911b4d7")

include("${CMAKE_CURRENT_SOURCE_DIR}/vendor/meshoptimizer/verify.cmake")
include("${CMAKE_CURRENT_SOURCE_DIR}/vendor/zstd/verify.cmake")

file(GLOB MESHOPTIMIZER_SOURCES CONFIGURE_DEPENDS
    "${CMAKE_CURRENT_SOURCE_DIR}/vendor/meshoptimizer/*.cpp")


file(GLOB ZSTD_SOURCES CONFIGURE_DEPENDS "vendor/zstd/lib/common/*.c" "vendor/zstd/lib/compress/*.c" "vendor/zstd/lib/decompress/*.c")
add_executable(eengine-asset-cooker
    cli/main.cpp
    src/Hash.cpp
    src/GeometryCookRecipe.cpp
    src/OegPackCodec.cpp
    src/import/GltfImporter.cpp
    src/geometry/CanonicalGeometry.cpp
    src/geometry/CookedGeometryDomain.cpp
    src/geometry/GeometryCooker.cpp
    src/product/DecodedGeometryProduct.cpp
    src/package/OegPackWriter.cpp
    ${ZSTD_SOURCES}
    ${MESHOPTIMIZER_SOURCES})

target_include_directories(eengine-asset-cooker PRIVATE
    include
    "${UPSTREAM_GEOMETRY_SOURCE_DIR}/MiniEngine/ThirdParty/cgltf"
    "${CMAKE_CURRENT_SOURCE_DIR}/vendor/zstd/lib"
    "${CMAKE_CURRENT_SOURCE_DIR}/vendor/meshoptimizer")

target_compile_definitions(eengine-asset-cooker PRIVATE ZSTD_LEGACY_SUPPORT=0 ZSTD_DISABLE_ASM=1)
if(MSVC)
    target_compile_options(eengine-asset-cooker PRIVATE /W4 /fp:precise)
else()
    target_compile_options(eengine-asset-cooker PRIVATE -Wall -Wextra -fno-fast-math)
endif()

if(WIN32)
    target_link_libraries(eengine-asset-cooker PRIVATE Psapi)
endif()
