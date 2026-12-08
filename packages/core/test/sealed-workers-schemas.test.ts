import { describe, expect, it } from 'vitest';
import {
  ExecutionResultSchema,
  RuntimeConfigSchema,
  executionResultDigestOf,
  type ExecutionResult,
} from '../src/index.js';

function makeBaseExecutionResult(): ExecutionResult {
  return {
    schemaVersion: 1,
    runId: '00000000-0000-4000-8000-000000000001',
    invocationId: '00000000-0000-4000-8000-000000000002',
    inputDigest: 'b'.repeat(64),
    trustedPolicyDigest: 'd'.repeat(64),
    selection: {
      runner: 'playwright',
      mode: 'full-relevant-suite',
      logicalKeys: ['playwright::a.spec.ts::t1'],
    },
    selectionDigest: 'c'.repeat(64),
    catalogDigest: 'a'.repeat(64),
    planned: [],
    outcomes: [],
    runnerExit: 0,
    complete: true,
    causes: [],
    fixtureOutcome: 'passed',
    shardCompleteness: {
      complete: true,
      detail: 'ok',
    },
    maxAttemptObserved: 1,
    engines: { node: 'v22.0.0' },
    browsers: {},
    environmentIdentity: 'e'.repeat(64),
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
  };
}

describe('sealed multi-worker schemas (P1)', () => {
  it('validates RuntimeConfig.workers in 1..32 and omits by default', () => {
    const omitted = RuntimeConfigSchema.parse({ schemaVersion: 1 });
    expect(omitted.workers).toBeUndefined();
    expect(RuntimeConfigSchema.parse({ schemaVersion: 1, workers: 1 }).workers).toBe(1);
    expect(RuntimeConfigSchema.parse({ schemaVersion: 1, workers: 32 }).workers).toBe(32);

    expect(() => RuntimeConfigSchema.parse({ schemaVersion: 1, workers: 0 })).toThrow();
    expect(() => RuntimeConfigSchema.parse({ schemaVersion: 1, workers: 33 })).toThrow();
    expect(() => RuntimeConfigSchema.parse({ schemaVersion: 1, workers: 1.5 })).toThrow();
  });

  it('validates ExecutionResult.workers + scheduleDigest and binds them in executionResultDigestOf', () => {
    const base = makeBaseExecutionResult();
    const parsedBase = ExecutionResultSchema.parse(base);
    expect(parsedBase.workers).toBeUndefined();
    expect(parsedBase.scheduleDigest).toBeUndefined();

    const baseDigest = executionResultDigestOf(parsedBase);
    const withWorkers = ExecutionResultSchema.parse({ ...base, workers: 4 });
    const withSchedule = ExecutionResultSchema.parse({
      ...base,
      workers: 4,
      scheduleDigest: 'f'.repeat(64),
    });

    expect(executionResultDigestOf(withWorkers)).not.toBe(baseDigest);
    expect(executionResultDigestOf(withSchedule)).not.toBe(executionResultDigestOf(withWorkers));

    expect(() => ExecutionResultSchema.parse({ ...base, workers: 0 })).toThrow();
    expect(() => ExecutionResultSchema.parse({ ...base, workers: 33 })).toThrow();
    expect(() => ExecutionResultSchema.parse({ ...base, scheduleDigest: 'not-hex' })).toThrow();
  });
});
