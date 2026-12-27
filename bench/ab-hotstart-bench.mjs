#!/usr/bin/env node
/**
 * A/B warm-start benchmark for ACE Music connector task-4.
 *
 *   A = bench-results/baseline/index.js   (frozen git-HEAD snapshot, no cache)
 *   B = index.js                          (optimized, tool-manifest warm cache)
 *
 * Both groups use the same fake DSH ctx, the same real DSH credential file,
 * the same real https://acemusic.ai/mcp endpoint and the same time window
 * (interleaved pairs, order alternates each pair). B's cache lives in an
 * isolated temporary DSH_HOME; the credential helper still reads the real
 * ~/.dsh credential file. B is pre-warmed once so the measured runs are
 * genuinely warm.
 *
 * Primary metric: time from just before plugin.apply(ctx) until all 10
 * mcp__ace_music__* tools are registered (9 upstream passthrough tools + the
 * connector's own show_songs). Registration timestamps are captured inside
 * ctx.tools.register, so there is no polling quantization on the warm path.
 * Each B run then waits for the background live validation to finish before
 * dispose, so runs never overlap; that validation time is recorded separately.
 *
 * After the pairs, B is brought up once more and get_skill({name:'score-format'})
 * is called once cold and twice warm to verify the in-memory skill cache with
 * real upstream fetch counts (and lyrics as a second, independent name).
 *
 * Nothing here writes credentials or calls create_song/upload or any other
 * billable tool. Every real network POST is capped at 30 s.
 *
 * Usage:
 *   node bench/ab-hotstart-bench.mjs --pairs=20
 *   node bench/ab-hotstart-bench.mjs --pairs=20 --out=bench-results/optimized-hotstart-ab.json
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, homedir, release, tmpdir, totalmem } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DEFAULT_CREDENTIAL_FILE, loadAccess, readGrantFromFile } from './lib/credentials.mjs'
import { sanitizeError } from './lib/mcp.mjs'
import { round, summarize } from './lib/stats.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE_PLUGIN = path.join(REPO_ROOT, 'bench-results', 'baseline', 'index.js')
const CURRENT_PLUGIN = path.join(REPO_ROOT, 'index.js')
const MIN_REMAINING_MS = 120_000
const PER_POST_TIMEOUT_MS = 30_000
const CACHE_RELATIVE_PATH = 'cache/dsh-acemusic-cmcp/tools-manifest.json'

function parseArgs(argv) {
  const options = {
    pairs: 20,
    out: 'bench-results/optimized-hotstart-ab.json',
    csv: 'bench-results/optimized-hotstart-ab-samples.csv',
    timeoutMs: 45_000,
    prewarmAttempts: 3,
  }
  for (const arg of argv) {
    const match = /^--([^=]+)=(.*)$/.exec(arg)
    if (!match) continue
    const [, key, value] = match
    if (key === 'pairs') options.pairs = Math.max(1, Number(value) || 20)
    else if (key === 'out') options.out = value
    else if (key === 'csv') options.csv = value
    else if (key === 'timeout-ms') options.timeoutMs = Math.max(1000, Number(value) || 45_000)
    else if (key === 'prewarm-attempts') options.prewarmAttempts = Math.max(1, Number(value) || 3)
  }
  return options
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    const sorted = {}
    for (const key of Object.keys(value).sort()) sorted[key] = canonicalize(value[key])
    return sorted
  }
  return value
}

function collectDefinitions(tools) {
  const entries = [...tools.entries()]
    .filter(([name]) => name.startsWith('mcp__ace_music__'))
    .sort((a, b) => a[0].localeCompare(b[0]))
  const definitions = entries.map(([name, definition]) => ({
    name,
    description: typeof definition?.description === 'string' ? definition.description : '',
    parameters: definition?.parameters ?? null,
  }))
  const jsonSafe = JSON.parse(JSON.stringify(definitions))
  const canonical = canonicalize(jsonSafe)
  const digest = sha256(JSON.stringify(canonical))
  const passthrough = canonical.filter(tool => tool.name !== 'mcp__ace_music__show_songs')
  return {
    digest,
    passthroughDigest: sha256(JSON.stringify(passthrough)),
    bytes: Buffer.byteLength(JSON.stringify(canonical), 'utf8'),
    toolCount: canonical.length,
    passthroughCount: passthrough.length,
    toolNames: canonical.map(tool => tool.name),
    canonical,
  }
}

function withTimeout(promise, ms, label) {
  let timer
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout after ${ms} ms waiting for ${label}`)), ms)
    }),
  ])
}

/**
 * Minimal DSH-like ctx with registration instrumentation. Mirrors the harness
 * used for the baseline plugin-e2e benchmark, plus:
 *   • timestamps for every ctx.tools.register call relative to apply start;
 *   • a promise that resolves the instant all expected tools are registered;
 *   • a fetch counter for the current run (from shared fetchLog).
 */
function createHarness({ timing, expectedNames, credentialFile, readRecordLog, fetchLog }) {
  const tools = new Map()
  const cleanups = []
  const registrationEvents = []
  let route
  let disposed = false
  let resolveAllRegistered
  let allRegisteredAt = null
  const allRegistered = new Promise(resolve => { resolveAllRegistered = resolve })
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    tools: {
      register(definition) {
        const now = performance.now()
        tools.set(definition.name, definition)
        registrationEvents.push({ name: definition.name, ms: round(now - timing.startedAt, 4) })
        if (allRegisteredAt === null && expectedNames.every(name => tools.has(name))) {
          allRegisteredAt = now
          // Sample the network counter synchronously at the registration instant.
          // Sampling from the awaiting continuation instead would race with the
          // background fetch that starts in the same turn for the warm path.
          resolveAllRegistered({ ms: now - timing.startedAt, toolNames: [...tools.keys()], fetchCountAtRegistration: fetchLog.total })
        }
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
        throw new Error('token refresh attempted during A/B benchmark; refusing to write credentials')
      },
    },
    mcpClientHost: {
      validate(config) { return config },
      authorization() {
        return {
          current() { return { phase: 'failed', lastError: 'benchmark: OAuth disabled' } },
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
    registrationEvents,
    allRegistered,
    getAllRegisteredAt: () => allRegisteredAt,
    getRoute: () => route,
    dispose() {
      if (disposed) return
      disposed = true
      for (const cleanup of cleanups.reverse()) {
        try { cleanup() } catch {}
      }
    },
  }
}

async function statusTextOf(tools) {
  const statusTool = tools.get('ace_music_status')
  if (!statusTool) return ''
  try {
    const result = await statusTool.execute({}, {})
    return typeof result?.text === 'string' ? result.text : ''
  } catch {
    return ''
  }
}

/**
 * Wait until the plugin reports connected (baseline) or connected AND live
 * validated (optimized). Early error states abort immediately.
 */
async function waitConnected(tools, { requireValidated, startedAt, timeoutMs }) {
  const deadline = performance.now() + timeoutMs
  let lastText = ''
  while (performance.now() < deadline) {
    const text = await statusTextOf(tools)
    if (text !== '') lastText = text
    if (text.includes('连接状态：connected') && (!requireValidated || text.includes('已与 ACE Music 实时核验'))) {
      return { ms: performance.now() - startedAt, text }
    }
    if (text.includes('连接状态：error') || text.includes('连接状态：needs-auth')) {
      throw Object.assign(new Error(`plugin did not connect: ${text.slice(0, 220)}`), { phase: 'connect' })
    }
    await sleep(5)
  }
  throw Object.assign(new Error(`timeout waiting connected; last status: ${lastText.slice(0, 220)}`), { phase: 'connect' })
}

/** One measured run (A or B). Resolves after connected/validated; disposes before returning. */
async function runOne({ group, plugin, requireValidated, expectedNames, credentialFile, fetchLog, readRecordLog, timeoutMs, pair, orderPosition, secrets }) {
  const timing = { startedAt: 0 }
  const harness = createHarness({ timing, expectedNames, credentialFile, readRecordLog, fetchLog })
  const fetchAtStart = fetchLog.total
  try {
    timing.startedAt = performance.now()
    plugin.apply(harness.ctx)
    const applyCallReturnMs = performance.now() - timing.startedAt
    const registered = await withTimeout(harness.allRegistered, timeoutMs, `${group} all tools registered`)
    const primaryMs = registered.ms
    const fetchAtPrimary = registered.fetchCountAtRegistration - fetchAtStart
    const fetchObservedWhenContinuationRan = fetchLog.total - fetchAtStart
    const statusAtPrimary = (await statusTextOf(harness.tools)).slice(0, 500)
    const definitionsAtPrimary = collectDefinitions(harness.tools)
    const connected = await waitConnected(harness.tools, { requireValidated, startedAt: timing.startedAt, timeoutMs })
    const fetchAtConnected = fetchLog.total - fetchAtStart
    const definitionsAtConnected = collectDefinitions(harness.tools)
    const toolNamesAtConnected = [...harness.tools.keys()]
    const statusAtConnected = connected.text
    return {
      group,
      pair,
      orderPosition,
      ok: true,
      primaryMs: round(primaryMs, 3),
      applyCallReturnMs: round(applyCallReturnMs, 3),
      backgroundConnectedMs: round(connected.ms, 3),
      fetchAtPrimary,
      fetchObservedWhenContinuationRan,
      fetchAtConnected,
      registeredCount: definitionsAtPrimary.toolCount,
      passthroughToolCount: definitionsAtPrimary.passthroughCount,
      allToolCountAtConnected: toolNamesAtConnected.length,
      definitionsDigest: definitionsAtPrimary.digest,
      passthroughDigest: definitionsAtPrimary.passthroughDigest,
      definitionsStableAfterConnect: definitionsAtPrimary.digest === definitionsAtConnected.digest,
      definitionsBytes: definitionsAtPrimary.bytes,
      registrationEvents: harness.registrationEvents,
      usedCache: fetchAtPrimary === 0 && primaryMs < 1000,
      statusAtPrimary,
      statusAtConnected: statusAtConnected.slice(0, 700),
      toolNamesAtConnected,
      definitions: definitionsAtPrimary.canonical,
    }
  } catch (error) {
    const info = sanitizeError(error, secrets)
    return {
      group,
      pair,
      orderPosition,
      ok: false,
      phase: error?.phase ?? null,
      error: info,
      fetchAtStartDelta: fetchLog.total - fetchAtStart,
    }
  } finally {
    try { harness.dispose() } catch {}
    await sleep(15)
  }
}

function readCacheFacts(cacheFile) {
  try {
    const raw = readFileSync(cacheFile, 'utf8')
    const parsed = JSON.parse(raw)
    const tools = Array.isArray(parsed.tools) ? parsed.tools : []
    return {
      exists: true,
      relativePath: CACHE_RELATIVE_PATH,
      bytes: Buffer.byteLength(raw, 'utf8'),
      version: parsed.version ?? null,
      savedAt: parsed.savedAt ?? null,
      savedAtIso: typeof parsed.savedAt === 'number' ? new Date(parsed.savedAt).toISOString() : null,
      topLevelKeys: Object.keys(parsed),
      toolCount: tools.length,
      toolNames: tools.map(tool => tool.name),
      toolFieldNames: [...new Set(tools.flatMap(tool => Object.keys(tool)))].sort(),
      containsCredentialLikeText: /access_token|refresh_token|Bearer\s|authorization|client_secret/i.test(raw),
      containsSongOrUrlLikeText: /acemusic\.ai\/mcp\/play|so_[A-Za-z0-9]|https?:\/\//i.test(raw),
    }
  } catch (error) {
    return { exists: false, relativePath: CACHE_RELATIVE_PATH, error: sanitizeError(error, []).message }
  }
}

async function bringUpOptimized({ plugin, expectedNames, credentialFile, fetchLog, readRecordLog, timeoutMs, secrets }) {
  const timing = { startedAt: 0 }
  const harness = createHarness({ timing, expectedNames, credentialFile, readRecordLog, fetchLog })
  try {
    timing.startedAt = performance.now()
    plugin.apply(harness.ctx)
    // Pre-warm may start with an empty cache, so tools only become available
    // after the first live tools/list. Poll with early error reporting instead
    // of waiting on the registration promise alone.
    const deadline = performance.now() + timeoutMs
    let lastText = ''
    let registeredMs = null
    while (performance.now() < deadline) {
      if (expectedNames.every(name => harness.tools.has(name))) {
        const at = harness.getAllRegisteredAt() ?? performance.now()
        registeredMs = at - timing.startedAt
        break
      }
      const text = await statusTextOf(harness.tools)
      if (text !== '') lastText = text
      if (text.includes('连接状态：error') || text.includes('连接状态：needs-auth')) {
        throw Object.assign(new Error(`optimized connect failed: ${text.slice(0, 300)}`), { phase: 'connect' })
      }
      await sleep(10)
    }
    if (registeredMs === null) {
      throw Object.assign(new Error(`timeout waiting optimized tools; registered=${harness.tools.size}/${expectedNames.length}; last status: ${lastText.slice(0, 300)}`), { phase: 'tools' })
    }
    const connected = await waitConnected(harness.tools, { requireValidated: true, startedAt: timing.startedAt, timeoutMs })
    return { harness, timing, primaryMs: registeredMs, backgroundConnectedMs: connected.ms, statusText: connected.text }
  } catch (error) {
    try { harness.dispose() } catch {}
    throw Object.assign(error, { sanitizeInfo: sanitizeError(error, secrets) })
  }
}

/** Real-network get_skill cold-vs-cache verification on a fresh optimized instance. */
async function validateSkillCache({ plugin, expectedNames, credentialFile, fetchLog, readRecordLog, timeoutMs, secrets, skillNames }) {
  const brought = await bringUpOptimized({ plugin, expectedNames, credentialFile, fetchLog, readRecordLog, timeoutMs, secrets })
  const { harness } = brought
  const tool = harness.tools.get('mcp__ace_music__get_skill')
  const result = {
    performed: Boolean(tool),
    group: 'optimized',
    startup: {
      primaryMs: round(brought.primaryMs, 3),
      backgroundConnectedMs: round(brought.backgroundConnectedMs, 3),
    },
    toolRegistered: Boolean(tool),
    cases: [],
    notes: 'Each case is a fresh name in a fresh apply(ctx) instance whose in-memory skillCache is empty. Call 1 must hit upstream; calls 2-3 must be served from the per-instance in-memory cache with zero upstream fetch. get_skill results are public documentation, not per-account data.',
  }
  try {
    if (!tool) return result
    for (const name of skillNames) {
      const entry = { args: { name }, calls: [], resultsIdentical: null, upstreamFetches: null, cacheHits: null }
      let firstJson = null
      const resultJsons = []
      for (let call = 1; call <= 3; call += 1) {
        const before = fetchLog.total
        const startedAt = performance.now()
        let value
        try {
          value = await tool.execute({ name }, {})
        } catch (error) {
          entry.calls.push({ call, ok: false, error: sanitizeError(error, secrets) })
          throw Object.assign(new Error(`get_skill(${name}) call ${call} failed: ${entry.calls.at(-1).error.type}`), { phase: 'get_skill' })
        }
        const ms = performance.now() - startedAt
        const fetchDelta = fetchLog.total - before
        const text = typeof value?.text === 'string' ? value.text : ''
        const normalized = { text, structuredContent: value?.structuredContent ?? null, aceMusic: value?.aceMusic ?? null }
        const json = JSON.stringify(normalized)
        if (call === 1) firstJson = json
        resultJsons.push(json)
        entry.calls.push({
          call,
          ok: true,
          ms: round(ms, 3),
          upstreamFetchDelta: fetchDelta,
          textBytes: Buffer.byteLength(text, 'utf8'),
          textChars: text.length,
          hasStructuredContent: Boolean(value?.structuredContent),
          resultJsonBytes: Buffer.byteLength(json, 'utf8'),
        })
        console.log(`[skill ${name} call ${call}/3] ${ms.toFixed(2)}ms upstreamFetches=${fetchDelta} textChars=${text.length}`)
      }
      entry.upstreamFetches = entry.calls.reduce((total, call) => total + call.upstreamFetchDelta, 0)
      entry.cacheHits = entry.calls.filter((call, index) => index > 0 && call.upstreamFetchDelta === 0).length
      entry.resultsIdentical = resultJsons.length === 3 && resultJsons.every(json => json === firstJson)
      entry.coldMs = entry.calls[0]?.ms ?? null
      const warmMs = entry.calls.slice(1).map(call => call.ms)
      entry.warmMs = warmMs
      entry.warmMedianMs = warmMs.length ? round([...warmMs].sort((a, b) => a - b)[Math.floor(warmMs.length / 2)], 3) : null
      entry.expectedPattern = { upstreamFetches: 1, cacheHits: 2 }
      entry.matchesExpected = entry.upstreamFetches === 1 && entry.cacheHits === 2
      result.cases.push(entry)
    }
  } finally {
    try { harness.dispose() } catch {}
    await sleep(15)
  }
  return result
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const startedAt = new Date()
  const access = loadAccess()
  const secrets = [access?.token, access?.refreshToken].filter(Boolean)
  const credentialFile = access?.credentialFile || process.env.ACE_MUSIC_CREDENTIALS_FILE || DEFAULT_CREDENTIAL_FILE

  const output = {
    benchmark: 'ace-music-hotstart-ab-optimized',
    schemaVersion: 1,
    status: 'running',
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    task: 'task-4',
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      release: release(),
      cpuModel: cpus()[0]?.model ?? null,
      logicalCpus: cpus().length,
      totalMemBytes: totalmem(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    target: {
      endpoint: 'https://acemusic.ai/mcp',
      baselineSource: 'bench-results/baseline/index.js (frozen git HEAD snapshot)',
      optimizedSource: 'index.js (working tree)',
      perPostTimeoutMsInBenchmark: PER_POST_TIMEOUT_MS,
      pluginSourceTimeoutMs: 120_000,
      method: 'Interleaved A/B pairs in one process; order alternates each pair (odd: A then B, even: B then A). Same fake DSH ctx factory, same real credential file, same real endpoint. Registration timestamps captured inside ctx.tools.register. Every B run waits for background live validation before dispose. B cache in isolated temp DSH_HOME, pre-warmed once.',
      isolation: {
        tempDir: 'private mkdtemp for TEMP/TMP and DSH_HOME',
        dshHome: 'isolated temp DSH_HOME (not real ~/.dsh)',
        cacheRelativePath: CACHE_RELATIVE_PATH,
        credentialSource: access?.source ?? null,
        credentialFileReadByFakeCtx: 'real DSH credential file (readRecord-equivalent)',
      },
    },
    credential: access ? {
      source: access.source,
      expiresAt: access.expiresAtIso,
      remainingMsAtStart: access.remainingMsAtStart,
    } : null,
    sources: {
      baselineIndexSha256: existsSync(BASELINE_PLUGIN) ? sha256File(BASELINE_PLUGIN) : null,
      optimizedIndexSha256: sha256File(CURRENT_PLUGIN),
      optimizedClientSha256: sha256File(path.join(REPO_ROOT, 'client.js')),
      baselineClientSha256: sha256File(path.join(REPO_ROOT, 'bench-results', 'baseline', 'client.js')),
      gitHead: null,
    },
    expectedTools: { upstreamToolNames: [], expectedMcpNames: [], counts: null },
    realDshHomeIsolation: null,
    prewarm: null,
    results: { baseline: [], optimized: [] },
    toolDefinitions: null,
    skillCacheValidation: null,
    fetchLog: { total: 0, byUrl: {} },
    failures: [],
    comparisons: null,
    notes: [],
  }

  if (!access || (access.expiresAt !== null && access.expiresAt - Date.now() <= MIN_REMAINING_MS)) {
    output.status = 'aborted'
    output.error = 'Access token missing or expiring within 120 s; refusing to run/refresh.'
    output.finishedAt = new Date().toISOString()
    writeOutputs(options, output, [], secrets)
    console.error(output.error)
    process.exitCode = 1
    return
  }
  if (access.source.startsWith('environment') || !existsSync(credentialFile)) {
    output.status = 'aborted'
    output.error = 'A/B benchmark needs the real DSH credential file (not only an env token) so the fake ctx readRecord can return the real grant.'
    output.finishedAt = new Date().toISOString()
    writeOutputs(options, output, [], secrets)
    console.error(output.error)
    process.exitCode = 1
    return
  }
  try {
    output.sources.gitHead = (await import('node:child_process')).execSync('git rev-parse HEAD', { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
  } catch {}

  // Expected tool names: from the real baseline live run (10 upstream tools).
  let upstreamNames = []
  try {
    const live = JSON.parse(readFileSync(path.join(REPO_ROOT, 'bench-results', 'baseline-live.json'), 'utf8'))
    if (Array.isArray(live.results?.freshSession?.toolNames)) upstreamNames = live.results.freshSession.toolNames
  } catch {}
  if (upstreamNames.length === 0) upstreamNames = ['create_song', 'continue_score', 'upload_audio', 'get_skill', 'get_song', 'show_songs', 'download_song', 'list_songs', 'show_upgrade', 'get_account']
  const expectedMcpNames = [...new Set(upstreamNames.map(name => name.startsWith('mcp__ace_music__') ? name : `mcp__ace_music__${name}`))].sort()
  output.expectedTools = {
    upstreamToolNames: upstreamNames,
    expectedMcpNames,
    counts: { upstream: upstreamNames.length, expectedMcp: expectedMcpNames.length },
  }

  // Isolation setup: TEMP/TMP (status file) + DSH_HOME (tool manifest cache).
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'ace-music-ab-'))
  const dshHome = path.join(tempRoot, 'dsh-home')
  mkdirSync(dshHome, { recursive: true })
  const cacheFile = path.join(dshHome, 'cache', 'dsh-acemusic-cmcp', 'tools-manifest.json')
  const previousEnv = { TEMP: process.env.TEMP, TMP: process.env.TMP, DSH_HOME: process.env.DSH_HOME }
  process.env.TEMP = tempRoot
  process.env.TMP = tempRoot
  process.env.DSH_HOME = dshHome
  const realCacheFile = path.join(homedir(), '.dsh', 'cache', 'dsh-acemusic-cmcp', 'tools-manifest.json')
  const realCacheBefore = existsSync(realCacheFile) ? { exists: true, mtimeMs: statSync(realCacheFile).mtimeMs } : { exists: false }

  // Network fetch wrapper shared by both groups. 30 s cap, count by URL, no headers.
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
      const timeoutSignal = AbortSignal.timeout(PER_POST_TIMEOUT_MS)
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

  const readRecordLog = []
  const csvRows = []
  let baselinePlugin
  let optimizedPlugin
  let runs = { baseline: [], optimized: [] }

  try {
    baselinePlugin = await import(`${pathToFileURL(BASELINE_PLUGIN).href}?ab=baseline-${Date.now()}`)
    optimizedPlugin = await import(`${pathToFileURL(CURRENT_PLUGIN).href}?ab=optimized-${Date.now()}`)
    if (typeof baselinePlugin.apply !== 'function' || typeof optimizedPlugin.apply !== 'function') throw new Error('plugin module does not export apply(ctx)')
    console.log(`[ab] A=${path.relative(REPO_ROOT, BASELINE_PLUGIN)} B=index.js expectedMcpTools=${expectedMcpNames.length} pairs=${options.pairs}`)
    console.log(`[ab] isolated DSH_HOME=${dshHome.startsWith(tempRoot) ? '<temp>' : dshHome} cache=${CACHE_RELATIVE_PATH}`)

    /* ----------------------- pre-warm B once ----------------------- */
    const prewarm = { attempts: [], ok: false }
    for (let attempt = 1; attempt <= options.prewarmAttempts && !prewarm.ok; attempt += 1) {
      const fetchBefore = fetchLog.total
      const attemptStartedAt = performance.now()
      try {
        const brought = await bringUpOptimized({ plugin: optimizedPlugin, expectedNames: expectedMcpNames, credentialFile, fetchLog, readRecordLog, timeoutMs: options.timeoutMs, secrets })
        const facts = readCacheFacts(cacheFile)
        prewarm.attempts.push({
          attempt,
          ok: true,
          primaryMs: round(brought.primaryMs, 3),
          backgroundConnectedMs: round(brought.backgroundConnectedMs, 3),
          fetches: fetchLog.total - fetchBefore,
          cacheFileExists: facts.exists,
          cacheFileBytes: facts.bytes ?? null,
          cacheToolCount: facts.toolCount ?? null,
        })
        brought.harness.dispose()
        await sleep(20)
        prewarm.cache = facts
        prewarm.ok = facts.exists && facts.toolCount === upstreamNames.length
        if (!facts.exists) throw new Error('prewarm did not create the tool manifest cache')
        if (facts.toolCount !== upstreamNames.length) throw new Error(`prewarm cache has ${facts.toolCount} tools, expected ${upstreamNames.length}`)
        console.log(`[ab] prewarm ok attempt ${attempt}: primary=${prewarm.attempts.at(-1).primaryMs}ms background=${prewarm.attempts.at(-1).backgroundConnectedMs}ms cache=${facts.bytes ?? '?'}B tools=${facts.toolCount ?? '?'}`)
      } catch (error) {
        const info = sanitizeError(error, secrets)
        prewarm.attempts.push({ attempt, ok: false, error: info, totalMs: round(performance.now() - attemptStartedAt, 3) })
        output.failures.push({ phase: 'prewarm', attempt, ...info })
        console.error(`[ab] prewarm attempt ${attempt} failed (${info.type}): ${info.message}`)
        await sleep(800 * attempt)
      }
    }
    output.prewarm = prewarm
    if (!prewarm.ok) throw new Error(`prewarm failed after ${options.prewarmAttempts} attempts; cannot measure warm B`)

    /* ----------------------- interleaved A/B pairs ----------------------- */
    for (let pair = 1; pair <= options.pairs; pair += 1) {
      const order = pair % 2 === 1 ? ['baseline', 'optimized'] : ['optimized', 'baseline']
      let pairOk = true
      for (let position = 0; position < order.length; position += 1) {
        const group = order[position]
        const plugin = group === 'baseline' ? baselinePlugin : optimizedPlugin
        const requireValidated = group === 'optimized'
        let done = false
        let lastFailure = null
        for (let attempt = 1; attempt <= 3 && !done; attempt += 1) {
          const run = await runOne({
            group, plugin, requireValidated, expectedNames: expectedMcpNames, credentialFile,
            fetchLog, readRecordLog, timeoutMs: options.timeoutMs, pair, orderPosition: position + 1, secrets,
          })
          if (run.ok) {
            runs[group].push(run)
            csvRows.push({
              pair, group, orderPosition: position + 1, ok: true, primaryMs: run.primaryMs,
              applyCallReturnMs: run.applyCallReturnMs, backgroundConnectedMs: run.backgroundConnectedMs,
              fetchAtPrimary: run.fetchAtPrimary, fetchAtConnected: run.fetchAtConnected,
              toolCount: run.registeredCount, note: run.usedCache ? 'cache-warm' : 'live',
            })
            done = true
            const other = group === 'baseline' ? 'B' : 'A'
            console.log(`[ab pair ${pair}/${options.pairs} ${group === 'baseline' ? 'A' : 'B'}${position + 1}] tools=${run.primaryMs}ms bg-connect=${run.backgroundConnectedMs}ms fetches@tools=${run.fetchAtPrimary} fetches@connected=${run.fetchAtConnected} (next ${other})`)
          } else {
            lastFailure = { pair, group, attempt, ...run.error }
            output.failures.push({ phase: 'run', ...lastFailure })
            console.error(`[ab pair ${pair} ${group} attempt ${attempt}] FAILED (${run.error.type}): ${run.error.message}`)
            await sleep(600 * attempt)
          }
        }
        if (!done) {
          pairOk = false
          csvRows.push({ pair, group, orderPosition: position + 1, ok: false, note: lastFailure ? `${lastFailure.type}: ${lastFailure.message}` : 'failed' })
        }
      }
      if (!pairOk) console.error(`[ab] pair ${pair} incomplete; continuing with remaining pairs`)
    }

    /* ------------------- B get_skill cache validation ------------------- */
    try {
      output.skillCacheValidation = await validateSkillCache({
        plugin: optimizedPlugin, expectedNames: expectedMcpNames, credentialFile,
        fetchLog, readRecordLog, timeoutMs: options.timeoutMs, secrets, skillNames: ['score-format', 'lyrics'],
      })
      for (const entry of output.skillCacheValidation.cases) {
        for (const call of entry.calls) {
          csvRows.push({
            pair: '-', group: 'optimized-skill', orderPosition: call.call, ok: call.ok,
            primaryMs: call.ms, applyCallReturnMs: null, backgroundConnectedMs: null,
            fetchAtPrimary: call.upstreamFetchDelta, fetchAtConnected: null,
            toolCount: null, note: `get_skill name=${entry.args.name} call=${call.call} textChars=${call.textChars}`,
          })
        }
        console.log(`[skill ${entry.args.name}] cold=${entry.coldMs}ms warm=${JSON.stringify(entry.warmMs)}ms upstreamFetches=${entry.upstreamFetches} cacheHits=${entry.cacheHits} matchesExpected=${entry.matchesExpected}`)
      }
    } catch (error) {
      const info = sanitizeError(error, secrets)
      output.skillCacheValidation = { performed: false, error: info }
      output.failures.push({ phase: 'get_skill-validation', ...info })
      console.error(`[ab] get_skill validation failed (${info.type}): ${info.message}`)
    }
  } finally {
    globalThis.fetch = realFetch
    process.env.TEMP = previousEnv.TEMP
    process.env.TMP = previousEnv.TMP
    if (previousEnv.DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousEnv.DSH_HOME
  }

  /* ------------------------------ analysis ------------------------------ */
  const baselineRuns = runs.baseline.filter(run => run.ok)
  const optimizedRuns = runs.optimized.filter(run => run.ok)
  const realCacheAfter = existsSync(realCacheFile) ? { exists: true, mtimeMs: statSync(realCacheFile).mtimeMs } : { exists: false }
  output.realDshHomeIsolation = {
    realDshHomeCachePath: '~/.dsh/cache/dsh-acemusic-cmcp/tools-manifest.json',
    before: realCacheBefore,
    after: realCacheAfter,
    unchanged: realCacheBefore.exists === realCacheAfter.exists && realCacheBefore.mtimeMs === realCacheAfter.mtimeMs,
    note: 'The real ~/.dsh tool-manifest cache was untouched; B wrote only to the isolated temp DSH_HOME.',
  }
  output.results.baseline = baselineRuns
  output.results.optimized = optimizedRuns
  output.fetchLog = { total: fetchLog.total, byUrl: fetchLog.byUrl, calls: fetchLog.calls }
  output.credentialReads = {
    count: readRecordLog.length,
    successful: readRecordLog.filter(item => item.ok).length,
    summaryMs: summarize(readRecordLog.map(item => item.ms)),
    note: 'Reads made by the real plugin paths through the fake ctx readRecord-equivalent (file read + YAML record extraction). B warm path pays one read before cache registration; every upstream RPC in background validation pays one more.',
  }

  const primary = { baseline: summarize(baselineRuns.map(run => run.primaryMs)), optimized: summarize(optimizedRuns.map(run => run.primaryMs)) }
  const background = { baseline: summarize(baselineRuns.map(run => run.backgroundConnectedMs)), optimized: summarize(optimizedRuns.map(run => run.backgroundConnectedMs)) }
  const applyReturn = { baseline: summarize(baselineRuns.map(run => run.applyCallReturnMs)), optimized: summarize(optimizedRuns.map(run => run.applyCallReturnMs)) }
  const fetchAtPrimary = {
    baseline: baselineRuns.reduce((acc, run) => { acc[run.fetchAtPrimary] = (acc[run.fetchAtPrimary] ?? 0) + 1; return acc }, {}),
    optimized: optimizedRuns.reduce((acc, run) => { acc[run.fetchAtPrimary] = (acc[run.fetchAtPrimary] ?? 0) + 1; return acc }, {}),
  }
  const fetchAtConnected = {
    baseline: baselineRuns.reduce((acc, run) => { acc[run.fetchAtConnected] = (acc[run.fetchAtConnected] ?? 0) + 1; return acc }, {}),
    optimized: optimizedRuns.reduce((acc, run) => { acc[run.fetchAtConnected] = (acc[run.fetchAtConnected] ?? 0) + 1; return acc }, {}),
  }
  const speedup = {
    medianRatioBaselineOverOptimized: primary.baseline.median && primary.optimized.median ? round(primary.baseline.median / primary.optimized.median, 2) : null,
    p95RatioBaselineOverOptimized: primary.baseline.p95 && primary.optimized.p95 ? round(primary.baseline.p95 / primary.optimized.p95, 2) : null,
    worstCaseRatioSlowestOptimizedVsFastestBaseline: primary.optimized.max && primary.baseline.min ? round(primary.baseline.min / primary.optimized.max, 2) : null,
    optimizedFasterThanFastestBaselineCount: optimizedRuns.filter(run => primary.baseline.min !== null && run.primaryMs < primary.baseline.min).length,
    baselineFasterThanSlowestOptimizedCount: baselineRuns.filter(run => primary.optimized.max !== null && run.primaryMs < primary.optimized.max).length,
    optimizedRunsUsingCacheCount: optimizedRuns.filter(run => run.usedCache).length,
    baselineRunsWithLiveFetchCount: baselineRuns.filter(run => run.fetchAtPrimary > 0).length,
  }
  output.comparisons = {
    primaryAllToolsRegistered: primary,
    backgroundConnectedValidated: background,
    applyCallReturnMs: applyReturn,
    fetchCountAtPrimaryMoment: fetchAtPrimary,
    fetchCountAtConnected: fetchAtConnected,
    speedup,
    interpretation: 'Primary = apply → all 10 mcp__ace_music__* tools registered. Baseline registers only after initialize + notifications/initialized + tools/list; warm optimized registers from the local manifest before any network fetch, then validates in the background. fetchCountAtPrimaryMoment is sampled synchronously inside ctx.tools.register at the exact registration instant (B: 0 upstream fetches; A: 3), not from the later async continuation. backgroundConnectedValidated is the reference time until the background validation finishes; compare B background with A primary/background to show validation still costs a full network round trip.',
  }

  /* ----------------------- tool definition equality ----------------------- */
  const firstBaseline = baselineRuns[0]
  const firstOptimized = optimizedRuns[0]
  if (firstBaseline && firstOptimized) {
    const baselineDigests = [...new Set(baselineRuns.map(run => run.definitionsDigest))]
    const optimizedDigests = [...new Set(optimizedRuns.map(run => run.definitionsDigest))]
    const baselineNames = JSON.stringify(firstBaseline.toolNamesAtConnected)
    const optimizedNames = JSON.stringify(firstOptimized.toolNamesAtConnected)
    const differences = []
    const bMap = new Map(firstBaseline.definitions.map(tool => [tool.name, tool]))
    const oMap = new Map(firstOptimized.definitions.map(tool => [tool.name, tool]))
    for (const name of new Set([...bMap.keys(), ...oMap.keys()])) {
      const b = bMap.get(name)
      const o = oMap.get(name)
      if (!b || !o) { differences.push({ name, issue: !b ? 'missing-in-baseline' : 'missing-in-optimized' }); continue }
      if (b.description !== o.description) differences.push({ name, issue: 'description-differs', baselineBytes: Buffer.byteLength(b.description), optimizedBytes: Buffer.byteLength(o.description) })
      if (JSON.stringify(b.parameters) !== JSON.stringify(o.parameters)) differences.push({ name, issue: 'inputSchema-differs' })
    }
    output.toolDefinitions = {
      baseline: {
        source: 'live tools/list → registerUpstreamTools (A)',
        digest: firstBaseline.definitionsDigest,
        passthroughDigest: firstBaseline.passthroughDigest,
        bytes: firstBaseline.definitionsBytes,
        toolCount: firstBaseline.registeredCount,
        passthroughCount: firstBaseline.passthroughToolCount,
        toolNames: firstBaseline.definitions.map(tool => tool.name),
        stableAcrossRuns: baselineDigests.length === 1,
        definitions: firstBaseline.definitions,
      },
      optimized: {
        source: 'local tool-manifest cache → registerUpstreamTools (B)',
        digest: firstOptimized.definitionsDigest,
        passthroughDigest: firstOptimized.passthroughDigest,
        bytes: firstOptimized.definitionsBytes,
        toolCount: firstOptimized.registeredCount,
        passthroughCount: firstOptimized.passthroughToolCount,
        toolNames: firstOptimized.definitions.map(tool => tool.name),
        stableAcrossRuns: optimizedDigests.length === 1,
        definitions: firstOptimized.definitions,
      },
      equality: {
        allMcpToolNamesEqual: baselineNames === optimizedNames,
        allMcpDefinitionsDigestEqual: firstBaseline.definitionsDigest === firstOptimized.definitionsDigest,
        passthroughDefinitionsDigestEqual: firstBaseline.passthroughDigest === firstOptimized.passthroughDigest,
        nameDescriptionInputSchemaEqual: differences.length === 0,
        differences,
        comparedFields: ['name', 'description', 'parameters (inputSchema)'],
        toolCountCompared: firstBaseline.registeredCount,
        note: 'A definitions come from the live tools/list response; B definitions come from the warm manifest cache. Canonical JSON sorts object keys recursively; the digest covers name, description and inputSchema for every mcp__ace_music__* tool.',
      },
    }
  }
  output.prewarm = output.prewarm ?? null
  const cacheAfterRuns = readCacheFacts(cacheFile)
  output.toolManifestCache = {
    afterPrewarm: output.prewarm?.cache ?? null,
    afterRuns: cacheAfterRuns,
    readFromRealDshHome: false,
    note: 'Cache file content contains only public tool metadata (name/description/inputSchema) + version/savedAt; no credentials, song ids or URLs.',
  }

  /* ------------------------------ finish ------------------------------ */
  const failuresInRuns = output.failures.filter(item => item.phase === 'run' || item.phase === 'prewarm')
  const enough = baselineRuns.length >= options.pairs && optimizedRuns.length >= options.pairs
  output.status = enough && output.skillCacheValidation?.performed && output.skillCacheValidation.cases.every(item => item.matchesExpected) && output.toolDefinitions?.equality?.nameDescriptionInputSchemaEqual ? 'ok' : enough ? 'partial' : 'failed'
  output.failureCount = output.failures.length
  output.notes = [
    'MEASURED: real baseline snapshot and real optimized index.js imported read-only in one process, each with fresh ctx/tools/session per run; real DSH credential file and real upstream; serial runs; every POST capped at 30 s.',
    'The fake DSH ctx mimics test/ace-music-regression.test.mjs; it is not DSH itself. DSH HTTP/auth/plugin loader overhead is excluded for both groups equally.',
    'B warm runs still pay background validation (initialize + notifications/initialized + tools/list) after tools are already available; B each run waits for it before dispose, so no run overlaps another. Its time is reported separately as backgroundConnectedValidated.',
    'Cache is isolated in a temp DSH_HOME; credential helper reads the real ~/.dsh credential file; the real ~/.dsh cache was not touched. Pre-warm is uncounted; measured B runs all start with the pre-warmed manifest present.',
    'No create_song/upload or other write/billable tool was called; only initialize, notifications/initialized, tools/list and get_skill (public documentation) plus local route/tool paths.',
    'get_skill cases use fresh apply instances in the same process; each instance has an empty in-memory skillCache. score-format and lyrics were not called before these cases.',
  ]
  output.finishedAt = new Date().toISOString()
  output.durationMs = new Date(output.finishedAt).getTime() - startedAt.getTime()
  output.remainingTokenSecAtEnd = access.expiresAt ? Math.round((access.expiresAt - Date.now()) / 1000) : null

  // Cleanup isolated temp tree after facts are captured.
  try {
    rmSync(tempRoot, { recursive: true, force: true })
    output.isolationCleanup = { removed: true }
  } catch {
    output.isolationCleanup = { removed: false }
  }

  writeOutputs(options, output, csvRows, secrets)
  console.log(`[ab] status=${output.status} runs A=${baselineRuns.length} B=${optimizedRuns.length} failures=${output.failures.length}`)
  console.log(`[ab] A primary median=${primary.baseline.median}ms p95=${primary.baseline.p95}ms min=${primary.baseline.min} max=${primary.baseline.max}`)
  console.log(`[ab] B primary median=${primary.optimized.median}ms p95=${primary.optimized.p95}ms min=${primary.optimized.min} max=${primary.optimized.max}`)
  console.log(`[ab] speedup median=${speedup.medianRatioBaselineOverOptimized}x p95=${speedup.p95RatioBaselineOverOptimized}x worst-vs-best=${speedup.worstCaseRatioSlowestOptimizedVsFastestBaseline}x`)
  console.log(`[ab] A background connected median=${background.baseline.median}ms | B background connected/validated median=${background.optimized.median}ms`)
  if (output.toolDefinitions) console.log(`[ab] definitionsEqual=${output.toolDefinitions.equality.nameDescriptionInputSchemaEqual} digestEqual=${output.toolDefinitions.equality.allMcpDefinitionsDigestEqual} compared=${output.toolDefinitions.equality.toolCountCompared} diffs=${output.toolDefinitions.equality.differences.length}`)
  console.log(`[ab] wrote ${path.resolve(options.out)} and ${path.resolve(options.csv)}`)
}

function writeOutputs(options, output, csvRows, secrets) {
  const jsonText = JSON.stringify(output, null, 2) + '\n'
  const header = ['pair', 'group', 'orderPosition', 'ok', 'primaryMs', 'applyCallReturnMs', 'backgroundConnectedMs', 'fetchAtPrimary', 'fetchAtConnected', 'toolCount', 'note']
  const csvText = [header.join(','), ...csvRows.map(row => header.map(column => csvCell(row[column])).join(','))].join('\n') + '\n'
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8 && (jsonText.includes(secret) || csvText.includes(secret))) {
      throw new Error('Refusing to write A/B output: credential value detected.')
    }
  }
  const outPath = path.resolve(options.out)
  mkdirSync(path.dirname(outPath), { recursive: true })
  writeFileSync(outPath, jsonText, 'utf8')
  const csvPath = path.resolve(options.csv)
  mkdirSync(path.dirname(csvPath), { recursive: true })
  writeFileSync(csvPath, csvText, 'utf8')
}

main().catch(error => {
  console.error('[ab] fatal:', sanitizeError(error, []).message)
  process.exitCode = 1
})
