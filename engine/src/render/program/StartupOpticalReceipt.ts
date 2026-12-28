/** Startup-only, frame-local evidence. A requested optical domain is not
 * complete because a pipeline/owner exists: its actual encoded product must
 * reach every required consumer in this command with the same handles and a
 * certifying physical qualification.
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

export type OpticalGpuQualificationOutcome =
  | boolean
  | Readonly<{
      ok: boolean;
      /** Actual GPU-confirmed nonempty domain demand, not capacity/no-demand. */
      actualDemand?:boolean;
      failureQualification?: OpticalDomainQualification;
      reason?: string;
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
type GpuQualificationEntry={domain:OpticalDomain;qualified:Promise<OpticalGpuQualificationOutcome>;reason:string;failureQualification:OpticalDomainQualification};
type SettledGpuQualification={x:GpuQualificationEntry;ok:boolean;positive:boolean;failureQualification:OpticalDomainQualification;reason:string};
type StrictDomainGpuProof=Readonly<{scope:OpticalFrameScope;domain:"reflection"|"glass"}>;


export type OpticalFrameVerdict = Readonly<{
  scope: OpticalFrameScope;
  complete: boolean;
  reasons: readonly string[];
  demanded: readonly OpticalDomain[];
  produced: readonly OpticalDomain[];
  consumed: readonly OpticalDomain[];
  domainQualifications: Readonly<Partial<Record<OpticalDomain, OpticalDomainQualification>>>;
}>;

const CERTIFYING_OPTICAL_QUALIFICATIONS = new Set<OpticalDomainQualification>([
  "exact-complete",
  "known-zero",
  "no-demand"
]);

const KNOWN_OPTICAL_QUALIFICATIONS = new Set<OpticalDomainQualification>([
  "exact-complete",
  "known-zero",
  "no-demand",
  "provisional-approx",
  "pending",
  "unsupported",
  "invalid"
]);

function sanitizeOpticalQualification(
  qualification: OpticalDomainQualification | undefined,
  fallback: OpticalDomainQualification
): OpticalDomainQualification {
  if (qualification === undefined) {
    return fallback;
  }
  return KNOWN_OPTICAL_QUALIFICATIONS.has(qualification) ? qualification : "invalid";
}

export function isCertifyingOpticalQualification(
  qualification: OpticalDomainQualification | undefined
): boolean {
  return qualification !== undefined && CERTIFYING_OPTICAL_QUALIFICATIONS.has(qualification);
}

function qualificationSeverity(qualification: OpticalDomainQualification): number {
  switch (qualification) {
    case "invalid":
      return 4;
    case "unsupported":
      return 3;
    case "pending":
      return 2;
    case "provisional-approx":
      return 1;
    case "exact-complete":
    case "known-zero":
    case "no-demand":
      return 0;
    default:
      return 4;
  }
}

function mergeOpticalQualification(
  current: OpticalDomainQualification,
  incoming: OpticalDomainQualification
): OpticalDomainQualification {
  const safeCurrent = sanitizeOpticalQualification(current, "invalid");
  const safeIncoming = sanitizeOpticalQualification(incoming, "invalid");
  return qualificationSeverity(safeIncoming) > qualificationSeverity(safeCurrent)
    ? safeIncoming
    : safeCurrent;
}

function normalizeRecordQualification(
  identity: OpticalIdentity,
  valid: boolean,
  qualification?: OpticalDomainQualification
): Readonly<{ isValid: boolean; resolvedQualification: OpticalDomainQualification }> {
  const sanitized =
    qualification !== undefined ? sanitizeOpticalQualification(qualification, "invalid") : undefined;
  if (identity.length === 0) {
    const resolvedQualification =
      sanitized !== undefined && !isCertifyingOpticalQualification(sanitized)
        ? sanitized
        : "invalid";
    return Object.freeze({ isValid: false, resolvedQualification });
  }
  if (!valid) {
    const resolvedQualification =
      sanitized !== undefined && !isCertifyingOpticalQualification(sanitized)
        ? sanitized
        : "pending";
    return Object.freeze({ isValid: false, resolvedQualification });
  }
  const resolvedQualification = sanitized ?? "exact-complete";
  const isValid = isCertifyingOpticalQualification(resolvedQualification);
  return Object.freeze({ isValid, resolvedQualification });
}

const sameProduct = (a: OpticalIdentity, b: OpticalIdentity): boolean =>
  a.length > 0 && a.length === b.length && a.every((value, index) => value === b[index]);

export class StartupOpticalReceipt {
  readonly scope: OpticalFrameScope;
  private readonly domains = new Map<OpticalDomain, DomainEvidence>();
  private sealed = false;
  private sharedShadowQualified = false;
  private readonly errors: string[] = [];
  private readonly settledPositiveGpuDomains=new Set<OpticalDomain>();
  private settledGpuVerdict:OpticalFrameVerdict|null=null;
  private readonly gpuQualifications:GpuQualificationEntry[]=[];
  private readonly gpuOutcomePromises=new Map<GpuQualificationEntry,Promise<SettledGpuQualification>>();
  private readonly strictDomainProofs=new Map<"reflection"|"glass",StrictDomainGpuProof>();

  constructor(scope: OpticalFrameScope, demand: OpticalDemands) {
    this.scope = Object.freeze({ ...scope });
    for (const name of Object.keys(demand) as OpticalDomain[]) {
      const consumers = demand[name];
      if (consumers === undefined) {
        continue;
      }
      if (!Array.isArray(consumers) || consumers.length === 0) {
        this.errors.push(name + ": demanded domain has no consumers");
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
    const { isValid, resolvedQualification } = normalizeRecordQualification(
      identity,
      valid,
      qualification
    );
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
    const { isValid, resolvedQualification } = normalizeRecordQualification(
      identity,
      valid,
      qualification
    );
    const previous = entry.consumed.get(consumer);
    if (previous !== undefined) {
      // Multiple material waves may consume the same current product. They
      // cannot repair an earlier invalid read by recording a later good one,
      // nor can an earlier good wave conceal a later provisional/pending/invalid one.
      if (!previous.valid || !isValid || !sameProduct(previous.identity, identity)) {
        this.errors.push(domain + "/" + consumer + ": inconsistent repeated consumption");
      }
      if (
        !isValid ||
        qualificationSeverity(resolvedQualification) > qualificationSeverity(previous.qualification)
      ) {
        entry.consumed.set(consumer, {
          identity: [...identity],
          valid: previous.valid && isValid && sameProduct(previous.identity, identity),
          reason: reason ?? previous.reason,
          qualification: mergeOpticalQualification(previous.qualification, resolvedQualification)
        });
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

  qualifyGpu(
    domain: OpticalDomain,
    command: object,
    qualified: Promise<OpticalGpuQualificationOutcome>,
    reason: string,
    failureQualification: OpticalDomainQualification = "pending"
  ): void {
    if (!this.wants(domain) || this.sealed) {
      return;
    }
    if (command !== this.scope.command) {
      this.errors.push(domain + ": wrong qualification command");
      return;
    }
    const sanitizedFailure = sanitizeOpticalQualification(failureQualification, "pending");
    const safeFailureQualification = isCertifyingOpticalQualification(sanitizedFailure)
      ? "pending"
      : sanitizedFailure;
    this.gpuQualifications.push({
      domain,
      qualified,
      reason,
      failureQualification: safeFailureQualification
    });
  }

  get hasGpuQualifications(): boolean {
    return this.gpuQualifications.length !== 0;
  }

  /** Only a settled real positive GPU count can authorize that domain's
   * first exact-to-provisional transition. */
  positiveGpuDemandSettled(domain:OpticalDomain):boolean{return this.settledPositiveGpuDomains.has(domain);}
  isSettledGpuVerdict(verdict:OpticalFrameVerdict):boolean{return this.settledGpuVerdict===verdict;}
  private gpuOutcome(x:GpuQualificationEntry):Promise<SettledGpuQualification>{
    let result=this.gpuOutcomePromises.get(x);if(result)return result;
    result=(async()=>{
      try{
        const outcome=await x.qualified;
        if(typeof outcome==="boolean")return{x,ok:outcome,positive:false,failureQualification:x.failureQualification,reason:x.reason};
        const failure=outcome.failureQualification===undefined?x.failureQualification:sanitizeOpticalQualification(outcome.failureQualification,"pending");
        return{x,ok:outcome.ok===true,positive:outcome.ok===true&&outcome.actualDemand===true,
          failureQualification:isCertifyingOpticalQualification(failure)?"pending":failure,reason:outcome.reason??x.reason};
      }catch{return{x,ok:false,positive:false,failureQualification:x.failureQualification,reason:x.reason};}
    })();this.gpuOutcomePromises.set(x,result);return result;
  }
  /** Independent current strict domain proof. Never awaits unrelated GPU
   * qualifications, and never produces a whole-frame verdict. The caller
   * additionally waits the real successful command fence and scope. */
  async afterGpuStrictDomain(verdict:OpticalFrameVerdict,domain:"reflection"|"glass"):Promise<StrictDomainGpuProof|null>{
    if(verdict.scope!==this.scope||!this.sealed)throw new Error("Wrong startup optical domain verdict");
    const errors=verdict.reasons;
    if(errors.some(r=>!verdict.demanded.some(d=>r.startsWith(d+":")||r.startsWith(d+"/")))||
      !verdict.demanded.includes(domain)||!verdict.produced.includes(domain)||!verdict.consumed.includes(domain)||
      verdict.domainQualifications[domain]!=="exact-complete"||errors.some(r=>r.startsWith(domain+":")||r.startsWith(domain+"/")))return null;
    const own=this.gpuQualifications.filter(x=>x.domain===domain);if(own.length===0)return null;
    const results=await Promise.all(own.map(x=>this.gpuOutcome(x)));
    if(results.some(x=>!x.ok)||!results.some(x=>x.positive))return null;
    let proof=this.strictDomainProofs.get(domain);if(!proof){proof=Object.freeze({scope:this.scope,domain});this.strictDomainProofs.set(domain,proof);}
    return proof;
  }
  ownsStrictDomainGpuProof(proof:StrictDomainGpuProof):boolean{return this.strictDomainProofs.get(proof.domain)===proof;}
  async afterGpu(verdict: OpticalFrameVerdict): Promise<OpticalFrameVerdict> {
    if(verdict.scope!==this.scope||!this.sealed)throw new Error("Wrong startup optical verdict");
    if(this.gpuQualifications.length===0){this.settledGpuVerdict=verdict;return verdict;}
    const results=await Promise.all(this.gpuQualifications.map(x=>this.gpuOutcome(x)));
    const failed = results.filter((y) => !y.ok);
    this.settledPositiveGpuDomains.clear();
    for(const r of results)if(r.positive&&!failed.some(f=>f.x.domain===r.x.domain))this.settledPositiveGpuDomains.add(r.x.domain);
    if (!failed.length) {
      this.settledGpuVerdict=verdict;return verdict;
    }
    const domains = new Set(failed.map((y) => y.x.domain));
    const nextQualifications: Partial<Record<OpticalDomain, OpticalDomainQualification>> = {
      ...verdict.domainQualifications
    };
    for (const item of failed) {
      const domain = item.x.domain;
      const existing = nextQualifications[domain] ?? "exact-complete";
      nextQualifications[domain] = mergeOpticalQualification(
        isCertifyingOpticalQualification(existing) ? item.failureQualification : existing,
        item.failureQualification
      );
    }
    const result=Object.freeze({
      ...verdict,
      complete: false,
      reasons: Object.freeze([
        ...verdict.reasons,
        ...failed.map((y) => y.x.domain + ": " + y.reason)
      ]),
      produced: Object.freeze(verdict.produced.filter((d) => !domains.has(d))),
      consumed: Object.freeze(verdict.consumed.filter((d) => !domains.has(d))),
      domainQualifications: Object.freeze(nextQualifications)
    });
    this.settledGpuVerdict=result;return result;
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
      const productQualified =
        product !== null &&
        product.valid &&
        isCertifyingOpticalQualification(product.qualification);
      let domainQualification: OpticalDomainQualification = product?.qualification ?? "pending";
      if (!productQualified) {
        if (isCertifyingOpticalQualification(domainQualification)) {
          domainQualification = "pending";
        }
        failures.push(
          name +
            ": " +
            (product?.reason ??
              `unqualified production (${domainQualification})`)
        );
      } else {
        produced.push(name);
      }
      let allConsumers = productQualified;
      for (const consumer of entry.consumers) {
        const actual = entry.consumed.get(consumer);
        const consumerQualified =
          actual !== undefined &&
          actual.valid &&
          isCertifyingOpticalQualification(actual.qualification) &&
          product !== null &&
          sameProduct(actual.identity, product.identity);
        if (!consumerQualified) {
          allConsumers = false;
          const incomingQual =
            actual && !isCertifyingOpticalQualification(actual.qualification)
              ? actual.qualification
              : actual && product && !sameProduct(actual.identity, product.identity)
                ? "invalid"
                : "pending";
          domainQualification = isCertifyingOpticalQualification(domainQualification)
            ? incomingQual
            : mergeOpticalQualification(domainQualification, incomingQual);
          failures.push(
            name +
              "/" +
              consumer +
              ": " +
              (actual?.reason ??
                (actual
                  ? !isCertifyingOpticalQualification(actual.qualification)
                    ? `unqualified consumption (${actual.qualification})`
                    : "product identity mismatch or incomplete"
                  : "no actual consumption"))
          );
        }
      }
      domainQualifications[name] = domainQualification;
      if (allConsumers) {
        consumed.push(name);
      }
    }
    return Object.freeze({
      scope: this.scope,
      complete:
        failures.length === 0 &&
        produced.length === demanded.length &&
        consumed.length === demanded.length &&
        demanded.every((d) => isCertifyingOpticalQualification(domainQualifications[d])),
      reasons: Object.freeze(failures),
      demanded: Object.freeze(demanded),
      produced: Object.freeze(produced),
      consumed: Object.freeze(consumed),
      domainQualifications: Object.freeze(domainQualifications)
    });
  }
}

/** Use only from the already successful submission fence callback. Frames
 * from a retired/replaced session or scene/view, or carrying any non-certifying
 * domain qualification (pending/invalid/unsupported/provisional-approx), must
 * never certify complete startup optics. */
export function canCompleteStartupOptical(
  verdict: OpticalFrameVerdict,
  current: Omit<OpticalFrameScope, "command" | "frameIndex">
): boolean {
  const s = verdict.scope;
  return (
    verdict.complete &&
    verdict.reasons.length === 0 &&
    verdict.produced.length === verdict.demanded.length &&
    verdict.consumed.length === verdict.demanded.length &&
    verdict.demanded.every((d) => isCertifyingOpticalQualification(verdict.domainQualifications[d])) &&
    s.session === current.session &&
    s.scene === current.scene &&
    s.view === current.view &&
    s.sceneEpoch === current.sceneEpoch &&
    s.deviceEpoch === current.deviceEpoch
  );
}


/** Independent startup progress is NOT a complete optical startup receipt.
 * A domain's first genuine nonempty strict result can release its ordinary
 * work while unrelated domains remain pending. When all independent blockers
 * have actually cleared, the next attempt returns every chart domain to the
 * strict path for the original all-domain, same-frame startup contract. */
export class StartupOpticalDomainProgress {
  private readonly exact=new Set<"reflection"|"glass">();
  private latestFrame=-1;
  private jointRetry=false;
  allowsOrdinary(domain:"reflection"|"glass"):boolean{return this.exact.has(domain)&&!this.jointRetry;}
  observeDomain(receipt:StartupOpticalReceipt,proof:StrictDomainGpuProof,current:Omit<OpticalFrameScope,"command"|"frameIndex">):void{
    const s=proof.scope;
    if(receipt.scope===s&&receipt.ownsStrictDomainGpuProof(proof)&&s.session===current.session&&s.scene===current.scene&&s.view===current.view&&s.sceneEpoch===current.sceneEpoch&&s.deviceEpoch===current.deviceEpoch)this.exact.add(proof.domain);
  }
  observe(receipt:StartupOpticalReceipt,verdict:OpticalFrameVerdict,current:Omit<OpticalFrameScope,"command"|"frameIndex">):void{
    const s=verdict.scope;
    if(receipt.scope!==s||!receipt.isSettledGpuVerdict(verdict))return;
    if(s.session!==current.session||s.scene!==current.scene||s.view!==current.view||s.sceneEpoch!==current.sceneEpoch||s.deviceEpoch!==current.deviceEpoch)return;
    // A torn material publication or graph cannot prove an independent domain.
    const globalFailure=verdict.reasons.some(r=>!verdict.demanded.some(d=>r.startsWith(d+":")||r.startsWith(d+"/")));
    if(globalFailure)return;
    const certifies=(d:OpticalDomain)=>verdict.demanded.includes(d)&&verdict.produced.includes(d)&&verdict.consumed.includes(d)&&isCertifyingOpticalQualification(verdict.domainQualifications[d])&&!verdict.reasons.some(r=>r.startsWith(d+":")||r.startsWith(d+"/"));
    for(const d of ["reflection","glass"] as const){
      if(certifies(d)&&verdict.domainQualifications[d]==="exact-complete"&&receipt.positiveGpuDemandSettled(d))this.exact.add(d);
    }
    if(s.frameIndex<this.latestFrame)return;
    this.latestFrame=s.frameIndex;
    this.jointRetry=verdict.demanded.every(d=>d==="reflection"||d==="glass"?this.exact.has(d)||certifies(d):certifies(d));
  }
}
