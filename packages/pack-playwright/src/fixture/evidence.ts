/**
 * Trusted evidence primitives (plan §5.3, invariant 6, GF-22; engine-
 * browser rewrite per plan Phase 1 item 4).
 *
 * The fixture exposes EXACTLY five surfaces — `ui`, `visible`,
 * `persistence`, `http`, `finalize` — on a frozen object with a
 * closure-private record list. It is APPLICATION-INDEPENDENT: the pack
 * carries no Accounts strings, no product selectors, and no route
 * knowledge. The CONSUMER supplies a declarative {@link SurfaceDescriptor}
 * (list page, row/field selectors, form templates, archive control,
 * status values) — the Accounts description lives in the example tree
 * (`example/e2e/accounts-surface.js`), not here.
 *
 * ENGINE-OWNED BROWSER (plan Phase 1 item 4): the `ui.*` primitives no
 * longer drive a worker-side page. They register the consumer surface
 * with the witness and ask the ENGINE to perform each constrained
 * operation on its own page (`POST /browser/action`), then to re-read
 * the rendered result (`POST /browser/visible`). Test code supplies
 * INTENT (fields, entity id, claims) only — it never touches the engine
 * page, so it cannot manufacture DOM state, intercept the application
 * response, or substitute script/API effects and receive browser
 * credit. Every `ui.action` / `ui.visible-result` record the gate
 * grades is issued engine-side with origin `engine-observed`;
 * suite-submitted UI records never satisfy browser contracts.
 *
 * For create/update the action record's `fields` are the ENTERED input
 * the engine typed (plan §3.6 exact-value echo): the engine
 * echo-checks them against the independently fetched persisted fields,
 * and a mismatch fails the obligation with `EVIDENCE_VALUE_MISMATCH`
 * even when the status was 2xx.
 *
 * Receipts returned by UI primitives are frozen and branded with a
 * per-instance symbol — `visible.confirm`/`persistence.verify` reject
 * anything without the own-property brand (GF-22: hand-rolled or
 * `Object.create`-branded forgeries fail closed).
 *
 * Every engine call runs under the SUPERVISOR-ISSUED test session. The
 * trusted reporter opens one session per started test (`runId,
 * sessionId, testId, worker`) and the fixture resolves it by the exact
 * (workerIndex, testId) pair; a suite-supplied testId or annotation
 * alone cannot mint records for an arbitrary session, because the
 * witness rejects submissions without a valid OPEN session and forces
 * the record's testId onto the session's supervisor-registered value.
 * Sealing (test end) rejects all late submissions and closes the
 * session's engine browser context.
 */
import type { Page, TestInfo } from 'playwright/test';
import { createRequire } from 'node:module';
import { CLAIM_ANNOTATION_TYPE } from '../constants.js';
import {
  SURFACE_DESCRIPTOR_VERSION,
  SURFACE_DESCRIPTOR_VERSION_2,
  declaredSurfaceFields,
  validateSurface,
  type SurfaceDescriptor,
} from '../surface.js';
import type { SessionCredential } from '../witness/types.js';
import { WitnessClient } from './witness-client.js';

const require = createRequire(import.meta.url);
const PACK_VERSION = (require('../../package.json') as { version: string }).version;

export { SURFACE_DESCRIPTOR_VERSION, SURFACE_DESCRIPTOR_VERSION_2, type SurfaceDescriptor };

/** A UI-action receipt: the ONLY token `visible`/`persistence` accept. */
export interface Receipt {
  readonly kind: 'ui';
  readonly operation: 'create' | 'read' | 'update' | 'delete';
  readonly resourceId: string;
  readonly entityId: string;
  readonly fields: Record<string, string>;
  readonly mode: 'row' | 'form';
  /**
   * Create/update only: the engine-side pre-observation taken BEFORE the
   * UI action, bound into the persistence record so the engine can
   * verify the before/after delta (create postcondition, audit round 4).
   */
  readonly preObservationId?: string;
  /** Witness interval that binds this receipt to one observed UI action. */
  readonly anchorId: string;
}

/** Outcome of `persistence.verify` (verdict-relevant, witness-issued). */
export interface PersistenceOutcome {
  recordId: string;
  runId: string;
  verdictRelevant: {
    found: boolean;
    fieldsMatch: boolean;
    mismatches?: string[];
  };
}

/** The frozen, no-escape-hatch evidence surface. */
export interface EvidenceApi {
  readonly ui: Readonly<{
    /**
     * The ENGINE drives the rendered create form with the DECLARED input
     * fields (plan §3.6: the journey's entered values are what the
     * engine echo-checks against the persisted state).
     */
    create(input: { fields: Record<string, string> }): Promise<Receipt>;
    read(input: { entityId: string }): Promise<Receipt>;
    update(input: { entityId: string; fields: Record<string, string> }): Promise<Receipt>;
    archive(input: { entityId: string }): Promise<Receipt>;
  }>;
  readonly visible: Readonly<{
    confirm(receipt: Receipt): Promise<{ entityId: string; fields: Record<string, string> }>;
  }>;
  readonly persistence: Readonly<{
    verify(receipt: Receipt): Promise<PersistenceOutcome>;
  }>;
  /**
   * ADR 0004 D7 (plan §8 / D1): consumes one witness-observed HTTP
   * exchange for an http:* claim. Only an exchange the ENGINE captured
   * during its own action interval can be consumed — a request supplied
   * by another test/worker (or by setup traffic outside every interval)
   * is never credited. Pass an explicit `obligationId` when the test
   * declares more than one claim — omitted selection with several
   * candidates throws instead of silently binding the first claim.
   */
  http: Readonly<{
    observe(request: {
      method: string;
      path: string;
      expectedStatus?: number;
      obligationId?: string;
    }): Promise<{
      status: number;
      recordId: string;
      recordIds: string[];
    }>;
  }>;
  finalize(): Promise<{ claims: string[]; records: WitnessRecord[] }>;
  /**
   * Proves one required behavior case through the ENGINE (plan
   * 2026-09-19 Phase 6): executes the approved case and drives its
   * principal operation, returning the redacted seal reference. The
   * call sends ONLY the allowed case id — the witness resolves actor
   * material, subjects, and expectations from the supervisor-bound
   * catalog, and the engine performs every state-changing step.
   */
  prove(caseId: string): Promise<{
    executionId: string;
    namespace: string;
    recordIds: string[];
    state: string;
  }>;
  /**
   * Registers the login of the tenant this test just created, for THIS
   * session only (plan Phase 4b item 3b). Adapter reads that must happen
   * inside a fresh tenant (a per-tenant singleton row) then run as that
   * tenant.
   *
   * It changes WHO the engine reads as and nothing else: the engine
   * still performs every read, a wrong tenant makes the row unfound (the
   * entity grades absent — fail closed), it cannot affect another
   * session, and it cannot cause a record. The credential never reaches
   * a record, the run state, a log or a report. Without a registration
   * the adapter reads through the process-global witness environment
   * seat, exactly as before.
   *
   * @param request.seat the adapter seat this identity authenticates.
   * @param request.values the seat's credential VALUES, keyed by the
   *   same witness env var names the adapter seat declares.
   */
  registerSessionIdentity(request: {
    seat: string;
    values: Record<string, string>;
  }): Promise<{ registered: true; seat: string }>;
}

/** One witness-issued record as the finalize ledger reports it. */
export interface WitnessRecord {
  recordId: string;
  runId: string;
  obligationId: string;
  kind: string;
  payload: unknown;
}

/** Receipt branding: per-instance symbol, own-property checked (GF-22). */
function makeReceiptBrand() {
  const token = Symbol('gateforge.receipt');
  return {
    stamp(receipt: Omit<Receipt, 'kind'>): Receipt {
      return Object.freeze({ ...receipt, kind: 'ui', [token]: true } as unknown as Receipt);
    },
    isGenuine(receipt: unknown): receipt is Receipt {
      return (
        receipt !== null &&
        typeof receipt === 'object' &&
        Object.prototype.hasOwnProperty.call(receipt, token) &&
        (receipt as Record<symbol, unknown>)[token] === true
      );
    },
  };
}

/** Claims from the test annotations (`{type: 'gateforge', description}`). */
export function claimsFromAnnotations(
  annotations: readonly { type: string; description?: string }[],
): string[] {
  return annotations
    .filter((annotation) => annotation.type === CLAIM_ANNOTATION_TYPE)
    .map((annotation) => annotation.description ?? '')
    .filter((description) => description.length > 0);
}

/** Splits `<resourceId>:<contract>` at the first colon. */
export function resourceIdOfClaim(claim: string): string {
  const colon = claim.indexOf(':');
  return colon === -1 ? claim : claim.slice(0, colon);
}

/** Bounded wait while the supervisor's session open lands (see below). */
const DEFAULT_SESSION_RESOLVE_TIMEOUT_MS = 5000;
/** Poll cadence for the session resolve (supervisor→witness RPC latency). */
const SESSION_RESOLVE_POLL_MS = 50;

/**
 * Resolves the supervisor-issued session credential for this test: the
 * fixture proves it runs on (workerIndex, testId) and the witness
 * answers only while THAT session is open. `onTestBegin` (supervisor)
 * and the test body (worker) race, so a bounded poll absorbs the
 * dispatch latency; a missing session at the deadline fails closed —
 * there is no fixture path that mints a credential itself.
 */
async function resolveSessionCredential(
  witness: WitnessClient,
  testInfo: { testId: string; workerIndex: number; title: string },
  timeoutMs: number,
): Promise<SessionCredential> {
  if (typeof witness.resolveSession !== 'function') {
    const cliVersion = process.env['GATEFORGE_CLI_VERSION'] ?? 'unknown';
    throw new Error(
      `GATEFORGE_PACKAGE_INCOMPATIBLE: @gate-forge/pack-playwright ${PACK_VERSION} cannot use ` +
        `the session protocol from @gate-forge/cli ${cliVersion}; install matching Gateforge packages ` +
        'that declare the same supervised-fixture contract',
    );
  }
  // The window counts only time with NO session registered; a pending
  // answer restarts it (plan 20261208_0505 P3g, in the loop below).
  let windowDeadline = Date.now() + timeoutMs;
  for (;;) {
    const resolved = await witness.resolveSession({
      testId: testInfo.testId,
      workerIndex: testInfo.workerIndex,
    });
    if (resolved !== null && !('pending' in resolved)) {
      if (resolved.testId !== testInfo.testId) {
        throw new Error(
          `session resolve returned testId '${resolved.testId}' for test '${testInfo.title}' ` +
            `(expected '${testInfo.testId}') — refusing a mismatched session binding`,
        );
      }
      return resolved;
    }
    if (resolved !== null) {
      // `202 {pending: true}`: the session IS registered and its
      // before-snapshot is still running (plan 20261208_0505 P3g) —
      // restart the window, so it counts only time with NO session
      // registered; the snapshot's length is the consumer adapters'
      // decision, never a number this fixture guesses.
      windowDeadline = Date.now() + timeoutMs;
    } else if (Date.now() > windowDeadline) {
      throw new Error(
        `no open witness session for test '${testInfo.title}' (workerIndex ` +
          `${String(testInfo.workerIndex)}, testId '${testInfo.testId}'): the trusted supervisor ` +
          '(the gateforge Playwright reporter) opens one session per started test and evidence ' +
          'primitives submit only under it — records without a valid open session are rejected ' +
          'by the witness (fail closed)',
      );
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, SESSION_RESOLVE_POLL_MS));
  }
}

/**
 * Creates the evidence API for one test.
 *
 * Args:
 *   page: IGNORED for evidence (kept for call-shape compatibility) —
 *     the engine drives its own page; the worker page is never an
 *     evidence channel.
 *   testInfo: the running test's info (annotations, testId, workerIndex).
 *   surface: optional consumer-declared {@link SurfaceDescriptor}.
 *     It is validated and registered only when a UI primitive is called;
 *     non-UI channels do not need application selectors.
 *   client: witness transport override (tests inject their own).
 *   session: pre-resolved session credential (harnesses that opened the
 *     session themselves); default resolves it from the supervisor
 *     channel. A credential whose testId differs from this test's is
 *     refused.
 *   sessionResolveTimeoutMs: bounded wait for the supervisor's session
 *     open (harness tuning; default 5s).
 *
 * Returns:
 *   Promise<EvidenceApi>: the frozen primitive surface.
 *
 * Throws:
 *   Error: when a UI primitive is called without a valid surface, when
 *     the test declares no gateforge claim and its session carries no
 *     supervisor-registered (mapped) claims, when no app base or witness
 *     or OPEN session is wired, or when an action/verification fails
 *     fail-closed.
 */
export async function createEvidence({
  page,
  testInfo,
  surface,
  client,
  session,
  sessionResolveTimeoutMs = DEFAULT_SESSION_RESOLVE_TIMEOUT_MS,
}: {
  page?: Page;
  testInfo: TestInfo;
  surface?: SurfaceDescriptor;
  client?: WitnessClient;
  session?: SessionCredential;
  sessionResolveTimeoutMs?: number;
}): Promise<EvidenceApi> {
  void page; // the engine drives its own page; the worker page is never evidence
  const testId = testInfo.testId;
  // The witness transport is built LAZILY: supplying a pre-resolved
  // session credential (harnesses) must not require witness env wiring
  // until a primitive actually talks to the witness.
  let witnessInstance: WitnessClient | null = null;
  function witness(): WitnessClient {
    witnessInstance ??= client ?? new WitnessClient();
    return witnessInstance;
  }
  // The supervisor-issued session credential (Phase 1). Every engine
  // call carries it; the witness forces the record's testId onto the
  // session's supervisor-registered value.
  const credential =
    session ??
    (await resolveSessionCredential(
      witness(),
      {
        testId,
        workerIndex: testInfo.workerIndex,
        title: testInfo.title,
      },
      sessionResolveTimeoutMs,
    ));
  if (credential.testId !== testId) {
    throw new Error(
      `the supplied session binds testId '${credential.testId}' but this test is '${testId}' — ` +
        'records can only be minted for the supervisor-registered test of the open session',
    );
  }
  // Effective claims: native annotations first, plus the
  // supervisor-registered claims this session was opened with (Phase 4
  // claim injection). The injection covers helper-based journeys with NO
  // annotation whose obligation claims come from the tracked
  // `.gateforge/test-map.yml` sidecar (plan E02): the orchestrating CLI
  // resolves the sidecar against the catalog and the supervisor carries
  // the mapped claims on the session-open path. Claims remain
  // DECLARATIONS — they route evidence onto obligation identities; the
  // witness still forces every record onto the supervisor-registered
  // session/test identity and the gate grades witnessed evidence only.
  const claims = [
    ...new Set([...claimsFromAnnotations(testInfo.annotations), ...(credential.claims ?? [])]),
  ].sort();
  if (claims.length === 0) {
    throw new Error(
      `test '${testInfo.title}' uses gateforge evidence primitives but declares no ` +
        `'${CLAIM_ANNOTATION_TYPE}' annotation and its session carries no supervisor-registered ` +
        '(mapped) claims — annotate the test or map it in .gateforge/test-map.yml',
    );
  }
  const sessionChannel = {
    sessionId: credential.sessionId,
    sessionToken: credential.sessionToken,
  };
  let validatedSurface: SurfaceDescriptor | null = null;
  /**
   * Resolves and validates the consumer surface for a UI operation.
   *
   * Returns:
   *   SurfaceDescriptor: the validated consumer surface.
   *
   * Throws:
   *   Error: when the consumer did not provide a surface descriptor.
   */
  function requireSurface(): SurfaceDescriptor {
    if (validatedSurface !== null) return validatedSurface;
    if (surface === undefined || surface === null) {
      throw new Error(
        'evidence.ui requires a consumer-declared SurfaceDescriptor: extend the gateforge runner ' +
          'with `test.extend({ surface })` before the first UI operation. The pack ships no ' +
          'application selectors; see example/e2e/accounts-surface.js',
      );
    }
    // Worker validation improves diagnostics; the witness validates it
    // again at registration and remains the authority for browser proof.
    validatedSurface = validateSurface(surface);
    return validatedSurface;
  }
  // Register the consumer surface with the witness lazily on the first
  // UI call (construction performs no I/O): the engine validates it and
  // drives every later action against the provisioned attested subject.
  // No origin crosses here — the driven target comes from trusted
  // witness configuration only. Registration proves nothing by itself.
  const receiptBrand = makeReceiptBrand();
  let surfaceRegistered = false;
  async function ensureSurfaceRegistered(): Promise<void> {
    if (surfaceRegistered) return;
    const descriptor = requireSurface();
    await witness().registerBrowserSurface({
      ...sessionChannel,
      testId,
      surface: descriptor as unknown as Record<string, unknown>,
    });
    surfaceRegistered = true;
  }

  /**
   * Asks the ENGINE to perform one constrained surface operation and
   * wraps its observation in a branded receipt. The engine verified the
   * rendered control, the application request, and the visible outcome
   * itself — the receipt carries the engine-observed entity id and the
   * ENTERED input (exact-value echo source), never suite assertions.
   */
  async function engineAction(
    operation: 'create' | 'read' | 'update' | 'delete',
    resourceId: string,
    input: { fields?: Record<string, string>; entityId?: string },
  ): Promise<{ receipt: Omit<Receipt, 'kind'>; preObservationId: string | null }> {
    await ensureSurfaceRegistered();
    const response = await witness().browserAction({
      ...sessionChannel,
      testId,
      claimIds: [...claims],
      operation,
      ...(input.fields !== undefined ? { fields: input.fields } : {}),
      ...(input.entityId !== undefined ? { entityId: input.entityId } : {}),
    });
    const receipt: Omit<Receipt, 'kind'> = {
      operation,
      resourceId,
      entityId: response.entityId,
      fields: response.enteredFields,
      mode: operation === 'read' ? 'form' : 'row',
      ...(response.preObservationId !== null ? { preObservationId: response.preObservationId } : {}),
      anchorId: response.anchorId,
    };
    return { receipt, preObservationId: response.preObservationId };
  }

  // ---------- UI primitives (engine-driven) ----------

  const ui = {
    async create(input: { fields: Record<string, string> }): Promise<Receipt> {
      const fields = declaredSurfaceFields('ui.create', input.fields, requireSurface().create.fields);
      const resourceId = resourceIdOfClaim(claims[0] as string);
      const { receipt } = await engineAction('create', resourceId, { fields });
      return receiptBrand.stamp(receipt);
    },

    async read(input: { entityId: string }): Promise<Receipt> {
      const { entityId } = input;
      if (!entityId) throw new Error('ui.read requires { entityId }');
      const resourceId = resourceIdOfClaim(claims[0] as string);
      const { receipt } = await engineAction('read', resourceId, { entityId });
      return receiptBrand.stamp(receipt);
    },

    async update(
      input: { entityId: string; fields: Record<string, string> },
    ): Promise<Receipt> {
      const { entityId } = input;
      const fields = declaredSurfaceFields('ui.update', input.fields, requireSurface().edit.fields);
      const resourceId = resourceIdOfClaim(claims[0] as string);
      const { receipt } = await engineAction('update', resourceId, { fields, entityId });
      return receiptBrand.stamp(receipt);
    },

    async archive(input: { entityId: string }): Promise<Receipt> {
      const { entityId } = input;
      if (!entityId) throw new Error('ui.archive requires { entityId }');
      const resourceId = resourceIdOfClaim(claims[0] as string);
      const { receipt } = await engineAction('delete', resourceId, { entityId });
      return receiptBrand.stamp({ ...receipt, operation: 'delete' });
    },
  };

  // ---------- visible-result primitive (engine re-read) ----------

  const visible = {
    async confirm(receipt: Receipt): Promise<{ entityId: string; fields: Record<string, string> }> {
      if (!receiptBrand.isGenuine(receipt)) {
        throw new Error(
          'visible.confirm requires a receipt issued by an evidence.ui primitive ' +
            '(hand-rolled objects are rejected — GF-22)',
        );
      }
      const response = await witness().browserVisible({
        ...sessionChannel,
        testId,
        claimIds: [...claims],
        entityId: receipt.entityId,
        operation: receipt.operation,
        anchorId: receipt.anchorId,
      });
      return { entityId: response.entityId, fields: response.fields };
    },
  };

  // ---------- persistence primitive (plan §5.3 steps 3-4) ----------

  const persistence = {
    async verify(receipt: Receipt): Promise<PersistenceOutcome> {
      if (!receiptBrand.isGenuine(receipt)) {
        throw new Error(
          'persistence.verify requires a receipt issued by an evidence.ui primitive ' +
            '(hand-rolled objects are rejected — GF-22)',
        );
      }
      const response = await witness().verifyPersistence({
        resourceId: receipt.resourceId,
        entityId: receipt.entityId,
        testId,
        claimId: claims[0] as string,
        ...sessionChannel,
        ...(receipt.preObservationId !== undefined
          ? { preObservationId: receipt.preObservationId }
          : {}),
        anchorId: receipt.anchorId,
      });
      return {
        recordId: response.recordId,
        runId: response.runId,
        verdictRelevant: response.verdictRelevant,
      };
    },
  };

  // ---------- http observation (ADR 0004 D7, plan §8 / D1) ----------
  // Consumes one ENGINE-CAPTURED exchange the engine's own action caused
  // and binds the witnessed `http.request` record to the declared http:*
  // obligation claims. Only an exchange the engine captured inside its
  // own action interval can be consumed — without a real engine action
  // the witness answers 409 — the suite cannot mint network evidence,
  // borrow another test's request, or credit setup traffic.

  async function observeHttp(request: {
    method: string;
    path: string;
    expectedStatus?: number;
    obligationId?: string;
  }): Promise<{ status: number; recordId: string; recordIds: string[] }> {
    // Explicit claim selection (plan §8 step 7): an explicit target
    // outside the test's declared claims is caller error, never a
    // silent binding to the wrong obligation.
    if (request.obligationId !== undefined) {
      if (!claims.includes(request.obligationId)) {
        throw new Error(
          `http.observe targets '${request.obligationId}' which this test did not declare ` +
            `(declared: ${claims.join(', ') || '<none>'})`,
        );
      }
      const targets = [request.obligationId];
      const result = await witness().observeHttp({
        claimIds: [...targets],
        testId,
        method: request.method.toUpperCase(),
        path: request.path,
        ...sessionChannel,
        ...(request.expectedStatus !== undefined ? { expectedStatus: request.expectedStatus } : {}),
      });
      return {
        status: result.status,
        recordId: result.records[0]?.recordId ?? '',
        recordIds: result.records.map((record) => record.recordId),
      };
    }
    const httpClaims = claims.filter((claim) => claim.includes(':http:'));
    const candidates = httpClaims.length > 0 ? httpClaims : claims;
    // Ambiguous omitted selection must fail with a useful error — never
    // silently assign evidence to the first claim.
    if (candidates.length > 1) {
      throw new Error(
        `http.observe is ambiguous: the test declares ${candidates.length} claims ` +
          `(${candidates.join(', ')}); pass an explicit obligationId`,
      );
    }
    const targets = candidates;
    const result = await witness().observeHttp({
      claimIds: [...targets],
      testId,
      method: request.method.toUpperCase(),
      path: request.path,
      ...sessionChannel,
      ...(request.expectedStatus !== undefined ? { expectedStatus: request.expectedStatus } : {}),
    });
    return {
      status: result.status,
      recordId: result.records[0]?.recordId ?? '',
      recordIds: result.records.map((record) => record.recordId),
    };
  }

  // ---------- behavior proof (plan 2026-09-19 Phase 6) ----------
  // The test names ONE allowed case id; the engine executes the
  // approved case (fixture lease + before-state), drives the principal
  // operation (request/browser per channel), and seals the case
  // record(s). Proof strength comes from engine observation, never
  // from clicks or assertions in the test body.

  async function prove(caseId: string): Promise<{
    executionId: string;
    namespace: string;
    recordIds: string[];
    state: string;
  }> {
    if (typeof caseId !== 'string' || caseId.length === 0) {
      throw new Error('evidence.prove requires a non-empty case id');
    }
    const executed = await witness().proveCase({ ...sessionChannel, caseId });
    const sealed = await witness().drivePrincipal({
      ...sessionChannel,
      executionId: executed.executionId,
    });
    return {
      executionId: sealed.executionId,
      namespace: executed.namespace,
      recordIds: [...sealed.recordIds],
      state: sealed.state,
    };
  }

  // ---------- per-session adapter identity (plan Phase 4b item 3b) ----------

  async function registerSessionIdentity(request: {
    seat: string;
    values: Record<string, string>;
  }): Promise<{ registered: true; seat: string }> {
    return witness().registerSessionIdentity({
      ...sessionChannel,
      seat: request.seat,
      values: request.values,
    });
  }

  // ---------- finalize (fail-fast + ledger cross-check) ----------

  async function finalize(): Promise<{ claims: string[]; records: WitnessRecord[] }> {
    const ledger = await witness().listRecords();
    const mine = ledger.records.filter(
      (record) => (record as { testId?: unknown })['testId'] === testId,
    );
    for (const claim of claims) {
      const count = mine.filter(
        (record) => (record as { obligationId?: unknown })['obligationId'] === claim,
      ).length;
      if (count === 0) {
        throw new Error(
          `claim '${claim}' produced no witness records (finalize fail-fast; the gate would grade it missing)`,
        );
      }
    }
    const records: WitnessRecord[] = mine.map((record) => {
      const entry = record as unknown as Record<string, unknown>;
      return {
        recordId: String(entry['recordId'] ?? ''),
        runId: String(entry['runId'] ?? ''),
        obligationId: String(entry['obligationId'] ?? ''),
        kind: String(entry['kind'] ?? ''),
        payload: entry['payload'],
      };
    });
    return { claims: [...claims], records };
  }

  // Freeze the surface: no method can be added/replaced from the test;
  // the transcript stays closure-private (no escape hatch, invariant 6).
  return Object.freeze({
    ui: Object.freeze(ui),
    visible: Object.freeze(visible),
    persistence: Object.freeze(persistence),
    http: Object.freeze({ observe: observeHttp }),
    prove,
    registerSessionIdentity,
    finalize,
  });
}
