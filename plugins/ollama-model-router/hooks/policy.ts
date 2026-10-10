/**
 * ollama-model-router — pure decision logic.
 *
 * No `$` and no I/O here: this module only builds the request the decision
 * API takes, reads its answer, and turns that answer into a model id. The
 * hooks module does every call on `$` at its own call site.
 *
 * One backend: a local Ollama (0.35+) serving a decision model such as
 * `nimble` at POST <base>/v1/systemone with `{ model, state, questions }`.
 * A yes/no question is a `noul`, and every answer carries its own
 * `confidence`. Nothing leaves the machine.
 *
 * Forked from jev-model-router (MIT, claude-code-templates), which reaches the
 * same API shape on TypeSafe's cloud or through the Vercel AI Gateway.
 */

export type Provider = 'ollama'

export type Tier = 'fast' | 'balanced' | 'deep' | 'frontier'

export interface Tiers {
  fast: string
  balanced: string
  deep: string
  /** The top tier. Empty turns it off, and the router works with three. */
  frontier: string
}

export interface Decision {
  tier: Tier
  /** Confidence in the tier, or null when the backend reported none. */
  confidence: number | null
  /** P(true) that carrying the task out would itself be costly or final. */
  risky: number | null
  /** 0..3 along the effort rubric, or null when absent. */
  effort: number | null
  /** Confidence in the effort, or null when the backend reported none. */
  effortConfidence: number | null
}

/** The reasoning levels a turn can ask for, cheapest first. */
export const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh'] as const

export type Effort = (typeof EFFORT_ORDER)[number]

export const TIER_ORDER: readonly Tier[] = ['fast', 'balanced', 'deep', 'frontier']

/** The tiers in play: all four, or three when no frontier model is configured. */
export function activeTiers(tiers: Tiers): readonly Tier[] {
  return tiers.frontier ? TIER_ORDER : TIER_ORDER.filter(tier => tier !== 'frontier')
}

/**
 * How each tier is described to the decision model. Deliberately about the
 * shape of the work, not about model names: the model never sees an id.
 */
const TIER_CRITERIA: Record<Tier, string> = {
  fast: 'Mechanical and local: read or summarise a file, run one command, rename a symbol, answer something already in context.',
  balanced:
    'Ordinary engineering: implement a well-specified change across a few files, write tests, fix a clearly described bug, review a small diff.',
  deep: 'Hard or high-stakes: architecture and design, debugging a failure whose cause is unknown, security, data migrations, concurrency, anything touching production or money.',
  frontier:
    'The hardest open-ended work, where a strong model would still struggle: a long autonomous project across many files or systems, novel algorithm or research design, untangling a large unfamiliar codebase with no clear starting point. Rare; most hard tasks are deep, not this.',
}

const EFFORT_RUBRIC = ['almost none', 'some', 'a lot', 'as much as possible'] as const

export const DEFAULT_BASE_URL = 'http://127.0.0.1:11434'

export const DEFAULT_MODEL = 'nimble'

/**
 * How much of a prompt the decision model reads. Its latency grows with the
 * input, and the opening of a prompt is what says how hard the task is.
 */
export const DEFAULT_MAX_PROMPT_CHARS = 2000

/** Ollama, or null for the engine's built-in classifier (`provider: "builtin"`). */
export function selectProvider(forced: string): Provider | null {
  return forced === 'builtin' ? null : 'ollama'
}

/** The full endpoint the decision request posts to. */
export function endpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/v1/systemone`
}

/**
 * The `questions` map: a tier choice, an effort score, and a yes/no on risk.
 * Only the tiers in `offered` are put to the decision model.
 */
export function questions(offered: readonly Tier[] = TIER_ORDER): Record<string, unknown> {
  return {
    tier: {
      type: 'choice',
      instructions: 'Which is the cheapest tier that can complete this coding task well?',
      criteria: Object.fromEntries(offered.map(tier => [tier, TIER_CRITERIA[tier]])),
    },
    effort: {
      type: 'score',
      instructions: 'How much step-by-step reasoning does this task need?',
      criteria: EFFORT_RUBRIC,
    },
    risky: {
      type: 'noul',
      // Asked about the act, not the subject: "add a refund endpoint that
      // calls Stripe" is ordinary code that happens to be about money, and
      // must not be escalated past a confident answer of the balanced tier.
      instructions:
        'Carrying out this task would itself change production, move real money, or alter data that cannot be restored. Writing or testing code that deals with such things, without running it against the real system, does not count.',
    },
  }
}

/** Long text cut to what the decision model needs, so its latency stays flat. */
export function clip(text: unknown, maxChars: number): unknown {
  return typeof text === 'string' && maxChars > 0 && text.length > maxChars ? text.slice(0, maxChars) : text
}

/** The request body. Every string in `state` is clipped to `maxChars`. */
export function requestBody(
  state: Record<string, unknown>,
  model: string,
  maxChars = DEFAULT_MAX_PROMPT_CHARS,
  offered: readonly Tier[] = TIER_ORDER,
): string {
  const clipped = Object.fromEntries(Object.entries(state).map(([key, value]) => [key, clip(value, maxChars)]))
  return JSON.stringify({ model, state: clipped, questions: questions(offered) })
}

/** The request headers. Ollama needs no key. */
export function requestHeaders(): Record<string, string> {
  return { 'content-type': 'application/json' }
}

function isTier(value: unknown): value is Tier {
  return value === 'fast' || value === 'balanced' || value === 'deep' || value === 'frontier'
}

/**
 * Reads a decision response: a `confidence` per answer and a `noul` number
 * for the yes/no question. A missing confidence falls back to the highest
 * probability of the answer's distribution, and reads as null without one
 * rather than as a number the policy would trust.
 */
export function readDecision(responseText: string): Decision | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(responseText)
  } catch {
    return null
  }
  const answers = (parsed as { answers?: Record<string, Record<string, unknown>> }).answers
  if (!answers) return null

  const tierAnswer = answers.tier
  if (!tierAnswer || !isTier(tierAnswer.choice)) return null

  const effortAnswer = answers.effort
  const riskyAnswer = answers.risky
  const risky =
    typeof riskyAnswer?.noul === 'number'
      ? riskyAnswer.noul
      : typeof riskyAnswer?.probability === 'number'
        ? riskyAnswer.probability
        : null

  return {
    tier: tierAnswer.choice,
    confidence: confidenceOf(tierAnswer),
    effort: typeof effortAnswer?.score === 'number' ? effortAnswer.score : null,
    effortConfidence: effortAnswer ? confidenceOf(effortAnswer) : null,
    risky,
  }
}

/** How sure an answer is: its own `confidence`, else its highest probability. */
function confidenceOf(answer: Record<string, unknown>): number | null {
  if (typeof answer.confidence === 'number') return answer.confidence
  const probabilities = answer.probabilities as Record<string, number> | undefined
  const values = probabilities ? Object.values(probabilities) : []
  return values.length > 0 ? Math.max(...values) : null
}

/** The rubric score (0..3) as a reasoning level. */
export function effortLevel(score: number): Effort {
  const index = Math.min(EFFORT_ORDER.length - 1, Math.max(0, Math.round(score)))
  return EFFORT_ORDER[index] as Effort
}

/**
 * Where a reasoning level sits on the ladder, or null when its place cannot
 * be known. `max` is above every rung the rubric can produce, so it ranks
 * above them without joining EFFORT_ORDER, which is also the set of values
 * this router is allowed to ask for.
 */
export function effortRank(effort: string | number | undefined): number | null {
  if (typeof effort !== 'string') return null
  if (effort === 'max') return EFFORT_ORDER.length
  const index = EFFORT_ORDER.indexOf(effort as Effort)
  return index === -1 ? null : index
}

/**
 * Where a model id sits on the tier ladder, by matching it against the
 * configured tier names first and then the family words. Null when it matches
 * none, in which case the change is treated as an upgrade rather than guessed
 * at: an unrecognised id gets the gentler threshold, never the strict one.
 */
export function rankOf(model: string, tiers: Tiers): number | null {
  const lowered = model.toLowerCase()
  for (let index = 0; index < TIER_ORDER.length; index++) {
    const tier = TIER_ORDER[index] as Tier
    const configured = tiers[tier].toLowerCase()
    if (configured && lowered.includes(configured)) return index
  }
  const family = familyOf(lowered)
  return family ? FAMILY_RANK[family] : null
}

/** Where each model family sits on the tier ladder, cheapest first. */
const FAMILY_RANK = { haiku: 0, sonnet: 1, opus: 2, fable: 3 } as const

export type Family = keyof typeof FAMILY_RANK

/** The family a model id or alias belongs to (`claude-opus-5-5[1m]` is `opus`), or null. */
export function familyOf(model: string): Family | null {
  const lowered = model.toLowerCase()
  for (const family of Object.keys(FAMILY_RANK) as Family[]) if (lowered.includes(family)) return family
  return null
}

/**
 * The full id a family alias names on the main loop.
 *
 * `agent.spawn` takes an alias (`haiku`) the way the Agent tool does, but
 * `turn.step`'s `model` is the id the engine already resolved for the request
 * and goes to the API as written: an alias there is refused ("There's an
 * issue with the selected model (haiku)"). So the tiers stay aliases in the
 * options, and only a main-loop rewrite resolves them, here.
 */
const ALIAS_IDS: Record<string, string> = {
  haiku: 'claude-haiku-4-5-20251001',
  sonnet: 'claude-sonnet-5',
  opus: 'claude-opus-5-5',
  fable: 'claude-fable-5-1',
}

/**
 * What to write into `turn.step`'s `model`: a full id as given, or the id
 * behind a family alias. Anything else is returned unchanged for the engine
 * to judge.
 *
 * `learned` wins over the built-in table. It holds ids the engine itself
 * resolved in this install (see `learnModelIds`), so an alias keeps pointing
 * at the newest model after a release without this file changing.
 */
export function requestModelId(model: string, learned: Record<string, string> = {}): string {
  const alias = model.trim().toLowerCase()
  return learned[alias] ?? ALIAS_IDS[alias] ?? model
}

/** The version in a model id as numbers (`claude-opus-5-5[1m]` is [5, 5]); the date stamp is not part of it. */
export function versionOf(model: string): number[] {
  const tail = model.toLowerCase().replace(/\[.*$/, '').split(/haiku|sonnet|opus|fable/)[1] ?? ''
  return tail.split('-').filter(part => /^\d{1,3}$/.test(part)).map(Number)
}

function newer(a: number[], b: number[]): boolean {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const left = a[index] ?? 0
    const right = b[index] ?? 0
    if (left !== right) return left > right
  }
  return false
}

/**
 * Adds to `known` the full ids the engine has been seen to send requests on,
 * keyed by family alias. Every id comes from the engine's own resolution (the
 * `model` of a `turn.step`, main loop or subagent), never from a guess.
 *
 * A family only ever moves forward: an id replaces the known one when its
 * version is higher, so a subagent pinned to an older model cannot drag the
 * alias back. Returns true when anything changed.
 */
export function learnModelIds(known: Record<string, string>, seen: readonly string[]): boolean {
  let changed = false
  for (const id of seen) {
    const family = familyOf(id)
    // Only a real id teaches anything: an alias resolved to itself does not.
    if (!family || !id.startsWith('claude-')) continue
    const current = known[family]
    if (current === id) continue
    if (current && !newer(versionOf(id), versionOf(current))) continue
    known[family] = id
    changed = true
  }
  return changed
}

/** A model id short enough for the status line: `claude-opus-5-5[1m]` is `opus-5-5[1m]`. */
export function shortModel(model: string): string {
  return model.replace(/^claude-/, '').replace(/-\d{8}(?=$|\[)/, '')
}

export interface PolicyConfig {
  tiers: Tiers
  /**
   * How sure the decision must be to spend more (a bigger model, more
   * reasoning). Being wrong here costs money, so the bar is low.
   */
  minUpgradeConfidence: number
  /**
   * How sure it must be to spend less. Being wrong here means a task handled
   * by too small a model or too little thought, so the bar is high.
   */
  minDowngradeConfidence: number
  /**
   * How sure it must be to go up into the frontier tier. That tier costs the
   * most, so it gets its own bar above the ordinary upgrade one.
   */
  minFrontierConfidence: number
}

export interface Routing {
  /** The model to run on, or null to leave the request as it is. */
  model: string | null
  /** The reasoning level to ask for, or null to leave it as it is. */
  effort: Effort | null
  /** Why, for the log line. */
  reason: string
}

const NOTHING: Routing = { model: null, effort: null, reason: 'no decision' }

/**
 * Whether a change of rank passes its threshold. Both directions are allowed;
 * they just do not have to clear the same bar, because the two mistakes do not
 * cost the same. A move whose direction cannot be told (an unrecognised
 * current value) is treated as an upgrade.
 */
function allowed(
  wanted: number,
  current: number | null,
  confidence: number | null,
  config: PolicyConfig,
  // True for a model tier; false for an effort rank, whose top rung is not the frontier tier.
  frontier = false,
): boolean {
  if (current !== null && wanted === current) return false
  const isDowngrade = current !== null && wanted < current
  const intoFrontier = !isDowngrade && frontier && wanted === TIER_ORDER.indexOf('frontier')
  const bar = isDowngrade
    ? config.minDowngradeConfidence
    : intoFrontier
      ? Math.max(config.minUpgradeConfidence, config.minFrontierConfidence)
      : config.minUpgradeConfidence
  // An answer with no confidence (the built-in classifier) clears the upgrade bar but never the
  // downgrade one: spending less on an unmeasured hunch is the bad trade.
  // ...and never the frontier one: the most expensive tier needs a measured answer.
  if (confidence === null) return !isDowngrade && !intoFrontier
  return confidence >= bar
}

/**
 * Turns a decision into a model and a reasoning level, either of which may be
 * null to leave the request as it is. Both can move in either direction.
 */
export function route(
  decision: Decision | null,
  current: { model: string; effort?: string | number },
  config: PolicyConfig,
): Routing {
  if (!decision) return NOTHING

  let tier = decision.tier
  let effortScore = decision.effort
  let forced = false

  // A frontier answer with no frontier model configured means the deep tier.
  if (tier === 'frontier' && !config.tiers.frontier) tier = 'deep'

  // Carrying out something final is never worth the saving: take at least the
  // deep tier and real reasoning, whatever the cheaper answer said, and skip
  // the thresholds — this is the one case that is not a confidence question.
  // Risk raises the floor to deep; it does not send a task to the frontier.
  if (decision.risky !== null && decision.risky > 0.7) {
    if (TIER_ORDER.indexOf(tier) < TIER_ORDER.indexOf('deep')) tier = 'deep'
    effortScore = Math.max(effortScore ?? 0, 2)
    forced = true
  }

  const wantedTier = TIER_ORDER.indexOf(tier)
  const currentTier = rankOf(current.model, config.tiers)
  const wantedModel = config.tiers[tier]

  const model =
    wantedModel &&
    wantedModel !== current.model &&
    (forced || allowed(wantedTier, currentTier, decision.confidence, config, true))
      ? wantedModel
      : null

  let effort: Effort | null = null
  if (effortScore !== null) {
    const currentRank = effortRank(current.effort)
    let wantedRank = EFFORT_ORDER.indexOf(effortLevel(effortScore))

    // Risk raises the floor; it must never lower one. Forcing only skips the
    // thresholds, so without this clamp a task already at `xhigh` or `max`
    // and rated mechanically simple would be pulled down to `high` with no
    // confidence check at all — the opposite of what the rule is for.
    if (forced && currentRank !== null) wantedRank = Math.max(wantedRank, currentRank)

    // A numeric effort is the caller's own scale, not this ladder; leave it.
    const comparable = typeof current.effort !== 'number'
    const wanted = EFFORT_ORDER[Math.min(EFFORT_ORDER.length - 1, wantedRank)] as Effort
    if (
      comparable &&
      wantedRank !== currentRank &&
      (forced || allowed(wantedRank, currentRank, decision.effortConfidence, config))
    ) {
      effort = wanted
    }
  }

  const said = decision.confidence === null ? 'confidence n/d' : `confidence ${decision.confidence.toFixed(2)}`

  if (!model && !effort) {
    // Naming what it wanted and what it kept is the whole point of this line.
    // Without it, a mod that classified and decided to leave the request alone
    // is indistinguishable from one that never loaded.
    const wantedEffort = effortScore === null ? null : effortLevel(effortScore)
    const kept = `${current.model}${current.effort === undefined ? '' : `/${current.effort}`}`
    const wanted = `${wantedModel}${wantedEffort ? `/${wantedEffort}` : ''}`
    return { model: null, effort: null, reason: `kept ${kept}, wanted ${wanted} (${said})` }
  }

  return { model, effort, reason: forced ? `${tier}, forced by risk` : `${tier} (${said})` }
}

/**
 * Holds a prompt's classification until the turn that reads that prompt
 * starts.
 *
 * Nothing ties a decision to the turn it belongs to. Prompts can be queued
 * while the model is busy, a peer session's message can be delivered inside a
 * running turn, and `prompt.submit` carries no turn id at all while the
 * session is idle. So when more than one prompt is waiting, `take` reports
 * none: running a turn on another prompt's decision is a worse outcome than
 * not routing it, and not routing is what every other failure path here does.
 */
export function pendingDecisions(): {
  put(decision: Decision | null): void
  take(): Decision | null
} {
  let held: Decision | null = null
  let waiting = 0

  return {
    put(decision) {
      waiting += 1
      // Past the first, which prompt a turn will read is unknowable, so the
      // slot is emptied instead of holding a decision that may not fit.
      held = waiting === 1 ? decision : null
    },
    take() {
      const decision = waiting === 1 ? held : null
      held = null
      waiting = 0
      return decision
    },
  }
}

/** A number for the log, or `n/d` when the backend reported none. */
function reported(value: number | null): string {
  return value === null ? 'n/d' : value.toFixed(2)
}

/**
 * The one-time line that says the router is alive, which model answers it,
 * and which of the three switches are on.
 *
 * Without this, a router that loaded and a router that never loaded are told
 * apart only by the absence of later lines, which is not evidence of anything.
 */
export function describeSetup(
  provider: Provider | null,
  url: string,
  model: string,
  switches: { subagentModel: boolean; mainEffort: boolean; mainModel: boolean },
): string {
  const backend = provider ? `ollama ${model} (${url})` : 'the built-in classifier, by choice'
  const on = [
    switches.subagentModel && 'subagent model',
    switches.mainEffort && 'main effort',
    switches.mainModel && 'main model',
  ].filter(Boolean)
  return `ready on ${backend}; routing ${on.length > 0 ? on.join(', ') : 'nothing, every switch is off'}`
}

/**
 * What the decision model answered, before any policy touches it: the raw
 * tier, effort and risk with their confidences, and how long it took.
 *
 * This is the line that shows the classification happened at all, separately
 * from whether the policy then decided to act on it.
 */
export function describeDecision(decision: Decision | null, ms: number | null): string {
  const took = ms === null ? '' : ` · ${Math.round(ms)}ms`
  if (!decision) return `no answer${took}`

  const parts = [`tier ${decision.tier} (${reported(decision.confidence)})`]
  if (decision.effort !== null) {
    parts.push(
      `effort ${decision.effort.toFixed(1)} → ${effortLevel(decision.effort)} (${reported(decision.effortConfidence)})`,
    )
  }
  if (decision.risky !== null) parts.push(`risky ${reported(decision.risky)}`)
  return parts.join(' · ') + took
}

/**
 * The persistent status line: the last thing the router did, short enough to
 * sit on screen beside the engine's own notices.
 */
export function describeStatus(
  decision: Decision | null,
  change: { model?: string; effort?: Effort } | null,
  // What the turn actually ran on, after any change. Always shown, so the
  // status line answers "which model was that?" whether or not it was routed.
  used?: { model: string; effort?: string | number },
): string {
  const ran = used ? `${shortModel(used.model)}${used.effort === undefined ? '' : `/${used.effort}`}` : ''
  if (!decision) return ran ? `ollama · no answer · ${ran}` : 'ollama · no answer'
  const asked = `${decision.tier} ${reported(decision.confidence)}`
  if (!change) return ran ? `ollama · ${asked} · kept ${ran}` : `ollama · ${asked} · unchanged`
  const to = ran || [change.model, change.effort].filter(Boolean).join('/')
  return `ollama · ${asked} → ${to}`
}
