import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendSpoolEvent, spoolPathFor } from '../src/supervisor/spool.js';
import { startSupervisorSpoolDrain } from '../src/supervisor/drain.js';

const harness = vi.hoisted(() => ({
  calls: [] as string[],
  gateW0: null as { promise: Promise<void>; open: () => void } | null,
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
    async verifyServerPersistence(): Promise<unknown> {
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
});
