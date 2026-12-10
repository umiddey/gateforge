/**
 * Session-open readiness (plan 20261021_0030_gf_infra_visibility P4
 * rework, per Main's 08:5x review bullet): a session must be REGISTERED
 * the moment its open arrives — the drain re-opens the identical
 * (worker, testId) pair exactly once on a transport loss (the 5 s
 * client timeout included) and that retry is only a recovery because
 * the witness answers it with the SAME session — while a registered
 * session must not be USABLE until its Observe before-snapshots are
 * stored.
 *
 * Three gates:
 *  - an identical re-open of a pending session answers `202 {pending:
 *    true}` AT ONCE (plan 20261208_0505 P3g) and mints no second
 *    session; once the snapshots are stored the same re-open answers
 *    200 with the SAME session (the previous "register only after the
 *    snapshots" fix minted a second session plus proxy there — the
 *    orphan-session regression Main's review flagged);
 *  - /sessions/resolve answers a not-ready session `202 {pending:
 *    true}`, never a credential — the before-state must exist before
 *    the test acts (the plan's Forbidden invariant), and the fixture's
 *    bounded wait keeps polling on the pending answer;
 *  - a DIFFERENT test's open on the same worker while the bound
 *    session is still not ready unbinds that abandoned session and
 *    opens immediately: the abandoned session's credential never
 *    shipped (open response and resolve both gate on readiness), so
 *    the trusted supervisor's new open for the worker is the lifecycle
 *    signal that the previous test ended — the next test on that
 *    worker must never be 409-refused by a session whose response died
 *    with its transport.
 *
 * The real-timer waits here (adapter list delays, the pending-state
 * probe and the open-latency bound) are the SUBJECT: readiness is a
 * wall-clock property of the snapshot round, which deterministic fake
 * timers cannot produce (rule exception, named per the test-timer
 * rule).
 */
import { Agent, createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { startWitness, type WitnessHandle } from '../src/witness/server.js';
import { observePageBrowser } from '../src/witness/page-observer.js';
import type { ObservedPageVisit, PageVisitVerdict } from '../src/witness/page-observation.js';
import {
  ENV_FINGERPRINT_HEADER,
  RUN_HEADER,
  SESSION_PROXY_TOKEN_HEADER,
  VERIFIER_HEADER,
} from '../src/constants.js';

/** A started loopback fingerprint target and its closer. */
interface FingerprintTarget {
  url: string;
  stop: () => Promise<void>;
}

const RUN_ID = 'run-open-readiness';
const RUN_BEARER = 'token-open-readiness';
const VERIFIER_KEY = 'verifier-open-readiness';
const SLOW_MS = 1_500;
const FAST_MS = 250;
const FINGERPRINT = 'fp-open-readiness';
const SLOW_RESOURCE = 'r-slow';
const FAST_RESOURCE = 'r-fast';
const SLOW_CLAIM = `${SLOW_RESOURCE}:persistence:create`;
const FAST_CLAIM = `${FAST_RESOURCE}:persistence:create`;

/** Witnesses and targets started by the suite, stopped after it. */
const WITNESSES: WitnessHandle[] = [];
const TARGETS: FingerprintTarget[] = [];
const ADAPTER_DIRS: string[] = [];

afterAll(async () => {
  for (const witness of WITNESSES.splice(0)) await witness.stop();
  for (const target of TARGETS.splice(0)) await target.stop();
  for (const dir of ADAPTER_DIRS.splice(0)) rmSync(join(dir, '..'), { recursive: true, force: true });
});

/** Loopback target every adapter reads: answers GET with the marker header. */
async function startFingerprintTarget(): Promise<FingerprintTarget> {
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      [ENV_FINGERPRINT_HEADER]: FINGERPRINT,
    });
    res.end('{}');
  });
  // Real timer with a named subject: the adapter delay under test is a
  // wall-clock property (rule exception). This project's ES2023 lib has
  // no Promise.withResolvers (see the P1 concurrency test), so the
  // executor form stays.
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('fingerprint target failed to bind');
  }
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    stop: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

/** One adapter per resource, as the registry loads `.mjs` files. */
function adapterSource(resourceId: string, delayMs: number, baseUrl: string): string {
  return `
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
export default {
  read: async () => null,
  normalize: (body) => ({
    entityId: body === null || body === undefined ? null : body.id,
    fields: {},
  }),
  deletion: 'hard',
  environmentFingerprint: ${JSON.stringify(FINGERPRINT)},
  baseUrl: ${JSON.stringify(baseUrl)},
  list: async () => {
    await delay(${JSON.stringify(delayMs)});
    return [];
  },
  observe: { create: { method: 'POST', path: ${JSON.stringify(`/api/${resourceId}`)} } },
};
`;
}

/** Supervisor-channel headers: run token + verifier key (every gate needs these). */
function supervisorHeaders(): Record<string, string> {
  return {
    [RUN_HEADER]: RUN_BEARER,
    [VERIFIER_HEADER]: VERIFIER_KEY,
    'content-type': 'application/json',
  };
}

/** Narrows an untyped session-view body (open/resolve answer) to its credential. */
function sessionOf(body: unknown): { sessionId: string; sessionToken: string } {
  if (typeof body !== 'object' || body === null || !('sessionId' in body) || !('sessionToken' in body)) {
    throw new Error(`no session view in answer: ${JSON.stringify(body)}`);
  }
  const candidate = body as Record<string, unknown>;
  if (typeof candidate['sessionId'] !== 'string' || typeof candidate['sessionToken'] !== 'string') {
    throw new Error('session view carried non-string credential fields');
  }
  return { sessionId: candidate['sessionId'], sessionToken: candidate['sessionToken'] };
}

/** Narrows a session-view body to the proxy URL the test must not reach after a refusal. */
function proxyUrlOf(body: unknown): string {
  if (typeof body === 'object' && body !== null && 'proxyUrl' in body && typeof body.proxyUrl === 'string') {
    return body.proxyUrl;
  }
  throw new Error(`no proxyUrl in answer: ${JSON.stringify(body)}`);
}

/** Narrows an execution-trace body to its per-session id lists. */
function traceSessionIds(body: unknown): string[][] {
  if (typeof body !== 'object' || body === null || !('tests' in body)) {
    throw new Error(`no execution trace in answer: ${JSON.stringify(body)}`);
  }
  const candidate = body as { tests: unknown };
  if (!Array.isArray(candidate.tests)) throw new Error('execution trace carried no tests array');
  return candidate.tests.map((entry) => {
    if (typeof entry !== 'object' || entry === null || !('sessions' in entry)) {
      throw new Error('execution trace test carried no sessions');
    }
    const sessions = (entry as { sessions: unknown }).sessions;
    if (!Array.isArray(sessions)) throw new Error('execution trace sessions is no array');
    return sessions.map((session) => {
      const id = typeof session === 'object' && session !== null && 'sessionId' in session
        ? (session as { sessionId: unknown }).sessionId
        : undefined;
      if (typeof id !== 'string') throw new Error('traced session carried no sessionId');
      return id;
    });
  });
}

/** One fresh witness with the slow and the fast observe resource declared. */
async function startReadyWitness(): Promise<WitnessHandle> {
  const target = await startFingerprintTarget();
  TARGETS.push(target);
  const adaptersDir = join(mkdtempSync(join(tmpdir(), 'gf-open-readiness-')), 'adapters');
  ADAPTER_DIRS.push(adaptersDir);
  mkdirSync(adaptersDir, { recursive: true });
  writeFileSync(join(adaptersDir, `${SLOW_RESOURCE}.mjs`), adapterSource(SLOW_RESOURCE, SLOW_MS, target.url));
  writeFileSync(join(adaptersDir, `${FAST_RESOURCE}.mjs`), adapterSource(FAST_RESOURCE, FAST_MS, target.url));
  const witness = await startWitness({ runId: RUN_ID, token: RUN_BEARER, verifierKey: VERIFIER_KEY, adaptersDir });
  WITNESSES.push(witness);
  const bound = await fetch(`${witness.url}/runs/observe-declarations`, {
    method: 'POST',
    headers: supervisorHeaders(),
    body: JSON.stringify({ obligations: [SLOW_CLAIM, FAST_CLAIM] }),
  });
  expect(bound.status).toBe(200);
  return witness;
}

async function openSession(witness: WitnessHandle, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${witness.url}/sessions/open`, {
    method: 'POST',
    headers: supervisorHeaders(),
    body: JSON.stringify(body),
  });
}

async function resolveSession(witness: WitnessHandle, testId: string, workerIndex = 0): Promise<Response> {
  return fetch(`${witness.url}/sessions/resolve`, {
    method: 'POST',
    headers: supervisorHeaders(),
    body: JSON.stringify({ testId, workerIndex }),
  });
}

// Real timer shared by every gate's pending-state probe below; the wait
// IS the awaited condition (the snapshot round is wall-clock work, no
// event signals "still pending"), so fake timers cannot express it
// (rule exception, named per the test-timer rule). This project's
// ES2023 lib has no Promise.withResolvers (see the P1 concurrency test).
const wait = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

describe('session open registers at once but resolves only when ready (plan P4 rework)', () => {
  it('answers an identical re-open of a pending session 202 at once, then 200 with the SAME session once ready', async () => {
    const witness = await startReadyWitness();
    const openBody = { testId: 're-open-pending', workerIndex: 0, claims: [SLOW_CLAIM, FAST_CLAIM] };
    const firstPromise = openSession(witness, openBody);
    // The first open is now REGISTERED but its before-snapshots are
    // still running (1.5 s slow list). Give the registration a beat,
    // then re-open the identical (worker, testId) pair — the drain's
    // poll shape (plan 20261208_0505 P3g).
    await wait(200);
    const reOpen = await openSession(witness, openBody);
    // The pending re-open answers AT ONCE with no credential: the
    // drain keeps polling while the snapshots run.
    expect(reOpen.status).toBe(202);
    expect(await reOpen.json()).toEqual({ pending: true });
    const first = await firstPromise;
    expect(first.status).toBe(200);
    const firstSession = sessionOf(await first.json());
    // Exactly ONE session exists: without an expected set the trace
    // keys every session by its own id, so a second mint would appear
    // as a second test entry (and a second session proxy with it).
    const trace = await fetch(`${witness.url}/runs/execution-trace`, { headers: supervisorHeaders() });
    expect(trace.status).toBe(200);
    expect(traceSessionIds(await trace.json())).toEqual([[firstSession.sessionId]]);
    // Once ready, the identical re-open answers 200 with that one
    // session — still no second mint after the pending answer.
    const reOpened = await openSession(witness, openBody);
    expect(reOpened.status).toBe(200);
    const reOpenedSession = sessionOf(await reOpened.json());
    expect(reOpenedSession.sessionId).toBe(firstSession.sessionId);
    expect(reOpenedSession.sessionToken).toBe(firstSession.sessionToken);
    // Now that it is ready, the worker's resolve hands out that one
    // session.
    const resolved = await resolveSession(witness, 're-open-pending');
    expect(resolved.status).toBe(200);
    expect(sessionOf(await resolved.json()).sessionId).toBe(firstSession.sessionId);
  });

  it('answers resolve for a not-ready session 202 pending, then 200 once ready', async () => {
    const witness = await startReadyWitness();
    const openPromise = openSession(witness, {
      testId: 'resolve-gated',
      workerIndex: 0,
      claims: [SLOW_CLAIM, FAST_CLAIM],
    });
    // The session is registered but its before-state does not exist
    // yet: resolve answers `202 {pending: true}` (plan 20261208_0505
    // P3g) — still no credential, so a fixture can never act against a
    // half-open session; its bounded wait keeps polling on the pending
    // answer instead of acting.
    await wait(200);
    const pendingResolve = await resolveSession(witness, 'resolve-gated');
    expect(pendingResolve.status).toBe(202);
    expect(await pendingResolve.json()).toEqual({ pending: true });
    const opened = await openPromise;
    expect(opened.status).toBe(200);
    const session = sessionOf(await opened.json());
    const readyResolve = await resolveSession(witness, 'resolve-gated');
    expect(readyResolve.status).toBe(200);
    expect(sessionOf(await readyResolve.json()).sessionId).toBe(session.sessionId);
  });

  it('unbinds an abandoned still-pending session when the same worker opens a different test', async () => {
    const witness = await startReadyWitness();
    const slowOpenPromise = openSession(witness, {
      testId: 'abandoned-slow',
      workerIndex: 0,
      claims: [SLOW_CLAIM],
    });
    // The slow session is registered and snapshotting. The worker's
    // next test now opens: it must open on its OWN fast snapshot only —
    // never wait for the abandoned round, never be 409-refused. The
    // real-timer bound is the subject (waiting for the slow readiness
    // would blow the follower's own 5 s budget in production).
    await wait(200);
    const fastOpenedAt = performance.now();
    const fastOpen = await openSession(witness, {
      testId: 'next-fast',
      workerIndex: 0,
      claims: [FAST_CLAIM],
    });
    const fastElapsedMs = performance.now() - fastOpenedAt;
    expect(fastOpen.status).toBe(200);
    expect(fastElapsedMs).toBeLessThan(SLOW_MS);
    const fastSession = sessionOf(await fastOpen.json());
    // The abandoned session finishes its snapshots into its own record,
    // but stays unresolvable forever: its credential never shipped and
    // its worker binding is gone. Expectation updated by plan P4 finish
    // (Main 10:1x): the abandoned open answers the recorded FAILURE
    // (500) — never 200, whose session view would hand out a credential
    // every submission refuses.
    const slowOpen = await slowOpenPromise;
    expect(slowOpen.status).toBe(500);
    const slowBody: unknown = await slowOpen.json();
    const slowError =
      typeof slowBody === 'object' && slowBody !== null && 'error' in slowBody && typeof slowBody.error === 'string'
        ? slowBody.error
        : JSON.stringify(slowBody);
    expect(slowError).toMatch(/moved to a different test/);
    const slowResolve = await resolveSession(witness, 'abandoned-slow');
    expect(slowResolve.status).toBe(404);
    const fastResolve = await resolveSession(witness, 'next-fast');
    expect(fastResolve.status).toBe(200);
    expect(sessionOf(await fastResolve.json()).sessionId).toBe(fastSession.sessionId);
  });

  it('seals a not-ready session only after its before-snapshots finished (close)', async () => {
    const witness = await startReadyWitness();
    const openStartedAt = performance.now();
    const openPromise = openSession(witness, {
      testId: 'close-waits',
      workerIndex: 0,
      claims: [SLOW_CLAIM, FAST_CLAIM],
    });
    // The session is REGISTERED but its before-snapshots are running.
    // The open answer has not shipped, so the close learns the session
    // id from the supervisor trace (the drain's own read surface).
    await wait(200);
    const trace = await fetch(`${witness.url}/runs/execution-trace`, { headers: supervisorHeaders() });
    expect(trace.status).toBe(200);
    const [pendingId] = traceSessionIds(await trace.json()).flat();
    expect(typeof pendingId).toBe('string');
    const close = await fetch(`${witness.url}/sessions/close`, {
      method: 'POST',
      headers: supervisorHeaders(),
      body: JSON.stringify({ sessionId: pendingId, outcome: 'passed' }),
    });
    // The seal waited out the snapshot round: a late snapshot can never
    // store before-state into an already sealed session (plan P4 finish
    // item 2). Before the fix the close answered while the round ran.
    expect(close.status).toBe(200);
    expect(performance.now() - openStartedAt).toBeGreaterThanOrEqual(SLOW_MS);
    // Sealed: resolve refuses, and the open answer (snapshots long
    // done) still reports the session.
    const resolved = await resolveSession(witness, 'close-waits');
    expect(resolved.status).toBe(404);
    const opened = await openPromise;
    expect(opened.status).toBe(200);
    expect(sessionOf(await opened.json()).sessionId).toBe(pendingId);
  });

  it('releases a not-ready session only after its before-snapshots finished', async () => {
    const witness = await startReadyWitness();
    const openStartedAt = performance.now();
    const openPromise = openSession(witness, {
      testId: 'release-waits',
      workerIndex: 0,
      claims: [SLOW_CLAIM, FAST_CLAIM],
    });
    await wait(200);
    const trace = await fetch(`${witness.url}/runs/execution-trace`, { headers: supervisorHeaders() });
    expect(trace.status).toBe(200);
    const [pendingId] = traceSessionIds(await trace.json()).flat();
    expect(typeof pendingId).toBe('string');
    const release = await fetch(`${witness.url}/sessions/release`, {
      method: 'POST',
      headers: supervisorHeaders(),
      body: JSON.stringify({ sessionId: pendingId }),
    });
    // Same bounded wait as the close: the release seals the lifecycle
    // (outcome-pending) only after the before-state exists.
    expect(release.status).toBe(200);
    expect(performance.now() - openStartedAt).toBeGreaterThanOrEqual(SLOW_MS);
    const resolved = await resolveSession(witness, 'release-waits');
    expect(resolved.status).toBe(404);
    const opened = await openPromise;
    expect(opened.status).toBe(200);
    expect(sessionOf(await opened.json()).sessionId).toBe(pendingId);
  });

  it('hands a session credential out once: a second resolve is refused, seals the session, and leaves its proxy shut', async () => {
    const target = await startFingerprintTarget();
    TARGETS.push(target);
    const witness = await startWitness({
      runId: RUN_ID,
      token: RUN_BEARER,
      verifierKey: VERIFIER_KEY,
      proxyTarget: target.url,
    });
    WITNESSES.push(witness);
    const opened = await openSession(witness, { testId: 'resolve-once', workerIndex: 0 });
    expect(opened.status).toBe(200);
    const session = sessionOf(await opened.json());
    const first = await resolveSession(witness, 'resolve-once');
    expect(first.status).toBe(200);
    const proxyUrl = proxyUrlOf(await first.json());
    // A second resolve (the thief's, after the victim's): the credential was
    // already handed out, so the witness refuses it and seals the session.
    const second = await resolveSession(witness, 'resolve-once');
    expect(second.status).toBe(409);
    // The contested session's proxy is closed: a request through it fails at
    // the socket and never reaches the target.
    await expect(fetch(`${proxyUrl}/refused`)).rejects.toThrow();
    const close = await fetch(`${witness.url}/sessions/close`, {
      method: 'POST',
      headers: supervisorHeaders(),
      body: JSON.stringify({ sessionId: session.sessionId, outcome: 'passed' }),
    });
    expect(close.status).toBe(200);
    const trace = await fetch(`${witness.url}/runs/execution-trace`, { headers: supervisorHeaders() });
    expect(trace.status).toBe(200);
    expect(JSON.stringify(await trace.json())).toContain('credential-contested');
  });

  it('hands a session credential out once when a thief claims first: the victim second claim is refused and seals', async () => {
    const target = await startFingerprintTarget();
    TARGETS.push(target);
    const witness = await startWitness({
      runId: RUN_ID,
      token: RUN_BEARER,
      verifierKey: VERIFIER_KEY,
      proxyTarget: target.url,
    });
    WITNESSES.push(witness);
    const opened = await openSession(witness, { testId: 'victim-test', workerIndex: 1 });
    expect(opened.status).toBe(200);
    const session = sessionOf(await opened.json());
    // Another test on worker 0 claims worker 1's pair first: it gets the credential.
    const thief = await resolveSession(witness, 'victim-test', 1);
    expect(thief.status).toBe(200);
    const proxyUrl = proxyUrlOf(await thief.json());
    // The victim's own resolve is the second claim: refused, and the session seals.
    const victim = await resolveSession(witness, 'victim-test', 1);
    expect(victim.status).toBe(409);
    await expect(fetch(`${proxyUrl}/refused`)).rejects.toThrow();
    const close = await fetch(`${witness.url}/sessions/close`, {
      method: 'POST',
      headers: supervisorHeaders(),
      body: JSON.stringify({ sessionId: session.sessionId, outcome: 'passed' }),
    });
    expect(close.status).toBe(200);
    const trace = await fetch(`${witness.url}/runs/execution-trace`, { headers: supervisorHeaders() });
    expect(JSON.stringify(await trace.json())).toContain('credential-contested');
  });

  it('beats 102 Processing to verifier-keyed supervisor requests while snapshot work runs (plan 20261208_0505 P3h)', async () => {
    const witness = await startReadyWitness();
    // Raw node:http: undici's fetch hides 1xx answers, so the interim
    // beats are observable only here. The slow before-snapshot list
    // runs SLOW_MS (1 500 ms), past the first 1 000 ms beat. The
    // real-timer wait IS the subject — the beat cadence is a wall-clock
    // property of the witness's response stream, which deterministic
    // timers cannot produce (rule exception, named).
    const answer = await new Promise<{ status: number | undefined; beats: number }>(
      (resolveAnswer, rejectAnswer) => {
        // `information` is a ClientRequest event: the 1xx answers are
        // parsed BEFORE the final response object exists, so the
        // listener must ride the request, not the response.
        let beats = 0;
        const request = httpRequest(
          `${witness.url}/sessions/open`,
          { method: 'POST', headers: supervisorHeaders() },
          (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () => resolveAnswer({ status: response.statusCode, beats }));
          },
        );
        request.on('information', (info: { statusCode?: number }) => {
          if (info.statusCode === 102) beats += 1;
        });
        request.on('error', rejectAnswer);
        request.end(
          JSON.stringify({ testId: 'beats-while-snapshot', workerIndex: 0, claims: [SLOW_CLAIM, FAST_CLAIM] }),
        );
      },
    );
    expect(answer.status).toBe(200);
    // At least one 102 beat reached the supervisor request before the
    // final 200 (the snapshot round outlasted the beat period).
    expect(answer.beats).toBeGreaterThanOrEqual(1);
  });
});

/**
 * Page-observer settle loop (plan 20261210_0413 P3, cause H2b): an
 * observed page whose app fetch is still in flight can never finish it
 * once the page closes, yet the settle loop held the full
 * ENGINE_PAGE_VISIT_API_SETTLE_TIMEOUT_MS (15 s) bound — the wait the
 * same worker's next session open sits behind, because the release/seal
 * teardown awaits the observer close. The settle loop runs inside
 * observePageBrowser on a real CDP-attached chromium page, which the
 * startWitness harness above never starts (no engine browser), so this
 * gate drives the observer unit directly — real chromium, real held app
 * request, real timers: the subject IS the wall-clock bound (rule
 * exception, named per the test-timer rule).
 */

/** Loopback app: `/` serves a page firing a held fetch; `/api/held` never answers. */
async function startHeldApp(): Promise<{
  url: string;
  cdpPort: number;
  stop: () => Promise<void>;
}> {
  const server: Server = createServer((req, res) => {
    if (req.url === '/api/held') return; // held: the socket stays open, no answer ever ships
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><script>fetch("/api/held").catch(() => {});</script></body></html>');
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('held app failed to bind');
  const url = `http://127.0.0.1:${String(address.port)}`;
  // A free CDP port for chromium's --remote-debugging-port (grabbed and
  // released; the browser binds it next).
  const cdpPort = await new Promise<number>((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once('error', rejectPort);
    probe.listen(0, '127.0.0.1', () => {
      const probeAddress = probe.address();
      if (probeAddress === null || typeof probeAddress === 'string') {
        rejectPort(new Error('cdp port probe failed to bind'));
        return;
      }
      probe.close(() => resolvePort(probeAddress.port));
    });
  });
  return {
    url,
    cdpPort,
    stop: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
  };
}

describe('page observer settle loop ends at once when the observed page closes', () => {
  it('closing an observed page with a fetch still in flight ends its settle wait at once with the deadline verdict', async () => {
    const held = await startHeldApp();
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({
      headless: true,
      args: [`--remote-debugging-port=${String(held.cdpPort)}`],
    });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const visits: Array<{ visit: ObservedPageVisit; verdict: PageVisitVerdict }> = [];
      const observer = await observePageBrowser({
        debuggingPort: held.cdpPort,
        pages: [{ id: 'held', path: '/' }],
        errorMarkers: [],
        appOrigins: [held.url],
        isProxiedExchange: () => false,
        quietMs: 20,
        onVisit: (visit, verdict) => {
          visits.push({ visit, verdict });
        },
      });
      const heldRequest = page.waitForRequest(/\/api\/held/);
      await page.goto(`${held.url}/`);
      // The page's script fires the held fetch; the settle body is now
      // inside its bounded wait (quietMs 20 elapsed long before the
      // 15 s bound can).
      await heldRequest;
      await new Promise((resolve) => setTimeout(resolve, 200));
      // The fixture's own page close, then the seal teardown's observer
      // close: today the settle wait holds the close for the whole
      // bound even though the closed page can never finish the fetch.
      await page.close();
      const closedAt = performance.now();
      await observer.close();
      const elapsedMs = performance.now() - closedAt;
      // The wait must end AT ONCE with the outcome the deadline gives:
      // the fetch grades unsettled (fail closed) — the same verdict the
      // 15 s deadline would produce — instead of holding the session's
      // release/seal teardown for the whole bound.
      expect(elapsedMs).toBeLessThan(1_000);
      expect(visits.length).toBe(1);
      const [firstVisit] = visits;
      if (firstVisit === undefined) throw new Error('expected one visit');
      expect(firstVisit.visit.apiRequestsSettled).toBe(false);
      expect(firstVisit.verdict.pageId).toBe('held');
      expect(firstVisit.verdict.loads.satisfied).toBe(false);
      expect(firstVisit.verdict.loads.refusalReasons).toContain('PAGE_API_UNSETTLED');
      expect(firstVisit.verdict.dataOk.satisfied).toBe(false);
      expect(firstVisit.verdict.dataOk.refusalReasons).toContain('PAGE_API_UNSETTLED');
      await context.close();
    } finally {
      await browser.close();
      await held.stop();
    }
  }, 30_000);
});

/**
 * Session proxy teardown (plan 20261210_1230): a test that ends while one
 * of its requests is still in flight through its session proxy must not
 * hold the release/seal answer — the same worker's next session open
 * sits behind it, and the fixture gives that open 5 s. The ended proxy
 * drops its live connections; the exchange it already forwarded still
 * completes upstream and is recorded as before. Real timers: the subject
 * is Node's keep-alive socket on a closing server, a wall-clock property
 * (rule exception, named per the test-timer rule).
 */

const LATE_ANSWER_MS = 300;

/** Loopback app: `/api/early` answers at once, `/api/late` after LATE_ANSWER_MS and signals its arrival. */
async function startLateApp(): Promise<{ url: string; lateArrived: Promise<void>; stop: () => Promise<void> }> {
  let signalLate = (): void => {};
  const lateArrived = new Promise<void>((resolveArrived) => {
    signalLate = resolveArrived;
  });
  const server: Server = createServer((req, res) => {
    if (req.url === '/api/late') {
      signalLate();
      setTimeout(() => res.end('late'), LATE_ANSWER_MS);
      return;
    }
    res.end('early');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('late app failed to bind');
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    lateArrived,
    stop: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

/** One exchange through the session proxy on a keep-alive socket, as a browser keeps it; settles with the body or the socket error code. */
function viaProxy(proxyUrl: string, sessionToken: string, path: string, agent: Agent): Promise<string> {
  return new Promise<string>((settle) => {
    const req = httpRequest(new URL(path, proxyUrl), { agent, headers: { [SESSION_PROXY_TOKEN_HEADER]: sessionToken } });
    req.on('error', (error: NodeJS.ErrnoException) => settle(`error ${String(error.code)}`));
    req.on('response', (res: IncomingMessage) => {
      let body = '';
      res.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      res.on('end', () => settle(body));
      res.on('error', (error: NodeJS.ErrnoException) => settle(`error ${String(error.code)}`));
    });
    req.end();
  });
}

describe('a session proxy drops its open connections when the session ends', () => {
  const titles = {
    release:
      'releases a session at once while a request through its proxy is still in flight; the late exchange is still recorded',
    seal: 'seals an open session at once while a request through its proxy is still in flight',
  } as const;
  for (const ending of ['release', 'seal'] as const) {
    it(titles[ending], async () => {
      const app = await startLateApp();
      const witness = await startWitness({ runId: RUN_ID, token: RUN_BEARER, verifierKey: VERIFIER_KEY, proxyTarget: app.url });
      WITNESSES.push(witness);
      const agent = new Agent({ keepAlive: true });
      try {
        const opened = await openSession(witness, { testId: 't-a', workerIndex: 0 });
        expect(opened.status).toBe(200);
        const { sessionId } = sessionOf(await opened.json());
        const resolved = await resolveSession(witness, 't-a');
        expect(resolved.status).toBe(200);
        const credential: unknown = await resolved.json();
        const proxyUrl = proxyUrlOf(credential);
        const { sessionToken } = sessionOf(credential);
        expect(await viaProxy(proxyUrl, sessionToken, '/api/early', agent)).toBe('early');
        const late = viaProxy(proxyUrl, sessionToken, '/api/late', agent);
        await app.lateArrived;
        const endedAt = performance.now();
        const ended = await fetch(`${witness.url}/sessions/${ending === 'release' ? 'release' : 'close'}`, {
          method: 'POST',
          headers: supervisorHeaders(),
          body: JSON.stringify(ending === 'release' ? { sessionId } : { sessionId, outcome: 'failed' }),
        });
        expect(ended.status).toBe(200);
        // Before the fix the answer waited on the client's keep-alive socket (~6 s).
        expect(performance.now() - endedAt).toBeLessThan(1_000);
        // The finished test's client loses its socket; a new connection is refused.
        expect(await late).toMatch(/^error /);
        expect(await viaProxy(proxyUrl, sessionToken, '/api/early', new Agent())).toMatch(/^error /);
        // The same worker's next test opens at once.
        const next = await openSession(witness, { testId: 't-b', workerIndex: 0 });
        expect(next.status).toBe(200);
        // A released session that then closes passed issues its exchanges
        // record: the forwarded late exchange still completed upstream and
        // is in it, as before (a failed seal issues no evidence record).
        if (ending === 'release') {
          await wait(LATE_ANSWER_MS + 200);
          const closed = await fetch(`${witness.url}/sessions/close`, {
            method: 'POST',
            headers: supervisorHeaders(),
            body: JSON.stringify({ sessionId, outcome: 'passed' }),
          });
          expect(closed.status).toBe(200);
          const records = await fetch(`${witness.url}/records`, { headers: supervisorHeaders() });
          const recorded = JSON.stringify(await records.json());
          expect(recorded).toContain('/api/early');
          expect(recorded).toContain('/api/late');
        }
      } finally {
        agent.destroy();
        await app.stop();
      }
    }, 30_000);
  }
});
