import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { withTempRepo, type TempRepo } from '@gate-forge/core';
import { startAttestationProxy, stripGateforgeAmbient } from '@gate-forge/pack-playwright';
import { loadConfigAt, VERIFIER_KEY_FILE_ENV } from '../src/commands/common.js';
import { trustedPolicyDigestForConfig } from '../src/execution.js';
import {
  CLASSIFICATION_POLICY_YML,
  DETECTOR,
  FINGERPRINT,
  GATEFORGE_YML,
  POLICIES_YML,
  ROOT,
  cleanupWitnessedFixture,
  operatorEnvironment,
  startApp,
} from './witnessed-run-fixture.js';

const CLI_BIN = join(ROOT, 'packages/cli/bin/gateforge.js');
const STATE_DIR = '.gateforge/test-gates';
const TEMP_DIRS: string[] = [];

afterAll(() => {
  cleanupWitnessedFixture();
  for (const dir of TEMP_DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<CliRun> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd,
      env: { ...stripGateforgeAmbient(process.env), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(new Error(`runCli timed out after 45s on [${args.join(' ')}]\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 45_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
  });
}

function timingSpec(name: string, sleepMs: number, timingLogPath: string): string {
  return `import { test, expect } from '@gate-forge/pack-playwright/fixture';
import { appendFileSync } from 'node:fs';
test(${JSON.stringify(name)}, async () => {
  const start = Date.now();
  await new Promise((r) => setTimeout(r, ${String(sleepMs)}));
  const end = Date.now();
  appendFileSync(${JSON.stringify(timingLogPath)}, JSON.stringify({ name: ${JSON.stringify(name)}, start, end }) + '\\n');
  expect(end).toBeGreaterThanOrEqual(start);
});
`;
}

const EMPTY_DETECTOR = `export default {
  async discover() {
    return { resources: [], unresolved: [], findings: [], classificationSignals: [] };
  },
};
`;

function baseFixtureFiles(runtimeWorkersCap: number): Record<string, string> {
  return {
    '.gitignore': 'node_modules\n.gateforge/test-gates/\n',
    'package.json': JSON.stringify({ name: 'mw-fixture', private: true, type: 'module' }, null, 2),
    'src/accounts.js': 'export const ok = true;\n',
    '.gateforge/fixture-detector.mjs': EMPTY_DETECTOR,
    '.gateforge/policies.yml': POLICIES_YML,
    '.gateforge/classification-policy.yml': CLASSIFICATION_POLICY_YML,
    '.gateforge/baselines/obligations.json': JSON.stringify({ schemaVersion: 1, fingerprints: [] }, null, 2),
    '.gateforge/runtime.yml': `schemaVersion: 1\nworkers: ${String(runtimeWorkersCap)}\n`,
    '.gateforge.yml': `${GATEFORGE_YML}runtime: .gateforge/runtime.yml\n`,
    'playwright.config.mjs': `import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: 'specs',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  use: { headless: true, trace: 'off' },
  timeout: 60_000,
});
`,
  };
}

function linkNodeModules(repo: TempRepo): void {
  symlinkSync(
    process.env['GATEFORGE_PHYSICAL_NODE_MODULES'] ?? join(ROOT, 'node_modules'),
    join(repo.root, 'node_modules'),
    'dir',
  );
}

function setupMultiWorkerRepo(repo: TempRepo, timingLogPath: string, runtimeWorkersCap: number): void {
  repo.commitFiles(
    {
      ...baseFixtureFiles(runtimeWorkersCap),
      'specs/w0_g0_a.spec.ts': timingSpec('w0_g0_a', 150, timingLogPath),
      'specs/w0_g0_b.spec.ts': timingSpec('w0_g0_b', 150, timingLogPath),
      'specs/w0_g1.spec.ts': timingSpec('w0_g1', 350, timingLogPath),
      'specs/w1_g0.spec.ts': timingSpec('w1_g0', 50, timingLogPath),
    },
    'initial multi-worker fixture',
  );
  linkNodeModules(repo);
}

// The auto `browserPages` fixture resolves this session before the body runs,
// so the victim is the first claimant; it holds the session until the thief reports.
function victimSpec(handoffPath: string, resultPath: string): string {
  return `import { test } from '@gate-forge/pack-playwright/fixture';
import { existsSync, writeFileSync } from 'node:fs';
test('victim', async ({}, testInfo) => {
  writeFileSync(${JSON.stringify(handoffPath)}, JSON.stringify({ testId: testInfo.testId, workerIndex: testInfo.workerIndex }));
  for (let i = 0; i < 400 && !existsSync(${JSON.stringify(resultPath)}); i += 1) {
    await new Promise((r) => setTimeout(r, 50));
  }
});
`;
}

// The two specs run in separate Playwright worker processes sharing only the
// filesystem, so no fake clock spans them: the thief polls the handoff file
// (bounded) until the victim writes it.
function thiefSpec(handoffPath: string, resultPath: string): string {
  return `import { test } from '@gate-forge/pack-playwright/fixture';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
test('thief', async () => {
  for (let i = 0; i < 400 && !existsSync(${JSON.stringify(handoffPath)}); i += 1) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const handoff = JSON.parse(readFileSync(${JSON.stringify(handoffPath)}, 'utf8'));
  const response = await fetch(process.env.GATEFORGE_WITNESS_URL + '/sessions/resolve', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gateforge-run': process.env.GATEFORGE_RUN_TOKEN ?? '' },
    body: JSON.stringify(handoff),
  });
  const body = await response.json().catch(() => null);
  writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ status: response.status, hasToken: typeof body?.sessionToken === 'string' }));
});
`;
}

function setupThiefRepo(repo: TempRepo, handoffPath: string, resultPath: string): void {
  repo.commitFiles(
    {
      ...baseFixtureFiles(2),
      'specs/victim.spec.ts': victimSpec(handoffPath, resultPath),
      'specs/thief.spec.ts': thiefSpec(handoffPath, resultPath),
    },
    'victim and thief fixture',
  );
  linkNodeModules(repo);
}

describe('sealed multi-worker test-gates e2e (P2)', () => {
  it('runs --changed --workers 2, seals workers:2, and passes check --require-e2e', async () => {
    const app = await startApp();
    const proxy = await startAttestationProxy(app.url, FINGERPRINT);
    try {
      await withTempRepo({ prefix: 'gf-mw-e2e-1-' }, async (repo) => {
        const logDir = mkdtempSync(join(tmpdir(), 'gf-mw-e2e-1-'));
        TEMP_DIRS.push(logDir);
        const timingLog = join(logDir, 'timing.jsonl');
        setupMultiWorkerRepo(repo, timingLog, 4);

        const operator = operatorEnvironment();
        const policyDigest = trustedPolicyDigestForConfig(repo.root, loadConfigAt(repo.root));
        const env: NodeJS.ProcessEnv = {
          ...operator.env,
          GATEFORGE_APP_BASE_URL: proxy.url,
          GATEFORGE_TARGET_BASE_URL: proxy.url,
          GATEFORGE_TARGET_FINGERPRINT: FINGERPRINT,
          GATEFORGE_APPROVED_POLICY_DIGEST: policyDigest,
          [VERIFIER_KEY_FILE_ENV]: operator.keyFile,
        };

        const run = await runCli(repo.root, ['test-gates', '--changed', '--workers', '2', '--format', 'json'], env);
        expect(run.code, `stderr: ${run.stderr}\nstdout: ${run.stdout}`).toBe(0);

        const execResult = JSON.parse(readFileSync(join(repo.root, STATE_DIR, 'execution-result.json'), 'utf8')) as {
          workers?: number;
          scheduleDigest?: string;
          complete: boolean;
        };
        expect(execResult.complete).toBe(true);
        expect(execResult.workers).toBe(2);
        expect(execResult.scheduleDigest).toBeUndefined();

        const check = await runCli(repo.root, ['check', '--require-e2e', '--format', 'json'], env);
        expect(check.code, `check stderr: ${check.stderr}`).toBe(0);
      });
    } finally {
      await proxy.stop();
      app.stop();
    }
  }, 120_000);

  it('refuses a thief who claims a victim session second: the thief gets 409 and the run is incomplete', async () => {
    const app = await startApp();
    const proxy = await startAttestationProxy(app.url, FINGERPRINT);
    try {
      await withTempRepo({ prefix: 'gf-mw-e2e-thief-' }, async (repo) => {
        const handoffDir = mkdtempSync(join(tmpdir(), 'gf-mw-thief-'));
        TEMP_DIRS.push(handoffDir);
        const handoffPath = join(handoffDir, 'handoff.json');
        const resultPath = join(handoffDir, 'thief-result.json');
        setupThiefRepo(repo, handoffPath, resultPath);

        const operator = operatorEnvironment();
        const policyDigest = trustedPolicyDigestForConfig(repo.root, loadConfigAt(repo.root));
        const env: NodeJS.ProcessEnv = {
          ...operator.env,
          GATEFORGE_APP_BASE_URL: proxy.url,
          GATEFORGE_TARGET_BASE_URL: proxy.url,
          GATEFORGE_TARGET_FINGERPRINT: FINGERPRINT,
          GATEFORGE_APPROVED_POLICY_DIGEST: policyDigest,
          [VERIFIER_KEY_FILE_ENV]: operator.keyFile,
        };

        const run = await runCli(repo.root, ['test-gates', '--changed', '--workers', '2', '--format', 'json'], env);
        const thief = JSON.parse(readFileSync(resultPath, 'utf8')) as { status: number; hasToken: boolean };
        expect(thief.status, `run stderr: ${run.stderr}`).toBe(409);
        expect(thief.hasToken).toBe(false);

        expect(run.code).not.toBe(0);
        const executionResultPath = join(repo.root, STATE_DIR, 'execution-result.json');
        const execResult = JSON.parse(readFileSync(executionResultPath, 'utf8')) as { complete: boolean };
        expect(execResult.complete).toBe(false);
        const report = run.stdout + run.stderr + readFileSync(executionResultPath, 'utf8');
        expect(report).toContain('RUN_INCOMPLETE');
        expect(report).toContain('credential-contested');
      });
    } finally {
      await proxy.stop();
      app.stop();
    }
  }, 120_000);

  it('enforces --schedule Wave 0 < Wave 1, same-group serial, disjoint overlap, canonical projects, and tamper failure', async () => {
    const app = await startApp();
    const proxy = await startAttestationProxy(app.url, FINGERPRINT);
    try {
      await withTempRepo({ prefix: 'gf-mw-e2e-2-' }, async (repo) => {
        const logDir = mkdtempSync(join(tmpdir(), 'gf-mw-e2e-2-'));
        TEMP_DIRS.push(logDir);
        const timingLog = join(logDir, 'timing.jsonl');
        setupMultiWorkerRepo(repo, timingLog, 2);

        const schedule = {
          schemaVersion: 1,
          waves: [
            {
              groups: [
                ['specs/w0_g0_a.spec.ts', 'specs/w0_g0_b.spec.ts'],
                ['specs/w0_g1.spec.ts'],
              ],
            },
            {
              groups: [['specs/w1_g0.spec.ts']],
            },
          ],
        };
        repo.commitFiles(
          {
            'schedule.json': JSON.stringify(schedule, null, 2),
            'schedule-missing.json': JSON.stringify(
              { schemaVersion: 1, waves: [{ groups: [['specs/w0_g0_a.spec.ts']] }] },
              null,
              2,
            ),
            'schedule-dup.json': JSON.stringify(
              {
                schemaVersion: 1,
                waves: [
                  {
                    groups: [
                      ['specs/w0_g0_a.spec.ts', 'specs/w0_g0_b.spec.ts'],
                      ['specs/w0_g0_a.spec.ts', 'specs/w0_g1.spec.ts'],
                    ],
                  },
                  { groups: [['specs/w1_g0.spec.ts']] },
                ],
              },
              null,
              2,
            ),
          },
          'add schedules',
        );

        const operator = operatorEnvironment();
        const policyDigest = trustedPolicyDigestForConfig(repo.root, loadConfigAt(repo.root));
        const env: NodeJS.ProcessEnv = {
          ...operator.env,
          GATEFORGE_APP_BASE_URL: proxy.url,
          GATEFORGE_TARGET_BASE_URL: proxy.url,
          GATEFORGE_TARGET_FINGERPRINT: FINGERPRINT,
          GATEFORGE_APPROVED_POLICY_DIGEST: policyDigest,
          [VERIFIER_KEY_FILE_ENV]: operator.keyFile,
        };

        // Negative: over-cap --workers
        const overCap = await runCli(repo.root, ['test-gates', '--changed', '--workers', '3'], env);
        expect(overCap.code).toBe(2);

        // Negative: duplicate file in --schedule
        const dupRun = await runCli(
          repo.root,
          ['test-gates', '--changed', '--workers', '2', '--schedule', 'schedule-dup.json'],
          env,
        );
        expect(dupRun.code).toBe(2);

        // Negative: missing planned body file in --schedule
        const missingRun = await runCli(
          repo.root,
          ['test-gates', '--changed', '--workers', '2', '--schedule', 'schedule-missing.json'],
          env,
        );
        expect(missingRun.code).toBe(2);

        // Positive: scheduled 2-worker run
        const run = await runCli(
          repo.root,
          ['test-gates', '--changed', '--workers', '2', '--schedule', 'schedule.json', '--format', 'json'],
          env,
        );
        expect(run.code, `stderr: ${run.stderr}\nstdout: ${run.stdout}`).toBe(0);

        const entries = readFileSync(timingLog, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { name: string; start: number; end: number });
        const byName = new Map(entries.map((entry) => [entry.name, entry]));
        const g0a = byName.get('w0_g0_a')!;
        const g0b = byName.get('w0_g0_b')!;
        const g1 = byName.get('w0_g1')!;
        const w1 = byName.get('w1_g0')!;

        // Same-group serial: g0a and g0b must NOT overlap
        expect(g0a.end <= g0b.start || g0b.end <= g0a.start).toBe(true);
        // Disjoint overlap: g1 (350ms) overlaps with at least one of g0a/g0b
        const g0MinStart = Math.min(g0a.start, g0b.start);
        const g0MaxEnd = Math.max(g0a.end, g0b.end);
        expect(g1.start < g0MaxEnd && g0MinStart < g1.end).toBe(true);
        // Wave 0 < Wave 1
        expect(w1.start).toBeGreaterThanOrEqual(Math.max(g0MaxEnd, g1.end));

        const execResult = JSON.parse(readFileSync(join(repo.root, STATE_DIR, 'execution-result.json'), 'utf8')) as {
          workers?: number;
          scheduleDigest?: string;
          outcomes: Array<{ project: string | null }>;
        };
        expect(execResult.workers).toBe(2);
        expect(execResult.scheduleDigest).toMatch(/^[0-9a-f]{64}$/);
        expect(execResult.outcomes.every((o) => o.project === 'chromium')).toBe(true);

        const check = await runCli(repo.root, ['check', '--require-e2e', '--format', 'json'], env);
        expect(check.code, `check stderr: ${check.stderr}`).toBe(0);

        // Negative: tamper ExecutionResult.workers after sealing -> check fails with ENFORCEMENT_UNTRUSTED
        const execPath = join(repo.root, STATE_DIR, 'execution-result.json');
        const tampered = { ...execResult, workers: 8 };
        writeFileSync(execPath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');
        const tamperedCheck = await runCli(repo.root, ['check', '--require-e2e', '--format', 'json'], env);
        expect(tamperedCheck.code).not.toBe(0);
        expect(tamperedCheck.stdout + tamperedCheck.stderr).toContain('ENFORCEMENT_UNTRUSTED');
      });
    } finally {
      await proxy.stop();
      app.stop();
    }
  }, 180_000);
});
