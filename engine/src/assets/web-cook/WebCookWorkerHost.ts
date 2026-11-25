import { WebCookCoordinator, type WebRuntimeCooker } from "./WebCookCoordinator.js";
import {
  WEB_COOK_PAGE_BYTES,
  WEB_COOK_PROTOCOL_VERSION,
  type WebCookBudgets,
  type WebCookCommand,
  type WebCookEvent,
  type WebCookRuntimeProfile
} from "./protocol/CookSessionProtocol.js";
import type { GlbRangeSourceOptions } from "../../loaders/gltf/streaming/GlbRangeSource.js";

export interface WebCookWorkerHostPort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
}

export interface WebCookWorkerHostOptions {
  /** Drains worker-owned artifact cleanup before graceful disposal acknowledgement. */
  readonly disposeArtifacts?: () => Promise<Readonly<Record<string, number>>>;
  readonly port: WebCookWorkerHostPort;
  readonly cooker: WebRuntimeCooker;
  readonly source?: GlbRangeSourceOptions;
  /**
   * How long the Worker waits for `CommitCatalogPriorities` before it starts
   * cooking anyway, in milliseconds.
   *
   * The catalog is published to the main thread before any BIN/WASM work so the
   * first cut can be ranked against what the default view actually sees, but the
   * Worker can never prove the priority commands have arrived: a timer only
   * guesses, and waiting forever would stall a caller that sends none. A client
   * that commits immediately therefore starts cooking immediately; this window
   * is the bound on a client that never commits. Tests set it low to stay fast.
   */
  readonly catalogPriorityWindowMs?: number;
}

/**
 * Default bound on the catalog-priority handshake. It is a safety net rather
 * than a scheduling delay: the client commits as soon as the caller's catalog
 * hook returns, so this only elapses for a host whose client never commits.
 */
const DEFAULT_CATALOG_PRIORITY_WINDOW_MS = 250;

/** Dedicated Worker-side command host. It owns CPU/WASM cook state only. */
export class WebCookWorkerHost {
  readonly #options: WebCookWorkerHostOptions;
  readonly #listener = (event: MessageEvent<unknown>): void => {
    void this.receive(event.data);
  };
  #coordinator: WebCookCoordinator | undefined;
  #running = false;
  #closed = false;
  #sessionId = "";
  #generation = 0;
  #commandTail: Promise<void> = Promise.resolve();
  #cookTask: Promise<void> = Promise.resolve();
  /** Pending catalog-priority deadline; defined only while the window is open. */
  #catalogDeadline: ReturnType<typeof setTimeout> | undefined;

  constructor(options: WebCookWorkerHostOptions) {
    this.#options = options;
    options.port.addEventListener("message", this.#listener);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearCatalogDeadline();
    this.#options.port.removeEventListener("message", this.#listener);
    this.#coordinator?.dispose();
    this.#coordinator = undefined;
  }

  /** Serializes protocol commands so lifecycle and credit order is preserved. */
  receive(value: unknown): Promise<void> {
    // Credit accounting must stay responsive while a work command is awaiting
    // output credit, otherwise RequestPages/emitPage would deadlock behind its
    // own ReturnOutputCredits.
    const type = (value as { readonly type?: unknown } | null | undefined)?.type;
    if (type === "DisposeSession" && this.#coordinator) return this.#accept(value, this.#commandTail);
    if ((type === "GrantOutputCredits" || type === "ReturnOutputCredits") && this.#coordinator)
      return this.#accept(value);
    const operation = this.#commandTail.then(() => this.#accept(value));
    this.#commandTail = operation.catch(() => undefined);
    return operation;
  }

  async #accept(value: unknown, drainCommands?: Promise<void>): Promise<void> {
    if (this.#closed) return;
    let command: WebCookCommand | undefined;
    try {
      command = assertCommand(value);
      if (command.type === "CreateSession") {
        this.#create(command);
        return;
      }
      if (
        !this.#coordinator ||
        command.sessionId !== this.#sessionId ||
        command.sessionGeneration !== this.#generation
      )
        return;
      if (command.type === "OpenSource") {
        const url = command.source.url;
        if (typeof url !== "string" || url.length === 0)
          throw new Error("OpenSource requires a URL source descriptor");
        await this.#coordinator.open(url, command.source);
        if (this.#closed) return;
        // Flush catalog metadata before starting any BIN/WASM work, then wait
        // for the main thread to rank it and commit. The commit is what proves
        // the priorities crossed the Worker boundary; the deadline only covers
        // a client that never commits.
        this.#flushEvents();
        this.#awaitCatalogPriorities();
      } else if (command.type === "CommitCatalogPriorities") {
        this.#commitCatalogPriorities();
      } else if (command.type === "GrantOutputCredits") {
        this.#coordinator.grantOutputCredits(command.blockCount, command.bytes);
      } else if (command.type === "ReturnOutputCredits") {
        this.#coordinator.returnOutputCredits(command.blockCount, command.bytes);
      } else if (command.type === "CancelScope") {
        this.#coordinator.cancel(new Error(`Web Cook cancelled: ${command.scope}`));
      } else if (command.type === "DisposeSession") {
        this.close();
        await drainCommands;
        await this.#cookTask;
        const timings = (await this.#options.disposeArtifacts?.()) ?? {};
        this.#options.port.postMessage({
          protocolVersion: WEB_COOK_PROTOCOL_VERSION,
          sessionId: this.#sessionId,
          sessionGeneration: this.#generation,
          type: "Progress",
          stage: "session-disposed",
          units: 0,
          bytes: 0,
          timings
        });
        return;
      } else if (command.type === "RequestPages") {
        await this.#coordinator.requestPages(
          command.productId,
          command.revision,
          command.pageIds,
          command.priority
        );
      } else if (command.type === "SetSourcePriority") {
        this.#coordinator.setSourcePriority(command.assetKey, command.score, command.cameraHintRevision);
      }
      this.#flushEvents();
    } catch (error) {
      // Commands interrupted by explicit disposal are expected cancellation;
      // only failure of the disposal itself rejects its cleanup acknowledgement.
      if (this.#closed && command?.type !== "DisposeSession") return;
      const failure: WebCookEvent = {
        protocolVersion: WEB_COOK_PROTOCOL_VERSION,
        sessionId: this.#sessionId,
        sessionGeneration: this.#generation,
        type: "FatalSessionFailure",
        code: error instanceof Error ? error.message : String(error)
      };
      if (this.#closed) this.#options.port.postMessage(failure);
      else this.#emit(failure);
      this.#coordinator?.dispose();
      this.#coordinator = undefined;
    }
  }

  #create(command: Extract<WebCookCommand, { type: "CreateSession" }>): void {
    if (this.#coordinator || this.#running) throw new Error("Web Cook Worker already owns a session");
    this.#sessionId = command.sessionId;
    this.#generation = command.sessionGeneration;
    const bootstrap = command.bootstrap;
    this.#coordinator = new WebCookCoordinator(command.sessionId, command.sessionGeneration, {
      budgets: command.budgets,
      runtimeProfile: command.runtimeProfile,
      recipe: command.recipe,
      ...(bootstrap?.unitCount === undefined ? {} : { bootstrapUnitCount: bootstrap.unitCount }),
      ...(bootstrap?.maxSourceBytes === undefined
        ? {}
        : { bootstrapMaxSourceBytes: bootstrap.maxSourceBytes }),
      source: this.#options.source,
      cooker: this.#options.cooker,
      onEvent: () => this.#flushEvents()
    });
  }

  /**
   * Opens the catalog-priority window for the just-published catalog.
   *
   * Cooking starts on `CommitCatalogPriorities`, or when the window closes so
   * that a caller which sends no priorities is never held up.
   */
  #awaitCatalogPriorities(): void {
    this.#clearCatalogDeadline();
    const windowMs = this.#options.catalogPriorityWindowMs ?? DEFAULT_CATALOG_PRIORITY_WINDOW_MS;
    this.#catalogDeadline = setTimeout(
      () => {
        this.#catalogDeadline = undefined;
        this.#startCooking();
      },
      Math.max(0, windowMs)
    );
  }

  /** Closes the priority window early because the main thread committed. */
  #commitCatalogPriorities(): void {
    if (this.#catalogDeadline === undefined) return;
    this.#clearCatalogDeadline();
    this.#startCooking();
  }

  #clearCatalogDeadline(): void {
    if (this.#catalogDeadline === undefined) return;
    clearTimeout(this.#catalogDeadline);
    this.#catalogDeadline = undefined;
  }

  #startCooking(): void {
    if (this.#running || !this.#coordinator) return;
    this.#running = true;
    this.#cookTask = this.#coordinator
      .cookBootstrap()
      .then(() => this.#flushEvents())
      .catch((error) => {
        this.#flushEvents();
        this.#emit({
          protocolVersion: WEB_COOK_PROTOCOL_VERSION,
          sessionId: this.#sessionId,
          sessionGeneration: this.#generation,
          type: "FatalSessionFailure",
          code: error instanceof Error ? error.message : String(error)
        });
      });
  }

  #flushEvents(): void {
    const coordinator = this.#coordinator;
    if (!coordinator) return;
    for (const event of coordinator.drainEvents()) {
      // The Worker keeps its own descriptor bytes for later page requests, so
      // send a copy instead of transferring the revision's buffer away.
      if (event.type === "RevisionOffered") {
        const descriptor = event.descriptor.slice(0);
        const sceneAssetIndices = event.sceneAssetIndices?.slice();
        this.#emit(
          { ...event, descriptor, ...(sceneAssetIndices === undefined ? {} : { sceneAssetIndices }) },
          [descriptor, ...(sceneAssetIndices === undefined ? [] : [sceneAssetIndices.buffer])]
        );
        continue;
      }
      if (event.type === "PageReady") {
        this.#emit(event, [event.bytes, event.queryBytes]);
        continue;
      }
      if (event.type === "MeshSdfReady") {
        // Stage output is not retained by the Worker once emitted.
        this.#emit(event, [...(event.section === null ? [] : [event.section]), ...event.pages]);
        continue;
      }
      this.#emit(event);
    }
  }

  #emit(event: WebCookEvent, transfer: Transferable[] = []): void {
    if (!this.#closed) this.#options.port.postMessage(event, transfer);
  }
}

export function installWebCookWorkerHost(options: WebCookWorkerHostOptions): WebCookWorkerHost {
  return new WebCookWorkerHost(options);
}

function assertCommand(value: unknown): WebCookCommand {
  if (!value || typeof value !== "object")
    throw new TypeError("Web Cook Worker received a non-object command");
  const command = value as Partial<WebCookCommand>;
  if (
    command.protocolVersion !== WEB_COOK_PROTOCOL_VERSION ||
    typeof command.sessionId !== "string" ||
    !Number.isInteger(command.sessionGeneration)
  )
    throw new Error("Web Cook Worker received an incompatible command header");
  if (
    ![
      "CreateSession",
      "OpenSource",
      "CommitCatalogPriorities",
      "SetSourcePriority",
      "RequestPages",
      "GrantOutputCredits",
      "ReturnOutputCredits",
      "CancelScope",
      "DisposeSession"
    ].includes(String(command.type))
  )
    throw new Error(`Web Cook Worker received unknown command '${String(command.type)}'`);
  return command as WebCookCommand;
}
