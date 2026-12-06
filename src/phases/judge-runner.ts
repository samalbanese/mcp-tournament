import fs from 'node:fs';
import path from 'node:path';
import { runJudge, type JudgeResult } from '../agents/judge-agent.js';
import { runSynthesis, type SynthesisOptions, type SynthesisResult } from '../agents/synthesizer.js';
import { JUDGES, SYNTHESIZER, type JudgeConfig } from '../config/judges.js';
import { modelSlug, scenarioSlug, type TestCase, type TournamentPlugin, type Turn } from '../plugins/base.js';
import type { Synthesis } from '../schemas/synthesis.js';
import { log } from '../utils/logger.js';

export interface JudgePhaseResult {
  judgeResults: JudgeResult[];
  failedJudges: Array<{ judge: string; error: string }>;
  synthesis: SynthesisResult;
}

/**
 * Saves an unreadable synthesis reply next to the judge scores and returns the one-line reason
 * for failures.json. The raw reply goes to its own file: it can be kilobytes of model text.
 */
export function saveSynthesisFailure(judgeDir: string, model: string, result: SynthesisResult): string {
  if (result.parseError === undefined) return result.raw;
  fs.mkdirSync(judgeDir, { recursive: true });
  fs.writeFileSync(path.join(judgeDir, 'synthesis.failed.txt'), result.raw);
  const tries = `${result.replies} ${result.replies === 1 ? 'try' : 'tries'}`;
  // The cause goes before the file hint: the GUI shortens long reasons from the end.
  return `the synthesizer (${model}) did not return readable JSON in ${tries}${askedAgain(result)}; its last reply is saved as synthesis.failed.txt next to the judge scores`;
}

/** The one-line reason a judge's reply could not be used, for failures.json. */
export function unreadableJudgeReason(judgeName: string, result: JudgeResult): string {
  return `${judgeName} returned invalid score JSON${askedAgain(result)}`;
}

function askedAgain(result: { requestError?: string }): string {
  return result.requestError ? `; asking it again failed: ${result.requestError}` : '';
}

function describeJudgeFailure(failure: { judge: string; error: string }): string {
  return failure.error.startsWith(failure.judge) ? failure.error : `${failure.judge}: ${failure.error}`;
}

function singleJudgeSynthesis(result: JudgeResult): Synthesis {
  if (!result.parsed) throw new Error(`${result.judgeName} returned invalid score JSON`);
  const finalScores = Object.fromEntries(Object.entries(result.parsed.scores).map(
    ([criterion, score]) => [criterion, {
      score: score.score,
      confidence: 'medium' as const,
      outliers: [],
    }],
  ));
  const values = Object.values(finalScores);
  return {
    final_scores: finalScores,
    average_score: values.length
      ? values.reduce((sum, value) => sum + value.score, 0) / values.length : 0,
    rule_errors_confirmed: result.parsed.rule_errors,
    assessment: result.parsed.overall_impression,
    judge_agreement: 'Single-judge quick test',
  };
}

export async function evaluateWithJudges(
  plugin: TournamentPlugin,
  scenario: TestCase,
  turns: Turn[],
  modelId: string,
  outputDir: string,
  judges: JudgeConfig[] = JUDGES,
  useSynthesizer = true,
  synthesizerModel?: string,
  synthesizerOptions: SynthesisOptions = {},
): Promise<JudgePhaseResult> {
  const judgeDir = path.join(outputDir, 'judges', modelSlug(modelId), scenarioSlug(scenario));
  fs.mkdirSync(judgeDir, { recursive: true });
  log(`  [Judge/${scenario.name}] Running ${judges.length} judge(s)`);

  const settled = await Promise.allSettled(judges.map(async judge => {
    const result = await runJudge(judge, plugin, scenario, turns);
    if (!result.parsed) {
      // Keep the unparseable output on disk — without it, a failed judge
      // leaves nothing to diagnose (only the one-line error in failures.json).
      fs.writeFileSync(path.join(judgeDir, `${judge.role}.failed.txt`), result.raw);
      throw new Error(unreadableJudgeReason(judge.name, result));
    }
    fs.writeFileSync(
      path.join(judgeDir, `${judge.role}.json`),
      JSON.stringify(result.parsed, null, 2),
    );
    return result;
  }));

  const judgeResults = settled
    .filter((result): result is PromiseFulfilledResult<JudgeResult> => result.status === 'fulfilled')
    .map(result => result.value);
  const failedJudges = settled.flatMap((result, index) => result.status === 'rejected'
    ? [{ judge: judges[index].name, error: result.reason instanceof Error
      ? result.reason.message : String(result.reason) }]
    : []);
  if (!judgeResults.length) {
    throw new Error(`All judges failed: ${failedJudges.map(failure => `${failure.judge}: ${failure.error}`).join('; ')}`);
  }
  if (useSynthesizer && judgeResults.length < 2) {
    throw new Error(`Only ${judgeResults.length} of ${judges.length} judges returned a usable score, and synthesis needs at least 2. ${failedJudges.map(describeJudgeFailure).join('; ')}.`);
  }

  let synthesis: SynthesisResult;
  if (useSynthesizer) {
    synthesis = await runSynthesis(scenario, judgeResults, synthesizerModel, synthesizerOptions);
    if (!synthesis.synthesis) {
      throw new Error(`Synthesis failed: ${saveSynthesisFailure(judgeDir, synthesizerModel ?? SYNTHESIZER.model, synthesis)}`);
    }
  } else {
    const derived = singleJudgeSynthesis(judgeResults[0]);
    synthesis = {
      synthesis: derived,
      raw: JSON.stringify(derived),
      parseSuccess: true,
      replies: 0,
      metrics: { inputTokens: 0, outputTokens: 0, timeMs: 0 },
    };
  }
  fs.writeFileSync(
    path.join(judgeDir, 'synthesis.json'),
    JSON.stringify(synthesis.synthesis, null, 2),
  );
  fs.rmSync(path.join(judgeDir, 'synthesis.failed.txt'), { force: true });
  return { judgeResults, failedJudges, synthesis };
}
