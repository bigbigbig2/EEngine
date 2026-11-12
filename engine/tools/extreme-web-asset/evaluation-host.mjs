import { mkdir, readFile, writeFile, rm, rmdir } from "node:fs/promises";
import { resolve, join, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { startStaticServer, defaultAllowPrefixes } from "../../../tools/gpu-oracle/server.mjs";
import { verifyTestBuild } from "../../../tools/test-build.mjs";
import { cookImageTexture } from "./evaluation-input.mjs";
import { contentHash, stableJson } from "./search.mjs";
import { ImageQualityMetrics, nativeSsimBatch, NativeSsimWindows } from "./metrics.mjs";
import { decodeMetricValues } from "./metric-transport.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const local = resolve(root, ".local/extreme-web-asset");

/** One process owns the offline GPU queue at a time. No stale-lock deletion:
 * after a crash its PID/owner record is an explicit operator recovery action. */
async function gpuLock(signal) {
  const path = join(local, "offline-gpu.lock");
  const deadline = Date.now() + 30 * 60_000;
  while (true) {
    signal?.throwIfAborted();
    try {
      await mkdir(path);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if (Date.now() > deadline)
      throw new Error(
        "Offline GPU lock wait expired; inspect the recorded owner, do not steal an active queue"
      );
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await writeFile(
    join(path, "owner.json"),
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })
  );
  return async () => {
    // This literal, verified child of local contains only this invocation's lock.
    const owner = JSON.parse(await readFile(join(path, "owner.json")));
    if (owner.pid !== process.pid || resolve(path) !== join(local, "offline-gpu.lock"))
      throw new Error("GPU lock ownership changed");
    await rm(join(path, "owner.json"));
    await rmdir(path);
  };
}

export async function createOfflineEvaluator({ signal, moduleInventory = null } = {}) {
  if (
    moduleInventory &&
    (!Array.isArray(moduleInventory) ||
      moduleInventory.length > 1024 ||
      moduleInventory.some(
        (item) =>
          typeof item.uri !== "string" ||
          !/^[a-f0-9]{64}$/.test(item.sha256) ||
          !Number.isSafeInteger(item.fetchedBytes) ||
          item.fetchedBytes < 0
      ))
  ) {
    throw new Error("Deployment module inventory requires bounded actual fetched bytes and hashes");
  }
  await mkdir(local, { recursive: true });
  const unlock = await gpuLock(signal);
  let server, browser;
  const failures = [];
  try {
    const build = await verifyTestBuild(root);
    const encoder = JSON.parse(await readFile(join(local, "native-build.json")));
    const encodingSource = contentHash(
      Buffer.concat(
        await Promise.all(
          [new URL("cook.mjs", import.meta.url), new URL("native-profiles.mjs", import.meta.url)].map(
            (path) => readFile(path)
          )
        )
      )
    );
    const ffmpeg =
      process.env.EENGINE_FFMPEG ??
      spawnSync("where.exe", ["ffmpeg.exe"], { encoding: "utf8", windowsHide: true })
        .stdout?.trim()
        .split(/\r?\n/)[0];
    if (!ffmpeg) throw new Error("Offline quality search requires native FFmpeg SSIM");
    const metricBinary = contentHash(await readFile(ffmpeg));
    const sourceFiles = [
      "evaluation-host.mjs",
      "gpu-evaluate.mjs",
      "metrics.mjs",
      "search.mjs",
      "evaluation-input.mjs",
      "metric-transport.mjs"
    ];
    const evaluatorSource = contentHash(
      Buffer.concat(await Promise.all(sourceFiles.map((name) => readFile(new URL(name, import.meta.url)))))
    );
    const metricsVersion = spawnSync(ffmpeg, ["-version"], { encoding: "utf8", windowsHide: true });
    if (metricsVersion.status !== 0) throw new Error("Native metric version inspection failed");
    const require = createRequire(join(root, "validation/package.json"));
    server = await startStaticServer({
      root,
      harnessRoot: join(root, "tools/gpu-oracle"),
      allowPrefixes: [
        ...defaultAllowPrefixes,
        ".local/extreme-web-asset/",
        "engine/tools/image-payload-index.mjs",
        "engine/tools/extreme-web-asset/"
      ],
      vendorRoots: [join(root, "engine/node_modules")]
    });
    browser = await launchChrome({
      chromium: require("playwright-core").chromium,
      executablePath:
        process.env.EENGINE_CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
      headless: true,
      extraArgs: ["--enable-features=Vulkan,UseSkiaRenderer", "--enable-unsafe-webgpu"]
    });
    const page = browser.page;
    page.on("pageerror", (error) => failures.push(String(error)));
    await page.goto(server.origin + "/__gpu-oracle/page/json-safe.mjs");
    const device = await page.evaluate(async () => {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter?.features.has("texture-compression-bc"))
        throw new Error("Offline encoder needs BC WebGPU");
      globalThis.evaluationDevice = await adapter.requestDevice({
        requiredFeatures: ["texture-compression-bc"]
      });
      const info = adapter.info;
      return {
        browser: navigator.userAgent,
        adapter: {
          vendor: info.vendor,
          architecture: info.architecture,
          device: info.device,
          description: info.description
        },
        features: [...evaluationDevice.features].sort(),
        limits: {
          maxBufferSize: evaluationDevice.limits.maxBufferSize,
          maxStorageBufferBindingSize: evaluationDevice.limits.maxStorageBufferBindingSize
        },
        precision: "f32"
      };
    });
    const source = JSON.parse(await readFile(join(local, "sources.json")));
    const environment = {
      encoder: encoder.binaries["avifenc.exe"].sha256,
      argv: encodingSource,
      target: contentHash(
        stableJson({ profile: "schema6-logical-channels-constant-mips-material-probes-v1", build })
      ),
      metrics: contentHash(stableJson({ metricBinary, version: metricsVersion.stdout, evaluatorSource })),
      device: contentHash(stableJson(device))
    };
    environment.evaluator = contentHash(
      stableJson({ ...environment, spark: source.sources.spark.trackedTreeSha256, evaluatorSource })
    );
    await page.evaluate(async (identity) => {
      const { createGpuImageEvaluator } = await import("/engine/tools/extreme-web-asset/gpu-evaluate.mjs");
      document.body.textContent =
        "Powered by spark.js - offline local evaluation; https://ludicon.com/sparkjs/eula.html";
      globalThis.imageEvaluator = await createGpuImageEvaluator(evaluationDevice, identity);
    }, environment.evaluator);
    let receiver;
    // Offline disk references only; cells change assembly domains, so each
    // canonical recipe (including cell size and coverage) has a distinct key.
    const references = new Map();
    const referenceCosts = new Map();
    await page.exposeBinding("receiveImageMetricChunk", async (_source, chunks) => {
      if (!receiver) throw new Error("GPU metric chunk has no active job");
      if (
        !Array.isArray(chunks) ||
        chunks.length < 1 ||
        chunks.length > 16 ||
        chunks.reduce((bytes, chunk) => bytes + (chunk.valuesBase64?.length ?? Infinity), 0) >
          16 * 1024 * 1024
      ) {
        throw new Error("GPU metric transport batch exceeds capacity");
      }
      for (const chunk of chunks) await receiver(chunk);
    });
    const close = async () => {
      try {
        await page.evaluate(async () => {
          await evaluationDevice.queue.onSubmittedWorkDone();
          imageEvaluator.close();
          evaluationDevice.destroy();
        });
      } finally {
        try {
          await browser.close();
        } finally {
          try {
            await server.close();
          } finally {
            await unlock();
          }
        }
      }
    };
    return {
      moduleInventory,
      moduleBytes: moduleInventory ? moduleInventory.reduce((sum, item) => sum + item.fetchedBytes, 0) : null,
      async identity() {
        return environment;
      },
      async delivery({ product, directory, candidateBlocks = null, minimumMip = 0, maximumMip = null }) {
        const job = resolve(directory);
        const path = relative(local, job);
        if (!path || path.startsWith("..") || isAbsolute(path))
          throw new Error("Delivery job escapes evaluation root");
        return page.evaluate(
          async ({ base, bytes, candidateBlocks, minimumMip, maximumMip, identity }) => {
            const { createGpuImageEvaluator } =
              await import("/engine/tools/extreme-web-asset/gpu-evaluate.mjs");
            const fresh = await createGpuImageEvaluator(evaluationDevice, identity);
            try {
              return candidateBlocks
                ? await fresh.deliveryBlocks(new URL(candidateBlocks, base).href, minimumMip)
                : await fresh.delivery(base, bytes.hash, bytes.length, maximumMip ?? Infinity);
            } finally {
              fresh.close();
            }
          },
          {
            base: new URL(
              `/.local/extreme-web-asset/${path.replaceAll("\\", "/")}/directory.json`,
              server.origin
            ).href,
            bytes: { hash: contentHash(product.bytes), length: product.bytes.length },
            candidateBlocks,
            minimumMip,
            maximumMip,
            identity: environment.evaluator
          }
        );
      },
      async deliveryHybrid({ product, directory, candidateBlocks, tailMip }) {
        const path = relative(local, resolve(directory));
        if (!path || path.startsWith("..") || isAbsolute(path))
          throw new Error("Hybrid job escapes evaluation root");
        return page.evaluate(
          async ({ base, hash, length, candidateBlocks, tailMip, identity }) => {
            const { createGpuImageEvaluator } =
              await import("/engine/tools/extreme-web-asset/gpu-evaluate.mjs");
            const fresh = await createGpuImageEvaluator(evaluationDevice, identity);
            const started = performance.now();
            try {
              const tail = await fresh.deliveryBlocks(new URL(candidateBlocks, base).href, tailMip);
              const refinement = await fresh.delivery(base, hash, length, tailMip);
              return {
                wallMs: performance.now() - started,
                firstResidentMipMs: tail.firstResidentMipMs,
                tail,
                refinement,
                uploadBytes: tail.uploadBytes + refinement.uploadBytes,
                finalVram: tail.finalVram + refinement.finalVram,
                scope:
                  "Fresh owners, BC-ready independent tail pages first, then all unchanged AVIF refinement; no packed-tail runtime adoption or network latency simulation"
              };
            } finally {
              fresh.close();
            }
          },
          {
            base: new URL(
              `/.local/extreme-web-asset/${path.replaceAll("\\", "/")}/directory.json`,
              server.origin
            ).href,
            hash: contentHash(product.bytes),
            length: product.bytes.length,
            candidateBlocks,
            tailMip,
            identity: environment.evaluator
          }
        );
      },
      releaseJob(directory) {
        if (receiver) throw new Error("Cannot retire reference domains during GPU evaluation");
        const job = resolve(directory);
        for (const [identity, domains] of references) {
          const owned = [...domains.values()].some((path) => {
            const child = relative(job, path);
            return (
              child &&
              !isAbsolute(child) &&
              child !== ".." &&
              !child.startsWith("../") &&
              !child.startsWith("..\\")
            );
          });
          if (owned) {
            references.delete(identity);
            referenceCosts.delete(identity);
          }
        }
      },
      async evaluate({
        product,
        directory,
        canonical,
        signal,
        candidateBlocks = null,
        hybridTailMip = null
      }) {
        signal?.throwIfAborted();
        const job = resolve(directory);
        const child = relative(local, job);
        if (!child || child.startsWith("..") || isAbsolute(child))
          throw new Error("GPU search products must stay in the explicit local evaluation root");
        const { inputs, exactCoverage, ...recipe } = canonical;
        const referenceIdentity = contentHash(
          stableJson({
            recipe: JSON.parse(JSON.stringify(recipe)),
            inputs: inputs.map((input) => ({
              width: input.width,
              height: input.height,
              hash: contentHash(input.rgba)
            })),
            coverage:
              exactCoverage?.map((input) => ({
                width: input.width,
                height: input.height,
                hash: contentHash(input.rgba)
              })) ?? []
          })
        );
        let referenceDomains = references.get(referenceIdentity);
        const key = ({ plane, mip, x, y, width, height }) => `${plane}/${mip}/${x}/${y}/${width}/${height}`;
        const url = (path) =>
          server.origin + "/" + relative(root, path).replaceAll("\\", "/") + "/directory.json";
        const run = (path, bytes, canonical) =>
          page.evaluate(
            async ({ url, hash, length, canonical }) =>
              imageEvaluator.evaluate(
                url,
                hash,
                length,
                (chunk) => receiveImageMetricChunk(chunk),
                canonical
              ),
            { url: url(path), hash: contentHash(bytes), length: bytes.length, canonical }
          );
        if (!referenceDomains) {
          const referenceRoot = join(job, "canonical");
          const reference = await cookImageTexture(canonical, referenceRoot);
          referenceDomains = new Map();
          receiver = async (chunk) => {
            signal?.throwIfAborted();
            const name = key(chunk);
            if (referenceDomains.has(name)) throw new Error("Canonical evaluation duplicated a domain");
            const path = join(referenceRoot, `samples-${referenceDomains.size}.bin`);
            await writeFile(path, Buffer.from(decodeMetricValues(chunk).buffer));
            referenceDomains.set(name, path);
          };
          try {
            referenceCosts.set(referenceIdentity, (await run(referenceRoot, reference.bytes, true)).cost);
          } finally {
            receiver = undefined;
          }
          if (failures.length) throw new Error("Canonical GPU evaluation failed: " + failures.join("\n"));
          if (references.size >= 3) {
            const retired = references.keys().next().value;
            references.delete(retired);
            referenceCosts.delete(retired);
          }
          references.set(referenceIdentity, referenceDomains);
        }
        const expected = new Map(referenceDomains);
        let evaluatedInputHash = contentHash(product.bytes);
        let observed;
        const quality = new ImageQualityMetrics(
          product.directory.logicalSemantic ?? product.directory.planes[0].semantic
        );
        const mipMetrics = new Map();
        const metricForMip = (mip) => {
          let metric = mipMetrics.get(mip);
          if (!metric) {
            const quality = new ImageQualityMetrics(
              product.directory.logicalSemantic ?? product.directory.planes[0].semantic
            );
            metric = {
              quality,
              exact: true,
              ssim: new NativeSsimWindows(
                (frames, width, height) => nativeSsimBatch(ffmpeg, frames, width, height),
                (score, pixels) => quality.addPerceptual(score, pixels)
              )
            };
            mipMetrics.set(mip, metric);
          }
          return metric;
        };
        const ssim = new NativeSsimWindows(
          (frames, width, height) => nativeSsimBatch(ffmpeg, frames, width, height),
          (score, pixels) => quality.addPerceptual(score, pixels)
        );
        let exact = true;
        receiver = async (chunk) => {
          signal?.throwIfAborted();
          const name = key(chunk),
            path = expected.get(name);
          if (!path) throw new Error("Candidate GPU output changed the canonical domain");
          const bytes = await readFile(path);
          const reference = new Float32Array(
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
          );
          const values = decodeMetricValues(chunk);
          const mipMetric = metricForMip(chunk.mip);
          if (chunk.semantic === "exact-r") {
            for (let at = 0; at < values.length; at += 28) {
              if (Math.round(reference[at] * 255) !== Math.round(values[at] * 255)) {
                exact = false;
                mipMetric.exact = false;
              }
            }
          } else {
            quality.add(reference, values, chunk);
            mipMetric.quality.add(reference, values, chunk);
            if (chunk.semantic.startsWith("color-")) {
              ssim.add(reference, values, chunk.width, chunk.height);
              mipMetric.ssim.add(reference, values, chunk.width, chunk.height);
            }
          }
          expected.delete(name);
        };
        try {
          if (candidateBlocks) {
            const candidatePath = relative(job, resolve(job, candidateBlocks));
            if (!candidatePath || candidatePath.startsWith("..") || isAbsolute(candidatePath))
              throw new Error("Candidate blocks must remain in the evaluation job");
            const candidateBytes = await readFile(resolve(job, candidateBlocks));
            evaluatedInputHash = contentHash(candidateBytes);
            observed = await page.evaluate(
              async ({ url, hash, length, hybridTailMip }) =>
                imageEvaluator.evaluateBlocks(
                  url,
                  hash,
                  length,
                  (chunk) => receiveImageMetricChunk(chunk),
                  hybridTailMip ?? 0
                ),
              {
                url: new URL(candidateBlocks, url(job)).href,
                hash: evaluatedInputHash,
                length: candidateBytes.length,
                hybridTailMip
              }
            );
            if (hybridTailMip !== null) {
              const refinement = await page.evaluate(
                async ({ url, hash, length, maximumMip }) =>
                  imageEvaluator.evaluate(
                    url,
                    hash,
                    length,
                    (chunk) => receiveImageMetricChunk(chunk),
                    false,
                    maximumMip
                  ),
                {
                  url: url(job),
                  hash: contentHash(product.bytes),
                  length: product.bytes.length,
                  maximumMip: hybridTailMip
                }
              );
              observed.cost = {
                tail: observed.cost,
                refinement: refinement.cost,
                scope:
                  "BC-ready mip tail plus unchanged AVIF full-resolution refinement; metrics cover their disjoint union"
              };
            }
          } else {
            observed = await run(job, product.bytes, false);
          }
        } finally {
          receiver = undefined;
        }
        if (expected.size || failures.length)
          throw new Error("Incomplete GPU evaluation or browser errors: " + failures.join("\n"));
        ssim.flush();
        const perMip = {};
        for (const [mip, metric] of mipMetrics) {
          metric.ssim.flush();
          perMip[mip] = {
            representation: "gpu-final",
            identity: environment.evaluator,
            inputHash: evaluatedInputHash,
            hardSemantics: metric.exact,
            metrics: metric.quality.vector()
          };
        }
        return {
          representation: "gpu-final",
          identity: environment.evaluator,
          inputHash: evaluatedInputHash,
          hardSemantics: exact,
          metrics: quality.vector(),
          perMip,
          cost: { canonicalCold: referenceCosts.get(referenceIdentity), candidate: observed.cost }
        };
      },
      close
    };
  } catch (error) {
    try {
      await browser?.close();
    } finally {
      try {
        await server?.close();
      } finally {
        await unlock();
      }
    }
    throw error;
  }
}
