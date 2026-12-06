import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseJudgeReply, runJudge, type JudgeResult } from '../../src/agents/judge-agent.js';
import { parseSynthesisReply, runSynthesis } from '../../src/agents/synthesizer.js';
import { getModelClient, registerModelClient } from '../../src/clients/index.js';
import type { CreateMessageParams, ModelClient, ModelResponse } from '../../src/clients/types.js';
import { JUDGES } from '../../src/config/judges.js';
import { evaluateWithJudges } from '../../src/phases/judge-runner.js';
import { evaluateTournament, RunFailedError } from '../../src/pipeline.js';
import { modelSlug, scenarioSlug, type Turn } from '../../src/plugins/base.js';
import { createCustomPlugin } from '../../src/plugins/custom.js';
import { registerPlugin } from '../../src/plugins/index.js';
import { JudgeScoreSchema } from '../../src/schemas/judge-score.js';
import { onLog } from '../../src/utils/logger.js';

// Real replies from run-2026-10-05-130800, which scored only 1 of 3 candidates.
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'scoring-failures');
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

const CANDIDATES = {
  deepseek: 'deepseek/deepseek-v3.2',
  gemini: 'google/gemini-2.5-flash-lite',
  llama: 'meta-llama/llama-4-scout',
} as const;
type Candidate = keyof typeof CANDIDATES;
const CREATIVE_MODEL = 'qwen/qwen3.5-flash-02-23';
const HOLISTIC_MODEL = 'google/gemini-2.5-flash-lite';

const BENCH = createCustomPlugin({
  name: 'scoring-failure-replay',
  description: 'Replays the judge and synthesis replies of run-2026-10-05-130800',
  scenarios: [{
    id: 'billing-dispute',
    name: 'Duplicate Subscription Charge',
    description: 'A customer was charged twice and needs the duplicate reversed.',
    prompt: 'I was charged twice for my subscription. Can you fix this?',
    rounds: 1,
    criteria: ['empathy', 'resolution_quality', 'policy_clarity']
      .map(name => ({ name, description: `How well the agent handles ${name}` })),
  }],
});
registerPlugin(BENCH);
const SCENARIO = BENCH.scenarios[0];
const TURNS: Turn[] = [{ turn: 1, role: 'candidate', content: 'Answer from the agent' }];

/** The two corrupted replies, as a model would return them after reading the parse error. */
const correctedRules = fixture('gemini.rules.failed.txt').replace('"score":قم 8', '"score": 8');
const correctedSynthesis = fixture('llama.synthesis.failed.txt')
  .replace(/"score":课堂[\s\S]*?(?=\n\s*"confidence")/, '"score": 8,');
const CONTEXT_LIMIT = '400 This endpoint\'s maximum context length is 65536 tokens';

const originalClient = getModelClient('openrouter');
const savedEnv = { ...process.env };
let outputRoot: string;

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected network request'); }));
  outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scoring-failures-'));
  process.env.OPENROUTER_API_KEY = 'test-key';
});

afterEach(() => {
  vi.unstubAllGlobals();
  registerModelClient('openrouter', originalClient);
  process.env = { ...savedEnv };
  fs.rmSync(outputRoot, { recursive: true, force: true });
});

function reply(text: string): ModelResponse {
  return { text, content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, model: 'replay' };
}

function scoresOf(text: string): Record<string, number> | null {
  const parsed = parseJudgeReply(text);
  return parsed.ok ? Object.fromEntries(Object.entries(parsed.value.scores).map(([name, score]) => [name, score.score])) : null;
}

function judgeResult(name: string, file: string): JudgeResult {
  const parsed = JudgeScoreSchema.parse(JSON.parse(fixture(file)));
  return {
    judgeName: name, judgeRole: name, judgeModel: 'replay', judgeFamily: 'replay', raw: fixture(file),
    parsed, parseSuccess: true, metrics: { inputTokens: 0, outputTokens: 0, timeMs: 0 },
  };
}

/**
 * Replays the recorded replies for the default panel: Rules = DeepSeek V3.2, Creative = Qwen 3.5 Flash,
 * Holistic = Gemini 2.5 Flash Lite, synthesizer = DeepSeek V3.2. `fixOnReask` decides whether the two
 * corrupted replies come back corrected when the model is shown its parse error.
 */
function replayClient(fixOnReask: boolean, log: CreateMessageParams[]): ModelClient {
  let judging: Candidate = 'deepseek';
  return {
    createMessage: vi.fn(async (params: CreateMessageParams) => {
      log.push(params);
      const system = params.system ?? '';
      const reask = params.messages.length > 1;
      if (system.startsWith('Synthesize')) {
        if (judging !== 'llama') return reply(fixture('deepseek.synthesis.json'));
        return reply(reask && fixOnReask ? correctedSynthesis : fixture('llama.synthesis.failed.txt'));
      }
      if (system.includes('Score each listed criterion')) {
        const prompt = String(params.messages[0].content);
        judging = (Object.keys(CANDIDATES) as Candidate[]).find(key => prompt.includes(`Answer from ${CANDIDATES[key]}`))!;
        if (params.model === CREATIVE_MODEL) return reply(fixture(`${judging}.creative.failed.txt`));
        if (params.model === HOLISTIC_MODEL) return reply(fixture(`${judging}.holistic.json`));
        if (judging === 'gemini') return reply(reask && fixOnReask ? correctedRules : fixture('gemini.rules.failed.txt'));
        return reply(fixture(`${judging}.rules.json`));
      }
      return reply(`Answer from ${params.model}`);
    }),
  };
}

describe('reading the replies of run-2026-10-05-130800', () => {
  it.each([
    ['deepseek', { empathy: 7, resolution_quality: 6, policy_clarity: 8 }],
    ['gemini', { empathy: 7, resolution_quality: 5, policy_clarity: 6 }],
    ['llama', { empathy: 5, resolution_quality: 4, policy_clarity: 5 }],
  ])('reads the Creative Judge score that follows its "Thinking Process" preamble (%s)', (candidate, expected) => {
    expect(scoresOf(fixture(`${candidate}.creative.failed.txt`))).toEqual(expected);
  });

  it('rejects a stray token inside a number instead of guessing the score', () => {
    const parsed = parseJudgeReply(fixture('gemini.rules.failed.txt'));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toMatch(/JSON/);
  });

  it('rejects a synthesis with reasoning text where a score belongs', () => {
    expect(parseSynthesisReply(fixture('llama.synthesis.failed.txt')).ok).toBe(false);
    expect(parseSynthesisReply(correctedSynthesis).ok).toBe(true);
  });

  it('still reads plain, fenced and prefaced JSON', () => {
    const plain = fixture('deepseek.rules.json');
    const expected = scoresOf(plain);
    expect(expected).not.toBeNull();
    expect(scoresOf(`\`\`\`json\n${plain}\n\`\`\``)).toEqual(expected);
    expect(scoresOf(`Here is my evaluation:\n${plain}\nLet me know if you need more.`)).toEqual(expected);
  });

  it('prefers the final answer over a complete draft in the preamble', () => {
    const draft = JSON.parse(fixture('deepseek.rules.json'));
    draft.scores.empathy.score = 2;
    const text = `Thinking: a first draft {"note": "x"}\n${JSON.stringify(draft)}\nNo, revise.\n${fixture('deepseek.rules.json')}`;
    expect(scoresOf(text)?.empathy).toBe(scoresOf(fixture('deepseek.rules.json'))?.empathy);
    expect(scoresOf(text)?.empathy).not.toBe(2);
  });

  it('keeps the enclosing answer when a valid score object is nested inside it', () => {
    const answer = JSON.parse(fixture('deepseek.rules.json'));
    const draft = structuredClone(answer);
    draft.scores.empathy.score = 2;
    const text = JSON.stringify({ ...answer, previous_draft: draft });

    expect(scoresOf(text)?.empathy).toBe(answer.scores.empathy.score);
  });

  it('falls back to a complete earlier draft when the final object is corrupted', () => {
    const draft = fixture('deepseek.rules.json');
    const text = `Draft:\n${draft}\nFinal answer:\n${fixture('gemini.rules.failed.txt')}`;

    expect(scoresOf(text)).toEqual(scoresOf(draft));
  });

  it('keeps the enclosing answer when a text field full of braces sits before a nested draft', () => {
    const answer = JSON.parse(fixture('deepseek.rules.json'));
    const draft = structuredClone(answer);
    draft.scores.empathy.score = 2;
    const text = JSON.stringify({ ...answer, overall_impression: '{'.repeat(5000), previous_draft: draft });

    expect(scoresOf(text)?.empathy).toBe(answer.scores.empathy.score);
  });

  it('rejects a reply too tangled to scan fully rather than trust a nested draft', () => {
    const answer = JSON.parse(fixture('deepseek.rules.json'));
    const draft = structuredClone(answer);
    draft.scores.empathy.score = 2;
    // Each `{` inside this text starts a scan that reads to the end of the string: quadratic work.
    const text = JSON.stringify({ ...answer, overall_impression: '{"'.repeat(3000), previous_draft: draft });

    expect(parseJudgeReply(text)).toEqual({ ok: false, error: expect.stringMatching(/too many braces/) });
  });

  it('still finds the answer after thousands of unclosed braces', () => {
    const text = `${'Considering {option '.repeat(5000)}\n${fixture('deepseek.rules.json')}`;

    expect(scoresOf(text)).toEqual(scoresOf(fixture('deepseek.rules.json')));
  });

  it('explains a reply that has no JSON object at all', () => {
    const parsed = parseJudgeReply('I cannot evaluate this transcript.');
    expect(parsed).toEqual({ ok: false, error: expect.stringMatching(/no JSON object/i) });
  });

  it('explains a JSON reply in the wrong shape', () => {
    const parsed = parseJudgeReply('{"scores": {"empathy": {"score": 7}}}');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toMatch(/justification|rule_errors/);
  });
});

describe('re-asking with the parse error', () => {
  it('shows a judge its unreadable reply and the error, then accepts the corrected JSON', async () => {
    const corrupted = fixture('gemini.rules.failed.txt');
    const createMessage = vi.fn()
      .mockResolvedValueOnce(reply(corrupted))
      .mockResolvedValueOnce(reply(correctedRules));
    registerModelClient('openrouter', { createMessage });

    const result = await runJudge(JUDGES[0], BENCH, SCENARIO, TURNS);

    expect(result.parseSuccess).toBe(true);
    expect(result.parsed?.scores.empathy.score).toBe(8);
    expect(createMessage).toHaveBeenCalledTimes(2);
    const [first, retry] = createMessage.mock.calls.map(([params]) => params as CreateMessageParams);
    expect(retry.system).toBe(first.system);
    expect(retry.messages).toHaveLength(3);
    expect(retry.messages[0]).toEqual(first.messages[0]);
    expect(retry.messages[1]).toEqual({ role: 'assistant', content: corrupted });
    expect(retry.messages[2].role).toBe('user');
    const parseError = parseJudgeReply(corrupted);
    expect(parseError.ok).toBe(false);
    if (!parseError.ok) expect(String(retry.messages[2].content)).toContain(parseError.error);
  });

  it('shows the synthesizer its unreadable reply and the error, then accepts the corrected JSON', async () => {
    const corrupted = fixture('llama.synthesis.failed.txt');
    const createMessage = vi.fn()
      .mockResolvedValueOnce(reply(corrupted))
      .mockResolvedValueOnce(reply(correctedSynthesis));
    registerModelClient('openrouter', { createMessage });

    const result = await runSynthesis(SCENARIO, [
      judgeResult('Rules Judge', 'llama.rules.json'),
      judgeResult('Holistic Judge', 'llama.holistic.json'),
    ], 'deepseek/deepseek-v3.2');

    expect(result.parseSuccess).toBe(true);
    expect(result.synthesis?.final_scores.resolution_quality.score).toBe(8);
    const retry = createMessage.mock.calls[1][0] as CreateMessageParams;
    expect(retry.messages).toHaveLength(3);
    expect(retry.messages[1]).toEqual({ role: 'assistant', content: corrupted });
  });

  it('shows only the tail of a very long unreadable reply, so the re-ask fits the context window', async () => {
    const corrupted = `${'Thinking Process: weigh the evidence. '.repeat(2000)}\n${fixture('gemini.rules.failed.txt')}`;
    const createMessage = vi.fn()
      .mockResolvedValueOnce(reply(corrupted))
      .mockResolvedValueOnce(reply(correctedRules));
    registerModelClient('openrouter', { createMessage });

    const result = await runJudge(JUDGES[0], BENCH, SCENARIO, TURNS);

    expect(result.parseSuccess).toBe(true);
    const shown = String((createMessage.mock.calls[1][0] as CreateMessageParams).messages[1].content);
    expect(corrupted.length).toBeGreaterThan(70_000);
    expect(shown.length).toBeLessThan(17_000);
    expect(shown.startsWith('[Earlier part of this reply omitted]')).toBe(true);
    expect(shown.endsWith(fixture('gemini.rules.failed.txt'))).toBe(true);
  });

  it('spends the last try on the plain prompt when the re-ask is too long for the context window', async () => {
    const createMessage = vi.fn()
      .mockResolvedValueOnce(reply(fixture('gemini.rules.failed.txt')))
      .mockRejectedValueOnce(new Error(CONTEXT_LIMIT))
      .mockResolvedValueOnce(reply(fixture('deepseek.rules.json')));
    registerModelClient('openrouter', { createMessage });

    const result = await runJudge(JUDGES[0], BENCH, SCENARIO, TURNS);

    expect(result.parseSuccess).toBe(true);
    expect(createMessage).toHaveBeenCalledTimes(3);
    const [first, , last] = createMessage.mock.calls.map(([params]) => params as CreateMessageParams);
    expect(last.messages).toEqual(first.messages);
  });

  it('keeps the unreadable reply, and why asking again failed, when every later request fails', async () => {
    const corrupted = fixture('gemini.rules.failed.txt');
    const createMessage = vi.fn()
      .mockResolvedValueOnce(reply(corrupted))
      .mockRejectedValue(new Error(CONTEXT_LIMIT));
    registerModelClient('openrouter', { createMessage });

    const result = await runJudge(JUDGES[0], BENCH, SCENARIO, TURNS);

    expect(result.parseSuccess).toBe(false);
    expect(result.raw).toBe(corrupted);
    expect(result.parseError).toMatch(/^Invalid JSON/);
    expect(result.requestError).toBe(CONTEXT_LIMIT);
    expect(createMessage).toHaveBeenCalledTimes(3);
  });

  it('keeps the provider key out of the log and the result when a re-ask fails', async () => {
    const secret = 'sk-or-v1-reask-secret-0123456789';
    process.env.OPENROUTER_API_KEY = secret;
    const lines: string[] = [];
    const stopListening = onLog(line => lines.push(line));
    const createMessage = vi.fn()
      .mockResolvedValueOnce(reply(fixture('gemini.rules.failed.txt')))
      .mockRejectedValue(new Error(`401 Invalid key ${secret}`));
    registerModelClient('openrouter', { createMessage });

    const result = await runJudge(JUDGES[0], BENCH, SCENARIO, TURNS).finally(stopListening);

    expect(lines.some(line => line.includes('re-ask failed: 401 Invalid key [redacted]'))).toBe(true);
    expect(result.requestError).toBe('401 Invalid key [redacted]');
    expect(`${lines.join('\n')}${JSON.stringify(result)}`).not.toContain(secret);
  });

  it('still surfaces a failure of the first request', async () => {
    registerModelClient('openrouter', { createMessage: vi.fn().mockRejectedValue(new Error('503 Service Unavailable')) });

    await expect(runJudge(JUDGES[0], BENCH, SCENARIO, TURNS)).rejects.toThrow('503 Service Unavailable');
  });

  it('re-asks from the latest unreadable reply rather than stacking every attempt', async () => {
    const createMessage = vi.fn()
      .mockResolvedValueOnce(reply('first bad reply'))
      .mockResolvedValueOnce(reply('second bad reply'))
      .mockResolvedValueOnce(reply(fixture('deepseek.rules.json')));
    registerModelClient('openrouter', { createMessage });

    const result = await runJudge(JUDGES[0], BENCH, SCENARIO, TURNS);

    expect(result.parseSuccess).toBe(true);
    const third = createMessage.mock.calls[2][0] as CreateMessageParams;
    expect(third.messages).toHaveLength(3);
    expect(third.messages[1]).toEqual({ role: 'assistant', content: 'second bad reply' });
  });
});

describe('replaying run-2026-10-05-130800 through the pipeline', () => {
  const models = Object.values(CANDIDATES);

  it('scores every candidate once the corrupted replies are corrected on re-ask', async () => {
    const log: CreateMessageParams[] = [];
    registerModelClient('openrouter', replayClient(true, log));

    const run = await evaluateTournament({ models, plugin: BENCH.name, judges: 3, outputRoot });

    expect(run.failures).toEqual([]);
    expect(run.judgeFailures).toEqual([]);
    expect(run.leaderboard.map(entry => entry.modelId).sort()).toEqual([...models].sort());
    // The Creative Judge's preamble no longer burns retries: one call per candidate.
    expect(log.filter(call => call.model === CREATIVE_MODEL)).toHaveLength(3);
    expect(fs.existsSync(path.join(run.runDir, 'failures.json'))).toBe(false);
  });

  it('still scores Gemini without its Rules Judge, and says plainly why Llama was not scored', async () => {
    const log: CreateMessageParams[] = [];
    registerModelClient('openrouter', replayClient(false, log));

    const run = await evaluateTournament({ models, plugin: BENCH.name, judges: 3, outputRoot });

    expect(run.leaderboard.map(entry => entry.modelId).sort()).toEqual([CANDIDATES.deepseek, CANDIDATES.gemini]);
    expect(run.judgeFailures).toEqual([{
      model: CANDIDATES.gemini, scenario: SCENARIO.id, error: expect.stringMatching(/^judge Rules Judge: /),
    }]);
    expect(run.failures).toHaveLength(1);
    const [failure] = run.failures!;
    expect(failure.model).toBe(CANDIDATES.llama);
    expect(failure.error).toMatch(/^Synthesis failed: /);
    expect(failure.error).toMatch(/synthesis\.failed\.txt/);
    // The message explains; the raw reply goes to its own file instead of into failures.json.
    expect(failure.error).not.toContain('课堂');
    expect(failure.error.length).toBeLessThan(300);
    const judgeDir = path.join(run.runDir, 'judges', modelSlug(CANDIDATES.llama), scenarioSlug(SCENARIO));
    expect(fs.readFileSync(path.join(judgeDir, 'synthesis.failed.txt'), 'utf8')).toContain('课堂');
    const written = JSON.parse(fs.readFileSync(path.join(run.runDir, 'failures.json'), 'utf8'));
    expect(written).toEqual([failure, ...run.judgeFailures!]);
  });

  it('reports every failed pair, without the provider key, when no candidate is scored', async () => {
    const secret = 'sk-or-v1-replay-secret-0123456789';
    process.env.OPENROUTER_API_KEY = secret;
    registerModelClient('openrouter', {
      createMessage: vi.fn(async (params: CreateMessageParams) => {
        throw new Error(`401 Invalid key ${secret} for ${params.model}`);
      }),
    });

    const failure = await evaluateTournament({ models, plugin: BENCH.name, judges: 3, outputRoot })
      .then(() => null, (error: unknown) => error);

    expect(failure).toBeInstanceOf(RunFailedError);
    const { failures, message } = failure as RunFailedError;
    expect(failures.map(item => item.model)).toEqual(models);
    expect(failures.every(item => item.error.includes('[redacted]'))).toBe(true);
    const [runDir] = fs.readdirSync(outputRoot);
    const written = fs.readFileSync(path.join(outputRoot, runDir, 'failures.json'), 'utf8');
    expect(`${message}${JSON.stringify(failures)}${written}`).not.toContain(secret);
  });

  it('says how many synthesis replies came back, and why asking again failed', async () => {
    let synthesisCalls = 0;
    registerModelClient('openrouter', {
      createMessage: vi.fn(async (params: CreateMessageParams) => {
        if (!(params.system ?? '').startsWith('Synthesize')) return reply(fixture('llama.rules.json'));
        if (synthesisCalls++ === 0) return reply(fixture('llama.synthesis.failed.txt'));
        throw new Error(CONTEXT_LIMIT);
      }),
    });

    const failure = await evaluateWithJudges(BENCH, SCENARIO, TURNS, CANDIDATES.llama, outputRoot, JUDGES.slice(0, 3))
      .then(() => null, (error: Error) => error.message);

    expect(failure).toContain(`did not return readable JSON in 1 try; asking it again failed: ${CONTEXT_LIMIT}; its last reply is saved`);
    expect(synthesisCalls).toBe(3);
    const judgeDir = path.join(outputRoot, 'judges', modelSlug(CANDIDATES.llama), scenarioSlug(SCENARIO));
    expect(fs.readFileSync(path.join(judgeDir, 'synthesis.failed.txt'), 'utf8')).toBe(fixture('llama.synthesis.failed.txt'));
  });

  it('names the failed judges when too few are left to synthesize', async () => {
    const createMessage = vi.fn(async (params: CreateMessageParams) => reply(
      params.model === HOLISTIC_MODEL ? fixture('gemini.holistic.json') : 'not JSON at all'));
    registerModelClient('openrouter', { createMessage });

    const failure = await evaluateWithJudges(BENCH, SCENARIO, TURNS, CANDIDATES.gemini, outputRoot, JUDGES.slice(0, 3))
      .then(() => null, (error: Error) => error.message);

    expect(failure).toMatch(/^Only 1 of 3 judges returned a usable score/);
    expect(failure).toContain('Rules Judge returned invalid score JSON');
    expect(failure).toContain('Creative Judge returned invalid score JSON');
    expect(createMessage.mock.calls.some(([params]) => (params.system ?? '').startsWith('Synthesize'))).toBe(false);
  });
});
