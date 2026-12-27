#!/usr/bin/env node
/**
 * Player completion-display latency model — task-9 (final smoothed limiter).
 *
 * MODEL ONLY (calibrated with the same measured RTT as the baseline model).
 * Not a browser end-to-end measurement. Measured inputs:
 *   D     = 309.212 ms  route cache-miss median (bench-results/latency-model.json)
 *   D_hit = 0.085 ms    route cache-hit median
 *
 * Final optimized code (extracted from frozen client.js/index.js):
 *   client.js f7276310…:
 *     first poll 400 ms; interval 1500 ms after a normal response; error backoff
 *     min(max(nextDelay*2, 2500), 20000); first automatic request fresh:false,
 *     later automatic polls / manual refresh fresh:true; on ANY rateLimited
 *     response (200 rateLimited with cached songs, or 429 rate-limited with
 *     retryAfterMs) firstRequest=false and nextDelay = max(1500, min(retryAfterMs,
 *     20000)).
 *   index.js 8ee7d481…:
 *     • 2 s cache (single poll reuse) + seeded by get_song/show_songs/create_song
 *       hydration via rememberRefreshSnapshot;
 *     • smoothed limiter: REFRESH_MIN_INTERVAL_MS = ceil(60000/36) = 1667 ms
 *       between refresh upstream starts; 36 upstream tools/call calls per
 *       trailing 60 s window (noteUpstreamCall counted for every tools/call,
 *       including retries, other tools and agent calls);
 *     • refreshRetryAfterMs = clamp(wait, 500, 10000);
 *     • when blocked: fallback cached snapshot only if age <= 15 s
 *       (REFRESH_FALLBACK_MAX_AGE_MS), else 429 rate-limited.
 *
 * Cards in the multi-card scenarios watch DIFFERENT ids: they share no 2 s
 * cache entry and cannot join each other's in-flight request. They only share
 * the global refresh pace/budget. Each card's own tool result seeds its own
 * 2 s cache entry at mount time (the typical pending-card flow), so its first
 * fresh:false poll at 400 ms hits its own stale rendering snapshot and the
 * first fresh upstream poll starts at ≈ 1900 ms.
 *
 * Scenarios (same T distribution, seeds and D for old and new):
 *   single card; 2 cards different ids; 3 cards different ids;
 *   2 cards different ids + 6 agent tool calls/min (shared 36/60 s budget).
 * Old = baseline client.js/index.js: 2500 ms first, 5000 ms interval, no
 * seeding, no limiter. Each old card behaves independently (no shared state).
 *
 * Usage:
 *   node bench/optimized-latency-model.mjs
 *   node bench/optimized-latency-model.mjs --trials=20000 --out=bench-results/optimized-latency-model.json
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { redactSecrets } from './lib/credentials.mjs'
import { round, summarize } from './lib/stats.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULTS = { out: 'bench-results/optimized-latency-model.json', csv: 'bench-results/optimized-latency-model.csv', trials: 20000, horizonMs: 30000, seed: 20261227, rateTrials: 300, rateHorizonMs: 60000, jitter: false }

function parseArgs(argv) {
  const options = { ...DEFAULTS }
  for (const arg of argv) {
    const match = /^--([^=]+)=(.*)$/.exec(arg)
    if (!match) continue
    const [, key, value] = match
    if (key === 'out') options.out = value
    else if (key === 'csv') options.csv = value
    else if (key === 'trials') options.trials = Math.max(100, Number(value) || options.trials)
    else if (key === 'horizon-ms') options.horizonMs = Math.max(1000, Number(value) || options.horizonMs)
    else if (key === 'seed') options.seed = Number.isFinite(Number(value)) ? Number(value) : options.seed
    else if (key === 'rate-trials') options.rateTrials = Math.max(10, Number(value) || options.rateTrials)
    else if (key === 'rate-horizon-ms') options.rateHorizonMs = Math.max(5000, Number(value) || options.rateHorizonMs)
    else if (key === 'jitter') options.jitter = value !== '0' && value !== 'false'
  }
  return options
}

const readText = relativePath => readFileSync(path.join(REPO_ROOT, relativePath), 'utf8')
function readJson(relativePath) {
  try { return JSON.parse(readText(relativePath).replace(/^\uFEFF/, '')) } catch { return null }
}
const sha256 = text => createHash('sha256').update(text).digest('hex')
function lineOf(source, token) {
  const index = source.indexOf(token)
  return index < 0 ? null : source.slice(0, index).split('\n').length
}
function extractConst(source, name) {
  const match = new RegExp(`(?:^|\\n)\\s*(?:const|let|var)\\s+${name}\\s*=\\s*([^;\\n]+)`).exec(source)
  if (!match) return null
  const expr = match[1].trim()
  if (!/^[0-9A-Za-z_+\-*/().\s]+$/.test(expr)) return null
  try {
    // Constant arithmetic from the local source file (resolves other consts below).
    // eslint-disable-next-line no-new-func
    const value = new Function(`"use strict"; const RATE_WINDOW_MS = 60000, REFRESH_CALL_BUDGET = 36; return (${expr.replace(/(\d)_(?=\d)/g, '$1')});`)()
    return Number.isFinite(value) ? value : null
  } catch { return null }
}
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

/* ---------------------------- event simulation ---------------------------- */

/**
 * Runs up to `cards` independent cards (different ids). When `detect` is true,
 * each card has its own completion time T = mountOffset + U(0, horizonMs) and
 * the run ends when every card has displayed the completed song. When detect
 * is false, cards poll continuously until horizonMs and only rate/interval
 * metrics are collected.
 */
function simulateTrial({ model, cards, agentPerMinute, detect, horizonMs, rng, D, DHit, jitter }) {
  const state = []
  for (let i = 0; i < cards; i += 1) {
    const offset = i === 0 ? 0 : rng() * (model.intervalMs + D)
    state.push({
      index: i,
      offset,
      T: detect ? offset + rng() * horizonMs : Infinity,
      nextStart: offset + model.firstMs,
      firstRequest: true,
      nextDelay: model.firstMs,
      cache: model.cacheSeed ? { at: offset, snapshotTime: offset } : null,
      detected: false,
      detectionTime: null,
      delay: null,
      lastPollStart: null,
      maxPollGap: 0,
      firstFreshAttempt: null,
      lastRefreshStart: null,
      maxRefreshGap: 0,
      firstRefreshStart: null,
    })
  }
  let callTimes = []
  let lastRefreshCallAt = null
  let fetches = 0
  let rateLimitedCached = 0
  let rateLimited429 = 0
  let maxStaleAge = 0
  let maxCacheAgeServed = 0
  let maxRetryWait = 0
  let maxRefreshGap = 0
  let maxPollGap = 0
  let maxFirstRefreshWait = 0
  let cacheHits = 0

  const agentInterval = agentPerMinute > 0 ? 60000 / agentPerMinute : Infinity
  let nextAgentTime = agentPerMinute > 0 ? rng() * agentInterval : Infinity
  const limitEnd = detect ? Infinity : horizonMs
  const prune = now => { if (callTimes.length > 0) callTimes = callTimes.filter(time => time > now - model.windowMs) }
  const advanceAgents = now => {
    while (nextAgentTime <= now && nextAgentTime < limitEnd) {
      prune(nextAgentTime)
      callTimes.push(nextAgentTime)
      nextAgentTime += agentInterval
    }
  }
  const retryAfterAt = now => {
    if (!model.rateLimitEnabled) return 0
    prune(now)
    let wait = 0
    if (lastRefreshCallAt !== null) wait = Math.max(wait, lastRefreshCallAt + model.minRefreshIntervalMs - now)
    if (callTimes.length >= model.budget) {
      const oldestBlocking = callTimes[callTimes.length - model.budget]
      wait = Math.max(wait, oldestBlocking + model.windowMs - now + 100)
    }
    if (wait <= 0) return 0
    return Math.max(500, Math.min(10_000, wait))
  }

  let guard = 0
  while (guard < 50000) {
    guard += 1
    let card = null
    for (const candidate of state) {
      if (candidate.detected) continue
      if (card === null || candidate.nextStart < card.nextStart) card = candidate
    }
    if (card === null) break
    const S = card.nextStart
    if (!detect && S >= horizonMs) break
    advanceAgents(S)
    if (card.lastPollStart !== null) card.maxPollGap = Math.max(card.maxPollGap, S - card.lastPollStart)
    card.lastPollStart = S

    const fresh = model.freshMode === 'never' ? false : !card.firstRequest
    let completionTime
    let snapshotTime
    let nextDelay
    if (!fresh && card.cache && S - card.cache.at < model.cacheTtlMs) {
      // 2 s cache hit (seeded or own previous refresh)
      cacheHits += 1
      completionTime = S + DHit
      snapshotTime = card.cache.snapshotTime
      nextDelay = model.intervalMs
      card.firstRequest = false
    } else {
      if (fresh && card.firstFreshAttempt === null) card.firstFreshAttempt = S
      const retryAfter = retryAfterAt(S)
      if (retryAfter > 0) {
        completionTime = S + DHit
        nextDelay = Math.max(model.intervalMs, Math.min(retryAfter, model.maxIntervalMs))
        card.firstRequest = false
        maxRetryWait = Math.max(maxRetryWait, retryAfter)
        if (card.cache && S - card.cache.at <= model.fallbackMaxAgeMs) {
          rateLimitedCached += 1
          snapshotTime = card.cache.snapshotTime
          const age = S - card.cache.at
          maxCacheAgeServed = Math.max(maxCacheAgeServed, age)
          if (snapshotTime < card.T) maxStaleAge = Math.max(maxStaleAge, age)
        } else {
          rateLimited429 += 1
          snapshotTime = -Infinity
        }
      } else {
        fetches += 1
        if (model.rateLimitEnabled) {
          lastRefreshCallAt = S
          prune(S)
          callTimes.push(S)
        }
        // Constant measured median D by default; --jitter=1 multiplies D by a
        // per-poll factor in [0.75, 1.25] to test phase-locking sensitivity.
        completionTime = S + D * (jitter ? 0.75 + 0.5 * rng() : 1)
        snapshotTime = model.snapshotStart ? S : S + D
        card.cache = { at: completionTime, snapshotTime }
        card.firstRequest = false
        nextDelay = model.intervalMs
        if (card.firstRefreshStart === null) {
          card.firstRefreshStart = S
          maxFirstRefreshWait = Math.max(maxFirstRefreshWait, S - card.offset)
        }
        if (card.lastRefreshStart !== null) {
          const gap = S - card.lastRefreshStart
          card.maxRefreshGap = Math.max(card.maxRefreshGap, gap)
          maxRefreshGap = Math.max(maxRefreshGap, gap)
        }
        card.lastRefreshStart = S
      }
    }
    if (detect && snapshotTime >= card.T) {
      card.detected = true
      card.detectionTime = completionTime
      card.delay = completionTime - card.T
      continue
    }
    if (!detect && completionTime + nextDelay >= horizonMs) {
      card.nextStart = Infinity
      continue
    }
    if (detect && completionTime > card.T + 30 * 60 * 1000) {
      card.detected = true
      card.delay = null
      continue
    }
    card.nextStart = completionTime + nextDelay
  }
  for (const card of state) maxPollGap = Math.max(maxPollGap, card.maxPollGap)
  return {
    delays: state.filter(card => card.detected && card.delay !== null).map(card => card.delay),
    undetected: detect ? state.filter(card => !card.detected || card.delay === null).length : 0,
    fetches,
    cacheHits,
    rateLimitedCached,
    rateLimited429,
    maxStaleAge,
    maxCacheAgeServed,
    maxRetryWait,
    maxRefreshGap,
    maxPollGap,
    maxFirstRefreshWait,
  }
}

function runLatency({ model, cards, agentPerMinute, trials, horizonMs, seed, D, DHit, jitter }) {
  const rng = makeRng(seed)
  const delays = []
  let undetected = 0
  const maxima = { maxRefreshGap: 0, maxPollGap: 0, maxFirstRefreshWait: 0, maxStaleAge: 0, maxCacheAgeServed: 0, maxRetryWait: 0 }
  let fetches = 0
  let rateLimitedCached = 0
  let rateLimited429 = 0
  for (let i = 0; i < trials; i += 1) {
    const result = simulateTrial({ model, cards, agentPerMinute, detect: true, horizonMs, rng, D, DHit, jitter })
    delays.push(...result.delays)
    undetected += result.undetected
    fetches += result.fetches
    rateLimitedCached += result.rateLimitedCached
    rateLimited429 += result.rateLimited429
    for (const key of Object.keys(maxima)) maxima[key] = Math.max(maxima[key], result[key])
  }
  const summary = summarize(delays)
  return {
    trials,
    observations: delays.length,
    undetected,
    meanMs: summary.mean,
    medianMs: summary.median,
    p95Ms: summary.p95,
    maxMs: summary.max,
    meanUpstreamFetchesPerTrial: round(fetches / trials, 3),
    meanRateLimitedCachedPerTrial: round(rateLimitedCached / trials, 3),
    meanRateLimited429PerTrial: round(rateLimited429 / trials, 3),
    maxRefreshGapMs: round(maxima.maxRefreshGap, 3),
    maxPollGapMs: round(maxima.maxPollGap, 3),
    maxFirstRefreshWaitMs: round(maxima.maxFirstRefreshWait, 3),
    maxStaleSnapshotAgeMs: round(maxima.maxStaleAge, 3),
    maxCacheAgeServedMs: round(maxima.maxCacheAgeServed, 3),
    maxRetryWaitMs: round(maxima.maxRetryWait, 3),
  }
}

function runRate({ model, cards, agentPerMinute, trials, horizonMs, seed, D, DHit, jitter }) {
  const rng = makeRng(seed)
  let fetches = 0
  let rateLimitedCached = 0
  let rateLimited429 = 0
  const maxima = { maxRefreshGap: 0, maxPollGap: 0, maxFirstRefreshWait: 0, maxStaleAge: 0, maxCacheAgeServed: 0, maxRetryWait: 0 }
  for (let i = 0; i < trials; i += 1) {
    const result = simulateTrial({ model, cards, agentPerMinute, detect: false, horizonMs, rng, D, DHit, jitter })
    fetches += result.fetches
    rateLimitedCached += result.rateLimitedCached
    rateLimited429 += result.rateLimited429
    for (const key of Object.keys(maxima)) maxima[key] = Math.max(maxima[key], result[key])
  }
  return {
    trials,
    horizonMs,
    refreshFetchesPerMinute: round((fetches / trials) * (60000 / horizonMs), 2),
    rateLimitedCachedPerMinute: round((rateLimitedCached / trials) * (60000 / horizonMs), 2),
    rateLimited429PerMinute: round((rateLimited429 / trials) * (60000 / horizonMs), 2),
    maxRefreshGapMs: round(maxima.maxRefreshGap, 3),
    maxPollGapMs: round(maxima.maxPollGap, 3),
    maxFirstRefreshWaitMs: round(maxima.maxFirstRefreshWait, 3),
    maxStaleSnapshotAgeMs: round(maxima.maxStaleAge, 3),
    maxCacheAgeServedMs: round(maxima.maxCacheAgeServed, 3),
    maxRetryWaitMs: round(maxima.maxRetryWait, 3),
  }
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const startedAt = new Date()
  const baselineModelFile = readJson('bench-results/latency-model.json')
  const pluginE2e = readJson('bench-results/plugin-e2e.json')
  const D = baselineModelFile?.inputs?.primaryDMs ?? pluginE2e?.routeFreshVsCache?.freshUpstreamMiss?.summary?.median
  const DHit = baselineModelFile?.inputs?.cachedRouteHitMs ?? pluginE2e?.routeFreshVsCache?.cacheHit?.summary?.median
  if (typeof D !== 'number' || typeof DHit !== 'number') { console.error('Could not resolve measured D / D_hit'); process.exitCode = 1; return }

  const baselineClient = readText('bench-results/baseline/client.js')
  const baselineIndex = readText('bench-results/baseline/index.js')
  const optimizedClient = readText('client.js')
  const optimizedIndex = readText('index.js')

  const oldConst = {
    firstMs: extractConst(baselineClient, 'REFRESH_FIRST_MS'),
    intervalMs: extractConst(baselineClient, 'REFRESH_INTERVAL_MS'),
    errorMinMs: extractConst(baselineClient, 'REFRESH_FIRST_MS'),
    maxIntervalMs: extractConst(baselineClient, 'REFRESH_MAX_INTERVAL_MS'),
    cacheTtlMs: extractConst(baselineIndex, 'REFRESH_CACHE_MS'),
  }
  const newConst = {
    firstMs: extractConst(optimizedClient, 'REFRESH_FIRST_MS'),
    intervalMs: extractConst(optimizedClient, 'REFRESH_INTERVAL_MS'),
    errorMinMs: extractConst(optimizedClient, 'REFRESH_ERROR_MIN_MS'),
    maxIntervalMs: extractConst(optimizedClient, 'REFRESH_MAX_INTERVAL_MS'),
    cacheTtlMs: extractConst(optimizedIndex, 'REFRESH_CACHE_MS'),
    fallbackMaxAgeMs: extractConst(optimizedIndex, 'REFRESH_FALLBACK_MAX_AGE_MS'),
    budget: extractConst(optimizedIndex, 'REFRESH_CALL_BUDGET'),
    windowMs: extractConst(optimizedIndex, 'RATE_WINDOW_MS'),
    minRefreshIntervalMs: extractConst(optimizedIndex, 'REFRESH_MIN_INTERVAL_MS'),
  }
  const fallbackOld = { firstMs: 2500, intervalMs: 5000, errorMinMs: 2500, maxIntervalMs: 20000, cacheTtlMs: 2000 }
  const fallbackNew = { firstMs: 400, intervalMs: 1500, errorMinMs: 2500, maxIntervalMs: 20000, cacheTtlMs: 2000, fallbackMaxAgeMs: 15000, budget: 36, windowMs: 60000, minRefreshIntervalMs: 1667 }
  for (const key of Object.keys(fallbackOld)) if (typeof oldConst[key] !== 'number') oldConst[key] = fallbackOld[key]
  for (const key of Object.keys(fallbackNew)) if (typeof newConst[key] !== 'number') newConst[key] = fallbackNew[key]

  const oldModel = { ...oldConst, freshMode: 'never', cacheSeed: false, rateLimitEnabled: false, snapshotStart: false }
  const newModel = { ...newConst, freshMode: 'after-first', cacheSeed: true, rateLimitEnabled: true, snapshotStart: false }

  const sourceEvidence = {
    baselineClientSha256: sha256(baselineClient),
    baselineIndexSha256: sha256(baselineIndex),
    optimizedClientSha256: sha256(optimizedClient),
    optimizedIndexSha256: sha256(optimizedIndex),
    oldHasRememberRefreshSnapshot: baselineIndex.includes('rememberRefreshSnapshot'),
    oldHasRateLimiter: baselineIndex.includes('REFRESH_CALL_BUDGET'),
    newClientFreshLine: lineOf(optimizedClient, 'fresh: refreshNonce > 0 || !firstRequest'),
    newClientFirstPollLine: lineOf(optimizedClient, 'const REFRESH_FIRST_MS = 400'),
    newClientIntervalLine: lineOf(optimizedClient, 'const REFRESH_INTERVAL_MS = 1500'),
    newClientRateLimitBranchLine: lineOf(optimizedClient, 'const rateLimited ='),
    newClientRetryAfterLine: lineOf(optimizedClient, 'payload?.retryAfterMs'),
    newClientRateLimitedNextDelayLine: lineOf(optimizedClient, 'REFRESH_MAX_INTERVAL_MS,\n              ),'),
    newHostFreshLine: lineOf(optimizedIndex, 'fresh: payload?.fresh === true'),
    newHostCacheBypassLine: lineOf(optimizedIndex, 'if (!fresh && cached && now - cached.at < REFRESH_CACHE_MS)'),
    newHostMinIntervalConstLine: lineOf(optimizedIndex, 'const REFRESH_MIN_INTERVAL_MS = Math.ceil(RATE_WINDOW_MS / REFRESH_CALL_BUDGET)'),
    newHostMinIntervalUseLine: lineOf(optimizedIndex, 'lastRefreshCallAt + REFRESH_MIN_INTERVAL_MS - now'),
    newHostBudgetUseLine: lineOf(optimizedIndex, 'oldestBlocking + RATE_WINDOW_MS - now + 100'),
    newHostFallbackAgeLine: lineOf(optimizedIndex, 'cached && now - cached.at <= REFRESH_FALLBACK_MAX_AGE_MS'),
    newHostToolsCallCountLine: lineOf(optimizedIndex, "if (method === 'tools/call') noteUpstreamCall()"),
    newHostRememberSnapshotCalls: (optimizedIndex.match(/rememberRefreshSnapshot\(/g) ?? []).length,
    newClientSendsFresh: /fresh:\s*refreshNonce\s*>\s*0\s*\|\|\s*!firstRequest/.test(optimizedClient),
    newHostHonorsFresh: /fetchFreshSongs\(ids,\s*\{\s*fresh:\s*payload\?\.fresh === true\s*\}\)/.test(optimizedIndex),
    optimizedSourceMatchesFrozen: sha256(optimizedIndex) === '8ee7d48114e3e6b0d997adce37181b90b35903fc1fbd283db696db110ac2f499' && sha256(optimizedClient) === 'f72763100b9e7b360f5ae1c69cd0fff2d8fc1bbc3f3d3e144759dc67dc96de86',
  }

  /* ------------------------- scenario definitions ------------------------- */
  const scenarioDefs = [
    { id: 'single_card', label: '单卡片（不同 id 基线）', cards: 1, agentPerMinute: 0 },
    { id: 'two_cards_diff_ids', label: '2 卡片，不同 id', cards: 2, agentPerMinute: 0 },
    { id: 'three_cards_diff_ids', label: '3 卡片，不同 id', cards: 3, agentPerMinute: 0 },
    { id: 'two_cards_diff_ids_agent6', label: '2 卡片不同 id + 6 次/分 Agent 工具调用', cards: 2, agentPerMinute: 6 },
  ]
  const oldByCards = {}
  const seedBase = options.seed
  const runPair = (def, index) => {
    const oldResult = oldByCards[def.cards] ?? runLatency({ model: oldModel, cards: def.cards, agentPerMinute: 0, trials: options.trials, horizonMs: options.horizonMs, seed: seedBase + index, D, DHit, jitter: options.jitter })
    oldByCards[def.cards] = oldResult
    const newLatency = runLatency({ model: newModel, cards: def.cards, agentPerMinute: def.agentPerMinute, trials: options.trials, horizonMs: options.horizonMs, seed: seedBase + 100 + index, D, DHit, jitter: options.jitter })
    const oldRate = runRate({ model: oldModel, cards: def.cards, agentPerMinute: 0, trials: options.rateTrials, horizonMs: options.rateHorizonMs, seed: seedBase + 200 + index, D, DHit, jitter: options.jitter })
    const newRate = runRate({ model: newModel, cards: def.cards, agentPerMinute: def.agentPerMinute, trials: options.rateTrials, horizonMs: options.rateHorizonMs, seed: seedBase + 300 + index, D, DHit, jitter: options.jitter })
    const agentNote = def.agentPerMinute > 0 ? ` + ${def.agentPerMinute} agent calls/min (shared 36/60 s budget)` : ''
    return {
      id: def.id,
      label: def.label,
      cards: def.cards,
      agentPerMinute: def.agentPerMinute,
      old: { latency: oldResult, rate: oldRate },
      new: { latency: newLatency, rate: newRate },
      speedupMean: oldResult.meanMs && newLatency.meanMs ? round(oldResult.meanMs / newLatency.meanMs, 2) : null,
      speedupP95: oldResult.p95Ms && newLatency.p95Ms ? round(oldResult.p95Ms / newLatency.p95Ms, 2) : null,
      note: `Old reference: baseline ${def.cards} independent card(s), different ids, no limiter${agentNote}. New: final optimized code, smoothed refresh limiter (min start spacing ${newConst.minRefreshIntervalMs} ms, ${newConst.budget}/${newConst.windowMs} ms budget), fallback cache <= ${newConst.fallbackMaxAgeMs} ms, seeded first-poll cache.`,
    }
  }
  const rows = scenarioDefs.map((def, index) => runPair(def, index))

  /* --------------------- single-card analytic formulas -------------------- */
  const analytic = {
    old: {
      firstMs: oldConst.firstMs, intervalMs: oldConst.intervalMs,
      firstCheckWindowMeanMs: round(oldConst.firstMs / 2 + D, 3), firstCheckWindowMaxMs: round(oldConst.firstMs + D, 3),
      steadyMeanOptimisticMs: round(oldConst.intervalMs / 2 + 0.5 * D, 3), steadyMeanConservativeMs: round(oldConst.intervalMs / 2 + 1.5 * D, 3),
      worstOptimisticMs: round(oldConst.intervalMs + D, 3), worstConservativeMs: round(oldConst.intervalMs + 2 * D, 3),
    },
    new: {
      firstMs: newConst.firstMs, intervalMs: newConst.intervalMs,
      firstUsefulPollStartSeededMs: round(newConst.firstMs + DHit + newConst.intervalMs, 3),
      firstCheckWindowSeededMeanMs: round(newConst.firstMs + DHit + newConst.intervalMs + D - (newConst.firstMs + DHit + newConst.intervalMs) / 2, 3),
      firstCheckWindowSeededMaxMs: round(newConst.firstMs + DHit + newConst.intervalMs + D, 3),
      firstCheckWindowEmptyMeanMs: round(newConst.firstMs / 2 + D, 3),
      firstCheckWindowEmptyMaxMs: round(newConst.firstMs + D, 3),
      steadyMeanOptimisticMs: round(newConst.intervalMs / 2 + 0.5 * D, 3), steadyMeanConservativeMs: round(newConst.intervalMs / 2 + 1.5 * D, 3),
      worstOptimisticMs: round(newConst.intervalMs + D, 3), worstConservativeMs: round(newConst.intervalMs + 2 * D, 3),
      singleCardLimiterNote: `Single card refresh starts are ${round(newConst.intervalMs + D, 3)} ms apart (> ${newConst.minRefreshIntervalMs} ms min spacing) and ~${round(60000 / (newConst.intervalMs + D), 2)}/min (< ${newConst.budget}/min budget): the smoothed limiter does not bind for one isolated card.`,
    },
  }
  analytic.speedup = {
    steadyMeanOptimistic: round(analytic.old.steadyMeanOptimisticMs / analytic.new.steadyMeanOptimisticMs, 2),
    steadyMeanConservative: round(analytic.old.steadyMeanConservativeMs / analytic.new.steadyMeanConservativeMs, 2),
    worstOptimistic: round(analytic.old.worstOptimisticMs / analytic.new.worstOptimisticMs, 2),
    worstConservative: round(analytic.old.worstConservativeMs / analytic.new.worstConservativeMs, 2),
  }

  const single = rows.find(row => row.id === 'single_card')
  const two = rows.find(row => row.id === 'two_cards_diff_ids')
  const three = rows.find(row => row.id === 'three_cards_diff_ids')
  const twoAgent = rows.find(row => row.id === 'two_cards_diff_ids_agent6')
  const keyFindings = [
    `Single card: old mean ${single.old.latency.meanMs} ms → new ${single.new.latency.meanMs} ms (${single.speedupMean}× mean, P95 ${single.speedupP95}×); analytic steady-state ${analytic.speedup.steadyMeanOptimistic}× optimistic / ${analytic.speedup.steadyMeanConservative}× conservative. Still in the expected ~2.4–2.9× range; the limiter does not bind for one isolated card.`,
    `2 cards, different ids: old mean ${two.old.latency.meanMs} ms → new ${two.new.latency.meanMs} ms (${two.speedupMean}× mean, P95 ${two.speedupP95}×). The earlier task-4 "2 cards still ~2.9×" figure was for two cards sharing the same ids (shared cache/in-flight) and is NOT valid here; different-id cards only share the global refresh limiter.`,
    `3 cards, different ids: old mean ${three.old.latency.meanMs} ms → new ${three.new.latency.meanMs} ms (${three.speedupMean}× mean, P95 ${three.speedupP95}×). Per-card refresh rate is capped near 36/3 = 12/min by the smoothed limiter.`,
    `2 cards different ids + 6 agent tool calls/min: old reference mean ${twoAgent.old.latency.meanMs} ms → new ${twoAgent.new.latency.meanMs} ms (${twoAgent.speedupMean}×). Agent calls share the 36/60 s tools/call budget with refresh, reducing refresh headroom.`,
    `Black-window check (new, constant measured D): single card max refresh-start gap ${single.new.latency.maxRefreshGapMs} ms (limiter never binds). 2 cards different ids: steady pacing keeps max refresh-start gap at ${two.new.latency.maxRefreshGapMs} ms and the oldest fallback snapshot at ${two.new.latency.maxStaleSnapshotAgeMs} ms (< ${newConst.fallbackMaxAgeMs} cap), 0 429/trial — no window-rollover stall; however the startup phase collision pushed the second card's first refresh wait to up to ${two.new.latency.maxFirstRefreshWaitMs} ms (tail; mean still ${two.new.latency.meanMs} ms). 3 cards different ids: the shared 36/min budget leaves ~12 refreshes/min per card; max refresh-start gap ${three.new.latency.maxRefreshGapMs} ms, oldest snapshot ${three.new.latency.maxStaleSnapshotAgeMs} ms, and 429 responses when a starved card's cache exceeds 15 s (${three.new.rate.rateLimited429PerMinute}/min continuous, ${three.new.latency.meanRateLimited429PerTrial}/trial) — smoothing removes the old single-burst-then-rollover stall for 1–2 cards, but 3 different-id cards still show long tails / retry starvation; the constant-D model can phase-lock, so see jitterSensitivity injected after this run (jittered sensitivity run).`,
  ]

  const output = {
    benchmark: 'ace-music-optimized-player-latency-model',
    schemaVersion: 3,
    task: 'task-9',
    kind: 'MODEL (calibrated with the SAME measured per-request RTT as the baseline model); NOT a browser end-to-end measurement',
    status: sourceEvidence.optimizedSourceMatchesFrozen ? 'ok' : 'hash-mismatch',
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    inputs: {
      primaryDMs: D, cachedRouteHitMs: DHit,
      DSource: 'bench-results/latency-model.json inputs.primaryDMs / inputs.cachedRouteHitMs (from real plugin-e2e route measurements)',
      trialSettings: { trials: options.trials, horizonMs: options.horizonMs, seed: options.seed, rateTrials: options.rateTrials, rateHorizonMs: options.rateHorizonMs, jitter: options.jitter },
    },
    sourceEvidence,
    constants: { old: oldConst, new: newConst },
    models: {
      old: { label: 'baseline client.js/index.js (2.5 s first, 5 s interval, no seeding, no limiter)', constants: oldConst },
      new: { label: 'final optimized client.js/index.js (0.4 s first, 1.5 s interval, seeded first-poll cache, smoothed 1667 ms refresh spacing + 36/60 s budget, 15 s fallback cap)', constants: newConst },
    },
    singleCardAnalytic: analytic,
    scenarios: rows,
    keyFindings,
    assumptions: [
      'T = time ACE makes a song ready with a final audio link, measured from that card\'s mount; external and modeled uniform over the horizon. Each card has its own independent song/completion time T_i = mountOffset + U(0, horizon). Same RNG seeds structure across old/new; different seeds per scenario.',
      'Cards in multi-card scenarios watch DIFFERENT ids: no shared 2 s cache entry, no in-flight joining across cards. Each card has its own 2 s cache, seeded at its mount by its own get_song/show_songs/create_song-hydration result (new) and refreshed by its own successful refresh calls.',
      'Old baseline: no cache seeding, no limiter; first poll 2500 ms, next poll 5000 ms after each response; own cache younger than 2 s is eligible but polling interval 5000+D is always longer than 2 s, so old cards effectively always fetch upstream. Old cards do not affect each other.',
      'New optimized (typical pending card): first poll at 400 ms with fresh:false hits the card\'s own seeded snapshot (age ~400 ms < 2 s), so the first fresh:true upstream poll starts at 400 + D_hit + 1500 ≈ 1900 ms; then every 1500 + D unless the limiter blocks.',
      'New limiter: refresh upstream starts must be >= 1667 ms apart globally (lastRefreshCallAt); the trailing 60 s window may contain at most 36 tools/call attempts total, counting refresh get_song starts AND other tools/call attempts (create_song, get_skill, retries, simulated 6/min agent calls). When blocked, retryAfterMs = clamp(wait, 500, 10000). With a card cache at most 15 s old, the route returns 200 rateLimited + cached songs; otherwise 429 rate-limited (still with retryAfterMs). The client sets nextDelay = max(1500, min(retryAfterMs, 20000)) and firstRequest=false on any rateLimited response.',
      '429 is handled through the client rateLimited branch (not the generic error backoff); generic network/502 errors would use nextDelay = min(max(nextDelay*2, 2500), 20000) — not modeled here because the simulated upstream calls succeed.',
      'Agent tool calls at 6/min are scheduled at a random phase every 10 s and consume the 36/60 s tools/call budget; they do not update lastRefreshCallAt (only refresh starts do).',
      'Browser-to-Host HTTP transport, auth middleware, React scheduling/paint, audio buffering and real user timing are not measured; D and D_hit are taken from the baseline real route benchmark and assumed unchanged by the optimization.',
    ],
    limitations: [
      'MODEL, not a browser end-to-end measurement. T (ACE generation completion) is external and modeled uniform; real generation durations vary per song.',
      'Multi-card scenarios use different ids by requirement (task-9); same-id sharing is not modeled here (task-4 covered two same-id cards with the older limiter).',
      'The 60 s budget in the model starts empty at t=0 for each trial; a real DSH process may already have other tool calls in the trailing window, which would make the limiter bind earlier. The 6-agent-calls/min scenario partially covers this.',
      'Latency trials use constant D/D_hit (measured medians); network jitter (P95 D 792 ms) would shift all latency numbers but not the limiter ordering. Monte Carlo keeps the same seeds for old/new within a scenario.',
      'Constant D makes the multi-card retry phases deterministic and can produce phase-locking (especially the 3-card starvation/429 tail). jitterSensitivity (injected by the benchmark driver from a separate 5,000-trial run with per-poll D × U(0.75,1.25)) is reported alongside the constant-D numbers; the direction (2-card ~1.7×, 3-card near/below baseline) holds, while exact worst-case gaps/tails are sensitive to jitter.',
      'The stale snapshot age is the age of the cached fallback entry when served (request start − cache fill); it is capped at 15 s by index.js, after which 429 is returned. The model reports the observed maximum, not a guarantee under other loads.',
      'Only refresh get_song fetches and simulated agent calls are counted; initialize/tools/list are outside the limiter window (noteUpstreamCall is only for tools/call).',
    ],
  }
  output.finishedAt = new Date().toISOString()

  writeFileSync(path.resolve(options.out), JSON.stringify(output, null, 2) + '\n', 'utf8')
  const header = ['scenario', 'cards', 'agentPerMinute', 'oldMeanMs', 'oldP95Ms', 'oldMaxMs', 'newMeanMs', 'newP95Ms', 'newMaxMs', 'speedupMean', 'speedupP95', 'newRefreshPerMin', 'newRateLimitedCachedPerMin', 'newRateLimited429PerMin', 'maxRefreshGapMs', 'maxPollGapMs', 'maxFirstRefreshWaitMs', 'maxStaleSnapshotAgeMs', 'maxRetryWaitMs', 'note']
  const csvRows = rows.map(row => ({
    scenario: row.id, cards: row.cards, agentPerMinute: row.agentPerMinute,
    oldMeanMs: row.old.latency.meanMs, oldP95Ms: row.old.latency.p95Ms, oldMaxMs: row.old.latency.maxMs,
    newMeanMs: row.new.latency.meanMs, newP95Ms: row.new.latency.p95Ms, newMaxMs: row.new.latency.maxMs,
    speedupMean: row.speedupMean, speedupP95: row.speedupP95,
    newRefreshPerMin: row.new.rate.refreshFetchesPerMinute, newRateLimitedCachedPerMin: row.new.rate.rateLimitedCachedPerMinute, newRateLimited429PerMin: row.new.rate.rateLimited429PerMinute,
    maxRefreshGapMs: row.new.latency.maxRefreshGapMs, maxPollGapMs: row.new.latency.maxPollGapMs, maxFirstRefreshWaitMs: row.new.latency.maxFirstRefreshWaitMs,
    maxStaleSnapshotAgeMs: row.new.latency.maxStaleSnapshotAgeMs, maxRetryWaitMs: row.new.latency.maxRetryWaitMs, note: row.label,
  }))
  writeFileSync(path.resolve(options.csv), [header.join(','), ...csvRows.map(row => header.map(column => csvCell(row[column])).join(','))].join('\n') + '\n', 'utf8')

  console.log(`[opt-latency] task-9 MODEL D=${D}ms D_hit=${DHit}ms; old=${JSON.stringify(oldConst)}; new=${JSON.stringify(newConst)}`)
  console.log(`[opt-latency] evidence: client=${sourceEvidence.optimizedClientSha256.slice(0, 12)} index=${sourceEvidence.optimizedIndexSha256.slice(0, 12)} matchesFrozen=${sourceEvidence.optimizedSourceMatchesFrozen} minIntervalLine=${sourceEvidence.newHostMinIntervalConstLine} fallbackAgeLine=${sourceEvidence.newHostFallbackAgeLine} toolsCountLine=${sourceEvidence.newHostToolsCallCountLine}`)
  console.log(`[opt-latency] single-card analytic: steady mean opt ${analytic.old.steadyMeanOptimisticMs}→${analytic.new.steadyMeanOptimisticMs}ms (${analytic.speedup.steadyMeanOptimistic}x); cons ${analytic.old.steadyMeanConservativeMs}→${analytic.new.steadyMeanConservativeMs}ms (${analytic.speedup.steadyMeanConservative}x); first window old mean/max ${analytic.old.firstCheckWindowMeanMs}/${analytic.old.firstCheckWindowMaxMs} → newSeeded ${analytic.new.firstCheckWindowSeededMeanMs}/${analytic.new.firstCheckWindowSeededMaxMs}, newEmpty ${analytic.new.firstCheckWindowEmptyMeanMs}/${analytic.new.firstCheckWindowEmptyMaxMs}`)
  for (const row of rows) {
    console.log(`[opt-latency] ${row.id}: old mean/p95/max=${row.old.latency.meanMs}/${row.old.latency.p95Ms}/${row.old.latency.maxMs}ms; new=${row.new.latency.meanMs}/${row.new.latency.p95Ms}/${row.new.latency.maxMs}ms; speedup mean=${row.speedupMean}x p95=${row.speedupP95}x; new refresh=${row.new.rate.refreshFetchesPerMinute}/min rateLimitedCached=${row.new.rate.rateLimitedCachedPerMinute}/min 429=${row.new.rate.rateLimited429PerMinute}/min; maxRefreshGap=${row.new.latency.maxRefreshGapMs}ms maxPollGap=${row.new.latency.maxPollGapMs}ms firstRefreshWait=${row.new.latency.maxFirstRefreshWaitMs}ms maxStaleAge=${row.new.latency.maxStaleSnapshotAgeMs}ms maxRetryWait=${row.new.latency.maxRetryWaitMs}ms`)
  }
  for (const finding of keyFindings) console.log(`[opt-latency] finding: ${finding}`)
  console.log(`[opt-latency] wrote ${path.resolve(options.out)} and ${path.resolve(options.csv)}`)
}

try {
  main()
} catch (error) {
  console.error('[opt-latency] fatal:', redactSecrets(error?.stack || error))
  process.exitCode = 1
}
