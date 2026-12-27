/**
 * Client-side projection tests for the ACE Music player nodes.
 *
 * Run with: node test/ace-music-client-nodes.test.mjs
 * The real browser half is imported with a tiny module-loader shim. Tests fold
 * the same Conversation events DSH emits and check that players are available
 * immediately and one independent player is projected for every later Turn.
 */
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let loaded
globalThis.window = { __ModuleLoader__: { load(definition) { loaded = definition } } }
await import(`${pathToFileURL(path.join(root, 'client.js')).href}?test=${Date.now()}`)
assert.ok(loaded, 'client module registered with the browser loader')
const stubReact = { createElement: () => null }
const client = loaded.factory(name => { if (name === 'react') return stubReact; throw new Error(`unexpected require ${name}`) })
assert.deepEqual(client.inject, ['slots', 'uiConversation'])

const definitions = []
const renderers = []
client.apply({
  uiConversation: { events: { register(definition) { definitions.push(definition); return () => {} } } },
  slots: {
    inject(name, callback) { assert.equal(name, 'conversation.chat.node'); return callback() },
    register(options, component) { renderers.push({ options, component }); return () => {} },
  },
})
assert.equal(definitions.length, 1)
assert.equal(renderers.length, 1)
const definition = definitions[0]
assert.equal(definition.kind, 'ace-music-player')
assert.equal(definition.target, 'chat')
assert.equal(renderers[0].options.name, 'conversation.chat.node')
assert.equal(renderers[0].options.key, 'ace-music-player')
assert.equal(typeof renderers[0].component, 'function')

function result(turn, seq, tool, songs) {
  return { type: 'tool/result', seq, data: { turn, meta: { aceMusic: { tool, songs } } } }
}
const renderSong = { id: 'so_song_a', title: '渲染中的歌', status: 'rendering', live: true, audioUrl: 'https://acemusic.ai/mcp/play/a/live', modelName: 'ACE Music v1', durationSec: null, coverUrl: null, songPage: 'https://acemusic.ai/song/a' }
const readySong = { id: 'so_song_a', title: '渲染中的歌', status: 'ready', live: false, audioUrl: 'https://acemusic.ai/mcp/play/a/final', modelName: 'ACE Music v1', durationSec: 180, coverUrl: null, songPage: 'https://acemusic.ai/song/a' }
const secondSong = { id: 'so_song_b', title: '另一首歌', status: 'ready', live: false, audioUrl: 'https://acemusic.ai/mcp/play/b/final', modelName: 'ACE Music v1', durationSec: 181, coverUrl: null, songPage: 'https://acemusic.ai/song/b' }

// Polling/render bookkeeping never emits player nodes.
assert.equal(definition.match({ type: 'turn/start', seq: 1, data: { turn: 1 } }), null)
assert.equal(definition.match({ type: 'turn/end', seq: 9, data: { turn: 1 } }), null)
assert.equal(definition.match({ type: 'tool/result', seq: 2, data: { turn: 1, meta: {} } }), null)
assert.equal(definition.match({ type: 'tool/result', seq: 2, data: { turn: 1, meta: { aceMusic: { tool: 'get_skill', songs: [] } } } }), null)

// create_song's result starts a visible Chat node immediately — no turn/end needed.
const createEvent = result(1, 10, 'create_song', [{ ...renderSong, id: 'so_song_b', title: '另一首歌', live: true, audioUrl: 'https://acemusic.ai/mcp/play/b/live', status: 'rendering' }, renderSong])
const createMatch = definition.match(createEvent)
assert.deepEqual(createMatch, { id: '1', role: 'start' })
let state = definition.start({}, { event: createEvent, ...createMatch })
assert.equal(state.turn, 1)
assert.equal(state.songs.length, 2)
assert.ok(state.songs.every(song => song.status === 'rendering' && song.live && song.audioUrl))
const startLocation = { kind: 'turn', turn: 1 }
let view = definition.buildViewNode({ key: 'ace-music-player:1', id: '1', start: { event: createEvent, location: startLocation }, state })
assert.equal(view.kind, 'ace-music-player')
assert.equal(view.target, 'chat')
assert.equal(view.anchorSeq, 10)
assert.equal(view.groupTree, 'turn', 'player stays outside the collapsible process group')
assert.equal(view.visibility, 'visible')
assert.equal(view.data.songs.length, 2)

// A completed get_song snapshot replaces the live preview and clears live.
const readyEvent = result(1, 15, 'get_song', [{ ...secondSong, id: 'so_song_a', audioUrl: 'https://acemusic.ai/mcp/play/a/final' }, { ...secondSong }])
state = definition.update({ state }, { event: readyEvent, ...definition.match(readyEvent) })
assert.ok(state.songs.every(song => song.status === 'ready' && !song.live && song.audioUrl.includes('/final')))
assert.ok(state.songs.every(song => song.durationSec > 0))

// A late/stale rendering response cannot roll a ready player back to live.
const staleEvent = result(1, 16, 'show_songs', [{ ...renderSong, audioUrl: 'https://acemusic.ai/mcp/play/a/old-live' }])
const beforeStale = state
state = definition.update({ state }, { event: staleEvent, ...definition.match(staleEvent) })
assert.equal(state, beforeStale, 'stale rendering snapshot is ignored')
view = definition.buildViewNode({ key: 'ace-music-player:1', id: '1', start: { event: createEvent, location: startLocation }, state })
assert.ok(view.data.songs.every(song => song.status === 'ready'))

// A later Turn gets its own context and its own visible player even while open.
const laterEvent = result(2, 42, 'show_songs', [{ ...secondSong, status: 'ready' }])
const laterMatch = definition.match(laterEvent)
assert.deepEqual(laterMatch, { id: '2', role: 'start' })
const laterState = definition.start({}, { event: laterEvent, ...laterMatch })
const laterView = definition.buildViewNode({ key: 'ace-music-player:2', id: '2', start: { event: laterEvent, location: { kind: 'turn', turn: 2 } }, state: laterState })
assert.notEqual(laterView.key, view.key)
assert.equal(laterView.anchorSeq, 42)
assert.equal(laterView.data.turn, 2)
assert.equal(laterView.visibility, 'visible')
assert.equal(laterView.data.songs.length, 1)
assert.equal(laterView.data.songs[0].id, 'so_song_b')

// A transient `ready` reply without final media must not freeze an old live URL in place.
const gapEvent = result(3, 60, 'create_song', [renderSong])
let gapState = definition.start({}, { event: gapEvent, ...definition.match(gapEvent) })
const readyWithoutMedia = result(3, 61, 'get_song', [{ ...readySong, audioUrl: null, live: false }])
gapState = definition.update({ state: gapState }, { event: readyWithoutMedia, ...definition.match(readyWithoutMedia) })
assert.equal(gapState.songs[0].status, 'ready')
assert.equal(gapState.songs[0].live, true, 'old preview stays marked live while ready lacks final media')
assert.equal(gapState.songs[0].audioUrl, renderSong.audioUrl)
const finalWithMedia = result(3, 62, 'get_song', [readySong])
gapState = definition.update({ state: gapState }, { event: finalWithMedia, ...definition.match(finalWithMedia) })
assert.equal(gapState.songs[0].live, false)
assert.equal(gapState.songs[0].audioUrl, readySong.audioUrl)

console.log('ACE Music client node tests passed (immediate + per-Turn + stale/partial-ready protection).')
