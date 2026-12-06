import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCatalogCache } from '../../src/catalog.js';
import { RunFailedError, type EvaluateOptions, type TournamentRun } from '../../src/pipeline.js';
import { createRequestHandler } from '../../src/server.js';

const MODELS = ['deepseek/deepseek-v3.2', 'google/gemini-2.5-flash-lite', 'meta-llama/llama-4-scout'];
const API_KEY = 'sk-or-offline-test';
const catalogFetch = vi.fn(async () => new Response(JSON.stringify({ data: MODELS.map(id => ({ id, name: id })) })));
let root: string;

function leaderboardEntry(modelId: string) {
  return { modelId, modelName: modelId, tier: 'budget', overallAverage: 7, scenarioScores: [] };
}

/** Finishes like run-2026-10-05-130800 would have after the fix: one model unscored, one smaller panel. */
const evaluate = vi.fn(async (options: EvaluateOptions): Promise<TournamentRun> => {
  const runDir = path.join(options.outputRoot!, options.runId!);
  const leaderboard = [leaderboardEntry(MODELS[0]), leaderboardEntry(MODELS[1])];
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'leaderboard.json'), JSON.stringify(leaderboard));
  return {
    runId: options.runId!, runDir, leaderboard,
    failures: [{
      model: MODELS[2], scenario: 'billing-dispute',
      error: `Synthesis failed: the synthesizer (deepseek/deepseek-v3.2) did not return readable JSON in 3 tries (key ${API_KEY})`,
    }],
    judgeFailures: [{ model: MODELS[1], scenario: 'billing-dispute', error: 'judge Rules Judge: Rules Judge returned invalid score JSON' }],
  };
});

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-run-failures-'));
  resetCatalogCache();
  evaluate.mockReset();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected network access'); }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
});

async function request(method: string, url: string, body?: unknown) {
  const incoming = Readable.from(body ? [JSON.stringify(body)] : []) as IncomingMessage;
  Object.assign(incoming, { method, url, headers: {} });
  let status = 0;
  let data: any;
  const response = {
    writeHead(code: number) { status = code; },
    end(value: string) { data = JSON.parse(value); },
  } as ServerResponse;
  await createRequestHandler({ rootDir: root, port: 4791, fetch: catalogFetch, evaluate })(incoming, response);
  await new Promise(resolve => setImmediate(resolve));
  return { status, data };
}

describe('local GUI run status', () => {
  it('reports which models were not scored, and why, alongside DONE', async () => {
    const started = await request('POST', '/api/runs', { apiKey: API_KEY, plugin: 'dnd', models: MODELS });
    expect(started.status).toBe(202);

    const progress = await request('GET', `/api/runs/${started.data.runId}`);

    expect(progress.data).toMatchObject({
      status: 'done',
      models: MODELS,
      scenarios: expect.arrayContaining([expect.any(String)]),
      leaderboard: [{ modelId: MODELS[0] }, { modelId: MODELS[1] }],
      failures: [{ model: MODELS[2], scenario: 'billing-dispute', error: expect.stringMatching(/^Synthesis failed: /) }],
      judgeFailures: [{ model: MODELS[1], error: 'judge Rules Judge: Rules Judge returned invalid score JSON' }],
    });
    // Failure text reaches the browser, so it gets the same key scrubbing as the log tail.
    expect(JSON.stringify(progress.data)).not.toContain(API_KEY);
  });

  it('reports a run whose every pair failed as an error, with every reason, not just the first', async () => {
    const failures = MODELS.map(model => ({ model, scenario: 'billing-dispute', error: `401 Invalid key ${API_KEY}` }));
    evaluate.mockImplementationOnce(async () => {
      throw new RunFailedError(`Every candidate/scenario pair failed. First error: ${failures[0].error}`, failures, []);
    });
    const started = await request('POST', '/api/runs', { apiKey: API_KEY, plugin: 'dnd', models: MODELS });

    const progress = await request('GET', `/api/runs/${started.data.runId}`);

    expect(progress.data).toMatchObject({
      status: 'error',
      error: expect.stringContaining('Every candidate/scenario pair failed'),
      failures: MODELS.map(model => ({ model, error: '401 Invalid key [redacted]' })),
    });
    expect(JSON.stringify(progress.data)).not.toContain(API_KEY);
  });

  it('shows no failure list for a run that stopped before any pair ran', async () => {
    evaluate.mockImplementationOnce(async () => { throw new Error('Candidate "x" needs a provider that is not set up.'); });
    const started = await request('POST', '/api/runs', { apiKey: API_KEY, plugin: 'dnd', models: MODELS });

    const progress = await request('GET', `/api/runs/${started.data.runId}`);

    expect(progress.data.status).toBe('error');
    expect(progress.data.failures).toBeUndefined();
  });
});
