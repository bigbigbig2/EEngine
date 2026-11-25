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

require_upstream_geometry_sha256("MiniEngine/ThirdParty/cgltf/cgltf.h" "123d322d3eff8db5dc34a690131037a89972dff91793050caa48353a5911b4d7")

include("${CMAKE_CURRENT_SOURCE_DIR}/vendor/meshoptimizer/verify.cmake")
include("${CMAKE_CURRENT_SOURCE_DIR}/vendor/zstd/verify.cmake")
include("${CMAKE_CURRENT_SOURCE_DIR}/vendor/clipper2/verify.cmake")
include("${CMAKE_CURRENT_SOURCE_DIR}/vendor/earcut/verify.cmake")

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
    src/geometry/MeshSdf.cpp
    src/geometry/MeshSdfMask.cpp
    src/product/DecodedGeometryProduct.cpp
    src/package/OegPackWriter.cpp
    src/package/OegPackBuilderV7.cpp
    src/package/OegPackWriterV7.cpp
    src/vegetation/Cardify.cpp
    src/vegetation/AssemblyDag.cpp
    src/geometry/PositionQuantization.cpp
    vendor/clipper2/src/clipper.engine.cpp
    vendor/clipper2/src/clipper.offset.cpp
    vendor/clipper2/src/clipper.rectclip.cpp
    ${ZSTD_SOURCES}
    ${MESHOPTIMIZER_SOURCES})

target_include_directories(eengine-asset-cooker PRIVATE
    include
    "${UPSTREAM_GEOMETRY_SOURCE_DIR}/MiniEngine/ThirdParty/cgltf"
    "${CMAKE_CURRENT_SOURCE_DIR}/vendor/zstd/lib"
    "${CMAKE_CURRENT_SOURCE_DIR}/vendor/meshoptimizer"
    "${CMAKE_CURRENT_SOURCE_DIR}/vendor/clipper2/include"
    "${CMAKE_CURRENT_SOURCE_DIR}/vendor/earcut/include")

target_compile_definitions(eengine-asset-cooker PRIVATE ZSTD_LEGACY_SUPPORT=0 ZSTD_DISABLE_ASM=1)
if(MSVC)
    target_compile_options(eengine-asset-cooker PRIVATE /W4 /fp:precise)
else()
    target_compile_options(eengine-asset-cooker PRIVATE -Wall -Wextra -fno-fast-math)
endif()

if(WIN32)
    target_link_libraries(eengine-asset-cooker PRIVATE Psapi Shell32)
endif()
