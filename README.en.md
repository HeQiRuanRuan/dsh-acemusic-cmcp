# dsh-acemusic-cmcp

**ACE Music for DeepSeek Harness. Everything the Codex version of ACE Music can do — inside a DSH conversation.**

This connector signs in to ACE Music's official remote MCP server over OAuth (Streamable HTTP), brings the full ACE Music tool set into DSH, and renders song results as **inline playback cards** in the conversation: listen to the live stream as soon as generation starts, then let the card switch itself to the finished recording.

![ACE Music inline player card in a DSH conversation: two completed versions in one card, with cover art, duration, and native audio controls](assets/player-card.png)

*A real DSH conversation. One `create_song` call returned two versions; both appear in the same "ACE MUSIC" card and play right in the chat.*

While the songs are still generating:

![The ACE Music inline player card showing "preparing live player" while two versions begin generating, with auto-refresh on](assets/player-card-live.png)

*The card appears in the current turn as soon as generation starts. When the final recordings are ready, it switches to the completed versions shown above — no extra tool call needed.*

## Same capabilities as the Codex version

The Codex / ChatGPT version of ACE Music uses the same official remote MCP endpoint, `https://acemusic.ai/mcp`, with OAuth sign-in (see [ACE Music's official connection guide](https://acemusic.ai/help/articles/connect-ace-music-to-your-ai-assistant/)). This connector uses **the same service, the same OAuth flow, and the same tool capabilities**, and brings that whole experience into DeepSeek Harness:

- **Same official endpoint** — `https://acemusic.ai/mcp`, Streamable HTTP; no manual API key.
- **Same creation capabilities** — idea-to-song, custom lyrics/style/title, score continuation (ACE Music v1.1 Preview), audio upload, plus the skill guides and score lookups needed for covers and mashups; all provided by the ACE Music server.
- **Same account capabilities** — plan, credit refill time, upload minutes, available models, library listing, download links, and the upgrade entry point.
- **Inline player cards in the conversation** — song results are not bare links. DSH shows a card with cover art, duration, status chips, and native audio controls, right in the dialog.

> Tools reported by the currently connected server (`acemusic 1.0.0`): `create_song`, `continue_score`, `upload_audio`, `get_skill`, `get_song`, `show_songs`, `download_song`, `list_songs`, `show_upgrade`, `get_account`, plus the connector's own `ace_music_status` and `ace_music_login`. Server tools can change; trust the list returned by `ace_music_status`.

## The inline playback card

- **Appears immediately** — after `create_song`, `get_song`, or `show_songs` returns songs, the player becomes a Chat node of the current turn without waiting for the turn to finish.
- **Both versions together** — one `create_song` returns two versions; they are shown together in one "ACE MUSIC" card (the screenshot shows 《草莓汽水星期五》 versions A and B).
- **Live preview → final recording** — while generating, the card plays ACE's live preview stream. It refreshes automatically through the Host's authenticated same-origin route `/api/ace-music/songs`, then switches to the finished audio and clears the stale live state.
- **One card per turn** — every turn that uses a player tool gets its own card. Reloads and replays rebuild the same nodes from `tool/result` events, so earlier cards stay available.
- **Native controls** — cover, title, model, duration, status chips, plus play/pause, seek bar, volume, and the download menu from the browser's `<audio>` element.

## Install

Requires DeepSeek Harness `0.4.0-rc.1` or another `0.4.x` release (`engines.dsh: ^0.4.0-rc.1`).

Install spec:

```text
git+https://github.com/HeQiRuanRuan/dsh-acemusic-cmcp.git
```

1. Add that install spec on DSH's **Plugins** page (or let DSH's plugin manager install from the Git URL).
2. Enable the `dsh-acemusic-cmcp` bundle. You can also clone this repository and add the local directory on the Plugins page.
3. If you have not authorized yet, call `ace_music_login` (or follow the browser page it opens). Approve the `songs:read songs:create` scope.

Then just ask DSH:

> Write an upbeat pop song about a summer night road trip with ACE Music.

When ACE returns the songs, they appear as a player card in the conversation. To bring back earlier songs, call `mcp__ace_music__show_songs` with their ids.

## Authorization and security

- OAuth tokens live in DSH's credential store under `mcp-client/ace-music-dsh`; the plugin never writes them to its own files or logs and never exposes them to the browser half.
- Host routes such as `/api/ace-music/songs` declare `auth: "required"` and are protected by DSH's same-origin session authentication. The browser receives song metadata, not the ACE access token.
- This is a community project, not an official ACE Music or OpenAI release. ACE Music is a third-party service: generation, continuation, uploads, and downloads consume credits/upload minutes according to [ACE Music's plans and credit rules](https://acemusic.ai/zh/help/articles/credits-usage/). This repository includes no credits and does not bypass billing.
- Never commit real tokens, cookies, or account credentials. `apiKey` values in the tests are placeholders for mocks.

## Compatibility and verification

- Runtime: DeepSeek Harness `0.4.0-rc.1` (verified on Windows Desktop).
- Both halves were restored and enabled on 0.4; `ace_music_status` reports `connected` with 10 ACE tools registered, and the `ace-music-player` renderer is active in `conversation.chat.node`.
- Offline tests (no real network or credentials):

  ```sh
  node test/ace-music-regression.test.mjs
  node test/ace-music-client-nodes.test.mjs
  ```

  or `npm test`. The first covers live links, post-completion refresh, concurrent dedupe, invalid-id rejection, and authorization failure; the second covers immediate display, per-turn players, no rollback of newer snapshots, and the `ready`-without-final-audio boundary.

## Layout

| File | Purpose |
|---|---|
| `index.js` | Host half: OAuth/MCP connection, tool registration, song refresh route |
| `client.js` | Browser half: Chat node definition and player card components |
| `cordis.patch.yml` | DSH bundle patch mounting the `ace-music-connector` row |
| `assets/player-card.png` | The real conversation player screenshot shown above |
| `test/` | Offline regression tests |
| `README.md` | Chinese README |

## License

[MIT](LICENSE) © 2026 HeQiRuanRuan

ACE Music and its assets belong to their respective owners; this repository only provides a client plugin that connects to ACE Music's service.
