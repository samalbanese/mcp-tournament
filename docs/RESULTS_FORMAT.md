# Results JSON Contract (v1)

This is the shared contract between the pipeline (writer) and the results-viewer GUI
(reader). Both MUST conform to it exactly. Naming is domain-generic: `candidate` (the
model under test) and `participant` (the simulated counterpart: player, customer,
test system), never `dm`/`player`.

## Directory layout

```
results/<runId>/                      # runId = run-YYYY-MM-DD-HHMMSS
  run.json                            # run manifest (see below)
  leaderboard.json                    # LeaderboardEntry[] sorted by overallAverage desc
  candidates/<modelSlug>/<scenarioSlug>/turns.json     # Turn[]
  candidates/<modelSlug>/<scenarioSlug>/metrics.json   # RunMetrics
  judges/<modelSlug>/<scenarioSlug>/<judgeRole>.json   # JudgeScore (one per judge)
  judges/<modelSlug>/<scenarioSlug>/synthesis.json     # Synthesis
  failures.json                       # only when something failed (see below)
  judges/<modelSlug>/<scenarioSlug>/<judgeRole>.failed.txt   # last unreadable judge reply
  judges/<modelSlug>/<scenarioSlug>/synthesis.failed.txt     # last unreadable synthesis reply
```

`modelSlug` / `scenarioSlug`: lowercase, non-alphanumerics → `_` (see `src/plugins/base.ts`).

## failures.json

`{ model, scenario, error }[]`, written only when a candidate/scenario pair or a judge failed.
It holds two kinds of entry:

- A pair that got no score. `error` is one readable line, such as
  `Synthesis failed: the synthesizer (deepseek/deepseek-v3.2) did not return readable JSON in 3 tries; ...`
  or `Only 1 of 3 judges returned a usable score, and synthesis needs at least 2. ...`.
  The model is missing from `leaderboard.json` for that scenario.
- A judge that failed on a pair the rest of the panel still scored. `error` starts with
  `judge <judge name>: `.

Unreadable replies are kept in the `.failed.txt` files rather than in `error`. When a request
to ask a judge or the synthesizer again failed (for example, it no longer fit the model's
context window), `error` includes that reason. Runs made before 2026-10-05 may have a whole
synthesizer reply pasted into `error`.

## run.json (manifest)

```json
{
  "runId": "run-2026-07-17-120000",
  "plugin": "dnd",
  "createdAt": "2026-07-17T12:00:00.000Z",
  "turns": null,
  "participant": { "model": "deepseek/deepseek-v3.2", "route": "openrouter" },
  "candidates": [{ "id": "moonshotai/kimi-k2.5", "name": "Kimi K2.5", "tier": "mid", "route": "openrouter" }],
  "judges": [{ "role": "rules", "name": "Rules Judge", "model": "openai/gpt-5.4-mini", "persona": "rules", "route": "openrouter" }],
  "synthesizer": { "model": "moonshotai/kimi-k2.5", "route": "openrouter" },
  "scenarios": [{ "id": "scenario-01", "name": "The Moonlit Ambush" }]
}
```

The following fields are additive. Older manifests may omit them; readers should
continue accepting those runs.

- `turns`: the run's turn override (an integer from 1 to 10), or `null` when each
  scenario uses its own default. One turn means one candidate response.
- `participant`: the simulated user's canonical model ref and provider route.
  Anthropic refs retain the `anthropic:` prefix here.
- Candidate `route`: the provider used for execution. Candidate `id` remains the
  canonical model ref, including `anthropic:` when applicable.
- Judge `persona`: a preset ID or `custom`. `role` remains the unique result-file
  identifier; repeated personas use suffixes such as `skeptic_2`.
- Judge `route`: the provider used for that seat. Judge `model` is the API model ID.
- Judge `customLens`: the trimmed lens text, present only for custom personas.
  Preset judges omit this field.
- Synthesizer `route`: the provider used for synthesis. Its `model` is the API
  model ID. `synthesizer` is `null` for quick tests and one-judge panels, which use
  the judge's scores directly without a synthesis model call.
- `reasoning` on a candidate, judge, synthesizer or participant: the reasoning
  level that seat ran at (`none`, `minimal`, `low`, `medium`, `high`, `xhigh` or
  `max`). It is absent when the seat ran at the provider's default, and runs made
  before per-seat levels never have it.
- Candidate `id` and participant `model` keep a level as an `@level` suffix, such
  as `google/gemini-3.1-flash-lite@high`. The same model at two levels is two
  candidates with two result folders and two leaderboard rows. Judge and
  synthesizer `model` stay the bare API model ID; read their level from `reasoning`.
- Candidate `name` carries the level as a label, such as `Gemini 3.1 Flash Lite · high`,
  or `· default` for a model that offers levels but ran without one.

For example, a custom judge seat can be recorded as:

```json
{
  "role": "custom_2",
  "name": "Practical Reviewer",
  "model": "claude-haiku-4-5",
  "persona": "custom",
  "route": "anthropic",
  "customLens": "Check whether a beginner could follow these steps."
}
```

## leaderboard.json · `LeaderboardEntry[]`

```json
[{
  "modelId": "moonshotai/kimi-k2.5",
  "modelName": "Kimi K2.5",
  "tier": "mid",
  "overallAverage": 5.33,
  "scenarioScores": [{
    "scenarioId": "scenario-01",
    "scenarioName": "The Moonlit Ambush",
    "average": 5.33,
    "scores": {
      "<criterion>": { "score": 7, "confidence": "high", "outliers": ["<judge disagreement note>"] }
    },
    "ruleErrors": ["..."],
    "flags": ["..."]
  }]
}]
```

`confidence` ∈ `"high" | "medium" | "contested"`. `scenarioId` is a **string**.

## turns.json · `Turn[]` (generic shape from `src/plugins/base.ts`)

```json
[{
  "turn": 0,
  "role": "participant",            // "candidate" | "participant"
  "content": "…message text…",
  "toolCalls": [{ "name": "roll_dice", "arguments": {}, "result": "…", "valid": true }],
  "metrics": { "ttfbMs": null, "totalTimeMs": 1234, "inputTokens": 100, "outputTokens": 250 }
}]
```

`toolCalls` and `metrics` are optional (participant turns typically have neither).

## metrics.json · `RunMetrics`

```json
{
  "candidateInputTokens": 0, "candidateOutputTokens": 0,
  "participantInputTokens": 0, "participantOutputTokens": 0,
  "totalTimeMs": 0, "toolCallCount": 0
}
```

## <judgeRole>.json · `JudgeScore` (see `src/schemas/judge-score.ts`)

```json
{
  "scores": { "<criterion>": { "score": 7, "justification": "…", "quotes": ["…"], "improvement": "…" } },
  "rule_errors": [], "tool_errors": [], "flags": [],
  "overall_impression": "…"
}
```

## synthesis.json · `Synthesis` (see `src/schemas/synthesis.ts`)

```json
{
  "final_scores": { "<criterion>": { "score": 7, "confidence": "high", "outliers": [] } },
  "average_score": 5.33,
  "rule_errors_confirmed": [],
  "assessment": "…",
  "judge_agreement": "…"
}
```

## GUI data directory

The GUI is static; it reads `gui/public/data/index.json`:

```json
{ "runs": ["run-2026-07-17-120000"] }
```

…and each listed run mirrored under `gui/public/data/<runId>/` with the same layout as
`results/<runId>/`. A helper script copies a run from `results/` into the GUI data dir
and updates `index.json`.

## Versioning

Breaking changes to this contract bump the version in this heading and must update
pipeline + GUI + this doc in the same commit.
