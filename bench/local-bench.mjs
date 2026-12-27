#!/usr/bin/env node
/**
 * Local (non-network) overhead baseline for the ACE Music connector.
 *
 * The pure functions measured here (`normalizeResult`, `decodeRpcResponse`,
 * `safeHttpsUrl`, `asNumber`, `textFromMcpContent`) are not exported by
 * index.js. To benchmark the real code without modifying the source, this
 * script reads index.js@HEAD, extracts those function declarations verbatim,
 * and evaluates only those declarations in an isolated `new Function` scope.
 * The source hash is recorded and checked against the baseline snapshot.
 *
 * `publish()` and the credential read are closure/IO operations, so they are
 * measured as equivalents that mirror the exact operations in index.js:
 *   • credential: readFileSync + YAML-record extraction (readRecord equivalent)
 *   • publish:   JSON.stringify(state, null, 2) → writeFileSync(tmp) → renameSync
 *
 * One real read-only `get_song` call is made to capture a representative
 * payload for parse/normalize benchmarks. Its network time is not included in
 * any local measurement.
 *
 * Usage:
 *   node bench/local-bench.mjs
 *   node bench/local-bench.mjs --out=bench-results/baseline-local.json
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, release, tmpdir, totalmem } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_CREDENTIAL_FILE, grantFromYamlText, loadAccess, readGrantFromFile, redactSecrets,
} from './lib/credentials.mjs'
import { McpBenchClient, sanitizeError } from './lib/mcp.mjs'
import { round, summarize } from './lib/stats.mjs'

const DEFAULT_SONG_ID = 'so_dd9999ccd8c54d78adbe2e5d'
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MIN_REMAINING_MS = 60_000

function parseArgs(argv) {
  const options = {
    out: 'bench-results/baseline-local.json',
    csv: 'bench-results/baseline-local.csv',
    ids: [process.env.ACE_BENCH_SONG_ID || DEFAULT_SONG_ID],
    iterations: 100,
    pureIterations: 500,
    capture: true,
  }
  for (const arg of argv) {
    const match = /^--([^=]+)=(.*)$/.exec(arg)
    if (!match) continue
    const [, key, value] = match
    if (key === 'out') options.out = value
    else if (key === 'csv') options.csv = value
    else if (key === 'ids') options.ids = value.split(',').map(id => id.trim()).filter(Boolean)
    else if (key === 'iterations') options.iterations = Math.max(10, Number(value) || 100)
    else if (key === 'pure-iterations') options.pureIterations = Math.max(10, Number(value) || 500)
    else if (key === 'no-capture') options.capture = false
  }
  return options
}

/* ------------------------- source extraction ------------------------ */

function isRegexStart(source, index) {
  let j = index - 1
  while (j >= 0 && /\s/.test(source[j])) j -= 1
  if (j < 0) return true
  if ('=(,:[!&|?{};+-*%<>~^'.includes(source[j])) return true
  return source.slice(Math.max(0, j - 5), j + 1).endsWith('return')
}

/** Extract a top-level `function name(...) { ... }` declaration by brace matching. */
function extractFunctionSource(source, name) {
  let start = source.indexOf(`function ${name}(`)
  if (start < 0) throw new Error(`function ${name} not found in index.js`)
  // Keep the `async` keyword of async functions (decodeRpcResponse is async).
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6
  let index = source.indexOf('{', start)
  if (index < 0) throw new Error(`function ${name} has no body`)
  let depth = 0
  let state = 'code'
  let quote = ''
  for (; index < source.length; index += 1) {
    const char = source[index]
    const next = source[index + 1]
    if (state === 'code') {
      if (char === '/' && next === '/') { state = 'line'; index += 1; continue }
      if (char === '/' && next === '*') { state = 'block'; index += 1; continue }
      if (char === "'" || char === '"' || char === '`') { state = 'string'; quote = char; continue }
      if (char === '/' && isRegexStart(source, index)) { state = 'regex'; continue }
      if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) return source.slice(start, index + 1)
      }
    } else if (state === 'string') {
      if (char === '\\') { index += 1; continue }
      if (char === quote) state = 'code'
    } else if (state === 'line') {
      if (char === '\n') state = 'code'
    } else if (state === 'block') {
      if (char === '*' && next === '/') { state = 'code'; index += 1 }
    } else if (state === 'regex') {
      if (char === '\\') { index += 1; continue }
      if (char === '[') state = 'regexClass'
      else if (char === '/') state = 'code'
    } else if (state === 'regexClass') {
      if (char === '\\') { index += 1; continue }
      if (char === ']') state = 'regex'
    }
  }
  throw new Error(`unterminated function ${name}`)
}

function loadBaselineFunctions(indexSource) {
  const names = ['safeHttpsUrl', 'asNumber', 'textFromMcpContent', 'normalizeResult', 'decodeRpcResponse']
  const sources = Object.fromEntries(names.map(name => [name, extractFunctionSource(indexSource, name)]))
  const body = `${sources.safeHttpsUrl}\n${sources.asNumber}\n${sources.textFromMcpContent}\n${sources.normalizeResult}\n${sources.decodeRpcResponse}\nreturn { safeHttpsUrl, asNumber, textFromMcpContent, normalizeResult, decodeRpcResponse };`
  // eslint-disable-next-line no-new-func
  let factory
  try {
    factory = new Function(body)
  } catch (error) {
    const detail = names.map(name => `${name}: len=${sources[name].length} head=${JSON.stringify(sources[name].slice(0, 50))} tail=${JSON.stringify(sources[name].slice(-50))}`).join(' | ')
    throw new Error(`${error.message} [${detail}]`)
  }
  return { functions: factory(), sources, names }
}

/* ---------------------------- measurement --------------------------- */

async function measureAsync(label, iterations, fn, { warmup = 10, digits = 4 } = {}) {
  for (let i = 0; i < warmup; i += 1) await fn(i)
  const samples = []
  for (let i = 0; i < iterations; i += 1) {
    const startedAt = performance.now()
    await fn(i)
    samples.push(performance.now() - startedAt)
  }
  return { label, iterations, warmupIterations: warmup, summary: summarize(samples, { digits }), samplesMs: samples.map(value => round(value, digits)) }
}

function measureSync(label, iterations, fn, { warmup = 10, digits = 4 } = {}) {
  for (let i = 0; i < warmup; i += 1) fn(i)
  const samples = []
  for (let i = 0; i < iterations; i += 1) {
    const startedAt = performance.now()
    fn(i)
    samples.push(performance.now() - startedAt)
  }
  return { label, iterations, warmupIterations: warmup, summary: summarize(samples, { digits }), samplesMs: samples.map(value => round(value, digits)) }
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const startedAt = new Date()
  const access = loadAccess()
  const secrets = [access?.token, access?.refreshToken].filter(Boolean)
  const indexPath = path.join(REPO_ROOT, 'index.js')
  const indexSource = readFileSync(indexPath, 'utf8')
  const indexSha256 = createHash('sha256').update(indexSource).digest('hex')
  let baselineMeta = null
  try { baselineMeta = JSON.parse(readFileSync(path.join(REPO_ROOT, 'bench-results', 'baseline', 'metadata.json'), 'utf8').replace(/^\uFEFF/, '')) } catch {}
  const baselineSha = baselineMeta?.files?.find(file => file.path === 'index.js')?.sha256 ?? null

  const output = {
    benchmark: 'ace-music-local-baseline',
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
    baselineSource: {
      path: indexPath,
      sha256: indexSha256,
      expectedSha256FromBaselineMetadata: baselineSha,
      matchesBaselineSnapshot: baselineSha === null ? null : baselineSha === indexSha256,
      extraction: 'Pure functions extracted verbatim from index.js at run time and evaluated in an isolated new Function scope. No source file was modified. publish() and credential read are measured as exact-operation equivalents (see notes).',
      extractedFunctions: [],
    },
    credential: access ? {
      source: access.source,
      expiresAt: access.expiresAtIso,
      remainingMsAtStart: access.remainingMsAtStart,
      credentialFile: access.credentialFile,
    } : null,
    capture: null,
    measurements: {},
    notes: [],
  }

  if (!access || (access.expiresAt !== null && access.expiresAt - Date.now() <= MIN_REMAINING_MS)) {
    output.status = 'aborted'
    output.error = 'Access token missing or expiring within 60 s; refusing to run/refresh. Local credential/parse/publish measurements do not strictly need a valid token, but the payload capture does.'
    output.finishedAt = new Date().toISOString()
    writeFileSync(path.resolve(options.out), JSON.stringify(output, null, 2) + '\n', 'utf8')
    console.error(output.error)
    process.exitCode = 1
    return
  }

  /* 1. Real payload capture (one read-only get_song). */
  let rawGetSong = null
  let getSongContentType = ''
  let getSongRpcId = null
  let toolList = []
  let serverInfo = null
  // The upstream connection occasionally drops a fetch; retry the capture a few
  // times with spacing so one transient network blip does not void the local run.
  const captureAttempts = []
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const client = new McpBenchClient({ token: access.token })
    const attemptStartedAt = performance.now()
    try {
      const opened = await client.openFreshSession()
      serverInfo = opened.initialize.serverInfo
      const listed = await client.toolsList()
      toolList = Array.isArray(listed.result?.tools) ? listed.result.tools.map(tool => tool?.name).filter(name => typeof name === 'string') : []
      const called = await client.getSong(options.ids)
      rawGetSong = called.raw
      getSongContentType = called.contentType
      getSongRpcId = called.id
      const parsed = JSON.parse(called.raw)
      const message = Array.isArray(parsed) ? parsed.find(item => item && item.id === called.id) : parsed
      const observation = message?.result?.structuredContent?.songs?.map(song => ({ id: song.id, status: song.status })) ?? []
      captureAttempts.push({ attempt, ok: true, totalMs: round(performance.now() - attemptStartedAt, 3) })
      output.capture = {
        performed: true,
        attempt,
        attempts: captureAttempts,
        request: `tools/call get_song ids=[${options.ids.join(',')}]`,
        contentType: getSongContentType,
        bytes: called.bytes,
        rpcId: called.id,
        toolCount: toolList.length,
        toolNames: toolList,
        songs: observation,
        songCount: observation.length,
        linkKindsPresent: Object.keys(message?.result?._meta?.['acemusic/player']?.links ?? {}),
        serverInfo,
      }
      break
    } catch (error) {
      const info = sanitizeError(error, secrets)
      captureAttempts.push({ attempt, ok: false, error: info, totalMs: round(performance.now() - attemptStartedAt, 3) })
      if (attempt < 3) await sleep(1000 * attempt)
    }
  }
  if (rawGetSong === null) {
    output.capture = { performed: false, attempts: captureAttempts }
    output.status = 'failed'
    output.error = `Payload capture failed after 3 attempts (${captureAttempts.at(-1)?.error?.type}): ${captureAttempts.at(-1)?.error?.message}`
    output.finishedAt = new Date().toISOString()
    writeFileSync(path.resolve(options.out), JSON.stringify(output, null, 2) + '\n', 'utf8')
    console.error(output.error)
    process.exitCode = 1
    return
  }

  const parsedRaw = JSON.parse(rawGetSong)
  const message = Array.isArray(parsedRaw) ? parsedRaw.find(item => item && item.id === getSongRpcId) : parsedRaw
  const realResult = message?.result ?? {}
  const compactRaw = JSON.stringify(parsedRaw)
  const syntheticSse = `event: message\ndata: ${compactRaw}\n\n`

  /* 2. Load the real pure functions from the baseline source. */
  let baselineFunctions
  try {
    baselineFunctions = loadBaselineFunctions(indexSource)
  } catch (error) {
    output.status = 'failed'
    output.error = `Could not extract pure functions from index.js: ${error.message}`
    output.finishedAt = new Date().toISOString()
    writeFileSync(path.resolve(options.out), JSON.stringify(output, null, 2) + '\n', 'utf8')
    console.error(output.error)
    process.exitCode = 1
    return
  }
  const { normalizeResult, decodeRpcResponse } = baselineFunctions.functions
  output.baselineSource.extractedFunctions = baselineFunctions.names.map(name => ({
    name,
    bytes: Buffer.byteLength(baselineFunctions.sources[name], 'utf8'),
    sha256: createHash('sha256').update(baselineFunctions.sources[name]).digest('hex'),
  }))

  /* 3. Sanity-check the extracted functions against the real payload. */
  const fakeJsonResponse = { headers: { get: name => (String(name).toLowerCase() === 'content-type' ? getSongContentType : null) }, text: async () => rawGetSong }
  const fakeSseResponse = { headers: { get: name => (String(name).toLowerCase() === 'content-type' ? 'text/event-stream' : null) }, text: async () => syntheticSse }
  const decodedJson = await decodeRpcResponse(fakeJsonResponse, getSongRpcId)
  const decodedSse = await decodeRpcResponse(fakeSseResponse, getSongRpcId)
  if (!decodedJson || !decodedSse) throw new Error('extracted decodeRpcResponse failed sanity check')
  if (JSON.stringify(decodedJson) !== JSON.stringify(decodedSse)) throw new Error('JSON and synthetic-SSE decode disagree')
  const normalized = normalizeResult(decodedJson.result, 'get_song')
  if (!normalized || !normalized.aceMusic || !Array.isArray(normalized.aceMusic.songs)) throw new Error('extracted normalizeResult failed sanity check')
  output.capture.normalizedSongCount = normalized.aceMusic.songs.length
  output.capture.normalizedFields = normalized.aceMusic.songs[0] ? Object.keys(normalized.aceMusic.songs[0]) : []

  /* 4. Local benchmarks. */
  const M = output.measurements
  const credentialFile = access.credentialFile || process.env.ACE_MUSIC_CREDENTIALS_FILE || DEFAULT_CREDENTIAL_FILE
  const credentialText = readFileSync(credentialFile, 'utf8')
  const iterations = options.iterations
  const pure = options.pureIterations

  M.credential = {
    description: 'Credential read as the connector does it: readFileSync + extract records["mcp-client/ace-music-dsh"] + shape validation. This is an equivalent of ctx.credentials.readRecord, not DSH\'s own implementation; it is paid on every accessToken() call (each RPC) in the baseline code.',
    readRecordEquivalent: measureSync('credential.readRecordEquivalent', iterations, () => { const record = readGrantFromFile({ file: credentialFile }); if (!record) throw new Error('grant missing') }, { warmup: 5 }),
    rawFileReadOnly: measureSync('credential.rawFileReadOnly', iterations, () => { readFileSync(credentialFile, 'utf8') }, { warmup: 5 }),
    yamlRecordExtractOnly: measureSync('credential.yamlRecordExtractOnly', pure, () => { const record = grantFromYamlText(credentialText); if (!record) throw new Error('grant missing') }, { warmup: 20 }),
    loadAccess: measureSync('credential.loadAccess', iterations, () => { const value = loadAccess({ file: credentialFile }); if (!value) throw new Error('grant missing') }, { warmup: 5 }),
    fileBytes: Buffer.byteLength(credentialText, 'utf8'),
  }

  const stateForPublish = {
    plugin: 'dsh-acemusic-cmcp',
    status: 'connected',
    lastError: null,
    tools: [...toolList, ...(toolList.includes('show_songs') ? [] : ['show_songs'])],
    serverInfo,
    connectedAt: new Date().toISOString(),
    auth: { phase: null, url: null, lastError: null, opened: false },
    updatedAt: null,
  }
  const isolatedTemp = mkdtempSync(path.join(tmpdir(), 'ace-music-bench-local-'))
  const statusTarget = path.join(isolatedTemp, 'dsh-ace-music-status.json')
  M.publish = {
    description: 'Equivalent of publish() in index.js: state.updatedAt = ISO; JSON.stringify(state, null, 2); writeFileSync(tmp); renameSync(tmp, STATUS_FILE). Runs synchronously on the event loop whenever the connector publishes state. Uses an isolated temp directory, not the real DSH status file.',
    equivalent: measureSync('publish.equivalent', iterations, () => {
      stateForPublish.updatedAt = new Date().toISOString()
      const temporary = statusTarget + '.tmp'
      writeFileSync(temporary, JSON.stringify(stateForPublish, null, 2), 'utf8')
      renameSync(temporary, statusTarget)
    }, { warmup: 10 }),
    stateJsonBytes: Buffer.byteLength(JSON.stringify(stateForPublish, null, 2), 'utf8'),
    toolCount: stateForPublish.tools.length,
  }
  rmSync(isolatedTemp, { recursive: true, force: true })

  M.serialization = {
    description: 'JSON work paid per network response / per route response.',
    jsonParseRealGetSongBody: measureSync('serialization.jsonParseRealGetSongBody', pure, () => { JSON.parse(rawGetSong) }, { warmup: 20 }),
    jsonStringifyRealGetSongParsed: measureSync('serialization.jsonStringifyRealGetSongParsed', pure, () => { JSON.stringify(parsedRaw) }, { warmup: 20 }),
    jsonStringifyState: measureSync('serialization.jsonStringifyState', pure, () => { JSON.stringify(stateForPublish, null, 2) }, { warmup: 20 }),
    routeResponseStringify: measureSync('serialization.routeResponseStringify', pure, () => { JSON.stringify({ ok: true, songs: normalized.aceMusic.songs }) }, { warmup: 20 }),
    requestBodyParse: measureSync('serialization.requestBodyParse', pure, () => { JSON.parse(JSON.stringify({ ids: options.ids })) }, { warmup: 20 }),
    payloadBytes: Buffer.byteLength(rawGetSong, 'utf8'),
  }

  M.decode = {
    description: 'Real decodeRpcResponse extracted from index.js. Upstream answered with application/json; the SSE variant wraps the same real payload in a synthetic text/event-stream body because no real SSE response was observed in the baseline run.',
    realCodeJson: await measureAsync('decode.realCodeJson', pure, async () => { await decodeRpcResponse(fakeJsonResponse, getSongRpcId) }, { warmup: 20 }),
    realCodeSyntheticSse: await measureAsync('decode.realCodeSyntheticSse', pure, async () => { await decodeRpcResponse(fakeSseResponse, getSongRpcId) }, { warmup: 20 }),
    inputBytes: Buffer.byteLength(rawGetSong, 'utf8'),
    syntheticSseBytes: Buffer.byteLength(syntheticSse, 'utf8'),
  }

  const normalizedSongs = normalized.aceMusic.songs
  M.normalize = {
    description: 'Real normalizeResult extracted from index.js, applied to the real decoded get_song result (1 ready song with _meta links).',
    normalizeResult: measureSync('normalize.normalizeResult', pure, () => { normalizeResult(decodedJson.result, 'get_song') }, { warmup: 20 }),
    songCount: normalizedSongs.length,
    normalizedSongsJsonBytes: Buffer.byteLength(JSON.stringify(normalizedSongs), 'utf8'),
  }

  M.toolExecuteLocalOnly = {
    description: 'Local bookkeeping in the tool execute() wrapper after the upstream call: normalizeResult + text selection + result object assembly. Network time excluded. Measured via the extracted normalizeResult and a mirrored wrapper.',
    equivalent: measureSync('toolExecute.localPostProcessing', pure, () => {
      const value = normalizeResult(decodedJson.result, 'get_song')
      const text = value.text === '' ? JSON.stringify(decodedJson.result.structuredContent ?? decodedJson.result) : value.text
      return { text: text + '', structuredContent: value.structuredContent, aceMusic: value.aceMusic }
    }, { warmup: 20 }),
  }

  /* 5. Reference to the live run, if available. */
  let live = null
  try {
    live = JSON.parse(readFileSync(path.join(REPO_ROOT, 'bench-results', 'baseline-live.json'), 'utf8'))
  } catch {}
  if (live?.results?.freshSession?.getSong?.summary?.median) {
    const liveMedian = live.results.freshSession.getSong.summary.median
    const reusedMedian = live.results.reusedSession?.getSong?.summary?.median ?? null
    const referenceMs = reusedMedian ?? liveMedian
    output.referenceLive = {
      file: 'bench-results/baseline-live.json',
      status: live.status,
      freshGetSongMedianMs: liveMedian,
      reusedGetSongMedianMs: reusedMedian,
      freshToolsListMedianMs: live.results.freshSession.toolsList.summary.median,
      reusedToolsListMedianMs: live.results.reusedSession?.toolsList?.summary?.median ?? null,
      referenceRpcMedianMs: referenceMs,
    }
    const share = value => round((value / referenceMs) * 100, 3)
    output.localShareOfReferenceRpc = {
      referenceRpcMedianMs: referenceMs,
      credentialReadRecordSharePercent: share(M.credential.readRecordEquivalent.summary.median),
      normalizeResultSharePercent: share(M.normalize.normalizeResult.summary.median),
      publishEquivalentSharePercent: share(M.publish.equivalent.summary.median),
      decodeJsonSharePercent: share(M.decode.realCodeJson.summary.median),
      jsonParseSharePercent: share(M.serialization.jsonParseRealGetSongBody.summary.median),
      note: 'Reference RPC is the reused-session get_song median when available, otherwise the fresh-session median. Local operations are amortized differently: credential read + publish + normalize all happen per tool call/route call; none of them dominates network RTT.',
    }
  }

  output.notes = [
    'All local numbers are single-process Node.js measurements on the same machine as the live run; the browser rendering/paint time and DSH Host event-loop scheduling are not included.',
    'ctx.credentials.readRecord is provided by DSH; this benchmark measures a readRecord-equivalent (file read + YAML record parse) and states that assumption. If DSH caches the record in memory, its real cost is lower.',
    'publish() is measured as an exact-operation equivalent in an isolated temp directory; the real status file path is not touched.',
    'normalizeResult, decodeRpcResponse and helpers are executed from source extracted verbatim from index.js@HEAD and checked against the baseline hash; index.js itself is not modified.',
    'Synthetic SSE input uses the real JSON payload because the upstream returned application/json for every call observed in the live run.',
  ]

  output.status = 'ok'
  output.finishedAt = new Date().toISOString()
  output.durationMs = new Date(output.finishedAt).getTime() - startedAt.getTime()

  /* 6. Write outputs with a secret-leak guard. */
  const jsonText = JSON.stringify(output, null, 2) + '\n'
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8 && jsonText.includes(secret)) throw new Error('Refusing to write output: credential value detected.')
  }
  const outPath = path.resolve(options.out)
  writeFileSync(outPath, jsonText, 'utf8')
  const rows = []
  const collect = (group, entries) => {
    for (const [key, entry] of Object.entries(entries)) {
      if (entry && typeof entry === 'object' && entry.summary) rows.push({ group, metric: `${group}.${key}`, ...entry.summary })
    }
  }
  collect('credential', M.credential)
  collect('publish', M.publish)
  collect('serialization', M.serialization)
  collect('decode', M.decode)
  collect('normalize', M.normalize)
  collect('toolExecute', M.toolExecuteLocalOnly)
  const csvHeader = ['group', 'metric', 'n', 'mean', 'median', 'p95', 'p95Linear', 'min', 'max', 'stdev']
  const csvPath = path.resolve(options.csv)
  writeFileSync(csvPath, [csvHeader.join(','), ...rows.map(row => csvHeader.map(column => csvCell(row[column])).join(','))].join('\n') + '\n', 'utf8')
  console.log(`[local] status=${output.status} wrote ${outPath}`)
  console.log(`[local] wrote ${csvPath}`)
  for (const row of rows) console.log(`  ${row.metric}: median=${row.median}ms p95=${row.p95}ms min=${row.min}ms max=${row.max}ms (n=${row.n})`)
  if (output.localShareOfReferenceRpc) console.log(`[local] local share of reference RPC median (${output.localShareOfReferenceRpc.referenceRpcMedianMs}ms): credential=${output.localShareOfReferenceRpc.credentialReadRecordSharePercent}% normalize=${output.localShareOfReferenceRpc.normalizeResultSharePercent}% publish=${output.localShareOfReferenceRpc.publishEquivalentSharePercent}% decode=${output.localShareOfReferenceRpc.decodeJsonSharePercent}%`)
}

main().catch(error => {
  console.error('[local] fatal:', redactSecrets(error?.stack || error))
  process.exitCode = 1
})
