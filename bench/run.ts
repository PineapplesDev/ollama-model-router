// Benchmark decision models on a local Ollama, the same way the router uses them.
//
//   bun bench/run.ts                       every local model with the "decision" capability
//   bun bench/run.ts nimble tev1:0.8b      just these
//   bun bench/run.ts --base-url http://box:11434 --runs 2 --no-save
//
// It sends each labelled prompt in bench/prompts.json through the plugin's own
// request builder and response parser, so what is measured is what the router
// would see. Results go to bench/results/<date>-<machine>.{md,json}.
//
// What it reports per model:
//   speed       median and p90 time per decision, and the first (cold) call
//   accuracy    exact tier, and within one tier of the label
//   confidence  mean, and how often it is high enough for the router to act
//   trust       confident-and-right vs confident-and-wrong (the dangerous case)
//   risk        risky tasks caught, and safe ones wrongly flagged
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { endpoint, readDecision, requestBody, requestHeaders, TIER_ORDER } from '../plugins/ollama-model-router/hooks/policy.ts'
import type { Decision, Tier } from '../plugins/ollama-model-router/hooks/policy.ts'

const args = process.argv.slice(2)
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const flag = (name: string) => args.includes(name)
const baseUrl = opt('--base-url') ?? 'http://127.0.0.1:11434'
const runs = Number(opt('--runs') ?? 1)
const requestTimeoutMs = Number(opt('--timeout') ?? 30000)
const named = args.filter((a, i) => !a.startsWith('--') && !['--base-url', '--runs', '--timeout'].includes(args[i - 1] ?? ''))

// The router's own bars (see README): spend less needs 0.6, spend more 0.3.
const DOWN_BAR = 0.6
const UP_BAR = 0.3
const RISK_BAR = 0.7

interface Prompt { id: string; tier: Tier; prompt: string; risky?: boolean }
const set = JSON.parse(readFileSync(join(import.meta.dir, 'prompts.json'), 'utf8')) as { version: number; prompts: Prompt[] }

const api = async (path: string, body?: unknown) => {
  const r = await fetch(baseUrl + path, body ? { method: 'POST', body: JSON.stringify(body) } : undefined)
  return r.json() as Promise<any>
}

async function decisionModels(): Promise<string[]> {
  const tags = await api('/api/tags')
  const out: string[] = []
  for (const m of tags.models ?? []) {
    const show = await api('/api/show', { model: m.name })
    if ((show.capabilities ?? []).includes('decision')) out.push(m.name.replace(/:latest$/, ''))
  }
  return out
}

async function ask(model: string, prompt: string): Promise<{ ms: number; decision: Decision | null; error?: string }> {
  // A fresh reference on every call: Ollama answers a repeated prompt partly
  // from cache, which would report a speed no real prompt gets.
  const text = `${prompt}\n\n(ref ${Math.random().toString(36).slice(2, 10)})`
  const t0 = performance.now()
  try {
    const r = await fetch(endpoint(baseUrl), {
      method: 'POST',
      headers: requestHeaders(),
      body: requestBody({ prompt: text }, model),
      signal: AbortSignal.timeout(requestTimeoutMs),
    })
    const body = await r.text()
    const ms = performance.now() - t0
    if (!r.ok) return { ms, decision: null, error: `HTTP ${r.status}: ${body.slice(0, 120)}` }
    return { ms, decision: readDecision(body) }
  } catch (e) {
    return { ms: performance.now() - t0, decision: null, error: String(e) }
  }
}

const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : 0)
const quantile = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))]! : 0 }
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

const models = named.length ? named : await decisionModels()
if (!models.length) throw new Error('no decision models found; pull one (ollama pull nimble) or name it on the command line')
const version = (await api('/api/version')).version
const machine = (() => {
  try {
    const chip = Bun.spawnSync(['sysctl', '-n', 'machdep.cpu.brand_string']).stdout.toString().trim()
    const ram = Math.round(Number(Bun.spawnSync(['sysctl', '-n', 'hw.memsize']).stdout.toString()) / 2 ** 30)
    return `${chip}, ${ram} GB`
  } catch { return hostname() }
})()

const results: any[] = []
for (const model of models) {
  const show = await api('/api/show', { model })
  const info = `${show.details?.parameter_size ?? '?'} ${show.details?.quantization_level ?? ''}`.trim()
  process.stderr.write(`\n${model} (${info})\n  loading... `)
  const cold = await ask(model, 'warm-up: list the files in this folder')
  process.stderr.write(`${Math.round(cold.ms)}ms${cold.error ? ' ERROR ' + cold.error : ''}\n`)
  const rows: any[] = []
  if (!cold.error) {
    await ask(model, 'second warm-up: print the current directory') // settle caches before timing
    for (let run = 0; run < runs; run++) {
      for (const p of set.prompts) {
        const { ms, decision, error } = await ask(model, p.prompt)
        rows.push({ id: p.id, want: p.tier, risky: p.risky, got: decision?.tier ?? null, confidence: decision?.confidence ?? null, riskScore: decision?.risky ?? null, effort: decision?.effort ?? null, ms: Math.round(ms), error })
        process.stderr.write(decision ? (decision.tier === p.tier ? '.' : 'x') : '!')
      }
    }
    process.stderr.write('\n')
  }
  const answered = rows.filter(r => r.got)
  const right = answered.filter(r => r.got === r.want)
  const near = answered.filter(r => Math.abs(TIER_ORDER.indexOf(r.got) - TIER_ORDER.indexOf(r.want)) <= 1)
  const conf = answered.map(r => r.confidence ?? 0)
  const sure = answered.filter(r => (r.confidence ?? 0) >= DOWN_BAR)
  const risky = rows.filter(r => r.risky === true)
  const safe = rows.filter(r => r.risky !== true)
  results.push({
    model, info, digest: (show.modified_at ?? '').slice(0, 10), coldMs: Math.round(cold.ms), error: cold.error,
    n: rows.length, answered: answered.length,
    medianMs: Math.round(quantile(rows.map(r => r.ms), 0.5)), p90Ms: Math.round(quantile(rows.map(r => r.ms), 0.9)),
    exact: pct(right.length, rows.length), within1: pct(near.length, rows.length),
    meanConfidence: Number(mean(conf).toFixed(2)),
    clearsUp: pct(answered.filter(r => (r.confidence ?? 0) >= UP_BAR).length, rows.length),
    clearsDown: pct(sure.length, rows.length),
    sureRight: pct(sure.filter(r => r.got === r.want).length, rows.length),
    sureWrong: pct(sure.filter(r => r.got !== r.want).length, rows.length),
    riskCaught: `${risky.filter(r => (r.riskScore ?? 0) > RISK_BAR).length}/${risky.length}`,
    riskFalse: `${safe.filter(r => (r.riskScore ?? 0) > RISK_BAR).length}/${safe.length}`,
    byTier: Object.fromEntries(TIER_ORDER.map(t => [t, pct(rows.filter(r => r.want === t && r.got === t).length, rows.filter(r => r.want === t).length)])),
    rows,
  })
}

const date = new Date().toISOString().slice(0, 10)
const ok = results.filter(r => !r.error).sort((a, b) => b.sureRight - a.sureRight || a.medianMs - b.medianMs)
const table = [
  `| Model | Size | Median | p90 | Cold load | Exact tier | Within 1 | Mean conf. | Sure and right | Sure and wrong | Risk caught | Risk false alarms |`,
  `|---|---|---|---|---|---|---|---|---|---|---|---|`,
  ...ok.map(r => `| \`${r.model}\` | ${r.info} | ${r.medianMs}ms | ${r.p90Ms}ms | ${(r.coldMs / 1000).toFixed(1)}s | ${r.exact}% | ${r.within1}% | ${r.meanConfidence} | ${r.sureRight}% | ${r.sureWrong}% | ${r.riskCaught} | ${r.riskFalse} |`),
].join('\n')
const tiers = [
  `| Model | ${TIER_ORDER.join(' | ')} |`,
  `|---|${TIER_ORDER.map(() => '---').join('|')}|`,
  ...ok.map(r => `| \`${r.model}\` | ${TIER_ORDER.map(t => r.byTier[t] + '%').join(' | ')} |`),
].join('\n')
const failed = results.filter(r => r.error).map(r => `- \`${r.model}\`: ${r.error}`).join('\n')

const md = `# Decision model benchmark, ${date}

- **Machine:** ${machine}
- **Ollama:** ${version}
- **Prompt set:** v${set.version}, ${set.prompts.length} prompts${runs > 1 ? `, ${runs} runs each` : ''}
- **Tiers offered:** ${TIER_ORDER.join(', ')}

${table}

**How to read it**
- **Median / p90:** time per decision on prompts the model has not seen. This is the delay added before each turn.
- **Exact tier / Within 1:** how often the model picked the labelled tier, or a neighbouring one.
- **Sure and right:** decisions with confidence of ${DOWN_BAR} or more that were correct. The router only spends less at ${DOWN_BAR}, so this is how often it can act on a right answer. Higher is better; the table is sorted by it.
- **Sure and wrong:** confident but incorrect. This is the costly failure, a task sent to the wrong tier with no hesitation. Lower is better.
- **Risk caught:** of the ${set.prompts.filter(p => p.risky === true).length} prompts that would change production or move money, how many scored above ${RISK_BAR}. **Risk false alarms:** safe prompts scored that high.

## Exact-tier accuracy by tier

${tiers}
${failed ? `\n## Did not run\n\n${failed}\n` : ''}`

console.log('\n' + table + '\n\n' + tiers + (failed ? '\n\nDid not run:\n' + failed : ''))
if (!flag('--no-save')) {
  const dir = join(import.meta.dir, 'results')
  mkdirSync(dir, { recursive: true })
  const slug = machine.toLowerCase().replace(/apple /, '').replace(/,.*$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const base = join(dir, `${date}-${slug}`)
  writeFileSync(base + '.md', md)
  writeFileSync(base + '.json', JSON.stringify({ date, machine, ollama: version, promptSet: set.version, runs, results }, null, 2) + '\n')
  console.log(`\nsaved ${base}.md and .json`)
}
