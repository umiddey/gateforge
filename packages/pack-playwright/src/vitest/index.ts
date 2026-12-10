/**
 * The gateforge Vitest helper (plan 2026-09-25 phase 4): the in-test
 * half of the Vitest+supertest witness channel.
 *
 * `gateforgeSupertest(request)` wraps the suite's own supertest import
 * and returns a tagged request function:
 * - `await gate(appBaseUrl)` resolves the running test's session and
 *   returns a supertest builder whose traffic is REWRITTEN from the app
 *   origin onto that test's session proxy origin (resolved from the
 *   supervisor through the exact `(workerIndex, testId)` identity the
 *   pack's Vitest reporter spools) — every exchange is attributed to
 *   THAT session, the same `session-proxy` channel the Playwright
 *   fixture uses. Chain `.get/.post/.send` on the awaited builder
 *   exactly as without gateforge.
 * - `gate(app)` — the IN-PROCESS mode, where supertest calls the app
 *   function/object directly — is REFUSED with a clear message and the
 *   run fails. An in-process call never crosses the proxy, so it can
 *   never be witnessed evidence; silently passing it would be a
 *   counterfeit green.
 *
 * Without supervised wiring (`GATEFORGE_WITNESS_URL` /
 * `GATEFORGE_RUN_TOKEN` / `GATEFORGE_STATE_DIR` / `GATEFORGE_RUN_ID`)
 * a tagged call fails loudly — never silently unwitnessed.
 *
 * Under supervised runs EVERY wired test resolves its own session
 * BEFORE its body: the pack reporter's `onInit` adds the own-session
 * setup file (`./own-session.ts`) to each project, and it STARTS this
 * module's `resolveCurrentSession` in a `beforeEach` (plan
 * 20261208_1215 P2). A later `gateforgeSupertest` call in the same
 * test joins the same in-flight resolve — one resolve per test; a
 * second one would meet the once-only resolve gate and seal the
 * session `credential-contested`.
 */
import { isAbsolute, relative } from 'node:path';
import { getCurrentTest } from 'vitest/suite';
import { runnerLogicalKey } from '@gate-forge/core';
import { humanMessage } from '@gate-forge/core';
import { onTestFinished } from 'vitest';
import { appendSpoolEvent, spoolPathFor } from '../supervisor/spool.js';
import { claimInjectionsFor } from '../runner-claims.js';
import { vitestWorkerSlot } from './worker-slot.js';

/** Env the runner child receives from the adapter's allowlist. */
const ENV_WITNESS_URL = 'GATEFORGE_WITNESS_URL';
const ENV_RUN_TOKEN = 'GATEFORGE_RUN_TOKEN';
const ENV_APP_BASE_URL = 'GATEFORGE_APP_BASE_URL';
const ENV_STATE_DIR = 'GATEFORGE_STATE_DIR';
const ENV_RUN_ID = 'GATEFORGE_RUN_ID';

const RUN_HEADER = 'x-gateforge-run';

/** Per-session credential header the session proxy requires (the same name the fixture sends). */
const SESSION_PROXY_TOKEN_HEADER = 'x-gateforge-session-token';

/**
 * How long a tagged call waits for the drain to open the session. The
 * wait starts AFTER the test spooled its own begin, so it bounds the
 * supervisor's own work (one 50ms poll plus the witness round trip),
 * never the runner's event delivery. An unanswered resolve still fails
 * the test loudly — never a silent untagged pass.
 */
const SESSION_RESOLVE_TIMEOUT_MS = 5_000;
/** Poll cadence for the session resolve (supervisor→witness latency). */
const SESSION_RESOLVE_POLL_MS = 50;

/** The minimal supertest surface the wrapper preserves. */
export type SupertestTest = Record<string, unknown>;

/** The supertest entry: a callable taking a URL string (host mode). */
export type SupertestLike = (url: string) => SupertestTest;

/** One supervisor-issued session credential (the fields the helper uses). */
interface SessionCredential {
  readonly sessionId: string;
  readonly sessionToken: string;
  readonly proxyUrl: string | null;
}

/** The reconciliation identity of the RUNNING test. */
interface CurrentIdentity {
  readonly testId: string;
  readonly file: string;
  readonly titlePath: string[];
}

/** Tests whose worker-side end is already announced (one per test). */
const WORKER_END_ANNOUNCED = new Set<string>();

/** Session credentials resolved per test id (one HTTP round-trip each). */
const RESOLVED_BY_TEST_ID = new Map<string, SessionCredential>();

/**
 * The title path of the running test: the suite chain's names, then the
 * leaf title (the same join the pack's Vitest reporter spools).
 */
function titlePathOfCurrent(current: {
  readonly name: string;
  readonly suite?: unknown;
  readonly parent?: unknown;
}): string[] {
  const segments: string[] = [];
  let ancestor: unknown = current.suite ?? current.parent;
  while (typeof ancestor === 'object' && ancestor !== null) {
    const suite = ancestor as { name?: string; type?: string; suite?: unknown; parent?: unknown };
    if (suite.type !== 'suite') break;
    segments.unshift(suite.name ?? '');
    ancestor = suite.suite ?? suite.parent;
  }
  segments.push(current.name);
  return segments;
}

/**
 * The reconciliation identity of the RUNNING test, exactly as the pack's
 * Vitest reporter spools it: `<repo-relative posix file>#<titlePath>`.
 *
 * Returns:
 *   CurrentIdentity | null: the identity, or null outside a test.
 */
function currentIdentity(): CurrentIdentity | null {
  const current = getCurrentTest();
  if (current === undefined || current === null) return null;
  const file =
    current.file !== undefined && current.file !== null
      ? fileRelativize(String(current.file.filepath))
      : null;
  if (file === null) return null;
  const titlePath = titlePathOfCurrent(current);
  return { file, titlePath, testId: runnerLogicalKey(file, titlePath) };
}

/**
 * Appends the running test's own `testBegin` to the run's lifecycle
 * spool so the trusted drain can open its session without waiting for
 * the runner's main-process reporter (see the call site). Best effort
 * by contract: a failed append only means the reporter's own begin
 * still has to arrive, never a crash and never a silent pass.
 *
 * Args:
 *   identity: the running test's reconciliation identity.
 *
 * Returns:
 *   void: nothing; the append is fire-and-forget.
 */
function spoolTestBegin(identity: CurrentIdentity): void {
  const stateDir = process.env[ENV_STATE_DIR];
  const runId = process.env[ENV_RUN_ID];
  if (stateDir === undefined || stateDir === '' || runId === undefined || runId === '') return;
  const claims = claimInjectionsFor(stateDir, identity.testId);
  appendSpoolEvent(spoolPathFor(stateDir, runId), {
    kind: 'testBegin',
    testId: identity.testId,
    // The SAME derived slot the pack's reporter writes (see
    // ./worker-slot.ts): vitest runs files in parallel, so a flat slot
    // would make two running tests fight over one session.
    workerIndex: vitestWorkerSlot(identity.file),
    file: identity.file,
    titlePath: identity.titlePath,
    project: null,
    ...(claims.length > 0 ? { claims } : {}),
  });
}

/**
 * Spools the running test's own `testEnd` — the WORKER-side end, with
 * NO outcome (only the runner's main process knows the result, and only
 * its reporter may state it).
 *
 * Vitest runs the tests of one file one at a time in one worker, and
 * the main process reports each finished test back over IPC: on a
 * loaded machine that report can trail by seconds. The next test's
 * begin therefore used to queue behind the PREVIOUS test's end, and its
 * session resolve timed out. Announcing the end here, in the same
 * process and the same order as the begin, removes that dependency: the
 * drain releases the worker slot and opens the next session at once,
 * while this test's outcome still arrives (and seals) from the
 * reporter's own end.
 *
 * Registered through `onTestFinished`, which vitest runs after the test
 * body AND after every `afterEach` hook and cleanup — the last worker
 * callback before the test's result is final, so no consumer hook can
 * lose its session to it. Best effort like the begin: a failed append
 * only means the reporter's own end still governs the seal.
 *
 * Args:
 *   identity: the finished test's reconciliation identity.
 *
 * Returns:
 *   void: nothing; the append is fire-and-forget.
 */
function spoolWorkerTestEnd(identity: CurrentIdentity): void {
  const stateDir = process.env[ENV_STATE_DIR];
  const runId = process.env[ENV_RUN_ID];
  if (stateDir === undefined || stateDir === '' || runId === undefined || runId === '') return;
  appendSpoolEvent(spoolPathFor(stateDir, runId), {
    kind: 'testEnd',
    testId: identity.testId,
    workerIndex: vitestWorkerSlot(identity.file),
    file: identity.file,
    titlePath: identity.titlePath,
    project: null,
    // No `outcome`: this event says the test is over, never how it went.
  });
}

/**
 * Registers the worker-side end for the RUNNING test (once per test:
 * a repeated registration is a re-delivery the drain ignores).
 *
 * Args:
 *   identity: the running test's reconciliation identity.
 *
 * Returns:
 *   void: nothing; the registration is best effort.
 */
function announceWorkerTestEnd(identity: CurrentIdentity): void {
  if (WORKER_END_ANNOUNCED.has(identity.testId)) return;
  WORKER_END_ANNOUNCED.add(identity.testId);
  try {
    onTestFinished(() => {
      spoolWorkerTestEnd(identity);
    });
  } catch {
    // Outside a test (or in a vitest that does not expose the hook):
    // the reporter's own end still seals the session, so this is a
    // missing optimisation, never a wrong verdict.
  }
}

/** Repo-relative posix form of an absolute module path (process.cwd()). */
function fileRelativize(path: string): string {
  const clean = path.replace(/^file:\/\//, '');
  return (isAbsolute(clean) ? relative(process.cwd(), clean) : clean).split('\\').join('/');
}

/**
 * In-flight per-test resolves: a caller JOINS the running resolve
 * instead of making a second one — a second resolve would meet the
 * witness's once-only hand-out (409) and seal the session
 * `credential-contested` against its own test. Keyed by test id, like
 * the settled cache.
 */
const PENDING_RESOLVES = new Map<string, Promise<SessionCredential>>();

/**
 * Resolves the supervisor-issued session credential for the RUNNING
 * test, exactly once per test: a settled resolve is served from the
 * cache, a running one is shared with every concurrent caller (the
 * per-test setup module starts the resolve before the body; a later
 * `gateforgeSupertest` call joins it — one resolve, one credential).
 *
 * Returns:
 *   Promise<SessionCredential>: the open session's credential.
 *
 * Throws:
 *   Error: when the wiring is absent, the test is not a gateforge-tagged
 *   vitest test, or no open session answers — fail closed.
 */
export function resolveCurrentSession(): Promise<SessionCredential> {
  const identity = currentIdentity();
  if (identity !== null) {
    const cached = RESOLVED_BY_TEST_ID.get(identity.testId);
    if (cached !== undefined) return Promise.resolve(cached);
    const pending = PENDING_RESOLVES.get(identity.testId);
    if (pending !== undefined) return pending;
  }
  const attempt = resolveCurrentSessionUncached();
  if (identity !== null) {
    PENDING_RESOLVES.set(identity.testId, attempt);
    // Handle BOTH branches so the bookkeeping chain never turns into an
    // unhandled rejection of its own; a caller-less rejection of
    // `attempt` itself stays unhandled on purpose (vitest fails the run
    // on unhandled rejections — the resolve fails closed even for a
    // test whose body never joins the promise).
    void attempt.then(
      () => PENDING_RESOLVES.delete(identity.testId),
      () => PENDING_RESOLVES.delete(identity.testId),
    );
  }
  return attempt;
}

/**
 * The uncached resolve: wiring and identity checks, the test's own
 * begin/end announcements, and the bounded poll for the open session.
 * Polls briefly: the drain opens the session asynchronously after the
 * reporter's testBegin event lands.
 *
 * Returns:
 *   Promise<SessionCredential>: the open session's credential.
 *
 * Throws:
 *   Error: when the wiring is absent, the test is not a gateforge-tagged
 *   vitest test, or no open session answers — fail closed.
 */
async function resolveCurrentSessionUncached(): Promise<SessionCredential> {
  const witnessUrl = process.env[ENV_WITNESS_URL];
  const runToken = process.env[ENV_RUN_TOKEN];
  if (
    witnessUrl === undefined ||
    witnessUrl === '' ||
    runToken === undefined ||
    runToken === '' ||
    process.env['GATEFORGE_STATE_DIR'] === undefined ||
    process.env['GATEFORGE_RUN_ID'] === undefined
  ) {
    throw new Error(
      humanMessage({
        type: 'witness-wiring-missing',
        detail:
          'this vitest test addresses the witness without the supervised wiring ' +
          `(missing ${ENV_WITNESS_URL} / ${ENV_RUN_TOKEN} / GATEFORGE_STATE_DIR / GATEFORGE_RUN_ID)`,
        nextAction: 'run under gateforge test-gates or the VitestRunnerAdapter',
      }),
    );
  }
  const identity = currentIdentity();
  if (identity === null) {
    throw new Error(
      humanMessage({
        type: 'witness-session-unknown-test',
        detail: 'gateforgeSupertest can only tag traffic inside a running vitest test',
        nextAction: 'call it from the test body',
      }),
    );
  }
  const cached = RESOLVED_BY_TEST_ID.get(identity.testId);
  if (cached !== undefined) return cached;
  // The lifecycle `testBegin` the drain opens this session from is
  // normally spooled by the pack's reporter — which runs in vitest's
  // MAIN process, whose event delivery trails the worker by as much as
  // the whole test (its transform and reporter work is not the test's).
  // The running test therefore announces its OWN begin before it waits:
  // the spool is the untrusted runner's channel either way, the drain's
  // open is idempotent for a repeated begin of the same test, and the
  // witness still refuses any identity outside the registered expected
  // set — so this races the reporter, it never widens what the suite can
  // prove.
  spoolTestBegin(identity);
  // The same reasoning, mirrored for the END of this test: the reporter
  // in the main process may be seconds behind, and the NEXT test of
  // this file would otherwise queue its begin behind that report. The
  // worker announces its own end (without an outcome — the reporter
  // alone states the verdict), so the drain can free the slot now.
  announceWorkerTestEnd(identity);
  // The window counts only time with NO session registered: a `202
  // {pending: true}` answer (response.ok, so it reaches this branch)
  // restarts it (plan 20261208_0505 P3g) — the snapshot's length is
  // the consumer adapters' decision, never a number Gateforge guesses.
  let deadline = Date.now() + SESSION_RESOLVE_TIMEOUT_MS;
  let lastDetail = 'no answer';
  while (Date.now() < deadline) {
    const response = await fetch(`${witnessUrl.replace(/\/$/, '')}/sessions/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [RUN_HEADER]: runToken },
      body: JSON.stringify({ testId: identity.testId, workerIndex: vitestWorkerSlot(identity.file) }),
    });
    if (response.ok) {
      const body = (await response.json()) as Partial<SessionCredential> & { pending?: unknown };
      if (body.pending === true) {
        deadline = Date.now() + SESSION_RESOLVE_TIMEOUT_MS;
        continue;
      }
      if (typeof body.sessionId === 'string' && body.sessionId !== '') {
        const credential: SessionCredential = {
          sessionId: body.sessionId,
          sessionToken: String(body.sessionToken ?? ''),
          proxyUrl: typeof body.proxyUrl === 'string' && body.proxyUrl !== '' ? body.proxyUrl : null,
        };
        RESOLVED_BY_TEST_ID.set(identity.testId, credential);
        return credential;
      }
      lastDetail = 'malformed resolve response';
    } else if (response.status !== 404) {
      lastDetail = `HTTP ${String(response.status)} from /sessions/resolve`;
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, SESSION_RESOLVE_POLL_MS));
  }
  throw new Error(
    humanMessage({
      type: 'witness-session-unresolved',
      detail: `no open witness session answered for test '${identity.testId}' within ${String(SESSION_RESOLVE_TIMEOUT_MS)}ms (${lastDetail})`,
      nextAction: 'run under the supervised window so the drain opens a session per started test',
    }),
  );
}

/**
 * Rewrites an app-origin URL onto the session proxy origin (same
 * loopback discipline as the Playwright page routing): the path, query,
 * and hash stay exactly as the suite addressed them.
 *
 * A base URL with no path of its own (`http://127.0.0.1:3000`) becomes
 * the bare proxy ORIGIN, never `<origin>/`: supertest concatenates the
 * per-request path onto the address it is handed, so a trailing slash
 * here would address `//api/accounts`.
 */
function rewriteThroughProxy(target: string, proxyUrl: string, appBaseUrl: string): string {
  if (appBaseUrl === '') return target;
  try {
    const app = new URL(appBaseUrl);
    const proxy = new URL(proxyUrl);
    const parsed = new URL(target, appBaseUrl);
    if (parsed.origin !== app.origin) return target;
    const bare = parsed.pathname === '/' && parsed.search === '' && parsed.hash === '';
    return `${proxy.origin}${bare ? '' : parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return target;
  }
}

/**
 * Wraps the suite's supertest entry with the gateforge session channel.
 *
 * Args:
 *   request: the suite's own supertest import (the callable). Only the
 *     URL-string host mode is supported: in-process supertest calls the
 *     app directly, which bypasses the witness proxy entirely.
 *
 * Returns:
 *   (target: string) => Promise<SupertestTest>: the tagged request
 *   factory. Pass it the app base URL (or an absolute URL) and AWAIT
 *   it: the session must be resolved from the supervisor before any
 *   request is addressed, so the suite reads
 *   `await (await gate(app)).post('/api/accounts').send(...)`. A
 *   non-string target (the app itself) throws immediately with the
 *   refusal, before any request is sent.
 */
export function gateforgeSupertest(request: SupertestLike): (target: string) => Promise<SupertestTest> {
  if (typeof request !== 'function') {
    throw new TypeError('gateforgeSupertest expects the supertest callable (the default export)');
  }
  return (target: unknown): Promise<SupertestTest> => {
    if (typeof target !== 'string' || target.trim() === '') {
      // The in-process mode fails LOUDLY: supertest would call the app
      // function/object directly, no packet ever crosses the session
      // proxy, and the "pass" would be counterfeit.
      throw new Error(
        humanMessage({
          type: 'in-process-client-refused',
          detail:
            'supertest was handed the app itself (in-process mode), which bypasses the gateforge ' +
            'session proxy entirely — such a request can never be witnessed evidence, so it is ' +
            'refused instead of silently passing',
          nextAction: 'pass the app base URL (await gate(baseUrl)), not the app instance',
        }),
      );
    }
    const appBaseUrl = process.env[ENV_APP_BASE_URL] ?? '';
    return (async () => {
      const credential = await resolveCurrentSession();
      if (credential.proxyUrl === null) {
        throw new Error(
          humanMessage({
            type: 'witness-proxy-missing',
            detail:
              'the witness issued no per-session proxy for this run — the run must wire an ' +
              'observation proxy so supertest traffic can be attributed to the session',
            nextAction: 'wire the witness with proxyTarget (test-gates does this for strict runs)',
          }),
        );
      }
      const rewritten = rewriteThroughProxy(target, credential.proxyUrl, appBaseUrl);
      const inner = await request(rewritten);
      // An unchanged target (not app-origin) is returned as-is. A
      // rewritten one addresses the session proxy, which refuses any
      // request without that session's token (handed out once by the
      // resolve): wrap the Test each request method returns so it
      // presents the credential.
      if (rewritten === target) return inner;
      const requestMethods: Record<string, true> = { get: true, post: true, put: true, patch: true, delete: true, head: true, options: true };
      return new Proxy(inner, {
        get(testObj, property) {
          const value = Reflect.get(testObj, property, testObj);
          if (typeof value !== 'function' || !(requestMethods[property as string] ?? false)) return value;
          return (...methodArgs: unknown[]) => {
            const test = (value as (...args: unknown[]) => SupertestTest).apply(testObj, methodArgs);
            const set = test['set'];
            if (typeof set !== 'function') return test;
            return (set as (name: string, value: string) => SupertestTest).call(
              test,
              SESSION_PROXY_TOKEN_HEADER,
              credential.sessionToken,
            );
          };
        },
      });
    })();
  };
}
