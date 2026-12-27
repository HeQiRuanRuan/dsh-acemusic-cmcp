#!/usr/bin/env node
/**
 * Real-network baseline for the ACE Music connector (read-only).
 *
 * Measures, serially and against the real https://acemusic.ai/mcp endpoint:
 *   • fresh session: initialize → notifications/initialized → tools/list → get_song
 *   • reused session: tools/list → get_song
 *
 * Every POST has a 30 s timeout. Nothing here creates or uploads songs, and no
 * credential value is ever printed or written. The open session is left for
 * the upstream to expire (no DELETE/close is required by the MCP spec).
 *
 * Usage:
 *   node bench/live-bench.mjs
 *   node bench/live-bench.mjs --n=20 --reused-n=20 --ids=so_... --out=bench-results/baseline-live.json
 *
 * Env:
 *   ACE_MUSIC_CREDENTIALS_FILE   override the DSH credential file path
 *   ACE_MUSIC_ACCESS_TOKEN       use this token instead of reading the file
 *   ACE_MUSIC_EXPIRES_AT         epoch ms for the env token (optional; no refresh)
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { availableParallelism, cpus, release, totalmem } from 'node:os'
import path from 'node:path'
import { loadAccess } from './lib/credentials.mjs'
import {
  ENDPOINT, McpBenchClient, PROTOCOL_VERSION, REQUEST_TIMEOUT_MS,
  sanitizeError,
} from './lib/mcp.mjs'
import { summarize } from './lib/stats.mjs'

const DEFAULT_SONG_ID = 'so_dd9999ccd8c54d78adbe2e5d'
const MIN_REMAINING_MS = 60_000

function parseArgs(argv) {
  const options = {
    n: 20,
    reusedN: 20,
    ids: [process.env.ACE_BENCH_SONG_ID || DEFAULT_SONG_ID],
    out: 'bench-results/baseline-live.json',
    csv: 'bench-results/baseline-live-samples.csv',
    warmup: 1,
    endpoint: ENDPOINT,
    timeoutMs: REQUEST_TIMEOUT_MS,
  }
  for (const arg of argv) {
    const match = /^--([^=]+)=(.*)$/.exec(arg)
    if (!match) continue
    const [, key, value] = match
    if (key === 'n') options.n = Number.isFinite(Number(value)) ? Math.max(1, Number(value)) : options.n
    else if (key === 'reused-n') options.reusedN = Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : options.reusedN
    else if (key === 'ids') options.ids = value.split(',').map(id => id.trim()).filter(Boolean)
    else if (key === 'out') options.out = value
    else if (key === 'csv') options.csv = value
    else if (key === 'warmup') options.warmup = Math.max(0, Number(value) || 0)
    else if (key === 'timeout-ms') options.timeoutMs = Math.max(1000, Number(value) || REQUEST_TIMEOUT_MS)
    else if (key === 'endpoint') options.endpoint = value
  }
  return options
}

/** Keep only safe, useful facts about a get_song result (never media URLs). */
function observeSongs(result, ids) {
  if (!result || typeof result !== 'object') return { isError: false, songs: [] }
  const structured = result.structuredContent && typeof result.structuredContent === 'object' ? result.structuredContent : null
  const rawSongs = Array.isArray(structured?.songs) ? structured.songs : []
  const links = result?._meta?.['acemusic/player']?.links && typeof result._meta['acemusic/player'].links === 'object'
    ? result._meta['acemusic/player'].links : {}
  const songs = rawSongs.map(song => {
    const link = song && typeof song.id === 'string' && links[song.id] && typeof links[song.id] === 'object' ? links[song.id] : {}
    const linkKinds = Object.keys(link).filter(key => typeof link[key] === 'string' && link[key] !== '')
    return {
      id: typeof song?.id === 'string' ? song.id : null,
      status: typeof song?.status === 'string' ? song.status : 'unknown',
      requested: ids.includes(song?.id),
      durationSec: typeof song?.duration_sec === 'number' ? song.duration_sec : null,
      linkKinds,
      hasMediaLink: linkKinds.includes('audio') || linkKinds.includes('live'),
    }
  })
  return {
    isError: result.isError === true,
    errorTextLength: result.isError === true ? JSON.stringify(result.content ?? '').length : 0,
    songCount: songs.length,
    songs,
    contentBlocks: Array.isArray(result.content) ? result.content.length : 0,
    instructionsPresent: typeof result.instructions === 'string',
  }
}

function toolNames(result) {
  const tools = Array.isArray(result?.tools) ? result.tools : []
  return tools.filter(tool => tool && typeof tool.name === 'string').map(tool => tool.name)
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function assertNoSecrets(serialized, secrets) {
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8 && serialized.includes(secret)) {
      throw new Error('Refusing to write benchmark output: a credential value would have been persisted.')
    }
  }
}

function writeOutputs(options, output, csvRows, secrets = []) {
  const outPath = path.resolve(options.out)
  mkdirSync(path.dirname(outPath), { recursive: true })
  const jsonText = JSON.stringify(output, null, 2) + '\n'
  const csvPath = path.resolve(options.csv)
  mkdirSync(path.dirname(csvPath), { recursive: true })
  const header = ['series', 'phase', 'round', 'attempt', 'ok', 'ms', 'bytes', 'contentType', 'status', 'errorType']
  const lines = [header.join(',')]
  for (const row of csvRows) lines.push(header.map(column => csvCell(row[column])).join(','))
  const csvText = lines.join('\n') + '\n'
  assertNoSecrets(jsonText + csvText, secrets)
  writeFileSync(outPath, jsonText, 'utf8')
  writeFileSync(csvPath, csvText, 'utf8')
  return { outPath, csvPath }
}

function printSummary(label, series) {
  for (const phase of ['initialize', 'notificationsInitialized', 'toolsList', 'getSong']) {
    if (series[phase]) {
      const s = series[phase].summary
      console.log(`  ${label} ${phase}: n=${s.n} median=${s.median}ms p95=${s.p95}ms (linear ${s.p95Linear}ms) min=${s.min}ms max=${s.max}ms`)
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const startedAt = new Date()
  const csvRows = []
  const failures = []
  const access = loadAccess()
  const secrets = [access?.token, access?.refreshToken].filter(Boolean)

  const output = {
    benchmark: 'ace-music-live-baseline',
    schemaVersion: 1,
    status: 'running',
    gitHead: null,
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      release: release(),
      cpuModel: cpus()[0]?.model ?? null,
      logicalCpus: cpus().length,
      availableParallelism: availableParallelism(),
      totalMemBytes: totalmem(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    target: {
      endpoint: options.endpoint,
      protocolVersion: PROTOCOL_VERSION,
      method: 'POST JSON-RPC over MCP Streamable HTTP; serial; fresh session per round; 30 s timeout per POST',
      timeoutMs: options.timeoutMs,
      songIds: options.ids,
      writesAttempted: false,
      refreshedToken: false,
    },
    credential: access ? {
      source: access.source,
      recordKind: access.recordKind,
      configuredScope: access.configuredScope,
      expiresAt: access.expiresAtIso,
      remainingMsAtStart: access.remainingMsAtStart,
      expired: access.expiresAt !== null && access.expiresAt <= Date.now(),
      validForRun: access.expiresAt === null || access.expiresAt - Date.now() > MIN_REMAINING_MS,
    } : null,
    method: {
      perCallTiming: 'performance.now() from just before fetch() to after the response body is read and the JSON-RPC message is decoded. initialize includes reading the mcp-session-id header; it excludes notifications/initialized (reported separately).',
      freshness: 'Fresh rounds each open a brand-new session (initialize without mcp-session-id, notifications/initialized, then tools/list and tools/call on that session). The reused series opens one session and reuses it.',
      stats: 'median = linear-interpolation median; p95 = nearest-rank P95; p95Linear = interpolated P95; min/max over successful calls only.',
      failures: 'Any thrown error (timeout, network, HTTP status, JSON-RPC error, isError tool result) is recorded with a redacted type/message and excluded from latency samples.',
    },
    results: {},
    failures,
  }

  if (!access) {
    output.status = 'failed'
    output.error = 'No ACE Music grant found in the DSH credential store or environment; nothing was measured.'
    output.finishedAt = new Date().toISOString()
    writeOutputs(options, output, csvRows, secrets)
    console.error(output.error)
    process.exitCode = 1
    return
  }
  if (output.credential.expired || !output.credential.validForRun) {
    output.status = 'aborted'
    output.error = `Access token expires at ${output.credential.expiresAt} (${Math.round((output.credential.remainingMsAtStart ?? 0) / 1000)} s left); refusing to run and refusing to refresh the token. Re-login in DSH or pass a fresh ACE_MUSIC_ACCESS_TOKEN.`
    output.finishedAt = new Date().toISOString()
    writeOutputs(options, output, csvRows, secrets)
    console.error(output.error)
    process.exitCode = 1
    return
  }

  console.log(`[bench] endpoint=${options.endpoint} ids=${options.ids.join(',')}`)
  console.log(`[bench] credential=${output.credential.source} remaining=${Math.round((output.credential.remainingMsAtStart ?? 0) / 1000)}s`)

  const newClient = () => new McpBenchClient({
    token: access.token,
    endpoint: options.endpoint,
    timeoutMs: options.timeoutMs,
  })

  /* ---------------------------- warmup ---------------------------- */
  const warmup = { attempts: [], tools: null, song: null }
  for (let i = 0; i < options.warmup; i += 1) {
    const client = newClient()
    const t0 = performance.now()
    try {
      const opened = await client.openFreshSession()
      const listed = await client.toolsList()
      const called = await client.getSong(options.ids)
      const observation = observeSongs(called.result, options.ids)
      warmup.attempts.push({
        ms: Math.round((performance.now() - t0) * 1000) / 1000,
        initializeMs: opened.initialize.ms,
        initializeHeaders: opened.initialize.headers,
        serverInfo: opened.initialize.serverInfo,
        protocolVersion: opened.initialize.protocolVersion,
        instructionsPresent: opened.initialize.instructionsPresent,
        toolsListBytes: listed.bytes,
        toolsListHeaders: listed.headers,
        toolCount: toolNames(listed.result).length,
        toolNames: toolNames(listed.result),
        getSongMs: called.ms,
        getSongHeaders: called.headers,
        getSongBytes: called.bytes,
        observation,
      })
      warmup.tools = toolNames(listed.result)
      warmup.song = observation
      console.log(`[warmup ${i + 1}/${options.warmup}] init=${opened.initialize.ms.toFixed(1)}ms tools=${listed.ms.toFixed(1)}ms get_song=${called.ms.toFixed(1)}ms tools=${warmup.tools.length} songs=${observation.songCount} status=${observation.songs.map(s => s.status).join('/') || 'none'}`)
    } catch (error) {
      const info = sanitizeError(error, secrets)
      warmup.attempts.push({ ok: false, error: info })
      failures.push({ series: 'warmup', attempt: i + 1, phase: error?.phase ?? null, ...info })
      console.error(`[warmup ${i + 1}/${options.warmup}] FAILED ${info.type}: ${info.message}`)
    }
  }
  output.warmup = warmup

  /* ------------------ fresh session rounds (20x) ------------------ */
  const freshSamples = { initialize: [], notificationsInitialized: [], toolsList: [], getSong: [], roundTotal: [], initPlusList: [] }
  const freshRounds = []
  const freshHeaders = { initialize: null, toolsList: null, getSong: null }
  const freshMeta = { initialize: [], toolsList: [], getSong: [] }
  let round = 0
  let freshFailures = 0
  const maxAttempts = options.n * 2
  console.log(`[bench] fresh-session rounds: target ${options.n} successful (max ${maxAttempts} attempts)`)
  while (freshSamples.initialize.length < options.n && round < maxAttempts) {
    round += 1
    const client = newClient()
    const roundStartedAt = performance.now()
    const detail = { round, attempt: true, ok: false }
    try {
      const opened = await client.openFreshSession()
      freshSamples.initialize.push(opened.initialize.ms)
      freshSamples.notificationsInitialized.push(opened.notificationsInitialized.ms)
      freshMeta.initialize.push({
        bytes: opened.initialize.bytes,
        contentType: opened.initialize.headers.contentTypeKind,
        sessionIdPresent: opened.initialize.headers.sessionIdPresent,
        serverInfo: opened.initialize.serverInfo,
        protocolVersion: opened.initialize.protocolVersion,
      })
      freshHeaders.initialize ??= opened.initialize.headers
      detail.initializeMs = opened.initialize.ms
      detail.notificationsInitializedMs = opened.notificationsInitialized.ms

      const listed = await client.toolsList()
      freshSamples.toolsList.push(listed.ms)
      freshMeta.toolsList.push({ bytes: listed.bytes, contentType: listed.headers.contentTypeKind, toolCount: toolNames(listed.result).length })
      freshHeaders.toolsList ??= listed.headers
      detail.toolsListMs = listed.ms
      detail.toolsListBytes = listed.bytes
      detail.toolCount = toolNames(listed.result).length

      const called = await client.getSong(options.ids)
      const observation = observeSongs(called.result, options.ids)
      if (observation.isError) {
        throw Object.assign(new Error(`get_song returned isError=true (failure #${observation.errorTextLength} bytes)`), { phase: 'getSong', type: 'ToolError' })
      }
      freshSamples.getSong.push(called.ms)
      freshMeta.getSong.push({ bytes: called.bytes, contentType: called.headers.contentTypeKind, songCount: observation.songCount, statuses: observation.songs.map(song => song.status) })
      freshHeaders.getSong ??= called.headers
      detail.getSongMs = called.ms
      detail.getSongBytes = called.bytes
      detail.song = observation.songs.map(song => ({ id: song.id, status: song.status, linkKinds: song.linkKinds }))

      const roundTotal = performance.now() - roundStartedAt
      freshSamples.roundTotal.push(roundTotal)
      freshSamples.initPlusList.push(opened.initialize.ms + opened.notificationsInitialized.ms + listed.ms)
      detail.roundTotalMs = Math.round(roundTotal * 1000) / 1000
      detail.ok = true
      freshRounds.push(detail)
      csvRows.push({ series: 'fresh', phase: 'initialize', round, attempt: round, ok: true, ms: opened.initialize.ms, bytes: opened.initialize.bytes, contentType: opened.initialize.headers.contentTypeKind, status: opened.initialize.headers.status })
      csvRows.push({ series: 'fresh', phase: 'notificationsInitialized', round, attempt: round, ok: true, ms: opened.notificationsInitialized.ms, bytes: opened.notificationsInitialized.bytes, contentType: opened.notificationsInitialized.headers.contentTypeKind, status: opened.notificationsInitialized.headers.status })
      csvRows.push({ series: 'fresh', phase: 'toolsList', round, attempt: round, ok: true, ms: listed.ms, bytes: listed.bytes, contentType: listed.headers.contentTypeKind, status: listed.headers.status })
      csvRows.push({ series: 'fresh', phase: 'getSong', round, attempt: round, ok: true, ms: called.ms, bytes: called.bytes, contentType: called.headers.contentTypeKind, status: called.headers.status })
      console.log(`[fresh ${freshSamples.initialize.length}/${options.n} attempt ${round}] initialize=${opened.initialize.ms.toFixed(1)}ms initialized=${opened.notificationsInitialized.ms.toFixed(1)}ms tools/list=${listed.ms.toFixed(1)}ms get_song=${called.ms.toFixed(1)}ms song=${observation.songs.map(song => song.status + '[' + song.linkKinds.join('+') + ']').join(',') || 'none'} (${listed.bytes}B/${called.bytes}B)`)
    } catch (error) {
      freshFailures += 1
      const info = sanitizeError(error, secrets)
      detail.ok = false
      detail.phase = error?.phase ?? null
      detail.error = info
      freshRounds.push(detail)
      failures.push({ series: 'fresh', round, phase: error?.phase ?? null, ...info })
      csvRows.push({ series: 'fresh', phase: `${error?.phase ?? 'unknown'}-failed`, round, attempt: round, ok: false, errorType: info.type, status: error?.httpStatus ?? null })
      console.error(`[fresh attempt ${round}] FAILED at ${error?.phase ?? 'unknown'} (${info.type}): ${info.message}`)
    }
  }

  output.results.freshSession = {
    plannedRounds: options.n,
    attemptedRounds: round,
    successfulRounds: freshSamples.initialize.length,
    failedRounds: freshFailures,
    initialize: { summary: summarize(freshSamples.initialize), samplesMs: freshSamples.initialize.map(v => Math.round(v * 1000) / 1000), bytes: freshMeta.initialize.map(item => item.bytes), contentTypeKinds: [...new Set(freshMeta.initialize.map(item => item.contentType))], sessionIdPresentEveryCall: freshMeta.initialize.every(item => item.sessionIdPresent), serverInfo: freshMeta.initialize[0]?.serverInfo ?? null, protocolVersion: freshMeta.initialize[0]?.protocolVersion ?? null, exampleHeaders: freshHeaders.initialize },
    notificationsInitialized: { summary: summarize(freshSamples.notificationsInitialized), samplesMs: freshSamples.notificationsInitialized.map(v => Math.round(v * 1000) / 1000) },
    toolsList: { summary: summarize(freshSamples.toolsList), samplesMs: freshSamples.toolsList.map(v => Math.round(v * 1000) / 1000), bytes: freshMeta.toolsList.map(item => item.bytes), toolCounts: freshMeta.toolsList.map(item => item.toolCount), exampleHeaders: freshHeaders.toolsList },
    getSong: { summary: summarize(freshSamples.getSong), samplesMs: freshSamples.getSong.map(v => Math.round(v * 1000) / 1000), bytes: freshMeta.getSong.map(item => item.bytes), observation: freshMeta.getSong[0] ?? null, exampleHeaders: freshHeaders.getSong },
    roundTotal: { summary: summarize(freshSamples.roundTotal), samplesMs: freshSamples.roundTotal.map(v => Math.round(v * 1000) / 1000), definition: 'initialize + notifications/initialized + tools/list + get_song, same fresh session' },
    initializePlusList: { summary: summarize(freshSamples.initPlusList), samplesMs: freshSamples.initPlusList.map(v => Math.round(v * 1000) / 1000), definition: 'initialize + notifications/initialized + tools/list, same fresh session (cold process start equivalent, excluding local tool registration)' },
    rounds: freshRounds,
    toolNames: warmup.tools,
  }
  printSummary('fresh', output.results.freshSession)

  /* -------------------- reused session series --------------------- */
  if (options.reusedN > 0) {
    console.log(`[bench] reused-session series: ${options.reusedN} tools/list + ${options.reusedN} get_song on one session`)
    const client = newClient()
    const reused = {
      sessionOpen: null,
      warmup: null,
      toolsListSamples: [],
      getSongSamples: [],
      toolsListMeta: [],
      getSongMeta: [],
      failures: 0,
    }
    const openAndWarm = async (label) => {
      const opened = await client.openFreshSession()
      // one uncounted tools/list + get_song pair to make sure the session is usable
      const warmList = await client.toolsList()
      const warmCall = await client.getSong(options.ids)
      reused.sessionOpen ??= { initializeMs: opened.initialize.ms, notificationsInitializedMs: opened.notificationsInitialized.ms, protocolVersion: opened.initialize.protocolVersion, serverInfo: opened.initialize.serverInfo }
      reused.warmup = { toolsListMs: warmList.ms, getSongMs: warmCall.ms, toolCount: toolNames(warmList.result).length }
      console.log(`[reused] session ${label}: initialize=${opened.initialize.ms.toFixed(1)}ms warmup tools/list=${warmList.ms.toFixed(1)}ms get_song=${warmCall.ms.toFixed(1)}ms`)
    }
    let openedOk = false
    try {
      await openAndWarm('opened')
      openedOk = true
    } catch (error) {
      const info = sanitizeError(error, secrets)
      failures.push({ series: 'reused', phase: error?.phase ?? 'open', ...info })
      console.error(`[reused] session open FAILED (${info.type}): ${info.message}`)
    }
    let i = 0
    let attempts = 0
    const maxReusedAttempts = options.reusedN * 2
    while (openedOk && i < options.reusedN && attempts < maxReusedAttempts) {
      attempts += 1
      try {
        const listed = await client.toolsList()
        const called = await client.getSong(options.ids)
        const observation = observeSongs(called.result, options.ids)
        if (observation.isError) throw Object.assign(new Error(`get_song returned isError=true (failure #${observation.errorTextLength} bytes)`), { phase: 'getSong', type: 'ToolError' })
        i += 1
        reused.toolsListSamples.push(listed.ms)
        reused.getSongSamples.push(called.ms)
        reused.toolsListMeta.push({ bytes: listed.bytes, toolCount: toolNames(listed.result).length, contentType: listed.headers.contentTypeKind })
        reused.getSongMeta.push({ bytes: called.bytes, contentType: called.headers.contentTypeKind, songCount: observation.songCount, statuses: observation.songs.map(song => song.status) })
        csvRows.push({ series: 'reused', phase: 'toolsList', round: i, attempt: attempts, ok: true, ms: listed.ms, bytes: listed.bytes, contentType: listed.headers.contentTypeKind, status: listed.headers.status })
        csvRows.push({ series: 'reused', phase: 'getSong', round: i, attempt: attempts, ok: true, ms: called.ms, bytes: called.bytes, contentType: called.headers.contentTypeKind, status: called.headers.status })
        console.log(`[reused ${i}/${options.reusedN}] tools/list=${listed.ms.toFixed(1)}ms get_song=${called.ms.toFixed(1)}ms song=${observation.songs.map(song => song.status).join('/') || 'none'}`)
      } catch (error) {
        const info = sanitizeError(error, secrets)
        reused.failures += 1
        failures.push({ series: 'reused', round: i + 1, phase: error?.phase ?? null, ...info })
        csvRows.push({ series: 'reused', phase: `${error?.phase ?? 'unknown'}-failed`, round: i + 1, attempt: attempts, ok: false, errorType: info.type, status: error?.httpStatus ?? null })
        console.error(`[reused attempt ${attempts}] FAILED (${info.type}): ${info.message}`)
        if (error?.httpStatus === 404 || error?.httpStatus === 401) {
          // Session expired or auth lost: reopen once and keep counting.
          try { await openAndWarm('reopened') } catch (openError) {
            const openInfo = sanitizeError(openError, secrets)
            failures.push({ series: 'reused', phase: 'reopen', ...openInfo })
            break
          }
        }
      }
    }
    reused.toolsList = { summary: summarize(reused.toolsListSamples), samplesMs: reused.toolsListSamples.map(v => Math.round(v * 1000) / 1000), bytes: reused.toolsListMeta.map(item => item.bytes) }
    reused.getSong = { summary: summarize(reused.getSongSamples), samplesMs: reused.getSongSamples.map(v => Math.round(v * 1000) / 1000), bytes: reused.getSongMeta.map(item => item.bytes), observation: reused.getSongMeta[0] ?? null }
    reused.requestedPerPhase = options.reusedN
    output.results.reusedSession = reused
    printSummary('reused', reused)
  }

  /* ------------------------- comparisons -------------------------- */
  const freshGet = output.results.freshSession.getSong.summary
  const reusedGet = output.results.reusedSession?.getSong?.summary ?? null
  const freshList = output.results.freshSession.toolsList.summary
  const reusedList = output.results.reusedSession?.toolsList?.summary ?? null
  output.comparisons = {
    getSongReusedMinusFreshMedianMs: reusedGet ? Math.round((reusedGet.median - freshGet.median) * 1000) / 1000 : null,
    toolsListReusedMinusFreshMedianMs: reusedList ? Math.round((reusedList.median - freshList.median) * 1000) / 1000 : null,
    coldSessionOverheadMedianMs: freshGet.median !== null && reusedGet?.median !== null ? Math.round((freshGet.median - reusedGet.median) * 1000) / 1000 : null,
    note: 'Fresh rounds include the initialize + notifications/initialized handshake before each tools/list and get_song. Reused rounds issue both calls on one already-initialized session.',
  }

  output.failureCount = failures.length
  output.status = failures.length === 0 && freshSamples.initialize.length >= options.n ? 'ok' : freshSamples.initialize.length > 0 ? 'partial' : 'failed'
  output.finishedAt = new Date().toISOString()
  output.durationMs = new Date(output.finishedAt).getTime() - startedAt.getTime()
  const written = writeOutputs(options, output, csvRows, secrets)
  console.log(`[bench] status=${output.status} failures=${failures.length}`)
  console.log(`[bench] wrote ${written.outPath}`)
  console.log(`[bench] wrote ${written.csvPath}`)
}

main().catch(error => {
  console.error('[bench] fatal:', error?.stack || error)
  process.exitCode = 1
})
