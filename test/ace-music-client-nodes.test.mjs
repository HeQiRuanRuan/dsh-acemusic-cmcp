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
function applyEvent(state, event) {
  const match = definition.match(event)
  assert.ok(match, `${event.type} at ${event.seq} matches`)
  const context = { event, ...match }
  // Mirrors the engine: role "start" initializes only when no earlier Match
  // started the Context; every later Match, including role "start", updates.
  return state === undefined ? definition.start({}, context) : definition.update({ state }, context)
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

// While the Turn is still working, the card stays at its first song result.
// Progress messages with tool calls (and a new step) do not move it.
const progressStep = { type: 'step/start', seq: 12, data: { turn: 1, step: 2 } }
const progressMessage = {
  type: 'assistant/message', seq: 14,
  data: { turn: 1, step: 2, message: { content: [{ type: 'reasoning', text: '先检查一下。' }, { type: 'tool-call', id: 'call_1', name: 'get_song', arguments: '{}' }] } },
}
assert.deepEqual(definition.match(progressStep), { id: '1', role: 'start' })
assert.deepEqual(definition.match(progressMessage), { id: '1', role: 'start' })
state = applyEvent(state, progressStep)
state = applyEvent(state, progressMessage)
view = definition.buildViewNode({ key: 'ace-music-player:1', id: '1', start: { event: createEvent, location: startLocation }, state })
assert.equal(view.anchorSeq, 10, 'progress without a final answer leaves the card at the song result')

// Once the visible, tool-free final answer settles, the card moves just above
// that answer's Step, after the process rows.
const finalStep = { type: 'step/start', seq: 30, data: { turn: 1, step: 3 } }
const finalMessage = {
  type: 'assistant/message', seq: 40,
  data: { turn: 1, step: 3, message: { content: [{ type: 'reasoning', text: '整理一下。' }, { type: 'text', text: '已经完成。' }] } },
}
assert.deepEqual(definition.match(finalStep), { id: '1', role: 'start' })
assert.deepEqual(definition.match(finalMessage), { id: '1', role: 'start' })
state = applyEvent(state, finalStep)
state = applyEvent(state, finalMessage)
view = definition.buildViewNode({ key: 'ace-music-player:1', id: '1', start: { event: createEvent, location: startLocation }, state })
assert.equal(view.anchorSeq, 29.95, 'player sits just above the final answer step')

// History replay starts a Turn from its first step, long before the first
// song result exists. Every match is role "start", so the earliest loaded
// event initializes the Context and later song results arrive as updates
// instead of throwing "update before start Match" and blanking the Chat view.
const replayStart = { type: 'step/start', seq: 200, data: { turn: 4, step: 1 } }
const replayCall = {
  type: 'assistant/message', seq: 202,
  data: { turn: 4, step: 1, message: { content: [{ type: 'reasoning', text: '开始。' }, { type: 'tool-call', id: 'call_2', name: 'create_song', arguments: '{}' }] } },
}
const replayResult = result(4, 210, 'create_song', [renderSong])
assert.deepEqual(definition.match(replayStart), { id: '4', role: 'start' })
assert.deepEqual(definition.match(replayCall), { id: '4', role: 'start' })
let replayState = applyEvent(undefined, replayStart)
const replayLocation = { kind: 'step', turn: 4 }
let replayView = definition.buildViewNode({ key: 'ace-music-player:4', id: '4', start: { event: replayStart, location: replayLocation }, state: replayState })
assert.equal(replayView, null, 'a Turn before its first song result has no player')
replayState = applyEvent(replayState, replayCall)
replayState = applyEvent(replayState, replayResult)
replayView = definition.buildViewNode({ key: 'ace-music-player:4', id: '4', start: { event: replayStart, location: replayLocation }, state: replayState })
assert.equal(replayView.anchorSeq, 210, 'the player appears at its first song result while the Turn works')
const replayFinalStep = { type: 'step/start', seq: 220, data: { turn: 4, step: 2 } }
const replayFinal = { type: 'assistant/message', seq: 230, data: { turn: 4, step: 2, message: { content: [{ type: 'text', text: '歌做好了。' }] } } }
replayState = applyEvent(replayState, replayFinalStep)
replayState = applyEvent(replayState, replayFinal)
replayView = definition.buildViewNode({ key: 'ace-music-player:4', id: '4', start: { event: replayStart, location: replayLocation }, state: replayState })
assert.equal(replayView.anchorSeq, 219.95, 'after replay the player sits above the final answer')

// A completed get_song snapshot replaces the live preview and clears live.
const readyEvent = result(1, 15, 'get_song', [{ ...secondSong, id: 'so_song_a', audioUrl: 'https://acemusic.ai/mcp/play/a/final' }, { ...secondSong }])
state = applyEvent(state, readyEvent)
assert.ok(state.songs.every(song => song.status === 'ready' && !song.live && song.audioUrl.includes('/final')))
assert.ok(state.songs.every(song => song.durationSec > 0))

// A late/stale rendering response cannot roll a ready player back to live.
const staleEvent = result(1, 16, 'show_songs', [{ ...renderSong, audioUrl: 'https://acemusic.ai/mcp/play/a/old-live' }])
const beforeStale = state
state = applyEvent(state, staleEvent)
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
let gapState = applyEvent(undefined, gapEvent)
const readyWithoutMedia = result(3, 61, 'get_song', [{ ...readySong, audioUrl: null, live: false }])
gapState = applyEvent(gapState, readyWithoutMedia)
assert.equal(gapState.songs[0].status, 'ready')
assert.equal(gapState.songs[0].live, true, 'old preview stays marked live while ready lacks final media')
assert.equal(gapState.songs[0].audioUrl, renderSong.audioUrl)
const finalWithMedia = result(3, 62, 'get_song', [readySong])
gapState = applyEvent(gapState, finalWithMedia)
assert.equal(gapState.songs[0].live, false)
assert.equal(gapState.songs[0].audioUrl, readySong.audioUrl)

console.log('ACE Music client node tests passed (immediate + per-Turn + stale/partial-ready protection).')
