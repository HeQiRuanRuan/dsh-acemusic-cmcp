# dsh-acemusic-cmcp

**ACE Music for DeepSeek Harness. Everything the Codex version of ACE Music can do — inside a DSH conversation.**

This connector signs in to ACE Music's official remote MCP server over OAuth (Streamable HTTP), brings the full ACE Music tool set into DSH, and renders song results as **inline playback cards** in the conversation: listen to the live stream as soon as generation starts, then let the card switch itself to the finished recording.

![ACE Music inline player card in a DSH conversation: the official ACE Music mark and brand name at top left and an "Open ACE Music" button at top right, with two completed versions, cover art, duration, and native audio controls](assets/player-card.png)

*A real DSH conversation. One `create_song` call returned two versions; both appear in the same "ACE MUSIC" card and play right in the chat. The card carries the official ACE Music mark and brand name at top left (it follows DSH's light/dark theme) and a single "打开 ACE Music ↗" button at top right that opens the personal studio at `https://acemusic.ai/create/`; once the turn's final answer settles, the card sits above that answer.*

*While songs are still generating, the card shows generation progress with an "立即刷新" button. When the final recordings are ready, it switches itself to the completed versions shown above — no extra tool call needed — and moves above the turn's final answer once that answer settles.*

Once the turn is complete, the card sits directly above the final answer — after the process-stage replies and before the reply body:

![A real DSH conversation screenshot: the player card sits above the final answer, with process-stage replies above the card and the final answer body right below it](assets/player-card-placement.png)

## Same capabilities as the Codex version

The Codex / ChatGPT version of ACE Music uses the same official remote MCP endpoint, `https://acemusic.ai/mcp`, with OAuth sign-in (see [ACE Music's official connection guide](https://acemusic.ai/help/articles/connect-ace-music-to-your-ai-assistant/)). This connector uses **the same service, the same OAuth flow, and the same tool capabilities**, and brings that whole experience into DeepSeek Harness:

- **Same official endpoint** — `https://acemusic.ai/mcp`, Streamable HTTP; no manual API key.
- **Same creation capabilities** — idea-to-song, custom lyrics/style/title, score continuation (ACE Music v1.1 Preview), audio upload, plus the skill guides and score lookups needed for covers and mashups; all provided by the ACE Music server.
- **Same account capabilities** — plan, credit refill time, upload minutes, available models, library listing, download links, and the upgrade entry point.
- **Inline player cards in the conversation** — song results are not bare links. DSH shows a card with cover art, duration, status chips, and native audio controls, right in the dialog.

> Tools reported by the currently connected server (`acemusic 1.0.0`): `create_song`, `continue_score`, `upload_audio`, `get_skill`, `get_song`, `show_songs`, `download_song`, `list_songs`, `show_upgrade`, `get_account`, plus the connector's own `ace_music_status` and `ace_music_login`. Server tools can change; trust the list returned by `ace_music_status`.

## Why not just use DSH's built-in MCP connector?

The short answer: **DSH 0.4's generic MCP connector can authorize with ACE Music and call its tools, but it cannot carry ACE Music's in-conversation experience: it never receives the playback data and cannot draw the player.**

DSH 0.4.0-rc.1's built-in MCP connector (`@deepseek-ai/dsh-mcp-manager` / `@deepseek-ai/dsh-mcp-client`) already supports Streamable HTTP and OAuth, and bridges remote servers as `mcp__<name>__*` tools. ACE Music's connection is more than tool calls: every MCP result carries its short-lived playback links in **`_meta.acemusic/player.links`**, and the host is expected to turn that into an inline player. The generic bridge does not carry that layer today:

- **`_meta` is dropped by the generic bridge.** DSH 0.4.0-rc.1's `dsh-mcp-client` keeps only `content` and `structuredContent` as the canonical tool result (its output schema is `additionalProperties: false`). The `audio` / `live` / `cover` URLs in `_meta.acemusic/player` never reach the tool result, let alone the `meta` of a `tool/result` event. `structuredContent.songs` has only title, status, duration, and the song page — not a URL DSH can play.
- **There is no inline player.** Generic MCP tools project their result as plain text. This connector also registers the keyed `conversation.chat.node` renderer `ace-music-player`, which folds `tool/result.data.meta.aceMusic.songs` into a player card per turn — the ACE Music player card in the screenshot.
- **There is no live-stream → finished-recording refresh chain.** This connector calls `get_song` once right after `create_song` to obtain the live stream, and the card polls the authenticated same-origin route `/api/ace-music/songs`, switching itself from the live preview to the final recording. A generic MCP connector supplies neither that route nor the card that appears as soon as generation starts.
- **There is no DSH-native `show_songs`.** Upstream ACE's `show_songs` is a hosted-player helper for hosts such as ChatGPT; through a generic MCP bridge it is just another text tool call. This connector replaces it with its own DSH-native `mcp__ace_music__show_songs`, which takes song ids and can bring up a player in any turn.

In other words, the built-in MCP connector gives you "authorization + tool calls", while ACE Music's playback data lives in result metadata that bridge does not retain. This connector reuses DSH's OAuth authorization helper but uses its own Streamable HTTP client to keep `_meta` intact, then combines DSH's Chat nodes with an authenticated same-origin route to complete the experience: the player appears as soon as generation starts, refreshes itself, and can be recalled in later turns.

## The inline playback card

- **Appears immediately** — after `create_song`, `get_song`, or `show_songs` returns songs, the player becomes a Chat node of the current turn without waiting for the turn to finish.
- **Above the final answer** — while the turn is still working, the card stays at its first song result. Once the turn's final answer settles, the card moves just above that answer (after the process rows, before the reply), so returning to the player never means hunting through the middle of a long answer. The Chat node's `anchorSeq` targets the synthetic position before the final reply's Step: the last Step's settled Assistant message with visible text and no tool calls.
- **Both versions together** — one `create_song` returns two versions; they are shown together in one "ACE MUSIC" card (the screenshot shows 《无聊得刚刚好》 versions A and B).
- **One consistent entry point** — the official ACE Music mark and brand name sit at top left; the "打开 ACE Music ↗" button at top right always opens the personal studio `https://acemusic.ai/create/`. The per-version "open in ACE Music" links are gone; each version keeps only its playback controls and status.
- **Live preview → final recording** — while generating, the card plays ACE's live preview stream. It refreshes automatically through the Host's authenticated same-origin route `/api/ace-music/songs`, then switches to the finished audio and clears the stale live state.
- **One card per turn** — every turn that uses a player tool gets its own card. Reloads and replays rebuild the same nodes from session events (song results, step starts, and assistant messages), so earlier cards keep both their content and their position.
- **Native controls** — cover, title, model, duration, status chips, plus play/pause, seek bar, volume, and the download menu from the browser's `<audio>` element.

## Measured performance (numbers, not promises)

Full method, raw samples, limitations, and reproduction commands are in [PERFORMANCE.md](PERFORMANCE.md). The short version:

- **Warm-start tool readiness: ~303×, above the 100× target.** On the real network, 20 interleaved A/B pairs: the old connector took a median of **921.3 ms** (P95 1329 ms) from load until all 10 upstream tools were usable; the new one takes **3.0 ms** (P95 5.4 ms). Even the slowest new run (5.95 ms) beats the fastest old run (836 ms) by **141×**. All 10 tool names, descriptions, and input schemas are identical.
  - How: the public `tools/list` manifest is cached at `$DSH_HOME/cache/dsh-acemusic-cmcp/tools-manifest.json`; a hit registers tools without waiting for the network, then the connector still performs the full live connection and validation in the background. **Only "tools usable first" is 100× faster; background validation to `connected` still takes ~0.93 s, and the status honestly says "local cache / validating". A first install with no cache still pays the full network handshake (~3.0 s prewarm in this run).**
- **Repeated `get_skill` reads: ~9,000–12,000× on cache hits.** Measured: first call 324–385 ms, later calls **0.02–0.04 ms**, zero upstream requests, identical output. In-memory only, 10-minute TTL; the first read is still upstream.
- **Player completion-state display: ~2.4–2.9× (model calibrated with measured RTT).** First check moves from 2.5 s to 0.4 s, the idle gap after a response from 5 s to 1.5 s, and the 2 s stale Host cache is bypassed; single-card mean falls from **2.59–2.92 s to 0.90–1.23 s**. **Not 100×**: ACE exposes no completion push (the optional SSE channel returned 405; `listChanged=false`), and one `get_song` round trip has a median of **0.31–0.43 s** — that is the floor. One card is the target case; two cards with different songs get ~1.7×; three simultaneous pending songs share the 36/min budget and may be slower than before, so do not run 3+ pending songs at once (details in the report).
- **More refresh traffic, but rate-limited.** Single-card refresh goes from ~**11 to 33 calls/min**. Within one DSH process, the Host enforces a shared **36 per 60 s** refresh budget and spaces refresh starts at least **~1.67 s** apart, so multiple cards cannot burn the window in one burst and then all stall. All tool calls count in the 60 s window. Over budget, a snapshot up to 15 s old is returned with `rateLimited`; otherwise the route returns 429 + `retryAfterMs` and the client backs off. About 24 calls/min remain for real work under ACE's 60 calls/min limit. User-initiated tool calls are not blocked by this limiter.
- **What does not get faster**: ACE song generation (1–3 minutes), ordinary tool calls (~0.3–1 s), the first no-cache handshake, and background connection validation. Local CPU work is <1% of an upstream call, so "100× end to end" is not achievable and is not claimed here.

## Install (detailed)

Prerequisites: DeepSeek Harness `0.4.0-rc.1` or another `0.4.x` release (`engines.dsh: ^0.4.0-rc.1`), an ACE Music account, and network access to `github.com` and `acemusic.ai`.

Install spec:

```text
git+https://github.com/HeQiRuanRuan/dsh-acemusic-cmcp.git
```

### A. From GitHub (recommended)

1. Open DSH Desktop and click **Plugins** in the left sidebar.
2. Click **Add plugin** in the page header (the main button opens the install dialog; the arrow next to it also has **Install third-party plugin**).
3. Paste `git+https://github.com/HeQiRuanRuan/dsh-acemusic-cmcp.git` into the input and press Enter / confirm. Keep the default install source if asked.
4. Wait for the install to finish (fetching the repo plus pnpm, usually a few seconds). If **Enable now** appears, click it; otherwise find **dsh-acemusic-cmcp** in the plugin list and turn on its switch.
5. On first enable, if there is no ACE Music grant yet, the connector opens ACE Music's OAuth page in your default browser. Sign in and approve the `songs:read songs:create` scope. If no browser page opens, ask DSH to call `ace_music_login` (for example: "Use ace_music_login to sign in to ACE Music").
6. Have DSH call `ace_music_status`: `ACE Music connection status: connected`, server `acemusic 1.0.0`, and 10 `mcp__ace_music__*` tools mean the install is complete.

### B. From a local directory (development or fallback)

```sh
git clone https://github.com/HeQiRuanRuan/dsh-acemusic-cmcp.git
```

In the **Add plugin** dialog, paste the absolute path of the cloned directory (for example `D:\plugins\dsh-acemusic-cmcp`), confirm the install and enable `dsh-acemusic-cmcp`. A local directory becomes a `link:` dependency in the profile; reload/restart after source edits. You can also unzip a repository download and use that directory, or point the dialog at the ZIP file.

### Using it

Then just ask DSH:

> Write an upbeat pop song about a summer night road trip with ACE Music.

The model calls ACE Music tools; returned songs appear as player cards in the conversation. To bring back earlier songs, call `mcp__ace_music__show_songs` with their ids.

### Install troubleshooting

- **Incompatible / skipped**: this release requires DSH `^0.4.0-rc.1`. Upgrade DSH to `0.4.0-rc.1` or another `0.4.x`; `0.3.x` cannot load this version.
- **GitHub unreachable / timeout**: check your network or proxy and retry; or download/clone the repository another way and use the local-directory method. The dialog may offer a mirror option, but a local directory is the most reliable fallback.
- **Installed but no player in the conversation**: check that the bundle switch is on, then refresh or reopen the page. Ask DSH to call `mcp__ace_music__show_songs` with existing song ids to bring a player back.
- **Asked to sign in**: call `ace_music_login` to redo OAuth, then confirm `connected` with `ace_music_status`.
- **Restart needed?** Usually not: DSH applies installs/enables live. If the UI does not refresh, reopen DSH or reload the page.

## Authorization and security

- OAuth tokens live in DSH's credential store under `mcp-client/ace-music-dsh`; the plugin never writes them to its own files or logs and never exposes them to the browser half.
- Host routes such as `/api/ace-music/songs` declare `auth: "required"` and are protected by DSH's same-origin session authentication. The browser receives song metadata, not the ACE access token.
- Performance caches hold public data only: the tool-manifest file stores just `name / description / inputSchema` (7-day expiry, 256 KB / 64-tool cap); `get_skill` documents live in memory only (10 minutes, at most 16 entries) and are cleared on sign-in/authorization changes. Cached tools are not loaded without a grant; an authorization failure during validation removes them, while a transient network failure keeps them clearly marked as "background validation failed".
- This is a community project, not an official ACE Music or OpenAI release. ACE Music is a third-party service: generation, continuation, uploads, and downloads consume credits/upload minutes according to [ACE Music's plans and credit rules](https://acemusic.ai/zh/help/articles/credits-usage/). This repository includes no credits and does not bypass billing.
- Never commit real tokens, cookies, or account credentials. `apiKey` values in the tests are placeholders for mocks.

## Compatibility and verification

- Runtime: DeepSeek Harness `0.4.0-rc.1` (verified on Windows Desktop).
- Both halves were restored and enabled on 0.4; `ace_music_status` reports `connected` with 10 ACE tools registered, and the `ace-music-player` renderer is active in `conversation.chat.node`.
- Offline tests (no real network or credentials):

  ```sh
  node test/ace-music-regression.test.mjs
  node test/ace-music-client-nodes.test.mjs
  node test/ace-music-cache.test.mjs
  node test/ace-music-ratelimit.test.mjs
  ```

  or `npm test`. The four suites cover: live links, post-completion refresh, `fresh` bypassing the cache, concurrent dedupe, invalid-id rejection, and authorization failure; immediate display, per-turn players, placement above the final answer, history replay ordering, no rollback of newer snapshots, and the `ready`-without-final-audio boundary; warm-start cache, missing grant/authorization failure/transient failure/empty manifest/pagination, per-tool diffing and retry, `get_skill` concurrent cancellation and clearing; the 36/min refresh budget, cached fallback, and 429.
- Performance benchmarks (which read the real upstream and need a valid ACE Music grant), reproduction commands, and limits are in [PERFORMANCE.md](PERFORMANCE.md). Baseline results are in `bench-results/baseline-summary.json`; optimized results are in `bench-results/optimized-summary.json`.

## Layout

| File | Purpose |
|---|---|
| `index.js` | Host half: OAuth/MCP connection, tool registration, song refresh route |
| `client.js` | Browser half: Chat node definition and player card components |
| `cordis.patch.yml` | DSH bundle patch mounting the `ace-music-connector` row |
| `assets/player-card.png` | The real conversation player screenshot shown above |
| `assets/player-card-placement.png` | Real conversation screenshot showing the card above the final answer |
| `test/` | Offline regression tests |
| `bench/`, `bench-results/` | Benchmark scripts, raw samples, and before/after results |
| `PERFORMANCE.md` | Performance method, data, limits, and reproduction |
| `README.md` | Chinese README |

## License

[MIT](LICENSE) © 2026 HeQiRuanRuan

ACE Music and its assets belong to their respective owners; this repository only provides a client plugin that connects to ACE Music's service.
