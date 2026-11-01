# Sponza Integrated Asset Source

- Model: KhronosGroup/glTF-Sample-Assets `Models/Sponza/glTF/Sponza.gltf`.
- Revision: `8f492390ddc7a2ae221a1369ef560589cf8c70fb`.
- Example reference: three.js `webgl_lightprobes_sponza.html` at
  `ea074ee9d4118fd31d3ab3ec6bfecf1d39e6ed98`; camera only, no runtime or GI code copied.
- Asset license: CryEngine Limited License Agreement, as recorded upstream;
  NOT the three.js MIT license. Original notices are downloaded alongside the
  source in `source/LICENSES/`. Review the applicable terms before redistribution.
- Per-file URLs, sizes and SHA256 are fixed in `../source-lock.json`.
- 262267 triangles, 103 primitives, 25 materials, 69 images, 3 MASK materials.
- Original 0.008 root scale, geometry/accessors/tangents, material factors,
  samplers, alpha cutoff and encoded source image bytes are preserved. The GLB
  conversion embeds external binary/images without decoding or mesh optimization.
- Generated embedded GLB: 52620848 bytes, SHA256
  `cfeb63690478031757a1629ae7602896f8f6bd35522380d084b1a47b2c4d28fe`.
- Current Native geometry cooker and fixed High / VT image cooker produce
  `cooked/`. This is not a passed exhaustive quality search. Original dimensions
  and all mips survive; signed/non-XY normal cases keep moment-XYZ semantics.
- The offline deployment uses schema4 AVIF/exact items, not pre-encoded final BC.
  Runtime Spark encoding produces BC7/BC5/BC4, with exact R8 for live MASK reads.
- The existing local libavif 1.3.0 release uses aom 3.12.1 (not E0 aom 3.12.0);
  fixed q80/s4 arguments are unchanged. `scene-info.json` records the actual
  binary hashes/versions. No bit-identity or quality-search claim is made.
- Runtime Spark kernels are the existing pinned
  `b9ea643a08cb9eef3a9ddc64564089bdd6fd0daf`, explicit local-evaluation scope.
  They are not copied into a public static build without authorized inputs.
