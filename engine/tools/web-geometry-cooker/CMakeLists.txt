cmake_minimum_required(VERSION 3.24)
project(eengine_web_geometry_cooker LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(UPSTREAM_GEOMETRY_SOURCE_DIR "" CACHE PATH "Pinned upstream geometry source root")
if(NOT UPSTREAM_GEOMETRY_SOURCE_DIR)
    message(FATAL_ERROR "Set UPSTREAM_GEOMETRY_SOURCE_DIR to the pinned upstream checkout; see docs/porting/geometry.md")
endif()
set(EENGINE_WEB_COOK_INITIAL_MEMORY_MB 64 CACHE STRING "Initial portable-single WASM memory")
set(EENGINE_WEB_COOK_MAXIMUM_MEMORY_MB 512 CACHE STRING "Maximum portable-single WASM memory")
option(EENGINE_WEB_COOK_THREADS "Build the cross-origin-isolated pthread specialization" OFF)
set(EENGINE_WEB_COOK_MAX_THREADS 8 CACHE STRING "pthread pool size for the isolated-pthreads profile")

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

get_filename_component(EENGINE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../.." ABSOLUTE)
set(ASSET_CORE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../asset-core")
set(MESHOPTIMIZER_DIR "${ASSET_CORE_DIR}/vendor/meshoptimizer")
include("${MESHOPTIMIZER_DIR}/verify.cmake")
file(GLOB MESHOPTIMIZER_SOURCES CONFIGURE_DEPENDS "${MESHOPTIMIZER_DIR}/*.cpp")

set(WEB_COOKER_SOURCES
    src/WebGeometryCookerAbi.cpp
    "${ASSET_CORE_DIR}/src/Hash.cpp"
    "${ASSET_CORE_DIR}/src/GeometryCookRecipe.cpp"
    "${ASSET_CORE_DIR}/src/OegPackCodec.cpp"
    "${ASSET_CORE_DIR}/src/geometry/CanonicalGeometry.cpp"
    "${ASSET_CORE_DIR}/src/geometry/GeometryCooker.cpp"
    "${ASSET_CORE_DIR}/src/product/DecodedGeometryProduct.cpp"
    ${MESHOPTIMIZER_SOURCES})

add_executable(eengine-web-geometry-cooker ${WEB_COOKER_SOURCES})
target_include_directories(eengine-web-geometry-cooker PRIVATE
    include
    "${ASSET_CORE_DIR}/include"
    "${MESHOPTIMIZER_DIR}")
target_compile_options(eengine-web-geometry-cooker PRIVATE
    -Wall -Wextra -fno-fast-math -ffp-contract=off -fexceptions)

if(EMSCRIPTEN)
    math(EXPR EENGINE_WEB_COOK_INITIAL_MEMORY_BYTES "${EENGINE_WEB_COOK_INITIAL_MEMORY_MB} * 1024 * 1024")
    math(EXPR EENGINE_WEB_COOK_MAXIMUM_MEMORY_BYTES "${EENGINE_WEB_COOK_MAXIMUM_MEMORY_MB} * 1024 * 1024")
    set_target_properties(eengine-web-geometry-cooker PROPERTIES SUFFIX ".mjs")
    target_link_options(eengine-web-geometry-cooker PRIVATE
        --no-entry
        -fexceptions
        -sWASM=1
        -sMODULARIZE=1
        -sEXPORT_ES6=1
        -sENVIRONMENT=worker
        -sFILESYSTEM=0
        "-sEXPORTED_RUNTIME_METHODS=['HEAPU8']"
        -sWASM_BIGINT=1
        -sALLOW_MEMORY_GROWTH=1
        "-sINITIAL_MEMORY=${EENGINE_WEB_COOK_INITIAL_MEMORY_BYTES}"
        "-sMAXIMUM_MEMORY=${EENGINE_WEB_COOK_MAXIMUM_MEMORY_BYTES}"
        "-sEXPORTED_FUNCTIONS=['_malloc','_free','_eengine_web_geometry_cook_abi_version','_eengine_web_geometry_cook','_eengine_web_geometry_cook_plan','_eengine_web_geometry_cook_builder_begin','_eengine_web_geometry_cook_builder_append','_eengine_web_geometry_cook_builder_finish','_eengine_web_geometry_cook_builder_destroy','_eengine_web_geometry_cook_produce_page','_eengine_web_geometry_cook_page_status','_eengine_web_geometry_cook_release_page','_eengine_web_geometry_cook_destroy','_eengine_web_geometry_cook_section_size','_eengine_web_geometry_cook_copy_section','_eengine_web_geometry_cook_page_count','_eengine_web_geometry_cook_last_error_size','_eengine_web_geometry_cook_copy_last_error']")
    if(EENGINE_WEB_COOK_THREADS)
        target_compile_options(eengine-web-geometry-cooker PRIVATE -pthread)
        target_link_options(eengine-web-geometry-cooker PRIVATE
            -pthread
            -sALLOW_MEMORY_GROWTH=0
            "-sPTHREAD_POOL_SIZE=${EENGINE_WEB_COOK_MAX_THREADS}"
            "-sPTHREAD_POOL_SIZE_STRICT=0"
            "-sINITIAL_MEMORY=${EENGINE_WEB_COOK_MAXIMUM_MEMORY_BYTES}"
            "-sMAXIMUM_MEMORY=${EENGINE_WEB_COOK_MAXIMUM_MEMORY_BYTES}")
    endif()
else()
    target_sources(eengine-web-geometry-cooker PRIVATE tests/WebGeometryCookerAbiTest.cpp)
endif()
