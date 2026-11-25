# EEngine Web Geometry Cooker

ABI 13 (2026-11-25, vegetation M2-1c-ii): additive `eengine_web_geometry_cook_v5_pack` cooks one canonical input as ABI V5 and returns a complete OEGPACK 7 file (no vegetation section, no mesh SDF), byte-identical to native `--pack-format 7 --canonical-input 1 --position-step-log2 k`; the pinned Zstd encoder (level 9, windowLog 19, checksum) is compiled in. The V4 section exports below are unchanged until M2-1d.

ABI 12 (2026-11-24, GI P2-1c): every finished handle keeps the exact leaf cut of each Product
asset, and the separate mesh SDF stage (`eengine_web_geometry_cook_set_sdf_coverage`,
`eengine_web_geometry_cook_build_sdf`, sections 14 / 15 / 16) builds the same SDF section as the
offline pack writer (MeshSdf.cpp, MeshSdfMask.cpp, Cardify.cpp with Clipper2 and earcut; pages
stay decoded as codec-0 blocks). GI P2-2 adds the incremental form of the same stage
(`eengine_web_geometry_cook_sdf_begin` / `eengine_web_geometry_cook_sdf_step`, byte-identical
output), so a Worker builds one asset per macrotask. Rebuilt artifacts: portable 585,596 B
(`.wasm` SHA-256 `a208f3c6…9ad4e9e0`), pthread 611,144 B (`fcd29eb2…0a97a4ae65`); `source.json` in
each profile directory is authoritative. See the [OEGPACK 7 format](../../../docs/specs/oegpack-7.md) for the SDF section contract.

Current artifacts (2026-10-31 identity convergence / compression E4): native, portable-single and pthread
producers use input ABI 8, `static-pbr-soa-f32-v8` and hierarchy
recipe `eengine-geometry-hierarchy-v4.1-conservative-spheres`. Sphere merge recomputes the
required radius about the stored f32 center and rounds outward; the independent
translated-hierarchy oracle tests strict double containment. E4 additionally changes
page layout to SoA4 and compact 44-byte meshlet headers, and invalidates content/recipe identity. Existing Products need recooking.
The canonical recipe now includes `instanceSemantics: cast-receive-explicit-v1`.
Native glTF node extras and public Scene/WASM producers preserve explicit
cast/receive off, with both enabled by default. Legacy scene manifests without
this policy are rejected and require recooking; zero flags are never inferred.
Runtime
Groups contain page-local local indices and authored vertices, without the
retired 64-byte/triangle continuity payload (bits 6/7). Obsolete artifacts and
Products require recooking; no compatibility decoder is provided. Cook-only
seam/domain/lineage/error mathematics remains, as do float32 positions and
normal/tangent/UV/color precision. Payload acceptance uses actual lean bytes.

`node tools/test-web-cooker-threads.mjs` (after fresh build:test) compares real
Chrome Worker portable-single and pthread 1/4-concurrency output, section/page
by section/page. The G2.2 four-domain 73,728-source-triangle fixture passed.
This does not establish the application Dedicated Worker startup/profile or
large-scene performance acceptance. Git preserves the old artifact records.

The pinned meshoptimizer revision remains unchanged. The 22 hash entries in
source.json and verify.cmake were corrected after byte-for-byte comparison
against that revision; no vendored algorithm source was changed.

Browser-first `portable-single` Web geometry producer. It accepts the canonical binary input from `WebGeometryCookerAbiV1`, runs the full meshlet/Group/simplification/refine/hierarchy/page pipeline in WASM, and exposes decoded Geometry Product sections. It has no filesystem, cgltf, LZ4, WebGPU, OEGPACK writer, or Native CLI dependency.

Build with an activated Emscripten SDK:

```powershell
# Run from the repository root, with UPSTREAM_GEOMETRY_SOURCE_DIR set to the
# pinned checkout documented in docs/porting/geometry.md.
node engine/tools/publish-web-geometry-cooker.mjs
```

`EENGINE_WEB_COOK_INITIAL_MEMORY_MB` and `EENGINE_WEB_COOK_MAXIMUM_MEMORY_MB` are build-time ceilings. A CookSession must impose a smaller per-session WASM/output budget through the ABI; the module ceiling is not admission credit.

The native oracle uses the same sources and ABI without emulating a file workflow:

```powershell
npm run test:web-geometry-cooker-core
```

That oracle proves producer ABI, Nyx algorithm execution, negative validation and determinism. It does not replace an actual Emscripten build or Dedicated Worker/browser evidence.

The checked-in browser artifact under `src/assets/web-cook/wasm/vendor/` was
built with Emscripten SDK 6.0.9 (release `f04ea239d533260dd1db760dd2d668d5f9a88d6b`)
using the command above and the pinned Nyx hashes enforced by CMake. The current
artifact carries the ADR-0017 two-phase ABI, the ADR-0018 Phase B incremental
canonical-window builder, and the Phase D optional spill-release hook
(`abi_version == 5`):

```text
eengine-web-geometry-cooker.mjs   SHA-256 1b806a11d0f93d25db85f1d37704b667a354bcd40c7e581665d6d3bd5acc9606
eengine-web-geometry-cooker.wasm  SHA-256 c873b687dd3a7ca0b4f821181ef844bb8833f7ac39977bb4a7338a6612580744
```

The cooker emits one Product asset per canonical material domain, so a
multi-mesh GLB keeps independently addressable primitives. Rebuild the artifact
and refresh both hashes whenever the C++ sources change.

The Phase D source and checked-in browser pair expose the optional
`eengine_web_geometry_cook_release_page` spill hook. It releases a successfully
spilled page's decoded buffer and serialized Groups while preserving descriptor
identity. An ABI-5 artifact without the optional symbol retains plan memory until
handle release; this optional lifetime hook is not an old-ABI compatibility
decoder. Earlier input ABI versions are rejected and require recooking.

### `isolated-pthreads` specialization (experimental)

The same sources build a pthread specialization used by the
`isolated-pthreads` runtime profile behind cross-origin isolation:

```powershell
emcmake cmake -S tools/eengine-web-geometry-cooker -B tools/web-geometry-cooker/build-wasm-threads -G Ninja -DCMAKE_BUILD_TYPE=Release -DEENGINE_WEB_COOK_THREADS=ON
cmake --build tools/web-geometry-cooker/build-wasm-threads
# copy to src/assets/web-cook/wasm/vendor/threads/
```

The per-domain cook loop is parallelized with the same bounded batching as the
native writer. The runtime profile is opt-in (`?profile=isolated-pthreads`) and
has G2.2 isolated browser artifact determinism evidence; application
Dedicated Worker initialization remains a separate acceptance responsibility.

This specialization ships its own pair of artifacts and must be rebuilt
whenever the C++ sources change, exactly like the single-threaded pair above.
The current artifact carries the same ADR-0017/ADR-0018 Phase B ABI
(`abi_version == 5`):

```text
threads/eengine-web-geometry-cooker.mjs   SHA-256 8b3cfe1a5cfaa03470902e4c628ed34e60fd5c5a3978f6636838d7a21c965ed1
threads/eengine-web-geometry-cooker.wasm  SHA-256 594e5373e1e0745e49549a858dcf43953a101f2ef672bc015f0d0c08e84317f9
```

2026-09-29: both artifacts rebuilt for historical hierarchy v3.1 (retired identity) and
static-pbr-page-local-f32-v4. VertexFormat byte 10 is now 1 (Float32x3);
meshlet-local U16 products must be recooked. Native ABI oracle includes exact
shared-position bits and terminal LOD error after a rejected simplification.

2026-09-29 historical experiment: v3.2 rejected sloppy for entire seam-bearing groups. It retained excessive fine geometry and is no longer current behavior.

Historical 2026-09-30 record before the Surface phase-one rebuild: experimental historical hierarchy v3.3 (retired identity) artifact pairs. The Nyx 0.25 sloppy extension carries source triangle-corner attributes separately from clustered positions, compacts coarse wedges and preserves fine vertices. Prior builds and targeted geometry tests passed, but same-close-camera barrel artifacts remain. This is not visual/performance acceptance or a meshoptimizer v1.3 port. The candidate is described in docs/design/virtual-geometry-attribute-simplification-2026.md and docs/porting/renderer.md. Always copy WASM with matching .mjs; recipe changes require recooking old products.

E4 uses compact SoA4 pages and 44-byte meshlet headers. Publish both native-built WASM profiles with `node engine/tools/publish-web-geometry-cooker.mjs`; paired artifacts and source/build SHA256 receipts are emitted together. Offline transport is independent Zstd/raw, not a second Web cooker path. Full scene recook and integration belong to E5.

The current ABI (WebABI14, paired with OEGPACK6 G5 Query5) carries Material Usage emission masks, effective geometry prefixes, independently authenticated Query pages and the per-Product exact leaf cut used for GI SDF (see top of this file). Older ABI artifacts must be regenerated. Current format versions: `docs/domains/virtual-assets.md`.
