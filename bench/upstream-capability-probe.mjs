#!/usr/bin/env node
/**
 * Read-only probe of ACE Music's upstream transport capabilities.
 *
 * It answers one question for the performance report: can the connector be
 * notified when a song becomes ready, or must it poll? The probe records the
 * server's advertised MCP capabilities and tries the optional Streamable HTTP
 * GET/SSE channel. It does not call create_song/upload or any write tool, and
 * it never prints or writes the access token.
 *
 * Usage:
 *   node bench/upstream-capability-probe.mjs
 */
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { readGrantFromFile } from './lib/credentials.mjs'
import { sanitizeError } from './lib/mcp.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ENDPOINT = 'https://acemusic.ai/mcp'
const PROTOCOL = '2025-06-18'
const SONG_ID = process.env.ACE_BENCH_SONG_ID || 'so_dd9999ccd8c54d78adbe2e5d'

const grant = readGrantFromFile()
if (!grant?.payload?.tokens?.access_token) {
  console.error('No ACE Music grant found in the local DSH credential store.')
  process.exit(1)
}
const token = grant.payload.tokens.access_token

async function rpc(id, method, params) {
  const started = performance.now()
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal: AbortSignal.timeout(30_000),
  })
  const raw = await response.text()
  const elapsedMs = performance.now() - started
  let message = null
  try {
    const parsed = JSON.parse(raw)
    message = Array.isArray(parsed) ? parsed.find(item => item?.id === id) : parsed
  } catch {}
  return { response, raw, elapsedMs, message }
}

const output = {
  benchmark: 'ace-music-upstream-capability-probe',
  schemaVersion: 1,
  startedAt: new Date().toISOString(),
  endpoint: ENDPOINT,
  method: 'Read-only MCP initialize → notifications/initialized → tools/list → tools/call get_song → optional GET text/event-stream. No write tools.',
  writeToolsCalled: false,
  result: {},
  limitations: [
    'A 405 on GET means this deployment exposes no optional server→client SSE stream. The connector cannot rely on completion notifications and must poll get_song.',
    'One probe on one machine/time window; upstream behavior can change.',
  ],
}

try {
  const init = await rpc(1, 'initialize', {
    protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'dsh-ace-music-probe', version: '0.0.0' },
  })
  const sessionId = init.response.headers.get('mcp-session-id')
  const capabilities = init.message?.result?.capabilities ?? null
  output.result.initialize = {
    status: init.response.status,
    contentType: init.response.headers.get('content-type'),
    elapsedMs: +init.elapsedMs.toFixed(3),
    protocolVersion: init.message?.result?.protocolVersion ?? null,
    serverInfo: init.message?.result?.serverInfo ?? null,
    capabilities,
    sessionIdHeaderPresent: sessionId !== null,
    toolsListChanged: capabilities?.tools?.listChanged ?? null,
    resourcesListChanged: capabilities?.resources?.listChanged ?? null,
  }

  const headers = sessionId
    ? { authorization: `Bearer ${token}`, 'mcp-session-id': sessionId, 'mcp-protocol-version': PROTOCOL }
    : { authorization: `Bearer ${token}` }

  const initialized = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    signal: AbortSignal.timeout(30_000),
  })
  output.result.notificationsInitialized = {
    status: initialized.status,
    contentType: initialized.headers.get('content-type'),
  }
  await initialized.body?.cancel?.().catch?.(() => {})

  const list = await rpc(2, 'tools/list', {})
  output.result.toolsList = {
    status: list.response.status,
    contentType: list.response.headers.get('content-type'),
    elapsedMs: +list.elapsedMs.toFixed(3),
    etag: list.response.headers.get('etag'),
    lastModified: list.response.headers.get('last-modified'),
    cacheControl: list.response.headers.get('cache-control'),
    nextCursor: list.message?.result?.nextCursor ?? null,
    tools: (list.message?.result?.tools ?? []).map(tool => tool.name),
    bytes: Buffer.byteLength(list.raw),
  }

  const song = await rpc(3, 'tools/call', { name: 'get_song', arguments: { ids: [SONG_ID] } })
  output.result.getSong = {
    status: song.response.status,
    contentType: song.response.headers.get('content-type'),
    elapsedMs: +song.elapsedMs.toFixed(3),
    isError: song.message?.result?.isError ?? null,
    structuredSongCount: song.message?.result?.structuredContent?.songs?.length ?? 0,
    hasPlayerMeta: Boolean(song.message?.result?._meta?.['acemusic/player']),
  }

  // Probe the optional server→client SSE channel. A 405 is the expected answer
  // from this deployment and is recorded, not treated as a benchmark failure.
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3500)
    const started = performance.now()
    const stream = await fetch(ENDPOINT, {
      method: 'GET',
      headers: { ...headers, accept: 'text/event-stream' },
      signal: controller.signal,
    })
    let firstChunk = null
    if (stream.body) {
      try {
        const reader = stream.body.getReader()
        const { value } = await reader.read()
        if (value) firstChunk = new TextDecoder().decode(value).slice(0, 240)
      } catch {}
      controller.abort()
    }
    clearTimeout(timer)
    output.result.getSseChannel = {
      status: stream.status,
      contentType: stream.headers.get('content-type'),
      elapsedMs: +(performance.now() - started).toFixed(3),
      firstChunk,
    }
  } catch (error) {
    output.result.getSseChannel = { error: sanitizeError(error, [token]).type ?? 'error' }
  }

  output.finishedAt = new Date().toISOString()
  output.status = 'ok'
} catch (error) {
  output.finishedAt = new Date().toISOString()
  output.status = 'failed'
  output.result.error = sanitizeError(error, [token])
  console.error('Probe failed:', output.result.error)
}

const target = path.join(REPO_ROOT, 'bench-results', 'upstream-capability-probe.json')
writeFileSync(target, `${JSON.stringify(output, null, 2)}\n`, 'utf8')
console.log(`Wrote ${path.relative(REPO_ROOT, target)} (status=${output.status})`)
console.log(JSON.stringify({
  toolsListChanged: output.result.initialize?.toolsListChanged,
  getSseStatus: output.result.getSseChannel?.status ?? null,
  tools: output.result.toolsList?.tools?.length ?? null,
  getSongMs: output.result.getSong?.elapsedMs ?? null,
}, null, 2))
if (output.status !== 'ok') process.exitCode = 1
