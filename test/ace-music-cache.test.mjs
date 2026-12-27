/**
 * Startup-catalog and skill-document cache tests for the ACE Music connector.
 *
 * Run with: node test/ace-music-cache.test.mjs
 * No network, real DSH_HOME, or real credentials are used. The real Host
 * plugin code is exercised against an in-process MCP mock; every scenario gets
 * its own fake plugin context and cleans up after itself.
 */
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const isolatedTemp = mkdtempSync(path.join(os.tmpdir(), 'ace-music-cache-'))
process.env.TEMP = isolatedTemp
process.env.TMP = isolatedTemp
process.env.DSH_HOME = isolatedTemp
const plugin = await import(`${pathToFileURL(path.join(root, 'index.js')).href}?test=${Date.now()}`)

const CACHE_FILE = path.join(isolatedTemp, 'cache', 'dsh-acemusic-cmcp', 'tools-manifest.json')
const STATIC_TOOLS = ['ace_music_status', 'ace_music_login', 'mcp__ace_music__show_songs']
const GENERIC_TOOLS = ['mcp__ace_music__create_song', 'mcp__ace_music__get_song', 'mcp__ace_music__get_skill']
const INPUT_SCHEMA = { type: 'object', properties: { name: { type: 'string' } }, additionalProperties: false }
const BASE_TOOLS = [
  { name: 'create_song', description: 'Create a song', inputSchema: { type: 'object', properties: { style: { type: 'string' } } } },
  { name: 'get_song', description: 'Look up songs', inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } } } },
  { name: 'get_skill', description: 'Read an ACE Music skill', inputSchema: INPUT_SCHEMA },
  { name: 'show_songs', description: 'Upstream player helper', inputSchema: INPUT_SCHEMA },
]

const upstream = {
  mode: 'ok',
  grantPresent: true,
  tools: () => BASE_TOOLS,
  initializeCalls: 0,
  listCalls: 0,
  getSkillCalls: 0,
  gate: null,
  skillAuthFailure: false,
  pages: null,
  failureNames: new Set(),
}
let authView = { phase: 'cancelled' }

function createGate() {
  let release
  const promise = new Promise(resolve => { release = resolve })
  return { promise, release }
}

function rpc(message) {
  return new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json' } })
}

globalThis.fetch = async (input, init = {}) => {
  assert.equal(String(input), 'https://acemusic.ai/mcp')
  const message = JSON.parse(init.body)
  if (message.method === 'initialize') {
    upstream.initializeCalls++
    if (upstream.gate) await upstream.gate.promise
    if (upstream.mode === 'network') throw new TypeError('fetch failed')
    if (upstream.mode === 'auth') return new Response(null, { status: 401 })
    return rpc({ jsonrpc: '2.0', id: message.id, result: {
      protocolVersion: '2025-06-18', serverInfo: { name: 'acemusic-test', version: '1.0.0' },
    } })
  }
  if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
  if (message.method === 'tools/list') {
    upstream.listCalls++
    if (upstream.mode === 'network') throw new TypeError('fetch failed')
    if (upstream.pages) {
      return rpc({ jsonrpc: '2.0', id: message.id, result: upstream.pages[upstream.listCalls - 1] ?? { tools: [] } })
    }
    return rpc({ jsonrpc: '2.0', id: message.id, result: { tools: upstream.tools() } })
  }
  if (message.method === 'tools/call') {
    const { name, arguments: args } = message.params
    if (name === 'get_skill') {
      upstream.getSkillCalls++
      await delay(20)
      if (upstream.skillAuthFailure) {
        return rpc({ jsonrpc: '2.0', id: message.id, result: {
          isError: true, content: [{ type: 'text', text: 'ACE Music 授权已失效，请重新登录。' }],
        } })
      }
      const skill = typeof args?.name === 'string' ? args.name : 'unknown'
      return rpc({ jsonrpc: '2.0', id: message.id, result: {
        content: [{ type: 'text', text: `# ${skill}\nSkill body` }],
        structuredContent: { name: skill },
      } })
    }
    throw new Error(`Unexpected mock tool: ${name}`)
  }
  throw new Error(`Unexpected mock MCP method: ${message.method}`)
}

const grant = {
  kind: 'grant',
  payload: {
    type: 'mcp-oauth-grant', id: 'test-grant', clientId: 'test-client',
    resource: 'https://acemusic.ai/mcp', metadata: { token_endpoint: 'https://acemusic.ai/oauth/token' },
    tokens: { access_token: 'test-access', refresh_token: 'test-refresh', scope: 'songs:read songs:create' },
    expiresAt: Date.now() + 3_600_000,
  },
}

function makeCtx() {
  const state = {
    tools: new Map(),
    registrations: new Map(),
    cleanups: [],
    routes: [],
  }
  const ctx = {
    logger: { info() {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') state.cleanups.push(dispose)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    tools: {
      register(definition) {
        if (upstream.failureNames.has(definition.name)) {
          upstream.failureNames.delete(definition.name)
          throw new Error('simulated registration failure')
        }
        state.registrations.set(definition.name, (state.registrations.get(definition.name) || 0) + 1)
        state.tools.set(definition.name, definition)
        return () => {
          if (state.tools.get(definition.name) === definition) state.tools.delete(definition.name)
        }
      },
    },
    credentials: {
      async readRecord() { return upstream.grantPresent ? grant : undefined },
      async modifyRecord() { return grant },
    },
    mcpClientHost: {
      validate(config) { return config },
      authorization() {
        return {
          current() { return authView },
          async start() { return authView },
          retire() {}, dispose() {},
        }
      },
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

async function waitFor(check, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(5)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function statusText(state) {
  const definition = state.tools.get('ace_music_status')
  assert.ok(definition, 'status tool is registered')
  return (await definition.execute({}, {})).text
}

async function dispose(state) {
  for (const cleanup of state.cleanups.reverse()) {
    try { cleanup() } catch {}
  }
  await delay(10)
}

function writeCache(tools = BASE_TOOLS, savedAt = Date.now()) {
  mkdirSync(path.dirname(CACHE_FILE), { recursive: true })
  writeFileSync(CACHE_FILE, JSON.stringify({ version: 1, savedAt, tools }), 'utf8')
}

function removeCache() {
  rmSync(CACHE_FILE, { force: true })
}

function resetUpstream() {
  upstream.mode = 'ok'
  upstream.grantPresent = true
  upstream.tools = () => BASE_TOOLS
  upstream.initializeCalls = 0
  upstream.listCalls = 0
  upstream.getSkillCalls = 0
  upstream.gate = null
  upstream.skillAuthFailure = false
  upstream.pages = null
  upstream.failureNames = new Set()
  authView = { phase: 'cancelled' }
}

// ---------------------------------------------------------------------------
// 1. A cached catalog is registered before the background network validation
//    can finish. The same catalog does not get re-registered after validation.
// ---------------------------------------------------------------------------
resetUpstream()
removeCache()
writeCache()
upstream.gate = createGate()
{
  const { ctx, state } = makeCtx()
  const started = performance.now()
  plugin.apply(ctx)
  await waitFor(() => GENERIC_TOOLS.every(name => state.tools.has(name)), 1000, 'cached tools')
  const readyMs = performance.now() - started
  assert.ok(readyMs < 500, `cached tools should be ready well before a network round trip (got ${readyMs.toFixed(1)} ms)`)
  assert.equal(upstream.listCalls, 0, 'tools/list has not completed while initialize is blocked')
  for (const name of GENERIC_TOOLS) assert.equal(state.registrations.get(name), 1, `${name} registered once from cache`)
  const pendingStatus = await statusText(state)
  assert.match(pendingStatus, /本地缓存已加载/)
  assert.match(pendingStatus, /正在后台核验/)
  assert.doesNotMatch(pendingStatus, /连接状态：connected/)

  upstream.gate.release()
  await waitFor(() => upstream.listCalls === 1, 2000, 'background tools/list')
  await waitFor(async () => (await statusText(state)).includes('连接状态：connected'), 2000, 'connected status')
  const connectedStatus = await statusText(state)
  assert.match(connectedStatus, /连接状态：connected/)
  assert.match(connectedStatus, /工具清单：已与 ACE Music 实时核验/)
  for (const name of GENERIC_TOOLS) assert.equal(state.registrations.get(name), 1, `${name} not re-registered when the fingerprint matches`)
  assert.equal(state.registrations.get('mcp__ace_music__show_songs'), 1, 'native show_songs is registered once')

  const cache = JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
  assert.equal(cache.version, 1)
  assert.equal(cache.tools.length, BASE_TOOLS.length)
  for (const tool of cache.tools) {
    assert.deepEqual(Object.keys(tool).sort(), ['description', 'inputSchema', 'name'])
    assert.equal(typeof tool.name, 'string')
    assert.equal(typeof tool.description, 'string')
  }
  const raw = readFileSync(CACHE_FILE, 'utf8')
  assert.doesNotMatch(raw, /test-access|test-refresh|authorization|bearer/i, 'cache contains no credentials')
  assert.ok(Buffer.byteLength(raw) <= 256 * 1024, 'cache stays under the documented size cap')
  await dispose(state)
}

// ---------------------------------------------------------------------------
// 2. With no committed grant, cached upstream tools are not exposed.
// ---------------------------------------------------------------------------
resetUpstream()
removeCache()
writeCache()
upstream.grantPresent = false
{
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  await waitFor(() => state.tools.has('ace_music_status'), 1000, 'static tools')
  await delay(80)
  for (const name of GENERIC_TOOLS) assert.equal(state.tools.has(name), false, `${name} unavailable without a grant`)
  assert.equal(upstream.initializeCalls, 0, 'no upstream connection without a grant')
  await dispose(state)
}

// ---------------------------------------------------------------------------
// 3. Stale, malformed, and oversized caches are ignored (cold-start path).
// ---------------------------------------------------------------------------
resetUpstream()
const badCaches = [
  { label: 'stale', setup: () => writeCache(BASE_TOOLS, Date.now() - 8 * 24 * 60 * 60 * 1000) },
  { label: 'malformed', setup: () => {
    mkdirSync(path.dirname(CACHE_FILE), { recursive: true })
    writeFileSync(CACHE_FILE, '{not json', 'utf8')
  } },
  { label: 'oversized', setup: () => writeCache(
    BASE_TOOLS.map(tool => ({ ...tool, description: 'x'.repeat(300 * 1024) })),
  ) },
]
for (const bad of badCaches) {
  resetUpstream()
  removeCache()
  bad.setup()
  upstream.gate = createGate()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  await delay(80)
  for (const name of GENERIC_TOOLS) {
    assert.equal(state.tools.has(name), false, `${bad.label} cache must not register ${name} before validation`)
  }
  upstream.gate.release()
  await waitFor(() => GENERIC_TOOLS.every(name => state.tools.has(name)), 2000, `${bad.label} cold-start tools`)
  for (const name of GENERIC_TOOLS) assert.equal(state.registrations.get(name), 1, `${bad.label} registers ${name} once from live data`)
  await dispose(state)
}

// ---------------------------------------------------------------------------
// 4. Authentication failure during validation removes cached generic tools.
// ---------------------------------------------------------------------------
resetUpstream()
removeCache()
writeCache()
upstream.mode = 'auth'
upstream.gate = createGate()
{
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  await waitFor(() => GENERIC_TOOLS.every(name => state.tools.has(name)), 1000, 'cached tools before auth failure')
  upstream.gate.release()
  await waitFor(async () => {
    try {
      const text = await statusText(state)
      return text.includes('连接状态：needs-auth')
    } catch { return false }
  }, 2000, 'auth failure status')
  await waitFor(() => GENERIC_TOOLS.every(name => !state.tools.has(name)), 1000, 'cached tools removed')
  const text = await statusText(state)
  assert.doesNotMatch(text, /连接状态：connected|本地缓存已加载/)
  for (const name of STATIC_TOOLS) assert.ok(state.tools.has(name), `${name} remains available`)
  await dispose(state)
}

// ---------------------------------------------------------------------------
// 5. A transient validation failure keeps cached tools callable, marked as
//    cached/failed rather than freshly validated.
// ---------------------------------------------------------------------------
resetUpstream()
removeCache()
writeCache()
upstream.mode = 'network'
{
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  await waitFor(() => GENERIC_TOOLS.every(name => state.tools.has(name)), 1000, 'cached tools after network error')
  await waitFor(async () => {
    const text = await statusText(state)
    return text.includes('连接状态：error') && text.includes('后台核验失败')
  }, 2000, 'transient failure status')
  const text = await statusText(state)
  assert.match(text, /本地缓存（后台核验失败/)
  for (const name of GENERIC_TOOLS) assert.ok(state.tools.has(name), `${name} remains available from cache`)
  for (const name of GENERIC_TOOLS) assert.equal(state.registrations.get(name), 1)
  await dispose(state)
}

// ---------------------------------------------------------------------------
// 6. A changed live catalog replaces the cached registration and refreshes the
//    cache file.
// ---------------------------------------------------------------------------
resetUpstream()
removeCache()
writeCache()
const changedTools = [
  ...BASE_TOOLS.map(tool => tool.name === 'get_skill'
    ? { ...tool, description: 'Updated skill description' }
    : tool),
  { name: 'get_account', description: 'Read account', inputSchema: { type: 'object', properties: {} } },
]
upstream.tools = () => changedTools
{
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  await waitFor(() => state.tools.has('mcp__ace_music__get_account'), 2000, 'live catalog update')
  await waitFor(async () => {
    const text = await statusText(state)
    return text.includes('工具清单：已与 ACE Music 实时核验')
  }, 2000, 'validated status after catalog change')
  assert.match(state.tools.get('mcp__ace_music__get_skill').description, /Updated skill description/)
  assert.equal(state.registrations.get('mcp__ace_music__create_song'), 1, 'unchanged create_song keeps its registration')
  assert.equal(state.registrations.get('mcp__ace_music__get_song'), 1, 'unchanged get_song keeps its registration')
  assert.equal(state.registrations.get('mcp__ace_music__get_skill'), 2, 'changed get_skill is replaced')
  assert.equal(state.registrations.get('mcp__ace_music__get_account'), 1)
  const cache = JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
  assert.ok(cache.tools.some(tool => tool.name === 'get_account'), 'new live tool persisted')
  assert.match(cache.tools.find(tool => tool.name === 'get_skill').description, /Updated/)
  await dispose(state)
}

// ---------------------------------------------------------------------------
// 7. get_skill hits are served from a short-lived memory cache; concurrent
//    identical calls share one upstream request, and different args miss.
// ---------------------------------------------------------------------------
resetUpstream()
removeCache()
writeCache()
{
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  await waitFor(() => GENERIC_TOOLS.every(name => state.tools.has(name)), 2000, 'cached tools for skill test')
  await waitFor(async () => (await statusText(state)).includes('连接状态：connected'), 2000, 'connected for skill test')
  const getSkill = state.tools.get('mcp__ace_music__get_skill')
  assert.ok(getSkill)
  upstream.getSkillCalls = 0
  const [a, b] = await Promise.all([
    getSkill.execute({ name: 'lyrics' }, {}),
    getSkill.execute({ name: 'lyrics' }, {}),
  ])
  assert.equal(upstream.getSkillCalls, 1, 'concurrent identical get_skill calls share one request')
  assert.equal(a.text, b.text)
  const third = await getSkill.execute({ name: 'lyrics' }, {})
  assert.equal(upstream.getSkillCalls, 1, 'repeat get_skill is a cache hit')
  assert.equal(third.text, a.text)
  await getSkill.execute({ name: 'score-format' }, {})
  assert.equal(upstream.getSkillCalls, 2, 'a different skill still reaches upstream')

  // One caller aborting must not cancel the other caller's shared request.
  const controller = new AbortController()
  const other = getSkill.execute({ name: 'cover' }, {})
  const aborted = getSkill.execute({ name: 'cover' }, { signal: controller.signal })
  await delay(5)
  controller.abort()
  await assert.rejects(aborted, error => error?.name === 'AbortError' || /取消|abort/i.test(String(error?.message)))
  const otherResult = await other
  assert.match(otherResult.text, /# cover/)
  assert.equal(upstream.getSkillCalls, 3, 'shared cover request ran once despite one caller aborting')

  // An authorization failure clears previously cached skill documents.
  upstream.skillAuthFailure = true
  const beforeAuthFailure = upstream.getSkillCalls
  await assert.rejects(
    () => getSkill.execute({ name: 'mashup' }, {}),
    /授权已失效/,
  )
  assert.equal(upstream.getSkillCalls, beforeAuthFailure + 1)
  upstream.skillAuthFailure = false
  const beforeLyricsAfterAuth = upstream.getSkillCalls
  await getSkill.execute({ name: 'lyrics' }, {})
  assert.equal(upstream.getSkillCalls, beforeLyricsAfterAuth + 1, 'authorization failure clears cached skills')
  await dispose(state)
}

// ---------------------------------------------------------------------------
// 8. Empty or malformed tools/list never wipes a usable cached catalog and
//    never reports a successful validation.
// ---------------------------------------------------------------------------
const badLiveLists = [
  { label: 'empty', setup: () => { upstream.tools = () => [] } },
  { label: 'malformed', setup: () => { upstream.pages = [{ tools: 'not-an-array' }] } },
]
for (const bad of badLiveLists) {
  resetUpstream()
  removeCache()
  writeCache()
  bad.setup()
  upstream.gate = createGate()
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  await waitFor(() => GENERIC_TOOLS.every(name => state.tools.has(name)), 1000, `${bad.label}: cached tools first`)
  upstream.gate.release()
  await waitFor(async () => {
    const text = await statusText(state)
    return text.includes('连接状态：error') && text.includes('本地缓存（后台核验失败')
  }, 2000, `${bad.label}: validation failure status`)
  for (const name of GENERIC_TOOLS) assert.ok(state.tools.has(name), `${bad.label}: cached ${name} survives`)
  assert.equal(state.registrations.get('mcp__ace_music__get_song'), 1, `${bad.label}: cached tools are not replaced`)
  await dispose(state)
}

// ---------------------------------------------------------------------------
// 9. One failed registration is retried by the next validation; it does not
//    poison the whole catalog fingerprint.
// ---------------------------------------------------------------------------
resetUpstream()
removeCache()
writeCache()
upstream.gate = createGate()
upstream.failureNames = new Set(['mcp__ace_music__get_song'])
{
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  await waitFor(() => state.tools.has('mcp__ace_music__create_song') && state.tools.has('mcp__ace_music__get_skill'), 1000, 'partial cached registration')
  assert.equal(state.tools.has('mcp__ace_music__get_song'), false, 'failed cached registration is not advertised')
  upstream.gate.release()
  await waitFor(() => state.tools.has('mcp__ace_music__get_song'), 2000, 'retry of failed registration')
  await waitFor(async () => (await statusText(state)).includes('连接状态：connected'), 2000, 'connected after retry')
  assert.equal(state.registrations.get('mcp__ace_music__get_song'), 1, 'successful retry is the only successful registration')
  assert.equal(upstream.failureNames.size, 0, 'the simulated failure was consumed by the cache attempt')
  const text = await statusText(state)
  assert.match(text, /工具清单：已与 ACE Music 实时核验/)
  assert.doesNotMatch(text, /注册成功/)
  await dispose(state)
}

// ---------------------------------------------------------------------------
// 10. tools/list pagination is followed before a catalog is validated.
// ---------------------------------------------------------------------------
resetUpstream()
removeCache()
writeCache()
upstream.pages = [
  { tools: [BASE_TOOLS[0]], nextCursor: 'page-2' },
  { tools: [BASE_TOOLS[1], BASE_TOOLS[2], BASE_TOOLS[3]] },
]
{
  const { ctx, state } = makeCtx()
  plugin.apply(ctx)
  await waitFor(async () => (await statusText(state)).includes('连接状态：connected'), 2000, 'connected after pagination')
  assert.equal(upstream.listCalls, 2, 'the nextCursor page was requested')
  for (const name of GENERIC_TOOLS) assert.ok(state.tools.has(name), `${name} registered from paginated catalog`)
  for (const name of GENERIC_TOOLS) assert.equal(state.registrations.get(name), 1, 'unchanged cached tools were not replaced')
  await dispose(state)
}

rmSync(isolatedTemp, { recursive: true, force: true })
console.log('ACE Music cache tests passed (10 groups: startup catalog, auth bounds, skill cache, bad live lists, retry, pagination).')
