import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GateforgeReporter,
  executeSupervisedPlaywright,
  synthesizeTrustedConfig,
  type ReporterTest,
} from '../src/index.js';
import { readSpoolEvents, spoolPathFor } from '../src/supervisor/spool.js';

describe('sealed multi-worker pack-playwright unit (P1)', () => {
  it('synthesizes byte-identical serial config by default and supports workers + per-project workers + projectAliases', () => {
    const root = mkdtempSync(join(tmpdir(), 'gf-trusted-cfg-'));
    try {
      const serialDir = join(root, 'serial');
      const serial = synthesizeTrustedConfig({
        cwd: root,
        stateDir: serialDir,
        runId: 'run-serial',
        reporterEntry: '/abs/reporter.js',
      });
      const serialText = readFileSync(serial.configPath, 'utf8');
      expect(serialText).toContain('  workers: 1,');
      expect(serialText).toContain('  fullyParallel: false,');
      expect(serialText).toContain('  retries: 0,');
      expect(serialText).toContain('  forbidOnly: true,');
      expect(serial.reporterOptions.projectAliases).toBeUndefined();

      const parallelDir = join(root, 'parallel');
      const aliases = {
        e2e__w0_g0: 'e2e',
        e2e__w1_g0: null,
      };
      const parallel = synthesizeTrustedConfig({
        cwd: root,
        stateDir: parallelDir,
        runId: 'run-parallel',
        reporterEntry: '/abs/reporter.js',
        workers: 4,
        projectAliases: aliases,
        projectScopes: [
          { name: 'e2e__w0_g0', files: ['a.spec.ts'], workers: 1 },
          { name: 'e2e__w1_g0', files: ['b.spec.ts'], dependencies: ['e2e__w0_g0'], workers: 1 },
        ],
      });
      const parallelText = readFileSync(parallel.configPath, 'utf8');
      expect(parallelText).toContain('  workers: 4,');
      expect(parallelText).toContain('  fullyParallel: false,');
      expect(parallelText).toContain('"workers":1');
      expect(parallelText).toContain('"dependencies":["e2e__w0_g0"]');
      expect(parallel.reporterOptions.projectAliases).toEqual(aliases);

      expect(() =>
        synthesizeTrustedConfig({
          cwd: root,
          stateDir: join(root, 'bad0'),
          runId: 'run-bad0',
          reporterEntry: '/abs/reporter.js',
          workers: 0,
        }),
      ).toThrow(RangeError);
      expect(() =>
        synthesizeTrustedConfig({
          cwd: root,
          stateDir: join(root, 'bad33'),
          runId: 'run-bad33',
          reporterEntry: '/abs/reporter.js',
          workers: 33,
        }),
      ).toThrow(RangeError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('maps synthetic project names via projectAliases in GateforgeReporter', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gf-reporter-alias-'));
    try {
      const stateDir = join(root, 'state');
      const outcomesPath = join(stateDir, 'runner-outcomes.json');
      const reporter = new GateforgeReporter({
        stateDir,
        runId: 'run-alias',
        outcomesPath,
        obligationsPath: '',
        candidateRoot: root,
        projectAliases: {
          e2e__w0_g0: 'e2e',
          unscoped__w0_g0: null,
        },
      });

      const mkTest = (id: string, projectName: string, fileName: string): ReporterTest => ({
        id,
        title: id,
        location: { file: join(root, fileName), line: 1, column: 1 },
        parent: {
          type: 'file',
          title: fileName,
          location: { file: join(root, fileName), line: 1, column: 1 },
          parent: {
            type: 'project',
            title: projectName,
            parent: { type: 'root', title: '' },
          },
        },
        project: { name: projectName },
      });

      const t1 = mkTest('t1', 'e2e__w0_g0', 'a.spec.ts');
      const t2 = mkTest('t2', 'unscoped__w0_g0', 'b.spec.ts');
      reporter.onTestBegin(t1, { workerIndex: 0 });
      reporter.onTestEnd(t1, { status: 'passed', duration: 10, retry: 0, workerIndex: 0 });
      reporter.onTestBegin(t2, { workerIndex: 1 });
      reporter.onTestEnd(t2, { status: 'passed', duration: 10, retry: 0, workerIndex: 1 });
      await reporter.onEnd({ status: 'passed' });

      const { events } = readSpoolEvents(spoolPathFor(stateDir, 'run-alias'), 0);
      expect(events.filter((e) => e.testId === 't1').every((e) => e.project === 'e2e')).toBe(true);
      expect(events.filter((e) => e.testId === 't2').every((e) => e.project === null)).toBe(true);

      const outcomes = JSON.parse(readFileSync(outcomesPath, 'utf8')) as {
        outcomes: Array<{ testId: string; project: string | null }>;
      };
      expect(outcomes.outcomes.find((t) => t.testId === 't1')?.project).toBe('e2e');
      expect(outcomes.outcomes.find((t) => t.testId === 't2')?.project).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('synthesizes workers: 2 in trusted.playwright.config.mjs when runSupervisedPlaywright receives workers: 2', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gf-workers-stub-'));
    try {
      const stateDir = join(root, 'state');
      const stubScript = join(root, 'stub-runner.mjs');
      writeFileSync(stubScript, 'process.exit(0);\n', 'utf8');
      await executeSupervisedPlaywright(
        {
          logicalKeys: [],
        },
        {
          stateDir,
          runId: 'run-stub',
          vars: {},
        },
        {
          cwd: root,
          workers: 2,
          command: [process.execPath, stubScript],
          reporterEntry: '/abs/reporter.js',
        },
      );
      const cfg = readFileSync(join(stateDir, 'trusted.playwright.config.mjs'), 'utf8');
      expect(cfg).toContain('  workers: 2,');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
