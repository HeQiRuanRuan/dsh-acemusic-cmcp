#!/usr/bin/env node
/**
 * Quantifies the CURRENT (baseline) completed-song display latency of the
 * browser player card. This is a MODEL, not a browser end-to-end measurement:
 * the polling schedule is read from client.js@HEAD, and the per-poll network
 * latency D is taken from the real measurements in plugin-e2e.json /
 * baseline-live.json. Browser HTTP transport, React render and paint are not
 * separately measured and are assumed to be included in the route latency
 * measured in-process, or negligible.
 *
 * Baseline behaviour (client.js@a5ced74):
 *   • first automatic poll: 2500 ms after the card's pending effect starts
 *     (REFRESH_FIRST_MS, line 25 / timer at line 371);
 *   • next poll: 5000 ms after the previous response is received
 *     (REFRESH_INTERVAL_MS, line 26; nextDelay = 5000 at line 344;
 *      schedule(nextDelay) at line 353);
 *   • on a failed request nextDelay = min(max(nextDelay*2, 2500), 20000)
 *     (line 349);
 *   • Host refresh cache: a cached snapshot younger than 2000 ms is served
 *     without an upstream call (index.js REFRESH_CACHE_MS = 2000, lines 34,
 *     806-808); cache is keyed by the sorted ids.
 *
 * Two upstream-snapshot assumptions are always reported:
 *   • "end"   (optimistic): a poll's snapshot reflects the state when its
 *             response is received (completion at T is seen if T <= C_k);
 *   • "start" (conservative): the snapshot reflects the state when the poll
 *             starts, so a song completing during the request is only seen
 *             by the next poll (seen if T <= S_k).
 * Reality lies between them depending on when the upstream reads state.
 *
 * Usage:
 *   node bench/latency-model.mjs
 *   node bench/latency-model.mjs --trials=20000 --out=bench-results/latency-model.json
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { redactSecrets } from './lib/credentials.mjs'
import { round, summarize } from './lib/stats.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const options = {
    out: 'bench-results/latency-model.json',
    csv: 'bench-results/latency-model.csv',
    trials: 20000,
    horizonMs: 30000,
    seed: 20261227,
  }
  for (const arg of argv) {
    const match = /^--([^=]+)=(.*)$/.exec(arg)
    if (!match) continue
    const [, key, value] = match
    if (key === 'out') options.out = value
    else if (key === 'csv') options.csv = value
    else if (key === 'trials') options.trials = Math.max(100, Number(value) || 20000)
    else if (key === 'horizon-ms') options.horizonMs = Math.max(1000, Number(value) || 30000)
    else if (key === 'seed') options.seed = Number.isFinite(Number(value)) ? Number(value) : options.seed
  }
  return options
}

// Deterministic PRNG (mulberry32) so the model is reproducible.
function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state += 0x6D2B79F5
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Simulate the client polling loop and the Host cache.
 * snapshot: 'end' (optimistic) | 'start' (conservative).
 * cards: 1 (only the measured player) or 2 (player + another watcher of the
 * same song with the same ids, e.g. a second card / remount after a rerender).
 */
function simulate({ T, D, DHit, cacheTtlMs, firstMs, intervalMs, snapshot, cards, helperOffsetMs, rng }) {
  let cache = null // { at, snapshotTime }
  let inFlight = null // { start, completeAt, snapshotTime }
  let upstreamFetches = 0
  let playerCacheHits = 0
  let playerStaleCacheHits = 0
  let playerPolls = 0

  const nextStart = [firstMs]
  if (cards === 2) nextStart.push(firstMs + helperOffsetMs)

  const detectAt = (snapshotTime, completionTime) => snapshotTime >= T
  let detectionTime = null
  let safety = 0
  while (detectionTime === null && safety < 500) {
    safety += 1
    // Advance helper's events only; the player stops at detection.
    let card = 0
    for (let i = 1; i < cards; i += 1) {
      if (nextStart[i] !== undefined && nextStart[i] < nextStart[card]) card = i
    }
    if (nextStart[card] === undefined) break
    const S = nextStart[card]

    // Roll the in-flight request into the cache once it has completed.
    if (inFlight && S >= inFlight.completeAt) {
      cache = { at: inFlight.completeAt, snapshotTime: inFlight.snapshotTime }
      inFlight = null
    }

    let completionTime
    let snapshotTime
    let kind
    if (inFlight && S < inFlight.completeAt) {
      // refreshInFlight dedupe: join the in-flight upstream request.
      kind = 'inflight'
      completionTime = inFlight.completeAt
      snapshotTime = inFlight.snapshotTime
    } else if (cache && S - cache.at < cacheTtlMs) {
      kind = 'cache-hit'
      completionTime = S + DHit
      snapshotTime = cache.snapshotTime
    } else {
      kind = 'miss'
      upstreamFetches += 1
      completionTime = S + D
      snapshotTime = snapshot === 'start' ? S : S + D
      inFlight = { start: S, completeAt: completionTime, snapshotTime }
      cache = null
    }

    if (card === 0) {
      playerPolls += 1
      if (kind === 'cache-hit') {
        playerCacheHits += 1
        if (snapshotTime < T) playerStaleCacheHits += 1
      }
      if (detectAt(snapshotTime, completionTime)) {
        detectionTime = completionTime
        break
      }
    }
    nextStart[card] = completionTime + intervalMs
  }
  return { detectionTime, delay: detectionTime === null ? null : detectionTime - T, upstreamFetches, playerCacheHits, playerStaleCacheHits, playerPolls }
}

function runMonteCarlo({ trials, horizonMs, D, DHit, cacheTtlMs, firstMs, intervalMs, snapshot, cards, seed }) {
  const rng = makeRng(seed)
  const delays = []
  let upstreamFetches = 0
  let cacheHits = 0
  let staleCacheHits = 0
  let polls = 0
  let undetected = 0
  for (let i = 0; i < trials; i += 1) {
    const T = rng() * horizonMs
    const helperOffsetMs = cards === 2 ? rng() * (intervalMs + D) : 0
    const result = simulate({ T, D, DHit, cacheTtlMs, firstMs, intervalMs, snapshot, cards, helperOffsetMs, rng })
    if (result.delay === null) undetected += 1
    else delays.push(result.delay)
    upstreamFetches += result.upstreamFetches
    cacheHits += result.playerCacheHits
    staleCacheHits += result.playerStaleCacheHits
    polls += result.playerPolls
  }
  return {
    trials,
    undetected,
    summary: summarize(delays),
    meanUpstreamFetchesPerTrial: round(upstreamFetches / trials, 3),
    meanPlayerPollsPerTrial: round(polls / trials, 3),
    playerCacheHitRate: round(cacheHits / Math.max(1, polls), 5),
    staleCacheHitRate: round(staleCacheHits / Math.max(1, polls), 5),
    p50: round(summarize(delays).median, 3),
    p95: round(summarize(delays).p95, 3),
  }
}

function readJson(relativePath) {
  try { return JSON.parse(readFileSync(path.join(REPO_ROOT, relativePath), 'utf8')) } catch { return null }
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const startedAt = new Date()
  const pluginE2e = readJson('bench-results/plugin-e2e.json')
  const live = readJson('bench-results/baseline-live.json')
  const local = readJson('bench-results/baseline-local.json')
  if (!pluginE2e?.routeFreshVsCache?.freshUpstreamMiss?.summary) {
    console.error('bench-results/plugin-e2e.json with routeFreshVsCache is required; run bench/plugin-e2e-bench.mjs first.')
    process.exitCode = 1
    return
  }

  const routeFresh = pluginE2e.routeFreshVsCache.freshUpstreamMiss
  const routeHit = pluginE2e.routeFreshVsCache.cacheHit
  const D = routeFresh.summary.median
  const DHit = routeHit.summary.median
  const Dp95 = routeFresh.summary.p95
  const routeSamples = routeFresh.samplesMs
  const hitSamples = routeHit.samplesMs

  const constants = {
    REFRESH_FIRST_MS: 2500,
    REFRESH_INTERVAL_MS: 5000,
    REFRESH_MAX_INTERVAL_MS: 20000,
    REFRESH_MAX_AGE_MS: 900000,
    HOST_REFRESH_CACHE_MS: 2000,
    VISIBILITY_RESUME_MS: 250,
    notes: 'Read from client.js@a5ced74 lines 25-28, 302, 344, 349, 353, 362, 371 and index.js@a5ced74 lines 34, 804-824.',
  }
  const firstMs = constants.REFRESH_FIRST_MS
  const intervalMs = constants.REFRESH_INTERVAL_MS
  const cacheTtlMs = constants.HOST_REFRESH_CACHE_MS

  /* ---------- analytical scenarios (constant D) ---------- */
  const scenarios = []
  const add = (scenario, assumption, formula, valueMs, extra = {}) => scenarios.push({ scenario, assumption, formula, D_ms: D, valueMs: round(valueMs, 3), ...extra })

  // Single-card, completion before the first check (T uniform on [0, 2500]).
  add('completion_before_first_check', 'single card; T uniform in [0, 2500]; detected by first poll', 'delay = (2500 + D) - T; mean = 1250 + D; max = 2500 + D', 1250 + D, { expectedMs: round(1250 + D, 3), maxMs: round(2500 + D, 3), minMs: round(D, 3) })
  add('completion_before_first_check_worst', 'single card; song completes right after the card mounts (T→0)', 'delay = 2500 + D', 2500 + D, { note: 'Worst case within the first-check window.' })
  add('completion_just_before_first_check', 'single card; T = 2500 - ε, both snapshot assumptions detect at first poll', 'delay = D + ε', D, { note: 'Lower bound for a completed song at the first check.' })
  add('uniform_between_checks_optimistic', 'single card; T uniform over long horizon; snapshot at poll end', 'mean = 2500 + 0.5·D; worst ≈ 5000 + D (T just after a response)', 2500 + 0.5 * D, { expectedMs: round(2500 + 0.5 * D, 3), worstMs: round(5000 + D, 3), note: 'Analytical long-run average; see Monte Carlo for P50/P95.' })
  add('uniform_between_checks_conservative', 'single card; T uniform over long horizon; snapshot at poll start', 'mean = 2500 + 1.5·D; worst ≈ 5000 + 2·D (T just after a poll starts)', 2500 + 1.5 * D, { expectedMs: round(2500 + 1.5 * D, 3), worstMs: round(5000 + 2 * D, 3) })
  add('just_after_poll_start_optimistic', 'single card; T = poll start + ε; snapshot at poll end sees it', 'delay ≈ D', D, { note: 'Optimistic boundary: completion during a request is seen by that request.' })
  add('just_after_poll_start_conservative', 'single card; T = poll start + ε; snapshot at poll start misses it', 'delay ≈ 5000 + 2·D (wait for next poll start + its round trip)', 5000 + 2 * D, { worstMs: round(5000 + 2 * D, 3) })
  add('just_after_response_optimistic', 'single card; T = poll response + ε, worst-case phase', 'delay ≈ 5000 + D', 5000 + D, { worstMs: round(5000 + D, 3) })
  add('just_after_response_conservative', 'single card; T = poll response + ε, snapshots at poll start', 'delay ≈ 5000 + D', 5000 + D, { note: 'Same as optimistic for a completion after the response: the next poll starts 5000 ms after the response.' })

  // Cache hit scenario: a second watcher fills the cache shortly before completion.
  const cacheExample = {
    serviceTimeMs: 1000,
    hitAtOffsetMs: 1900,
    cacheAgeAtHitMs: 900,
    delayWithoutStaleCacheMs: null,
    delayWithStaleCacheMs: null,
  }
  {
    // Helper fills cache at F; song completes at T = F + serviceTimeMs; player polls at S = F + hitAtOffsetMs.
    // Cache age at S = hitAtOffsetMs (< 2000 → hit). Snapshot was taken at F - D (or F - D≈start; both < T).
    // Stale hit completes at S + DHit; next poll starts at S + DHit + 5000; next completes + D.
    const S = cacheExample.hitAtOffsetMs
    cacheExample.cacheAgeAtHitMs = S
    cacheExample.delayWithStaleCacheMs = round((S + DHit + 5000 + D) - cacheExample.serviceTimeMs, 3)
    cacheExample.delayWithoutStaleCacheMs = round((S + D) - cacheExample.serviceTimeMs, 3)
    cacheExample.extraDelayCausedByStaleCacheMs = round(cacheExample.delayWithStaleCacheMs - cacheExample.delayWithoutStaleCacheMs, 3)
  }
  add('cache_hit_stale_snapshot', 'second watcher filled the Host cache 1900 ms before this card polls; snapshot was taken before the song completed; age 1900 ms < 2000 ms TTL → stale hit', 'stale hit cannot show ready; next poll starts after (hit latency + 5000); delay = (1900 + D_hit + 5000 + D) - 1000', cacheExample.delayWithStaleCacheMs, { ...cacheExample, note: 'Cache hit makes this poll useless; without the cache entry the same poll would have refreshed upstream and displayed the song. Penalty ≈ one poll interval.' })
  add('cache_hit_with_ready_snapshot', 'a cached snapshot younger than 2000 ms already contains ready + final audio', 'display at poll start + D_hit instead of + D; saves ≈ D - D_hit', D - DHit, { note: 'Only possible when someone else refreshed upstream after completion within the last 2 s.' })
  add('cache_ttl_boundary', 'age < 2000 ms → served from cache (no upstream call); age ≥ 2000 ms → upstream get_song', 'single card steady-state polls are 5000+D apart, so age is always > 2000 ms: the 2 s cache never helps a single card', 0, { cacheTtlMs, hitBoundary: 'ageStrictlyLessThan2000ms', singleCardCacheHitRate: 0 })

  // Ready without final link: client stays pending and needs another poll.
  add('ready_without_final_audio', 'first snapshot with status=ready has no final audioUrl (client sets live=true and keeps polling); next poll sees final audio', 'add one poll interval ≈ 5000 + D on top of the first-ready detection time', 5000 + D, { additiveMs: round(5000 + D, 3), note: 'Observed in code comment at client.js lines 126-131; not observed in the benchmark (the test song returned audio+cover).' })

  // Backoff after failed polls.
  const backoff = []
  let nextDelay = 2500
  for (let failure = 1; failure <= 5; failure += 1) {
    nextDelay = Math.min(Math.max(nextDelay * 2, 2500), 20000)
    backoff.push({
      consecutiveFailedPolls: failure,
      nextDelayMs: nextDelay,
      worstAdditionalDelayOptimisticMs: round(nextDelay + D, 3),
      worstAdditionalDelayConservativeMs: round(nextDelay + 2 * D, 3),
      note: failure === 1 ? 'First poll had not succeeded yet (nextDelay started at 2500), so nextDelay doubles to 5000.' : failure === 2 ? 'After one successful poll nextDelay was 5000; a failure doubles it to 10000.' : 'Cap is 20000 ms (REFRESH_MAX_INTERVAL_MS); successful polls reset nextDelay to 5000.',
    })
  }
  add('polling_error_backoff', 'a refresh request fails; nextDelay doubles (2500→5000→10000→20000 cap); no cache write on failure', 'if completion occurs just after a failed poll, wait up to nextDelay + D (end) or nextDelay + 2D (start) for the next successful poll; persistent failures → unbounded', 20000 + 2 * D, { backoffTable: backoff, persistentFailureDelay: 'unbounded until a poll succeeds' })
  add('hidden_tab', 'tab hidden: polling pauses, no network I/O; on visibilitychange visible → schedule(250 ms)', 'delay after returning to the tab ≈ 250 + D; hidden time adds unbounded delay', 250 + D, { hiddenTimeAdded: 'not modeled' })
  add('manual_refresh', 'user clicks manual refresh: refreshNonce > 0 → poll scheduled at 0 ms', 'delay ≈ D', D)
  add('pending_key_change', 'another song becomes pending in the same card (pendingKey changes) while this song is pending: effect cleanup clears timer and restarts at 2500 ms', 'can delay the in-flight song by up to 2500 + D', 2500 + D, { note: 'Code: effect deps [pendingKey, refreshNonce], line 380; timer reset at line 371.' })

  /* ---------- Monte Carlo ---------- */
  const mcBase = { trials: options.trials, horizonMs: options.horizonMs, D, DHit, cacheTtlMs, firstMs, intervalMs }
  const mc = {
    note: 'T uniform over the horizon; helper card mount offset uniform over one poll period for the two-card case. Seed fixed for reproducibility.',
    singleCardOptimistic: runMonteCarlo({ ...mcBase, snapshot: 'end', cards: 1, seed: options.seed }),
    singleCardConservative: runMonteCarlo({ ...mcBase, snapshot: 'start', cards: 1, seed: options.seed }),
    twoCardsOptimistic: runMonteCarlo({ ...mcBase, snapshot: 'end', cards: 2, seed: options.seed + 1 }),
    twoCardsConservative: runMonteCarlo({ ...mcBase, snapshot: 'start', cards: 2, seed: options.seed + 1 }),
  }

  /* ---------- worst-case envelope table ---------- */
  const envelope = {
    singleCardOptimistic: {
      averageMs: round(2500 + 0.5 * D, 3),
      p95Ms: mc.singleCardOptimistic.p95,
      maxMs: round(5000 + D, 3),
      maxFormula: '5000 + D (completion just after a poll response)',
    },
    singleCardConservative: {
      averageMs: round(2500 + 1.5 * D, 3),
      p95Ms: mc.singleCardConservative.p95,
      maxMs: round(5000 + 2 * D, 3),
      maxFormula: '5000 + 2·D (completion just after a poll starts)',
    },
    twoCardsOptimistic: {
      averageMs: mc.twoCardsOptimistic.summary.mean,
      p95Ms: mc.twoCardsOptimistic.p95,
      maxMs: mc.twoCardsOptimistic.summary.max,
      maxFormula: 'simulated; stale cache hits can add up to one extra 5000 ms poll cycle',
    },
    twoCardsConservative: {
      averageMs: mc.twoCardsConservative.summary.mean,
      p95Ms: mc.twoCardsConservative.p95,
      maxMs: mc.twoCardsConservative.summary.max,
      maxFormula: 'simulated; stale cache hits can add up to one extra 5000 ms poll cycle',
    },
    readinessFloor: {
      ms: D,
      formula: 'D = one refresh round trip; even perfect push/notification would still pay the upstream + transport RTT for a fresh snapshot (or up to one poll response time if the ready event itself must be fetched).',
      dUsed: D,
      notes: 'This is the measured per-request latency floor for a fresh snapshot, not a claim that any implementation can reach it.',
    },
  }

  /* ---------- sensitivity to D ---------- */
  const dCandidates = [
    { name: 'routeFreshMedian', ms: D, source: 'plugin-e2e route cache-miss median (primary)' },
    { name: 'routeFreshP95', ms: Dp95, source: 'plugin-e2e route cache-miss P95' },
    { name: 'routeFreshMin', ms: routeFresh.summary.min, source: 'plugin-e2e route cache-miss min' },
    { name: 'routeFreshMax', ms: routeFresh.summary.max, source: 'plugin-e2e route cache-miss max' },
    { name: 'directGetSongFreshMedian', ms: live?.results?.freshSession?.getSong?.summary?.median ?? null, source: 'live-bench fresh-session get_song median' },
    { name: 'directGetSongReusedMedian', ms: live?.results?.reusedSession?.getSong?.summary?.median ?? null, source: 'live-bench reused-session get_song median' },
  ].filter(item => typeof item.ms === 'number')
  const sensitivity = dCandidates.map(item => ({
    ...item,
    singleCardOptimisticMeanMs: round(2500 + 0.5 * item.ms, 3),
    singleCardConservativeMeanMs: round(2500 + 1.5 * item.ms, 3),
    singleCardOptimisticWorstMs: round(5000 + item.ms, 3),
    singleCardConservativeWorstMs: round(5000 + 2 * item.ms, 3),
  }))

  const output = {
    benchmark: 'ace-music-player-latency-model',
    schemaVersion: 1,
    kind: 'MODEL (calibrated with measured per-request latency D); NOT a browser end-to-end measurement',
    status: 'ok',
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    method: {
      model: 'Discrete-event model of client.js polling (first check 2500 ms, then 5000 ms after each response) plus index.js Host cache (2000 ms TTL, sorted-id key, in-flight dedupe). T = time the song becomes ready with a final audio link, measured from card mount; T is external and modeled as uniform. D = measured refresh round trip; D_hit = measured cached-route latency.',
      measuredInputs: true,
      notMeasured: 'Generation/completion time T (external ACE service), browser-to-Host HTTP transport, React render and paint, audio element buffering, DSH webServer auth overhead, and real user click timing. The in-process route handler latency is used as D.',
      constants,
    },
    inputs: {
      primaryDMs: D,
      cachedRouteHitMs: DHit,
      routeFreshMissSamplesMs: routeSamples,
      cachedRouteHitSamplesMs: hitSamples,
      routeFreshSource: 'bench-results/plugin-e2e.json → routeFreshVsCache.freshUpstreamMiss (real plugin handler, real network)',
      directGetSong: {
        freshMedianMs: live?.results?.freshSession?.getSong?.summary?.median ?? null,
        reusedMedianMs: live?.results?.reusedSession?.getSong?.summary?.median ?? null,
        source: 'bench-results/baseline-live.json',
      },
      localOverheadReference: local?.measurements ? {
        normalizeResultMedianMs: local.measurements.normalize?.normalizeResult?.summary?.median ?? null,
        credentialReadRecordMedianMs: local.measurements.credential?.readRecordEquivalent?.summary?.median ?? null,
        publishEquivalentMedianMs: local.measurements.publish?.equivalent?.summary?.median ?? null,
        note: 'Included in D and negligible relative to network RTT; see bench-results/baseline-local.json.',
      } : null,
    },
    analyticalScenarios: scenarios,
    monteCarlo: mc,
    worstCaseEnvelope: envelope,
    sensitivity,
    formulas: {
      pollStarts: 'S_1 = 2500 ms; S_k = C_{k-1} + 5000 ms = 2500 + (k-1)·(5000 + D) for constant D',
      pollCompletes: 'C_k = S_k + D',
      optimisticEndSnapshot: 'detected at first C_k with T ≤ C_k; long-run mean delay = 2500 + 0.5·D; worst ≈ 5000 + D',
      conservativeStartSnapshot: 'detected at first C_k with C_k = S_k + D and T ≤ S_k; long-run mean = 2500 + 1.5·D; worst ≈ 5000 + 2·D',
      firstCheckWindow: 'T ∈ [0, 2500]: delay = 2500 + D - T; mean 1250 + D',
      cacheRules: 'Host serves cache if age = requestStart - cacheFill < 2000 ms; otherwise upstream get_song; concurrent requests with the same ids share one in-flight fetch; single card polls every 5000 + D > 2000 so it never hits its own cache',
      errorBackoff: 'nextDelay after error = min(max(nextDelay · 2, 2500), 20000); success resets nextDelay = 5000',
    },
    limitations: [
      'The latency numbers are MODEL outputs, not observed browser timings. Only D and D_hit are measured.',
      'Completion time T depends on ACE Music generation speed and is outside the connector; the model conditions on T and uses a uniform phase assumption for long generations (only the polling phase matters for long T).',
      'The upstream snapshot could be taken anywhere between request start and response completion; the two reported assumptions bracket that.',
      'The two-card cache scenario assumes both cards request the same id set. Other watchers, manual refresh, re-renders, tab visibility and errors can each change the schedule as listed in the scenario table.',
      'No browser automation was run, so render/paint and same-origin HTTP overhead are not separately calibrated.',
    ],
  }

  const jsonText = JSON.stringify(output, null, 2) + '\n'
  writeFileSync(path.resolve(options.out), jsonText, 'utf8')
  const csvHeader = ['scenario', 'assumption', 'formula', 'D_ms', 'valueMs', 'expectedMs', 'worstMs', 'maxMs', 'minMs', 'note']
  const csvRows = scenarios.map(row => csvHeader.map(column => csvCell(row[column])).join(','))
  writeFileSync(path.resolve(options.csv), [csvHeader.join(','), ...csvRows].join('\n') + '\n', 'utf8')

  console.log(`[latency-model] kind=MODEL primaryD=${D}ms D_hit=${DHit}ms`)
  console.log(`[latency-model] single-card long-run mean: optimistic=${round(2500 + 0.5 * D, 1)}ms conservative=${round(2500 + 1.5 * D, 1)}ms`)
  console.log(`[latency-model] single-card worst: optimistic≈${round(5000 + D, 1)}ms conservative≈${round(5000 + 2 * D, 1)}ms`)
  console.log(`[latency-model] monte-carlo single optimistic mean=${mc.singleCardOptimistic.summary.mean}ms p95=${mc.singleCardOptimistic.p95}ms max=${mc.singleCardOptimistic.summary.max}ms`)
  console.log(`[latency-model] monte-carlo single conservative mean=${mc.singleCardConservative.summary.mean}ms p95=${mc.singleCardConservative.p95}ms max=${mc.singleCardConservative.summary.max}ms`)
  console.log(`[latency-model] monte-carlo two-card optimistic mean=${mc.twoCardsOptimistic.summary.mean}ms p95=${mc.twoCardsOptimistic.p95}ms max=${mc.twoCardsOptimistic.summary.max}ms cacheHitRate=${mc.twoCardsOptimistic.playerCacheHitRate}`)
  console.log(`[latency-model] monte-carlo two-card conservative mean=${mc.twoCardsConservative.summary.mean}ms p95=${mc.twoCardsConservative.p95}ms max=${mc.twoCardsConservative.summary.max}ms cacheHitRate=${mc.twoCardsConservative.playerCacheHitRate}`)
  console.log(`[latency-model] stale-cache example: with=${cacheExample.delayWithStaleCacheMs}ms without=${cacheExample.delayWithoutStaleCacheMs}ms penalty=${cacheExample.extraDelayCausedByStaleCacheMs}ms`)
  console.log(`[latency-model] wrote ${path.resolve(options.out)} and ${path.resolve(options.csv)}`)
}

main().catch(error => {
  console.error('[latency-model] fatal:', redactSecrets(error?.stack || error))
  process.exitCode = 1
})
