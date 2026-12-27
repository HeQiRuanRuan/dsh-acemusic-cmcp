/**
 * Minimal MCP Streamable HTTP client used by the benchmark.
 *
 * It mirrors the wire behaviour of the Host connector at baseline
 * (index.js@a5ced74): JSON-RPC over POST, `Accept: application/json,
 * text/event-stream`, a required `initialize` + `notifications/initialized`
 * handshake, `mcp-session-id` / `mcp-protocol-version` headers on subsequent
 * requests, and decoding of either a JSON body or an SSE stream.
 *
 * Differences from the plugin, on purpose:
 *   • every POST has a 30 s timeout (the plugin uses 120 s);
 *   • failures are recorded instead of triggering OAuth recovery;
 *   • timings are captured around each phase for the benchmark report.
 */
import { performance } from 'node:perf_hooks'
import { redactSecrets } from './credentials.mjs'

export const ENDPOINT = 'https://acemusic.ai/mcp'
export const PROTOCOL_VERSION = '2025-06-18'
export const REQUEST_TIMEOUT_MS = 30_000

const now = () => performance.now()

export function errorType(error) {
  if (!error) return 'unknown'
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return error.name
  if (error.code) return `${error.name}:${error.code}`
  return error.name || 'Error'
}

export function sanitizeError(error, secrets = []) {
  const name = errorType(error)
  const message = redactSecrets(error && error.message ? error.message : String(error ?? 'unknown error'), secrets)
  return { type: name, message }
}

/**
 * Exact decoding logic from the baseline Host connector. `raw` is the already
 * read response body; `contentType` is the response's content-type header.
 */
export function decodeRpcText(raw, contentType, id) {
  if (String(contentType).toLowerCase().includes('text/event-stream')) {
    for (const block of raw.split(/\r?\n\r?\n/)) {
      let data = ''
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) data += line.slice(5).replace(/^\s/, '') + '\n'
      }
      data = data.trim()
      if (data === '' || data === '[DONE]') continue
      let message
      try { message = JSON.parse(data) } catch { continue }
      if (message && message.id === id) return message
    }
    throw new Error('ACE Music MCP 的流式响应中没有找到对应结果。')
  }
  if (raw.trim() === '') return null
  let parsed
  try { parsed = JSON.parse(raw) } catch { throw new Error('ACE Music MCP 返回了无法解析的响应。') }
  if (Array.isArray(parsed)) return parsed.find(message => message && message.id === id) ?? null
  return parsed
}

/**
 * Response-header facts worth recording for the report. Session ids are
 * recorded only as a presence flag, never as a value.
 */
function headerFacts(response) {
  const contentType = (response.headers.get('content-type') || '').toLowerCase()
  return {
    status: response.status,
    contentType: contentType || null,
    contentTypeKind: contentType.includes('text/event-stream') ? 'sse' : contentType.includes('application/json') ? 'json' : contentType || 'none',
    etag: response.headers.get('etag') ?? null,
    cacheControl: response.headers.get('cache-control') ?? null,
    age: response.headers.get('age') ?? null,
    server: response.headers.get('server') ?? null,
    date: response.headers.get('date') ?? null,
    sessionIdPresent: Boolean(response.headers.get('mcp-session-id')),
    protocolVersionHeader: response.headers.get('mcp-protocol-version') ?? null,
  }
}

export class McpBenchClient {
  constructor({ token, endpoint = ENDPOINT, timeoutMs = REQUEST_TIMEOUT_MS, clientName = 'dsh-ace-music-bench', clientVersion = '0.1.0' } = {}) {
    if (typeof token !== 'string' || token === '') throw new Error('McpBenchClient requires a token')
    this.token = token
    this.endpoint = endpoint
    this.timeoutMs = timeoutMs
    this.clientName = clientName
    this.clientVersion = clientVersion
    this.session = null
    this.nextId = 1
  }

  headers(useSession) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.token}`,
    }
    if (useSession && this.session) {
      if (this.session.id) headers['mcp-session-id'] = this.session.id
      if (this.session.protocolVersion) headers['mcp-protocol-version'] = this.session.protocolVersion
    }
    return headers
  }

  /**
   * POST one JSON-RPC message. Returns timing splits and the raw body; throws
   * only network/timeout errors (HTTP status handling belongs to the caller).
   */
  async post(payload, { useSession = true } = {}) {
    const headers = this.headers(useSession)
    const startedAt = now()
    let response
    try {
      response = await fetch(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw Object.assign(error, { phase: 'fetch', elapsedMs: now() - startedAt })
    }
    const afterHeadersAt = now()
    let raw
    try {
      raw = await response.text()
    } catch (error) {
      throw Object.assign(error, { phase: 'body', elapsedMs: now() - startedAt })
    }
    const finishedAt = now()
    return {
      response,
      raw,
      timing: { fetchAndHeadersMs: afterHeadersAt - startedAt, bodyMs: finishedAt - afterHeadersAt },
      bytes: Buffer.byteLength(raw, 'utf8'),
      contentType: (response.headers.get('content-type') || '').toLowerCase(),
    }
  }

  /**
   * initialize + notifications/initialized on a brand-new session.
   * Returns separate timings for the initialize RPC and the notification.
   */
  async openFreshSession() {
    this.session = null
    const id = this.nextId++
    const initializePayload = {
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: this.clientName, version: this.clientVersion },
      },
    }
    const initStartedAt = now()
    const posted = await this.post(initializePayload, { useSession: false })
    const headers = headerFacts(posted.response)
    if (!posted.response.ok) {
      const detail = redactSecrets(posted.raw.slice(0, 240))
      throw Object.assign(new Error(`initialize HTTP ${posted.response.status}${detail ? `: ${detail}` : ''}`), { phase: 'initialize', httpStatus: posted.response.status })
    }
    const message = decodeRpcText(posted.raw, posted.contentType, id)
    if (!message) throw Object.assign(new Error('initialize returned no matching JSON-RPC message'), { phase: 'initialize' })
    if (message.error) throw Object.assign(new Error(`initialize JSON-RPC error: ${message.error.message || 'unknown'}`), { phase: 'initialize' })
    const result = message.result || {}
    const initializeMs = now() - initStartedAt
    const sessionId = posted.response.headers.get('mcp-session-id') || null
    this.session = {
      id: sessionId,
      protocolVersion: typeof result.protocolVersion === 'string' ? result.protocolVersion : PROTOCOL_VERSION,
      serverInfo: result.serverInfo || null,
    }

    const notifStartedAt = now()
    let notification
    try {
      const postedNotification = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { useSession: true })
      await postedNotification.response.body?.cancel?.().catch?.(() => {})
      notification = {
        ms: now() - notifStartedAt,
        headers: headerFacts(postedNotification.response),
        bytes: postedNotification.bytes,
        ok: postedNotification.response.ok || postedNotification.response.status === 202,
        raw: postedNotification.raw,
      }
      if (!notification.ok) {
        throw Object.assign(new Error(`notifications/initialized HTTP ${postedNotification.response.status}: ${redactSecrets(postedNotification.raw.slice(0, 240))}`), { phase: 'notifications/initialized' })
      }
    } catch (error) {
      this.session = null
      throw error
    }

    return {
      initialize: {
        ms: initializeMs,
        timing: { ...posted.timing, decodeMs: initializeMs - posted.timing.fetchAndHeadersMs - posted.timing.bodyMs },
        bytes: posted.bytes,
        headers,
        serverInfo: result.serverInfo || null,
        protocolVersion: this.session.protocolVersion,
        instructionsPresent: typeof result.instructions === 'string' && result.instructions.length > 0,
      },
      notificationsInitialized: {
        ms: notification.ms,
        bytes: notification.bytes,
        headers: notification.headers,
      },
    }
  }

  /**
   * One JSON-RPC request on the current session. Mirrors rpcRequest() in
   * index.js; returns {ms, result, bytes, headers}.
   */
  async rpc(method, params = {}) {
    if (!this.session) throw Object.assign(new Error('No open MCP session'), { phase: method })
    const id = this.nextId++
    const payload = { jsonrpc: '2.0', id, method, params }
    const startedAt = now()
    const posted = await this.post(payload, { useSession: true })
    const headers = headerFacts(posted.response)
    if (posted.response.status === 401) {
      throw Object.assign(new Error('upstream returned HTTP 401 (authorization failed)'), { phase: method, httpStatus: 401, type: 'AceAuthError' })
    }
    if (posted.response.status === 404) {
      throw Object.assign(new Error('upstream returned HTTP 404 (session expired)'), { phase: method, httpStatus: 404, type: 'SessionExpiredError' })
    }
    if (!posted.response.ok) {
      throw Object.assign(new Error(`${method} HTTP ${posted.response.status}: ${redactSecrets(posted.raw.slice(0, 280))}`), { phase: method, httpStatus: posted.response.status })
    }
    const message = decodeRpcText(posted.raw, posted.contentType, id)
    const ms = now() - startedAt
    if (!message) throw Object.assign(new Error(`${method} returned no matching JSON-RPC message`), { phase: method })
    if (message.error) throw Object.assign(new Error(`${method} JSON-RPC error: ${message.error.message || 'unknown'}`), { phase: method })
    return {
      ms,
      timing: { ...posted.timing, decodeMs: ms - posted.timing.fetchAndHeadersMs - posted.timing.bodyMs },
      result: message.result ?? {},
      message,
      id,
      raw: posted.raw,
      contentType: posted.contentType,
      bytes: posted.bytes,
      headers,
    }
  }

  async toolsList() {
    return this.rpc('tools/list', {})
  }

  async getSong(ids) {
    return this.rpc('tools/call', { name: 'get_song', arguments: { ids } })
  }
}
