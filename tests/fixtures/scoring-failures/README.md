# Scoring failures from run-2026-10-05-130800

Real model outputs from a customer-support run (scenario `billing-dispute`) on the default
panel that scored only 1 of 3 candidates. Copied verbatim from that run's `results/` folder.

- `<candidate>.creative.failed.txt`: qwen/qwen3.5-flash-02-23 wrote a long "Thinking Process"
  preamble (with stray braces and a draft JSON fence) before its final, valid JSON.
- `gemini.rules.failed.txt`: deepseek/deepseek-v3.2 emitted a stray token inside a number
  (`"score":قم 8`).
- `llama.synthesis.failed.txt`: deepseek/deepseek-v3.2 emitted Chinese reasoning text where a
  score belonged. Taken from the `error` field of `failures.json`, minus its `Synthesis failed: ` prefix.
- `*.rules.json`, `*.holistic.json`, `deepseek.synthesis.json`: the replies that did parse.
- `run.json`, `failures.json`: the run manifest and the failure list as the old pipeline wrote it.
