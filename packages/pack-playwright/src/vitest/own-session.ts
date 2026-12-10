/**
 * The per-test session setup module the pack's Vitest reporter adds to
 * every supervised project's `setupFiles` (its `onInit`): before EACH
 * test body it STARTS that test's own witness resolve, so a test that
 * never calls `gateforgeSupertest` still owns its session from the
 * start — a sibling's leftover timer or thread can no longer claim it
 * unnoticed: the second claim meets this resolve, the witness refuses
 * it 409 and seals the session `credential-contested` (plan
 * 20261208_1215 P2, option (b); Vitest's CLI has no setup-file flag,
 * so the reporter — present on every supervised run — is the channel).
 *
 * The resolve is STARTED in `beforeEach` and JOINED in `afterEach`:
 * - started, not awaited, so the consumer's body runs at its own time:
 *   a hook await would delay a bypassing test's first write past a
 *   sibling session's before-snapshot (the witness's ambiguity rule
 *   refuses the sibling's record, fail closed), and would run the
 *   snapshot-length wait under vitest's 10 s `hookTimeout` instead of
 *   the test's own timeout;
 * - joined in `afterEach`, which vitest always runs INSIDE the
 *   worker's lifetime: the resolve therefore always fires its request
 *   for an open session (a sibling's earlier claim is refused and the
 *   session seals `credential-contested`, and the refusal fails THIS
 *   test), and a resolve that never finds its session fails the test
 *   too — never a silent unwitnessed pass. The join shares the
 *   in-flight promise (`resolveCurrentSession` dedups per test), so
 *   the whole test makes exactly ONE resolve;
 * - the `afterEach` timeout is unbounded: the resolve legitimately
 *   waits out the session's before-snapshot — the snapshot's length is
 *   the consumer adapters' decision (plan 20261208_0505 P3g), never a
 *   number Gateforge guesses (vitest skips the timeout for
 *   `Number.POSITIVE_INFINITY`).
 *
 * Both hooks import `./index.js`, the SAME module instance the test
 * file's `@gate-forge/pack-playwright/vitest` import resolves to (one
 * worker, one module graph). Setup files register before the test
 * file loads, so the resolve starts before the consumer's own hooks
 * and test bodies.
 *
 * Without a witness URL the hooks do nothing: the adapter clears the
 * variable for unwired children, exactly as the Playwright fixture's
 * `browserPages` skips itself — a plain `vitest run` behaves exactly as
 * without this file.
 */
import { afterEach, beforeEach } from 'vitest';
import { resolveCurrentSession } from './index.js';

beforeEach(() => {
  // Mirrors ENV_WITNESS_URL in ./index.ts (kept a literal: this module
  // needs only the resolve from index, not its env plumbing).
  if ((process.env['GATEFORGE_WITNESS_URL'] ?? '') === '') return;
  void resolveCurrentSession();
});

afterEach(async () => {
  if ((process.env['GATEFORGE_WITNESS_URL'] ?? '') === '') return;
  await resolveCurrentSession();
}, Number.POSITIVE_INFINITY);
