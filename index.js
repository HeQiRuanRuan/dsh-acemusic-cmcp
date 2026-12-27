/**
 * ACE Music connector — Host half.
 *
 * A purpose-built MCP connection for ACE Music:
 *   • asks DSH's OAuth helper for an authorization URL and opens the browser;
 *   • reads the committed grant from DSH's credential store;
 *   • speaks the MCP Streamable HTTP protocol directly, so the ACE Music
 *     `_meta.acemusic/player.links` audio URLs survive for the inline player;
 *   • publishes the server's tool list as `mcp__ace_music__*` tools and adds a
 *     dedicated `mcp__ace_music__show_songs` presentation tool.
 *
 * It does not use the generic mcp-manager row for ACEMusic.
 */

import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

export const name = 'ace-music-connector'
/** DSH services needed by this Host half. */
export const inject = ['tools', 'mcpClientHost', 'credentials']

const ENDPOINT = 'https://acemusic.ai/mcp'
const SERVER_NAME = 'ace-music'
const TOOL_PREFIX = 'mcp__ace_music__'
const CREDENTIAL_KEY = 'mcp-client/ace-music-dsh'
const SCOPE = 'songs:read songs:create'
const PROTOCOL_VERSION = '2025-06-18'
const REQUEST_TIMEOUT_MS = 120_000
const AUTHORIZATION_TIMEOUT_MS = 900_000
const STATUS_FILE = join(tmpdir(), 'dsh-ace-music-status.json')
const REFRESH_ROUTE = '/api/ace-music/songs'
const REFRESH_CACHE_MS = 2000
const REFRESH_FALLBACK_MAX_AGE_MS = 15_000
const REFRESH_CALL_BUDGET = 36
const RATE_WINDOW_MS = 60_000
const REFRESH_MIN_INTERVAL_MS = Math.ceil(RATE_WINDOW_MS / REFRESH_CALL_BUDGET)
const MAX_REFRESH_IDS = 20
const SONG_ID_PATTERN = /^[A-Za-z0-9_-]{4,128}$/
const CATALOG_CACHE_VERSION = 1
const CATALOG_CACHE_MAX_BYTES = 256 * 1024
const CATALOG_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const CATALOG_CACHE_MAX_TOOLS = 64
const CATALOG_CACHE_DIR = 'dsh-acemusic-cmcp'
const CATALOG_CACHE_FILE = 'tools-manifest.json'
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/
const CATALOG_DESCRIPTION_MAX_CHARS = 32_000
const SKILL_CACHE_TTL_MS = 10 * 60 * 1000
const SKILL_CACHE_MAX_ENTRIES = 16
const SKILL_CACHE_MAX_BYTES = 512 * 1024

class AceAuthError extends Error {}
class SessionExpiredError extends Error {}
class RateLimitError extends Error {
  constructor(message, retryAfterMs) {
    super(message)
    this.name = 'RateLimitError'
    this.retryAfterMs = retryAfterMs
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function errorText(error) {
  if (error instanceof Error) return error.message || error.name
  return String(error ?? 'unknown error')
}

function looksLikeAuthorizationFailure(message) {
  return /授权.{0,8}(失效|过期)|重新登录|尚未登录|未登录|unauthori[sz]ed|invalid[_ -]?token|token.{0,20}(expired|invalid)/i.test(message)
}

function writeJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(payload))
}

async function readJsonBody(req, maxBytes = 8192) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) throw Object.assign(new Error('请求内容过大。'), { status: 413 })
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim() === '') throw Object.assign(new Error('请求内容为空。'), { status: 400 })
  try {
    return JSON.parse(raw)
  } catch {
    throw Object.assign(new Error('请求内容不是有效的 JSON。'), { status: 400 })
  }
}

/**
 * Open a URL in the user's default browser without blocking the Host.
 * @param {string} url - HTTPS authorization page.
 * @returns {boolean} whether the launcher was spawned.
 */
function openInBrowser(url) {
  try {
    let command
    let args
    if (process.platform === 'win32') {
      command = 'rundll32.exe'
      args = ['url.dll,FileProtocolHandler', url]
    } else if (process.platform === 'darwin') {
      command = 'open'
      args = [url]
    } else {
      command = 'xdg-open'
      args = [url]
    }
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

function safeHttpsUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return null
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:') return null
    if (parsed.hostname !== 'acemusic.ai' && !parsed.hostname.endsWith('.acemusic.ai')) return null
    return parsed.href
  } catch {
    return null
  }
}

function dataHomeDir() {
  const configured = process.env.DSH_HOME
  return typeof configured === 'string' && configured.trim() !== '' ? configured : join(homedir(), '.dsh')
}

function catalogCachePath() {
  return join(dataHomeDir(), 'cache', CATALOG_CACHE_DIR, CATALOG_CACHE_FILE)
}

function isSafeJsonValue(value, depth = 0) {
  if (depth > 16) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.length <= 10_000 && value.every(item => isSafeJsonValue(item, depth + 1))
  if (typeof value !== 'object') return false
  const keys = Object.keys(value)
  if (keys.length > 1_000) return false
  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return false
    if (!isSafeJsonValue(value[key], depth + 1)) return false
  }
  return true
}

/**
 * Keep only the public fields the connector uses to register a tool. This is
 * the same whitelist for cached and live catalogs, so a cache hit produces
 * byte-for-byte equivalent tool definitions without persisting private data.
 */
function sanitizeToolForCatalog(tool) {
  if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return null
  if (typeof tool.name !== 'string' || !TOOL_NAME_PATTERN.test(tool.name)) return null
  const description = (typeof tool.description === 'string' ? tool.description : '').slice(0, CATALOG_DESCRIPTION_MAX_CHARS)
  const inputSchema = tool.inputSchema === undefined || tool.inputSchema === null
    ? { type: 'object', properties: {} }
    : tool.inputSchema
  if (typeof inputSchema !== 'object' || Array.isArray(inputSchema) || !isSafeJsonValue(inputSchema)) return null
  let clonedSchema
  try { clonedSchema = JSON.parse(JSON.stringify(inputSchema)) } catch { return null }
  return { name: tool.name, description, inputSchema: clonedSchema }
}

function normalizeToolCatalog(tools) {
  if (!Array.isArray(tools)) return []
  const seen = new Set()
  const catalog = []
  for (const candidate of tools) {
    if (catalog.length >= CATALOG_CACHE_MAX_TOOLS) break
    const tool = sanitizeToolForCatalog(candidate)
    if (!tool || seen.has(tool.name)) continue
    seen.add(tool.name)
    catalog.push(tool)
  }
  return catalog
}

/**
 * A warm-start hint only: the public `tools/list` manifest. It is validated
 * again after every connection; no grant, result, song, or media URL ever goes
 * into this file. A malformed, oversized, or stale cache is treated as absent.
 */
function loadCachedCatalog() {
  try {
    const file = catalogCachePath()
    if (statSync(file).size > CATALOG_CACHE_MAX_BYTES) return null
    const raw = readFileSync(file, 'utf8')
    if (Buffer.byteLength(raw) > CATALOG_CACHE_MAX_BYTES) return null
    const parsed = JSON.parse(raw)
    if (!parsed || parsed.version !== CATALOG_CACHE_VERSION) return null
    if (typeof parsed.savedAt !== 'number' || !Number.isFinite(parsed.savedAt)) return null
    const age = Date.now() - parsed.savedAt
    if (age < -5 * 60 * 1000 || age > CATALOG_CACHE_MAX_AGE_MS) return null
    if (!Array.isArray(parsed.tools) || parsed.tools.length > CATALOG_CACHE_MAX_TOOLS) return null
    const tools = normalizeToolCatalog(parsed.tools)
    if (tools.length === 0) return null
    return { tools, savedAt: parsed.savedAt }
  } catch {
    return null
  }
}

function saveCatalogCache(tools) {
  try {
    const catalog = normalizeToolCatalog(tools)
    if (catalog.length === 0) return null
    const savedAt = Date.now()
    const raw = JSON.stringify({ version: CATALOG_CACHE_VERSION, savedAt, tools: catalog })
    if (Buffer.byteLength(raw) > CATALOG_CACHE_MAX_BYTES) return null
    const directory = join(dataHomeDir(), 'cache', CATALOG_CACHE_DIR)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const target = join(directory, CATALOG_CACHE_FILE)
    const temporary = `${target}.${process.pid}.${savedAt}.${Math.random().toString(36).slice(2, 8)}.tmp`
    writeFileSync(temporary, raw, { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(temporary, target)
    } catch (error) {
      try { unlinkSync(temporary) } catch {}
      throw error
    }
    return savedAt
  } catch {
    return null
  }
}

function sortedJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortedJsonValue)
  if (value && typeof value === 'object') {
    const sorted = Object.create(null)
    for (const key of Object.keys(value).sort()) sorted[key] = sortedJsonValue(value[key])
    return sorted
  }
  return value
}

function stableArgsKey(args) {
  try {
    return JSON.stringify(sortedJsonValue(args ?? {}))
  } catch {
    return null
  }
}

function callerAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  const error = new Error('ACE Music 请求已取消。')
  error.name = 'AbortError'
  return error
}

/**
 * A shared upstream request must not inherit the first caller's AbortSignal.
 * Each caller waits on the shared promise but can stop waiting on its own.
 */
function waitForCallerSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(callerAbortError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(callerAbortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

function asNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function textFromMcpContent(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/**
 * Keep the useful, safe part of an ACE Music tool result. `_meta` is the
 * important part: it carries the short-lived `audio` / `live` media links that
 * power playback without exposing a download link.
 */
function normalizeResult(result, toolName) {
  const structured = result && typeof result.structuredContent === 'object' && result.structuredContent !== null
    ? result.structuredContent : null
  const player = result?._meta?.['acemusic/player']
  const links = player && typeof player.links === 'object' && player.links !== null ? player.links : {}
  const rawSongs = Array.isArray(structured?.songs) ? structured.songs : []
  const songs = rawSongs.slice(0, 30).map(song => {
    if (!song || typeof song !== 'object') return null
    const id = typeof song.id === 'string' ? song.id : ''
    if (id === '') return null
    const link = links[id] && typeof links[id] === 'object' ? links[id] : {}
    const cover = safeHttpsUrl(link.cover) || safeHttpsUrl(song.cover_url)
    const audio = safeHttpsUrl(link.audio) || safeHttpsUrl(link.live)
    return {
      id,
      title: typeof song.title === 'string' && song.title.trim() !== '' ? song.title : '未命名歌曲',
      status: typeof song.status === 'string' ? song.status : 'unknown',
      modelName: typeof song.model_name === 'string' ? song.model_name : typeof song.model === 'string' ? song.model : '',
      durationSec: asNumber(song.duration_sec),
      songPage: safeHttpsUrl(song.song_page),
      coverUrl: cover,
      audioUrl: audio,
      live: Boolean(audio && !safeHttpsUrl(link.audio) && safeHttpsUrl(link.live)),
    }
  }).filter(Boolean)
  return {
    text: textFromMcpContent(result?.content),
    structuredContent: structured,
    aceMusic: { tool: toolName, songs },
  }
}

function makeGenericOutput() {
  return {
    schema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        structuredContent: {},
        aceMusic: {},
      },
      required: ['text'],
    },
    render(_args, value) {
      const text = value && typeof value.text === 'string' ? value.text : ''
      return [{ type: 'text', text: text === '' ? '(ACE Music returned no text)' : text }]
    },
    presentationMeta(_args, value) {
      return value && value.aceMusic ? { aceMusic: value.aceMusic } : null
    },
  }
}

/**
 * Host half entry.
 * @param {object} ctx - plugin context from the Loader entry.
 */
export function apply(ctx) {
  const state = {
    plugin: 'dsh-acemusic-cmcp',
    status: 'starting',
    lastError: null,
    tools: [],
    serverInfo: null,
    connectedAt: null,
    auth: { phase: null, url: null, lastError: null, opened: false },
    catalog: { source: null, validation: 'none', savedAt: null, validatedAt: null },
    updatedAt: null,
  }
  let disposed = false
  const lifetime = new AbortController()
  let resolvedConfig
  let authOwner
  let loginPromise
  let connectPromise
  let grantRefreshPromise = null
  let openingSession = null
  let session = null
  let nextRequestId = 1
  let launchedForUrl = null
  const genericRegistrations = new Map()
  const refreshCache = new Map()
  const refreshInFlight = new Map()
  const upstreamCallTimes = []
  let lastRefreshCallAt = null
  const skillCache = new Map()
  const skillInFlight = new Map()

  function publish() {
    state.updatedAt = new Date().toISOString()
    try {
      const temporary = STATUS_FILE + '.tmp'
      writeFileSync(temporary, JSON.stringify(state, null, 2), 'utf8')
      renameSync(temporary, STATUS_FILE)
    } catch {
      // The status file is a local diagnostic aid; never let it fail the connector.
    }
  }

  function log(message) {
    try { ctx.logger?.info?.(`[ace-music] ${message}`) } catch {}
  }

  function setError(status, error) {
    state.status = status
    state.lastError = error === null ? null : errorText(error)
    publish()
  }

  function clearAuthCaches() {
    skillCache.clear()
    refreshCache.clear()
  }

  function pruneUpstreamCallTimes(now = Date.now()) {
    while (upstreamCallTimes.length > 0 && upstreamCallTimes[0] <= now - RATE_WINDOW_MS) {
      upstreamCallTimes.shift()
    }
  }

  function noteUpstreamCall(now = Date.now()) {
    pruneUpstreamCallTimes(now)
    upstreamCallTimes.push(now)
  }

  /**
   * Refresh polling shares the account's 60 tool-calls/min budget with real
   * work (create/continue/download/...). Cap refresh at 36/min across every
   * card and tab so up to 24 calls/min stay available for user actions, and
   * pace refresh starts at least 60/36 s apart. Without the smooth spacing a
   * two-card burst could spend the whole window in ~33 s and then stall every
   * card until the window rolls over.
   */
  function refreshRetryAfterMs(now = Date.now()) {
    pruneUpstreamCallTimes(now)
    let wait = 0
    if (lastRefreshCallAt !== null) {
      wait = Math.max(wait, lastRefreshCallAt + REFRESH_MIN_INTERVAL_MS - now)
    }
    if (upstreamCallTimes.length >= REFRESH_CALL_BUDGET) {
      const oldestBlocking = upstreamCallTimes[Math.max(0, upstreamCallTimes.length - REFRESH_CALL_BUDGET)]
      wait = Math.max(wait, oldestBlocking + RATE_WINDOW_MS - now + 100)
    }
    if (wait <= 0) return 0
    return Math.max(500, Math.min(10_000, wait))
  }

  resolvedConfig = ctx.mcpClientHost.validate({
    transport: 'streamable-http',
    serverName: SERVER_NAME,
    url: ENDPOINT,
    headers: {},
    oauth: {
      credentialKey: CREDENTIAL_KEY,
      scope: SCOPE,
      requestTimeoutMs: 15_000,
      authorizationTimeoutMs: AUTHORIZATION_TIMEOUT_MS,
    },
  }, ['aceMusic'])

  /* ------------------------------------------------------------------ */
  /* Credential record and OAuth                                         */
  /* ------------------------------------------------------------------ */

  async function readGrant() {
    try {
      const record = await ctx.credentials.readRecord(CREDENTIAL_KEY)
      if (record?.kind !== 'grant') return null
      const payload = record.payload
      if (!payload || payload.type !== 'mcp-oauth-grant' || !payload.tokens || typeof payload.tokens.access_token !== 'string') return null
      return payload
    } catch {
      return null
    }
  }

  async function refreshGrant(grant) {
    if (grantRefreshPromise) return grantRefreshPromise
    const task = (async () => {
      const refreshToken = grant.tokens?.refresh_token
      if (typeof refreshToken !== 'string' || refreshToken === '') throw new AceAuthError('ACE Music 授权已过期，请重新登录。')
      const tokenUrl = grant.metadata?.token_endpoint || 'https://acemusic.ai/oauth/token'
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: grant.clientId,
      })
      if (typeof grant.resource === 'string' && grant.resource !== '') body.set('resource', grant.resource)
      if (typeof grant.tokens?.scope === 'string' && grant.tokens.scope !== '') body.set('scope', grant.tokens.scope)
      let response
      try {
        response = await globalThis.fetch(tokenUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body,
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]),
        })
      } catch (error) {
        throw new AceAuthError(`ACE Music 授权刷新请求失败：${errorText(error)}`)
      }
      let payload
      try { payload = await response.json() } catch { payload = null }
      if (!response.ok || !payload || typeof payload.access_token !== 'string') {
        throw new AceAuthError('ACE Music 授权已失效，请重新登录。')
      }
      await ctx.credentials.modifyRecord(CREDENTIAL_KEY, current => {
        if (!current || current.kind !== 'grant' || current.payload?.id !== grant.id) return undefined
        const old = current.payload
        const tokens = { ...old.tokens, ...payload }
        const { expiresAt: _ignored, ...retained } = old
        return {
          kind: 'grant',
          payload: {
            ...retained,
            tokens,
            ...(typeof payload.expires_in === 'number' ? { expiresAt: Date.now() + payload.expires_in * 1000 } : {}),
          },
        }
      })
      const updated = await readGrant()
      if (!updated?.tokens?.access_token) throw new AceAuthError('ACE Music 授权刷新失败，请重新登录。')
      return updated.tokens.access_token
    })()
    grantRefreshPromise = task
    try {
      return await task
    } finally {
      if (grantRefreshPromise === task) grantRefreshPromise = null
    }
  }

  async function accessToken() {
    const grant = await readGrant()
    if (!grant) throw new AceAuthError('尚未登录 ACE Music。')
    if (typeof grant.expiresAt === 'number' && grant.expiresAt <= Date.now() + 45_000) {
      return await refreshGrant(grant)
    }
    return grant.tokens.access_token
  }

  function updateAuthView(view) {
    if (!view) return
    const previous = state.auth
    const url = typeof view.authorizationUrl === 'string' ? view.authorizationUrl : null
    state.auth = {
      phase: view.phase ?? null,
      url,
      lastError: typeof view.lastError === 'string' ? view.lastError : null,
      opened: url !== null && previous.url === url ? Boolean(previous.opened) : false,
    }
    if (url !== null && url !== launchedForUrl) {
      launchedForUrl = url
      state.auth.opened = openInBrowser(url)
      log(`browser opened for OAuth (${state.auth.opened ? 'ok' : 'launch failed'})`)
    }
    publish()
  }

  async function beginLogin(source = 'manual') {
    if (disposed) return
    if (loginPromise) return loginPromise
    loginPromise = (async () => {
      clearAuthCaches()
      state.status = 'authorizing'
      state.lastError = null
      state.auth = { phase: 'starting', url: null, lastError: null, opened: false }
      launchedForUrl = null
      publish()
      log(`starting OAuth (${source})`)
      try {
        if (!authOwner) authOwner = ctx.mcpClientHost.authorization(resolvedConfig, () => {
          const current = authOwner?.current?.()
          if (current) updateAuthView(current)
        })
        let view = await authOwner.start()
        updateAuthView(view)
        while (!disposed) {
          view = authOwner.current()
          if (view) updateAuthView(view)
          if (view && (view.phase === 'authorized' || view.phase === 'failed' || view.phase === 'cancelled')) break
          await sleep(350)
        }
        if (disposed) return
        view = authOwner.current()
        if (view?.phase === 'authorized') {
          log('OAuth authorized')
          await connect('oauth')
        } else if (view?.phase === 'failed') {
          setError('error', view.lastError || 'ACE Music 授权失败。')
        } else if (view?.phase === 'cancelled') {
          setError('needs-auth', 'ACE Music 授权已取消，请重新连接。')
        } else {
          setError('needs-auth', 'ACE Music 授权超时，请重新连接。')
        }
      } catch (error) {
        setError('error', error)
        log(`OAuth failed: ${errorText(error)}`)
      } finally {
        loginPromise = null
        publish()
      }
    })()
    return loginPromise
  }

  async function waitForAuthUrl(timeoutMs) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline && !disposed) {
      if (state.auth.url) return state.auth.url
      if (state.status === 'connected') return null
      if (state.auth.phase === 'failed' || state.auth.phase === 'cancelled') return null
      await sleep(200)
    }
    return state.auth.url || null
  }

  /* ------------------------------------------------------------------ */
  /* Small MCP Streamable HTTP client                                    */
  /* ------------------------------------------------------------------ */

  function responseSignal(extraSignal) {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    return extraSignal ? AbortSignal.any([lifetime.signal, extraSignal, timeout]) : AbortSignal.any([lifetime.signal, timeout])
  }

  async function postRpc(payload, { token, useSession = true, signal } = {}) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token ?? await accessToken()}`,
    }
    if (useSession) {
      if (session?.id) headers['mcp-session-id'] = session.id
      if (session?.protocolVersion) headers['mcp-protocol-version'] = session.protocolVersion
    }
    try {
      return await globalThis.fetch(ENDPOINT, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: responseSignal(signal),
      })
    } catch (error) {
      if (lifetime.signal.aborted) throw new Error('ACE Music 连接已关闭。')
      if (error?.name === 'TimeoutError') throw new Error('ACE Music 请求超时，请稍后重试。')
      throw new Error(`无法连接 ACE Music：${errorText(error)}`)
    }
  }

  async function decodeRpcResponse(response, id) {
    const contentType = (response.headers.get('content-type') || '').toLowerCase()
    const raw = await response.text()
    if (contentType.includes('text/event-stream')) {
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

  async function openSession() {
    if (session) return session
    if (openingSession) return openingSession
    const task = (async () => {
      const token = await accessToken()
      const id = nextRequestId++
      const response = await postRpc({
        jsonrpc: '2.0', id, method: 'initialize',
        params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'dsh-ace-music', version: '0.1.0' } },
      }, { token, useSession: false })
      if (response.status === 401) { await response.body?.cancel?.(); throw new AceAuthError('ACE Music 授权已失效，请重新登录。') }
      if (!response.ok) {
        const raw = await response.text().catch(() => '')
        throw new Error(`ACE Music MCP initialize 失败（HTTP ${response.status}）${raw ? `：${raw.slice(0, 240)}` : ''}`)
      }
      const message = await decodeRpcResponse(response, id)
      if (!message) throw new Error('ACE Music MCP initialize 没有返回结果。')
      if (message.error) throw new Error(`ACE Music MCP initialize 错误：${message.error.message || 'unknown'}`)
      const result = message.result || {}
      const opened = {
        id: response.headers.get('mcp-session-id') || null,
        protocolVersion: typeof result.protocolVersion === 'string' ? result.protocolVersion : PROTOCOL_VERSION,
        serverInfo: result.serverInfo || null,
        instructions: typeof result.instructions === 'string' ? result.instructions : null,
      }
      session = opened
      state.serverInfo = opened.serverInfo
      publish()
      try {
        // The MCP lifecycle requires this notification after a successful initialize.
        const initialized = await postRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, { token })
        await initialized.body?.cancel?.().catch?.(() => {})
        if (!initialized.ok && initialized.status !== 202) {
          throw new Error(`ACE Music MCP initialized 通知失败（HTTP ${initialized.status}）`)
        }
      } catch (error) {
        if (session === opened) session = null
        throw error
      }
      log(`MCP session initialized: ${opened.serverInfo?.name || 'ACE Music'} ${opened.serverInfo?.version || ''}`.trim())
      return opened
    })()
    openingSession = task
    try {
      return await task
    } finally {
      if (openingSession === task) openingSession = null
    }
  }

  async function rpcRequest(method, params = {}, { signal } = {}) {
    if (method === 'tools/call') noteUpstreamCall()
    const id = nextRequestId++
    const response = await postRpc({ jsonrpc: '2.0', id, method, params }, { signal })
    if (response.status === 401) {
      await response.body?.cancel?.()
      throw new AceAuthError('ACE Music 授权已失效，请重新登录。')
    }
    if (response.status === 404 && session) {
      await response.body?.cancel?.()
      session = null
      throw new SessionExpiredError('ACE Music MCP session expired')
    }
    if (!response.ok) {
      const raw = await response.text().catch(() => '')
      throw new Error(`ACE Music MCP ${method} 失败（HTTP ${response.status}）${raw ? `：${raw.slice(0, 280)}` : ''}`)
    }
    const message = await decodeRpcResponse(response, id)
    if (!message) throw new Error(`ACE Music MCP ${method} 没有返回结果。`)
    if (message.error) throw new Error(message.error.message || `ACE Music MCP ${method} 失败。`)
    return message.result ?? {}
  }

  async function request(method, params = {}, options = {}) {
    let lastError
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await openSession()
        return await rpcRequest(method, params, options)
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error
        lastError = error
        session = null
      }
    }
    throw lastError || new Error('ACE Music MCP 会话无法建立。')
  }

  async function callUpstream(toolName, args, signal) {
    const result = await request('tools/call', { name: toolName, arguments: args ?? {} }, { signal })
    if (result?.isError === true) {
      const text = textFromMcpContent(result.content)
      if (looksLikeAuthorizationFailure(text)) {
        throw new AceAuthError(text || 'ACE Music 授权已失效，请重新登录。')
      }
      throw new Error(text || `ACE Music 工具 ${toolName} 调用失败。`)
    }
    return result
  }

  /**
   * `get_skill` returns documentation, not per-song or per-account state. It is
   * read repeatedly while writing lyrics/scores, so a short in-memory cache
   * avoids a full upstream round trip for repeat visits. Concurrent callers
   * share one request, and only successful results are kept.
   */
  async function callGetSkill(args, signal) {
    if (signal?.aborted) throw callerAbortError(signal)
    const key = stableArgsKey(args)
    if (key === null) return callUpstream('get_skill', args, signal)
    const cached = skillCache.get(key)
    if (cached && cached.expiresAt > Date.now()) return cached.result
    if (cached) skillCache.delete(key)
    let task = skillInFlight.get(key)
    if (!task) {
      task = (async () => {
        try {
          // Shared callers do not own each other's AbortSignal. Disposal and
          // the request timeout still cancel the underlying RPC.
          const result = await callUpstream('get_skill', args)
          let bytes = Infinity
          try { bytes = Buffer.byteLength(JSON.stringify(result) ?? '') } catch {}
          if (bytes <= SKILL_CACHE_MAX_BYTES) {
            skillCache.set(key, { result, expiresAt: Date.now() + SKILL_CACHE_TTL_MS })
            while (skillCache.size > SKILL_CACHE_MAX_ENTRIES) {
              skillCache.delete(skillCache.keys().next().value)
            }
          }
          return result
        } finally {
          if (skillInFlight.get(key) === task) skillInFlight.delete(key)
        }
      })()
      skillInFlight.set(key, task)
      // Every caller may abort while the shared request continues for others.
      void task.catch(() => {})
    }
    return await waitForCallerSignal(task, signal)
  }

  /* ------------------------------------------------------------------ */
  /* Tool registration                                                   */
  /* ------------------------------------------------------------------ */

  function registerStatic(name, definition) {
    try {
      ctx.effect(() => ctx.tools.register(definition), `ace-music: ${name}`)
    } catch (error) {
      log(`could not register ${name}: ${errorText(error)}`)
    }
  }

  function clearGenericTools() {
    for (const entry of genericRegistrations.values()) {
      try { entry.dispose() } catch {}
    }
    genericRegistrations.clear()
  }

  /**
   * `create_song` returns the new ids before ACE exposes any media metadata on
   * that response. Ask once right away for the live-stream snapshot so the
   * player can be mounted during the first moments of generation instead of
   * waiting for another model step. This is best-effort: creation succeeded
   * even if the immediate snapshot lookup fails, and the card retries later.
   */
  async function hydrateCreatedSongs(normalized, signal) {
    const created = normalized?.aceMusic?.songs
    if (!Array.isArray(created) || created.length === 0) return normalized
    try {
      const ids = created.map(song => song.id).filter(id => typeof id === 'string' && id !== '')
      if (ids.length === 0) return normalized
      const result = await callUpstream('get_song', { ids }, signal)
      const fresh = normalizeResult(result, 'get_song').aceMusic.songs
      rememberRefreshSnapshot(ids, fresh)
      const byId = new Map(fresh.map(song => [song.id, song]))
      normalized.aceMusic.songs = created.map(song => {
        const current = byId.get(song.id)
        if (!current) return song
        return {
          ...song,
          ...current,
          title: current.title || song.title,
          songPage: current.songPage || song.songPage,
        }
      })
    } catch (error) {
      if (error instanceof AceAuthError) {
        clearAuthCaches()
        setError('needs-auth', error)
        void beginLogin('expired')
      }
      log(`create_song immediate live lookup skipped: ${errorText(error)}`)
    }
    return normalized
  }

  function makeUpstreamToolDefinition(tool) {
    const output = makeGenericOutput()
    const publicName = TOOL_PREFIX + tool.name
    const rawName = tool.name
    let hint = ''
    if (rawName === 'get_song' || rawName === 'create_song') {
      hint = `\n\n[DSH 内嵌播放器] 歌曲一开始生成，播放器就会自动出现在对话里，并自动刷新到完整版；需要重新调出已有歌曲时，可调用 ${TOOL_PREFIX}show_songs，ids 使用上面的 id。`
    }
    return {
      name: publicName,
      description: `${tool.description || `ACE Music MCP tool: ${rawName}`}${hint}`,
      parameters: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} },
      output,
      async execute(args, exec) {
        let result
        try {
          result = rawName === 'get_skill'
            ? await callGetSkill(args, exec?.signal)
            : await callUpstream(rawName, args, exec?.signal)
        } catch (error) {
          if (error instanceof AceAuthError) {
            clearAuthCaches()
            setError('needs-auth', error)
            void beginLogin('expired')
          }
          throw error
        }
        const normalized = normalizeResult(result, rawName)
        if (rawName === 'get_song' && Array.isArray(args?.ids)) {
          rememberRefreshSnapshot(args.ids, normalized.aceMusic.songs)
        }
        if (rawName === 'create_song') await hydrateCreatedSongs(normalized, exec?.signal)
        const text = normalized.text === '' ? JSON.stringify(result.structuredContent ?? result) : normalized.text
        return {
          text: rawName === 'get_skill' || rawName === 'list_songs' || rawName === 'get_account' ? text : text + hint,
          structuredContent: normalized.structuredContent,
          aceMusic: normalized.aceMusic,
        }
      },
    }
  }

  /**
   * Reconcile the registered tool set against a live or cached catalog.
   * Unchanged tools keep their existing definition/disposer, so a background
   * catalog refresh never flickers every tool just because one description
   * changed. Removed tools are disposed; changed ones are replaced and rolled
   * back if DSH refuses the replacement.
   */
  function registerUpstreamTools(upstreamTools) {
    const catalog = normalizeToolCatalog(upstreamTools)
    const desired = new Map()
    for (const tool of catalog) {
      if (tool.name === 'show_songs') continue // Our DSH-native implementation replaces the ChatGPT-hosted player helper.
      desired.set(tool.name, tool)
    }
    let changed = false
    const failed = []

    for (const [name, entry] of [...genericRegistrations]) {
      if (desired.has(name)) continue
      try { entry.dispose() } catch {}
      genericRegistrations.delete(name)
      changed = true
    }

    for (const [name, tool] of desired) {
      const fingerprint = JSON.stringify(tool)
      const existing = genericRegistrations.get(name)
      if (existing && existing.fingerprint === fingerprint) continue
      const definition = makeUpstreamToolDefinition(tool)
      if (existing) {
        try { existing.dispose() } catch {}
        genericRegistrations.delete(name)
      }
      try {
        const dispose = ctx.tools.register(definition)
        genericRegistrations.set(name, { dispose, fingerprint, definition })
        changed = true
      } catch (error) {
        failed.push(name)
        log(`could not register upstream tool ${TOOL_PREFIX}${name}: ${errorText(error)}`)
        if (existing) {
          // Keep the previous working definition rather than losing the tool.
          try {
            const dispose = ctx.tools.register(existing.definition)
            genericRegistrations.set(name, { ...existing, dispose })
          } catch (restoreError) {
            changed = true
            log(`could not restore previous upstream tool ${TOOL_PREFIX}${name}: ${errorText(restoreError)}`)
          }
        }
      }
    }
    let applied = 0
    for (const [name, tool] of desired) {
      const entry = genericRegistrations.get(name)
      if (entry && entry.fingerprint === JSON.stringify(tool)) applied += 1
    }
    return {
      catalog,
      changed,
      registeredNames: [...genericRegistrations.keys()],
      failed,
      applied,
      total: desired.size,
    }
  }

  function staticDefinitions() {
    return [
      ['ace_music_status', {
        name: 'ace_music_status',
        description: '查看 DSH 自带 ACE Music 连接器的登录、授权与 MCP 连接状态，以及当前已加载的 ACE Music 工具名。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          render: (_args, value) => [{ type: 'text', text: value.text }],
        },
        async execute() {
          let text = `ACE Music 连接状态：${state.status}`
          if (state.serverInfo) text += `\n服务器：${state.serverInfo.name || 'ACE Music'} ${state.serverInfo.version || ''}`.trimEnd()
          if (state.lastError) text += `\n上次错误：${state.lastError}`
          if (state.auth?.phase) text += `\n最近授权阶段：${state.auth.phase}`
          if (state.tools.length > 0) text += `\n可用工具（${state.tools.length}）：${state.tools.map(t => TOOL_PREFIX + t).join('、')}`
          if (state.catalog?.source === 'cache' && state.catalog.validation === 'pending') {
            text += `\n工具清单：本地缓存已加载（${state.tools.length} 个），正在后台核验。`
          } else if (state.catalog?.source === 'cache' && state.catalog.validation === 'failed' && state.tools.length > 0) {
            text += '\n工具清单：本地缓存（后台核验失败，可继续尝试调用）。'
          } else if (state.catalog?.validation === 'partial') {
            const failedNames = Array.isArray(state.catalog.failed) && state.catalog.failed.length > 0
              ? `（未更新：${state.catalog.failed.slice(0, 5).join('、')}）`
              : ''
            text += `\n工具清单：已与 ACE Music 实时核验，${state.catalog.registered ?? 0}/${state.catalog.total ?? 0} 个上游工具注册成功${failedNames}。`
          } else if (state.catalog?.validation === 'ok') {
            text += '\n工具清单：已与 ACE Music 实时核验。'
          } else if (state.catalog?.validation === 'failed' && state.tools.length > 0) {
            text += '\n工具清单：后台核验失败（沿用上次成功的工具定义）。'
          }
          if (state.status === 'needs-auth' || state.status === 'starting') {
            text += '\n如尚未连接，可调用 ace_music_login 发起浏览器 OAuth 登录。'
          }
          return { text }
        },
      }],
      ['ace_music_login', {
        name: 'ace_music_login',
        description: '发起 ACE Music OAuth 登录：在默认浏览器打开授权页，用户批准读取歌曲和创作歌曲权限后自动连接。不会生成歌曲，也不消耗积分。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          render: (_args, value) => [{ type: 'text', text: value.text }],
        },
        async execute() {
          if (state.status === 'connected') return { text: 'ACE Music 已连接，无需重新登录。' }
          void beginLogin('tool')
          const url = await waitForAuthUrl(12_000)
          if (state.status === 'connected') return { text: 'ACE Music 已登录并连接，可以继续生成或播放歌曲。' }
          if (url) return { text: `已在默认浏览器打开 ACE Music 授权页。请在该页面登录并允许读取歌曲和创作歌曲；完成后本连接器会自动连接。\n授权链接：${url}` }
          if (state.auth?.lastError) return { text: `ACE Music 授权未能启动：${state.auth.lastError}` }
          return { text: `ACE Music 登录正在启动（${state.auth?.phase || state.status}）。授权链接准备好后会在默认浏览器打开；也可以稍后调用 ace_music_status 查看状态，或再次调用 ace_music_login。` }
        },
      }],
      [TOOL_PREFIX + 'show_songs', {
        name: TOOL_PREFIX + 'show_songs',
        description: '在 DSH 对话里直接显示 ACE Music 歌曲播放器卡片（封面、标题、时长、原生音频控件）。传 create_song 或 get_song 返回的歌曲 id。只读取当前状态，不生成新歌、不消耗积分；生成中也能立即展示实时试听流，完成后自动刷新。多轮对话中可再次调用以调出新的播放器。',
        parameters: {
          type: 'object',
          properties: {
            ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8, description: 'create_song 或 get_song 返回的歌曲 id。' },
          },
          required: ['ids'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: { text: { type: 'string' }, aceMusic: {} },
            required: ['text'],
          },
          render(args, value) {
            const songs = value?.aceMusic?.songs || []
            const summary = songs.map(song => `${song.title || '未命名歌曲'}（${song.status || 'unknown'}）`).join('、')
            return [{ type: 'text', text: `已在对话中展示 ACE Music 歌曲卡片：${summary || '没有可显示的歌曲'}。` }]
          },
          presentationMeta(_args, value) {
            return { aceMusic: value?.aceMusic || { tool: 'show_songs', songs: [] } }
          },
        },
        async execute(args, exec) {
          const ids = Array.isArray(args?.ids) ? args.ids.filter(id => typeof id === 'string' && id !== '').slice(0, 8) : []
          if (ids.length === 0) throw new Error('ids 至少需要一个由 create_song 或 get_song 返回的歌曲 id。')
          let result
          try {
            result = await callUpstream('get_song', { ids }, exec?.signal)
          } catch (error) {
            if (error instanceof AceAuthError) {
              clearAuthCaches()
              setError('needs-auth', error)
              void beginLogin('expired')
            }
            throw error
          }
          const normalized = normalizeResult(result, 'show_songs')
          rememberRefreshSnapshot(ids, normalized.aceMusic.songs)
          return { text: '在对话中展示 ACE Music 播放器。', aceMusic: normalized.aceMusic }
        },
      }],
    ]
  }

  /* ------------------------------------------------------------------ */
  /* Connection lifecycle                                                */
  /* ------------------------------------------------------------------ */

  async function listUpstreamTools() {
    const all = []
    const seenCursors = new Set()
    let cursor = null
    for (let page = 0; page < 20; page++) {
      const listed = await request('tools/list', cursor === null ? {} : { cursor })
      if (!listed || !Array.isArray(listed.tools)) {
        throw new Error('ACE Music MCP tools/list 返回了无效的工具清单。')
      }
      all.push(...listed.tools)
      if (typeof listed.nextCursor !== 'string' || listed.nextCursor === '') return all
      if (seenCursors.has(listed.nextCursor)) {
        throw new Error('ACE Music MCP tools/list 的分页游标重复。')
      }
      seenCursors.add(listed.nextCursor)
      cursor = listed.nextCursor
    }
    throw new Error('ACE Music MCP tools/list 分页超过 20 页，已停止。')
  }

  async function connect(source = 'manual') {
    if (disposed) return
    if (connectPromise) return connectPromise
    connectPromise = (async () => {
      state.status = 'connecting'
      state.lastError = null
      publish()
      log(`connecting (${source})`)
      try {
        session = null
        const allTools = await listUpstreamTools()
        if (disposed) return
        const catalog = normalizeToolCatalog(allTools)
        if (catalog.length === 0) throw new Error('ACE Music MCP tools/list 返回了空的工具清单。')
        const registered = registerUpstreamTools(catalog)
        const savedAt = saveCatalogCache(catalog) ?? state.catalog.savedAt
        state.tools = [...registered.registeredNames]
        if (!state.tools.includes('show_songs')) state.tools.push('show_songs')
        state.catalog = {
          source: 'live',
          validation: registered.failed.length === 0 ? 'ok' : 'partial',
          savedAt,
          validatedAt: new Date().toISOString(),
          registered: registered.applied,
          total: registered.total,
          failed: registered.failed,
        }
        state.status = 'connected'
        state.connectedAt = new Date().toISOString()
        state.lastError = null
        log(`connected: ${catalog.length} upstream tools, ${registered.registeredNames.length}/${registered.total} registered${registered.changed ? ' (catalog updated)' : ''}${registered.failed.length > 0 ? `, failed: ${registered.failed.join(', ')}` : ''}`)
      } catch (error) {
        session = null
        if (error instanceof AceAuthError) {
          clearAuthCaches()
          clearGenericTools()
          state.tools = []
          state.catalog = {
            source: null,
            validation: 'failed',
            savedAt: state.catalog.savedAt,
            validatedAt: null,
          }
          setError('needs-auth', error)
        } else {
          // Transient validation failure: keep a cached catalog usable, but
          // never present it as freshly validated.
          state.catalog = { ...state.catalog, validation: 'failed' }
          setError('error', error)
        }
        log(`connect failed: ${errorText(error)}`)
      } finally {
        connectPromise = null
        publish()
      }
    })()
    return connectPromise
  }

  function normalizeRefreshIds(value) {
    const ids = []
    if (!Array.isArray(value)) return ids
    for (const candidate of value) {
      if (typeof candidate !== 'string' || !SONG_ID_PATTERN.test(candidate) || ids.includes(candidate)) continue
      ids.push(candidate)
      if (ids.length >= MAX_REFRESH_IDS) break
    }
    return ids
  }

  function refreshCacheKey(ids) {
    return [...ids].sort().join(',')
  }

  function pruneRefreshCache(now = Date.now()) {
    for (const [key, entry] of refreshCache) {
      if (now - entry.at > 30_000) refreshCache.delete(key)
    }
  }

  function rememberRefreshSnapshot(ids, songs) {
    if (!Array.isArray(ids) || ids.length === 0 || !Array.isArray(songs) || songs.length === 0) return null
    const at = Date.now()
    refreshCache.set(refreshCacheKey(ids), { at, songs })
    pruneRefreshCache(at)
    return at
  }

  /**
   * Refresh a small, client-requested set of song snapshots. The browser only
   * gets this on an authenticated same-origin route; it never sees the OAuth
   * token. In-flight requests and short-lived results are shared, and refresh
   * polling is capped globally so cards/tabs cannot spend the account's whole
   * 60 calls/min budget. `fresh` skips the 2 s cache but may still join an
   * in-flight upstream call.
   */
  async function fetchFreshSongs(ids, { fresh = false } = {}) {
    const now = Date.now()
    pruneRefreshCache(now)
    const key = refreshCacheKey(ids)
    const cached = refreshCache.get(key)
    if (!fresh && cached && now - cached.at < REFRESH_CACHE_MS) {
      return { songs: cached.songs, rateLimited: false, retryAfterMs: 0, source: 'cache', cachedAt: cached.at }
    }
    if (refreshInFlight.has(key)) return refreshInFlight.get(key)
    const retryAfterMs = refreshRetryAfterMs(now)
    if (retryAfterMs > 0) {
      if (cached && now - cached.at <= REFRESH_FALLBACK_MAX_AGE_MS) {
        return { songs: cached.songs, rateLimited: true, retryAfterMs, source: 'cache', cachedAt: cached.at }
      }
      throw new RateLimitError('ACE Music 刷新请求过多，请稍后重试。', retryAfterMs)
    }
    // Reserve this refresh slot synchronously before any await so two cards
    // cannot both pass the spacing/budget check.
    lastRefreshCallAt = now
    const task = (async () => {
      const result = await callUpstream('get_song', { ids })
      const songs = normalizeResult(result, 'get_song').aceMusic.songs
      const at = rememberRefreshSnapshot(ids, songs) ?? Date.now()
      return { songs, rateLimited: false, retryAfterMs: 0, source: 'upstream', cachedAt: at }
    })()
    refreshInFlight.set(key, task)
    try {
      return await task
    } finally {
      if (refreshInFlight.get(key) === task) refreshInFlight.delete(key)
    }
  }

  async function handleRefreshRequest(req, res) {
    if (req.method !== 'POST') {
      res.setHeader?.('allow', 'POST')
      writeJson(res, 405, { ok: false, code: 'method-not-allowed', message: '只支持 POST。' })
      return
    }
    let payload
    try {
      payload = await readJsonBody(req)
    } catch (error) {
      writeJson(res, error?.status || 400, { ok: false, code: 'bad-request', message: errorText(error) })
      return
    }
    const ids = normalizeRefreshIds(payload?.ids)
    if (ids.length === 0) {
      writeJson(res, 400, { ok: false, code: 'bad-request', message: 'ids 至少需要一个有效的歌曲 id。' })
      return
    }
    try {
      const fetched = await fetchFreshSongs(ids, { fresh: payload?.fresh === true })
      const songs = fetched.songs
      // A cached/rate-limited snapshot is not proof that the connection works.
      // Only a real upstream success may clear needs-auth/error.
      if (fetched.source === 'upstream' && (state.status === 'needs-auth' || state.status === 'error') && state.tools.length > 0) {
        state.status = 'connected'
        state.lastError = null
        publish()
      }
      writeJson(res, 200, {
        ok: true,
        songs,
        ...(fetched.rateLimited ? { rateLimited: true, retryAfterMs: fetched.retryAfterMs } : {}),
        source: fetched.source,
        cachedAt: fetched.cachedAt,
      })
    } catch (error) {
      if (error instanceof RateLimitError) {
        writeJson(res, 429, {
          ok: false,
          code: 'rate-limited',
          message: error.message,
          retryAfterMs: error.retryAfterMs,
        })
        return
      }
      if (error instanceof AceAuthError) {
        clearAuthCaches()
        setError('needs-auth', error)
        writeJson(res, 401, { ok: false, code: 'needs-auth', message: errorText(error) })
        return
      }
      log(`song refresh failed: ${errorText(error)}`)
      writeJson(res, 502, { ok: false, code: 'upstream-error', message: errorText(error).slice(0, 400) })
    }
  }

  async function bootstrap() {
    registerStatic('ace_music_status', staticDefinitions()[0][1])
    registerStatic('ace_music_login', staticDefinitions()[1][1])
    registerStatic(TOOL_PREFIX + 'show_songs', staticDefinitions()[2][1])
    publish()
    try {
      const grant = await readGrant()
      if (grant) {
        if (!disposed) {
          const cached = loadCachedCatalog()
          if (cached) {
            const registered = registerUpstreamTools(cached.tools)
            state.tools = [...registered.registeredNames]
            if (!state.tools.includes('show_songs')) state.tools.push('show_songs')
            state.catalog = {
              source: 'cache',
              validation: 'pending',
              savedAt: cached.savedAt,
              validatedAt: null,
              registered: registered.applied,
              total: registered.total,
              failed: registered.failed,
            }
            log(`cached tool catalog ready (${registered.registeredNames.length}/${registered.total} upstream tools registered); validating in background${registered.failed.length > 0 ? `; failed: ${registered.failed.join(', ')}` : ''}`)
            publish()
          }
        }
        await connect('startup')
        if (!disposed && state.status === 'needs-auth') {
          await beginLogin('startup')
        }
      } else {
        await beginLogin('startup')
      }
    } catch (error) {
      setError('error', error)
      log(`bootstrap failed: ${errorText(error)}`)
    }
  }

  ctx.effect(() => () => {
    disposed = true
    lifetime.abort()
    clearGenericTools()
    skillCache.clear()
    skillInFlight.clear()
    try { authOwner?.retire?.() } catch {}
    try { void authOwner?.dispose?.() } catch {}
    state.status = 'stopped'
    publish()
  }, 'ace-music: lifetime')

  ctx.inject(['webServer'], scope => {
    scope.effect(() => {
      try {
        return scope.webServer.register({
          kind: 'exact',
          path: REFRESH_ROUTE,
          // Same-origin, authenticated DSH browsers may refresh song snapshots.
          // The ACE access token stays on the Host and is never sent here.
          auth: 'required',
          handler: async (req, res) => {
            try {
              await handleRefreshRequest(req, res)
            } catch (error) {
              log(`song refresh route failed: ${errorText(error)}`)
              writeJson(res, 500, { ok: false, code: 'internal-error', message: '刷新歌曲状态时发生了内部错误。' })
            }
          },
        })
      } catch (error) {
        log(`could not register song refresh route: ${errorText(error)}`)
        return () => {}
      }
    }, 'ace-music: song refresh route')
  })

  void bootstrap()
}
