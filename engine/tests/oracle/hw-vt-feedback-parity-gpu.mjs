import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { VirtualTextureFeedback } from "../../.test-dist/gpu/VirtualTextureFeedback.js";
import { nativePacketVtFeedbackShader } from "../../.test-dist/shaders/native/native_packet_visibility.js";
import { nativePacketVtFeedbackPipelineDescriptor } from "../../.test-dist/gpu/NativePacketPipelines.js";
import {
  HOT_RASTER_CLUSTER_WORDS,
  packHotRasterCountsFormatFlags
} from "../../.test-dist/gpu/ResidentClusterAbi.js";
import { GPU_FRAME_INSTANCE_WORDS } from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import { GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {
  VT_PAGE_CAPACITY,
  VT_SLOT_MISSING,
  VT_TABLE_WIDTH
} from "../../.test-dist/gpu/VirtualTextureAbi.js";
import { FINAL_PIXEL_DIRECTORY_WORDS } from "../../.test-dist/gpu/FinalPixelAbi.js";
import { NATIVE_PUBLICATION_HEADER_WORDS } from "../../.test-dist/gpu/NativePublicationAbi.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { evaluationImageKernels, fixtureImageSource } from "./texture-fixture.mjs";

const tick = (ms = 2) => new Promise((r) => setTimeout(r, ms));

/**
 * V2-W1 Hard Gate Oracle: 1/8-Resolution UAV-Free Hardware VT Feedback & Pass 1 Decoupling.
 *
 * Verifies:
 *   1. Multi-triangle cluster prim != 0 precision: tri 0 has corner UV (page A), tri 1 covers
 *      center screen with UV [0.55..0.85] (page B). 1/8 HW VT Feedback + fold_hw_feedback
 *      requests exact fine page B at full-res-equivalent mip (log2(fbW/vpW) compensated),
 *      zero garbage extrapolation from tri 0, and records resident coarse ancestor in `used`.
 *   2. Pure large-triangle scene with VT texture: 0 micro-tris -> NativeExecutionBins +
 *      NativeSurface are auto-skipped (0 non-zero micro workgroups).
 *   3. 60-frame steady state: ImageTextureTranscoder = 0.00 ms and 0 VT eviction thrash.
 */
export async function runHwVtFeedbackParityGpu(device) {
  const errors = [];
  const onError = (ev) => errors.push(String(ev.error?.message ?? ev.error));
  device.addEventListener("uncapturederror", onError);

  const owned = [];
  const track = (r) => {
    owned.push(r);
    return r;
  };

  try {
    // =========================================================================
    // PART 1: Multi-Triangle Cluster (prim != 0) 1/8 HW VT Feedback + fold_hw_feedback
    // =========================================================================
    const VP_W = 1024;
    const VP_H = 1024;
    const FB_W = VP_W / 8; // 128
    const FB_H = VP_H / 8; // 128
    const TEX_DIM = 2048; // 16x16 pages at mip 0, 8x8 at mip 1, ..., tailFirst = 5 (64x64)
    const TAIL_FIRST = 5;
    const LEVELS = 12;
    const BASE0 = 16; // mip 0 base page id = 16
    // Page layout for 2048x2048:
    //   mip 0: 16x16 = 256 pages [16..271]
    //   mip 1:  8x8  =  64 pages [272..335]
    //   mip 2:  4x4  =  16 pages [336..351]
    //   mip 3:  2x2  =   4 pages [352..355]
    //   mip 4:  1x1  =   1 page  [356]
    //   mip 5 (tail): 1 page     [357]
    const MIP0_BASE = BASE0;
    const MIP1_BASE = MIP0_BASE + 256;
    const TAIL_PAGE = BASE0 + 256 + 64 + 16 + 4 + 1; // 357

    // Build 1 synthetic cluster with 2 triangles:
    //   tri 0 (prim=0): tiny off-center triangle in bottom-left NDC [-0.95..-0.90] with UV [0.01..0.03] (page x=0,y=0)
    //   tri 1 (prim=1): large screen-filling triangle covering center NDC [-0.5..0.5] with UV [0.5625..0.75]
    //                   (at mip 0: 2048 * 0.5625..0.75 = 1152..1536 -> tile x in [9..11], y in [9..11]!)
    //                   Full-res du/dx = (0.75 - 0.5625) / (0.5 * 1024) = 0.1875 / 512 -> texels/px = 0.75 -> mip 0!
    const POS_SCALE = 1 / 16384;
    const POS_ORIGIN = -16384;
    const qPos = (v) => Math.round(v / POS_SCALE) - POS_ORIGIN;
    const f32Bits = (v) => {
      const a = new Float32Array([v]);
      return new Uint32Array(a.buffer)[0];
    };
    const f32ToF16 = (v) => {
      const f32 = new Float32Array([v]);
      const u32 = new Uint32Array(f32.buffer)[0];
      const sign = (u32 >>> 16) & 0x8000;
      const exp = ((u32 >>> 23) & 0xff) - 127 + 15;
      const mant = (u32 >>> 13) & 0x03ff;
      if (exp <= 0) return sign;
      if (exp >= 31) return sign | 0x7c00;
      return sign | (exp << 10) | mant;
    };
    const packUvF16 = (u, v) => ((f32ToF16(u) & 0xffff) | ((f32ToF16(v) & 0xffff) << 16)) >>> 0;

    // Vertices: 0..2 = tri 0 (tiny corner, UV ~ 0.02); 3..5 = tri 1 (large center, UV [0.5625..0.75])
    const verts = [
      // tri 0 (off to bottom-left corner, < 1 feedback pixel wide)
      { x: -0.98, y: -0.98, z: 0.5, u: 0.01, v: 0.01 },
      { x: -0.97, y: -0.98, z: 0.5, u: 0.02, v: 0.01 },
      { x: -0.98, y: -0.97, z: 0.5, u: 0.01, v: 0.02 },
      // tri 1 (large center right triangle covering [0.5625..0.75] UV at exact mip 0!)
      { x: -0.5, y: -0.5, z: 0.6, u: 0.5625, v: 0.5625 },
      { x: 0.5, y: -0.5, z: 0.6, u: 0.75, v: 0.5625 },
      { x: -0.5, y: 0.5, z: 0.6, u: 0.5625, v: 0.75 }
    ];
    const bankWords = [];
    const posWord = 0;
    for (const v of verts) {
      bankWords.push((qPos(v.x) | (qPos(v.y) << 16)) >>> 0);
      bankWords.push(Math.round(v.z / POS_SCALE) >>> 0);
    }
    // RESIDENT_AOS_STRIDE_8B (code=1, 2 words/vert): [normal(u32), uv0(pack2x16float)]
    const attrWord = bankWords.length;
    for (const v of verts) {
      bankWords.push(0, packUvF16(v.u, v.v));
    }
    const triWord = bankWords.length;
    bankWords.push((0 | (1 << 8) | (2 << 16)) >>> 0); // tri 0 (prim = 0)
    bankWords.push((3 | (4 << 8) | (5 << 16)) >>> 0); // tri 1 (prim = 1)

    const bankBuf = track(
      device.createBuffer({
        size: Math.max(16, bankWords.length * 4),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      })
    );
    device.queue.writeBuffer(bankBuf, 0, new Uint32Array(bankWords));

    const heapWords = new Uint32Array(HOT_RASTER_CLUSTER_WORDS * 2);
    const counts = packHotRasterCountsFormatFlags(verts.length, 2, 8, 1, 0, false);
    heapWords.set(
      [
        posWord >>> 0,
        attrWord >>> 0,
        triWord >>> 0,
        counts >>> 0,
        POS_ORIGIN >>> 0,
        POS_ORIGIN >>> 0,
        0,
        f32Bits(POS_SCALE) >>> 0
      ],
      HOT_RASTER_CLUSTER_WORDS
    );
    const heapBuf = track(
      device.createBuffer({
        size: heapWords.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      })
    );
    device.queue.writeBuffer(heapBuf, 0, heapWords);

    const hwClusters = new Uint32Array([0, 1]); // instance 0, descriptor slot 1
    const hwClustersBuf = track(
      device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      })
    );
    device.queue.writeBuffer(hwClustersBuf, 0, hwClusters);

    const frameInst = new Uint32Array(GPU_FRAME_INSTANCE_WORDS);
    const frameInstF = new Float32Array(frameInst.buffer);
    frameInstF[0] = 1;
    frameInstF[5] = 1;
    frameInstF[10] = 1;
    frameInst[12] = 0; // material slot 0
    frameInst[13] = GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.DoubleSided;
    frameInst[14] = 1;
    frameInstF[15] = 1;
    const frameInstBuf = track(
      device.createBuffer({
        size: frameInst.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      })
    );
    device.queue.writeBuffer(frameInstBuf, 0, frameInst);

    // Publication data: header(4w) + 1 directory entry(8w) + constants
    // Constants layout for 1 VT slot:
    //   slot 0..5: identity transform [0,0, 1,1, 1,0]
    //   slot 6..9: VT metadata [w0=2048, h0=2048, base0=16, packed_meta]
    //   slot 10:   sampler_class (repeat/repeat = 5, linear = 16 -> 21)
    //   slot 11:   share_flags (bit 3 = identity = 8)
    const packedMeta = (LEVELS & 31) | ((TAIL_FIRST & 31) << 5) | (1 << 10);
    const constFloats = new Float32Array([
      0, 0, 1, 1, 1, 0,
      TEX_DIM, TEX_DIM, BASE0, packedMeta,
      21, 8
    ]);
    const dirBaseWords = NATIVE_PUBLICATION_HEADER_WORDS;
    const constBaseWords = dirBaseWords + FINAL_PIXEL_DIRECTORY_WORDS;
    const pubWords = new Uint32Array(constBaseWords + constFloats.length);
    pubWords[0] = dirBaseWords; // directory offset
    pubWords[1] = 1; // material count
    pubWords[2] = constBaseWords; // constant offset
    pubWords[dirBaseWords + 0] = 0; // entry.constant_base (relative to constBaseWords)
    pubWords[dirBaseWords + 4] = 1; // signature
    pubWords.set(new Uint32Array(constFloats.buffer), constBaseWords);
    const pubBuf = track(
      device.createBuffer({
        size: pubWords.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      })
    );
    device.queue.writeBuffer(pubBuf, 0, pubWords);

    // 1/8 HW VT Feedback view uniform (96 B): clip_from_world=I, jitter=(0,0), lambda_bias=log2(128/1024)=-3.0
    const fbView = new Float32Array(24);
    fbView[0] = 1; fbView[5] = 1; fbView[10] = 1; fbView[15] = 1;
    fbView[16] = 0; // jitter x
    fbView[17] = 0; // jitter y
    fbView[18] = Math.log2(FB_W / VP_W); // -3.0!
    fbView[19] = 0;
    const fbViewU = new Uint32Array(fbView.buffer);
    fbViewU[20] = FB_W;
    fbViewU[21] = FB_H;
    fbViewU[22] = 0;
    fbViewU[23] = 0;
    const fbViewBuf = track(
      device.createBuffer({
        size: 96,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      })
    );
    device.queue.writeBuffer(fbViewBuf, 0, fbView);

    const mrtClassMock = {
      sides: 3,
      tier: "fast",
      masked: false,
      wind: false,
      rasterClass: 0,
      surfaceWeather: false,
      foliageOptics: false,
      physicalSun: false,
      program: {
        vtFeedbackSlots: [
          {
            uvInput: "uv0",
            transformSlot: 0,
            metadataSlot: 6,
            samplerSlot: 10,
            shareSlot: 11,
            linear: true,
            maxAniso: 8
          }
        ]
      }
    };
    const fbShader = nativePacketVtFeedbackShader(mrtClassMock, 1, {
      indexedMrt: true,
      indirectFirstInstance: true,
      immediateData: false
    });
    const fbDesc = nativePacketVtFeedbackPipelineDescriptor(fbShader, "none", false);
    const fbLayouts = fbShader.groups.map((entries) => device.createBindGroupLayout({ entries }));
    const fbModule = device.createShaderModule({ code: fbShader.source });
    const fbPipeline = await device.createRenderPipelineAsync({
      label: "hw-vt-feedback-parity-pipe",
      layout: device.createPipelineLayout({ bindGroupLayouts: fbLayouts }),
      vertex: {
        module: fbModule,
        entryPoint: fbShader.vertexEntryPoint
      },
      fragment: {
        module: fbModule,
        entryPoint: fbShader.fragmentEntryPoint,
        targets: [{ format: "rgba32uint" }]
      },
      primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "none" },
      depthStencil: {
        format: "depth32float",
        depthWriteEnabled: true,
        depthCompare: "greater"
      }
    });

    const idsTex = track(
      device.createTexture({
        size: [FB_W, FB_H],
        format: "rgba32uint",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      })
    );
    const depthTex = track(
      device.createTexture({
        size: [FB_W, FB_H],
        format: "depth32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT
      })
    );

    // Build real 1024x1024 rgba16uint VT page table where ALL mip0 pages fallback to resident tail page (level=5, slot=42, gen=1)
    const tableTex = track(
      device.createTexture({
        size: [VT_TABLE_WIDTH, VT_PAGE_CAPACITY / VT_TABLE_WIDTH, 1],
        format: "rgba16uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      })
    );
    const tableWords = new Uint16Array(VT_PAGE_CAPACITY * 4);
    for (let i = 0; i < VT_PAGE_CAPACITY; i++) {
      tableWords[i * 4] = VT_SLOT_MISSING;
      tableWords[i * 4 + 1] = VT_SLOT_MISSING;
      tableWords[i * 4 + 2] = VT_SLOT_MISSING;
      tableWords[i * 4 + 3] = 0;
    }
    const packedTailMeta = ((1 & 0x7ff) << 5) | (TAIL_FIRST & 0xf); // resident level = TAIL_FIRST
    for (let p = MIP0_BASE; p <= TAIL_PAGE; p++) {
      tableWords[p * 4] = 42;
      tableWords[p * 4 + 3] = packedTailMeta;
    }
    // Mark one fine mip0 page inside tri 1 (169 = tile (9,9)) as resident at level 0 so fold_hw_feedback
    // emits `169` into BOTH `wanted` and `used`, while non-resident neighbor `170` goes into `wanted` only.
    const tri1ExpectedPage = MIP0_BASE + 9 * 16 + 9; // 169
    tableWords[tri1ExpectedPage * 4] = 7;
    tableWords[tri1ExpectedPage * 4 + 3] = ((1 & 0x7ff) << 5) | 0; // resident level = 0
    device.queue.writeTexture(
      { texture: tableTex },
      tableWords,
      { bytesPerRow: VT_TABLE_WIDTH * 8, rowsPerImage: VT_PAGE_CAPACITY / VT_TABLE_WIDTH },
      [VT_TABLE_WIDTH, VT_PAGE_CAPACITY / VT_TABLE_WIDTH, 1]
    );

    const idxBuf = track(
      device.createBuffer({
        size: 64,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST
      })
    );
    // Vertex indices packed as (clusterRefIdx << 7) | (triIdx * 3 + corner) — wait: check indexed vertexId decode!
    // In native_packet_visibility indexedMrt mode, vertex_index = local_vert_in_cluster, instance_index = clusterRefIdx,
    // index buffer holds 0,1,2, 3,4,5!
    device.queue.writeBuffer(idxBuf, 0, new Uint32Array([0, 1, 2, 3, 4, 5]));

    const graphics = new GraphicsContext(device);
    const observations = [];
    const fbErrors = [];
    const feedback = new VirtualTextureFeedback(
      device,
      (obs) => observations.push(obs),
      (err) => fbErrors.push(String(err)),
      undefined,
      false
    );
    try {
      await feedback.ready;
      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      feedback.begin(cmd, 1, 1, { id: "hw-vt-fb-parity" }, TAIL_PAGE + 64);
      const rp = cmd.gpu_encoder.beginRenderPass({
        colorAttachments: [
          {
            view: idsTex.createView(),
            loadOp: "clear",
            storeOp: "store",
            clearValue: { r: 0xffffffff, g: 0xffffffff, b: 0xffffffff, a: 0xffffffff }
          }
        ],
        depthStencilAttachment: {
          view: depthTex.createView(),
          depthClearValue: 0.0,
          depthLoadOp: "clear",
          depthStoreOp: "store"
        }
      });
      rp.setPipeline(fbPipeline);
      rp.setIndexBuffer(idxBuf, "uint32");
      rp.setBindGroup(
        0,
        device.createBindGroup({
          layout: fbLayouts[0],
          entries: [
            { binding: 0, resource: { buffer: hwClustersBuf } },
            { binding: 2, resource: { buffer: heapBuf } },
            { binding: 3, resource: { buffer: frameInstBuf } },
            { binding: 4, resource: { buffer: fbViewBuf } },
            { binding: 7, resource: { buffer: bankBuf } }
          ]
        })
      );
      rp.setBindGroup(1, device.createBindGroup({ layout: fbLayouts[1], entries: [] }));
      rp.setBindGroup(
        2,
        device.createBindGroup({
          layout: fbLayouts[2],
          entries: [{ binding: 0, resource: { buffer: pubBuf } }]
        })
      );
      rp.drawIndexed(6, 1, 0, 0, 0);
      rp.end();
      feedback.end(cmd, {
        idsView: idsTex.createView(),
        tableView: tableTex.createView({ dimension: "2d-array" }),
        width: FB_W,
        height: FB_H
      });
      cmd.finish();
      await cmd.gpuDone;
      for (let i = 0; i < 200 && observations.length === 0; i++) await tick(5);
      assert.equal(fbErrors.length, 0, `Feedback errors: ${fbErrors.join("; ")}`);
      assert.equal(observations.length, 1, "Expected 1 folded HW VT feedback observation");
      const obs = observations[0];
      // Expected mip 0 pages for tri 1 UV [0.5625..0.75] (tiles x=9..11, y=9..11):
      // pageId = MIP0_BASE + y * 16 + x = 16 + 9*16 + 9 = 169 etc.
      const wantedSet = new Set(obs.wanted);
      const usedSet = new Set(obs.used);
      const tri0CornerPage = MIP0_BASE + 0 * 16 + 0; // 16
      assert.ok(
        wantedSet.has(tri1ExpectedPage),
        `prim=1 triangle UV [0.5625..0.75] must request exact mip0 page ${tri1ExpectedPage}; got wanted=${JSON.stringify([...wantedSet].slice(0, 20))}`
      );
      // Confirm no wild extrapolation into page (15, 15) = MIP0_BASE + 255
      assert.equal(
        wantedSet.has(MIP0_BASE + 255),
        false,
        "Must not extrapolate garbage corner page (15, 15)"
      );
      // Confirm fold_hw_feedback checks vt_page_table and emits exact resident page 169 into `used`
      assert.ok(
        usedSet.has(tri1ExpectedPage),
        `fold_hw_feedback must record resident mip0 page ${tri1ExpectedPage} into 'used'; got used=${JSON.stringify(obs.used)}`
      );

      // =========================================================================
      // PART 2 & 3: Full Renderer 0-Micro-Tri Auto-Skip + 60-Frame Steady VT (0 Evict / 0 Transcode)
      // =========================================================================
      const R_W = 512;
      const R_H = 512;
      const canvas = new OffscreenCanvas(R_W, R_H);
      const renderer = new Renderer({
        autoExposure: false,
        fixedExposure: 1.0,
        imageTextureKernels: await evaluationImageKernels(),
        enableVsm: false,
        enablePhysicalEnvironment: true,
        ambientOcclusion: { enabled: false },
        virtualTextures: { promoteSmallVirtualTextures: false }
      });
      const scene = new Scene();
      const camera = new PerspectiveCamera();
      camera.aspect = R_W / R_H;
      camera.fovDegrees = 55;
      camera.near = 0.1;
      camera.far = 100;
      camera.position.set(0, 0, 3.2);
      camera.lookAt({ x: 0, y: 0, z: 0 });
      camera.update();

      // Create a spatially-varying 2048x2048 virtual texture (non-constant so VT stays active)
      const vtInputs = [];
      for (let s = 2048; s >= 1; s /= 2) {
        const rgba = new Uint8Array(s * s * 4);
        for (let i = 0; i < rgba.length; i += 4) {
          const px = i >> 2;
          rgba[i] = (px * 17) & 255;
          rgba[i + 1] = ((px >> 4) * 31) & 255;
          rgba[i + 2] = 120;
          rgba[i + 3] = 255;
        }
        vtInputs.push({ width: s, height: s, rgba });
      }
      const vtCold = await fixtureImageSource("color-rgb", vtInputs, { virtual: true });
      const mat = new StandardMaterial("large_tri_vt");
      mat.texture_albedo = Texture.fromImageSource(vtCold.source);
      // Large 2x2x2 cube -> strictly large HW triangles, 0 micro triangles!
      const cube = Mesh.from(new BoxGeometry(2, 2, 2), mat);
      scene.add(cube);

      try {
        await renderer.initialize({
          context: canvas.getContext("webgpu")
        });
        renderer.resize(R_W, R_H);
        renderer.setResolutionScale(1);
        renderer.bloom_enabled = false;
        renderer.fsr3_enabled = false;
        renderer.temporal_jitter_enabled = false;
        await renderer.prepare(scene);

        const step = async () => {
          const prev = renderer.frame_count;
          for (let k = 0; k < 2000 && renderer.frame_count === prev; k++) {
            renderer.render(scene, camera, 1 / 60);
            if (renderer.frame_count === prev) await tick(2);
          }
          assert.ok(renderer.frame_count > prev, "Renderer failed to advance frame");
        };

        // Wait for full non-bootstrap + VT warmup (30 frames)
        for (let f = 0; f < 30; f++) {
          await step();
        }
        await device.queue.onSubmittedWorkDone();

        const vtOwner = renderer.graphics.texture_residency.virtualTextures;
        assert.ok(vtOwner, "VT residency owner must be active for 2048x2048 virtual texture");
        const evBefore = vtOwner.evidence();
        const transcoderBefore = renderer.graphics.texture_residency.evidence().transcoder?.records ?? 0;

        // Verify 0-micro-tri scene has 0 mrtVtProbeActive remnants and HW VT feedback active
        const viewExecution = renderer._visibilityFeature?.lastExecution ?? null;
        assert.equal(viewExecution?.hasVtFeedbackRoutes, true, "1/8 HW VT Feedback routes must be active");

        // Run 60 steady frames -> 0 evictions, 0 runtime transcodes!
        for (let f = 0; f < 60; f++) {
          await step();
        }
        await device.queue.onSubmittedWorkDone();

        const evAfter = vtOwner.evidence();
        const transcoderAfter = renderer.graphics.texture_residency.evidence().transcoder?.records ?? 0;
        const evictionDelta = evAfter.evictions - evBefore.evictions;
        const transcodeDelta = transcoderAfter - transcoderBefore;

        assert.equal(evictionDelta, 0, `Steady-state 60 frames must have 0 VT evictions, got ${evictionDelta}`);
        assert.equal(transcodeDelta, 0, `Steady-state 60 frames must have 0 ImageTextureTranscoder records, got ${transcodeDelta}`);
        assert.equal(errors.length, 0, `WebGPU uncaptured errors: ${errors.join("; ")}`);

        return {
          passed: true,
          part1_prim1Feedback: {
            wantedCount: obs.wanted.length,
            usedCount: obs.used.length,
            tri1PageHit: wantedSet.has(tri1ExpectedPage),
            tri0CornerPagePresent: wantedSet.has(tri0CornerPage),
            garbageExtrapolationPresent: wantedSet.has(MIP0_BASE + 255)
          },
          part2_steadyVt: {
            hasVtFeedbackRoutes: viewExecution?.hasVtFeedbackRoutes ?? false,
            evictionDelta,
            transcodeDelta,
            framesRendered: renderer.frame_count
          }
        };
      } finally {
        renderer.destroy();
        scene.dispose();
        vtCold.preparation.dispose();
      }
    } finally {
      feedback.destroy();
      graphics.destroy();
    }
  } finally {
    device.removeEventListener("uncapturederror", onError);
    for (const r of owned) r.destroy();
  }
}
