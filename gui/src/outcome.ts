import type { RunFailure } from './types';

export interface ScoringGap { model: string; scenario: string; reason: string }
export interface ScoringNote extends ScoringGap {
  /** A judge that missed; otherwise a later step failed and an earlier score was kept. */
  judgeMiss: boolean;
}
export interface RunOutcome {
  /** Candidates with no score on any scenario. */
  unscored: string[];
  /** Candidates with a score on some scenarios but not all. */
  partlyScored: string[];
  /** Model/scenario pairs with no score, with the recorded reason when there is one. */
  gaps: ScoringGap[];
  /** Problems on pairs that still have a score. */
  notes: ScoringNote[];
}
/** The parts of a leaderboard entry that say which pairs were scored. */
export interface ScoredEntry { modelId: string; scenarioScores: Array<{ scenarioId: string }> }

// Fits a current failure line in full: model, reply count, a 200-character provider error and
// the file hint.
const MAX_REASON = 420;
// Older runs pasted the model's whole multi-line reply in; its start is enough to show what broke.
const MAX_PASTED_REPLY = 160;
const JUDGE_PREFIX = 'judge ';

/** Shows a failure as one line; current reasons are already one line, pasted replies are not. */
function readable(reason: string): string {
  const max = reason.includes('\n') ? MAX_PASTED_REPLY : MAX_REASON;
  const flat = reason.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/**
 * "judge Rules Judge: Rules Judge returned ..." reads as "Rules Judge returned ...". Judge
 * names can contain ": " themselves, so try each split rather than the first.
 */
function judgeReason(error: string): string {
  const rest = error.slice(JUDGE_PREFIX.length);
  for (let at = rest.indexOf(': '); at !== -1; at = rest.indexOf(': ', at + 2)) {
    if (rest.slice(at + 2).startsWith(rest.slice(0, at))) return rest.slice(at + 2);
  }
  return rest;
}

const pairKey = (model: string, scenario: string) => JSON.stringify([model, scenario]);

/**
 * Which model/scenario pairs got no score, and why. The leaderboard decides what was scored;
 * failures.json supplies the reasons. It mixes pair failures with judge misses, which carry a
 * "judge <name>: " prefix. `scenarios` may be empty for older servers; then only whole models
 * missing from the leaderboard are detected.
 */
export function runOutcome(models: string[], scenarios: string[], entries: ScoredEntry[], failures: RunFailure[]): RunOutcome {
  const scored = new Set(entries.flatMap(entry => entry.scenarioScores.map(score => pairKey(entry.modelId, score.scenarioId))));
  const scoredModels = new Set(entries.filter(entry => entry.scenarioScores.length).map(entry => entry.modelId));
  const notes: ScoringNote[] = [];
  // One line per unscored pair: its own failure if recorded, else the judges that missed.
  const unscoredPairs = new Map<string, { model: string; scenario: string; pair: string[]; judges: string[] }>();
  for (const { model, scenario, error } of failures) {
    const judgeMiss = error.startsWith(JUDGE_PREFIX);
    const reason = readable(judgeMiss ? judgeReason(error) : error);
    const key = pairKey(model, scenario);
    if (scored.has(key)) {
      notes.push({ model, scenario, reason, judgeMiss });
      continue;
    }
    const pair = unscoredPairs.get(key) ?? { model, scenario, pair: [], judges: [] };
    (judgeMiss ? pair.judges : pair.pair).push(reason);
    unscoredPairs.set(key, pair);
  }
  const gaps: ScoringGap[] = [...unscoredPairs.values()].map(({ model, scenario, pair, judges }) =>
    ({ model, scenario, reason: (pair.length ? pair : judges).join('; ') }));
  const missing = scenarios.length
    ? models.flatMap(model => scenarios.map(scenario => ({ model, scenario })))
      .filter(({ model, scenario }) => !scored.has(pairKey(model, scenario)) && !unscoredPairs.has(pairKey(model, scenario)))
    : models.filter(model => !scoredModels.has(model) && !gaps.some(gap => gap.model === model))
      .map(model => ({ model, scenario: '' }));
  for (const { model, scenario } of missing) {
    gaps.push({ model, scenario, reason: 'No score was saved for this, and the run did not record why.' });
  }
  const gapModels = new Set(gaps.map(gap => gap.model));
  return {
    unscored: models.filter(model => !scoredModels.has(model)),
    partlyScored: models.filter(model => scoredModels.has(model) && gapModels.has(model)),
    gaps,
    notes,
  };
}

/** True when a model is missing a score, as opposed to being scored with a problem noted. */
export function hasGaps(outcome: RunOutcome): boolean {
  return outcome.gaps.length > 0;
}
