/** Startup-only, frame-local evidence. A requested optical domain is not
 * complete because a pipeline/owner exists: its actual encoded product must
 * reach every required consumer in this command with the same handles.
 * Ordinary frames allocate nothing. Startup may attach a small physical
 * qualification to the existing submission fence; no additional submit. */
export type OpticalDomain =
  | "world"
  | "gi"
  | "reflection"
  | "clouds"
  | "fog"
  | "sunShadow"
  | "localLights"
  | "caustics"
  | "glass"
  | "transparency"
  | "separate";

export type OpticalDomainQualification =
  | "exact-complete"
  | "known-zero"
  | "no-demand"
  | "provisional-approx"
  | "pending"
  | "unsupported"
  | "invalid";

export type OpticalIdentity = readonly (object | number | string)[];
export type OpticalFrameScope = Readonly<{
  command: object;
  scene: object;
  view: object;
  session: object;
  frameIndex: number;
  sceneEpoch: number;
  deviceEpoch: number;
}>;

export type OpticalDemands = Readonly<Partial<Record<OpticalDomain, readonly string[]>>>;

type RecordEntry = Readonly<{
  identity: OpticalIdentity;
  valid: boolean;
  reason: string | null;
  qualification: OpticalDomainQualification;
}>;
type DomainEvidence = {
  readonly consumers: readonly string[];
  product: RecordEntry | null;
  consumed: Map<string, RecordEntry>;
};

export type OpticalFrameVerdict = Readonly<{
  scope: OpticalFrameScope;
  complete: boolean;
  reasons: readonly string[];
  demanded: readonly OpticalDomain[];
  produced: readonly OpticalDomain[];
  consumed: readonly OpticalDomain[];
  domainQualifications: Readonly<Partial<Record<OpticalDomain, OpticalDomainQualification>>>;
}>;

const sameProduct = (a: OpticalIdentity, b: OpticalIdentity): boolean =>
  a.length > 0 && a.length === b.length && a.every((value, index) => value === b[index]);

export class StartupOpticalReceipt {
  readonly scope: OpticalFrameScope;
  private readonly domains = new Map<OpticalDomain, DomainEvidence>();
  private sealed = false;
  private sharedShadowQualified = false;
  private readonly errors: string[] = [];
  private readonly gpuQualifications: {
    domain: OpticalDomain;
    qualified: Promise<boolean>;
    reason: string;
  }[] = [];

  constructor(scope: OpticalFrameScope, demand: OpticalDemands) {
    this.scope = Object.freeze({ ...scope });
    for (const name of Object.keys(demand) as OpticalDomain[]) {
      const consumers = demand[name];
      if (!consumers || consumers.length === 0) {
        continue;
      }
      const unique = Object.freeze([...new Set(consumers)]);
      this.domains.set(name, { consumers: unique, product: null, consumed: new Map() });
    }
  }

  markSharedShadow(valid: boolean): void {
    this.sharedShadowQualified = valid;
  }

  get sharedShadowReady(): boolean {
    return this.sharedShadowQualified;
  }

  wants(domain: OpticalDomain): boolean {
    return this.domains.has(domain);
  }

  produce(
    domain: OpticalDomain,
    command: object,
    identity: OpticalIdentity,
    valid: boolean,
    reason: string | null = null,
    qualification?: OpticalDomainQualification
  ): void {
    const entry = this.domains.get(domain);
    if (!entry || this.sealed) {
      return;
    }
    if (command !== this.scope.command) {
      this.errors.push(domain + ": wrong producer command");
      return;
    }
    if (entry.product !== null) {
      this.errors.push(domain + ": duplicate producer");
      return;
    }
    const isValid = valid && identity.length !== 0;
    const resolvedQualification = qualification ?? (isValid ? "exact-complete" : "pending");
    entry.product = {
      identity: [...identity],
      valid: isValid,
      reason,
      qualification: resolvedQualification
    };
  }

  consume(
    domain: OpticalDomain,
    consumer: string,
    command: object,
    identity: OpticalIdentity,
    valid: boolean,
    reason: string | null = null,
    qualification?: OpticalDomainQualification
  ): void {
    const entry = this.domains.get(domain);
    if (!entry || this.sealed || !entry.consumers.includes(consumer)) {
      return;
    }
    if (command !== this.scope.command) {
      this.errors.push(domain + "/" + consumer + ": wrong consumer command");
      return;
    }
    if (entry.product === null) {
      this.errors.push(domain + "/" + consumer + ": read before production");
    }
    const isValid = valid && identity.length !== 0;
    const resolvedQualification = qualification ?? (isValid ? "exact-complete" : "pending");
    const previous = entry.consumed.get(consumer);
    if (previous !== undefined) {
      // Multiple material waves may consume the same current product. They
      // cannot repair an earlier invalid read by recording a later good one.
      if (!previous.valid || !isValid || !sameProduct(previous.identity, identity)) {
        this.errors.push(domain + "/" + consumer + ": inconsistent repeated consumption");
      }
      return;
    }
    entry.consumed.set(consumer, {
      identity: [...identity],
      valid: isValid,
      reason,
      qualification: resolvedQualification
    });
  }

  qualifyGpu(domain: OpticalDomain, command: object, qualified: Promise<boolean>, reason: string): void {
    if (!this.wants(domain) || this.sealed) {
      return;
    }
    if (command !== this.scope.command) {
      this.errors.push(domain + ": wrong qualification command");
      return;
    }
    this.gpuQualifications.push({ domain, qualified, reason });
  }

  get hasGpuQualifications(): boolean {
    return this.gpuQualifications.length !== 0;
  }

  async afterGpu(verdict: OpticalFrameVerdict): Promise<OpticalFrameVerdict> {
    if (verdict.scope !== this.scope || !this.sealed) {
      throw new Error("Wrong startup optical verdict");
    }
    if (!verdict.complete || this.gpuQualifications.length === 0) {
      return verdict;
    }
    const results = await Promise.all(
      this.gpuQualifications.map(async (x) => ({ x, ok: await x.qualified.catch(() => false) }))
    );
    const failed = results.filter((y) => !y.ok);
    if (!failed.length) {
      return verdict;
    }
    const domains = new Set(failed.map((y) => y.x.domain));
    const nextQualifications: Partial<Record<OpticalDomain, OpticalDomainQualification>> = {
      ...verdict.domainQualifications
    };
    for (const domain of domains) {
      nextQualifications[domain] = "pending";
    }
    return Object.freeze({
      ...verdict,
      complete: false,
      reasons: Object.freeze([...verdict.reasons, ...failed.map((y) => y.x.domain + ": " + y.x.reason)]),
      produced: Object.freeze(verdict.produced.filter((d) => !domains.has(d))),
      consumed: Object.freeze(verdict.consumed.filter((d) => !domains.has(d))),
      domainQualifications: Object.freeze(nextQualifications)
    });
  }

  seal(baseMaterialReady: boolean, graphEncoded: boolean): OpticalFrameVerdict {
    if (this.sealed) {
      throw new Error("Startup optical receipt already sealed");
    }
    this.sealed = true;
    const failures = [...this.errors];
    if (!baseMaterialReady) {
      failures.push("material: bootstrap or incomplete current publication");
    }
    if (!graphEncoded) {
      failures.push("graph: no completed encoding");
    }
    const demanded: OpticalDomain[] = [];
    const produced: OpticalDomain[] = [];
    const consumed: OpticalDomain[] = [];
    const domainQualifications: Partial<Record<OpticalDomain, OpticalDomainQualification>> = {};
    for (const [name, entry] of this.domains) {
      demanded.push(name);
      const product = entry.product;
      if (!product || !product.valid) {
        failures.push(name + ": " + (product?.reason ?? "no qualified production"));
        domainQualifications[name] = product?.qualification ?? "pending";
      } else {
        produced.push(name);
        domainQualifications[name] = product.qualification;
      }
      let allConsumers = product?.valid === true;
      for (const consumer of entry.consumers) {
        const actual = entry.consumed.get(consumer);
        if (!actual?.valid || !product || !sameProduct(actual.identity, product.identity)) {
          allConsumers = false;
          domainQualifications[name] = actual?.qualification ?? "pending";
          failures.push(
            name +
              "/" +
              consumer +
              ": " +
              (actual?.reason ??
                (actual ? "product identity mismatch or incomplete" : "no actual consumption"))
          );
        } else if (actual.qualification === "provisional-approx" && domainQualifications[name] === "exact-complete") {
          domainQualifications[name] = "provisional-approx";
        }
      }
      if (allConsumers) {
        consumed.push(name);
      }
    }
    return Object.freeze({
      scope: this.scope,
      complete: failures.length === 0,
      reasons: Object.freeze(failures),
      demanded: Object.freeze(demanded),
      produced: Object.freeze(produced),
      consumed: Object.freeze(consumed),
      domainQualifications: Object.freeze(domainQualifications)
    });
  }
}

/** Use only from the already successful submission fence callback. Frames
 * from a retired/replaced session or scene/view must not certify its successor. */
export function canCompleteStartupOptical(
  verdict: OpticalFrameVerdict,
  current: Omit<OpticalFrameScope, "command" | "frameIndex">
): boolean {
  const s = verdict.scope;
  return (
    verdict.complete &&
    s.session === current.session &&
    s.scene === current.scene &&
    s.view === current.view &&
    s.sceneEpoch === current.sceneEpoch &&
    s.deviceEpoch === current.deviceEpoch
  );
}


