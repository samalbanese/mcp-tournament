import { getModelClient } from '../clients/index.js';
import { outputAllowance } from '../config/reasoning.js';
import type { JudgeConfig } from '../config/judges.js';
import type { TestCase, TournamentPlugin, Turn } from '../plugins/base.js';
import { JudgeScoreSchema, type JudgeScore } from '../schemas/judge-score.js';
import { buildJudgeSystemPrompt, buildJudgeUserPrompt } from '../prompts/judge-prompts.js';
import { parseJsonReply, requestJson, type JsonReply } from './json-reply.js';

export interface JudgeResult {
  judgeName: string;
  judgeRole: string;
  judgeModel: string;
  judgeFamily: string;
  raw: string;
  parsed: JudgeScore | null;
  parseSuccess: boolean;
  /** Why the last reply could not be read; absent on success. */
  parseError?: string;
  /** Why asking again failed after an unreadable reply, if it did. */
  requestError?: string;
  metrics: { inputTokens: number; outputTokens: number; timeMs: number };
}

export function parseJudgeReply(text: string): JsonReply<JudgeScore> {
  return parseJsonReply(text, JudgeScoreSchema);
}

export async function runJudge(
  judge: JudgeConfig,
  plugin: TournamentPlugin,
  scenario: TestCase,
  turns: Turn[],
): Promise<JudgeResult> {
  const system = buildJudgeSystemPrompt(judge);
  const prompt = buildJudgeUserPrompt(plugin, judge.pluginRole ?? judge.role, scenario, turns);
  const startedAt = Date.now();
  const result = await requestJson(`[Judge] ${judge.name} (${judge.model})`, prompt,
    messages => getModelClient(judge.route).createMessage({
      model: judge.model,
      max_tokens: outputAllowance('judge', judge.thinks),
      reasoning: judge.reasoning,
      system,
      messages,
    }),
    parseJudgeReply);
  return {
    judgeName: judge.name,
    judgeRole: judge.role,
    judgeModel: judge.model,
    judgeFamily: judge.family,
    raw: result.raw,
    parsed: result.value,
    parseSuccess: result.value !== null,
    parseError: result.error,
    requestError: result.requestError,
    metrics: { inputTokens: result.inputTokens, outputTokens: result.outputTokens, timeMs: Date.now() - startedAt },
  };
}
