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
import { renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
const MAX_REFRESH_IDS = 20
const SONG_ID_PATTERN = /^[A-Za-z0-9_-]{4,128}$/

class AceAuthError extends Error {}
class SessionExpiredError extends Error {}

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
  let genericDisposers = []
  const refreshCache = new Map()
  const refreshInFlight = new Map()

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
    for (const dispose of genericDisposers) {
      try { dispose() } catch {}
    }
    genericDisposers = []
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
        setError('needs-auth', error)
        void beginLogin('expired')
      }
      log(`create_song immediate live lookup skipped: ${errorText(error)}`)
    }
    return normalized
  }

  function registerUpstreamTools(upstreamTools) {
    clearGenericTools()
    const output = makeGenericOutput()
    for (const tool of upstreamTools) {
      if (!tool || typeof tool.name !== 'string') continue
      if (tool.name === 'show_songs') continue // Our DSH-native implementation below replaces the ChatGPT-hosted player helper.
      const publicName = TOOL_PREFIX + tool.name
      const rawName = tool.name
      let hint = ''
      if (rawName === 'get_song' || rawName === 'create_song') {
        hint = `\n\n[DSH 内嵌播放器] 歌曲一开始生成，播放器就会自动出现在对话里，并自动刷新到完整版；需要重新调出已有歌曲时，可调用 ${TOOL_PREFIX}show_songs，ids 使用上面的 id。`
      }
      const definition = {
        name: publicName,
        description: `${tool.description || `ACE Music MCP tool: ${rawName}`}${hint}`,
        parameters: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} },
        output,
        async execute(args, exec) {
          let result
          try {
            result = await callUpstream(rawName, args, exec?.signal)
          } catch (error) {
            if (error instanceof AceAuthError) {
              setError('needs-auth', error)
              void beginLogin('expired')
            }
            throw error
          }
          const normalized = normalizeResult(result, rawName)
          if (rawName === 'create_song') await hydrateCreatedSongs(normalized, exec?.signal)
          const text = normalized.text === '' ? JSON.stringify(result.structuredContent ?? result) : normalized.text
          return {
            text: rawName === 'get_skill' || rawName === 'list_songs' || rawName === 'get_account' ? text : text + hint,
            structuredContent: normalized.structuredContent,
            aceMusic: normalized.aceMusic,
          }
        },
      }
      try { genericDisposers.push(ctx.tools.register(definition)) } catch (error) {
        log(`could not register upstream tool ${publicName}: ${errorText(error)}`)
      }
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
          if (state.status !== 'connected') text += '\n如尚未连接，可调用 ace_music_login 发起浏览器 OAuth 登录。'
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
              setError('needs-auth', error)
              void beginLogin('expired')
            }
            throw error
          }
          const normalized = normalizeResult(result, 'show_songs')
          return { text: '在对话中展示 ACE Music 播放器。', aceMusic: normalized.aceMusic }
        },
      }],
    ]
  }

  /* ------------------------------------------------------------------ */
  /* Connection lifecycle                                                */
  /* ------------------------------------------------------------------ */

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
        const listed = await request('tools/list', {})
        if (disposed) return
        const tools = Array.isArray(listed.tools) ? listed.tools : []
        state.tools = tools.map(tool => tool.name).filter(name => typeof name === 'string')
        if (!state.tools.includes('show_songs')) state.tools.push('show_songs')
        registerUpstreamTools(tools)
        state.status = 'connected'
        state.connectedAt = new Date().toISOString()
        state.lastError = null
        log(`connected: ${tools.length} upstream tools`)
      } catch (error) {
        session = null
        if (error instanceof AceAuthError) {
          setError('needs-auth', error)
        } else {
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

  /**
   * Refresh a small, client-requested set of song snapshots. The browser only
   * gets this on an authenticated same-origin route; it never sees the OAuth
   * token. In-flight and short-lived results are shared so several historical
   * player cards watching the same song do not multiply upstream requests.
   */
  async function fetchFreshSongs(ids) {
    const key = [...ids].sort().join(',')
    const cached = refreshCache.get(key)
    if (cached && Date.now() - cached.at < REFRESH_CACHE_MS) return cached.songs
    if (refreshInFlight.has(key)) return refreshInFlight.get(key)
    const task = (async () => {
      const result = await callUpstream('get_song', { ids })
      const songs = normalizeResult(result, 'get_song').aceMusic.songs
      refreshCache.set(key, { at: Date.now(), songs })
      for (const [cacheKey, entry] of refreshCache) {
        if (Date.now() - entry.at > 30_000) refreshCache.delete(cacheKey)
      }
      return songs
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
      const songs = await fetchFreshSongs(ids)
      if ((state.status === 'needs-auth' || state.status === 'error') && state.tools.length > 0) {
        state.status = 'connected'
        state.lastError = null
        publish()
      }
      writeJson(res, 200, { ok: true, songs })
    } catch (error) {
      if (error instanceof AceAuthError) {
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
