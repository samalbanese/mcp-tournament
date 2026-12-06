import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { JudgeScoreSchema } from '../../src/schemas/judge-score.js';
import { RunMetricsSchema, TurnSchema } from '../../src/schemas/result.js';
import { SynthesisSchema } from '../../src/schemas/synthesis.js';

// docs/RESULTS_FORMAT.md is the human description of this contract; these
// checks hold every committed run to it so the doc and the data cannot drift.
const ScoreCellSchema = z.object({
  score: z.number(),
  confidence: z.enum(['high', 'medium', 'contested']),
  outliers: z.array(z.string()),
});
const LeaderboardSchema = z.array(z.object({
  modelId: z.string(),
  modelName: z.string(),
  overallAverage: z.number(),
  scenarioScores: z.array(z.object({
    scenarioId: z.string(),
    scenarioName: z.string(),
    average: z.number(),
    scores: z.record(z.string(), ScoreCellSchema),
  })),
}));
const ManifestSchema = z.object({
  runId: z.string().regex(/^run-/),
  plugin: z.string(),
  candidates: z.array(z.object({ id: z.string(), name: z.string() })).min(1),
  judges: z.array(z.object({ role: z.string(), model: z.string() })).min(1),
  scenarios: z.array(z.object({ id: z.string(), name: z.string() })).min(1),
});

function runRoots(): string[] {
  const roots: string[] = [];
  const guiData = path.resolve('gui', 'public', 'data');
  const index = JSON.parse(fs.readFileSync(path.join(guiData, 'index.json'), 'utf8')) as { runs: string[] };
  roots.push(...index.runs.map(runId => path.join(guiData, runId)));
  const fixtures = path.resolve('tests', 'fixtures', 'mcp-results');
  roots.push(...fs.readdirSync(fixtures).map(name => path.join(fixtures, name)));
  return roots;
}

function jsonFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const fullPath = path.join(directory, entry.name);
    return entry.isDirectory() ? jsonFiles(fullPath) : entry.name.endsWith('.json') ? [fullPath] : [];
  });
}

const load = (file: string): unknown => JSON.parse(fs.readFileSync(file, 'utf8'));

describe.each(runRoots().map(root => [path.basename(root), root]))('results contract: %s', (_name, root) => {
  it('has a valid manifest and leaderboard', () => {
    expect(ManifestSchema.safeParse(load(path.join(root, 'run.json'))).error).toBeUndefined();
    expect(LeaderboardSchema.safeParse(load(path.join(root, 'leaderboard.json'))).error).toBeUndefined();
  });

  it('stores turns, metrics, judge scores and syntheses in the documented shapes', () => {
    const failures: string[] = [];
    const check = (schema: z.ZodTypeAny, file: string) => {
      const result = schema.safeParse(load(file));
      if (!result.success) failures.push(`${path.relative(root, file)}: ${result.error.issues[0]?.message}`);
    };
    for (const file of jsonFiles(path.join(root, 'candidates'))) {
      if (file.endsWith('turns.json')) check(z.array(TurnSchema), file);
      if (file.endsWith('metrics.json')) check(RunMetricsSchema, file);
    }
    for (const file of jsonFiles(path.join(root, 'judges'))) {
      check(file.endsWith('synthesis.json') ? SynthesisSchema : JudgeScoreSchema, file);
    }
    expect(failures).toEqual([]);
  });
});
