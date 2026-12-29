// Independent historical reference, originally engine/src/gpu/GeometryProductAdmission.ts at 08495d88d.
// Exact ES2022 output of the former source; only module/asset paths relocated.
import { assertGeometryProductDescriptorV1, snapshotGeometryProductSourceV1, } from "../../../.test-dist/assets/geometry-product/GeometryProductV1.js";
import { VirtualGeometryResidency, } from "../../../.test-dist/gpu/VirtualGeometryResidency.js";
export class GeometryProductAdmission {
    device;
    residencyOptions;
    #nextGeneration = 1;
    #nextProductTableSlot = 0;
    #offered = 0;
    #admitted = 0;
    #active = 0;
    #failed = 0;
    #cancelled = 0;
    constructor(device, residencyOptions = {}) {
        this.device = device;
        this.residencyOptions = residencyOptions;
    }
    replaceDevice(device) {
        this.device = device;
    }
    offer(source) {
        if (this.#nextProductTableSlot >= 0xffffffff)
            throw new Error("Geometry Product table slot space exhausted");
        const generation = this.#allocateGeneration();
        const productTableSlot = this.#nextProductTableSlot++;
        this.#offered++;
        return new GeometryProductAdmissionTransaction(this, source, generation, productTableSlot);
    }
    evidence() {
        return Object.freeze({
            offered: this.#offered,
            admitted: this.#admitted,
            active: this.#active,
            failed: this.#failed,
            cancelled: this.#cancelled,
        });
    }
    #allocateGeneration() {
        if (this.#nextGeneration > 0xfffffffe)
            throw new Error("Geometry Product generation space exhausted; reuse requires a completed retirement proof");
        const generation = this.#nextGeneration;
        this.#nextGeneration = generation + 1;
        return generation;
    }
    _admitted() {
        this.#admitted++;
    }
    _active() {
        this.#active++;
    }
    _retired() {
        this.#active = Math.max(0, this.#active - 1);
    }
    _failed() {
        this.#failed++;
    }
    _cancelled() {
        this.#cancelled++;
    }
}
/**
 * Consumes producer revisions at the single admission boundary. The
 * controller never inspects provider internals and never owns GPU resources;
 * it only commits a revision after VirtualGeometryResidency has filled its
 * complete activation cut.
 */
export class GeometryProductAdmissionController {
    publish;
    #admission;
    #abort = new AbortController();
    #state = "idle";
    #offered = 0;
    #activated = 0;
    #rejected = 0;
    #replacements = 0;
    #active;
    #retiring = [];
    #failure;
    #lastRejection;
    #schedulers = new Set();
    #activatedListeners = new Set();
    constructor(device, publish, residencyOptions = {}) {
        this.publish = publish;
        this.#admission = new GeometryProductAdmission(device, residencyOptions);
    }
    get active() {
        return this.#active;
    }
    get admission() {
        return this.#admission;
    }
    /**
     * Observes every activation, including replacements, so a renderer owner can
     * publish the new revision before the previous one is retired. Listener
     * failures never fail admission.
     */
    onActivated(listener) {
        this.#activatedListeners.add(listener);
        return () => this.#activatedListeners.delete(listener);
    }
    /** Registers the active Product for demand scheduling without transferring source ownership. */
    registerActiveProduct(scheduler) {
        const active = this.#active;
        if (!active || active.state !== "active")
            throw new Error("Geometry Product admission has no active revision to register");
        scheduler.registerProduct(active.productTableSlot, active.generation, active.source, {
            sourceOwnership: "external",
        });
        this.#schedulers.add(scheduler);
    }
    consume(provider, signal) {
        if (this.#state !== "idle")
            throw new Error(`Geometry Product admission controller cannot consume from '${this.#state}'`);
        this.#state = "consuming";
        return this.#consume(provider, signal);
    }
    cancel(reason = new Error("Geometry Product admission was cancelled")) {
        if (this.#state === "complete" || this.#state === "cancelled" || this.#state === "failed")
            return;
        this.#abort.abort(reason);
        this.#state = "cancelled";
    }
    /** Retires the current active revision; callers must do this at a safe GPU boundary. */
    retireActive() {
        const active = this.#active;
        if (!active)
            return;
        active.beginRetire();
        this.#retiring.push(active);
        this.#active = undefined;
    }
    /** Completes replacement retirement after the renderer's submission safety boundary. */
    retireReplaced(generation) {
        const ready = generation === undefined
            ? this.#retiring.splice(0)
            : this.#retiring.splice(0).filter((transaction) => {
                if (transaction.generation === generation)
                    return true;
                this.#retiring.push(transaction);
                return false;
            });
        for (const transaction of ready) {
            for (const scheduler of this.#schedulers) {
                scheduler.unregisterProduct(transaction.generation);
            }
            if (transaction.state === "active")
                transaction.beginRetire();
            transaction.retire();
        }
    }
    /** Rebuilds the active Product on a new device from its retained CPU source. */
    async recoverDevice(device) {
        for (const transaction of this.#retiring.splice(0)) {
            if (transaction.state === "active")
                transaction.beginRetire();
            if (transaction.state === "retiring")
                transaction.retire();
        }
        const active = this.#active;
        if (!active || active.state !== "active")
            throw new Error("Geometry Product recovery requires an active revision");
        this.#admission.replaceDevice(device);
        try {
            await active.recover(device);
        }
        catch (error) {
            this.#admission._retired();
            this.#active = undefined;
            throw error;
        }
    }
    evidence() {
        return Object.freeze({
            state: this.#state,
            offered: this.#offered,
            activated: this.#activated,
            rejected: this.#rejected,
            replacements: this.#replacements,
            retiring: this.#retiring.length,
            activeGeneration: this.#active?.generation ?? 0,
            ...(this.#lastRejection === undefined ? {} : { lastRejection: this.#lastRejection }),
            ...(this.#failure === undefined ? {} : { failure: this.#failure }),
        });
    }
    async #consume(provider, signal) {
        const abort = new AbortController();
        const forwardAbort = () => abort.abort(signal?.reason ?? new Error("Geometry Product admission was cancelled"));
        signal?.addEventListener("abort", forwardAbort, { once: true });
        this.#abort.signal.addEventListener("abort", () => abort.abort(this.#abort.signal.reason), {
            once: true,
        });
        try {
            for await (const source of provider.revisions(abort.signal)) {
                if (abort.signal.aborted)
                    throw abort.signal.reason ?? new Error("Geometry Product admission was cancelled");
                this.#offered++;
                const transaction = this.#admission.offer(source);
                const cancelTransaction = () => transaction.cancel();
                abort.signal.addEventListener("abort", cancelTransaction, { once: true });
                try {
                    if (!this.#active && transaction.descriptor.replaces)
                        throw new Error("Geometry Product replacement requires an active revision");
                    await transaction.prepare();
                    if (this.#active)
                        this.#assertReplacement(this.#active, transaction);
                    if (this.publish)
                        await this.publish(transaction, this.#active);
                    if (abort.signal.aborted && !transaction.sceneSubmitted)
                        throw abort.signal.reason ?? new Error("Geometry Product admission was cancelled");
                    transaction.commit();
                    if (this.#active) {
                        const old = this.#active;
                        this.#active = transaction;
                        this.#replacements++;
                        this.#retiring.push(old);
                    }
                    else {
                        this.#active = transaction;
                    }
                    this.#activated++;
                    for (const listener of this.#activatedListeners) {
                        try {
                            listener(transaction);
                        }
                        catch {
                            /* a publish failure must not fail admission */
                        }
                    }
                }
                catch (error) {
                    this.#rejected++;
                    this.#lastRejection = error instanceof Error ? error.message : String(error);
                    // Activation owns rollback/release. A replacement failure therefore
                    // leaves the previous active revision untouched and consumption can
                    // continue to a later valid revision.
                    if (transaction.state === "ready-to-activate")
                        transaction.cancel();
                    else if (transaction.state === "active") {
                        transaction.beginRetire();
                        transaction.retire();
                    }
                    else if (transaction.state === "offered") {
                        transaction.cancel();
                    }
                    // A renderer publication failure is not a bad source revision: the
                    // caller must observe it, and no later revision may hide the error.
                    if (this.publish)
                        throw error;
                }
                finally {
                    abort.signal.removeEventListener("abort", cancelTransaction);
                }
            }
            if (this.#state === "consuming")
                this.#state = "complete";
        }
        catch (error) {
            this.#failure = error instanceof Error ? error.message : String(error);
            this.#state = abort.signal.aborted ? "cancelled" : "failed";
            throw error;
        }
        finally {
            signal?.removeEventListener("abort", forwardAbort);
        }
    }
    #assertReplacement(active, next) {
        const replaces = next.descriptor.replaces;
        if (!replaces || !sameRevisionKey(replaces, active.descriptor))
            throw new Error("Geometry Product replacement does not target the active revision");
    }
}
export class GeometryProductAdmissionTransaction {
    admission;
    source;
    descriptor;
    generation;
    productTableSlot;
    #state = "offered";
    #residency;
    #gpuRecordPublished = false;
    #sceneSubmitted = false;
    #abort = new AbortController();
    #released = false;
    constructor(admission, source, generation, productTableSlot) {
        this.admission = admission;
        this.source = source;
        try {
            this.source = snapshotGeometryProductSourceV1(source);
        }
        catch (error) {
            admission._failed();
            source.release();
            throw error;
        }
        this.descriptor = this.source.descriptor;
        this.generation = generation;
        this.productTableSlot = productTableSlot;
    }
    get state() {
        return this.#state;
    }
    get sceneSubmitted() {
        return this.#sceneSubmitted;
    }
    markSceneSubmitted() {
        if (this.#state !== "ready-to-activate" || !this.#gpuRecordPublished)
            throw new Error("Geometry Product Scene submit requires a published GPU record");
        this.#sceneSubmitted = true;
    }
    get residency() {
        if (!this.#residency || (this.#state !== "ready-to-activate" && this.#state !== "active"))
            throw new Error("Geometry Product transaction is not prepared");
        return this.#residency;
    }
    async activate() {
        const residency = await this.prepare();
        this.commit();
        return residency;
    }
    async prepare() {
        if (this.#state !== "offered")
            throw new Error(`Geometry Product transaction cannot activate from ${this.#state}`);
        let sourceTransferred = false;
        try {
            this.#state = "validating";
            assertGeometryProductDescriptorV1(this.descriptor);
            this.#state = "reserving";
            this.#state = "filling-activation-cut";
            // VirtualGeometryResidency.create owns source release on every path once
            // descriptor validation has passed, including asynchronous fill failure.
            sourceTransferred = true;
            this.#residency = await VirtualGeometryResidency.create(this.admission.device, this.source, this.generation, this.productTableSlot, this.#abort.signal, this.admission.residencyOptions);
            if (this.#abort.signal.aborted)
                throw this.#abort.signal.reason ?? new Error("Geometry Product admission was cancelled");
            this.#state = "ready-to-activate";
            this.admission._admitted();
            return this.#residency;
        }
        catch (error) {
            if (this.#residency) {
                this.#residency.destroy();
                this.#residency = undefined;
                sourceTransferred = true;
            }
            if (sourceTransferred)
                this.#released = true;
            else
                this.releaseSource();
            if (!this.#abort.signal.aborted) {
                this.#state = "failed";
                this.admission._failed();
            }
            throw error;
        }
    }
    commit() {
        if (this.#state !== "ready-to-activate" || !this.#residency || this.#abort.signal.aborted) {
            throw new Error(`Geometry Product transaction cannot commit from ${this.#state}`);
        }
        try {
            this.publishGpuRecord();
            this.#state = "active";
            this.admission._active();
        }
        catch (error) {
            this.#residency.destroy();
            this.#residency = undefined;
            this.#released = true;
            this.#state = "failed";
            this.admission._failed();
            throw error;
        }
    }
    /** Queue the inactive-to-active GPU record before the Scene submit boundary. */
    publishGpuRecord() {
        if (this.#state !== "ready-to-activate" || !this.#residency)
            throw new Error("Geometry Product GPU record requires a prepared candidate");
        if (this.#gpuRecordPublished)
            return;
        this.#residency.activatePublication();
        this.#gpuRecordPublished = true;
    }
    beginRetire() {
        if (this.#state !== "active")
            throw new Error(`Geometry Product transaction cannot retire from ${this.#state}`);
        this.#state = "retiring";
    }
    retire() {
        if (this.#state !== "retiring")
            throw new Error(`Geometry Product transaction cannot finish retire from ${this.#state}`);
        // VirtualGeometryResidency owns the source after activation and releases it
        // exactly once when its GPU resources are destroyed.
        this.#residency?.destroy();
        this.#residency = undefined;
        this.#released = true;
        this.#state = "retired";
        this.admission._retired();
    }
    async recover(device) {
        if (this.#state !== "active" || !this.#residency)
            throw new Error("Geometry Product transaction cannot recover unless active");
        const residencyOptions = {
            ...this.admission.residencyOptions,
            requestedProfile: this.#residency.residencyProfile.profile === "Disabled"
                ? "Portable"
                : this.#residency.residencyProfile.profile,
            configuredCapacityBytes: this.#residency.residencyProfile.capacityBytes,
        };
        this.#residency.abandonForDeviceLoss();
        try {
            this.#residency = await VirtualGeometryResidency.create(device, this.source, this.generation, this.productTableSlot, this.#abort.signal, residencyOptions);
            this.#residency.activatePublication();
            return this.#residency;
        }
        catch (error) {
            this.#residency = undefined;
            this.#released = true;
            this.#state = "failed";
            this.admission._failed();
            throw error;
        }
    }
    cancel() {
        if (this.#sceneSubmitted)
            return;
        if (this.#state === "active" || this.#state === "retiring" || this.#state === "retired")
            throw new Error("active Geometry Product transaction must retire before cancellation");
        if (this.#state === "cancelled" || this.#state === "failed")
            return;
        const inFlight = this.#state !== "offered";
        this.#state = "cancelled";
        this.admission._cancelled();
        this.#abort.abort(new Error("Geometry Product admission was cancelled"));
        if (this.#residency) {
            this.#residency.destroy();
            this.#residency = undefined;
            this.#released = true;
        }
        else if (!inFlight)
            this.releaseSource();
    }
    releaseSource() {
        if (this.#released)
            return;
        this.#released = true;
        this.source.release();
    }
}
function sameRevisionKey(key, descriptor) {
    if (key.revision !== descriptor.revision)
        return false;
    if (key.productId.byteLength !== descriptor.productId.byteLength)
        return false;
    for (let index = 0; index < key.productId.byteLength; index++)
        if (key.productId[index] !== descriptor.productId[index])
            return false;
    return true;
}
