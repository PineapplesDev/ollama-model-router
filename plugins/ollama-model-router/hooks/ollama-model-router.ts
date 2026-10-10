/**
 * ollama-model-router — Claude Mod
 *
 * Picks the model and reasoning effort each task runs on with a decision model
 * served by a local Ollama (0.35+, e.g. `nimble`): unstructured state in, a
 * typed choice with a probability distribution out. Nothing leaves the machine
 * and no API key is needed.
 *
 * Four tiers, cheapest first: fast (haiku), balanced (sonnet), deep (opus) and
 * frontier (fable). The frontier tier has its own, higher confidence bar, and
 * setting `frontierModel` to "" turns it off.
 *
 * Three things it can set, each on its own switch:
 *   agent.spawn  — the model of each subagent (on by default)
 *   turn.step    — the reasoning effort of the main loop (on by default)
 *   turn.step    — the model of the main loop (off by default: switching
 *                  models mid-session invalidates the prompt cache, which can
 *                  cost more than the cheaper tier saves)
 *
 * Every one of them moves in both directions: a task the decision model reads
 * as mechanical is routed down, one it reads as hard is routed up. The two
 * mistakes do not cost the same, so they do not clear the same confidence bar
 * (see `minUpgradeConfidence` / `minDowngradeConfidence` in policy.ts).
 *
 * The Agent tool has no effort parameter, so a subagent's effort is not ours
 * to set; only its model is.
 *
 * The prompt is classified at `prompt.submit`, which runs before the turn
 * starts, and the decision is applied at the turn's first request.
 *
 * Every failure path is fail-open: a classification that errors, runs past the
 * latency budget, or finds Ollama not running leaves the request exactly as
 * the engine built it.
 *
 * `provider: "builtin"` skips Ollama and uses the engine's own `$.model.classify`.
 *
 * Needs CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 (Claude Code >= 2.1.259).
 *
 * Forked from jev-model-router (MIT, claude-code-templates).
 */
import type { EngineInterface, Register } from 'claude-code'
import {
  activeTiers,
  DEFAULT_BASE_URL,
  DEFAULT_MAX_PROMPT_CHARS,
  DEFAULT_MODEL,
  describeDecision,
  describeSetup,
  describeStatus,
  endpoint,
  learnModelIds,
  pendingDecisions,
  readDecision,
  selectProvider,
  requestBody,
  requestHeaders,
  requestModelId,
  route,
} from './policy.ts'
import type { Decision, Effort, PolicyConfig, Provider, Tier } from './policy.ts'

const TAG = '[ollama-model-router]'

interface ClassifyConfig {
  active: Provider | null
  url: string
  modelId: string
  timeoutMs: number
  maxPromptChars: number
  /** The tiers put to the decision model: four, or three with no frontier model set. */
  offered: readonly Tier[]
}

/** One classification, fail-open: null on an error, a non-2xx, or a timeout. */
async function classify(
  $: EngineInterface,
  config: ClassifyConfig,
  state: Record<string, unknown>,
  prompt: string,
  what: string,
): Promise<Decision | null> {
  if (!config.active) {
    // The engine's own small-model classifier answers the same question,
    // without the confidence the policy's threshold reads.
    try {
      const label = await $.model.classify(prompt, config.offered)
      return label
        ? { tier: label as Tier, confidence: null, risky: null, effort: null, effortConfidence: null }
        : null
    } catch (error) {
      $.ui.log(`${TAG} built-in classifier failed: ${String(error)}`)
      return null
    }
  }
  try {
    const response = await Promise.race([
      $.http.fetch(config.url, {
        method: 'POST',
        headers: requestHeaders(),
        body: requestBody(state, config.modelId, config.maxPromptChars, config.offered),
      }),
      $.clock.sleep(config.timeoutMs),
    ])
    if (response && response.ok) return readDecision(response.text)
    if (response) $.ui.log(`${TAG} ollama responded ${response.status} (is "${config.modelId}" pulled?)`)
    else $.ui.log(`${TAG} classification passed ${config.timeoutMs}ms; leaving the ${what} alone`)
  } catch (error) {
    $.ui.log(`${TAG} classification failed (is Ollama running?): ${String(error)}`)
  }
  return null
}

/** The one-time line that says the router loaded, on which model, routing what. */
function announce($: EngineInterface, line: string): void {
  $.ui.log(`${TAG} ${line}`)
}

export const register: Register = (on, options) => {
  const text = (key: string, fallback: string) =>
    typeof options[key] === 'string' && options[key] ? (options[key] as string) : fallback
  const number = (key: string, fallback: number) =>
    typeof options[key] === 'number' ? (options[key] as number) : fallback
  const flag = (key: string, fallback: boolean) =>
    typeof options[key] === 'boolean' ? (options[key] as boolean) : fallback

  const active: Provider | null = selectProvider(text('provider', 'ollama'))
  const modelId = text('ollamaModel', DEFAULT_MODEL)
  const url = active ? endpoint(text('ollamaBaseUrl', DEFAULT_BASE_URL)) : ''

  const timeoutMs = number('timeoutMs', 3500)
  const maxPromptChars = number('maxPromptChars', DEFAULT_MAX_PROMPT_CHARS)
  const routeSubagentModel = flag('routeSubagentModel', true)
  const routeMainEffort = flag('routeMainEffort', true)
  const routeMainModel = flag('routeMainModel', false)
  const routeMainLoop = routeMainEffort || routeMainModel
  const logDecisions = flag('logDecisions', true)

  const policy: PolicyConfig = {
    tiers: {
      fast: text('fastModel', 'haiku'),
      balanced: text('balancedModel', 'sonnet'),
      deep: text('deepModel', 'opus'),
      // Unlike the others, an empty string is meaningful here: it turns the tier off.
      frontier: typeof options.frontierModel === 'string' ? (options.frontierModel as string) : 'fable',
    },
    minUpgradeConfidence: number('minUpgradeConfidence', 0.3),
    minDowngradeConfidence: number('minDowngradeConfidence', 0.6),
    minFrontierConfidence: number('minFrontierConfidence', 0.6),
  }
  const offered = activeTiers(policy.tiers)

  // Full model ids the engine has been seen to send requests on, by family
  // alias, kept across sessions in `$.store`. They let a tier named by alias
  // ("opus") follow the newest model on the main loop, where an id is required.
  const learned: Record<string, string> = {}
  let learnedLoaded = false

  // The classification waiting for the turn that reads its prompt, and what
  // the current turn settled on. Both are single slots: main-loop turns run
  // one at a time, so nothing accumulates over a long session. `pending`
  // reports no decision when two prompts are waiting at once, rather than
  // routing a turn on a decision made for a different prompt.
  const pending = pendingDecisions()
  // Said once, the first time a hook runs. A router that loaded and one that
  // never loaded are otherwise told apart only by the absence of later lines,
  // and absence is not evidence: the policy leaves most turns alone anyway.
  let announced = false
  let appliedTurnId: string | undefined
  let applied: { model?: string; effort?: Effort } | null = null

  const classifyConfig: ClassifyConfig = { active, url, modelId, timeoutMs, maxPromptChars, offered }
  const setupLine = describeSetup(active, url, modelId, {
    subagentModel: routeSubagentModel,
    mainEffort: routeMainEffort,
    mainModel: routeMainModel,
  })

  on('prompt.submit', async ($, e, next) => {
    // Before the routing guards: a module whose switches are all off has still
    // loaded, and that is exactly when its silence is most misleading.
    if (!announced) {
      announced = true
      if (logDecisions) announce($, setupLine)
    }
    if (!routeMainLoop) return next(e)

    const startedAt = await $.clock.now()
    const decision = await classify($, classifyConfig, { prompt: e.text }, e.text, 'turn')

    // What the decision model actually answered, whatever the policy then
    // does with it. This is the line that proves the classification ran.
    if (logDecisions) {
      const ms = (await $.clock.now()) - startedAt
      $.ui.log(`${TAG} ${modelId}: ${describeDecision(decision, ms)}`)
    }

    pending.put(decision)
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    // Remember the ids the engine sends requests on, main loop and subagents
    // alike, once per turn. Best effort; routing never waits on it failing.
    if (e.index === 0) {
      try {
        if (!learnedLoaded) {
          learnedLoaded = true
          const stored = await $.store.get('modelIds')
          if (stored && typeof stored === 'object') Object.assign(learned, stored as Record<string, string>)
        }
        if (learnModelIds(learned, [e.model])) await $.store.set('modelIds', { ...learned })
      } catch {
        /* the built-in id table still applies */
      }
    }

    if (!routeMainLoop || e.agentId) return yield* next(e)

    // Every request after the first reuses what the turn settled on, so
    // neither the model nor the effort changes under its own tool loop.
    if (e.index > 0 && e.turnId === appliedTurnId) {
      return yield* next(applied ? { ...e, ...applied } : e)
    }

    const decision = pending.take()
    const routing = route(decision, { model: e.model, effort: e.effort }, policy)
    const change: { model?: string; effort?: Effort } = {}
    // The main loop's `model` is sent to the API as written, so an alias
    // becomes its id here; a subagent's (agent.spawn) may stay an alias.
    if (routeMainModel && routing.model) change.model = requestModelId(routing.model, learned)
    if (routeMainEffort && routing.effort) change.effort = routing.effort

    appliedTurnId = e.turnId
    applied = Object.keys(change).length > 0 ? change : null
    // A row in the transcript scrolls away; this line stays on screen, and it
    // always names the model and effort the turn runs on, routed or not.
    if (logDecisions) {
      const used = { model: change.model ?? e.model, effort: change.effort ?? e.effort }
      $.ui.status(describeStatus(decision, applied, used))
    }

    if (!applied) {
      // A turn left alone is the common case, and it used to be silent, which
      // made a working mod look like one that never loaded. Say what happened.
      if (logDecisions) {
        const suppressed = routing.model && !routeMainModel ? ' (main-loop model routing off)' : ''
        $.ui.log(`${TAG} main loop: ${routing.reason}${suppressed}`)
      }
      return yield* next(e)
    }
    if (logDecisions) {
      const what = [change.model, change.effort && `effort ${change.effort}`].filter(Boolean).join(', ')
      $.ui.log(`${TAG} main loop → ${what}: ${routing.reason}`)
    }
    return yield* next({ ...e, ...change })
  })

  on('agent.spawn', async ($, e, next) => {
    if (!announced) {
      announced = true
      if (logDecisions) announce($, setupLine)
    }

    // A fork inherits its parent's model; `model` is ignored for it.
    if (!routeSubagentModel || e.fork) return next(e)

    const startedAt = await $.clock.now()
    const decision = await classify(
      $,
      classifyConfig,
      { prompt: e.prompt, description: e.description, agentType: e.subagentType },
      e.prompt,
      'subagent',
    )

    if (logDecisions) {
      const ms = (await $.clock.now()) - startedAt
      $.ui.log(`${TAG} ${modelId} (${e.subagentType}): ${describeDecision(decision, ms)}`)
    }

    // The subagent's own model wins when the caller named one; otherwise it
    // would inherit the parent's, so that is what a change is measured from.
    // The Agent tool takes no effort, so only the model is ours to set here.
    const current = e.model ?? e.parentModel
    const { model, reason } = route(decision, { model: current }, policy)
    if (!model) {
      if (logDecisions) $.ui.log(`${TAG} ${e.subagentType}: ${reason}`)
      return next(e)
    }
    if (logDecisions) $.ui.log(`${TAG} ${e.subagentType} → ${model}: ${reason}`)
    return next({ ...e, model })
  })
}
