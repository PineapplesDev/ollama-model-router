# ollama-model-router

A Claude Code plugin that picks the model and reasoning effort for each task
using a decision model on a **local Ollama**. No API key, and nothing leaves the
machine.

Ollama 0.35+ serves decision models at `/v1/systemone`
([announcement](https://ollama.com/blog/ollama-now-supports-jev-style-decision-models)).
For every prompt the plugin asks one of them three questions: which tier of
model the task needs, how much reasoning, and whether carrying it out is risky.
It then routes:

| What | When | Default |
|---|---|---|
| Subagent model | each `Agent` spawn | on |
| Main-loop reasoning effort | each prompt | on |
| Main-loop model | each prompt | off (switching mid-session drops the prompt cache) |

It moves in both directions, with a higher confidence bar to spend less (0.6)
than to spend more (0.3). A task judged risky always gets at least the deep
tier. Every failure is fail-open: if Ollama is down, slow, or unsure, the turn
runs as is.

## Tiers

| Tier | Default | For |
|---|---|---|
| fast | `haiku` | mechanical, local work: read a file, run a command, rename a symbol |
| balanced | `sonnet` | ordinary engineering: a well-specified change, tests, a clear bug |
| deep | `opus` | hard or high-stakes: design, unknown-cause debugging, security, migrations |
| frontier | `fable` | the hardest open-ended work: long autonomous projects, novel algorithm or research design |

The frontier tier costs the most, so going up into it needs its own bar
(`minFrontierConfidence`, 0.6), and an answer with no confidence never reaches
it. Set `frontierModel` to `""` to run with three tiers.

### Always the latest model

Tiers are named by alias (`haiku`, `sonnet`, `opus`, `fable`), not by version.

- **Subagents:** Claude Code resolves the alias itself, so a subagent always
  gets the current model of that family.
- **Main loop** (only when `routeMainModel` is on): a request needs a full id.
  The router learns ids from the requests Claude Code actually sends, main loop
  and subagents, and keeps the newest version it has seen for each family
  across sessions. Until it has seen one, it uses a built-in table (Haiku 5.5,
  Sonnet 5.5, Opus 5.5, Fable 5.1 as of this release).

To pin a tier, set its option to a full id such as `claude-opus-5-5`.

## Install

```bash
# 1. Ollama 0.35+ with a decision model, kept loaded in memory
scripts/setup-ollama.sh            # pulls nimble, installs a keep-warm LaunchAgent (macOS)

# 2. The plugin
claude plugin marketplace add PineapplesDev/ollama-model-router
claude plugin install ollama-model-router@pineapplesdev
```

Function hooks must be on: `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1` in the `env`
of `~/.claude/settings.json` (Claude Code 2.1.259+).

On the first prompt of a session the transcript shows
`[ollama-model-router] ready on ollama nimble (http://127.0.0.1:11434/v1/systemone); routing …`,
then one line per decision. The status line always names the model and effort
the turn ran on:

```
ollama · fast 0.43 · kept opus-5-5[1m]/medium     decided, nothing changed
ollama · fast 0.87 → opus-5-5[1m]/low             effort routed down
ollama · no answer · opus-5-5[1m]/medium          Ollama was slow or down
```

## Models

Measured on an M1 Max with prompts the model had not seen:

| Model | Per decision | Confidence |
|---|---|---|
| `nimble` (default, 9B) | ~1.5s | highest, mostly 0.4 to 0.9 |
| `tev1` (4B) | ~0.85s | often 0.2 to 0.35 |
| `tev1:0.8b` | ~0.2s | often 0.2 to 0.4 |

`nimble` is measured with all four tiers; the other two are estimates scaled
from their three-tier times. With three tiers `nimble` takes about 1.15s.

A decision below the confidence bar changes nothing, so a faster model that is
rarely sure routes less. The delay is added before each turn starts.

## Options

Set under `pluginConfigs["ollama-model-router@pineapplesdev"].options` in
`~/.claude/settings.json`, or through `/plugin`.

| Option | Default | |
|---|---|---|
| `provider` | `ollama` | `builtin` uses Claude Code's own classifier instead |
| `ollamaBaseUrl` | `http://127.0.0.1:11434` | |
| `ollamaModel` | `nimble` | |
| `timeoutMs` | `3500` | how long to wait before leaving the turn alone |
| `maxPromptChars` | `2000` | how much of each prompt the model reads; latency grows with input |
| `fastModel` / `balancedModel` / `deepModel` / `frontierModel` | `haiku` / `sonnet` / `opus` / `fable` | the four tiers; `frontierModel: ""` turns the fourth off |
| `minUpgradeConfidence` / `minDowngradeConfidence` / `minFrontierConfidence` | `0.3` / `0.6` / `0.6` | |
| `routeSubagentModel` / `routeMainEffort` / `routeMainModel` | on / on / off | |
| `logDecisions` | on | |

## Development

```bash
cd plugins/ollama-model-router
bun test                      # policy tests
claude plugin validate .      # what the engine will accept
```

`hooks/policy.ts` is pure logic (request shape, response parsing, thresholds).
`hooks/ollama-model-router.ts` is the hooks module and does all I/O.

## Credits

Forked from [jev-model-router](https://github.com/davila7/claude-code-templates)
(MIT), which speaks the same decision API on TypeSafe's cloud and the Vercel AI
Gateway. MIT licensed.
