import { instanceShadowFlagsFromExtras } from "../core/InstanceShadowSemantics.js";
import { WEB_COOK_TRANSFER_BYTES } from "../assets/web-cook/protocol/CookSessionProtocol.js";
/**
 * glTF 加载入口：读取 GLB 或 glTF 资源，并转换为场景、材质、纹理和动画对象。
 */

import { StandardMaterial } from "../material/StandardMaterial.js";
import { TransparencyMode } from "../material/enums.js";
import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import {
  createSourceGeometry,
  type SourceGeometry,
  type SourceNumericArray
} from "../assets/SourceGeometry.js";
import { GltfLoader, type GltfDocument, type GltfFileMap, type GltfPrimitive } from "./gltf/GltfLoader.js";
import {
  readAccessor,
  createGltfGeometryBuildContext,
  primitiveToSourceGeometry
} from "./gltf/gltfGeometry.js";
import { parseGltfMaterial } from "./gltf/gltfMaterials.js";
import { buildGltfTextures } from "./gltf/gltfTextures.js";
import { WebCookRuntimeAsset } from "../assets/web-cook/WebCookRuntimeAsset.js";
import type {
  WebCookClientOptions,
  WebCookProgress,
  WebCookSceneCatalogSnapshot
} from "../assets/web-cook/WebCookClient.js";
import type { WebCookProductTaskTraceEventV1 } from "../assets/web-cook/ProductTaskTrace.js";
import { createDefaultWebCookWorker } from "../assets/web-cook/WebCookWorkerFactory.js";
import type { WebCookWorkerPort } from "../assets/web-cook/WebCookWorkerTransport.js";
import { WebCookBudgetLedger } from "../assets/web-cook/WebCookBudget.js";
import type {
  WebCookBudgets,
  WebCookBootstrapOptions,
  WebCookRuntimeProfile
} from "../assets/web-cook/protocol/CookSessionProtocol.js";
import type { GlbRangeSourceOptions } from "./gltf/streaming/GlbRangeSource.js";

/** Options for the public Product-first glTF facade. */
export interface LoadGltfOptions {
  readonly scene?: WebCookClientOptions["scene"];
  readonly maxMetadataBytes?: WebCookClientOptions["maxMetadataBytes"];
  readonly materialOverrides?: WebCookClientOptions["materialOverrides"];
  readonly expectedSourceIdentityHash?: WebCookClientOptions["expectedSourceIdentityHash"];
  readonly worker?: WebCookWorkerPort;
  readonly sessionId?: string;
  readonly sessionGeneration?: number;
  readonly runtimeProfile?: WebCookRuntimeProfile;
  readonly budgets?: Partial<WebCookBudgets>;
  readonly recipe?: Readonly<Record<string, unknown>>;
  readonly initialOutputPageCredits?: number;
  readonly maxBufferedPages?: number;
  readonly maxBufferedBytes?: number;
  readonly ledger?: WebCookBudgetLedger;
  readonly priority?: number;
  readonly initialSourcePriorities?: readonly {
    readonly assetKey: string;
    readonly score: number;
    readonly cameraHintRevision: number;
  }[];
  /** Bounds the first Product cut; omit to use the visibility-driven automatic selection. */
  readonly bootstrap?: WebCookBootstrapOptions;
  readonly source?: GlbRangeSourceOptions;
  readonly onSceneCatalogReady?: (catalog: WebCookSceneCatalogSnapshot) => void;
  /** Reports cook progress against the catalog total while the Product cooks. */
  readonly onProgress?: (progress: WebCookProgress) => void;
  /** Optional per-Product diagnostic trace. */
  readonly onProductTaskTrace?: (trace: WebCookProductTaskTraceEventV1) => void;
}

const DEFAULT_LOAD_GLTF_BUDGETS: WebCookBudgets = Object.freeze({
  maxConcurrentWorkers: 1,
  maxSourceBytes: 128 * 1024 * 1024,
  maxWasmBytes: 128 * 1024 * 1024,
  maxOutputBytes: 256 * 1024 * 1024,
  maxQueuedEvents: 1024
});
const DEFAULT_LOAD_GLTF_LEDGER = new WebCookBudgetLedger({
  maxActiveSessions: 4,
  maxOutputBytes: 512 * 1024 * 1024,
  maxSourceBytes: 512 * 1024 * 1024,
  maxWasmBytes: 512 * 1024 * 1024
});

/**
 * Public Product-first glTF facade.
 *
 * The facade owns only the Worker/Product provider. GPU admission and Scene
 * publication belong to Renderer.prepare(), independently of the loader lifetime.
 */
export function load_gltf(source: string | Blob, options: LoadGltfOptions = {}): WebCookRuntimeAsset {
  const budgets: WebCookBudgets = Object.freeze({
    ...DEFAULT_LOAD_GLTF_BUDGETS,
    ...(options.budgets ?? {})
  });
  const worker =
    options.worker ??
    createDefaultWebCookWorker({
      maxCanonicalInputBytes: budgets.maxSourceBytes,
      maxSourceWindowBytes: budgets.maxSourceBytes,
      maxDecodedProductBytes: budgets.maxOutputBytes,
      runtimeProfile: options.runtimeProfile,
      maxWorkers: budgets.maxConcurrentWorkers
    });
  const sessionId = options.sessionId ?? `load-gltf-${crypto.randomUUID()}`;
  const sessionGeneration = options.sessionGeneration ?? 1;
  const initialOutputPageCredits = options.initialOutputPageCredits ?? 64;
  return WebCookRuntimeAsset.open(source, {
    scene: options.scene,
    maxMetadataBytes: options.maxMetadataBytes,
    materialOverrides: options.materialOverrides,
    expectedSourceIdentityHash: options.expectedSourceIdentityHash,
    worker,
    sessionId,
    sessionGeneration,
    runtimeProfile: options.runtimeProfile,
    budgets,
    recipe: options.recipe,
    initialOutputPageCredits,
    maxBufferedPages: options.maxBufferedPages ?? initialOutputPageCredits,
    maxBufferedBytes: options.maxBufferedBytes ?? initialOutputPageCredits * WEB_COOK_TRANSFER_BYTES,
    ledger: options.ledger ?? DEFAULT_LOAD_GLTF_LEDGER,
    priority: options.priority,
    initialSourcePriorities: options.initialSourcePriorities,
    bootstrap: options.bootstrap,
    source: options.source,
    onSceneCatalogReady: options.onSceneCatalogReady,
    onProgress: options.onProgress,
    onProductTaskTrace: options.onProductTaskTrace
  });
}

export type { GltfFileMap };
