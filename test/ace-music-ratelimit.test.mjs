/**
 * Refresh rate-budget tests for the ACE Music connector.
 *
 * Run with: node test/ace-music-ratelimit.test.mjs
 * The mock upstream is instant. A fake clock lets the test exercise the 60 s
 * window and the minimum spacing without waiting a real minute.
 */
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const isolatedTemp = mkdtempSync(path.join(os.tmpdir(), 'ace-music-ratelimit-'))
process.env.TEMP = isolatedTemp
process.env.TMP = isolatedTemp
process.env.DSH_HOME = isolatedTemp
const plugin = await import(`${pathToFileURL(path.join(root, 'index.js')).href}?test=${Date.now()}`)

const ID_A = 'so_test_song_a'
const ID_B = 'so_test_song_b'
const ID_C = 'so_test_song_c'
let getSongCalls = 0

function rpc(message) {
  return new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json' } })
}

const upstream = { authFailure: false }

globalThis.fetch = async (input, init = {}) => {
  assert.equal(String(input), 'https://acemusic.ai/mcp')
  const message = JSON.parse(init.body)
  if (message.method === 'initialize') {
    return rpc({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'acemusic-test', version: '1.0.0' } } })
  }
  if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
  if (message.method === 'tools/list') {
    return rpc({ jsonrpc: '2.0', id: message.id, result: { tools: [
      { name: 'get_song', description: 'Look up songs', inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } } } },
      { name: 'create_song', description: 'Create a song', inputSchema: { type: 'object', properties: {} } },
    ] } })
  }
  if (message.method === 'tools/call') {
    const { name, arguments: args } = message.params
    if (name === 'get_song') {
      getSongCalls++
      if (upstream.authFailure) {
        return rpc({ jsonrpc: '2.0', id: message.id, result: {
          isError: true, content: [{ type: 'text', text: 'ACE Music 授权已失效，请重新登录。' }],
        } })
      }
      const ids = Array.isArray(args?.ids) ? args.ids : []
      const songs = ids.map((id, index) => ({
        id, title: `Song ${index + 1}`, status: 'ready', model_name: 'ACE Music v1', duration_sec: 120,
        song_page: `https://acemusic.ai/song/${id}`,
      }))
      const links = Object.fromEntries(ids.map(id => [id, {
        audio: `https://acemusic.ai/mcp/play/${id}/final`,
        cover: `https://acemusic.ai/mcp/play/${id}/cover`,
      }]))
      return rpc({ jsonrpc: '2.0', id: message.id, result: {
        content: [{ type: 'text', text: JSON.stringify({ songs }) }],
        structuredContent: { songs },
        _meta: { 'acemusic/player': { links } },
      } })
    }
    throw new Error(`Unexpected tool: ${name}`)
  }
  throw new Error(`Unexpected MCP method: ${message.method}`)
}

const grant = {
  kind: 'grant',
  payload: {
    type: 'mcp-oauth-grant', id: 'test-grant', clientId: 'test-client',
    resource: 'https://acemusic.ai/mcp', metadata: { token_endpoint: 'https://acemusic.ai/oauth/token' },
    tokens: { access_token: 'test-access', refresh_token: 'test-refresh' },
    expiresAt: Date.now() + 3_600_000,
  },
}

function makeCtx() {
  const state = { tools: new Map(), cleanups: [], routes: [] }
  const ctx = {
    logger: { info() {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') state.cleanups.push(dispose)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    tools: {
      register(definition) {
        state.tools.set(definition.name, definition)
        return () => state.tools.delete(definition.name)
      },
    },
    credentials: { async readRecord() { return grant }, async modifyRecord() { return grant } },
    mcpClientHost: {
      validate(config) { return config },
      authorization() { return { current() { return { phase: 'cancelled' } }, async start() { throw new Error('not used') }, retire() {}, dispose() {} } },
    },
    inject(names, callback) {
      if (!names.includes('webServer')) return
      callback({
        effect(fn) {
          const dispose = fn()
          if (typeof dispose === 'function') state.cleanups.push(dispose)
          return dispose
        },
        webServer: {
          register(definition) {
            state.routes.push(definition)
            return () => { state.routes = state.routes.filter(route => route !== definition) }
          },
        },
      })
    },
  }
  return { ctx, state }
}

function response() {
  return {
    headersSent: false, writableEnded: false, headers: {}, statusCode: 0, body: '',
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

async function waitFor(check, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(5)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function refresh(state, body) {
  const route = state.routes.find(candidate => candidate.path === '/api/ace-music/songs')
  assert.ok(route, 'refresh route registered')
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.method = 'POST'
  const res = response()
  await route.handler(req, res)
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null }
}

async function startConnected() {
  getSongCalls = 0
  upstream.authFailure = false
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  await waitFor(() => state.tools.has('mcp__ace_music__get_song'), 2000, 'connected plugin')
  await waitFor(async () => (await state.tools.get('ace_music_status').execute({}, {})).text.includes('连接状态：connected'), 2000, 'connected status')
  return state
}

async function dispose(state) {
  for (const cleanup of state.cleanups.reverse()) { try { cleanup() } catch {} }
  await delay(10)
}

async function statusText(state) {
  return (await state.tools.get('ace_music_status').execute({}, {})).text
}

function installFakeClock() {
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  return {
    advance(ms) { now += ms },
    restore() { Date.now = realNow },
  }
}

// 1. Refresh starts are spaced smoothly, cached fallback is age-bounded, the
//    60 s window is enforced, and the budget recovers after the window rolls.
{
  const state = await startConnected()
  const clock = installFakeClock()
  try {
    const a = [ID_A]
    let result = await refresh(state, { ids: a, fresh: true })
    assert.equal(result.status, 200)
    assert.equal(result.json.source, 'upstream')
    assert.equal(result.json.rateLimited, undefined)
    assert.equal(getSongCalls, 1)

    // Immediate retry: spaced out; the fresh snapshot (0 ms old) is returned
    // with rateLimited metadata instead of hitting upstream again.
    result = await refresh(state, { ids: a, fresh: true })
    assert.equal(result.status, 200)
    assert.equal(result.json.rateLimited, true)
    assert.equal(result.json.source, 'cache')
    assert.ok(result.json.retryAfterMs >= 500)
    assert.equal(getSongCalls, 1)

    clock.advance(result.json.retryAfterMs + 5)
    result = await refresh(state, { ids: a, fresh: true })
    assert.equal(result.status, 200)
    assert.equal(result.json.source, 'upstream')
    assert.equal(getSongCalls, 2)

    // A different id with no cache is rejected (not served stale) while the
    // minimum spacing is still active.
    result = await refresh(state, { ids: [ID_B], fresh: true })
    assert.equal(result.status, 429)
    assert.equal(result.json.code, 'rate-limited')
    assert.ok(result.json.retryAfterMs > 0)
    assert.equal(getSongCalls, 2)
    clock.advance(result.json.retryAfterMs + 5)
    result = await refresh(state, { ids: [ID_B], fresh: true })
    assert.equal(result.status, 200)
    assert.equal(result.json.source, 'upstream')
    assert.equal(getSongCalls, 3)

    // Fill the 60 s window with real tool calls (33 + 3 refresh calls = 36).
    for (let i = 0; i < 33; i++) {
      await state.tools.get('mcp__ace_music__get_song').execute({ ids: a }, {})
    }
    assert.equal(getSongCalls, 36)

    result = await refresh(state, { ids: a, fresh: true })
    assert.equal(result.status, 200)
    assert.equal(result.json.rateLimited, true)
    assert.equal(result.json.source, 'cache', 'full-window fallback uses a recent cached snapshot')
    assert.ok(result.json.retryAfterMs > 0)
    assert.equal(getSongCalls, 36, 'full-window cached fallback makes no upstream call')

    result = await refresh(state, { ids: [ID_C], fresh: true })
    assert.equal(result.status, 429, 'full-window request without a cache is rejected')
    assert.equal(result.json.code, 'rate-limited')
    assert.equal(getSongCalls, 36)

    // After the window rolls, the budget recovers and the new id is fetched.
    clock.advance(61_000)
    result = await refresh(state, { ids: [ID_C], fresh: true })
    assert.equal(result.status, 200)
    assert.equal(result.json.source, 'upstream')
    assert.equal(getSongCalls, 37)
  } finally {
    clock.restore()
    await dispose(state)
  }
}

// 2. An authorization failure clears snapshots; a throttled request without a
//    cache must not flip needs-auth back to connected. A real upstream success
//    later may restore connected.
{
  const state = await startConnected()
  const clock = installFakeClock()
  try {
    let result = await refresh(state, { ids: [ID_A], fresh: true })
    assert.equal(result.status, 200)
    assert.equal(getSongCalls, 1)

    clock.advance(2_000)
    upstream.authFailure = true
    result = await refresh(state, { ids: [ID_A], fresh: true })
    assert.equal(result.status, 401)
    assert.equal(result.json.code, 'needs-auth')
    assert.equal(getSongCalls, 2)
    await delay(50)
    assert.match(await statusText(state), /连接状态：needs-auth/)

    // Immediately retry while the spacing gate is still closed: the old cache
    // was cleared, so this is 429 — and the status must stay needs-auth.
    result = await refresh(state, { ids: [ID_A], fresh: true })
    assert.equal(result.status, 429)
    assert.equal(result.json.code, 'rate-limited')
    assert.equal(getSongCalls, 2)
    await delay(20)
    const stillNeedsAuth = await statusText(state)
    assert.match(stillNeedsAuth, /连接状态：needs-auth/)
    assert.doesNotMatch(stillNeedsAuth, /连接状态：connected/)

    upstream.authFailure = false
    clock.advance(2_000)
    result = await refresh(state, { ids: [ID_A], fresh: true })
    assert.equal(result.status, 200)
    assert.equal(result.json.source, 'upstream')
    assert.equal(getSongCalls, 3)
    assert.match(await statusText(state), /连接状态：connected/)
  } finally {
    upstream.authFailure = false
    clock.restore()
    await dispose(state)
  }
}

rmSync(isolatedTemp, { recursive: true, force: true })
console.log('ACE Music rate-limit tests passed (2 groups: smooth budget/window/cache fallback and auth-state protection).')
