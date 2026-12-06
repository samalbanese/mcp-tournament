import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { hasGaps, runOutcome, type ScoredEntry } from '../../gui/src/outcome.js';
import type { RunFailure } from '../../gui/src/types.js';

const DEEPSEEK = 'deepseek/deepseek-v3.2';
const GEMINI = 'google/gemini-2.5-flash-lite';
const LLAMA = 'meta-llama/llama-4-scout';
const MODELS = [DEEPSEEK, GEMINI, LLAMA];
const BILLING = 'billing-dispute';
const REFUND = 'refund-request';

const entry = (modelId: string, ...scenarios: string[]): ScoredEntry =>
  ({ modelId, scenarioScores: scenarios.map(scenarioId => ({ scenarioId })) });

describe('run outcome for the GUI', () => {
  it('reads the failures.json of run-2026-10-05-130800 as 2 of 3 models not scored', () => {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'scoring-failures', 'failures.json');
    const failures = JSON.parse(fs.readFileSync(file, 'utf8')) as RunFailure[];

    const outcome = runOutcome(MODELS, [BILLING], [entry(DEEPSEEK, BILLING)], failures);

    expect(hasGaps(outcome)).toBe(true);
    expect(outcome.unscored).toEqual([GEMINI, LLAMA]);
    expect(outcome.partlyScored).toEqual([]);
    expect(outcome.gaps.map(gap => gap.model)).toEqual([GEMINI, LLAMA]);
    expect(outcome.gaps[0].reason).toBe('Synthesis failed: Fewer than two valid judge scores');
    // The old pipeline pasted the synthesizer's whole reply into the error; keep it to a readable line.
    expect(outcome.gaps[1].reason.startsWith('Synthesis failed: ')).toBe(true);
    expect(outcome.gaps[1].reason.length).toBeLessThanOrEqual(160);
    expect(outcome.gaps[1].reason).not.toContain('\n');
    expect(outcome.notes).toEqual([
      { model: DEEPSEEK, scenario: BILLING, reason: 'Creative Judge returned invalid score JSON', judgeMiss: true },
    ]);
  });

  it('shows a current failure reason in full, including why asking again failed', () => {
    // A provider error as the pipeline saves it: one line, capped at 200 characters.
    const providerError = '400 This endpoint\'s maximum context length is 65536 tokens. However, you requested about 70412 tokens '
      + '(54028 of text input, 16384 in the output). Please reduce the length of either one, or use the "middle-out" transform.';
    const requestError = `${providerError.slice(0, 199)}…`;
    const error = `Synthesis failed: the synthesizer (deepseek/deepseek-v3.2) did not return readable JSON in 1 try; asking it again failed: ${requestError}; its last reply is saved as synthesis.failed.txt next to the judge scores`;

    const outcome = runOutcome(MODELS, [BILLING], [entry(DEEPSEEK, BILLING), entry(GEMINI, BILLING)],
      [{ model: LLAMA, scenario: BILLING, error }]);

    expect(outcome.gaps).toEqual([{ model: LLAMA, scenario: BILLING, reason: error }]);
  });

  it('reports nothing to flag for a clean run', () => {
    const outcome = runOutcome(MODELS, [BILLING], MODELS.map(model => entry(model, BILLING)), []);
    expect(hasGaps(outcome)).toBe(false);
    expect(outcome).toEqual({ unscored: [], partlyScored: [], gaps: [], notes: [] });
  });

  it('tells a model missing one scenario apart from a model missing them all', () => {
    const failures: RunFailure[] = [
      { model: GEMINI, scenario: REFUND, error: 'Scenario execution failed' },
      { model: LLAMA, scenario: REFUND, error: 'Scenario execution failed' },
      { model: LLAMA, scenario: BILLING, error: 'Scenario execution failed' },
    ];
    const entries = [entry(DEEPSEEK, BILLING, REFUND), entry(GEMINI, BILLING)];

    const outcome = runOutcome(MODELS, [BILLING, REFUND], entries, failures);

    expect(outcome.unscored).toEqual([LLAMA]);
    expect(outcome.partlyScored).toEqual([GEMINI]);
    expect(outcome.gaps).toHaveLength(3);
  });

  it('finds a missing scenario score from the leaderboard when failures.json says nothing', () => {
    const outcome = runOutcome(MODELS, [BILLING, REFUND],
      [entry(DEEPSEEK, BILLING, REFUND), entry(GEMINI, BILLING, REFUND), entry(LLAMA, BILLING)], []);

    expect(outcome.unscored).toEqual([]);
    expect(outcome.partlyScored).toEqual([LLAMA]);
    expect(outcome.gaps).toEqual([{ model: LLAMA, scenario: REFUND, reason: expect.stringMatching(/did not record why/) }]);
  });

  it('flags a whole model missing from the leaderboard when the server sends no scenario list', () => {
    const outcome = runOutcome(MODELS, [], [entry(DEEPSEEK, BILLING), entry(GEMINI, BILLING)], []);

    expect(outcome.unscored).toEqual([LLAMA]);
    expect(outcome.gaps).toEqual([{ model: LLAMA, scenario: '', reason: expect.stringMatching(/did not record why/) }]);
  });

  it('treats a failed study-repair refresh on a pair that kept its score as a note, not a gap', () => {
    const outcome = runOutcome(MODELS, [BILLING], MODELS.map(model => entry(model, BILLING)), [
      { model: GEMINI, scenario: BILLING, error: 'synthesis: Unavailable synthesis' },
    ]);

    expect(hasGaps(outcome)).toBe(false);
    expect(outcome.notes).toEqual([{ model: GEMINI, scenario: BILLING, reason: 'synthesis: Unavailable synthesis', judgeMiss: false }]);
  });

  it('classifies judge misses by their prefix, even when the judge name has a colon', () => {
    const outcome = runOutcome(MODELS, [BILLING], MODELS.map(model => entry(model, BILLING)), [
      { model: GEMINI, scenario: BILLING, error: 'judge QA: Billing: QA: Billing returned invalid score JSON' },
      { model: LLAMA, scenario: BILLING, error: 'judge QA:Billing: 429 Provider returned error' },
    ]);

    expect(hasGaps(outcome)).toBe(false);
    expect(outcome.notes.map(note => note.reason)).toEqual([
      'QA: Billing returned invalid score JSON',
      'QA:Billing: 429 Provider returned error',
    ]);
  });

  it('gives an unscored pair one line, preferring its own failure over the judges that missed', () => {
    const outcome = runOutcome(MODELS, [BILLING], [entry(DEEPSEEK, BILLING), entry(GEMINI, BILLING)], [
      { model: LLAMA, scenario: BILLING, error: 'judge Rules Judge: Rules Judge returned invalid score JSON' },
      { model: LLAMA, scenario: BILLING, error: 'Synthesis failed: timeout' },
    ]);

    expect(outcome.gaps).toEqual([{ model: LLAMA, scenario: BILLING, reason: 'Synthesis failed: timeout' }]);
    expect(outcome.notes).toEqual([]);
  });
});
