import { getModelClient, type ClientRoute } from '../clients/index.js';
import { outputAllowance, type ReasoningLevel } from '../config/reasoning.js';
import { SYNTHESIZER } from '../config/judges.js';
import type { TestCase } from '../plugins/base.js';
import { buildSynthesisPrompt } from '../prompts/judge-prompts.js';
import { SynthesisSchema, type Synthesis } from '../schemas/synthesis.js';
import type { JudgeResult } from './judge-agent.js';
import { parseJsonReply, requestJson, type JsonReply } from './json-reply.js';

export interface SynthesisResult {
  synthesis: Synthesis | null;
  raw: string;
  parseSuccess: boolean;
  /** Why the last reply could not be read; absent on success and when synthesis never ran. */
  parseError?: string;
  /** How many replies the synthesizer sent; 0 when it was not asked. */
  replies: number;
  /** Why asking again failed after an unreadable reply, if it did. */
  requestError?: string;
  metrics: { inputTokens: number; outputTokens: number; timeMs: number };
}

export interface SynthesisOptions {
  route?: ClientRoute;
  reasoning?: ReasoningLevel;
  thinks?: boolean;
}

/**
 * Models sometimes flatten final_scores to bare numbers despite the prompt
 * skeleton (observed with kimi-k2.5). Coerce that near-miss shape into the
 * schema instead of failing the whole synthesis phase over it.
 */
export function normalizeSynthesisPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  const candidate = payload as Record<string, unknown>;
  const scores = candidate.final_scores;
  if (!scores || typeof scores !== 'object') return payload;
  const normalized = Object.fromEntries(Object.entries(scores as Record<string, unknown>)
    .map(([criterion, value]) => [
      criterion,
      typeof value === 'number'
        ? { score: value, confidence: 'medium', outliers: [] }
        : value,
    ]));
  return { ...candidate, final_scores: normalized };
}

export function parseSynthesisReply(text: string): JsonReply<Synthesis> {
  return parseJsonReply(text, SynthesisSchema, normalizeSynthesisPayload);
}

export async function runSynthesis(
  scenario: TestCase,
  judgeResults: JudgeResult[],
  model = SYNTHESIZER.model,
  { route = SYNTHESIZER.route, reasoning, thinks }: SynthesisOptions = {},
): Promise<SynthesisResult> {
  const parsedJudges = judgeResults.filter(result => result.parsed);
  if (parsedJudges.length < 2) {
    return {
      synthesis: null,
      raw: 'Fewer than two valid judge scores',
      parseSuccess: false,
      replies: 0,
      metrics: { inputTokens: 0, outputTokens: 0, timeMs: 0 },
    };
  }
  const startedAt = Date.now();
  const prompt = buildSynthesisPrompt(scenario, parsedJudges.map(result => ({
    judgeName: result.judgeName,
    judgeModel: result.judgeModel,
    parsed: result.parsed,
  })));

  const result = await requestJson(`[Synthesis] ${model}`, prompt,
    messages => getModelClient(route).createMessage({
      model,
      max_tokens: outputAllowance('synthesis', thinks),
      reasoning,
      system: 'Synthesize independent evaluations into final scores. Return only valid JSON.',
      messages,
    }),
    parseSynthesisReply);
  return {
    synthesis: result.value,
    raw: result.raw,
    parseSuccess: result.value !== null,
    parseError: result.error,
    replies: result.replies,
    requestError: result.requestError,
    metrics: { inputTokens: result.inputTokens, outputTokens: result.outputTokens, timeMs: Date.now() - startedAt },
  };
}
