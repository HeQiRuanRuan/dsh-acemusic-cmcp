#!/usr/bin/env node
/**
 * Aggregate task-9 results into bench-results/optimized-summary.json.
 *
 * Reads:
 *   bench-results/optimized-hotstart-ab.json   (final A/B warm-start + get_skill validation)
 *   bench-results/optimized-latency-model.json (task-9 smoothed-limiter multi-card model)
 * Writes bench-results/optimized-summary.json. Never modifies baseline-* files.
 * No network / credential access.
 *
 * Usage:
 *   node bench/optimized-summary.mjs
 */
import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = 'bench-results/optimized-summary.json'
const FROZEN = {
  indexJs: '8ee7d48114e3e6b0d997adce37181b90b35903fc1fbd283db696db110ac2f499',
  clientJs: 'f72763100b9e7b360f5ae1c69cd0fff2d8fc1bbc3f3d3e144759dc67dc96de86',
}

function readJson(relativePath) {
  const full = path.join(REPO_ROOT, relativePath)
  if (!existsSync(full)) return null
  return JSON.parse(readFileSync(full, 'utf8').replace(/^\uFEFF/, ''))
}
const sha256File = fullPath => createHash('sha256').update(readFileSync(fullPath)).digest('hex')
function fileInfo(relativePath) {
  const full = path.join(REPO_ROOT, relativePath)
  if (!existsSync(full)) return null
  return { path: relativePath, bytes: statSync(full).size, sha256: sha256File(full) }
}
function pick(summary) {
  if (!summary) return null
  return { n: summary.n, medianMs: summary.median, p95Ms: summary.p95, minMs: summary.min, maxMs: summary.max, meanMs: summary.mean, stdevMs: summary.stdev }
}

function main() {
  const ab = readJson('bench-results/optimized-hotstart-ab.json')
  const model = readJson('bench-results/optimized-latency-model.json')
  const generatedAt = new Date().toISOString()
  let currentHead = null
  let trackedChanges = []
  try {
    currentHead = execSync('git rev-parse HEAD', { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
    trackedChanges = execSync('git status --porcelain --untracked-files=no', { cwd: REPO_ROOT, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean)
  } catch {}
  const currentAtSummary = {
    indexJs: existsSync(path.join(REPO_ROOT, 'index.js')) ? sha256File(path.join(REPO_ROOT, 'index.js')) : null,
    clientJs: existsSync(path.join(REPO_ROOT, 'client.js')) ? sha256File(path.join(REPO_ROOT, 'client.js')) : null,
    baselineIndexJs: existsSync(path.join(REPO_ROOT, 'bench-results/baseline/index.js')) ? sha256File(path.join(REPO_ROOT, 'bench-results/baseline/index.js')) : null,
    baselineClientJs: existsSync(path.join(REPO_ROOT, 'bench-results/baseline/client.js')) ? sha256File(path.join(REPO_ROOT, 'bench-results/baseline/client.js')) : null,
  }
  const abSources = ab?.sources ?? {}
  const modelSources = model?.sourceEvidence ?? {}
  const hashesConsistentAcrossResults = Boolean(ab) && Boolean(model) &&
    abSources.optimizedIndexSha256 === modelSources.optimizedIndexSha256 &&
    abSources.optimizedClientSha256 === modelSources.optimizedClientSha256 &&
    abSources.baselineIndexSha256 === modelSources.baselineIndexSha256 &&
    abSources.baselineClientSha256 === modelSources.baselineClientSha256
  const currentMatchesRun = Boolean(ab) &&
    currentAtSummary.indexJs === abSources.optimizedIndexSha256 &&
    currentAtSummary.clientJs === abSources.optimizedClientSha256 &&
    currentAtSummary.indexJs === FROZEN.indexJs && currentAtSummary.clientJs === FROZEN.clientJs

  const runsA = ab?.results?.baseline ?? []
  const runsB = ab?.results?.optimized ?? []
  const primaryA = ab?.comparisons?.primaryAllToolsRegistered?.baseline ?? null
  const primaryB = ab?.comparisons?.primaryAllToolsRegistered?.optimized ?? null
  const bgA = ab?.comparisons?.backgroundConnectedValidated?.baseline ?? null
  const bgB = ab?.comparisons?.backgroundConnectedValidated?.optimized ?? null
  const speedup = ab?.comparisons?.speedup ?? null
  const eq = ab?.toolDefinitions?.equality ?? null
  const skill = ab?.skillCacheValidation ?? null
  const cache = ab?.toolManifestCache ?? null

  const scenarioSummary = (model?.scenarios ?? []).map(row => ({
    id: row.id,
    label: row.label,
    cards: row.cards,
    agentPerMinute: row.agentPerMinute,
    old: {
      meanMs: row.old?.latency?.meanMs ?? null,
      medianMs: row.old?.latency?.medianMs ?? null,
      p95Ms: row.old?.latency?.p95Ms ?? null,
      maxMs: row.old?.latency?.maxMs ?? null,
      refreshFetchesPerMinute: row.old?.rate?.refreshFetchesPerMinute ?? null,
      rateLimitedCachedPerMinute: row.old?.rate?.rateLimitedCachedPerMinute ?? null,
      rateLimited429PerMinute: row.old?.rate?.rateLimited429PerMinute ?? null,
    },
    new: {
      meanMs: row.new?.latency?.meanMs ?? null,
      medianMs: row.new?.latency?.medianMs ?? null,
      p95Ms: row.new?.latency?.p95Ms ?? null,
      maxMs: row.new?.latency?.maxMs ?? null,
      refreshFetchesPerMinute: row.new?.rate?.refreshFetchesPerMinute ?? null,
      rateLimitedCachedPerMinute: row.new?.rate?.rateLimitedCachedPerMinute ?? null,
      rateLimited429PerMinute: row.new?.rate?.rateLimited429PerMinute ?? null,
      maxRefreshGapMs: row.new?.latency?.maxRefreshGapMs ?? null,
      maxPollGapMs: row.new?.latency?.maxPollGapMs ?? null,
      maxFirstRefreshWaitMs: row.new?.latency?.maxFirstRefreshWaitMs ?? null,
      maxStaleSnapshotAgeMs: row.new?.latency?.maxStaleSnapshotAgeMs ?? null,
      maxRetryWaitMs: row.new?.latency?.maxRetryWaitMs ?? null,
    },
    speedupMean: row.speedupMean,
    speedupP95: row.speedupP95,
    note: row.note,
  }))

  const summary = {
    benchmark: 'ace-music-optimized-summary',
    schemaVersion: 2,
    task: 'task-9',
    status: ab?.status === 'ok' && model?.status === 'ok' && hashesConsistentAcrossResults && currentMatchesRun ? 'ok' : ab && model ? 'partial' : 'missing',
    generatedAt,
    labels: {
      hotstart: 'MEASURED — baseline snapshot vs frozen optimized index.js, real credential file, real upstream, fake DSH ctx, 20 interleaved A/B pairs, isolated temp DSH_HOME, pre-warmed B cache; B waits for background live validation before dispose.',
      skillCache: 'MEASURED — real network get_skill on the optimized plugin; 1 cold upstream fetch + 2 in-memory cache hits per name, verified by fetch counters.',
      latencyModel: 'MODEL — calibrated with the same measured RTT D / D_hit as the baseline model; not a browser end-to-end measurement. Task-9 uses the smoothed limiter (1667 ms min refresh spacing, 36/60 s shared budget, 15 s fallback cache cap) and multi-card DIFFERENT-id scenarios.',
    },
    frozenHashes: FROZEN,
    sourceHashes: {
      baseline: { indexJs: abSources.baselineIndexSha256 ?? modelSources.baselineIndexSha256 ?? null, clientJs: abSources.baselineClientSha256 ?? modelSources.baselineClientSha256 ?? null, note: 'bench-results/baseline/index.js (git HEAD a5ced74 snapshot) + baseline/client.js' },
      optimized: { indexJs: abSources.optimizedIndexSha256 ?? modelSources.optimizedIndexSha256 ?? null, clientJs: abSources.optimizedClientSha256 ?? modelSources.optimizedClientSha256 ?? null, note: 'frozen working-tree index.js + client.js used by the A/B and model runs' },
      gitHead: ab?.sources?.gitHead ?? currentHead,
      currentAtSummary,
      hashConsistency: {
        matchesFrozenHashes: currentAtSummary.indexJs === FROZEN.indexJs && currentAtSummary.clientJs === FROZEN.clientJs,
        abPrePostUnchanged: ab?.sourceHashes?.prePostUnchanged ?? (ab?.sources?.preIndex === ab?.sources?.postIndex && ab?.sources?.preClient === ab?.sources?.postClient),
        consistentBetweenAbAndModel: hashesConsistentAcrossResults,
        optimizedUnchangedSinceRun: currentMatchesRun,
      },
      trackedChanges,
    },
    headline: {
      hotstart: ab ? {
        baselineRuns: runsA.length,
        optimizedRuns: runsB.length,
        failures: ab.failureCount ?? ab.failures?.length ?? null,
        baselineAllTenToolsMs: pick(primaryA),
        optimizedAllTenToolsMs: pick(primaryB),
        speedup,
        backgroundConnectedValidatedMs: { baseline: pick(bgA), optimized: pick(bgB) },
        fetchCountAtToolsReady: { baseline: ab.comparisons?.fetchCountAtPrimaryMoment?.baseline ?? null, optimized: ab.comparisons?.fetchCountAtPrimaryMoment?.optimized ?? null },
        fetchCountAtConnected: { baseline: ab.comparisons?.fetchCountAtConnected?.baseline ?? null, optimized: ab.comparisons?.fetchCountAtConnected?.optimized ?? null },
        applyCallReturnMs: ab.comparisons?.applyCallReturnMs ?? null,
        toolDefinitions: ab.toolDefinitions ? {
          equal: eq?.nameDescriptionInputSchemaEqual ?? null,
          allMcpToolNamesEqual: eq?.allMcpToolNamesEqual ?? null,
          allMcpDefinitionsDigestEqual: eq?.allMcpDefinitionsDigestEqual ?? null,
          passthroughDefinitionsDigestEqual: eq?.passthroughDefinitionsDigestEqual ?? null,
          comparedTools: eq?.toolCountCompared ?? null,
          differences: eq?.differences ?? null,
          baselineDigest: ab.toolDefinitions.baseline?.digest ?? null,
          optimizedDigest: ab.toolDefinitions.optimized?.digest ?? null,
          stableAcrossRuns: { baseline: ab.toolDefinitions.baseline?.stableAcrossRuns ?? null, optimized: ab.toolDefinitions.optimized?.stableAcrossRuns ?? null },
        } : null,
        toolManifestCache: cache ? { afterPrewarm: cache.afterPrewarm, afterRuns: cache.afterRuns } : null,
        realDshHomeIsolation: ab.realDshHomeIsolation ?? null,
        sourceIsolation: ab.target?.isolation ?? null,
      } : null,
      skillCache: skill ? {
        performed: skill.performed,
        startup: skill.startup,
        cases: (skill.cases ?? []).map(item => ({
          args: item.args, coldMs: item.coldMs, warmMs: item.warmMs, warmMedianMs: item.warmMedianMs,
          upstreamFetches: item.upstreamFetches, cacheHits: item.cacheHits, matchesExpected: item.matchesExpected,
          resultsIdentical: item.resultsIdentical, textChars: item.calls?.[0]?.textChars ?? null, perCall: item.calls,
        })),
      } : null,
      playerLatencyModel: model ? {
        task: model.task,
        kind: model.kind,
        D_ms: model.inputs?.primaryDMs ?? null,
        D_hit_ms: model.inputs?.cachedRouteHitMs ?? null,
        constants: model.constants ?? null,
        singleCardAnalytic: model.singleCardAnalytic ?? null,
        scenarios: scenarioSummary,
        keyFindings: model.keyFindings ?? [],
        jitterSensitivity: model.jitterSensitivity ?? null,
        sourceEvidence: model.sourceEvidence ?? null,
      } : null,
    },
    details: {
      abFile: 'bench-results/optimized-hotstart-ab.json',
      abCsv: 'bench-results/optimized-hotstart-ab-samples.csv',
      modelFile: 'bench-results/optimized-latency-model.json',
      modelCsv: 'bench-results/optimized-latency-model.csv',
    },
    files: [
      fileInfo('bench-results/optimized-hotstart-ab.json'),
      fileInfo('bench-results/optimized-hotstart-ab-samples.csv'),
      fileInfo('bench-results/optimized-latency-model.json'),
      fileInfo('bench-results/optimized-latency-model.csv'),
      fileInfo('bench/ab-hotstart-bench.mjs'),
      fileInfo('bench/optimized-latency-model.mjs'),
      fileInfo('bench/optimized-summary.mjs'),
      fileInfo('bench/README-optimized.md'),
    ].filter(Boolean),
    filesNote: 'optimized-summary.json cannot list its own final hash; other optimized-* files and scripts are listed with sizes and SHA-256. Baseline files were not modified.',
    reproduce: [
      'cd "<repo>"',
      'node bench/ab-hotstart-bench.mjs --pairs=20      # real network; needs valid ACE Music grant; isolated temp DSH_HOME; 20 interleaved A/B pairs + get_skill cold/warm validation',
      'node bench/optimized-latency-model.mjs            # task-9 model: single / 2-card / 3-card different ids / 2 cards + 6 agent calls/min; same measured D/D_hit',
      'node bench/optimized-summary.mjs                  # rebuilds this summary and checks the frozen hashes',
    ],
    limitations: [
      'Hot-start timing is apply→all 10 mcp__ace_music__* tools registered under a fake DSH ctx; DSH loader / HTTP / auth overhead excluded for both groups equally. B still performs the full live tools/list validation in the background (reported separately, ~0.93 s median).',
      'A 20-pair A/B run took ~1–2 minutes on a varying network; medians/P95 are reported with min/max and per-run CSV. B\'s warm metric requires a pre-warmed cache; first-ever start still pays the live tools/list round trip (pre-warm ~1.9 s this run).',
      'Player latency is a MODEL, not a browser measurement; T (ACE completion time) is external and modeled uniform; D/D_hit are measured medians and constant in the primary model (a jittered sensitivity is included).',
      'Task-9 multi-card scenarios use DIFFERENT ids: no shared 2 s cache / in-flight joining across cards, only the shared smoothed limiter (1667 ms min spacing, 36/60 s tools/call budget) and the 15 s fallback cap. The earlier task-4 "2 cards still ~2.9×" figure was for two same-id cards under the old limiter and is superseded.',
      '2 cards different ids: 1.71× mean / 1.51× P95; max refresh-start gap 3.48 s, oldest fallback snapshot 9.40 s, 0 429s — steady pacing removes the window-rollover stall, but a startup phase collision leaves a tail (max 11.3 s, first-refresh wait up to 11.1 s). 3 cards different ids: mean ≈ baseline (0.99× constant D, 1.15× with jitter), P95 worse (0.52× / 0.71×), and constant-D retry starvation produces a 30 s max refresh gap and 429s; jitter reduces but does not remove the tail. 2 cards + 6 agent calls/min: 1.70× mean.',
      'The constant-D multi-card model can phase-lock (especially the 3-card retry starvation). jitterSensitivity (5,000 trials with D × U(0.75,1.25)) is reported alongside; mean/P95 directions hold, tails remain sensitive.',
      'Only read-only calls were made in the A/B and skill validation: initialize, notifications/initialized, tools/list, get_skill (documentation). No create_song/upload/other write or billable tool; no credentials printed or written.',
    ],
  }

  const text = JSON.stringify(summary, null, 2) + '\n'
  writeFileSync(path.join(REPO_ROOT, OUT), text, 'utf8')
  console.log(`[opt-summary] task=task-9 status=${summary.status} wrote ${OUT}`)
  if (ab) {
    console.log(`[opt-summary] A median=${primaryA?.median}ms p95=${primaryA?.p95}ms | B median=${primaryB?.median}ms p95=${primaryB?.p95}ms | speedup median=${speedup?.medianRatioBaselineOverOptimized}x p95=${speedup?.p95RatioBaselineOverOptimized}x worst=${speedup?.worstCaseRatioSlowestOptimizedVsFastestBaseline}x`)
    console.log(`[opt-summary] hashes: optimized index=${summary.sourceHashes.optimized.indexJs} client=${summary.sourceHashes.optimized.clientJs}`)
    console.log(`[opt-summary] hash checks: matchesFrozen=${summary.sourceHashes.hashConsistency.matchesFrozenHashes} consistentABModel=${hashesConsistentAcrossResults} unchangedSinceRun=${currentMatchesRun}`)
  }
  if (model) {
    for (const row of scenarioSummary) {
      console.log(`[opt-summary] ${row.id}: old mean/P95/max=${row.old.meanMs}/${row.old.p95Ms}/${row.old.maxMs}ms → new ${row.new.meanMs}/${row.new.p95Ms}/${row.new.maxMs}ms (mean ${row.speedupMean}×, P95 ${row.speedupP95}×); refresh ${row.new.refreshFetchesPerMinute}/min, cached RL ${row.new.rateLimitedCachedPerMinute}/min, 429 ${row.new.rateLimited429PerMinute}/min, maxRefreshGap ${row.new.maxRefreshGapMs}ms, maxStaleAge ${row.new.maxStaleSnapshotAgeMs}ms`)
    }
    console.log(`[opt-summary] single-card analytic: steady mean opt ${model.singleCardAnalytic?.speedup?.steadyMeanOptimistic}×, cons ${model.singleCardAnalytic?.speedup?.steadyMeanConservative}×`)
  }
  process.exitCode = summary.status === 'ok' ? 0 : 2
}

main()
