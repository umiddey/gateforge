import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { withTempRepo } from '@gate-forge/core';
import { endpointResourceName } from '@gate-forge/http-contract';
import {
  autoSessionNodeOptions,
  defaultPlaywrightCommand,
  stripGateforgeAmbient,
} from '@gate-forge/pack-playwright';
import { trustedPolicyDigestForConfig } from '../src/execution.js';
import { loadConfigAt } from '../src/commands/common.js';
import { cleanupWitnessedFixture, installStrictFixture, operatorEnvironment, ROOT, FINGERPRINT, GATEFORGE_YML } from './witnessed-run-fixture.js';

const cases = [
  ['plain.spec.ts', "import { test, expect } from '@playwright/test';", 'test'],
  ['commonjs.spec.cjs', "const { test, expect } = require('@playwright/test');", 'test'],
  ['esm.spec.mjs', "import { test, expect } from '@playwright/test';", 'test'],
  ['module.spec.mts', "import { test, expect } from '@playwright/test';", 'test'],
  ['extended.spec.ts', "import { test as base, expect } from '@playwright/test';\nconst test = base.extend({ own: async ({}, use) => { await use(7); } });\ntest.beforeEach(async ({ page }) => { await page.goto('/'); });", 'test'],
  ['root.spec.ts', "import { test as base, expect } from '@playwright/test';\nconst test = base;", 'base.test'],
  ['explicit.spec.ts', "import { test as plain } from '@playwright/test';\nimport { test, expect } from '@gate-forge/pack-playwright/fixture';", 'test'],
  ['alias-commonjs.spec.cjs', "const { test, expect } = require('playwright/test');\ntest.describe.configure({ mode: 'serial' });", 'test'],
  ['alias-esm.spec.mjs', "import { test as base, expect } from 'playwright/test';\nconst test = base.extend({ own: async ({}, use) => { await use(7); } });\ntest.beforeEach(async ({ own }) => { expect(own).toBe(7); });\ntest.describe.configure({ mode: 'serial' });", 'test'],
  ['alias-helper.spec.cjs', "const { test: base, expect } = require('../playwright-runtime.cjs');\nconst test = base;\ntest.describe.configure({ mode: 'serial' });", 'base.test'],
] as const;

const ROUTE_SPEC = `import { test, expect } from '@playwright/test';
test('context stub keeps its outcome', async ({ page, context }) => {
  await page.goto('/');
  await context.unroute('**/*');
  await context.route('**/*', route => route.fulfill({ json: { message: 'Stubbed' } }));
  await page.getByRole('button', { name: 'Load' }).click();
  await expect(page.getByText('Stubbed')).toBeVisible();
});
test('context continue keeps the session rewrite', async ({ page, context }) => {
  await page.goto('/');
  const urls = [];
  await context.route('**/*', route => { urls.push(route.request().url()); return route.continue(); });
  await page.getByRole('button', { name: 'Load' }).click();
  await expect(page.getByText('Loaded')).toBeVisible();
  expect(urls).toHaveLength(1);
  expect(new URL(urls[0]).origin).not.toBe(new URL(process.env.TEST_SERVICE_URL).origin);
});
test('later page continue keeps its outcome', async ({ page }) => {
  await page.goto('/');
  const urls = [];
  await page.route('**/*', route => { urls.push(route.request().url()); return route.continue(); });
  await page.getByRole('button', { name: 'Load' }).click();
  await expect(page.getByText('Loaded')).toBeVisible();
  expect(urls).toHaveLength(1);
  expect(new URL(urls[0]).origin).toBe(new URL(process.env.TEST_SERVICE_URL).origin);
});
`;

const PROCESS_PROBE = `JSON.stringify({
  fixtureLoaded: Object.keys(require.cache).some(file => file.replaceAll('\\\\', '/').endsWith('/fixture/fixture.js')),
  playwrightModule: require.resolve('@playwright/test'),
  nodeOptions: process.env.NODE_OPTIONS,
})`;

// The Load-button page the fail-fast spec drives: unlike the harness page
// above it shows 'Loaded' ONLY on an OK response, so a refusal cannot let
// the spec pass by printing the error body.
const REFUSED_PAGE = `<!doctype html>
<html><body><button>Load</button><div id="result"></div><script>
document.querySelector("button").onclick=async()=>{const response=await fetch("/api/items");const body=await response.json();document.querySelector("#result").textContent=response.ok?(body.message||"Loaded"):"Failed"}</script>
</body></html>`;

const SW_PAGE = `<!doctype html>
<html><body><div id="result">Loading</div><script>
navigator.serviceWorker.register('/sw.js');
navigator.serviceWorker.ready.then(async () => {
  const response = await fetch('/api/items');
  document.querySelector("#result").textContent = 'Loaded ' + response.status;
});
</script></body></html>`;

const SW_SOURCE = `self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/')) event.respondWith(fetch(event.request));
});`;

const SW_TITLE = 'service worker fetch on the session proxy origin is tagged, forwarded, and observed';
const SW_SPEC = `import { test, expect } from '@playwright/test';
import { WitnessClient } from '@gate-forge/pack-playwright';
test('${SW_TITLE}', async ({ page }, testInfo) => {
  const session = await new WitnessClient().resolveSession({ testId: testInfo.testId, workerIndex: testInfo.workerIndex });
  if (!session || session.proxyUrl === null) throw new Error('no session credential');
  await page.goto(session.proxyUrl + '/');
  await expect(page.getByText('Loaded 200')).toBeVisible({ timeout: 10_000 });
});
`;

const REFUSED_TITLE = 'a refused session-origin request fails the test at once';
const REFUSED_SPEC = `import { test, expect } from '@playwright/test';
import { WitnessClient } from '@gate-forge/pack-playwright';
test('${REFUSED_TITLE}', async ({ page }, testInfo) => {
  const session = await new WitnessClient().resolveSession({ testId: testInfo.testId, workerIndex: testInfo.workerIndex });
  if (!session || session.proxyUrl === null) throw new Error('no session credential');
  // A test route registered after the Gateforge route runs first, and
  // continue() ends the chain: the request leaves without the token.
  await page.route('**/api/**', (route) => route.continue());
  await page.goto(session.proxyUrl + '/plain');
  await page.getByRole('button', { name: 'Load' }).click();
  // locator.waitFor, not expect().toBeVisible(): the interruption error of
  // a plain wait carries the close reason as its message, so the refusal
  // text reaches the CLI's failure line (an expect() wraps it and the
  // first line would only say 'expect(locator).toBeVisible() failed').
  await page.getByText('Loaded').waitFor({ timeout: 90_000 });
});
`;

type ObservedRecord = { kind: string; testId?: string; payload?: { exchanges?: Array<{ url: string }> } };
type RunOutcomeRow = { status: string; file?: string; titlePath: string[]; runnerTestId?: string };
type SessionTraceRow = { file?: string; titlePath: string[]; sessions: Array<{ sessionId: string; outcome: string | null }> };

/**
 * Runs one witnessed `test-gates --changed` against an app whose pages the
 * caller describes per URL, with the same detector/policies/test-map shape
 * for `GET /api/items` as the attribute-everything harness in the `it`
 * above. Returns the CLI outcome plus the parsed records and execution
 * result.
 */
async function runRoutedSessionRun(options: {
  serve: (req: IncomingMessage, res: ServerResponse) => void;
  specs: Record<string, string>;
  entries: Array<{ file: string; title: string }>;
}): Promise<{ code: number | null; stdout: string; stderr: string; evidence: string; records: ObservedRecord[]; result: { outcomes: RunOutcomeRow[]; sessionTrace: SessionTraceRow[] } }> {
  const app = createServer((req, res) => {
    res.setHeader('x-gateforge-env-fingerprint', FINGERPRINT);
    options.serve(req, res);
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  try {
    return await withTempRepo({}, async (repo) => {
      installStrictFixture(repo, {});
      const items = endpointResourceName('GET', '/api/items');
      const claims = `['tenant.${items}:http:request-observed', 'tenant.${items}:http:response-status-ok']`;
      const specFiles: Record<string, string> = {};
      for (const { file } of options.entries) specFiles[`specs/${file}`] = options.specs[file]!;
      repo.writeFiles({
        ...specFiles,
        '.gateforge.yml': `${GATEFORGE_YML.replace('adapters: .gateforge/adapters', 'adapters: .gateforge/adapters-api')}runtime: .gateforge/runtime.yml\n`,
        '.gateforge/adapters-api/.gitkeep': '',
        '.gateforge/runtime.yml': 'schemaVersion: 1\nenvAllowlist: [TEST_SERVICE_URL]\n',
        '.gateforge/fixture-detector.mjs': "import { endpointResourceName } from '@gate-forge/http-contract';\nexport default { async discover() { const resourceName = endpointResourceName('GET', '/api/items'); return { resources: [{ schemaVersion: 1, id: 'items', kind: 'http.endpoint', source: 'src/accounts.js', location: { file: 'src/accounts.js', line: 1, col: 0 }, detectorVersion: '1.0.0', attributes: { resourceName, method: 'GET', canonicalPath: '/api/items', identity: 'GET /api/items' } }], unresolved: [], findings: [], classificationSignals: ['plane', 'identity'].map(dimension => ({ schemaVersion: 1, target: { resourceName }, dimension, assertion: dimension === 'plane' ? 'tenant' : ['GET', '/api/items'], basis: 'declaration', source: 'gateforge.fixture', location: { file: 'src/accounts.js', line: 1, col: 0 }, detector: { id: 'gateforge.fixture', version: '1.0.0' } })) }; } };\n",
        '.gateforge/policies.yml': 'schemaVersion: 1\npolicies:\n  - id: observed\n    when: { kind: http.endpoint }\n    require: [http:request-observed, http:response-status-ok]\n',
        'playwright.config.mjs': `export default { testDir: 'specs', workers: 1, retries: 0, timeout: 120_000, projects: [{ name: 'chromium', use: { browserName: 'chromium' } }], use: { headless: true, baseURL: process.env.TEST_SERVICE_URL } };\n`,
        '.gateforge/test-map.yml': 'schemaVersion: 1\ntests:\n' + options.entries.map(({ file, title }) => `  - key: playwright:chromium:specs/${file}:${title}\n    selector: { runner: playwright, project: chromium, file: specs/${file}, titlePath: ['${title}'] }\n    kind: observed-e2e\n    claims: ${claims}\n    reason: Browser action loads items.\n`).join(''),
      });
      repo.git(['add', '-A']);
      repo.git(['commit', '--no-gpg-sign', '--quiet', '-m', 'routed session fixture']);
      repo.writeFiles({ 'src/accounts.js': '// changed endpoint source\n' });
      repo.git(['add', 'src/accounts.js']);
      const { env } = operatorEnvironment();
      const child = spawn(process.execPath, [join(ROOT, 'packages/cli/bin/gateforge.js'), 'test-gates', '--changed', '--format', 'json'], {
        cwd: repo.root,
        env: {
          ...stripGateforgeAmbient(process.env),
          ...env,
          TEST_SERVICE_URL: url,
          GATEFORGE_APP_BASE_URL: url,
          GATEFORGE_TARGET_BASE_URL: url,
          GATEFORGE_TARGET_FINGERPRINT: FINGERPRINT,
          GATEFORGE_APPROVED_POLICY_DIGEST: trustedPolicyDigestForConfig(repo.root, loadConfigAt(repo.root)),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', chunk => { stdout += String(chunk); });
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
      const evidence = `${stdout}\n${stderr}`;
      const recordsPath = repo.path('.gateforge/test-gates/records.json');
      const resultPath = repo.path('.gateforge/test-gates/execution-result.json');
      const records = existsSync(recordsPath) ? JSON.parse(readFileSync(recordsPath, 'utf8')) as ObservedRecord[] : [];
      const result = existsSync(resultPath) ? JSON.parse(readFileSync(resultPath, 'utf8')) as { outcomes: RunOutcomeRow[]; sessionTrace: SessionTraceRow[] } : { outcomes: [], sessionTrace: [] };
      return { code, stdout, stderr, evidence, records, result };
    });
  } finally {
    await new Promise<void>((resolve, reject) => app.close(error => error ? reject(error) : resolve()));
    cleanupWitnessedFixture();
  }
}

describe('automatic witnessed Playwright sessions', () => {
  it.each([false, true])('attributes every unchanged import shape, preserves extension hooks and direct API boundaries (CJS-only shim: %s)', async (cjsOnlyShim) => {
    const app = createServer((req, res) => {
      res.setHeader('x-gateforge-env-fingerprint', FINGERPRINT);
      if (req.url === '/') {
        res.setHeader('content-type', 'text/html');
        res.end('<button>Load</button><div id="result"></div><script>document.querySelector("button").onclick=async()=>{const response=await fetch("/api/items");const body=await response.json();document.querySelector("#result").textContent=body.message||"Loaded"}</script>');
      } else { res.setHeader('content-type', 'application/json'); res.end('{}'); }
    });
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    try {
      const reservation = createServer();
      await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
      const probePort = (reservation.address() as AddressInfo).port;
      await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
      await withTempRepo({}, async (repo) => {
        installStrictFixture(repo, {});
        if (cjsOnlyShim) {
          // Replace only the temporary consumer's dependency link, never its target.
          unlinkSync(repo.path('node_modules'));
          repo.writeFiles({
            'node_modules/@playwright/test/package.json': '{"name":"@playwright/test","main":"index.js"}\n',
            'node_modules/@playwright/test/index.js': "module.exports = require('playwright/test');\n",
          });
          const dependencies = process.env['GATEFORGE_PHYSICAL_NODE_MODULES'] ?? join(ROOT, 'node_modules');
          for (const dependency of ['playwright', '@gate-forge']) {
            symlinkSync(join(dependencies, dependency), repo.path(`node_modules/${dependency}`), 'dir');
          }
        }
        const consumerCases = cjsOnlyShim
          ? [...cases, ['alias-shim.spec.mts', "import { test, expect } from 'playwright/test';\nimport runtime from '../playwright-runtime.cjs';\ntest.beforeEach(() => { expect(runtime.test).toBe(test); expect(runtime.expect).toBe(expect); });", 'test'] as const]
          : cases;
        const specs: Record<string, string> = {};
        for (const [file, imports, call] of consumerCases) {
          specs[`specs/${file}`] = `${imports}\n${call}('${file}', async ({ page }) => {\n${file === 'root.spec.ts' ? "const api = await test.request.newContext(); await api.get('/api/direct'); await api.dispose();" : ''}\n${file === 'explicit.spec.ts' ? "expect(plain.request.newContext).toBeDefined(); expect(plain.chromium).toBeDefined(); expect(test.request).toBeUndefined(); expect(test.chromium).toBeUndefined(); expect(test.test).toBeUndefined();" : ''}\nawait page.goto('/'); await page.getByRole('button', { name: 'Load' }).click(); await expect(page.getByText('Loaded')).toBeVisible();\n});\n`;
        }
        specs['specs/direct.spec.ts'] = "import { test, request, expect } from '@playwright/test';\ntest('direct only', async () => { const api = await request.newContext(); expect((await api.get('/api/direct')).status()).toBe(200); await api.dispose(); });\n";
        specs['specs/routes.spec.ts'] = ROUTE_SPEC;
        specs['specs/processes.spec.cjs'] = `const { test, expect } = require('@playwright/test');
const { spawnSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
test('inherited hook stays out of application processes', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Load' }).click();
  await expect(page.getByText('Loaded')).toBeVisible();
  const server = JSON.parse(readFileSync('server-process.json', 'utf8'));
  const child = spawnSync(process.execPath, ['-e', ${JSON.stringify(`console.log(${PROCESS_PROBE})`)}], { encoding: 'utf8' });
  expect(child.status, child.stderr).toBe(0);
  const grandchild = JSON.parse(child.stdout);
  writeFileSync('grandchild-process.json', JSON.stringify(grandchild));
  for (const probe of [server, grandchild]) {
    expect.soft(probe.nodeOptions).toContain('auto-session.cjs');
    expect.soft(probe.fixtureLoaded).toBe(false);
    expect.soft(probe.playwrightModule).not.toContain('auto-session-wrapper');
    expect.soft(probe.playwrightModule.replaceAll('\\\\', '/')).toContain('/node_modules/@playwright/test/');
  }
});
`;
        if (cjsOnlyShim) {
          // This consumer uses the real ESM entry; its @playwright/test shim has no named exports.
          for (const file of Object.keys(specs)) {
            specs[file] = specs[file]!.replaceAll("from '@playwright/test'", "from 'playwright/test'");
          }
        }
        repo.writeFiles({
          ...specs,
          'playwright-runtime.cjs': "const { test, expect } = require('playwright/test');\nmodule.exports = { test, expect };\n",
          'probe-server.cjs': `const { createServer } = require('node:http');
const { writeFileSync } = require('node:fs');
const probe = ${PROCESS_PROBE};
writeFileSync('server-process.json', probe);
createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(probe); }).listen(${probePort}, '127.0.0.1');
`,
          '.gateforge.yml': `${GATEFORGE_YML.replace('adapters: .gateforge/adapters', 'adapters: .gateforge/adapters-api')}runtime: .gateforge/runtime.yml\n`,
          '.gateforge/adapters-api/.gitkeep': '',
          '.gateforge/runtime.yml': 'schemaVersion: 1\nenvAllowlist: [TEST_SERVICE_URL]\n',
          '.gateforge/fixture-detector.mjs': "import { endpointResourceName } from '@gate-forge/http-contract';\nexport default { async discover() { const resourceName = endpointResourceName('GET', '/api/items'); return { resources: [{ schemaVersion: 1, id: 'items', kind: 'http.endpoint', source: 'src/accounts.js', location: { file: 'src/accounts.js', line: 1, col: 0 }, detectorVersion: '1.0.0', attributes: { resourceName, method: 'GET', canonicalPath: '/api/items', identity: 'GET /api/items' } }], unresolved: [], findings: [], classificationSignals: ['plane', 'identity'].map(dimension => ({ schemaVersion: 1, target: { resourceName }, dimension, assertion: dimension === 'plane' ? 'tenant' : ['GET', '/api/items'], basis: 'declaration', source: 'gateforge.fixture', location: { file: 'src/accounts.js', line: 1, col: 0 }, detector: { id: 'gateforge.fixture', version: '1.0.0' } })) }; } };\n",
          '.gateforge/policies.yml': 'schemaVersion: 1\npolicies:\n  - id: observed\n    when: { kind: http.endpoint }\n    require: [http:request-observed, http:response-status-ok]\n',
          'playwright.config.mjs': `export default { testDir: 'specs', workers: 1, retries: 0, webServer: { command: 'node probe-server.cjs', url: 'http://127.0.0.1:${probePort}', reuseExistingServer: false }, projects: [{ name: 'chromium', use: { browserName: 'chromium' } }], use: { headless: true, baseURL: process.env.TEST_SERVICE_URL } };\n`,
          '.gateforge/test-map.yml': 'schemaVersion: 1\ntests:\n' + [...consumerCases.map(([file]) => ({ file, title: file })), { file: 'processes.spec.cjs', title: 'inherited hook stays out of application processes' }, ...['context continue keeps the session rewrite', 'later page continue keeps its outcome'].map(title => ({ file: 'routes.spec.ts', title }))].map(({ file, title }) => `  - key: playwright:chromium:specs/${file}:${title}\n    selector: { runner: playwright, project: chromium, file: specs/${file}, titlePath: ['${title}'] }\n    kind: observed-e2e\n    claims: ['tenant.${endpointResourceName('GET', '/api/items')}:http:request-observed', 'tenant.${endpointResourceName('GET', '/api/items')}:http:response-status-ok']\n    reason: Browser action loads items.\n`).join(''),
        });
        repo.git(['add', '-A']);
        repo.git(['commit', '--no-gpg-sign', '--quiet', '-m', 'neutral automatic session fixture']);
        repo.writeFiles({ 'src/accounts.js': '// changed endpoint source\n' });
        repo.git(['add', 'src/accounts.js']);
        // Witnessed execution intentionally excludes consumer webServer hooks.
        // First exercise native Playwright's actual server child with the same preload.
        const [executable, ...command] = defaultPlaywrightCommand(repo.root);
        const native = spawn(executable!, [...command, 'test', 'processes.spec.cjs', ...(cjsOnlyShim ? ['alias-shim.spec.mts'] : []), '--reporter=line'], {
          cwd: repo.root,
          env: {
            ...stripGateforgeAmbient(process.env),
            TEST_SERVICE_URL: url,
            NODE_OPTIONS: autoSessionNodeOptions(process.env.NODE_OPTIONS),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let nativeOutput = '';
        native.stdout.on('data', chunk => { nativeOutput += String(chunk); });
        native.stderr.on('data', chunk => { nativeOutput += String(chunk); });
        const nativeCode = await new Promise<number | null>((resolve, reject) => { native.once('error', reject); native.once('close', resolve); });
        expect.soft(nativeCode, nativeOutput).toBe(0);
        const { env } = operatorEnvironment();
        const child = spawn(process.execPath, [join(ROOT, 'packages/cli/bin/gateforge.js'), 'test-gates', '--changed', '--format', 'json'], {
          cwd: repo.root,
          env: {
            ...stripGateforgeAmbient(process.env),
            ...env,
            TEST_SERVICE_URL: url,
            GATEFORGE_APP_BASE_URL: url,
            GATEFORGE_TARGET_BASE_URL: url,
            GATEFORGE_TARGET_FINGERPRINT: FINGERPRINT,
            GATEFORGE_APPROVED_POLICY_DIGEST: trustedPolicyDigestForConfig(repo.root, loadConfigAt(repo.root)),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = ''; let stderr = '';
        child.stdout.on('data', chunk => { stdout += String(chunk); });
        child.stderr.on('data', chunk => { stderr += String(chunk); });
        await new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('close', () => resolve()); });
        const report = JSON.parse(stdout);
        expect(existsSync(repo.path('.gateforge/test-gates/records.json')), `${stdout}\n${stderr}`).toBe(true);
        const records = JSON.parse(readFileSync(repo.path('.gateforge/test-gates/records.json'), 'utf8')) as Array<{ kind: string; testId?: string; payload?: { channel?: string; exchanges?: Array<{ url: string }> } }>;
        const result = JSON.parse(readFileSync(repo.path('.gateforge/test-gates/execution-result.json'), 'utf8'));
        const evidence = `${stdout}\n${stderr}`;
        expect.soft(result.outcomes, evidence).toHaveLength(consumerCases.length + 5);
        expect.soft(result.outcomes.every((row: { status: string }) => row.status === 'passed'), evidence).toBe(true);
        for (const [file] of consumerCases) {
          const outcome = result.outcomes.find((row: { titlePath: string[] }) => row.titlePath.includes(file));
          expect.soft(outcome?.status, evidence).toBe('passed');
          const observed = records.filter(row => row.kind === 'http.observed' && row.testId === outcome?.runnerTestId);
          expect.soft(observed.flatMap(row => row.payload?.exchanges ?? []).some(exchange => exchange.url.endsWith('/api/items')), file + evidence).toBe(true);
          expect.soft(result.sessionTrace.find((row: { titlePath: string[] }) => row.titlePath.includes(file))?.sessions.length, file + evidence).toBe(1);
        }
        for (const title of ['context stub keeps its outcome', 'context continue keeps the session rewrite', 'later page continue keeps its outcome']) {
          const outcome = result.outcomes.find((row: { titlePath: string[] }) => row.titlePath.includes(title));
          expect.soft(outcome?.status, title + evidence).toBe('passed');
          const hasItemsExchange = records.some(row => row.kind === 'http.observed' && row.testId === outcome?.runnerTestId && row.payload?.exchanges?.some(exchange => exchange.url.endsWith('/api/items')));
          expect.soft(hasItemsExchange, title + evidence).toBe(title === 'context continue keeps the session rewrite');
        }
        const processTitle = 'inherited hook stays out of application processes';
        const processOutcome = result.outcomes.find((row: { titlePath: string[] }) => row.titlePath.includes(processTitle));
        expect.soft(processOutcome?.status, processTitle + evidence).toBe('passed');
        expect.soft(records.some(row => row.kind === 'http.observed' && row.testId === processOutcome?.runnerTestId && row.payload?.exchanges?.some(exchange => exchange.url.endsWith('/api/items'))), processTitle + evidence).toBe(true);
        for (const file of ['server-process.json', 'grandchild-process.json']) {
          const probe = JSON.parse(readFileSync(repo.path(file), 'utf8'));
          expect.soft(probe.nodeOptions, file).toContain('auto-session.cjs');
          expect.soft(probe.fixtureLoaded, file).toBe(false);
          expect.soft(probe.playwrightModule, file).not.toContain('auto-session-wrapper');
          expect.soft(probe.playwrightModule.replaceAll('\\', '/'), file).toContain('/node_modules/@playwright/test/');
        }
        const directExchanges = records.filter(row => row.kind === 'http.observed' && row.testId).flatMap(row => (row.payload?.exchanges ?? []) as Array<{ url: string; initiator?: string }>).filter(exchange => exchange.url.endsWith('/api/direct'));
        expect.soft(directExchanges.length, evidence).toBeGreaterThan(0);
        expect.soft(directExchanges.every(exchange => exchange.initiator === 'test-code'), evidence).toBe(true);
        expect.soft(records.some(row => row.payload?.channel === 'direct'), evidence).toBe(false);
        expect.soft(result.measuredTests, evidence).toBe(consumerCases.length + 5);
        expect.soft(result.executedTests, evidence).toBe(consumerCases.length + 5);
        expect.soft(result.measuredTests, evidence).toBe(result.executedTests);
        expect.soft(report.execution.measuredTests, evidence).toBe(consumerCases.length + 5);
        expect.soft(report.execution.executedTests, evidence).toBe(consumerCases.length + 5);
        console.log(`auto-session evidence: measured=${result.measuredTests}, executed=${result.executedTests}, aliasCases=${consumerCases.filter(([file]) => file.startsWith('alias-')).length}, cjsOnlyShim=${cjsOnlyShim}`);
      });
    } finally {
      await new Promise<void>((resolve, reject) => app.close(error => error ? reject(error) : resolve()));
      cleanupWitnessedFixture();
    }
  }, 240_000);

  it('a service worker on the session proxy origin is tagged, forwarded, and observed', async () => {
    const run = await runRoutedSessionRun({
      entries: [{ file: 'sw.spec.ts', title: SW_TITLE }],
      specs: { 'sw.spec.ts': SW_SPEC },
      serve: (req, res) => {
        if (req.url === '/') {
          res.setHeader('content-type', 'text/html');
          res.end(SW_PAGE);
        } else if (req.url === '/sw.js') {
          res.setHeader('content-type', 'text/javascript');
          res.end(SW_SOURCE);
        } else { res.setHeader('content-type', 'application/json'); res.end('{}'); }
      },
    });
    const evidence = run.evidence;
    expect(run.code, evidence).toBe(0);
    const outcome = run.result.outcomes.find((row) => row.file === 'specs/sw.spec.ts');
    expect.soft(outcome?.status, evidence).toBe('passed');
    const traceRow = run.result.sessionTrace.find((row) => row.file === 'specs/sw.spec.ts');
    expect.soft(traceRow?.sessions[0]?.outcome, evidence).toBe('passed');
    const observed = run.records.filter((row) => row.kind === 'http.observed' && row.testId === outcome?.runnerTestId);
    expect.soft(observed.flatMap((row) => row.payload?.exchanges ?? []).some((exchange) => exchange.url.endsWith('/api/items')), evidence).toBe(true);
  }, 240_000);

  it('a refused session-origin request fails the test at once instead of hanging to its timeout', async () => {
    const started = Date.now();
    const run = await runRoutedSessionRun({
      entries: [{ file: 'refused.spec.ts', title: REFUSED_TITLE }],
      specs: { 'refused.spec.ts': REFUSED_SPEC },
      serve: (req, res) => {
        if (req.url === '/plain') {
          res.setHeader('content-type', 'text/html');
          res.end(REFUSED_PAGE);
        } else { res.setHeader('content-type', 'application/json'); res.end('{}'); }
      },
    });
    const wallSeconds = (Date.now() - started) / 1000;
    const evidence = run.evidence;
    expect(run.code, evidence).not.toBe(0);
    expect.soft(wallSeconds, `wall ${wallSeconds.toFixed(1)}s; a hung run waits out the in-spec 90s ${evidence}`).toBeLessThan(60);
    expect.soft(evidence).toContain('session proxy refused GET /api/items');
    expect.soft(evidence).toContain('route.fallback()');
    const outcome = run.result.outcomes.find((row) => row.file === 'specs/refused.spec.ts');
    expect.soft(outcome?.status, evidence).toBe('failed');
    const traceRow = run.result.sessionTrace.find((row) => row.file === 'specs/refused.spec.ts');
    expect.soft(traceRow?.sessions[0]?.outcome, evidence).toBe('credential-contested');
  }, 240_000);
});
