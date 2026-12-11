/**
 * Supervisor stress e2e through the real CLI (plan
 * 20261021_0030_gf_infra_visibility, P4): two witnessed Playwright runs
 * whose observe adapters delay their `list()` by an environment-read
 * delay, so the supervisor→witness session machinery runs under real
 * time pressure.
 *
 * Every run is real: a temp fixture repo, `gateforge test-gates
 * --changed` spawned as a child (the CLI spawns its own witness), a
 * real Chromium suite at `workers: 2, fullyParallel: true`, an example
 * app reached only through the attestation proxy and the per-session
 * observation proxies, and adapters the witness calls ITSELF for the
 * session-open before-snapshots. No mocks anywhere in the evidence
 * path.
 *
 * Cases:
 *  - green stress: 3 observe resources × 300 ms adapter list delay,
 *    8 tests claiming all three resources → every session open takes
 *    three concurrent snapshots, all 8 tests pass, the finish line
 *    counts `0 infra`, and the run writes its per-path supervisor
 *    timing summary (`supervisor-timing.json`) with no near-budget
 *    call.
 *  - over-budget (plan rework per Main's 08:5x review bullet): one
 *    resource's adapter delay (6 s) exceeds the 5 s supervisor request
 *    budget, and a SECOND test follows on the SAME worker after the
 *    over-budget one → the affected test fails with the stable
 *    `[gateforge:infra]` marker, the finish line counts the failure as
 *    infra (never as a test failure), `failures.json` records
 *    `kind: 'infra'` with the marker, the timing warning line names
 *    `/sessions/open` against its 5 s budget — and the follower still
 *    opens, runs and passes: never 409-refused by the abandoned
 *    session, never "No supervisor-issued witness session" (the
 *    orphan-session regression the rework exists to prevent).
 *
 * What counts as proof does not change: an infra failure still fails
 * its test and still blocks; no budget is raised or lowered. The
 * deliberate real-timer waits here (the adapter delay itself and the
 * bounded app-readiness poll) are the subject under test, not a way to
 * make a red run green.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, afterAll } from 'vitest';
import { withTempRepo, type TempRepo } from '@gate-forge/core';
import { startAttestationProxy, stripGateforgeAmbient } from '@gate-forge/pack-playwright';
import { trustedPolicyDigestForConfig } from '../src/execution.js';
import { loadConfigAt } from '../src/commands/common.js';
import {
  cleanupWitnessedFixture,
  FINGERPRINT,
  GATEFORGE_YML,
  operatorEnvironment,
  ROOT,
} from './witnessed-run-fixture.js';

/** Repo root (the CLI bin and workspace modules resolve from here). */
const CLI_BIN = join(ROOT, 'packages/cli/bin/gateforge.js');
/** The environment name every stress adapter reads its list delay from. */
const DELAY_ENV = 'GATEFORGE_STRESS_LIST_DELAY_MS';
/** The environment name every stress adapter reads its finalize read delay from. */
const READ_DELAY_ENV = 'GATEFORGE_STRESS_READ_DELAY_MS';
/** The per-resource delay env: each adapter reads its OWN resource's variable. */
function delayEnv(base: string, resource: string): string {
  return `${base}_${resource.toUpperCase()}`;
}
/** The observe resources the stress fixture declares. */
const RESOURCES = ['accounts', 'orders', 'invoices'] as const;
/** All three observe obligations, in resource order. */
const READ_CLAIMS = RESOURCES.map((resource) => `tenant.${resource}:persistence:read`);
const STATE_DIR = '.gateforge/test-gates';

/** Temporary directories and children removed after the suite. */
const TEMP_DIRS: string[] = [];
const CHILDREN: ChildProcess[] = [];

afterAll(() => {
  for (const child of CHILDREN.splice(0)) child.kill('SIGKILL');
  for (const dir of TEMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface GateReport {
  summary?: { obligations: number; blocking: number };
  verdicts?: Array<{ obligationId: string; verdict: string; reason: string | null }>;
}

interface SupervisorTimingDocument {
  schemaVersion: number;
  paths: Array<{ path: string; count: number; maxMs: number; nearBudget: number; budgetMs: number }>;
}

/** One OS-assigned free loopback port. */
function freePort(): Promise<number> {
  // Executor form: this package's lib predates Promise.withResolvers.
  let settleFreePort!: (port: number) => void;
  let failFreePort!: (error: Error) => void;
  const promise = new Promise<number>((settle, fail) => {
    settleFreePort = settle;
    failFreePort = fail;
  });
  const server = createServer();
  server.once('error', failFreePort);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (address === null || typeof address === 'string') {
      server.close();
      failFreePort(new Error('no free loopback port'));
      return;
    }
    const port = address.port;
    server.close(() => settleFreePort(port));
  });
  return promise;
}

/** One fresh temp directory, removed after the suite. */
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

/**
 * The fixture detector: three business resources, each with the full
 * declaration signal set (plane, identity, adapter binding, lifecycle,
 * delete semantics) so the persistence:read policy resolves one
 * obligation per resource.
 */
const DETECTOR = `export default {
  async discover() {
    const resources = [];
    const classificationSignals = [];
    for (const [resourceName, file] of ${JSON.stringify(RESOURCES.map((resource) => [resource, `src/${resource}.js`]))}) {
      resources.push({
        schemaVersion: 1,
        id: resourceName,
        kind: 'fixture.entity',
        source: file,
        location: { file, line: 1, col: 0 },
        detectorVersion: '1.0.0',
        attributes: { resourceName, updateableFields: ['status'] },
      });
      const signals = [
        ['plane', 'tenant'],
        ['identity', ['id']],
        ['adapter-binding', 'tenant.' + resourceName],
        ['lifecycle.create', true],
        ['lifecycle.read', true],
        ['lifecycle.update', true],
        ['lifecycle.delete', true],
        ['delete-semantics', 'archive'],
        ['archive-state', { status: 'archived' }],
      ];
      for (const [dimension, assertion] of signals) {
        classificationSignals.push({
          schemaVersion: 1,
          target: { resourceName },
          dimension,
          assertion,
          basis: 'declaration',
          source: 'gateforge.fixture',
          location: { file, line: 1, col: 0 },
          detector: { id: 'gateforge.fixture', version: '1.0.0' },
        });
      }
    }
    return { resources, unresolved: [], findings: [], classificationSignals };
  },
};
`;

/** Policies document: one persistence:read obligation per resource. */
const POLICIES_YML = `schemaVersion: 1
policies:
  - id: observe-read
    when: {}
    require: [persistence:read]
`;

/** Classification policy for the fixture's complete source scan. */
const CLASSIFICATION_POLICY_YML = `schemaVersion: 1
trustedInternalEntryPoints: []
internalRules: []
`;

/**
 * One evidence adapter module for `resource`. Its `list()` waits for
 * the resource's environment-read delay BEFORE listing — the witness
 * runs this adapter itself for the session-open before-snapshot, so
 * the delay is exactly what the supervisor's session machinery must
 * survive (green case) or honestly report (over-budget case). Each
 * resource reads its OWN variable, so the over-budget case slows one
 * resource only and the follower test's open stays fast.
 */
function adapterSource(resource: string): string {
  return `// Reviewed evidence adapter for tenant.${resource} (GET-only). The
// list delay reads the resource's environment variable: the stress
// suite slows the witness's own session-open snapshot on purpose (plan
// 20261021_0030_gf_infra_visibility P4).
const DELAY_MS = Number(process.env[${JSON.stringify(delayEnv(DELAY_ENV, resource))}] ?? '0');
const READ_DELAY_MS = Number(process.env[${JSON.stringify(delayEnv(READ_DELAY_ENV, resource))}] ?? '0');
export default {
  async read(ctx, id) {
    // Deliberate real-timer wait: the finalize read delay under test
    // (plan 20261208_0505_gf_sealed_multi_worker_test_gates P3f) also
    // arrives from the environment.
    if (READ_DELAY_MS > 0) await new Promise((resolveSleep) => setTimeout(resolveSleep, READ_DELAY_MS));
    const res = await ctx.get('/api/${resource}/' + encodeURIComponent(String(id)));
    if (res.status === 404) return null;
    if (res.status !== 200) throw new Error('adapter read failed: HTTP ' + res.status);
    return res.json();
  },
  async list(ctx) {
    // Deliberate real-timer wait: the delay under test arrives from the
    // environment (300 ms in the green stress case, past the 5 s
    // supervisor budget in the over-budget case).
    if (DELAY_MS > 0) await new Promise((resolveSleep) => setTimeout(resolveSleep, DELAY_MS));
    const res = await ctx.get('/api/${resource}');
    if (res.status !== 200) throw new Error('adapter list failed: HTTP ' + res.status);
    const body = await res.json();
    return body.${resource};
  },
  normalize(body) {
    return { entityId: body.id, fields: { status: body.status } };
  },
  deletion: 'archive',
  environmentFingerprint: '${FINGERPRINT}',
  observe: {
    read: { method: 'GET', path: '/api/${resource}', collection: { rowsKey: '${resource}', idKey: 'id' } },
  },
};
`;
}

/** The example backend: static seed rows behind a real UI that reads them. */
const APP = `const http = require('node:http');
const SEED = {
${RESOURCES.map((resource) => `  ${resource}: [{ id: '${resource.slice(0, 3)}-1', status: 'open' }, { id: '${resource.slice(0, 3)}-2', status: 'open' }],`).join('\n')}
};
const PAGE = ['<html><body>', ...Object.keys(SEED).map((name) => '<button data-load="' + name + '">Load ' + name + '</button>'), '<div id="result"></div>', '<script>', 'document.querySelectorAll("button[data-load]").forEach((button) => {', '  button.onclick = async () => {', '    const response = await fetch("/api/" + button.dataset.load);', '    document.getElementById("result").textContent = button.dataset.load + ":" + response.status;', '  };', '});', '</script>', '</body></html>'].join('');
const zlib = require('node:zlib');
const ENCODINGS = {
  accounts: process.env.APP_ENCODING_ACCOUNTS,
  orders: process.env.APP_ENCODING_ORDERS,
  invoices: process.env.APP_ENCODING_INVOICES,
};
const ENCODERS = {
  gzip: zlib.gzipSync,
  deflate: zlib.deflateSync,
  br: zlib.brotliCompressSync,
  'raw-deflate': zlib.deflateRawSync,
};
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE);
    return;
  }
  const match = /^\\/api\\/(accounts|orders|invoices)$/.exec(url.pathname);
  if (req.method === 'GET' && match !== null) {
    const body = Buffer.from(JSON.stringify({ [match[1]]: SEED[match[1]] }));
    const coding = ENCODINGS[match[1]];
    const acceptsCoding = (req.headers['accept-encoding'] ?? '') !== '';
    if (coding !== undefined && acceptsCoding) {
      const encode = ENCODERS[coding];
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': coding === 'raw-deflate' ? 'deflate' : coding });
      res.end(encode === undefined ? body : encode(body));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
    return;
  }
  const single = /^\\/api\\/(accounts|orders|invoices)\\/([^/]+)$/.exec(url.pathname);
  if (req.method === 'GET' && single !== null) {
    const row = SEED[single[1]].find((entry) => entry.id === decodeURIComponent(single[2]));
    if (row === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'absent' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(row));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(Number(process.env.APP_PORT), '127.0.0.1');
`;

/**
 * The Playwright config the stress suite runs under. The green stress
 * case keeps `workers: 2, fullyParallel: true` — the parallelism the
 * supervisor machinery must hold while every session open waits for
 * delayed adapter snapshots. The over-budget case runs ONE worker: its
 * second test must follow the over-budget one ON THE SAME WORKER (plan
 * 20261021_0030_gf_infra_visibility P4 rework), which only a single
 * worker guarantees.
 */
function playwrightConfig(workers: number): string {
  return `export default {
  testDir: 'specs',
  fullyParallel: true,
  workers: ${workers},
  retries: 0,
  forbidOnly: true,
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  use: { headless: true, trace: 'off' },
  timeout: 60_000,
};
`;
}

/** One stress test body: three UI-driven collection reads. */
function stressSpec(titles: readonly string[], reads = 1): string {
  const body = titles
    .map(
      (title) => `test('${title}', async ({ page }) => {
  const base = process.env.GATEFORGE_APP_BASE_URL;
  await page.goto(base + '/');
  for (const resource of ['accounts', 'orders', 'invoices']) {
    for (let read = 0; read < ${reads}; read += 1) {
      await page.getByRole('button', { name: 'Load ' + resource }).click();
      await expect(page.getByText(resource + ':200')).toBeVisible();
    }
  }
});`,
    )
    .join('\n');
  return `import { test, expect } from '@gate-forge/pack-playwright/fixture';\n${body}\n`;
}

/**
 * The sidecar binding each mapped stress test to ITS OWN claim set:
 * the over-budget case scopes the slow resource to the affected test
 * so the follower's session snapshots stay fast.
 */
function testMapYml(mapped: ReadonlyArray<{ title: string; claims: readonly string[] }>): string {
  const body = mapped
    .map(
      (entry) => `  - key: playwright:chromium:specs/stress.spec.js:${entry.title}
    selector: { runner: playwright, project: chromium, file: specs/stress.spec.js, titlePath: ['${entry.title}'] }
    kind: observed-e2e
    claims: [${entry.claims.map((claim) => `'${claim}'`).join(', ')}]
    reason: Stress test proving its observe resources through one witnessed session.`,
    )
    .join('\n');
  return `schemaVersion: 1
tests:
${body}
`;
}

/** Installs the stress fixture repository (three resources, N tests). */
function installStressFixture(
  repo: TempRepo,
  specText: string,
  testMap: string | null,
  workers: number,
): void {
  repo.writeFiles({
    '.gateforge.yml': GATEFORGE_YML,
    '.gateforge/fixture-detector.mjs': DETECTOR,
    '.gateforge/policies.yml': POLICIES_YML,
    '.gateforge/classification-policy.yml': CLASSIFICATION_POLICY_YML,
    ...Object.fromEntries(RESOURCES.map((resource) => [`.gateforge/adapters/tenant.${resource}.mjs`, adapterSource(resource)])),
    '.gateforge/baselines/obligations.json': `${JSON.stringify({ schemaVersion: 1, fingerprints: [] }, null, 2)}\n`,
    ...(testMap === null ? {} : { '.gateforge/test-map.yml': testMap }),
    ...Object.fromEntries(RESOURCES.map((resource) => [`src/${resource}.js`, `// fixture source: the ${resource} resource lives here.\n`])),
    'app.cjs': APP,
    'playwright.config.mjs': playwrightConfig(workers),
    'specs/stress.spec.js': specText,
    'package.json': `${JSON.stringify({ type: 'module', private: true }, null, 2)}\n`,
    '.gitignore': ['node_modules', 'test-results', 'playwright-report', '.playwright', STATE_DIR, ''].join('\n'),
  });
  // Specs resolve the workspace pack + playwright through the monorepo
  // modules (consumers would install them; the fixture links them).
  symlinkWorkspaceModules(repo);
}

/** Symlinks the workspace node_modules into the temp repo. */
function symlinkWorkspaceModules(repo: TempRepo): void {
  symlinkSync(
    process.env['GATEFORGE_PHYSICAL_NODE_MODULES'] ?? join(ROOT, 'node_modules'),
    join(repo.root, 'node_modules'),
    'dir',
  );
}

/**
 * Starts the stress app on a free loopback port and waits until it
 * answers its accounts route.
 *
 * Polling a REAL child process on a bounded deadline is the awaited
 * condition here (the child offers no readiness signal beyond answering
 * its own route), so this is one of the deliberate real-timer waits.
 */
async function startStressApp(encodings: Partial<Record<(typeof RESOURCES)[number], string>> = {}): Promise<{ url: string; stop: () => void }> {
  const port = await freePort();
  const root = tempDir('gateforge-supervisor-stress-app-');
  writeFileSync(join(root, 'app.cjs'), APP);
  const encodingEnv = Object.fromEntries(Object.entries(encodings).map(([resource, coding]) => [`APP_ENCODING_${resource.toUpperCase()}`, coding]));
  const child = spawn(process.execPath, [join(root, 'app.cjs')], {
    env: { ...process.env, APP_PORT: String(port), ...encodingEnv },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  CHILDREN.push(child);
  const url = `http://127.0.0.1:${String(port)}`;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`the stress app exited early (code ${String(child.exitCode)})`);
    try {
      const response = await fetch(`${url}/api/accounts`);
      if (response.ok) return { url, stop: () => child.kill('SIGKILL') };
    } catch {
      // not up yet
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 50));
  }
  child.kill('SIGKILL');
  throw new Error(`the stress app never answered ${url}/api/accounts`);
}

/**
 * Spawns the real CLI (`gateforge test-gates --changed --format json`)
 * as a child — the CLI spawns and owns its witness, whose adapter
 * modules inherit this environment (the delay env reaches them).
 *
 * Args:
 *   repo: the fixture repository.
 *   env: the operator environment (verifier key ring, app wiring, delay).
 *
 * Returns:
 *   { code, stdout, stderr }: the child's exit status and captured output.
 */
async function runGates(
  repo: TempRepo,
  env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // Executor form: this package's lib predates Promise.withResolvers.
  let settleRun!: (outcome: { code: number | null; stdout: string; stderr: string }) => void;
  const promise = new Promise<{ code: number | null; stdout: string; stderr: string }>((settle) => {
    settleRun = settle;
  });
  const child = spawn(
    process.execPath,
    [CLI_BIN, 'test-gates', '--changed', '--format', 'json'],
    {
      cwd: repo.root,
      env: { ...stripGateforgeAmbient(process.env), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.on('error', (error) => {
    settleRun({ code: null, stdout, stderr: `${stderr}\nspawn error: ${String(error)}` });
  });
  child.on('exit', (code) => {
    settleRun({ code, stdout, stderr });
  });
  return promise;
}

/** One witnessed stress run end to end; returns everything assertions read. */
async function runStressCase(options: {
  titles: readonly string[];
  mappedTitles: ReadonlyArray<{ title: string; claims: readonly string[] }> | null;
  delays: Record<(typeof RESOURCES)[number], number>;
  /** Optional per-resource finalize read delay (plan …P3f): each adapter's `read()` waits for it. */
  readDelays?: Partial<Record<(typeof RESOURCES)[number], number>>;
  /** Per-resource content-coding the stress app serves on collection reads (test-only). */
  encodings?: Partial<Record<(typeof RESOURCES)[number], string>>;
  /** Collection reads per resource in each test; default 1. */
  reads?: number;
  workers: number;
}): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  report: GateReport;
  /** Raw state documents, read while the temp repo still exists. */
  supervisorTimingJson: string | null;
  failuresJson: string | null;
}> {
  const app = await startStressApp(options.encodings);
  const proxy = await startAttestationProxy(app.url, FINGERPRINT);
  const { keyFile, env: keyEnv } = operatorEnvironment();
  try {
    return await withTempRepo({}, async (repo) => {
      const specText = stressSpec(options.titles, options.reads);
      const testMap = options.mappedTitles === null ? null : testMapYml(options.mappedTitles);
      installStressFixture(repo, specText, testMap, options.workers);
      repo.git(['add', '-A']);
      repo.git(['commit', '--no-gpg-sign', '--quiet', '-m', 'supervisor stress fixture']);
      // The --changed selection needs one tracked change to seed from.
      repo.writeFiles({ 'src/accounts.js': '// changed stress source\n' });
      repo.git(['add', 'src/accounts.js']);
      const run = await runGates(repo, {
        ...keyEnv,
        ...Object.fromEntries(
          RESOURCES.map((resource) => [delayEnv(DELAY_ENV, resource), String(options.delays[resource])]),
        ),
        ...(options.readDelays === undefined
          ? {}
          : Object.fromEntries(
              RESOURCES.map((resource) => [delayEnv(READ_DELAY_ENV, resource), String(options.readDelays?.[resource] ?? 0)]),
            )),
        GATEFORGE_APP_BASE_URL: proxy.url,
        GATEFORGE_TARGET_BASE_URL: proxy.url,
        GATEFORGE_TARGET_FINGERPRINT: FINGERPRINT,
        GATEFORGE_APPROVED_POLICY_DIGEST: trustedPolicyDigestForConfig(repo.root, loadConfigAt(repo.root)),
      });
      const evidence = `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
      if (!run.stdout.trimStart().startsWith('{')) {
        throw new Error(`test-gates printed no report\n${evidence}`);
      }
      const report = JSON.parse(run.stdout) as GateReport;
      // State documents are read HERE — withTempRepo removes the repo
      // the moment this callback returns.
      const readState = (file: string): string | null => {
        try {
          return readFileSync(repo.path(join(STATE_DIR, file)), 'utf8');
        } catch {
          return null;
        }
      };
      return {
        code: run.code,
        stdout: run.stdout,
        stderr: run.stderr,
        report,
        supervisorTimingJson: readState('supervisor-timing.json'),
        failuresJson: readState('failures.json'),
      };
    });
  } finally {
    proxy.stop();
    app.stop();
    cleanupWitnessedFixture();
  }
}

describe('supervisor stress e2e through the real CLI (plan 20261021_0030_gf_infra_visibility P4)', () => {
  it('holds the session machinery at 2 workers with 3 observe resources delayed 300 ms (all green, 0 infra, timing summary)', { timeout: 240_000 }, async () => {
    const titles = Array.from({ length: 8 }, (_entry, index) => `stress ${String(index + 1)} reads three resources`);
    const run = await runStressCase({
      titles,
      mappedTitles: titles.map((title) => ({ title, claims: READ_CLAIMS })),
      delays: { accounts: 300, orders: 300, invoices: 300 },
      workers: 2,
    });
    const evidence = `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
    // Fully green gate: every observed claim satisfied, nothing blocking.
    expect(run.code, evidence).toBe(0);
    expect(run.report.summary?.blocking, evidence).toBe(0);
    expect(run.stderr, evidence).toContain('gateforge: run finished — 8 passed, 0 failed (0 infra, 0 test)');
    const satisfied = (run.report.verdicts ?? [])
      .filter((verdict) => verdict.verdict === 'satisfied')
      .map((verdict) => verdict.obligationId)
      .sort();
    expect(satisfied, evidence).toEqual([...READ_CLAIMS].sort());
    // The timing summary is present and healthy: every session open was
    // timed, and none came near its 5 s budget (so no warning printed).
    expect(run.supervisorTimingJson, evidence).not.toBeNull();
    const timing = JSON.parse(run.supervisorTimingJson as string) as SupervisorTimingDocument;
    expect(timing.schemaVersion, evidence).toBe(1);
    const open = timing.paths.find((entry) => entry.path === '/sessions/open');
    expect(open, evidence).toBeDefined();
    expect(open?.count, evidence).toBe(8);
    expect(open?.nearBudget, evidence).toBe(0);
    expect(open?.budgetMs, evidence).toBe(5000);
    expect(run.stderr, evidence).not.toMatch(/warning: \/sessions\/open/);
  });

  it('the slow-snapshot test and its same-worker follower both pass (plan 20261208_0505 P3g)', { timeout: 240_000 }, async () => {
    const slowTitle = 'slow adapter stalls the supervisor session';
    const followerTitle = 'next test on the same worker opens after the stall';
    const followerClaims = READ_CLAIMS.slice(1);
    const run = await runStressCase({
      titles: [slowTitle, followerTitle],
      // The slow resource is claimed by the slow-snapshot test ONLY: its
      // list delay exceeds the 5 s open budget AND the drain's open plus
      // one retry (~10 s), so a worker-only fix still fails here — the
      // follower runs on the SAME worker right after it (workers: 1).
      mappedTitles: [
        { title: slowTitle, claims: READ_CLAIMS.slice(0, 1) },
        { title: followerTitle, claims: followerClaims },
      ],
      delays: { accounts: 11_000, orders: 300, invoices: 300 },
      workers: 1,
    });
    const evidence = `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
    // The slow snapshot no longer fails anything: the drain re-opens
    // while the witness reports the before-snapshot still running, and
    // the fixture's resolve window only counts time with NO session
    // registered (plan 20261208_0505 P3g). Both tests pass.
    expect(run.code, evidence).toBe(0);
    expect(run.report.summary?.blocking, evidence).toBe(0);
    expect(run.stderr, evidence).toContain('gateforge: run finished — 2 passed, 0 failed (0 infra, 0 test)');
    expect(run.stderr, evidence).not.toContain('No supervisor-issued witness session');
    // Every observe obligation resolved: the slow list of the first
    // test AND the follower's own claims.
    const satisfied = (run.report.verdicts ?? [])
      .filter((verdict) => verdict.verdict === 'satisfied')
      .map((verdict) => verdict.obligationId)
      .toSorted();
    expect(satisfied, evidence).toEqual([...READ_CLAIMS].toSorted());
    // The near-budget warning may still print (the first open still
    // aborts at its 5 s client budget and recovers through the re-open);
    // asserted neither way (plan P3g).
  });

  it('opens the next same-worker test while a passed test finalize reads slowly (plan 20261208_0505 P3f)', { timeout: 240_000 }, async () => {
    const slowFinalizeTitle = 'slow finalize reads its claims after passing';
    const followerTitle = 'next test on the same worker opens during the finalize';
    const run = await runStressCase({
      titles: [slowFinalizeTitle, followerTitle],
      // The slow resources are claimed by the slow-finalize test ONLY:
      // its finalize makes one serial adapter read per claim (2 × 6 s
      // ≈ 12 s, past P3f's 2 × 5 s per-claim budget but inside the
      // beat-refreshed silence windows of P3h), while the follower's
      // own claim snapshots through a slow LIST at open (≈ 3 s, inside
      // its 5 s open budget) — hence workers: 1, the follower runs on
      // the SAME worker right after the slow-finalize test.
      mappedTitles: [
        { title: slowFinalizeTitle, claims: READ_CLAIMS.slice(0, 2) },
        { title: followerTitle, claims: READ_CLAIMS.slice(2) },
      ],
      delays: { accounts: 0, orders: 0, invoices: 3_000 },
      readDelays: { accounts: 6_000, orders: 6_000, invoices: 0 },
      workers: 1,
    });
    const evidence = `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
    // Fully green gate: the slow finalize resolved while the witness
    // kept beating (each 6 s read sits past P3f's 5 s per-claim share,
    // yet the silence windows stayed refreshed) OFF the worker path, so
    // both tests passed with no abort and no lost session credential.
    // Before P3h the finalize aborted at its fixed per-claim budget
    // ("The operation was aborted") and the accounts/orders read claims
    // stayed unsatisfied.
    expect(run.code, evidence).toBe(0);
    expect(run.report.summary?.blocking, evidence).toBe(0);
    expect(run.stderr, evidence).toContain('gateforge: run finished — 2 passed, 0 failed (0 infra, 0 test)');
    expect(run.stderr, evidence).not.toContain('The operation was aborted');
    expect(run.stderr, evidence).not.toContain('No supervisor-issued witness session for');
    // All three observe obligations resolved: the two slow reads of the
    // first test AND the follower's slow-snapshot claim.
    const satisfied = (run.report.verdicts ?? [])
      .filter((verdict) => verdict.verdict === 'satisfied')
      .map((verdict) => verdict.obligationId)
      .toSorted();
    expect(satisfied, evidence).toEqual([...READ_CLAIMS].toSorted());
  });

  it('proves collection reads served gzip, deflate and br, each read twice, as identity reads prove', { timeout: 240_000 }, async () => {
    const titles = ['collection reads are served compressed'];
    const run = await runStressCase({
      titles,
      mappedTitles: titles.map((title) => ({ title, claims: READ_CLAIMS })),
      delays: { accounts: 0, orders: 0, invoices: 0 },
      encodings: { accounts: 'gzip', orders: 'deflate', invoices: 'br' },
      reads: 2,
      workers: 1,
    });
    const evidence = `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
    expect(run.code, evidence).toBe(0);
    expect(run.report.summary?.blocking, evidence).toBe(0);
    expect(run.stderr, evidence).toContain('gateforge: run finished — 1 passed, 0 failed (0 infra, 0 test)');
    const satisfied = (run.report.verdicts ?? [])
      .filter((verdict) => verdict.verdict === 'satisfied')
      .map((verdict) => verdict.obligationId)
      .toSorted();
    expect(satisfied, evidence).toEqual([...READ_CLAIMS].toSorted());
  });

  it('names the undecodable content-coding of a repeated collection read instead of calling it ambiguous', { timeout: 240_000 }, async () => {
    const titles = ['collection reads are served with an unknown coding'];
    const run = await runStressCase({
      titles,
      mappedTitles: titles.map((title) => ({ title, claims: READ_CLAIMS })),
      delays: { accounts: 0, orders: 0, invoices: 0 },
      encodings: { accounts: 'x-unknown' },
      reads: 2,
      workers: 1,
    });
    const evidence = `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
    expect(run.stderr, evidence).toContain('gateforge: run finished — 1 passed, 0 failed (0 infra, 0 test)');
    const verdicts = run.report.verdicts ?? [];
    const satisfied = verdicts
      .filter((verdict) => verdict.verdict === 'satisfied')
      .map((verdict) => verdict.obligationId)
      .toSorted();
    expect(satisfied, evidence).toEqual(READ_CLAIMS.filter((claim) => claim !== 'tenant.accounts:persistence:read').toSorted());
    const accounts = verdicts.find((verdict) => verdict.obligationId === 'tenant.accounts:persistence:read');
    expect(accounts, evidence).toBeDefined();
    expect(accounts?.verdict, evidence).not.toBe('satisfied');
    expect(run.stderr, evidence).toContain("observe 'tenant.accounts:persistence:read': collection read exchange 1 of 2: the collection response is sent with content-coding 'x-unknown'");
    expect(accounts?.reason ?? '', evidence).not.toContain('ambiguous');
  });

  it('proves a deflate body sent without zlib framing, as some servers send it', { timeout: 240_000 }, async () => {
    const titles = ['collection reads are served as raw deflate'];
    const run = await runStressCase({
      titles,
      mappedTitles: titles.map((title) => ({ title, claims: READ_CLAIMS })),
      delays: { accounts: 0, orders: 0, invoices: 0 },
      encodings: { orders: 'raw-deflate' },
      reads: 2,
      workers: 1,
    });
    const evidence = `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
    expect(run.code, evidence).toBe(0);
    expect(run.report.summary?.blocking, evidence).toBe(0);
    expect(run.stderr, evidence).toContain('gateforge: run finished — 1 passed, 0 failed (0 infra, 0 test)');
    const satisfied = (run.report.verdicts ?? [])
      .filter((verdict) => verdict.verdict === 'satisfied')
      .map((verdict) => verdict.obligationId)
      .toSorted();
    expect(satisfied, evidence).toEqual([...READ_CLAIMS].toSorted());
  });
});
