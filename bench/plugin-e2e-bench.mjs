#!/usr/bin/env node
/**
 * End-to-end benchmark of the real baseline Host plugin (index.js@HEAD).
 *
 * The actual plugin is imported and driven through a minimal fake plugin
 * context (mirroring test/ace-music-regression.test.mjs) with the real DSH
 * credential file and the real https://acemusic.ai/mcp endpoint:
 *
 *   • cold start: apply(ctx) → connected + tools registered
 *   • tool execute: mcp__ace_music__get_song (session reuse)
 *   • browser refresh route: fresh (cache miss) vs immediate repeat (2 s cache hit)
 *   • local rejection paths: invalid ids (400), wrong method (405)
 *
 * The freeze/refresh route handler is invoked in-process; DSH's HTTP server,
 * auth middleware, socket and browser rendering are NOT included.
 *
 * Nothing is modified: index.js is imported read-only, the status file is
 * isolated in a private temp directory, and token refresh / OAuth are wired
 * to throw so that the benchmark can never silently refresh the grant.
 *
 * Usage:
 *   node bench/plugin-e2e-bench.mjs
 *   node bench/plugin-e2e-bench.mjs --out=bench-results/plugin-e2e.json
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, release, tmpdir, totalmem } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  DEFAULT_CREDENTIAL_FILE, loadAccess, readGrantFromFile, redactSecrets,
} from './lib/credentials.mjs'
import { sanitizeError } from './lib/mcp.mjs'
import { round, summarize } from './lib/stats.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_SONG_ID = 'so_dd9999ccd8c54d78adbe2e5d'
const MIN_REMAINING_MS = 120_000
const CACHE_TTL_MS = 2000
const ROUTE_PATH = '/api/ace-music/songs'

function parseArgs(argv) {
  const options = {
    out: 'bench-results/plugin-e2e.json',
    csv: 'bench-results/plugin-e2e-samples.csv',
    ids: [process.env.ACE_BENCH_SONG_ID || DEFAULT_SONG_ID],
    coldStarts: 3,
    toolIterations: 10,
    routePairs: 8,
    invalidIterations: 30,
    methodIterations: 20,
  }
  for (const arg of argv) {
    const match = /^--([^=]+)=(.*)$/.exec(arg)
    if (!match) continue
    const [, key, value] = match
    if (key === 'out') options.out = value
    else if (key === 'csv') options.csv = value
    else if (key === 'ids') options.ids = value.split(',').map(id => id.trim()).filter(Boolean)
    else if (key === 'cold-starts') options.coldStarts = Math.max(1, Number(value) || 3)
    else if (key === 'tool-iterations') options.toolIterations = Math.max(1, Number(value) || 10)
    else if (key === 'route-pairs') options.routePairs = Math.max(1, Number(value) || 8)
    else if (key === 'invalid-iterations') options.invalidIterations = Math.max(1, Number(value) || 30)
    else if (key === 'method-iterations') options.methodIterations = Math.max(1, Number(value) || 20)
  }
  return options
}

function makeResponse() {
  return {
    headersSent: false,
    writableEnded: false,
    headers: {},
    statusCode: 0,
    body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    writeHead(status, headers) {
      this.statusCode = status
      for (const [name, value] of Object.entries(headers)) this.headers[name.toLowerCase()] = value
      this.headersSent = true
      return this
    },
    end(chunk = '') { this.body += String(chunk); this.writableEnded = true; return this },
  }
}

/** Create a minimal DSH-like plugin context that binds the real plugin to real credentials. */
function createHarness({ credentialFile, fetchLog, readRecordLog }) {
  const tools = new Map()
  const cleanups = []
  let route
  let disposed = false
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    credentials: {
      async readRecord(key) {
        if (key !== 'mcp-client/ace-music-dsh') return null
        const startedAt = performance.now()
        try {
          const record = readGrantFromFile({ file: credentialFile })
          readRecordLog.push({ ms: performance.now() - startedAt, ok: Boolean(record) })
          return record
        } catch (error) {
          readRecordLog.push({ ms: performance.now() - startedAt, ok: false })
          throw error
        }
      },
      async modifyRecord() {
        throw new Error('token refresh attempted during benchmark; refusing to write credentials')
      },
    },
    mcpClientHost: {
      validate(config) { return config },
      authorization() {
        return {
          current() { return { phase: 'failed', lastError: 'benchmark: OAuth authorization disabled' } },
          async start() { throw new Error('OAuth authorization attempted during benchmark') },
          retire() {}, dispose() {},
        }
      },
    },
    inject(names, callback) {
      if (!names.includes('webServer')) return
      callback({
        effect(fn) {
          const dispose = fn()
          if (typeof dispose === 'function') cleanups.push(dispose)
          return dispose
        },
        webServer: {
          register(definition) {
            route = definition
            return () => { route = undefined }
          },
        },
      })
    },
  }
  return {
    ctx,
    tools,
    getRoute: () => route,
    get disposed() { return disposed },
    dispose() {
      if (disposed) return
      disposed = true
      for (const cleanup of cleanups.reverse()) {
        try { cleanup() } catch {}
      }
    },
  }
}

async function waitForConnected(tools, timeoutMs = 40_000) {
  const deadline = performance.now() + timeoutMs
  let lastText = ''
  while (performance.now() < deadline) {
    const statusTool = tools.get('ace_music_status')
    if (statusTool) {
      try {
        const result = await statusTool.execute({}, {})
        lastText = typeof result?.text === 'string' ? result.text : ''
        if (lastText.includes('连接状态：connected') && tools.has('mcp__ace_music__get_song')) return lastText
      } catch {}
    }
    await sleep(10)
  }
  throw new Error(`timed out waiting for the plugin to connect; last status: ${lastText.slice(0, 200)}`)
}

async function postRefresh(route, body, method = 'POST') {
  const request = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
  request.method = method
  const response = makeResponse()
  const startedAt = performance.now()
  await route.handler(request, response)
  const ms = performance.now() - startedAt
  let json = null
  try { json = response.body ? JSON.parse(response.body) : null } catch {}
  return { ms, status: response.statusCode, json }
}

function safeSongs(payload) {
  if (!payload || !Array.isArray(payload.songs)) return []
  return payload.songs.map(song => ({
    id: typeof song?.id === 'string' ? song.id : null,
    status: typeof song?.status === 'string' ? song.status : 'unknown',
    live: Boolean(song?.live),
    hasAudioUrl: typeof song?.audioUrl === 'string' && song.audioUrl !== '',
    hasCoverUrl: typeof song?.coverUrl === 'string' && song.coverUrl !== '',
    durationSec: typeof song?.durationSec === 'number' ? song.durationSec : null,
  }))
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const startedAt = new Date()
  const access = loadAccess()
  const secrets = [access?.token, access?.refreshToken].filter(Boolean)
  const credentialFile = access?.credentialFile || process.env.ACE_MUSIC_CREDENTIALS_FILE || DEFAULT_CREDENTIAL_FILE

  const output = {
    benchmark: 'ace-music-plugin-e2e-baseline',
    schemaVersion: 1,
    status: 'running',
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      release: release(),
      cpuModel: cpus()[0]?.model ?? null,
      logicalCpus: cpus().length,
      totalMemBytes: totalmem(),
    },
    target: {
      plugin: 'index.js@HEAD (read-only import)',
      endpoint: 'https://acemusic.ai/mcp',
      songIds: options.ids,
      routePath: ROUTE_PATH,
      hostCacheTtlMsInSource: CACHE_TTL_MS,
      requestTimeoutMsInSource: 120_000,
      perPostTimeoutMsInBenchmark: 30_000,
      method: 'Real plugin apply(ctx) with a fake DSH context, real DSH credential file, real network. Refresh route handler invoked in-process with a Readable request and minimal response object. Status file isolated via TEMP/TMP before import.',
    },
    credential: access ? {
      source: access.source,
      expiresAt: access.expiresAtIso,
      remainingMsAtStart: access.remainingMsAtStart,
    } : null,
    fetchLog: { total: 0, byUrl: {} },
    coldStarts: [],
    connected: {},
    toolGetSong: null,
    routeLocalReject: {},
    routeFreshVsCache: {},
    credentialReads: null,
    statusFile: null,
    notes: [],
  }

  if (!access || (access.expiresAt !== null && access.expiresAt - Date.now() <= MIN_REMAINING_MS)) {
    output.status = 'aborted'
    output.error = 'Access token missing or expiring within 120 s; refusing to run because the plugin would try to refresh the grant.'
    output.finishedAt = new Date().toISOString()
    writeResult(options.out, output)
    console.error(output.error)
    process.exitCode = 1
    return
  }

  // Isolate the plugin's diagnostic status file before importing index.js.
  const isolatedTemp = mkdtempSync(path.join(tmpdir(), 'ace-music-bench-plugin-'))
  process.env.TEMP = isolatedTemp
  process.env.TMP = isolatedTemp
  const statusFilePath = path.join(isolatedTemp, 'dsh-ace-music-status.json')
  const plugin = await import(`${pathToFileURL(path.join(REPO_ROOT, 'index.js')).href}?bench=${Date.now()}`)

  // Count real network calls made by the plugin. Never log headers or bodies.
  const realFetch = globalThis.fetch
  const fetchLog = { total: 0, byUrl: {}, calls: [] }
  globalThis.fetch = async (input, init) => {
    fetchLog.total += 1
    const url = String(input)
    fetchLog.byUrl[url] = (fetchLog.byUrl[url] ?? 0) + 1
    const startedAtFetch = performance.now()
    const entry = { url, ok: null, status: null, ms: null }
    fetchLog.calls.push(entry)
    try {
      // Cap every real network POST at 30 s (the plugin source itself allows 120 s).
      const timeoutSignal = AbortSignal.timeout(30_000)
      const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal
      const response = await realFetch(input, { ...init, signal })
      entry.ok = true
      entry.status = response.status
      entry.ms = round(performance.now() - startedAtFetch, 3)
      return response
    } catch (error) {
      entry.ok = false
      entry.errorType = sanitizeError(error, secrets).type
      entry.ms = round(performance.now() - startedAtFetch, 3)
      throw error
    }
  }
  output.fetchLog = fetchLog

  const readRecordLog = []
  let mainHarness = null
  let mainStatusText = ''

  try {
    /* ---------------------------- cold starts --------------------------- */
    for (let i = 1; i <= options.coldStarts; i += 1) {
      const harness = createHarness({ credentialFile, fetchLog, readRecordLog })
      const fetchBefore = fetchLog.total
      const startedAtApply = performance.now()
      plugin.apply(harness.ctx)
      let statusText
      try {
        statusText = await waitForConnected(harness.tools)
      } catch (error) {
        output.coldStarts.push({ run: i, ok: false, error: sanitizeError(error, secrets) })
        harness.dispose()
        throw error
      }
      const ms = performance.now() - startedAtApply
      const toolNames = [...harness.tools.keys()]
      const sample = {
        run: i,
        ok: true,
        ms: round(ms, 3),
        toolsRegistered: toolNames.length,
        upstreamTools: toolNames.filter(name => name.startsWith('mcp__ace_music__')).length,
        toolNames,
        fetchCalls: fetchLog.total - fetchBefore,
        routeRegistered: Boolean(harness.getRoute()) && harness.getRoute().path === ROUTE_PATH,
        routeAuth: harness.getRoute()?.auth ?? null,
        statusText: statusText.slice(0, 400),
      }
      output.coldStarts.push(sample)
      console.log(`[plugin cold ${i}/${options.coldStarts}] apply→connected=${sample.ms}ms tools=${sample.toolsRegistered} fetches=${sample.fetchCalls} route.auth=${sample.routeAuth}`)
      if (i === 1) {
        mainHarness = harness
        mainStatusText = statusText
        await sleep(100)
        try {
          const state = JSON.parse(readFileSync(statusFilePath, 'utf8'))
          output.statusFile = {
            exists: true,
            bytes: Buffer.byteLength(readFileSync(statusFilePath, 'utf8'), 'utf8'),
            plugin: state.plugin,
            status: state.status,
            toolsCount: Array.isArray(state.tools) ? state.tools.length : null,
            serverInfo: state.serverInfo ?? null,
            keys: Object.keys(state),
            hasTokenLikeKeys: Object.keys(state).some(key => /token|secret|authorization/i.test(key)),
          }
        } catch (error) {
          output.statusFile = { exists: false, error: sanitizeError(error, secrets).message }
        }
      } else {
        harness.dispose()
        await sleep(50)
      }
    }
    if (!mainHarness) throw new Error('no connected plugin harness')
    const route = mainHarness.getRoute()
    if (!route) throw new Error('refresh route was not registered')
    const toolNames = [...mainHarness.tools.keys()]
    output.connected = {
      statusText: mainStatusText,
      tools: toolNames,
      staticTools: toolNames.filter(name => !name.startsWith('mcp__ace_music__')),
      upstreamTools: toolNames.filter(name => name.startsWith('mcp__ace_music__')).map(name => name.replace('mcp__ace_music__', '')),
      route: { kind: route.kind, path: route.path, auth: route.auth, hasHandler: typeof route.handler === 'function' },
    }

    /* ----------------------- tool execute get_song ---------------------- */
    const getSongTool = mainHarness.tools.get('mcp__ace_music__get_song')
    if (!getSongTool) throw new Error('mcp__ace_music__get_song was not registered')
    for (let i = 0; i < 2; i += 1) await getSongTool.execute({ ids: options.ids }, {}) // warmup, uncounted
    const toolSamples = []
    const toolObservations = []
    for (let i = 0; i < options.toolIterations; i += 1) {
      const fetchBefore = fetchLog.total
      const startedAtCall = performance.now()
      const value = await getSongTool.execute({ ids: options.ids }, {})
      const ms = performance.now() - startedAtCall
      toolSamples.push(ms)
      const songs = Array.isArray(value?.aceMusic?.songs) ? value.aceMusic.songs : []
      toolObservations.push({
        ms: round(ms, 3),
        fetchDelta: fetchLog.total - fetchBefore,
        songCount: songs.length,
        statuses: songs.map(song => song.status),
        hasAudioUrl: songs.every(song => typeof song.audioUrl === 'string' && song.audioUrl !== ''),
        textBytes: Buffer.byteLength(typeof value?.text === 'string' ? value.text : '', 'utf8'),
        hasAceMusic: Boolean(value?.aceMusic),
        hasStructuredContent: Boolean(value?.structuredContent),
      })
      console.log(`[plugin get_song ${i + 1}/${options.toolIterations}] ${ms.toFixed(1)}ms fetches=${fetchLog.total - fetchBefore} songs=${songs.map(song => song.status).join('/')}`)
    }
    output.toolGetSong = {
      summary: summarize(toolSamples),
      samplesMs: toolSamples.map(value => round(value, 3)),
      observations: toolObservations,
      note: 'Full plugin path: accessToken() (credential readRecord) → openSession() (existing session) → POST tools/call get_song → decode → normalizeResult → text/hint assembly. No create_song hydration path involved.',
    }

    /* --------------- route local rejections (no upstream) --------------- */
    {
      const invalidSamples = []
      for (let i = 0; i < 3; i += 1) await postRefresh(route, { ids: ['not an id', '../../etc/passwd'] })
      for (let i = 0; i < options.invalidIterations; i += 1) {
        const fetchBefore = fetchLog.total
        const result = await postRefresh(route, { ids: ['not an id', '../../etc/passwd'] })
        if (result.status !== 400 || fetchLog.total !== fetchBefore) throw new Error(`invalid-id route gave status=${result.status} fetchDelta=${fetchLog.total - fetchBefore}`)
        invalidSamples.push({ ms: result.ms, code: result.json?.code ?? null })
      }
      const methodSamples = []
      for (let i = 0; i < options.methodIterations; i += 1) {
        const fetchBefore = fetchLog.total
        const result = await postRefresh(route, undefined, 'GET')
        if (result.status !== 405 || fetchLog.total !== fetchBefore) throw new Error(`GET route gave status=${result.status} fetchDelta=${fetchLog.total - fetchBefore}`)
        methodSamples.push(result.ms)
      }
      output.routeLocalReject = {
        invalidIds: {
          status: 400,
          code: invalidSamples[0]?.code ?? null,
          upstreamFetches: 0,
          summary: summarize(invalidSamples.map(item => item.ms)),
          samplesMs: invalidSamples.map(item => round(item.ms, 4)),
          note: 'readJsonBody + normalizeRefreshIds + writeJson on a pre-connected connector; includes no network.',
        },
        wrongMethod: {
          status: 405,
          upstreamFetches: 0,
          summary: summarize(methodSamples),
          samplesMs: methodSamples.map(value => round(value, 4)),
        },
      }
      console.log(`[plugin route local] invalidIds(400) median=${output.routeLocalReject.invalidIds.summary.median}ms wrongMethod(405) median=${output.routeLocalReject.wrongMethod.summary.median}ms`)
    }

    /* ------------- browser refresh route: miss vs 2 s cache hit -------- */
    {
      const pairs = []
      const missSamples = []
      const hitSamples = []
      const body = { ids: options.ids }
      for (let i = 1; i <= options.routePairs; i += 1) {
        // Wait past the Host's 2 s cache TTL so the first call must hit upstream.
        await sleep(CACHE_TTL_MS + 160)
        const fetchBeforeMiss = fetchLog.total
        const miss = await postRefresh(route, body)
        const missFetches = fetchLog.total - fetchBeforeMiss
        if (miss.status !== 200 || miss.json?.ok !== true || missFetches !== 1) {
          throw new Error(`route miss pair ${i} unexpected: status=${miss.status} ok=${miss.json?.ok} fetchDelta=${missFetches}`)
        }
        const fetchBeforeHit = fetchLog.total
        const hit = await postRefresh(route, body)
        const hitFetches = fetchLog.total - fetchBeforeHit
        if (hit.status !== 200 || hit.json?.ok !== true || hitFetches !== 0) {
          throw new Error(`route cache hit pair ${i} unexpected: status=${hit.status} ok=${hit.json?.ok} fetchDelta=${hitFetches}`)
        }
        const songs = safeSongs(miss.json)
        const hitSongs = safeSongs(hit.json)
        missSamples.push(miss.ms)
        hitSamples.push(hit.ms)
        pairs.push({
          pair: i,
          missMs: round(miss.ms, 3),
          missUpstreamFetches: missFetches,
          hitMs: round(hit.ms, 3),
          hitUpstreamFetches: hitFetches,
          songs,
          hitSongs,
          missBodyBytes: Buffer.byteLength(JSON.stringify(miss.json), 'utf8'),
          hitReturnsSameSnapshot: JSON.stringify(miss.json) === JSON.stringify(hit.json),
        })
        console.log(`[plugin route pair ${i}/${options.routePairs}] miss(upstream)=${miss.ms.toFixed(1)}ms hit(cache)=${hit.ms.toFixed(2)}ms fetches=${missFetches}/${hitFetches} status=${songs.map(song => song.status + (song.live ? '+live' : '+final')).join(',')}`)
      }
      const lastSong = pairs[pairs.length - 1]?.songs?.[0] ?? null
      output.routeFreshVsCache = {
        cacheTtlMsInSource: CACHE_TTL_MS,
        waitBeforeMissMs: CACHE_TTL_MS + 160,
        pairs,
        freshUpstreamMiss: {
          summary: summarize(missSamples),
          samplesMs: missSamples.map(value => round(value, 3)),
          upstreamFetchesPerCall: 1,
          note: 'Handler latency of POST /api/ace-music/songs when older than the 2 s cache: credential read + get_song + decode + normalize + cache write + JSON response. Excludes DSH HTTP server/auth/socket and browser.',
        },
        cacheHit: {
          summary: summarize(hitSamples),
          samplesMs: hitSamples.map(value => round(value, 4)),
          upstreamFetchesPerCall: 0,
          note: 'Second identical POST immediately after a miss (within 2 s TTL): no upstream fetch, returns the cached snapshot.',
        },
        medianHitSavingMs: round(summarize(missSamples).median - summarize(hitSamples).median, 3),
        lastObservedSong: lastSong,
        observedReadyWithFinalAudio: Boolean(lastSong && lastSong.status === 'ready' && !lastSong.live && lastSong.hasAudioUrl),
      }
      console.log(`[plugin route] fresh median=${output.routeFreshVsCache.freshUpstreamMiss.summary.median}ms cached-hit median=${output.routeFreshVsCache.cacheHit.summary.median}ms saving=${output.routeFreshVsCache.medianHitSavingMs}ms`)
    }

    /* --------------------------- credential reads ----------------------- */
    output.credentialReads = {
      count: readRecordLog.length,
      successful: readRecordLog.filter(item => item.ok).length,
      summaryMs: summarize(readRecordLog.map(item => item.ms)),
      note: 'readRecord-equivalent calls made by the real plugin during this run (bootstrap + every RPC/tool execute + each refresh). The fake ctx times a readFileSync + YAML parse; DSH\'s real credentials service may cache.',
    }
    console.log(`[plugin] credential readRecord-equivalent calls=${output.credentialReads.count} median=${output.credentialReads.summaryMs.median}ms`)
  } finally {
    try { mainHarness?.dispose() } catch {}
    await sleep(30)
    globalThis.fetch = realFetch
    try { rmSync(isolatedTemp, { recursive: true, force: true }) } catch {}
  }

  output.fetchLog = { total: fetchLog.total, byUrl: fetchLog.byUrl, calls: fetchLog.calls }
  output.notes = [
    'This is a real-plugin, real-network measurement of index.js@HEAD, not a browser test. Browser rendering, React scheduling, paint, and DSH HTTP/auth transport are excluded.',
    'The fake ctx returns the real grant parsed from DSH\'s credential file; token refresh and OAuth are deliberately disabled, and the token was valid for the whole run (checked at start).',
    'The route handler is called directly with an in-memory request/response pair; the Host\'s short-lived cache is the plugin\'s own Map, so 2 s TTL behaviour and fetch counts are genuine.',
    'Cold-start runs share one process and one module instance; each run uses a fresh apply(ctx), a fresh session and a fresh tool registry. Module import/JIT time is not included.',
    'No create_song/upload or other write-style tool was called; only tools/list, get_song, and local route validation.',
  ]
  output.status = 'ok'
  output.finishedAt = new Date().toISOString()
  output.durationMs = new Date(output.finishedAt).getTime() - startedAt.getTime()
  writeResult(options.out, output)
  writeCsv(options.csv, output)
  console.log(`[plugin] status=${output.status} wrote ${path.resolve(options.out)} duration=${(output.durationMs / 1000).toFixed(1)}s`)
  console.log(`[plugin] wrote ${path.resolve(options.csv)}`)
  console.log(`[plugin] cold start ms=${output.coldStarts.map(item => item.ms).join(', ')}`)
  console.log(`[plugin] tool get_song median=${output.toolGetSong.summary.median}ms p95=${output.toolGetSong.summary.p95}ms`)
}

function writeResult(out, output) {
  const text = JSON.stringify(output, null, 2) + '\n'
  const access = loadAccess()
  for (const secret of [access?.token, access?.refreshToken].filter(Boolean)) {
    if (typeof secret === 'string' && secret.length >= 8 && text.includes(secret)) {
      throw new Error('Refusing to write plugin benchmark output: credential value detected.')
    }
  }
  const outPath = path.resolve(out)
  writeFileSync(outPath, text, 'utf8')
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function writeCsv(csvPath, output) {
  const rows = []
  for (const item of output.coldStarts ?? []) {
    if (item.ok) rows.push({ series: 'coldStart', index: item.run, ok: true, ms: item.ms, status: null, note: `tools=${item.toolsRegistered} fetches=${item.fetchCalls}` })
  }
  for (const [i, item] of (output.toolGetSong?.observations ?? []).entries()) {
    rows.push({ series: 'toolGetSong', index: i + 1, ok: true, ms: item.ms, status: 200, note: `fetches=${item.fetchDelta} songs=${item.statuses.join('/')}` })
  }
  for (const pair of output.routeFreshVsCache?.pairs ?? []) {
    rows.push({ series: 'routeFreshMiss', index: pair.pair, ok: true, ms: pair.missMs, status: 200, note: `fetches=${pair.missUpstreamFetches} songs=${pair.songs.map(song => song.status).join('/')}` })
    rows.push({ series: 'routeCacheHit', index: pair.pair, ok: true, ms: pair.hitMs, status: 200, note: `fetches=${pair.hitUpstreamFetches}` })
  }
  for (const [i, ms] of (output.routeLocalReject?.invalidIds?.samplesMs ?? []).entries()) {
    rows.push({ series: 'routeInvalidIds400', index: i + 1, ok: true, ms, status: 400, note: 'local-only, no upstream fetch' })
  }
  for (const [i, ms] of (output.routeLocalReject?.wrongMethod?.samplesMs ?? []).entries()) {
    rows.push({ series: 'routeWrongMethod405', index: i + 1, ok: true, ms, status: 405, note: 'local-only, no upstream fetch' })
  }
  const header = ['series', 'index', 'ok', 'ms', 'status', 'note']
  const lines = [header.join(','), ...rows.map(row => header.map(column => csvCell(row[column])).join(','))]
  writeFileSync(path.resolve(csvPath), lines.join('\n') + '\n', 'utf8')
}

main().catch(error => {
  console.error('[plugin] fatal:', redactSecrets(error?.stack || error))
  process.exitCode = 1
})
