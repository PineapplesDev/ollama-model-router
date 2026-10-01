import { expect, test } from 'bun:test'
import {
  clip,
  DEFAULT_MAX_PROMPT_CHARS,
  effortLevel,
  effortRank,
  endpoint,
  questions,
  describeDecision,
  describeSetup,
  describeStatus,
  pendingDecisions,
  rankOf,
  readDecision,
  requestBody,
  requestHeaders,
  requestModelId,
  route,
  selectProvider,
} from '../hooks/policy.ts'
import type { Decision, PolicyConfig } from '../hooks/policy.ts'

const config: PolicyConfig = {
  tiers: { fast: 'haiku', balanced: 'sonnet', deep: 'opus' },
  minUpgradeConfidence: 0.3,
  minDowngradeConfidence: 0.6,
}

const answer = (
  tier: string,
  probabilities?: Record<string, number>,
  risky = 0.01,
  effort = 1.4,
) =>
  JSON.stringify({
    answers: {
      tier: { type: 'choice', choice: tier, ...(probabilities ? { probabilities } : {}) },
      effort: { type: 'score', score: effort, probabilities: { '1': 0.9 } },
      risky: { type: 'noul', noul: risky },
    },
    usage: { input_tokens: 120, output_tokens: 4 },
  })

/** The current state of a request, as turn.step hands it over. */
const on = (model: string, effort?: string) => ({ model, effort })

test('without a confidence field, confidence is the highest probability', () => {
  const decision = readDecision(answer('balanced', { fast: 0.1, balanced: 0.85, deep: 0.05 }))
  expect(decision?.tier).toBe('balanced')
  expect(decision?.confidence).toBeCloseTo(0.85)
  expect(decision?.effort).toBeCloseTo(1.4)
})

test('a distribution is optional in the response schema, so confidence may be absent', () => {
  const decision = readDecision(answer('deep'))
  expect(decision?.tier).toBe('deep')
  expect(decision?.confidence).toBeNull()
})

test('malformed or unexpected payloads read as no decision rather than throwing', () => {
  expect(readDecision('not json')).toBeNull()
  expect(readDecision('{}')).toBeNull()
  expect(readDecision(JSON.stringify({ answers: { tier: { type: 'choice', choice: 'cheap' } } }))).toBeNull()
})

test('spending less needs the high bar; the same confidence is enough to spend more', () => {
  // 0.51 sits between the two bars: too low to downgrade, high enough to upgrade.
  const down = readDecision(answer('fast', { fast: 0.51, balanced: 0.4, deep: 0.09 }))
  expect(route(down, on('claude-sonnet-5'), config).model).toBeNull()

  const up = readDecision(answer('deep', { deep: 0.51, balanced: 0.4, fast: 0.09 }))
  expect(route(up, on('claude-sonnet-5'), config).model).toBe('opus')
})

test('both directions are available once the bar is cleared', () => {
  const down = readDecision(answer('fast', { fast: 0.95, balanced: 0.04, deep: 0.01 }))
  expect(route(down, on('claude-opus-5'), config).model).toBe('haiku')

  const up = readDecision(answer('deep', { deep: 0.9, balanced: 0.08, fast: 0.02 }))
  expect(route(up, on('claude-haiku-4-5-20251001'), config).model).toBe('opus')
})

test('effort moves in both directions too, on its own confidence', () => {
  const low = readDecision(answer('fast', { fast: 0.95 }, 0.01, 0.1))
  expect(route(low, on('claude-haiku-4-5-20251001', 'high'), config).effort).toBe('low')

  const high = readDecision(answer('deep', { deep: 0.95 }, 0.01, 2.8))
  expect(route(high, on('claude-opus-5', 'low'), config).effort).toBe('xhigh')
})

test('a numeric effort is the caller\'s own scale and is left alone', () => {
  const decision = readDecision(answer('deep', { deep: 0.95 }, 0.01, 2.8))
  expect(route(decision, { model: 'claude-opus-5', effort: 4000 }, config).effort).toBeNull()
})

test('the rubric score maps onto the reasoning ladder', () => {
  expect(effortLevel(0)).toBe('low')
  expect(effortLevel(0.4)).toBe('low')
  expect(effortLevel(1.4)).toBe('medium')
  expect(effortLevel(2.04)).toBe('high')
  expect(effortLevel(3)).toBe('xhigh')
  expect(effortLevel(99)).toBe('xhigh')
})

test('a risky task takes the deep tier and real reasoning, past both thresholds', () => {
  const decision = readDecision(answer('fast', { fast: 0.97, balanced: 0.02, deep: 0.01 }, 0.93))
  const routing = route(decision, on('claude-sonnet-5', 'low'), config)
  expect(routing.model).toBe('opus')
  expect(routing.effort).toBe('high')
  expect(routing.reason).toContain('risk')
})

test('no decision, and a decision that changes nothing, both leave the request as it is', () => {
  expect(route(null, on('claude-sonnet-5'), config).model).toBeNull()
  const same = readDecision(answer('balanced', { balanced: 0.9 }, 0.01, 1.4))
  const routing = route(same, on('sonnet', 'medium'), config)
  expect(routing.model).toBeNull()
  expect(routing.effort).toBeNull()
})

test('without a confidence a change may only go up, never down', () => {
  // The built-in classifier has no distribution.
  const noDistribution = readDecision(
    JSON.stringify({ answers: { tier: { type: 'choice', choice: 'fast' } } }),
  )
  expect(route(noDistribution, on('claude-opus-5'), config).model).toBeNull()

  const up = readDecision(JSON.stringify({ answers: { tier: { type: 'choice', choice: 'deep' } } }))
  expect(route(up, on('claude-haiku-4-5-20251001'), config).model).toBe('opus')
})

test('an unrecognised model id is treated as an upgrade, not guessed at', () => {
  expect(rankOf('some-other-vendor-model', config.tiers)).toBeNull()
  const decision = readDecision(answer('fast', { fast: 0.35, balanced: 0.4, deep: 0.25 }))
  // 0.35 clears the upgrade bar only; an undecidable direction gets that one.
  expect(route(decision, on('some-other-vendor-model'), config).model).toBe('haiku')
})

// --- the Ollama wire shape ----------------------------------------------------
//
// POST <base>/v1/systemone with `{ model, state, questions }`: a yes/no question
// is a `noul`, every answer reports its own `confidence`, and no key is sent.

const ollamaAnswer = (tier: string, confidence: number, noul = 0.01) =>
  JSON.stringify({
    model: 'nimble',
    answers: {
      tier: { type: 'choice', choice: tier, confidence, probabilities: { [tier]: confidence } },
      effort: { type: 'score', score: 2.1, confidence: 0.8 },
      risky: { type: 'noul', noul },
    },
    usage: { input_tokens: 1250, output_tokens: 4 },
  })

test('an Ollama answer is read from its own confidence and noul fields', () => {
  const decision = readDecision(ollamaAnswer('deep', 0.91, 0.04))
  expect(decision?.tier).toBe('deep')
  expect(decision?.confidence).toBeCloseTo(0.91)
  expect(decision?.effort).toBeCloseTo(2.1)
  expect(decision?.risky).toBeCloseTo(0.04)
})

test('a low-confidence downgrade is refused', () => {
  expect(route(readDecision(ollamaAnswer('fast', 0.42)), on('claude-sonnet-5'), config).model).toBeNull()
})

test('a risky answer forces the deep tier through the noul field', () => {
  const decision = readDecision(ollamaAnswer('fast', 0.98, 0.88))
  expect(route(decision, on('claude-sonnet-5'), config).model).toBe('opus')
})

test('the request goes to /v1/systemone with the model in the body and no key', () => {
  expect(endpoint('http://127.0.0.1:11434/')).toBe('http://127.0.0.1:11434/v1/systemone')
  expect(endpoint('http://box.local:11434')).toBe('http://box.local:11434/v1/systemone')

  expect((questions().risky as { type: string }).type).toBe('noul')
  expect((questions().tier as { type: string }).type).toBe('choice')
  expect((questions().effort as { type: string }).type).toBe('score')

  const body = JSON.parse(requestBody({ prompt: 'x' }, 'nimble'))
  expect(body.model).toBe('nimble')
  expect(body.state.prompt).toBe('x')

  expect(requestHeaders()).toEqual({ 'content-type': 'application/json' })
  expect(requestHeaders().authorization).toBeUndefined()
})

// The decision model's latency grows with its input, and a pasted log should
// not make every turn wait on it.
test('long strings in the state are clipped, short ones and non-strings are not', () => {
  const long = 'a'.repeat(DEFAULT_MAX_PROMPT_CHARS + 500)
  const body = JSON.parse(requestBody({ prompt: long, description: 'short', agentType: undefined }, 'nimble'))
  expect(body.state.prompt.length).toBe(DEFAULT_MAX_PROMPT_CHARS)
  expect(body.state.description).toBe('short')

  expect(JSON.parse(requestBody({ prompt: long }, 'nimble', 100)).state.prompt.length).toBe(100)
  // 0 turns clipping off.
  expect(clip(long, 0)).toBe(long)
  expect(clip(42, 10)).toBe(42)
})

// --- backend selection -------------------------------------------------------

test('ollama is the backend unless the built-in classifier is chosen', () => {
  expect(selectProvider('ollama')).toBe('ollama')
  expect(selectProvider('')).toBe('ollama')
  expect(selectProvider('builtin')).toBeNull()
})

// --- the two ways a downgrade could have slipped the bar ---------------------

test('risk raises the effort floor but never lowers one', () => {
  // A prod deletion: risky, but mechanically simple, so its own effort is low.
  const decision = readDecision(answer('fast', { fast: 0.99 }, 0.95, 0))
  // Forcing skips the thresholds, so without a clamp this would pull xhigh
  // down to high with no confidence check at all.
  expect(route(decision, on('claude-opus-5', 'xhigh'), config).effort).toBeNull()
  expect(route(decision, on('claude-opus-5', 'max'), config).effort).toBeNull()
  // It still raises a session that is below the floor.
  expect(route(decision, on('claude-opus-5', 'low'), config).effort).toBe('high')
})

test('max ranks above every rung the rubric can produce', () => {
  expect(effortRank('max')).toBeGreaterThan(effortRank('xhigh') as number)
  // Leaving max is a downgrade, so it needs the high bar, not the lenient one.
  const decision = readDecision(answer('fast', { fast: 0.9 }, 0.01, 0))
  const barelyConfident = { ...(decision as NonNullable<typeof decision>), effortConfidence: 0.35 }
  expect(route(barelyConfident, on('claude-sonnet-5', 'max'), config).effort).toBeNull()

  const sure = { ...(decision as NonNullable<typeof decision>), effortConfidence: 0.8 }
  expect(route(sure, on('claude-sonnet-5', 'max'), config).effort).toBe('low')
})

// A prompt classified while another one is still waiting: the turn that
// starts next cannot be tied to either, so neither decision is applied.
const deepDecision: Decision = {
  tier: 'deep',
  confidence: 0.99,
  risky: null,
  effort: null,
  effortConfidence: null,
}
const fastDecision: Decision = { ...deepDecision, tier: 'fast' }

test('a decision is handed to the turn that follows its prompt', () => {
  const pending = pendingDecisions()
  pending.put(deepDecision)
  expect(pending.take()).toEqual(deepDecision)
})

test('two prompts waiting at once yield no decision instead of the wrong one', () => {
  const pending = pendingDecisions()
  pending.put(fastDecision)
  pending.put(deepDecision)
  expect(pending.take()).toBeNull()
})

test('a prompt that failed to classify still shields the next prompt', () => {
  const pending = pendingDecisions()
  pending.put(null)
  pending.put(deepDecision)
  expect(pending.take()).toBeNull()
})

test('the slot empties on take, so a later turn never reuses a decision', () => {
  const pending = pendingDecisions()
  pending.put(deepDecision)
  pending.take()
  expect(pending.take()).toBeNull()
})

test('the slot recovers after an ambiguous round', () => {
  const pending = pendingDecisions()
  pending.put(fastDecision)
  pending.put(deepDecision)
  expect(pending.take()).toBeNull()
  pending.put(deepDecision)
  expect(pending.take()).toEqual(deepDecision)
})

// A turn the router leaves alone still has to say so: a silent no-op and a mod
// that never loaded look identical in the transcript otherwise.
test('a no-change decision reports what it wanted and what it kept', () => {
  const decision: Decision = {
    tier: 'fast',
    confidence: 0.41,
    risky: null,
    effort: 0,
    effortConfidence: 0.41,
  }
  const routing = route(decision, { model: 'sonnet', effort: 'medium' }, config)
  expect(routing.model).toBeNull()
  expect(routing.effort).toBeNull()
  expect(routing.reason).toBe('kept sonnet/medium, wanted haiku/low (confidence 0.41)')
})

test('a no-change decision without a confidence says so rather than going quiet', () => {
  const decision: Decision = {
    tier: 'fast',
    confidence: null,
    risky: null,
    effort: 0,
    effortConfidence: null,
  }
  const routing = route(decision, { model: 'sonnet', effort: 'medium' }, config)
  expect(routing.reason).toBe('kept sonnet/medium, wanted haiku/low (confidence n/d)')
})

test('no classification at all is its own reason, not a no-change', () => {
  expect(route(null, { model: 'sonnet', effort: 'medium' }, config).reason).toBe('no decision')
})

// The transcript is the only place a mod's work is visible, so the lines it
// writes are a contract, not decoration.
test('the setup line names the model, the endpoint and which switches are on', () => {
  expect(
    describeSetup('ollama', 'http://127.0.0.1:11434/v1/systemone', 'nimble', {
      subagentModel: true,
      mainEffort: true,
      mainModel: false,
    }),
  ).toBe(
    'ready on ollama nimble (http://127.0.0.1:11434/v1/systemone); routing subagent model, main effort',
  )
})

test('the setup line says so when the built-in classifier was chosen and when nothing routes', () => {
  expect(
    describeSetup(null, '', 'nimble', { subagentModel: false, mainEffort: false, mainModel: false }),
  ).toBe('ready on the built-in classifier, by choice; routing nothing, every switch is off')
})

test('the decision line carries every answer and the latency', () => {
  const decision = readDecision(answer('deep', { deep: 0.95 }, 0.01, 2.8))
  expect(describeDecision(decision, 249.4)).toBe(
    'tier deep (0.95) · effort 2.8 → xhigh (0.90) · risky 0.01 · 249ms',
  )
})

test('a classification that never answered says that, not nothing', () => {
  expect(describeDecision(null, 800)).toBe('no answer · 800ms')
})

test('the status line distinguishes a change from a deliberate no-change', () => {
  const decision = readDecision(answer('fast', { fast: 0.87 }))
  expect(describeStatus(decision, { model: 'haiku', effort: 'low' })).toBe(
    'ollama · fast 0.87 → haiku/low',
  )
  expect(describeStatus(decision, null)).toBe('ollama · fast 0.87 · unchanged')
  expect(describeStatus(null, null)).toBe('ollama · no answer')
})

// `turn.step`'s `model` goes to the API as written, so a family alias has to
// become an id there; the engine refuses "haiku" on a request.
test('a family alias resolves to a full id for the main loop', () => {
  expect(requestModelId('haiku')).toBe('claude-haiku-4-5-20251001')
  expect(requestModelId('Sonnet')).toBe('claude-sonnet-5')
  expect(requestModelId('opus')).toBe('claude-opus-5')
})

test('a full id or an unknown name is passed through unchanged', () => {
  expect(requestModelId('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5-20251001')
  expect(requestModelId('claude-opus-5[1m]')).toBe('claude-opus-5[1m]')
  expect(requestModelId('my-org/custom')).toBe('my-org/custom')
})

// Staying in the same tier is not a change, so a session on `claude-opus-5[1m]`
// keeps its 1M-context id when the decision is `deep`.
test('a decision for the tier the session already runs keeps its exact id', () => {
  const decision = readDecision(answer('deep', { deep: 0.95 }))
  const routing = route(decision, { model: 'claude-opus-5[1m]', effort: 'medium' }, config)
  expect(routing.model).toBeNull()
})
