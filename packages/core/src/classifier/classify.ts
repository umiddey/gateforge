/**
 * The deterministic classification engine (ADR 0003 D2): pure function
 * from (resources, signals, policy, adapters, scan findings) to one
 * decision or typed blocks per resource — no clock, no network, no
 * filesystem, no framework syntax. Uncertainty resolves toward MORE
 * obligations: unknown exposure defaults `user-facing`, unknown
 * lifecycle operations default enabled, `internal` requires a complete
 * closed-world certificate, and delete semantics are never guessed.
 *
 * Determinism contract: identical inputs produce byte-identical output.
 * Every array in the result is totally ordered; all rule applications
 * are sorted-set operations; no weighted confidence exists anywhere.
 *
 * Monotonicity invariant (property-tested): adding a positive
 * exposure/lifecycle signal never removes an obligation — it can only
 * add obligations or turn a certificate into a contradiction (which
 * itself blocks while the conservative decision stands).
 */
import { sha256Canonical, type JsonValue } from '../canonical-json.js';
import { compareLocations, compareStrings } from '../graph/util.js';
import type { Location } from '../schemas/common.js';
import { ClassificationSchema, type Classification, type Lifecycle } from '../schemas/classification.js';
import type {
  LifecycleOperation,
  LifecycleRule,
} from '../schemas/classification-policy.js';
import type { ClassifierPolicy } from '../schemas/scan-config.js';
import { signalId, type ClassificationSignal, type SignalAssertion } from '../schemas/classification-signal.js';
import {
  BLOCK_DIMENSIONS,
  type ClassifierBlock,
  type ClassifierContradiction,
  type ClassificationDecisionTrace,
  type LifecycleDerivation,
} from './schema.js';
import { globMatch } from './glob.js';
import { HTTP_ENDPOINT_RESOURCE_KIND } from '../graph/schema.js';

const UI_PAGE_RESOURCE_KIND = 'ui.page';

/** The resources the classifier classifies (graph resources, pre-binding). */
export interface ClassifierResourceRef {
  /** Bare resource name (the `resourceName` attribute). */
  name: string;
  /** Plane-qualified id when already derivable, else `null`. */
  id: string | null;
  /** Detector framework kind. */
  kind: string;
  /** Repo-root-relative source path. */
  source: string;
  /** Exact declaration location. */
  location: Location;
  /** Detector provenance. */
  detector: { id: string; version: string };
  /** Detector attributes (read for `classQname`/`symbol`/`plane` facts). */
  attributes: Record<string, unknown>;
}

/** Per-detector reported coverage (red-team round 3). */
export interface DetectorCoverage {
  /** Plugin id of the reporting detector. */
  detector: string;
  /** Repo-root-relative files the detector examined successfully. */
  scannedPaths: string[];
}

/** Scan knowledge used to validate closed-world proofs. */
export interface ClassifierScanInput {
  requestedPaths?: string[];
  /**
   * The discovery scope the pipeline handed the detectors
   * (`project.paths.include` minus excludes): every path a code detector
   * COULD parse. Requested paths outside it are non-code files no
   * detector consumes (README, docs, package manifests, images).
   * Optional: a host that cannot report its input set fails closed —
   * the exposure-coverage proof then keeps every requested path in
   * scope.
   */
  eligiblePaths?: string[];
  /** Paths successfully covered by the detector run (union floor). */
  scannedPaths?: string[];
  /** Per-detector coverage reports; policy coverage rules are judged
   * against THESE, never against a flattened union. */
  coverage?: DetectorCoverage[];
  /** Number of configured detectors that completed successfully. */
  configuredDetectors?: number;
  /** Number of detector contributions received by the host. */
  successfulDetectors?: number;
  /** Detector/graph findings; any in-scope finding invalidates negative proofs. */
  findings: Array<{ code: string; locations: Location[] }>;
  /** Unresolved entries; any in-scope entry invalidates negative proofs. */
  unresolved: Array<{ location: Location }>;
}
/** Everything one classification pass needs. */
export interface ClassifyResourcesInput {
  /** Resources to classify (any order; output is deterministic). */
  resources: ClassifierResourceRef[];
  /**
   * DETECTOR-channel signals (plugin output, any order). Structurally
   * NON-authoritative for suppressive dimensions: a suppressive-shaped
   * signal here is rejected with `UNAUTHORIZED_SUPPRESSIVE_SIGNAL`
   * whatever detector identity it claims — the channel, not an
   * identity string, is the trust boundary (ADR 0003 D2).
   */
  signals: ClassificationSignal[];
  /**
   * HOST-ISSUED authority channel: declarations and closed-world proofs
   * minted by the engine itself (never forwarded plugin output). This is
   * the ONLY channel that can carry suppressive intent. Direct callers
   * control both arguments in-process — the boundary the API enforces is
   * the pipeline: plugin output flows exclusively into `signals`.
   */
  authority?: ClassificationSignal[];
  /** The validated classification policy (scan roots, categories, rules). */
  policy: ClassifierPolicy;
  /** Reviewed adapter names available for binding. */
  adapters: readonly string[];
  /** Derive absent lifecycle operations only when the scan proves its scope complete. */
  deriveLifecycleDefaults?: boolean;
  /**
   * Final ids (`<plane>.<name>`) of the endpoints with an approved behavior
   * declaration: the only proof a `hidden` resource's linked endpoint can carry.
   */
  behaviorDeclaredEndpoints?: readonly string[];
  /** Findings/unresolved entries the complete-scan attestation is judged against. */
  scan: ClassifierScanInput;
}

/** One per-resource classifier outcome. */
export interface ClassificationDecision {
  /** Plane-qualified id when derivable, else `null`. */
  resourceId: string | null;
  /** Bare resource name. */
  name: string;
  /** Detector framework kind. */
  kind: string;
  /** Repo-root-relative source path (binding key; matches the graph). */
  source: string;
  /** Exact declaration location (binding key; matches the graph). */
  location: Location;
  /**
   * The effective classification (plain `Classification` fields plus
   * trace metadata), or `null` when a definitional block prevents
   * constructing one (no plane/identity, unresolved delete semantics,
   * missing adapter). Contradiction and unprovable-intent blocks KEEP
   * the conservative decision — obligations still accrue — while the
   * blocks keep the gate red.
   */
  classification: (Classification & ClassificationDecisionTrace) | null;
  /** Typed machine-actionable blocks (empty for a clean decision). */
  blocks: ClassifierBlock[];
}

/** The complete classifier result: deterministic, fully sorted. */
export interface ClassificationResult {
  schemaVersion: 1;
  /** One decision per input resource, sorted like graph resources. */
  decisions: ClassificationDecision[];
  /** Signals whose target matched no resource (stale), sorted. */
  staleTargets: ClassifierBlock[];
  /** Signals whose assertion shape contradicts their dimension, sorted. */
  invalidSignals: ClassifierBlock[];
  /**
   * Detector-channel signals with a suppressive shape, rejected by
   * CHANNEL (not by claimed identity): suppressive authority is
   * host-issued, so a plugin can never carry it, whatever `detector`
   * string it claims. Sorted; each entry blocks the gate.
   */
  unauthorizedSuppressive: ClassifierBlock[];
}

/** Stable rule ids rendered in decision traces (ADR 0003 D2). */
export const RULES = {
  exposurePositive: 'EXPOSURE_POSITIVE_SIGNAL',
  exposureInternalCertificate: 'EXPOSURE_INTERNAL_CERTIFICATE',
  exposureDefault: 'EXPOSURE_DEFAULT_USER_FACING',
  exposurePageAudience: 'EXPOSURE_PAGE_AUDIENCE',
  exposureOperationalProbe: 'EXPOSURE_OPERATIONAL_PROBE',
  lifecyclePositive: 'LIFECYCLE_POSITIVE_SIGNAL',
  lifecycleDeclaredSupported: 'LIFECYCLE_DECLARED_SUPPORTED',
  lifecyclePolicyDisabled: 'LIFECYCLE_POLICY_DISABLED',
  lifecycleClosedWorldDisabled: 'LIFECYCLE_CLOSED_WORLD_DISABLED',
  lifecycleDefault: 'LIFECYCLE_DEFAULT_ENABLED',
  deleteProvenHard: 'DELETE_SEMANTICS_PROVEN_HARD',
  deleteProvenArchive: 'DELETE_SEMANTICS_PROVEN_ARCHIVE',
  deleteOwnerRule: 'DELETE_SEMANTICS_OWNER_RULE',
  planeEvidence: 'PLANE_DETECTOR_EVIDENCE',
  lifecycleEndpointHttp: 'LIFECYCLE_ENDPOINT_HTTP',
  lifecyclePageObservation: 'LIFECYCLE_PAGE_OBSERVATION',
  identityPageRoute: 'IDENTITY_PAGE_ROUTE',
  identityEvidence: 'IDENTITY_DETECTOR_EVIDENCE',
  adapterNameMatch: 'ADAPTER_NAME_MATCH',
  orgInternalRule: 'ORGANIZATION_INTERNAL_RULE',
  orgHiddenRule: 'ORGANIZATION_HIDDEN_RULE',
} as const;

/** The four lifecycle-gated operations, in canonical order. */
const OPERATIONS = ['create', 'read', 'update', 'delete'] as const;

/** Stable source name for owner lifecycle authority minted by the host. */
const LIFECYCLE_POLICY_SOURCE = 'gateforge.policy:lifecycleRules';
/** Stable provenance prefix for lifecycle suppressions derived by the engine. */
const LIFECYCLE_DERIVATION_SOURCE = 'gateforge.core:lifecycleDerivation';
/** Stable source name for owner delete-semantics authority minted by the host. */
const DELETE_POLICY_SOURCE = 'gateforge.policy:deleteRules';

/** Location sorter (codepoint, then line, then col). */
/** Locations sorted deterministically and DEDUPLICATED: a location is a
 * set member — a detector emitting the same signal twice must not change
 * any detail text (and therefore no decision fingerprint). */
function sortLocations(locations: Location[]): Location[] {
  const seen = new Set<string>();
  const unique: Location[] = [];
  for (const location of locations) {
    const key = `${location.file}\u0000${location.line}\u0000${location.col}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(location);
  }
  return unique.sort(compareLocations);
}

/** Blocks sorted by code, then resourceId/name, then detail. */
function sortBlocks(blocks: ClassifierBlock[]): ClassifierBlock[] {
  return [...blocks].sort(
    (a, b) =>
      compareStrings(a.code, b.code) ||
      compareStrings(a.resourceId ?? '', b.resourceId ?? '') ||
      compareStrings(a.name ?? '', b.name ?? '') ||
      compareStrings(a.detail, b.detail),
  );
}

/** Contradictions sorted by dimension, then detail. */
function sortContradictions(entries: ClassifierContradiction[]): ClassifierContradiction[] {
  return [...entries].sort(
    (a, b) => compareStrings(a.dimension, b.dimension) || compareStrings(a.detail, b.detail),
  );
}

function locationText(location: Location): string {
  return `${location.file}:${String(location.line)}`;
}

/**
 * Whether a signal addresses the resource: exact plane-qualified id,
 * bare name, or symbol (matched against the resource's `classQname` or
 * `symbol` attribute). A symbol-scoped signal binds only to its own
 * class when the resource carries class identity — bare-name binding
 * then applies only to class-less resources (bare `Table()` calls), so
 * a same-named table in another module/plane never inherits another
 * tree's declaration.
 */
function signalMatchesResource(
  signal: ClassificationSignal,
  resource: ClassifierResourceRef,
  candidateIds?: ReadonlySet<string>,
): boolean {
  const target = signal.target;
  if (target.resourceId !== undefined) {
    if (resource.id !== null && target.resourceId === resource.id) return true;
    // A resource can be id-less before classification resolves its plane.
    // Exact policy targets may still bind when a detector supplied the same
    // plane evidence that will produce the final plane-qualified id.
    if (candidateIds?.has(target.resourceId) === true) return true;
  }
  // Symbol-scoped targets bind ONLY to their own class: a same-named
  // table in another module/plane (the two-declarative-base consumer
  // shape) carries a different classQname and must never inherit
  // another tree's declaration (delete semantics, identity, …).
  // Resources without class identity (bare `Table()` calls) keep the
  // bare-name binding.
  if (target.symbol !== undefined) {
    const classQname = resource.attributes['classQname'];
    const symbol = resource.attributes['symbol'];
    if (typeof classQname === 'string' || typeof symbol === 'string') {
      return classQname === target.symbol || symbol === target.symbol;
    }
    if (target.resourceName === undefined) return false;
  }
  return target.resourceName !== undefined && target.resourceName === resource.name;
}

/**
 * Computes exact plane-qualified identities available before binding. The
 * graph may have no id when plane evidence is a signal, so policy authority
 * uses these detector-provided plane candidates without falling back to a
 * bare name.
 */
function candidateResourceIds(
  resource: ClassifierResourceRef,
  signals: readonly ClassificationSignal[],
): Set<string> {
  const ids = new Set<string>();
  if (resource.id !== null) ids.add(resource.id);
  const attributePlane = resource.attributes['plane'];
  if (attributePlane === 'tenant' || attributePlane === 'master' || attributePlane === 'global') {
    ids.add(`${attributePlane}.${resource.name}`);
  }
  for (const signal of signals) {
    if (signal.dimension !== 'plane') continue;
    if (signal.target.resourceName !== resource.name) continue;
    if (signal.assertion === 'tenant' || signal.assertion === 'master' || signal.assertion === 'global') {
      ids.add(`${signal.assertion}.${resource.name}`);
    }
  }
  return ids;
}

/** Narrows a signal assertion to a boolean, when it is one. */
function assertionBoolean(assertion: SignalAssertion): boolean | null {
  return typeof assertion === 'boolean' ? assertion : null;
}

/** Narrows a signal assertion to a non-empty string, when it is one. */
function assertionString(assertion: SignalAssertion): string | null {
  return typeof assertion === 'string' ? assertion : null;
}

/** Narrows a signal assertion to a record, when it is one. */
function assertionRecord(
  assertion: SignalAssertion,
): Record<string, string | number | boolean> | null {
  if (Array.isArray(assertion) || typeof assertion !== 'object') return null;
  return assertion as Record<string, string | number | boolean>;
}

/** Reads the `{category}` payload of an internality reachability signal. */
function internalityCategory(signal: ClassificationSignal): string | null {
  const record = assertionRecord(signal.assertion);
  if (record !== null) {
    const category = record['category'];
    return typeof category === 'string' && category.length > 0 ? category : null;
  }
  return assertionString(signal.assertion);
}

/** Whether the signal positively asserts external reachability. */
function isPositiveExposure(signal: ClassificationSignal): boolean {
  return signal.basis === 'code-positive' && signal.assertion !== false;
}

/**
 * Probe segments the endpoint compiler treats as infrastructure at
 * depth <= 2. Kept in lockstep with `OPERATIONAL_PROBE_SEGMENTS` in
 * the CLI compiler — core cannot import it. `ops` is deliberately
 * absent there (business vocabulary at any depth); the rooted `/ops`
 * prefix below is the plan 2026-10-19 exception, not a segment match.
 */
const OPERATIONAL_PROBE_SEGMENTS: Record<string, true> = {
  health: true,
  healthz: true,
  ready: true,
  readyz: true,
  live: true,
  livez: true,
  drain: true,
  metrics: true,
  ping: true,
  version: true,
  info: true,
};

/**
 * Positive health/ops path mark (plan 2026-10-19 P3).
 *
 * Rooted prefixes the owner named (`/health`, `/ops`, `/metrics`)
 * and the same roots under a single `/api` prefix qualify at any
 * depth. The compiler's depth-capped probe segments and the bare
 * root also qualify, so a route the compiler already treats as a
 * probe stays in the class. A later segment spelled `health`
 * (`/admin/clients/{}/health`, `/api/v1/payment-dashboard/health`)
 * does not.
 */
function isHealthOpsPath(canonicalPath: string): boolean {
  if (canonicalPath === '/') return true;
  const roots = ['/health', '/ops', '/metrics', '/api/health', '/api/ops', '/api/metrics'];
  for (const root of roots) {
    if (canonicalPath === root || canonicalPath.startsWith(`${root}/`)) return true;
  }
  const segments = canonicalPath.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.length > 2) return false;
  return segments.some((segment) => OPERATIONAL_PROBE_SEGMENTS[segment.toLowerCase()] === true);
}

/**
 * The operational-endpoint class (plan §6 "Health/operations", ADR 0004
 * D5, widened by plan 2026-10-19 P3).
 *
 * An `http.endpoint` with NO linked business resource qualifies when
 * the classifier positively marks it health/ops: capabilities include
 * `health-operations`, or `canonicalPath` is a health/ops probe
 * (`/health/*`, `/ops/*`, `/metrics`, the same roots under `/api`, the compiler's depth-capped
 * probe segments, or `/`). Extra transport capabilities (crud-create,
 * file-transfer, workflow-command, and any other composed capability)
 * do not disqualify. A business link, or any unmarked route, fails
 * closed. Positive marks only — never absence-as-internal.
 */
export function isPositivelyClassifiedHealthOperations(resource: {
  kind: string;
  attributes: Record<string, unknown>;
}): boolean {
  if (resource.kind !== HTTP_ENDPOINT_RESOURCE_KIND) return false;
  const linked = resource.attributes['linkedResourceName'];
  if (typeof linked === 'string' && linked.length > 0) return false;
  const capabilities = resource.attributes['capabilities'];
  if (Array.isArray(capabilities) && capabilities.includes('health-operations')) return true;
  const path = resource.attributes['canonicalPath'];
  return typeof path === 'string' && isHealthOpsPath(path);
}

/**
 * Whether the complete-scan attestation holds (ADR 0003 D4): the policy
 * declares scan roots, and no finding or unresolved entry falls inside
 * the attested scope. One shared judgment per run — the scope is the
 * union of the configured roots, so a hole anywhere in the attested
 * range invalidates every closed-world proof in this run.
 */
function completeScanHolds(
  policy: ClassifierPolicy,
  scan: ClassifierScanInput,
  relevantPaths?: readonly string[],
  relevantDetector?: string,
): boolean {
  if (
    policy.scanRoots.length === 0 ||
    (relevantDetector === undefined &&
      scan.configuredDetectors !== undefined &&
      scan.successfulDetectors !== undefined &&
      scan.successfulDetectors !== scan.configuredDetectors)
  ) {
    return false;
  }
  const requested = scan.requestedPaths ?? [];
  if (requested.length === 0) {
    return false;
  }
  if (relevantPaths !== undefined) {
    const requestedSet = new Set(requested);
    if (relevantPaths.some((path) => !requestedSet.has(path))) return false;
  }
  // Coverage rules (red-team round 3): per-detector, per-file — never a
  // flattened union. Declaring NO rules means no scan is provably
  // complete: closed-world proofs stay unavailable (fail closed).
  const rules = (policy.coverage ?? []).filter(
    (rule) => relevantDetector === undefined || rule.detector === relevantDetector,
  );
  if (rules.length === 0) return false;
  for (const rule of rules) {
    const report = scan.coverage?.find((entry) => entry.detector === rule.detector);
    // The rule's detector must be configured AND must have reported
    // coverage; a missing report is a hole, not an empty pass.
    if (report === undefined) return false;
    const seen = new Set(report.scannedPaths);
    for (const path of requested) {
      const applicable = rule.appliesTo.some((pattern) => globMatch(path, pattern));
      if (applicable && !seen.has(path)) return false;
    }
  }
  // Coverage gaps (red-team round 4): every requested file must be
  // applicable to at least one rule. A resource-scoped proof checks only
  // files applicable to its selected detector; unrelated language roots do
  // not become holes in that resource's proof. (a, 2026-10-20): the
  // RUN-WIDE branch (no selected detector) counts only files a detector
  // can READ — requested paths inside the pipeline-reported detector
  // input set (`eligiblePaths`), exactly the scoping
  // `exposureCoverageHolds` below applies — so unruled non-code files
  // inside `scanRoots` (README, lock files, images) are not "coverage
  // gaps" and the run can attest a complete scan. Fail-closed is
  // untouched: with no reported input set every requested path stays in
  // scope, and a detector-eligible file no rule claims is still a hole.
  let coveredScope: readonly string[];
  if (relevantDetector !== undefined) {
    coveredScope = requested.filter((path) =>
      rules.some((rule) => rule.appliesTo.some((pattern) => globMatch(path, pattern))),
    );
  } else if (scan.eligiblePaths === undefined) {
    // No reported detector input set: nothing is known to be non-code,
    // so every requested path stays in scope (fail closed).
    coveredScope = requested;
  } else {
    const eligibleSet = new Set(scan.eligiblePaths);
    coveredScope = requested.filter((path) => eligibleSet.has(path));
  }
  if (
    relevantPaths !== undefined &&
    relevantPaths.some(
      (path) => !rules.some((rule) => rule.appliesTo.some((pattern) => globMatch(path, pattern))),
    )
  ) {
    return false;
  }
  for (const path of coveredScope) {
    const covered = rules.some((rule) => rule.appliesTo.some((pattern) => globMatch(path, pattern)));
    if (!covered) return false;
  }
  for (const finding of scan.findings) {
    for (const location of finding.locations) {
      if (
        relevantPaths === undefined
          ? pathInRoots(location.file, policy)
          : relevantPaths.includes(location.file)
      ) return false;
    }
  }
  for (const entry of scan.unresolved) {
    if (
      relevantPaths === undefined
        ? pathInRoots(entry.location.file, policy)
        : relevantPaths.includes(entry.location.file)
    ) return false;
  }
  return true;
}

/**
 * Whether EXPOSURE-negative coverage holds (red-team round 6) for the
 * RUN: every requested file a code detector COULD parse must be covered
 * by an EXHAUSTIVE `exposure.*` capability rule whose detector reported
 * the file. Reading a file with a non-exhaustive (regex) detector proves
 * nothing about the ABSENCE of exposure — so without an explicitly
 * declared exhaustive exposure authority, the internality certificate is
 * unavailable for the scope. The check is run-wide, never per resource:
 * a table is exposed (if at all) from OTHER files — route handlers, API
 * modules — so scoping the negative proof to the model's own source
 * would certify 'internal' while exactly the files that could refute it
 * went unchecked. The scope is derived generically from the scan input:
 * requested paths inside the pipeline-reported detector input set
 * (`eligiblePaths`), excluding only non-code files no detector consumes
 * (README, docs, package manifests, images) — never a hard-coded
 * extension list. Fail-closed is untouched: with no reported input set
 * every requested path stays in scope, and an eligible path that no
 * exhaustive rule claims, or that the granting rule's detector did not
 * report scanning, is still a hole.
 */
function exposureCoverageHolds(policy: ClassifierPolicy, scan: ClassifierScanInput): boolean {
  const rules = (policy.coverage ?? []).filter(
    (rule) => rule.capability.startsWith('exposure.') && rule.exhaustive === true,
  );
  if (rules.length === 0) return false;
  const requested = scan.requestedPaths ?? [];
  if (requested.length === 0) return false;
  let eligible: readonly string[];
  if (scan.eligiblePaths === undefined) {
    // No reported detector input set: nothing is known to be non-code,
    // so every requested path stays in scope (fail closed).
    eligible = requested;
  } else {
    const eligibleSet = new Set(scan.eligiblePaths);
    eligible = requested.filter((path) => eligibleSet.has(path));
  }
  if (eligible.length === 0) return false;
  for (const path of eligible) {
    const granting = rules.filter((rule) => rule.appliesTo.some((pattern) => globMatch(path, pattern)));
    if (granting.length === 0) return false;
    const covered = granting.some((rule) =>
      scan.coverage
        ?.filter((report) => report.detector === rule.detector)
        .some((report) => report.scannedPaths.includes(path)),
    );
    if (!covered) return false;
  }
  return true;
}

/** Whether a repo-root-relative path falls inside ANY configured scan root. */
function pathInRoots(path: string, policy: ClassifierPolicy): boolean {
  for (const root of policy.scanRoots) {
    if (globMatch(path, root)) return true;
  }
  return false;
}

/** Fingerprint input: everything the decision deterministically depends on. */
function decisionFingerprint(input: {
  resourceId: string | null;
  name: string;
  kind: string;
  classification: Classification;
  rules: string[];
  defaultsApplied: string[];
  signalIds: string[];
  detectors: string[];
  contradictions: ClassifierContradiction[];
}): string {
  return sha256Canonical({
    target: input.resourceId ?? input.name,
    kind: input.kind,
    classification: input.classification as unknown as JsonValue,
    rules: [...input.rules].sort(compareStrings),
    defaultsApplied: [...input.defaultsApplied].sort(compareStrings),
    signalIds: [...input.signalIds].sort(compareStrings),
    detectors: [...input.detectors].sort(compareStrings),
    contradictions: input.contradictions as unknown as JsonValue,
  });
}

/**
 * Validates a DETECTOR-channel reachability signal (internality,
 * code-positive) against the trusted entry-point registry and the scan's
 * coverage knowledge. Returns a single-cause rejection reason, or null
 * when the signal is admissible for certificate use.
 */
function reachabilityRejection(
  signal: ClassificationSignal,
  trustedEntries: ClassifierPolicy['trustedInternalEntryPoints'],
  scan: ClassifierScanInput,
): string | null {
  const category = internalityCategory(signal);
  if (category === null) return 'the signal asserts no entry-point category';
  const entry = trustedEntries.find((candidate) => candidate.category === category);
  if (entry === undefined) {
    return `category '${category}' is not a trusted internal entry point`;
  }
  if (entry.detector === undefined) {
    return (
      `category '${category}' declares no trusted detector; reachability must be ` +
      'asserted by a bundled detector bound in classification-policy'
    );
  }
  if (signal.detector.id !== entry.detector) {
    return (
      `category '${category}' trusts detector '${entry.detector}' but the signal claims ` +
      `'${signal.detector.id}'`
    );
  }
  const report = scan.coverage?.find((candidate) => candidate.detector === entry.detector);
  if (report === undefined) {
    return `trusted detector '${entry.detector}' reported no coverage`;
  }
  if (!report.scannedPaths.includes(signal.location.file)) {
    return (
      `the signal's location '${signal.location.file}' is not in trusted detector ` +
      `'${entry.detector}' reported coverage`
    );
  }
  if (scan.requestedPaths !== undefined && scan.requestedPaths.length > 0) {
    if (!scan.requestedPaths.includes(signal.location.file)) {
      return `the signal's location '${signal.location.file}' was never requested for scanning`;
    }
  }
  return null;
}

/**
 * Whether a signal's dimension/basis combination is SUPPRESSIVE — it can
 * only ever remove obligations or disable operations. Such signals are
 * authoritative exclusively through the host-owned `authority` channel:
 * on the detector channel they are rejected by CHANNEL, whatever
 * detector identity they claim.
 */
function isSuppressiveShape(signal: ClassificationSignal): boolean {
  if (signal.dimension === 'internality') {
    return signal.basis === 'declaration' || signal.basis === 'organization-policy';
  }
  return (
    (signal.dimension === 'lifecycle.create' ||
      signal.dimension === 'lifecycle.read' ||
      signal.dimension === 'lifecycle.update' ||
      signal.dimension === 'lifecycle.delete') &&
    signal.basis === 'code-negative-closed-world'
  );
}

/**
 * Whether an AUTHORITY-channel declaration names a configured source
 * (a `declarations` value, or an explicit `gateforge.declaration:<key>`
 * reference to a configured key). The channel carries the authority; the
 * configured source keeps the organization in control of the syntax.
 */
function isConfiguredDeclarationSource(
  signal: ClassificationSignal,
  policy: ClassifierPolicy,
): boolean {
  if (Object.values(policy.declarations).includes(signal.source)) return true;
  if (signal.source.startsWith('gateforge.declaration:')) {
    const key = signal.source.slice('gateforge.declaration:'.length);
    return Object.prototype.hasOwnProperty.call(policy.declarations, key);
  }
  return false;
}

/** Returns owner lifecycle rules for one exact, resolved resource identity. */
function lifecycleRulesFor(
  policy: ClassifierPolicy,
  resource: ClassifierResourceRef,
  plane: 'tenant' | 'master' | 'global',
  operation: LifecycleOperation,
): LifecycleRule[] {
  const resourceId = `${plane}.${resource.name}`;
  return (policy.lifecycleRules ?? []).filter(
    (rule) => rule.match.resourceId === resourceId && rule.disable.includes(operation),
  );
}

/** Human-readable owner reasons for one lifecycle policy decision. */
function lifecycleRuleReasons(rules: readonly LifecycleRule[]): string[] {
  return [...new Set(rules.map((rule) => rule.reason))].sort(compareStrings);
}

/**
 * Explains the stable reason codes used by lifecycle derivation reports.
 *
 * Args:
 *   reason: the detector fact that made an operation unavailable.
 *
 * Returns:
 *   string: a concise human-readable explanation.
 */
function lifecycleDerivationDetail(reason: LifecycleDerivation['reason']): string {
  switch (reason) {
    case 'no-read-route':
      return 'No linked GET or HEAD route was detected.';
    case 'no-updateable-fields':
      return 'The model declares no updateable fields.';
    case 'no-delete-route-or-method':
      return 'No linked DELETE route or positive delete-method signal was detected.';
  }
}

/**
 * Mints host-owned negative lifecycle facts from complete model and route evidence.
 *
 * Args:
 *   resources: graph resources, including compiled HTTP endpoints.
 *   signals: detector signals used to preserve positive operation evidence.
 *   policy: validated policy used to preserve explicit lifecycle rules.
 *
 * Returns:
 *   ClassificationSignal[]: sorted closed-world suppressions for operations
 *   the complete detector facts show cannot be performed.
 */
function deriveLifecycleSignals(
  resources: readonly ClassifierResourceRef[],
  signals: readonly ClassificationSignal[],
  policy: ClassifierPolicy,
): ClassificationSignal[] {
  const derived: ClassificationSignal[] = [];
  const operations = ['read', 'update', 'delete'] as const;
  for (const resource of resources) {
    if (resource.kind === HTTP_ENDPOINT_RESOURCE_KIND) continue;
    for (const operation of operations) {
      const dimension = `lifecycle.${operation}` as const;
      const positive = signals.some((signal) => {
        if (signal.dimension !== dimension || assertionBoolean(signal.assertion) !== true) return false;
        const targetId = signal.target.resourceId;
        return (
          signal.target.resourceName === resource.name ||
          targetId === resource.id ||
          targetId === resource.name ||
          (targetId !== undefined && targetId.endsWith(`.${resource.name}`))
        );
      });
      const ownerRule = (policy.lifecycleRules ?? []).some(
        (rule) =>
          rule.disable.includes(operation) &&
          rule.match.resourceId.endsWith(`.${resource.name}`),
      );
      if (positive || ownerRule) continue;

      const routeExists = resources.some((endpoint) => {
        if (endpoint.kind !== HTTP_ENDPOINT_RESOURCE_KIND) return false;
        if (endpoint.attributes['linkedResourceName'] !== resource.name) return false;
        const method = endpoint.attributes['method'];
        const capabilities = endpoint.attributes['capabilities'];
        if (
          operation === 'read' &&
          (method === 'GET' || method === 'HEAD' ||
            (Array.isArray(capabilities) && capabilities.includes('crud-read')))
        ) return true;
        if (
          operation === 'update' &&
          (method === 'PUT' || method === 'PATCH' ||
            (Array.isArray(capabilities) && capabilities.includes('crud-update')))
        ) return true;
        return (
          operation === 'delete' &&
          (method === 'DELETE' ||
            (Array.isArray(capabilities) &&
              (capabilities.includes('crud-delete') || capabilities.includes('crud-archive'))))
        );
      });
      if (routeExists) continue;

      let reason: LifecycleDerivation['reason'] | null = null;
      if (
        operation === 'update' &&
        Array.isArray(resource.attributes['updateableFields']) &&
        resource.attributes['updateableFields'].length === 0
      ) {
        reason = 'no-updateable-fields';
      } else if (operation === 'read') {
        reason = 'no-read-route';
      } else if (operation === 'delete') {
        reason = 'no-delete-route-or-method';
      }
      if (reason === null) continue;

      derived.push({
        schemaVersion: 1,
        target: { resourceName: resource.name },
        dimension,
        assertion: false,
        basis: 'code-negative-closed-world',
        source: `${LIFECYCLE_DERIVATION_SOURCE}:${reason}`,
        location: resource.location,
        detector: { id: 'gateforge.core', version: '1' },
      });
    }
  }
  return derived.sort((a, b) => compareStrings(signalId(a), signalId(b)));
}

/**
 * Classifies every resource through the deterministic lattice (ADR 0003 D2).
 *
 * Args:
 *   input: resources, detector signals, host-issued authority signals,
 *   policy, adapters, and scan knowledge.
 *
 * Returns:
 *   ClassificationResult: one decision (or typed blocks) per resource,
 *   plus document-level stale/invalid/unauthorized-signal blocks — all
 *   sorted.
 */
export function classifyResources(input: ClassifyResourcesInput): ClassificationResult {
  const staleTargets: ClassifierBlock[] = [];
  const invalidSignals: ClassifierBlock[] = [];
  const unauthorizedSuppressive: ClassifierBlock[] = [];
  const pluginSignals = [...input.signals].sort((a, b) => compareStrings(signalId(a), signalId(b)));
  const scanComplete = completeScanHolds(input.policy, input.scan);
  const derivedSignals =
    input.deriveLifecycleDefaults && scanComplete
      ? deriveLifecycleSignals(input.resources, pluginSignals, input.policy)
      : [];
  const authoritySignals = [...(input.authority ?? []), ...derivedSignals].sort((a, b) =>
    compareStrings(signalId(a), signalId(b)),
  );
  const trustedEntries = input.policy.trustedInternalEntryPoints;

  // Document-level signal hygiene first: stale targets, dimension/
  // assertion shape mismatches, and CHANNEL violations are typed blocks,
  // never silent drops.
  const byResource: ClassificationSignal[][] = input.resources.map(() => []);
  const authorityByResource: ClassificationSignal[][] = input.resources.map(() => []);
  const candidateIds = input.resources.map((resource) =>
    candidateResourceIds(resource, [...pluginSignals, ...authoritySignals]),
  );
  const route = (
    signal: ClassificationSignal,
    channel: 'detector' | 'authority',
    matched: boolean,
    index: number[],
  ): void => {
    if (!matched) {
      staleTargets.push({
        code: 'STALE_SIGNAL_TARGET',
        resourceId: signal.target.resourceId ?? null,
        name: signal.target.resourceName ?? null,
        detail:
          `signal from ${signal.source} (${signal.dimension}) targets ` +
          `${describeTarget(signal)} which matches no discovered resource; ` +
          'the resource was removed, renamed, or the signal predates it',
        locations: [signal.location],
      });
      return;
    }
    const shapeError = assertionShapeError(signal);
    if (shapeError !== null) {
      invalidSignals.push({
        code: 'INVALID_SIGNAL',
        resourceId: null,
        name: null,
        detail: `signal from ${signal.source} (${signal.dimension}): ${shapeError}`,
        locations: [signal.location],
      });
      return;
    }
    for (const i of index) (channel === 'authority' ? authorityByResource : byResource)[i]?.push(signal);
  };
  for (const signal of pluginSignals) {
    if (signal.dimension === 'internality' && signal.basis === 'code-positive') {
      // Reachability is LOAD-BEARING for the internality certificate —
      // suppressive in effect (red-team round 5). Accept it only from the
      // category's declared trusted detector, only at a location that
      // detector's own coverage report includes and that was requested.
      const rejection = reachabilityRejection(signal, trustedEntries, input.scan);
      if (rejection !== null) {
        unauthorizedSuppressive.push({
          code: 'UNAUTHORIZED_SUPPRESSIVE_SIGNAL',
          resourceId: null,
          name: null,
          detail:
            `reachability signal from ${signal.source} (${signal.detector.id}@` +
            `${signal.detector.version}) asserting category '${internalityCategory(signal) ?? '<unknown>'}' ` +
            `was rejected: ${rejection}; the certificate can only use reachability ` +
            'asserted by the category\'s declared trusted detector over files it actually examined',
          locations: [signal.location],
        });
        continue;
      }
    }
    if (isSuppressiveShape(signal)) {
      // Channel violation: the detector channel can never carry
      // suppressive intent. Fail LOUD — the attempt blocks the gate.
      unauthorizedSuppressive.push({
        code: 'UNAUTHORIZED_SUPPRESSIVE_SIGNAL',
        resourceId: null,
        name: null,
        detail:
          `signal from ${signal.source} (${signal.dimension}, ${signal.basis}) arrived on the ` +
          'detector channel claiming ' +
          `${signal.detector.id}@${signal.detector.version}; suppressive authority ` +
          '(internality declarations, closed-world lifecycle proofs) is host-issued only — ' +
          'mint it through the engine (source declarations / policy), never via plugin output',
        locations: [signal.location],
      });
      continue;
    }
    const matched: number[] = [];
    for (let i = 0; i < input.resources.length; i++) {
      const resource = input.resources[i];
      if (resource === undefined) continue;
      if (signalMatchesResource(signal, resource, candidateIds[i])) matched.push(i);
    }
    route(signal, 'detector', matched.length > 0, matched);
  }
  for (const signal of authoritySignals) {
    const matched: number[] = [];
    for (let i = 0; i < input.resources.length; i++) {
      const resource = input.resources[i];
      if (resource === undefined) continue;
      if (signalMatchesResource(signal, resource, candidateIds[i])) matched.push(i);
    }
    route(signal, 'authority', matched.length > 0, matched);
  }

  const exposureComplete = exposureCoverageHolds(input.policy, input.scan);
  const trustedCategories = new Set(
    input.policy.trustedInternalEntryPoints.map((entry) => entry.category),
  );
  const ctx: ClassifyContext = {
    policy: input.policy,
    scan: input.scan,
    adapters: input.adapters,
    scanComplete,
    exposureComplete,
    trustedCategories,
    trustedEntries,
    behaviorDeclared: new Set(input.behaviorDeclaredEndpoints),
    resources: input.resources,
    signals: [...pluginSignals, ...authoritySignals],
  };
  const pools = input.resources.map((_, index) => ({
    plugin: byResource[index] ?? [],
    authority: authorityByResource[index] ?? [],
  }));
  const decisions: ClassificationDecision[] = input.resources.map((resource, index) =>
    classifyOne(resource, pools[index] ?? { plugin: [], authority: [] }, ctx),
  );
  resolveEndpointPlanes(input.resources, decisions, pools, ctx);
  // A hidden proof is keyed by the endpoint's FINAL id, which an endpoint
  // without a detector plane only has now (the binding formula). One pass,
  // never chained: a hidden resource's plane does not depend on its proof,
  // so the planes resolved above stay valid.
  const boundRefs = input.resources.map((ref, index) => {
    const plane = decisions[index]?.classification?.plane;
    if (ref.kind !== HTTP_ENDPOINT_RESOURCE_KIND || ref.id !== null || plane === undefined) return ref;
    return { ...ref, id: `${plane}.${ref.name}` };
  });
  if (boundRefs.some((ref, index) => ref !== input.resources[index])) {
    const boundCtx = { ...ctx, resources: boundRefs };
    input.resources.forEach((resource, index) => {
      // An endpoint's own pool lacks the plane derived above; its decision stays.
      if (resource.kind === HTTP_ENDPOINT_RESOURCE_KIND) return;
      if (decisions[index]?.classification?.exposure !== 'hidden') return;
      decisions[index] = classifyOne(resource, pools[index] ?? { plugin: [], authority: [] }, boundCtx);
    });
  }

  return {
    schemaVersion: 1,
    decisions: sortDecisions(decisions),
    staleTargets: sortBlocks(staleTargets),
    invalidSignals: sortBlocks(invalidSignals),
    unauthorizedSuppressive: sortBlocks(unauthorizedSuppressive),
  };
}

/**
 * Endpoint plane inheritance (ADR 0004 D5): an `http.endpoint` resource
 * whose plane stayed unresolved inherits the plane of exactly one linked
 * business resource with a resolved plane; operational endpoints
 * (capability `health-operations`, no business link) resolve to
 * `global`. Derivation is engine-issued (authority channel) and runs as
 * ONE deterministic pass — never chained endpoint-to-endpoint, never
 * guessed when the link is ambiguous.
 */
function resolveEndpointPlanes(
  resources: readonly ClassifierResourceRef[],
  decisions: ClassificationDecision[],
  pools: ReadonlyArray<{ plugin: ClassificationSignal[]; authority: ClassificationSignal[] }>,
  ctx: ClassifyContext,
): void {
  const decisionsByName = new Map<string, ClassificationDecision[]>();
  for (const decision of decisions) {
    const list = decisionsByName.get(decision.name);
    if (list !== undefined) list.push(decision);
    else decisionsByName.set(decision.name, [decision]);
  }
  for (let index = 0; index < decisions.length; index += 1) {
    const resource = resources[index];
    const decision = decisions[index];
    if (resource === undefined || decision === undefined) continue;
    if (resource.kind !== HTTP_ENDPOINT_RESOURCE_KIND) continue;
    if (decision.classification !== null) continue;
    if (!decision.blocks.some((block) => block.code === 'PLANE_UNRESOLVED')) continue;

    let plane: 'tenant' | 'master' | 'global' | null = null;
    let derivedFrom: string | null = null;
    const linkedName = resource.attributes['linkedResourceName'];
    if (typeof linkedName === 'string' && linkedName.length > 0) {
      const linkedDecisions = decisionsByName.get(linkedName) ?? [];
      const resolvedPlanes = new Set<string>();
      for (const linked of linkedDecisions) {
        // Never chain through another endpoint; only business decisions count.
        if (linked.kind === HTTP_ENDPOINT_RESOURCE_KIND) continue;
        if (linked.classification !== null) resolvedPlanes.add(linked.classification.plane);
      }
      if (resolvedPlanes.size === 1) {
        const only = [...resolvedPlanes][0] as 'tenant' | 'master' | 'global' | undefined;
        if (only !== undefined) {
          plane = only;
          derivedFrom = 'linked-resource';
        }
      }
    }
    if (plane === null) {
      const capabilities = resource.attributes['capabilities'];
      const healthOperational =
        Array.isArray(capabilities) &&
        capabilities.includes('health-operations') &&
        typeof linkedName !== 'string';
      if (healthOperational) {
        plane = 'global';
        derivedFrom = 'operational';
      }
    }
    if (plane === null || derivedFrom === null) continue;

    const derived: ClassificationSignal = {
      schemaVersion: 1,
      target: { resourceName: resource.name },
      dimension: 'plane',
      assertion: plane,
      basis: 'declaration',
      source: `gateforge.endpoint-compiler:${derivedFrom}`,
      location: resource.location,
      detector: { id: 'gateforge.endpoint-compiler', version: '1' },
    };
    const pool = pools[index];
    decisions[index] = classifyOne(
      resource,
      {
        plugin: pool?.plugin ?? [],
        authority: [...(pool?.authority ?? []), derived],
      },
      ctx,
    );
  }
}

/** Renders a signal target for diagnostics. */
function describeTarget(signal: ClassificationSignal): string {
  const target = signal.target;
  if (target.resourceId !== undefined) return `id '${target.resourceId}'`;
  if (target.resourceName !== undefined) return `name '${target.resourceName}'`;
  if (target.symbol !== undefined) return `symbol '${target.symbol}'`;
  return '<unaddressed>';
}

/**
 * Cross-field assertion validation (the zod schema is per-field): each
 * dimension accepts only the assertion shapes its lattice rules read.
 * Returns a single-cause error string, or null when the signal is
 * well-formed for its dimension.
 */
function assertionShapeError(signal: ClassificationSignal): string | null {
  const assertion = signal.assertion;
  switch (signal.dimension) {
    case 'exposure':
    case 'lifecycle.create':
    case 'lifecycle.read':
    case 'lifecycle.update':
    case 'lifecycle.delete':
      if (typeof assertion !== 'boolean' && typeof assertion !== 'string') {
        return 'assertion must be a boolean or a channel string';
      }
      return null;
    case 'plane':
      if (!(assertion === 'tenant' || assertion === 'master' || assertion === 'global')) {
        return "assertion must be one of: 'tenant', 'master', 'global'";
      }
      return null;
    case 'identity':
      if (!Array.isArray(assertion)) {
        return 'assertion must be the ordered primary-key column list';
      }
      return null;
    case 'delete-semantics':
      if (!(assertion === 'hard' || assertion === 'archive')) {
        return "assertion must be 'hard' or 'archive'";
      }
      return null;
    case 'archive-state':
      if (Array.isArray(assertion) || typeof assertion !== 'object') {
        return 'assertion must be the owner-owned archived field-value record';
      }
      return null;
    case 'internality':
    case 'adapter-binding':
      return null; // free-form: boolean intent, category string/record, adapter name
    default:
      return null;
  }
}
/** Context one resource is classified within. */
interface ClassifyContext {
  policy: ClassifierPolicy;
  scan: ClassifierScanInput;
  adapters: readonly string[];
  scanComplete: boolean;
  /** Exhaustive exposure-capability coverage holds (round 6). */
  exposureComplete: boolean;
  trustedCategories: ReadonlySet<string>;
  trustedEntries: ClassifierPolicy['trustedInternalEntryPoints'];
  /** Final endpoint ids with an approved behavior declaration (hidden proof). */
  behaviorDeclared: ReadonlySet<string>;
  /**
   * The pass's full resource list and merged signal pool (plan
   * 20261028_1945 D): the hidden-resource completeness rule resolves
   * endpoint→resource `adapter-binding` links, whose signals route to
   * the ENDPOINT's pool — a pool one resource never sees alone.
   */
  resources: readonly ClassifierResourceRef[];
  signals: readonly ClassificationSignal[];
}

/** Sorts decisions like graph resources: id-bearing first, then by name. */
function sortDecisions(decisions: ClassificationDecision[]): ClassificationDecision[] {
  return [...decisions].sort((a, b) => {
    if (a.resourceId !== null && b.resourceId !== null) {
      const byId = compareStrings(a.resourceId, b.resourceId);
      if (byId !== 0) return byId;
    }
    if (a.resourceId !== null) return -1;
    if (b.resourceId !== null) return 1;
    return compareStrings(a.name, b.name);
  });
}

/**
 * Runs the lattice for one resource. See ADR 0003 D2 for the normative
 * rule order; every failure mode lands in `blocks` with a single-cause
 * detail — nothing is guessed and nothing silently disappears.
 *
 * The channel pool separates DETECTOR-origin signals (structurally
 * non-suppressive; document-level hygiene already rejected violations)
 * from HOST-ISSUED authority signals (the only source of internality
 * declarations and closed-world lifecycle proofs).
 */
function classifyOne(
  resource: ClassifierResourceRef,
  pool: { plugin: ClassificationSignal[]; authority: ClassificationSignal[] },
  ctx: ClassifyContext,
): ClassificationDecision {
  // Non-suppressive reads (exposure, plane, identity, semantics,
  // reachability, additive declarations) see both channels merged;
  // suppressive reads use `pool.authority` exclusively.
  const signals: ClassificationSignal[] = [...pool.plugin, ...pool.authority];
  const blocks: ClassifierBlock[] = [];
  const contradictions: ClassifierContradiction[] = [];
  const rules: string[] = [];
  const defaultsApplied: string[] = [];
  const contributing: ClassificationSignal[] = [];
  const lifecycleDerivation: LifecycleDerivation[] = [];
  const contribute = (...signalList: ClassificationSignal[]): void => {
    contributing.push(...signalList);
  };

  // -- Plane ----------------------------------------------------------------
  const planeCandidates = new Set<string>();
  const attributePlane = resource.attributes['plane'];
  if (
    resource.kind === UI_PAGE_RESOURCE_KIND &&
    (typeof resource.attributes['audience'] !== 'string' ||
      resource.attributes['audience'] === '' ||
      resource.attributes['audience'] === 'unknown')
  ) {
    return blocked(resource, [planeUnresolvedBlock(resource, 'page audience is unresolved by pages.audiences')]);
  }
  if (attributePlane === 'tenant' || attributePlane === 'master' || attributePlane === 'global') {
    planeCandidates.add(attributePlane);
  }
  const planeSignals = signals.filter(
    (s) => s.dimension === 'plane' && typeof s.assertion === 'string',
  );
  for (const signal of planeSignals) planeCandidates.add(signal.assertion as string);
  let plane: 'tenant' | 'master' | 'global';
  if (planeCandidates.size === 1) {
    const value = [...planeCandidates][0] as string | undefined;
    if (value === undefined) {
      return blocked(resource, [planeUnresolvedBlock(resource, 'no plane evidence')]);
    }
    plane = value as 'tenant' | 'master' | 'global';
    rules.push(RULES.planeEvidence);
    contribute(...planeSignals);
  } else if (planeCandidates.size === 0) {
    return blocked(resource, [
      planeUnresolvedBlock(
        resource,
        'no plane evidence (no plane signal and no detector plane attribute); ' +
          'identity normalization never guesses across tenant/master/global',
      ),
    ]);
  } else {
    // The mirrored operational `global` assertion: the endpoint
    // compiler mirrors the operational rule's `global` for a
    // health-operations probe when a config rule contradicts it
    // (source `gateforge.endpoint-compiler:operational`). The
    // contradiction is then answerable by the probe rule itself,
    // so the detail says so and names where to answer.
    const operationalMirror = planeSignals.find(
      (s) =>
        s.assertion === 'global' &&
        s.source === 'gateforge.endpoint-compiler:operational',
    );
    return blocked(resource, [
      {
        code: 'PLANE_CONTRADICTION',
        resourceId: resource.id,
        name: resource.name,
        detail:
          `resource '${resource.name}' has ${planeCandidates.size} conflicting plane assertions ` +
          `(${[...planeCandidates].sort(compareStrings).join(', ')}); ` +
          'add or remove plane evidence until one plane remains' +
          (operationalMirror !== undefined
            ? ` — health/readiness probes are global on their own: answer global for '${operationalMirror.location.file}' if none of its routes serves business data, or move the probes to their own router file`
            : ''),
        locations: sortLocations(planeSignals.map((s) => s.location)),
      },
    ]);
  }

  // -- Identity (ordered primary key) ---------------------------------------
  const identitySignals = signals.filter(
    (s) => s.dimension === 'identity' && Array.isArray(s.assertion),
  );
  const identityKeys = new Set<string>();
  for (const signal of identitySignals) {
    identityKeys.add(joinKeys(signal.assertion as string[]));
  }
  let primaryKey: string[];
  if (resource.kind === UI_PAGE_RESOURCE_KIND) {
    primaryKey = ['path'];
    rules.push(RULES.identityPageRoute);
  } else if (identityKeys.size === 1) {
    const only = [...identityKeys][0] as string;
    primaryKey = splitKeys(only);
    rules.push(RULES.identityEvidence);
    contribute(...identitySignals);
  } else if (identityKeys.size === 0) {
    return blocked(resource, [
      identityUnresolvedBlock(
        resource,
        'no primary-key evidence (no identity signal); the key is never defaulted to `id`',
      ),
    ]);
  } else {
    const distinct = [...identityKeys].map(splitKeys);
    return blocked(resource, [
      {
        code: 'IDENTITY_CONTRADICTION',
        resourceId: resource.id,
        name: resource.name,
        detail:
          `resource '${resource.name}' has ${distinct.length} conflicting primary-key assertions ` +
          `(${distinct.map((keys) => keys.join('+')).sort(compareStrings).join(' vs ')}); ` +
          'the ordered key is never guessed',
        locations: sortLocations(identitySignals.map((s) => s.location)),
      },
    ]);
  }

  // -- Exposure --------------------------------------------------------------
  const positiveExposure = signals.filter((s) => s.dimension === 'exposure' && isPositiveExposure(s));
  const positiveLifecycle = signals.filter(
    (s) =>
      (s.dimension === 'lifecycle.create' ||
        s.dimension === 'lifecycle.read' ||
        s.dimension === 'lifecycle.update' ||
        s.dimension === 'lifecycle.delete') &&
      s.basis === 'code-positive' &&
      assertionBoolean(s.assertion) === true,
  );
  const internalDeclarations = pool.authority.filter(
    (s) =>
      s.dimension === 'internality' &&
      (s.basis === 'declaration' || s.basis === 'organization-policy') &&
      isConfiguredDeclarationSource(s, ctx.policy) &&
      assertionBoolean(s.assertion) !== false,
  );
  const matchedInternalRules = ctx.policy.internalRules.filter(
    (rule) =>
      (rule.match.resourceName === undefined || globMatch(resource.name, rule.match.resourceName)) &&
      (rule.match.resourceKind === undefined || rule.match.resourceKind === resource.kind),
  );
  const hasInternalIntent = internalDeclarations.length > 0 || matchedInternalRules.length > 0;

  // Hidden rules (plan 20261028_1945 D) match exactly like internal rules
  // (same shape) but are a SEPARATE intent: they never feed the
  // internality certificate and never silence a positive read exposure.
  const matchedHiddenRules = (ctx.policy.hiddenRules ?? []).filter(
    (rule) =>
      (rule.match.resourceName === undefined || globMatch(resource.name, rule.match.resourceName)) &&
      (rule.match.resourceKind === undefined || rule.match.resourceKind === resource.kind),
  );
  // Plane-qualified ids of linked endpoints whose behavior proof passed;
  // non-empty exactly when a `hidden` decision is proven complete.
  const hiddenProvenThrough: string[] = [];

  let exposure: 'user-facing' | 'internal' | 'hidden';
  if (resource.kind === UI_PAGE_RESOURCE_KIND) {
    exposure = 'user-facing';
    rules.push(RULES.exposurePageAudience);
  } else if (isPositivelyClassifiedHealthOperations(resource)) {
    // Operational probes (plan §6 "Health/operations") resolve through an
    // engine-issued exposure lane, NOT the user-facing default and NOT an
    // internality certificate: the class itself is a positive health/ops
    // mark (path/name or a health-operations capability, no business
    // link), even when a transport capability is also present. The
    // architecture assigns these endpoints dependency-ready/degraded
    // behavior evidence and explicitly "no artificial browser UI
    // obligation" — so they must never demand a reviewed UI evidence
    // adapter (ADAPTER_MISSING) they can never honestly carry.
    // `internal` is the obligation posture that encodes exactly that (no
    // CRUD/UI evidence lane, adapter optional), and the rule id below
    // records WHY in the decision trace so the resolution is explainable
    // rather than a silent internality claim. The global "unknown
    // exposure defaults user-facing" default is untouched: every other
    // resource without exposure facts still defaults user-facing.
    exposure = 'internal';
    rules.push(RULES.exposureOperationalProbe);
    contribute(...positiveExposure);
  } else if (matchedHiddenRules.length > 0) {
    // Owner hidden rules (plan 20261028_1945 D): a user's click writes
    // the rows and no route ever serves them back (a password reset
    // token). `hidden` is the third exposure — no user-facing adapter/UI
    // lane (the adapter gate below fires for user-facing only) and no
    // internality certificate. The honest limit: the hidden row itself
    // is NOT observed; completeness is proven through the behavior of
    // the endpoints the scan links to this resource, never through a
    // read. A positive read exposure is never silenced — it contradicts
    // the declaration exactly as it contradicts internal intent.
    for (const rule of matchedHiddenRules) {
      rules.push(`${RULES.orgHiddenRule}(${rule.reason})`);
    }
    if (positiveExposure.length > 0) {
      contribute(...positiveExposure);
      exposure = 'user-facing';
      rules.push(RULES.exposurePositive);
      const positiveLocations = sortLocations(positiveExposure.map((s) => s.location));
      const intentWhere = matchedHiddenRules
        .map((rule) => `organization rule '${rule.reason}'`)
        .join(', ');
      const detail =
        `hidden intent at ${intentWhere} contradicted by positive external signal at ` +
        `${positiveLocations.map(locationText).join(', ')}; ` +
        'decision: user-facing (conservative) — remove the false hidden declaration ' +
        'or remove the public exposure';
      const locations = sortLocations([...positiveLocations, resource.location]);
      blocks.push({
        code: 'CLASSIFICATION_CONTRADICTION',
        resourceId: `${plane}.${resource.name}`,
        name: resource.name,
        detail,
        locations,
      });
      contradictions.push({ dimension: 'exposure', detail, locations });
    } else {
      exposure = 'hidden';
      const linked = hiddenLinkedEndpoints(resource, ctx);
      contribute(...linked.flatMap((entry) => entry.signals));
      if (linked.length === 0) {
        blocks.push({
          code: 'HIDDEN_RESOURCE_UNLINKED',
          resourceId: `${plane}.${resource.name}`,
          name: resource.name,
          detail:
            `hidden resource '${plane}.${resource.name}' is complete-proof only through ` +
            'its writing endpoints, but no adapter-binding signal in the scan links an ' +
            "endpoint to it; declare the resource on the writing endpoint (`resource:`, or " +
            '`writes:` for a route that only writes it) in the `endpoints:` section so the link exists',
          locations: [resource.location],
        });
      } else {
        const unproven = linked.filter(
          (entry) => entry.endpoint.id === null || !ctx.behaviorDeclared.has(entry.endpoint.id),
        );
        if (unproven.length > 0) {
          const ids = unproven
            .map((entry) => entry.endpoint.id ?? entry.endpoint.name)
            .toSorted(compareStrings);
          blocks.push({
            code: 'INCOMPLETE_PROOF_SCOPE',
            resourceId: `${plane}.${resource.name}`,
            name: resource.name,
            detail:
              `hidden resource cannot be certified complete: linked endpoint(s) ` +
              `${ids.join(', ')} carry no passing ENDPOINT_BEHAVIOR proof; the hidden row ` +
              'itself is never observed, so completeness is proven only through the ' +
              "linked endpoints' reviewed behavior",
            locations: [resource.location],
          });
        } else {
          for (const entry of linked) {
            hiddenProvenThrough.push(entry.endpoint.id ?? entry.endpoint.name);
          }
        }
      }
    }
  } else if (positiveExposure.length > 0) {
    contribute(...positiveExposure);
    exposure = 'user-facing';
    rules.push(RULES.exposurePositive);
    if (hasInternalIntent) {
      const declarationLocations = sortLocations(internalDeclarations.map((s) => s.location));
      const positiveLocations = sortLocations(positiveExposure.map((s) => s.location));
      const intentWhere =
        declarationLocations.length > 0
          ? declarationLocations.map(locationText).join(', ')
          : matchedInternalRules.map((rule) => `organization rule '${rule.reason}'`).join(', ');
      const detail =
        `internal intent at ${intentWhere} contradicted by positive external signal at ` +
        `${positiveLocations.map(locationText).join(', ')}; ` +
        'decision: user-facing (conservative) — remove the false internal declaration ' +
        'or remove the public exposure';
      const locations = sortLocations([...declarationLocations, ...positiveLocations, resource.location]);
      blocks.push({
        code: 'CLASSIFICATION_CONTRADICTION',
        resourceId: `${plane}.${resource.name}`,
        name: resource.name,
        detail,
        locations,
      });
      contradictions.push({ dimension: 'exposure', detail, locations });
    }
  } else if (hasInternalIntent) {
    contribute(...internalDeclarations);
    const linkedEndpoints = hiddenLinkedEndpoints(resource, ctx);
    const reachability = signals.filter(
      (s) => s.dimension === 'internality' && s.basis === 'code-positive',
    );
    const categories: string[] = [];
    for (const signal of reachability) {
      const category = internalityCategory(signal);
      if (category !== null) categories.push(category);
    }
    const untrustedSignals = reachability.filter((signal) => {
      const category = internalityCategory(signal);
      const entry = ctx.trustedEntries.find((candidate) => candidate.category === category);
      return entry === undefined || (entry.patterns !== undefined && !entry.patterns.some((pattern) => globMatch(signal.location.file, pattern)));
    });
    const voidByCategory = new Map<string, { location: Location; text: string }[]>();
    for (const signal of signals) {
      if (signal.dimension !== 'internality' || signal.basis !== 'code-negative-closed-world') continue;
      const record = assertionRecord(signal.assertion);
      const category = record?.voidCategory;
      if (typeof category !== 'string' || typeof record?.construct !== 'string') continue;
      const bound = ctx.trustedEntries.some(
        (entry) => entry.category === category && entry.detector === signal.detector.id,
      );
      if (!bound) continue;
      const items = voidByCategory.get(category) ?? [];
      items.push({ location: signal.location, text: `${record.construct} at ${locationText(signal.location)}` });
      voidByCategory.set(category, items);
    }
    const voidDetail = [...voidByCategory.keys()]
      .toSorted(compareStrings)
      .map((category) => {
        const items = (voidByCategory.get(category) ?? []).toSorted((a, b) =>
          compareLocations(a.location, b.location),
        );
        const texts = [...new Set(items.map((item) => item.text))];
        return `the ${category} check is void for this scan: ${texts.join('; ')}; `;
      })
      .join('');
    if (!ctx.scanComplete) {
      exposure = 'user-facing';
      rules.push(RULES.exposureDefault);
      defaultsApplied.push(RULES.exposureDefault);
      blocks.push({
        code: 'INCOMPLETE_PROOF_SCOPE',
        resourceId: `${plane}.${resource.name}`,
        name: resource.name,
        detail:
          'internal intent cannot be certified: the complete-scan attestation fails ' +
          '(findings or unresolved entries intersect the configured scanRoots, or scanRoots are empty); ' +
          'decision: user-facing (conservative) until the scan scope is complete',
        locations: [resource.location],
      });
    } else if (!ctx.exposureComplete) {
      exposure = 'user-facing';
      rules.push(RULES.exposureDefault);
      defaultsApplied.push(RULES.exposureDefault);
      blocks.push({
        code: 'INCOMPLETE_PROOF_SCOPE',
        resourceId: `${plane}.${resource.name}`,
        name: resource.name,
        detail:
          'internal intent cannot be certified: no EXHAUSTIVE exposure.* coverage rule covers ' +
          'every detector-eligible requested file with a detector-reported scan; exposure of a ' +
          'resource happens in other files (route handlers, API modules), and reading a file ' +
          'with a non-exhaustive (e.g. regex) detector proves nothing about the absence of exposure, ' +
          'so internality stays unavailable for this scope until an exhaustive exposure ' +
          'parser is declared and covers it; decision: user-facing (conservative)',
        locations: [resource.location],
      });
    } else if (untrustedSignals.length > 0) {
      const causes = [...untrustedSignals]
        .sort((a, b) => compareLocations(a.location, b.location))
        .map((signal) => {
          const category = internalityCategory(signal) ?? '<unknown>';
          const patterns = ctx.trustedEntries.find((candidate) => candidate.category === category)?.patterns;
          const why = patterns === undefined ? 'category not trusted' : `trusted ${category} patterns: ${patterns.join(', ')}`;
          return `${category} at ${locationText(signal.location)} (${why})`;
        });
      exposure = 'user-facing';
      rules.push(RULES.exposureDefault);
      defaultsApplied.push(RULES.exposureDefault);
      blocks.push({
        code: 'INCOMPLETE_PROOF_SCOPE',
        resourceId: `${plane}.${resource.name}`,
        name: resource.name,
        detail:
          'internal intent cannot be certified: reachability signal(s) come from entry points ' +
          `the policy does not trust: ${[...new Set(causes)].join('; ')}; ` +
          'decision: user-facing (conservative)',
        locations: sortLocations(untrustedSignals.map((s) => s.location)),
      });
    } else if (categories.length === 0 || positiveLifecycle.length > 0) {
      exposure = 'user-facing';
      rules.push(RULES.exposureDefault);
      defaultsApplied.push(RULES.exposureDefault);
      blocks.push({
        code: 'INCOMPLETE_PROOF_SCOPE',
        resourceId: `${plane}.${resource.name}`,
        name: resource.name,
        detail:
          categories.length === 0
            ? 'internal intent cannot be certified: no trusted-internal reachability signal ' +
              `binds this resource (declared categories: ` +
              `${[...ctx.trustedCategories].sort(compareStrings).join(', ') || '<none>'}); ` +
              voidDetail +
              'decision: user-facing (conservative)'
            : 'internal intent cannot be certified: positive lifecycle mutation signal(s) exist ' +
              'in scope, so reachable entry points are not exclusively internal; ' +
              'decision: user-facing (conservative)',
        locations:
          categories.length === 0
            ? [resource.location]
            : sortLocations(positiveLifecycle.map((s) => s.location)),
      });
    } else if (linkedEndpoints.length > 0) {
      exposure = 'user-facing';
      rules.push(RULES.exposureDefault);
      defaultsApplied.push(RULES.exposureDefault);
      blocks.push({
        code: 'INCOMPLETE_PROOF_SCOPE',
        resourceId: `${plane}.${resource.name}`,
        name: resource.name,
        detail:
          'internal intent cannot be certified: endpoint(s) ' +
          `${linkedEndpoints
            .map((entry) => entry.endpoint.id ?? entry.endpoint.name)
            .toSorted(compareStrings)
            .join(', ')} ` +
          'link this resource, so its reachable entry points are not only internal; ' +
          'decision: user-facing (conservative)',
        locations: sortLocations(linkedEndpoints.map((entry) => entry.endpoint.location)),
      });
    } else {
      exposure = 'internal';
      rules.push(RULES.exposureInternalCertificate);
      contribute(...reachability);
      for (const rule of matchedInternalRules) {
        rules.push(`${RULES.orgInternalRule}(${rule.reason})`);
      }
    }
  } else {
    exposure = 'user-facing';
    rules.push(RULES.exposureDefault);
    defaultsApplied.push(RULES.exposureDefault);
  }

  // -- Lifecycle (per operation, independently) ------------------------------
  // ADR 0004 D5/D8: HTTP endpoints carry no lifecycle lattice. Their
  // route semantics live in the compiled capabilities attribute, and the
  // policy engine never generates crud:*/persistence:* contracts against
  // the endpoint kind — so lifecycle defaults (which exist to gate those
  // contracts) have no honest meaning here and would only demand
  // delete-semantics evidence no route can carry.
  const lifecycle: Lifecycle = { create: true, read: true, update: true, delete: true };
  if (resource.kind === UI_PAGE_RESOURCE_KIND) {
    lifecycle.create = false;
    lifecycle.read = false;
    lifecycle.update = false;
    lifecycle.delete = false;
    rules.push(RULES.lifecyclePageObservation);
  } else if (resource.kind === HTTP_ENDPOINT_RESOURCE_KIND) {
    // ADR 0004 D5/D8: HTTP endpoints carry no lifecycle lattice. Their
    // route semantics live in the compiled capabilities attribute, and
    // the policy engine never generates crud:*/persistence:* contracts
    // against the endpoint kind — so lifecycle defaults (which exist to
    // gate those contracts) have no honest meaning here and would only
    // demand delete-semantics evidence no route can carry.
    lifecycle.create = false;
    lifecycle.read = false;
    lifecycle.update = false;
    lifecycle.delete = false;
    rules.push(RULES.lifecycleEndpointHttp);
  } else for (const operation of OPERATIONS) {
    const dimension = `lifecycle.${operation}` as const;
    const policyRules = lifecycleRulesFor(ctx.policy, resource, plane, operation);
    const positives = signals.filter(
      (s) =>
        s.dimension === dimension &&
        s.basis === 'code-positive' &&
        assertionBoolean(s.assertion) === true,
    );
    const closedWorld = pool.authority.filter(
      (s) =>
        s.dimension === dimension &&
        s.basis === 'code-negative-closed-world' &&
        assertionBoolean(s.assertion) === false,
    );
    const derivedLifecycle = closedWorld.filter((signal) =>
      signal.source.startsWith(`${LIFECYCLE_DERIVATION_SOURCE}:`),
    );
    const policySignals = closedWorld.filter((signal) => signal.source === LIFECYCLE_POLICY_SOURCE);
    const policyReasons =
      policySignals.length > 0 ? lifecycleRuleReasons(policyRules) : [];
    // Owner lifecycle rules prove one exact resource. Their proof must not
    // be invalidated by unrelated findings elsewhere in the requested scan.
    // Generic detector closed-world assertions keep the run-wide proof.
    const proofComplete =
      policySignals.length > 0
        ? completeScanHolds(ctx.policy, ctx.scan, [resource.source], resource.detector.id)
        : ctx.scanComplete;
    const declaredSupported = signals.filter(
      (s) =>
        s.dimension === dimension &&
        (s.basis === 'declaration' || s.basis === 'organization-policy') &&
        assertionBoolean(s.assertion) === true,
    );
    const declaredUnsupported = signals.filter(
      (s) =>
        s.dimension === dimension &&
        (s.basis === 'declaration' || s.basis === 'organization-policy') &&
        assertionBoolean(s.assertion) === false,
    );
    if (positives.length > 0) {
      contribute(...positives);
      lifecycle[operation] = true;
      rules.push(`${RULES.lifecyclePositive}(${operation})`);
      if (closedWorld.length > 0 || declaredUnsupported.length > 0) {
        const detail =
          `lifecycle.${operation} has positive detector evidence and a disable assertion` +
          `${policyReasons.length > 0 ? ` (${policyReasons.join('; ')})` : ''}; ` +
          'the operation stays enabled (conservative) and the conflict blocks';
        const locations = sortLocations(
          [...positives, ...closedWorld, ...declaredUnsupported].map((s) => s.location),
        );
        blocks.push({
          code: 'LIFECYCLE_CONTRADICTION',
          resourceId: `${plane}.${resource.name}`,
          name: resource.name,
          detail,
          locations,
        });
        contradictions.push({ dimension, detail, locations });
      }
    } else if (closedWorld.length > 0 && proofComplete && declaredSupported.length === 0) {
      contribute(...closedWorld);
      lifecycle[operation] = false;
      if (policyReasons.length > 0) {
        for (const reason of policyReasons) {
          rules.push(`${RULES.lifecyclePolicyDisabled}(${operation}:${reason})`);
        }
      } else {
        rules.push(`${RULES.lifecycleClosedWorldDisabled}(${operation})`);
      }
      for (const signal of derivedLifecycle) {
        const reason = signal.source.slice(LIFECYCLE_DERIVATION_SOURCE.length + 1);
        if (
          reason !== 'no-read-route' &&
          reason !== 'no-updateable-fields' &&
          reason !== 'no-delete-route-or-method'
        ) continue;
        if (operation === 'create') continue;
        lifecycleDerivation.push({
          operation,
          disposition: operation === 'read' ? 'not-observable' : 'disabled',
          reason,
          detail: lifecycleDerivationDetail(reason),
        });
      }
    } else if (closedWorld.length > 0) {
      // A closed-world assertion whose proof does not hold: the intent to
      // suppress is unproven, so the conservative default applies AND the
      // unproven claim blocks (fail closed on suppressive evidence).
      lifecycle[operation] = true;
      defaultsApplied.push(`${RULES.lifecycleDefault}(${operation})`);
      const reason =
        !proofComplete
          ? 'the complete-scan attestation fails'
          : 'contradicting supported declarations exist';
      const ownerReason =
        policyReasons.length > 0 ? `; owner rule reason: ${policyReasons.join('; ')}` : '';
      blocks.push({
        code: 'INCOMPLETE_PROOF_SCOPE',
        resourceId: `${plane}.${resource.name}`,
        name: resource.name,
        detail:
          `closed-world proof that lifecycle.${operation} is structurally unavailable fails: ` +
          `${reason}${ownerReason}; the operation stays enabled (conservative)`,
        locations: sortLocations(closedWorld.map((s) => s.location)),
      });
    } else if (declaredSupported.length > 0) {
      contribute(...declaredSupported);
      lifecycle[operation] = true;
      rules.push(`${RULES.lifecycleDeclaredSupported}(${operation})`);
    } else if (declaredUnsupported.length > 0) {
      lifecycle[operation] = true;
      defaultsApplied.push(`${RULES.lifecycleDefault}(${operation})`);
    } else {
      lifecycle[operation] = true;
      defaultsApplied.push(`${RULES.lifecycleDefault}(${operation})`);
    }
  }

  // Preserve normalized owner-declared update fields while excluding
  // bookkeeping fields configured as volatile.
  const updateableFields = resource.attributes['updateableFields'];
  if (
    Array.isArray(updateableFields) &&
    updateableFields.length > 0 &&
    updateableFields.every((field): field is string => typeof field === 'string' && field.length > 0)
  ) {
    const volatile = new Set(ctx.policy.volatileFields);
    lifecycle.updateableFields = [...new Set(updateableFields.filter((field) => !volatile.has(field)))].sort(compareStrings);
  }

  // -- Delete semantics ------------------------------------------------------
  if (lifecycle.delete) {
    // Owner-declared semantics (classification-policy `deleteRules`,
    // matched over the resource's SOURCE FILE with the same glob engine
    // the plane rules use). Declaring is an evidence CONTRACT, not an
    // override: a rule contributes ordinary delete-semantics /
    // archive-state signals, so contradicting detector evidence still
    // lands on the conflicting-semantics block and is never silently
    // overridden.
    const ownerSemantics: ClassificationSignal[] = [];
    const ownerArchiveState: ClassificationSignal[] = [];
    for (const rule of ctx.policy.deleteRules ?? []) {
      if (!globMatch(resource.source, rule.match)) continue;
      rules.push(`${RULES.deleteOwnerRule}(${rule.match})`);
      const provenance = {
        schemaVersion: 1 as const,
        target: { resourceId: `${plane}.${resource.name}`, resourceName: resource.name },
        basis: 'organization-policy' as const,
        source: `${DELETE_POLICY_SOURCE}:${rule.match}`,
        location: resource.location,
        detector: { id: 'gateforge.core', version: '1' },
      };
      ownerSemantics.push({ ...provenance, dimension: 'delete-semantics', assertion: rule.semantics });
      if (rule.semantics === 'archive' && rule.archiveFields !== undefined) {
        ownerArchiveState.push({ ...provenance, dimension: 'archive-state', assertion: rule.archiveFields });
      }
    }
    const semanticsSignals = [
      ...signals.filter(
        (s) =>
          s.dimension === 'delete-semantics' &&
          (s.assertion === 'hard' || s.assertion === 'archive'),
      ),
      ...ownerSemantics,
    ];
    const archiveStateSignals = [
      ...signals.filter(
        (s) =>
          s.dimension === 'archive-state' &&
          typeof s.assertion === 'object' &&
          !Array.isArray(s.assertion) &&
          Object.keys(s.assertion as Record<string, unknown>).length > 0,
      ),
      ...ownerArchiveState,
    ];
    const semanticsValues = new Set<string>();
    for (const signal of semanticsSignals) semanticsValues.add(signal.assertion as string);
    if (semanticsValues.size === 1) {
      const semantics = [...semanticsValues][0];
      contribute(...semanticsSignals);
      if (semantics === 'hard') {
        lifecycle.deleteSemantics = 'hard';
        rules.push(RULES.deleteProvenHard);
      } else if (archiveStateSignals.length > 0) {
        contribute(...archiveStateSignals);
        const records = archiveStateSignals.map(
          (s) => s.assertion as Record<string, string | number | boolean>,
        );
        const merged: Record<string, string | number | boolean> = {};
        const keys = [...new Set(records.flatMap((r) => Object.keys(r)))].sort(compareStrings);
        let conflicting = false;
        for (const key of keys) {
          const values = [
            ...new Set(
              records
                .map((record) => record[key])
                .filter((value): value is string | number | boolean => value !== undefined),
            ),
          ];
          if (values.length > 1) conflicting = true;
          const first = values.sort(compareScalar)[0];
          if (first !== undefined) merged[key] = first;
        }
        if (conflicting) {
          blocks.push(
            deleteSemanticsBlock(
              resource,
              plane,
              'archive-state signals declare conflicting archived values for the same field; ' +
                'the owner-owned archived state is never guessed',
            ),
          );
        } else {
          lifecycle.deleteSemantics = 'archive';
          lifecycle.archiveFields = merged;
          rules.push(RULES.deleteProvenArchive);
        }
      } else {
        blocks.push(
          deleteSemanticsBlock(
            resource,
            plane,
            'archive delete semantics require owner-owned archive-state evidence ' +
              '(the archived field values, e.g. {status: archived}); none was found',
          ),
        );
      }
    } else if (semanticsValues.size === 0) {
      blocks.push(
        deleteSemanticsBlock(
          resource,
          plane,
          'delete is enabled but its semantics are unresolved: prove a hard delete, ' +
            'prove archive semantics with owner-owned archive state, declare them with ' +
            '`gateforge classify delete <file|folder|glob> <hard|archive> --reason "<why>" --confirm`, ' +
            'or close-world-disable delete',
        ),
      );
    } else {
      // An owner declaration never wins by being newer or louder: when it
      // disagrees with the detector, the contradiction is named — rule
      // patterns included — and stays the owner's to resolve.
      const declared = [...new Set(ownerSemantics.map((s) => s.source))].sort(compareStrings);
      blocks.push(
        deleteSemanticsBlock(
          resource,
          plane,
          'conflicting delete-semantics evidence (both hard and archive asserted' +
            (declared.length > 0 ? `, including the owner declaration ${declared.join(', ')}` : '') +
            '); the semantics are never guessed',
        ),
      );
    }
  }

  // -- Adapter binding -------------------------------------------------------
  // Reviewed EntityAdapters are required only for persisted business
  // resources. HTTP endpoints use the claims/witness-proxy lane; ui.page
  // resources are witness-observed routes with no persistence state.
  // Neither route kind has an honest EntityAdapter contract, while the
  // adapter demand remains unchanged for business kinds.
  const businessResource =
    resource.kind !== HTTP_ENDPOINT_RESOURCE_KIND && resource.kind !== UI_PAGE_RESOURCE_KIND;
  let evidenceAdapter: string | undefined;
  if (exposure === 'user-facing' && businessResource) {
    const bound = bindAdapter(ctx.adapters, resource, signals);
    if (bound !== null) {
      evidenceAdapter = bound;
      rules.push(RULES.adapterNameMatch);
    } else {
      blocks.push({
        code: 'ADAPTER_MISSING',
        resourceId: `${plane}.${resource.name}`,
        name: resource.name,
        detail:
          `user-facing resource '${plane}.${resource.name}' has no reviewed evidence adapter ` +
          `(looked for '${resource.id ?? resource.name}' and '${resource.name}' in the adapters ` +
          'directory); implement the adapter to resolve',
        locations: [resource.location],
      });
    }
  }

  // -- Assemble --------------------------------------------------------------
  const classification: Classification = {
    exposure,
    plane,
    lifecycle,
    primaryKey,
    ...(exposure === 'user-facing' && resource.kind === UI_PAGE_RESOURCE_KIND
      ? { evidenceLane: 'page-observation' as const }
      : exposure === 'user-facing' && !businessResource
        ? { evidenceLane: 'claims' as const }
        : {}),
    ...(evidenceAdapter !== undefined ? { evidenceAdapter } : {}),
  };
  const signalIds = [...new Set(contributing.map((s) => signalId(s)))].sort(compareStrings);
  const contributingDetectors = [
    ...new Set(contributing.map((s) => `${s.detector.id}@${s.detector.version}`)),
  ].sort(compareStrings);
  const sortedRules = [...new Set(rules)].sort(compareStrings);
  const sortedDefaults = [...new Set(defaultsApplied)].sort(compareStrings);
  const sortedContradictions = sortContradictions(contradictions);
  const fingerprint = decisionFingerprint({
    resourceId: resource.id,
    name: resource.name,
    kind: resource.kind,
    classification,
    rules: sortedRules,
    defaultsApplied: sortedDefaults,
    signalIds,
    detectors: contributingDetectors,
    contradictions: sortedContradictions,
  });
  // Proven hidden decisions carry the proof record (plan 20261028_1945 D):
  // the hidden row itself was NOT observed — completeness is proven only
  // through the linked writing endpoints' passing behavior proofs.
  const hiddenProof: ClassificationDecisionTrace['hiddenProof'] =
    exposure === 'hidden' && hiddenProvenThrough.length > 0
      ? { observed: false, provenThrough: hiddenProvenThrough.toSorted(compareStrings) }
      : undefined;
  const trace: ClassificationDecisionTrace = {
    rules: sortedRules,
    defaultsApplied: sortedDefaults,
    contributingSignalIds: signalIds,
    contributingDetectors,
    contradictions: sortedContradictions,
    unresolvedDimensions: [
      ...new Set(blocks.map((block) => BLOCK_DIMENSIONS[block.code] ?? block.code)),
    ].sort(compareStrings),
    decisionFingerprint: fingerprint,
    ...(lifecycleDerivation.length > 0 ? { lifecycleDerivation } : {}),
    ...(hiddenProof !== undefined ? { hiddenProof } : {}),
  };
  // The classification must always be a VALID Classification (the same
  // schema policy/verdict code consumes). Definitional blocks — delete
  // semantics unresolved, missing adapter — make it invalid; those keep
  // only the typed blocks. Contradiction/incomplete-proof blocks carry a
  // valid conservative classification (obligations still accrue).
  const valid = ClassificationSchema.safeParse(classification);
  if (!valid.success) {
    return {
      resourceId: resource.id,
      name: resource.name,
      kind: resource.kind,
      source: resource.source,
      location: resource.location,
      classification: null,
      blocks: sortBlocks(blocks),
    };
  }
  return {
    resourceId: resource.id,
    name: resource.name,
    kind: resource.kind,
    source: resource.source,
    location: resource.location,
    blocks: sortBlocks(blocks),
    classification: { ...valid.data, ...trace },
  };
}

/**
 * Endpoints the scan links to one hidden resource (plan 20261028_1945 D):
 * code-positive `adapter-binding` signals asserting the resource's id or
 * bare name (the bindAdapter predicate) whose target resolves to an
 * `http.endpoint` resource. An endpoint proves the resource when its final
 * id is in `ctx.behaviorDeclared` — an id-less endpoint reads unproven,
 * never guessed. Sorted by endpoint identity; deterministic.
 * An endpoint whose `writes:` attribute names the resource links too (Gap 1,
 * plan 20261127_1305), carrying no signal of its own.
 */
function hiddenLinkedEndpoints(
  resource: ClassifierResourceRef,
  ctx: ClassifyContext,
): Array<{ endpoint: ClassifierResourceRef; signals: ClassificationSignal[] }> {
  const byEndpoint = new Map<
    string,
    { endpoint: ClassifierResourceRef; signals: ClassificationSignal[] }
  >();
  for (const signal of ctx.signals) {
    if (signal.dimension !== 'adapter-binding') continue;
    if (signal.basis !== 'code-positive') continue;
    const assertion = signal.assertion;
    if (typeof assertion !== 'string') continue;
    if (assertion !== resource.id && assertion !== resource.name) continue;
    for (const candidate of ctx.resources) {
      if (candidate.kind !== HTTP_ENDPOINT_RESOURCE_KIND) continue;
      const matches =
        (signal.target.resourceId !== undefined &&
          candidate.id !== null &&
          signal.target.resourceId === candidate.id) ||
        (signal.target.resourceName !== undefined &&
          signal.target.resourceName === candidate.name);
      if (!matches) continue;
      const key = candidate.id ?? `${candidate.name}\u0000${candidate.source}`;
      const entry = byEndpoint.get(key) ?? { endpoint: candidate, signals: [] };
      entry.signals.push(signal);
      byEndpoint.set(key, entry);
    }
  }
  // Side-effect links (Gap 1): an endpoint whose `writes:` declaration named
  // this resource (the compiler checked the name exactly). Attribute-only, so
  // it adds no adapter-binding signal; an existing signal-linked entry is kept.
  for (const candidate of ctx.resources) {
    if (candidate.kind !== HTTP_ENDPOINT_RESOURCE_KIND) continue;
    const writes = candidate.attributes['sideEffectResourceNames'];
    if (!Array.isArray(writes) || !writes.includes(resource.name)) continue;
    const key = candidate.id ?? `${candidate.name}\u0000${candidate.source}`;
    if (!byEndpoint.has(key)) byEndpoint.set(key, { endpoint: candidate, signals: [] });
  }
  return [...byEndpoint.values()].toSorted((a, b) =>
    compareStrings(a.endpoint.id ?? a.endpoint.name, b.endpoint.id ?? b.endpoint.name),
  );
}

/** Adapter binding: an explicit adapter-binding signal first, then id, then bare name. */
function bindAdapter(
  adapters: readonly string[],
  resource: ClassifierResourceRef,
  signals: ClassificationSignal[],
): string | null {
  const exists = (name: string): boolean => name.length > 0 && adapters.includes(name);
  for (const signal of signals) {
    if (signal.dimension === 'adapter-binding' && typeof signal.assertion === 'string') {
      if (exists(signal.assertion)) return signal.assertion;
    }
  }
  if (resource.id !== null && exists(resource.id)) return resource.id;
  if (exists(resource.name)) return resource.name;
  return null;
}

/** Terminal helper: a resource whose lattice run produced only blocks. */
function blocked(resource: ClassifierResourceRef, blocks: ClassifierBlock[]): ClassificationDecision {
  return {
    resourceId: resource.id,
    name: resource.name,
    kind: resource.kind,
    source: resource.source,
    location: resource.location,
    classification: null,
    blocks: sortBlocks(blocks),
  };
}

function planeUnresolvedBlock(resource: ClassifierResourceRef, cause: string): ClassifierBlock {
  return {
    code: 'PLANE_UNRESOLVED',
    resourceId: resource.id,
    name: resource.name,
    detail: `resource '${resource.name}' has no derivable plane: ${cause}`,
    locations: [resource.location],
  };
}

function identityUnresolvedBlock(resource: ClassifierResourceRef, cause: string): ClassifierBlock {
  return {
    code: 'IDENTITY_UNRESOLVED',
    resourceId: resource.id,
    name: resource.name,
    detail: `resource '${resource.name}' has no derivable primary key: ${cause}`,
    locations: [resource.location],
  };
}

function deleteSemanticsBlock(
  resource: ClassifierResourceRef,
  plane: 'tenant' | 'master' | 'global',
  cause: string,
): ClassifierBlock {
  return {
    code: 'DELETE_SEMANTICS_UNRESOLVED',
    resourceId: `${plane}.${resource.name}`,
    name: resource.name,
    detail: `resource '${plane}.${resource.name}': ${cause}`,
    locations: [resource.location],
  };
}

function joinKeys(columns: string[]): string {
  return JSON.stringify(columns);
}

/**
 * Deterministic total order over archive-field scalar values (fixed
 * type-first ordering: boolean < number < string, then by value). Used
 * only to pick a representative when detecting conflicts — conflicting
 * values block regardless; the order keeps output byte-stable.
 */
function compareScalar(a: string | number | boolean, b: string | number | boolean): number {
  const rank = (value: string | number | boolean): number =>
    typeof value === 'boolean' ? 0 : typeof value === 'number' ? 1 : 2;
  const byRank = rank(a) - rank(b);
  if (byRank !== 0) return byRank;
  if (typeof a === 'string' && typeof b === 'string') return compareStrings(a, b);
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return a === b ? 0 : (a === true ? 1 : 0) - (b === true ? 1 : 0);
}

function splitKeys(joined: string): string[] {
  const parsed: unknown = JSON.parse(joined);
  return Array.isArray(parsed) ? parsed.map(String) : [];
}
