/**
 * Regression tests for the ACE Music connector's live-player plumbing.
 *
 * Run with: node test/ace-music-regression.test.mjs
 * No network or real credentials are used: fetch and the MCP endpoint are
 * replaced in-process, while the real Host plugin code is exercised.
 */
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// The Host writes its diagnostic status file through os.tmpdir(). Isolate the
// test so running it never touches the real DSH connector's status file.
const isolatedTemp = mkdtempSync(path.join(os.tmpdir(), 'ace-music-regression-'))
process.env.TEMP = isolatedTemp
process.env.TMP = isolatedTemp
// Keep the plugin's tool-manifest cache inside this test's temp directory.
// Without this, a mocked tools/list would be cached into the real DSH_HOME.
process.env.DSH_HOME = isolatedTemp
const plugin = await import(`${pathToFileURL(path.join(root, 'index.js')).href}?test=${Date.now()}`)

const ids = ['so_test_song_a', 'so_test_song_b']
const upstream = {
  version: 1,
  authFailure: false,
  getSongCalls: 0,
  songs: new Map(ids.map(id => [id, {
    id, title: id.endsWith('_a') ? '测试歌曲 A' : '测试歌曲 B', status: 'rendering',
    model_name: 'ACE Music v1', duration_sec: null,
    song_page: 'https://acemusic.ai/song/test-' + id,
  }])),
}

function linkFor(id) {
  const song = upstream.songs.get(id)
  const media = `https://acemusic.ai/mcp/play/${id}`
  if (song.status === 'ready') return { audio: `${media}/final?v=${upstream.version}`, cover: `${media}/cover?v=${upstream.version}` }
  return { live: `${media}/live?v=${upstream.version}`, cover: `${media}/cover?v=${upstream.version}` }
}

function upstreamSong(id) {
  const song = upstream.songs.get(id)
  return {
    id: song.id, title: song.title, kind: 'song', status: song.status,
    model: 'acemusic-v1', model_name: song.model_name,
    duration_sec: song.duration_sec, song_page: song.song_page,
  }
}

function rpc(message, headers = {}) {
  return new Response(JSON.stringify(message), {
    status: 200, headers: { 'content-type': 'application/json', ...headers },
  })
}

globalThis.fetch = async (input, init = {}) => {
  assert.equal(String(input), 'https://acemusic.ai/mcp')
  const message = JSON.parse(init.body)
  if (message.method === 'initialize') {
    return rpc({ jsonrpc: '2.0', id: message.id, result: {
      protocolVersion: '2025-06-18', serverInfo: { name: 'acemusic-test', version: '1.0.0' },
    } }, { 'mcp-session-id': 'test-session' })
  }
  if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
  if (message.method === 'tools/list') {
    return rpc({ jsonrpc: '2.0', id: message.id, result: { tools: ['create_song', 'get_song', 'get_skill'].map(name => ({
      name, description: name, inputSchema: { type: 'object', properties: {} },
    })) } })
  }
  if (message.method === 'tools/call') {
    const { name, arguments: args } = message.params
    if (name === 'get_skill') {
      if (upstream.authFailure) {
        return rpc({ jsonrpc: '2.0', id: message.id, result: {
          isError: true, content: [{ type: 'text', text: 'ACE Music 授权已失效，请重新登录。' }],
        } })
      }
      return rpc({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } })
    }
    if (name === 'create_song') {
      const created = ids.map(upstreamSong)
      return rpc({ jsonrpc: '2.0', id: message.id, result: {
        content: [{ type: 'text', text: 'Started 2 versions.' }], structuredContent: { songs: created },
      } })
    }
    if (name === 'get_song') {
      upstream.getSongCalls++
      await delay(10)
      if (upstream.authFailure) {
        return rpc({ jsonrpc: '2.0', id: message.id, result: {
          isError: true, content: [{ type: 'text', text: 'ACE Music 授权已失效，请重新登录。' }],
        } })
      }
      const requested = Array.isArray(args?.ids) ? args.ids : []
      const songs = requested.filter(id => upstream.songs.has(id)).map(upstreamSong)
      return rpc({ jsonrpc: '2.0', id: message.id, result: {
        content: [{ type: 'text', text: JSON.stringify({ songs }) }],
        structuredContent: { songs },
        _meta: { 'acemusic/player': { links: Object.fromEntries(songs.map(song => [song.id, linkFor(song.id)])) } },
      } })
    }
  }
  throw new Error(`Unexpected mock MCP request: ${message.method}`)
}

const tools = new Map()
const cleanups = []
let route
let authStarts = 0
let grant = {
  kind: 'grant',
  payload: {
    type: 'mcp-oauth-grant', id: 'test-grant', clientId: 'test-client',
    resource: 'https://acemusic.ai/mcp', metadata: { token_endpoint: 'https://acemusic.ai/oauth/token' },
    tokens: { access_token: 'test-access', refresh_token: 'test-refresh', scope: 'songs:read songs:create' },
    expiresAt: Date.now() + 3_600_000,
  },
}
const authView = { phase: 'waiting' }
const ctx = {
  logger: { info() {} },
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
    async readRecord() { return grant },
    async modifyRecord(_key, mutate) { grant = (await mutate(grant)) ?? grant; return grant },
  },
  mcpClientHost: {
    validate(config) { return config },
    authorization() {
      return {
        current() { return authView },
        async start() { authStarts++; return authView },
        retire() {}, dispose() {},
      }
    },
  },
  inject(names, callback) {
    if (!names.includes('webServer')) return
    callback({
      effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose); return dispose },
      webServer: { register(definition) { route = definition; return () => { route = undefined } } },
    })
  },
}

plugin.apply(ctx)
for (let attempt = 0; attempt < 100 && !(route && tools.has('mcp__ace_music__get_song')); attempt++) await delay(10)
assert.ok(route, 'authenticated refresh route was registered')
assert.equal(route.path, '/api/ace-music/songs')
assert.equal(route.auth, 'required')
assert.ok(tools.has('mcp__ace_music__create_song'), 'create_song registered')
assert.ok(tools.has('mcp__ace_music__get_song'), 'get_song registered')
assert.ok(tools.has('mcp__ace_music__get_skill'), 'get_skill registered')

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

async function refresh(body, method = 'POST') {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
  req.method = method
  const res = response()
  await route.handler(req, res)
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null }
}

// 1. create_song returns a live media link immediately, without another model step.
const created = await tools.get('mcp__ace_music__create_song').execute({ style: 'cute test pop' }, {})
assert.equal(created.aceMusic.tool, 'create_song')
assert.equal(created.aceMusic.songs.length, 2)
for (const song of created.aceMusic.songs) {
  assert.equal(song.status, 'rendering')
  assert.equal(song.live, true)
  assert.match(song.audioUrl, /\/live\?v=1$/)
}
assert.equal(upstream.getSongCalls, 1, 'create_song hydrated through exactly one immediate get_song')

// 2. The browser refresh route reports rendering/live, then final/ready with a new URL.
const beforeCachedRefresh = upstream.getSongCalls
let refreshed = await refresh({ ids })
assert.equal(refreshed.status, 200)
assert.equal(refreshed.json.ok, true)
assert.equal(upstream.getSongCalls, beforeCachedRefresh, 'the first refresh reuses the create_song snapshot')
assert.ok(refreshed.json.songs.every(song => song.status === 'rendering' && song.live && song.audioUrl.includes('/live')))
upstream.version = 2
for (const song of upstream.songs.values()) { song.status = 'ready'; song.duration_sec = 180 }
const beforeFresh = upstream.getSongCalls
refreshed = await refresh({ ids, fresh: true })
assert.equal(refreshed.status, 200)
assert.equal(upstream.getSongCalls, beforeFresh + 1, 'fresh:true bypasses the 2 s Host cache')
assert.ok(refreshed.json.songs.every(song => song.status === 'ready' && !song.live && song.audioUrl.includes('/final?v=2')))
await delay(2100) // let the short-lived Host response cache expire
refreshed = await refresh({ ids })
assert.equal(refreshed.json.ok, true)
assert.ok(refreshed.json.songs.every(song => song.status === 'ready' && !song.live && song.durationSec === 180))
assert.ok(refreshed.json.songs.every(song => song.audioUrl.includes('/final?v=2')))

// 3. Concurrent watchers share one upstream get_song request.
await delay(1700) // let the Host's smooth refresh spacing release the next slot
const beforeDedupe = upstream.getSongCalls
const one = ['so_test_song_a']
const [r1, r2, r3] = await Promise.all([refresh({ ids: one }), refresh({ ids: one }), refresh({ ids: one })])
assert.equal(r1.status, 200)
assert.equal(r2.status, 200)
assert.equal(r3.status, 200)
assert.equal(upstream.getSongCalls, beforeDedupe + 1, 'in-flight requests for the same ids are deduplicated')

// 4. Invalid ids are rejected locally and wrong methods are refused.
const beforeInvalid = upstream.getSongCalls
const bad = await refresh({ ids: ['not an id', '../../etc/passwd'] })
assert.equal(bad.status, 400)
assert.equal(upstream.getSongCalls, beforeInvalid)
const wrongMethod = await refresh(undefined, 'GET')
assert.equal(wrongMethod.status, 405)
assert.equal(wrongMethod.json.code, 'method-not-allowed')

// 5. Authorization errors from ordinary tools update connector state and start recovery.
upstream.authFailure = true
await assert.rejects(
  () => tools.get('mcp__ace_music__get_skill').execute({ name: 'lyrics' }, {}),
  /授权已失效/,
)
const statusText = (await tools.get('ace_music_status').execute({}, {})).text
assert.doesNotMatch(statusText, /连接状态：connected/)
assert.ok(authStarts >= 1, 'expired authorization starts the login flow instead of saying already connected')

for (const dispose of cleanups.reverse()) {
  try { dispose() } catch {}
}
await delay(0)
rmSync(isolatedTemp, { recursive: true, force: true })
console.log('ACE Music connector regression tests passed (5 groups).')
