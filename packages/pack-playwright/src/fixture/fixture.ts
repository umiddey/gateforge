/**
 * The gateforge Playwright fixture (plan §5.3, GF-24, invariant 6;
 * Phase 1: consumer-declared surface + supervisor-issued sessions).
 *
 * `test` is `test.extend` exposing the `evidence` fixture built from
 * {@link createEvidence} — the ONLY way tests interact with gateforge:
 * the trusted primitives (`ui`, `visible`, `persistence`, `http`,
 * `finalize`) submit witness-stamped records under the supervisor-issued
 * test session; there is no boolean escape hatch and no direct record
 * API. Tests that use engine-driven UI must extend this runner with a
 * declarative `surface` descriptor (`test.extend({ surface })`) — the
 * pack carries no application-specific selectors. Tests must
 * import `{ test, expect }` FROM A RUNNER EXTENDED LIKE THIS. Witnessed
 * runs automatically redirect consumer `@playwright/test` and `playwright/test`
 * imports here too; an uninstrumented test produces no browser records.
 *
 * API requests made from test code are never E2E evidence. Test-owned
 * `request` contexts ride the session proxy with a test-code marker for
 * the HTTP ledger; owned `page.request`/`context.request` stay direct.
 */
import { chromium, firefox, webkit, request as playwrightRequest } from 'playwright';
import type { Page, TestInfo } from 'playwright/test';
import { createServer as createTcpServer } from 'node:net';
import { once } from 'node:events';
import type { APIRequestContext, Browser, BrowserContext, CDPSession, Response, Route } from 'playwright/test';

import { expect, test as base } from './consumer-runner.js';
import { setTimeout as delay } from 'node:timers/promises';
import { ENV_WITNESS_URL, SESSION_PROXY_REFUSAL_HEADER, SESSION_PROXY_TOKEN_HEADER } from '../constants.js';
import {
  createEvidence,
  type EvidenceApi,
  type SurfaceDescriptor,
} from './evidence.js';
import { wrapRequestContext } from './api-request.js';
import { WitnessClient, type SessionPageObserverFlushRequest } from './witness-client.js';
import type { SessionCredential } from '../witness/types.js';
const browserDebuggingPorts = new WeakMap<Browser, number>();
const unavailableInitiatorBrowsers = new Set<string>();

/**
 * The stable marker every fixture error carries when Gateforge itself
 * could not provide its machinery (plan 20261021_0030_gf_infra_visibility,
 * P2 item 1): the runner's error message starts with it, the CLI's
 * progress stream classifies the failure `infra` from exactly that
 * prefix, and the marker survives into failures.json. MUST equal the
 * `INFRA_FAILURE_MARKER` copy in `packages/cli/src/progress.ts`.
 */
export const INFRA_FAILURE_MARKER = '[gateforge:infra] ';

/**
 * Flushes this test's page observations to the witness. A flush failure
 * must never fail the app's own passing test: the failure is surfaced as
 * one diagnostic line and page proof stays fail closed (a missing record
 * is an unproven obligation, never a satisfied one).
 */
export async function flushPageObserverEvidence(
  witness: Pick<WitnessClient, 'flushPageObserver'>,
  request: SessionPageObserverFlushRequest,
): Promise<void> {
  try {
    await witness.flushPageObserver(request);
  } catch (error) {
    console.error(
      `gateforge: page observation flush failed (${error instanceof Error ? error.message : String(error)}); page proof for this test stays missing`,
    );
  }
}

async function availableDebuggingPort(): Promise<number> {
  const server = createTcpServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Could not allocate a Chromium debugging port.');
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

/**
 * Resolves the supervisor-issued session for one (testId, workerIndex)
 * pair, polling until the deadline: the trusted reporter's session open
 * and the worker's first resolve race, so a bounded wait absorbs the
 * dispatch latency.
 *
 * Args:
 *   witness: the witness client.
 *   testId: the runner-side test id the session was opened under.
 *   workerIndex: the worker slot the session was opened under.
 *   timeoutMs: how long to wait for the session to appear.
 *
 * Returns:
 *   Promise<SessionCredential | null>: the open session, or null at the
 *   deadline.
 */
async function resolveSessionBounded(
  witness: WitnessClient,
  testId: string,
  workerIndex: number,
  timeoutMs: number,
): Promise<SessionCredential | null> {
  // The window counts only time with NO session registered (plan
  // 20261208_0505 P3g): a `202 {pending: true}` answer means the
  // session IS registered and its before-snapshot is still running, so
  // it restarts the window — the snapshot's length is the consumer's
  // adapters' decision, never a number this fixture guesses.
  let deadline = Date.now() + timeoutMs;
  let session = await witness.resolveSession({ testId, workerIndex });
  while (session === null || 'pending' in session) {
    if (session === null) {
      if (Date.now() >= deadline) return null;
    } else {
      deadline = Date.now() + timeoutMs;
    }
    await delay(100);
    session = await witness.resolveSession({ testId, workerIndex });
  }
  return session;
}

/** The project's `use.baseURL`, when it is a non-empty string. */
function projectBaseURL(testInfo: TestInfo): string | undefined {
  const baseURL: unknown = testInfo.project.use['baseURL'];
  return typeof baseURL === 'string' && baseURL !== '' ? baseURL : undefined;
}


interface CdpInitiatorFrame {
  url?: string;
  scriptId?: string;
}

interface CdpScriptParsedEvent {
  scriptId?: string;
  executionContextId?: number;
  executionContextAuxData?: { isDefault?: boolean; type?: string };
}

interface CdpExecutionContextCreatedEvent {
  context?: { id?: number; name?: string };
}

interface CdpInitiatorStack {
  callFrames?: CdpInitiatorFrame[];
  parent?: CdpInitiatorStack;
}

interface CdpRequestInitiatorEvent {
  request: { method: string; url: string };
  initiator?: { stack?: CdpInitiatorStack };
}

/**
 * Attaches Chromium's script initiator to requests in arrival order.
 * Missing CDP events deliberately remain unknown and preserve prior behavior.
 */
interface InitiatorTracking {
  session: CDPSession;
  classify(method: string, url: string): Promise<'page' | 'test-code' | 'unknown'>;
}

function isPlaywrightUtilityWorldContext(name: string | undefined): boolean {
  return name?.startsWith('__playwright_utility_world_') === true;
}

/** Match CDP network events to route callbacks after session-proxy rewrites. */
function initiatorCacheKey(method: string, url: string): string {
  try {
    return `${method} ${new URL(url).pathname}`;
  } catch {
    return `${method} ${url}`;
  }
}

function utilityScriptVerdict(
  scriptId: string,
  utilityScripts: ReadonlySet<string>,
  scriptAuxById: ReadonlyMap<string, { isDefault?: boolean; type?: string }>,
  contextNameById: ReadonlyMap<number, string>,
  scriptContextById: ReadonlyMap<string, number>,
): 'page' | 'test-code' | 'unknown' {
  if (utilityScripts.has(scriptId)) return 'page';
  const aux = scriptAuxById.get(scriptId);
  if (aux === undefined) return 'unknown';
  if (aux.type !== 'isolated' || aux.isDefault === true) return 'test-code';
  const contextId = scriptContextById.get(scriptId);
  const contextName = contextId === undefined ? undefined : contextNameById.get(contextId);
  if (contextName === undefined) return 'unknown';
  return isPlaywrightUtilityWorldContext(contextName) ? 'page' : 'test-code';
}

function playwrightUtilityWorldVerdict(
  stack: CdpInitiatorStack | undefined,
  utilityScripts: ReadonlySet<string>,
  scriptAuxById: ReadonlyMap<string, { isDefault?: boolean; type?: string }>,
  contextNameById: ReadonlyMap<number, string>,
  scriptContextById: ReadonlyMap<string, number>,
): 'page' | 'test-code' | 'unknown' {
  let deepest = stack;
  while (deepest?.parent !== undefined) deepest = deepest.parent;
  const frames = deepest?.callFrames ?? [];
  const outermost = frames.at(-1);
  if (outermost === undefined) return 'unknown';
  if (outermost.url) return 'page';
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    const frame = frames[index];
    if (frame === undefined) continue;
    if (frame.url) return 'page';
    if (frame.scriptId === undefined) continue;
    const scriptVerdict = utilityScriptVerdict(
      frame.scriptId,
      utilityScripts,
      scriptAuxById,
      contextNameById,
      scriptContextById,
    );
    if (scriptVerdict === 'page') return 'page';
    if (scriptVerdict === 'unknown') return 'unknown';
  }
  return 'test-code';
}

async function attachInitiatorTracking(page: Page, appOrigins: readonly URL[]): Promise<InitiatorTracking> {
  const session = await page.context().newCDPSession(page);
  const pending = new Map<string, Array<CdpInitiatorStack | undefined>>();
  // Route callbacks that arrived before their CDP event, oldest first.
  const waiting = new Map<string, Array<(verdict: 'page' | 'test-code' | 'unknown') => void>>();
  const scriptAuxById = new Map<string, { isDefault?: boolean; type?: string }>();
  const scriptContextById = new Map<string, number>();
  const contextNameById = new Map<number, string>();
  const utilityScripts = new Set<string>();
  const utilityContextIds = new Set<number>();
  const markUtilityScriptsForContext = (contextId: number): void => {
    for (const [scriptId, mappedContextId] of scriptContextById) {
      if (mappedContextId === contextId) utilityScripts.add(scriptId);
    }
  };
  const verdictForStack = async (stack: CdpInitiatorStack | undefined): Promise<'page' | 'test-code' | 'unknown'> => {
    let verdict = playwrightUtilityWorldVerdict(
      stack,
      utilityScripts,
      scriptAuxById,
      contextNameById,
      scriptContextById,
    );
    if ((verdict === 'test-code' || verdict === 'unknown') && stack !== undefined) {
      await delay(200);
      verdict = playwrightUtilityWorldVerdict(
        stack,
        utilityScripts,
        scriptAuxById,
        contextNameById,
        scriptContextById,
      );
    }
    return verdict;
  };
  // EVERY app origin this session routes, not just the primary one: an
  // unclassified request on a declared second app would otherwise be
  // graded `unknown` and lose the test-code marking it must keep.
  const appOriginPrefixes = appOrigins.map((origin) => `${origin.origin}/`);
  session.on('Debugger.scriptParsed', (event: CdpScriptParsedEvent) => {
    if (event.scriptId === undefined) return;
    if (event.executionContextAuxData !== undefined) {
      scriptAuxById.set(event.scriptId, event.executionContextAuxData);
    }
    if (event.executionContextId !== undefined) {
      scriptContextById.set(event.scriptId, event.executionContextId);
      if (utilityContextIds.has(event.executionContextId)) {
        utilityScripts.add(event.scriptId);
      }
      const contextName = contextNameById.get(event.executionContextId);
      if (isPlaywrightUtilityWorldContext(contextName)) {
        utilityScripts.add(event.scriptId);
      }
    }
  });
  session.on('Runtime.executionContextCreated', (event: CdpExecutionContextCreatedEvent) => {
    const context = event.context;
    if (context?.id === undefined) return;
    contextNameById.set(context.id, context.name ?? '');
    if (isPlaywrightUtilityWorldContext(context.name)) {
      utilityContextIds.add(context.id);
      markUtilityScriptsForContext(context.id);
    }
  });
  session.on('Network.requestWillBeSent', (event: CdpRequestInitiatorEvent) => {
    if (!appOriginPrefixes.some((prefix) => event.request.url.startsWith(prefix))) return;
    let deepest = event.initiator?.stack;
    while (deepest?.parent !== undefined) deepest = deepest.parent;
    const key = initiatorCacheKey(event.request.method, event.request.url);
    const waiter = waiting.get(key)?.shift();
    if (waiter !== undefined) {
      void verdictForStack(deepest).then(waiter);
      return;
    }
    const queue = pending.get(key) ?? [];
    queue.push(deepest);
    pending.set(key, queue);
  });
  await session.send('Network.enable');
  await session.send('Debugger.enable');
  await session.send('Runtime.enable');
  await session.send('Debugger.setAsyncCallStackDepth', { maxDepth: 32 });
  return {
    session,
    classify(method, url) {
      const key = initiatorCacheKey(method, url);
      const queue = pending.get(key);
      if (queue !== undefined && queue.length > 0) {
        const stack = queue.shift();
        if (queue.length === 0) pending.delete(key);
        return verdictForStack(stack);
      }
      // A burst of requests can deliver a CDP event just after its route
      // callback. Wait for that event only, never a fixed pause: a fixed
      // pause shifts the app's request timing. No event in 50 ms: unknown.
      return new Promise((resolve) => {
        const waiters = waiting.get(key) ?? [];
        const timer = setTimeout(() => {
          const index = waiters.indexOf(settle);
          if (index >= 0) waiters.splice(index, 1);
          resolve('unknown');
        }, 50);
        const settle = (verdict: 'page' | 'test-code' | 'unknown'): void => {
          clearTimeout(timer);
          resolve(verdict);
        };
        waiters.push(settle);
        waiting.set(key, waiters);
      });
    },
  };
}
/** One app origin this session routes, and the proxy that fronts it. */
interface SessionProxyRoute {
  /** The origin the page's requests carry. */
  appOrigin: URL;
  /** The session's per-session proxy for exactly that origin. */
  sessionOrigin: URL;
  /** The session credential every request to that proxy must present. */
  sessionToken: string;
}

/**
 * Routes browser requests for every CONFIGURED app origin through the
 * supervisor-issued session proxy of that origin, preserving the app URL
 * and path.
 *
 * A run may declare more than one app origin (`.gateforge.yml`
 * `additionalAppOrigins`): a consumer whose tests drive a platform admin
 * console beside the tenant app loads both, and traffic on the second one
 * used to pass unwitnessed — the test passed and earned nothing. Each
 * origin rewrites onto ITS OWN session proxy, and both land on the same
 * session, so attribution and claims are unchanged.
 *
 * Every OTHER origin the page requests is passed to remaining routes
 * untouched, preserving the consumer's handlers for third-party assets.
 * When an origin is on a routed app's own host (or loopback) it is also a
 * silent ORIGIN MISMATCH: the page is talking to an app origin Gateforge
 * never configured, so nothing it fetches can reach the session proxy.
 * `onUnroutedOrigin` reports those origins so the witness's zero-traffic
 * note can name the real cause (plan 0.9.2 item F). It is diagnostic text:
 * no record, no verdict.
 *
 * Args:
 *   page: Playwright page used by the current test.
 *   appBaseURL: the primary app origin from the operator.
 *   sessionProxyURL: that origin's dedicated session-proxy origin.
 *   sessionToken: that session's credential — the proxy refuses any
 *     request that does not present it.
 *   onUnroutedOrigin: optional sink for unrouted same-host origins.
 *   initiatorForRequest: optional UI-vs-test-code classifier.
 *   additionalProxies: the DECLARED further origins and their proxies
 *     (from the session credential), when the run declares any.
 */
export async function routePageThroughSessionProxy(
  page: Page,
  appBaseURL: string,
  sessionProxyURL: string,
  sessionToken: string,
  onUnroutedOrigin?: (origin: string) => void,
  initiatorForRequest?: (method: string, url: string) => Promise<'page' | 'test-code' | 'unknown'>,
  additionalProxies: readonly { appOrigin: string; proxyUrl: string }[] = [],
): Promise<void> {
  if (typeof sessionToken !== 'string' || sessionToken === '') {
    // A caller still on the 0.25 signature passes a function or undefined
    // here; tagging that as a header value would seal the session. Fail
    // at the CALL, naming the migration.
    throw new TypeError(
      'routePageThroughSessionProxy: the 4th argument is now the session token (0.26.0); pass session.sessionToken ' +
        'from the session whose proxyUrl you pass',
    );
  }
  const routes = sessionProxyRoutes(appBaseURL, sessionProxyURL, sessionToken, additionalProxies);
  if (routes.length === 0) return;

  // A refusal the page can see fails the test at once (route.fallback()
  // skipped by a test's route.continue(), an unrouted page, ...).
  page.on('response', sessionProxyRefusalListener(routes, (reason) => page.close({ reason })));
  await page.route('**/*', sessionProxyRoute(routes, onUnroutedOrigin, initiatorForRequest));
}

/**
 * The session's app-origin routing table: one entry per origin that
 * actually needs a rewrite, validated exactly as the single-origin case
 * always was (same loopback HTTP host, or no rewrite at all).
 *
 * Args:
 *   appBaseURL: the primary app origin from the operator, or null when the
 *     suite configured none.
 *   sessionProxyURL: that origin's dedicated session-proxy origin, or null
 *     when this session has no primary proxy (nothing to rewrite).
 *   additionalProxies: the declared further origins and their proxies.
 *
 * Returns:
 *   SessionProxyRoute[]: the entries to rewrite, primary first.
 *
 * Raises:
 *   Error: when a session proxy does not share its app origin's loopback
 *     HTTP host — the proxy would answer with the wrong `Host`.
 */
function sessionProxyRoutes(
  appBaseURL: string | null,
  sessionProxyURL: string | null,
  sessionToken: string,
  additionalProxies: readonly { appOrigin: string; proxyUrl: string }[],
): SessionProxyRoute[] {
  const candidates: Array<{ appOrigin: string; proxyUrl: string }> = [
    ...(appBaseURL !== null && sessionProxyURL !== null ? [{ appOrigin: appBaseURL, proxyUrl: sessionProxyURL }] : []),
    ...additionalProxies,
  ];
  const routes: SessionProxyRoute[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const appOrigin = new URL(candidate.appOrigin);
    const sessionOrigin = new URL(candidate.proxyUrl);
    if (
      appOrigin.protocol !== 'http:' ||
      sessionOrigin.protocol !== appOrigin.protocol ||
      sessionOrigin.hostname !== appOrigin.hostname
    ) {
      throw new Error('Gateforge session proxy and app base must share the same loopback HTTP host');
    }
    if (appOrigin.origin === sessionOrigin.origin || seen.has(appOrigin.origin)) continue;
    seen.add(appOrigin.origin);
    routes.push({ appOrigin, sessionOrigin, sessionToken });
  }
  return routes;
}

function sessionProxyRoute(
  routes: readonly SessionProxyRoute[],
  onUnroutedOrigin?: (origin: string) => void,
  initiatorForRequest?: (method: string, url: string) => Promise<'page' | 'test-code' | 'unknown'>,
): (route: Route) => Promise<void> {
  return async (route) => {
    const requestURL = new URL(route.request().url());
    const routed = routes.find((entry) => requestURL.origin === entry.appOrigin.origin);
    if (routed === undefined) {
      // A page left ON the proxy origin (a relative redirect never moved
      // it back to the app origin) is still this session's own channel:
      // it must present the session credential or the proxy refuses it.
      // Tagged and fallen through — never reported as an unrouted origin.
      const sameSession = routes.find((entry) => requestURL.origin === entry.sessionOrigin.origin);
      if (sameSession !== undefined) {
        await route.fallback({
          headers: { ...route.request().headers(), [SESSION_PROXY_TOKEN_HEADER]: sameSession.sessionToken },
        });
        return;
      }
      if (onUnroutedOrigin !== undefined && isAppHostOrigin(requestURL, routes)) {
        onUnroutedOrigin(requestURL.origin);
      }
      await route.fallback();
      return;
    }
    const originalURL = requestURL.href;
    requestURL.host = routed.sessionOrigin.host;
    const initiator = await initiatorForRequest?.(route.request().method(), originalURL);
    const headers: Record<string, string> = {
      ...route.request().headers(),
      'x-gateforge-resource-type': route.request().resourceType(),
      [SESSION_PROXY_TOKEN_HEADER]: routed.sessionToken,
    };
    if (initiator === 'test-code') headers['x-gateforge-initiator'] = 'test-code';
    // Yield to consumer context routes while carrying the session rewrite.
    // continue() would skip their stubs and change the test's response.
    await route.fallback({ url: requestURL.href, headers });
  };
}

/** A Playwright `response` listener built by {@link sessionProxyRefusalListener}. */
type SessionProxyRefusalListener = (response: Response) => void;

/**
 * The fail-fast response listener: a session proxy's OWN 403 carries
 * SESSION_PROXY_REFUSAL_HEADER, and nothing else does (the proxy strips
 * that header from every forwarded app response; an app 403 passes
 * through untouched). A response carrying it means this session is
 * sealed `credential-contested` and the test cannot pass, so `close`
 * runs ONCE with a reason that names the fix — the pending Playwright
 * action rejects with it instead of the test hanging to its timeout.
 *
 * Args:
 *   routes: the session's routing table (only refusals from the
 *     session's own proxy origins react).
 *   close: the ORIGINAL close (context.close/page.close), never a
 *     wrapper that flushes evidence for a sealed session.
 *
 * Returns:
 *   SessionProxyRefusalListener: for `context.on('response', …)` or
 *   `page.on('response', …)`.
 */
function sessionProxyRefusalListener(
  routes: readonly SessionProxyRoute[],
  close: (reason: string) => Promise<void>,
): SessionProxyRefusalListener {
  let closed = false;
  return (response) => {
    if (closed) return;
    const refused = response.headers()[SESSION_PROXY_REFUSAL_HEADER];
    if (refused === undefined) return;
    const url = new URL(response.url());
    if (!routes.some((entry) => url.origin === entry.sessionOrigin.origin)) return;
    closed = true;
    // One line, within the CLI's MAX_STREAM_TEXT: the failure line carries
    // the refused request, the cause, the seal, and the fix — so the
    // test's output names route.fallback() before the cap truncates.
    const reason =
      `Gateforge session proxy refused ${response.request().method()} ${url.pathname}: no session token, session ` +
      'sealed credential-contested; pass it on with route.fallback(), not route.continue().';
    void close(reason).catch(() => undefined);
  };
}

/**
 * Whether an unrouted origin is a plausible app origin at all: the host of
 * an origin this session DOES route, or loopback (where every local
 * deployment lives). A CDN or an analytics host is not a mismatch and is
 * never reported.
 */
function isAppHostOrigin(url: URL, routes: readonly SessionProxyRoute[]): boolean {
  return routes.some((entry) => url.hostname === entry.appOrigin.hostname) || isLoopbackHostname(url.hostname);
}

/** Loopback in the three forms a browser URL can carry it. */
function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '::1' || hostname === '[::1]' || /^127\./.test(hostname);
}

/** Distinct origins one session reports (see the witness-side cap). */
const UNROUTED_ORIGIN_CAP = 5;

/**
 * The diagnostic sink the browser routing fixture hands to
 * {@link routePageThroughSessionProxy}: it hands each distinct unrouted
 * origin to the witness for THIS session, which quotes it in the
 * zero-traffic note.
 *
 * It can never affect the run: reports are fire-and-forget (a page load
 * never waits on the witness) and a failed one is dropped — the claim
 * blocks either way, and the only thing lost is the hint.
 */
export interface UnroutedOriginReporter {
  /** The sink to pass as `onUnroutedOrigin`. */
  report(origin: string): void;
  /** The distinct origins this reporter has accepted, in first-seen order. */
  readonly origins: readonly string[];
  /** Resolves once every report sent so far has settled. */
  settled(): Promise<void>;
}

/**
 * Builds the session's origin reporter.
 *
 * Args:
 *   witness: the session's witness client.
 *   session: the session the report belongs to (its own, never another's).
 *   appBaseURL: the primary base URL the fixture routes.
 *   additionalAppOrigins: the run's DECLARED further app origins. They are
 *     routed too, so a report naming one would be the fixture accusing
 *     itself of a mismatch it does not have.
 *
 * Returns:
 *   UnroutedOriginReporter: the bounded, non-blocking reporter.
 */
export function createUnroutedOriginReporter(options: {
  witness: WitnessClient;
  session: { sessionId: string; sessionToken: string };
  appBaseURL: string;
  additionalAppOrigins?: readonly string[];
}): UnroutedOriginReporter {
  const appBaseUrl = new URL(options.appBaseURL).origin;
  const routedOrigins = [appBaseUrl, ...(options.additionalAppOrigins ?? []).map((url) => new URL(url).origin)];
  const origins: string[] = [];
  const inFlight = new Set<Promise<unknown>>();
  return {
    origins,
    report(origin: string): void {
      if (routedOrigins.includes(origin) || origins.includes(origin)) return;
      if (origins.length >= UNROUTED_ORIGIN_CAP) return;
      origins.push(origin);
      // Diagnostic only: the witness may refuse (a sealed session, a
      // malformed origin) and the page must never learn about it.
      const sent = options.witness
        .reportSessionPageOrigins({
          sessionId: options.session.sessionId,
          sessionToken: options.session.sessionToken,
          appBaseUrl,
          origins: [origin],
        })
        .catch(() => undefined);
      inFlight.add(sent);
      void sent.then(() => inFlight.delete(sent));
    },
    async settled(): Promise<void> {
      while (inFlight.size > 0) await Promise.all([...inFlight]);
    },
  };
}

/** Fixture map this pack adds to every test. */
export type EvidenceFixtures = {
  /** Test-scoped routing for every page, including consumer-owned contexts. */
  browserPages: void;
  surface: SurfaceDescriptor | undefined;
  /** The trusted evidence primitive surface for the running test. */
  evidence: EvidenceApi;
};

/**
 * The runner the evidence fixtures extend. Page observation needs a
 * Chromium debugging port, so only then does it replace Playwright's
 * worker-scoped `browser`. The replacement is registered at module load,
 * and ONLY when the supervisor enabled page observation: a worker-scoped
 * override changes Playwright's worker hash, and tests whose runners
 * differ in it are scheduled in separate worker groups. A suite mixing
 * this runner with Playwright's own would then no longer run in file
 * order (an order-dependent suite breaks), for a port nothing reads.
 */
const browserRunner =
  process.env['GATEFORGE_PAGE_OBSERVATION_ENABLED'] === '1'
    ? base.extend({
        browser: async ({ browserName, launchOptions }, use) => {
          const browserType = { chromium, firefox, webkit }[browserName];
          const witnessed = Boolean(process.env[ENV_WITNESS_URL]) && browserName === 'chromium';
          const debuggingPort = witnessed ? await availableDebuggingPort() : null;
          const args = (launchOptions.args ?? []).filter((arg) => !arg.startsWith('--remote-debugging-port='));
          const browser = await browserType.launch({
            ...launchOptions,
            args: [...args, ...(debuggingPort === null ? [] : [`--remote-debugging-port=${debuggingPort}`])],
          });
          if (debuggingPort !== null) browserDebuggingPorts.set(browser, debuggingPort);
          try {
            await use(browser);
          } finally {
            browserDebuggingPorts.delete(browser);
            await browser.close();
          }
        },
      })
    : base;

/**
 * The extended test runner. Surface-independent evidence channels have
 * no surface requirement; the first UI call fails closed if no surface
 * was wired.
 */
const extended = browserRunner.extend<EvidenceFixtures>({
  browserPages: [async ({ browser, browserName }, use, testInfo) => {
    if (!process.env[ENV_WITNESS_URL]) {
      await use(undefined);
      return;
    }
    const appBaseURL = process.env['GATEFORGE_APP_BASE_URL']?.trim();
    const witness = new WitnessClient();
    const session = await resolveSessionBounded(witness, testInfo.testId, testInfo.workerIndex, 5_000);
    if (session === null) {
      throw new Error(`${INFRA_FAILURE_MARKER}No supervisor-issued witness session for ${testInfo.testId}.`);
    }
    // The auto fixture also runs for tests that never create a context or
    // page. Require app routing configuration only at those browser edges.
    //
    // The routing table is built from the SESSION CREDENTIAL, never from a
    // suite-side variable: which origins exist is controller-held (the
    // owner's `.gateforge.yml` declaration, resolved by the CLI into the
    // witness's per-session proxies), so a test process cannot widen its
    // own routing by setting an environment variable.
    const additionalProxies = session.additionalProxyUrls ?? [];
    const appOrigins =
      appBaseURL === undefined
        ? null
        : [new URL(appBaseURL), ...additionalProxies.map((entry) => new URL(entry.appOrigin))];
    const appOriginPrefixes = appOrigins === null ? null : appOrigins.map((origin) => `${origin.origin}/`);
    const routes = sessionProxyRoutes(appBaseURL ?? null, session.proxyUrl, session.sessionToken, additionalProxies);
    let pageObserverRegistered = false;
    const debuggingPort = browserDebuggingPorts.get(browser);
    // Authority cutover (0.13): the request carries ONLY session
    // credentials + the debugging port. Grading configuration is
    // controller-held (supervisor-registered page-observation context);
    // a registration the witness refuses (tampered session, unbound
    // context) is surfaced and never retried from suite-side state.
    if (debuggingPort !== undefined && process.env['GATEFORGE_PAGE_OBSERVATION_ENABLED'] === '1') {
      try {
        await witness.registerPageObserver({
          sessionId: session.sessionId,
          sessionToken: session.sessionToken,
          testId: session.testId,
          debuggingPort,
        });
        pageObserverRegistered = true;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (detail.startsWith('PAGE_OBSERVATION_TAMPER_RISK')) {
          // The WITNESS refused this session's records from the
          // controller context (its decision is not env-mutable here);
          // surface it and continue — the page obligations stay
          // unproven, never satisfied by a tampered session.
          console.error(detail);
        } else {
          throw error;
        }
      }
    }
    const flushPageObserver = async (): Promise<void> => {
      if (!pageObserverRegistered) return;
      await flushPageObserverEvidence(witness, {
        sessionId: session.sessionId,
        sessionToken: session.sessionToken,
        testId: session.testId,
      });
    };
    const reporter = appBaseURL
      ? createUnroutedOriginReporter({
          witness,
          session,
          appBaseURL,
          additionalAppOrigins: additionalProxies.map((entry) => entry.appOrigin),
        })
      : null;
    const initialPopupRoute = routes.length === 0 || reporter === null
      ? null
      : sessionProxyRoute(routes, reporter.report);
    const pages = new Map<Page, Promise<void>>();
    const tracking = new Map<Page, InitiatorTracking>();
    const pageClosers = new Map<Page, Page['close']>();
    const pageRoutes = new Map<Page, (route: Route) => Promise<void>>();
    const contexts = new Map<BrowserContext, {
      newPage: BrowserContext['newPage'];
      route: BrowserContext['route'];
      close: BrowserContext['close'];
      listener: (page: Page) => void;
      refusalListener: SessionProxyRefusalListener;
      popupRoute: (route: Route) => Promise<void>;
    }>();
    let active = true;
    const preparePage = (page: Page): Promise<void> => {
      if (!appBaseURL || appOrigins === null || reporter === null) {
        throw new Error('GATEFORGE_APP_BASE_URL is required for witnessed browser traffic.');
      }
      const existing = pages.get(page);
      if (existing !== undefined) return existing;
      const close = page.close;
      pageClosers.set(page, close);
      page.close = async (...args) => {
        await pages.get(page);
        await flushPageObserver();
        await close.apply(page, args);
      };
      const ready = (async () => {
        let initiator: InitiatorTracking | undefined;
        if (browserName === 'chromium') {
          const trackedOrigins = [...(appOrigins ?? []), ...routes.map((entry) => entry.sessionOrigin)];
          const seenOrigins = new Set<string>();
          const dedupedOrigins = trackedOrigins.filter((origin) => {
            if (seenOrigins.has(origin.origin)) return false;
            seenOrigins.add(origin.origin);
            return true;
          });
          initiator = await attachInitiatorTracking(page, dedupedOrigins);
          tracking.set(page, initiator);
        } else if (!unavailableInitiatorBrowsers.has(browserName)) {
          unavailableInitiatorBrowsers.add(browserName);
          console.warn(`initiator check unavailable for ${browserName}; requests started by test code cannot be told apart`);
        }
        if (routes.length > 0) {
          const handler = sessionProxyRoute(routes, reporter.report, initiator?.classify);
          pageRoutes.set(page, handler);
          await page.route('**/*', handler);
        }
      })();
      pages.set(page, ready);
      // Event-created pages have no awaiting caller. Retain the rejection
      // for teardown while preventing an unhandled-rejection process exit.
      void ready.catch(() => undefined);
      return ready;
    };
    const prepareContext = async (context: BrowserContext): Promise<void> => {
      if (appOriginPrefixes === null) {
        throw new Error('GATEFORGE_APP_BASE_URL is required for witnessed browser traffic.');
      }
      if (contexts.has(context)) return;
      const newPage = context.newPage;
      const contextRoute = context.route;
      const contextClose = context.close;
      const listener = (page: Page): void => { if (active) void preparePage(page); };
      // The session proxy's own refusal fails the test NOW (the pending
      // action rejects with the reason): close with the ORIGINAL close —
      // not the wrapper below, which would flush the observer of a
      // sealed session. A context listener also sees Chromium
      // service-worker responses.
      const refusalListener = sessionProxyRefusalListener(routes, (reason) => contextClose.call(context, { reason }));
      // Playwright cannot page-route a popup's initial navigation. A
      // context guard catches only requests that missed the page route;
      // normal page routes rewrite first and fall through untouched here.
      // Service-worker requests never pass through a page route: this
      // context route is the only router that sees them (Chromium only —
      // Playwright routes no service-worker request in Firefox or
      // WebKit), so it tags the session's OWN service-worker requests
      // with the session credential and passes every other one on.
      const popupRoute = async (route: Route): Promise<void> => {
        const request = route.request();
        if (request.serviceWorker() !== null) {
          const serviceWorkerURL = new URL(request.url());
          const serviceWorkerSession = routes.find((entry) => serviceWorkerURL.origin === entry.sessionOrigin.origin);
          if (serviceWorkerSession === undefined) {
            await route.fallback();
            return;
          }
          await route.fallback({
            headers: { ...request.headers(), [SESSION_PROXY_TOKEN_HEADER]: serviceWorkerSession.sessionToken },
          });
          return;
        }
        const popupURL = request.url();
        const routedPopup =
          (appOriginPrefixes ?? []).some((prefix) => popupURL.startsWith(prefix)) ||
          routes.some((entry) => popupURL.startsWith(`${entry.sessionOrigin.origin}/`));
        if (!active || initialPopupRoute === null || !routedPopup) {
          await route.fallback();
          return;
        }
        // Initial popup requests can arrive before their frame exists.
        // There is no CDP page to classify yet; subsequent requests use
        // the event-installed page route and its initiator tracking.
        await initialPopupRoute(route);
      };
      contexts.set(context, { newPage, route: contextRoute, close: contextClose, listener, refusalListener, popupRoute });
      context.close = async (...args) => {
        // A popup can finish loading before its asynchronous CDP setup.
        // Complete that setup before the consumer destroys the context.
        await Promise.all(context.pages().map(preparePage));
        await flushPageObserver();
        await contextClose.apply(context, args);
      };
      context.newPage = async (...args) => {
        const page = await newPage.apply(context, args);
        if (active) await preparePage(page);
        return page;
      };
      context.on('page', listener);
      context.on('response', refusalListener);
      if (session.proxyUrl !== null) {
        await contextRoute.call(context, '**/*', popupRoute);
        context.route = async (...args) => {
          await contextRoute.apply(context, args);
          if (active) {
            // Keep the initial-popup guard ahead of newly added context
            // routes; fallback still passes the rewritten URL to them.
            await context.unroute('**/*', popupRoute);
            await contextRoute.call(context, '**/*', popupRoute);
          }
        };
      }
      await Promise.all(context.pages().map(preparePage));
    };
    const newContext = browser.newContext;
    const newPage = browser.newPage;
    browser.newContext = async (...args) => {
      const context = await newContext.apply(browser, args);
      if (active) await prepareContext(context);
      return context;
    };
    // Browser.newPage delegates internally to newContext in the pinned
    // runner, but also await page readiness explicitly at its public edge.
    browser.newPage = async (...args) => {
      const page = await newPage.apply(browser, args);
      if (active) {
        await prepareContext(page.context());
        await preparePage(page);
      }
      return page;
    };
    try {
      await Promise.all(browser.contexts().map(prepareContext));
      await use(undefined);
    } finally {
      active = false;
      browser.newContext = newContext;
      browser.newPage = newPage;
      for (const [context, hooks] of contexts) {
        context.newPage = hooks.newPage;
        context.route = hooks.route;
        context.close = hooks.close;
        context.off('page', hooks.listener);
        context.off('response', hooks.refusalListener);
      }
      for (const [page, close] of pageClosers) page.close = close;
      try {
        await Promise.all(pages.values());
        await reporter?.settled();
        await flushPageObserver();
      } finally {
        for (const [page, handler] of pageRoutes) {
          if (!page.isClosed()) await page.unroute('**/*', handler);
        }
        for (const [context, hooks] of contexts) {
          if (browser.contexts().includes(context)) await context.unroute('**/*', hooks.popupRoute);
        }
        for (const [page, initiator] of tracking) {
          if (!page.isClosed()) await initiator.session.detach();
        }
      }
    }
  }, { auto: Boolean(process.env[ENV_WITNESS_URL]) }],
  request: async ({ request }, use, testInfo) => {
    if (!process.env[ENV_WITNESS_URL]) {
      await use(request);
      return;
    }
    const appBaseURL = process.env['GATEFORGE_APP_BASE_URL']?.trim() || projectBaseURL(testInfo);
    const witness = new WitnessClient();
    const session = await resolveSessionBounded(witness, testInfo.testId, testInfo.workerIndex, 5_000);
    if (session === null) {
      throw new Error(`${INFRA_FAILURE_MARKER}No supervisor-issued witness session for ${testInfo.testId}.`);
    }
    if (session.proxyUrl === null) {
      throw new Error(`${INFRA_FAILURE_MARKER}No session proxy for ${testInfo.testId}.`);
    }
    const proxyUrl = session.proxyUrl;
    await use(wrapRequestContext(request, {
      ...(projectBaseURL(testInfo) === undefined ? {} : { baseURL: projectBaseURL(testInfo) }),
      ...(appBaseURL === undefined ? {} : { appBaseURL }),
      sessionProxy: async () => ({ proxyUrl, sessionToken: session.sessionToken }),
    }));
  },
  surface: async ({}, use): Promise<void> => {
    await use(undefined);
  },
  evidence: async ({ page, surface }, use, testInfo) => {
    const evidence = await createEvidence({ page, testInfo, surface });
    await use(evidence);
  },
});

/**
 * Worker-hook execution depth (beforeAll/beforeEach/afterEach/afterAll
 * RUNNING right now in this worker). The witnessed API factory consults
 * it: a context created inside a worker hook must talk to the app
 * DIRECTLY — that is setup traffic and stays uncredited — even though
 * Playwright runs `beforeAll` of a file inside the FIRST test's
 * test-begin window, where the session is already open and a plain
 * `test.info()` resolve would otherwise credit the call.
 */
let workerHookDepth = 0;

/** The hook registrars whose EXECUTION the tracker wraps. */
const HOOK_REGISTRARS = new Set(['beforeAll', 'beforeEach', 'afterEach', 'afterAll']);

/**
 * Re-exports the extended runner with the four hook registrars wrapped
 * so hook callbacks run inside the tracker above. The proxy forwards
 * every other read untouched — the runner object stays the consumer's
 * own (describe/info all behave identically) — except `extend`, whose
 * result is wrapped the same way: most suites build their own `test` on
 * top of this one, and their hooks are setup traffic too.
 *
 * Playwright picks the fixtures a hook receives by reading the hook
 * function's source (`fn.toString()`, first parameter). The forwarder
 * therefore reports the consumer callback's source as its own: a
 * zero-parameter forwarder would make Playwright build NO fixtures, and
 * `test.beforeEach(async ({ page }) => …)` would get `page === undefined`.
 * The optional hook title (`test.beforeEach('title', fn)`) passes through
 * unchanged; only the function argument is wrapped.
 */
function withHookTracking<T extends object>(extended: T): T {
  return new Proxy(extended, {
    get(target, property, receiver) {
      if (property === 'extend') {
        const extend = Reflect.get(target, property, target) as (...args: unknown[]) => object;
        return (...args: unknown[]): object => withHookTracking(extend(...args));
      }
      if (typeof property !== 'string' || !HOOK_REGISTRARS.has(property)) {
        return Reflect.get(target, property, receiver);
      }
      const register = Reflect.get(target, property, target) as (...args: unknown[]) => unknown;
      return (...registration: unknown[]): unknown =>
        register(
          ...registration.map((argument) =>
            typeof argument === 'function' ? trackedHook(argument as (...args: unknown[]) => unknown) : argument,
          ),
        );
    },
  });
}

/** Wraps one hook callback in the depth tracker, keeping its fixture signature visible. */
function trackedHook(callback: (...args: unknown[]) => unknown): (...args: unknown[]) => unknown {
  // No rest parameter in the forwarder: Playwright's spec transform rejects
  // one ("First argument must use the object destructuring pattern").
  const forwarder = function (this: unknown) {
    const hookArgs = Array.from(arguments);
    workerHookDepth += 1;
    try {
      return Promise.resolve(callback.apply(this, hookArgs)).finally(() => {
        workerHookDepth -= 1;
      });
    } catch (error) {
      workerHookDepth -= 1;
      throw error;
    }
  };
  Object.defineProperty(forwarder, 'toString', { value: () => callback.toString() });
  return forwarder;
}

export const test: typeof extended = withHookTracking(extended);

export { expect }; // re-exported so tests never need `playwright/test`

/**
 * Test-created standalone API contexts use the CURRENT test's session.
 * base.info() throwing detects module/global scope; workerHookDepth detects
 * beforeAll/afterAll even when Playwright already exposes the first test.
 * Contexts created there remain native/direct and never acquire attribution.
 */
export const request = {
  async newContext(options: Parameters<typeof playwrightRequest.newContext>[0] = {}): Promise<APIRequestContext> {
    if (!process.env[ENV_WITNESS_URL]) return await playwrightRequest.newContext(options);
    let testInfo: TestInfo;
    try {
      testInfo = base.info();
    } catch {
      return await playwrightRequest.newContext(options);
    }
    const baseURL = options.baseURL ?? projectBaseURL(testInfo);
    const contextOptions = baseURL === undefined ? options : { ...options, baseURL };
    if (workerHookDepth > 0) return await playwrightRequest.newContext(contextOptions);
    const appBaseURL = process.env['GATEFORGE_APP_BASE_URL']?.trim() || projectBaseURL(testInfo);
    const witness = new WitnessClient();
    let owner = testInfo;
    let session = await resolveSessionBounded(witness, owner.testId, owner.workerIndex, 5_000);
    if (session === null || session.proxyUrl === null) {
      throw new Error(`${INFRA_FAILURE_MARKER}No supervisor-issued witness session proxy for ${owner.testId}.`);
    }
    const context = await playwrightRequest.newContext(contextOptions);
    return wrapRequestContext(context, {
      ...(baseURL === undefined ? {} : { baseURL }),
      ...(appBaseURL === undefined ? {} : { appBaseURL }),
      ...(options.maxRedirects === undefined ? {} : { maxRedirects: options.maxRedirects }),
      sessionProxy: async () => {
        let current: TestInfo;
        try {
          current = base.info();
        } catch {
          return null;
        }
        if (workerHookDepth > 0) return null;
        if (current !== owner) {
          owner = current;
          session = await resolveSessionBounded(witness, owner.testId, owner.workerIndex, 5_000);
        }
        if (session === null || session.proxyUrl === null) {
          throw new Error(`${INFRA_FAILURE_MARKER}No supervisor-issued witness session proxy for ${owner.testId}.`);
        }
        return { proxyUrl: session.proxyUrl, sessionToken: session.sessionToken };
      },
    });
  },
};
