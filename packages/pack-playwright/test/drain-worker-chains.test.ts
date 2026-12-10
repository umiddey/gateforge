import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendSpoolEvent, spoolPathFor, persistenceIntentsPathFor, appendPersistenceIntent } from '../src/supervisor/spool.js';
import { startSupervisorSpoolDrain, type SpoolDrainHandle } from '../src/supervisor/drain.js';

const harness = vi.hoisted(() => ({
  calls: [] as string[],
  gateW0: null as { promise: Promise<void>; open: () => void } | null,
  gateIntent: null as { promise: Promise<void>; open: () => void } | null,
}));

vi.mock('../src/supervisor/client.js', () => {
  class SupervisorClient {
    async registerObserveDeclarations(): Promise<unknown> {
      return {};
    }
    async registerServerE2eDeclarations(): Promise<unknown> {
      return {};
    }
    async openSession(request: { testId: string }): Promise<{ sessionId: string }> {
      harness.calls.push(`open-start:${request.testId}`);
      if (request.testId === 't-w0' && harness.gateW0 !== null) {
        await harness.gateW0.promise;
      }
      harness.calls.push(`open-done:${request.testId}`);
      return { sessionId: `sess-${request.testId}` };
    }
    async releaseSession(): Promise<unknown> {
      return {};
    }
    async finalizeObserve(): Promise<{ finalized: never[]; notes: string[] }> {
      return { finalized: [], notes: [] };
    }
    async closeSession(request: { sessionId: string }): Promise<unknown> {
      harness.calls.push(`close:${request.sessionId}`);
      return {};
    }
    async verifyServerPersistence(request: { claimId: string; sequence: number }): Promise<unknown> {
      harness.calls.push(`verify-start:${request.claimId}:${request.sequence}`);
      if (harness.gateIntent !== null) {
        await harness.gateIntent.promise;
        harness.gateIntent = null;
      }
      harness.calls.push(`verify-done:${request.claimId}:${request.sequence}`);
      return {};
    }
    timingSnapshot(): never[] {
      return [];
    }
  }
  class WitnessRequestError extends Error {
    readonly status: number;
    readonly detail: string | null;
    constructor(status: number, message: string, detail: string | null = null) {
      super(message);
      this.status = status;
      this.detail = detail;
    }
  }
  return { SupervisorClient, WitnessRequestError };
});

describe('drain per-worker chains (P1)', () => {
  it('opens worker 1 session concurrently while worker 0 openSession is blocked', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'gf-drain-workers-'));
    try {
      let openGate!: () => void;
      const promise = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      harness.calls = [];
      harness.gateW0 = { promise, open: openGate };

      const spoolFile = spoolPathFor(stateDir, 'run-w');
      appendSpoolEvent(spoolFile, {
        kind: 'testBegin',
        testId: 't-w0',
        workerIndex: 0,
        file: 'a.spec.ts',
        titlePath: ['a'],
        project: 'e2e',
      });
      appendSpoolEvent(spoolFile, {
        kind: 'testBegin',
        testId: 't-w1',
        workerIndex: 1,
        file: 'b.spec.ts',
        titlePath: ['b'],
        project: 'e2e',
      });

      const handle = startSupervisorSpoolDrain({
        witnessUrl: 'http://127.0.0.1:1',
        runToken: 'tok',
        verifierKey: 'key',
        stateDir,
        runId: 'run-w',
        pollMs: 10,
      });

      const deadline = Date.now() + 2000;
      while (!harness.calls.includes('open-done:t-w1') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(harness.calls).toContain('open-start:t-w0');
      expect(harness.calls).toContain('open-done:t-w1');
      expect(harness.calls).not.toContain('open-done:t-w0');

      openGate();
      await handle.stop();
      expect(harness.calls).toContain('open-done:t-w0');
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("opens a new worker's first session while an earlier persistence intent is still in flight", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'gf-drain-intent-'));
    let handle: SpoolDrainHandle | undefined;
    let openGate!: () => void;
    try {
      const promise = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      harness.calls = [];
      harness.gateIntent = { promise, open: openGate };

      const spoolFile = spoolPathFor(stateDir, 'run-i');
      const intentsFile = persistenceIntentsPathFor(stateDir, 'run-i');
      appendSpoolEvent(spoolFile, {
        kind: 'testBegin',
        testId: 't-w0',
        workerIndex: 0,
        file: 'a.spec.ts',
        titlePath: ['a'],
        project: 'e2e',
      });
      appendPersistenceIntent(intentsFile, {
        entity: 'tenant.lead_push_outbox',
        operation: 'create',
        phase: 'pre',
        intent: 'expect-present',
        key: 'k1',
        claimId: 'c1',
        testId: 't-i',
        sequence: 1,
      });

      handle = startSupervisorSpoolDrain({
        witnessUrl: 'http://127.0.0.1:1',
        runToken: 'tok',
        verifierKey: 'key',
        stateDir,
        runId: 'run-i',
        pollMs: 10,
      });
      await vi.waitFor(() => expect(harness.calls).toContain('verify-start:c1:1'), { timeout: 2000 });

      // A brand-new worker (Playwright assigns a fresh workerIndex after
      // a failed test, for example) must not wait behind the intent.
      appendSpoolEvent(spoolFile, {
        kind: 'testBegin',
        testId: 't-w7',
        workerIndex: 7,
        file: 'b.spec.ts',
        titlePath: ['b'],
        project: 'e2e',
      });
      await vi.waitFor(() => expect(harness.calls).toContain('open-done:t-w7'), { timeout: 2000 });

      // Same claim, second intent: still forwarded once, after the
      // first, in file order.
      appendPersistenceIntent(intentsFile, {
        entity: 'tenant.lead_push_outbox',
        operation: 'create',
        phase: 'pre',
        intent: 'expect-present',
        key: 'k1',
        claimId: 'c1',
        testId: 't-i',
        sequence: 2,
      });
      openGate();
      await handle.stop();
      expect(harness.calls.filter((call) => call === 'verify-start:c1:1')).toHaveLength(1);
      const firstDone = harness.calls.indexOf('verify-done:c1:1');
      const secondStart = harness.calls.indexOf('verify-start:c1:2');
      expect(firstDone).toBeGreaterThanOrEqual(0);
      expect(secondStart).toBeGreaterThan(firstDone);
      expect(harness.calls).toContain('verify-done:c1:2');
    } finally {
      harness.gateIntent = null;
      openGate?.();
      if (handle !== undefined) await handle.stop().catch(() => undefined);
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
