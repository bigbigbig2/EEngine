cmake_minimum_required(VERSION 3.24)
project(eengine_web_geometry_cooker LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(EENGINE_WEB_COOK_INITIAL_MEMORY_MB 64 CACHE STRING "Initial portable-single WASM memory")
set(EENGINE_WEB_COOK_MAXIMUM_MEMORY_MB 512 CACHE STRING "Maximum portable-single WASM memory")
option(EENGINE_WEB_COOK_THREADS "Build the cross-origin-isolated pthread specialization" OFF)
set(EENGINE_WEB_COOK_MAX_THREADS 8 CACHE STRING "pthread pool size for the isolated-pthreads profile")

get_filename_component(EENGINE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../.." ABSOLUTE)
set(ASSET_CORE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../asset-core")
set(MESHOPTIMIZER_DIR "${ASSET_CORE_DIR}/vendor/meshoptimizer")
include("${MESHOPTIMIZER_DIR}/verify.cmake")
file(GLOB MESHOPTIMIZER_SOURCES CONFIGURE_DEPENDS "${MESHOPTIMIZER_DIR}/*.cpp")
# GI P2-1c mesh SDF: MASK triangles are cut by Cardify (Clipper2 + earcut), as in the native cooker.
set(CLIPPER2_DIR "${ASSET_CORE_DIR}/vendor/clipper2")
set(EARCUT_DIR "${ASSET_CORE_DIR}/vendor/earcut")
# M2-1c-ii: pinned Zstd (identity-checked like the native cooker) for the OEGPACK 7 page blocks.
set(ZSTD_DIR "${ASSET_CORE_DIR}/vendor/zstd")
include("${ZSTD_DIR}/verify.cmake")
# Size (M2-1c-ii): decompress stays (the builder checks Zstd frame headers); the Zstd sources
# alone are built -Oz and only the lazy/lazy2/btlazy2 block compressors used at level 9 are
# kept. Byte identity with the native -O3 Zstd is enforced by the web-native-v7-parity test.
file(GLOB ZSTD_SOURCES CONFIGURE_DEPENDS "${ZSTD_DIR}/lib/common/*.c" "${ZSTD_DIR}/lib/compress/*.c" "${ZSTD_DIR}/lib/decompress/*.c")
set_source_files_properties(${ZSTD_SOURCES} PROPERTIES
    COMPILE_OPTIONS "-Oz"
    COMPILE_DEFINITIONS "ZSTD_EXCLUDE_DFAST_BLOCK_COMPRESSOR;ZSTD_EXCLUDE_GREEDY_BLOCK_COMPRESSOR;ZSTD_EXCLUDE_BTOPT_BLOCK_COMPRESSOR;ZSTD_EXCLUDE_BTULTRA_BLOCK_COMPRESSOR;ZSTD_NO_TRACE;ZSTD_MULTITHREAD_DISABLED")

set(WEB_COOKER_SOURCES
    src/WebGeometryCookerAbi.cpp
    "${ASSET_CORE_DIR}/src/Hash.cpp"
    "${ASSET_CORE_DIR}/src/GeometryCookRecipe.cpp"
    "${ASSET_CORE_DIR}/src/OegPackCodec.cpp"
    "${ASSET_CORE_DIR}/src/geometry/CanonicalGeometry.cpp"
    "${ASSET_CORE_DIR}/src/geometry/GeometryCooker.cpp"
    "${ASSET_CORE_DIR}/src/geometry/MeshSdf.cpp"
    "${ASSET_CORE_DIR}/src/geometry/MeshSdfMask.cpp"
    "${ASSET_CORE_DIR}/src/product/DecodedGeometryProduct.cpp"
    # M2-1c-ii (ABI 13): in-memory OEGPACK 7 builder and the pinned Zstd encoder (level 9,
    # windowLog 19, checksum, same as native) so Web packs are byte-identical to native ones.
    "${ASSET_CORE_DIR}/src/package/OegPackBuilderV7.cpp"
    "${ASSET_CORE_DIR}/src/geometry/PositionQuantization.cpp"
    ${ZSTD_SOURCES}
    "${ASSET_CORE_DIR}/src/vegetation/Cardify.cpp"
    "${CLIPPER2_DIR}/src/clipper.engine.cpp"
    "${CLIPPER2_DIR}/src/clipper.offset.cpp"
    "${CLIPPER2_DIR}/src/clipper.rectclip.cpp"
    ${MESHOPTIMIZER_SOURCES})

add_executable(eengine-web-geometry-cooker ${WEB_COOKER_SOURCES})
target_include_directories(eengine-web-geometry-cooker PRIVATE
    include
    "${ASSET_CORE_DIR}/include"
    "${MESHOPTIMIZER_DIR}"
    "${CLIPPER2_DIR}/include"
    "${EARCUT_DIR}/include"
    "${ZSTD_DIR}/lib")
target_compile_definitions(eengine-web-geometry-cooker PRIVATE ZSTD_LEGACY_SUPPORT=0 ZSTD_DISABLE_ASM=1)
# The hash-pinned Clipper2 uses std::back_inserter without <iterator>; libc++ does not pull it in.
target_compile_options(eengine-web-geometry-cooker PRIVATE
    -Wall -Wextra -fno-fast-math -ffp-contract=off -fexceptions
    "$<$<COMPILE_LANGUAGE:CXX>:SHELL:-include iterator>")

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
        "-sEXPORTED_FUNCTIONS=['_malloc','_free','_eengine_web_geometry_cook_abi_version','_eengine_web_geometry_cook','_eengine_web_geometry_cook_plan','_eengine_web_geometry_cook_builder_begin','_eengine_web_geometry_cook_builder_append','_eengine_web_geometry_cook_builder_finish','_eengine_web_geometry_cook_builder_destroy','_eengine_web_geometry_cook_produce_page','_eengine_web_geometry_cook_page_status','_eengine_web_geometry_cook_release_page','_eengine_web_geometry_cook_destroy','_eengine_web_geometry_cook_section_size','_eengine_web_geometry_cook_copy_section','_eengine_web_geometry_cook_page_count','_eengine_web_geometry_cook_last_error_size','_eengine_web_geometry_cook_copy_last_error','_eengine_web_geometry_cook_set_sdf_coverage','_eengine_web_geometry_cook_build_sdf','_eengine_web_geometry_cook_sdf_begin','_eengine_web_geometry_cook_sdf_step','_eengine_web_geometry_cook_v5_pack','_eengine_web_geometry_cook_v5_pack_size','_eengine_web_geometry_cook_v5_pack_copy','_eengine_web_geometry_cook_v5_pack_destroy']")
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
