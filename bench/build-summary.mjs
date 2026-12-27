#!/usr/bin/env node
/**
 * Aggregate the measured baselines into bench-results/baseline-summary.json.
 *
 * Reads the detailed result files (never credentials) and produces one compact
 * summary with: headline numbers, how each number was measured, the file
 * inventory with SHA-256 hashes, reproduction commands and limitations.
 *
 * Usage:
 *   node bench/build-summary.mjs
 */
import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { round } from './lib/stats.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = 'bench-results/baseline-summary.json'

function readJson(relativePath) {
  const full = path.join(REPO_ROOT, relativePath)
  if (!existsSync(full)) return null
  return JSON.parse(readFileSync(full, 'utf8').replace(/^\uFEFF/, ''))
}

function pick(summary) {
  if (!summary) return null
  return {
    n: summary.n,
    medianMs: summary.median,
    p95Ms: summary.p95,
    p95LinearMs: summary.p95Linear,
    minMs: summary.min,
    maxMs: summary.max,
    meanMs: summary.mean,
    stdevMs: summary.stdev,
  }
}

function sha256File(full) {
  return createHash('sha256').update(readFileSync(full)).digest('hex')
}

function inventory(dirRelative) {
  const full = path.join(REPO_ROOT, dirRelative)
  if (!existsSync(full)) return []
  const files = []
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const entryFull = path.join(current, entry.name)
      if (entry.isDirectory()) { walk(entryFull); continue }
      const relative = path.relative(REPO_ROOT, entryFull).split(path.sep).join('/')
      const stat = statSync(entryFull)
      files.push({ path: relative, bytes: stat.size, sha256: sha256File(entryFull) })
    }
  }
  walk(full)
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

function main() {
  const generatedAt = new Date().toISOString()
  const baselineMeta = readJson('bench-results/baseline/metadata.json')
  const live = readJson('bench-results/baseline-live.json')
  const plugin = readJson('bench-results/plugin-e2e.json')
  const local = readJson('bench-results/baseline-local.json')
  const latency = readJson('bench-results/latency-model.json')
  let currentHead = null
  let trackedChanges = []
  try {
    currentHead = execSync('git rev-parse HEAD', { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
    trackedChanges = execSync('git status --porcelain --untracked-files=no', { cwd: REPO_ROOT, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean)
  } catch {}

  const missing = []
  if (!baselineMeta) missing.push('bench-results/baseline/metadata.json')
  if (!live) missing.push('bench-results/baseline-live.json')
  if (!plugin) missing.push('bench-results/plugin-e2e.json')
  if (!local) missing.push('bench-results/baseline-local.json')
  if (!latency) missing.push('bench-results/latency-model.json')

  const fresh = live?.results?.freshSession
  const reused = live?.results?.reusedSession
  const coldStarts = plugin?.coldStarts?.filter(item => item.ok) ?? []
  const coldMs = coldStarts.map(item => item.ms)
  let coldSummary = null
  if (coldMs.length > 0) {
    const sorted = [...coldMs].sort((a, b) => a - b)
    coldSummary = {
      n: coldMs.length,
      medianMs: round((sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2, 3),
      minMs: sorted[0],
      maxMs: sorted[sorted.length - 1],
      samplesMs: coldMs,
    }
  }
  const invalid = plugin?.routeLocalReject?.invalidIds?.summary
  const wrongMethod = plugin?.routeLocalReject?.wrongMethod?.summary
  const routeFresh = plugin?.routeFreshVsCache?.freshUpstreamMiss?.summary
  const routeHit = plugin?.routeFreshVsCache?.cacheHit?.summary

  const summary = {
    benchmark: 'ace-music-connector-performance-baseline',
    schemaVersion: 1,
    status: missing.length === 0 && live?.status === 'ok' && plugin?.status === 'ok' && local?.status === 'ok' && latency?.status === 'ok' ? 'ok' : 'partial',
    generatedAt,
    baseline: {
      gitHead: baselineMeta?.gitHead ?? null,
      currentGitHead: currentHead,
      packageVersion: baselineMeta?.packageVersion ?? null,
      branch: baselineMeta?.branch ?? null,
      capturedAt: baselineMeta?.capturedAt ?? null,
      indexJsSha256: baselineMeta?.files?.find(file => file.path === 'index.js')?.sha256 ?? null,
      clientJsSha256: baselineMeta?.files?.find(file => file.path === 'client.js')?.sha256 ?? null,
      snapshotIndexSha256: existsSync(path.join(REPO_ROOT, 'bench-results/baseline/index.js')) ? sha256File(path.join(REPO_ROOT, 'bench-results/baseline/index.js')) : null,
      snapshotClientSha256: existsSync(path.join(REPO_ROOT, 'bench-results/baseline/client.js')) ? sha256File(path.join(REPO_ROOT, 'bench-results/baseline/client.js')) : null,
      trackedSourcesUnchanged: baselineMeta?.worktreeDirty === false,
      trackedChangesNow: trackedChanges,
      trackedSourcesUnchangedNow: trackedChanges.length === 0,
      note: 'Only bench/ and bench-results/ were added; index.js, client.js, test/, package.json, README and cordis.patch.yml were not modified.',
    },
    labels: {
      live: 'MEASURED — real network to https://acemusic.ai/mcp with the real DSH credential; every POST has a 30 s timeout; serial.',
      plugin: 'MEASURED — real baseline plugin code (index.js@HEAD) imported read-only, real network, real credential file, minimal fake DSH ctx; refresh-route handler invoked in-process (no DSH HTTP/auth/browser layer).',
      local: 'MEASURED — single-process Node.js local operations; pure functions extracted verbatim from index.js@HEAD; publish/credential-read as exact-operation equivalents.',
      latencyModel: 'MODEL — calibrated with the measured per-request route latency D; not a browser end-to-end measurement. T (ACE generation completion time) is external and modeled as uniform.',
    },
    headline: {
      live: fresh ? {
        freshSession: {
          initializeMs: pick(fresh.initialize.summary),
          notificationsInitializedMs: pick(fresh.notificationsInitialized.summary),
          toolsListMs: pick(fresh.toolsList.summary),
          getSongMs: pick(fresh.getSong.summary),
          roundTotalMs: pick(fresh.roundTotal.summary),
          initializePlusListMs: pick(fresh.initializePlusList.summary),
        },
        reusedSession: reused ? {
          toolsListMs: pick(reused.toolsList.summary),
          getSongMs: pick(reused.getSong.summary),
        } : null,
        samples: {
          freshRounds: fresh.successfulRounds,
          freshAttempts: fresh.attemptedRounds,
          freshFailures: fresh.failedRounds,
          reusedPlannedPerPhase: reused?.requestedPerPhase ?? null,
          failuresTotal: live.failureCount,
        },
        responseShape: {
          contentType: fresh.toolsList.exampleHeaders?.contentTypeKind ?? null,
          toolsCount: fresh.toolNames?.length ?? null,
          toolsListBytes: [...new Set(fresh.toolsList.bytes)],
          getSongBytes: [...new Set(fresh.getSong.bytes)],
          sessionIdHeaderPresentEveryInitialize: fresh.initialize.sessionIdPresentEveryCall,
          serverInfo: fresh.initialize.serverInfo,
          protocolVersion: fresh.initialize.protocolVersion,
        },
        song: fresh.getSong.observation,
      } : null,
      plugin: plugin ? {
        coldStartApplyToConnectedMs: coldSummary,
        toolGetSongMs: pick(plugin.toolGetSong?.summary),
        routeFreshUpstreamMs: pick(routeFresh),
        routeCacheHitMs: pick(routeHit),
        routeCacheHitSavingMs: plugin.routeFreshVsCache?.medianHitSavingMs ?? null,
        routeCacheTtlMsInSource: plugin.routeFreshVsCache?.cacheTtlMsInSource ?? null,
        routeInvalidIds400Ms: pick(invalid),
        routeWrongMethod405Ms: pick(wrongMethod),
        credentialReadRecordMs: pick(plugin.credentialReads?.summaryMs),
        registeredTools: plugin.connected?.tools?.length ?? null,
        upstreamTools: plugin.connected?.upstreamTools ?? null,
        routeAuth: plugin.connected?.route?.auth ?? null,
        observedReadyWithFinalAudio: plugin.routeFreshVsCache?.observedReadyWithFinalAudio ?? null,
        observedStatusFile: plugin.statusFile ? { exists: plugin.statusFile.exists, bytes: plugin.statusFile.bytes, status: plugin.statusFile.status, hasTokenLikeKeys: plugin.statusFile.hasTokenLikeKeys } : null,
        fetchCallsTotal: plugin.fetchLog?.total ?? null,
        fetchCallsByUrl: plugin.fetchLog?.byUrl ?? null,
      } : null,
      local: local ? {
        credentialReadRecordMs: pick(local.measurements?.credential?.readRecordEquivalent?.summary),
        credentialRawFileReadMs: pick(local.measurements?.credential?.rawFileReadOnly?.summary),
        credentialYamlExtractOnlyMs: pick(local.measurements?.credential?.yamlRecordExtractOnly?.summary),
        normalizeResultMs: pick(local.measurements?.normalize?.normalizeResult?.summary),
        decodeJsonMs: pick(local.measurements?.decode?.realCodeJson?.summary),
        decodeSyntheticSseMs: pick(local.measurements?.decode?.realCodeSyntheticSse?.summary),
        jsonParseGetSongBodyMs: pick(local.measurements?.serialization?.jsonParseRealGetSongBody?.summary),
        jsonStringifyStateMs: null,
        publishEquivalentMs: pick(local.measurements?.publish?.equivalent?.summary),
        publishStateBytes: local.measurements?.publish?.stateJsonBytes ?? null,
        toolExecuteLocalPostProcessingMs: pick(local.measurements?.toolExecuteLocalOnly?.equivalent?.summary),
        baselineSourceMatches: local.baselineSource?.matchesBaselineSnapshot ?? null,
        payloadBytes: local.measurements?.serialization?.payloadBytes ?? null,
        songCountInPayload: local.capture?.songCount ?? null,
        localShareOfReferenceRpcPercent: local.localShareOfReferenceRpc ? {
          credentialReadRecord: local.localShareOfReferenceRpc.credentialReadRecordSharePercent,
          normalizeResult: local.localShareOfReferenceRpc.normalizeResultSharePercent,
          publishEquivalent: local.localShareOfReferenceRpc.publishEquivalentSharePercent,
          decodeJson: local.localShareOfReferenceRpc.decodeJsonSharePercent,
          jsonParse: local.localShareOfReferenceRpc.jsonParseSharePercent,
          referenceRpcMedianMs: local.localShareOfReferenceRpc.referenceRpcMedianMs,
        } : null,
      } : null,
      latencyModel: latency ? {
        kind: latency.kind,
        primaryDMs: latency.inputs?.primaryDMs ?? null,
        cachedRouteHitMs: latency.inputs?.cachedRouteHitMs ?? null,
        singleCard: {
          optimisticMeanMs: latency.worstCaseEnvelope?.singleCardOptimistic?.averageMs ?? null,
          conservativeMeanMs: latency.worstCaseEnvelope?.singleCardConservative?.averageMs ?? null,
          optimisticWorstMs: latency.worstCaseEnvelope?.singleCardOptimistic?.maxMs ?? null,
          conservativeWorstMs: latency.worstCaseEnvelope?.singleCardConservative?.maxMs ?? null,
          monteCarloOptimistic: latency.monteCarlo?.singleCardOptimistic ? { meanMs: latency.monteCarlo.singleCardOptimistic.summary.mean, p50Ms: latency.monteCarlo.singleCardOptimistic.summary.median, p95Ms: latency.monteCarlo.singleCardOptimistic.p95, maxMs: latency.monteCarlo.singleCardOptimistic.summary.max } : null,
          monteCarloConservative: latency.monteCarlo?.singleCardConservative ? { meanMs: latency.monteCarlo.singleCardConservative.summary.mean, p50Ms: latency.monteCarlo.singleCardConservative.summary.median, p95Ms: latency.monteCarlo.singleCardConservative.p95, maxMs: latency.monteCarlo.singleCardConservative.summary.max } : null,
        },
        twoCards: {
          optimistic: latency.monteCarlo?.twoCardsOptimistic ? { meanMs: latency.monteCarlo.twoCardsOptimistic.summary.mean, p95Ms: latency.monteCarlo.twoCardsOptimistic.p95, maxMs: latency.monteCarlo.twoCardsOptimistic.summary.max, playerCacheHitRate: latency.monteCarlo.twoCardsOptimistic.playerCacheHitRate } : null,
          conservative: latency.monteCarlo?.twoCardsConservative ? { meanMs: latency.monteCarlo.twoCardsConservative.summary.mean, p95Ms: latency.monteCarlo.twoCardsConservative.p95, maxMs: latency.monteCarlo.twoCardsConservative.summary.max, playerCacheHitRate: latency.monteCarlo.twoCardsConservative.playerCacheHitRate } : null,
        },
        staleCacheScenario: latency.analyticalScenarios?.find(item => item.scenario === 'cache_hit_stale_snapshot') ?? null,
        firstCheckWindow: latency.analyticalScenarios?.find(item => item.scenario === 'completion_before_first_check') ?? null,
        errorBackoffTable: latency.analyticalScenarios?.find(item => item.scenario === 'polling_error_backoff')?.backoffTable ?? null,
      } : null,
      irreducible: {
        perRequestMedianMs: reused?.getSong?.summary?.median ?? fresh?.getSong?.summary?.median ?? null,
        perRequestP95Ms: reused?.getSong?.summary?.p95 ?? fresh?.getSong?.summary?.p95 ?? null,
        freshGetSongMedianMs: fresh?.getSong?.summary?.median ?? null,
        reusedGetSongMedianMs: reused?.getSong?.summary?.median ?? null,
        routeFreshMedianMs: routeFresh?.median ?? null,
        note: 'These are upstream network + server round-trip components that a connector-side optimization cannot remove. The measured get_song tails (p95 0.85–1.09 s, max 1.26–1.93 s) and tools/list tails dominate any local overhead measured here.',
      },
    },
    files: {
      bench: inventory('bench'),
      benchResults: inventory('bench-results'),
      inventoryNote: 'bench-results/baseline-summary.json is the file being written and is therefore not listed in its own inventory; all other result, CSV and snapshot files are listed with sizes and SHA-256.',
    },
    reproduce: [
      'cd "<repo>"',
      'node bench/live-bench.mjs --n=20 --reused-n=20 --warmup=1            # real network; needs a valid ACE Music grant; 30 s POST timeout; never refreshes the token',
      'node bench/plugin-e2e-bench.mjs                                      # real plugin + real network + real credential file, fake ctx, in-process route',
      'node bench/local-bench.mjs                                           # local overhead; one read-only get_song capture',
      'node bench/latency-model.mjs                                         # model calibrated from the result files above',
      'node bench/build-summary.mjs                                         # rebuilds bench-results/baseline-summary.json + file inventory',
      '# or: node bench/run-all.mjs  (all four in order, then this summary)',
    ],
    limitations: [
      'ACE Music song generation time is external and not measured here; the latency model conditions on a completion time T. No create_song/upload/write tool was called.',
      'Network RTT and upstream server processing are irreducible for fresh data. The measured per-request median (~0.37–0.43 s) and P95 (~0.85–1.09 s) set the floor for any implementation that still fetches a fresh snapshot from ACE.',
      'Live and plugin runs were sequential on one Windows machine in one time window (see timestamps). Upstream latency varied 3–4× between calls (e.g. tools/list 0.38–3.84 s); medians and P95 are reported with min/max, and sample counts are 20 per phase.',
      'The latency numbers are model outputs, not browser-measured end-to-end timings; browser HTTP transport, React scheduling/paint, audio buffering and DSH webServer auth are not included.',
      'The plugin benchmark uses a fake DSH ctx whose readRecord-equivalent reads the YAML file on every call; DSH\'s real credentials service may cache, so the real credential-read overhead could be lower. publish() is an exact-operation equivalent in an isolated temp dir.',
      'Upstream returned application/json (not SSE) and no mcp-session-id header in all observed calls; SSE decode cost was measured on a synthetic SSE body wrapping the real payload.',
      'tools/list returned 10 upstream tools (including show_songs, which the connector replaces); registered DSH tools are 12 (9 upstream passthrough + 3 static).',
    ],
    sourceResults: {
      live: 'bench-results/baseline-live.json',
      plugin: 'bench-results/plugin-e2e.json',
      local: 'bench-results/baseline-local.json',
      latencyModel: 'bench-results/latency-model.json',
      baselineSnapshot: 'bench-results/baseline/',
      liveCsv: 'bench-results/baseline-live-samples.csv',
      pluginCsv: 'bench-results/plugin-e2e-samples.csv',
      localCsv: 'bench-results/baseline-local.csv',
      latencyCsv: 'bench-results/latency-model.csv',
    },
    missing,
  }

  // jsonStringifyStateMs is measured in local-bench under serialization; expose it in the headline as well.
  if (summary.headline.local && local?.measurements?.serialization?.jsonStringifyState) {
    summary.headline.local.jsonStringifyStateMs = pick(local.measurements.serialization.jsonStringifyState.summary)
  }

  const text = JSON.stringify(summary, null, 2) + '\n'
  writeFileSync(path.join(REPO_ROOT, OUT), text, 'utf8')
  console.log(`[summary] status=${summary.status} missing=${missing.length} wrote ${OUT}`)
  if (missing.length > 0) console.log(`[summary] missing: ${missing.join(', ')}`)
  console.log(`[summary] live heads: init=${fresh?.initialize?.summary?.median}ms list=${fresh?.toolsList?.summary?.median}ms get_song=${fresh?.getSong?.summary?.median}ms reused_get_song=${reused?.getSong?.summary?.median}ms`)
  console.log(`[summary] plugin: cold=${coldSummary?.medianMs}ms tool_get_song=${plugin?.toolGetSong?.summary?.median}ms route_fresh=${routeFresh?.median}ms route_hit=${routeHit?.median}ms`)
  console.log(`[summary] local: normalize=${local?.measurements?.normalize?.normalizeResult?.summary?.median}ms publish=${local?.measurements?.publish?.equivalent?.summary?.median}ms readRecord=${local?.measurements?.credential?.readRecordEquivalent?.summary?.median}ms`)
  if (latency) console.log(`[summary] model: single-card mean optimistic=${summary.headline.latencyModel.singleCard.optimisticMeanMs}ms conservative=${summary.headline.latencyModel.singleCard.conservativeMeanMs}ms`)
  process.exitCode = summary.status === 'ok' ? 0 : 2
}

main()
